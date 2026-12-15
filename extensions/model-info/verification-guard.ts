import {
  analyzeVerificationExecution,
  classifyVerificationKind,
  type VerificationEvidence,
} from "./verification-evidence.ts";
import { sanitizeDisplayName } from "./workspace-map.ts";

export const STALE_VERIFICATION_CUSTOM_TYPE = "openpi-stale-verification";
const MAX_REMINDERS_PER_PROMPT = 2;

const DOC_ONLY_PATH_RE =
  /(?:^|[\\/])(?:LICENSE|CHANGELOG|NOTICE)(?:\.[a-z0-9]+)?$|\.(?:md|mdx|txt|rst)$/iu;

const SCRATCH_REPRO_PATH_RE =
  /^(?:\/tmp\/|\/private\/tmp\/|\/var\/tmp\/)|(?:^|[\\/])(?:repro(?:duce)?(?:[_-][^\\/]+)?|tmp[_-][^\\/]+|scratch[_-][^\\/]+)\.[a-z0-9]+$/iu;

const ENV_ASSIGNMENT_PREFIX_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/u;

const ANCHORED_VERIFICATION_SEGMENT_RE =
  /^(?:(?:bun|npm|pnpm|yarn)\s+(?:(?:test|check|typecheck|lint|verify)(?=\s|$)|run\s+(?:test|check|typecheck|lint|verify)(?::\S+)?(?=\s|$))|(?:npx|bunx|pnpm\s+exec|yarn(?:\s+exec)?)\s+(?:vitest|jest|tsc|biome|eslint|playwright|mocha|karma)(?=\s|$)|python(?:3)?\s+(?:-m\s+(?:pytest|mypy|unittest)|(?:\.\/)?tests\/runtests\.py)(?=\s|$)|(?:\.\/)?tests\/runtests\.py(?=\s|$)|(?:uv|poetry)\s+run\s+(?:pytest|mypy|ruff)(?=\s|$)|(?:vitest|jest|pytest|py\.test|eslint|mypy|pyright)(?=\s|$)|cargo\s+(?:test|check|clippy)(?=\s|$)|go\s+(?:test|vet)(?=\s|$)|node\s+(?:[^\n]*\s)?--test(?=\s|$)|tsc(?:\s+[^\n]*)?\s+(?:--noEmit|-p|--build)(?=\s|$)|biome\s+(?:check|lint|ci)(?=\s|$)|ruff\s+check(?=\s|$)|make(?:\s+(?:-(?:C|f)\s+\S+|-j\d*|-s|--silent|-k|--keep-going|-B|--always-make|[A-Za-z_][A-Za-z0-9_]*=\S+))*\s+(?:test|check)(?=\s|$))/u;

const TMP_LOG_REDIRECT_RE =
  /(?:\d?>{1,2}\s*|\btee\s+(?:-a\s+)?)(?:\/(?:private\/)?tmp|\/var\/tmp)\/\S+/gu;
const TMP_EXECUTED_DRIVER_RE =
  /(?:^|(?:&&|\|\||[;\n|])\s*)(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:(?:python(?:3)?|node|bun|sh|bash|zsh|perl|ruby|env)\s+(?:-\S+\s+)*)?(?:\/(?:private\/)?tmp|\/var\/tmp)\/\S+)/u;
const TMP_INTERPRETER_ARG_RE =
  /(?:^|(?:&&|\|\||[;\n|])\s*)(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:python(?:3)?|node|bun|sh|bash|zsh|perl|ruby)\s+(?:-\S+\s+)*(?:\/(?:private\/)?tmp|\/var\/tmp)\/\S+/u;
const FILTERED_VERIFICATION_RE =
  /(?:\s(?:-k|-t|--test-name-pattern|--grep|--exact)(?:\s+|=)\S|\S::[A-Za-z0-9_]+|\bgo\s+test\b[^\n;|&]*\s-run(?:\s+|=)\S)/u;

export function isScratchOnlyShellCommand(
  command: string | undefined,
): boolean {
  if (!command) return false;
  const withoutLogRedirects = command.replace(TMP_LOG_REDIRECT_RE, " ");
  return (
    TMP_EXECUTED_DRIVER_RE.test(withoutLogRedirects) ||
    TMP_INTERPRETER_ARG_RE.test(withoutLogRedirects)
  );
}

export function isFilteredVerificationCommand(
  command: string | undefined,
): boolean {
  if (!command) return false;
  return FILTERED_VERIFICATION_RE.test(command);
}

/**
 * Splits a shell command into top-level `;` / `\n` clauses and returns the
 * `&&`-connected segments of the FINAL exit-determining clause, or `null` if
 * unquoted `|` / `||` or background `&` is present (which can swallow or detach
 * non-zero exit codes). Strips unquoted POSIX `#` comments.
 *
 * Why only the final `;` / `\n` clause: in POSIX sh/bash without `set -e`,
 * `bun test; true` or `pytest; echo done` exits 0 even when the earlier test
 * command failed, whereas `cd pkg && bun test && echo ok` short-circuits on any
 * non-zero exit code.
 */
