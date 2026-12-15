import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  analyzeVerificationExecution,
  classifyVerificationKind,
  hasNonExecutingVerificationFlag,
  type VerificationOutcome,
} from "../../model-info/verification-evidence.ts";
import { classifyVerificationCommand } from "../../model-info/verification-guard.ts";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const moduleRequire =
  typeof require === "function" && typeof __filename === "string"
    ? require
    : createRequire(import.meta.url);
let cachedOutputProjection:
  | typeof import("../../model-info/output-projection.ts")
  | undefined;
const getOutputProjection = () =>
  (cachedOutputProjection ??= moduleRequire(
    path.resolve(MODULE_DIR, "../../model-info/output-projection.ts"),
  ) as typeof import("../../model-info/output-projection.ts"));

export const TRIAL_EVIDENCE_ENTRY_TYPE = "openpi-trial-evidence";
export const MAX_TRIAL_RECORDS = 128;
/**
 * Baseline receipts never match apply's `^trial:[0-9a-f]{32}$` CAS format, so a
 * baseline measurement can never authorize an apply.
 */
export const BASELINE_RECEIPT_PREFIX = "baseline:";
const MAX_TRIAL_METRIC_LINES = 4;
const MAX_TRIAL_METRIC_LINE_CHARS = 160;
const TREE_SHA_RE = /^[0-9a-f]{40,64}$/u;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/gu;

const VALID_VERIFICATION_OUTCOMES = new Set<string>([
  "passed",
  "failed",
  "zero-tests",
  "all-skipped",
  "collection-only",
  "cancelled",
  "unknown",
]);

export interface TrialVerificationRecord {
  readonly receipt: string;
  readonly subagentId: string;
  readonly generation: number;
  readonly command: string;
  readonly status: VerificationOutcome;
  /** Older pipeline passes could be inferred from partial TAP or wrapper counts. */
  readonly pipelineVerified?: true;
  readonly exitCode?: number;
  readonly durationMs: number;
  readonly counts?: {
    readonly passed: number;
    readonly failed: number;
    readonly skipped: number;
  };
  readonly failingCases: readonly string[];
  readonly touchedFileCount: number;
  readonly sideEffectCount: number;
  /** Tracked candidate files the trial command modified (subset of `sideEffectCount`). */
  readonly trackedSideEffectCount?: number;
  /** Side effects could not be inspected after the run. */
  readonly sideEffectsUnverified?: true;
  readonly recordedAt: number;
  /** Parent snapshot tree the trial (candidate or baseline) was measured on. */
  readonly baseTreeSha?: string;
  /** Execution subdirectory inside the trial worktree, if any. */
  readonly subdir?: string;
  /** Last metric lines from the trial output, verbatim. */
  readonly metrics?: readonly string[];
}

/**
 * Unique lookup key for one command measurement on a frozen trial tree.
 * Separating measurement identity from `receipt` (the CAS apply patch identity)
 * prevents a later passing command on the same candidate from erasing an earlier
 * failing verification command.
 */
export function trialMeasurementKey(
  receipt: string,
  command: string,
  subdir?: string,
) {
  return `${receipt}\0${subdir ?? ""}\0${command}`;
}

export interface SessionBranchEntryLike {
  readonly type?: string;
  readonly customType?: string;
  readonly data?: unknown;
}

/**
 * Evicts complete receipt groups when measurement count exceeds `limit` so
 * cache pressure can never drop only an earlier failing command while leaving
 * a later passing sibling behind.
 */
export function evictOldestTrialReceipts(
  target: Map<string, TrialVerificationRecord>,
  limit = MAX_TRIAL_RECORDS,
) {
  while (target.size > limit) {
    const oldest = target.values().next().value;
    if (!oldest) break;
    const evictReceipt = oldest.receipt;
    for (const [key, rec] of [...target.entries()]) {
      if (rec.receipt === evictReceipt) target.delete(key);
    }
  }
}

