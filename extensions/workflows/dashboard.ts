/**
 * /workflows dashboard: a native custom-editor page with a run list and a per-run
 * detail view (phases sidebar + agents panel), modeled after:
 *
 *   name                                             5/5 agents · 31m18s · done
 *   description
 *   ╭ Phases ────────────╮ ╭ Gather · 3 agents ──────────────────────────────╮
 *   │ ❯ ✓ Gather     3/3 │ │ ✓ CodeRabbit feedback   gpt-5 · 7%/372k  5m37s│
 *   │   ⠿ Verify     1/1 │ │ ⠿ Other bot feedback    gpt-5 · 9%/372k  4m43s│
 *   ╰────────────────────╯ ╰─────────────────────────────────────────────────╯
 *   up/down select · right enter · left back · s save report
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
  type ExtensionContext,
  getAgentDir,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  type TUI,
  type TuiMouseEvent,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { AgentSessionPage } from "../shared/agent-session-page.ts";
import { fitNavigationSides } from "../shared/below-editor-navigation.ts";
import { contextPercent } from "../shared/context-utilization.ts";
import {
  panelFrame,
  type ScreenHint,
  screenTitleLine,
  hintLine as sharedHintLine,
} from "../shared/screen-chrome.ts";
import { SPINNER_INTERVAL_MS, spinnerFrame } from "../shared/spinner.ts";
import { projectWorkflowGraph } from "./graph-projection.ts";
import {
  type AgentRecord,
  agentContext,
  aggregateUsage,
  countStates,
  formatElapsed,
  formatUsage,
  type PhaseGroup,
  phaseGroups,
  resolveWorkflowRunTarget,
  resultJson,
  sanitizeLine,
  shortenHome,
  stateGlyph,
  statusColor,
  statusGlyph,
  statusWord,
  type Theme,
  type WorkflowDetails,
  workflowGraphRecords,
} from "./model.ts";
import {
  hydrateRunArtifacts,
  listPersistedRunIds,
  matchesRunScope,
  normalizePersistedWorkflowDetails,
  normalizeReadRecord,
  type ReadPersistedRunOptions,
  readPersistedWorkflowDetails,
  readPersistedWorkflowRecord,
  recoverStaleWorkflowDetails,
  runsDir,
  sessionWorkflowRunIds,
} from "./persisted-runs.ts";
import { measureWorkflowDetailsBytes } from "./retention.ts";
import { writeFileAtomic } from "./serialization.ts";
import { WorkflowTranscriptAdapter } from "./transcript.ts";
import { dashboardPageRows } from "./dashboard-page.ts";

export {
  listPersistedRunIds,
  normalizePersistedWorkflowDetails,
  type ReadPersistedRunOptions,
  readPersistedWorkflowDetails,
  recoverStaleWorkflowDetails,
  sessionWorkflowRunIds,
};

const NOTICE_TTL_MS = 4000;
const MIN_HEIGHT = 10;
// This is a UI projection bound. It is deliberately independent from the
// session-memory settled-run retention policy; disk remains canonical.
const DEFAULT_WORKFLOW_DASHBOARD_MAX_RUNS = 32;
const DEFAULT_WORKFLOW_DASHBOARD_MAX_BYTES = 2 * 1024 * 1024;

function wrapSelection(index: number, delta: number, length: number): number {
  if (length === 0) return 0;
  return (index + delta + length) % length;
}

export interface RunEntry {
  runId: string;
  details: WorkflowDetails;
  live: boolean;
}

export interface RunEntryLoadOptions {
  /** Explicitly opened runs remain visible even when the list is bounded. */
  initialRunId?: string;
  /** Maximum number of non-pinned persisted entries kept in the list. */
  maxRuns?: number;
  /** Maximum serialized UTF-8 bytes kept by non-pinned persisted entries. */
  maxBytes?: number;
}

export interface RunEntryLoadResult {
  entries: RunEntry[];
  /** Persisted entries omitted by the dashboard projection bound. */
  omittedRuns: number;
  /** Serialized bytes belonging to omitted persisted entries. */
  omittedBytes: number;
}

function configuredLimit(
  value: number | undefined,
  fallback: number,
  name: string,
) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError(`${name} must be a non-negative safe integer`);
  return value;
}

function compareRunEntries(a: RunEntry, b: RunEntry) {
  return (
    b.details.startedAt - a.details.startedAt || a.runId.localeCompare(b.runId)
  );
}

function measureRunEntryBytes(details: WorkflowDetails) {
  try {
    return measureWorkflowDetailsBytes(details);
  } catch {
    return undefined;
  }
}

/**
 * Build the bounded dashboard list without hydrating result/transcript
 * artifacts. Details are loaded lazily when the user opens a run.
 */
