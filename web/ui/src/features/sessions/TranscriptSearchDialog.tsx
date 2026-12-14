import { Dialog } from "@astryxdesign/core/Dialog";
import { Circle, LoaderCircle, Search, X } from "lucide-react";
import {
  type KeyboardEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  WEB_TRANSCRIPT_SEARCH_MAX_QUERY_CHARACTERS,
  type WebHistoryAnchor,
  type WebSessionSummary,
  type WebTranscriptArchiveFilter,
  type WebWorkspaceSummary,
} from "../../../../protocol/types.ts";
import type { WebTranscriptSearchResponse } from "../../../../search/transcript-search.ts";
import { sessionTitle, workspaceName } from "../../lib/format.ts";
import { WebClient } from "../../protocol/client.ts";
import { stripMarkdownSnippet } from "./markdown-snippet.ts";
import "./transcript-search.css";

type SearchSessionSummary = Omit<
  WebSessionSummary,
  "source" | "origin" | "controller" | "readOnly"
>;

const sessionOptionKey = (session: Pick<SearchSessionSummary, "id" | "path">) =>
  JSON.stringify(["session", session.id, session.path]);
const messageOptionKey = (
  match: WebTranscriptSearchResponse["matches"][number],
) =>
  JSON.stringify([
    "message",
    match.sessionId,
    match.sessionPath,
    match.messageId,
    match.source,
    match.lineOffset,
  ]);