export function restoreTrialRecordsFromBranch(
  branch: readonly SessionBranchEntryLike[],
  target: Map<string, TrialVerificationRecord>,
) {
  target.clear();
  for (const entry of branch) {
    if (
      entry.type !== "custom" ||
      entry.customType !== TRIAL_EVIDENCE_ENTRY_TYPE ||
      !entry.data ||
      typeof entry.data !== "object"
    ) {
      continue;
    }
    const d = entry.data as Partial<TrialVerificationRecord>;
    if (
      typeof d.receipt !== "string" ||
      !d.receipt ||
      typeof d.subagentId !== "string" ||
      !d.subagentId ||
      typeof d.generation !== "number" ||
      !Number.isFinite(d.generation) ||
      typeof d.command !== "string" ||
      !d.command ||
      typeof d.status !== "string" ||
      !VALID_VERIFICATION_OUTCOMES.has(d.status)
    ) {
      continue;
    }
    const rawCounts = d.counts as
      | Partial<{ passed: unknown; failed: unknown; skipped: unknown }>
      | undefined;
    const counts =
      rawCounts &&
      typeof rawCounts.passed === "number" &&
      Number.isFinite(rawCounts.passed) &&
      typeof rawCounts.failed === "number" &&
      Number.isFinite(rawCounts.failed) &&
      typeof rawCounts.skipped === "number" &&
      Number.isFinite(rawCounts.skipped)
        ? {
            passed: rawCounts.passed,
            failed: rawCounts.failed,
            skipped: rawCounts.skipped,
          }
        : undefined;
    const subdir =
      typeof d.subdir === "string" && d.subdir.length > 0
        ? d.subdir
        : undefined;
    const key = trialMeasurementKey(d.receipt, d.command, subdir);
    target.delete(key);
    target.set(key, {
      receipt: d.receipt,
      subagentId: d.subagentId,
      generation: d.generation,
      command: d.command,
      status: d.status,
      ...(d.pipelineVerified === true
        ? { pipelineVerified: true as const }
        : {}),
      ...(typeof d.exitCode === "number" && Number.isFinite(d.exitCode)
        ? { exitCode: d.exitCode }
        : {}),
      durationMs:
        typeof d.durationMs === "number" && Number.isFinite(d.durationMs)
          ? d.durationMs
          : 0,
      ...(counts ? { counts } : {}),
      failingCases: Array.isArray(d.failingCases)
        ? d.failingCases.slice(0, 3).map(String)
        : [],
      touchedFileCount:
        typeof d.touchedFileCount === "number" &&
        Number.isFinite(d.touchedFileCount)
          ? d.touchedFileCount
          : 0,
      sideEffectCount:
        typeof d.sideEffectCount === "number" &&
        Number.isFinite(d.sideEffectCount)
          ? d.sideEffectCount
          : 0,
      ...(typeof d.trackedSideEffectCount === "number" &&
      Number.isFinite(d.trackedSideEffectCount)
        ? { trackedSideEffectCount: d.trackedSideEffectCount }
        : {}),
      ...(d.sideEffectsUnverified === true
        ? { sideEffectsUnverified: true as const }
        : {}),
      recordedAt:
        typeof d.recordedAt === "number" && Number.isFinite(d.recordedAt)
          ? d.recordedAt
          : 0,
      ...(typeof d.baseTreeSha === "string" && TREE_SHA_RE.test(d.baseTreeSha)
        ? { baseTreeSha: d.baseTreeSha }
        : {}),
      ...(subdir !== undefined ? { subdir } : {}),
      ...(Array.isArray(d.metrics)
        ? {
            metrics: d.metrics
              .slice(0, MAX_TRIAL_METRIC_LINES)
              .map((m) => String(m).slice(0, MAX_TRIAL_METRIC_LINE_CHARS)),
          }
        : {}),
    });
  }
  evictOldestTrialReceipts(target, MAX_TRIAL_RECORDS);
}

/** Last distinct metric lines of a trial output (ANSI-stripped, trimmed, capped). */
export function extractTrialMetricLines(
  output: string,
  limit = MAX_TRIAL_METRIC_LINES,
) {
  const picked: string[] = [];
  const lines = output.replace(ANSI_ESCAPE_RE, "").split(/\r?\n/u);
  for (let i = lines.length - 1; i >= 0 && picked.length < limit; i--) {
    const raw = lines[i]!.trim();
    const metric = getOutputProjection().findScientificMetric(raw);
    if (!metric) continue;
    const start =
      metric.index + metric[0].length > MAX_TRIAL_METRIC_LINE_CHARS
        ? metric.index
        : 0;
    const line = raw.slice(start, start + MAX_TRIAL_METRIC_LINE_CHARS);
    if (picked.includes(line)) continue;
    picked.push(line);
  }
  return picked.reverse();
}

/** Identity of a baseline measurement: same parent tree, subdir, and command. */
export function computeBaselineReceipt(
  treeSha: string,
  subdir: string | undefined,
  command: string,
) {
  const digest = createHash("sha256")
    .update(`${treeSha}\0${subdir ?? ""}\0${command}`)
    .digest("hex");
  return `${BASELINE_RECEIPT_PREFIX}${digest.slice(0, 32)}`;
}

