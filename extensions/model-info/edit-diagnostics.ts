import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as nodeModule from "node:module";
import * as path from "node:path";
import type * as AcornModule from "acorn";
import type { Jiti } from "jiti";

const lazyRequire = nodeModule.createRequire(import.meta.url);
let cachedAcorn: typeof AcornModule | undefined;
function getAcorn(): typeof AcornModule {
  cachedAcorn ??= lazyRequire("acorn") as typeof AcornModule;
  return cachedAcorn;
}

export const EDIT_DIAGNOSTIC_MARKER = "[edit diagnostic";
export const POST_EDIT_SYNTAX_MARKER = "[edit diagnostic: syntax regression";
export const POST_EDIT_IGNORED_MARKER = "[edit diagnostic: git-ignored target";
export const POST_EDIT_CONTRACT_MARKER =
  "[edit diagnostic: broken import/export";
export const EDIT_CHAIN_DRIFT_MARKER = "[edit-chain drift:";
const MAX_SYNTAX_CHECK_BYTES = 512 * 1024;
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

interface FormattedLineBlockResult {
  readonly text: string;
  readonly clippedLines: ReadonlyArray<{
    readonly line: number;
    readonly shown: number;
    readonly total: number;
  }>;
}

function sliceCodePointsSafe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  if (end > 0) {
    const lastCode = text.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

function formatLineBlockDetailed(
  fileLines: readonly string[],
  startZeroIdx: number,
  endZeroIdxInclusive: number,
  maxChars: number,
): FormattedLineBlockResult {
  const start = Math.max(0, startZeroIdx);
  const end = Math.min(fileLines.length - 1, endZeroIdxInclusive);
  const rendered: string[] = [];
  const clippedLines: Array<{ line: number; shown: number; total: number }> =
    [];
  let used = 0;
  for (let i = start; i <= end; i++) {
    const raw = fileLines[i] ?? "";
    const isClipped = raw.length > 220;
    const prefix = isClipped ? sliceCodePointsSafe(raw, 219) : raw;
    const clipped = isClipped ? `${prefix}…` : raw;
    const row = `L${i + 1}: ${clipped}`;
    if (used + row.length + 1 > maxChars && rendered.length > 0) {
      rendered.push(`... (${end - i + 1} more line(s) truncated)`);
      break;
    }
    rendered.push(row);
    if (isClipped) {
      clippedLines.push({
        line: i + 1,
        shown: prefix.length,
        total: raw.length,
      });
    }
    used += row.length + 1;
  }
  return { text: rendered.join("\n"), clippedLines };
}

function formatLineBlock(
  fileLines: readonly string[],
  startZeroIdx: number,
  endZeroIdxInclusive: number,
  maxChars: number,
): string {
  return formatLineBlockDetailed(
    fileLines,
    startZeroIdx,
    endZeroIdxInclusive,
    maxChars,
  ).text;
}

function formatClippedLinesNote(
  clipped: ReadonlyArray<{ line: number; shown: number; total: number }>,
): string {
  if (clipped.length === 0) return "";
  const items = clipped
    .slice(0, 3)
    .map((c) => `L${c.line} (${c.shown}/${c.total} chars)`)
    .join(", ");
  const extra = clipped.length > 3 ? ` (+${clipped.length - 3} more)` : "";
  return `\n[note: clipped line(s): ${items}${extra}; read that range before editing]`;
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
    const allClipped: Array<{ line: number; shown: number; total: number }> =
      [];
    const sections = previewHits.map((startIdx, idx) => {
      const endIdx = startIdx + qLen - 1;
      const formatted = formatLineBlockDetailed(
        fileLines,
        startIdx - 1,
        endIdx + 1,
        Math.floor(MAX_DIAGNOSTIC_OUTPUT_CHARS / previewHits.length),
      );
      allClipped.push(...formatted.clippedLines);
      return `Match ${idx + 1} (lines ${startIdx + 1}-${endIdx + 1}):\n${formatted.text}`;
    });
    const extra =
      hitStarts.length > previewHits.length
        ? `\n(+${hitStarts.length - previewHits.length} more match(es) at line(s) ${hitStarts
            .slice(previewHits.length, previewHits.length + 6)
            .map((s) => s + 1)
            .join(", ")})`
        : "";
    return `${EDIT_DIAGNOSTIC_MARKER}: include surrounding lines to disambiguate ${target.filePath}]\n${sections.join("\n---\n")}${extra}${formatClippedLinesNote(allClipped)}`;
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
  const fileUsesSpaces = fileLines
    .slice(haloStart, haloEnd + 1)
    .some((l) => /^ {2,}\S/u.test(l));
  const queryUsesTabs = queryLines.some((l) => l.startsWith("\t"));
  const indentHint =
    fileUsesTabs && queryUsesSpaces
      ? " · indentation hint: file uses tabs (\\t), oldText used spaces"
      : fileUsesSpaces && queryUsesTabs && !fileUsesTabs
        ? " · indentation hint: file uses spaces, oldText used tabs (\\t)"
        : "";

  const formatted = formatLineBlockDetailed(
    fileLines,
    haloStart,
    haloEnd,
    MAX_DIAGNOSTIC_OUTPUT_CHARS - 160,
  );
  return `${EDIT_DIAGNOSTIC_MARKER}: closest current block in ${target.filePath} (lines ${haloStart + 1}-${haloEnd + 1})${indentHint}]\n${formatted.text}${formatClippedLinesNote(formatted.clippedLines)}`;
}

export type SyntaxCheckResult =
  | { readonly kind: "valid" }
  | { readonly kind: "unsupported" }
  | {
      readonly kind: "syntax_error";
      readonly line?: number;
      readonly column?: number;
      readonly message: string;
    };

export interface UnifiedHunkSpan {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
}

export interface Turn0SuccessfulMutationObservation {
  readonly toolCallId: string;
  readonly toolName: "edit" | "write";
  readonly rawPath: string;
  readonly absPath: string;
  readonly preSyntax?: SyntaxCheckResult["kind"];
  readonly preRawContent?: string;
  readonly isNewFile?: boolean;
  readonly preLineCount: number | null;
  readonly preExports?: ReadonlySet<string>;
  readonly preCompleteStaticExports?: boolean;
  readonly preUnresolvedSpecifiers?: ReadonlySet<string>;
  readonly preMissingImportedSymbols?: ReadonlySet<string>;
  readonly turnEditCountOnFile: number;
  readonly runEditCountSinceFullRead: number;
  readonly cumulativeLineDeltaSinceRead: number;
  readonly hadWindowedRead?: boolean;
  readonly lastCallLineDelta?: number;
  readonly hunks: readonly UnifiedHunkSpan[];
}

let cachedSyntaxJiti: Jiti | undefined;
const JITI_ERROR_MARKER = "exports.__JITI_ERROR__ = ";

function getSyntaxJiti(): Jiti {
  if (!cachedSyntaxJiti) {
    const { createJiti } = lazyRequire("jiti") as typeof import("jiti");
    cachedSyntaxJiti = createJiti(import.meta.url, {
      fsCache: false,
      moduleCache: false,
      tryNative: false,
      jsx: { throwIfNamespace: false },
    });
  }
  return cachedSyntaxJiti;
}

function parseWithJiti(
  source: string,
  filename: string,
  options: { readonly ts: boolean; readonly jsx: boolean },
): SyntaxCheckResult {
  try {
    const out = getSyntaxJiti().transform({
      source,
      filename,
      ts: options.ts,
      jsx: options.jsx ? { throwIfNamespace: false } : false,
      retainLines: true,
    });
    const markerIdx = out.indexOf(JITI_ERROR_MARKER);
    if (markerIdx >= 0) {
      const jsonStart = markerIdx + JITI_ERROR_MARKER.length;
      const lineEnd = out.indexOf("\n", jsonStart);
      const jsonSlice = (
        lineEnd >= 0 ? out.slice(jsonStart, lineEnd) : out.slice(jsonStart)
      )
        .trim()
        .replace(/;$/u, "");
      try {
        const parsed = JSON.parse(jsonSlice) as {
          line?: unknown;
          column?: unknown;
          message?: unknown;
        };
        const rawMsg =
          typeof parsed.message === "string"
            ? parsed.message
            : "Invalid JSX/TypeScript syntax";
        const cleanMsg = rawMsg
          .replace(/\s*\(\d+:\d+\)\s*$/u, "")
          .trim()
          .slice(0, 140);
        return {
          kind: "syntax_error",
          ...(typeof parsed.line === "number" && parsed.line >= 1
            ? { line: parsed.line }
            : {}),
          ...(typeof parsed.column === "number" && parsed.column >= 0
            ? { column: parsed.column + 1 }
            : {}),
          message: cleanMsg || "Invalid JSX/TypeScript syntax",
        };
      } catch {
        return {
          kind: "syntax_error",
          message: "Invalid JSX/TypeScript syntax",
        };
      }
    }
    return { kind: "valid" };
  } catch (err) {
    const loc = (
      err as { loc?: { line?: number; column?: number }; message?: string }
    ).loc;
    const rawMsg =
      err instanceof Error ? err.message : "Invalid JSX/TypeScript syntax";
    const cleanMsg = rawMsg
      .replace(/\s*\(\d+:\d+\)\s*$/u, "")
      .trim()
      .slice(0, 140);
    return {
      kind: "syntax_error",
      ...(typeof loc?.line === "number" ? { line: loc.line } : {}),
      ...(typeof loc?.column === "number" ? { column: loc.column + 1 } : {}),
      message: cleanMsg || "Invalid JSX/TypeScript syntax",
    };
  }
}

function callStripTypeScriptTypesQuiet(
  source: string,
  options: {
    readonly mode: "strip" | "transform";
    readonly sourceUrl?: string;
  },
): string {
  const fn = (
    nodeModule as unknown as {
      stripTypeScriptTypes?: (
        code: string,
        opts?: { mode?: "strip" | "transform"; sourceUrl?: string },
      ) => string;
    }
  ).stripTypeScriptTypes;
  if (typeof fn !== "function") {
    const err = new Error("stripTypeScriptTypes unavailable") as Error & {
      code?: string;
    };
    err.code = "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX";
    throw err;
  }
  const origEmitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const msg =
      typeof warning === "string" ? warning : (warning?.message ?? "");
    if (msg.includes("stripTypeScriptTypes")) return;
    return (origEmitWarning as (...args: unknown[]) => void).call(
      process,
      warning,
      ...rest,
    );
  }) as typeof process.emitWarning;
  try {
    return fn(source, options);
  } finally {
    process.emitWarning = origEmitWarning;
  }
}

