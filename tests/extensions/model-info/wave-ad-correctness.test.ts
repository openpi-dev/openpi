import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type {
  ExtensionAPI,
  ProjectedSessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  MIN_HISTORICAL_FOLD_OCCUPANCY,
  planTurnEndContextFolding,
} from "../../../extensions/model-info/context-folding.ts";
import modelInfo from "../../../extensions/model-info/index.ts";
import {
  formatOffloadPathNote,
  persistOffloadedToolOutputDetailed,
  projectTurn0ShellOutput,
} from "../../../extensions/model-info/output-projection.ts";
import {
  classifyVerificationCommand,
  createStaleVerificationTracker,
} from "../../../extensions/model-info/verification-guard.ts";
import { inheritedChildToolAllowlist } from "../../../extensions/shared/child-session.ts";
import { READ_ONLY_AGENT_TOOLS } from "../../../extensions/subagents/src/agent-types.ts";

test("Wave AD-1: read-only shell inspection never clears unexecuted-edit verification guard, while ctest and verify scripts count as verification", () => {
  const guard = createStaleVerificationTracker();
  guard.observeToolCall({
    toolCallId: "b0",
    toolName: "bash",
    input: { command: "python3 solver.py" },
  });
  guard.observeToolResult({
    toolCallId: "b0",
    toolName: "bash",
    isError: false,
    content: [{ type: "text", text: "ok" }],
    details: { exitCode: 0 },
  });

  // Edit executable source file
  guard.observeToolCall({
    toolCallId: "e1",
    toolName: "edit",
    input: { path: "src/planner.py" },
  });
  guard.observeToolResult({
    toolCallId: "e1",
    toolName: "edit",
    isError: false,
    content: [{ type: "text", text: "ok" }],
  });

  // Running strictly read-only git diff / ls must NOT mark the edit as executed
  for (const [id, cmd] of [
    ["r1", "git diff --stat"],
    ["r2", "git status --short"],
    ["r3", "ls -la src"],
  ] as const) {
    guard.observeToolCall({
      toolCallId: id,
      toolName: "bash",
      input: { command: cmd },
    });
    guard.observeToolResult({
      toolCallId: id,
      toolName: "bash",
      isError: false,
      content: [{ type: "text", text: "ok" }],
      details: { exitCode: 0 },
    });
  }

  const reminder = guard.checkBeforeSettle();
  assert.ok(
    reminder,
    "expected unexecuted-edit reminder after read-only git diff/ls",
  );
  assert.match(
    reminder,
    /No command execution was observed after the latest edit/,
  );

  // Expanded verification commands recognized cleanly (non-executing & arbitrary test scripts excluded)
  assert.equal(
    classifyVerificationCommand("ctest --output-on-failure").isVerification,
    true,
  );
  assert.equal(classifyVerificationCommand("ctest -N").isVerification, false);
  assert.equal(
    classifyVerificationCommand("node tests/generate-fixtures.js")
      .isVerification,
    false,
  );
  assert.equal(
    classifyVerificationCommand("zig build test").isVerification,
    true,
  );
  assert.equal(classifyVerificationCommand("dotnet test").isVerification, true);
  assert.equal(
    classifyVerificationCommand("dotnet test --list-tests").isVerification,
    false,
  );
});

test("Wave AD-1: oversized offloads accurately report retained bytes and Turn-0 preserves domain anomaly lines", async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "openpi-ad1-offload-"),
  );
  try {
    const oversized = "A".repeat(2 * 1024 * 1024 + 500_000);
    const offload = persistOffloadedToolOutputDetailed({
      rootDir: tmpDir,
      sessionScope: "ad1",
      entryId: "big-1",
      rawText: oversized,
    });
    assert.ok(offload);
    assert.equal(offload.truncated, true);
    assert.ok(offload.retainedBytes < offload.sourceBytes);
    const note = formatOffloadPathNote(offload.path, offload);
    assert.match(note, /retained first 2\.0 MiB of 2\.5 MiB/);
    assert.doesNotMatch(note, /full output:/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // Domain anomalies (infeasible / violation / NaN / objective) survive Turn-0 flood folding
  const flood = [
    ...Array.from({ length: 180 }, (_, i) => `iter #${i} step=ok delta=0.001`),
    "row 181: constraint violation detected: infeasible schedule objective=12.4 gap=0.08",
    "row 182: residual=NaN diverged",
    ...Array.from(
      { length: 180 },
      (_, i) => `iter #${i + 183} step=ok delta=0.001`,
    ),
  ].join("\n");
  const projected = projectTurn0ShellOutput({
    rawText: flood,
    toolName: "bash",
    entryId: "e-domain",
    observation: { isError: false, exitCode: 0 },
  });
  assert.ok(projected);
  assert.ok(
    projected.projectedText.includes("infeasible schedule objective=12.4"),
  );
  assert.ok(projected.projectedText.includes("residual=NaN diverged"));
});