function formatPairRow(label: string, rec: TrialVerificationRecord) {
  const countStr = rec.counts
    ? ` (${rec.counts.passed} passed, ${rec.counts.failed} failed${rec.counts.skipped > 0 ? `, ${rec.counts.skipped} skipped` : ""})`
    : "";
  const metricLines = (rec.metrics ?? []).map((m) => `\n    ${m}`).join("");
  return `- ${label}: ${rec.status}${countStr} · exit=${rec.exitCode ?? "unknown"} · ${rec.durationMs}ms${metricLines}`;
}

/**
 * Baseline (unpatched parent snapshot) vs candidate rows with verbatim metric
 * lines. No deltas are computed: units are unknown, so the model compares.
 */
export function formatBaselinePair(
  baseline: TrialVerificationRecord,
  candidate: TrialVerificationRecord,
) {
  return `\n[baseline vs candidate · \`${candidate.command}\`]\n${formatPairRow("baseline (unpatched parent)", baseline)}\n${formatPairRow(`candidate ${candidate.subagentId} (gen ${candidate.generation})`, candidate)}`;
}

export function formatTrialComparison(
  records: Iterable<TrialVerificationRecord>,
  command: string,
  baseTreeSha?: string,
  subdir?: string,
): string {
  const byCandidate = new Map<string, TrialVerificationRecord>();
  for (const rec of records) {
    if (rec.command !== command) continue;
    if (rec.receipt.startsWith(BASELINE_RECEIPT_PREFIX)) continue;
    // Candidates measured on a different parent state or subdir are not comparable.
    if (baseTreeSha !== undefined && rec.baseTreeSha !== baseTreeSha) continue;
    if (subdir !== undefined && (rec.subdir ?? "") !== subdir) continue;
    // Key by receipt so distinct path/hunk selections of the same generation
    // do not collapse into one row.
    byCandidate.set(rec.receipt, rec);
  }
  if (byCandidate.size < 2) return "";
  const selected = [...byCandidate.values()].slice(-4);
  const countByGen = new Map<string, number>();
  for (const rec of selected) {
    const genKey = `${rec.subagentId}#${rec.generation}`;
    countByGen.set(genKey, (countByGen.get(genKey) ?? 0) + 1);
  }
  const rows = selected.map((rec) => {
    const genKey = `${rec.subagentId}#${rec.generation}`;
    const receiptTag =
      (countByGen.get(genKey) ?? 0) > 1
        ? ` [${rec.receipt.replace(/^trial:/u, "").slice(0, 6)}]`
        : "";
    const countStr = rec.counts
      ? ` (${rec.counts.passed} passed, ${rec.counts.failed} failed${rec.counts.skipped > 0 ? `, ${rec.counts.skipped} skipped` : ""})`
      : "";
    const failPreview =
      rec.failingCases.length > 0
        ? ` [${rec.failingCases.slice(0, 2).join(", ")}]`
        : "";
    const sideStr =
      rec.sideEffectCount > 0 ? ` · ${rec.sideEffectCount} side-effect` : "";
    return `- ${rec.subagentId} (gen ${rec.generation})${receiptTag}: ${rec.status}${countStr}${failPreview} · ${rec.durationMs}ms · ${rec.touchedFileCount} file(s)${sideStr}`;
  });
  return `\n[trial compare · \`${command}\`]\n${rows.join("\n")}`;
}

export function evaluateTrialOutcome(
  command: string,
  run: {
    cmdIsError: boolean;
    exitCode: number | undefined;
    cmdOutputText: string;
  },
) {
  const { isVerification, exitCodeReliable } =
    classifyVerificationCommand(command);
  const verifiedEvidence = isVerification
    ? analyzeVerificationExecution({
        command,
        exitCodeReliable,
        scopeKey: `trial:${command}`,
        isError: run.cmdIsError,
        exitCode: run.exitCode,
        rawOutput: run.cmdOutputText,
      })
    : undefined;
  const verificationStatus: VerificationOutcome = verifiedEvidence
    ? verifiedEvidence.outcome
    : run.exitCode === 0 && !run.cmdIsError
      ? "passed"
      : run.exitCode !== undefined || run.cmdIsError
        ? "failed"
        : "unknown";
  const pipelineVerified =
    !exitCodeReliable && verifiedEvidence?.outcome === "passed";
  return { verifiedEvidence, verificationStatus, pipelineVerified };
}

