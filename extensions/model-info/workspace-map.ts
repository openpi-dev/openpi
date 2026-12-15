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
  try {
    // Pure lstatSync metadata only (zero file reads at Turn 0, never follows symlinks).
    const st = fs.lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) return safeName;
    return `${safeName} (${formatCompactSize(st.size)})`;
  } catch {
    return safeName;
  }
}

const MAX_COUNT_SCAN_ENTRIES = 2_000;

function countVisibleEntries(
  dirPath: string,
): { readonly count: number; readonly capped: boolean } | null {
  let dir: fs.Dir | undefined;
  try {
    dir = fs.opendirSync(dirPath);
    let count = 0;
    let entry: fs.Dirent | null;
    while ((entry = dir.readSync()) !== null) {
      if (!IGNORED_NAMES.has(entry.name) && !entry.isSymbolicLink()) {
        count += 1;
        if (count >= MAX_COUNT_SCAN_ENTRIES) {
          return { count, capped: true };
        }
      }
    }
    return { count, capped: false };
  } catch {
    return null;
  } finally {
    try {
      dir?.closeSync();
    } catch {
      // Ignore close errors.
    }
  }
}

const CORE_SOURCE_DIRS = new Set([
  "src",
  "app",
  "lib",
  "pkg",
  "cmd",
  "internal",
  "packages",
  "extensions",
  "core",
  "server",
  "client",
  "web",
  "api",
  "backend",
  "frontend",
]);
const TEST_DIRS = new Set(["tests", "test", "spec", "specs", "__tests__"]);
const WORKFLOW_DATA_DIRS = new Set([
  "scripts",
  "bin",
  "config",
  "data",
  "sql",
  "migrations",
  "schemas",
  "skills",
  "prompts",
]);
const LOW_PRIORITY_DIRS = new Set([
  "docs",
  "doc",
  "assets",
  "images",
  "media",
  "benchmarks",
  "examples",
  "fixtures",
]);
const ROOT_MANIFEST_NAMES = new Set([
  "package.json",
  "pyproject.toml",
  "cargo.toml",
  "go.mod",
  "makefile",
  "cmakelists.txt",
  "dockerfile",
  "docker-compose.yml",
  "docker-compose.yaml",
  "requirements.txt",
  "setup.py",
  "setup.cfg",
  "tsconfig.json",
  "biome.json",
  "justfile",
  "readme.md",
  "agents.md",
  "claude.md",
]);
const ROOT_CODE_EXT_RE =
  /\.(?:py|ts|tsx|js|jsx|mjs|cjs|go|rs|c|cc|cpp|cxx|h|hpp|sh|sql|rb|java|kt)$/iu;

function dirExpandPriority(name: string): number {
  if (name.startsWith(".")) return 5;
  const lower = name.toLowerCase();
  if (CORE_SOURCE_DIRS.has(lower)) return 0;
  if (TEST_DIRS.has(lower)) return 1;
  if (WORKFLOW_DATA_DIRS.has(lower)) return 2;
  if (LOW_PRIORITY_DIRS.has(lower)) return 4;
  return 3;
}

