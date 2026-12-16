import * as path from "node:path";
import type { SubagentRoleModels } from "../shared/subagent-roles.ts";
import {
  analyzeVerificationExecution,
  type VerificationEvidence,
} from "./verification-evidence.ts";
import {
  classifyVerificationCommand,
  extractShellExitCode,
  extractToolOutputText,
  isBenignBooleanProbeExit1,
  isCodeOrConfigPath,
  isL1ExecutableCodeOrConfigPath,
  isVerificationCommand,
} from "./verification-guard.ts";
import { shellCommandMayMutate } from "./workspace-mutation-probe.ts";
import { sanitizeDisplayName } from "./workspace-map.ts";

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
  const rel = path.relative(cwd, abs).split(path.sep).join("/");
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
  let lastFailedScopeKey: string | undefined;
  let lastFailedCount: number | undefined;
  let lastFailureFingerprint: string | undefined;
  let lastFailureWasUnchanged = false;
  let madeProgressOnLatestFail = false;
  let mutatedSinceLastFailedVerification = false;
  let sawMutationSincePass = false;
  let baselinePreEditFailure = false;
  const mutationsSincePassByPath = new Map<string, number>();
  const failedEditsByPath = new Map<string, number>();
  const failedEditCountedForRootPath = new Set<string>();
  const failedVerificationCountedForRootScope = new Set<string>();
  let consecutiveFailedCommands = 0;
  let lastFailedCmdScope: string | undefined;
  let lastFailedCmdDisplay: string | undefined;
  let mutatedSinceLastFailedCmd = false;
  const failedCmdCountedForRootScope = new Set<string>();
  let nudgesEmitted = 0;
  let lastNudgeTurnIndex = -999;
  const evalStagnationByScope = new Map<
    string,
    { readonly command: string; readonly runs: number }
  >();

  const reset = () => {
    pendingCalls.clear();
    consecutiveFailedVerifications = 0;
    lastFailedVerificationCmd = undefined;
    lastFailedScopeKey = undefined;
    lastFailedCount = undefined;
    lastFailureFingerprint = undefined;
    lastFailureWasUnchanged = false;
    madeProgressOnLatestFail = false;
    mutatedSinceLastFailedVerification = false;
    sawMutationSincePass = false;
    baselinePreEditFailure = false;
    mutationsSincePassByPath.clear();
    failedEditsByPath.clear();
    failedEditCountedForRootPath.clear();
    failedVerificationCountedForRootScope.clear();
    consecutiveFailedCommands = 0;
    lastFailedCmdScope = undefined;
    lastFailedCmdDisplay = undefined;
    mutatedSinceLastFailedCmd = false;
    failedCmdCountedForRootScope.clear();
    nudgesEmitted = 0;
    lastNudgeTurnIndex = -999;
    evalStagnationByScope.clear();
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
    } else if (event.toolName === "agent" && input?.op === "apply") {
      pendingCalls.set(event.toolCallId, {
        toolName: "agent",
      });
    }
  };

  const observeToolResult = (
    event: {
      readonly toolCallId: string;
      readonly toolName: string;
      readonly parentToolCallId?: string;
      readonly isError: boolean;
      readonly content?: unknown;
      readonly details?: unknown;
      readonly structuredContent?: unknown;
    },
    precomputedEvidence?: VerificationEvidence,
  ) => {
    const pending = pendingCalls.get(event.toolCallId);
    pendingCalls.delete(event.toolCallId);

    if (event.toolName === "edit" || event.toolName === "write") {
      const target = pending?.targetPath;
      if (!target || !isCodeOrConfigPath(target)) return;
      if (event.isError && event.toolName === "edit") {
        // Count at most one failed edit per (parentToolCallId, path) so try/fallback scripts inside codemode don't false-alarm.
        if (event.parentToolCallId !== undefined) {
          const rootKey = `${event.parentToolCallId}\0${target}`;
          if (failedEditCountedForRootPath.has(rootKey)) return;
          failedEditCountedForRootPath.add(rootKey);
        }
        failedEditsByPath.set(target, (failedEditsByPath.get(target) ?? 0) + 1);
      } else if (!event.isError) {
        failedEditsByPath.delete(target);
        if (baselinePreEditFailure) {
          consecutiveFailedVerifications = 0;
          baselinePreEditFailure = false;
        }
        sawMutationSincePass = true;
        mutatedSinceLastFailedVerification = true;
        mutationsSincePassByPath.set(
          target,
          (mutationsSincePassByPath.get(target) ?? 0) + 1,
        );
      }
      return;
    }

    if (event.toolName === "agent" && !event.isError) {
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
        (details.target === undefined || details.target === "parent")
      ) {
        const touched = Array.isArray(details.touchedPaths)
          ? details.touchedPaths.filter(isCodeOrConfigPath)
          : [];
        const verifiedCmd = (details as { verifiedTrialCommand?: unknown })
          .verifiedTrialCommand;
        if (
          typeof verifiedCmd === "string" &&
          isVerificationCommand(verifiedCmd)
        ) {
          consecutiveFailedVerifications = 0;
          lastFailedVerificationCmd = undefined;
          lastFailedScopeKey = undefined;
          lastFailedCount = undefined;
          lastFailureFingerprint = undefined;
          madeProgressOnLatestFail = false;
          sawMutationSincePass = false;
          baselinePreEditFailure = false;
          mutationsSincePassByPath.clear();
          return;
        }
        for (const p of touched) {
          const clean = p.trim();
          if (!clean) continue;
          if (baselinePreEditFailure) {
            consecutiveFailedVerifications = 0;
            baselinePreEditFailure = false;
          }
          sawMutationSincePass = true;
          mutatedSinceLastFailedVerification = true;
          mutatedSinceLastFailedCmd = true;
          mutationsSincePassByPath.set(
            clean,
            (mutationsSincePassByPath.get(clean) ?? 0) + 1,
          );
        }
      }
      return;
    }

    if (event.toolName === "bash" || event.toolName === "powershell") {
      const cmd = pending?.command;
      const verifClass = classifyVerificationCommand(cmd);
      const exitCode = extractShellExitCode(event);
      if (!verifClass.isVerification || typeof cmd !== "string") {
        if (
          typeof cmd === "string" &&
          exitCode !== undefined &&
          shellCommandMayMutate(cmd, event.toolName)
        ) {
          const scopeKey = `${event.toolName}:${cmd.trim()}`;
          if (exitCode === 0) {
            consecutiveFailedCommands = 0;
            lastFailedCmdScope = undefined;
            lastFailedCmdDisplay = undefined;
            mutatedSinceLastFailedCmd = false;
          } else if (
            sawMutationSincePass &&
            !isBenignBooleanProbeExit1(
              cmd,
              event.toolName,
              exitCode,
              extractToolOutputText(event) ?? "",
            )
          ) {
            const nestedKey =
              event.parentToolCallId !== undefined
                ? `${event.parentToolCallId}\0${scopeKey}`
                : undefined;
            const alreadyCounted =
              nestedKey !== undefined &&
              failedCmdCountedForRootScope.has(nestedKey);
            if (nestedKey !== undefined) {
              failedCmdCountedForRootScope.add(nestedKey);
            }
            if (
              !alreadyCounted &&
              (consecutiveFailedCommands === 0 ||
                mutatedSinceLastFailedCmd ||
                lastFailedCmdScope === scopeKey)
            ) {
              consecutiveFailedCommands += 1;
            }
            mutatedSinceLastFailedCmd = false;
            lastFailedCmdScope = scopeKey;
            lastFailedCmdDisplay = shortCommand(cmd);
          }
        }
        return;
      }
      const evidence =
        precomputedEvidence ??
        analyzeVerificationExecution({
          command: cmd,
          scopeKey: `${event.toolName}:${cmd.trim()}`,
          isError: event.isError,
          exitCode,
          rawOutput: extractToolOutputText(event),
          exitCodeReliable: verifClass.exitCodeReliable,
        });
      if (evidence.outcome === "passed") {
        consecutiveFailedVerifications = 0;
        consecutiveFailedCommands = 0;
        lastFailedCmdScope = undefined;
        lastFailedCmdDisplay = undefined;
        mutatedSinceLastFailedCmd = false;
        lastFailedVerificationCmd = undefined;
        lastFailedScopeKey = undefined;
        lastFailedCount = undefined;
        lastFailureFingerprint = undefined;
        lastFailureWasUnchanged = false;
        madeProgressOnLatestFail = false;
        mutatedSinceLastFailedVerification = false;
        sawMutationSincePass = false;
        baselinePreEditFailure = false;
        mutationsSincePassByPath.clear();
      } else if (evidence.outcome === "failed") {
        // Count at most one identical failed verification per (parentToolCallId, scopeKey, fingerprint)
        // so scripted retries within a single codemode turn don't falsely escalate to multi-turn thrash.
        const nestedRepeatKey =
          event.parentToolCallId !== undefined
            ? `${event.parentToolCallId}\0${evidence.scopeKey}\0${evidence.failureFingerprint ?? ""}`
            : undefined;
        const alreadyCountedInParent =
          nestedRepeatKey !== undefined &&
          failedVerificationCountedForRootScope.has(nestedRepeatKey);
        if (nestedRepeatKey !== undefined) {
          failedVerificationCountedForRootScope.add(nestedRepeatKey);
        }
        const currFailCount =
          evidence.counts?.failed ??
          (evidence.failingCases.length > 0
            ? evidence.failingCases.length
            : undefined);
        // Suppress false thrash alarm when failure count strictly decreased on the same scope!
        madeProgressOnLatestFail =
          lastFailedScopeKey === evidence.scopeKey &&
          lastFailedCount !== undefined &&
          currFailCount !== undefined &&
          currFailCount > 0 &&
          currFailCount < lastFailedCount;
        // Distinct pre-fix reproduction probes (with zero code mutations in between) are normal
        // diagnosis, not thrashing. Only count repeated failures after a mutation or an identical
        // unchanged failure on the same scope.
        const exactFingerprintMatch =
          lastFailedScopeKey === evidence.scopeKey &&
          lastFailureFingerprint !== undefined &&
          evidence.failureFingerprint !== undefined &&
          lastFailureFingerprint === evidence.failureFingerprint;
        const sameUnchangedFailure =
          lastFailedScopeKey === evidence.scopeKey &&
          (lastFailureFingerprint === undefined ||
            evidence.failureFingerprint === undefined ||
            lastFailureFingerprint === evidence.failureFingerprint);
        if (
          !alreadyCountedInParent &&
          (consecutiveFailedVerifications === 0 ||
            mutatedSinceLastFailedVerification ||
            sameUnchangedFailure)
        ) {
          if (consecutiveFailedVerifications === 0 && !sawMutationSincePass) {
            baselinePreEditFailure = true;
          }
          consecutiveFailedVerifications += 1;
        }
        mutatedSinceLastFailedVerification = false;
        lastFailedVerificationCmd = shortCommand(cmd);
        lastFailedScopeKey = evidence.scopeKey;
        lastFailedCount = currFailCount;
        lastFailureFingerprint = evidence.failureFingerprint;
        lastFailureWasUnchanged = exactFingerprintMatch;
      }
      // Note: `zero-tests` / `all-skipped` / `collection-only` neither clear failure state nor establish progress!
    }
  };

  const observeEvaluationStagnation = (options: {
    readonly scopeKey: string;
    readonly command: string;
    readonly stagnantPostEditRuns: number;
    readonly comparable: boolean;
  }) => {
    if (!options.comparable || options.stagnantPostEditRuns < 3) {
      evalStagnationByScope.delete(options.scopeKey);
      return;
    }
    evalStagnationByScope.set(options.scopeKey, {
      command: shortCommand(options.command),
      runs: options.stagnantPostEditRuns,
    });
  };

  const evaluateAtTurnEnd = (options: {
    readonly turnIndex: number;
    readonly canUseAgentTool?: boolean;
    readonly codemodeOnly?: boolean;
    readonly currentModelKey?: string;
    readonly roleModels?: SubagentRoleModels;
    readonly getRoleModels?: () => SubagentRoleModels | undefined;
  }): string | null => {
    if (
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

    let failedEditHotspot: { path: string; count: number } | undefined;
    for (const [p, count] of failedEditsByPath) {
      if (
        count >= 3 &&
        (!failedEditHotspot || count > failedEditHotspot.count)
      ) {
        failedEditHotspot = { path: p, count };
      }
    }

    let evalStagnationHotspot:
      | { scopeKey: string; command: string; runs: number }
      | undefined;
    for (const [scopeKey, entry] of evalStagnationByScope) {
      if (
        entry.runs >= 3 &&
        (!evalStagnationHotspot || entry.runs > evalStagnationHotspot.runs)
      ) {
        evalStagnationHotspot = {
          scopeKey,
          command: entry.command,
          runs: entry.runs,
        };
      }
    }

    const triggeredByRepeatedTestFail =
      consecutiveFailedVerifications >= 2 && !madeProgressOnLatestFail;
    const triggeredByFileChurn =
      consecutiveFailedVerifications >= 1 &&
      !madeProgressOnLatestFail &&
      churnHotspot !== undefined;
    const triggeredByFailedEdits = failedEditHotspot !== undefined;
    const triggeredByEvalStagnation = evalStagnationHotspot !== undefined;
    const triggeredByRepeatedCmdFail = consecutiveFailedCommands >= 3;

    if (
      !triggeredByRepeatedTestFail &&
      !triggeredByFileChurn &&
      !triggeredByFailedEdits &&
      !triggeredByEvalStagnation &&
      !triggeredByRepeatedCmdFail
    ) {
      return null;
    }

    nudgesEmitted += 1;
    lastNudgeTurnIndex = options.turnIndex;

    if (
      triggeredByRepeatedCmdFail &&
      !triggeredByRepeatedTestFail &&
      !triggeredByFileChurn &&
      !triggeredByFailedEdits &&
      !triggeredByEvalStagnation
    ) {
      const failCount = consecutiveFailedCommands;
      const failedCmd = lastFailedCmdDisplay;
      consecutiveFailedCommands = 0;
      return `[thrash-sensor] Observed ${failCount} consecutive post-edit non-zero exits${failedCmd ? ` (\`${failedCmd}\`)` : ""}. Consider batching multiple candidate hypotheses in one codemode script or re-checking assumptions.`;
    }

    if (
      triggeredByFailedEdits &&
      failedEditHotspot &&
      !triggeredByRepeatedTestFail &&
      !triggeredByFileChurn
    ) {
      return `[thrash-sensor] Observed ${failedEditHotspot.count} consecutive failed edits on \`${sanitizeDisplayName(failedEditHotspot.path)}\`.`;
    }

    if (
      triggeredByEvalStagnation &&
      evalStagnationHotspot &&
      !triggeredByRepeatedTestFail &&
      !triggeredByFileChurn
    ) {
      evalStagnationByScope.delete(evalStagnationHotspot.scopeKey);
      return `[thrash-sensor] Observed ${evalStagnationHotspot.runs} consecutive post-edit runs of \`${evalStagnationHotspot.command}\` with no new metric extremum.`;
    }

    const unchangedNote =
      lastFailureWasUnchanged && lastFailureFingerprint
        ? ` [unchanged: ${lastFailureFingerprint.slice(0, 96)}]`
        : "";
    const symptom =
      triggeredByFileChurn && churnHotspot
        ? `${churnHotspot.count} unverified edits on \`${sanitizeDisplayName(churnHotspot.path)}\` with ${consecutiveFailedVerifications} failing check(s)${unchangedNote}`
        : `${consecutiveFailedVerifications} consecutive verification failures without error reduction${lastFailedVerificationCmd ? ` (\`${lastFailedVerificationCmd}\`)` : ""}${unchangedNote}`;

    return `[thrash-sensor] Observed ${symptom}.`;
  };

  const observeShellMutations = (changedPaths: readonly string[]) => {
    for (const raw of changedPaths) {
      const clean = raw.trim();
      if (!clean || !isL1ExecutableCodeOrConfigPath(clean)) continue;
      if (baselinePreEditFailure) {
        consecutiveFailedVerifications = 0;
        baselinePreEditFailure = false;
      }
      sawMutationSincePass = true;
      mutatedSinceLastFailedVerification = true;
      mutatedSinceLastFailedCmd = true;
      mutationsSincePassByPath.set(
        clean,
        (mutationsSincePassByPath.get(clean) ?? 0) + 1,
      );
    }
  };

  return {
    reset,
    observeToolCall,
    observeToolResult,
    observeShellMutations,
    observeEvaluationStagnation,
    evaluateAtTurnEnd,
  };
}
