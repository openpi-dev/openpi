import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { createResourceMeterTracker } from "../../../extensions/model-info/resource-meter.ts";
import {
  classifyVerificationCommand,
  createStaleVerificationTracker,
} from "../../../extensions/model-info/verification-guard.ts";
import { buildWorkspaceMap } from "../../../extensions/model-info/workspace-map.ts";
import {
  createWorkspaceMutationProbe,
  isCompoundShellCommand,
  isVerificationAtTailOfCompound,
  shellCommandMayMutate,
} from "../../../extensions/model-info/workspace-mutation-probe.ts";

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
      map.includes("wip_continuation.sql (10B)") &&
        map.includes("z_final.sql (10B)"),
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

    const probe = createWorkspaceMutationProbe({ maxScanMs: 500 });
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
    /Only a small test suite \(`pytest`, 3 passed\).*0 new test files/,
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

test("wave Z audit regressions: partial-scan soundness, sibling depth resilience, centralized deadline breaker, no mixed double-nag, and prompt-scoped pacing reset", () => {
  // 1. Over-depth subtree must NOT prevent scanning unrelated siblings, and partial
  //    baseline scans must NOT fabricate creations for previously unseen unchanged files.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-wavez-audit-"));
  try {
    fs.mkdirSync(path.join(dir, "a", "b", "c", "d", "e", "f"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(dir, "a", "b", "c", "d", "e", "f", "deep.txt"),
      "x\n",
    );
    fs.mkdirSync(path.join(dir, "z_output"), { recursive: true });
    fs.writeFileSync(path.join(dir, "..config.py"), "X = 1\n");

    const siblingProbe = createWorkspaceMutationProbe({ maxDepth: 2 });
    siblingProbe.ensureBaseline(dir);
    // Sync ..config.py (leading double dot is a valid filename inside workspace).
    fs.writeFileSync(path.join(dir, "..config.py"), "X = 2\n");
    siblingProbe.syncKnownPath(dir, "@..config.py");
    fs.writeFileSync(path.join(dir, "z_output", "result.sql"), "SELECT 1;\n");
    const siblingDiff = siblingProbe.diffAndAdvance(dir);
    assert.deepEqual(siblingDiff.changedPaths, ["z_output/result.sql"]);
    assert.equal(siblingDiff.coverage, "partial");

    // Partial baseline (maxFiles: 1) followed by full scan must NOT manufacture
    // mutations for unchanged files that were simply omitted by the tight cap.
    fs.mkdirSync(path.join(dir, "bulk"), { recursive: true });
    for (let i = 0; i < 6; i++) {
      fs.writeFileSync(path.join(dir, "bulk", `f${i}.txt`), `v${i}\n`);
    }
    const partialProbe = createWorkspaceMutationProbe({ maxFiles: 1 });
    partialProbe.ensureBaseline(dir);
    // Re-running with zero file changes must yield 0 manufactured mutations.
    assert.deepEqual(partialProbe.diffAndAdvance(dir).changedPaths, []);

    // Newly created nested directory inside a covered root IS detected.
    const nestedDirProbe = createWorkspaceMutationProbe();
    nestedDirProbe.ensureBaseline(dir);
    fs.mkdirSync(path.join(dir, "fresh_dir", "sub"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "fresh_dir", "sub", "plan.sql"),
      "INSERT INTO t VALUES (1);\n",
    );
    assert.deepEqual(nestedDirProbe.diffAndAdvance(dir).changedPaths, [
      "fresh_dir/sub/plan.sql",
    ]);

    // Tiny maxChars (1) and bidi/line-separator chars are bounded and sanitized.
    const tiny = buildWorkspaceMap(dir, { maxChars: 1 });
    assert.ok(tiny !== null && tiny.length <= 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 2. Shell-generated executable code followed by filtered pytest triggers filtered adequacy.
  const shellFiltered = createStaleVerificationTracker();
  shellFiltered.observeShellWorkspaceMutations(["src/gen.py"]);
  shellFiltered.observeToolCall({
    toolCallId: "f1",
    toolName: "bash",
    input: { command: "pytest -k gen" },
  });
  shellFiltered.observeToolResult({
    toolCallId: "f1",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "2 passed in 0.05s" }],
  });
  assert.match(
    shellFiltered.checkBeforeSettle() ?? "",
    /filtered\/narrow check.*src\/gen\.py/,
  );

  // 3. Deadline circuit breaker protects ALL continuations (including stale-verification).
  const staleUnderBudget = createStaleVerificationTracker();
  staleUnderBudget.observeToolCall({
    toolCallId: "t0",
    toolName: "bash",
    input: { command: "pytest" },
  });
  staleUnderBudget.observeToolResult({
    toolCallId: "t0",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "20 passed in 0.2s" }],
  });
  staleUnderBudget.observeShellWorkspaceMutations(["src/post.py"]);
  assert.equal(
    staleUnderBudget.checkBeforeSettle({ remainingMs: 0, p75TurnMs: 25_000 }),
    null,
  );

  // 4. Mixed shell + direct edit produces at most ONE settle challenge (no consecutive double-nag).
  const mixed = createStaleVerificationTracker();
  mixed.observeToolCall({
    toolCallId: "b1",
    toolName: "bash",
    input: { command: "python3 /tmp/gen.py" },
  });
  mixed.observeToolResult({
    toolCallId: "b1",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
  });
  mixed.observeShellWorkspaceMutations(["output/out.sql"]);
  mixed.observeToolCall({
    toolCallId: "w1",
    toolName: "write",
    input: { path: "src/x.py", content: "x = 1\n" },
  });
  mixed.observeToolResult({
    toolCallId: "w1",
    toolName: "write",
    isError: false,
  });
  assert.ok(mixed.checkBeforeSettle());
  assert.equal(mixed.checkBeforeSettle(), null);

  // 5. Smoke-suite evidence keeps command atomic (`pytest` + `npm run lint` reports `pytest`, not lint)
  //    and nested `src/test_parser.py` counts as a test file.
  const atomic = createStaleVerificationTracker();
  atomic.observeToolCall({
    toolCallId: "base",
    toolName: "bash",
    input: { command: "pytest" },
  });
  atomic.observeToolResult({
    toolCallId: "base",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "3 passed in 0.1s" }],
  });
  atomic.observeToolCall({
    toolCallId: "e1",
    toolName: "edit",
    input: {
      path: "src/core.py",
      oldText: "pass",
      newText: Array.from({ length: 10 }, (_, i) => `v_${i} = ${i}`).join("\n"),
    },
  });
  atomic.observeToolResult({
    toolCallId: "e1",
    toolName: "edit",
    isError: false,
  });
  atomic.observeToolCall({
    toolCallId: "t2",
    toolName: "bash",
    input: { command: "pytest" },
  });
  atomic.observeToolResult({
    toolCallId: "t2",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "3 passed in 0.1s" }],
  });
  atomic.observeToolCall({
    toolCallId: "lint",
    toolName: "bash",
    input: { command: "npm run lint" },
  });
  atomic.observeToolResult({
    toolCallId: "lint",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "ok" }],
  });
  const atomicNotice = atomic.checkBeforeSettle() ?? "";
  assert.match(atomicNotice, /Only pre-existing tests \(`pytest`, 3 passed\)/);
  assert.ok(!atomicNotice.includes("npm run lint"));

  const nestedPyTest = createStaleVerificationTracker();
  nestedPyTest.observeToolCall({
    toolCallId: "w_test",
    toolName: "write",
    input: {
      path: "src/test_parser.py",
      content: Array.from(
        { length: 30 },
        (_, i) => `def test_${i}(): pass`,
      ).join("\n"),
    },
  });
  nestedPyTest.observeToolResult({
    toolCallId: "w_test",
    toolName: "write",
    isError: false,
  });
  nestedPyTest.observeToolCall({
    toolCallId: "run_p",
    toolName: "bash",
    input: { command: "pytest" },
  });
  nestedPyTest.observeToolResult({
    toolCallId: "run_p",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "5 passed in 0.1s" }],
  });
  assert.equal(nestedPyTest.checkBeforeSettle(), null);

  // 6. resetPromptPacing clears slow-turn history & serial latches across prompts.
  const meter = createResourceMeterTracker();
  meter.observe({
    contextTokens: 10_000,
    contextWindow: 272_000,
    turnIndex: 0,
    cachePercent: 90,
    cost: 0,
    elapsedMs: 55_000,
    lastTurnMs: 55_000,
    singleNonErrorToolKind: "read",
  });
  meter.observe({
    contextTokens: 12_000,
    contextWindow: 272_000,
    turnIndex: 1,
    cachePercent: 90,
    cost: 0,
    elapsedMs: 110_000,
    lastTurnMs: 55_000,
    singleNonErrorToolKind: "read",
  });
  assert.equal(meter.getPacingSnapshot().p75TurnMs, 55_000);
  meter.resetPromptPacing();
  assert.equal(meter.getPacingSnapshot().p75TurnMs, null);
});

