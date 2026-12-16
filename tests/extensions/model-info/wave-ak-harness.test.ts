import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { probeDeliverableInvariants } from "../../../extensions/model-info/deliverable-probe.ts";
import { projectTurn0ShellOutput } from "../../../extensions/model-info/output-projection.ts";
import {
  buildSoftSplitCodemodePlan,
  INDEPENDENT_ACCEPTANCE_CHECK_GUIDELINE,
} from "../../../extensions/model-info/soft-split-codemode.ts";
import { createStaleVerificationTracker } from "../../../extensions/model-info/verification-guard.ts";

test("Wave AK-P0: codemode structured single-line JSON return values are NOT chopped by Stage 0 monsterClipMode", () => {
  const payload = JSON.stringify({
    sweep: Array.from({ length: 120 }, (_, i) => ({
      id: i,
      wavelength_nm: 1550 + i * 0.4,
      crosstalk_db: -32.5 - (i % 7) * 0.1,
      feasible: true,
    })),
  });
  assert.ok(payload.length > 5_000 && payload.length < 24 * 1024);

  // Structured JSON object from codemode must NOT be clipped by monsterClipMode!
  const cmProjected = projectTurn0ShellOutput({
    rawText: payload,
    toolName: "codemode",
    entryId: "e1",
  });
  assert.equal(cmProjected, null);

  // Minified non-JSON monster line from bash is still clipped cleanly
  const minifiedJs = `var a=1;${"function f(x){return x+1;}".repeat(300)}`;
  const bashProjected = projectTurn0ShellOutput({
    rawText: minifiedJs,
    toolName: "bash",
    entryId: "e2",
  });
  assert.ok(bashProjected?.projectedText.includes("clipped"));
});

