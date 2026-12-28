import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { VerificationOutcome } from "./verification-evidence.ts";

export const PROJECTED_OUTPUT_MARKER = "[projected ";
export const GROUPED_LINES_MARKER = "[... grouped ";
export const RESCUED_HEAD_MARKER =
  "[rescued first root-cause diagnostic(s) from omitted lines";
export const RESCUED_MIDDLE_MARKER =
  "[rescued diagnostic(s) from omitted middle";
export const EDIT_ATTRIBUTION_MARKER = "[edit attribution]";
export const MIN_TURN0_PROJECTION_CHARS = 12_288; // 12 KiB
export const MIN_TURN0_SAVED_CHARS = 6_144; // 6 KiB minimum savings
export const MIN_TURN0_TEST_PROJECTION_CHARS = 2_560; // 2.5 KiB for verbose passing test suites
export const MIN_TURN0_TEST_SAVED_CHARS = 1_280; // 1.25 KiB minimum test-suite savings
export const MIN_TURN0_LOSSLESS_GREP_CHARS = 2_048; // 2 KiB for lossless file-grouped grep hits
export const MIN_TURN0_LOSSLESS_GREP_SAVED_CHARS = 512;
export const MIN_TURN0_TEMPLATE_DOMINANT_CHARS = 6_144; // 6 KiB when >=80% lines share one template
export const MIN_TURN0_TEMPLATE_DOMINANT_SAVED_CHARS = 2_560;
export const MAX_TURN0_SINGLE_LINE_CHARS = 1_200; // Clip minified JS / .js.map / huge single-line blobs
export const CLIPPED_LINE_PREVIEW_CHARS = 200;
export const CLIPPED_LINE_TAIL_CHARS = 160;
export const MIN_MONSTER_LINE_SAVED_CHARS = 4_096; // 4 KiB minimum savings for monster-line clipping
export const MAX_TURN0_PROJECTED_RATIO = 0.65;
const MIN_PASS_UNITS_FOR_FAST_GATE = 12;
const MIN_CONTIGUOUS_PASS_UNITS_TO_GROUP = 6;

const MONSTER_LINE_DIAGNOSTIC_RE =
  /\b(?:FATAL|ERROR|Exception|AssertionError|TypeError|SyntaxError|ReferenceError|panic|FAILED)\b/u;

const PASS_UNIT_EXCLUSION_RE =
  /\b(?:warn|warning|warnings|deprecated|deprecation|skip|skipped|todo|pending|xfail|xpass|flaky|retry|retried|unhandled|leak|leaked|stderr)\b/iu;
