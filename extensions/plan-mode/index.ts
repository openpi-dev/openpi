/**
 * plan-mode: explore read-only, then get explicit approval before writing.
 *
 * `/plan` arms a session flag; while armed, a `tool_call` handler allows only
 * explicitly read-only tools and tells the model to finish planning instead.
 * `bash` is judged per command rather than as a whole (see `bash-policy.ts`),
 * because history and diffs are what a plan is grounded in.
 * `/plan done` asks the model to finalize through `plan_ready`; that explicit
 * terminating tool records the complete plan while keeping the write gate
 * closed. A later `/plan` lets the user continue planning or prefill an
 * implementation prompt in this session or a fresh linked session.
 *
 * SCOPE, deliberately stated: a `tool_call` handler gates only THIS
 * interactive session. It cannot reach a headless subagent's or a workflow
 * child's writes — those run in their own sessions.
 *
 * Delegation is still allowed, because that limitation is answered elsewhere:
 * `agent({ op: "spawn" })` narrows a child to `PLAN_MODE_CHILD_TOOLS` (see
 * `../shared/plan-mode-state.ts`), and a child tool allowlist is enforced by
 * the harness rather than by prompt. Blocking it outright was the first
 * answer and it was the wrong trade: parallel read-only exploration, kept out
 * of the main context, is one of the most useful things to do while planning.
 * `workflow` stays blocked because `agent_type` is optional and the DSL has
 * no run-wide plan-mode narrowing: an untyped or implementation call may
 * still write. `agent({ op: "send" })` stays blocked because it resumes a child that
 * may predate the plan and still hold the full tool set.
 */

import { isDeepStrictEqual } from "node:util";
import {
  buildSessionProjection,
  type ContextEvent,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  getMarkdownTheme,
  keyHint,
} from "@earendil-works/pi-coding-agent";
import { Markdown, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  AUTHORITY_CHANNEL,
  LOADOUT_CHANNEL,
  createDispatchGuard,
  type SessionAuthority,
  createExecutionAuthority,
} from "../shared/execution-authority.ts";
import {
  PLAN_MODE_CHILD_TOOLS,
  CODE_MODE_OWNERSHIP_CHANNEL,
  PLAN_MODE_CHANNEL,
  type PlanModeState,
} from "../shared/plan-mode-state.ts";
import {
  isCanonicalInspection,
  isNativeToolSource,
} from "../shared/child-session.ts";
import { sanitizeTerminalText } from "../shared/terminal-text.ts";
import {
  OPENPI_TOOL_SURFACE,
  isOwnedToolAvailable,
  patchOwnedTools,
} from "../shared/tool-surface.ts";
import { notifyWebCommand } from "../shared/web-command-feedback.ts";
import { planBashDecision } from "./bash-policy.ts";
import { registerExecutionControl } from "../shared/execution-control.ts";
import {
  PlanControlError,
  projectPlanControl,
  registerPlanControl,
} from "./control.ts";

import {
  MAX_READY_PLAN_CHARS,
  MAX_READY_PLAN_UTF8_BYTES,
  type PersistedPlanModeState,
  PLAN_MODE_STATE_ENTRY,
  readPlanModeStateEntry,
  restorePlanModeState,
} from "./persisted-state.ts";

type ContextMessage = ContextEvent["messages"][number];

function contextMessageIdentity(message: ContextMessage) {
  const id =
    message.role === "toolResult"
      ? message.toolCallId
      : message.role === "custom"
        ? message.customType
        : message.role === "branchSummary"
          ? message.fromId
          : undefined;
  return JSON.stringify([message.role, message.timestamp, id]);
}

function countContextIdentities(identities: Iterable<string>) {
  const counts = new Map<string, number>();
  for (const identity of identities)
    counts.set(identity, (counts.get(identity) ?? 0) + 1);
  return counts;
}

export {
  MAX_READY_PLAN_CHARS,
  MAX_READY_PLAN_UTF8_BYTES,
  type PersistedPlanModeState,
  PLAN_MODE_STATE_ENTRY,
  type RestoredPlanModeState,
  restorePlanModeState,
} from "./persisted-state.ts";

const PLAN_PREVIEW_LINES = 10;
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function latestAssistantToolCallCount(entries: readonly unknown[]) {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (!isRecord(entry) || entry.type !== "message") continue;
    const message = entry.message;
    if (!isRecord(message) || message.role !== "assistant") continue;
    if (!Array.isArray(message.content)) return 0;
    return message.content.filter(
      (part) => isRecord(part) && part.type === "toolCall",
    ).length;
  }
  return 0;
}

export function planReadyBatchDecision(toolName: string, callCount: number) {
  if (toolName !== "plan_ready" || callCount === 1) return;
  return {
    block: true as const,
    reason:
      "plan_ready must be the only tool call in its assistant message so Pi can terminate planning deterministically. Retry it alone after the other tool results return.",
  };
}

export const PLAN_READY_ACTIONS = {
  continue: "Continue planning",
  current: "Implement in this session",
  fresh: "Start a fresh session",
  off: "Turn plan mode off",
} as const;

/** Menu label for the same effect as `/plan done`. */
const FINALIZE_NOW = "Finalize now";

