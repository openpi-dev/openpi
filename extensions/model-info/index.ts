import * as path from "node:path";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  getPackageDir,
} from "@earendil-works/pi-coding-agent";
import {
  filterHeadlessChildPromptSkills,
  isBoundChildSessionManager,
  releaseBoundChildSessionManager,
} from "../shared/child-session.ts";
import {
  emptyModelInfoState,
  MODEL_INFO_CHANNEL,
  REFRESH_CHANNEL,
} from "../shared/dashboard-state.ts";
import { loadSetupConfig } from "../shared/setup-config.ts";
import {
  CACHE_DIAGNOSTICS_CHANNEL,
  type CacheTurnIdentity,
  createCacheDiagnosticsTracker,
  fingerprintCacheSurface,
} from "./cache-diagnostics.ts";
import {
  BRANCH_STATE_NOTICE,
  buildCompactionLedger,
  COMPACTION_LEDGER_ENTRY_TYPE,
  EXECUTION_LEDGER_OPEN_TAG,
  resolveActiveCompactionLedgerXml,
  walkActiveBranchEntries,
} from "./compaction-ledger.ts";
import {
  DEFAULT_COMPACTION_RESERVE_TOKENS,
  normalizeCommandKey,
  planTurnEndContextFolding,
  type Turn0EditFailureObservation,
} from "./context-folding.ts";
import {
  rescueTruncatedShellHead,
  type Turn0ShellObservation,
} from "./output-projection.ts";
import {
  createResourceMeterTracker,
  RESOURCE_METER_CUSTOM_TYPE,
} from "./resource-meter.ts";
import { createSessionMetricsTracker } from "./session-metrics.ts";
import {
  createThrashSensorTracker,
  THRASH_SENSOR_CUSTOM_TYPE,
} from "./thrash-sensor.ts";
import {
  analyzeVerificationExecution,
  createVerificationDeltaTracker,
  type VerificationEvidence,
} from "./verification-evidence.ts";
import {
  createStaleVerificationTracker,
  extractShellExitCode,
  extractToolOutputText,
  isVerificationCommand,
  STALE_VERIFICATION_CUSTOM_TYPE,
} from "./verification-guard.ts";

const CHARS_PER_ESTIMATED_TOKEN = 4;
const LIVE_UPDATE_INTERVAL_MS = 200;

function estimateContentTokens(characters: number) {
  return Math.ceil(characters / CHARS_PER_ESTIMATED_TOKEN);
}