test("Wave AD-1: silent non-zero nested tools.bash inside codemode surfaces factual notice unless already reported", async () => {
  const handlers = new Map<
    string,
    Array<(ev: unknown, ctx: unknown) => unknown>
  >();
  const pi = {
    on(name: string, fn: (ev: unknown, ctx: unknown) => unknown) {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    registerCommand() {},
    registerShortcut() {},
    registerMessageRenderer() {},
    appendEntry() {},
    sendMessage() {},
    getActiveTools: () => ["read", "edit", "bash", "codemode"],
    getThinkingLevel: () => "medium",
    events: { on() {}, emit() {} },
  } as unknown as ExtensionAPI;

  modelInfo(pi);
  const ctx = {
    cwd: process.cwd(),
    hasUI: false,
    getContextUsage: () => undefined,
    sessionManager: {
      getSessionId: () => "s-ad1",
      getLeafId: () => "ent-cm-1",
      getEntry: () => undefined,
      getBranch: () => [],
      getEntries: () => [],
    },
  };

  const runHandlers = async (name: string, ev: unknown) => {
    let last: unknown;
    for (const fn of handlers.get(name) ?? []) {
      const res = await fn(ev, ctx);
      if (res !== undefined) last = res;
    }
    return last;
  };

  await runHandlers("turn_start", {});
  await runHandlers("tool_call", {
    toolCallId: "cm-1",
    toolName: "codemode",
    input: { code: "await tools.bash({command: 'g++ solver.cpp'})" },
  });
  await runHandlers("tool_call", {
    toolCallId: "cm-1/b1",
    parentToolCallId: "cm-1",
    toolName: "bash",
    input: { command: "g++ solver.cpp -o solver" },
  });
  await runHandlers("tool_result", {
    toolCallId: "cm-1/b1",
    parentToolCallId: "cm-1",
    toolName: "bash",
    isError: false,
    content: [{ type: "text", text: "solver.cpp:12: error: expected ';'" }],
    details: { exitCode: 2 },
  });
  await runHandlers("tool_result", {
    toolCallId: "cm-1",
    toolName: "codemode",
    isError: false,
    content: [
      {
        type: "text",
        text: "Script completed\nWall time 0.1 seconds\nOutput:\ndone",
      },
    ],
  });

  const cmMsg = {
    role: "toolResult" as const,
    toolCallId: "cm-1",
    toolName: "codemode",
    isError: false,
    content: [
      {
        type: "text" as const,
        text: "Script completed\nWall time 0.1 seconds\nOutput:\ndone",
      },
    ],
    timestamp: Date.now(),
  };
  const cmEntry = {
    sourceEntry: {
      id: "ent-cm-1",
      type: "message",
      message: cmMsg,
    },
    messages: [cmMsg],
  } as unknown as ProjectedSessionEntry;
  const turnEndResult = (await runHandlers("turn_end", {
    turnIndex: 0,
    outcome: "completed",
    toolResults: [cmMsg],
    toolResultEntryIds: ["ent-cm-1"],
    context: { contextEntries: [cmEntry] },
    entries: [],
  })) as { entries?: unknown[] } | undefined;

  assert.ok(turnEndResult?.entries && turnEndResult.entries.length >= 1);
  const editText = JSON.stringify(turnEndResult.entries);
  assert.match(
    editText,
    /\[nested shell fact\] tools\.bash exited 2: `g\+\+ solver\.cpp -o solver`/,
  );
  assert.match(editText, /solver\.cpp:12: error: expected ';'/);
});

test("Wave AD-1: historical freeze raised to 0.75 and READ_ONLY_AGENT_TOOLS derives git_diff when registered", () => {
  assert.equal(MIN_HISTORICAL_FOLD_OCCUPANCY, 0.75);
  assert.ok(READ_ONLY_AGENT_TOOLS.includes("git_diff"));

  const result = inheritedChildToolAllowlist(
    ["read", "bash"],
    READ_ONLY_AGENT_TOOLS,
    {
      cwd: process.cwd(),
      availableTools: [
        { name: "read" },
        { name: "grep" },
        { name: "find" },
        { name: "ls" },
        { name: "bash" },
        {
          name: "git_diff",
          sourceInfo: {
            path: path.join(process.cwd(), "extensions/git-read/index.ts"),
            source: "openpi",
            scope: "user",
            origin: "package",
            baseDir: process.cwd(),
          },
        },
        {
          name: "git_show",
          sourceInfo: {
            path: path.join(process.cwd(), "extensions/git-read/index.ts"),
            source: "openpi",
            scope: "user",
            origin: "package",
            baseDir: process.cwd(),
          },
        },
        {
          name: "git_log",
          sourceInfo: {
            path: path.join(process.cwd(), "extensions/git-read/index.ts"),
            source: "openpi",
            scope: "user",
            origin: "package",
            baseDir: process.cwd(),
          },
        },
      ],
    },
  );
  assert.ok(result.tools.includes("git_diff"));
  assert.ok(result.tools.includes("git_show"));
  assert.ok(result.tools.includes("git_log"));
  assert.equal(result.tools.includes("bash"), false);

  // Confirm historical freeze at 60% occupancy (now < 75%)
  const big = "line\n".repeat(4_000);
  const makeEntry = (id: string, message: unknown) =>
    ({
      sourceEntry: { id, type: "message", message },
      messages: [message],
    }) as unknown as ProjectedSessionEntry;
  const entries: ProjectedSessionEntry[] = [
    makeEntry("e1", {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "c1",
          name: "bash",
          arguments: { command: "echo hi" },
        },
      ],
      api: "openai-responses",
      provider: "openai",
      model: "m",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 1,
    }),
    makeEntry("e2", {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "bash",
      isError: false,
      content: [{ type: "text", text: big }],
      timestamp: 2,
    }),
    makeEntry("e3", {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "c2",
          name: "bash",
          arguments: { command: "echo hi" },
        },
      ],
      api: "openai-responses",
      provider: "openai",
      model: "m",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 3,
    }),
    makeEntry("e4", {
      role: "toolResult",
      toolCallId: "c2",
      toolName: "bash",
      isError: false,
      content: [{ type: "text", text: "ok" }],
      timestamp: 4,
    }),
  ];
  const plan = planTurnEndContextFolding({
    contextEntries: entries,
    currentTurnToolResultIds: new Set(["e4"]),
    alreadyEditedTargetIds: new Set(),
    canReadWorkspaceFiles: true,
    contextTokens: 120_000,
    contextWindow: 200_000, // 60% < 75%
  });
  assert.equal(plan.edits.length, 0);
});
