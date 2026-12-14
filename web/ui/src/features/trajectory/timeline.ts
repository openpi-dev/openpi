/** Operation-sequence and recorded-time projections for the trajectory overview. */
/** Adapted from DeepSeek Harness timeline.ts at 741a7ae1a5; see LICENSE.dsh. */

import type { WebTurnTiming } from "../../../../protocol/turn-timing.ts";
import type { TrajectoryNode } from "./trajectory.ts";

/** Horizontal projection used by the trajectory timeline. */
export type TrajectoryTimelineMode =
  | "sequence"
  | "duration"
  | "time"
  | "actual";

/** Inclusive selection in the active timeline projection's domain. */
export interface TrajectoryTimeRange {
  start: number;
  end: number;
}

/** One ledger record projected into the active timeline domain. */
export interface TrajectoryTimelineSpan extends TrajectoryTimeRange {
  key: string;
  index: number;
  lane: number;
  kind: TrajectoryNode["kind"];
  error: boolean;
  parentKey?: string;
  startedAtMs?: number;
  durationMs?: number;
  equalDuration: boolean;
}

/** One turn boundary in the active timeline domain. */
export interface TrajectoryTimelineTurnBoundary {
  turn: number;
  time: number;
}

/** Full-domain model used by the overview. */
export interface TrajectoryTimelineModel extends TrajectoryTimeRange {
  mode: TrajectoryTimelineMode;
  effectiveMode: TrajectoryTimelineMode;
  spans: readonly TrajectoryTimelineSpan[];
  turnBoundaries: readonly TrajectoryTimelineTurnBoundary[];
}

export function laneForNode(node: TrajectoryNode): number {
  if (node.kind === "call" || node.kind === "result") return 2;
  if (
    node.kind === "assistant" ||
    (node.kind === "event" && node.title === "compaction")
  ) {
    return 1;
  }
  return 0;
}

export function isNodeError(node: TrajectoryNode): boolean {
  return (
    node.outcome === "error" ||
    (node.kind === "assistant" &&
      (node.message?.stopReason === "error" ||
        node.message?.stopReason === "aborted"))
  );
}

export interface TrajectoryTurnAssignment {
  promptEntryIds: ReadonlySet<string>;
  turnByKey: ReadonlyMap<string, number | null>;
}

/**
 * Assign stable 1-based turn numbers across the full node list using native user
 * nodes and recorded `promptEntryId` anchors so table rows and timeline boundaries
 * share identical turn identities.
 */
export function deriveTrajectoryTurns(
  nodes: readonly TrajectoryNode[],
  turnTimingsByKey?: ReadonlyMap<string, WebTurnTiming>,
): TrajectoryTurnAssignment {
  const promptEntryIds = new Set<string>();
  for (const node of nodes) {
    const promptEntryId =
      node.turnTiming?.promptEntryId ??
      turnTimingsByKey?.get(node.key)?.promptEntryId ??
      node.turnChanges?.promptEntryId;
    if (promptEntryId) {
      promptEntryIds.add(promptEntryId);
    }
  }
  if (turnTimingsByKey) {
    for (const timing of turnTimingsByKey.values()) {
      if (timing.promptEntryId) {
        promptEntryIds.add(timing.promptEntryId);
      }
    }
  }
  const turnByKey = new Map<string, number | null>();
  let currentTurn: number | null = null;
  for (const node of nodes) {
    if (node.kind === "user" || promptEntryIds.has(node.key)) {
      currentTurn = currentTurn === null ? 1 : currentTurn + 1;
    }
    turnByKey.set(node.key, currentTurn);
  }
  return { promptEntryIds, turnByKey };
}

