import assert from "node:assert/strict";
import test from "node:test";
import {
  type ExtensionAPI,
  type ExtensionToolContext,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import contextFold, {
  planMilestoneContextFold,
} from "../../../extensions/context-fold/index.ts";
import { FOLDED_OUTPUT_MARKER } from "../../../extensions/model-info/context-folding.ts";

function buildSessionWithInvestigationHistory() {
  const manager = SessionManager.inMemory("/repo");
  manager.appendMessage({
    role: "user",
    content: "Find and fix the token bug",
    timestamp: 1,
  });

  // Turn 1: heavy investigation reads (should be foldable)
  manager.appendMessage({
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "call-t1-read",
        name: "read",
        arguments: { path: "src/legacy.ts" },
      },
    ],
    api: "openai-responses",
    provider: "openai",
    model: "fixture",
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: 2,
  });
  const turn1ResultId = manager.appendMessage({
    role: "toolResult",
    toolCallId: "call-t1-read",
    toolName: "read",
    content: [
      {
        type: "text",
        text: `${"export const legacyLine = 1;\n".repeat(120)}TAIL_MARKER_T1`,
      },
    ],
    isError: false,
    timestamp: 3,
  });

  // Turn 2 (keep_recent_turns = 1 keeps this by default unless explicitly targeted)
  manager.appendMessage({
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "call-t2-bash",
        name: "bash",
        arguments: { command: "rg token src/" },
      },
    ],
    api: "openai-responses",
    provider: "openai",
    model: "fixture",
    usage: {
      input: 200,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 220,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: 4,
  });
  const turn2ResultId = manager.appendMessage({
    role: "toolResult",
    toolCallId: "call-t2-bash",
    toolName: "bash",
    content: [
      {
        type: "text",
        text: `${"src/auth.ts:12: const token = '';\n".repeat(90)}TAIL_MARKER_T2`,
      },
    ],
    isError: false,
    timestamp: 5,
  });

  // Turn 3 (current in-flight turn calling context_fold + parallel read — current turn must NEVER fold)
  manager.appendMessage({
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "call-t3-read",
        name: "read",
        arguments: { path: "src/current.ts" },
      },
      {
        type: "toolCall",
        id: "call-t3-fold",
        name: "context_fold",
        arguments: { summary: "Found bug in src/auth.ts:12" },
      },
    ],
    api: "openai-responses",
    provider: "openai",
    model: "fixture",
    usage: {
      input: 300,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 320,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: 6,
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "call-t3-read",
    toolName: "read",
    content: [
      { type: "text", text: "export const current = true;\n".repeat(120) },
    ],
    isError: false,
    timestamp: 7,
  });

  return { manager, turn1ResultId, turn2ResultId };
}

test("planMilestoneContextFold folds obsolete toolResult content while preserving user/assistant messages and current turn", () => {
  const { manager, turn1ResultId, turn2ResultId } =
    buildSessionWithInvestigationHistory();
  const projection = manager.buildSessionProjection();

  // Default sweep (keepRecentTurns = 1): folds Turn 1, preserves Turn 2 and current Turn 3.
  const defaultPlan = planMilestoneContextFold({
    contextEntries: projection.entries,
  });
  assert.deepEqual(
    defaultPlan.edits.map((edit) => edit.targetId),
    [turn1ResultId],
  );
  assert.ok(defaultPlan.savedChars > 2_500);

  // Explicit call_ids can fold Turn 2 while still refusing to fold current in-flight Turn 3.
  const explicitPlan = planMilestoneContextFold({
    contextEntries: projection.entries,
    callIds: ["call-t2-bash", "call-t3-read"],
  });
  assert.deepEqual(
    explicitPlan.edits.map((edit) => edit.targetId),
    [turn2ResultId],
  );
});

