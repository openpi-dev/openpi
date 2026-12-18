import { projectReviewEvidence, type ReviewIndex } from "./review-verification.ts";
import { observeReviewFile } from "../runtime/verification-receipts.ts";
import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import {
  access,
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { promisify } from "node:util";
import { disableGitFilters } from "../../extensions/shared/git-filters.ts";
import {
  WEB_MAX_GIT_REVIEW_DIFF_BYTES,
  WEB_MAX_GIT_REVIEW_FILES,
  WEB_MAX_SNAPSHOT_BYTES,
  REVIEW_TEXT_BYTES,
  REVIEW_TEXT_LINES,
  type WebReviewText,
  type WebGitReviewFile,
  type WebGitReviewBranches,
  type WebGitReviewFileStatus,
  type WebGitReviewResult,
  type WebGitReviewSnapshot,
  type WebGitReviewSource,
  jsonByteLength,
} from "../protocol/types.ts";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const GIT_REVIEW_MAX_SUMMARY_FILES = 10_000;

function reviewFileLimit(options?: GitReviewReadOptions) {
  return options?.summary && options.offset !== undefined ? GIT_REVIEW_MAX_SUMMARY_FILES : WEB_MAX_GIT_REVIEW_FILES;
}
const GIT_REVIEW_BASELINE_VERSION = 2;
export const GIT_REVIEW_MAX_BASELINES = 64;
export const GIT_REVIEW_MAX_BASELINE_BYTES = 4 * 1024 * 1024;
export const GIT_REVIEW_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

type GitEnvironment = Record<string, string | undefined>;

interface GitReviewBaselineMetadata {
  version: typeof GIT_REVIEW_BASELINE_VERSION;
  sessionPath: string;
  cwd: string;
  repositoryRoot?: string;
  repositoryObjects?: string;
  status:
    | "ready"
    | "not_git_repository"
    | "unborn_repository"
    | "git_failed";
}

export interface GitReviewService {
  capture(sessionPath: string, cwd: string): Promise<void>;
  read(sessionPath: string, cwd: string, options?: GitReviewReadOptions): Promise<WebGitReviewResult>;
  dispose?(): Promise<void>;
}

export interface GitReviewReadOptions {
  evidence?: { index: ReviewIndex; current: () => boolean | Promise<boolean> };
  offset?: number;
  expectedRevision?: string;
  source?: WebGitReviewSource;
  filePath?: string;
  summary?: boolean;
  baseRef?: string;
}

interface GitReviewBaselineLimits {
  maxBaselines?: number;
  maxBaselineBytes?: number;
  maxTotalBytes?: number;
}

async function gitBytes(cwd: string, args: string[], environment?: GitEnvironment) {
  const env = {
    ...process.env,
    ...environment,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "diff.external",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "diff.trustExitCode",
    GIT_CONFIG_VALUE_1: "false",
  };
  const filters = args[0] === "diff" || args[0] === "add"
    ? await disableGitFilters(cwd, { timeout: GIT_TIMEOUT_MS, env })
    : [];
  const { stdout } = await execFileAsync(
    "git",
    [
      "-C", cwd, "--no-pager", "--no-optional-locks",
      "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
      ...filters,
      ...args,
    ],
    {
      encoding: "buffer",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      env,
    },
  );
  return stdout;
}

// NUL-delimited names must round-trip before they can become filesystem paths.
function decodeGitRecords(bytes: Uint8Array) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

async function git(cwd: string, args: string[], environment?: GitEnvironment) {
  const bytes = await gitBytes(cwd, args, environment);
  return args.includes("-z") ? decodeGitRecords(bytes) : bytes.toString("utf8");
}

function cleanLine(value: string) {
  return value.trim() || null;
}

function canonicalSessionPath(path: string) {
  return path.startsWith("current:") ? path : resolve(path);
}

async function pathBytes(path: string, limit = Number.POSITIVE_INFINITY) {
  let metadata: Awaited<ReturnType<typeof lstat>>;
  try {
    metadata = await lstat(path);
  } catch {
    return 0;
  }
  if (metadata.isFile()) return metadata.size;
  if (!metadata.isDirectory()) return 0;
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (!entry.isFile() && !entry.isDirectory()) continue;
    total += await pathBytes(join(path, entry.name), limit - total);
    if (total > limit) break;
  }
  return total;
}

async function dirtyWorkingTreeBytes(root: string, limit: number) {
  const hasHead = await refExists(root, "HEAD");
  const tracked = await git(
    root,
    hasHead
      ? ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", "HEAD", "--"]
      : ["ls-files", "-z", "--cached"],
  );
  const untracked = await git(root, [
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
  ]);
  const paths = new Set(
    `${tracked}${untracked}`.split("\0").filter(Boolean),
  );
  let total = 0;
  for (const path of paths) {
    const target = resolve(root, path);
    const child = relative(root, target);
    if (!child || child.startsWith("..") || isAbsolute(child)) continue;
    try {
      const metadata = await lstat(target);
      if (!metadata.isFile()) continue;
      total += metadata.size;
      if (total >= limit) break;
    } catch {
      // Deleted files do not add objects to the isolated baseline.
    }
  }
  return total;
}

async function refExists(root: string, revision: string) {
  try {
    await git(root, ["rev-parse", "--verify", "--quiet", revision]);
    return true;
  } catch {
    return false;
  }
}

