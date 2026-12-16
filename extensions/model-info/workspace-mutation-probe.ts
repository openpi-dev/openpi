import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const IGNORED_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "target",
  "dist",
  "build",
  "__pycache__",
  ".venv",
  "venv",
  ".next",
  ".nuxt",
  ".cache",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".turbo",
  "coverage",
  ".idea",
  ".vscode",
]);

const IGNORED_FILE_RE =
  /(?:^|[\\/])(?:\.DS_Store|Thumbs\.db)$|\.(?:pyc|pyo|o|obj|a|so|dylib|dll|class|log|tmp|swp|swo|lock|pid)$/iu;

const UNICODE_SPACES_RE = /[\u00A0\u2000-\u200B\u202F\u205F\u3000]/gu;

const DEFAULT_MAX_DEPTH = 5;
const DEFAULT_MAX_FILES = 2_000;
const DEFAULT_MAX_SCAN_MS = 8;
const ARTIFACT_OUTPUT_DIRS = new Set(["dist", "build", "out"]);
const ARTIFACT_OUTPUT_FILE_RE =
  /\.(?:js|mjs|cjs|ts|css|map|wasm|json|o|so|a|dylib)$/iu;
const STANDALONE_COMPILED_ARTIFACT_RE = /\.(?:o|so|a|dylib|wasm)$/iu;
const MAX_ARTIFACT_FILES = 150;
const MAX_ARTIFACT_DEPTH = 2;

// Strictly side-effect-free POSIX inspection commands (no `env`, `sed`, `sort`,
// or other commands capable of delegating execution or writing output files).
const READ_ONLY_SINGLE_VERBS = new Set([
  "ls",
  "ll",
  "la",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "stat",
  "file",
  "which",
  "type",
  "whoami",
  "id",
  "uname",
  "date",
  "printenv",
  "echo",
  "printf",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "cut",
  "tr",
  "diff",
  "cmp",
  "md5sum",
  "sha256sum",
  "readlink",
  "realpath",
  "basename",
  "dirname",
  "tree",
  "du",
  "df",
  "ps",
  "nl",
  "true",
  "false",
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "grep",
  "describe",
  "blame",
  "shortlog",
]);

