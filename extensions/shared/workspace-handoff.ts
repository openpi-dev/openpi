import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  isSensitiveUntrackedPath,
  resolveGitCommonDir,
  runGitWithEnv,
  SNAPSHOT_MAX_UNTRACKED_FILE_BYTES,
  WORKTREE_DIR_SEGMENTS,
  type Worktree,
  worktreeSlug,
} from "./worktree.ts";

export const WORKSPACE_HANDOFF_VERSION = 1;
export const HANDOFF_PATCH_MAX_BYTES = 512 * 1024;
const HANDOFF_GIT_TIMEOUT_MS = 6_000;

export interface HunkIndexEntry {
  readonly hunk: number;
  readonly path: string;
  readonly header: string;
}

export interface WorkspaceHandoffArtifact {
  readonly version: typeof WORKSPACE_HANDOFF_VERSION;
  readonly mode: "worktree" | "snapshot";
  readonly baseSha: string;
  readonly commitSha: string;
  readonly changedFiles: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly files: readonly string[];
  readonly nameStatus: string;
  readonly numstat: string;
  readonly hunksIndex: readonly HunkIndexEntry[];
  readonly untrackedSkipped: readonly string[];
  readonly patchTruncated?: boolean;
  readonly patch: string;
}

export interface WorkspaceHandoffSummary {
  readonly mode: "worktree" | "snapshot";
  readonly baseSha: string;
  readonly commitSha: string;
  readonly changedFiles: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly totalHunks: number;
  readonly files: readonly string[];
  readonly untrackedSkipped?: readonly string[];
  readonly patchBytes: number;
  readonly patchTruncated?: boolean;
  readonly artifactPath?: string;
  readonly artifactDigest?: string;
}

interface ParsedDiffHunk {
  readonly globalIndex: number;
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly trailingHeader: string;
  readonly bodyLines: readonly string[];
}

interface ParsedDiffSection {
  readonly oldPath: string;
  readonly newPath: string;
  readonly canonicalPath: string;
  readonly isBinary: boolean;
  readonly headerLines: readonly string[];
  readonly hunks: readonly ParsedDiffHunk[];
}

