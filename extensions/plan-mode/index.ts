/**
 * Legacy Plan Mode fail-closed compatibility shim.
 *
 * Interactive `/plan`, `plan_ready`, and `git_*` inspection tools have been
 * retired from the active harness. This lightweight shim preserves two safety
 * and host-compatibility commitments with zero active tool/prompt overhead on
 * ordinary sessions:
 *
 * 1. Historical session branches persisted while `planning` or `ready` (or
 *    with a malformed sidecar entry) fail closed on `tool_call` instead of
 *    silently opening writes until explicitly exited.
 * 2. The Web runtime's `controlPlan` / `projectPlanControl` bridge stays
 *    registered so existing Web sessions can inspect status and exit legacy
 *    locked branches (`action: "mode", enabled: false`), while rejecting new
 *    Plan Mode activation (`410 PLAN_MODE_RETIRED`).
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
  "Legacy Plan Mode state is active in this historical session; tool execution remains fail-closed until Plan Mode is exited.";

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
        "PLAN_MODE_RETIRED",
        410,
      );
    });
  };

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