function branchLabel(ref: string) {
  return ref.replace(/^refs\/(?:heads|remotes)\//u, "");
}

async function branchExists(root: string, ref: string) {
  if (ref.length > 1024 || !/^refs\/(?:heads|remotes)\/.+/u.test(ref) || /[\u0000-\u0020\u007f]/u.test(ref)) return false;
  try {
    await git(root, ["show-ref", "--verify", "--quiet", ref]);
    // Symbolic aliases are not concrete comparison choices.
    return !(await git(root, ["symbolic-ref", "--quiet", ref]).catch(() => ""));
  } catch { return false; }
}

async function reviewBranches(root: string, currentBranch: string | null, selected?: string) {
  const output = await git(root, ["for-each-ref", "--count=201", "--format=%(refname)%00%(symref)", "refs/heads/", "refs/remotes/"]);
  const lines = output.split("\n").filter(Boolean);
  const options = lines.flatMap(line => {
    const [ref, symbolic] = line.split("\0");
    return ref && !symbolic && ref.length <= 1024 ? [{ ref, label: branchLabel(ref) }] : [];
  }).slice(0, 200);
  if (selected && !options.some(option => option.ref === selected)) {
    if (options.length === 200) options.pop();
    options.push({ ref: selected, label: branchLabel(selected) });
  }
  return { currentBranch, options, truncated: lines.length > 200 || lines.some(line => line.split("\0")[0]!.length > 1024) };
}

async function baseBranch(root: string) {
  const remoteHead = cleanLine(
    await git(root, [
      "symbolic-ref",
      "--quiet",
      "refs/remotes/origin/HEAD",
    ]).catch(() => ""),
  );
  const candidates = [
    remoteHead,
    "refs/remotes/origin/main",
    "refs/remotes/origin/master",
    "refs/heads/main",
    "refs/heads/master",
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (await branchExists(root, candidate)) return candidate;
  }
  return null;
}

function fileStatus(code: string): WebGitReviewFileStatus {
  if (code === "A") return "added";
  if (code === "M" || code === "T") return "modified";
  if (code === "D") return "deleted";
  if (code === "R") return "renamed";
  if (code === "C") return "copied";
  return "unknown";
}

function parseRawStatus(output: string) {
  const fields = output.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const files: Array<
    Pick<WebGitReviewFile, "path" | "previousPath" | "status"> & { preimage?: string }
  > = [];
  for (let index = 0; index < fields.length; ) {
    const [mode, nextMode, oid, , rawCode] = fields[index++]!.split(" ");
    const code = rawCode?.charAt(0) ?? "";
    const preimage = /^100(?:644|755)$/u.test(nextMode ?? "") &&
      ((code === "M" && /^:100(?:644|755)$/u.test(mode!) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(oid!) && !/^0+$/u.test(oid!)) ||
       (code === "A" && mode === ":000000" && /^0+$/u.test(oid!)))
      ? mode + ":" + oid : undefined;
    if (code === "R" || code === "C") {
      const previousPath = fields[index++];
      const path = fields[index++];
      if (!previousPath || !path) break;
      files.push({ path, previousPath, status: fileStatus(code) });
      continue;
    }
    const path = fields[index++];
    if (!path) break;
    files.push({ path, status: fileStatus(code), preimage });
  }
  return files;
}

function splitDiff(diff: string) {
  if (!diff.trim()) return [];
  const starts: number[] = [];
  for (const match of diff.matchAll(/^diff --git /gmu)) starts.push(match.index);
  if (starts.length === 0) return [diff];
  return starts.map((start, index) =>
    diff.slice(start, starts[index + 1] ?? diff.length),
  );
}

export function countGitDiffLines(diff: string) {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

function dedupe(files: WebGitReviewFile[]) {
  const byPath = new Map<string, WebGitReviewFile>();
  for (const file of files) {
    const previous = byPath.get(file.path);
    if (!previous) {
      byPath.set(file.path, file);
      continue;
    }
    const diff = `${previous.diff}${file.diff}`;
    byPath.set(file.path, {
      ...file,
      previousPath: file.previousPath ?? previous.previousPath,
      diff,
      diffTruncated: file.diffTruncated || previous.diffTruncated,
      additions: previous.additions + file.additions,
      deletions: previous.deletions + file.deletions,
      ...((previous.statsUnavailable || file.statsUnavailable) ? { statsUnavailable: previous.statsUnavailable ?? file.statsUnavailable } : {}),
    });
  }
  return [...byPath.values()];
}

// Request-local observations never enter the summary wire format.
interface DetailObservation {
  path: string;
  matches: number;
  preimage?: string;
  stamp?: string;
  content?: Awaited<ReturnType<typeof readRegular>>;
}

async function trackedChanges(
  root: string,
  comparisons: string[][],
  environment?: GitEnvironment,
  options: GitReviewReadOptions = {},
  observation?: DetailObservation,
) {
  const files: WebGitReviewFile[] = [];
  let diffBytes = 0;
  let truncated = false;
  const identity = createHash("sha256");
  for (const comparison of comparisons) {
    const flags = [
      "--no-color", "--no-ext-diff", "--no-textconv",
      "--find-renames", "--full-index", "--no-abbrev", "-z",
    ];
    const raw = () => git(root, ["diff", ...flags, "--raw", ...comparison, "--"], environment);
    let status: string;
    let diff: string;
    if (options.summary) {
      [status, diff] = await Promise.all([
        raw(),
        git(root, ["diff", ...flags, "--numstat", ...comparison, "--"], environment),
      ]);
    } else {
      let paths: string[] = [];
      if (options.filePath) {
        // Discover renames before applying a pathspec: filtering to the new
        // path first removes the source from Git's rename detection.
        const selected = parseRawStatus(await raw()).filter(file => file.path === options.filePath);
        paths = [...new Set(selected.flatMap(file => file.previousPath ? [file.previousPath, file.path] : [file.path]))];
        if (paths.length === 0) continue;
      }
      const output = await gitBytes(root, [
        "diff", ...flags, "--raw", "--patch", ...comparison, "--",
        ...paths.map(path => `:(literal)${path}`),
      ], environment);
      // Git separates NUL-delimited raw records from the patch with an extra
      // NUL. Both projections now describe the same native diff invocation.
      const separator = output.indexOf("\0\0");
      if (output.length && separator < 0) throw new Error("Missing Git raw/patch boundary");
      status = separator < 0 ? "" : decodeGitRecords(output.subarray(0, separator + 1));
      diff = separator < 0 ? "" : output.toString("utf8", separator + 2);
    }
    identity.update(JSON.stringify(comparison)).update("\0").update(status).update("\0");
    const entries = parseRawStatus(status);
    const chunks = options.summary ? [] : splitDiff(diff);
    const stats = new Map<string, { additions: number; deletions: number; binary: boolean }>();
    if (options.summary) {
      const records = diff.split("\0");
      for (let index = 0; index < records.length; index++) {
        const record = records[index]!;
        const first = record.indexOf("\t");
        const second = record.indexOf("\t", first + 1);
        if (first < 0 || second < 0) continue;
        let path = record.slice(second + 1);
        if (!path) { index++; path = records[++index] ?? ""; }
        stats.set(path, { additions: Number(record.slice(0, first)) || 0, deletions: Number(record.slice(first + 1, second)) || 0, binary: record.slice(0, first) === "-" });
      }
    }
    for (const [index, { preimage, ...entry }] of entries.entries()) {
      if (observation && observation.path === entry.path) {
        observation.matches++;
        observation.preimage = preimage;
      }
      if (options.filePath && entry.path !== options.filePath) continue;
      const body = chunks[index] ?? "";
      if (files.length >= reviewFileLimit(options)) {
        truncated = true;
        break;
      }
      const bodyBytes = jsonByteLength(body);
      const includeDiff =
        diffBytes + bodyBytes <= WEB_MAX_GIT_REVIEW_DIFF_BYTES;
      files.push({
        ...entry,
        ...(options.summary ? { diffLoaded: false } : { diffLoaded: true }),
        diff: includeDiff ? body : "",
        diffTruncated: !includeDiff,
        ...(!options.summary ? { binary: /^Binary files .* differ$/mu.test(body) } : {}),
        ...(options.summary ? stats.get(entry.path) ?? { additions: 0, deletions: 0, statsUnavailable: "content_limit" as const } : countGitDiffLines(body)),
      });
      if (includeDiff) diffBytes += bodyBytes;
      else truncated = true;
    }
  }
  return { files: dedupe(files), diffBytes, truncated, identity: identity.digest("hex") };
}

function untrackedDiff(path: string, bytes: Buffer) {
  const header = [`diff --git a/${path} b/${path}`, "new file mode 100644"];
  if (bytes.includes(0))
    return [...header, `Binary files /dev/null and b/${path} differ`, ""].join(
      "\n",
    );
  const text = bytes.toString("utf8").replace(/\r\n/gu, "\n");
  if (!isUtf8(bytes))
    return [...header, `Binary files /dev/null and b/${path} differ`, ""].join(
      "\n",
    );
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length === 0)
    return [...header, "--- /dev/null", `+++ b/${path}`, ""].join("\n");
  return [
    ...header,
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
    ...(text.endsWith("\n") ? [] : ["\\ No newline at end of file"]),
    "",
  ].join("\n");
}

// Skip malformed records individually so other files remain reviewable.
// A partial listing must never be treated as evidence that a file disappeared.
export function untrackedPaths(output: Buffer, filePath?: string) {
  const paths: string[] = [];
  let incomplete = false;
  for (let start = 0; start < output.length;) {
    const end = output.indexOf(0, start);
    if (end < 0) return { paths, incomplete: true };
    const bytes = output.subarray(start, end);
    start = end + 1;
    if (!isUtf8(bytes)) {
      incomplete = true;
      continue;
    }
    const path = bytes.toString("utf8");
    if (path && (!filePath || path === filePath)) paths.push(path);
  }
  return { paths, incomplete };
}

async function untrackedChanges(
  root: string,
  room: number,
  diffByteRoom: number,
  environment?: GitEnvironment,
  options: GitReviewReadOptions = {},
  observation?: DetailObservation,
) {
  const { paths, incomplete } = untrackedPaths(await gitBytes(root, [
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
  ], environment), options.filePath);
  const files: WebGitReviewFile[] = [];
  let diffBytes = 0;
  let truncated = incomplete || paths.length > room;
  let summaryBytes = 0;
  let summaryReads = 0;
  for (const path of paths.slice(0, Math.max(0, room))) {
    if (observation && observation.path === path) {
      observation.matches++;
      observation.preimage = "untracked";
    }
    const target = resolve(root, path);
    const child = relative(root, target);
    if (!child || child.startsWith("..") || isAbsolute(child)) {
      truncated = true;
      continue;
    }
    if (options.summary) {
      const file: WebGitReviewFile = { path, status: "untracked", diff: "", diffLoaded: false, diffTruncated: false, additions: 0, deletions: 0, statsUnavailable: "content_limit" };
      // Count text without building a patch or copying the workspace. The list remains available past the budget.
      if (summaryReads < 2000 && summaryBytes < 8 * 1024 * 1024) {
        summaryReads++;
        const metadata = await lstat(target).catch(() => undefined);
        // Nonblocking also protects the lstat/open race with a FIFO or device.
        const handle = metadata?.isFile()
          ? await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined)
          : undefined;
        if (handle) {
          try {
            const before = await handle.stat();
            if (before.isFile() && before.size <= 1024 * 1024 && summaryBytes + before.size <= 8 * 1024 * 1024) {
              summaryBytes += before.size;
              const buffer = Buffer.alloc(before.size + 1);
              const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
              const after = await handle.stat();
              if (bytesRead === before.size && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs) {
                const bytes = buffer.subarray(0, bytesRead);
                const text = bytes.toString("utf8");
                file.binary = bytes.includes(0) || !isUtf8(bytes);
                file.additions = file.binary || !text ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
                delete file.statsUnavailable;
              }
            }
          } catch { /* Unknown counts are not zero counts. */ }
          finally { await handle.close(); }
        }
      }
      files.push(file);
      continue;
    }
    const content = await readRegular(root, path, WEB_MAX_GIT_REVIEW_DIFF_BYTES);
    if (observation && observation.path === path) observation.content = content;
    const bytes = content.bytes ?? null;
    const fullDiff = bytes ? untrackedDiff(path, bytes) : "";
    const fullDiffBytes = jsonByteLength(fullDiff);
    const includeDiff =
      bytes !== null && diffBytes + fullDiffBytes <= diffByteRoom;
    files.push({
      path,
      status: "untracked",
      diff: includeDiff ? fullDiff : "",
      diffTruncated: !includeDiff,
      ...(bytes ? { binary: bytes.includes(0) || !isUtf8(bytes) } : {}),
      ...countGitDiffLines(fullDiff),
    });
    if (includeDiff) diffBytes += fullDiffBytes;
    else truncated = true;
  }
  return { files, diffBytes, truncated };
}

