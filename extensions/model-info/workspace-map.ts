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

function formatCompactSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MiB`;
}

function sanitizeEntryName(name: string): string {
  return name
    .replace(/[\r\n\t\x00-\x1f\x7f]+/gu, " ")
    .replace(/[<>]/gu, "_")
    .trim();
}

function describeFile(fullPath: string, name: string): string {
  const safeName = sanitizeEntryName(name);
  try {
    // Use lstatSync and reject symlinks so untrusted links can never escape cwd.
    const st = fs.lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) return safeName;
    if (st.size === 0) return `${safeName} (0B)`;
    if (st.size <= MAX_LINE_COUNT_FILE_BYTES) {
      const buf = fs.readFileSync(fullPath);
      const probeLen = Math.min(buf.length, 512);
      let binary = false;
      for (let i = 0; i < probeLen; i++) {
        if (buf[i] === 0) {
          binary = true;
          break;
        }
      }
      if (!binary) {
        let lines = 1;
        for (let i = 0; i < buf.length; i++) {
          if (buf[i] === 10) lines += 1;
        }
        if (buf[buf.length - 1] === 10) lines = Math.max(1, lines - 1);
        return st.size >= 16 * 1024
          ? `${safeName} (${lines}L, ${formatCompactSize(st.size)})`
          : `${safeName} (${lines}L)`;
      }
    }
    return `${safeName} (${formatCompactSize(st.size)})`;
  } catch {
    return safeName;
  }
}

function listVisibleEntries(dirPath: string): fs.Dirent[] {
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
    return [];
  }
}

function describeChildEntry(parentDir: string, child: fs.Dirent): string {
  const fullPath = path.join(parentDir, child.name);
  if (child.isDirectory()) {
    const safeName = sanitizeEntryName(child.name);
    const grandChildren = listVisibleEntries(fullPath);
    return grandChildren.length === 0
      ? `${safeName}/ (0)`
      : `${safeName}/ (${grandChildren.length} entries)`;
  }
  return describeFile(fullPath, child.name);
}

/**
 * Builds a deterministic, strictly bounded depth-2 workspace map using pure
 * `fs.readdirSync` / `fs.lstatSync` (no subprocesses, no symlink following).
 * Small workspaces (<= 45 depth-2 entries) avoid A-Z child censoring; larger
 * workspaces explicitly distinguish empty `(0)` vs non-empty `(N entries)` dirs.
 * Intended to be generated once at session start and frozen across turns so the
 * system prompt prefix stays 100% KV-cache safe.
 */
export function buildWorkspaceMap(
  cwd: string,
  options?: { readonly maxChars?: number },
): string | null {
  if (!cwd) return null;
  const maxChars = options?.maxChars ?? DEFAULT_MAX_CHARS;
  const visible = listVisibleEntries(cwd);
  if (visible.length === 0) return null;

  // Pre-scan depth-2 children to determine whether the entire depth-2 tree is small
  // enough to list without A-Z truncation (eliminating w*/z* filename censoring).
  const dirChildren = new Map<string, fs.Dirent[]>();
  let totalDepth2Entries = 0;
  for (const entry of visible) {
    if (entry.isDirectory()) {
      const children = listVisibleEntries(path.join(cwd, entry.name));
      dirChildren.set(entry.name, children);
      totalDepth2Entries += Math.max(1, children.length);
    } else {
      totalDepth2Entries += 1;
    }
  }
  const smallWorkspace = totalDepth2Entries <= SMALL_REPO_FILE_CAP;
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
    const safeDirName = sanitizeEntryName(entry.name);
    let line: string;

    if (entry.isDirectory()) {
      const children = dirChildren.get(entry.name) ?? [];
      if (children.length === 0) {
        line = `${safeDirName}/ (0)`;
      } else if (expandedDirs < dirExpandCap) {
        expandedDirs += 1;
        const shownChildren = children
          .slice(0, subCap)
          .map((child) => describeChildEntry(fullPath, child));
        const extra =
          children.length > subCap ? `, +${children.length - subCap} more` : "";
        line = `${safeDirName}/: ${shownChildren.join(", ")}${extra}`;
      } else {
        line = `${safeDirName}/ (${children.length} entries)`;
      }
    } else {
      line = describeFile(fullPath, entry.name);
    }

    const footerReserve = 38;
    const firstContentLine =
      lines.length === 0 || (lines.length === 1 && lines[0] === HEADER_LINE);
    const availableForFirst = Math.max(
      24,
      maxChars - charBudget - (lines.length > 0 ? 1 : 0) - footerReserve,
    );
    if (firstContentLine && line.length > availableForFirst) {
      line = `${line.slice(0, Math.max(1, availableForFirst - 1))}…`;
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
  return joined.length <= maxChars
    ? joined
    : `${joined.slice(0, Math.max(1, maxChars - 1))}…`;
}
