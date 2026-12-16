import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { zipSync } from "fflate";
import { planTurnEndContextFolding } from "../../../extensions/model-info/context-folding.ts";
import { probeDeliverableInvariants } from "../../../extensions/model-info/deliverable-probe.ts";
import {
  buildSoftSplitCodemodePlan,
  INDEPENDENT_ACCEPTANCE_CHECK_GUIDELINE,
} from "../../../extensions/model-info/soft-split-codemode.ts";
import { createThrashSensorTracker } from "../../../extensions/model-info/thrash-sensor.ts";
import { createStaleVerificationTracker } from "../../../extensions/model-info/verification-guard.ts";

function makeTempDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("Wave AJ-P0: context-folding clamps compaction ceiling below provider cost tier cliff (e.g. 272K on 400K Codex)", () => {
  const largeText = "x".repeat(24_000);
  const makeEntry = (id: string, message: Record<string, unknown>) => ({
    sourceEntry: { id, type: "message", message },
    messages: [message],
  });
  const contextEntries = [
    makeEntry("a1", {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "tc1",
          name: "read",
          arguments: { path: "big.log" },
        },
      ],
    }),
    makeEntry("r1", {
      role: "toolResult",
      toolCallId: "tc1",
      toolName: "read",
      isError: false,
      content: [{ type: "text", text: largeText }],
    }),
    makeEntry("a2", {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "tc2",
          name: "read",
          arguments: { path: "big.log" },
        },
      ],
    }),
    makeEntry("r2", {
      role: "toolResult",
      toolCallId: "tc2",
      toolName: "read",
      isError: false,
      content: [{ type: "text", text: largeText }],
    }),
    makeEntry("a3", {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "tc3",
          name: "read",
          arguments: { path: "small.txt" },
        },
      ],
    }),
    makeEntry("r3", {
      role: "toolResult",
      toolCallId: "tc3",
      toolName: "read",
      isError: false,
      content: [{ type: "text", text: "ok" }],
    }),
  ];

  // At 240K tokens on a 400K window with openai-codex-responses (90% WS delta / #12367 freeze):
  // - Without tier cliff: ceiling = 384K -> occupancy = 62.5% < 90% -> frozen (0 historical edits).
  // - With 272K tier cliff: ceiling = 272K - 8192 = 263,808 -> occupancy = 91.0% >= 90% -> folds historical duplicate r1!
  const withoutTier = planTurnEndContextFolding({
    contextEntries: contextEntries as never,
    currentTurnToolResultIds: new Set(["r3"]),
    alreadyEditedTargetIds: new Set(),
    canReadWorkspaceFiles: true,
    contextTokens: 240_000,
    contextWindow: 400_000,
    reserveTokens: 16_000,
    providerApi: "openai-codex-responses",
  });
  assert.equal(withoutTier.edits.length, 0);

  const withTier = planTurnEndContextFolding({
    contextEntries: contextEntries as never,
    currentTurnToolResultIds: new Set(["r3"]),
    alreadyEditedTargetIds: new Set(),
    canReadWorkspaceFiles: true,
    contextTokens: 240_000,
    contextWindow: 400_000,
    reserveTokens: 16_000,
    costTierThreshold: 272_000,
    providerApi: "openai-codex-responses",
  });
  assert.ok(
    withTier.edits.length > 0,
    "expected historical duplicate fold when approaching 272K tier cliff",
  );
});

