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
export function edits(a: string[], b: string[], work: number) {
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