function stamp(info: import("node:fs").BigIntStats) {
  return [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join();
}

async function readRegular(root: string, path: string, limit: number) {
  const unsafe = { reason: "unsafe_path" as const, bytes: undefined };
  const changed = { reason: "concurrent_change" as const, bytes: undefined };
  try {
    const canonical = await realpath(root);
    const target = resolve(canonical, path);
    if (relative(canonical, target).split(sep).join("/") !== path ||
        path.split("/").includes("..") || await realpath(target) !== target) return unsafe;
    const before = await lstat(target, { bigint: true });
    if (!before.isFile()) return unsafe;
    if (before.size > BigInt(limit)) return { reason: "too_large" as const, bytes: undefined };
    const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const identity = stamp(before);
      if (stamp(await handle.stat({ bigint: true })) !== identity) return changed;
      const buffer = Buffer.alloc(Number(before.size) + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== buffer.length - 1 || stamp(await handle.stat({ bigint: true })) !== identity ||
          stamp(await lstat(target, { bigint: true })) !== identity || await realpath(target) !== target) return changed;
      return { bytes: buffer.subarray(0, bytesRead), identity };
    } finally { await handle.close(); }
  } catch { return changed; }
}

async function reviewText(
  cwd: string, snapshot: WebGitReviewSnapshot, file: WebGitReviewFile,
  prior: DetailObservation, observed: DetailObservation,
): Promise<WebReviewText> {
  const unavailable = (reason: Extract<WebReviewText, { available: false }>["reason"]) => ({ available: false as const, reason });
  if (snapshot.comparison === "staged" || snapshot.comparison === "session") return unavailable("unsupported_source");
  if (file.status === "deleted") return unavailable("deleted");
  if (file.previousPath || file.status === "copied" || file.status === "renamed") return unavailable("renamed");
  if (file.binary) return unavailable("binary");
  if (prior.matches !== 1 || observed.matches !== 1 || prior.preimage !== observed.preimage)
    return unavailable("incomplete");
  const root = await realpath(snapshot.repositoryRoot);
  const child = relative(await realpath(cwd), resolve(root, file.path));
  if (!observed.preimage || !child || child.startsWith("..") || isAbsolute(child)) return unavailable("unsafe_path");
  const content = observed.content ?? await readRegular(root, file.path, REVIEW_TEXT_BYTES);
  if (!content.bytes) return unavailable(content.reason);
  if (content.identity !== prior.stamp) return unavailable("concurrent_change");
  const bytes = content.bytes;
  if (bytes.length > REVIEW_TEXT_BYTES) return unavailable("too_large");
  if (file.diffTruncated || !file.diff) return unavailable("incomplete");
  if (bytes.includes(0)) return unavailable("binary");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return unavailable("binary"); }
  if (text.split("\n").length - Number(text.endsWith("\n")) > REVIEW_TEXT_LINES) return unavailable("too_large");
  return {
    available: true, text, bytes: bytes.length,
    contentIdentity: createHash("sha256").update(bytes).digest("hex"),
    gitBase: JSON.stringify([snapshot.comparisonIdentity, observed.preimage]),
  };
}

