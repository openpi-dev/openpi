/**
 * Git worktree & dirty-workspace snapshot isolation for child agents.
 *
 * Parallel children that share one working copy share a git index and a file
 * tree: two agents editing the same file, or staging at the same time, silently
 * clobber each other. A worktree gives each child its own checkout on its own
 * branch, so their edits are separable and the parent decides what to merge or fuse.
 *
 * Design decisions, each forced by measured git behavior:
 *
 * - **Worktrees live under `.git/pi-worktrees/`,** not in the project tree.
 *   Anything inside the working copy shows up as an untracked entry in the
 *   parent's `git status` (verified: `?? .pi/`), which would corrupt the very
 *   signal a coding agent reads to see what it changed. `.git/` is already
 *   outside every status walk, and `git worktree` is perfectly happy there.
 *
 * - **Trust is inherited by path.** Pi resolves project trust by walking
 *   parents (`findNearestTrustEntry`), so a worktree under the repo inherits
 *   the repo's trust decision and the child keeps its project skills and
 *   AGENTS.md. A worktree in `/tmp` would resolve to "untrusted" and silently
 *   strip those, which is why an out-of-repo location is not an option.
 *
 * - **`node_modules` is linked from the PARENT of the checkout, not into it.**
 *   Node resolves `node_modules` by walking ancestor directories, so a link at
 *   `.git/pi-worktrees/node_modules` serves every worktree under it while git
 *   never sees the entry at all.
 *
 * - **`isolation: "snapshot"` captures dirty parent edits (`H -> S`) with zero
 *   side effects.** It runs a fail-closed secret/size/conflict gate in memory
 *   before writing any Git object, copies the parent `.git/index` to a private
 *   ephemeral `GIT_INDEX_FILE` (preserving stat-cache without mutating the
 *   parent index or `HEAD`), deduplicates `(repoToplevel, HEAD, tree_S)` so
 *   parallel snapshot children share the exact baseline `S`, and checks out a
 *   fresh branch at `S`.
 *
 * - **Teardown never uses `--force`.** Before asking Git to remove a checkout,
 *   inspect ignored files and index flags too: Git's ordinary dirty check can
 *   miss the only copy of local work. Unknown inspection results preserve the
 *   checkout; committed work keeps its branch for the parent to inspect.
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** A hung git call must not stall a spawn or a session teardown. */
export const WORKTREE_GIT_TIMEOUT_MS = 10_000;

/** Kept inside `.git/` so the parent's `git status` never sees these. */
export const WORKTREE_DIR_SEGMENTS = ["pi-worktrees"] as const;

/** Branch/directory prefix, so these are recognizable in `git worktree list`. */
export const WORKTREE_NAME_PREFIX = "pi/";

export const SNAPSHOT_MAX_UNTRACKED_FILE_BYTES = 2 * 1024 * 1024;
export const SNAPSHOT_MAX_TRACKED_FILE_BYTES = 8 * 1024 * 1024;
export const SNAPSHOT_MAX_TOTAL_DIRTY_BYTES = 32 * 1024 * 1024;

export interface Worktree {
  /** Absolute path to the isolated checkout root. */
  readonly path: string;
  /** Branch created for this worktree. Survives teardown when productive. */
  readonly branch: string;
  /**
   * Commit the worktree was created at (`HEAD` for `"worktree"`, synthetic `S`
   * for `"snapshot"`). Diffs and teardown measure child changes against THIS.
   */
  readonly baseSha?: string;
  /** Isolation mode used to create the worktree. */
  readonly mode?: "worktree" | "snapshot";
  /** Parent `HEAD` SHA when `mode === "snapshot"` created a synthetic `S`. */
  readonly parentHeadSha?: string;
  /** Relative subdirectory within the checkout when `cwd` was inside a subdir. */
  readonly subdir?: string;
}

export interface WorktreeFailure {
  readonly reason: string;
}

export type WorktreeResult =
  | { readonly ok: true; readonly worktree: Worktree }
  | { readonly ok: false; readonly reason: string };

export interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Spawn/timeout failure rather than a normal numeric Git exit status. */
  readonly exception: boolean;
}

export interface GitBufferResult {
  readonly code: number;
  readonly stdout: Buffer;
  readonly stderr: string;
  readonly exception: boolean;
}

export function runGitBufferWithEnv(
  args: readonly string[],
  cwd: string,
  options: {
    readonly timeoutMs?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly maxBuffer?: number;
    readonly input?: Buffer | string;
  } = {},
): Promise<GitBufferResult> {
  const timeoutMs = options.timeoutMs ?? WORKTREE_GIT_TIMEOUT_MS;
  if (timeoutMs <= 0) {
    return Promise.resolve({
      code: 1,
      stdout: Buffer.alloc(0),
      stderr: "git operation deadline exceeded",
      exception: true,
    });
  }
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      ["-c", "core.fsmonitor=false", ...args],
      {
        cwd,
        encoding: "buffer",
        maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
        timeout: Math.min(timeoutMs, WORKTREE_GIT_TIMEOUT_MS),
        ...(options.env ? { env: options.env } : {}),
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as { code?: unknown }).code === "number"
            ? (error as unknown as { code: number }).code
            : error
              ? 1
              : 0;
        const stderrStr = Buffer.isBuffer(stderr)
          ? stderr.toString("utf8")
          : (stderr ?? "");
        resolve({
          code,
          stdout: Buffer.isBuffer(stdout)
            ? stdout
            : Buffer.from(stdout ?? "", "utf8"),
          stderr: stderrStr || (error ? error.message : ""),
          exception:
            !!error && typeof (error as { code?: unknown }).code !== "number",
        });
      },
    );
    if (options.input !== undefined && child.stdin) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.input);
    }
  });
}

