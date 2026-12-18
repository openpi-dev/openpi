/**
 * Subagents — spawn background subagents as in-process pi sessions, behind a
 * single Effect service interface.
 *
 * Tools (for the parent LLM):
 * - subagent_spawn: fire-and-forget spawn (prompt, name, optional harness,
 *   working_dir, model, reasoning_effort, and agent_type when this environment
 *   defines any). Model-spawned subagents and user /btw asides run in separate
 *   pools (MAX_RUNNING and MAX_RUNNING_BTW).
 * - subagent_wait: block until the listed subagents settle, return results.
 * - subagent_cancel: stop one or more running subagents.
 * - subagent_check: peek at a subagent's status and recent activity, or
 *   list all subagents when called without an id.
 *
 * Unawaited subagents queue their result as a follow-up message when they
 * settle. `/subagents` opens a picker + full interactive takeover view.
 *
 * Agent types (`src/agent-types.ts`) are optional named presets that fix a
 * child's system prompt, model, and tool allowlist; see
 * `skills/subagents/REFERENCE.md`.
 *
 * Architecture: Effect v4 generators throughout (backend -> manager ->
 * runtime); this file is the async boundary where tool handlers run effects
 * against one shared ManagedRuntime.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionUIContext,
  MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  defineTool,
  getAgentDir,
  getMarkdownTheme,
  keyHint,
  truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Markdown, Text } from "@earendil-works/pi-tui";
import type { VerificationOutcome } from "../model-info/verification-evidence.ts";
import { extractToolOutputText } from "../model-info/verification-guard.ts";
import { restorePlanModeState } from "../plan-mode/persisted-state.ts";
import {
  createStatusWriter,
  formatActivityStatus,
  hasActivity,
  unreadActivityCounts,
} from "../shared/activity-status.ts";
import { sanitizeText } from "../shared/agent-transcript.ts";
import {
  BelowEditorNavigationEditor,
  BelowEditorStripState,
} from "../shared/below-editor-navigation.ts";
import {
  type ChildExecutionAdmission,
  sessionChildExecutionAdmission,
} from "../shared/child-execution-admission.ts";
import {
  inheritedChildToolAllowlist,
  resolveStandaloneChildProjectTrust,
  isCanonicalInspection,
  verifyInspectionSources,
} from "../shared/child-session.ts";
import { completionOwnerFor } from "../shared/completion-inbox.ts";
import {
  delegatedUsageWriter,
  drainBranchUsage,
  closeBranchUsage,
} from "../shared/delegated-usage.ts";
import {
  formatContextUtilization,
  formatSubagentSpend,
} from "../shared/context-utilization.ts";
import {
  type DelegationCompletion,
  delegationCompletionText,
} from "../shared/delegation-completion.ts";
import {
  registerEditorLayer,
  removeEditorLayer,
} from "../shared/editor-layers.ts";
import {
  createExecutionAuthority,
  createAuthorityResolver,
} from "../shared/execution-authority.ts";
import {
  buildModelPalette,
  formatModelPalette,
} from "../shared/model-palette.ts";
import {
  PLAN_MODE_CHANNEL,
  type PlanModeState,
} from "../shared/plan-mode-state.ts";
import {
  allocateResultBudgets,
  type ParentContextUsage,
} from "../shared/result-budget.ts";
import { onSetupApply } from "../shared/setup-apply.ts";
import { type DetailDisplay, loadSetupConfig } from "../shared/setup-config.ts";
import {
  OPENPI_TOOL_SURFACE,
  patchOwnedTools,
} from "../shared/tool-surface.ts";
import {
  projectSubagentCapability,
  projectSubagentDetail,
  registerWebCapability,
  registerWebCapabilityActions,
} from "../shared/web-observer-registry.ts";
import type { Worktree } from "../shared/worktree.ts";
import { createTrialDispatcher, runTrialShell } from "./src/trial-shell.ts";

const SUBAGENTS_MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const subagentsModuleRequire =
  typeof require === "function" && typeof __filename === "string"
    ? require
    : createRequire(import.meta.url);
const requireSubagentsLocal = (relPath: string) =>
  subagentsModuleRequire(path.resolve(SUBAGENTS_MODULE_DIR, relPath));

let cachedWorkspaceHandoff:
  | typeof import("../shared/workspace-handoff.ts")
  | undefined;
const getWorkspaceHandoff = () =>
  (cachedWorkspaceHandoff ??= requireSubagentsLocal(
    "../shared/workspace-handoff.ts",
  ) as typeof import("../shared/workspace-handoff.ts"));
const applyWorkspaceHandoff: typeof import("../shared/workspace-handoff.ts")["applyWorkspaceHandoff"] =
  (...args) => getWorkspaceHandoff().applyWorkspaceHandoff(...args);
const formatWorkspaceHandoffHeader: typeof import("../shared/workspace-handoff.ts")["formatWorkspaceHandoffHeader"] =
  (...args) => getWorkspaceHandoff().formatWorkspaceHandoffHeader(...args);
const prepareCounterfactualTrial: typeof import("../shared/workspace-handoff.ts")["prepareCounterfactualTrial"] =
  (...args) => getWorkspaceHandoff().prepareCounterfactualTrial(...args);

let cachedWorktree: typeof import("../shared/worktree.ts") | undefined;
const getWorktree = () =>
  (cachedWorktree ??= requireSubagentsLocal(
    "../shared/worktree.ts",
  ) as typeof import("../shared/worktree.ts"));
const captureWorkspaceSnapshotTree: typeof import("../shared/worktree.ts")["captureWorkspaceSnapshotTree"] =
  (...args) => getWorktree().captureWorkspaceSnapshotTree(...args);
const checkoutDetachedTrialWorktree: typeof import("../shared/worktree.ts")["checkoutDetachedTrialWorktree"] =
  (...args) => getWorktree().checkoutDetachedTrialWorktree(...args);
const cleanupEphemeralTrialWorktree: typeof import("../shared/worktree.ts")["cleanupEphemeralTrialWorktree"] =
  (...args) => getWorktree().cleanupEphemeralTrialWorktree(...args);
const cleanupSessionSnapshotRefs: typeof import("../shared/worktree.ts")["cleanupSessionSnapshotRefs"] =
  (...args) => getWorktree().cleanupSessionSnapshotRefs(...args);
const createSnapshotWorktree: typeof import("../shared/worktree.ts")["createSnapshotWorktree"] =
  (...args) => getWorktree().createSnapshotWorktree(...args);
const createWorktree: typeof import("../shared/worktree.ts")["createWorktree"] =
  (...args) => getWorktree().createWorktree(...args);
const formatWorktreeCleanupWarning: typeof import("../shared/worktree.ts")["formatWorktreeCleanupWarning"] =
  (...args) => getWorktree().formatWorktreeCleanupWarning(...args);
const reclaimWorktree: typeof import("../shared/worktree.ts")["reclaimWorktree"] =
  (...args) => getWorktree().reclaimWorktree(...args);
const runGitWithEnv: typeof import("../shared/worktree.ts")["runGitWithEnv"] = (
  ...args
) => getWorktree().runGitWithEnv(...args);

import {
  normalizeSubagentTitle,
  SubagentStripWidget,
  selectSubagentStripEntry,
  subagentStripEntryKey,
} from "./navigation.ts";
import {
  agentTypeToolAllowlist,
  formatAgentTypeNotices,
  loadAgentTypes,
  READ_ONLY_AGENT_TOOLS,
  roleModelForAgentType,
  selectSubagentModel,
} from "./src/agent-types.ts";
import {
  deriveBtwTitle,
  deriveSubagentTitle,
  isModelVisible,
} from "./src/by-the-way.ts";
import { subagentCompletion } from "./src/completion.ts";
import { registerContextInheritance } from "./src/context-inherit.ts";
import type {
  ExplorationGroup,
  SubagentSnapshot,
  SubagentSpend,
} from "./src/domain.ts";
import {
  BACKEND_NAMES,
  formatElapsed,
  latestText,
  MAX_RUNNING,
} from "./src/domain-helpers.ts";
import {
  queryDirectEvidence,
  resolveVerifiedHandoffArtifact,
} from "./src/evidence.ts";
import { parseExplore, resolveExplore } from "./src/explore.ts";
import {
  restoreSubagentIdCounters,
  SUBAGENT_ID_WATERMARK_ENTRY_TYPE,
  type SubagentIdCounters,
  subagentIdWatermark,
} from "./src/id-sequence.ts";
import type { SubagentManagerShape } from "./src/manager.ts";
import {
  buildRoleDirectory,
  buildSubagentResultBatchMessage,
  buildSubagentResultDisplayMessage,
  buildSubagentSendResult,
  buildSubagentSpawnResult,
  createAgentToolSurface,
  formatRoleDirectory,
  orderedAgentTypes,
  SUBAGENT_RESULT_TRANSPORT_INSTRUCTION,
  SUBAGENT_SPAWN_PROMPT_GUIDELINES,
  SUBAGENT_SPAWN_PROMPT_SNIPPET,
  stripSubagentResultTransportInstruction,
} from "./src/prompt.ts";
import {
  persistResultArtifact,
  projectResult,
  type ResultProjection,
} from "./src/result-artifact.ts";
import { createSubagentResultDelivery } from "./src/result-delivery.ts";
import type { SubagentRuntime } from "./src/runtime.ts";
import {
  computeBaselineReceipt,
  evaluateTrialOutcome,
  evictOldestTrialReceipts,
  extractTrialMetricLines,
  formatTrialComparison,
  formatTrialExecution,
  normalizeTrialPaths,
  resolveTrialApplyBlocker,
  resolveVerifiedTrialForApply,
  restoreTrialRecordsFromBranch,
  retainTrialMeasurement,
  summarizeTrialSideEffects,
  TRIAL_EVIDENCE_ENTRY_TYPE,
  type TrialVerificationRecord,
  trialExecutionEvidence,
  trialMeasurementKey,
} from "./src/trial-evidence.ts";
import {
  renderWaitResult,
  renderWaitResultPreview,
  type WaitResultDetails,
} from "./src/ui/wait-result.ts";

const SUBAGENT_OUTPUT_MAX_BYTES = 24 * 1024;
const AUTOMATIC_OUTPUT_MAX_BYTES = 48 * 1024;
const AUTOMATIC_MIN_RESULT_BYTES = 2 * 1024;
const WAIT_OUTPUT_MAX_BYTES = 48 * 1024;
const WAIT_PER_AGENT_MAX_BYTES = 16 * 1024;
const WAIT_MIN_RESULT_BYTES = 512;
const RESULT_HEADROOM_SHARE = 0.5;
const ESTIMATED_BYTES_PER_TOKEN = 4;
const AUTOMATIC_BATCH_TRUNCATION_NOTICE =
  "\n\n[Automatic subagent result batch truncated at the 48 KiB total limit.]";

interface SpawnResultDetails {
  readonly id?: string;
  readonly title?: string;
  readonly harness?: string;
  readonly model?: string;
  readonly agentType?: string;
  readonly structured?: boolean;
}

interface SubagentFinishedData {
  readonly origin?: "model";
  readonly evidence?: SubagentSnapshot["evidence"];
  readonly completion?: DelegationCompletion;
  readonly id: string;
  readonly title: string;
  readonly status: SubagentSnapshot["status"];
  readonly elapsed: string;
}

interface SubagentResultDetails {
  readonly completion?: DelegationCompletion;
  readonly id?: string;
  readonly title?: string;
  readonly status?: SubagentSnapshot["status"];
  readonly outcome?: SubagentSnapshot["outcome"];
  readonly worktreeBranch?: string;
  readonly elapsed?: string;
  readonly spend?: SubagentSpend;
  readonly artifactSaveFailed?: boolean;
  readonly fullResultSaved?: boolean;
  readonly structured?: unknown;
  readonly structuredArtifactPath?: string;
  readonly count?: number;
  readonly results?: ReadonlyArray<{
    readonly completion?: DelegationCompletion;
    readonly id: string;
    readonly title: string;
    readonly status: SubagentSnapshot["status"];
    readonly outcome?: SubagentSnapshot["outcome"];
    readonly worktreeBranch?: string;
    readonly elapsed?: string;
    readonly spend?: SubagentSpend;
    readonly artifactSaveFailed?: boolean;
    readonly fullResultSaved?: boolean;
    readonly structured?: unknown;
    readonly structuredArtifactPath?: string;
  }>;
  /** Display-only projection for the custom message renderer. */
  readonly displayContent?: string;
}

interface SubagentResultEntryData {
  readonly content: string;
  readonly details: SubagentResultDetails;
}

interface BtwResultData {
  readonly id: string;
  readonly title: string;
  readonly status: SubagentSnapshot["status"];
  readonly errorText?: string;
  readonly prompt: string;
  readonly answer: string;
  readonly sessionFilePath?: string;
}

function provenance(snap: SubagentSnapshot) {
  const { contextMode, inheritedContextTokens, forkEntryId } = snap.meta;
  return contextMode
    ? {
        contextMode,
        inheritedContextTokens,
        forkEntryId,
        ...(snap.status !== "running" ? { spend: snap.spend ?? null } : {}),
      }
    : {};
}

function forkLabel(snap: SubagentSnapshot) {
  return snap.meta.contextMode
    ? `Inherited ~${snap.meta.inheritedContextTokens} tokens at ${snap.meta.forkEntryId}${snap.status !== "running" && !snap.spend ? " (child spend unknown)" : ""}`
    : "";
}

function describeSubagent(snap: SubagentSnapshot) {
  const modelDisplay = snap.meta.modelLabel
    ? snap.meta.thinkingLevel && snap.meta.thinkingLevel !== "off"
      ? `${snap.meta.modelLabel} · ${snap.meta.thinkingLevel}`
      : snap.meta.modelLabel
    : "?";
  const details = [
    `${snap.backend}: ${modelDisplay}`,
    forkLabel(snap),
    formatContextUtilization(snap.usage),
    formatSubagentSpend(snap.spend),
    formatElapsed(snap),
    snap.cwd,
  ].filter(Boolean);
  return `${snap.id} [${snap.status}] "${snap.title}" (${details.join(", ")})`;
}

function subagentResultContent(snap: SubagentSnapshot) {
  return snap.structuredResult?.json ?? (snap.finalText || "(no output)");
}

export function truncatedOutput(
  snap: SubagentSnapshot,
  maxBytes = SUBAGENT_OUTPUT_MAX_BYTES,
  writeArtifact: (content: string) => string = (content) =>
    persistResultArtifact(getAgentDir(), content),
): string {
  const output = subagentResultContent(snap);
  return projectResult(output, {
    maxBytes: Math.min(maxBytes, DEFAULT_MAX_BYTES),
    maxLines: Math.min(600, DEFAULT_MAX_LINES),
    writeArtifact,
  }).text;
}

