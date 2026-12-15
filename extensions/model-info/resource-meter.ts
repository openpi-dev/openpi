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
): readonly [number, number] {
  if (budgetMs !== null && Number.isFinite(budgetMs) && budgetMs > 0) {
    const first = Math.min(180_000, Math.round(budgetMs * 0.3));
    const second = Math.min(75_000, Math.round(budgetMs * 0.125));
    return [first, second];
  }
  return DEFAULT_DEADLINE_REMAINING_THRESHOLDS_MS;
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

export function formatResourceMeterLine(input: {
  readonly estimatedTokens: number | null;
  readonly contextWindow: number;
  readonly turnIndex: number;
  readonly cachePercent: number | null;
  readonly cost: number;
  readonly elapsedMs: number | null;
  readonly remainingMs?: number | null;
  readonly lastTurnMs?: number | null;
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
    parts.push(
      `remaining ${input.remainingMs <= 0 ? "0s" : formatTurnDuration(input.remainingMs)}`,
    );
  }
  if (
    input.lastTurnMs !== null &&
    input.lastTurnMs !== undefined &&
    Number.isFinite(input.lastTurnMs) &&
    input.lastTurnMs >= 1_000
  ) {
    parts.push(`last turn ${formatTurnDuration(input.lastTurnMs)}`);
  }
  return `[resources] ${parts.join(" · ")}`;
}

export function createResourceMeterTracker() {
  let crossedPercent = new Set<number>();
  let crossedTokens = new Set<number>();
  let crossedDeadlineMs = new Set<number>();

  const reset = () => {
    crossedPercent = new Set();
    crossedTokens = new Set();
    crossedDeadlineMs = new Set();
  };

  const resetDeadline = () => {
    crossedDeadlineMs = new Set();
  };

  const observe = (input: ResourceMeterObservationInput): string | null => {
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
      );
      for (const threshold of thresholds) {
        if (
          input.remainingMs <= threshold &&
          !crossedDeadlineMs.has(threshold)
        ) {
          crossedDeadlineMs.add(threshold);
          triggered = true;
        }
      }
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
    });
  };

  return { observe, reset, resetDeadline };
}