export function runGitWithEnv(
  args: readonly string[],
  cwd: string,
  options: {
    readonly timeoutMs?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly maxBuffer?: number;
    readonly input?: Buffer | string;
  } = {},
): Promise<GitResult> {
  return runGitBufferWithEnv(args, cwd, options).then((res) => ({
    code: res.code,
    stdout: res.stdout.toString("utf8"),
    stderr: res.stderr,
    exception: res.exception,
  }));
}

function runGit(
  args: readonly string[],
  cwd: string,
  timeoutMs = WORKTREE_GIT_TIMEOUT_MS,
): Promise<GitResult> {
  return runGitWithEnv(args, cwd, { timeoutMs });
}

function firstLine(text: string) {
  return text.trim().split("\n")[0]?.trim() ?? "";
}

/**
 * Sanitize a caller-supplied label into one path/ref segment.
 */
export function worktreeSlug(label: string, fallback: string, maxLength = 32) {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, maxLength)
    .replace(/[-.]+$/g, "");
  return slug || fallback;
}

/**
 * Common git dir for `cwd`, or undefined when it is not a repository.
 */
export async function resolveGitCommonDir(cwd: string) {
  const result = await runGit(["rev-parse", "--git-common-dir"], cwd);
  if (result.code !== 0) return undefined;
  const value = firstLine(result.stdout);
  if (!value) return undefined;
  return path.resolve(cwd, value);
}

async function resolveRelativeSubdir(cwd: string): Promise<string | undefined> {
  const top = await runGit(["rev-parse", "--show-toplevel"], cwd);
  if (top.code !== 0) return undefined;
  const topRaw = firstLine(top.stdout);
  if (!topRaw) return undefined;
  try {
    const realTop = fs.realpathSync.native(topRaw);
    const realCwd = fs.realpathSync.native(cwd);
    const rel = path.relative(realTop, realCwd);
    if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
      return undefined;
    }
    return rel;
  } catch {
    return undefined;
  }
}

const SAFE_DOTENV_EXAMPLES =
  /^\.env\.(?:example|sample|template|schema|defaults)$/i;
const SENSITIVE_BASENAME_PATTERN =
  /^(?:\.env(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..+)?|credentials\.json|service[-_]account.*\.json|\.npmrc|\.pypirc|\.netrc)$/i;
const SENSITIVE_EXTENSION_PATTERN = /\.(?:pem|key|p12|pfx|jks|keystore)$/i;

export function isSensitiveUntrackedPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  const base = segments[segments.length - 1] ?? "";
  if (!base) return false;
  if (SAFE_DOTENV_EXAMPLES.test(base)) return false;
  if (SENSITIVE_BASENAME_PATTERN.test(base)) return true;
  if (SENSITIVE_EXTENSION_PATTERN.test(base)) return true;
  return segments.includes(".aws") || segments.includes(".ssh");
}

export function copyIndexPreservingMtime(srcPath: string, dstPath: string) {
  fs.copyFileSync(srcPath, dstPath);
  try {
    const st = fs.statSync(srcPath);
    fs.utimesSync(dstPath, st.atime, st.mtime);
  } catch {
    // Best-effort mtime preservation for Racy-Git stat-cache accuracy.
  }
}

function validatePathInsideRoot(
  repoRoot: string,
  relPath: string,
  maxBytes: number,
):
  | { readonly ok: true; readonly size: number; readonly exists: boolean }
  | { readonly ok: false; readonly reason: string } {
  const absPath = path.resolve(repoRoot, relPath);
  if (absPath !== repoRoot && !absPath.startsWith(`${repoRoot}${path.sep}`)) {
    return { ok: false, reason: `path escapes repository root (${relPath})` };
  }
  let st: fs.Stats;
  try {
    st = fs.lstatSync(absPath);
  } catch {
    // Deleted tracked path in working tree is valid (`size = 0`).
    return { ok: true, size: 0, exists: false };
  }
  if (
    st.isFIFO() ||
    st.isSocket() ||
    st.isBlockDevice() ||
    st.isCharacterDevice()
  ) {
    return {
      ok: false,
      reason: `special device/FIFO file cannot be snapshotted (${relPath})`,
    };
  }
  if (st.isSymbolicLink()) {
    try {
      const target = fs.readlinkSync(absPath);
      const resolvedTarget = path.resolve(path.dirname(absPath), target);
      if (
        resolvedTarget !== repoRoot &&
        !resolvedTarget.startsWith(`${repoRoot}${path.sep}`)
      ) {
        return {
          ok: false,
          reason: `symlink escapes repository root (${relPath})`,
        };
      }
    } catch {
      return {
        ok: false,
        reason: `unreadable symlink in workspace (${relPath})`,
      };
    }
    return { ok: true, size: 0, exists: true };
  }
  if (st.isDirectory()) {
    // Embedded git repository or submodule directory
    return {
      ok: false,
      reason: `nested git repository or directory entry cannot be snapshotted (${relPath})`,
    };
  }
  if (!st.isFile()) {
    return {
      ok: false,
      reason: `unsupported filesystem entry (${relPath})`,
    };
  }
  if (st.size > maxBytes) {
    return {
      ok: false,
      reason: `dirty file "${relPath}" (${Math.round(st.size / 1024)} KiB) exceeds snapshot safety cap (${Math.round(maxBytes / 1024)} KiB)`,
    };
  }
  return { ok: true, size: st.size, exists: true };
}

/**
 * Inspects a repository working tree BEFORE writing any Git objects for a
 * snapshot. Fails closed on conflicts, hidden index flags, dirty submodules,
 * escaping symlinks, FIFOs, oversized dirty files, or untracked credentials.
 */
