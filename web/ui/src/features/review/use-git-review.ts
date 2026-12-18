import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type {
  WebGitReviewResult,
  WebGitReviewSource,
  WebSessionProjection,
} from "../../../../protocol/types.ts";
import { ReviewCheckpoints } from "./review-checkpoints.ts";
import { WebClient } from "../../protocol/client.ts";

class RevisionChanged extends Error {}

function withoutEvidence(previous: WebGitReviewResult | null) {
  return previous?.ok && previous.snapshot.verification
    ? {
        ...previous,
        snapshot: { ...previous.snapshot, verification: undefined },
      }
    : previous;
}

export function useGitReview(
  session: WebSessionProjection | undefined,
  refreshKey: number | undefined,
  {
    undoRevision,
    active = true,
    running = false,
    initialSource = "unstaged",
    initialBaseRef,
  }: {
    undoRevision?: number;
    active?: boolean;
    running?: boolean;
    initialSource?: WebGitReviewSource;
    initialBaseRef?: string;
  } = {},
) {
  const { t } = useTranslation();
  const client = useMemo(() => new WebClient(), []);
  const request = useRef<AbortController | null>(null);
  const timer = useRef<number | null>(null);
  const queued = useRef(false);
  const visibility = useRef({ active, running });
  visibility.current = { active, running };
  const [result, setResult] = useState<WebGitReviewResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const store = useRef<ReviewCheckpoints | null>(null);
  if (!store.current) store.current = new ReviewCheckpoints();
  const checkpoints = store.current;
  const workspace = session?.cwd;
  const sessionId = session?.id;
  const sessionPath = session?.path;
  const [sourceSelection, setSourceSelection] = useState({
    sessionId,
    sessionPath,
    source: initialSource,
    baseRef: initialBaseRef,
  });
  const source =
    sourceSelection.sessionId === sessionId &&
    sourceSelection.sessionPath === sessionPath
      ? sourceSelection.source
      : initialSource;
  const baseRef =
    sourceSelection.sessionId === sessionId &&
    sourceSelection.sessionPath === sessionPath
      ? sourceSelection.baseRef
      : initialBaseRef;
  const setSource = useCallback(
    (next: WebGitReviewSource) => {
      setSourceSelection({ sessionId, sessionPath, source: next, baseRef });
    },
    [sessionId, sessionPath, baseRef],
  );
  const setBaseRef = useCallback(
    (next: string) => {
      setSourceSelection({
        sessionId,
        sessionPath,
        source: "branch",
        baseRef: next,
      });
    },
    [sessionId, sessionPath],
  );

  useLayoutEffect(() => {
    // A new target must not display the previous target's files, even briefly.
    checkpoints.reset();
    void workspace;
    void sessionPath;
    void source;
    void baseRef;
    setResult(null);
    setError(null);
    setLoading(Boolean(sessionId));
  }, [sessionId, sessionPath, workspace, source, baseRef, checkpoints]);

  const identity = result?.ok ? result.snapshot.comparisonIdentity : undefined;
  useLayoutEffect(() => {
    checkpoints.reset(identity);
    return () => checkpoints.reset();
  }, [checkpoints, identity]);

  const finishRequest = useCallback(
    (controller: AbortController, refreshSummary: () => Promise<void>) => {
      if (controller.signal.aborted || request.current !== controller) return;
      request.current = null;
      setLoading(false);
      if (queued.current) {
        queued.current = false;
        const current = visibility.current;
        if ((current.active || !current.running) && timer.current === null) {
          timer.current = window.setTimeout(
            () => {
              timer.current = null;
              void refreshSummary();
            },
            current.active ? 200 : 2000,
          );
        }
      }
    },
    [],
  );

  const refresh = useCallback(async () => {
    void workspace;
    if (!sessionId || !sessionPath) return;
    if (document.visibilityState === "hidden") return;
    if (request.current) {
      queued.current = true;
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError(null);
    try {
      const next = await client.gitReview(
        sessionId,
        sessionPath,
        controller.signal,
        {
          source,
          offset: "0",
          ...(source === "branch" && baseRef ? { baseRef } : {}),
        },
      );
      if (!controller.signal.aborted) {
        if (!next.ok)
          setError(
            t(
              next.reason === "not_git_repository"
                ? "gitReviewNotRepository"
                : next.reason === "baseline_unavailable"
                  ? "gitReviewBaselineUnavailable"
                  : next.reason === "base_branch_unavailable"
                    ? "gitReviewBaseUnavailable"
                    : next.reason === "invalid_base_branch"
                      ? "gitReviewBaseInvalid"
                      : "gitReviewFailed",
            ),
          );
        setResult((previous) => {
          if (!next.ok && previous?.ok)
            return withoutEvidence(
              next.branches
                ? { ...previous, branches: next.branches }
                : previous,
            );
          if (
            next.ok &&
            previous?.ok &&
            next.snapshot.comparisonIdentity ===
              previous.snapshot.comparisonIdentity &&
            next.snapshot.revision === previous.snapshot.revision
          ) {
            const before = previous.snapshot.verification;
            let verification = next.snapshot.verification;
            // A different leaf invalidates subsequent pages. Adopt the new
            // first page together with its cursor so they can be loaded again.
            if (
              verification &&
              (!before ||
                before.leafEntryId !== verification.leafEntryId ||
                JSON.stringify(before.runs) !==
                  JSON.stringify(verification.runs))
            )
              return next;
            if (
              verification &&
              before &&
              previous.snapshot.files.length > next.snapshot.files.length
            ) {
              const first = new Set(next.snapshot.files.map((f) => f.path));
              verification = {
                ...verification,
                partial: verification.partial || before.partial,
                files: [
                  ...verification.files,
                  ...before.files.filter((f) => !first.has(f.path)),
                ],
              };
            }
            const snapshot =
              JSON.stringify(verification) === JSON.stringify(before)
                ? previous.snapshot
                : { ...previous.snapshot, verification };
            return snapshot === previous.snapshot &&
              JSON.stringify(next.branches) ===
                JSON.stringify(previous.branches)
              ? previous
              : { ...previous, snapshot, branches: next.branches };
          }
          return next;
        });
      }
    } catch (nextError) {
      if (!controller.signal.aborted) setResult(withoutEvidence);
      if (!controller.signal.aborted)
        setError(
          nextError instanceof Error
            ? nextError.message
            : "Git review unavailable",
        );
    } finally {
      finishRequest(controller, refresh);
    }
  }, [
    client,
    sessionId,
    sessionPath,
    source,
    baseRef,
    workspace,
    t,
    finishRequest,
  ]);

  const lastUndo = useRef(undoRevision);
  useLayoutEffect(() => {
    if (lastUndo.current === undoRevision) return;
    lastUndo.current = undoRevision;
    request.current?.abort();
    request.current = null;
    queued.current = false;
    setResult(withoutEvidence);
    void refresh();
  }, [undoRevision, refresh]);

  const loadMore = useCallback(async () => {
    if (
      !sessionId ||
      !sessionPath ||
      !result?.ok ||
      result.snapshot.nextOffset === undefined ||
      request.current
    )
      return;
    const snapshot = result.snapshot;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError(null);
    try {
      const next = await client.gitReview(
        sessionId,
        sessionPath,
        controller.signal,
        {
          source,
          offset: String(snapshot.nextOffset),
          revision: snapshot.revision,
          ...(source === "branch" && baseRef ? { baseRef } : {}),
        },
      );
      if (controller.signal.aborted) return;
      if (!next.ok || next.snapshot.revision !== snapshot.revision)
        throw new Error(
          t(
            !next.ok && next.reason === "revision_changed"
              ? "gitReviewChanged"
              : "gitReviewFailed",
          ),
        );
      const before = snapshot.verification;
      const page = next.snapshot.verification;
      if (
        page?.leafEntryId !== before?.leafEntryId ||
        JSON.stringify(page?.runs) !== JSON.stringify(before?.runs)
      ) {
        setResult(withoutEvidence);
        queued.current = true;
        return;
      }
      const verification = page &&
        before && {
          ...page,
          partial: page.partial || before.partial,
          files: [...before.files, ...page.files],
        };
      setResult({
        ...next,
        snapshot: {
          ...next.snapshot,
          verification,
          files: [...snapshot.files, ...next.snapshot.files],
          additions: snapshot.additions + next.snapshot.additions,
          deletions: snapshot.deletions + next.snapshot.deletions,
        },
      });
    } catch (error) {
      if (!controller.signal.aborted) setResult(withoutEvidence);
      if (!controller.signal.aborted)
        setError(error instanceof Error ? error.message : t("gitReviewFailed"));
    } finally {
      finishRequest(controller, refresh);
    }
  }, [
    client,
    sessionId,
    sessionPath,
    source,
    baseRef,
    result,
    t,
    finishRequest,
    refresh,
  ]);

  const readCheckpointFile = useCallback(
    async (file: string, signal: AbortSignal, expectedRevision: string) => {
      if (!sessionId || !sessionPath) return;
      const response = await client.gitReview(sessionId, sessionPath, signal, {
        source,
        file,
        revision: expectedRevision,
        ...(source === "branch" && baseRef ? { baseRef } : {}),
      });
      if (!response.ok && response.reason !== "revision_changed")
        throw new Error(t("gitReviewFailed"));
      if (
        !response.ok ||
        response.summaryRevision !== expectedRevision ||
        response.snapshot.comparisonIdentity !== identity
      )
        throw new RevisionChanged(t("gitReviewChanged"));
      return response.snapshot.files.find((entry) => entry.path === file);
    },
    [client, sessionId, sessionPath, source, baseRef, identity, t],
  );

  const readFile = useCallback(
    async (file: string, signal: AbortSignal, expectedRevision: string) => {
      try {
        return await readCheckpointFile(file, signal, expectedRevision);
      } catch (error) {
        if (error instanceof RevisionChanged && !signal.aborted) {
          setResult(withoutEvidence);
          void refresh();
        }
        throw error;
      }
    },
    [readCheckpointFile, refresh],
  );

  useEffect(() => {
    if (!sessionId) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      void refresh();
    }, 200);
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
      queued.current = false;
      request.current?.abort();
      request.current = null;
    };
  }, [refresh, sessionId]);

  useEffect(() => {
    // Entering the panel promotes an idle background refresh. Cursor updates
    // must not keep restarting this timer while the panel is already visible.
    if (active && timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  }, [active]);

  useEffect(() => {
    void refreshKey;
    if (!active && running) {
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
      queued.current = false;
      return;
    }
    if (!sessionId || timer.current !== null) return;
    timer.current = window.setTimeout(
      () => {
        timer.current = null;
        void refresh();
      },
      active ? 200 : 2000,
    );
  }, [refresh, refreshKey, active, running, sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    const onFocus = () => {
      const current = visibility.current;
      if (current.active || !current.running) void refresh();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [refresh, sessionId]);

  return useMemo(
    () => ({
      result,
      loading,
      error,
      refresh,
      source,
      setSource,
      baseRef,
      setBaseRef,
      readFile,
      readCheckpointFile,
      workspace,
      checkpoints,
      loadMore,
    }),
    [
      result,
      loading,
      error,
      refresh,
      source,
      setSource,
      baseRef,
      setBaseRef,
      readFile,
      readCheckpointFile,
      workspace,
      checkpoints,
      loadMore,
    ],
  );
}
