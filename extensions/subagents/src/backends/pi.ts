/**
 * pi backend — real implementation over the pi SDK.
 *
 * Each subagent is an in-process `AgentSession` (a port of v1
 * subagents/manager.ts, reusing the shared child-session helpers in
 * extensions/shared/child-session.ts):
 * - file-backed fresh sessions and ephemeral forks, resources loaded per-cwd
 *   with trust gating, and the child tool denylist;
 * - `session.subscribe()` events translated to normalized SubagentEvents;
 * - send() steers a streaming run or starts a fresh prompt() when idle;
 * - interrupt clears the queue and aborts; closing the session scope emits
 *   the child session_shutdown hook and disposes the session.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  type AssistantMessage,
  clampThinkingLevel,
  getSupportedThinkingLevels,
  type Message,
  type Model,
} from "@earendil-works/pi-ai";
import type {
  AgentSession,
  AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import {
  CURRENT_SESSION_VERSION,
  createAgentSession,
  estimateTokens,
  getAgentDir,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { Cause, Scope } from "effect";
import { Effect, Queue, Stream } from "effect";
import { createAgentToolRenderLedger } from "../../../shared/agent-tool-renderer.ts";
import {
  bindChildSessionExtensions,
  protectChildCalls,
  CHILD_SHUTDOWN_TIMEOUT_MS,
  childToolPolicy,
  createChildResources,
  shutdownAndDisposeChildSession,
  verifyInspectionSources,
} from "../../../shared/child-session.ts";
import {
  childToolsWithStructuredOutput,
  createStructuredOutputTool,
  type EncodedStructuredResult,
  encodeStructuredResult,
  STRUCTURED_OUTPUT_SYSTEM_INSTRUCTION,
} from "../../../shared/structured-output.ts";
import { projectToolArguments } from "../../../shared/tool-arguments.ts";
import { observeDelegatedUsage } from "../../../shared/delegated-usage.ts";
import {
  childObservationPolicy,
  createToolCallTimeoutGuard,
} from "../../../shared/tool-call-timeout.ts";
import {
  sealGenerationHandoff,
  type WorkspaceHandoffSummary,
} from "../../../shared/workspace-handoff.ts";
import {
  formatWorktreeCleanupWarning,
  reclaimWorktree,
} from "../../../shared/worktree.ts";
import { resolveAgentModel } from "../agent-types.ts";
import type {
  SubagentBackend,
  SubagentCleanupReceipt,
  SubagentSession,
} from "../backend.ts";
import type {
  RunOutcome,
  SpawnTask,
  SubagentEvent,
  SubagentMeta,
  SubagentSpend,
  TranscriptPart,
} from "../domain.ts";
import { SendError, SpawnError } from "../domain.ts";
import { MAX_RUNNING } from "../domain-helpers.ts";
import { bindMemoryEvidence } from "../evidence.ts";
import { persistStructuredResultArtifact } from "../result-artifact.ts";
import { toolPreview } from "./tool-preview.ts";

const DIRECT_WORKTREE_CLEANUP_TIMEOUT_MS = 4_000;
const PARTIAL_TEXT_MAX_LENGTH = 128 * 1_024;

// --- Model + effort resolution -----------------------------------------------

type ThinkingLevel = NonNullable<
  NonNullable<Parameters<typeof createAgentSession>[0]>["thinkingLevel"]
>;

export type PiAgentSessionFactory = (
  options: Parameters<typeof createAgentSession>[0],
) => Promise<{ session: AgentSession }>;

import {
  captureWorkspaceCheckpoint,
  computeWarmWorkspaceDelta,
  createChildObservationLedger,
  recordChildToolFileObservation,
  type WorkspaceCheckpoint,
} from "../workspace-delta.ts";

export interface PiBackendOptions {
  /** Test seam for production-adapter lifecycle coverage. */
  readonly sessionFactory?: PiAgentSessionFactory;
  /** Test-only override for bounded child shutdown. */
  readonly shutdownTimeoutMs?: number;
  /** Test seam for observing whether unsafe worktree reclamation is attempted. */
  readonly worktreeCleanup?: typeof reclaimWorktree;
}

// --- Event translation ----------------------------------------------------------

function messageRole(msg: unknown): Message["role"] | undefined {
  const role = (msg as { role?: string } | undefined)?.role;
  if (role === "user" || role === "assistant" || role === "toolResult")
    return role;
  return undefined;
}

function lastAssistantMessage(
  session: AgentSession,
): AssistantMessage | undefined {
  const messages = session.messages;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (messageRole(msg) === "assistant") return msg as AssistantMessage;
  }
  return undefined;
}

function assistantText(message: AssistantMessage) {
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function assistantParts(msg: AssistantMessage): TranscriptPart[] {
  const parts: TranscriptPart[] = [];
  for (const part of msg.content) {
    if (part.type === "text") {
      parts.push({ type: "text", text: part.text });
    } else if (part.type === "thinking") {
      parts.push({
        type: "thinking",
        text: part.redacted ? "" : part.thinking,
        redacted: part.redacted,
      });
    } else if (part.type === "toolCall") {
      parts.push({
        type: "toolCall",
        toolId: part.id,
        name: part.name,
        ...projectToolArguments(part.arguments),
      });
    }
  }
  return parts;
}

function userText(msg: Message): string {
  const content = (msg as { content: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type: "text"; text: string } =>
        !!part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text",
    )
    .map((part) => part.text)
    .join("\n");
}

// --- The session ------------------------------------------------------------------

function boundedError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(
    0,
    4096,
  );
}

