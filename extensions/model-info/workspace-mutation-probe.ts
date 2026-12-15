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
  readonly coverage: "complete" | "partial";
}

function parentDirOf(relPath: string): string {
  const slash = relPath.lastIndexOf("/");
  return slash < 0 ? "" : relPath.slice(0, slash);
}

/**
 * Returns true iff the baseline scan provably covered the location of `relPath`,
 * meaning its absence from `prev.files` proves creation rather than an incomplete
 * baseline scan:
 * - Either `parentDirOf(relPath)` itself was completely scanned in `prev`, OR
 * - An ancestor directory of `relPath` did not exist in `prev.seenDirs` while its
 *   immediate parent WAS completely scanned in `prev.coveredDirs` (newly created
 *   subdirectory tree).
 */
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
      // Skip only this over-depth subtree; keep scanning sibling directories.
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
        // File vanished mid-scan; ignore cleanly.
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
 * sessions. Detects files created or modified by shell commands (e.g.
 * `python /tmp/plan.py` generating `/app/output/*.sql`) without spawning `git`
 * or following symlinks, and stays zero-cost when no shell commands run.
 * Partial scans only report creations inside provably covered baseline dirs.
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
      // Record ancestor directories so newly created parent dirs of direct writes
      // are known to exist in the baseline.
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
        coverage: baseline?.complete ? "complete" : "partial",
      };
    }
    const prev = baseline;
    const next = scanWorkspaceManifest(resolved, options);
    const changed: string[] = [];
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
      } else if (wasAbsenceCoveredByBaseline(rel, prev)) {
        changed.push(rel);
      }
    }
    const coverage = prev.complete && next.complete ? "complete" : "partial";
    baseline = next;
    return { changedPaths: changed, coverage };
  };

  return { reset, ensureBaseline, syncKnownPath, diffAndAdvance };
}
