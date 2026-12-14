// @vitest-environment jsdom
/// <reference types="vitest/jsdom" />
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebTurnTiming } from "../../web/protocol/turn-timing.ts";
import type { WebSnapshot } from "../../web/protocol/types.ts";
import { Trajectory } from "../../web/ui/src/features/trajectory/Trajectory.tsx";
import {
  deriveTrajectoryTimeline,
  deriveTrajectoryTurns,
  rangeKeysFromTimeline,
  type TrajectoryTimelineMode,
  trajectoryRangeKeys,
  trajectoryTimeline,
} from "../../web/ui/src/features/trajectory/timeline.ts";
import {
  type TrajectoryNode,
  trajectoryRecords,
} from "../../web/ui/src/features/trajectory/trajectory.ts";
import { i18n } from "../../web/ui/src/i18n.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  jsdom.window.localStorage.removeItem("openpi.trajectory.duration");
  vi.unstubAllGlobals();
});

function makeSnapshot(
  entries: NonNullable<WebSnapshot["selectedSession"]>["entries"],
): WebSnapshot {
  return {
    protocolVersion: 1,
    generatedAt: "now",
    cursor: 0,
    preferences: { theme: "light" },
    workspaces: [],
    sessions: [],
    models: [],
    runtime: { status: "idle", capabilities: {} },
    truncation: {
      truncated: false,
      sessionsOmitted: 0,
      workspacesOmitted: 0,
      modelsOmitted: 0,
      bytes: 0,
      maxBytes: 4000000,
    },
    selectedSession: {
      id: "s1",
      path: "/s1.jsonl",
      cwd: "/",
      bytes: 0,
      entries,
      truncation: {
        truncated: false,
        entriesOmitted: 0,
        messagePartsOmitted: 0,
        messagesTruncated: 0,
        maxBytes: 2000000,
      },
    },
  };
}

function makeTiming(
  overrides: Partial<WebTurnTiming> & { startedAt: number; elapsedMs: number },
): WebTurnTiming {
  const { startedAt, elapsedMs, ...rest } = overrides;
  return {
    version: 1,
    sessionId: "s1",
    commandId: "cmd",
    epoch: 1,
    startedAt,
    finishedAt: startedAt + elapsedMs,
    elapsedMs,
    outcome: "completed",
    ...rest,
  };
}

const TIMED_MODES: readonly TrajectoryTimelineMode[] = [
  "duration",
  "time",
  "actual",
];