export function TranscriptSearchDialog({
  open,
  initialQuery,
  archiveFilter,
  initialIncludeArchived,
  sessions,
  workspaces,
  onClose,
  onCreateSession,
  onOpenSession,
  onOpenMessage,
  onRestoreArchivedSession,
}: {
  open: boolean;
  initialQuery: string;
  archiveFilter?: WebTranscriptArchiveFilter;
  initialIncludeArchived?: boolean;
  sessions?: readonly SearchSessionSummary[];
  workspaces?: readonly WebWorkspaceSummary[];
  onClose: () => void;
  onCreateSession?: () => void;
  onOpenSession?: (
    path: string,
    signal?: AbortSignal,
  ) => Promise<boolean | void>;
  onOpenMessage: (
    anchor: WebHistoryAnchor,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  onRestoreArchivedSession?: (path: string) => Promise<boolean>;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.resolvedLanguage?.toLowerCase().startsWith("zh") ?? false;
  const client = useMemo(() => new WebClient(), []);
  const [query, setQuery] = useState(initialQuery);
  const resolvedArchiveFilter: WebTranscriptArchiveFilter =
    archiveFilter ?? (initialIncludeArchived ? "all" : "exclude");
  const includeArchived = resolvedArchiveFilter !== "exclude";
  const [result, setResult] = useState<{
    query: string;
    revision: number;
    archiveFilter: WebTranscriptArchiveFilter;
    response: WebTranscriptSearchResponse;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [searchRevision, setSearchRevision] = useState(0);
  const [searchFailed, setSearchFailed] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [archivedConfirm, setArchivedConfirm] = useState<{
    optionKey: string;
    path: string;
    name: string;
    anchor?: WebHistoryAnchor;
  } | null>(null);
  const [unarchiving, setUnarchiving] = useState(false);
  const [unarchiveError, setUnarchiveError] = useState(false);
  const [activeOption, setActiveOption] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const openingController = useRef<AbortController | null>(null);
  useEffect(() => {
    if (open) {
      setQuery(
        initialQuery.slice(0, WEB_TRANSCRIPT_SEARCH_MAX_QUERY_CHARACTERS),
      );
      setResult(null);
      setSearchFailed(false);
      setOpenError(null);
      setOpening(null);
      setArchivedConfirm(null);
      setUnarchiving(false);
      setUnarchiveError(false);
    }
    return () => {
      openingController.current?.abort();
      openingController.current = null;
    };
  }, [open, initialQuery]);
  const trimmed = query.trim();
  const workspaceNames = useMemo(
    () =>
      new Map(workspaces?.map((workspace) => [workspace.path, workspace.name])),
    [workspaces],
  );
  const sessionByPath = useMemo(
    () => new Map((sessions ?? []).map((session) => [session.path, session])),
    [sessions],
  );
  const localSessions = useMemo(() => {
    if (!open || !onOpenSession) return [];
    const needle = trimmed.toLocaleLowerCase();
    return (sessions ?? [])
      .filter((session) => {
        const isArchived = Boolean(session.archived);
        if (resolvedArchiveFilter === "exclude" && isArchived) return false;
        if (resolvedArchiveFilter === "only" && !isArchived) return false;
        return (
          !needle ||
          `${sessionTitle(session, t("untitledSession"))} ${session.cwd} ${workspaceNames.get(session.cwd) ?? ""}`
            .toLocaleLowerCase()
            .includes(needle)
        );
      })
      .sort(
        (a, b) =>
          b.modified.localeCompare(a.modified) || a.path.localeCompare(b.path),
      );
  }, [
    open,
    sessions,
    workspaceNames,
    trimmed,
    resolvedArchiveFilter,
    onOpenSession,
    t,
  ]);
  const sessionGroups = trimmed
    ? [
        {
          name: "transcriptSearchSessions",
          sessions: localSessions.slice(0, 9),
        },
      ]
    : [
        {
          name: "pinnedConversations",
          sessions: localSessions
            .filter((session) => session.pinOrder !== undefined)
            .sort((a, b) => (a.pinOrder ?? 0) - (b.pinOrder ?? 0)),
        },
        {
          name: "transcriptSearchRecent",
          sessions: localSessions
            .filter((session) => session.pinOrder === undefined)
            .slice(0, 10),
        },
      ];
  useLayoutEffect(() => {
    // A different result set cannot retain its predecessor's pending reveal.
    void open;
    void trimmed;
    void resolvedArchiveFilter;
    void searchRevision;
    openingController.current?.abort();
    openingController.current = null;
    setOpening(null);
    setOpenError(null);
    setActiveOption(null);
    setArchivedConfirm(null);
    setUnarchiving(false);
    setUnarchiveError(false);
  }, [open, trimmed, resolvedArchiveFilter, searchRevision]);
  useEffect(() => {
    if (!open || !trimmed) {
      setLoading(false);
      setSearchFailed(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setSearchFailed(false);
    const remoteQuery = trimmed.slice(
      0,
      WEB_TRANSCRIPT_SEARCH_MAX_QUERY_CHARACTERS,
    );
    const timer = window.setTimeout(() => {
      void client
        .searchTranscripts(remoteQuery, {
          archiveFilter: resolvedArchiveFilter,
          includeArchived,
          signal: controller.signal,
        })
        .then((response) => {
          if (!controller.signal.aborted)
            setResult({
              query: trimmed,
              revision: searchRevision,
              archiveFilter: resolvedArchiveFilter,
              response,
            });
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setResult(null);
            setSearchFailed(true);
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    client,
    open,
    trimmed,
    resolvedArchiveFilter,
    includeArchived,
    searchRevision,
  ]);
  const response =
    result?.query === trimmed &&
    result.revision === searchRevision &&
    result.archiveFilter === resolvedArchiveFilter
      ? result.response
      : null;
  const remoteMatches = useMemo(() => {
    if (!response) return [];
    return response.matches.filter((match) => {
      const known = sessionByPath.get(match.sessionPath);
      const isArchived =
        typeof match.archived === "boolean" ? match.archived : known?.archived;
      if (resolvedArchiveFilter === "exclude" && isArchived === true)
        return false;
      if (resolvedArchiveFilter === "only" && isArchived !== true) return false;
      return true;
    });
  }, [response, resolvedArchiveFilter, sessionByPath]);
  const truncated = Boolean(response?.partial);
  const limitReached = Boolean(
    response?.partialReasons?.includes("result-limit"),
  );
  const optionKeys = [
    ...sessionGroups.flatMap((group) => group.sessions.map(sessionOptionKey)),
    ...(trimmed ? remoteMatches.map(messageOptionKey) : []),
  ];
  const selectedKey =
    activeOption !== null && optionKeys.includes(activeOption)
      ? activeOption
      : optionKeys[0];
  const optionId = (key: string) => `${listId}-${encodeURIComponent(key)}`;
  const selectedId = selectedKey ? optionId(selectedKey) : undefined;
  useLayoutEffect(() => {
    if (open && selectedId)
      document
        .getElementById(selectedId)
        ?.scrollIntoView?.({ block: "nearest" });
  }, [open, selectedId]);
  const openResult = async (
    key: string,
    navigate: (signal: AbortSignal) => Promise<boolean | void>,
    failure: "transcriptSearchOpenFailed" | "transcriptSearchSessionOpenFailed",
  ) => {
    if (openingController.current) return;
    setActiveOption(key);
    input.current?.focus({ preventScroll: true });
    const controller = new AbortController();
    openingController.current = controller;
    setOpening(key);
    setOpenError(null);
    try {
      const opened = await navigate(controller.signal);
      if (controller.signal.aborted) return;
      if (opened !== false) onClose();
      else setOpenError(failure);
    } catch {
      if (!controller.signal.aborted) setOpenError(failure);
    } finally {
      if (openingController.current === controller) {
        openingController.current = null;
        setOpening(null);
      }
    }
  };
  const navigateResults = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
      return;
    if (
      !["ArrowDown", "ArrowUp", "Home", "End", "Enter"].includes(event.key) ||
      opening !== null
    )
      return;
    if (!selectedKey || !selectedId) {
      if (event.key === "Enter" && !trimmed && onCreateSession) {
        event.preventDefault();
        onClose();
        onCreateSession();
      }
      return;
    }
    event.preventDefault();
    const index = optionKeys.indexOf(selectedKey);
    if (event.key === "Enter") {
      document.getElementById(selectedId)?.click();
      return;
    }
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? optionKeys.length - 1
          : event.key === "ArrowDown"
            ? Math.min(index + 1, optionKeys.length - 1)
            : Math.max(index - 1, 0);
    setActiveOption(optionKeys[next] ?? null);
  };
  const confirmUnarchiveAndOpen = async () => {
    if (!archivedConfirm || unarchiving) return;
    const target = archivedConfirm;
    setUnarchiving(true);
    setUnarchiveError(false);
    try {
      const restored = onRestoreArchivedSession
        ? await onRestoreArchivedSession(target.path)
        : await client
            .unarchiveSession(target.path)
            .then(() => true)
            .catch(() => false);
      if (!restored) {
        setUnarchiveError(true);
        return;
      }
      setArchivedConfirm(null);
      if (target.anchor) {
        await openResult(
          target.optionKey,
          (signal) => onOpenMessage(target.anchor!, signal),
          "transcriptSearchOpenFailed",
        );
      } else if (onOpenSession) {
        await openResult(
          target.optionKey,
          (signal) => onOpenSession(target.path, signal),
          "transcriptSearchSessionOpenFailed",
        );
      }
    } catch {
      setUnarchiveError(true);
    } finally {
      setUnarchiving(false);
    }
  };
  return (
    <>
      <Dialog
        isOpen={open}
        onOpenChange={(next: boolean) => !next && onClose()}
        purpose="info"
        width="min(700px, 92vw)"
        maxHeight="calc(var(--transcript-search-list-height) + 64px)"
        padding={0}
        className="transcript-search-modal"
        aria-label={t("transcriptSearch")}
      >
        {open && (
          <div className="transcript-search-dialog">
            <h2 className="transcript-search-sr-only">
              {t("transcriptSearch")}
            </h2>
            <div className="transcript-search-field">
              <Search
                className="transcript-search-field-icon"
                aria-hidden="true"
              />
              <input
                ref={input}
                className="transcript-search-input"
                data-autofocus
                type="search"
                maxLength={WEB_TRANSCRIPT_SEARCH_MAX_QUERY_CHARACTERS}
                value={query}
                aria-label={t("transcriptSearch")}
                aria-autocomplete="list"
                aria-controls={listId}
                aria-activedescendant={selectedId}
                placeholder={t("transcriptSearchPlaceholder")}
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={(event) =>
                  setQuery(
                    event.target.value.slice(
                      0,
                      WEB_TRANSCRIPT_SEARCH_MAX_QUERY_CHARACTERS,
                    ),
                  )
                }
                onKeyDown={navigateResults}
              />
              {query.length > 0 && (
                <button
                  type="button"
                  className="transcript-search-clear"
                  aria-label={t("closeSearch")}
                  onClick={() => {
                    setQuery("");
                    input.current?.focus();
                  }}
                >
                  <X aria-hidden="true" />
                </button>
              )}
            </div>
            <span className="transcript-search-sr-only" role="status">
              {loading ? t("transcriptSearching") : null}
            </span>
            <div className="transcript-search-groups">
              <div
                id={listId}
                role="listbox"
                aria-label={t("transcriptSearch")}
              >
                {sessionGroups
                  .filter(
                    (group) =>
                      group.sessions.length > 0 ||
                      (trimmed && remoteMatches.length),
                  )
                  .map((group) => (
                    <fieldset key={group.name} aria-label={t(group.name)}>
                      <h3>
                        {t(group.name)}
                        {loading && (
                          <LoaderCircle
                            className="is-spinning"
                            aria-hidden="true"
                          />
                        )}
                      </h3>
                      <ul
                        className="transcript-search-results"
                        role="presentation"
                      >
                        {onOpenSession &&
                          group.sessions.map((session) => {
                            const name = sessionTitle(
                              session,
                              t("untitledSession"),
                            );
                            const key = sessionOptionKey(session);
                            const project = session.ungrouped
                              ? t("ungrouped")
                              : workspaceNames.get(session.cwd) ||
                                workspaceName(session.cwd);
                            return (
                              <li key={key} role="presentation">
                                <button
                                  id={optionId(key)}
                                  role="option"
                                  aria-selected={key === selectedKey}
                                  tabIndex={-1}
                                  type="button"
                                  disabled={opening !== null}
                                  aria-label={t(
                                    "transcriptSearchSessionResult",
                                    {
                                      session: name,
                                    },
                                  )}
                                  onPointerMove={() => setActiveOption(key)}
                                  onMouseDown={(event) =>
                                    event.preventDefault()
                                  }
                                  onClick={() => {
                                    if (session.archived) {
                                      setArchivedConfirm({
                                        optionKey: key,
                                        path: session.path,
                                        name,
                                      });
                                      setUnarchiveError(false);
                                      return;
                                    }
                                    void openResult(
                                      key,
                                      (signal) =>
                                        onOpenSession(session.path, signal),
                                      "transcriptSearchSessionOpenFailed",
                                    );
                                  }}
                                >
                                  <span className="transcript-search-result-body">
                                    <span className="transcript-search-result-line">
                                      <span
                                        className="transcript-search-accessory"
                                        aria-hidden="true"
                                      >
                                        {opening === key ? (
                                          <LoaderCircle className="is-spinning" />
                                        ) : session.unread ? (
                                          <Circle className="transcript-search-unread" />
                                        ) : null}
                                      </span>
                                      <span
                                        className="transcript-search-title"
                                        title={name}
                                      >
                                        {name}
                                      </span>
                                    </span>
                                    <span className="transcript-search-meta">
                                      <span
                                        className="transcript-search-project"
                                        title={session.cwd}
                                      >
                                        {project}
                                      </span>
                                    </span>
                                  </span>
                                </button>
                              </li>
                            );
                          })}
                        {trimmed &&
                          remoteMatches.map((match) => {
                            const name =
                              match.sessionName || t("untitledSession");
                            const source = t(
                              `transcriptSearchSource_${match.source}`,
                            );
                            const key = messageOptionKey(match);
                            const isMatchArchived =
                              typeof match.archived === "boolean"
                                ? match.archived
                                : Boolean(
                                    sessionByPath.get(match.sessionPath)
                                      ?.archived,
                                  );
                            return (
                              <li key={key} role="presentation">
                                <button
                                  id={optionId(key)}
                                  role="option"
                                  aria-selected={key === selectedKey}
                                  tabIndex={-1}
                                  type="button"
                                  disabled={opening !== null}
                                  aria-label={t("transcriptSearchResult", {
                                    session: name,
                                    source,
                                  })}
                                  onPointerMove={() => setActiveOption(key)}
                                  onMouseDown={(event) =>
                                    event.preventDefault()
                                  }
                                  onClick={() => {
                                    const anchor = {
                                      sessionId: match.sessionId,
                                      sessionPath: match.sessionPath,
                                      entryId: match.messageId,
                                    };
                                    if (isMatchArchived) {
                                      setArchivedConfirm({
                                        optionKey: key,
                                        path: match.sessionPath,
                                        name,
                                        anchor,
                                      });
                                      setUnarchiveError(false);
                                      return;
                                    }
                                    void openResult(
                                      key,
                                      (signal) => onOpenMessage(anchor, signal),
                                      "transcriptSearchOpenFailed",
                                    );
                                  }}
                                >
                                  <span className="transcript-search-result-body">
                                    <span className="transcript-search-result-line">
                                      <span
                                        className="transcript-search-accessory"
                                        aria-hidden="true"
                                      >
                                        {opening === key && (
                                          <LoaderCircle className="is-spinning" />
                                        )}
                                      </span>
                                      <span
                                        className="transcript-search-title"
                                        title={name}
                                      >
                                        {name}
                                      </span>
                                    </span>
                                    <span className="transcript-search-meta">
                                      <span
                                        className="transcript-search-project"
                                        title={match.workspace ?? source}
                                      >
                                        {match.workspace
                                          ? workspaceNames.get(
                                              match.workspace,
                                            ) || workspaceName(match.workspace)
                                          : source}
                                      </span>
                                      <span className="transcript-search-snippet">
                                        {stripMarkdownSnippet(match.snippet)}
                                      </span>
                                    </span>
                                  </span>
                                </button>
                              </li>
                            );
                          })}
                      </ul>
                    </fieldset>
                  ))}
              </div>
              {!trimmed && !localSessions.length && (
                <div className="transcript-search-empty-history">
                  <p>{t("noConversations")}</p>
                  {onCreateSession && (
                    <button
                      className="transcript-search-create"
                      type="button"
                      onClick={() => {
                        onClose();
                        onCreateSession();
                      }}
                    >
                      {t("newSession")}
                    </button>
                  )}
                </div>
              )}
              {trimmed &&
                !localSessions.length &&
                !remoteMatches.length &&
                (loading ? (
                  <div
                    className="transcript-search-feedback"
                    aria-hidden="true"
                  >
                    <LoaderCircle className="is-spinning" />
                  </div>
                ) : response && !searchFailed ? (
                  <div className="transcript-search-feedback" role="status">
                    {t("transcriptSearchEmpty")}
                  </div>
                ) : null)}
              {searchFailed && (
                <p className="transcript-search-error" role="alert">
                  {t("transcriptSearchFailed")}
                  <button
                    type="button"
                    onClick={() => setSearchRevision((value) => value + 1)}
                  >
                    {t("transcriptSearchRetry")}
                  </button>
                </p>
              )}
              {openError && (
                <p className="transcript-search-error" role="alert">
                  {t(openError)}
                </p>
              )}
              {(truncated || limitReached) && (
                <p className="transcript-search-partial" role="status">
                  {truncated && <span>{t("transcriptSearchPartial")}</span>}
                  {limitReached && (
                    <span>
                      {truncated ? " " : ""}
                      {isZh
                        ? "匹配结果已达上限，请缩小搜索范围。"
                        : "Result limit reached. Narrow your search to see more."}
                    </span>
                  )}
                </p>
              )}
            </div>
          </div>
        )}
      </Dialog>
      {archivedConfirm && (
        <Dialog
          isOpen
          onOpenChange={(next: boolean) => {
            if (!next && !unarchiving) {
              setArchivedConfirm(null);
              setUnarchiveError(false);
            }
          }}
          purpose="form"
          width={420}
          aria-label={isZh ? "会话已归档" : "Conversation archived"}
        >
          <div className="openpi-dialog">
            <strong>{isZh ? "会话已归档" : "Conversation archived"}</strong>
            <p className="sidebar-dialog-path">{archivedConfirm.name}</p>
            <p>
              {isZh
                ? "此会话已归档，需要先取消归档才能打开。"
                : "This conversation is archived and must be unarchived before opening."}
            </p>
            {unarchiveError && (
              <p className="sidebar-dialog-error" role="alert">
                {t("restoreFailed")}
              </p>
            )}
            <div className="dialog-actions">
              <button
                type="button"
                disabled={unarchiving}
                onClick={() => {
                  if (!unarchiving) {
                    setArchivedConfirm(null);
                    setUnarchiveError(false);
                  }
                }}
              >
                {t("cancel")}
              </button>
              <button
                type="button"
                className="primary"
                disabled={unarchiving}
                onClick={() => void confirmUnarchiveAndOpen()}
              >
                {unarchiving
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
    </>
  );
}
