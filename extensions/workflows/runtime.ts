/**
 * workflows: model-authored multi-agent orchestration.
 *
 * A `workflow` tool that runs a JavaScript orchestration script written inline
 * by the model. The script executes ordered phases, fanning work out to
 * isolated subagents:
 *
 *   export const meta = { name, description, phases: [{ title, detail? }] }
 *   phase(title)                                  // mark runtime phase progression
 *   log(message)                                  // narrate progress to the user and the report
 *   usage()                                       // cumulative token spend so far (read-only)
 *   await agent(prompt, { agent_type?, label?, phase?, schema?, model?, provider?, effort? })
 *   await pipeline(items, stage1, stage2, ...)    // per-item, no barrier between stages
 *   await parallel([() => agent(...), ...], { concurrency? })  // barrier
 *   args                                          // parsed JSON args passed with the tool call
 *
 * `agent()` always resolves to `{ ok, output, structured?, error? }` — it
 * never throws into the script. Scripts branch on `ok` explicitly.
 *
 * Interactive runs detach by default and deliver a completion turn later.
 * Pass `wait: true` when the current tool call must return the final result.
 * Run artifacts (script, args, statuses, result) are saved
 * under `~/.pi/agent/workflows/<runId>/` for inspection; result and bounded
 * transcripts use separate artifacts.
 *
 * `resume_from_run_id` replays a prior run's cached agent results. Matching is
 * by call CONTENT, not by ordinal: `pipeline()` issues calls in an order that
 * depends on real agent latency, so an ordinal would drift between runs and
 * hand one item's result to another. See `journal.ts`.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  getMarkdownTheme,
  keyHint,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  Markdown,
  Spacer,
  Text,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { createStatusWriter } from "../shared/activity-status.ts";
import { fitNavigationSides } from "../shared/below-editor-navigation.ts";
import {
  type ChildExecutionAdmission,
  sessionChildExecutionAdmission,
} from "../shared/child-execution-admission.ts";
import { sessionAuthority } from "../shared/execution-authority.ts";
import { completionOwnerFor } from "../shared/completion-inbox.ts";
import {
  delegatedUsageWriter,
  drainBranchUsage,
  closeBranchUsage,
} from "../shared/delegated-usage.ts";
import { contextPercent } from "../shared/context-utilization.ts";
import {
  registerEditorLayer,
  removeEditorLayer,
} from "../shared/editor-layers.ts";
import { onSetupApply } from "../shared/setup-apply.ts";
import { loadSetupConfig } from "../shared/setup-config.ts";
import { SPINNER_INTERVAL_MS } from "../shared/spinner.ts";
import {
  isOwnedToolActive,
  OPENPI_TOOL_SURFACE,
  patchOwnedTools,
} from "../shared/tool-surface.ts";
import {
  notifyWebCapabilities,
  projectWorkflowAgentDetail,
  projectWorkflowCapability,
  registerWebCapability,
  type WebCapabilityScope,
} from "../shared/web-observer-registry.ts";
import type { Worktree, WorktreeCleanup } from "../shared/worktree.ts";
import {
  loadAgentTypes,
  resolveAgentModel,
  roleModelForAgentType,
  selectSubagentModel,
} from "../subagents/src/agent-types.ts";
import {
  acceptanceInstruction,
  acceptanceSchema,
  applyAcceptance,
  parseAcceptanceContract,
} from "./acceptance.ts";
import { workflowAgentCompletion } from "./agent-completion.ts";
import {
  buildExpandedWorkflowCompletion,
  buildWorkflowCompletionDisplay,
  isWorkflowCompletionDisplay,
  workflowCompletionAlerts,
  workflowCompletionResultPreview,
  workflowCompletionSummary,
} from "./completion-projection.ts";
import { RunController } from "./controller.ts";
import {
  resolveWorkflowLaunchMode,
  waitForWorkflowCompletion,
} from "./coordinator.ts";
import {
  listPersistedRunIds,
  readPersistedWorkflowDetails,
  recoverStaleWorkflowDetails,
  sessionWorkflowRunIds,
} from "./persisted-runs.ts";
import {
  isCanonicalInspection,
  isNativeToolSource,
  inheritedChildToolAllowlist,
  resolveStandaloneChildProjectTrust,
  waitBounded,
} from "../shared/child-session.ts";

const WORKFLOWS_MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const workflowsModuleRequire =
  typeof require === "function" && typeof __filename === "string"
    ? require
    : createRequire(import.meta.url);
const requireWorkflowsLocal = (relPath: string) =>
  workflowsModuleRequire(path.resolve(WORKFLOWS_MODULE_DIR, relPath));

let cachedWfWorktree: typeof import("../shared/worktree.ts") | undefined;
const getWfWorktree = () =>
  (cachedWfWorktree ??= requireWorkflowsLocal(
    "../shared/worktree.ts",
  ) as typeof import("../shared/worktree.ts"));
const createWorktree: typeof import("../shared/worktree.ts")["createWorktree"] =
  (...args) => getWfWorktree().createWorktree(...args);
const reclaimWorktree: typeof import("../shared/worktree.ts")["reclaimWorktree"] =
  (...args) => getWfWorktree().reclaimWorktree(...args);

let cachedArtifacts: typeof import("./artifacts.ts") | undefined;
const getArtifacts = () =>
  (cachedArtifacts ??= requireWorkflowsLocal(
    "./artifacts.ts",
  ) as typeof import("./artifacts.ts"));
const createWorkflowPersistence: typeof import("./artifacts.ts")["createWorkflowPersistence"] =
  (...args) => getArtifacts().createWorkflowPersistence(...args);
const loadJournal: typeof import("./artifacts.ts")["loadJournal"] = (...args) =>
  getArtifacts().loadJournal(...args);
const persistWorkflowAgentResult: typeof import("./artifacts.ts")["persistWorkflowAgentResult"] =
  (...args) => getArtifacts().persistWorkflowAgentResult(...args);
const persistWorkflowAgentTiming: typeof import("./artifacts.ts")["persistWorkflowAgentTiming"] =
  (...args) => getArtifacts().persistWorkflowAgentTiming(...args);
const persistWorkflowDeliveryState: typeof import("./artifacts.ts")["persistWorkflowDeliveryState"] =
  (...args) => getArtifacts().persistWorkflowDeliveryState(...args);
const persistWorkflowJson: typeof import("./artifacts.ts")["persistWorkflowJson"] =
  (...args) => getArtifacts().persistWorkflowJson(...args);
const persistWorkflowTerminalState: typeof import("./artifacts.ts")["persistWorkflowTerminalState"] =
  (...args) => getArtifacts().persistWorkflowTerminalState(...args);
import { createWorkflowHandoffRegistry } from "./handoff.ts";
import {
  classifyInterruptedInvocation,
  createInvocationIdentity,
  requestInvocation,
  transitionInvocation,
} from "./invocation-ledger.ts";
import {
  agentCallKey,
  createJournalAccumulator,
  createReplayCache,
  type ReplayCache,
} from "./journal.ts";
import {
  extractMeta,
  prepareWorkflowScript,
  type WorkflowMeta,
} from "./meta.ts";
import {
  type AgentRecord,
  agentContext,
  aggregateUsage,
  appendLog,
  compactWorkflowToolDetails,
  countStates,
  createUsageReader,
  emptyUsage,
  formatElapsed,
  formatUsage,
  isWorkflowRunId,
  phaseGroups,
  refreshWorkflowGraph,
  resolveWorkflowRunTarget,
  resultJson,
  sanitizeLine,
  sanitizeWorkflowDisplayLine,
  sanitizeWorkflowDisplayText,
  stateGlyph,
  statusColor,
  statusGlyph,
  statusWord,
  type WorkflowDetails,
} from "./model.ts";
import {
  WorkflowNavigationEditor,
  type WorkflowStripEntry,
  WorkflowStripState,
  WorkflowStripWidget,
  workflowActivityFooter,
  workflowStripEntryKey,
} from "./navigation.ts";
import {
  normalizeWorkflowOperatorKey,
  WorkflowOperatorRegistry,
} from "./operator.ts";
import {
  buildBackgroundWorkflowLaunchResult,
  buildProjectedWorkflowCompletionBatches,
  buildProjectedWorkflowResultMessage,
  buildWorkflowAgentPrompt,
  buildWorkflowResultMessage,
  buildWorkflowStatusSummary,
  WORKFLOW_LIFECYCLE_PROMPT_SNIPPET,
  WORKFLOW_PARAMETER_DESCRIPTIONS,
  WORKFLOW_PROMPT_GUIDELINES,
  WORKFLOW_PROMPT_SNIPPET,
  WORKFLOW_STATUS_PARAMETER_DESCRIPTIONS,
  WORKFLOW_STATUS_TOOL_DESCRIPTION,
  WORKFLOW_STOP_PARAMETER_DESCRIPTIONS,
  WORKFLOW_STOP_TOOL_DESCRIPTION,
  WORKFLOW_TOOL_DESCRIPTION,
} from "./prompt.ts";
import {
  beginProcessReplayWorkspaceLease,
  createReplayIdentity,
  isReplaySafeAgentCall,
} from "./replay-safety.ts";
import {
  createWorkflowResultDelivery,
  type WorkflowCompletionEnvelope,
} from "./result-delivery.ts";
import {
  createWorkflowSettledRunRetention,
  projectWorkflowDetails,
  type WorkflowSettledRunRetentionOptions,
} from "./retention.ts";
import type {
  ThinkingLevel,
  WorkflowAgentSessionFactory,
  WorkflowModel,
} from "./runner.ts";
import { writeFileAtomic } from "./serialization.ts";
import { workflowTranscriptDocument } from "./transcript.ts";
import {
  finalizeWorktreeHandoff,
  prepareWorktreeHandoff,
} from "./worktree-handoff.ts";

const PREVIEW_LENGTH = 200;
const EMIT_INTERVAL_MS = 120;

/** Header of a workflow card: identity and phase on the left, metrics right. */
function runHeader(
  details: WorkflowDetails,
  theme: Parameters<typeof statusGlyph>[1],
  now: number,
) {
  const { done, failed, uncertain } = countStates(details);
  const settled = done + failed;
  const elapsed = formatElapsed(details.startedAt, details.finishedAt, now);
  // A just-launched run has no agents and a 0s clock; the metrics join in
  // once there is something real to report.
  const counts =
    details.agents.length > 0
      ? `${settled}/${details.agents.length} agents${uncertain ? ` · ${uncertain} uncertain` : ""}`
      : undefined;
  const metrics = [counts, counts || elapsed !== "0s" ? elapsed : undefined]
    .filter(Boolean)
    .join(" · ");
  let left =
    `${statusGlyph(details.status, theme, now)} ${theme.fg("toolTitle", theme.bold("workflow "))}` +
    theme.fg(
      "accent",
      sanitizeWorkflowDisplayLine(details.name ?? details.runId),
    );
  if (details.status === "running" && details.currentPhase) {
    left += theme.fg(
      "muted",
      ` · ${sanitizeWorkflowDisplayLine(details.currentPhase)}`,
    );
  }
  // The glyph already carries the run state, so the status word only stays
  // for terminal states.
  let right = theme.fg("dim", metrics);
  if (details.status !== "running") {
    right +=
      theme.fg("dim", `${metrics ? " · " : ""}`) +
      theme.fg(statusColor(details.status), statusWord(details.status));
  }
  if (failed) right += theme.fg("error", ` · ${failed} failed`);
  return { left, right };
}

/**
 * Collapsed workflow card, rebuilt per repaint. Metrics right-align like the
 * below-editor strip, and each agent row carries one number only: context
 * occupancy says a running agent is alive, elapsed says what a settled one
 * cost. A swarm shows the first few agents and summarizes the rest instead
 * of flooding the chat.
 */