function splitExitDeterminingAndSegments(command: string): string[] | null {
  const sequentialClauses: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += ch + command[++i]!;
        continue;
      }
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    // Unquoted POSIX `#` at token boundary begins a comment to end of line.
    if (ch === "#" && (i === 0 || /\s|;|&/u.test(command[i - 1]!))) {
      const nl = command.indexOf("\n", i);
      if (nl < 0) break;
      i = nl - 1;
      continue;
    }
    if (ch === "|") {
      // Unquoted `|` or `||` can swallow failing verification exit codes.
      return null;
    }
    if (ch === ";" || ch === "\n") {
      if (current.trim()) sequentialClauses.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (quote !== null) return null;
  if (current.trim()) sequentialClauses.push(current.trim());
  const finalClause = sequentialClauses.at(-1);
  if (!finalClause) return null;

  const andSegments: string[] = [];
  let seg = "";
  quote = null;
  for (let i = 0; i < finalClause.length; i++) {
    const ch = finalClause[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < finalClause.length) {
        seg += ch + finalClause[++i]!;
        continue;
      }
      if (ch === quote) quote = null;
      seg += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      seg += ch;
      continue;
    }
    if (ch === "&" && finalClause[i + 1] === "&") {
      if (seg.trim()) andSegments.push(seg.trim());
      seg = "";
      i += 1;
      continue;
    }
    if (ch === "&") {
      // Allow fd redirection like `2>&1` or `>&2`, reject backgrounding `cmd & echo ok`.
      const prev = i > 0 ? finalClause[i - 1] : "";
      if (prev !== ">" && prev !== "<") {
        return null;
      }
    }
    seg += ch;
  }
  if (seg.trim()) andSegments.push(seg.trim());
  return andSegments;
}

const LOG_CAPTURE_WRAPPER_RE =
  /^([^\n;|&]+?)\s*(?:>\s*\S+(?:\s+2>&1)?|2>&1\s*>\s*\S+)\s*;\s*(status|rc|code)=\$\?\s*;\s*(?:(?:tail|head|cat)\b[^;&|\n$=]*;\s*)?exit\s+["']?\$\2["']?\s*$/u;

const READ_ONLY_PIPE_STAGE_RE =
  /^(?:tail|head|grep|egrep|fgrep|rg|tee|cat)(?=\s|$)/u;

function splitFinalClauseReadOnlyPipe(command: string): string | null {
  const sequentialClauses: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += ch + command[++i]!;
        continue;
      }
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s|;|&/u.test(command[i - 1]!))) {
      const nl = command.indexOf("\n", i);
      if (nl < 0) break;
      i = nl - 1;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      if (current.trim()) sequentialClauses.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (quote !== null) return null;
  if (current.trim()) sequentialClauses.push(current.trim());
  const finalClause = sequentialClauses.at(-1);
  if (!finalClause) return null;

  const stages: string[] = [];
  let stage = "";
  quote = null;
  for (let i = 0; i < finalClause.length; i++) {
    const ch = finalClause[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < finalClause.length) {
        stage += ch + finalClause[++i]!;
        continue;
      }
      if (ch === quote) quote = null;
      stage += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      stage += ch;
      continue;
    }
    if (ch === "|") {
      if (finalClause[i + 1] === "|") return null; // Reject `||` fallback completely
      if (stage.trim()) stages.push(stage.trim());
      stage = "";
      continue;
    }
    stage += ch;
  }
  if (quote !== null) return null;
  if (stage.trim()) stages.push(stage.trim());
  if (stages.length < 2) return null;
  const downstream = stages.slice(1);
  if (
    !downstream.every((s) =>
      READ_ONLY_PIPE_STAGE_RE.test(
        s.replace(ENV_ASSIGNMENT_PREFIX_RE, "").trim(),
      ),
    )
  ) {
    return null;
  }
  return stages[0]!;
}

function matchingVerificationSegments(segments: readonly string[] | null) {
  return (segments ?? [])
    .map((segment) => segment.replace(ENV_ASSIGNMENT_PREFIX_RE, "").trim())
    .filter((stripped) => ANCHORED_VERIFICATION_SEGMENT_RE.test(stripped));
}

/**
 * Returns the env-stripped exit-determining segments that matched a recognized
 * verification command, or `null` when the command is not verification.
 */
function matchVerificationSegments(command: unknown): {
  readonly segments: readonly string[];
  readonly exitCodeReliable: boolean;
} | null {
  if (typeof command !== "string" || !command.trim()) return null;
  const captured = command.trim().match(LOG_CAPTURE_WRAPPER_RE);
  const unwrapped = captured?.[1] ? captured[1].trim() : command;
  const direct = matchingVerificationSegments(
    splitExitDeterminingAndSegments(unwrapped),
  );
  if (direct.length > 0) return { segments: direct, exitCodeReliable: true };
  // Support single-clause read-only output inspection pipes (`pytest ... 2>&1 | tail -n 40`).
  // Exit code is unreliable because `tail`/`grep` controls the pipeline exit status.
  const upstream = splitFinalClauseReadOnlyPipe(unwrapped);
  if (upstream) {
    const piped = matchingVerificationSegments(
      splitExitDeterminingAndSegments(upstream),
    );
    if (piped.length > 0) return { segments: piped, exitCodeReliable: false };
  }
  return null;
}

export function classifyVerificationCommand(command: unknown): {
  readonly isVerification: boolean;
  readonly exitCodeReliable: boolean;
} {
  const matched = matchVerificationSegments(command);
  return matched
    ? { isVerification: true, exitCodeReliable: matched.exitCodeReliable }
    : { isVerification: false, exitCodeReliable: true };
}

type ScopeKind = "test" | "typecheck" | "lint";

/**
 * Check kinds covered by a verification command. `check`/`verify` aliases are
 * a wildcard: they clear every scope but are never themselves reported stale,
 * because what they run differs per repository.
 */
