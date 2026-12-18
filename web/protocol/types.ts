import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isForkSnapshotToolBoundary, readForkSnapshotBoundary, WEB_SESSION_FORK_SNAPSHOT, type WebSessionForkWorktree } from "./session-fork.ts";
import type { WebAppearancePreference } from "../../extensions/shared/setup-config.ts";
export type { WebAppearancePreference } from "../../extensions/shared/setup-config.ts";
import { readTurnTiming, WEB_TURN_TIMING_ENTRY } from "./turn-timing.ts";
import { readTurnChangesDetail, summarizeTurnChanges, WEB_TURN_CHANGES_ENTRY, type WebTurnChanges } from "./turn-changes.ts";
import { WEB_COMMAND_INPUT, WEB_COMMAND_FEEDBACK, WEB_COMMAND_HANDLED } from "../../extensions/shared/web-command-feedback.ts";
import type { WebCapabilitySnapshot } from "../../extensions/shared/web-observer-registry.ts";
import type { WebActiveTurn, WebThinkingProjection, WebSessionExecution } from "../runtime/types.ts";
import type { MyPiSetupConfig, ReasoningLevel } from "../../extensions/shared/setup-config.ts";
import { bashReceipt, projectEvidenceArguments, isEvidenceTool, type LiveToolEvidence } from "./evidence.ts";
import { readNativeSearchEvidence, type NativeSearchActivity } from "../../extensions/web-search/native.ts";
import { projectToolArguments } from "../../extensions/shared/tool-arguments.ts";
import type { TranscriptItem } from "../../extensions/subagents/src/domain.ts";

export const WEB_PROTOCOL_VERSION = 1;
export const WEB_MAX_EVENTS = 200;
export const WEB_MAX_EVENT_BYTES = 64 * 1024;
export const WEB_MAX_TEXT = 12_000;
export const WEB_PROMPT_MAX_TEXT_LENGTH = 12_000;
export const WEB_MAX_SESSION_PREVIEW = 500;
const WEB_MAX_METADATA_TEXT = 500;
export const WEB_MAX_ENTRIES = 250;
export const WEB_MAX_PROMPT_HISTORY_PAGE = 100;
export const WEB_MAX_PROMPT_PREVIEW_CHARS = 240;
export const WEB_MAX_MESSAGE_PARTS = 64;
export const WEB_MAX_SESSIONS = 500;
export const WEB_MAX_WORKSPACES = 250;
export const WEB_MAX_MODELS = 250;
export const WEB_MAX_ARCHIVED_SESSION_PAGE = 50;
export const WEB_MAX_ARCHIVED_SESSION_QUERY = 160;
/** Client-safe transcript search query cap (shared by host search and UI inputs). */
export const WEB_TRANSCRIPT_SEARCH_MAX_QUERY_CHARACTERS = 200;
export const WEB_MAX_ARCHIVED_SESSION_CURSOR = 512;
export const WEB_MAX_ARCHIVED_SESSION_SCAN = 5_000;
export const WEB_MAX_ARCHIVED_SESSION_CWD = 4_096;
export const WEB_MAX_MODEL_SEARCH_RESULTS = 50;
export const WEB_MAX_MODEL_SEARCH_BYTES = 64 * 1024;
export const WEB_MAX_MODEL_QUERY = 200;
export const WEB_MAX_COMMANDS = 250;
export const WEB_MAX_COMMAND_BYTES = 64 * 1024;
export const WEB_MAX_COMMAND_NAME = 160;
export const WEB_MAX_COMMAND_DESCRIPTION = 500;
export const WEB_PROMPT_IMAGE_MAX_COUNT = 8;
export const WEB_PROMPT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const WEB_PROMPT_IMAGE_MAX_BASE64_CHARS = 4 * Math.ceil(WEB_PROMPT_IMAGE_MAX_BYTES / 3);
export const WEB_PROMPT_IMAGE_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

export type WebPromptDelivery =
  | { streamingBehavior: "followUp"; expectedTurnCommandId?: never; retryEntryId?: string }
  | { streamingBehavior: "steer"; expectedTurnCommandId: string; retryEntryId?: never };

export interface WebPromptIdentity {
  commandId: string;
  sessionId: string;
  sessionPath: string;
}

/** "held" and "blocked" refer to the Host's volatile compaction queue. */
export type WebPromptAdmissionState = "held" | "blocked" | "accepted" | "discarded" | "unknown";

export interface WebPromptQueueEvidence extends WebPromptIdentity {
  state: Exclude<WebPromptAdmissionState, "unknown">;
}

export type WebPromptQueueAction =
  | { action: "retry" | "clear"; commandId?: never }
  | { action: "discard"; commandId: string };
export const WEB_MAX_GIT_REVIEW_FILES = 200;
export const WEB_MAX_GIT_REVIEW_DIFF_BYTES = 3 * 1024 * 1024;
export const WEB_MAX_SELECTED_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
export const WEB_MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
export const WEB_MAX_THINKING_LEVEL = 500;
export const WEB_MAX_THINKING_LEVELS = 16;

export interface WebEvent {
  protocolVersion: typeof WEB_PROTOCOL_VERSION;
  sequence: number;
  type: string;
  timestamp: string;
  detail?: Record<string, unknown>;
}

export type WebSidebarPinTarget =
  | { kind: "workspace"; path: string }
  | { kind: "session"; path: string; id: string };

export interface WebSessionSummary {
  pinOrder?: number;
  order?: number;
  /** Operator reading state; independent of execution success or input ownership. */
  unread?: boolean;
  /** Opaque equality token for the observed result and concurrent reading edits. */
  readRevision?: string;
  /** Earliest unacknowledged native result, or an explicit whole-Session mark. */
  firstUnread?:
    | { type: "sessionStart" }
    | { type: "turn"; commandId: string; finishedAt: number; outcome: "completed" | "failed"; resultEntryId?: string };
  id: string;
  path: string;
  cwd: string;
  /** Sidebar project ancestry; execution and file access always use cwd. */
  workspacePath?: string;
  worktree?: WebSessionForkWorktree;
  /** Classification of this Web directory projection, not original creation history. */
  source: "web-session";
  origin: "web";
  /** Current runtime only; not a global ownership lock. */
  controller: "web" | "none";
  /** Existing operation admission rules still apply. */
  readOnly: false;
  name?: string;
  modified: string;
  created: string;
  messageCount: number;
  firstMessage: string;
  archived?: boolean;
  ungrouped?: boolean;
  /** Exact live ownership or a confirmed last-turn receipt; unknown never implies idle. */
  execution?: {
    status: "running" | "idle" | "unknown";
    pendingFollowUps?: number;
    pendingSteering?: number;
    waitingForInput?: boolean;
    compacting?: boolean;
    lastTurn?: { commandId: string; finishedAt: number; outcome: "completed" | "cancelled" | "failed" | "uncertain"; resultEntryId?: string };
  };
}

export interface WebWorkspaceSummary {
  pinOrder?: number;
  path: string;
  name: string;
  current: boolean;
}

export interface WebModelSummary {
  provider: string;
  id: string;
  name: string;
  label: string;
  current: boolean;
}

export interface WebModelSearchResult {
  models: WebModelSummary[];
  totalAvailable: number;
  totalMatches: number;
  truncation: {
    truncated: boolean;
    matchesOmitted: number;
    maxResults: number;
    maxBytes: number;
    bytes: number;
  };
}