async function checkSnapshotAdmission(repoRoot: string): Promise<
  | {
      readonly ok: true;
      readonly dirtyTrackedToAdd: readonly string[];
      readonly dirtyTrackedToRemove: readonly string[];
      readonly untrackedPaths: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: string;
    }
> {
  const [indexRes, statusRes] = await Promise.all([
    runGit(["ls-files", "-v", "-z"], repoRoot),
    runGit(
      [
        "--no-optional-locks",
        "status",
        "--porcelain=v2",
        "-z",
        "--untracked-files=all",
      ],
      repoRoot,
    ),
  ]);

  if (indexRes.code !== 0) {
    return {
      ok: false,
      reason: firstLine(indexRes.stderr) || "could not inspect git index flags",
    };
  }
  if (indexRes.stdout && !indexRes.stdout.endsWith("\0")) {
    return { ok: false, reason: "git index inventory is incomplete" };
  }
  for (const entry of indexRes.stdout.split("\0").slice(0, -1)) {
    const flag = entry[0];
    if (flag !== "H") {
      return {
        ok: false,
        reason:
          "workspace index contains assume-unchanged, skip-worktree, or unmerged flags",
      };
    }
  }

  if (statusRes.code !== 0) {
    return {
      ok: false,
      reason: firstLine(statusRes.stderr) || "could not inspect git status",
    };
  }
  if (statusRes.stdout && !statusRes.stdout.endsWith("\0")) {
    return { ok: false, reason: "git status inventory is incomplete" };
  }

  const tokens = statusRes.stdout.split("\0");
  const dirtyTrackedToAdd: string[] = [];
  const dirtyTrackedToRemove: string[] = [];
  const untrackedPaths: string[] = [];
  let totalDirtyBytes = 0;
  let i = 0;
  while (i < tokens.length - 1) {
    const record = tokens[i++]!;
    if (!record) continue;
    const tag = record[0];
    if (tag === "u") {
      return { ok: false, reason: "workspace has unmerged merge conflicts" };
    }
    if (tag === "1" || tag === "2") {
      // Porcelain v2:
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
      const fields = record.split(" ");
      const sub = fields[2] ?? "N...";
      if (sub.startsWith("S") && sub !== "S...") {
        return {
          ok: false,
          reason: "workspace has dirty submodule state",
        };
      }
      const spaceLimit = tag === "2" ? 9 : 8;
      let cursor = 0;
      for (let s = 0; s < spaceLimit; s++) {
        const next = record.indexOf(" ", cursor);
        if (next < 0) break;
        cursor = next + 1;
      }
      const relPath = record.slice(cursor);
      let origPath: string | undefined;
      if (tag === "2") {
        // Consume `<origPath>` token
        origPath = tokens[i++];
      }
      const checked = validatePathInsideRoot(
        repoRoot,
        relPath,
        SNAPSHOT_MAX_TRACKED_FILE_BYTES,
      );
      if (!checked.ok) return checked;
      totalDirtyBytes += checked.size;
      if (checked.exists) {
        dirtyTrackedToAdd.push(relPath);
      } else {
        dirtyTrackedToRemove.push(relPath);
      }
      if (origPath && origPath !== relPath) {
        const origChecked = validatePathInsideRoot(
          repoRoot,
          origPath,
          SNAPSHOT_MAX_TRACKED_FILE_BYTES,
        );
        if (!origChecked.ok) return origChecked;
        if (!origChecked.exists) {
          dirtyTrackedToRemove.push(origPath);
        } else {
          dirtyTrackedToAdd.push(origPath);
        }
      }
    } else if (tag === "?") {
      const relPath = record.slice(2);
      if (relPath.endsWith("/")) {
        return {
          ok: false,
          reason: `untracked nested git repository cannot be snapshotted (${relPath})`,
        };
      }
      if (isSensitiveUntrackedPath(relPath)) {
        return {
          ok: false,
          reason: `refusing to snapshot untracked secret/credential file (${relPath}) into git object store`,
        };
      }
      const checked = validatePathInsideRoot(
        repoRoot,
        relPath,
        SNAPSHOT_MAX_UNTRACKED_FILE_BYTES,
      );
      if (!checked.ok) return checked;
      totalDirtyBytes += checked.size;
      untrackedPaths.push(relPath);
    }
    if (totalDirtyBytes > SNAPSHOT_MAX_TOTAL_DIRTY_BYTES) {
      return {
        ok: false,
        reason: `total dirty workspace payload exceeds ${Math.round(SNAPSHOT_MAX_TOTAL_DIRTY_BYTES / (1024 * 1024))} MiB snapshot cap`,
      };
    }
  }
  return {
    ok: true,
    dirtyTrackedToAdd,
    dirtyTrackedToRemove,
    untrackedPaths,
  };
}

const SNAPSHOT_DEDUPE_CACHE_MAX = 64;
const snapshotDedupeCache = new Map<string, string>();
const snapshotInflight = new Map<string, Promise<string>>();
const sessionRefGitDirs = new Map<string, Set<string>>();

export function recordSessionRefGitDir(
  sessionScope: string | undefined,
  gitCommonDir: string,
) {
  if (!sessionScope || !gitCommonDir) return;
  const scopeSlug = worktreeSlug(sessionScope, "s", 36);
  let set = sessionRefGitDirs.get(scopeSlug);
  if (!set) {
    set = new Set<string>();
    sessionRefGitDirs.set(scopeSlug, set);
  }
  set.add(path.resolve(gitCommonDir));
}

