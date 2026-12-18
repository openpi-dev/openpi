import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { undoPath } from "../protocol/turn-undo.ts";
import { workspaceState } from "./turn-undo-fs.ts";

export const UNDO_INVALIDATION = "openpi-web-undo-invalidation";
const boundaries = new WeakMap<object, ReadonlyMap<string, number>>();

export function undoBoundary(cwd: string) {
  return boundaries.get(workspaceState(cwd));
}

// SessionCatalog replays all branches, including sibling Sessions. Never
// discard a newer watermark when a stale SessionManager is opened later.
export function restoreInvalidation(cwd: string, data: unknown) {
  const state = workspaceState(cwd);
  const { paths, timestamp, leaf } = (data ?? {}) as Record<string, unknown>;
  const valid =
    typeof timestamp === "number" &&
    Number.isSafeInteger(timestamp) &&
    timestamp > 0 &&
    typeof leaf === "string" &&
    leaf &&
    Array.isArray(paths) &&
    paths.length > 0 &&
    paths.length <= 64 &&
    paths.every(undoPath);
  const at = valid ? timestamp : Number.MAX_SAFE_INTEGER;
  const marks = new Map(boundaries.get(state));
  let changed = false;
  for (const path of valid ? paths : [""]) {
    if (at <= Math.max(marks.get(path) ?? 0, marks.get("") ?? 0)) continue;
    marks.set(path, at);
    changed = true;
  }
  if (marks.size > 128) {
    const latest = Math.max(...marks.values());
    marks.clear();
    marks.set("", latest);
  }
  if (changed) boundaries.set(state, marks);
}

export function invalidateUndo(
  manager: SessionManager,
  paths: string[],
  leaf: string,
) {
  const cwd = manager.getCwd();
  const timestamp = Math.max(
    Date.now(),
    1 + Math.max(0, ...(undoBoundary(cwd)?.values() ?? [])),
  );
  const receipt = { paths, timestamp, leaf };
  restoreInvalidation(cwd, receipt);
  manager.appendCustomEntry(UNDO_INVALIDATION, receipt);
  return timestamp;
}
