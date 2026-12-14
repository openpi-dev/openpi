import {
  Popover,
  type PopoverTriggerRenderProps,
} from "@astryxdesign/core/Popover";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import {
  Activity,
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Cpu,
  FileDiff,
  Folder,
  GripVertical,
  Link as LinkIcon,
  LoaderCircle,
  Pin,
  PinOff,
  Plus,
  Sparkles,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import type { WebSessionSource } from "../../../../protocol/session-sources.ts";
import type { WebGitReviewResult } from "../../../../protocol/types.ts";
import { compactPath } from "../../lib/format.ts";
import { webStore } from "../../store/web-store.ts";
import { ArtifactContext } from "../artifacts/context.ts";
import { InspectionPanel } from "../inspection/InspectionPanel.tsx";
import type { WorkbarExternalOpenRequest } from "../workbar/types.ts";
import { SubagentAvatar } from "./SubagentAvatar.tsx";
import {
  SourceRow,
  SourcesDialog,
  useSessionSources,
} from "./session-sources.tsx";
import type { subagentOverview } from "./subagent-overview.ts";

type SessionPanelSectionId = "activity" | "environment" | "changes" | "sources";

const DEFAULT_SECTION_ORDER: readonly SessionPanelSectionId[] = [
  "environment",
  "activity",
  "changes",
  "sources",
];

const SECTION_ORDER_STORAGE_KEY = "openpi.dsh.sessionPanelOrder";
const SECTION_COLLAPSED_STORAGE_KEY = "openpi.dsh.sessionPanelCollapsed";
const PINNED_STORAGE_KEY = "openpi.dsh.sessionPanelPinned";
const DOCK_PROSE_DEFAULT_WIDTH = 680;
const DOCK_PROSE_GUTTER = 32;
const DOCK_RESERVE_WIDTH = 348;

function resolveProseWidth(shell: HTMLElement, shellWidth: number) {
  // cqi is relative to the full conversation shell, before reserving the panel.
  const raw = getComputedStyle(shell)
    .getPropertyValue("--conversation-content-width")
    .trim();
  if (/^\d+(?:\.\d+)?px$/u.test(raw)) {
    return Number.parseFloat(raw);
  }
  return Math.max(DOCK_PROSE_DEFAULT_WIDTH, Math.min(880, shellWidth * 0.64));
}

function isSectionId(value: unknown): value is SessionPanelSectionId {
  return (
    value === "activity" ||
    value === "environment" ||
    value === "changes" ||
    value === "sources"
  );
}

function normalizeSectionOrder(
  order: readonly SessionPanelSectionId[],
): SessionPanelSectionId[] {
  const seen = new Set<SessionPanelSectionId>(["environment"]);
  const ordered: SessionPanelSectionId[] = ["environment"];
  for (const item of order) {
    if (!seen.has(item)) {
      seen.add(item);
      ordered.push(item);
    }
  }
  for (const fallback of DEFAULT_SECTION_ORDER) {
    if (!seen.has(fallback)) {
      seen.add(fallback);
      ordered.push(fallback);
    }
  }
  return ordered;
}

function readSectionOrder(): SessionPanelSectionId[] {
  try {
    const raw = window.localStorage.getItem(SECTION_ORDER_STORAGE_KEY);
    if (!raw) return [...DEFAULT_SECTION_ORDER];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_SECTION_ORDER];
    return normalizeSectionOrder(parsed.filter(isSectionId));
  } catch {
    return [...DEFAULT_SECTION_ORDER];
  }
}

