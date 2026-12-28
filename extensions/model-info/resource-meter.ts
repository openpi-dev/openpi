import type { ToolResultMessage } from "@earendil-works/pi-ai";

/** Resource thresholds are internal telemetry only. */
export const RESOURCE_METER_PERCENT_THRESHOLDS = [75, 88] as const;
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
}

const MAX_TURN_DURATION_SAMPLES = 6;

export function createResourceMeterTracker() {
  let crossedPercent = new Set<number>();
  let crossedTokens = new Set<number>();
  let crossedDeadlineTiers = new Set<number>();

  let recentTurnDurationsMs: number[] = [];

  const reset = () => {
    crossedPercent = new Set();
    crossedTokens = new Set();
    crossedDeadlineTiers = new Set();

    recentTurnDurationsMs = [];
  };

  /** Reset context occupancy thresholds after compaction while preserving prompt pacing and deadline tiers. */
  const resetContextThresholds = () => {
    crossedPercent = new Set();
    crossedTokens = new Set();
  };

  const resetDeadline = () => {
    crossedDeadlineTiers = new Set();
  };

  /** Reset prompt-scoped pacing samples and latches while preserving session context thresholds. */
  const resetPromptPacing = () => {
    recentTurnDurationsMs = [];
  };

  const getPacingSnapshot = () => ({
    p75TurnMs: computeP75(recentTurnDurationsMs),
  });

  const observe = (input: ResourceMeterObservationInput) => {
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

    if (
      input.remainingMs !== null &&
      input.remainingMs !== undefined &&
      Number.isFinite(input.remainingMs)
    ) {
      const thresholds = deadlineRemainingThresholdsMs(
        input.deadlineBudgetMs ?? null,
        p75TurnMs,
      );
      for (let tier = 0; tier < thresholds.length; tier++) {
        const threshold = thresholds[tier]!;
        if (input.remainingMs <= threshold && !crossedDeadlineTiers.has(tier)) {
          crossedDeadlineTiers.add(tier);
          triggered = true;
        }
      }
    }

    if (!triggered) return null;

    return { ...input, estimatedTokens, p75TurnMs };
  };

  return {
    observe,
    reset,
    resetContextThresholds,
    resetDeadline,
    resetPromptPacing,
    getPacingSnapshot,
  };
}