export interface WebCommandSummary {
  name: string;
  description?: string;
  source: "extension" | "prompt" | "skill";
  availability: "available" | "unsupported";
  argumentHint?: string;
  action?: "terminal" | "review" | "subagents" | "runtime" | "side-conversation";
  unavailableReason?: "terminal_only" | "not_integrated";
  support?: "plan" | "setup";
}

export interface WebCommandDiscoveryResult {
  commands: WebCommandSummary[];
  totalAvailable: number;
  truncation: {
    truncated: boolean;
    commandsOmitted: number;
    maxCommands: number;
    maxBytes: number;
    bytes: number;
  };
}

export type WebThemePreference =
  | "light"
  | "dark"
  | "mist"
  | "rose"
  | "pine"
  | "system";

export interface WebSettingsSkillSummary {
  id: string;
  name: string;
  description: string;
  filePath: string;
  source: string;
  scope: "user" | "project" | "temporary";
  origin: "package" | "top-level";
  disableModelInvocation: boolean;
  /** False when a bounded projection cannot retain an exact operation target. */
  canManage?: boolean;
}

export interface WebSettingsExtensionSummary {
  name: string;
  path: string;
  toolCount: number;
  commandCount: number;
}

export interface WebSettingsPluginSummary {
  id: string;
  source: string;
  scope: "user" | "project" | "temporary";
  origin: "package" | "top-level";
  baseDir?: string;
  /** Native configuration on disk, distinct from this Session's loaded resources. */
  configured?: boolean;
  /** False when a bounded projection cannot retain an exact operation target. */
  canManage?: boolean;
  enabled?: boolean;
  installed?: boolean;
  name?: string;
  installedVersion?: string;
  configuredVersion?: string;
  diagnostics?: string[];
  extensions: WebSettingsExtensionSummary[];
  skills: string[];
  prompts: string[];
  themes: string[];
}

export interface WebSettingsResourceCatalog {
  skills: WebSettingsSkillSummary[];
  plugins: WebSettingsPluginSummary[];
  totals: {
    extensions: number;
    skills: number;
    prompts: number;
    themes: number;
  };
  diagnostics: {
    settingsErrors?: number;
    extensionErrors: number;
    skillErrors: number;
  };
  truncation: {
    truncated: boolean;
    skillsOmitted: number;
    pluginsOmitted: number;
    resourcesOmitted: number;
  };
}

export interface WebOpenPiSetupProjection {
  webSearch?: { enabled: boolean };
  response?: MyPiSetupConfig["response"];
  suggestions: {
    enabled: boolean;
    model?: {
      provider: string;
      model: string;
      reasoning: string;
    };
  };
  workflows: {
    concurrency: number;
    maxAgentCalls: number;
  };
  ui: {
    webTheme: WebThemePreference;
    webAppearance?: WebAppearancePreference;
    webChatWidth: number;
    webChatWidthAuto?: boolean;
    webAuxiliaryWidthAuto?: boolean;
    webSidebarWidth?: number;
    webAuxiliaryWidth?: number;
    webChatFontSize: number;
    webExpandThinking: boolean;
    webFollowUpBehavior?: "followUp" | "steer";
    webHiddenThinkingLevels?: readonly ReasoningLevel[];
    webPinnedSort?: "manual" | "updated";
    webSidebarGrouping?: "project" | "list";
    webChatsSort?: "manual" | "updated";
    webProjectsInRecents?: boolean;
    showHeader: boolean;
    customFooter: boolean;
    footerStyle: string;
    subagentResultDisplay: "full" | "compact";
    bashToolDisplay: "full" | "compact";
    fileMutationDisplay: "full" | "compact";
  };
  postEditConfigured: boolean;
  subagents: {
    roleModels: Partial<
      Record<
        "explorer" | "implementer" | "reviewer" | "advisor",
        { provider: string; model: string }
      >
    >;
  };
}

export interface WebSettingsCatalog {
  webSearch?: { available: boolean; reason?: string; model?: string; provider?: string };
  responseSupport?: { verbosity: boolean; reasoningSummary: boolean };
  thinking?: WebThinkingState;
  setupWritable?: boolean;
  setupDiagnostics?: readonly { severity: "error" | "warning"; path: string; message: string }[];
  setupDiagnosticsOmitted?: number;
  sessionId: string;
  sessionPath?: string;
  setup: WebOpenPiSetupProjection;
  resources: WebSettingsResourceCatalog;
}

export interface WebArchivedSessionQuery {
  readonly query?: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly sort?: "updated" | "created";
  readonly cwd?: string;
}

export type WebTranscriptArchiveFilter = "exclude" | "all" | "only";
export type WebTranscriptSearchSource = "web" | "terminal";
export type WebTranscriptMatchSource =
  | "user"
  | "assistant"
  | "tool_call"
  | "tool_result";

export interface WebTranscriptSearchHit {
  sessionId: string;
  sessionName?: string;
  sessionPath: string;
  workspace: string;
  sessionSource: WebTranscriptSearchSource;
  archived?: boolean;
  messageId: string;
  turnId?: string;
  parentId?: string;
  timestamp?: string;
  source: WebTranscriptMatchSource;
  toolName?: string;
  snippet: string;
  snippetFormat: "plain-text";
  snippetTruncated: boolean;
  lineOffset: number;
}

export type WebTranscriptSearchMatch = WebTranscriptSearchHit;

export interface WebSettingsPreferencesPatch {
  hiddenThinkingLevels?: readonly ReasoningLevel[];
  thinkingLevelVisibility?: { level: ReasoningLevel; visible: boolean };
  subagentResultDisplay?: "full" | "compact";
  bashToolDisplay?: "full" | "compact";
  fileMutationDisplay?: "full" | "compact";
  customFooter?: boolean;
  footerStyle?: "plain" | "powerline" | "powerline-mono";
  pinnedSort?: "manual" | "updated";
  sidebarGrouping?: "project" | "list";
  chatsSort?: "manual" | "updated";
  projectsInRecents?: boolean;
  theme?: WebThemePreference;
  appearance?: Partial<WebAppearancePreference>;
  chatWidth?: number | "auto";
  sidebarWidth?: number;
  auxiliaryWidth?: number | "auto";
  chatFontSize?: number;
  expandThinking?: boolean;
  followUpBehavior?: "followUp" | "steer";
}

export interface WebProjectionTruncation {
  readonly truncated: boolean;
  readonly entriesOmitted: number;
  readonly messagePartsOmitted: number;
  readonly messagesTruncated: number;
  readonly maxBytes: number;
}

export interface WebSessionProjection {
  id: string;
  path: string;
  cwd: string;
  entries: ReturnType<typeof projectEntry>[];
  bytes: number;
  truncation: WebProjectionTruncation;
  /** Exact selected Session's live and persisted child history, independent of transcript pagination. */
  capabilities?: WebCapabilitySnapshot;
  rerun?: { source: WebHistoryAnchor; mode: "edit" | "regenerate" };
  history?: {
    leafEntryId: string | null;
    beforeEntryId: string | null;
    anchorEntryId?: string;
    anchorOnBranch?: boolean;
  };
}

export interface WebHistoryAnchor {
  sessionId: string;
  sessionPath: string;
  entryId: string;
}

export interface WebSessionHistoryPage extends WebSessionProjection {
  anchorEntryId: string;
  requestedBeforeEntryId: string;
}

