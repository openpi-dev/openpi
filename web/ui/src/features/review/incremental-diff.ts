import {
  boundedBytes,
  edits,
  MAX_LINES,
} from "../../../../shared/line-edits.ts";
export {
  boundedBytes,
  MAX_LINES,
  MAX_TEXT_BYTES,
} from "../../../../shared/line-edits.ts";
const encoder = new TextEncoder();
export function incrementalDiff(
  before: string,
  after: string,
  work = 2_000_000,
) {
  if (!boundedBytes(before) || !boundedBytes(after))
    return { kind: "unavailable", reason: "invalid_text" } as const;
  if (before === after) return { kind: "identical" } as const;
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const a = lines(before),
    b = lines(after);
  const script = edits(a, b, Math.min(work, 2_000_000));
  if (!script) return { kind: "unavailable", reason: "work_limit" } as const;
  const hunks: { start: number; end: number }[] = [];
  let additions = 0,
    deletions = 0;
  script.forEach((op, i) => {
    if (op === " ") return;
    if (op === "+") additions++;
    else deletions++;
    const last = hunks.at(-1);
    const end = Math.min(script.length, i + 4);
    if (last && i - 3 <= last.end) last.end = end;
    else hunks.push({ start: Math.max(0, i - 3), end });
  });
  const rows: string[] = [];
  let x = 0,
    y = 0,
    cursor = 0;
  const range = (from: number, to: number) =>
    `${from + Number(to > from)},${to - from}`;
  for (const { start, end } of hunks) {
    x += start - cursor;
    y += start - cursor;
    const old = x,
      current = y,
      header = rows.length;
    rows.push("");
    for (cursor = start; cursor < end; cursor++) {
      const op = script[cursor]!;
      const line = op === "+" ? b[y]! : a[x]!;
      if (op !== "+") x++;
      if (op !== "-") y++;
      rows.push(op + line);
      if (!line.endsWith("\n")) rows.push("\n\\ No newline at end of file\n");
    }
    rows[header] = `@@ -${range(old, x)} +${range(current, y)} @@\n`;
  }
  const diff = rows.join("");
  if (rows.length > MAX_LINES || encoder.encode(diff).length > 512 * 1024)
    return { kind: "unavailable", reason: "output_limit" } as const;
  return { kind: "diff", diff, additions, deletions } as const;
}
