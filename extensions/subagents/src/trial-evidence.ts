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
const TREE_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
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
  readonly artifactDigest?: string;
  readonly mergedTreeSha?: string;
  readonly selectedHunks?: readonly number[];
  readonly selectedPaths?: readonly string[];
  /** True only when hunk IDs describe all selected changes. */
  readonly selectionComplete?: boolean;
  /** All sections and hunks of the artifact were included. */
  readonly fullSelection?: boolean;
  /** Comparison-only history. The latest outcome remains authoritative for CAS. */
  readonly contrastHistory?: "passed" | "failed" | "conflict";
  readonly executionInconclusive?: true;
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

type Selection = Required<
  Pick<
    TrialVerificationRecord,
    | "baseTreeSha"
    | "mergedTreeSha"
    | "artifactDigest"
    | "selectedHunks"
    | "selectedPaths"
    | "selectionComplete"
  >
>;

function validSelection(
  d: Partial<TrialVerificationRecord>,
): d is Partial<TrialVerificationRecord> & Selection {
  const hunks = d.selectedHunks;
  const paths = d.selectedPaths;
  return (
    typeof d.receipt === "string" &&
    /^trial:[0-9a-f]{32}$/u.test(d.receipt) &&
    typeof d.baseTreeSha === "string" &&
    TREE_SHA_RE.test(d.baseTreeSha) &&
    typeof d.mergedTreeSha === "string" &&
    TREE_SHA_RE.test(d.mergedTreeSha) &&
    d.baseTreeSha.length === d.mergedTreeSha.length &&
    typeof d.artifactDigest === "string" &&
    /^[0-9a-f]{64}$/u.test(d.artifactDigest) &&
    typeof d.generation === "number" &&
    Number.isSafeInteger(d.generation) &&
    d.generation > 0 &&
    (d.subdir === undefined ||
      (typeof d.subdir === "string" &&
        !!d.subdir &&
        !d.subdir.includes("\0"))) &&
    typeof d.selectionComplete === "boolean" &&
    (d.fullSelection === undefined || typeof d.fullSelection === "boolean") &&
    Array.isArray(hunks) &&
    (!d.selectionComplete || hunks.length > 0) &&
    hunks.every(
      (h, i) => Number.isSafeInteger(h) && h > (i ? hunks[i - 1] : 0),
    ) &&
    Array.isArray(paths) &&
    paths.length > 0 &&
    paths.length === d.touchedFileCount &&
    (!d.selectionComplete || paths.length <= hunks.length) &&
    new Set(paths).size === paths.length &&
    paths.every(
      (p) =>
        typeof p === "string" &&
        !!p &&
        !p.includes("\0") &&
        !p.split("/").some((part) => !part || part === "." || part === ".."),
    )
  );
}

/** Preserve one clean outcome (or a sticky conflict) per retained measurement. */
export function retainTrialMeasurement(
  target: Map<string, TrialVerificationRecord>,
  record: TrialVerificationRecord,
) {
  const key = trialMeasurementKey(
    record.receipt,
    record.command,
    record.subdir,
  );
  const prior = target.get(key);
  const previous =
    prior?.contrastHistory ??
    (prior && cleanObservation(prior) ? prior.status : undefined);
  const history = record.contrastHistory;
  const current = cleanObservation({ ...record, contrastHistory: undefined })
    ? record.status
    : undefined;
  const observations = new Set([previous, history, current]);
  observations.delete(undefined);
  const retained: TrialVerificationRecord =
    observations.has("conflict") || observations.size > 1
      ? { ...record, contrastHistory: "conflict" }
      : !current && (previous === "passed" || previous === "failed")
        ? { ...record, contrastHistory: previous }
        : record;
  target.delete(key);
  target.set(key, retained);
  return retained;
}

function inconsistentFullSelection(group: readonly SelectedTrial[]) {
  const full = group.find((rec) => rec.fullSelection);
  if (!full) return false;
  // Global hunk IDs start at one and cover the full artifact consecutively.
  const paths = new Set(full.selectedPaths);
  return (
    full.selectedHunks.some((h, i) => h !== i + 1) ||
    group.some(
      (rec) =>
        (rec.selectedHunks.at(-1) ?? 0) > full.selectedHunks.length ||
        rec.selectedPaths.some((p) => !paths.has(p)) ||
        (rec.fullSelection &&
          (rec.receipt !== full.receipt ||
            rec.selectedHunks.length !== full.selectedHunks.length ||
            rec.selectedPaths.length !== paths.size ||
            rec.mergedTreeSha !== full.mergedTreeSha)),
    )
  );
}

