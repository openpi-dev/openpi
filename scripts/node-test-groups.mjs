import { resolve } from "node:path";
import {
  getNodeTestWeight,
  normalizeTestWeightKey,
} from "./test-shard-weights.mjs";

// This fixture starts a real Pi host in a subprocess with an 8-second bound.
// Under the Windows parallel suite, cold extension loading can consume that
// bound. Reuse the isolated-process group without extending test deadlines.
const setupIntegrationTest = resolve(
  "tests",
  "extensions",
  "setup",
  "integration.test.ts",
);
// Real sandbox subprocesses have short execution watchdogs. Keep their cold
// Windows startup isolated without increasing the runtime's timeout budget.
const workflowExecutionTest = resolve(
  "tests",
  "extensions",
  "workflows",
  "execute.e2e.test.ts",
);
// These real Node subprocesses also use a one-second execution watchdog.
const gitInfoProcessTest = resolve(
  "tests",
  "extensions",
  "git-info",
  "process.test.ts",
);
// This real Pi fixture launches PowerShell and Node behind a socket gate.
// Keep cold Windows startup out of the parallel shards without weakening its
// ordering assertions or extending its 15-second watchdog.
const postEditLifecycleTest = resolve(
  "tests",
  "extensions",
  "post-edit",
  "lifecycle.test.ts",
);

const compareKeys = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

export function partitionNodeTestsByPlatform(
  files,
  platform = process.platform,
) {
  if (platform !== "win32") {
    return { parallel: files, serial: [] };
  }

  const parallel = [];
  const serial = [];
  for (const file of files) {
    (file === setupIntegrationTest ||
    file === workflowExecutionTest ||
    file === gitInfoProcessTest ||
    file === postEditLifecycleTest
      ? serial
      : parallel
    ).push(file);
  }
  return { parallel, serial };
}

// Schedule slowest test files first so parallel workers stay saturated instead
// of stalling on tail stragglers at the end of alphabetical discovery order.
export function orderNodeTestsByWeight(files) {
  return files
    .map((file) => ({
      file,
      key: normalizeTestWeightKey(file),
      weight: getNodeTestWeight(file),
    }))
    .sort((left, right) => {
      if (right.weight !== left.weight) return right.weight - left.weight;
      return compareKeys(left.key, right.key);
    })
    .map((entry) => entry.file);
}

export function selectNodeTestShard(files, shard) {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard);
  const index = Number(match?.[1]);
  const total = Number(match?.[2]);
  if (
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(total) ||
    index > total ||
    total > files.length
  ) {
    throw new Error(
      "Invalid Node test shard: expected index/total with no empty shards.",
    );
  }

  // Longest-Processing-Time (LPT) bin-packing balances total shard runtime
  // deterministically while preserving non-empty shards whenever total <= files.length.
  const ordered = orderNodeTestsByWeight(files);
  const loads = new Array(total).fill(0);
  const buckets = Array.from({ length: total }, () => []);

  for (const file of ordered) {
    let targetBin = 0;
    for (let bin = 1; bin < total; bin += 1) {
      if (loads[bin] < loads[targetBin]) {
        targetBin = bin;
      }
    }
    buckets[targetBin].push(file);
    loads[targetBin] += getNodeTestWeight(file);
  }

  return buckets[index - 1];
}
