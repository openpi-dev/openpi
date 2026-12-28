import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { zipSync } from "fflate";
import { planTurnEndContextFolding } from "../../../extensions/model-info/context-folding.ts";
import { probeDeliverableInvariants } from "../../../extensions/model-info/deliverable-probe.ts";
import { buildSoftSplitCodemodePlan } from "../../../extensions/model-info/soft-split-codemode.ts";
import { createThrashSensorTracker } from "../../../extensions/model-info/thrash-sensor.ts";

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
    foldHistory: true,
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
    foldHistory: true,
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
  assert.equal(sensor.getSnapshot().consecutiveFailedCommands, 3);
  assert.equal(
    sensor.getSnapshot().lastFailedCmdDisplay,
    "lake env lean Takens.lean",
  );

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
  assert.equal(sensor.getSnapshot().consecutiveFailedCommands, 0);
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

test("Wave AJ-P0: soft-split codemode documents store/load persistent experiments", () => {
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
});
