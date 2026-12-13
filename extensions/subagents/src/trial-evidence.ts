import type { VerificationOutcome } from "../../model-info/verification-evidence.ts";
import { isVerificationCommand } from "../../model-info/verification-guard.ts";

export const TRIAL_EVIDENCE_ENTRY_TYPE = "openpi-trial-evidence";
export const MAX_TRIAL_RECORDS = 128;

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
  readonly recordedAt: number;
}

export interface SessionBranchEntryLike {
  readonly type?: string;
  readonly customType?: string;
  readonly data?: unknown;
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
    target.delete(d.receipt);
    target.set(d.receipt, {
      receipt: d.receipt,
      subagentId: d.subagentId,
      generation: d.generation,
      command: d.command,
      status: d.status as VerificationOutcome,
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
      recordedAt:
        typeof d.recordedAt === "number" && Number.isFinite(d.recordedAt)
          ? d.recordedAt
          : 0,
    });
  }
  while (target.size > MAX_TRIAL_RECORDS) {
    const oldest = target.keys().next().value;
    if (!oldest) break;
    target.delete(oldest);
  }
}

export function formatTrialComparison(
  records: Iterable<TrialVerificationRecord>,
  command: string,
): string {
  const byCandidate = new Map<string, TrialVerificationRecord>();
  for (const rec of records) {
    if (rec.command !== command) continue;
    byCandidate.set(`${rec.subagentId}#${rec.generation}`, rec);
  }
  if (byCandidate.size < 2) return "";
  const rows = [...byCandidate.values()].slice(-4).map((rec) => {
    const countStr = rec.counts
      ? ` (${rec.counts.passed} passed, ${rec.counts.failed} failed${rec.counts.skipped > 0 ? `, ${rec.counts.skipped} skipped` : ""})`
      : "";
    const failPreview =
      rec.failingCases.length > 0
        ? ` [${rec.failingCases.slice(0, 2).join(", ")}]`
        : "";
    const sideStr =
      rec.sideEffectCount > 0 ? ` · ${rec.sideEffectCount} side-effect` : "";
    return `- ${rec.subagentId} (gen ${rec.generation}): ${rec.status}${countStr}${failPreview} · ${rec.durationMs}ms · ${rec.touchedFileCount} file(s)${sideStr}`;
  });
  return `\n[trial compare · \`${command}\`]\n${rows.join("\n")}`;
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
  const rec = records.get(opts.expect.trim());
  if (!rec) return undefined;
  if (rec.status !== "passed") return undefined;
  if (!isVerificationCommand(rec.command)) return undefined;
  return rec;
}
