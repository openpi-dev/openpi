import * as fs from "node:fs";
import * as path from "node:path";
import {
  detectWorkspacePythonMinorVersion,
  sanitizeDisplayName,
} from "./workspace-map.ts";

// Only unambiguous SQLite extensions (do not assume `.db` is SQLite).
const SQLITE_EXT_RE = /\.(?:sqlite|sqlite3)$/iu;
const JSON_EXT_RE = /\.json$/iu;
const SOURCEMAP_EXT_RE = /\.map$/iu;
const JSONL_EXT_RE = /\.(?:jsonl|ndjson)$/iu;
const CSV_EXT_RE = /\.(?:csv|tsv)$/iu;
const PYTHON_EXT_RE = /\.py$/iu;
const FCSTD_EXT_RE = /\.fcstd$/iu;
const STL_EXT_RE = /\.stl$/iu;
const STEP_EXT_RE = /\.(?:step|stp)$/iu;
const MAX_CAD_PROBE_BYTES = 100 * 1024 * 1024;
const MAX_ZIP_EOCD_SCAN_BYTES = 65_557;
const MAX_PYTHON_PROBE_BYTES = 128 * 1024;
const PY312_REMOVED_STDLIB_RE =
  /^[ \t]*(?:from[ \t]+(distutils|imp|asynchat|asyncore|smtpd)\b|import[ \t]+(?:[\w.]+[ \t]*,[ \t]*)*(distutils|imp|asynchat|asyncore|smtpd)\b)/mu;
const PY_PRIVATE_HTMLPARSER_IMPORT_RE =
  /^[ \t]*(?:from[ \t]+html\.parser[ \t]+import[^\n]*\b(locatetagend)\b|from[ \t]+(_markupbase)\b|import[ \t]+(?:[\w.]+[ \t]*,[ \t]*)*(_markupbase)\b)/mu;
const PY_PRIVATE_HTMLPARSER_ATTR_RE = /\bhtml\.parser\.(locatetagend)\b/u;
// Skip JSONC / comment-permitting configuration dialects.
const JSONC_DIALECT_PATH_RE =
  /(?:^|\/)(?:(?:ts|js)config(?:\.[^/]+)?|biome|devcontainer|launch|tasks|settings|extensions|keybindings)\.json$|(?:^|\/)\.vscode\/[^/]+\.json$/iu;
const EMPTY_ALLOWED_BASENAME_RE =
  /^(?:__init__\.py|py\.typed|\.gitkeep|\.keep|\.nojekyll|requirements(?:[^/]*)\.txt|\.env(?:\.[^/]+)?)$/iu;
const SQLITE_MAGIC = "SQLite format 3\0";

const MAX_PROBE_FILES = 12;
const MAX_TEXT_PROBE_BYTES = 2 * 1024 * 1024;
const MAX_SQLITE_PROBE_BYTES = 100 * 1024 * 1024;
const MAX_JSONL_LINES = 500;
const MAX_CSV_RECORDS = 200;

export interface DeliverableCandidate {
  readonly created: boolean;
  readonly dev?: bigint;
  readonly ino?: bigint;
}

export function isStructuredDataDeliverablePath(relPath: string): boolean {
  const clean = relPath.trim().replace(/\\/gu, "/");
  if (!clean || JSONC_DIALECT_PATH_RE.test(clean)) return false;
  return isStructuredDataDeliverableBase(path.posix.basename(clean));
}

function isStructuredDataDeliverableBase(base: string): boolean {
  return (
    SQLITE_EXT_RE.test(base) ||
    JSON_EXT_RE.test(base) ||
    SOURCEMAP_EXT_RE.test(base) ||
    JSONL_EXT_RE.test(base) ||
    CSV_EXT_RE.test(base) ||
    FCSTD_EXT_RE.test(base) ||
    STL_EXT_RE.test(base) ||
    STEP_EXT_RE.test(base)
  );
}

export function isApplicableDeliverablePath(
  relPath: string,
  created: boolean,
): boolean {
  if (created) return true;
  const clean = relPath.trim().replace(/\\/gu, "/");
  if (!clean) return false;
  if (JSONC_DIALECT_PATH_RE.test(clean)) return false;
  const base = path.posix.basename(clean);
  return isStructuredDataDeliverableBase(base) || PYTHON_EXT_RE.test(base);
}

