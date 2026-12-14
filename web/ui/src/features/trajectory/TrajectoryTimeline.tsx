/** Three-lane overview timeline for focusing the trajectory ledger. */
/** Adapted from DeepSeek Harness TrajectoryTimeline.tsx at 741a7ae1a5; see LICENSE.dsh. */

import {
  type CSSProperties,
  type KeyboardEvent,
  memo,
  type PointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type { WebTurnTiming } from "../../../../protocol/turn-timing.ts";
import {
  deriveTrajectoryTimeline,
  type TrajectoryTimelineMode,
  type TrajectoryTimelineModel,
  type TrajectoryTimeRange,
} from "./timeline.ts";
import { type TrajectoryNode, trajectoryDuration } from "./trajectory.ts";

const MINIMUM_DRAG_PX = 3;
const MINIMUM_ZOOM_OPERATIONS = 4;
const EDGE_PAN_ZONE_FRACTION = 0.08;
const EDGE_PAN_STEP_FRACTION = 0.025;
const MAXIMUM_EDGE_PAN_PX = 32;

interface FractionRange {
  start: number;
  end: number;
}

interface HoverPoint {
  fraction: number;
  recordKey: string | null;
}

interface PanGesture {
  anchorClientX: number;
  anchorStart: number;
  moved: boolean;
  pannable: boolean;
  pointerId: number;
}

function orderedRange(left: number, right: number): FractionRange {
  return left <= right
    ? { start: left, end: right }
    : { start: right, end: left };
}

function clampFraction(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function centeredRange(
  center: number,
  width: number,
  minimum: number,
  maximum: number,
): FractionRange {
  const clampedWidth = Math.min(maximum - minimum, Math.max(0, width));
  const start = Math.min(
    Math.max(center - clampedWidth / 2, minimum),
    maximum - clampedWidth,
  );
  return { start, end: start + clampedWidth };
}

function rangeFraction(
  range: TrajectoryTimeRange,
  start: number,
  duration: number,
  minimum: number,
  maximum: number,
): FractionRange {
  const bounded = orderedRange(
    Math.min(maximum, Math.max(minimum, range.start)),
    Math.min(maximum, Math.max(minimum, range.end)),
  );
  return {
    start: (bounded.start - start) / duration,
    end: (bounded.end - start) / duration,
  };
}

function formatRecordedTime(timestampMs: number): string {
  return new Date(timestampMs).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
  });
}

