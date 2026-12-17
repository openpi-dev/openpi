import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, extname, join, posix, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { discoverTestFiles } from "./discover-tests.mjs";
import { partitionNodeTestsByPlatform } from "./node-test-groups.mjs";

const SCAN_ROOTS = ["extensions", "web", "scripts", "tests"];
const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "browser-extension-portable",
]);
const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".css",
]);
const PARSEABLE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

const CORE_FULL_SUITE_FILES = new Set([
  "package.json",
  "bun.lock",
  "tsconfig.json",
  "biome.json",
  "bin/openpi.js",
  "tests/browser-environment.ts",
  "scripts/run-tests.mjs",
  "scripts/node-test-groups.mjs",
  "scripts/discover-tests.mjs",
  "scripts/test-shard-weights.mjs",
  "scripts/test-affected.mjs",
  "web/vite.config.mjs",
  "web/ui/tsconfig.json",
]);

const CORE_FULL_SUITE_PATTERNS = [/^vitest\.config\./];

// Matches static ES imports/exports, side-effect imports, dynamic import(),
// require(), and new URL("...", import.meta.url) with linear-time patterns.
const MODULE_SPECIFIER_PATTERNS = [
  /\bfrom\s+["'](\.[^"'\n]+)["']/g,
  /^\s*import\s+["'](\.[^"'\n]+)["']/gm,
  /\b(?:import|require)\s*\(\s*["'](\.[^"'\n]+)["']\s*\)/g,
  /\bnew\s+URL\s*\(\s*["'](\.[^"'\n]+)["']\s*,\s*import\.meta\.url\s*\)/g,
];

const REPO_SCRIPT_REF_PATTERN =
  /["']((?:scripts|extensions|web)\/[A-Za-z0-9._/-]+\.(?:[cm]?[jt]sx?|json))["']/g;

function toPosix(filePath) {
  return filePath.replaceAll("\\", "/");
}

function isCoreFullSuiteFile(relPath) {
  if (CORE_FULL_SUITE_FILES.has(relPath)) return true;
  return CORE_FULL_SUITE_PATTERNS.some((pattern) => pattern.test(relPath));
}

function collectSourceFiles(root) {
  const files = new Set();

  function visit(absDir, relDir) {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const nextAbs = join(absDir, entry.name);
      if (entry.isDirectory()) {
        if (
          IGNORED_DIRS.has(entry.name) ||
          nextRel === "web/dist" ||
          nextRel === "web/browser-extension-portable"
        ) {
          continue;
        }
        visit(nextAbs, nextRel);
      } else if (
        entry.isFile() &&
        SOURCE_EXTENSIONS.has(extname(entry.name).toLowerCase())
      ) {
        files.add(nextRel);
      }
    }
  }

  for (const scanRoot of SCAN_ROOTS) {
    const abs = resolve(root, scanRoot);
    if (existsSync(abs)) {
      visit(abs, scanRoot);
    }
  }
  return files;
}