function rootFilePriority(name: string): number {
  const lower = name.toLowerCase();
  if (ROOT_MANIFEST_NAMES.has(lower)) return 0;
  if (ROOT_CODE_EXT_RE.test(lower)) return 1;
  if (name.startsWith(".")) return 3;
  return 2;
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
    const info = countVisibleEntries(fullPath);
    if (info === null) return `${safeName}/ (unreadable)`;
    if (info.count === 0) return `${safeName}/ (0)`;
    return `${safeName}/ (${info.count}${info.capped ? "+" : ""} entries)`;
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

  if (smallWorkspace) {
    let expandedDirs = 0;
    let shownTop = 0;

    for (const entry of visible) {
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
  } else {
    // Two-pass priority layout for mid/large workspaces:
    // Pass 1 guarantees high-signal root manifests/files + ALL top-level dir names/counts.
    // Pass 2 expands high-priority code/test/script dirs depth-2 with remaining budget so
    // dot-dirs (.agents, .github) and media dirs (assets) never starve src/tests/manifests.
    const topDirs = visible
      .filter((e) => e.isDirectory())
      .sort((a, b) => {
        const pa = dirExpandPriority(a.name);
        const pb = dirExpandPriority(b.name);
        if (pa !== pb) return pa - pb;
        return a.name.localeCompare(b.name);
      });
    const topFiles = visible
      .filter((e) => !e.isDirectory())
      .sort((a, b) => {
        const pa = rootFilePriority(a.name);
        const pb = rootFilePriority(b.name);
        if (pa !== pb) return pa - pb;
        return a.name.localeCompare(b.name);
      });

    const appendLine = (line: string, reserve = 0): boolean => {
      const nextCost = charBudget + line.length + (lines.length > 0 ? 1 : 0);
      if (nextCost > maxChars - reserve) return false;
      lines.push(line);
      charBudget = nextCost;
      return true;
    };

    // Pass 1a: compact root manifests & entrypoints line (capped at ~320 chars).
    let hasContentLine = false;
    if (topFiles.length > 0) {
      const availRoot = maxChars - charBudget - (lines.length > 0 ? 1 : 0);
      if (availRoot > 0) {
        const maxRootLine = Math.min(
          320,
          Math.max(
            1,
            Math.min(
              availRoot,
              maxChars - charBudget - 120 > 40
                ? maxChars - charBudget - 120
                : availRoot,
            ),
          ),
        );
        const prefix = "Root files: ";
        const kept: string[] = [];
        for (let i = 0; i < Math.min(topFiles.length, 16); i++) {
          const desc = describeFile(
            path.join(cwd, topFiles[i]!.name),
            topFiles[i]!.name,
          );
          const rem = topFiles.length - (kept.length + 1);
          const suffix = rem > 0 ? `, +${rem} more` : "";
          const cand = `${prefix}${[...kept, desc].join(", ")}${suffix}`;
          if (cand.length > maxRootLine && kept.length > 0) break;
          kept.push(desc);
        }
        if (kept.length > 0) {
          const rem = topFiles.length - kept.length;
          let rootLine = `${prefix}${kept.join(", ")}${rem > 0 ? `, +${rem} more` : ""}`;
          if (rootLine.length > availRoot) {
            rootLine =
              availRoot <= 1
                ? rootLine.slice(0, availRoot)
                : `${rootLine.slice(0, availRoot - 1)}…`;
          }
          if (appendLine(rootLine, 0)) {
            hasContentLine = true;
          }
        }
      }
    }

    // Pass 2: expand highest-priority directories depth-2, reserving space for collapsed dirs summary.
    const collapsedDirTokens: Array<{
      readonly label: string;
      readonly representedCount: number;
    }> = [];
    const summaryReserve =
      topDirs.length > 0 ? Math.min(150, Math.floor(maxChars * 0.25)) : 0;
    let expandedDirs = 0;
    let shownDirs = 0;

    for (const dirEntry of topDirs) {
      if (shownDirs >= MAX_TOP_ENTRIES) {
        const remainingDirs = topDirs.length - shownDirs;
        collapsedDirTokens.push({
          label: `+${remainingDirs} more dirs`,
          representedCount: remainingDirs,
        });
        break;
      }
      const fullPath = path.join(cwd, dirEntry.name);
      const safeDirName = sanitizeDisplayName(dirEntry.name);
      const priority = dirExpandPriority(dirEntry.name);
      const availForExpand = Math.max(
        0,
        maxChars - charBudget - (lines.length > 0 ? 1 : 0) - summaryReserve,
      );
      const shouldTryExpand =
        expandedDirs < dirExpandCap && priority <= 3 && availForExpand >= 48;

      if (shouldTryExpand) {
        const children = dirChildren.has(dirEntry.name)
          ? (dirChildren.get(dirEntry.name) ?? null)
          : listVisibleEntries(fullPath);
        if (children === null) {
          collapsedDirTokens.push({
            label: `${safeDirName}/ (unreadable)`,
            representedCount: 1,
          });
          shownDirs += 1;
          continue;
        }
        if (children.length === 0) {
          collapsedDirTokens.push({
            label: `${safeDirName}/ (0)`,
            representedCount: 1,
          });
          shownDirs += 1;
          continue;
        }
        const line = formatExpandedDirLine(
          safeDirName,
          fullPath,
          children,
          subCap,
          Math.min(availForExpand, 180),
        );
        if (appendLine(line, summaryReserve)) {
          expandedDirs += 1;
          shownDirs += 1;
          hasContentLine = true;
          continue;
        }
        collapsedDirTokens.push({
          label: `${safeDirName}/ (${children.length})`,
          representedCount: 1,
        });
        shownDirs += 1;
      } else {
        // Only scan directory entry count if remaining summary budget can still display tokens.
        const remainingSummaryChars =
          maxChars - charBudget - (lines.length > 0 ? 1 : 0);
        if (remainingSummaryChars <= 16) {
          const remainingDirs = topDirs.length - shownDirs;
          collapsedDirTokens.push({
            label: `+${remainingDirs} more dirs`,
            representedCount: remainingDirs,
          });
          break;
        }
        const countInfo = dirChildren.has(dirEntry.name)
          ? dirChildren.get(dirEntry.name) === null
            ? null
            : {
                count: dirChildren.get(dirEntry.name)!.length,
                capped: false,
              }
          : countVisibleEntries(fullPath);
        collapsedDirTokens.push({
          label:
            countInfo === null
              ? `${safeDirName}/ (unreadable)`
              : `${safeDirName}/ (${countInfo.count}${countInfo.capped ? "+" : ""})`,
          representedCount: 1,
        });
        shownDirs += 1;
      }
    }

    if (collapsedDirTokens.length > 0) {
      const prefix = "Other dirs: ";
      const kept: Array<{
        readonly label: string;
        readonly representedCount: number;
      }> = [];
      const totalRepresented = collapsedDirTokens.reduce(
        (sum, t) => sum + t.representedCount,
        0,
      );
      let keptRepresented = 0;
      const avail = Math.max(
        0,
        maxChars - charBudget - (lines.length > 0 ? 1 : 0),
      );
      for (let i = 0; i < collapsedDirTokens.length; i++) {
        const tok = collapsedDirTokens[i]!;
        const remCount =
          totalRepresented - (keptRepresented + tok.representedCount);
        const suffix = remCount > 0 ? `, +${remCount} more` : "";
        const cand = `${prefix}${[...kept.map((k) => k.label), tok.label].join(", ")}${suffix}`;
        if (cand.length > avail) break;
        kept.push(tok);
        keptRepresented += tok.representedCount;
      }
      if (kept.length > 0) {
        const remCount = totalRepresented - keptRepresented;
        if (
          appendLine(
            `${prefix}${kept.map((k) => k.label).join(", ")}${remCount > 0 ? `, +${remCount} more` : ""}`,
          )
        ) {
          hasContentLine = true;
        }
      }
    }

    // Guarantee non-empty bounded content even under tiny `maxChars` budgets.
    if (!hasContentLine) {
      const firstEntry = topFiles[0] ?? topDirs[0];
      if (firstEntry) {
        const raw = firstEntry.isDirectory()
          ? `${sanitizeDisplayName(firstEntry.name)}/`
          : sanitizeDisplayName(firstEntry.name);
        const clipped =
          maxChars <= 1
            ? raw.slice(0, maxChars)
            : raw.length <= maxChars
              ? raw
              : `${raw.slice(0, maxChars - 1)}…`;
        lines.length = 0;
        lines.push(clipped);
      }
    }
  }

  const joined = lines.join("\n");
  if (joined.length <= maxChars) return joined;
  return maxChars <= 1
    ? joined.slice(0, maxChars)
    : `${joined.slice(0, maxChars - 1)}…`;
}
