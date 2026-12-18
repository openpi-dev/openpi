import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { sanitizeTerminalText } from "./terminal-text.ts";
import {
  captureWorkspaceSnapshotTree,
  copyIndexPreservingMtime,
  isSensitiveUntrackedPath,
  recordSessionRefGitDir,
  resolveGitCommonDir,
  runGitBufferWithEnv,
  runGitWithEnv,
  SNAPSHOT_MAX_TRACKED_FILE_BYTES,
  SNAPSHOT_MAX_UNTRACKED_FILE_BYTES,
  WORKTREE_DIR_SEGMENTS,
  type Worktree,
  worktreeSlug,
} from "./worktree.ts";

export const WORKSPACE_HANDOFF_VERSION = 2;
export const HANDOFF_PATCH_MAX_BYTES = 512 * 1024;
const HANDOFF_CHUNK_TARGET_BYTES = 12 * 1024;
const HANDOFF_GIT_TIMEOUT_MS = 6_000;

export interface HunkIndexEntry {
  readonly hunk: number;
  readonly path: string;
  readonly header: string;
}

export interface WorkspaceHandoffArtifact {
  readonly version: 1 | typeof WORKSPACE_HANDOFF_VERSION;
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
  readonly changedPaths?: readonly string[];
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

function decodeGitQuotedString(quoted: string): string {
  const inner = quoted.slice(1, -1);
  const bytes: number[] = [];
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i]!;
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      i++;
      continue;
    }
    i++;
    if (i >= inner.length) {
      bytes.push(0x5c);
      break;
    }
    const next = inner[i]!;
    if (next >= "0" && next <= "7") {
      let oct = next;
      i++;
      while (
        oct.length < 3 &&
        i < inner.length &&
        inner[i]! >= "0" &&
        inner[i]! <= "7"
      ) {
        oct += inner[i]!;
        i++;
      }
      bytes.push(Number.parseInt(oct, 8) & 0xff);
      continue;
    }
    i++;
    switch (next) {
      case "a":
        bytes.push(0x07);
        break;
      case "b":
        bytes.push(0x08);
        break;
      case "f":
        bytes.push(0x0c);
        break;
      case "n":
        bytes.push(0x0a);
        break;
      case "r":
        bytes.push(0x0d);
        break;
      case "t":
        bytes.push(0x09);
        break;
      case "v":
        bytes.push(0x0b);
        break;
      case "\\":
        bytes.push(0x5c);
        break;
      case '"':
        bytes.push(0x22);
        break;
      default:
        bytes.push(...Buffer.from(next, "utf8"));
        break;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function unquoteGitPath(raw: string): string {
  const cleanEol = raw.replace(/\r$/, "");
  const leadingTrimmed = cleanEol.replace(/^[ \t]+/, "");
  if (
    leadingTrimmed.startsWith('"') &&
    leadingTrimmed.trimEnd().endsWith('"')
  ) {
    const q = leadingTrimmed.trimEnd();
    return decodeGitQuotedString(q);
  }
  return leadingTrimmed;
}

function stripDiffPrefix(rawPath: string, prefix: "a/" | "b/") {
  const clean = unquoteGitPath(rawPath);
  if (clean === "/dev/null") return clean;
  return clean.startsWith(prefix) ? clean.slice(prefix.length) : clean;
}

function parseGitDiffHeaderPaths(
  line: string,
): { readonly oldPath: string; readonly newPath: string } | null {
  const rest = line.slice("diff --git ".length).replace(/\r$/, "");
  if (!rest) return null;
  if (rest.startsWith('"')) {
    const m = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*"|.+)$/.exec(rest);
    if (m) {
      return {
        oldPath: stripDiffPrefix(m[1]!, "a/"),
        newPath: stripDiffPrefix(m[2]!, "b/"),
      };
    }
  }
  if (rest.startsWith("a/") && rest.length % 2 === 1) {
    const mid = (rest.length - 1) / 2;
    if (rest.slice(mid, mid + 3) === " b/") {
      const left = rest.slice(2, mid);
      const right = rest.slice(mid + 3);
      if (left === right) {
        return { oldPath: left, newPath: right };
      }
    }
  }
  const m = /^(a\/.+?) (b\/.+)$/.exec(rest);
  if (m) {
    return {
      oldPath: stripDiffPrefix(m[1]!, "a/"),
      newPath: stripDiffPrefix(m[2]!, "b/"),
    };
  }
  return null;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/su;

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
    if (line.startsWith("@@"))
      throw new Error("Unexpected hunk header outside a text diff.");
    if (!line.startsWith("diff --git ")) {
      i++;
      continue;
    }

    const headerLines: string[] = [line];
    let oldPath = "";
    let newPath = "";
    let isBinary = false;

    // Fallback path extraction from `diff --git a/<p> b/<p>`
    const gitHeaderMatch = parseGitDiffHeaderPaths(line);
    if (gitHeaderMatch) {
      oldPath = gitHeaderMatch.oldPath;
      newPath = gitHeaderMatch.newPath;
    }

    i++;
    while (
      i < rawLines.length &&
      !rawLines[i]!.startsWith("diff --git ") &&
      !rawLines[i]!.startsWith("@@")
    ) {
      const hLine = rawLines[i]!;
      headerLines.push(hLine);
      if (hLine.startsWith("rename from ") || hLine.startsWith("copy from ")) {
        const prefixLen = hLine.startsWith("rename from ")
          ? "rename from ".length
          : "copy from ".length;
        oldPath = unquoteGitPath(hLine.slice(prefixLen));
      } else if (
        hLine.startsWith("rename to ") ||
        hLine.startsWith("copy to ")
      ) {
        const prefixLen = hLine.startsWith("rename to ")
          ? "rename to ".length
          : "copy to ".length;
        newPath = unquoteGitPath(hLine.slice(prefixLen));
      } else if (hLine.startsWith("--- ")) {
        oldPath = stripDiffPrefix(hLine.slice(4).replace(/\t$/u, ""), "a/");
      } else if (hLine.startsWith("+++ ")) {
        newPath = stripDiffPrefix(hLine.slice(4).replace(/\t$/u, ""), "b/");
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
      while (i < rawLines.length && rawLines[i]!.startsWith("@@")) {
        const hunkHeader = rawLines[i]!;
        const match = HUNK_HEADER_RE.exec(hunkHeader);
        if (
          !match ||
          match
            .slice(1, 5)
            .some((n) => n !== undefined && !Number.isSafeInteger(Number(n)))
        ) {
          throw new Error("Invalid unified diff hunk header.");
        }
        i++;
        const bodyLines: string[] = [];
        while (
          i < rawLines.length &&
          !rawLines[i]!.startsWith("diff --git ") &&
          !rawLines[i]!.startsWith("@@")
        ) {
          bodyLines.push(rawLines[i]!);
          i++;
        }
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
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "");
}

function formatHunkCount(start: number, count: number) {
  return count === 1 ? `${start}` : `${start},${count}`;
}

// parseUnifiedDiff rejects unparsed hunk headers. A text hunk still cannot
// describe metadata changes, path operations, symlinks or gitlinks.
function isTextSelection(sections: readonly ParsedDiffSection[]) {
  return (
    sections.length > 0 &&
    sections.every(
      (sec) =>
        !sec.isBinary &&
        sec.hunks.length > 0 &&
        !!sec.oldPath &&
        sec.oldPath === sec.newPath &&
        sec.oldPath !== "/dev/null" &&
        !sec.headerLines.some((line) =>
          /^(?:old mode|new mode|new file mode|deleted file mode|rename |copy |index .* (?:120000|160000)$)/u.test(
            line,
          ),
        ),
    )
  );
}

export function filterUnifiedDiff(
  patch: string,
  filter?: {
    readonly paths?: readonly string[];
    readonly hunks?: readonly number[];
    readonly subdir?: string;
  },
): {
  readonly patch: string;
  readonly touchedPaths: readonly string[];
  readonly selectedHunks: readonly number[];
  readonly sections: readonly ParsedDiffSection[];
  readonly fullSelection: boolean;
  readonly selectionComplete: boolean;
} {
  const sections = parseUnifiedDiff(patch);
  if (sections.length === 0) {
    throw new Error("Handoff patch contains no file changes to apply.");
  }

  if (filter?.paths !== undefined && filter.paths.length === 0) {
    throw new Error("paths filter cannot be empty when provided.");
  }
  if (filter?.hunks !== undefined && filter.hunks.length === 0) {
    throw new Error("hunks filter cannot be empty when provided.");
  }

  const availablePaths = new Set<string>();
  for (const sec of sections) {
    if (sec.canonicalPath) availablePaths.add(sec.canonicalPath);
    if (sec.oldPath && sec.oldPath !== "/dev/null")
      availablePaths.add(sec.oldPath);
    if (sec.newPath && sec.newPath !== "/dev/null")
      availablePaths.add(sec.newPath);
  }

  const normSubdir = filter?.subdir ? normalizeFilterPath(filter.subdir) : "";
  const resolveRequestedPath = (rawReq: string): string => {
    const clean = normalizeFilterPath(rawReq);
    if (!clean) return "";
    if (availablePaths.has(clean)) return clean;
    if (normSubdir) {
      const prefixed = `${normSubdir}/${clean}`;
      if (availablePaths.has(prefixed)) return prefixed;
    }
    return clean;
  };

  const pathSet =
    filter?.paths && filter.paths.length > 0
      ? new Set(filter.paths.map(resolveRequestedPath).filter(Boolean))
      : undefined;
  if (filter?.paths !== undefined && (!pathSet || pathSet.size === 0)) {
    throw new Error("paths filter contained no valid file paths.");
  }
  const hunkSet =
    filter?.hunks && filter.hunks.length > 0
      ? new Set(filter.hunks)
      : undefined;

  if (pathSet) {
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
      fullSelection: true,
      selectionComplete: isTextSelection(sections),
      sections,
    };
  }

  const outLines: string[] = [];
  const touched = new Set<string>();
  const selectedHunks: number[] = [];
  const keptSections: ParsedDiffSection[] = [];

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
      keptSections.push(sec);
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

    keptSections.push({ ...sec, hunks: matchingHunks });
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
    sections: keptSections,
    selectionComplete: isTextSelection(keptSections),
    fullSelection:
      keptSections.length === sections.length &&
      keptSections.every(
        (sec, i) => sec.hunks.length === sections[i]!.hunks.length,
      ),
  };
}

/**
 * Serializes a `WorkspaceHandoffArtifact` into multi-line chunked NDJSON (v2)
 * where every physical line is strictly `< 24 KiB`, so Pi's native `read` tool
 * (`50 KiB` per-line limit) can stream patches up to `512 KiB` cleanly across pages.
 */
export function serializeWorkspaceHandoffArtifact(
  artifact: WorkspaceHandoffArtifact,
): string {
  const { patch, ...meta } = artifact;
  const chunks: string[] = [];
  if (patch.length > 0) {
    let chunk = "";
    let chunkBytes = 0;
    for (const cp of patch) {
      const cpBytes = Buffer.byteLength(cp, "utf8");
      if (
        chunkBytes + cpBytes > HANDOFF_CHUNK_TARGET_BYTES &&
        chunk.length > 0
      ) {
        chunks.push(chunk);
        chunk = cp;
        chunkBytes = cpBytes;
      } else {
        chunk += cp;
        chunkBytes += cpBytes;
      }
    }
    if (chunk.length > 0) chunks.push(chunk);
  }
  const headerLine = JSON.stringify({
    ...meta,
    version: WORKSPACE_HANDOFF_VERSION,
    patchEncoding: "ndjson-chunks-v2",
    chunkCount: chunks.length,
  });
  return [headerLine, ...chunks.map((c) => JSON.stringify(c))].join("\n");
}

export function parseWorkspaceHandoffArtifact(
  serialized: string,
): WorkspaceHandoffArtifact {
  const lines = serialized.split("\n").filter((l) => l.length > 0);
  if (lines.length === 0) {
    throw new Error("Empty handoff artifact.");
  }
  const first = JSON.parse(lines[0]!) as Record<string, unknown>;
  if (
    first.version === 2 &&
    first.patchEncoding === "ndjson-chunks-v2" &&
    typeof first.chunkCount === "number"
  ) {
    if (lines.length !== 1 + first.chunkCount) {
      throw new Error(
        `Corrupt chunked handoff artifact: expected ${first.chunkCount} chunk lines, got ${lines.length - 1}.`,
      );
    }
    const chunks: string[] = [];
    for (let i = 1; i < lines.length; i++) {
      const decoded = JSON.parse(lines[i]!);
      if (typeof decoded !== "string") {
        throw new Error("Invalid handoff patch chunk.");
      }
      chunks.push(decoded);
    }
    const { patchEncoding: _enc, chunkCount: _cnt, ...rest } = first;
    return {
      ...(rest as unknown as Omit<WorkspaceHandoffArtifact, "patch">),
      version: 2,
      patch: chunks.join(""),
    };
  }
  if (
    (first.version === 1 || first.version === 2) &&
    typeof first.patch === "string"
  ) {
    return first as unknown as WorkspaceHandoffArtifact;
  }
  throw new Error("Unsupported handoff artifact format.");
}

function persistHandoffArtifact(
  rootDir: string,
  artifact: WorkspaceHandoffArtifact,
): { readonly path: string; readonly digest: string } {
  const serialized = serializeWorkspaceHandoffArtifact(artifact);
  const digest = createHash("sha256").update(serialized, "utf8").digest("hex");
  const dir = path.join(rootDir, "openpi-handoffs");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `${digest}.ndjson`);
  if (!fs.existsSync(target)) {
    const tmp = path.join(
      dir,
      `.tmp-${digest.slice(0, 12)}-${randomBytes(4).toString("hex")}.ndjson`,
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
  readonly childSessionId?: string;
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
    input?: Buffer | string,
  ) =>
    runGitWithEnv(args, cwd, {
      timeoutMs: deadline - Date.now(),
      env,
      input,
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

  // Partition untracked files into approved allowlist vs skipped BEFORE writing
  // any git blobs, so excluded secrets never enter `.git/objects`.
  const approvedUntracked: string[] = [];
  const untrackedSkipped: string[] = [];
  if (untrackedRes.code === 0 && untrackedRes.stdout) {
    for (const rel of untrackedRes.stdout.split("\0").filter(Boolean)) {
      const safeRelDisplay = sanitizeTerminalText(rel);
      if (isSensitiveUntrackedPath(rel)) {
        untrackedSkipped.push(`${safeRelDisplay} (secret-pattern)`);
        continue;
      }
      try {
        const abs = path.resolve(wtPath, rel);
        if (abs !== wtPath && !abs.startsWith(`${wtPath}${path.sep}`)) {
          untrackedSkipped.push(`${safeRelDisplay} (outside-root)`);
          continue;
        }
        const st = fs.lstatSync(abs);
        if (!st.isFile() && !st.isSymbolicLink()) {
          untrackedSkipped.push(`${safeRelDisplay} (non-regular)`);
        } else if (st.isFile() && st.size > SNAPSHOT_MAX_UNTRACKED_FILE_BYTES) {
          untrackedSkipped.push(`${safeRelDisplay} (>2MiB)`);
        } else if (st.isSymbolicLink()) {
          const linkTarget = path.resolve(
            path.dirname(abs),
            fs.readlinkSync(abs),
          );
          if (
            linkTarget !== wtPath &&
            !linkTarget.startsWith(`${wtPath}${path.sep}`)
          ) {
            untrackedSkipped.push(`${safeRelDisplay} (escaping-symlink)`);
          } else {
            approvedUntracked.push(rel);
          }
        } else {
          approvedUntracked.push(rel);
        }
      } catch {
        untrackedSkipped.push(`${safeRelDisplay} (unreadable)`);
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
      copyIndexPreservingMtime(wtIndexPath, tmpIdx);
    }
    const env = {
      ...process.env,
      GIT_INDEX_FILE: tmpIdx,
      GIT_LITERAL_PATHSPECS: "1",
    };
    const trackedAdded = await git(["add", "-u", "--", "."], wtPath, env);
    if (trackedAdded.code !== 0) return undefined;
    if (approvedUntracked.length > 0) {
      const untrackedAdded = await git(
        ["update-index", "--add", "--replace", "-z", "--stdin"],
        wtPath,
        env,
        `${approvedUntracked.join("\0")}\0`,
      );
      if (untrackedAdded.code !== 0) return undefined;
    }

    // Security audit of staged index entries vs baseSha: block `git add -f .env`,
    // oversized blobs, or escaping symlinks (`mode 120000`) staged directly by child commands!
    const stagedDiff = await git(
      ["diff-index", "--cached", "-z", "--name-status", baseSha],
      wtPath,
      env,
    );
    if (stagedDiff.code === 0 && stagedDiff.stdout) {
      const sTokens = stagedDiff.stdout.split("\0");
      const toRemoveFromIdx: string[] = [];
      const toResetToBase: string[] = [];
      let si = 0;
      while (si < sTokens.length - 1) {
        const statusTok = sTokens[si++] ?? "";
        if (!statusTok) continue;
        const code = statusTok[0] ?? "";
        let checkPath = sTokens[si++] ?? "";
        if (code === "R" || code === "C") {
          checkPath = sTokens[si++] ?? checkPath;
        }
        if (!checkPath || code === "D") continue;
        const safeDisp = sanitizeTerminalText(checkPath);
        let violation: string | undefined;
        if (code === "A" && isSensitiveUntrackedPath(checkPath)) {
          violation = "secret-pattern";
        } else {
          try {
            const abs = path.resolve(wtPath, checkPath);
            if (abs !== wtPath && !abs.startsWith(`${wtPath}${path.sep}`)) {
              violation = "outside-root";
            } else {
              const st = fs.lstatSync(abs, { throwIfNoEntry: false });
              if (st?.isSymbolicLink()) {
                const linkTarget = path.resolve(
                  path.dirname(abs),
                  fs.readlinkSync(abs),
                );
                if (
                  linkTarget !== wtPath &&
                  !linkTarget.startsWith(`${wtPath}${path.sep}`)
                ) {
                  violation = "escaping-symlink";
                }
              } else if (
                st?.isFile() &&
                st.size > SNAPSHOT_MAX_TRACKED_FILE_BYTES
              ) {
                violation = "oversized";
              }
            }
          } catch {
            violation = "unreadable";
          }
        }
        if (violation) {
          untrackedSkipped.push(`${safeDisp} (${violation})`);
          if (code === "A") toRemoveFromIdx.push(checkPath);
          else toResetToBase.push(checkPath);
        }
      }
      if (toRemoveFromIdx.length > 0) {
        await git(
          ["update-index", "--force-remove", "-z", "--stdin"],
          wtPath,
          env,
          `${toRemoveFromIdx.join("\0")}\0`,
        );
      }
      for (const resetPath of toResetToBase) {
        await git(["reset", "-q", baseSha, "--", resetPath], wtPath, env);
      }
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
    let saved: { path: string; digest: string } | undefined;
    try {
      saved = persistHandoffArtifact(options.artifactRootDir, emptyArtifact);
    } catch {
      // Non-fatal
    }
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
      ...(saved
        ? { artifactPath: saved.path, artifactDigest: saved.digest }
        : {}),
    };
  }

  const commitRes = await git([
    "-c",
    "user.name=OpenPI",
    "-c",
    "user.email=openpi@local",
    "commit-tree",
    childTreeSha,
    "-p",
    baseSha,
    "-m",
    `openpi: handoff gen ${options.generation}`,
  ]);
  if (commitRes.code !== 0 || !firstLine(commitRes.stdout)) {
    return undefined;
  }
  const commitSha = firstLine(commitRes.stdout);

  const scopeSlug = worktreeSlug(options.sessionScope ?? "session", "s", 36);
  const rawIdentity =
    options.childSessionId?.slice(0, 16) || options.subagentId || "child";
  const idSlug = worktreeSlug(rawIdentity, "sa", 24);
  recordSessionRefGitDir(options.sessionScope, commonDir);

  const [, numstatRes, nameStatusRes, patchBufRes] = await Promise.all([
    git([
      "update-ref",
      `refs/openpi/handoffs/${scopeSlug}/${idSlug}-g${options.generation}`,
      commitSha,
    ]),
    git([
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--numstat",
      baseSha,
      childTreeSha,
      "--",
    ]),
    git([
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--name-status",
      "-z",
      baseSha,
      childTreeSha,
      "--",
    ]),
    runGitBufferWithEnv(
      [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--full-index",
        "--binary",
        baseSha,
        childTreeSha,
        "--",
      ],
      wtPath,
      {
        timeoutMs: deadline - Date.now(),
        maxBuffer: HANDOFF_PATCH_MAX_BYTES + 256 * 1024,
      },
    ),
  ]);

  if (numstatRes.code !== 0 || nameStatusRes.code !== 0) {
    return undefined;
  }

  let insertions = 0;
  let deletions = 0;
  const numstatByPath = new Map<string, string>();
  for (const line of numstatRes.stdout.split("\n").filter(Boolean)) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const ins = Number.parseInt(parts[0]!, 10);
    const del = Number.parseInt(parts[1]!, 10);
    const filePath = sanitizeTerminalText(parts.slice(2).join("\t"));
    if (Number.isFinite(ins)) insertions += ins;
    if (Number.isFinite(del)) deletions += del;
    numstatByPath.set(
      filePath,
      Number.isFinite(ins) && Number.isFinite(del)
        ? `+${ins}/-${del}`
        : "binary",
    );
  }

  const nsTokens = nameStatusRes.stdout.split("\0");
  const files: string[] = [];
  const rawChangedPaths: string[] = [];
  const humanNameStatusLines: string[] = [];
  let nsi = 0;
  let changedFileCount = 0;
  while (nsi < nsTokens.length - 1) {
    const rawStatus = nsTokens[nsi++] ?? "";
    if (!rawStatus) continue;
    changedFileCount += 1;
    const status = sanitizeTerminalText(rawStatus);
    if (rawStatus.startsWith("R") || rawStatus.startsWith("C")) {
      const oldP = (nsTokens[nsi++] ?? "").replace(/\\/g, "/").trim();
      const newP = (nsTokens[nsi++] ?? "").replace(/\\/g, "/").trim();
      if (oldP) rawChangedPaths.push(oldP);
      if (newP && newP !== oldP) rawChangedPaths.push(newP);
      const displayPath = sanitizeTerminalText(newP || oldP);
      const delta = numstatByPath.get(displayPath);
      files.push(
        delta
          ? `${status} ${displayPath} (${delta})`
          : `${status} ${displayPath}`,
      );
      humanNameStatusLines.push(
        `${status}\t${sanitizeTerminalText(oldP)}\t${displayPath}`,
      );
    } else {
      const p = (nsTokens[nsi++] ?? "").replace(/\\/g, "/").trim();
      if (p) rawChangedPaths.push(p);
      const displayPath = sanitizeTerminalText(p);
      const delta = numstatByPath.get(displayPath);
      files.push(
        delta
          ? `${status} ${displayPath} (${delta})`
          : `${status} ${displayPath}`,
      );
      humanNameStatusLines.push(`${status}\t${displayPath}`);
    }
  }

  let patchTruncated =
    patchBufRes.code !== 0 ||
    patchBufRes.stdout.byteLength > HANDOFF_PATCH_MAX_BYTES;
  let patchText = "";
  if (!patchTruncated) {
    try {
      patchText = new TextDecoder("utf-8", { fatal: true }).decode(
        patchBufRes.stdout,
      );
    } catch {
      patchTruncated = true;
      patchText = "";
    }
  }

  const parsedSections = patchTruncated ? [] : parseUnifiedDiff(patchText);
  const hunksIndex: HunkIndexEntry[] = [];
  for (const sec of parsedSections) {
    for (const h of sec.hunks) {
      hunksIndex.push({
        hunk: h.globalIndex,
        path: sanitizeTerminalText(sec.canonicalPath),
        header: sanitizeTerminalText(
          `@@ -${formatHunkCount(h.oldStart, h.oldCount)} +${formatHunkCount(h.newStart, h.newCount)} @@${h.trailingHeader.slice(0, 80)}`,
        ),
      });
    }
  }

  const artifact: WorkspaceHandoffArtifact = {
    version: WORKSPACE_HANDOFF_VERSION,
    mode,
    baseSha,
    commitSha,
    changedFiles: changedFileCount,
    insertions,
    deletions,
    files: files.slice(0, 32),
    nameStatus: humanNameStatusLines.join("\n"),
    numstat: sanitizeTerminalText(numstatRes.stdout.trim()),
    hunksIndex,
    untrackedSkipped,
    ...(patchTruncated ? { patchTruncated: true } : {}),
    patch: patchText,
  };

  let saved: { path: string; digest: string } | undefined;
  try {
    saved = persistHandoffArtifact(options.artifactRootDir, artifact);
  } catch {
    // Non-fatal: summary metadata remains available even if disk save failed.
  }

  return {
    mode,
    baseSha,
    commitSha,
    changedFiles: changedFileCount,
    insertions,
    deletions,
    totalHunks: hunksIndex.length,
    files: files.slice(0, 12),
    changedPaths: rawChangedPaths,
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
      : `Fuse/Apply: agent({ op: "apply", id: "${subagentId}", generation: ${generation} }) | Diff: agent({ op: "check", id: "${subagentId}", generation: ${generation}, evidence: "patch" })`,
  ];
  return lines.join("\n");
}

export interface TrialReceiptInput {
  readonly parentSessionId: string;
  readonly targetRoot: string;
  readonly subagentId: string;
  readonly generation: number;
  readonly artifactDigest: string;
  readonly touchedPaths: readonly string[];
  readonly selectedHunks: readonly number[];
  readonly baseTreeSha: string;
  readonly mergedTreeSha: string;
  readonly preimages: Readonly<Record<string, string>>;
}

export function computeTrialReceipt(input: TrialReceiptInput): string {
  const sortedPaths = [...input.touchedPaths].sort();
  const sortedHunks = [...input.selectedHunks].sort((a, b) => a - b);
  const orderedPreimages = sortedPaths.map((p) => [
    p,
    input.preimages[p] ?? "absent",
  ]);
  const canonical = JSON.stringify({
    v: 1,
    s: input.parentSessionId,
    r: input.targetRoot,
    id: input.subagentId,
    g: input.generation,
    a: input.artifactDigest,
    p: sortedPaths,
    h: sortedHunks,
    bt: input.baseTreeSha,
    mt: input.mergedTreeSha,
    pre: orderedPreimages,
  });
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
  return `trial:${digest.slice(0, 32)}`;
}

function hashTargetPreimages(
  targetRoot: string,
  touchedPaths: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of touchedPaths) {
    const abs = path.resolve(targetRoot, rel);
    const st = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!st) {
      out[rel] = "absent";
    } else if (st.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(abs);
      const digest = createHash("sha256")
        .update(linkTarget, "utf8")
        .digest("hex");
      out[rel] = `symlink:${digest}`;
    } else if (st.isFile()) {
      const data = fs.readFileSync(abs);
      const digest = createHash("sha256").update(data).digest("hex");
      out[rel] = `file:${st.mode & 0o777}:${digest}`;
    } else {
      out[rel] = "other";
    }
  }
  return out;
}

export type ApplyHandoffResult =
  | {
      readonly ok: true;
      readonly dryRun: boolean;
      readonly repoRoot?: string;
      readonly touchedPaths: readonly string[];
      readonly selectedHunks: readonly number[];
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly conflicts?: string;
      readonly stale?: boolean;
      readonly touchedPaths?: readonly string[];
      /** Paths a failed apply's rollback left untouched because an external writer changed them. */
      readonly preservedPaths?: readonly string[];
      /** Paths a failed apply's rollback could not inspect or restore. */
      readonly failedPaths?: readonly string[];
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
const applyTargetLocks = new Map<string, Promise<void>>();

async function withTargetApplyLock<T>(
  targetRoot: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = applyTargetLocks.get(targetRoot) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(
    () => current,
    () => current,
  );
  applyTargetLocks.set(targetRoot, chained);
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (applyTargetLocks.get(targetRoot) === chained) {
      applyTargetLocks.delete(targetRoot);
    }
  }
}

function validateNoSymlinkTraversal(
  targetRoot: string,
  relPath: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const abs = path.resolve(targetRoot, relPath);
  if (abs !== targetRoot && !abs.startsWith(`${targetRoot}${path.sep}`)) {
    return {
      ok: false,
      reason: `Refusing patch path outside repository root: ${relPath}`,
    };
  }
  const relNormalized = path.relative(targetRoot, abs);
  const parts = relNormalized.split(path.sep).filter(Boolean);
  let cursor = targetRoot;
  for (let i = 0; i < parts.length; i++) {
    cursor = path.join(cursor, parts[i]!);
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(cursor, { throwIfNoEntry: false });
    } catch {
      st = undefined;
    }
    if (!st) break;
    if (st.isSymbolicLink()) {
      if (i < parts.length - 1) {
        return {
          ok: false,
          reason: `Refusing to apply patch through symlinked directory "${path.relative(targetRoot, cursor)}" (${relPath}).`,
        };
      }
      try {
        const linkTarget = path.resolve(
          path.dirname(cursor),
          fs.readlinkSync(cursor),
        );
        if (
          linkTarget !== targetRoot &&
          !linkTarget.startsWith(`${targetRoot}${path.sep}`)
        ) {
          return {
            ok: false,
            reason: `Refusing to overwrite escaping symbolic link: ${relPath}`,
          };
        }
      } catch {
        return {
          ok: false,
          reason: `Refusing unreadable symbolic link target: ${relPath}`,
        };
      }
    }
  }
  return { ok: true };
}