function rememberSnapshotSha(key: string, sha: string) {
  if (snapshotDedupeCache.size >= SNAPSHOT_DEDUPE_CACHE_MAX) {
    const oldest = snapshotDedupeCache.keys().next().value;
    if (oldest !== undefined) snapshotDedupeCache.delete(oldest);
  }
  snapshotDedupeCache.set(key, sha);
}

/**
 * Create an isolated worktree for `cwd`'s repository, branched from HEAD.
 */
export async function createWorktree(options: {
  cwd: string;
  /** Human-ish label (agent title); sanitized into the branch/dir name. */
  label: string;
  /** Disambiguator appended to the slug; must be unique per live worktree. */
  id: string;
  /** Link the repo's node_modules in, so the child can build and test. */
  linkNodeModules?: boolean;
  /** Disable repository git hooks (e.g. post-checkout) when untrusted. */
  disableHooks?: boolean;
}): Promise<WorktreeResult> {
  const resolvedGitDir = await resolveGitCommonDir(options.cwd);
  const gitDir = resolvedGitDir
    ? path.resolve(options.cwd, resolvedGitDir)
    : resolvedGitDir;
  if (!gitDir) {
    return { ok: false, reason: `not a git repository: ${options.cwd}` };
  }

  const name = [
    worktreeSlug(options.label, "agent"),
    worktreeSlug(options.id, "0", 24),
    randomBytes(3).toString("hex"),
  ].join("-");
  const worktreePath = path.join(gitDir, ...WORKTREE_DIR_SEGMENTS, name);
  const branch = `${WORKTREE_NAME_PREFIX}${name}`;

  const [base, subdir] = await Promise.all([
    runGit(["rev-parse", "HEAD"], options.cwd),
    resolveRelativeSubdir(options.cwd),
  ]);
  const baseSha = base.code === 0 ? firstLine(base.stdout) : undefined;

  const hookArgs = options.disableHooks
    ? ["-c", "core.hooksPath=/dev/null"]
    : [];
  const added = await runGit(
    [
      ...hookArgs,
      "worktree",
      "add",
      "--quiet",
      "-b",
      branch,
      worktreePath,
      baseSha ?? "HEAD",
    ],
    options.cwd,
  );
  if (added.code !== 0) {
    return {
      ok: false,
      reason: firstLine(added.stderr) || "git worktree add failed",
    };
  }

  if (options.linkNodeModules !== false) {
    const topRes = await runGit(["rev-parse", "--show-toplevel"], options.cwd);
    const repoRoot =
      topRes.code === 0 && firstLine(topRes.stdout)
        ? firstLine(topRes.stdout)
        : options.cwd;
    linkNodeModules(repoRoot, worktreePath);
  }

  return {
    ok: true,
    worktree: {
      path: worktreePath,
      branch,
      mode: "worktree",
      ...(baseSha ? { baseSha } : {}),
      ...(subdir ? { subdir } : {}),
    },
  };
}

export interface CapturedWorkspaceTree {
  readonly gitDir: string;
  readonly repoRoot: string;
  readonly headSha: string;
  readonly headTreeSha: string;
  readonly treeSha: string;
  readonly worktreesDir: string;
  readonly subdir?: string;
  readonly tempIndexPath?: string;
}

/**
 * Captures the exact dirty working tree (staged + unstaged + safe untracked files)
 * into a Git tree SHA via a private ephemeral `GIT_INDEX_FILE` after passing
 * `checkSnapshotAdmission`, with zero mutation of the real `.git/index` or `HEAD`.
 */
export async function captureWorkspaceSnapshotTree(options: {
  readonly cwd: string;
  readonly retainTempIndex?: boolean;
}): Promise<
  | ({ readonly ok: true } & CapturedWorkspaceTree)
  | { readonly ok: false; readonly reason: string }
