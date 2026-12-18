import { UNDO_INVALIDATION } from "../runtime/undo-invalidation.ts";
import { isAbsolute, relative } from "node:path";
import { isForkSnapshotToolBoundary } from "../protocol/session-fork.ts";
import { classifyVerificationKind } from "../../extensions/model-info/verification-evidence.ts";
import { classifyVerificationCommand } from "../../extensions/model-info/verification-guard.ts";
import {
  BASELINE_RECEIPT_PREFIX,
  TRIAL_EVIDENCE_ENTRY_TYPE,
  restoreTrialRecordsFromBranch,
  resolveVerifiedTrialForApply,
  type TrialVerificationRecord,
} from "../../extensions/subagents/src/trial-evidence.ts";
import {
  REVIEW_BYTES,
  REVIEW_EVENTS,
  REVIEW_RUNS,
  WEB_VERIFICATION_ENTRY,
  readVerificationReceipt,
  reviewCommand,
  safeReviewText,
  validEntryId,
  validPath,
  validId,
  type WebReviewRun,
  type WebFileVerification,
  type WebReviewVerification,
  type ReviewStatus,
  type VerificationReceipt,
} from "../protocol/review-verification.ts";
import {
  readTurnMutations,
  WEB_TURN_CHANGES_ENTRY,
  type FileMutationFact,
} from "../protocol/turn-changes.ts";
import {
  jsonByteLength,
  WEB_MAX_GIT_REVIEW_FILES,
  type WebGitReviewFile,
} from "../protocol/types.ts";
import {
  analyzeReviewResult,
  reviewContextHash,
  verificationPath,
} from "../runtime/verification-receipts.ts";

interface Entry {
  id: string;
  timestamp?: string;
  type: string;
  message?: unknown;
  customType?: string;
  data?: unknown;
}
interface Mutation extends FileMutationFact {
  order: number;
  next?: number;
  id: string;
}
interface Attempt {
  run: WebReviewRun;
  write?: Mutation;

  end: number;
  valid: boolean;
}
interface Call {
  name: string;
  input: Record<string, unknown>;
  prompt: string;
  order: number;
  resultOrder?: number;
  result?: Record<string, unknown>;
}
function object(value: unknown) {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}
function limit(n: number | undefined, max: number) {
  return n === undefined ? max : Math.max(0, Math.min(max, Math.floor(n) || 0));
}

function replayShell(
  command: string,
  path: string | undefined,
  msg: Record<string, unknown>,
  content: unknown,
  r: VerificationReceipt,
  cwd: string | undefined,
  id: string,
  timestamp?: string,
) {
  const checked = analyzeReviewResult(
    command,
    {
      content,
      isError: msg.isError === true,
      details: msg.details,
      structuredContent: msg.structuredContent,
    },
    r.exitCode,
  );
  const nativeContext =
    !!cwd && r.contextHash === reviewContextHash(cwd, command);
  const valid =
    nativeContext &&
    !r.truncated &&
    !r.executionInconclusive &&
    r.termination === "exited" &&
    !checked.executionInconclusive &&
    checked.kind === r.kind &&
    checked.exitCode === r.exitCode &&
    checked.outcome === r.outcome &&
    checked.counts?.passed === r.counts?.passed &&
    checked.counts?.failed === r.counts?.failed &&
    checked.counts?.skipped === r.counts?.skipped;

  const completedAt =
    timestamp && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/u.test(timestamp)
      ? Date.parse(timestamp)
      : NaN;
  const run: WebReviewRun = {
    id,
    ...reviewCommand(command),
    kind: r.kind,
    outcome: r.outcome,
    ...(Number.isFinite(completedAt) ? { completedAt } : {}),
    ...(r.truncated || checked.truncated ? { truncated: true } : {}),
    exitCode: r.exitCode,
    termination: r.termination,
    scope: !nativeContext
      ? "unscoped"
      : path
        ? "file"
        : /^(?:bun test|node --test|vitest run|pytest|tsc --noEmit|ruff check|biome check)$/u.test(
              command,
            )
          ? "workspace"
          : "unscoped",
    ...(r.counts
      ? {
          counts: {
            passed: r.counts.passed,
            failed: r.counts.failed,
            skipped: r.counts.skipped,
          },
        }
      : {}),
    ...(!valid ? { incomplete: true } : {}),
    ...(r.failureFingerprint
      ? {
          failure: {
            kind: r.kind,
            fingerprint: safeReviewText(r.failureFingerprint),
          },
        }
      : {}),
  };
  return { run, valid };
}