function parseAcornJs(
  code: string,
  allowScriptFallback: boolean,
): SyntaxCheckResult {
  const acorn = getAcorn();
  try {
    acorn.parse(code, {
      ecmaVersion: "latest",
      sourceType: "module",
      allowHashBang: true,
    });
    return { kind: "valid" };
  } catch (modErr) {
    if (allowScriptFallback) {
      try {
        acorn.parse(code, {
          ecmaVersion: "latest",
          sourceType: "script",
          allowHashBang: true,
          allowReturnOutsideFunction: true,
        });
        return { kind: "valid" };
      } catch {
        // Report original error below
      }
    }
    const loc = (
      modErr as { loc?: { line?: number; column?: number }; message?: string }
    ).loc;
    const rawMsg =
      modErr instanceof Error
        ? modErr.message
        : String(modErr ?? "SyntaxError");
    const cleanMsg = rawMsg.replace(/\s*\(\d+:\d+\)\s*$/u, "").trim();
    return {
      kind: "syntax_error",
      ...(typeof loc?.line === "number" ? { line: loc.line } : {}),
      ...(typeof loc?.column === "number" ? { column: loc.column + 1 } : {}),
      message: cleanMsg || "Invalid JavaScript syntax",
    };
  }
}

export function classifySourceSyntax(
  filePath: string,
  rawContent: string,
): SyntaxCheckResult {
  if (
    Buffer.byteLength(rawContent, "utf8") > MAX_SYNTAX_CHECK_BYTES ||
    rawContent.includes("\0")
  ) {
    return { kind: "unsupported" };
  }
  const text = rawContent.replace(/^\uFEFF/u, "");
  const lower = filePath.toLowerCase();
  const base = path.posix.basename(lower.replace(/\\/g, "/"));

  if (
    lower.endsWith(".d.ts") ||
    lower.endsWith(".d.mts") ||
    lower.endsWith(".d.cts")
  ) {
    return { kind: "unsupported" };
  }

  if (
    lower.endsWith(".tsx") ||
    lower.endsWith(".jsx") ||
    lower.endsWith(".mtsx") ||
    lower.endsWith(".ctsx")
  ) {
    return parseWithJiti(text, base || "file.tsx", {
      ts: !lower.endsWith(".jsx"),
      jsx: true,
    });
  }

  if (lower.endsWith(".json")) {
    if (
      base.startsWith("tsconfig") ||
      base.startsWith("jsconfig") ||
      lower.includes(".vscode/")
    ) {
      return { kind: "unsupported" };
    }
    try {
      JSON.parse(text);
      return { kind: "valid" };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Invalid JSON";
      const posMatch = /\bposition\s+(\d+)\b/iu.exec(msg);
      let line: number | undefined;
      let column: number | undefined;
      if (posMatch) {
        const offset = Math.min(text.length, Number(posMatch[1]));
        line = 1;
        let lastNl = -1;
        for (let i = 0; i < offset; i++) {
          if (text[i] === "\n") {
            line += 1;
            lastNl = i;
          }
        }
        column = offset - lastNl;
      }
      return {
        kind: "syntax_error",
        ...(line !== undefined ? { line } : {}),
        ...(column !== undefined ? { column } : {}),
        message: msg.slice(0, 140),
      };
    }
  }

  if (lower.endsWith(".mjs")) {
    return parseAcornJs(text, false);
  }
  if (lower.endsWith(".js") || lower.endsWith(".cjs")) {
    return parseAcornJs(text, true);
  }

  if (
    lower.endsWith(".ts") ||
    lower.endsWith(".mts") ||
    lower.endsWith(".cts")
  ) {
    const sourceUrl = base || "file.ts";
    try {
      const stripped = callStripTypeScriptTypesQuiet(text, {
        mode: "strip",
        sourceUrl,
      });
      return parseAcornJs(stripped, lower.endsWith(".cts"));
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") {
        try {
          const transformed = callStripTypeScriptTypesQuiet(text, {
            mode: "transform",
            sourceUrl,
          });
          const jsCheck = parseAcornJs(transformed, lower.endsWith(".cts"));
          if (jsCheck.kind === "syntax_error") {
            return {
              kind: "syntax_error",
              message: jsCheck.message,
            };
          }
          return { kind: "valid" };
        } catch (txErr) {
          const txCode = (txErr as { code?: string }).code;
          // Node 26 accepts only strip mode and rejects the transform option.
          if (
            txCode === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX" ||
            txCode === "ERR_INVALID_ARG_VALUE"
          ) {
            return parseWithJiti(text, sourceUrl, { ts: true, jsx: false });
          }
          if (txCode !== "ERR_INVALID_TYPESCRIPT_SYNTAX") {
            return { kind: "unsupported" };
          }
          const stackFirst =
            String((txErr as Error).stack ?? "").split("\n")[0] ?? "";
          const lineMatch = /:(\d+)(?::\d+)?$/u.exec(stackFirst.trim());
          return {
            kind: "syntax_error",
            ...(lineMatch ? { line: Number(lineMatch[1]) } : {}),
            message: (
              (txErr as Error).message || "Invalid TypeScript syntax"
            ).slice(0, 140),
          };
        }
      }
      if (code === "ERR_INVALID_TYPESCRIPT_SYNTAX") {
        const stackFirst =
          String((err as Error).stack ?? "").split("\n")[0] ?? "";
        const lineMatch = /:(\d+)(?::\d+)?$/u.exec(stackFirst.trim());
        return {
          kind: "syntax_error",
          ...(lineMatch ? { line: Number(lineMatch[1]) } : {}),
          message: (
            (err as Error).message || "Invalid TypeScript syntax"
          ).slice(0, 140),
        };
      }
      return { kind: "unsupported" };
    }
  }

  if (lower.endsWith(".py")) {
    return checkPythonSyntax(text, base || "file.py");
  }

  if (lower.endsWith(".bash")) {
    return checkShellSyntax(text, "bash");
  }
  if (lower.endsWith(".sh")) {
    const firstLine = text.split("\n", 1)[0] ?? "";
    if (
      /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?bash\b|\S+\/bash\b)/u.test(
        firstLine,
      )
    ) {
      return checkShellSyntax(text, "bash");
    }
    if (
      /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?(?:zsh|fish|ksh|csh|tcsh)\b|\S+\/(?:zsh|fish|ksh|csh|tcsh)\b)/u.test(
        firstLine,
      )
    ) {
      return { kind: "unsupported" };
    }
    return checkShellSyntax(text, "sh");
  }

  const ext = path.extname(filePath).toLowerCase();
  if (
    ext === ".c" ||
    ext === ".cc" ||
    ext === ".cpp" ||
    ext === ".cxx" ||
    ext === ".h" ||
    ext === ".hpp" ||
    ext === ".hh" ||
    ext === ".hxx"
  ) {
    return checkCppDelimiterBalance(text);
  }

  return { kind: "unsupported" };
}

