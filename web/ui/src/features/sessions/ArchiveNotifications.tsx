import { WorkspaceToast } from "./WorkspaceToast.tsx";
import { LoaderCircle, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ArchiveNotice, WebStoreActions } from "../../store/web-store.ts";

type ArchiveActions = Pick<
  WebStoreActions,
  "selectSession" | "unarchiveSession" | "dismissArchiveNotice"
>;

function ArchiveNotification({
  notice,
  actions,
  onRevealArchived,
  archiveFilterVisible,
}: {
  notice: ArchiveNotice;
  actions: ArchiveActions;
  onRevealArchived?: (notice: ArchiveNotice) => void | Promise<boolean | void>;
  archiveFilterVisible: boolean;
}) {
  const { t } = useTranslation();
  const inFlight = useRef(false);
  const [pending, setPending] = useState<"view" | "undo" | null>(null);
  const [failed, setFailed] = useState(false);
  const dismiss = () => {
    if (inFlight.current) return;
    actions.dismissArchiveNotice(notice.key);
  };
  const run = async (action: "view" | "undo") => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(action);
    setFailed(false);
    try {
      let result: boolean | void = true;
      if (action === "undo") {
        result = await actions.unarchiveSession(notice.path);
      } else if (onRevealArchived) {
        result = await onRevealArchived(notice);
      } else {
        const event = new CustomEvent("openpi:reveal-archived", {
          detail: notice,
          cancelable: true,
        });
        window.dispatchEvent(event);
        if (!event.defaultPrevented) {
          result = await actions.selectSession(notice.path, notice.sessionId);
        }
      }
      if (result !== false) actions.dismissArchiveNotice(notice.key);
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      inFlight.current = false;
      setPending(null);
    }
  };
  return (
    <WorkspaceToast
      archive
      tone={failed ? "warning" : "success"}
      holdMs={pending || failed ? null : 6000}
      onDone={dismiss}
    >
      <span data-session-path={notice.path} title={notice.title}>
        {failed ? (
          <span role="alert">{t("archiveNoticeFailed")}</span>
        ) : (
          t("archiveNoticeTitle")
        )}
        <span className="archive-notification-name sr-only">
          {notice.title}
        </span>
      </span>
      <button
        type="button"
        aria-label={
          notice.title
            ? `${t("archiveNoticeUndo")} · ${notice.title}`
            : t("archiveNoticeUndo")
        }
        disabled={pending !== null}
        onClick={() => void run("undo")}
      >
        {pending === "undo" && (
          <LoaderCircle
            className="archive-notification-spinner"
            aria-hidden="true"
          />
        )}
        {t("archiveNoticeUndo")}
      </button>
      {!archiveFilterVisible && (
        <>
          {t("archiveNoticeOr")}
          <button
            type="button"
            aria-label={
              notice.title
                ? `${t("archiveNoticeView")} · ${notice.title}`
                : t("archiveNoticeView")
            }
            disabled={pending !== null}
            onClick={() => void run("view")}
          >
            {t("archiveNoticeView")}
          </button>
        </>
      )}
      {failed && (
        <button type="button" aria-label={t("close")} onClick={dismiss}>
          <X aria-hidden="true" />
        </button>
      )}
    </WorkspaceToast>
  );
}

export function ArchiveNotifications({
  notices,
  actions,
  onRevealArchived,
  archiveFilterVisible,
}: {
  notices: ArchiveNotice[];
  actions: ArchiveActions;
  onRevealArchived?: (notice: ArchiveNotice) => void | Promise<boolean | void>;
  archiveFilterVisible?: boolean;
}) {
  const [sidebarArchiveVisible, setSidebarArchiveVisible] = useState(false);
  useEffect(() => {
    if (archiveFilterVisible !== undefined) return;
    const onArchiveFilter = (event: Event) => {
      if (event instanceof CustomEvent && typeof event.detail === "boolean") {
        setSidebarArchiveVisible(event.detail);
      }
    };
    window.addEventListener("openpi:archive-filter-change", onArchiveFilter);
    return () =>
      window.removeEventListener(
        "openpi:archive-filter-change",
        onArchiveFilter,
      );
  }, [archiveFilterVisible]);
  const notice = notices[0];
  if (!notice) return null;
  return (
    <ArchiveNotification
      key={notice.key}
      notice={notice}
      actions={actions}
      onRevealArchived={onRevealArchived}
      archiveFilterVisible={archiveFilterVisible ?? sidebarArchiveVisible}
    />
  );
}