describe("trajectory timeline projections", () => {
  it("projects 2 parallel + 1 gapped + 1 unknown-start across duration, time, actual, and sequence", () => {
    const t0 = Date.parse("2026-10-14T00:00:00.000Z");
    const nodes: TrajectoryNode[] = [
      {
        key: "p1",
        kind: "assistant",
        title: "assistant",
        timestamp: new Date(t0).toISOString(),
        durationMs: 500,
      },
      {
        key: "p2",
        kind: "call",
        title: "read",
        timestamp: new Date(t0 + 200).toISOString(),
        durationMs: 200,
      },
      {
        key: "gapped",
        kind: "assistant",
        title: "assistant",
        timestamp: new Date(t0 + 5_000).toISOString(),
        durationMs: 300,
      },
      {
        key: "unknown",
        kind: "call",
        title: "bash",
        durationMs: 400,
      },
    ];

    // duration: compresses the 4500ms idle gap between t0+500 and t0+5000, excludes unknown.
    const durationModel = deriveTrajectoryTimeline(nodes, "duration");
    expect(durationModel).not.toBeNull();
    expect(durationModel?.effectiveMode).toBe("duration");
    expect(durationModel?.start).toBe(t0);
    expect(durationModel?.end).toBe(t0 + 800);
    expect(
      durationModel?.spans.map((s) => ({
        key: s.key,
        start: s.start,
        end: s.end,
        equalDuration: s.equalDuration,
      })),
    ).toEqual([
      { key: "p1", start: t0, end: t0 + 500, equalDuration: false },
      { key: "p2", start: t0 + 200, end: t0 + 400, equalDuration: false },
      { key: "gapped", start: t0 + 500, end: t0 + 800, equalDuration: false },
    ]);
    expect(
      rangeKeysFromTimeline(durationModel, { start: t0, end: t0 + 800 }),
    ).toEqual(new Set(["p1", "p2", "gapped"]));

    // actual: preserves the real wall-clock idle gap, excludes unknown.
    const actualModel = deriveTrajectoryTimeline(nodes, "actual");
    expect(actualModel).not.toBeNull();
    expect(actualModel?.effectiveMode).toBe("actual");
    expect(actualModel?.start).toBe(t0);
    expect(actualModel?.end).toBe(t0 + 5_300);
    expect(
      actualModel?.spans.map((s) => ({
        key: s.key,
        start: s.start,
        end: s.end,
        equalDuration: s.equalDuration,
      })),
    ).toEqual([
      { key: "p1", start: t0, end: t0 + 500, equalDuration: false },
      { key: "p2", start: t0 + 200, end: t0 + 400, equalDuration: false },
      {
        key: "gapped",
        start: t0 + 5_000,
        end: t0 + 5_300,
        equalDuration: false,
      },
    ]);
    expect(
      rangeKeysFromTimeline(actualModel, { start: t0 + 400, end: t0 + 4_999 }),
    ).toEqual(new Set(["p1", "p2"]));

    // time: zero-length start markers with equalDuration=true, preserves gaps, excludes unknown.
    const timeModel = deriveTrajectoryTimeline(nodes, "time");
    expect(timeModel).not.toBeNull();
    expect(timeModel?.effectiveMode).toBe("time");
    expect(timeModel?.start).toBe(t0);
    expect(timeModel?.end).toBe(t0 + 5_000);
    expect(
      timeModel?.spans.map((s) => ({
        key: s.key,
        start: s.start,
        end: s.end,
        equalDuration: s.equalDuration,
      })),
    ).toEqual([
      { key: "p1", start: t0, end: t0, equalDuration: true },
      { key: "p2", start: t0 + 200, end: t0 + 200, equalDuration: true },
      {
        key: "gapped",
        start: t0 + 5_000,
        end: t0 + 5_000,
        equalDuration: true,
      },
    ]);
    expect(
      rangeKeysFromTimeline(timeModel, { start: t0 + 200, end: t0 + 200 }),
    ).toEqual(new Set(["p2"]));

    // sequence: includes all 4 records at [index, index+1].
    const sequenceModel = deriveTrajectoryTimeline(nodes, "sequence");
    expect(sequenceModel).not.toBeNull();
    expect(sequenceModel?.effectiveMode).toBe("sequence");
    expect(sequenceModel?.start).toBe(0);
    expect(sequenceModel?.end).toBe(4);
    expect(
      sequenceModel?.spans.map((s) => ({
        key: s.key,
        start: s.start,
        end: s.end,
      })),
    ).toEqual([
      { key: "p1", start: 0, end: 1 },
      { key: "p2", start: 1, end: 2 },
      { key: "gapped", start: 2, end: 3 },
      { key: "unknown", start: 3, end: 4 },
    ]);
    expect(
      rangeKeysFromTimeline(sequenceModel, { start: 3.1, end: 4 }),
    ).toEqual(new Set(["unknown"]));
  });

  it("returns an empty timed projection (null) for a single 300ms unknown-start record and hits 0 on brush [0, 3]", () => {
    const nodes: TrajectoryNode[] = [
      {
        key: "unknown-300",
        kind: "call",
        title: "bash",
        durationMs: 300,
      },
    ];

    for (const mode of TIMED_MODES) {
      expect(deriveTrajectoryTimeline(nodes, mode)).toBeNull();
      expect(trajectoryTimeline(nodes, mode)).toEqual([]);
      expect(trajectoryRangeKeys(nodes, { start: 0, end: 3 }, mode)).toEqual(
        new Set(),
      );
    }

    const seqModel = deriveTrajectoryTimeline(nodes, "sequence");
    expect(seqModel?.spans).toHaveLength(1);
    expect(
      trajectoryRangeKeys(nodes, { start: 0, end: 3 }, "sequence"),
    ).toEqual(new Set(["unknown-300"]));
  });

  it("preserves two 0ms known-start records as point markers at the same coordinate and excludes unknown-start in duration", () => {
    const t0 = Date.parse("2026-10-14T00:00:00.000Z");
    const nodes: TrajectoryNode[] = [
      {
        key: "zero-a",
        kind: "user",
        title: "user",
        timestamp: new Date(t0).toISOString(),
        durationMs: 0,
      },
      {
        key: "zero-b",
        kind: "assistant",
        title: "assistant",
        timestamp: new Date(t0).toISOString(),
        durationMs: 0,
      },
      {
        key: "unknown-c",
        kind: "call",
        title: "read",
        durationMs: 300,
      },
    ];

    const model = deriveTrajectoryTimeline(nodes, "duration");
    expect(model).not.toBeNull();
    expect(model?.effectiveMode).toBe("duration");
    expect(model?.start).toBe(t0);
    expect(model?.end).toBe(t0);
    expect(
      model?.spans.map((s) => ({
        key: s.key,
        start: s.start,
        end: s.end,
      })),
    ).toEqual([
      { key: "zero-a", start: t0, end: t0 },
      { key: "zero-b", start: t0, end: t0 },
    ]);

    expect(rangeKeysFromTimeline(model, { start: 0, end: 3 })).toEqual(
      new Set(),
    );
    expect(rangeKeysFromTimeline(model, { start: t0, end: t0 })).toEqual(
      new Set(["zero-a", "zero-b"]),
    );
  });

  it("unifies turn boundary anchors when promptEntryId is present without a separate user node", () => {
    const t0 = Date.parse("2026-10-14T00:00:00.000Z");
    const entries: NonNullable<WebSnapshot["selectedSession"]>["entries"] = [
      {
        id: "u1",
        type: "message",
        timestamp: new Date(t0).toISOString(),
        message: { role: "user", content: "First prompt" },
      },
      {
        id: "a1",
        type: "message",
        timestamp: new Date(t0 + 200).toISOString(),
        message: { role: "assistant", content: "First answer" },
      },
      {
        id: "t1",
        type: "custom",
        timestamp: new Date(t0 + 500).toISOString(),
        turnTiming: makeTiming({
          startedAt: t0,
          elapsedMs: 500,
          promptEntryId: "u1",
          resultEntryId: "a1",
        }),
      },
      {
        id: "cmd2",
        type: "custom_message",
        timestamp: "",
        message: {
          role: "custom",
          customType: "openpi-web-command-input",
          content: "/plan",
        },
      },
      {
        id: "a2",
        type: "message",
        timestamp: new Date(t0 + 2_000).toISOString(),
        message: { role: "assistant", content: "Second answer" },
      },
      {
        id: "t2",
        type: "custom",
        timestamp: new Date(t0 + 2_400).toISOString(),
        turnTiming: makeTiming({
          startedAt: t0 + 2_000,
          elapsedMs: 400,
          promptEntryId: "cmd2",
          resultEntryId: "a2",
        }),
      },
    ];

    const nodes = trajectoryRecords(entries);
    const timingsByKey = new Map(
      entries.flatMap((e) => (e.turnTiming ? [[e.id, e.turnTiming]] : [])),
    );
    const { promptEntryIds, turnByKey } = deriveTrajectoryTurns(
      nodes,
      timingsByKey,
    );
    expect(promptEntryIds).toEqual(new Set(["u1", "cmd2"]));
    expect(turnByKey.get("u1")).toBe(1);
    expect(turnByKey.get("a1")).toBe(1);
    expect(turnByKey.get("t1")).toBe(1);
    expect(turnByKey.get("cmd2")).toBe(2);
    expect(turnByKey.get("a2")).toBe(2);
    expect(turnByKey.get("t2")).toBe(2);

    // Sequence places turn 2 boundary at cmd2 (index 3).
    const seq = deriveTrajectoryTimeline(nodes, "sequence", timingsByKey);
    expect(seq?.turnBoundaries).toEqual([
      { turn: 1, time: 0 },
      { turn: 2, time: 3 },
    ]);

    // Actual/Time place turn 2 boundary at the earliest valid projected span in turn 2
    // (a2/t2 at t0+2000 because cmd2 has no recorded timestamp).
    const actual = deriveTrajectoryTimeline(nodes, "actual", timingsByKey);
    expect(actual?.turnBoundaries).toEqual([
      { turn: 1, time: t0 },
      { turn: 2, time: t0 + 2_000 },
    ]);

    // Duration compresses the 1500ms gap between t1 (t0+500) and a2/t2 (t0+2000).
    const duration = deriveTrajectoryTimeline(nodes, "duration", timingsByKey);
    expect(duration?.turnBoundaries).toEqual([
      { turn: 1, time: t0 },
      { turn: 2, time: t0 + 500 },
    ]);

    // Event table marks cmd2 as turn-start for Turn 2 identically to timeline turn assignment.
    const rendered = render(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(Trajectory, {
          snapshot: makeSnapshot(entries),
          running: false,
        }),
      ),
    );
    const cmdRow = rendered.container.querySelector<HTMLTableRowElement>(
      'tr[data-record-key="cmd2"]',
    );
    expect(cmdRow?.getAttribute("data-turn-start")).toBe("true");
    expect(
      cmdRow?.querySelector(".trajectory-turn-label-compact")?.textContent,
    ).toBe("#2");

    // Boundary line for turn 2 is rendered in duration mode on the overview track.
    fireEvent.click(
      screen.getByRole("button", { name: /Use actual duration/i }),
    );
    const overview = rendered.container.querySelector(".trajectory-overview");
    expect(overview?.getAttribute("data-timeline-mode")).toBe("duration");
    const turn2Boundary = rendered.container.querySelector(
      '.trajectory-turn-boundary[data-turn="2"]',
    );
    expect(turn2Boundary).toBeTruthy();
  });

  it("renders an empty overview track (never sequence fallback) when switching to duration with only unknown-start records", () => {
    const entries: NonNullable<WebSnapshot["selectedSession"]>["entries"] = [
      {
        id: "a-only",
        type: "message",
        timestamp: "",
        message: {
          role: "assistant",
          content: "",
          parts: [
            {
              type: "toolCall",
              id: "call-1",
              name: "bash",
              arguments: '{"command":"pwd"}',
            },
          ],
        },
      },
    ];

    const rendered = render(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(Trajectory, {
          snapshot: makeSnapshot(entries),
          running: false,
        }),
      ),
    );

    expect(
      rendered.container.querySelectorAll(".trajectory-span"),
    ).toHaveLength(2);

    fireEvent.click(
      screen.getByRole("button", { name: /Use actual duration/i }),
    );

    expect(
      rendered.container
        .querySelector(".trajectory-overview")
        ?.getAttribute("data-timeline-mode"),
    ).toBeNull();
    expect(
      rendered.container.querySelectorAll(".trajectory-span"),
    ).toHaveLength(0);
  });
});