export function loadRunEntryProjection(
  active: Map<string, WorkflowDetails>,
  sessionId: string,
  referencedRunIds: ReadonlySet<string>,
  /** Hide runs untouched by the current request; live runs always show. */
  startedSince = 0,
  /** Bounded settled projections used only if canonical disk state is unreadable. */
  retained: ReadonlyMap<string, WorkflowDetails> = new Map(),
  options: RunEntryLoadOptions = {},
): RunEntryLoadResult {
  const maxRuns = configuredLimit(
    options.maxRuns,
    DEFAULT_WORKFLOW_DASHBOARD_MAX_RUNS,
    "maxRuns",
  );
  const maxBytes = configuredLimit(
    options.maxBytes,
    DEFAULT_WORKFLOW_DASHBOARD_MAX_BYTES,
    "maxBytes",
  );
  const pinned = new Map<string, RunEntry>();
  const bounded: { entry: RunEntry; bytes: number }[] = [];
  let boundedBytes = 0;
  let omittedRuns = 0;
  let omittedBytes = 0;

  const omit = (bytes: number | undefined) => {
    omittedRuns++;
    if (bytes !== undefined) omittedBytes += bytes;
  };

  const addBounded = (entry: RunEntry) => {
    const bytes = measureRunEntryBytes(entry.details);
    if (bytes === undefined) {
      omit(undefined);
      return;
    }
    bounded.push({ entry, bytes });
    bounded.sort((a, b) => compareRunEntries(a.entry, b.entry));
    boundedBytes += bytes;
    while (bounded.length > maxRuns || boundedBytes > maxBytes) {
      const oldest = bounded.pop();
      if (!oldest) break;
      boundedBytes -= oldest.bytes;
      omit(oldest.bytes);
    }
  };

  const addEntry = (entry: RunEntry, keepPinned: boolean) => {
    if (keepPinned) pinned.set(entry.runId, entry);
    else addBounded(entry);
  };

  const runIds = new Set([
    ...listPersistedRunIds(),
    ...active.keys(),
    ...retained.keys(),
  ]);
  for (const runId of runIds) {
    const live = active.get(runId);
    if (live) {
      addEntry({ runId, details: live, live: true }, true);
      continue;
    }
    // Reject unrelated history before normalizing potentially large inline
    // transcripts. Side artifacts belong to explicit detail navigation.
    const raw = readPersistedWorkflowRecord(runId);
    if (
      raw &&
      !matchesRunScope(raw, runId, sessionId, referencedRunIds, startedSince)
    ) {
      continue;
    }
    const persisted = normalizeReadRecord(runId, raw);
    const retainedDetails = retained.get(runId);
    const details = persisted ?? retainedDetails;
    if (!details) continue;
    const fromRetention =
      persisted === undefined && retainedDetails !== undefined;
    if (
      !matchesRunScope(
        details,
        runId,
        sessionId,
        referencedRunIds,
        startedSince,
        fromRetention,
      )
    ) {
      continue;
    }
    // A session reference makes a cross-session run eligible, but it remains
    // subject to the dashboard bound. Only active runs and the explicit target
    // are pinned so a long session cannot defeat count/byte limits.
    recoverStaleWorkflowDetails(details);
    addEntry({ runId, details, live: false }, runId === options.initialRunId);
  }

  return {
    entries: [
      ...pinned.values(),
      ...bounded.map((candidate) => candidate.entry),
    ].sort(compareRunEntries),
    omittedRuns,
    omittedBytes,
  };
}

export function loadRunEntries(
  active: Map<string, WorkflowDetails>,
  sessionId: string,
  referencedRunIds: ReadonlySet<string>,
  startedSince = 0,
  retained: ReadonlyMap<string, WorkflowDetails> = new Map(),
  options: RunEntryLoadOptions = {},
): RunEntry[] {
  return loadRunEntryProjection(
    active,
    sessionId,
    referencedRunIds,
    startedSince,
    retained,
    options,
  ).entries;
}

export function workflowGraphSummary(
  graph: NonNullable<WorkflowDetails["graph"]>,
) {
  const omitted = [
    graph.omitted.nodes > 0 ? `${graph.omitted.nodes} nodes` : undefined,
    graph.omitted.edges > 0 ? `${graph.omitted.edges} edges` : undefined,
    graph.omitted.diagnostics > 0
      ? `${graph.omitted.diagnostics} diagnostics`
      : undefined,
  ].filter(Boolean);
  return `${graph.nodes.length} nodes · ${graph.edges.length} edges${
    omitted.length > 0 ? ` · ${omitted.join(", ")} omitted` : ""
  }`;
}

