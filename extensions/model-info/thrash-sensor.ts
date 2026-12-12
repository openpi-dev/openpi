import * as path from "node:path";
import type { SubagentRoleModels } from "../shared/subagent-roles.ts";
import {
  extractShellExitCode,
  isCodeOrConfigPath,
  isVerificationCommand,
} from "./verification-guard.ts";

export const THRASH_SENSOR_CUSTOM_TYPE = "openpi-thrash-sensor";
const MAX_THRASH_NUDGES_PER_RUN = 2;
const THRASH_COOLDOWN_TURNS = 3;

interface PendingObservedCall {
  readonly toolName: string;
  readonly command?: string;
  readonly targetPath?: string;
}

function shortCommand(cmd: string): string {
  const clean = cmd.trim().replace(/\s+/gu, " ");
  return clean.length <= 56 ? clean : `${clean.slice(0, 55)}…`;
}

function normalizeTargetPath(rawPath: string, cwd?: string): string {
  const clean = rawPath.replace(/^@+/u, "").trim();
  if (!clean || !cwd) return clean;
  const abs = path.resolve(cwd, clean);
  const rel = path.relative(cwd, abs);
  return !rel.startsWith("..") && !path.isAbsolute(rel) ? rel || "." : clean;
}

/**
 * Zero-overhead runtime thrash / spin sensor.
 *
 * Emits 0 tokens during normal progress. Only when hard runtime evidence shows
 * the active run is spinning in a local blind spot (>= 2 consecutive failing
 * verification runs, or >= 3 edits to the same file across failing checks),
 * appends a bounded 1-line hint at `turn_end` (100% append-only, 0% KV-cache
 * invalidation) suggesting isolated `snapshot` trial or blind `reviewer`/`advisor`.
 */
export function createThrashSensorTracker() {
  const pendingCalls = new Map<string, PendingObservedCall>();
  let consecutiveFailedVerifications = 0;
  let lastFailedVerificationCmd: string | undefined;
  const mutationsSincePassByPath = new Map<string, number>();
  const failedEditsByPath = new Map<string, number>();
  let nudgesEmitted = 0;
  let lastNudgeTurnIndex = -999;

  const reset = () => {
    pendingCalls.clear();
    consecutiveFailedVerifications = 0;
    lastFailedVerificationCmd = undefined;
    mutationsSincePassByPath.clear();
    failedEditsByPath.clear();
    nudgesEmitted = 0;
    lastNudgeTurnIndex = -999;
  };

  const observeToolCall = (
    event: {
      readonly toolCallId: string;
      readonly toolName: string;
      readonly parentToolCallId?: string;
      readonly input?: unknown;
    },
    cwd?: string,
  ) => {
    if (event.parentToolCallId !== undefined) return;
    const input =
      event.input && typeof event.input === "object"
        ? (event.input as Record<string, unknown>)
        : undefined;
    if (event.toolName === "bash" || event.toolName === "powershell") {
      pendingCalls.set(event.toolCallId, {
        toolName: event.toolName,
        ...(typeof input?.command === "string"
          ? { command: input.command }
          : {}),
      });
    } else if (event.toolName === "edit" || event.toolName === "write") {
      const targetPath =
        typeof input?.path === "string"
          ? normalizeTargetPath(input.path, cwd)
          : undefined;
      pendingCalls.set(event.toolCallId, {
        toolName: event.toolName,
        ...(targetPath ? { targetPath } : {}),
      });
    }
  };

  const observeToolResult = (event: {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly parentToolCallId?: string;
    readonly isError: boolean;
    readonly details?: unknown;
    readonly structuredContent?: unknown;
  }) => {
    if (event.parentToolCallId !== undefined) return;
    const pending = pendingCalls.get(event.toolCallId);
    pendingCalls.delete(event.toolCallId);

    if (event.toolName === "edit" || event.toolName === "write") {
      const target = pending?.targetPath;
      if (!target || !isCodeOrConfigPath(target)) return;
      if (event.isError && event.toolName === "edit") {
        failedEditsByPath.set(target, (failedEditsByPath.get(target) ?? 0) + 1);
      } else if (!event.isError) {
        failedEditsByPath.delete(target);
        mutationsSincePassByPath.set(
          target,
          (mutationsSincePassByPath.get(target) ?? 0) + 1,
        );
      }
      return;
    }

    if (event.toolName === "bash" || event.toolName === "powershell") {
      const cmd = pending?.command;
      if (!isVerificationCommand(cmd)) return;
      const exitCode = extractShellExitCode(event);
      const passed =
        !event.isError && (exitCode === undefined || exitCode === 0);
      if (passed) {
        consecutiveFailedVerifications = 0;
        lastFailedVerificationCmd = undefined;
        mutationsSincePassByPath.clear();
      } else {
        consecutiveFailedVerifications += 1;
        lastFailedVerificationCmd = shortCommand(cmd);
      }
    }
  };

  const evaluateAtTurnEnd = (options: {
    readonly turnIndex: number;
    readonly canUseAgentTool: boolean;
    readonly currentModelKey?: string;
    readonly roleModels?: SubagentRoleModels;
  }): string | null => {
    if (
      !options.canUseAgentTool ||
      nudgesEmitted >= MAX_THRASH_NUDGES_PER_RUN ||
      options.turnIndex - lastNudgeTurnIndex < THRASH_COOLDOWN_TURNS
    ) {
      return null;
    }

    let churnHotspot: { path: string; count: number } | undefined;
    for (const [p, count] of mutationsSincePassByPath) {
      if (count >= 3 && (!churnHotspot || count > churnHotspot.count)) {
        churnHotspot = { path: p, count };
      }
    }

    const triggeredByRepeatedTestFail = consecutiveFailedVerifications >= 2;
    const triggeredByFileChurn =
      consecutiveFailedVerifications >= 1 && churnHotspot !== undefined;

    if (!triggeredByRepeatedTestFail && !triggeredByFileChurn) {
      return null;
    }

    nudgesEmitted += 1;
    lastNudgeTurnIndex = options.turnIndex;

    const criticModel =
      options.roleModels?.reviewer ?? options.roleModels?.advisor;
    const criticKey = criticModel
      ? `${criticModel.provider}/${criticModel.model}`
      : undefined;
    const criticRole = options.roleModels?.reviewer ? "reviewer" : "advisor";
    const heteroCriticHint =
      criticKey && criticKey !== options.currentModelKey
        ? ` or spawn a blind cross-model ${criticRole} (${criticKey})`
        : " or spawn a blind reviewer/advisor";

    const symptom =
      triggeredByFileChurn && churnHotspot
        ? `${churnHotspot.count} unverified edits on \`${churnHotspot.path}\` with ${consecutiveFailedVerifications} failing check(s)`
        : `${consecutiveFailedVerifications} consecutive verification failures${lastFailedVerificationCmd ? ` (\`${lastFailedVerificationCmd}\`)` : ""}`;

    return `[thrash-sensor] Observed ${symptom}. If stuck in a local hypothesis, step back and inspect root invariants, test an alternate fix in agent({ op: "spawn", isolation: "snapshot" }),${heteroCriticHint}.`;
  };

  return {
    reset,
    observeToolCall,
    observeToolResult,
    evaluateAtTurnEnd,
  };
}