test("Wave AJ-P0: verification-guard catches non-whitelist post-edit non-zero exits and Vision-in-the-Loop blind spots", () => {
  const guard = createStaleVerificationTracker();

  // Edit executable script, run a clean prep command (`python3 prepare.py` exit 0),
  // THEN run a non-whitelist command (`python3 impeller.py`) that crashes exit 1.
  // The earlier clean run at the same mutationSeq must NOT suppress the later failure!
  guard.observeToolCall({
    toolCallId: "e1",
    toolName: "write",
    input: { path: "impeller.py" },
  });
  guard.observeToolResult({
    toolCallId: "e1",
    toolName: "write",
    isError: false,
  });
  guard.observeToolCall({
    toolCallId: "b0",
    toolName: "bash",
    input: { command: "python3 prepare.py" },
  });
  guard.observeToolResult({
    toolCallId: "b0",
    toolName: "bash",
    isError: false,
    structuredContent: { exit_code: 0 },
    content: [{ type: "text", text: "prepared" }],
  });
  guard.observeToolCall({
    toolCallId: "b1",
    toolName: "bash",
    input: { command: "python3 impeller.py" },
  });
  guard.observeToolResult({
    toolCallId: "b1",
    toolName: "bash",
    isError: false,
    structuredContent: { exit_code: 1 },
    content: [{ type: "text", text: "Traceback: ValueError" }],
  });

  const failNotice = guard.checkBeforeSettle({
    allowUnexecutedFallback: true,
    modelSupportsImages: true,
    sawImageInspection: false,
  });
  assert.ok(failNotice?.includes("exited with code 1"));
  assert.ok(failNotice?.includes("python3 impeller.py"));

  // Clean run clears failure and produces .FCStd deliverable -> Vision-in-the-Loop settle fact fires once!
  guard.observeToolCall({
    toolCallId: "b2",
    toolName: "bash",
    input: { command: "python3 impeller.py" },
  });
  guard.observeToolResult({
    toolCallId: "b2",
    toolName: "bash",
    isError: false,
    structuredContent: { exit_code: 0 },
    content: [{ type: "text", text: "OK" }],
  });
  guard.observeSessionDeliverable("answer_base.FCStd", { created: true });

  // Non-vision model or child session stays silent
  assert.equal(
    guard.checkBeforeSettle({
      allowUnexecutedFallback: true,
      modelSupportsImages: false,
      sawImageInspection: false,
    }),
    null,
  );
  assert.equal(
    guard.checkBeforeSettle({
      allowUnexecutedFallback: false,
      modelSupportsImages: true,
      sawImageInspection: false,
    }),
    null,
  );
  // Vision-capable model that already inspected an image stays silent
  assert.equal(
    guard.checkBeforeSettle({
      allowUnexecutedFallback: true,
      modelSupportsImages: true,
      sawImageInspection: true,
    }),
    null,
  );
  // Vision-capable parent with 0 image inspections gets one factual reminder (with deterministic CAD renderer fixture)
  const rendererDir = makeTempDir("openpi-wave-aj-bin-");
  try {
    fs.writeFileSync(
      path.join(rendererDir, "freecadcmd"),
      "#!/bin/sh\nexit 0\n",
      { mode: 0o755 },
    );
    const visionNotice = guard.checkBeforeSettle({
      allowUnexecutedFallback: true,
      modelSupportsImages: true,
      sawImageInspection: false,
      envPath: rendererDir,
    });
    assert.ok(visionNotice?.includes("answer_base.FCStd"));
    assert.ok(visionNotice?.includes("0 rendered images"));
    // Never loops a second time
    assert.equal(
      guard.checkBeforeSettle({
        allowUnexecutedFallback: true,
        modelSupportsImages: true,
        sawImageInspection: false,
        envPath: rendererDir,
      }),
      null,
    );
  } finally {
    fs.rmSync(rendererDir, { recursive: true, force: true });
  }
});

test("Wave AJ-P0: thrash-sensor detects command-agnostic post-edit non-zero failure loops (Lean/Coq/CAD) without false positives on rg", () => {
  const sensor = createThrashSensorTracker();

  // Edit a .lean file, then fail `lake env lean` 3 times across turns
  for (let i = 1; i <= 3; i++) {
    sensor.observeToolCall({
      toolCallId: `e${i}`,
      toolName: "edit",
      input: { path: "Takens.lean" },
    });
    sensor.observeToolResult({
      toolCallId: `e${i}`,
      toolName: "edit",
      isError: false,
    });
    sensor.observeToolCall({
      toolCallId: `b${i}`,
      toolName: "bash",
      input: { command: "lake env lean Takens.lean" },
    });
    sensor.observeToolResult({
      toolCallId: `b${i}`,
      toolName: "bash",
      isError: false,
      structuredContent: { exit_code: 1 },
      content: [{ type: "text", text: "error: tactic failed" }],
    });
  }
  const nudge = sensor.evaluateAtTurnEnd({ turnIndex: 4 });
  assert.ok(nudge?.includes("3 consecutive post-edit non-zero exits"));
  assert.ok(nudge?.includes("lake env lean Takens.lean"));

  // Benign boolean probe (`rg` exit 1) must NEVER trigger thrash
  sensor.reset();
  sensor.observeToolCall({
    toolCallId: "e0",
    toolName: "edit",
    input: { path: "app.py" },
  });
  sensor.observeToolResult({
    toolCallId: "e0",
    toolName: "edit",
    isError: false,
  });
  for (let i = 1; i <= 4; i++) {
    sensor.observeToolCall({
      toolCallId: `rg${i}`,
      toolName: "bash",
      input: { command: "rg nonexistent app.py" },
    });
    sensor.observeToolResult({
      toolCallId: `rg${i}`,
      toolName: "bash",
      isError: false,
      structuredContent: { exit_code: 1 },
      content: [{ type: "text", text: "" }],
    });
  }
  assert.equal(sensor.evaluateAtTurnEnd({ turnIndex: 5 }), null);
});

