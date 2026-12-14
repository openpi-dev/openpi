import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { formatCompactTokens } from "../shared/context-utilization.ts";
import { formatTurnDuration } from "../turn-time/index.ts";

export const RESOURCE_METER_CUSTOM_TYPE = "openpi-resource-meter";

export const RESOURCE_METER_PERCENT_THRESHOLDS = [50, 75, 88] as const;
export const RESOURCE_METER_TOKEN_THRESHOLDS = [
  32_000, 64_000, 128_000, 256_000,
] as const;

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
}

export function formatResourceMeterLine(input: {
  readonly estimatedTokens: number;
  readonly contextWindow: number;
  readonly turnIndex: number;
  readonly cachePercent: number | null;
  readonly cost: number;
  readonly elapsedMs: number | null;
}) {
  const parts: string[] = [];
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
  return `[resources] ${parts.join(" · ")}`;
}

export function createResourceMeterTracker() {
  let crossedPercent = new Set<number>();
  let crossedTokens = new Set<number>();

  const reset = () => {
    crossedPercent = new Set();
    crossedTokens = new Set();
  };

  const observe = (input: ResourceMeterObservationInput): string | null => {
    if (
      input.contextTokens === null ||
      !Number.isFinite(input.contextTokens) ||
      input.contextTokens < 0
    ) {
      return null;
    }
    const estimatedTokens =
      input.contextTokens + Math.max(0, input.toolResultsTokens ?? 0);
    let triggered = false;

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

    if (!triggered) return null;

    return formatResourceMeterLine({
      estimatedTokens,
      contextWindow: input.contextWindow,
      turnIndex: input.turnIndex,
      cachePercent: input.cachePercent,
      cost: input.cost,
      elapsedMs: input.elapsedMs,
    });
  };

  return { observe, reset };
}
