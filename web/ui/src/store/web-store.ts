import { createStore } from "zustand/vanilla";
import { reduceLiveTools } from "../../../protocol/live-tools.ts";
import {
  WEB_MAX_ENTRIES,
  WEB_PROMPT_MAX_TEXT_LENGTH,
  type WebCommandSummary,
  type WebEvent,
  type WebExecutionAuthorityState,
  type WebHistoryAnchor,
  type WebLiveMessage,
  type WebModelSummary,
  type WebPromptDelivery,
  type WebPromptIdentity,
  type WebPromptImage,
  type WebPromptQueueEvidence,
  type WebSessionProjection,
  type WebSettingsPreferencesPatch,
  type WebSidebarPinTarget,
  type WebSnapshot,
} from "../../../protocol/types.ts";
import type {
  WebSessionExecution,
  WebSessionForkRequest,
  WebWorktreeReleaseResult,
  WebWorktreeReleaseTarget,
} from "../../../runtime/types.ts";
import { createBrowserComposerDraftStorage } from "../features/composer/composer-draft-storage.ts";
import { createComposerDraftMemory } from "../features/composer/composer-drafts.ts";
import { i18n } from "../i18n.ts";
import { sessionTitle } from "../lib/format.ts";
import { isControlledSession } from "../lib/session-control.ts";
import { WebApiError, WebClient } from "../protocol/client.ts";
import { consumeEventStream } from "../protocol/event-stream.ts";
import { createThinkingCoordinator } from "./thinking-coordinator.ts";

const collapsedWorkspacesStorageKey = "openpi.collapsed-workspaces";
const sidebarCollapsedStorageKey = "openpi.sidebar-collapsed";
const refreshEventTypes = new Set([
  "agent_start",
  "turn_started",
  "turn_settled",
  "agent_settled",
  "prompt_settled",
  "message_end",
  "tool_execution_end",
  "session_start",
  "session_switched",
  "session_progress",
  "queue_update",
  "prompt_failed",
  "prompt_discarded",
  "model_select",
  "settings_changed",
  "workspace_imported",
  "workspace_removed",
  "workspace_renamed",
  "session_renamed",
  "session_archived",
  "session_unarchived",
  "session_pins_changed",
  "sidebar_pins_changed",
  "workspace_order_changed",
  "session_order_changed",
  "session_read_state_changed",
  "session_created",
  "session_forked",
  "session_deleted",
  "prompt_accepted",
  "runtime_changed",
  "questions_changed",
  "command_feedback",
  "command_submitted",
  "plan_mode_changed",
]);

function readStringSet(key: string) {
  try {
    const value: unknown = JSON.parse(
      window.sessionStorage.getItem(key) || "[]",
    );
    return new Set(
      Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string")
        : [],
    );
  } catch {
    return new Set<string>();
  }
}

function readBoolean(key: string) {
  try {
    return window.sessionStorage.getItem(key) === "true";
  } catch {
    return false;
  }
}

function persist(key: string, value: unknown) {
  try {
    window.sessionStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

export interface LiveEntry {
  key: string;
  message: WebLiveMessage;
  timestamp?: string;
  optimistic?: {
    sessionId: string;
    sessionPath: string;
    commandId: string;
    afterEntryId: string | null;
    admitted: boolean;
    // UI duplicate-display association, not a native delivery acknowledgement.
    projectedEntryId?: string;
  };
}

function trimLiveMessages(entries: LiveEntry[]) {
  let remaining = 8;
  const retained: LiveEntry[] = [];
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.optimistic || remaining-- > 0) retained.push(entry);
  }
  return retained.reverse();
}

/** Completed thinking timings follow the transcript reading window, not the session lifetime. */
export const THINKING_TIMING_RETENTION_LIMIT = WEB_MAX_ENTRIES * 4;

const EMPTY_THINKING_KEYS: ReadonlySet<string> = new Set();
const historyThinkingKeysCache = new WeakMap<
  readonly { id: string; message?: WebLiveMessage }[],
  ReadonlySet<string>
>();

function thinkingMessageIdentity(message: WebLiveMessage | undefined) {
  if (!message) return undefined;
  if (message.role === "toolResult" && message.toolCallId)
    return `tool-result-${message.toolCallId}`;
  if (message.timestamp !== undefined)
    return `message-${message.role}-${message.timestamp}`;
  return undefined;
}

function messageHasThinking(message: WebLiveMessage | undefined) {
  return message?.parts?.some((part) => part.type === "thinking") === true;
}

function historyThinkingKeys(
  entries: readonly { id: string; message?: WebLiveMessage }[] | undefined,
) {
  if (!entries) return EMPTY_THINKING_KEYS;
  const cached = historyThinkingKeysCache.get(entries);
  if (cached) return cached;
  const keys = new Set<string>();
  for (const entry of entries) {
    if (!messageHasThinking(entry.message)) continue;
    keys.add(entry.id);
    const identity = thinkingMessageIdentity(entry.message);
    if (identity) keys.add(identity);
  }
  historyThinkingKeysCache.set(entries, keys);
  return keys;
}

function pruneTimingRecord(
  record: Record<string, number>,
  keep: ReadonlySet<string>,
) {
  for (const key of Object.keys(record)) {
    if (!keep.has(key)) {
      const next: Record<string, number> = {};
      for (const kept of Object.keys(record)) {
        if (keep.has(kept)) next[kept] = record[kept]!;
      }
      return next;
    }
  }
  return record;
}

function sameLiveKeys(previous: LiveEntry[], next: LiveEntry[]) {
  if (previous.length !== next.length) return false;
  for (let index = 0; index < next.length; index++) {
    if (previous[index]!.key !== next[index]!.key) return false;
  }
  return true;
}

function ownPendingMessages(
  entries: LiveEntry[],
  session: WebSnapshot["selectedSession"],
) {
  return entries.filter(
    (entry) =>
      entry.optimistic?.sessionId === session?.id &&
      entry.optimistic?.sessionPath === session?.path &&
      entry.optimistic !== undefined,
  );
}

function admitPromptProjection(
  entries: LiveEntry[],
  sessionId: string,
  sessionPath: string,
  commandId: string,
) {
  return entries.map((entry) =>
    entry.optimistic?.sessionId === sessionId &&
    entry.optimistic.sessionPath === sessionPath &&
    entry.optimistic.commandId === commandId &&
    !entry.optimistic.admitted
      ? { ...entry, optimistic: { ...entry.optimistic, admitted: true } }
      : entry,
  );
}

export interface PromptAdmissionRecovery {
  sessionId: string;
  sessionPath: string;
  content: string;
  commandId: string;
  optimisticKey: string;
  afterEntryId?: string | null;
  timestamp?: string;
  images?: readonly WebPromptImage[];
  retryable?: boolean;
  planRevision?: string;
  delivery?: WebPromptDelivery;
  phase: "checking" | "verification-failed" | "ready" | "submitting";
}

export interface PlanImplementationApproval {
  sessionId: string;
  sessionPath: string;
  planRevision: string;
}

export interface PreparedPlanImplementation extends PlanImplementationApproval {
  prompt: string;
}

export interface PromptAdmissionResolution {
  sessionId: string;
  sessionPath: string;
  commandId: string;
  content: string;
  images?: readonly WebPromptImage[];
}

interface SessionActivation {
  epoch: number;
  kind: "create" | "select";
  commandId?: string;
  expectedPath: string | null;
  expectedSessionId?: string;
}

interface SessionTarget {
  epoch: number;
  sessionId: string;
  sessionPath: string | null;
  workspacePath: string;
}

export interface CommandDiscoveryState {
  sessionId: string | null;
  status: "idle" | "loading" | "ready" | "error";
  commands: WebCommandSummary[];
  totalAvailable: number;
  commandsOmitted: number;
  error: string | null;
}

export interface ArchiveNotice {
  key: string;
  path: string;
  sessionId?: string;
  title: string;
}

export interface WebStoreState {
  undoRevision?: number;
  planSelectionPending: boolean;
  activeTurn: WebSnapshot["runtime"]["activeTurn"] | null;
  turnCancellationPending: boolean;
  turnTerminalStatus: string | null;
  pendingFollowUpsReceipt: number | null;
  pendingSteeringReceipt: number | null;
  draftModel: WebModelSummary | null;
  createdSession: SessionTarget | null;
  modelSelectionPending: boolean;
  modelSearch: ModelSearchState;
  snapshot: WebSnapshot | null;
  historyAnchor: WebHistoryAnchor | null;
  historyNavigation:
    | (WebHistoryAnchor & { revision: number; session: WebSessionProjection })
    | null;
  sessionForkPending: boolean;
  sessionForkCancellation: "requesting" | "requested" | "too-late" | null;
  sessionForkEnvironment?: "local" | "worktree";
  cursor: number | null;
  selectedPath: string | null;
  selectedWorkspace: string | null;
  // A workspace draft is operator intent, not the canonical Pi Session's cwd.
  // Keep it through snapshots/failures until native creation is confirmed or
  // the operator explicitly opens an existing Session.
  workspaceDraft: boolean;
  collapsed: Set<string>;
  sidebarCollapsed: boolean;
  mobileSidebarOpen: boolean;
  query: string;
  searchOpen: boolean;
  connection: "connected" | "connecting" | "reconnecting" | "unavailable";
  notice: string | { kind: "success"; message: string } | null;
  archiveNotices: ArchiveNotice[];
  archiveRevision: number;
  liveMessages: LiveEntry[];
  liveRunning: boolean;
  livePhase: "idle" | "preparing" | "running";
  liveRetry: NonNullable<WebSessionExecution["retry"]> | null;
  thinkingStarts: Record<string, number>;
  thinkingDurations: Record<string, number>;
  promptAdmissionPending: boolean;
  promptQueueEvidence: readonly WebPromptQueueEvidence[];
  promptAdmissionRecovery: PromptAdmissionRecovery | null;
  promptAdmissionResolution: PromptAdmissionResolution | null;
  restoredPromptDraft: PromptAdmissionResolution | null;
  authorityPending?: WebExecutionAuthorityState;
  authorityUnavailable?: boolean;
  authorityTurn?: WebSnapshot["runtime"]["activeTurn"];
  sessionSwitching: boolean;
  scrollToBottom: number;
  // Optimistic display only; the confirmed value lives in snapshot.thinking.
  thinkingPendingLevel: string | null;
  commandDiscovery: CommandDiscoveryState;
  actions: WebStoreActions;
}