export interface WebSessionPromptHistoryPage {
  sessionId: string;
  sessionPath: string;
  anchorEntryId: string;
  requestedBeforeEntryId: string | null;
  entryIds: string[];
  nextBeforeEntryId: string | null;
}

export interface WebSessionPromptPreview {
  sessionId: string;
  sessionPath: string;
  anchorEntryId: string;
  entryId: string;
  prompt: string;
  response: string;
}

/** Sizes observed at Pi's context hook, before later handlers and provider conversion. */
export interface WebContextObservation {
  source: "context_with_system";
  sequence: number;
  observedAt: number;
  sessionId: string;
  sessionPath?: string;
  provider?: string;
  modelId?: string;
  systemBytes: number;
  toolBytes: number;
  toolCount: number;
  conversationBytes: number;
  messageCount: number;
  omittedBlocks: number;
}

export interface WebSessionUsage {
  cost?: number;
  observedContext?: WebContextObservation;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  context?: {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
  };
}

export interface WebInteractiveTerminal {
  id: string;
  sessionId: string;
  cwd: string;
  exited: boolean;
  exitCode: number | null;
  reused?: boolean;
}

export type WebInteractiveTerminalEvent =
  | { type: "output"; data: string; offset: number; reset?: boolean }
  | { type: "exit"; exitCode: number }
  | { type: "closed" };

export interface WebMessageTruncation {
  readonly truncated: true;
  readonly text?: true;
  readonly visibleText?: true;
  readonly partsOmitted?: number;
  readonly details?: true;
  /** Shortened only to fit one live SSE event; the persisted entry is canonical. */
  readonly transport?: true;
}

export interface WebLiveMessage {
  /** Provider-reported accounting for this response, never Session totals. */
  usage?: Partial<Pick<WebSessionUsage, "input" | "output" | "cacheRead" | "cacheWrite">>;
  provider?: string;
  model?: string;
  /** Pi's bounded native child ledger. Child result bodies are not persisted by Pi. */
  nestedCalls?: { calls: WebNestedToolCall[]; complete: boolean };
  webSearch?: (NativeSearchActivity & { beforePartIndex?: number })[];
  timestamp?: number;
  commandId?: string;
  terminalReceipt?: ReturnType<typeof bashReceipt>;
  /** The child history records the call outcome but does not retain its output. */
  outputUnavailable?: true;
  role?: string;
  toolName?: string;
  content: string;
  parts?: WebMessagePart[];
  toolCallId?: string;
  isError?: boolean;
  /** Validated native snapshot boundary; isError remains model transport, not a failure receipt. */
  forkSnapshotToolResult?: true;
  stopReason?: "stop" | "length" | "toolUse" | "aborted" | "error";
  /** Bounded, redacted provider failure text; not a substitute for the terminal reason. */
  errorMessage?: string;
  customType?: string;
  display?: boolean;
  details?: unknown;
  truncation?: WebMessageTruncation;
}

export interface WebNestedToolCall {
  call: Extract<WebMessagePart, { type: "toolCall" }>;
  status: "ok" | "error" | "unfinished";
  argumentsOmitted?: true;
  error?: string;
  durationMs?: number;
}

export interface WebPromptImage {
  data: string;
  mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  name?: string;
}

export type WebMessagePart =
  | { type: "text"; text: string }
  | {
      type: "image";
      mimeType: string;
      name?: string;
      previewUrl?: string;
      sourcePartIndex?: number;
    }
  | { type: "thinking"; text: string; sourcePartIndex?: number; textTruncated?: true }
  | { type: "toolCall"; id?: string; name: string; arguments: string; evidenceArguments?: Record<string, unknown>; evidenceTruncated?: boolean };

export interface WebSnapshotTruncation {
  truncated: boolean;
  sessionsOmitted: number;
  workspacesOmitted: number;
  modelsOmitted: number;
  maxBytes: number;
  bytes: number;
}

export interface WebThinkingState {
  readonly level: string;
  readonly available: readonly string[];
  /** false before a model is selected or for non-reasoning models. */
  readonly supported: boolean;
  /** Host-assigned monotonic value (SSE sequence); newer wins. */
  readonly revision: number;
}

export type WebGitReviewFileStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "untracked"
  | "unknown";

export const REVIEW_TEXT_BYTES = 256 * 1024;
export const REVIEW_TEXT_LINES = 5000;

export type WebReviewText =
  | { available: true; text: string; contentIdentity: string; bytes: number; gitBase: string }
  | { available: false; reason:
      | "binary" | "too_large" | "deleted" | "renamed" | "unsupported_source"
      | "unsafe_path" | "concurrent_change" | "incomplete" | "response_limit" };

export interface WebGitReviewFile {
  /** Only on revision-fenced lazy details. */
  reviewText?: WebReviewText;
  statsUnavailable?: "before_unavailable" | "content_limit" | "concurrent_change";
  binary?: boolean;
  path: string;
  previousPath?: string;
  status: WebGitReviewFileStatus;
  diff: string;
  diffTruncated: boolean;
  diffLoaded?: boolean;
  additions: number;
  deletions: number;
}

export type WebGitReviewSource = "unstaged" | "staged" | "branch" | "session";

export interface WebGitReviewBranches {
  currentBranch: string | null;
  options: { ref: string; label: string }[];
  truncated: boolean;
}

export interface WebGitReviewSnapshot {
  comparisonIdentity?: string;
  verification?: import("./review-verification.ts").WebReviewVerification;
  /** Text-line totals across the entire enumerated comparison, not this page. */
  totals?: { additions: number; deletions: number; complete: boolean };
  evidenceSource?: "file-tools";
  /** Available only for a bounded, versioned summary listing. */
  totalFiles?: number;
  nextOffset?: number;
  listComplete?: boolean;
  repositoryRoot: string;
  currentBranch: string | null;
  baseBranch: string | null;
  comparison: WebGitReviewSource;
  revision: string;
  files: WebGitReviewFile[];
  additions: number;
  deletions: number;
  truncated: boolean;
}

export type WebGitReviewResult =
  | { ok: true; snapshot: WebGitReviewSnapshot; branches?: WebGitReviewBranches; summaryRevision?: string }
  | {
      ok: false;
      reason:
        | "revision_changed"
        | "not_git_repository"
        | "unborn_repository"
        | "baseline_unavailable"
        | "git_failed"
        | "base_branch_unavailable"
        | "invalid_base_branch";
      branches?: WebGitReviewBranches;
    };

/**
 * Bounds a runtime thinking projection at the wire boundary. Shared by the
 * adapter snapshot and the host's GET/POST /api/thinking responses so an
 * unbounded runtime projection can never reach the client. `revision` is
 * host-assigned and deliberately excluded here.
 */
export function boundThinkingProjection(
  projection: WebThinkingProjection,
): Omit<WebThinkingState, "revision"> {
  return {
    level: projection.level.slice(0, WEB_MAX_THINKING_LEVEL),
    available: projection.available
      .slice(0, WEB_MAX_THINKING_LEVELS)
      .map((level) => level.slice(0, WEB_MAX_THINKING_LEVEL)),
    supported: projection.supported === true,
  };
}

export type WebExecutionAuthorityAction =
  | "pauseWrites"
  | "resumeWrites";

export interface WebExecutionAuthorityRequest {
  sessionId: string;
  sessionPath: string;
  authorityId: string;
  action: WebExecutionAuthorityAction;
  expectedGeneration?: number;
}