function readPinnedPreference(): boolean {
  try {
    return window.localStorage.getItem(PINNED_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

function readCollapsedSections(): Set<SessionPanelSectionId> {
  try {
    const raw = window.localStorage.getItem(SECTION_COLLAPSED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter(isSectionId));
  } catch {
    return new Set();
  }
}

export function SessionOverview({
  allowDock = true,
  sessionId,
  workspace,
  agents,
  omitted,
  omittedWorkflows = 0,
  review,
  onSubagents,
  onReview,
  onSources,
  sessionPath,
  revision,
  onAddSources,
  reviewLoading = false,
  reviewError,
  modelLabel,
  thinkingLabel,
  onInspectRuntime,
  onOpenInWorkbar,
}: {
  allowDock?: boolean;
  sessionId: string;
  workspace: string;
  agents: ReturnType<typeof subagentOverview>;
  omitted: number;
  omittedWorkflows?: number;
  review: WebGitReviewResult | null;
  onSubagents: () => void;
  onReview: () => void;
  onSources?: () => void;
  sessionPath?: string;
  revision?: string;
  onAddSources?: () => void;
  reviewLoading?: boolean;
  reviewError?: string | null;
  modelLabel?: string;
  thinkingLabel?: string;
  onInspectRuntime?: () => void;
  onOpenInWorkbar?: (
    request: Omit<
      WorkbarExternalOpenRequest,
      "revision" | "sessionId" | "sessionPath"
    >,
  ) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.resolvedLanguage?.toLowerCase().startsWith("zh") ?? false;
  const [pinned, setPinned] = useState<boolean>(readPinnedPreference);
  const [overlayOpen, setOverlayOpen] = useState<boolean>(false);
  const [shellEl, setShellEl] = useState<HTMLElement | null>(null);
  const [hasSpace, setHasSpace] = useState(false);
  const dockable = allowDock && hasSpace;
  const trigger = useRef<HTMLButtonElement | null>(null);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [inspectionOpen, setInspectionOpen] = useState(false);
  const [sectionOrder, setSectionOrder] =
    useState<SessionPanelSectionId[]>(readSectionOrder);
  const [collapsedSections, setCollapsedSections] = useState<
    Set<SessionPanelSectionId>
  >(readCollapsedSections);
  const [draggedSection, setDraggedSection] =
    useState<SessionPanelSectionId | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    id: SessionPanelSectionId;
    position: "before" | "after";
  } | null>(null);

  useLayoutEffect(() => {
    const shell =
      trigger.current?.closest<HTMLElement>(".conversation-shell") ?? null;
    setShellEl(shell);
    if (!shell) {
      setHasSpace(false);
      return;
    }
    const evaluate = () => {
      const width = shell.clientWidth || shell.getBoundingClientRect().width;
      const blocked =
        shell.classList.contains("landing") ||
        shell.classList.contains("center-collapsed") ||
        shell.classList.contains("global-panel-open");
      const proseWidth = resolveProseWidth(shell, width);
      // The transcript always spans the shell. Its stable scroll gutter and
      // edge offset are outside the space shared by prose and the panel.
      const scroller = shell.querySelector<HTMLElement>(
        ":scope > .transcript-surface > .conversation",
      );
      const viewport = scroller?.clientWidth || width;
      const gutter = (viewport - proseWidth) / 2;
      shell.style.setProperty(
        "--session-scroll-clearance",
        `${Math.max(0, width - viewport)}px`,
      );
      // A centered column only needs to move by the shortfall on the right.
      // Padding by twice that distance moves its center by exactly that much.
      shell.style.setProperty(
        "--session-panel-shift",
        `${2 * Math.max(0, DOCK_RESERVE_WIDTH - gutter)}px`,
      );
      shell.style.setProperty(
        "--session-panel-track",
        `${Math.min(Math.max(gutter, DOCK_RESERVE_WIDTH), 408)}px`,
      );
      const requiredWidth = proseWidth + DOCK_PROSE_GUTTER + DOCK_RESERVE_WIDTH;
      setHasSpace(!blocked && viewport >= requiredWidth);
    };
    evaluate();
    const resizeObserver =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(evaluate)
        : null;
    resizeObserver?.observe(shell);
    const mutationObserver =
      typeof MutationObserver === "function"
        ? new MutationObserver(evaluate)
        : null;
    mutationObserver?.observe(shell, {
      childList: true,
      attributes: true,
      attributeFilter: ["class"],
    });
    const rootObserver =
      typeof MutationObserver === "function"
        ? new MutationObserver(evaluate)
        : null;
    rootObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style"],
    });
    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      rootObserver?.disconnect();
      shell.style.removeProperty("--session-panel-track");
      shell.style.removeProperty("--session-scroll-clearance");
      shell.style.removeProperty("--session-panel-shift");
    };
  }, []);

  const isDocked = Boolean(shellEl && dockable && pinned);
  const popoverOpen = overlayOpen && !isDocked;

  useLayoutEffect(() => {
    if (!shellEl) return;
    shellEl.classList.toggle("has-docked-session-panel", isDocked);
    return () => {
      shellEl.classList.remove("has-docked-session-panel");
    };
  }, [shellEl, isDocked]);

  useEffect(() => {
    if (isDocked && overlayOpen) setOverlayOpen(false);
  }, [isDocked, overlayOpen]);

  const panelBaseId = useId();
  const [source, setSource] = useState<WebSessionSource | null>(null);
  const sources = useSessionSources(
    sessionId,
    sessionPath ?? "",
    Boolean(sessionPath && (isDocked || popoverOpen || sourcesOpen)),
    revision,
  );
  const artifacts = useContext(ArtifactContext);

  const storeSelectedSession = useStore(
    webStore,
    (state) => state.snapshot?.selectedSession,
  );
  const storeActiveModel = useStore(webStore, (state) =>
    state.snapshot?.models.find((item) => item.current),
  );
  const storeThinking = useStore(webStore, (state) => state.snapshot?.thinking);
  const storeThinkingPending = useStore(
    webStore,
    (state) => state.thinkingPendingLevel,
  );
  const storeRuntimeStatus = useStore(
    webStore,
    (state) => state.snapshot?.runtime.status,
  );
  const storePlanState = useStore(
    webStore,
    (state) => state.snapshot?.runtime.plan,
  );
  const storeConnection = useStore(webStore, (state) => state.connection);

  const resolvedWorkspacePath =
    storeSelectedSession &&
    (!sessionPath || storeSelectedSession.path === sessionPath)
      ? storeSelectedSession.cwd
      : undefined;
  const resolvedModelLabel =
    modelLabel ??
    (storeActiveModel
      ? storeActiveModel.name || storeActiveModel.id
      : undefined);
  const resolvedThinkingLabel =
    thinkingLabel ??
    storeThinkingPending ??
    (storeThinking?.supported === false
      ? t("thinkingUnsupported")
      : storeThinking?.level);

  const persistSectionOrder = useCallback((next: SessionPanelSectionId[]) => {
    const normalized = normalizeSectionOrder(next);
    setSectionOrder(normalized);
    try {
      window.localStorage.setItem(
        SECTION_ORDER_STORAGE_KEY,
        JSON.stringify(normalized),
      );
    } catch {
      // Ignore storage access failures in restricted environments.
    }
  }, []);

  const persistPinned = useCallback((next: boolean) => {
    setPinned(next);
    try {
      window.localStorage.setItem(PINNED_STORAGE_KEY, String(next));
    } catch {
      // Ignore storage access failures in restricted environments.
    }
  }, []);

  const togglePinned = useCallback(() => {
    const next = !pinned;
    persistPinned(next);
    if (next) {
      if (!dockable) setOverlayOpen(true);
      else setOverlayOpen(false);
    } else {
      setOverlayOpen(true);
    }
  }, [dockable, persistPinned, pinned]);

  const toggleSection = useCallback((id: SessionPanelSectionId) => {
    setCollapsedSections((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      try {
        window.localStorage.setItem(
          SECTION_COLLAPSED_STORAGE_KEY,
          JSON.stringify(Array.from(next)),
        );
      } catch {
        // Ignore storage access failures in restricted environments.
      }
      return next;
    });
  }, []);

  const hasActivity = agents.length > 0 || omitted > 0 || omittedWorkflows > 0;
  const visibleSections = sectionOrder.filter((id) => {
    if (id === "activity") return hasActivity;
    if (id === "sources") return Boolean(sessionPath);
    return true;
  });
  const movableVisibleSections = visibleSections.filter(
    (id) => id !== "environment",
  );

  const moveSection = useCallback(
    (
      sourceId: SessionPanelSectionId,
      targetId: SessionPanelSectionId,
      position: "before" | "after",
    ) => {
      if (sourceId === "environment" || sourceId === targetId) return;
      const effectivePosition = targetId === "environment" ? "after" : position;
      const without = sectionOrder.filter((id) => id !== sourceId);
      const targetIndex = without.indexOf(targetId);
      if (targetIndex < 0) return;
      const insertAt =
        effectivePosition === "after" ? targetIndex + 1 : targetIndex;
      without.splice(insertAt, 0, sourceId);
      persistSectionOrder(without);
    },
    [sectionOrder, persistSectionOrder],
  );

  const stepSection = useCallback(
    (id: SessionPanelSectionId, delta: -1 | 1) => {
      if (id === "environment") return;
      const visibleIndex = movableVisibleSections.indexOf(id);
      const targetVisible = movableVisibleSections[visibleIndex + delta];
      if (!targetVisible) return;
      moveSection(id, targetVisible, delta > 0 ? "after" : "before");
    },
    [moveSection, movableVisibleSections],
  );

  const activate = (action: () => void) => {
    if (!isDocked) {
      // Return focus to the persistent trigger before the destination captures it.
      setOverlayOpen(false);
      trigger.current?.focus();
    }
    action();
  };

  const openSource = (item: WebSessionSource | null) => {
    if (!item && onSources) {
      setSourcesOpen(false);
      setSource(null);
      activate(onSources);
    } else if (item?.kind === "file" && item.reference) {
      setSourcesOpen(false);
      activate(() => {
        if (onOpenInWorkbar) {
          // Keep the source URI intact so escaped paths resolve exactly once.
          onOpenInWorkbar({
            kind: "artifact",
            path: item.reference!,
            ...(item.name ? { title: item.name } : {}),
          });
        } else {
          artifacts?.open(
            item.reference!,
            undefined,
            trigger.current ?? undefined,
          );
        }
      });
    } else {
      activate(() => {
        setSource(item);
        setSourcesOpen(true);
      });
    }
  };

  const totals = review?.ok ? review.snapshot.totals : undefined;
  const changedFileCount = review?.ok
    ? (review.snapshot.totalFiles ?? review.snapshot.files.length)
    : undefined;
  const running = agents.filter((agent) => agent.state === "running");
  const completed = agents.filter((agent) => agent.state === "done");
  const other = agents.length - running.length - completed.length;
  const preview = [
    ...running,
    ...agents.filter((agent) => agent.state !== "running"),
  ].slice(0, 4);
  const summary =
    [
      running.length
        ? t("subagentSummaryRunning", { count: running.length })
        : "",
      completed.length
        ? t("subagentSummaryDone", { count: completed.length })
        : "",
      other ? t("subagentSummaryOther", { count: other }) : "",
    ]
      .filter(Boolean)
      .join(" · ") || t("subagentNoneYet");

  const connectionLabel =
    storeConnection === "connected"
      ? isZh
        ? "已连接"
        : "Connected"
      : storeConnection === "connecting"
        ? t("reconnecting")
        : isZh
          ? "未连接"
          : "Disconnected";
  const runtimeStateLabel =
    storeRuntimeStatus === "running"
      ? isZh
        ? "运行中"
        : "Running"
      : storeRuntimeStatus === "idle"
        ? isZh
          ? "空闲"
          : "Idle"
        : storeRuntimeStatus || t("unknownState");
  const runtimeSummaryText = [
    connectionLabel,
    runtimeStateLabel,
    storePlanState && storePlanState !== "inactive"
      ? isZh
        ? `计划: ${storePlanState}`
        : `Plan: ${storePlanState}`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const renderSectionShell = (
    id: SessionPanelSectionId,
    title: string,
    badge: ReactNode,
    headerAction: ReactNode,
    body: ReactNode,
  ) => {
    const isCollapsed = collapsedSections.has(id);
    const isAnchored = id === "environment";
    const canReorder = !isAnchored && movableVisibleSections.length >= 2;
    const bodyId = `${panelBaseId}-${id}`;
    const movableIndex = isAnchored ? -1 : movableVisibleSections.indexOf(id);
    const isDropBefore =
      dropTarget?.id === id && dropTarget.position === "before";
    const isDropAfter =
      dropTarget?.id === id && dropTarget.position === "after";

    return (
      <section
        key={id}
        className={
          "session-overview-section session-panel-section" +
          (isCollapsed ? " is-collapsed" : "") +
          (isAnchored ? " is-anchored" : "") +
          (draggedSection === id ? " is-dragging" : "") +
          (isDropBefore ? " is-drop-before" : "") +
          (isDropAfter ? " is-drop-after" : "")
        }
        data-section-id={id}
        data-section-anchored={isAnchored ? "" : undefined}
        aria-label={title}
        onDragOver={(event) => {
          if (!draggedSection || draggedSection === id) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          const rect = event.currentTarget.getBoundingClientRect();
          const position = isAnchored
            ? "after"
            : event.clientY > rect.top + rect.height / 2
              ? "after"
              : "before";
          setDropTarget({ id, position });
        }}
        onDragLeave={(event) => {
          if (
            !(event.relatedTarget instanceof Node) ||
            !event.currentTarget.contains(event.relatedTarget)
          ) {
            setDropTarget((prev) => (prev?.id === id ? null : prev));
          }
        }}
        onDrop={(event) => {
          if (!draggedSection || draggedSection === id) return;
          event.preventDefault();
          const rect = event.currentTarget.getBoundingClientRect();
          const position = isAnchored
            ? "after"
            : event.clientY > rect.top + rect.height / 2
              ? "after"
              : "before";
          moveSection(draggedSection, id, position);
          setDraggedSection(null);
          setDropTarget(null);
        }}
      >
        <div className="session-overview-section-heading session-panel-section-heading">
          <button
            type="button"
            className="session-sources-toggle session-panel-toggle"
            aria-expanded={!isCollapsed}
            aria-controls={bodyId}
            onClick={() => toggleSection(id)}
          >
            <ChevronRight aria-hidden="true" />
            <span className="session-panel-section-title">{title}</span>
            {badge}
          </button>
          <span className="session-panel-section-actions">
            {canReorder && (
              <>
                <span className="session-panel-reorder-controls">
                  <Tooltip content={t("movePinUp")} placement="below">
                    <button
                      type="button"
                      className="session-panel-move-btn"
                      aria-label={`${title} · ${t("movePinUp")}`}
                      disabled={movableIndex <= 0}
                      onClick={() => stepSection(id, -1)}
                    >
                      <ArrowUp size={12} aria-hidden="true" />
                    </button>
                  </Tooltip>
                  <Tooltip content={t("movePinDown")} placement="below">
                    <button
                      type="button"
                      className="session-panel-move-btn"
                      aria-label={`${title} · ${t("movePinDown")}`}
                      disabled={
                        movableIndex >= movableVisibleSections.length - 1
                      }
                      onClick={() => stepSection(id, 1)}
                    >
                      <ArrowDown size={12} aria-hidden="true" />
                    </button>
                  </Tooltip>
                </span>
                <span
                  className="session-panel-drag-handle"
                  data-session-panel-grip=""
                  draggable
                  aria-hidden="true"
                  onDragStart={(event) => {
                    setDraggedSection(id);
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", id);
                  }}
                  onDragEnd={() => {
                    setDraggedSection(null);
                    setDropTarget(null);
                  }}
                >
                  <GripVertical size={13} />
                </span>
              </>
            )}
            {headerAction}
          </span>
        </div>
        <div
          id={bodyId}
          className="session-panel-section-body"
          hidden={isCollapsed}
        >
          {body}
        </div>
      </section>
    );
  };

  const renderSection = (id: SessionPanelSectionId) => {
    switch (id) {
      case "activity": {
        if (!hasActivity) return null;
        const title = isZh ? "活动" : "Activity";
        const badge =
          running.length > 0 ? (
            <span className="session-panel-badge is-running">
              {isZh ? `${running.length} 运行中` : `${running.length} running`}
              {agents.length > running.length ? ` / ${agents.length}` : ""}
            </span>
          ) : agents.length > 0 ? (
            <span className="session-panel-badge">· {agents.length}</span>
          ) : null;
        return renderSectionShell(
          "activity",
          title,
          badge,
          null,
          <>
            {agents.length > 0 && (
              <button
                type="button"
                className="session-overview-row session-overview-agents"
                onClick={() => activate(onSubagents)}
                aria-label={`${t("subagentDetails")}: ${summary}`}
              >
                {preview.length > 0 && (
                  <span className="subagent-avatar-stack">
                    {preview.map((agent) => (
                      <SubagentAvatar
                        key={agent.id}
                        identity={`${sessionId}:${agent.id}`}
                      />
                    ))}
                  </span>
                )}
                <span className="session-overview-agent-counts">
                  {summary.split(" · ").map((part) => (
                    <span key={part}>{part}</span>
                  ))}
                </span>
                <ChevronRight aria-hidden="true" />
              </button>
            )}
            {preview.length > 0 && (
              <div className="session-panel-agent-list">
                {preview.slice(0, 3).map((agent) => (
                  <button
                    key={`${agent.kind}:${agent.id}`}
                    type="button"
                    className="session-overview-row session-panel-agent-item"
                    onClick={() => activate(onSubagents)}
                  >
                    <SubagentAvatar identity={`${sessionId}:${agent.id}`} />
                    <span className="session-panel-agent-name">
                      {agent.title || agent.id}
                    </span>
                    <span className="session-panel-agent-state">
                      {agent.state === "running" && (
                        <LoaderCircle
                          size={12}
                          className="session-panel-spinner"
                          aria-hidden="true"
                        />
                      )}
                      {agent.state
                        ? t(`subagentState_${agent.state}`)
                        : t("unknownState")}
                    </span>
                  </button>
                ))}
              </div>
            )}
            {omitted > 0 && (
              <small className="session-panel-footnote">
                {t("subagentListTruncated", { count: omitted })}
              </small>
            )}
            {omittedWorkflows > 0 && (
              <small className="session-panel-footnote">
                {t("subagentWorkflowsTruncated", { count: omittedWorkflows })}
              </small>
            )}
          </>,
        );
      }
      case "environment": {
        const title = isZh ? "环境" : "Environment";
        const canInspect = Boolean(onInspectRuntime || sessionPath);
        return renderSectionShell(
          "environment",
          title,
          null,
          null,
          <div className="session-panel-env">
            <dl className="session-panel-env-list">
              <div className="session-panel-env-row">
                <dt>
                  <Folder size={13} aria-hidden="true" />
                  <span>{isZh ? "工作区" : "Workspace"}</span>
                </dt>
                <dd title={resolvedWorkspacePath || workspace}>
                  <strong>{workspace}</strong>
                  {resolvedWorkspacePath &&
                    resolvedWorkspacePath !== workspace && (
                      <span className="session-panel-env-sub">
                        {compactPath(resolvedWorkspacePath)}
                      </span>
                    )}
                </dd>
              </div>
              {resolvedModelLabel && (
                <div className="session-panel-env-row">
                  <dt>
                    <Cpu size={13} aria-hidden="true" />
                    <span>{t("model")}</span>
                  </dt>
                  <dd title={resolvedModelLabel}>{resolvedModelLabel}</dd>
                </div>
              )}
              {resolvedThinkingLabel && (
                <div className="session-panel-env-row">
                  <dt>
                    <Sparkles size={13} aria-hidden="true" />
                    <span>{isZh ? "推理等级" : "Reasoning"}</span>
                  </dt>
                  <dd>{resolvedThinkingLabel}</dd>
                </div>
              )}
              <div className="session-panel-env-row">
                <dt>
                  <Activity size={13} aria-hidden="true" />
                  <span>{isZh ? "运行时" : "Runtime"}</span>
                </dt>
                <dd>{runtimeSummaryText}</dd>
              </div>
            </dl>
            {canInspect && (
              <button
                type="button"
                className="session-overview-row session-panel-diagnostics-btn"
                onClick={() =>
                  activate(() => {
                    if (onInspectRuntime) onInspectRuntime();
                    else setInspectionOpen(true);
                  })
                }
              >
                <Activity aria-hidden="true" />
                <span>{t("openRuntimeDetails")}</span>
                <ChevronRight aria-hidden="true" />
              </button>
            )}
          </div>,
        );
      }
      case "changes": {
        const title = t("overviewChanges");
        const badge =
          totals && !reviewError ? (
            <span className="session-overview-diff session-panel-header-diff">
              <span className="review-additions">
                +{totals.additions.toLocaleString()}
              </span>
              <span className="review-deletions">
                −{totals.deletions.toLocaleString()}
              </span>
            </span>
          ) : null;
        return renderSectionShell(
          "changes",
          title,
          badge,
          null,
          <button
            type="button"
            className="session-overview-row"
            title={t("sessionOverviewChanges")}
            onClick={() => activate(onReview)}
          >
            <FileDiff aria-hidden="true" />
            <span>
              {changedFileCount !== undefined
                ? isZh
                  ? `${changedFileCount} 个文件变更`
                  : `${changedFileCount} changed files`
                : t("reviewChanges")}
            </span>
            {totals && !reviewError ? (
              <span
                className="session-overview-diff"
                title={t(
                  totals.complete
                    ? "overviewLineTotals"
                    : "overviewPartialTotals",
                )}
              >
                <span className="review-additions">
                  +{totals.additions.toLocaleString()}
                </span>
                <span className="review-deletions">
                  −{totals.deletions.toLocaleString()}
                </span>
                {!totals.complete && (
                  <span className="session-overview-note">
                    {t("gitReviewPartialLabel")}
                  </span>
                )}
              </span>
            ) : (
              <span className="session-overview-note">
                {t(
                  reviewLoading
                    ? "overviewCounting"
                    : review?.ok
                      ? "overviewCountsUnknown"
                      : "overviewReviewUnavailable",
                )}
              </span>
            )}
            <ChevronRight aria-hidden="true" />
          </button>,
        );
      }
      case "sources": {
        if (!sessionPath) return null;
        const badge =
          sources.page &&
          (sources.page.total !== undefined ||
            sources.page.nextOffset === undefined) ? (
            <span className="session-panel-badge">
              · {sources.page.total ?? sources.page.sources.length}
              {sources.page.truncated ? "+" : ""}
            </span>
          ) : null;
        const addAction = onAddSources ? (
          <Tooltip content={t("sourcesAdd")} placement="below">
            <button
              type="button"
              aria-label={t("sourcesAdd")}
              onClick={() => activate(onAddSources)}
            >
              <Plus />
            </button>
          </Tooltip>
        ) : null;
        return renderSectionShell(
          "sources",
          t("sessionSources"),
          badge,
          addAction,
          <>
            {sources.page?.sources.slice(0, 3).map((item) => (
              <SourceRow
                key={item.id}
                source={item}
                sessionId={sessionId}
                path={sessionPath}
                onOpen={() => openSource(item)}
              />
            ))}
            {sources.error ? (
              <p role="alert">
                {t("sourcesFailed")}{" "}
                <button type="button" onClick={sources.refresh}>
                  {t("gitReviewRetry")}
                </button>
              </p>
            ) : (
              !sources.page?.sources.length && (
                <p>{t(sources.loading ? "readingFile" : "sourcesEmpty")}</p>
              )
            )}
            {Boolean(
              sources.page &&
                (sources.page.sources.length > 3 ||
                  sources.page.nextOffset !== undefined),
            ) && (
              <button
                type="button"
                className="session-overview-row sources-view-all"
                onClick={() => openSource(null)}
              >
                <LinkIcon />
                <span>{t("sourcesViewAll")}</span>
                <ChevronRight />
              </button>
            )}
          </>,
        );
      }
    }
  };

  const panelBody = (
    <>
      <div className="session-panel-header">
        <p
          className="session-overview-title"
          title={resolvedWorkspacePath || workspace}
        >
          {workspace}
        </p>
        <div className="session-panel-header-actions">
          {resolvedModelLabel && collapsedSections.has("environment") && (
            <span
              className="session-panel-model-chip"
              title={resolvedModelLabel}
            >
              {resolvedModelLabel}
            </span>
          )}
          <Tooltip
            content={
              pinned
                ? isZh
                  ? "取消停靠会话面板"
                  : "Undock session panel"
                : isZh
                  ? "停靠会话面板"
                  : "Dock session panel"
            }
            placement="below"
          >
            <button
              type="button"
              className="session-panel-pin-btn"
              data-session-panel-pin=""
              aria-pressed={pinned}
              aria-label={
                pinned
                  ? isZh
                    ? "取消停靠会话面板"
                    : "Undock session panel"
                  : isZh
                    ? "停靠会话面板"
                    : "Dock session panel"
              }
              onClick={togglePinned}
            >
              {pinned ? (
                <PinOff size={13} aria-hidden="true" />
              ) : (
                <Pin size={13} aria-hidden="true" />
              )}
            </button>
          </Tooltip>
        </div>
      </div>
      <div className="session-panel-sections">
        {visibleSections.map((id) => renderSection(id))}
      </div>
    </>
  );

  return (
    <>
      <Popover
        isOpen={popoverOpen}
        onOpenChange={setOverlayOpen}
        placement="below"
        alignment="end"
        width="min(280px, calc(100vw - 16px))"
        label={t("sessionOverview")}
        closeButtonLabel={t("close")}
        isModal={false}
        hasLightDismiss
        hasEscapeDismiss
        hasAutoFocus={!pinned}
        content={
          popoverOpen ? (
            <div
              className="session-overview session-panel"
              data-session-panel="overlay"
              data-session-panel-pinned={pinned ? "true" : undefined}
            >
              {panelBody}
            </div>
          ) : null
        }
      >
        {(popoverProps: PopoverTriggerRenderProps) => (
          // Disabled while open: Escape restores focus to this trigger inside
          // the panel's own popover hide, where a tooltip show would throw.
          <Tooltip
            content={t("sessionOverview")}
            placement="below"
            isEnabled={!popoverOpen && !isDocked}
          >
            <button
              {...popoverProps}
              ref={(element) => {
                popoverProps.ref(element);
                trigger.current = element;
              }}
              type="button"
              className="task-tools-trigger"
              data-session-panel-pinned={pinned ? "true" : undefined}
              aria-expanded={isDocked || popoverOpen}
              aria-label={t("sessionOverview")}
              onClick={() => {
                if (dockable) {
                  persistPinned(!pinned);
                  setOverlayOpen(false);
                  return;
                }
                popoverProps.onClick();
              }}
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <circle cx="5.5" cy="7" r="2.8" />
                <circle cx="5.5" cy="17" r="2.8" />
                <path d="M12 7h8M12 17h8" />
              </svg>
            </button>
          </Tooltip>
        )}
      </Popover>
      {isDocked &&
        shellEl &&
        createPortal(
          <aside
            className="session-overview session-panel is-docked"
            aria-label={t("sessionOverview")}
            data-session-panel="docked"
            data-session-panel-pinned="true"
          >
            {panelBody}
          </aside>,
          shellEl,
        )}
      {sessionPath && (
        <SourcesDialog
          sessionId={sessionId}
          path={sessionPath}
          open={sourcesOpen}
          source={source}
          data={sources}
          onSelect={openSource}
          onClose={() => {
            setSourcesOpen(false);
            setSource(null);
          }}
        />
      )}
      {inspectionOpen && sessionPath && (
        <InspectionPanel
          target={{
            sessionId,
            sessionPath,
            cwd: resolvedWorkspacePath ?? workspace,
            model: resolvedModelLabel ?? "",
          }}
          onClose={() => {
            setInspectionOpen(false);
            trigger.current?.focus();
          }}
        />
      )}
    </>
  );
}