// A CAS association is display-only. Selection and touched paths do not
// establish test coverage or provide parent-workspace content hashes.
function appliedTrials(
  trials: ReadonlyMap<string, TrialVerificationRecord>,
  calls: ReadonlyMap<string, Call>,
  trialOrder: ReadonlyMap<string, number>,
) {
  const applied = new Set<TrialVerificationRecord>();
  for (const { name, input, result, order } of calls.values()) {
    if (
      name !== "agent" ||
      input.op !== "apply" ||
      typeof input.expect !== "string" ||
      !/^trial:[a-f0-9]{32}$/u.test(input.expect) ||
      result?.isError !== false ||
      (input.target !== undefined && input.target !== "parent")
    )
      continue;
    const details = object(result.details);
    const trial = resolveVerifiedTrialForApply(trials, {
      expect: input.expect,
      dryRun: input.dry_run !== undefined && input.dry_run !== false,
      target: "parent",
    });
    if (
      !trial ||
      trial.outputTruncated ||
      trial.upstreamTruncated ||
      trial.executionInconclusive ||
      trial.sideEffectCount ||
      trial.trackedSideEffectCount ||
      trial.contrastHistory === "conflict" ||
      trial.sideEffectsUnverified ||
      (classifyVerificationKind(trial.command) === "test" &&
        !trial.counts?.passed) ||
      trial.exitCode !== 0 ||
      trial.termination !== "exited" ||
      trial.subagentId !== input.id ||
      details.op !== "apply" ||
      details.id !== input.id ||
      details.generation !== trial.generation ||
      details.target !== "parent" ||
      details.applied !== true ||
      details.dryRun !== false ||
      details.verifiedTrialCommand !== trial.command ||
      object(details.verifiedTrialEvidence).status !== "passed" ||
      object(details.verifiedTrialEvidence).command !== trial.command ||
      !Array.isArray(details.touchedPaths) ||
      !details.touchedPaths.length ||
      details.touchedPaths.length > WEB_MAX_GIT_REVIEW_FILES ||
      !details.touchedPaths.every(validPath) ||
      (trial.selectedPaths &&
        (trial.selectedPaths.length !== details.touchedPaths.length ||
          !details.touchedPaths.every((path) =>
            trial.selectedPaths?.includes(path),
          ))) ||
      (trialOrder.get(input.expect) ?? Infinity) >= order
    )
      continue;
    applied.add(trial);
  }
  return applied;
}

const TURN_STRIDE = 1_000_000;
function sequenceKey(
  prompts: ReadonlyMap<string, number>,
  id: string,
  seq: number,
) {
  if (seq >= TURN_STRIDE) return -1;
  return (prompts.get(id) ?? -1) * TURN_STRIDE + seq;
}

