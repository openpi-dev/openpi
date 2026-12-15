import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { formatCompactTokens } from "../shared/context-utilization.ts";
import { formatTurnDuration } from "../shared/duration.ts";

export const RESOURCE_METER_CUSTOM_TYPE = "openpi-resource-meter";

export const RESOURCE_METER_PERCENT_THRESHOLDS = [50, 75, 88] as const;
export const RESOURCE_METER_TOKEN_THRESHOLDS = [
  32_000, 64_000, 128_000, 256_000,
] as const;
export const DEFAULT_DEADLINE_REMAINING_THRESHOLDS_MS = [
  180_000, 75_000,
] as const;

export interface ExternalDeadline {
  readonly kind: "absolute" | "relative";
  readonly deadlineMonoMs: number;
  readonly budgetMs: number | null;
}

const SHARED_RELATIVE_DEADLINE_KEY = Symbol.for(
  "openpi.sharedRelativeDeadline",
);

interface SharedRelativeDeadlineEntry {
  readonly rawBudgetSec: string;
  readonly deadline: ExternalDeadline;
}

function sharedRelativeSlot(): { current?: SharedRelativeDeadlineEntry } {
  const host = globalThis as Record<
    symbol,
    { current?: SharedRelativeDeadlineEntry } | undefined
  >;
  host[SHARED_RELATIVE_DEADLINE_KEY] ??= {};
  return host[SHARED_RELATIVE_DEADLINE_KEY]!;
}

/** Reset the process-shared relative deadline anchor when the parent run settles. */
export function resetSharedRelativeDeadline() {
  sharedRelativeSlot().current = undefined;
}

/**
 * Resolves an optional authoritative external execution deadline from standard
 * environment variables (`OPENPI_DEADLINE_AT_MS` absolute epoch ms or
 * `OPENPI_TIME_BUDGET_SEC` seconds from parent run start). Preserves expired
 * absolute deadlines fail-closed and shares the parent's relative anchor with
 * in-process child sessions so children never restart the run budget.
 */
export function resolveExternalDeadline(
  env: Readonly<Record<string, string | undefined>> = process.env,
  nowWallMs = Date.now(),
  nowMonoMs = performance.now(),
  options?: { readonly useSharedRelativeAnchor?: boolean },
): ExternalDeadline | null {
  const rawDeadlineAt = env.OPENPI_DEADLINE_AT_MS?.trim();
  if (rawDeadlineAt) {
    const parsed = Number(rawDeadlineAt);
    if (Number.isFinite(parsed) && parsed > 0) {
      const remaining = parsed - nowWallMs;
      return {
        kind: "absolute",
        deadlineMonoMs: nowMonoMs + remaining,
        budgetMs: remaining > 0 ? remaining : null,
      };
    }
  }
  const rawBudgetSec = env.OPENPI_TIME_BUDGET_SEC?.trim();
  if (rawBudgetSec) {
    const parsed = Number(rawBudgetSec);
    if (Number.isFinite(parsed) && parsed >= 10) {
      const useShared = options?.useSharedRelativeAnchor ?? env === process.env;
      if (useShared) {
        const slot = sharedRelativeSlot();
        if (slot.current?.rawBudgetSec === rawBudgetSec) {
          return slot.current.deadline;
        }
        const budgetMs = Math.round(parsed * 1_000);
        const deadline: ExternalDeadline = {
          kind: "relative",
          deadlineMonoMs: nowMonoMs + budgetMs,
          budgetMs,
        };
        slot.current = { rawBudgetSec, deadline };
        return deadline;
      }
      const budgetMs = Math.round(parsed * 1_000);
      return {
        kind: "relative",
        deadlineMonoMs: nowMonoMs + budgetMs,
        budgetMs,
      };
    }
  }
  return null;
}

