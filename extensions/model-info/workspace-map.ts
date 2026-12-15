import * as fs from "node:fs";
import * as path from "node:path";

const IGNORED_NAMES = new Set([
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
  ".DS_Store",
  ".idea",
  ".vscode",
]);

const MAX_LINE_COUNT_FILE_BYTES = 128 * 1024;
const DEFAULT_MAX_CHARS = 1_100;
const SMALL_REPO_FILE_CAP = 45;
const MAX_TOP_ENTRIES = 28;
const MAX_SUB_ENTRIES = 6;
const MAX_EXPANDED_DIRS = 8;

const HEADER_LINE =
  "# Initial partial workspace listing (not exhaustive; +N or (N entries) means omitted items):";

const UNSAFE_DISPLAY_CHARS_RE =
  /[\r\n\t\x00-\x1f\x7f\u2028\u2029\u200E\u200F\u202A-\u202E\u2066-\u2069]+/gu;

export function sanitizeDisplayName(name: string): string {
  return name
    .replace(UNSAFE_DISPLAY_CHARS_RE, " ")
    .replace(/[<>]/gu, "_")
    .trim();
}

function formatCompactSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MiB`;
}

function describeFile(fullPath: string, name: string): string {
  const safeName = sanitizeDisplayName(name);
  let fd: number | undefined;
  try {
    const noFollow =
      typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    if (noFollow === 0) {
      const lst = fs.lstatSync(fullPath);
      if (lst.isSymbolicLink() || !lst.isFile()) return safeName;
    }
    fd = fs.openSync(fullPath, fs.constants.O_RDONLY | noFollow);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return safeName;
    if (st.size === 0) return `${safeName} (0B)`;
    if (st.size <= MAX_LINE_COUNT_FILE_BYTES) {
      const buf = Buffer.allocUnsafe(st.size);
      let offset = 0;
      while (offset < st.size) {
        const read = fs.readSync(fd, buf, offset, st.size - offset, null);
        if (read <= 0) break;
        offset += read;
      }
      const slice = offset === buf.length ? buf : buf.subarray(0, offset);
      const probeLen = Math.min(slice.length, 512);
      let binary = false;
      for (let i = 0; i < probeLen; i++) {
        if (slice[i] === 0) {
          binary = true;
          break;
        }
      }
      if (!binary) {
        let lines = 1;
        for (let i = 0; i < slice.length; i++) {
          if (slice[i] === 10) lines += 1;
        }
        if (slice.length > 0 && slice[slice.length - 1] === 10) {
          lines = Math.max(1, lines - 1);
        }
        return st.size >= 16 * 1024
          ? `${safeName} (${lines}L, ${formatCompactSize(st.size)})`
          : `${safeName} (${lines}L)`;
      }
    }
    return `${safeName} (${formatCompactSize(st.size)})`;
  } catch {
    return safeName;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors on read-only descriptors.
      }
    }
  }
}

function listVisibleEntries(dirPath: string): fs.Dirent[] | null {
  try {
    return fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter(
        (entry) => !IGNORED_NAMES.has(entry.name) && !entry.isSymbolicLink(),
      )
      .sort((a, b) => {
        const aDir = a.isDirectory() ? 0 : 1;
        const bDir = b.isDirectory() ? 0 : 1;
        if (aDir !== bDir) return aDir - bDir;
        return a.name.localeCompare(b.name);
      });
  } catch {
    return null;
  }
}

function describeChildEntry(parentDir: string, child: fs.Dirent): string {
  const fullPath = path.join(parentDir, child.name);
  if (child.isDirectory()) {
    const safeName = sanitizeDisplayName(child.name);
    const grandChildren = listVisibleEntries(fullPath);
    if (grandChildren === null) return `${safeName}/ (unreadable)`;
    return grandChildren.length === 0
      ? `${safeName}/ (0)`
      : `${safeName}/ (${grandChildren.length} entries)`;
  }
  return describeFile(fullPath, child.name);
}

function formatExpandedDirLine(
  safeDirName: string,
  fullPath: string,
  children: readonly fs.Dirent[],
  subCap: number,
  maxLineChars?: number,
): string {
  const prefix = `${safeDirName}/: `;
  const limit = Math.min(children.length, subCap);
  const items: string[] = [];
  for (let i = 0; i < limit; i++) {
    items.push(describeChildEntry(fullPath, children[i]!));
  }
  const extraCount = children.length - limit;
  const full = `${prefix}${items.join(", ")}${extraCount > 0 ? `, +${extraCount} more` : ""}`;
  if (maxLineChars === undefined || full.length <= maxLineChars) {
    return full;
  }
  // Truncate cleanly at entry boundaries so the omitted count stays intact.
  const kept: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const nextKept = [...kept, items[i]!];
    const remaining = children.length - nextKept.length;
    const suffix = remaining > 0 ? `, +${remaining} more` : "";
    const candidate = `${prefix}${nextKept.join(", ")}${suffix}`;
    if (candidate.length > maxLineChars) break;
    kept.push(items[i]!);
  }
  if (kept.length > 0) {
    const remaining = children.length - kept.length;
    return `${prefix}${kept.join(", ")}${remaining > 0 ? `, +${remaining} more` : ""}`;
  }
  const fallback = `${safeDirName}/ (${children.length} entries)`;
  if (fallback.length <= maxLineChars) return fallback;
  return maxLineChars <= 1
    ? fallback.slice(0, maxLineChars)
    : `${fallback.slice(0, maxLineChars - 1)}…`;
}

/**
 * Builds a deterministic, strictly bounded depth-2 workspace map using pure
 * `fs.readdirSync` / descriptor-based `O_NOFOLLOW` reads (no subprocesses, no
 * symlink following). Small workspaces (<= 45 depth-2 entries) avoid A-Z child
 * censoring; larger workspaces stop pre-scanning early and distinguish empty
 * `(0)`, unreadable `(unreadable)`, and non-empty `(N entries)` directories.
 * Intended to be generated once at session start and frozen across turns so the
 * system prompt prefix stays 100% KV-cache safe.
 */
export function buildWorkspaceMap(
  cwd: string,
  options?: { readonly maxChars?: number },
): string | null {
  if (!cwd) return null;
  const maxChars = options?.maxChars ?? DEFAULT_MAX_CHARS;
  if (maxChars <= 0) return null;
  const visible = listVisibleEntries(cwd);
  if (visible === null || visible.length === 0) return null;

  // Bounded early-stopping probe: determine whether the depth-2 tree fits within
  // SMALL_REPO_FILE_CAP without scanning large monorepos eagerly.
  const dirChildren = new Map<string, fs.Dirent[] | null>();
  let smallWorkspace = visible.length <= SMALL_REPO_FILE_CAP;
  if (smallWorkspace) {
    let totalDepth2Entries = 0;
    for (const entry of visible) {
      if (entry.isDirectory()) {
        const children = listVisibleEntries(path.join(cwd, entry.name));
        dirChildren.set(entry.name, children);
        totalDepth2Entries += Math.max(1, children?.length ?? 1);
      } else {
        totalDepth2Entries += 1;
      }
      if (totalDepth2Entries > SMALL_REPO_FILE_CAP) {
        smallWorkspace = false;
        break;
      }
    }
  }
  const subCap = smallWorkspace ? SMALL_REPO_FILE_CAP : MAX_SUB_ENTRIES;
  const dirExpandCap = smallWorkspace ? visible.length : MAX_EXPANDED_DIRS;

  const lines: string[] = [];
  let charBudget = 0;
  if (maxChars >= HEADER_LINE.length + 48) {
    lines.push(HEADER_LINE);
    charBudget = HEADER_LINE.length;
  }
  let expandedDirs = 0;
  let shownTop = 0;

  for (const entry of visible) {
    if (!smallWorkspace && shownTop >= MAX_TOP_ENTRIES) break;
    const fullPath = path.join(cwd, entry.name);
    const safeDirName = sanitizeDisplayName(entry.name);
    const footerReserve = 38;
    const firstContentLine =
      lines.length === 0 || (lines.length === 1 && lines[0] === HEADER_LINE);
    const availableForLine = Math.max(
      1,
      maxChars -
        charBudget -
        (lines.length > 0 ? 1 : 0) -
        (firstContentLine ? 0 : footerReserve),
    );
    let line: string;

    if (entry.isDirectory()) {
      const children = dirChildren.has(entry.name)
        ? (dirChildren.get(entry.name) ?? null)
        : listVisibleEntries(fullPath);
      if (children === null) {
        line = `${safeDirName}/ (unreadable)`;
      } else if (children.length === 0) {
        line = `${safeDirName}/ (0)`;
      } else if (expandedDirs < dirExpandCap) {
        expandedDirs += 1;
        const maxLine = firstContentLine
          ? Math.max(1, maxChars - charBudget - (lines.length > 0 ? 1 : 0))
          : undefined;
        line = formatExpandedDirLine(
          safeDirName,
          fullPath,
          children,
          subCap,
          maxLine,
        );
      } else {
        line = `${safeDirName}/ (${children.length} entries)`;
      }
    } else {
      line = describeFile(fullPath, entry.name);
    }

    if (firstContentLine && line.length > availableForLine) {
      line =
        availableForLine <= 1
          ? line.slice(0, availableForLine)
          : `${line.slice(0, availableForLine - 1)}…`;
    }
    const nextCost = charBudget + line.length + (lines.length > 0 ? 1 : 0);
    if (nextCost > maxChars - footerReserve && !firstContentLine) {
      break;
    }
    lines.push(line);
    charBudget = nextCost;
    shownTop += 1;
  }

  if (shownTop < visible.length) {
    const footer = `... (+${visible.length - shownTop} more top-level entries)`;
    if (charBudget + 1 + footer.length <= maxChars) {
      lines.push(footer);
    }
  }

  const joined = lines.join("\n");
  if (joined.length <= maxChars) return joined;
  return maxChars <= 1
    ? joined.slice(0, maxChars)
    : `${joined.slice(0, maxChars - 1)}…`;
}