export function buildPlanImplementationPrompt(plan: string) {
  return [
    "Implement the approved plan below. Re-check the repository state before editing, follow the project instructions, and verify the finished change.",
    "",
    "--- APPROVED PLAN ---",
    plan,
    "--- END APPROVED PLAN ---",
  ].join("\n");
}

/**
 * Fail-closed allow-list for planning. Unknown and newly installed tools are
 * blocked until they are deliberately classified here as observational.
 * `bash` is absent from this set on purpose but is NOT blocked outright:
 * whether an arbitrary command is read-only cannot be decided by tool name, so
 * it is decided one level down, per command, by `planBashDecision`.
 */
export const PLAN_SAFE_TOOLS = new Set([
  // Local repository investigation.
  "read",
  "grep",
  "find",
  "ls",
  "git_show",
  "git_diff",
  "git_log",
  // Web research without write actions.
  "web_search",
  "source_check",
  "fetch_content",
  "get_search_content",
  // Read-only inspection of work already in flight.
  "workflow_status",
  // An explicit user clarification.
  "ask_user",
  // The model's explicit, terminating transition from planning to ready.
  "plan_ready",
]);

const EXAMPLE_GUIDANCE =
  "Include exact inputs and expected outputs confirmed via ask_user in the acceptance criteria so /plan fresh retains them. These examples do not authorize implementation.";

export const BLOCK_REASON =
  'Plan mode is active: no changes yet. Keep investigating with read-only tools (read, Pi\'s grep/find/ls tools when they are available, read-only rg/fd/ls shell commands, git_log/git_diff/git_show, web search, read-only bash like git log/status, and agent({ op: "spawn" }) for parallel exploration — planning children get read-only tools). Raw git diff/show and diff-generating git log forms are blocked; use the structured Git tools instead. When the plan is decision-complete, call plan_ready alone with the complete Markdown plan; the user then chooses the next action with `/plan`, or cancels with `/plan off`. ' +
  EXAMPLE_GUIDANCE;

const READY_PLAN_CONTEXT =
  "The plan is ready. Only scoped child cancellation remains available until the user explicitly chooses a Plan action or exits planning. Do not start implementation.";

const INACTIVE_PLAN_CONTEXT =
  "Current Session state: Plan mode is inactive. Earlier Plan-mode restrictions in this conversation are historical and no longer apply. Exiting Plan mode does not authorize implementation of a previous plan; follow the user's current request and normal permissions.";

export function planToolCallDecision(
  toolName: string,
  input?: Record<string, unknown>,
) {
  // Creating a worktree changes Git metadata before the child even starts;
  // delegation is safe in plan mode only in the existing checkout.
  if (toolName === "agent") {
    if (input?.op === "check" || input?.op === "wait" || input?.op === "cancel")
      return;
    // Only a fresh child receives the planning allowlist. Sending to a
    // pre-existing session could resume a write-capable child.
    if (input?.op !== "spawn")
      return { block: true as const, reason: BLOCK_REASON };
    if (input.isolation === undefined) return;
    return {
      block: true as const,
      reason: `Plan mode cannot create an isolated worktree. Omit isolation for read-only delegation. ${BLOCK_REASON}`,
    };
  }
  if (PLAN_SAFE_TOOLS.has(toolName)) return;
  // bash is decided per command, not per tool: the read-only investigation a
  // plan is built on (history, diffs, PR state) lives behind it.
  if (toolName === "bash") {
    const decision = planBashDecision(input?.command);
    if (decision.allowed) return;
    return {
      block: true as const,
      reason: `${decision.reason ?? "plan mode could not verify this command is read-only"}. ${BLOCK_REASON}`,
    };
  }
  return { block: true as const, reason: BLOCK_REASON };
}

// Pi replaces extension modules on /reload but keeps the SessionManager.
const reloadKey = Symbol.for("openpi.execution.reload");
const host = globalThis as typeof globalThis & {
  [reloadKey]?: WeakMap<
    object,
    { id?: string; authority: SessionAuthority; suspended: boolean }
  >;
};
const reloads = (host[reloadKey] ??= new WeakMap());