interface VerifiedOpenFile {
  readonly rel: string;
  readonly fd: number;
  readonly size: number;
  readonly dev: bigint;
  readonly ino: bigint;
}

/**
 * Opens a contained regular workspace file without following leaf symlinks,
 * blocking on FIFOs, or traversing symlinked directory components, returning
 * an already-open verified file descriptor so callers read the exact validated
 * file without reopening its pathname.
 */
function openContainedRegularFile(
  cwd: string,
  rawRel: string,
  expectedIdentity?: { readonly dev?: bigint; readonly ino?: bigint },
): VerifiedOpenFile | null {
  const noFollow =
    typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  // Fail closed on POSIX platforms lacking O_NOFOLLOW; on Windows O_NOFOLLOW is
  // undefined and ancestor+leaf lstatSync + realpathSync + fstatSync(dev, ino)
  // enforce symlink rejection and workspace containment.
  if (process.platform !== "win32" && noFollow === 0) return null;
  const cleaned = rawRel.trim().replace(/\\/gu, "/");
  if (!cleaned || cleaned.startsWith("/") || cleaned.includes("..")) {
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
  let realCwd: string;
  try {
    realCwd = fs.realpathSync(cwd);
  } catch {
    return null;
  }
  const segments = normalized.split("/");
  // Validate every ancestor directory component is a non-symlink directory inside realCwd.
  let cur = realCwd;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    if (!seg || seg === "." || seg === "..") return null;
    cur = path.join(cur, seg);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    } catch {
      return null;
    }
  }
  const leaf = segments[segments.length - 1]!;
  if (!leaf || leaf === "." || leaf === "..") return null;
  const targetAbs = path.join(cur, leaf);
  try {
    const lst = fs.lstatSync(targetAbs, { bigint: true });
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const realParent = fs.realpathSync(cur);
    if (
      realParent !== realCwd &&
      !realParent.startsWith(`${realCwd}${path.sep}`)
    ) {
      return null;
    }
    const nonBlock =
      typeof fs.constants.O_NONBLOCK === "number" ? fs.constants.O_NONBLOCK : 0;
    const fd = fs.openSync(
      targetAbs,
      fs.constants.O_RDONLY | noFollow | nonBlock,
    );
    try {
      const fst = fs.fstatSync(fd, { bigint: true });
      if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino) {
        fs.closeSync(fd);
        return null;
      }
      if (
        expectedIdentity?.dev !== undefined &&
        expectedIdentity?.ino !== undefined &&
        (fst.dev !== expectedIdentity.dev || fst.ino !== expectedIdentity.ino)
      ) {
        fs.closeSync(fd);
        return null;
      }
      const canonicalRel = path
        .relative(realCwd, path.join(realParent, leaf))
        .split(path.sep)
        .join("/");
      if (
        !canonicalRel ||
        canonicalRel.startsWith("..") ||
        path.isAbsolute(canonicalRel)
      ) {
        fs.closeSync(fd);
        return null;
      }
      return {
        rel: canonicalRel,
        fd,
        size: Number(fst.size),
        dev: fst.dev,
        ino: fst.ino,
      };
    } catch {
      fs.closeSync(fd);
      return null;
    }
  } catch {
    return null;
  }
}