const HEAD_VERIFY_RE =
  /^(?:(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?verify(?::\S+)?(?=\s|$))/u;
const HEAD_LINT_RE =
  /^(?:(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?lint(?::\S+)?(?=\s|$)|cargo\s+clippy(?=\s|$)|pylint(?=\s|$))/u;

function scopeKindsOf(command: string) {
  const kinds = new Set<ScopeKind>();
  let wildcard = false;
  for (const segment of matchVerificationSegments(command)?.segments ?? []) {
    const kind = classifyVerificationKind(segment);
    if (kind === "check" || HEAD_VERIFY_RE.test(segment)) wildcard = true;
    else if (kind === "test" && HEAD_LINT_RE.test(segment)) {
      // `bun lint` / `cargo clippy` fall through to the `test` default kind.
      kinds.add("lint");
    } else kinds.add(kind);
  }
  return { kinds, wildcard };
}

export function isVerificationCommand(command: unknown): command is string {
  return classifyVerificationCommand(command).isVerification;
}

export function isCodeOrConfigPath(filePath: unknown): filePath is string {
  if (typeof filePath !== "string") return false;
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  return (
    !DOC_ONLY_PATH_RE.test(trimmed) && !SCRATCH_REPRO_PATH_RE.test(trimmed)
  );
}

export function extractShellExitCode(event: {
  readonly details?: unknown;
  readonly structuredContent?: unknown;
}): number | undefined {
  const detailsCode = (event.details as { exitCode?: unknown } | undefined)
    ?.exitCode;
  if (typeof detailsCode === "number" && Number.isFinite(detailsCode)) {
    return detailsCode;
  }
  const structuredCode = (
    event.structuredContent as { exit_code?: unknown } | undefined
  )?.exit_code;
  if (typeof structuredCode === "number" && Number.isFinite(structuredCode)) {
    return structuredCode;
  }
  return undefined;
}

export function extractToolOutputText(event: {
  readonly content?: unknown;
  readonly structuredContent?: unknown;
}): string | undefined {
  const structuredOut = (
    event.structuredContent as { output?: unknown } | undefined
  )?.output;
  if (typeof structuredOut === "string") {
    return structuredOut;
  }
  if (typeof event.content === "string") {
    return event.content;
  }
  if (Array.isArray(event.content)) {
    const parts: string[] = [];
    for (const part of event.content) {
      if (
        part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        parts.push((part as { text: string }).text);
      }
    }
    if (parts.length > 0) return parts.join("\n");
  }
  return undefined;
}

function summarizeCommand(command: string) {
  const collapsed = command.trim().replace(/\s+/gu, " ");
  return collapsed.length <= 72 ? collapsed : `${collapsed.slice(0, 71)}…`;
}

function summarizePaths(paths: readonly string[]) {
  const safe = paths.map((p) => sanitizeDisplayName(p)).filter(Boolean);
  if (safe.length === 0) return "workspace files";
  if (safe.length <= 3) return safe.join(", ");
  return `${safe.slice(0, 3).join(", ")} (+${safe.length - 3} more)`;
}

const DATA_ONLY_EXT_RE = /\.(?:csv|tsv|log|jsonl|parquet|sqlite|db)$/iu;
const TEST_FILE_PATH_RE =
  /(?:^|[\\/])(?:tests?|__tests__|specs?)[\\/]|(?:\.test\.|\.spec\.|_test\.)|(?:^|[\\/])test_/iu;

function countTextLines(value: unknown): number {
  if (typeof value !== "string" || value.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

function estimateMutationLines(
  toolName: string,
  record: Record<string, unknown> | undefined,
): number {
  if (!record) return 0;
  if (toolName === "write") return countTextLines(record.content);
  if (toolName === "edit") {
    if (typeof record.newText === "string") {
      return Math.max(
        countTextLines(record.newText),
        countTextLines(record.oldText),
      );
    }
    if (Array.isArray(record.edits)) {
      let total = 0;
      for (const item of record.edits) {
        if (item && typeof item === "object") {
          const e = item as Record<string, unknown>;
          total += Math.max(
            countTextLines(e.newText),
            countTextLines(e.oldText),
          );
        }
      }
      return total;
    }
  }
  return 0;
}

interface PendingToolInput {
  readonly toolName: string;
  readonly path?: string;
  readonly command?: string;
  readonly mutationSeqAtStart: number;
  readonly estimatedLines?: number;
}

function isL1ExecutableCodeOrConfigPath(rawPath: string | undefined): boolean {
  if (!rawPath || !isCodeOrConfigPath(rawPath)) return false;
  return !DATA_ONLY_EXT_RE.test(rawPath.trim());
}

export function createStaleVerificationTracker() {
  const pendingCalls = new Map<string, PendingToolInput>();
  let mutationSeq = 0;
  let unexecutedEditMutationSeq = 0;
  let latestExecutableMutationSeq = 0;
  let sawShellExecution = false;
  let executedUpToMutationSeq = 0;
  let hasPassingVerification = false;
  let verifiedUpToMutationSeq = 0;
  let attemptedUpToMutationSeq = 0;
  let lastVerificationCommand: string | null = null;
  let remindedMutationSeq = 0;
  let lastChallengedMutationSeq = 0;
  let remindersEmitted = 0;
  let unexecutedRemindersEmitted = 0;
  let sawTerminatingStructuredOutput = false;
  let mutatedPaths = new Map<string, number>();
  // Per check-kind scope state for the stale-scope reminder.
  let scopes = new Map<
    ScopeKind,
    { label: string; lastOutcome: "passed" | "failed"; attemptedSeq: number }
  >();
  let wildcardAttemptedSeq = -1;
  // Unlike `mutatedPaths`, never pruned by a passing check of another kind.
  let pathSeqHistory = new Map<string, number>();
  let staleScopeRemindersEmitted = 0;
  let workspaceMutationCount = 0;
  let sawScratchActivity = false;
  let executedNonScratchUpToMutationSeq = 0;
  let lastScratchOnlyCommand: string | null = null;
  let unfilteredVerificationPassedUpToSeq = 0;
  let lastCallVerification: {
    readonly passed: boolean;
    readonly unfiltered: boolean;
    readonly command: string;
    readonly scopeKinds: ReadonlySet<ScopeKind>;
    readonly wildcard: boolean;
    readonly countedTest: {
      readonly command: string;
      readonly passed: number;
    } | null;
  } | null = null;
  let adequacyRemindersEmitted = 0;
  let shellDeliverableMutationSeq = 0;
  let shellDeliverablePaths = new Map<string, number>();
  let productionChangedLines = 0;
  let testFileMutationCount = 0;
  let baselineCountedTest: {
    readonly command: string;
    readonly passed: number;
    readonly coveredSeq: number;
  } | null = null;
  let latestCountedTest: {
    readonly command: string;
    readonly passed: number;
    readonly coveredSeq: number;
  } | null = null;

  const recordScope = (
    command: string,
    outcome: "passed" | "failed",
    coveredSeq: number,
  ) => {
    const { kinds, wildcard } = scopeKindsOf(command);
    if (wildcard) {
      wildcardAttemptedSeq = Math.max(wildcardAttemptedSeq, coveredSeq);
    }
    for (const kind of kinds) {
      const prev = scopes.get(kind);
      if (prev && coveredSeq < prev.attemptedSeq) continue;
      scopes.set(kind, {
        label: summarizeCommand(command),
        lastOutcome: outcome,
        attemptedSeq: Math.max(prev?.attemptedSeq ?? -1, coveredSeq),
      });
    }
  };

  const reset = () => {
    pendingCalls.clear();
    mutationSeq = 0;
    unexecutedEditMutationSeq = 0;
    latestExecutableMutationSeq = 0;
    sawShellExecution = false;
    executedUpToMutationSeq = 0;
    hasPassingVerification = false;
    verifiedUpToMutationSeq = 0;
    attemptedUpToMutationSeq = 0;
    lastVerificationCommand = null;
    remindedMutationSeq = 0;
    lastChallengedMutationSeq = 0;
    remindersEmitted = 0;
    unexecutedRemindersEmitted = 0;
    sawTerminatingStructuredOutput = false;
    mutatedPaths = new Map();
    scopes = new Map();
    wildcardAttemptedSeq = -1;
    pathSeqHistory = new Map();
    staleScopeRemindersEmitted = 0;
    workspaceMutationCount = 0;
    sawScratchActivity = false;
    executedNonScratchUpToMutationSeq = 0;
    lastScratchOnlyCommand = null;
    unfilteredVerificationPassedUpToSeq = 0;
    lastCallVerification = null;
    adequacyRemindersEmitted = 0;
    shellDeliverableMutationSeq = 0;
    shellDeliverablePaths = new Map();
    productionChangedLines = 0;
    testFileMutationCount = 0;
    baselineCountedTest = null;
    latestCountedTest = null;
  };

  const observeToolCall = (event: {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly input?: unknown;
  }) => {
    if (event.toolName === "structured_output") {
      sawTerminatingStructuredOutput = true;
      return;
    }
    const record =
      event.input && typeof event.input === "object"
        ? (event.input as Record<string, unknown>)
        : undefined;
    if (event.toolName === "edit" || event.toolName === "write") {
      const estimatedLines = estimateMutationLines(event.toolName, record);
      pendingCalls.set(event.toolCallId, {
        toolName: event.toolName,
        ...(typeof record?.path === "string" ? { path: record.path } : {}),
        mutationSeqAtStart: mutationSeq,
        ...(estimatedLines > 0 ? { estimatedLines } : {}),
      });
      return;
    }
    if (event.toolName === "agent" && record?.op === "apply") {
      pendingCalls.set(event.toolCallId, {
        toolName: "agent",
        mutationSeqAtStart: mutationSeq,
      });
      return;
    }
    if (event.toolName === "bash" || event.toolName === "powershell") {
      pendingCalls.set(event.toolCallId, {
        toolName: event.toolName,
        ...(typeof record?.command === "string"
          ? { command: record.command }
          : {}),
        mutationSeqAtStart: mutationSeq,
      });
    }
  };

  const observeToolResult = (
    event: {
      readonly toolCallId: string;
      readonly toolName: string;
      readonly isError: boolean;
      readonly content?: unknown;
      readonly details?: unknown;
      readonly structuredContent?: unknown;
    },
    precomputedEvidence?: VerificationEvidence,
  ) => {
    const pending = pendingCalls.get(event.toolCallId);
    pendingCalls.delete(event.toolCallId);

    if (event.toolName === "structured_output") {
      sawTerminatingStructuredOutput = !event.isError;
      return;
    }

    if (event.toolName === "edit" || event.toolName === "write") {
      if (event.isError) return;
      const targetPath = pending?.path;
      const isScratchPath =
        targetPath !== undefined &&
        SCRATCH_REPRO_PATH_RE.test(targetPath.trim());
      if (isScratchPath) {
        sawScratchActivity = true;
      } else {
        workspaceMutationCount += 1;
        if (targetPath && TEST_FILE_PATH_RE.test(targetPath.trim())) {
          testFileMutationCount += 1;
        } else if (
          targetPath !== undefined &&
          isL1ExecutableCodeOrConfigPath(targetPath)
        ) {
          productionChangedLines += pending?.estimatedLines ?? 0;
        }
      }
      if (targetPath !== undefined && !isCodeOrConfigPath(targetPath)) return;
      mutationSeq += 1;
      if (isL1ExecutableCodeOrConfigPath(targetPath)) {
        unexecutedEditMutationSeq = mutationSeq;
        latestExecutableMutationSeq = mutationSeq;
      }
      const label = targetPath?.trim() || event.toolName;
      mutatedPaths.set(label, mutationSeq);
      pathSeqHistory.set(label, mutationSeq);
      return;
    }

    if (event.toolName === "agent") {
      if (event.isError) return;
      const details = event.details as
        | {
            op?: unknown;
            applied?: unknown;
            dryRun?: unknown;
            target?: unknown;
            touchedPaths?: unknown;
            verifiedTrialCommand?: unknown;
          }
        | undefined;
      if (
        details?.op === "apply" &&
        details.applied === true &&
        details.dryRun !== true &&
        (details.target === undefined || details.target === "parent")
      ) {
        const touched = Array.isArray(details.touchedPaths)
          ? details.touchedPaths.filter(isCodeOrConfigPath)
          : [];
        if (
          Array.isArray(details.touchedPaths) &&
          details.touchedPaths.length > 0 &&
          touched.length === 0
        ) {
          return;
        }
        workspaceMutationCount += 1;
        mutationSeq += 1;
        if (touched.length > 0) {
          for (const p of touched) {
            mutatedPaths.set(p.trim(), mutationSeq);
            pathSeqHistory.set(p.trim(), mutationSeq);
          }
          if (touched.some(isL1ExecutableCodeOrConfigPath)) {
            unexecutedEditMutationSeq = mutationSeq;
            latestExecutableMutationSeq = mutationSeq;
          }
        } else {
          mutatedPaths.set("agent.apply", mutationSeq);
          pathSeqHistory.set("agent.apply", mutationSeq);
        }
        if (
          typeof details.verifiedTrialCommand === "string" &&
          details.verifiedTrialCommand.trim().length > 0
        ) {
          executedUpToMutationSeq = Math.max(
            executedUpToMutationSeq,
            mutationSeq,
          );
          if (!isScratchOnlyShellCommand(details.verifiedTrialCommand)) {
            executedNonScratchUpToMutationSeq = Math.max(
              executedNonScratchUpToMutationSeq,
              mutationSeq,
            );
          }
        }
        if (
          typeof details.verifiedTrialCommand === "string" &&
          isVerificationCommand(details.verifiedTrialCommand)
        ) {
          hasPassingVerification = true;
          attemptedUpToMutationSeq = Math.max(
            attemptedUpToMutationSeq,
            mutationSeq,
          );
          verifiedUpToMutationSeq = Math.max(
            verifiedUpToMutationSeq,
            mutationSeq,
          );
          if (!isFilteredVerificationCommand(details.verifiedTrialCommand)) {
            unfilteredVerificationPassedUpToSeq = Math.max(
              unfilteredVerificationPassedUpToSeq,
              mutationSeq,
            );
          }
          lastVerificationCommand = summarizeCommand(
            details.verifiedTrialCommand,
          );
          recordScope(details.verifiedTrialCommand, "passed", mutationSeq);
          for (const [label, seq] of mutatedPaths) {
            if (seq <= verifiedUpToMutationSeq) mutatedPaths.delete(label);
          }
        }
      }
      return;
    }

    if (event.toolName === "bash" || event.toolName === "powershell") {
      lastCallVerification = null;
      const command = pending?.command;
      const coveredSeq = pending?.mutationSeqAtStart ?? mutationSeq;
      const exitCode = extractShellExitCode(event);
      // Record confirmed shell execution BEFORE filtering through isVerificationCommand (Wave L1):
      // works for bun run release, python -c, curl, psql, make, etc.
      if (exitCode !== undefined) {
        sawShellExecution = true;
        executedUpToMutationSeq = Math.max(executedUpToMutationSeq, coveredSeq);
        const scratchOnly = isScratchOnlyShellCommand(command);
        if (scratchOnly) {
          sawScratchActivity = true;
          if (typeof command === "string") {
            lastScratchOnlyCommand = summarizeCommand(command);
          }
        } else {
          executedNonScratchUpToMutationSeq = Math.max(
            executedNonScratchUpToMutationSeq,
            coveredSeq,
          );
        }
      }
      const verifClass = classifyVerificationCommand(command);
      if (!verifClass.isVerification || typeof command !== "string") return;
      const evidence =
        precomputedEvidence ??
        analyzeVerificationExecution({
          command,
          scopeKey: `${event.toolName}:${command.trim()}`,
          isError: event.isError,
          exitCode,
          rawOutput: extractToolOutputText(event),
          exitCodeReliable: verifClass.exitCodeReliable,
        });
      // Only genuine executed test/check outcomes (`passed` or `failed`) satisfy the
      // attempted verification watermark. Non-executing runs (`collection-only`, `zero-tests`,
      // `all-skipped`, `cancelled`, `unknown`) must never suppress stale verification!
      if (evidence.outcome === "passed" || evidence.outcome === "failed") {
        attemptedUpToMutationSeq = Math.max(
          attemptedUpToMutationSeq,
          coveredSeq,
        );
        recordScope(command, evidence.outcome, coveredSeq);
      }
      if (evidence.outcome === "passed") {
        hasPassingVerification = true;
        verifiedUpToMutationSeq = Math.max(verifiedUpToMutationSeq, coveredSeq);
        const unfiltered = !isFilteredVerificationCommand(command);
        const scopeInfo = scopeKindsOf(command);
        let countedInThisCall: {
          readonly command: string;
          readonly passed: number;
        } | null = null;
        if (unfiltered) {
          unfilteredVerificationPassedUpToSeq = Math.max(
            unfilteredVerificationPassedUpToSeq,
            coveredSeq,
          );
          const passedCount = evidence.counts?.passed;
          if (
            typeof passedCount === "number" &&
            Number.isFinite(passedCount) &&
            passedCount > 0 &&
            (scopeInfo.kinds.has("test") || scopeInfo.wildcard)
          ) {
            const obs = {
              command: summarizeCommand(command),
              passed: passedCount,
              coveredSeq,
            };
            if (baselineCountedTest === null && coveredSeq === 0) {
              baselineCountedTest = obs;
            }
            latestCountedTest = obs;
            countedInThisCall = {
              command: obs.command,
              passed: obs.passed,
            };
          }
        }
        lastCallVerification = {
          passed: true,
          unfiltered,
          command: summarizeCommand(command),
          scopeKinds: scopeInfo.kinds,
          wildcard: scopeInfo.wildcard,
          countedTest: countedInThisCall,
        };
        lastVerificationCommand = summarizeCommand(command);
        for (const [label, seq] of mutatedPaths) {
          if (seq <= verifiedUpToMutationSeq) mutatedPaths.delete(label);
        }
      }
    }
  };

  /**
   * Record workspace files created, modified, or deleted by shell execution
   * (observed by `WorkspaceMutationProbe`). Only promotes verification
   * freshness when `withinPassingVerification` is confirmed for THIS exact
   * shell call (never inheriting earlier unfiltered/counted runs) and never
   * counts deleted test files as added test coverage.
   */
  const observeShellWorkspaceMutations = (
    changedPaths: readonly string[],
    options?: {
      readonly deletedPaths?: readonly string[];
      readonly withinPassingVerification?: boolean;
    },
  ) => {
    const deliverables: string[] = [];
    for (const raw of changedPaths) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (SCRATCH_REPRO_PATH_RE.test(trimmed)) continue;
      if (DOC_ONLY_PATH_RE.test(trimmed)) continue;
      deliverables.push(trimmed);
      if (TEST_FILE_PATH_RE.test(trimmed)) {
        testFileMutationCount += 1;
      }
    }
    for (const raw of options?.deletedPaths ?? []) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (SCRATCH_REPRO_PATH_RE.test(trimmed)) continue;
      if (DOC_ONLY_PATH_RE.test(trimmed)) continue;
      deliverables.push(trimmed);
    }
    if (deliverables.length === 0) return;
    workspaceMutationCount += deliverables.length;
    mutationSeq += 1;
    shellDeliverableMutationSeq = mutationSeq;
    for (const rel of deliverables) {
      mutatedPaths.set(rel, mutationSeq);
      pathSeqHistory.set(rel, mutationSeq);
      shellDeliverablePaths.set(rel, mutationSeq);
      if (isL1ExecutableCodeOrConfigPath(rel)) {
        latestExecutableMutationSeq = mutationSeq;
      }
    }
    if (options?.withinPassingVerification && lastCallVerification?.passed) {
      attemptedUpToMutationSeq = Math.max(
        attemptedUpToMutationSeq,
        mutationSeq,
      );
      verifiedUpToMutationSeq = Math.max(verifiedUpToMutationSeq, mutationSeq);
      if (lastCallVerification.wildcard) {
        wildcardAttemptedSeq = Math.max(wildcardAttemptedSeq, mutationSeq);
      }
      for (const kind of lastCallVerification.scopeKinds) {
        const scope = scopes.get(kind);
        if (scope && scope.lastOutcome === "passed") {
          scope.attemptedSeq = Math.max(scope.attemptedSeq, mutationSeq);
        }
      }
      if (lastCallVerification.unfiltered) {
        unfilteredVerificationPassedUpToSeq = Math.max(
          unfilteredVerificationPassedUpToSeq,
          mutationSeq,
        );
      }
      if (lastCallVerification.countedTest) {
        latestCountedTest = {
          command: lastCallVerification.countedTest.command,
          passed: lastCallVerification.countedTest.passed,
          coveredSeq: mutationSeq,
        };
      }
      for (const [label, seq] of mutatedPaths) {
        if (seq <= verifiedUpToMutationSeq) mutatedPaths.delete(label);
      }
    }
  };

  const checkBeforeSettle = (options?: {
    readonly allowUnexecutedFallback?: boolean;
    readonly allowStaleScopeReminder?: boolean;
    readonly allowAdequacyChallenge?: boolean;
    readonly remainingMs?: number | null;
    readonly p75TurnMs?: number | null;
  }): string | null => {
    if (
      sawTerminatingStructuredOutput ||
      remindersEmitted >= MAX_REMINDERS_PER_PROMPT
    ) {
      return null;
    }
    // Deadline circuit breaker applies centrally before ANY optional settle
    // continuation so slow models never time out on forced extra turns.
    const budgetTooTightForContinuation =
      options?.remainingMs !== null &&
      options?.remainingMs !== undefined &&
      Number.isFinite(options.remainingMs) &&
      options.remainingMs <
        Math.max(75_000, Math.round((options.p75TurnMs ?? 25_000) * 1.8));
    if (budgetTooTightForContinuation) {
      return null;
    }
    // 1. Existing stale-verification reminder (when a recognized test suite passed earlier).
    if (
      hasPassingVerification &&
      mutationSeq > attemptedUpToMutationSeq &&
      remindedMutationSeq < mutationSeq
    ) {
      remindedMutationSeq = mutationSeq;
      lastChallengedMutationSeq = Math.max(
        lastChallengedMutationSeq,
        mutationSeq,
      );
      remindersEmitted += 1;
      const unverifiedPaths = [...mutatedPaths.entries()]
        .filter(([, seq]) => seq > verifiedUpToMutationSeq)
        .map(([label]) => label);
      const filesLabel =
        unverifiedPaths.length > 0
          ? summarizePaths(unverifiedPaths)
          : "workspace files";
      const cmdLabel = lastVerificationCommand ?? "last check";
      return `[verification] ${filesLabel} modified after the last passing check (\`${cmdLabel}\`); current state is unverified. Re-run verification before finishing if these edits affect behavior.`;
    }
    // 2. Wave L1 zero-regex unexecuted-edit fact: if a shell actually ran earlier in this prompt,
    // and an executable code/config file was edited with zero subsequent shell execution.
    if (
      options?.allowUnexecutedFallback !== false &&
      sawShellExecution &&
      unexecutedRemindersEmitted < 1 &&
      unexecutedEditMutationSeq > executedUpToMutationSeq &&
      remindedMutationSeq < unexecutedEditMutationSeq
    ) {
      remindedMutationSeq = unexecutedEditMutationSeq;
      lastChallengedMutationSeq = Math.max(
        lastChallengedMutationSeq,
        mutationSeq,
      );
      remindersEmitted += 1;
      unexecutedRemindersEmitted += 1;
      const unexecutedPaths = [...mutatedPaths.entries()]
        .filter(
          ([label, seq]) =>
            seq > executedUpToMutationSeq &&
            isL1ExecutableCodeOrConfigPath(label),
        )
        .map(([label]) => label);
      const filesLabel =
        unexecutedPaths.length > 0
          ? summarizePaths(unexecutedPaths)
          : "workspace files";
      return `[verification] No command execution was observed after the latest edit to ${filesLabel}. If permitted and behavior-affecting, check the final behavior against the request; otherwise report what remains unverified.`;
    }
    // 3. Stale-scope fact: another check covered the latest executable edit, but a
    // narrower check kind that passed earlier (e.g. tests) was not re-run after it.
    // `lint` is tracked only so broader runs can clear it; it is never reported.
    const latestExec = latestExecutableMutationSeq;
    if (
      options?.allowStaleScopeReminder !== false &&
      staleScopeRemindersEmitted < 1 &&
      latestExec > 0 &&
      attemptedUpToMutationSeq >= latestExec &&
      wildcardAttemptedSeq < latestExec
    ) {
      const stale = [...scopes].filter(
        ([kind, scope]) =>
          kind !== "lint" &&
          scope.lastOutcome === "passed" &&
          scope.attemptedSeq < latestExec,
      );
      if (stale.length > 0) {
        staleScopeRemindersEmitted = 1;
        lastChallengedMutationSeq = Math.max(
          lastChallengedMutationSeq,
          mutationSeq,
        );
        remindersEmitted += 1;
        const since = Math.min(...stale.map(([, scope]) => scope.attemptedSeq));
        const paths = [...pathSeqHistory]
          .filter(
            ([label, seq]) =>
              seq > since && isL1ExecutableCodeOrConfigPath(label),
          )
          .map(([label]) => label);
        const staleLabels = stale
          .map(([, scope]) => `\`${scope.label}\``)
          .join(", ");
        const filesLabel =
          paths.length > 0 ? summarizePaths(paths) : "workspace files";
        const covering = [...scopes.values()]
          .filter((scope) => scope.attemptedSeq >= latestExec)
          .map(
            (scope) =>
              `\`${scope.label}\`${scope.lastOutcome === "failed" ? " (failed)" : ""}`,
          );
        const coveringLabel =
          covering.length > 0 ? covering.join(", ") : "another check";
        return `[verification] ${staleLabels} passed earlier but was not re-run after later edits to ${filesLabel}; only ${coveringLabel} ran after them. Re-run it before finishing if those edits can affect it.`;
      }
    }
    // 4. Wave X.2 / Z.1 evidence-adequacy challenge (at most once per prompt):
    // catches narrow/filtered verification, scratch-only /tmp execution,
    // shell-generated deliverables without formal checks, substantial unverified
    // code without tests, and tiny test suites with 0 new test files observed.
    if (
      options?.allowAdequacyChallenge !== false &&
      adequacyRemindersEmitted < 1 &&
      (latestExec > 0 || shellDeliverableMutationSeq > 0)
    ) {
      const execFiles = [...pathSeqHistory]
        .filter(([, seq]) => seq > 0)
        .filter(([label]) => isL1ExecutableCodeOrConfigPath(label))
        .map(([label]) => label);
      const filesLabel =
        execFiles.length > 0 ? summarizePaths(execFiles) : "workspace files";

      if (
        latestExec > 0 &&
        hasPassingVerification &&
        verifiedUpToMutationSeq >= latestExec &&
        unfilteredVerificationPassedUpToSeq < latestExec
      ) {
        adequacyRemindersEmitted = 1;
        lastChallengedMutationSeq = Math.max(
          lastChallengedMutationSeq,
          mutationSeq,
        );
        remindersEmitted += 1;
        const cmdLabel = lastVerificationCommand ?? "filtered check";
        return `[verification] Only a filtered/narrow check (\`${cmdLabel}\`) passed after modifying ${filesLabel}. Before finishing, verify broader/unfiltered coverage and boundary cases if available.`;
      }
      if (
        latestExec > 0 &&
        verifiedUpToMutationSeq < latestExec &&
        executedUpToMutationSeq >= latestExec &&
        executedNonScratchUpToMutationSeq < latestExec
      ) {
        adequacyRemindersEmitted = 1;
        lastChallengedMutationSeq = Math.max(
          lastChallengedMutationSeq,
          mutationSeq,
        );
        remindersEmitted += 1;
        const cmdLabel = lastScratchOnlyCommand ?? "scratch command";
        return `[verification] Post-edit execution only ran a scratch/tmp command (\`${cmdLabel}\`); modified ${filesLabel} has not been verified directly against workspace targets or real inputs. Verify against the real target/inputs and edge cases before finishing.`;
      }
      if (
        shellDeliverableMutationSeq > 0 &&
        shellDeliverableMutationSeq > lastChallengedMutationSeq &&
        !hasPassingVerification &&
        verifiedUpToMutationSeq < shellDeliverableMutationSeq
      ) {
        adequacyRemindersEmitted = 1;
        lastChallengedMutationSeq = Math.max(
          lastChallengedMutationSeq,
          mutationSeq,
        );
        remindersEmitted += 1;
        const shellFiles = [...shellDeliverablePaths.keys()];
        const shellLabel =
          shellFiles.length > 0 ? summarizePaths(shellFiles) : filesLabel;
        return `[verification] Workspace file(s) (${shellLabel}) were created or modified during shell execution with no passing test-suite record. Before finishing, audit every explicit requirement in the user request and run a direct verification check covering all required output artifacts, invariants, and edge cases.`;
      }
      if (
        latestExec > 0 &&
        latestExec > lastChallengedMutationSeq &&
        !hasPassingVerification &&
        unexecutedRemindersEmitted === 0 &&
        productionChangedLines >= 20
      ) {
        adequacyRemindersEmitted = 1;
        lastChallengedMutationSeq = Math.max(
          lastChallengedMutationSeq,
          mutationSeq,
        );
        remindersEmitted += 1;
        return `[verification] Modified/created ${filesLabel} (~${productionChangedLines} lines) with no passing test-suite record. Before finishing, audit every explicit requirement in the user request and test boundary, malformed, and adversarial inputs.`;
      }
      const hasSubstantiveProductionChange =
        productionChangedLines >= 8 || shellDeliverableMutationSeq > 0;
      const countedTestCoveringCurrent =
        latestCountedTest !== null && latestCountedTest.coveredSeq >= latestExec
          ? latestCountedTest
          : null;
      const zeroNewTestsObserved =
        testFileMutationCount === 0 &&
        (countedTestCoveringCurrent === null ||
          (baselineCountedTest !== null &&
            countedTestCoveringCurrent.passed <= baselineCountedTest.passed) ||
          (baselineCountedTest === null &&
            countedTestCoveringCurrent.passed <= 12));
      if (
        latestExec > 0 &&
        hasPassingVerification &&
        verifiedUpToMutationSeq >= latestExec &&
        hasSubstantiveProductionChange &&
        zeroNewTestsObserved
      ) {
        adequacyRemindersEmitted = 1;
        lastChallengedMutationSeq = Math.max(
          lastChallengedMutationSeq,
          mutationSeq,
        );
        remindersEmitted += 1;
        const linesLabel =
          productionChangedLines > 0
            ? ` (~${productionChangedLines} lines)`
            : "";
        if (countedTestCoveringCurrent !== null) {
          const provenanceLabel =
            baselineCountedTest !== null
              ? "pre-existing tests"
              : "a small test suite";
          return `[verification] Only ${provenanceLabel} (\`${countedTestCoveringCurrent.command}\`, ${countedTestCoveringCurrent.passed} passed) ran after your change in ${filesLabel}${linesLabel}, with 0 new test files observed. Before finishing, check whether any specification requirement, edge case, or state/ordering transition could be missed by the existing suite, and test the strongest counterexample if useful.`;
        }
        const cmdLabel = lastVerificationCommand ?? "last check";
        return `[verification] Modified ${filesLabel}${linesLabel} and ran \`${cmdLabel}\` (exit 0, assertion count unknown) with 0 new/updated test files observed. Before finishing, verify every explicit requirement, ordering/state transition, and edge case not covered by pre-existing checks.`;
      }
    }
    return null;
  };

  const getDeliverySnapshot = () => ({
    workspaceMutationCount,
    sawScratchActivity,
  });

  return {
    reset,
    observeToolCall,
    observeToolResult,
    observeShellWorkspaceMutations,
    checkBeforeSettle,
    getDeliverySnapshot,
  };
}