/**
 * Fast in-process (<1 ms, zero subprocess spawn) C/C++ structural regression check:
 * validates `{}`/`()` balance and `#if`/`#endif` nesting while skipping comments,
 * string/char literals, C++14 digit separators (`1'000`), and C++11 raw strings
 * (`R"(...)"`, `u8R"(...)"`, `LR"(...)"`, `uR"(...)"`, `UR"(...)"`). Conservatively
 * skips brace/paren checks inside or across `#if`/`#ifdef`/`#ifndef` conditional
 * blocks so disabled `#if 0` or `#if/#else` regions never trigger false positives.
 */
function checkCppDelimiterBalance(text: string): SyntaxCheckResult {
  const n = text.length;
  const delimStack: Array<{ ch: "{" | "("; line: number }> = [];
  const ppStack: number[] = [];
  let sawConditionalRegion = false;
  let line = 1;
  let atLineStart = true;

  for (let i = 0; i < n; i++) {
    const ch = text[i]!;
    if (ch === "\n") {
      line += 1;
      atLineStart = true;
      continue;
    }
    if (atLineStart && (ch === " " || ch === "\t" || ch === "\r")) {
      continue;
    }

    // Line comment (respecting trailing backslash line continuations)
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < n) {
        if (
          text[i] === "\\" &&
          (text[i + 1] === "\n" ||
            (text[i + 1] === "\r" && text[i + 2] === "\n"))
        ) {
          i += text[i + 1] === "\r" ? 3 : 2;
          line += 1;
          continue;
        }
        if (text[i] === "\n") {
          line += 1;
          atLineStart = true;
          break;
        }
        i += 1;
      }
      continue;
    }
    // Block comment (acts as whitespace, so preserves `atLineStart` before `#if`)
    if (ch === "/" && text[i + 1] === "*") {
      const startLine = line;
      i += 2;
      let closed = false;
      while (i < n) {
        if (text[i] === "*" && text[i + 1] === "/") {
          closed = true;
          i += 1;
          break;
        }
        if (text[i] === "\n") line += 1;
        i += 1;
      }
      if (!closed) {
        return {
          kind: "syntax_error",
          line: startLine,
          message: "Unterminated block comment `/*`",
        };
      }
      continue;
    }

    // Preprocessor directive at logical line start
    if (atLineStart && ch === "#") {
      let j = i + 1;
      while (j < n && (text[j] === " " || text[j] === "\t")) j++;
      let kwEnd = j;
      while (kwEnd < n && /[a-z]/u.test(text[kwEnd]!)) kwEnd++;
      const kw = text.slice(j, kwEnd);
      if (kw === "if" || kw === "ifdef" || kw === "ifndef") {
        ppStack.push(line);
        sawConditionalRegion = true;
      } else if (kw === "else" || kw === "elif") {
        sawConditionalRegion = true;
      } else if (kw === "endif") {
        if (ppStack.length === 0) {
          return {
            kind: "syntax_error",
            line,
            message: "Unmatched `#endif` without matching `#if`/`#ifdef`",
          };
        }
        ppStack.pop();
      }
      // Advance to end of logical preprocessor line (handling trailing `\` continuations)
      let k = kwEnd;
      while (k < n) {
        if (
          text[k] === "\\" &&
          (text[k + 1] === "\n" ||
            (text[k + 1] === "\r" && text[k + 2] === "\n"))
        ) {
          k += text[k + 1] === "\r" ? 3 : 2;
          line += 1;
          continue;
        }
        if (text[k] === "\n") {
          line += 1;
          atLineStart = true;
          break;
        }
        k++;
      }
      i = k;
      continue;
    }

    atLineStart = false;

    // C++11 raw string literal (including optional encoding prefix: u8R", uR", UR", LR")
    if (ch === "R" && text[i + 1] === '"') {
      const prev1 = i > 0 ? text[i - 1]! : "";
      const prev2 = i > 1 ? text[i - 2]! : "";
      const prev3 = i > 2 ? text[i - 3]! : "";
      const isRawStart =
        i === 0 ||
        !/[A-Za-z0-9_]/u.test(prev1) ||
        ((prev1 === "u" || prev1 === "U" || prev1 === "L") &&
          (i === 1 || !/[A-Za-z0-9_]/u.test(prev2))) ||
        (prev1 === "8" &&
          prev2 === "u" &&
          (i === 2 || !/[A-Za-z0-9_]/u.test(prev3)));
      if (isRawStart) {
        let dEnd = i + 2;
        while (
          dEnd < n &&
          dEnd - (i + 2) <= 16 &&
          text[dEnd] !== "(" &&
          text[dEnd] !== "\n" &&
          text[dEnd] !== " " &&
          text[dEnd] !== "\t"
        ) {
          dEnd++;
        }
        if (dEnd < n && text[dEnd] === "(") {
          const closing = `)${text.slice(i + 2, dEnd)}"`;
          let k = dEnd + 1;
          let found = false;
          while (k < n) {
            if (text.startsWith(closing, k)) {
              i = k + closing.length - 1;
              found = true;
              break;
            }
            if (text[k] === "\n") line += 1;
            k++;
          }
          if (found) continue;
          return {
            kind: "syntax_error",
            line,
            message: "Unterminated C++ raw string literal",
          };
        }
      }
    }

    // C++14 numeric digit separator (e.g. `1'000`, `0xFF'FF`) — NOT a char literal!
    if (
      ch === "'" &&
      i > 0 &&
      i + 1 < n &&
      /[0-9A-Za-z_]/u.test(text[i - 1]!) &&
      /[0-9A-Za-z_]/u.test(text[i + 1]!)
    ) {
      continue;
    }

    // Normal string or character literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const startLine = line;
      i += 1;
      let closed = false;
      while (i < n) {
        const c = text[i]!;
        if (c === "\\") {
          if (text[i + 1] === "\r" && text[i + 2] === "\n") {
            line += 1;
            i += 3;
            continue;
          }
          if (text[i + 1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          break;
        }
        if (c === "\n") {
          line += 1;
          break;
        }
        i += 1;
      }
      if (!closed && !sawConditionalRegion) {
        return {
          kind: "syntax_error",
          line: startLine,
          message:
            quote === '"'
              ? "Unterminated string literal"
              : "Unterminated character literal",
        };
      }
      continue;
    }

    if (ppStack.length === 0) {
      if (ch === "{" || ch === "(") {
        delimStack.push({ ch, line });
      } else if (ch === "}" || ch === ")") {
        const expected = ch === "}" ? "{" : "(";
        const top = delimStack.at(-1);
        if (!top || top.ch !== expected) {
          if (!sawConditionalRegion) {
            return {
              kind: "syntax_error",
              line,
              message: `Unmatched \`${ch}\``,
            };
          }
        } else {
          delimStack.pop();
        }
      }
    }
  }

  if (ppStack.length > 0) {
    return {
      kind: "syntax_error",
      line: ppStack.at(-1)!,
      message: "Unclosed `#if`/`#ifdef` directive (missing `#endif`)",
    };
  }
  if (!sawConditionalRegion && delimStack.length > 0) {
    const unclosed = delimStack.at(-1)!;
    return {
      kind: "syntax_error",
      line: unclosed.line,
      message: `Unclosed \`${unclosed.ch}\``,
    };
  }
  return { kind: "valid" };
}

