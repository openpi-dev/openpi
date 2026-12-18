import { ExploreComparison } from "./ExploreComparison.tsx";
import { ComplexSelector } from "@astryxdesign/core/ComplexSelector";
import { Dialog } from "@astryxdesign/core/Dialog";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import {
  LayerDepthProvider,
  useLayerDismissal,
} from "@astryxdesign/core/Layer";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowUp,
  Check,
  ChevronRight,
  Clipboard,
  Columns2,
  Compass,
  Boxes,
  Terminal,
  Ellipsis,
  FileCode2,
  FileDiff,
  FileText,
  Folder,
  FolderOpen,
  Globe2,
  Link as LinkIcon,
  Maximize2,
  MessageCirclePlus,
  MessageSquarePlus,
  Minimize2,
  PanelRight,
  PanelRightClose,
  PictureInPicture2,
  Plus,
  RefreshCw,
  Square,
  SquareTerminal,
  X,
} from "lucide-react";
import {
  type CSSProperties,
  type FormEvent,
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type {
  WebCapabilityProjection,
  WebExploreSummary,
  WebCapabilitySnapshot,
  WebSubagentActivity,
  WebSubagentDetail,
} from "../../../../../extensions/shared/web-observer-registry.ts";
import { formatSourceReference } from "../../../../protocol/session-sources.ts";
import type { WebSnapshot } from "../../../../protocol/types.ts";
import { Markdown } from "../../components/Markdown.tsx";
import { copyText } from "../../lib/clipboard.ts";
import { workspaceName } from "../../lib/format.ts";
import { WebClient } from "../../protocol/client.ts";
import { ArtifactProvider } from "../artifacts/Artifacts.tsx";
import { ArtifactContext } from "../artifacts/context.ts";
import { FileReferenceDialog } from "../composer/FileReferenceDialog.tsx";
import { FilesPanel } from "../files/FilesPanel.tsx";
import { useFileOperations } from "../files/use-file-operations.ts";
import { MarkdownOutline } from "../files/MarkdownOutline.tsx";
import type { DiffLineReference } from "../review/DiffCodePreview.tsx";
import {
  type GitReviewViewState,
  ReviewPanel,
} from "../review/ReviewPanel.tsx";
import type { PlanTextReference } from "../review/review-reference.ts";
import { useTurnReview } from "../review/use-turn-review.ts";
import { SubagentDetailView } from "../subagents/SubagentPanel.tsx";
import { SourcesPanel } from "../subagents/session-sources.tsx";
import { FullMessageText } from "../transcript/FullMessageText.tsx";
import { BrowserPanel } from "./BrowserPanel.tsx";
import type { InteractiveTerminal } from "./InteractiveTerminal.tsx";
import type {
  WorkbarArtifactPreview,
  WorkbarExternalOpenRequest,
  WorkbarPlanPreview,
  WorkbarTool,
  WorkbarTurnReviewTarget,
} from "./types.ts";
import {
  useWorkbarReadingState,
  WorkbarReadingContext,
  type WorkbarReadingState,
} from "./workbar-reading-state.ts";
import {
  activateTabInDock,
  allDockTabIds,
  canSplitDockWidth,
  clampDockFloats,
  closeTabInDock,
  type DockPaneState,
  dismissDockLauncher,
  dockFromTabsState,
  fileTabBasename,
  findTabPane,
  floatTabInDock,
  focusDockPane,
  initialWorkbarTabs,
  makeArtifactTabId,
  artifactDisplayPath,
  browserReadingIdForTab,
  nextBrowserTab,
  MAX_BROWSER_TABS,
  makeFileTabId,
  makePlanTabId,
  makeReviewTabId,
  moveDockFloat,
  moveTabToPane,
  openTabInDock,
  openWorkbarTool,
  parseArtifactTabId,
  parseFileTabId,
  parsePlanTabId,
  parseReviewTabId,
  resizeDockSplit,
  splitDockPane,
  visiblePaneRatio,
  tabsStateFromDock,
  unfloatTabInDock,
  unsplitDock,
  type WorkbarDockState,
  type WorkbarTabId,
  workbarTabKind,
  workbarTabTool,
} from "./workbar-tabs.ts";

export type {
  WorkbarArtifactPreview,
  WorkbarExternalOpenRequest,
  WorkbarPlanPreview,
  WorkbarTurnReviewTarget,
};

export const launcherTools = [
  {
    kind: "side-conversation" as const,
    icon: MessageCirclePlus,
    title: "sideConversation",
    description: "sideConversationDescription",
  },
  {
    kind: "review" as const,
    icon: FileDiff,
    title: "changeEvidence",
    description: "workbarChangesDescription",
  },
  {
    kind: "terminal" as const,
    icon: SquareTerminal,
    title: "terminal",
    description: "workbarTerminalDescription",
  },
  {
    kind: "browser" as const,
    icon: Globe2,
    title: "browser",
    description: "workbarBrowserDescription",
  },
  {
    kind: "files" as const,
    icon: FolderOpen,
    title: "files",
    description: "workbarFilesDescription",
  },
  {
    kind: "sources" as const,
    icon: LinkIcon,
    title: "sessionSources",
    description: "sourcesDescription",
  },
] as const;

function WorkbarLauncher({
  onSelect,
}: {
  onSelect: (tool: WorkbarTool) => void;
}) {
  const { t } = useTranslation();
  return (
    <section className="workbar-launcher" aria-label={t("openTools")}>
      <Compass
        className="workbar-launcher-compass"
        aria-hidden="true"
        strokeWidth={1.8}
      />
      <div className="workbar-launcher-list">
        <button type="button" onClick={() => onSelect("files")}>
          <Folder aria-hidden="true" className="workbar-launcher-folder" />
          <span>
            <strong>{t("workbarWorkspaceFiles")}</strong>
            <small>{t("workbarBrowseWorkspace")}</small>
          </span>
        </button>
        <button type="button" onClick={() => onSelect("terminal")}>
          <Terminal aria-hidden="true" className="workbar-launcher-terminal" />
          <span>
            <strong>{t("workbarNewTerminal")}</strong>
            <small>{t("workbarRunCommands")}</small>
          </span>
        </button>
        <DropdownMenu
          className="workbar-tool-picker"
          button={{
            label: t("workbarMoreTools"),
            icon: <Boxes aria-hidden="true" />,
            className: "workbar-launcher-more",
            variant: "ghost",
          }}
          items={launcherTools
            .filter((tool) => tool.kind !== "terminal" && tool.kind !== "files")
            .map((tool) => ({
              id: tool.kind,
              icon: <tool.icon aria-hidden="true" />,
              label: t(tool.title),
              description: t(tool.description),
              onClick: () => onSelect(tool.kind),
            }))}
          hasChevron={false}
          menuWidth="min(310px, calc(100vw - 24px))"
          alignment="start"
        />
      </div>
    </section>
  );
}

function SideConversationPanel({
  onBringIntoChat,
  sessionId,
  sessionPath,
  cwd,
  snapshot,
  activity,
}: {
  onBringIntoChat?: (text: string) => void;
  sessionId: string;
  sessionPath: string;
  cwd: string;
  snapshot?: WebSnapshot;
  activity?: WebCapabilityProjection<WebSubagentActivity>;
}) {
  const { t } = useTranslation();
  const client = useMemo(() => new WebClient(), []);
  const reading = useWorkbarReadingState();
  const owner = JSON.stringify([sessionId, sessionPath]);
  const saved = reading?.sideConversation;
  const restored = saved?.owner && saved.owner !== owner ? undefined : saved;
  const [mode, setMode] = useState(() =>
    restored?.mode && ["inherit", "fresh", "2", "3"].includes(restored.mode)
      ? restored.mode
      : restored?.drafts[""]
        ? ""
        : "fresh",
  );
  const [receipts, setReceipts] = useState<WebExploreSummary[]>(
    () => restored?.receipts ?? [],
  );
  const [selectedId, setSelectedId] = useState<string | null>(
    restored?.selectedId ?? null,
  );
  const [drafts, setDrafts] = useState<Record<string, string>>(
    restored?.drafts ?? {},
  );
  useLayoutEffect(() => {
    if (reading)
      reading.sideConversation = { owner, selectedId, drafts, mode, receipts };
  }, [reading, owner, selectedId, drafts, mode, receipts]);
  const draft = drafts[selectedId ?? ""] ?? "";
  const navigation = useRef(0);
  const [identity, setIdentity] = useState<Pick<
    WebSubagentDetail,
    "id" | "cwd" | "model"
  > | null>(null);
  const [fileReferenceOwner, setFileReferenceOwner] = useState<{
    key: string;
    generation: number;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [detailRevision, setDetailRevision] = useState(0);
  const [lastStatus, setLastStatus] = useState<
    WebSubagentActivity["status"] | null
  >(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  const launch = useRef<AbortController | null>(null);
  const [launching, setLaunching] = useState(false);
  useEffect(() => () => launch.current?.abort(), []);
  const [invalidated, setInvalidated] = useState<Record<string, number>>({});
  const [included, setIncluded] = useState<Record<string, number>>({});
  // Keep selections as the same branch grows, but require confirmation after navigation.
  const parent = snapshot?.selectedSession;
  const leaf = parent?.history?.leafEntryId;
  const previousLeaf = useRef(leaf);
  useLayoutEffect(() => {
    const previous = previousLeaf.current;
    previousLeaf.current = leaf;
    if (
      previous &&
      previous !== leaf &&
      !parent?.entries.some((entry) => entry.id === previous)
    )
      setIncluded({});
  }, [leaf, parent]);
  const count = mode === "2" ? 2 : mode === "3" ? 3 : undefined;
  const items = (activity?.items ?? []).filter((item) => item.origin === "btw");
  const selected = items.find((item) => item.id === selectedId);
  const status = selected?.status ?? lastStatus;
  const childIdentity = identity?.id === selectedId ? identity : null;
  const model = snapshot?.models.find((model) =>
    selectedId
      ? `${model.provider}/${model.id}` === childIdentity?.model
      : model.current,
  );
  const modelLabel = selectedId
    ? childIdentity?.model
    : model && `${model.provider}/${model.id}`;
  const modelName = model?.name || model?.id || modelLabel || t("usageUnknown");
  const thinkingLevel =
    !selectedId && snapshot?.thinking?.supported
      ? snapshot.thinking.level
      : undefined;
  const workspace = childIdentity?.cwd ?? cwd;
  const workspaceLabel =
    snapshot?.workspaces.find((item) => item.path === workspace)?.name ??
    workspaceName(workspace);
  const inputLabel = t(
    selectedId ? "continueSideConversation" : "startSideConversation",
  );
  const submitLabel = t(
    busy ? "sideConversationPending" : selectedId ? "send" : "start",
  );
  const selectConversation = (id: string | null) => {
    navigation.current++;
    setSelectedId(id);
    setLastStatus(null);
    setError(null);
    setFileReferenceOwner(null);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || busyRef.current || (!selectedId && (!mode || launch.current)))
      return;
    const controller = new AbortController();
    setError(null);
    if (!selectedId && count) {
      launch.current = controller;
      setLaunching(true);
      try {
        const response = await client.subagentAction(
          sessionId,
          { kind: "subagents", action: "spawn-explore", topic: text, count },
          controller.signal,
          sessionPath,
        );
        if (controller.signal.aborted) return;
        const result = response.detail;
        if (
          response.sessionId !== sessionId ||
          response.sessionPath !== sessionPath ||
          result.kind !== "explore" ||
          !result.id ||
          result.started.length + result.failed.length !== count
        )
          throw new Error(t("inspectionChanged"));
        setReceipts((current) =>
          [result, ...current.filter((r) => r.id !== result.id)].slice(0, 32),
        );
        if (result.started.length)
          setDrafts((current) =>
            current[""] === draft ? { ...current, "": "" } : current,
          );
      } catch (caught) {
        if (!controller.signal.aborted)
          setError(
            caught instanceof Error
              ? caught.message
              : t("inspectionUnavailable"),
          );
      } finally {
        if (!controller.signal.aborted) {
          launch.current = null;
          setLaunching(false);
        }
      }
      return;
    }
    busyRef.current = true;
    abort.current?.abort();
    const generation = navigation.current;
    const draftKey = selectedId ?? "";
    abort.current = controller;
    setBusy(true);
    try {
      const response = await client.subagentAction(
        sessionId,
        selectedId
          ? {
              kind: "subagents",
              action: "send-btw",
              id: selectedId,
              text,
            }
          : {
              kind: "subagents",
              action: "spawn-btw",
              prompt: text,
              ...(mode === "inherit" ? { contextual: true } : {}),
            },
        controller.signal,
        sessionPath,
      );
      if (controller.signal.aborted) return;
      if (
        response.sessionId !== sessionId ||
        response.sessionPath !== sessionPath ||
        response.detail.origin !== "btw" ||
        (selectedId && response.detail.id !== selectedId)
      )
        throw new Error(t("inspectionChanged"));
      if (
        selected?.generation &&
        selected.explorationGroup &&
        selected.status !== "running"
      ) {
        const previous = selected.generation;
        setInvalidated((current) => ({ ...current, [selected.id]: previous }));
      }
      if (selectedId)
        setIncluded((current) => {
          const next = { ...current };
          delete next[selectedId];
          return next;
        });
      setDrafts((current) =>
        current[draftKey] === draft ? { ...current, [draftKey]: "" } : current,
      );
      if (generation !== navigation.current) return;
      setSelectedId(response.detail.id);
      setLastStatus(response.detail.status);
      setDetailRevision((value) => value + 1);
    } catch (caught) {
      if (!controller.signal.aborted && generation === navigation.current)
        setError(
          caught instanceof Error ? caught.message : t("inspectionUnavailable"),
        );
    } finally {
      if (!controller.signal.aborted) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  const stop = async (id = selectedId) => {
    if (!id || busyRef.current) return;
    busyRef.current = true;
    abort.current?.abort();
    const controller = new AbortController();
    const generation = navigation.current;
    abort.current = controller;
    setBusy(true);
    setError(null);
    try {
      const response = await client.subagentAction(
        sessionId,
        { kind: "subagents", action: "cancel-btw", id },
        controller.signal,
        sessionPath,
      );
      if (controller.signal.aborted || generation !== navigation.current)
        return;
      if (
        response.sessionId !== sessionId ||
        response.sessionPath !== sessionPath ||
        response.detail.origin !== "btw" ||
        response.detail.id !== id
      )
        throw new Error(t("inspectionChanged"));
      if (selectedId) setLastStatus(response.detail.status);
      setDetailRevision((value) => value + 1);
    } catch (caught) {
      if (!controller.signal.aborted && generation === navigation.current)
        setError(
          caught instanceof Error ? caught.message : t("inspectionUnavailable"),
        );
    } finally {
      if (!controller.signal.aborted) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  return (
    <div className="side-conversation-body">
      {selectedId ? (
        <>
          <button
            type="button"
            className="workbar-back"
            onClick={() => selectConversation(null)}
          >
            <ArrowLeft aria-hidden="true" /> {t("backToSideConversations")}
          </button>
          <SubagentDetailView
            key={`${sessionId}:${selectedId}`}
            sessionId={sessionId}
            sessionPath={sessionPath}
            side
            id={selectedId}
            activity={selected}
            client={client}
            liveAvailable
            refreshRevision={detailRevision}
            fullView={false}
            readOnlyNote={false}
            onDetail={(detail) =>
              setIdentity({
                id: detail.id,
                cwd: detail.cwd,
                model: detail.model,
              })
            }
          />
        </>
      ) : (
        <div className="side-conversation-list" data-empty={items.length === 0}>
          <div className="side-conversation-intro">
            <MessageCirclePlus aria-hidden="true" />
            <h3>{t("sideConversation")}</h3>
            <p>{t("sideConversationDescription")}</p>
          </div>
          <ExploreComparison
            sessionPath={sessionPath}
            sessionId={sessionId}
            client={client}
            items={items}
            inspect={selectConversation}
            stop={stop}
            busy={busy}
            bring={onBringIntoChat}
            invalidated={invalidated}
            included={included}
            include={(key, value) =>
              setIncluded((current) => {
                const next = { ...current };
                if (value) next[key] = value;
                else delete next[key];
                return next;
              })
            }
          />
          {items.some((item) => !item.explorationGroup) && (
            <ul>
              {items
                .filter((item) => !item.explorationGroup)
                .map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => selectConversation(item.id)}
                    >
                      <span>
                        <strong>{item.title || item.id}</strong>
                        <small>{t(`subagentState_${item.status}`)}</small>
                      </span>
                      <ChevronRight aria-hidden="true" />
                    </button>
                  </li>
                ))}
            </ul>
          )}
        </div>
      )}
      <div className="explore-receipts">
        {receipts
          .filter((r) => r.failed.length)
          .map((receipt) => (
            <div key={receipt.id} role="status" className="workbar-error">
              {t("exploreReceipt", {
                group: receipt.id.slice(0, 8),
                started: receipt.started.map((s) => s.id).join(", ") || "—",
              })}
              {receipt.failed.map((failure) => (
                <div key={failure.index}>
                  {"ABC"[failure.index]} · {t("subagentState_error")} ·{" "}
                  {failure.error}
                </div>
              ))}
            </div>
          ))}
      </div>
      {error && (
        <p className="workbar-error" role="alert">
          {error}
        </p>
      )}
      <div className="composer-dock">
        <form
          className="composer composer-m02 side-conversation-composer"
          onSubmit={submit}
          aria-busy={busy}
        >
          {!selectedId && (
            <select
              className="side-conversation-mode"
              aria-label={t("sideMode")}
              value={mode}
              disabled={busy || (!selectedId && launching)}
              onChange={(e) => setMode(e.currentTarget.value)}
            >
              {!mode && (
                <option value="" disabled>
                  {t("chooseSideMode")}
                </option>
              )}
              <option value="fresh">{t("sideFresh")}</option>
              <option value="inherit">{t("sideInherit")}</option>
              {[2, 3].map((n) => (
                <option key={n} value={n}>
                  {t("exploreMode", { paths: n })}
                </option>
              ))}
            </select>
          )}
          <textarea
            rows={1}
            value={draft}
            disabled={busy || (!selectedId && launching)}
            aria-label={inputLabel}
            placeholder={inputLabel}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setDrafts((current) => ({
                ...current,
                [selectedId ?? ""]: value,
              }));
            }}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.altKey &&
                !event.ctrlKey &&
                !event.metaKey &&
                !event.defaultPrevented &&
                !event.nativeEvent.isComposing &&
                event.nativeEvent.keyCode !== 229
              ) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <div className="composer-toolbar">
            <div className="composer-toolbar-context">
              <Tooltip content={t("fileReference")} placement="below">
                <button
                  type="button"
                  className="composer-context-trigger icon-button"
                  aria-label={t("addContext")}
                  disabled={busy || (!selectedId && launching)}
                  onClick={() =>
                    setFileReferenceOwner({
                      key: selectedId ?? "",
                      generation: navigation.current,
                    })
                  }
                >
                  <Plus aria-hidden="true" />
                </button>
              </Tooltip>
              <span className="composer-workspace-label" title={workspace}>
                <Folder aria-hidden="true" /> {workspaceLabel}
              </span>
            </div>
            <div className="composer-toolbar-controls">
              <div className="model-picker-wrap">
                <ComplexSelector
                  key={selectedId ?? "new"}
                  className="model-selector model-picker"
                  label={`${t("model")}: ${modelName}`}
                  isLabelHidden
                  value={modelLabel ?? ""}
                  triggerLabel={
                    <span
                      className="model-thinking-label"
                      title={modelLabel || modelName}
                    >
                      <span className="model-picker-label">{modelName}</span>
                      {thinkingLevel && (
                        <span className="model-picker-thinking">
                          {thinkingLevel[0]!.toUpperCase() +
                            thinkingLevel.slice(1)}
                        </span>
                      )}
                    </span>
                  }
                  variant="ghost"
                  size="sm"
                  placement="above"
                  alignment="end"
                  isDisabled={!modelLabel}
                >
                  {() => (
                    <div className="side-conversation-model-details">
                      <strong>{modelName}</strong>
                      <code>{modelLabel}</code>
                      <p>
                        {t(
                          selectedId
                            ? "sideConversationModelFixed"
                            : "sideConversationModelInherited",
                        )}
                      </p>
                    </div>
                  )}
                </ComplexSelector>
              </div>
              {selectedId && status === "running" && (
                <Tooltip content={t("stop")}>
                  <button
                    type="button"
                    className="send-button"
                    aria-label={t("stop")}
                    disabled={busy || (!selectedId && launching)}
                    onClick={() => void stop()}
                  >
                    <Square aria-hidden="true" />
                  </button>
                </Tooltip>
              )}
              {(!selectedId ||
                status !== "running" ||
                Boolean(draft.trim())) && (
                <Tooltip content={submitLabel}>
                  <button
                    type="submit"
                    className="send-button"
                    disabled={
                      busy ||
                      !draft.trim() ||
                      (!selectedId && (!mode || launching))
                    }
                    aria-label={submitLabel}
                  >
                    <ArrowUp aria-hidden="true" />
                  </button>
                </Tooltip>
              )}
            </div>
          </div>
        </form>
      </div>
      <FileReferenceDialog
        open={fileReferenceOwner !== null}
        sessionId={sessionId}
        onClose={() => setFileReferenceOwner(null)}
        onInsert={(reference) => {
          if (
            !fileReferenceOwner ||
            fileReferenceOwner.generation !== navigation.current ||
            fileReferenceOwner.key !== (selectedId ?? "") ||
            busyRef.current
          )
            return t("fileReferenceDraftChanged");
          const key = fileReferenceOwner.key;
          setDrafts((current) => ({
            ...current,
            [key]: `${current[key] ?? ""}${current[key] ? "\n" : ""}${formatSourceReference(reference)}`,
          }));
        }}
      />
    </div>
  );
}

