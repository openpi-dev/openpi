import type {
  VerificationCounts,
  VerificationKind,
  VerificationOutcome,
} from "../../extensions/model-info/verification-evidence.ts";
import { sanitizeTerminalText } from "../../extensions/shared/terminal-text.ts";
import { projectAssistantError } from "./types.ts";

export const WEB_VERIFICATION_ENTRY = "openpi-web-verification";
export const REVIEW_EVENTS = 512;
export const REVIEW_RUNS = 64;
export const REVIEW_BYTES = 64 * 1024;
export const reviewStatuses = [
  "fresh",
  "stale",
  "failed",
  "inconclusive",
  "unverified",
] as const;
export type ReviewStatus = (typeof reviewStatuses)[number];
export type ReviewReason =
  | "identity"
  | "incomplete"
  | "execution"
  | "scope"
  | "edited"
  | "missing";
export interface WebReviewVerification {
  leafEntryId: string;
  partial?: true;
  runs: WebReviewRun[];
  files: WebFileVerification[];
}
export interface WebFileVerification {
  path: string;
  status: ReviewStatus;
  runId?: string;
  lastEditEntryId?: string;
  editedAt?: number;
  reason?: ReviewReason;
}
export interface WebReviewRun {
  id: string;
  command: string;
  commandModified?: true;
  kind: VerificationKind;
  outcome: VerificationOutcome;
  exitCode?: number;
  termination?: string;
  counts?: VerificationCounts;
  incomplete?: true;
  truncated?: true;
  completedAt?: number;
  scope: "file" | "unscoped" | "workspace" | "candidate" | "applied";
  failure?: { kind?: string; fingerprint?: string; summary?: string };
}

export interface VerificationReceipt {
  version: 1;
  sessionId: string;
  promptEntryId: string;
  toolCallId: string;
  contextHash?: string;
  startedSeq: number;
  completedSeq: number;
  kind: VerificationKind;
  outcome: VerificationOutcome;
  exitCode?: number;
  termination: "exited" | "timeout" | "cancelled" | "unknown";
  truncated: boolean;
  executionInconclusive?: true;
  failureFingerprint?: string;
  counts?: VerificationCounts;
  targets: {
    path: string;
    mutationSeq: number;
    mutationPrompt: string;
    startHash?: string;
    endHash?: string;
    uncertain?: true;
  }[];
}

export function safeReviewText(value: string, limit = 200) {
  return projectAssistantError(
    sanitizeTerminalText(value.slice(0, 4096))
      .replace(/[\u202a-\u202e\u2066-\u2069]/gu, "")
      // Shell words can span quotes, escapes and newlines. Once a sensitive
      // assignment starts, no suffix is safe to display.
      .replace(
        /(?:\b(?:Bearer|Basic)\s+|--[\w-]*(?:token|secret|password|key|auth)[\w-]*[=\s]|\b[A-Za-z_]\w*=)[\s\S]*/iu,
        "[redacted]",
      )
      .replace(/(?:[A-Za-z]:\\|(?<![\w.])\/|~\/)[^\s]*/gu, "[path]"),
  ).value.slice(0, limit);
}
export function reviewCommand(raw: string) {
  const command = safeReviewText(raw, 512);
  return {
    command,
    ...(command !== raw ? { commandModified: true as const } : {}),
  };
}
export function validPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length <= 2000 &&
    !/[\\\x00-\x1f:]/u.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}
export function validHash(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}
export function validEntryId(value: unknown): value is string {
  return validId(value) && /^[a-zA-Z0-9_.:-]+$/u.test(value);
}
export function validId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 500 &&
    !/[\x00-\x1f]/u.test(value)
  );
}
export function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
export function readVerificationReceipt(value: unknown) {
  const r = value as VerificationReceipt;
  if (
    !r ||
    r.version !== 1 ||
    ![r.sessionId, r.promptEntryId, r.toolCallId].every(validId) ||
    (r.contextHash !== undefined && !validHash(r.contextHash)) ||
    !positive(r.startedSeq) ||
    !positive(r.completedSeq) ||
    r.completedSeq <= r.startedSeq ||
    !["test", "typecheck", "lint", "check"].includes(r.kind) ||
    ![
      "passed",
      "failed",
      "cancelled",
      "unknown",
      "zero-tests",
      "all-skipped",
      "collection-only",
    ].includes(r.outcome) ||
    !["exited", "timeout", "cancelled", "unknown"].includes(r.termination) ||
    typeof r.truncated !== "boolean" ||
    (r.exitCode !== undefined && !Number.isSafeInteger(r.exitCode)) ||
    (r.executionInconclusive !== undefined &&
      r.executionInconclusive !== true) ||
    (r.failureFingerprint !== undefined && !validId(r.failureFingerprint)) ||
    (r.counts !== undefined &&
      (!r.counts ||
        ![r.counts.passed, r.counts.failed, r.counts.skipped].every(
          (n) => Number.isSafeInteger(n) && n >= 0,
        ))) ||
    !Array.isArray(r.targets) ||
    r.targets.length > 1 ||
    !r.targets.every(
      (t) =>
        t &&
        validPath(t.path) &&
        positive(t.mutationSeq) &&
        validId(t.mutationPrompt) &&
        (t.startHash === undefined || validHash(t.startHash)) &&
        (t.endHash === undefined || validHash(t.endHash)) &&
        (t.uncertain === undefined || t.uncertain === true),
    )
  )
    return;
  return r;
}
