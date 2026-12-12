export const PROJECTED_OUTPUT_MARKER = "[projected ";
export const GROUPED_LINES_MARKER = "[... grouped ";
export const RESCUED_HEAD_MARKER =
  "[rescued first root-cause diagnostic(s) from omitted lines";
export const MIN_TURN0_PROJECTION_CHARS = 12_288; // 12 KiB
export const MIN_TURN0_SAVED_CHARS = 6_144; // 6 KiB minimum savings
export const MAX_TURN0_PROJECTED_RATIO = 0.65;

const HEAD_PROTECTED_LINES = 16;
const TAIL_PROTECTED_LINES = 24;
const DIAGNOSTIC_HALO_LINES = 3;
const MIN_TEMPLATE_TOTAL_OCCURRENCES = 12;
const MIN_RUN_LINES_TO_GROUP = 8;
const RUN_KEEP_HEAD_EXAMPLES = 2;
const RUN_KEEP_TAIL_EXAMPLES = 1;

const HIGH_SIGNAL_LINE_RE =
  /\b(?:error|err!|fail|failed|failure|fatal|panic|exception|assert|assertionerror|typeerror|referenceerror|syntaxerror|rangeerror|uncaught|segfault|enoent|eacces|eperm|econnrefused|timed?\s*out|expected|actual|caused\s+by|mismatch)\b|\b(?:exit|rc|exit_code|returncode)\s*[:=]\s*[1-9]\d*\b|\b(?:status|status_code|http|http_status|code)\s*[:=]\s*(?![23]\d{2}\b)[1-9]\d*\b|HTTP\/\d(?:\.\d)?\s+[45]\d{2}\b|^(?:npm\s+ERR!|error\[E\d+\]|FAIL\s|✖\s|✗\s|<{7}\s|={7}$|>{7}\s|@@\s)/iu;

const SEMANTIC_STATUS_VALUE_RE =
  /(\b(?:status|status_code|http|http_status|code|exit|rc|exit_code|returncode)\s*[:=]\s*|HTTP\/\d(?:\.\d)?\s+)(\d+)/giu;

function formatKiB(chars: number) {
  return `${(chars / 1024).toFixed(1)} KiB`;
}

export function normalizeLineTemplate(line: string): string {
  const trimmed = line.trim();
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
  return HIGH_SIGNAL_LINE_RE.test(line.trim());
}

export interface Turn0ShellObservation {
  readonly isError: boolean;
  readonly exitCode?: number;
  readonly rescuedHeadBlock?: string;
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
    // Fallback on failing command without standard error keywords: show first 8 non-empty startup lines.
    const fallback: string[] = [];
    for (let i = 0; i < headLines.length && fallback.length < 8; i++) {
      const line = headLines[i]!.trimEnd();
      if (!line.trim()) continue;
      fallback.push(
        `L${i + 1}: ${line.length > 240 ? `${line.slice(0, 239)}…` : line}`,
      );
    }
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

export interface Turn0ProjectionResult {
  readonly projectedText: string;
  readonly savedChars: number;
  readonly groupedLineCount: number;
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
export function projectTurn0ShellOutput(options: {
  readonly rawText: string;
  readonly toolName: "bash" | "powershell";
  readonly entryId: string;
  readonly observation?: Turn0ShellObservation;
}): Turn0ProjectionResult | null {
  const { rawText, toolName, entryId, observation } = options;
  if (
    rawText.length < MIN_TURN0_PROJECTION_CHARS ||
    rawText.includes(PROJECTED_OUTPUT_MARKER) ||
    rawText.includes("[... folded ")
  ) {
    return null;
  }

  const lines = rawText.split("\n");
  const totalLines = lines.length;
  if (
    totalLines <
    HEAD_PROTECTED_LINES + TAIL_PROTECTED_LINES + MIN_RUN_LINES_TO_GROUP
  ) {
    return null;
  }

  const protectedLine = new Uint8Array(totalLines);
  for (let i = 0; i < Math.min(HEAD_PROTECTED_LINES, totalLines); i++) {
    protectedLine[i] = 1;
  }
  for (
    let i = Math.max(0, totalLines - TAIL_PROTECTED_LINES);
    i < totalLines;
    i++
  ) {
    protectedLine[i] = 1;
  }

  for (let i = 0; i < totalLines; i++) {
    if (!isHighSignalDiagnosticLine(lines[i]!)) continue;
    const start = Math.max(0, i - DIAGNOSTIC_HALO_LINES);
    const end = Math.min(totalLines - 1, i + DIAGNOSTIC_HALO_LINES);
    for (let j = start; j <= end; j++) {
      protectedLine[j] = 1;
    }
  }

  const templates = new Array<string>(totalLines);
  const templateCounts = new Map<string, number>();
  for (let i = 0; i < totalLines; i++) {
    const tpl = normalizeLineTemplate(lines[i]!);
    templates[i] = tpl;
    if (tpl.length > 0) {
      templateCounts.set(tpl, (templateCounts.get(tpl) ?? 0) + 1);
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
  let i = 0;
  while (i < totalLines) {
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
    const omitted = runLength - RUN_KEEP_HEAD_EXAMPLES - RUN_KEEP_TAIL_EXAMPLES;
    groupedLineCount += omitted;

    let sample = "";
    for (let j = i; j < runEnd; j++) {
      const candidate = lines[j]!.trim();
      if (candidate.length > 0) {
        sample = candidate.slice(0, 96);
        break;
      }
    }
    outputLines.push(
      `${GROUPED_LINES_MARKER}${omitted} repetitive lines${sample ? ` matching "${sample}"` : ""} ...]`,
    );
    for (let j = runEnd - RUN_KEEP_TAIL_EXAMPLES; j < runEnd; j++) {
      outputLines.push(lines[j]!);
    }
    i = runEnd;
  }

  if (groupedLineCount === 0) return null;

  const statusTag =
    typeof observation?.exitCode === "number" &&
    Number.isFinite(observation.exitCode)
      ? `exit ${observation.exitCode}`
      : observation?.isError
        ? "error"
        : "ok";

  const body = outputLines.join("\n");
  const provisionalFooter = `\n${PROJECTED_OUTPUT_MARKER}${toolName} output · ${statusTag} · ${groupedLineCount} repetitive lines grouped (${formatKiB(rawText.length)} -> 0.0 KiB); raw output in session entry ${entryId}]`;
  const projectedApproxBytes = body.length + provisionalFooter.length;
  const footer = `${PROJECTED_OUTPUT_MARKER}${toolName} output · ${statusTag} · ${groupedLineCount} repetitive lines grouped (${formatKiB(rawText.length)} -> ${formatKiB(projectedApproxBytes)}); raw output in session entry ${entryId}]`;
  const projectedText = `${body}\n${footer}`;

  const savedChars = rawText.length - projectedText.length;
  if (
    savedChars < MIN_TURN0_SAVED_CHARS ||
    projectedText.length >
      Math.floor(rawText.length * MAX_TURN0_PROJECTED_RATIO)
  ) {
    return null;
  }

  return {
    projectedText,
    savedChars,
    groupedLineCount,
  };
}