function buildCollapsedRows(
  details: WorkflowDetails,
  theme: Parameters<typeof statusGlyph>[1],
  width: number,
  now: number,
  totals: string,
) {
  const header = runHeader(details, theme, now);
  const rows = [fitNavigationSides(header.left, header.right, width)];
  const collapsedAgents = details.agents.slice(0, 8);
  for (const agent of collapsedAgents) {
    const percent = contextPercent({
      tokens: agent.usage.contextTokens,
      contextWindow: agent.contextWindow,
    });
    const stat =
      agent.state === "running"
        ? percent === undefined
          ? undefined
          : `${percent}%`
        : formatElapsed(agent.startedAt, agent.finishedAt, now);
    const left = `  ${stateGlyph(agent.state, theme, now)} ${theme.fg(
      "accent",
      sanitizeWorkflowDisplayLine(agent.label),
    )}`;
    rows.push(
      stat
        ? fitNavigationSides(left, theme.fg("dim", stat), width)
        : truncateToWidth(left, width, "…"),
    );
  }
  const hiddenAgents = details.agents.length - collapsedAgents.length;
  if (hiddenAgents > 0) {
    rows.push(`  ${theme.fg("dim", `… ${hiddenAgents} more`)}`);
  }
  // Only the tail collapsed: the newest lines are the ones that say where
  // the run is now.
  for (const entry of (details.logs ?? []).slice(-3)) {
    rows.push(
      truncateToWidth(
        `  ${theme.fg("muted", "›")} ${theme.fg(
          "dim",
          sanitizeWorkflowDisplayLine(entry.text),
        )}`,
        width,
        "…",
      ),
    );
  }
  if (totals) rows.push(`  ${theme.fg("dim", `Total: ${totals}`)}`);
  if (details.error) {
    rows.push(
      truncateToWidth(
        `  ${theme.fg(
          "error",
          `Error: ${sanitizeWorkflowDisplayLine(details.error)}`,
        )}`,
        width,
        "…",
      ),
    );
  }
  // Expanding only earns its hint when there is more to see.
  if (
    details.agents.length > 0 ||
    (details.logs ?? []).length > 0 ||
    details.description ||
    details.result !== undefined ||
    details.error
  ) {
    rows.push(
      theme.fg("muted", `(${keyHint("app.tools.expand", "to expand")})`),
    );
  }
  return rows;
}

function buildExpandedWorkflow(
  details: WorkflowDetails,
  theme: Parameters<typeof statusGlyph>[1],
  now: number,
  totals: string,
) {
  const header = runHeader(details, theme, now);
  const container = new Container();
  container.addChild(
    new Text(
      header.right ? `${header.left} ${header.right}` : header.left,
      0,
      0,
    ),
  );
  if (details.description) {
    container.addChild(
      new Text(
        theme.fg("dim", sanitizeWorkflowDisplayLine(details.description)),
        0,
        0,
      ),
    );
  }

  for (const group of phaseGroups(details)) {
    container.addChild(new Spacer(1));
    container.addChild(
      new Text(
        theme.fg(
          "muted",
          `─── ${sanitizeWorkflowDisplayLine(group.title)} ───`,
        ),
        0,
        0,
      ),
    );
    for (const agent of group.agents) {
      const usage = formatUsage(agent.usage, agent.model);
      const context = agentContext(agent);
      let line = `${stateGlyph(agent.state, theme, now)} ${theme.fg(
        "accent",
        sanitizeWorkflowDisplayLine(agent.label),
      )} ${theme.fg(
        "dim",
        [context, formatElapsed(agent.startedAt, agent.finishedAt, now)]
          .filter(Boolean)
          .join(" · "),
      )}`;
      if (usage)
        line += ` ${theme.fg("dim", sanitizeWorkflowDisplayLine(usage))}`;
      container.addChild(new Text(line, 0, 0));
      if (agent.error) {
        container.addChild(
          new Text(
            `  ${theme.fg("error", sanitizeWorkflowDisplayLine(agent.error))}`,
            0,
            0,
          ),
        );
      } else if (agent.preview) {
        const preview = sanitizeWorkflowDisplayText(
          agent.preview,
          PREVIEW_LENGTH,
        )
          .split("\n")
          .slice(0, 2)
          .join(" ");
        container.addChild(new Text(`  ${theme.fg("dim", preview)}`, 0, 0));
      }
    }
  }

  if (details.logs && details.logs.length > 0) {
    container.addChild(new Spacer(1));
    container.addChild(new Text(theme.fg("muted", "─── log ───"), 0, 0));
    if (details.logsDropped) {
      container.addChild(
        new Text(
          theme.fg("dim", `(${details.logsDropped} earlier line(s) dropped)`),
          0,
          0,
        ),
      );
    }
    for (const entry of details.logs) {
      container.addChild(
        new Text(
          `${theme.fg("muted", "›")} ${theme.fg(
            "dim",
            sanitizeWorkflowDisplayLine(entry.text),
          )}`,
          0,
          0,
        ),
      );
    }
  }

  if (details.error) {
    container.addChild(new Spacer(1));
    container.addChild(
      new Text(
        theme.fg(
          "error",
          `Error: ${sanitizeWorkflowDisplayLine(details.error)}`,
        ),
        0,
        0,
      ),
    );
  }

  if (details.result !== undefined) {
    container.addChild(new Spacer(1));
    container.addChild(new Text(theme.fg("muted", "─── result ───"), 0, 0));
    container.addChild(
      new Markdown(
        `\`\`\`json\n${resultJson(details.result)}\n\`\`\``,
        0,
        0,
        getMarkdownTheme(),
      ),
    );
  }

  if (totals) {
    container.addChild(new Spacer(1));
    container.addChild(new Text(theme.fg("dim", `Total: ${totals}`), 0, 0));
  }
  return container;
}

interface WorkflowRenderState {
  spinnerTimer?: ReturnType<typeof setInterval>;
}

function syncWorkflowSpinner(
  state: WorkflowRenderState,
  isRunning: () => boolean,
  invalidate: () => void,
) {
  if (!isRunning()) {
    if (state.spinnerTimer) clearInterval(state.spinnerTimer);
    state.spinnerTimer = undefined;
    return;
  }
  if (state.spinnerTimer) return;
  const spinnerTimer = setInterval(() => {
    if (state.spinnerTimer !== spinnerTimer) return;
    if (!isRunning()) {
      clearInterval(spinnerTimer);
      state.spinnerTimer = undefined;
    }
    invalidate();
  }, SPINNER_INTERVAL_MS);
  state.spinnerTimer = spinnerTimer;
  spinnerTimer.unref?.();
}

/**
 * Test-only injection seam for execute-level tests: production never sets it.
 * The underscore-prefixed setter name makes any accidental production use
 * self-evidently wrong.
 */
let testAgentSessionFactory: WorkflowAgentSessionFactory | undefined;

/** Test-only: override how workflow children create their agent sessions. */
export function __setWorkflowTestAgentSessionFactory(
  factory: WorkflowAgentSessionFactory | undefined,
) {
  testAgentSessionFactory = factory;
}

const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

/** What `agent()` resolves to inside the script. */
interface ScriptAgentResult {
  ok: boolean;
  output: string;
  structured?: unknown;
  /** Opaque same-run handle for bounded downstream handoff. */
  ref?: string;
  acceptance?: AgentRecord["acceptance"];
  /** Present only for the deprecated model self-attestation compatibility path. */
  acceptanceWarning?: string;
  error?: string;
}

interface AgentCallOptions {
  working_dir?: unknown;
  agent_type?: unknown;
  label?: unknown;
  phase?: unknown;
  schema?: unknown;
  acceptance?: unknown;
  model?: unknown;
  provider?: unknown;
  effort?: unknown;
  isolation?: unknown;
  /** Reuse one in-memory child Session within this workflow run. */
  operator?: unknown;
  /** Same-run result refs to hydrate as bounded untrusted input data. */
  inputs?: unknown;
}

const WorkflowParams = Type.Object(
  {
    script: Type.String({
      description: WORKFLOW_PARAMETER_DESCRIPTIONS.script,
    }),
    args: Type.Optional(
      Type.String({
        description: WORKFLOW_PARAMETER_DESCRIPTIONS.args,
      }),
    ),
    background: Type.Optional(
      Type.Boolean({
        deprecated: true,
        description: WORKFLOW_PARAMETER_DESCRIPTIONS.background,
      }),
    ),
    wait: Type.Optional(
      Type.Boolean({
        description: WORKFLOW_PARAMETER_DESCRIPTIONS.wait,
      }),
    ),
    resume_from_run_id: Type.Optional(
      Type.String({
        description: WORKFLOW_PARAMETER_DESCRIPTIONS.resumeFromRunId,
      }),
    ),
  },
  { additionalProperties: false },
);

type WorkflowInput = Static<typeof WorkflowParams>;

/** Resolve a persisted run without letting a suffix collision choose one. */
export function resolveRunDir(target: string) {
  const base = path.join(getAgentDir(), "workflows");
  let names: string[] = [];
  try {
    names = fs
      .readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter(isWorkflowRunId);
  } catch {
    // The shared resolver reports the empty candidate set usefully.
  }

  // Shape validation happens before any target-derived path is built. This
  // value is model-supplied, so traversal must never reach a planted journal.
  const resolution = resolveWorkflowRunTarget(target, names);
  return resolution.ok
    ? { ...resolution, runDir: path.join(base, resolution.runId) }
    : resolution;
}

/** Backward-compatible directory lookup for callers that only need a hit. */
export function findRunDir(target: string) {
  const resolution = resolveRunDir(target);
  return resolution.ok ? resolution.runDir : undefined;
}

function errorText(error: unknown): string {
  return sanitizeWorkflowDisplayLine(
    error instanceof Error ? error.message : String(error),
  );
}

function isWorkflowRenderDetails(value: unknown): value is WorkflowDetails {
  if (!value || typeof value !== "object") return false;
  const details = value as Partial<WorkflowDetails>;
  return (
    typeof details.runId === "string" &&
    details.runId.length > 0 &&
    typeof details.background === "boolean" &&
    (details.status === "running" ||
      details.status === "completed" ||
      details.status === "failed" ||
      details.status === "aborted" ||
      details.status === "uncertain") &&
    typeof details.startedAt === "number" &&
    Number.isFinite(details.startedAt) &&
    Array.isArray(details.phases) &&
    Array.isArray(details.agents)
  );
}

function summaryLine(details: WorkflowDetails): string {
  const { done, failed, uncertain } = countStates(details);
  const settled = done + failed;
  // The newest narrator line beats the phase title when there is one: the
  // script wrote it precisely because it says more than the phase does.
  const latest = details.logs?.[details.logs.length - 1]?.text;
  return `workflow ${details.name ?? details.runId}: ${settled}/${details.agents.length} agents${uncertain ? ` · ${uncertain} uncertain` : ""}${
    latest
      ? ` · ${latest}`
      : details.currentPhase
        ? ` · ${details.currentPhase}`
        : ""
  }`;
}

function writeRunFile(runDir: string, name: string, content: string) {
  writeFileAtomic(path.join(runDir, name), content);
}

function appendArtifactPersistenceFailure(
  details: WorkflowDetails,
  error: unknown,
) {
  const persistenceFailure = `Artifact persistence failed: ${errorText(error)}`;
  if (details.status !== "aborted") details.status = "failed";
  details.error = details.error
    ? `${details.error}; ${persistenceFailure}`
    : persistenceFailure;
}
export interface ActiveWorkflowRunLifecycle {
  details: WorkflowDetails;
  controller: Pick<RunController, "abort" | "settle">;
  completion?: Promise<void>;
  forceSettle(error: string): void;
}

interface WorkflowLifecycleTestHooks {
  readonly persistWorkflow?: typeof persistWorkflowJson;
  readonly reclaimWorktree?: typeof reclaimWorktree;
  readonly shutdownTimeoutMs?: number;
  readonly onRunStarted?: (run: ActiveWorkflowRunLifecycle) => void;
}

let workflowLifecycleTestHooks: WorkflowLifecycleTestHooks | undefined;