const MUTATING_SHELL_SYNTAX_RE = /(?:>>?|\$\(|`|\btee\b)/u;
const ENV_PREFIX_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/u;

/** Split a single-line POSIX shell command on `&&`, `||`, `;`, `|` outside quotes. Returns `null` on unclosed quotes or background `&`. */
function splitShellSegments(trimmed: string): string[] | null {
  const segments: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < trimmed.length) {
        cur += ch + trimmed[++i]!;
        continue;
      }
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "&" && trimmed[i + 1] === "&") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      i += 1;
      continue;
    }
    if (ch === "|" && trimmed[i + 1] === "|") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    if (ch === "&") return null;
    cur += ch;
  }
  if (quote !== null) return null;
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function tokenizeShellWords(seg: string): string[] | null {
  const words: string[] = [];
  let cur = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        cur += ch;
      }
      inToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        if (i + 1 >= seg.length) return null;
        cur += seg[i + 1]!;
        i += 1;
        inToken = true;
        continue;
      }
      if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      inToken = true;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= seg.length) return null;
      cur += seg[i + 1]!;
      i += 1;
      inToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (inToken) {
        words.push(cur);
        cur = "";
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (quote !== null) return null;
  if (inToken) words.push(cur);
  return words;
}

const FIND_MUTATING_WORDS = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fls",
  "-fprint",
  "-fprint0",
  "-fprintf",
]);

function isReadOnlySegment(rawSeg: string): boolean {
  const seg = rawSeg.trim();
  if (!seg) return true;
  if (MUTATING_SHELL_SYNTAX_RE.test(seg)) return false;
  // Reject leading env assignments (e.g. GIT_EXTERNAL_DIFF=... or LD_PRELOAD=...)
  // since they can invoke arbitrary external helpers even on read-only verbs.
  if (ENV_PREFIX_RE.test(seg)) return false;
  const tokens = tokenizeShellWords(seg);
  if (!tokens || tokens.length === 0) return false;
  const verb = tokens[0]!;
  if (verb === "cd") return true;
  if (verb === "rg") {
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (
        tok === "--pre" ||
        tok.startsWith("--pre=") ||
        tok === "--pre-glob" ||
        tok.startsWith("--pre-glob=")
      ) {
        return false;
      }
    }
    return true;
  }
  if (verb === "tree") {
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (
        tok === "-o" ||
        tok.startsWith("-o") ||
        tok === "--output" ||
        tok.startsWith("--output=")
      ) {
        return false;
      }
    }
    return true;
  }
  if (READ_ONLY_SINGLE_VERBS.has(verb)) return true;
  if (verb === "git") {
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (
        tok === "-c" ||
        tok.startsWith("-c") ||
        tok === "--config-env" ||
        tok.startsWith("--config-env=") ||
        tok === "--output" ||
        tok.startsWith("--output=") ||
        tok === "--ext-diff"
      ) {
        return false;
      }
    }
    let idx = 1;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (tok === "-C" || tok === "--git-dir" || tok === "--work-tree") {
        idx += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        idx += 1;
        continue;
      }
      break;
    }
    const sub = tokens[idx];
    return Boolean(sub && READ_ONLY_GIT_SUBCOMMANDS.has(sub));
  }
  if (verb === "find") {
    return !tokens.some((tok) => FIND_MUTATING_WORDS.has(tok));
  }
  return false;
}

/**
 * Conservative fail-closed predicate: returns `false` ONLY for strictly
 * validated POSIX read-only commands (no PowerShell, no redirections, no
 * command substitutions, no `env`/`sed`/`sort`/output-capable flags).
 */
export function shellCommandMayMutate(
  command: string | undefined,
  toolName: "bash" | "powershell" = "bash",
): boolean {
  if (toolName !== "bash") return true;
  if (typeof command !== "string") return true;
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (trimmed.includes("\n") || MUTATING_SHELL_SYNTAX_RE.test(trimmed)) {
    return true;
  }
  const segments = splitShellSegments(trimmed);
  if (!segments) return true;
  if (segments.length === 0) return false;
  return segments.some((seg) => !isReadOnlySegment(seg));
}

/**
 * Returns true when a shell command contains compound mutation/multi-step
 * structure (`&&`, `;`, `\n`, redirections, heredocs, `tee`, `sed -i`) so
 * verification commands embedded in compound write+test shells never hide
 * workspace mutations.
 */
export function isCompoundShellCommand(command: string | undefined): boolean {
  if (typeof command !== "string") return false;
  const trimmed = command.trim();
  if (!trimmed) return false;
  return (
    trimmed.includes("\n") ||
    trimmed.includes("&&") ||
    trimmed.includes(";") ||
    trimmed.includes("<<") ||
    /(?:^|[^0-9])>>?(?!&)/u.test(trimmed) ||
    /\bsed\s+-[a-zA-Z]*i/u.test(trimmed) ||
    /\btee\b/u.test(trimmed)
  );
}

/**
 * Extracts the contiguous trailing verification `&&`-segments within the FINAL
 * exit-determining `;`/`\n` clause that run AFTER the final potentially
 * mutating segment (and before any trailing strictly read-only segments).
 * Never crosses `;`/`\n` exit-status boundaries and rejects unquoted `|`/`||`/
 * background `&` in the final clause.
 *
 * Examples:
 * - `pytest && python3 generate.py && tsc --noEmit` -> `["tsc --noEmit"]`
 * - `python3 generate.py && bun run check; tsc --noEmit` -> `["tsc --noEmit"]`
 * - `pytest && python3 generate.py` -> `[]`
 */
export function extractTailVerificationSegments(
  command: string | undefined,
  isVerificationSegment: (segment: string) => boolean,
  toolName: "bash" | "powershell" = "bash",
): string[] {
  if (toolName !== "bash" || typeof command !== "string") return [];
  const trimmed = command.trim();
  if (!trimmed) return [];
  // 1. Split sequentially on unquoted `;` and `\n` to isolate the FINAL
  //    exit-determining clause (earlier clauses cannot prove exit 0).
  const sequentialClauses: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < trimmed.length) {
        cur += ch + trimmed[++i]!;
        continue;
      }
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s|;|&/u.test(trimmed[i - 1]!))) {
      const nl = trimmed.indexOf("\n", i);
      if (nl < 0) break;
      i = nl - 1;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      if (cur.trim()) sequentialClauses.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (quote !== null) return [];
  if (cur.trim()) sequentialClauses.push(cur.trim());
  const finalClause = sequentialClauses.at(-1);
  if (!finalClause) return [];

  // 2. Split the final exit-determining clause on `&&` (rejecting unquoted `|`, `||`, or background `&`).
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
    if (ch === "|") return [];
    if (ch === "&" && finalClause[i + 1] === "&") {
      if (seg.trim()) andSegments.push(seg.trim());
      seg = "";
      i += 1;
      continue;
    }
    if (ch === "&") {
      const prev = i > 0 ? finalClause[i - 1] : "";
      if (prev !== ">" && prev !== "<") return [];
    }
    seg += ch;
  }
  if (quote !== null) return [];
  if (seg.trim()) andSegments.push(seg.trim());
  if (andSegments.length === 0) return [];

  // 3. Walk backwards inside the final `&&` chain: skip trailing strictly
  //    read-only segments, then collect contiguous verification segments.
  let idx = andSegments.length - 1;
  while (
    idx >= 0 &&
    !isVerificationSegment(andSegments[idx]!) &&
    !shellCommandMayMutate(andSegments[idx]!, toolName)
  ) {
    idx -= 1;
  }
  const tailVerifications: string[] = [];
  while (idx >= 0 && isVerificationSegment(andSegments[idx]!)) {
    tailVerifications.push(andSegments[idx]!);
    idx -= 1;
  }
  tailVerifications.reverse();
  return tailVerifications;
}

/**
 * Returns true iff the command's final sequential clause ends with a recognized
 * verification command (and no potentially mutating segment runs after it),
 * preventing `pytest && python generate.py` from certifying post-test mutations.
 */
export function isVerificationAtTailOfCompound(
  command: string | undefined,
  isVerificationSegment: (segment: string) => boolean,
  toolName: "bash" | "powershell" = "bash",
): boolean {
  return (
    extractTailVerificationSegments(command, isVerificationSegment, toolName)
      .length > 0
  );
}

interface FileMeta {
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly ino: bigint;
}

interface WorkspaceSnapshot {
  readonly files: Map<string, FileMeta>;
  readonly artifacts: Map<string, FileMeta>;
  /** Directories whose full direct entry list was scanned before any budget stop. */
  readonly coveredDirs: Set<string>;
  /** Directories observed to exist at scan time (even if skipped or partially scanned). */
  readonly seenDirs: Set<string>;
  readonly artifactCoveredDirs: Set<string>;
  readonly artifactSeenDirs: Set<string>;
  readonly complete: boolean;
}

export interface WorkspaceMutationDiff {
  readonly changedPaths: readonly string[];
  readonly createdPaths: readonly string[];
  readonly deletedPaths: readonly string[];
  readonly artifactChangedPaths: readonly string[];
  readonly artifactDeletedPaths: readonly string[];
  readonly coverage: "complete" | "partial";
}

function parentDirOf(relPath: string): string {
  const slash = relPath.lastIndexOf("/");
  return slash < 0 ? "" : relPath.slice(0, slash);
}

/**
 * Returns true iff `snapshot` provably covered the location of `relPath`,
 * meaning its absence from `snapshot.files` proves non-existence (either
 * creation when checking against `prev`, or deletion when checking against
 * `next`, including whole-directory removal under a covered ancestor).
 */
function wasAbsenceCoveredBySnapshot(
  relPath: string,
  snapshot: WorkspaceSnapshot,
): boolean {
  let dir = parentDirOf(relPath);
  while (true) {
    if (snapshot.coveredDirs.has(dir)) return true;
    if (snapshot.seenDirs.has(dir)) return false;
    if (dir === "") return false;
    dir = parentDirOf(dir);
  }
}

function normalizePiInputPath(rawPath: string): string {
  const cleaned = rawPath
    .trim()
    .replace(UNICODE_SPACES_RE, " ")
    .replace(/^@/u, "");
  if (cleaned === "~") return os.homedir();
  if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    return path.join(os.homedir(), cleaned.slice(2));
  }
  return cleaned;
}

function wasArtifactAbsenceCoveredBySnapshot(
  relPath: string,
  snapshot: WorkspaceSnapshot,
): boolean {
  let dir = parentDirOf(relPath);
  while (true) {
    if (snapshot.artifactCoveredDirs.has(dir) || snapshot.coveredDirs.has(dir))
      return true;
    if (snapshot.artifactSeenDirs.has(dir) || snapshot.seenDirs.has(dir))
      return false;
    if (dir === "") return false;
    dir = parentDirOf(dir);
  }
}

function scanArtifactSubtree(
  rootArtifactDir: string,
  rootRelPrefix: string,
  artifacts: Map<string, FileMeta>,
  artifactCoveredDirs: Set<string>,
  artifactSeenDirs: Set<string>,
  deadlineMs: number,
) {
  type ArtItem = {
    readonly dir: string;
    readonly relPrefix: string;
    readonly depth: number;
  };
  const queue: ArtItem[] = [
    { dir: rootArtifactDir, relPrefix: rootRelPrefix, depth: 0 },
  ];
  let head = 0;
  artifactSeenDirs.add(rootRelPrefix);
  while (head < queue.length) {
    if (artifacts.size >= MAX_ARTIFACT_FILES || performance.now() >= deadlineMs)
      break;
    const item = queue[head++]!;
    if (item.depth > MAX_ARTIFACT_DEPTH) continue;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(item.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    let dirComplete = true;
    for (let i = 0; i < dirents.length; i++) {
      if (
        artifacts.size >= MAX_ARTIFACT_FILES ||
        ((i & 15) === 0 && performance.now() >= deadlineMs)
      ) {
        dirComplete = false;
        break;
      }
      const entry = dirents[i]!;
      if (entry.isSymbolicLink()) continue;
      const rel = `${item.relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        artifactSeenDirs.add(rel);
        if (item.depth < MAX_ARTIFACT_DEPTH) {
          queue.push({
            dir: path.join(item.dir, entry.name),
            relPrefix: rel,
            depth: item.depth + 1,
          });
        }
        continue;
      }
      if (!entry.isFile() || !ARTIFACT_OUTPUT_FILE_RE.test(entry.name))
        continue;
      try {
        const st = fs.lstatSync(path.join(item.dir, entry.name), {
          bigint: true,
        });
        if (st.isSymbolicLink() || !st.isFile()) continue;
        artifacts.set(rel, {
          size: st.size,
          mtimeNs: st.mtimeNs,
          ctimeNs: st.ctimeNs,
          ino: st.ino,
        });
      } catch {
        dirComplete = false;
      }
    }
    if (dirComplete) {
      artifactCoveredDirs.add(item.relPrefix);
    }
  }
}

