import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DOCS_ONLY_EXACT_PATHS = new Set([
  ".github/CODEOWNERS",
  ".github/PULL_REQUEST_TEMPLATE.md",
  ".github/workflows/pages.yml",
  "AGENTS.md",
  "CLAUDE.md",
  "CONTRIBUTING.md",
  "LICENSE",
  "README.md",
  "README.zh-CN.md",
  "RELEASING.md",
  "SETUP.md",
  "THIRD_PARTY_NOTICES.md",
  "USAGE.md",
]);

const DOCS_ONLY_PREFIXES = [
  ".agents/",
  ".github/ISSUE_TEMPLATE/",
  ".github/issue-evidence/",
  "docs/",
  "site/",
];

const RUNTIME_MATRIX_EXACT_PATHS = new Set([
  ".github/labeler.yml",
  ".npmrc",
  "biome.json",
  "bun.lock",
  "package.json",
  "tsconfig.json",
  "vitest.config.mjs",
  "vitest.config.ts",
  "web/http-dispatcher.ts",
  "web/vite.config.mjs",
]);

const RUNTIME_MATRIX_PREFIXES = [
  ".github/actions/",
  ".github/workflows/",
  "bin/",
  "extensions/shared/",
  "extensions/windows-terminal-compat/",
  "scripts/",
  "tests/github/",
  "tests/scripts/",
  "web/host/",
  "web/runtime/",
];

export function normalizeRepoPath(path) {
  return path
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "");
}

export function isDocsOnlyPath(rawPath) {
  const path = normalizeRepoPath(rawPath);
  if (!path) return false;
  if (DOCS_ONLY_EXACT_PATHS.has(path)) return true;
  if (DOCS_ONLY_PREFIXES.some((prefix) => path.startsWith(prefix))) return true;
  if (/^extensions\/[^/]+\/docs\//.test(path)) return true;
  // Root-level markdown files outside package code/skills are documentation.
  if (!path.includes("/") && path.endsWith(".md")) return true;
  return false;
}

export function isRuntimeMatrixPath(rawPath) {
  const path = normalizeRepoPath(rawPath);
  if (!path || isDocsOnlyPath(path)) return false;
  if (RUNTIME_MATRIX_EXACT_PATHS.has(path)) return true;
  if (RUNTIME_MATRIX_PREFIXES.some((prefix) => path.startsWith(prefix))) {
    return true;
  }
  return false;
}

export function classifyChangedPaths(rawPaths) {
  const paths = rawPaths.map(normalizeRepoPath).filter(Boolean);
  if (paths.length === 0) {
    // Fail closed when changed files cannot be determined.
    return {
      docs_only: false,
      code_changed: true,
      runtime_matrix: true,
      paths: [],
      reason: "empty-diff-fallback",
    };
  }
  const docsOnly = paths.every(isDocsOnlyPath);
  if (docsOnly) {
    return {
      docs_only: true,
      code_changed: false,
      runtime_matrix: false,
      paths,
      reason: "docs-only",
    };
  }
  const runtimeMatrix = paths.some(isRuntimeMatrixPath);
  return {
    docs_only: false,
    code_changed: true,
    runtime_matrix: runtimeMatrix,
    paths,
    reason: runtimeMatrix ? "runtime-matrix" : "standard-code",
  };
}

export function parseNullDelimitedPaths(buffer) {
  return buffer
    .toString("utf8")
    .split("\0")
    .map(normalizeRepoPath)
    .filter(Boolean);
}

function runGit(args, encoding = "utf8") {
  return execFileSync("git", args, {
    encoding,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function hasCommit(rev) {
  try {
    runGit(["rev-parse", "--verify", "--quiet", rev]);
    return true;
  } catch {
    return false;
  }
}

export function detectPrChangedPaths(baseSha = process.env.CI_BASE_SHA) {
  try {
    if (hasCommit("HEAD^1") && hasCommit("HEAD^2")) {
      const output = runGit(
        [
          "-c",
          "core.quotePath=false",
          "diff",
          "--name-only",
          "-z",
          "HEAD^1",
          "HEAD",
        ],
        null,
      );
      return parseNullDelimitedPaths(output);
    }
    if (baseSha) {
      if (!hasCommit(baseSha)) {
        runGit(["fetch", "--no-tags", "--depth=1", "origin", baseSha]);
      }
      const output = runGit(
        [
          "-c",
          "core.quotePath=false",
          "diff",
          "--name-only",
          "-z",
          baseSha,
          "HEAD",
        ],
        null,
      );
      return parseNullDelimitedPaths(output);
    }
  } catch (error) {
    console.warn(
      `Warning: failed to compute PR diff (${error instanceof Error ? error.message : String(error)}); falling back to full matrix.`,
    );
  }
  return [];
}

function writeGitHubOutputs(classification) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const lines = [
    `docs_only=${classification.docs_only}`,
    `code_changed=${classification.code_changed}`,
    `runtime_matrix=${classification.runtime_matrix}`,
  ];
  appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
}

function main(argv) {
  let paths;
  if (argv.includes("--git-pr")) {
    paths = detectPrChangedPaths();
  } else if (argv.includes("--stdin")) {
    paths = readFileSync(0, "utf8")
      .split(/\r?\n/)
      .map(normalizeRepoPath)
      .filter(Boolean);
  } else {
    paths = argv.filter((arg) => !arg.startsWith("-"));
  }
  const result = classifyChangedPaths(paths);
  writeGitHubOutputs(result);
  console.log(
    JSON.stringify({
      reason: result.reason,
      changedCount: result.paths.length,
      docs_only: result.docs_only,
      code_changed: result.code_changed,
      runtime_matrix: result.runtime_matrix,
    }),
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2));
}
