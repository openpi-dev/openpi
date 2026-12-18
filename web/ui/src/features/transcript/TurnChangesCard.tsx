import { TurnUndoPreview } from "../review/TurnUndoPreview.tsx";
import { ChevronDown, FileDiff, FileOutput } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type {
  WebTurnChanges,
  WebTurnChangesFile,
  WebTurnChangesResult,
} from "../../../../protocol/turn-changes.ts";
import type { WebGitReviewFile } from "../../../../protocol/types.ts";
import { WebClient } from "../../protocol/client.ts";
import { parseDiffRows } from "../review/DiffCodePreview.tsx";

export type OpenTurnReview = (promptEntryId: string, filePath?: string) => void;
export type OpenArtifactTab = (path: string, opener?: HTMLElement) => void;
export type PreviewTurnFileDiff = (
  promptEntryId: string,
  filePath: string,
  signal: AbortSignal,
) => Promise<WebTurnChangesResult>;

const DEFAULT_VISIBLE_FILES = 4;
const HOVER_PREVIEW_DELAY_MS = 500;
const HOVER_LEAVE_GRACE_MS = 120;
const HOVER_PREVIEW_MAX_ROWS = 80;

interface HoverPreviewState {
  file: WebTurnChangesFile;
  rect: { top: number; bottom: number; left: number; width: number };
  status: "loading" | "ready" | "unavailable";
  detail?: WebGitReviewFile;
  message?: string;
}