test("Wave AK-P0: verification-guard requires same-scope recovery and tracks mutation-relative vision with PATH renderer gating", () => {
  const guard = createStaleVerificationTracker();

  // 1. Scope-specific non-verification failure recovery:
  // Edit solver -> `python3 validate_solution.py` fails (exit 1) -> UNRELATED `python3 inspect_input.py` exits 0
  // -> Failure MUST NOT be cleared!
  guard.observeToolCall({
    toolCallId: "w1",
    toolName: "write",
    input: { path: "solver.py" },
  });
  guard.observeToolResult({
    toolCallId: "w1",
    toolName: "write",
    isError: false,
  });
  guard.observeToolCall({
    toolCallId: "b1",
    toolName: "bash",
    input: { command: "python3 validate_solution.py" },
  });
  guard.observeToolResult({
    toolCallId: "b1",
    toolName: "bash",
    isError: false,
    structuredContent: { exit_code: 1 },
    content: [{ type: "text", text: "AssertionError: mismatch" }],
  });
  guard.observeToolCall({
    toolCallId: "b2",
    toolName: "bash",
    input: { command: "python3 inspect_input.py" },
  });
  guard.observeToolResult({
    toolCallId: "b2",
    toolName: "bash",
    isError: false,
    structuredContent: { exit_code: 0 },
    content: [{ type: "text", text: "rows=10" }],
  });

  const stillFailed = guard.checkBeforeSettle({
    allowUnexecutedFallback: true,
  });
  assert.ok(stillFailed?.includes("python3 validate_solution.py"));
  assert.ok(stillFailed?.includes("exited with code 1"));

  // Re-running the SAME scope cleanly clears the failure!
  guard.reset();
  guard.observeToolCall({
    toolCallId: "w2",
    toolName: "write",
    input: { path: "solver.py" },
  });
  guard.observeToolResult({
    toolCallId: "w2",
    toolName: "write",
    isError: false,
  });
  guard.observeToolCall({
    toolCallId: "b3",
    toolName: "bash",
    input: { command: "python3 validate_solution.py" },
  });
  guard.observeToolResult({
    toolCallId: "b3",
    toolName: "bash",
    isError: false,
    structuredContent: { exit_code: 1 },
  });
  guard.observeToolCall({
    toolCallId: "b4",
    toolName: "bash",
    input: { command: "python3 validate_solution.py" },
  });
  guard.observeToolResult({
    toolCallId: "b4",
    toolName: "bash",
    isError: false,
    structuredContent: { exit_code: 0 },
  });
  assert.equal(
    guard.checkBeforeSettle({ allowUnexecutedFallback: true }),
    null,
  );

  // 2. Mutation-relative vision evidence + PATH renderer gating:
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-wave-ak-bin-"));
  const emptyBinDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "openpi-wave-ak-emptybin-"),
  );
  try {
    const fakeFreecad = path.join(binDir, "freecadcmd");
    fs.writeFileSync(fakeFreecad, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    guard.reset();
    // Inspect a reference input image BEFORE creating the CAD deliverable
    guard.observeImageInspection();
    guard.observeSessionDeliverable("impeller.FCStd", { created: true });

    // No renderer on emptyBinDir -> MUST stay silent (0 false positives!)
    assert.equal(
      guard.checkBeforeSettle({
        allowUnexecutedFallback: true,
        modelSupportsImages: true,
        envPath: emptyBinDir,
      }),
      null,
    );

    // Renderer present on binDir -> MUST report that deliverable was modified AFTER last image inspection!
    const staleVision = guard.checkBeforeSettle({
      allowUnexecutedFallback: true,
      modelSupportsImages: true,
      envPath: binDir,
    });
    assert.ok(staleVision?.includes("impeller.FCStd"));
    assert.ok(
      staleVision?.includes("modified after the last image inspection"),
    );

    // Inspecting a CAD file, then editing ONLY an HTML file on a FreeCAD-only host MUST NOT re-report the CAD file!
    guard.reset();
    guard.observeSessionDeliverable("impeller.FCStd", { created: true });
    guard.observeImageInspection();
    guard.observeSessionDeliverable("page.html", { created: true });
    assert.equal(
      guard.checkBeforeSettle({
        allowUnexecutedFallback: true,
        modelSupportsImages: true,
        envPath: binDir,
      }),
      null,
    );

    // Stock python3 alone must NOT count as a CAD renderer
    const pyOnlyDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "openpi-wave-ak-py-"),
    );
    try {
      fs.writeFileSync(path.join(pyOnlyDir, "python3"), "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      });
      guard.reset();
      guard.observeSessionDeliverable("impeller.FCStd", { created: true });
      assert.equal(
        guard.checkBeforeSettle({
          allowUnexecutedFallback: true,
          modelSupportsImages: true,
          envPath: pyOnlyDir,
        }),
        null,
      );
    } finally {
      fs.rmSync(pyOnlyDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(emptyBinDir, { recursive: true, force: true });
  }
});