export function boundReviewText(result: Extract<WebGitReviewResult, { ok: true }>) {
  for (const file of result.snapshot.files) {
    if (!file.reviewText || jsonByteLength(result) <= WEB_MAX_SNAPSHOT_BYTES) continue;
    file.reviewText = { available: false, reason: "response_limit" };
    if (jsonByteLength(result) > WEB_MAX_SNAPSHOT_BYTES) delete file.reviewText;
  }
}

function boundSnapshot(snapshot: WebGitReviewSnapshot, branches?: WebGitReviewBranches) {
  while (
    jsonByteLength({ ok: true, snapshot, branches }) > WEB_MAX_SNAPSHOT_BYTES &&
    snapshot.files.some((file) => file.diff)
  ) {
    let file: WebGitReviewFile | undefined;
    for (let index = snapshot.files.length - 1; index >= 0; index--) {
      const candidate = snapshot.files[index];
      if (!candidate?.diff) continue;
      file = candidate;
      break;
    }
    if (!file) break;
    file.diff = "";
    file.diffTruncated = true;
    snapshot.truncated = true;
  }
  while (
    jsonByteLength({ ok: true, snapshot, branches }) > WEB_MAX_SNAPSHOT_BYTES &&
    snapshot.files.length > 0
  ) {
    snapshot.files.pop();
    snapshot.truncated = true;
  }
  snapshot.additions = snapshot.files.reduce(
    (total, file) => total + file.additions,
    0,
  );
  snapshot.deletions = snapshot.files.reduce(
    (total, file) => total + file.deletions,
    0,
  );
  return snapshot;
}

