import * as fs from "node:fs";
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

const DEFAULT_MAX_DEPTH = 5;
const DEFAULT_MAX_FILES = 2_000;
const DEFAULT_MAX_SCAN_MS = 8;

interface FileMeta {
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly ino: bigint;
}

export interface WorkspaceMutationDiff {
  readonly changedPaths: readonly string[];
  readonly coverage: "complete" | "partial";
}

function scanWorkspaceManifest(
  rootDir: string,
  options?: {
    readonly maxDepth?: number;
    readonly maxFiles?: number;
    readonly maxScanMs?: number;
  },
): { readonly files: Map<string, FileMeta>; readonly complete: boolean } {
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxFiles = options?.maxFiles ?? DEFAULT_MAX_FILES;
  const maxScanMs = options?.maxScanMs ?? DEFAULT_MAX_SCAN_MS;
  const startedAt = performance.now();
  const files = new Map<string, FileMeta>();
  let complete = true;

  const walk = (dir: string, relPrefix: string, depth: number) => {
    if (!complete || depth > maxDepth) {
      if (depth > maxDepth) complete = false;
      return;
    }
    if (performance.now() - startedAt > maxScanMs) {
      complete = false;
      return;
    }
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      complete = false;
      return;
    }
    for (const entry of dirents) {
      if (entry.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name), rel, depth + 1);
        if (!complete) return;
        continue;
      }
      if (!entry.isFile()) continue;
      if (IGNORED_FILE_RE.test(rel)) continue;
      if (files.size >= maxFiles) {
        complete = false;
        return;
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
  };

  walk(rootDir, "", 0);
  return { files, complete };
}

/**
 * Bounded, pure-Node in-process workspace mutation observer for trusted parent
 * sessions. Detects files created or modified by shell commands (e.g.
 * `python /tmp/plan.py` generating `/app/output/*.sql`) without spawning `git`
 * or following symlinks, and stays O(0) during pure read-only sessions.
 */
export function createWorkspaceMutationProbe(options?: {
  readonly maxDepth?: number;
  readonly maxFiles?: number;
  readonly maxScanMs?: number;
}) {
  let rootDir: string | null = null;
  let baseline: Map<string, FileMeta> | null = null;
  let baselineComplete = false;

  const reset = () => {
    rootDir = null;
    baseline = null;
    baselineComplete = false;
  };

  const ensureBaseline = (cwd: string) => {
    const resolved = path.resolve(cwd);
    if (baseline !== null && rootDir === resolved) return;
    rootDir = resolved;
    const snap = scanWorkspaceManifest(resolved, options);
    baseline = snap.files;
    baselineComplete = snap.complete;
  };

  /** Sync a single known `edit`/`write` path into the baseline in O(1) so shell diffs do not double-count it. */
  const syncKnownPath = (cwd: string, targetPath: string) => {
    if (!baseline || !rootDir) return;
    const resolvedRoot = path.resolve(cwd);
    if (resolvedRoot !== rootDir) return;
    const abs = path.resolve(resolvedRoot, targetPath.replace(/^@+/u, ""));
    const rel = path.relative(resolvedRoot, abs).split(path.sep).join("/");
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return;
    if (IGNORED_FILE_RE.test(rel)) return;
    try {
      const st = fs.lstatSync(abs, { bigint: true });
      if (st.isSymbolicLink() || !st.isFile()) return;
      baseline.set(rel, {
        size: st.size,
        mtimeNs: st.mtimeNs,
        ctimeNs: st.ctimeNs,
        ino: st.ino,
      });
    } catch {
      baseline.delete(rel);
    }
  };

  /** Diff current workspace files against the stored baseline and advance the baseline. */
  const diffAndAdvance = (cwd: string): WorkspaceMutationDiff => {
    const resolved = path.resolve(cwd);
    if (baseline === null || rootDir !== resolved) {
      ensureBaseline(resolved);
      return {
        changedPaths: [],
        coverage: baselineComplete ? "complete" : "partial",
      };
    }
    const next = scanWorkspaceManifest(resolved, options);
    const changed: string[] = [];
    for (const [rel, meta] of next.files) {
      const prev = baseline.get(rel);
      if (
        !prev ||
        prev.size !== meta.size ||
        prev.mtimeNs !== meta.mtimeNs ||
        prev.ctimeNs !== meta.ctimeNs ||
        prev.ino !== meta.ino
      ) {
        changed.push(rel);
      }
    }
    const coverage = baselineComplete && next.complete ? "complete" : "partial";
    baseline = next.files;
    baselineComplete = next.complete;
    return { changedPaths: changed, coverage };
  };

  return { reset, ensureBaseline, syncKnownPath, diffAndAdvance };
}