function quarantineInconsistentSelections(
  target: Map<string, TrialVerificationRecord>,
) {
  const groups = new Map<string, SelectedTrial[]>();
  for (const rec of target.values()) {
    if (!validSelection(rec)) continue;
    const key = JSON.stringify([
      rec.baseTreeSha,
      rec.subdir,
      rec.command,
      rec.subagentId,
      rec.generation,
      rec.artifactDigest,
    ]);
    const group = groups.get(key) ?? [];
    group.push(rec);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    if (!inconsistentFullSelection(group)) continue;
    for (const rec of group) {
      target.set(trialMeasurementKey(rec.receipt, rec.command, rec.subdir), {
        ...rec,
        selectionComplete: false,
        fullSelection: false,
      });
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
    retainTrialMeasurement(target, {
      ...(d.contrastHistory === "conflict" ||
      d.contrastHistory === "passed" ||
      d.contrastHistory === "failed"
        ? { contrastHistory: d.contrastHistory }
        : {}),
      ...(d.executionInconclusive !== undefined ||
      (d.contrastHistory !== undefined &&
        !["passed", "failed", "conflict"].includes(d.contrastHistory)) ||
      (d.subdir !== undefined && d.subdir !== subdir) ||
      (d.counts !== undefined && !counts) ||
      !Number.isSafeInteger(d.sideEffectCount) ||
      (d.trackedSideEffectCount !== undefined &&
        !Number.isSafeInteger(d.trackedSideEffectCount)) ||
      (d.sideEffectsUnverified !== undefined &&
        d.sideEffectsUnverified !== true)
        ? { executionInconclusive: true }
        : {}),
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
      // Keep legacy receipt evidence even when the selection cannot be trusted.
      ...(validSelection(d)
        ? {
            artifactDigest: d.artifactDigest,
            mergedTreeSha: d.mergedTreeSha,
            selectedHunks: [...d.selectedHunks],
            selectedPaths: [...d.selectedPaths],
            selectionComplete: d.selectionComplete,
            fullSelection: d.fullSelection,
          }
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
  quarantineInconsistentSelections(target);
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

function sameMeasurement(
  a: TrialVerificationRecord,
  b: TrialVerificationRecord,
) {
  return (
    a.command === b.command &&
    a.baseTreeSha === b.baseTreeSha &&
    (a.subdir ?? "") === (b.subdir ?? "")
  );
}

function sameArtifact(a: TrialVerificationRecord, b: TrialVerificationRecord) {
  return (
    a.subagentId === b.subagentId &&
    a.generation === b.generation &&
    !!a.artifactDigest &&
    a.artifactDigest === b.artifactDigest
  );
}

function cleanObservation(rec: TrialVerificationRecord) {
  if (
    rec.executionInconclusive ||
    (rec.contrastHistory !== undefined && rec.contrastHistory !== rec.status)
  )
    return false;
  const { isVerification, exitCodeReliable } = classifyVerificationCommand(
    rec.command,
  );
  if (
    !isVerification ||
    !exitCodeReliable ||
    hasNonExecutingVerificationFlag(
      rec.command,
      classifyVerificationKind(rec.command),
    )
  )
    return false;
  if (rec.counts) {
    const { passed, failed, skipped } = rec.counts;
    if (
      ![passed, failed, skipped].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ) ||
      (rec.status === "passed" ? passed === 0 || failed !== 0 : failed === 0)
    )
      return false;
  }
  if (
    rec.status === "failed" &&
    /\b(?:pytest|py\.test)\b/u.test(rec.command) &&
    rec.exitCode !== 1
  )
    return false;
  return (
    rec.sideEffectCount === 0 &&
    !rec.sideEffectsUnverified &&
    (rec.trackedSideEffectCount ?? 0) === 0 &&
    ((rec.status === "passed" && rec.exitCode === 0) ||
      (rec.status === "failed" &&
        // Exclude timeout, shell execution errors and signal-derived exits.
        typeof rec.exitCode === "number" &&
        Number.isSafeInteger(rec.exitCode) &&
        rec.exitCode > 0 &&
        rec.exitCode < 124))
  );
}

type SelectedTrial = TrialVerificationRecord & Selection;
interface TrialContrast {
  from: SelectedTrial;
  to: SelectedTrial;
  removed: number;
}

/** Compare only measured one-hunk neighbors. Never extrapolate a joint result. */
export function deriveTrialContrasts(
  records: Iterable<TrialVerificationRecord>,
  current: TrialVerificationRecord,
) {
  const contrasts: TrialContrast[] = [];
  if (
    current.receipt.startsWith(BASELINE_RECEIPT_PREFIX) ||
    !current.selectionComplete ||
    !validSelection(current) ||
    !cleanObservation(current)
  )
    return contrasts;

  const selections = new Map<string, SelectedTrial>();
  const conflicts = new Set<string>();
  const group = [current, ...records].filter(
    (rec): rec is SelectedTrial =>
      sameMeasurement(rec, current) &&
      sameArtifact(rec, current) &&
      validSelection(rec),
  );
  if (inconsistentFullSelection(group)) return contrasts;
  for (const rec of group) {
    if (!rec.selectionComplete || !cleanObservation(rec)) continue;
    const key = rec.selectedHunks.join(",");
    const prior = selections.get(key);
    if (
      prior &&
      (prior.status !== rec.status || prior.mergedTreeSha !== rec.mergedTreeSha)
    )
      conflicts.add(key);
    else selections.set(key, rec);
  }
  if (conflicts.has(current.selectedHunks.join(","))) return contrasts;
  for (const key of conflicts) selections.delete(key);
  for (const from of selections.values()) {
    const larger = new Set(from.selectedHunks);
    const paths = new Set(from.selectedPaths);
    for (const to of selections.values()) {
      const smaller = to.selectedHunks;
      if (
        to.fullSelection ||
        larger.size !== smaller.length + 1 ||
        paths.size - to.selectedPaths.length > 1 ||
        to.selectedPaths.some((p) => !paths.has(p)) ||
        !smaller.every((h) => larger.has(h)) ||
        from.mergedTreeSha === to.mergedTreeSha
      )
        continue;
      const kept = new Set(smaller);
      contrasts.push({
        from,
        to,
        removed: from.selectedHunks.find((h) => !kept.has(h))!,
      });
    }
  }
  return contrasts;
}

const MAX_COMPARISON_ROWS = 6;
function hunkList(ids: readonly number[]) {
  return (
    ids.slice(0, 12).join(",") +
    (ids.length > 12 ? `,… +${ids.length - 12}` : "")
  );
}

export function formatTrialComparison(
  records: Iterable<TrialVerificationRecord>,
  command: string,
  baseTreeSha?: string,
  subdir?: string,
  trialRecord?: TrialVerificationRecord,
): string {
  // Whole-receipt eviction can remove even the just-recorded measurement.
  const matching = [...records].filter(
    (rec) =>
      rec.command === command &&
      (baseTreeSha === undefined || rec.baseTreeSha === baseTreeSha) &&
      (subdir === undefined || (rec.subdir ?? "") === subdir),
  );
  matching.reverse();
  const current =
    trialRecord ??
    matching.find((rec) => !rec.receipt.startsWith(BASELINE_RECEIPT_PREFIX));
  if (!current) return "";
  const baselineKey =
    current.baseTreeSha &&
    computeBaselineReceipt(current.baseTreeSha, current.subdir, command);
  const group = matching.filter((rec) => sameMeasurement(rec, current));
  const baseline = group.find((rec) => rec.receipt === baselineKey);
  const pair = baseline ? formatBaselinePair(baseline, current) : "";
  const candidates = [
    current,
    ...group.filter(
      (rec) =>
        rec.receipt !== current.receipt &&
        !rec.receipt.startsWith(BASELINE_RECEIPT_PREFIX),
    ),
  ];
  if (candidates.length < 2) return pair;

  const relatedSelections = candidates.filter(
    (rec): rec is SelectedTrial =>
      sameArtifact(rec, current) && validSelection(rec),
  );
  const inconsistent = inconsistentFullSelection(relatedSelections);
  const contrasts = deriveTrialContrasts(candidates, current);
  const flipped = new Set<TrialVerificationRecord>(
    contrasts
      .filter((c) => c.from.status !== c.to.status)
      .flatMap((c) => [c.from, c.to]),
  );
  const currentSet = new Set(current.selectedHunks);
  const ranked = candidates
    .map((rec) => {
      const related = sameArtifact(rec, current);
      const shared =
        rec.selectedHunks?.filter((h) => currentSet.has(h)).length ?? 0;
      const distance =
        related &&
        rec.selectionComplete &&
        rec.selectedHunks &&
        current.selectionComplete
          ? currentSet.size + rec.selectedHunks.length - 2 * shared
          : Infinity;
      const priority =
        rec === current
          ? 0
          : related && rec.fullSelection && !inconsistent
            ? 1
            : flipped.has(rec)
              ? 2
              : rec.status === "failed"
                ? 3
                : related
                  ? 4
                  : 5;
      return { rec, priority, distance };
    })
    .sort((a, b) => a.priority - b.priority || a.distance - b.distance)
    .map((item) => item.rec);
  const selected = ranked.slice(
    0,
    baseline ? MAX_COMPARISON_ROWS - 1 : MAX_COMPARISON_ROWS,
  );
  const omitted = ranked.slice(selected.length);
  const countByGen = new Map<string, number>();
  for (const rec of selected) {
    const genKey = `${rec.subagentId}#${rec.generation}`;
    countByGen.set(genKey, (countByGen.get(genKey) ?? 0) + 1);
  }
  const tag = (rec: TrialVerificationRecord) => {
    const id = rec.receipt.replace(/^trial:/u, "");
    let length = 6;
    while (
      length < id.length &&
      selected.some(
        (other) =>
          other.receipt !== rec.receipt &&
          other.receipt.replace(/^trial:/u, "").startsWith(id.slice(0, length)),
      )
    )
      length++;
    return `[${id.slice(0, length)}]`;
  };
  const rows = selected.map((rec) => {
    const genKey = `${rec.subagentId}#${rec.generation}`;
    const receiptTag =
      (countByGen.get(genKey) ?? 0) > 1 || rec.selectionComplete
        ? ` ${tag(rec)}`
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
    const selection =
      rec.selectionComplete &&
      rec.selectedHunks &&
      !(inconsistent && sameArtifact(rec, current))
        ? ` · ${rec.fullSelection ? "full " : ""}hunks [${hunkList(rec.selectedHunks)}]`
        : "";
    return `- ${rec.subagentId} (gen ${rec.generation})${receiptTag}: ${rec.status}${countStr}${failPreview} · ${rec.durationMs}ms · ${rec.touchedFileCount} file(s)${sideStr}${selection}`;
  });
  const notes: string[] = [];
  const outcome = (rec: TrialVerificationRecord) =>
    rec.status === "passed" ? "PASS" : "FAIL";
  for (const from of selected) {
    const edges = contrasts.filter(
      (c) => c.from === from && selected.includes(c.to),
    );
    if (!edges.length || !from.selectedHunks) continue;
    const label = `${from.subagentId} (gen ${from.generation}) ${tag(from)} ${from.fullSelection ? "full" : `[${hunkList(from.selectedHunks)}]`}`;
    const passing: number[] = [];
    for (const { to, removed } of edges) {
      notes.push(
        `- ${label} minus #${removed}: ${outcome(from)} -> ${outcome(to)}`,
      );
      if (from.status === "passed" && to.status === "passed")
        passing.push(removed);
    }
    if (passing.length >= 2) {
      const joint = from.selectedHunks
        .filter((h) => !passing.includes(h))
        .join(",");
      const attempts = joint
        ? relatedSelections.filter(
            (rec) => rec.selectedHunks.join(",") === joint,
          )
        : baseline
          ? [baseline]
          : [];
      const measured =
        attempts.length > 0 &&
        attempts.every(
          (rec) =>
            cleanObservation(rec) &&
            (rec === baseline || rec.selectionComplete === true) &&
            rec.status === attempts[0]!.status &&
            rec.mergedTreeSha === attempts[0]!.mergedTreeSha,
        );
      const result = measured
        ? `measured ${outcome(attempts[0]!)}`
        : attempts.length
          ? "attempted but inconclusive"
          : "unmeasured in retained trials";
      notes.push(
        `- ${label}: joint removal of #${passing.sort((a, b) => a - b).join(", #")} ${result}`,
      );
    }
  }
  if (omitted.length)
    rows.push(
      `Omitted: ${omitted.length} (${omitted.filter((rec) => rec.status === "failed").length} failed)`,
    );
  return `${pair}\n[trial compare · \`${command}\`]\n${rows.join("\n")}${notes.length ? "\nObserved contrasts\n" + notes.join("\n") : ""}`;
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