function scanWorkspaceManifest(
  rootDir: string,
  options?: {
    readonly maxDepth?: number;
    readonly maxFiles?: number;
    readonly maxScanMs?: number;
  },
): WorkspaceSnapshot {
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxFiles = options?.maxFiles ?? DEFAULT_MAX_FILES;
  const maxScanMs = options?.maxScanMs ?? DEFAULT_MAX_SCAN_MS;
  const deadlineMs = performance.now() + maxScanMs;
  const files = new Map<string, FileMeta>();
  const artifacts = new Map<string, FileMeta>();
  const coveredDirs = new Set<string>();
  const seenDirs = new Set<string>([""]);
  const artifactCoveredDirs = new Set<string>();
  const artifactSeenDirs = new Set<string>();
  const pendingArtifactDirs: Array<{
    readonly dir: string;
    readonly relPrefix: string;
  }> = [];
  let budgetExhausted = false;
  let skippedSubtrees = false;

  const isOverBudget = () => {
    if (budgetExhausted) return true;
    if (files.size >= maxFiles || performance.now() >= deadlineMs) {
      budgetExhausted = true;
      return true;
    }
    return false;
  };

  const PRIORITY_SOURCE_DIRS = new Set([
    "src",
    "lib",
    "extensions",
    "packages",
    "tests",
    "test",
    "app",
    "web",
    "cmd",
    "pkg",
    "internal",
    "crates",
    "include",
    "scripts",
  ]);

  type QueueItem = {
    readonly dir: string;
    readonly relPrefix: string;
    readonly depth: number;
    readonly priority: boolean;
  };
  const priorityQueue: QueueItem[] = [
    { dir: rootDir, relPrefix: "", depth: 0, priority: false },
  ];
  const normalQueue: QueueItem[] = [];
  let priorityHead = 0;
  let normalHead = 0;

  while (
    priorityHead < priorityQueue.length ||
    normalHead < normalQueue.length
  ) {
    if (isOverBudget()) break;
    const item =
      priorityHead < priorityQueue.length
        ? priorityQueue[priorityHead++]!
        : normalQueue[normalHead++]!;
    const { dir, relPrefix, depth, priority } = item;
    if (depth > maxDepth) {
      skippedSubtrees = true;
      continue;
    }
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      skippedSubtrees = true;
      continue;
    }

    const childDirs: QueueItem[] = [];
    let dirEntriesComplete = true;

    for (let i = 0; i < dirents.length; i++) {
      if ((i & 15) === 0 && isOverBudget()) {
        dirEntriesComplete = false;
        break;
      }
      const entry = dirents[i]!;
      if (entry.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          if (depth <= 2 && ARTIFACT_OUTPUT_DIRS.has(entry.name)) {
            pendingArtifactDirs.push({
              dir: path.join(dir, entry.name),
              relPrefix: rel,
            });
          }
          continue;
        }
        seenDirs.add(rel);
        const childPriority =
          priority || (depth === 0 && PRIORITY_SOURCE_DIRS.has(entry.name));
        childDirs.push({
          dir: path.join(dir, entry.name),
          relPrefix: rel,
          depth: depth + 1,
          priority: childPriority,
        });
        continue;
      }
      if (!entry.isFile()) continue;
      if (IGNORED_FILE_RE.test(rel)) {
        if (
          STANDALONE_COMPILED_ARTIFACT_RE.test(rel) &&
          artifacts.size < MAX_ARTIFACT_FILES
        ) {
          try {
            const st = fs.lstatSync(path.join(dir, entry.name), {
              bigint: true,
            });
            if (!st.isSymbolicLink() && st.isFile()) {
              artifacts.set(rel, {
                size: st.size,
                mtimeNs: st.mtimeNs,
                ctimeNs: st.ctimeNs,
                ino: st.ino,
              });
            }
          } catch {
            // Ignore unreadable compiled output.
          }
        }
        continue;
      }
      if (isOverBudget()) {
        dirEntriesComplete = false;
        break;
      }
      try {
        const st = fs.lstatSync(path.join(dir, entry.name), { bigint: true });
        if (st.isSymbolicLink() || !st.isFile()) continue;
        files.set(rel, {
          size: st.size,
          mtimeNs: st.mtimeNs,
          ctimeNs: st.ctimeNs,
          ino: st.ino,
        });
      } catch {
        skippedSubtrees = true;
        dirEntriesComplete = false;
      }
    }

    if (dirEntriesComplete) {
      coveredDirs.add(relPrefix);
    }

    for (const sub of childDirs) {
      if (sub.priority) {
        priorityQueue.push(sub);
      } else {
        normalQueue.push(sub);
      }
    }
  }
  for (const artDir of pendingArtifactDirs) {
    if (
      artifacts.size >= MAX_ARTIFACT_FILES ||
      performance.now() >= deadlineMs
    ) {
      break;
    }
    scanArtifactSubtree(
      artDir.dir,
      artDir.relPrefix,
      artifacts,
      artifactCoveredDirs,
      artifactSeenDirs,
      deadlineMs,
    );
  }
  return {
    files,
    artifacts,
    coveredDirs,
    seenDirs,
    artifactCoveredDirs,
    artifactSeenDirs,
    complete: !budgetExhausted && !skippedSubtrees,
  };
}