/** Test-only control for deterministic lifecycle race coverage. */
export function __setWorkflowTestLifecycleHooks(
  hooks: WorkflowLifecycleTestHooks | undefined,
) {
  workflowLifecycleTestHooks = hooks;
}

/** Abort every live child and bound the whole session-shutdown barrier once. */
export async function shutdownActiveWorkflowRuns(
  runs: readonly ActiveWorkflowRunLifecycle[],
  timeoutMs = 8_000,
) {
  for (const run of runs) run.controller.abort("Session is shutting down");
  const completions = runs
    .map((run) => run.completion)
    .filter(
      (completion): completion is Promise<void> => completion !== undefined,
    );
  const completed = await waitBounded(
    Promise.allSettled([
      ...runs.map((run) => run.controller.settle({ abort: true })),
      ...completions,
    ]),
    timeoutMs,
  );
  if (!completed) {
    for (const run of runs) {
      run.forceSettle("Session shutdown deadline exceeded");
    }
  }
  return completed;
}

interface RunSummary {
  runId: string;
  name?: string;
  status: string;
  done: number;
  total: number;
  startedAt: number;
  active: boolean;
}

function listRuns(
  activeRuns: Map<string, WorkflowDetails>,
  sessionId: string,
  referencedRunIds: ReadonlySet<string>,
  startedSince = 0,
): RunSummary[] {
  const summaries: RunSummary[] = [];
  for (const runId of listPersistedRunIds()) {
    const live = activeRuns.get(runId);
    if (live) {
      const { done, failed } = countStates(live);
      summaries.push({
        runId,
        name: live.name,
        status: live.status,
        done: done + failed,
        total: live.agents.length,
        startedAt: live.startedAt,
        active: true,
      });
      continue;
    }
    // Same reader as the dashboard and workflow_status: old-format runs are
    // normalized here too, so every surface reports one status per run.
    const details = readPersistedWorkflowDetails(runId, {
      hydrateArtifacts: false,
    });
    if (!details) continue;
    const touchedAt = Math.max(details.startedAt, details.finishedAt ?? 0);
    if (
      touchedAt < startedSince ||
      (details.sessionId !== sessionId && !referencedRunIds.has(runId))
    ) {
      continue;
    }
    recoverStaleWorkflowDetails(details);
    const { done, failed } = countStates(details);
    summaries.push({
      runId,
      name: details.name,
      status: details.status,
      done: done + failed,
      total: details.agents.length,
      startedAt: details.startedAt,
      active: false,
    });
  }
  return summaries.sort((a, b) => b.startedAt - a.startedAt);
}

function runDetailText(
  run: RunSummary,
  activeRuns: Map<string, WorkflowDetails>,
): string {
  const runDir = path.join(getAgentDir(), "workflows", run.runId);
  const live = activeRuns.get(run.runId);
  if (live) return buildWorkflowResultMessage(live, runDir);
  const details = readPersistedWorkflowDetails(run.runId, {
    hydrateArtifacts: true,
  });
  if (details)
    return buildWorkflowResultMessage(
      recoverStaleWorkflowDetails(details),
      runDir,
    );
  return `Run ${run.runId} — ${run.status}`;
}

export interface WorkflowExtensionOptions {
  /** Test/configuration seam for the settled session-memory projection. */
  readonly settledRetention?: WorkflowSettledRunRetentionOptions;
  /** Test/configuration seam for reading setup preferences. */
  readonly loadConfig?: typeof loadSetupConfig;
}

const WORKFLOW_DELIVERY_DETAILS_MAX_BYTES = 128 * 1024;

