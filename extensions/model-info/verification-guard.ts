export const STALE_VERIFICATION_CUSTOM_TYPE = "openpi-stale-verification";
const MAX_REMINDERS_PER_PROMPT = 2;

const DOC_ONLY_PATH_RE =
  /(?:^|[\\/])(?:LICENSE|CHANGELOG|NOTICE)(?:\.[a-z0-9]+)?$|\.(?:md|mdx|txt|rst)$/iu;

const ENV_ASSIGNMENT_PREFIX_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/u;

const ANCHORED_VERIFICATION_SEGMENT_RE =
  /^(?:(?:bun|npm|pnpm|yarn)\s+(?:(?:test|check|typecheck|lint|verify)(?=\s|$)|run\s+(?:test|check|typecheck|lint|verify)(?::\S+)?(?=\s|$))|npx\s+(?:vitest|jest|tsc|biome|eslint|playwright|mocha)(?=\s|$)|(?:vitest|jest|pytest|py\.test|eslint|mypy)(?=\s|$)|cargo\s+(?:test|check|clippy)(?=\s|$)|go\s+(?:test|vet)(?=\s|$)|node\s+(?:[^\n]*\s)?--test(?=\s|$)|tsc(?:\s+[^\n]*)?\s+(?:--noEmit|-p|--build)(?=\s|$)|biome\s+(?:check|lint|ci)(?=\s|$)|ruff\s+check(?=\s|$)|make\s+(?:test|check)(?=\s|$))/u;

/**
 * Splits a shell command into top-level `;` / `\n` clauses and returns the
 * `&&`-connected segments of the FINAL exit-determining clause, or `null` if
 * unquoted `|` / `||` is present (which can swallow non-zero exit codes).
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
    seg += ch;
  }
  if (seg.trim()) andSegments.push(seg.trim());
  return andSegments;
}

export function isVerificationCommand(command: unknown): command is string {
  if (typeof command !== "string" || !command.trim()) return false;
  const segments = splitExitDeterminingAndSegments(command);
  if (!segments || segments.length === 0) return false;
  return segments.some((segment) => {
    const stripped = segment.replace(ENV_ASSIGNMENT_PREFIX_RE, "").trim();
    return ANCHORED_VERIFICATION_SEGMENT_RE.test(stripped);
  });
}

export function isCodeOrConfigPath(filePath: unknown): filePath is string {
  if (typeof filePath !== "string") return false;
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  return !DOC_ONLY_PATH_RE.test(trimmed);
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

function summarizeCommand(command: string) {
  const collapsed = command.trim().replace(/\s+/gu, " ");
  return collapsed.length <= 72 ? collapsed : `${collapsed.slice(0, 71)}…`;
}

function summarizePaths(paths: readonly string[]) {
  if (paths.length <= 3) return paths.join(", ");
  return `${paths.slice(0, 3).join(", ")} (+${paths.length - 3} more)`;
}

interface PendingToolInput {
  readonly toolName: string;
  readonly path?: string;
  readonly command?: string;
  readonly mutationSeqAtStart: number;
}

export function createStaleVerificationTracker() {
  const pendingCalls = new Map<string, PendingToolInput>();
  let mutationSeq = 0;
  let hasPassingVerification = false;
  let verifiedUpToMutationSeq = 0;
  let attemptedUpToMutationSeq = 0;
  let lastVerificationCommand: string | null = null;
  let remindedMutationSeq = 0;
  let remindersEmitted = 0;
  let sawTerminatingStructuredOutput = false;
  let mutatedPaths = new Map<string, number>();

  const reset = () => {
    pendingCalls.clear();
    mutationSeq = 0;
    hasPassingVerification = false;
    verifiedUpToMutationSeq = 0;
    attemptedUpToMutationSeq = 0;
    lastVerificationCommand = null;
    remindedMutationSeq = 0;
    remindersEmitted = 0;
    sawTerminatingStructuredOutput = false;
    mutatedPaths = new Map();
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
      pendingCalls.set(event.toolCallId, {
        toolName: event.toolName,
        ...(typeof record?.path === "string" ? { path: record.path } : {}),
        mutationSeqAtStart: mutationSeq,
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

  const observeToolResult = (event: {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly isError: boolean;
    readonly details?: unknown;
    readonly structuredContent?: unknown;
  }) => {
    const pending = pendingCalls.get(event.toolCallId);
    pendingCalls.delete(event.toolCallId);

    if (event.toolName === "structured_output") {
      sawTerminatingStructuredOutput = !event.isError;
      return;
    }

    if (event.toolName === "edit" || event.toolName === "write") {
      if (event.isError) return;
      const targetPath = pending?.path;
      if (targetPath !== undefined && !isCodeOrConfigPath(targetPath)) return;
      mutationSeq += 1;
      const label = targetPath?.trim() || event.toolName;
      mutatedPaths.set(label, mutationSeq);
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
        mutationSeq += 1;
        if (touched.length > 0) {
          for (const p of touched) {
            mutatedPaths.set(p.trim(), mutationSeq);
          }
        } else {
          mutatedPaths.set("agent.apply", mutationSeq);
        }
      }
      return;
    }

    if (event.toolName === "bash" || event.toolName === "powershell") {
      const command = pending?.command;
      if (!isVerificationCommand(command)) return;
      const coveredSeq = pending?.mutationSeqAtStart ?? mutationSeq;
      attemptedUpToMutationSeq = Math.max(attemptedUpToMutationSeq, coveredSeq);
      const exitCode = extractShellExitCode(event);
      const exitZero =
        !event.isError && (exitCode === undefined || exitCode === 0);
      if (exitZero) {
        hasPassingVerification = true;
        verifiedUpToMutationSeq = Math.max(verifiedUpToMutationSeq, coveredSeq);
        lastVerificationCommand = summarizeCommand(command);
        for (const [label, seq] of mutatedPaths) {
          if (seq <= verifiedUpToMutationSeq) mutatedPaths.delete(label);
        }
      }
    }
  };

  const checkBeforeSettle = (): string | null => {
    if (
      sawTerminatingStructuredOutput ||
      !hasPassingVerification ||
      mutationSeq <= attemptedUpToMutationSeq ||
      remindedMutationSeq >= mutationSeq ||
      remindersEmitted >= MAX_REMINDERS_PER_PROMPT
    ) {
      return null;
    }
    remindedMutationSeq = mutationSeq;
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
  };

  return {
    reset,
    observeToolCall,
    observeToolResult,
    checkBeforeSettle,
  };
}