> {
  // Single-subprocess rev-parse fast path (falling back to granular errors on unborn HEAD or non-repo).
  const batchRev = await runGit(
    [
      "rev-parse",
      "--git-common-dir",
      "--show-toplevel",
      "--git-path",
      "index",
      "HEAD",
      "HEAD^{tree}",
    ],
    options.cwd,
  );
  let gitDir: string | undefined;
  let repoRoot: string;
  let headSha: string;
  let headTreeSha: string;
  let parentIndexPath: string;
  let subdir: string | undefined;

  const batchLines =
    batchRev.code === 0 ? batchRev.stdout.trim().split(/\r?\n/u) : [];
  if (
    batchRev.code === 0 &&
    batchLines.length === 5 &&
    /^[0-9a-f]{40,64}$/iu.test(batchLines[3]!) &&
    /^[0-9a-f]{40,64}$/iu.test(batchLines[4]!)
  ) {
    gitDir = path.resolve(options.cwd, batchLines[0]!);
    repoRoot = fs.realpathSync.native(batchLines[1]!);
    parentIndexPath = path.resolve(options.cwd, batchLines[2]!);
    headSha = batchLines[3]!;
    headTreeSha = batchLines[4]!;
    try {
      const realCwd = fs.realpathSync.native(options.cwd);
      const rel = path.relative(repoRoot, realCwd);
      if (
        rel &&
        rel !== "." &&
        !rel.startsWith("..") &&
        !path.isAbsolute(rel)
      ) {
        subdir = rel;
      }
    } catch {
      subdir = undefined;
    }
  } else {
    const resolvedGitDir = await resolveGitCommonDir(options.cwd);
    gitDir = resolvedGitDir
      ? path.resolve(options.cwd, resolvedGitDir)
      : undefined;
    if (!gitDir) {
      return { ok: false, reason: `not a git repository: ${options.cwd}` };
    }
    const [topRes, idxRes, headRes, headTreeRes, resolvedSub] =
      await Promise.all([
        runGit(["rev-parse", "--show-toplevel"], options.cwd),
        runGit(["rev-parse", "--git-path", "index"], options.cwd),
        runGit(["rev-parse", "--verify", "HEAD"], options.cwd),
        runGit(["rev-parse", "--verify", "HEAD^{tree}"], options.cwd),
        resolveRelativeSubdir(options.cwd),
      ]);
    if (topRes.code !== 0 || !firstLine(topRes.stdout)) {
      return { ok: false, reason: "could not resolve git repository root" };
    }
    if (headRes.code !== 0 || !firstLine(headRes.stdout)) {
      return {
        ok: false,
        reason: firstLine(headRes.stderr) || "repository has no valid HEAD",
      };
    }
    repoRoot = fs.realpathSync.native(firstLine(topRes.stdout));
    headSha = firstLine(headRes.stdout);
    headTreeSha = headTreeRes.code === 0 ? firstLine(headTreeRes.stdout) : "";
    parentIndexPath =
      idxRes.code === 0 && firstLine(idxRes.stdout)
        ? path.resolve(options.cwd, firstLine(idxRes.stdout))
        : path.join(gitDir, "index");
    subdir = resolvedSub;
  }

  // Phase 1: Fail-closed admission gate BEFORE writing any git objects.
  const admission = await checkSnapshotAdmission(repoRoot);
  if (!admission.ok) {
    return {
      ok: false,
      reason: admission.reason ?? "snapshot safety gate failed",
    };
  }

  const worktreesDir = path.join(gitDir, ...WORKTREE_DIR_SEGMENTS);
  fs.mkdirSync(worktreesDir, { recursive: true });

  const pathsToAdd = [
    ...new Set([...admission.dirtyTrackedToAdd, ...admission.untrackedPaths]),
  ];
  const pathsToRemove = [...new Set(admission.dirtyTrackedToRemove)];

  // Clean workspace fast-path: skip index mutations and write-tree completely!
  if (
    pathsToAdd.length === 0 &&
    pathsToRemove.length === 0 &&
    headTreeSha.length > 0
  ) {
    if (!options.retainTempIndex) {
      return {
        ok: true,
        gitDir,
        repoRoot,
        headSha,
        headTreeSha,
        treeSha: headTreeSha,
        worktreesDir,
        ...(subdir ? { subdir } : {}),
      };
    }
    const cleanTmpIdx = path.join(
      worktreesDir,
      `.tmp-snap-${randomBytes(6).toString("hex")}.idx`,
    );
    if (fs.existsSync(parentIndexPath)) {
      copyIndexPreservingMtime(parentIndexPath, cleanTmpIdx);
    }
    return {
      ok: true,
      gitDir,
      repoRoot,
      headSha,
      headTreeSha,
      treeSha: headTreeSha,
      worktreesDir,
      ...(subdir ? { subdir } : {}),
      tempIndexPath: cleanTmpIdx,
    };
  }

  // Phase 2: Private ephemeral GIT_INDEX_FILE updated via O(|dirty|) `update-index --add --replace`
  // (100% immune to macOS 1-second Racy-Git stat-cache skips!).
  const tmpIndexPath = path.join(
    worktreesDir,
    `.tmp-snap-${randomBytes(6).toString("hex")}.idx`,
  );

  let keepTempIndex = false;
  try {
    if (fs.existsSync(parentIndexPath)) {
      copyIndexPreservingMtime(parentIndexPath, tmpIndexPath);
    }
    const snapEnv = {
      ...process.env,
      GIT_INDEX_FILE: tmpIndexPath,
      GIT_LITERAL_PATHSPECS: "1",
    };
    if (pathsToAdd.length > 0) {
      const addUpdate = await runGitWithEnv(
        ["update-index", "--add", "--replace", "-z", "--stdin"],
        repoRoot,
        {
          env: snapEnv,
          input: `${pathsToAdd.join("\0")}\0`,
        },
      );
      if (addUpdate.code !== 0) {
        return {
          ok: false,
          reason:
            firstLine(addUpdate.stderr) ||
            "git update-index --add failed in ephemeral snapshot",
        };
      }
    }
    if (pathsToRemove.length > 0) {
      const rmUpdate = await runGitWithEnv(
        ["update-index", "--force-remove", "-z", "--stdin"],
        repoRoot,
        {
          env: snapEnv,
          input: `${pathsToRemove.join("\0")}\0`,
        },
      );
      if (rmUpdate.code !== 0) {
        return {
          ok: false,
          reason:
            firstLine(rmUpdate.stderr) ||
            "git update-index --force-remove failed in ephemeral snapshot",
        };
      }
    }
    const written = await runGitWithEnv(["write-tree"], repoRoot, {
      env: snapEnv,
    });
    if (written.code !== 0 || !firstLine(written.stdout)) {
      return {
        ok: false,
        reason: firstLine(written.stderr) || "git write-tree failed",
      };
    }
    const treeSha = firstLine(written.stdout);
    keepTempIndex = Boolean(options.retainTempIndex);
    return {
      ok: true,
      gitDir,
      repoRoot,
      headSha,
      headTreeSha,
      treeSha,
      worktreesDir,
      ...(subdir ? { subdir } : {}),
      ...(keepTempIndex ? { tempIndexPath: tmpIndexPath } : {}),
    };
  } finally {
    if (!keepTempIndex) {
      try {
        fs.rmSync(tmpIndexPath, { force: true });
      } catch {
        // Best-effort temp index removal.
      }
    }
  }
}

export async function checkoutDetachedTrialWorktree(options: {
  readonly repoRoot: string;
  readonly worktreesDir: string;
  readonly treeSha: string;
  readonly parentHeadSha: string;
  readonly label: string;
  readonly subdir?: string;
  readonly disableHooks?: boolean;
  readonly linkNodeModules?: boolean;
}): Promise<
  | {
      readonly ok: true;
      readonly worktreePath: string;
      readonly execCwd: string;
      readonly commitSha: string;
    }
  | { readonly ok: false; readonly reason: string }