function readCompleteFromFd(
  fd: number,
  expectedSize: number,
  maxBytes: number,
): Buffer | null {
  if (expectedSize < 0 || expectedSize > maxBytes) return null;
  if (expectedSize === 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(expectedSize);
  let offset = 0;
  try {
    while (offset < expectedSize) {
      const n = fs.readSync(fd, buf, offset, expectedSize - offset, offset);
      if (n <= 0) return null; // Short read / truncated concurrently -> fail closed.
      offset += n;
    }
    // Verify file did not grow past expectedSize mid-read.
    const extra = Buffer.allocUnsafe(1);
    if (fs.readSync(fd, extra, 0, 1, expectedSize) !== 0) return null;
    return buf;
  } catch {
    return null;
  }
}

function readPrefixFromFd(fd: number, maxBytes: number): Buffer | null {
  const buf = Buffer.allocUnsafe(maxBytes);
  let offset = 0;
  try {
    while (offset < maxBytes) {
      const n = fs.readSync(fd, buf, offset, maxBytes - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset);
  } catch {
    return null;
  }
}

/**
 * Pure descriptor-bound, zero-subprocess SQLite header check (never spawns CLI,
 * never creates WAL/SHM sidecars, never reopens pathname).
 */
function probeSqliteHeaderFromFd(
  file: VerifiedOpenFile,
  created: boolean,
): string | null {
  if (file.size === 0) {
    return created
      ? `${sanitizeDisplayName(file.rel)} was created during this session but is 0 bytes`
      : null;
  }
  if (file.size > MAX_SQLITE_PROBE_BYTES) return null;
  const header = readPrefixFromFd(file.fd, 100);
  if (!header) return null;
  if (
    header.length < 100 ||
    header.subarray(0, 16).toString("latin1") !== SQLITE_MAGIC
  ) {
    return `${sanitizeDisplayName(file.rel)} does not have a valid SQLite header`;
  }
  // Bytes 16..17 encode database page size (512..32768 power of 2, or 1 meaning 65536).
  const pageSizeRaw = header.readUInt16BE(16);
  const validPageSize =
    pageSizeRaw === 1 ||
    (pageSizeRaw >= 512 &&
      pageSizeRaw <= 32_768 &&
      (pageSizeRaw & (pageSizeRaw - 1)) === 0);
  if (!validPageSize) {
    return `${sanitizeDisplayName(file.rel)} has an invalid SQLite page-size header`;
  }
  return null;
}

function probeJsonFromFd(
  file: VerifiedOpenFile,
  created: boolean,
  requireLeadingBrace: boolean,
): string | null {
  if (file.size === 0) {
    return created
      ? `${sanitizeDisplayName(file.rel)} was created during this session but is 0 bytes`
      : null;
  }
  const buf = readCompleteFromFd(file.fd, file.size, MAX_TEXT_PROBE_BYTES);
  if (!buf) return null;
  const text = buf.toString("utf8");
  if (requireLeadingBrace && !/^\s*\{/u.test(text)) {
    // Skip non-JSON linker/compiler .map files.
    return null;
  }
  try {
    JSON.parse(text);
    return null;
  } catch (err) {
    // Emit ONLY fixed category + numeric offset/line; never leak raw file content.
    const msg = err instanceof Error ? err.message : "";
    const posMatch = /position\s+(\d+)|line\s+(\d+)/iu.exec(msg);
    const loc = posMatch
      ? posMatch[1]
        ? ` at byte ${posMatch[1]}`
        : ` at line ${posMatch[2]}`
      : "";
    return `${sanitizeDisplayName(file.rel)} has invalid JSON syntax${loc}`;
  }
}

function probeJsonlFromFd(
  file: VerifiedOpenFile,
  created: boolean,
): string | null {
  if (file.size === 0) {
    return created
      ? `${sanitizeDisplayName(file.rel)} was created during this session but is 0 bytes`
      : null;
  }
  const buf = readCompleteFromFd(file.fd, file.size, MAX_TEXT_PROBE_BYTES);
  if (!buf) return null;
  const lines = buf.toString("utf8").split("\n");
  let checked = 0;
  for (let i = 0; i < lines.length && checked < MAX_JSONL_LINES; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    checked += 1;
    try {
      JSON.parse(trimmed);
    } catch {
      return `${sanitizeDisplayName(file.rel)} has invalid JSON on line ${i + 1}`;
    }
  }
  return null;
}

/**
 * Stateful RFC-4180 CSV/TSV logical-record scanner: supports multiline quoted
 * fields, escaped double-quotes (`""`), and detects unterminated quotes and
 * ragged logical records without false positives on embedded newlines.
 */
function probeCsvFromFd(
  file: VerifiedOpenFile,
  created: boolean,
): string | null {
  if (file.size === 0) {
    return created
      ? `${sanitizeDisplayName(file.rel)} was created during this session but is 0 bytes`
      : null;
  }
  const buf = readCompleteFromFd(file.fd, file.size, MAX_TEXT_PROBE_BYTES);
  if (!buf) return null;
  const delimiter = file.rel.toLowerCase().endsWith(".tsv") ? "\t" : ",";
  const text = buf.toString("utf8");

  let expectedCols: number | null = null;
  let recordIndex = 0;
  let inQuotes = false;
  let fieldWasQuoted = false;
  let atFieldStart = true;
  let fieldBuf = "";
  const nonFiniteState: {
    first: { readonly literal: string; readonly line: number } | null;
  } = { first: null };
  let cols = 1;
  let hasContentInRecord = false;
  let recordStartLine = 1;
  let currentLine = 1;

  const checkCompletedField = () => {
    if (nonFiniteState.first !== null || recordIndex === 0 || fieldWasQuoted)
      return;
    const trimmed = fieldBuf.trim();
    if (
      trimmed === "NaN" ||
      trimmed === "Infinity" ||
      trimmed === "+Infinity" ||
      trimmed === "-Infinity"
    ) {
      nonFiniteState.first = { literal: trimmed, line: recordStartLine };
    }
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          i += 1;
        } else {
          inQuotes = false;
        }
      } else if (ch === "\n") {
        currentLine += 1;
      }
      continue;
    }

    if (ch === '"' && atFieldStart) {
      inQuotes = true;
      fieldWasQuoted = true;
      atFieldStart = false;
      hasContentInRecord = true;
    } else if (ch === delimiter) {
      checkCompletedField();
      fieldBuf = "";
      fieldWasQuoted = false;
      cols += 1;
      atFieldStart = true;
      hasContentInRecord = true;
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      if (hasContentInRecord) {
        checkCompletedField();
        recordIndex += 1;
        if (expectedCols === null) {
          expectedCols = cols;
        } else if (cols !== expectedCols) {
          return `${sanitizeDisplayName(file.rel)} has ragged row at line ${recordStartLine} (${cols} cols vs header ${expectedCols})`;
        }
        if (recordIndex >= MAX_CSV_RECORDS) {
          return nonFiniteState.first
            ? `${sanitizeDisplayName(file.rel)} contains non-finite numeric literal (${nonFiniteState.first.literal}) at line ${nonFiniteState.first.line}`
            : null;
        }
      }
      fieldBuf = "";
      fieldWasQuoted = false;
      currentLine += 1;
      recordStartLine = currentLine;
      cols = 1;
      atFieldStart = true;
      hasContentInRecord = false;
    } else {
      if (!fieldWasQuoted && fieldBuf.length < 24) {
        fieldBuf += ch;
      }
      atFieldStart = false;
      hasContentInRecord = true;
    }
  }

  if (inQuotes) {
    return `${sanitizeDisplayName(file.rel)} has an unterminated quoted field starting at line ${recordStartLine}`;
  }
  if (hasContentInRecord && recordIndex < MAX_CSV_RECORDS) {
    checkCompletedField();
    if (expectedCols !== null && cols !== expectedCols) {
      return `${sanitizeDisplayName(file.rel)} has ragged row at line ${recordStartLine} (${cols} cols vs header ${expectedCols})`;
    }
  }
  if (nonFiniteState.first !== null) {
    return `${sanitizeDisplayName(file.rel)} contains non-finite numeric literal (${nonFiniteState.first.literal}) at line ${nonFiniteState.first.line}`;
  }
  return null;
}