function projectSubagentOutput(
  snap: SubagentSnapshot,
  maxBytes: number,
): ResultProjection {
  const output = subagentResultContent(snap);
  return projectResult(output, {
    maxBytes: Math.min(maxBytes, DEFAULT_MAX_BYTES),
    maxLines: Math.min(600, DEFAULT_MAX_LINES),
    writeArtifact: (content) => persistResultArtifact(getAgentDir(), content),
  });
}

type OutputProjection = Pick<
  ResultProjection,
  "text" | "artifactPath" | "artifactSaveFailed"
>;

function normalizeProjection(
  output: string | OutputProjection,
): OutputProjection {
  return typeof output === "string" ? { text: output } : output;
}

function boundAutomaticResultBatch(content: string) {
  const probe = truncateHead(content, {
    maxBytes: AUTOMATIC_OUTPUT_MAX_BYTES,
    maxLines: Number.MAX_SAFE_INTEGER,
  });
  if (!probe.truncated) return content;

  const noticeBytes = Buffer.byteLength(
    AUTOMATIC_BATCH_TRUNCATION_NOTICE,
    "utf8",
  );
  const bounded = truncateHead(content, {
    maxBytes: Math.max(0, AUTOMATIC_OUTPUT_MAX_BYTES - noticeBytes),
    maxLines: Number.MAX_SAFE_INTEGER,
  });
  return `${bounded.content}${AUTOMATIC_BATCH_TRUNCATION_NOTICE}`;
}

export function createSubagentResultDispatcher(
  pi: ExtensionAPI,
  outputFor: (
    snap: SubagentSnapshot,
    maxBytes: number,
  ) => string | OutputProjection = projectSubagentOutput,
  getContextUsage: () => ParentContextUsage | undefined = () => undefined,
) {
  return (snaps: readonly SubagentSnapshot[], triggerTurn = true) => {
    if (snaps.length === 0) return;
    const handoffHeaders = snaps.map(
      (snap) =>
        (forkLabel(snap) ? forkLabel(snap) + "\n" : "") +
        (snap.evidence?.handoff
          ? `${formatWorkspaceHandoffHeader(
              snap.id,
              snap.completionGeneration ?? snap.runGeneration ?? 1,
              snap.evidence.handoff,
            )}\n\n`
          : ""),
    );
    const emptyMessages = snaps.map((snap, index) =>
      buildSubagentResultDisplayMessage({
        id: snap.id,
        title: snap.title,
        status: snap.status,
        errorText: snap.errorText,
        output: `${handoffHeaders[index]}${delegationCompletionText(subagentCompletion(snap))}`,
      }),
    );
    const wrapperBytes =
      emptyMessages.reduce(
        (sum, message) => sum + Buffer.byteLength(message, "utf8"),
        0,
      ) +
      Math.max(0, snaps.length - 1) * 2 +
      2 +
      Buffer.byteLength(SUBAGENT_RESULT_TRANSPORT_INSTRUCTION, "utf8");
    const projectionBatchBytes = Math.max(
      0,
      AUTOMATIC_OUTPUT_MAX_BYTES - wrapperBytes,
    );
    const allocation = allocateResultBudgets(
      snaps.map((snap) =>
        Buffer.byteLength(subagentResultContent(snap), "utf8"),
      ),
      getContextUsage(),
      {
        maxBatchBytes: projectionBatchBytes,
        maxResultBytes: SUBAGENT_OUTPUT_MAX_BYTES,
        minResultBytes: AUTOMATIC_MIN_RESULT_BYTES,
        headroomShare: RESULT_HEADROOM_SHARE,
        estimatedBytesPerToken: ESTIMATED_BYTES_PER_TOKEN,
        fixedBytes: wrapperBytes,
      },
    );
    const projections = snaps.map((snap, index) =>
      normalizeProjection(outputFor(snap, allocation.budgets[index]!)),
    );
    const outputs = projections.map(
      (projection, index) =>
        `${handoffHeaders[index]}${projection.text}\n\n${delegationCompletionText(subagentCompletion(snaps[index]!))}`,
    );
    const displayContent = boundAutomaticResultBatch(
      snaps
        .map((snap, index) =>
          buildSubagentResultDisplayMessage({
            id: snap.id,
            title: snap.title,
            status: snap.status,
            errorText: snap.errorText,
            output: projections[index]!.text,
          }),
        )
        .join("\n\n"),
    );
    const content = boundAutomaticResultBatch(
      buildSubagentResultBatchMessage(
        snaps.map((snap, index) => ({
          id: snap.id,
          title: snap.title,
          status: snap.status,
          errorText: snap.errorText,
          output: outputs[index]!,
        })),
      ),
    );
    const details: SubagentResultDetails =
      snaps.length === 1
        ? {
            ...provenance(snaps[0]!),
            completion: subagentCompletion(snaps[0]!),
            id: snaps[0]!.id,
            title: snaps[0]!.title,
            status: snaps[0]!.status,
            ...(snaps[0]!.outcome ? { outcome: snaps[0]!.outcome } : {}),
            ...(snaps[0]!.worktreeBranch
              ? { worktreeBranch: snaps[0]!.worktreeBranch }
              : {}),
            elapsed: formatElapsed(snaps[0]!),
            ...(snaps[0]!.spend ? { spend: snaps[0]!.spend } : {}),
            ...(projections[0]!.artifactPath ? { fullResultSaved: true } : {}),
            ...(projections[0]!.artifactSaveFailed
              ? { artifactSaveFailed: true }
              : {}),
            ...(snaps[0]!.structuredResult
              ? {
                  structured: snaps[0]!.structuredResult.value,
                  structuredArtifactPath:
                    snaps[0]!.structuredResult.artifactPath,
                }
              : {}),
          }
        : {
            count: snaps.length,
            results: snaps.map((snap, index) => ({
              ...provenance(snap),
              completion: subagentCompletion(snap),
              id: snap.id,
              title: snap.title,
              status: snap.status,
              ...(snap.outcome ? { outcome: snap.outcome } : {}),
              ...(snap.worktreeBranch
                ? { worktreeBranch: snap.worktreeBranch }
                : {}),
              elapsed: formatElapsed(snap),
              ...(snap.spend ? { spend: snap.spend } : {}),
              ...(projections[index]!.artifactPath
                ? { fullResultSaved: true }
                : {}),
              ...(projections[index]!.artifactSaveFailed
                ? { artifactSaveFailed: true }
                : {}),
              ...(snap.structuredResult
                ? {
                    structured: snap.structuredResult.value,
                    structuredArtifactPath: snap.structuredResult.artifactPath,
                  }
                : {}),
            })),
          };
    pi.appendEntry<SubagentResultEntryData>("subagent-result", {
      content: displayContent,
      details,
    });
    pi.sendMessage(
      {
        customType: "subagent-result",
        content,
        display: false,
        details: { ...details, displayContent },
      },
      { deliverAs: "followUp", triggerTurn },
    );
  };
}

type SubagentResultTheme = Parameters<MessageRenderer>[2];

function renderSubagentResult(
  content: string,
  details: SubagentResultDetails,
  expanded: boolean,
  resultDisplay: DetailDisplay,
  theme: SubagentResultTheme,
) {
  const displayContent = sanitizeText(
    details.displayContent ?? stripSubagentResultTransportInstruction(content),
  );
  const results = details.results?.length
    ? details.results
    : details.id
      ? [
          {
            id: details.id,
            title: details.title,
            status: details.status,
            outcome: details.outcome,
            worktreeBranch: details.worktreeBranch,
            elapsed: details.elapsed,
            spend: details.spend,
            artifactSaveFailed: details.artifactSaveFailed,
            fullResultSaved: details.fullResultSaved,
          },
        ]
      : [];
  if (!expanded && resultDisplay === "compact") {
    return renderWaitResultPreview(displayContent, { results }, theme);
  }

  const failed = results.some((result) => result.status === "error");
  const batched = results.length > 1;
  const icon = failed ? theme.fg("error", "x") : theme.fg("success", "✓");
  const header = batched
    ? `${icon} ${theme.fg("accent", theme.bold(`${results.length} subagents`))}${theme.fg("muted", ` · ${failed ? `${results.filter((result) => result.status === "error").length} failed` : "finished"}`)}`
    : `${icon} ` +
      theme.fg(
        "accent",
        theme.bold(`subagent ${sanitizeText(details.id ?? "?")}`),
      ) +
      theme.fg(
        "muted",
        ` · ${sanitizeText(details.title ?? "")} · ${failed ? "failed" : "finished"}${details.elapsed ? ` · ${sanitizeText(details.elapsed)}` : ""}`,
      );

  // Remove only the single-result summary line. Error lines and batched result
  // summaries are part of the display projection and must remain visible.
  const body = batched
    ? displayContent.trim()
    : displayContent.split("\n").slice(1).join("\n").trim();
  const md = new Markdown(body, 0, 0, getMarkdownTheme());
  const container = new Text(header, 0, 0);
  const spendLines = results.flatMap((result) => {
    const text = formatSubagentSpend(result.spend);
    if (!text) return [];
    return [batched ? `${sanitizeText(result.id)} · ${text}` : text];
  });
  const spendText = spendLines.length
    ? new Text(theme.fg("dim", spendLines.join("\n")), 0, 0)
    : undefined;
  return {
    render: (width: number) => [
      ...container.render(width),
      ...(spendText?.render(width) ?? []),
      ...md.render(width),
    ],
    invalidate: () => {
      container.invalidate();
      spendText?.invalidate();
      md.invalidate();
    },
  };
}

interface SubagentExtensionOptions {
  readonly getResultDisplay?: () => DetailDisplay;
}

