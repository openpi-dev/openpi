import * as fs from "node:fs";
import * as path from "node:path";
import {
  type DeliverableCandidate,
  isApplicableDeliverablePath,
  isStructuredDataDeliverablePath,
  probeDeliverableInvariants,
} from "./deliverable-probe.ts";
import {
  analyzeVerificationExecution,
  classifyVerificationKind,
  type VerificationEvidence,
} from "./verification-evidence.ts";
import { sanitizeDisplayName } from "./workspace-map.ts";
import { shellCommandMayMutate } from "./workspace-mutation-probe.ts";

export const STALE_VERIFICATION_CUSTOM_TYPE = "openpi-stale-verification";
const MAX_REMINDERS_PER_PROMPT = 2;

const DOC_ONLY_PATH_RE =
  /(?:^|[\\/])(?:LICENSE|CHANGELOG|NOTICE)(?:\.[a-z0-9]+)?$|\.(?:md|mdx|txt|rst)$/iu;

const CAD_DELIVERABLE_EXT_RE = /\.(?:fcstd|step|stp|stl|obj|glb|gltf)$/iu;
const WEB_VISUAL_DELIVERABLE_EXT_RE = /\.(?:svg|html|htm|tsx|jsx|css)$/iu;
const VISUAL_DELIVERABLE_EXT_RE =
  /\.(?:fcstd|step|stp|stl|obj|glb|gltf|svg|html|htm|tsx|jsx|css)$/iu;

const CAD_RENDERER_BINS = [
  "freecadcmd",
  "freecad",
  "openscad",
  "blender",
] as const;
const WEB_RENDERER_BINS = [
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-stable",
  "playwright",
  "firefox",
  "wkhtmltoimage",
] as const;

function hasAnyExecutableOnPath(
  bins: readonly string[],
  envPath: string | undefined,
): boolean {
  if (!envPath) return false;
  const dirs = envPath.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const bin of bins) {
      try {
        fs.accessSync(path.join(dir, bin), fs.constants.X_OK);
        return true;
      } catch {
        // Not executable in this PATH directory.
      }
    }
  }
  return false;
}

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

const DATA_ONLY_EXT_RE =
  /\.(?:csv|tsv|log|jsonl|parquet|sqlite|db|bin|npy|npz|pt|pth|ckpt|safetensors)$/iu;
const GENERATED_DATA_JSON_PATH_RE =
  /(?:^|[\\/])(?:output|outputs|results?|reports?|artifacts?)[\\/].+\.json$/iu;

interface PendingToolInput {
  readonly toolName: string;
  readonly path?: string;
  readonly command?: string;
  readonly mutationSeqAtStart: number;
}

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

const DERIVED_ARTIFACT_PATH_RE =
  /(?:(?:^|\/)(?:dist|build|out)\/(?:.+)\.(?:js|mjs|cjs|ts|css|map|wasm|json)$|\.(?:o|so|a|dylib|wasm)$)/iu;
const DERIVED_ARTIFACT_EXCLUDED_RE =
  /(?:^|\/)(?:tests?|testing|specs?|__tests__|fixtures?)\/|(?:^|\/)(?:package(?:-lock)?|tsconfig(?:\.[^/]+)?|biome|deno|jsr|composer|manifest)\.json$/iu;
const TEST_ONLY_PATH_RE =
  /(?:^|\/)(?:tests?|testing|specs?|__tests__|fixtures?)\/|\.(?:test|spec)\.[^/]+$/iu;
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

function packageRootOf(relPath: string): string {
  const parts = relPath.split("/");
  if (
    parts.length >= 3 &&
    (parts[0] === "packages" ||
      parts[0] === "apps" ||
      parts[0] === "crates" ||
      parts[0] === "services" ||
      parts[0] === "libs" ||
      parts[0] === "modules")
  ) {
    return `${parts[0]}/${parts[1]}`;
  }
  return "";
}

function isDerivedArtifactPath(rawPath: string | undefined): boolean {
  const clean = normalizeWorkspaceRelPath(rawPath);
  if (!clean || DERIVED_ARTIFACT_EXCLUDED_RE.test(clean)) return false;
  return DERIVED_ARTIFACT_PATH_RE.test(clean);
}