function TerminalPanel({
  sessionId,
  cwd,
  tabId,
  active,
  onConnectionChange,
}: {
  sessionId: string;
  cwd: string;
  tabId: string;
  active: boolean;
  onConnectionChange: (state: { id: string | null; pending: boolean }) => void;
}) {
  const { t } = useTranslation();
  const reading = useWorkbarReadingState();
  const host = useRef<HTMLDivElement>(null);
  const connectionChange = useRef(onConnectionChange);
  connectionChange.current = onConnectionChange;
  const focusIntent = useRef(true);
  const [Terminal, setTerminal] = useState<typeof InteractiveTerminal | null>(
    null,
  );
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let disposed = false;
    focusIntent.current = true;
    const preserveFocus = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      // The workbar may transfer focus to its selected tab after menu dismissal.
      // Any later move into chat, another tool, or an action cancels autofocus.
      if (
        !host.current?.contains(target) &&
        !target.matches(".workbar-tab[data-active] > button:first-child")
      )
        focusIntent.current = false;
    };
    document.addEventListener("focusin", preserveFocus);
    const id = reading?.terminals?.[tabId]?.id ?? null;
    connectionChange.current({ id, pending: true });
    void import("./InteractiveTerminal.tsx").then(
      (module) => {
        if (!disposed) setTerminal(() => module.InteractiveTerminal);
      },
      () => {
        if (disposed) return;
        setFailed(true);
        connectionChange.current({ id, pending: false });
      },
    );
    return () => {
      disposed = true;
      document.removeEventListener("focusin", preserveFocus);
    };
  }, [reading, tabId]);
  return (
    <div className="terminal-workspace" ref={host}>
      {Terminal ? (
        <Terminal
          sessionId={sessionId}
          cwd={cwd}
          tabId={tabId}
          active={active}
          canFocusOnMount={() => focusIntent.current}
          onConnectionChange={onConnectionChange}
        />
      ) : (
        <section className="interactive-terminal" aria-label={t("terminal")}>
          <div className="interactive-terminal-notice" aria-live="polite">
            <span className={failed ? "error" : undefined}>
              {t(failed ? "terminalLoadError" : "terminalConnecting")}
            </span>
            {failed && (
              <button
                type="button"
                className="terminal-reconnect-action"
                onClick={() => window.location.reload()}
              >
                <RefreshCw aria-hidden="true" />
                <span>{t("reloadPage")}</span>
              </button>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

interface PlanReadingState {
  source: string;
  hydrated?: {
    source: string;
    markdown: string;
    complete: boolean;
  } | null;
  evidenceOpen?: boolean;
  scrollTop?: number;
  selection?: {
    source: string;
    markdown: string;
    text: string;
  } | null;
}

function PlanPreviewPanel({
  plan,
  sessionId,
  sessionPath,
  canControl,
  isZh,
  active,
  savedState,
  onStateChange,
  onReferencePlan,
  onOpenInWorkbar,
}: {
  plan?: WorkbarPlanPreview;
  sessionId: string;
  sessionPath: string;
  canControl: boolean;
  isZh: boolean;
  active: boolean;
  savedState?: PlanReadingState;
  onStateChange?: (state: PlanReadingState) => void;
  onReferencePlan?: (reference: PlanTextReference) => void;
  onOpenInWorkbar?: (reference: string, parent?: string) => void;
}) {
  const { t } = useTranslation();
  const bodyRef = useRef<HTMLDivElement>(null);
  const textBody = useRef<HTMLDivElement>(null);
  const source = JSON.stringify([
    sessionId,
    sessionPath,
    plan?.id ?? "",
    plan?.entryId ?? "",
  ]);
  const initialState = savedState?.source === source ? savedState : undefined;
  const scrollTopRef = useRef(initialState?.scrollTop ?? 0);
  const [copied, setCopied] = useState<{
    source: string;
    markdown: string;
    status: "copiedMessage" | "copyFailed";
  } | null>(null);
  const [selection, setSelection] = useState<{
    source: string;
    markdown: string;
    text: string;
  } | null>(initialState?.selection ?? null);
  const [hydrated, setHydrated] = useState<{
    source: string;
    markdown: string;
    complete: boolean;
  } | null>(initialState?.hydrated ?? null);
  const [evidenceOpen, setEvidenceOpen] = useState(
    initialState?.evidenceOpen ?? false,
  );
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  useLayoutEffect(() => {
    if (!active || !bodyRef.current) return;
    bodyRef.current.scrollTop = scrollTopRef.current;
  }, [active]);

  useLayoutEffect(() => {
    onStateChange?.({
      source,
      hydrated: hydrated?.source === source ? hydrated : null,
      evidenceOpen,
      scrollTop: scrollTopRef.current,
      selection: selection?.source === source ? selection : null,
    });
  }, [evidenceOpen, hydrated, onStateChange, selection, source]);

  const restored = hydrated?.source === source ? hydrated : undefined;
  const fullPlan = restored?.complete ? restored.markdown : undefined;
  const displayedMarkdown =
    plan && !plan.truncated
      ? plan.markdown
      : (restored?.markdown ?? plan?.markdown ?? "");
  const isTruncated = Boolean(plan?.truncated && !restored?.complete);
  const isReady = restored?.complete
    ? true
    : plan?.ready !== false && !isTruncated;
  const copySource = useRef({ source, markdown: displayedMarkdown });
  copySource.current = { source, markdown: displayedMarkdown };

  if (!plan) {
    return (
      <div className="workbar-empty">
        <FileText aria-hidden="true" />
        <h3>{isZh ? "计划不可用" : "Plan unavailable"}</h3>
        <p>
          {isZh
            ? "未找到该计划内容，请从对话中的计划卡片重新打开。"
            : "This plan preview could not be found. Re-open it from the plan card."}
        </p>
      </div>
    );
  }

  const selectedText =
    selection?.source === source && selection.markdown === displayedMarkdown
      ? selection.text
      : undefined;
  const canReference = Boolean(
    canControl &&
      onReferencePlan &&
      (plan.entryId || plan.toolCallId || plan.id),
  );
  const captureSelection = () => {
    const selected = window.getSelection();
    const text = selected?.toString();
    setSelection(
      text &&
        textBody.current?.contains(selected?.anchorNode ?? null) &&
        textBody.current.contains(selected?.focusNode ?? null)
        ? {
            source,
            markdown: displayedMarkdown,
            text,
          }
        : null,
    );
  };
  const feedback =
    copied?.source === source && copied?.markdown === displayedMarkdown
      ? copied.status
      : null;
  const statusLabel = t(isReady ? "planCardReady" : "planCardResult");
  const copyLabel = t(isTruncated ? "planCardCopyPreview" : "planCardCopy");

  return (
    <section className="workbar-plan-preview" aria-label={plan.title}>
      <header className="workbar-plan-header">
        <div className="workbar-plan-title">
          <FileText aria-hidden="true" />
          <h2 title={plan.title}>{plan.title}</h2>
          <span className="workbar-plan-status">{statusLabel}</span>
        </div>
        <div className="workbar-plan-actions">
          {canReference && (
            <Tooltip content={t("planCardReferenceHint")} placement="below">
              <button
                type="button"
                className="workbar-plan-reference"
                disabled={!selectedText}
                aria-label={t("planCardReference")}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  if (!selectedText || !onReferencePlan) return;
                  onReferencePlan({
                    kind: "plan",
                    sessionId,
                    sessionPath,
                    entryId: plan.entryId,
                    toolCallId: plan.toolCallId ?? plan.id,
                    text: selectedText,
                  });
                }}
              >
                <MessageSquarePlus aria-hidden="true" />
                <span>{t("planCardReference")}</span>
              </button>
            </Tooltip>
          )}
          <Tooltip content={copyLabel} placement="below">
            <button
              type="button"
              className="icon-button"
              aria-label={copyLabel}
              onClick={() => {
                const targetSource = source;
                const targetMarkdown = displayedMarkdown;
                void copyText(targetMarkdown).then((ok) => {
                  if (
                    copySource.current.source !== targetSource ||
                    copySource.current.markdown !== targetMarkdown
                  )
                    return;
                  setCopied({
                    source: targetSource,
                    markdown: targetMarkdown,
                    status: ok ? "copiedMessage" : "copyFailed",
                  });
                  window.clearTimeout(copyTimer.current);
                  copyTimer.current = window.setTimeout(
                    () => setCopied(null),
                    1500,
                  );
                });
              }}
            >
              {feedback === "copiedMessage" ? (
                <Check aria-hidden="true" />
              ) : (
                <Clipboard aria-hidden="true" />
              )}
            </button>
          </Tooltip>
        </div>
      </header>
      <div
        ref={bodyRef}
        className="workbar-plan-body"
        onScroll={(event) => {
          scrollTopRef.current = event.currentTarget.scrollTop;
          onStateChange?.({
            source,
            hydrated: hydrated?.source === source ? hydrated : null,
            evidenceOpen,
            scrollTop: scrollTopRef.current,
            selection: selection?.source === source ? selection : null,
          });
        }}
      >
        <p className="workbar-plan-note">{t("planCardNotApproval")}</p>
        {isTruncated && (
          <p className="workbar-plan-note is-warning">
            {t("planCardTruncated")}
          </p>
        )}
        {feedback && (
          <p className="workbar-plan-feedback" role="status">
            {t(feedback)}
          </p>
        )}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: observes native text selection; the separate reference button owns interaction. */}
        <div
          ref={textBody}
          className="workbar-plan-text"
          onMouseUp={captureSelection}
          onKeyUp={captureSelection}
        >
          <MarkdownOutline text={displayedMarkdown}>
            {plan.truncated && plan.entryId ? (
              <FullMessageText
                key={source}
                preview={plan.markdown}
                sessionId={sessionId}
                sessionPath={sessionPath}
                entryId={plan.entryId}
                markdown
                purpose="plan"
                fullText={fullPlan}
                onProgress={(markdown) =>
                  setHydrated({ source, markdown, complete: false })
                }
                onComplete={(markdown) =>
                  setHydrated({ source, markdown, complete: true })
                }
              />
            ) : (
              <Markdown filePreview onOpenInWorkbar={onOpenInWorkbar}>
                {displayedMarkdown}
              </Markdown>
            )}
          </MarkdownOutline>
        </div>
        {plan.rawEvidence && (
          <details
            className="workbar-plan-evidence"
            open={evidenceOpen}
            onToggle={(event) => setEvidenceOpen(event.currentTarget.open)}
          >
            <summary>{t("planCardEvidence")}</summary>
            <pre className="tool-evidence">{plan.rawEvidence}</pre>
          </details>
        )}
      </div>
    </section>
  );
}

function TurnReviewTabBody({
  sessionId,
  sessionPath,
  cwd,
  promptEntryId,
  filePath,
  navigationRevision,
  active,
  canControl,
  readingState,
  onOpenFiles,
  onOpenFileInDock,
  onWorkspaceReview,
  onReferenceLine,
  onClose,
}: {
  sessionId: string;
  sessionPath: string;
  cwd: string;
  promptEntryId: string;
  filePath?: string;
  navigationRevision?: number;
  active: boolean;
  canControl: boolean;
  readingState: WorkbarReadingState;
  onOpenFiles: () => void;
  onOpenFileInDock: (path: string) => void;
  onWorkspaceReview: () => void;
  onReferenceLine?: (reference: DiffLineReference) => void;
  onClose: () => void;
}) {
  const [hasLoaded, setHasLoaded] = useState(false);
  const effectivePromptEntryId =
    active || hasLoaded ? promptEntryId : undefined;
  const savedReview = useTurnReview(
    sessionId,
    sessionPath,
    cwd,
    effectivePromptEntryId,
  );
  useEffect(() => {
    if (
      effectivePromptEntryId &&
      (savedReview.result?.ok || savedReview.error)
    ) {
      setHasLoaded(true);
    }
  }, [effectivePromptEntryId, savedReview.error, savedReview.result]);

  return (
    <WorkbarReadingContext.Provider value={readingState}>
      <ReviewPanel
        active={active}
        review={{
          ...savedReview,
          setSource: () => {
            onWorkspaceReview();
          },
        }}
        initialFilePath={filePath}
        navigationRevision={navigationRevision}
        readingScope={`turn:${promptEntryId}`}
        onOpenFiles={onOpenFiles}
        onOpenFileInDock={onOpenFileInDock}
        onReferenceLine={canControl ? onReferenceLine : undefined}
        onClose={onClose}
        embedded
      />
    </WorkbarReadingContext.Provider>
  );
}

interface DockMemory {
  dock: WorkbarDockState;
  plans: Record<string, WorkbarPlanPreview>;
  planStates: Record<string, PlanReadingState>;
  artifacts: Record<string, WorkbarArtifactPreview>;
  artifactReadings: Record<string, WorkbarReadingState>;
  turnReviews: Record<string, WorkbarTurnReviewTarget>;
  reviewReadings: Record<string, WorkbarReadingState>;
  workspaceReviewFilePath?: string;
  browserTitles: Record<string, string>;
  browserUrls: Record<string, string>;
}

const MAX_CONSUMED_EXTERNAL_REQUESTS = 200;
const dockMemoryByReading = new WeakMap<WorkbarReadingState, DockMemory>();
const consumedExternalRequestKeys = new Set<string>();

function useMediaMatch(query: string) {
  const [matches, setMatches] = useState(
    () => window.matchMedia?.(query).matches ?? false,
  );
  useEffect(() => {
    const media = window.matchMedia?.(query);
    if (!media) return;
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return matches;
}

export function WorkbarPanel({
  onBringIntoChat,
  visible,
  requestedTool,
  requestRevision,
  sessionId,
  sessionPath,
  cwd,
  snapshot,
  capabilities,
  review,
  reviewInitialFilePath,
  reviewTurn,
  onWorkspaceReview,
  conversationCollapsed,
  onRestoreConversation,
  onExpandReview,
  fullscreen,
  onToggleFullscreen,
  externalOpenRequest,
  onConsumeExternalRequest,
  onOpenFileTab,
  onOpenPlanTab,
  onOpenArtifactTab,
  onClose,
  onActiveToolChange,
  canControl = true,
  onActivateSession,
  readingState: cachedReading,
  onReferenceLine,
  onReferencePlan,
  onBrowserReady,
}: {
  onBringIntoChat?: (text: string) => void;
  visible: boolean;
  requestedTool: WorkbarTool;
  requestRevision: number;
  sessionId: string;
  sessionPath: string;
  cwd: string;
  snapshot?: WebSnapshot;
  capabilities: WebCapabilitySnapshot;
  review: GitReviewViewState;
  reviewInitialFilePath?: string;
  reviewTurn?: {
    promptEntryId: string;
    filePath?: string;
    turnLabel?: string;
    title?: string;
    revision: number;
  };
  onWorkspaceReview?: () => void;
  conversationCollapsed: boolean;
  onRestoreConversation: () => void;
  onExpandReview?: () => void;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  externalOpenRequest?: WorkbarExternalOpenRequest | null;
  onConsumeExternalRequest?: (revision: number) => void;
  onOpenFileTab?: (path: string, options?: { split?: boolean }) => void;
  onOpenPlanTab?: (
    plan: WorkbarPlanPreview,
    options?: { split?: boolean },
  ) => void;
  onOpenArtifactTab?: (
    artifact: WorkbarArtifactPreview,
    options?: { split?: boolean },
  ) => void;
  onClose: () => void;
  onActiveToolChange?: (tool: WorkbarTool | null) => void;
  canControl?: boolean;
  onActivateSession?: () => void;
  readingState?: WorkbarReadingState;
  onReferenceLine?: (reference: DiffLineReference) => void;
  onReferencePlan?: (reference: PlanTextReference) => void;
  onBrowserReady?: (
    open: ((url: string) => string | undefined) | undefined,
  ) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language?.toLowerCase().startsWith("zh");
  const fileOperations = useFileOperations();
  const localReading = useRef<WorkbarReadingState>({});
  const readingState = cachedReading ?? localReading.current;
  if (readingState.terminal && !readingState.terminals?.terminal) {
    (readingState.terminals ??= {}).terminal = readingState.terminal;
    readingState.terminal = undefined;
  }
  const savedDockMemory = dockMemoryByReading.get(readingState);
  const initialTargetTab: WorkbarTool | WorkbarTabId =
    requestedTool === "review" && reviewTurn?.promptEntryId
      ? makeReviewTabId(reviewTurn.promptEntryId)
      : requestedTool;
  const [dock, setDock] = useState<WorkbarDockState>(() => {
    if (savedDockMemory?.dock) {
      return readingState.requestRevision === requestRevision
        ? savedDockMemory.dock
        : openTabInDock(savedDockMemory.dock, initialTargetTab);
    }
    const baseTabs = readingState?.tabs
      ? readingState.requestRevision === requestRevision
        ? readingState.tabs
        : openWorkbarTool(readingState.tabs, initialTargetTab)
      : initialTargetTab === "launcher"
        ? initialWorkbarTabs("launcher")
        : {
            tabs: [initialTargetTab],
            active: initialTargetTab,
            launcherOpen: false,
            activationHistory: [initialTargetTab],
          };
    return dockFromTabsState(baseTabs);
  });
  const [planPreviews, setPlanPreviews] = useState<
    Record<string, WorkbarPlanPreview>
  >(() => savedDockMemory?.plans ?? {});
  const planStatesRef = useRef<Record<string, PlanReadingState>>(
    savedDockMemory?.planStates ?? {},
  );
  const [artifactPreviews, setArtifactPreviews] = useState<
    Record<string, WorkbarArtifactPreview>
  >(() => savedDockMemory?.artifacts ?? {});
  const artifactReadingsRef = useRef<Record<string, WorkbarReadingState>>(
    savedDockMemory?.artifactReadings ?? {},
  );
  const [turnReviews, setTurnReviews] = useState<
    Record<string, WorkbarTurnReviewTarget>
  >(() => ({
    ...(savedDockMemory?.turnReviews ?? {}),
    ...(reviewTurn?.promptEntryId
      ? { [reviewTurn.promptEntryId]: reviewTurn }
      : {}),
  }));
  const reviewReadingsRef = useRef<Record<string, WorkbarReadingState>>(
    savedDockMemory?.reviewReadings ?? {},
  );
  const [workspaceReviewFilePath, setWorkspaceReviewFilePath] = useState<
    string | undefined
  >(() => savedDockMemory?.workspaceReviewFilePath);
  const [browserTitles, setBrowserTitles] = useState<Record<string, string>>(
    () => savedDockMemory?.browserTitles ?? {},
  );
  const [browserUrls, setBrowserUrls] = useState<Record<string, string>>(
    () => savedDockMemory?.browserUrls ?? {},
  );
  const [localFullscreen, setLocalFullscreen] = useState(false);
  const mobileAutoFullscreen = useMediaMatch("(max-width: 767px)");
  const touch = useMediaMatch("(pointer: coarse)");
  // Dragging the split past its maximum keeps the sidebar and input in the grid.
  // Only explicit fullscreen or a phone-sized viewport should cover both.
  const isFullscreen = mobileAutoFullscreen || (fullscreen ?? localFullscreen);
  const restoreChat = conversationCollapsed && !isFullscreen;

  const tabs = useMemo(() => tabsStateFromDock(dock), [dock]);
  const allTabs = useMemo(() => allDockTabIds(dock), [dock]);
  const focusedPane =
    dock.panes.find((pane) => pane.id === dock.focusedPaneId) ?? dock.panes[0]!;

  const browserScope = JSON.stringify([sessionId, sessionPath]);
  const tabButtons = useRef(new Map<WorkbarTabId, HTMLButtonElement>());
  const [panesWidth, setPanesWidth] = useState<number | undefined>(undefined);
  const splitRatio = visiblePaneRatio(dock.splitRatio, panesWidth);
  const minRatio = visiblePaneRatio(0, panesWidth);
  const stripTargets = useRef(new WeakMap<HTMLElement, WorkbarTabId>());
  // Scroll only the strip, never a parent conversation or the document. Leave
  // both fade bands clear when there is room for the whole selected tab.
  useLayoutEffect(() => {
    void panesWidth;
    if (!visible) return;
    for (const pane of dock.panes) {
      if (!pane.active || pane.launcherOpen) continue;
      const tab = tabButtons.current.get(pane.active)?.parentElement;
      const strip = tab?.parentElement;
      if (!tab || !strip || !strip.clientWidth) continue;
      const previous = stripTargets.current.get(strip);
      stripTargets.current.set(strip, pane.active);
      const rect = tab.getBoundingClientRect();
      const start = rect.left - strip.getBoundingClientRect().left;
      const room = strip.clientWidth - rect.width;
      const inset = Math.max(0, Math.min(24, (room - 1) / 2));
      const offset =
        start < inset ? start - inset : Math.max(0, start + inset - room);
      if (Math.abs(offset) < 0.5 && previous === pane.active) continue;
      const left = Math.max(
        0,
        Math.min(
          strip.scrollWidth - strip.clientWidth,
          strip.scrollLeft + offset,
        ),
      );
      if (previous && previous !== pane.active && strip.scrollTo) {
        strip.scrollTo({
          left,
          behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)")
            ?.matches
            ? "instant"
            : "smooth",
        });
      } else {
        strip.scrollLeft = left;
      }
    }
  }, [dock, panesWidth, visible]);
  const openToolsButton = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const panesGrid = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const grid = panesGrid.current;
    if (!visible || !grid) return;
    // A vertical mouse wheel can reach hidden tabs. Leave horizontal gestures,
    // zoom gestures and the ends of the strip to the browser.
    const wheel = (event: WheelEvent) => {
      if (
        event.defaultPrevented ||
        event.deltaX ||
        !event.deltaY ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const strip =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>(".workbar-tabs")
          : null;
      if (!strip || strip.scrollWidth <= strip.clientWidth) return;
      const unit =
        event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? strip.clientWidth
            : 1;
      const before = strip.scrollLeft;
      strip.scrollLeft += event.deltaY * unit;
      if (before !== strip.scrollLeft) event.preventDefault();
    };
    grid.addEventListener("wheel", wheel, { passive: false });
    return () => grid.removeEventListener("wheel", wheel);
  }, [visible]);
  const canSplitHere = canSplitDockWidth(panesWidth);
  const splitDragActive = useRef(false);
  const [splittingDrag, setSplittingDrag] = useState(false);
  const reviewNavRevisionRef = useRef(0);
  const [reviewNavRevisions, setReviewNavRevisions] = useState<
    Record<string, number>
  >({});
  const dockRef = useRef(dock);
  dockRef.current = dock;
  const browserOpenersRef = useRef(
    new Map<string, (url: string) => string | undefined>(),
  );
  const browserReadyCallbacksRef = useRef(
    new Map<
      string,
      (open: ((url: string) => string | undefined) | undefined) => void
    >(),
  );
  const onBrowserReadyRef = useRef(onBrowserReady);
  onBrowserReadyRef.current = onBrowserReady;
  const hadBrowserOpenerRef = useRef(false);
  const openActiveBrowser = useCallback((targetUrl: string) => {
    const currentDock = dockRef.current;
    const focused =
      currentDock.panes.find((p) => p.id === currentDock.focusedPaneId) ??
      currentDock.panes[0];
    const focusedTab =
      focused && !focused.launcherOpen ? focused.active : undefined;
    if (focusedTab) {
      const opener = browserOpenersRef.current.get(focusedTab);
      if (opener) return opener(targetUrl);
    }
    for (const pane of currentDock.panes) {
      if (!pane.launcherOpen && pane.active) {
        const opener = browserOpenersRef.current.get(pane.active);
        if (opener) return opener(targetUrl);
      }
    }
    const fallback = browserOpenersRef.current.values().next().value;
    return fallback?.(targetUrl);
  }, []);
  const getBrowserTabReadyHandler = useCallback(
    (tabId: string) => {
      let handler = browserReadyCallbacksRef.current.get(tabId);
      if (!handler) {
        handler = (open) => {
          if (open) browserOpenersRef.current.set(tabId, open);
          else browserOpenersRef.current.delete(tabId);
          const hasAny = browserOpenersRef.current.size > 0;
          if (hasAny !== hadBrowserOpenerRef.current) {
            hadBrowserOpenerRef.current = hasAny;
            onBrowserReadyRef.current?.(hasAny ? openActiveBrowser : undefined);
          }
        };
        browserReadyCallbacksRef.current.set(tabId, handler);
      }
      return handler;
    },
    [openActiveBrowser],
  );
  useEffect(() => {
    if (browserOpenersRef.current.size > 0) {
      hadBrowserOpenerRef.current = true;
      onBrowserReady?.(openActiveBrowser);
    }
  }, [onBrowserReady, openActiveBrowser]);
  useEffect(() => {
    const el = panesGrid.current;
    if (!visible || !el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const width = el.getBoundingClientRect().width;
      setPanesWidth(width > 0 ? width : undefined);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);
  useEffect(() => {
    if (!visible) return;
    const clampFloats = () => setDock((current) => clampDockFloats(current));
    clampFloats();
    window.addEventListener("resize", clampFloats);
    return () => window.removeEventListener("resize", clampFloats);
  }, [visible]);
  const floatDrag = useRef<{
    tabId: WorkbarTabId;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const fileOpeners = useRef(new Map<WorkbarTabId, WeakRef<HTMLElement>>());
  const tabFocus = useRef<{
    tool: WorkbarTabId | null;
    opener?: HTMLElement;
    origin?: Element | null;
    scope: string;
  } | null>(null);
  const client = useMemo(() => new WebClient(), []);
  const [terminalConnections, setTerminalConnections] = useState<
    Record<string, { id: string | null; pending: boolean }>
  >({});
  const [closingTerminals, setClosingTerminals] = useState<WorkbarTabId[]>([]);
  const closeInFlight = useRef(new Set<WorkbarTabId>());
  const closeGeneration = useRef(0);
  useEffect(
    () => () => {
      closeGeneration.current++;
    },
    [],
  );
  const [browserLimitError, setBrowserLimitError] = useState(false);
  const [terminalError, setTerminalError] = useState<string | null>(null);
  const [renamingTerminal, setRenamingTerminal] = useState<WorkbarTabId | null>(
    null,
  );
  const [terminalName, setTerminalName] = useState("");
  const [terminalTitles, setTerminalTitles] = useState<Record<string, string>>(
    () =>
      Object.fromEntries(
        Object.entries(readingState.terminals ?? {}).flatMap(([id, value]) =>
          value.title ? [[id, value.title]] : [],
        ),
      ),
  );
  const terminalLabel = (id: WorkbarTabId) =>
    terminalTitles[id] ??
    (id === "terminal"
      ? t("terminal")
      : `${t("terminal")} ${allTabs.filter((tab) => workbarTabKind(tab) === "terminal").indexOf(id) + 1}`);

  useLayoutEffect(() => {
    const requested = tabFocus.current;
    const owner =
      (requested?.tool ? findTabPane(dock, requested.tool) : undefined) ??
      focusedPane;
    if (
      !requested ||
      requested.scope !== browserScope ||
      !visible ||
      (requested.tool
        ? owner.launcherOpen || owner.active !== requested.tool
        : !owner.launcherOpen)
    ) {
      tabFocus.current = null;
      return;
    }
    // A dock update can cancel this frame before the new file is painted.
    // Keep the initial focus owner across retries. A newer interaction inside
    // the panel takes precedence over this deferred tab focus.
    requested.origin ??= document.activeElement;
    const frame = requestAnimationFrame(() => {
      if (tabFocus.current !== requested) return;
      tabFocus.current = null;
      const active = document.activeElement;
      // The launcher briefly moves focus from its trigger into the closing
      // menu. Both belong to this request, unlike a newly focused control.
      const inLauncher = document
        .getElementById(
          openToolsButton.current?.getAttribute("aria-controls") ?? "",
        )
        ?.contains(active);
      if (
        active !== document.body &&
        active !== requested.origin &&
        !inLauncher
      )
        return;
      // Closing a preview from inside it returns to the invoking transcript
      // link. A tab-strip close still focuses its surviving neighbour.
      const opener = requested.opener;
      if (
        opener?.isConnected &&
        !opener.closest("[inert], [hidden]") &&
        opener.checkVisibility({ visibilityProperty: true }) &&
        (active === document.body || panel.current?.contains(active))
      ) {
        opener.focus({ preventScroll: true });
        return;
      }
      const target = requested.tool
        ? tabButtons.current.get(requested.tool)
        : dock.panes.length > 1
          ? panel.current?.querySelector<HTMLButtonElement>(
              '.workbar-pane[data-focused="true"] .workbar-launcher button',
            )
          : openToolsButton.current;
      if (!target?.isConnected || target.closest("[hidden], [inert]")) return;
      if (
        active !== document.body &&
        !target.closest(".workbar-panel")?.contains(active) &&
        !inLauncher
      )
        return;
      target.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [dock, focusedPane, browserScope, visible]);

  const anyBrowserActive =
    visible &&
    canControl &&
    (dock.panes.some(
      (pane) =>
        !pane.launcherOpen &&
        pane.active !== null &&
        workbarTabKind(pane.active) === "browser",
    ) ||
      dock.floats.some((item) => workbarTabKind(item.tabId) === "browser"));
  const anyBrowserOpen = allTabs.some((id) => workbarTabKind(id) === "browser");
  const [retainedBrowser, setRetainedBrowser] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (anyBrowserActive) setRetainedBrowser(browserScope);
    else if (
      !visible ||
      !canControl ||
      !anyBrowserOpen ||
      retainedBrowser !== browserScope
    )
      setRetainedBrowser(null);
  }, [
    anyBrowserActive,
    anyBrowserOpen,
    browserScope,
    visible,
    canControl,
    retainedBrowser,
  ]);

  useLayoutEffect(() => {
    if (readingState) {
      readingState.tabs = tabs;
      readingState.requestRevision = requestRevision;
      dockMemoryByReading.set(readingState, {
        dock,
        plans: planPreviews,
        planStates: planStatesRef.current,
        artifacts: artifactPreviews,
        artifactReadings: artifactReadingsRef.current,
        turnReviews,
        reviewReadings: reviewReadingsRef.current,
        workspaceReviewFilePath,
        browserTitles,
        browserUrls,
      });
    }
  }, [
    readingState,
    tabs,
    requestRevision,
    dock,
    planPreviews,
    artifactPreviews,
    turnReviews,
    workspaceReviewFilePath,
    browserTitles,
    browserUrls,
  ]);

  const savedChatScrollRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!visible || !mobileAutoFullscreen) return;
    const conversation = document.querySelector<HTMLElement>(".conversation");
    if (conversation) savedChatScrollRef.current = conversation.scrollTop;
  }, [visible, mobileAutoFullscreen]);

  const handleClose = useCallback(() => {
    const savedScroll = savedChatScrollRef.current;
    savedChatScrollRef.current = null;
    onClose();
    if (mobileAutoFullscreen) {
      requestAnimationFrame(() => {
        const conversation =
          document.querySelector<HTMLElement>(".conversation");
        if (conversation && savedScroll !== null) {
          conversation.scrollTop = savedScroll;
        }
        const active = document.activeElement;
        if (
          !active ||
          active === document.body ||
          panel.current?.contains(active)
        ) {
          document
            .querySelector<HTMLElement>(
              ".composer [data-composer-input], .composer textarea",
            )
            ?.focus({ preventScroll: true });
        }
      });
    }
  }, [mobileAutoFullscreen, onClose]);

  const handledRequest = useRef(requestRevision);
  const reviewTurnKey = reviewTurn
    ? JSON.stringify([
        reviewTurn.promptEntryId,
        reviewTurn.filePath,
        reviewTurn.turnLabel,
        reviewTurn.title,
        reviewTurn.revision,
      ])
    : null;
  const handledReviewTurn = useRef(reviewTurnKey);
  useEffect(() => {
    onActiveToolChange?.(
      visible
        ? focusedPane.launcherOpen
          ? "launcher"
          : focusedPane.active
            ? workbarTabTool(focusedPane.active)
            : null
        : null,
    );
    return () => onActiveToolChange?.(null);
  }, [
    visible,
    focusedPane.launcherOpen,
    focusedPane.active,
    onActiveToolChange,
  ]);

  useEffect(() => {
    if (handledRequest.current === requestRevision) return;
    handledRequest.current = requestRevision;
    if (requestedTool === "review" && reviewTurn?.promptEntryId) return;
    setDock((current) => openTabInDock(current, requestedTool));
  }, [requestRevision, requestedTool, reviewTurn?.promptEntryId]);

  const openFileTab = useCallback(
    (
      filePath: string,
      options?: { paneId?: string; split?: boolean; notify?: boolean },
    ) => {
      const tabId = makeFileTabId(filePath);
      tabFocus.current = { tool: tabId, scope: browserScope };
      setDock((current) =>
        openTabInDock(current, tabId, {
          paneId: options?.paneId,
          split: options?.split,
        }),
      );
      if (options?.notify !== false) {
        onOpenFileTab?.(filePath, { split: options?.split });
      }
    },
    [browserScope, onOpenFileTab],
  );

  const openPlanTab = useCallback(
    (
      plan: WorkbarPlanPreview,
      options?: { paneId?: string; split?: boolean; notify?: boolean },
    ) => {
      const tabId = makePlanTabId(plan.id);
      setPlanPreviews((current) => ({ ...current, [plan.id]: plan }));
      tabFocus.current = { tool: tabId, scope: browserScope };
      setDock((current) =>
        openTabInDock(current, tabId, {
          paneId: options?.paneId,
          split: options?.split,
        }),
      );
      if (options?.notify !== false) {
        onOpenPlanTab?.(plan, { split: options?.split });
      }
    },
    [browserScope, onOpenPlanTab],
  );

  const openArtifactTab = useCallback(
    (
      artifact: WorkbarArtifactPreview,
      options?: { paneId?: string; split?: boolean; notify?: boolean },
    ) => {
      const key = artifact.id || artifact.path;
      const tabId = makeArtifactTabId(key);
      setArtifactPreviews((current) => ({ ...current, [key]: artifact }));
      tabFocus.current = { tool: tabId, scope: browserScope };
      setDock((current) =>
        openTabInDock(current, tabId, {
          paneId: options?.paneId,
          split: options?.split,
        }),
      );
      if (options?.notify !== false) {
        onOpenArtifactTab?.(artifact, { split: options?.split });
      }
    },
    [browserScope, onOpenArtifactTab],
  );

  const openReviewTab = useCallback(
    (
      target?: Partial<WorkbarTurnReviewTarget>,
      options?: { paneId?: string; split?: boolean },
    ) => {
      const promptEntryId = target?.promptEntryId;
      const tabId = makeReviewTabId(promptEntryId);
      if (promptEntryId) {
        setTurnReviews((current) => ({
          ...current,
          [promptEntryId]: {
            ...current[promptEntryId],
            ...target,
            promptEntryId,
          },
        }));
      } else if (target?.filePath !== undefined) {
        setWorkspaceReviewFilePath(target.filePath);
      }
      if (target?.filePath !== undefined) {
        reviewNavRevisionRef.current += 1;
        const nextNavRev = reviewNavRevisionRef.current;
        setReviewNavRevisions((current) => ({
          ...current,
          [tabId]: nextNavRev,
        }));
      }
      tabFocus.current = { tool: tabId, scope: browserScope };
      setDock((current) =>
        openTabInDock(current, tabId, {
          paneId: options?.paneId,
          split: options?.split,
        }),
      );
    },
    [browserScope],
  );

  useEffect(() => {
    if (!reviewTurn || handledReviewTurn.current === reviewTurnKey) return;
    handledReviewTurn.current = reviewTurnKey;
    openReviewTab(reviewTurn);
  }, [openReviewTab, reviewTurn, reviewTurnKey]);

  const select = useCallback(
    (
      tool: WorkbarTool,
      paneId?: string,
      split = false,
      initialUrl?: string,
      newPage = false,
    ) => {
      let tab: WorkbarTool | WorkbarTabId = tool;
      if (
        tool === "terminal" &&
        allTabs.some((id) => workbarTabKind(id) === "terminal")
      ) {
        tab = `terminal:${crypto.randomUUID()}`;
      } else if (tool === "browser" && (initialUrl || split || newPage)) {
        const page = nextBrowserTab(allTabs);
        if (!page) {
          setBrowserLimitError(true);
          return;
        }
        tab = page;
      }
      if (tab !== "launcher")
        tabFocus.current = { tool: tab, scope: browserScope };
      if (tab.startsWith("terminal:")) {
        const number =
          Math.max(
            1,
            ...Object.values(terminalTitles).map(
              (title) => Number(title.match(/\s(\d+)$/u)?.[1]) || 0,
            ),
          ) + 1;
        const title = `${t("terminal")} ${number}`;
        setTerminalTitles((current) => ({ ...current, [tab]: title }));
        (readingState.terminals ??= {})[tab] = {
          viewport: 0,
          atBottom: true,
          title,
        };
      }
      if (
        initialUrl &&
        tab !== "launcher" &&
        workbarTabKind(tab) === "browser"
      ) {
        setBrowserUrls((current) => ({ ...current, [tab]: initialUrl }));
      }
      setDock((current) => openTabInDock(current, tab, { paneId, split }));
    },
    [allTabs, browserScope, readingState, t, terminalTitles],
  );

  useEffect(() => {
    if (!externalOpenRequest) return;
    if (
      !sessionId ||
      !sessionPath ||
      externalOpenRequest.sessionId !== sessionId ||
      externalOpenRequest.sessionPath !== sessionPath
    ) {
      return;
    }
    const requestKey = externalOpenRequest.requestId
      ? `${sessionId}:${sessionPath}:${externalOpenRequest.requestId}:${externalOpenRequest.revision}`
      : `${sessionId}:${sessionPath}:${externalOpenRequest.revision}`;
    if (consumedExternalRequestKeys.has(requestKey)) return;
    consumedExternalRequestKeys.add(requestKey);
    while (consumedExternalRequestKeys.size > MAX_CONSUMED_EXTERNAL_REQUESTS) {
      const oldest = consumedExternalRequestKeys.values().next().value;
      if (oldest === undefined) break;
      consumedExternalRequestKeys.delete(oldest);
    }
    const split = externalOpenRequest.pane === "split";
    if (externalOpenRequest.kind === "file" && externalOpenRequest.path) {
      const tabId = makeFileTabId(externalOpenRequest.path);
      if (externalOpenRequest.opener)
        fileOpeners.current.set(tabId, new WeakRef(externalOpenRequest.opener));
      else fileOpeners.current.delete(tabId);
      openFileTab(externalOpenRequest.path, { split, notify: false });
    } else if (externalOpenRequest.kind === "plan" && externalOpenRequest.id) {
      openPlanTab(
        {
          id: externalOpenRequest.id,
          title: externalOpenRequest.title ?? (isZh ? "计划" : "Plan"),
          markdown: externalOpenRequest.markdown ?? "",
          entryId: externalOpenRequest.entryId,
          toolCallId: externalOpenRequest.toolCallId,
          truncated: externalOpenRequest.truncated,
          ready: externalOpenRequest.ready,
          rawEvidence: externalOpenRequest.rawEvidence,
        },
        { split, notify: false },
      );
    } else if (
      externalOpenRequest.kind === "artifact" &&
      (externalOpenRequest.path || externalOpenRequest.id)
    ) {
      openArtifactTab(
        {
          id: externalOpenRequest.id,
          path: externalOpenRequest.path ?? externalOpenRequest.id ?? "",
          title: externalOpenRequest.title,
        },
        { split, notify: false },
      );
    } else if (externalOpenRequest.kind === "review") {
      openReviewTab(
        {
          promptEntryId: externalOpenRequest.promptEntryId,
          filePath: externalOpenRequest.filePath ?? externalOpenRequest.path,
          turnLabel: externalOpenRequest.turnLabel,
          title: externalOpenRequest.title,
          revision: externalOpenRequest.revision,
        },
        { split },
      );
    } else if (externalOpenRequest.kind === "browser") {
      select("browser", undefined, split, externalOpenRequest.url);
    } else if (externalOpenRequest.kind === "terminal") {
      select("terminal", undefined, split);
    } else if (
      externalOpenRequest.kind === "tool" &&
      externalOpenRequest.tool
    ) {
      select(externalOpenRequest.tool, undefined, split);
    }
    onConsumeExternalRequest?.(externalOpenRequest.revision);
  }, [
    externalOpenRequest,
    isZh,
    onConsumeExternalRequest,
    openArtifactTab,
    openFileTab,
    openPlanTab,
    openReviewTab,
    select,
    sessionId,
    sessionPath,
  ]);

  const closeTab = async (tool: WorkbarTabId, focusOwner: HTMLElement) => {
    const generation = closeGeneration.current;
    const returnFocus = focusOwner.contains(document.activeElement);
    if (workbarTabKind(tool) === "terminal" && canControl) {
      if (closeInFlight.current.has(tool) || terminalConnections[tool]?.pending)
        return;
      const id =
        terminalConnections[tool]?.id ?? readingState.terminals?.[tool]?.id;
      if (id) {
        closeInFlight.current.add(tool);
        setClosingTerminals((current) => [...current, tool]);
        setTerminalError(null);
        try {
          await client.closeInteractiveTerminal(sessionId, id);
        } catch (error) {
          if (generation === closeGeneration.current)
            setTerminalError(
              error instanceof Error ? error.message : t("terminalError"),
            );
          return;
        } finally {
          if (generation === closeGeneration.current) {
            closeInFlight.current.delete(tool);
            setClosingTerminals((current) =>
              current.filter((item) => item !== tool),
            );
          }
        }
        if (generation !== closeGeneration.current) return;
      }
    }
    if (workbarTabKind(tool) === "browser") {
      setBrowserLimitError(false);
      const reading = readingState.browser;
      if (reading) {
        const id = browserReadingIdForTab(tool);
        reading.tabs = reading.tabs.filter((tab) => tab.id !== id);
        delete reading.pages[id];
      }
      const withoutClosed = (current: Record<string, string>) => {
        const next = { ...current };
        delete next[tool];
        return next;
      };
      setBrowserTitles(withoutClosed);
      setBrowserUrls(withoutClosed);
    }
    if (workbarTabKind(tool) === "terminal" && readingState.terminals)
      delete readingState.terminals[tool];
    const opener =
      focusOwner === panel.current
        ? fileOpeners.current.get(tool)?.deref()
        : undefined;
    fileOpeners.current.delete(tool);
    setDock((current) => {
      const next = closeTabInDock(current, tool);
      const nextFocused =
        next.panes.find((pane) => pane.id === next.focusedPaneId) ??
        next.panes[0];
      if (
        focusOwner.contains(document.activeElement) ||
        (returnFocus && document.activeElement === document.body)
      )
        tabFocus.current = {
          opener,
          tool: nextFocused?.launcherOpen
            ? null
            : (nextFocused?.active ?? null),
          scope: browserScope,
        };
      return next;
    });
  };

  const activeTool = focusedPane.active
    ? workbarTabTool(focusedPane.active)
    : null;
  const activeLabel = focusedPane.launcherOpen
    ? "openTools"
    : (launcherTools.find((tool) => tool.kind === activeTool)?.title ??
      "openTools");
  useLayerDismissal({
    isActive: visible,
    onDismiss: () => {
      if (focusedPane.launcherOpen && focusedPane.active) {
        tabFocus.current = { tool: focusedPane.active, scope: browserScope };
        setDock((current) => dismissDockLauncher(current, focusedPane.id));
      } else handleClose();
    },
    getContainer: () => panel.current,
    isPresent: () => panel.current?.contains(document.activeElement) ?? false,
  });

  const tabMeta = (
    tabId: WorkbarTabId,
  ): {
    kind: ReturnType<typeof workbarTabKind>;
    Icon: typeof FileText;
    label: string;
    tooltip: string;
    badge?: string;
    badgeKind?: "turn" | "workspace" | "file" | "artifact";
    reviewScope?: "turn" | "workspace";
  } => {
    const kind = workbarTabKind(tabId);
    if (kind === "file") {
      const filePath = parseFileTabId(tabId) ?? "";
      return {
        kind,
        Icon: FileText,
        label: fileTabBasename(filePath),
        tooltip: `${filePath} · ${isZh ? "当前文件" : "Current File"}`,
        badge: isZh ? "当前文件" : "File",
        badgeKind: "file",
      };
    }
    if (kind === "plan") {
      const planId = parsePlanTabId(tabId) ?? "";
      const title = planPreviews[planId]?.title || (isZh ? "计划" : "Plan");
      return {
        kind,
        Icon: FileText,
        label: title,
        tooltip: title,
      };
    }
    if (kind === "artifact") {
      const ref = parseArtifactTabId(tabId) ?? "";
      const meta = artifactPreviews[ref];
      const path = artifactDisplayPath(meta?.path ?? ref);
      const label = meta?.title || fileTabBasename(path);
      return {
        kind,
        Icon: FileCode2,
        label,
        tooltip: `${path} · ${isZh ? "当前文件" : "Current File"}`,
        badge: isZh ? "产物" : "Artifact",
        badgeKind: "artifact",
      };
    }
    if (kind === "review") {
      const promptEntryId = parseReviewTabId(tabId);
      if (promptEntryId) {
        const meta = turnReviews[promptEntryId];
        const label =
          meta?.turnLabel ||
          meta?.title ||
          (meta?.filePath
            ? fileTabBasename(meta.filePath)
            : t("turnChangesReview"));
        return {
          kind,
          Icon: FileDiff,
          label,
          tooltip: `${t("turnChangesReview")} · ${meta?.turnLabel || promptEntryId}${meta?.filePath ? ` · ${meta.filePath}` : ""}`,
          badge: isZh ? "回合 Diff" : "Turn Diff",
          badgeKind: "turn",
          reviewScope: "turn",
        };
      }
      const label = t("changeEvidence");
      return {
        kind,
        Icon: FileDiff,
        label,
        tooltip: `${label} · ${isZh ? "工作区 Git Diff" : "Git Workspace Diff"}`,
        badge: isZh ? "Git Diff" : "Git",
        badgeKind: "workspace",
        reviewScope: "workspace",
      };
    }
    if (kind === "terminal") {
      const label = terminalLabel(tabId);
      return {
        kind,
        Icon: SquareTerminal,
        label,
        tooltip: `${label} · ${t("renameTerminal")}`,
      };
    }
    if (kind === "browser") {
      const browserLabel =
        tabId === "browser"
          ? t("browser")
          : browserTitles[tabId] ||
            `${t("browser")} ${allTabs.filter((tab) => workbarTabKind(tab) === "browser").indexOf(tabId) + 1}`;
      const browserTooltip =
        tabId === "browser" && browserTitles[tabId]
          ? `${t("browser")} · ${browserTitles[tabId]}`
          : browserLabel;
      return {
        kind,
        Icon: Globe2,
        label: browserLabel,
        tooltip: browserTooltip,
      };
    }
    const definition = launcherTools.find((item) => item.kind === kind)!;
    const label = t(definition.title);
    return {
      kind,
      Icon: definition.icon,
      label,
      tooltip: label,
    };
  };

  const renderTabBody = (
    tabId: WorkbarTabId,
    tabActive: boolean,
    paneId?: string,
  ) => {
    const kind = workbarTabKind(tabId);
    if (kind === "terminal") {
      if (!visible || !canControl) {
        return !canControl ? (
          <div className="workbar-empty">
            <p>{t("toolsRequireCurrentSession")}</p>
            {onActivateSession && (
              <button
                type="button"
                className="secondary"
                onClick={onActivateSession}
              >
                {t("activateViewedSession")}
              </button>
            )}
          </div>
        ) : null;
      }
      return (
        <TerminalPanel
          sessionId={sessionId}
          cwd={cwd}
          tabId={tabId}
          active={tabActive}
          onConnectionChange={(state) =>
            setTerminalConnections((current) => ({
              ...current,
              [tabId]: state,
            }))
          }
        />
      );
    }

    if (kind === "browser") {
      if (!canControl) {
        return (
          <div className="workbar-empty">
            <p>{t("toolsRequireCurrentSession")}</p>
            {onActivateSession && (
              <button
                type="button"
                className="secondary"
                onClick={onActivateSession}
              >
                {t("activateViewedSession")}
              </button>
            )}
          </div>
        );
      }
      if (!visible || (!tabActive && retainedBrowser !== browserScope)) {
        return null;
      }
      return (
        <BrowserPanel
          key={`${browserScope}:${tabId}`}
          tabId={tabId}
          initialUrl={browserUrls[tabId]}
          active={visible && tabActive}
          onReady={getBrowserTabReadyHandler(tabId)}
          onNewTab={(url) =>
            select("browser", findTabPane(dock, tabId)?.id, false, url, true)
          }
          tabLimitReached={!nextBrowserTab(allTabs)}
          onTitleChange={(title) =>
            setBrowserTitles((current) =>
              current[tabId] === title
                ? current
                : { ...current, [tabId]: title },
            )
          }
        />
      );
    }

    if (kind === "file") {
      const filePath = parseFileTabId(tabId) ?? "";
      return (
        <FilesPanel
          operations={fileOperations}
          key={`${sessionId}:${sessionPath}:${cwd}:${tabId}`}
          sessionId={sessionId}
          sessionPath={sessionPath}
          cwd={cwd}
          active={visible && tabActive}
          canWrite={canControl}
          filePath={filePath}
          onOpenFileTab={(path) => openFileTab(path, { paneId })}
          onCloseFileTab={() => {
            if (panel.current) void closeTab(tabId, panel.current);
          }}
        />
      );
    }

    if (kind === "plan") {
      const planId = parsePlanTabId(tabId) ?? "";
      const openPlanReferenceInWorkbar = (reference: string) =>
        openArtifactTab({ path: reference }, { paneId });
      return (
        <ArtifactContext.Provider
          value={{
            open: openPlanReferenceInWorkbar,
            sessionId,
            disabled: false,
          }}
        >
          <PlanPreviewPanel
            plan={planPreviews[planId]}
            sessionId={sessionId}
            sessionPath={sessionPath}
            canControl={canControl}
            isZh={isZh}
            active={visible && tabActive}
            savedState={planStatesRef.current[tabId]}
            onStateChange={(next) => {
              planStatesRef.current[tabId] = next;
            }}
            onReferencePlan={onReferencePlan}
            onOpenInWorkbar={openPlanReferenceInWorkbar}
          />
        </ArtifactContext.Provider>
      );
    }

    if (kind === "artifact") {
      const ref = parseArtifactTabId(tabId) ?? "";
      const meta = artifactPreviews[ref];
      const artifactReading = (artifactReadingsRef.current[tabId] ??= {});
      return (
        <div className="workbar-artifact-preview">
          <WorkbarReadingContext.Provider value={artifactReading}>
            <ArtifactProvider
              sessionId={sessionId}
              sessionPath={sessionPath}
              embedded
              active={visible && tabActive}
              initialReference={meta?.path ?? ref}
              persistReading
              showCloseButton={false}
            />
          </WorkbarReadingContext.Provider>
        </div>
      );
    }

    if (kind === "review") {
      const promptEntryId = parseReviewTabId(tabId);
      if (promptEntryId) {
        const turnTarget = turnReviews[promptEntryId];
        const reviewReading = (reviewReadingsRef.current[tabId] ??= {});
        return (
          <TurnReviewTabBody
            key={`${sessionId}:${sessionPath}:${tabId}`}
            sessionId={sessionId}
            sessionPath={sessionPath}
            cwd={cwd}
            promptEntryId={promptEntryId}
            filePath={turnTarget?.filePath}
            navigationRevision={reviewNavRevisions[tabId]}
            active={visible && tabActive}
            canControl={canControl}
            readingState={reviewReading}
            onOpenFiles={() => select("files", paneId)}
            onOpenFileInDock={(path) => openFileTab(path, { paneId })}
            onWorkspaceReview={() => {
              review.setSource?.("unstaged");
              onWorkspaceReview?.();
              select("review", paneId);
            }}
            onReferenceLine={onReferenceLine}
            onClose={() => setDock((current) => closeTabInDock(current, tabId))}
          />
        );
      }
      return (
        <ReviewPanel
          key={review.source ?? "workspace"}
          active={visible && tabActive}
          review={review}
          initialFilePath={workspaceReviewFilePath ?? reviewInitialFilePath}
          navigationRevision={reviewNavRevisions[tabId]}
          readingScope={`workspace:${review.source ?? "unstaged"}`}
          onOpenFiles={() => select("files", paneId)}
          onOpenFileInDock={(path) => openFileTab(path, { paneId })}
          onReferenceLine={canControl ? onReferenceLine : undefined}
          onClose={() => setDock((current) => closeTabInDock(current, tabId))}
          embedded
        />
      );
    }

    if (!visible || !tabActive) return null;

    if (!canControl && kind === "side-conversation") {
      return (
        <div className="workbar-empty">
          <p>{t("toolsRequireCurrentSession")}</p>
          {onActivateSession && (
            <button
              type="button"
              className="secondary"
              onClick={onActivateSession}
            >
              {t("activateViewedSession")}
            </button>
          )}
        </div>
      );
    }

    if (kind === "side-conversation") {
      return (
        <SideConversationPanel
          key={JSON.stringify([sessionId, sessionPath])}
          onBringIntoChat={onBringIntoChat}
          sessionPath={sessionPath}
          sessionId={sessionId}
          cwd={cwd}
          snapshot={snapshot}
          activity={capabilities.subagents}
        />
      );
    }

    if (kind === "sources") {
      return (
        <SourcesPanel
          sessionId={sessionId}
          path={sessionPath}
          revision={
            snapshot?.selectedSession?.history?.leafEntryId ?? undefined
          }
        />
      );
    }

    return (
      <FilesPanel
        operations={fileOperations}
        key={JSON.stringify([sessionId, sessionPath, cwd])}
        sessionId={sessionId}
        sessionPath={sessionPath}
        cwd={cwd}
        active
        canWrite={canControl}
        onOpenFileTab={(path) => openFileTab(path, { paneId })}
      />
    );
  };

  const handleToggleFullscreen = () => {
    if (mobileAutoFullscreen) {
      handleClose();
      return;
    }
    if (onToggleFullscreen) {
      onToggleFullscreen();
      return;
    }
    if (conversationCollapsed) {
      onRestoreConversation();
      setLocalFullscreen(false);
      requestAnimationFrame(() =>
        document
          .querySelector<HTMLElement>(
            ".composer [data-composer-input], .composer textarea",
          )
          ?.focus({ preventScroll: true }),
      );
      return;
    }
    setLocalFullscreen((current) => {
      const next = !current;
      if (next && onExpandReview && fullscreen === undefined) {
        // Keep internal viewport fullscreen independent of centerCollapsed unless controlled.
      }
      return next;
    });
  };

  const fullscreenLabel = restoreChat
    ? t("workbarBackToChat")
    : isFullscreen
      ? isZh
        ? "退出全屏"
        : "Exit fullscreen"
      : isZh
        ? "全屏"
        : "Fullscreen";

  const renderPane = (pane: DockPaneState, paneIndex: number) => {
    const isRightmost = paneIndex === dock.panes.length - 1;
    const isFocused = dock.focusedPaneId === pane.id;
    const otherPane = dock.panes.find((item) => item.id !== pane.id);
    const activeTabInPane = pane.active;
    const paneWidth = panesWidth
      ? panesWidth *
        (otherPane ? (paneIndex === 0 ? splitRatio : 1 - splitRatio) : 1)
      : Infinity;
    // Leave one full tab visible alongside three or six actions. Touch
    // targets take 44px instead of 24px, plus the gaps and strip padding.
    const compactActions =
      otherPane &&
      (touch
        ? paneWidth < (isRightmost ? 375 : 240)
        : isRightmost && paneWidth < 256);
    const collapseInMenu =
      touch && isRightmost && !!otherPane && paneWidth < 240;
    const narrowTouch = touch && paneWidth < (otherPane ? 195 : 412);

    return (
      <section
        key={pane.id}
        className="workbar-pane"
        data-pane-id={pane.id}
        data-narrow-touch={narrowTouch || undefined}
        data-focused={isFocused || undefined}
        onFocusCapture={() =>
          setDock((current) => focusDockPane(current, pane.id))
        }
      >
        <header className="workbar-tabbar">
          <div
            className="workbar-tabs"
            role="toolbar"
            aria-label={
              paneIndex === 0
                ? t("openTools")
                : `${t("openTools")} ${paneIndex + 1}`
            }
          >
            {pane.tabs.length === 0 && (
              <span className="workbar-tab-placeholder">
                <Compass aria-hidden="true" /> {t("workbarStart")}
              </span>
            )}
            {pane.tabs.map((tool, index) => {
              const {
                kind,
                Icon,
                label,
                tooltip,
                badge,
                badgeKind,
                reviewScope,
              } = tabMeta(tool);
              const active = !pane.launcherOpen && pane.active === tool;
              const renameTerminal = () => {
                if (kind !== "terminal") return;
                setTerminalName(label);
                setRenamingTerminal(tool);
              };
              return (
                <Fragment key={tool}>
                  {index > 0 && (
                    <div className="workbar-tab-slot" aria-hidden="true" />
                  )}
                  <div
                    className="workbar-tab"
                    data-active={active || undefined}
                    data-kind={kind}
                    data-review-scope={reviewScope}
                  >
                    <button
                      type="button"
                      ref={(button) => {
                        if (button) tabButtons.current.set(tool, button);
                        else tabButtons.current.delete(tool);
                      }}
                      aria-pressed={active}
                      title={tooltip}
                      onMouseDown={(event) => {
                        if (event.button === 1) event.preventDefault();
                      }}
                      onAuxClick={(event) => {
                        if (event.button !== 1) return;
                        event.preventDefault();
                        if (
                          kind === "terminal" &&
                          canControl &&
                          (closingTerminals.includes(tool) ||
                            terminalConnections[tool]?.pending !== false)
                        ) {
                          return;
                        }
                        void closeTab(tool, event.currentTarget);
                      }}
                      onDoubleClick={renameTerminal}
                      onContextMenu={(event) => {
                        if (kind === "terminal") {
                          event.preventDefault();
                          renameTerminal();
                        }
                      }}
                      onKeyDown={(event) => {
                        if (
                          kind === "browser" &&
                          event.key === "Delete" &&
                          !event.altKey &&
                          !event.ctrlKey &&
                          !event.metaKey &&
                          !event.shiftKey
                        ) {
                          event.preventDefault();
                          if (!event.repeat)
                            void closeTab(tool, event.currentTarget);
                          return;
                        }
                        if (kind === "terminal" && event.key === "F2") {
                          event.preventDefault();
                          renameTerminal();
                          return;
                        }
                        if (
                          pane.tabs.length > 1 &&
                          !event.altKey &&
                          !event.ctrlKey &&
                          !event.metaKey
                        ) {
                          const targetIndex =
                            event.key === "ArrowLeft"
                              ? (index - 1 + pane.tabs.length) %
                                pane.tabs.length
                              : event.key === "ArrowRight"
                                ? (index + 1) % pane.tabs.length
                                : event.key === "Home"
                                  ? 0
                                  : event.key === "End"
                                    ? pane.tabs.length - 1
                                    : -1;
                          if (targetIndex >= 0) {
                            const nextTab = pane.tabs[targetIndex]!;
                            event.preventDefault();
                            tabFocus.current = {
                              tool: nextTab,
                              scope: browserScope,
                            };
                            setDock((current) =>
                              activateTabInDock(current, pane.id, nextTab),
                            );
                          }
                        }
                      }}
                      onClick={() =>
                        setDock((current) =>
                          activateTabInDock(current, pane.id, tool),
                        )
                      }
                    >
                      <Icon aria-hidden="true" />
                      <span>{label}</span>
                      {badge && (
                        <small
                          className="workbar-tab-badge"
                          data-badge-kind={badgeKind}
                          aria-hidden="true"
                        >
                          {badge}
                        </small>
                      )}
                    </button>
                    <Tooltip
                      content={
                        kind === "terminal" && canControl
                          ? t("workbarEndTerminal", { name: label })
                          : `${t("close")} ${label}`
                      }
                      placement="below"
                    >
                      <button
                        type="button"
                        className="workbar-tab-close"
                        aria-label={
                          kind === "terminal" && canControl
                            ? t("workbarEndTerminal", { name: label })
                            : `${t("close")} ${label}`
                        }
                        disabled={
                          kind === "terminal" &&
                          canControl &&
                          (closingTerminals.includes(tool) ||
                            terminalConnections[tool]?.pending !== false)
                        }
                        onClick={(event) =>
                          void closeTab(tool, event.currentTarget)
                        }
                      >
                        <X aria-hidden="true" />
                      </button>
                    </Tooltip>
                  </div>
                </Fragment>
              );
            })}
          </div>
          <div className="workbar-tabbar-actions">
            {compactActions && (
              <DropdownMenu
                button={{
                  className: "icon-button workbar-pane-menu",
                  icon: <Ellipsis aria-hidden="true" />,
                  label: isZh ? "分区选项" : "Pane options",
                  "aria-label": isZh ? "分区选项" : "Pane options",
                  isIconOnly: true,
                  variant: "ghost",
                }}
                items={[
                  ...(activeTabInPane && !pane.launcherOpen
                    ? [
                        {
                          id: "move",
                          label:
                            paneIndex === 0
                              ? isZh
                                ? "移至右侧分区"
                                : "Move to right pane"
                              : isZh
                                ? "移至左侧分区"
                                : "Move to left pane",
                          icon: <ArrowLeftRight />,
                          onClick: () =>
                            setDock((current) =>
                              moveTabToPane(
                                current,
                                activeTabInPane,
                                otherPane.id,
                              ),
                            ),
                        },
                        {
                          id: "float",
                          label: isZh ? "浮动标签" : "Float tab",
                          icon: <PictureInPicture2 />,
                          onClick: () =>
                            setDock((current) =>
                              floatTabInDock(current, activeTabInPane),
                            ),
                        },
                      ]
                    : []),
                  {
                    id: "merge",
                    label: isZh ? "合并分区" : "Merge panes",
                    icon: <Columns2 />,
                    onClick: () => setDock((current) => unsplitDock(current)),
                  },
                  {
                    id: "fullscreen",
                    label: fullscreenLabel,
                    icon:
                      isFullscreen || restoreChat ? (
                        <Minimize2 />
                      ) : (
                        <Maximize2 />
                      ),
                    onClick: handleToggleFullscreen,
                  },
                  ...(collapseInMenu
                    ? [
                        {
                          id: "collapse",
                          label: t("workbarCollapseTools"),
                          icon: <PanelRightClose />,
                          onClick: handleClose,
                        },
                      ]
                    : []),
                ]}
                alignment="end"
                hasChevron={false}
              />
            )}
            {!compactActions && activeTabInPane && !pane.launcherOpen && (
              <>
                {otherPane && (
                  <Tooltip
                    content={
                      paneIndex === 0
                        ? isZh
                          ? "移至右侧分区"
                          : "Move to right pane"
                        : isZh
                          ? "移至左侧分区"
                          : "Move to left pane"
                    }
                    placement="below"
                  >
                    <button
                      type="button"
                      className="icon-button workbar-move-tab"
                      aria-label={
                        paneIndex === 0
                          ? isZh
                            ? "移至右侧分区"
                            : "Move to right pane"
                          : isZh
                            ? "移至左侧分区"
                            : "Move to left pane"
                      }
                      onClick={() =>
                        setDock((current) =>
                          moveTabToPane(current, activeTabInPane, otherPane.id),
                        )
                      }
                    >
                      <ArrowLeftRight aria-hidden="true" />
                    </button>
                  </Tooltip>
                )}
                <Tooltip
                  content={isZh ? "浮动标签" : "Float tab"}
                  placement="below"
                >
                  <button
                    type="button"
                    className="icon-button workbar-float-toggle"
                    aria-label={isZh ? "浮动标签" : "Float tab"}
                    onClick={() =>
                      setDock((current) =>
                        floatTabInDock(current, activeTabInPane),
                      )
                    }
                  >
                    <PictureInPicture2 aria-hidden="true" />
                  </button>
                </Tooltip>
              </>
            )}
            {dock.panes.length < 2 && pane.tabs.length > 0 && (
              <Tooltip
                content={isZh ? "向右分屏" : "Split pane"}
                placement="below"
              >
                <button
                  type="button"
                  className="icon-button workbar-split-toggle"
                  aria-label={isZh ? "向右分屏" : "Split pane"}
                  disabled={!canSplitHere}
                  onClick={() => {
                    tabFocus.current = { tool: null, scope: browserScope };
                    setDock((current) =>
                      splitDockPane(current, pane.id, undefined, panesWidth),
                    );
                  }}
                >
                  <Columns2 aria-hidden="true" />
                </button>
              </Tooltip>
            )}
            {!compactActions && dock.panes.length === 2 && paneIndex === 1 && (
              <Tooltip
                content={isZh ? "合并分区" : "Merge panes"}
                placement="below"
              >
                <button
                  type="button"
                  className="icon-button workbar-unsplit-toggle"
                  aria-label={isZh ? "合并分区" : "Merge panes"}
                  aria-pressed="true"
                  onClick={() => setDock((current) => unsplitDock(current))}
                >
                  <Columns2 aria-hidden="true" />
                </button>
              </Tooltip>
            )}
            <DropdownMenu
              className="workbar-tool-picker"
              button={{
                ...(paneIndex === 0 ? { ref: openToolsButton } : {}),
                className: "icon-button workbar-add-tab",
                icon: <Plus aria-hidden="true" />,
                label: t("openTools"),
                isIconOnly: true,
                variant: "ghost",
                "aria-label": t("openTools"),
                tooltip: t("openTools"),
              }}
              onOpenChange={(open: boolean) => {
                if (open) return;
                tabFocus.current ??= {
                  tool: pane.active,
                  scope: browserScope,
                };
                setDock((current) => dismissDockLauncher(current, pane.id));
              }}
              items={launcherTools.map((tool) => ({
                id: tool.kind,
                icon: <tool.icon aria-hidden="true" />,
                label: t(
                  tool.kind === "terminal" ? "workbarNewTerminal" : tool.title,
                ),
                description: t(tool.description),
                onClick: () => select(tool.kind, pane.id),
              }))}
              menuWidth="min(300px, calc(100vw - 24px))"
              alignment="end"
              hasChevron={false}
            />
            {isRightmost && !collapseInMenu && (
              <>
                {!compactActions && (
                  <Tooltip content={fullscreenLabel} placement="below">
                    <button
                      type="button"
                      className="icon-button workbar-fullscreen-toggle"
                      aria-label={fullscreenLabel}
                      aria-pressed={restoreChat ? undefined : isFullscreen}
                      onClick={handleToggleFullscreen}
                    >
                      {isFullscreen || restoreChat ? (
                        <Minimize2 aria-hidden="true" />
                      ) : (
                        <Maximize2 aria-hidden="true" />
                      )}
                    </button>
                  </Tooltip>
                )}
                <Tooltip content={t("workbarCollapseTools")} placement="below">
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={t("workbarCollapseTools")}
                    onClick={handleClose}
                  >
                    <PanelRightClose aria-hidden="true" />
                  </button>
                </Tooltip>
              </>
            )}
          </div>
        </header>
        <div className="workbar-panels">
          <div className="workbar-tool-panel" hidden={!pane.launcherOpen}>
            <WorkbarLauncher onSelect={(tool) => select(tool, pane.id)} />
          </div>
          {pane.tabs.map((tool) => {
            const kind = workbarTabKind(tool);
            const tabActive = !pane.launcherOpen && pane.active === tool;
            return (
              <div
                className="workbar-tool-panel"
                data-tool={kind}
                data-tab={tool}
                hidden={!tabActive}
                inert={!tabActive || !visible}
                key={tool}
              >
                {renderTabBody(tool, tabActive, pane.id)}
              </div>
            );
          })}
        </div>
      </section>
    );
  };

  return (
    <WorkbarReadingContext.Provider value={readingState}>
      <LayerDepthProvider>
        <aside
          ref={panel}
          className="workbar-panel"
          hidden={!visible}
          data-fullscreen={isFullscreen || undefined}
          data-auto-fullscreen={mobileAutoFullscreen || undefined}
          data-split={dock.panes.length === 2 || undefined}
          data-splitting={splittingDrag || undefined}
          aria-label={t(activeLabel ?? "openTools")}
        >
          {browserLimitError && (
            <p className="error" role="alert">
              {t("browserTabLimit", { count: MAX_BROWSER_TABS })}
            </p>
          )}
          {terminalError && (
            <p className="error" role="alert">
              {terminalError}
            </p>
          )}
          <div
            ref={panesGrid}
            className="workbar-panes-grid"
            style={
              dock.panes.length === 2
                ? ({
                    gridTemplateColumns: `minmax(0, ${splitRatio}fr) 0px minmax(0, ${1 - splitRatio}fr)`,
                  } as CSSProperties)
                : undefined
            }
          >
            {renderPane(dock.panes[0]!, 0)}
            {dock.panes.length === 2 && dock.panes[1] && (
              <>
                <hr
                  className="workbar-split-divider"
                  aria-orientation="vertical"
                  aria-label={isZh ? "调整分屏比例" : "Resize split panes"}
                  aria-valuemin={Math.round(minRatio * 100)}
                  aria-valuemax={Math.round((1 - minRatio) * 100)}
                  aria-valuenow={Math.round(splitRatio * 100)}
                  tabIndex={0}
                  onKeyDown={(event) => {
                    const step = 0.05;
                    const next =
                      event.key === "ArrowLeft"
                        ? splitRatio - step
                        : event.key === "ArrowRight"
                          ? splitRatio + step
                          : event.key === "Home"
                            ? 0.2
                            : event.key === "End"
                              ? 0.8
                              : undefined;
                    if (next === undefined) return;
                    event.preventDefault();
                    setDock((current) =>
                      resizeDockSplit(
                        current,
                        visiblePaneRatio(next, panesWidth),
                      ),
                    );
                  }}
                  onPointerDown={(event) => {
                    if (event.button !== 0) return;
                    event.preventDefault();
                    event.currentTarget.setPointerCapture(event.pointerId);
                    splitDragActive.current = true;
                    setSplittingDrag(true);
                  }}
                  onPointerMove={(event) => {
                    if (!splitDragActive.current || !panesGrid.current) return;
                    const rect = panesGrid.current.getBoundingClientRect();
                    if (rect.width <= 0) return;
                    const ratio = visiblePaneRatio(
                      (event.clientX - rect.left) / rect.width,
                      rect.width,
                    );
                    setDock((current) => resizeDockSplit(current, ratio));
                  }}
                  onPointerUp={(event) => {
                    if (
                      event.currentTarget.hasPointerCapture(event.pointerId)
                    ) {
                      event.currentTarget.releasePointerCapture(
                        event.pointerId,
                      );
                    }
                  }}
                  onLostPointerCapture={() => {
                    splitDragActive.current = false;
                    setSplittingDrag(false);
                  }}
                />
                {renderPane(dock.panes[1], 1)}
              </>
            )}
          </div>
          {visible &&
            dock.floats.map((floatItem) => {
              const { kind, Icon, label, tooltip } = tabMeta(floatItem.tabId);
              return (
                <section
                  key={`float:${floatItem.tabId}`}
                  className="workbar-float-window"
                  data-tool={kind}
                  data-tab={floatItem.tabId}
                  aria-label={label}
                  style={{
                    left: `${floatItem.x}px`,
                    top: `${floatItem.y}px`,
                    width: `min(${floatItem.width}px, calc(100vw - 24px))`,
                    height: `min(${floatItem.height}px, calc(100dvh - 24px))`,
                  }}
                >
                  <header
                    className="workbar-float-header"
                    onPointerDown={(event) => {
                      if (
                        event.button !== 0 ||
                        (event.target instanceof Element &&
                          event.target.closest("button"))
                      )
                        return;
                      event.preventDefault();
                      event.currentTarget.setPointerCapture(event.pointerId);
                      floatDrag.current = {
                        tabId: floatItem.tabId,
                        startX: event.clientX,
                        startY: event.clientY,
                        originX: floatItem.x,
                        originY: floatItem.y,
                      };
                    }}
                    onPointerMove={(event) => {
                      const drag = floatDrag.current;
                      if (!drag || drag.tabId !== floatItem.tabId) return;
                      const nextX = drag.originX + event.clientX - drag.startX;
                      const nextY = drag.originY + event.clientY - drag.startY;
                      setDock((current) =>
                        moveDockFloat(current, floatItem.tabId, nextX, nextY, {
                          width: window.innerWidth,
                          height: window.innerHeight,
                        }),
                      );
                    }}
                    onPointerUp={(event) => {
                      if (
                        event.currentTarget.hasPointerCapture(event.pointerId)
                      ) {
                        event.currentTarget.releasePointerCapture(
                          event.pointerId,
                        );
                      }
                    }}
                    onLostPointerCapture={() => {
                      floatDrag.current = null;
                    }}
                  >
                    <div className="workbar-float-title" title={tooltip}>
                      <Icon aria-hidden="true" />
                      <span>{label}</span>
                    </div>
                    <div className="workbar-float-actions">
                      <Tooltip
                        content={isZh ? "停靠回工作台" : "Restore to dock"}
                        placement="below"
                      >
                        <button
                          type="button"
                          className="icon-button workbar-float-dock"
                          aria-label={isZh ? "停靠回工作台" : "Restore to dock"}
                          onClick={() =>
                            setDock((current) =>
                              unfloatTabInDock(current, floatItem.tabId),
                            )
                          }
                        >
                          <PanelRight aria-hidden="true" />
                        </button>
                      </Tooltip>
                      <Tooltip
                        content={`${t("close")} ${label}`}
                        placement="below"
                      >
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`${t("close")} ${label}`}
                          onClick={(event) =>
                            void closeTab(floatItem.tabId, event.currentTarget)
                          }
                        >
                          <X aria-hidden="true" />
                        </button>
                      </Tooltip>
                    </div>
                  </header>
                  <div className="workbar-float-body">
                    {renderTabBody(floatItem.tabId, true)}
                  </div>
                </section>
              );
            })}
          <Dialog
            isOpen={renamingTerminal !== null}
            purpose="form"
            aria-label={t("renameTerminal")}
            onOpenChange={(open: boolean) => {
              if (!open) setRenamingTerminal(null);
            }}
          >
            <form
              className="openpi-dialog"
              onSubmit={(event) => {
                event.preventDefault();
                const title = terminalName.trim();
                if (!renamingTerminal || !title) return;
                setTerminalTitles((current) => ({
                  ...current,
                  [renamingTerminal]: title,
                }));
                const saved = (readingState.terminals ??= {})[renamingTerminal];
                readingState.terminals[renamingTerminal] = {
                  ...(saved ?? { viewport: 0, atBottom: true }),
                  title,
                };
                setRenamingTerminal(null);
              }}
            >
              <strong>{t("renameTerminal")}</strong>
              <input
                aria-label={t("terminalName")}
                value={terminalName}
                maxLength={80}
                onChange={(event) => setTerminalName(event.target.value)}
              />
              <div className="dialog-actions">
                <button type="button" onClick={() => setRenamingTerminal(null)}>
                  {t("cancel")}
                </button>
                <button type="submit" disabled={!terminalName.trim()}>
                  {t("save")}
                </button>
              </div>
            </form>
          </Dialog>
        </aside>
      </LayerDepthProvider>
    </WorkbarReadingContext.Provider>
  );
}
