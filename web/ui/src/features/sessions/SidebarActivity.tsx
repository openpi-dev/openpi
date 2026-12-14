import { Tooltip } from "@astryxdesign/core/Tooltip";
import { BrushCleaning, Check, LoaderCircle, MailOpen } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { WebSessionSummary } from "../../../../protocol/types.ts";
import { ActionMenu } from "./SidebarActionMenu.tsx";

export type SidebarSession = Omit<
  WebSessionSummary,
  "source" | "origin" | "controller" | "readOnly"
>;

function activityTime(session: SidebarSession) {
  return session.firstUnread?.type === "turn"
    ? session.firstUnread.finishedAt
    : (session.execution?.lastTurn?.finishedAt ?? Date.parse(session.modified));
}

function activitySessionKey(session: Pick<SidebarSession, "path" | "id">) {
  return JSON.stringify([session.path, session.id]);
}

function activityPriority(session: SidebarSession, connected = true) {
  return connected && session.execution?.waitingForInput
    ? 0
    : session.unread
      ? 1
      : connected && session.execution?.status === "running"
        ? 2
        : 3;
}

export function SidebarActivity({
  sessions,
  connected,
  readingAll,
  markAllRead,
  renderSession,
}: {
  sessions: SidebarSession[];
  connected?: boolean;
  readingAll: boolean;
  markAllRead: (sessions: SidebarSession[]) => Promise<void>;
  renderSession: (session: SidebarSession) => ReactNode;
}) {
  const { t } = useTranslation();
  const activityTail = useRef<HTMLDivElement>(null);
  const [activityCount, setActivityCount] = useState(10);
  const [showPriority, setShowPriority] = useState(true);
  const [retainedPriority, setRetainedPriority] = useState(new Set<string>());
  const activityCatalog = useRef<{
    openedAt: number;
    sessions: Set<string>;
  } | null>(null);
  const needsAttention = (session: SidebarSession) =>
    activityPriority(session, connected) < 3;
  const activityCutoff = new Date();
  activityCutoff.setHours(0, 0, 0, 0);
  activityCutoff.setDate(activityCutoff.getDate() - 6);
  const activitySessions = sessions.filter(
    (session) =>
      !session.archived &&
      (needsAttention(session) ||
        retainedPriority.has(activitySessionKey(session)) ||
        (["completed", "failed"].includes(
          session.execution?.lastTurn?.outcome ?? "",
        ) &&
          (session.execution?.lastTurn?.finishedAt ?? 0) >=
            activityCutoff.getTime())),
  );
  const priorityOrder = new Map(
    [...retainedPriority].map((key, index) => [key, index]),
  );
  const prioritySessions = activitySessions
    .filter(
      (session) =>
        needsAttention(session) ||
        retainedPriority.has(activitySessionKey(session)),
    )
    .sort(
      (a, b) =>
        (priorityOrder.get(activitySessionKey(a)) ?? Infinity) -
          (priorityOrder.get(activitySessionKey(b)) ?? Infinity) ||
        activityPriority(a, connected) - activityPriority(b, connected) ||
        b.modified.localeCompare(a.modified),
    );
  const priorityPaths = new Set(
    prioritySessions.map((session) => session.path),
  );
  const settledActivity = activitySessions
    .filter((session) => !showPriority || !priorityPaths.has(session.path))
    .sort((a, b) => activityTime(b) - activityTime(a));
  const shownPriority = showPriority
    ? prioritySessions.slice(0, activityCount)
    : [];
  const shownActivity = settledActivity.slice(
    0,
    Math.max(0, activityCount - shownPriority.length),
  );
  const hasMoreActivity =
    activitySessions.length > shownPriority.length + shownActivity.length;
  useEffect(() => {
    const tail = activityTail.current;
    if (!hasMoreActivity || !tail) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          observer.disconnect();
          setActivityCount(activityCount + 10);
        }
      },
      { root: tail.closest(".sidebar-navigation") },
    );
    observer.observe(tail);
    return () => observer.disconnect();
  }, [hasMoreActivity, activityCount]);
  useEffect(() => {
    const catalog = activityCatalog.current ?? {
      openedAt: Date.now(),
      sessions: new Set(sessions.map(activitySessionKey)),
    };
    const attentionSessions = sessions
      .filter(
        (session) =>
          !session.archived && activityPriority(session, connected) < 3,
      )
      .sort(
        (a, b) =>
          activityPriority(a, connected) - activityPriority(b, connected) ||
          b.modified.localeCompare(a.modified),
      );
    const newlyCreated = attentionSessions.filter(
      (session) =>
        !catalog.sessions.has(activitySessionKey(session)) &&
        Date.parse(session.created) >= catalog.openedAt,
    );
    for (const session of sessions)
      catalog.sessions.add(activitySessionKey(session));
    activityCatalog.current = catalog;
    setRetainedPriority((previous) => {
      const next = new Set([
        ...newlyCreated.map(activitySessionKey),
        ...previous,
        ...attentionSessions.map(activitySessionKey),
      ]);
      return next.size === previous.size ? previous : next;
    });
  }, [sessions, connected]);
  const readablePriority = showPriority
    ? prioritySessions.filter(
        (session) => session.unread && session.readRevision,
      )
    : [];
  const activityActions = (
    <div className="sidebar-section-actions is-always-visible">
      <ActionMenu
        label={t("sidebarActivityOptions")}
        items={[
          {
            type: "section",
            title: t("sidebarShow"),
            items: [
              {
                label: t("sidebarPriority"),
                endContent: showPriority ? <Check size={16} /> : undefined,
                onClick: () => setShowPriority((value) => !value),
              },
            ],
          },
          { type: "divider" },
          {
            label: t("sidebarMarkAllRead"),
            icon: <MailOpen />,
            isDisabled: readingAll || !readablePriority.length,
            onClick: () => void markAllRead(readablePriority),
          },
        ]}
      />
      {showPriority &&
        prioritySessions.some((session) => !needsAttention(session)) && (
          <Tooltip content={t("sidebarClearRead")}>
            <button
              className="icon-button"
              type="button"
              aria-label={t("sidebarClearRead")}
              onClick={() =>
                setRetainedPriority(
                  new Set(
                    prioritySessions
                      .filter(needsAttention)
                      .map(activitySessionKey),
                  ),
                )
              }
            >
              <BrushCleaning aria-hidden="true" />
            </button>
          </Tooltip>
        )}
    </div>
  );
  const activityByDay = new Map<string, SidebarSession[]>();
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  for (const session of shownActivity) {
    const date = new Date(activityTime(session));
    const day =
      date.toDateString() === today.toDateString()
        ? t("sidebarToday")
        : date.toDateString() === yesterday.toDateString()
          ? t("sidebarYesterday")
          : Number.isFinite(date.getTime())
            ? date.toLocaleDateString(undefined, {
                weekday: "long",
              })
            : t("sidebarEarlier");
    activityByDay.set(day, [...(activityByDay.get(day) ?? []), session]);
  }
  return (
    <section className="sidebar-activity" aria-label={t("sidebarActivity")}>
      {showPriority && (
        <section aria-label={t("sidebarPriority")}>
          <div className="sidebar-section-heading">
            <h2 className="sidebar-section-label">{t("sidebarPriority")}</h2>
            {activityActions}
          </div>
          <ul className="sidebar-activity-sessions">
            {shownPriority.map((session) => renderSession(session))}
          </ul>
          {!shownPriority.length && (
            <p className="sidebar-activity-empty">
              {t("sidebarActivityEmpty")}
            </p>
          )}
        </section>
      )}
      {[...activityByDay].map(([day, sessions], index) => (
        <section key={day} aria-label={day}>
          <div className="sidebar-section-heading">
            <h2 className="sidebar-section-label">{day}</h2>
            {!showPriority && index === 0 && activityActions}
          </div>
          <ul className="sidebar-activity-sessions">
            {sessions.map((session) => renderSession(session))}
          </ul>
        </section>
      ))}
      {!showPriority && !activityByDay.size && (
        <section aria-label={t("sidebarToday")}>
          <div className="sidebar-section-heading">
            <h2 className="sidebar-section-label">{t("sidebarToday")}</h2>
            {activityActions}
          </div>
          <p className="sidebar-activity-empty">{t("sidebarActivityEmpty")}</p>
        </section>
      )}
      {hasMoreActivity && (
        <div
          ref={activityTail}
          className="sidebar-activity-tail"
          role="status"
          aria-label={t("loading")}
        >
          <LoaderCircle aria-hidden="true" />
        </div>
      )}
    </section>
  );
}