export const TrajectoryTimeline = memo(function TrajectoryTimeline({
  nodes,
  mode = "sequence",
  turnTimingsByKey,
  projection,
  selectedKey,
  range,
  searchMatchKeys = null,
  onSelect,
  onFocusNearest,
  onRange,
}: {
  nodes: readonly TrajectoryNode[];
  mode?: TrajectoryTimelineMode;
  turnTimingsByKey?: ReadonlyMap<string, WebTurnTiming>;
  projection?: TrajectoryTimelineModel | null;
  selectedKey?: string | null;
  range: TrajectoryTimeRange | null;
  searchMatchKeys?: ReadonlySet<string> | null;
  onSelect: (key: string) => void;
  onFocusNearest?: (key: string) => void;
  onRange: (range: TrajectoryTimeRange | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language?.toLowerCase().startsWith("zh");

  const laneLabels = isZh
    ? { input: "输入", model: "模型", tools: "工具" }
    : { input: "Input", model: "Model", tools: "Tools" };

  const derivedModel = useMemo(
    () =>
      projection === undefined
        ? deriveTrajectoryTimeline(nodes, mode, turnTimingsByKey)
        : null,
    [mode, nodes, projection, turnTimingsByKey],
  );
  const model = projection === undefined ? derivedModel : projection;
  const nodeByKey = useMemo(
    () => new Map(nodes.map((node) => [node.key, node])),
    [nodes],
  );

  const dragRef = useRef<{
    pointerId: number;
    anchorTime: number;
    anchorClientX: number;
    recordKey: string | null;
  } | null>(null);
  const panRef = useRef<PanGesture | null>(null);
  const rootRef = useRef<HTMLElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [draft, setDraft] = useState<TrajectoryTimeRange | null>(null);
  const [hover, setHover] = useState<HoverPoint | null>(null);
  const [panning, setPanning] = useState(false);
  const [viewport, setViewport] = useState<TrajectoryTimeRange | null>(null);
  const [animateViewport, setAnimateViewport] = useState(false);

  useEffect(() => {
    if (
      model !== null &&
      range !== null &&
      (range.end < model.start || range.start > model.end)
    ) {
      onRange(null);
    }
  }, [model, onRange, range]);

  useEffect(() => {
    if (model === null) return;
    setAnimateViewport(false);
    setViewport((current) =>
      current !== null &&
      (current.end < model.start || current.start > model.end)
        ? null
        : current,
    );
  }, [model]);

  useEffect(() => {
    if (model === null || !selectedKey) return;
    const selectedSpan = model.spans.find((span) => span.key === selectedKey);
    if (selectedSpan === undefined) return;
    setAnimateViewport(true);
    setViewport((current) => {
      if (current === null) return current;
      if (
        selectedSpan.end > current.start &&
        selectedSpan.start < current.end
      ) {
        return current;
      }
      const duration = Math.max(1, current.end - current.start);
      const desiredStart =
        selectedSpan.end <= current.start
          ? selectedSpan.start
          : selectedSpan.end - duration;
      const nextStart = Math.min(
        Math.max(desiredStart, model.start),
        Math.max(model.start, model.end - duration),
      );
      if (nextStart === current.start) return current;
      return { start: nextStart, end: nextStart + duration };
    });
  }, [model, selectedKey]);

  const fullDuration = Math.max(1, (model?.end ?? 0) - (model?.start ?? 0));
  const viewportDuration = Math.min(
    fullDuration,
    Math.max(1, (viewport?.end ?? 0) - (viewport?.start ?? 0)),
  );
  const viewportStart =
    model === null || viewport === null
      ? (model?.start ?? 0)
      : Math.min(
          Math.max(viewport.start, model.start),
          model.end - viewportDuration,
        );
  const domainDuration = viewport === null ? fullDuration : viewportDuration;
  const domainStart = viewport === null ? (model?.start ?? 0) : viewportStart;

  const projectedDomainStyle =
    model === null
      ? undefined
      : ({
          "--trajectory-domain-left": `${(-(domainStart - model.start) / domainDuration) * 100}%`,
          "--trajectory-domain-width": `${(fullDuration / domainDuration) * 100}%`,
        } as CSSProperties);

  const committed =
    model === null || range === null
      ? null
      : rangeFraction(
          range,
          domainStart,
          domainDuration,
          model.start,
          model.end,
        );
  const draftFraction =
    model === null || draft === null
      ? null
      : rangeFraction(
          draft,
          domainStart,
          domainDuration,
          model.start,
          model.end,
        );
  const visibleRange = draftFraction ?? committed;
  const activeRange = draft ?? range;

  useEffect(() => {
    const root = rootRef.current;
    if (root === null) return;
    const onWheel = (event: globalThis.WheelEvent): void => {
      const track = trackRef.current;
      if (track === null || model === null) return;
      if (Math.abs(event.deltaY) < 0.5) return;
      event.preventDefault();
      setAnimateViewport(false);
      const rect = track.getBoundingClientRect();
      const anchorFraction = clampFraction(
        (event.clientX - rect.left) / Math.max(1, rect.width),
      );
      const nextDuration = Math.min(
        fullDuration,
        Math.max(
          Math.min(
            model.effectiveMode === "sequence" ? MINIMUM_ZOOM_OPERATIONS : 20,
            fullDuration,
          ),
          domainDuration * Math.exp(event.deltaY * 0.0015),
        ),
      );
      if (nextDuration >= fullDuration * 0.999) {
        setViewport(null);
        return;
      }
      const anchorTime = domainStart + anchorFraction * domainDuration;
      const nextStart = Math.min(
        Math.max(anchorTime - anchorFraction * nextDuration, model.start),
        model.end - nextDuration,
      );
      setViewport({ start: nextStart, end: nextStart + nextDuration });
    };
    root.addEventListener("wheel", onWheel, { passive: false });
    return () => root.removeEventListener("wheel", onWheel);
  }, [domainDuration, domainStart, fullDuration, model]);

  const fractionAt = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return clampFraction((event.clientX - rect.left) / Math.max(1, rect.width));
  }, []);

  const recordKeyAt = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const target = event.target as Partial<Element> | null;
    return (
      target?.closest?.<HTMLElement>("[data-record-key]")?.dataset.recordKey ??
      null
    );
  }, []);

  const selectTimelineSpan = useCallback(
    (key: string) => {
      onRange(null);
      onSelect(key);
    },
    [onRange, onSelect],
  );

  if (model === null) {
    return (
      <section
        ref={rootRef}
        className="trajectory-overview"
        aria-label={t("trajectoryOverview")}
      >
        <div className="trajectory-overview-track">
          <div className="trajectory-lane-labels" aria-hidden="true">
            <span>{laneLabels.input}</span>
            <span>{laneLabels.model}</span>
            <span>{laneLabels.tools}</span>
          </div>
          <div className="trajectory-timeline-track" />
        </div>
      </section>
    );
  }

  const minimumSelectionDuration = Math.min(
    domainDuration,
    fullDuration / Math.max(1, model.spans.length),
  );

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button === 2) {
      panRef.current = {
        anchorClientX: event.clientX,
        anchorStart: domainStart,
        moved: false,
        pannable: viewport !== null,
        pointerId: event.pointerId,
      };
      if (viewport !== null) setAnimateViewport(false);
      setPanning(true);
      if (typeof event.currentTarget.setPointerCapture === "function") {
        event.currentTarget.setPointerCapture(event.pointerId);
      }
      return;
    }
    if (event.button !== 0) return;
    const anchor = fractionAt(event);
    const anchorTime = domainStart + anchor * domainDuration;
    const recordKey = recordKeyAt(event);
    setHover({ fraction: anchor, recordKey });
    dragRef.current = {
      pointerId: event.pointerId,
      anchorTime,
      anchorClientX: event.clientX,
      recordKey,
    };
    if (typeof event.currentTarget.setPointerCapture === "function") {
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    setDraft({ start: anchorTime, end: anchorTime });
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const fraction = fractionAt(event);
    setHover({ fraction, recordKey: recordKeyAt(event) });

    const pan = panRef.current;
    if (pan !== null && pan.pointerId === event.pointerId) {
      if (Math.abs(event.clientX - pan.anchorClientX) >= MINIMUM_DRAG_PX) {
        pan.moved = true;
      }
      if (!pan.pannable) return;
      const delta =
        (event.clientX - pan.anchorClientX) / Math.max(1, rect.width);
      const nextStart = Math.min(
        Math.max(pan.anchorStart - delta * domainDuration, model.start),
        model.end - domainDuration,
      );
      setViewport({ start: nextStart, end: nextStart + domainDuration });
      return;
    }

    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    let nextDomainStart = domainStart;
    if (viewport !== null) {
      const localX = event.clientX - rect.left;
      const edgeWidth = Math.min(
        MAXIMUM_EDGE_PAN_PX,
        Math.max(1, rect.width * EDGE_PAN_ZONE_FRACTION),
      );
      const direction =
        localX < edgeWidth ? -1 : localX > rect.width - edgeWidth ? 1 : 0;
      if (direction !== 0) {
        const edgeDistance =
          direction < 0
            ? edgeWidth - localX
            : localX - (rect.width - edgeWidth);
        const strength = clampFraction(edgeDistance / edgeWidth);
        const desiredStart =
          domainStart +
          direction *
            domainDuration *
            EDGE_PAN_STEP_FRACTION *
            Math.max(0.2, strength);
        nextDomainStart = Math.min(
          Math.max(desiredStart, model.start),
          model.end - domainDuration,
        );
        if (nextDomainStart !== domainStart) {
          setAnimateViewport(false);
          setViewport({
            start: nextDomainStart,
            end: nextDomainStart + domainDuration,
          });
        }
      }
    }
    const pointTime = nextDomainStart + fraction * domainDuration;
    setDraft(orderedRange(drag.anchorTime, pointTime));
  };

  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    const pan = panRef.current;
    if (pan !== null && pan.pointerId === event.pointerId) {
      const moved =
        pan.moved ||
        Math.abs(event.clientX - pan.anchorClientX) >= MINIMUM_DRAG_PX;
      panRef.current = null;
      setPanning(false);
      if (!moved) onRange(null);
      return;
    }

    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    const pointFraction = fractionAt(event);
    const pointTime = domainStart + pointFraction * domainDuration;
    const selected = orderedRange(drag.anchorTime, pointTime);
    setHover({ fraction: pointFraction, recordKey: recordKeyAt(event) });
    dragRef.current = null;
    setDraft(null);

    const click =
      Math.abs(event.clientX - drag.anchorClientX) < MINIMUM_DRAG_PX;
    const clickedSpan =
      click && drag.recordKey !== null
        ? model.spans.find((span) => span.key === drag.recordKey)
        : undefined;
    if (clickedSpan !== undefined) {
      selectTimelineSpan(clickedSpan.key);
      return;
    }

    const committedRange =
      selected.end - selected.start < minimumSelectionDuration
        ? centeredRange(
            click ? selected.start : (selected.start + selected.end) / 2,
            minimumSelectionDuration,
            model.start,
            model.end,
          )
        : selected;
    onRange(committedRange);

    if (click && model.spans.length > 0) {
      const timelinePoint = selected.start;
      const nearest = model.spans.reduce((candidate, span) => {
        const candidateDistance =
          timelinePoint < candidate.start
            ? candidate.start - timelinePoint
            : timelinePoint > candidate.end
              ? timelinePoint - candidate.end
              : 0;
        const spanDistance =
          timelinePoint < span.start
            ? span.start - timelinePoint
            : timelinePoint > span.end
              ? timelinePoint - span.end
              : 0;
        return spanDistance < candidateDistance ? span : candidate;
      });
      onFocusNearest?.(nearest.key);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && range !== null) {
      event.preventDefault();
      onRange(null);
      return;
    }
    if (model.spans.length === 0) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const ordered = [...model.spans].sort(
        (left, right) =>
          left.start - right.start ||
          left.end - right.end ||
          left.index - right.index,
      );
      const currentIndex = selectedKey
        ? ordered.findIndex((span) => span.key === selectedKey)
        : -1;
      const nextIndex =
        event.key === "ArrowRight"
          ? currentIndex < 0
            ? 0
            : (currentIndex + 1) % ordered.length
          : currentIndex <= 0
            ? ordered.length - 1
            : currentIndex - 1;
      const nextSpan = ordered[nextIndex];
      if (nextSpan) {
        selectTimelineSpan(nextSpan.key);
      }
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const target =
        (selectedKey
          ? model.spans.find((span) => span.key === selectedKey)
          : undefined) ?? model.spans[0];
      if (target) {
        selectTimelineSpan(target.key);
      }
    }
  };

  const onPointerCancel = () => {
    dragRef.current = null;
    panRef.current = null;
    setDraft(null);
    setHover(null);
    setPanning(false);
  };

  return (
    <section
      ref={rootRef}
      className="trajectory-overview"
      data-timeline-mode={model.effectiveMode}
      aria-label={t("trajectoryOverview")}
    >
      <div className="trajectory-overview-track">
        <div className="trajectory-lane-labels" aria-hidden="true">
          <span>{laneLabels.input}</span>
          <span>{laneLabels.model}</span>
          <span>{laneLabels.tools}</span>
        </div>
        <div
          ref={trackRef}
          role="application"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: Overview track provides a single keyboard focus stop for brush reset and timeline span navigation.
          tabIndex={0}
          className="trajectory-timeline-track"
          data-panning={panning || undefined}
          aria-label={t("trajectoryOverview")}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerCancel}
          onPointerLeave={() => {
            if (dragRef.current === null && panRef.current === null) {
              setHover(null);
            }
          }}
          onDoubleClick={(event) => {
            event.preventDefault();
            onRange(null);
          }}
          onContextMenu={(event) => {
            event.preventDefault();
          }}
        >
          {hover !== null && hover.recordKey === null && draft === null && (
            <div
              className="trajectory-hover-line"
              data-timeline-hover-line
              aria-hidden="true"
              style={
                {
                  "--trajectory-hover-left": `${hover.fraction * 100}%`,
                } as CSSProperties
              }
            />
          )}
          {visibleRange !== null && (
            <>
              <div
                className="trajectory-range"
                data-dragging={draft === null ? undefined : "true"}
                aria-hidden="true"
                style={
                  {
                    "--trajectory-selection-left": `${visibleRange.start * 100}%`,
                    "--trajectory-selection-width": `${(visibleRange.end - visibleRange.start) * 100}%`,
                  } as CSSProperties
                }
              />
              <div
                className="trajectory-range-edges"
                data-dragging={draft === null ? undefined : "true"}
                aria-hidden="true"
                style={
                  {
                    "--trajectory-selection-left": `${visibleRange.start * 100}%`,
                    "--trajectory-selection-width": `${(visibleRange.end - visibleRange.start) * 100}%`,
                  } as CSSProperties
                }
              />
            </>
          )}
          <div
            className="trajectory-turn-boundaries"
            data-animate-viewport={animateViewport || undefined}
            aria-hidden="true"
            style={projectedDomainStyle}
          >
            {model.turnBoundaries
              .filter(
                (boundary) =>
                  boundary.time > model.start &&
                  boundary.time >= domainStart &&
                  boundary.time <= domainStart + domainDuration,
              )
              .map((boundary) => (
                <span
                  key={boundary.turn}
                  className="trajectory-turn-boundary"
                  data-turn={boundary.turn}
                  style={
                    {
                      "--trajectory-turn-left": `${((boundary.time - model.start) / fullDuration) * 100}%`,
                    } as CSSProperties
                  }
                />
              ))}
          </div>
          <div
            className="trajectory-lanes"
            data-animate-viewport={animateViewport || undefined}
            data-timeline-domain
            style={projectedDomainStyle}
          >
            {model.spans
              .filter(
                (span) =>
                  span.key === selectedKey ||
                  (span.end >= domainStart &&
                    span.start <= domainStart + domainDuration),
              )
              .map((span) => {
                const node = nodeByKey.get(span.key);
                const left = (span.start - model.start) / fullDuration;
                const width = Math.max(
                  0,
                  (span.end - span.start) / fullDuration,
                );
                const widthPercent = width * 100;
                const isTimeEqualPin =
                  model.effectiveMode === "time" && span.equalDuration;
                const outsideRange =
                  activeRange !== null &&
                  (span.start > activeRange.end ||
                    span.end < activeRange.start);
                const isSelected = selectedKey === span.key;
                const isHovered = hover?.recordKey === span.key;
                const searchMatch =
                  searchMatchKeys === null
                    ? undefined
                    : searchMatchKeys.has(span.key)
                      ? "true"
                      : "false";

                const unrecordedStart =
                  model.effectiveMode !== "sequence" &&
                  span.startedAtMs === undefined;

                const titleParts = [
                  `${span.index + 1} · ${node?.title ?? span.kind}`,
                  span.startedAtMs !== undefined
                    ? formatRecordedTime(span.startedAtMs)
                    : unrecordedStart
                      ? isZh
                        ? "未记录开始时间（按顺序锚定）"
                        : "Start time not recorded (sequence-placed)"
                      : null,
                  span.durationMs !== undefined
                    ? trajectoryDuration(span.durationMs)
                    : null,
                ].filter((part): part is string => Boolean(part));

                return (
                  <span
                    key={span.key}
                    aria-hidden="true"
                    className={`trajectory-span ${span.error ? "error" : ""} ${isSelected ? "selected" : ""}`}
                    data-lane={span.lane}
                    data-kind={span.kind}
                    data-nested={Boolean(span.parentKey) || undefined}
                    data-compaction={
                      (node?.kind === "event" && node.title === "compaction") ||
                      undefined
                    }
                    data-unrecorded-start={unrecordedStart || undefined}
                    data-error={span.error || undefined}
                    data-equal-duration={isTimeEqualPin || undefined}
                    data-current={isSelected || undefined}
                    data-hovered={isHovered || undefined}
                    data-selected={
                      activeRange === null
                        ? undefined
                        : outsideRange
                          ? "false"
                          : "true"
                    }
                    data-search-match={searchMatch}
                    data-outside-range={outsideRange || undefined}
                    data-record-key={span.key}
                    title={titleParts.join(" · ")}
                    style={
                      {
                        "--trajectory-span-left": `${left * 100}%`,
                        "--trajectory-span-width": `${widthPercent}%`,
                        "--trajectory-span-gap": `min(${widthPercent * 0.08}%, 1px)`,
                        "--trajectory-span-lane": span.lane,
                      } as CSSProperties
                    }
                  />
                );
              })}
          </div>
        </div>
      </div>
    </section>
  );
});