type ReviewOptions = {
  baseline?: {
    index: string;
    objects: string;
    repositoryObjects: string;
  };
} & GitReviewReadOptions;

export function readGitReview(cwd: string, options?: ReviewOptions) {
  return readComparison(cwd, options);
}

async function readComparison(cwd: string, options?: ReviewOptions, observation?: DetailObservation): Promise<WebGitReviewResult> {
  let branches: WebGitReviewBranches | undefined;
  try {
    if (options?.baseRef !== undefined && (options.baseline || (options.source ?? "branch") !== "branch")) return { ok: false, reason: "git_failed" };
    if (options?.filePath && options.expectedRevision) {
      // A lazy detail must belong to the summary the operator pinned. Git has
      // external writers: compare bounded native observations before/after,
      // rather than claiming an atomic snapshot or caching a second diff store.
      const summaryOptions = { ...options, filePath: undefined, expectedRevision: undefined, summary: true, offset: 0 };
      const prior: DetailObservation = { path: options.filePath, matches: 0 };
      const observed: DetailObservation = { path: options.filePath, matches: 0 };
      const before = await readComparison(cwd, summaryOptions, prior);
      if (!before.ok) return before;
      if (before.snapshot.revision !== options.expectedRevision) return { ok: false, reason: "revision_changed", ...(before.branches ? { branches: before.branches } : {}) };
      const detail = await readComparison(cwd, { ...options, expectedRevision: undefined }, observed);
      if (!detail.ok) return detail;
      const file = detail.snapshot.files.find(f => f.path === options.filePath);
      if (file && !options.summary) {
        if (before.snapshot.comparisonIdentity !== detail.snapshot.comparisonIdentity)
          return { ok: false, reason: "revision_changed" };
        file.reviewText = await reviewText(cwd, detail.snapshot, file, prior, observed);
      }
      const final: DetailObservation = { path: options.filePath, matches: 0 };
      const after = await readComparison(cwd, summaryOptions, final);
      if (!after.ok) return after;
      if (after.snapshot.revision !== options.expectedRevision || prior.stamp !== final.stamp) return { ok: false, reason: "revision_changed", ...(after.branches ? { branches: after.branches } : {}) };
      const result = { ...detail, summaryRevision: options.expectedRevision };
      boundReviewText(result);
      return result;
    }
    if (options?.offset !== undefined && (!options.summary || !Number.isSafeInteger(options.offset) || options.offset < 0 || options.offset >= GIT_REVIEW_MAX_SUMMARY_FILES || options.filePath)) return { ok: false, reason: "git_failed" };
    const root = cleanLine(
      await git(cwd, ["rev-parse", "--show-toplevel"]),
    );
    if (!root) return { ok: false, reason: "not_git_repository" };
    if (options?.filePath) {
      const child = relative(root, resolve(root, options.filePath));
      if (isAbsolute(options.filePath) || !child || child === ".." || child.startsWith("../") || child.startsWith("..\\") || options.filePath.includes("\0"))
        return { ok: false, reason: "git_failed" };
    }
    const source = options?.baseline ? "session" : options?.source ?? "branch";
    const currentBranch = cleanLine(
      await git(root, ["branch", "--show-current"]),
    );
    const head = cleanLine(await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => ""));
    const environment = options?.baseline
      ? {
          GIT_INDEX_FILE: options.baseline.index,
          GIT_OBJECT_DIRECTORY: options.baseline.objects,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: [
            options.baseline.repositoryObjects,
            process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
          ]
            .filter(Boolean)
            .join(delimiter),
        }
      : undefined;
    let base: string | null = null;
    if (source === "branch") {
      if (!head) return { ok: false, reason: "unborn_repository", branches: await reviewBranches(root, currentBranch) };
      if (options?.baseRef !== undefined) {
        if (!(await branchExists(root, options.baseRef))) return { ok: false, reason: "invalid_base_branch", branches: await reviewBranches(root, currentBranch) };
        base = options.baseRef;
      } else base = await baseBranch(root);
      branches = await reviewBranches(root, currentBranch, base ?? undefined);
      if (!base) return { ok: false, reason: "base_branch_unavailable", branches };
    }
    const baseCommit = base
      ? (await git(root, ["rev-parse", "--verify", `${base}^{commit}`])).trim()
      : null;
    const mergeBase =
      baseCommit && head
        ? cleanLine(await git(root, ["merge-base", baseCommit, head]))
        : null;
    const tracked = await trackedChanges(
      root,
      options?.baseline
        ? [[]]
        : source === "unstaged"
          ? [[]]
          : source === "staged"
            ? [head ? ["--cached", head] : ["--cached", "--root"]]
        : mergeBase
          ? [[mergeBase]]
          : [head ? ["--cached", head] : ["--cached", "--root"], []],
      environment,
      options,
      observation,
    );
    const untracked = source === "staged" ? { files: [], diffBytes: 0, truncated: false } : await untrackedChanges(
      root,
      reviewFileLimit(options) - tracked.files.length,
      WEB_MAX_GIT_REVIEW_DIFF_BYTES - tracked.diffBytes,
      environment,
      options,
      observation,
    );
    const allFiles = dedupe([...tracked.files, ...untracked.files]);
    const paged = options?.summary && options.offset !== undefined;
    if (paged) allFiles.sort((a, b) => a.path.localeCompare(b.path, "en", { numeric: true }));
    const incomplete = tracked.truncated || untracked.truncated;
    const offset = options?.offset ?? 0;
    const comparisonIdentity = createHash("sha256").update(JSON.stringify([
      await realpath(cwd), await realpath(root), source, currentBranch, head, base, baseCommit, mergeBase,
    ])).digest("hex");
    const snapshot = boundSnapshot({
      comparisonIdentity,
      repositoryRoot: root,
      currentBranch,
      baseBranch: base,
      comparison: source,
      revision: "0".repeat(64),
      files: paged ? allFiles.slice(offset, offset + WEB_MAX_GIT_REVIEW_FILES) : allFiles,
      additions: 0,
      deletions: 0,
      truncated: incomplete,
      ...(options?.summary ? { totals: {
        additions: allFiles.reduce((sum, file) => sum + file.additions, 0),
        deletions: allFiles.reduce((sum, file) => sum + file.deletions, 0),
        complete: !incomplete && allFiles.every((file) => !file.statsUnavailable),
      } } : {}),
      ...(paged ? { listComplete: !incomplete, ...(!incomplete ? { totalFiles: allFiles.length } : {}) } : {}),
    }, branches);
    const fileIdentities: string[][] = [];
    if (options?.summary && source !== "staged") {
      const identityFiles = paged ? allFiles : snapshot.files;
      // Bound filesystem fan-out even when the summary spans many pages.
      for (let index = 0; index < identityFiles.length; index += 64) {
        fileIdentities.push(...await Promise.all(identityFiles.slice(index, index + 64).map(async file => {
          try {
            const info = await lstat(resolve(root, file.path), { bigint: true });
            if (observation?.path === file.path) observation.stamp = stamp(info);
            return [file.path, String(info.size), String(info.mtimeNs), String(info.ctimeNs)];
          } catch { return [file.path, "missing"]; }
        })));
      }
    }
    const revision = createHash("sha256")
      .update(
        JSON.stringify({
          root,
          source,
          comparisonIdentity,
          trackedIdentity: tracked.identity,
          fileIdentities,
          currentBranch,
          base,
          head,
          mergeBase,
          totals: snapshot.totals,
          files: (paged ? allFiles : snapshot.files).map(
            ({ path, previousPath, status, diff, diffTruncated, additions, deletions }) => ({
              path,
              previousPath,
              status,
              diff,
              diffTruncated,
              additions,
              deletions,
            }),
          ),
        }),
      )
      .digest("hex");
    snapshot.revision = revision;
    if (paged) {
      if (options.expectedRevision && options.expectedRevision !== revision) return { ok: false, reason: "revision_changed" };
      const next = offset + snapshot.files.length;
      if (next < allFiles.length && next > offset) snapshot.nextOffset = next;
    }
    if (options?.summary && options.evidence) {
      try {
        const { index, current } = options.evidence;
        const identities = new Map<string, string>();
        // Index blobs and workspace bytes have different identities. Bind only
        // paths observed by file tools under this exact repository root.
        if (source !== "staged" && (await realpath(cwd)) === (await realpath(root))) {
          const stamps = new Map(fileIdentities.map(([path, ...stamp]) => [path, stamp.join()]));
          const files = snapshot.files.filter(f => index.writes.has(f.path) && !f.binary && !f.previousPath);
          for (let i = 0; i < files.length; i += 8) {
            await Promise.all(files.slice(i, i + 8).map(async ({ path }) => {
              const identity = await observeReviewFile(root, path);
              if (identity && identity.stamp.join() === stamps.get(path)) identities.set(path, identity.hash);
            }));
          }
        }
        if (await current()) snapshot.verification = projectReviewEvidence(index, snapshot.files, identities);
      } catch { /* Git revision, pagination and diff stay independent. */ }
    }
    return {
      ok: true,
      snapshot,
      ...(branches ? { branches } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/not a git repository/iu.test(message))
      return { ok: false, reason: "not_git_repository" };
    if (/bad revision|unknown revision|ambiguous argument 'HEAD'/iu.test(message))
      return { ok: false, reason: "unborn_repository" };
    return { ok: false, reason: "git_failed", ...(branches ? { branches } : {}) };
  }
}