function isCausalSourcePathForArtifacts(rawPath: string | undefined): boolean {
  const clean = normalizeWorkspaceRelPath(rawPath);
  if (!clean) return false;
  if (isDerivedArtifactPath(clean)) return false;
  if (TEST_ONLY_PATH_RE.test(clean)) return false;
  return isL1ExecutableCodeOrConfigPath(clean);
}

export function isWorkspaceScratchFilePath(
  rawPath: string | undefined,
): boolean {
  const clean = normalizeWorkspaceRelPath(rawPath);
  if (!clean) return false;
  const base = path.posix.basename(clean);
  return WORKSPACE_SCRATCH_BASENAME_RE.test(base);
}

interface SafeWorkspaceFile {
  readonly rel: string;
  readonly abs: string;
  readonly mtimeMs: number;
  readonly dev: bigint;
  readonly ino: bigint;
}

/** Fail-closed workspace file metadata probe: rejects escapes, symlinks, and symlinked ancestor swaps. */
function resolveSafeWorkspaceFile(
  cwd: string,
  rawRel: string,
): SafeWorkspaceFile | null {
  const normRel = normalizeWorkspaceRelPath(rawRel);
  if (!normRel) return null;
  try {
    const realCwd = fs.realpathSync(cwd);
    const abs = path.resolve(cwd, normRel);
    const lexRel = path.relative(cwd, abs);
    if (!lexRel || lexRel.startsWith("..") || path.isAbsolute(lexRel)) {
      return null;
    }
    const lst = fs.lstatSync(abs, { bigint: true });
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const realParent = fs.realpathSync(path.dirname(abs));
    if (
      realParent !== realCwd &&
      !realParent.startsWith(`${realCwd}${path.sep}`)
    ) {
      return null;
    }
    const canonicalAbs = path.join(realParent, path.basename(abs));
    const canonicalRel = path
      .relative(realCwd, canonicalAbs)
      .split(path.sep)
      .join("/");
    if (
      !canonicalRel ||
      canonicalRel.startsWith("..") ||
      path.isAbsolute(canonicalRel)
    ) {
      return null;
    }
    return {
      rel: canonicalRel,
      abs: canonicalAbs,
      mtimeMs: Number(lst.mtimeNs) / 1e6,
      dev: lst.dev,
      ino: lst.ino,
    };
  } catch {
    return null;
  }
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
  let sessionArtifactsByRel = new Map<
    string,
    { readonly seq: number; readonly pkgRoot: string }
  >();
  let causalSourceHistory = new Map<
    string,
    { readonly seq: number; readonly pkgRoot: string }
  >();
  let artifactCausalSeq = 0;
  let sessionCreatedScratchRels = new Map<
    string,
    { readonly dev?: bigint; readonly ino?: bigint }
  >();
  let sessionDeliverablesByRel = new Map<string, DeliverableCandidate>();
  let mutatedVisualDeliverables = new Map<string, number>();
  let visualDeliverableMutationSeq = 0;
  let lastImageInspectionSeq = 0;
  let sawAnyImageInspection = false;
  let physicalSettlementRemindersEmitted = 0;
  let failedPostEditExecRemindersEmitted = 0;
  let visionSettleRemindersEmitted = 0;
  let latestPostEditNonVerifFailure: {
    readonly seq: number;
    readonly exitCode: number;
    readonly command: string;
    readonly scopeKey: string;
  } | null = null;
  let lastCallVerification: {
    readonly toolCallId: string;
    readonly mutationSeqAtStart: number;
    readonly scopeKinds: ReadonlySet<ScopeKind>;
    readonly wildcard: boolean;
  } | null = null;

  const reserveDeliverableSlot = (rel: string): boolean => {
    if (
      sessionDeliverablesByRel.has(rel) ||
      sessionDeliverablesByRel.size < 32
    ) {
      return true;
    }
    const incomingStructured = isStructuredDataDeliverablePath(rel);
    // Prefer evicting non-structured entries (.py/generic) so source edits never starve or evict structured data deliverables.
    for (const existingRel of sessionDeliverablesByRel.keys()) {
      if (!isStructuredDataDeliverablePath(existingRel)) {
        sessionDeliverablesByRel.delete(existingRel);
        return true;
      }
    }
    if (!incomingStructured) {
      return false;
    }
    const oldest = sessionDeliverablesByRel.keys().next().value;
    if (oldest !== undefined) sessionDeliverablesByRel.delete(oldest);
    return true;
  };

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
    sessionArtifactsByRel = new Map();
    causalSourceHistory = new Map();
    artifactCausalSeq = 0;
    sessionCreatedScratchRels = new Map();
    sessionDeliverablesByRel = new Map();
    mutatedVisualDeliverables = new Map();
    visualDeliverableMutationSeq = 0;
    lastImageInspectionSeq = 0;
    sawAnyImageInspection = false;
    physicalSettlementRemindersEmitted = 0;
    failedPostEditExecRemindersEmitted = 0;
    visionSettleRemindersEmitted = 0;
    latestPostEditNonVerifFailure = null;
    lastCallVerification = null;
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
      }
      const normRel = normalizeWorkspaceRelPath(targetPath);
      if (
        normRel &&
        !isScratchPath &&
        !isWorkspaceScratchFilePath(normRel) &&
        VISUAL_DELIVERABLE_EXT_RE.test(normRel)
      ) {
        visualDeliverableMutationSeq += 1;
        mutatedVisualDeliverables.set(normRel, visualDeliverableMutationSeq);
      }
      if (
        normRel &&
        !isScratchPath &&
        !isWorkspaceScratchFilePath(normRel) &&
        isApplicableDeliverablePath(normRel, false)
      ) {
        const prev = sessionDeliverablesByRel.get(normRel);
        if (reserveDeliverableSlot(normRel)) {
          sessionDeliverablesByRel.set(normRel, {
            created: prev?.created === true,
            ...(prev?.dev !== undefined ? { dev: prev.dev } : {}),
            ...(prev?.ino !== undefined ? { ino: prev.ino } : {}),
          });
        }
      }
      const isArtifact = normRel !== null && isDerivedArtifactPath(normRel);
      if (isArtifact) {
        artifactCausalSeq += 1;
        sessionArtifactsByRel.set(normRel, {
          seq: artifactCausalSeq,
          pkgRoot: packageRootOf(normRel),
        });
        return;
      }
      if (targetPath !== undefined && !isCodeOrConfigPath(targetPath)) return;
      mutationSeq += 1;
      if (isL1ExecutableCodeOrConfigPath(targetPath)) {
        unexecutedEditMutationSeq = mutationSeq;
        latestExecutableMutationSeq = mutationSeq;
      }
      if (normRel && isCausalSourcePathForArtifacts(normRel)) {
        artifactCausalSeq += 1;
        causalSourceHistory.set(normRel, {
          seq: artifactCausalSeq,
          pkgRoot: packageRootOf(normRel),
        });
      }
      const label = normRel || targetPath?.trim() || event.toolName;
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
          let bumpedArtifactCausalSeq = false;
          for (const p of touched) {
            const trimmed = p.trim();
            mutatedPaths.set(trimmed, mutationSeq);
            pathSeqHistory.set(trimmed, mutationSeq);
            const normTouched = normalizeWorkspaceRelPath(trimmed);
            if (normTouched && isDerivedArtifactPath(normTouched)) {
              if (!bumpedArtifactCausalSeq) {
                artifactCausalSeq += 1;
                bumpedArtifactCausalSeq = true;
              }
              sessionArtifactsByRel.set(normTouched, {
                seq: artifactCausalSeq,
                pkgRoot: packageRootOf(normTouched),
              });
            } else if (
              normTouched &&
              isCausalSourcePathForArtifacts(normTouched)
            ) {
              if (!bumpedArtifactCausalSeq) {
                artifactCausalSeq += 1;
                bumpedArtifactCausalSeq = true;
              }
              causalSourceHistory.set(normTouched, {
                seq: artifactCausalSeq,
                pkgRoot: packageRootOf(normTouched),
              });
            }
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
      const verifClass = classifyVerificationCommand(command);
      // Record confirmed shell execution for non-read-only or recognized verification commands:
      // strictly read-only inspection (`git diff`, `git status`, `ls`, `cat`, `rg`, `head`, `tail`, `wc`)
      // must NOT mark subsequent executable edits as executed/verified!
      if (exitCode !== undefined) {
        sawShellExecution = true;
        if (
          verifClass.isVerification ||
          shellCommandMayMutate(command, event.toolName)
        ) {
          executedUpToMutationSeq = Math.max(
            executedUpToMutationSeq,
            coveredSeq,
          );
          if (exitCode === 0) {
            const scopeKey =
              typeof command === "string"
                ? `${event.toolName}:${command.trim()}`
                : undefined;
            if (
              latestPostEditNonVerifFailure &&
              scopeKey !== undefined &&
              scopeKey === latestPostEditNonVerifFailure.scopeKey &&
              coveredSeq >= latestPostEditNonVerifFailure.seq
            ) {
              latestPostEditNonVerifFailure = null;
            }
          } else if (
            !verifClass.isVerification &&
            typeof command === "string" &&
            latestExecutableMutationSeq > 0 &&
            coveredSeq >= latestExecutableMutationSeq &&
            !isBenignBooleanProbeExit1(
              command,
              event.toolName,
              exitCode,
              extractToolOutputText(event) ?? "",
            )
          ) {
            latestPostEditNonVerifFailure = {
              seq: coveredSeq,
              exitCode,
              command: summarizeCommand(command),
              scopeKey: `${event.toolName}:${command.trim()}`,
            };
          }
        }
        if (isScratchOnlyShellCommand(command)) {
          sawScratchActivity = true;
        }
      }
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
        const scopeInfo = scopeKindsOf(command);
        lastCallVerification = {
          toolCallId: event.toolCallId,
          mutationSeqAtStart: coveredSeq,
          scopeKinds: scopeInfo.kinds,
          wildcard: scopeInfo.wildcard,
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
   * (observed by `WorkspaceMutationProbe`). Pure data/binary artifacts count
   * toward `workspaceMutationCount` without invalidating code verification.
   * Promotes verification freshness ONLY when `withinPassingVerification` is
   * confirmed for THIS exact shell call, no concurrent mutation interleaved,
   * and ONLY for the tail verification scopes that actually ran after the edit.
   */
  const observeShellWorkspaceMutations = (
    changedPaths: readonly string[],
    options?: {
      readonly createdPaths?: readonly string[];
      readonly deletedPaths?: readonly string[];
      readonly artifactChangedPaths?: readonly string[];
      readonly artifactDeletedPaths?: readonly string[];
      readonly cwd?: string;
      readonly withinPassingVerification?: boolean;
      readonly toolCallId?: string;
      readonly tailVerificationSegments?: readonly string[];
    },
  ) => {
    const codeDeliverables: string[] = [];
    const observedArtifacts: string[] = [];
    let totalWorkspaceChanges = 0;
    const createdSet = new Set<string>();
    for (const raw of options?.createdPaths ?? []) {
      const trimmed = normalizeWorkspaceRelPath(raw);
      if (!trimmed) continue;
      createdSet.add(trimmed);
      if (isWorkspaceScratchFilePath(trimmed)) {
        observeSessionCreatedScratchFile(trimmed, options?.cwd);
      } else {
        observeSessionDeliverable(trimmed, {
          created: true,
          cwd: options?.cwd,
        });
      }
    }
    for (const raw of changedPaths) {
      const trimmed = normalizeWorkspaceRelPath(raw);
      if (!trimmed) continue;
      if (SCRATCH_REPRO_PATH_RE.test(trimmed)) continue;
      if (!createdSet.has(trimmed)) {
        observeSessionDeliverable(trimmed, {
          created: false,
          cwd: options?.cwd,
        });
      }
      totalWorkspaceChanges += 1;
      if (isDerivedArtifactPath(trimmed)) {
        observedArtifacts.push(trimmed);
        continue;
      }
      if (DOC_ONLY_PATH_RE.test(trimmed)) continue;
      if (DATA_ONLY_EXT_RE.test(trimmed)) continue;
      if (GENERATED_DATA_JSON_PATH_RE.test(trimmed)) continue;
      codeDeliverables.push(trimmed);
    }
    for (const raw of options?.artifactChangedPaths ?? []) {
      const trimmed = normalizeWorkspaceRelPath(raw);
      if (trimmed && isDerivedArtifactPath(trimmed)) {
        observedArtifacts.push(trimmed);
        observeSessionDeliverable(trimmed, {
          created: false,
          cwd: options?.cwd,
        });
      }
    }
    for (const raw of options?.artifactDeletedPaths ?? []) {
      const trimmed = normalizeWorkspaceRelPath(raw);
      if (trimmed) {
        sessionArtifactsByRel.delete(trimmed);
        sessionDeliverablesByRel.delete(trimmed);
        mutatedVisualDeliverables.delete(trimmed);
      }
    }
    for (const raw of options?.deletedPaths ?? []) {
      const trimmed = normalizeWorkspaceRelPath(raw);
      if (!trimmed) continue;
      sessionArtifactsByRel.delete(trimmed);
      causalSourceHistory.delete(trimmed);
      sessionCreatedScratchRels.delete(trimmed);
      mutatedVisualDeliverables.delete(trimmed);
      sessionDeliverablesByRel.delete(trimmed);
      if (SCRATCH_REPRO_PATH_RE.test(trimmed)) continue;
      totalWorkspaceChanges += 1;
      if (DOC_ONLY_PATH_RE.test(trimmed)) continue;
      if (DATA_ONLY_EXT_RE.test(trimmed)) continue;
      if (GENERATED_DATA_JSON_PATH_RE.test(trimmed)) continue;
      codeDeliverables.push(trimmed);
    }
    if (totalWorkspaceChanges > 0) {
      workspaceMutationCount += totalWorkspaceChanges;
    }
    if (observedArtifacts.length > 0 && codeDeliverables.length === 0) {
      // Pure build/compile step (e.g. `npm run build` updating `dist/`):
      // advance artifact causal sequence WITHOUT touching source-code `mutationSeq`.
      artifactCausalSeq += 1;
      for (const artRel of observedArtifacts) {
        sessionArtifactsByRel.set(artRel, {
          seq: artifactCausalSeq,
          pkgRoot: packageRootOf(artRel),
        });
      }
      return;
    }
    if (codeDeliverables.length === 0) return;
    const seqBeforeShell = mutationSeq;
    mutationSeq += 1;
    const hasArtifactOrCausal =
      observedArtifacts.length > 0 ||
      codeDeliverables.some((rel) => isCausalSourcePathForArtifacts(rel));
    if (hasArtifactOrCausal) {
      artifactCausalSeq += 1;
    }
    for (const artRel of observedArtifacts) {
      sessionArtifactsByRel.set(artRel, {
        seq: artifactCausalSeq,
        pkgRoot: packageRootOf(artRel),
      });
    }
    for (const rel of codeDeliverables) {
      mutatedPaths.set(rel, mutationSeq);
      pathSeqHistory.set(rel, mutationSeq);
      if (isL1ExecutableCodeOrConfigPath(rel)) {
        latestExecutableMutationSeq = mutationSeq;
      }
      if (isCausalSourcePathForArtifacts(rel)) {
        causalSourceHistory.set(rel, {
          seq: artifactCausalSeq,
          pkgRoot: packageRootOf(rel),
        });
      }
    }
    if (
      options?.withinPassingVerification &&
      options.toolCallId !== undefined &&
      lastCallVerification !== null &&
      lastCallVerification.toolCallId === options.toolCallId &&
      lastCallVerification.mutationSeqAtStart === seqBeforeShell
    ) {
      let promotedKinds = lastCallVerification.scopeKinds;
      let promotedWildcard = lastCallVerification.wildcard;
      if (
        options.tailVerificationSegments &&
        options.tailVerificationSegments.length > 0
      ) {
        const tailKinds = new Set<ScopeKind>();
        let tailWildcard = false;
        for (const seg of options.tailVerificationSegments) {
          const info = scopeKindsOf(seg);
          if (info.wildcard) tailWildcard = true;
          for (const k of info.kinds) tailKinds.add(k);
        }
        promotedKinds = tailKinds;
        promotedWildcard = tailWildcard;
      }
      attemptedUpToMutationSeq = Math.max(
        attemptedUpToMutationSeq,
        mutationSeq,
      );
      verifiedUpToMutationSeq = Math.max(verifiedUpToMutationSeq, mutationSeq);
      if (promotedWildcard) {
        wildcardAttemptedSeq = Math.max(wildcardAttemptedSeq, mutationSeq);
      }
      for (const kind of promotedKinds) {
        const scope = scopes.get(kind);
        if (scope && scope.lastOutcome === "passed") {
          scope.attemptedSeq = Math.max(scope.attemptedSeq, mutationSeq);
        }
      }
      for (const [label, seq] of mutatedPaths) {
        if (seq <= verifiedUpToMutationSeq) mutatedPaths.delete(label);
      }
    }
  };

  const observeSessionDeliverable = (
    rawPath: string,
    options?: { readonly created?: boolean; readonly cwd?: string },
  ) => {
    let clean = normalizeWorkspaceRelPath(rawPath);
    if (!clean && options?.cwd) {
      const abs = path.resolve(options.cwd, rawPath.trim().replace(/^@+/u, ""));
      const rel = path.relative(options.cwd, abs).split(path.sep).join("/");
      clean = normalizeWorkspaceRelPath(rel);
    }
    if (!clean || isWorkspaceScratchFilePath(clean)) return;
    if (VISUAL_DELIVERABLE_EXT_RE.test(clean)) {
      visualDeliverableMutationSeq += 1;
      mutatedVisualDeliverables.set(clean, visualDeliverableMutationSeq);
    }
    const isCreated = options?.created === true;
    if (!isApplicableDeliverablePath(clean, isCreated)) return;
    const prev = sessionDeliverablesByRel.get(clean);
    if (!reserveDeliverableSlot(clean)) return;
    if (options?.cwd) {
      const safe = resolveSafeWorkspaceFile(options.cwd, clean);
      if (!safe) return;
      sessionDeliverablesByRel.set(safe.rel, {
        created: prev?.created === true || isCreated,
        dev: safe.dev,
        ino: safe.ino,
      });
    } else {
      sessionDeliverablesByRel.set(clean, {
        created: prev?.created === true || isCreated,
        ...(prev?.dev !== undefined ? { dev: prev.dev } : {}),
        ...(prev?.ino !== undefined ? { ino: prev.ino } : {}),
      });
    }
  };

  const observeSessionCreatedScratchFile = (relPath: string, cwd?: string) => {
    const clean = normalizeWorkspaceRelPath(relPath);
    if (!clean || !isWorkspaceScratchFilePath(clean)) return;
    if (cwd) {
      const safe = resolveSafeWorkspaceFile(cwd, clean);
      if (!safe) return;
      sessionCreatedScratchRels.set(safe.rel, {
        dev: safe.dev,
        ino: safe.ino,
      });
    } else {
      sessionCreatedScratchRels.set(clean, {});
    }
  };

  const observeImageInspection = () => {
    sawAnyImageInspection = true;
    lastImageInspectionSeq = visualDeliverableMutationSeq;
  };

  const checkBeforeSettle = (options?: {
    readonly allowUnexecutedFallback?: boolean;
    readonly allowStaleScopeReminder?: boolean;
    readonly remainingMs?: number | null;
    readonly p75TurnMs?: number | null;
    readonly cwd?: string;
    readonly isProjectTrusted?: boolean;
    readonly modelSupportsImages?: boolean;
    readonly sawImageInspection?: boolean;
    readonly envPath?: string;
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

    const collectPhysicalNotices = (): string[] => {
      if (
        options?.allowUnexecutedFallback === false ||
        options?.isProjectTrusted !== true ||
        !options?.cwd ||
        physicalSettlementRemindersEmitted >= 1
      ) {
        return [];
      }
      const cwd = options.cwd;
      const notices: string[] = [];

      if (sessionArtifactsByRel.size > 0 && causalSourceHistory.size > 0) {
        const resolvedSources: Array<{
          readonly rel: string;
          readonly seq: number;
          readonly pkgRoot: string;
          readonly mtimeMs: number;
        }> = [];
        for (const [srcRel, info] of causalSourceHistory) {
          const safe = resolveSafeWorkspaceFile(cwd, srcRel);
          if (safe) {
            resolvedSources.push({
              rel: safe.rel,
              seq: info.seq,
              pkgRoot: info.pkgRoot,
              mtimeMs: safe.mtimeMs,
            });
          }
        }
        const staleArtifacts: string[] = [];
        const newerSourceSet = new Set<string>();
        if (resolvedSources.length > 0) {
          for (const [artRel, artInfo] of sessionArtifactsByRel) {
            const artSafe = resolveSafeWorkspaceFile(cwd, artRel);
            if (!artSafe) continue;
            let matchedNewerSource = false;
            for (const src of resolvedSources) {
              if (src.seq <= artInfo.seq) continue;
              if (
                artInfo.pkgRoot !== "" &&
                src.pkgRoot !== "" &&
                artInfo.pkgRoot !== src.pkgRoot
              ) {
                continue;
              }
              if (artSafe.mtimeMs + 50 < src.mtimeMs) {
                matchedNewerSource = true;
                newerSourceSet.add(src.rel);
              }
            }
            if (matchedNewerSource) {
              staleArtifacts.push(artSafe.rel);
            }
          }
        }
        if (staleArtifacts.length > 0) {
          const codeLabel =
            newerSourceSet.size > 0
              ? summarizePaths([...newerSourceSet])
              : "source files";
          notices.push(
            `[workspace] Derived artifact(s) (${summarizePaths(staleArtifacts)}) predate later edits to ${codeLabel} and were not regenerated.`,
          );
        }
      }

      if (sessionCreatedScratchRels.size > 0) {
        const lingering: string[] = [];
        for (const [rel, identity] of sessionCreatedScratchRels) {
          const safe = resolveSafeWorkspaceFile(cwd, rel);
          if (!safe) {
            sessionCreatedScratchRels.delete(rel);
            continue;
          }
          if (
            identity.dev !== undefined &&
            identity.ino !== undefined &&
            (safe.dev !== identity.dev || safe.ino !== identity.ino)
          ) {
            sessionCreatedScratchRels.delete(rel);
            continue;
          }
          lingering.push(safe.rel);
        }
        if (lingering.length > 0) {
          notices.push(
            `[workspace] Possible leftover scratch/backup file(s) created during this session remain in workspace: ${summarizePaths(lingering)}.`,
          );
        }
      }

      if (sessionDeliverablesByRel.size > 0) {
        const anomalies = probeDeliverableInvariants(
          cwd,
          sessionDeliverablesByRel,
        );
        if (anomalies.length > 0) {
          notices.push(
            `[workspace] Deliverable invariant issue(s) detected: ${anomalies.join("; ")}.`,
          );
        }
      }

      if (notices.length > 0) {
        physicalSettlementRemindersEmitted += 1;
      }
      return notices;
    };

    const withAggregatedPhysicalFacts = (primaryNotice: string): string => {
      const physicalNotices = collectPhysicalNotices();
      return physicalNotices.length > 0
        ? [primaryNotice, ...physicalNotices].join("\n")
        : primaryNotice;
    };

    // 1. Existing stale-verification reminder (when a recognized test suite passed earlier).
    if (
      hasPassingVerification &&
      mutationSeq > attemptedUpToMutationSeq &&
      remindedMutationSeq < mutationSeq
    ) {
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
      return withAggregatedPhysicalFacts(
        `[verification] ${filesLabel} modified after the last passing check (\`${cmdLabel}\`); current state is unverified. Re-run verification before finishing if these edits affect behavior.`,
      );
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
      return withAggregatedPhysicalFacts(
        `[verification] No command execution was observed after the latest edit to ${filesLabel}. If permitted and behavior-affecting, check the final behavior against the request; otherwise report what remains unverified.`,
      );
    }
    // 2b. Command-agnostic non-zero post-edit execution fact (e.g. `lake`, `coqc`,
    // `g++`, `freecadcmd`, `python3` exited non-zero after edits with no clean run since).
    if (
      options?.allowUnexecutedFallback !== false &&
      failedPostEditExecRemindersEmitted < 1 &&
      latestExecutableMutationSeq > 0 &&
      latestPostEditNonVerifFailure !== null &&
      latestPostEditNonVerifFailure.seq >= latestExecutableMutationSeq &&
      remindedMutationSeq < latestExecutableMutationSeq
    ) {
      remindedMutationSeq = latestExecutableMutationSeq;
      remindersEmitted += 1;
      failedPostEditExecRemindersEmitted += 1;
      const affectedPaths = [...mutatedPaths.entries()]
        .filter(
          ([label, seq]) =>
            seq >= latestExecutableMutationSeq &&
            isL1ExecutableCodeOrConfigPath(label),
        )
        .map(([label]) => label);
      const filesLabel =
        affectedPaths.length > 0
          ? summarizePaths(affectedPaths)
          : "workspace files";
      return withAggregatedPhysicalFacts(
        `[verification] Latest post-edit command (\`${latestPostEditNonVerifFailure.command}\`) exited with code ${latestPostEditNonVerifFailure.exitCode} after editing ${filesLabel}, and no clean run succeeded afterward. Fix or verify before finishing, or report the failure explicitly.`,
      );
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
        return withAggregatedPhysicalFacts(
          `[verification] ${staleLabels} passed earlier but was not re-run after later edits to ${filesLabel}; only ${coveringLabel} ran after them. Re-run it before finishing if those edits can affect it.`,
        );
      }
    }
    const standalonePhysicalNotices = collectPhysicalNotices();
    if (standalonePhysicalNotices.length > 0) {
      remindersEmitted += 1;
      return standalonePhysicalNotices.join("\n");
    }
    // 5. Multimodal Vision-in-the-Loop fact (mutation-relative + renderer-aware):
    // spatial/CAD/visual deliverables were modified without a subsequent image
    // inspection on a vision-capable model AND a matching renderer exists on PATH.
    const staleVisualPaths =
      options?.sawImageInspection === true
        ? []
        : [...mutatedVisualDeliverables.entries()]
            .filter(([, seq]) => seq > lastImageInspectionSeq)
            .map(([p]) => p);
    if (
      options?.allowUnexecutedFallback !== false &&
      options?.modelSupportsImages === true &&
      visionSettleRemindersEmitted < 1 &&
      staleVisualPaths.length > 0
    ) {
      const envPath =
        options.envPath !== undefined ? options.envPath : process.env.PATH;
      const cadPaths = staleVisualPaths.filter((p) =>
        CAD_DELIVERABLE_EXT_RE.test(p),
      );
      const webPaths = staleVisualPaths.filter((p) =>
        WEB_VISUAL_DELIVERABLE_EXT_RE.test(p),
      );
      const inspectable: string[] = [];
      const hasCadRenderer =
        cadPaths.length > 0 &&
        hasAnyExecutableOnPath(CAD_RENDERER_BINS, envPath);
      if (hasCadRenderer) inspectable.push(...cadPaths);
      if (
        webPaths.length > 0 &&
        hasAnyExecutableOnPath(WEB_RENDERER_BINS, envPath)
      ) {
        inspectable.push(...webPaths);
      }
      if (inspectable.length > 0) {
        visionSettleRemindersEmitted += 1;
        remindersEmitted += 1;
        const timingFact = sawAnyImageInspection
          ? "were modified after the last image inspection"
          : "were written and this model supports image input, but 0 rendered images were visually inspected";
        const guidance = hasCadRenderer
          ? "Render orthographic/cross-section views (e.g. +X/+Y/+Z/iso) alongside measured bbox, volume, and solid count, and inspect via read/image() before finishing."
          : "Render screenshots and inspect them via read/image() before finishing.";
        return `[workspace] Spatial/visual deliverable(s) (${summarizePaths(inspectable)}) ${timingFact}. ${guidance}`;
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
    observeSessionCreatedScratchFile,
    observeSessionDeliverable,
    observeImageInspection,
    checkBeforeSettle,
    getDeliverySnapshot,
  };
}