> {
  const committed = await runGit(
    [
      "-c",
      "user.name=OpenPI",
      "-c",
      "user.email=openpi@local",
      "commit-tree",
      options.treeSha,
      "-p",
      options.parentHeadSha,
      "-m",
      "openpi: counterfactual trial",
    ],
    options.repoRoot,
  );
  if (committed.code !== 0 || !firstLine(committed.stdout)) {
    return {
      ok: false,
      reason:
        firstLine(committed.stderr) ||
        "git commit-tree failed for trial checkout",
    };
  }
  const commitSha = firstLine(committed.stdout);
  const name = `trial-${worktreeSlug(options.label, "sa", 20)}-${randomBytes(4).toString("hex")}`;
  const worktreePath = path.join(options.worktreesDir, name);
  const hookArgs = options.disableHooks
    ? ["-c", "core.hooksPath=/dev/null"]
    : [];
  const added = await runGit(
    [
      ...hookArgs,
      "worktree",
      "add",
      "--quiet",
      "--detach",
      worktreePath,
      commitSha,
    ],
    options.repoRoot,
  );
  if (added.code !== 0) {
    return {
      ok: false,
      reason: firstLine(added.stderr) || "git worktree add failed for trial",
    };
  }
  let execCwd = worktreePath;
  if (options.subdir) {
    const candidateCwd = path.join(worktreePath, options.subdir);
    let validSubdir = false;
    try {
      const realWt = fs.realpathSync.native(worktreePath);
      const realExec = fs.realpathSync.native(candidateCwd);
      if (
        (realExec === realWt || realExec.startsWith(`${realWt}${path.sep}`)) &&
        fs.statSync(realExec).isDirectory()
      ) {
        execCwd = realExec;
        validSubdir = true;
      }
    } catch {
      validSubdir = false;
    }
    if (!validSubdir) {
      await cleanupEphemeralTrialWorktree(options.repoRoot, worktreePath);
      return {
        ok: false,
        reason: `trial subdirectory "${options.subdir}" is missing or escapes the trial worktree`,
      };
    }
  }
  if (options.linkNodeModules !== false) {
    linkNodeModules(options.repoRoot, worktreePath);
  }
  return { ok: true, worktreePath, execCwd, commitSha };
}

export async function cleanupEphemeralTrialWorktree(
  repoRoot: string,
  worktreePath: string,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly reason: string }
> {
  const baseName = path.basename(worktreePath);
  if (!baseName.startsWith("trial-")) {
    return {
      ok: false,
      reason: `refusing to force-remove non-trial path ${worktreePath}`,
    };
  }
  const removed = await runGit(
    ["worktree", "remove", "--force", worktreePath],
    repoRoot,
    10_000,
  );
  if (removed.code !== 0) {
    return {
      ok: false,
      reason: firstLine(removed.stderr) || "git worktree remove --force failed",
    };
  }
  return { ok: true };
}

/**
 * Create an isolated snapshot worktree capturing the parent's exact dirty
 * working tree (staged + unstaged + safe untracked files) into synthetic commit
 * `S` with zero mutation of the parent `.git/index`, `HEAD`, or `git status`.
 */
export async function createSnapshotWorktree(options: {
  cwd: string;
  label: string;
  id: string;
  sessionScope?: string;
  linkNodeModules?: boolean;
  disableHooks?: boolean;
}): Promise<WorktreeResult> {
  const captured = await captureWorkspaceSnapshotTree({ cwd: options.cwd });
  if (!captured.ok) {
    return { ok: false, reason: captured.reason };
  }
  const {
    gitDir,
    repoRoot,
    headSha,
    headTreeSha,
    treeSha,
    worktreesDir,
    subdir,
  } = captured;

  // Phase 3: Deduplicate (including concurrent in-flight callers) or synthesize `S = commit-tree <treeSha> -p <headSha>`.
  let snapshotSha = headSha;
  if (treeSha !== headTreeSha) {
    const dedupeKey = `${repoRoot}:${headSha}:${treeSha}`;
    let pending = snapshotInflight.get(dedupeKey);
    if (!pending) {
      pending = (async () => {
        const cachedSha = snapshotDedupeCache.get(dedupeKey);
        if (cachedSha) {
          const verify = await runGit(
            ["cat-file", "-e", `${cachedSha}^{commit}`],
            repoRoot,
          );
          if (verify.code === 0) {
            return cachedSha;
          }
        }
        const committed = await runGit(
          [
            "-c",
            "user.name=OpenPI",
            "-c",
            "user.email=openpi@local",
            "commit-tree",
            treeSha,
            "-p",
            headSha,
            "-m",
            "openpi: dirty-workspace snapshot",
          ],
          repoRoot,
        );
        if (committed.code !== 0 || !firstLine(committed.stdout)) {
          throw new Error(
            firstLine(committed.stderr) || "git commit-tree failed",
          );
        }
        const sha = firstLine(committed.stdout);
        rememberSnapshotSha(dedupeKey, sha);
        return sha;
      })();
      snapshotInflight.set(dedupeKey, pending);
    }
    try {
      snapshotSha = await pending;
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (snapshotInflight.get(dedupeKey) === pending) {
        snapshotInflight.delete(dedupeKey);
      }
    }

    recordSessionRefGitDir(options.sessionScope, gitDir);
  }

  // Phase 4: Checkout isolated worktree at `snapshotSha` (in parallel with snapshot ref pin).
  const name = [
    "snap",
    worktreeSlug(options.label, "agent", 24),
    worktreeSlug(options.id, "0", 16),
    randomBytes(3).toString("hex"),
  ].join("-");
  const worktreePath = path.join(worktreesDir, name);
  const branch = `${WORKTREE_NAME_PREFIX}${name}`;

  const hookArgs = options.disableHooks
    ? ["-c", "core.hooksPath=/dev/null"]
    : [];
  const scopeSlug = worktreeSlug(options.sessionScope ?? "session", "s", 36);
  const [added] = await Promise.all([
    runGit(
      [
        ...hookArgs,
        "worktree",
        "add",
        "--quiet",
        "-b",
        branch,
        worktreePath,
        snapshotSha,
      ],
      repoRoot,
    ),
    ...(treeSha !== headTreeSha
      ? [
          runGit(
            [
              "update-ref",
              `refs/openpi/snapshots/${scopeSlug}/${snapshotSha.slice(0, 12)}`,
              snapshotSha,
            ],
            repoRoot,
          ),
        ]
      : []),
  ]);
  if (added.code !== 0) {
    return {
      ok: false,
      reason: firstLine(added.stderr) || "git worktree add failed for snapshot",
    };
  }

  if (options.linkNodeModules !== false) {
    linkNodeModules(repoRoot, worktreePath);
  }

  return {
    ok: true,
    worktree: {
      path: worktreePath,
      branch,
      baseSha: snapshotSha,
      parentHeadSha: headSha,
      mode: "snapshot",
      ...(subdir ? { subdir } : {}),
    },
  };
}