let pythonSyntaxBin: string | null | undefined;
let shAvailable: boolean | undefined;
let bashAvailable: boolean | undefined;

function checkPythonSyntax(text: string, filename: string): SyntaxCheckResult {
  if (pythonSyntaxBin === null) return { kind: "unsupported" };
  const candidates =
    pythonSyntaxBin !== undefined
      ? [pythonSyntaxBin]
      : process.platform === "win32"
        ? ["python", "python3"]
        : ["python3"];
  const args = [
    "-I",
    "-c",
    "import ast,sys\ntry:\n ast.parse(sys.stdin.read(), filename=sys.argv[1])\nexcept SyntaxError as e:\n sys.stderr.write(f'{e.lineno or 0}:{e.offset or 0}:{e.msg}')\n sys.exit(2)",
    filename,
  ];
  let allMissing = true;
  for (const bin of candidates) {
    try {
      execFileSync(bin, args, {
        input: text,
        encoding: "utf8",
        timeout: 1500,
        stdio: ["pipe", "ignore", "pipe"],
      });
      pythonSyntaxBin = bin;
      return { kind: "valid" };
    } catch (err) {
      const execErr = err as {
        code?: string;
        status?: number | null;
        stderr?: string | Buffer;
      };
      if (execErr.code === "ENOENT") {
        continue;
      }
      if (execErr.status === 2) {
        pythonSyntaxBin = bin;
        const stderr = String(execErr.stderr ?? "").trim();
        const m = /^(\d+):(\d+):(.*)$/su.exec(stderr);
        if (m) {
          const line = Number(m[1]);
          const col = Number(m[2]);
          const msg = m[3]!.trim();
          return {
            kind: "syntax_error",
            ...(line > 0 ? { line } : {}),
            ...(col > 0 ? { column: col } : {}),
            message: (msg || "Invalid Python syntax").slice(0, 140),
          };
        }
        return {
          kind: "syntax_error",
          message: (stderr || "Invalid Python syntax").slice(0, 140),
        };
      }
      allMissing = false;
    }
  }
  if (allMissing) {
    pythonSyntaxBin = null;
  }
  return { kind: "unsupported" };
}

function checkShellSyntax(
  text: string,
  shell: "sh" | "bash",
): SyntaxCheckResult {
  if (process.platform === "win32") return { kind: "unsupported" };
  if (shell === "sh" && shAvailable === false) return { kind: "unsupported" };
  if (shell === "bash" && bashAvailable === false) {
    return { kind: "unsupported" };
  }
  const args = shell === "bash" ? ["--noprofile", "--norc", "-n"] : ["-n"];
  try {
    execFileSync(shell, args, {
      input: text,
      encoding: "utf8",
      timeout: 250,
      stdio: ["pipe", "ignore", "pipe"],
    });
    if (shell === "bash") bashAvailable = true;
    else shAvailable = true;
    return { kind: "valid" };
  } catch (err) {
    const execErr = err as {
      code?: string;
      status?: number | null;
      stderr?: string | Buffer;
    };
    if (execErr.code === "ENOENT") {
      if (shell === "bash") bashAvailable = false;
      else shAvailable = false;
      return { kind: "unsupported" };
    }
    if (typeof execErr.status === "number" && execErr.status > 0) {
      if (shell === "bash") bashAvailable = true;
      else shAvailable = true;
      const stderr = String(execErr.stderr ?? "")
        .trim()
        .split("\n")[0];
      const lineMatch = /\bline\s+(\d+)\b|:(\d+):/iu.exec(stderr ?? "");
      const line = lineMatch ? Number(lineMatch[1] ?? lineMatch[2]) : undefined;
      return {
        kind: "syntax_error",
        ...(line && line > 0 ? { line } : {}),
        message: (stderr || "Invalid shell syntax").slice(0, 140),
      };
    }
    return { kind: "unsupported" };
  }
}

const UNIFIED_HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gmu;

export function parseUnifiedPatchHunks(patch: unknown): UnifiedHunkSpan[] {
  if (typeof patch !== "string" || !patch.includes("@@")) return [];
  const out: UnifiedHunkSpan[] = [];
  UNIFIED_HUNK_RE.lastIndex = 0;
  let m = UNIFIED_HUNK_RE.exec(patch);
  while (m !== null) {
    out.push({
      oldStart: Number(m[1]),
      oldCount: m[2] !== undefined ? Number(m[2]) : 1,
      newStart: Number(m[3]),
      newCount: m[4] !== undefined ? Number(m[4]) : 1,
    });
    m = UNIFIED_HUNK_RE.exec(patch);
  }
  return out;
}

const SINGLE_UNIFIED_HUNK_LINE_RE =
  /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

/** Extract tight new-file changed-line spans from a unified diff body (excluding unchanged context lines). */
export function parseUnifiedPatchChangedLineSpans(
  patch: unknown,
): Array<[number, number]> {
  if (typeof patch !== "string" || !patch.includes("@@")) return [];
  const changedLines: number[] = [];
  let inHunk = false;
  let curNew = 0;
  for (const line of patch.split("\n")) {
    const hm = SINGLE_UNIFIED_HUNK_LINE_RE.exec(line);
    if (hm) {
      inHunk = true;
      curNew = Number(hm[3]);
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) {
      changedLines.push(Math.max(1, curNew));
      curNew += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      changedLines.push(Math.max(1, curNew));
    } else if (line.startsWith(" ")) {
      curNew += 1;
    } else if (line.startsWith("\\")) {
      // "\ No newline at end of file" does not advance line counters.
    } else {
      inHunk = false;
    }
  }
  if (changedLines.length === 0) return [];
  changedLines.sort((a, b) => a - b);
  const spans: Array<[number, number]> = [];
  let lo = changedLines[0]!;
  let hi = lo;
  for (let i = 1; i < changedLines.length; i++) {
    const ln = changedLines[i]!;
    if (ln <= hi + 1) {
      hi = Math.max(hi, ln);
    } else {
      spans.push([lo, hi]);
      lo = ln;
      hi = ln;
    }
  }
  spans.push([lo, hi]);
  return spans;
}

/** Rebase previously tracked changed-line spans through subsequent unified-diff hunks and merge new changed spans. */
export function rebaseEditedLineRanges(
  existing: ReadonlyArray<readonly [number, number]>,
  hunks: readonly UnifiedHunkSpan[],
  newChangedSpans: ReadonlyArray<readonly [number, number]>,
  maxSpans = 16,
): Array<[number, number]> {
  const rebased: Array<[number, number]> = [];
  for (const [origLo, origHi] of existing) {
    let shiftLo = 0;
    let shiftHi = 0;
    let invalidated = false;
    for (const h of hunks) {
      const oldLo = h.oldStart;
      const oldHi = h.oldStart + Math.max(0, h.oldCount - 1);
      const delta = h.newCount - h.oldCount;
      if (h.oldCount === 0) {
        // Pure insertion after line `h.oldStart`.
        if (h.oldStart < origLo) shiftLo += delta;
        if (h.oldStart < origHi) shiftHi += delta;
      } else if (oldHi < origLo) {
        shiftLo += delta;
        shiftHi += delta;
      } else if (oldLo > origHi) {
        // Hunk strictly after this span; no shift.
      } else {
        // Hunk overlaps this prior span; newChangedSpans will cover the updated edit.
        invalidated = true;
        break;
      }
    }
    if (!invalidated) {
      const nextLo = Math.max(1, origLo + shiftLo);
      const nextHi = Math.max(nextLo, origHi + shiftHi);
      rebased.push([nextLo, nextHi]);
    }
  }
  for (const [lo, hi] of newChangedSpans) {
    rebased.push([Math.max(1, lo), Math.max(lo, hi)]);
  }
  if (rebased.length === 0) return [];
  rebased.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [rebased[0]!];
  for (let i = 1; i < rebased.length; i++) {
    const [lo, hi] = rebased[i]!;
    const prev = merged[merged.length - 1]!;
    if (lo <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], hi);
    } else {
      merged.push([lo, hi]);
    }
  }
  return merged.length > maxSpans
    ? merged.slice(merged.length - maxSpans)
    : merged;
}