const makePiSession = (
  task: SpawnTask,
  options: PiBackendOptions,
): Effect.Effect<SubagentSession, SpawnError, Scope.Scope> =>
  Effect.gen(function* () {
    const registry = task.parent.modelRegistry;
    if (!registry) {
      return yield* new SpawnError({
        message: "pi backend requires the parent session's model registry.",
      });
    }

    const model = yield* Effect.try({
      try: () =>
        resolveAgentModel(registry, task.model, task.parent.inheritedModel),
      catch: (error) => new SpawnError({ message: boundedError(error) }),
    });
    const fork = task.fork;
    if (
      fork &&
      (!task.parent.projectTrusted ||
        fork.sessionId !== task.parent.sessionId ||
        model?.provider !== fork.provider ||
        model.id !== fork.model)
    ) {
      return yield* new SpawnError({
        message:
          'Inherited session identity, trust or model changed. Use context: "fresh".',
      });
    }
    // Codex shares only the transport cache key. Evidence, handoffs and
    // sibling sessions always have independent identities.
    const childId = fork ? randomUUID() : undefined;
    const provenance = fork
      ? {
          contextMode: "inherit" as const,
          inheritedContextTokens: fork.tokens,
          forkEntryId: fork.anchor,
        }
      : {};
    if (task.explicitReasoningEffort && task.reasoningEffort && model) {
      const supported = getSupportedThinkingLevels(model);
      if (!supported.includes(task.reasoningEffort)) {
        return yield* new SpawnError({
          message: `Model "${model.provider}/${model.id}" does not support reasoning_effort "${task.reasoningEffort}". Supported levels: ${supported.join(", ")}.`,
        });
      }
    }
    // pi's thinking levels ARE the shared reasoning-effort scale.
    const thinkingLevel = (task.reasoningEffort ??
      task.parent.inheritedThinkingLevel) as ThinkingLevel | undefined;

    const initialPrompt = fork
      ? `You are a forked child session. Use only your narrowed tools for the task below. Do not repeat earlier parent delegation instructions.\n${task.prompt}`
      : task.prompt;
    let capturedStructured: EncodedStructuredResult | undefined;
    const structuredOutputTool =
      task.outputSchema === undefined
        ? undefined
        : createStructuredOutputTool(task.outputSchema, (value) => {
            if (capturedStructured !== undefined) {
              throw new Error(
                "structured_output was already recorded for this run; duplicate submission rejected.",
              );
            }
            capturedStructured = encodeStructuredResult(value);
          });

    // Own the session before asynchronous startup. Interruption can happen
    // before the normal backend finalizer has been installed.
    let acquiringSession: AgentSession | undefined;
    let startupOwned = true;
    let bindingPending = false;
    const bindingDone = Promise.withResolvers<void>();
    let accounting: ReturnType<typeof observeDelegatedUsage>;
    const codex = fork && model?.api === "openai-codex-responses";
    const beforeDispose = () => {
      accounting?.close();
      const manager = acquiringSession?.sessionManager;
      // AgentSession.dispose cleans up process-wide sockets keyed by the
      // manager's current ID. Only rotate the ephemeral borrower.
      if (codex && manager?.getSessionId() === fork.sessionId) {
        if (manager.isPersisted())
          throw new Error("Cannot rotate a persisted Codex session");
        manager.newSession();
      }
    };
    const cleanupStartup = () =>
      acquiringSession
        ? shutdownAndDisposeChildSession(acquiringSession, {
            beforeDispose,
            abort: true,
            timeoutMs: options.shutdownTimeoutMs,
          })
        : Promise.resolve();
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        if (!startupOwned) return;
        // Interrupting the fiber does not stop the factory or a binding hook.
        // Even a successful early dispose cannot prove those promises settled.
        const cleanup = await cleanupStartup();
        if (bindingPending || (cleanup && !cleanup.ok)) {
          task.retainStartup?.(
            bindingDone.promise.then(async () => {
              const result = await cleanupStartup();
              return !result || result.ok;
            }),
          );
        }
      }),
    );

    const session = yield* Effect.tryPromise({
      try: async (signal) => {
        bindingPending = true;
        const checkCancelled = () => {
          if (signal.aborted)
            throw signal.reason ?? new Error("Subagent startup cancelled");
        };
        const onCancelled = () => {
          void cleanupStartup().catch(() => {});
        };
        signal.addEventListener("abort", onCancelled, { once: true });
        try {
          checkCancelled();
          const appendSystemPrompt = [
            ...(task.appendSystemPrompt ?? []),
            ...(structuredOutputTool
              ? [STRUCTURED_OUTPUT_SYSTEM_INSTRUCTION]
              : []),
          ];
          // Pi 1.10 defaults to 2 shared QuickJS codemode workers process-wide;
          // raise the ceiling once when spawning concurrent in-process children
          // unless the host explicitly configured PI_CODEMODE_MAX_WORKERS.
          if (process.env.PI_CODEMODE_MAX_WORKERS === undefined) {
            process.env.PI_CODEMODE_MAX_WORKERS = String(MAX_RUNNING + 2);
          }
          const { loader, settingsManager } = await createChildResources({
            cwd: task.cwd,
            projectTrusted: task.parent.projectTrusted,
            ...(appendSystemPrompt.length > 0 ? { appendSystemPrompt } : {}),
          });
          checkCancelled();
          if (codex) {
            // Pi reads warming from global settings. This child storage is in-memory.
            settingsManager.setCacheWarmingMode("off");
            settingsManager.applyOverrides({ transport: "sse" });
          }
          const sessionManager =
            fork && childId
              ? SessionManager.inMemory(task.cwd, undefined, [
                  {
                    type: "session",
                    version: CURRENT_SESSION_VERSION,
                    id: codex ? fork.sessionId : childId,
                    cwd: task.cwd,
                    timestamp: new Date().toISOString(),
                  },
                  ...fork.entries,
                ])
              : SessionManager.create(task.cwd);
          const { session } = await (
            options.sessionFactory ?? createAgentSession
          )({
            cwd: task.cwd,
            sessionManager,
            settingsManager,
            resourceLoader: loader,
            model,
            thinkingLevel,
            ...(structuredOutputTool
              ? { customTools: [structuredOutputTool] }
              : {}),
            ...childToolPolicy(
              childToolsWithStructuredOutput(
                task.tools,
                structuredOutputTool !== undefined,
              ),
            ),
          });
          acquiringSession = session;
          checkCancelled();
          accounting = observeDelegatedUsage(
            session,
            task.parent.writeUsage,
            childId,
          );
          // Never start extension binding for a factory that completed after
          // cancellation. Already-running hooks retain bounded cleanup ownership.
          await bindChildSessionExtensions(
            session,
            childToolsWithStructuredOutput(
              task.tools,
              structuredOutputTool !== undefined,
            ),
            // `task.tools` is projected from the parent's live surface, so a
            // name the child cannot expose narrows the child instead of
            // failing the spawn.
            {
              tolerateInheritedMisses: task.inheritedTools === true,
              toolSources: task.toolSources,
            },
          );
          if (
            fork &&
            task.origin === "btw" &&
            session
              .getCallableToolNames()
              .some((name) => !task.tools?.includes(name))
          ) {
            throw new Error("Inherited aside exposed an unauthorized tool.");
          }
          if (fork && task.origin === "btw")
            verifyInspectionSources(
              session.getCallableToolNames(),
              session.getAllTools(),
            );
          if (fork && model) {
            const reserve = Math.max(
              Math.min(4096, Math.ceil(model.contextWindow / 4)),
              settingsManager.getCompactionEnabled()
                ? settingsManager.getCompactionReserveTokens(model)
                : 0,
            );
            const prefix = Math.max(
              fork.tokens,
              fork.entries.reduce(
                (sum, e) => sum + estimateTokens(e.message),
                0,
              ),
            );
            const toolSchemas = session
              .getAllTools()
              .filter((t) => session.getActiveToolNames().includes(t.name))
              .map(({ name, description, parameters }) => ({
                name,
                description,
                parameters,
              }));
            const extra = estimateTokens({
              role: "user",
              timestamp: 0,
              content: [
                initialPrompt,
                session.systemPrompt,
                ...appendSystemPrompt,
                JSON.stringify(toolSchemas),
                JSON.stringify(task.outputSchema),
              ].join("\n"),
            });
            if (
              !Number.isFinite(model.contextWindow) ||
              !(
                model.contextWindow > 0 &&
                model.contextWindow >= prefix + extra + reserve
              )
            )
              throw new Error(
                'Insufficient context window for inherited request and compaction reserve. Use context: "fresh".',
              );
          }
          checkCancelled();
          return session;
        } catch (error) {
          await cleanupStartup();
          throw error;
        } finally {
          bindingPending = false;
          bindingDone.resolve();
          signal.removeEventListener("abort", onCancelled);
        }
      },
      catch: (error) => new SpawnError({ message: boundedError(error) }),
    });

    let generation = 0;
    interface ActivePrompt {
      generation: number;
      startEntryId: string | null;
      cancelled: boolean;
      lifecycleStarted: boolean;
      lifecycleSettled: boolean;
      lifecycleAborted: boolean;
      promptSettled: boolean;
      promptError?: string;
      assistantTurns: number;
      pendingTerminalStructuredGrace?: boolean;
      terminalStructuredToolCallId?: string;
      budgetReason?: string;
      budgetTimer?: ReturnType<typeof setTimeout>;
      lastAssistant?: AssistantMessage;
      finalText: string;
      liveText: string;
      partialTextAtCancel?: string;
      handoff?: WorkspaceHandoffSummary;
      promise: Promise<void>;
    }

    interface PendingRestart {
      cancelled: boolean;
      terminalEmitted: boolean;
    }

    const state = {
      closed: false,
      /** One terminal event per run: lifecycle, prompt-rejection, and abort
       * fallbacks can all race to settle; the first wins. */
      settled: false,
      /** Pi events have no run identity, so the exact prompt Promise is the
       * only safe lease for deciding when another run may start. */
      activePrompt: undefined as ActivePrompt | undefined,
      pendingRestart: undefined as PendingRestart | undefined,
    };
    let cleanupReceipt: SubagentCleanupReceipt | undefined;

    const events = yield* Queue.make<SubagentEvent, Cause.Done>();
    const emit = (event: SubagentEvent) => {
      Queue.offerUnsafe(events, event);
    };

    const authority = task.authority;
    const observational = childObservationPolicy(session, structuredOutputTool);
    if (authority && session.agent) {
      const before = session.agent.beforeToolCall;
      session.agent.beforeToolCall = async (context, signal) => {
        const decision = await before?.(context, signal);
        if (
          decision?.block ||
          observational(context.toolCall.name, context.args)
        )
          return decision;
        return authority.isEffectAuthorized() ? decision : authority.deny();
      };
    }
    // Recheck at execute too: Pi can prepare parallel calls before dispatch.
    const toolTimeout = createToolCallTimeoutGuard(
      undefined,
      undefined,
      authority ? { authority, observational } : undefined,
    );
    const refreshTools = protectChildCalls(session, (registry) =>
      toolTimeout.apply(registry),
    );
    const toolRenderer = createAgentToolRenderLedger(session);

    const activeModel = (): Model<any> | undefined => {
      const sessionModel = session.model;
      const last = lastAssistantMessage(session);
      if (!last) return sessionModel;
      if (
        sessionModel &&
        (last.provider !== sessionModel.provider ||
          last.model !== sessionModel.id)
      ) {
        // The session changed models after this assistant response.
        return sessionModel;
      }
      return (
        registry.find(last.provider, last.responseModel ?? last.model) ??
        sessionModel
      );
    };

    const currentMeta = (): SubagentMeta => {
      const m = activeModel();
      const last = lastAssistantMessage(session);
      const observedLabel =
        last &&
        (!session.model ||
          (last.provider === session.model.provider &&
            last.model === session.model.id))
          ? `${last.provider}/${last.responseModel ?? last.model}`
          : m
            ? `${m.provider}/${m.id}`
            : undefined;
      const effectiveThinking =
        (session as { thinkingLevel?: string }).thinkingLevel ??
        (m && thinkingLevel
          ? clampThinkingLevel(m, thinkingLevel)
          : thinkingLevel);
      return {
        backend: "pi",
        ...provenance,
        ...(task.model ? { requestedModel: task.model } : {}),
        modelLabel: observedLabel,
        ...(effectiveThinking ? { thinkingLevel: effectiveThinking } : {}),
        contextWindow: m?.contextWindow,
        sessionId: childId ?? session.sessionManager.getSessionId?.(),
        sessionFilePath: session.sessionFile,
      };
    };

    function readSpend() {
      try {
        const stats = session.getSessionStats?.();
        if (!stats) return;
        const { input, output, cacheRead, cacheWrite } = stats.tokens;
        const spend = { input, output, cacheRead, cacheWrite };
        if (
          Object.values(spend).every((n) => Number.isSafeInteger(n) && n >= 0)
        )
          return spend;
      } catch {
        return undefined;
      }
    }
    // Snapshot once per session, never per generation. Unknown baselines
    // cannot safely be treated as zero.
    const baseline = fork ? readSpend() : undefined;
    let lastValid = baseline;
    let regressed = false;
    const emitUsage = (quiescent = true, cancelling = false) => {
      const usage = session.getContextUsage();
      const current = quiescent ? readSpend() : undefined;
      if (
        current &&
        lastValid &&
        (current.input < lastValid.input ||
          current.output < lastValid.output ||
          current.cacheRead < lastValid.cacheRead ||
          current.cacheWrite < lastValid.cacheWrite)
      )
        regressed = true;
      if (current && !regressed) lastValid = current;
      let spend: SubagentSpend | undefined | null = current;
      if (fork) {
        spend =
          baseline && current
            ? {
                input: current.input - baseline.input,
                output: current.output - baseline.output,
                cacheRead: current.cacheRead - baseline.cacheRead,
                cacheWrite: current.cacheWrite - baseline.cacheWrite,
              }
            : null;
        if (
          spend &&
          Object.values(spend).some((n) => !Number.isSafeInteger(n) || n < 0)
        )
          spend = null;
      }
      emit({
        _tag: "UsageChanged",
        tokens: usage?.tokens ?? undefined,
        contextWindow: activeModel()?.contextWindow ?? usage?.contextWindow,
        ...(regressed || !quiescent || (cancelling && !current)
          ? { spend: null }
          : spend !== undefined
            ? { spend }
            : {}),
      });
    };

    const evidenceFor = (
      prompt: ActivePrompt,
      structured: {
        status: "saved" | "failed" | "not-run";
        path?: string;
        digest?: string;
      } = { status: "not-run" },
    ) => {
      const manager = session.sessionManager;
      const branch = manager.getBranch?.() ?? [];
      const final = [...branch]
        .reverse()
        .find(
          (entry) =>
            entry.type === "message" &&
            entry.message.role === "assistant" &&
            entry.message === prompt.lastAssistant,
        );
      const evidence = {
        ...provenance,
        generation: prompt.generation,
        sessionId: childId ?? manager.getSessionId?.() ?? "",
        sessionPath: session.sessionFile,
        sessionPersistence: fork ? ("memory" as const) : ("unknown" as const),
        startEntryId: prompt.startEntryId,
        endEntryId: manager.getLeafId?.() ?? null,
        finalEntryId: final?.id,
        parentSessionId: task.parent.sessionId,
        parentOriginEntryId: task.parent.originEntryId,
        sealed: prompt.promptSettled,
        structured,
        ...(prompt.handoff ? { handoff: prompt.handoff } : {}),
      };
      if (fork) bindMemoryEvidence(evidence, manager);
      return evidence;
    };

    const clearBudgetTimer = (prompt: ActivePrompt | undefined) => {
      if (prompt?.budgetTimer !== undefined) {
        clearTimeout(prompt.budgetTimer);
        prompt.budgetTimer = undefined;
      }
    };

    const triggerBudgetStop = (prompt: ActivePrompt, reason: string) => {
      if (
        state.closed ||
        state.activePrompt !== prompt ||
        state.settled ||
        prompt.lifecycleSettled ||
        prompt.cancelled ||
        prompt.budgetReason !== undefined
      ) {
        return;
      }
      prompt.budgetReason = reason;
      clearBudgetTimer(prompt);
      try {
        void session.abort().catch(() => undefined);
      } catch {
        // Best-effort abort; settle will still surface budgetReason.
      }
    };

    const settle = (prompt = state.activePrompt) => {
      if (!prompt || state.activePrompt !== prompt || state.settled) return;
      state.settled = true;
      clearBudgetTimer(prompt);
      // Final cumulative spend before the settled snapshot is read.
      emitUsage();
      const keepLease = Boolean(
        !toolTimeout.hasUnsettledExecution &&
          state.pendingRestart &&
          !state.pendingRestart.cancelled &&
          !state.closed,
      );
      const emitSettled = (
        outcome: RunOutcome,
        evidence = evidenceFor(prompt),
      ) =>
        emit({
          _tag: "RunSettled",
          evidence,
          outcome,
          ...(keepLease ? { keepLease: true } : {}),
        });
      const last = prompt.lastAssistant;
      const partialText = prompt.liveText || prompt.finalText || undefined;
      const errorText =
        prompt.promptError ??
        prompt.budgetReason ??
        (!prompt.lifecycleAborted && last?.stopReason === "error"
          ? (last.errorMessage ?? "Run failed")
          : undefined);
      if (errorText !== undefined) {
        emitSettled({
          _tag: "Failed",
          errorText: boundedError(errorText),
          partialText,
        });
        return;
      }
      if (prompt.lifecycleAborted || last?.stopReason === "aborted") {
        emitSettled({ _tag: "Interrupted", partialText });
        return;
      }
      if (task.outputSchema !== undefined && capturedStructured === undefined) {
        emitSettled({
          _tag: "Failed",
          errorText:
            "Agent finished without calling structured_output; no structured result matching output_schema was produced.",
          partialText,
        });
        return;
      }
      if (last?.stopReason === "length" && capturedStructured === undefined) {
        emitSettled({
          _tag: "Failed",
          errorText:
            "Agent response was truncated at the model output token limit before completing.",
          partialText,
        });
        return;
      }
      let structuredResult;
      let structuredPersistence: "saved" | "failed" | "not-run" = "not-run";
      if (capturedStructured) {
        try {
          structuredResult = {
            ...capturedStructured,
            artifactPath: persistStructuredResultArtifact(
              getAgentDir(),
              capturedStructured.json,
            ),
          };
          structuredPersistence = "saved";
        } catch {
          // Execution succeeded; saving its evidence did not. Do not recast
          // that storage failure as a failed model execution.
          structuredPersistence = "failed";
        }
      }
      emitSettled(
        {
          _tag: "Completed",
          finalText: prompt.finalText,
          ...(structuredResult ? { structuredResult } : {}),
        },
        evidenceFor(prompt, {
          status: structuredPersistence,
          ...(structuredResult
            ? {
                path: structuredResult.artifactPath,
                digest: createHash("sha256")
                  .update(structuredResult.json)
                  .digest("hex"),
              }
            : {}),
        }),
      );
    };

    /**
     * A Pi lifecycle event is evidence, not the lease itself. The exact
     * prompt() Promise must also settle before a terminal outcome is trusted;
     * otherwise agent_settled can publish Completed and hide a later reject.
     */
    const maybeSettle = (prompt: ActivePrompt) => {
      if (
        state.closed ||
        state.activePrompt !== prompt ||
        prompt.cancelled ||
        state.settled ||
        !prompt.promptSettled
      ) {
        return;
      }
      if (prompt.promptError !== undefined) {
        settle(prompt);
      } else if (!prompt.lifecycleStarted) {
        prompt.promptError =
          "Pi prompt completed without lifecycle events; no agent response was observed.";
        settle(prompt);
      } else if (!prompt.lifecycleSettled) {
        prompt.promptError =
          "Pi prompt completed without an agent_settled lifecycle event.";
        settle(prompt);
      } else {
        settle(prompt);
      }
      if (state.activePrompt === prompt && prompt.promptSettled) {
        state.activePrompt = undefined;
      }
    };

    const observationLedger = createChildObservationLedger();
    const pendingToolPaths = new Map<string, string>();
    const childCheckoutRoot = task.worktree?.path ?? task.cwd;
    const parentTrackingCwd = task.parent.parentCwd ?? task.cwd;
    let lastParentCheckpointPromise: Promise<WorkspaceCheckpoint> | undefined;

    const handleEvent = (event: AgentSessionEvent) => {
      if (state.closed) return;
      const activePrompt = state.activePrompt;
      if (!activePrompt) return;
      if (activePrompt.cancelled || activePrompt.budgetReason !== undefined) {
        if (event.type === "agent_start") {
          // abort() can return during Pi's preflight while prompt() remains
          // pending. If that preflight later enters the agent lifecycle,
          // abort again before it can reach a provider or tool. Never reopen
          // the event gate: native events carry no generation identity.
          try {
            void session.abort().catch(() => undefined);
          } catch {
            // The original interrupt or budget stop still owns bounded cleanup.
          }
        }
        if (activePrompt.cancelled) {
          return;
        }
      }
      switch (event.type) {
        case "agent_start":
          // Extensions may register tools between runs; guard new ones too.
          refreshTools();
          activePrompt.lifecycleStarted = true;
          // Retries may emit agent_start again inside this same prompt lease.
          break;
        case "message_start": {
          if (
            messageRole(event.message) === "assistant" &&
            task.maxTurns !== undefined &&
            activePrompt.assistantTurns >= task.maxTurns &&
            capturedStructured === undefined
          ) {
            activePrompt.pendingTerminalStructuredGrace = false;
            triggerBudgetStop(
              activePrompt,
              `Subagent reached max_turns budget (${task.maxTurns}).`,
            );
          }
          break;
        }
        case "message_update": {
          const streamEvent = event.assistantMessageEvent;
          if (streamEvent.type === "text_delta") {
            activePrompt.liveText = (
              activePrompt.liveText + streamEvent.delta
            ).slice(-PARTIAL_TEXT_MAX_LENGTH);
            emit({
              _tag: "AssistantDelta",
              kind: "text",
              delta: streamEvent.delta,
            });
          } else if (streamEvent.type === "thinking_delta") {
            emit({
              _tag: "AssistantDelta",
              kind: "thinking",
              delta: streamEvent.delta,
            });
          }
          break;
        }
        case "message_end": {
          const role = messageRole(event.message);
          if (role === "user") {
            const text = userText(event.message as Message);
            if (text.trim()) emit({ _tag: "UserMessage", text });
          } else if (role === "assistant") {
            const assistant = event.message as AssistantMessage;
            activePrompt.lastAssistant = assistant;
            if (assistant.stopReason !== "error") {
              activePrompt.assistantTurns += 1;
            }
            const text = assistantText(assistant);
            if (text) activePrompt.finalText = text;
            activePrompt.liveText = "";
            emit({
              _tag: "AssistantMessage",
              parts: assistantParts(assistant),
            });
            emitUsage();
            emit({ _tag: "MetaChanged", meta: currentMeta() });
            const assistantToolCalls = Array.isArray(assistant.content)
              ? assistant.content.filter((block) => block.type === "toolCall")
              : [];
            const isSingleTerminalStructuredOutput =
              structuredOutputTool !== undefined &&
              capturedStructured === undefined &&
              assistantToolCalls.length === 1 &&
              assistantToolCalls[0]!.name === "structured_output";
            if (
              task.maxTurns !== undefined &&
              activePrompt.assistantTurns >= task.maxTurns
            ) {
              if (assistant.stopReason === "toolUse") {
                if (
                  activePrompt.assistantTurns === task.maxTurns &&
                  isSingleTerminalStructuredOutput
                ) {
                  activePrompt.pendingTerminalStructuredGrace = true;
                  activePrompt.terminalStructuredToolCallId =
                    assistantToolCalls[0]!.id;
                } else {
                  triggerBudgetStop(
                    activePrompt,
                    `Subagent reached max_turns budget (${task.maxTurns}).`,
                  );
                }
              } else if (
                activePrompt.assistantTurns > task.maxTurns &&
                capturedStructured === undefined
              ) {
                triggerBudgetStop(
                  activePrompt,
                  `Subagent reached max_turns budget (${task.maxTurns}).`,
                );
              }
            }
          }
          // toolResult messages are covered by tool_execution_end.
          break;
        }
        case "tool_execution_start":
          if (
            event.args &&
            typeof event.args === "object" &&
            typeof (event.args as { path?: unknown }).path === "string"
          ) {
            pendingToolPaths.set(
              event.toolCallId,
              (event.args as { path: string }).path,
            );
          }
          toolRenderer.start(
            event.toolCallId,
            event.toolName,
            event.args,
            session.getToolDefinition(event.toolName),
          );
          emit({
            _tag: "ToolStart",
            toolId: event.toolCallId,
            name: event.toolName,
            ...projectToolArguments(event.args),
            ...(event.parentToolCallId !== undefined
              ? { parentToolCallId: event.parentToolCallId }
              : {}),
          });
          break;
        case "tool_execution_update":
          toolRenderer.update(
            event.toolCallId,
            event.toolName,
            event.args,
            event.partialResult,
          );
          emit({
            _tag: "ToolUpdate",
            toolId: event.toolCallId,
            outputPreview: toolPreview(event.partialResult),
          });
          break;
        case "tool_execution_end": {
          const observedRawPath = pendingToolPaths.get(event.toolCallId);
          pendingToolPaths.delete(event.toolCallId);
          if (!event.isError) {
            recordChildToolFileObservation({
              ledger: observationLedger,
              checkoutRoot: childCheckoutRoot,
              toolCwd: task.cwd,
              toolName: event.toolName,
              rawPath: observedRawPath,
            });
          }
          toolRenderer.end(
            event.toolCallId,
            event.toolName,
            event.result,
            event.isError,
          );
          emit({
            _tag: "ToolEnd",
            toolId: event.toolCallId,
            name: event.toolName,
            ...(event.parentToolCallId !== undefined
              ? { parentToolCallId: event.parentToolCallId }
              : {}),
            isError: event.isError,
            outputPreview: toolPreview(event.result),
          });
          if (
            activePrompt.pendingTerminalStructuredGrace &&
            (event.toolCallId === activePrompt.terminalStructuredToolCallId ||
              event.toolName === "structured_output")
          ) {
            activePrompt.pendingTerminalStructuredGrace = false;
            if (event.isError || capturedStructured === undefined) {
              triggerBudgetStop(
                activePrompt,
                `Subagent reached max_turns budget (${task.maxTurns}).`,
              );
            }
          }
          break;
        }
        case "queue_update":
          emit({
            _tag: "QueueChanged",
            queued: [
              ...event.steering.map((text) => ({
                text,
                kind: "steer" as const,
              })),
              ...event.followUp.map((text) => ({
                text,
                kind: "follow-up" as const,
              })),
            ],
          });
          break;
        case "agent_settled":
          activePrompt.lifecycleSettled = true;
          clearBudgetTimer(activePrompt);
          activePrompt.lifecycleAborted ||=
            "aborted" in event && event.aborted === true;
          maybeSettle(activePrompt);
          break;
      }
    };
    const unsubscribe = session.subscribe(handleEvent);

    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        state.closed = true;
        clearBudgetTimer(state.activePrompt);
        unsubscribe();
        try {
          session.clearQueue();
        } catch {
          // Continue with abort/dispose.
        }
        const shutdown = await shutdownAndDisposeChildSession(session, {
          beforeDispose,
          abort: true,
          timeoutMs: options.shutdownTimeoutMs ?? CHILD_SHUTDOWN_TIMEOUT_MS,
        });
        const promptQuiescent =
          !toolTimeout.hasUnsettledExecution &&
          (state.activePrompt === undefined ||
            state.activePrompt.promptSettled);
        const cleanupMessages = [...shutdown.errors];
        let cleanupUncertain =
          shutdown.errors.length > 0 || shutdown.timedOut || !promptQuiescent;
        if (shutdown.timedOut)
          cleanupMessages.push("cleanup deadline exceeded");
        if (!promptQuiescent) {
          cleanupMessages.push(
            "active prompt did not quiesce before session shutdown (including underlying tools)",
          );
        }

        // A preflight hook can outlive abort() and continue touching the child
        // cwd. Never reclaim a worktree until both the prompt and session
        // cleanup have reached a known-safe terminal state.
        if (
          task.worktree &&
          promptQuiescent &&
          shutdown.ok &&
          !shutdown.timedOut
        ) {
          try {
            const cleanup = await (options.worktreeCleanup ?? reclaimWorktree)(
              task.worktree.repoCwd,
              task.worktree,
              {
                timeoutMs: DIRECT_WORKTREE_CLEANUP_TIMEOUT_MS,
              },
            );
            const warning = formatWorktreeCleanupWarning(
              cleanup,
              task.worktree.path,
            );
            if (warning) cleanupMessages.push(`worktree cleanup: ${warning}`);
          } catch (error) {
            cleanupUncertain = true;
            cleanupMessages.push(
              `worktree cleanup failed: ${boundedError(error)}; checkout preserved at ${task.worktree.path}`,
            );
          }
        } else if (task.worktree) {
          cleanupMessages.push(
            `worktree cleanup skipped; checkout preserved at ${task.worktree.path}`,
          );
        }
        if (cleanupMessages.length > 0) {
          cleanupReceipt = {
            uncertain: cleanupUncertain,
            message: `${cleanupUncertain ? "Subagent cleanup is uncertain" : "Subagent cleanup"}: ${cleanupMessages.join("; ")}`,
          };
        }
        Queue.endUnsafe(events);
      }),
    );

    startupOwned = false;

    /** Start a fresh run (v1 manager.run): fire-and-forget, errors -> events. */
    const startRun = (text: string, canWakeParent?: () => boolean) => {
      if (state.activePrompt) {
        throw new Error(
          "Cannot start a Pi prompt while another prompt is active.",
        );
      }
      const activePrompt: ActivePrompt = {
        generation: ++generation,
        startEntryId: session.sessionManager.getLeafId?.() ?? null,
        cancelled: false,
        lifecycleStarted: false,
        lifecycleSettled: false,
        lifecycleAborted: false,
        promptSettled: false,
        assistantTurns: 0,
        finalText: "",
        liveText: "",
        promise: Promise.resolve(),
      };
      state.activePrompt = activePrompt;
      if (task.timeoutMs !== undefined && task.timeoutMs > 0) {
        const timeoutMs = task.timeoutMs;
        activePrompt.budgetTimer = setTimeout(() => {
          triggerBudgetStop(
            activePrompt,
            `Subagent reached wall-clock timeout (${Math.round(timeoutMs / 1000)}s).`,
          );
        }, timeoutMs);
        activePrompt.budgetTimer.unref?.();
      }
      capturedStructured = undefined;
      state.settled = false;
      emit({
        _tag: "RunStarted",
        canWakeParent,
        generation: activePrompt.generation,
        startEntryId: activePrompt.startEntryId,
      });
      if (activePrompt.generation === 1) {
        lastParentCheckpointPromise = captureWorkspaceCheckpoint({
          cwd: parentTrackingCwd,
          generation: 1,
        }).catch(() => ({
          generation: 1,
          isGitRepo: false,
          repoRoot: parentTrackingCwd,
          dirtyDigests: new Map(),
          partial: true,
        }));
      }
      let prompt: Promise<void>;
      try {
        prompt = session.prompt(text, {
          expandPromptTemplates: false,
          preflightResult: (accepted) => {
            if (
              accepted &&
              (activePrompt.cancelled ||
                state.closed ||
                activePrompt.budgetReason !== undefined)
            ) {
              // This callback runs immediately before Pi enters
              // _runAgentPrompt. Throwing here is the only synchronous seam
              // that prevents a cancelled or budget-exhausted preflight from
              // reviving after the adapter subscription or budget deadline.
              throw new Error(
                activePrompt.budgetReason ??
                  "Subagent prompt was cancelled during preflight.",
              );
            }
          },
        });
      } catch (error) {
        prompt = Promise.reject(error);
      }
      activePrompt.promise = prompt
        .then(
          () => undefined,
          (error) => {
            if (
              !state.closed &&
              state.activePrompt === activePrompt &&
              !activePrompt.cancelled
            ) {
              activePrompt.promptError = boundedError(error);
            }
          },
        )
        .then(async () => {
          if (
            !state.closed &&
            !activePrompt.cancelled &&
            !activePrompt.lifecycleAborted &&
            !toolTimeout.hasUnsettledExecution &&
            task.worktree
          ) {
            const wt = task.worktree;
            const [sealedHandoff, checkoutEnd] = await Promise.all([
              wt.baseSha
                ? sealGenerationHandoff({
                    worktree: wt,
                    childSessionId:
                      childId ?? session.sessionManager.getSessionId?.(),
                    generation: activePrompt.generation,
                    artifactRootDir: getAgentDir(),
                    sessionScope: task.parent.sessionId,
                  }).catch(() => undefined)
                : Promise.resolve(undefined),
              captureWorkspaceCheckpoint({
                cwd: wt.path,
                generation: activePrompt.generation,
                extraWatchedPaths: observationLedger.observedDigests.keys(),
                includeCleanWatchedPaths: true,
              }).catch(() => undefined),
            ]);
            if (sealedHandoff) {
              activePrompt.handoff = sealedHandoff;
              if (sealedHandoff.changedPaths) {
                for (const f of sealedHandoff.changedPaths) {
                  observationLedger.localChangedPaths.add(f);
                }
              }
            }
            if (checkoutEnd) {
              observationLedger.lastCheckoutDigests = checkoutEnd.dirtyDigests;
            }
          }
        })
        .finally(() => {
          accounting?.flush();
          activePrompt.promptSettled = true;
          maybeSettle(activePrompt);
          if (state.activePrompt === activePrompt) {
            if (activePrompt.cancelled || state.settled) {
              state.activePrompt = undefined;
            }
          }
        });
    };

    // Session naming is best-effort.
    const kind =
      task.origin === "btw"
        ? "btw"
        : task.agentTypeName
          ? `subagent[${task.agentTypeName}]`
          : "subagent";
    yield* Effect.try(() =>
      session.sessionManager.appendSessionInfo(`${kind}: ${task.title}`),
    ).pipe(Effect.ignore);

    emit({ _tag: "MetaChanged", meta: currentMeta() });
    // Keep the admission guard conservative for pending namespaces. A
    // requested writer missing from the bound surface is not a proven reader.
    const effective =
      session.getCallableToolNames?.() ??
      task.tools ??
      session.getActiveToolNames();
    const writer = effective.some((name) => !observational(name, {}));
    const writable =
      writer || task.tools?.some((name) => !observational(name, {}));
    task.reportCapability?.(
      writer ? "writer" : writable ? "unknown" : "read-only",
    );
    if (writable && authority && !authority.isEffectAuthorized())
      return yield* new SpawnError({ message: authority.deny().reason });
    startRun(initialPrompt, task.canWakeParent);

    return {
      toolRenderer,
      unsettledExecutions: toolTimeout.unsettledExecutions,
      cleanupReceipt: () => cleanupReceipt,
      meta: Effect.sync(currentMeta),
      events: Stream.fromQueue(events),
      send: (text, authorize, canWakeParent) =>
        Effect.suspend((): Effect.Effect<void, SendError> => {
          if (state.closed) {
            return new SendError({ message: "Subagent session is closed." });
          }
          const pendingRestart = state.pendingRestart;
          if (pendingRestart) {
            return new SendError({
              message: pendingRestart.cancelled
                ? "Subagent cancellation is still in progress."
                : "A subagent restart is already pending.",
            });
          }
          const activePrompt = state.activePrompt;
          if (activePrompt?.cancelled) {
            return new SendError({
              message: "Subagent cancellation is still in progress.",
            });
          }
          if (activePrompt && session.isStreaming) {
            // Steer the active run via the SDK's queue; queue_update events
            // render it, message_end(user) lands it in the transcript. A
            // rejected steer is a real send failure, not a diagnostic.
            return Effect.tryPromise({
              try: async () => {
                authorize?.();
                if (writable) authority?.authorize();
                await session.steer(text);
              },
              catch: (error) => new SendError({ message: boundedError(error) }),
            }).pipe(Effect.asVoid);
          }
          if (
            activePrompt &&
            !activePrompt.lifecycleSettled &&
            !activePrompt.promptSettled
          ) {
            return new SendError({
              message:
                "Subagent prompt is still starting; wait for it to run or settle before sending.",
            });
          }
          if (toolTimeout.hasUnsettledExecution)
            return new SendError({
              message: "Previous tool execution remains unsettled.",
            });
          const prepareRestartText = async (
            rawText: string,
          ): Promise<string> => {
            if (!lastParentCheckpointPromise) return rawText;
            try {
              const prevParent = await lastParentCheckpointPromise;
              if (
                !prevParent.isGitRepo &&
                prevParent.dirtyDigests.size === 0 &&
                observationLedger.observedDigests.size === 0 &&
                !task.worktree
              ) {
                return rawText;
              }
              const computed = await computeWarmWorkspaceDelta({
                prevParent,
                parentCwd: parentTrackingCwd,
                ledger: observationLedger,
                ...(task.worktree
                  ? {
                      isolation: {
                        mode: task.worktree.mode ?? "worktree",
                        checkoutPath: task.worktree.path,
                        baseSha: task.worktree.baseSha,
                      },
                    }
                  : {}),
              });
              lastParentCheckpointPromise = Promise.resolve(
                computed.nextParent,
              );
              if (computed.nextCheckoutDigests) {
                observationLedger.lastCheckoutDigests =
                  computed.nextCheckoutDigests;
              }
              return computed.deltaBlock
                ? `${rawText}\n\n${computed.deltaBlock}`
                : rawText;
            } catch {
              return rawText;
            }
          };

          // Pi emits agent_settled before prompt() resolves, and warm workspace
          // delta sampling before a Generation 2+ restart is async. Guard both
          // behind pendingRestart so two restarts never overlap and startRun()
          // always invokes session.prompt() synchronously before send resolves.
          const restart: PendingRestart = {
            cancelled: false,
            terminalEmitted: false,
          };
          state.pendingRestart = restart;
          return Effect.tryPromise({
            try: async (signal) => {
              const cancelPendingRestart = () => {
                restart.cancelled = true;
                if (state.pendingRestart === restart) {
                  state.pendingRestart = undefined;
                }
              };
              signal.addEventListener("abort", cancelPendingRestart, {
                once: true,
              });
              if (signal.aborted) cancelPendingRestart();
              try {
                if (activePrompt) {
                  await activePrompt.promise;
                }
                if (state.closed) {
                  throw new Error("Subagent session is closed.");
                }
                if (restart.cancelled) {
                  // interrupt emits the terminal event for this accepted
                  // restart. Resolve the send without starting a prompt so
                  // the manager keeps its restarting marker until that
                  // terminal event is folded.
                  return;
                }
                const effectiveText = await prepareRestartText(text);
                if (state.closed) {
                  throw new Error("Subagent session is closed.");
                }
                if (restart.cancelled) {
                  return;
                }
                state.pendingRestart = undefined;
                if (toolTimeout.hasUnsettledExecution)
                  throw new Error("Previous tool execution remains unsettled.");
                authorize?.();
                if (writable) authority?.authorize();
                startRun(effectiveText, canWakeParent);
              } finally {
                signal.removeEventListener("abort", cancelPendingRestart);
                if (state.pendingRestart === restart) {
                  state.pendingRestart = undefined;
                }
              }
            },
            catch: (error) => new SendError({ message: boundedError(error) }),
          }).pipe(Effect.asVoid);
        }),
      interrupt: Effect.promise(async () => {
        if (state.closed) return;
        const pendingRestart = state.pendingRestart;
        if (pendingRestart) pendingRestart.cancelled = true;
        const activePrompt = state.activePrompt;
        if (activePrompt) {
          activePrompt.cancelled = true;
          clearBudgetTimer(activePrompt);
          activePrompt.partialTextAtCancel = pendingRestart
            ? undefined
            : activePrompt.liveText || activePrompt.finalText || undefined;
        }
        try {
          session.clearQueue();
        } catch {
          // Abort regardless.
        }
        const aborted = await session.abort().then(
          () => true,
          () => false,
        );
        // isStreaming is false during Pi preflight, so it cannot prove the
        // invocation is quiescent. Wait for the exact prompt Promise instead;
        // the manager bounds this effect at 5s and force-disposes on timeout.
        await activePrompt?.promise;
        if (!state.closed && (!state.settled || pendingRestart))
          emitUsage(aborted && !session.isStreaming, true);
        if (
          !state.closed &&
          pendingRestart &&
          !pendingRestart.terminalEmitted
        ) {
          pendingRestart.terminalEmitted = true;
          if (state.pendingRestart === pendingRestart) {
            state.pendingRestart = undefined;
          }
          state.settled = true;
          emit({
            _tag: "RunSettled",
            notStarted: true,
            outcome: { _tag: "Interrupted" },
          });
          return;
        }
        if (!state.closed && !state.settled) {
          state.settled = true;
          emit({
            _tag: "RunSettled",
            ...(activePrompt ? { evidence: evidenceFor(activePrompt) } : {}),
            outcome: {
              _tag: "Interrupted",
              partialText: activePrompt?.partialTextAtCancel,
            },
          });
        }
      }),
    } satisfies SubagentSession;
  });

export const makePiBackend = (options: PiBackendOptions = {}) =>
  ({
    name: "pi",
    spawn: (task) => makePiSession(task, options),
  }) satisfies SubagentBackend;

export const piBackend = makePiBackend();