/**
 * Best-effort cleanup of session-scoped temporary snapshot & handoff anchor refs.
 */
export async function cleanupSessionSnapshotRefs(
  cwd: string,
  sessionScope: string | undefined,
) {
  if (!sessionScope) return;
  const scopeSlug = worktreeSlug(sessionScope, "s", 36);
  const targets = new Set<string>();
  if (cwd && fs.existsSync(cwd)) {
    targets.add(cwd);
  }
  const recorded = sessionRefGitDirs.get(scopeSlug);
  if (recorded) {
    for (const gitDir of recorded) {
      if (fs.existsSync(gitDir)) targets.add(gitDir);
    }
    sessionRefGitDirs.delete(scopeSlug);
  }
  for (const target of targets) {
    for (const namespace of ["snapshots", "handoffs"] as const) {
      const prefix = `refs/openpi/${namespace}/${scopeSlug}/`;
      const listed = await runGit(
        ["for-each-ref", "--format=%(refname)", prefix],
        target,
        3_000,
      );
      if (listed.code !== 0 || !listed.stdout.trim()) continue;
      for (const ref of listed.stdout.split("\n").map((l) => l.trim())) {
        if (!ref.startsWith(prefix)) continue;
        await runGit(["update-ref", "-d", ref], target, 2_000);
      }
    }
  }
}

function linkNodeModules(repoCwd: string, worktreePath: string) {
  const source = path.join(repoCwd, "node_modules");
  const target = path.join(path.dirname(worktreePath), "node_modules");
  try {
    if (!fs.existsSync(source)) return;
    if (
      fs.existsSync(target) ||
      fs.lstatSync(target, { throwIfNoEntry: false })
    )
      return;
    fs.symlinkSync(source, target, "junction");
  } catch {
    // The worktree is still usable for reading and editing without deps.
  }
}

export interface WorktreeCleanup {
  /** True when the worktree directory is gone. */
  readonly removed: boolean;
  /** True when the branch was deleted too, because it held no commits. */
  readonly branchDeleted: boolean;
  /** Why it was kept, or why a final cleanup step failed. */
  readonly reason?: string;
  /** Branch observed in the checkout, or the branch created for it. */
  readonly branch: string;
  /** Creation-time baseline used to judge whether the child committed work. */
  readonly baseSha?: string;
  /** HEAD observed before cleanup. */
  readonly headSha?: string;
  /** Commits reachable from HEAD but not from baseSha. */
  readonly commits?: number;
  readonly detached: boolean;
  readonly dirty?: boolean;
  readonly untracked?: boolean;
  readonly ignored?: boolean;
}

export function formatWorktreeCleanupWarning(
  cleanup: WorktreeCleanup,
  path: string,
): string | undefined {
  if (cleanup.removed && cleanup.branchDeleted) return undefined;
  const location = cleanup.removed
    ? `branch ${cleanup.branch} remains`
    : `checkout was not confirmed removed; inspect ${path}`;
  return cleanup.reason ? `${cleanup.reason}; ${location}` : location;
}

export interface WorktreeCommitCount {
  readonly ok: boolean;
  readonly count?: number;
  readonly reason?: string;
}

/**
 * Reclaim a worktree, keeping anything the child actually produced.
 */
