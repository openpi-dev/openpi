import { TurnUndoPreview } from "./TurnUndoPreview.tsx";
import type { UndoSelection } from "../../../../protocol/turn-undo.ts";
import {
  reviewStatuses,
  type WebReviewRun,
  type WebFileVerification,
} from "../../../../protocol/review-verification.ts";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { HStack, VStack } from "@astryxdesign/core/Layout";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { Text } from "@astryxdesign/core/Text";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import {
  ArrowLeft,
  ExternalLink,
  FileCode2,
  FileDiff,
  GitBranch,
  Plus,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  useId,
} from "react";
import { useTranslation } from "react-i18next";
import type {
  WebGitReviewBranches,
  WebGitReviewFile,
  WebGitReviewResult,
  WebGitReviewSnapshot,
  WebGitReviewSource,
} from "../../../../protocol/types.ts";
import { useWorkbarReadingState } from "../workbar/workbar-reading-state.ts";
import { DiffCodePreview, type DiffLineReference } from "./DiffCodePreview.tsx";
import { ReviewBasePicker } from "./ReviewBasePicker.tsx";
import type { ReviewCheckpoints } from "./review-checkpoints.ts";
import { incrementalDiff } from "./incremental-diff.ts";
import { ReviewFileTree } from "./ReviewFileTree.tsx";

function RunDetails({ run }: { run: WebReviewRun }) {
  const { t } = useTranslation();
  return (
    <div className="review-run">
      <span>
        {run.completedAt &&
          new Date(run.completedAt).toLocaleTimeString() + " · "}
        {t(`reviewScope_${run.scope}`)} · {run.kind} · {run.outcome}
        {run.truncated
          ? " · " + t("reviewTruncated")
          : run.incomplete && " · " + t("reviewReason_execution")}
      </span>
      <code>{run.command}</code>
      {run.commandModified && <small>{t("reviewModified")}</small>}
      <span>
        exit {run.exitCode ?? t("reviewUnknown")} ·{" "}
        {run.termination ?? t("reviewUnknown")}
        {run.counts && " · " + t("reviewCounts", { ...run.counts })}
      </span>
      {run.failure && (
        <span>
          {run.failure.kind}{" "}
          {run.failure.fingerprint && "fingerprint " + run.failure.fingerprint}{" "}
          {run.failure.summary}
        </span>
      )}
    </div>
  );
}

const FILE_PAGE_SIZE = 20;
const VIEWED_FILE_LIMIT = 200;
const REVIEW_SKELETON_ROWS = [0, 1, 2, 3] as const;

function fileName(path: string) {
  return path.split(/[\\/]/u).at(-1) || path;
}

function failureLabel(
  result: Extract<WebGitReviewResult, { ok: false }> | null,
  t: (key: string) => string,
) {
  if (!result) return null;
  if (result.reason === "not_git_repository")
    return t("gitReviewNotRepository");
  if (result.reason === "unborn_repository") return t("gitReviewUnborn");
  if (result.reason === "baseline_unavailable")
    return t("gitReviewBaselineUnavailable");
  if (result.reason === "base_branch_unavailable")
    return t("gitReviewBaseUnavailable");
  if (result.reason === "invalid_base_branch") return t("gitReviewBaseInvalid");
  return t("gitReviewFailed");
}

const noSubscription = () => () => {};
const noVersion = () => 0;
const reasonLabels = {
  missing: "Missing",
  evicted: "Evicted",
  pending: "Pending",
  scope: "Scope",
  binary: "Binary",
  too_large: "TooLarge",
  deleted: "Path",
  renamed: "Path",
  unsupported_source: "Unsupported",
  unsafe_path: "Path",
  concurrent_change: "Changed",
  incomplete: "Incomplete",
  response_limit: "Incomplete",
} as const;

export interface GitReviewViewState {
  workspace?: string;
  readCheckpointFile?: GitReviewViewState["readFile"];
  checkpoints?: ReviewCheckpoints;
  historical?: boolean;
  undo?: UndoSelection;
  loadMore?: () => Promise<void>;
  result: WebGitReviewResult | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  source?: WebGitReviewSource;
  setSource?: (source: WebGitReviewSource) => void;
  baseRef?: string;
  setBaseRef?: (ref: string) => void;
  readFile?: (
    path: string,
    signal: AbortSignal,
    expectedRevision: string,
  ) => Promise<WebGitReviewFile | undefined>;
}