describe("trajectory table & interaction polish (Wave 1.5)", () => {
  function interactionEntries(): NonNullable<
    WebSnapshot["selectedSession"]
  >["entries"] {
    const t0 = Date.parse("2026-10-14T00:00:00.000Z");
    return [
      {
        id: "u1",
        type: "message",
        timestamp: new Date(t0).toISOString(),
        message: { role: "user", content: "Inspect target file" },
      },
      {
        id: "a1",
        type: "message",
        timestamp: new Date(t0 + 100).toISOString(),
        message: {
          role: "assistant",
          content: "",
          parts: [
            {
              type: "toolCall",
              id: "c1",
              name: "read",
              arguments: '{"path":"src/target.ts"}',
            },
          ],
        },
      },
      {
        id: "r1",
        type: "message",
        timestamp: new Date(t0 + 200).toISOString(),
        message: {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "read",
          content: "export const x = 1;",
          isError: false,
        },
      },
      {
        id: "u2",
        type: "message",
        timestamp: new Date(t0 + 1_000).toISOString(),
        message: { role: "user", content: "Run check" },
      },
      {
        id: "a2",
        type: "message",
        timestamp: new Date(t0 + 1_100).toISOString(),
        message: {
          role: "assistant",
          content: "",
          parts: [
            {
              type: "toolCall",
              id: "c2",
              name: "bash",
              arguments: '{"command":"bun run check"}',
            },
          ],
        },
      },
      {
        id: "r2",
        type: "message",
        timestamp: new Date(t0 + 1_300).toISOString(),
        message: {
          role: "toolResult",
          toolCallId: "c2",
          toolName: "bash",
          content: "ok",
          isError: false,
        },
      },
    ];
  }

  it("supports multi-token search across fields, keeps inspector open across filtering/0-hits, and omits extra sticky thead", () => {
    const rendered = render(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(Trajectory, {
          snapshot: makeSnapshot(interactionEntries()),
          running: false,
        }),
      ),
    );

    expect(
      rendered.container.querySelector(".trajectory-table thead"),
    ).toBeNull();

    fireEvent.click(
      rendered.container.querySelector('tr[data-record-key="u1"]')!,
    );
    expect(
      rendered.container.querySelector(".trajectory-inspector h2")?.textContent,
    ).toBe(i18n.t("trajectory_user"));

    const searchInput = screen.getByRole("searchbox", {
      name: i18n.t("trajectorySearch"),
    });
    fireEvent.change(searchInput, { target: { value: "read target.ts" } });
    const rows = rendered.container.querySelectorAll("tr.trajectory-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.getAttribute("data-record-key")).toBe("a1:call:0");
    // Inspector remains open for u1 even though u1 is filtered out of visible rows.
    expect(
      rendered.container.querySelector(".trajectory-inspector"),
    ).toBeTruthy();

    fireEvent.change(searchInput, { target: { value: "no-such-record-xyz" } });
    expect(screen.getByText(i18n.t("trajectoryNoMatches"))).toBeTruthy();
    expect(
      rendered.container.querySelector(".trajectory-inspector"),
    ).toBeTruthy();
  });

  it("auto-scrolls on brush, preserves brush on append, and clears brush on outside-row click or keyboard span activation", () => {
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;

    const initialEntries = interactionEntries();
    const rendered = render(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(Trajectory, {
          snapshot: makeSnapshot(initialEntries),
          running: false,
        }),
      ),
    );

    const track = rendered.container.querySelector<HTMLDivElement>(
      ".trajectory-timeline-track",
    )!;
    expect(track.tabIndex).toBe(0);
    for (const span of rendered.container.querySelectorAll(
      ".trajectory-span",
    )) {
      expect(span.getAttribute("tabindex")).toBeNull();
    }

    vi.spyOn(track, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 100,
      bottom: 42,
      width: 100,
      height: 42,
      toJSON: () => ({}),
    });

    // Brush [0, 20%] of the 6-span sequence domain ([0, 1.2]), selecting u1 and a1.
    fireEvent.pointerDown(track, { button: 0, clientX: 0, pointerId: 1 });
    fireEvent.pointerMove(track, { clientX: 20, pointerId: 1 });
    fireEvent.pointerUp(track, { button: 0, clientX: 20, pointerId: 1 });

    expect(
      rendered.container
        .querySelector(".trajectory-ledger")
        ?.getAttribute("data-range"),
    ).toBe("true");
    expect(scrollIntoView).toHaveBeenCalled();
    expect(
      rendered.container
        .querySelector('tr[data-record-key="a2:call:0"]')
        ?.getAttribute("data-timeline-focus"),
    ).toBe("outside");

    // Streaming append keeps the active brush range intact.
    const appendedEntries = [
      ...initialEntries,
      {
        id: "a2-final",
        type: "message" as const,
        timestamp: new Date(
          Date.parse("2026-10-14T00:00:02.000Z"),
        ).toISOString(),
        message: { role: "assistant" as const, content: "Done" },
      },
    ];
    rendered.rerender(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(Trajectory, {
          snapshot: makeSnapshot(appendedEntries),
          running: true,
        }),
      ),
    );
    expect(
      rendered.container
        .querySelector(".trajectory-ledger")
        ?.getAttribute("data-range"),
    ).toBe("true");

    // Clicking an outside-range row clears the active brush.
    fireEvent.click(
      rendered.container.querySelector('tr[data-record-key="a2:call:0"]')!,
    );
    expect(
      rendered.container
        .querySelector(".trajectory-ledger")
        ?.getAttribute("data-range"),
    ).toBeNull();

    // Re-brush, then verify shared keyboard activation clears brush and uncollapses only target turn.
    fireEvent.doubleClick(
      rendered.container.querySelector('tr[data-record-key="u1"]')!,
    );
    fireEvent.doubleClick(
      rendered.container.querySelector('tr[data-record-key="u2"]')!,
    );
    expect(
      rendered.container.querySelector('tr[data-record-key="a2:call:0"]'),
    ).toBeNull();

    fireEvent.pointerDown(track, { button: 0, clientX: 0, pointerId: 2 });
    fireEvent.pointerMove(track, { clientX: 20, pointerId: 2 });
    fireEvent.pointerUp(track, { button: 0, clientX: 20, pointerId: 2 });
    expect(
      rendered.container
        .querySelector(".trajectory-ledger")
        ?.getAttribute("data-range"),
    ).toBe("true");

    // Selected is currently a2:call:0 (in Turn 2); Enter on track shares click handler:
    // clears brush, selects record, and uncollapses Turn 2 while keeping Turn 1 collapsed.
    fireEvent.keyDown(track, { key: "Enter" });
    expect(
      rendered.container
        .querySelector(".trajectory-ledger")
        ?.getAttribute("data-range"),
    ).toBeNull();
    expect(
      rendered.container.querySelector('tr[data-record-key="a2:call:0"]'),
    ).toBeTruthy();
    expect(
      rendered.container.querySelector('tr[data-record-key="a1:call:0"]'),
    ).toBeNull();
  });

  it("preserves last-used inspector detail tab across event switches and persists duration toggle", () => {
    vi.stubGlobal("localStorage", jsdom.window.localStorage);
    window.localStorage.removeItem("openpi.trajectory.duration");
    const entries = interactionEntries();
    const firstRender = render(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(Trajectory, {
          snapshot: makeSnapshot(entries),
          running: false,
        }),
      ),
    );

    fireEvent.click(
      firstRender.container.querySelector('tr[data-record-key="a1:call:0"]')!,
    );
    fireEvent.click(
      screen.getByRole("tab", { name: i18n.t("trajectoryTimingTab") }),
    );
    expect(
      screen
        .getByRole("tab", { name: i18n.t("trajectoryTimingTab") })
        .getAttribute("aria-selected"),
    ).toBe("true");

    // Switching to another tool call keeps the timing tab active.
    fireEvent.click(
      firstRender.container.querySelector('tr[data-record-key="a2:call:0"]')!,
    );
    expect(
      screen
        .getByRole("tab", { name: i18n.t("trajectoryTimingTab") })
        .getAttribute("aria-selected"),
    ).toBe("true");

    // Toggle duration and verify persistence across remount.
    const durationButton = screen.getByRole("button", {
      name: /Use actual duration/i,
    });
    expect(durationButton.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(durationButton);
    expect(window.localStorage.getItem("openpi.trajectory.duration")).toBe(
      "true",
    );
    expect(durationButton.getAttribute("aria-pressed")).toBe("true");

    firstRender.unmount();
    render(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(Trajectory, {
          snapshot: makeSnapshot(entries),
          running: false,
        }),
      ),
    );
    expect(
      screen
        .getByRole("button", { name: /Use actual duration/i })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });
});