export function isExecutionAuthorityRequest(value: unknown): value is WebExecutionAuthorityRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { sessionId, sessionPath, authorityId, action, expectedGeneration } = value as Partial<WebExecutionAuthorityRequest>;
  const bounded = (field: unknown, limit: number) =>
    typeof field === "string" && field.length <= limit && !!field.trim() && !/[\u0000-\u001f\u007f]/u.test(field);
  return bounded(sessionId, 128) && bounded(sessionPath, 4096) && bounded(authorityId, 128) &&
    (action === "pauseWrites" || action === "resumeWrites") &&
    (expectedGeneration === undefined || (Number.isSafeInteger(expectedGeneration) && expectedGeneration >= 1)) &&
    Object.keys(value).every(key => ["sessionId", "sessionPath", "authorityId", "action", "expectedGeneration"].includes(key));
}

export interface WebExecutionAuthorityState {
  sessionId: string;
  sessionPath: string;
  authorityId: string;

  generation: number;
  revision: number;
  paused: boolean;
  planning: boolean;
  mode: "open" | "read-only";

  quiescence: "revoked" | "draining" | "quiescent" | "unknown";

  counts: {
    blocked: number;
    running: number;
    completed: number;
    cancelled: number;
    failed: number;
    unknown: number;
  };

  children: {
    writers: number;
    readOnly: number;
    unknown: number;
    queued: number;
  };
}

export interface WebTurnUndoEvent {
  type: "turn_changes";
  detail: { sessionId: string; sessionPath: string; revision: number };
}
export interface WebExecutionAuthorityEvent {
  type: "execution_authority_changed";
  detail: { sessionId: string; sessionPath: string; executionAuthority: WebExecutionAuthorityState | null };
}

export interface WebSnapshot {
  protocolVersion: typeof WEB_PROTOCOL_VERSION;
  generatedAt: string;
  cursor: number;
  preferences: {
    theme: WebThemePreference;
    appearance?: WebAppearancePreference;
    /** Optional for compatibility with snapshots emitted before Web display preferences existed. */
    chatWidth?: number;
    chatWidthAuto?: boolean;
    auxiliaryWidthAuto?: boolean;
    sidebarWidth?: number;
    auxiliaryWidth?: number;
    chatFontSize?: number;
    expandThinking?: boolean;
    followUpBehavior?: "followUp" | "steer";
    hiddenThinkingLevels?: readonly ReasoningLevel[];
    subagentResultDisplay?: "full" | "compact";
    bashToolDisplay?: "full" | "compact";
    fileMutationDisplay?: "full" | "compact";
    pinnedSort?: "manual" | "updated";
    sidebarGrouping?: "project" | "list";
    chatsSort?: "manual" | "updated";
    projectsInRecents?: boolean;
  };
  /** Absent until the browser selects or creates a real Web Session. */
  currentSessionId?: string;
  /** Pi's current file identity; copied files may share an embedded id. */
  currentSessionPath?: string;
  workspaces: WebWorkspaceSummary[];
  sessions: WebSessionSummary[];
  selectedSession?: WebSessionProjection;
  /** Facts for the selected Session; they do not transfer input control. */
  selectedExecution?: WebSessionExecution;
  /** Current Pi Session only. Historical projections do not invent live context usage. */
  usage?: WebSessionUsage;
  models: WebModelSummary[];
  /** Optional diagnostic; absent when the runtime cannot report it. */
  thinking?: WebThinkingState;
  runtime: {
    undoRevision?: number;
    executionAuthority?: WebExecutionAuthorityState;
    setup?: import("./setup-outcome.ts").WebSetupOutcome;
    plan?: "inactive" | "planning" | "ready" | "invalid";
    planRevision?: string | null;
    planHasPrompt?: boolean;
    liveTools?: LiveToolEvidence[];
    status: "idle" | "running" | "unknown";
    activeTurn?: WebActiveTurn;
    capabilities: WebCapabilitySnapshot;
  };
  truncation: WebSnapshotTruncation;
}

interface BoundedText {
  readonly value: string;
  readonly truncated: boolean;
}

function boundedTextProjection(value: string, maxLength: number): BoundedText {
  return value.length > maxLength
    ? {
        value: `${value.slice(0, maxLength)}\n[truncated]`,
        truncated: true,
      }
    : { value, truncated: false };
}

const assistantStopReasons = new Set(["stop", "length", "toolUse", "aborted", "error"]);

