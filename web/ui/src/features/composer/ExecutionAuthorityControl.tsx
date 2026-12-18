import { useEffect, useRef, useState } from "react";
import { ChevronDown, CircleAlert, Pause, Play } from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  WebExecutionAuthorityState,
  WebSessionProjection,
} from "../../../../protocol/types.ts";
import type { WebActiveTurn } from "../../../../runtime/types.ts";

interface Props {
  authority?: WebExecutionAuthorityState;
  session: WebSessionProjection;
  turn?: WebActiveTurn | null;
  pending: boolean;
  connected: boolean;
  onChange: (target: WebExecutionAuthorityState) => void;
  onReview: (promptEntryId?: string) => void;
  onRefresh: () => void;
}

export function ExecutionAuthorityControl({
  authority,
  session,
  turn,
  pending,
  connected,
  onChange,
  onReview,
  onRefresh,
}: Props) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
        toggle.current?.focus();
      }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", handleEscape, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", handleEscape, true);
    };
  }, [open]);
  const state =
    authority?.sessionId === session.id &&
    authority.sessionPath === session.path
      ? authority
      : undefined;
  const prompt =
    turn?.sessionId === session.id &&
    turn.sessionPath === session.path &&
    turn.promptEntryId;
  const reviewTurn =
    open &&
    prompt &&
    session.entries.some(
      ({ turnChanges }) =>
        turnChanges?.sessionId === session.id &&
        turnChanges.promptEntryId === prompt,
    );
  const action = t(
    pending ? "writesPending" : state?.paused ? "writesResume" : "writesPause",
  );
  const status = !connected
    ? t("writesUnconfirmed")
    : !state
      ? t("writesUnavailable")
      : t(
          state.quiescence === "unknown"
            ? "writesOutcome"
            : `writes_${state.quiescence}`,
        );
  const summary =
    state?.paused && connected ? `${t("writesPaused")} · ${status}` : status;
  const Icon = state?.paused ? Play : Pause;
  const uncertain = !connected || !state || state.quiescence === "unknown";
  return (
    <div className="execution-control" ref={root}>
      <button
        type="button"
        disabled={!connected || pending || !state}
        aria-label={action}
        title={action}
        onClick={() => state && onChange(state)}
      >
        <Icon size={14} aria-hidden="true" />
        <span>{action}</span>
      </button>
      <button
        type="button"
        ref={toggle}
        aria-expanded={open}
        aria-label={t("writesDetails")}
        title={summary}
        onClick={() => setOpen(!open)}
      >
        <span role="status">{summary}</span>
        {uncertain ? (
          <CircleAlert size={15} color="var(--warning)" aria-hidden="true" />
        ) : (
          <ChevronDown size={14} aria-hidden="true" />
        )}
      </button>
      {open && (
        <div className="execution-receipt">
          <strong>{summary}</strong>
          {state && (
            <>
              <div>
                {t("writesGeneration", { generation: state.generation })}
              </div>
              {state.planning && (
                <p>{t(state.paused ? "writesOverlap" : "planMode_planning")}</p>
              )}
              <dl>
                {Object.entries(state.counts).map(([name, value]) => (
                  <div key={name}>
                    <dt>{t(`writes_${name}`)}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
              <strong>{t("writesChildren")}</strong>
              <dl>
                {Object.entries(state.children).map(([name, value]) => (
                  <div key={name}>
                    <dt>
                      {t(
                        name === "unknown"
                          ? "writesUnclassified"
                          : `writes_${name}`,
                      )}
                    </dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
              <p>{t("writesCounts")}</p>
            </>
          )}
          <p>{t("writesBoundary")}</p>
          {(!state || !connected) && (
            <button type="button" onClick={onRefresh}>
              {t("writesRefresh")}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onReview();
            }}
          >
            {t("writesReview")}
          </button>
          {reviewTurn && (
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onReview(prompt);
              }}
            >
              {t("writesReviewTurn")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