export async function reclaimWorktree(
  repoCwd: string,
  worktree: Worktree,
  options: { timeoutMs?: number } = {},
): Promise<WorktreeCleanup> {
  const deadline = Date.now() + (options.timeoutMs ?? WORKTREE_GIT_TIMEOUT_MS);
  const run = (args: readonly string[]) =>
    runGit(args, repoCwd, deadline - Date.now());
  const base = {
    removed: false,
    branchDeleted: false,
    branch: worktree.branch,
    ...(worktree.baseSha ? { baseSha: worktree.baseSha } : {}),
    detached: false,
  };
  const preserve = (
    reason: string,
    observed: Partial<WorktreeCleanup> = {},
  ): WorktreeCleanup => ({ ...base, ...observed, reason });

  const head = await run([
    "-C",
    worktree.path,
    "rev-parse",
    "--verify",
    "HEAD",
  ]);
  const headSha = head.code === 0 ? firstLine(head.stdout) : "";
  if (!headSha) {
    return preserve(
      firstLine(head.stderr) || "could not inspect worktree HEAD",
    );
  }

  const symbolic = await run([
    "-C",
    worktree.path,
    "symbolic-ref",
    "--quiet",
    "--short",
    "HEAD",
  ]);
  if (symbolic.code !== 0 && (symbolic.code !== 1 || symbolic.exception)) {
    return preserve(
      firstLine(symbolic.stderr) || "could not inspect worktree branch",
      { headSha },
    );
  }
  const headBranch = symbolic.code === 0 ? firstLine(symbolic.stdout) : "";
  const detached = !headBranch;
  const branch = headBranch || worktree.branch;
  const observed = { branch, headSha, detached };

  const index = await run(["-C", worktree.path, "ls-files", "-v", "-z"]);
  if (index.code !== 0) {
    return preserve(
      `could not inspect worktree index: ${firstLine(index.stderr) || "git ls-files failed"}`,
      observed,
    );
  }
  if (index.stdout && !index.stdout.endsWith("\0")) {
    return preserve("worktree index inventory is incomplete", observed);
  }
  for (const entry of index.stdout.split("\0").slice(0, -1)) {
    if (!/^[HSMRCK?hsmrck] [\s\S]+$/.test(entry)) {
      return preserve(
        "worktree index inventory has an unknown format",
        observed,
      );
    }
    const flag = entry[0]!;
    if (flag === "S" || flag === flag.toLowerCase()) {
      return preserve(
        "worktree index flags (assume-unchanged or skip-worktree) may hide local changes",
        observed,
      );
    }
    if (flag !== "H") {
      return preserve("worktree index contains non-clean entries", observed);
    }
  }

  const status = await run([
    "--no-optional-locks",
    "-C",
    worktree.path,
    "status",
    "--porcelain=v1",
    "--untracked-files=normal",
  ]);
  if (status.code !== 0) {
    return preserve(
      firstLine(status.stderr) || "could not inspect worktree status",
      observed,
    );
  }
  const statusLines = status.stdout.split("\n").filter(Boolean);
  const untracked = statusLines.some((line) => line.startsWith("??"));
  const dirty = statusLines.length > 0;

  const ignoredFiles = await run([
    "-C",
    worktree.path,
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
    "--no-empty-directory",
    "-z",
  ]);
  if (ignoredFiles.code !== 0) {
    return preserve(
      firstLine(ignoredFiles.stderr) || "could not inspect ignored files",
      { ...observed, dirty, untracked },
    );
  }
  const ignored = ignoredFiles.stdout.length > 0;

  if (!worktree.baseSha) {
    return preserve("worktree creation baseline is unknown", {
      ...observed,
      dirty,
      untracked,
      ignored,
    });
  }
  const mergeBase = await run(["merge-base", worktree.baseSha, headSha]);
  if (mergeBase.code !== 0) {
    return preserve(
      firstLine(mergeBase.stderr) || "could not compare HEAD with its baseline",
      { ...observed, dirty, untracked, ignored },
    );
  }
  if (firstLine(mergeBase.stdout) !== worktree.baseSha) {
    return preserve("worktree HEAD no longer descends from its baseline", {
      ...observed,
      dirty,
      untracked,
      ignored,
    });
  }
  const commitCount = await worktreeCommitCount(
    repoCwd,
    headSha,
    worktree.baseSha,
    deadline - Date.now(),
  );
  if (!commitCount.ok || commitCount.count === undefined) {
    return preserve(
      commitCount.reason ?? "could not inspect worktree commits",
      {
        ...observed,
        dirty,
        untracked,
        ignored,
      },
    );
  }
  const inspected = {
    ...observed,
    commits: commitCount.count,
    dirty,
    untracked,
    ignored,
  };

  if (dirty || ignored) {
    const contents = [
      dirty ? "modified or untracked files" : undefined,
      ignored ? "ignored files" : undefined,
    ].filter(Boolean);
    return preserve(`worktree contains ${contents.join(" and ")}`, inspected);
  }
  if (detached) {
    return preserve(
      commitCount.count > 0
        ? "detached HEAD contains commits not reachable from its base"
        : "worktree HEAD is detached",
      {
        ...inspected,
        branch: worktree.branch,
      },
    );
  }

  const removed = await run(["worktree", "remove", worktree.path]);
  if (removed.code !== 0) {
    return preserve(
      firstLine(removed.stderr) || "git declined to remove the worktree",
      inspected,
    );
  }
  if (commitCount.count > 0 || branch !== worktree.branch) {
    return { ...base, ...inspected, removed: true };
  }

  const deleted = await run(["branch", "-D", worktree.branch]);
  return {
    ...base,
    ...inspected,
    removed: true,
    branchDeleted: deleted.code === 0,
    ...(deleted.code === 0
      ? {}
      : {
          reason: firstLine(deleted.stderr) || "could not delete empty branch",
        }),
  };
}

/** Commits on `head` that the immutable creation `base` does not have. */
export async function worktreeCommitCount(
  repoCwd: string,
  head: string,
  base: string,
  timeoutMs = WORKTREE_GIT_TIMEOUT_MS,
): Promise<WorktreeCommitCount> {
  const result = await runGit(
    ["rev-list", "--count", `${base}..${head}`],
    repoCwd,
    timeoutMs,
  );
  if (result.code !== 0) {
    return {
      ok: false,
      reason: firstLine(result.stderr) || "git rev-list failed",
    };
  }
  const count = Number.parseInt(firstLine(result.stdout), 10);
  if (!Number.isFinite(count) || count < 0) {
    return { ok: false, reason: "git rev-list returned an invalid count" };
  }
  return { ok: true, count };
}