export function deadlineRemainingThresholdsMs(
  budgetMs: number | null,
  p75TurnMs?: number | null,
): readonly [number, number] {
  const hasBudget =
    budgetMs !== null && Number.isFinite(budgetMs) && budgetMs > 0;
  const baseFirst = hasBudget
    ? Math.min(180_000, Math.round(budgetMs * 0.3))
    : DEFAULT_DEADLINE_REMAINING_THRESHOLDS_MS[0];
  const baseSecond = hasBudget
    ? Math.min(75_000, Math.round(budgetMs * 0.125))
    : DEFAULT_DEADLINE_REMAINING_THRESHOLDS_MS[1];
  if (
    p75TurnMs !== null &&
    p75TurnMs !== undefined &&
    Number.isFinite(p75TurnMs) &&
    p75TurnMs > 0
  ) {
    const maxFirst = hasBudget ? Math.round(budgetMs * 0.55) : 300_000;
    const maxSecond = hasBudget ? Math.round(budgetMs * 0.28) : 150_000;
    const first = Math.max(
      baseFirst,
      Math.min(Math.round(p75TurnMs * 3.5), maxFirst),
    );
    const second = Math.max(
      baseSecond,
      Math.min(Math.round(p75TurnMs * 1.8), maxSecond),
    );
    return [first, Math.min(second, first)];
  }
  return [baseFirst, baseSecond];
}

function computeP75(samples: readonly number[]): number | null {
  if (samples.length < 2) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.75) - 1);
  return sorted[idx] ?? null;
}

const CHARS_PER_ESTIMATED_TOKEN = 4;

export function estimateToolResultsTokens(
  toolResults: readonly ToolResultMessage[],
) {
  let chars = 0;
  for (const result of toolResults) {
    if (!Array.isArray(result.content)) continue;
    for (const part of result.content) {
      if (part?.type === "text" && typeof part.text === "string") {
        chars += part.text.length;
      }
    }
  }
  return Math.ceil(chars / CHARS_PER_ESTIMATED_TOKEN);
}

export interface ResourceMeterObservationInput {
  readonly contextTokens: number | null;
  /**
   * Optional extra tokens not yet reflected in `contextTokens`.
   * At Pi's `turn_end`, `ctx.getContextUsage()` already includes trailing tool
   * results, so callers using `getContextUsage()` should omit this (defaults to 0)
   * to avoid double-counting.
   */
  readonly toolResultsTokens?: number;
  readonly contextWindow: number;
  readonly turnIndex: number;
  readonly cachePercent: number | null;
  readonly cost: number;
  readonly elapsedMs: number | null;
  readonly remainingMs?: number | null;
  readonly lastTurnMs?: number | null;
  readonly deadlineBudgetMs?: number | null;
  /** Number of non-scratch workspace file mutations observed so far in this run. */
  readonly workspaceMutationCount?: number;
  /** True when scratch/tmp writes or executions have been observed in this run. */
  readonly sawScratchActivity?: boolean;
  /**
   * When the current turn completed with no errors and issued exactly 1
   * `read` or `write`/`edit` tool call, identifies that kind for serial
   * micro-turn detection.
   */
  readonly singleNonErrorToolKind?: "read" | "mutation" | null;
}