/** Recorded start timestamp in ms, or null if absent/invalid. Never fabricated. */
export function nodeStartedAtMs(
  node: TrajectoryNode,
  turnTimingsByKey?: ReadonlyMap<string, WebTurnTiming>,
): number | null {
  const turnTiming = turnTimingsByKey?.get(node.key) ?? node.turnTiming;
  if (
    turnTiming &&
    Number.isFinite(turnTiming.startedAt) &&
    turnTiming.startedAt > 0
  ) {
    return turnTiming.startedAt;
  }
  if (node.kind !== "call") {
    const msgTs = node.message?.timestamp;
    if (typeof msgTs === "number" && Number.isFinite(msgTs) && msgTs > 0) {
      return msgTs;
    }
  }
  if (typeof node.timestamp === "string" && node.timestamp.trim()) {
    const parsed = Date.parse(node.timestamp);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** Recorded duration in ms, or null if absent/invalid. Never fabricated. */
export function nodeDurationMs(
  node: TrajectoryNode,
  turnTimingsByKey?: ReadonlyMap<string, WebTurnTiming>,
): number | null {
  if (
    typeof node.durationMs === "number" &&
    Number.isFinite(node.durationMs) &&
    node.durationMs >= 0
  ) {
    return node.durationMs;
  }
  const turnTiming = turnTimingsByKey?.get(node.key) ?? node.turnTiming;
  if (
    turnTiming &&
    Number.isFinite(turnTiming.elapsedMs) &&
    turnTiming.elapsedMs >= 0
  ) {
    return turnTiming.elapsedMs;
  }
  return null;
}

function buildSequenceTimeline(
  nodes: readonly TrajectoryNode[],
  turnByKey: ReadonlyMap<string, number | null>,
  turnTimingsByKey?: ReadonlyMap<string, WebTurnTiming>,
): TrajectoryTimelineModel {
  const spans: TrajectoryTimelineSpan[] = nodes.map((node, index) => {
    const startedAtMs = nodeStartedAtMs(node, turnTimingsByKey);
    const durationMs = nodeDurationMs(node, turnTimingsByKey);
    return {
      key: node.key,
      index,
      start: index,
      end: index + 1,
      lane: laneForNode(node),
      kind: node.kind,
      error: isNodeError(node),
      ...(node.parentKey ? { parentKey: node.parentKey } : {}),
      ...(startedAtMs !== null ? { startedAtMs } : {}),
      ...(durationMs !== null ? { durationMs } : {}),
      equalDuration: true,
    };
  });
  const firstStartByTurn = new Map<number, number>();
  for (const span of spans) {
    const turn = turnByKey.get(span.key) ?? null;
    if (turn === null || firstStartByTurn.has(turn)) continue;
    firstStartByTurn.set(turn, span.start);
  }
  const turnBoundaries: TrajectoryTimelineTurnBoundary[] = [
    ...firstStartByTurn.entries(),
  ].map(([turn, time]) => ({ turn, time }));
  return {
    mode: "sequence",
    effectiveMode: "sequence",
    start: 0,
    end: Math.max(1, spans.length),
    spans,
    turnBoundaries,
  };
}

/**
 * Project every visible record into a stable three-lane timeline.
 * Timed modes (`duration`, `time`, `actual`) never fall back to `sequence`:
 * they return `null` when no record has a finite recorded start timestamp, and
 * preserve zero-span timed domains (`minStart === maxEnd`) as point markers.
 */
export function deriveTrajectoryTimeline(
  nodes: readonly TrajectoryNode[],
  mode: TrajectoryTimelineMode = "sequence",
  turnTimingsByKey?: ReadonlyMap<string, WebTurnTiming>,
): TrajectoryTimelineModel | null {
  if (nodes.length === 0) return null;
  const { turnByKey } = deriveTrajectoryTurns(nodes, turnTimingsByKey);
  if (mode === "sequence") {
    return buildSequenceTimeline(nodes, turnByKey, turnTimingsByKey);
  }

  const actualDuration = mode === "duration" || mode === "actual";
  const compressIdle = mode === "duration";

  interface RawTimedSpan {
    key: string;
    index: number;
    lane: number;
    kind: TrajectoryNode["kind"];
    error: boolean;
    parentKey?: string;
    start: number;
    end: number;
    startedAtMs: number;
    durationMs?: number;
  }

  const rawTimedSpans: RawTimedSpan[] = [];

  for (const [index, node] of nodes.entries()) {
    const durationMs = nodeDurationMs(node, turnTimingsByKey);
    const startedAt = nodeStartedAtMs(node, turnTimingsByKey);

    if (startedAt === null || !Number.isFinite(startedAt)) {
      continue;
    }

    rawTimedSpans.push({
      key: node.key,
      index,
      lane: laneForNode(node),
      kind: node.kind,
      error: isNodeError(node),
      ...(node.parentKey ? { parentKey: node.parentKey } : {}),
      start: startedAt,
      end: startedAt + (actualDuration && durationMs !== null ? durationMs : 0),
      startedAtMs: startedAt,
      ...(durationMs !== null ? { durationMs } : {}),
    });
  }

  if (rawTimedSpans.length === 0) {
    return null;
  }

  const removedIdleBySpan = new Map<RawTimedSpan, number>();
  let removedIdle = 0;
  let coveredUntil: number | null = null;
  const ordered = [...rawTimedSpans].sort(
    (left, right) => left.start - right.start || left.end - right.end,
  );
  for (const span of ordered) {
    if (compressIdle && coveredUntil !== null && span.start > coveredUntil) {
      removedIdle += span.start - coveredUntil;
    }
    removedIdleBySpan.set(span, removedIdle);
    coveredUntil =
      coveredUntil === null ? span.end : Math.max(coveredUntil, span.end);
  }

  // Exclude records without a finite recorded start from timed spans, bounds,
  // idle compression, and range selection; they stay visible in sequence/table/inspector.
  const spans: TrajectoryTimelineSpan[] = rawTimedSpans.map((raw) => {
    const offset = removedIdleBySpan.get(raw) ?? 0;
    const start = raw.start - offset;
    const end = raw.end - offset;
    return {
      key: raw.key,
      index: raw.index,
      start,
      end,
      lane: raw.lane,
      kind: raw.kind,
      error: raw.error,
      ...(raw.parentKey ? { parentKey: raw.parentKey } : {}),
      startedAtMs: raw.startedAtMs,
      ...(raw.durationMs !== undefined ? { durationMs: raw.durationMs } : {}),
      equalDuration: !actualDuration || raw.durationMs === undefined,
    };
  });

  const minStartByTurn = new Map<number, number>();
  for (const span of spans) {
    const turn = turnByKey.get(span.key) ?? null;
    if (turn === null) continue;
    const current = minStartByTurn.get(turn);
    minStartByTurn.set(
      turn,
      current === undefined ? span.start : Math.min(current, span.start),
    );
  }
  const turnBoundaries: TrajectoryTimelineTurnBoundary[] = [
    ...minStartByTurn.entries(),
  ].map(([turn, time]) => ({ turn, time }));

  const domainStart = Math.min(...spans.map((span) => span.start));
  const domainEnd = Math.max(...spans.map((span) => span.end));
  if (!Number.isFinite(domainStart) || !Number.isFinite(domainEnd)) {
    return null;
  }

  return {
    mode,
    effectiveMode: mode,
    start: domainStart,
    end: domainEnd,
    spans,
    turnBoundaries,
  };
}

/** Equal-width or timed span list; default `sequence` matches existing callers. */
export function trajectoryTimeline(
  nodes: readonly TrajectoryNode[],
  mode: TrajectoryTimelineMode = "sequence",
  turnTimingsByKey?: ReadonlyMap<string, WebTurnTiming>,
) {
  const model = deriveTrajectoryTimeline(nodes, mode, turnTimingsByKey);
  return (model?.spans ?? []).map((span) => ({
    key: span.key,
    start: span.start,
    end: span.end,
    lane: span.lane,
    error: span.error,
  }));
}

/** Inclusive intersection against an already-derived timeline projection. */
export function rangeKeysFromTimeline(
  model: TrajectoryTimelineModel | null,
  range: TrajectoryTimeRange | null,
): Set<string> | null {
  if (range === null) return null;
  if (!model) return new Set<string>();
  return new Set(
    model.spans
      .filter((span) => span.start <= range.end && span.end >= range.start)
      .map((span) => span.key),
  );
}

/** Inclusive intersection mirrors the upstream overview's range selection. */
export function trajectoryRangeKeys(
  nodes: readonly TrajectoryNode[],
  range: TrajectoryTimeRange | null,
  mode: TrajectoryTimelineMode = "sequence",
  turnTimingsByKey?: ReadonlyMap<string, WebTurnTiming>,
) {
  return rangeKeysFromTimeline(
    deriveTrajectoryTimeline(nodes, mode, turnTimingsByKey),
    range,
  );
}
