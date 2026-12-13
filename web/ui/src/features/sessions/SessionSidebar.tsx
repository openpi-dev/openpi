import { Dialog } from "@astryxdesign/core/Dialog";
import type { DropdownMenuOption } from "@astryxdesign/core/DropdownMenu";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  BookOpen,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleAlert,
  Clock3,
  Folder,
  FolderOpen,
  FolderPlus,
  LayoutGrid,
  ListOrdered,
  LoaderCircle,
  MailOpen,
  MessageCirclePlus,
  PanelLeft,
  PanelLeftOpen,
  Pin,
  Puzzle,
  RefreshCw,
  Search,
  Settings,
  SlidersHorizontal,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  WEB_MAX_ARCHIVED_SESSION_PAGE,
  WEB_MAX_ARCHIVED_SESSION_QUERY,
  WEB_MAX_ARCHIVED_SESSION_SCAN,
  WEB_TRANSCRIPT_SEARCH_MAX_QUERY_CHARACTERS,
  type WebSessionSummary,
  type WebSidebarPinTarget,
  type WebSnapshot,
  type WebTranscriptArchiveFilter,
} from "../../../../protocol/types.ts";
import type { WebTranscriptSearchResponse } from "../../../../search/transcript-search.ts";
import { OpenPiLogo } from "../../components/OpenPiLogo.tsx";
import { compactPath, relativeTime, sessionTitle } from "../../lib/format.ts";
import {
  type ArchivedSessionPage,
  WebApiError,
  WebClient,
} from "../../protocol/client.ts";
import type { WebStoreActions } from "../../store/web-store.ts";
import type { SettingsSection } from "../settings/ProviderSettingsPage.tsx";
import { ConversationMenu, captureSidebarFocus } from "./ConversationMenu.tsx";
import { ManagedWorktreesDialog } from "./ManagedWorktreesDialog.tsx";
import { stripMarkdownSnippet } from "./markdown-snippet.ts";
import { ActionMenu } from "./SidebarActionMenu.tsx";
import { SidebarActivity, type SidebarSession } from "./SidebarActivity.tsx";
import {
  dropIsAfter,
  droppedItemAnchor,
  movedItemAnchor,
  sessionProject,
} from "./sidebar-order.ts";
import { TranscriptSearchDialog } from "./TranscriptSearchDialog.tsx";
import {
  buildWorkspaceTree,
  isWorkspaceAncestor,
  type WorkspaceTreeNode,
} from "./workspace-tree.ts";

const CONNECTING_MIN_VISIBLE_MS = 800;
const RECOVERY_CONFIRMATION_MS = 2_000;
const INLINE_SEARCH_DEBOUNCE_MS = 250;
const WORKSPACE_TREE_STORAGE_KEY = "openpi.dsh.workspaceTree";

type ArchiveFilter = "hide" | "show" | "only";
type SidebarGroupingMode = "project" | "workspace-tree" | "list";

interface SessionSidebarProps {
  archiveRevision?: number;
  snapshot: WebSnapshot | null;
  selectedPath: string | null;
  selectedWorkspace: string | null;
  collapsed: Set<string>;
  query: string;
  searchOpen: boolean;
  mobileOpen: boolean;
  inert?: boolean;
  settingsDisabled: boolean;
  connected?: boolean;
  sessionViewVisible?: boolean;
  activeGlobalPanel?: "plugins" | null;
  sidebarCollapsed?: boolean;
  returnFocusRef?: RefObject<HTMLButtonElement | null>;
  onOpenSettings: () => void;
  onOpenSettingsSection?: (section: SettingsSection) => void;
  onOpenPlugins?: () => void;
  actions: WebStoreActions;
}

type EditTarget = { kind: "workspace" | "session"; path: string; name: string };
type DeleteTarget = { path: string; name: string };
function completionKey(
  session: Pick<WebSessionSummary, "path" | "id" | "execution">,
) {
  const turn = session.execution?.lastTurn;
  return turn
    ? JSON.stringify([
        session.path,
        session.id,
        turn.commandId,
        turn.finishedAt,
      ])
    : JSON.stringify([session.path, session.id]);
}

function measureSessionTitle(row: HTMLElement) {
  const title = row.querySelector<HTMLElement>(".session-title");
  const clip = title?.parentElement;
  if (!title || !clip) return;
  const distance = title.scrollWidth - clip.clientWidth;
  clip.toggleAttribute("data-overflow", distance > 8);
  if (distance > 8) {
    clip.style.setProperty("--title-offset", `${-distance}px`);
    clip.style.setProperty(
      "--title-duration",
      `${Math.round(distance / 0.03)}ms`,
    );
  }
}

