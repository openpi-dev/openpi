/**
 * Legacy Plan Mode fail-closed compatibility shim.
 *
 * Interactive `/plan` planning turns, `plan_ready`, and `git_*` inspection
 * tools have been retired from the active harness. This lightweight shim
 * preserves safety and host-compatibility commitments with zero model-visible
 * tool or system-prompt overhead:
 *
 * 1. Historical session branches persisted while `planning` or `ready` (or
 *    with a malformed sidecar entry) fail closed on `tool_call` instead of
 *    silently opening writes until explicitly exited via `/plan off` or Web
 *    Plan control (`action: "mode", enabled: false`).
 * 2. Registering the slash command `plan` (invisible to LLM requests) keeps
 *    Web command-discovery compatibility (`support: "plan"`) so Web can exit
 *    legacy locked sessions, and prevents `/plan <task>` from falling through
 *    Pi's unknown-command path into an unrestricted writable model turn.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { notifyWebCommand } from "../shared/web-command-feedback.ts";
import {
  PlanControlError,
  projectPlanControl,
  registerPlanControl,
} from "./control.ts";
import {
  PLAN_MODE_STATE_ENTRY,
  type PersistedPlanModeState,
  restorePlanModeState,
} from "./persisted-state.ts";

export {
  MAX_READY_PLAN_CHARS,
  MAX_READY_PLAN_UTF8_BYTES,
  PLAN_MODE_STATE_ENTRY,
  type PersistedPlanModeState,
  type RestoredPlanModeState,
  restorePlanModeState,
} from "./persisted-state.ts";

const LEGACY_BLOCK_REASON =
  "Legacy Plan Mode state is active in this historical session; tool execution remains fail-closed until Plan Mode is exited with `/plan off`.";

export default function planMode(pi: ExtensionAPI) {
  let planning = false;
  let unregisterControl: (() => void) | undefined;

  const commitPlanState = (
    state: PersistedPlanModeState,
    ctx: ExtensionContext,
  ) => {
    pi.appendEntry(PLAN_MODE_STATE_ENTRY, state);
    planning = restorePlanModeState(ctx.sessionManager.getBranch()).planning;
  };

  const restoreRuntimeState = (ctx: ExtensionContext) => {
    const restored = restorePlanModeState(ctx.sessionManager.getBranch());
    planning = restored.planning;
    if (restored.error) notifyWebCommand(ctx, restored.error, "error");
  };

  const bindControl = (ctx: ExtensionContext) => {
    unregisterControl?.();
    unregisterControl = registerPlanControl(ctx.sessionManager, (request) => {
      if (request.action === "cancel") {
        return projectPlanControl(ctx.sessionManager.getBranch());
      }
      if (!ctx.isIdle()) {
        throw new PlanControlError(
          "Stop the current turn before changing Plan mode",
          "PLAN_BUSY",
          409,
        );
      }
      const current = projectPlanControl(ctx.sessionManager.getBranch());
      if (current.revision !== request.expectedRevision) {
        throw new PlanControlError(
          "Plan mode changed. Refresh before trying again.",
          "PLAN_CONFLICT",
          409,
        );
      }
      if (request.action === "mode" && !request.enabled) {
        if (current.status !== "inactive") {
          commitPlanState({ version: 1, status: "inactive" }, ctx);
        }
        return projectPlanControl(ctx.sessionManager.getBranch());
      }
      throw new PlanControlError(
        "Plan mode has been retired; exit the legacy plan state to continue.",
        "PLAN_CONTROL_UNAVAILABLE",
        501,
      );
    });
  };

  pi.registerCommand("plan", {
    description:
      "Exit legacy Plan Mode state (`/plan off`); planning mode is retired",
    handler: async (rawArgs, ctx) => {
      const arg = rawArgs.trim().toLowerCase();
      if (arg === "off") {
        if (!ctx.isIdle()) {
          notifyWebCommand(
            ctx,
            "Stop the current turn before exiting Plan Mode.",
            "error",
          );
          return;
        }
        const current = projectPlanControl(ctx.sessionManager.getBranch());
        if (current.status !== "inactive") {
          commitPlanState({ version: 1, status: "inactive" }, ctx);
          notifyWebCommand(ctx, "Legacy Plan Mode cleared.", "info");
        } else {
          notifyWebCommand(ctx, "Plan Mode is already inactive.", "info");
        }
        return;
      }
      notifyWebCommand(
        ctx,
        planning
          ? "Plan Mode has been retired; run `/plan off` to unlock this legacy session."
          : "Plan Mode has been retired; send your request directly without `/plan`.",
        planning ? "warning" : "info",
      );
    },
  });

  pi.on("tool_call", () => {
    if (!planning) return;
    return {
      block: true as const,
      reason: LEGACY_BLOCK_REASON,
    };
  });

  pi.on("session_start", (_event, ctx) => {
    restoreRuntimeState(ctx);
    bindControl(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    restoreRuntimeState(ctx);
    bindControl(ctx);
  });

  pi.on("session_shutdown", () => {
    unregisterControl?.();
    unregisterControl = undefined;
    planning = false;
  });
}
