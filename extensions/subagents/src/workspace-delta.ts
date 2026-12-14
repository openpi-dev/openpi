import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { sanitizeTerminalText } from "../../shared/terminal-text.ts";
import {
  isSensitiveUntrackedPath,
  runGitWithEnv,
} from "../../shared/worktree.ts";

export const MAX_WORKSPACE_DELTA_CHARS = 380;
const MAX_OBSERVED_FILES = 128;
const MAX_FINGERPRINTED_DIRTY_FILES = 256;
const MAX_HASH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_HASH_BYTES = 16 * 1024 * 1024;
const WORKSPACE_DELTA_GIT_TIMEOUT_MS = 1_500;

const HIGH_SIGNAL_CONTRACT_FILES = new Set([
  "AGENTS.md",
  "CLAUDE.md",
  "package.json",
  "tsconfig.json",
  "Cargo.toml",
  "pyproject.toml",
  "go.mod",
]);

export interface WorkspaceCheckpoint {
  readonly generation: number;
  readonly isGitRepo: boolean;
  readonly repoRoot: string;
  readonly headSha?: string;
  readonly dirtyDigests: ReadonlyMap<string, string>;
  readonly partial: boolean;
}

export interface ChildObservationLedger {
  readonly observedDigests: Map<string, string>;
  lastCheckoutDigests?: ReadonlyMap<string, string>;
  readonly localChangedPaths: Set<string>;
  observationPartial: boolean;
}

export function createChildObservationLedger(): ChildObservationLedger {
  return {
    observedDigests: new Map(),
    localChangedPaths: new Set(),
    observationPartial: false,
  };
}

function firstLine(text: string): string {
  return text.split("\n")[0]?.trim() ?? "";
}

function toSafeRepoRelPath(
  rootDir: string,
  candidatePath: string,
): string | null {
  try {
    const clean = candidatePath.replace(/^@+/u, "").trim();
    if (!clean) return null;
    const realRoot = fs.realpathSync.native(rootDir);
    const abs = path.resolve(realRoot, clean);
    if (abs !== realRoot && !abs.startsWith(`${realRoot}${path.sep}`)) {
      return null;
    }
    const parentReal = fs.existsSync(path.dirname(abs))
      ? fs.realpathSync.native(path.dirname(abs))
      : realRoot;
    if (
      parentReal !== realRoot &&
      !parentReal.startsWith(`${realRoot}${path.sep}`)
    ) {
      return null;
    }
    const rel = path.relative(realRoot, abs).replace(/\\/g, "/");
    if (
      !rel ||
      rel === "." ||
      rel.startsWith("..") ||
      isSensitiveUntrackedPath(rel)
    ) {
      return null;
    }
    return rel;
  } catch {
    return null;
  }
}

export function fingerprintWorkspaceFile(
  rootDir: string,
  relPath: string,
  budget?: { usedBytes: number },
): string | null {
  if (isSensitiveUntrackedPath(relPath)) return null;
  const abs = path.resolve(rootDir, relPath);
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!st) return "absent";
  if (st.isSymbolicLink()) {
    try {
      const target = fs.readlinkSync(abs);
      const hash = createHash("sha256")
        .update(target, "utf8")
        .digest("hex")
        .slice(0, 16);
      return `symlink:${hash}`;
    } catch {
      return null;
    }
  }
  if (!st.isFile()) return null;
  if (st.size > MAX_HASH_FILE_BYTES) {
    return `oversized:${st.size}:${Math.trunc(st.mtimeMs)}`;
  }
  if (budget && budget.usedBytes + st.size > MAX_TOTAL_HASH_BYTES) {
    return `budget:${st.size}:${Math.trunc(st.mtimeMs)}`;
  }
  try {
    const buf = fs.readFileSync(abs);
    if (budget) budget.usedBytes += buf.byteLength;
    const hash = createHash("sha256").update(buf).digest("hex").slice(0, 24);
    return `file:${st.mode & 0o777}:${hash}`;
  } catch {
    return null;
  }
}