test("context_fold tool queues boundary context_edit drafts for turn_end commit and preserves toolCall/toolResult pairing", async () => {
  const { manager, turn1ResultId } = buildSessionWithInvestigationHistory();
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  let registeredTool:
    | {
        name: string;
        execute: (...args: unknown[]) => Promise<{
          content: Array<{ type: string; text: string }>;
          details: { foldedCount: number; savedChars: number };
        }>;
      }
    | undefined;
  let activeTools = ["read", "bash"];

  const pi = {
    on(event: string, handler: (...args: unknown[]) => unknown) {
      handlers.set(event, handler);
    },
    registerTool(tool: typeof registeredTool) {
      registeredTool = tool;
      if (tool && !activeTools.includes(tool.name)) activeTools.push(tool.name);
    },
    getActiveTools: () => [...activeTools],
    setActiveTools(next: string[]) {
      activeTools = [...next];
    },
  } as unknown as ExtensionAPI;

  contextFold(pi);
  handlers.get("session_start")?.({});
  assert.ok(registeredTool);
  assert.equal(registeredTool.name, "context_fold");
  assert.ok(activeTools.includes("context_fold"));

  const receipt = await registeredTool.execute(
    "call-t3-fold",
    {
      summary:
        "Root cause confirmed in src/auth.ts:12; legacy.ts is unrelated.",
    },
    undefined,
    undefined,
    { sessionManager: manager } as unknown as ExtensionToolContext,
  );
  assert.equal(receipt.details.foldedCount, 1);
  assert.match(
    receipt.content[0]!.text,
    /1 earlier tool output\(s\) queued for folding/,
  );

  const boundary = handlers.get("turn_end")?.({
    outcome: "completed",
    entries: [],
  }) as
    | {
        entries: Array<{
          type: string;
          targetId: string;
          replacement: { content: Array<{ type: "text"; text: string }> };
        }>;
      }
    | undefined;

  assert.equal(boundary?.entries.length, 1);
  assert.equal(boundary?.entries[0]?.targetId, turn1ResultId);

  // Apply the boundary context_edit to real SessionManager and verify projected pairing & raw preservation!
  const draft = boundary!.entries[0]!;
  manager.appendContextEdit(draft.targetId, draft.replacement);

  const rawTurn1 = manager.getEntry(turn1ResultId);
  assert.equal(rawTurn1?.type, "message");
  assert.doesNotMatch(JSON.stringify(rawTurn1), /at milestone/);

  const afterProjection = manager.buildSessionProjection();
  const projectedTurn1 = afterProjection.entries.find(
    (entry) => entry.sourceEntry.id === turn1ResultId,
  );
  assert.ok(projectedTurn1);
  const projectedMsg = projectedTurn1.messages[0]!;
  assert.equal(projectedMsg.role, "toolResult");
  assert.equal(projectedMsg.toolCallId, "call-t1-read");
  assert.match(
    JSON.stringify(projectedMsg.content),
    new RegExp(FOLDED_OUTPUT_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  );
  assert.match(JSON.stringify(projectedMsg.content), /TAIL_MARKER_T1/);
});

test("explicit empty call_ids is a strict no-op, ambiguous reused call_ids are skipped while entry_ids target unambiguously, and duplicate same-turn fold reports zero new savings", async () => {
  const { manager, turn1ResultId, turn2ResultId } =
    buildSessionWithInvestigationHistory();
  const projection = manager.buildSessionProjection();

  // Explicit empty call_ids: [] must NOT fall through into default keep_recent_turns sweep.
  assert.equal(
    planMilestoneContextFold({
      contextEntries: projection.entries,
      callIds: [],
    }).edits.length,
    0,
  );

  // Append a duplicate reused toolCallId ("call-t1-read") on an earlier historical turn so call_ids is ambiguous,
  // while entry_ids selects turn1ResultId unambiguously.
  const dupManager = SessionManager.inMemory("/repo");
  dupManager.appendMessage({
    role: "user",
    content: "Start",
    timestamp: 1,
  });
  const firstDupId = dupManager.appendMessage({
    role: "toolResult",
    toolCallId: "dup-call",
    toolName: "read",
    content: [{ type: "text", text: "const first = 1;\n".repeat(120) }],
    isError: false,
    timestamp: 2,
  });
  const secondDupId = dupManager.appendMessage({
    role: "toolResult",
    toolCallId: "dup-call",
    toolName: "read",
    content: [{ type: "text", text: "const second = 2;\n".repeat(120) }],
    isError: false,
    timestamp: 3,
  });
  // Current turn
  dupManager.appendMessage({
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "fold-now",
        name: "context_fold",
        arguments: { summary: "done" },
      },
    ],
    api: "openai-responses",
    provider: "openai",
    model: "fixture",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: 4,
  });

  const dupProjection = dupManager.buildSessionProjection();
  assert.equal(
    planMilestoneContextFold({
      contextEntries: dupProjection.entries,
      callIds: ["dup-call"],
    }).edits.length,
    0,
    "ambiguous reused toolCallId must be skipped safely",
  );
  const byEntryId = planMilestoneContextFold({
    contextEntries: dupProjection.entries,
    entryIds: [secondDupId],
  });
  assert.deepEqual(
    byEntryId.edits.map((e) => e.targetId),
    [secondDupId],
  );
  assert.notEqual(firstDupId, secondDupId);

  // Duplicate context_fold call in the same turn reports 0 fresh items on the second call.
  let tool:
    | {
        execute: (...args: unknown[]) => Promise<{
          details: { foldedCount: number; savedChars: number };
        }>;
      }
    | undefined;
  contextFold({
    on() {},
    registerTool(t: typeof tool) {
      tool = t;
    },
    getActiveTools: () => ["context_fold"],
    setActiveTools() {},
  } as unknown as ExtensionAPI);

  const firstCall = await tool!.execute(
    "c-fold-1",
    { summary: "milestone", entry_ids: [turn1ResultId, turn2ResultId] },
    undefined,
    undefined,
    { sessionManager: manager } as unknown as ExtensionToolContext,
  );
  assert.equal(firstCall.details.foldedCount, 2);
  assert.ok(firstCall.details.savedChars > 4_000);

  const duplicateCall = await tool!.execute(
    "c-fold-2",
    {
      summary: "milestone duplicate",
      entry_ids: [turn1ResultId, turn2ResultId],
    },
    undefined,
    undefined,
    { sessionManager: manager } as unknown as ExtensionToolContext,
  );
  assert.equal(duplicateCall.details.foldedCount, 0);
  assert.equal(duplicateCall.details.savedChars, 0);
});