// Keep untrusted filenames on one line, including Unicode line separators.
// Escaping the instruction delimiter also protects unanchored hint readers.
function trialJson(value: unknown) {
  return JSON.stringify(value)
    .replace(
      /[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu,
      (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"),
    )
    .replaceAll("Apply with CAS:", "Apply with CAS\\u003a");
}

export default function (
  pi: ExtensionAPI,
  options: SubagentExtensionOptions = {},
  boundaries?: ReturnType<typeof registerContextInheritance>,
  provider = createAuthorityResolver(pi.events),
  trials = createTrialDispatcher(pi),
) {
  const localBoundaries = boundaries
    ? undefined
    : registerContextInheritance(pi);
  const { inherit, prepareAside } = boundaries ?? localBoundaries!;
  const getResultDisplay =
    options.getResultDisplay ??
    (() => loadSetupConfig().ui.subagentResultDisplay);
  let runtime: SubagentRuntime | undefined;
  let admission: ChildExecutionAdmission | undefined;
  let managerPromise: Promise<SubagentManagerShape> | undefined;
  let restoredIdCounters: SubagentIdCounters = {
    modelCounter: 0,
    btwCounter: 0,
  };
  let sessionContext: ExtensionContext | undefined;
  let accountingParent: ExtensionContext["sessionManager"] | undefined;
  let ui: ExtensionUIContext | undefined;
  let unsubStatus: (() => void) | undefined;
  /**
   * Settled subagents are an unread notice: the user's next explicit request
   * acknowledges everything that had already finished.
   */
  let settledAcknowledgedAt = 0;
  const stripState = new BelowEditorStripState();
  const statusWriter = createStatusWriter("subagents");
  const widgetKey = "subagent-navigation";
  let navigationManager: SubagentManagerShape | undefined;
  let unregisterWebCapability: (() => void) | undefined;
  let unregisterWebCapabilityActions: (() => void) | undefined;
  let widgetVisible = false;
  let widgetEntryKey: string | undefined;
  let requestWidgetRender: (() => void) | undefined;
  let navigationLayerRegistered = false;
  let dashboardOpen = false;
  let fallback = createExecutionAuthority();
  let abortEpoch = 0;
  let parentActive = false;
  const dispatchResults = createSubagentResultDispatcher(
    pi,
    projectSubagentOutput,
    () => sessionContext?.getContextUsage(),
  );
  const resultDelivery = createSubagentResultDelivery<SubagentSnapshot>({
    isIdle: () => !parentActive && sessionContext?.isIdle() === true,
    canWake: (snap) => snap.canWakeParent?.() ?? true,
    owner: () =>
      sessionContext
        ? completionOwnerFor(sessionContext.sessionManager)
        : undefined,
    // Every unconsumed fire-and-forget result must reach the parent. The
    // delivery coordinator batches results that settled while it was busy.
    deliver: dispatchResults,
  });
  pi.on("agent_start", () => {
    parentActive = true;
  });
  pi.on("agent_settled", (event) => {
    parentActive = false;
    if (event?.aborted) abortEpoch++;
    resultDelivery.parentSettled();
  });
  const registerStableToolFamily = () =>
    patchOwnedTools(pi, "subagents", {
      enable: OPENPI_TOOL_SURFACE.subagents.resident,
    });

  let runtimeModulePromise:
    | Promise<typeof import("./src/runtime.ts")>
    | undefined;
  const loadRuntimeModule = () =>
    (runtimeModulePromise ??= import("./src/runtime.ts"));

  const getRuntime = async () => {
    if (runtime) return runtime;
    const mod = await loadRuntimeModule();
    runtime ??= mod.createSubagentRuntime({
      initialModelCounter: restoredIdCounters.modelCounter,
      initialBtwCounter: restoredIdCounters.btwCounter,
      ...(admission ? { admission } : {}),
    });
    return runtime;
  };

  const runToolAsync: typeof import("./src/runtime.ts").runTool = async (
    rt,
    effect,
    opts,
  ) => {
    const mod = await loadRuntimeModule();
    return mod.runTool(rt, effect, opts);
  };

  let lastRoleModelsKey = JSON.stringify(
    loadSetupConfig().subagents.roleModels,
  );

  if (pi.events) {
    onSetupApply(pi, () => {
      const config = loadSetupConfig();
      admission?.configure({
        maxActive: config.childExecutions.maxActive,
      });
      const nextRoleModelsKey = JSON.stringify(config.subagents.roleModels);
      if (nextRoleModelsKey !== lastRoleModelsKey) {
        refreshAgentTypes(
          sessionContext?.cwd ?? process.cwd(),
          sessionContext?.isProjectTrusted() ?? false,
        );
      }
    });
  }

  const persistId = (id: string) =>
    pi.appendEntry(SUBAGENT_ID_WATERMARK_ENTRY_TYPE, subagentIdWatermark(id));

  let branchIdsCache:
    | {
        readonly manager: unknown;
        readonly sessionId: string;
        readonly leafId: string;
        readonly ids: ReadonlySet<string>;
      }
    | undefined;

  const activeBranchEntryIds = (
    ctx: ExtensionContext | undefined = sessionContext,
  ): ReadonlySet<string> | undefined => {
    const sm = ctx?.sessionManager;
    const getBranch = sm?.getBranch;
    if (!sm || typeof getBranch !== "function") return undefined;
    const branch = getBranch.call(sm);
    if (!Array.isArray(branch)) return undefined;
    const leafId = sm.getLeafId?.() ?? null;
    const sessionId =
      typeof sm.getSessionId === "function" ? sm.getSessionId() : "";
    if (leafId && sessionId) {
      if (
        branchIdsCache &&
        branchIdsCache.manager === sm &&
        branchIdsCache.sessionId === sessionId &&
        branchIdsCache.leafId === leafId
      ) {
        return branchIdsCache.ids;
      }
      const ids = new Set<string>();
      for (const entry of branch) {
        if (typeof entry?.id === "string") ids.add(entry.id);
      }
      branchIdsCache = { manager: sm, sessionId, leafId, ids };
      return ids;
    }
    const ids = new Set<string>();
    for (const entry of branch) {
      if (typeof entry?.id === "string") ids.add(entry.id);
    }
    return ids;
  };

  const activeOriginEntryId = (
    ctx: ExtensionContext | undefined = sessionContext,
  ) => {
    const leafId = ctx?.sessionManager?.getLeafId?.() ?? null;
    if (!leafId) return null;
    const ids = activeBranchEntryIds(ctx);
    if (!ids) return leafId;
    return ids.has(leafId) ? leafId : null;
  };

  const isOnActiveBranch = (
    snap: SubagentSnapshot,
    ctx: ExtensionContext | undefined = sessionContext,
  ) => {
    const originEntryId = snap.parentOriginEntryId;
    if (originEntryId === undefined || originEntryId === null) return true;
    const ids = activeBranchEntryIds(ctx);
    if (!ids) return true;
    return ids.has(originEntryId);
  };

  const isModelVisibleOnBranch = (
    snap: SubagentSnapshot,
    ctx: ExtensionContext | undefined = sessionContext,
  ) => isModelVisible(snap) && isOnActiveBranch(snap, ctx);

  const recordedSessions = new Map<string, string>();
  const persistChildSessions = (manager: SubagentManagerShape) => {
    const parent = sessionContext?.sessionManager;
    if (!parent) return;
    const parentSessionId = parent.getSessionId?.() ?? "";
    for (const snap of manager.view.list()) {
      if (!snap.meta.sessionId || !snap.meta.sessionFilePath) continue;
      const identity = `${parentSessionId}:${snap.meta.sessionId}:${snap.runGeneration ?? 0}:${snap.status}:${snap.outcome ?? ""}`;
      if (recordedSessions.get(snap.id) === identity) continue;
      if (!isOnActiveBranch(snap, sessionContext)) continue;
      try {
        pi.appendEntry("subagent-session", {
          id: snap.id,
          title: snap.title,
          origin: snap.origin,
          status: snap.status,
          outcome: snap.outcome,
          model: snap.meta.modelLabel,
          cwd: snap.cwd,
          prompt: snap.prompt,
          sessionId: snap.meta.sessionId,
          sessionPath: snap.meta.sessionFilePath,
          generation: snap.runGeneration,
          startEntryId: snap.runStartEntryId,
          endEntryId: snap.evidence?.endEntryId,
          createdAt: snap.createdAt,
          parentSessionId,
          parentOriginEntryId:
            snap.parentOriginEntryId !== undefined
              ? snap.parentOriginEntryId
              : (parent.getLeafId?.() ?? null),
        });
        recordedSessions.set(snap.id, identity);
      } catch {
        // A later native event retries the durable locator; never claim it was saved.
      }
    }
  };

  /** Resolve the manager service once per runtime and wire the extension hooks. */
  const getManager = () => {
    const scope = sessionContext?.sessionManager;
    managerPromise ??= Promise.all([getRuntime(), import("./src/manager.ts")])
      .then(([rt, { SubagentManager }]) => rt.runPromise(SubagentManager))
      .then((manager) => {
        navigationManager = manager;
        unregisterWebCapability?.();
        unregisterWebCapability =
          scope && sessionContext?.sessionManager === scope
            ? registerWebCapability(scope, {
                kind: "subagents",
                snapshot: () =>
                  projectSubagentCapability(
                    manager.view
                      .list()
                      .filter((snap) => isOnActiveBranch(snap, sessionContext)),
                    manager.view.childExecutionAdmission?.(),
                  ),
                detail: (id) => {
                  const snapshot = manager.view.get(id);
                  return snapshot && isOnActiveBranch(snapshot, sessionContext)
                    ? projectSubagentDetail(snapshot)
                    : undefined;
                },
                subscribe: (listener) => manager.view.subscribe(listener),
              })
            : undefined;
        manager.view.setOnSettled(onSettled);
        manager.view.setOnWaitAbortedRestore?.((snaps) => {
          if (!sessionContext) return;
          for (const snap of snaps) {
            if (
              snap.origin === "model" &&
              isOnActiveBranch(snap, sessionContext)
            ) {
              resultDelivery.defer({ ...snap, meta: { ...snap.meta } });
            }
          }
        });
        unsubStatus?.();
        unsubStatus = manager.view.subscribe(() => {
          persistChildSessions(manager);
          updateStatus(manager);
        });
        persistChildSessions(manager);
        updateStatus(manager);
        return manager;
      });
    return managerPromise;
  };

  const childUsage = (ctx: ExtensionContext) =>
    delegatedUsageWriter(
      pi,
      ctx.sessionManager,
      () => accountingParent,
      "subagent",
    );

  const prepareBtw = (
    ctx: ExtensionContext,
    contextualPrompt?: string,
    assertCurrent?: () => void,
  ) => {
    const authority = (provider.resolve() ?? fallback).captureAuthority();
    const aside =
      contextualPrompt === undefined
        ? undefined
        : prepareAside(ctx, contextualPrompt);
    const fork = aside?.fork;
    const branch = ctx.sessionManager?.getBranch?.() ?? [];
    if (restorePlanModeState(branch).planning) {
      throw new Error(
        "Legacy Plan Mode state is active; run `/plan off` before starting a side conversation.",
      );
    }
    const active = pi.getActiveTools?.();
    const available = pi.getAllTools?.();
    if (fork && active && available)
      verifyInspectionSources(
        active.filter((name) => READ_ONLY_AGENT_TOOLS.includes(name)),
        available,
      );
    const inherited =
      active && available
        ? inheritedChildToolAllowlist(
            active,
            fork
              ? READ_ONLY_AGENT_TOOLS.filter((name) => active.includes(name))
              : undefined,
            {
              availableTools: available,
              cwd: ctx.cwd,
            },
          )
        : undefined;
    if (fork && !inherited)
      throw new Error("Cannot verify parent inspection tools for --inherit.");
    const writable =
      !inherited ||
      inherited.tools.some(
        (name) => !isCanonicalInspection(name, available ?? []),
      );
    if (writable) authority.authorize();
    const originEntryId = activeOriginEntryId(ctx);
    const sessionId = ctx.sessionManager?.getSessionId?.();
    const sessionFile = ctx.sessionManager?.getSessionFile?.();
    const authorize = () => {
      assertCurrent?.();
      if (writable) authority.authorize();
      if (
        sessionContext?.sessionManager !== ctx.sessionManager ||
        sessionId !== ctx.sessionManager?.getSessionId?.() ||
        sessionFile !== ctx.sessionManager?.getSessionFile?.() ||
        (originEntryId && !activeBranchEntryIds(ctx)?.has(originEntryId))
      )
        throw new Error("The active Session or branch changed before launch.");
      if (!aside) return;
      aside.revalidate();
      const names = pi.getActiveTools();
      if (!inherited || inherited.tools.some((name) => !names.includes(name)))
        throw new Error("Parent inspection tools changed before launch.");
      verifyInspectionSources(inherited.tools, pi.getAllTools());
    };
    return {
      authorize,
      task: {
        origin: "btw" as const,
        authority,
        fork,
        cwd: ctx.cwd,
        ...(inherited
          ? {
              tools: inherited.tools,
              toolSources: inherited.toolSources,
              inheritedTools: !fork,
            }
          : {}),
        parent: {
          parentCwd: ctx.cwd,
          writeUsage: childUsage(ctx),
          sessionId,
          originEntryId,
          projectTrusted: ctx.isProjectTrusted(),
          inheritedModel: ctx.model
            ? { provider: ctx.model.provider, id: ctx.model.id }
            : undefined,
          inheritedThinkingLevel: pi.getThinkingLevel(),
          modelRegistry: ctx.modelRegistry,
        },
      },
    };
  };

  const spawnBtw = async (
    prompt: string,
    prepared: ReturnType<typeof prepareBtw>,
    signal?: AbortSignal,
    explorationGroup?: ExplorationGroup,
  ) => {
    const manager = await getManager();
    const snap = await runToolAsync(
      await getRuntime(),
      manager.spawn(
        "pi",
        {
          ...prepared.task,
          fork: prepared.task.fork && structuredClone(prepared.task.fork),
          prompt,
          explorationGroup,
          title: normalizeSubagentTitle(
            explorationGroup
              ? `Explore ${"ABC"[explorationGroup.index]} · ${explorationGroup.angle}`
              : deriveBtwTitle(prompt),
            "by the way",
          ),
        },
        prepared.authorize,
      ),
      {
        signal,
        interruptMessage: "Side conversation start aborted.",
      },
    );
    persistId(snap.id);
    return { manager, snap };
  };

  const explore = async (
    { topic, angles, count }: ReturnType<typeof resolveExplore>,
    ctx: ExtensionContext,
    signal?: AbortSignal,
    assertCurrent?: () => void,
  ) => {
    const prompts = angles.map(
      (angle) => `${topic}\n\nExploration angle: ${angle}`,
    );
    // Validate the largest request once, before handing independent copies to Pi.
    const prepared = prepareBtw(
      ctx,
      prompts.reduce((a, b) => (a.length >= b.length ? a : b)),
      assertCurrent,
    );
    const fork = prepared.task.fork!;
    const groupId = randomUUID();
    const results = await Promise.allSettled(
      prompts.map((prompt, index) =>
        spawnBtw(prompt, prepared, signal, {
          groupId,
          index,
          count,
          topic,
          angle: angles[index],
        }),
      ),
    );
    const started: { index: number; id: string }[] = [];
    const failed: { index: number; error: string }[] = [];
    results.forEach((result, index) => {
      if (result.status === "fulfilled")
        started.push({ index, id: result.value.snap.id });
      else
        failed.push({
          index,
          error:
            result.reason instanceof Error
              ? result.reason.message
              : String(result.reason),
        });
    });
    return {
      kind: "explore" as const,
      id: groupId,
      forkEntryId: fork.anchor,
      inheritedContextTokens: fork.tokens,
      started,
      failed,
    };
  };

  const stripEntry = () =>
    navigationManager
      ? selectSubagentStripEntry(
          navigationManager.view
            .list()
            .filter((snap) => isOnActiveBranch(snap, sessionContext)),
          settledAcknowledgedAt,
        )
      : undefined;

  const updateSubagentWidget = () => {
    const ctx = sessionContext;
    if (!ctx || ctx.mode !== "tui") return;
    const entry = stripEntry();
    const visible = Boolean(entry);
    const entryKey = subagentStripEntryKey(entry);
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
        return new SubagentStripWidget(tui, theme, stripState, stripEntry);
      },
      { placement: "belowEditor" },
    );
    widgetVisible = true;
    widgetEntryKey = entryKey;
  };

  const updateStatus = (manager: SubagentManagerShape) => {
    if (!ui) return;
    const counts = unreadActivityCounts(
      manager.view
        .list()
        .filter((snap) => isOnActiveBranch(snap, sessionContext)),
      settledAcknowledgedAt,
    );
    // In the TUI the below-editor strip already reports the same activity and
    // carries the manage affordance, so a footer status line would repeat it.
    const tui = sessionContext?.mode === "tui";
    statusWriter.write(
      ui,
      !tui && hasActivity(counts)
        ? formatActivityStatus(ui.theme, "subagents", counts)
        : undefined,
    );
    updateSubagentWidget();
  };

  const openDashboard = async (ctx: ExtensionContext, initialId?: string) => {
    if (dashboardOpen || ctx.mode !== "tui") return;
    dashboardOpen = true;
    stripState.focused = false;
    let manager: SubagentManagerShape | undefined;
    try {
      manager = await getManager();
      if (
        manager.view.size() === 0 &&
        !manager.view.childExecutionAdmission?.()?.enabled
      )
        return;
      const { openSubagentPicker } = await import("./src/ui/takeover.ts");
      await openSubagentPicker(ctx, manager.view, initialId);
      settledAcknowledgedAt = Date.now();
    } finally {
      dashboardOpen = false;
      if (manager) updateStatus(manager);
    }
  };

  const installSubagentNavigation = (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") return;
    registerEditorLayer(pi, ctx, {
      id: "subagents",
      order: 100,
      wrap: (base, tui, _theme, keybindings) =>
        new BelowEditorNavigationEditor(
          base,
          keybindings,
          stripState,
          () => Boolean(stripEntry()),
          () => {
            const entry = stripEntry();
            if (entry) void openDashboard(ctx, entry.snapshot.id);
          },
          () => {
            requestWidgetRender?.();
            tui.requestRender();
          },
        ),
    });
    navigationLayerRegistered = true;
  };

  const deliverBtwResult = (snap: SubagentSnapshot) => {
    const isAborted = snap.outcome === "interrupted";
    const output = (snap.structuredResult?.json ?? snap.finalText)?.trim();
    if (snap.status === "error" && (!output || isAborted)) {
      if (!isAborted) {
        ui?.notify(`by the way “${snap.title}” failed`, "error");
      }
      return;
    }

    // appendEntry is a synchronous SessionManager operation and emits an
    // entry_appended event, so it is safe while the parent is streaming and
    // never enters the model's context or follow-up queue.
    pi.appendEntry<BtwResultData>("btw-result", {
      id: snap.id,
      title: snap.title,
      status: snap.status,
      errorText: snap.errorText,
      prompt: snap.prompt,
      ...provenance(snap),
      answer: truncatedOutput(snap),
      sessionFilePath: snap.meta.sessionFilePath,
    });
    ui?.notify(
      snap.status === "error"
        ? `by the way “${snap.title}” failed — reopen it with /subagents`
        : `by the way “${snap.title}” answered — reopen it with /subagents`,
      snap.status === "error" ? "error" : "info",
    );
  };

  const onSettled = (snap: SubagentSnapshot, consumed: boolean) => {
    // A shutdown can settle children while disposing their scopes. Never
    // append into a session whose extension runtime is already closing, and
    // never append or deliver results from another tree branch onto the active one.
    if (!sessionContext) return;
    if (!isOnActiveBranch(snap, sessionContext)) {
      resultDelivery.consume([snap.id]);
      return;
    }
    if (snap.origin === "btw") {
      deliverBtwResult({ ...snap, meta: { ...snap.meta } });
      return;
    }
    // Mark the finish in the transcript. The result itself reaches the model
    // separately; this line is for the reader watching the run.
    try {
      if (snap.evidence) snap.evidence.parentBound = true;
      pi.appendEntry<SubagentFinishedData>("subagent-finished", {
        id: snap.id,
        origin: "model",
        title: snap.title,
        status: snap.status,
        elapsed: formatElapsed(snap),
        evidence: snap.evidence,
        completion: subagentCompletion(snap),
      });
    } catch {
      // Storage failure must not hide execution success or invent a locator.
      if (snap.evidence) snap.evidence.parentBound = false;
    }
    if (consumed) {
      resultDelivery.consumeGenerations([
        {
          id: snap.id,
          generation: snap.completionGeneration ?? snap.runGeneration,
        },
      ]);
      return;
    }
    // Keep the result retractable while the parent is working. A later
    // subagent_wait can consume it before agent_settled flushes follow-ups.
    // Defer a copy: the live snapshot keeps mutating if the subagent is
    // restarted before the deferred result flushes.
    // The delivery coordinator closes both sides of the wake-up race: it
    // flushes now if the parent is already idle, otherwise the parent's next
    // agent_settled edge rechecks this same pending Map.
    resultDelivery.defer({ ...snap, meta: { ...snap.meta } });
  };

  pi.on("session_start", (_event, ctx) => {
    provider.observe();
    fallback.pauseWrites();
    fallback = createExecutionAuthority();
    fallback.setPlanning(planning);
    resultDelivery.clear();
    abortEpoch++;
    parentActive = false;
    localBoundaries?.reset();
    admission = sessionChildExecutionAdmission(ctx.sessionManager, {
      maxActive: loadSetupConfig().childExecutions.maxActive,
    });
    restoredIdCounters = restoreSubagentIdCounters(
      ctx.sessionManager.getBranch(),
    );
    refreshAgentTypes(ctx.cwd, ctx.isProjectTrusted());
    registerStableToolFamily();
    sessionContext = ctx;
    accountingParent = ctx.sessionManager;
    const scope = ctx.sessionManager;
    unregisterWebCapabilityActions?.();
    unregisterWebCapabilityActions = registerWebCapabilityActions(scope, {
      kind: "subagents",
      run: async (request, signal, assertCurrent) => {
        if (sessionContext?.sessionManager !== scope) {
          throw new Error(
            "The active Session changed. Reopen side conversation.",
          );
        }
        if (request.action === "spawn-btw") {
          if (
            typeof request.prompt !== "string" ||
            !request.prompt.trim() ||
            request.prompt.length > 12000
          )
            throw new Error("Invalid side conversation prompt");
          if (
            request.contextual !== undefined &&
            typeof request.contextual !== "boolean"
          )
            throw new Error("Invalid contextual flag");
          const { snap } = await spawnBtw(
            request.prompt,
            prepareBtw(
              ctx,
              request.contextual ? request.prompt : undefined,
              assertCurrent,
            ),
            signal,
          );
          return projectSubagentDetail(snap);
        }

        if (request.action === "spawn-explore")
          return explore(resolveExplore(request), ctx, signal, assertCurrent);
        const sendToken =
          request.action === "send-btw"
            ? (provider.resolve() ?? fallback).captureAuthority()
            : undefined;
        const manager = await getManager();
        const activeRuntime = await getRuntime();
        assertCurrent?.();
        const existing = manager.view.get(request.id);
        if (
          !existing ||
          existing.origin !== "btw" ||
          !isOnActiveBranch(existing, ctx)
        ) {
          throw new Error(`Unknown side conversation id "${request.id}".`);
        }
        if (request.action === "send-btw") {
          await runToolAsync(
            activeRuntime,
            manager.send(request.id, request.text, () => {
              assertCurrent?.();
              if (!existing.meta.contextMode) sendToken!.authorize();
              if (!isOnActiveBranch(existing, ctx))
                throw new Error("Side conversation branch changed.");
            }),
            {
              signal,
              interruptMessage: "Side conversation send aborted.",
            },
          );
          resultDelivery.consume([request.id]);
        } else {
          await runToolAsync(activeRuntime, manager.cancel([request.id]), {
            signal,
            interruptMessage: "Side conversation cancellation aborted.",
          });
        }
        const current = manager.view.get(request.id);
        if (!current)
          throw new Error("Side conversation is no longer available.");
        return projectSubagentDetail(current);
      },
    });
    settledAcknowledgedAt = 0;
    restoreTrialRecordsFromBranch(
      ctx.sessionManager.getBranch(),
      trialRecordByReceipt,
    );
    if (ctx.hasUI) ui = ctx.ui;
    installSubagentNavigation(ctx);
    updateSubagentWidget();
    // A malformed agent type is silently missing from the roster otherwise, so
    // report it once. Never fatal: the rest still loaded. Non-UI modes receive
    // stderr rather than a model-context message.
    for (const notice of formatAgentTypeNotices(agentTypeDiagnostics)) {
      if (ctx.hasUI) ctx.ui.notify(notice.message, notice.level);
      else process.stderr.write(`${notice.message}\n`);
    }
  });

  pi.on("session_tree", (_event, ctx) => {
    fallback.advance();
    localBoundaries?.clear();
    sessionContext = ctx;
    drainBranchUsage(ctx.sessionManager);
    restoredIdCounters = restoreSubagentIdCounters(
      ctx.sessionManager.getBranch(),
    );
    restoreTrialRecordsFromBranch(
      ctx.sessionManager.getBranch(),
      trialRecordByReceipt,
    );
    registerStableToolFamily();
    if (navigationManager) {
      navigationManager.syncWatermarks(restoredIdCounters);
      const offBranchIds = navigationManager.view
        .list()
        .filter((snap) => !isOnActiveBranch(snap, ctx))
        .map((snap) => snap.id);
      if (offBranchIds.length > 0) {
        resultDelivery.consume(offBranchIds);
      }
      updateStatus(navigationManager);
    } else {
      managerPromise
        ?.then((manager) => manager.syncWatermarks(restoredIdCounters))
        .catch(() => undefined);
    }
  });

  // A new explicit request starts a fresh unread window: previously finished
  // subagents stop being reported, running ones keep reporting.
  pi.on("input", (event) => {
    if (event.source === "extension") return;
    resultDelivery.explicitInput();
    settledAcknowledgedAt = Date.now();
    managerPromise?.then(updateStatus).catch(() => undefined);
  });

  const trialRecordByReceipt = new Map<string, TrialVerificationRecord>();

  const recordTrialVerification = (record: TrialVerificationRecord) => {
    const retained = retainTrialMeasurement(trialRecordByReceipt, record);
    evictOldestTrialReceipts(trialRecordByReceipt);
    try {
      pi.appendEntry(TRIAL_EVIDENCE_ENTRY_TYPE, retained);
    } catch {
      // Session persistence may be stubbed in isolated unit tests.
    }
    return retained;
  };

  pi.on("session_shutdown", async () => {
    fallback.pauseWrites();
    abortEpoch++;
    localBoundaries?.reset();
    trialRecordByReceipt.clear();
    if (navigationLayerRegistered) {
      removeEditorLayer(pi, "subagents");
      navigationLayerRegistered = false;
    }
    resultDelivery.clear();
    unsubStatus?.();
    unsubStatus = undefined;
    unregisterWebCapability?.();
    unregisterWebCapability = undefined;
    unregisterWebCapabilityActions?.();
    unregisterWebCapabilityActions = undefined;
    try {
      ui?.setStatus("subagents", undefined);
      sessionContext?.ui.setWidget(widgetKey, undefined);
    } catch {
      // UI may already be disposed.
    }
    const closingCwd = sessionContext?.cwd;
    const closingSessionId = sessionContext?.sessionManager?.getSessionId?.();
    statusWriter.reset();
    sessionContext = undefined;
    recordedSessions.clear();
    ui = undefined;
    navigationManager = undefined;
    widgetVisible = false;
    widgetEntryKey = undefined;
    requestWidgetRender = undefined;
    stripState.focused = false;
    dashboardOpen = false;
    const closing = runtime;
    runtime = undefined;
    admission?.shutdown();
    admission = undefined;
    managerPromise = undefined;
    // Disposing the runtime runs the manager finalizer, which tears down all
    // subagent scopes (and, later, their real child processes).
    const outgoing = accountingParent;
    try {
      await closing?.dispose();
    } finally {
      if (outgoing) closeBranchUsage(outgoing, "subagent");
      if (accountingParent === outgoing) accountingParent = undefined;
    }
    if (closingCwd && closingSessionId) {
      await cleanupSessionSnapshotRefs(closingCwd, closingSessionId).catch(
        () => undefined,
      );
    }
  });

  // --- Agent types ---------------------------------------------------------

  /**
   * Register a safe initial roster before Pi gives us a session context. It
   * includes only built-ins and global types; session_start immediately
   * refreshes it with ctx.cwd and ctx.isProjectTrusted(), including temporary
   * trust decisions and cross-cwd session replacements.
   */
  let { agentTypes, diagnostics: agentTypeDiagnostics } = loadAgentTypes({
    agentDir: getAgentDir(),
    cwd: process.cwd(),
    projectTrusted: false,
  });
  let agentTypeList = [...agentTypes.values()];
  /**
   * Disambiguates worktree directory/branch names. The subagent id is only
   * assigned inside the manager, after the worktree already has to exist, and
   * two children with the same title would otherwise collide on the branch.
   */
  let worktreeCounter = 0;

  /**
   * Mirror of the session's `/plan` stance, published by plan-mode. Kept here
   * rather than queried because spawning must not depend on that extension
   * being loaded: absent it, this stays false and behaviour is unchanged.
   */
  let planning = false;
  pi.events.on(PLAN_MODE_CHANNEL, (state: unknown) => {
    provider.requireProvider();
    planning =
      typeof state === "object" &&
      state !== null &&
      (state as PlanModeState).planning === true;
    fallback.setPlanning(planning);
  });

  /**
   * Session trust is not just persisted trust: Pi may grant it for this
   * session only. Re-registering refreshes both the agent_type enum and its
   * model-facing roster before the parent can call subagent_spawn.
   */
  const refreshAgentTypes = (cwd: string, projectTrusted: boolean) => {
    const loaded = loadAgentTypes({
      agentDir: getAgentDir(),
      cwd,
      projectTrusted,
    });
    agentTypes = loaded.agentTypes;
    agentTypeDiagnostics = loaded.diagnostics;
    agentTypeList = [...agentTypes.values()];
    const roleModels = loadSetupConfig().subagents.roleModels;
    lastRoleModelsKey = JSON.stringify(roleModels);
    const surface = createAgentToolSurface(agentTypeList, roleModels);
    agentTool.description = surface.description;
    agentTool.parameters = surface.parameters;
    registerAgentTool();
  };

  // --- Tools -------------------------------------------------------------

  const initialAgentSurface = createAgentToolSurface(agentTypeList);

  const agentTool = defineTool({
    name: "agent",
    label: "Subagent",
    exposure: "model-only",
    prepareLoadout: trials.prepareLoadout,
    ...initialAgentSurface,
    promptSnippet: SUBAGENT_SPAWN_PROMPT_SNIPPET,
    promptGuidelines: SUBAGENT_SPAWN_PROMPT_GUIDELINES,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const session = provider.resolve();
      // Standalone subagents have no parent hook. With the hook installed,
      // never replace missing attribution with the current generation.
      const token = session
        ? session.forCall(toolCallId)
        : fallback.captureAuthority();
      const epoch = abortEpoch;
      if (
        params.op === "apply" ||
        params.op === "trial" ||
        params.op === "send"
      ) {
        token.authorize();
        if (params.op === "trial")
          signal = signal
            ? AbortSignal.any([signal, token.signal])
            : token.signal;
      }
      if (params.context !== undefined && params.op !== "spawn") {
        throw new Error('context is only supported with op: "spawn".');
      }
      if (params.view !== undefined && params.op !== "check") {
        throw new Error(
          'view is only supported with op: "check" (e.g. agent({ op: "check", view: "models" }) or view: "roles").',
        );
      }
      if (params.wait !== undefined && params.op !== "spawn") {
        throw new Error('wait is only supported with op: "spawn".');
      }
      if (params.wait_mode !== undefined && params.op !== "wait") {
        throw new Error('wait_mode is only supported with op: "wait".');
      }
      if (params.command !== undefined && params.op !== "trial") {
        throw new Error('command is only supported with op: "trial".');
      }
      if (params.expect !== undefined && params.op !== "apply") {
        throw new Error('expect is only supported with op: "apply".');
      }

      const buildWaitToolResult = (
        manager: Awaited<ReturnType<typeof getManager>>,
        waitOutcome: {
          readonly mode: "all" | "any";
          readonly pending: readonly string[];
          readonly settled: readonly {
            readonly id: string;
            readonly generation: number;
            readonly status: SubagentSnapshot["status"];
            readonly outcome?: SubagentSnapshot["outcome"];
            readonly snapshot?: SubagentSnapshot;
          }[];
        },
        extraDetails?: Record<string, unknown>,
      ) => {
        const settledById = new Map(
          waitOutcome.settled.map((item) => [item.id, item]),
        );
        const returnedIds = waitOutcome.settled.map((item) => item.id);
        const entries: Array<
          | { readonly id: string; readonly section: string }
          | {
              readonly id: string;
              readonly snap: SubagentSnapshot;
              readonly header: string;
            }
        > = returnedIds.map((id) => {
          const snap = settledById.get(id)?.snapshot ?? manager.view.get(id);
          if (!snap) return { id, section: `## ${id}\n\n(no longer tracked)` };
          const verb = snap.status === "error" ? "failed" : "finished";
          let header = `## ${snap.id} "${snap.title}" ${verb}`;
          if (snap.errorText) header += `\nError: ${snap.errorText}`;
          if (forkLabel(snap)) header += `\n${forkLabel(snap)}`;
          if (snap.evidence?.handoff) {
            header += `\n\n${formatWorkspaceHandoffHeader(
              snap.id,
              snap.completionGeneration ?? snap.runGeneration ?? 1,
              snap.evidence.handoff,
            )}`;
          }
          header += `\n\n${delegationCompletionText(subagentCompletion(snap))}`;
          return { id, snap, header };
        });
        const separatorsBytes = Math.max(0, entries.length - 1) * 7;
        const fixedBytes =
          separatorsBytes +
          entries.reduce(
            (sum, entry) =>
              sum +
              Buffer.byteLength(
                "section" in entry ? entry.section : `${entry.header}\n\n`,
                "utf8",
              ),
            0,
          );
        const resultEntries = entries.filter(
          (
            entry,
          ): entry is {
            readonly id: string;
            readonly snap: SubagentSnapshot;
            readonly header: string;
          } => "snap" in entry,
        );
        const projectionBatchBytes = Math.max(
          WAIT_MIN_RESULT_BYTES * Math.max(1, resultEntries.length),
          WAIT_OUTPUT_MAX_BYTES - fixedBytes,
        );
        const allocation = allocateResultBudgets(
          resultEntries.map(({ snap }) =>
            Buffer.byteLength(subagentResultContent(snap), "utf8"),
          ),
          ctx.getContextUsage(),
          {
            maxBatchBytes: projectionBatchBytes,
            maxResultBytes: WAIT_PER_AGENT_MAX_BYTES,
            minResultBytes: WAIT_MIN_RESULT_BYTES,
            headroomShare: RESULT_HEADROOM_SHARE,
            estimatedBytesPerToken: ESTIMATED_BYTES_PER_TOKEN,
            fixedBytes,
          },
        );
        let resultIndex = 0;
        const artifactSaveFailures = new Set<string>();
        const fullResultsSaved = new Set<string>();
        const sections = entries.map((entry) => {
          if ("section" in entry) return entry.section;
          const outputBudget = allocation.budgets[resultIndex++]!;
          const projection = projectSubagentOutput(entry.snap, outputBudget);
          if (projection.artifactSaveFailed) artifactSaveFailures.add(entry.id);
          if (projection.artifactPath) fullResultsSaved.add(entry.id);
          return `${entry.header}\n\n${projection.text}`;
        });
        if (waitOutcome.pending.length > 0) {
          sections.push(
            `Pending (still running; will auto-deliver or pass to wait): ${waitOutcome.pending.join(", ")}`,
          );
        }

        const combined = sections.join("\n\n---\n\n");
        const bounded = truncateHead(combined, {
          maxBytes: WAIT_OUTPUT_MAX_BYTES - 128,
          maxLines: DEFAULT_MAX_LINES,
        });
        const text = bounded.truncated
          ? `${bounded.content}\n\n[wait output truncated at the total output limit]`
          : bounded.content;
        return {
          content: [{ type: "text" as const, text }],
          details: {
            op: "wait" as const,
            waitMode: waitOutcome.mode,
            pending: waitOutcome.pending,
            settled: waitOutcome.settled.map((item) => ({
              id: item.id,
              generation: item.generation,
              status: item.status,
              ...(item.outcome ? { outcome: item.outcome } : {}),
            })),
            results: returnedIds.map((id) => {
              const snap =
                settledById.get(id)?.snapshot ?? manager.view.get(id);
              return {
                id,
                ...(snap
                  ? {
                      ...provenance(snap),
                      completion: subagentCompletion(snap),
                    }
                  : {}),
                title: snap?.title,
                status: snap?.status,
                ...(snap?.outcome ? { outcome: snap.outcome } : {}),
                ...(snap?.worktreeBranch
                  ? { worktreeBranch: snap.worktreeBranch }
                  : {}),
                ...(snap ? { elapsed: formatElapsed(snap) } : {}),
                ...(snap?.spend ? { spend: snap.spend } : {}),
                ...(fullResultsSaved.has(id) ? { fullResultSaved: true } : {}),
                ...(artifactSaveFailures.has(id)
                  ? { artifactSaveFailed: true }
                  : {}),
                ...(snap?.structuredResult
                  ? {
                      structured: snap.structuredResult.value,
                      structuredArtifactPath:
                        snap.structuredResult.artifactPath,
                    }
                  : {}),
              };
            }),
            ...(extraDetails ?? {}),
          },
        };
      };

      if (params.op === "spawn") {
        if (!params.prompt || !params.prompt.trim()) {
          throw new Error("agent spawn requires a non-empty prompt.");
        }
        const harness = BACKEND_NAMES[0];

        const cwd = path.resolve(ctx.cwd, params.working_dir ?? ".");
        if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
          throw new Error(`working_dir is not a directory: ${cwd}`);
        }

        const rawRequestedType = params.agent_type;
        const requestedType = rawRequestedType?.trim();
        if (rawRequestedType !== undefined && !requestedType) {
          throw new Error(
            'agent_type cannot be empty; omit agent_type or inspect active roles via agent({ op: "check", view: "roles" }).',
          );
        }
        const agentType = requestedType
          ? agentTypes.get(requestedType)
          : undefined;
        if (requestedType && !agentType) {
          const available = orderedAgentTypes(agentTypeList).map((t) => t.name);
          throw new Error(
            `Unknown or blocked agent_type "${requestedType}". Active roles: ${available.join(", ") || "none"} (inspect via agent({ op: "check", view: "roles" })).`,
          );
        }

        const fallbackName = agentType?.name ?? "subagent";
        const rawName =
          params.name?.trim() ||
          deriveSubagentTitle(params.prompt, fallbackName);
        const title = normalizeSubagentTitle(rawName, fallbackName);
        if (planning && params.isolation !== undefined) {
          throw new Error(
            "Plan mode is active: omit isolation for read-only delegation.",
          );
        }
        const projectTrusted = resolveStandaloneChildProjectTrust({
          parentCwd: ctx.cwd,
          childCwd: cwd,
          parentTrusted: ctx.isProjectTrusted(),
        });

        const writeUsage = childUsage(ctx);
        const requested = agentTypeToolAllowlist(agentType, planning);
        const available = pi.getAllTools();
        const { tools: childTools, toolSources } = inheritedChildToolAllowlist(
          pi.getActiveTools(),
          requested,
          {
            availableTools: available,
            cwd: ctx.cwd,
          },
        );
        const writable =
          params.isolation !== undefined ||
          childTools.some((name) => !isCanonicalInspection(name, available)) ||
          (!planning && !agentType?.tools);
        const authorize = writable ? token.authorize : undefined;
        authorize?.();
        const model = selectSubagentModel(
          params.model,
          agentType,
          roleModelForAgentType(
            agentType,
            loadSetupConfig().subagents.roleModels,
          ),
        );

        const fork =
          params.context === "inherit"
            ? inherit(ctx, params.prompt, toolCallId, model)
            : undefined;
        if (fork && !projectTrusted)
          throw new Error('Untrusted child project. Use context: "fresh".');
        const manager = await getManager();
        if (
          params.isolation === "worktree" ||
          params.isolation === "snapshot"
        ) {
          const activeModelRunning = manager.view
            .list()
            .filter(
              (s) =>
                s.origin === "model" &&
                (s.status === "running" || manager.view.isBusy?.(s.id)),
            ).length;
          if (activeModelRunning >= MAX_RUNNING) {
            throw new Error(
              `Max ${MAX_RUNNING} subagents can run concurrently; wait for or cancel a running subagent before spawning another isolated checkout.`,
            );
          }
        }

        let worktree: Worktree | undefined;
        if (
          params.isolation === "worktree" ||
          params.isolation === "snapshot"
        ) {
          authorize?.();
          const created =
            params.isolation === "snapshot"
              ? await createSnapshotWorktree({
                  cwd,
                  label: title,
                  id: String(++worktreeCounter),
                  sessionScope: ctx.sessionManager?.getSessionId?.(),
                  disableHooks: !projectTrusted,
                })
              : await createWorktree({
                  cwd,
                  label: title,
                  id: String(++worktreeCounter),
                  disableHooks: !projectTrusted,
                });
          if (!created.ok) {
            throw new Error(
              `isolation: "${params.isolation}" requested but could not be created (${created.reason}). Omit isolation to run in ${cwd}.`,
            );
          }
          worktree = created.worktree;
        }
        let childCwd = cwd;
        if (worktree) {
          childCwd = worktree.subdir
            ? path.join(worktree.path, worktree.subdir)
            : worktree.path;
          try {
            const realWt = fs.realpathSync.native(worktree.path);
            const realChild = fs.realpathSync.native(childCwd);
            if (
              realChild !== realWt &&
              !realChild.startsWith(`${realWt}${path.sep}`)
            ) {
              childCwd = worktree.path;
            }
          } catch {
            childCwd = worktree.path;
          }
        }

        const worktreeProvenanceNote = worktree
          ? worktree.mode === "snapshot" &&
            worktree.baseSha &&
            worktree.parentHeadSha &&
            worktree.baseSha !== worktree.parentHeadSha
            ? `Isolated snapshot checkout: parent uncommitted changes are pre-committed at HEAD (${worktree.baseSha.slice(0, 8)}; \`git status\` and \`git diff\` start clean — diff parent HEAD via \`git diff ${worktree.parentHeadSha.slice(0, 8)}\`). Edits are auto-sealed on completion; do not \`git reset\` baseline.`
            : worktree.baseSha
              ? `Isolated worktree checkout at HEAD (${worktree.baseSha.slice(0, 8)}; working tree starts clean). Edits are auto-sealed on completion.`
              : undefined
          : undefined;
        const appendedSystemPrompts = [
          ...(agentType?.body ? [agentType.body] : []),
          ...(worktreeProvenanceNote ? [worktreeProvenanceNote] : []),
        ];

        let uncertainStartup = false;
        const spawn = manager.spawn(
          harness,
          {
            retainStartup() {
              uncertainStartup = true;
            },
            authority: token,
            canWakeParent: () => epoch === abortEpoch && !token.signal.aborted,
            fork,
            prompt: params.prompt,
            title,
            cwd: childCwd,
            model,
            reasoningEffort:
              params.reasoning_effort ?? agentType?.reasoningEffort,
            ...(params.reasoning_effort !== undefined
              ? { explicitReasoningEffort: true }
              : {}),
            ...(appendedSystemPrompts.length > 0
              ? { appendSystemPrompt: appendedSystemPrompts }
              : {}),
            tools: childTools,
            toolSources,
            inheritedTools: agentType?.tools === undefined,
            ...(agentType ? { agentTypeName: agentType.name } : {}),
            ...(agentType?.maxTurns !== undefined
              ? { maxTurns: agentType.maxTurns }
              : {}),
            ...(agentType?.timeoutMs !== undefined
              ? { timeoutMs: agentType.timeoutMs }
              : {}),
            ...(params.output_schema !== undefined
              ? { outputSchema: params.output_schema }
              : {}),
            ...(worktree ? { worktree: { ...worktree, repoCwd: cwd } } : {}),
            parent: {
              parentCwd: ctx.cwd,
              writeUsage,
              sessionId: ctx.sessionManager?.getSessionId?.(),
              originEntryId: activeOriginEntryId(ctx),
              projectTrusted,
              inheritedModel: ctx.model
                ? { provider: ctx.model.provider, id: ctx.model.id }
                : undefined,
              inheritedThinkingLevel: pi.getThinkingLevel(),
              modelRegistry: ctx.modelRegistry,
            },
          },
          authorize,
        );

        let snap;
        try {
          snap = await runToolAsync(await getRuntime(), spawn, {
            // Isolated startup owns a checkout even before binding completes.
            // Ordinary children retain the manager's explicit revocation check.
            signal: worktree
              ? signal
                ? AbortSignal.any([signal, token.signal])
                : token.signal
              : signal,
            interruptMessage: "Subagent spawn aborted.",
          });
        } catch (error) {
          if (worktree) {
            const spawnError =
              error instanceof Error ? error.message : String(error);
            const { SubagentToolInterruptedError } = await loadRuntimeModule();
            if (
              uncertainStartup ||
              signal?.aborted ||
              error instanceof SubagentToolInterruptedError
            ) {
              throw new Error(
                `${spawnError}; startup quiescence is unknown; checkout preserved at ${worktree.path} (branch ${worktree.branch})`,
                { cause: error },
              );
            }
            let cleanupWarning: string | undefined;
            let cleanupError: unknown;
            try {
              const cleanup = await reclaimWorktree(cwd, worktree);
              cleanupWarning = formatWorktreeCleanupWarning(
                cleanup,
                worktree.path,
              );
            } catch (failure) {
              cleanupError = failure;
            }
            if (cleanupError) {
              const reason =
                cleanupError instanceof Error
                  ? cleanupError.message
                  : String(cleanupError);
              throw new Error(
                `${spawnError}; worktree cleanup failed: ${reason}; checkout preserved at ${worktree.path}`,
                { cause: error },
              );
            }
            if (cleanupWarning) {
              throw new Error(
                `${spawnError}; worktree cleanup warning: ${cleanupWarning}`,
                { cause: error },
              );
            }
          }
          throw error;
        }
        persistId(snap.id);

        if (params.wait === true) {
          const expectedGeneration = snap.runGeneration ?? 1;
          const waitOutcome = await runToolAsync(
            await getRuntime(),
            manager.waitFor([snap.id], {
              mode: "all",
              onPending: (pending) => {
                onUpdate?.({
                  content: [
                    {
                      type: "text",
                      text: `Waiting for ${pending.join(", ")}...`,
                    },
                  ],
                  details: {
                    op: "wait" as const,
                    spawned: true,
                    id: snap.id,
                    title: snap.title,
                    pending,
                  },
                });
              },
            }),
            {
              signal,
              interruptMessage: `Wait aborted. Subagent ${snap.id} keeps running.`,
            },
          );
          const settledItem = waitOutcome.settled.find(
            (item) =>
              item.id === snap.id &&
              item.generation === expectedGeneration &&
              item.snapshot !== undefined &&
              item.snapshot.status !== "running",
          );
          if (!settledItem?.snapshot) {
            throw new Error(
              `Spawned subagent ${snap.id} (generation ${expectedGeneration}) did not produce a settled snapshot during wait.`,
            );
          }
          resultDelivery.consumeGenerations([
            { id: settledItem.id, generation: settledItem.generation },
          ]);
          return buildWaitToolResult(
            manager,
            {
              mode: waitOutcome.mode,
              pending: waitOutcome.pending,
              settled: [settledItem],
            },
            {
              spawned: true,
              id: settledItem.snapshot.id,
              title: settledItem.snapshot.title,
              cwd: childCwd,
              harness,
              model: settledItem.snapshot.meta.modelLabel,
              ...(agentType ? { agentType: agentType.name } : {}),
              ...(params.output_schema !== undefined
                ? { structured: true }
                : {}),
            },
          );
        }

        return {
          content: [
            {
              type: "text",
              text: buildSubagentSpawnResult({
                id: snap.id,
                title: snap.title,
                harness,
                modelLabel: snap.meta.modelLabel ?? "?",
                cwd: childCwd,
                ...(worktree
                  ? {
                      worktreeBranch: worktree.branch,
                      worktreeMode: worktree.mode,
                    }
                  : {}),
                ...(agentType ? { agentTypeName: agentType.name } : {}),
                ...(childTools ? { tools: childTools } : {}),
                ...(params.output_schema !== undefined
                  ? { structured: true }
                  : {}),
                exitsAfterTurn: ctx.mode === "print" || ctx.mode === "json",
              }),
            },
          ],
          details: {
            op: "spawn" as const,
            ...provenance(snap),
            id: snap.id,
            title: snap.title,
            cwd: childCwd,
            harness,
            model: snap.meta.modelLabel,
            ...(agentType ? { agentType: agentType.name } : {}),
            ...(params.output_schema !== undefined ? { structured: true } : {}),
          },
        };
      }

      if (params.op === "wait") {
        const manager = await getManager();
        const rawIds = params.ids ?? (params.id ? [params.id] : []);
        const ids = [...new Set(rawIds)];
        if (ids.length === 0)
          throw new Error("Provide at least one subagent id.");
        const known = manager.view
          .list()
          .filter((snap) => isModelVisibleOnBranch(snap, ctx))
          .map((snap) => snap.id);
        const unknown = ids.filter((id) => {
          const snap = manager.view.get(id);
          return !snap || !isModelVisibleOnBranch(snap, ctx);
        });
        if (unknown.length > 0) {
          throw new Error(
            `Unknown subagent id(s): ${unknown.join(", ")}. Known: ${known.join(", ") || "none"}.`,
          );
        }

        const waitMode = params.wait_mode ?? "all";
        const waitOutcome = await runToolAsync(
          await getRuntime(),
          manager.waitFor(ids, {
            mode: waitMode,
            onPending: (pending) => {
              onUpdate?.({
                content: [
                  {
                    type: "text",
                    text: `Waiting (${waitMode}) for ${pending.join(", ")}...`,
                  },
                ],
                details: { op: "wait" as const, pending },
              });
            },
          }),
          { signal, interruptMessage: "Wait aborted. Subagents keep running." },
        );

        resultDelivery.consumeGenerations(
          waitOutcome.settled.map((item) => ({
            id: item.id,
            generation: item.generation,
          })),
        );

        return buildWaitToolResult(manager, waitOutcome);
      }

      if (params.op === "cancel") {
        const manager = await getManager();
        const rawIds = params.ids ?? (params.id ? [params.id] : []);
        const ids = [...new Set(rawIds)];
        if (ids.length === 0)
          throw new Error("Provide at least one subagent id.");

        const known = manager.view
          .list()
          .filter((snap) => isModelVisibleOnBranch(snap, ctx))
          .map((snap) => snap.id);
        const unknown = ids.filter((id) => {
          const snap = manager.view.get(id);
          return !snap || !isModelVisibleOnBranch(snap, ctx);
        });
        if (unknown.length > 0) {
          throw new Error(
            `Unknown subagent id(s): ${unknown.join(", ")}. Known: ${known.join(", ") || "none"}.`,
          );
        }

        const report = await runToolAsync(
          await getRuntime(),
          manager.cancel(ids),
          {
            signal,
            interruptMessage: "Subagent cancellation aborted.",
          },
        );

        const lines = report.map((entry) =>
          entry.cancelled
            ? entry.terminationUncertain
              ? `Cancellation requested for ${entry.id} "${entry.title}"; termination is not yet confirmed.`
              : `Cancelled ${entry.id} "${entry.title}".`
            : `${entry.id} "${entry.title}" was already ${entry.status}.`,
        );

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: {
            op: "cancel" as const,
            results: report.map((entry) => ({
              id: entry.id,
              title: entry.title,
              status: entry.status,
              ...(entry.terminationUncertain
                ? { terminationUncertain: true }
                : {}),
            })),
          },
        };
      }

      if (params.op === "send") {
        if (!params.id) throw new Error("Provide a subagent id.");
        const manager = await getManager();
        const snap = manager.view.get(params.id);
        if (!snap || !isModelVisibleOnBranch(snap, ctx)) {
          const known = manager.view
            .list()
            .filter((s) => isModelVisibleOnBranch(s, ctx))
            .map((s) => s.id);
          throw new Error(
            `Unknown subagent id "${params.id}". Known: ${known.join(", ") || "none"}.`,
          );
        }
        const text = (params.text ?? params.prompt ?? "").trim();
        if (!text) throw new Error("Provide a non-empty message.");

        const wasRunning = snap.status === "running";
        await runToolAsync(
          await getRuntime(),
          manager.send(
            params.id,
            text,
            token.authorize,
            () => epoch === abortEpoch && !token.signal.aborted,
          ),
          {
            signal,
            interruptMessage: "Subagent send aborted.",
          },
        );
        resultDelivery.consume([params.id]);

        return {
          content: [
            {
              type: "text",
              text: buildSubagentSendResult({
                id: snap.id,
                title: snap.title,
                wasRunning,
                exitsAfterTurn: ctx.mode === "print" || ctx.mode === "json",
              }),
            },
          ],
          details: {
            op: "send" as const,
            id: snap.id,
            title: snap.title,
            status: manager.view.get(params.id)?.status ?? snap.status,
          },
        };
      }

      if (params.op === "trial") {
        if (params.target !== undefined && params.target !== "parent") {
          throw new Error(
            'op: "trial" evaluates merges against the parent workspace only.',
          );
        }
        if (params.dry_run !== undefined) {
          throw new Error(
            'op: "trial" is already non-mutating on the parent workspace; omit dry_run.',
          );
        }
        const activeTools =
          typeof pi.getActiveTools === "function"
            ? pi.getActiveTools()
            : ["bash", "edit", "write"];
        const trimmedCmd = params.command?.trim();
        if (params.command !== undefined && !trimmedCmd) {
          throw new Error("trial command cannot be empty when provided.");
        }
        if (trimmedCmd) {
          if (
            !activeTools.includes("bash") ||
            (!activeTools.includes("edit") && !activeTools.includes("write"))
          ) {
            throw new Error(
              'agent trial with command requires active "bash" and workspace write ("edit" or "write") authority.',
            );
          }
        }

        // Runs `command` in an ephemeral detached checkout of `treeSha` and always
        // reclaims it once the process has quiesced.
        const runTrialCommand = async (opts: {
          readonly repoRoot: string;
          readonly worktreesDir: string;
          readonly headSha: string;
          readonly subdir?: string;
          readonly treeSha: string;
          readonly label: string;
          readonly command: string;
        }) => {
          token.authorize();
          signal?.throwIfAborted();
          const checkedOut = await checkoutDetachedTrialWorktree({
            repoRoot: opts.repoRoot,
            worktreesDir: opts.worktreesDir,
            treeSha: opts.treeSha,
            parentHeadSha: opts.headSha,
            label: opts.label,
            subdir: opts.subdir,
            disableHooks: !ctx.isProjectTrusted(),
          });
          if (!checkedOut.ok) {
            throw new Error(`Trial checkout failed (${checkedOut.reason}).`);
          }

          let quiescent = true;
          let exitCode: number | undefined;
          let cmdOutputText = "";
          let cmdIsError = false;
          let termination: TrialVerificationRecord["termination"];
          let upstreamTruncated = false;
          let durationMs = 0;
          let sideEffects: string[] = [];
          // Tracked candidate files the command itself rewrote: the run then verified a
          // different tree than the one apply would land, so it earns no verification credit.
          let trackedSideEffectCount = 0;
          let sideEffectsUnverified = false;
          let cleanupWarning: string | undefined;

          try {
            const startedAt = performance.now();
            try {
              token.authorize();
              signal?.throwIfAborted();
              quiescent = false;
              if (typeof ctx.executeTool === "function") {
                const quotedCwd = `'${checkedOut.execCwd.replace(/'/g, "'\\''")}'`;
                const wrappedCommand = `cd -- ${quotedCwd} && (\n${opts.command}\n)`;
                const { outcome, evidence } = await trials.run(
                  ctx,
                  checkedOut.execCwd,
                  wrappedCommand,
                  token.authorize,
                  signal,
                );
                quiescent = evidence?.quiescent === true;
                termination = evidence?.termination;
                cmdIsError = outcome.isError;
                const structured = outcome.result.structuredContent as
                  | {
                      exit_code?: unknown;
                      truncated?: boolean;
                      output?: unknown;
                    }
                  | undefined;
                const details = outcome.result.details as
                  | {
                      exitCode?: unknown;
                      truncation?: { truncated?: boolean };
                    }
                  | undefined;
                const structuredExit = structured?.exit_code;
                const detailsExit = details?.exitCode;
                upstreamTruncated =
                  structured?.truncated === true ||
                  (typeof structured?.output !== "string" &&
                    details?.truncation?.truncated === true);
                exitCode =
                  typeof structuredExit === "number" &&
                  Number.isFinite(structuredExit)
                    ? structuredExit
                    : typeof detailsExit === "number" &&
                        Number.isFinite(detailsExit)
                      ? detailsExit
                      : undefined;
                cmdOutputText = extractToolOutputText(outcome.result) ?? "";
                if (evidence && evidence.code !== exitCode) cmdIsError = true;
                sideEffectsUnverified = !quiescent;
              } else {
                // Fallback for direct unit-test execution contexts without `ctx.executeTool`.
                const direct = await runTrialShell(
                  [pi.getSettings?.().shellCommandPrefix, opts.command]
                    .filter(Boolean)
                    .join("\n"),
                  checkedOut.execCwd,
                  signal,
                  120_000,
                  { shellPath: pi.getSettings?.().shellPath },
                );
                quiescent = direct.quiescent;
                sideEffectsUnverified = !quiescent;
                termination = direct.termination;
                exitCode = direct.code ?? undefined;
                if (direct.code === null) termination ??= "unknown";
                cmdIsError = exitCode !== 0;
                cmdOutputText = direct.output;
              }
            } catch (error) {
              cmdIsError = true;
              if (error instanceof Error && error.name === "AbortError")
                termination = "cancelled";
              if (error instanceof Error && error.name === "TimeoutError")
                termination = "timeout";
              cmdOutputText =
                error instanceof Error ? error.message : String(error);
              // A rejected executor gives no assurance that descendants stopped.
              sideEffectsUnverified = true;
            }
            durationMs = Math.round(performance.now() - startedAt);
            if (signal?.aborted) termination ??= "cancelled";
            const sideStatus = await runGitWithEnv(
              ["status", "--porcelain=v1"],
              checkedOut.worktreePath,
              { timeoutMs: 2_000 },
            );
            const identity = await runGitWithEnv(
              ["--no-replace-objects", "rev-parse", "HEAD", "HEAD^{tree}"],
              checkedOut.worktreePath,
              { timeoutMs: 2_000 },
            );
            const [head, tree] = identity.stdout.trim().split(/\r?\n/u);
            if (
              identity.code !== 0 ||
              head !== checkedOut.commitSha ||
              tree !== opts.treeSha
            )
              sideEffectsUnverified = true;
            if (sideStatus.code !== 0) {
              sideEffectsUnverified = true;
            } else {
              ({ sideEffects, trackedSideEffectCount } =
                summarizeTrialSideEffects(sideStatus.stdout));
            }
          } finally {
            if (quiescent) {
              const cleaned = await cleanupEphemeralTrialWorktree(
                opts.repoRoot,
                checkedOut.worktreePath,
              );
              if (!cleaned.ok) {
                cleanupWarning = `trial checkout preserved at ${checkedOut.worktreePath} (${cleaned.reason})`;
              }
            } else {
              session?.unknownCall(toolCallId);
              cleanupWarning = `trial process termination unknown; checkout preserved at ${checkedOut.worktreePath}`;
            }
          }
          const projection = projectTrialOutput(cmdOutputText);
          cmdOutputText = normalizeTrialPaths(
            cmdOutputText,
            checkedOut.worktreePath,
          );
          const execution = trialExecutionEvidence({
            cmdOutputText,
            cmdIsError,
            exitCode,
            termination,
            upstreamTruncated,
            outputTruncated: projection.truncated,
          });
          return {
            execution,
            projectedOutput: projection.text,
            exitCode,
            cmdIsError,
            cmdOutputText,
            durationMs,
            sideEffects,
            trackedSideEffectCount,
            sideEffectsUnverified,
            cleanupWarning,
          };
        };

        const { findScientificMetric } = await import(
          "../model-info/output-projection.ts"
        );
        const projectTrialOutput = (cmdOutputText: string) => {
          const trimmedOut = cmdOutputText.trim();
          let projectedTrialOut = trimmedOut;
          let trialTruncated = false;
          if (trimmedOut.length > 0) {
            const allLines = trimmedOut.split("\n");
            if (
              allLines.length > 120 ||
              Buffer.byteLength(trimmedOut, "utf8") > 8_192
            ) {
              trialTruncated = true;
              const headCount = Math.min(20, allLines.length);
              const tailStart = Math.max(headCount, allLines.length - 60);
              const diagMid: string[] = [];
              const failNeedleRe =
                /\b(?:error|fail|failed|failing|assertionerror|typeerror|referenceerror|syntaxerror|not\s+ok|panic|exception)\b|^(?:\s*(?:✖|✗|✕|×|FAIL\b|FAILED\b))/iu;
              let lastIncluded = headCount - 1;
              for (
                let li = headCount;
                li < tailStart && diagMid.length < 40;
                li++
              ) {
                const line = allLines[li]!;
                if (!failNeedleRe.test(line) && !findScientificMetric(line)) {
                  continue;
                }
                const hStart = Math.max(headCount, li - 1);
                const hEnd = Math.min(tailStart - 1, li + 2);
                if (hStart > lastIncluded + 1) {
                  diagMid.push(
                    `  [... ${hStart - lastIncluded - 1} passing/intermediate line(s) omitted ...]`,
                  );
                }
                for (
                  let hj = Math.max(hStart, lastIncluded + 1);
                  hj <= hEnd && diagMid.length < 40;
                  hj++
                ) {
                  diagMid.push(allLines[hj]!);
                  lastIncluded = hj;
                }
              }
              if (tailStart > lastIncluded + 1) {
                diagMid.push(
                  `  [... ${tailStart - lastIncluded - 1} line(s) omitted ...]`,
                );
              }
              const stitched = [
                ...allLines.slice(0, headCount),
                ...diagMid,
                ...allLines.slice(tailStart),
              ].join("\n");
              const bounded = truncateHead(stitched, {
                maxBytes: 8_192,
                maxLines: 140,
              });
              projectedTrialOut = bounded.content;
            }
          }
          return {
            truncated: trialTruncated,
            text: projectedTrialOut
              ? `\n\nCommand output:\n${projectedTrialOut}${trialTruncated ? "\n[... trial output bounded ...]" : ""}`
              : "",
          };
        };

        const formatTrialNotes = (
          verifiedEvidence: ReturnType<
            typeof evaluateTrialOutcome
          >["verifiedEvidence"],
          run: Awaited<ReturnType<typeof runTrialCommand>>,
        ) => {
          const anomalyNote = verifiedEvidence?.anomalyNotice
            ? `\n${verifiedEvidence.anomalyNotice}`
            : "";
          const sideNote =
            run.sideEffects.length > 0
              ? `\nSandbox side-effect files: ${run.sideEffects.map(trialJson).join(", ")}`
              : "";
          const evidenceNote = run.sideEffectsUnverified
            ? "\nTrial checkout identity or side effects unconfirmed. No Apply verification credit."
            : run.execution.upstreamTruncated
              ? "\nExecutor output incomplete. No Apply verification credit."
              : "";
          const warnNote = run.cleanupWarning
            ? `\nWarning: ${run.cleanupWarning}`
            : "";
          return `\n${formatTrialExecution(run.execution)}${anomalyNote}${evidenceNote}${sideNote}${warnNote}`;
        };

        const summarizeTrialVerification = (
          command: string,
          verificationStatus: VerificationOutcome,
          verifiedEvidence: ReturnType<
            typeof evaluateTrialOutcome
          >["verifiedEvidence"],
          run: Awaited<ReturnType<typeof runTrialCommand>>,
          metrics: readonly string[],
        ) => ({
          ...run.execution,
          ...(run.sideEffectsUnverified ||
          verifiedEvidence?.executionInconclusive
            ? { executionInconclusive: true }
            : {}),
          status: verificationStatus,
          command,
          ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
          durationMs: run.durationMs,
          ...(verifiedEvidence?.counts
            ? { counts: verifiedEvidence.counts }
            : {}),
          ...(verifiedEvidence?.failingCases.length
            ? { failingCases: verifiedEvidence.failingCases.slice(0, 5) }
            : {}),
          ...(metrics.length > 0 ? { metrics } : {}),
        });

        if (!params.id) {
          // Baseline: measure `command` on the unpatched live parent snapshot so later
          // candidate trials on the same parent tree can be paired against it.
          if (!trimmedCmd) {
            throw new Error(
              'op: "trial" needs id (candidate) or command (baseline of the unpatched parent snapshot).',
            );
          }
          if (
            params.paths !== undefined ||
            params.hunks !== undefined ||
            params.generation !== undefined
          ) {
            throw new Error(
              "paths/hunks/generation select a candidate; a baseline trial takes only command.",
            );
          }
          token.authorize();
          const snap = await captureWorkspaceSnapshotTree({ cwd: ctx.cwd });
          if (!snap.ok) {
            throw new Error(
              `op: "trial" baseline requires a Git workspace: ${snap.reason}`,
            );
          }
          const run = await runTrialCommand({
            repoRoot: snap.repoRoot,
            worktreesDir: snap.worktreesDir,
            headSha: snap.headSha,
            subdir: snap.subdir,
            treeSha: snap.treeSha,
            label: "baseline",
            command: trimmedCmd,
          });
          const { verifiedEvidence, verificationStatus } = evaluateTrialOutcome(
            trimmedCmd,
            run,
          );
          const metrics = extractTrialMetricLines(run.cmdOutputText);
          const baselineKey = computeBaselineReceipt(
            snap.treeSha,
            snap.subdir,
            trimmedCmd,
          );
          recordTrialVerification({
            receipt: baselineKey,
            subagentId: "parent",
            generation: 0,
            command: trimmedCmd,
            ...run.execution,
            status: verificationStatus,
            ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
            durationMs: run.durationMs,
            ...(verifiedEvidence?.counts
              ? { counts: verifiedEvidence.counts }
              : {}),
            failingCases: verifiedEvidence?.failingCases.slice(0, 3) ?? [],
            touchedFileCount: 0,
            sideEffectCount: run.sideEffects.length,
            trackedSideEffectCount: run.trackedSideEffectCount,
            ...(run.sideEffectsUnverified
              ? { sideEffectsUnverified: true }
              : {}),
            ...(run.sideEffectsUnverified ||
            verifiedEvidence?.executionInconclusive
              ? { executionInconclusive: true }
              : {}),
            recordedAt: Date.now(),
            baseTreeSha: snap.treeSha,
            ...(snap.subdir ? { subdir: snap.subdir } : {}),
            metrics,
          });
          const metricSection =
            metrics.length > 0 ? `\nMetrics:\n${metrics.join("\n")}` : "";
          return {
            content: [
              {
                type: "text",
                text: `Baseline trial [${verificationStatus.toUpperCase()}] on unpatched parent snapshot ${snap.treeSha.slice(0, 12)} · exit=${run.exitCode ?? "unknown"} · ${run.durationMs}ms. Later candidate trials of the same command on this parent snapshot are paired with it.${formatTrialNotes(verifiedEvidence, run)}${metricSection}${run.projectedOutput}`,
              },
            ],
            details: {
              op: "trial" as const,
              baseline: true as const,
              baseTree: snap.treeSha,
              baselineKey,
              verification: summarizeTrialVerification(
                trimmedCmd,
                verificationStatus,
                verifiedEvidence,
                run,
                metrics,
              ),
              ...(run.sideEffects.length > 0
                ? { trialSideEffectFiles: run.sideEffects }
                : {}),
              ...(run.cleanupWarning
                ? { cleanupWarning: run.cleanupWarning }
                : {}),
            },
          };
        }

        if (params.paths !== undefined && params.paths.length === 0) {
          throw new Error("paths filter cannot be empty when provided.");
        }
        if (params.hunks !== undefined && params.hunks.length === 0) {
          throw new Error("hunks filter cannot be empty when provided.");
        }

        const resolved = await resolveVerifiedHandoffArtifact(
          ctx,
          { id: params.id, generation: params.generation },
          signal,
        );
        if (!resolved.ok) {
          throw new Error(resolved.reason);
        }
        if (resolved.artifact.changedFiles === 0 || !resolved.artifact.patch) {
          throw new Error(
            `Subagent ${params.id} (generation ${resolved.generation}) produced 0 file changes; nothing to trial.`,
          );
        }

        const parentSessionId = ctx.sessionManager?.getSessionId?.() ?? "";
        const prep = await prepareCounterfactualTrial({
          patchText: resolved.artifact.patch,
          targetCwd: ctx.cwd,
          parentSessionId,
          subagentId: params.id,
          generation: resolved.generation,
          artifactDigest: resolved.artifactDigest,
          paths: params.paths,
          hunks: params.hunks,
          signal,
        });
        if (!prep.ok) {
          const conflictBlock = prep.conflicts
            ? `\n\nGit 3-way conflict details:\n${prep.conflicts}`
            : "";
          throw new Error(
            `Counterfactual trial of ${params.id} (gen ${resolved.generation}) could not merge cleanly: ${prep.reason}${conflictBlock}`,
          );
        }

        const applyInstruction = `Apply with CAS: agent(${trialJson({
          op: "apply",
          id: params.id,
          generation: resolved.generation,
          paths: params.paths,
          hunks: params.hunks,
          expect: prep.receipt,
        })})`;
        if (!trimmedCmd) {
          return {
            content: [
              {
                type: "text",
                text: `Counterfactual 3-way merge trial clean for ${params.id} (gen ${resolved.generation}): ${prep.touchedPaths.length} file(s) (${prep.touchedPaths.map(trialJson).join(", ")}), ${prep.selectedHunks.length} hunk(s).\nReceipt: ${prep.receipt}\n${applyInstruction}`,
              },
            ],
            details: {
              op: "trial" as const,
              id: params.id,
              generation: resolved.generation,
              merge: "clean" as const,
              baseTree: prep.baseTreeSha,
              mergedTree: prep.mergedTreeSha,
              touchedPaths: prep.touchedPaths,
              selectedHunks: prep.selectedHunks,
              receipt: prep.receipt,
            },
          };
        }

        const run = await runTrialCommand({
          repoRoot: prep.repoRoot,
          worktreesDir: prep.worktreesDir,
          headSha: prep.headSha,
          subdir: prep.subdir,
          treeSha: prep.mergedTreeSha,
          label: params.id,
          command: trimmedCmd,
        });
        const { exitCode, durationMs, sideEffects, cleanupWarning } = run;
        const { verifiedEvidence, verificationStatus, pipelineVerified } =
          evaluateTrialOutcome(trimmedCmd, run);
        const metrics = extractTrialMetricLines(run.cmdOutputText);
        const trialRecord = recordTrialVerification({
          receipt: prep.receipt,
          subagentId: params.id,
          generation: resolved.generation,
          command: trimmedCmd,
          ...run.execution,
          status: verificationStatus,
          ...(pipelineVerified ? { pipelineVerified: true } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          durationMs,
          ...(verifiedEvidence?.counts
            ? { counts: verifiedEvidence.counts }
            : {}),
          failingCases: verifiedEvidence?.failingCases.slice(0, 3) ?? [],
          touchedFileCount: prep.touchedPaths.length,
          sideEffectCount: sideEffects.length,
          ...(run.sideEffectsUnverified ||
          verifiedEvidence?.executionInconclusive
            ? { executionInconclusive: true }
            : {}),
          trackedSideEffectCount: run.trackedSideEffectCount,
          ...(run.sideEffectsUnverified
            ? { sideEffectsUnverified: true as const }
            : {}),
          recordedAt: Date.now(),
          baseTreeSha: prep.baseTreeSha,
          artifactDigest: resolved.artifactDigest,
          mergedTreeSha: prep.mergedTreeSha,
          selectedHunks: prep.selectedHunks,
          selectedPaths: prep.touchedPaths,
          selectionComplete: prep.selectionComplete,
          fullSelection: prep.fullSelection,
          ...(prep.subdir ? { subdir: prep.subdir } : {}),
          metrics,
        });
        const baselineKey = computeBaselineReceipt(
          prep.baseTreeSha,
          prep.subdir,
          trimmedCmd,
        );
        const baseline = trialRecordByReceipt.get(
          trialMeasurementKey(baselineKey, trimmedCmd, prep.subdir),
        );
        const compareSection = formatTrialComparison(
          trialRecordByReceipt.values(),
          trimmedCmd,
          prep.baseTreeSha,
          prep.subdir ?? "",
          trialRecord,
        );
        const applyHint =
          verificationStatus === "passed"
            ? `\n${applyInstruction}`
            : "\nParent workspace remains untouched (0 files modified).";
        const baselineHint =
          !baseline && verificationStatus !== "passed"
            ? '\nBaseline unmeasured for this parent snapshot: agent({ op: "trial", command }).'
            : "";

        return {
          content: [
            {
              type: "text",
              text: `Counterfactual trial [${verificationStatus.toUpperCase()}] for ${params.id} (gen ${resolved.generation}) · exit=${exitCode ?? "unknown"} · ${durationMs}ms · ${prep.touchedPaths.length} file(s) (${prep.touchedPaths.map(trialJson).join(", ")}), ${prep.selectedHunks.length} hunk(s).\nReceipt: ${prep.receipt}${formatTrialNotes(verifiedEvidence, run)}${compareSection}${applyHint}${baselineHint}${run.projectedOutput}`,
            },
          ],
          details: {
            op: "trial" as const,
            id: params.id,
            generation: resolved.generation,
            merge: "clean" as const,
            verification: {
              ...summarizeTrialVerification(
                trimmedCmd,
                verificationStatus,
                verifiedEvidence,
                run,
                metrics,
              ),
              ...(baseline
                ? {
                    baseline: {
                      status: baseline.status,
                      termination: baseline.termination,
                      failureIdentity: baseline.failureIdentity,
                      failingCases: baseline.failingCases,
                      outputDigest: baseline.outputDigest,
                      outputTruncated: baseline.outputTruncated,
                      ...(baseline.exitCode !== undefined
                        ? { exitCode: baseline.exitCode }
                        : {}),
                      durationMs: baseline.durationMs,
                      ...(baseline.counts ? { counts: baseline.counts } : {}),
                      metrics: baseline.metrics ?? [],
                    },
                  }
                : {}),
            },
            baseTree: prep.baseTreeSha,
            mergedTree: prep.mergedTreeSha,
            touchedPaths: prep.touchedPaths,
            selectedHunks: prep.selectedHunks,
            receipt: prep.receipt,
            ...(sideEffects.length > 0
              ? { trialSideEffectFiles: sideEffects }
              : {}),
            ...(cleanupWarning ? { cleanupWarning } : {}),
          },
        };
      }

      if (params.op === "apply") {
        if (!params.id) {
          throw new Error(
            'Provide a source subagent id for op: "apply" (e.g. agent({ op: "apply", id: "sa-1" })).',
          );
        }
        if (params.expect !== undefined) {
          if (params.target !== undefined && params.target !== "parent") {
            throw new Error(
              "expect is only supported when applying onto the parent workspace.",
            );
          }
          if (!/^trial:[0-9a-f]{32}$/u.test(params.expect.trim())) {
            throw new Error(
              `Invalid trial receipt format "${params.expect}"; expected "trial:<32-hex>" returned by agent({ op: "trial", ... }).`,
            );
          }
        }
        if (!params.dry_run) {
          const activeTools =
            typeof pi.getActiveTools === "function"
              ? pi.getActiveTools()
              : ["edit", "write"];
          if (!activeTools.includes("edit") && !activeTools.includes("write")) {
            throw new Error(
              'agent apply requires active workspace write authority ("edit" or "write" tool); pass dry_run: true to preflight read-only.',
            );
          }
        }
        if (params.paths !== undefined && params.paths.length === 0) {
          throw new Error("paths filter cannot be empty when provided.");
        }
        if (params.hunks !== undefined && params.hunks.length === 0) {
          throw new Error("hunks filter cannot be empty when provided.");
        }
        const resolved = await resolveVerifiedHandoffArtifact(
          ctx,
          { id: params.id, generation: params.generation },
          signal,
        );
        if (!resolved.ok) {
          throw new Error(resolved.reason);
        }
        if (resolved.artifact.changedFiles === 0 || !resolved.artifact.patch) {
          return {
            content: [
              {
                type: "text",
                text: `Subagent ${params.id} (generation ${resolved.generation}) produced 0 file changes; nothing to apply.`,
              },
            ],
            details: {
              op: "apply" as const,
              id: params.id,
              generation: resolved.generation,
              applied: false,
              dryRun: Boolean(params.dry_run),
              touchedPaths: [] as string[],
            },
          };
        }

        let targetCwd = ctx.cwd;
        let targetLabel = "parent workspace";
        if (params.target !== undefined && params.target !== "parent") {
          if (params.target === params.id) {
            throw new Error(
              `Cannot apply subagent "${params.id}" onto itself.`,
            );
          }
          const manager = await getManager();
          const targetSnap = manager.view.get(params.target);
          if (!targetSnap || !isModelVisibleOnBranch(targetSnap, ctx)) {
            throw new Error(
              `Unknown target subagent id "${params.target}" on active branch.`,
            );
          }
          if (
            targetSnap.status === "running" ||
            targetSnap.executionUncertain ||
            manager.view.isBusy?.(params.target)
          ) {
            throw new Error(
              `Target subagent "${params.target}" is currently active or has uncertain termination; wait until settled before applying changes into its checkout.`,
            );
          }
          if (!targetSnap.worktreePath) {
            throw new Error(
              `Target subagent "${params.target}" does not have an isolated worktree/snapshot checkout.`,
            );
          }
          targetCwd = targetSnap.worktreePath;
          targetLabel = `subagent ${targetSnap.id} checkout`;
        }

        const applied = await applyWorkspaceHandoff({
          authorize: token.authorize,
          patchText: resolved.artifact.patch,
          targetCwd,
          paths: params.paths,
          hunks: params.hunks,
          dryRun: params.dry_run,
          ...(params.expect !== undefined
            ? {
                expect: {
                  receipt: params.expect.trim(),
                  parentSessionId: ctx.sessionManager?.getSessionId?.() ?? "",
                  subagentId: params.id,
                  generation: resolved.generation,
                  artifactDigest: resolved.artifactDigest,
                },
              }
            : {}),
          signal,
        });
        if (!applied.ok) {
          const conflictDetail = applied.conflicts
            ? `\n\nGit 3-way conflict details:\n${applied.conflicts}`
            : "";
          throw new Error(
            `Could not cleanly fuse ${params.id} (gen ${resolved.generation}) into ${targetLabel}: ${applied.reason}${conflictDetail}`,
          );
        }

        const verb = applied.dryRun
          ? "Preflight 3-way check passed (dry_run=true, 0 files modified)"
          : "Applied 3-way fused changes";
        const verifiedTrialRecord = resolveVerifiedTrialForApply(
          trialRecordByReceipt,
          {
            dryRun: applied.dryRun,
            expect: params.expect,
            target: params.target,
          },
        );
        const verifiedTrialCommand = verifiedTrialRecord?.command;
        const casCountNote = verifiedTrialRecord?.counts
          ? `, ${verifiedTrialRecord.counts.passed} passed/${verifiedTrialRecord.counts.failed} failed`
          : "";
        const withheldReason =
          !verifiedTrialRecord && !applied.dryRun && params.expect
            ? resolveTrialApplyBlocker(
                trialRecordByReceipt,
                params.expect.trim(),
              )
            : undefined;
        const casNote = verifiedTrialCommand
          ? ` (CAS-verified in trial via \`${verifiedTrialCommand}\`${casCountNote}, ${verifiedTrialRecord!.durationMs}ms)`
          : withheldReason
            ? ` (trial verification credit withheld: ${withheldReason}; re-verify)`
            : "";
        return {
          content: [
            {
              type: "text",
              text: `${verb} from ${params.id} (gen ${resolved.generation}) into ${targetLabel}: ${applied.touchedPaths.length} file(s) (${applied.touchedPaths.map(trialJson).join(", ")}), ${applied.selectedHunks.length} hunk(s)${casNote}.`,
            },
          ],
          details: {
            op: "apply" as const,
            id: params.id,
            generation: resolved.generation,
            target: params.target ?? "parent",
            applied: !applied.dryRun,
            dryRun: applied.dryRun,
            ...(applied.repoRoot ? { repoRoot: applied.repoRoot } : {}),
            touchedPaths: applied.touchedPaths,
            selectedHunks: applied.selectedHunks,
            ...(verifiedTrialCommand ? { verifiedTrialCommand } : {}),
            ...(verifiedTrialRecord
              ? {
                  verifiedTrialEvidence: {
                    command: verifiedTrialRecord.command,
                    status: verifiedTrialRecord.status,
                    durationMs: verifiedTrialRecord.durationMs,
                    ...(verifiedTrialRecord.counts
                      ? { counts: verifiedTrialRecord.counts }
                      : {}),
                  },
                }
              : {}),
          },
        };
      }

      // op === "check"
      if (params.view === "roles") {
        if (
          params.id !== undefined ||
          params.generation !== undefined ||
          params.evidence !== undefined
        ) {
          throw new Error(
            'view: "roles" cannot be combined with id, generation, or evidence; pass optional offset only.',
          );
        }
        const projectTrusted = ctx.isProjectTrusted();
        const availableModels = ctx.modelRegistry?.getAvailable?.() ?? [];
        const directory = buildRoleDirectory({
          agentTypes: agentTypeList,
          roleModels: loadSetupConfig().subagents.roleModels,
          availableModels,
          currentModel: ctx.model
            ? { provider: ctx.model.provider, id: ctx.model.id }
            : undefined,
          currentThinkingLevel:
            typeof pi.getThinkingLevel === "function"
              ? pi.getThinkingLevel()
              : "off",
          parentActiveTools:
            typeof pi.getActiveTools === "function"
              ? pi.getActiveTools()
              : ["read", "bash", "edit", "write", "grep", "find", "ls"],
          availableTools:
            typeof pi.getAllTools === "function" ? pi.getAllTools() : undefined,
          cwd: ctx.cwd,
          projectTrusted,
          offset: params.offset,
        });
        return {
          content: [{ type: "text", text: formatRoleDirectory(directory) }],
          details: {
            op: "check" as const,
            view: "roles" as const,
            ...directory,
          },
        };
      }
      if (params.view === "models") {
        if (
          params.id !== undefined ||
          params.generation !== undefined ||
          params.evidence !== undefined
        ) {
          throw new Error(
            'view: "models" cannot be combined with id, generation, or evidence; pass optional offset only.',
          );
        }
        const availableModels = ctx.modelRegistry?.getAvailable?.() ?? [];
        const palette = buildModelPalette({
          availableModels,
          currentModel: ctx.model
            ? { provider: ctx.model.provider, id: ctx.model.id }
            : undefined,
          currentThinkingLevel:
            typeof pi.getThinkingLevel === "function"
              ? pi.getThinkingLevel()
              : "off",
          roleModels: loadSetupConfig().subagents.roleModels,
          offset: params.offset,
        });
        return {
          content: [{ type: "text", text: formatModelPalette(palette) }],
          details: {
            op: "check" as const,
            view: "models" as const,
            ...palette,
          },
        };
      }
      if (params.id === undefined) {
        if (
          params.generation !== undefined ||
          params.evidence !== undefined ||
          params.offset !== undefined
        ) {
          throw new Error(
            'Evidence reads require a subagent id; call agent({ op: "check" }) without an id to list subagent ids.',
          );
        }
        const manager = await getManager();
        const subs = manager.view
          .list()
          .filter((snap) => isModelVisibleOnBranch(snap, ctx));
        const text =
          subs.length === 0
            ? "No subagents."
            : subs.map((snap) => describeSubagent(snap)).join("\n");
        return {
          content: [{ type: "text", text }],
          details: {
            op: "check" as const,
            subagents: subs.map((snap) => ({
              id: snap.id,
              title: snap.title,
              harness: snap.backend,
              status: snap.status,
            })),
          },
        };
      }
      if (
        params.generation !== undefined ||
        params.evidence !== undefined ||
        params.offset !== undefined
      ) {
        const evidence = await queryDirectEvidence(
          ctx,
          { ...params, id: params.id },
          signal,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(evidence) }],
          details: evidence,
        };
      }
      const manager = await getManager();
      const snap = manager.view.get(params.id);
      if (!snap || !isModelVisibleOnBranch(snap, ctx)) {
        const known = manager.view
          .list()
          .filter((s) => isModelVisibleOnBranch(s, ctx))
          .map((s) => s.id);
        throw new Error(
          `Unknown subagent id "${params.id}". Known: ${known.join(", ") || "none"}.`,
        );
      }

      let text = `${describeSubagent(snap)}\nTurns: ${snap.turns}`;
      if (snap.errorText) text += `\nError: ${snap.errorText}`;
      if (snap.evidence?.handoff) {
        text += `\n\n${formatWorkspaceHandoffHeader(
          snap.id,
          snap.completionGeneration ?? snap.runGeneration ?? 1,
          snap.evidence.handoff,
        )}`;
      }

      const output = latestText(snap);
      if (output) {
        const preview = truncateHead(output, { maxBytes: 2048, maxLines: 20 });
        text += `\n\nLatest output:\n${preview.content}`;
        if (preview.truncated) text += "\n[...]";
      } else if (snap.status === "running") {
        text += "\n\n(no text output yet)";
      }

      if (snap.status !== "running" && resultDelivery.hasPending(snap.id)) {
        const exitsAfterTurn = ctx.mode === "print" || ctx.mode === "json";
        text += exitsAfterTurn
          ? `\n\nNote: 20-line preview only (unconsumed); call agent({ op: "wait", ids: ["${snap.id}"] }) before your final answer.`
          : `\n\nNote: 20-line preview only (unconsumed); full result auto-delivers when your turn ends unless collected via wait.`;
      }

      const completion = subagentCompletion(snap);
      return {
        content: [
          {
            type: "text",
            text: `${text}\n\n${delegationCompletionText(completion)}`,
          },
        ],
        details: {
          op: "check" as const,
          id: snap.id,
          status: snap.status,
          turns: snap.turns,
          ...provenance(snap),
          completion,
        },
      };
    },
    renderCall(args, theme) {
      if (!args || args.op === "spawn") {
        return new Text("");
      }
      return new Text(theme.fg("toolTitle", `agent ${args.op}`), 0, 0);
    },
    renderResult(result, { expanded, isPartial }, theme) {
      const first = result.content[0];
      const content = first?.type === "text" ? first.text : "(no output)";
      const details = result.details as
        | (SpawnResultDetails &
            WaitResultDetails & {
              op?: string;
              pending?: string[];
            })
        | undefined;
      if (isPartial) {
        const pending = details?.pending?.length;
        return new Text(
          theme.fg(
            "warning",
            pending
              ? `\u273b Waiting for ${pending} subagent${pending === 1 ? "" : "s"} to finish`
              : content,
          ),
          0,
          0,
        );
      }
      if (details?.op === "wait") {
        return renderWaitResult(
          content,
          details,
          expanded || getResultDisplay() === "full",
          theme,
        );
      }
      if (details?.op === "spawn" && details.id) {
        const meta = [details.harness, details.model]
          .filter(Boolean)
          .join(" \u00b7 ");
        return new Text(
          `${theme.fg("toolTitle", "Spawned")}  ${theme.bold(details.title ?? details.id)} ${theme.fg("dim", meta)}`,
          0,
          0,
        );
      }
      return new Text(content, 0, 0);
    },
  });

  const registerAgentTool = () => pi.registerTool(agentTool);
  registerAgentTool();

  // --- Result message rendering ------------------------------------------

  pi.registerMessageRenderer(
    "subagent-result",
    (message, { expanded }, theme) => {
      const content =
        typeof message.content === "string" ? message.content : "";
      return renderSubagentResult(
        content,
        (message.details ?? {}) as SubagentResultDetails,
        expanded,
        getResultDisplay(),
        theme,
      );
    },
  );

  pi.registerEntryRenderer<SubagentResultEntryData>(
    "subagent-result",
    (entry, { expanded }, theme) =>
      renderSubagentResult(
        entry.data?.content ?? "",
        entry.data?.details ?? {},
        expanded,
        getResultDisplay(),
        theme,
      ),
  );

  pi.registerEntryRenderer<SubagentFinishedData>(
    "subagent-finished",
    (entry, _options, theme) => {
      const data = entry.data;
      const failed = data?.status === "error";
      const icon = failed ? theme.fg("error", "x") : theme.fg("success", "✓");
      return new Text(
        `${icon} ${theme.fg("accent", data?.title ?? "?")}` +
          theme.fg(
            "dim",
            ` ${failed ? "failed" : "finished"} · ${data?.elapsed ?? "?"}`,
          ),
        1,
        0,
      );
    },
  );

  pi.registerEntryRenderer<BtwResultData>(
    "btw-result",
    (entry, { expanded }, theme) => {
      const data = entry.data;
      const failed = data?.status === "error";
      const icon = failed ? theme.fg("error", "x") : theme.fg("success", "✓");
      const header =
        `${icon} ` +
        theme.fg("accent", theme.bold(`by the way · ${data?.title ?? "?"}`)) +
        theme.fg(
          "muted",
          ` · ${failed ? "failed" : "answered"} · ${data?.id ?? "?"}`,
        );
      const body = [
        data?.errorText ? `Error: ${data.errorText}` : "",
        data?.answer ?? "(no answer)",
      ]
        .filter(Boolean)
        .join("\n\n");

      if (expanded || getResultDisplay() === "full") {
        const md = new Markdown(body, 0, 0, getMarkdownTheme());
        const container = new Text(header, 0, 0);
        return {
          render: (width: number) => [
            ...container.render(width),
            ...md.render(width),
          ],
          invalidate: () => {
            container.invalidate();
            md.invalidate();
          },
        };
      }

      const lines = body.split("\n");
      let text = header;
      for (const line of lines.slice(0, 8))
        text += `\n${theme.fg("toolOutput", line)}`;
      if (lines.length > 8)
        text += `\n${theme.fg("dim", `... (${keyHint("app.tools.expand", "to expand")})`)}`;
      return new Text(text, 0, 0);
    },
  );

  // --- Commands -----------------------------------------------------------

  const runByTheWay = async (rawArgs: string, ctx: ExtensionCommandContext) => {
    if (ctx.mode !== "tui") {
      if (ctx.hasUI)
        ctx.ui.notify("by the way is only available in the TUI", "error");
      return;
    }

    let prompt = rawArgs.trim();
    const contextual = /^--inherit(?:\s|$)/.test(prompt);
    if (!contextual && prompt.startsWith("--inherit")) {
      ctx.ui.notify(
        "Usage: /btw --inherit <question> (read-only) or /btw -- <literal question>",
        "error",
      );
      return;
    }
    if (contextual) prompt = prompt.slice("--inherit".length).trimStart();
    prompt = prompt.replace(/^--(?:\s+|$)/, "");
    if (!prompt) {
      const input = await ctx.ui.input("by the way", "Ask a one-off question…");
      prompt = input?.trim() ?? "";
      if (!prompt) return;
    }

    let manager: SubagentManagerShape;
    let snap: SubagentSnapshot;
    try {
      ({ manager, snap } = await spawnBtw(
        prompt,
        prepareBtw(ctx, contextual ? prompt : undefined),
      ));
    } catch (error) {
      ctx.ui.notify(
        error instanceof Error ? error.message : String(error),
        "error",
      );
      return;
    }
    const { openSubagentTakeover } = await import("./src/ui/takeover.ts");
    await openSubagentTakeover(ctx, manager.view, snap.id, {
      badge: forkLabel(snap) || "by the way",
    });
  };

  pi.registerCommand("explore", {
    description:
      "Explore a topic along two or three read-only paths using current context.",
    handler: async (args, ctx) => {
      try {
        const result = await explore(parseExplore(args), ctx);
        const { started, failed } = result;
        ctx.ui.notify(
          [
            `Explore · started ${started.length}/${started.length + failed.length} · read-only · inherited ${result.inheritedContextTokens} tokens at ${result.forkEntryId}`,
            ...started.map(({ index, id }) => `${"ABC"[index]}: ${id}`),
            ...failed.map(
              ({ index, error }) => `${"ABC"[index]} failed: ${error}`,
            ),
          ].join("\n"),
          failed.length ? (started.length ? "warning" : "error") : "info",
        );
      } catch (error) {
        ctx.ui.notify(
          error instanceof Error ? error.message : String(error),
          "error",
        );
      }
    },
  });

  pi.registerCommand("btw", {
    description:
      "Ask a side question. Use --inherit for read-only conversation context.",
    handler: runByTheWay,
  });

  pi.registerCommand("subagents", {
    description: "List, inspect, and take over subagents",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        if (ctx.hasUI)
          ctx.ui.notify(
            "Subagent takeover is only available in the TUI",
            "error",
          );
        return;
      }
      const manager = await getManager();
      if (
        manager.view.size() === 0 &&
        !manager.view.childExecutionAdmission?.()?.enabled
      ) {
        ctx.ui.notify(
          "No subagents yet. The agent spawns them with agent.",
          "info",
        );
        return;
      }
      await openDashboard(ctx);
    },
  });
}