export interface WebStoreActions {
  getComposerDraftMemory: () => ReturnType<typeof createComposerDraftMemory>;
  setHistoryAnchor: (anchor: WebHistoryAnchor | null) => void;
  navigateToMessage: (
    anchor: WebHistoryAnchor,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  forkMessage: (
    anchor:
      | WebHistoryAnchor
      | {
          scope: "conversation";
          sessionPath: string;
          sessionId: string;
          environment?: "local" | "worktree";
        },
    rerun?: WebSessionForkRequest["rerun"],
  ) => Promise<boolean>;
  forkConversation: (
    path: string,
    id: string,
    environment?: "local" | "worktree",
  ) => Promise<boolean>;
  cancelSessionFork: () => Promise<void>;
  releaseSessionWorktree: (
    target: WebWorktreeReleaseTarget,
  ) => Promise<WebWorktreeReleaseResult>;
  deleteSession: (
    path: string,
    id: string,
    commandId: string,
  ) => Promise<boolean>;
  editMessage: (anchor: WebHistoryAnchor, content: string) => Promise<boolean>;
  regenerateMessage: (anchor: WebHistoryAnchor) => Promise<boolean>;
  acknowledgeRestoredPromptDraft: (commandId: string) => void;
  savePreferences: (patch: WebSettingsPreferencesPatch) => Promise<void>;
  rememberPromptProjection: (
    sessionId: string,
    sessionPath: string,
    pairs: { key: string; entryId: string }[],
  ) => void;
  changeWrites: (target: WebExecutionAuthorityState) => Promise<void>;
  selectPlanMode: (enabled: boolean) => Promise<void>;
  preparePlanImplementation: () => Promise<PreparedPlanImplementation | null>;
  start: () => void;
  stop: () => void;
  refreshSnapshot: (options?: {
    resetCursor?: boolean;
    replaceStream?: boolean;
    epoch?: number;
    canonicalRetry?: boolean;
  }) => Promise<boolean>;
  chooseWorkspace: () => Promise<void>;
  setWorkspace: (path: string | null) => void;
  renameWorkspace: (path: string, name: string) => Promise<void>;
  removeWorkspace: (path: string) => Promise<boolean>;
  createSession: (workspacePath: string) => Promise<SessionTarget | null>;
  prepareSession: () => Promise<SessionTarget | null>;
  selectSession: (
    path: string,
    expectedSessionId?: string,
  ) => Promise<boolean | void>;
  renameSession: (path: string, name: string) => Promise<void>;
  archiveSession: (path: string) => Promise<void>;
  dismissArchiveNotice: (key: string) => void;
  setSessionPin: (
    path: string,
    id: string,
    pinned: boolean,
    before?: { path: string; id: string } | null,
  ) => Promise<void>;
  setSidebarPin: (
    target: WebSidebarPinTarget,
    pinned: boolean,
    before?: WebSidebarPinTarget | null,
  ) => Promise<void>;
  setWorkspaceOrder: (path: string, before?: string | null) => Promise<void>;
  setSessionOrder: (
    path: string,
    id: string,
    before?: { path: string; id: string } | null,
  ) => Promise<void>;
  setSessionRead: (
    path: string,
    id: string,
    read: boolean,
    expectedRevision: string,
  ) => Promise<void>;
  unarchiveSession: (path: string) => Promise<boolean>;
  selectModel: (value: string) => Promise<boolean>;
  searchModels: (query: string) => Promise<void>;
  clearModelSearch: () => void;
  selectThinking: (level: string) => void;
  cancelActiveTurn: () => Promise<void>;
  sendPrompt: (
    content: string,
    images?: readonly WebPromptImage[],
    approval?: PlanImplementationApproval,
    delivery?: WebPromptDelivery,
    expectedTarget?: SessionTarget,
  ) => Promise<boolean | WebPromptIdentity>;
  checkPromptAdmissionRecovery: () => Promise<void>;
  retryPromptAdmission: () => Promise<boolean | WebPromptIdentity>;
  sendPromptAsNew: (
    content: string,
    images?: readonly WebPromptImage[],
    approval?: PlanImplementationApproval,
    delivery?: WebPromptDelivery,
    expectedTarget?: SessionTarget,
  ) => Promise<boolean | WebPromptIdentity>;
  abandonPromptAdmission: () => void;
  acknowledgePromptAdmissionResolution: (commandId: string) => void;
  discoverCommands: () => Promise<void>;
  clearCommandDiscovery: () => void;
  setQuery: (query: string) => void;
  setSearchOpen: (open: boolean) => void;
  toggleWorkspace: (path: string) => void;
  toggleSidebar: (narrow: boolean) => void;
  closeMobileSidebar: () => void;
  clearNotice: () => void;
}

export interface ModelSearchState {
  query: string;
  status: "idle" | "loading" | "ready" | "error";
  models: WebModelSummary[];
  totalMatches: number;
  matchesOmitted: number;
  error: string | null;
}

export interface WebStoreDependencies {
  consumeEvents?: typeof consumeEventStream;
}

function waitForReconnect(delay: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = window.setTimeout(finish, delay);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** Admit native absolute shapes without resolving paths in the browser. */
function absoluteSessionLinkPath(value: string) {
  return (
    /^\/(?![\\/])/u.test(value) ||
    /^[a-z]:[\\/]/iu.test(value) ||
    /^\\\\(?![?.]\\)[^\\/]+\\[^\\/]+\\/u.test(value) ||
    /^\/\/[^\\/]+\/[^\\/]+\//u.test(value)
  );
}

export function createWebStore(
  client = new WebClient(),
  dependencies: WebStoreDependencies = {},
) {
  const consumeEvents = dependencies.consumeEvents ?? consumeEventStream;
  let composerDraftMemory:
    | ReturnType<typeof createComposerDraftMemory>
    | undefined;
  const getComposerDraftMemory = () =>
    (composerDraftMemory ??= createComposerDraftMemory(
      createBrowserComposerDraftStorage(),
    ));
  const linkParams = new URLSearchParams(window.location.search);
  const linkPath = linkParams.get("sessionPath");
  const linkId = linkParams.get("sessionId");
  const hasSessionLink = linkPath !== null || linkId !== null;
  let sessionLink =
    linkPath &&
    absoluteSessionLinkPath(linkPath) &&
    linkPath.length <= 4096 &&
    linkId &&
    linkId.length <= 128 &&
    !/[\u0000-\u001f\u007f]/u.test(linkPath + linkId) &&
    linkParams.getAll("sessionPath").length === 1 &&
    linkParams.getAll("sessionId").length === 1
      ? { path: linkPath, id: linkId }
      : null;
  let sessionEpoch = 0;
  let navigationSequence = 0;
  let forkRequest: WebSessionForkRequest | null = null;
  let deletingSession = false;
  // Keep uncertain request identities across dialog closure/navigation. This is
  // correlation only; native marker checks and receipts own every effect.
  const worktreeReleases = new Map<
    string,
    {
      commandId: string;
      state: "preserved" | "uncertain";
      pending?: Promise<WebWorktreeReleaseResult>;
    }
  >();
  let snapshotGeneration = 0;
  const authorityKey = (id: string, path: string) => JSON.stringify([id, path]);
  const authorityEvents = new Map<
    string,
    {
      sequence: number;
      state?: WebExecutionAuthorityState;
    }
  >();
  let authorityEvidence = 0;
  let liveTurnSequence = 0;
  let liveRetrySequence = 0;
  let snapshotFailureNotice: string | null = null;
  let promptAdmissionSequence = 0;
  let promptAdmissionToken: number | null = null;
  let promptAdmission: {
    sessionId: string;
    sessionPath: string;
    content: string;
    imageSignature: string;
    images: readonly WebPromptImage[];
    commandId: string;
    optimisticKey: string;
    afterEntryId: string | null;
    timestamp: string;
    planRevision?: string;
    delivery?: WebPromptDelivery;
  } | null = null;
  let sessionActivation: SessionActivation | null = null;
  let creationRetry: { workspacePath: string; commandId: string } | null = null;
  let sessionSelectionTail = Promise.resolve();
  let pendingSessionSelection: {
    path: string;
    epoch: number;
    promise: Promise<boolean>;
  } | null = null;
  let refreshTimer: number | null = null;
  let refreshInFlight = false;
  let pendingSnapshotRefresh: number | "force" | undefined;
  let streamController: AbortController | null = null;
  let streamAttempt: { signal: AbortSignal; connected: boolean } | null = null;
  let modelSearchController: AbortController | null = null;
  let modelSearchGeneration = 0;
  let commandDiscoveryController: AbortController | null = null;
  let commandDiscoveryGeneration = 0;
  let planSelectionGeneration = 0;
  const terminalPromptIds = new Set<string>();
  const completedActivationIds = new Set<string>();
  let pendingTimingKeys: string[] = [];
  // Object identity owns one cancellation request, even across retries of a turn.
  let turnCancellation: WebStoreState["activeTurn"] = null;

  const rememberBounded = (set: Set<string>, value: unknown) => {
    if (typeof value !== "string") return;
    set.add(value);
    while (set.size > 32) {
      const first = set.values().next().value;
      if (first) set.delete(first);
    }
  };

  const retainTurnCancellation = (turn: WebStoreState["activeTurn"]) => {
    if (
      turnCancellation &&
      (turn?.sessionId !== turnCancellation.sessionId ||
        turn.commandId !== turnCancellation.commandId ||
        turn.epoch !== turnCancellation.epoch ||
        (turn.sessionPath !== undefined &&
          turnCancellation.sessionPath !== undefined &&
          turn.sessionPath !== turnCancellation.sessionPath))
    ) {
      turnCancellation = null;
      return { turnCancellationPending: false };
    }
    return {};
  };

  const resetLivePatch = () => {
    turnCancellation = null;
    planSelectionGeneration++;
    pendingTimingKeys = [];
    liveRetrySequence = 0;
    return {
      authorityPending: undefined,
      authorityUnavailable: false,
      authorityTurn: undefined,
      planSelectionPending: false,
      activeTurn: null,
      turnCancellationPending: false,
      turnTerminalStatus: null,
      pendingFollowUpsReceipt: null,
      pendingSteeringReceipt: null,
      liveMessages: [] as LiveEntry[],
      liveRunning: false,
      livePhase: "idle" as const,
      liveRetry: null,
      thinkingStarts: {},
      thinkingDurations: {},
    };
  };

  const retryLivePatch = (
    sequence: number,
    retry: WebStoreState["liveRetry"] = null,
  ) => {
    liveRetrySequence = sequence;
    return { liveRetry: retry };
  };

  const rememberPendingTiming = (key: string) => {
    const existing = pendingTimingKeys.indexOf(key);
    if (existing >= 0) pendingTimingKeys.splice(existing, 1);
    pendingTimingKeys.push(key);
    while (pendingTimingKeys.length > THINKING_TIMING_RETENTION_LIMIT)
      pendingTimingKeys.shift();
  };

  const retainThinkingTiming = (
    liveMessages: LiveEntry[],
    entries: readonly { id: string; message?: WebLiveMessage }[] | undefined,
    thinkingStarts: Record<string, number>,
    thinkingDurations: Record<string, number>,
  ) => {
    const history = historyThinkingKeys(entries);
    if (pendingTimingKeys.some((key) => history.has(key)))
      pendingTimingKeys = pendingTimingKeys.filter((key) => !history.has(key));
    const keep = new Set<string>(history);
    for (const entry of liveMessages) {
      keep.add(entry.key);
      const identity = thinkingMessageIdentity(entry.message);
      if (identity) keep.add(identity);
    }
    for (const key of pendingTimingKeys) keep.add(key);
    const starts = pruneTimingRecord(thinkingStarts, keep);
    const durations = pruneTimingRecord(thinkingDurations, keep);
    if (starts === thinkingStarts && durations === thinkingDurations)
      return null;
    return { thinkingStarts: starts, thinkingDurations: durations };
  };

  const resetModelSearch = (): { modelSearch: ModelSearchState } => {
    modelSearchGeneration++;
    modelSearchController?.abort();
    modelSearchController = null;
    return {
      modelSearch: {
        query: "",
        status: "idle",
        models: [],
        totalMatches: 0,
        matchesOmitted: 0,
        error: null,
      },
    };
  };
  const emptyCommandDiscovery = (): CommandDiscoveryState => ({
    sessionId: null,
    status: "idle",
    commands: [],
    totalAvailable: 0,
    commandsOmitted: 0,
    error: null,
  });

  const promptAcceptedLivePatch = (
    settled: boolean,
    currentPhase: WebStoreState["livePhase"],
  ) => ({
    liveRunning: currentPhase === "running" || !settled,
    livePhase:
      currentPhase === "running"
        ? ("running" as const)
        : settled
          ? ("idle" as const)
          : ("preparing" as const),
  });

  const store = createStore<WebStoreState>((set, get) => {
    const showError = (error: unknown) => {
      snapshotFailureNotice = null;
      set({
        notice: error instanceof Error ? error.message : String(error),
      });
    };

    const targetMatchesSnapshot = (target: SessionTarget) => {
      const snapshot = get().snapshot;
      return (
        target.epoch === sessionEpoch &&
        get().selectedWorkspace === target.workspacePath &&
        snapshot?.currentSessionId === target.sessionId &&
        isControlledSession(snapshot) &&
        snapshot.selectedSession?.id === target.sessionId &&
        get().selectedPath === snapshot.selectedSession.path &&
        snapshot.selectedSession.cwd === target.workspacePath &&
        (!target.sessionPath ||
          snapshot.selectedSession.path === target.sessionPath)
      );
    };

    const clearCommandDiscovery = () => {
      commandDiscoveryGeneration++;
      commandDiscoveryController?.abort();
      commandDiscoveryController = null;
      set({ commandDiscovery: emptyCommandDiscovery() });
    };

    const applyModel = async (
      model: { provider: string; id: string },
      epoch: number,
      sessionId: string,
      sessionPath: string,
    ) => {
      if (get().modelSelectionPending) return false;
      set({ modelSelectionPending: true });
      try {
        const result = await client.selectModel(
          model.provider,
          model.id,
          sessionId,
          sessionPath,
        );
        if (
          epoch !== sessionEpoch ||
          sessionPath !== get().selectedPath ||
          sessionId !== get().snapshot?.selectedSession?.id
        )
          return false;
        if (
          result.provider !== model.provider ||
          result.id !== model.id ||
          !result.current
        ) {
          throw new Error(
            "Model selection was not confirmed. Please select a model again.",
          );
        }
        const generation = snapshotGeneration;
        let refreshed = await get().actions.refreshSnapshot({ epoch });
        if (
          !refreshed &&
          epoch === sessionEpoch &&
          sessionPath === get().selectedPath &&
          sessionId === get().snapshot?.selectedSession?.id &&
          snapshotGeneration > generation + 1
        ) {
          // A background refresh can supersede this confirmation without
          // changing the Session. Recheck once before abandoning its prompt.
          refreshed = await get().actions.refreshSnapshot({ epoch });
        }
        if (
          !refreshed ||
          epoch !== sessionEpoch ||
          sessionPath !== get().selectedPath ||
          sessionId !== get().snapshot?.selectedSession?.id
        )
          return false;
        const current = get().snapshot?.models.find((item) => item.current);
        if (current?.provider !== model.provider || current.id !== model.id) {
          throw new Error(
            "The Session model changed. Please select a model again.",
          );
        }
        set({ draftModel: null, notice: null });
        return true;
      } catch (error) {
        if (
          epoch === sessionEpoch &&
          sessionPath === get().selectedPath &&
          sessionId === get().snapshot?.selectedSession?.id
        )
          showError(error);
        return false;
      } finally {
        if (epoch === sessionEpoch) set({ modelSelectionPending: false });
      }
    };

    const schedulePendingSnapshotRefresh = (delay = 160) => {
      if (
        refreshInFlight ||
        refreshTimer !== null ||
        pendingSnapshotRefresh === undefined
      )
        return;
      refreshTimer = window.setTimeout(async () => {
        refreshTimer = null;
        const request = pendingSnapshotRefresh;
        pendingSnapshotRefresh = undefined;
        // The host captures snapshot.cursor before reading the projection.
        // Only an accepted canonical snapshot can satisfy an event request.
        if (
          request === undefined ||
          (typeof request === "number" &&
            (get().snapshot?.cursor ?? -1) >= request)
        )
          return;
        refreshInFlight = true;
        try {
          await get().actions.refreshSnapshot();
        } finally {
          refreshInFlight = false;
          schedulePendingSnapshotRefresh();
        }
      }, delay);
    };

    const scheduleSnapshotRefresh = (delay = 160, eventSequence?: number) => {
      if (eventSequence === undefined) pendingSnapshotRefresh = "force";
      else if (pendingSnapshotRefresh !== "force")
        pendingSnapshotRefresh = Math.max(
          pendingSnapshotRefresh ?? 0,
          eventSequence,
        );
      schedulePendingSnapshotRefresh(delay);
    };

    const thinking = createThinkingCoordinator({
      client,
      get,
      set,
      getEpoch: () => sessionEpoch,
      showError,
      scheduleSnapshotRefresh,
    });

    function acceptAuthority(
      snapshot: WebSnapshot,
      next: WebExecutionAuthorityState | undefined,
    ) {
      const previous = snapshot.runtime.executionAuthority;
      if (
        next &&
        (!isControlledSession(snapshot, {
          id: next.sessionId,
          path: next.sessionPath,
        }) ||
          (previous?.authorityId === next.authorityId &&
            previous.revision >= next.revision))
      )
        return;
      authorityEvidence++;
      set({
        snapshot: {
          ...snapshot,
          runtime: { ...snapshot.runtime, executionAuthority: next },
        },
        authorityUnavailable: !next,
        ...(!next?.paused || previous?.generation !== next.generation
          ? { authorityTurn: undefined }
          : {}),
        ...(previous?.authorityId !== next?.authorityId
          ? { authorityPending: undefined }
          : {}),
      });
    }

    const applyRuntimeEvent = (event: WebEvent) => {
      let current = get();
      const detail = event.detail ?? {};
      const eventSessionId = detail.sessionId;
      const sessionTransition = [
        "session_start",
        "session_switched",
        "session_created",
      ].includes(event.type);
      // A snapshot can advance the cursor while a deletion event is in
      // flight. The snapshot does not carry draft cleanup evidence.
      if (
        event.type === "session_deleted" &&
        typeof eventSessionId === "string" &&
        typeof detail.sessionPath === "string"
      ) {
        getComposerDraftMemory().deleteHeldPrompts(
          eventSessionId,
          detail.sessionPath,
        );
      }
      if (current.cursor !== null && event.sequence <= current.cursor) return;
      const queueState =
        event.type === "prompt_held"
          ? "held"
          : event.type === "prompt_blocked"
            ? "blocked"
            : event.type === "prompt_accepted"
              ? "accepted"
              : event.type === "prompt_discarded"
                ? "discarded"
                : undefined;
      set({
        cursor: event.sequence,
        ...(queueState &&
        detail.fromCompactionQueue === true &&
        typeof detail.commandId === "string" &&
        typeof eventSessionId === "string" &&
        typeof detail.sessionPath === "string"
          ? {
              promptQueueEvidence: [
                ...current.promptQueueEvidence
                  .filter((item) => item.commandId !== detail.commandId)
                  .slice(-127),
                {
                  state: queueState,
                  commandId: detail.commandId,
                  sessionId: eventSessionId,
                  sessionPath: detail.sessionPath,
                },
              ],
            }
          : {}),
      });

      if (event.type === "turn_changes") {
        const selected = current.snapshot?.selectedSession;
        if (
          selected &&
          selected.id === eventSessionId &&
          selected.path === detail.sessionPath
        )
          set({
            undoRevision: Math.max(
              current.undoRevision ?? 0,
              Number(detail.revision) || event.sequence,
            ),
          });
        return;
      }
      if (event.type === "execution_authority_changed") {
        const snapshot = current.snapshot;
        if (
          typeof eventSessionId === "string" &&
          typeof detail.sessionPath === "string"
        ) {
          const state =
            (detail.executionAuthority as WebExecutionAuthorityState | null) ??
            undefined;
          if (
            state &&
            (state.sessionId !== eventSessionId ||
              state.sessionPath !== detail.sessionPath)
          )
            return;
          const key = authorityKey(eventSessionId, detail.sessionPath);
          const previous = authorityEvents.get(key)?.state;
          if (
            previous &&
            state &&
            previous.authorityId === state.authorityId &&
            previous.revision > state.revision
          )
            return;
          // The stream cursor advances even while takeover clears controller identity.
          authorityEvents.set(key, { sequence: event.sequence, state });
          if (
            snapshot &&
            isControlledSession(snapshot, {
              id: eventSessionId,
              path: detail.sessionPath,
            })
          )
            acceptAuthority(snapshot, state);
        }
        return;
      }
      const recovery = current.promptAdmissionRecovery;
      const recoveryCommandId = recovery?.commandId;
      const selected = current.snapshot?.selectedSession;
      const matchesSelected =
        selected?.id === eventSessionId &&
        selected?.path === current.selectedPath &&
        (detail.sessionPath === undefined ||
          detail.sessionPath === selected?.path);
      if (
        matchesSelected &&
        recovery?.sessionId === selected?.id &&
        recovery?.sessionPath === selected?.path &&
        typeof detail.commandId === "string" &&
        detail.commandId === recoveryCommandId &&
        [
          "prompt_accepted",
          "prompt_failed",
          "prompt_settled",
          "turn_started",
          "turn_settled",
        ].includes(event.type)
      ) {
        const restoreInputPreview = event.type !== "prompt_failed";
        set({
          promptAdmissionRecovery: null,
          promptAdmissionResolution: recovery
            ? {
                sessionId: recovery.sessionId,
                sessionPath: recovery.sessionPath,
                commandId: recovery.commandId,
                content: recovery.content,
                images: recovery.images,
              }
            : current.promptAdmissionResolution,
          liveMessages:
            restoreInputPreview &&
            recovery &&
            !recovery.delivery?.retryEntryId &&
            !current.liveMessages.some(
              (entry) => entry.key === recovery.optimisticKey,
            )
              ? trimLiveMessages([
                  ...current.liveMessages,
                  {
                    key: recovery.optimisticKey,
                    timestamp: recovery.timestamp ?? event.timestamp,
                    optimistic: {
                      sessionId: recovery.sessionId,
                      sessionPath: recovery.sessionPath,
                      commandId: recovery.commandId,
                      afterEntryId: recovery.afterEntryId ?? null,
                      admitted: event.type === "prompt_accepted",
                    },
                    message: { role: "user", content: recovery.content },
                  },
                ])
              : current.liveMessages,
        });
      }
      if (
        event.type === "prompt_accepted" &&
        matchesSelected &&
        selected &&
        typeof detail.commandId === "string"
      ) {
        set({
          liveMessages: admitPromptProjection(
            get().liveMessages,
            selected.id,
            selected.path,
            detail.commandId,
          ),
        });
      }
      current = get();
      if (event.type === "runtime_changed" || event.type === "settings_changed")
        set(resetModelSearch());
      if (event.type === "runtime_changed") clearCommandDiscovery();

      if (current.sessionSwitching && !sessionTransition) {
        scheduleSnapshotRefresh(160, event.sequence);
        return;
      }
      if (
        typeof eventSessionId === "string" &&
        eventSessionId !== current.snapshot?.currentSessionId &&
        !sessionTransition
      ) {
        scheduleSnapshotRefresh(160, event.sequence);
        return;
      }
      if (
        (detail.message ||
          event.type === "auto_retry_start" ||
          event.type === "auto_retry_end") &&
        typeof detail.sessionPath === "string" &&
        detail.sessionPath !==
          (current.snapshot?.currentSessionPath ??
            current.snapshot?.selectedSession?.path)
      ) {
        scheduleSnapshotRefresh(160, event.sequence);
        return;
      }
      if (
        !sessionTransition &&
        (detail.message || event.type.startsWith("tool_execution_")) &&
        !isControlledSession(current.snapshot)
      ) {
        if (refreshEventTypes.has(event.type))
          scheduleSnapshotRefresh(160, event.sequence);
        return;
      }

      if (current.snapshot) {
        const stored = current.snapshot.runtime.liveTools ?? [];
        const liveTools = reduceLiveTools(stored, event.type, detail);
        if (liveTools !== stored) {
          set({
            snapshot: {
              ...current.snapshot,
              runtime: { ...current.snapshot.runtime, liveTools },
            },
          });
        }
      }
      if (sessionTransition) {
        const eventCommandId = detail.commandId;
        if (
          typeof eventCommandId === "string" &&
          completedActivationIds.has(eventCommandId)
        ) {
          scheduleSnapshotRefresh(160, event.sequence);
          return;
        }
        const eventPath = detail.sessionPath;
        const knownPath = current.snapshot?.sessions.some(
          (session) => session.path === eventPath,
        );
        let belongs = false;
        if (sessionActivation?.kind === "select") {
          belongs = sessionActivation.expectedPath === eventPath;
        } else if (
          sessionActivation?.kind === "create" &&
          sessionActivation.commandId === eventCommandId &&
          event.type === "session_switched" &&
          typeof eventSessionId === "string" &&
          (!sessionActivation.expectedSessionId ||
            sessionActivation.expectedSessionId === eventSessionId) &&
          (typeof eventPath !== "string" || !knownPath)
        ) {
          belongs = true;
        } else if (
          sessionActivation?.kind === "create" &&
          sessionActivation.commandId === eventCommandId &&
          event.type === "session_created" &&
          typeof eventSessionId === "string" &&
          (!sessionActivation.expectedSessionId ||
            eventSessionId === sessionActivation.expectedSessionId)
        ) {
          belongs = true;
        }
        if (belongs && sessionActivation?.epoch !== sessionEpoch) return;
        if (!belongs) {
          if (
            !sessionActivation &&
            current.selectedPath &&
            current.snapshot?.selectedSession?.path === current.selectedPath
          ) {
            clearCommandDiscovery();
            thinking.resetPending();
            set({
              ...resetLivePatch(),
              liveMessages: ownPendingMessages(
                current.liveMessages,
                current.snapshot.selectedSession,
              ),
              // Control moved, but the reader still owns this exact view.
              // Revoke input until the snapshot confirms the new controller;
              // a view-switching placeholder would unmount its history window.
              snapshot: {
                ...current.snapshot,
                currentSessionId: undefined,
                currentSessionPath: undefined,
              },
              modelSelectionPending: false,
            });
            const epoch = sessionEpoch;
            void get().actions.refreshSnapshot({ epoch });
            return;
          }
          clearCommandDiscovery();
          const epoch = ++sessionEpoch;
          thinking.resetPending();
          promptAdmissionToken = null;
          promptAdmission = null;
          set({
            ...resetLivePatch(),
            promptAdmissionPending: false,
            promptAdmissionRecovery: null,
            selectedPath: typeof eventPath === "string" ? eventPath : null,
            draftModel: current.workspaceDraft ? current.draftModel : null,
            modelSelectionPending: false,
            sessionSwitching: true,
          });
          void get()
            .actions.refreshSnapshot({ epoch })
            .then((refreshed) => {
              if (epoch !== sessionEpoch) return;
              set({
                selectedPath: refreshed ? get().selectedPath : null,
                sessionSwitching: false,
              });
            });
        } else {
          set({
            ...resetLivePatch(),
            liveMessages: ownPendingMessages(
              current.liveMessages,
              current.snapshot?.selectedSession,
            ),
          });
        }
      } else if (
        event.type === "prompt_held" ||
        event.type === "prompt_blocked"
      ) {
        if (matchesSelected && Number.isInteger(detail.pendingFollowUps))
          set({ pendingFollowUpsReceipt: Number(detail.pendingFollowUps) });
      } else if (event.type === "prompt_accepted" && matchesSelected) {
        const settled = terminalPromptIds.has(String(detail.commandId ?? ""));
        set({
          ...promptAcceptedLivePatch(settled, current.livePhase),
          ...(current.livePhase !== "running"
            ? retryLivePatch(event.sequence)
            : {}),
          pendingFollowUpsReceipt: Number.isInteger(detail.pendingFollowUps)
            ? Number(detail.pendingFollowUps)
            : current.pendingFollowUpsReceipt,
          pendingSteeringReceipt: Number.isInteger(detail.pendingSteering)
            ? Number(detail.pendingSteering)
            : current.pendingSteeringReceipt,
        });
      } else if (event.type === "turn_started") {
        liveTurnSequence = event.sequence;
        const activeTurn = {
          sessionId: String(detail.sessionId),
          commandId: String(detail.commandId),
          epoch: Number(detail.epoch),
          ...(typeof detail.sessionPath === "string"
            ? { sessionPath: detail.sessionPath }
            : {}),
          ...(typeof detail.promptEntryId === "string"
            ? { promptEntryId: detail.promptEntryId }
            : {}),
          ...(typeof detail.startedAt === "number"
            ? { startedAt: detail.startedAt }
            : {}),
          ...(typeof detail.elapsedMs === "number"
            ? { elapsedMs: detail.elapsedMs }
            : {}),
        };
        set({
          ...retainTurnCancellation(activeTurn),
          activeTurn,
          liveRunning: true,
          livePhase: "running",
          ...retryLivePatch(event.sequence),
          turnTerminalStatus: null,
        });
      } else if (event.type === "agent_start") {
        liveTurnSequence = event.sequence;
        const activeTurn = detail.activeTurn as WebStoreState["activeTurn"];
        set({
          ...(activeTurn
            ? { ...retainTurnCancellation(activeTurn), activeTurn }
            : {}),
          liveRunning: true,
          livePhase: "running",
          ...retryLivePatch(event.sequence),
        });
      } else if (event.type === "turn_settled") {
        rememberBounded(terminalPromptIds, detail.commandId);
        const turn = current.activeTurn;
        if (
          turn?.sessionId === detail.sessionId &&
          turn?.commandId === detail.commandId &&
          turn?.epoch === detail.epoch
        ) {
          liveTurnSequence = event.sequence;
          set({
            ...retainTurnCancellation(null),
            activeTurn: null,
            liveRunning: false,
            livePhase: "idle",
            ...retryLivePatch(event.sequence),
            turnTerminalStatus:
              typeof detail.outcome === "string" ? detail.outcome : null,
          });
        }
      } else if (event.type === "agent_settled") {
        if (!current.activeTurn) liveTurnSequence = event.sequence;
        set({
          pendingFollowUpsReceipt: null,
          pendingSteeringReceipt: null,
          ...retryLivePatch(event.sequence),
          ...(!current.activeTurn
            ? {
                liveRunning: false,
                livePhase: "idle" as const,
              }
            : {}),
        });
      } else if (event.type === "prompt_settled") {
        rememberBounded(terminalPromptIds, detail.commandId);
        if (current.livePhase !== "running")
          set({
            liveRunning: false,
            livePhase: "idle",
            ...retryLivePatch(event.sequence),
          });
      } else if (detail.message && typeof detail.message === "object") {
        const message = detail.message as WebLiveMessage;
        let liveMessages = current.liveMessages;
        const key =
          typeof detail.messageKey === "string"
            ? detail.messageKey
            : `${message.role || "message"}-${event.sequence}`;
        const live = { key, message };
        const index = liveMessages.findIndex((entry) => entry.key === key);
        liveMessages =
          index >= 0
            ? liveMessages.map((entry, entryIndex) =>
                entryIndex === index ? live : entry,
              )
            : trimLiveMessages([...liveMessages, live]);
        const liveKeysChanged = !sameLiveKeys(
          current.liveMessages,
          liveMessages,
        );
        let thinkingStarts = current.thinkingStarts;
        let thinkingDurations = current.thinkingDurations;
        let timingChanged = false;
        if (message.parts?.some((part) => part.type === "thinking")) {
          if (thinkingStarts[key] === undefined) {
            thinkingStarts = { ...thinkingStarts, [key]: Date.now() };
            timingChanged = true;
          }
          if (event.type === "message_end") {
            const identity = thinkingMessageIdentity(message);
            const duration = Date.now() - thinkingStarts[key]!;
            thinkingDurations = { ...thinkingDurations, [key]: duration };
            if (identity) thinkingDurations[identity] = duration;
            rememberPendingTiming(identity ?? key);
            timingChanged = true;
          }
        }
        if (timingChanged || liveKeysChanged) {
          const retained = retainThinkingTiming(
            liveMessages,
            current.snapshot?.selectedSession?.entries,
            thinkingStarts,
            thinkingDurations,
          );
          if (retained) {
            thinkingStarts = retained.thinkingStarts;
            thinkingDurations = retained.thinkingDurations;
            timingChanged = true;
          }
        }
        set({
          liveMessages,
          ...(timingChanged ? { thinkingStarts, thinkingDurations } : {}),
        });
      }

      if (
        event.type === "prompt_discarded" &&
        typeof detail.commandId === "string"
      ) {
        rememberBounded(terminalPromptIds, detail.commandId);
        set({
          liveMessages: get().liveMessages.filter(
            (entry) => entry.optimistic?.commandId !== detail.commandId,
          ),
        });
      }
      if (event.type === "prompt_failed") {
        rememberBounded(terminalPromptIds, detail.commandId);
        const failedActiveTurn =
          typeof detail.commandId === "string" &&
          current.activeTurn?.commandId === detail.commandId;
        set({
          liveMessages: get().liveMessages.filter(
            (entry) =>
              !entry.optimistic ||
              entry.optimistic.commandId !== detail.commandId,
          ),
          ...(failedActiveTurn || current.livePhase !== "running"
            ? {
                liveRunning: false,
                livePhase: "idle" as const,
                ...retryLivePatch(event.sequence),
              }
            : {}),
          notice:
            typeof detail.error === "string" ? detail.error : "Prompt failed",
        });
      }
      if (event.type === "auto_retry_start") {
        liveTurnSequence = event.sequence;
        set({
          liveRunning: true,
          livePhase: "running",
          ...retryLivePatch(event.sequence, {
            ...(typeof detail.attempt === "number"
              ? { attempt: detail.attempt }
              : {}),
            ...(typeof detail.maxAttempts === "number"
              ? { maxAttempts: detail.maxAttempts }
              : {}),
            ...(typeof detail.errorMessage === "string"
              ? { errorMessage: detail.errorMessage }
              : {}),
          }),
        });
      }
      if (event.type === "auto_retry_end") {
        // A recovered request can continue into tools or another model step.
        // Only Pi's settled event ends the run.
        set(retryLivePatch(event.sequence));
      }
      if (event.type === "thinking_level_changed") {
        const projection = get().snapshot?.thinking;
        if (projection && typeof detail.level === "string") {
          thinking.accept({
            ...projection,
            level: detail.level,
            revision: event.sequence,
          });
        }
      }
      if (refreshEventTypes.has(event.type))
        scheduleSnapshotRefresh(160, event.sequence);
    };

    const runEventLoop = async (signal: AbortSignal) => {
      let reconnectDelay = 500;
      let refreshOnConnect = false;
      while (!signal.aborted) {
        let recoveryAttempted = false;
        try {
          if (get().cursor === null) {
            recoveryAttempted = true;
            const ready = await get().actions.refreshSnapshot({
              resetCursor: true,
            });
            if (!ready) throw new Error("snapshot unavailable");
            recoveryAttempted = false;
          }
          if (signal.aborted) return;
          const attempt = { signal, connected: false };
          streamAttempt = attempt;
          const current = () => streamAttempt === attempt && !signal.aborted;
          try {
            await consumeEvents({
              client,
              cursor: get().cursor ?? 0,
              onConnected: () => {
                if (!current()) return;
                attempt.connected = true;
                reconnectDelay = 500;
                set({ connection: "connected" });
                if (refreshOnConnect) {
                  refreshOnConnect = false;
                  scheduleSnapshotRefresh(0);
                }
              },
              onEvent: (event) => {
                if (current()) applyRuntimeEvent(event);
              },
              onHeartbeat: () => {
                if (current()) scheduleSnapshotRefresh(0);
              },
              signal,
            });
          } finally {
            if (streamAttempt === attempt) streamAttempt = null;
          }
        } catch (error) {
          if (signal.aborted) return;
          set({ connection: "reconnecting" });
          const recovered =
            !recoveryAttempted &&
            (await get().actions.refreshSnapshot({
              resetCursor: true,
              replaceStream: true,
            }));
          if (signal.aborted) return;
          refreshOnConnect = !recovered;
          if (!recovered) set(resetLivePatch());
          await waitForReconnect(reconnectDelay, signal);
          reconnectDelay = Math.min(reconnectDelay * 2, 5_000);
          if (error instanceof SyntaxError)
            set({ notice: "Invalid event data" });
        }
      }
    };

    const actions: WebStoreActions = {
      getComposerDraftMemory,
      rememberPromptProjection(sessionId, sessionPath, pairs) {
        const current = get();
        const selected = current.snapshot?.selectedSession;
        if (
          current.selectedPath !== sessionPath ||
          selected?.id !== sessionId ||
          selected.path !== sessionPath
        )
          return;
        const nativeIds = new Set(selected.entries.map((entry) => entry.id));
        const usedIds = new Set(
          current.liveMessages.flatMap((entry) =>
            entry.optimistic?.sessionId === sessionId &&
            entry.optimistic.sessionPath === sessionPath &&
            entry.optimistic.projectedEntryId
              ? [entry.optimistic.projectedEntryId]
              : [],
          ),
        );
        const projections = new Map(
          pairs.map((pair) => [pair.key, pair.entryId]),
        );
        let changed = false;
        const liveMessages = current.liveMessages.map((entry) => {
          const entryId = projections.get(entry.key);
          if (
            !entryId ||
            !nativeIds.has(entryId) ||
            usedIds.has(entryId) ||
            entry.optimistic?.sessionId !== sessionId ||
            entry.optimistic.sessionPath !== sessionPath ||
            !entry.optimistic.admitted ||
            entry.optimistic.projectedEntryId
          )
            return entry;
          changed = true;
          usedIds.add(entryId);
          return {
            ...entry,
            optimistic: { ...entry.optimistic, projectedEntryId: entryId },
            message: { role: "user", content: "" },
          };
        });
        if (changed) set({ liveMessages });
      },
      setHistoryAnchor(anchor) {
        const selected = get().snapshot?.selectedSession;
        if (
          anchor &&
          (selected?.id !== anchor.sessionId ||
            selected.path !== anchor.sessionPath)
        )
          return;
        const current = get().historyAnchor;
        if (
          current?.entryId === anchor?.entryId &&
          current?.sessionId === anchor?.sessionId &&
          current?.sessionPath === anchor?.sessionPath
        )
          return;
        set({ historyAnchor: anchor });
      },
      start() {
        if (streamController) return;
        streamController = new AbortController();
        void runEventLoop(streamController.signal);
      },
      stop() {
        streamAttempt = null;
        streamController?.abort();
        streamController = null;
        if (refreshTimer !== null) window.clearTimeout(refreshTimer);
        refreshTimer = null;
        pendingSnapshotRefresh = undefined;
        thinking.resetPending();
        clearCommandDiscovery();
      },
      async refreshSnapshot(options = {}) {
        const epoch = options.epoch ?? sessionEpoch;
        const generation = ++snapshotGeneration;
        const requestedPath = get().selectedPath;
        try {
          const anchor = get().historyAnchor;
          const linked =
            sessionLink?.path === requestedPath ? sessionLink : null;
          const snapshot = linked
            ? await client.snapshot(requestedPath, undefined, linked.id)
            : anchor && anchor.sessionPath === requestedPath
              ? await client.snapshot(requestedPath, anchor)
              : await client.snapshot(requestedPath);
          if (epoch !== sessionEpoch || generation !== snapshotGeneration)
            return false;
          if (
            linked &&
            (snapshot.selectedSession?.id !== linked.id ||
              snapshot.selectedSession.path !== linked.path)
          )
            throw new WebApiError(
              i18n.t("sessionLinkUnavailable"),
              409,
              "SESSION_CONFLICT",
            );
          if (linked) sessionLink = null;
          const hasCurrent = typeof snapshot.currentSessionId === "string";
          const currentSession = hasCurrent
            ? snapshot.sessions.find((session) =>
                isControlledSession(snapshot, session),
              )
            : undefined;
          const selectedIsCurrent = hasCurrent
            ? isControlledSession(snapshot)
            : snapshot.selectedSession === undefined;
          const selectedIsKnown = snapshot.selectedSession
            ? snapshot.sessions.some(
                (session) =>
                  session.id === snapshot.selectedSession!.id &&
                  session.path === snapshot.selectedSession!.path,
              )
            : !hasCurrent;
          const requestedExists =
            !requestedPath ||
            snapshot.sessions.some((session) => session.path === requestedPath);
          const requestedMatches =
            !requestedPath || snapshot.selectedSession?.path === requestedPath;
          if (
            !requestedExists ||
            !requestedMatches ||
            !selectedIsKnown ||
            (!requestedPath && !selectedIsCurrent)
          ) {
            set({ selectedPath: null });
            if (!options.canonicalRetry) {
              return actions.refreshSnapshot({
                ...options,
                canonicalRetry: true,
                epoch,
              });
            }
            return false;
          }
          const selectedSessionWorkspace = snapshot.selectedSession?.cwd;
          const activeWorkspace = snapshot.workspaces.find(
            (workspace) => workspace.current,
          )?.path;
          const retainedWorkspace = snapshot.workspaces.some(
            (workspace) => workspace.path === get().selectedWorkspace,
          )
            ? get().selectedWorkspace
            : undefined;
          const selectedWorkspace = get().workspaceDraft
            ? get().selectedWorkspace
            : (selectedSessionWorkspace ??
              activeWorkspace ??
              retainedWorkspace ??
              null);
          const shouldReset = options.resetCursor;
          const prior = get().snapshot;
          const priorAuthority = prior?.runtime.executionAuthority;
          const incoming = snapshot.runtime.executionAuthority;
          if (options.replaceStream) authorityEvents.clear();
          const controller =
            snapshot.currentSessionId && snapshot.currentSessionPath
              ? {
                  id: snapshot.currentSessionId,
                  path: snapshot.currentSessionPath,
                }
              : currentSession;
          const key =
            controller && authorityKey(controller.id, controller.path);
          const evidence = key ? authorityEvents.get(key) : undefined;
          const pending =
            evidence && evidence.sequence > snapshot.cursor
              ? evidence
              : undefined;
          let confirmed = incoming;
          if (
            pending &&
            (!pending.state ||
              !incoming ||
              pending.state.authorityId !== incoming.authorityId ||
              pending.state.revision > incoming.revision)
          )
            confirmed = pending.state;
          if (
            !options.replaceStream &&
            priorAuthority &&
            confirmed &&
            priorAuthority.authorityId === confirmed.authorityId &&
            priorAuthority.revision > confirmed.revision &&
            controller &&
            isControlledSession(prior, controller)
          )
            confirmed = priorAuthority;
          if (confirmed !== incoming)
            snapshot.runtime = {
              ...snapshot.runtime,
              executionAuthority: confirmed,
            };
          // Retain the controller's ordering floor even after a confirming snapshot.
          // Other handoff entries expire once the snapshot covers their sequence.
          for (const [identity, event] of authorityEvents) {
            if (event.sequence <= snapshot.cursor && identity !== key)
              authorityEvents.delete(identity);
          }
          if (key && evidence && !pending)
            authorityEvents.set(key, {
              sequence: snapshot.cursor,
              state: confirmed,
            });
          if (confirmed && !pending) authorityEvidence++;
          if (
            get().snapshot?.selectedSession?.path !==
            snapshot.selectedSession?.path
          ) {
            // Canonical recovery can change files without a switch event,
            // including copies with the same embedded Session ID.
            thinking.resetPending();
            thinking.resetGate();
          }
          if (shouldReset) {
            // A cursor reset means a fresh stream (e.g. host restart), whose
            // sequence restarts at 0. The old revision gate would reject every
            // projection below the old floor and freeze the picker.
            thinking.resetGate();
          }
          const previousSessionId = get().snapshot?.currentSessionId;
          const previousController = get().snapshot?.sessions.find((session) =>
            isControlledSession(get().snapshot, session),
          );
          const controllerChanged =
            previousSessionId !== snapshot.currentSessionId ||
            previousController?.path !== currentSession?.path;
          const selectionChanged =
            get().snapshot?.selectedSession?.id !==
              snapshot.selectedSession?.id ||
            get().snapshot?.selectedSession?.path !==
              snapshot.selectedSession?.path;
          let collapsed = get().collapsed;
          if (
            selectionChanged &&
            !get().workspaceDraft &&
            snapshot.selectedSession
          ) {
            const summary = snapshot.sessions.find(
              (session) =>
                session.id === snapshot.selectedSession!.id &&
                session.path === snapshot.selectedSession!.path,
            );
            const project =
              summary?.workspacePath ?? snapshot.selectedSession.cwd;
            if (
              !summary?.archived &&
              !summary?.ungrouped &&
              collapsed.has(project)
            ) {
              collapsed = new Set(collapsed);
              collapsed.delete(project);
              persist(collapsedWorkspacesStorageKey, [...collapsed]);
            }
          }
          const previous = get().snapshot;
          const modelSearchChanged =
            shouldReset ||
            controllerChanged ||
            selectionChanged ||
            previous?.currentSessionPath !== snapshot.currentSessionPath ||
            JSON.stringify(previous?.models) !==
              JSON.stringify(snapshot.models) ||
            previous?.truncation.modelsOmitted !==
              snapshot.truncation.modelsOmitted;
          if (controllerChanged) {
            clearCommandDiscovery();
            thinking.resetPending();
            thinking.resetGate();
          }
          const recoveredSnapshotNotice =
            snapshotFailureNotice !== null &&
            get().notice === snapshotFailureNotice;
          snapshotFailureNotice = null;
          if (shouldReset || controllerChanged || selectionChanged)
            liveTurnSequence = 0;
          const preserveLiveTurn = liveTurnSequence > snapshot.cursor;
          const activeTurn = preserveLiveTurn
            ? get().activeTurn
            : (snapshot.runtime.activeTurn ?? null);
          // Retry events can arrive while an older snapshot is in flight.
          // Preserve both live retry facts and explicit settlement until that
          // snapshot catches up; a new stream or Session starts a new scope.
          const preserveLiveRetry =
            !shouldReset &&
            !controllerChanged &&
            !selectionChanged &&
            liveRetrySequence > snapshot.cursor;
          const execution = snapshot.selectedExecution;
          const snapshotRetry =
            selectedIsCurrent &&
            snapshot.runtime.status === "running" &&
            execution?.sessionId === snapshot.selectedSession?.id &&
            execution?.sessionPath === snapshot.selectedSession?.path &&
            execution?.status === "running"
              ? (execution.retry ?? null)
              : null;
          const liveRetry = preserveLiveRetry ? get().liveRetry : snapshotRetry;
          set({
            ...(recoveredSnapshotNotice ? { notice: null } : {}),
            ...(shouldReset || controllerChanged || selectionChanged
              ? {
                  ...resetLivePatch(),
                  liveMessages: ownPendingMessages(
                    get().liveMessages,
                    snapshot.selectedSession,
                  ),
                }
              : {}),
            connection:
              streamAttempt?.connected && !streamAttempt.signal.aborted
                ? "connected"
                : get().connection,
            cursor:
              (shouldReset &&
                (options.replaceStream || !streamAttempt) &&
                !pending) ||
              get().cursor === null
                ? snapshot.cursor
                : Math.max(get().cursor ?? 0, snapshot.cursor),
            undoRevision: Math.max(
              get().undoRevision ?? 0,
              snapshot.runtime.undoRevision ?? 0,
            ),
            authorityUnavailable:
              !snapshot.runtime.executionAuthority &&
              Boolean(
                pending ||
                  (!controllerChanged &&
                    (priorAuthority || get().authorityUnavailable)),
              ),
            ...(priorAuthority?.authorityId !==
            snapshot.runtime.executionAuthority?.authorityId
              ? { authorityPending: undefined }
              : {}),
            ...(priorAuthority?.authorityId !==
              snapshot.runtime.executionAuthority?.authorityId ||
            priorAuthority?.generation !==
              snapshot.runtime.executionAuthority?.generation
              ? { authorityTurn: undefined }
              : {}),
            ...retainTurnCancellation(activeTurn),
            activeTurn,
            livePhase: preserveLiveTurn
              ? get().livePhase
              : snapshot.runtime.status === "running"
                ? "running"
                : !get().promptAdmissionPending && !promptAdmission
                  ? "idle"
                  : get().livePhase,
            liveRetry,
            liveRunning: preserveLiveTurn
              ? get().liveRunning
              : snapshot.runtime.status === "running"
                ? true
                : !get().promptAdmissionPending && !promptAdmission
                  ? false
                  : get().liveRunning,
            selectedPath: snapshot.selectedSession?.path ?? null,
            selectedWorkspace,
            collapsed,
            snapshot,
            ...(modelSearchChanged ? resetModelSearch() : {}),
          });
          if (!preserveLiveRetry) liveRetrySequence = snapshot.cursor;
          if (!(shouldReset || controllerChanged || selectionChanged)) {
            const retained = retainThinkingTiming(
              get().liveMessages,
              snapshot.selectedSession?.entries,
              get().thinkingStarts,
              get().thinkingDurations,
            );
            if (retained) set(retained);
          }
          thinking.accept();
          return true;
        } catch (error) {
          if (epoch !== sessionEpoch || generation !== snapshotGeneration)
            return false;
          if (
            sessionLink?.path === requestedPath &&
            error instanceof WebApiError &&
            [400, 404, 409].includes(error.status)
          ) {
            sessionLink = null;
            set({ selectedPath: null, workspaceDraft: true });
            const refreshed = await actions.refreshSnapshot({
              ...options,
              epoch,
            });
            if (epoch === sessionEpoch)
              set({ notice: i18n.t("sessionLinkUnavailable") });
            return refreshed;
          }
          set({ connection: "unavailable" });
          showError(error);
          const notice = get().notice;
          snapshotFailureNotice = typeof notice === "string" ? notice : null;
          return false;
        }
      },
      async chooseWorkspace() {
        const epoch = sessionEpoch;
        try {
          const result = await client.chooseWorkspace();
          if (epoch !== sessionEpoch) return;
          if (result.cancelled || !result.path) return;
          actions.setWorkspace(result.path);
          await actions.refreshSnapshot();
        } catch (error) {
          if (epoch === sessionEpoch) showError(error);
        }
      },
      setWorkspace(path) {
        const current = get();
        if (path === current.selectedWorkspace && !current.sessionSwitching)
          return;
        ++sessionEpoch;
        creationRetry = null;
        thinking.resetPending();
        clearCommandDiscovery();
        promptAdmissionToken = null;
        promptAdmission = null;
        set({
          ...resetLivePatch(),
          ...resetModelSearch(),
          selectedWorkspace: path,
          createdSession: null,
          workspaceDraft: true,
          sessionSwitching: false,
          modelSelectionPending: false,
          promptAdmissionPending: false,
          promptAdmissionRecovery: null,
          notice: null,
        });
      },
      async renameWorkspace(path, name) {
        try {
          await client.renameWorkspace(path, name);
          await actions.refreshSnapshot();
        } catch (error) {
          showError(error);
          throw error;
        }
      },
      async removeWorkspace(path) {
        try {
          await client.removeWorkspace(path);
          if (get().selectedWorkspace === path) clearCommandDiscovery();
          if (get().workspaceDraft && get().selectedWorkspace === path)
            set({ selectedWorkspace: null });
          await actions.refreshSnapshot();
          return true;
        } catch (error) {
          showError(error);
          return false;
        }
      },
      async prepareSession() {
        if (get().sessionSwitching || get().modelSelectionPending) return null;
        if (!get().selectedWorkspace) await actions.chooseWorkspace();
        const state = get();
        const workspace = state.selectedWorkspace;
        if (!workspace || state.sessionSwitching || state.modelSelectionPending)
          return null;
        const session = state.snapshot?.selectedSession;
        if (!state.workspaceDraft && session) {
          if (state.selectedPath !== session.path || session.cwd !== workspace)
            return null;
          const target = {
            epoch: sessionEpoch,
            sessionId: session.id,
            sessionPath: session.path,
            workspacePath: workspace,
          };
          if (
            !isControlledSession(state.snapshot) &&
            !(await actions.selectSession(session.path, session.id))
          )
            return null;
          return targetMatchesSnapshot(target) ? target : null;
        }
        return actions.createSession(workspace);
      },
      async createSession(workspacePath) {
        if (!workspacePath || get().modelSelectionPending) return null;
        const epoch = ++sessionEpoch;
        thinking.resetPending();
        clearCommandDiscovery();
        const commandId =
          (creationRetry?.workspacePath === workspacePath
            ? creationRetry.commandId
            : undefined) ??
          globalThis.crypto?.randomUUID?.() ??
          `web-create-${Date.now()}-${epoch}`;
        creationRetry = { workspacePath, commandId };
        promptAdmissionToken = null;
        promptAdmission = null;
        set({
          ...resetLivePatch(),
          ...resetModelSearch(),
          mobileSidebarOpen: false,
          promptAdmissionPending: false,
          promptAdmissionRecovery: null,
          selectedPath: null,
          selectedWorkspace: workspacePath,
          createdSession: null,
          workspaceDraft: true,
          sessionSwitching: true,
        });
        let created: SessionTarget | null = null;
        const creation = sessionSelectionTail.then(async () => {
          if (epoch !== sessionEpoch) return;
          sessionActivation = {
            commandId,
            epoch,
            expectedPath: null,
            kind: "create",
          };
          try {
            const result = await client.createSession(workspacePath, commandId);
            if (epoch !== sessionEpoch) return;
            if (
              result.cancelled ||
              result.commandId !== commandId ||
              typeof result.sessionId !== "string" ||
              !result.sessionId ||
              result.sessionId.length > 128 ||
              (result.sessionPath !== undefined && !result.sessionPath)
            ) {
              throw new Error(
                "Session creation did not return a valid target identity.",
              );
            }
            const target: SessionTarget = {
              epoch,
              sessionId: result.sessionId,
              sessionPath: result.sessionPath ?? null,
              workspacePath,
            };
            if (sessionActivation?.epoch === epoch) {
              sessionActivation.expectedSessionId = target.sessionId;
              sessionActivation.expectedPath = target.sessionPath;
            }
            set({ selectedPath: target.sessionPath });
            let refreshed = await actions.refreshSnapshot({ epoch });
            if (!refreshed && epoch === sessionEpoch) {
              // A Session event may start a newer snapshot while this
              // authoritative creation refresh is in flight. Retry once so
              // the receipt can still be checked against canonical Pi state.
              refreshed = await actions.refreshSnapshot({ epoch });
            }
            if (epoch !== sessionEpoch) return;
            if (!refreshed) {
              throw new Error(
                "The created Session could not be confirmed. Please try again.",
              );
            }
            if (!targetMatchesSnapshot(target)) {
              creationRetry = null;
              showError(
                new Error(
                  "The created Session is no longer active in the selected workspace. Please try again.",
                ),
              );
              return;
            }
            const sessionPath = get().selectedPath;
            if (!sessionPath) return;
            target.sessionPath = sessionPath;
            set({
              workspaceDraft: false,
              createdSession: target,
              notice: null,
            });
            const draft = get().draftModel;
            if (
              draft &&
              !(await applyModel(draft, epoch, target.sessionId, sessionPath))
            ) {
              return;
            }
            if (get().workspaceDraft || !targetMatchesSnapshot(target)) {
              creationRetry = null;
              showError(
                new Error(
                  "The created Session is no longer active in the selected workspace. Please try again.",
                ),
              );
              return;
            }
            created = target;
            creationRetry = null;
          } catch (error) {
            if (epoch !== sessionEpoch) return;
            set({ selectedPath: null });
            showError(error);
            await actions.refreshSnapshot({ epoch });
          } finally {
            rememberBounded(completedActivationIds, commandId);
            if (sessionActivation?.epoch === epoch) sessionActivation = null;
            if (epoch === sessionEpoch) set({ sessionSwitching: false });
          }
        });
        sessionSelectionTail = creation.catch(() => undefined);
        await creation;
        return epoch === sessionEpoch ? created : null;
      },
      async selectSession(path, expectedSessionId) {
        if (!path) return false;
        const current = get();
        if (
          pendingSessionSelection?.path === path &&
          pendingSessionSelection.epoch === sessionEpoch
        ) {
          const pending = pendingSessionSelection;
          set({ mobileSidebarOpen: false });
          const selected = await pending.promise;
          const settled = get();
          return (
            selected &&
            pending.epoch === sessionEpoch &&
            settled.selectedPath === path &&
            settled.snapshot?.selectedSession?.path === path &&
            (!expectedSessionId ||
              settled.snapshot.selectedSession.id === expectedSessionId) &&
            !settled.workspaceDraft &&
            isControlledSession(settled.snapshot)
          );
        }
        if (
          !current.workspaceDraft &&
          !current.sessionSwitching &&
          current.selectedPath === path &&
          current.snapshot?.selectedSession?.path === path &&
          (!expectedSessionId ||
            current.snapshot.selectedSession.id === expectedSessionId) &&
          isControlledSession(current.snapshot)
        ) {
          set({ mobileSidebarOpen: false });
          return true;
        }
        creationRetry = null;
        const sameView =
          !current.workspaceDraft &&
          current.selectedPath === path &&
          current.snapshot?.selectedSession?.path === path;
        clearCommandDiscovery();
        set({
          ...resetModelSearch(),
          workspaceDraft: false,
          ...(sameView ? {} : { draftModel: null, createdSession: null }),
          modelSelectionPending: false,
        });
        const epoch = sameView ? sessionEpoch : ++sessionEpoch;
        thinking.resetPending();
        if (!sameView) {
          promptAdmissionToken = null;
          promptAdmission = null;
        }
        set({
          ...resetLivePatch(),
          liveMessages: sameView
            ? ownPendingMessages(
                current.liveMessages,
                current.snapshot?.selectedSession,
              )
            : [],
          mobileSidebarOpen: false,
          promptAdmissionPending: sameView
            ? current.promptAdmissionPending
            : false,
          promptAdmissionRecovery: sameView
            ? current.promptAdmissionRecovery
            : null,
          selectedPath: path,
          sessionSwitching: true,
        });
        const selection = sessionSelectionTail.then(async () => {
          if (epoch !== sessionEpoch) return false;
          sessionActivation = { epoch, expectedPath: path, kind: "select" };
          try {
            const receipt = await (expectedSessionId
              ? client.selectSession(path, expectedSessionId)
              : client.selectSession(path));
            if (epoch !== sessionEpoch) return false;
            if (receipt.cancelled) {
              if (!sameView) set({ selectedPath: null });
              await actions.refreshSnapshot({ epoch });
              return false;
            }
            const refreshed = await actions.refreshSnapshot({ epoch });
            if (epoch !== sessionEpoch) return false;
            if (!refreshed && !sameView) {
              set({ selectedPath: null });
            }
            return (
              refreshed &&
              get().selectedPath === path &&
              get().snapshot?.selectedSession?.path === path &&
              (!expectedSessionId ||
                get().snapshot?.selectedSession?.id === expectedSessionId) &&
              !get().workspaceDraft &&
              isControlledSession(get().snapshot)
            );
          } catch (error) {
            if (epoch !== sessionEpoch) return false;
            if (!sameView) set({ selectedPath: null });
            showError(error);
            await actions.refreshSnapshot({ epoch });
            return false;
          } finally {
            if (sessionActivation?.epoch === epoch) sessionActivation = null;
            if (epoch === sessionEpoch) set({ sessionSwitching: false });
          }
        });
        sessionSelectionTail = selection.then(
          () => undefined,
          () => undefined,
        );
        pendingSessionSelection = { path, epoch, promise: selection };
        try {
          return await selection;
        } finally {
          if (pendingSessionSelection?.promise === selection)
            pendingSessionSelection = null;
        }
      },
      async navigateToMessage(anchor, signal) {
        const request = ++navigationSequence;
        try {
          if (signal?.aborted) return false;
          if ((await actions.selectSession(anchor.sessionPath)) === false)
            return false;
          const epoch = sessionEpoch;
          const selected = get().snapshot?.selectedSession;
          if (
            signal?.aborted ||
            request !== navigationSequence ||
            get().sessionSwitching ||
            selected?.id !== anchor.sessionId ||
            selected.path !== anchor.sessionPath
          )
            return false;
          const window = await client.sessionMessageWindow(anchor, signal);
          if (
            signal?.aborted ||
            request !== navigationSequence ||
            epoch !== sessionEpoch
          )
            return false;
          const confirmed = get().snapshot?.selectedSession;
          if (
            confirmed?.id !== anchor.sessionId ||
            confirmed.path !== anchor.sessionPath ||
            window.id !== anchor.sessionId ||
            window.path !== anchor.sessionPath ||
            window.history?.anchorEntryId !== anchor.entryId ||
            window.history.anchorOnBranch !== true ||
            !window.entries.some((entry) => entry.id === anchor.entryId)
          )
            return false;
          set({
            historyNavigation: {
              ...anchor,
              session: window,
              revision: (get().historyNavigation?.revision ?? 0) + 1,
            },
          });
          return true;
        } catch {
          // A failed read never replaces a verified reading window. The caller
          // owns feedback for its current request; an obsolete failure is inert.
          return false;
        }
      },
      async editMessage(anchor, content) {
        return actions.forkMessage(anchor, { mode: "edit", content });
      },
      async regenerateMessage(anchor) {
        return actions.forkMessage(anchor, { mode: "regenerate" });
      },
      acknowledgeRestoredPromptDraft(commandId) {
        if (get().restoredPromptDraft?.commandId === commandId)
          set({ restoredPromptDraft: null });
      },
      async cancelSessionFork() {
        const request = forkRequest;
        if (
          !request ||
          request.scope !== "conversation" ||
          !get().sessionForkPending ||
          get().sessionForkCancellation
        )
          return;
        const epoch = sessionEpoch;
        set({ sessionForkCancellation: "requesting" });
        try {
          const result = await client.cancelSessionFork({
            commandId: request.commandId,
            sessionId: request.sessionId,
            sessionPath: request.sessionPath,
          });
          if (forkRequest === request && get().sessionForkPending) {
            set({
              sessionForkCancellation:
                result.state === "not-found" ? null : result.state,
            });
            if (result.state === "not-found")
              set({ notice: i18n.t("sidebarForkCancelUnconfirmed") });
          }
          // A cancellation request is not a terminal receipt. The original
          // fork response still owns whether a child was actually created.
        } catch (error) {
          if (epoch === sessionEpoch && get().sessionForkPending) {
            set({ sessionForkCancellation: null });
            showError(error);
          }
        }
      },
      async forkConversation(path, id, environment = "local") {
        if (
          get().sessionForkPending ||
          get().sessionSwitching ||
          deletingSession
        )
          return false;
        if (!(await actions.selectSession(path, id))) return false;
        return actions.forkMessage({
          scope: "conversation",
          sessionPath: path,
          sessionId: id,
          environment,
        });
      },
      async forkMessage(anchor, rerun) {
        const conversation =
          "scope" in anchor && anchor.scope === "conversation";
        if (conversation && rerun) return false;
        if (
          rerun?.mode === "edit" &&
          (!rerun.content.trim() ||
            rerun.content.length > WEB_PROMPT_MAX_TEXT_LENGTH)
        )
          return false;
        const initial = get();
        const selected = initial.snapshot?.selectedSession;
        if (initial.sessionForkPending || deletingSession) return false;
        if (
          !selected ||
          initial.workspaceDraft ||
          initial.sessionSwitching ||
          initial.promptAdmissionPending ||
          initial.promptAdmissionRecovery ||
          (!conversation &&
            (initial.liveRunning ||
              initial.activeTurn ||
              initial.snapshot?.runtime.status !== "idle")) ||
          initial.modelSelectionPending ||
          !isControlledSession(initial.snapshot) ||
          selected.id !== anchor.sessionId ||
          selected.path !== anchor.sessionPath ||
          initial.selectedPath !== anchor.sessionPath ||
          selected.path.startsWith("current:")
        ) {
          set({ notice: i18n.t("forkSessionUnavailable") });
          return false;
        }
        const entryId = "entryId" in anchor ? anchor.entryId : undefined;
        const request: WebSessionForkRequest =
          forkRequest?.sessionId === anchor.sessionId &&
          forkRequest.sessionPath === anchor.sessionPath &&
          forkRequest.entryId === entryId &&
          (forkRequest.scope === "conversation") === conversation &&
          (!conversation ||
            (forkRequest.scope === "conversation" &&
              (forkRequest.environment ?? "local") ===
                (anchor.environment ?? "local"))) &&
          JSON.stringify(forkRequest.rerun) === JSON.stringify(rerun)
            ? forkRequest
            : {
                sessionId: anchor.sessionId,
                sessionPath: anchor.sessionPath,
                ...(conversation
                  ? {
                      scope: "conversation" as const,
                      ...(anchor.environment === "worktree"
                        ? { environment: "worktree" as const }
                        : {}),
                    }
                  : { entryId: entryId!, ...(rerun ? { rerun } : {}) }),
                commandId:
                  globalThis.crypto?.randomUUID?.() ??
                  `web-fork-${Date.now()}-${++navigationSequence}`,
              };
        forkRequest = request;
        const epoch = sessionEpoch;
        let ownedEpoch = epoch;
        set({
          sessionForkPending: true,
          sessionForkCancellation: null,
          sessionForkEnvironment: conversation
            ? (anchor.environment ?? "local")
            : undefined,
          notice: null,
        });
        try {
          const result = await client.forkSession(request);
          if (
            epoch !== sessionEpoch ||
            get().selectedPath !== anchor.sessionPath
          )
            return false;
          if (
            result.commandId !== request.commandId ||
            result.source.sessionId !== anchor.sessionId ||
            result.source.sessionPath !== anchor.sessionPath ||
            (!conversation && result.source.entryId !== entryId) ||
            !result.source.entryId
          )
            throw new Error(i18n.t("forkSessionUncertain"));
          if (result.state !== "forked") {
            set({
              notice: [
                i18n.t(
                  result.state === "cancelled"
                    ? "forkSessionCancelled"
                    : "forkSessionUncertain",
                ),
                result.reason,
                result.preservedWorktreePath
                  ? i18n.t("sidebarForkWorktreePreserved", {
                      path: result.preservedWorktreePath,
                    })
                  : undefined,
              ]
                .filter(Boolean)
                .join(" "),
            });
            if (result.state === "cancelled") forkRequest = null;
            else await actions.refreshSnapshot({ epoch });
            return false;
          }
          if (
            !result.sessionId ||
            !result.sessionPath ||
            result.sessionId === anchor.sessionId ||
            result.sessionPath === anchor.sessionPath
          )
            throw new Error(i18n.t("forkSessionUncertain"));
          const nextEpoch = ++sessionEpoch;
          ownedEpoch = nextEpoch;
          promptAdmission = null;
          promptAdmissionToken = null;
          thinking.resetPending();
          clearCommandDiscovery();
          set({
            ...resetLivePatch(),
            ...resetModelSearch(),
            selectedPath: result.sessionPath,
            historyAnchor: null,
            historyNavigation: null,
            createdSession: null,
            draftModel: null,
            sessionSwitching: true,
          });
          let confirmed = await actions.refreshSnapshot({ epoch: nextEpoch });
          if (
            !confirmed &&
            nextEpoch === sessionEpoch &&
            get().selectedPath === result.sessionPath
          ) {
            // A concurrent refresh may supersede this confirmation. Recheck
            // canonical state once without repeating the fork or prompt.
            confirmed = await actions.refreshSnapshot({ epoch: nextEpoch });
          }
          if (nextEpoch !== sessionEpoch) return false;
          let current = get().snapshot;
          // A delivered fork whose response was lost can be replayed after the
          // reader reactivates its source. Reopen the exact saved child, never
          // issue another fork or assume the replay also changed the controller.
          if (
            result.replayed &&
            confirmed &&
            current?.selectedSession?.id === result.sessionId &&
            current.selectedSession.path === result.sessionPath &&
            !isControlledSession(current)
          ) {
            confirmed =
              (await actions.selectSession(
                result.sessionPath,
                result.sessionId,
              )) === true;
            if (nextEpoch !== sessionEpoch) return false;
            current = get().snapshot;
          }
          if (
            !confirmed ||
            get().selectedPath !== result.sessionPath ||
            current?.selectedSession?.id !== result.sessionId ||
            current.selectedSession.path !== result.sessionPath ||
            !isControlledSession(current)
          ) {
            set({ notice: i18n.t("forkSessionUncertain") });
            return false;
          }
          forkRequest = null;
          if (rerun) {
            const prompt = result.prompt;
            if (
              !prompt ||
              typeof prompt.content !== "string" ||
              !Array.isArray(prompt.images)
            )
              throw new Error(i18n.t("forkSessionUncertain"));
            // The native fork owns ancestry; the existing prompt admission path
            // owns delivery, exact-target checks, retries and terminal events.
            set({ sessionForkPending: false, sessionSwitching: false });
            const sending = actions.sendPrompt(
              prompt.content,
              prompt.images,
              undefined,
              undefined,
              {
                epoch: nextEpoch,
                sessionId: result.sessionId,
                sessionPath: result.sessionPath,
                workspacePath: current.selectedSession.cwd,
              },
            );
            const submittedId =
              [...get().liveMessages]
                .reverse()
                .find(
                  (entry) =>
                    entry.optimistic?.sessionId === result.sessionId &&
                    entry.optimistic?.sessionPath === result.sessionPath,
                )?.optimistic?.commandId ?? request.commandId;
            const accepted = await sending;
            if (
              nextEpoch !== sessionEpoch ||
              get().selectedPath !== result.sessionPath
            )
              return false;
            if (!accepted) {
              // An uncertain admission already retains its full recovery draft.
              // A confirmed rejection needs the same text/images in the new
              // composer's draft, without describing rejection as uncertainty.
              if (!get().promptAdmissionRecovery)
                set({
                  restoredPromptDraft: {
                    sessionId: result.sessionId,
                    sessionPath: result.sessionPath,
                    commandId: submittedId,
                    content: prompt.content,
                    images: prompt.images,
                  },
                });
              return false;
            }
            set({
              notice: {
                kind: "success",
                message: i18n.t("messageRerunStarted"),
              },
            });
            return true;
          }
          set({
            notice: { kind: "success", message: i18n.t("forkSessionCreated") },
          });
          return true;
        } catch (error) {
          if (ownedEpoch === sessionEpoch) {
            if (
              error instanceof WebApiError &&
              [
                "SESSION_CONFLICT",
                "SESSION_FORK_UNAVAILABLE",
                "SESSION_FORK_CAPACITY",
              ].includes(error.code ?? "")
            ) {
              forkRequest = null;
              set({
                notice: conversation
                  ? error.message
                  : i18n.t("forkSessionUnavailable"),
              });
            } else set({ notice: i18n.t("forkSessionUncertain") });
          }
          return false;
        } finally {
          set({
            sessionForkPending: false,
            sessionForkCancellation: null,
            sessionForkEnvironment: undefined,
          });
          if (
            sessionEpoch === ownedEpoch &&
            ownedEpoch !== epoch &&
            get().sessionSwitching
          )
            set({ sessionSwitching: false });
        }
      },
      async savePreferences(patch) {
        try {
          await client.savePreferences(patch);
          await actions.refreshSnapshot();
        } catch (error) {
          showError(error);
          throw error;
        }
      },
      async renameSession(path, name) {
        try {
          await client.renameSession(path, name);
          await actions.refreshSnapshot();
        } catch (error) {
          showError(error);
          throw error;
        }
      },
      async releaseSessionWorktree(target) {
        const key = JSON.stringify([
          target.sessionId,
          target.sessionPath,
          target.worktreePath,
        ]);
        const previous = worktreeReleases.get(key);
        if (previous?.pending) return previous.pending;
        if (!previous && worktreeReleases.size >= 128) {
          // A preserved receipt is terminal and caused no removal. Its next
          // explicit retry gets a new command anyway; uncertain IDs stay put.
          const settled = [...worktreeReleases].find(
            ([, item]) => item.state === "preserved" && !item.pending,
          );
          if (settled) worktreeReleases.delete(settled[0]);
          else throw new Error(i18n.t("managedWorktreeRecoveryFull"));
        }
        const request = {
          commandId:
            previous?.state === "uncertain"
              ? previous.commandId
              : crypto.randomUUID(),
          state: "uncertain" as "preserved" | "uncertain",
          pending: undefined as Promise<WebWorktreeReleaseResult> | undefined,
        };
        worktreeReleases.set(key, request);
        request.pending = (async () => {
          try {
            const result = await client.releaseSessionWorktree({
              ...target,
              commandId: request.commandId,
            });
            if (
              result.commandId !== request.commandId ||
              result.sessionId !== target.sessionId ||
              result.sessionPath !== target.sessionPath ||
              result.worktreePath !== target.worktreePath ||
              !["removed", "preserved", "uncertain"].includes(result.state)
            )
              throw new Error(i18n.t("managedWorktreeUncertain"));
            if (result.state === "removed") worktreeReleases.delete(key);
            else request.state = result.state;
            return result;
          } finally {
            request.pending = undefined;
          }
        })();
        return request.pending;
      },
      async deleteSession(path, id, commandId) {
        if (
          deletingSession ||
          get().sessionForkPending ||
          get().sessionSwitching
        )
          return false;
        deletingSession = true;
        const epoch = sessionEpoch;
        try {
          const result = await client.deleteSession({
            sessionPath: path,
            sessionId: id,
            commandId,
          });
          if (
            result.commandId !== commandId ||
            result.sessionId !== id ||
            result.sessionPath !== path
          )
            throw new Error(i18n.t("sessionDeleteUncertain"));
          if (result.state !== "deleted") {
            if (epoch === sessionEpoch) {
              await actions.refreshSnapshot({ epoch });
              set({
                notice: i18n.t(
                  result.state === "cancelled"
                    ? "sessionDeleteCancelled"
                    : "sessionDeleteUncertain",
                ),
              });
            }
            return false;
          }
          getComposerDraftMemory().deleteHeldPrompts(id, path);
          if (epoch === sessionEpoch && get().selectedPath === path) {
            ++sessionEpoch;
            thinking.resetPending();
            clearCommandDiscovery();
            promptAdmissionToken = null;
            promptAdmission = null;
            set({
              ...resetLivePatch(),
              ...resetModelSearch(),
              selectedPath: null,
              historyAnchor: null,
              historyNavigation: null,
              workspaceDraft: true,
              createdSession: null,
            });
          }
          await actions.refreshSnapshot();
          set({
            notice: result.worktreeReleaseTarget
              ? {
                  kind: "success",
                  message: i18n.t("managedWorktreeRetainedAfterDelete", {
                    path: result.worktreeReleaseTarget.worktreePath,
                  }),
                }
              : result.metadataCleanupPending
                ? i18n.t("sessionDeleteMetadataPending")
                : { kind: "success", message: i18n.t("sessionDeleted") },
          });
          return true;
        } catch (error) {
          if (epoch === sessionEpoch) showError(error);
          return false;
        } finally {
          deletingSession = false;
        }
      },
      async setSessionPin(path, id, pinned, before) {
        try {
          await client.setSessionPin(path, id, pinned, before);
          await actions.refreshSnapshot();
        } catch (error) {
          showError(error);
          throw error;
        }
      },
      async archiveSession(path) {
        const session = get().snapshot?.sessions.find(
          (item) => item.path === path,
        );
        try {
          await client.archiveSession(path);
          const notice: ArchiveNotice = {
            key: crypto.randomUUID(),
            path,
            sessionId: session?.id,
            title: sessionTitle(session ?? {}, i18n.t("untitledSession")),
          };
          set((state) => ({
            archiveRevision: state.archiveRevision + 1,
            notice: null,
            archiveNotices: [notice],
          }));
          await actions.refreshSnapshot();
        } catch (error) {
          showError(error);
        }
      },
      dismissArchiveNotice(key) {
        set((state) => ({
          archiveNotices: state.archiveNotices.filter(
            (item) => item.key !== key,
          ),
        }));
      },
      async setSidebarPin(target, pinned, before) {
        try {
          await client.setSidebarPin(target, pinned, before);
          await actions.refreshSnapshot();
        } catch (error) {
          showError(error);
          throw error;
        }
      },
      async setWorkspaceOrder(path, before) {
        try {
          await client.setWorkspaceOrder(path, before);
          await actions.refreshSnapshot();
        } catch (error) {
          if (
            error instanceof WebApiError &&
            error.code === "WORKSPACE_ORDER_CHANGED"
          )
            await actions.refreshSnapshot();
          showError(error);
          throw error;
        }
      },
      async setSessionOrder(path, id, before) {
        try {
          await client.setSessionOrder(path, id, before);
          await actions.refreshSnapshot();
        } catch (error) {
          showError(error);
          throw error;
        }
      },
      async setSessionRead(path, id, read, expectedRevision) {
        try {
          await client.setSessionRead(path, id, read, expectedRevision);
          await actions.refreshSnapshot();
        } catch (error) {
          if (
            error instanceof WebApiError &&
            error.code === "SESSION_READ_STATE_CHANGED"
          )
            await actions.refreshSnapshot();
          else showError(error);
          throw error;
        }
      },
      async unarchiveSession(path) {
        const epoch = sessionEpoch;
        const noticeKeys = new Set(
          get()
            .archiveNotices.filter((item) => item.path === path)
            .map((item) => item.key),
        );
        const dismissConfirmedNotices = () =>
          set((state) => ({
            archiveNotices: state.archiveNotices.filter(
              (item) => !noticeKeys.has(item.key),
            ),
          }));
        try {
          await client.unarchiveSession(path);
          // The write is authoritative even when a later snapshot refresh
          // fails. Invalidate sidebar pages, catalog and search for every entry point.
          set((state) => ({ archiveRevision: state.archiveRevision + 1 }));
          if (epoch !== sessionEpoch) {
            dismissConfirmedNotices();
            return true;
          }
          const generation = snapshotGeneration;
          let refreshed = await actions.refreshSnapshot({ epoch });
          // A concurrent refresh can supersede ours, which then reports false
          // although the restore was accepted. Confirm once more with a fresh
          // snapshot instead of reporting an unconfirmed restore.
          if (
            !refreshed &&
            epoch === sessionEpoch &&
            snapshotGeneration > generation + 1
          )
            refreshed = await actions.refreshSnapshot({ epoch });
          const confirmed = epoch !== sessionEpoch || refreshed;
          if (confirmed) dismissConfirmedNotices();
          return confirmed;
        } catch (error) {
          if (epoch === sessionEpoch) showError(error);
          return false;
        }
      },
      async selectModel(value) {
        const [provider, ...idParts] = value.split("/");
        const modelId = idParts.join("/");
        const state = get();
        if (
          !provider ||
          !modelId ||
          state.sessionSwitching ||
          state.modelSelectionPending ||
          state.promptAdmissionPending ||
          (!state.workspaceDraft &&
            (state.liveRunning || state.snapshot?.runtime.status === "running"))
        )
          return false;
        const sessionId = state.snapshot?.selectedSession?.id;
        if (
          state.workspaceDraft ||
          (!sessionId && !state.snapshot?.currentSessionId)
        ) {
          const model = [
            ...(state.snapshot?.models ?? []),
            ...state.modelSearch.models,
          ].find((item) => item.provider === provider && item.id === modelId);
          if (model) set({ draftModel: model, notice: null });
          return Boolean(model);
        }
        if (
          !sessionId ||
          !state.selectedPath ||
          !isControlledSession(state.snapshot) ||
          sessionId !== state.snapshot?.currentSessionId ||
          state.selectedPath !== state.snapshot?.selectedSession?.path
        )
          return false;
        thinking.resetPending();
        return applyModel(
          { provider, id: modelId },
          sessionEpoch,
          sessionId,
          state.selectedPath,
        );
      },
      async searchModels(query) {
        const normalized = query.trim();
        if (!normalized) {
          set(resetModelSearch());
          return;
        }
        modelSearchController?.abort();
        const controller = new AbortController();
        modelSearchController = controller;
        const generation = ++modelSearchGeneration;
        const epoch = sessionEpoch;
        const sessionId = get().snapshot?.currentSessionId;
        set({
          modelSearch: {
            query: normalized,
            status: "loading",
            models: [],
            totalMatches: 0,
            matchesOmitted: 0,
            error: null,
          },
        });
        try {
          const result = await client.searchModels(
            normalized,
            sessionId,
            controller.signal,
          );
          if (
            controller.signal.aborted ||
            epoch !== sessionEpoch ||
            generation !== modelSearchGeneration
          )
            return;
          set({
            modelSearch: {
              query: normalized,
              status: "ready",
              models: result.models,
              totalMatches: result.totalMatches,
              matchesOmitted: result.truncation.matchesOmitted,
              error: null,
            },
          });
        } catch (error) {
          if (
            controller.signal.aborted ||
            epoch !== sessionEpoch ||
            generation !== modelSearchGeneration
          )
            return;
          set({
            modelSearch: {
              query: normalized,
              status: "error",
              models: [],
              totalMatches: 0,
              matchesOmitted: 0,
              error: error instanceof Error ? error.message : String(error),
            },
          });
        } finally {
          if (modelSearchController === controller)
            modelSearchController = null;
        }
      },
      clearModelSearch() {
        set(resetModelSearch());
      },
      selectThinking: thinking.select,
      async changeWrites(target) {
        const state = get();
        const { sessionId, sessionPath, authorityId, generation, paused } =
          target;
        if (
          state.connection !== "connected" ||
          state.sessionSwitching ||
          state.workspaceDraft ||
          state.authorityPending ||
          !isControlledSession(state.snapshot) ||
          state.snapshot?.selectedSession?.path !== sessionPath ||
          state.snapshot.selectedSession.id !== sessionId ||
          state.snapshot.runtime.executionAuthority !== target
        )
          return;
        const epoch = sessionEpoch;
        const current = () =>
          epoch === sessionEpoch && get().authorityPending === target;
        const evidenceAtSubmit = authorityEvidence;
        set({ authorityPending: target });
        try {
          const { executionAuthority: next } =
            await client.controlExecutionAuthority({
              sessionId,
              sessionPath,
              authorityId,
              expectedGeneration: generation,
              action: paused ? "resumeWrites" : "pauseWrites",
            });
          if (!current()) return;
          if (
            !next ||
            next.sessionId !== sessionId ||
            next.sessionPath !== sessionPath ||
            next.authorityId !== authorityId
          )
            throw new Error();
          acceptAuthority(get().snapshot!, next);
          const confirmed = get().snapshot?.runtime.executionAuthority;
          if (
            confirmed?.generation === next.generation &&
            confirmed.authorityId === authorityId
          ) {
            if (confirmed.paused)
              set({
                authorityTurn:
                  state.activeTurn ?? state.snapshot.runtime.activeTurn,
              });
            else if (confirmed.planning) set({ notice: i18n.t("writesPlan") });
          }
        } catch (error) {
          if (!current()) return;
          const recovery = snapshotGeneration + 1;
          const refreshed = await actions.refreshSnapshot({ epoch });
          // Superseded requests return false too. Only a current transport
          // failure without intervening confirmation can invalidate the target.
          if (
            !refreshed &&
            recovery === snapshotGeneration &&
            current() &&
            authorityEvidence === evidenceAtSubmit
          )
            acceptAuthority(get().snapshot!, undefined);
          if (
            epoch === sessionEpoch &&
            isControlledSession(get().snapshot, {
              id: sessionId,
              path: sessionPath,
            })
          )
            set({
              notice: i18n.t(
                error instanceof WebApiError && error.status === 409
                  ? "writesConflict"
                  : "writesUnconfirmed",
              ),
            });
        } finally {
          if (current()) set({ authorityPending: undefined });
        }
      },
      async selectPlanMode(enabled) {
        const state = get();
        const snapshot = state.snapshot;
        const session = snapshot?.selectedSession;
        if (
          !snapshot ||
          !session ||
          !isControlledSession(snapshot, session) ||
          state.workspaceDraft ||
          state.sessionSwitching ||
          state.planSelectionPending ||
          state.promptAdmissionPending ||
          state.promptAdmissionRecovery ||
          state.liveRunning ||
          snapshot.runtime.status !== "idle" ||
          snapshot.runtime.planRevision === undefined
        )
          return;
        const epoch = sessionEpoch;
        const generation = ++planSelectionGeneration;
        set({ planSelectionPending: true });
        try {
          await client.setPlanMode(
            session.id,
            session.path,
            enabled,
            snapshot.runtime.planRevision,
          );
          if (
            epoch === sessionEpoch &&
            generation === planSelectionGeneration &&
            !(await actions.refreshSnapshot({ epoch }))
          )
            throw new Error(i18n.t("planModeUnconfirmed"));
        } catch (error) {
          if (
            epoch === sessionEpoch &&
            generation === planSelectionGeneration
          ) {
            await actions.refreshSnapshot({ epoch });
            if (
              epoch === sessionEpoch &&
              generation === planSelectionGeneration
            )
              showError(error);
          }
        } finally {
          if (epoch === sessionEpoch && generation === planSelectionGeneration)
            set({ planSelectionPending: false });
        }
      },
      async preparePlanImplementation() {
        const state = get();
        const snapshot = state.snapshot;
        const session = snapshot?.selectedSession;
        const sessionId = session?.id;
        if (
          !sessionId ||
          !isControlledSession(snapshot, session) ||
          sessionId !== snapshot?.currentSessionId ||
          !session?.path ||
          state.selectedPath !== session.path ||
          state.workspaceDraft ||
          state.sessionSwitching ||
          state.planSelectionPending ||
          state.promptAdmissionPending ||
          state.promptAdmissionRecovery ||
          state.liveRunning ||
          snapshot.runtime.status !== "idle" ||
          snapshot.runtime.plan !== "ready" ||
          typeof snapshot.runtime.planRevision !== "string"
        )
          return null;
        const epoch = sessionEpoch;
        const generation = ++planSelectionGeneration;
        const sessionPath = session.path;
        const expectedRevision = snapshot.runtime.planRevision;
        set({ planSelectionPending: true });
        try {
          let result: Awaited<
            ReturnType<typeof client.preparePlanImplementation>
          >;
          try {
            result = await client.preparePlanImplementation(
              sessionId,
              sessionPath,
              expectedRevision,
            );
          } catch (error) {
            if (
              epoch === sessionEpoch &&
              generation === planSelectionGeneration
            ) {
              try {
                await actions.refreshSnapshot({ epoch });
              } catch {}
              if (
                epoch === sessionEpoch &&
                generation === planSelectionGeneration
              )
                showError(error);
            }
            return null;
          }
          const current = get();
          if (
            epoch !== sessionEpoch ||
            generation !== planSelectionGeneration ||
            !isControlledSession(current.snapshot) ||
            current.snapshot?.currentSessionId !== sessionId ||
            current.snapshot.selectedSession?.path !== sessionPath ||
            current.selectedPath !== sessionPath
          )
            return null;
          if (
            result.sessionId !== sessionId ||
            result.status !== "ready" ||
            result.revision !== expectedRevision ||
            current.snapshot?.runtime.plan !== "ready" ||
            current.snapshot.runtime.planRevision !== expectedRevision
          ) {
            showError(new Error(i18n.t("planModeUnconfirmed")));
            return null;
          }
          return {
            prompt: result.prompt,
            sessionId,
            sessionPath,
            planRevision: expectedRevision,
          };
        } finally {
          if (epoch === sessionEpoch && generation === planSelectionGeneration)
            set({ planSelectionPending: false });
        }
      },
      async cancelActiveTurn() {
        const turn = get().activeTurn ?? get().snapshot?.runtime.activeTurn;
        if (
          !turn ||
          !isControlledSession(get().snapshot) ||
          get().turnCancellationPending ||
          get().sessionSwitching
        )
          return;
        const epoch = sessionEpoch;
        const sessionPath = get().selectedPath;
        const request = { ...turn };
        turnCancellation = request;
        const ownsCancellation = () =>
          turnCancellation === request &&
          epoch === sessionEpoch &&
          sessionPath === get().selectedPath;
        set({ turnCancellationPending: true });
        try {
          await client.cancelActiveTurn(turn);
        } catch (error) {
          if (!ownsCancellation()) return;
          await actions.refreshSnapshot({ epoch });
          if (ownsCancellation()) showError(error);
        } finally {
          if (turnCancellation === request) {
            turnCancellation = null;
            set({ turnCancellationPending: false });
          }
        }
      },
      async sendPrompt(
        rawContent,
        promptImages = [],
        planApproval,
        delivery,
        expectedTarget,
      ) {
        if (get().sessionForkPending) return false;
        if (get().planSelectionPending) return false;
        const content = rawContent.trim();
        if (content.length > WEB_PROMPT_MAX_TEXT_LENGTH) {
          set({
            notice: i18n.t("promptTooLong", {
              count: content.length,
              limit: WEB_PROMPT_MAX_TEXT_LENGTH,
            }),
          });
          return false;
        }
        const images = promptImages.map(({ data, mimeType, name }) => ({
          data,
          mimeType,
          ...(name === undefined ? {} : { name }),
        }));
        const imageSignature = JSON.stringify(
          images.map(({ data, mimeType, name }) => [
            mimeType,
            name ?? "",
            data,
          ]),
        );
        const initial = get();
        if (
          expectedTarget &&
          (expectedTarget.epoch !== sessionEpoch ||
            !targetMatchesSnapshot(expectedTarget) ||
            initial.workspaceDraft)
        )
          return false;
        const recovery = initial.promptAdmissionRecovery;
        const replacement = recovery?.phase === "submitting" ? recovery : null;
        const steerTarget =
          initial.activeTurn ?? initial.snapshot?.runtime.activeTurn;
        if (
          delivery?.streamingBehavior === "steer" &&
          !replacement &&
          (planApproval ||
            initial.turnCancellationPending ||
            !steerTarget ||
            steerTarget.commandId !== delivery.expectedTurnCommandId ||
            initial.workspaceDraft)
        ) {
          set({ notice: i18n.t("steerStaleTurn") });
          return false;
        }
        const workspace = initial.selectedWorkspace;
        if (
          !workspace ||
          (!content && images.length === 0 && !delivery?.retryEntryId) ||
          initial.sessionSwitching ||
          initial.promptAdmissionPending ||
          (recovery && !replacement) ||
          initial.promptAdmissionResolution ||
          initial.modelSelectionPending ||
          initial.thinkingPendingLevel !== null
        ) {
          return false;
        }
        const creating =
          get().workspaceDraft || !get().snapshot?.selectedSession?.id;
        if (planApproval && creating) return false;
        const createdTarget = creating
          ? await actions.createSession(workspace)
          : null;
        if (creating && !createdTarget) {
          if (!get().notice) {
            set({
              notice:
                "The active Session changed before the first message was sent. Your message was not sent.",
            });
          }
          return false;
        }
        if (creating && get().draftModel) return false;
        const selectedSession = get().snapshot?.selectedSession;
        const target =
          createdTarget ??
          (selectedSession
            ? {
                epoch: sessionEpoch,
                sessionId: selectedSession.id,
                sessionPath: selectedSession.path,
                workspacePath: workspace,
              }
            : null);
        if (
          !target ||
          get().workspaceDraft ||
          !targetMatchesSnapshot(target) ||
          get().sessionSwitching ||
          get().promptAdmissionPending ||
          (replacement &&
            (get().promptAdmissionRecovery?.commandId !==
              replacement.commandId ||
              get().promptAdmissionRecovery?.phase !== "submitting"))
        ) {
          return false;
        }
        const { epoch, sessionId, sessionPath } = target;
        if (!sessionPath) return false;
        if (
          planApproval &&
          (planApproval.sessionId !== sessionId ||
            planApproval.sessionPath !== sessionPath ||
            !planApproval.planRevision)
        )
          return false;
        const draft = get().draftModel;
        if (draft && !(await applyModel(draft, epoch, sessionId, sessionPath)))
          return false;
        if (
          get().workspaceDraft ||
          !targetMatchesSnapshot(target) ||
          (replacement &&
            (get().promptAdmissionRecovery?.commandId !==
              replacement.commandId ||
              get().promptAdmissionRecovery?.phase !== "submitting"))
        )
          return false;
        const admission = ++promptAdmissionSequence;
        const retrying =
          promptAdmission?.sessionId === sessionId &&
          promptAdmission.sessionPath === sessionPath &&
          promptAdmission.content === content &&
          promptAdmission.imageSignature === imageSignature &&
          promptAdmission.planRevision === planApproval?.planRevision &&
          (promptAdmission.delivery?.streamingBehavior ?? "followUp") ===
            (delivery?.streamingBehavior ?? "followUp") &&
          promptAdmission.delivery?.expectedTurnCommandId ===
            delivery?.expectedTurnCommandId &&
          promptAdmission.delivery?.retryEntryId === delivery?.retryEntryId;
        const commandId = retrying
          ? promptAdmission!.commandId
          : (globalThis.crypto?.randomUUID?.() ??
            `web-prompt-${Date.now()}-${admission}`);
        const optimisticKey = retrying
          ? promptAdmission!.optimisticKey
          : `optimistic-${commandId}`;
        const timestamp = retrying
          ? promptAdmission!.timestamp
          : new Date().toISOString();
        const afterEntryId = retrying
          ? promptAdmission!.afterEntryId
          : (get().snapshot?.selectedSession?.history?.leafEntryId ??
            get().snapshot?.selectedSession?.entries.at(-1)?.id ??
            null);
        const identity = { sessionId, sessionPath, commandId };
        promptAdmission = {
          sessionId,
          sessionPath,
          content,
          imageSignature,
          images,
          commandId,
          optimisticKey,
          timestamp,
          afterEntryId,
          ...(planApproval ? { planRevision: planApproval.planRevision } : {}),
          ...(delivery ? { delivery } : {}),
        };
        promptAdmissionToken = admission;
        set({
          liveMessages:
            retrying || delivery?.retryEntryId
              ? get().liveMessages
              : trimLiveMessages([
                  ...get().liveMessages,
                  {
                    key: optimisticKey,
                    timestamp,
                    optimistic: {
                      sessionId,
                      sessionPath,
                      commandId,
                      afterEntryId,
                      admitted: false,
                    },
                    message: {
                      role: "user",
                      content,
                      ...(images.length > 0
                        ? {
                            parts: images.map((image) => ({
                              type: "image" as const,
                              mimeType: image.mimeType,
                              ...(image.name ? { name: image.name } : {}),
                              previewUrl: `data:${image.mimeType};base64,${image.data}`,
                            })),
                          }
                        : {}),
                    },
                  },
                ]),
          notice: null,
          pendingFollowUpsReceipt: null,
          pendingSteeringReceipt: null,
          turnTerminalStatus: null,
          promptAdmissionPending: true,
          scrollToBottom: get().scrollToBottom + 1,
        });
        try {
          const receipt = delivery
            ? await client.prompt(
                sessionId,
                content,
                commandId,
                sessionPath,
                retrying,
                images,
                planApproval?.planRevision,
                delivery,
              )
            : planApproval
              ? await client.prompt(
                  sessionId,
                  content,
                  commandId,
                  sessionPath,
                  retrying,
                  images,
                  planApproval.planRevision,
                )
              : await client.prompt(
                  sessionId,
                  content,
                  commandId,
                  sessionPath,
                  retrying,
                  images,
                );
          if (
            epoch !== sessionEpoch ||
            sessionPath !== get().selectedPath ||
            sessionId !== get().snapshot?.selectedSession?.id ||
            promptAdmissionToken !== admission
          )
            return receipt.id === commandId && receipt.accepted === false
              ? identity
              : false;
          if (!receipt.accepted && receipt.id !== commandId)
            throw new Error("Prompt receipt identity mismatch");
          const settled = terminalPromptIds.has(receipt.id);
          if (promptAdmission?.commandId === commandId) promptAdmission = null;
          set({
            liveMessages:
              receipt.accepted && receipt.id === commandId
                ? admitPromptProjection(
                    get().liveMessages,
                    sessionId,
                    sessionPath,
                    commandId,
                  )
                : get().liveMessages,
            ...(receipt.accepted && isControlledSession(get().snapshot)
              ? promptAcceptedLivePatch(settled, get().livePhase)
              : {}),
            pendingFollowUpsReceipt: isControlledSession(get().snapshot)
              ? (receipt.pendingFollowUps ?? null)
              : null,
            pendingSteeringReceipt: isControlledSession(get().snapshot)
              ? (receipt.pendingSteering ?? null)
              : null,
            ...(replacement &&
            get().promptAdmissionRecovery?.commandId === replacement.commandId
              ? {
                  promptAdmissionRecovery: null,
                  ...(retrying && receipt.accepted
                    ? {
                        promptAdmissionResolution: {
                          sessionId: replacement.sessionId,
                          sessionPath: replacement.sessionPath,
                          commandId: replacement.commandId,
                          content: replacement.content,
                          images: replacement.images,
                        },
                      }
                    : {}),
                }
              : {}),
          });
          scheduleSnapshotRefresh(120);
          return receipt.accepted ? true : identity;
        } catch (error) {
          if (
            epoch !== sessionEpoch ||
            sessionPath !== get().selectedPath ||
            sessionId !== get().snapshot?.selectedSession?.id ||
            promptAdmissionToken !== admission
          )
            return false;
          const planAdmissionRejected =
            error instanceof WebApiError &&
            ["PLAN_BUSY", "PLAN_CONFLICT", "PLAN_CONTROL_UNAVAILABLE"].includes(
              error.code ?? "",
            );
          const turnConflict =
            error instanceof WebApiError && error.code === "TURN_CONFLICT";
          const knownRejection =
            planAdmissionRejected ||
            (error instanceof WebApiError &&
              [
                "WORKSPACE_REQUIRED",
                "SESSION_CONFLICT",
                "TURN_CONFLICT",
                "PROMPT_REJECTED",
                "COMMAND_CONFLICT",
                "PROMPT_ADMISSION_CAPACITY",
                "INVALID_PROMPT",
                "INVALID_PROMPT_IMAGES",
              ].includes(error.code ?? ""));
          const queueEvidence = get().promptQueueEvidence.find(
            (entry) =>
              entry.commandId === commandId &&
              entry.sessionId === sessionId &&
              entry.sessionPath === sessionPath,
          );
          const confirmedAdmission =
            queueEvidence?.state === "accepted" ||
            (!queueEvidence && terminalPromptIds.has(commandId)) ||
            get().liveMessages.some(
              (entry) =>
                entry.optimistic?.sessionId === sessionId &&
                entry.optimistic.sessionPath === sessionPath &&
                entry.optimistic.commandId === commandId &&
                entry.optimistic.admitted,
            ) ||
            (get().activeTurn?.sessionId === sessionId &&
              get().activeTurn?.commandId === commandId);
          if (!knownRejection && confirmedAdmission) {
            if (promptAdmission?.commandId === commandId)
              promptAdmission = null;
            if (
              replacement &&
              get().promptAdmissionRecovery?.commandId === replacement.commandId
            ) {
              set({
                promptAdmissionRecovery: null,
                ...(retrying
                  ? {
                      promptAdmissionResolution: {
                        sessionId: replacement.sessionId,
                        sessionPath: replacement.sessionPath,
                        commandId: replacement.commandId,
                        content: replacement.content,
                        images: replacement.images,
                      },
                    }
                  : {}),
              });
            }
            return true;
          }
          if (!knownRejection && queueEvidence) {
            if (promptAdmission?.commandId === commandId)
              promptAdmission = null;
            if (
              replacement &&
              get().promptAdmissionRecovery?.commandId === replacement.commandId
            )
              set({ promptAdmissionRecovery: null });
            scheduleSnapshotRefresh(120);
            return identity;
          }
          if (!knownRejection && promptAdmission?.commandId === commandId) {
            const recovery = promptAdmission;
            promptAdmission = null;
            set({
              notice: null,
              promptAdmissionPending: false,
              promptAdmissionRecovery: {
                ...recovery,
                retryable:
                  !(error instanceof WebApiError) ||
                  error.code !== "COMMAND_ADMISSION_UNKNOWN",
                phase: "checking",
              },
            });
            const refreshed = await actions.refreshSnapshot({
              resetCursor: true,
              epoch,
            });
            const currentRecovery = get().promptAdmissionRecovery;
            if (currentRecovery?.commandId === commandId) {
              if (
                get().activeTurn?.sessionId === sessionId &&
                get().activeTurn?.commandId === commandId &&
                get().selectedPath === sessionPath &&
                get().snapshot?.selectedSession?.path === sessionPath &&
                isControlledSession(get().snapshot)
              ) {
                set({
                  promptAdmissionRecovery: null,
                  promptAdmissionResolution: {
                    sessionId: currentRecovery.sessionId,
                    sessionPath: currentRecovery.sessionPath,
                    commandId: currentRecovery.commandId,
                    content: currentRecovery.content,
                    images: currentRecovery.images,
                  },
                });
                return true;
              }
              set({
                promptAdmissionRecovery: {
                  ...currentRecovery,
                  phase: refreshed ? "ready" : "verification-failed",
                },
              });
            }
            return false;
          }
          if (!knownRejection) {
            showError(error);
            return false;
          }
          if (promptAdmission?.commandId === commandId) promptAdmission = null;
          set({
            // A definite rejection has settled admission. Let the refreshed
            // runtime clear the previous turn instead of preserving it as pending.
            promptAdmissionPending: false,
            liveMessages: get().liveMessages.filter(
              (entry) => entry.key !== optimisticKey,
            ),
            ...(retrying &&
            replacement &&
            error instanceof WebApiError &&
            error.code === "PROMPT_REJECTED"
              ? { promptAdmissionRecovery: null }
              : {}),
          });
          if (planAdmissionRejected || turnConflict) {
            await actions.refreshSnapshot({ epoch });
            if (
              epoch !== sessionEpoch ||
              sessionPath !== get().selectedPath ||
              promptAdmissionToken !== admission
            )
              return false;
          }
          showError(turnConflict ? new Error(i18n.t("steerStaleTurn")) : error);
          return false;
        } finally {
          if (epoch === sessionEpoch && promptAdmissionToken === admission) {
            promptAdmissionToken = null;
            set({ promptAdmissionPending: false });
          }
        }
      },
      async checkPromptAdmissionRecovery() {
        const recovery = get().promptAdmissionRecovery;
        if (!recovery || recovery.phase !== "verification-failed") return;
        const epoch = sessionEpoch;
        set({
          notice: null,
          promptAdmissionRecovery: { ...recovery, phase: "checking" },
        });
        const refreshed = await actions.refreshSnapshot({
          resetCursor: true,
          epoch,
        });
        const currentRecovery = get().promptAdmissionRecovery;
        if (
          currentRecovery?.commandId === recovery.commandId &&
          currentRecovery.phase === "checking"
        ) {
          set({
            promptAdmissionRecovery: {
              ...currentRecovery,
              phase: refreshed ? "ready" : "verification-failed",
            },
          });
        }
      },
      async retryPromptAdmission() {
        const recovery = get().promptAdmissionRecovery;
        if (
          !recovery?.retryable ||
          recovery.phase !== "ready" ||
          recovery.sessionPath !== get().selectedPath ||
          recovery.sessionPath !== get().snapshot?.selectedSession?.path ||
          recovery.sessionId !== get().snapshot?.selectedSession?.id
        )
          return false;
        const images = recovery.images ?? [];
        promptAdmission = {
          ...recovery,
          images,
          imageSignature: JSON.stringify(
            images.map(({ data, mimeType, name }) => [
              mimeType,
              name ?? "",
              data,
            ]),
          ),
          afterEntryId: recovery.afterEntryId ?? null,
          timestamp: recovery.timestamp ?? new Date().toISOString(),
        };
        set({
          promptAdmissionRecovery: { ...recovery, phase: "submitting" },
          notice: null,
        });
        try {
          return await actions.sendPrompt(
            recovery.content,
            images,
            recovery.planRevision
              ? {
                  sessionId: recovery.sessionId,
                  sessionPath: recovery.sessionPath,
                  planRevision: recovery.planRevision,
                }
              : undefined,
            recovery.delivery,
          );
        } finally {
          const currentRecovery = get().promptAdmissionRecovery;
          if (
            currentRecovery?.commandId === recovery.commandId &&
            currentRecovery.phase === "submitting"
          ) {
            set({
              promptAdmissionRecovery: { ...currentRecovery, phase: "ready" },
            });
          }
        }
      },
      async sendPromptAsNew(
        rawContent,
        promptImages,
        planApproval,
        _delivery,
        expectedTarget,
      ) {
        const recovery = get().promptAdmissionRecovery;
        if (
          !recovery ||
          recovery.phase !== "ready" ||
          recovery.sessionPath !== get().selectedPath ||
          recovery.sessionPath !== get().snapshot?.selectedSession?.path ||
          recovery.sessionId !== get().snapshot?.selectedSession?.id
        ) {
          return false;
        }
        const content = rawContent.trim();
        const images = promptImages ?? recovery.images ?? [];
        if (!content && images.length === 0) return false;
        promptAdmission = null;
        set({
          promptAdmissionRecovery: { ...recovery, phase: "submitting" },
          notice: null,
        });
        let admitted: boolean | WebPromptIdentity = false;
        try {
          const approval = recovery.planRevision
            ? {
                sessionId: recovery.sessionId,
                sessionPath: recovery.sessionPath,
                planRevision: recovery.planRevision,
              }
            : planApproval;
          admitted = approval
            ? await actions.sendPrompt(
                content,
                images,
                approval,
                undefined,
                expectedTarget,
              )
            : await actions.sendPrompt(
                content,
                images,
                undefined,
                undefined,
                expectedTarget,
              );
          return admitted;
        } finally {
          const currentRecovery = get().promptAdmissionRecovery;
          if (
            currentRecovery?.commandId === recovery.commandId &&
            currentRecovery.phase === "submitting"
          ) {
            set({
              promptAdmissionRecovery: admitted
                ? null
                : { ...currentRecovery, phase: "ready" },
            });
          }
        }
      },
      abandonPromptAdmission() {
        const recovery = get().promptAdmissionRecovery;
        if (!recovery || recovery.phase === "submitting") return;
        if (promptAdmission?.commandId === recovery.commandId)
          promptAdmission = null;
        set({
          liveMessages: get().liveMessages.filter(
            (entry) => entry.key !== recovery.optimisticKey,
          ),
          notice: null,
          promptAdmissionRecovery: null,
        });
      },
      acknowledgePromptAdmissionResolution(commandId) {
        if (get().promptAdmissionResolution?.commandId !== commandId) return;
        set({ promptAdmissionResolution: null });
      },
      async discoverCommands() {
        const state = get();
        const sessionId = state.snapshot?.selectedSession?.id;
        if (
          state.workspaceDraft ||
          !sessionId ||
          !isControlledSession(state.snapshot) ||
          sessionId !== state.snapshot?.currentSessionId ||
          state.selectedPath !== state.snapshot?.selectedSession?.path ||
          state.sessionSwitching
        ) {
          clearCommandDiscovery();
          return;
        }
        if (
          state.commandDiscovery.sessionId === sessionId &&
          (state.commandDiscovery.status === "loading" ||
            state.commandDiscovery.status === "ready")
        ) {
          return;
        }
        const epoch = sessionEpoch;
        const generation = ++commandDiscoveryGeneration;
        commandDiscoveryController?.abort();
        const controller = new AbortController();
        commandDiscoveryController = controller;
        set({
          commandDiscovery: {
            sessionId,
            status: "loading",
            commands: [],
            totalAvailable: 0,
            commandsOmitted: 0,
            error: null,
          },
        });
        try {
          const result = await client.commands(sessionId, controller.signal);
          if (
            controller.signal.aborted ||
            epoch !== sessionEpoch ||
            generation !== commandDiscoveryGeneration ||
            sessionId !== get().snapshot?.currentSessionId
          ) {
            return;
          }
          set({
            commandDiscovery: {
              sessionId,
              status: "ready",
              commands: result.commands,
              totalAvailable: result.totalAvailable,
              commandsOmitted: result.truncation.commandsOmitted,
              error: null,
            },
          });
        } catch (error) {
          if (
            controller.signal.aborted ||
            epoch !== sessionEpoch ||
            generation !== commandDiscoveryGeneration
          ) {
            return;
          }
          set({
            commandDiscovery: {
              sessionId,
              status: "error",
              commands: [],
              totalAvailable: 0,
              commandsOmitted: 0,
              error: error instanceof Error ? error.message : String(error),
            },
          });
        } finally {
          if (commandDiscoveryController === controller) {
            commandDiscoveryController = null;
          }
        }
      },
      clearCommandDiscovery,
      setQuery(query) {
        set({ query });
      },
      setSearchOpen(open) {
        set({ searchOpen: open, ...(open ? {} : { query: "" }) });
      },
      toggleWorkspace(path) {
        const collapsed = new Set(get().collapsed);
        if (collapsed.has(path)) collapsed.delete(path);
        else collapsed.add(path);
        persist(collapsedWorkspacesStorageKey, [...collapsed]);
        set({ collapsed });
      },
      toggleSidebar(narrow) {
        if (narrow) {
          set({ mobileSidebarOpen: !get().mobileSidebarOpen });
          return;
        }
        const sidebarCollapsed = !get().sidebarCollapsed;
        try {
          window.sessionStorage.setItem(
            sidebarCollapsedStorageKey,
            String(sidebarCollapsed),
          );
        } catch {}
        set({ sidebarCollapsed });
      },
      closeMobileSidebar() {
        set({ mobileSidebarOpen: false });
      },
      clearNotice() {
        set({ notice: null });
      },
    };

    return {
      planSelectionPending: false,
      activeTurn: null,
      turnCancellationPending: false,
      turnTerminalStatus: null,
      pendingFollowUpsReceipt: null,
      pendingSteeringReceipt: null,
      snapshot: null,
      historyAnchor: null,
      historyNavigation: null,
      sessionForkPending: false,
      sessionForkCancellation: null,
      cursor: null,
      selectedPath: sessionLink?.path ?? null,
      selectedWorkspace: null,
      workspaceDraft: hasSessionLink && !sessionLink,
      draftModel: null,
      createdSession: null,
      modelSelectionPending: false,
      modelSearch: {
        query: "",
        status: "idle",
        models: [],
        totalMatches: 0,
        matchesOmitted: 0,
        error: null,
      },
      collapsed: readStringSet(collapsedWorkspacesStorageKey),
      sidebarCollapsed: readBoolean(sidebarCollapsedStorageKey),
      mobileSidebarOpen: false,
      query: "",
      searchOpen: false,
      connection: "connecting",
      archiveNotices: [],
      archiveRevision: 0,
      notice:
        hasSessionLink && !sessionLink
          ? i18n.t("sessionLinkUnavailable")
          : null,
      liveMessages: [],
      liveRunning: false,
      livePhase: "idle",
      liveRetry: null,
      thinkingStarts: {},
      thinkingDurations: {},
      promptAdmissionPending: false,
      promptQueueEvidence: [],
      promptAdmissionRecovery: null,
      promptAdmissionResolution: null,
      restoredPromptDraft: null,
      sessionSwitching: false,
      scrollToBottom: 0,
      thinkingPendingLevel: null,
      commandDiscovery: emptyCommandDiscovery(),
      actions,
    };
  });

  return store;
}

export const webStore = createWebStore();