export default function planMode(pi: ExtensionAPI) {
  let planning = false;
  let authority = createExecutionAuthority();
  let sessionId: string | undefined;
  const canonical = (name: string) => {
    const tools = pi.getAllTools?.() ?? [];
    if (PLAN_MODE_CHILD_TOOLS.includes(name))
      return isCanonicalInspection(name, tools);
    const source = tools.find((tool) => tool.name === name)?.sourceInfo;
    if (name === "bash")
      return (
        !!source &&
        isNativeToolSource(name, source) &&
        !pi.getSettings?.().shellCommandPrefix
      );
    const owner =
      name === "agent"
        ? "subagents"
        : name === "plan_ready"
          ? "plan"
          : name === "ask_user"
            ? "interaction"
            : name === "workflow_status"
              ? "workflows"
              : undefined;
    return !!owner && !!source && isOwnedToolAvailable(pi, owner, name);
  };
  const nativeCodeMode = (name: string) => {
    if (name !== "codemode") return false;
    const source = pi
      .getAllTools?.()
      .find((tool) => tool.name === name)?.sourceInfo;
    return source?.source === "builtin" && source.path === "builtin:codemode";
  };
  const guard = createDispatchGuard(
    () => authority,
    (name, input) => canonical(name) && !planToolCallDecision(name, input),
    nativeCodeMode,
  );
  let guarded = new Set<string>();
  const prepareLoadout: typeof guard = (loadout) => {
    guard(loadout);
    guarded = new Set(loadout.registered.map((tool) => tool.name));
    return undefined;
  };
  pi.events?.on?.(LOADOUT_CHANNEL, (loadout) =>
    prepareLoadout(loadout as Parameters<typeof guard>[0]),
  );
  pi.events?.on?.(AUTHORITY_CHANNEL, (receive) => {
    if (typeof receive === "function") receive(authority);
  });
  // A headless Pi host without UI/command bindings can reload the extension
  // runner without emitting session_start. Adopt its handoff on first use.
  const recoverReload = (ctx: ExtensionContext) => {
    if (reloads.has(ctx.sessionManager)) startSession(true, ctx);
  };
  pi.on("agent_start", (_event, ctx) => {
    recoverReload(ctx);
    authority.startTurn();
  });
  pi.on("agent_settled", () => authority.endTurn());
  pi.on("tool_execution_end", (event) => {
    authority.endCall(event.toolCallId, event.isError ? "failed" : "completed");
  });
  const changeWrites = (ctx: ExtensionContext, pause: boolean) => {
    const receipt = pause ? authority.pauseWrites() : authority.resumeWrites();
    setStatus(ctx);
    if (ctx.hasUI)
      ctx.ui.setStatus("pause-writes", pause ? "writes paused" : undefined);
    return receipt;
  };
  pi.registerCommand("pause-writes", {
    description: "Revoke controlled writes and report outstanding effects",
    async handler(_args, ctx) {
      recoverReload(ctx);
      const receipt = changeWrites(ctx, true);
      ctx.ui.notify(receipt.lines.join("\n"), "info");
    },
  });
  pi.registerCommand("resume-writes", {
    description: "Grant fresh write authority subject to Plan mode",
    async handler(_args, ctx) {
      recoverReload(ctx);
      const receipt = changeWrites(ctx, false);
      ctx.ui.notify(receipt.lines[0]!, "info");
    },
  });
  let suspendedCodeMode = false;
  let unregisterControl: (() => void) | undefined;
  let readyPlan: string | undefined;
  let pendingImplementationApproval:
    | { revision: string | null; prompt: string; beforeAgentStart: boolean }
    | undefined;
  const syncPlanTool = () => {
    patchOwnedTools(pi, "plan", {
      ...(planning
        ? { enable: OPENPI_TOOL_SURFACE.plan.boundary }
        : { disable: OPENPI_TOOL_SURFACE.plan.boundary }),
    });
    if (
      typeof pi.getActiveTools !== "function" ||
      typeof pi.setActiveTools !== "function"
    ) {
      return;
    }
    const active = pi.getActiveTools();
    if (planning || authority.paused) {
      // Pi's native `codemode.mode: "only"` hides direct tool declarations while
      // plan mode's fail-closed allowlist blocks `codemode`. Suspend `codemode`
      // for the planning boundary so read-only tools stay directly usable.
      if (active.includes("codemode")) {
        let managed = false;
        pi.events.emit(CODE_MODE_OWNERSHIP_CHANNEL, () => {
          managed = true;
        });
        suspendedCodeMode = !managed;
        pi.setActiveTools(active.filter((name) => name !== "codemode"));
      }
      return;
    }
    if (suspendedCodeMode) {
      suspendedCodeMode = false;
      const hasCodeMode =
        typeof pi.getAllTools !== "function" ||
        pi.getAllTools().some((tool) => tool.name === "codemode");
      if (hasCodeMode && !active.includes("codemode")) {
        pi.setActiveTools([...active, "codemode"]);
      }
    }
  };

  /**
   * Publish the stance and reflect it in the footer. Every place `planning`
   * changes goes through here, because a subagent spawned while the broadcast
   * was stale would be a child with write tools during a plan — the one thing
   * this extension exists to prevent.
   */
  const setStatus = (ctx: {
    hasUI: boolean;
    ui: { setStatus: (key: string, value?: string) => void };
  }) => {
    authority.setPlanning(planning);
    syncPlanTool();
    pi.events.emit(PLAN_MODE_CHANNEL, { planning } satisfies PlanModeState);
    if (!ctx.hasUI) return;
    ctx.ui.setStatus(
      "plan-mode",
      readyPlan ? "plan ready" : planning ? "plan mode" : undefined,
    );
  };

  const commitPlanState = (
    state: PersistedPlanModeState,
    ctx: {
      hasUI: boolean;
      ui: { setStatus: (key: string, value?: string) => void };
    },
  ) => {
    // Persist before mutating memory: a failed append must never open the gate
    // or discard a ready plan only in RAM.
    pi.appendEntry(PLAN_MODE_STATE_ENTRY, state);
    planning = state.status !== "inactive";
    readyPlan = state.status === "ready" ? state.plan : undefined;
    setStatus(ctx);
  };

  const clearPlan = (ctx: {
    hasUI: boolean;
    ui: { setStatus: (key: string, value?: string) => void };
  }) => {
    commitPlanState({ version: 1, status: "inactive" }, ctx);
  };

  const continuePlanning = (ctx: ExtensionCommandContext) => {
    commitPlanState({ version: 1, status: "planning" }, ctx);
    notifyWebCommand(
      ctx,
      "Still in plan mode. Enter the revision you want; writes remain blocked.",
      "info",
    );
  };

  const implementHere = (ctx: ExtensionCommandContext) => {
    if (!readyPlan) {
      notifyWebCommand(ctx, "No ready plan is available.", "warning");
      return;
    }
    if (!ctx.hasUI) {
      notifyWebCommand(
        ctx,
        "Use the plan controls above the message box to review and submit the implementation prompt in Web.",
        "warning",
      );
      return;
    }
    const prompt = buildPlanImplementationPrompt(readyPlan);
    ctx.ui.setEditorText(prompt);
    clearPlan(ctx);
    notifyWebCommand(
      ctx,
      "Plan mode is off. Review the implementation prompt, then submit it when ready.",
      "info",
    );
  };

  const implementFresh = async (ctx: ExtensionCommandContext) => {
    if (!readyPlan) {
      notifyWebCommand(ctx, "No ready plan is available.", "warning");
      return;
    }
    if (!ctx.hasUI) {
      notifyWebCommand(
        ctx,
        "Web cannot start a fresh implementation session. The plan remains ready; use the plan controls above the message box to implement it in this session.",
        "warning",
      );
      return;
    }
    const prompt = buildPlanImplementationPrompt(readyPlan);
    const parentSession = ctx.sessionManager.getSessionFile();
    await ctx.waitForIdle();
    const result = await ctx.newSession({
      ...(parentSession ? { parentSession } : {}),
      withSession: async (nextCtx) => {
        nextCtx.ui.setEditorText(prompt);
        nextCtx.ui.notify(
          "Fresh implementation session ready. Review the prompt, then submit it when ready.",
          "info",
        );
      },
    });
    if (result.cancelled) {
      notifyWebCommand(
        ctx,
        "Fresh session cancelled; the plan is still ready.",
        "info",
      );
    }
  };

  const showReadyActions = async (ctx: ExtensionCommandContext) => {
    if (!readyPlan) {
      notifyWebCommand(ctx, "No ready plan is available.", "warning");
      return;
    }
    if (!ctx.hasUI) {
      notifyWebCommand(
        ctx,
        "Use the plan controls above the message box to prepare an implementation prompt, or `/plan off` to exit without implementing. Web does not support a fresh-session handoff.",
        "warning",
      );
      return;
    }
    const choice = await ctx.ui.select(
      "Plan Ready — choose what happens next",
      Object.values(PLAN_READY_ACTIONS),
    );
    if (choice === PLAN_READY_ACTIONS.continue) {
      continuePlanning(ctx);
    } else if (choice === PLAN_READY_ACTIONS.current) {
      implementHere(ctx);
    } else if (choice === PLAN_READY_ACTIONS.fresh) {
      await implementFresh(ctx);
    } else if (choice === PLAN_READY_ACTIONS.off) {
      clearPlan(ctx);
      notifyWebCommand(ctx, "Plan mode is off.", "info");
    }
  };

  const requestPlanFinalization = () => {
    pi.sendMessage(
      {
        customType: "plan-finalize-requested",
        content:
          "Finalize the plan now. Resolve any remaining material ambiguity with ask_user; otherwise call plan_ready alone with the complete implementation-ready Markdown plan. Do not implement it.",
        display: true,
        details: {},
      },
      { deliverAs: "followUp", triggerTurn: true },
    );
  };

  pi.registerTool({
    name: "plan_ready",
    prepareLoadout,
    label: "Plan Ready",
    exposure: "model-only",
    description:
      "Finish an active Plan Mode workflow with the complete implementation-ready Markdown plan. Call it alone as the final action only after research and material user decisions are complete.",
    promptSnippet:
      "Complete active Plan Mode with one explicit implementation-ready plan",
    promptGuidelines: [
      EXAMPLE_GUIDANCE,
      "When Plan Mode is active and the plan is decision-complete, call plan_ready alone as the final action with the complete Markdown plan; do not infer approval or begin implementation.",
    ],
    parameters: Type.Object({
      plan: Type.String({
        minLength: 1,
        maxLength: MAX_READY_PLAN_CHARS,
        description: "The complete implementation-ready Markdown plan",
      }),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) {
        return {
          content: [
            { type: "text" as const, text: "Plan completion cancelled." },
          ],
          details: { status: "cancelled" as const },
          terminate: true,
        };
      }
      if (!planning) {
        throw new Error("plan_ready requires active Plan Mode.");
      }
      if (readyPlan) {
        throw new Error(
          "A plan is already ready for this Plan Mode episode; use `/plan` to continue planning or prepare implementation.",
        );
      }
      const plan = sanitizeTerminalText(params.plan).trim();
      if (!plan) throw new Error("plan_ready requires a non-empty plan.");
      if (
        new TextEncoder().encode(plan).byteLength > MAX_READY_PLAN_UTF8_BYTES
      ) {
        throw new Error(
          `plan_ready plans must be at most ${MAX_READY_PLAN_UTF8_BYTES} UTF-8 bytes.`,
        );
      }
      commitPlanState({ version: 1, status: "ready", plan }, ctx);
      notifyWebCommand(
        ctx,
        "Plan ready. Run `/plan` to continue planning or prepare implementation.",
        "info",
      );
      return {
        content: [
          {
            type: "text" as const,
            text: `Plan ready for explicit user action. No implementation has started.\n\n${plan}`,
          },
        ],
        details: { status: "ready" as const, plan },
        terminate: true,
      };
    },
    /**
     * Render a completed plan for the TUI. Collapsed shows the line count
     * plus a bounded preview (PLAN_PREVIEW_LINES) with an expand hint;
     * expanded renders the full plan as Markdown. Pi only reflects the
     * expanded flag — it never truncates custom renderer output, so this
     * renderer owns the collapsed/expanded contract.
     */
    renderResult(result, { expanded }, theme) {
      const plan = (result.details as { plan?: string } | undefined)?.plan;
      if (!plan) {
        // Failed invocations (not in plan mode, empty plan, size cap, abort)
        // produce {content:[{text:reason}], details:{}} from agent-loop's
        // createErrorToolResult; surface the real reason instead of a
        // placeholder, mirroring agent({ op: "spawn" })'s fallback.
        const first = result.content?.[0];
        return new Text(
          first?.type === "text"
            ? first.text
            : theme.fg("muted", "(no plan content)"),
          0,
          0,
        );
      }
      if (!expanded) {
        // Bound the collapsed preview by rendered rows, not source lines: a
        // single long source line wraps into many terminal rows at narrow
        // widths, so render the body at the caller's width, keep the first
        // PLAN_PREVIEW_LINES rows, and truncate every row to the viewport
        // width (same contract as renderWaitResult's fixedRows).
        const body = new Text(
          plan
            .split("\n")
            .map((line) => theme.fg("toolOutput", line))
            .join("\n"),
          0,
          0,
        );
        return {
          render(width: number) {
            const bodyRows = body.render(width);
            const shown = bodyRows.slice(0, PLAN_PREVIEW_LINES);
            const hidden = bodyRows.length - shown.length;
            const header = theme.fg(
              "muted",
              `Plan ready · ${plan.split("\n").length} lines`,
            );
            const rows = [header, ...shown];
            if (hidden > 0) {
              // The hint gets its own row: tucking it into the header tail
              // lets a narrow viewport clip it away along with the rest of
              // the header, hiding the expand affordance exactly when the
              // preview is clipped.
              rows.push(keyHint("app.tools.expand", "to expand"));
              rows.push(theme.fg("muted", `... (${hidden} more rows)`));
            }
            return rows.map((row) => truncateToWidth(row, Math.max(1, width)));
          },
          invalidate() {
            body.invalidate();
          },
        };
      }
      // A plan is prose to read, not source to inspect. Without a renderer the
      // TUI falls back to plain text and shows raw Markdown syntax.
      return new Markdown(plan, 0, 0, getMarkdownTheme());
    },
  });

  pi.registerCommand("plan", {
    description:
      "Plan read-only, then use an explicit Plan Ready action: `/plan`, `/plan done`, `/plan implement`, `/plan fresh`, `/plan off`",
    handler: async (rawArgs, ctx) => {
      recoverReload(ctx);
      const action = rawArgs.trim().toLowerCase();

      if (action === "off" || action === "cancel") {
        clearPlan(ctx);
        notifyWebCommand(
          ctx,
          "Plan mode off. No implementation was started.",
          "info",
        );
        return;
      }

      if (action === "implement" || action === "current") {
        implementHere(ctx);
        return;
      }

      if (action === "fresh") {
        await implementFresh(ctx);
        return;
      }

      if (action === "done" || action === "approve") {
        if (readyPlan) {
          await showReadyActions(ctx);
          return;
        }
        if (!planning) {
          notifyWebCommand(ctx, "Plan mode is not active.", "warning");
          return;
        }
        requestPlanFinalization();
        return;
      }

      if (readyPlan && !action) {
        await showReadyActions(ctx);
        return;
      }

      if (planning) {
        if (!ctx.hasUI) {
          notifyWebCommand(
            ctx,
            "Plan mode is already active. `/plan done` requests completion; `/plan off` cancels.",
            "info",
          );
          return;
        }
        const choice = await ctx.ui.select(
          "Plan Mode — choose what happens next",
          [PLAN_READY_ACTIONS.continue, FINALIZE_NOW, PLAN_READY_ACTIONS.off],
        );
        if (choice === PLAN_READY_ACTIONS.continue) {
          notifyWebCommand(
            ctx,
            "Plan mode is already active. `/plan done` requests completion; `/plan off` cancels.",
            "info",
          );
        } else if (choice === FINALIZE_NOW) {
          requestPlanFinalization();
        } else if (choice === PLAN_READY_ACTIONS.off) {
          clearPlan(ctx);
          notifyWebCommand(ctx, "Plan mode is off.", "info");
        }
        return;
      }

      commitPlanState({ version: 1, status: "planning" }, ctx);
      const objective = rawArgs.trim();
      pi.sendMessage(
        {
          customType: "plan-mode-armed",
          content:
            `Plan mode is on: investigate and propose a plan, but do not change anything yet. Edits and writes are blocked until the user explicitly chooses an implementation action. For files use the read tool, Pi's \`ls\`, \`grep\` and \`find\` tools when they are available, or read-only \`rg\`/\`fd\`/\`ls\` shell commands. Use \`git_log\`, \`git_diff\` and \`git_show\` for history and changes; they disable repository external diff and textconv programs. Bash is limited to read-only git and gh commands such as \`git log\`, \`git status\`, \`git blame\` and \`gh pr view\` — raw Git commands that render diffs are blocked, and every Bash call must be one plain command with no pipes or redirects. You can still delegate with \`agent({ op: "spawn" })\` to explore several parts of the codebase at once: children spawned while planning receive read-only tools, so use them for investigation rather than for work to be done later.${objective ? `\n\nPlan for: ${objective}` : ""}` +
            "\n\nUse read-only tools to ground the plan. When it is decision-complete, call `plan_ready` alone with the complete Markdown plan. That records the plan but does not start implementation; the user chooses the next action with `/plan`.",
          display: true,
          details: {},
        },
        { deliverAs: "followUp", triggerTurn: true },
      );
    },
  });

  pi.on("tool_call", (event, ctx) => {
    const token = authority.bindCall(event.toolCallId, event.parentToolCallId);
    const decision =
      planToolCallDecision(event.toolName, event.input) ??
      (canonical(event.toolName)
        ? undefined
        : { block: true as const, reason: BLOCK_REASON });
    const spawn = event.toolName === "agent" && event.input?.op === "spawn";
    if (!decision && event.toolName === "agent" && event.input?.op === "cancel")
      return;
    if (!planning) {
      if (!decision && !spawn) return;
      // A named role may be observational. Runtime checks its resolved tools
      // (including custom overrides) before admission.
      if (
        spawn &&
        !decision &&
        ["explorer", "advisor", "reviewer"].includes(
          String(event.input.agent_type),
        ) &&
        token &&
        !token.isEffectAuthorized()
      )
        return;
      if (!token?.isEffectAuthorized()) return authority.deny();
      if (!guarded.has(event.toolName))
        return {
          block: true,
          reason: "Execution guard unavailable. Writes denied.",
        };
      // Keep the original grant bound for nested dispatch. Only the nested
      // effects count toward draining, even while the script is still running.
      if (nativeCodeMode(event.toolName)) return;
      const kind =
        event.toolName === "agent" &&
        (event.input.op === "apply" || event.input.op === "trial")
          ? event.input.op
          : event.parentToolCallId
            ? "nested_tool"
            : "parent_tool";
      authority.trackCall(event.toolCallId, kind);
      return;
    }
    if (readyPlan) {
      if (decision) authority.deny();
      return {
        block: true as const,
        reason:
          "The plan is ready and the write gate remains closed. Wait for the user to choose the next action with `/plan` or turn it off with `/plan off`; do not call more tools.",
      };
    }
    const batchDecision =
      event.toolName === "plan_ready"
        ? planReadyBatchDecision(
            event.toolName,
            latestAssistantToolCallCount(ctx.sessionManager.getBranch()),
          )
        : undefined;
    if (batchDecision) return batchDecision;
    if (decision) authority.deny();
    return decision;
  });

  const restoreRuntimeState = (ctx: ExtensionContext) => {
    pendingImplementationApproval = undefined;
    const restored = restorePlanModeState(ctx.sessionManager.getBranch());
    planning = restored.planning;
    readyPlan = restored.readyPlan;
    setStatus(ctx);
    if (restored.error) notifyWebCommand(ctx, restored.error, "error");
  };

  const bindControl = (ctx: ExtensionContext) => {
    unregisterControl?.();
    const unbind = registerPlanControl(ctx.sessionManager, (request) => {
      if (request.action === "cancel") {
        if (
          pendingImplementationApproval?.revision === request.expectedRevision
        )
          pendingImplementationApproval = undefined;
        return projectPlanControl(ctx.sessionManager.getBranch());
      }
      // Pi 1.2 marks the run busy before the admitted prompt's preflight callback.
      const admittedImplementation =
        request.action === "implement" &&
        pendingImplementationApproval?.revision === request.expectedRevision &&
        pendingImplementationApproval.beforeAgentStart;
      if (!ctx.isIdle() && !admittedImplementation)
        throw new PlanControlError(
          "Stop the current turn before changing Plan mode",
          "PLAN_BUSY",
          409,
        );
      const current = projectPlanControl(ctx.sessionManager.getBranch());
      if (current.revision !== request.expectedRevision)
        throw new PlanControlError(
          "Plan mode changed. Refresh before trying again.",
          "PLAN_CONFLICT",
          409,
        );
      if (request.action === "prepare" || request.action === "implement") {
        if (current.status !== "ready" || !readyPlan)
          throw new PlanControlError(
            "A ready plan is required before preparing implementation",
            "PLAN_CONFLICT",
            409,
          );
        const prompt = buildPlanImplementationPrompt(readyPlan);
        if (request.action === "prepare") return { ...current, prompt };
        if (!admittedImplementation)
          throw new PlanControlError(
            "Pi did not start the approved implementation prompt",
            "PLAN_CONFLICT",
            409,
          );
        clearPlan(ctx);
        pendingImplementationApproval = undefined;
        return {
          ...projectPlanControl(ctx.sessionManager.getBranch()),
          prompt,
        };
      }
      if (request.action === "authorize") {
        if (current.status !== "ready" || !readyPlan)
          throw new PlanControlError(
            "A ready plan is required before approving implementation",
            "PLAN_CONFLICT",
            409,
          );
        if (request.prompt.trim().length === 0)
          throw new PlanControlError(
            "An implementation prompt is required",
            "PLAN_CONFLICT",
            409,
          );
        pendingImplementationApproval = {
          revision: request.expectedRevision,
          prompt: request.prompt,
          beforeAgentStart: false,
        };
        return current;
      }
      if (
        request.enabled &&
        (current.status === "ready" || current.status === "invalid")
      )
        throw new PlanControlError(
          "Review or explicitly exit the current plan first",
          "PLAN_CONFLICT",
          409,
        );
      const target = request.enabled ? "planning" : "inactive";
      if (current.status !== target)
        commitPlanState({ version: 1, status: target }, ctx);
      return projectPlanControl(ctx.sessionManager.getBranch());
    });
    let unregisterExecution;
    try {
      unregisterExecution = registerExecutionControl(ctx.sessionManager, {
        captureAuthority: authority.captureAuthority,
        snapshot: authority.snapshot,
        subscribe: authority.subscribe,
        updateChildren: authority.updateChildren,
        pauseWrites: () => changeWrites(ctx, true),
        resumeWrites: () => changeWrites(ctx, false),
      });
    } catch (error) {
      unbind();
      throw error;
    }
    unregisterControl = () => {
      try {
        unregisterExecution();
      } finally {
        unbind();
      }
    };
  };

  const cleanBranchScanMemo = new WeakMap<
    object,
    {
      readonly sessionId: string | undefined;
      readonly leafId: string | null;
      readonly length: number;
    }
  >();

  // Project one reminder per persisted state entry, anchored at the entry's
  // position in the branch instead of appended at the tail: a tail message is
  // displaced by every new message, so request k is never a prefix of request
  // k+1 and the provider's prompt cache never hits. Reminder text derives only
  // from the entry itself, so history already sent never changes.
  pi.on("context", (event, ctx) => {
    const branch = ctx.sessionManager.getBranch();
    const sessionId =
      typeof ctx.sessionManager.getSessionId === "function"
        ? ctx.sessionManager.getSessionId()
        : undefined;
    const memo = cleanBranchScanMemo.get(ctx.sessionManager);
    const tailId = branch.length > 0 ? branch[branch.length - 1]!.id : null;
    if (memo && memo.sessionId === sessionId && memo.length <= branch.length) {
      const prefixMatches =
        memo.length === 0 || branch[memo.length - 1]?.id === memo.leafId;
      if (prefixMatches) {
        let foundInSuffix = false;
        for (let i = branch.length - 1; i >= memo.length; i--) {
          if (readPlanModeStateEntry(branch[i])) {
            foundInSuffix = true;
            break;
          }
        }
        if (!foundInSuffix) {
          cleanBranchScanMemo.set(ctx.sessionManager, {
            sessionId,
            leafId: tailId,
            length: branch.length,
          });
          return;
        }
      }
    }
    let stateEnd = branch.length;
    while (stateEnd > 0 && !readPlanModeStateEntry(branch[stateEnd - 1])) {
      stateEnd--;
    }
    if (stateEnd === 0) {
      cleanBranchScanMemo.set(ctx.sessionManager, {
        sessionId,
        leafId: tailId,
        length: branch.length,
      });
      return;
    }
    cleanBranchScanMemo.delete(ctx.sessionManager);
    const base = event.messages.filter(
      (message) =>
        message.role !== "custom" ||
        message.customType !== "openpi-plan-context",
    );
    const { entries: projected, messages: projectedMessages } =
      buildSessionProjection(branch);
    const visible = new Map(
      projected.map(({ sourceEntry, messages }) => [sourceEntry.id, messages]),
    );
    const anchored = new Map<number, (typeof base)[number]>();
    const baseIdentities = base.map(contextMessageIdentity);
    const baseCounts = countContextIdentities(baseIdentities);
    const projectedCounts = countContextIdentities(
      projectedMessages.map(contextMessageIdentity),
    );
    let cursor = 0;
    let previous: string | undefined;
    const advance = (entryId: string) => {
      for (const message of visible.get(entryId) ?? []) {
        // Pi clones the request before invoking context hooks. Earlier hooks
        // can change the body. Match repeated identities by order only when
        // their counts agree, since a deletion can make that order ambiguous.
        if (message.role === "system") continue;
        const identity = contextMessageIdentity(message);
        const canMatchEdited =
          baseCounts.get(identity) === projectedCounts.get(identity);
        for (let index = cursor; index < base.length; index++) {
          if (
            baseIdentities[index] !== identity ||
            (!canMatchEdited && !isDeepStrictEqual(base[index], message))
          )
            continue;
          cursor = index + 1;
          break;
        }
      }
    };
    // Pi projects a compaction summary before the retained range. States
    // from the summarized range share the anchor directly after the summary.
    const first = projected[0]?.sourceEntry;
    if (first?.type === "compaction") advance(first.id);
    for (const entry of branch.slice(0, stateEnd)) {
      if (entry.type !== "compaction") advance(entry.id);
      const state = readPlanModeStateEntry(entry);
      if (!state) continue;
      const content = state.planning
        ? state.readyPlan === undefined
          ? BLOCK_REASON
          : READY_PLAN_CONTEXT
        : INACTIVE_PLAN_CONTEXT;
      if (content === previous) continue;
      previous = content;
      let index = cursor;
      // A mid-turn plan_ready commit lands between the assistant tool call
      // and its results; never split a call from its toolResult run.
      while (base[index]?.role === "toolResult") index++;
      anchored.set(index, {
        role: "custom",
        customType: "openpi-plan-context",
        content,
        display: false,
        timestamp: Date.parse(entry.timestamp) || 0,
      });
    }
    const messages = [...base];
    for (const [index, reminder] of [...anchored].reverse())
      messages.splice(index, 0, reminder);
    return { messages };
  });

  // before_agent_start carries the raw user prompt, so use it only to bind an
  // explicit Web approval to the prompt Pi is about to admit. The context hook
  // above remains the single source of Plan instructions for provider calls.
  pi.on("before_agent_start", (event, ctx) => {
    recoverReload(ctx);
    if (
      "prompt" in event &&
      planning &&
      pendingImplementationApproval !== undefined &&
      event.prompt === pendingImplementationApproval.prompt
    )
      pendingImplementationApproval.beforeAgentStart = true;
  });

  const startSession = (reload: boolean, ctx: ExtensionContext) => {
    unregisterControl?.();
    unregisterControl = undefined;
    const id = ctx.sessionManager.getSessionId?.();
    const saved = reloads.get(ctx.sessionManager);
    reloads.delete(ctx.sessionManager);
    if (reload && id === (saved ? saved.id : sessionId)) {
      if (saved) {
        authority = saved.authority;
        suspendedCodeMode = saved.suspended;
      }
      authority.reload();
      if (
        typeof authority.snapshot !== "function" ||
        typeof authority.subscribe !== "function" ||
        typeof authority.updateChildren !== "function"
      ) {
        // Pre-Web owners have no notification channel for late effects.
        // Revoke old grants and carry their uncertainty under a new identity.
        const receipt = authority.buildQuiescenceReceipt();
        const unknown = receipt.running + receipt.unknown;
        const paused = authority.paused || unknown > 0;
        authority.pauseWrites();
        authority = createExecutionAuthority({
          generation: authority.generation,
          paused,
          unknown,
        });
      }
    } else {
      authority.pauseWrites();
      authority = createExecutionAuthority();
    }
    sessionId = id;
    // A host may explicitly exclude agent. Use the existing Plan boundary
    // hook to wrap that loadout too, restoring the exact active set immediately.
    if (
      !guarded.size &&
      pi.getAllTools?.().some((tool) => tool.name === "plan_ready")
    ) {
      const active = pi.getActiveTools();
      pi.setActiveTools([...active, "plan_ready"]);
      pi.setActiveTools(active);
    }
    if (ctx.hasUI)
      ctx.ui.setStatus(
        "pause-writes",
        authority.paused ? "writes paused" : undefined,
      );
    cleanBranchScanMemo.delete(ctx.sessionManager);
    restoreRuntimeState(ctx);
    bindControl(ctx);
  };
  pi.on("session_start", (event, ctx) =>
    startSession(event.reason === "reload", ctx),
  );

  pi.on("session_tree", (_event, ctx) => {
    recoverReload(ctx);
    authority.advance();
    cleanBranchScanMemo.delete(ctx.sessionManager);
    restoreRuntimeState(ctx);
    bindControl(ctx);
  });

  pi.on("session_shutdown", (event, ctx) => {
    unregisterControl?.();
    unregisterControl = undefined;
    if (event?.reason === "reload") {
      authority.advance();
      reloads.set(ctx.sessionManager, {
        id: sessionId,
        authority,
        suspended: suspendedCodeMode,
      });
    } else authority.pauseWrites();
    pendingImplementationApproval = undefined;
    planning = false;
    readyPlan = undefined;
    if (event?.reason !== "reload") syncPlanTool();
    // Broadcast without a ctx: subagents keeps its own copy of the stance, and
    // leaving it armed would restrict children in whatever session comes next.
    pi.events.emit(PLAN_MODE_CHANNEL, { planning } satisfies PlanModeState);
  });
}