export class GitReviewBaselineStore implements GitReviewService {
  private readonly directory: string;
  private readonly maxBaselines: number;
  private readonly maxBaselineBytes: number;
  private readonly maxTotalBytes: number;
  private readonly captures = new Map<string, Promise<void>>();
  private maintenance = Promise.resolve();

  constructor(
    sessionDirectory: string,
    baselineDirectory = join(
      dirname(resolve(sessionDirectory)),
      ".openpi-git-review-baselines",
    ),
    limits: GitReviewBaselineLimits = {},
  ) {
    this.directory = baselineDirectory;
    this.maxBaselines =
      limits.maxBaselines ?? GIT_REVIEW_MAX_BASELINES;
    this.maxBaselineBytes =
      limits.maxBaselineBytes ?? GIT_REVIEW_MAX_BASELINE_BYTES;
    this.maxTotalBytes =
      limits.maxTotalBytes ?? GIT_REVIEW_MAX_TOTAL_BYTES;
    for (const [name, value] of [
      ["maxBaselines", this.maxBaselines],
      ["maxBaselineBytes", this.maxBaselineBytes],
      ["maxTotalBytes", this.maxTotalBytes],
    ] as const) {
      if (!Number.isSafeInteger(value) || value <= 0)
        throw new Error(`Git review ${name} must be a positive integer`);
    }
  }

