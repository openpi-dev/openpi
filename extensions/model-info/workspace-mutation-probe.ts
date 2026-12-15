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
const MAX_CHANGED_FILE_LINE_COUNT_BYTES = 128 * 1024;
const MAX_LINE_ESTIMATE_FILES_PER_DIFF = 12;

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
  "env",
  "printenv",
  "echo",
  "printf",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "sort",
  "uniq",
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
  "branch",
  "rev-parse",
  "ls-files",
  "grep",
  "describe",
  "blame",
  "shortlog",
]);

const MUTATING_SHELL_SYNTAX_RE = /(?:>>?|\$\(|`|\btee\b)/u;
const MUTATING_FIND_FLAGS_RE = /-(?:delete|exec|execdir|ok|okdir|fprint)/u;
const ENV_PREFIX_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/u;

/**
 * Conservative fail-closed predicate: returns `false` ONLY when every command
 * segment is provably read-only (no redirections, command substitutions, or
 * mutating verbs), allowing `WorkspaceMutationProbe` to stay O(0) on read-only
 * `bash` exploration while never skipping scans on mutating or compound shells.
 */
export function shellCommandMayMutate(command: string | undefined): boolean {
  if (typeof command !== "string") return true;
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (trimmed.includes("\n") || MUTATING_SHELL_SYNTAX_RE.test(trimmed)) {
    return true;
  }
  // Split conservatively on `&&`, `||`, `;`, `|` outside quotes.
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
    if (ch === "&") return true; // background job / redirection
    cur += ch;
  }
  if (quote !== null) return true;
  if (cur.trim()) segments.push(cur.trim());
  if (segments.length === 0) return false;

  for (const rawSeg of segments) {
    const seg = rawSeg.replace(ENV_PREFIX_RE, "").trim();
    if (!seg) continue;
    const tokens = seg.split(/\s+/u);
    const verb = tokens[0]!;
    if (verb === "cd") continue;
    if (READ_ONLY_SINGLE_VERBS.has(verb)) continue;
    if (verb === "git") {
      // Skip leading `-C <dir>` / `--no-pager` flags to reach the subcommand.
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
      if (sub && READ_ONLY_GIT_SUBCOMMANDS.has(sub)) continue;
      return true;
    }
    if (verb === "find") {
      if (MUTATING_FIND_FLAGS_RE.test(seg)) return true;
      continue;
    }
    if (verb === "sed") {
      // Allow read-only `sed -n '...'` only; reject any `-i` in-place flag.
      if (tokens.some((t) => /^-[a-z]*i/u.test(t) || t === "--in-place")) {
        return true;
      }
      continue;
    }
    return true;
  }
  return false;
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
    /\bsed\s+-[a-z]*i/u.test(trimmed) ||
    /\btee\b/u.test(trimmed)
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
  /** Directories whose full direct entry list was scanned before any budget stop. */
  readonly coveredDirs: Set<string>;
  /** Directories observed to exist at scan time (even if skipped or partially scanned). */
  readonly seenDirs: Set<string>;
  readonly complete: boolean;
}

export interface WorkspaceMutationDiff {
  readonly changedPaths: readonly string[];
  readonly deletedPaths: readonly string[];
  readonly estimatedChangedLines: number;
  readonly coverage: "complete" | "partial";
}

function parentDirOf(relPath: string): string {
  const slash = relPath.lastIndexOf("/");
  return slash < 0 ? "" : relPath.slice(0, slash);
}

function wasAbsenceCoveredByBaseline(
  relPath: string,
  prev: WorkspaceSnapshot,
): boolean {
  let dir = parentDirOf(relPath);
  while (true) {
    if (prev.coveredDirs.has(dir)) return true;
    if (prev.seenDirs.has(dir)) return false;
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

function estimateChangedFileLines(absPath: string, size: bigint): number {
  if (size <= 0n || size > BigInt(MAX_CHANGED_FILE_LINE_COUNT_BYTES)) return 0;
  let fd: number | undefined;
  try {
    const noFollow =
      typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | noFollow);
    const st = fs.fstatSync(fd);
    if (
      !st.isFile() ||
      st.size === 0 ||
      st.size > MAX_CHANGED_FILE_LINE_COUNT_BYTES
    ) {
      return 0;
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    const probeLen = Math.min(offset, 512);
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) return 0; // binary
    }
    let lines = 1;
    for (let i = 0; i < offset; i++) {
      if (buf[i] === 10) lines += 1;
    }
    if (offset > 0 && buf[offset - 1] === 10) lines = Math.max(1, lines - 1);
    return lines;
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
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
  const coveredDirs = new Set<string>();
  const seenDirs = new Set<string>([""]);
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

  const walk = (dir: string, relPrefix: string, depth: number) => {
    if (isOverBudget()) return;
    if (depth > maxDepth) {
      skippedSubtrees = true;
      return;
    }
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      skippedSubtrees = true;
      return;
    }

    const subdirs: Array<{ readonly full: string; readonly rel: string }> = [];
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
        if (IGNORED_DIRS.has(entry.name)) continue;
        seenDirs.add(rel);
        subdirs.push({ full: path.join(dir, entry.name), rel });
        continue;
      }
      if (!entry.isFile()) continue;
      if (IGNORED_FILE_RE.test(rel)) continue;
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
      }
    }

    if (dirEntriesComplete) {
      coveredDirs.add(relPrefix);
    }

    for (const sub of subdirs) {
      if (isOverBudget()) break;
      walk(sub.full, sub.rel, depth + 1);
    }
  };

  walk(rootDir, "", 0);
  return {
    files,
    coveredDirs,
    seenDirs,
    complete: !budgetExhausted && !skippedSubtrees,
  };
}

/**
 * Bounded, pure-Node in-process workspace mutation observer for trusted parent
 * sessions. Detects files created, modified, or deleted by shell commands
 * without spawning `git` or following symlinks, stays zero-cost on read-only
 * commands (`shellCommandMayMutate === false`), and only infers creations or
 * deletions inside provably covered directories.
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
        deletedPaths: [],
        estimatedChangedLines: 0,
        coverage: baseline?.complete ? "complete" : "partial",
      };
    }
    const prev = baseline;
    const next = scanWorkspaceManifest(resolved, options);
    const changed: string[] = [];
    let estimatedChangedLines = 0;
    let lineCountedFiles = 0;

    for (const [rel, meta] of next.files) {
      const prevMeta = prev.files.get(rel);
      let isChanged = false;
      if (prevMeta) {
        if (
          prevMeta.size !== meta.size ||
          prevMeta.mtimeNs !== meta.mtimeNs ||
          prevMeta.ctimeNs !== meta.ctimeNs ||
          prevMeta.ino !== meta.ino
        ) {
          isChanged = true;
        }
      } else if (wasAbsenceCoveredByBaseline(rel, prev)) {
        isChanged = true;
      }
      if (isChanged) {
        changed.push(rel);
        if (lineCountedFiles < MAX_LINE_ESTIMATE_FILES_PER_DIFF) {
          lineCountedFiles += 1;
          estimatedChangedLines += estimateChangedFileLines(
            path.join(resolved, rel),
            meta.size,
          );
        }
      }
    }

    const deleted: string[] = [];
    for (const rel of prev.files.keys()) {
      if (!next.files.has(rel) && next.coveredDirs.has(parentDirOf(rel))) {
        deleted.push(rel);
      }
    }

    const coverage = prev.complete && next.complete ? "complete" : "partial";
    baseline = next;
    return {
      changedPaths: changed,
      deletedPaths: deleted,
      estimatedChangedLines,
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
