import { isUtf8 } from "node:buffer";
import { boundedBytes, edits, MAX_TEXT_BYTES } from "../shared/line-edits.ts";
import type { UndoRefusal } from "../protocol/turn-undo.ts";

interface Hunk {
  start: number;
  end: number;
  from: number;
  to: number;
  lines: string[];
}
function changes(base: string[], target: string[]) {
  const script = edits(base, target, 2_000_000);
  if (!script) return;
  const hunks: Hunk[] = [];
  let x = 0,
    y = 0,
    active: Hunk | undefined;
  const old = new Set(base),
    next = new Set(target);
  let ambiguous = false;
  for (const op of script) {
    if (op === " ") {
      x++;
      y++;
      active = undefined;
      continue;
    }
    if (!active) {
      active = { start: x, end: x, from: y, to: y, lines: [] };
      hunks.push(active);
    }
    // If an unmatched token also occurs on the opposite side we cannot
    // prove which copy moved, survived or was removed.
    if (op === "-") {
      ambiguous ||= next.has(base[x]!);
      active.end = ++x;
    } else {
      ambiguous ||= old.has(target[y]!);
      active.lines.push(target[y]!);
      active.to = ++y;
    }
  }
  return { hunks, ambiguous };
}
const lines = (b: Buffer) => b.toString().match(/[^\n]*\n|[^\n]+$/gu) ?? [];
export function preservedChanges(before: Buffer, final: Buffer) {
  if (before.equals(final)) return 0;
  if (!boundedBytes(before.toString()) || !boundedBytes(final.toString()))
    return;
  return changes(lines(before), lines(final))?.hunks.length;
}
export function mergeUndo(
  after: Buffer,
  current: Buffer,
  before: Buffer,
): UndoRefusal | { bytes: Buffer; preservedHunks: number } {
  const images = [after, current, before];
  if (images.some((b) => b.length > MAX_TEXT_BYTES))
    return { reason: "content_limit" };
  if (images.some((b) => b.includes(0) || !isUtf8(b)))
    return { reason: "binary" };
  if (images.some((b) => !boundedBytes(b.toString())))
    return { reason: "work_limit" };
  const base = lines(after);
  const ours = changes(base, lines(current)),
    theirs = changes(base, lines(before));
  if (!ours || !theirs) return { reason: "work_limit" };
  if (ours.ambiguous || theirs.ambiguous) return { reason: "ambiguous_merge" };
  for (const a of ours.hunks)
    for (const b of theirs.hunks) {
      const start = Math.max(a.start, b.start),
        end = Math.min(a.end, b.end);
      if (
        start < end ||
        (start === end &&
          (a.start === a.end ||
            b.start === b.end ||
            a.lines.length > a.end - a.start ||
            b.lines.length > b.end - b.start))
      )
        return {
          reason: "conflict",
          base: { start, end },
          current: { start: a.from, end: a.to },
          inverse: { start: b.from, end: b.to },
        };
    }
  // Non-overlapping intervals consume base tokens once. Insert each side's
  // unchanged UTF-8 slices in order, including BOM and original terminators.
  let cursor = 0;
  const output: string[] = [];
  for (const h of [...ours.hunks, ...theirs.hunks].sort(
    (a, b) => a.start - b.start,
  )) {
    output.push(...base.slice(cursor, h.start), ...h.lines);
    cursor = h.end;
  }
  output.push(...base.slice(cursor));
  const bytes = Buffer.from(output.join(""));
  if (bytes.length > MAX_TEXT_BYTES) return { reason: "content_limit" };
  if (
    output.length > 5000 ||
    output.some((line, i) => i < output.length - 1 && !line.endsWith("\n"))
  )
    return { reason: "ambiguous_merge" };
  return { bytes, preservedHunks: ours.hunks.length };
}