export function diagnoseTurnEndPostEdit(
  obs: Turn0SuccessfulMutationObservation,
  cwd: string,
  alreadyNotedGitIgnoredPaths?: Set<string>,
): string | null {
  try {
    const realCwd = fs.realpathSync.native(cwd);
    const realTarget = fs.realpathSync.native(obs.absPath);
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
  let rawText: string;
  try {
    stat = fs.statSync(obs.absPath);
    if (!stat.isFile() || stat.size > MAX_SYNTAX_CHECK_BYTES) return null;
    rawText = fs.readFileSync(obs.absPath, "utf8");
  } catch {
    return null;
  }

  const relDisplay =
    obs.rawPath.replace(/^@+/u, "").trim() || path.basename(obs.absPath);
  const postLines = rawText
    .replace(/^\uFEFF/u, "")
    .replace(/\r\n/gu, "\n")
    .split("\n");
  const postSyntax = classifySourceSyntax(relDisplay, rawText);

  // Priority 1: Syntax regression (`valid` -> `syntax_error`, or newly created file with syntax error).
  // Lazily evaluate pre-edit syntax ONLY when post-edit actually has a syntax error (skips 98%+ pre-edit subprocesses!).
  if (postSyntax.kind === "syntax_error") {
    const preSyntaxKind =
      obs.preSyntax ??
      (obs.preRawContent !== undefined
        ? classifySourceSyntax(relDisplay, obs.preRawContent).kind
        : "unsupported");
    if (preSyntaxKind === "valid" || obs.isNewFile === true) {
      const locLabel = postSyntax.line
        ? ` at L${postSyntax.line}${postSyntax.column ? `:${postSyntax.column}` : ""}`
        : "";
      if (
        postSyntax.line &&
        postSyntax.line >= 1 &&
        postSyntax.line <= postLines.length
      ) {
        const snippet = formatLineBlock(
          postLines,
          postSyntax.line - 3,
          postSyntax.line + 1,
          320,
        );
        return `${POST_EDIT_SYNTAX_MARKER} in ${relDisplay}${locLabel} — ${postSyntax.message}]\n${snippet}`;
      }
      return `${POST_EDIT_SYNTAX_MARKER} in ${relDisplay}${locLabel} — ${postSyntax.message}]`;
    }
    return null;
  }

  // Priority 1.5: Git-ignored target provenance fact (neutral across git-diff and system-state tasks).
  // Emitted at most once per session per path when a dedup set is provided.
  if (
    !alreadyNotedGitIgnoredPaths?.has(obs.absPath) &&
    isGitIgnoredTarget(obs.absPath, cwd)
  ) {
    alreadyNotedGitIgnoredPaths?.add(obs.absPath);
    return `${POST_EDIT_IGNORED_MARKER} — ${relDisplay} is matched by .gitignore]`;
  }

  // Priority 2: Cross-file broken relative import / removed export contract sensor.
  const contractDiagnostic = diagnoseModuleContractBreakage(
    obs,
    relDisplay,
    rawText,
    cwd,
  );
  if (contractDiagnostic) return contractDiagnostic;

  // Priority 3: Edit-chain line-number drift sensor (only on incremental `edit` of files read with windowed `offset`/`limit`
  // after substantial accumulated drift — silent on normal content-anchored edits and full-file reads).
  if (obs.toolName !== "edit" || obs.hadWindowedRead !== true) return null;

  const turnNetDelta =
    obs.preLineCount !== null
      ? postLines.length - obs.preLineCount
      : obs.hunks.reduce((sum, h) => sum + (h.newCount - h.oldCount), 0);
  const lastHunk = obs.hunks.at(-1);
  const anchorNewLine = lastHunk
    ? lastHunk.newStart + Math.max(0, lastHunk.newCount - 1)
    : 0;
  const trailingLines = postLines.length - anchorNewLine;

  if (trailingLines < 15) return null;

  const cumulativeChainShift =
    obs.runEditCountSinceFullRead >= 3 &&
    Math.abs(obs.cumulativeLineDeltaSinceRead) >= 15;
  const largeWindowedBlockShift = Math.abs(turnNetDelta) >= 24;

  if (!cumulativeChainShift && !largeWindowedBlockShift) {
    return null;
  }

  const fmtSigned = (n: number) => (n >= 0 ? `+${n}` : `${n}`);
  const tailShiftDelta =
    obs.turnEditCountOnFile > 1 ? (obs.lastCallLineDelta ?? 0) : turnNetDelta;
  const belowNote =
    anchorNewLine > 0 && tailShiftDelta !== 0
      ? `; lines below L${anchorNewLine} shifted by ${fmtSigned(tailShiftDelta)}`
      : "";
  return `${EDIT_CHAIN_DRIFT_MARKER} ${relDisplay} now ${postLines.length} lines (net ${fmtSigned(obs.cumulativeLineDeltaSinceRead)} across ${obs.runEditCountSinceFullRead} edit(s) since last full read${belowNote} — re-anchor line numbers before offset reads)]`;
}

const CONTRACT_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  "coverage",
  ".cache",
  "out",
  "vendor",
  ".pi",
  ".venv",
  "venv",
]);

const CONTRACT_SOURCE_EXTS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
] as const;

const CONTRACT_DISK_EXT_CANDIDATES = [
  ...CONTRACT_SOURCE_EXTS,
  ".d.ts",
  ".d.mts",
  ".d.cts",
  ".json",
] as const;

const CONTRACT_JS_FALLBACK_MAP: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx", ".d.ts", ".js", ".jsx"],
  ".jsx": [".tsx", ".jsx"],
  ".mjs": [".mts", ".d.mts", ".mjs"],
  ".cjs": [".cts", ".d.cts", ".cjs"],
};

const MAX_CONTRACT_CONSUMER_SCAN_FILES = 400;
const MAX_CONTRACT_CONSUMER_SCAN_MS = 30;

export interface LocalModuleImportEdge {
  readonly specifier: string;
  readonly line: number;
  readonly importedSymbols: readonly string[];
  readonly isStarReExport: boolean;
  readonly reExportMap: ReadonlyMap<string, string>;
}

export interface StaticModuleContract {
  readonly exports: ReadonlySet<string>;
  readonly completeStaticExports: boolean;
  readonly hasDynamicExports: boolean;
  readonly localImports: readonly LocalModuleImportEdge[];
}

export interface PreEditModuleContractSample {
  readonly preExports?: ReadonlySet<string>;
  readonly preCompleteStaticExports?: boolean;
  readonly preUnresolvedSpecifiers?: ReadonlySet<string>;
  readonly preMissingImportedSymbols?: ReadonlySet<string>;
}

function isStaticJsTsModulePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  if (
    lower.endsWith(".d.ts") ||
    lower.endsWith(".d.mts") ||
    lower.endsWith(".d.cts")
  ) {
    return false;
  }
  return CONTRACT_SOURCE_EXTS.some((ext) => lower.endsWith(ext));
}