function firstLine(text: string) {
  return text.trim().split("\n")[0]?.trim() ?? "";
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function stripDiffPrefix(rawPath: string, prefix: "a/" | "b/") {
  const clean = unquoteGitPath(rawPath);
  if (clean === "/dev/null") return clean;
  return clean.startsWith(prefix) ? clean.slice(prefix.length) : clean;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

export function parseUnifiedDiff(patch: string): ParsedDiffSection[] {
  if (!patch.trim()) return [];
  const rawLines = patch.split("\n");
  // Drop trailing empty string after final newline so bodyLines join cleanly.
  if (rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const sections: ParsedDiffSection[] = [];
  let globalHunkCounter = 0;
  let i = 0;

  while (i < rawLines.length) {
    const line = rawLines[i]!;
    if (!line.startsWith("diff --git ")) {
      i++;
      continue;
    }

    const headerLines: string[] = [line];
    let oldPath = "";
    let newPath = "";
    let isBinary = false;

    // Fallback path extraction from `diff --git a/<p> b/<p>`
    const gitHeaderMatch = /^diff --git (a\/.+?|".+?") (b\/.+?|".+?")$/.exec(
      line,
    );
    if (gitHeaderMatch) {
      oldPath = stripDiffPrefix(gitHeaderMatch[1]!, "a/");
      newPath = stripDiffPrefix(gitHeaderMatch[2]!, "b/");
    }

    i++;
    while (
      i < rawLines.length &&
      !rawLines[i]!.startsWith("diff --git ") &&
      !rawLines[i]!.startsWith("@@ ")
    ) {
      const hLine = rawLines[i]!;
      headerLines.push(hLine);
      if (hLine.startsWith("--- ")) {
        oldPath = stripDiffPrefix(hLine.slice(4), "a/");
      } else if (hLine.startsWith("+++ ")) {
        newPath = stripDiffPrefix(hLine.slice(4), "b/");
      } else if (
        hLine.startsWith("GIT binary patch") ||
        hLine.startsWith("Binary files ")
      ) {
        isBinary = true;
      }
      i++;
    }

    const hunks: ParsedDiffHunk[] = [];
    if (!isBinary) {
      while (i < rawLines.length && rawLines[i]!.startsWith("@@ ")) {
        const hunkHeader = rawLines[i]!;
        const match = HUNK_HEADER_RE.exec(hunkHeader);
        i++;
        const bodyLines: string[] = [];
        while (
          i < rawLines.length &&
          !rawLines[i]!.startsWith("diff --git ") &&
          !rawLines[i]!.startsWith("@@ ")
        ) {
          bodyLines.push(rawLines[i]!);
          i++;
        }
        if (match) {
          const oldStart = Number.parseInt(match[1]!, 10);
          const oldCount =
            match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
          const newStart = Number.parseInt(match[3]!, 10);
          const newCount =
            match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;
          hunks.push({
            globalIndex: ++globalHunkCounter,
            oldStart,
            oldCount,
            newStart,
            newCount,
            trailingHeader: match[5] ?? "",
            bodyLines,
          });
        }
      }
    }

    const canonicalPath =
      newPath && newPath !== "/dev/null" ? newPath : oldPath;
    sections.push({
      oldPath,
      newPath,
      canonicalPath,
      isBinary,
      headerLines,
      hunks,
    });
  }

  return sections;
}

function normalizeFilterPath(p: string) {
  return p
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "");
}

function formatHunkCount(start: number, count: number) {
  return count === 1 ? `${start}` : `${start},${count}`;
}

export function filterUnifiedDiff(
  patch: string,
  filter?: {
    readonly paths?: readonly string[];
    readonly hunks?: readonly number[];
  },
): {
  readonly patch: string;
  readonly touchedPaths: readonly string[];
  readonly selectedHunks: readonly number[];
} {
  const sections = parseUnifiedDiff(patch);
  if (sections.length === 0) {
    throw new Error("Handoff patch contains no file changes to apply.");
  }

  const pathSet =
    filter?.paths && filter.paths.length > 0
      ? new Set(filter.paths.map(normalizeFilterPath).filter(Boolean))
      : undefined;
  const hunkSet =
    filter?.hunks && filter.hunks.length > 0
      ? new Set(filter.hunks)
      : undefined;

  if (pathSet) {
    const availablePaths = new Set<string>();
    for (const sec of sections) {
      if (sec.canonicalPath) availablePaths.add(sec.canonicalPath);
      if (sec.oldPath && sec.oldPath !== "/dev/null")
        availablePaths.add(sec.oldPath);
      if (sec.newPath && sec.newPath !== "/dev/null")
        availablePaths.add(sec.newPath);
    }
    const missing = [...pathSet].filter((req) => !availablePaths.has(req));
    if (missing.length > 0) {
      throw new Error(
        `Requested path(s) not found in handoff patch: ${missing.join(", ")}. Available: ${[...new Set(sections.map((s) => s.canonicalPath))].join(", ")}.`,
      );
    }
  }

  if (hunkSet) {
    const availableHunks = new Set<number>();
    for (const sec of sections) {
      for (const h of sec.hunks) availableHunks.add(h.globalIndex);
    }
    const invalid = [...hunkSet].filter((id) => !availableHunks.has(id));
    if (invalid.length > 0) {
      throw new Error(
        `Requested hunk(s) not found in handoff patch: ${invalid.join(", ")}. Valid hunk numbers: 1..${availableHunks.size}.`,
      );
    }
  }

  if (!pathSet && !hunkSet) {
    const touched = new Set<string>();
    const allHunks: number[] = [];
    for (const sec of sections) {
      if (sec.oldPath && sec.oldPath !== "/dev/null") touched.add(sec.oldPath);
      if (sec.newPath && sec.newPath !== "/dev/null") touched.add(sec.newPath);
      for (const h of sec.hunks) allHunks.push(h.globalIndex);
    }
    return {
      patch,
      touchedPaths: [...touched],
      selectedHunks: allHunks,
    };
  }

  const outLines: string[] = [];
  const touched = new Set<string>();
  const selectedHunks: number[] = [];

  for (const sec of sections) {
    if (
      pathSet &&
      !pathSet.has(sec.canonicalPath) &&
      !pathSet.has(sec.oldPath) &&
      !pathSet.has(sec.newPath)
    ) {
      continue;
    }

    if (!hunkSet) {
      outLines.push(...sec.headerLines);
      for (const h of sec.hunks) {
        selectedHunks.push(h.globalIndex);
        outLines.push(
          `@@ -${formatHunkCount(h.oldStart, h.oldCount)} +${formatHunkCount(h.newStart, h.newCount)} @@${h.trailingHeader}`,
        );
        outLines.push(...h.bodyLines);
      }
      if (sec.oldPath && sec.oldPath !== "/dev/null") touched.add(sec.oldPath);
      if (sec.newPath && sec.newPath !== "/dev/null") touched.add(sec.newPath);
      continue;
    }

    const matchingHunks = sec.hunks.filter((h) => hunkSet.has(h.globalIndex));
    if (matchingHunks.length === 0) continue;
    if (sec.isBinary) {
      throw new Error(
        `Cannot select individual hunks on binary file "${sec.canonicalPath}".`,
      );
    }

    outLines.push(...sec.headerLines);
    let cumulativeDelta = 0;
    for (const h of matchingHunks) {
      selectedHunks.push(h.globalIndex);
      const adjustedNewStart =
        h.oldStart === 0 && h.oldCount === 0
          ? h.newStart
          : Math.max(0, h.oldStart + cumulativeDelta);
      outLines.push(
        `@@ -${formatHunkCount(h.oldStart, h.oldCount)} +${formatHunkCount(adjustedNewStart, h.newCount)} @@${h.trailingHeader}`,
      );
      outLines.push(...h.bodyLines);
      cumulativeDelta += h.newCount - h.oldCount;
    }
    if (sec.oldPath && sec.oldPath !== "/dev/null") touched.add(sec.oldPath);
    if (sec.newPath && sec.newPath !== "/dev/null") touched.add(sec.newPath);
  }

  if (outLines.length === 0) {
    throw new Error("No diff hunks matched the requested paths/hunks filter.");
  }

  return {
    patch: `${outLines.join("\n")}\n`,
    touchedPaths: [...touched],
    selectedHunks,
  };
}

function persistHandoffArtifact(
  rootDir: string,
  serialized: string,
): { readonly path: string; readonly digest: string } {
  const digest = createHash("sha256").update(serialized, "utf8").digest("hex");
  const dir = path.join(rootDir, "openpi-handoffs");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `${digest}.json`);
  if (!fs.existsSync(target)) {
    const tmp = path.join(
      dir,
      `.tmp-${digest.slice(0, 12)}-${randomBytes(4).toString("hex")}.json`,
    );
    fs.writeFileSync(tmp, serialized, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, target);
  }
  return { path: target, digest };
}

/**
 * Seals the isolated child worktree's exact filesystem delta (`baseSha -> C_g`)
 * at generation settlement without mutating the child's working tree or index.
 */
export async function sealGenerationHandoff(options: {
  readonly worktree: Worktree & { readonly repoCwd: string };
  readonly subagentId?: string;
  readonly generation: number;
  readonly artifactRootDir: string;
  readonly sessionScope?: string;
}): Promise<WorkspaceHandoffSummary | undefined> {
  const baseSha = options.worktree.baseSha;
  if (!baseSha) return undefined;
  const wtPath = options.worktree.path;
  if (!fs.existsSync(wtPath)) return undefined;

  const deadline = Date.now() + HANDOFF_GIT_TIMEOUT_MS;
  const git = (
    args: readonly string[],
    cwd = wtPath,
    env?: NodeJS.ProcessEnv,
  ) =>
    runGitWithEnv(args, cwd, {
      timeoutMs: deadline - Date.now(),
      env,
      maxBuffer: HANDOFF_PATCH_MAX_BYTES + 256 * 1024,
    });

  const commonDir = await resolveGitCommonDir(wtPath);
  if (!commonDir) return undefined;

  const [idxRes, baseTreeRes, untrackedRes] = await Promise.all([
    git(["rev-parse", "--git-path", "index"]),
    git(["rev-parse", "--verify", `${baseSha}^{tree}`]),
    git(["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);

  if (baseTreeRes.code !== 0 || !firstLine(baseTreeRes.stdout)) {
    return undefined;
  }
  const baseTreeSha = firstLine(baseTreeRes.stdout);
  const wtIndexPath =
    idxRes.code === 0 && firstLine(idxRes.stdout)
      ? path.resolve(wtPath, firstLine(idxRes.stdout))
      : undefined;

  // Filter out unsafe or oversized untracked files before writing objects.
  const untrackedSkipped: string[] = [];
  if (untrackedRes.code === 0 && untrackedRes.stdout) {
    for (const rel of untrackedRes.stdout.split("\0").filter(Boolean)) {
      if (isSensitiveUntrackedPath(rel)) {
        untrackedSkipped.push(`${rel} (secret-pattern)`);
        continue;
      }
      try {
        const abs = path.resolve(wtPath, rel);
        const st = fs.lstatSync(abs);
        if (!st.isFile() && !st.isSymbolicLink()) {
          untrackedSkipped.push(`${rel} (non-regular)`);
        } else if (st.isFile() && st.size > SNAPSHOT_MAX_UNTRACKED_FILE_BYTES) {
          untrackedSkipped.push(`${rel} (>2MiB)`);
        } else if (st.isSymbolicLink()) {
          const linkTarget = path.resolve(
            path.dirname(abs),
            fs.readlinkSync(abs),
          );
          if (
            linkTarget !== wtPath &&
            !linkTarget.startsWith(`${wtPath}${path.sep}`)
          ) {
            untrackedSkipped.push(`${rel} (escaping-symlink)`);
          }
        }
      } catch {
        untrackedSkipped.push(`${rel} (unreadable)`);
      }
    }
  }

  const worktreesDir = path.join(commonDir, ...WORKTREE_DIR_SEGMENTS);
  fs.mkdirSync(worktreesDir, { recursive: true });
  const tmpIdx = path.join(
    worktreesDir,
    `.tmp-handoff-${randomBytes(6).toString("hex")}.idx`,
  );

  let childTreeSha = "";
  try {
    if (wtIndexPath && fs.existsSync(wtIndexPath)) {
      fs.copyFileSync(wtIndexPath, tmpIdx);
    }
    const env = { ...process.env, GIT_INDEX_FILE: tmpIdx };
    const skippedRawPaths = untrackedSkipped.map((item) =>
      item.replace(/ \([^)]+\)$/, ""),
    );
    const added = await git(["add", "-A", "--", "."], wtPath, env);
    if (added.code !== 0) return undefined;
    if (skippedRawPaths.length > 0) {
      await git(["reset", "-q", "--", ...skippedRawPaths], wtPath, env);
    }
    const treeRes = await git(["write-tree"], wtPath, env);
    if (treeRes.code !== 0 || !firstLine(treeRes.stdout)) return undefined;
    childTreeSha = firstLine(treeRes.stdout);
  } finally {
    try {
      fs.rmSync(tmpIdx, { force: true });
    } catch {
      // Best effort
    }
  }

  const mode = options.worktree.mode ?? "worktree";
  if (childTreeSha === baseTreeSha) {
    const emptyArtifact: WorkspaceHandoffArtifact = {
      version: WORKSPACE_HANDOFF_VERSION,
      mode,
      baseSha,
      commitSha: baseSha,
      changedFiles: 0,
      insertions: 0,
      deletions: 0,
      files: [],
      nameStatus: "",
      numstat: "",
      hunksIndex: [],
      untrackedSkipped,
      patch: "",
    };
    const saved = persistHandoffArtifact(
      options.artifactRootDir,
      JSON.stringify(emptyArtifact),
    );
    return {
      mode,
      baseSha,
      commitSha: baseSha,
      changedFiles: 0,
      insertions: 0,
      deletions: 0,
      totalHunks: 0,
      files: [],
      ...(untrackedSkipped.length > 0 ? { untrackedSkipped } : {}),
      patchBytes: 0,
      artifactPath: saved.path,
      artifactDigest: saved.digest,
    };
  }

  const commitRes = await git([
    "commit-tree",
    childTreeSha,
    "-p",
    baseSha,
    "-m",
    `openpi: handoff gen ${options.generation}`,
  ]);
  const commitSha =
    commitRes.code === 0 && firstLine(commitRes.stdout)
      ? firstLine(commitRes.stdout)
      : childTreeSha;

  const scopeSlug = worktreeSlug(options.sessionScope ?? "session", "s", 36);
  const idSlug = worktreeSlug(options.subagentId ?? "child", "sa", 24);
  await git([
    "update-ref",
    `refs/openpi/handoffs/${scopeSlug}/${idSlug}-g${options.generation}`,
    commitSha,
  ]);

  const [numstatRes, nameStatusRes, patchRes] = await Promise.all([
    git([
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--numstat",
      baseSha,
      childTreeSha,
      "--",
    ]),
    git([
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--name-status",
      baseSha,
      childTreeSha,
      "--",
    ]),
    git([
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--full-index",
      "--binary",
      baseSha,
      childTreeSha,
      "--",
    ]),
  ]);

  let insertions = 0;
  let deletions = 0;
  const numstatByPath = new Map<string, string>();
  for (const line of numstatRes.stdout.split("\n").filter(Boolean)) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const ins = Number.parseInt(parts[0]!, 10);
    const del = Number.parseInt(parts[1]!, 10);
    const filePath = parts.slice(2).join("\t");
    if (Number.isFinite(ins)) insertions += ins;
    if (Number.isFinite(del)) deletions += del;
    numstatByPath.set(
      filePath,
      Number.isFinite(ins) && Number.isFinite(del)
        ? `+${ins}/-${del}`
        : "binary",
    );
  }

  const statusLines = nameStatusRes.stdout.split("\n").filter(Boolean);
  const files: string[] = [];
  for (const line of statusLines) {
    const parts = line.split("\t");
    const status = parts[0] ?? "M";
    const displayPath = parts[parts.length - 1] ?? "";
    const delta = numstatByPath.get(displayPath);
    files.push(
      delta
        ? `${status} ${displayPath} (${delta})`
        : `${status} ${displayPath}`,
    );
  }

  const patchTruncated =
    patchRes.code !== 0 ||
    Buffer.byteLength(patchRes.stdout, "utf8") > HANDOFF_PATCH_MAX_BYTES;
  const patchText = patchTruncated ? "" : patchRes.stdout;
  const parsedSections = patchTruncated ? [] : parseUnifiedDiff(patchText);
  const hunksIndex: HunkIndexEntry[] = [];
  for (const sec of parsedSections) {
    for (const h of sec.hunks) {
      hunksIndex.push({
        hunk: h.globalIndex,
        path: sec.canonicalPath,
        header: `@@ -${formatHunkCount(h.oldStart, h.oldCount)} +${formatHunkCount(h.newStart, h.newCount)} @@${h.trailingHeader.slice(0, 80)}`,
      });
    }
  }

  const artifact: WorkspaceHandoffArtifact = {
    version: WORKSPACE_HANDOFF_VERSION,
    mode,
    baseSha,
    commitSha,
    changedFiles: statusLines.length,
    insertions,
    deletions,
    files: files.slice(0, 32),
    nameStatus: nameStatusRes.stdout.trim(),
    numstat: numstatRes.stdout.trim(),
    hunksIndex,
    untrackedSkipped,
    ...(patchTruncated ? { patchTruncated: true } : {}),
    patch: patchText,
  };

  let saved: { path: string; digest: string } | undefined;
  try {
    saved = persistHandoffArtifact(
      options.artifactRootDir,
      JSON.stringify(artifact),
    );
  } catch {
    // Non-fatal: summary metadata remains available even if disk save failed.
  }

  return {
    mode,
    baseSha,
    commitSha,
    changedFiles: statusLines.length,
    insertions,
    deletions,
    totalHunks: hunksIndex.length,
    files: files.slice(0, 12),
    ...(untrackedSkipped.length > 0 ? { untrackedSkipped } : {}),
    patchBytes: Buffer.byteLength(patchText, "utf8"),
    ...(patchTruncated ? { patchTruncated: true } : {}),
    ...(saved
      ? { artifactPath: saved.path, artifactDigest: saved.digest }
      : {}),
  };
}

export function formatWorkspaceHandoffHeader(
  subagentId: string,
  generation: number,
  handoff: WorkspaceHandoffSummary,
) {
  const shortBase = handoff.baseSha.slice(0, 8);
  const shortHead = handoff.commitSha.slice(0, 8);
  if (handoff.changedFiles === 0) {
    const skippedNote =
      handoff.untrackedSkipped && handoff.untrackedSkipped.length > 0
        ? ` (skipped untracked: ${handoff.untrackedSkipped.join(", ")})`
        : "";
    return `[Workspace Handoff · ${handoff.mode} base=${shortBase} · gen=${generation}] Changed: 0 files${skippedNote}`;
  }
  const filePreview = handoff.files.slice(0, 6).join(", ");
  const more =
    handoff.changedFiles > 6 ? `, +${handoff.changedFiles - 6} more` : "";
  const lines = [
    `[Workspace Handoff · ${handoff.mode} base=${shortBase} -> head=${shortHead} · gen=${generation}]`,
    `Changed: ${handoff.changedFiles} file${handoff.changedFiles === 1 ? "" : "s"} (+${handoff.insertions}/-${handoff.deletions}, ${handoff.totalHunks} hunk${handoff.totalHunks === 1 ? "" : "s"}) — ${filePreview}${more}`,
    handoff.patchTruncated
      ? `Patch >512KiB omitted from inline apply; inspect branch/commit ${shortHead} directly.`
      : `Fuse/Apply: agent({ op: "apply", id: "${subagentId}" }) | Diff: agent({ op: "check", id: "${subagentId}", evidence: "patch" })`,
  ];
  return lines.join("\n");
}

export type ApplyHandoffResult =
  | {
      readonly ok: true;
      readonly dryRun: boolean;
      readonly touchedPaths: readonly string[];
      readonly selectedHunks: readonly number[];
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly conflicts?: string;
      readonly touchedPaths?: readonly string[];
    };

/**
 * Atomically fuses a sealed handoff patch (or selected paths/hunks) into
 * `targetCwd` via a two-phase ephemeral `GIT_INDEX_FILE` 3-way merge.
 *
 * Guarantees:
 * - Zero mutation of `targetCwd`'s real `.git/index` (preserving staged vs unstaged state).
 * - Zero working-tree mutation on conflict or `dryRun: true` (avoids Git 2.50's
 *   `git apply --check --3way` conflict-marker write trap).
 */
export async function applyWorkspaceHandoff(options: {
  readonly patchText: string;
  readonly targetCwd: string;
  readonly paths?: readonly string[];
  readonly hunks?: readonly number[];
  readonly dryRun?: boolean;
}): Promise<ApplyHandoffResult> {
  let filtered: ReturnType<typeof filterUnifiedDiff>;
  try {
    filtered = filterUnifiedDiff(options.patchText, {
      paths: options.paths,
      hunks: options.hunks,
    });
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  const commonDir = await resolveGitCommonDir(options.targetCwd);
  if (!commonDir) {
    return {
      ok: false,
      reason: `Target directory is not a git repository: ${options.targetCwd}`,
    };
  }

  const [topRes, idxRes] = await Promise.all([
    runGitWithEnv(["rev-parse", "--show-toplevel"], options.targetCwd),
    runGitWithEnv(["rev-parse", "--git-path", "index"], options.targetCwd),
  ]);
  if (topRes.code !== 0 || !firstLine(topRes.stdout)) {
    return {
      ok: false,
      reason: "Could not resolve target git repository root.",
    };
  }
  const targetRoot = fs.realpathSync.native(firstLine(topRes.stdout));
  const targetIndexPath =
    idxRes.code === 0 && firstLine(idxRes.stdout)
      ? path.resolve(options.targetCwd, firstLine(idxRes.stdout))
      : path.join(commonDir, "index");

  // Validate all touched paths stay strictly inside targetRoot
  for (const rel of filtered.touchedPaths) {
    const abs = path.resolve(targetRoot, rel);
    if (abs !== targetRoot && !abs.startsWith(`${targetRoot}${path.sep}`)) {
      return {
        ok: false,
        reason: `Refusing patch path outside repository root: ${rel}`,
      };
    }
  }

  const scratchDir = path.join(commonDir, ...WORKTREE_DIR_SEGMENTS);
  fs.mkdirSync(scratchDir, { recursive: true });
  const token = randomBytes(6).toString("hex");
  const tmpSeedIdx = path.join(scratchDir, `.tmp-apply-seed-${token}.idx`);
  const tmpDryIdx = path.join(scratchDir, `.tmp-apply-dry-${token}.idx`);
  const tmpPatchPath = path.join(scratchDir, `.tmp-apply-${token}.patch`);

  try {
    if (fs.existsSync(targetIndexPath)) {
      fs.copyFileSync(targetIndexPath, tmpSeedIdx);
    }
    fs.writeFileSync(tmpPatchPath, filtered.patch, {
      encoding: "utf8",
      mode: 0o600,
    });

    const seedEnv = { ...process.env, GIT_INDEX_FILE: tmpSeedIdx };
    if (filtered.touchedPaths.length > 0) {
      // Stage current working-tree versions of existing touched paths (plus any
      // working-tree deletions of tracked paths) into the ephemeral seed index
      // so 3-way merge accounts for all uncommitted edits & untracked collisions!
      const existingOnDisk = filtered.touchedPaths.filter((rel) =>
        fs.existsSync(path.resolve(targetRoot, rel)),
      );
      if (existingOnDisk.length > 0) {
        await runGitWithEnv(
          ["add", "-A", "--", ...existingOnDisk],
          targetRoot,
          {
            env: seedEnv,
          },
        );
      }
      await runGitWithEnv(
        ["add", "-u", "--", ...filtered.touchedPaths],
        targetRoot,
        { env: seedEnv },
      );
    }

    if (fs.existsSync(tmpSeedIdx)) {
      fs.copyFileSync(tmpSeedIdx, tmpDryIdx);
    }
    const dryEnv = { ...process.env, GIT_INDEX_FILE: tmpDryIdx };

    // Phase 1: Pure index-only 3-way merge preflight (NEVER touches target working tree!)
    const preflight = await runGitWithEnv(
      ["apply", "--cached", "--3way", tmpPatchPath],
      targetRoot,
      { env: dryEnv },
    );
    if (preflight.code !== 0) {
      return {
        ok: false,
        reason:
          "3-way patch preflight detected a merge conflict (0 files modified).",
        conflicts: (preflight.stderr || preflight.stdout).trim().slice(0, 2048),
        touchedPaths: filtered.touchedPaths,
      };
    }

    if (options.dryRun) {
      return {
        ok: true,
        dryRun: true,
        touchedPaths: filtered.touchedPaths,
        selectedHunks: filtered.selectedHunks,
      };
    }

    // Phase 2: Apply 3-way merge to target working tree using ephemeral seed index
    // (preserving targetRoot's real `.git/index` byte-for-byte!).
    const applied = await runGitWithEnv(
      ["apply", "--3way", tmpPatchPath],
      targetRoot,
      { env: seedEnv },
    );
    if (applied.code !== 0) {
      return {
        ok: false,
        reason: "git apply --3way failed unexpectedly after clean preflight.",
        conflicts: (applied.stderr || applied.stdout).trim().slice(0, 2048),
        touchedPaths: filtered.touchedPaths,
      };
    }

    return {
      ok: true,
      dryRun: false,
      touchedPaths: filtered.touchedPaths,
      selectedHunks: filtered.selectedHunks,
    };
  } finally {
    for (const p of [tmpSeedIdx, tmpDryIdx, tmpPatchPath]) {
      try {
        fs.rmSync(p, { force: true });
      } catch {
        // Best effort
      }
    }
  }
}