export function buildWorkflowReport(details: WorkflowDetails): string {
  const { done, failed, uncertain } = countStates(details);
  const lines: string[] = [
    `# Workflow ${details.name ?? details.runId}`,
    "",
    `- Run: ${details.runId}`,
    `- Status: ${statusWord(details.status)}`,
    `- Agents: ${done}/${details.agents.length} ok${failed ? `, ${failed} failed` : ""}${uncertain ? `, ${uncertain} uncertain` : ""}`,
    `- Elapsed: ${formatElapsed(details.startedAt, details.finishedAt)}`,
  ];
  const totals = formatUsage(aggregateUsage(details.agents));
  if (totals) lines.push(`- Usage: ${totals}`);
  if (details.description) lines.push("", details.description);
  if (details.error) lines.push("", `**Error:** ${details.error}`);
  if (details.transcriptsOmitted) {
    const { agents, entries } = details.transcriptsOmitted;
    lines.push(
      "",
      `_${agents} of ${details.agents.length} agent transcript(s) (${entries} entries) omitted from transcripts.json to stay within its byte budget; execution facts above are complete._`,
    );
  }

  for (const group of phaseGroups(details, true)) {
    lines.push("", `## ${group.title}`, "");
    if (group.agents.length === 0) {
      lines.push("_no agents_");
      continue;
    }
    for (const agent of group.agents) {
      const status =
        agent.state === "done"
          ? "ok"
          : agent.state === "error"
            ? "FAILED"
            : agent.state === "uncertain"
              ? "UNCERTAIN"
              : "running";
      const stats = [
        agent.model,
        agentContext(agent),
        agent.acceptance ? `acceptance:${agent.acceptance.status}` : undefined,
        formatElapsed(agent.startedAt, agent.finishedAt),
      ]
        .filter(Boolean)
        .join(" · ");
      lines.push(
        `- **${agent.label}** — ${status}${stats ? ` (${stats})` : ""}`,
      );
      if (agent.error) lines.push(`  - error: ${agent.error}`);
      if (agent.timing) {
        const timing = agent.timing;
        lines.push(
          `  - timing: ${Math.round(timing.toolWallMs)}ms tool wall / ${Math.round(timing.toolDurationMs)}ms summed tool duration; ${Math.round(timing.unattributedMs)}ms unattributed; ${timing.tools.paired}/${timing.tools.started} paired; ${timing.coverage}`,
        );
        lines.push(
          `  - timing coverage: ${timing.tools.trackingDropped} tracking drops, ${timing.tools.unmatchedEnds} unmatched ends, ${timing.tools.unclosedStarts} unclosed starts, ${timing.tools.entriesOmitted} detail entries omitted; timeout=${timing.tools.timedOut}, cancelled=${timing.tools.cancelled}`,
        );
      }
      if (agent.timingArtifact)
        lines.push(`  - timing artifact: ${agent.timingArtifact}`);
      if (agent.timingArtifactState === "failed")
        lines.push(
          "  - timing artifact: persistence failed (summary retained)",
        );
    }
  }

  if (details.graph && details.graph.nodes.length > 0) {
    const labels = new Map(
      details.graph.nodes.map((node) => [node.callId, node.label] as const),
    );
    lines.push(
      "",
      "## Derived graph",
      "",
      `_observability only · ${workflowGraphSummary(details.graph)}_`,
    );
    for (const edge of details.graph.edges) {
      lines.push(
        `- ${labels.get(edge.source) ?? edge.source} → ${labels.get(edge.target) ?? edge.target}`,
      );
    }
    for (const diagnostic of details.graph.diagnostics) {
      lines.push(`- ⚠ ${diagnostic.code}: ${resultJson(diagnostic)}`);
    }
  }

  if (details.result !== undefined) {
    lines.push(
      "",
      "## Result",
      "",
      "```json",
      resultJson(details.result),
      "```",
    );
  }
  if (details.logs && details.logs.length > 0) {
    lines.push("", "## Log", "");
    if (details.logsDropped) {
      lines.push(`_${details.logsDropped} earlier line(s) dropped_`, "");
    }
    for (const entry of details.logs) lines.push(`- ${entry.text}`);
  }
  lines.push("");
  return lines.join("\n");
}

type View = "list" | "detail" | "transcript";
type DetailFocus = "phases" | "agents";

export class WorkflowDashboard {
  private _focused = false;
  get focused() {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
    if (this.transcriptPage) this.transcriptPage.focused = value;
  }

  handleMouse(event: TuiMouseEvent) {
    return this.transcriptPage?.handleMouse(event);
  }

  private view: View = "list";
  private entries: RunEntry[] = [];
  private historyLoaded = false;
  private seenRetainedRunIds = new Set<string>();
  private hydratedRunIds = new Set<string>();
  private listIndex = 0;
  private phaseIndex = 0;
  private agentIndex = 0;
  private detailFocus: DetailFocus = "phases";
  private transcriptPage?: AgentSessionPage;
  private current?: RunEntry;
  private openedDirectly = false;
  private omittedRuns = 0;
  private notice?: string;
  private noticeAt = 0;
  private disposed = false;
  private timer?: ReturnType<typeof setInterval>;
  private tui: TUI;
  private theme: Theme;
  private keybindings: KeybindingsManager;
  private getActive: () => Map<string, WorkflowDetails>;
  private getRetained: () => ReadonlyMap<string, WorkflowDetails>;
  private sessionId: string;
  private referencedRunIds: ReadonlySet<string>;
  private startedSince: number;
  private close: () => void;
  private onAbort?: (runId: string) => boolean;
  private initialToolsExpanded: boolean;
  private initialRunId?: string;
  private readonly pageRows?: (width: number) => number;

  constructor(
    tui: TUI,
    theme: Theme,
    keybindings: KeybindingsManager,
    getActive: () => Map<string, WorkflowDetails>,
    sessionId: string,
    referencedRunIds: ReadonlySet<string>,
    startedSince: number,
    close: () => void,
    initialRunId?: string,
    onAbort?: (runId: string) => boolean,
    getRetained: () => ReadonlyMap<string, WorkflowDetails> = () => new Map(),
    initialToolsExpanded = false,
    pageRows?: (width: number) => number,
  ) {
    this.pageRows = pageRows;
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.getActive = getActive;
    this.getRetained = getRetained;
    this.sessionId = sessionId;
    this.referencedRunIds = referencedRunIds;
    this.startedSince = startedSince;
    this.close = close;
    this.onAbort = onAbort;
    this.initialToolsExpanded = initialToolsExpanded;
    const initialResolution = initialRunId
      ? resolveWorkflowRunTarget(initialRunId, [
          ...listPersistedRunIds(),
          ...this.getActive().keys(),
          ...this.getRetained().keys(),
        ])
      : undefined;
    this.initialRunId = initialResolution?.ok
      ? initialResolution.runId
      : undefined;
    this.refresh();
    if (initialResolution) {
      if (initialResolution.ok) {
        const entry = this.entries.find(
          (candidate) => candidate.runId === initialResolution.runId,
        );
        if (entry) {
          this.listIndex = this.entries.indexOf(entry);
          this.enterEntry(entry, true);
        } else {
          this.notice = `Workflow run ${initialResolution.runId} could not be read.`;
          this.noticeAt = Date.now();
        }
      } else {
        this.notice = initialResolution.error;
        this.noticeAt = Date.now();
      }
    }
    this.refreshTimer();
  }

