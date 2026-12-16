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

test("wave AB: factual settle guardrails stay silent on verified work, catch post-verification shell mutations, and respect deadline circuit breaker", () => {
  // 1. Shell-generated deliverables without a prior failing/passing suite stay silent (no speculative adequacy nag),
  //    while accurately incrementing workspaceMutationCount.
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
  assert.equal(shellTracker.getDeliverySnapshot().workspaceMutationCount, 2);
  assert.equal(shellTracker.checkBeforeSettle(), null);

  // 2. Shell mutation AFTER a passing test suite triggers factual Branch 1 stale verification,
  //    protected by the centralized deadline circuit breaker.
  const staleAfterShell = createStaleVerificationTracker();
  staleAfterShell.observeToolCall({
    toolCallId: "t0",
    toolName: "bash",
    input: { command: "pytest" },
  });
  staleAfterShell.observeToolResult({
    toolCallId: "t0",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "20 passed in 0.2s" }],
  });
  staleAfterShell.observeShellWorkspaceMutations(["src/post.py"]);
  assert.equal(
    staleAfterShell.checkBeforeSettle({ remainingMs: 0, p75TurnMs: 25_000 }),
    null,
    "tight deadline suppresses continuation",
  );
  assert.match(
    staleAfterShell.checkBeforeSettle({
      remainingMs: 300_000,
      p75TurnMs: 20_000,
    }) ?? "",
    /src\/post\.py.*modified after the last passing check.*pytest/,
  );
  assert.equal(staleAfterShell.checkBeforeSettle(), null);

  // 3. Compound write + passing tail verification (`withinPassingVerification: true`) stays silent.
  const compound = createStaleVerificationTracker();
  compound.observeToolCall({
    toolCallId: "b1",
    toolName: "bash",
    input: {
      command: "cat > src/snapshot_context.cc && make test",
    },
  });
  compound.observeToolResult({
    toolCallId: "b1",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "stress reproduction passed" }],
  });
  compound.observeShellWorkspaceMutations(["src/snapshot_context.cc"], {
    withinPassingVerification: true,
    toolCallId: "b1",
  });
  assert.equal(compound.checkBeforeSettle(), null);

  // 4. Substantial production write verified by ad-hoc run or small pre-existing suite stays silent.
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
  assert.equal(adhocTracker.checkBeforeSettle(), null);
});

test("wave AB: resource-meter stays silent on routine turns without speculative coaching, and resetPromptPacing clears p75TurnMs", () => {
  const meter = createResourceMeterTracker();
  for (let i = 0; i < 4; i++) {
    assert.equal(
      meter.observe({
        contextTokens: 10_000 + i * 2_000,
        contextWindow: 400_000,
        turnIndex: i,
        cachePercent: 95,
        cost: 0.05 * i,
        elapsedMs: (i + 1) * 55_000,
        remainingMs: 600_000 - (i + 1) * 55_000,
        lastTurnMs: 55_000,
        deadlineBudgetMs: 600_000,
        workspaceMutationCount: 0,
      }),
      null,
    );
  }
  assert.equal(meter.getPacingSnapshot().p75TurnMs, 55_000);
  meter.resetPromptPacing();
  assert.equal(meter.getPacingSnapshot().p75TurnMs, null);
});

test("wave Z / AA-1 probe soundness: partial-scan soundness, sibling depth resilience, read-only shell skip, compound tail verification, and whole-directory deletion", () => {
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
    assert.deepEqual(partialProbe.diffAndAdvance(dir).changedPaths, []);

    // Newly created nested directory inside a covered root IS detected.
    const nestedDirProbe = createWorkspaceMutationProbe({ maxScanMs: 500 });
    nestedDirProbe.ensureBaseline(dir);
    fs.mkdirSync(path.join(dir, "fresh_dir", "sub"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "fresh_dir", "sub", "plan.sql"),
      "INSERT INTO t VALUES (1);\n",
    );
    assert.deepEqual(nestedDirProbe.diffAndAdvance(dir).changedPaths, [
      "fresh_dir/sub/plan.sql",
    ]);

    // Tiny maxChars (1) is bounded.
    const tiny = buildWorkspaceMap(dir, { maxChars: 1 });
    assert.ok(tiny !== null && tiny.length <= 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 2. Strict fail-closed shellCommandMayMutate fast-path & tail verification ordering.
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

  // 3. Deleted file & whole-directory deletion detection under covered ancestor.
  const delDir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-aa1-"));
  try {
    fs.writeFileSync(path.join(delDir, "keep.py"), "a = 1\n");
    fs.writeFileSync(path.join(delDir, "drop.py"), "b = 2\n");
    fs.mkdirSync(path.join(delDir, "gone_dir"), { recursive: true });
    fs.writeFileSync(path.join(delDir, "gone_dir", "nested.py"), "c = 3\n");
    const probe = createWorkspaceMutationProbe({ maxScanMs: 500 });
    probe.ensureBaseline(delDir);
    fs.unlinkSync(path.join(delDir, "drop.py"));
    fs.rmSync(path.join(delDir, "gone_dir"), { recursive: true, force: true });
    fs.writeFileSync(
      path.join(delDir, "keep.py"),
      Array.from({ length: 12 }, (_, i) => `a_${i} = ${i}`).join("\n") + "\n",
    );
    const diff = probe.diffAndAdvance(delDir);
    assert.deepEqual(diff.changedPaths, ["keep.py"]);
    assert.deepEqual([...diff.deletedPaths].sort(), [
      "drop.py",
      "gone_dir/nested.py",
    ]);
  } finally {
    fs.rmSync(delDir, { recursive: true, force: true });
  }
});
