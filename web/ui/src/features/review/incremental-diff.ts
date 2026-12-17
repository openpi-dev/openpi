export const MAX_TEXT_BYTES = 256 * 1024;
export const MAX_LINES = 5000;
const DISTANCE = 512;
const encoder = new TextEncoder();

export function boundedBytes(text: string) {
  if (text.length > MAX_TEXT_BYTES || text.includes("\0")) return;
  let lines = text && !text.endsWith("\n") ? 1 : 0;
  for (let i = 0; i < text.length; i++)
    if (text[i] === "\n" && ++lines > MAX_LINES) return;
  const bytes = encoder.encode(text);
  if (
    bytes.length <= MAX_TEXT_BYTES &&
    new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes) === text
  )
    return bytes;
}

type Edit = " " | "+" | "-";

// Myers frontiers indexed by diagonal. Each trace retains just the active band.
function edits(a: string[], b: string[], work: number) {
  let start = 0,
    n = a.length,
    m = b.length;
  while (start < Math.min(n, m) && a[start] === b[start]) start++;
  while (n > start && m > start && a[n - 1] === b[m - 1]) {
    n--;
    m--;
  }
  work -= a.length + b.length;
  if (Math.abs(n - m) > DISTANCE) return;
  const trace: Int32Array[] = [];
  const down = (prev: Int32Array, k: number, d: number) =>
    k === -d || (k !== d && prev[k + d - 2]! < prev[k + d]!);
  for (let d = 0; d <= DISTANCE; d++) {
    const row = new Int32Array(2 * d + 1);
    const prev = trace[d - 1]!;
    trace.push(row);
    for (let k = -d; k <= d; k += 2) {
      if ((work -= 3) < 0) return;
      let x =
        d === 0
          ? start
          : down(prev, k, d)
            ? prev[k + d]!
            : prev[k + d - 2]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        if (--work < 0) return;
        x++;
        y++;
      }
      row[k + d] = x;
      if (x !== n || y !== m) continue;
      const script: Edit[] = Array(a.length - n).fill(" ");
      for (let depth = d; depth > 0; depth--) {
        const prior = trace[depth - 1]!;
        const diagonal = x - y;
        const add = down(prior, diagonal, depth);
        const priorX = prior[diagonal + depth - (add ? 0 : 2)]!;
        while (x > priorX + Number(!add)) {
          script.push(" ");
          x--;
          y--;
        }
        script.push(add ? "+" : "-");
        if (add) y--;
        else x--;
      }
      while (x-- > 0) script.push(" ");
      return script.reverse();
    }
  }
}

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
