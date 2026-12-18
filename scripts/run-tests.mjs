import { spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { discoverTestFiles } from "./discover-tests.mjs";
import {
  orderNodeTestsByWeight,
  partitionNodeTestsByPlatform,
  selectNodeTestShard,
} from "./node-test-groups.mjs";

const suite = process.argv[2] ?? "all";
const shardArgument = process.argv[3];
if (
  process.argv.length > 4 ||
  !["all", "node", "ui", "node-parallel", "node-serial"].includes(suite) ||
  (shardArgument !== undefined &&
    ((suite !== "node-parallel" && suite !== "ui") ||
      !shardArgument.startsWith("--shard=")))
) {
  throw new Error(
    "Usage: node scripts/run-tests.mjs [all|node|ui [--shard=index/total]|node-parallel [--shard=index/total]|node-serial]",
  );
}

const files = discoverTestFiles(resolve("tests"));
const nodeTests = files.filter((file) => file.endsWith(".test.ts"));
const vitestTests = files.filter((file) => /\.spec\.tsx?$/.test(file));

if (nodeTests.length === 0 || vitestTests.length === 0) {
  throw new Error(
    `Test discovery found ${nodeTests.length} Node tests and ${vitestTests.length} Vitest tests; both suites must be non-empty.`,
  );
}

// Process and jsdom fixtures both need headroom. Bound file-level overlap
// instead of letting cold loaders and DOM work compete for every core.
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

function validateShardArgument(shard, fileCount, label) {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard);
  const index = Number(match?.[1]);
  const total = Number(match?.[2]);
  if (
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(total) ||
    index > total ||
    total > fileCount
  ) {
    throw new Error(
      `Invalid ${label} test shard: expected index/total with no empty shards.`,
    );
  }
}

function runNodeTests(files, options = []) {
  if (files.length === 0) return 0;
  const result = spawnSync(
    process.execPath,
    ["--test", "--experimental-strip-types", ...options, ...files],
    { stdio: "inherit" },
  );
  return result.status ?? 1;
}

if (suite !== "ui") {
  // Explicit groups use the Windows isolation boundary on every platform so
  // their coverage can also be verified locally. Each CI group owns a VM.
  const grouped = suite === "node-parallel" || suite === "node-serial";
  const nodeTestGroups = partitionNodeTestsByPlatform(
    nodeTests,
    grouped ? "win32" : process.platform,
  );
  if (
    grouped &&
    (!nodeTestGroups.parallel.length || !nodeTestGroups.serial.length)
  ) {
    throw new Error("Both isolated Node test groups must be non-empty.");
  }
  if (suite === "node-serial") nodeTestGroups.parallel = [];
  if (suite === "node-parallel") {
    nodeTestGroups.serial = [];
    if (shardArgument !== undefined) {
      nodeTestGroups.parallel = selectNodeTestShard(
        nodeTestGroups.parallel,
        shardArgument.slice("--shard=".length),
      );
    }
  }
  const parallelFiles = orderNodeTestsByWeight(nodeTestGroups.parallel);
  const parallelNodeResult = runNodeTests(parallelFiles, [
    `--test-concurrency=${concurrency}`,
  ]);
  if (parallelNodeResult !== 0) {
    process.exit(parallelNodeResult);
  }

  // Windows process-tree and real-host subprocess tests must not overlap
  // unrelated Node test files.
  // The rest of the suite retains bounded file-level concurrency.
  const serialNodeResult = runNodeTests(nodeTestGroups.serial, [
    "--test-concurrency=1",
  ]);
  if (serialNodeResult !== 0) {
    process.exit(serialNodeResult);
  }
}

if (suite.startsWith("node")) process.exit(0);

const vitestArgs = ["run", `--maxWorkers=${concurrency}`];
if (shardArgument !== undefined) {
  const shard = shardArgument.slice("--shard=".length);
  validateShardArgument(shard, vitestTests.length, "UI");
  vitestArgs.push(`--shard=${shard}`);
}

// Invoke the CLI module through Node instead of the package-manager shim.
// Windows installs expose the shim as `vitest.cmd`, which cannot be launched
// reliably by spawnSync without a shell.
const vitestCli = resolve("node_modules/vitest/vitest.mjs");
const vitestResult = spawnSync(
  process.execPath,
  [vitestCli, ...vitestArgs, ...vitestTests],
  {
    stdio: "inherit",
  },
);
process.exit(vitestResult.status ?? 1);