const TAP_CLEAN_YAML_INTERIOR_RE =
  /^\s*(?:duration_ms:\s*\d+(?:\.\d+)?|type:\s*['"]?(?:test|suite)['"]?)\s*$/u;

const MAX_OFFLOADED_LOG_FILES = 64;
const MAX_OFFLOADED_LOG_BYTES = 2 * 1024 * 1024;
const OFFLOAD_PRUNE_INTERVAL = 16;
const offloadWritesSincePruneByDir = new Map<string, number>();

function clampUtf8Bytes(text: string, maxBytes: number): Buffer {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return buf;
  // Walk back past any UTF-8 continuation bytes (10xxxxxx) so we never split a code point.
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end);
}

export interface OffloadedToolOutputResult {
  readonly path: string;
  readonly sourceBytes: number;
  readonly retainedBytes: number;
  readonly truncated: boolean;
}

export function formatOffloadPathNote(
  offloadPath: string | undefined,
  offload?: OffloadedToolOutputResult,
): string {
  if (!offloadPath) return "";
  if (offload?.truncated) {
    const retainedMiB = (offload.retainedBytes / (1024 * 1024)).toFixed(1);
    const sourceMiB = (offload.sourceBytes / (1024 * 1024)).toFixed(1);
    return `; retained first ${retainedMiB} MiB of ${sourceMiB} MiB: ${offloadPath} (inspect via read/grep)`;
  }
  return `; full output: ${offloadPath} (inspect via read/grep)`;
}

export function persistOffloadedToolOutputDetailed(options: {
  readonly rootDir: string;
  readonly sessionScope?: string;
  readonly entryId: string;
  readonly rawText: string;
}): OffloadedToolOutputResult | undefined {
  try {
    const dir = path.join(options.rootDir, "cache", "openpi", "offloaded-logs");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const safeScope = (options.sessionScope ?? "session")
      .replace(/[^A-Za-z0-9_-]+/g, "")
      .slice(0, 16);
    const safeEntry = options.entryId
      .replace(/[^A-Za-z0-9_-]+/g, "")
      .slice(0, 24);
    const sourceBuf = Buffer.from(options.rawText, "utf8");
    const sourceBytes = sourceBuf.length;
    const digest8 = createHash("sha256")
      .update(sourceBuf)
      .digest("hex")
      .slice(0, 8);
    const target = path.join(
      dir,
      `${safeScope || "s"}-${safeEntry || "e"}-${digest8}.log`,
    );
    const payloadBuf =
      sourceBytes <= MAX_OFFLOADED_LOG_BYTES
        ? sourceBuf
        : clampUtf8Bytes(options.rawText, MAX_OFFLOADED_LOG_BYTES);
    const retainedBytes = payloadBuf.length;
    const truncated = retainedBytes < sourceBytes;
    if (!fs.existsSync(target)) {
      const tmp = `${target}.tmp-${randomBytes(4).toString("hex")}`;
      fs.writeFileSync(tmp, payloadBuf, { mode: 0o600 });
      fs.renameSync(tmp, target);

      // Reconcile directory occupancy on the first write per process so short-lived
      // processes still enforce the persistent bound, then amortize every 16 writes.
      const prevWrites = offloadWritesSincePruneByDir.get(dir);
      const writes =
        prevWrites === undefined ? OFFLOAD_PRUNE_INTERVAL : prevWrites + 1;
      if (writes >= OFFLOAD_PRUNE_INTERVAL) {
        offloadWritesSincePruneByDir.set(dir, 0);
        const entries = fs
          .readdirSync(dir)
          .filter((f) => f.endsWith(".log") && !f.includes(".tmp-"));
        if (entries.length > MAX_OFFLOADED_LOG_FILES) {
          const withMtime = entries
            .map((name) => {
              const full = path.join(dir, name);
              try {
                return { full, mtimeMs: fs.statSync(full).mtimeMs };
              } catch {
                return { full, mtimeMs: 0 };
              }
            })
            .sort((a, b) => a.mtimeMs - b.mtimeMs);
          const toDelete = withMtime.slice(
            0,
            entries.length - MAX_OFFLOADED_LOG_FILES,
          );
          for (const item of toDelete) {
            try {
              fs.rmSync(item.full, { force: true });
            } catch {
              // Best-effort cache eviction
            }
          }
        }
      } else {
        offloadWritesSincePruneByDir.set(dir, writes);
      }
    }
    return { path: target, sourceBytes, retainedBytes, truncated };
  } catch {
    return undefined;
  }
}

export function persistOffloadedToolOutput(options: {
  readonly rootDir: string;
  readonly sessionScope?: string;
  readonly entryId: string;
  readonly rawText: string;
}): string | undefined {
  return persistOffloadedToolOutputDetailed(options)?.path;
}

const HEAD_PROTECTED_LINES = 16;
const TAIL_PROTECTED_LINES = 24;
const DIAGNOSTIC_HALO_LINES = 3;
const MIN_TEMPLATE_TOTAL_OCCURRENCES = 12;
const MIN_RUN_LINES_TO_GROUP = 8;
const RUN_KEEP_HEAD_EXAMPLES = 2;
const RUN_KEEP_TAIL_EXAMPLES = 1;

const ANSI_CSI_RE = /\x1b\[[0-9;]*[A-Za-z]/gu;

const HIGH_SIGNAL_LINE_RE =
  /\b(?:error|err!|fail|failed|failure|fatal|panic|exception|assert|assertionerror|typeerror|referenceerror|syntaxerror|rangeerror|uncaught|segfault|enoent|eacces|eperm|econnrefused|timed?\s*out|expected|actual|caused\s+by|mismatch|infeasible|unbounded|unsat|violat(?:e|ed|ion|ions)|invalid|corrupt(?:ed)?|diverg(?:e|ed|ence)|deadlock|conflict|aborted|oom|killed|nan)\b|[-+]?\binf(?:inity)?\b|\b(?:no tests? found|no test files? found|no test suite found|ran 0 tests|collected 0 items|no tests ran)\b|\b(?:p50|p90|p95|p99(?:\.9)?|throughput|rps|qps|ops\/s|req\/s|accuracy|pass@1|f1|rmse|mae|objective|profit|penalty|gap|bound|score|energy)\b\s*[:=]\s*[-+]?\d|(?:^|[\s{,])["']?(?:exit|rc|exit_code|returncode)["']?\s*[:=]\s*["']?[1-9]\d*\b|(?:^|[\s{,])["']?(?:status|status_code|http|http_status|code)["']?\s*[:=]\s*["']?(?![23]\d{2}\b)[1-9]\d*\b|(?:^|[\s{,])["']?(?:ok|success)["']?\s*:\s*false\b|HTTP\/\d(?:\.\d)?\s+[45]\d{2}\b|^(?:npm\s+ERR!|error\[E\d+\]|FAIL\s|not\s+ok\b|Bail\s+out!|1\.\.0\b|✖\s|✗\s|✕\s|<{7}\s|={7}$|>{7}\s|@@\s)/iu;

const SEMANTIC_STATUS_VALUE_RE =
  /((?:^|[\s{,])["']?(?:status|status_code|http|http_status|code|exit|rc|exit_code|returncode)["']?\s*[:=]\s*["']?|HTTP\/\d(?:\.\d)?\s+)(\d+)/giu;

function formatKiB(chars: number) {
  return `${(chars / 1024).toFixed(1)} KiB`;
}

export function normalizeLineTemplate(line: string): string {
  const trimmed = line.replace(ANSI_CSI_RE, "").trim();
  if (!trimmed) return "";
  // Protect semantic status/exit code values before masking generic numeric counters/IDs.
  const statusTokens: string[] = [];
  const withProtectedStatus = trimmed.replace(
    SEMANTIC_STATUS_VALUE_RE,
    (_full, prefix: string, digits: string) => {
      const idx = statusTokens.push(digits) - 1;
      return `${prefix}__STATUS_${idx}__`;
    },
  );
  const masked = withProtectedStatus
    .replace(/\b0x[0-9a-f]+\b/giu, "#")
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu,
      "#",
    )
    .replace(/\b[0-9a-f]{7,40}\b/giu, "#")
    .replace(/\d+(?:\.\d+)?/gu, "#")
    .replace(/\s+/gu, " ");
  const restored = masked.replace(
    /__STATUS_#__/gu,
    () => statusTokens.shift() ?? "#",
  );
  return restored.length <= 400
    ? restored
    : `${restored.slice(0, 260)}…${restored.slice(-139)}`;
}

export function isHighSignalDiagnosticLine(line: string): boolean {
  return HIGH_SIGNAL_LINE_RE.test(line.replace(ANSI_CSI_RE, "").trim());
}

export interface Turn0ShellObservation {
  readonly isError: boolean;
  readonly exitCode?: number;
  readonly rescuedHeadBlock?: string;
  readonly fullOutputPath?: string;
  readonly diagnosticNotice?: string;
  readonly verificationNotice?: string;
  readonly verificationOutcome?: VerificationOutcome;
}

const MAX_RESCUED_LINES = 24;
const MAX_RESCUED_CHARS = 1_800;

/**
 * Extracts the earliest 1-2 root-cause diagnostic clusters from the omitted head
 * of a >50 KiB tail-truncated shell output using transient `structuredContent.output`
 * before Pi drops `structuredContent` on persistence.
 */
export function rescueTruncatedShellHead(options: {
  readonly fullOutput: string;
  readonly fullTruncated?: boolean;
  readonly totalLines?: number;
  readonly outputLines?: number;
  readonly lastLinePartial?: boolean;
  readonly isError: boolean;
  readonly fullOutputPath?: string;
}): string | null {
  const {
    fullOutput,
    fullTruncated,
    totalLines,
    outputLines,
    lastLinePartial,
    isError,
    fullOutputPath,
  } = options;
  if (!fullOutput) return null;

  let headRegion = "";
  let omittedEndLine = 0;
  if (fullTruncated) {
    const splitMarker = "\n\n[... ";
    const markerIdx = fullOutput.indexOf(splitMarker);
    headRegion =
      markerIdx > 0
        ? fullOutput.slice(0, markerIdx)
        : fullOutput.slice(0, 262_144);
    omittedEndLine = headRegion.split("\n").length;
  } else if (
    typeof totalLines === "number" &&
    typeof outputLines === "number" &&
    totalLines > outputLines
  ) {
    const omittedCount = lastLinePartial
      ? Math.max(0, totalLines - 1)
      : Math.max(0, totalLines - outputLines);
    if (omittedCount === 0) return null;
    let pos = 0;
    let linesFound = 0;
    while (linesFound < omittedCount && pos < fullOutput.length) {
      const nl = fullOutput.indexOf("\n", pos);
      if (nl < 0) {
        pos = fullOutput.length;
        linesFound += 1;
        break;
      }
      pos = nl + 1;
      linesFound += 1;
    }
    headRegion = fullOutput.slice(
      0,
      pos > 0 && fullOutput[pos - 1] === "\n" ? pos - 1 : pos,
    );
    omittedEndLine = linesFound;
  } else {
    return null;
  }

  if (!headRegion || omittedEndLine <= 0) return null;
  const headLines = headRegion.split("\n");
  const clusters: Array<{ start: number; end: number }> = [];

  for (let i = 0; i < headLines.length; i++) {
    if (!isHighSignalDiagnosticLine(headLines[i]!)) continue;
    const cStart = Math.max(0, i - 2);
    const cEnd = Math.min(headLines.length - 1, i + 6);
    const prev = clusters.at(-1);
    if (prev && cStart <= prev.end + 3) {
      prev.end = Math.max(prev.end, cEnd);
    } else {
      clusters.push({ start: cStart, end: cEnd });
    }
  }

  if (clusters.length === 0) {
    if (!isError) return null;
    // Fallback on failing command without standard error keywords: show first 8 non-empty startup lines,
    // collapsing consecutive lines that share an identical structural template after 2 examples.
    const fallback: string[] = [];
    let runTpl = "";
    let runCount = 0;
    let omittedInRun = 0;
    const flushOmitted = () => {
      if (omittedInRun > 0) {
        fallback.push(
          `  [... +${omittedInRun} repetitive startup line(s) omitted ...]`,
        );
        omittedInRun = 0;
      }
    };
    for (let i = 0; i < headLines.length && fallback.length < 8; i++) {
      const line = headLines[i]!.trimEnd();
      if (!line.trim()) continue;
      const tpl = normalizeLineTemplate(line);
      if (tpl.length > 0 && tpl === runTpl) {
        runCount += 1;
        if (runCount > 2) {
          omittedInRun += 1;
          continue;
        }
      } else {
        flushOmitted();
        runTpl = tpl;
        runCount = 1;
      }
      if (fallback.length < 8) {
        fallback.push(
          `L${i + 1}: ${line.length > 240 ? `${line.slice(0, 239)}…` : line}`,
        );
      }
    }
    flushOmitted();
    if (fallback.length === 0) return null;
    const pathHint = fullOutputPath ? `; full log: ${fullOutputPath}` : "";
    return `${RESCUED_HEAD_MARKER} 1-${omittedEndLine} before 50.0KB tail truncation${pathHint}:]\n${fallback.join("\n")}`;
  }

  const picked = clusters.slice(0, 2);
  const rendered: string[] = [];
  let charsUsed = 0;
  let linesUsed = 0;
  for (let cIdx = 0; cIdx < picked.length; cIdx++) {
    const cluster = picked[cIdx]!;
    if (cIdx > 0 && linesUsed < MAX_RESCUED_LINES) {
      rendered.push("  ...");
    }
    for (let lineIdx = cluster.start; lineIdx <= cluster.end; lineIdx++) {
      if (linesUsed >= MAX_RESCUED_LINES) break;
      const raw = headLines[lineIdx] ?? "";
      const clipped = raw.length > 260 ? `${raw.slice(0, 259)}…` : raw;
      const row = `L${lineIdx + 1}: ${clipped}`;
      if (
        charsUsed + row.length + 1 > MAX_RESCUED_CHARS &&
        rendered.length > 0
      ) {
        break;
      }
      rendered.push(row);
      charsUsed += row.length + 1;
      linesUsed += 1;
    }
  }

  if (rendered.length === 0) return null;
  const remaining = Math.max(0, clusters.length - picked.length);
  const moreHint =
    remaining > 0
      ? ` (+${remaining} later diagnostic cluster(s) in omitted head)`
      : "";
  const pathHint = fullOutputPath ? `; full log: ${fullOutputPath}` : "";
  return `${RESCUED_HEAD_MARKER} 1-${omittedEndLine} before 50.0KB tail truncation${moreHint}${pathHint}:]\n${rendered.join("\n")}`;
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

const MAX_RESCUED_MIDDLE_CHARS = 900;

/**
 * Extracts up to 2 high-signal diagnostic clusters from the omitted middle region
 * of a middle-truncated `codemode` output (`head…N tokens truncated…tail`).
 * Never duplicates lines already visible in head/tail; returns null when the
 * omitted middle contains no high-signal errors or anomalies.
 */
export function rescueMiddleTruncatedOutput(options: {
  readonly omittedMiddle: string;
  readonly startLineOffset?: number;
  readonly fullOutputPath?: string;
}): string | null {
  const { omittedMiddle, startLineOffset = 1, fullOutputPath } = options;
  if (!omittedMiddle) return null;
  const midLines = omittedMiddle.split("\n");
  const clusters: Array<{ start: number; end: number; triggerIdx: number }> =
    [];

  for (let i = 0; i < midLines.length; i++) {
    if (!isHighSignalDiagnosticLine(midLines[i]!)) continue;
    const cStart = Math.max(0, i - 2);
    const cEnd = Math.min(midLines.length - 1, i + 4);
    const prev = clusters.at(-1);
    if (prev && cStart <= prev.end + 3) {
      prev.end = Math.max(prev.end, cEnd);
    } else {
      clusters.push({ start: cStart, end: cEnd, triggerIdx: i });
    }
  }
  if (clusters.length === 0) return null;

  const picked = clusters.slice(0, 2);
  const perClusterCharBudget = Math.floor(
    MAX_RESCUED_MIDDLE_CHARS / picked.length,
  );
  const rendered: string[] = [];
  let charsUsed = 0;
  let linesUsed = 0;
  const formatDiagnosticLine = (rawLine: string, isTrigger: boolean) => {
    const raw = rawLine.replace(/\r$/u, "");
    if (raw.length <= 220) return raw;
    if (isTrigger) {
      const m = MONSTER_LINE_DIAGNOSTIC_RE.exec(raw);
      if (m && m.index !== undefined && m.index > 160) {
        let start = Math.max(0, m.index - 40);
        if (
          start > 0 &&
          raw.charCodeAt(start) >= 0xdc00 &&
          raw.charCodeAt(start) <= 0xdfff
        ) {
          start += 1;
        }
        return `…${sliceCodePointsSafe(raw.slice(start), 217)}…`;
      }
    }
    return `${sliceCodePointsSafe(raw, 219)}…`;
  };
  for (let ci = 0; ci < picked.length; ci++) {
    const cluster = picked[ci]!;
    if (ci > 0) {
      rendered.push("  ...");
      charsUsed += 6;
      linesUsed += 1;
    }
    let clusterChars = 0;
    // Always guarantee the trigger line is rendered first if context would crowd it out.
    const lineOrder: number[] = [];
    for (let i = cluster.start; i <= cluster.end; i++) {
      lineOrder.push(i);
    }
    for (const i of lineOrder) {
      if (
        linesUsed >= MAX_RESCUED_LINES ||
        charsUsed >= MAX_RESCUED_MIDDLE_CHARS
      ) {
        break;
      }
      const isTrigger = i === cluster.triggerIdx;
      const clipped = formatDiagnosticLine(midLines[i]!, isTrigger);
      const row = `L${startLineOffset + i}: ${clipped}`;
      if (
        !isTrigger &&
        clusterChars + row.length + 1 > perClusterCharBudget &&
        clusterChars > 0
      ) {
        continue;
      }
      if (
        charsUsed + row.length + 1 > MAX_RESCUED_MIDDLE_CHARS &&
        rendered.length > 0
      ) {
        break;
      }
      rendered.push(row);
      charsUsed += row.length + 1;
      clusterChars += row.length + 1;
      linesUsed += 1;
    }
  }
  if (rendered.length === 0) return null;
  const remaining = Math.max(0, clusters.length - picked.length);
  const moreHint =
    remaining > 0
      ? ` (+${remaining} later diagnostic cluster(s) in omitted middle)`
      : "";
  const pathHint = fullOutputPath ? `; full log: ${fullOutputPath}` : "";
  return `${RESCUED_MIDDLE_MARKER} (lines ${startLineOffset}-${startLineOffset + midLines.length - 1})${moreHint}${pathHint}:]\n${rendered.join("\n")}`;
}

const METRIC_NAME =
  /(?:[a-z0-9]{1,16}[_-]|rel(?:ative)?|abs(?:olute)?|max|min|mean|avg|val|train|test)?(?:p50|p90|p95|p99(?:\.9)?|throughput|rps|qps|ops\/s|req\/s|accuracy|pass@1|f1|rmse|mse|mae|loss|err(?:or)?|residual|l1|l2|linf|latency|objective|profit|penalty|gap|bound|score|energy)(?:[_-]?(?:ms|us|ns|s|sec|err(?:or)?|norm))?/iu;
const METRIC_NUMBER = /[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?!\w|[.:]\d)/u;
const METRIC_KEY_RE = new RegExp(`^${METRIC_NAME.source}$`, "iu");
const SCIENTIFIC_METRIC_LINE_RE = new RegExp(
  String.raw`\b(?!error\s*:)${METRIC_NAME.source}"?\s*[:=]\s*(${METRIC_NUMBER.source})`,
  "giu",
);

export function findScientificMetric(line: string) {
  for (const match of line.matchAll(SCIENTIFIC_METRIC_LINE_RE)) {
    if (Number.isFinite(Number(match[1]))) return match;
  }
  return undefined;
}

// A log prefix such as "INFO:" must leave the following key=value intact.
const KV_OR_JSON_PAIR_RE = new RegExp(
  String.raw`\b(?!error\s*:)([A-Za-z_][A-Za-z0-9_.@/-]{0,31})\s*(?:=|:(?!\s*[A-Za-z_][A-Za-z0-9_.@/-]{0,31}\s*[:=]))\s*([^\s,;\]]+)|"([A-Za-z_][A-Za-z0-9_.@/-]{0,31})"\s*:\s*("[^"\n]{0,48}"|${METRIC_NUMBER.source}|true|false|null)\b`,
  "giu",
);

/**
 * Selects up to 2 interior lines in `[interiorStart, interiorEnd)` that expose a
 * low-cardinality rare value (e.g. `rows=0` or `"rows":0` amidst 999 `rows=1`),
 * a sudden drop-to-zero amidst positive values, or a non-monotonic numerical spike
 * (`>= 5x` median, e.g. `p99_ms=9100` amidst `p99_ms=18`), while ignoring
 * high-cardinality counters/timestamps.
 */
function selectRunAnomalyIndices(
  lines: readonly string[],
  runStart: number,
  runEnd: number,
  interiorStart: number,
  interiorEnd: number,
): number[] {
  const runLength = runEnd - runStart;
  if (interiorEnd <= interiorStart || runLength < MIN_RUN_LINES_TO_GROUP) {
    return [];
  }

  interface KeySlotStats {
    total: number;
    distinct: Map<
      string,
      { count: number; firstInteriorIdx: number; seenInKeptEdge: boolean }
    >;
    numericValues: number[];
    monotonicIncreasing: boolean;
    prevNumeric: number | null;
    maxInteriorVal: number;
    maxInteriorIdx: number;
    maxEdgeVal: number;
    minInteriorVal: number;
    minInteriorIdx: number;
    minEdgeVal: number;
  }

  const keyStats = new Map<string, KeySlotStats>();
  for (let idx = runStart; idx < runEnd; idx++) {
    const rawLine = lines[idx]!;
    if (!rawLine || rawLine.length > 1024) continue;
    const line = rawLine.includes("\x1b[")
      ? rawLine.replace(ANSI_CSI_RE, "")
      : rawLine;
    const isEdge = idx < interiorStart || idx >= interiorEnd;
    KV_OR_JSON_PAIR_RE.lastIndex = 0;
    let pairsSeen = 0;
    let m = KV_OR_JSON_PAIR_RE.exec(line);
    while (m !== null && pairsSeen < 16) {
      pairsSeen += 1;
      const key = (m[1] ?? m[3])!;
      const rawVal = (m[2] ?? m[4])!;
      const val =
        rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')
          ? rawVal.slice(1, -1)
          : rawVal;
      let st = keyStats.get(key);
      if (!st) {
        if (keyStats.size >= 24) {
          m = KV_OR_JSON_PAIR_RE.exec(line);
          continue;
        }
        st = {
          total: 0,
          distinct: new Map(),
          numericValues: [],
          monotonicIncreasing: true,
          prevNumeric: null,
          maxInteriorVal: Number.NEGATIVE_INFINITY,
          maxInteriorIdx: -1,
          maxEdgeVal: Number.NEGATIVE_INFINITY,
          minInteriorVal: Number.POSITIVE_INFINITY,
          minInteriorIdx: -1,
          minEdgeVal: Number.POSITIVE_INFINITY,
        };
        keyStats.set(key, st);
      }
      st.total += 1;

      if (st.distinct.size <= 7) {
        let entry = st.distinct.get(val);
        if (!entry) {
          entry = {
            count: 0,
            firstInteriorIdx: isEdge ? -1 : idx,
            seenInKeptEdge: isEdge,
          };
          st.distinct.set(val, entry);
        }
        entry.count += 1;
        if (isEdge) entry.seenInKeptEdge = true;
        else if (entry.firstInteriorIdx < 0) entry.firstInteriorIdx = idx;
      }

      const num = Number(val);
      if (val.length > 0 && Number.isFinite(num)) {
        if (st.prevNumeric !== null && num < st.prevNumeric) {
          st.monotonicIncreasing = false;
        }
        st.prevNumeric = num;
        if (st.numericValues.length < 256 || idx % 4 === 0) {
          st.numericValues.push(num);
        }
        if (isEdge) {
          if (num > st.maxEdgeVal) st.maxEdgeVal = num;
          if (num < st.minEdgeVal) st.minEdgeVal = num;
        } else {
          if (num > st.maxInteriorVal) {
            st.maxInteriorVal = num;
            st.maxInteriorIdx = idx;
          }
          if (num < st.minInteriorVal) {
            st.minInteriorVal = num;
            st.minInteriorIdx = idx;
          }
        }
      }

      m = KV_OR_JSON_PAIR_RE.exec(line);
    }
  }

  const minPresence = Math.ceil(runLength * 0.8);
  const maxRareCount = Math.max(2, Math.floor(runLength * 0.02));
  const candidates: Array<{ idx: number; score: number }> = [];

  for (const [key, st] of keyStats) {
    if (st.total < minPresence) continue;

    // 1. Low-cardinality rare categorical/discrete state (`2..6` distinct values)
    if (st.distinct.size >= 2 && st.distinct.size <= 6) {
      for (const entry of st.distinct.values()) {
        if (
          !entry.seenInKeptEdge &&
          entry.firstInteriorIdx >= interiorStart &&
          entry.count <= maxRareCount
        ) {
          candidates.push({
            idx: entry.firstInteriorIdx,
            score: 1000 - entry.count,
          });
        }
      }
    }

    // Keep extrema at any scale, without pinning a diagnostic halo around every measurement.
    if (METRIC_KEY_RE.test(key)) {
      if (st.minInteriorVal < st.minEdgeVal)
        candidates.push({ idx: st.minInteriorIdx, score: 900 });
      if (st.maxInteriorVal > st.maxEdgeVal)
        candidates.push({ idx: st.maxInteriorIdx, score: 900 });
    }

    // 2. Non-monotonic numerical spike outlier (`>= 5x` median) or sudden drop-to-zero
    if (!st.monotonicIncreasing && st.numericValues.length >= 8) {
      const sorted = [...st.numericValues].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)]!;
      if (
        st.maxInteriorIdx >= interiorStart &&
        median >= 0 &&
        st.maxInteriorVal - median > 10 &&
        st.maxInteriorVal >= Math.max(1, median) * 5 &&
        st.maxEdgeVal < st.maxInteriorVal * 0.5
      ) {
        candidates.push({
          idx: st.maxInteriorIdx,
          score: 500 + Math.min(400, st.maxInteriorVal / Math.max(1, median)),
        });
      }
      if (
        st.minInteriorIdx >= interiorStart &&
        st.minInteriorVal === 0 &&
        st.minEdgeVal > 0 &&
        median >= 1
      ) {
        candidates.push({
          idx: st.minInteriorIdx,
          score: 850,
        });
      }
    }
  }

  if (candidates.length === 0) return [];
  candidates.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const chosen: number[] = [];
  for (const c of candidates) {
    if (!chosen.includes(c.idx)) {
      chosen.push(c.idx);
      if (chosen.length >= 2) break;
    }
  }
  return chosen.sort((a, b) => a - b);
}

export interface Turn0ProjectionResult {
  readonly projectedText: string;
  readonly savedChars: number;
  readonly groupedLineCount: number;
  readonly lossless?: boolean;
}

/**
 * Projects a current-turn heavy shell (`bash`/`powershell`) output into a
 * high-SNR representation before it is ever sent to the provider (zero KV-cache
 * invalidation cost).
 *
 * Invariants:
 * - Preserves head context, tail context, and every diagnostic/error/non-2xx/non-zero
 *   line together with a +/-3 line halo.
 * - Collapses only contiguous runs of unprotected lines sharing the EXACT SAME
 *   structural template (never merging distinct templates or rare variants < 12x).
 * - Returns `null` when the output is < 12 KiB, non-repetitive, or does not
 *   save at least 6 KiB and 35% of total size.
 */
interface CanonicalPassUnit {
  readonly start: number;
  readonly endExclusive: number;
}

/**
 * Scans ANSI-stripped lines for self-contained passing test records across TAP
 * (`node --test`), spec/bullet (`✔`/`✓`/`(pass)`), Pytest (`PASSED`), Cargo
 * (`test ... ok`), and Go (`=== RUN` + `--- PASS`). Any warning, skip, todo,
 * or console output interspersed between test header and pass line breaks
 * adjacency so only clean passing units are eligible for grouping.
 */
function detectCanonicalPassingTestUnits(
  rawLines: readonly string[],
): CanonicalPassUnit[] {
  const n = rawLines.length;
  if (n < MIN_CONTIGUOUS_PASS_UNITS_TO_GROUP) return [];

  const clean = new Array<string>(n);
  let hasTapFraming = false;
  for (let i = 0; i < n; i++) {
    const raw = rawLines[i]!;
    const s = raw.includes("\x1b[") ? raw.replace(ANSI_CSI_RE, "") : raw;
    clean[i] = s;
    if (
      !hasTapFraming &&
      (/^TAP version \d+\s*$/u.test(s) ||
        /^\s*1\.\.[1-9]\d*\s*$/u.test(s) ||
        /^(?:#|ℹ)\s+tests\s+\d+\s*$/u.test(s))
    ) {
      hasTapFraming = true;
    }
  }

  const units: CanonicalPassUnit[] = [];
  let i = 0;
  while (i < n) {
    const line = clean[i]!;
    if (!line.trim() || PASS_UNIT_EXCLUSION_RE.test(line)) {
      i += 1;
      continue;
    }

    // 1. TAP Passing Atom (`[# Subtest: X ->] ok N [- X] [--- duration_ms/type ...] [1..K]`)
    if (hasTapFraming) {
      let cursor = i;
      let indent = "";
      let matchedOk = false;
      const subMatch = /^(\s*)# Subtest:\s+.+$/u.exec(line);
      if (subMatch && i + 1 < n) {
        const nextLine = clean[i + 1]!;
        const okAfterSub = /^(\s*)ok\s+\d+(?:\s+-\s+.+)?\s*$/u.exec(nextLine);
        if (
          okAfterSub &&
          okAfterSub[1] === subMatch[1] &&
          !PASS_UNIT_EXCLUSION_RE.test(nextLine) &&
          !/#\s*(?:SKIP|TODO)\b/iu.test(nextLine)
        ) {
          indent = subMatch[1]!;
          cursor = i + 2;
          matchedOk = true;
        }
      } else {
        const bareOk = /^(\s*)ok\s+\d+(?:\s+-\s+.+)?\s*$/u.exec(line);
        if (bareOk && !/#\s*(?:SKIP|TODO)\b/iu.test(line)) {
          indent = bareOk[1]!;
          cursor = i + 1;
          matchedOk = true;
        }
      }

      if (matchedOk) {
        // Optional clean TAP YAML metadata block (`  ---` ... `  ...`)
        if (cursor < n && clean[cursor] === `${indent}  ---`) {
          let y = cursor + 1;
          let cleanYaml = true;
          let innerCount = 0;
          while (y < n && clean[y] !== `${indent}  ...` && innerCount <= 6) {
            if (
              !TAP_CLEAN_YAML_INTERIOR_RE.test(clean[y]!) ||
              PASS_UNIT_EXCLUSION_RE.test(clean[y]!)
            ) {
              cleanYaml = false;
              break;
            }
            innerCount += 1;
            y += 1;
          }
          if (cleanYaml && y < n && clean[y] === `${indent}  ...`) {
            cursor = y + 1;
          } else {
            // Non-trivial YAML block (e.g. error/diagnostic details) -> NOT a clean pass unit!
            i += 1;
            continue;
          }
        }
        // Optional nested non-empty subtest plan line (`    1..3`, never `1..0`)
        if (
          cursor < n &&
          /^\s+1\.\.[1-9]\d*\s*$/u.test(clean[cursor]!) &&
          clean[cursor]!.startsWith(`${indent}    `)
        ) {
          cursor += 1;
        }
        units.push({ start: i, endExclusive: cursor });
        i = cursor;
        continue;
      }
    }

    // 2. Go verbose pass pair (`=== RUN   TestFoo` immediately followed by `--- PASS: TestFoo (0.00s)`)
    const goRun = /^===\s+RUN\s+(\S+)\s*$/u.exec(line);
    if (goRun && i + 1 < n) {
      const nextLine = clean[i + 1]!;
      const goPass = /^---\s+PASS:\s+(\S+)\s+\(\d+(?:\.\d+)?s\)\s*$/u.exec(
        nextLine,
      );
      if (
        goPass &&
        goPass[1] === goRun[1] &&
        !PASS_UNIT_EXCLUSION_RE.test(nextLine)
      ) {
        units.push({ start: i, endExclusive: i + 2 });
        i += 2;
        continue;
      }
    }
    if (
      /^ok\s+[^\d\s]\S*(?:\t|\s{2,}|\s+)(?:\d+(?:\.\d+)?s|\(cached\))\s*$/u.test(
        line,
      )
    ) {
      units.push({ start: i, endExclusive: i + 1 });
      i += 1;
      continue;
    }

    // 3. Spec / Bullet / Vitest / Jest / Mocha / Bun / Pytest / Cargo single-line pass record
    if (
      /^\s*(?:✔|✓)\s+.+\(\d+(?:\.\d+)?\s*(?:ms|s|m|sec)\)\s*$/u.test(line) ||
      /^\s*(?:✔|✓)\s+\S+\.(?:test|spec)\.[cm]?[jt]sx?\s+\(\d+\s+tests?\)\s+\d+(?:\.\d+)?\s*(?:ms|s)\s*$/u.test(
        line,
      ) ||
      /^\s*\(pass\)\s+.+(?:\[\d+(?:\.\d+)?\s*(?:ms|s)\])?\s*$/u.test(line) ||
      /^\s*\S+\.py::\S+\s+PASSED(?:\s+\[\s*\d+%\])?\s*$/u.test(line) ||
      /^\s*PASSED\s+\S+\.py::\S+\s*$/u.test(line) ||
      /^test\s+\S+\s+\.\.\.\s+ok\s*$/u.test(line)
    ) {
      units.push({ start: i, endExclusive: i + 1 });
      i += 1;
      continue;
    }

    i += 1;
  }

  return units;
}

const MIN_CARRIAGE_RETURN_COLLAPSE_CHARS = 1_024;
const MIN_CARRIAGE_RETURN_SAVED_CHARS = 512;
const MIN_PROGRESS_FRAMES_PER_LINE = 3;

/**
 * Collapses repetitive terminal carriage-return (`\r`) progress overwrites
 * (tqdm, cargo, cmake, pip) keeping the final visible segment plus any
 * high-signal diagnostic segment on each line. Requires >=3 `\r` frames on a
 * line so CR-delimited data files are not silently truncated.
 */
export function collapseCarriageReturnProgress(rawText: string): {
  readonly text: string;
  readonly savedChars: number;
} | null {
  if (
    rawText.length < MIN_CARRIAGE_RETURN_COLLAPSE_CHARS ||
    !rawText.includes("\r")
  ) {
    return null;
  }
  const normalized = rawText.replace(/\r\n/gu, "\n");
  if (!normalized.includes("\r")) return null;
  let collapsedAnyLine = false;
  const collapsed = normalized
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r").filter((part) => part.trim().length > 0);
      if (parts.length < MIN_PROGRESS_FRAMES_PER_LINE) return line;
      // Require genuine repetitive progress-frame evidence (>=50% segments share a
      // structural template or ANSI cursor control) so CR-delimited data is never truncated.
      const hasAnsiCursor = /\x1b\[[0-9;]*[KGA]/u.test(line);
      if (!hasAnsiCursor) {
        const tplCounts = new Map<string, number>();
        let maxTpl = 0;
        for (const seg of parts) {
          const tpl = normalizeLineTemplate(
            seg.replace(/[#=\-.█▓▒░━─]+/gu, "#"),
          );
          if (!tpl) continue;
          const next = (tplCounts.get(tpl) ?? 0) + 1;
          tplCounts.set(tpl, next);
          if (next > maxTpl) maxTpl = next;
        }
        if (maxTpl / parts.length < 0.5) return line;
      }
      collapsedAnyLine = true;
      const finalSegment = parts[parts.length - 1]!;
      const kept: string[] = [];
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i]!;
        if (isHighSignalDiagnosticLine(seg) && !kept.includes(seg)) {
          kept.push(seg);
        }
      }
      kept.push(finalSegment);
      return kept.join("\n");
    })
    .join("\n");
  if (!collapsedAnyLine) return null;
  const savedChars = rawText.length - collapsed.length;
  if (savedChars < MIN_CARRIAGE_RETURN_SAVED_CHARS) return null;
  return { text: collapsed, savedChars };
}

export function projectTurn0ShellOutput(options: {
  readonly rawText: string;
  readonly toolName: "bash" | "powershell" | "codemode" | "grep";
  readonly entryId: string;
  readonly observation?: Turn0ShellObservation;
  readonly fullOutputPath?: string;
  readonly offload?: OffloadedToolOutputResult;
}): Turn0ProjectionResult | null {
  const { rawText: originalRawText, toolName, entryId, observation } = options;
  if (
    originalRawText.length < MIN_CARRIAGE_RETURN_COLLAPSE_CHARS ||
    originalRawText.includes(PROJECTED_OUTPUT_MARKER) ||
    originalRawText.includes("[... folded ")
  ) {
    return null;
  }

  // Stage -1: Collapse terminal `\r` progress overwrites losslessly before further sizing/projection.
  const crCollapsed =
    toolName === "grep"
      ? null
      : collapseCarriageReturnProgress(originalRawText);
  const rawText = crCollapsed ? crCollapsed.text : originalRawText;

  const buildCarriageReturnFallback = (): Turn0ProjectionResult | null => {
    if (!crCollapsed) return null;
    const statusTag =
      typeof observation?.exitCode === "number" &&
      Number.isFinite(observation.exitCode)
        ? `exit ${observation.exitCode}`
        : observation?.isError
          ? "error"
          : "ok";
    const offloadPath =
      options.offload?.path ??
      options.fullOutputPath ??
      observation?.fullOutputPath;
    const pathNote = formatOffloadPathNote(offloadPath, options.offload);
    const header = `${PROJECTED_OUTPUT_MARKER}${toolName} ${statusTag} · collapsed ${crCollapsed.savedChars} chars of \\r progress overwrites · raw entry: ${entryId}${pathNote}]`;
    const projectedText = `${header}\n${rawText}`;
    if (projectedText.length >= originalRawText.length) return null;
    return {
      projectedText,
      savedChars: originalRawText.length - projectedText.length,
      groupedLineCount: 0,
      lossless: false,
    };
  };

  if (rawText.length < MIN_TURN0_LOSSLESS_GREP_CHARS) {
    return buildCarriageReturnFallback();
  }

  const rawLines = rawText.split("\n");

  // Stage 0 (OpenCode / Codex-inspired): Clip monster single lines (minified JS, .js.map, giant JSON blobs)
  // while preserving BOTH head and tail (plus any interior fatal/error snippet) so trailing errors never vanish.
  // Never clip structured JSON object/array return values from `codemode` scripts (Pi serializes
  // returned objects via single-line `JSON.stringify(value)` with 0 newlines).
  const MAX_CODEMODE_STRUCTURED_JSON_CHARS = 24 * 1024;
  const isStructuredCodemodeJsonLine = (line: string): boolean => {
    if (toolName !== "codemode") return false;
    if (line.length > MAX_CODEMODE_STRUCTURED_JSON_CHARS) return false;
    const trimmed = line.trim();
    if (
      !(trimmed.startsWith("{") && trimmed.endsWith("}")) &&
      !(trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      return false;
    }
    try {
      JSON.parse(trimmed);
      return true;
    } catch {
      return false;
    }
  };
  let clippedLineCount = 0;
  let monsterSavedChars = 0;
  const lines = rawLines.map((line) => {
    if (line.length <= MAX_TURN0_SINGLE_LINE_CHARS) return line;
    if (isStructuredCodemodeJsonLine(line)) return line;
    const head = line.slice(0, CLIPPED_LINE_PREVIEW_CHARS);
    const tail = line.slice(-CLIPPED_LINE_TAIL_CHARS);
    const interior = line.slice(
      CLIPPED_LINE_PREVIEW_CHARS,
      line.length - CLIPPED_LINE_TAIL_CHARS,
    );
    const diagMatch = MONSTER_LINE_DIAGNOSTIC_RE.exec(interior);
    let midNote = "";
    if (diagMatch && diagMatch.index !== undefined) {
      const s = Math.max(0, diagMatch.index - 24);
      const e = Math.min(interior.length, diagMatch.index + 120);
      midNote = ` … ${interior.slice(s, e)} …`;
    }
    const keptLen = head.length + tail.length + midNote.length;
    const omitted = Math.max(0, line.length - keptLen);
    const replacement = `${head}… [clipped ${omitted} chars on single line]${midNote} …${tail}`;
    const delta = line.length - replacement.length;
    if (delta <= 0) return line;
    clippedLineCount += 1;
    monsterSavedChars += delta;
    return replacement;
  });

  const totalLines = lines.length;
  const detectedPassUnits =
    toolName === "grep" ? [] : detectCanonicalPassingTestUnits(lines);
  const fastTestMode =
    rawText.length >= MIN_TURN0_TEST_PROJECTION_CHARS &&
    detectedPassUnits.length >= MIN_PASS_UNITS_FOR_FAST_GATE &&
    observation?.isError !== true &&
    observation?.verificationOutcome !== "failed" &&
    (toolName !== "codemode" || observation?.verificationOutcome === "passed");
  const monsterClipMode =
    clippedLineCount > 0 && monsterSavedChars >= MIN_MONSTER_LINE_SAVED_CHARS;

  // Detect template-dominant medium logs (4-12 KiB, >=60% non-empty lines sharing one structural template,
  // e.g. Cargo `Compiling ...` or pip download streams) so they can use the existing template grouper safely.
  let templateDominantMode = false;
  if (
    toolName !== "grep" &&
    !observation?.isError &&
    !fastTestMode &&
    rawText.length >= MIN_TURN0_TEMPLATE_DOMINANT_CHARS &&
    rawText.length < MIN_TURN0_PROJECTION_CHARS &&
    totalLines >=
      HEAD_PROTECTED_LINES + TAIL_PROTECTED_LINES + MIN_RUN_LINES_TO_GROUP
  ) {
    const quickCounts = new Map<string, number>();
    let nonEmptyCount = 0;
    let maxTplCount = 0;
    for (const line of lines) {
      if (line.trim().length === 0) continue;
      nonEmptyCount += 1;
      const tpl = normalizeLineTemplate(line);
      if (tpl.length > 0) {
        const next = (quickCounts.get(tpl) ?? 0) + 1;
        quickCounts.set(tpl, next);
        if (next > maxTplCount) maxTplCount = next;
      }
    }
    if (nonEmptyCount >= 30 && maxTplCount / nonEmptyCount >= 0.8) {
      templateDominantMode = true;
    }
  }

  const buildProjectedResult = (
    outputBody: string,
    groupedLineCount: number,
    groupedPassUnitCount: number,
  ): Turn0ProjectionResult | null => {
    const statusTag =
      typeof observation?.exitCode === "number" &&
      Number.isFinite(observation.exitCode)
        ? `exit ${observation.exitCode}`
        : observation?.isError
          ? "error"
          : "ok";
    const offloadPath =
      options.offload?.path ??
      options.fullOutputPath ??
      observation?.fullOutputPath;
    const pathNote = formatOffloadPathNote(offloadPath, options.offload);
    const actionParts: string[] = [];
    if (groupedLineCount > 0) {
      actionParts.push(`${groupedLineCount} repetitive lines grouped`);
    }
    if (clippedLineCount > 0) {
      actionParts.push(`${clippedLineCount} oversized line(s) clipped`);
    }
    const actionSummary = actionParts.join(", ");
    const provisionalFooter = `\n${PROJECTED_OUTPUT_MARKER}${toolName} output · ${statusTag} · ${actionSummary} (${formatKiB(rawText.length)} -> 0.0 KiB)${pathNote}; raw output in session entry ${entryId}]`;
    const projectedApproxBytes = outputBody.length + provisionalFooter.length;
    const footer = `${PROJECTED_OUTPUT_MARKER}${toolName} output · ${statusTag} · ${actionSummary} (${formatKiB(rawText.length)} -> ${formatKiB(projectedApproxBytes)})${pathNote}; raw output in session entry ${entryId}]`;
    const projectedText = `${outputBody}\n${footer}`;

    const minSavedNeeded =
      groupedPassUnitCount > 0
        ? MIN_TURN0_TEST_SAVED_CHARS
        : templateDominantMode
          ? MIN_TURN0_TEMPLATE_DOMINANT_SAVED_CHARS
          : monsterClipMode && groupedLineCount === 0
            ? MIN_MONSTER_LINE_SAVED_CHARS
            : MIN_TURN0_SAVED_CHARS;
    const savedChars = originalRawText.length - projectedText.length;
    if (
      savedChars < minSavedNeeded ||
      projectedText.length >
        Math.floor(originalRawText.length * MAX_TURN0_PROJECTED_RATIO)
    ) {
      return buildCarriageReturnFallback();
    }

    return {
      projectedText,
      savedChars,
      groupedLineCount: groupedLineCount + clippedLineCount,
    };
  };

  // Fast lossless path for medium (2-12 KiB) grep-shaped outputs: group repeated file paths into headers
  // with zero information loss (all match bodies and all non-match diagnostic lines preserved verbatim).
  if (
    !monsterClipMode &&
    !fastTestMode &&
    rawText.length >= MIN_TURN0_LOSSLESS_GREP_CHARS &&
    rawText.length < MIN_TURN0_PROJECTION_CHARS
  ) {
    const lossless = projectLosslessGrepGrouping(lines, toolName);
    if (lossless) {
      const savedChars = rawText.length - lossless.length;
      if (
        savedChars >= MIN_TURN0_LOSSLESS_GREP_SAVED_CHARS &&
        savedChars / rawText.length >= 0.18
      ) {
        return {
          projectedText: lossless,
          savedChars,
          groupedLineCount: 0,
          lossless: true,
        };
      }
    }
  }

  if (
    toolName === "grep" ||
    (!fastTestMode &&
      !templateDominantMode &&
      rawText.length < MIN_TURN0_PROJECTION_CHARS) ||
    (!fastTestMode &&
      totalLines <
        HEAD_PROTECTED_LINES + TAIL_PROTECTED_LINES + MIN_RUN_LINES_TO_GROUP)
  ) {
    if (monsterClipMode) {
      const clippedBody = lines.join("\n");
      const grepGrouped =
        clippedBody.length >= MIN_TURN0_PROJECTION_CHARS
          ? projectGrepCoverageByFile(lines, toolName)
          : null;
      if (grepGrouped) {
        return buildProjectedResult(
          grepGrouped.body,
          grepGrouped.omittedLines,
          0,
        );
      }
      return buildProjectedResult(clippedBody, 0, 0);
    }
    if (toolName === "grep" && rawText.length >= MIN_TURN0_PROJECTION_CHARS) {
      const grepGrouped = projectGrepCoverageByFile(lines, toolName);
      if (grepGrouped) {
        return buildProjectedResult(
          grepGrouped.body,
          grepGrouped.omittedLines,
          0,
        );
      }
    }
    return buildCarriageReturnFallback();
  }

  const inPassUnit = new Uint8Array(totalLines);
  for (const u of detectedPassUnits) {
    for (let k = u.start; k < u.endExclusive; k++) {
      inPassUnit[k] = 1;
    }
  }

  const templates = new Array<string>(totalLines);
  const templateCounts = new Map<string, number>();
  const interiorTemplateCounts = new Map<string, number>();
  const interiorFloor = Math.min(HEAD_PROTECTED_LINES, totalLines);
  const interiorCeil = Math.max(
    interiorFloor,
    totalLines - TAIL_PROTECTED_LINES,
  );
  for (let i = 0; i < totalLines; i++) {
    const tpl = normalizeLineTemplate(lines[i]!);
    templates[i] = tpl;
    if (tpl.length > 0) {
      templateCounts.set(tpl, (templateCounts.get(tpl) ?? 0) + 1);
      if (i >= interiorFloor && i < interiorCeil) {
        interiorTemplateCounts.set(
          tpl,
          (interiorTemplateCounts.get(tpl) ?? 0) + 1,
        );
      }
    }
  }

  // Template-aware edge protection using `interiorTemplateCounts`:
  // - 12–24 row final summary tables that appear ONLY in the head or tail stay 100% protected!
  // - Body floods (>= 12 interior occurrences) that start at line 0 or extend to EOF collapse cleanly,
  //   and canonical passing-test units are exempted from edge pinning so passing test runs compress cleanly.
  const protectedLine = new Uint8Array(totalLines);
  for (let i = 0; i < Math.min(HEAD_PROTECTED_LINES, totalLines); i++) {
    if (inPassUnit[i] === 1) continue;
    const tpl = templates[i]!;
    if (
      tpl.length === 0 ||
      (interiorTemplateCounts.get(tpl) ?? 0) < MIN_TEMPLATE_TOTAL_OCCURRENCES
    ) {
      protectedLine[i] = 1;
    }
  }
  for (
    let i = Math.max(0, totalLines - TAIL_PROTECTED_LINES);
    i < totalLines;
    i++
  ) {
    if (inPassUnit[i] === 1) continue;
    const tpl = templates[i]!;
    if (
      tpl.length === 0 ||
      (interiorTemplateCounts.get(tpl) ?? 0) < MIN_TEMPLATE_TOTAL_OCCURRENCES
    ) {
      protectedLine[i] = 1;
    }
  }

  for (let i = 0; i < totalLines; i++) {
    // Passing test titles like `ok 3 - handles syntax_error` must not self-trigger diagnostic halos!
    if (inPassUnit[i] === 1) continue;
    if (!isHighSignalDiagnosticLine(lines[i]!)) continue;
    const start = Math.max(0, i - DIAGNOSTIC_HALO_LINES);
    const end = Math.min(totalLines - 1, i + DIAGNOSTIC_HALO_LINES);
    for (let j = start; j <= end; j++) {
      protectedLine[j] = 1;
    }
  }

  // Cancel any passing-test unit overlapping a genuine non-unit diagnostic halo.
  const passUnitAtStart = new Map<number, CanonicalPassUnit>();
  for (const u of detectedPassUnits) {
    let overlapsHalo = false;
    for (let k = u.start; k < u.endExclusive; k++) {
      if (protectedLine[k] === 1) {
        overlapsHalo = true;
        break;
      }
    }
    if (!overlapsHalo) {
      passUnitAtStart.set(u.start, u);
    }
  }

  const isFrequentUnprotected = (index: number, expectedTemplate: string) => {
    if (protectedLine[index] === 1) return false;
    const tpl = templates[index]!;
    if (tpl.length === 0) {
      return (
        index + 1 < totalLines &&
        protectedLine[index + 1] === 0 &&
        templates[index + 1] === expectedTemplate
      );
    }
    return tpl === expectedTemplate;
  };

  const outputLines: string[] = [];
  let groupedLineCount = 0;
  let groupedPassUnitCount = 0;
  let i = 0;
  while (i < totalLines) {
    const firstPassUnit = passUnitAtStart.get(i);
    if (firstPassUnit) {
      const unitRun: CanonicalPassUnit[] = [firstPassUnit];
      let nextIdx = firstPassUnit.endExclusive;
      while (nextIdx < totalLines) {
        const nextUnit = passUnitAtStart.get(nextIdx);
        if (!nextUnit) break;
        unitRun.push(nextUnit);
        nextIdx = nextUnit.endExclusive;
      }
      if (unitRun.length >= MIN_CONTIGUOUS_PASS_UNITS_TO_GROUP) {
        for (const kept of unitRun.slice(0, 2)) {
          for (let k = kept.start; k < kept.endExclusive; k++) {
            outputLines.push(lines[k]!);
          }
        }
        const midUnits = unitRun.slice(2, -1);
        let midLines = 0;
        for (const mu of midUnits) midLines += mu.endExclusive - mu.start;
        groupedPassUnitCount += midUnits.length;
        groupedLineCount += midLines;
        outputLines.push(
          `${GROUPED_LINES_MARKER}${midUnits.length} passing test records (${midLines} lines) ...]`,
        );
        const lastKept = unitRun.at(-1)!;
        for (let k = lastKept.start; k < lastKept.endExclusive; k++) {
          outputLines.push(lines[k]!);
        }
        i = nextIdx;
        continue;
      }
    }

    const startTemplate = templates[i]!;
    if (
      protectedLine[i] === 1 ||
      startTemplate.length === 0 ||
      (templateCounts.get(startTemplate) ?? 0) < MIN_TEMPLATE_TOTAL_OCCURRENCES
    ) {
      outputLines.push(lines[i]!);
      i += 1;
      continue;
    }

    let runEnd = i + 1;
    while (
      runEnd < totalLines &&
      isFrequentUnprotected(runEnd, startTemplate)
    ) {
      runEnd += 1;
    }
    const runLength = runEnd - i;
    if (runLength < MIN_RUN_LINES_TO_GROUP) {
      for (let j = i; j < runEnd; j++) {
        outputLines.push(lines[j]!);
      }
      i = runEnd;
      continue;
    }

    for (let j = 0; j < RUN_KEEP_HEAD_EXAMPLES; j++) {
      outputLines.push(lines[i + j]!);
    }
    let sample = "";
    for (let j = i; j < runEnd; j++) {
      const candidate = lines[j]!.trim();
      if (candidate.length > 0) {
        sample = candidate.slice(0, 96);
        break;
      }
    }

    const interiorStart = i + RUN_KEEP_HEAD_EXAMPLES;
    const interiorEnd = runEnd - RUN_KEEP_TAIL_EXAMPLES;
    const anomalyIndices = selectRunAnomalyIndices(
      lines,
      i,
      runEnd,
      interiorStart,
      interiorEnd,
    );

    let cursor = interiorStart;
    let sampleAttached = false;
    for (const anomalyIdx of anomalyIndices) {
      const gap = anomalyIdx - cursor;
      if (gap > 0) {
        groupedLineCount += gap;
        outputLines.push(
          `${GROUPED_LINES_MARKER}${gap} repetitive lines${!sampleAttached && sample ? ` matching "${sample}"` : ""} ...]`,
        );
        sampleAttached = true;
      }
      outputLines.push(lines[anomalyIdx]!);
      cursor = anomalyIdx + 1;
    }
    const tailGap = interiorEnd - cursor;
    if (tailGap > 0) {
      groupedLineCount += tailGap;
      outputLines.push(
        `${GROUPED_LINES_MARKER}${tailGap} repetitive lines${!sampleAttached && sample ? ` matching "${sample}"` : ""} ...]`,
      );
    }

    for (let j = interiorEnd; j < runEnd; j++) {
      outputLines.push(lines[j]!);
    }
    i = runEnd;
  }

  if (groupedLineCount === 0 && !monsterClipMode) {
    // Fallback for wide unique-hit `rg`/`grep` floods (`> 12 KiB`, >=75% `path:line:...` rows).
    const grepGrouped = projectGrepCoverageByFile(lines, toolName);
    if (grepGrouped) {
      return buildProjectedResult(
        grepGrouped.body,
        grepGrouped.omittedLines,
        0,
      );
    }
    return buildCarriageReturnFallback();
  }

  return buildProjectedResult(
    outputLines.join("\n"),
    groupedLineCount,
    groupedPassUnitCount,
  );
}

const GREP_HIT_LINE_RE =
  /^([A-Za-z0-9_./@+-][^\n:]{0,220}):(\d+)((?::\d+)?):(.*)$/u;

/**
 * Losslessly factors repeated `file:line:text` prefixes into `file\n  line:text` blocks
 * for medium-sized search outputs (2-12 KiB). Preserves 100% of match content and 100% of
 * non-match / error / footer lines in original order.
 */
function projectLosslessGrepGrouping(
  lines: readonly string[],
  toolName: "bash" | "powershell" | "codemode" | "grep",
): string | null {
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length < 16) return null;

  let matchedCount = 0;
  let repeatedPathCount = 0;
  let lastFile: string | null = null;
  const out: string[] = [];

  for (const rawLine of lines) {
    if (rawLine.trim().length === 0) {
      lastFile = null;
      out.push(rawLine);
      continue;
    }
    const clean = rawLine.includes("\x1b[")
      ? rawLine.replace(ANSI_CSI_RE, "")
      : rawLine;
    const m = GREP_HIT_LINE_RE.exec(clean);
    if (
      !m ||
      m[1]!.includes(" ") ||
      /^https?$/iu.test(m[1]!) ||
      /^\d+$/u.test(m[1]!)
    ) {
      lastFile = null;
      out.push(rawLine);
      continue;
    }
    const file = m[1]!;
    const lineNo = m[2]!;
    const colPart = m[3] ?? "";
    const rest = m[4]!;
    matchedCount += 1;
    if (file === lastFile) {
      repeatedPathCount += 1;
      out.push(`  ${lineNo}${colPart}:${rest}`);
    } else {
      lastFile = file;
      out.push(file);
      out.push(`  ${lineNo}${colPart}:${rest}`);
    }
  }

  const ratio = matchedCount / nonEmpty.length;
  if (
    matchedCount < 16 ||
    repeatedPathCount < 8 ||
    (toolName !== "grep" && ratio < 0.7)
  ) {
    return null;
  }
  return out.join("\n");
}

/**
 * Groups wide `rg`/`grep` outputs (>= 12 KiB of mostly unique `file:line:text` hits)
 * by file so the model sees full file coverage + top sample lines without carrying
 * 30 KiB of redundant match context across subsequent turns.
 * Always preserves non-match diagnostic/error/footer lines (e.g. trailing `FATAL:` or exit errors).
 */
function projectGrepCoverageByFile(
  lines: readonly string[],
  toolName: "bash" | "powershell" | "codemode" | "grep",
): { readonly body: string; readonly omittedLines: number } | null {
  if (lines.length < 40) return null;
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length < 40) return null;

  const byFile = new Map<string, string[]>();
  const nonMatchLines: string[] = [];
  let matchedCount = 0;
  for (const line of nonEmpty) {
    const clean = line.includes("\x1b[") ? line.replace(ANSI_CSI_RE, "") : line;
    const m = GREP_HIT_LINE_RE.exec(clean);
    if (!m) {
      nonMatchLines.push(clean);
      continue;
    }
    const file = m[1]!;
    // Reject timestamps (`12:34:56`) or URLs (`https:`)
    if (file.includes(" ") || /^https?$/iu.test(file) || /^\d+$/u.test(file)) {
      nonMatchLines.push(clean);
      continue;
    }
    matchedCount += 1;
    let bucket = byFile.get(file);
    if (!bucket) {
      bucket = [];
      byFile.set(file, bucket);
    }
    bucket.push(clean);
  }

  const ratio = matchedCount / nonEmpty.length;
  if (
    matchedCount < 40 ||
    byFile.size < 3 ||
    (toolName !== "grep" && ratio < 0.72)
  ) {
    return null;
  }

  const ranked = [...byFile.entries()].sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
  );
  const maxFilesShown = 12;
  const maxSamplesPerFile = 3;
  const out: string[] = [
    `[search coverage: ${matchedCount} matches across ${ranked.length} files]`,
  ];
  let keptHits = 0;

  for (const [file, hits] of ranked.slice(0, maxFilesShown)) {
    out.push(
      `• ${file} (${hits.length} match${hits.length === 1 ? "" : "es"})`,
    );
    for (const sample of hits.slice(0, maxSamplesPerFile)) {
      const clipped = sample.length > 220 ? `${sample.slice(0, 219)}…` : sample;
      out.push(`  ${clipped}`);
      keptHits += 1;
    }
    if (hits.length > maxSamplesPerFile) {
      out.push(`  ... (+${hits.length - maxSamplesPerFile} more in ${file})`);
    }
  }

  if (ranked.length > maxFilesShown) {
    const rest = ranked.slice(maxFilesShown);
    const restHits = rest.reduce((sum, [, h]) => sum + h.length, 0);
    const previewNames = rest
      .slice(0, 8)
      .map(([f, h]) => `${f} (${h.length})`)
      .join(", ");
    out.push(
      `... (+${rest.length} more file(s), ${restHits} match(es): ${previewNames}${rest.length > 8 ? ", …" : ""})`,
    );
  }

  // Evidence preservation: keep high-signal diagnostic/error non-match lines + final non-match tail lines.
  if (nonMatchLines.length > 0) {
    const preserved = new Set<string>();
    for (const nm of nonMatchLines) {
      if (
        isHighSignalDiagnosticLine(nm) ||
        /^Command exited with code /u.test(nm)
      ) {
        preserved.add(nm);
        if (preserved.size >= 12) break;
      }
    }
    for (const tailNm of nonMatchLines.slice(-3)) {
      if (preserved.size >= 15) break;
      preserved.add(tailNm);
    }
    for (const kept of preserved) {
      out.push(kept);
    }
  }

  const omittedLines = Math.max(0, matchedCount - keptHits);
  if (omittedLines < 20) return null;
  return { body: out.join("\n"), omittedLines };
}

const MISSING_RUNTIME_MODULE_RE =
  /\b(?:No module named|Cannot find module|ERR_MODULE_NOT_FOUND|ModuleNotFoundError)\b/iu;

const MISSING_COMMAND_OR_MODULE_RE =
  /\b(?:command not found|not recognized as an internal|No module named|Cannot find module|ERR_MODULE_NOT_FOUND|ModuleNotFoundError)\b/iu;

const EXPLORATION_CLI_NOT_FOUND_RE =
  /(?:^|[\s:/])(?:rg|fd|fdfind|ag|ack|bat|tree|jq|exa|eza|fzf|sd):\s*(?:command not found|not found)\b|\b(?:rg|fd|fdfind|ag|ack|bat|tree|jq|exa|eza|fzf|sd)\b[^\n]*\bnot recognized as an internal\b/iu;

const ARTIFACT_PATH_RE =
  /(?:^|[\s("'`])((?:[A-Za-z0-9_.@-]+\/)*(?:dist|lib|build|out)\/[A-Za-z0-9_./@-]+\.(?:[cm]?js|so|pyd))\b/gu;

/**
 * Zero-cost failure-only shell environment diagnostic:
 * 1. Stale compiled artifact detection (e.g. failed test stack trace hits `lib/index.js`
 *    whose mtime is older than a mutated source file in `src/`).
 * 2. Failure-triggered manifest command facts (only on exit 127 / missing command / missing module,
 *    emitted at most once per session).
 */
export function diagnoseShellFailureEnvironment(options: {
  readonly cwd: string;
  readonly exitCode?: number;
  readonly isError: boolean;
  readonly rawOutput: string;
  readonly mutatedAbsPaths: ReadonlySet<string>;
  readonly alreadyEmittedManifestFacts: boolean;
  readonly sessionEditedRangesByRelPath?: ReadonlyMap<
    string,
    ReadonlyArray<readonly [number, number]>
  >;
}): {
  readonly notice?: string;
  readonly emittedManifestFacts?: boolean;
} {
  const { cwd, exitCode, isError, rawOutput, mutatedAbsPaths } = options;
  if (!isError && (exitCode === undefined || exitCode === 0)) {
    return {};
  }

  const notes: string[] = [];

  const TEST_SOURCE_PATH_RE =
    /(?:^|\/)(?:tests?|testing|specs?|__tests__|fixtures?)\/|(?:^|\/)test_[^/]+\.py$|\.(?:test|spec)\.[^./]+$|_test\.go$/iu;

  // 1. Stale compiled build artifact check (ignore test-only mutations so editing tests never triggers false rebuild notices)
  if (mutatedAbsPaths.size > 0 && rawOutput) {
    let latestSrcMtime = 0;
    let latestSrcRel = "";
    const mutatedBasenames = new Set<string>();
    const mutatedSrcAbsPaths: string[] = [];
    for (const abs of mutatedAbsPaths) {
      const rel = path.relative(cwd, abs).split(path.sep).join("/");
      if (TEST_SOURCE_PATH_RE.test(rel)) continue;
      mutatedSrcAbsPaths.push(abs);
      try {
        const st = fs.statSync(abs);
        if (st.mtimeMs > latestSrcMtime) {
          latestSrcMtime = st.mtimeMs;
          latestSrcRel = rel;
        }
        mutatedBasenames.add(
          path.basename(abs, path.extname(abs)).toLowerCase(),
        );
      } catch {
        // ignore deleted paths
      }
    }
    if (latestSrcMtime > 0) {
      const seenArtifacts = new Set<string>();
      ARTIFACT_PATH_RE.lastIndex = 0;
      let m = ARTIFACT_PATH_RE.exec(rawOutput);
      while (m !== null && seenArtifacts.size < 6) {
        const candRel = m[1]!;
        m = ARTIFACT_PATH_RE.exec(rawOutput);
        if (seenArtifacts.has(candRel)) continue;
        seenArtifacts.add(candRel);
        const candAbs = path.resolve(cwd, candRel);
        if (mutatedAbsPaths.has(candAbs)) continue;
        try {
          const st = fs.statSync(candAbs);
          if (!st.isFile()) continue;
          const artBase = path
            .basename(candAbs, path.extname(candAbs))
            .toLowerCase();
          const artParentPkg = candRel.split(/\/(?:dist|lib|build|out)\//u)[0];
          const samePackageMutated = mutatedSrcAbsPaths.some((srcAbs) => {
            const srcRel = path.relative(cwd, srcAbs).split(path.sep).join("/");
            return artParentPkg
              ? srcRel.startsWith(`${artParentPkg}/`)
              : mutatedBasenames.has(artBase);
          });
          if (samePackageMutated && st.mtimeMs + 50 < latestSrcMtime) {
            notes.push(
              `[build artifact stale: ${candRel} is older than modified ${latestSrcRel}]`,
            );
            break;
          }
        } catch {
          // ignore missing candidate
        }
      }
    }
  }

  // 1.5. Traceback ∩ Diff attribution: highlight when a failing frame lies inside lines edited in this session.
  if (mutatedAbsPaths.size > 0 && rawOutput) {
    const attribution = attributeFailureFramesToEditedLines(
      cwd,
      rawOutput,
      mutatedAbsPaths,
      options.sessionEditedRangesByRelPath,
    );
    if (attribution) {
      notes.push(attribution);
    }
  }

  // 2. Failure-triggered manifest command facts (once per session, 0 tokens on normal runs).
  // Skip when the failure is only a missing interactive/search CLI (e.g. `rg: command not found`)
  // with no runtime module/dependency error, so we neither emit noise nor burn the one-shot slot.
  let emittedManifestFacts = false;
  const isExplorationCliOnlyMiss =
    EXPLORATION_CLI_NOT_FOUND_RE.test(rawOutput) &&
    !MISSING_RUNTIME_MODULE_RE.test(rawOutput);
  if (
    !options.alreadyEmittedManifestFacts &&
    !isExplorationCliOnlyMiss &&
    (exitCode === 127 || MISSING_COMMAND_OR_MODULE_RE.test(rawOutput))
  ) {
    const facts = collectRepoManifestFacts(cwd);
    if (facts) {
      notes.push(facts);
      emittedManifestFacts = true;
    }
  }

  if (notes.length === 0) return {};
  return {
    notice: notes.join("\n"),
    ...(emittedManifestFacts ? { emittedManifestFacts: true } : {}),
  };
}

function collectRepoManifestFacts(cwd: string): string | null {
  const parts: string[] = [];

  try {
    const pkgPath = path.join(cwd, "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, unknown>;
      };
      if (pkg?.scripts && typeof pkg.scripts === "object") {
        const keys = Object.keys(pkg.scripts)
          .filter((k) =>
            /^(?:build|test|check|lint|typecheck|compile|dev)/iu.test(k),
          )
          .slice(0, 10);
        if (keys.length > 0) {
          parts.push(`package.json scripts: ${keys.join(", ")}`);
        }
      }
    }
  } catch {
    // ignore malformed package.json
  }

  try {
    const binDir = path.join(cwd, "node_modules", ".bin");
    if (fs.existsSync(binDir)) {
      const runners = [
        "jest",
        "vitest",
        "mocha",
        "karma",
        "tsc",
        "gulp",
        "rollup",
        "vite",
        "biome",
      ].filter((name) => fs.existsSync(path.join(binDir, name)));
      if (runners.length > 0) {
        parts.push(`node_modules/.bin: ${runners.join(", ")}`);
      }
    }
  } catch {
    // ignore
  }

  try {
    const mkPath = path.join(cwd, "Makefile");
    if (fs.existsSync(mkPath)) {
      const mk = fs.readFileSync(mkPath, "utf8").slice(0, 16_384);
      const targets: string[] = [];
      for (const m of mk.matchAll(/^([A-Za-z0-9_.-]+)\s*:/gmu)) {
        const t = m[1]!;
        if (
          /^(?:build|test|check|lint|all|compile|dev)/iu.test(t) &&
          !targets.includes(t)
        ) {
          targets.push(t);
          if (targets.length >= 8) break;
        }
      }
      if (targets.length > 0) {
        parts.push(`Makefile targets: ${targets.join(", ")}`);
      }
    }
  } catch {
    // ignore
  }

  const pyMarkers = [
    "tests/runtests.py",
    "pytest.ini",
    "pyproject.toml",
    "tox.ini",
    "Cargo.toml",
    "go.mod",
  ].filter((rel) => fs.existsSync(path.join(cwd, rel)));
  if (pyMarkers.length > 0) {
    parts.push(`manifests: ${pyMarkers.join(", ")}`);
  }

  if (parts.length === 0) return null;
  const joined = `[repo facts: ${parts.join(" · ")}]`;
  return joined.length > 520 ? `${joined.slice(0, 517)}...]` : joined;
}

const PY_FRAME_RE = /File\s+"([^"\n]+)",\s+line\s+(\d+)/gu;
const GENERIC_FRAME_RE =
  /(?:^|[\s("'`])([A-Za-z0-9_./@-]+\.(?:py|js|mjs|cjs|ts|tsx|jsx|rs|go|c|cc|cpp|cxx|C|h|hh|hpp|hxx)):(\d+)(?::\d+)?\b/gu;
const DIFF_NEW_RANGE_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gmu;

function attributeFailureFramesToEditedLines(
  cwd: string,
  rawOutput: string,
  mutatedAbsPaths: ReadonlySet<string>,
  sessionEditedRangesByRelPath?: ReadonlyMap<
    string,
    ReadonlyArray<readonly [number, number]>
  >,
): string | null {
  if (mutatedAbsPaths.size === 0 || rawOutput.length === 0) return null;
  const scanText =
    rawOutput.length > 32_768 ? rawOutput.slice(-32_768) : rawOutput;

  // Map normalized relative paths of mutated files to their absolute paths
  const relByNorm = new Map<string, string>();
  for (const abs of mutatedAbsPaths) {
    const rel = path.relative(cwd, abs).split(path.sep).join("/");
    if (!rel || rel.startsWith("..")) continue;
    relByNorm.set(rel, rel);
  }
  if (relByNorm.size === 0) return null;

  const candidateFrames: { rel: string; line: number }[] = [];
  const seenFrame = new Set<string>();
  const addFrame = (rawFile: string, lineStr: string) => {
    const line = Number(lineStr);
    if (!Number.isFinite(line) || line <= 0) return;
    const normalized = rawFile.replace(/\\/gu, "/").replace(/^\.\//u, "");
    let matchedRel = relByNorm.get(normalized);
    if (!matchedRel) {
      const absFromCwd = path.resolve(cwd, normalized);
      const relFromCwd = path
        .relative(cwd, absFromCwd)
        .split(path.sep)
        .join("/");
      matchedRel = relByNorm.get(relFromCwd);
    }
    const isAbsInput =
      normalized.startsWith("/") || /^[A-Za-z]:\//u.test(normalized);
    if (!matchedRel && !isAbsInput) {
      for (const rel of relByNorm.values()) {
        if (normalized.endsWith(`/${rel}`)) {
          matchedRel = rel;
          break;
        }
      }
    }
    if (!matchedRel) return;
    const key = `${matchedRel}:${line}`;
    if (seenFrame.has(key)) return;
    seenFrame.add(key);
    candidateFrames.push({ rel: matchedRel, line });
  };

  PY_FRAME_RE.lastIndex = 0;
  let m = PY_FRAME_RE.exec(scanText);
  while (m !== null && candidateFrames.length < 16) {
    addFrame(m[1]!, m[2]!);
    m = PY_FRAME_RE.exec(scanText);
  }
  GENERIC_FRAME_RE.lastIndex = 0;
  m = GENERIC_FRAME_RE.exec(scanText);
  while (m !== null && candidateFrames.length < 24) {
    addFrame(m[1]!, m[2]!);
    m = GENERIC_FRAME_RE.exec(scanText);
  }

  if (candidateFrames.length === 0) return null;

  // Query git diff -U0 HEAD for just the candidate mutated files (bounded 100ms timeout)
  const filesToDiff = [...new Set(candidateFrames.map((f) => f.rel))].slice(
    0,
    8,
  );
  let diffOut = "";
  let gitDiffSucceeded = false;
  let gitErrorReason: "not_repo" | "no_head" | "other" | null = null;
  try {
    diffOut = execFileSync(
      "git",
      [
        "diff",
        "-U0",
        "--relative",
        "--no-color",
        "--no-ext-diff",
        "--dst-prefix=b/",
        "HEAD",
        "--",
        ...filesToDiff,
      ],
      {
        cwd,
        encoding: "utf8",
        timeout: 500,
        maxBuffer: 256 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    gitDiffSucceeded = true;
  } catch (err) {
    gitDiffSucceeded = false;
    const stderr = String(
      (err as { stderr?: unknown } | undefined)?.stderr ?? "",
    );
    if (/not a git repository/iu.test(stderr)) {
      gitErrorReason = "not_repo";
    } else if (
      /unknown revision|bad revision|ambiguous argument 'HEAD'/iu.test(stderr)
    ) {
      gitErrorReason = "no_head";
    } else {
      gitErrorReason = "other";
    }
  }

  const matchInMemoryFallback = (
    frames: ReadonlyArray<{ readonly rel: string; readonly line: number }>,
  ): string | null => {
    if (
      !sessionEditedRangesByRelPath ||
      sessionEditedRangesByRelPath.size === 0
    ) {
      return null;
    }
    for (const frame of frames) {
      const ranges = sessionEditedRangesByRelPath.get(frame.rel);
      if (!ranges) continue;
      if (ranges.some(([lo, hi]) => frame.line >= lo && frame.line <= hi)) {
        return `${EDIT_ATTRIBUTION_MARKER} failing frame ${frame.rel}:${frame.line} overlaps session-edited lines`;
      }
      if (
        ranges.some(([lo, hi]) => frame.line >= lo - 2 && frame.line <= hi + 2)
      ) {
        return `${EDIT_ATTRIBUTION_MARKER} failing frame ${frame.rel}:${frame.line} is near session-edited lines`;
      }
    }
    return null;
  };

  if (gitDiffSucceeded) {
    if (diffOut) {
      const editedRangesByFile = new Map<string, Array<[number, number]>>();
      let currentFile: string | null = null;
      for (const line of diffOut.split("\n")) {
        if (line.startsWith("+++ b/")) {
          currentFile = line.slice(6).trim();
          continue;
        }
        if (currentFile && line.startsWith("@@ ")) {
          DIFF_NEW_RANGE_RE.lastIndex = 0;
          const hm = DIFF_NEW_RANGE_RE.exec(line);
          if (hm) {
            const start = Number(hm[1]);
            const count = hm[2] !== undefined ? Number(hm[2]) : 1;
            const end = start + Math.max(0, count - 1);
            let list = editedRangesByFile.get(currentFile);
            if (!list) {
              list = [];
              editedRangesByFile.set(currentFile, list);
            }
            list.push([Math.max(1, start), Math.max(start, end)]);
          }
        }
      }

      for (const frame of candidateFrames) {
        const ranges = editedRangesByFile.get(frame.rel);
        if (!ranges) continue;
        if (ranges.some(([lo, hi]) => frame.line >= lo && frame.line <= hi)) {
          return `${EDIT_ATTRIBUTION_MARKER} failing frame ${frame.rel}:${frame.line} overlaps lines changed vs HEAD`;
        }
        if (
          ranges.some(
            ([lo, hi]) => frame.line >= lo - 2 && frame.line <= hi + 2,
          )
        ) {
          return `${EDIT_ATTRIBUTION_MARKER} failing frame ${frame.rel}:${frame.line} is near lines changed vs HEAD`;
        }
      }
    }

    // Tracked files clean vs HEAD (e.g. reverted) must NOT fall back to stale
    // in-memory edit ranges. Only allow per-file fallback for provably untracked
    // workspace files that have in-memory session edits.
    if (sessionEditedRangesByRelPath && sessionEditedRangesByRelPath.size > 0) {
      const candidateUntrackedCheck = candidateFrames.filter((f) =>
        sessionEditedRangesByRelPath.has(f.rel),
      );
      if (candidateUntrackedCheck.length > 0) {
        try {
          const uniqueRels = [
            ...new Set(candidateUntrackedCheck.map((f) => f.rel)),
          ];
          const statusOut = execFileSync(
            "git",
            [
              "status",
              "--porcelain=v1",
              "--untracked-files=all",
              "--",
              ...uniqueRels,
            ],
            {
              cwd,
              encoding: "utf8",
              timeout: 500,
              maxBuffer: 64 * 1024,
              stdio: ["ignore", "pipe", "ignore"],
            },
          );
          const untrackedRels = new Set<string>();
          for (const line of statusOut.split("\n")) {
            if (line.startsWith("?? ")) {
              untrackedRels.add(line.slice(3).trim().replace(/^"|"$/gu, ""));
            }
          }
          if (untrackedRels.size > 0) {
            const untrackedFrames = candidateUntrackedCheck.filter((f) =>
              untrackedRels.has(f.rel),
            );
            const fallbackHit = matchInMemoryFallback(untrackedFrames);
            if (fallbackHit) return fallbackHit;
          }
        } catch {
          // Fail closed on git status error.
        }
      }
    }
    return null;
  }

  // Only activate full in-memory fallback when proven non-Git or commitless repo (never on Git timeout/overflow).
  if (gitErrorReason === "not_repo" || gitErrorReason === "no_head") {
    return matchInMemoryFallback(candidateFrames);
  }
  return null;
}