test("Wave AJ-P0: deliverable-probe validates .FCStd, .stl, and .step structural invariants without subprocesses", () => {
  const dir = makeTempDir("openpi-wave-aj-cad-");
  try {
    // Valid .FCStd (ZIP with Document.xml) vs missing Document.xml vs non-ZIP
    const validZip = zipSync({
      "Document.xml": new TextEncoder().encode("<Document/>"),
    });
    const missingDocZip = zipSync({
      "GuiDocument.xml": new TextEncoder().encode("<GuiDocument/>"),
    });
    const emptyZip = zipSync({});
    fs.writeFileSync(path.join(dir, "good.FCStd"), validZip);
    fs.writeFileSync(path.join(dir, "nodoc.FCStd"), missingDocZip);
    fs.writeFileSync(path.join(dir, "empty.FCStd"), emptyZip);
    fs.writeFileSync(
      path.join(dir, "bad.FCStd"),
      "not a zip file at all 1234567890",
    );

    // Valid binary STL (1 triangle = 84 + 50 = 134 bytes) vs truncated binary STL
    const goodStl = Buffer.alloc(134);
    goodStl.writeUInt32LE(1, 80);
    const badStl = Buffer.alloc(120);
    badStl.writeUInt32LE(2, 80);
    fs.writeFileSync(path.join(dir, "good.stl"), goodStl);
    fs.writeFileSync(path.join(dir, "bad.stl"), badStl);

    // Valid STEP vs missing closing marker
    fs.writeFileSync(
      path.join(dir, "good.step"),
      "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n",
    );
    fs.writeFileSync(path.join(dir, "bad.step"), "ISO-10303-21;\nHEADER;\n");
    fs.writeFileSync(path.join(dir, "endonly.step"), "END-ISO-10303-21;\n");

    const cleanFindings = probeDeliverableInvariants(
      dir,
      new Map([
        ["good.FCStd", { created: true }],
        ["good.stl", { created: true }],
        ["good.step", { created: true }],
      ]),
    );
    assert.deepEqual(cleanFindings, []);

    const badFindings = probeDeliverableInvariants(
      dir,
      new Map([
        ["nodoc.FCStd", { created: true }],
        ["bad.stl", { created: true }],
        ["bad.step", { created: true }],
      ]),
    );
    assert.equal(badFindings.length, 3);
    assert.ok(badFindings[0]?.includes("Document.xml"));
    assert.ok(badFindings[1]?.includes("disagrees with header triangle count"));
    assert.ok(badFindings[2]?.includes("END-ISO-10303-21;"));

    const nonZipFindings = probeDeliverableInvariants(
      dir,
      new Map([
        ["bad.FCStd", { created: true }],
        ["empty.FCStd", { created: true }],
        ["endonly.step", { created: true }],
      ]),
    );
    assert.equal(nonZipFindings.length, 3);
    assert.ok(nonZipFindings[0]?.includes("ZIP header"));
    assert.ok(nonZipFindings[1]?.includes("Document.xml"));
    assert.ok(nonZipFindings[2]?.includes("ISO-10303-21;"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave AJ-P0: soft-split codemode documents store/load persistent experiments and physical/unit/sign sanity", () => {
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
  assert.ok(plan.codemodeToolsSection.includes("store(k, v)"));
  assert.ok(plan.codemodeToolsSection.includes("load(k)"));
  assert.ok(
    INDEPENDENT_ACCEPTANCE_CHECK_GUIDELINE.includes(
      "executable negative control",
    ),
  );
});
