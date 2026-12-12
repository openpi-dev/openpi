import type { TFunction } from "i18next";
import type { WebSessionSummary } from "../../../protocol/types.ts";

export function sessionTitle(
  session: Partial<WebSessionSummary>,
  fallback: string,
) {
  const name = session.name?.trim();
  if (name) return name;
  const first = session.firstMessage?.trim();
  return first && first !== "(no messages)" ? first : fallback;
}

export function workspaceName(path: string) {
  return path.split(/[\\/]/u).filter(Boolean).at(-1) || path;
}

export function compactPath(path: string, segments = 2) {
  const parts = path.split(/[\\/]/u).filter(Boolean);
  if (parts.length <= segments) return path;
  return `…/${parts.slice(-segments).join("/")}`;
}

export function compactSummary(value: unknown, limit = 96) {
  const text = String(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

export function relativeTime(
  t: TFunction,
  value: string | number,
  now: number,
  style: "short" | "ago" | "activity" = "short",
) {
  const elapsed = now - new Date(value).getTime();
  if (!Number.isFinite(elapsed)) return "";
  if (elapsed < 60_000) return t("timeNow");
  const day = 86_400_000;
  const label =
    elapsed < 3_600_000
      ? t(style === "activity" ? "timeActivityMinutes" : "timeMinutes", {
          n: Math.floor(elapsed / 60_000),
        })
      : elapsed < day
        ? t("timeHours", { n: Math.floor(elapsed / 3_600_000) })
        : elapsed < 30 * day
          ? t("timeDays", { n: Math.floor(elapsed / day) })
          : elapsed < 365 * day
            ? t("timeMonths", { n: Math.floor(elapsed / (30 * day)) })
            : t("timeYears", { n: Math.floor(elapsed / (365 * day)) });
  return style === "short" ? label : t("timeAgo", { label });
}

export function formatTurnTime(timestamp?: string) {
  if (!timestamp) return "";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function formatElapsedMs(start?: number, end = Date.now()) {
  if (typeof start !== "number") return "";
  const totalSeconds = Math.max(0, Math.round((end - start) / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0
    ? `${minutes}m${String(seconds).padStart(2, "0")}s`
    : `${seconds}s`;
}

export function turnTitle(content: string) {
  const line =
    content
      .split("\n")
      .map((part) => part.trim())
      .find(Boolean) ?? "";
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}
