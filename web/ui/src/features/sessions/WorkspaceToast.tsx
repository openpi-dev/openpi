import { CheckCircle2, CircleAlert } from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent } from "react";
import { createPortal } from "react-dom";

const fadeMs = 1000;

export function WorkspaceToast({
  children,
  tone = "success",
  holdMs = 3000,
  onDone,
  archive = false,
}: {
  children: ReactNode;
  tone?: "success" | "warning";
  holdMs?: number | null;
  onDone: () => void;
  archive?: boolean;
}) {
  const done = useEffectEvent(onDone);
  useEffect(() => {
    if (holdMs === null) return;
    const timer = window.setTimeout(() => done(), holdMs + fadeMs);
    return () => window.clearTimeout(timer);
  }, [holdMs]);
  const warning = tone === "warning";
  const Icon = warning ? CircleAlert : CheckCircle2;
  return createPortal(
    <div
      className={`workspace-toast ${archive ? "archive-notifications" : "notice"}${warning ? " is-warning" : " notice-success"}${holdMs === null ? " is-held" : ""}`}
      style={
        holdMs === null
          ? undefined
          : {
              animationDelay: `0ms, ${holdMs}ms`,
              animationDuration: `160ms, ${fadeMs}ms`,
            }
      }
      role={warning && !archive ? "alert" : "status"}
    >
      <Icon aria-hidden="true" />
      <span className={archive ? "archive-notification" : undefined}>
        {children}
      </span>
    </div>,
    document.body,
  );
}