export default function modelInfo(pi: ExtensionAPI) {
  let state = emptyModelInfoState();
  let contentStreamStart: number | null = null;
  let lastContentDeltaAt: number | null = null;
  let contentCharacters = 0;
  let firstContentDeltaCharacters = 0;
  let contentDeltaCount = 0;
  let sawToolCall = false;
  let runContentTokens = 0;
  let runContentStreamMs = 0;
  let lastLiveUpdate = 0;
  let currentContext: ExtensionContext | undefined;
  const sessionMetrics = createSessionMetricsTracker();
  const cacheDiagnostics = createCacheDiagnosticsTracker();
  const resourceMeter = createResourceMeterTracker();
  const staleVerification = createStaleVerificationTracker();
  const thrashSensor = createThrashSensorTracker();
  const verificationDelta = createVerificationDeltaTracker();
  const pendingShellCommands = new Map<string, string>();
  const turn0ShellObservations = new Map<string, Turn0ShellObservation>();
  const turn0FailedEdits = new Map<string, Turn0EditFailureObservation>();
  let runStartedAt: number | null = null;
  let cacheIdentity: CacheTurnIdentity | undefined;
  let cachedLedger:
    | {
        readonly sessionId: string;
        readonly compactionId: string;
        readonly xml: string;
      }
    | undefined;

  const publish = () => pi.events.emit(MODEL_INFO_CHANNEL, { ...state });

  function refresh(ctx: ExtensionContext) {
    currentContext = ctx;
    const model = ctx.model;
    const usage = ctx.getContextUsage();

    state = {
      ...state,
      provider: model?.provider ?? "",
      modelId: model?.id ?? "no-model",
      modelName: model?.name ?? model?.id ?? "No model",
      thinking: model?.reasoning ? pi.getThinkingLevel() : "off",
      contextTokens: usage?.tokens ?? null,
      contextWindow: usage?.contextWindow ?? model?.contextWindow ?? 0,
      contextPercent: usage?.percent ?? null,
    };
    publish();
  }

  function syncSessionMetrics(ctx: ExtensionContext) {
    state = { ...state, ...sessionMetrics.sync(ctx.sessionManager) };
  }

  function resetMessageTracking() {
    contentStreamStart = null;
    lastContentDeltaAt = null;
    contentCharacters = 0;
    firstContentDeltaCharacters = 0;
    contentDeltaCount = 0;
    sawToolCall = false;
    lastLiveUpdate = 0;
  }

  const stopRefreshListener = pi.events.on(REFRESH_CHANNEL, () => {
    if (currentContext) refresh(currentContext);
  });

  pi.on("session_start", (_event, ctx) => {
    resetMessageTracking();
    runContentTokens = 0;
    runContentStreamMs = 0;
    state = { ...state, tokensPerSecond: null, generating: false };
    sessionMetrics.reset();
    cacheDiagnostics.reset();
    resourceMeter.reset();
    staleVerification.reset();
    thrashSensor.reset();
    verificationDelta.reset();
    pendingShellCommands.clear();
    turn0ShellObservations.clear();
    turn0FailedEdits.clear();
    runStartedAt = null;
    cacheIdentity = undefined;
    cachedLedger = undefined;
    syncSessionMetrics(ctx);
    refresh(ctx);
  });

  pi.on("model_select", (event, ctx) => {
    cacheDiagnostics.mark("model-change");
    state = {
      ...state,
      provider: event.model.provider,
      modelId: event.model.id,
      modelName: event.model.name,
      thinking: event.model.reasoning ? pi.getThinkingLevel() : "off",
      contextWindow: event.model.contextWindow,
    };
    refresh(ctx);
  });

  pi.on("thinking_level_select", (event) => {
    cacheDiagnostics.mark("thinking-change");
    state = { ...state, thinking: event.level };
    publish();
  });

  pi.on("agent_start", (_event, ctx) => {
    runStartedAt ??= Date.now();
    runContentTokens = 0;
    runContentStreamMs = 0;
    resetMessageTracking();
    state = { ...state, tokensPerSecond: null, generating: true };
    refresh(ctx);
  });

  pi.on("before_agent_start", (event, ctx) => {
    staleVerification.reset();
    thrashSensor.reset();
    if (
      isBoundChildSessionManager(ctx.sessionManager) &&
      event.systemPromptOptions &&
      !event.systemPromptOptions.customPrompt &&
      event.systemPromptOptions.forceSystemPrompt === undefined
    ) {
      if (
        event.systemPromptOptions.sections &&
        event.systemPromptOptions.sections.docs === undefined
      ) {
        const pkgDir = getPackageDir();
        event.systemPromptOptions.sections.docs = `For Pi/SDK tasks, read ${pkgDir}/README.md and linked docs under ${pkgDir}/docs.`;
      }
      if (Array.isArray(event.systemPromptOptions.skills)) {
        const triggerPrompt =
          "prompt" in event && typeof event.prompt === "string"
            ? event.prompt
            : undefined;
        event.systemPromptOptions.skills = filterHeadlessChildPromptSkills(
          event.systemPromptOptions.skills,
          { cwd: ctx.cwd, prompt: triggerPrompt },
        );
      }
    }
    const selectedTools = event.systemPromptOptions.selectedTools ?? [];
    cacheIdentity = {
      provider: ctx.model?.provider ?? "",
      modelId: ctx.model?.id ?? "no-model",
      thinking: ctx.model?.reasoning ? pi.getThinkingLevel() : "off",
      toolSurfaceFingerprint: fingerprintCacheSurface(selectedTools),
      systemPromptFingerprint: fingerprintCacheSurface(event.systemPrompt),
    };
  });

  pi.on("turn_start", (_event, ctx) => {
    turn0ShellObservations.clear();
    turn0FailedEdits.clear();
    if (
      typeof ctx.getSystemPrompt !== "function" ||
      typeof pi.getActiveTools !== "function"
    ) {
      return;
    }
    cacheIdentity = {
      provider: ctx.model?.provider ?? "",
      modelId: ctx.model?.id ?? "no-model",
      thinking: ctx.model?.reasoning ? pi.getThinkingLevel() : "off",
      toolSurfaceFingerprint: fingerprintCacheSurface(pi.getActiveTools()),
      systemPromptFingerprint: fingerprintCacheSurface(ctx.getSystemPrompt()),
    };
  });

  pi.on("message_start", (event) => {
    if (event.message.role === "assistant") resetMessageTracking();
  });

  pi.on("message_update", (event) => {
    if (event.message.role !== "assistant") return;

    const streamEvent = event.assistantMessageEvent;
    if (streamEvent.type === "toolcall_delta") {
      sawToolCall = true;
      return;
    }
    if (
      streamEvent.type !== "text_delta" &&
      streamEvent.type !== "thinking_delta"
    )
      return;
    if (!streamEvent.delta) return;

    const now = Date.now();
    if (contentStreamStart === null) {
      contentStreamStart = now;
      firstContentDeltaCharacters = streamEvent.delta.length;
    }
    lastContentDeltaAt = now;
    contentCharacters += streamEvent.delta.length;
    contentDeltaCount += 1;

    const elapsedMs = now - contentStreamStart;
    const streamedCharacters = contentCharacters - firstContentDeltaCharacters;
    if (
      contentDeltaCount < 2 ||
      elapsedMs <= 0 ||
      streamedCharacters <= 0 ||
      now - lastLiveUpdate < LIVE_UPDATE_INTERVAL_MS
    ) {
      return;
    }
    lastLiveUpdate = now;

    state = {
      ...state,
      tokensPerSecond:
        estimateContentTokens(streamedCharacters) / (elapsedMs / 1000),
    };
    publish();
  });

  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "assistant") return;

    sawToolCall ||= event.message.content.some(
      (block) => block.type === "toolCall",
    );

    if (contentStreamStart !== null && contentCharacters > 0) {
      const streamEnd = lastContentDeltaAt ?? contentStreamStart;
      const streamMs = streamEnd - contentStreamStart;
      const estimatedFirstDeltaTokens = estimateContentTokens(
        firstContentDeltaCharacters,
      );
      // Measure tokens received after the first content event over the interval
      // from the first event to the last. This avoids counting an initial chunk
      // as if it were generated instantaneously at t=0.
      const streamedTokens =
        !sawToolCall && event.message.usage.output > 0
          ? Math.max(0, event.message.usage.output - estimatedFirstDeltaTokens)
          : Math.max(
              0,
              estimateContentTokens(contentCharacters) -
                estimatedFirstDeltaTokens,
            );

      // A single event or a sub-50ms burst has no useful observable cadence.
      if (contentDeltaCount >= 2 && streamMs >= 50 && streamedTokens > 0) {
        runContentTokens += streamedTokens;
        runContentStreamMs += streamMs;
        state = {
          ...state,
          tokensPerSecond: runContentTokens / (runContentStreamMs / 1000),
        };
      }
    }

    resetMessageTracking();
    refresh(ctx);
  });

  pi.on("tool_call", (event, ctx) => {
    staleVerification.observeToolCall(event);
    thrashSensor.observeToolCall(event, ctx?.cwd);
    if (
      (event.toolName === "bash" || event.toolName === "powershell") &&
      event.input &&
      typeof event.input === "object" &&
      typeof (event.input as { command?: unknown }).command === "string"
    ) {
      pendingShellCommands.set(
        event.toolCallId,
        (event.input as { command: string }).command,
      );
    }
    return undefined;
  });

  pi.on("tool_result", (event, ctx) => {
    const shellCmd = pendingShellCommands.get(event.toolCallId);
    pendingShellCommands.delete(event.toolCallId);

    let verificationEvidence: VerificationEvidence | undefined;
    let verificationNotice: string | undefined;
    if (
      (event.toolName === "bash" || event.toolName === "powershell") &&
      shellCmd &&
      isVerificationCommand(shellCmd)
    ) {
      const scopeKey = `${ctx.cwd ?? ""}::${normalizeCommandKey(shellCmd, event.toolName) ?? shellCmd.trim()}`;
      verificationEvidence = analyzeVerificationExecution({
        command: shellCmd,
        scopeKey,
        isError: Boolean(event.isError),
        exitCode: extractShellExitCode(event),
        rawOutput: extractToolOutputText(event),
      });
      if (event.parentToolCallId === undefined) {
        verificationNotice = verificationDelta.observe(verificationEvidence);
      }
    }

    staleVerification.observeToolResult(event, verificationEvidence);
    thrashSensor.observeToolResult(event, verificationEvidence);
    // Observe shell/codemode and failed-edit metadata read-only; never mutate tool_result directly
    // so structuredContent (e.g. codemode), TUI renderers/edit.js deduplication, and raw JSONL remain intact.
    if (
      event.toolName === "bash" ||
      event.toolName === "powershell" ||
      event.toolName === "codemode"
    ) {
      const exitCode = extractShellExitCode(event);
      let rescuedHeadBlock: string | undefined;
      const fullOutputPath = (
        event.details as { fullOutputPath?: string } | undefined
      )?.fullOutputPath;
      if (event.parentToolCallId === undefined) {
        const trunc = (
          event.details as
            | {
                truncation?: {
                  truncated?: boolean;
                  totalLines?: number;
                  outputLines?: number;
                  lastLinePartial?: boolean;
                };
                fullOutputPath?: string;
              }
            | undefined
        )?.truncation;
        const structured = event.structuredContent as
          | { output?: unknown; truncated?: unknown }
          | undefined;
        if (
          trunc?.truncated === true &&
          typeof structured?.output === "string" &&
          structured.output.length > 0
        ) {
          rescuedHeadBlock =
            rescueTruncatedShellHead({
              fullOutput: structured.output,
              fullTruncated: Boolean(structured.truncated),
              totalLines: trunc.totalLines,
              outputLines: trunc.outputLines,
              lastLinePartial: trunc.lastLinePartial,
              isError: Boolean(event.isError),
              fullOutputPath,
            }) ?? undefined;
        }
      }
      turn0ShellObservations.set(event.toolCallId, {
        isError: Boolean(event.isError),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(rescuedHeadBlock ? { rescuedHeadBlock } : {}),
        ...(fullOutputPath ? { fullOutputPath } : {}),
        ...(verificationNotice ? { verificationNotice } : {}),
      });
    } else if (
      event.parentToolCallId === undefined &&
      event.toolName === "edit" &&
      event.isError
    ) {
      const errorText = Array.isArray(event.content)
        ? event.content
            .filter(
              (c): c is { type: "text"; text: string } =>
                c?.type === "text" && typeof c.text === "string",
            )
            .map((c) => c.text)
            .join("\n")
        : "";
      if (errorText && event.input && typeof event.input === "object") {
        turn0FailedEdits.set(event.toolCallId, {
          input: event.input as Record<string, unknown>,
          errorText,
        });
      }
    } else if (
      event.parentToolCallId === undefined &&
      (event.toolName === "write" ||
        event.toolName === "edit" ||
        event.toolName === "agent") &&
      !event.isError &&
      turn0FailedEdits.size > 0
    ) {
      const overwrittenAbsPaths = new Set<string>();
      if (event.toolName === "write" || event.toolName === "edit") {
        const rawPath = (event.input as { path?: unknown } | undefined)?.path;
        if (typeof rawPath === "string") {
          overwrittenAbsPaths.add(
            path.resolve(ctx.cwd, rawPath.replace(/^@+/u, "")),
          );
        }
      } else if (event.toolName === "agent") {
        const details = event.details as
          | {
              op?: unknown;
              applied?: unknown;
              dryRun?: unknown;
              target?: unknown;
              touchedPaths?: unknown;
            }
          | undefined;
        if (
          details?.op === "apply" &&
          details.applied === true &&
          details.dryRun !== true &&
          (details.target === undefined || details.target === "parent") &&
          Array.isArray(details.touchedPaths)
        ) {
          for (const tp of details.touchedPaths) {
            if (typeof tp === "string") {
              overwrittenAbsPaths.add(path.resolve(ctx.cwd, tp));
            }
          }
        }
      }
      if (overwrittenAbsPaths.size > 0) {
        for (const [callId, failed] of turn0FailedEdits) {
          const targetPath =
            typeof failed.input.path === "string"
              ? path.resolve(ctx.cwd, failed.input.path.replace(/^@+/u, ""))
              : undefined;
          if (targetPath && overwrittenAbsPaths.has(targetPath)) {
            turn0FailedEdits.set(callId, {
              ...failed,
              overwrittenInSameTurn: true,
            });
          }
        }
      }
    }
    return undefined;
  });

  pi.on("turn_end", (event, ctx) => {
    syncSessionMetrics(ctx);
    refresh(ctx);
    // Failed/cancelled responses may carry placeholder zero usage. They do
    // not establish a cache observation or replace the last valid baseline.
    if (
      event.message?.role === "assistant" &&
      event.message.stopReason !== "error" &&
      event.message.stopReason !== "aborted" &&
      cacheIdentity
    ) {
      pi.events.emit(
        CACHE_DIAGNOSTICS_CHANNEL,
        cacheDiagnostics.observe({
          turnIndex: event.turnIndex,
          identity: cacheIdentity,
          usage: event.message.usage,
        }),
      );
    }

    if (
      event.outcome === "completed" &&
      Array.isArray(event.toolResults) &&
      event.toolResults.length > 0 &&
      Array.isArray(event.entries)
    ) {
      // Adjust baseline tokens for any context_edit drafts already emitted by earlier turn_end handlers (e.g. context_fold).
      const editedIds = new Set(
        event.entries.flatMap((entry) =>
          entry.type === "context_edit" ? [entry.targetId] : [],
        ),
      );
      let priorDraftSavedTokens = 0;
      if (Array.isArray(event.context?.contextEntries) && editedIds.size > 0) {
        for (const projected of event.context.contextEntries) {
          if (!editedIds.has(projected.sourceEntry.id)) continue;
          const sourceChars = JSON.stringify(projected.sourceEntry).length;
          const projectedChars = JSON.stringify(projected.messages).length;
          if (sourceChars > projectedChars) {
            priorDraftSavedTokens += Math.floor(
              (sourceChars - projectedChars) / CHARS_PER_ESTIMATED_TOKEN,
            );
          }
        }
      }
      const baselineContextTokens =
        state.contextTokens === null
          ? null
          : Math.max(0, state.contextTokens - priorDraftSavedTokens);

      const compactionSettings =
        typeof pi.getSettings === "function"
          ? (
              pi.getSettings() as
                | {
                    compaction?: {
                      enabled?: boolean;
                      reserveTokens?: number;
                      modelOverrides?: Record<
                        string,
                        { reserveTokens?: number }
                      >;
                    };
                  }
                | undefined
            )?.compaction
          : undefined;
      const modelKey = ctx.model
        ? `${ctx.model.provider}/${ctx.model.id}`
        : undefined;
      const effectiveReserveTokens =
        (modelKey
          ? compactionSettings?.modelOverrides?.[modelKey]?.reserveTokens
          : undefined) ??
        compactionSettings?.reserveTokens ??
        DEFAULT_COMPACTION_RESERVE_TOKENS;
      const effectiveCompactionEnabled = compactionSettings?.enabled ?? true;

      const activeTools =
        typeof pi.getActiveTools === "function"
          ? pi.getActiveTools()
          : ["read"];
      const canReadWorkspaceFiles = activeTools.includes("read");
      const canUseAgentTool =
        !isBoundChildSessionManager(ctx.sessionManager) &&
        activeTools.includes("agent");

      const modelCost = (
        ctx.model as
          | { cost?: { input?: number; cacheRead?: number } }
          | undefined
      )?.cost;
      const cacheReadCostRatio =
        modelCost &&
        typeof modelCost.input === "number" &&
        modelCost.input > 0 &&
        typeof modelCost.cacheRead === "number" &&
        modelCost.cacheRead > 0 &&
        modelCost.cacheRead < modelCost.input
          ? modelCost.cacheRead / modelCost.input
          : undefined;

      const folding =
        Array.isArray(event.context?.contextEntries) &&
        Array.isArray(event.toolResultEntryIds)
          ? planTurnEndContextFolding({
              contextEntries: event.context.contextEntries,
              currentTurnToolResultIds: new Set(event.toolResultEntryIds),
              alreadyEditedTargetIds: editedIds,
              canReadWorkspaceFiles,
              turn0ShellObservations,
              turn0FailedEdits,
              cwd: ctx.cwd,
              offloadRootDir: canReadWorkspaceFiles ? getAgentDir() : undefined,
              sessionScope: ctx.sessionManager?.getSessionId?.(),
              contextTokens: baselineContextTokens,
              contextWindow: state.contextWindow,
              reserveTokens: effectiveReserveTokens,
              compactionEnabled: effectiveCompactionEnabled,
              ...(cacheReadCostRatio !== undefined
                ? { cacheReadCostRatio }
                : {}),
            })
          : {
              edits: [],
              provenanceDrafts: [],
              savedChars: 0,
              savedTokensEstimate: 0,
            };
      turn0ShellObservations.clear();
      turn0FailedEdits.clear();

      const adjustedContextTokens =
        baselineContextTokens === null
          ? null
          : Math.max(0, baselineContextTokens - folding.savedTokensEstimate);

      const meterLine = resourceMeter.observe({
        contextTokens: adjustedContextTokens,
        contextWindow: state.contextWindow,
        turnIndex: event.turnIndex,
        cachePercent: state.cachePercent,
        cost: state.cost,
        elapsedMs: runStartedAt === null ? null : Date.now() - runStartedAt,
      });

      const thrashLine = thrashSensor.evaluateAtTurnEnd({
        turnIndex: event.turnIndex,
        canUseAgentTool,
        currentModelKey: modelKey,
        getRoleModels: canUseAgentTool
          ? () => loadSetupConfig().subagents.roleModels
          : undefined,
      });

      if (folding.edits.length > 0 || meterLine || thrashLine) {
        return {
          entries: [
            ...event.entries,
            ...folding.edits,
            ...(folding.provenanceDrafts ?? []),
            ...(meterLine
              ? [
                  {
                    type: "custom_message" as const,
                    customType: RESOURCE_METER_CUSTOM_TYPE,
                    content: meterLine,
                    display: false,
                  },
                ]
              : []),
            ...(thrashLine
              ? [
                  {
                    type: "custom_message" as const,
                    customType: THRASH_SENSOR_CUSTOM_TYPE,
                    content: thrashLine,
                    display: false,
                  },
                ]
              : []),
          ],
        };
      }
    }
    return undefined;
  });

  // Compaction and branch moves rewrite history, so the cached percentage is
  // stale the moment they land. Pi reports unknown occupancy until the next
  // assistant reply, which is the honest state to show.
  pi.on("session_compact", (event, ctx) => {
    cacheDiagnostics.mark("compaction");
    resourceMeter.reset();
    cachedLedger = undefined;
    try {
      const compactionId = event?.compactionEntry?.id;
      if (
        compactionId &&
        ctx.sessionManager &&
        typeof pi.appendEntry === "function"
      ) {
        const branch = walkActiveBranchEntries(ctx.sessionManager);
        if (branch.length > 0) {
          const ledger = buildCompactionLedger({
            branch,
            compactionEntryId: compactionId,
            cwd: ctx.cwd,
          });
          pi.appendEntry(COMPACTION_LEDGER_ENTRY_TYPE, {
            compactionId,
            xml: ledger.xml,
          });
          const sessionId = ctx.sessionManager.getSessionId?.() ?? "";
          cachedLedger = { sessionId, compactionId, xml: ledger.xml };
        }
      }
    } catch {
      // Never fail compaction handling if optional session metadata is stubbed.
    }
    syncSessionMetrics(ctx);
    refresh(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    cacheDiagnostics.mark("branch-change");
    resourceMeter.reset();
    staleVerification.reset();
    thrashSensor.reset();
    verificationDelta.reset();
    pendingShellCommands.clear();
    cachedLedger = undefined;
    syncSessionMetrics(ctx);
    refresh(ctx);
  });

  pi.on("context_with_system", (event, ctx) => {
    const messages = event.messages;
    if (!Array.isArray(messages) || messages.length === 0) return undefined;
    let hasSummaryMsg = false;
    for (const msg of messages) {
      if (msg.role === "compactionSummary" || msg.role === "branchSummary") {
        hasSummaryMsg = true;
        break;
      }
    }
    if (!hasSummaryMsg) return undefined;

    let ledgerXml = "";
    const branch = ctx.sessionManager
      ? walkActiveBranchEntries(ctx.sessionManager)
      : [];
    if (branch.length > 0) {
      const sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
      let latestCompactionId: string | undefined;
      for (let i = branch.length - 1; i >= 0; i--) {
        if (branch[i]!.type === "compaction") {
          latestCompactionId = branch[i]!.id;
          break;
        }
      }
      if (latestCompactionId) {
        if (
          cachedLedger &&
          cachedLedger.sessionId === sessionId &&
          cachedLedger.compactionId === latestCompactionId
        ) {
          ledgerXml = cachedLedger.xml;
        } else {
          const resolved = resolveActiveCompactionLedgerXml({
            branch,
            cwd: ctx.cwd,
          });
          if (resolved) {
            ledgerXml = resolved.xml;
            cachedLedger = {
              sessionId,
              compactionId: resolved.compactionId,
              xml: resolved.xml,
            };
          }
        }
      }
    }

    let changed = false;
    const nextMessages = messages.map((msg) => {
      if (
        msg.role === "compactionSummary" &&
        ledgerXml.length > 0 &&
        typeof msg.summary === "string" &&
        !msg.summary.includes(EXECUTION_LEDGER_OPEN_TAG)
      ) {
        changed = true;
        return {
          ...msg,
          summary: `${msg.summary}\n\n${ledgerXml}`,
        };
      }
      if (
        msg.role === "branchSummary" &&
        typeof msg.summary === "string" &&
        !msg.summary.includes("[branch-state-notice]")
      ) {
        changed = true;
        return {
          ...msg,
          summary: `${msg.summary}${BRANCH_STATE_NOTICE}`,
        };
      }
      return msg;
    });

    return changed ? { messages: nextMessages } : undefined;
  });

  pi.on("agent_before_settle", (event) => {
    if (
      event.outcome !== "completed" ||
      event.continue ||
      event.context.pendingMessages.length > 0
    ) {
      return undefined;
    }
    const notice = staleVerification.checkBeforeSettle();
    if (!notice) return undefined;
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message" as const,
          customType: STALE_VERIFICATION_CUSTOM_TYPE,
          content: notice,
          display: false,
        },
      ],
      continue: true,
    };
  });

  pi.on("agent_settled", (_event, ctx) => {
    runStartedAt = null;
    staleVerification.reset();
    thrashSensor.reset();
    state = { ...state, generating: false };
    refresh(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    releaseBoundChildSessionManager(ctx?.sessionManager);
    stopRefreshListener();
    currentContext = undefined;
    sessionMetrics.reset();
    cacheDiagnostics.reset();
    resourceMeter.reset();
    staleVerification.reset();
    thrashSensor.reset();
    verificationDelta.reset();
    pendingShellCommands.clear();
    turn0ShellObservations.clear();
    turn0FailedEdits.clear();
    runStartedAt = null;
    cacheIdentity = undefined;
    cachedLedger = undefined;
  });
}