/**
 * Bounded, pure-Node in-process workspace mutation observer for trusted parent
 * sessions. Uses pure `lstatSync` metadata (no file opens, no `git` subprocess,
 * no symlink following), stays zero-cost on strictly read-only bash commands,
 * and only infers creations or deletions inside provably covered directories.
 */
export function createWorkspaceMutationProbe(options?: {
  readonly maxDepth?: number;
  readonly maxFiles?: number;
  readonly maxScanMs?: number;
}) {
  let rootDir: string | null = null;
  let baseline: WorkspaceSnapshot | null = null;

  const reset = () => {
    rootDir = null;
    baseline = null;
  };

  const hasBaselineFor = (cwd: string) =>
    baseline !== null && rootDir === path.resolve(cwd);

  const ensureBaseline = (cwd: string) => {
    const resolved = path.resolve(cwd);
    if (baseline !== null && rootDir === resolved) return;
    rootDir = resolved;
    baseline = scanWorkspaceManifest(resolved, options);
  };

  /** Sync a single known `edit`/`write` path into the baseline in O(1) so shell diffs do not double-count it. */
  const syncKnownPath = (cwd: string, targetPath: string) => {
    if (!baseline || !rootDir) return;
    const resolvedRoot = path.resolve(cwd);
    if (resolvedRoot !== rootDir) return;
    const normalized = normalizePiInputPath(targetPath);
    if (!normalized) return;
    const abs = path.resolve(resolvedRoot, normalized);
    const rel = path.relative(resolvedRoot, abs).split(path.sep).join("/");
    if (!rel || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) {
      return;
    }
    const segments = rel.split("/");
    const inArtifactDir = segments.some(
      (seg, idx) => idx < segments.length - 1 && ARTIFACT_OUTPUT_DIRS.has(seg),
    );
    const isStandaloneArtifact = STANDALONE_COMPILED_ARTIFACT_RE.test(rel);
    if (inArtifactDir || isStandaloneArtifact) {
      try {
        const st = fs.lstatSync(abs, { bigint: true });
        if (!st.isSymbolicLink() && st.isFile()) {
          baseline.artifacts.set(rel, {
            size: st.size,
            mtimeNs: st.mtimeNs,
            ctimeNs: st.ctimeNs,
            ino: st.ino,
          });
          let dir = parentDirOf(rel);
          while (dir) {
            baseline.artifactSeenDirs.add(dir);
            dir = parentDirOf(dir);
          }
        }
      } catch {
        baseline.artifacts.delete(rel);
      }
      return;
    }
    if (IGNORED_FILE_RE.test(rel)) return;
    try {
      const st = fs.lstatSync(abs, { bigint: true });
      if (st.isSymbolicLink() || !st.isFile()) return;
      baseline.files.set(rel, {
        size: st.size,
        mtimeNs: st.mtimeNs,
        ctimeNs: st.ctimeNs,
        ino: st.ino,
      });
      let dir = parentDirOf(rel);
      while (dir) {
        baseline.seenDirs.add(dir);
        dir = parentDirOf(dir);
      }
    } catch {
      baseline.files.delete(rel);
    }
  };

  /** Diff current workspace files against the stored baseline and advance the baseline. */
  const diffAndAdvance = (cwd: string): WorkspaceMutationDiff => {
    const resolved = path.resolve(cwd);
    if (baseline === null || rootDir !== resolved) {
      ensureBaseline(resolved);
      return {
        changedPaths: [],
        createdPaths: [],
        deletedPaths: [],
        artifactChangedPaths: [],
        artifactDeletedPaths: [],
        coverage: baseline?.complete ? "complete" : "partial",
      };
    }
    const prev = baseline;
    const next = scanWorkspaceManifest(resolved, options);
    const changed: string[] = [];
    const created: string[] = [];

    for (const [rel, meta] of next.files) {
      const prevMeta = prev.files.get(rel);
      if (prevMeta) {
        if (
          prevMeta.size !== meta.size ||
          prevMeta.mtimeNs !== meta.mtimeNs ||
          prevMeta.ctimeNs !== meta.ctimeNs ||
          prevMeta.ino !== meta.ino
        ) {
          changed.push(rel);
        }
      } else if (wasAbsenceCoveredBySnapshot(rel, prev)) {
        changed.push(rel);
        created.push(rel);
      }
    }

    const deleted: string[] = [];
    for (const rel of prev.files.keys()) {
      if (!next.files.has(rel) && wasAbsenceCoveredBySnapshot(rel, next)) {
        deleted.push(rel);
      }
    }

    const artifactChanged: string[] = [];
    for (const [rel, meta] of next.artifacts) {
      const prevMeta = prev.artifacts.get(rel);
      if (prevMeta) {
        if (
          prevMeta.size !== meta.size ||
          prevMeta.mtimeNs !== meta.mtimeNs ||
          prevMeta.ctimeNs !== meta.ctimeNs ||
          prevMeta.ino !== meta.ino
        ) {
          artifactChanged.push(rel);
        }
      } else if (wasArtifactAbsenceCoveredBySnapshot(rel, prev)) {
        artifactChanged.push(rel);
      }
    }

    const artifactDeleted: string[] = [];
    for (const rel of prev.artifacts.keys()) {
      if (
        !next.artifacts.has(rel) &&
        wasArtifactAbsenceCoveredBySnapshot(rel, next)
      ) {
        artifactDeleted.push(rel);
      }
    }

    const coverage = prev.complete && next.complete ? "complete" : "partial";
    baseline = next;
    return {
      changedPaths: changed,
      createdPaths: created,
      deletedPaths: deleted,
      artifactChangedPaths: artifactChanged,
      artifactDeletedPaths: artifactDeleted,
      coverage,
    };
  };

  return {
    reset,
    hasBaselineFor,
    ensureBaseline,
    syncKnownPath,
    diffAndAdvance,
  };
}