  private key(sessionPath: string, cwd: string) {
    return createHash("sha256")
      .update(`${resolve(cwd)}\0${sessionPath}`)
      .digest("hex");
  }

  private paths(sessionPath: string, cwd: string) {
    const key = this.key(sessionPath, cwd);
    return {
      key,
      index: join(this.directory, `${key}.index`),
      objects: join(this.directory, `${key}.objects`),
      metadata: join(this.directory, `${key}.json`),
    };
  }

  private async metadata(path: string) {
    try {
      const value = JSON.parse(
        await readFile(path, "utf8"),
      ) as Partial<GitReviewBaselineMetadata>;
      if (
        value.version !== GIT_REVIEW_BASELINE_VERSION ||
        typeof value.sessionPath !== "string" ||
        typeof value.cwd !== "string" ||
        ![
          "ready",
          "not_git_repository",
          "unborn_repository",
          "git_failed",
        ].includes(value.status ?? "")
      ) {
        return undefined;
      }
      if (
        value.status === "ready" &&
        (typeof value.repositoryRoot !== "string" ||
          typeof value.repositoryObjects !== "string")
      ) {
        return undefined;
      }
      return value as GitReviewBaselineMetadata;
    } catch {
      return undefined;
    }
  }

  private async writeMetadata(
    path: string,
    metadata: GitReviewBaselineMetadata,
  ) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(metadata)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private failureReason(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (/not a git repository/iu.test(message))
      return "not_git_repository" as const;
    if (/bad revision|unknown revision|ambiguous argument 'HEAD'/iu.test(message))
      return "unborn_repository" as const;
    return "git_failed" as const;
  }

  async capture(sessionPath: string, cwd: string) {
    const paths = this.paths(sessionPath, cwd);
    if (await this.metadata(paths.metadata)) return;
    const pending = this.captures.get(paths.key);
    if (pending) return pending;
    const capture = this.serialize(async () => {
      if (await this.metadata(paths.metadata)) return;
      const usage = await this.cleanup([sessionPath]);
      if (usage.baselines >= this.maxBaselines) return;
      const canonicalCwd = resolve(cwd);
      let repositoryRoot: string | undefined;
      try {
        repositoryRoot =
          cleanLine(await git(canonicalCwd, ["rev-parse", "--show-toplevel"])) ??
          undefined;
      } catch {
        // createBaseline records the canonical Git failure reason.
      }
      if (repositoryRoot) {
        const dirtyBytes = await dirtyWorkingTreeBytes(
          repositoryRoot,
          this.maxBaselineBytes,
        ).catch(() => this.maxBaselineBytes);
        if (
          dirtyBytes >= this.maxBaselineBytes ||
          usage.bytes + dirtyBytes > this.maxTotalBytes
        ) {
          return;
        }
      }
      await this.createBaseline(
        paths,
        sessionPath,
        cwd,
        usage.bytes,
      );
    }).finally(() => {
      this.captures.delete(paths.key);
    });
    this.captures.set(paths.key, capture);
    return capture;
  }

