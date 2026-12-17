import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import {
  Bot,
  ListChecks,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Puzzle,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import type {
  WebHistoryAnchor,
  WebSessionProjection,
} from "../../../protocol/types.ts";
import {
  type MarkdownOpenInWorkbar,
  WorkbarLinkContext,
} from "../components/Markdown.tsx";
import { OpenPiLogo } from "../components/OpenPiLogo.tsx";
import { PaneResizeHandle } from "../components/PaneResizeHandle.tsx";
import {
  ArtifactProvider,
  type ArtifactProviderHandle,
} from "../features/artifacts/Artifacts.tsx";
import { ArtifactContext } from "../features/artifacts/context.ts";
import { ExecutionAuthorityControl } from "../features/composer/ExecutionAuthorityControl.tsx";
import { Composer } from "../features/composer/Composer.tsx";
import {
  InspectionPanel,
  type InspectionTarget,
} from "../features/inspection/InspectionPanel.tsx";
import {
  QuestionPanel,
  type QuestionWorkingCache,
} from "../features/questions/QuestionPanel.tsx";
import type { DiffLineReference } from "../features/review/DiffCodePreview.tsx";
import type { PlanTextReference } from "../features/review/review-reference.ts";
import { useGitReview } from "../features/review/use-git-review.ts";
import { WorkspaceToast } from "../features/sessions/WorkspaceToast.tsx";
import { ConversationActions } from "../features/sessions/ConversationMenu.tsx";
import { ArchiveNotifications } from "../features/sessions/ArchiveNotifications.tsx";
import { SessionSidebar } from "../features/sessions/SessionSidebar.tsx";
import {
  PluginManagerPage,
  type PluginManagerTab,
} from "../features/settings/PluginManagerPage.tsx";
import {
  ProviderSettingsPage,
  type SettingsSection,
  settingsSectionFromUrl,
} from "../features/settings/ProviderSettingsPage.tsx";
import { recordedSubagents } from "../features/subagents/recorded-subagents.ts";
import { SessionOverview } from "../features/subagents/SessionOverview.tsx";
import { SubagentPanel } from "../features/subagents/SubagentPanel.tsx";
import { subagentOverview } from "../features/subagents/subagent-overview.ts";
import {
  loadSubagentPanelPosition,
  saveSubagentPanelPosition,
} from "../features/subagents/subagent-panel-position.ts";
import { Trajectory } from "../features/trajectory/Trajectory.tsx";
import {
  createSessionReadingCache,
  type ReadingPosition,
  sessionReadingScope,
} from "../features/transcript/session-reading-state.ts";
import { Transcript } from "../features/transcript/Transcript.tsx";
import { useBrowserConnector } from "../features/workbar/browser-connector.ts";
import { useBrowserControl } from "../features/workbar/browser-control.ts";
import { SessionUsageBar } from "../features/workbar/SessionUsageBar.tsx";
import type { WorkbarTool } from "../features/workbar/types.ts";
import { WorkbarPanel } from "../features/workbar/WorkbarPanel.tsx";
import {
  loadWorkbarPositions,
  saveWorkbarPositions,
  type WorkbarWorkspace,
} from "../features/workbar/workbar-position-storage.ts";
import { sessionTitle, workspaceName } from "../lib/format.ts";
import { isControlledSession } from "../lib/session-control.ts";
import { WebClient } from "../protocol/client.ts";
import { webStore } from "../store/web-store.ts";
import {
  useMonotonicRevision,
  useWorkbarOpenRequests,
  type WorkbarOpenInput,
} from "./workbar-open-requests.ts";

// DSH ui-layout/columns.ts: left 280 (264–420, rail 56), center >= 400,
// right workbar 45% of the viewport (300–70%). <1024 auto-collapses the
// left column into its rail; <768 uses the drawer.
const SIDEBAR_DEFAULT_WIDTH = 280;
const SIDEBAR_MIN_WIDTH = 264;
const SIDEBAR_MAX_WIDTH = 420;
const SIDEBAR_COLLAPSE_THRESHOLD = 200;
const SIDEBAR_RAIL_WIDTH = 56;
const SIDEBAR_AUTO_COLLAPSE_BELOW = 1_024;
const AUXILIARY_DEFAULT_RATIO = 0.45;
const AUXILIARY_MAX_RATIO = 0.7;
const AUXILIARY_MIN_WIDTH = 300;
const AUXILIARY_COLLAPSE_THRESHOLD = 260;
// Persisted width bounds accepted by the Web host preference writer.
const SAVED_SIDEBAR_RANGE = [264, 420] as const;
const SAVED_AUXILIARY_RANGE = [300, 1200] as const;
const CENTER_MIN_WIDTH = 400;
const AUXILIARY_BREAKPOINT = 1_100;
const MAX_WORKBAR_POSITIONS = 32;

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

const pluginSections: readonly string[] = [
  "plugins",
  "skills",
  "subagents",
  "web-search",
  "browser",
  "configuration",
] satisfies PluginManagerTab[];

function isPluginSection(
  section: SettingsSection | PluginManagerTab,
): section is PluginManagerTab {
  return pluginSections.includes(section);
}

// While the Workbar is visible, top-level artifact opens become Dock tabs so
// the shared auxiliary column is not taken away from the open Workbar. Nested
// artifact references (with a parent handle) keep the artifact panel.
function WorkbarArtifactRouter({
  route,
  children,
}: {
  route?: (reference: string) => void;
  children: ReactNode;
}) {
  const artifacts = useContext(ArtifactContext);
  const value = useMemo(
    () =>
      artifacts && route
        ? {
            ...artifacts,
            open: (reference: string, parent?: string, opener?: HTMLElement) =>
              parent
                ? artifacts.open(reference, parent, opener)
                : route(reference),
          }
        : artifacts,
    [artifacts, route],
  );
  return (
    <ArtifactContext.Provider value={value}>
      {children}
    </ArtifactContext.Provider>
  );
}

export function App() {
  useBrowserConnector();
  const state = useStore(webStore);
  const { t } = useTranslation();
  const { actions } = state;
  const sidebarTrigger = useRef<HTMLButtonElement>(null);
  const workbarTrigger = useRef<HTMLButtonElement>(null);
  const auxiliaryTrigger = useRef<HTMLElement | null>(null);
  const auxiliaryOpen = useRef(false);
  const inspectionFallbackFocus = useRef<HTMLElement | null>(null);
  const providerSettingsTrigger = useRef<HTMLElement | null>(null);
  const workbarReturnFocus = useRef<HTMLElement | null>(null);
  const artifactProvider = useRef<ArtifactProviderHandle>(null);
  const browserOpener = useRef<
    ((url: string) => string | undefined) | undefined
  >(undefined);
  const browserReady = useCallback(
    (open: ((url: string) => string | undefined) | undefined) => {
      browserOpener.current = open;
    },
    [],
  );
  const readingCache = useMemo(createSessionReadingCache, []);
  const readingRestored = useRef(new Set<string>());
  const [, updateReadingRestore] = useState(0);
  const [restoredNavigation, setRestoredNavigation] = useState<
    | (WebHistoryAnchor & {
        revision: number;
        session: WebSessionProjection;
        restorePosition: ReadingPosition;
      })
    | null
  >(null);
  const questionWorkingCache = useMemo<QuestionWorkingCache>(
    () => new Map(),
    [],
  );
  const [artifactPanelOpen, setArtifactPanelOpen] = useState(false);
  // One page-lifetime counter for every external request identity (Workbar
  // opens, composer source additions); clearing a request never resets it.
  const nextRequestRevision = useMonotonicRevision();
  const workbarRequests = useWorkbarOpenRequests(nextRequestRevision);
  const workbarOpenRequest = workbarRequests.request;
  const clearWorkbarOpenRequest = workbarRequests.clear;
  const [addSourcesRequest, setAddSourcesRequest] = useState<{
    sessionId: string;
    path: string;
    revision: number;
    exploration?: string;
    feedback?: DiffLineReference | PlanTextReference;
  }>();
  const [resizingPane, setResizingPane] = useState(false);
  const [centerCollapsed, setCenterCollapsed] = useState(false);
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  // A draft exists only while resizing or saving. On failure the last
  // accepted snapshot remains authoritative, including its adaptive mode.
  const [widthEdits, setWidthEdits] = useState<{
    sidebar?: number;
    auxiliary?: number | "auto";
  }>({});
  const [widthSaving, setWidthSaving] = useState(false);
  // A refresh that started before a successful write can arrive afterwards.
  // Keep this window's last acknowledged drag separate from in-flight edits.
  const [savedWidths, setSavedWidths] = useState<typeof widthEdits>({});
  const preferences = state.snapshot?.preferences;
  const priorWidthEdits = useRef(widthEdits);
  const trackResize = (dragging: boolean) => {
    if (dragging) priorWidthEdits.current = widthEdits;
    setResizingPane(dragging);
  };
  // A cancelled drag preserves the prior mode, including an unsaved auto reset.
  const cancelResize = () => setWidthEdits(priorWidthEdits.current);
  const paneWidths = {
    sidebar:
      widthEdits.sidebar ??
      savedWidths.sidebar ??
      (preferences?.sidebarWidth === 260
        ? SIDEBAR_DEFAULT_WIDTH
        : (preferences?.sidebarWidth ?? SIDEBAR_DEFAULT_WIDTH)),
    auxiliary:
      widthEdits.auxiliary ??
      savedWidths.auxiliary ??
      ((preferences?.auxiliaryWidthAuto ?? preferences?.auxiliaryWidth === 520)
        ? undefined
        : preferences?.auxiliaryWidth),
  };
  useEffect(() => {
    if (
      resizingPane ||
      widthSaving ||
      (widthEdits.sidebar === undefined && widthEdits.auxiliary === undefined)
    )
      return;
    const timer = window.setTimeout(() => {
      setWidthSaving(true);
      const settle = () => {
        setWidthEdits((current) => ({
          sidebar:
            current.sidebar === widthEdits.sidebar
              ? undefined
              : current.sidebar,
          auxiliary:
            current.auxiliary === widthEdits.auxiliary
              ? undefined
              : current.auxiliary,
        }));
        setWidthSaving(false);
      };
      void actions
        .savePreferences({
          ...(widthEdits.sidebar === undefined
            ? {}
            : { sidebarWidth: widthEdits.sidebar }),
          ...(widthEdits.auxiliary === undefined
            ? {}
            : { auxiliaryWidth: widthEdits.auxiliary }),
        })
        .then(() => {
          setSavedWidths((previous) => ({
            sidebar: widthEdits.sidebar ?? previous.sidebar,
            auxiliary: widthEdits.auxiliary ?? previous.auxiliary,
          }));
          settle();
        }, settle);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [actions, resizingPane, widthSaving, widthEdits]);
  const resizePane = (side: "sidebar" | "auxiliary", value: number) => {
    const [min, max] =
      side === "sidebar" ? SAVED_SIDEBAR_RANGE : SAVED_AUXILIARY_RANGE;
    setWidthEdits((current) => ({
      ...current,
      [side]: Math.round(clamp(value, min, max)),
    }));
  };
  const [narrow, setNarrow] = useState(
    () => window.matchMedia?.("(max-width: 767px)").matches ?? false,
  );
  const mobileSidebarOpen = narrow && state.mobileSidebarOpen;
  useEffect(() => {
    const media = window.matchMedia?.("(max-width: 767px)");
    if (!media) return;
    const update = () => {
      setNarrow(media.matches);
      if (!media.matches) actions.closeMobileSidebar();
    };
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [actions]);
  useEffect(() => {
    const update = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  // Below 1024px the left column collapses to its rail until the operator
  // explicitly expands it for this viewport class; it never rewrites the
  // saved desktop collapse preference.
  const compactViewport =
    !narrow && viewportWidth < SIDEBAR_AUTO_COLLAPSE_BELOW;
  const [compactSidebarExpanded, setCompactSidebarExpanded] = useState(false);
  useEffect(() => {
    if (!compactViewport) setCompactSidebarExpanded(false);
  }, [compactViewport]);
  const sidebarCollapsed =
    !narrow &&
    (compactViewport ? !compactSidebarExpanded : state.sidebarCollapsed);
  const toggleSidebarShell = useCallback(
    (narrowToggle: boolean) => {
      if (narrowToggle || !compactViewport) {
        actions.toggleSidebar(narrowToggle);
        return;
      }
      setCompactSidebarExpanded(sidebarCollapsed);
    },
    [actions, compactViewport, sidebarCollapsed],
  );
  const [activeGlobalPanel, setActiveGlobalPanel] = useState<{
    panel: "plugins";
    tab?: PluginManagerTab;
    revision: number;
  } | null>(null);
  const sidebarActions = useMemo(
    () => ({
      ...actions,
      toggleSidebar: toggleSidebarShell,
      // Choosing a conversation or starting a new one leaves global panels.
      selectSession: (...args: Parameters<typeof actions.selectSession>) => {
        setActiveGlobalPanel(null);
        return actions.selectSession(...args);
      },
      createSession: (...args: Parameters<typeof actions.createSession>) => {
        setActiveGlobalPanel(null);
        return actions.createSession(...args);
      },
      chooseWorkspace: (
        ...args: Parameters<typeof actions.chooseWorkspace>
      ) => {
        setActiveGlobalPanel(null);
        return actions.chooseWorkspace(...args);
      },
      navigateToMessage: (
        ...args: Parameters<typeof actions.navigateToMessage>
      ) => {
        setActiveGlobalPanel(null);
        return actions.navigateToMessage(...args);
      },
    }),
    [actions, toggleSidebarShell],
  );
  const [view, setView] = useState<"chat" | "trajectory">("chat");
  const [inspection, setInspection] = useState<InspectionTarget | null>(null);
  const [providerSettings, setProviderSettings] = useState<{
    sessionId: string;
    sessionPath: string;
    cwd: string;
    entry: SettingsSection | "credentials";
  } | null>(null);
  const [workbarWorkspaces, setWorkbarWorkspaces] =
    useState<WorkbarWorkspace[]>(loadWorkbarPositions);
  useEffect(() => {
    const save = () => saveWorkbarPositions(workbarWorkspaces);
    save();
    window.addEventListener("pagehide", save);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") save();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", save);
      document.removeEventListener("visibilitychange", onVisibility);
      save();
    };
  }, [workbarWorkspaces]);
  const workbarSession = state.workspaceDraft
    ? undefined
    : state.snapshot?.selectedSession;
  const workbarTarget = workbarWorkspaces.find(
    (workspace) =>
      workspace.sessionId === workbarSession?.id &&
      workspace.sessionPath === workbarSession?.path,
  );
  const workbarOpen = workbarTarget?.open ?? false;
  const reviewTurn = workbarTarget?.reviewTurn;
  const updateWorkbar = useCallback(
    (update: (workspace: WorkbarWorkspace) => WorkbarWorkspace) => {
      const session = webStore.getState().snapshot?.selectedSession;
      if (!session) return;
      setWorkbarWorkspaces((workspaces) =>
        workspaces.map((workspace) =>
          workspace.sessionId === session.id &&
          workspace.sessionPath === session.path
            ? update(workspace)
            : workspace,
        ),
      );
    },
    [],
  );
  const setWorkbarOpen = useCallback(
    (open: boolean) => updateWorkbar((workspace) => ({ ...workspace, open })),
    [updateWorkbar],
  );
  const setReviewTurn = (turn: WorkbarWorkspace["reviewTurn"] | null) =>
    updateWorkbar((workspace) => ({
      ...workspace,
      reviewTurn: turn ?? undefined,
    }));
  const [workbarActiveTool, setWorkbarActiveTool] =
    useState<WorkbarTool | null>(null);
  const [subagentTarget, setSubagentTarget] = useState<{
    sessionId: string;
    sessionPath: string;
    id?: string;
    kind?: "workflows";
    navigation: number;
  } | null>(loadSubagentPanelPosition);
  const inspectSubagent = useCallback((id?: string, kind?: "workflows") => {
    const current = webStore.getState();
    const session = current.snapshot?.selectedSession;
    if (
      current.workspaceDraft ||
      current.sessionSwitching ||
      !session ||
      !session.id
    )
      return;
    if (!auxiliaryOpen.current)
      auxiliaryTrigger.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    auxiliaryOpen.current = true;
    setSubagentTarget((previous) => ({
      sessionId: session.id,
      sessionPath: session.path,
      id,
      kind,
      navigation: (previous?.navigation ?? 0) + 1,
    }));
  }, []);
  const subagentVisible =
    subagentTarget &&
    !state.workspaceDraft &&
    !state.sessionSwitching &&
    subagentTarget.sessionId === state.snapshot?.selectedSession?.id &&
    subagentTarget.sessionPath === state.snapshot?.selectedSession?.path;
  useEffect(() => {
    if (
      state.snapshot &&
      !state.sessionSwitching &&
      subagentTarget &&
      !subagentVisible
    )
      setSubagentTarget(null);
  }, [state.snapshot, state.sessionSwitching, subagentTarget, subagentVisible]);
  useEffect(() => saveSubagentPanelPosition(subagentTarget), [subagentTarget]);
  useEffect(() => {
    if (subagentVisible || !auxiliaryOpen.current) return;
    auxiliaryOpen.current = false;
    const trigger = auxiliaryTrigger.current;
    auxiliaryTrigger.current = null;
    queueMicrotask(() => {
      if (trigger?.isConnected && trigger.checkVisibility()) trigger.focus();
    });
  }, [subagentVisible]);
  const currentModel = state.snapshot?.models.find((model) => model.current);
  const modelKey = JSON.stringify([currentModel?.provider, currentModel?.id]);
  const inspect = () => {
    const snapshot = state.snapshot;
    const session = snapshot?.selectedSession;
    if (
      state.workspaceDraft ||
      !snapshot ||
      !session ||
      state.sessionSwitching ||
      !isControlledSession(snapshot, session)
    )
      return;
    workbarReturnFocus.current = null;
    setWorkbarOpen(false);
    setInspection({
      sessionId: session.id,
      sessionPath: session.path,
      cwd: session.cwd,
      model: currentModel?.label ?? "",
      modelKey,
    });
  };
  const inspectionVisible =
    inspection &&
    !state.workspaceDraft &&
    !state.sessionSwitching &&
    isControlledSession(state.snapshot, {
      id: inspection.sessionId,
      path: inspection.sessionPath,
    }) &&
    inspection.sessionPath === state.snapshot?.selectedSession?.path &&
    inspection.modelKey === modelKey;
  useEffect(() => {
    if (inspection && !inspectionVisible) setInspection(null);
  }, [inspection, inspectionVisible]);
  const closeInspection = useCallback(() => {
    setInspection(null);
    const fallback = inspectionFallbackFocus.current;
    inspectionFallbackFocus.current = null;
    if (!fallback) return;
    requestAnimationFrame(() => {
      if (fallback.isConnected && fallback.checkVisibility()) fallback.focus();
    });
  }, []);
  const providerSettingsVisible =
    providerSettings &&
    !state.workspaceDraft &&
    !state.sessionSwitching &&
    isControlledSession(state.snapshot, {
      id: providerSettings.sessionId,
      path: providerSettings.sessionPath,
    }) &&
    providerSettings.sessionPath === state.snapshot?.selectedSession?.path;
  useEffect(() => {
    if (providerSettings && !providerSettingsVisible) setProviderSettings(null);
  }, [providerSettings, providerSettingsVisible]);
  const openProviderSettings = async (
    entry: SettingsSection | "credentials" = "general",
  ) => {
    providerSettingsTrigger.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const target = await actions.prepareSession();
    if (!target) return;
    const current = webStore.getState();
    const snapshot = current.snapshot;
    const session = snapshot?.selectedSession;
    if (
      current.workspaceDraft ||
      !session ||
      current.sessionSwitching ||
      !isControlledSession(snapshot, session) ||
      session.id !== target.sessionId ||
      session.path !== target.sessionPath
    )
      return;
    actions.closeMobileSidebar();
    setInspection(null);
    // The settings dialog makes the shell inert. Keep the underlying readers
    // mounted so theme and font changes apply without losing the active tab.
    setProviderSettings({
      sessionId: session.id,
      sessionPath: session.path,
      cwd: session.cwd,
      entry,
    });
  };
  const closeProviderSettings = useCallback(() => {
    setProviderSettings(null);
    const trigger = providerSettingsTrigger.current;
    providerSettingsTrigger.current = null;
    requestAnimationFrame(() => {
      // Closing removes the inert shell. A newer focus choice wins.
      if (document.activeElement && document.activeElement !== document.body)
        return;
      const menu = sidebarTrigger.current;
      const origin =
        trigger?.isConnected &&
        trigger !== document.body &&
        trigger.checkVisibility() &&
        !trigger.matches(":disabled") &&
        !(menu && trigger.closest("#session-sidebar"))
          ? trigger
          : (menu ??
            document.querySelector<HTMLButtonElement>(
              "[data-provider-settings-trigger]",
            ));
      origin?.focus({ preventScroll: true });
    });
  }, []);
  const openRuntimeStatusFromSettings = () => {
    inspectionFallbackFocus.current =
      providerSettingsTrigger.current ??
      document.querySelector<HTMLElement>("[data-provider-settings-trigger]");
    setProviderSettings(null);
    inspect();
  };
  const openPluginsPanel = (tab?: PluginManagerTab) => {
    // Plugin browsing is read-only: open immediately without calling
    // prepareSession(), so empty workspaces do not create a session.
    const current = webStore.getState();
    if (current.sessionSwitching) return;
    actions.closeMobileSidebar();
    setInspection(null);
    setSubagentTarget(null);
    setActiveGlobalPanel((previous) => ({
      panel: "plugins",
      tab,
      revision: (previous?.revision ?? 0) + 1,
    }));
  };
  const closePluginsPanel = () => {
    setActiveGlobalPanel(null);
  };
  const configureOpenPiFromSettings = async (request: string) => {
    if (await actions.sendPrompt(`/openpi-setup ${request}`)) return true;
    const latest = webStore.getState();
    throw new Error(
      (typeof latest.notice === "string" ? latest.notice : null) ||
        t(
          latest.promptAdmissionRecovery
            ? "setupResolveAdmission"
            : latest.liveRunning || latest.activeTurn
              ? "settingsSetupBusyHint"
              : "setupRequestFailed",
        ),
    );
  };

  useEffect(() => {
    actions.start();
    return actions.stop;
  }, [actions]);

  const selected = state.workspaceDraft
    ? undefined
    : state.snapshot?.selectedSession;
  const readingScope = sessionReadingScope(selected);
  const readingSourceId = selected?.id;
  const readingSourcePath = selected?.path;
  const readingRestorePending = Boolean(
    selected &&
      !readingRestored.current.has(readingScope) &&
      readingCache.get(readingScope)?.position?.key &&
      readingCache.get(readingScope)?.position?.pinned === false,
  );
  useEffect(() => {
    // Read the current native projection at this identity boundary. Sliding
    // live snapshots must not continually abort an older-window restoration.
    const source = webStore.getState();
    const selected = source.workspaceDraft
      ? undefined
      : source.snapshot?.selectedSession;
    if (
      !selected ||
      selected.id !== readingSourceId ||
      selected.path !== readingSourcePath ||
      state.sessionSwitching ||
      readingRestored.current.has(readingScope)
    )
      return;
    const position = readingCache.get(readingScope)?.position;
    const settled = () => {
      readingRestored.current.add(readingScope);
      updateReadingRestore((revision) => revision + 1);
    };
    if (
      !position?.key ||
      position.pinned ||
      readingCache.get(readingScope)?.window ||
      (state.historyNavigation?.sessionId === selected.id &&
        state.historyNavigation.sessionPath === selected.path)
    ) {
      settled();
      return;
    }
    const anchor = {
      sessionId: selected.id,
      sessionPath: selected.path,
      entryId: position.entryId ?? position.key,
    };
    const controller = new AbortController();
    let retry: number | undefined;
    const interrupt = (event: Event) => {
      const target = event.target;
      if (
        !(target instanceof Element) ||
        !target.closest(".conversation, .turn-rail, .jump-to-latest")
      )
        return;
      if (
        event instanceof KeyboardEvent &&
        ![
          "ArrowUp",
          "ArrowDown",
          "PageUp",
          "PageDown",
          "Home",
          "End",
          " ",
        ].includes(event.key)
      )
        return;
      controller.abort();
      settled();
      setRestoredNavigation((current) =>
        current?.sessionId === anchor.sessionId &&
        current.sessionPath === anchor.sessionPath
          ? null
          : current,
      );
    };
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"])
      document.addEventListener(type, interrupt, true);
    const apply = (session: WebSessionProjection) => {
      const current = webStore.getState();
      if (
        controller.signal.aborted ||
        readingRestored.current.has(readingScope) ||
        current.historyNavigation ||
        current.sessionSwitching ||
        current.workspaceDraft ||
        current.selectedPath !== anchor.sessionPath ||
        current.snapshot?.selectedSession?.id !== anchor.sessionId ||
        current.snapshot.selectedSession.path !== anchor.sessionPath ||
        readingCache.get(readingScope)?.position !== position ||
        session.id !== anchor.sessionId ||
        session.path !== anchor.sessionPath ||
        session.history?.anchorEntryId !== anchor.entryId ||
        session.history.anchorOnBranch !== true ||
        !session.entries.some((entry) => entry.id === anchor.entryId)
      )
        return;
      setRestoredNavigation({
        ...anchor,
        session,
        restorePosition: position,
        revision: -1,
      });
      settled();
    };
    if (state.connection === "connected") {
      if (selected.entries.some((entry) => entry.id === anchor.entryId))
        apply({
          ...selected,
          history: {
            leafEntryId: selected.history?.leafEntryId ?? null,
            beforeEntryId: selected.history?.beforeEntryId ?? null,
            anchorEntryId: anchor.entryId,
            anchorOnBranch: true,
          },
        });
      else {
        const load = (attempt: number) => {
          void new WebClient()
            .sessionMessageWindow(anchor, controller.signal)
            .then(apply, () => {
              // Cancellation and temporary connectivity failures never consume
              // or erase the bookmark. StrictMode can safely start a fresh read.
              if (!controller.signal.aborted && attempt === 0)
                retry = window.setTimeout(() => load(1), 500);
            });
        };
        load(0);
      }
    }
    return () => {
      controller.abort();
      window.clearTimeout(retry);
      for (const type of ["wheel", "touchstart", "pointerdown", "keydown"])
        document.removeEventListener(type, interrupt, true);
    };
  }, [
    readingSourceId,
    readingSourcePath,
    state.connection,
    state.sessionSwitching,
    state.historyNavigation,
    readingScope,
    readingCache,
  ]);
  const controlled = isControlledSession(state.snapshot, selected);
  const planMode = controlled ? state.snapshot?.runtime?.plan : undefined;
  const savedSubagents = useMemo(
    () =>
      recordedSubagents(
        (selected?.entries ?? []).flatMap((entry) =>
          entry.message ? [entry.message] : [],
        ),
      ),
    [selected?.entries],
  );
  const selectedCapabilities = controlled
    ? (state.snapshot?.runtime.capabilities ?? selected?.capabilities)
    : selected?.capabilities;
  const liveSubagents = selectedCapabilities?.subagents;
  const overviewAgents = useMemo(
    () =>
      subagentOverview(
        liveSubagents?.items ?? [],
        savedSubagents,
        selectedCapabilities?.workflows?.items,
        state.connection === "connected",
      ),
    [
      liveSubagents?.items,
      savedSubagents,
      selectedCapabilities?.workflows?.items,
      state.connection,
    ],
  );
  const execution = state.snapshot?.selectedExecution;
  const selectedExecution =
    execution?.sessionId === selected?.id &&
    execution?.sessionPath === selected?.path
      ? execution
      : undefined;
  const selectedRunning =
    (controlled &&
      (state.liveRunning ||
        Boolean(state.activeTurn) ||
        state.snapshot?.runtime.status === "running")) ||
    selectedExecution?.status === "running";
  const gitReview = useGitReview(selected, state.snapshot?.cursor, {
    undoRevision: state.undoRevision,
    active: workbarOpen && workbarActiveTool === "review",
    running: selectedRunning,
    initialSource: workbarTarget?.reading.review?.scope.startsWith("workspace:")
      ? workbarTarget.reading.review.source
      : "unstaged",
    initialBaseRef: workbarTarget?.reading.review?.baseRef,
  });
  const workbarBound = Boolean(
    workbarTarget &&
      selected &&
      state.selectedPath === selected.path &&
      workbarTarget.sessionId === selected.id &&
      workbarTarget.sessionPath === selected.path,
  );
  // Inspecting a subagent temporarily covers this session’s open documents.
  const workbarVisible =
    !subagentVisible &&
    !activeGlobalPanel &&
    workbarOpen &&
    workbarBound &&
    !state.sessionSwitching;
  useEffect(() => {
    // Switching only detaches this view. It never cancels a tool or discards
    // its reading position; stale focus and external open requests must not
    // cross Session identities.
    void selected?.id;
    void selected?.path;
    workbarReturnFocus.current = null;
    clearWorkbarOpenRequest();
    setWorkbarFullscreen(false);
  }, [selected?.id, selected?.path, clearWorkbarOpenRequest]);
  useEffect(() => {
    if (!workbarTarget || state.sessionSwitching) return;
    setWorkbarWorkspaces((workspaces) => {
      if (workspaces.at(-1) === workbarTarget) return workspaces;
      return [
        ...workspaces.filter((workspace) => workspace !== workbarTarget),
        workbarTarget,
      ];
    });
  }, [workbarTarget, state.sessionSwitching]);
  const openWorkbar = (tool: WorkbarTool = "launcher") => {
    if (!selected || state.sessionSwitching) return;
    if (artifactPanelOpen) {
      artifactProvider.current?.close({ restoreFocus: false });
    }
    if (!workbarVisible)
      workbarReturnFocus.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    setInspection(null);
    setSubagentTarget(null);
    setWorkbarWorkspaces((workspaces) => {
      const current = workspaces.find(
        (workspace) =>
          workspace.sessionId === selected.id &&
          workspace.sessionPath === selected.path,
      );
      const next = {
        sessionId: selected.id,
        sessionPath: selected.path,
        tool,
        requestRevision: (current?.requestRevision ?? 0) + 1,
        open: true,
        reading: current?.reading ?? {},
        reviewTurn: tool === "review" ? undefined : current?.reviewTurn,
      };
      return [
        ...workspaces.filter((workspace) => workspace !== current),
        next,
      ].slice(-MAX_WORKBAR_POSITIONS);
    });
  };
  const [workbarFullscreen, setWorkbarFullscreen] = useState(false);
  // Transcript previews (plan cards, turn deliverables, per-turn reviews,
  // Markdown file links) open as independent Dock tabs; an already visible
  // Dock keeps its current tool and layout.
  const openInWorkbar = (request: WorkbarOpenInput) => {
    if (!selected || state.sessionSwitching) return;
    if (!workbarVisible) openWorkbar("files");
    workbarRequests.open(request, selected);
  };
  const authority = state.snapshot?.runtime.executionAuthority;
  const children = authority?.children;
  const activeChildren = children
    ? children.writers + children.readOnly + children.unknown + children.queued
    : state.snapshot?.runtime.capabilities.subagents?.childExecutionAdmission
        ?.held;
  const executionControl =
    controlled &&
    selected &&
    !state.workspaceDraft &&
    !state.sessionSwitching &&
    (selectedRunning ||
      Boolean(activeChildren) ||
      state.authorityUnavailable ||
      authority?.paused ||
      authority?.quiescence === "draining" ||
      authority?.quiescence === "unknown") ? (
      <ExecutionAuthorityControl
        key={authority?.authorityId}
        session={selected}
        authority={authority}
        turn={
          authority?.paused
            ? state.authorityTurn
            : (state.activeTurn ?? state.snapshot?.runtime.activeTurn)
        }
        pending={Boolean(state.authorityPending)}
        connected={state.connection === "connected"}
        onRefresh={() => void actions.refreshSnapshot()}
        onChange={actions.changeWrites}
        onReview={(promptEntryId) => {
          if (providerSettingsVisible) closeProviderSettings();
          if (promptEntryId) openInWorkbar({ kind: "review", promptEntryId });
          else openWorkbar("review");
        }}
      />
    ) : null;
  const openInWorkbarRef = useRef(openInWorkbar);
  openInWorkbarRef.current = openInWorkbar;
  // Stable identities keep memoized transcript Markdown from re-rendering on
  // every App render while always targeting the current Session.
  const openLinkInWorkbar = useCallback<MarkdownOpenInWorkbar>(
    (reference, parent) => {
      if (parent) artifactProvider.current?.open(reference, parent);
      else openInWorkbarRef.current({ kind: "artifact", path: reference });
    },
    [],
  );
  const routeArtifactToWorkbar = useCallback(
    (reference: string) =>
      openInWorkbarRef.current({ kind: "artifact", path: reference }),
    [],
  );
  const referencePlanInComposer = (feedback: PlanTextReference) => {
    const current = webStore.getState();
    const session = current.snapshot?.selectedSession;
    if (
      current.workspaceDraft ||
      current.sessionSwitching ||
      current.selectedPath !== feedback.sessionPath ||
      session?.id !== feedback.sessionId ||
      session.path !== feedback.sessionPath ||
      !isControlledSession(current.snapshot, session)
    )
      return;
    setView("chat");
    setAddSourcesRequest({
      sessionId: feedback.sessionId,
      path: feedback.sessionPath,
      revision: nextRequestRevision(),
      feedback,
    });
  };
  const focusComposer = () =>
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLElement>(
          ".composer [data-composer-input], .composer textarea",
        )
        ?.focus({ preventScroll: true }),
    );
  const toggleWorkbarFullscreen = () => {
    if (workbarFullscreen || centerCollapsed) {
      setWorkbarFullscreen(false);
      setCenterCollapsed(false);
      focusComposer();
      return;
    }
    setWorkbarFullscreen(true);
  };
  const closeWorkbar = () => {
    setCenterCollapsed(false);
    setWorkbarFullscreen(false);
    setWorkbarOpen(false);
    const trigger = workbarReturnFocus.current;
    workbarReturnFocus.current = null;
    if (!trigger) return;
    requestAnimationFrame(() => {
      // The header switches between a menu trigger and a restore button.
      const target = trigger.isConnected ? trigger : workbarTrigger.current;
      if (target?.isConnected && target.checkVisibility()) target.focus();
    });
  };
  const browserScope =
    !state.sessionSwitching &&
    !state.workspaceDraft &&
    isControlledSession(state.snapshot, selected)
      ? selected
      : undefined;
  useBrowserControl(
    browserScope?.id,
    browserScope?.path,
    async (url, signal) => {
      openWorkbar("browser");
      const deadline = Date.now() + 5000;
      while (!browserOpener.current && !signal.aborted && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 40));
      return signal.aborted ? undefined : browserOpener.current?.(url);
    },
  );
  const settingsLink = useRef<SettingsSection | PluginManagerTab | undefined>(
    (() => {
      const raw = new URLSearchParams(location.search).get("settings");
      // Configuration lives with the other capability pages in the main area.
      return raw === "configuration" ? raw : settingsSectionFromUrl(raw);
    })(),
  );
  const openSettingsFromLink = useEffectEvent(
    (section: SettingsSection | PluginManagerTab) => {
      if (isPluginSection(section))
        openPluginsPanel(section === "plugins" ? undefined : section);
      else void openProviderSettings(section);
    },
  );
  useEffect(() => {
    if (!settingsLink.current || !state.snapshot || state.sessionSwitching)
      return;
    const section = settingsLink.current;
    settingsLink.current = undefined;
    openSettingsFromLink(section);
  }, [state.snapshot, state.sessionSwitching]);
  const auxiliaryVisible = Boolean(
    subagentVisible || workbarVisible || artifactPanelOpen,
  );
  useEffect(() => {
    if (!auxiliaryVisible || viewportWidth <= AUXILIARY_BREAKPOINT)
      setCenterCollapsed(false);
  }, [auxiliaryVisible, viewportWidth]);
  const auxiliaryUpperBound = Math.round(viewportWidth * AUXILIARY_MAX_RATIO);
  const auxiliaryPreferred =
    typeof paneWidths.auxiliary === "number"
      ? paneWidths.auxiliary
      : Math.round(viewportWidth * AUXILIARY_DEFAULT_RATIO);
  // DSH computeColumns(): available = viewport - sidebarWidth - 400; when
  // available < 300, collapse the ordinary rightbar track (0) before
  // compressing a user's saved sidebar width.
  const sidebarMax = Math.max(
    SIDEBAR_MIN_WIDTH,
    Math.min(SIDEBAR_MAX_WIDTH, viewportWidth - CENTER_MIN_WIDTH),
  );
  const sidebarWidth = clamp(paneWidths.sidebar, SIDEBAR_MIN_WIDTH, sidebarMax);
  const leftTrackWidth = sidebarCollapsed ? SIDEBAR_RAIL_WIDTH : sidebarWidth;
  const availableRightbar = viewportWidth - leftTrackWidth - CENTER_MIN_WIDTH;
  const auxiliaryCollapsedBySpace =
    auxiliaryVisible &&
    !centerCollapsed &&
    // Manual fullscreen owns the viewport; hiding its track would leave both
    // the hidden center and the Workbar out of view (blank screen).
    !(workbarVisible && workbarFullscreen) &&
    !narrow &&
    // At <= 1100px the subagent and artifact panels replace the center column
    // instead of sharing tracks, so only the Workbar collapses there.
    (workbarVisible || viewportWidth > AUXILIARY_BREAKPOINT) &&
    availableRightbar < AUXILIARY_MIN_WIDTH;
  const auxiliaryMax = auxiliaryCollapsedBySpace
    ? 0
    : Math.max(
        AUXILIARY_MIN_WIDTH,
        Math.min(auxiliaryUpperBound, availableRightbar),
      );
  const auxiliaryWidth = auxiliaryCollapsedBySpace
    ? 0
    : clamp(auxiliaryPreferred, AUXILIARY_MIN_WIDTH, auxiliaryMax);
  const shellStyle = {
    "--sidebar-width": `${sidebarWidth}px`,
    "--auxiliary-width": `${auxiliaryWidth}px`,
  } as CSSProperties;
  const closeAuxiliaryPanel = () => {
    if (artifactPanelOpen) artifactProvider.current?.close();
    else if (workbarVisible) closeWorkbar();
    else if (subagentVisible) setSubagentTarget(null);
  };
  const loading = !state.snapshot;
  const workspacePath = state.sessionSwitching
    ? state.snapshot?.sessions.find(
        (session) => session.path === state.selectedPath,
      )?.cwd
    : state.workspaceDraft
      ? state.selectedWorkspace
      : (selected?.cwd ?? state.selectedWorkspace);
  const workspace = state.snapshot?.workspaces.find(
    (item) => item.path === workspacePath,
  );
  const currentSession = state.snapshot?.sessions.find(
    (session) => session.path === selected?.path && session.id === selected?.id,
  );
  const switchingTo = state.sessionSwitching
    ? state.snapshot?.sessions.find(
        (session) => session.path === state.selectedPath,
      )
    : undefined;
  const taskTitle =
    state.sessionSwitching && !state.workspaceDraft
      ? switchingTo
        ? sessionTitle(switchingTo, t("untitledSession"))
        : t("switchingSession")
      : selected
        ? sessionTitle(currentSession ?? {}, t("untitledSession"))
        : state.selectedWorkspace
          ? t("newSession")
          : "OpenPI";
  const hasMessages =
    Boolean(selected?.rerun) ||
    selected?.entries.some(
      (entry) =>
        (entry.type === "message" && entry.message) ||
        entry.type === "compaction",
    ) ||
    Boolean(selected?.history?.beforeEntryId) ||
    state.liveMessages.length > 0;
  const landing =
    !loading &&
    (!state.sessionSwitching || state.workspaceDraft) &&
    (!selected ||
      (!hasMessages &&
        !(
          state.snapshot?.selectedExecution?.sessionId === selected.id &&
          state.snapshot.selectedExecution?.sessionPath === selected.path &&
          state.snapshot.selectedExecution.compaction
        )));
  // Plugin browsing never creates or activates a Session. Only the controlled
  // Session (or the runtime's current Session inside a chosen workspace) can
  // read the Session catalog; otherwise the read-only global catalog
  // (`sessionId: ""`) is shown.
  const pluginSession =
    (!state.workspaceDraft && controlled ? selected : undefined) ??
    (state.snapshot?.currentSessionId && state.selectedWorkspace
      ? {
          id: state.snapshot.currentSessionId,
          path: state.snapshot.currentSessionPath,
          cwd:
            state.selectedWorkspace ?? state.snapshot.workspaces[0]?.path ?? "",
        }
      : state.snapshot
        ? {
            id: "",
            path: undefined,
            cwd:
              state.selectedWorkspace ??
              state.snapshot.workspaces[0]?.path ??
              "",
          }
        : undefined);
  const pluginsVisible = Boolean(
    activeGlobalPanel && pluginSession && !state.sessionSwitching,
  );
  const composerOverlay =
    !pluginsVisible && view === "trajectory" && Boolean(selected) && !landing;
  const conversationShell = useRef<HTMLElement>(null);
  useEffect(() => {
    // DSH views.module.css: trajectory content reserves the measured floating
    // composer height (+16px in CSS); 152px is the fallback before layout.
    const shell = conversationShell.current;
    if (!composerOverlay || !shell) return;
    const dock = shell.querySelector<HTMLElement>(":scope > .composer-dock");
    if (!dock) return;
    const update = () =>
      shell.style.setProperty(
        "--dsh-composer-overlay-height",
        `${Math.ceil(dock.getBoundingClientRect().height)}px`,
      );
    update();
    const observer = new ResizeObserver(update);
    observer.observe(dock);
    return () => {
      observer.disconnect();
      shell.style.removeProperty("--dsh-composer-overlay-height");
    };
  }, [composerOverlay]);
  const resend = useCallback(
    async (content: string, retryEntryId?: string) =>
      Boolean(
        await (retryEntryId
          ? actions.sendPrompt("", [], undefined, {
              streamingBehavior: "followUp",
              retryEntryId,
            })
          : actions.sendPrompt(content)),
      ),
    [actions],
  );

  const sidebarToggle = narrow && (
    <Tooltip content={t("openSidebar")} placement="below">
      <button
        className="task-header-menu sidebar-shell-toggle"
        ref={sidebarTrigger}
        type="button"
        aria-label={t("openSidebar")}
        aria-controls="session-sidebar"
        aria-expanded={mobileSidebarOpen}
        onClick={() => toggleSidebarShell(true)}
      >
        <PanelLeft aria-hidden="true" />
      </button>
    </Tooltip>
  );
  const filePreviewDisabled = Boolean(
    state.workspaceDraft ||
      state.sessionSwitching ||
      subagentVisible ||
      providerSettingsVisible,
  );

  return (
    <>
      <div
        inert={providerSettingsVisible ? true : undefined}
        aria-hidden={providerSettingsVisible ? true : undefined}
        className={`app-shell ${sidebarCollapsed ? "sidebar-collapsed" : ""} ${mobileSidebarOpen ? "sidebar-open" : ""} ${subagentVisible ? "with-subagent-panel" : ""} ${workbarVisible ? "with-workbar-panel" : ""} ${artifactPanelOpen ? "with-artifact-panel" : ""} ${auxiliaryCollapsedBySpace ? "auxiliary-track-collapsed" : ""} ${centerCollapsed ? "center-collapsed" : ""} ${workbarVisible && workbarFullscreen ? "workbar-fullscreen" : ""} ${resizingPane ? "is-resizing" : ""} ${loading ? "shell-loading" : ""}`}
        style={shellStyle}
      >
        <ArtifactProvider
          ref={artifactProvider}
          sessionId={selected?.id}
          sessionPath={selected?.path}
          disabled={filePreviewDisabled}
          onOpen={() => {
            setArtifactPanelOpen(true);
            setSubagentTarget(null);
            setWorkbarOpen(false);
            setInspection(null);
          }}
          onClose={() => {
            setArtifactPanelOpen(false);
          }}
        >
          <WorkbarLinkContext.Provider value={openLinkInWorkbar}>
            <WorkbarArtifactRouter
              route={workbarVisible ? routeArtifactToWorkbar : undefined}
            >
              <SessionSidebar
                archiveRevision={state.archiveRevision}
                sessionViewVisible={
                  view === "chat" &&
                  !pluginsVisible &&
                  !centerCollapsed &&
                  !workbarFullscreen &&
                  !providerSettingsVisible &&
                  !state.sessionSwitching &&
                  !state.workspaceDraft
                }
                connected={state.connection === "connected"}
                snapshot={state.snapshot}
                selectedPath={state.workspaceDraft ? null : state.selectedPath}
                selectedWorkspace={state.selectedWorkspace}
                collapsed={state.collapsed}
                query={state.query}
                searchOpen={state.searchOpen}
                mobileOpen={mobileSidebarOpen}
                inert={narrow && !mobileSidebarOpen}
                settingsDisabled={Boolean(
                  state.sessionSwitching ||
                    state.modelSelectionPending ||
                    !state.snapshot,
                )}
                returnFocusRef={sidebarTrigger}
                sidebarCollapsed={sidebarCollapsed}
                activeGlobalPanel={activeGlobalPanel?.panel ?? null}
                onOpenPlugins={() => openPluginsPanel()}
                onOpenSettings={() => void openProviderSettings("general")}
                onOpenSettingsSection={(section) =>
                  isPluginSection(section)
                    ? openPluginsPanel(
                        section === "plugins" ? undefined : section,
                      )
                    : void openProviderSettings(section)
                }
                actions={sidebarActions}
              />
              <main
                ref={conversationShell}
                inert={mobileSidebarOpen}
                className={`conversation-shell ${selected ? "has-view" : ""} ${pluginsVisible ? "global-panel-open" : ""} ${!pluginsVisible && landing && (!selected || view === "chat") ? "landing dsh-hero-stage" : ""} ${composerOverlay ? "composer-overlay" : ""}`}
              >
                {pluginsVisible && activeGlobalPanel && pluginSession ? (
                  <>
                    {narrow && (
                      <header className="task-header">{sidebarToggle}</header>
                    )}
                    <PluginManagerPage
                      key={`plugins:${pluginSession.id}:${pluginSession.path ?? ""}:${activeGlobalPanel.revision}`}
                      sessionId={pluginSession.id}
                      sessionPath={pluginSession.path}
                      cwd={pluginSession.cwd}
                      initialTab={activeGlobalPanel.tab}
                      settingsOpen={Boolean(providerSettingsVisible)}
                      models={state.snapshot?.models ?? []}
                      currentModel={currentModel}
                      thinkingLevel={
                        state.thinkingPendingLevel ??
                        state.snapshot?.thinking?.level
                      }
                      theme={state.snapshot?.preferences.theme ?? "system"}
                      preferences={state.snapshot?.preferences}
                      workspaces={state.snapshot?.workspaces ?? []}
                      capabilities={state.snapshot?.runtime.capabilities}
                      setupBusy={
                        state.liveRunning ||
                        state.promptAdmissionPending ||
                        Boolean(state.activeTurn) ||
                        state.modelSelectionPending ||
                        state.thinkingPendingLevel !== null ||
                        state.sessionSwitching
                      }
                      setupBlockedReason={
                        state.promptAdmissionRecovery
                          ? t("setupResolveAdmission")
                          : undefined
                      }
                      plan={state.snapshot?.runtime.plan}
                      planSelectionPending={state.planSelectionPending}
                      onExitPlan={() => actions.selectPlanMode(false)}
                      setupOutcome={state.snapshot?.runtime.setup}
                      modelSelectionPending={state.modelSelectionPending}
                      onSelectModel={(value) => actions.selectModel(value)}
                      onConfigureOpenPi={configureOpenPiFromSettings}
                      onPreferencesChanged={() => actions.refreshSnapshot()}
                      onOpenRuntimeStatus={() => {
                        closePluginsPanel();
                        inspect();
                      }}
                      onClose={closePluginsPanel}
                    />
                  </>
                ) : (
                  <>
                    <header className="task-header">
                      {sidebarToggle}
                      <div className="task-identity">
                        {/* Root Sessions show only their title; Pi projects no
                    parent/branch lineage here, so no slash breadcrumb. */}
                        <h1 title={taskTitle}>{taskTitle}</h1>
                        {selected && !state.sessionSwitching && planMode && (
                          <span
                            className="task-mode"
                            title={t(`planMode_${planMode}`)}
                          >
                            {planMode === "inactive" ? (
                              <Bot aria-hidden="true" />
                            ) : (
                              <ListChecks aria-hidden="true" />
                            )}
                            {planMode === "inactive"
                              ? t("standardMode")
                              : t(`planMode_${planMode}`)}
                          </span>
                        )}
                      </div>
                      {selected && !state.sessionSwitching && (
                        <SessionOverview
                          allowDock={view === "chat"}
                          key={`overview:${selected.id}:${selected.path}`}
                          sessionId={selected.id}
                          workspace={
                            workspace?.name || workspaceName(selected.cwd)
                          }
                          agents={overviewAgents}
                          omitted={
                            (liveSubagents?.omitted ?? 0) +
                            (
                              selectedCapabilities?.workflows?.items ?? []
                            ).reduce(
                              (sum, item) =>
                                sum + (item.children?.omitted ?? 0),
                              0,
                            )
                          }
                          omittedWorkflows={
                            selectedCapabilities?.workflows?.omitted ?? 0
                          }
                          review={gitReview.result}
                          reviewLoading={gitReview.loading}
                          reviewError={gitReview.error}
                          sessionPath={selected.path}
                          revision={selected.history?.leafEntryId ?? undefined}
                          onAddSources={
                            controlled
                              ? () =>
                                  setAddSourcesRequest({
                                    sessionId: selected.id,
                                    path: selected.path,
                                    revision: nextRequestRevision(),
                                  })
                              : undefined
                          }
                          modelLabel={
                            currentModel
                              ? currentModel.name || currentModel.id
                              : undefined
                          }
                          thinkingLabel={
                            state.thinkingPendingLevel ??
                            (state.snapshot?.thinking?.supported === false
                              ? t("thinkingUnsupported")
                              : state.snapshot?.thinking?.level)
                          }
                          onInspectRuntime={controlled ? inspect : undefined}
                          onSubagents={() => inspectSubagent()}
                          onReview={() => openWorkbar("review")}
                          onSources={() => openWorkbar("sources")}
                          onOpenInWorkbar={openInWorkbar}
                        />
                      )}
                      {selected && !state.sessionSwitching && (
                        <ConversationActions
                          key={JSON.stringify([selected.id, selected.path])}
                          session={selected}
                          connected={state.connection === "connected"}
                          onNotice={(message, error) =>
                            webStore.setState({
                              notice: error
                                ? message
                                : { kind: "success", message },
                            })
                          }
                        />
                      )}
                      {!workbarVisible && (
                        <Tooltip
                          content={t(
                            selected ? "openTools" : "openToolsUnavailable",
                          )}
                          placement="below"
                        >
                          <button
                            type="button"
                            ref={workbarTrigger}
                            className="task-tools-trigger workbar-launch-trigger"
                            aria-label={t("openTools")}
                            disabled={!selected || state.sessionSwitching}
                            onClick={(event) => {
                              if (workbarBound) {
                                if (artifactPanelOpen)
                                  artifactProvider.current?.close({
                                    restoreFocus: false,
                                  });
                                setSubagentTarget(null);
                                setWorkbarOpen(true);
                              } else openWorkbar();
                              workbarReturnFocus.current = event.currentTarget;
                            }}
                          >
                            <PanelRight aria-hidden="true" />
                          </button>
                        </Tooltip>
                      )}
                    </header>
                    {selected && !state.sessionSwitching && (
                      <div className="conversation-view-row">
                        <div
                          className="conversation-view-switch"
                          data-view={view}
                          role="tablist"
                          aria-label={t("conversationView")}
                        >
                          <button
                            type="button"
                            role="tab"
                            id="conversation-tab-chat"
                            aria-selected={view === "chat"}
                            tabIndex={view === "chat" ? 0 : -1}
                            onClick={() => setView("chat")}
                            onKeyDown={(event) => {
                              if (
                                event.key === "ArrowRight" ||
                                event.key === "End"
                              ) {
                                event.preventDefault();
                                setView("trajectory");
                                document
                                  .getElementById("conversation-tab-trajectory")
                                  ?.focus();
                              }
                            }}
                          >
                            {t("chatView")}
                          </button>
                          <button
                            type="button"
                            role="tab"
                            id="conversation-tab-trajectory"
                            aria-selected={view === "trajectory"}
                            tabIndex={view === "trajectory" ? 0 : -1}
                            onClick={() => setView("trajectory")}
                            onKeyDown={(event) => {
                              if (
                                event.key === "ArrowLeft" ||
                                event.key === "Home"
                              ) {
                                event.preventDefault();
                                setView("chat");
                                document
                                  .getElementById("conversation-tab-chat")
                                  ?.focus();
                              }
                            }}
                          >
                            {t("trajectory")}
                          </button>
                        </div>
                        <DropdownMenu
                          button={{
                            label: t("sessionMoreViews"),
                            tooltip: t("sessionMoreViews"),
                            icon: <MoreHorizontal aria-hidden="true" />,
                            isIconOnly: true,
                            variant: "ghost",
                            className: "conversation-more-views",
                          }}
                          items={[
                            {
                              id: "plugins",
                              label: t("sessionBrowsePlugins"),
                              icon: <Puzzle />,
                              onClick: () => openPluginsPanel(),
                            },
                            {
                              id: "skills",
                              label: t("sessionManageSkills"),
                              icon: <Sparkles />,
                              onClick: () => openPluginsPanel("skills"),
                            },
                          ]}
                          className="sidebar-action-menu"
                          menuWidth={288}
                          placement="below"
                          alignment="start"
                          hasChevron={false}
                        />
                      </div>
                    )}
                    {loading ? (
                      <section
                        className="shell-state"
                        role="status"
                        aria-live="polite"
                      >
                        <OpenPiLogo compact />
                        <p>
                          {t(
                            state.connection === "unavailable"
                              ? "unavailable"
                              : "connecting",
                          )}
                        </p>
                        {state.connection === "unavailable" && (
                          <button
                            type="button"
                            onClick={() =>
                              void actions.refreshSnapshot({
                                resetCursor: true,
                              })
                            }
                          >
                            <RefreshCw aria-hidden="true" />{" "}
                            {t("retryAdmissionCheck")}
                          </button>
                        )}
                      </section>
                    ) : state.sessionSwitching && !landing ? (
                      <div className="conversation switching" role="status">
                        <div className="conversation-running">
                          <span className="conversation-running-dot" />
                          <span>{t("switchingSession")}</span>
                        </div>
                      </div>
                    ) : view === "trajectory" && selected && state.snapshot ? (
                      <Trajectory
                        key={selected.path}
                        snapshot={state.snapshot}
                        running={selectedRunning}
                      />
                    ) : landing ? (
                      <section
                        className="conversation landing-conversation"
                        aria-label="Conversation"
                      >
                        <div className="landing-welcome dsh-hero-header">
                          <h1 className="sr-only">{taskTitle}</h1>
                          <p className="dsh-hero-title" aria-hidden="true">
                            <span className="dsh-hero-mark">
                              <OpenPiLogo compact />
                            </span>
                            <span className="dsh-hero-name">OpenPI</span>
                            <span className="dsh-hero-badge">Pi</span>
                          </p>
                          {state.sessionSwitching && (
                            <span className="sr-only" role="status">
                              {t("switchingSession")}
                            </span>
                          )}
                        </div>
                      </section>
                    ) : state.snapshot ? (
                      <Transcript
                        resultExposureEnabled={
                          !centerCollapsed &&
                          !providerSettingsVisible &&
                          !state.sessionSwitching &&
                          !state.workspaceDraft &&
                          view === "chat"
                        }
                        key={`transcript:${JSON.stringify([selected?.id, selected?.path])}`}
                        readingCache={readingCache}
                        readingRestorePending={readingRestorePending}
                        snapshot={state.snapshot}
                        liveMessages={state.liveMessages}
                        liveRunning={state.liveRunning}
                        liveActiveTurn={state.activeTurn}
                        livePhase={state.livePhase}
                        activityObserved={state.connection === "connected"}
                        liveRetry={state.liveRetry}
                        thinkingStarts={state.thinkingStarts}
                        thinkingDurations={state.thinkingDurations}
                        scrollToBottom={state.scrollToBottom}
                        onResend={resend}
                        onEdit={actions.editMessage}
                        onRegenerate={actions.regenerateMessage}
                        onOpenOriginal={actions.navigateToMessage}
                        onFork={actions.forkMessage}
                        forkPending={state.sessionForkPending}
                        forkAvailable={
                          controlled &&
                          !selectedRunning &&
                          state.snapshot.runtime.status === "idle" &&
                          !state.promptAdmissionPending &&
                          !state.promptAdmissionRecovery &&
                          !state.activeTurn &&
                          !state.modelSelectionPending &&
                          !state.sessionSwitching &&
                          !selected?.path.startsWith("current:") &&
                          !(
                            selectedExecution?.pendingFollowUps ||
                            selectedExecution?.pendingSteering ||
                            selectedExecution?.compaction?.state === "running"
                          )
                        }
                        onInspectSubagent={inspectSubagent}
                        onOpenPlanPreview={(plan) =>
                          openInWorkbar({
                            kind: "plan",
                            id: plan.id,
                            title: plan.title,
                            markdown: plan.markdown,
                            entryId: plan.entryId,
                            toolCallId: plan.toolCallId,
                            truncated: plan.truncated,
                            ready: plan.ready,
                            rawEvidence: plan.rawEvidence,
                          })
                        }
                        onOpenArtifactTab={(path, opener) =>
                          openInWorkbar({ kind: "file", path, opener })
                        }
                        onReviewTurn={(promptEntryId, filePath) => {
                          // Each turn owns an independent review:<promptEntryId>
                          // Dock tab instead of overwriting one shared slot.
                          openInWorkbar({
                            kind: "review",
                            promptEntryId,
                            filePath,
                          });
                        }}
                        onHistoryAnchorChange={actions.setHistoryAnchor}
                        historyNavigation={
                          state.historyNavigation ??
                          (restoredNavigation?.sessionId === selected?.id &&
                          restoredNavigation?.sessionPath === selected?.path
                            ? restoredNavigation
                            : null)
                        }
                        onNavigateToMessage={actions.navigateToMessage}
                        onRefreshHistory={actions.refreshSnapshot}
                        onPromptProjection={actions.rememberPromptProjection}
                        onReferencePlan={referencePlanInComposer}
                      />
                    ) : null}
                    {!providerSettingsVisible &&
                      selected &&
                      state.snapshot &&
                      !state.sessionSwitching &&
                      isControlledSession(state.snapshot, selected) && (
                        <QuestionPanel
                          key={JSON.stringify([selected.id, selected.path])}
                          sessionId={selected.id}
                          sessionPath={selected.path}
                          workingCache={questionWorkingCache}
                          revision={state.snapshot.cursor}
                          connected={state.connection === "connected"}
                        />
                      )}
                    {!providerSettingsVisible &&
                      selected &&
                      controlled &&
                      !state.sessionSwitching &&
                      (executionControl ||
                        state.activeTurn ||
                        state.liveRunning) && (
                        // Shown only while a pending question owns the composer slot,
                        // so Stop stays reachable when the composer card is hidden.
                        <div className="question-composer-stop">
                          {executionControl}
                          {(state.activeTurn || state.liveRunning) && (
                            <button
                              type="button"
                              disabled={state.turnCancellationPending}
                              onClick={() => void actions.cancelActiveTurn()}
                            >
                              {t("stopTurn")}
                            </button>
                          )}
                        </div>
                      )}
                    {state.snapshot && (
                      <div
                        className="workbar-chat-context"
                        hidden={!workbarVisible}
                      >
                        <span className="workbar-chat-title" title={taskTitle}>
                          {taskTitle}
                        </span>
                        <span className="workbar-chat-status" role="status">
                          {t(
                            selectedRunning
                              ? "turnState_running"
                              : state.connection,
                          )}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            closeWorkbar();
                            focusComposer();
                          }}
                        >
                          {t("workbarContinueInChat")}
                        </button>
                      </div>
                    )}
                    {state.snapshot && (
                      <Composer
                        executionControl={executionControl}
                        addSourcesRequest={addSourcesRequest}
                        planSelectionPending={state.planSelectionPending}
                        workspaceDraft={state.workspaceDraft}
                        draftModel={state.draftModel}
                        createdSession={state.createdSession}
                        modelSelectionPending={state.modelSelectionPending}
                        modelSearch={state.modelSearch}
                        thinkingPendingLevel={state.thinkingPendingLevel}
                        onInspect={inspect}
                        onWorkspaceFiles={() => openWorkbar("files")}
                        onPreviewFile={
                          filePreviewDisabled
                            ? undefined
                            : routeArtifactToWorkbar
                        }
                        onOpenProviders={() =>
                          void openProviderSettings("credentials")
                        }
                        onCommandAction={(action) => {
                          const current = webStore.getState();
                          if (
                            current.sessionSwitching ||
                            current.workspaceDraft ||
                            !selected ||
                            current.snapshot?.selectedSession?.path !==
                              selected.path ||
                            current.snapshot.selectedSession.id !== selected.id
                          )
                            return false;
                          if (
                            action === "terminal" ||
                            action === "review" ||
                            action === "side-conversation"
                          )
                            openWorkbar(action);
                          else if (action === "subagents") inspectSubagent();
                          else inspect();
                          return true;
                        }}
                        onInspectSubagent={inspectSubagent}
                        activeTurn={state.activeTurn}
                        activityObserved={state.connection === "connected"}
                        turnCancellationPending={state.turnCancellationPending}
                        turnTerminalStatus={state.turnTerminalStatus}
                        pendingFollowUpsReceipt={state.pendingFollowUpsReceipt}
                        promptQueueEvidence={state.promptQueueEvidence}
                        pendingSteeringReceipt={state.pendingSteeringReceipt}
                        commandDiscovery={state.commandDiscovery}
                        snapshot={state.snapshot}
                        selectedPath={state.selectedPath}
                        selectedWorkspace={
                          selected?.cwd ?? state.selectedWorkspace
                        }
                        sessionSwitching={
                          state.sessionSwitching || state.sessionForkPending
                        }
                        promptAdmissionPending={state.promptAdmissionPending}
                        promptAdmissionRecovery={state.promptAdmissionRecovery}
                        promptAdmissionResolution={
                          state.promptAdmissionResolution
                        }
                        restoredPromptDraft={state.restoredPromptDraft}
                        liveRunning={state.liveRunning}
                        landing={landing}
                        footerDock={
                          selected &&
                          !state.sessionSwitching &&
                          (!landing || !!state.snapshot?.usage?.total) ? (
                            <SessionUsageBar
                              variant="dock"
                              key={
                                selected
                                  ? `usage:${selected.id}:${selected.path}`
                                  : "usage:no-session"
                              }
                              usage={
                                selected && !state.sessionSwitching
                                  ? state.snapshot?.usage
                                  : undefined
                              }
                              workspace={
                                workspace?.name ||
                                (selected && workspaceName(selected.cwd))
                              }
                              sessionId={selected?.id}
                              model={controlled ? currentModel : undefined}
                            />
                          ) : undefined
                        }
                        actions={actions}
                      />
                    )}
                  </>
                )}
                {state.sessionForkPending && (
                  <div className="session-fork-progress" role="status">
                    <span
                      className="session-fork-progress-spinner"
                      aria-hidden="true"
                    />
                    {t(
                      state.sessionForkCancellation === "too-late"
                        ? "sidebarForkFinishing"
                        : state.sessionForkCancellation
                          ? "sidebarForkCancelling"
                          : state.sessionForkEnvironment === "worktree"
                            ? "sidebarForkWorktreePending"
                            : "forkSessionPending",
                    )}
                    {state.sessionForkEnvironment && (
                      <button
                        type="button"
                        disabled={state.sessionForkCancellation !== null}
                        onClick={() => void actions.cancelSessionFork()}
                      >
                        {t("cancel")}
                      </button>
                    )}
                  </div>
                )}
                <ArchiveNotifications
                  notices={state.archiveNotices}
                  actions={actions}
                />
                {state.notice && !state.archiveNotices.length && (
                  <WorkspaceToast
                    key={
                      typeof state.notice === "string"
                        ? state.notice
                        : state.notice.message
                    }
                    tone={
                      typeof state.notice === "string" ? "warning" : "success"
                    }
                    holdMs={typeof state.notice === "string" ? 6000 : 3000}
                    onDone={actions.clearNotice}
                  >
                    {typeof state.notice === "string" ? (
                      <>
                        {state.notice}
                        <button
                          type="button"
                          aria-label={t("close")}
                          onClick={actions.clearNotice}
                        >
                          <X aria-hidden="true" />
                        </button>
                      </>
                    ) : (
                      state.notice.message
                    )}
                  </WorkspaceToast>
                )}
              </main>
              {inspectionVisible && (
                <InspectionPanel
                  key={`${inspection.sessionId}:${inspection.sessionPath}`}
                  target={inspection}
                  onClose={closeInspection}
                  onOpenProviders={() =>
                    void openProviderSettings("credentials")
                  }
                />
              )}
              {subagentVisible && (
                <SubagentPanel
                  key={`${subagentTarget.sessionId}:${subagentTarget.navigation}`}
                  sessionId={subagentTarget.sessionId}
                  sessionPath={subagentTarget.sessionPath}
                  initialId={subagentTarget.id}
                  initialKind={subagentTarget.kind}
                  observed={state.connection === "connected"}
                  activity={liveSubagents}
                  records={savedSubagents}
                  workflows={selectedCapabilities?.workflows}
                  liveAvailable={
                    selected?.id === subagentTarget.sessionId &&
                    selected.path === subagentTarget.sessionPath
                  }
                  onClose={() => setSubagentTarget(null)}
                />
              )}
              {workbarVisible && selected && workbarTarget && (
                <WorkbarPanel
                  key={`${selected.id}:${selected.path}`}
                  visible={workbarVisible}
                  requestedTool={workbarTarget.tool}
                  requestRevision={workbarTarget.requestRevision}
                  sessionId={selected.id}
                  sessionPath={selected.path}
                  onBrowserReady={browserReady}
                  canControl={
                    !state.sessionSwitching &&
                    isControlledSession(state.snapshot, selected)
                  }
                  onActivateSession={() =>
                    void actions.selectSession(selected.path)
                  }
                  cwd={selected.cwd}
                  snapshot={state.snapshot ?? undefined}
                  capabilities={
                    isControlledSession(state.snapshot, selected)
                      ? (state.snapshot?.runtime.capabilities ?? {})
                      : {}
                  }
                  readingState={workbarTarget.reading}
                  onActiveToolChange={setWorkbarActiveTool}
                  review={gitReview}
                  reviewTurn={reviewTurn ?? undefined}
                  onWorkspaceReview={() => setReviewTurn(null)}
                  onBringIntoChat={(exploration) => {
                    const current = webStore.getState();
                    const session = current.snapshot?.selectedSession;
                    if (
                      current.workspaceDraft ||
                      current.sessionSwitching ||
                      current.selectedPath !== selected.path ||
                      session?.id !== selected.id ||
                      session.path !== selected.path ||
                      !isControlledSession(current.snapshot, session)
                    )
                      return;
                    setView("chat");
                    setCenterCollapsed(false);
                    setWorkbarFullscreen(false);
                    setAddSourcesRequest({
                      sessionId: selected.id,
                      path: selected.path,
                      revision: nextRequestRevision(),
                      exploration,
                    });
                  }}
                  onReferenceLine={(feedback) => {
                    const current = webStore.getState();
                    const session = current.snapshot?.selectedSession;
                    if (
                      current.workspaceDraft ||
                      current.sessionSwitching ||
                      current.selectedPath !== selected.path ||
                      session?.id !== selected.id ||
                      session.path !== selected.path ||
                      !isControlledSession(current.snapshot, session)
                    )
                      return;
                    setView("chat");
                    setAddSourcesRequest({
                      sessionId: selected.id,
                      path: selected.path,
                      revision: nextRequestRevision(),
                      feedback,
                    });
                  }}
                  conversationCollapsed={centerCollapsed}
                  onRestoreConversation={() => setCenterCollapsed(false)}
                  onExpandReview={() => setCenterCollapsed(true)}
                  onReferencePlan={referencePlanInComposer}
                  fullscreen={workbarFullscreen}
                  onToggleFullscreen={toggleWorkbarFullscreen}
                  externalOpenRequest={workbarOpenRequest}
                  onConsumeExternalRequest={workbarRequests.consume}
                  onClose={closeWorkbar}
                />
              )}
              <section
                aria-label={t("resizePanes")}
                style={{
                  display:
                    workbarVisible && workbarFullscreen ? "none" : "contents",
                }}
              >
                {!sidebarCollapsed &&
                  !narrow &&
                  (!auxiliaryVisible ||
                    viewportWidth > AUXILIARY_BREAKPOINT) && (
                    <PaneResizeHandle
                      side="left"
                      value={sidebarWidth}
                      min={SIDEBAR_MIN_WIDTH}
                      max={sidebarMax}
                      defaultValue={SIDEBAR_DEFAULT_WIDTH}
                      collapseThreshold={SIDEBAR_COLLAPSE_THRESHOLD}
                      onCollapse={() => toggleSidebarShell(false)}
                      onChange={(sidebar) => resizePane("sidebar", sidebar)}
                      onDraggingChange={trackResize}
                      onCancelDrag={cancelResize}
                    />
                  )}
                {auxiliaryVisible &&
                  !centerCollapsed &&
                  !auxiliaryCollapsedBySpace &&
                  viewportWidth > AUXILIARY_BREAKPOINT && (
                    <PaneResizeHandle
                      side="right"
                      value={auxiliaryWidth}
                      min={AUXILIARY_MIN_WIDTH}
                      max={auxiliaryMax}
                      defaultValue={Math.round(
                        viewportWidth * AUXILIARY_DEFAULT_RATIO,
                      )}
                      onReset={() =>
                        setWidthEdits((previous) => ({
                          ...previous,
                          auxiliary: "auto",
                        }))
                      }
                      collapseThreshold={AUXILIARY_COLLAPSE_THRESHOLD}
                      onCollapse={closeAuxiliaryPanel}
                      onExpandPastMax={
                        workbarVisible
                          ? () => setCenterCollapsed(true)
                          : undefined
                      }
                      onChange={(auxiliary) =>
                        resizePane("auxiliary", auxiliary)
                      }
                      onDraggingChange={trackResize}
                      onCancelDrag={cancelResize}
                    />
                  )}
              </section>
              <button
                className="sidebar-scrim"
                type="button"
                tabIndex={-1}
                aria-hidden="true"
                aria-label={t("close")}
                onClick={actions.closeMobileSidebar}
              />
            </WorkbarArtifactRouter>
          </WorkbarLinkContext.Provider>
        </ArtifactProvider>
      </div>
      {providerSettingsVisible && (
        <ProviderSettingsPage
          key={`${providerSettings.sessionId}:${providerSettings.sessionPath}`}
          sessionId={providerSettings.sessionId}
          cwd={providerSettings.cwd}
          entry={providerSettings.entry}
          models={state.snapshot?.models ?? []}
          currentModel={currentModel}
          thinkingLevel={
            state.thinkingPendingLevel ??
            state.snapshot?.thinking?.level ??
            t("unknownState")
          }
          theme={state.snapshot?.preferences.theme ?? "system"}
          preferences={state.snapshot?.preferences}
          workspaces={state.snapshot?.workspaces ?? []}
          onRestoreSession={(path) => actions.unarchiveSession(path)}
          plan={state.snapshot?.runtime.plan}
          planSelectionPending={state.planSelectionPending}
          onExitPlan={() => actions.selectPlanMode(false)}
          setupOutcome={state.snapshot?.runtime.setup}
          capabilities={state.snapshot?.runtime.capabilities}
          setupBusy={
            state.liveRunning ||
            state.promptAdmissionPending ||
            Boolean(state.activeTurn) ||
            state.modelSelectionPending ||
            state.thinkingPendingLevel !== null ||
            state.sessionSwitching
          }
          setupBlockedReason={
            state.promptAdmissionRecovery
              ? t("setupResolveAdmission")
              : undefined
          }
          modelSelectionPending={state.modelSelectionPending}
          sessionPath={providerSettings.sessionPath}
          onSelectModel={(value) => actions.selectModel(value)}
          onConfigureOpenPi={configureOpenPiFromSettings}
          interaction={
            state.snapshot &&
            !state.sessionSwitching &&
            providerSettings.sessionId === state.snapshot.currentSessionId ? (
              <div className="settings-interaction">
                <QuestionPanel
                  key={JSON.stringify([
                    providerSettings.sessionId,
                    providerSettings.sessionPath,
                  ])}
                  sessionId={providerSettings.sessionId}
                  sessionPath={providerSettings.sessionPath}
                  workingCache={questionWorkingCache}
                  revision={state.snapshot.cursor}
                  connected={state.connection === "connected"}
                />
                {providerSettings.sessionPath === selected?.path &&
                  executionControl}
                {(state.activeTurn || state.liveRunning) && (
                  <button
                    type="button"
                    disabled={state.turnCancellationPending}
                    onClick={() => void actions.cancelActiveTurn()}
                  >
                    {t("stopTurn")}
                  </button>
                )}
              </div>
            ) : undefined
          }
          onPreferencesChanged={() => actions.refreshSnapshot()}
          onOpenRuntimeStatus={openRuntimeStatusFromSettings}
          onClose={closeProviderSettings}
        />
      )}
    </>
  );
}
