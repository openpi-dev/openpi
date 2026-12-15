import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { createResourceMeterTracker } from "../../../extensions/model-info/resource-meter.ts";
import { createStaleVerificationTracker } from "../../../extensions/model-info/verification-guard.ts";
import { buildWorkspaceMap } from "../../../extensions/model-info/workspace-map.ts";
import { createWorkspaceMutationProbe } from "../../../extensions/model-info/workspace-mutation-probe.ts";

test("wave Z.0: workspace-map eliminates A-Z censoring on small repos, distinguishes empty vs non-empty dirs, and skips symlinks", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-z0-map-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-z0-out-"));
  try {
    fs.mkdirSync(path.join(dir, "data", "nested"), { recursive: true });
    fs.mkdirSync(path.join(dir, "empty"), { recursive: true });
    for (const name of [
      "a.sql",
      "b.sql",
      "c.sql",
      "d.sql",
      "e.sql",
      "f.sql",
      "wip_continuation.sql",
      "z_final.sql",
    ]) {
      fs.writeFileSync(path.join(dir, "data", name), "SELECT 1;\n");
    }
    fs.writeFileSync(path.join(dir, "data", "nested", "x.txt"), "hi\n");
    fs.writeFileSync(path.join(outside, "secret.txt"), "TOP_SECRET\n");
    fs.symlinkSync(
      path.join(outside, "secret.txt"),
      path.join(dir, "leak_link.txt"),
    );

    const map = buildWorkspaceMap(dir);
    assert.ok(map);
    assert.ok(map.startsWith("# Initial partial workspace listing"));
    assert.ok(
      map.includes("wip_continuation.sql (1L)") &&
        map.includes("z_final.sql (1L)"),
      `small repo must not A-Z truncate late files: ${map}`,
    );
    assert.ok(map.includes("empty/ (0)"));
    assert.ok(map.includes("nested/ (1 entries)"));
    assert.ok(!map.includes("leak_link.txt"), "symlinks must be ignored");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("wave Z.1a: WorkspaceMutationProbe detects shell-created deliverables while ignoring build noise and synced edits", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-z1-probe-"));
  try {
    fs.mkdirSync(path.join(dir, "output"), { recursive: true });
    fs.writeFileSync(path.join(dir, "README.md"), "# demo\n");

    const probe = createWorkspaceMutationProbe();
    probe.ensureBaseline(dir);

    // Explicit edit synced in O(1) should NOT appear in shell diff.
    fs.writeFileSync(path.join(dir, "app.py"), "print('v1')\n");
    probe.syncKnownPath(dir, "app.py");

    // Shell creates SQL deliverables + build cache noise.
    fs.writeFileSync(
      path.join(dir, "output", "erp_writeback.sql"),
      "INSERT INTO t VALUES (1);\n",
    );
    fs.writeFileSync(path.join(dir, "temp.pyc"), "bytecode");
    fs.mkdirSync(path.join(dir, "__pycache__"), { recursive: true });
    fs.writeFileSync(path.join(dir, "__pycache__", "app.cpython.pyc"), "bin");

    const diff = probe.diffAndAdvance(dir);
    assert.equal(diff.coverage, "complete");
    assert.deepEqual(diff.changedPaths, ["output/erp_writeback.sql"]);

    // Second diff with no further changes is empty.
    assert.deepEqual(probe.diffAndAdvance(dir).changedPaths, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("wave Z.1b: adequacy gate catches shell deliverables, substantial unverified writes, and pre-existing small smoke suites while respecting guardrails", () => {
  // 1. Shell-generated deliverables without formal test suite fire once.
  const shellTracker = createStaleVerificationTracker();
  shellTracker.observeToolCall({
    toolCallId: "b1",
    toolName: "bash",
    input: { command: "python3 /tmp/plan.py" },
  });
  shellTracker.observeToolResult({
    toolCallId: "b1",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
  });
  shellTracker.observeShellWorkspaceMutations([
    "output/erp_writeback.sql",
    "output/mes_writeback.sql",
  ]);
  const shellNotice = shellTracker.checkBeforeSettle();
  assert.match(
    shellNotice ?? "",
    /output\/erp_writeback\.sql.*shell execution with no passing test-suite record/,
  );
  assert.equal(shellTracker.checkBeforeSettle(), null);

  // 2. Substantial production write (>=20 lines) with only ad-hoc non-scratch check fires once.
  const adhocTracker = createStaleVerificationTracker();
  const body25Lines = Array.from(
    { length: 25 },
    (_, i) => `x_${i} = ${i}`,
  ).join("\n");
  adhocTracker.observeToolCall({
    toolCallId: "w1",
    toolName: "write",
    input: { path: "filter.py", content: body25Lines },
  });
  adhocTracker.observeToolResult({
    toolCallId: "w1",
    toolName: "write",
    isError: false,
  });
  adhocTracker.observeToolCall({
    toolCallId: "s1",
    toolName: "bash",
    input: { command: "python3 filter.py --check" },
  });
  adhocTracker.observeToolResult({
    toolCallId: "s1",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
  });
  // Tight remaining budget suppresses challenge (circuit breaker protects slow models).
  assert.equal(
    adhocTracker.checkBeforeSettle({ remainingMs: 60_000, p75TurnMs: 50_000 }),
    null,
  );
  assert.match(
    adhocTracker.checkBeforeSettle({
      remainingMs: 300_000,
      p75TurnMs: 20_000,
    }) ?? "",
    /filter\.py.*no passing test-suite record/,
  );
  assert.equal(adhocTracker.checkBeforeSettle(), null);

  // 3. Pre-existing small smoke suite (<=12 passed, 0 new tests) fires once after >=8-line prod change;
  //    stays silent when agent added tests or when comprehensive suite (>12 passed) ran.
  const smokeTracker = createStaleVerificationTracker();
  const edit10Lines = Array.from({ length: 10 }, (_, i) => `line_${i}`).join(
    "\n",
  );
  smokeTracker.observeToolCall({
    toolCallId: "e1",
    toolName: "edit",
    input: { path: "src/wal.py", oldText: "pass", newText: edit10Lines },
  });
  smokeTracker.observeToolResult({
    toolCallId: "e1",
    toolName: "edit",
    isError: false,
  });
  smokeTracker.observeToolCall({
    toolCallId: "t1",
    toolName: "bash",
    input: { command: "pytest" },
  });
  smokeTracker.observeToolResult({
    toolCallId: "t1",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "3 passed in 0.12s" }],
  });
  assert.match(
    smokeTracker.checkBeforeSettle() ?? "",
    /Only pre-existing tests.*3 passed.*0 new test cases/,
  );
  assert.equal(smokeTracker.checkBeforeSettle(), null);

  // Adding a test file suppresses the pre-existing-only challenge.
  const withTests = createStaleVerificationTracker();
  withTests.observeToolCall({
    toolCallId: "e2",
    toolName: "edit",
    input: { path: "src/wal.py", oldText: "pass", newText: edit10Lines },
  });
  withTests.observeToolResult({
    toolCallId: "e2",
    toolName: "edit",
    isError: false,
  });
  withTests.observeToolCall({
    toolCallId: "te2",
    toolName: "edit",
    input: {
      path: "tests/test_wal.py",
      oldText: "",
      newText: "def test_edge(): pass",
    },
  });
  withTests.observeToolResult({
    toolCallId: "te2",
    toolName: "edit",
    isError: false,
  });
  withTests.observeToolCall({
    toolCallId: "t2",
    toolName: "bash",
    input: { command: "pytest" },
  });
  withTests.observeToolResult({
    toolCallId: "t2",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "4 passed in 0.14s" }],
  });
  assert.equal(withTests.checkBeforeSettle(), null);
});

test("wave Z.2: early slow-turn pacing fires at turn 2 for slow models and serial micro-turn sensor fires once", () => {
  // 1. Slow model (55s/turn, 600s budget -> ~7 rounds left at turn 2) gets early pacing fact.
  const slow = createResourceMeterTracker();
  assert.equal(
    slow.observe({
      contextTokens: 10_000,
      contextWindow: 400_000,
      turnIndex: 0,
      cachePercent: 95,
      cost: 0,
      elapsedMs: 55_000,
      remainingMs: 545_000,
      lastTurnMs: 55_000,
      deadlineBudgetMs: 600_000,
      workspaceMutationCount: 0,
    }),
    null,
  );
  const turn2Alert = slow.observe({
    contextTokens: 14_000,
    contextWindow: 400_000,
    turnIndex: 1,
    cachePercent: 97,
    cost: 0,
    elapsedMs: 110_000,
    remainingMs: 490_000,
    lastTurnMs: 55_000,
    deadlineBudgetMs: 600_000,
    workspaceMutationCount: 0,
  });
  assert.ok(turn2Alert?.includes("rounds at ~55s/round"));
  assert.ok(turn2Alert?.includes("0 workspace writes observed yet"));

  // Fast model (12s/turn, 900s budget -> ~70 rounds left) stays completely silent.
  const fast = createResourceMeterTracker();
  for (let i = 0; i < 3; i++) {
    assert.equal(
      fast.observe({
        contextTokens: 10_000 + i * 1_000,
        contextWindow: 272_000,
        turnIndex: i,
        cachePercent: 90,
        cost: 0.05,
        elapsedMs: (i + 1) * 12_000,
        remainingMs: 900_000 - (i + 1) * 12_000,
        lastTurnMs: 12_000,
        deadlineBudgetMs: 900_000,
        workspaceMutationCount: 0,
      }),
      null,
    );
  }

  // 2. Serial single-tool micro-turn sensor fires ONCE on 2 consecutive slow single-write turns.
  const serial = createResourceMeterTracker();
  assert.equal(
    serial.observe({
      contextTokens: 12_000,
      contextWindow: 272_000,
      turnIndex: 4,
      cachePercent: 90,
      cost: 0.1,
      elapsedMs: 80_000,
      lastTurnMs: 20_000,
      workspaceMutationCount: 1,
      singleNonErrorToolKind: "mutation",
    }),
    null,
  );
  const serialNotice = serial.observe({
    contextTokens: 14_000,
    contextWindow: 272_000,
    turnIndex: 5,
    cachePercent: 90,
    cost: 0.15,
    elapsedMs: 105_000,
    lastTurnMs: 25_000,
    workspaceMutationCount: 2,
    singleNonErrorToolKind: "mutation",
  });
  assert.ok(serialNotice?.includes("last 2 turns each ran 1 write/edit call"));
  // Never repeats on a 3rd sequential turn.
  assert.equal(
    serial.observe({
      contextTokens: 16_000,
      contextWindow: 272_000,
      turnIndex: 6,
      cachePercent: 90,
      cost: 0.2,
      elapsedMs: 130_000,
      lastTurnMs: 25_000,
      workspaceMutationCount: 3,
      singleNonErrorToolKind: "mutation",
    }),
    null,
  );
});