export function SessionSidebar(props: SessionSidebarProps) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.resolvedLanguage?.toLowerCase().startsWith("zh") ?? false;
  const isMac =
    typeof navigator !== "undefined" &&
    /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
  const [previewedSession, setPreviewedSession] = useState<string | null>(null);
  const worktreeFocus = useRef<(() => void) | null>(null);
  const [worktreeWorkspace, setWorktreeWorkspace] = useState<string | null>(
    null,
  );
  const [editTarget, setEditTarget] = useState<EditTarget | null>(null);
  const [transcriptSearchOpen, setTranscriptSearchOpen] = useState(false);
  const [inlineSearchOpen, setInlineSearchOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [showCollections, setShowCollections] = useState(false);
  const [pinsCollapsed, setPinsCollapsed] = useState(false);
  const [recentsCollapsed, setRecentsCollapsed] = useState(false);
  const [recentCount, setRecentCount] = useState(10);
  const [projectsExpanded, setProjectsExpanded] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState(new Set<string>());
  const [readError, setReadError] = useState(false);
  const [actionNotice, setActionNotice] = useState<{
    message: string;
    error: boolean;
  } | null>(null);
  const [readingAll, setReadingAll] = useState(false);
  const reading = useRef(new Set<string>());
  const lastReadView = useRef<string | null>(null);
  const automaticRead = useRef<{
    state: "pending" | "failed";
    revision: string;
  } | null>(null);
  const readConnected = useRef(props.connected);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [draft, setDraft] = useState("");
  const [editError, setEditError] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const searchRoot = useRef<HTMLDivElement>(null);
  const editInput = useRef<HTMLInputElement>(null);
  const sidebar = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!actionNotice) return;
    const timer = window.setTimeout(() => setActionNotice(null), 5_000);
    return () => window.clearTimeout(timer);
  }, [actionNotice]);
  const snapshot = props.snapshot;
  const [now, setNow] = useState(Date.now);
  const showTimes = Boolean(
    snapshot?.sessions.length && (!props.sidebarCollapsed || props.mobileOpen),
  );
  useEffect(() => {
    if (!showTimes) return;
    const update = () => {
      if (!document.hidden) setNow(Date.now());
    };
    update();
    const timer = window.setInterval(update, 60_000);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [showTimes]);
  const activeSessionPath = props.activeGlobalPanel ? null : props.selectedPath;
  const confirmedPath =
    snapshot?.selectedSession?.path === activeSessionPath
      ? activeSessionPath
      : null;
  const selectedSummary = snapshot?.sessions.find(
    (session) =>
      session.path === snapshot.selectedSession?.path &&
      session.id === snapshot.selectedSession?.id,
  );
  const completedSelection = completionKey(
    selectedSummary ?? { id: "", path: "" },
  );
  useLayoutEffect(() => {
    void completedSelection;
    void props.selectedPath;
    lastReadView.current = null;
    automaticRead.current = null;
    setReadError(false);
  }, [completedSelection, props.selectedPath]);
  useEffect(() => {
    const reconnected =
      readConnected.current === false && props.connected !== false;
    readConnected.current = props.connected;
    // A changed read revision may carry a newer manual choice. Preserve it
    // until the view is reopened, even if an automatic response was lost.
    if (
      automaticRead.current &&
      selectedSummary?.readRevision &&
      automaticRead.current.revision !== selectedSummary.readRevision
    ) {
      automaticRead.current = null;
      lastReadView.current = completedSelection;
      setReadError(false);
    }
    if (
      !props.sessionViewVisible ||
      props.activeGlobalPanel ||
      !selectedSummary ||
      activeSessionPath !== selectedSummary.path ||
      lastReadView.current === completedSelection ||
      props.connected === false
    )
      return;
    const acknowledge = (retryFailure = false) => {
      if (
        document.visibilityState !== "visible" ||
        !document.hasFocus() ||
        document.querySelector("dialog[open]")
      )
        return;
      if (lastReadView.current === completedSelection) return;
      if (!selectedSummary.unread || !selectedSummary.readRevision) {
        lastReadView.current = completedSelection;
        automaticRead.current = null;
        return;
      }
      if (
        automaticRead.current?.state === "pending" ||
        (automaticRead.current?.state === "failed" && !retryFailure)
      )
        return;
      const attempt: { state: "pending" | "failed"; revision: string } = {
        state: "pending",
        revision: selectedSummary.readRevision,
      };
      automaticRead.current = attempt;
      setReadError(false);
      void props.actions
        .setSessionRead(
          selectedSummary.path,
          selectedSummary.id,
          true,
          selectedSummary.readRevision,
        )
        .then(() => {
          if (!mounted.current || automaticRead.current !== attempt) return;
          automaticRead.current = null;
          lastReadView.current = completedSelection;
        })
        .catch(() => {
          if (!mounted.current || automaticRead.current !== attempt) return;
          attempt.state = "failed";
          setReadError(true);
        });
    };
    // A failed attempt retries on deliberate visibility/focus or reconnect,
    // never just because a background snapshot rebuilt the same summary.
    const retryAcknowledge = () => acknowledge(true);
    acknowledge(reconnected);
    document.addEventListener("visibilitychange", retryAcknowledge);
    window.addEventListener("focus", retryAcknowledge);
    document.addEventListener("close", retryAcknowledge, true);
    return () => {
      document.removeEventListener("visibilitychange", retryAcknowledge);
      window.removeEventListener("focus", retryAcknowledge);
      document.removeEventListener("close", retryAcknowledge, true);
    };
  }, [
    completedSelection,
    selectedSummary,
    props.sessionViewVisible,
    props.activeGlobalPanel,
    activeSessionPath,
    props.connected,
    props.actions,
  ]);
  const client = useMemo(() => new WebClient(), []);
  const [archiveFilter, setArchiveFilter] = useState<ArchiveFilter>("hide");
  const archived = archiveFilter === "only";
  const includeArchived = archiveFilter !== "hide";
  const [pinSaving, setPinSaving] = useState(false);
  const pinInFlight = useRef(false);
  const draggedPin = useRef<WebSidebarPinTarget | null>(null);
  // One trailing click after a drag. Cleared by that click or by a later
  // pointerdown. A wall-clock window drops the click when the post-drop render
  // is slower than the window.
  const suppressDragClick = useRef(false);
  const [draggingSidebar, setDraggingSidebar] = useState(false);
  const draggedChat = useRef<{
    path: string;
    id: string;
    scope: string;
  } | null>(null);
  const [workspaceDrop, setWorkspaceDrop] = useState<string | null>(null);
  const [dropPath, setDropPath] = useState<string | null>(null);
  const [dropAfter, setDropAfter] = useState(false);
  const [pinError, setPinError] = useState(false);
  const grouping = snapshot?.preferences.sidebarGrouping ?? "project";
  const [workspaceTreeMode, setWorkspaceTreeMode] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(WORKSPACE_TREE_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const setWorkspaceTreeEnabled = useCallback((enabled: boolean) => {
    setWorkspaceTreeMode(enabled);
    try {
      if (enabled) {
        window.localStorage.setItem(WORKSPACE_TREE_STORAGE_KEY, "1");
      } else {
        window.localStorage.removeItem(WORKSPACE_TREE_STORAGE_KEY);
      }
    } catch {
      // Ignore storage access failures in restricted environments.
    }
  }, []);
  const effectiveGrouping: SidebarGroupingMode =
    grouping === "list"
      ? "list"
      : workspaceTreeMode
        ? "workspace-tree"
        : "project";
  const chatsSort = snapshot?.preferences.chatsSort ?? "updated";
  const pinnedSort = snapshot?.preferences.pinnedSort ?? "manual";
  const collections = showCollections && !includeArchived;

  // DSH SettingsRoot.tsx connection indicator timing: connecting >= 800ms, recovered 2s
  const connectionState =
    props.connected === false ? "connecting" : "connected";
  const hasConnectedOnce = useRef(connectionState === "connected");
  const previousConnectionState = useRef(connectionState);
  const connectingShownAt = useRef<number | undefined>(
    connectionState === "connecting" && hasConnectedOnce.current
      ? Date.now()
      : undefined,
  );
  const [holdConnecting, setHoldConnecting] = useState(false);
  const [showRecovery, setShowRecovery] = useState(false);

  useLayoutEffect(() => {
    const previous = previousConnectionState.current;
    previousConnectionState.current = connectionState;
    if (connectionState !== "connected") {
      setShowRecovery(false);
      return;
    }
    const wasConnected = hasConnectedOnce.current;
    hasConnectedOnce.current = true;
    if (previous !== "connecting" || !wasConnected) return;
    setShowRecovery(true);
  }, [connectionState]);

  useLayoutEffect(() => {
    if (!showRecovery || holdConnecting) return;
    const timeout = window.setTimeout(
      () => setShowRecovery(false),
      RECOVERY_CONFIRMATION_MS,
    );
    return () => window.clearTimeout(timeout);
  }, [showRecovery, holdConnecting]);

  useLayoutEffect(() => {
    if (connectionState === "connecting") {
      if (hasConnectedOnce.current) {
        connectingShownAt.current = Date.now();
      }
      return;
    }
    const shownAt = connectingShownAt.current;
    if (shownAt === undefined) return;
    connectingShownAt.current = undefined;
    const remaining = CONNECTING_MIN_VISIBLE_MS - (Date.now() - shownAt);
    if (remaining <= 0) return;
    setHoldConnecting(true);
    const timeout = window.setTimeout(() => {
      setHoldConnecting(false);
    }, remaining);
    return () => {
      window.clearTimeout(timeout);
      setHoldConnecting(false);
    };
  }, [connectionState]);

  const connectionIndicatorPhase: "connecting" | "recovered" | undefined =
    connectionState === "connecting" || holdConnecting
      ? "connecting"
      : showRecovery
        ? "recovered"
        : undefined;
  const saveSidebarChange = async (change: () => Promise<unknown>) => {
    if (pinInFlight.current) return;
    pinInFlight.current = true;
    setPinSaving(true);
    setPinError(false);
    try {
      await change();
    } catch {
      setPinError(true);
    } finally {
      pinInFlight.current = false;
      setPinSaving(false);
    }
  };
  const savePin = (
    session: { path: string; id: string },
    pinned: boolean,
    before?: { path: string; id: string } | null,
  ) =>
    saveSidebarChange(() =>
      props.actions.setSessionPin(session.path, session.id, pinned, before),
    );
  const saveSidebarPin = (
    target: WebSidebarPinTarget,
    pinned: boolean,
    before?: WebSidebarPinTarget | null,
  ) =>
    saveSidebarChange(() =>
      props.actions.setSidebarPin(target, pinned, before),
    );
  const savePreferences = (
    patch: Parameters<WebClient["savePreferences"]>[0],
  ) =>
    saveSidebarChange(async () => {
      await client.savePreferences(patch);
      await props.actions.refreshSnapshot();
    });
  const saveRead = async (session: SidebarSession, read: boolean) => {
    if (!session.readRevision) return;
    const key = completionKey(session);
    if (reading.current.has(key)) return;
    if (session.path === activeSessionPath) {
      automaticRead.current = null;
      lastReadView.current = key;
    }
    reading.current.add(key);
    setReadError(false);
    try {
      await props.actions.setSessionRead(
        session.path,
        session.id,
        read,
        session.readRevision,
      );
    } catch {
      setReadError(true);
    } finally {
      reading.current.delete(key);
    }
  };
  const archiveQuery = props.query
    .trim()
    .slice(0, WEB_MAX_ARCHIVED_SESSION_QUERY);
  const archiveRevision = props.archiveRevision ?? 0;
  const archiveScope = JSON.stringify([archiveFilter, archiveQuery]);
  const currentArchiveScope = useRef({ key: archiveScope });
  if (currentArchiveScope.current.key !== archiveScope)
    currentArchiveScope.current = { key: archiveScope };
  const mounted = useRef(false);
  const [archivePage, setArchivePage] = useState<
    (ArchivedSessionPage & { query: string }) | null
  >(null);
  const [archiveCatalog, setArchiveCatalog] = useState<SidebarSession[] | null>(
    null,
  );
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [archiveError, setArchiveError] = useState<{
    query: string;
    kind: "failed" | "stale";
    cursor?: string;
    retainedCount?: number;
  } | null>(null);
  const archiveRequest = useRef<AbortController | null>(null);
  const lastArchiveRevision = useRef(archiveRevision);
  const scopedArchivePage =
    lastArchiveRevision.current === archiveRevision &&
    archivePage?.query === archiveQuery
      ? archivePage
      : null;
  const pageRange = useRef(archivePage);
  pageRange.current = archivePage;
  const scopedArchiveError =
    archiveError?.query === archiveQuery ? archiveError : null;
  const loadArchives = useCallback(
    async (cursor?: string, retainedCount?: number) => {
      if (!includeArchived) return;
      archiveRequest.current?.abort();
      const controller = new AbortController();
      archiveRequest.current = controller;
      setArchiveLoading(true);
      setArchiveError(null);
      try {
        let page = await client.listArchivedSessions(
          { query: archiveQuery, ...(cursor ? { cursor } : {}), limit: 25 },
          controller.signal,
        );
        if (controller.signal.aborted || archiveRequest.current !== controller)
          return;
        const sessions = [...page.sessions];
        // A metadata refresh should keep the range the reader already opened.
        while (
          !cursor &&
          retainedCount !== undefined &&
          sessions.length < retainedCount &&
          page.nextCursor
        ) {
          page = await client.listArchivedSessions(
            { query: archiveQuery, cursor: page.nextCursor, limit: 25 },
            controller.signal,
          );
          if (
            controller.signal.aborted ||
            archiveRequest.current !== controller
          )
            return;
          const additional = page.sessions.filter(
            (session) =>
              !sessions.some((existing) => existing.path === session.path),
          );
          sessions.push(...additional);
          if (!additional.length) break;
        }
        setArchivePage((previous) => {
          const existing =
            cursor && previous?.query === archiveQuery ? previous.sessions : [];
          const paths = new Set(existing.map((session) => session.path));
          const incoming = sessions.filter(
            (session) => !paths.has(session.path),
          );
          return {
            ...page,
            query: archiveQuery,
            sessions: [...existing, ...incoming],
            // A repeated or empty cursor page must not keep reveal paging.
            ...(cursor && (cursor === page.nextCursor || !incoming.length)
              ? { nextCursor: undefined }
              : {}),
          };
        });
        if (archiveQuery === "") {
          setArchiveCatalog((previous) => {
            const nextSessions = sessions.map((session) => ({
              ...session,
              archived: true,
            }));
            if (!cursor || !previous) return nextSessions;
            const seen = new Set(previous.map((item) => item.path));
            return [
              ...previous,
              ...nextSessions.filter((item) => !seen.has(item.path)),
            ];
          });
        }
      } catch (error) {
        if (!controller.signal.aborted && archiveRequest.current === controller)
          setArchiveError({
            query: archiveQuery,
            kind:
              error instanceof WebApiError &&
              error.code === "ARCHIVED_SESSION_CURSOR_STALE"
                ? "stale"
                : "failed",
            ...(cursor ? { cursor } : {}),
            ...(retainedCount !== undefined ? { retainedCount } : {}),
          });
      } finally {
        if (archiveRequest.current === controller) {
          archiveRequest.current = null;
          setArchiveLoading(false);
        }
      }
    },
    [archiveQuery, includeArchived, client],
  );
  const [archiveCollapsed, setArchiveCollapsed] = useState<Set<string>>(
    new Set(),
  );
  const [restoring, setRestoring] = useState<Set<string>>(new Set());
  const restoreInFlight = useRef(new Set<string>());
  const [restoreError, setRestoreError] = useState(false);
  const [saving, setSaving] = useState(false);
  const saveInFlight = useRef(false);
  const [removing, setRemoving] = useState(false);
  const removeInFlight = useRef(false);
  const [removeError, setRemoveError] = useState(false);
  const [creating, setCreating] = useState(false);
  const createInFlight = useRef(false);
  const restore = async (path: string): Promise<boolean> => {
    if (restoreInFlight.current.has(path)) return false;
    restoreInFlight.current.add(path);
    setRestoring(new Set(restoreInFlight.current));
    setRestoreError(false);
    const scope = currentArchiveScope.current;
    try {
      const restored = await props.actions.unarchiveSession(path);
      if (!mounted.current) return restored;
      if (!restored) {
        if (currentArchiveScope.current === scope) setRestoreError(true);
        return false;
      }
      return true;
    } finally {
      restoreInFlight.current.delete(path);
      if (mounted.current) setRestoring(new Set(restoreInFlight.current));
    }
  };
  const [unarchiveOpenTarget, setUnarchiveOpenTarget] = useState<{
    path: string;
    name: string;
  } | null>(null);
  const [unarchiveOpenPending, setUnarchiveOpenPending] = useState(false);
  const [unarchiveOpenError, setUnarchiveOpenError] = useState(false);
  const [pendingReveal, setPendingReveal] = useState<{
    archive?: boolean;
    path: string;
    id?: string;
  } | null>(null);
  const requestOpenSession = (
    session: Pick<
      SidebarSession,
      "path" | "name" | "firstMessage" | "archived"
    >,
  ) => {
    if (session.archived) {
      setUnarchiveOpenTarget({
        path: session.path,
        name: sessionTitle(session, t("untitledSession")),
      });
      setUnarchiveOpenError(false);
      return;
    }
    void props.actions.selectSession(session.path);
  };
  const selectFromInlineSearch = async (session: SidebarSession) => {
    if (session.archived) {
      requestOpenSession(session);
      return;
    }
    const selected = await props.actions.selectSession(session.path);
    if (!mounted.current || selected === false) return;
    const groupKey = session.ungrouped
      ? "__ungrouped__"
      : sessionProject(session);
    setExpandedGroups((groups) => new Set(groups).add(groupKey));
    setProjectsExpanded(true);
    for (const path of props.collapsed) {
      if (
        path === groupKey ||
        (effectiveGrouping === "workspace-tree" &&
          isWorkspaceAncestor(path, groupKey))
      )
        props.actions.toggleWorkspace(path);
    }
    setPendingReveal({ path: session.path, id: session.id });
    setInlineSearchOpen(false);
    props.actions.setSearchOpen(false);
    props.actions.setQuery("");
  };
  const confirmUnarchiveAndOpen = async () => {
    if (!unarchiveOpenTarget || unarchiveOpenPending) return;
    const target = unarchiveOpenTarget;
    setUnarchiveOpenPending(true);
    setUnarchiveOpenError(false);
    try {
      const restored = await restore(target.path);
      if (!mounted.current) return;
      if (!restored) {
        setUnarchiveOpenError(true);
        return;
      }
      setUnarchiveOpenTarget(null);
      if (archiveFilter === "only") setArchiveFilter("hide");
      await props.actions.selectSession(target.path);
    } catch {
      if (mounted.current) setUnarchiveOpenError(true);
    } finally {
      if (mounted.current) setUnarchiveOpenPending(false);
    }
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    setRestoreError(false);
    setArchiveError(null);
    const changed = lastArchiveRevision.current !== archiveRevision;
    lastArchiveRevision.current = archiveRevision;
    const retainedCount =
      pageRange.current?.query === archiveQuery
        ? pageRange.current.sessions.length
        : undefined;
    if (changed) setArchiveCatalog(null);
    setArchivePage((page) =>
      !changed && page?.query === archiveQuery ? page : null,
    );
    if (includeArchived) void loadArchives(undefined, retainedCount);
    return () => {
      archiveRequest.current?.abort();
      archiveRequest.current = null;
    };
  }, [archiveQuery, archiveRevision, includeArchived, loadArchives]);

  // Keep an unfiltered index of archived sessions when searching under
  // "show" / "only" so transcript hits can resolve real archive state even if
  // the session title/cwd did not match the archive query filter.
  useEffect(() => {
    void archiveRevision;
    if (!includeArchived || archiveQuery === "" || archiveCatalog !== null) {
      return;
    }
    const controller = new AbortController();
    const loadCatalog = async () => {
      try {
        const collected: SidebarSession[] = [];
        let cursor: string | undefined;
        for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
          const page = await client.listArchivedSessions(
            {
              query: "",
              ...(cursor ? { cursor } : {}),
              limit: WEB_MAX_ARCHIVED_SESSION_PAGE,
            },
            controller.signal,
          );
          if (controller.signal.aborted) return;
          for (const item of page.sessions) {
            if (!collected.some((existing) => existing.path === item.path)) {
              collected.push({ ...item, archived: true });
            }
          }
          if (!page.nextCursor) break;
          cursor = page.nextCursor;
        }
        if (!controller.signal.aborted) setArchiveCatalog(collected);
      } catch {
        // Non-fatal: fail-closed resolution still prevents active leaks.
      }
    };
    void loadCatalog();
    return () => controller.abort();
  }, [includeArchived, archiveQuery, archiveRevision, archiveCatalog, client]);

  const remoteArchiveFilter: WebTranscriptArchiveFilter =
    archiveFilter === "only"
      ? "only"
      : archiveFilter === "show"
        ? "all"
        : "exclude";
  const maxQueryLength = includeArchived
    ? WEB_MAX_ARCHIVED_SESSION_QUERY
    : WEB_TRANSCRIPT_SEARCH_MAX_QUERY_CHARACTERS;
  const searchExpanded =
    inlineSearchOpen || props.searchOpen || Boolean(props.query.trim());
  const trimmedQuery = props.query
    .trim()
    .slice(0, WEB_TRANSCRIPT_SEARCH_MAX_QUERY_CHARACTERS);
  const queryTruncated = props.query.trim().length > maxQueryLength;
  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent("openpi:archive-filter-change", {
        detail: includeArchived,
      }),
    );
  }, [includeArchived]);
  useEffect(() => {
    const onRevealArchived = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const detail = event.detail as
        | { path?: string; sessionId?: string }
        | undefined;
      if (!detail?.path) return;
      event.preventDefault();
      setActivityOpen(false);
      setArchiveFilter((previous) => (previous === "hide" ? "only" : previous));
      setInlineSearchOpen(false);
      props.actions.setSearchOpen(false);
      props.actions.setQuery("");
      setPendingReveal({
        path: detail.path,
        id: detail.sessionId,
        archive: true,
      });
    };
    window.addEventListener("openpi:reveal-archived", onRevealArchived);
    return () =>
      window.removeEventListener("openpi:reveal-archived", onRevealArchived);
  }, [props.actions]);
  useEffect(() => {
    if (!pendingReveal || trimmedQuery) return;
    if (pendingReveal.archive && (!includeArchived || scopedArchiveError)) {
      setPendingReveal(null);
      return;
    }
    const target = Array.from(
      sidebar.current?.querySelectorAll<HTMLElement>(".session-row") ?? [],
    ).find((row) => {
      const [path, id] = JSON.parse(row.dataset.sessionKey ?? "[]");
      return (
        path === pendingReveal.path &&
        (!pendingReveal.id || pendingReveal.id === id)
      );
    });
    if (target) {
      target.scrollIntoView?.({ block: "nearest" });
      setPendingReveal(null);
      return;
    }
    if (!pendingReveal.archive) {
      setPendingReveal(null);
      return;
    }
    if (archiveLoading || archiveRequest.current || !scopedArchivePage) return;
    const session = scopedArchivePage.sessions.find(
      (item) => item.path === pendingReveal.path,
    );
    if (session) {
      const key = session.ungrouped ? "__ungrouped__" : sessionProject(session);
      const collapsed = archived ? archiveCollapsed : props.collapsed;
      const parents = [...collapsed].filter(
        (path) =>
          path === key ||
          (effectiveGrouping === "workspace-tree" &&
            isWorkspaceAncestor(path, key)),
      );
      if (parents.length) {
        if (archived)
          setArchiveCollapsed(
            new Set([...collapsed].filter((path) => !parents.includes(path))),
          );
        else for (const path of parents) props.actions.toggleWorkspace(path);
        return;
      }
      if (!archived && (!projectsExpanded || !expandedGroups.has(key))) {
        setProjectsExpanded(true);
        setExpandedGroups((groups) => new Set(groups).add(key));
        return;
      }
    } else if (
      scopedArchivePage.nextCursor &&
      scopedArchivePage.sessions.length < WEB_MAX_ARCHIVED_SESSION_SCAN
    ) {
      void loadArchives(scopedArchivePage.nextCursor);
      return;
    }
    setPendingReveal(null);
  }, [
    pendingReveal,
    trimmedQuery,
    includeArchived,
    archiveLoading,
    scopedArchivePage,
    scopedArchiveError,
    loadArchives,
    archiveCollapsed,
    archived,
    effectiveGrouping,
    expandedGroups,
    projectsExpanded,
    props.actions,
    props.collapsed,
  ]);
  const [remoteSearchRetry, setRemoteSearchRetry] = useState(0);
  const [remoteSearch, setRemoteSearch] = useState<{
    query: string;
    archiveFilter: ArchiveFilter;
    loading: boolean;
    error: boolean;
    partial: boolean;
    limitReached: boolean;
    matches: WebTranscriptSearchResponse["matches"];
  }>({
    query: "",
    archiveFilter: "hide",
    loading: false,
    error: false,
    partial: false,
    limitReached: false,
    matches: [],
  });

  useEffect(() => {
    void remoteSearchRetry;
    void archiveRevision;
    if (!trimmedQuery) {
      setRemoteSearch({
        query: "",
        archiveFilter,
        loading: false,
        error: false,
        partial: false,
        limitReached: false,
        matches: [],
      });
      return;
    }
    const controller = new AbortController();
    setRemoteSearch({
      query: trimmedQuery,
      archiveFilter,
      loading: true,
      error: false,
      partial: false,
      limitReached: false,
      matches: [],
    });
    const timer = window.setTimeout(() => {
      void client
        .searchTranscripts(trimmedQuery, {
          archiveFilter: remoteArchiveFilter,
          includeArchived,
          signal: controller.signal,
        })
        .then((response) => {
          if (!controller.signal.aborted) {
            setRemoteSearch({
              query: trimmedQuery,
              archiveFilter,
              loading: false,
              error: false,
              partial: Boolean(response.partial),
              limitReached: Boolean(
                response.partialReasons?.includes("result-limit"),
              ),
              matches: response.matches,
            });
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setRemoteSearch({
              query: trimmedQuery,
              archiveFilter,
              loading: false,
              error: true,
              partial: false,
              limitReached: false,
              matches: [],
            });
          }
        });
    }, INLINE_SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    client,
    trimmedQuery,
    archiveFilter,
    remoteArchiveFilter,
    includeArchived,
    remoteSearchRetry,
    archiveRevision,
  ]);
  const currentRemoteSearch =
    trimmedQuery &&
    remoteSearch.query === trimmedQuery &&
    remoteSearch.archiveFilter === archiveFilter
      ? remoteSearch
      : null;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        !(event.metaKey || event.ctrlKey) ||
        event.shiftKey ||
        event.altKey ||
        event.key.toLowerCase() !== "k"
      )
        return;
      if (document.querySelector("dialog[open]")) return;
      const target = event.target;
      if (target instanceof HTMLElement && target.closest(".xterm")) return;
      event.preventDefault();
      setTranscriptSearchOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (!searchExpanded) return;
    const onDocumentClick = (event: MouseEvent) => {
      if (searchRoot.current?.contains(event.target as Node)) return;
      if (props.query.trim()) return;
      setInlineSearchOpen(false);
      props.actions.setSearchOpen(false);
    };
    document.addEventListener("click", onDocumentClick);
    return () => document.removeEventListener("click", onDocumentClick);
  }, [searchExpanded, props.query, props.actions]);

  useEffect(() => {
    if (!props.searchOpen && !inlineSearchOpen) return;
    setActivityOpen(false);
    searchInput.current?.focus({ preventScroll: true });
  }, [props.searchOpen, inlineSearchOpen]);
  useEffect(() => {
    if (!props.mobileOpen) return;
    closeButton.current?.focus();
    return () => {
      const trigger = props.returnFocusRef?.current;
      if (trigger?.checkVisibility()) trigger.focus();
    };
  }, [props.mobileOpen, props.returnFocusRef]);
  // A refreshed/filtered row can remove the focused control in any commit.
  useEffect(() => {
    if (
      props.mobileOpen &&
      document.activeElement === document.body &&
      !document.querySelector("dialog:modal")
    )
      closeButton.current?.focus();
  });
  useEffect(() => {
    if (!editTarget) return;
    editInput.current?.focus();
    editInput.current?.select();
  }, [editTarget]);

  const mergedSessions = useMemo(() => {
    const base = snapshot?.sessions ?? [];
    if (archiveFilter === "hide") return base.filter((s) => !s.archived);
    const activePaths = new Set(
      base.filter((item) => !item.archived).map((item) => item.path),
    );
    const archivedFromPage = (scopedArchivePage?.sessions ?? []).filter(
      (item) => !activePaths.has(item.path),
    );
    if (archiveFilter === "only") {
      const seen = new Set(archivedFromPage.map((s) => s.path));
      return [
        ...archivedFromPage,
        ...base.filter((s) => Boolean(s.archived) && !seen.has(s.path)),
      ];
    }
    const seen = new Set(base.map((s) => s.path));
    return [...base, ...archivedFromPage.filter((s) => !seen.has(s.path))];
  }, [archiveFilter, scopedArchivePage, snapshot?.sessions]);

  const dialogSessions = useMemo(() => {
    if (archiveFilter === "hide") return mergedSessions;
    if (!archiveCatalog?.length) return mergedSessions;
    const seen = new Set(mergedSessions.map((session) => session.path));
    return [
      ...mergedSessions,
      ...archiveCatalog.filter((session) => !seen.has(session.path)),
    ];
  }, [archiveCatalog, archiveFilter, mergedSessions]);

  const grouped = useMemo(() => {
    const query = props.query.trim().toLowerCase();
    const visible = (workspacePath: string, workspaceMatches: boolean) =>
      mergedSessions.filter(
        (session) =>
          (workspacePath === "__ungrouped__"
            ? session.ungrouped
            : sessionProject(session) === workspacePath &&
              !session.ungrouped) &&
          (!query ||
            workspaceMatches ||
            `${sessionTitle(session, t("untitledSession"))} ${session.cwd}`
              .toLowerCase()
              .includes(query)),
      );
    const workspaces = [...(snapshot?.workspaces ?? [])];
    for (const session of mergedSessions) {
      if (
        !session.ungrouped &&
        !workspaces.some(
          (workspace) => workspace.path === sessionProject(session),
        )
      ) {
        workspaces.push({
          path: sessionProject(session),
          name: sessionProject(session),
          current: false,
        });
      }
    }
    return [
      ...workspaces.map((workspace) => {
        const matches =
          Boolean(query) &&
          `${workspace.name} ${workspace.path}`.toLowerCase().includes(query);
        return {
          ...workspace,
          showPath: workspaces.some(
            (other) =>
              other.path !== workspace.path && other.name === workspace.name,
          ),
          sessions: visible(workspace.path, matches),
          ungrouped: false,
          matches,
        };
      }),
      {
        path: "__ungrouped__",
        name: t("ungrouped"),
        current: false,
        sessions: visible("__ungrouped__", false),
        ungrouped: true,
        pinOrder: undefined,
        showPath: false,
        matches: false,
      },
    ].filter(
      (group) =>
        group.sessions.length > 0 ||
        (!archived && !group.ungrouped && (!query || group.matches)),
    );
  }, [archived, mergedSessions, props.query, snapshot?.workspaces, t]);

  const sortChats = useCallback(
    (sessions: SidebarSession[]) =>
      [...sessions].sort((a, b) => {
        const aPinned = !a.archived && a.pinOrder !== undefined ? 0 : 1;
        const bPinned = !b.archived && b.pinOrder !== undefined ? 0 : 1;
        if (aPinned !== bPinned) return aPinned - bPinned;
        if (aPinned === 0 && bPinned === 0) {
          return (
            (pinnedSort === "updated"
              ? b.modified.localeCompare(a.modified)
              : 0) || (a.pinOrder ?? 0) - (b.pinOrder ?? 0)
          );
        }
        return (
          (chatsSort === "manual"
            ? (a.order ?? Number.MAX_SAFE_INTEGER) -
              (b.order ?? Number.MAX_SAFE_INTEGER)
            : 0) ||
          b.modified.localeCompare(a.modified) ||
          a.path.localeCompare(b.path)
        );
      }),
    [chatsSort, pinnedSort],
  );
  const limitSessions = (sessions: SidebarSession[], limit: number) => {
    if (sessions.length <= limit + 1) return sessions;
    const visible = sessions.slice(0, limit);
    const selected = sessions.find(
      (session) =>
        session.path === confirmedPath &&
        session.id === snapshot?.selectedSession?.id,
    );
    if (selected && !visible.includes(selected)) visible.push(selected);
    return visible;
  };
  const allProjects = useMemo(() => {
    const projects = grouped.filter((group) => !group.ungrouped);
    return [...projects].sort((a, b) => {
      const aPinned = a.pinOrder !== undefined ? 0 : 1;
      const bPinned = b.pinOrder !== undefined ? 0 : 1;
      if (aPinned !== bPinned) return aPinned - bPinned;
      if (aPinned === 0 && bPinned === 0) {
        return (a.pinOrder ?? 0) - (b.pinOrder ?? 0);
      }
      return 0;
    });
  }, [grouped]);
  const ungroupedGroup = grouped.find((group) => group.ungrouped);
  const projectGroups = useMemo(
    () =>
      collections
        ? allProjects.filter((group) => group.pinOrder === undefined)
        : allProjects,
    [collections, allProjects],
  );
  const visiblePins = collections
    ? mergedSessions.filter(
        (session) =>
          session.pinOrder !== undefined &&
          !session.archived &&
          sessionTitle(session, t("untitledSession"))
            .toLowerCase()
            .includes(trimmedQuery.toLowerCase()),
      )
    : [];
  const pinnedProjects = allProjects.filter(
    (group) => collections && group.pinOrder !== undefined,
  );
  const sidebarPins = [
    ...visiblePins.map((session) => ({
      kind: "session" as const,
      session,
      pinOrder: session.pinOrder!,
    })),
    ...pinnedProjects.map((project) => ({
      kind: "workspace" as const,
      project,
      pinOrder: project.pinOrder!,
    })),
  ].sort((a, b) => {
    const modified = (pin: typeof a) =>
      pin.kind === "session"
        ? pin.session.modified
        : pin.project.sessions.reduce(
            (latest, session) =>
              session.modified > latest ? session.modified : latest,
            "",
          );
    return (
      (pinnedSort === "updated" ? modified(b).localeCompare(modified(a)) : 0) ||
      a.pinOrder - b.pinOrder
    );
  });
  const pinTarget = (pin: (typeof sidebarPins)[number]): WebSidebarPinTarget =>
    pin.kind === "session"
      ? { kind: "session", path: pin.session.path, id: pin.session.id }
      : { kind: "workspace", path: pin.project.path };
  const recentSessions = collections
    ? sortChats(
        mergedSessions.filter(
          (session) =>
            !session.archived &&
            session.pinOrder === undefined &&
            !pinnedProjects.some(
              (project) => project.path === sessionProject(session),
            ) &&
            (grouping === "list" ||
              snapshot?.preferences.projectsInRecents !== false ||
              session.ungrouped ||
              !projectGroups.some(
                (project) => project.path === sessionProject(session),
              )),
        ),
      )
    : [];
  const shownRecent = limitSessions(recentSessions, recentCount);
  const shownProjects =
    projectsExpanded ||
    props.query.trim() ||
    archived ||
    projectGroups.length <= 6
      ? projectGroups
      : projectGroups.slice(0, 5);
  const selectedProject = projectGroups.find(
    (project) =>
      selectedSummary?.path === confirmedPath &&
      project.path ===
        (selectedSummary ? sessionProject(selectedSummary) : undefined),
  );
  if (selectedProject && !shownProjects.includes(selectedProject))
    shownProjects.push(selectedProject);
  const flatSessions = useMemo(
    () => sortChats(mergedSessions),
    [mergedSessions, sortChats],
  );

  const inlineSearchResults = useMemo(() => {
    if (!trimmedQuery) return [];
    const needle = trimmedQuery.toLowerCase();
    const workspaceNames = new Map(
      (snapshot?.workspaces ?? []).map((ws) => [ws.path, ws.name]),
    );
    const remoteMatchesByKey = new Map<string, string>();
    const currentRemote =
      remoteSearch.query === trimmedQuery &&
      remoteSearch.archiveFilter === archiveFilter
        ? remoteSearch.matches
        : [];
    for (const match of currentRemote) {
      if (archiveFilter === "only" && match.archived === false) continue;
      if (archiveFilter === "hide" && match.archived === true) continue;
      const key = `${match.sessionPath}\0${match.sessionId}`;
      if (!remoteMatchesByKey.has(key)) {
        remoteMatchesByKey.set(key, stripMarkdownSnippet(match.snippet));
      }
    }
    const results: Array<{
      key: string;
      session: SidebarSession;
      title: string;
      workspace: string;
      snippet?: string;
    }> = [];
    const seen = new Set<string>();
    const workspaceLabelFor = (
      session: Pick<SidebarSession, "ungrouped" | "cwd" | "workspacePath">,
    ) => {
      if (session.ungrouped) return t("ungrouped");
      const proj = sessionProject(session);
      const label = workspaceNames.get(proj);
      return label &&
        (snapshot?.workspaces ?? []).some(
          (w) => w.path !== proj && w.name === label,
        )
        ? proj
        : label || compactPath(proj);
    };
    for (const session of sortChats(mergedSessions)) {
      const title = sessionTitle(session, t("untitledSession"));
      const wsLabel = workspaceLabelFor(session);
      const key = `${session.path}\0${session.id}`;
      const remoteSnippet = remoteMatchesByKey.get(key);
      const haystack =
        `${title} ${wsLabel} ${session.cwd} ${session.firstMessage ?? ""} ${session.id}`.toLowerCase();
      if (!haystack.includes(needle) && remoteSnippet === undefined) continue;
      seen.add(key);
      const fallbackSnippet =
        session.firstMessage &&
        session.firstMessage !== "(no messages)" &&
        session.firstMessage !== session.name
          ? stripMarkdownSnippet(session.firstMessage)
          : undefined;
      results.push({
        key,
        session,
        title,
        workspace: wsLabel,
        snippet: remoteSnippet || fallbackSnippet,
      });
    }
    const knownActiveByPath = new Map<string, SidebarSession>();
    const knownArchivedByPath = new Map<string, SidebarSession>();
    for (const session of snapshot?.sessions ?? []) {
      if (session.archived) {
        knownArchivedByPath.set(session.path, { ...session, archived: true });
      } else {
        knownActiveByPath.set(session.path, session);
      }
    }
    for (const session of archiveCatalog ?? []) {
      if (!knownActiveByPath.has(session.path)) {
        knownArchivedByPath.set(session.path, { ...session, archived: true });
      }
    }
    for (const session of scopedArchivePage?.sessions ?? []) {
      if (!knownActiveByPath.has(session.path)) {
        knownArchivedByPath.set(session.path, { ...session, archived: true });
      }
    }
    for (const match of currentRemote) {
      const key = `${match.sessionPath}\0${match.sessionId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const knownArchived = knownArchivedByPath.get(match.sessionPath);
      const knownActive = knownActiveByPath.get(match.sessionPath);
      // Trust authoritative hit.archived when present before falling back to
      // local catalog lookup so archived hits beyond page 1 are kept and
      // active sessions never leak into "仅已归档".
      const resolvedArchived =
        typeof match.archived === "boolean"
          ? match.archived
          : knownArchived
            ? true
            : knownActive
              ? false
              : undefined;
      if (archiveFilter === "only" && resolvedArchived !== true) continue;
      if (archiveFilter === "hide" && resolvedArchived === true) continue;
      const synthetic: SidebarSession =
        resolvedArchived === true
          ? knownArchived
            ? {
                ...knownArchived,
                archived: true,
                ...(knownArchived.firstMessage
                  ? {}
                  : { firstMessage: match.snippet }),
              }
            : {
                id: match.sessionId,
                path: match.sessionPath,
                cwd: match.workspace ?? "",
                name: match.sessionName,
                archived: true,
                modified: match.timestamp ?? "",
                created: "",
                messageCount: 1,
                firstMessage: match.snippet,
              }
          : resolvedArchived === false && knownActive
            ? {
                ...knownActive,
                archived: false,
              }
            : {
                id: match.sessionId,
                path: match.sessionPath,
                cwd: match.workspace ?? "",
                name: match.sessionName,
                ...(resolvedArchived !== undefined
                  ? { archived: resolvedArchived }
                  : {}),
                modified: match.timestamp ?? "",
                created: "",
                messageCount: 1,
                firstMessage: match.snippet,
              };
      const resolvedWorkspace =
        synthetic.ungrouped || !(synthetic.cwd || match.workspace)
          ? t("ungrouped")
          : workspaceNames.get(sessionProject(synthetic)) ||
            workspaceNames.get(match.workspace) ||
            compactPath(sessionProject(synthetic) || match.workspace);
      results.push({
        key,
        session: synthetic,
        title:
          (resolvedArchived === true && knownArchived) ||
          (resolvedArchived === false && knownActive)
            ? sessionTitle(synthetic, t("untitledSession"))
            : match.sessionName || t("untitledSession"),
        workspace: resolvedWorkspace,
        snippet: stripMarkdownSnippet(match.snippet),
      });
    }
    return results;
  }, [
    archiveCatalog,
    archiveFilter,
    mergedSessions,
    remoteSearch,
    scopedArchivePage?.sessions,
    snapshot?.sessions,
    snapshot?.workspaces,
    sortChats,
    t,
    trimmedQuery,
  ]);

  const unreadSessions = (snapshot?.sessions ?? []).filter(
    (session) => !session.archived && session.unread,
  );
  const readableUnread = unreadSessions.filter(
    (session) => session.readRevision,
  );
  const markAllRead = async (sessions: SidebarSession[]) => {
    if (readingAll) return;
    setReadingAll(true);
    try {
      await Promise.all(sessions.map((session) => saveRead(session, true)));
    } finally {
      setReadingAll(false);
    }
  };

  const activeWorkspace = confirmedPath
    ? selectedSummary
      ? sessionProject(selectedSummary)
      : snapshot?.selectedSession?.cwd
    : null;
  const loadedHistoryBounded = Boolean(
    snapshot?.truncation.sessionsOmitted ||
      snapshot?.truncation.workspacesOmitted,
  );

  const openEdit = (target: EditTarget) => {
    if (saveInFlight.current) return;
    setDraft(target.name);
    setEditError(false);
    setEditTarget(target);
  };
  const saveEdit = async () => {
    const name = draft.trim();
    if (
      !editTarget ||
      !name ||
      name === editTarget.name ||
      saveInFlight.current
    )
      return;
    const target = editTarget;
    const scope = currentArchiveScope.current;
    const retainedCount = scopedArchivePage?.sessions.length ?? 25;
    saveInFlight.current = true;
    setSaving(true);
    setEditError(false);
    try {
      if (target.kind === "workspace")
        await props.actions.renameWorkspace(target.path, name);
      else await props.actions.renameSession(target.path, name);
      if (!mounted.current) return;
      setEditTarget(null);
      if (
        target.kind === "session" &&
        includeArchived &&
        currentArchiveScope.current === scope
      )
        void loadArchives(undefined, retainedCount);
    } catch {
      if (mounted.current) setEditError(true);
    } finally {
      saveInFlight.current = false;
      if (mounted.current) setSaving(false);
    }
  };
  const removeWorkspace = async () => {
    if (!deleteTarget || removeInFlight.current) return;
    const target = deleteTarget;
    removeInFlight.current = true;
    setRemoving(true);
    setRemoveError(false);
    try {
      const removed = await props.actions.removeWorkspace(target.path);
      if (!mounted.current) return;
      if (removed) setDeleteTarget(null);
      else setRemoveError(true);
    } catch {
      if (mounted.current) setRemoveError(true);
    } finally {
      removeInFlight.current = false;
      if (mounted.current) setRemoving(false);
    }
  };
  const startSession = async (workspacePath: string | null) => {
    setActivityOpen(false);
    if (createInFlight.current) return;
    const scope = currentArchiveScope.current;
    createInFlight.current = true;
    setCreating(true);
    try {
      if (!workspacePath) {
        await props.actions.chooseWorkspace();
        return;
      }
      const target = await props.actions.createSession(workspacePath);
      if (
        !mounted.current ||
        currentArchiveScope.current !== scope ||
        !target?.sessionId ||
        !target.sessionPath ||
        target.workspacePath !== workspacePath
      )
        return;
      if (archiveFilter === "only") setArchiveFilter("hide");
      setInlineSearchOpen(false);
      props.actions.setQuery("");
    } catch {
      // Native creation owns error feedback; preserve the reader's list scope.
    } finally {
      createInFlight.current = false;
      if (mounted.current) setCreating(false);
    }
  };

  const endDrag = useCallback(() => {
    if (draggedPin.current || draggedChat.current)
      suppressDragClick.current = true;
    draggedPin.current = null;
    draggedChat.current = null;
    setDraggingSidebar(false);
    setDropPath(null);
    setWorkspaceDrop(null);
  }, []);
  useEffect(() => {
    const cancel = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        (!draggedPin.current && !draggedChat.current)
      )
        return;
      event.preventDefault();
      endDrag();
    };
    const blur = () => {
      if (draggedPin.current || draggedChat.current) endDrag();
    };
    window.addEventListener("keydown", cancel, true);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", cancel, true);
      window.removeEventListener("blur", blur);
    };
  }, [endDrag]);
  const dropPin = (
    dragged: WebSidebarPinTarget,
    index: number,
    after: boolean,
  ) => {
    const before = droppedItemAnchor(sidebarPins, index, after);
    void saveSidebarPin(dragged, true, before ? pinTarget(before) : null);
  };
  const movePin = (index: number, down: boolean) => {
    const target = sidebarPins[index];
    if (!target) return;
    const before = movedItemAnchor(sidebarPins, index, down);
    void saveSidebarPin(
      pinTarget(target),
      true,
      before ? pinTarget(before) : null,
    );
  };
  const pinMoveItems = (index: number): DropdownMenuOption[] =>
    pinnedSort === "manual"
      ? [
          {
            id: "move-up",
            label: t("movePinUp"),
            icon: <ArrowUp />,
            isDisabled: pinSaving || index <= 0,
            onClick: () => movePin(index, false),
          },
          {
            id: "move-down",
            label: t("movePinDown"),
            icon: <ArrowDown />,
            isDisabled: pinSaving || index === sidebarPins.length - 1,
            onClick: () => movePin(index, true),
          },
        ]
      : [];
  const pinSortItems: DropdownMenuOption[] = [
    {
      id: "updated",
      label: t("pinnedRecentlyUpdated"),
      endContent: pinnedSort === "updated" ? <Check size={16} /> : undefined,
      isDisabled: pinSaving,
      onClick: () => void savePreferences({ pinnedSort: "updated" }),
    },
    {
      id: "manual",
      label: t("pinnedManualOrder"),
      endContent: pinnedSort === "manual" ? <Check size={16} /> : undefined,
      isDisabled: pinSaving,
      onClick: () => void savePreferences({ pinnedSort: "manual" }),
    },
  ];
  const recentOptions: DropdownMenuOption[] = [
    {
      id: "projects-in-recents",
      label: t("sidebarProjectsInRecents"),
      endContent:
        snapshot?.preferences.projectsInRecents !== false ? (
          <Check size={16} />
        ) : undefined,
      isDisabled: pinSaving,
      onClick: () =>
        void savePreferences({
          projectsInRecents: snapshot?.preferences.projectsInRecents === false,
        }),
    },
  ];
  const organizationItems: DropdownMenuOption[] = [
    {
      type: "section",
      title: t("sidebarGroupBy"),
      items: [
        {
          id: "group-workspace",
          label: isZh ? "按工作区" : "By workspace",
          endContent:
            effectiveGrouping === "project" ? <Check size={16} /> : undefined,
          isDisabled: pinSaving,
          onClick: () => {
            setWorkspaceTreeEnabled(false);
            if (grouping !== "project") {
              void savePreferences({ sidebarGrouping: "project" });
            }
          },
        },
        {
          id: "group-workspace-tree",
          label: isZh ? "工作区树" : "Workspace tree",
          endContent:
            effectiveGrouping === "workspace-tree" ? (
              <Check size={16} />
            ) : undefined,
          isDisabled: pinSaving,
          onClick: () => {
            setWorkspaceTreeEnabled(true);
            if (grouping !== "project") {
              void savePreferences({ sidebarGrouping: "project" });
            }
          },
        },
        {
          id: "group-list",
          label: t("sidebarFlatList"),
          endContent:
            effectiveGrouping === "list" ? <Check size={16} /> : undefined,
          isDisabled: pinSaving,
          onClick: () => {
            setWorkspaceTreeEnabled(false);
            if (grouping !== "list") {
              void savePreferences({ sidebarGrouping: "list" });
            }
          },
        },
      ],
    },
    { type: "divider" },
    {
      type: "section",
      title: t("sidebarChatSort"),
      items: [
        {
          id: "sort-manual",
          label: t("pinnedManualOrder"),
          endContent: chatsSort === "manual" ? <Check size={16} /> : undefined,
          isDisabled: pinSaving,
          onClick: () => void savePreferences({ chatsSort: "manual" }),
        },
        {
          id: "sort-updated",
          label: t("pinnedRecentlyUpdated"),
          endContent: chatsSort === "updated" ? <Check size={16} /> : undefined,
          isDisabled: pinSaving,
          onClick: () => void savePreferences({ chatsSort: "updated" }),
        },
      ],
    },
    { type: "divider" },
    {
      type: "section",
      title: isZh ? "筛选会话" : "Filter sessions",
      items: [
        {
          id: "archive-hide",
          label: isZh ? "隐藏已归档" : "Hide archived",
          endContent:
            archiveFilter === "hide" ? <Check size={16} /> : undefined,
          onClick: () => setArchiveFilter("hide"),
        },
        {
          id: "archive-show",
          label: isZh ? "显示全部" : "Show all",
          endContent:
            archiveFilter === "show" ? <Check size={16} /> : undefined,
          onClick: () => setArchiveFilter("show"),
        },
        {
          id: "archive-only",
          label: isZh ? "仅显示已归档" : "Only archived",
          endContent:
            archiveFilter === "only" ? <Check size={16} /> : undefined,
          onClick: () => setArchiveFilter("only"),
        },
      ],
    },
  ];
  const renderSession = (
    session: SidebarSession,
    orderScope?: { key: string; sessions: SidebarSession[] },
    pinIndex?: number,
  ) => {
    const isSessionArchived = Boolean(session.archived);
    const previewKey = JSON.stringify([
      session.path,
      session.id,
      orderScope?.key,
    ]);
    const isPinned = session.pinOrder !== undefined && !isSessionArchived;
    const running =
      props.connected !== false && session.execution?.status === "running";
    const waiting =
      props.connected !== false && session.execution?.waitingForInput;
    const outcome =
      session.firstUnread?.type === "turn"
        ? session.firstUnread.outcome
        : session.execution?.lastTurn?.outcome;
    const state = waiting
      ? "attention"
      : running
        ? "running"
        : session.unread
          ? outcome === "failed"
            ? "attention"
            : outcome === "completed"
              ? "completed"
              : "unread"
          : undefined;
    const StatusIcon =
      state === "running"
        ? LoaderCircle
        : state === "attention"
          ? CircleAlert
          : Circle;
    const queued =
      props.connected !== false
        ? (session.execution?.pendingFollowUps ?? 0)
        : 0;
    const selected =
      Boolean(confirmedPath) &&
      session.path === confirmedPath &&
      session.id === snapshot?.selectedSession?.id;
    const stateLabel =
      state === "attention"
        ? waiting
          ? "waiting"
          : "failed"
        : state === "running" && session.execution?.compacting
          ? "compacting"
          : state;
    const statusText = [
      ...(stateLabel ? [t("sidebarState_" + stateLabel)] : []),
      ...(queued > 0 ? [t("pendingFollowUpsHint", { count: queued })] : []),
    ].join(" · ");
    const timeText =
      session.modified &&
      (session.name || session.firstMessage || session.execution?.lastTurn)
        ? relativeTime(t, session.modified, now)
        : "";
    const chatIndex =
      orderScope?.sessions.findIndex(
        (item) => item.path === session.path && item.id === session.id,
      ) ?? -1;
    const manualPin = pinIndex !== undefined && pinnedSort === "manual";
    const manualChat =
      !isSessionArchived &&
      pinIndex === undefined &&
      chatsSort === "manual" &&
      Boolean(orderScope);
    const moveChat = (before?: SidebarSession | null) =>
      saveSidebarChange(() =>
        props.actions.setSessionOrder(
          session.path,
          session.id,
          before ? { path: before.path, id: before.id } : null,
        ),
      );
    const movementItems: DropdownMenuOption[] =
      pinIndex !== undefined
        ? pinMoveItems(pinIndex)
        : manualChat && orderScope
          ? [
              {
                id: "move-up",
                label: t("movePinUp"),
                icon: <ArrowUp />,
                isDisabled: pinSaving || chatIndex <= 0,
                onClick: () =>
                  void moveChat(
                    movedItemAnchor(orderScope.sessions, chatIndex, false),
                  ),
              },
              {
                id: "move-down",
                label: t("movePinDown"),
                icon: <ArrowDown />,
                isDisabled:
                  pinSaving || chatIndex === orderScope.sessions.length - 1,
                onClick: () =>
                  void moveChat(
                    movedItemAnchor(orderScope.sessions, chatIndex, true),
                  ),
              },
            ]
          : [];
    return (
      <li
        className={
          "session-row " +
          (session.unread ? "is-unread " : "") +
          (isSessionArchived ? "is-archived " : "") +
          (dropPath === session.path
            ? dropAfter
              ? "is-pin-drop-after"
              : "is-pin-drop-target"
            : "")
        }
        aria-label={sessionTitle(session, t("untitledSession"))}
        data-session-key={JSON.stringify([session.path, session.id])}
        onPointerEnter={(event) => {
          if (event.pointerType !== "touch")
            measureSessionTitle(event.currentTarget);
        }}
        data-dragging={
          (draggingSidebar &&
            ((draggedPin.current?.kind === "session" &&
              draggedPin.current.path === session.path &&
              draggedPin.current.id === session.id) ||
              (draggedChat.current?.path === session.path &&
                draggedChat.current.id === session.id))) ||
          undefined
        }
        key={session.path}
        draggable={
          !pinSaving && !props.query.trim() && (manualPin || manualChat)
        }
        onDragStart={(event) => {
          event.stopPropagation();
          if (manualPin)
            draggedPin.current = {
              kind: "session",
              path: session.path,
              id: session.id,
            };
          else if (manualChat && orderScope)
            draggedChat.current = {
              path: session.path,
              id: session.id,
              scope: orderScope.key,
            };
          else {
            event.preventDefault();
            return;
          }
          setDraggingSidebar(true);
          suppressDragClick.current = true;
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", session.id);
        }}
        onDragOver={(event) => {
          if (
            !(manualPin && draggedPin.current) &&
            !(manualChat && draggedChat.current?.scope === orderScope?.key)
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = "move";
          setDropPath(session.path);
          setWorkspaceDrop(null);
          const bounds = event.currentTarget.getBoundingClientRect();
          setDropAfter(dropIsAfter(event.clientY, bounds));
        }}
        onDragEnd={endDrag}
        onDrop={(event) => {
          const bounds = event.currentTarget.getBoundingClientRect();
          const after = dropIsAfter(event.clientY, bounds);
          if (manualPin && draggedPin.current) {
            event.preventDefault();
            event.stopPropagation();
            dropPin(draggedPin.current, pinIndex, after);
          } else if (
            manualChat &&
            orderScope &&
            draggedChat.current?.scope === orderScope.key
          ) {
            event.preventDefault();
            event.stopPropagation();
            const dragged = draggedChat.current;
            const before = droppedItemAnchor(
              orderScope.sessions,
              chatIndex,
              after,
            );
            void saveSidebarChange(() =>
              props.actions.setSessionOrder(
                dragged.path,
                dragged.id,
                before ? { path: before.path, id: before.id } : null,
              ),
            );
          } else return;
          endDrag();
        }}
      >
        <Tooltip
          placement="end"
          delay={450}
          onOpenChange={(open: boolean) =>
            setPreviewedSession((previous) =>
              open ? previewKey : previous === previewKey ? null : previous,
            )
          }
          content={
            previewedSession === previewKey ? (
              <span className="session-hover-preview">
                <strong>{sessionTitle(session, t("untitledSession"))}</strong>
                {session.cwd && <span>{compactPath(session.cwd, 3)}</span>}
                {timeText && (
                  <time dateTime={session.modified}>
                    {relativeTime(t, session.modified, now, "ago")}
                  </time>
                )}
                {statusText && <span>{statusText}</span>}
              </span>
            ) : null
          }
        >
          <button
            className={"session " + (selected ? "active" : "")}
            type="button"
            aria-current={selected ? "page" : undefined}
            aria-label={[
              sessionTitle(session, t("untitledSession")),
              session.path,
              statusText,
            ]
              .filter(Boolean)
              .join(" · ")}
            onClick={() => {
              if (isSessionArchived) {
                requestOpenSession(session);
                return;
              }
              if (
                selected &&
                session.unread &&
                props.sessionViewVisible &&
                props.connected !== false
              )
                void saveRead(session, true);
              void props.actions.selectSession(session.path);
            }}
            onDoubleClick={(event) => {
              if (
                !isSessionArchived &&
                selected &&
                props.connected !== false &&
                event.target instanceof Element &&
                event.target.closest(".session-title")
              )
                openEdit({
                  kind: "session",
                  path: session.path,
                  name: sessionTitle(session, t("untitledSession")),
                });
            }}
          >
            <span className="session-leading-slot" aria-hidden="true">
              {!isSessionArchived && state && (
                <Tooltip content={statusText}>
                  <span className="session-state-wrap">
                    <StatusIcon
                      className={"session-state session-state-" + state}
                    />
                  </span>
                </Tooltip>
              )}
            </span>
            <span className="session-copy">
              <span className="session-title-clip">
                <span className="session-title">
                  {sessionTitle(session, t("untitledSession"))}
                </span>
              </span>
              {activityOpen && (
                <span className="session-project">
                  <Folder aria-hidden="true" />
                  {snapshot?.workspaces.find(
                    (project) => project.path === sessionProject(session),
                  )?.name ?? compactPath(sessionProject(session))}
                </span>
              )}
            </span>
            {(statusText || timeText || isPinned) && (
              <span className="session-resting" aria-hidden="true">
                {statusText && (
                  <Tooltip content={statusText}>
                    <span className="session-status">
                      {queued > 0 && (
                        <span className="session-queue">
                          <ListOrdered />
                          <span>{queued > 99 ? "99+" : queued}</span>
                        </span>
                      )}
                    </span>
                  </Tooltip>
                )}
                {timeText && (
                  <time className="session-time" dateTime={session.modified}>
                    {timeText}
                  </time>
                )}
                {isPinned && (
                  <Pin className="session-resting-pin" aria-hidden="true" />
                )}
              </span>
            )}
          </button>
        </Tooltip>
        {!isSessionArchived && (
          <Tooltip
            content={t(isPinned ? "unpinConversation" : "pinConversation")}
          >
            <button
              type="button"
              className="session-pin-button"
              aria-label={t(isPinned ? "unpinConversation" : "pinConversation")}
              disabled={pinSaving}
              onClick={(event) => {
                const focus = captureSidebarFocus(event.currentTarget);
                void savePin(session, !isPinned).finally(focus);
              }}
            >
              <Pin
                aria-hidden="true"
                fill={isPinned ? "currentColor" : "none"}
              />
            </button>
          </Tooltip>
        )}
        <ConversationMenu
          session={session}
          archived={isSessionArchived}
          connected={props.connected !== false}
          pinSaving={pinSaving}
          restoring={restoring.has(session.path)}
          movementItems={movementItems}
          client={client}
          actions={props.actions}
          onRename={() =>
            openEdit({
              kind: "session",
              path: session.path,
              name: sessionTitle(session, t("untitledSession")),
            })
          }
          onPin={() => savePin(session, !isPinned)}
          onRead={() => saveRead(session, Boolean(session.unread))}
          onArchive={() =>
            isSessionArchived
              ? restore(session.path)
              : props.actions.archiveSession(session.path)
          }
          onNotice={(message, error = false) =>
            setActionNotice({ message, error })
          }
        />
      </li>
    );
  };

  type SidebarGroup = (typeof grouped)[number];
  const workspaceTree = useMemo(
    () => buildWorkspaceTree(projectGroups),
    [projectGroups],
  );
  const renderWorkspaceTreeNode = (
    node: WorkspaceTreeNode<SidebarGroup>,
  ): ReactNode => renderWorkspace(node.group, node.children);

  const renderWorkspace = (
    group: SidebarGroup,
    childNodes?: WorkspaceTreeNode<SidebarGroup>[],
    pinIndex?: number,
  ): ReactNode => {
    const collapsed =
      (archived ? archiveCollapsed : props.collapsed).has(group.path) &&
      !props.query.trim();
    const active = !group.ungrouped && activeWorkspace === group.path;
    const isPinnedWorkspace = group.pinOrder !== undefined;
    const projectIndex = projectGroups.findIndex(
      (project) => project.path === group.path,
    );
    const canReorder =
      (pinIndex === undefined || pinnedSort === "manual") &&
      !archived &&
      !group.ungrouped &&
      !pinSaving &&
      !props.query.trim();
    const acceptsDrop = (source: WebSidebarPinTarget) =>
      canReorder &&
      (pinIndex !== undefined ||
        (source.kind === "workspace" &&
          projectGroups.some((project) => project.path === source.path)));
    const moveProject = (down: boolean) =>
      saveSidebarChange(() =>
        props.actions.setWorkspaceOrder(
          group.path,
          movedItemAnchor(projectGroups, projectIndex, down)?.path ?? null,
        ),
      );
    const target: WebSidebarPinTarget = { kind: "workspace", path: group.path };
    const sessions = sortChats(
      collections
        ? group.sessions.filter((session) => session.pinOrder === undefined)
        : group.sessions,
    );
    const projectUnread = readableUnread.filter(
      (session) => !session.ungrouped && sessionProject(session) === group.path,
    );
    const expanded =
      archived ||
      Boolean(props.query.trim()) ||
      expandedGroups.has(group.path) ||
      sessions.length <= 6;
    const items: DropdownMenuOption[] = [
      ...(!archived
        ? [
            {
              id: "pin",
              label: t(isPinnedWorkspace ? "unpinWorkspace" : "pinWorkspace"),
              icon: <Pin />,
              isDisabled: pinSaving,
              onClick: () => void saveSidebarPin(target, !isPinnedWorkspace),
            },
            {
              id: "mark-read",
              label: t("sidebarMarkAllRead"),
              icon: <MailOpen />,
              isDisabled: readingAll || !projectUnread.length,
              onClick: () => void markAllRead(projectUnread),
            },
            ...(pinIndex !== undefined
              ? pinMoveItems(pinIndex)
              : [
                  {
                    id: "move-up",
                    label: t("movePinUp"),
                    icon: <ArrowUp />,
                    isDisabled: !canReorder || projectIndex <= 0,
                    onClick: () => void moveProject(false),
                  },
                  {
                    id: "move-down",
                    label: t("movePinDown"),
                    icon: <ArrowDown />,
                    isDisabled:
                      !canReorder || projectIndex === projectGroups.length - 1,
                    onClick: () => void moveProject(true),
                  },
                ]),
          ]
        : []),
      ...(!group.ungrouped
        ? [
            {
              id: "managed-worktrees",
              label: t("managedWorktrees"),
              icon: <Folder />,
              isDisabled: props.connected === false,
              onClick: () => {
                const row = Array.from(
                  sidebar.current?.querySelectorAll<HTMLElement>(
                    ".workspace-group",
                  ) ?? [],
                ).find((item) => item.dataset.workspaceKey === group.path);
                worktreeFocus.current = captureSidebarFocus(
                  row?.querySelector<HTMLElement>(
                    ".workspace-row-actions .menu-action-button",
                  ) ?? null,
                );
                queueMicrotask(() => setWorktreeWorkspace(group.path));
              },
            },
          ]
        : []),
      {
        id: "rename",
        label: t("renameWorkspace"),
        icon: <SquarePen />,
        onClick: () =>
          openEdit({ kind: "workspace", path: group.path, name: group.name }),
      },
      {
        id: "remove",
        label: t("removeWorkspace"),
        icon: <Trash2 />,
        variant: "destructive",
        onClick: () => {
          setRemoveError(false);
          setDeleteTarget({ path: group.path, name: group.name });
        },
      },
    ];
    return (
      <section
        className={
          "workspace-group " +
          (collapsed ? "collapsed " : "") +
          (active ? "is-active-workspace " : "") +
          (workspaceDrop === group.path
            ? dropAfter
              ? "is-pin-drop-after"
              : "is-pin-drop-target"
            : "")
        }
        key={group.path}
        data-workspace-key={group.path}
        aria-label={group.name}
        onDragOver={(event) => {
          if (!draggedPin.current || !acceptsDrop(draggedPin.current)) return;
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = "move";
          setWorkspaceDrop(group.path);
          setDropPath(null);
          const bounds = event.currentTarget.getBoundingClientRect();
          setDropAfter(dropIsAfter(event.clientY, bounds));
        }}
        onDragEnd={endDrag}
        onDragLeave={(event) => {
          if (
            !(event.relatedTarget instanceof Node) ||
            !event.currentTarget.contains(event.relatedTarget)
          )
            setWorkspaceDrop(null);
        }}
        onDrop={(event) => {
          if (!draggedPin.current || !acceptsDrop(draggedPin.current)) return;
          event.preventDefault();
          event.stopPropagation();
          const bounds = event.currentTarget.getBoundingClientRect();
          const after = dropIsAfter(event.clientY, bounds);
          const dragged = draggedPin.current;
          if (pinIndex !== undefined) {
            dropPin(dragged, pinIndex, after);
          } else if (
            dragged.kind === "workspace" &&
            dragged.path !== group.path
          ) {
            void saveSidebarChange(() =>
              props.actions.setWorkspaceOrder(
                dragged.path,
                after
                  ? (projectGroups[projectIndex + 1]?.path ?? null)
                  : group.path,
              ),
            );
          }
          endDrag();
        }}
      >
        {/* biome-ignore lint/a11y/noStaticElementInteractions: Dragging is an optional pointer shortcut; the adjacent menu provides keyboard reordering. */}
        <div
          className="workspace-button"
          draggable={canReorder}
          onDragStart={(event) => {
            if (
              !canReorder ||
              (event.target instanceof Element &&
                event.target.closest(".workspace-row-actions"))
            ) {
              event.preventDefault();
              return;
            }
            draggedPin.current = target;
            // Chromium captures the native drag before new drop areas move
            // the source. Ignore a delayed frame after drop/cancellation.
            requestAnimationFrame(() => {
              if (mounted.current && draggedPin.current === target)
                setDraggingSidebar(true);
            });
            suppressDragClick.current = true;
            event.dataTransfer.effectAllowed = "move";
            event.dataTransfer.setData("text/plain", group.path);
          }}
        >
          <button
            className="workspace-label"
            type="button"
            aria-expanded={!collapsed}
            aria-current={active ? "location" : undefined}
            disabled={Boolean(props.query.trim())}
            title={group.ungrouped ? undefined : group.path}
            onClick={() => {
              if (!archived) props.actions.toggleWorkspace(group.path);
              else
                setArchiveCollapsed((previous) => {
                  const next = new Set(previous);
                  if (next.has(group.path)) next.delete(group.path);
                  else next.add(group.path);
                  return next;
                });
            }}
          >
            <span className="workspace-toggle" aria-hidden="true">
              <span className="workspace-folder-slot">
                {collapsed ? (
                  <Folder className="workspace-folder" />
                ) : (
                  <FolderOpen className="workspace-folder" />
                )}
              </span>
              <span className="workspace-chevron-slot">
                <ChevronRight
                  className={
                    "workspace-chevron" + (collapsed ? "" : " is-open")
                  }
                />
              </span>
            </span>
            <span className="workspace-identity">
              <strong>{group.name}</strong>
              {group.showPath && <small>{compactPath(group.path)}</small>}
            </span>
          </button>
          {!group.ungrouped && (
            <span className="workspace-row-actions">
              <ActionMenu label={t("workspaceOptions")} items={items} />
              <Tooltip content={t("newSession")}>
                <button
                  className="workspace-action"
                  type="button"
                  aria-label={t("newSession") + " " + group.name}
                  disabled={creating}
                  aria-busy={creating || undefined}
                  onClick={() => void startSession(group.path)}
                >
                  <SquarePen />
                </button>
              </Tooltip>
            </span>
          )}
        </div>
        {!collapsed && (
          <>
            {childNodes && childNodes.length > 0 && (
              <div className="workspace-tree-children">
                {childNodes.map((child) => renderWorkspaceTreeNode(child))}
              </div>
            )}
            {!sessions.length &&
              !childNodes?.length &&
              !loadedHistoryBounded &&
              !archived &&
              !collections && (
                <p className="workspace-empty">{t("noConversations")}</p>
              )}
            {sessions.length > 0 && (
              <>
                <ul className="workspace-sessions">
                  {(expanded ? sessions : limitSessions(sessions, 5)).map(
                    (session) =>
                      renderSession(session, { key: group.path, sessions }),
                  )}
                </ul>
                {!archived && !props.query.trim() && sessions.length > 6 && (
                  <button
                    className="sidebar-show-more is-indented"
                    type="button"
                    aria-expanded={expandedGroups.has(group.path)}
                    onClick={() =>
                      setExpandedGroups((previous) => {
                        const next = new Set(previous);
                        if (next.has(group.path)) next.delete(group.path);
                        else next.add(group.path);
                        return next;
                      })
                    }
                  >
                    {t(
                      expandedGroups.has(group.path)
                        ? "sidebarShowLess"
                        : "sidebarShowMore",
                    )}
                  </button>
                )}
              </>
            )}
          </>
        )}
      </section>
    );
  };

  const canStartFromBrand = props.connected !== false;
  const newSessionVisibleText = isZh ? "新会话" : t("newSession");
  const newSessionShortcutText = isMac ? "⌘N" : "Ctrl+N";
  const newSessionKeyShortcut = isMac ? "Meta+N" : "Control+N";
  const sectionHeadingText =
    effectiveGrouping === "list"
      ? isZh
        ? "会话"
        : "Sessions"
      : isZh
        ? "工作区"
        : "Workspaces";
  const openInlineSearch = () => {
    const isRailCollapsed =
      props.sidebarCollapsed ||
      Boolean(sidebar.current?.closest(".sidebar-collapsed"));
    if (isRailCollapsed && !props.mobileOpen) {
      props.actions.toggleSidebar(false);
    }
    setInlineSearchOpen(true);
    props.actions.setSearchOpen(true);
    if (searchExpanded) searchInput.current?.focus({ preventScroll: true });
  };
  const closeInlineSearch = () => {
    if (searchRoot.current?.contains(document.activeElement))
      searchButton.current?.focus({ preventScroll: true });
    setInlineSearchOpen(false);
    props.actions.setQuery("");
    props.actions.setSearchOpen(false);
  };
  const pluginsActive = props.activeGlobalPanel === "plugins";
  const isListEmpty = trimmedQuery
    ? inlineSearchResults.length === 0 &&
      !currentRemoteSearch?.loading &&
      !currentRemoteSearch?.error
    : effectiveGrouping === "list"
      ? flatSessions.length === 0
      : projectGroups.length === 0 && !ungroupedGroup;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Only the modal dialog handles keys; the desktop complementary landmark does not.
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria-modal is present only with the responsive dialog role, verified by browser accessibility tests.
    <div
      ref={sidebar}
      id="session-sidebar"
      className="session-sidebar"
      inert={props.inert}
      role={props.mobileOpen ? "dialog" : "complementary"}
      aria-modal={props.mobileOpen || undefined}
      aria-label="Session navigation"
      tabIndex={props.mobileOpen ? -1 : undefined}
      onPointerDownCapture={() => {
        // A new gesture is intentional; only suppress the drag's trailing click.
        if (!draggedPin.current && !draggedChat.current)
          suppressDragClick.current = false;
      }}
      onClickCapture={(event) => {
        if (event.detail !== 0 && suppressDragClick.current) {
          event.preventDefault();
          event.stopPropagation();
          suppressDragClick.current = false;
        }
      }}
      onKeyDown={(event) => {
        if (!props.mobileOpen || event.defaultPrevented) return;
        // Native dialogs own focus; menus own dismissal but return Tab to the drawer.
        if (
          event.target instanceof Element &&
          (event.target.closest("dialog") ||
            (event.key !== "Tab" && event.target.closest('[role="menu"]')))
        )
          return;
        // Pointer-opened menus can leave focus on their trigger. Their own
        // layer must consume Escape before the surrounding mobile drawer.
        if (
          event.key === "Escape" &&
          sidebar.current?.querySelector(
            '[aria-haspopup="menu"][aria-expanded="true"]',
          )
        )
          return;
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          props.actions.closeMobileSidebar();
        }
        if (event.key !== "Tab") return;
        const controls = Array.from(
          sidebar.current?.querySelectorAll<HTMLElement>(
            "button, input, select, textarea, a[href], [tabindex]",
          ) ?? [],
        ).filter(
          (element) =>
            element.tabIndex >= 0 &&
            !element.matches(":disabled") &&
            element.checkVisibility({ visibilityProperty: true }),
        );
        const next = event.shiftKey ? controls.at(-1) : controls[0];
        const boundary = event.shiftKey ? controls[0] : controls.at(-1);
        if (
          document.activeElement === sidebar.current ||
          document.activeElement === boundary
        ) {
          event.preventDefault();
          next?.focus();
        }
      }}
    >
      <div className="sidebar-brand dsh-sidebar-brand">
        {canStartFromBrand ? (
          <button
            type="button"
            className="dsh-sidebar-brand-btn"
            aria-label={`OpenPI · ${t("newSession")}`}
            aria-keyshortcuts={newSessionKeyShortcut}
            disabled={creating}
            onClick={() => void startSession(props.selectedWorkspace)}
          >
            <span className="dsh-sidebar-brand-identity" aria-hidden="true">
              <span className="dsh-sidebar-brand-mark">
                <OpenPiLogo compact />
              </span>
              <span className="sidebar-brand-title dsh-sidebar-brand-title">
                OpenPI
              </span>
            </span>
          </button>
        ) : (
          <span className="dsh-sidebar-brand-btn is-static">
            <span className="dsh-sidebar-brand-identity">
              <span className="dsh-sidebar-brand-mark" aria-hidden="true">
                <OpenPiLogo compact />
              </span>
              <span className="sidebar-brand-title dsh-sidebar-brand-title">
                OpenPI
              </span>
            </span>
          </span>
        )}
        <Tooltip
          content={
            props.sidebarCollapsed ? t("expandSidebar") : t("collapseSidebar")
          }
          placement="end"
        >
          <button
            ref={closeButton}
            className="collapse-button dsh-sidebar-collapse"
            type="button"
            aria-label={
              props.sidebarCollapsed ? t("expandSidebar") : t("collapseSidebar")
            }
            onClick={() =>
              props.mobileOpen
                ? props.actions.closeMobileSidebar()
                : props.actions.toggleSidebar(false)
            }
          >
            <span className="dsh-rail-brand-mark" aria-hidden="true">
              <OpenPiLogo compact />
            </span>
            <PanelLeft
              size={16}
              className="dsh-collapse-icon is-expanded-icon"
              aria-hidden="true"
            />
            <PanelLeftOpen
              size={18}
              className="dsh-collapse-icon is-rail-icon"
              aria-hidden="true"
            />
          </button>
        </Tooltip>
      </div>

      <Tooltip content={t("newSession")} placement="end">
        <button
          className="new-session-button dsh-new-session-btn"
          type="button"
          aria-label={t("newSession")}
          aria-keyshortcuts={newSessionKeyShortcut}
          disabled={creating}
          aria-busy={creating || undefined}
          onClick={() => void startSession(props.selectedWorkspace)}
        >
          <span className="dsh-new-session-mask">
            <span className="dsh-new-session-content">
              {creating ? (
                <LoaderCircle
                  size={14}
                  className="new-session-spinner"
                  aria-hidden="true"
                />
              ) : (
                <MessageCirclePlus size={14} aria-hidden="true" />
              )}
              <span className="dsh-new-session-label">
                {newSessionVisibleText}
              </span>
            </span>
          </span>
          <span className="dsh-new-session-shortcut" aria-hidden="true">
            {newSessionShortcutText}
          </span>
        </button>
      </Tooltip>

      <nav className="dsh-panel-list" aria-label={t("sidebarOptions")}>
        <button
          type="button"
          className={"dsh-panel-item" + (pluginsActive ? " is-active" : "")}
          aria-label={t("pluginsSettings")}
          aria-current={pluginsActive ? "page" : undefined}
          disabled={props.settingsDisabled}
          onClick={() => {
            if (props.onOpenPlugins) props.onOpenPlugins();
            else if (props.onOpenSettingsSection)
              props.onOpenSettingsSection("plugins");
            else props.onOpenSettings();
          }}
        >
          <Puzzle
            size={16}
            className="dsh-panel-item-icon"
            aria-hidden="true"
          />
          <span className="dsh-panel-item-label">{t("pluginsSettings")}</span>
        </button>
        <button
          type="button"
          className="dsh-panel-item sidebar-activity-toggle"
          aria-label={t(
            activityOpen ? "sidebarViewChats" : "sidebarViewActivity",
          )}
          aria-pressed={activityOpen}
          onClick={() => {
            setActivityOpen(!activityOpen);
            setArchiveFilter("hide");
            setInlineSearchOpen(false);
            props.actions.setSearchOpen(false);
            props.actions.setQuery("");
          }}
        >
          <Clock3 className="dsh-panel-item-icon" aria-hidden="true" />
          <span className="dsh-panel-item-label">{t("sidebarActivity")}</span>
          {unreadSessions.length > 0 && <span className="sidebar-unread-dot" />}
        </button>
        <DropdownMenu
          className="sidebar-action-menu"
          button={{
            className: "dsh-panel-item dsh-panel-more",
            label: isZh ? "更多" : "More",
            "aria-label": isZh ? "更多" : "More",
            variant: "ghost",
            children: (
              <span className="dsh-panel-more-row">
                <LayoutGrid
                  className="dsh-panel-item-icon"
                  aria-hidden="true"
                />
                <span className="dsh-panel-item-label">
                  {isZh ? "更多" : "More"}
                </span>
              </span>
            ),
          }}
          items={[
            ...(props.onOpenSettingsSection
              ? [
                  {
                    id: "skills",
                    label: t("skillsSettings"),
                    icon: <BookOpen />,
                    isDisabled: props.settingsDisabled,
                    onClick: () => props.onOpenSettingsSection?.("skills"),
                  },
                  {
                    id: "subagents",
                    label: t("subagentsSettings"),
                    icon: <Bot />,
                    isDisabled: props.settingsDisabled,
                    onClick: () => props.onOpenSettingsSection?.("subagents"),
                  },
                ]
              : []),
            {
              id: "search",
              label: t("transcriptSearch"),
              icon: <Search />,
              onClick: () => setTranscriptSearchOpen(true),
            },
            {
              id: "collections",
              label: isZh ? "置顶和最近会话" : "Pinned and recent",
              icon: <Pin />,
              endContent: collections ? <Check size={16} /> : undefined,
              onClick: () => {
                if (!collections) {
                  setArchiveFilter("hide");
                  setActivityOpen(false);
                  closeInlineSearch();
                }
                setShowCollections(!collections);
              },
            },
          ]}
          menuWidth={220}
          hasChevron={false}
        />
      </nav>

      <TranscriptSearchDialog
        open={transcriptSearchOpen}
        initialQuery={props.query}
        archiveFilter={remoteArchiveFilter}
        sessions={dialogSessions}
        workspaces={snapshot?.workspaces ?? []}
        onClose={() => setTranscriptSearchOpen(false)}
        onOpenMessage={async (anchor, signal) => {
          const opened = await props.actions.navigateToMessage(anchor, signal);
          if (opened && archiveFilter === "only") setArchiveFilter("hide");
          return opened;
        }}
        onOpenSession={async (path, signal) => {
          const opened = await props.actions.selectSession(path);
          if (
            !signal?.aborted &&
            opened !== false &&
            archiveFilter === "only"
          ) {
            setArchiveFilter("hide");
          }
          return opened;
        }}
        onRestoreArchivedSession={restore}
        onCreateSession={() => void startSession(props.selectedWorkspace)}
      />
      <div className="sidebar-navigation">
        {actionNotice && (
          <p
            className="sidebar-scope-note sidebar-action-feedback"
            role={actionNotice.error ? "alert" : "status"}
          >
            {actionNotice.message}
          </p>
        )}
        {pinError && (
          <p className="sidebar-scope-note" role="alert">
            {t("sidebarSaveFailed")}
          </p>
        )}
        {readError && (
          <p className="sidebar-scope-note" role="alert">
            {t("sidebarReadFailed")}
          </p>
        )}
        {activityOpen ? (
          <SidebarActivity
            sessions={snapshot?.sessions ?? []}
            connected={props.connected}
            readingAll={readingAll}
            markAllRead={markAllRead}
            renderSession={renderSession}
          />
        ) : (
          <>
            <div
              className={
                "workspace-heading sidebar-section-heading" +
                (searchExpanded ? " is-searching" : "")
              }
            >
              <span
                className={
                  "workspace-heading-label" +
                  (searchExpanded ? " is-hidden" : "")
                }
              >
                {sectionHeadingText}
              </span>
              <div
                ref={searchRoot}
                className={
                  "dsh-workspace-search-slot" +
                  (searchExpanded ? " is-expanded" : "")
                }
              >
                <div
                  className={
                    "dsh-workspace-search" +
                    (searchExpanded ? " is-expanded" : "")
                  }
                >
                  <Tooltip content={t("searchConversations")} placement="below">
                    <button
                      ref={searchButton}
                      type="button"
                      className="dsh-workspace-search-btn"
                      aria-label={t("searchConversations")}
                      aria-expanded={searchExpanded}
                      onClick={openInlineSearch}
                    >
                      <Search
                        size={searchExpanded ? 12 : 14}
                        aria-hidden="true"
                      />
                    </button>
                  </Tooltip>
                  <input
                    ref={searchInput}
                    type="search"
                    className="dsh-workspace-search-input"
                    value={props.query}
                    placeholder={isZh ? "搜索会话名称" : t("searchPlaceholder")}
                    maxLength={maxQueryLength}
                    aria-label={t("searchConversations")}
                    inert={!searchExpanded}
                    tabIndex={searchExpanded ? 0 : -1}
                    onChange={(event) =>
                      props.actions.setQuery(
                        event.target.value.slice(0, maxQueryLength),
                      )
                    }
                    onKeyDown={(event) => {
                      if (
                        event.key === "Escape" &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        event.stopPropagation();
                        closeInlineSearch();
                      }
                    }}
                  />
                  {searchExpanded && (
                    <button
                      type="button"
                      className="dsh-workspace-search-clear"
                      aria-label={t("closeSearch")}
                      onClick={(event) => {
                        event.stopPropagation();
                        closeInlineSearch();
                      }}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
              <div
                inert={searchExpanded}
                className={
                  "workspace-actions sidebar-section-actions is-always-visible" +
                  (searchExpanded ? " is-hidden" : "")
                }
              >
                <ActionMenu
                  label={t("sidebarProjectOptions")}
                  items={organizationItems}
                  icon={<SlidersHorizontal />}
                />
                <Tooltip content={t("addWorkspace")}>
                  <button
                    className="icon-button"
                    type="button"
                    aria-label={t("addWorkspace")}
                    onClick={() => void props.actions.chooseWorkspace()}
                  >
                    <FolderPlus />
                  </button>
                </Tooltip>
              </div>
            </div>
            {includeArchived && (
              <div className="sidebar-archive-actions">
                <Tooltip content={t("refreshArchives")} placement="end">
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={t("refreshArchives")}
                    disabled={archiveLoading}
                    onClick={() => void loadArchives()}
                  >
                    <RefreshCw aria-hidden="true" />
                  </button>
                </Tooltip>
                {archiveLoading && (
                  <span role="status">{t("loadingArchives")}</span>
                )}
              </div>
            )}
            {queryTruncated && (
              <p className="sidebar-scope-note" role="status">
                {isZh
                  ? `搜索关键字已截断至前 ${maxQueryLength} 个字符。`
                  : `Search query capped at ${maxQueryLength} characters.`}
              </p>
            )}
            {includeArchived && scopedArchiveError && (
              <div className="sidebar-scope-note" role="alert">
                <p>
                  {t(
                    scopedArchiveError.kind === "stale"
                      ? "archiveCursorStale"
                      : "archiveLoadFailed",
                  )}
                </p>
                <button
                  type="button"
                  disabled={archiveLoading}
                  onClick={() =>
                    void loadArchives(
                      scopedArchiveError.kind === "stale"
                        ? undefined
                        : scopedArchiveError.cursor,
                      scopedArchiveError.retainedCount,
                    )
                  }
                >
                  {t(
                    scopedArchiveError.kind === "stale"
                      ? "refreshArchives"
                      : "retryArchives",
                  )}
                </button>
              </div>
            )}
            {includeArchived &&
              Boolean(scopedArchivePage?.truncation.recordsUnscanned) && (
                <p className="sidebar-scope-note">
                  {t("archiveScanBounded", {
                    count: scopedArchivePage?.truncation.recordsUnscanned,
                  })}
                </p>
              )}
            {!archived && loadedHistoryBounded && (
              <p className="sidebar-scope-note">
                {t("loadedHistoryBounded", {
                  sessions: snapshot?.truncation.sessionsOmitted,
                  workspaces: snapshot?.truncation.workspacesOmitted,
                })}
              </p>
            )}
            {includeArchived && restoreError && (
              <p className="sidebar-scope-note" role="alert">
                {t("restoreFailed")}
              </p>
            )}
            <div className="workspace-tree">
              {!archived &&
                (sidebarPins.length > 0 ||
                  (draggingSidebar &&
                    draggedPin.current &&
                    pinnedSort === "manual")) && (
                  <section
                    className={
                      "pinned-section " +
                      (workspaceDrop === "pinned-tail"
                        ? "is-pin-drop-after"
                        : "")
                    }
                    aria-label={t("pinnedConversations")}
                    onDragOver={(event) => {
                      if (
                        pinSaving ||
                        pinnedSort !== "manual" ||
                        !draggedPin.current ||
                        props.query.trim()
                      )
                        return;
                      event.preventDefault();
                      event.dataTransfer.dropEffect = "move";
                      setWorkspaceDrop("pinned-tail");
                      setDropPath(null);
                    }}
                    onDragLeave={(event) => {
                      if (
                        !(event.relatedTarget instanceof Node) ||
                        !event.currentTarget.contains(event.relatedTarget)
                      )
                        setWorkspaceDrop(null);
                    }}
                    onDrop={(event) => {
                      if (
                        pinSaving ||
                        pinnedSort !== "manual" ||
                        !draggedPin.current ||
                        props.query.trim()
                      )
                        return;
                      event.preventDefault();
                      event.stopPropagation();
                      void saveSidebarPin(draggedPin.current, true, null);
                      endDrag();
                    }}
                  >
                    <div className="sidebar-section-heading">
                      <button
                        type="button"
                        className="workspace-heading-label"
                        aria-expanded={
                          !pinsCollapsed || Boolean(props.query.trim())
                        }
                        onClick={() => setPinsCollapsed((value) => !value)}
                      >
                        {t("pinnedConversations")}
                        <ChevronDown
                          className={
                            pinsCollapsed && !props.query.trim()
                              ? "is-collapsed"
                              : ""
                          }
                          aria-hidden="true"
                        />
                      </button>
                      <div className="sidebar-section-actions">
                        <ActionMenu
                          label={t("pinnedOptions")}
                          items={pinSortItems}
                          alignment="end"
                        />
                      </div>
                    </div>
                    {draggingSidebar &&
                      pinnedSort === "manual" &&
                      (sidebarPins.length === 0 || pinsCollapsed) && (
                        <p className="sidebar-drop-hint">
                          {t("sidebarDropPin")}
                        </p>
                      )}
                    {(!pinsCollapsed || Boolean(props.query.trim())) && (
                      <ul className="pinned-sessions">
                        {sidebarPins.map((pin, index) =>
                          pin.kind === "session" ? (
                            renderSession(pin.session, undefined, index)
                          ) : (
                            <li
                              key={pin.project.path}
                              className="pinned-workspace"
                            >
                              {renderWorkspace(pin.project, undefined, index)}
                            </li>
                          ),
                        )}
                      </ul>
                    )}
                  </section>
                )}
              {trimmedQuery ? (
                <div
                  className="dsh-search-results"
                  role="listbox"
                  aria-label={t("searchConversations")}
                >
                  {inlineSearchResults.map((item) => {
                    const isSessionArchived = Boolean(item.session.archived);
                    const selected =
                      Boolean(confirmedPath) &&
                      item.session.path === confirmedPath &&
                      item.session.id === snapshot?.selectedSession?.id;
                    const running =
                      props.connected !== false &&
                      item.session.execution?.status === "running";
                    const waiting =
                      props.connected !== false &&
                      item.session.execution?.waitingForInput;
                    return (
                      <div
                        key={item.key}
                        className={
                          "dsh-search-result-row" +
                          (selected ? " is-selected" : "") +
                          (isSessionArchived ? " is-archived" : "")
                        }
                        role="option"
                        aria-selected={selected}
                        tabIndex={0}
                        onClick={() =>
                          void selectFromInlineSearch(item.session)
                        }
                        onKeyDown={(event) => {
                          if (event.target !== event.currentTarget) return;
                          if (event.key !== "Enter" && event.key !== " ")
                            return;
                          event.preventDefault();
                          void selectFromInlineSearch(item.session);
                        }}
                      >
                        <span className="dsh-search-result-heading">
                          <span
                            className="session-leading-slot"
                            aria-hidden="true"
                          >
                            {!isSessionArchived &&
                              (running ? (
                                <LoaderCircle className="session-state session-state-running" />
                              ) : waiting ? (
                                <CircleAlert className="session-state session-state-attention" />
                              ) : item.session.unread ? (
                                <Circle className="session-state session-state-unread" />
                              ) : null)}
                          </span>
                          <span className="session-title dsh-search-result-title">
                            {item.title}
                          </span>
                          {!isSessionArchived &&
                            !item.session.ungrouped &&
                            snapshot?.workspaces.some(
                              (w) => w.path === sessionProject(item.session),
                            ) && (
                              <button
                                type="button"
                                className="dsh-search-unarchive-btn dsh-search-create"
                                aria-label={
                                  t("newSession") + " " + item.workspace
                                }
                                aria-busy={creating || undefined}
                                disabled={creating}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  void startSession(
                                    sessionProject(item.session),
                                  );
                                }}
                              >
                                <SquarePen size={14} aria-hidden="true" />
                              </button>
                            )}
                          {isSessionArchived && (
                            <Tooltip content={t("restoreConversation")}>
                              <button
                                type="button"
                                className="dsh-search-unarchive-btn"
                                aria-label={t("restoreConversation")}
                                disabled={restoring.has(item.session.path)}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  void restore(item.session.path);
                                }}
                              >
                                <ArchiveRestore size={14} aria-hidden="true" />
                              </button>
                            </Tooltip>
                          )}
                        </span>
                        <span className="dsh-search-result-meta">
                          <span className="dsh-search-result-workspace">
                            {item.workspace}
                          </span>
                          {item.snippet && (
                            <span className="dsh-search-result-snippet">
                              {item.snippet}
                            </span>
                          )}
                        </span>
                      </div>
                    );
                  })}
                  {currentRemoteSearch?.loading && (
                    <div
                      className="dsh-search-pending"
                      role="status"
                      aria-label={t("transcriptSearching")}
                    >
                      <LoaderCircle
                        size={14}
                        className="new-session-spinner"
                        aria-hidden="true"
                      />
                      <span>{t("transcriptSearching")}</span>
                    </div>
                  )}
                  {currentRemoteSearch?.error && (
                    <div
                      className="dsh-search-feedback dsh-search-error"
                      role="alert"
                    >
                      <span>{t("transcriptSearchFailed")}</span>
                      <button
                        type="button"
                        className="dsh-search-retry-btn"
                        onClick={() =>
                          setRemoteSearchRetry((value) => value + 1)
                        }
                      >
                        {t("transcriptSearchRetry")}
                      </button>
                    </div>
                  )}
                  {currentRemoteSearch &&
                    (currentRemoteSearch.partial ||
                      currentRemoteSearch.limitReached) && (
                      <p
                        className="dsh-search-feedback dsh-search-partial"
                        role="status"
                      >
                        {currentRemoteSearch.partial && (
                          <span>{t("transcriptSearchPartial")}</span>
                        )}
                        {currentRemoteSearch.limitReached && (
                          <span>
                            {currentRemoteSearch.partial ? " " : ""}
                            {isZh
                              ? "匹配结果已达上限，请缩小搜索范围。"
                              : "Result limit reached. Narrow your search to see more."}
                          </span>
                        )}
                      </p>
                    )}
                  <button
                    type="button"
                    className="sidebar-content-search"
                    onClick={() => setTranscriptSearchOpen(true)}
                  >
                    <Search aria-hidden="true" />
                    <span>{t("transcriptSearch")}</span>
                    <span
                      className="dsh-search-shortcut-kbd"
                      aria-hidden="true"
                    >
                      {isMac ? "⌘K" : "Ctrl+K"}
                    </span>
                  </button>
                </div>
              ) : collections &&
                effectiveGrouping === "list" ? null : effectiveGrouping ===
                "list" ? (
                <ul className="recent-sessions">
                  {flatSessions.map((session) =>
                    renderSession(session, {
                      key: "flat",
                      sessions: flatSessions,
                    }),
                  )}
                </ul>
              ) : effectiveGrouping === "workspace-tree" ? (
                <>
                  {workspaceTree.map((node) => renderWorkspaceTreeNode(node))}
                  {!collections &&
                    ungroupedGroup &&
                    renderWorkspace(ungroupedGroup)}
                </>
              ) : (
                <>
                  {(archived ? grouped : shownProjects).map((group) =>
                    renderWorkspace(group),
                  )}
                  {!archived &&
                    draggingSidebar &&
                    draggedPin.current?.kind === "workspace" && (
                      <section
                        className={
                          "sidebar-project-tail " +
                          (workspaceDrop === "project-tail"
                            ? "is-pin-drop-target"
                            : "")
                        }
                        aria-label={t("sidebarDropProjectLast")}
                        onDragOver={(event) => {
                          if (
                            pinSaving ||
                            draggedPin.current?.kind !== "workspace"
                          )
                            return;
                          event.preventDefault();
                          event.dataTransfer.dropEffect = "move";
                          setWorkspaceDrop("project-tail");
                          setDropPath(null);
                        }}
                        onDragLeave={(event) => {
                          if (
                            !(event.relatedTarget instanceof Node) ||
                            !event.currentTarget.contains(event.relatedTarget)
                          )
                            setWorkspaceDrop(null);
                        }}
                        onDrop={(event) => {
                          if (
                            pinSaving ||
                            draggedPin.current?.kind !== "workspace"
                          )
                            return;
                          event.preventDefault();
                          const target = draggedPin.current;
                          void saveSidebarChange(() =>
                            props.actions.setWorkspaceOrder(target.path, null),
                          );
                          endDrag();
                        }}
                      >
                        {t("sidebarDropProjectLast")}
                      </section>
                    )}
                  {!archived && projectGroups.length > 6 && (
                    <button
                      className="sidebar-show-more"
                      type="button"
                      aria-expanded={projectsExpanded}
                      onClick={() => setProjectsExpanded((value) => !value)}
                    >
                      {t(
                        projectsExpanded
                          ? "sidebarShowLess"
                          : "sidebarShowMore",
                      )}
                    </button>
                  )}
                  {!collections &&
                    !archived &&
                    ungroupedGroup &&
                    renderWorkspace(ungroupedGroup)}
                </>
              )}
              {collections && !trimmedQuery && (
                <section
                  className="sidebar-recents"
                  aria-label={t("sidebarRecent")}
                >
                  <div className="sidebar-section-heading">
                    <button
                      type="button"
                      className="workspace-heading-label"
                      aria-expanded={
                        !recentsCollapsed || Boolean(props.query.trim())
                      }
                      onClick={() => setRecentsCollapsed((value) => !value)}
                    >
                      {t("sidebarRecent")}
                      <ChevronDown
                        className={
                          recentsCollapsed && !props.query.trim()
                            ? "is-collapsed"
                            : ""
                        }
                        aria-hidden="true"
                      />
                    </button>
                    <div className="sidebar-section-actions">
                      <ActionMenu
                        label={t("sidebarRecentOptions")}
                        items={recentOptions}
                      />
                    </div>
                  </div>
                  {(!recentsCollapsed || Boolean(props.query.trim())) && (
                    <ul className="recent-sessions">
                      {shownRecent.map((session) =>
                        renderSession(session, {
                          key: "recent",
                          sessions: recentSessions,
                        }),
                      )}
                    </ul>
                  )}
                  {!recentsCollapsed &&
                    shownRecent.length < recentSessions.length && (
                      <button
                        className="sidebar-show-more"
                        type="button"
                        onClick={() => setRecentCount((count) => count + 10)}
                      >
                        {t("sidebarShowMore")}
                      </button>
                    )}
                </section>
              )}
              {isListEmpty && !sidebarPins.length && (
                <div
                  className="dsh-empty-state"
                  hidden={
                    archived && (archiveLoading || Boolean(scopedArchiveError))
                  }
                >
                  {archived ? (
                    <Archive size={24} aria-hidden="true" />
                  ) : (
                    <Folder size={24} aria-hidden="true" />
                  )}
                  <span>
                    {trimmedQuery
                      ? t(
                          archived &&
                            scopedArchivePage?.truncation.recordsUnscanned
                            ? "noMatchingScannedArchives"
                            : !archived && loadedHistoryBounded
                              ? "noMatchingLoaded"
                              : "noMatching",
                        )
                      : t(
                          archived
                            ? scopedArchivePage?.truncation.recordsUnscanned
                              ? "noScannedArchives"
                              : "noArchivedSessions"
                            : "noSessions",
                        )}
                  </span>
                  {archived && !trimmedQuery && (
                    <button
                      type="button"
                      className="dsh-empty-action"
                      onClick={() => setArchiveFilter("hide")}
                    >
                      {isZh ? "查看其他会话" : "View other sessions"}
                    </button>
                  )}
                </div>
              )}
              {includeArchived &&
                scopedArchivePage?.nextCursor &&
                scopedArchiveError?.kind !== "stale" && (
                  <button
                    type="button"
                    className="sidebar-archive-more"
                    disabled={archiveLoading}
                    onClick={() =>
                      void loadArchives(scopedArchivePage.nextCursor)
                    }
                  >
                    {t("moreArchives")}
                  </button>
                )}
            </div>
          </>
        )}
      </div>
      <span className="dsh-sidebar-fade" aria-hidden="true" />
      <div className="sidebar-footer dsh-sidebar-footer">
        <div className="dsh-sidebar-footer-row">
          <Tooltip content={t("settings")} placement="above">
            <button
              className="sidebar-settings-button dsh-sidebar-settings-btn"
              type="button"
              aria-label={t("settings")}
              data-provider-settings-trigger
              disabled={props.settingsDisabled}
              onClick={props.onOpenSettings}
            >
              <Settings size={16} aria-hidden="true" />
              <span>{t("settings")}</span>
            </button>
          </Tooltip>
          {connectionIndicatorPhase !== undefined && (
            <div
              className={
                "dsh-sidebar-footer-status " +
                (connectionIndicatorPhase === "recovered"
                  ? "is-recovered"
                  : "is-connecting")
              }
              role="status"
            >
              {connectionIndicatorPhase === "recovered" ? (
                <>
                  <Check size={14} aria-hidden="true" />
                  <span>{isZh ? "已恢复连接" : "Reconnected"}</span>
                </>
              ) : (
                <>
                  <LoaderCircle
                    size={14}
                    className="new-session-spinner"
                    aria-hidden="true"
                  />
                  <span>{t("reconnecting")}</span>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      <Dialog
        isOpen={Boolean(editTarget)}
        onOpenChange={(open: boolean) =>
          !open && !saveInFlight.current && setEditTarget(null)
        }
        purpose="form"
        width={400}
        aria-label={
          editTarget?.kind === "workspace"
            ? t("renameWorkspace")
            : t("renameConversation")
        }
      >
        <form
          className="openpi-dialog"
          onSubmit={(event) => {
            event.preventDefault();
            void saveEdit();
          }}
        >
          <strong>
            {editTarget?.kind === "workspace"
              ? t("renameWorkspace")
              : t("renameConversation")}
          </strong>
          <input
            ref={editInput}
            value={draft}
            maxLength={80}
            disabled={saving}
            aria-label={
              editTarget?.kind === "workspace"
                ? t("workspaceName")
                : t("conversationName")
            }
            onChange={(event) => setDraft(event.target.value)}
          />
          {editError && (
            <p className="sidebar-dialog-error" role="alert">
              {t("renameFailed")}
            </p>
          )}
          <div className="dialog-actions">
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                if (!saveInFlight.current) setEditTarget(null);
              }}
            >
              {t("cancel")}
            </button>
            <button
              type="submit"
              className="primary"
              disabled={
                saving || !draft.trim() || draft.trim() === editTarget?.name
              }
            >
              {t(saving ? "savingName" : "save")}
            </button>
          </div>
        </form>
      </Dialog>

      {worktreeWorkspace && (
        <ManagedWorktreesDialog
          key={worktreeWorkspace}
          workspace={worktreeWorkspace}
          client={client}
          actions={props.actions}
          connected={props.connected !== false}
          onClose={() => {
            setWorktreeWorkspace(null);
            worktreeFocus.current?.();
          }}
        />
      )}
      <Dialog
        isOpen={Boolean(deleteTarget)}
        onOpenChange={(open: boolean) =>
          !open && !removeInFlight.current && setDeleteTarget(null)
        }
        purpose="form"
        width={440}
        aria-label={t("removeWorkspace")}
      >
        <div className="openpi-dialog">
          <strong>{t("removeWorkspace")}</strong>
          <p className="sidebar-dialog-path">{deleteTarget?.path}</p>
          <p>
            {deleteTarget?.name}：{t("workspaceDeleteConfirm")}
          </p>
          {removeError && (
            <p className="sidebar-dialog-error" role="alert">
              {t("workspaceRemoveFailed")}
            </p>
          )}
          <div className="dialog-actions">
            <button
              type="button"
              disabled={removing}
              onClick={() => {
                if (!removeInFlight.current) setDeleteTarget(null);
              }}
            >
              {t("cancel")}
            </button>
            <button
              type="button"
              className="danger"
              disabled={removing}
              onClick={() => void removeWorkspace()}
            >
              {t(removing ? "removingWorkspace" : "removeWorkspace")}
            </button>
          </div>
        </div>
      </Dialog>
      {unarchiveOpenTarget && (
        <Dialog
          isOpen
          onOpenChange={(open: boolean) => {
            if (!open && !unarchiveOpenPending) {
              setUnarchiveOpenTarget(null);
              setUnarchiveOpenError(false);
            }
          }}
          purpose="form"
          width={420}
          aria-label={isZh ? "会话已归档" : "Conversation archived"}
        >
          <div className="openpi-dialog">
            <strong>{isZh ? "会话已归档" : "Conversation archived"}</strong>
            <p className="sidebar-dialog-path">{unarchiveOpenTarget.name}</p>
            <p>
              {isZh
                ? "此会话已归档，需要先取消归档才能打开。"
                : "This conversation is archived and must be unarchived before opening."}
            </p>
            {unarchiveOpenError && (
              <p className="sidebar-dialog-error" role="alert">
                {t("restoreFailed")}
              </p>
            )}
            <div className="dialog-actions">
              <button
                type="button"
                disabled={unarchiveOpenPending}
                onClick={() => {
                  if (!unarchiveOpenPending) {
                    setUnarchiveOpenTarget(null);
                    setUnarchiveOpenError(false);
                  }
                }}
              >
                {t("cancel")}
              </button>
              <button
                type="button"
                className="primary"
                disabled={unarchiveOpenPending}
                onClick={() => void confirmUnarchiveAndOpen()}
              >
                {unarchiveOpenPending
                  ? isZh
                    ? "正在取消归档…"
                    : "Unarchiving…"
                  : isZh
                    ? "取消归档并打开"
                    : "Unarchive & Open"}
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