export function TurnChangesCard({
  changes,
  sessionPath,
  onReview,
  onOpenArtifactTab,
  onPreviewFileDiff,
}: {
  changes: WebTurnChanges;
  sessionPath?: string;
  onReview?: OpenTurnReview;
  onOpenArtifactTab?: OpenArtifactTab;
  onPreviewFileDiff?: PreviewTurnFileDiff;
}) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.resolvedLanguage ?? i18n.language ?? "en")
    .toLowerCase()
    .startsWith("zh");
  const client = useMemo(() => new WebClient(), []);
  const [expanded, setExpanded] = useState(false);
  const [hoverPreview, setHoverPreview] = useState<HoverPreviewState | null>(
    null,
  );
  const hoverTimerRef = useRef<number | undefined>(undefined);
  const closeTimerRef = useRef<number | undefined>(undefined);
  const pointerInPopoverRef = useRef(false);
  const hoverAbortRef = useRef<AbortController | null>(null);
  const previewCacheRef = useRef(new Map<string, WebGitReviewFile>());
  const previewScopeKey = `${changes.sessionId}:${sessionPath ?? ""}:${changes.promptEntryId}`;
  const previewScopeRef = useRef(previewScopeKey);
  const listId = useId();
  const toolEvidence = changes.source === "file-tools";

  const cancelHoverPreview = useCallback(() => {
    window.clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = undefined;
    window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = undefined;
    pointerInPopoverRef.current = false;
    hoverAbortRef.current?.abort();
    hoverAbortRef.current = null;
    setHoverPreview(null);
  }, []);

  const scheduleCloseHoverPreview = useCallback(() => {
    window.clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = undefined;
    window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = undefined;
      if (!pointerInPopoverRef.current) {
        cancelHoverPreview();
      }
    }, HOVER_LEAVE_GRACE_MS);
  }, [cancelHoverPreview]);

  if (previewScopeRef.current !== previewScopeKey) {
    previewScopeRef.current = previewScopeKey;
    previewCacheRef.current.clear();
  }

  useEffect(() => {
    void previewScopeKey;
    cancelHoverPreview();
  }, [previewScopeKey, cancelHoverPreview]);

  useEffect(() => () => cancelHoverPreview(), [cancelHoverPreview]);

  useEffect(() => {
    if (!hoverPreview) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancelHoverPreview();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hoverPreview, cancelHoverPreview]);

  const startHoverPreview = useCallback(
    (file: WebTurnChangesFile, element: HTMLElement) => {
      window.clearTimeout(hoverTimerRef.current);
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = undefined;
      hoverAbortRef.current?.abort();
      hoverAbortRef.current = null;
      const box = element.getBoundingClientRect();
      const rect = {
        top: box.top,
        bottom: box.bottom,
        left: box.left,
        width: box.width,
      };
      const cacheKey = `${changes.sessionId}:${sessionPath ?? ""}:${changes.promptEntryId}:${file.path}`;
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = undefined;
        const cached = previewCacheRef.current.get(cacheKey);
        if (cached) {
          setHoverPreview({
            file,
            rect,
            status: "ready",
            detail: cached,
          });
          return;
        }
        if (!sessionPath && !onPreviewFileDiff) {
          setHoverPreview({
            file,
            rect,
            status: "unavailable",
            message: t("turnChangesUnavailable"),
          });
          return;
        }
        const controller = new AbortController();
        hoverAbortRef.current = controller;
        setHoverPreview({
          file,
          rect,
          status: "loading",
        });
        const request = onPreviewFileDiff
          ? onPreviewFileDiff(
              changes.promptEntryId,
              file.path,
              controller.signal,
            )
          : client.turnChanges(
              changes.sessionId,
              sessionPath!,
              changes.promptEntryId,
              controller.signal,
              file.path,
            );
        void request.then(
          (response) => {
            if (controller.signal.aborted) return;
            if (
              !response.ok ||
              response.changes.sessionId !== changes.sessionId ||
              response.changes.promptEntryId !== changes.promptEntryId ||
              response.changes.state === "unavailable"
            ) {
              setHoverPreview({
                file,
                rect,
                status: "unavailable",
                message: t("turnChangesUnavailable"),
              });
              return;
            }
            const matched = response.changes.files.find(
              (item) => item.path === file.path,
            );
            if (!matched) {
              setHoverPreview({
                file,
                rect,
                status: "unavailable",
                message: t("turnChangesUnavailable"),
              });
              return;
            }
            previewCacheRef.current.set(cacheKey, matched);
            setHoverPreview({
              file,
              rect,
              status: "ready",
              detail: matched,
            });
          },
          () => {
            if (!controller.signal.aborted) {
              setHoverPreview({
                file,
                rect,
                status: "unavailable",
                message: t("turnChangesUnavailable"),
              });
            }
          },
        );
      }, HOVER_PREVIEW_DELAY_MS);
    },
    [
      changes.promptEntryId,
      changes.sessionId,
      client,
      onPreviewFileDiff,
      sessionPath,
      t,
    ],
  );

  const renderHoverPopover = () => {
    if (!hoverPreview) return null;
    const viewportW = typeof window !== "undefined" ? window.innerWidth : 1024;
    const viewportH = typeof window !== "undefined" ? window.innerHeight : 768;
    const width = Math.min(480, Math.max(260, viewportW - 24));
    const spaceBelow = viewportH - hoverPreview.rect.bottom - 16;
    const spaceAbove = hoverPreview.rect.top - 16;
    const placeAbove = spaceBelow < 240 && spaceAbove > spaceBelow;
    const top = placeAbove
      ? undefined
      : Math.max(12, Math.min(viewportH - 160, hoverPreview.rect.bottom + 4));
    const bottom = placeAbove
      ? Math.max(12, viewportH - hoverPreview.rect.top + 4)
      : undefined;
    const maxHeight = Math.min(
      420,
      Math.max(
        140,
        placeAbove
          ? viewportH - (bottom ?? 12) - 12
          : viewportH - (top ?? 12) - 12,
      ),
    );
    const left = Math.max(
      12,
      Math.min(hoverPreview.rect.left, viewportW - width - 12),
    );
    const detail = hoverPreview.detail;
    const rows =
      detail?.diff && !detail.binary && !detail.statsUnavailable
        ? parseDiffRows(detail.diff)
        : [];
    const snippetRows = rows.slice(0, HOVER_PREVIEW_MAX_ROWS);

    return (
      <section
        className="turn-changes-diff-popover"
        aria-label={t("changeDiff")}
        data-status={hoverPreview.status}
        style={{
          ...(top !== undefined ? { top: `${top}px` } : {}),
          ...(bottom !== undefined ? { bottom: `${bottom}px` } : {}),
          left: `${left}px`,
          width: `${width}px`,
          maxHeight: `${maxHeight}px`,
        }}
        onMouseEnter={() => {
          pointerInPopoverRef.current = true;
          window.clearTimeout(closeTimerRef.current);
          closeTimerRef.current = undefined;
        }}
        onMouseLeave={() => {
          pointerInPopoverRef.current = false;
          cancelHoverPreview();
        }}
      >
        <header className="turn-changes-diff-popover-header">
          <div className="turn-changes-diff-popover-title">
            <strong>{hoverPreview.file.path}</strong>
            <span>
              {t(toolEvidence ? "turnEditsScope" : "turnChangesScope")}
            </span>
          </div>
          <span className="turn-changes-file-stats">
            {hoverPreview.file.binary ? (
              <span>{t("gitReviewBinaryShort")}</span>
            ) : hoverPreview.file.statsUnavailable ? (
              <span>{t("turnEditStatsUnknown")}</span>
            ) : (
              <>
                <span className="review-additions">
                  +{hoverPreview.file.additions}
                </span>
                <span className="review-deletions">
                  −{hoverPreview.file.deletions}
                </span>
              </>
            )}
          </span>
        </header>
        <div className="turn-changes-diff-popover-body">
          {hoverPreview.status === "loading" ? (
            <p className="turn-changes-diff-status">{t("gitReviewLoading")}</p>
          ) : hoverPreview.status === "unavailable" || !detail ? (
            <p className="turn-changes-diff-status">
              {hoverPreview.message ?? t("turnChangesUnavailable")}
            </p>
          ) : detail.binary ? (
            <p className="turn-changes-diff-status">{t("gitReviewBinary")}</p>
          ) : detail.statsUnavailable ? (
            <p className="turn-changes-diff-status">
              {t(`turnEditReason_${detail.statsUnavailable}`)}
            </p>
          ) : snippetRows.length > 0 ? (
            <>
              <pre className="turn-changes-diff-snippet">
                {snippetRows.map((row) => (
                  <span
                    key={row.id}
                    className="turn-changes-diff-line"
                    data-kind={row.kind}
                  >
                    <span className="turn-changes-diff-marker">
                      {row.marker}
                    </span>
                    <span>{row.code}</span>
                    {"\n"}
                  </span>
                ))}
              </pre>
              {(rows.length > HOVER_PREVIEW_MAX_ROWS ||
                detail.diffTruncated) && (
                <p className="turn-changes-diff-more">
                  {t("gitReviewDiffTruncated")}
                </p>
              )}
            </>
          ) : (
            <p className="turn-changes-diff-status">
              {t(
                detail.diffTruncated
                  ? "gitReviewDiffTruncated"
                  : "gitReviewNoDiff",
              )}
            </p>
          )}
        </div>
      </section>
    );
  };

  if (changes.state === "unavailable" || changes.files.length === 0)
    return null;
  const undo = toolEvidence && sessionPath && (
    <TurnUndoPreview
      selection={{
        sessionId: changes.sessionId,
        sessionPath,
        promptEntryId: changes.promptEntryId,
      }}
    />
  );
  const partial = changes.state === "partial";
  const incompleteList = changes.fileCount === null;
  const singleFile =
    changes.files.length === 1 && !incompleteList ? changes.files[0] : null;
  if (singleFile) {
    const slash = Math.max(
      singleFile.path.lastIndexOf("/"),
      singleFile.path.lastIndexOf("\\"),
    );
    const openCurrentLabel = isZh ? "打开当前文件" : "Open file";
    const primaryLabel = onReview ? t("reviewChanges") : openCurrentLabel;
    return (
      <article className="turn-changes" aria-label={t("turnChangesReview")}>
        <div className="turn-changes-single-row">
          <button
            type="button"
            className="turn-changes-single"
            title={singleFile.path}
            aria-label={`${singleFile.path} · ${primaryLabel}`}
            disabled={!onReview && !onOpenArtifactTab}
            onMouseEnter={(event) =>
              startHoverPreview(singleFile, event.currentTarget)
            }
            onMouseLeave={scheduleCloseHoverPreview}
            onClick={(event) => {
              cancelHoverPreview();
              if (onReview) {
                onReview(changes.promptEntryId, singleFile.path);
              } else {
                onOpenArtifactTab?.(singleFile.path, event.currentTarget);
              }
            }}
          >
            <span className="turn-changes-tile" aria-hidden="true">
              <FileDiff />
            </span>
            <span className="turn-changes-path">
              <strong>{singleFile.path.slice(slash + 1)}</strong>
              <span>
                {slash >= 0
                  ? singleFile.path.slice(0, slash)
                  : t(toolEvidence ? "turnEditsScope" : "turnChangesScope")}
              </span>
            </span>
            {partial && !toolEvidence && (
              <span className="turn-changes-warning">
                {t("turnChangesIncomplete")}
              </span>
            )}
            <span className="turn-changes-file-stats">
              {singleFile.binary ? (
                <span>{t("gitReviewBinaryShort")}</span>
              ) : singleFile.statsUnavailable ? (
                <span
                  title={t(`turnEditReason_${singleFile.statsUnavailable}`)}
                >
                  {t("turnEditStatsUnknown")}
                </span>
              ) : (
                <>
                  <span className="review-additions">
                    +{singleFile.additions}
                  </span>
                  <span className="review-deletions">
                    −{singleFile.deletions}
                  </span>
                </>
              )}
            </span>
            <span className="turn-changes-open-pill">{primaryLabel}</span>
          </button>
          {onReview && onOpenArtifactTab && (
            <button
              type="button"
              className="turn-changes-review-pill"
              title={openCurrentLabel}
              aria-label={`${openCurrentLabel} · ${singleFile.path}`}
              onClick={(event) => {
                cancelHoverPreview();
                onOpenArtifactTab(singleFile.path, event.currentTarget);
              }}
            >
              <FileOutput aria-hidden="true" />
              <span>{openCurrentLabel}</span>
            </button>
          )}
        </div>
        {undo}
        {renderHoverPopover()}
      </article>
    );
  }
  const hasOverflow = changes.files.length > DEFAULT_VISIBLE_FILES;
  const visibleFiles =
    hasOverflow && !expanded
      ? changes.files.slice(0, DEFAULT_VISIBLE_FILES)
      : changes.files;
  return (
    <article className="turn-changes" aria-label={t("turnChangesReview")}>
      <header className="turn-changes-header">
        <div className="turn-changes-summary">
          <FileDiff className="turn-changes-icon" aria-hidden="true" />
          <strong
            title={t(toolEvidence ? "turnEditsScope" : "turnChangesScope")}
          >
            {t(
              toolEvidence
                ? incompleteList
                  ? "turnEditsPartial"
                  : "turnEdits"
                : partial
                  ? "turnChangesPartial"
                  : "turnChanges",
              {
                count: changes.fileCount ?? changes.files.length,
              },
            )}
          </strong>
          {!incompleteList &&
            !changes.files.some(
              (file) => file.binary || file.statsUnavailable,
            ) && (
              <span className="turn-changes-totals">
                <span className="review-additions">+{changes.additions}</span>
                <span className="review-deletions">−{changes.deletions}</span>
              </span>
            )}
          {partial && !toolEvidence && (
            <span className="turn-changes-warning">
              {t("turnChangesIncomplete")}
            </span>
          )}
        </div>
        <button
          type="button"
          className="turn-changes-review-button"
          aria-label={t("turnChangesReview")}
          disabled={!onReview}
          onClick={() => {
            cancelHoverPreview();
            onReview?.(changes.promptEntryId, changes.files[0]?.path);
          }}
        >
          {t("reviewChanges")}
        </button>
      </header>
      <div className="turn-changes-list" id={listId}>
        {visibleFiles.map((file) => {
          const slash = Math.max(
            file.path.lastIndexOf("/"),
            file.path.lastIndexOf("\\"),
          );
          const openCurrentLabel = isZh ? "打开当前文件" : "Open file";
          return (
            <div key={file.path} className="turn-changes-single-row">
              <button
                type="button"
                className="turn-changes-file"
                title={file.path}
                aria-label={file.path}
                disabled={!onReview && !onOpenArtifactTab}
                onMouseEnter={(event) =>
                  startHoverPreview(file, event.currentTarget)
                }
                onMouseLeave={scheduleCloseHoverPreview}
                onClick={(event) => {
                  cancelHoverPreview();
                  if (onReview) {
                    onReview(changes.promptEntryId, file.path);
                  } else {
                    onOpenArtifactTab?.(file.path, event.currentTarget);
                  }
                }}
              >
                <span className="turn-changes-path">
                  <strong>{file.path.slice(slash + 1)}</strong>
                  {slash >= 0 && <span>{file.path.slice(0, slash)}</span>}
                </span>
                <span className="turn-changes-file-stats">
                  {file.binary ? (
                    <span>{t("gitReviewBinaryShort")}</span>
                  ) : file.statsUnavailable ? (
                    <span title={t(`turnEditReason_${file.statsUnavailable}`)}>
                      {t("turnEditStatsUnknown")}
                    </span>
                  ) : (
                    <>
                      <span className="review-additions">
                        +{file.additions}
                      </span>
                      <span className="review-deletions">
                        −{file.deletions}
                      </span>
                    </>
                  )}
                </span>
              </button>
              {onReview && onOpenArtifactTab && (
                <button
                  type="button"
                  className="turn-changes-review-pill"
                  title={openCurrentLabel}
                  aria-label={`${openCurrentLabel} · ${file.path}`}
                  onClick={(event) => {
                    cancelHoverPreview();
                    onOpenArtifactTab(file.path, event.currentTarget);
                  }}
                >
                  <FileOutput aria-hidden="true" />
                  <span>{openCurrentLabel}</span>
                </button>
              )}
            </div>
          );
        })}
      </div>
      {hasOverflow && (
        <button
          type="button"
          className="turn-changes-more"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded((value) => !value)}
        >
          <span>
            {expanded
              ? t("planCardCollapse")
              : `${t("planCardExpand")} (${changes.files.length - DEFAULT_VISIBLE_FILES})`}
          </span>
          <ChevronDown className={expanded ? "up" : ""} aria-hidden="true" />
        </button>
      )}
      {undo}
      {renderHoverPopover()}
    </article>
  );
}