  private refreshTimer() {
    const active = Boolean(
      this.notice ||
        (this.view === "list"
          ? this.entries.some(
              (entry) => entry.live && entry.details.status === "running",
            )
          : this.view === "detail"
            ? this.current?.live && this.current.details.status === "running"
            : this.current?.live && this.selectedAgent()?.state === "running"),
    );
    if (!active) {
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
      return;
    }
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.refresh();
      this.tui.requestRender();
      this.refreshTimer();
    }, SPINNER_INTERVAL_MS);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.transcriptPage?.dispose();
    this.transcriptPage = undefined;
  }

  invalidate() {
    this.transcriptPage?.invalidate();
  }

  private refresh() {
    const selected = this.entries[this.listIndex]?.runId;
    const active = this.getActive();
    const retained = this.getRetained();
    if (!this.historyLoaded) {
      const pinnedRunId =
        this.view === "list"
          ? this.initialRunId
          : (this.current?.runId ?? this.initialRunId);
      const projection = loadRunEntryProjection(
        active,
        this.sessionId,
        this.referencedRunIds,
        this.startedSince,
        retained,
        { initialRunId: pinnedRunId },
      );
      this.entries = projection.entries;
      this.omittedRuns = projection.omittedRuns;
      this.historyLoaded = true;
    } else {
      // Animation ticks reuse historical projections. Only a newly settled run
      // needs one canonical read; stable frames never scan or reread history.
      const entries = new Map(
        this.entries.map((entry) => [entry.runId, entry]),
      );
      const settledIds = new Set([
        ...this.entries
          .filter((entry) => entry.live && !active.has(entry.runId))
          .map((entry) => entry.runId),
        ...[...retained.keys()].filter(
          (runId) =>
            !this.seenRetainedRunIds.has(runId) &&
            !entries.has(runId) &&
            !active.has(runId),
        ),
      ]);
      for (const runId of settledIds) {
        const persisted = readPersistedWorkflowDetails(runId);
        const details =
          persisted ?? retained.get(runId) ?? entries.get(runId)?.details;
        if (!details) continue;
        if (
          !matchesRunScope(
            details,
            runId,
            this.sessionId,
            this.referencedRunIds,
            this.startedSince,
            !persisted,
          )
        ) {
          entries.delete(runId);
          continue;
        }
        // Recovery operates on a projection, never on the former live owner.
        const recovered = recoverStaleWorkflowDetails({
          ...details,
          agents: details.agents.map((agent) => ({ ...agent })),
        });
        entries.set(runId, { runId, details: recovered, live: false });
        this.hydratedRunIds.delete(runId);
      }
      for (const [runId, details] of active) {
        entries.set(runId, { runId, details, live: true });
      }
      const pinnedRunId =
        this.view === "list"
          ? this.initialRunId
          : (this.current?.runId ?? this.initialRunId);
      const pinned: RunEntry[] = [];
      const bounded: { entry: RunEntry; bytes: number }[] = [];
      let boundedBytes = 0;
      for (const entry of entries.values()) {
        if (
          entry.live ||
          (pinnedRunId !== undefined && entry.runId === pinnedRunId)
        ) {
          pinned.push(entry);
          continue;
        }
        const bytes = measureRunEntryBytes(entry.details);
        if (bytes === undefined) {
          this.omittedRuns++;
          continue;
        }
        bounded.push({ entry, bytes });
        boundedBytes += bytes;
      }
      bounded.sort((a, b) => compareRunEntries(a.entry, b.entry));
      while (
        bounded.length > DEFAULT_WORKFLOW_DASHBOARD_MAX_RUNS ||
        boundedBytes > DEFAULT_WORKFLOW_DASHBOARD_MAX_BYTES
      ) {
        const oldest = bounded.pop();
        if (!oldest) break;
        boundedBytes -= oldest.bytes;
        this.omittedRuns++;
      }
      this.entries = [
        ...pinned,
        ...bounded.map((candidate) => candidate.entry),
      ].sort(compareRunEntries);
    }
    for (const runId of retained.keys()) this.seenRetainedRunIds.add(runId);
    if (selected) {
      const index = this.entries.findIndex((e) => e.runId === selected);
      if (index >= 0) this.listIndex = index;
    }
    this.listIndex = Math.min(
      this.listIndex,
      Math.max(0, this.entries.length - 1),
    );
    if (this.current) {
      const refreshed = this.entries.find(
        (e) => e.runId === this.current?.runId,
      );
      if (refreshed) {
        if (!this.current.live && !refreshed.live) {
          // Keep the selected detail's already-hydrated artifacts while the
          // list projection is refreshed from compact metadata.
          this.current = { ...refreshed, details: this.current.details };
        } else if (this.current.live && !refreshed.live) {
          // A live run may settle while its detail view is open. Keep the
          // compact projection until a transcript or report is requested.
          this.current = refreshed;
          this.hydratedRunIds.delete(refreshed.runId);
        } else {
          this.current = refreshed;
        }
      }
    }
    if (this.view === "transcript") this.hydrateCurrent();
    if (this.notice && Date.now() - this.noticeAt > NOTICE_TTL_MS)
      this.notice = undefined;
  }

  private enterEntry(entry: RunEntry, directly: boolean) {
    this.current = entry;
    this.openedDirectly = directly;
    const groups = phaseGroups(entry.details, true);
    const currentPhase = groups.findIndex(
      (group) => group.title === entry.details.currentPhase,
    );
    this.phaseIndex = Math.max(0, currentPhase);
    this.agentIndex = 0;
    this.detailFocus = "phases";
    this.view = "detail";
  }

  private groups(): PhaseGroup[] {
    if (!this.current) return [];
    return phaseGroups(this.current.details, true);
  }

  private selectedGroup(): PhaseGroup | undefined {
    return this.groups()[this.phaseIndex];
  }

  private selectedAgent(): AgentRecord | undefined {
    return this.selectedGroup()?.agents[this.agentIndex];
  }

  private clampAgentIndex() {
    const agents = this.selectedGroup()?.agents ?? [];
    this.agentIndex = Math.min(this.agentIndex, Math.max(0, agents.length - 1));
  }

  private hydrateCurrent() {
    const entry = this.current;
    if (!entry || entry.live || this.hydratedRunIds.has(entry.runId)) return;
    const details = structuredClone(entry.details);
    hydrateRunArtifacts(entry.runId, details);
    this.current = { ...entry, details };
    this.hydratedRunIds.add(entry.runId);
  }

  private saveReport() {
    this.hydrateCurrent();
    const entry = this.current;
    if (!entry) return;
    const target = path.join(runsDir(), entry.runId, "report.md");
    try {
      writeFileAtomic(target, buildWorkflowReport(entry.details));
      this.setNotice(`saved ${shortenHome(target)}`);
    } catch (error) {
      this.setNotice(
        `save failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Request cancellation of a run by id, surfacing the outcome as a notice. */
  private abortRun(entry: RunEntry | undefined) {
    if (!entry) return;
    if (entry.details.status !== "running") {
      this.setNotice(`${entry.runId} is already ${entry.details.status}`);
      return;
    }
    const stopped = this.onAbort?.(entry.runId) ?? false;
    this.setNotice(
      stopped ? `stopping ${entry.runId}…` : `cannot stop ${entry.runId}`,
    );
  }

  private setNotice(text: string) {
    this.notice = text;
    this.noticeAt = Date.now();
    this.refreshTimer();
  }

  handleInput(data: string) {
    const up = this.keybindings.matches(data, "tui.select.up") || data === "k";
    const down =
      this.keybindings.matches(data, "tui.select.down") || data === "j";
    const left =
      this.keybindings.matches(data, "tui.editor.cursorLeft") || data === "h";
    const right =
      this.keybindings.matches(data, "tui.editor.cursorRight") || data === "l";
    const confirm = this.keybindings.matches(data, "tui.select.confirm");
    const cancel = this.keybindings.matches(data, "tui.select.cancel");

    if (this.view === "list") {
      if (up) {
        this.listIndex = wrapSelection(this.listIndex, -1, this.entries.length);
      } else if (down) {
        this.listIndex = wrapSelection(this.listIndex, 1, this.entries.length);
      } else if (data === "g") {
        this.listIndex = 0;
      } else if (data === "G") {
        this.listIndex = Math.max(0, this.entries.length - 1);
      } else if (data === "x") {
        this.abortRun(this.entries[this.listIndex]);
      } else if (confirm || right) {
        const entry = this.entries[this.listIndex];
        if (entry) this.enterEntry(entry, false);
      } else if (cancel || left) {
        this.close();
        return;
      }
    } else if (this.view === "detail") {
      if (this.detailFocus === "phases") {
        if (up) {
          this.phaseIndex = wrapSelection(
            this.phaseIndex,
            -1,
            this.groups().length,
          );
          this.agentIndex = 0;
        } else if (down) {
          this.phaseIndex = wrapSelection(
            this.phaseIndex,
            1,
            this.groups().length,
          );
          this.agentIndex = 0;
        } else if (data === "g") {
          this.phaseIndex = 0;
          this.agentIndex = 0;
        } else if (data === "G") {
          this.phaseIndex = Math.max(0, this.groups().length - 1);
          this.agentIndex = 0;
        } else if (
          right ||
          (confirm && (this.selectedGroup()?.agents.length ?? 0) > 0)
        ) {
          if ((this.selectedGroup()?.agents.length ?? 0) > 0) {
            this.detailFocus = "agents";
            this.clampAgentIndex();
          }
        } else if (cancel || left) {
          if (this.openedDirectly) this.close();
          else {
            this.view = "list";
            this.refresh();
          }
        }
      } else {
        const agents = this.selectedGroup()?.agents ?? [];
        if (up) {
          this.agentIndex = wrapSelection(this.agentIndex, -1, agents.length);
        } else if (down) {
          this.agentIndex = wrapSelection(this.agentIndex, 1, agents.length);
        } else if (data === "g") {
          this.agentIndex = 0;
        } else if (data === "G") {
          this.agentIndex = Math.max(0, agents.length - 1);
        } else if (left || cancel) {
          this.detailFocus = "phases";
        } else if ((right || confirm) && this.selectedAgent()) {
          this.openTranscriptPage();
        }
      }
      if (data === "s") this.saveReport();
      if (data === "x") this.abortRun(this.current);
    } else {
      this.transcriptPage?.handleInput(data);
      this.refreshTimer();
      return;
    }
    this.refreshTimer();
    this.tui.requestRender();
  }

  render(width: number): string[] {
    if (this.view === "transcript" && this.transcriptPage) {
      return this.transcriptPage.render(width);
    }
    const height = this.pageRows
      ? this.pageRows(width)
      : Math.max(1, this.tui.terminal.rows - 1);
    if (height < MIN_HEIGHT) {
      return [
        truncateToWidth(
          `${this.keys("tui.select.cancel")} back/close · Workflows · ${this.entries.length} runs`,
          width,
          "",
        ),
        ...Array(Math.max(0, height - 1)).fill(""),
      ];
    }
    let lines: string[];
    if (this.view === "detail" && this.current) {
      lines = this.renderDetail(this.current.details, width, height);
    } else {
      lines = this.renderList(width, height);
    }
    return lines.map((line) => truncateToWidth(line, width, ""));
  }

  private openTranscriptPage() {
    this.hydrateCurrent();
    const transcriptAdapter = new WorkflowTranscriptAdapter();
    this.view = "transcript";
    this.transcriptPage = new AgentSessionPage(
      this.tui,
      this.theme,
      this.keybindings,
      {
        getState: () => {
          const details = this.current?.details;
          const agent = this.selectedAgent();
          if (!details || !agent) return undefined;
          return {
            id: agent.callId ?? `agent-${agent.index}`,
            title: agent.label,
            status: agent.state,
            document: transcriptAdapter.document(
              agent.transcript,
              agent.worktreePath,
            ),
            metadata: [
              `${details.name ?? details.runId} · ${agent.phase ?? "unphased"}`,
              agent.model,
              agentContext(agent),
              agent.acceptance
                ? `acceptance:${agent.acceptance.status}`
                : undefined,
              formatElapsed(agent.startedAt, agent.finishedAt),
            ],
            errorText: agent.error,
            emptyText: details.transcriptsOmitted
              ? `transcript unavailable (this run omitted ${details.transcriptsOmitted.agents} agent transcript(s) from transcripts.json to stay within its byte budget)`
              : "transcript unavailable (this run predates transcript capture)",
          };
        },
        close: () => {
          this.transcriptPage?.dispose();
          this.transcriptPage = undefined;
          this.view = "detail";
          this.detailFocus = "agents";
          this.refreshTimer();
          this.tui.requestRender();
        },
      },
      { toolsExpanded: this.initialToolsExpanded },
      this.pageRows,
    );
    this.transcriptPage.focused = this.focused;
    this.tui.requestRender();
  }

  /** Bordered panel with a title in the top border, padded to exact height. */
  private panel(
    title: string,
    rows: string[],
    width: number,
    height: number,
  ): string[] {
    return panelFrame(this.theme, { label: title, rows, width, height });
  }

  /** Scroll window keeping `selected` visible. */
  private windowed<T>(
    items: T[],
    selected: number,
    size: number,
  ): { items: T[]; offset: number } {
    if (items.length <= size) return { items, offset: 0 };
    const offset = Math.max(
      0,
      Math.min(selected - Math.floor(size / 2), items.length - size),
    );
    return { items: items.slice(offset, offset + size), offset };
  }

  private keys(binding: Parameters<KeybindingsManager["getKeys"]>[0]) {
    return this.keybindings.getKeys(binding).join("/") || "unbound";
  }

  private hintLine(hints: readonly ScreenHint[], width: number): string {
    return sharedHintLine(this.theme, hints, width, this.notice);
  }

  private renderList(width: number, height: number): string[] {
    const theme = this.theme;
    const lines: string[] = [];
    const omittedNotice =
      this.omittedRuns > 0
        ? theme.fg(
            "dim",
            `${this.omittedRuns} run${this.omittedRuns === 1 ? "" : "s"} omitted from this view; full artifacts remain on disk.`,
          )
        : undefined;
    lines.push(
      screenTitleLine(
        theme,
        "Workflows",
        `${this.entries.length} run${this.entries.length === 1 ? "" : "s"}${this.omittedRuns > 0 ? ` · ${this.omittedRuns} omitted` : ""}`,
        width,
      ),
    );
    if (omittedNotice) lines.push(omittedNotice);

    const panelHeight = Math.max(1, height - 2 - (omittedNotice ? 1 : 0));
    const bodyHeight = Math.max(0, panelHeight - 2);

    if (this.entries.length === 0) {
      lines.push(
        ...this.panel(
          "Runs",
          [theme.fg("dim", " no workflow runs for this request")],
          width,
          panelHeight,
        ),
      );
      lines.push(
        this.hintLine([[this.keys("tui.select.cancel"), "close"]], width),
      );
      return lines;
    }

    const { items, offset } = this.windowed(
      this.entries,
      this.listIndex,
      bodyHeight,
    );
    const rows = items.map((entry, i) => {
      const index = offset + i;
      const selected = index === this.listIndex;
      const d = entry.details;
      const marker = selected ? theme.fg("accent", "❯") : " ";
      const name = d.name ?? d.runId;
      const label = selected
        ? theme.fg("accent", name)
        : theme.fg("text", name);
      const { done, failed, uncertain } = countStates(d);
      const settled = done + failed;
      const right =
        theme.fg(
          "dim",
          `${settled}/${d.agents.length} agents${uncertain ? ` · ${uncertain} uncertain` : ""} · ${formatElapsed(d.startedAt, d.finishedAt)} · `,
        ) +
        theme.fg(statusColor(d.status), statusWord(d.status)) +
        " ";
      const left = ` ${marker} ${statusGlyph(d.status, theme, Date.now())} ${label} ${theme.fg("dim", d.runId)}`;
      return fitNavigationSides(left, right, width - 2);
    });
    lines.push(...this.panel("Runs", rows, width, panelHeight));
    lines.push(
      this.hintLine(
        [
          [
            `${this.keys("tui.select.up")}/${this.keys("tui.select.down")}`,
            "select",
          ],
          [this.keys("tui.select.confirm"), "open"],
          ["x", "stop"],
          [this.keys("tui.select.cancel"), "close"],
        ],
        width,
      ),
    );
    return lines;
  }

  private renderDetail(
    d: WorkflowDetails,
    width: number,
    height: number,
  ): string[] {
    const theme = this.theme;
    const lines: string[] = [];

    const { done, failed, uncertain } = countStates(d);
    const settled = done + failed;
    // Same language as the transcript card: the glyph carries the state, the
    // status word only shows for terminal states.
    const right =
      theme.fg(
        "dim",
        `${settled}/${d.agents.length} agents${uncertain ? ` · ${uncertain} uncertain` : ""} · ${formatElapsed(d.startedAt, d.finishedAt)}`,
      ) +
      (d.status === "running"
        ? " "
        : theme.fg("dim", " · ") +
          theme.fg(statusColor(d.status), statusWord(d.status)) +
          " ");
    lines.push(
      fitNavigationSides(
        ` ${statusGlyph(d.status, theme, Date.now())} ${theme.bold(theme.fg("accent", d.name ?? d.runId))}`,
        right,
        width,
      ),
    );
    const totals = formatUsage(aggregateUsage(d.agents));
    // A graph with no edges is a flat swarm — "N nodes · 0 edges" is noise.
    const graphSummary =
      d.graph && d.graph.edges.length > 0
        ? workflowGraphSummary(d.graph)
        : undefined;
    const subRight = [graphSummary, totals].filter(Boolean).join(" · ");
    const subLeft = " " + theme.fg("muted", d.description ?? d.runId);
    lines.push(
      fitNavigationSides(
        subLeft,
        subRight ? theme.fg("dim", `${subRight} `) : " ",
        width,
      ),
    );

    // Run-level notice mirroring the saved report and completion alert: without
    // it, opening a dropped agent's empty transcript reads as "predates capture"
    // with no on-screen evidence anything was omitted (issue #558).
    const omissionNotice = d.transcriptsOmitted
      ? theme.fg(
          "warning",
          ` ${d.transcriptsOmitted.agents} agent transcript(s) (${d.transcriptsOmitted.entries} entries) omitted from transcripts.json (byte budget).`,
        )
      : undefined;
    if (omissionNotice) lines.push(omissionNotice);

    const groups = this.groups();
    this.phaseIndex = Math.min(this.phaseIndex, Math.max(0, groups.length - 1));
    const selectedGroup = groups[this.phaseIndex];
    this.clampAgentIndex();

    // A narrator strip under the panels, since log() is run-wide and belongs to
    // no single phase. It yields rows to the panels first: on a short terminal
    // the agent list is what the view exists for.
    const logBudget = Math.max(0, Math.min(3, height - 12));
    const recentLogs = (d.logs ?? []).slice(-logBudget);
    const panelHeight =
      height - 3 - recentLogs.length - (omissionNotice ? 1 : 0);
    const bodyHeight = Math.max(0, panelHeight - 2);

    // Left: phases sidebar.
    const maxTitle = Math.max(8, ...groups.map((g) => g.title.length));
    const sidebarWidth = Math.min(
      Math.max(maxTitle + 12, 20),
      Math.floor(width / 3),
    );
    const sidebarInner = sidebarWidth - 2;
    const phaseWindow = this.windowed(groups, this.phaseIndex, bodyHeight);
    const phaseRows = phaseWindow.items.map((group, i) => {
      const index = phaseWindow.offset + i;
      const selected = index === this.phaseIndex;
      const marker = selected
        ? theme.fg(this.detailFocus === "phases" ? "accent" : "muted", "❯")
        : " ";
      const groupDone = group.agents.filter(
        (a) => a.state !== "running",
      ).length;
      const square = groupGlyph(group, theme);
      const title =
        selected && this.detailFocus === "phases"
          ? theme.fg("accent", group.title)
          : theme.fg("text", group.title);
      const counts =
        group.agents.length > 0
          ? theme.fg("dim", `${groupDone}/${group.agents.length} `)
          : theme.fg("dim", "- ");
      return fitNavigationSides(
        ` ${marker} ${square} ${title}`,
        counts,
        sidebarInner,
      );
    });

    // Right: agents in the selected phase.
    const agentsWidth = width - sidebarWidth - 1;
    const agentsInner = agentsWidth - 2;
    const agentRows: string[] = [];
    if (selectedGroup) {
      const maxLabel = Math.max(
        0,
        ...selectedGroup.agents.map((a) => a.label.length),
      );
      const models = new Set(
        selectedGroup.agents.map((a) => a.model).filter(Boolean),
      );
      const mixedModels = models.size > 1;
      const agentWindow = this.windowed(
        selectedGroup.agents,
        this.agentIndex,
        bodyHeight,
      );
      for (const [visibleIndex, agent] of agentWindow.items.entries()) {
        const index = agentWindow.offset + visibleIndex;
        const selected = index === this.agentIndex;
        const marker =
          selected && this.detailFocus === "agents"
            ? theme.fg("accent", "❯")
            : " ";
        // The model repeats on every row when the run is homogeneous; only
        // mixed fleets earn a per-row model. Context occupancy matters while
        // an agent runs; once settled, its cost is the elapsed on the right.
        const percent = contextPercent({
          tokens: agent.usage.contextTokens,
          contextWindow: agent.contextWindow,
        });
        const stats = [
          mixedModels ? agent.model : undefined,
          agent.state === "running" && percent !== undefined
            ? `${percent}%`
            : undefined,
          agent.acceptance
            ? `acceptance:${agent.acceptance.status}`
            : undefined,
        ]
          .filter(Boolean)
          .join(" · ");
        const label =
          selected && this.detailFocus === "agents"
            ? theme.fg("accent", agent.label.padEnd(Math.min(maxLabel, 40)))
            : theme.fg("text", agent.label.padEnd(Math.min(maxLabel, 40)));
        const left = ` ${marker} ${stateGlyph(agent.state, theme, Date.now())} ${label}${stats ? `  ${theme.fg("dim", stats)}` : ""}`;
        const right = theme.fg(
          "dim",
          `${formatElapsed(agent.startedAt, agent.finishedAt)} `,
        );
        agentRows.push(fitNavigationSides(left, right, agentsInner));
        if (agent.error) {
          agentRows.push(
            truncateToWidth(
              `       ${theme.fg("error", displayError(agent.error))}`,
              agentsInner,
              "…",
            ),
          );
        }
      }
      if (selectedGroup.agents.length === 0) {
        agentRows.push(theme.fg("dim", " no agents in this phase yet"));
      }
    }
    if (d.error) {
      agentRows.push("");
      agentRows.push(
        truncateToWidth(
          ` ${theme.fg("error", `workflow error: ${d.error}`)}`,
          agentsInner,
          "…",
        ),
      );
    }

    const agentCount = selectedGroup?.agents.length ?? 0;
    const agentsTitle = selectedGroup
      ? `${selectedGroup.title} · ${agentCount} agent${agentCount === 1 ? "" : "s"}`
      : "Agents";
    const leftPanel = this.panel(
      "Phases",
      phaseRows,
      sidebarWidth,
      panelHeight,
    );
    const rightPanel = this.panel(
      agentsTitle,
      agentRows,
      agentsWidth,
      panelHeight,
    );
    for (let i = 0; i < panelHeight; i++) {
      lines.push(`${leftPanel[i] ?? ""} ${rightPanel[i] ?? ""}`);
    }
    for (const entry of recentLogs) {
      lines.push(
        truncateToWidth(
          ` ${theme.fg("muted", "›")} ${theme.fg("dim", entry.text)}`,
          width,
          "…",
        ),
      );
    }

    const hints: ScreenHint[] =
      this.detailFocus === "phases"
        ? [
            ["j/k", "select phase"],
            [
              `l/${this.keys("tui.editor.cursorRight")}/${this.keys("tui.select.confirm")}`,
              "agents",
            ],
            [this.keys("tui.select.cancel"), "back"],
            ["x", "stop"],
            ["s", "save report"],
          ]
        : [
            ["j/k", "select agent"],
            [
              `h/${this.keys("tui.editor.cursorLeft")}/${this.keys("tui.select.cancel")}`,
              "phases",
            ],
            [
              `l/${this.keys("tui.editor.cursorRight")}/${this.keys("tui.select.confirm")}`,
              "details",
            ],
            ["x", "stop"],
            ["s", "save report"],
          ];
    lines.push(this.hintLine(hints, width));
    return lines;
  }
}

/**
 * Agent errors often arrive as an HTTP status plus a JSON body
 * (`429: {"message":"user rate limit exceeded …"}`); the panel row keeps the
 * status code and the message, dropping the braces and quotes.
 */
function displayError(error: string) {
  const clean = sanitizeLine(error, 2_000);
  const match = clean.match(/^(\d{3})[:\s]*\{\s*"message"\s*:\s*"([^"]+)"/);
  if (match) return `${match[1]}: ${match[2]}`;
  return clean;
}

function groupGlyph(group: PhaseGroup, theme: Theme) {
  if (group.agents.length === 0) return theme.fg("dim", "○");
  if (group.agents.some((a) => a.state === "running"))
    return theme.fg("warning", spinnerFrame(Date.now()));
  if (group.agents.some((a) => a.state === "uncertain"))
    return theme.fg("warning", "?");
  if (group.agents.some((a) => a.state === "error"))
    return theme.fg("error", "✗");
  return theme.fg("success", "✓");
}

/** Use Pi's editor replacement so its renderer owns chat image visibility. */
export async function showWorkflowDashboard(
  ctx: ExtensionContext,
  getActive: () => Map<string, WorkflowDetails>,
  initialRunId?: string,
  startedSince = 0,
  onAbort?: (runId: string) => boolean,
  getRetained?: () => ReadonlyMap<string, WorkflowDetails>,
) {
  await ctx.ui.custom<void>(
    (tui, theme, keybindings, done) => {
      const dashboard = new WorkflowDashboard(
        tui,
        theme,
        keybindings,
        getActive,
        ctx.sessionManager.getSessionId(),
        sessionWorkflowRunIds(ctx),
        startedSince,
        () => {
          done(undefined);
        },
        initialRunId,
        onAbort,
        getRetained,
        ctx.ui.getToolsExpanded(),
        tui.mode === "regular"
          ? (width) => dashboardPageRows(tui, dashboard, width)
          : undefined,
      );
      if (tui.mode === "fullscreen") {
        // Fullscreen's native editor dock reserves transcript rows. Keep the
        // existing overlay boundary; its graphics compositing remains a Pi
        // owner issue. The empty editor slot avoids duplicate page rendering.
        const overlay = tui.showOverlay(dashboard, {
          anchor: "top-left",
          width: "100%",
          maxHeight: "100%",
        });
        return {
          get focused() {
            return dashboard.focused;
          },
          set focused(value: boolean) {
            dashboard.focused = value;
          },
          render: () => [],
          invalidate: () => dashboard.invalidate(),
          handleInput: (data: string) => dashboard.handleInput(data),
          dispose: () => {
            overlay.hide();
            dashboard.dispose();
          },
        };
      }
      // Native editor replacement can grow the main-screen buffer. Let the
      // renderer clear a shrink when the editor returns, so chat images are
      // restored into the visible viewport, then restore its previous policy.
      const clearOnShrink = tui.getClearOnShrink();
      tui.setClearOnShrink(true);
      const page = new (class extends Container {
        get focused() {
          return dashboard.focused;
        }
        set focused(value: boolean) {
          dashboard.focused = value;
        }
        handleInput(data: string) {
          dashboard.handleInput(data);
        }
        dispose() {
          dashboard.dispose();
          try {
            tui.renderNow();
          } finally {
            if (tui.getClearOnShrink()) tui.setClearOnShrink(clearOnShrink);
          }
        }
      })();
      page.addChild(dashboard);
      return page;
    },
    {
      overlay: false,
    },
  );
}