export default function workflows(
  pi: ExtensionAPI,
  options: WorkflowExtensionOptions = {},
) {
  const readConfig = options.loadConfig ?? loadSetupConfig;
  /** Live background runs, for /workflows and shutdown cleanup. */
  const activeRuns = new Map<string, ActiveWorkflowRunLifecycle>();
  let unregisterWebCapability: (() => void) | undefined;
  let webCapabilityScope: WebCapabilityScope | undefined;
  let admission: ChildExecutionAdmission | undefined;
  const activeDetails = () =>
    new Map(
      [...activeRuns].map(([runId, run]) => [runId, run.details] as const),
    );
  const syncWorkflowToolFamily = () =>
    patchOwnedTools(
      pi,
      "workflows",
      readConfig().workflows.enabled
        ? { enable: OPENPI_TOOL_SURFACE.workflows.boundary }
        : { disable: OPENPI_TOOL_SURFACE.workflows.boundary },
    );
  if (pi.events) {
    onSetupApply(pi, () => {
      const config = readConfig();
      syncWorkflowToolFamily();
      admission?.configure({
        maxActive: config.childExecutions.maxActive,
      });
    });
  }
  const settledRuns = createWorkflowSettledRunRetention(
    options.settledRetention,
  );
  /** Disk remains canonical; retained projections cover transient read failures. */
  const dashboardDetails = () => activeDetails();
  const dashboardRetainedDetails = () =>
    new Map<string, WorkflowDetails>(settledRuns.entriesArray());
  const stripState = new WorkflowStripState();
  const statusWriter = createStatusWriter("workflows");
  const widgetKey = "workflow-navigation";

  /**
   * Finished counts are an unread notice: opening the dashboard or sending the
   * next explicit request acknowledges them.
   */
  let lastContext: ExtensionContext | undefined;
  let deliveryContext:
    | {
        ctx: ExtensionContext;
        scope: ExtensionContext["sessionManager"];
        owner: ReturnType<typeof completionOwnerFor>;
      }
    | undefined;
  const nativeDeliveryContext = () => {
    const binding = deliveryContext;
    if (!binding) return undefined;
    try {
      const scope = binding.ctx.sessionManager;
      const owner = completionOwnerFor(scope);
      return scope === binding.scope &&
        owner.sessionId === binding.owner.sessionId &&
        owner.epoch === binding.owner.epoch
        ? binding.ctx
        : undefined;
    } catch {
      // A disposed runner cannot lend its context to a late completion.
      return undefined;
    }
  };
  const completionEnvelope = (
    details: WorkflowDetails,
  ): WorkflowCompletionEnvelope => {
    const deliveryId = details.delivery?.id;
    if (!deliveryId) throw new Error("Workflow delivery identity is missing");
    const projection = projectWorkflowDetails(
      details,
      WORKFLOW_DELIVERY_DETAILS_MAX_BYTES,
    );
    if (!projection) {
      throw new Error(
        `Workflow ${details.runId} cannot create a bounded completion projection`,
      );
    }
    return {
      deliveryId,
      runId: details.runId,
      details: projection,
    };
  };
  const resultDelivery = createWorkflowResultDelivery({
    isIdle: () => nativeDeliveryContext()?.isIdle() ?? false,
    owner: () => {
      const ctx = nativeDeliveryContext();
      return ctx ? completionOwnerFor(ctx.sessionManager) : undefined;
    },
    persist: (details) => {
      if (!details.delivery)
        throw new Error("Workflow delivery identity is missing");
      persistWorkflowDeliveryState(
        path.join(getAgentDir(), "workflows", details.runId),
        details.delivery,
      );
    },
    deliver: async (envelopes, wake) => {
      const hydrated = envelopes.map((envelope) => ({
        ...envelope,
        details:
          readPersistedWorkflowDetails(envelope.runId, {
            hydrateArtifacts: true,
          }) ?? envelope.details,
      }));
      const sourceEntries = hydrated.map((envelope) => ({
        deliveryId: envelope.deliveryId,
        details: envelope.details,
        runDir: path.join(getAgentDir(), "workflows", envelope.runId),
      }));
      const batches = buildProjectedWorkflowCompletionBatches(
        sourceEntries,
        nativeDeliveryContext()?.getContextUsage?.(),
      );
      const delivered = new Set<string>();
      let deliveryError: string | undefined;
      for (const batch of batches) {
        try {
          pi.sendMessage(
            {
              customType: "workflow-result",
              content: batch.content,
              display: true,
              details: buildWorkflowCompletionDisplay(batch.entries),
            },
            wake
              ? { deliverAs: "followUp", triggerTurn: true }
              : { deliverAs: "nextTurn" },
          );
          for (const entry of batch.entries) delivered.add(entry.deliveryId);
        } catch (error) {
          // Earlier batches were accepted. Keep their receipts so retrying
          // this failed batch cannot duplicate those sibling completions.
          deliveryError = errorText(error);
          break;
        }
      }
      return envelopes.map((envelope) => ({
        deliveryId: envelope.deliveryId,
        delivered: delivered.has(envelope.deliveryId),
        ...(!delivered.has(envelope.deliveryId) && deliveryError !== undefined
          ? { error: deliveryError }
          : {}),
      }));
    },
  });
  let completedRuns = 0;
  let failedRuns = 0;
  let widgetVisible = false;
  let widgetEntryKey: string | undefined;
  let requestWidgetRender: (() => void) | undefined;
  let navigationLayerRegistered = false;
  let dashboardOpen = false;
  /**
   * Start of the current request. The dashboard reports the work belonging to
   * it, not the whole session's run history.
   */
  let turnStartedAt = 0;
  let agentTypes: ReturnType<typeof loadAgentTypes>["agentTypes"] | undefined;
  let agentTypesKey: string | undefined;
  const resolveWorkflowAgentTypes = (cwd: string, projectTrusted: boolean) => {
    const agentDir = getAgentDir();
    const key = `${agentDir}\0${cwd}\0${projectTrusted ? "1" : "0"}`;
    if (agentTypes && agentTypesKey === key) return agentTypes;
    agentTypes = loadAgentTypes({
      agentDir,
      cwd,
      projectTrusted,
    }).agentTypes;
    agentTypesKey = key;
    return agentTypes;
  };

  const newestEntry = (
    entries: Iterable<readonly [string, WorkflowDetails]>,
  ): WorkflowStripEntry | undefined => {
    let newest: WorkflowStripEntry | undefined;
    for (const [runId, details] of entries) {
      if (!newest || details.startedAt > newest.details.startedAt) {
        newest = { runId, details };
      }
    }
    return newest;
  };

  const stripEntry = () => {
    const running = newestEntry(
      [...activeRuns].map(([runId, run]) => [runId, run.details] as const),
    );
    return running ?? newestEntry(settledRuns.entriesArray());
  };

  const updateWorkflowWidget = () => {
    const ctx = lastContext;
    if (!ctx || ctx.mode !== "tui") return;
    const entry = stripEntry();
    const visible = Boolean(entry);
    const entryKey = workflowStripEntryKey(entry);
    if (visible === widgetVisible) {
      if (visible && entryKey !== widgetEntryKey) {
        widgetEntryKey = entryKey;
        requestWidgetRender?.();
      }
      return;
    }
    if (!visible) {
      stripState.focused = false;
      widgetEntryKey = undefined;
      requestWidgetRender = undefined;
      ctx.ui.setWidget(widgetKey, undefined);
      widgetVisible = false;
      return;
    }
    ctx.ui.setWidget(
      widgetKey,
      (tui, theme) => {
        requestWidgetRender = () => tui.requestRender();
        return new WorkflowStripWidget(tui, theme, stripState, stripEntry);
      },
      { placement: "belowEditor" },
    );
    widgetVisible = true;
    widgetEntryKey = entryKey;
  };

  const updateIndicator = () => {
    if (webCapabilityScope) notifyWebCapabilities(webCapabilityScope);
    const ctx = lastContext;
    if (!ctx) return;
    try {
      const running = activeRuns.size;
      updateWorkflowWidget();
      // The below-editor strip owns TUI identity/navigation; do not repeat
      // ordinary activity in the footer. Keep failures from other runs visible.
      const stripOwnsActivity = ctx.mode === "tui" && widgetVisible;
      statusWriter.write(
        ctx.ui,
        workflowActivityFooter(
          ctx.ui.theme,
          {
            running,
            done: completedRuns,
            failed: failedRuns,
          },
          stripOwnsActivity,
        ),
      );
    } catch {
      // UI may be unavailable.
    }
  };

  const acknowledgeSettledRuns = () => {
    completedRuns = 0;
    failedRuns = 0;
    settledRuns.clear();
  };

  const recordSettledRun = (details: WorkflowDetails) => {
    settledRuns.set(details);
    if (details.status === "completed") completedRuns += 1;
    else failedRuns += 1;
  };

  const stopRun = (runId: string) => {
    const run = activeRuns.get(runId);
    if (!run || run.details.status !== "running") return false;
    run.controller.abort("Stopped by user");
    return true;
  };

  const openDashboard = async (
    ctx: ExtensionContext,
    initialRunId?: string,
    startedSince = turnStartedAt,
  ) => {
    if (dashboardOpen || ctx.mode !== "tui") return;
    dashboardOpen = true;
    stripState.focused = false;
    try {
      const { showWorkflowDashboard } = await import("./dashboard.ts");
      await showWorkflowDashboard(
        ctx,
        dashboardDetails,
        initialRunId,
        startedSince,
        stopRun,
        dashboardRetainedDetails,
      );
      acknowledgeSettledRuns();
    } finally {
      dashboardOpen = false;
      updateIndicator();
    }
  };

  const installWorkflowNavigation = (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") return;
    registerEditorLayer(pi, ctx, {
      id: "workflows",
      order: 300,
      wrap: (base, tui, _theme, keybindings) =>
        new WorkflowNavigationEditor(
          base,
          keybindings,
          stripState,
          () => Boolean(stripEntry()),
          () => {
            const entry = stripEntry();
            if (entry) void openDashboard(ctx, entry.runId);
          },
          () => {
            requestWidgetRender?.();
            tui.requestRender();
          },
        ),
    });
    navigationLayerRegistered = true;
  };

  pi.on("session_start", (_event, ctx) => {
    deliveryContext = {
      ctx,
      scope: ctx.sessionManager,
      owner: completionOwnerFor(ctx.sessionManager),
    };
    admission = sessionChildExecutionAdmission(ctx.sessionManager, {
      maxActive: loadSetupConfig().childExecutions.maxActive,
    });
    unregisterWebCapability?.();
    const scope = ctx.sessionManager;
    webCapabilityScope = scope;
    unregisterWebCapability = registerWebCapability(scope, {
      kind: "workflows",
      snapshot: () =>
        projectWorkflowCapability([
          ...activeDetails().values(),
          ...settledRuns
            .entriesArray()
            .filter(([runId]) => !activeRuns.has(runId))
            .map(([, details]) => details),
        ]),
      detail: (id) => {
        for (const details of [
          ...activeDetails().values(),
          ...settledRuns
            .entriesArray()
            .filter(([runId]) => !activeRuns.has(runId))
            .map(([, retained]) => retained),
        ]) {
          const matches = details.agents.filter(
            (agent) => `${details.runId}:call:${agent.index}` === id,
          );
          if (matches.length !== 1) continue;
          const agent = matches[0]!;
          return projectWorkflowAgentDetail(details.runId, {
            ...agent,
            cwd: agent.effectiveCwd ?? agent.requestedCwd,
            errorText: agent.error,
            transcript: workflowTranscriptDocument(agent.transcript).items,
            transcriptUnavailable:
              agent.transcript.length === 0 &&
              (details.memoryProjection !== undefined ||
                agent.replayed === true ||
                agent.state !== "running"),
          });
        }
        return undefined;
      },
    });
    syncWorkflowToolFamily();
    if (ctx.hasUI) lastContext = ctx;
    agentTypes = undefined;
    agentTypesKey = undefined;
    turnStartedAt = 0;
    completedRuns = 0;
    failedRuns = 0;
    settledRuns.resetSession();
    installWorkflowNavigation(ctx);
    updateIndicator();

    const sessionId = ctx.sessionManager.getSessionId();
    for (const runId of listPersistedRunIds()) {
      const details = readPersistedWorkflowDetails(runId, {
        hydrateArtifacts: true,
        sessionId,
      });
      if (!details || details.sessionId !== sessionId) {
        continue;
      }
      const wasRunning = details.status === "running";
      if (wasRunning) {
        recoverStaleWorkflowDetails(details);
        persistWorkflowJson(
          path.join(getAgentDir(), "workflows", details.runId),
          details,
        );
      }
      // Pre-V2 terminal runs have no delivery receipt. They may already have
      // been shown, so replaying them on upgrade would be a surprising
      // duplicate. Only migrate owner-lost runs, whose uncertainty matters.
      if (details.delivery) {
        resultDelivery.restore(completionEnvelope(details));
      }
    }
    void resultDelivery.flushIfIdle();
  });

  const bundledWorkflowSkillDir = (() => {
    try {
      return fs.realpathSync.native(
        fileURLToPath(new URL("../../skills/workflows", import.meta.url)),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  })();

  pi.on("before_agent_start", (event) => {
    if (!bundledWorkflowSkillDir) return;
    const promptOptions = event.systemPromptOptions;
    if (
      promptOptions.selectedTools.includes("workflow") &&
      isOwnedToolActive(pi, "workflows", "workflow")
    ) {
      return;
    }
    promptOptions.skills = promptOptions.skills.filter((skill) => {
      try {
        return (
          fs.realpathSync.native(skill.baseDir) !== bundledWorkflowSkillDir
        );
      } catch {
        return true;
      }
    });
  });

  pi.on("agent_settled", () => {
    void resultDelivery.parentSettled();
  });

  pi.on("session_tree", (_, ctx) => {
    drainBranchUsage(ctx.sessionManager);
    syncWorkflowToolFamily();
  });

  pi.on("input", (event) => {
    if (event.source === "extension") return;
    turnStartedAt = Date.now();
    acknowledgeSettledRuns();
    updateIndicator();
  });

  pi.on("session_shutdown", async () => {
    const closing = deliveryContext;
    try {
      if (navigationLayerRegistered) {
        removeEditorLayer(pi, "workflows");
        navigationLayerRegistered = false;
      }
      await shutdownActiveWorkflowRuns([...activeRuns.values()]);
      admission?.shutdown();
      admission = undefined;
      // Give deferred completions one final delivery attempt. Failed sends stay
      // durably pending; clearing first would discard an envelope whose initial
      // persistence may have failed.
      await resultDelivery.parentSettled();
    } finally {
      if (closing) closeBranchUsage(closing.scope, "workflow");
      if (deliveryContext === closing) deliveryContext = undefined;
      try {
        lastContext?.ui.setStatus("workflows", undefined);
        lastContext?.ui.setWidget(widgetKey, undefined);
      } catch {
        // UI may already be disposed.
      }
      statusWriter.reset();
      unregisterWebCapability?.();
      unregisterWebCapability = undefined;
      webCapabilityScope = undefined;
      lastContext = undefined;
      widgetVisible = false;
      widgetEntryKey = undefined;
      requestWidgetRender = undefined;
      stripState.focused = false;
    }
  });

  pi.registerCommand("workflows", {
    description:
      "List workflow runs (`/workflows <runId>` for detail, `/workflows <runId> stop` to cancel)",
    handler: async (rawArgs, ctx) => {
      const arg = rawArgs.trim();

      // `/workflows <runId> stop` (or `stop <runId>`) cancels a running
      // workflow. Background runs otherwise only stop at session shutdown.
      const stopMatch = arg.match(/^(?:stop\s+(\S+)|(\S+)\s+stop)$/i);
      if (stopMatch) {
        const target = stopMatch[1] ?? stopMatch[2];
        const running = [...activeRuns].filter(
          ([, run]) => run.details.status === "running",
        );
        const resolution = resolveWorkflowRunTarget(
          target,
          running.map(([runId]) => runId),
        );
        if (!resolution.ok) {
          ctx.ui.notify(resolution.error, "warning");
          return;
        }
        activeRuns.get(resolution.runId)?.controller.abort("Stopped by user");
        ctx.ui.notify(`Stopping workflow ${resolution.runId}…`, "info");
        return;
      }

      // An explicit run id is a deliberate lookup, so it reaches session history.
      const startedSince = arg ? 0 : turnStartedAt;
      if (ctx.mode === "tui") {
        lastContext = ctx;
        await openDashboard(ctx, arg || undefined, startedSince);
        return;
      }
      // Non-TUI fallback: plain text listing.
      const runs = listRuns(
        activeDetails(),
        ctx.sessionManager.getSessionId(),
        sessionWorkflowRunIds(ctx),
        startedSince,
      );
      if (arg) {
        const resolution = resolveWorkflowRunTarget(
          arg,
          runs.map((run) => run.runId),
        );
        if (!resolution.ok) {
          ctx.ui.notify(resolution.error, "warning");
          return;
        }
        const run = runs.find(
          (candidate) => candidate.runId === resolution.runId,
        );
        if (run) ctx.ui.notify(runDetailText(run, activeDetails()), "info");
        return;
      }
      if (runs.length === 0) {
        ctx.ui.notify("No workflow runs for this request.", "info");
        return;
      }
      const labels = runs.map(
        (r) =>
          `${r.active ? "* " : "  "}${r.runId}  ${r.status}  ${r.name ?? ""}  ${r.done}/${r.total}`,
      );
      if (!ctx.hasUI) {
        ctx.ui.notify(labels.join("\n"), "info");
        return;
      }
      const choice = await ctx.ui.select("Workflow runs", labels);
      if (!choice) return;
      const run = runs[labels.indexOf(choice)];
      if (run) ctx.ui.notify(runDetailText(run, activeDetails()), "info");
    },
  });

  pi.registerTool({
    name: "workflow",
    label: "Workflow",
    description: WORKFLOW_TOOL_DESCRIPTION,
    promptSnippet: WORKFLOW_PROMPT_SNIPPET,
    promptGuidelines: WORKFLOW_PROMPT_GUIDELINES,
    parameters: WorkflowParams,

    async execute(toolCallId, params, signal, onUpdate, ctx) {
      // A detached run outlives the call. Never recapture a new generation
      // when a queued child eventually receives a slot.
      const grant =
        pi.events && sessionAuthority(pi.events)?.forCall(toolCallId);
      const current = nativeDeliveryContext();
      if (current && current.sessionManager === ctx.sessionManager) {
        // Refresh only within the epoch established by native session_start.
        // Completion callbacks and old tool closures cannot revive ownership.
        deliveryContext!.ctx = ctx;
      }
      let prepared: ReturnType<typeof prepareWorkflowScript>;
      try {
        prepared = prepareWorkflowScript(params.script);
      } catch (error) {
        throw new Error(`Workflow script failed to parse: ${errorText(error)}`);
      }

      let args: unknown;
      if (params.args !== undefined) {
        try {
          args = JSON.parse(params.args);
        } catch {
          args = params.args;
        }
      }

      const meta = prepared.meta;
      const runId = `wf_${randomBytes(6).toString("hex")}`;
      const runDir = path.join(getAgentDir(), "workflows", runId);
      const canDeliverLater = ctx.hasUI && ctx.mode === "tui";
      const launchMode = resolveWorkflowLaunchMode(
        { wait: params.wait, background: params.background },
        canDeliverLater,
      );
      const background = launchMode === "detached";
      const now = Date.now();

      const details: WorkflowDetails = {
        runId,
        sessionId: ctx.sessionManager.getSessionId(),
        name: meta.name,
        description: meta.description,
        background,
        status: "running",
        startedAt: now,
        phases: [...meta.phases],
        agents: [],
        delivery: {
          id: `workflow:${runId}:terminal`,
          ownerSessionId: completionOwnerFor(ctx.sessionManager).sessionId,
          ownerEpoch: completionOwnerFor(ctx.sessionManager).epoch,
          state: launchMode === "inline" ? "held-for-inline" : "none",
          attempts: 0,
          updatedAt: now,
        },
      };

      const writeUsage = delegatedUsageWriter(
        pi,
        ctx.sessionManager,
        () => nativeDeliveryContext()?.sessionManager,
        "workflow",
      );
      // Resume: replay cached results for calls whose content is unchanged.
      // A missing or unreadable source degrades to a normal full run — resume
      // is an optimization and must not become a new way to fail.
      const journal = createJournalAccumulator();
      let replay: ReplayCache | undefined;
      if (params.resume_from_run_id) {
        const source = resolveRunDir(params.resume_from_run_id);
        const journal = source.ok ? loadJournal(source.runDir) : undefined;
        if (source.ok && journal && journal.entries.length > 0) {
          replay = createReplayCache(journal);
          details.resumedFrom = source.runId;
        } else {
          details.resumeNote = source.ok
            ? `No replayable results found in ${source.runId}; ran everything fresh.`
            : `${source.error}; ran everything fresh.`;
        }
      }

      writeRunFile(runDir, "script.js", params.script);
      if (params.args !== undefined)
        writeRunFile(runDir, "args.json", params.args);
      persistWorkflowJson(runDir, details);
      const persistence = createWorkflowPersistence(runDir, details, {
        journal: () => journal,
        ...(workflowLifecycleTestHooks?.persistWorkflow
          ? { persist: workflowLifecycleTestHooks.persistWorkflow }
          : {}),
      });

      // A caller wait never owns the run. All runs survive an interrupted
      // launch turn and are aborted only by workflow_stop/session shutdown.
      const workflowConfig = loadSetupConfig().workflows;
      const projectTrusted = ctx.isProjectTrusted();
      const runAgentTypes = resolveWorkflowAgentTypes(ctx.cwd, projectTrusted);
      const controller = new RunController(
        undefined,
        workflowConfig.concurrency,
        workflowConfig.maxAgentCalls,
        admission,
      );
      const handoffs = createWorkflowHandoffRegistry();
      const operators = new WorkflowOperatorRegistry();
      const unsettledOperators = new WeakSet<SessionManager>();

      // Each concurrent child gets its own extension runtime. Children use the
      // parent's live trust decision; an isolated child gets its own cwd (its
      // worktree) but keeps that decision, since it is the same project at the
      // same commit.
      const getResources = async (
        structured: boolean,
        cwd: string,
        agentTypePrompt?: string,
        childProjectTrusted = projectTrusted,
      ) =>
        (await import("./runner.ts")).createWorkflowResources(
          cwd,
          structured ? "structured" : "plain",
          childProjectTrusted,
          agentTypePrompt,
        );

      // Throttled progress: tool-block updates when blocking. Background
      // runs are covered by the below-editor indicator and /workflows.
      let emitTimer: ReturnType<typeof setTimeout> | undefined;
      let lastEmit = 0;
      let runSettled = false;
      const flush = (terminal = false) => {
        emitTimer = undefined;
        if (runSettled && !terminal) return;
        lastEmit = Date.now();
        if (background) return;
        onUpdate?.({
          content: [{ type: "text", text: summaryLine(details) }],
          details: compactWorkflowToolDetails(details),
        });
      };
      const emit = (checkpoint = true, graphChanged = true) => {
        if (runSettled) return;
        if (graphChanged) refreshWorkflowGraph(details);
        if (checkpoint) persistence.checkpoint();
        if (emitTimer) return;
        emitTimer = setTimeout(
          flush,
          Math.max(0, EMIT_INTERVAL_MS - (Date.now() - lastEmit)),
        );
      };
      const flushNow = (terminal = false) => {
        if (emitTimer) clearTimeout(emitTimer);
        flush(terminal);
      };

      const persistTerminalRecovery = () => {
        try {
          persistWorkflowTerminalState(runDir, details);
        } catch {
          // The original persistence error remains authoritative; restart
          // reconciliation handles the remaining uncertainty.
        }
      };

      const terminalize = (
        status: WorkflowDetails["status"],
        error?: string,
      ) => {
        if (runSettled) return false;
        runSettled = true;
        if (emitTimer) {
          clearTimeout(emitTimer);
          emitTimer = undefined;
        }
        controller.abort(
          error ??
            (status === "completed"
              ? "Workflow completed"
              : "Workflow was settled"),
        );
        for (const record of details.agents) {
          if (record.state !== "running") continue;
          if (
            record.invocation &&
            record.invocation.executionState !== "settled" &&
            record.invocation.executionState !== "uncertain"
          ) {
            record.invocation = classifyInterruptedInvocation(
              record.invocation,
              Date.now(),
            );
          }
          record.state = "error";
          record.error =
            record.error ?? "Agent did not settle before run cleanup";
          record.finishedAt = Date.now();
        }
        details.status = status;
        details.finishedAt = Date.now();
        if (details.delivery && background) {
          details.delivery = {
            ...details.delivery,
            state: "pending",
            updatedAt: details.finishedAt,
          };
        }
        refreshWorkflowGraph(details);
        if (error) details.error = sanitizeWorkflowDisplayLine(error);
        return true;
      };

      const forceSettle = (error: string) => {
        if (!terminalize("failed", error)) return;
        try {
          persistence.flush();
        } catch (persistenceError) {
          appendArtifactPersistenceFailure(details, persistenceError);
          persistTerminalRecovery();
        }
        flushNow(true);
      };

      const phaseFn = (title: unknown) => {
        if (runSettled) return;
        const text = sanitizeLine(String(title), 160);
        if (!text) return;
        details.currentPhase = text;
        if (!details.phases.some((p) => p.title === text))
          details.phases.push({ title: text });
        emit();
      };

      // The script's narrator. Unlike phase(), this is append-only progress
      // text, so it never mutates the phase list a run is judged against.
      const logFn = (text: string, kind?: "pipeline-drop") => {
        if (runSettled) return;
        appendLog(details, text, Date.now(), kind);
        emit();
      };

      // One reader per run: it carries a high-water mark, because per-agent
      // usage is recomputed from a message list that compaction shrinks.
      const readBaseUsage = createUsageReader(details.agents);
      const readUsage = () => ({
        ...readBaseUsage(),
        limits: controller.capacity(),
      });

      let agentCounter = 0;
      const agentFn = async (
        promptValue: unknown,
        optsValue: unknown = {},
        invocationSignal?: AbortSignal,
      ): Promise<ScriptAgentResult> => {
        const index = ++agentCounter;
        const opts: AgentCallOptions =
          optsValue && typeof optsValue === "object"
            ? (optsValue as AgentCallOptions)
            : {};
        const requestedLabel =
          typeof opts.label === "string" ? sanitizeLine(opts.label, 160) : "";
        const label = requestedLabel || `agent-${index}`;

        if (runSettled || controller.signal.aborted) {
          return {
            ok: false,
            output: "",
            error: "Workflow was aborted before this agent started",
          };
        }
        const startedAt = Date.now();
        const callId = `${details.runId}:call:${index}`;
        const record: AgentRecord = {
          index,
          callId,
          invocation: requestInvocation(
            createInvocationIdentity(details.runId, index),
            startedAt,
          ),
          label,
          phase:
            typeof opts.phase === "string"
              ? sanitizeLine(opts.phase, 160) || undefined
              : details.currentPhase,
          state: "running",
          model: ctx.model?.id,
          contextWindow: ctx.model?.contextWindow,
          startedAt,
          preview: "",
          usage: emptyUsage(),
          transcript: [],
        };
        details.agents.push(record);
        try {
          pi.appendEntry("workflow-child", {
            runId: details.runId,
            sessionId: details.sessionId,
            status: "running",
            startedAt: details.startedAt,
            agents: [{ index, label, state: "running", startedAt }],
          });
        } catch {
          // Canonical execution remains in the run journal if catalog persistence fails.
        }
        refreshWorkflowGraph(details);
        persistence.checkpoint({ immediate: true });
        emit(false);

        const fail = (error: string): ScriptAgentResult => {
          if (record.state === "running" && !runSettled) {
            record.executionOutcome = controller.signal.aborted
              ? "cancelled"
              : "failure";
            const at = Date.now();
            if (
              record.invocation?.admissionState === "pending" &&
              record.invocation.executionState === "pending"
            ) {
              record.invocation = transitionInvocation(record.invocation, {
                status: "rejected",
                at,
              });
            } else if (
              record.invocation?.admissionState === "claimed" &&
              record.invocation.executionState === "running"
            ) {
              record.invocation = transitionInvocation(record.invocation, {
                status: "settled",
                outcome: "error",
                at,
              });
            } else if (
              record.invocation &&
              record.invocation.executionState !== "settled" &&
              record.invocation.executionState !== "uncertain"
            ) {
              record.invocation = classifyInterruptedInvocation(
                record.invocation,
                at,
              );
            }
            record.state = "error";
            record.error = sanitizeWorkflowDisplayLine(error);
            record.finishedAt = at;
            emit();
          }
          return { ok: false, output: "", error };
        };

        const basePrompt =
          typeof promptValue === "string"
            ? promptValue
            : String(promptValue ?? "");
        if (!basePrompt.trim())
          return fail("agent() requires a non-empty prompt string");

        let operatorKey: string | undefined;
        try {
          if (opts.operator !== undefined) {
            operatorKey = normalizeWorkflowOperatorKey(String(opts.operator));
            if (opts.isolation !== undefined) {
              throw new Error(
                "workflow operators cannot use per-call worktree isolation",
              );
            }
            record.operatorKey = operatorKey;
          }
        } catch (error) {
          return fail(`agent "${label}": ${errorText(error)}`);
        }

        let inputRefs: string[] = [];
        let promptWithHandoffs = basePrompt;
        try {
          if (opts.inputs !== undefined) {
            if (
              !Array.isArray(opts.inputs) ||
              !opts.inputs.every((value) => typeof value === "string")
            ) {
              throw new Error(
                "inputs must be an array of workflow result refs",
              );
            }
            inputRefs = [...opts.inputs];
          }
          const entries = handoffs.resolveEntries(inputRefs);
          record.inputCallIds = entries.flatMap((entry) =>
            entry.callId ? [entry.callId] : [],
          );
          promptWithHandoffs = handoffs.appendToPrompt(basePrompt, inputRefs);
        } catch (error) {
          return fail(`agent "${label}": ${errorText(error)}`);
        }

        let acceptanceContract: ReturnType<typeof parseAcceptanceContract>;
        let effectiveSchema: unknown;
        try {
          acceptanceContract = parseAcceptanceContract(opts.acceptance);
          effectiveSchema = acceptanceContract
            ? acceptanceSchema(opts.schema, acceptanceContract)
            : opts.schema;
        } catch (error) {
          return fail(`agent "${label}": ${errorText(error)}`);
        }
        const prompt = buildWorkflowAgentPrompt(
          acceptanceContract
            ? `${promptWithHandoffs}\n\n${acceptanceInstruction(acceptanceContract)}`
            : promptWithHandoffs,
        );
        if (controller.signal.aborted)
          return fail("Workflow was aborted before this agent started");

        const requestedType =
          typeof opts.agent_type === "string"
            ? opts.agent_type.trim()
            : undefined;
        if (opts.agent_type !== undefined && !requestedType) {
          return fail(
            `agent "${label}": agent_type must be a non-empty string`,
          );
        }
        const agentType = requestedType
          ? runAgentTypes.get(requestedType)
          : undefined;
        if (requestedType && !agentType) {
          return fail(
            `agent "${label}": unknown agent_type "${requestedType}" (available: ${[...runAgentTypes.keys()].join(", ")})`,
          );
        }

        const { tools: childTools, toolSources } = inheritedChildToolAllowlist(
          pi.getActiveTools(),
          agentType?.tools,
          {
            availableTools: pi.getAllTools(),
            cwd: ctx.cwd,
          },
        );
        if (
          opts.working_dir !== undefined &&
          (typeof opts.working_dir !== "string" || !opts.working_dir.trim())
        ) {
          return fail(
            `agent "${label}": working_dir must be a non-empty string`,
          );
        }
        const requestedCwd = path.resolve(
          ctx.cwd,
          typeof opts.working_dir === "string" ? opts.working_dir : ".",
        );
        record.requestedCwd = requestedCwd;
        if (opts.isolation === undefined) record.isolation = "shared";
        try {
          if (!fs.statSync(requestedCwd).isDirectory())
            throw new Error("not a directory");
        } catch {
          return fail(
            `agent "${label}": working_dir is not a directory: ${requestedCwd}`,
          );
        }
        const childProjectTrusted = resolveStandaloneChildProjectTrust({
          parentCwd: ctx.cwd,
          childCwd: requestedCwd,
          parentTrusted: projectTrusted,
        });

        const explicitModel =
          typeof opts.model === "string" && opts.model.trim()
            ? opts.model.trim()
            : undefined;
        const explicitProvider =
          typeof opts.provider === "string" && opts.provider.trim()
            ? opts.provider.trim()
            : undefined;
        if (opts.model !== undefined && !explicitModel) {
          return fail(`agent "${label}": model must be a non-empty string`);
        }
        if (opts.provider !== undefined && !explicitProvider) {
          return fail(`agent "${label}": provider must be a non-empty string`);
        }
        if (explicitProvider && !explicitModel) {
          return fail(
            `agent "${label}": \`provider\` requires \`model\` as well`,
          );
        }

        const explicitModelHint =
          explicitModel && explicitProvider
            ? `${explicitProvider}/${explicitModel}`
            : explicitModel;
        const modelHint = selectSubagentModel(
          explicitModelHint,
          agentType,
          roleModelForAgentType(
            agentType,
            loadSetupConfig().subagents.roleModels,
          ),
        );
        const explicitEffort =
          typeof opts.effort === "string" && opts.effort.trim()
            ? opts.effort.trim()
            : undefined;
        if (opts.effort !== undefined && !explicitEffort) {
          return fail(`agent "${label}": effort must be a non-empty string`);
        }
        // Resolve every output-affecting default before replay lookup.
        let model: WorkflowModel | undefined = ctx.model;
        if (modelHint !== undefined) {
          try {
            model = resolveAgentModel(
              ctx.modelRegistry,
              modelHint,
              ctx.model
                ? { provider: ctx.model.provider, id: ctx.model.id }
                : undefined,
            );
          } catch (error) {
            return fail(`agent "${label}": ${errorText(error)}`);
          }
        }
        const effectiveEffort = explicitEffort ?? agentType?.reasoningEffort;
        let thinkingLevel: ThinkingLevel = pi.getThinkingLevel();
        if (effectiveEffort !== undefined) {
          const effort = String(effectiveEffort);
          if (!(THINKING_LEVELS as readonly string[]).includes(effort)) {
            return fail(
              `agent "${label}": invalid effort "${effort}" (use ${THINKING_LEVELS.join("|")})`,
            );
          }
          thinkingLevel = effort as ThinkingLevel;
        }
        record.model = model?.id;
        record.contextWindow = model?.contextWindow;
        const operatorFingerprint = operatorKey
          ? agentCallKey("workflow-operator", {
              execution: {
                cwd: requestedCwd,
                projectTrusted: childProjectTrusted,
                tools: childTools,
                agentType: agentType
                  ? {
                      name: agentType.name,
                      body: agentType.body,
                      tools: childTools,
                    }
                  : undefined,
                model: model ? `${model.provider}/${model.id}` : undefined,
                effort: thinkingLevel,
                structured: effectiveSchema !== undefined,
              },
            })
          : undefined;

        const tools = pi.getAllTools();
        const capability =
          opts.isolation !== undefined
            ? "unknown"
            : childTools.every((name) => isCanonicalInspection(name, tools))
              ? "read-only"
              : childTools.some(
                    (name) =>
                      ["bash", "edit", "write", "powershell"].includes(name) &&
                      isNativeToolSource(name, toolSources.get(name)),
                  )
                ? "writer"
                : "unknown";

        // Replay is deliberately narrower than execution: only a named type
        // whose effective tool allowlist is entirely known read-only can be
        // cached. General-purpose children inherit bash/edit/write, custom
        // tools have unknown effects, and worktrees have state a string result
        // cannot restore.
        // A reused operator's later activation depends on prior in-memory
        // conversation state, which a cached string cannot reconstruct.
        const replaySafe =
          operatorKey === undefined &&
          isReplaySafeAgentCall({
            tools: agentType?.tools === undefined ? undefined : childTools,
            isolation: opts.isolation,
          });
        const replayLease = beginProcessReplayWorkspaceLease(replaySafe);
        let replayResources:
          | Awaited<ReturnType<typeof getResources>>
          | undefined;
        let replayIdentity: ReturnType<typeof createReplayIdentity> | undefined;
        if (replaySafe) {
          try {
            replayResources = await getResources(
              effectiveSchema !== undefined,
              requestedCwd,
              agentType?.body,
              childProjectTrusted,
            );
            replayIdentity = createReplayIdentity(
              requestedCwd,
              replayResources.loader,
              childProjectTrusted,
            );
          } catch {
            // Fingerprinting is an optimization boundary. If resources cannot
            // be resolved, run normally and let the execution path report any
            // real resource error instead of trusting an unverifiable hit.
          }
        }
        const replayKey = (
          identity: NonNullable<ReturnType<typeof createReplayIdentity>>,
        ) =>
          agentCallKey(prompt, {
            ...opts,
            execution: {
              agentType: agentType
                ? {
                    name: agentType.name,
                    body: agentType.body,
                    tools: childTools,
                  }
                : undefined,
              model: model ? `${model.provider}/${model.id}` : undefined,
              effort: thinkingLevel,
              acceptance: acceptanceContract,
              toolSources: [...toolSources],
              replayIdentity: identity,
            },
          });
        const callKey = replayIdentity ? replayKey(replayIdentity) : undefined;
        let replayBoundaryViolated = false;
        const persistAgentResult = (result: {
          output: string;
          structured?: unknown;
        }) => {
          try {
            return {
              ok: true as const,
              artifact: persistWorkflowAgentResult(runDir, index, result),
            };
          } catch (error) {
            return { ok: false as const, error: errorText(error) };
          }
        };
        const persistAgentTiming = (
          entries?: Parameters<typeof persistWorkflowAgentTiming>[2],
        ) => {
          try {
            record.timingArtifact = persistWorkflowAgentTiming(
              runDir,
              record,
              entries,
            );
            record.timingArtifactState = "saved";
          } catch {
            // Diagnostics do not rewrite execution/result outcomes. Failure is
            // explicit, and the small summary still persists in workflow.json.
            record.timingArtifactState = "failed";
          }
        };
        // Check the lease after resource loading and immediately before take().
        // A replay hit bypasses schedule() and does not charge the agent budget.
        const cached =
          callKey && replayLease.canReplay ? replay?.take(callKey) : undefined;
        if (cached) {
          record.executionOutcome = "replayed";
          record.replayOrigin = cached.origin ?? "unknown";
          record.effectiveCwd = replayIdentity?.cwd ?? requestedCwd;
          const finishedAt = Date.now();
          record.finishedAt = finishedAt;
          record.preview = sanitizeWorkflowDisplayText(
            cached.output,
            PREVIEW_LENGTH,
          );
          const judged = applyAcceptance({
            contract: acceptanceContract,
            structured: cached.structured,
            agentOk: true,
          });
          if (judged.ledger) record.acceptance = judged.ledger;
          if (!judged.ok) {
            const error = sanitizeWorkflowDisplayLine(
              judged.error ?? "Agent failed",
            );
            record.invocation = transitionInvocation(record.invocation!, {
              status: "rejected",
              at: finishedAt,
            });
            record.state = "error";
            record.error = error;
            emit();
            replayLease.end();
            return {
              ok: false,
              output: cached.output,
              ...(cached.structured !== undefined
                ? { structured: cached.structured }
                : {}),
              ...(record.acceptance ? { acceptance: record.acceptance } : {}),
              error,
            };
          }
          const persisted = persistAgentResult({
            output: cached.output,
            ...(cached.structured !== undefined
              ? { structured: cached.structured }
              : {}),
          });
          if (!persisted.ok) {
            record.resultPersistence = "failed";
            record.invocation = transitionInvocation(record.invocation!, {
              status: "rejected",
              at: finishedAt,
            });
            record.state = "error";
            record.error = sanitizeWorkflowDisplayLine(persisted.error);
            emit();
            replayLease.end();
            return {
              ok: false,
              output: cached.output,
              ...(cached.structured !== undefined
                ? { structured: cached.structured }
                : {}),
              ...(record.acceptance ? { acceptance: record.acceptance } : {}),
              error: persisted.error,
            };
          }
          record.resultPersistence = "saved";
          record.resultHasText = cached.output.length > 0;
          record.resultHasStructured = cached.structured !== undefined;
          record.invocation = transitionInvocation(record.invocation!, {
            status: "replayed",
            at: finishedAt,
          });
          record.state = "done";
          record.replayed = true;
          persistAgentTiming();
          record.resultArtifact = persisted.artifact;
          const ref = handoffs.register({
            callId,
            settled: true,
            ok: true,
            output: cached.output,
            resultArtifact: record.resultArtifact,
            ...(cached.structured !== undefined
              ? { structured: cached.structured }
              : {}),
          });
          if (ref) record.resultRef = ref;
          emit();
          // Re-journal so a chain of resumes keeps working: run C resuming from
          // B still finds what B replayed from A.
          journal.append(cached);
          replayLease.end();
          return {
            ok: true,
            output: cached.output,
            ...(cached.structured !== undefined
              ? { structured: cached.structured }
              : {}),
            ...(ref ? { ref } : {}),
            ...(record.acceptance ? { acceptance: record.acceptance } : {}),
            ...(judged.acceptanceWarning
              ? { acceptanceWarning: judged.acceptanceWarning }
              : {}),
          };
        }

        let retainReplayLease = false;
        return controller
          .schedule(async (runSignal, retainAdmissionLease, classify) => {
            if (capability !== "read-only") grant?.authorize();
            classify(capability);
            const claimedAt = Date.now();
            record.invocation = transitionInvocation(record.invocation!, {
              status: "claimed",
              at: claimedAt,
            });
            refreshWorkflowGraph(details);
            persistence.checkpoint({ immediate: true });
            record.invocation = transitionInvocation(record.invocation, {
              status: "running",
              at: Date.now(),
            });
            record.model = model?.id;
            record.contextWindow = model?.contextWindow;
            emit();

            /**
             * Isolation is requested, not best-effort: the caller asks for a
             * worktree exactly because concurrent stages would otherwise
             * collide in one checkout, so silently sharing `ctx.cwd` would
             * hand back the hazard they were avoiding. Fail this one agent
             * with git's reason; siblings are unaffected.
             */
            let worktree: Worktree | undefined;
            if (opts.isolation !== undefined) {
              if (opts.isolation !== "worktree") {
                return fail(
                  `agent "${label}": invalid isolation "${String(opts.isolation)}" (the only value is "worktree")`,
                );
              }
              const created = await createWorktree({
                cwd: requestedCwd,
                label,
                id: `${details.runId}-${record.index}`,
              });
              if (!created.ok) {
                return fail(
                  `agent "${label}": isolation "worktree" requested but could not be created (${created.reason})`,
                );
              }
              worktree = created.worktree;
              if (!runSettled) record.worktreeBranch = worktree.branch;
            }
            const agentCwd = worktree?.path ?? requestedCwd;
            record.effectiveCwd = replayIdentity?.cwd ?? agentCwd;
            record.isolation = worktree ? "worktree" : "shared";
            let quiescenceError: string | undefined;

            // Inside the try, not before it: building resources can throw
            // (bad settings, an unreadable skills dir), and a throw out here
            // would skip the finally and leak the worktree permanently —
            // nothing sweeps `.git/pi-worktrees/` afterwards.
            try {
              if (runSignal.aborted || runSettled) {
                throw runSignal.reason instanceof Error
                  ? runSignal.reason
                  : new Error("Workflow was aborted");
              }

              let rejectResourceLoad: (() => void) | undefined;
              const resourceAbort = new Promise<never>((_resolve, reject) => {
                rejectResourceLoad = () =>
                  reject(
                    runSignal.reason instanceof Error
                      ? runSignal.reason
                      : new Error("Workflow was aborted"),
                  );
                runSignal.addEventListener("abort", rejectResourceLoad, {
                  once: true,
                });
                if (runSignal.aborted) queueMicrotask(rejectResourceLoad);
              });
              const resources = await Promise.race([
                replayResources ??
                  getResources(
                    effectiveSchema !== undefined,
                    agentCwd,
                    agentType?.body,
                    childProjectTrusted,
                  ),
                resourceAbort,
              ]).finally(() => {
                if (rejectResourceLoad) {
                  runSignal.removeEventListener("abort", rejectResourceLoad);
                }
              });
              if (runSettled) {
                throw new Error("Workflow was settled before agent creation");
              }
              const runChild = async (sessionManager?: SessionManager) => {
                if (sessionManager && unsettledOperators.has(sessionManager))
                  throw new Error(
                    "Previous workflow operator execution remains unsettled",
                  );
                quiescenceError = "child execution did not report settlement";
                const { runAgent } = await import("./runner.ts");
                if (capability !== "read-only") grant?.authorize();
                const outcome = await runAgent({
                  authority: grant,
                  writeUsage,
                  prompt,
                  schema: effectiveSchema,
                  model,
                  thinkingLevel,
                  // Replay-safe calls use the same canonical cwd as the
                  // identity and filesystem boundary, so a symlink spelling of
                  // the checkout cannot retarget relative tool paths.
                  cwd: replayIdentity?.cwd ?? agentCwd,
                  loader: resources.loader,
                  settingsManager: resources.settingsManager,
                  ...(sessionManager ? { sessionManager } : {}),
                  modelRegistry: ctx.modelRegistry,
                  tools: childTools,
                  toolSources,
                  inheritedTools: agentType?.tools === undefined,
                  shutdownTimeoutMs:
                    workflowLifecycleTestHooks?.shutdownTimeoutMs,
                  ...(testAgentSessionFactory
                    ? { sessionFactory: testAgentSessionFactory }
                    : {}),
                  ...(replayIdentity
                    ? {
                        replayFilesystemBoundary: {
                          repositoryRoot: replayIdentity.repositoryRoot,
                          cwd: replayIdentity.cwd,
                          onViolation: () => {
                            replayBoundaryViolated = true;
                          },
                        },
                      }
                    : {}),
                  signal: runSignal,
                  onProgress: (progress) => {
                    if (runSettled || record.state !== "running") return;
                    record.preview = sanitizeWorkflowDisplayText(
                      progress.preview,
                      PREVIEW_LENGTH,
                    );
                    record.usage = progress.usage;
                    record.model = progress.model ?? record.model;
                    record.contextWindow =
                      progress.contextWindow ?? record.contextWindow;
                    record.transcript = progress.transcript;
                    // Preview/usage/transcript updates do not change graph
                    // identity, edges or execution state. Lifecycle emissions
                    // and durable checkpoints still refresh the projection.
                    emit(true, false);
                  },
                });
                quiescenceError = outcome.quiescenceError;
                if (outcome.retainAdmissionLease) {
                  retainAdmissionLease(outcome.lateSessionQuiescence);
                  retainReplayLease = true;
                  if (sessionManager) unsettledOperators.add(sessionManager);
                  void outcome.lateSessionQuiescence?.then(
                    (settled) => {
                      if (settled) {
                        if (sessionManager)
                          unsettledOperators.delete(sessionManager);
                        replayLease.end();
                      }
                    },
                    () => {},
                  );
                }
                return outcome;
              };
              const outcome = operatorKey
                ? await operators.activate(
                    {
                      key: operatorKey,
                      fingerprint: operatorFingerprint!,
                      cwd: agentCwd,
                      signal: runSignal,
                    },
                    runChild,
                  )
                : await runChild();

              if (runSettled || record.state !== "running") {
                return {
                  ok: false,
                  output: "",
                  error: "Agent completed after workflow settlement",
                };
              }
              record.executionOutcome = outcome.retainAdmissionLease
                ? "uncertain"
                : outcome.aborted
                  ? "cancelled"
                  : outcome.ok
                    ? "success"
                    : "failure";
              record.usage = outcome.usage;
              record.model = outcome.model ?? record.model;
              record.contextWindow =
                outcome.contextWindow ?? record.contextWindow;
              record.transcript = outcome.transcript;
              record.timing = outcome.timing?.summary;
              record.preview = sanitizeWorkflowDisplayText(
                outcome.output || record.preview,
                PREVIEW_LENGTH,
              );
              const finishedAt = Date.now();
              record.finishedAt = finishedAt;
              const judged = applyAcceptance({
                contract: acceptanceContract,
                structured: outcome.structured,
                agentOk: outcome.ok,
                ...(outcome.error ? { agentError: outcome.error } : {}),
              });
              const acceptance = judged.ledger;
              if (acceptance) record.acceptance = acceptance;
              let artifactError: string | undefined;
              if (judged.ok) {
                const persisted = persistAgentResult({
                  output: outcome.output,
                  ...(outcome.structured !== undefined
                    ? { structured: outcome.structured }
                    : {}),
                });
                if (persisted.ok) {
                  record.resultArtifact = persisted.artifact;
                  record.resultPersistence = "saved";
                  record.resultHasText = outcome.output.length > 0;
                  record.resultHasStructured = outcome.structured !== undefined;
                } else {
                  record.resultPersistence = "failed";
                  artifactError = persisted.error;
                }
              }
              const outcomeOk =
                !outcome.retainAdmissionLease &&
                judged.ok &&
                artifactError === undefined;
              record.invocation = transitionInvocation(record.invocation!, {
                status: "settled",
                outcome: outcomeOk ? "success" : "error",
                at: finishedAt,
              });
              persistAgentTiming(outcome.timing?.entries);
              record.state = outcomeOk ? "done" : "error";
              if (outcomeOk) delete record.error;
              else {
                const failureError = artifactError ?? judged.error;
                record.error = failureError
                  ? sanitizeWorkflowDisplayLine(failureError)
                  : undefined;
              }
              const ref = handoffs.register({
                callId,
                settled: true,
                ok: outcomeOk,
                output: outcome.output,
                ...(record.resultArtifact
                  ? { resultArtifact: record.resultArtifact }
                  : {}),
                ...(outcome.structured !== undefined
                  ? { structured: outcome.structured }
                  : {}),
              });
              if (ref) record.resultRef = ref;
              emit();

              // Only provably read-only successes with a complete, stable
              // identity are journaled. Recheck after execution so a concurrent
              // writer cannot leave a result keyed to the state from before it
              // ran. Re-running a failure is usually why someone resumes;
              // writable, unrestricted, unknown-tool, isolated, changed, and
              // unfingerprintable calls always run for real.
              const completedIdentity = callKey
                ? createReplayIdentity(
                    requestedCwd,
                    resources.loader,
                    childProjectTrusted,
                  )
                : undefined;
              const completedKey = completedIdentity
                ? replayKey(completedIdentity)
                : undefined;
              if (
                !runSettled &&
                outcomeOk &&
                completedKey !== undefined &&
                completedKey === callKey &&
                !replayBoundaryViolated &&
                replayLease.canJournal()
              ) {
                journal.append({
                  key: completedKey,
                  output: outcome.output,
                  origin: {
                    executionId: callId,
                    evidenceRef: `${details.runId}/${record.resultArtifact}`,
                  },
                  ...(outcome.structured !== undefined
                    ? { structured: outcome.structured }
                    : {}),
                });
              }

              return {
                ok: outcomeOk,
                output: outcome.output,
                ...(outcome.structured !== undefined
                  ? { structured: outcome.structured }
                  : {}),
                ...(ref ? { ref } : {}),
                ...(acceptance ? { acceptance } : {}),
                ...(judged.acceptanceWarning
                  ? { acceptanceWarning: judged.acceptanceWarning }
                  : {}),
                ...(record.error !== undefined ? { error: record.error } : {}),
              };
            } finally {
              // Reclaim as this agent settles, not at run end: a pipeline can
              // hold many worktrees open at once. Cleanup must never turn a
              // finished agent into a failed one, so failures only downgrade
              // what we report about the worktree.
              if (worktree) {
                const prepared = quiescenceError
                  ? undefined
                  : prepareWorktreeHandoff({
                      runDir,
                      runId: details.runId,
                      agentIndex: record.index,
                      agentLabel: record.label,
                      repoCwd: requestedCwd,
                      worktree,
                    });
                let cleanup: WorktreeCleanup;
                if (!prepared?.ok) {
                  cleanup = {
                    removed: false,
                    branchDeleted: false,
                    reason: prepared
                      ? `handoff capture failed; preserved checkout: ${prepared.reason}`
                      : `Child quiescence unconfirmed; preserved checkout: ${quiescenceError}`,
                    branch: worktree.branch,
                    ...(worktree.baseSha ? { baseSha: worktree.baseSha } : {}),
                    detached: false,
                  };
                } else {
                  const reclaimer =
                    workflowLifecycleTestHooks?.reclaimWorktree ??
                    reclaimWorktree;
                  cleanup = await reclaimer(requestedCwd, worktree).catch(
                    (error): WorktreeCleanup => ({
                      removed: false,
                      branchDeleted: false,
                      reason: `worktree cleanup failed: ${errorText(error)}`,
                      branch: worktree.branch,
                      ...(worktree.baseSha
                        ? { baseSha: worktree.baseSha }
                        : {}),
                      detached: false,
                    }),
                  );
                  try {
                    finalizeWorktreeHandoff(prepared, cleanup);
                    record.worktreeHandoffArtifact = prepared.artifact;
                  } catch (error) {
                    cleanup = {
                      ...cleanup,
                      reason: `handoff finalization failed: ${errorText(error)}${cleanup.reason ? `; ${cleanup.reason}` : ""}`,
                    };
                  }
                }
                record.worktreeCleanup = cleanup;
                if (cleanup.branchDeleted) delete record.worktreeBranch;
                else record.worktreeBranch = cleanup.branch;
                if (!cleanup.removed) record.worktreePath = worktree.path;
                // Forced settlement fixes the execution verdict, but cleanup
                // provenance discovered afterward still belongs in the run.
                // No later final flush remains, so failures must be observable.
                if (runSettled) {
                  try {
                    persistence.flush();
                  } catch (error) {
                    appendArtifactPersistenceFailure(details, error);
                    persistTerminalRecovery();
                  }
                } else emit();
              }
            }
          }, invocationSignal)
          .catch((error) => fail(errorText(error)))
          .finally(() => {
            if (!retainReplayLease) replayLease.end();
          });
      };

      const runScript = async () => {
        let status: WorkflowDetails["status"] = "completed";
        try {
          const { runWorkflowSandbox } = await import("./sandbox.ts");
          const result = await runWorkflowSandbox({
            source: prepared.source,
            args,
            cwd: ctx.cwd,
            signal: controller.signal,
            onAgent: agentFn,
            onPhase: phaseFn,
            onLog: logFn,
            usageSnapshot: readUsage,
            maxConcurrency: workflowConfig.concurrency,
            maxAgentCalls: workflowConfig.maxAgentCalls,
            // Replays send an IPC message but spend no controller budget, so
            // the sandbox's backstop has to know how many to expect.
            extraAgentRequests: replay?.available ?? 0,
          });
          if (!runSettled) details.result = result;
        } catch (error) {
          if (!runSettled) {
            details.error = errorText(error);
            status = controller.signal.aborted ? "aborted" : "failed";
            controller.abort("Workflow script failed");
          }
        }

        const settled = await controller.settle({
          abort: status !== "completed",
        });
        const operatorsSettled = await waitBounded(operators.close(), 1_000);
        if (runSettled) return;
        if (!settled || !operatorsSettled) {
          status = "failed";
          const cleanupError = !settled
            ? "agent shutdown deadline exceeded"
            : "workflow operator cleanup deadline exceeded";
          details.error = details.error
            ? `${details.error}; ${cleanupError}`
            : cleanupError[0]!.toUpperCase() + cleanupError.slice(1);
        }
        if (runSettled) return;
        terminalize(status, details.error);
        try {
          persistence.flush();
        } catch (error) {
          appendArtifactPersistenceFailure(details, error);
          persistTerminalRecovery();
          throw new Error(details.error);
        } finally {
          flushNow(true);
        }
      };

      // Registered for /workflows visibility and session_shutdown abort;
      // blocking runs are watchable live from the dashboard too.
      const activeRun: ActiveWorkflowRunLifecycle = {
        details,
        controller,
        forceSettle,
      };
      activeRuns.set(runId, activeRun);
      const completion = runScript();
      activeRun.completion = completion;
      workflowLifecycleTestHooks?.onRunStarted?.(activeRun);
      if (ctx.hasUI) lastContext = ctx;
      updateIndicator();

      const recordTerminalRun = () => {
        activeRuns.delete(runId);
        recordSettledRun(details);
        updateIndicator();
      };

      const settleForLaterDelivery = async (inlineReleased: boolean) => {
        try {
          await completion;
        } catch (error) {
          if (details.status === "running") details.status = "failed";
          details.finishedAt ??= Date.now();
          details.error = details.error ?? errorText(error);
        } finally {
          recordTerminalRun();
          const envelope = completionEnvelope(details);
          if (inlineReleased) resultDelivery.releaseInline(envelope);
          else resultDelivery.defer(envelope);
        }
      };

      if (background) {
        void settleForLaterDelivery(false);
        return {
          content: [
            {
              type: "text",
              text: buildBackgroundWorkflowLaunchResult({
                runId,
                name: details.name,
                runDir,
              }),
            },
          ],
          details: compactWorkflowToolDetails(details),
        };
      }

      const waitOutcome = await waitForWorkflowCompletion(completion, signal);
      if (waitOutcome === "aborted") {
        void settleForLaterDelivery(true);
        throw new Error(
          `Workflow wait interrupted; run ${runId} continues in the background.`,
        );
      }
      recordTerminalRun();
      resultDelivery.consumeInline(details);
      if (details.status !== "completed") {
        // Pi marks tool failures only when execute throws; returning isError is
        // ignored by the extension API.
        throw new Error(buildWorkflowResultMessage(details, runDir));
      }
      return {
        content: [
          {
            type: "text",
            text: buildProjectedWorkflowResultMessage(
              details,
              runDir,
              ctx.getContextUsage?.(),
            ),
          },
        ],
        details: compactWorkflowToolDetails(details),
      };
    },

    renderCall(args: Partial<WorkflowInput>, theme) {
      const meta =
        typeof args.script === "string"
          ? extractMeta(args.script)
          : { phases: [] };
      let text =
        theme.fg("toolTitle", theme.bold("workflow ")) +
        theme.fg("accent", (meta as WorkflowMeta).name ?? "(script)");
      if (args.background !== undefined) {
        text += theme.fg("dim", ` (deprecated: use wait: ${!args.background})`);
      } else if (args.wait === true) {
        text += theme.fg("dim", " (wait)");
      }
      const description = (meta as WorkflowMeta).description;
      if (description) text += `\n  ${theme.fg("dim", description)}`;
      for (const phase of meta.phases.slice(0, 8)) {
        text += `\n  ${theme.fg("dim", "○")} ${theme.fg("accent", phase.title)}${
          phase.detail ? theme.fg("dim", ` — ${phase.detail}`) : ""
        }`;
      }
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      const details = result.details;
      if (!isWorkflowRenderDetails(details)) {
        const first = result.content[0];
        return new Text(
          first?.type === "text" ? first.text : "(no output)",
          0,
          0,
        );
      }
      // A settled Pi tool result is committed transcript history. Keep its
      // launch snapshot stable; live run state belongs to the strip/dashboard.
      const settledAt = Date.now();
      const currentDetails = () =>
        isPartial
          ? (activeRuns.get(details.runId)?.details ??
            settledRuns.get(details.runId) ??
            details)
          : details;
      syncWorkflowSpinner(
        context.state as WorkflowRenderState,
        () => isPartial && currentDetails().status === "running",
        context.invalidate,
      );

      return {
        render(width: number) {
          const current = currentDetails();
          const totals = formatUsage(aggregateUsage(current.agents));
          const now = isPartial ? Date.now() : settledAt;
          if (!expanded) {
            return buildCollapsedRows(current, theme, width, now, totals);
          }
          return buildExpandedWorkflow(current, theme, now, totals).render(
            width,
          );
        },
        invalidate() {},
      };
    },
  });

  /** Resolve one run from live, settled, or persisted state. */
  const resolveRunDetails = (target: string) => {
    const resolution = resolveWorkflowRunTarget(target, [
      ...activeRuns.keys(),
      ...settledRuns.keys(),
      ...listPersistedRunIds(),
    ]);
    if (!resolution.ok) return resolution;

    const active = activeRuns.get(resolution.runId);
    if (active) return { ok: true, details: active.details } as const;
    const details = readPersistedWorkflowDetails(resolution.runId, {
      hydrateArtifacts: true,
    });
    if (details) {
      // A run absent from activeRuns cannot still be running this session; a
      // persisted "running" is a run that was hard-killed or missed the
      // shutdown settle deadline.
      return {
        ok: true,
        details: recoverStaleWorkflowDetails(details),
      } as const;
    }
    // Keep the bounded projection as a diagnostic fallback when an artifact is
    // temporarily unreadable. An explicit id still resolves to a known run.
    const settled = settledRuns.get(resolution.runId);
    if (settled) return { ok: true, details: settled } as const;
    return {
      ok: false,
      error: `Workflow run ${resolution.runId} could not be read.`,
    } as const;
  };

  pi.registerTool({
    name: "workflow_stop",
    label: "Stop Workflow",
    description: WORKFLOW_STOP_TOOL_DESCRIPTION,
    promptSnippet: WORKFLOW_LIFECYCLE_PROMPT_SNIPPET,
    parameters: Type.Object({
      runId: Type.String({
        description: WORKFLOW_STOP_PARAMETER_DESCRIPTIONS.runId,
      }),
    }),
    execute(_toolCallId, params) {
      const resolution = resolveRunDetails(params.runId);
      if (!resolution.ok) throw new Error(resolution.error);
      const details = resolution.details;
      if (details.status !== "running") {
        return Promise.resolve({
          content: [
            {
              type: "text",
              text: `Workflow ${details.runId} is already ${details.status}.`,
            },
          ],
          details: { runId: details.runId, status: details.status },
        });
      }
      stopRun(details.runId);
      return Promise.resolve({
        content: [
          {
            type: "text",
            text: `Stopping workflow ${details.runId}.`,
          },
        ],
        details: { runId: details.runId, status: "aborting" },
      });
    },
  });

  pi.registerTool({
    name: "workflow_status",
    label: "Workflow Status",
    description: WORKFLOW_STATUS_TOOL_DESCRIPTION,
    parameters: Type.Object({
      runId: Type.Optional(
        Type.String({
          description: WORKFLOW_STATUS_PARAMETER_DESCRIPTIONS.runId,
        }),
      ),
    }),
    execute(_toolCallId, params) {
      // Details are a uniform run-summary array (one entry for a single-id peek)
      // so the tool has a single result shape; the text carries the detail.
      const summarize = (d: WorkflowDetails) => {
        const { done, failed, uncertain } = countStates(d);
        return {
          runId: d.runId,
          name: d.name,
          status: d.status,
          done,
          failed,
          uncertain,
          total: d.agents.length,
        };
      };
      if (params.runId) {
        const resolution = resolveRunDetails(params.runId);
        if (!resolution.ok) throw new Error(resolution.error);
        const details = resolution.details;
        const runDir = path.join(getAgentDir(), "workflows", details.runId);
        const retention = settledRuns.stats;
        return Promise.resolve({
          content: [
            { type: "text", text: buildWorkflowStatusSummary(details, runDir) },
          ],
          details: {
            runs: [summarize(details)],
            completions: details.agents
              .slice(0, 16)
              .map((agent) => workflowAgentCompletion(details.runId, agent)),
            completionsOmitted: Math.max(0, details.agents.length - 16),
            retention,
            settledRunsEvicted: retention.settledRunsEvicted,
          },
        });
      }
      const runs = [
        ...[...activeRuns.values()].map((run) => run.details),
        ...settledRuns.values(),
      ];
      const retention = settledRuns.stats;
      if (runs.length === 0) {
        return Promise.resolve({
          content: [
            {
              type: "text",
              text:
                retention.evictedRuns > 0
                  ? `No active or retained workflows. ${retention.evictedRuns} settled run(s) omitted from memory in the current session; canonical artifacts remain available on disk.`
                  : "No active or recently finished workflows.",
            },
          ],
          details: {
            runs: [],
            retention,
            settledRunsEvicted: retention.settledRunsEvicted,
          },
        });
      }
      const lines = runs.map((d) => {
        const { done, failed, uncertain } = countStates(d);
        return `${d.runId}${d.name ? ` "${d.name}"` : ""} — ${statusWord(d.status)} · ${done + failed}/${d.agents.length} agents${failed ? `, ${failed} failed` : ""}${uncertain ? `, ${uncertain} uncertain` : ""}`;
      });
      if (retention.evictedRuns > 0) {
        lines.push(
          `Retention (current session): ${retention.retainedRuns} settled projection(s) retained; ${retention.evictedRuns} evicted/omitted (${retention.evictedBytes} UTF-8 bytes). Canonical artifacts remain available on disk.`,
        );
      }
      return Promise.resolve({
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          runs: runs.map(summarize),
          retention,
          settledRunsEvicted: retention.settledRunsEvicted,
        },
      });
    },
  });

  pi.registerMessageRenderer(
    "workflow-result",
    (message, { expanded }, theme) => {
      const body =
        typeof message.content === "string"
          ? message.content
          : (message.content
              ?.map((part) => (part.type === "text" ? part.text : ""))
              .join("") ?? "");
      const safeBody = sanitizeWorkflowDisplayText(body);
      const display = isWorkflowCompletionDisplay(message.details)
        ? message.details
        : undefined;
      const legacyDetails = isWorkflowRenderDetails(message.details)
        ? message.details
        : undefined;
      if (!display && !legacyDetails) {
        return new Text(safeBody, 0, 0);
      }
      if (legacyDetails) {
        const headerParts = runHeader(legacyDetails, theme, Date.now());
        const header = headerParts.right
          ? `${headerParts.left} ${headerParts.right}`
          : headerParts.left;
        if (expanded) return new Text(`${header}\n\n${safeBody}`, 0, 0);
        const preview = safeBody.split("\n").slice(0, 8).join("\n");
        return new Text(
          `${header}\n${preview}\n${theme.fg("muted", `(${keyHint("app.tools.expand", "to expand")})`)}`,
          0,
          0,
        );
      }
      if (!display) return new Text(safeBody, 0, 0);
      if (expanded) {
        return new Text(buildExpandedWorkflowCompletion(display), 0, 0);
      }
      return {
        render(width: number) {
          const rows: string[] = [];
          for (const entry of display.entries) {
            rows.push(
              truncateToWidth(
                `${statusGlyph(entry.status, theme, Date.now())} ${workflowCompletionSummary(entry)}`,
                width,
                "…",
              ),
            );
            for (const alert of workflowCompletionAlerts(entry)) {
              rows.push(
                truncateToWidth(
                  `  ${theme.fg(alert.severity === "info" ? "muted" : alert.severity, `[${alert.severity}] ${alert.text}`)}`,
                  width,
                  "…",
                ),
              );
            }
            const result = workflowCompletionResultPreview(entry);
            if (result) {
              rows.push(
                truncateToWidth(
                  `  ${theme.fg("accent", "Result:")} ${result}`,
                  width,
                  "…",
                ),
              );
            }
          }
          rows.push(
            truncateToWidth(
              theme.fg(
                "muted",
                `(${keyHint("app.tools.expand", "to expand")})`,
              ),
              width,
              "…",
            ),
          );
          return rows;
        },
        invalidate() {},
      };
    },
  );
}