/**
 * O(n) single-pass Python string & comment stripper. Replaces `#` comments and
 * single/double/triple-quoted string bodies with spaces while preserving
 * newlines so docstrings and string literals never trigger false import checks.
 */
function stripPythonStringsAndComments(source: string): string {
  const out: string[] = [];
  const n = source.length;
  let i = 0;
  while (i < n) {
    const ch = source[i]!;
    if (ch === "#") {
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const triple = source[i + 1] === ch && source[i + 2] === ch;
      const delimLen = triple ? 3 : 1;
      i += delimLen;
      out.push(" ");
      while (i < n) {
        const c = source[i]!;
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === "\n") {
          out.push("\n");
          i += 1;
          if (!triple) break;
          continue;
        }
        if (
          c === ch &&
          (!triple || (source[i + 1] === ch && source[i + 2] === ch))
        ) {
          i += delimLen;
          break;
        }
        i += 1;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

function probePythonStdlibCompatFromFd(
  file: VerifiedOpenFile,
  created: boolean,
  isPy312OrNewer: boolean,
): string | null {
  const base = path.posix.basename(file.rel);
  if (file.size === 0) {
    return created && !EMPTY_ALLOWED_BASENAME_RE.test(base)
      ? `${sanitizeDisplayName(file.rel)} was created during this session but is 0 bytes`
      : null;
  }
  const readBytes = Math.min(file.size, MAX_PYTHON_PROBE_BYTES);
  const buf = readPrefixFromFd(file.fd, readBytes);
  if (!buf) return null;
  const codeOnly = stripPythonStringsAndComments(buf.toString("utf8"));
  const privImport = PY_PRIVATE_HTMLPARSER_IMPORT_RE.exec(codeOnly);
  const privAttr = privImport
    ? null
    : PY_PRIVATE_HTMLPARSER_ATTR_RE.exec(codeOnly);
  if (privImport || privAttr) {
    const sym =
      privImport?.[1] ??
      privImport?.[2] ??
      privImport?.[3] ??
      privAttr?.[1] ??
      "private internal";
    return `${sanitizeDisplayName(file.rel)} imports private CPython stdlib internal (${sym}) that breaks across Python 3.12 runtimes`;
  }
  if (isPy312OrNewer) {
    const removed = PY312_REMOVED_STDLIB_RE.exec(codeOnly);
    if (removed) {
      const mod = removed[1] ?? removed[2] ?? "removed stdlib";
      return `${sanitizeDisplayName(file.rel)} imports stdlib module (${mod}) removed in Python 3.12`;
    }
  }
  return null;
}

function probeFcstdFromFd(
  file: VerifiedOpenFile,
  created: boolean,
): string | null {
  const label = sanitizeDisplayName(file.rel);
  if (file.size === 0) {
    return created ? `${label} is empty (0 bytes)` : null;
  }
  if (file.size > MAX_CAD_PROBE_BYTES) return null;
  if (file.size < 22) {
    return `${label} is truncated (${file.size} bytes, too small for a valid FreeCAD ZIP archive)`;
  }
  try {
    const magic = Buffer.alloc(4);
    const n = fs.readSync(file.fd, magic, 0, 4, 0);
    if (
      n < 4 ||
      magic[0] !== 0x50 ||
      magic[1] !== 0x4b ||
      (magic[2] !== 0x03 && magic[2] !== 0x05) ||
      (magic[3] !== 0x04 && magic[3] !== 0x06)
    ) {
      return `${label} lacks a valid ZIP header for a FreeCAD .FCStd archive`;
    }
    const tailLen = Math.min(file.size, MAX_ZIP_EOCD_SCAN_BYTES);
    const tailOffset = file.size - tailLen;
    const tail = Buffer.alloc(tailLen);
    const tailRead = fs.readSync(file.fd, tail, 0, tailLen, tailOffset);
    let eocdPos = -1;
    for (let i = tailRead - 22; i >= 0; i--) {
      if (
        tail[i] === 0x50 &&
        tail[i + 1] === 0x4b &&
        tail[i + 2] === 0x05 &&
        tail[i + 3] === 0x06
      ) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos < 0) {
      return `${label} has no ZIP end-of-central-directory record (truncated or corrupt archive)`;
    }
    const cdSize = tail.readUInt32LE(eocdPos + 12);
    const cdOffset = tail.readUInt32LE(eocdPos + 16);
    if (cdSize === 0) {
      return `${label} ZIP archive is empty and missing Document.xml`;
    }
    if (cdSize <= 2 * 1024 * 1024 && cdOffset + cdSize <= file.size) {
      const cd = Buffer.alloc(cdSize);
      const cdRead = fs.readSync(file.fd, cd, 0, cdSize, cdOffset);
      if (cdRead === cdSize) {
        let pos = 0;
        let parsed = 0;
        let foundDocumentXml = false;
        while (pos + 46 <= cd.length && parsed < 4096) {
          if (
            cd[pos] !== 0x50 ||
            cd[pos + 1] !== 0x4b ||
            cd[pos + 2] !== 0x01 ||
            cd[pos + 3] !== 0x02
          ) {
            break;
          }
          const nameLen = cd.readUInt16LE(pos + 28);
          const extraLen = cd.readUInt16LE(pos + 30);
          const commentLen = cd.readUInt16LE(pos + 32);
          const nameStart = pos + 46;
          const nameEnd = nameStart + nameLen;
          if (nameEnd > cd.length) break;
          if (
            cd.subarray(nameStart, nameEnd).toString("utf8") === "Document.xml"
          ) {
            foundDocumentXml = true;
            break;
          }
          pos = nameEnd + extraLen + commentLen;
          parsed += 1;
        }
        if (!foundDocumentXml && parsed < 4096) {
          return `${label} ZIP archive is missing Document.xml`;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

function probeStlFromFd(
  file: VerifiedOpenFile,
  created: boolean,
): string | null {
  const label = sanitizeDisplayName(file.rel);
  if (file.size === 0) {
    return created ? `${label} is empty (0 bytes)` : null;
  }
  if (file.size > MAX_CAD_PROBE_BYTES) return null;
  try {
    const headLen = Math.min(file.size, 512);
    const head = Buffer.alloc(headLen);
    const n = fs.readSync(file.fd, head, 0, headLen, 0);
    if (n < 5) {
      return `${label} is truncated (${file.size} bytes)`;
    }
    const headText = head.subarray(0, n).toString("utf8");
    const looksAscii =
      /^\s*solid\b/u.test(headText) && /\bfacet\s+normal\b/iu.test(headText);
    if (looksAscii) {
      const tailLen = Math.min(file.size, 512);
      const tail = Buffer.alloc(tailLen);
      const tRead = fs.readSync(file.fd, tail, 0, tailLen, file.size - tailLen);
      if (!/\bendsolid\b/iu.test(tail.subarray(0, tRead).toString("utf8"))) {
        return `${label} ASCII STL is missing closing endsolid marker`;
      }
      return null;
    }
    if (file.size < 84) {
      return `${label} is too small (${file.size} bytes) for a valid binary STL mesh`;
    }
    const triCount = head.readUInt32LE(80);
    if (triCount === 0) {
      return `${label} binary STL contains 0 triangles`;
    }
    const expectedBytes = 84 + 50 * triCount;
    if (expectedBytes !== file.size) {
      return `${label} binary STL size (${file.size} bytes) disagrees with header triangle count (${triCount} -> expected ${expectedBytes} bytes)`;
    }
  } catch {
    return null;
  }
  return null;
}

function probeStepFromFd(
  file: VerifiedOpenFile,
  created: boolean,
): string | null {
  const label = sanitizeDisplayName(file.rel);
  if (file.size === 0) {
    return created ? `${label} is empty (0 bytes)` : null;
  }
  if (file.size > MAX_CAD_PROBE_BYTES) return null;
  try {
    const headLen = Math.min(file.size, 512);
    const head = Buffer.alloc(headLen);
    const hRead = fs.readSync(file.fd, head, 0, headLen, 0);
    if (
      !/^(?:\uFEFF)?\s*ISO-10303-21;/u.test(
        head.subarray(0, hRead).toString("utf8"),
      )
    ) {
      return `${label} lacks required STEP header ISO-10303-21;`;
    }
    const tailLen = Math.min(file.size, 512);
    const tail = Buffer.alloc(tailLen);
    const tRead = fs.readSync(file.fd, tail, 0, tailLen, file.size - tailLen);
    if (
      !tail.subarray(0, tRead).toString("utf8").includes("END-ISO-10303-21;")
    ) {
      return `${label} lacks closing STEP marker END-ISO-10303-21;`;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Deterministic, zero-LLM-cost, zero-subprocess physical invariant probe for
 * session-mutated deliverables. Reads directly from verified O_NOFOLLOW +
 * O_NONBLOCK descriptors with full identity checks, bounded to <= 15ms.
 */
export function probeDeliverableInvariants(
  cwd: string,
  deliverables: ReadonlyMap<string, DeliverableCandidate>,
  options?: {
    readonly pythonVersion?: { major: number; minor: number } | null;
    readonly budgetMs?: number;
  },
): string[] {
  if (!cwd || deliverables.size === 0) return [];
  const budgetMs =
    typeof options?.budgetMs === "number" &&
    Number.isFinite(options.budgetMs) &&
    options.budgetMs > 0
      ? options.budgetMs
      : 15;
  const deadlineMs = performance.now() + budgetMs;
  const findings: string[] = [];
  let applicableProbed = 0;

  // Prioritize structured data deliverables over Python/generic files so source edits never starve data checks.
  const ordered = [...deliverables.entries()]
    .filter(([rel, meta]) => isApplicableDeliverablePath(rel, meta.created))
    .sort(([relA], [relB]) => {
      const aStruct = isStructuredDataDeliverableBase(path.posix.basename(relA))
        ? 0
        : 1;
      const bStruct = isStructuredDataDeliverableBase(path.posix.basename(relB))
        ? 0
        : 1;
      return aStruct - bStruct;
    });

  let cachedPy312: boolean | undefined;
  const isPy312OrNewer = () => {
    if (cachedPy312 === undefined) {
      const ver =
        options?.pythonVersion !== undefined
          ? options.pythonVersion
          : detectWorkspacePythonMinorVersion(cwd);
      cachedPy312 =
        ver !== null && (ver.major > 3 || (ver.major === 3 && ver.minor >= 12));
    }
    return cachedPy312;
  };

  for (const [rel, meta] of ordered) {
    if (applicableProbed >= MAX_PROBE_FILES || performance.now() >= deadlineMs)
      break;
    const file = openContainedRegularFile(cwd, rel, meta);
    if (!file) continue;
    applicableProbed += 1;
    try {
      const base = path.posix.basename(file.rel);
      if (SQLITE_EXT_RE.test(base)) {
        const f = probeSqliteHeaderFromFd(file, meta.created);
        if (f) findings.push(f);
      } else if (
        JSON_EXT_RE.test(base) &&
        !JSONC_DIALECT_PATH_RE.test(file.rel)
      ) {
        const f = probeJsonFromFd(file, meta.created, false);
        if (f) findings.push(f);
      } else if (SOURCEMAP_EXT_RE.test(base)) {
        const f = probeJsonFromFd(file, meta.created, true);
        if (f) findings.push(f);
      } else if (JSONL_EXT_RE.test(base)) {
        const f = probeJsonlFromFd(file, meta.created);
        if (f) findings.push(f);
      } else if (CSV_EXT_RE.test(base)) {
        const f = probeCsvFromFd(file, meta.created);
        if (f) findings.push(f);
      } else if (FCSTD_EXT_RE.test(base)) {
        const f = probeFcstdFromFd(file, meta.created);
        if (f) findings.push(f);
      } else if (STL_EXT_RE.test(base)) {
        const f = probeStlFromFd(file, meta.created);
        if (f) findings.push(f);
      } else if (STEP_EXT_RE.test(base)) {
        const f = probeStepFromFd(file, meta.created);
        if (f) findings.push(f);
      } else if (PYTHON_EXT_RE.test(base)) {
        const f = probePythonStdlibCompatFromFd(
          file,
          meta.created,
          isPy312OrNewer(),
        );
        if (f) findings.push(f);
      } else if (
        meta.created &&
        file.size === 0 &&
        !EMPTY_ALLOWED_BASENAME_RE.test(base)
      ) {
        findings.push(
          `${sanitizeDisplayName(file.rel)} was created during this session but is 0 bytes`,
        );
      }
    } finally {
      try {
        fs.closeSync(file.fd);
      } catch {
        // Best-effort descriptor close.
      }
    }
    if (findings.length >= 3) break;
  }

  return findings;
}