test("wave AA-1: read-only shell skip, compound write+test tracking, count-free C++ adequacy, pre-existing >12 suite check, and 50% mid-budget fast-turn horizon", () => {
  // 1. Strict fail-closed shellCommandMayMutate fast-path & tail verification ordering
  assert.equal(
    shellCommandMayMutate("ls -la && git status | head -n 20"),
    false,
  );
  assert.equal(shellCommandMayMutate("rg foo src/ | wc -l"), false);
  assert.equal(shellCommandMayMutate("env touch generated.py"), true);
  assert.equal(shellCommandMayMutate("sort -o output.txt input.txt"), true);
  assert.equal(shellCommandMayMutate("sed -n '1,20p' app.py"), true);
  assert.equal(shellCommandMayMutate("sed -Ei 's/a/b/' app.py"), true);
  assert.equal(shellCommandMayMutate("git diff --output=changes.patch"), true);
  assert.equal(shellCommandMayMutate("git branch new-branch"), true);
  assert.equal(shellCommandMayMutate("ls -la", "powershell"), true);
  assert.equal(
    shellCommandMayMutate("cat > src/a.cc <<'EOF'\nint x;\nEOF"),
    true,
  );
  assert.equal(shellCommandMayMutate("python3 solve.py"), true);
  assert.equal(isCompoundShellCommand("pytest -q"), false);
  assert.equal(
    isCompoundShellCommand(
      "cat > src/snapshot_context.cc <<'EOF'\n...\nEOF && make test",
    ),
    true,
  );
  const isVerif = (seg: string) =>
    classifyVerificationCommand(seg).isVerification;
  assert.equal(
    isVerificationAtTailOfCompound("cat > src/a.cc && make test", isVerif),
    true,
  );
  assert.equal(
    isVerificationAtTailOfCompound("pytest && python3 generate.py", isVerif),
    false,
  );

  // 2. Deleted file & whole-directory deletion detection under covered ancestor
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-aa1-"));
  try {
    fs.writeFileSync(path.join(dir, "keep.py"), "a = 1\n");
    fs.writeFileSync(path.join(dir, "drop.py"), "b = 2\n");
    fs.mkdirSync(path.join(dir, "gone_dir"), { recursive: true });
    fs.writeFileSync(path.join(dir, "gone_dir", "nested.py"), "c = 3\n");
    const probe = createWorkspaceMutationProbe({ maxScanMs: 500 });
    probe.ensureBaseline(dir);
    fs.unlinkSync(path.join(dir, "drop.py"));
    fs.rmSync(path.join(dir, "gone_dir"), { recursive: true, force: true });
    fs.writeFileSync(
      path.join(dir, "keep.py"),
      Array.from({ length: 12 }, (_, i) => `a_${i} = ${i}`).join("\n") + "\n",
    );
    const diff = probe.diffAndAdvance(dir);
    assert.deepEqual(diff.changedPaths, ["keep.py"]);
    assert.deepEqual([...diff.deletedPaths].sort(), [
      "drop.py",
      "gone_dir/nested.py",
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 3. Compound write + count-free C++ `make test` preserves mutation and triggers once
  const cpp = createStaleVerificationTracker();
  cpp.observeToolCall({
    toolCallId: "b1",
    toolName: "bash",
    input: {
      command: "cat > src/snapshot_context.cc && make test && make repro",
    },
  });
  cpp.observeToolResult({
    toolCallId: "b1",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "stress reproduction passed" }],
  });
  cpp.observeShellWorkspaceMutations(["src/snapshot_context.cc"], {
    withinPassingVerification: true,
  });
  const cppNotice = cpp.checkBeforeSettle() ?? "";
  assert.match(
    cppNotice,
    /Modified src\/snapshot_context\.cc.*assertion count unknown.*0 new\/updated test files/,
  );
  assert.equal(cpp.checkBeforeSettle(), null);

  // 3b. Filtered compound after unfiltered baseline must NOT inherit unfiltered status or old 25-test count
  const filtAfterFull = createStaleVerificationTracker();
  filtAfterFull.observeToolCall({
    toolCallId: "full0",
    toolName: "bash",
    input: { command: "pytest" },
  });
  filtAfterFull.observeToolResult({
    toolCallId: "full0",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "25 passed in 0.3s" }],
  });
  filtAfterFull.observeToolCall({
    toolCallId: "f1",
    toolName: "bash",
    input: { command: "cat > src/x.py && pytest -k specific_case" },
  });
  filtAfterFull.observeToolResult({
    toolCallId: "f1",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "1 passed in 0.05s" }],
  });
  filtAfterFull.observeShellWorkspaceMutations(["src/x.py"], {
    withinPassingVerification: true,
  });
  assert.match(
    filtAfterFull.checkBeforeSettle() ?? "",
    /filtered\/narrow check.*src\/x\.py/,
  );

  // 3c. Count-free post-edit check after counted baseline still triggers count-free adequacy
  const countFreeAfterBaseline = createStaleVerificationTracker();
  countFreeAfterBaseline.observeToolCall({
    toolCallId: "base0",
    toolName: "bash",
    input: { command: "pytest" },
  });
  countFreeAfterBaseline.observeToolResult({
    toolCallId: "base0",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "25 passed in 0.3s" }],
  });
  countFreeAfterBaseline.observeShellWorkspaceMutations(["src/core.cc"]);
  countFreeAfterBaseline.observeToolCall({
    toolCallId: "mk1",
    toolName: "bash",
    input: { command: "make test" },
  });
  countFreeAfterBaseline.observeToolResult({
    toolCallId: "mk1",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "all custom checks ok" }],
  });
  assert.match(
    countFreeAfterBaseline.checkBeforeSettle() ?? "",
    /assertion count unknown.*0 new\/updated test files/,
  );

  // 4. Pre-existing suite with >12 tests (e.g. 25 passed before & after, 0 new test files) triggers once
  const largePreexisting = createStaleVerificationTracker();
  largePreexisting.observeToolCall({
    toolCallId: "base",
    toolName: "bash",
    input: { command: "pytest" },
  });
  largePreexisting.observeToolResult({
    toolCallId: "base",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "25 passed in 0.4s" }],
  });
  largePreexisting.observeToolCall({
    toolCallId: "e1",
    toolName: "edit",
    input: {
      path: "src/wal.py",
      oldText: "pass",
      newText: Array.from({ length: 10 }, (_, i) => `x_${i} = ${i}`).join("\n"),
    },
  });
  largePreexisting.observeToolResult({
    toolCallId: "e1",
    toolName: "edit",
    isError: false,
  });
  largePreexisting.observeToolCall({
    toolCallId: "t2",
    toolName: "bash",
    input: { command: "pytest" },
  });
  largePreexisting.observeToolResult({
    toolCallId: "t2",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "25 passed in 0.4s" }],
  });
  assert.match(
    largePreexisting.checkBeforeSettle() ?? "",
    /Only pre-existing tests \(`pytest`, 25 passed\)/,
  );
  assert.equal(largePreexisting.checkBeforeSettle(), null);

  // 5. Mid-budget 50% factual horizon fires once on fast-turn (~15s) model
  const fastMeter = createResourceMeterTracker();
  for (let i = 0; i < 18; i++) {
    const out = fastMeter.observe({
      contextTokens: 20_000 + i * 1_000,
      contextWindow: 400_000,
      turnIndex: i,
      cachePercent: 95,
      cost: 0,
      elapsedMs: (i + 1) * 15_000,
      remainingMs: 600_000 - (i + 1) * 15_000,
      lastTurnMs: 15_000,
      deadlineBudgetMs: 600_000,
      workspaceMutationCount: 0,
    });
    assert.equal(out, null);
  }
  const midOut = fastMeter.observe({
    contextTokens: 40_000,
    contextWindow: 400_000,
    turnIndex: 19,
    cachePercent: 96,
    cost: 0,
    elapsedMs: 300_000,
    remainingMs: 300_000,
    lastTurnMs: 15_000,
    deadlineBudgetMs: 600_000,
    workspaceMutationCount: 0,
  });
  assert.ok(midOut?.includes("remaining 5m00s"));
  assert.ok(midOut?.includes("0 workspace writes observed yet"));
  // Next turn does not repeat mid-budget horizon.
  assert.equal(
    fastMeter.observe({
      contextTokens: 42_000,
      contextWindow: 400_000,
      turnIndex: 20,
      cachePercent: 96,
      cost: 0,
      elapsedMs: 315_000,
      remainingMs: 285_000,
      lastTurnMs: 15_000,
      deadlineBudgetMs: 600_000,
      workspaceMutationCount: 0,
    }),
    null,
  );
});
