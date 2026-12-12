import * as fs from "node:fs";
import * as path from "node:path";

export const EDIT_DIAGNOSTIC_MARKER = "[edit diagnostic";
const MAX_DIAGNOSTIC_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_DIAGNOSTIC_FILE_LINES = 25_000;
const MAX_DIAGNOSTIC_OUTPUT_CHARS = 1_600;
const MIN_ANCHOR_CONFIDENCE = 0.35;

const MULTI_OCCURRENCE_RE = /^Found (\d+) occurrences of /u;
const NOT_FOUND_RE = /^Could not find (?:the exact text|edits\[(\d+)\]) in /u;

function normalizeLine(line: string) {
  return line
    .normalize("NFKC")
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/[\u201c\u201d]/gu, '"')
    .replace(/\s+/gu, " ")
    .trim();
}

function extractBigrams(text: string): Set<string> {
  const clean = text.toLowerCase().replace(/\s+/gu, "");
  const out = new Set<string>();
  for (let i = 0; i + 1 < clean.length; i++) {
    out.add(clean.slice(i, i + 2));
  }
  return out;
}

function diceSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of smaller) {
    if (larger.has(item)) shared += 1;
  }
  return (2 * shared) / (a.size + b.size);
}

function formatLineBlock(
  fileLines: readonly string[],
  startZeroIdx: number,
  endZeroIdxInclusive: number,
  maxChars: number,
): string {
  const start = Math.max(0, startZeroIdx);
  const end = Math.min(fileLines.length - 1, endZeroIdxInclusive);
  const rendered: string[] = [];
  let used = 0;
  for (let i = start; i <= end; i++) {
    const raw = fileLines[i] ?? "";
    const clipped = raw.length > 220 ? `${raw.slice(0, 219)}…` : raw;
    const row = `L${i + 1}: ${clipped}`;
    if (used + row.length + 1 > maxChars && rendered.length > 0) {
      rendered.push(`... (${end - i + 1} more line(s) truncated)`);
      break;
    }
    rendered.push(row);
    used += row.length + 1;
  }
  return rendered.join("\n");
}

function normalizePiToolPath(rawPath: string): string {
  // Match Pi's native path-utils (`expandPath` strips a single leading `@`, preserving legitimate whitespace).
  return rawPath.startsWith("@") ? rawPath.slice(1) : rawPath;
}

function extractFailedOldText(
  input: Record<string, unknown>,
  errorText: string,
): { filePath: string; oldText: string } | null {
  const rawPath =
    typeof input.path === "string" ? normalizePiToolPath(input.path) : "";
  if (!rawPath) return null;

  const editsMatch = errorText.match(/edits\[(\d+)\]/u);
  if (editsMatch && Array.isArray(input.edits)) {
    const idx = Number.parseInt(editsMatch[1]!, 10);
    const item = input.edits[idx] as { oldText?: unknown } | undefined;
    if (typeof item?.oldText === "string" && item.oldText.length > 0) {
      return { filePath: rawPath, oldText: item.oldText };
    }
  }
  if (typeof input.oldText === "string" && input.oldText.length > 0) {
    return { filePath: rawPath, oldText: input.oldText };
  }
  if (Array.isArray(input.edits) && input.edits.length > 0) {
    const first = input.edits[0] as { oldText?: unknown } | undefined;
    if (typeof first?.oldText === "string" && first.oldText.length > 0) {
      return { filePath: rawPath, oldText: first.oldText };
    }
  }
  return null;
}

/**
 * Generates a compact, zero-LLM-call diagnostic block for a failed `edit` call
 * to attach via Turn-0 `context_edit` (preserving TUI error deduplication and
 * saving an extra `read` turn).
 */