  private async createBaseline(
    paths: ReturnType<GitReviewBaselineStore["paths"]>,
    sessionPath: string,
    cwd: string,
    existingBytes: number,
  ) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    const canonicalCwd = resolve(cwd);
    let repositoryRoot: string | undefined;
    let repositoryObjects: string | undefined;
    try {
      repositoryRoot =
        cleanLine(await git(canonicalCwd, ["rev-parse", "--show-toplevel"])) ??
        undefined;
      if (!repositoryRoot) throw new Error("not a git repository");
      const commonDirectory = cleanLine(
        await git(repositoryRoot, ["rev-parse", "--git-common-dir"]),
      );
      if (!commonDirectory) throw new Error("Git common directory unavailable");
      repositoryObjects = join(
        resolve(repositoryRoot, commonDirectory),
        "objects",
      );
      await mkdir(paths.objects, { recursive: true, mode: 0o700 });
      await chmod(paths.objects, 0o700);
      const temporaryIndex = `${paths.index}.${randomUUID()}.tmp`;
      try {
        const environment = {
          GIT_INDEX_FILE: temporaryIndex,
          GIT_OBJECT_DIRECTORY: paths.objects,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: [
            repositoryObjects,
            process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
          ]
            .filter(Boolean)
            .join(delimiter),
        };
        if (await refExists(repositoryRoot, "HEAD"))
          await git(repositoryRoot, ["read-tree", "HEAD"], environment);
        else await git(repositoryRoot, ["read-tree", "--empty"], environment);
        await git(repositoryRoot, ["add", "-A", "--", "."], environment);
        await chmod(temporaryIndex, 0o600);
        await rename(temporaryIndex, paths.index);
      } finally {
        await rm(temporaryIndex, { force: true });
        await rm(`${temporaryIndex}.lock`, { force: true });
      }
      const bytes =
        (await pathBytes(paths.index, this.maxBaselineBytes)) +
        (await pathBytes(paths.objects, this.maxBaselineBytes));
      if (
        bytes > this.maxBaselineBytes ||
        existingBytes + bytes > this.maxTotalBytes
      ) {
        await rm(paths.index, { force: true });
        await rm(paths.objects, { recursive: true, force: true });
        return;
      }
      await this.writeMetadata(paths.metadata, {
        version: GIT_REVIEW_BASELINE_VERSION,
        sessionPath: canonicalSessionPath(sessionPath),
        cwd: canonicalCwd,
        repositoryRoot,
        repositoryObjects,
        status: "ready",
      });
    } catch (error) {
      await rm(paths.index, { force: true });
      await rm(paths.objects, { recursive: true, force: true });
      await this.writeMetadata(paths.metadata, {
        version: GIT_REVIEW_BASELINE_VERSION,
        sessionPath: canonicalSessionPath(sessionPath),
        cwd: canonicalCwd,
        ...(repositoryRoot ? { repositoryRoot } : {}),
        status: this.failureReason(error),
      });
    }
  }

  async read(sessionPath: string, cwd: string, options: GitReviewReadOptions = {}): Promise<WebGitReviewResult> {
    if (options.source && options.source !== "session") return readGitReview(cwd, options);
    await this.capture(sessionPath, cwd);
    return this.readCaptured(sessionPath, cwd, options);
  }

  async readCaptured(sessionPath: string, cwd: string, options: GitReviewReadOptions = {}): Promise<WebGitReviewResult> {
    const paths = this.paths(sessionPath, cwd);
    const metadata = await this.metadata(paths.metadata);
    if (!metadata || metadata.status !== "ready") {
      const reason =
        metadata?.status === "not_git_repository" ||
        metadata?.status === "unborn_repository"
          ? metadata.status
          : "baseline_unavailable";
      return {
        ok: false,
        reason,
      };
    }
    try {
      await Promise.all([access(paths.index), access(paths.objects)]);
    } catch {
      return { ok: false, reason: "baseline_unavailable" };
    }
    const result = await readGitReview(cwd, {
      ...options,
      baseline: {
        index: paths.index,
        objects: paths.objects,
        repositoryObjects: metadata.repositoryObjects!,
      },
    });
    if (
      result.ok &&
      resolve(result.snapshot.repositoryRoot) !==
        resolve(metadata.repositoryRoot!)
    ) {
      return { ok: false, reason: "git_failed" };
    }
    return result;
  }

  async dispose() {
    await Promise.allSettled([...this.captures.values()]);
    await this.serialize(async () => {
      await this.cleanup([]);
    });
  }

  private serialize<T>(operation: () => Promise<T>) {
    const result = this.maintenance.then(operation, operation);
    this.maintenance = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async cleanup(preservedSessionPaths: string[]) {
    let entries: Dirent<string>[];
    try {
      await chmod(this.directory, 0o700);
      entries = await readdir(this.directory, { withFileTypes: true });
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return { baselines: 0, bytes: 0 };
      }
      throw error;
    }
    const preserved = new Set(
      preservedSessionPaths.map(canonicalSessionPath),
    );
    const metadataEntries = entries.filter(
      (entry) => entry.isFile() && /^[a-f0-9]{64}\.json$/u.test(entry.name),
    );
    const retainedKeys = new Set<string>();
    let baselines = 0;
    let bytes = 0;
    for (const entry of metadataEntries) {
      const key = entry.name.slice(0, -".json".length);
      const paths = {
        key,
        index: join(this.directory, `${key}.index`),
        objects: join(this.directory, `${key}.objects`),
        metadata: join(this.directory, entry.name),
      };
      const metadata = await this.metadata(paths.metadata);
      let retained = false;
      if (metadata) {
        const sessionPath = canonicalSessionPath(metadata.sessionPath);
        if (preserved.has(sessionPath)) retained = true;
        else if (!sessionPath.startsWith("current:")) {
          retained = await access(sessionPath).then(
            () => true,
            () => false,
          );
        }
      }
      if (!metadata || !retained) {
        await this.removeBaseline(paths);
        continue;
      }
      if (metadata.status === "ready") {
        const actualBytes =
          (await pathBytes(paths.index, this.maxBaselineBytes)) +
          (await pathBytes(paths.objects, this.maxBaselineBytes));
        if (
          actualBytes === 0 ||
          actualBytes > this.maxBaselineBytes
        ) {
          await this.removeBaseline(paths);
          continue;
        }
        bytes += actualBytes;
      }
      retainedKeys.add(key);
      baselines++;
    }
    for (const entry of entries) {
      const match = /^([a-f0-9]{64})\.(?:index|objects)$/u.exec(entry.name);
      if (match && !retainedKeys.has(match[1]!)) {
        await rm(join(this.directory, entry.name), {
          recursive: entry.isDirectory(),
          force: true,
        });
      } else if (/\.tmp$|\.lock$/u.test(entry.name)) {
        await rm(join(this.directory, entry.name), {
          recursive: entry.isDirectory(),
          force: true,
        });
      }
    }
    return { baselines, bytes };
  }

  private async removeBaseline(
    paths: ReturnType<GitReviewBaselineStore["paths"]>,
  ) {
    await Promise.all([
      rm(paths.index, { force: true }),
      rm(paths.objects, { recursive: true, force: true }),
      rm(paths.metadata, { force: true }),
    ]);
  }
}