export function formatResourceMeterLine(input: {
  readonly estimatedTokens: number | null;
  readonly contextWindow: number;
  readonly turnIndex: number;
  readonly cachePercent: number | null;
  readonly cost: number;
  readonly elapsedMs: number | null;
  readonly remainingMs?: number | null;
  readonly lastTurnMs?: number | null;
  readonly estRemainingRounds?: number | null;
  readonly p75TurnMs?: number | null;
  readonly zeroWorkspaceWritesWithScratch?: boolean;
  readonly zeroWorkspaceWritesSlow?: boolean;
  readonly serialBatchNote?: string | null;
}) {
  const parts: string[] = [];
  if (input.estimatedTokens !== null) {
    if (input.contextWindow > 0) {
      const pct = Math.min(
        100,
        Math.max(
          0,
          Math.round((input.estimatedTokens / input.contextWindow) * 100),
        ),
      );
      parts.push(
        `context ~${formatCompactTokens(input.estimatedTokens)}/${formatCompactTokens(input.contextWindow)} (${pct}%)`,
      );
    } else {
      parts.push(`context ~${formatCompactTokens(input.estimatedTokens)}`);
    }
  }
  parts.push(`turn ${input.turnIndex + 1}`);
  if (
    input.cachePercent !== null &&
    Number.isFinite(input.cachePercent) &&
    input.cachePercent >= 0
  ) {
    parts.push(`cached ${Math.round(input.cachePercent)}%`);
  }
  if (Number.isFinite(input.cost) && input.cost >= 0.01) {
    parts.push(`branch ~$${input.cost.toFixed(2)}`);
  }
  if (
    input.elapsedMs !== null &&
    Number.isFinite(input.elapsedMs) &&
    input.elapsedMs >= 1_000
  ) {
    parts.push(`elapsed ${formatTurnDuration(input.elapsedMs)}`);
  }
  if (
    input.remainingMs !== null &&
    input.remainingMs !== undefined &&
    Number.isFinite(input.remainingMs)
  ) {
    const remLabel =
      input.remainingMs <= 0 ? "0s" : formatTurnDuration(input.remainingMs);
    if (
      input.estRemainingRounds !== null &&
      input.estRemainingRounds !== undefined &&
      input.p75TurnMs !== null &&
      input.p75TurnMs !== undefined &&
      input.p75TurnMs >= 5_000
    ) {
      parts.push(
        `remaining ${remLabel} (~${input.estRemainingRounds} rounds at ~${formatTurnDuration(input.p75TurnMs)}/round)`,
      );
    } else {
      parts.push(`remaining ${remLabel}`);
    }
  }
  if (
    input.lastTurnMs !== null &&
    input.lastTurnMs !== undefined &&
    Number.isFinite(input.lastTurnMs) &&
    input.lastTurnMs >= 1_000
  ) {
    parts.push(`last turn ${formatTurnDuration(input.lastTurnMs)}`);
  }
  if (input.zeroWorkspaceWritesWithScratch) {
    parts.push(
      "0 non-/tmp workspace writes observed (recent activity used /tmp)",
    );
  } else if (input.zeroWorkspaceWritesSlow) {
    parts.push("0 workspace writes observed yet");
  }
  if (input.serialBatchNote) {
    parts.push(input.serialBatchNote);
  }
  return `[resources] ${parts.join(" · ")}`;
}

const MAX_TURN_DURATION_SAMPLES = 6;
const ZERO_DELIVERABLE_ALERT_MIN_TURN_INDEX = 6;
const ZERO_DELIVERABLE_ALERT_MIN_ELAPSED_MS = 180_000;
const EARLY_SLOW_TURN_MIN_P75_MS = 25_000;
const EARLY_SLOW_TURN_MAX_REMAINING_ROUNDS = 8;
const SERIAL_MICRO_TURN_MIN_PAIR_MS = 30_000;
const ROUND_RESERVE_MS = 45_000;