function blankCommentsAndTemplatesPreserveLines(src: string): string {
  const chars = Array.from(src);
  const n = chars.length;
  let i = 0;
  let prevNonWs = "";
  let prevKeyword = "";
  const regexKeywords = new Set([
    "return",
    "case",
    "throw",
    "typeof",
    "void",
    "delete",
    "in",
    "of",
    "instanceof",
    "new",
    "yield",
    "await",
    "else",
  ]);
  const canStartRegex = () =>
    !prevNonWs ||
    "([{:;,=!?&|+-%*^~<>".includes(prevNonWs) ||
    regexKeywords.has(prevKeyword);

  while (i < n) {
    const ch = chars[i]!;
    const next = chars[i + 1];
    if (ch === "/" && next === "/") {
      chars[i] = " ";
      chars[i + 1] = " ";
      i += 2;
      while (i < n && chars[i] !== "\n") {
        if (chars[i] !== "\r") chars[i] = " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      chars[i] = " ";
      chars[i + 1] = " ";
      i += 2;
      while (i < n && !(chars[i] === "*" && chars[i + 1] === "/")) {
        if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
        i += 1;
      }
      if (i < n) {
        chars[i] = " ";
        if (i + 1 < n) chars[i + 1] = " ";
        i += 2;
      }
      continue;
    }
    if (ch === "/" && canStartRegex()) {
      i += 1;
      let inClass = false;
      while (i < n && chars[i] !== "\n" && chars[i] !== "\r") {
        const rc = chars[i]!;
        if (rc === "\\") {
          chars[i] = " ";
          if (i + 1 < n && chars[i + 1] !== "\n" && chars[i + 1] !== "\r") {
            chars[i + 1] = " ";
            i += 2;
            continue;
          }
          i += 1;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) {
          i += 1;
          while (i < n && /[A-Za-z]/u.test(chars[i]!)) i += 1;
          break;
        }
        chars[i] = " ";
        i += 1;
      }
      prevNonWs = "/";
      prevKeyword = "";
      continue;
    }
    if (ch === "`") {
      // Blank template literal interiors so embedded code snippets never masquerade as imports/exports.
      i += 1;
      while (i < n && chars[i] !== "`") {
        if (chars[i] === "\\") {
          chars[i] = " ";
          if (i + 1 < n && chars[i + 1] !== "\n" && chars[i + 1] !== "\r") {
            chars[i + 1] = " ";
            i += 2;
            continue;
          }
          i += 1;
          continue;
        }
        if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
        i += 1;
      }
      if (i < n) i += 1;
      prevNonWs = "`";
      prevKeyword = "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      i += 1;
      while (i < n && chars[i] !== q && chars[i] !== "\n") {
        if (chars[i] === "\\") {
          i += 2;
          continue;
        }
        i += 1;
      }
      if (i < n && chars[i] === q) i += 1;
      prevNonWs = q;
      prevKeyword = "";
      continue;
    }
    if (/[A-Za-z_$]/u.test(ch)) {
      let word = ch;
      i += 1;
      while (i < n && /[\w$]/u.test(chars[i]!)) {
        word += chars[i]!;
        i += 1;
      }
      prevNonWs = word[word.length - 1]!;
      prevKeyword = word;
      continue;
    }
    if (!/\s/u.test(ch)) {
      prevNonWs = ch;
      prevKeyword = "";
    }
    i += 1;
  }
  return chars.join("");
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function offsetToLine(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((lineStarts[mid] ?? 0) <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(0, hi) + 1;
}

function parseBraceClausePairs(
  clauseText: string,
): Array<{ readonly orig: string; readonly alias: string }> {
  const out: Array<{ readonly orig: string; readonly alias: string }> = [];
  for (const rawPart of clauseText.split(",")) {
    let part = rawPart.trim();
    if (!part) continue;
    if (/^type\s+/u.test(part)) {
      part = part.replace(/^type\s+/u, "").trim();
    }
    const asMatch = /^([A-Za-z_$][\w$]*|\*)\s+as\s+([A-Za-z_$][\w$]*)$/u.exec(
      part,
    );
    if (asMatch) {
      out.push({ orig: asMatch[1]!, alias: asMatch[2]! });
    } else if (/^[A-Za-z_$][\w$]*$/u.test(part)) {
      out.push({ orig: part, alias: part });
    }
  }
  return out;
}

export function extractStaticModuleContract(
  rawContent: string,
): StaticModuleContract {
  const clean = blankCommentsAndTemplatesPreserveLines(
    rawContent.replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n"),
  );
  const lineStarts = buildLineStarts(clean);
  const exports = new Set<string>();
  const localImports: LocalModuleImportEdge[] = [];
  let hasStarReExport = false;
  let hasDynamicExports =
    /\b(?:module\.exports|exports\.[A-Za-z_$]|Object\.defineProperty\s*\(\s*exports\b)/u.test(
      clean,
    );

  if (/(?:^|[\n;])\s*export\s+default\b/u.test(clean)) {
    exports.add("default");
  }

  const directDeclRe =
    /(?:^|[\n;])\s*export\s+(?:declare\s+)?(?:async\s+)?(?:function\s*\*?|const\s+enum|enum|interface|type|namespace|(?:abstract\s+)?class)\s+([A-Za-z_$][\w$]*)/gu;
  for (const m of clean.matchAll(directDeclRe)) {
    if (m[1]) exports.add(m[1]);
  }

  const varDeclStmtRe =
    /(?:^|[\n;])\s*export\s+(?:declare\s+)?(?:const|let|var)\s+(?!enum\b)([^\n;]+)/gu;
  for (const m of clean.matchAll(varDeclStmtRe)) {
    const head = (m[1] ?? "").trim();
    if (head.startsWith("{") || head.startsWith("[")) {
      hasDynamicExports = true;
      continue;
    }
    const identMatch = /^([A-Za-z_$][\w$]*)/u.exec(head);
    if (identMatch?.[1]) {
      exports.add(identMatch[1]);
    }
    // Conservative depth-0 scan for multi-declarator `export const a = 1, b = 2`
    // without mistaking object literal keys `{ a: 1, b: 2 }` for exported names!
    let depth = 0;
    for (let i = 0; i < head.length; i++) {
      const ch = head[i]!;
      if (ch === "{" || ch === "(" || ch === "[") {
        depth += 1;
      } else if (ch === "}" || ch === ")" || ch === "]") {
        depth = Math.max(0, depth - 1);
      } else if (ch === "," && depth === 0) {
        const rest = head.slice(i + 1).trimStart();
        const extraMatch = /^([A-Za-z_$][\w$]*)\s*(?:=|:|,|$)/u.exec(rest);
        if (extraMatch?.[1]) {
          exports.add(extraMatch[1]);
        }
      }
    }
  }

  const localExportClauseRe =
    /(?:^|[\n;])\s*export\s+(?:type\s+)?\{([^}]*)\}(?!\s*from\b)/gu;
  for (const m of clean.matchAll(localExportClauseRe)) {
    for (const pair of parseBraceClausePairs(m[1] ?? "")) {
      if (pair.alias && pair.alias !== "*") exports.add(pair.alias);
    }
  }

  const reExportStmtRe =
    /(?:^|\n)\s*export\s+(?:type\s+)?(?:\*(?:\s+as\s+([A-Za-z_$][\w$]*))?|\{([^}]*)\})\s*from\s*["']([^"']+)["']/gu;
  for (const m of clean.matchAll(reExportStmtRe)) {
    const starAlias = m[1];
    const namedClause = m[2];
    const specifier = m[3] ?? "";
    const line = offsetToLine(lineStarts, m.index + m[0].indexOf("export"));
    const isRelative =
      specifier.startsWith("./") || specifier.startsWith("../");

    if (namedClause !== undefined) {
      const pairs = parseBraceClausePairs(namedClause);
      const importedSymbols: string[] = [];
      const reExportMap = new Map<string, string>();
      for (const p of pairs) {
        if (p.alias && p.alias !== "*") exports.add(p.alias);
        if (p.orig && p.orig !== "*") {
          importedSymbols.push(p.orig);
          reExportMap.set(p.alias, p.orig);
        }
      }
      if (isRelative) {
        localImports.push({
          specifier,
          line,
          importedSymbols,
          isStarReExport: false,
          reExportMap,
        });
      }
    } else if (starAlias) {
      exports.add(starAlias);
      if (isRelative) {
        localImports.push({
          specifier,
          line,
          importedSymbols: [],
          isStarReExport: false,
          reExportMap: new Map(),
        });
      }
    } else {
      hasStarReExport = true;
      if (isRelative) {
        localImports.push({
          specifier,
          line,
          importedSymbols: [],
          isStarReExport: true,
          reExportMap: new Map(),
        });
      }
    }
  }

  const sideEffectImportRe = /(?:^|\n)\s*import\s*["'](\.\.?\/[^"']+)["']/gu;
  for (const m of clean.matchAll(sideEffectImportRe)) {
    localImports.push({
      specifier: m[1]!,
      line: offsetToLine(lineStarts, m.index + m[0].indexOf("import")),
      importedSymbols: [],
      isStarReExport: false,
      reExportMap: new Map(),
    });
  }

  const importStmtRe =
    /(?:^|[\n;])\s*import\s+(?:type\s+)?([^;"']+?)\s+from\s*["'](\.\.?\/[^"']+)["']/gu;
  for (const m of clean.matchAll(importStmtRe)) {
    const clause = (m[1] ?? "").trim();
    if (
      !clause ||
      clause.includes(";") ||
      /\b(?:import|from)\s/u.test(clause)
    ) {
      continue;
    }
    const specifier = m[2]!;
    const line = offsetToLine(lineStarts, m.index + m[0].indexOf("import"));
    const importedSymbols: string[] = [];
    const braceStart = clause.indexOf("{");
    const braceEnd = clause.lastIndexOf("}");
    if (braceStart >= 0 && braceEnd > braceStart) {
      const prefix = clause.slice(0, braceStart).replace(/,\s*$/u, "").trim();
      if (prefix && /^[A-Za-z_$][\w$]*$/u.test(prefix)) {
        importedSymbols.push("default");
      }
      for (const pair of parseBraceClausePairs(
        clause.slice(braceStart + 1, braceEnd),
      )) {
        if (pair.orig && pair.orig !== "*") {
          importedSymbols.push(pair.orig);
        }
      }
    } else if (!/^\*\s+as\s+[A-Za-z_$][\w$]*$/u.test(clause)) {
      if (/^[A-Za-z_$][\w$]*$/u.test(clause)) {
        importedSymbols.push("default");
      }
    }
    localImports.push({
      specifier,
      line,
      importedSymbols,
      isStarReExport: false,
      reExportMap: new Map(),
    });
  }

  const dynamicLocalImportRe =
    /\b(?:import|require)\s*\(\s*["'](\.\.?\/[^"']+)["']\s*\)/gu;
  for (const m of clean.matchAll(dynamicLocalImportRe)) {
    localImports.push({
      specifier: m[1]!,
      line: offsetToLine(lineStarts, m.index),
      importedSymbols: [],
      isStarReExport: false,
      reExportMap: new Map(),
    });
  }

  return {
    exports,
    completeStaticExports: !hasStarReExport && !hasDynamicExports,
    hasDynamicExports,
    localImports,
  };
}

function resolveLocalModuleOnDisk(
  fromAbsFile: string,
  specifier: string,
  realCwd: string,
): string | null {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return null;
  const cleanSpec = specifier.split(/[?#]/u, 1)[0] ?? "";
  if (!cleanSpec) return null;
  const baseAbs = path.resolve(path.dirname(fromAbsFile), cleanSpec);

  const checkFile = (candidate: string): string | null => {
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile()) return null;
      const real = fs.realpathSync.native(candidate);
      if (real !== realCwd && !real.startsWith(`${realCwd}${path.sep}`)) {
        return null;
      }
      return real;
    } catch {
      return null;
    }
  };

  const direct = checkFile(baseAbs);
  if (direct) return direct;

  const ext = path.extname(baseAbs).toLowerCase();
  const fallbacks = ext ? CONTRACT_JS_FALLBACK_MAP[ext] : undefined;
  if (fallbacks) {
    const stem = baseAbs.slice(0, -ext.length);
    for (const candExt of fallbacks) {
      const hit = checkFile(stem + candExt);
      if (hit) return hit;
    }
  }

  for (const candExt of CONTRACT_DISK_EXT_CANDIDATES) {
    const hit = checkFile(baseAbs + candExt);
    if (hit) return hit;
  }
  for (const candExt of CONTRACT_DISK_EXT_CANDIDATES) {
    if (candExt === ".json") continue;
    const hit = checkFile(path.join(baseAbs, `index${candExt}`));
    if (hit) return hit;
  }

  // Local workspace sub-package directory with its own package.json (e.g. `../../hooks` -> `hooks/package.json`).
  // Return `pkgJsonReal` directly so the path resolves as valid without triggering false missing-export
  // alarms when a TS file imports types/interfaces declared in separate `.d.ts` files alongside JS `main`/`module`.
  const pkgJsonReal = checkFile(path.join(baseAbs, "package.json"));
  if (pkgJsonReal) {
    return pkgJsonReal;
  }
  return null;
}

function collectResolvedModuleExports(
  absFile: string,
  realCwd: string,
  depth = 0,
  visited = new Set<string>(),
): { readonly exports: ReadonlySet<string>; readonly complete: boolean } {
  if (depth > 3 || visited.has(absFile) || !isStaticJsTsModulePath(absFile)) {
    return { exports: new Set(), complete: false };
  }
  visited.add(absFile);
  let raw: string;
  try {
    const st = fs.statSync(absFile);
    if (!st.isFile() || st.size > MAX_SYNTAX_CHECK_BYTES) {
      return { exports: new Set(), complete: false };
    }
    raw = fs.readFileSync(absFile, "utf8");
  } catch {
    return { exports: new Set(), complete: false };
  }
  const contract = extractStaticModuleContract(raw);
  const exports = new Set(contract.exports);
  let complete = !contract.hasDynamicExports;
  for (const imp of contract.localImports) {
    if (!imp.isStarReExport) continue;
    const subAbs = resolveLocalModuleOnDisk(absFile, imp.specifier, realCwd);
    if (!subAbs) {
      complete = false;
      continue;
    }
    const sub = collectResolvedModuleExports(
      subAbs,
      realCwd,
      depth + 1,
      visited,
    );
    for (const sym of sub.exports) {
      if (sym !== "default") exports.add(sym);
    }
    if (!sub.complete) complete = false;
  }
  return { exports, complete };
}

export function samplePreEditModuleContract(
  filePath: string,
  absPath: string,
  rawContent: string,
  cwd: string,
): PreEditModuleContractSample {
  if (!isStaticJsTsModulePath(filePath)) return {};
  let realCwd: string;
  try {
    realCwd = fs.realpathSync.native(cwd);
  } catch {
    return {};
  }
  const contract = extractStaticModuleContract(rawContent);
  const unresolvedSpecifiers = new Set<string>();
  const missingImportedSymbols = new Set<string>();
  for (const imp of contract.localImports) {
    const resolved = resolveLocalModuleOnDisk(absPath, imp.specifier, realCwd);
    if (!resolved) {
      unresolvedSpecifiers.add(imp.specifier);
      continue;
    }
    if (imp.importedSymbols.length > 0 && isStaticJsTsModulePath(resolved)) {
      const targetExports = collectResolvedModuleExports(resolved, realCwd);
      if (targetExports.complete) {
        for (const sym of imp.importedSymbols) {
          if (!targetExports.exports.has(sym)) {
            missingImportedSymbols.add(`${imp.specifier}::${sym}`);
          }
        }
      }
    }
  }
  return {
    preExports: contract.exports,
    preCompleteStaticExports: contract.completeStaticExports,
    preUnresolvedSpecifiers: unresolvedSpecifiers,
    preMissingImportedSymbols: missingImportedSymbols,
  };
}

function diagnoseModuleContractBreakage(
  obs: Turn0SuccessfulMutationObservation,
  relDisplay: string,
  rawText: string,
  cwd: string,
): string | null {
  if (!isStaticJsTsModulePath(relDisplay)) return null;
  let realCwd: string;
  let realTarget: string;
  try {
    realCwd = fs.realpathSync.native(cwd);
    realTarget = fs.realpathSync.native(obs.absPath);
  } catch {
    return null;
  }

  const postContract = extractStaticModuleContract(rawText);

  // Check A: Newly broken outgoing relative imports in the mutated module itself.
  for (const imp of postContract.localImports) {
    const resolved = resolveLocalModuleOnDisk(
      realTarget,
      imp.specifier,
      realCwd,
    );
    if (!resolved) {
      if (!obs.preUnresolvedSpecifiers?.has(imp.specifier)) {
        return `${POST_EDIT_CONTRACT_MARKER} in ${relDisplay} at L${imp.line} — relative import "${imp.specifier}" does not resolve on disk]`;
      }
      continue;
    }
    if (imp.importedSymbols.length > 0 && isStaticJsTsModulePath(resolved)) {
      const targetExports = collectResolvedModuleExports(resolved, realCwd);
      if (targetExports.complete) {
        for (const sym of imp.importedSymbols) {
          const key = `${imp.specifier}::${sym}`;
          if (
            !targetExports.exports.has(sym) &&
            !obs.preMissingImportedSymbols?.has(key)
          ) {
            const avail = [...targetExports.exports].sort().slice(0, 8);
            const availNote =
              avail.length > 0
                ? ` (exported: ${avail.join(", ")}${targetExports.exports.size > avail.length ? ", …" : ""})`
                : "";
            return `${POST_EDIT_CONTRACT_MARKER} in ${relDisplay} at L${imp.line} — "${sym}" is not exported by "${imp.specifier}"${availNote}]`;
          }
        }
      }
    }
  }

  // Check B: Removed direct exports still imported by another workspace file at turn end.
  if (
    !obs.preExports ||
    !obs.preCompleteStaticExports ||
    !postContract.completeStaticExports
  ) {
    return null;
  }
  const removedExports = [...obs.preExports].filter(
    (sym) => !postContract.exports.has(sym),
  );
  if (removedExports.length === 0) return null;

  const deadline = performance.now() + MAX_CONTRACT_CONSUMER_SCAN_MS;
  const brokenSites: string[] = [];
  let scannedFiles = 0;

  const queue: string[] = [realCwd];
  const seenDirs = new Set<string>();

  while (
    queue.length > 0 &&
    scannedFiles < MAX_CONTRACT_CONSUMER_SCAN_FILES &&
    performance.now() < deadline &&
    brokenSites.length < 4
  ) {
    const dir = queue.shift()!;
    if (seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (
        scannedFiles >= MAX_CONTRACT_CONSUMER_SCAN_FILES ||
        performance.now() >= deadline ||
        brokenSites.length >= 4
      ) {
        break;
      }
      if (CONTRACT_SKIP_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        queue.push(fullPath);
        continue;
      }
      if (!entry.isFile() || !isStaticJsTsModulePath(entry.name)) continue;
      let realFile: string;
      let rawConsumer: string;
      try {
        realFile = fs.realpathSync.native(fullPath);
        if (realFile === realTarget) continue;
        if (
          realFile !== realCwd &&
          !realFile.startsWith(`${realCwd}${path.sep}`)
        ) {
          continue;
        }
        const st = fs.statSync(realFile);
        if (!st.isFile() || st.size > MAX_SYNTAX_CHECK_BYTES) continue;
        scannedFiles += 1;
        rawConsumer = fs.readFileSync(realFile, "utf8");
      } catch {
        continue;
      }

      if (!removedExports.some((sym) => rawConsumer.includes(sym))) continue;
      const consumerContract = extractStaticModuleContract(rawConsumer);
      for (const imp of consumerContract.localImports) {
        const hitSym = imp.importedSymbols.find((s) =>
          removedExports.includes(s),
        );
        if (!hitSym) continue;
        const resolved = resolveLocalModuleOnDisk(
          realFile,
          imp.specifier,
          realCwd,
        );
        if (!resolved) continue;
        let reachesTarget = resolved === realTarget;
        if (!reachesTarget && isStaticJsTsModulePath(resolved)) {
          // Check 1-hop barrel (`export * from` or `export { sym } from` pointing to realTarget)
          try {
            const barrelRaw = fs.readFileSync(resolved, "utf8");
            const barrelContract = extractStaticModuleContract(barrelRaw);
            if (!barrelContract.exports.has(hitSym)) {
              for (const bImp of barrelContract.localImports) {
                if (
                  bImp.isStarReExport &&
                  resolveLocalModuleOnDisk(
                    resolved,
                    bImp.specifier,
                    realCwd,
                  ) === realTarget
                ) {
                  reachesTarget = true;
                  break;
                }
              }
            } else {
              for (const bImp of barrelContract.localImports) {
                if (
                  bImp.reExportMap.get(hitSym) === hitSym &&
                  resolveLocalModuleOnDisk(
                    resolved,
                    bImp.specifier,
                    realCwd,
                  ) === realTarget
                ) {
                  reachesTarget = true;
                  break;
                }
              }
            }
          } catch {
            // ignore unreadable barrel
          }
        }
        if (reachesTarget) {
          const consumerRel = path
            .relative(realCwd, realFile)
            .split(path.sep)
            .join("/");
          brokenSites.push(
            `${consumerRel}:L${imp.line} still imports "${hitSym}"`,
          );
          if (brokenSites.length >= 4) break;
        }
      }
    }
  }

  if (brokenSites.length === 0) return null;
  return `${POST_EDIT_CONTRACT_MARKER} after editing ${relDisplay} — ${brokenSites.join("; ")}]`;
}

const GIT_IGNORE_CACHE_MAX = 256;
const gitIgnoreCache = new Map<string, boolean>();

function putGitIgnoreCache(cacheKey: string, ignored: boolean) {
  if (gitIgnoreCache.size >= GIT_IGNORE_CACHE_MAX) {
    const oldest = gitIgnoreCache.keys().next().value;
    if (oldest !== undefined) gitIgnoreCache.delete(oldest);
  }
  gitIgnoreCache.set(cacheKey, ignored);
}

function resolveWorkspaceRelPath(
  absPath: string,
  realCwd: string,
): string | null {
  try {
    const realTarget = fs.realpathSync.native(absPath);
    if (
      realTarget === realCwd ||
      !realTarget.startsWith(`${realCwd}${path.sep}`)
    ) {
      return null;
    }
    const rel = path.relative(realCwd, realTarget).split(path.sep).join("/");
    if (!rel || rel.startsWith(".git/")) return null;
    return rel;
  } catch {
    return null;
  }
}

/**
 * Batch-preloads `.gitignore` membership for multiple modified workspace paths
 * in a single `git check-ignore --stdin -z` subprocess (N -> 1).
 */
export function preloadGitIgnoredTargets(
  absPaths: readonly string[],
  cwd: string,
): void {
  if (absPaths.length <= 1) return;
  let realCwd: string;
  try {
    realCwd = fs.realpathSync.native(cwd);
  } catch {
    return;
  }
  let gitIgnoreMtime = 0;
  try {
    gitIgnoreMtime = fs.statSync(path.join(cwd, ".gitignore")).mtimeMs;
  } catch {
    gitIgnoreMtime = 0;
  }
  const uncached: Array<{ readonly rel: string; readonly cacheKey: string }> =
    [];
  const seenRel = new Set<string>();
  for (const absPath of absPaths) {
    const rel = resolveWorkspaceRelPath(absPath, realCwd);
    if (!rel || seenRel.has(rel)) continue;
    seenRel.add(rel);
    const cacheKey = `${cwd}\0${gitIgnoreMtime}\0${rel}`;
    if (gitIgnoreCache.has(cacheKey)) continue;
    uncached.push({ rel, cacheKey });
  }
  if (uncached.length === 0) return;

  const ignoredRels = new Set<string>();
  try {
    const stdout = execFileSync("git", ["check-ignore", "--stdin", "-z"], {
      cwd,
      input: `${uncached.map((u) => u.rel).join("\0")}\0`,
      encoding: "utf8",
      timeout: 400,
      stdio: ["pipe", "pipe", "ignore"],
    });
    for (const entry of stdout.split("\0")) {
      if (entry) ignoredRels.add(entry);
    }
  } catch (err) {
    const execErr = err as { status?: number | null };
    // Only exit 1 proves none of the queried paths are ignored.
    // Exit 128 (repo/pathspec error), timeout, or other failures remain unknown
    // and must NOT pollute the cache for valid sibling paths.
    if (execErr.status !== 1) {
      return;
    }
  }
  for (const item of uncached) {
    putGitIgnoreCache(item.cacheKey, ignoredRels.has(item.rel));
  }
}

function isGitIgnoredTarget(absPath: string, cwd: string): boolean {
  let rel: string | null;
  try {
    const realCwd = fs.realpathSync.native(cwd);
    rel = resolveWorkspaceRelPath(absPath, realCwd);
  } catch {
    return false;
  }
  if (!rel) return false;
  let gitIgnoreMtime = 0;
  try {
    gitIgnoreMtime = fs.statSync(path.join(cwd, ".gitignore")).mtimeMs;
  } catch {
    gitIgnoreMtime = 0;
  }
  const cacheKey = `${cwd}\0${gitIgnoreMtime}\0${rel}`;
  const cached = gitIgnoreCache.get(cacheKey);
  if (cached !== undefined) return cached;

  let ignored = false;
  try {
    execFileSync("git", ["check-ignore", "-q", "--", rel], {
      cwd,
      stdio: "ignore",
      timeout: 400,
    });
    ignored = true;
  } catch {
    // Exit 1 = not ignored; exit 128 = not a git repo; timeout = fail open.
    ignored = false;
  }
  putGitIgnoreCache(cacheKey, ignored);
  return ignored;
}