test("Wave AK-P0: deliverable-probe catches NaN and Infinity literals in CSV/TSV deliverables", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-wave-ak-csv-"));
  try {
    fs.writeFileSync(
      path.join(dir, "bad.csv"),
      "sample,activity\nS1,12.5\nS2,NaN\n",
    );
    const longRows = ["id,val", "1,NaN"];
    for (let i = 2; i <= 250; i++) longRows.push(`${i},${i * 1.5}`);
    fs.writeFileSync(
      path.join(dir, "long_bad.csv"),
      `${longRows.join("\n")}\n`,
    );
    fs.writeFileSync(
      path.join(dir, "quoted_good.csv"),
      'id,note\n1,"before,NaN,after"\n2,"Infinity"\n',
    );
    fs.writeFileSync(
      path.join(dir, "good.csv"),
      "sample,activity\nS1,12.5\nS2,19.1\n",
    );
    const bad = probeDeliverableInvariants(
      dir,
      new Map([
        ["bad.csv", { created: true }],
        ["long_bad.csv", { created: true }],
      ]),
    );
    assert.equal(bad.length, 2);
    assert.ok(bad[0]?.includes("NaN"));
    assert.ok(bad[1]?.includes("NaN"));
    assert.deepEqual(
      probeDeliverableInvariants(
        dir,
        new Map([
          ["good.csv", { created: true }],
          ["quoted_good.csv", { created: true }],
        ]),
      ),
      [],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave AK-P0: Read-Split keeps bash visible in <tools> and uses Executable Negative Controls guidance", () => {
  const plan = buildSoftSplitCodemodePlan({
    selectedTools: [
      "read",
      "bash",
      "edit",
      "write",
      "grep",
      "find",
      "ls",
      "codemode",
    ],
    codemodeMode: "on",
  });
  assert.ok(plan);
  assert.deepEqual(plan.omittedSnippetTools, ["read", "grep", "find", "ls"]);
  assert.ok(!plan.codemodeToolsSection.includes("### `bash`"));
  assert.ok(plan.codemodeToolsSection.includes("direct `bash`"));
  assert.ok(
    INDEPENDENT_ACCEPTANCE_CHECK_GUIDELINE.includes(
      "executable negative control",
    ),
  );

  const modelOnlyBash = buildSoftSplitCodemodePlan({
    selectedTools: ["read", "bash", "grep", "edit", "codemode"],
    allTools: [
      { name: "read", exposure: "direct" },
      {
        name: "bash",
        exposure: "model-only",
        sourceInfo: { path: "/ext/guarded.ts" },
      },
      { name: "grep", exposure: "direct" },
      { name: "edit", exposure: "direct" },
      {
        name: "codemode",
        exposure: "model-only",
        sourceInfo: { path: "builtin:codemode" },
      },
    ],
    codemodeMode: "on",
  });
  assert.ok(modelOnlyBash);
  assert.ok(modelOnlyBash.codemodeToolsSection.includes("direct `bash`"));
  assert.ok(!modelOnlyBash.codemodeToolsSection.includes("tools.bash()"));
});

test("Wave AK-P1: Read-Split stays active on Pi default 4-tool loadout (read, bash, edit, write + codemode)", () => {
  const defaultLoadout = buildSoftSplitCodemodePlan({
    selectedTools: ["read", "bash", "edit", "write", "codemode"],
    codemodeMode: "on",
  });
  assert.ok(
    defaultLoadout,
    "Read-Split must activate even when `read` is the only eligible discovery tool",
  );
  assert.deepEqual(defaultLoadout.omittedSnippetTools, ["read"]);
  assert.ok(defaultLoadout.codemodeToolsSection.includes("### `read`"));
  assert.ok(
    defaultLoadout.codemodeToolsSection.includes(
      "comparing multiple candidates",
    ),
  );
});

test("Wave AK-P1: settlement aggregates physical deliverable issues alongside verification reminders in one turn", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-akp1-agg-"));
  try {
    fs.writeFileSync(path.join(dir, "app.py"), "x = 1\n");
    fs.writeFileSync(path.join(dir, "result.json"), '{"broken": ');
    const tracker = createStaleVerificationTracker();
    tracker.observeToolCall({
      toolCallId: "b0",
      toolName: "bash",
      input: { command: "python3 app.py" },
    });
    tracker.observeToolResult({
      toolCallId: "b0",
      toolName: "bash",
      isError: false,
      details: { exitCode: 0 },
    });
    // Mutate both executable code and a malformed JSON deliverable without re-running shell.
    tracker.observeToolCall({
      toolCallId: "w1",
      toolName: "write",
      input: { path: "app.py" },
    });
    tracker.observeToolResult({
      toolCallId: "w1",
      toolName: "write",
      isError: false,
    });
    tracker.observeToolCall({
      toolCallId: "w2",
      toolName: "write",
      input: { path: "result.json" },
    });
    tracker.observeToolResult({
      toolCallId: "w2",
      toolName: "write",
      isError: false,
    });

    const combined = tracker.checkBeforeSettle({
      cwd: dir,
      isProjectTrusted: true,
    });
    assert.ok(combined, "expected aggregated settlement reminder");
    assert.match(combined, /\[verification\] No command execution/);
    assert.match(
      combined,
      /\[workspace\] Deliverable invariant issue\(s\) detected:.*result\.json/,
    );
    // Consumed physical reminder in the same turn so no redundant second physical nag fires immediately.
    assert.equal(
      tracker.checkBeforeSettle({ cwd: dir, isProjectTrusted: true }),
      null,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