export function collectReviewEvidence(
  branch: readonly Entry[],
  limits: { undo?: ReadonlyMap<string, string | number>; sessionId: string; cwd?: string; events?: number; runs?: number },
) {
  const window = limit(limits.events, REVIEW_EVENTS);
  const tail = branch.slice(Math.max(0, branch.length - window));
  const maxRuns = limit(limits.runs, REVIEW_RUNS);
  const leafEntryId = tail.at(-1)?.id ?? "";
  // A copied ancestor, legacy edit or expired prefix cannot supply any
  // part of a new proof. Resume only at a complete prompt after the cut.
  let cut = branch.length > window ? 0 : -1;
  for (const [i, entry] of tail.entries()) {
    if (entry.type !== "custom") continue;
    const data = object(entry.data);
    if (
      (entry.customType === WEB_VERIFICATION_ENTRY &&
        data.sessionId !== limits.sessionId) ||
      (entry.customType === WEB_TURN_CHANGES_ENTRY &&
        (data.sessionId !== limits.sessionId ||
          (data.version === 1 && data.fileCount !== 0)))
    )
      cut = i + 1;
  }
  const historyPartial = cut >= 0;
  const first = historyPartial
    ? tail.findIndex(
        (entry, i) =>
          i >= cut &&
          entry.type === "message" &&
          object(entry.message).role === "user",
      )
    : 0;
  const entries = first < 0 ? [] : tail.slice(first);
  let partial = branch.length > 0 && !validEntryId(leafEntryId);
  const prompts = new Map<string, number>();
  const calls = new Map<string, Call>();
  const writes = new Map<string, Mutation>();
  const bySequence = new Map<number, Mutation>();
  const receipts = new Map<
    string,
    { id: string; data: VerificationReceipt; order: number }
  >();
  const sequences = new Set<number>();
  const intervals: { seq: number; earliest: number; latest: number }[] = [];
  const seen = new Set<string>();
  const written = new Set<string>();
  const versions = new Map<string, string>();
  const trialOrder = new Map<string, number>();
  const runs: WebReviewRun[] = [];
  const attempts = new Map<string, Map<string, Attempt>>();
  const localUndo = new Map<string,number>();
  const trialEntries: Entry[] = [];
  let prompt = "";
  let mutations = 0;
  // Prompt position orders turns. Custom entry append position never orders
  // operations within a turn, including net-zero edits.
  const position = (id: string, seq: number) => {
    const order = sequenceKey(prompts, id, seq);
    if (order < 0 || sequences.has(order)) partial = true;
    sequences.add(order);
    return order;
  };
  for (const [order, entry] of entries.entries()) {
    if (!validEntryId(entry.id) || seen.has(entry.id)) {
      partial = true;
      continue;
    }
    seen.add(entry.id);
    if (entry.type === "message") {
      const msg = object(entry.message);
      if (msg.role === "user") {
        prompt = entry.id;
        prompts.set(prompt, order);
      }
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        if (msg.content.length > 512) partial = true;
        for (const part of msg.content.slice(0, 512)) {
          if (
            part?.type !== "toolCall" ||
            !["bash", "agent", "edit", "write"].includes(part.name)
          )
            continue;
          if (!validId(part.id) || calls.has(part.id) || calls.size >= 512) {
            partial = true;
            continue;
          }
          calls.set(part.id, {
            name: part.name,
            input: object(part.arguments),
            prompt,
            order,
          });
        }
      }
      if (msg.role === "toolResult" && typeof msg.toolCallId === "string") {
        const call = calls.get(msg.toolCallId);
        if (!call) continue;
        if (
          call.result ||
          msg.toolName !== call.name ||
          call.prompt !== prompt
        ) {
          partial = true;
          continue;
        }
        call.result = msg;
        call.resultOrder = order;
      }
    }
    if (entry.type !== "custom") continue;
    if (entry.customType === UNDO_INVALIDATION) {
      const {paths,leaf} = object(entry.data);
      // Branch order is stronger than a wall clock (including clock rollback).
      if (!Array.isArray(paths) || !paths.length || paths.length > 64 ||
          !paths.every(validPath) || leaf !== entries[order-1]?.id) localUndo.set("",order);
      else for (const path of paths) localUndo.set(path,order);
    }
    if (entry.customType === TRIAL_EVIDENCE_ENTRY_TYPE) {
      const trial = object(entry.data);
      if (
        typeof trial.command !== "string" ||
        trial.command.length > 4096 ||
        !validId(trial.receipt) ||
        (Array.isArray(trial.selectedPaths) &&
          trial.selectedPaths.length > WEB_MAX_GIT_REVIEW_FILES)
      ) {
        partial = true;
        continue;
      }
      // A clean later sibling must not erase a contradictory or truncated
      // execution on this same CAS receipt.
      const blocked =
        trialOrder.get(trial.receipt) === Infinity ||
        trial.status !== "passed" ||
        trial.termination !== "exited" ||
        trial.exitCode !== 0 ||
        trial.outputTruncated ||
        trial.upstreamTruncated ||
        trial.executionInconclusive ||
        trial.sideEffectCount !== 0 ||
        trial.sideEffectsUnverified;
      trialOrder.set(trial.receipt, blocked ? Infinity : order);
      const failure = object(trial.failureIdentity);
      // The shared Trial reader caps summaries at 200 characters. Remove
      // sensitive arguments before that cap can split a quoted value.
      trialEntries.push(
        typeof failure.summary === "string"
          ? {
              ...entry,
              data: {
                ...trial,
                failureIdentity: {
                  ...failure,
                  summary: safeReviewText(failure.summary),
                },
              },
            }
          : entry,
      );
    }
    if (entry.customType === WEB_VERIFICATION_ENTRY) {
      const data = readVerificationReceipt(entry.data);
      if (
        !data ||
        data.sessionId !== limits.sessionId ||
        data.promptEntryId !== prompt ||
        receipts.has(data.toolCallId)
      ) {
        partial = true;
        continue;
      }
      receipts.set(data.toolCallId, { id: entry.id, data, order });
    }
    if (entry.customType === WEB_TURN_CHANGES_ENTRY) {
      const turn = readTurnMutations(entry.data, limits.sessionId);
      if (!turn || turn.prompt !== prompt) {
        if (
          object(entry.data).fileCount !== 0 ||
          object(entry.data).mutations !== undefined
        )
          partial = true;
        continue;
      }
      for (const fact of turn.facts) {
        if (++mutations > REVIEW_EVENTS) {
          partial = true;
          break;
        }
        const call = calls.get(fact.toolCallId);
        if (
          !call ||
          !["edit", "write"].includes(call.name) ||
          call.prompt !== prompt
        ) {
          partial = true;
          continue;
        }
        const raw = call.input.path;
        const requested =
          typeof raw === "string" && limits.cwd && isAbsolute(raw)
            ? relative(limits.cwd, raw)
            : raw;
        if (
          typeof requested !== "string" ||
          requested.replace(/^\.\//u, "") !== fact.path ||
          written.has(fact.toolCallId)
        ) {
          partial = true;
          continue;
        }
        written.add(fact.toolCallId);
        const previous = writes.get(fact.path);
        // Equal bytes retain their opaque edit identity across rewrites.
        const version = JSON.stringify([fact.path, fact.afterHash]);
        if (!versions.has(version))
          versions.set(version, entry.id + "-" + fact.seq);
        const mutation: Mutation = {
          ...fact,
          order: position(prompt, fact.seq),
          id: versions.get(version)!,
        };
        // A cancelled write can leave durable bytes without a native
        // result. Retain the mutation, but never use it as a verified edit.
        if (
          !call.resultOrder ||
          call.result?.isError !== false ||
          isForkSnapshotToolBoundary(call.result) ||
          call.result.forkSnapshotToolResult
        ) {
          mutation.uncertain = true;
        }
        intervals.push({
          seq: mutation.order,
          earliest: call.order,
          latest: call.resultOrder ?? order,
        });
        if (previous) {
          if (previous.order >= mutation.order) partial = true;
          previous.next = mutation.order;
        }
        bySequence.set(mutation.order, mutation);
        writes.set(fact.path, mutation);
      }
    }
  }
  for (const [id, call] of calls) {
    if (
      ["write", "edit"].includes(call.name) &&
      !written.has(id) &&
      call.result?.isError !== true
    )
      partial = true;
    const command = call.input.command;
    if (call.name !== "bash" || typeof command !== "string") continue;
    if (command.length > 4096) {
      partial = true;
      continue;
    }
    if (!classifyVerificationCommand(command).isVerification) continue;
    if (runs.length >= maxRuns) {
      partial = true;
      break;
    }
    const path = verificationPath(command);
    const record = receipts.get(id);
    const r = record?.data;
    const msg = call.result;
    if (
      !r ||
      !record ||
      call.prompt !== r.promptEntryId ||
      record.order <= call.order ||
      !call.resultOrder ||
      record.order >= call.resultOrder ||
      !msg ||
      typeof msg.isError !== "boolean" ||
      isForkSnapshotToolBoundary(msg) ||
      msg.forkSnapshotToolResult ||
      msg.truncation ||
      msg.truncated
    ) {
      if (path) partial = true;
      continue;
    }
    receipts.delete(id);
    const start = position(call.prompt, r.startedSeq);
    const end = position(call.prompt, r.completedSeq);
    intervals.push(
      { seq: start, earliest: call.order, latest: record.order },
      { seq: end, earliest: record.order, latest: record.order },
    );
    const content = msg.content;
    if (
      !Array.isArray(content) ||
      content.length !== 1 ||
      content[0]?.type !== "text" ||
      typeof content[0]?.text !== "string" ||
      content[0].text.length > 65536
    ) {
      partial = true;
      continue;
    }
    const { run, valid } = replayShell(
      command,
      path,
      msg,
      content,
      r,
      limits.cwd,
      record.id,
      entries[record.order]?.timestamp,
    );
    runs.push(run);
    if (!path) continue;
    const target = r.targets[0];
    // The target must be the last write before start, with no intervening
    // edit even if the file reverted to matching bytes by completion.
    const write =
      target &&
      bySequence.get(
        sequenceKey(prompts, target.mutationPrompt, target.mutationSeq),
      );
    const specific = limits.undo?.get(path);
    const global = limits.undo?.get("");
    const watermark = typeof specific === "number" && typeof global === "number" ? Math.max(specific, global) : specific ?? global;
    const barrier = watermark ? entries.findIndex((entry) => entry.id === watermark) : -1;
    const bound =
      call.order > Math.max(localUndo.get(path) ?? -1, localUndo.get("") ?? -1) &&
      (!watermark || (typeof watermark === "number"
        ? Date.parse(entries[call.order]?.timestamp ?? "") > watermark
        : barrier >= 0 && call.order > barrier)) &&
      !!write &&
      write.order < start &&
      (write.next === undefined || write.next > end) &&
      write.path === path &&
      !write.uncertain &&
      target.path === path &&
      !target.uncertain &&
      target.startHash === write.afterHash &&
      target.endHash === write.afterHash;
    const scopes = attempts.get(path) ?? new Map<string, Attempt>();
    const key = r.kind + " " + command.replace(" ./", " ");
    const previous = scopes.get(key);
    if (previous && previous.end >= start) partial = true;
    if (
      !previous ||
      previous.run.outcome !== "failed" ||
      !previous.valid ||
      previous.write !== write ||
      (bound && valid)
    )
      scopes.set(key, { run, end, write, valid: bound && valid });
    attempts.set(path, scopes);
  }
  // There must be a placement of every claimed sequence inside its
  // native lifecycle. Overlapping tools may complete in either order.
  let earliest = -1;
  for (const interval of intervals.sort((a, b) => a.seq - b.seq)) {
    earliest = Math.max(earliest, interval.earliest);
    if (earliest > interval.latest) partial = true;
  }
  if (receipts.size || trialEntries.length > maxRuns) partial = true;
  const trials = new Map<string, TrialVerificationRecord>();
  restoreTrialRecordsFromBranch(
    trialEntries.slice(Math.max(0, trialEntries.length - maxRuns)),
    trials,
  );
  if (runs.length + trials.size > maxRuns) partial = true;
  const applied =
    partial || historyPartial
      ? new Set<TrialVerificationRecord>()
      : appliedTrials(trials, calls, trialOrder);
  for (const trial of trials.values()) {
    if (trial.receipt.startsWith(BASELINE_RECEIPT_PREFIX)) continue;
    if (runs.length >= maxRuns) {
      partial = true;
      break;
    }
    const failure = trial.failureIdentity;
    runs.push({
      id: "trial-" + runs.length,
      ...reviewCommand(trial.command),
      kind: classifyVerificationKind(trial.command),
      outcome: trial.status,
      scope: applied.has(trial) && !partial ? "applied" : "candidate",
      exitCode: trial.exitCode,
      termination: trial.termination,
      counts: trial.counts,
      ...(trial.outputTruncated || trial.upstreamTruncated
        ? { truncated: true }
        : {}),
      ...(trial.outputTruncated ||
      trial.upstreamTruncated ||
      trial.executionInconclusive ||
      trial.termination !== "exited" ||
      trial.exitCode === undefined
        ? { incomplete: true }
        : {}),
      ...(failure
        ? {
            failure: {
              kind: failure.kind,
              fingerprint:
                failure.fingerprint && safeReviewText(failure.fingerprint),
              summary: failure.summary && safeReviewText(failure.summary),
            },
          }
        : {}),
    });
  }
  return {
    leafEntryId,
    writes,
    attempts,
    runs,
    partial: partial || historyPartial,
    incomplete: partial,
  };
}
export type ReviewIndex = ReturnType<typeof collectReviewEvidence>;
const priority: ReviewStatus[] = [
  "failed",
  "inconclusive",
  "fresh",
  "stale",
  "unverified",
];
export function projectReviewEvidence(
  index: ReviewIndex,
  reviewFiles: readonly Pick<
    WebGitReviewFile,
    "path" | "status" | "binary" | "previousPath"
  >[],
  identities: ReadonlyMap<string, string>,
) {
  const result: WebReviewVerification = {
    leafEntryId: validEntryId(index.leafEntryId) ? index.leafEntryId : "",
    files: [],
    runs: index.runs,
  };
  if (index.partial || reviewFiles.length > WEB_MAX_GIT_REVIEW_FILES)
    result.partial = true;
  for (const file of reviewFiles.slice(0, WEB_MAX_GIT_REVIEW_FILES)) {
    const { path } = file;
    const last = index.writes.get(path);
    const current =
      last &&
      !last.uncertain &&
      !file.binary &&
      !file.previousPath &&
      ["added", "modified", "untracked"].includes(file.status) &&
      identities.get(path) === last.afterHash;
    const item: WebFileVerification = {
      path,
      status: "unverified",
      reason: "missing",
      ...(current && !index.incomplete
        ? { lastEditEntryId: last.id, editedAt: last.at }
        : {}),
    };
    if (last && !current) result.partial = true;
    for (const attempt of index.attempts.get(path)?.values() ?? []) {
      const { run, write, end, valid } = attempt;
      let status: ReviewStatus = "inconclusive";
      if (
        !index.incomplete &&
        reviewFiles.length <= WEB_MAX_GIT_REVIEW_FILES &&
        current &&
        valid
      ) {
        if (last === write)
          status = run.outcome === "passed" ? "fresh" : "failed";
        else if (
          last.order > end &&
          run.outcome === "passed" &&
          write?.afterHash !== last.afterHash
        )
          status = "stale";
        else if (last.order > end) continue;
      }
      if (!valid && !run.incomplete) result.partial = true;
      if (priority.indexOf(status) <= priority.indexOf(item.status)) {
        item.status = status;
        item.runId = run.id;
        item.reason =
          status === "stale"
            ? "edited"
            : status !== "inconclusive"
              ? undefined
              : index.incomplete
                ? "incomplete"
                : !current
                  ? "identity"
                  : run.incomplete
                    ? "execution"
                    : "scope";
      }
    }
    result.files.push(item);
  }
  if (jsonByteLength({ verification: result }) + 1 > REVIEW_BYTES)
    return {
      leafEntryId: result.leafEntryId,
      partial: true,
      files: [],
      runs: [],
    } satisfies WebReviewVerification;
  return result;
}