export function ReviewPanel({
  review,
  initialFilePath,
  navigationRevision,
  onClose,
  onOpenTools,
  embedded = false,
  active = true,
  onOpenFiles,
  onOpenFileInDock,
  readingScope,
  onReferenceLine,
}: {
  review: GitReviewViewState;
  initialFilePath?: string;
  navigationRevision?: number;
  onClose: () => void;
  onOpenTools?: () => void;
  embedded?: boolean;
  active?: boolean;
  onOpenFiles?: () => void;
  onOpenFileInDock?: (path: string) => void;
  readingScope?: string;
  onReferenceLine?: (reference: DiffLineReference) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language?.toLowerCase().startsWith("zh");
  const reading = useWorkbarReadingState();
  // Workbar's exact Session key owns this component. Retain only branch
  // choices during a base switch so its focused trigger survives loading;
  // previous comparison contents still clear at the existing scope seam.
  const branchChoices = useRef<WebGitReviewBranches | undefined>(undefined);
  if (review.result?.branches) branchChoices.current = review.result.branches;
  else if (review.result && !review.loading) branchChoices.current = undefined;
  const branches =
    review.result?.branches ??
    (review.loading ? branchChoices.current : undefined);
  const comparisonScope = readingScope ?? review.source ?? "unstaged";
  const scope =
    review.workspace === undefined
      ? `${comparisonScope}:${review.baseRef ?? ""}`
      : `${comparisonScope}:${JSON.stringify([review.baseRef, review.workspace])}`;
  const savedReading =
    reading?.review?.scope === scope ? reading.review : undefined;
  const previousScope = useRef(scope);
  const previousNavigation = useRef(
    JSON.stringify([scope, initialFilePath, navigationRevision]),
  );
  const panel = useRef<HTMLElement>(null);
  const [wide, setWide] = useState(false);
  const [collapsedDirectories, setCollapsedDirectories] = useState<
    ReadonlySet<string>
  >(new Set(savedReading?.collapsedDirectories));
  useEffect(() => {
    const element = panel.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWide(entry.contentRect.width >= 720);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const listCloseButton = useRef<HTMLButtonElement>(null);
  const listBody = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLElement>(null);
  const pendingFocus = useRef<{ path: string | null } | null>(null);
  const wasActive = useRef(false);
  const listScrollTop = useRef<number | null>(savedReading?.listScroll ?? null);
  const returnFocusPath = useRef<string | null>(null);
  const requestedList = useRef(savedReading?.selected === null);
  const [visibleFiles, setVisibleFiles] = useState(
    savedReading?.visibleFiles ?? FILE_PAGE_SIZE,
  );
  const [query, setQuery] = useState(savedReading?.query ?? "");
  const [pinnedSnapshot, setPinnedSnapshot] =
    useState<WebGitReviewSnapshot | null>(null);
  const [selectedPath, setSelectedPath] = useState(
    savedReading ? savedReading.selected : (initialFilePath ?? null),
  );
  // Operator reading memory only: opening a diff is not a viewed decision.
  // Workbar owns the exact Session; this one bounded record adds scope and
  // displayed-summary identity so new evidence cannot inherit old marks.
  const [expanded, setExpanded] = useState<string>();
  const [needsReview, setNeedsReview] = useState(new Set<string>());
  const [viewedState, setViewedState] = useState<{
    scope: string;
    revision: string;
    paths: ReadonlySet<string>;
    edits: ReadonlyMap<string, string>;
  } | null>(() =>
    savedReading?.viewed
      ? {
          scope,
          revision: savedReading.viewed.revision,
          edits: new Map(
            savedReading.viewed.edits?.slice(0, VIEWED_FILE_LIMIT),
          ),
          paths: new Set(savedReading.viewed.paths.slice(0, VIEWED_FILE_LIMIT)),
        }
      : null,
  );
  const restoreScroll = useRef(
    savedReading
      ? { list: savedReading.listScroll, preview: savedReading.previewScroll }
      : null,
  );
  useLayoutEffect(() => {
    if (reading)
      reading.review = {
        source: review.source ?? "unstaged",
        baseRef: review.baseRef,
        scope,
        selected: selectedPath,
        query,
        collapsedDirectories: [...collapsedDirectories],
        visibleFiles,
        listScroll:
          reading.review?.scope === scope ? reading.review.listScroll : 0,
        previewScroll:
          reading.review?.scope === scope ? reading.review.previewScroll : 0,
        viewed:
          viewedState?.scope === scope
            ? {
                revision: viewedState.revision,
                ...(viewedState.edits.size
                  ? { edits: [...viewedState.edits] }
                  : {}),
                paths: [...viewedState.paths].slice(0, VIEWED_FILE_LIMIT),
              }
            : undefined,
      };
  }, [
    reading,
    review.source,
    review.baseRef,
    scope,
    selectedPath,
    query,
    collapsedDirectories,
    visibleFiles,
    viewedState,
  ]);
  const [loadedFile, setLoadedFile] = useState<{
    source: WebGitReviewSource;
    revision: string;
    file: WebGitReviewFile;
  } | null>(null);
  const [fileError, setFileError] = useState<{
    source: WebGitReviewSource;
    path: string;
    revision: string;
    message: string;
  } | null>(null);
  const [fileRetry, setFileRetry] = useState(0);
  const [narrow, setNarrow] = useState(
    () => window.matchMedia?.("(max-width: 767px)").matches ?? false,
  );
  useEffect(() => {
    const media = window.matchMedia?.("(max-width: 767px)");
    if (!media) return;
    const update = () => setNarrow(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  useLayoutEffect(() => {
    const scopeChanged = previousScope.current !== scope;
    const nextNav = JSON.stringify([
      scope,
      initialFilePath,
      navigationRevision,
    ]);
    const navChanged = previousNavigation.current !== nextNav;
    if (!scopeChanged && !navChanged) return;
    previousScope.current = scope;
    previousNavigation.current = nextNav;
    pendingFocus.current =
      initialFilePath ||
      !document.activeElement?.closest(
        ".review-base-picker, .review-base-popup",
      )
        ? { path: initialFilePath ?? null }
        : null;
    requestedList.current = false;
    setSelectedPath(initialFilePath ?? null);
    if (scopeChanged) {
      setNeedsReview(new Set());
      setExpanded(undefined);
      // Scope changes invalidate the pinned comparison and prior marks.
      listScrollTop.current = null;
      setQuery("");
      setCollapsedDirectories(new Set());
      setFileError(null);
      setSince(false);
      setLoadedFile(null);
      setPinnedSnapshot(null);
      setViewedState(null);
    }
  }, [initialFilePath, navigationRevision, scope]);
  const Surface = embedded ? "section" : narrow ? "main" : "aside";
  const latestSnapshot = review.result?.ok ? review.result.snapshot : null;
  const snapshot =
    !review.historical &&
    selectedPath &&
    pinnedSnapshot &&
    pinnedSnapshot.comparison === (review.source ?? latestSnapshot?.comparison)
      ? latestSnapshot?.revision === pinnedSnapshot.revision
        ? latestSnapshot
        : pinnedSnapshot
      : latestSnapshot;
  const updated = Boolean(
    selectedPath &&
      snapshot &&
      latestSnapshot &&
      snapshot.revision !== latestSnapshot.revision,
  );
  useEffect(() => {
    if (
      selectedPath &&
      latestSnapshot &&
      (!pinnedSnapshot || pinnedSnapshot.revision === latestSnapshot.revision)
    )
      setPinnedSnapshot(latestSnapshot);
  }, [selectedPath, pinnedSnapshot, latestSnapshot]);
  const source = review.source ?? snapshot?.comparison ?? "unstaged";
  const failure = failureLabel(
    review.result && !review.result.ok ? review.result : null,
    t,
  );
  const fileSummary = snapshot?.files.find(
    (file) => file.path === selectedPath,
  );
  const selectedFile =
    loadedFile?.source === source &&
    loadedFile?.revision === snapshot?.revision &&
    loadedFile?.file.path === selectedPath
      ? loadedFile.file
      : fileSummary;
  const revision = snapshot?.revision;
  const verification = snapshot?.verification;
  const evidence = useMemo(() => {
    if (!verification) return;
    const map = new Map<string, WebFileVerification>(
      verification.files.map((file) => [file.path, file]),
    );
    return map;
  }, [verification]);
  const item = expanded ? evidence?.get(expanded) : undefined;
  const run = verification?.runs.find((r) => r.id === item?.runId);
  const facts = item && (
    <section className="review-facts">
      <strong>
        {item.path} · {t(`reviewStatus_${item.status}`)}
      </strong>
      {run && <RunDetails run={run} />}
      {item.reason && (
        <span>
          {item.status === "stale" && "→ "}
          {item.status === "stale" &&
            item.editedAt &&
            new Date(item.editedAt).toLocaleTimeString() + " · "}
          {t(`reviewReason_${item.reason}`)}
          {item.status === "stale" && " · " + item.path}
        </span>
      )}
    </section>
  );
  const viewed =
    viewedState?.scope === scope && viewedState.revision === revision
      ? viewedState.paths
      : new Set<string>();
  useEffect(() => {
    if (
      revision &&
      viewedState &&
      (viewedState.scope !== scope || viewedState.revision !== revision)
    ) {
      const changed = new Set<string>();
      if (viewedState.scope === scope)
        for (const path of viewedState.paths) {
          const before = viewedState.edits.get(path);
          const after = evidence?.get(path)?.lastEditEntryId;
          if (before && after && before !== after) changed.add(path);
        }
      setNeedsReview(changed);
      setViewedState(null);
    }
  }, [revision, scope, viewedState, evidence]);
  const store = review.historical ? undefined : review.checkpoints;
  useSyncExternalStore(
    store?.subscribe ?? noSubscription,
    store?.snapshot ?? noVersion,
    noVersion,
  );
  const identity = snapshot?.comparisonIdentity;
  const current = selectedFile?.reviewText;
  const checkpoint = selectedPath
    ? store?.lookup(identity, selectedPath, current)
    : undefined;
  const baseline = checkpoint?.entry;
  const statusId = useId();
  const [since, setSince] = useState(false);
  const delta = useMemo(() => {
    if (!baseline || !current?.available) return;
    return incrementalDiff(
      new TextDecoder("utf-8", { ignoreBOM: true }).decode(baseline.bytes),
      current.text,
    );
  }, [baseline, current]);
  const available = delta && delta.kind !== "unavailable";
  const incremental = since && available;
  const displayFile =
    incremental && delta.kind === "diff" && selectedFile
      ? {
          ...selectedFile,
          diff: delta.diff,
          additions: delta.additions,
          deletions: delta.deletions,
          diffTruncated: false,
        }
      : selectedFile;
  useLayoutEffect(() => {
    void selectedPath;
    void identity;
    setSince(false);
  }, [selectedPath, identity]);
  useLayoutEffect(() => {
    if (!available && selectedFile?.diffLoaded !== false) setSince(false);
  }, [available, selectedFile?.diffLoaded]);
  useLayoutEffect(() => {
    void baseline; // An explicit tree capture can finish after the detail.
    if (identity && selectedPath && current && revision)
      store?.observe(identity, selectedPath, current, revision);
  }, [store, identity, selectedPath, current, revision, baseline]);
  const again = new Set(needsReview);
  const previous: string[] = [];
  for (const path of store?.paths(identity) ?? []) {
    if (
      revision &&
      store?.lookup(identity, path).entry?.changedRevision === revision
    )
      again.add(path);
    if (
      snapshot?.listComplete &&
      snapshot.nextOffset === undefined &&
      !snapshot.truncated &&
      !snapshot.files.some(
        (file) => file.path === path || file.previousPath === path,
      )
    )
      previous.push(path);
  }
  const detailError =
    fileError?.source === source &&
    fileError?.path === selectedPath &&
    fileError?.revision === revision &&
    fileSummary?.diffLoaded === false
      ? fileError.message
      : null;
  const fullPatch =
    selectedFile?.diff &&
    !detailError &&
    !selectedFile.binary &&
    !selectedFile.diffTruncated &&
    !selectedFile.statsUnavailable;
  const reason =
    !identity || source === "staged" || source === "session"
      ? "unsupported_source"
      : detailError || (!current && selectedFile?.diffLoaded !== false)
        ? "incomplete"
        : (checkpoint?.reason ?? "incomplete");
  const message =
    delta?.kind === "unavailable"
      ? t("gitReviewCheckpointLimit")
      : t(`gitReviewCheckpoint${reasonLabels[reason]}`);
  const markViewed = (path: string, checked: boolean) => {
    if (!revision || !snapshot?.files.some((file) => file.path === path))
      return;
    if (checked && viewed.size >= VIEWED_FILE_LIMIT) return;
    if (store && identity && source !== "session" && source !== "staged") {
      const loaded =
        selectedFile?.path === path
          ? selectedFile
          : snapshot.files.find((file) => file.path === path);
      const read = review.readCheckpointFile;
      store.mark(
        identity,
        path,
        checked,
        loaded?.reviewText,
        !updated && read && loaded?.diffLoaded === false
          ? (signal) => read(path, signal, revision)
          : undefined,
      );
    }
    const edit = evidence?.get(path)?.lastEditEntryId;
    if (checked)
      setNeedsReview((previous) => {
        const next = new Set(previous);
        next.delete(path);
        return next;
      });
    setViewedState((current) => {
      const previous =
        current?.scope === scope && current.revision === revision
          ? current
          : undefined;
      const paths = new Set(previous?.paths);
      const edits = new Map(previous?.edits);
      if (checked) {
        if (paths.size >= VIEWED_FILE_LIMIT) return current;
        paths.add(path);
      } else paths.delete(path);
      if (checked && edit) edits.set(path, edit);
      else edits.delete(path);
      return { scope, revision, paths, edits };
    });
  };
  useLayoutEffect(() => {
    if (!active || !snapshot || !restoreScroll.current) return;
    if (selectedPath && selectedFile?.diffLoaded === false) return;
    if (listBody.current)
      listBody.current.scrollTop = restoreScroll.current.list;
    if (preview.current)
      preview.current.scrollTop = restoreScroll.current.preview;
    restoreScroll.current = null;
  }, [active, snapshot, selectedPath, selectedFile?.diffLoaded]);
  useEffect(() => {
    void fileRetry;
    const path = fileSummary?.path;
    if (
      !active ||
      !path ||
      fileSummary?.diffLoaded !== false ||
      !review.readFile ||
      !revision
    )
      return;
    const controller = new AbortController();
    setFileError(null);
    void review.readFile(path, controller.signal, revision).then(
      (file) => {
        if (!controller.signal.aborted) {
          if (file) setLoadedFile({ source, revision, file });
          else
            setFileError({
              source,
              path,
              revision,
              message: t("gitReviewFileMissing"),
            });
        }
      },
      (error) => {
        if (!controller.signal.aborted)
          setFileError({
            source,
            path,
            revision,
            message:
              error instanceof Error ? error.message : t("gitReviewFailed"),
          });
      },
    );
    return () => controller.abort();
  }, [
    fileSummary?.path,
    active,
    fileSummary?.diffLoaded,
    revision,
    source,
    review.readFile,
    fileRetry,
    t,
  ]);
  const matchingFiles = useMemo(
    () =>
      (snapshot?.files ?? [])
        .filter((file) =>
          file.path.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
        )
        .sort((a, b) => a.path.localeCompare(b.path, "en", { numeric: true })),
    [snapshot?.files, query],
  );
  const files = wide ? matchingFiles : matchingFiles.slice(0, visibleFiles);
  useEffect(() => {
    if (
      pendingFocus.current?.path ||
      (!wide && (!review.historical || requestedList.current)) ||
      selectedPath ||
      !snapshot?.files.length
    )
      return;
    // Opening a wide review or turn review selects a file without moving focus out of the chat.
    pendingFocus.current = null;
    setSelectedPath(snapshot.files[0]!.path);
  }, [wide, review.historical, selectedPath, snapshot]);
  const remaining = Math.max(0, matchingFiles.length - files.length);
  const partialList =
    snapshot?.listComplete === false ||
    (snapshot?.listComplete === undefined && snapshot?.truncated);
  const partialSearch = partialList || snapshot?.nextOffset !== undefined;
  const comparison = review.historical
    ? t(
        snapshot?.evidenceSource === "file-tools"
          ? "turnEditsScope"
          : "turnChangesScope",
      )
    : snapshot
      ? snapshot.comparison === "session"
        ? t("gitReviewSessionSnapshot")
        : snapshot.comparison === "unstaged"
          ? t("gitReviewUnstaged")
          : snapshot.comparison === "staged"
            ? t("gitReviewStaged")
            : snapshot.baseBranch
              ? t("gitReviewComparison", {
                  current: snapshot.currentBranch ?? t("gitReviewDetached"),
                  base: snapshot.baseBranch.replace(
                    /^refs\/(?:heads|remotes)\//u,
                    "",
                  ),
                })
              : t("gitReviewWorkingTree")
      : null;

  // Establish the initial reading focus before the dock records the focus
  // owner for its next frame. Later user focus changes still take priority.
  useLayoutEffect(() => {
    // Check on each commit. A new navigation can request the already selected
    // path, while a snapshot refresh can change it without a focus request.
    const activated = active && !wasActive.current;
    wasActive.current = active;
    if (!active) return;
    const request = pendingFocus.current;
    if (!activated && !request) return;
    // A reopened tab can still be showing its saved list until the requested
    // file commits. Focusing that outgoing list would leave focus on the body.
    if (request && request.path !== selectedPath) return;
    pendingFocus.current = null;
    // When switching tabs, keep keyboard navigation on the tab strip.
    // Opening a file inside this review still focuses the selected diff.
    if (
      activated &&
      embedded &&
      document.activeElement?.closest(".workbar-tab")
    )
      return;
    if (selectedPath) preview.current?.focus();
    else if (embedded) listBody.current?.focus();
    else listCloseButton.current?.focus();
  });

  const openFile = (path: string) => {
    if (expanded !== path) setExpanded(undefined);
    listScrollTop.current = listBody.current?.scrollTop ?? null;
    if (path !== selectedPath) {
      restoreScroll.current = {
        list: listScrollTop.current ?? 0,
        preview: 0,
      };
      if (preview.current) preview.current.scrollTop = 0;
      if (reading?.review?.scope === scope) reading.review.previewScroll = 0;
    }
    pendingFocus.current = wide ? null : { path };
    setPinnedSnapshot(snapshot);
    requestedList.current = false;
    setSelectedPath(path);
  };
  useLayoutEffect(() => {
    const path = returnFocusPath.current;
    if (selectedPath || !path || !active) return;
    returnFocusPath.current = null;
    const body = listBody.current;
    if (!body?.isConnected || body.closest("[hidden], [inert]")) return;
    const row = [
      ...body.querySelectorAll<HTMLButtonElement>("[data-review-file]"),
    ].find((button) => button.dataset.reviewFile === path);
    if (listScrollTop.current !== null) body.scrollTop = listScrollTop.current;
    if (row) row.focus({ preventScroll: listScrollTop.current !== null });
    else if (embedded) body.focus();
    else listCloseButton.current?.focus();
  }, [active, embedded, selectedPath]);

  const showFileList = () => {
    const path = selectedPath;
    const index = matchingFiles.findIndex((file) => file.path === path);
    if (index >= visibleFiles)
      setVisibleFiles(Math.ceil((index + 1) / FILE_PAGE_SIZE) * FILE_PAGE_SIZE);
    pendingFocus.current = null;
    returnFocusPath.current = path;
    requestedList.current = true;
    setSelectedPath(null);
    setPinnedSnapshot(null);
  };

  return (
    <Surface
      ref={panel}
      className={`review-panel${embedded ? " embedded" : ""}${wide ? " review-wide" : ""}`}
      aria-label={t("changeEvidence")}
      aria-busy={review.loading || undefined}
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229 ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          event.shiftKey ||
          event.defaultPrevented
        )
          return;
        if ((!selectedPath || wide) && embedded) return;
        event.preventDefault();
        event.stopPropagation();
        if (selectedPath && !wide) showFileList();
        else if (!embedded) onClose();
      }}
    >
      {review.historical ? (
        <div
          className="review-source-picker review-turn-header"
          data-scope="turn"
        >
          {review.undo && snapshot?.evidenceSource === "file-tools" && (
            <TurnUndoPreview
              selection={{ ...review.undo, path: selectedPath ?? undefined }}
            />
          )}
          <span className="review-turn-badge" title={comparison ?? undefined}>
            {comparison ?? t("turnChangesReview")}
          </span>
          {snapshot && (snapshot.additions > 0 || snapshot.deletions > 0) && (
            <HStack
              gap={2}
              align="center"
              className="review-summary-counts"
              aria-hidden="true"
            >
              {snapshot.additions > 0 && (
                <Text
                  type="supporting"
                  hasTabularNumbers
                  className="review-additions"
                >
                  +{snapshot.additions}
                </Text>
              )}
              {snapshot.deletions > 0 && (
                <Text
                  type="supporting"
                  hasTabularNumbers
                  className="review-deletions"
                >
                  -{snapshot.deletions}
                </Text>
              )}
            </HStack>
          )}
          {matchingFiles.length > 0 && (
            <select
              className="review-turn-file-select"
              aria-label={
                isZh ? "选择回合变更文件" : "Select turn changed file"
              }
              value={selectedPath ?? ""}
              onChange={(event) => {
                const next = event.currentTarget.value;
                if (next) openFile(next);
                else showFileList();
              }}
            >
              {!wide && (
                <option value="">
                  {isZh
                    ? `全部变更 (${matchingFiles.length})`
                    : `All files (${matchingFiles.length})`}
                </option>
              )}
              {matchingFiles.map((file, index) => (
                <option key={file.path} value={file.path}>
                  {`${index + 1}/${matchingFiles.length} · ${file.path}`}
                </option>
              ))}
            </select>
          )}
          <div className="review-source-actions">
            {onOpenFileInDock && selectedPath && (
              <Tooltip
                content={isZh ? "在工作台打开文件" : "Open file in dock"}
                placement="below"
              >
                <button
                  type="button"
                  className="icon-button"
                  aria-label={isZh ? "在工作台打开文件" : "Open file in dock"}
                  onClick={() => onOpenFileInDock(selectedPath)}
                >
                  <ExternalLink aria-hidden="true" />
                </button>
              </Tooltip>
            )}
            {review.setSource && (
              <button
                type="button"
                onClick={() => review.setSource?.("unstaged")}
              >
                {isZh ? "工作区 Git" : "Workspace Git"}
              </button>
            )}
            {onOpenFiles && (
              <button type="button" onClick={onOpenFiles}>
                {t("sessionFileRecords")}
              </button>
            )}
            <Tooltip content={t("gitReviewRefresh")} placement="below">
              <button
                type="button"
                className="icon-button"
                aria-label={t("gitReviewRefresh")}
                disabled={review.loading}
                aria-busy={review.loading || undefined}
                onClick={() => {
                  if (!review.loading) void review.refresh();
                }}
              >
                <RefreshCw aria-hidden="true" />
              </button>
            </Tooltip>
          </div>
        </div>
      ) : (
        <div className="review-source-picker" data-scope="workspace">
          {review.setSource && (
            <label>
              {t("gitReviewSource")}{" "}
              <select
                value={review.source ?? "unstaged"}
                onChange={(event) =>
                  review.setSource?.(
                    event.currentTarget.value as WebGitReviewSource,
                  )
                }
              >
                <option value="unstaged">{t("gitReviewUnstaged")}</option>
                <option value="staged">{t("gitReviewStaged")}</option>
                <option value="branch">{t("gitReviewBranch")}</option>
                <option value="session">{t("gitReviewSessionSnapshot")}</option>
              </select>
            </label>
          )}
          {review.source === "branch" && review.setBaseRef && branches && (
            <ReviewBasePicker
              branches={branches}
              value={
                review.baseRef ??
                (review.result?.ok
                  ? (review.result.snapshot.baseBranch ?? undefined)
                  : undefined)
              }
              loading={review.loading}
              onChange={review.setBaseRef}
            />
          )}
          {comparison &&
            (!review.setSource || snapshot?.comparison === "branch") && (
              <span className="review-source-summary" title={comparison}>
                {comparison}
              </span>
            )}
          <div className="review-source-actions">
            {onOpenFiles && (
              <button type="button" onClick={onOpenFiles}>
                {t("sessionFileRecords")}
              </button>
            )}
            <Tooltip content={t("gitReviewRefresh")} placement="below">
              <button
                type="button"
                className="icon-button"
                aria-label={t("gitReviewRefresh")}
                disabled={review.loading}
                aria-busy={review.loading || undefined}
                onClick={() => {
                  if (!review.loading) void review.refresh();
                }}
              >
                <RefreshCw aria-hidden="true" />
              </button>
            </Tooltip>
          </div>
        </div>
      )}
      {updated && (
        <div className="review-update" role="status">
          <span>{t("gitReviewNewVersion")}</span>
          <button
            type="button"
            onClick={() => {
              preview.current?.focus();
              setPinnedSnapshot(latestSnapshot);
              setLoadedFile(null);
            }}
          >
            {t("gitReviewShowLatest")}
          </button>
        </div>
      )}
      {(review.error || failure) && (
        <Banner
          status="error"
          container="section"
          title={review.error || failure}
          description={snapshot ? t("gitReviewOlderResult") : undefined}
          className="review-banner"
          endContent={
            <Button
              variant="ghost"
              size="sm"
              label={t("gitReviewRetry")}
              isDisabled={review.loading}
              isLoading={review.loading}
              onClick={() => {
                if (!review.loading) void review.refresh();
              }}
            />
          }
        />
      )}
      {verification && evidence && (
        <div className="review-verification">
          {updated && <strong>{t("reviewOld")}</strong>}
          {partialSearch && (
            <span>{t("reviewLoaded", { count: snapshot?.files.length })}</span>
          )}
          {reviewStatuses.map((status) => {
            const count = Array.from(evidence.values()).filter(
              (f) => f.status === status,
            ).length;
            return (
              count > 0 && (
                <span key={status}>
                  {t(`reviewStatus_${status}`)} {count}
                </span>
              )
            );
          })}
          {snapshot && evidence.size < snapshot.files.length && (
            <span>{t("reviewUnavailable")}</span>
          )}
          {verification.partial && <span>{t("reviewPartial")}</span>}
          {verification.runs.some((r) => r.scope !== "file") && (
            <details>
              <summary>{t("reviewChecks")}</summary>
              {verification.runs
                .filter((r) => r.scope !== "file")
                .map((r) => (
                  <RunDetails key={r.id} run={r} />
                ))}
            </details>
          )}
        </div>
      )}
      {!selectedPath && facts}
      <div className="review-workspace">
        {selectedPath && (
          <div className="review-file-screen">
            <header className="review-file-header">
              {!wide && (
                <Button
                  label={t("gitReviewBackToFiles")}
                  variant="ghost"
                  size="sm"
                  isIconOnly
                  icon={<ArrowLeft aria-hidden="true" />}
                  onClick={showFileList}
                />
              )}
              <div className="review-file-heading">
                <strong title={selectedPath}>{fileName(selectedPath)}</strong>
                <span title={selectedPath}>{selectedPath}</span>
              </div>
              {selectedFile && revision && (
                <label className="review-file-viewed">
                  <input
                    type="checkbox"
                    aria-label={t("gitReviewMarkCurrentViewed", {
                      path: selectedPath,
                    })}
                    checked={viewed.has(selectedPath)}
                    disabled={
                      viewed.size >= VIEWED_FILE_LIMIT &&
                      !viewed.has(selectedPath)
                    }
                    onChange={(event) =>
                      markViewed(selectedPath, event.currentTarget.checked)
                    }
                  />
                  <span>{t("gitReviewViewedLabel")}</span>
                </label>
              )}
              {!embedded && (
                <div className="review-file-actions">
                  {onOpenTools && (
                    <Button
                      label={t("openTools")}
                      variant="ghost"
                      size="sm"
                      isIconOnly
                      icon={<Plus aria-hidden="true" />}
                      onClick={onOpenTools}
                    />
                  )}
                  <Button
                    label={t("close")}
                    variant="ghost"
                    size="sm"
                    isIconOnly
                    icon={<X aria-hidden="true" />}
                    onClick={onClose}
                  />
                </div>
              )}
            </header>
            <div>
              {facts}
              {store && selectedFile && (
                <div className="review-scope">
                  <fieldset aria-label={t("gitReviewDiffScope")}>
                    <button
                      type="button"
                      aria-pressed={!incremental}
                      onClick={() => setSince(false)}
                    >
                      {t("gitReviewFullDiff")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={!!incremental}
                      aria-describedby={statusId}
                      disabled={!available}
                      onClick={() => setSince(true)}
                    >
                      {t("gitReviewSinceLast")}
                    </button>
                  </fieldset>
                  <span role="status" id={statusId}>
                    {again.has(selectedPath) && (
                      <strong>{t("reviewAgain")} · </strong>
                    )}
                    {available
                      ? t(
                          incremental
                            ? "gitReviewTextOnly"
                            : "gitReviewCheckpointSaved",
                        )
                      : selectedFile.diffLoaded === false && !detailError
                        ? t("gitReviewLoading")
                        : t(
                            fullPatch
                              ? "gitReviewCheckpointFallback"
                              : "gitReviewCheckpointUnavailable",
                            { reason: message },
                          )}
                    {reason === "missing" &&
                      !available &&
                      " · " + t("gitReviewMemoryOnly")}
                  </span>
                </div>
              )}
              <div className="review-file-toolbar">
                <div className="review-file-context">
                  {selectedFile && (
                    <span>{t(`gitFileStatus_${selectedFile.status}`)}</span>
                  )}
                </div>
                <HStack gap={2} align="center" className="session-review-stats">
                  {!(incremental && delta.kind === "identical") &&
                    displayFile &&
                    !displayFile.binary &&
                    !displayFile.statsUnavailable &&
                    displayFile.additions > 0 && (
                      <Text
                        type="supporting"
                        hasTabularNumbers
                        className="review-additions"
                      >
                        +{displayFile.additions}
                      </Text>
                    )}
                  {!(incremental && delta.kind === "identical") &&
                    displayFile &&
                    !displayFile.binary &&
                    !displayFile.statsUnavailable &&
                    displayFile.deletions > 0 && (
                      <Text
                        type="supporting"
                        hasTabularNumbers
                        className="review-deletions"
                      >
                        -{displayFile.deletions}
                      </Text>
                    )}
                  {onOpenFileInDock && !review.historical && (
                    <Tooltip
                      content={isZh ? "在工作台打开文件" : "Open file in dock"}
                      placement="below"
                    >
                      <button
                        type="button"
                        className="review-open-file-button"
                        aria-label={
                          isZh ? "在工作台打开文件" : "Open file in dock"
                        }
                        onClick={() => onOpenFileInDock(selectedPath)}
                      >
                        <ExternalLink aria-hidden="true" />
                        <span>{isZh ? "打开文件" : "Open file"}</span>
                      </button>
                    </Tooltip>
                  )}
                </HStack>
              </div>
            </div>
            <section
              ref={preview}
              className="review-file-preview"
              aria-label={t("gitReviewFilePreview", {
                file: selectedPath,
              })}
              tabIndex={-1}
              onScroll={(event) => {
                if (reading?.review)
                  reading.review.previewScroll = event.currentTarget.scrollTop;
              }}
            >
              {!selectedFile ? (
                <p role="status">
                  {t(
                    review.loading
                      ? "gitReviewLoading"
                      : previous.includes(selectedPath)
                        ? "gitReviewCheckpointPath"
                        : "gitReviewFileMissing",
                  )}
                </p>
              ) : detailError ? (
                <div role="alert">
                  <p>{detailError}</p>
                  <button
                    type="button"
                    onClick={() => setFileRetry((value) => value + 1)}
                  >
                    {t("retryAdmissionCheck")}
                  </button>
                </div>
              ) : selectedFile.diffLoaded === false && review.readFile ? (
                <p role="status">{t("gitReviewLoading")}</p>
              ) : selectedFile.binary ? (
                <EmptyState
                  icon={<FileCode2 aria-hidden="true" />}
                  title={t("gitReviewBinary")}
                  isCompact
                />
              ) : selectedFile.statsUnavailable ? (
                <EmptyState
                  icon={<FileCode2 aria-hidden="true" />}
                  title={t("turnEditStatsUnknown")}
                  description={t(
                    `turnEditReason_${selectedFile.statsUnavailable}`,
                  )}
                  isCompact
                />
              ) : incremental && delta.kind === "identical" ? (
                <p role="status">{t("gitReviewSinceUnchanged")}</p>
              ) : displayFile?.diff ? (
                <DiffCodePreview
                  file={displayFile}
                  incremental={!!incremental}
                  source={
                    snapshot
                      ? {
                          repositoryRoot: snapshot.repositoryRoot,
                          comparison: snapshot.comparison,
                          revision: snapshot.revision,
                        }
                      : undefined
                  }
                  onReferenceLine={incremental ? undefined : onReferenceLine}
                />
              ) : (
                <EmptyState
                  icon={<FileCode2 aria-hidden="true" />}
                  title={t(
                    selectedFile.diffTruncated
                      ? "gitReviewDiffTruncated"
                      : "gitReviewNoDiff",
                  )}
                  description={
                    selectedFile.diffTruncated
                      ? t("gitReviewDiffTruncated")
                      : undefined
                  }
                  isCompact
                />
              )}
            </section>
          </div>
        )}
        {(!selectedPath || wide) && (
          <div className="review-navigation">
            {!embedded && !wide && (
              <header className="review-heading">
                <div>
                  <h2>
                    <FileDiff aria-hidden="true" /> {t("changeEvidence")}
                  </h2>
                </div>
                <div className="review-heading-actions">
                  {onOpenTools && (
                    <Tooltip content={t("openTools")} placement="below">
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={t("openTools")}
                        onClick={onOpenTools}
                      >
                        <Plus aria-hidden="true" />
                      </button>
                    </Tooltip>
                  )}
                  <Tooltip content={t("close")} placement="below">
                    <button
                      ref={listCloseButton}
                      type="button"
                      className="icon-button review-close"
                      aria-label={t("close")}
                      onClick={onClose}
                    >
                      <X aria-hidden="true" />
                    </button>
                  </Tooltip>
                </div>
              </header>
            )}
            <div
              ref={listBody}
              onScroll={(event) => {
                if (reading?.review)
                  reading.review.listScroll = event.currentTarget.scrollTop;
              }}
              className="review-body"
              tabIndex={embedded ? -1 : undefined}
            >
              {snapshot && (
                <VStack gap={1} align="stretch" className="review-summary">
                  <HStack gap={3} align="center" justify="between">
                    <Text type="label">
                      {t(
                        partialList ? "gitReviewLoadedCount" : "filesChanged",
                        {
                          count: partialList
                            ? snapshot.files.length
                            : (snapshot.totalFiles ?? snapshot.files.length),
                        },
                      )}
                    </Text>
                    {!verification &&
                      snapshot.nextOffset !== undefined &&
                      !partialList && (
                        <Text type="supporting" color="secondary">
                          {t("gitReviewLoadedCount", {
                            count: snapshot.files.length,
                          })}
                        </Text>
                      )}
                    {!partialList &&
                      !snapshot.truncated &&
                      snapshot.nextOffset === undefined &&
                      (snapshot.additions > 0 || snapshot.deletions > 0) &&
                      !snapshot.files.some(
                        (file) =>
                          file.binary ||
                          file.statsUnavailable ||
                          (file.status === "untracked" &&
                            file.diffLoaded === false),
                      ) && (
                        <HStack
                          gap={2}
                          align="center"
                          className="review-summary-counts"
                          aria-hidden="true"
                        >
                          {snapshot.additions > 0 && (
                            <Text
                              type="supporting"
                              hasTabularNumbers
                              className="review-additions"
                            >
                              +{snapshot.additions}
                            </Text>
                          )}
                          {snapshot.deletions > 0 && (
                            <Text
                              type="supporting"
                              hasTabularNumbers
                              className="review-deletions"
                            >
                              -{snapshot.deletions}
                            </Text>
                          )}
                        </HStack>
                      )}
                  </HStack>
                  {viewed.size >= VIEWED_FILE_LIMIT && (
                    <Text type="supporting" color="secondary">
                      {t("gitReviewViewedLimit", { count: VIEWED_FILE_LIMIT })}
                    </Text>
                  )}
                </VStack>
              )}
              {review.loading && !snapshot && (
                <div className="review-loading" role="status">
                  <span className="sr-only">{t("gitReviewLoading")}</span>
                  <VStack gap={2} align="stretch" aria-hidden="true">
                    <Skeleton
                      width="42%"
                      height={16}
                      radius="rounded"
                      index={0}
                    />
                    <div className="review-loading-list">
                      {REVIEW_SKELETON_ROWS.map((index) => (
                        <Skeleton
                          key={index}
                          width="100%"
                          height={36}
                          radius={0}
                          index={index + 1}
                        />
                      ))}
                    </div>
                  </VStack>
                </div>
              )}
              {snapshot?.truncated && (
                <Banner
                  status="info"
                  title={t("gitReviewTruncated")}
                  className="review-banner"
                />
              )}
              {snapshot && snapshot.files.length > 0 && (
                <label className="review-search">
                  <Search aria-hidden="true" />
                  <span className="sr-only">
                    {t(
                      partialSearch
                        ? "gitReviewSearchLoaded"
                        : "gitReviewSearch",
                    )}
                  </span>
                  <input
                    type="search"
                    value={query}
                    placeholder={t(
                      partialSearch
                        ? "gitReviewSearchLoaded"
                        : "gitReviewSearch",
                    )}
                    onChange={(event) => {
                      setQuery(event.target.value);
                      setVisibleFiles(FILE_PAGE_SIZE);
                    }}
                  />
                </label>
              )}
              {query && matchingFiles.length === 0 && (
                <p className="review-search-empty" role="status">
                  {t(
                    partialSearch
                      ? "gitReviewNoLoadedMatch"
                      : "gitReviewNoMatch",
                  )}
                </p>
              )}
              {previous.length > 0 && (
                <section className="review-previous">
                  <strong>{t("gitReviewPreviouslyReviewed")}</strong>
                  {previous.map((path) => (
                    <div key={path}>
                      {path} · {t("gitReviewCheckpointPath")}
                    </div>
                  ))}
                </section>
              )}
              {snapshot && snapshot.files.length === 0 && (
                <EmptyState
                  icon={<GitBranch aria-hidden="true" />}
                  title={t("gitReviewEmpty")}
                  isCompact
                  className="review-empty"
                />
              )}
              {files.length > 0 && (
                <>
                  <ReviewFileTree
                    files={files}
                    selectedPath={selectedPath}
                    collapsed={collapsedDirectories}
                    searching={Boolean(query)}
                    onToggle={(path) =>
                      setCollapsedDirectories((current) => {
                        const next = new Set(current);
                        if (next.has(path)) next.delete(path);
                        else next.add(path);
                        return next;
                      })
                    }
                    onSelect={openFile}
                    evidence={evidence}
                    needsReview={again}
                    checkpointStatus={
                      store &&
                      identity &&
                      identity === latestSnapshot?.comparisonIdentity
                        ? (path) => {
                            const reason = store.lookup(identity, path).reason;
                            return reason && reason !== "missing"
                              ? t(`gitReviewCheckpoint${reasonLabels[reason]}`)
                              : undefined;
                          }
                        : undefined
                    }
                    expanded={expanded}
                    onEvidence={(path) =>
                      setExpanded((current) =>
                        current === path ? undefined : path,
                      )
                    }
                    viewed={viewed}
                    onViewedChange={markViewed}
                    viewedLimitReached={viewed.size >= VIEWED_FILE_LIMIT}
                  />
                  {remaining > 0 && (
                    <div className="session-review-more">
                      <Button
                        variant="ghost"
                        size="sm"
                        width="100%"
                        label={t("gitReviewShowMore", {
                          count: Math.min(FILE_PAGE_SIZE, remaining),
                        })}
                        onClick={() =>
                          setVisibleFiles((count) =>
                            Math.min(
                              count + FILE_PAGE_SIZE,
                              matchingFiles.length,
                            ),
                          )
                        }
                      />
                    </div>
                  )}
                </>
              )}
              {snapshot?.nextOffset !== undefined && review.loadMore && (
                <div className="session-review-more">
                  <Button
                    variant="ghost"
                    size="sm"
                    width="100%"
                    label={t("gitReviewLoadNext")}
                    isLoading={review.loading}
                    isDisabled={review.loading}
                    onClick={() => {
                      void review.loadMore?.();
                    }}
                  />
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </Surface>
  );
}
