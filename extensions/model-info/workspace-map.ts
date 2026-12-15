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
const DEFAULT_MAX_CHARS = 900;
const MAX_TOP_ENTRIES = 28;
const MAX_SUB_ENTRIES = 6;
const MAX_EXPANDED_DIRS = 8;

function formatCompactSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MiB`;
}

function describeFile(fullPath: string, name: string): string {
  try {
    const st = fs.statSync(fullPath);
    if (!st.isFile()) return name;
    if (st.size === 0) return `${name} (0B)`;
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
          ? `${name} (${lines}L, ${formatCompactSize(st.size)})`
          : `${name} (${lines}L)`;
      }
    }
    return `${name} (${formatCompactSize(st.size)})`;
  } catch {
    return name;
  }
}

/**
 * Builds a deterministic, strictly bounded depth-2 workspace map using pure
 * `fs.readdirSync` (no subprocesses). Intended to be generated once at session
 * start and frozen across turns so the system prompt prefix stays 100% KV-cache safe.
 */
export function buildWorkspaceMap(
  cwd: string,
  options?: { readonly maxChars?: number },
): string | null {
  if (!cwd) return null;
  const maxChars = options?.maxChars ?? DEFAULT_MAX_CHARS;
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(cwd, { withFileTypes: true });
  } catch {
    return null;
  }

  const visible = dirents
    .filter((entry) => !IGNORED_NAMES.has(entry.name))
    .sort((a, b) => {
      const aDir = a.isDirectory() ? 0 : 1;
      const bDir = b.isDirectory() ? 0 : 1;
      if (aDir !== bDir) return aDir - bDir;
      return a.name.localeCompare(b.name);
    });

  if (visible.length === 0) return null;

  const lines: string[] = [];
  let charBudget = 0;
  let expandedDirs = 0;
  let shownTop = 0;

  for (const entry of visible) {
    if (shownTop >= MAX_TOP_ENTRIES) break;
    const fullPath = path.join(cwd, entry.name);
    let line: string;

    if (entry.isDirectory()) {
      if (expandedDirs < MAX_EXPANDED_DIRS) {
        expandedDirs += 1;
        let children: fs.Dirent[] = [];
        try {
          children = fs
            .readdirSync(fullPath, { withFileTypes: true })
            .filter((child) => !IGNORED_NAMES.has(child.name))
            .sort((a, b) => {
              const aDir = a.isDirectory() ? 0 : 1;
              const bDir = b.isDirectory() ? 0 : 1;
              if (aDir !== bDir) return aDir - bDir;
              return a.name.localeCompare(b.name);
            });
        } catch {
          children = [];
        }
        if (children.length === 0) {
          line = `${entry.name}/`;
        } else {
          const shownChildren = children
            .slice(0, MAX_SUB_ENTRIES)
            .map((child) =>
              child.isDirectory()
                ? `${child.name}/`
                : describeFile(path.join(fullPath, child.name), child.name),
            );
          const extra =
            children.length > MAX_SUB_ENTRIES
              ? `, +${children.length - MAX_SUB_ENTRIES} more`
              : "";
          line = `${entry.name}/: ${shownChildren.join(", ")}${extra}`;
        }
      } else {
        line = `${entry.name}/`;
      }
    } else {
      line = describeFile(fullPath, entry.name);
    }

    const nextCost = charBudget + line.length + (lines.length > 0 ? 1 : 0);
    if (nextCost > maxChars - 32 && lines.length > 0) {
      break;
    }
    lines.push(line);
    charBudget = nextCost;
    shownTop += 1;
  }

  if (shownTop < visible.length) {
    lines.push(`... (+${visible.length - shownTop} more top-level entries)`);
  }

  return lines.join("\n");
}
