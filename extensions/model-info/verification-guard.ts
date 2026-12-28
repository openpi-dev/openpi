import * as path from "node:path";
import { extractTerminalBashExit } from "../shared/bash-terminal.ts";

const DOC_ONLY_PATH_RE =
  /(?:^|[\\/])(?:LICENSE|CHANGELOG|NOTICE)(?:\.[a-z0-9]+)?$|\.(?:md|mdx|txt|rst)$/iu;

const STANDALONE_BOOLEAN_PROBE_BINS = new Set([
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "diff",
  "cmp",
  "test",
]);
const SHELL_COMPOUND_OR_META_RE = /[;&|<>`$\r\n]/u;
const PROBE_STDERR_ERROR_RE =
  /(?:permission denied|no such file|invalid option|unrecognized option|syntax error|fatal:|error:|usage:)/iu;

export function isBenignBooleanProbeExit1(
  command: string | undefined,
  toolName: string,
  exitCode: number | undefined,
  rawOutput: string,
): boolean {
  if (toolName !== "bash" || exitCode !== 1 || !command) return false;
  const trimmed = command.trim();
  if (!trimmed || SHELL_COMPOUND_OR_META_RE.test(trimmed)) {
    return false;
  }
  const tokens = trimmed.split(/\s+/u);
  const bin = tokens[0];
  if (!bin) return false;
  let isProbe = false;
  if (STANDALONE_BOOLEAN_PROBE_BINS.has(bin)) {
    isProbe = true;
  } else if (bin === "[" && tokens.at(-1) === "]") {
    isProbe = true;
  } else if (bin === "git") {
    const sub = tokens[1];
    if (
      sub === "grep" &&
      !tokens.some((t) => t === "-c" || t.startsWith("--output"))
    ) {
      isProbe = true;
    } else if (
      sub === "diff" &&
      tokens.includes("--quiet") &&
      !tokens.some((t) => t === "-c" || t.startsWith("--output"))
    ) {
      isProbe = true;
    }
  }
  if (!isProbe) return false;
  return !PROBE_STDERR_ERROR_RE.test(rawOutput);
}

const SCRATCH_REPRO_PATH_RE =
  /^(?:\/tmp\/|\/private\/tmp\/|\/var\/tmp\/)|(?:^|[\\/])(?:repro(?:duce)?(?:[_-][^\\/]+)?|tmp[_-][^\\/]+|scratch[_-][^\\/]+)\.[a-z0-9]+$/iu;

const ENV_ASSIGNMENT_PREFIX_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/u;

const ANCHORED_VERIFICATION_SEGMENT_RE =
  /^(?:(?:bun|npm|pnpm|yarn)\s+(?:(?:test|check|typecheck|lint|verify)(?=\s|$)|run\s+(?:test|check|typecheck|lint|verify)(?::\S+)?(?=\s|$))|(?:npx|bunx|pnpm\s+exec|yarn(?:\s+exec)?)\s+(?:vitest|jest|tsc|biome|eslint|playwright|mocha|karma)(?=\s|$)|python(?:3)?\s+(?:-m\s+(?:pytest|mypy|unittest)|(?:\.\/)?tests\/runtests\.py)(?=\s|$)|(?:\.\/)?tests\/runtests\.py(?=\s|$)|(?:uv|poetry)\s+run\s+(?:pytest|mypy|ruff)(?=\s|$)|(?:vitest|jest|pytest|py\.test|eslint|mypy|pyright)(?=\s|$)|ctest(?!(?:\s+\S+)*\s+(?:-N|--show-only)(?=\s|$))(?=\s|$)|cargo\s+(?:test|check|clippy)(?=\s|$)|go\s+(?:test|vet)(?=\s|$)|zig\s+(?:build\s+)?test(?=\s|$)|dotnet\s+test(?!(?:\s+\S+)*\s+(?:--list-tests|-t)(?=\s|$))(?=\s|$)|node\s+(?:[^\n]*\s)?--test(?=\s|$)|tsc(?:\s+[^\n]*)?\s+(?:--noEmit|-p|--build)(?=\s|$)|biome\s+(?:check|lint|ci)(?=\s|$)|ruff\s+check(?=\s|$)|make(?:\s+(?:-(?:C|f)\s+\S+|-j\d*|-s|--silent|-k|--keep-going|-B|--always-make|[A-Za-z_][A-Za-z0-9_]*=\S+))*\s+(?:test|check)(?=\s|$))/u;

const TMP_LOG_REDIRECT_RE =
  /(?:\d?>{1,2}\s*|\btee\s+(?:-a\s+)?)(?:\/(?:private\/)?tmp|\/var\/tmp)\/\S+/gu;
const TMP_EXECUTED_DRIVER_RE =
  /(?:^|(?:&&|\|\||[;\n|])\s*)(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:(?:python(?:3)?|node|bun|sh|bash|zsh|perl|ruby|env)\s+(?:-\S+\s+)*)?(?:\/(?:private\/)?tmp|\/var\/tmp)\/\S+)/u;
const TMP_INTERPRETER_ARG_RE =
  /(?:^|(?:&&|\|\||[;\n|])\s*)(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:python(?:3)?|node|bun|sh|bash|zsh|perl|ruby)\s+(?:-\S+\s+)*(?:\/(?:private\/)?tmp|\/var\/tmp)\/\S+/u;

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
  return extractTerminalBashExit(event.details, event.structuredContent);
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

const DATA_ONLY_EXT_RE =
  /\.(?:csv|tsv|log|jsonl|parquet|sqlite|db|bin|npy|npz|pt|pth|ckpt|safetensors)$/iu;
const GENERATED_DATA_JSON_PATH_RE =
  /(?:^|[\\/])(?:output|outputs|results?|reports?|artifacts?)[\\/].+\.json$/iu;

export function isL1ExecutableCodeOrConfigPath(
  rawPath: string | undefined,
): boolean {
  if (!rawPath || !isCodeOrConfigPath(rawPath)) return false;
  const trimmed = rawPath.trim();
  return (
    !DATA_ONLY_EXT_RE.test(trimmed) &&
    !GENERATED_DATA_JSON_PATH_RE.test(trimmed)
  );
}

const WORKSPACE_SCRATCH_BASENAME_RE =
  /^(?:tmp[_-]|scratch[_-]|debug_repro[_-]|repro[_-]\d)|(?:\.(?:bak|orig|tmp)$|^a\.out$)/iu;

function normalizeWorkspaceRelPath(rawPath: string | undefined): string | null {
  if (!rawPath) return null;
  const cleaned = rawPath.trim().replace(/^@+/u, "").replace(/\\/gu, "/");
  if (!cleaned || cleaned.startsWith("/") || /^[A-Za-z]:/u.test(cleaned)) {
    return null;
  }
  const normalized = path.posix.normalize(cleaned);
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    return null;
  }
  return normalized;
}

export function isWorkspaceScratchFilePath(
  rawPath: string | undefined,
): boolean {
  const clean = normalizeWorkspaceRelPath(rawPath);
  if (!clean) return false;
  const base = path.posix.basename(clean);
  return WORKSPACE_SCRATCH_BASENAME_RE.test(base);
}