export function diagnoseFailedEdit(options: {
  readonly cwd: string;
  readonly input: Record<string, unknown>;
  readonly errorText: string;
  readonly overwrittenInSameTurn?: boolean;
}): string | null {
  const { cwd, input, errorText, overwrittenInSameTurn } = options;
  if (!errorText || errorText.includes(EDIT_DIAGNOSTIC_MARKER)) return null;

  const isMulti = MULTI_OCCURRENCE_RE.test(errorText);
  const isNotFound = NOT_FOUND_RE.test(errorText);
  if (!isMulti && !isNotFound) return null;

  const target = extractFailedOldText(input, errorText);
  if (!target) return null;

  if (overwrittenInSameTurn) {
    return `${EDIT_DIAGNOSTIC_MARKER}: a later write call in the same turn overwrote ${target.filePath}; inspect the written content before retrying]`;
  }

  const resolvedPath = path.resolve(cwd, target.filePath);
  try {
    const realCwd = fs.realpathSync.native(cwd);
    const realTarget = fs.realpathSync.native(resolvedPath);
    if (
      realTarget !== realCwd &&
      !realTarget.startsWith(`${realCwd}${path.sep}`)
    ) {
      return null;
    }
  } catch {
    return null;
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolvedPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_DIAGNOSTIC_FILE_BYTES) return null;

  let content: string;
  try {
    content = fs.readFileSync(resolvedPath, "utf8");
  } catch {
    return null;
  }
  const normalizedContent = content
    .replace(/^\uFEFF/u, "")
    .replace(/\r\n/gu, "\n");
  const fileLines = normalizedContent.split("\n");
  if (fileLines.length > MAX_DIAGNOSTIC_FILE_LINES) return null;

  const queryLines = target.oldText.replace(/\r\n/gu, "\n").split("\n");
  const normQuery = queryLines.map(normalizeLine);
  const normFile = fileLines.map(normalizeLine);

  // Case A: Multiple occurrences -> show exact 1-indexed line spans + surrounding context.
  if (isMulti) {
    const qLen = normQuery.length;
    if (qLen === 0) return null;
    const hitStarts: number[] = [];
    for (let i = 0; i + qLen <= normFile.length; i++) {
      let match = true;
      for (let k = 0; k < qLen; k++) {
        if (normFile[i + k] !== normQuery[k]) {
          match = false;
          break;
        }
      }
      if (match) hitStarts.push(i);
    }

    // Fallback to exact substring offset-to-line lookup when `oldText` matched inline substrings!
    if (hitStarts.length < 2) {
      const needle = target.oldText.replace(/\r\n/gu, "\n");
      if (needle.length > 0) {
        hitStarts.length = 0;
        let searchFrom = 0;
        let lineCursor = 0;
        let charCursor = 0;
        while (searchFrom <= normalizedContent.length - needle.length) {
          const idx = normalizedContent.indexOf(needle, searchFrom);
          if (idx < 0) break;
          while (charCursor < idx) {
            if (normalizedContent[charCursor] === "\n") lineCursor += 1;
            charCursor += 1;
          }
          if (hitStarts.at(-1) !== lineCursor) {
            hitStarts.push(lineCursor);
          }
          searchFrom = idx + Math.max(1, needle.length);
        }
      }
    }
    if (hitStarts.length === 0) return null;

    const previewHits = hitStarts.slice(0, 3);
    const sections = previewHits.map((startIdx, idx) => {
      const endIdx = startIdx + qLen - 1;
      const snippet = formatLineBlock(
        fileLines,
        startIdx - 1,
        endIdx + 1,
        Math.floor(MAX_DIAGNOSTIC_OUTPUT_CHARS / previewHits.length),
      );
      return `Match ${idx + 1} (lines ${startIdx + 1}-${endIdx + 1}):\n${snippet}`;
    });
    const extra =
      hitStarts.length > previewHits.length
        ? `\n(+${hitStarts.length - previewHits.length} more match(es) at line(s) ${hitStarts
            .slice(previewHits.length, previewHits.length + 6)
            .map((s) => s + 1)
            .join(", ")})`
        : "";
    return `${EDIT_DIAGNOSTIC_MARKER}: include surrounding lines to disambiguate ${target.filePath}]\n${sections.join("\n---\n")}${extra}`;
  }

  // Case B: Exact/fuzzy match not found -> locate closest anchor window in O(N).
  const nonTrivialQuery: Array<{
    relIdx: number;
    norm: string;
    bigrams: Set<string>;
  }> = [];
  for (let i = 0; i < normQuery.length; i++) {
    const norm = normQuery[i]!;
    if (norm.length >= 3 && !/^[{};()[\]]+$/u.test(norm)) {
      nonTrivialQuery.push({ relIdx: i, norm, bigrams: extractBigrams(norm) });
    }
  }
  if (nonTrivialQuery.length === 0) return null;

  // Pick up to 8 informative anchor lines sorted strictly in query order (`relIdx` ascending).
  const anchors =
    nonTrivialQuery.length <= 8
      ? nonTrivialQuery
      : [
          nonTrivialQuery[0]!,
          nonTrivialQuery.at(-1)!,
          ...[...nonTrivialQuery.slice(1, -1)]
            .sort((a, b) => b.norm.length - a.norm.length)
            .slice(0, 6),
        ].sort((a, b) => a.relIdx - b.relIdx);

  // Build inverted index on normalized lines and 6-char tokens for fast candidate window generation.
  const candidateStarts = new Set<number>();
  const lineIndex = new Map<string, number[]>();
  for (let i = 0; i < normFile.length; i++) {
    const nl = normFile[i]!;
    if (nl.length < 3) continue;
    let bucket = lineIndex.get(nl);
    if (!bucket) {
      bucket = [];
      lineIndex.set(nl, bucket);
    }
    if (bucket.length < 24) bucket.push(i);
  }

  for (const anchor of anchors) {
    const exactHits = lineIndex.get(anchor.norm);
    if (exactHits) {
      for (const fileIdx of exactHits) {
        candidateStarts.add(Math.max(0, fileIdx - anchor.relIdx));
      }
    }
  }

  // Fallback token scan if no exact normalized anchor line matched.
  if (candidateStarts.size === 0) {
    for (let i = 0; i < normFile.length; i++) {
      const nl = normFile[i]!;
      if (nl.length < 4) continue;
      const fb = extractBigrams(nl);
      for (const anchor of anchors) {
        if (diceSimilarity(anchor.bigrams, fb) >= 0.58) {
          candidateStarts.add(Math.max(0, i - anchor.relIdx));
          break;
        }
      }
      if (candidateStarts.size >= 80) break;
    }
  }

  const qSpan = Math.max(1, normQuery.length);
  let bestStart = -1;
  let bestScore = 0;

  // Monotonic ordered 1-to-1 anchor DP (`j_1 < j_2 < ... < j_k`) so out-of-order
  // or single-line repeated matches cannot outscore the true ordered block.
  for (const start of candidateStarts) {
    const winEnd = Math.min(
      normFile.length,
      start + Math.ceil(qSpan * 1.25) + 2,
    );
    const winLen = winEnd - start;
    if (winLen <= 0) continue;

    const dp = new Float64Array(winLen + 1);
    for (const anchor of anchors) {
      const nextDp = new Float64Array(winLen + 1);
      let runningMax = 0;
      for (let offset = 0; offset < winLen; offset++) {
        const fl = normFile[start + offset]!;
        let sim = 0;
        if (fl) {
          sim =
            fl === anchor.norm
              ? 1
              : diceSimilarity(anchor.bigrams, extractBigrams(fl));
        }
        const gain = sim >= 0.55 ? sim : 0;
        const candidateScore = dp[offset]! + gain;
        if (candidateScore > runningMax) runningMax = candidateScore;
        nextDp[offset + 1] = runningMax;
      }
      dp.set(nextDp);
    }

    const avgScore = dp[winLen]! / anchors.length;
    if (avgScore > bestScore) {
      bestScore = avgScore;
      bestStart = start;
    }
  }

  if (bestStart < 0 || bestScore < MIN_ANCHOR_CONFIDENCE) {
    return `${EDIT_DIAGNOSTIC_MARKER}: no similar block found in ${target.filePath} (${fileLines.length} lines); use grep or read to locate target]`;
  }

  const haloStart = Math.max(0, bestStart - 2);
  const haloEnd = Math.min(
    fileLines.length - 1,
    bestStart + Math.min(qSpan + 2, 24),
  );
  const fileUsesTabs = fileLines
    .slice(haloStart, haloEnd + 1)
    .some((l) => l.startsWith("\t"));
  const queryUsesSpaces = queryLines.some((l) => /^ {2,}\S/u.test(l));
  const indentHint =
    fileUsesTabs && queryUsesSpaces
      ? " · indentation hint: file uses tabs (\\t), oldText used spaces"
      : "";

  const block = formatLineBlock(
    fileLines,
    haloStart,
    haloEnd,
    MAX_DIAGNOSTIC_OUTPUT_CHARS - 160,
  );
  return `${EDIT_DIAGNOSTIC_MARKER}: closest current block in ${target.filePath} (lines ${haloStart + 1}-${haloEnd + 1})${indentHint}]\n${block}`;
}