function collectRecordsForReceipt(
  records: ReadonlyMap<string, TrialVerificationRecord>,
  expectedReceipt: string,
): TrialVerificationRecord[] {
  const matched: TrialVerificationRecord[] = [];
  for (const rec of records.values()) {
    if (rec.receipt === expectedReceipt) matched.push(rec);
  }
  return matched;
}

function isEligibleVerificationPass(rec: TrialVerificationRecord) {
  if (rec.status !== "passed") return false;
  const { isVerification, exitCodeReliable } = classifyVerificationCommand(
    rec.command,
  );
  if (
    !isVerification ||
    hasNonExecutingVerificationFlag(
      rec.command,
      classifyVerificationKind(rec.command),
    )
  ) {
    return false;
  }
  // Older receipts could record a pass based solely on the pipeline's last stage.
  if (
    !exitCodeReliable &&
    (!rec.pipelineVerified ||
      !rec.counts ||
      !Number.isSafeInteger(rec.counts.passed) ||
      rec.counts.passed <= 0 ||
      rec.counts.failed !== 0)
  ) {
    return false;
  }
  return trialCreditBlocker(rec) === undefined;
}

export function resolveVerifiedTrialForApply(
  records: ReadonlyMap<string, TrialVerificationRecord>,
  opts: {
    readonly dryRun: boolean;
    readonly expect?: string;
    readonly target?: string;
  },
): TrialVerificationRecord | undefined {
  if (
    opts.dryRun ||
    opts.expect === undefined ||
    (opts.target !== undefined && opts.target !== "parent")
  ) {
    return undefined;
  }
  const expected = opts.expect.trim();
  if (!expected || expected.startsWith(BASELINE_RECEIPT_PREFIX)) {
    return undefined;
  }
  const matched = collectRecordsForReceipt(records, expected);
  if (matched.length === 0) return undefined;
  // Fail closed: any non-passing trial command recorded against this exact
  // candidate tree blocks apply credit even if another command later passed.
  if (matched.some((rec) => rec.status !== "passed")) return undefined;
  let eligible: TrialVerificationRecord | undefined;
  for (const rec of matched) {
    if (isEligibleVerificationPass(rec)) eligible = rec;
  }
  return eligible;
}

/**
 * Explains why apply verification credit was withheld for a candidate receipt
 * when at least one trial measurement existed for it.
 */
export function resolveTrialApplyBlocker(
  records: ReadonlyMap<string, TrialVerificationRecord>,
  expect?: string,
): string | undefined {
  const expected = expect?.trim();
  if (!expected || expected.startsWith(BASELINE_RECEIPT_PREFIX)) {
    return undefined;
  }
  const matched = collectRecordsForReceipt(records, expected);
  if (matched.length === 0) return undefined;
  const nonPassing = matched.find((rec) => rec.status !== "passed");
  if (nonPassing) {
    return `trial \`${nonPassing.command}\` ended with status ${nonPassing.status}`;
  }
  for (let i = matched.length - 1; i >= 0; i--) {
    const blocker = trialCreditBlocker(matched[i]!);
    if (blocker) return blocker;
  }
  return undefined;
}

/**
 * Splits `git status --porcelain=v1` of a finished trial checkout into a capped
 * path list and the count of tracked (non-`??`) files the command modified.
 */
export function summarizeTrialSideEffects(porcelain: string) {
  const lines = porcelain.split("\n").filter((l) => l.length > 3);
  return {
    sideEffects: lines
      .map((l) => l.slice(3).trim())
      .filter(Boolean)
      .slice(0, 12),
    trackedSideEffectCount: lines.filter((l) => !l.startsWith("??")).length,
  };
}

/**
 * Why a passing trial cannot transfer verification credit to apply: missing
 * exit evidence, or the command rewrote tracked candidate files (it verified a
 * different tree than the patch being applied). Records predating the tracked
 * split fall back to the total side-effect count.
 */
export function trialCreditBlocker(rec: TrialVerificationRecord) {
  if (rec.exitCode !== 0) {
    return `trial exit=${rec.exitCode ?? "unknown"}`;
  }
  if (rec.sideEffectsUnverified) {
    return "trial side effects could not be inspected";
  }
  const tracked = rec.trackedSideEffectCount ?? rec.sideEffectCount;
  if (tracked > 0) {
    return `trial command modified ${tracked} tracked candidate file(s)`;
  }
  return undefined;
}