function findNearestGitRoot(startDir: string): string | null {
  let cur: string;
  try {
    cur = fs.realpathSync.native(startDir);
  } catch {
    return null;
  }
  for (let depth = 0; depth < 64; depth++) {
    try {
      if (fs.existsSync(path.join(cur, ".git"))) return cur;
    } catch {
      return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function recordChildToolFileObservation(options: {
  readonly ledger: ChildObservationLedger;
  readonly checkoutRoot: string;
  readonly toolCwd?: string;
  readonly toolName: string;
  readonly rawPath?: string;
}): void {
  const { ledger, checkoutRoot, toolCwd, toolName, rawPath } = options;
  if (
    toolName === "bash" ||
    toolName === "powershell" ||
    toolName === "codemode" ||
    toolName === "grep" ||
    toolName === "find" ||
    toolName === "ls"
  ) {
    ledger.observationPartial = true;
    return;
  }
  if (
    (toolName !== "read" && toolName !== "edit" && toolName !== "write") ||
    typeof rawPath !== "string"
  ) {
    return;
  }
  const effectiveRoot = findNearestGitRoot(checkoutRoot) ?? checkoutRoot;
  let candidatePath = rawPath;
  if (toolCwd && toolCwd !== effectiveRoot) {
    try {
      const clean = rawPath.replace(/^@+/u, "").trim();
      if (clean) {
        const realToolCwd = fs.realpathSync.native(toolCwd);
        candidatePath = path.resolve(realToolCwd, clean);
      }
    } catch {
      candidatePath = rawPath;
    }
  }
  const rel = toSafeRepoRelPath(effectiveRoot, candidatePath);
  if (!rel) return;
  if (
    !ledger.observedDigests.has(rel) &&
    ledger.observedDigests.size >= MAX_OBSERVED_FILES
  ) {
    ledger.observationPartial = true;
    return;
  }
  const digest = fingerprintWorkspaceFile(effectiveRoot, rel);
  if (digest) {
    ledger.observedDigests.set(rel, digest);
    if (toolName === "edit" || toolName === "write") {
      ledger.localChangedPaths.add(rel);
    }
  }
}

function hasGitMarkerInAncestors(startDir: string): boolean {
  let cur = startDir;
  for (let depth = 0; depth < 64; depth++) {
    try {
      if (fs.existsSync(path.join(cur, ".git"))) return true;
    } catch {
      return false;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

export async function captureWorkspaceCheckpoint(options: {
  readonly cwd: string;
  readonly generation: number;
  readonly extraWatchedPaths?: Iterable<string>;
  readonly includeCleanWatchedPaths?: boolean;
}): Promise<WorkspaceCheckpoint> {
  const { cwd, generation, extraWatchedPaths, includeCleanWatchedPaths } =
    options;
  let realCwd: string;
  try {
    realCwd = fs.realpathSync.native(cwd);
    if (!fs.statSync(realCwd).isDirectory()) {
      return {
        generation,
        isGitRepo: false,
        repoRoot: cwd,
        dirtyDigests: new Map(),
        partial: true,
      };
    }
  } catch {
    return {
      generation,
      isGitRepo: false,
      repoRoot: cwd,
      dirtyDigests: new Map(),
      partial: true,
    };
  }
  const topRes = hasGitMarkerInAncestors(realCwd)
    ? await runGitWithEnv(["rev-parse", "--show-toplevel"], realCwd, {
        timeoutMs: WORKSPACE_DELTA_GIT_TIMEOUT_MS,
      })
    : { code: 128, stdout: "", stderr: "", exception: false };
  if (topRes.code !== 0 || !firstLine(topRes.stdout)) {
    const dirtyDigests = new Map<string, string>();
    const budget = { usedBytes: 0 };
    const candidates = new Set<string>([
      ...HIGH_SIGNAL_CONTRACT_FILES,
      ...(extraWatchedPaths ?? []),
    ]);
    for (const rel of candidates) {
      if (isSensitiveUntrackedPath(rel)) continue;
      const fp = fingerprintWorkspaceFile(realCwd, rel, budget);
      if (fp && fp !== "absent") dirtyDigests.set(rel, fp);
    }
    return {
      generation,
      isGitRepo: false,
      repoRoot: realCwd,
      dirtyDigests,
      partial: true,
    };
  }

  let repoRoot = firstLine(topRes.stdout);
  try {
    repoRoot = fs.realpathSync.native(repoRoot);
  } catch {
    // Keep parsed path
  }

  const [headRes, statusRes] = await Promise.all([
    runGitWithEnv(["rev-parse", "--verify", "HEAD"], repoRoot, {
      timeoutMs: WORKSPACE_DELTA_GIT_TIMEOUT_MS,
    }),
    runGitWithEnv(
      [
        "--no-optional-locks",
        "status",
        "--porcelain=v2",
        "-z",
        "--untracked-files=all",
      ],
      repoRoot,
      { timeoutMs: WORKSPACE_DELTA_GIT_TIMEOUT_MS },
    ),
  ]);
  const headSha = headRes.code === 0 ? firstLine(headRes.stdout) : undefined;
  const dirtyDigests = new Map<string, string>();
  let partial = statusRes.code !== 0;
  const budget = { usedBytes: 0 };

  if (statusRes.code === 0 && statusRes.stdout) {
    const tokens = statusRes.stdout.split("\0");
    let i = 0;
    while (i < tokens.length - 1) {
      const rec = tokens[i++]!;
      if (!rec) continue;
      const tag = rec[0];
      let relPath = "";
      if (tag === "1" || tag === "2") {
        const spaceLimit = tag === "2" ? 9 : 8;
        let cursor = 0;
        for (let s = 0; s < spaceLimit; s++) {
          const next = rec.indexOf(" ", cursor);
          if (next < 0) break;
          cursor = next + 1;
        }
        relPath = rec.slice(cursor);
        if (tag === "2") i += 1; // skip origPath
      } else if (tag === "?") {
        relPath = rec.slice(2);
      } else {
        continue;
      }
      const norm = relPath.replace(/\\/g, "/");
      if (!norm || isSensitiveUntrackedPath(norm)) continue;
      if (dirtyDigests.size >= MAX_FINGERPRINTED_DIRTY_FILES) {
        partial = true;
        break;
      }
      const fp = fingerprintWorkspaceFile(repoRoot, norm, budget);
      if (fp) dirtyDigests.set(norm, fp);
    }
  }

  if (includeCleanWatchedPaths && extraWatchedPaths) {
    for (const rel of extraWatchedPaths) {
      if (dirtyDigests.has(rel) || isSensitiveUntrackedPath(rel)) continue;
      const fp = fingerprintWorkspaceFile(repoRoot, rel, budget);
      if (fp) dirtyDigests.set(rel, fp);
    }
  }

  return {
    generation,
    isGitRepo: true,
    repoRoot,
    ...(headSha ? { headSha } : {}),
    dirtyDigests,
    partial,
  };
}

function cleanDisplayPath(relPath: string): string {
  const safe = sanitizeTerminalText(relPath).replace(/\s+/gu, " ").trim();
  return safe.length <= 56 ? safe : `…${safe.slice(-55)}`;
}

function prioritizePaths(
  paths: Iterable<string>,
  prioritySet: ReadonlySet<string>,
): string[] {
  return [...new Set(paths)].sort((a, b) => {
    const aContract = HIGH_SIGNAL_CONTRACT_FILES.has(path.posix.basename(a))
      ? 0
      : 1;
    const bContract = HIGH_SIGNAL_CONTRACT_FILES.has(path.posix.basename(b))
      ? 0
      : 1;
    if (aContract !== bContract) return aContract - bContract;
    const aPrio = prioritySet.has(a) ? 0 : 1;
    const bPrio = prioritySet.has(b) ? 0 : 1;
    if (aPrio !== bPrio) return aPrio - bPrio;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

function formatPathList(paths: readonly string[], maxShow: number): string {
  const shown = paths.slice(0, maxShow).map(cleanDisplayPath);
  const extra = paths.length - shown.length;
  return extra > 0 ? `${shown.join(", ")} (+${extra} more)` : shown.join(", ");
}

/**
 * Computes a `< 400`-char `[Workspace since generation N]` delta block when
 * resuming a warm child subagent for Generation `N + 1`.
 * Returns `null` (0 bytes) when no external workspace changes occurred.
 */
export async function computeWarmWorkspaceDelta(options: {
  readonly prevParent: WorkspaceCheckpoint;
  readonly parentCwd: string;
  readonly ledger: ChildObservationLedger;
  readonly isolation?: {
    readonly mode: "worktree" | "snapshot";
    readonly checkoutPath: string;
    readonly baseSha?: string;
  };
}): Promise<{
  readonly nextParent: WorkspaceCheckpoint;
  readonly nextCheckoutDigests?: ReadonlyMap<string, string>;
  readonly deltaBlock: string | null;
}> {
  const { prevParent, parentCwd, ledger, isolation } = options;
  const watched = new Set<string>([
    ...prevParent.dirtyDigests.keys(),
    ...ledger.observedDigests.keys(),
    ...ledger.localChangedPaths,
  ]);
  const nextParent = await captureWorkspaceCheckpoint({
    cwd: parentCwd,
    generation: prevParent.generation + 1,
    extraWatchedPaths: watched,
  });

  const headChangedPaths = new Set<string>();
  if (
    prevParent.isGitRepo &&
    nextParent.isGitRepo &&
    prevParent.headSha &&
    nextParent.headSha &&
    prevParent.headSha !== nextParent.headSha
  ) {
    const diffRes = await runGitWithEnv(
      ["diff", "--name-only", "-z", prevParent.headSha, nextParent.headSha],
      nextParent.repoRoot,
      { timeoutMs: WORKSPACE_DELTA_GIT_TIMEOUT_MS },
    );
    if (diffRes.code === 0 && diffRes.stdout) {
      for (const p of diffRes.stdout.split("\0")) {
        const norm = p.replace(/\\/g, "/").trim();
        if (norm && !isSensitiveUntrackedPath(norm)) {
          headChangedPaths.add(norm);
        }
      }
    }
  }

  const allParentCandidatePaths = new Set<string>([
    ...prevParent.dirtyDigests.keys(),
    ...nextParent.dirtyDigests.keys(),
    ...headChangedPaths,
  ]);

  const parentChanged: string[] = [];
  const parentDeleted: string[] = [];
  const budget = { usedBytes: 0 };

  for (const rel of allParentCandidatePaths) {
    if (isSensitiveUntrackedPath(rel)) continue;
    const oldFp =
      prevParent.dirtyDigests.get(rel) ??
      (headChangedPaths.has(rel) ? "head-changed" : undefined);
    const curFp =
      nextParent.dirtyDigests.get(rel) ??
      fingerprintWorkspaceFile(nextParent.repoRoot, rel, budget) ??
      undefined;
    if (oldFp === curFp) continue;

    // In shared-cwd mode, if the current file digest matches what the child itself last wrote/read, it's not an external surprise!
    if (!isolation && curFp && ledger.observedDigests.get(rel) === curFp) {
      continue;
    }

    if (curFp === "absent") {
      parentDeleted.push(rel);
    } else {
      parentChanged.push(rel);
    }
  }

  let nextCheckoutDigests: ReadonlyMap<string, string> | undefined;
  const checkoutUpdated: string[] = [];
  if (isolation) {
    const checkoutSnap = await captureWorkspaceCheckpoint({
      cwd: isolation.checkoutPath,
      generation: prevParent.generation + 1,
      extraWatchedPaths: [
        ...(ledger.lastCheckoutDigests?.keys() ?? []),
        ...ledger.observedDigests.keys(),
      ],
      includeCleanWatchedPaths: true,
    });
    nextCheckoutDigests = checkoutSnap.dirtyDigests;
    if (ledger.lastCheckoutDigests) {
      const unionCheckout = new Set<string>([
        ...ledger.lastCheckoutDigests.keys(),
        ...checkoutSnap.dirtyDigests.keys(),
      ]);
      for (const rel of unionCheckout) {
        const prevCheckoutFp = ledger.lastCheckoutDigests.get(rel);
        const currCheckoutFp = checkoutSnap.dirtyDigests.get(rel);
        if (prevCheckoutFp !== currCheckoutFp) {
          checkoutUpdated.push(rel);
          if (currCheckoutFp) {
            ledger.observedDigests.set(rel, currCheckoutFp);
          }
        }
      }
    }
  }

  const observedAffected: string[] = [];
  if (!isolation) {
    for (const [rel, seenFp] of ledger.observedDigests) {
      const curFp =
        nextParent.dirtyDigests.get(rel) ??
        fingerprintWorkspaceFile(nextParent.repoRoot, rel, budget);
      if (curFp && curFp !== seenFp) {
        observedAffected.push(rel);
      }
    }
  }

  const childTouchedOrRead = new Set<string>([
    ...ledger.observedDigests.keys(),
    ...ledger.localChangedPaths,
  ]);
  const overlap = isolation
    ? [...parentChanged, ...parentDeleted].filter((p) =>
        childTouchedOrRead.has(p),
      )
    : [];

  if (
    parentChanged.length === 0 &&
    parentDeleted.length === 0 &&
    observedAffected.length === 0 &&
    checkoutUpdated.length === 0
  ) {
    return {
      nextParent,
      ...(nextCheckoutDigests ? { nextCheckoutDigests } : {}),
      deltaBlock: null,
    };
  }

  const prioritySet = new Set<string>([
    ...observedAffected,
    ...overlap,
    ...checkoutUpdated,
  ]);
  const sortedChanged = prioritizePaths(parentChanged, prioritySet);
  const sortedDeleted = prioritizePaths(parentDeleted, prioritySet);
  const sortedObserved = prioritizePaths(observedAffected, prioritySet);
  const sortedCheckout = prioritizePaths(checkoutUpdated, prioritySet);
  const sortedOverlap = prioritizePaths(overlap, prioritySet);

  for (const maxShow of [4, 3, 2, 1]) {
    const lines: string[] = [
      `[Workspace since generation ${prevParent.generation}]`,
    ];
    if (isolation) {
      const baseNote = isolation.baseSha
        ? ` (base ${isolation.baseSha.slice(0, 8)})`
        : "";
      lines.push(`Isolation: ${isolation.mode}${baseNote}`);
      if (sortedCheckout.length > 0) {
        lines.push(
          `Checkout updated: ${formatPathList(sortedCheckout, maxShow)}`,
        );
      }
      const combinedParent = [...sortedChanged, ...sortedDeleted];
      if (combinedParent.length > 0) {
        lines.push(
          `Parent changed: ${formatPathList(combinedParent, maxShow)}`,
        );
      }
      if (sortedOverlap.length > 0) {
        lines.push(
          `Overlap: ${formatPathList(sortedOverlap, maxShow)} (parent edits absent in this checkout)`,
        );
      }
    } else {
      if (sortedChanged.length > 0) {
        lines.push(`Changed: ${formatPathList(sortedChanged, maxShow)}`);
      }
      if (sortedDeleted.length > 0) {
        lines.push(`Deleted: ${formatPathList(sortedDeleted, maxShow)}`);
      }
      if (sortedObserved.length > 0) {
        lines.push(
          `Previously observed affected: ${formatPathList(sortedObserved, maxShow)} (re-read before editing)`,
        );
      }
      if (
        prevParent.partial ||
        nextParent.partial ||
        ledger.observationPartial
      ) {
        lines.push("Coverage: partial");
      }
    }
    const candidate = lines.join("\n");
    if (candidate.length <= MAX_WORKSPACE_DELTA_CHARS || maxShow === 1) {
      return {
        nextParent,
        ...(nextCheckoutDigests ? { nextCheckoutDigests } : {}),
        deltaBlock:
          candidate.length <= MAX_WORKSPACE_DELTA_CHARS
            ? candidate
            : `${candidate.slice(0, MAX_WORKSPACE_DELTA_CHARS - 1)}…`,
      };
    }
  }

  return {
    nextParent,
    ...(nextCheckoutDigests ? { nextCheckoutDigests } : {}),
    deltaBlock: null,
  };
}