function validatePatchSymlinkSafety(
  targetRoot: string,
  sections: readonly ParsedDiffSection[],
  touchedPaths: readonly string[],
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  for (const sec of sections) {
    const createsSymlink = sec.headerLines.some(
      (l) =>
        /^new (?:file )?mode 120000\b/u.test(l) ||
        /^index [0-9a-f]+\.\.[0-9a-f]+ 120000\b/u.test(l),
    );
    if (!createsSymlink) continue;
    const linkRel =
      sec.newPath !== "/dev/null" ? sec.newPath : sec.canonicalPath;
    if (sec.isBinary || sec.hunks.length !== 1) {
      return {
        ok: false,
        reason: `Refusing unverified or binary symbolic link patch entry: ${linkRel}`,
      };
    }
    const addedLines = sec.hunks[0]!.bodyLines.filter((l) => l.startsWith("+"));
    if (addedLines.length !== 1) {
      return {
        ok: false,
        reason: `Refusing multi-line symbolic link target in patch: ${linkRel}`,
      };
    }
    const linkTargetRaw = addedLines[0]!.slice(1);
    const linkAbs = path.resolve(targetRoot, linkRel);
    const resolvedTarget = path.resolve(path.dirname(linkAbs), linkTargetRaw);
    if (
      resolvedTarget !== targetRoot &&
      !resolvedTarget.startsWith(`${targetRoot}${path.sep}`)
    ) {
      return {
        ok: false,
        reason: `Refusing patch symbolic link escaping repository root: ${linkRel} -> ${linkTargetRaw}`,
      };
    }
    const prefix = `${linkRel.replace(/\/+$/u, "")}/`;
    if (touchedPaths.some((tp) => tp.startsWith(prefix))) {
      return {
        ok: false,
        reason: `Refusing patch that traverses newly created symbolic link directory "${linkRel}".`,
      };
    }
  }
  return { ok: true };
}