function candidateTargets(fromRel, specifier) {
  if (!specifier.startsWith(".")) return [];
  const baseDir = posix.dirname(fromRel);
  const raw = posix.normalize(posix.join(baseDir, specifier));
  if (raw.startsWith("../") || raw === "..") return [];

  const candidates = [raw];
  const ext = posix.extname(raw);

  if (ext === ".js") {
    const stem = raw.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.jsx`);
  } else if (ext === ".jsx") {
    const stem = raw.slice(0, -4);
    candidates.push(`${stem}.tsx`, `${stem}.ts`);
  } else if (ext === ".mjs") {
    const stem = raw.slice(0, -4);
    candidates.push(`${stem}.mts`);
  } else if (ext === ".cjs") {
    const stem = raw.slice(0, -4);
    candidates.push(`${stem}.cts`);
  } else if (ext === "") {
    for (const suffix of [
      ".ts",
      ".tsx",
      ".mts",
      ".js",
      ".jsx",
      ".mjs",
      ".cjs",
      ".json",
      "/index.ts",
      "/index.tsx",
      "/index.mts",
      "/index.js",
      "/index.jsx",
      "/index.mjs",
    ]) {
      candidates.push(`${raw}${suffix}`);
    }
  }

  return candidates;
}

function extractSpecifiers(source, isTestFile) {
  const relativeSpecs = new Set();
  const repoRefs = new Set();

  for (const pattern of MODULE_SPECIFIER_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(source)) !== null) {
      const spec = match[1];
      if (spec && spec.startsWith(".")) {
        relativeSpecs.add(spec);
      }
    }
  }

  if (isTestFile) {
    REPO_SCRIPT_REF_PATTERN.lastIndex = 0;
    let match;
    while ((match = REPO_SCRIPT_REF_PATTERN.exec(source)) !== null) {
      if (match[1]) repoRefs.add(match[1]);
    }
  }

  return { relativeSpecs, repoRefs };
}

export function buildReverseImportGraph(root = process.cwd()) {
  const allFiles = collectSourceFiles(root);
  const reverse = new Map();

  const addEdge = (target, importer) => {
    let set = reverse.get(target);
    if (!set) {
      set = new Set();
      reverse.set(target, set);
    }
    set.add(importer);
  };

  for (const relPath of allFiles) {
    if (!PARSEABLE_EXTENSIONS.has(extname(relPath).toLowerCase())) continue;
    let content;
    try {
      content = readFileSync(resolve(root, relPath), "utf8");
    } catch {
      continue;
    }

    const isTestFile = relPath.startsWith("tests/");
    const { relativeSpecs, repoRefs } = extractSpecifiers(content, isTestFile);

    for (const spec of relativeSpecs) {
      const candidates = candidateTargets(relPath, spec);
      let resolved = null;
      for (const candidate of candidates) {
        if (allFiles.has(candidate)) {
          resolved = candidate;
          break;
        }
      }
      // Keep the canonical candidate even if the target was deleted from disk,
      // so deleting a module still marks its importers as affected.
      if (resolved) {
        addEdge(resolved, relPath);
      } else if (candidates.length > 0) {
        for (const candidate of candidates) {
          addEdge(candidate, relPath);
        }
      }
    }

    for (const ref of repoRefs) {
      addEdge(ref, relPath);
    }
  }

  return { allFiles, reverse };
}

function runGit(root, args) {
  const output = execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map(toPosix);
}

export function getChangedFiles({ root = process.cwd(), base } = {}) {
  const changed = new Set();
  if (base) {
    for (const file of runGit(root, ["diff", "--name-only", base])) {
      changed.add(file);
    }
  } else {
    try {
      for (const file of runGit(root, ["diff", "--name-only", "HEAD"])) {
        changed.add(file);
      }
    } catch {
      for (const file of runGit(root, ["diff", "--name-only"])) {
        changed.add(file);
      }
      for (const file of runGit(root, ["diff", "--cached", "--name-only"])) {
        changed.add(file);
      }
    }
  }
  for (const file of runGit(root, [
    "ls-files",
    "--others",
    "--exclude-standard",
  ])) {
    changed.add(file);
  }
  return [...changed].sort();
}

export function selectAffectedTests({ root = process.cwd(), changedFiles }) {
  const normalizedChanged = [...new Set(changedFiles.map(toPosix))].sort();
  const discovered = discoverTestFiles(resolve(root, "tests"));
  const allNodeTests = discovered
    .filter((file) => file.endsWith(".test.ts"))
    .map((file) => toPosix(relative(root, file)));
  const allVitestTests = discovered
    .filter((file) => /\.spec\.tsx?$/.test(file))
    .map((file) => toPosix(relative(root, file)));

  if (normalizedChanged.length === 0) {
    return {
      mode: "none",
      reason: "No changed files detected.",
      changedFiles: normalizedChanged,
      nodeTests: [],
      vitestTests: [],
    };
  }

  const coreMatches = normalizedChanged.filter(isCoreFullSuiteFile);
  if (coreMatches.length > 0) {
    return {
      mode: "full",
      reason: `Core shared file changed (${coreMatches.join(", ")}); failing safe to full test suite.`,
      changedFiles: normalizedChanged,
      nodeTests: allNodeTests,
      vitestTests: allVitestTests,
    };
  }

  const nodeTestSet = new Set(allNodeTests);
  const vitestTestSet = new Set(allVitestTests);
  const { reverse } = buildReverseImportGraph(root);

  const visited = new Set();
  const queue = [];
  for (const file of normalizedChanged) {
    if (!visited.has(file)) {
      visited.add(file);
      queue.push(file);
    }
  }

  const selectedNode = new Set();
  const selectedVitest = new Set();

  while (queue.length > 0) {
    const current = queue.shift();
    if (nodeTestSet.has(current)) selectedNode.add(current);
    if (vitestTestSet.has(current)) selectedVitest.add(current);

    const importers = reverse.get(current);
    if (!importers) continue;
    for (const importer of importers) {
      if (!visited.has(importer)) {
        visited.add(importer);
        queue.push(importer);
      }
    }
  }

  const nodeTests = [...selectedNode].sort();
  const vitestTests = [...selectedVitest].sort();

  if (nodeTests.length === 0 && vitestTests.length === 0) {
    const sample = normalizedChanged.slice(0, 5).join(", ");
    const suffix =
      normalizedChanged.length > 5
        ? `, +${normalizedChanged.length - 5} more`
        : "";
    return {
      mode: "none",
      reason: `0 tests affected by ${normalizedChanged.length} changed file(s) (${sample}${suffix}).`,
      changedFiles: normalizedChanged,
      nodeTests: [],
      vitestTests: [],
    };
  }

  return {
    mode: "affected",
    reason: `Selected ${nodeTests.length} Node test file(s) and ${vitestTests.length} Vitest test file(s) from ${normalizedChanged.length} changed file(s).`,
    changedFiles: normalizedChanged,
    nodeTests,
    vitestTests,
  };
}

export function parseArgs(argv) {
  let base;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--base") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("Missing ref after --base.");
      }
      base = value;
      i += 1;
    } else if (arg.startsWith("--base=")) {
      const value = arg.slice("--base=".length);
      if (!value) throw new Error("Missing ref after --base=.");
      base = value;
    } else {
      throw new Error(
        `Unknown argument "${arg}". Usage: node scripts/test-affected.mjs [--base <ref>] [--dry-run]`,
      );
    }
  }

  return { base, dryRun };
}

function resolveConcurrency() {
  const availableWorkers = availableParallelism();
  const requestedWorkers = process.env.OPENPI_TEST_WORKERS;
  const concurrency =
    requestedWorkers === undefined
      ? Math.max(1, Math.min(6, availableWorkers - 1))
      : Number(requestedWorkers);
  if (
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > availableWorkers
  ) {
    throw new Error(
      `OPENPI_TEST_WORKERS must be an integer between 1 and ${availableWorkers}.`,
    );
  }
  return concurrency;
}

function runSelectedTests({ root, selection }) {
  const concurrency = resolveConcurrency();

  if (selection.mode === "full") {
    const full = spawnSync(
      process.execPath,
      [resolve(root, "scripts/run-tests.mjs"), "all"],
      { cwd: root, stdio: "inherit" },
    );
    return full.status ?? 1;
  }

  if (selection.nodeTests.length > 0) {
    const absNodeFiles = selection.nodeTests.map((file) => resolve(root, file));
    const groups = partitionNodeTestsByPlatform(absNodeFiles, process.platform);
    if (groups.parallel.length > 0) {
      const parallelResult = spawnSync(
        process.execPath,
        [
          "--test",
          "--experimental-strip-types",
          `--test-concurrency=${Math.min(concurrency, groups.parallel.length)}`,
          ...groups.parallel,
        ],
        { cwd: root, stdio: "inherit" },
      );
      if ((parallelResult.status ?? 1) !== 0) {
        return parallelResult.status ?? 1;
      }
    }
    if (groups.serial.length > 0) {
      const serialResult = spawnSync(
        process.execPath,
        [
          "--test",
          "--experimental-strip-types",
          "--test-concurrency=1",
          ...groups.serial,
        ],
        { cwd: root, stdio: "inherit" },
      );
      if ((serialResult.status ?? 1) !== 0) {
        return serialResult.status ?? 1;
      }
    }
  }

  if (selection.vitestTests.length > 0) {
    const absVitestFiles = selection.vitestTests.map((file) =>
      resolve(root, file),
    );
    const vitestCli = resolve(root, "node_modules/vitest/vitest.mjs");
    const vitestResult = spawnSync(
      process.execPath,
      [
        vitestCli,
        "run",
        `--maxWorkers=${Math.min(concurrency, absVitestFiles.length)}`,
        ...absVitestFiles,
      ],
      { cwd: root, stdio: "inherit" },
    );
    return vitestResult.status ?? 1;
  }

  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const { base, dryRun } = parseArgs(process.argv.slice(2));
  const root = process.cwd();
  const changedFiles = getChangedFiles({ root, base });
  const selection = selectAffectedTests({ root, changedFiles });

  process.stdout.write(
    `[test:affected] mode=${selection.mode} | ${selection.reason}\n`,
  );
  if (dryRun) {
    if (selection.nodeTests.length > 0) {
      process.stdout.write(
        `Node (${selection.nodeTests.length}):\n${selection.nodeTests.map((f) => `  ${f}`).join("\n")}\n`,
      );
    }
    if (selection.vitestTests.length > 0) {
      process.stdout.write(
        `Vitest (${selection.vitestTests.length}):\n${selection.vitestTests.map((f) => `  ${f}`).join("\n")}\n`,
      );
    }
    process.exit(0);
  }

  if (selection.mode === "none") {
    process.exit(0);
  }

  process.exit(runSelectedTests({ root, selection }));
}