export function createResourceMeterTracker() {
  let crossedPercent = new Set<number>();
  let crossedTokens = new Set<number>();
  let crossedDeadlineTiers = new Set<number>();
  let emittedZeroDeliverableAlert = false;
  let emittedEarlySlowPacing = false;
  let emittedMidBudgetHorizon = false;
  let emittedSerialBatchNote = false;
  let lastSingleToolTurn: {
    readonly kind: "read" | "mutation";
    readonly turnIndex: number;
    readonly durationMs: number;
  } | null = null;
  let recentTurnDurationsMs: number[] = [];

  const reset = () => {
    crossedPercent = new Set();
    crossedTokens = new Set();
    crossedDeadlineTiers = new Set();
    emittedZeroDeliverableAlert = false;
    emittedEarlySlowPacing = false;
    emittedMidBudgetHorizon = false;
    emittedSerialBatchNote = false;
    lastSingleToolTurn = null;
    recentTurnDurationsMs = [];
  };

  const resetDeadline = () => {
    crossedDeadlineTiers = new Set();
    emittedEarlySlowPacing = false;
    emittedMidBudgetHorizon = false;
  };

  /** Reset prompt-scoped pacing samples and latches while preserving session context thresholds. */
  const resetPromptPacing = () => {
    emittedZeroDeliverableAlert = false;
    emittedEarlySlowPacing = false;
    emittedMidBudgetHorizon = false;
    emittedSerialBatchNote = false;
    lastSingleToolTurn = null;
    recentTurnDurationsMs = [];
  };

  const getPacingSnapshot = () => ({
    p75TurnMs: computeP75(recentTurnDurationsMs),
  });

  const observe = (input: ResourceMeterObservationInput): string | null => {
    if (
      input.lastTurnMs !== null &&
      input.lastTurnMs !== undefined &&
      Number.isFinite(input.lastTurnMs) &&
      input.lastTurnMs >= 1_000
    ) {
      recentTurnDurationsMs.push(input.lastTurnMs);
      if (recentTurnDurationsMs.length > MAX_TURN_DURATION_SAMPLES) {
        recentTurnDurationsMs.shift();
      }
    }
    const p75TurnMs = computeP75(recentTurnDurationsMs);

    const hasContextTokens =
      input.contextTokens !== null &&
      Number.isFinite(input.contextTokens) &&
      input.contextTokens >= 0;
    const estimatedTokens = hasContextTokens
      ? input.contextTokens + Math.max(0, input.toolResultsTokens ?? 0)
      : null;
    let triggered = false;
    let deadlineTriggered = false;

    if (estimatedTokens !== null) {
      if (input.contextWindow > 0) {
        const pct = (estimatedTokens / input.contextWindow) * 100;
        for (const threshold of RESOURCE_METER_PERCENT_THRESHOLDS) {
          if (pct >= threshold && !crossedPercent.has(threshold)) {
            crossedPercent.add(threshold);
            triggered = true;
          }
        }
      }

      // On large context windows (>=200K), absolute 32K/64K alerts are premature noise; rely on percentage thresholds.
      if (input.contextWindow <= 0 || input.contextWindow < 200_000) {
        for (const threshold of RESOURCE_METER_TOKEN_THRESHOLDS) {
          if (estimatedTokens >= threshold && !crossedTokens.has(threshold)) {
            crossedTokens.add(threshold);
            triggered = true;
          }
        }
      }
    }

    let estRemainingRounds: number | null = null;
    if (
      input.remainingMs !== null &&
      input.remainingMs !== undefined &&
      Number.isFinite(input.remainingMs)
    ) {
      if (p75TurnMs !== null && p75TurnMs > 0) {
        const reserve = Math.min(ROUND_RESERVE_MS, input.remainingMs * 0.25);
        estRemainingRounds = Math.max(
          0,
          Math.floor((input.remainingMs - reserve) / p75TurnMs),
        );
      }
      const thresholds = deadlineRemainingThresholdsMs(
        input.deadlineBudgetMs ?? null,
        p75TurnMs,
      );
      for (let tier = 0; tier < thresholds.length; tier++) {
        const threshold = thresholds[tier]!;
        if (input.remainingMs <= threshold && !crossedDeadlineTiers.has(tier)) {
          crossedDeadlineTiers.add(tier);
          triggered = true;
          deadlineTriggered = true;
        }
      }
    }

    let earlySlowTriggered = false;
    if (
      !emittedEarlySlowPacing &&
      p75TurnMs !== null &&
      p75TurnMs >= EARLY_SLOW_TURN_MIN_P75_MS &&
      estRemainingRounds !== null &&
      estRemainingRounds <= EARLY_SLOW_TURN_MAX_REMAINING_ROUNDS
    ) {
      emittedEarlySlowPacing = true;
      earlySlowTriggered = true;
      triggered = true;
    }

    // Mid-budget horizon fact (50% budget elapsed, >=6 turns): gives fast-turn
    // models (~15s/turn) a single factual pacing anchor before 70% budget is gone.
    let midBudgetTriggered = false;
    if (
      !emittedMidBudgetHorizon &&
      !emittedEarlySlowPacing &&
      crossedDeadlineTiers.size === 0 &&
      !earlySlowTriggered &&
      !deadlineTriggered &&
      input.turnIndex >= 6 &&
      input.deadlineBudgetMs !== null &&
      input.deadlineBudgetMs !== undefined &&
      Number.isFinite(input.deadlineBudgetMs) &&
      input.deadlineBudgetMs >= 180_000 &&
      input.remainingMs !== null &&
      input.remainingMs !== undefined &&
      Number.isFinite(input.remainingMs) &&
      input.remainingMs <= input.deadlineBudgetMs * 0.5
    ) {
      emittedMidBudgetHorizon = true;
      midBudgetTriggered = true;
      triggered = true;
    }

    const zeroWorkspaceWritesWithScratch =
      input.workspaceMutationCount === 0 && input.sawScratchActivity === true;
    const zeroWorkspaceWritesSlow =
      input.workspaceMutationCount === 0 &&
      !zeroWorkspaceWritesWithScratch &&
      p75TurnMs !== null &&
      p75TurnMs >= EARLY_SLOW_TURN_MIN_P75_MS &&
      ((estRemainingRounds !== null && estRemainingRounds <= 5) ||
        (input.elapsedMs !== null &&
          Number.isFinite(input.elapsedMs) &&
          input.elapsedMs >= ZERO_DELIVERABLE_ALERT_MIN_ELAPSED_MS));

    if (
      !emittedZeroDeliverableAlert &&
      ((zeroWorkspaceWritesWithScratch &&
        input.turnIndex >= ZERO_DELIVERABLE_ALERT_MIN_TURN_INDEX &&
        input.elapsedMs !== null &&
        Number.isFinite(input.elapsedMs) &&
        input.elapsedMs >= ZERO_DELIVERABLE_ALERT_MIN_ELAPSED_MS) ||
        zeroWorkspaceWritesSlow)
    ) {
      emittedZeroDeliverableAlert = true;
      triggered = true;
    }

    let serialBatchNote: string | null = null;
    if (
      !emittedSerialBatchNote &&
      input.singleNonErrorToolKind &&
      input.lastTurnMs !== null &&
      input.lastTurnMs !== undefined &&
      Number.isFinite(input.lastTurnMs)
    ) {
      if (
        lastSingleToolTurn &&
        lastSingleToolTurn.kind === input.singleNonErrorToolKind &&
        lastSingleToolTurn.turnIndex === input.turnIndex - 1 &&
        lastSingleToolTurn.durationMs + input.lastTurnMs >=
          SERIAL_MICRO_TURN_MIN_PAIR_MS
      ) {
        const pairMs = lastSingleToolTurn.durationMs + input.lastTurnMs;
        const kindLabel =
          input.singleNonErrorToolKind === "read" ? "read" : "write/edit";
        serialBatchNote = `last 2 turns each ran 1 ${kindLabel} call (${formatTurnDuration(pairMs)} total); independent read/edit/write calls in one response run in a single round-trip`;
        emittedSerialBatchNote = true;
        triggered = true;
      }
      lastSingleToolTurn = {
        kind: input.singleNonErrorToolKind,
        turnIndex: input.turnIndex,
        durationMs: input.lastTurnMs,
      };
    } else {
      lastSingleToolTurn = null;
    }

    if (!triggered) return null;

    return formatResourceMeterLine({
      estimatedTokens,
      contextWindow: input.contextWindow,
      turnIndex: input.turnIndex,
      cachePercent: input.cachePercent,
      cost: input.cost,
      elapsedMs: input.elapsedMs,
      remainingMs: input.remainingMs,
      lastTurnMs: input.lastTurnMs,
      estRemainingRounds,
      p75TurnMs,
      zeroWorkspaceWritesWithScratch:
        zeroWorkspaceWritesWithScratch &&
        (deadlineTriggered ||
          earlySlowTriggered ||
          emittedZeroDeliverableAlert),
      zeroWorkspaceWritesSlow:
        input.workspaceMutationCount === 0 &&
        !zeroWorkspaceWritesWithScratch &&
        (earlySlowTriggered || midBudgetTriggered || zeroWorkspaceWritesSlow),
      serialBatchNote,
    });
  };

  return {
    observe,
    reset,
    resetDeadline,
    resetPromptPacing,
    getPacingSnapshot,
  };
}