const VERIFIED_MERGED_TREE_CACHE_MAX = 128;
const verifiedMergedTreeCache = new Map<string, string>();

function makeMergedTreeCacheKey(options: {
  readonly patch: string;
  readonly baseTreeSha: string;
  readonly artifactDigest: string;
  readonly touchedPaths: readonly string[];
  readonly selectedHunks: readonly number[];
}): string {
  return [
    options.baseTreeSha,
    options.artifactDigest,
    createHash("sha256").update(options.patch).digest("hex"),
    [...options.touchedPaths].sort().join("\0"),
    [...options.selectedHunks].sort((a, b) => a - b).join(","),
  ].join("|");
}

function rememberVerifiedMergedTree(key: string, mergedTreeSha: string) {
  if (!key || !mergedTreeSha) return;
  verifiedMergedTreeCache.delete(key);
  verifiedMergedTreeCache.set(key, mergedTreeSha);
  while (verifiedMergedTreeCache.size > VERIFIED_MERGED_TREE_CACHE_MAX) {
    const oldest = verifiedMergedTreeCache.keys().next().value;
    if (!oldest) break;
    verifiedMergedTreeCache.delete(oldest);
  }
}

async function localizeConflictingHunks(options: {
  readonly fullPatchText: string;
  readonly candidateHunks: readonly number[];
  readonly seedIndexPath: string;
  readonly scratchDir: string;
  readonly targetRoot: string;
}): Promise<string> {
  const {
    fullPatchText,
    candidateHunks,
    seedIndexPath,
    scratchDir,
    targetRoot,
  } = options;
  if (candidateHunks.length < 2 || candidateHunks.length > 24) return "";
  if (!fs.existsSync(seedIndexPath)) return "";

  const conflicting: number[] = [];
  const clean: number[] = [];
  const probeIdx = path.join(
    scratchDir,
    `.tmp-hunk-probe-${randomBytes(5).toString("hex")}.idx`,
  );
  const probePatch = path.join(
    scratchDir,
    `.tmp-hunk-probe-${randomBytes(5).toString("hex")}.patch`,
  );
  try {
    for (const hId of candidateHunks) {
      let single: ReturnType<typeof filterUnifiedDiff>;
      try {
        single = filterUnifiedDiff(fullPatchText, { hunks: [hId] });
      } catch {
        continue;
      }
      copyIndexPreservingMtime(seedIndexPath, probeIdx);
      fs.writeFileSync(probePatch, single.patch, {
        encoding: "utf8",
        mode: 0o600,
      });
      const probeEnv = {
        ...process.env,
        GIT_INDEX_FILE: probeIdx,
        GIT_LITERAL_PATHSPECS: "1",
      };
      const res = await runGitWithEnv(
        ["apply", "-p1", "--cached", "--3way", probePatch],
        targetRoot,
        { env: probeEnv, timeoutMs: 1_500 },
      );
      if (res.code !== 0) {
        conflicting.push(hId);
        continue;
      }
      const unmerged = await runGitWithEnv(["ls-files", "-u"], targetRoot, {
        env: probeEnv,
        timeoutMs: 1_500,
      });
      if (unmerged.code === 0 && unmerged.stdout.trim().length === 0) {
        clean.push(hId);
      } else {
        conflicting.push(hId);
      }
    }
  } finally {
    for (const p of [probeIdx, probePatch]) {
      try {
        fs.rmSync(p, { force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  }
  if (conflicting.length === 0 && clean.length === 0) return "";
  return `\n[Hunk localization: conflicting hunks [${conflicting.join(", ")}]; clean integrable hunks [${clean.join(", ")}]]`;
}

export interface ExpectTrialBinding {
  readonly receipt: string;
  readonly parentSessionId: string;
  readonly subagentId: string;
  readonly generation: number;
  readonly artifactDigest: string;
}

export type CounterfactualTrialPrepResult =
  | {
      readonly ok: true;
      readonly merge: "clean";
      readonly repoRoot: string;
      readonly worktreesDir: string;
      readonly headSha: string;
      readonly subdir?: string;
      readonly baseTreeSha: string;
      readonly mergedTreeSha: string;
      readonly touchedPaths: readonly string[];
      readonly selectedHunks: readonly number[];
      readonly selectionComplete: boolean;
      readonly fullSelection: boolean;
      readonly receipt: string;
    }
  | {
      readonly ok: false;
      readonly merge: "conflict" | "error";
      readonly reason: string;
      readonly conflicts?: string;
      readonly touchedPaths?: readonly string[];
    };

/**
 * Prepares a counterfactual 3-way trial merge `M = merge3(P_current, Δ)` on a
 * full dirty-workspace snapshot tree of `targetCwd` without modifying `targetCwd`'s
 * working tree or `.git/index`, and mints a cryptographic `trial:...` CAS receipt.
 */
export async function prepareCounterfactualTrial(options: {
  readonly patchText: string;
  readonly targetCwd: string;
  readonly parentSessionId: string;
  readonly subagentId: string;
  readonly generation: number;
  readonly artifactDigest: string;
  readonly paths?: readonly string[];
  readonly hunks?: readonly number[];
  readonly signal?: AbortSignal;
}): Promise<CounterfactualTrialPrepResult> {
  options.signal?.throwIfAborted();
  const topRes = await runGitWithEnv(
    ["rev-parse", "--show-toplevel"],
    options.targetCwd,
  );
  if (topRes.code !== 0 || !firstLine(topRes.stdout)) {
    return {
      ok: false,
      merge: "error",
      reason: `Target directory is not a git repository: ${options.targetCwd}`,
    };
  }
  const targetRoot = fs.realpathSync.native(firstLine(topRes.stdout));
  let targetSubdir: string | undefined;
  try {
    const realTargetCwd = fs.realpathSync.native(options.targetCwd);
    const relSub = path.relative(targetRoot, realTargetCwd);
    if (
      relSub &&
      relSub !== "." &&
      !relSub.startsWith("..") &&
      !path.isAbsolute(relSub)
    ) {
      targetSubdir = relSub;
    }
  } catch {
    targetSubdir = undefined;
  }

  let filtered: ReturnType<typeof filterUnifiedDiff>;
  try {
    filtered = filterUnifiedDiff(options.patchText, {
      paths: options.paths,
      hunks: options.hunks,
      subdir: targetSubdir,
    });
  } catch (error) {
    return {
      ok: false,
      merge: "error",
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  return withTargetApplyLock(targetRoot, async () => {
    options.signal?.throwIfAborted();
    for (const rel of filtered.touchedPaths) {
      const check = validateNoSymlinkTraversal(targetRoot, rel);
      if (!check.ok) {
        return {
          ok: false,
          merge: "error",
          reason: check.reason,
          touchedPaths: filtered.touchedPaths,
        };
      }
    }
    const patchSymCheck = validatePatchSymlinkSafety(
      targetRoot,
      filtered.sections,
      filtered.touchedPaths,
    );
    if (!patchSymCheck.ok) {
      return {
        ok: false,
        merge: "error",
        reason: patchSymCheck.reason,
        touchedPaths: filtered.touchedPaths,
      };
    }

    const captured = await captureWorkspaceSnapshotTree({
      cwd: options.targetCwd,
      retainTempIndex: true,
    });
    if (!captured.ok) {
      return {
        ok: false,
        merge: "error",
        reason: captured.reason,
        touchedPaths: filtered.touchedPaths,
      };
    }

    const tmpIdx = captured.tempIndexPath!;
    const tmpPatchPath = path.join(
      captured.worktreesDir,
      `.tmp-trial-${randomBytes(6).toString("hex")}.patch`,
    );
    try {
      const preimages = hashTargetPreimages(targetRoot, filtered.touchedPaths);
      fs.writeFileSync(tmpPatchPath, filtered.patch, {
        encoding: "utf8",
        mode: 0o600,
      });
      const trialEnv = {
        ...process.env,
        GIT_INDEX_FILE: tmpIdx,
        GIT_LITERAL_PATHSPECS: "1",
      };
      const seedCopyForProbe = path.join(
        captured.worktreesDir,
        `.tmp-trial-seed-${randomBytes(5).toString("hex")}.idx`,
      );
      if (
        filtered.selectedHunks.length >= 2 &&
        filtered.selectedHunks.length <= 24 &&
        fs.existsSync(tmpIdx)
      ) {
        copyIndexPreservingMtime(tmpIdx, seedCopyForProbe);
      }
      try {
        const applied = await runGitWithEnv(
          ["apply", "-p1", "--cached", "--3way", tmpPatchPath],
          targetRoot,
          { env: trialEnv },
        );
        if (applied.code !== 0) {
          const hunkHint = await localizeConflictingHunks({
            fullPatchText: options.patchText,
            candidateHunks: filtered.selectedHunks,
            seedIndexPath: seedCopyForProbe,
            scratchDir: captured.worktreesDir,
            targetRoot,
          });
          return {
            ok: false,
            merge: "conflict",
            reason:
              "3-way trial merge detected a conflict against current parent workspace (0 files modified).",
            conflicts: `${(applied.stderr || applied.stdout).trim().slice(0, 1800)}${hunkHint}`,
            touchedPaths: filtered.touchedPaths,
          };
        }
        const written = await runGitWithEnv(["write-tree"], targetRoot, {
          env: trialEnv,
        });
        if (written.code !== 0 || !firstLine(written.stdout)) {
          const unmerged = await runGitWithEnv(["ls-files", "-u"], targetRoot, {
            env: trialEnv,
          });
          if (unmerged.code === 0 && unmerged.stdout.trim().length > 0) {
            const hunkHint = await localizeConflictingHunks({
              fullPatchText: options.patchText,
              candidateHunks: filtered.selectedHunks,
              seedIndexPath: seedCopyForProbe,
              scratchDir: captured.worktreesDir,
              targetRoot,
            });
            return {
              ok: false,
              merge: "conflict",
              reason:
                "3-way trial merge left unmerged index stages against current parent workspace.",
              conflicts: `${unmerged.stdout.trim().slice(0, 1800)}${hunkHint}`,
              touchedPaths: filtered.touchedPaths,
            };
          }
          return {
            ok: false,
            merge: "error",
            reason:
              firstLine(written.stderr) ||
              "git write-tree failed after trial merge",
            touchedPaths: filtered.touchedPaths,
          };
        }
        const mergedTreeSha = firstLine(written.stdout);
        rememberVerifiedMergedTree(
          makeMergedTreeCacheKey({
            patch: filtered.patch,
            baseTreeSha: captured.treeSha,
            artifactDigest: options.artifactDigest,
            touchedPaths: filtered.touchedPaths,
            selectedHunks: filtered.selectedHunks,
          }),
          mergedTreeSha,
        );
        const receipt = computeTrialReceipt({
          parentSessionId: options.parentSessionId,
          targetRoot,
          subagentId: options.subagentId,
          generation: options.generation,
          artifactDigest: options.artifactDigest,
          touchedPaths: filtered.touchedPaths,
          selectedHunks: filtered.selectedHunks,
          baseTreeSha: captured.treeSha,
          mergedTreeSha,
          preimages,
        });
        return {
          ok: true,
          merge: "clean",
          repoRoot: targetRoot,
          worktreesDir: captured.worktreesDir,
          headSha: captured.headSha,
          ...(captured.subdir ? { subdir: captured.subdir } : {}),
          baseTreeSha: captured.treeSha,
          mergedTreeSha,
          touchedPaths: filtered.touchedPaths,
          selectedHunks: filtered.selectedHunks,
          fullSelection: filtered.fullSelection,
          selectionComplete: filtered.selectionComplete,
          receipt,
        };
      } finally {
        try {
          fs.rmSync(seedCopyForProbe, { force: true });
        } catch {
          // Best-effort cleanup
        }
      }
    } finally {
      for (const p of [tmpIdx, tmpPatchPath]) {
        try {
          fs.rmSync(p, { force: true });
        } catch {
          // Best-effort temp cleanup
        }
      }
    }
  });
}

type RollbackDiskState =
  | { readonly kind: "absent" }
  | { readonly kind: "symlink"; readonly target: string }
  | { readonly kind: "file"; readonly data: Buffer; readonly mode: number }
  | { readonly kind: "other" };

function readRollbackDiskState(abs: string): RollbackDiskState {
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!st) return { kind: "absent" };
  if (st.isSymbolicLink()) {
    return { kind: "symlink", target: fs.readlinkSync(abs) };
  }
  if (st.isFile()) {
    return { kind: "file", data: fs.readFileSync(abs), mode: st.mode & 0o777 };
  }
  return { kind: "other" };
}

function sameRollbackDiskState(a: RollbackDiskState, b: RollbackDiskState) {
  if (a.kind !== b.kind) return false;
  if (a.kind === "symlink" && b.kind === "symlink") {
    return a.target === b.target;
  }
  if (a.kind === "file" && b.kind === "file") return a.data.equals(b.data);
  return true;
}

/**
 * Recomputes (index-only) the blob each touched path would hold after this
 * patch applied cleanly. `undefined` means the expected result is unknown, so
 * no changed path can be proven to be ours.
 */
async function expectedAppliedEntries(options: {
  readonly targetRoot: string;
  readonly preApplyIndexPath: string;
  readonly patchPath: string;
  readonly paths: readonly string[];
}) {
  const env = {
    ...process.env,
    GIT_INDEX_FILE: options.preApplyIndexPath,
    GIT_LITERAL_PATHSPECS: "1",
  };
  const applied = await runGitWithEnv(
    ["apply", "-p1", "--cached", "--3way", options.patchPath],
    options.targetRoot,
    { env },
  );
  if (applied.code !== 0) return undefined;
  const listed = await runGitWithEnv(
    ["ls-files", "-s", "-z", "--", ...options.paths],
    options.targetRoot,
    { env },
  );
  if (listed.code !== 0) return undefined;
  const entries = new Map<
    string,
    { readonly oid: string; readonly stage: string }
  >();
  for (const record of listed.stdout.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [, oid = "", stage = ""] = record.slice(0, tab).split(" ");
    entries.set(record.slice(tab + 1), { oid, stage });
  }
  return entries;
}

async function hashRollbackDiskState(
  targetRoot: string,
  rel: string,
  state: RollbackDiskState,
) {
  if (state.kind === "file") {
    const res = await runGitWithEnv(
      ["hash-object", "--stdin", `--path=${rel}`],
      targetRoot,
      { input: state.data },
    );
    return res.code === 0 ? firstLine(res.stdout) : undefined;
  }
  if (state.kind === "symlink") {
    const res = await runGitWithEnv(["hash-object", "--stdin"], targetRoot, {
      input: state.target,
    });
    return res.code === 0 ? firstLine(res.stdout) : undefined;
  }
  return undefined;
}

/**
 * Rolls back a failed working-tree apply WITHOUT clobbering concurrent external
 * edits: a path is restored only when it still holds its preimage (no-op) or
 * exactly the content this patch would have produced. Anything else (an
 * external write, conflict markers merged over external content, unknown
 * expected result) is preserved and reported.
 */
async function rollbackOwnedPaths(options: {
  readonly targetRoot: string;
  readonly preimages: ReadonlyMap<string, RollbackDiskState>;
  readonly preApplyIndexPath: string;
  readonly patchPath: string;
}) {
  const preserved: string[] = [];
  const failed: string[] = [];
  const changed: [string, RollbackDiskState, RollbackDiskState][] = [];
  for (const [rel, pre] of options.preimages) {
    let current: RollbackDiskState;
    try {
      current = readRollbackDiskState(path.resolve(options.targetRoot, rel));
    } catch {
      failed.push(rel);
      continue;
    }
    if (!sameRollbackDiskState(current, pre)) changed.push([rel, pre, current]);
  }
  if (changed.length === 0) return { preserved, failed };
  const expected = await expectedAppliedEntries({
    targetRoot: options.targetRoot,
    preApplyIndexPath: options.preApplyIndexPath,
    patchPath: options.patchPath,
    paths: changed.map(([rel]) => rel),
  });
  for (const [rel, pre, current] of changed) {
    const abs = path.resolve(options.targetRoot, rel);
    let owned = false;
    if (expected) {
      const entry = expected.get(rel);
      if (!entry) {
        owned = current.kind === "absent";
      } else if (entry.stage === "0") {
        const oid = await hashRollbackDiskState(
          options.targetRoot,
          rel,
          current,
        );
        owned = oid !== undefined && oid === entry.oid;
      }
    }
    // Re-read right before mutating so a write that landed during hashing is not destroyed.
    let rechecked: RollbackDiskState;
    try {
      rechecked = readRollbackDiskState(abs);
    } catch {
      failed.push(rel);
      continue;
    }
    if (!owned || !sameRollbackDiskState(rechecked, current)) {
      preserved.push(rel);
      continue;
    }
    try {
      if (pre.kind === "absent") {
        fs.rmSync(abs, { force: true });
      } else if (pre.kind === "symlink") {
        fs.rmSync(abs, { force: true });
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.symlinkSync(pre.target, abs);
      } else if (pre.kind === "file") {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, pre.data, { mode: pre.mode });
      } else {
        failed.push(rel);
      }
    } catch {
      failed.push(rel);
    }
  }
  return { preserved, failed };
}

export async function applyWorkspaceHandoff(options: {
  readonly patchText: string;
  readonly targetCwd: string;
  readonly paths?: readonly string[];
  readonly hunks?: readonly number[];
  readonly dryRun?: boolean;
  readonly expect?: ExpectTrialBinding;
  readonly signal?: AbortSignal;
  readonly authorize?: () => void;
}): Promise<ApplyHandoffResult> {
  options.signal?.throwIfAborted();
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
  let targetSubdir: string | undefined;
  try {
    const realTargetCwd = fs.realpathSync.native(options.targetCwd);
    const relSub = path.relative(targetRoot, realTargetCwd);
    if (
      relSub &&
      relSub !== "." &&
      !relSub.startsWith("..") &&
      !path.isAbsolute(relSub)
    ) {
      targetSubdir = relSub;
    }
  } catch {
    targetSubdir = undefined;
  }

  let filtered: ReturnType<typeof filterUnifiedDiff>;
  try {
    filtered = filterUnifiedDiff(options.patchText, {
      paths: options.paths,
      hunks: options.hunks,
      subdir: targetSubdir,
    });
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  return withTargetApplyLock(targetRoot, async () => {
    options.signal?.throwIfAborted();
    for (const rel of filtered.touchedPaths) {
      const check = validateNoSymlinkTraversal(targetRoot, rel);
      if (!check.ok) {
        return {
          ok: false,
          reason: check.reason,
          touchedPaths: filtered.touchedPaths,
        };
      }
    }
    const patchSymCheck = validatePatchSymlinkSafety(
      targetRoot,
      filtered.sections,
      filtered.touchedPaths,
    );
    if (!patchSymCheck.ok) {
      return {
        ok: false,
        reason: patchSymCheck.reason,
        touchedPaths: filtered.touchedPaths,
      };
    }

    const scratchDir = path.join(commonDir, ...WORKTREE_DIR_SEGMENTS);
    fs.mkdirSync(scratchDir, { recursive: true });
    const token = randomBytes(6).toString("hex");
    const tmpSeedIdx = path.join(scratchDir, `.tmp-apply-seed-${token}.idx`);
    const tmpDryIdx = path.join(scratchDir, `.tmp-apply-dry-${token}.idx`);
    const tmpPatchPath = path.join(scratchDir, `.tmp-apply-${token}.patch`);
    const tmpPreApplyIdx = path.join(scratchDir, `.tmp-apply-pre-${token}.idx`);

    try {
      if (fs.existsSync(targetIndexPath)) {
        copyIndexPreservingMtime(targetIndexPath, tmpSeedIdx);
      }
      fs.writeFileSync(tmpPatchPath, filtered.patch, {
        encoding: "utf8",
        mode: 0o600,
      });

      const seedEnv = {
        ...process.env,
        GIT_INDEX_FILE: tmpSeedIdx,
        GIT_LITERAL_PATHSPECS: "1",
      };
      if (!options.expect) {
        if (filtered.touchedPaths.length > 0) {
          const existingOnDisk: string[] = [];
          const missingOnDisk: string[] = [];
          for (const rel of filtered.touchedPaths) {
            const abs = path.resolve(targetRoot, rel);
            if (fs.lstatSync(abs, { throwIfNoEntry: false })) {
              existingOnDisk.push(rel);
            } else {
              missingOnDisk.push(rel);
            }
          }
          if (existingOnDisk.length > 0) {
            const seedAdd = await runGitWithEnv(
              ["update-index", "--add", "--replace", "-z", "--stdin"],
              targetRoot,
              {
                env: seedEnv,
                input: `${existingOnDisk.join("\0")}\0`,
              },
            );
            if (seedAdd.code !== 0) {
              return {
                ok: false,
                reason:
                  firstLine(seedAdd.stderr) ||
                  "Could not seed ephemeral index for 3-way merge.",
                touchedPaths: filtered.touchedPaths,
              };
            }
          }
          if (missingOnDisk.length > 0) {
            const seedRm = await runGitWithEnv(
              ["update-index", "--remove", "-z", "--stdin"],
              targetRoot,
              {
                env: seedEnv,
                input: `${missingOnDisk.join("\0")}\0`,
              },
            );
            if (seedRm.code !== 0) {
              return {
                ok: false,
                reason:
                  firstLine(seedRm.stderr) ||
                  "Could not update ephemeral index deletions for 3-way merge.",
                touchedPaths: filtered.touchedPaths,
              };
            }
          }
        }

        if (fs.existsSync(tmpSeedIdx)) {
          copyIndexPreservingMtime(tmpSeedIdx, tmpDryIdx);
        }
        const dryEnv = {
          ...process.env,
          GIT_INDEX_FILE: tmpDryIdx,
          GIT_LITERAL_PATHSPECS: "1",
        };

        // Phase 1: Pure index-only 3-way merge preflight (NEVER touches target working tree!)
        const preflight = await runGitWithEnv(
          ["apply", "-p1", "--cached", "--3way", tmpPatchPath],
          targetRoot,
          { env: dryEnv },
        );
        const dryUnmerged =
          preflight.code === 0
            ? await runGitWithEnv(["ls-files", "-u"], targetRoot, {
                env: dryEnv,
              })
            : undefined;
        if (
          preflight.code !== 0 ||
          !dryUnmerged ||
          dryUnmerged.code !== 0 ||
          dryUnmerged.stdout.trim().length > 0
        ) {
          const hunkHint = await localizeConflictingHunks({
            fullPatchText: options.patchText,
            candidateHunks: filtered.selectedHunks,
            seedIndexPath: tmpSeedIdx,
            scratchDir,
            targetRoot,
          });
          const rawConflict =
            preflight.code !== 0
              ? preflight.stderr || preflight.stdout
              : (dryUnmerged?.stdout ?? "");
          return {
            ok: false,
            reason:
              "3-way patch preflight detected a merge conflict (0 files modified).",
            conflicts: `${rawConflict.trim().slice(0, 1800)}${hunkHint}`,
            touchedPaths: filtered.touchedPaths,
          };
        }
      }

      if (options.expect) {
        const expectedBuf = Buffer.from(options.expect.receipt.trim(), "utf8");
        const snapNow = await captureWorkspaceSnapshotTree({
          cwd: targetRoot,
          retainTempIndex: true,
        });
        if (!snapNow.ok) {
          return {
            ok: false,
            stale: true,
            reason: `Could not verify trial receipt against current workspace (${snapNow.reason}).`,
            touchedPaths: filtered.touchedPaths,
          };
        }
        const casIdx = snapNow.tempIndexPath!;
        try {
          // CRITICAL: Seed Phase 2's working-tree index (`tmpSeedIdx`) from the exact
          // pre-merge snapshot index (`casIdx`) BEFORE `casApply` mutates or deletes `casIdx`!
          if (fs.existsSync(casIdx)) {
            copyIndexPreservingMtime(casIdx, tmpSeedIdx);
          }
          const preimagesNow = hashTargetPreimages(
            targetRoot,
            filtered.touchedPaths,
          );
          const cacheKey = makeMergedTreeCacheKey({
            patch: filtered.patch,
            baseTreeSha: snapNow.treeSha,
            artifactDigest: options.expect.artifactDigest,
            touchedPaths: filtered.touchedPaths,
            selectedHunks: filtered.selectedHunks,
          });
          let mergedTreeNow = verifiedMergedTreeCache.get(cacheKey) ?? "";
          if (!mergedTreeNow) {
            const casEnv = {
              ...process.env,
              GIT_INDEX_FILE: casIdx,
              GIT_LITERAL_PATHSPECS: "1",
            };
            const casApply = await runGitWithEnv(
              ["apply", "-p1", "--cached", "--3way", tmpPatchPath],
              targetRoot,
              { env: casEnv },
            );
            const casTree =
              casApply.code === 0
                ? await runGitWithEnv(["write-tree"], targetRoot, {
                    env: casEnv,
                  })
                : undefined;
            mergedTreeNow =
              casTree && casTree.code === 0 ? firstLine(casTree.stdout) : "";
            if (mergedTreeNow) {
              rememberVerifiedMergedTree(cacheKey, mergedTreeNow);
            }
          }
          const actualReceipt = mergedTreeNow
            ? computeTrialReceipt({
                parentSessionId: options.expect.parentSessionId,
                targetRoot,
                subagentId: options.expect.subagentId,
                generation: options.expect.generation,
                artifactDigest: options.expect.artifactDigest,
                touchedPaths: filtered.touchedPaths,
                selectedHunks: filtered.selectedHunks,
                baseTreeSha: snapNow.treeSha,
                mergedTreeSha: mergedTreeNow,
                preimages: preimagesNow,
              })
            : "";
          const actualBuf = Buffer.from(actualReceipt, "utf8");
          const matches =
            expectedBuf.length === actualBuf.length &&
            timingSafeEqual(expectedBuf, actualBuf);
          if (!matches) {
            return {
              ok: false,
              stale: true,
              reason: `Stale trial receipt (${options.expect.receipt}): parent workspace or selected patch changed since trial (current tree ${snapNow.treeSha.slice(0, 8)}). Re-run agent({ op: "trial", id: "${options.expect.subagentId}", generation: ${options.expect.generation} }) before applying.`,
              touchedPaths: filtered.touchedPaths,
            };
          }
        } finally {
          try {
            fs.rmSync(casIdx, { force: true });
          } catch {
            // Best-effort cleanup
          }
        }
      }

      if (options.dryRun) {
        return {
          ok: true,
          dryRun: true,
          repoRoot: targetRoot,
          touchedPaths: filtered.touchedPaths,
          selectedHunks: filtered.selectedHunks,
        };
      }

      options.signal?.throwIfAborted();

      // Snapshot in-memory preimages so any unexpected Phase 2 failure rolls back cleanly.
      const preimages = new Map<string, RollbackDiskState>();
      for (const rel of filtered.touchedPaths) {
        preimages.set(
          rel,
          readRollbackDiskState(path.resolve(targetRoot, rel)),
        );
      }
      // Keep the pre-apply seed index so a failed Phase 2 can recompute exactly
      // which post-apply blobs this patch could have produced (rollback ownership).
      if (fs.existsSync(tmpSeedIdx)) {
        copyIndexPreservingMtime(tmpSeedIdx, tmpPreApplyIdx);
      }

      // Phase 2: Apply 3-way merge to target working tree using ephemeral seed index
      // (preserving targetRoot's real `.git/index` byte-for-byte!).
      options.authorize?.();
      const applied = await runGitWithEnv(
        ["apply", "-p1", "--3way", tmpPatchPath],
        targetRoot,
        { env: seedEnv },
      );
      if (applied.code !== 0) {
        const rollback = await rollbackOwnedPaths({
          targetRoot,
          preimages,
          preApplyIndexPath: tmpPreApplyIdx,
          patchPath: tmpPatchPath,
        });
        const rollbackParts: string[] = [];
        if (rollback.failed.length > 0) {
          rollbackParts.push(`could not restore ${rollback.failed.join(", ")}`);
        }
        if (rollback.preserved.length > 0) {
          rollbackParts.push(
            `preserved concurrently modified path(s) ${rollback.preserved.join(", ")} — on-disk content matches neither the preimage nor this patch's result, so it was left untouched`,
          );
        }
        const rollbackStatus =
          rollback.failed.length > 0
            ? `rollback incomplete: ${rollbackParts.join("; ")} — check git status`
            : rollback.preserved.length > 0
              ? `rolled back patch writes; ${rollbackParts.join("; ")} — inspect with git status`
              : "changes rolled back";
        return {
          ok: false,
          reason: `git apply --3way failed unexpectedly after clean preflight (${rollbackStatus}).`,
          conflicts: (applied.stderr || applied.stdout).trim().slice(0, 2048),
          touchedPaths: filtered.touchedPaths,
          ...(rollback.preserved.length > 0
            ? { preservedPaths: rollback.preserved }
            : {}),
          ...(rollback.failed.length > 0
            ? { failedPaths: rollback.failed }
            : {}),
        };
      }

      return {
        ok: true,
        dryRun: false,
        repoRoot: targetRoot,
        touchedPaths: filtered.touchedPaths,
        selectedHunks: filtered.selectedHunks,
      };
    } finally {
      for (const p of [tmpSeedIdx, tmpDryIdx, tmpPreApplyIdx, tmpPatchPath]) {
        try {
          fs.rmSync(p, { force: true });
        } catch {
          // Best effort
        }
      }
    }
  });
}
