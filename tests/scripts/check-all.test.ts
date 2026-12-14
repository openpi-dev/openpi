import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
// @ts-expect-error The parallel check runner is a JavaScript module without declarations.
import { CHECK_SCRIPTS, runChecks } from "../../scripts/check-all.mjs";

function makeBufferStream() {
  let text = "";
  return {
    stream: {
      write(chunk: string) {
        text += chunk;
        return true;
      },
    },
    read: () => text,
  };
}

function makeFakeBunScript(root: string) {
  const scriptPath = join(root, "fake-bun.mjs");
  writeFileSync(
    scriptPath,
    `
import { appendFileSync } from "node:fs";
const script = process.argv[2];
const delays = process.env.FAKE_DELAYS ? JSON.parse(process.env.FAKE_DELAYS) : {};
const delay = Number(delays[script] ?? process.env.FAKE_DELAY_MS ?? "0");
if (process.env.EVENT_LOG) {
  appendFileSync(process.env.EVENT_LOG, JSON.stringify({ event: "start", script, at: Date.now() }) + "\\n");
}
await new Promise((resolve) => setTimeout(resolve, delay));
if (process.env.EVENT_LOG) {
  appendFileSync(process.env.EVENT_LOG, JSON.stringify({ event: "end", script, at: Date.now() }) + "\\n");
}
if (process.env.FAIL_SCRIPT === script) {
  process.stdout.write("stdout from " + script + "\\n");
  process.stderr.write("stderr from " + script + "\\n");
  process.exit(Number(process.env.FAIL_CODE ?? "3"));
}
process.stdout.write("ok " + script + "\\n");
`,
  );
  return scriptPath;
}

test("CHECK_SCRIPTS covers all seven repository checks", () => {
  assert.deepEqual(CHECK_SCRIPTS, [
    "check:config-contract",
    "check:docs-contract",
    "check:discipline",
    "format:check",
    "lint",
    "typecheck",
    "check:web",
  ]);
});

test("runChecks executes tasks in parallel and prints per-task timings", async () => {
  const root = mkdtempSync(join(tmpdir(), "openpi-check-all-"));
  try {
    const scriptPath = makeFakeBunScript(root);
    const stdout = makeBufferStream();
    const stderr = makeBufferStream();
    const result = await runChecks({
      scripts: ["a", "b", "c"],
      bunCommand: process.execPath,
      bunArgs: [scriptPath],
      cwd: root,
      env: { ...process.env, FAKE_DELAY_MS: "120" },
      stdout: stdout.stream,
      stderr: stderr.stream,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.results.length, 3);
    assert.match(stdout.read(), /✓ a \(/);
    assert.match(stdout.read(), /✓ b \(/);
    assert.match(stdout.read(), /✓ c \(/);
    assert.match(stdout.read(), /check: 3\/3 passed/);
    assert.equal(stderr.read(), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runChecks starts format:check and lint in parallel only after check:web completes", async () => {
  const root = mkdtempSync(join(tmpdir(), "openpi-check-all-phase-"));
  const eventLog = join(root, "events.jsonl");
  try {
    const scriptPath = makeFakeBunScript(root);
    const stdout = makeBufferStream();
    const stderr = makeBufferStream();
    const result = await runChecks({
      scripts: ["check:web", "typecheck", "format:check", "lint"],
      bunCommand: process.execPath,
      bunArgs: [scriptPath],
      cwd: root,
      env: {
        ...process.env,
        EVENT_LOG: eventLog,
        FAKE_DELAYS: JSON.stringify({
          "check:web": 160,
          typecheck: 160,
          "format:check": 80,
          lint: 80,
        }),
      },
      stdout: stdout.stream,
      stderr: stderr.stream,
    });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(
      result.results.map((item: { script: string }) => item.script),
      ["check:web", "typecheck", "format:check", "lint"],
    );
    const events = readFileSync(eventLog, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as { event: string; script: string; at: number },
      );
    const endOf = (script: string) =>
      events.findIndex(
        (entry) => entry.event === "end" && entry.script === script,
      );
    const startOf = (script: string) =>
      events.findIndex(
        (entry) => entry.event === "start" && entry.script === script,
      );
    assert.ok(startOf("typecheck") < endOf("check:web"));
    assert.ok(startOf("format:check") > endOf("check:web"));
    assert.ok(startOf("lint") > endOf("check:web"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runChecks buffers failed task output and propagates exact non-zero exit code", async () => {
  const root = mkdtempSync(join(tmpdir(), "openpi-check-all-fail-"));
  try {
    const scriptPath = makeFakeBunScript(root);
    const stdout = makeBufferStream();
    const stderr = makeBufferStream();
    const result = await runChecks({
      scripts: ["pass-one", "fail-two", "pass-three"],
      bunCommand: process.execPath,
      bunArgs: [scriptPath],
      cwd: root,
      env: {
        ...process.env,
        FAIL_SCRIPT: "fail-two",
        FAIL_CODE: "9",
      },
      stdout: stdout.stream,
      stderr: stderr.stream,
    });
    assert.equal(result.exitCode, 9);
    assert.match(stdout.read(), /✗ fail-two \(.*, exit 9\)/);
    assert.match(stderr.read(), /--- fail-two failed \(exit 9\) ---/);
    assert.match(stderr.read(), /stdout from fail-two/);
    assert.match(stderr.read(), /stderr from fail-two/);
    assert.match(stderr.read(), /check: 2\/3 passed, 1 failed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