export function projectAssistantError(value: string) {
  const cleaned = value
    .replace(/[\x00-\x1f\x7f-\x9f]/gu, " ")
    .replace(/https?:\/\/[^\s<>"']+/giu, "[redacted URL]")
    .replace(/\bBearer\s+[^\s,;]+/giu, "Bearer [redacted]")
    .replace(/(["']?(?:api[_-]?key|authorization|access[_-]?token|token|secret|password)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu, "$1[redacted]")
    .replace(/(?<![A-Za-z0-9_])[A-Za-z0-9-]{24,}(?![A-Za-z0-9_])/gu, "[redacted]")
    .trim();
  return boundedTextProjection(cleaned, WEB_MAX_METADATA_TEXT);
}

export function boundedText(value: string, maxLength = WEB_MAX_TEXT): string {
  return boundedTextProjection(value, maxLength).value;
}

const WEB_MAX_DETAILS_BYTES = 24 * 1024;
const WEB_MAX_STRUCTURED_DEPTH = 6;
const WEB_MAX_STRUCTURED_NODES = 512;
const WEB_MAX_STRUCTURED_PROPERTIES = 128;
const WEB_MAX_STRUCTURED_ARRAY_ITEMS = 128;

interface StructuredBudget {
  bytes: number;
  nodes: number;
  truncated: boolean;
  readonly seen: WeakSet<object>;
}

function consumeStructuredText(value: string, budget: StructuredBudget) {
  const candidate = value.slice(0, Math.min(value.length, budget.bytes));
  const encoded = textEncoder.encode(candidate);
  if (encoded.byteLength <= budget.bytes) {
    budget.bytes -= encoded.byteLength;
    if (candidate.length < value.length) budget.truncated = true;
    return candidate;
  }
  budget.truncated = true;
  if (budget.bytes <= 0) return "";
  const bounded = new TextDecoder().decode(encoded.slice(0, budget.bytes));
  budget.bytes = 0;
  return bounded;
}

function boundedStructuredValue(
  value: unknown,
  budget: StructuredBudget,
  depth = 0,
): unknown {
  if (budget.nodes-- <= 0 || depth > WEB_MAX_STRUCTURED_DEPTH) {
    budget.truncated = true;
    return undefined;
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return consumeStructuredText(value, budget);
  if (typeof value === "bigint") return consumeStructuredText(String(value), budget);
  if (typeof value !== "object") {
    budget.truncated = true;
    return undefined;
  }
  if (budget.seen.has(value)) {
    budget.truncated = true;
    return undefined;
  }
  budget.seen.add(value);
  if (Array.isArray(value)) {
    const length = Math.min(value.length, WEB_MAX_STRUCTURED_ARRAY_ITEMS);
    if (value.length > length) budget.truncated = true;
    const projected: unknown[] = [];
    for (let index = 0; index < length; index++) {
      if (budget.nodes <= 0 || budget.bytes <= 0) {
        budget.truncated = true;
        break;
      }
      const item = boundedStructuredValue(value[index], budget, depth + 1);
      if (item !== undefined) projected.push(item);
    }
    return projected;
  }
  const projected: Record<string, unknown> = {};
  let scannedProperties = 0;
  for (const key in value) {
    if (scannedProperties++ >= WEB_MAX_STRUCTURED_PROPERTIES) {
      budget.truncated = true;
      break;
    }
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    if (budget.nodes <= 0 || budget.bytes <= 0) {
      budget.truncated = true;
      break;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) {
      budget.truncated = true;
      continue;
    }
    const boundedKey = consumeStructuredText(key, budget);
    const item = boundedStructuredValue(descriptor.value, budget, depth + 1);
    if (item !== undefined) {
      Object.defineProperty(projected, boundedKey, {
        value: item,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return projected;
}

function detailsProjection(value: unknown) {
  if (value === undefined || value === null) {
    return { value: undefined, truncated: false };
  }
  const budget: StructuredBudget = {
    bytes: WEB_MAX_DETAILS_BYTES,
    nodes: WEB_MAX_STRUCTURED_NODES,
    truncated: false,
    seen: new WeakSet(),
  };
  const projected = boundedStructuredValue(value, budget);
  if (!budget.truncated && jsonByteLength(projected) > WEB_MAX_DETAILS_BYTES) {
    budget.truncated = true;
  }
  return {
    value: budget.truncated ? undefined : projected,
    truncated: budget.truncated,
  };
}

/** Keep exact display facts when a completion's detailed evidence exceeds the budget. */
function subagentDisplayDetails(value: unknown) {
  const own = (object: unknown, key: string): unknown => object && typeof object === "object"
    ? Object.getOwnPropertyDescriptor(object, key)?.value : undefined;
  const results = own(value, "results");
  const batch = Array.isArray(results);
  const rows: Record<string, unknown>[] = [];
  let bytes = 32;
  const length = batch ? Math.min(results.length, WEB_MAX_STRUCTURED_ARRAY_ITEMS) : 1;
  for (let index = 0; index < length; index++) {
    const source = batch ? own(results, String(index)) : value;
    const id = own(source, "id");
    if (typeof id !== "string" || !id || id.length > 160 || /[\u0000-\u001f\u007f]/u.test(id)) continue;
    const row: Record<string, unknown> = { id };
    const title = own(source, "title");
    if (typeof title === "string") row.title = boundedText(title, WEB_MAX_METADATA_TEXT);
    const status = own(source, "status");
    if (status === "done" || status === "error" || status === "running") row.status = status;
    const outcome = own(source, "outcome");
    if (outcome === "completed" || outcome === "interrupted" || outcome === "uncertain") row.outcome = outcome;
    bytes += jsonByteLength(row) + 1;
    if (bytes > WEB_MAX_DETAILS_BYTES) break;
    rows.push(row);
  }
  return batch ? { results: rows } : rows[0];
}

/** Keep structured tool details only when they serialize small and clean. */
export function boundedDetails(value: unknown): unknown {
  return detailsProjection(value).value;
}

function projectContent(message: Record<string, unknown>, resolvePath?: (path: string) => string | undefined) {
  const content = message.content;
  if (typeof content === "string") {
    const text = boundedTextProjection(content, WEB_MAX_TEXT);
    return {
      content: text.value,
      parts: [] as WebMessagePart[],
      partsOmitted: 0,
      textTruncated: text.truncated,
      visibleTextTruncated: text.truncated,
    };
  }
  if (!Array.isArray(content)) {
    const fallback =
      typeof message.output === "string"
        ? message.output
        : typeof message.summary === "string"
          ? message.summary
          : "";
    const text = boundedTextProjection(
      fallback,
      WEB_MAX_TEXT,
    );
    return {
      content: text.value,
      parts: [] as WebMessagePart[],
      partsOmitted: 0,
      textTruncated: text.truncated,
      visibleTextTruncated: text.truncated,
    };
  }

  const parts: WebMessagePart[] = [];
  let visibleText = "";
  let textTruncated = false;
  let visibleTextTruncated = false;
  const retainedParts = Math.min(content.length, WEB_MAX_MESSAGE_PARTS);
  for (let index = 0; index < retainedParts; index++) {
    const part = content[index];
    if (typeof part !== "object" || part === null) continue;
    const typed = part as Record<string, unknown>;
    let projected: WebMessagePart | undefined;
    if (typed.type === "text" && typeof typed.text === "string") {
      const text = boundedTextProjection(typed.text, WEB_MAX_TEXT);
      projected = { type: "text", text: text.value };
      textTruncated ||= text.truncated;
      visibleTextTruncated ||= text.truncated;
      if (visibleText.length < WEB_MAX_TEXT) {
        const separator = visibleText.length > 0 ? "\n" : "";
        const remaining = WEB_MAX_TEXT - visibleText.length - separator.length;
        if (remaining > 0) visibleText += `${separator}${text.value.slice(0, remaining)}`;
        if (text.value.length > remaining) {
          textTruncated = true;
          visibleTextTruncated = true;
        }
      } else {
        textTruncated = true;
        visibleTextTruncated = true;
      }
    } else if (
      typed.type === "image" &&
      typeof typed.mimeType === "string"
    ) {
      projected = {
        type: "image",
        mimeType: typed.mimeType,
        sourcePartIndex: index,
        ...(typeof typed.name === "string" ? { name: typed.name.slice(0, 255) } : {}),
      };
    } else if (
      typed.type === "thinking" &&
      typeof typed.thinking === "string"
    ) {
      const text = boundedTextProjection(typed.thinking, WEB_MAX_TEXT);
      projected = { type: "thinking", text: text.value, sourcePartIndex: index,
        ...(text.truncated ? { textTruncated: true as const } : {}) };
      textTruncated ||= text.truncated;
    } else if (typed.type === "toolCall") {
      const argumentsBudget: StructuredBudget = {
        bytes: WEB_MAX_TEXT,
        nodes: WEB_MAX_STRUCTURED_NODES,
        truncated: false,
        seen: new WeakSet(),
      };
      const boundedArguments = boundedStructuredValue(
        typed.arguments ?? {},
        argumentsBudget,
      );
      const argumentsText = JSON.stringify(boundedArguments ?? {});
      const argumentsProjection = boundedTextProjection(
        argumentsText,
        WEB_MAX_TEXT,
      );
      const id =
        typeof typed.id === "string"
          ? boundedTextProjection(typed.id, WEB_MAX_METADATA_TEXT)
          : undefined;
      const name = boundedTextProjection(
        typeof typed.name === "string" ? typed.name : "tool",
        WEB_MAX_METADATA_TEXT,
      );
      let evidenceArguments = isEvidenceTool(name.value) ? projectEvidenceArguments(typed.arguments) : undefined;
      if (evidenceArguments && typeof evidenceArguments.path === "string" && !evidenceArguments.path.startsWith("~") && !evidenceArguments.path.startsWith("@")) {
        const path = resolvePath?.(evidenceArguments.path);
        if (path) evidenceArguments = projectEvidenceArguments({ ...evidenceArguments, resolvedPath: path }, true);
      }
      projected = {
        type: "toolCall",
        ...(id ? { id: id.value } : {}),
        name: name.value,
        arguments: argumentsProjection.value,
        ...(evidenceArguments ? { evidenceArguments } : {}),
        ...((argumentsProjection.truncated || argumentsBudget.truncated || id?.truncated || name.truncated) ? { evidenceTruncated: true } : {}),
      };
      textTruncated ||=
        argumentsProjection.truncated ||
        argumentsBudget.truncated ||
        id?.truncated === true ||
        name.truncated;
    }
    if (!projected) continue;
    parts.push(projected);
  }
  const contentText = boundedTextProjection(visibleText, WEB_MAX_TEXT);
  visibleTextTruncated ||= contentText.truncated;
  // Inspect only a bounded number of omitted data properties; never invoke
  // arbitrary getters while projecting an untrusted Session message.
  const inspectionEnd = Math.min(content.length, retainedParts + WEB_MAX_MESSAGE_PARTS);
  for (let index = retainedParts; !visibleTextTruncated && index < inspectionEnd; index++) {
    const part = Object.getOwnPropertyDescriptor(content, index)?.value;
    if (part && typeof part === "object" && Object.getOwnPropertyDescriptor(part, "type")?.value === "text" &&
      typeof Object.getOwnPropertyDescriptor(part, "text")?.value === "string" && Object.getOwnPropertyDescriptor(part, "text")!.value.length > 0)
      visibleTextTruncated = true;
  }
  // Beyond the inspection budget, offer full-text recovery rather than silently
  // hiding a later text part. The role gate below excludes tool results.
  if (content.length > inspectionEnd) visibleTextTruncated = true;
  return {
    content: contentText.value,
    parts,
    partsOmitted: Math.max(0, content.length - retainedParts),
    textTruncated: textTruncated || contentText.truncated,
    visibleTextTruncated,
  };
}

function projectNativeSearch(message: unknown, partCount: number) {
  const evidence = readNativeSearchEvidence(message);
  if (!evidence?.activities.length) return undefined;
  // Pi 0.99.1 emits one normalized content part for each of these provider
  // blocks. Hosted calls/results are omitted by Pi, so retain their positions
  // separately without inventing executable function calls.
  const normalizedTypes = evidence.adapter === "responses"
    ? ["message", "reasoning", "function_call", "custom_tool_call"]
    : ["text", "thinking", "redacted_thinking", "tool_use"];
  const positions = new Map<string, number>();
  let beforePartIndex = 0;
  for (const item of evidence.output) {
    if (normalizedTypes.includes(String(item.type)))
      beforePartIndex = Math.min(partCount, beforePartIndex + 1);
    else if (typeof item.id === "string") positions.set(item.id, beforePartIndex);
  }
  return evidence.activities.slice(0, 32).map((item) => ({
    id: item.id.slice(0, 128), status: item.status, query: item.query.slice(0, 500),
    beforePartIndex: positions.get(item.id) ?? 0,
  }));
}

function projectNestedCalls(
  input: unknown,
  resolvePath?: (path: string) => string | undefined,
  onRetained?: (entry: WebNestedToolCall, argumentsValue: unknown) => void,
) {
  if (!input || typeof input !== "object") return undefined;
  const raw = input as Record<string, unknown>;
  if (!Array.isArray(raw.calls) || typeof raw.complete !== "boolean") return undefined;
  const calls: WebNestedToolCall[] = [];
  const ids = new Set<string>();
  let complete = raw.complete && raw.calls.length <= 256;
  let bytes = 0;
  for (const item of raw.calls.slice(0, 256)) {
    if (!item || typeof item !== "object") { complete = false; continue; }
    const value = item as Record<string, unknown>;
    if (typeof value.id !== "string" || !value.id || value.id.length > 500 || ids.has(value.id) ||
      typeof value.name !== "string" || !value.name || value.name.length > 500 ||
      (value.status !== "ok" && value.status !== "error" && value.status !== "unfinished")) { complete = false; continue; }
    ids.add(value.id);
    const call = projectContent({ content: [{ type: "toolCall", id: value.id, name: value.name, arguments: value.arguments ?? {} }] }, resolvePath).parts[0];
    if (call?.type !== "toolCall") { complete = false; continue; }
    const argumentsOmitted = value.arguments === undefined || call.evidenceTruncated === true;
    complete &&= !argumentsOmitted && value.status !== "unfinished";
    const projected: WebNestedToolCall = {
      call, status: value.status,
      ...(argumentsOmitted ? { argumentsOmitted: true } : {}),
      ...(typeof value.error === "string" ? { error: value.error.slice(0, 500) } : {}),
      ...(typeof value.durationMs === "number" && Number.isFinite(value.durationMs) && value.durationMs >= 0 ? { durationMs: value.durationMs } : {}),
    };
    bytes += jsonByteLength(projected);
    if (bytes > 64 * 1024) { complete = false; break; }
    calls.push(projected);
    onRetained?.(projected, value.arguments);
  }
  return { calls, complete };
}

/** Reuse Pi's validated, bounded ledger when adapting child transcripts. */
export function projectNestedToolResults(parentToolCallId: string, ledger: unknown) {
  const results: Extract<TranscriptItem, { kind: "toolResult" }>[] = [];
  projectNestedCalls(ledger, undefined, ({ call, status }, argumentsValue) => {
    if (!call.id) return;
    results.push({
      kind: "toolResult",
      toolId: call.id,
      name: call.name,
      parentToolCallId,
      ...projectToolArguments(argumentsValue),
      status,
      isError: status === "error",
      outputUnavailable: true,
    });
  });
  return results;
}

export function projectMessage(message: unknown, resolvePath?: (path: string) => string | undefined): WebLiveMessage {
  const value =
    message && typeof message === "object"
      ? (message as Record<string, unknown>)
      : {};
  const content = projectContent(value, resolvePath);
  const rawUsage = value.role === "assistant" && value.usage && typeof value.usage === "object"
    ? value.usage as Record<string, unknown> : undefined;
  const usage = rawUsage ? Object.fromEntries(
    ["input", "output", "cacheRead", "cacheWrite"].flatMap((key) => {
      const count = rawUsage[key];
      return typeof count === "number" && Number.isFinite(count) && count >= 0 ? [[key, count]] : [];
    }),
  ) : undefined;
  const placeholderUsage = (value.stopReason === "error" || value.stopReason === "aborted") &&
    usage && !Object.values(usage).some((count) => count > 0);
  const webSearch = projectNativeSearch(value, content.parts.length);
  const details = detailsProjection(value.details);
  if (details.truncated && value.role === "custom" && value.customType === "subagent-result") {
    details.value = subagentDisplayDetails(value.details);
  }
  const nestedCalls = value.role === "toolResult" ? projectNestedCalls(value.nestedCalls, resolvePath) : undefined;
  const role =
    typeof value.role === "string"
      ? boundedTextProjection(value.role, WEB_MAX_METADATA_TEXT)
      : undefined;
  const toolName =
    typeof value.toolName === "string"
      ? boundedTextProjection(value.toolName, WEB_MAX_METADATA_TEXT)
      : undefined;
  const toolCallId =
    typeof value.toolCallId === "string"
      ? boundedTextProjection(value.toolCallId, WEB_MAX_METADATA_TEXT)
      : undefined;
  const customType =
    typeof value.customType === "string"
      ? boundedTextProjection(value.customType, WEB_MAX_METADATA_TEXT)
      : undefined;
  const stopReason = value.role === "assistant" && assistantStopReasons.has(String(value.stopReason))
    ? value.stopReason as WebLiveMessage["stopReason"]
    : undefined;
  const errorMessage = stopReason === "error" && typeof value.errorMessage === "string"
    ? projectAssistantError(value.errorMessage)
    : undefined;
  const forkSnapshotToolResult = isForkSnapshotToolBoundary(value);
  const metadataTruncated =
    role?.truncated === true ||
    toolName?.truncated === true ||
    toolCallId?.truncated === true ||
    customType?.truncated === true;
  const truncated =
    content.textTruncated ||
    content.partsOmitted > 0 ||
    details.truncated ||
    metadataTruncated || errorMessage?.truncated === true;
  return {
    role: role?.value,
    ...(usage && !placeholderUsage && Object.keys(usage).length ? { usage } : {}),
    ...(value.role === "assistant" && typeof value.provider === "string" ? { provider: value.provider.slice(0, WEB_MAX_METADATA_TEXT) } : {}),
    ...(value.role === "assistant" && typeof value.model === "string" ? { model: value.model.slice(0, WEB_MAX_METADATA_TEXT) } : {}),
    ...(nestedCalls ? { nestedCalls } : {}),
    ...(webSearch ? { webSearch } : {}),
    ...(typeof value.timestamp === "number" && Number.isFinite(value.timestamp) ? { timestamp: value.timestamp } : {}),
    ...(value.toolName === "bash" && value.isError === true && !forkSnapshotToolResult ? { terminalReceipt: bashReceipt(value.content, value.isError) } : {}),
    toolName: toolName?.value,
    content: content.content,
    ...(content.parts.length > 0 ? { parts: content.parts } : {}),
    ...(toolCallId ? { toolCallId: toolCallId.value } : {}),
    ...(typeof value.isError === "boolean" ? { isError: value.isError } : {}),
    ...(forkSnapshotToolResult ? { forkSnapshotToolResult: true } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(errorMessage ? { errorMessage: errorMessage.value } : {}),
    ...(customType ? { customType: customType.value } : {}),
    ...(typeof value.display === "boolean" ? { display: value.display } : {}),
    ...(details.value !== undefined ? { details: details.value } : {}),
    ...(truncated
      ? {
          truncation: {
            truncated: true as const,
            ...(content.textTruncated || metadataTruncated || errorMessage?.truncated
              ? { text: true as const }
              : {}),
            ...((role?.value === "user" || role?.value === "assistant") && content.visibleTextTruncated
              ? { visibleText: true as const }
              : {}),
            ...(content.partsOmitted > 0
              ? { partsOmitted: content.partsOmitted }
              : {}),
            ...(details.truncated ? { details: true as const } : {}),
          },
        }
      : {}),
  };
}

export function projectEntry(entry: SessionEntry, resolvePath?: (path: string) => string | undefined): {
  type: SessionEntry["type"];
  id: string;
  timestamp: string;
  parentId?: string | null;
  message?: WebLiveMessage;
  turnTiming?: ReturnType<typeof readTurnTiming>;
  turnChanges?: WebTurnChanges;
  forkSnapshotBoundary?: NonNullable<ReturnType<typeof readForkSnapshotBoundary>>;
} {
  const metadata = { id: entry.id, timestamp: entry.timestamp, ...(entry.parentId === undefined ? {} : { parentId: entry.parentId }) };
  if (entry.type === "custom" && entry.customType === WEB_TURN_TIMING_ENTRY) {
    const turnTiming = readTurnTiming(entry.data);
    if (turnTiming) return { type: entry.type, ...metadata, turnTiming };
  }
  if (entry.type === "custom" && entry.customType === WEB_TURN_CHANGES_ENTRY) {
    const detail = readTurnChangesDetail(entry.data);
    if (detail) return { type: entry.type, ...metadata, turnChanges: summarizeTurnChanges(detail) };
  }
  if (entry.type === "custom" && entry.customType === "subagent-finished") {
    // The owner persists settlement before deferred parent result delivery.
    // Retain only display facts; private evidence locators stay in Pi's record.
    const own = (value: unknown, key: string): unknown => value && typeof value === "object"
      ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
    const id = own(entry.data, "id");
    const status = own(entry.data, "status");
    if (typeof id === "string" && id.length > 0 && id.length <= 160 &&
      !/[\u0000-\u001f\u007f]/u.test(id) && (status === "done" || status === "error")) {
      const title = own(entry.data, "title");
      const titleProjection = typeof title === "string" ? boundedTextProjection(title, WEB_MAX_METADATA_TEXT) : undefined;
      const outcome = own(own(own(entry.data, "completion"), "observed"), "outcome");
      return { type: "message", ...metadata, message: {
        role: "custom", customType: entry.customType, content: "", display: false,
        details: { id, status, ...(titleProjection ? { title: titleProjection.value } : {}),
          ...(outcome === "cancelled" ? { outcome: "interrupted" } : outcome === "uncertain" ? { outcome } : {}) },
        ...(titleProjection?.truncated ? { truncation: { truncated: true as const, text: true as const } } : {}),
      } };
    }
  }
  if (entry.type === "custom" && entry.customType === "subagent-result") {
    // Pi persists the user-facing receipt separately from its hidden model
    // follow-up. Project the display receipt, never the transport instruction.
    const data = entry.data;
    const content = data && typeof data === "object"
      ? Object.getOwnPropertyDescriptor(data, "content")?.value
      : undefined;
    if (typeof content === "string") {
      return {
        type: "message",
        ...metadata,
        message: projectMessage({
          role: "custom",
          customType: entry.customType,
          content,
          details: Object.getOwnPropertyDescriptor(data, "details")?.value,
          display: true,
        }, resolvePath),
      };
    }
  }
  if (entry.type === "custom_message") {
    if (entry.customType === WEB_SESSION_FORK_SNAPSHOT) {
      const forkSnapshotBoundary = readForkSnapshotBoundary(entry);
      return { type: entry.type, ...metadata, ...(forkSnapshotBoundary ? { forkSnapshotBoundary } : {}) };
    }
    return {
      type: "message" as const,
      ...metadata,
      message: projectMessage(
        {
          role: "custom",
          customType: entry.customType,
          content: entry.content,
          details: entry.details,
          display: entry.display,
        },
        resolvePath,
      ),
    };
  }
  if (entry.type === "custom" && entry.customType === WEB_COMMAND_HANDLED) {
    const data: unknown = entry.data;
    if (data && typeof data === "object" && "inputEntryId" in data &&
      typeof data.inputEntryId === "string" && data.inputEntryId.length > 0 &&
      data.inputEntryId.length <= 128 && !/[\s\u0000-\u001f]/u.test(data.inputEntryId) &&
      "commandId" in data && typeof data.commandId === "string" &&
      data.commandId.length > 0 && data.commandId.length <= 200) {
      return { type: "message", ...metadata, message: {
        role: "custom", customType: WEB_COMMAND_HANDLED, content: "",
        details: { inputEntryId: data.inputEntryId, commandId: data.commandId },
      } satisfies WebLiveMessage };
    }
  }
  if (entry.type === "custom" && (entry.customType === WEB_COMMAND_INPUT || entry.customType === WEB_COMMAND_FEEDBACK)) {
    const data: unknown = entry.data;
    if (data && typeof data === "object" && "text" in data && typeof data.text === "string") {
      const message: WebLiveMessage = { role: entry.customType === WEB_COMMAND_INPUT ? "user" : "custom", content: data.text.slice(0, WEB_MAX_TEXT), customType: entry.customType,
        ...("commandId" in data && typeof data.commandId === "string" ? { commandId: data.commandId.slice(0, 200) } : {}),
        ...(data.text.length > WEB_MAX_TEXT || ("truncated" in data && data.truncated === true) ? { truncation: { truncated: true, text: true,
          ...(entry.customType === WEB_COMMAND_INPUT && data.text.length > WEB_MAX_TEXT ? { visibleText: true as const } : {}) } } : {}) };
      return { type: "message", ...metadata,
        message };
    }
  }
  if (entry.type !== "message") {
    return { type: entry.type, ...metadata };
  }
  return {
    type: entry.type,
    ...metadata,
    message: projectMessage(entry.message, resolvePath),
  };
}

const textEncoder = new TextEncoder();

export function jsonByteLength(value: unknown) {
  return textEncoder.encode(JSON.stringify(value)).byteLength;
}

const LIVE_TRUNCATION_MARKER = "\n[truncated]";

/** Bytes one code point adds inside a JSON string, matching JSON.stringify. */
function jsonCodePointBytes(codePoint: number) {
  if (codePoint === 0x22 || codePoint === 0x5c) return 2;
  if (codePoint < 0x20)
    return [0x08, 0x09, 0x0a, 0x0c, 0x0d].includes(codePoint) ? 2 : 6;
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  // Lone surrogates serialize as \uXXXX escapes.
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return 6;
  return codePoint < 0x10000 ? 3 : 4;
}

function jsonStringBytes(value: string) {
  let bytes = 0;
  for (const char of value) bytes += jsonCodePointBytes(char.codePointAt(0)!);
  return bytes;
}

/** Longest whole-code-point prefix that fits `maxBytes` inside a JSON string. */
function jsonPrefix(value: string, maxBytes: number) {
  let bytes = 0;
  let end = 0;
  for (const char of value) {
    bytes += jsonCodePointBytes(char.codePointAt(0)!);
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return value.slice(0, end);
}

/**
 * Fit one live message into `maxBytes` of serialized JSON. WEB_MAX_TEXT bounds
 * characters, but CJK text costs three UTF-8 bytes per character and
 * `content` repeats the text parts, so a normal long reply could exceed the
 * SSE event limit and turn every update into `state_invalidated`. Shrink only
 * the reply text (`content`, text and thinking parts), sharing the budget
 * evenly; the persisted entry keeps the full text and its own recovery path.
 * Returns the message unchanged when even empty text would not fit.
 */
export function fitLiveMessage(
  message: WebLiveMessage,
  maxBytes: number,
): WebLiveMessage {
  if (jsonByteLength(message) <= maxBytes) return message;
  const parts = message.parts ?? [];
  const texts = [
    message.content,
    ...parts.flatMap((part) =>
      part.type === "text" || part.type === "thinking" ? [part.text] : [],
    ),
  ];
  const fixed = jsonByteLength({
    ...message,
    content: "",
    ...(message.parts
      ? {
          parts: parts.map((part) =>
            part.type === "text" || part.type === "thinking"
              ? { ...part, text: "", ...(part.type === "thinking" ? { textTruncated: true } : {}) }
              : part,
          ),
        }
      : {}),
    truncation: {
      ...message.truncation,
      truncated: true,
      text: true,
      visibleText: true,
      transport: true,
    },
  });
  const markerBytes = jsonStringBytes(LIVE_TRUNCATION_MARKER);
  let available = maxBytes - fixed - markerBytes * texts.length;
  // Metadata or tool calls alone are too large; keep the publish-time
  // fail-closed invalidation for that case.
  if (available <= 0) return message;

  // Water-fill: short texts stay whole, long ones share what remains.
  const costs = texts.map(jsonStringBytes);
  const order = costs.map((_, index) => index).sort((a, b) => costs[a]! - costs[b]!);
  let cap = Number.POSITIVE_INFINITY;
  for (const [rank, index] of order.entries()) {
    const remaining = order.length - rank;
    if (costs[index]! * remaining > available) {
      cap = Math.floor(available / remaining);
      break;
    }
    available -= costs[index]!;
  }
  let visibleTextTruncated = false;
  const fit = (text: string, cost: number) =>
    cost <= cap ? undefined : `${jsonPrefix(text, cap)}${LIVE_TRUNCATION_MARKER}`;

  const content = fit(message.content, costs[0]!);
  if (content !== undefined) visibleTextTruncated = true;
  let textIndex = 1;
  const fittedParts = message.parts?.map((part): WebMessagePart => {
    if (part.type !== "text" && part.type !== "thinking") return part;
    const fitted = fit(part.text, costs[textIndex++]!);
    if (fitted === undefined) return part;
    if (part.type === "thinking")
      return { ...part, text: fitted, textTruncated: true };
    visibleTextTruncated = true;
    return { ...part, text: fitted };
  });
  const visibleRole = message.role === "user" || message.role === "assistant";
  return {
    ...message,
    content: content ?? message.content,
    ...(fittedParts ? { parts: fittedParts } : {}),
    truncation: {
      ...message.truncation,
      truncated: true,
      text: true,
      transport: true,
      ...(visibleRole && visibleTextTruncated ? { visibleText: true } : {}),
    },
  };
}

export function projectEntries(entries: readonly SessionEntry[], resolvePath?: (path: string) => string | undefined, maxBytes = WEB_MAX_SELECTED_TRANSCRIPT_BYTES) {
  const budget = Math.min(maxBytes, WEB_MAX_SELECTED_TRANSCRIPT_BYTES);
  const retained = entries.slice(-WEB_MAX_ENTRIES);
  const projected: ReturnType<typeof projectEntry>[] = [];
  let bytes = 2;
  let messagePartsOmitted = 0;
  let messagesTruncated = 0;
  for (let index = retained.length - 1; index >= 0; index--) {
    const entry = projectEntry(retained[index]!, resolvePath);
    let entryBytes = jsonByteLength(entry);
    if (entryBytes + 2 > budget && entry.message?.parts?.length) {
      const originalParts = entry.message.parts;
      const previousOmitted = entry.message.truncation?.partsOmitted ?? 0;
      const message = {
        ...entry.message,
        parts: [] as WebMessagePart[],
        truncation: { ...entry.message.truncation, truncated: true as const, partsOmitted: previousOmitted + originalParts.length },
      };
      entry.message = message;
      let retainedBytes = jsonByteLength(entry) + 2;
      for (const part of originalParts) {
        const partBytes = jsonByteLength(part) + (message.parts.length > 0 ? 1 : 0);
        if (retainedBytes + partBytes > budget) break;
        message.parts.push(part);
        retainedBytes += partBytes;
      }
      message.truncation.partsOmitted = previousOmitted + originalParts.length - message.parts.length;
      entryBytes = jsonByteLength(entry);
    }
    entryBytes += projected.length > 0 ? 1 : 0;
    if (bytes + entryBytes > budget) break;
    projected.unshift(entry);
    bytes += entryBytes;
    if (entry.type === "message" && entry.message) {
      messagePartsOmitted += entry.message.truncation?.partsOmitted ?? 0;
      if (entry.message.truncation) messagesTruncated++;
    }
  }
  const entriesOmitted = entries.length - projected.length;
  return {
    entries: projected,
    bytes,
    truncation: {
      truncated:
        entriesOmitted > 0 ||
        messagePartsOmitted > 0 ||
        messagesTruncated > 0,
      entriesOmitted,
      messagePartsOmitted,
      messagesTruncated,
      maxBytes: WEB_MAX_SELECTED_TRANSCRIPT_BYTES,
    } satisfies WebProjectionTruncation,
  };
}
