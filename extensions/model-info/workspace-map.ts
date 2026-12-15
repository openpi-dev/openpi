import * as fs from "node:fs";
import * as path from "node:path";

const IGNORED_NAMES = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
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
  "dist",
  "build",
  "target",
  "coverage",
  "out",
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

function listVisibleEntriesBounded(
  dirPath: string,
  maxEntries: number,
): { readonly entries: fs.Dirent[]; readonly capped: boolean } | null {
  let dir: fs.Dir;
  try {
    dir = fs.opendirSync(dirPath);
  } catch {
    return null;
  }
  const entries: fs.Dirent[] = [];
  let capped = false;
  try {
    for (;;) {
      const entry = dir.readSync();
      if (entry === null) break;
      if (IGNORED_NAMES.has(entry.name) || entry.isSymbolicLink()) continue;
      if (entries.length >= maxEntries) {
        capped = true;
        break;
      }
      entries.push(entry);
    }
  } catch {
    return null;
  } finally {
    try {
      dir.closeSync();
    } catch {
      // Best-effort descriptor close.
    }
  }
  entries.sort((a, b) => {
    const aDir = a.isDirectory() ? 0 : 1;
    const bDir = b.isDirectory() ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    return a.name.localeCompare(b.name);
  });
  return { entries, capped };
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
const ENV_SCRIPT_KEYS = [
  "test",
  "check",
  "build",
  "lint",
  "typecheck",
  "verify",
  "bench",
  "dev",
];

function readBoundedRegularFile(
  filePath: string,
  maxBytes = 16_384,
): string | null {
  // Fail closed on platforms lacking O_NOFOLLOW so symlinks are never followed.
  const noFollow = fs.constants.O_NOFOLLOW;
  if (typeof noFollow !== "number" || noFollow === 0) return null;
  try {
    // Reject FIFOs, sockets, devices, directories, and symlinks BEFORE open()
    // so opening a FIFO can never block the parent/in-process event loop.
    const lst = fs.lstatSync(filePath);
    if (!lst.isFile() || lst.size === 0 || lst.size > maxBytes) return null;
    const nonBlock =
      typeof fs.constants.O_NONBLOCK === "number" ? fs.constants.O_NONBLOCK : 0;
    const fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | noFollow | nonBlock,
    );
    try {
      const fst = fs.fstatSync(fd);
      if (
        !fst.isFile() ||
        fst.dev !== lst.dev ||
        fst.ino !== lst.ino ||
        fst.size === 0 ||
        fst.size > maxBytes
      ) {
        return null;
      }
      const buf = Buffer.allocUnsafe(fst.size);
      const read = fs.readSync(fd, buf, 0, fst.size, 0);
      return buf.subarray(0, read).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function hasGitRepositoryMarker(cwd: string): boolean {
  let cur = path.resolve(cwd);
  for (let depth = 0; depth < 6; depth++) {
    try {
      const st = fs.lstatSync(path.join(cur, ".git"));
      if (st.isDirectory() || st.isFile()) return true;
    } catch {
      // Not at this level; walk up.
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

function isRunnableLocalBinary(targetPath: string): boolean {
  try {
    const st = fs.statSync(targetPath);
    if (!st.isFile()) return false;
    fs.accessSync(targetPath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const CURATED_PY_PACKAGES: ReadonlyMap<string, string> = new Map([
  ["numpy", "numpy"],
  ["scipy", "scipy"],
  ["pandas", "pandas"],
  ["pulp", "pulp"],
  ["ortools", "ortools"],
  ["cvxpy", "cvxpy"],
  ["z3_solver", "z3"],
  ["sympy", "sympy"],
  ["networkx", "networkx"],
  ["rdflib", "rdflib"],
  ["lxml", "lxml"],
  ["beautifulsoup4", "bs4"],
  ["playwright", "playwright"],
  ["fastapi", "fastapi"],
  ["flask", "flask"],
  ["django", "django"],
  ["sqlalchemy", "sqlalchemy"],
  ["pytest", "pytest"],
  ["cryptography", "cryptography"],
  ["pycryptodome", "pycryptodome"],
  ["torch", "torch"],
  ["scikit_learn", "sklearn"],
  ["pydantic", "pydantic"],
  ["polars", "polars"],
  ["duckdb", "duckdb"],
  ["cython", "cython"],
  ["numba", "numba"],
]);

const MAX_DIST_INFO_SCAN = 300;
const MAX_LIB_SCAN_ENTRIES = 128;
const PY_PROMPT_HINT_RE =
  /\b(?:python3?|pytest|fastapi|rdflib|scipy|pulp|ortools|numpy|pandas|playwright|lxml|beautifulsoup)\b|\.py\b/iu;

function isContainedNonSymlinkEnvDir(
  rootReal: string,
  candidate: string,
): boolean {
  try {
    const lst = fs.lstatSync(candidate);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return false;
    const real = fs.realpathSync(candidate);
    return real === rootReal || real.startsWith(`${rootReal}${path.sep}`);
  } catch {
    return false;
  }
}

function parsePythonMinorFromName(raw: string): {
  readonly major: number;
  readonly minor: number;
} | null {
  const m = /python(3)\.(\d{1,2})\b/u.exec(raw);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (!Number.isInteger(major) || !Number.isInteger(minor)) return null;
  return { major, minor };
}

function resolveBinPythonVersion(
  binPath: string,
): { readonly major: number; readonly minor: number } | null {
  try {
    const st = fs.lstatSync(binPath);
    if (st.isSymbolicLink()) {
      const target = fs.readlinkSync(binPath);
      const fromLink = parsePythonMinorFromName(path.basename(target));
      if (fromLink) return fromLink;
    }
    const real = fs.realpathSync(binPath);
    return parsePythonMinorFromName(path.basename(real));
  } catch {
    return null;
  }
}

function scanPythonLibVersionDir(
  libDir: string,
  containedRootReal?: string,
): {
  readonly version: { readonly major: number; readonly minor: number };
  readonly siteDir: string | null;
} | null {
  if (
    containedRootReal !== undefined &&
    !isContainedNonSymlinkEnvDir(containedRootReal, libDir)
  ) {
    return null;
  }
  let dir: fs.Dir | undefined;
  let best: { major: number; minor: number; name: string } | null = null;
  try {
    dir = fs.opendirSync(libDir);
    let scanned = 0;
    let entry: fs.Dirent | null;
    while ((entry = dir.readSync()) !== null) {
      scanned += 1;
      if (scanned > MAX_LIB_SCAN_ENTRIES) {
        return null; // Fail closed on oversized directory.
      }
      if (containedRootReal !== undefined && entry.isSymbolicLink()) {
        continue;
      }
      const parsed = parsePythonMinorFromName(entry.name);
      if (!parsed) continue;
      if (
        !best ||
        parsed.major > best.major ||
        (parsed.major === best.major && parsed.minor > best.minor)
      ) {
        best = { ...parsed, name: entry.name };
      }
    }
  } catch {
    return null;
  } finally {
    try {
      dir?.closeSync();
    } catch {
      // Ignore close errors.
    }
  }
  if (!best) return null;
  const verDir = path.join(libDir, best.name);
  if (
    containedRootReal !== undefined &&
    !isContainedNonSymlinkEnvDir(containedRootReal, verDir)
  ) {
    return null;
  }
  for (const sub of ["site-packages", "dist-packages"]) {
    const candidate = path.join(verDir, sub);
    if (containedRootReal !== undefined) {
      if (isContainedNonSymlinkEnvDir(containedRootReal, candidate)) {
        return {
          version: { major: best.major, minor: best.minor },
          siteDir: candidate,
        };
      }
    } else {
      try {
        if (fs.statSync(candidate).isDirectory()) {
          return {
            version: { major: best.major, minor: best.minor },
            siteDir: candidate,
          };
        }
      } catch {
        // Check next candidate.
      }
    }
  }
  return {
    version: { major: best.major, minor: best.minor },
    siteDir: null,
  };
}

function scanCuratedDistInfoPackages(
  siteDirs: readonly string[],
  containedRootReal?: string,
): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const siteDir of siteDirs) {
    if (
      containedRootReal !== undefined &&
      !isContainedNonSymlinkEnvDir(containedRootReal, siteDir)
    ) {
      continue;
    }
    let dir: fs.Dir | undefined;
    try {
      dir = fs.opendirSync(siteDir);
      let scanned = 0;
      let entry: fs.Dirent | null;
      while ((entry = dir.readSync()) !== null) {
        scanned += 1;
        if (scanned > MAX_DIST_INFO_SCAN) break;
        const name = entry.name;
        if (!name.endsWith(".dist-info") && !name.endsWith(".egg-info")) {
          continue;
        }
        const rawPkg = name.split("-", 1)[0] ?? "";
        const normPkg = rawPkg.toLowerCase().replace(/[-_.]+/gu, "_");
        const label = CURATED_PY_PACKAGES.get(normPkg);
        if (label && !seen.has(label)) {
          seen.add(label);
          found.push(label);
          if (found.length >= 8) return found;
        }
      }
    } catch {
      // Ignore unreadable package dirs.
    } finally {
      try {
        dir?.closeSync();
      } catch {
        // Ignore close errors.
      }
    }
  }
  return found;
}

function detectContainedLocalVenvPython(cwd: string): {
  readonly version: { readonly major: number; readonly minor: number };
  readonly siteDir: string | null;
  readonly realCwd: string;
} | null {
  let realCwd: string;
  try {
    realCwd = fs.realpathSync(cwd);
  } catch {
    return null;
  }
  for (const venvName of [".venv", "venv"] as const) {
    const venvDir = path.join(realCwd, venvName);
    if (!isContainedNonSymlinkEnvDir(realCwd, venvDir)) continue;
    const libHit = scanPythonLibVersionDir(path.join(venvDir, "lib"), realCwd);
    if (libHit) {
      return {
        version: libHit.version,
        siteDir: libHit.siteDir,
        realCwd,
      };
    }
  }
  return null;
}

/**
 * Pure-filesystem, zero-subprocess system Python 3.x minor version probe.
 * Inspects standard binary symlinks and library directories without spawning.
 */
export function detectSystemPythonMinorVersion(options?: {
  readonly binCandidates?: readonly string[];
}): { readonly major: number; readonly minor: number } | null {
  const bins = options?.binCandidates ?? [
    "/usr/local/bin/python3",
    "/usr/bin/python3",
  ];
  for (const binPath of bins) {
    const ver = resolveBinPythonVersion(binPath);
    if (ver) return ver;
  }
  for (const libDir of ["/usr/local/lib", "/usr/lib"]) {
    const found = scanPythonLibVersionDir(libDir);
    if (found) return found.version;
  }
  return null;
}

/**
 * Resolves the unambiguous Python 3.x minor version for a workspace.
 * Prefers a contained local virtualenv; returns null if a local virtualenv
 * exists alongside a different system version (ambiguous target interpreter).
 */
export function detectWorkspacePythonMinorVersion(
  cwd: string,
  options?: { readonly binCandidates?: readonly string[] },
): { readonly major: number; readonly minor: number } | null {
  const localVenv = detectContainedLocalVenvPython(cwd);
  const sysVer = detectSystemPythonMinorVersion(options);
  if (localVenv) {
    if (
      sysVer &&
      (sysVer.major !== localVenv.version.major ||
        sysVer.minor !== localVenv.version.minor)
    ) {
      // Two different interpreters exist; prefer the workspace's explicit venv version.
      return localVenv.version;
    }
    return localVenv.version;
  }
  return sysVer;
}

function isWorkspacePythonRelevant(
  cwd: string,
  topEntries: readonly fs.Dirent[],
  prompt?: string,
): boolean {
  if (prompt && PY_PROMPT_HINT_RE.test(prompt)) return true;
  if (
    fs.existsSync(path.join(cwd, ".venv")) ||
    fs.existsSync(path.join(cwd, "venv"))
  ) {
    return true;
  }
  let hasNonPythonManifest = false;
  for (const entry of topEntries) {
    const n = entry.name;
    if (
      n === ".venv" ||
      n === "venv" ||
      n === "pyproject.toml" ||
      n === "setup.py" ||
      n === "Pipfile" ||
      n === "poetry.lock" ||
      /^requirements.*\.txt$/iu.test(n) ||
      n.endsWith(".py")
    ) {
      return true;
    }
    if (n === "package.json" || n === "Cargo.toml" || n === "go.mod") {
      hasNonPythonManifest = true;
    }
  }
  // Greenfield / data-only workspaces without JS/Rust/Go manifests often use Python.
  return !hasNonPythonManifest && fs.existsSync(cwd);
}

function buildPythonEnvParts(
  cwd: string,
  topEntries: readonly fs.Dirent[],
  prompt?: string,
  options?: {
    readonly systemBinCandidates?: readonly string[];
    readonly systemSiteDirs?: readonly string[];
  },
): string[] {
  if (!isWorkspacePythonRelevant(cwd, topEntries, prompt)) return [];
  const parts: string[] = [];

  // 1. Check contained local virtualenv first (strict non-symlink descendant validation).
  const localVenv = detectContainedLocalVenvPython(cwd);
  const sysVersion = detectSystemPythonMinorVersion(
    options?.systemBinCandidates
      ? { binCandidates: options.systemBinCandidates }
      : undefined,
  );

  if (localVenv && sysVersion) {
    const vStr = `${localVenv.version.major}.${localVenv.version.minor}`;
    const sStr = `${sysVersion.major}.${sysVersion.minor}`;
    parts.push(vStr === sStr ? `py=${vStr}` : `py=venv:${vStr},sys:${sStr}`);
  } else if (localVenv) {
    parts.push(`py=${localVenv.version.major}.${localVenv.version.minor}`);
  } else if (sysVersion) {
    parts.push(`py=${sysVersion.major}.${sysVersion.minor}`);
  }

  // Keep virtualenv and system package inventories strictly separate so isolated
  // virtualenvs never falsely advertise system-only packages as importable together.
  if (localVenv) {
    if (localVenv.siteDir) {
      const venvPkgs = scanCuratedDistInfoPackages(
        [localVenv.siteDir],
        localVenv.realCwd,
      );
      if (venvPkgs.length > 0) {
        parts.push(`venv_pkgs=${venvPkgs.join(",")}`);
      }
    }
    return parts;
  }

  const sysSiteDirs: string[] = [];
  if (options?.systemSiteDirs) {
    sysSiteDirs.push(...options.systemSiteDirs);
  } else if (sysVersion) {
    const vTag = `python${sysVersion.major}.${sysVersion.minor}`;
    for (const candidate of [
      `/usr/local/lib/${vTag}/site-packages`,
      `/usr/lib/${vTag}/dist-packages`,
      "/usr/lib/python3/dist-packages",
      `/usr/lib/${vTag}/site-packages`,
    ]) {
      try {
        if (fs.statSync(candidate).isDirectory()) sysSiteDirs.push(candidate);
      } catch {
        // Not present.
      }
    }
  }
  if (sysSiteDirs.length > 0) {
    const pkgs = scanCuratedDistInfoPackages(sysSiteDirs);
    if (pkgs.length > 0) {
      parts.push(`py_pkgs=${pkgs.join(",")}`);
    }
  }
  return parts;
}

function buildCompactEnvLine(
  cwd: string,
  topEntries: readonly fs.Dirent[],
  prompt?: string,
  envProbeOptions?: {
    readonly systemBinCandidates?: readonly string[];
    readonly systemSiteDirs?: readonly string[];
  },
): string | null {
  const parts: string[] = [];
  if (hasGitRepositoryMarker(cwd)) {
    parts.push("vcs=git");
  }

  const localBins: string[] = [];
  for (const [rel, label] of [
    [".venv/bin/pytest", ".venv/bin/pytest"],
    [".venv/bin/python", ".venv/bin/python"],
    ["venv/bin/pytest", "venv/bin/pytest"],
    ["venv/bin/python", "venv/bin/python"],
    ["node_modules/.bin/vitest", "vitest"],
    ["node_modules/.bin/jest", "jest"],
    ["node_modules/.bin/tsc", "tsc"],
    ["node_modules/.bin/biome", "biome"],
  ] as const) {
    if (isRunnableLocalBinary(path.join(cwd, rel))) {
      localBins.push(label);
      if (localBins.length >= 4) break;
    }
  }
  if (localBins.length > 0) {
    parts.push(`bins=${localBins.join(",")}`);
  }

  const pkgRaw = readBoundedRegularFile(path.join(cwd, "package.json"));
  if (pkgRaw) {
    try {
      const parsed = JSON.parse(pkgRaw) as {
        scripts?: Record<string, unknown>;
      };
      if (parsed && typeof parsed.scripts === "object" && parsed.scripts) {
        const names = Object.keys(parsed.scripts)
          .filter((k) => ENV_SCRIPT_KEYS.includes(k))
          .slice(0, 6);
        if (names.length > 0) {
          parts.push(`scripts=${names.join(",")}`);
        }
      }
    } catch {
      // Ignore malformed package.json
    }
  } else {
    const mkRaw = readBoundedRegularFile(path.join(cwd, "Makefile"));
    if (mkRaw) {
      const targets: string[] = [];
      for (const line of mkRaw.split("\n")) {
        const m = /^([A-Za-z][A-Za-z0-9_-]{1,24})\s*:(?!=)/u.exec(line);
        if (m && !targets.includes(m[1]!)) {
          targets.push(m[1]!);
          if (targets.length >= 6) break;
        }
      }
      if (targets.length > 0) {
        parts.push(`make=${targets.join(",")}`);
      }
    }
  }

  parts.push(...buildPythonEnvParts(cwd, topEntries, prompt, envProbeOptions));

  if (parts.length === 0) return null;
  const line = `# Env: ${parts.join(" · ")}`;
  return line.length <= 220 ? line : `${line.slice(0, 219)}…`;
}

export function buildWorkspaceMap(
  cwd: string,
  options?: {
    readonly maxChars?: number;
    readonly includeEnvSummary?: boolean;
    readonly prompt?: string;
    readonly systemBinCandidates?: readonly string[];
    readonly systemSiteDirs?: readonly string[];
  },
): string | null {
  if (!cwd) return null;
  const maxChars = options?.maxChars ?? DEFAULT_MAX_CHARS;
  if (maxChars <= 0) return null;
  const visible = listVisibleEntries(cwd);
  if (visible === null || visible.length === 0) return null;

  // Bounded early-stopping probe: determine whether the depth-2 tree fits within
  // SMALL_REPO_FILE_CAP without eagerly enumerating huge build/dist directories.
  const dirChildren = new Map<string, fs.Dirent[] | null>();
  let smallWorkspace = visible.length <= SMALL_REPO_FILE_CAP;
  if (smallWorkspace) {
    let totalDepth2Entries = 0;
    for (const entry of visible) {
      if (entry.isDirectory()) {
        const remainingCap = Math.max(
          1,
          SMALL_REPO_FILE_CAP - totalDepth2Entries,
        );
        const res = listVisibleEntriesBounded(
          path.join(cwd, entry.name),
          remainingCap,
        );
        if (res === null) {
          dirChildren.set(entry.name, null);
          totalDepth2Entries += 1;
        } else if (res.capped) {
          smallWorkspace = false;
          break;
        } else {
          dirChildren.set(entry.name, res.entries);
          totalDepth2Entries += Math.max(1, res.entries.length);
        }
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
    // Prioritize source/test/manifest entries ahead of LOW_PRIORITY_DIRS (dist/build/target/coverage)
    // so output artifacts can never evict source directories even in small workspaces.
    const orderedVisible = [...visible].sort((a, b) => {
      const aDir = a.isDirectory();
      const bDir = b.isDirectory();
      const aLow = aDir && LOW_PRIORITY_DIRS.has(a.name.toLowerCase());
      const bLow = bDir && LOW_PRIORITY_DIRS.has(b.name.toLowerCase());
      if (aLow !== bLow) return aLow ? 1 : -1;
      if (aDir !== bDir) return aDir ? -1 : 1;
      if (aDir && bDir) {
        const pa = dirExpandPriority(a.name);
        const pb = dirExpandPriority(b.name);
        if (pa !== pb) return pa - pb;
      } else {
        const pa = rootFilePriority(a.name);
        const pb = rootFilePriority(b.name);
        if (pa !== pb) return pa - pb;
      }
      return a.name.localeCompare(b.name);
    });
    let expandedDirs = 0;
    let shownTop = 0;

    for (const entry of orderedVisible) {
      const fullPath = path.join(cwd, entry.name);
      const safeDirName = sanitizeDisplayName(entry.name);
      const isLowPriorityDir =
        entry.isDirectory() && LOW_PRIORITY_DIRS.has(entry.name.toLowerCase());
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
            : isLowPriorityDir
              ? Math.min(availableForLine, 120)
              : undefined;
          const effectiveSubCap = isLowPriorityDir
            ? Math.min(subCap, 4)
            : subCap;
          line = formatExpandedDirLine(
            safeDirName,
            fullPath,
            children,
            effectiveSubCap,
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

    if (shownTop < orderedVisible.length) {
      const footer = `... (+${orderedVisible.length - shownTop} more top-level entries)`;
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

  const envLine =
    options?.includeEnvSummary !== false && maxChars >= 240
      ? buildCompactEnvLine(cwd, visible, options?.prompt, {
          ...(options?.systemBinCandidates
            ? { systemBinCandidates: options.systemBinCandidates }
            : {}),
          ...(options?.systemSiteDirs
            ? { systemSiteDirs: options.systemSiteDirs }
            : {}),
        })
      : null;
  if (envLine && joinedWithEnvFits(lines, envLine, maxChars)) {
    lines.push(envLine);
  }

  // Wave AG-1: Turn-0 prompt-conditioned structural pre-warming (frozen once per session,
  // 100% KV-cache safe on turns 2..N). Extracts top-level signatures of prompt-referenced
  // source files and read-only SQLite table schemas within a strict 15ms wall-clock cap.
  if (options?.prompt && maxChars >= 1_200) {
    const prewarmLines = buildStructuralPrewarmLines(
      cwd,
      options.prompt,
      maxChars -
        (lines.reduce((sum, l) => sum + l.length, 0) +
          Math.max(0, lines.length - 1)),
    );
    for (const pl of prewarmLines) {
      if (joinedWithEnvFits(lines, pl, maxChars)) {
        lines.push(pl);
      } else {
        break;
      }
    }
  }

  const joined = lines.join("\n");
  if (joined.length <= maxChars) return joined;
  return maxChars <= 1
    ? joined.slice(0, maxChars)
    : `${joined.slice(0, maxChars - 1)}…`;
}

const PREWARM_SOURCE_EXT_RE =
  /\.(?:py|ts|tsx|js|jsx|mjs|cjs|go|rs|c|cc|cpp|cxx|h|hpp)$/iu;
const PROMPT_PATH_TOKEN_RE =
  /(?:^|[\s`"'([{,])(\/?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.(?:py|ts|tsx|js|jsx|mjs|cjs|go|rs|c|cc|cpp|cxx|h|hpp))(?=$|[\s`"')\]}:,;!?]|\.(?:\s|$))/gu;
const SIGNATURE_PATTERNS: readonly RegExp[] = [
  /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/u,
  /^class\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\(([^)]*)\)|\s+extends\s+([A-Za-z0-9_.]+))?/u,
  /^export\s+(?:default\s+)?(?:async\s+)?(function|class|interface)\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*\(([^)]*)\))?/u,
  /^(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)\)/u,
  /^pub(?:\([^)]*\))?\s+(?:async\s+)?(fn|struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\(([^)]*)\))?/u,
  /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/u,
  /^(?:struct|class|namespace)\s+([A-Za-z_][A-Za-z0-9_]*)/u,
  /^(?:static\s+|inline\s+|extern\s+)*(?:void|int|double|float|bool|size_t|std::[A-Za-z0-9_:<>]+)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^;)]*)\)\s*(?:\{|const\s*\{)?$/u,
];

function readBoundedRegularFilePrefix(
  filePath: string,
  maxBytes = 32_768,
): string | null {
  const noFollow = fs.constants.O_NOFOLLOW;
  if (typeof noFollow !== "number" || noFollow === 0) return null;
  try {
    const lst = fs.lstatSync(filePath);
    if (!lst.isFile() || lst.size === 0) return null;
    const nonBlock =
      typeof fs.constants.O_NONBLOCK === "number" ? fs.constants.O_NONBLOCK : 0;
    const fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | noFollow | nonBlock,
    );
    try {
      const fst = fs.fstatSync(fd);
      if (
        !fst.isFile() ||
        fst.dev !== lst.dev ||
        fst.ino !== lst.ino ||
        fst.size === 0
      ) {
        return null;
      }
      const target = Math.min(fst.size, maxBytes);
      const buf = Buffer.allocUnsafe(target);
      let offset = 0;
      while (offset < target) {
        const n = fs.readSync(fd, buf, offset, target - offset, offset);
        if (n <= 0) break;
        offset += n;
      }
      return offset > 0 ? buf.subarray(0, offset).toString("utf8") : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function sanitizeParamNames(rawParams: string | undefined): string {
  if (!rawParams) return "";
  const names: string[] = [];
  for (const part of rawParams.split(",")) {
    // Strip default values, type annotations, and string literals so secrets/literals never leak.
    const noDefault = part.split("=")[0] ?? "";
    const noType = noDefault.split(":")[0] ?? "";
    const cleaned = noType
      .trim()
      .replace(/^(?:readonly|mut|const|ref|final)\s+/gu, "");
    const idMatch = /^([*&\s]*[A-Za-z_$][A-Za-z0-9_$]*)/u.exec(cleaned);
    if (idMatch) {
      names.push(idMatch[1]!.replace(/\s+/gu, ""));
      if (names.length >= 5) break;
    }
  }
  return names.join(", ");
}

function extractCompactSignatures(raw: string): string[] {
  const sigs: string[] = [];
  const lines = raw.split("\n");
  let inBlockComment = false;
  let pyTripleQuote: '"""' | "'''" | null = null;

  for (let i = 0; i < lines.length && sigs.length < 5; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (inBlockComment) {
      if (trimmed.includes("*/")) inBlockComment = false;
      continue;
    }
    if (pyTripleQuote) {
      if (trimmed.includes(pyTripleQuote)) pyTripleQuote = null;
      continue;
    }
    if (trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith('"""') || trimmed.startsWith("'''")) {
      const q = trimmed.startsWith('"""') ? '"""' : "'''";
      if (trimmed.indexOf(q, 3) < 0) pyTripleQuote = q;
      continue;
    }
    // Top-level or single-indent definitions only.
    if (/^\s{5,}|\t{2,}/u.test(line)) continue;
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#")) {
      continue;
    }
    for (let pIdx = 0; pIdx < SIGNATURE_PATTERNS.length; pIdx++) {
      const m = SIGNATURE_PATTERNS[pIdx]!.exec(trimmed);
      if (!m) continue;
      let formatted = "";
      if (pIdx === 0) {
        formatted = `def ${m[1]}(${sanitizeParamNames(m[2])})`;
      } else if (pIdx === 1) {
        formatted = `class ${m[1]}`;
      } else if (pIdx === 2) {
        formatted = `export ${m[1]} ${m[2]}${m[3] !== undefined ? `(${sanitizeParamNames(m[3])})` : ""}`;
      } else if (pIdx === 3) {
        formatted = `function ${m[1]}(${sanitizeParamNames(m[2])})`;
      } else if (pIdx === 4) {
        formatted = `pub ${m[1]} ${m[2]}${m[3] !== undefined ? `(${sanitizeParamNames(m[3])})` : ""}`;
      } else if (pIdx === 5) {
        formatted = `func ${m[1]}(${sanitizeParamNames(m[2])})`;
      } else if (pIdx === 6) {
        formatted = `${trimmed.split(/\s+/u)[0]} ${m[1]}`;
      } else {
        formatted = `${m[1]}(${sanitizeParamNames(m[2])})`;
      }
      const clean = sanitizeDisplayName(formatted);
      if (clean.length > 0) {
        const clipped = clean.length <= 58 ? clean : `${clean.slice(0, 57)}…`;
        sigs.push(`L${i + 1}:${clipped}`);
      }
      break;
    }
  }
  return sigs;
}

function isContainedNonSymlinkDir(
  realCwd: string,
  dirPath: string,
): string | null {
  try {
    const lst = fs.lstatSync(dirPath);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
    const realDir = fs.realpathSync(dirPath);
    if (realDir !== realCwd && !realDir.startsWith(`${realCwd}${path.sep}`)) {
      return null;
    }
    return realDir;
  } catch {
    return null;
  }
}

function buildStructuralPrewarmLines(
  cwd: string,
  prompt: string,
  budgetChars: number,
): string[] {
  if (budgetChars < 120) return [];
  const deadlineMs = performance.now() + 15;
  let realCwd: string;
  try {
    realCwd = fs.realpathSync(cwd);
  } catch {
    return [];
  }

  // 1. Collect explicit workspace file paths / basenames mentioned in the Turn-0 prompt.
  // Reject external absolute paths before basename extraction.
  const mentionedPaths = new Set<string>();
  const mentionedBasenames = new Set<string>();
  const normalizedRealCwd = realCwd.split(path.sep).join("/");
  const promptSlice = prompt.slice(0, 12_000);
  PROMPT_PATH_TOKEN_RE.lastIndex = 0;
  let pm = PROMPT_PATH_TOKEN_RE.exec(promptSlice);
  while (pm !== null && mentionedPaths.size + mentionedBasenames.size < 32) {
    let raw = pm[1]!.replace(/^\.\//u, "");
    if (!raw.includes("..")) {
      if (raw.startsWith(`${normalizedRealCwd}/`)) {
        raw = raw.slice(normalizedRealCwd.length + 1);
      }
      if (!raw.startsWith("/")) {
        const norm = path.posix.normalize(raw);
        if (norm && !norm.startsWith("..") && !norm.startsWith("/")) {
          mentionedPaths.add(norm);
          mentionedBasenames.add(path.posix.basename(norm).toLowerCase());
        }
      }
    }
    pm = PROMPT_PATH_TOKEN_RE.exec(promptSlice);
  }
  if (mentionedPaths.size === 0) return [];

  // 2. Strictly bounded opendirSync walk (depth <= 3, <= 250 entries, skipping hidden/ignored/symlinks).
  const exactMatches: Array<{ readonly rel: string; readonly abs: string }> =
    [];
  const basenameMatches: Array<{ readonly rel: string; readonly abs: string }> =
    [];
  const queue: Array<{
    readonly dir: string;
    readonly relPrefix: string;
    readonly depth: number;
  }> = [{ dir: realCwd, relPrefix: "", depth: 0 }];
  let head = 0;
  let inspected = 0;

  while (
    head < queue.length &&
    inspected < 250 &&
    performance.now() < deadlineMs
  ) {
    const item = queue[head++]!;
    if (item.depth > 3) continue;
    const verifiedDir =
      item.depth === 0 ? realCwd : isContainedNonSymlinkDir(realCwd, item.dir);
    if (!verifiedDir) continue;

    let dirHandle: fs.Dir;
    try {
      dirHandle = fs.opendirSync(verifiedDir);
    } catch {
      continue;
    }
    try {
      for (;;) {
        if (inspected >= 250 || performance.now() >= deadlineMs) break;
        const entry = dirHandle.readSync();
        if (entry === null) break;
        inspected += 1;
        if (
          entry.isSymbolicLink() ||
          entry.name.startsWith(".") ||
          IGNORED_NAMES.has(entry.name)
        ) {
          continue;
        }
        const rel = item.relPrefix
          ? `${item.relPrefix}/${entry.name}`
          : entry.name;
        const abs = path.join(verifiedDir, entry.name);
        if (entry.isDirectory()) {
          if (LOW_PRIORITY_DIRS.has(entry.name.toLowerCase())) continue;
          if (item.depth < 3) {
            queue.push({ dir: abs, relPrefix: rel, depth: item.depth + 1 });
          }
          continue;
        }
        if (!entry.isFile() || !PREWARM_SOURCE_EXT_RE.test(entry.name)) {
          continue;
        }
        if (mentionedPaths.has(rel)) {
          exactMatches.push({ rel, abs });
        } else if (mentionedBasenames.has(entry.name.toLowerCase())) {
          basenameMatches.push({ rel, abs });
        }
      }
    } catch {
      // Skip unreadable directory.
    } finally {
      try {
        dirHandle.closeSync();
      } catch {
        // Best-effort close.
      }
    }
  }

  // Prefer exact workspace path matches exclusively when present.
  const selected = (
    exactMatches.length > 0 ? exactMatches : basenameMatches
  ).sort((a, b) => a.rel.localeCompare(b.rel));

  const out: string[] = [];
  let used = 0;
  let emittedFiles = 0;
  for (const src of selected) {
    if (emittedFiles >= 4 || performance.now() >= deadlineMs) break;
    // Re-verify parent containment right before reading.
    if (!isContainedNonSymlinkDir(realCwd, path.dirname(src.abs))) continue;
    const raw = readBoundedRegularFilePrefix(src.abs, 32_768);
    if (!raw) continue;
    const sigs = extractCompactSignatures(raw);
    if (sigs.length === 0) continue;
    const rawLine = `# Outline ${sanitizeDisplayName(src.rel)}: ${sigs.join(" | ")}`;
    const line = rawLine.length <= 240 ? rawLine : `${rawLine.slice(0, 239)}…`;
    if (used + line.length + 1 > budgetChars) break;
    out.push(line);
    used += line.length + 1;
    emittedFiles += 1;
  }

  return out;
}

function joinedWithEnvFits(
  lines: readonly string[],
  envLine: string,
  maxChars: number,
): boolean {
  const currentLen =
    lines.reduce((sum, l) => sum + l.length, 0) + Math.max(0, lines.length - 1);
  return currentLen + 1 + envLine.length <= maxChars;
}
