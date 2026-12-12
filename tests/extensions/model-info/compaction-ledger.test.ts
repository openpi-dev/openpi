import assert from "node:assert/strict";
import test from "node:test";
import {
  type ExtensionAPI,
  type ExtensionContext,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { FOLDED_OUTPUT_MARKER } from "../../../extensions/model-info/context-folding.ts";
import { COMPACTION_LEDGER_ENTRY_TYPE } from "../../../extensions/model-info/compaction-ledger.ts";
import modelInfo from "../../../extensions/model-info/index.ts";

const ZERO_USAGE = {
  input: 100,
  output: 20,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 120,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

test("compaction execution ledger separates observed facts from claimed milestones and has zero drift across 3 consecutive compactions", async () => {
  const manager = SessionManager.inMemory("/repo");
  const handlers = new Map<string, (...args: unknown[]) => unknown>();

  const pi = {
    events: { on: () => () => {}, emit() {} },
    on(event: string, handler: (...args: unknown[]) => unknown) {
      handlers.set(event, handler);
    },
    appendEntry(customType: string, data: unknown) {
      return manager.appendCustomEntry(customType, data);
    },
    getThinkingLevel: () => "high",
    getActiveTools: () => [
      "read",
      "bash",
      "edit",
      "write",
      "agent",
      "context_fold",
    ],
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: "/repo",
    model: undefined,
    getContextUsage: () => undefined,
    sessionManager: manager,
  } as unknown as ExtensionContext;

  modelInfo(pi);
  handlers.get("session_start")?.({}, ctx);

  // Phase 1: edit src/a.ts, pass tests, then edit src/b.ts (making verification STALE!),
  // fold a read output, record a claimed milestone, and settle a snapshot subagent!
  manager.appendMessage({
    role: "user",
    content: "Migrate protocol",
    timestamp: 1,
  });
  manager.appendMessage({
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "tc-read-spec",
        name: "read",
        arguments: { path: "/repo/docs/spec.md" },
      },
      {
        type: "toolCall",
        id: "tc-edit-a",
        name: "edit",
        arguments: { path: "/repo/src/a.ts", oldText: "x", newText: "y" },
      },
      {
        type: "toolCall",
        id: "tc-test",
        name: "bash",
        arguments: { command: "bun test" },
      },
      {
        type: "toolCall",
        id: "tc-edit-b",
        name: "write",
        arguments: { path: "/repo/src/b.ts", content: "export const b = 2;" },
      },
      {
        type: "toolCall",
        id: "tc-fold",
        name: "context_fold",
        arguments: { summary: "Spec requires epoch monotonic check in b.ts" },
      },
    ],
    api: "openai-responses",
    provider: "openai",
    model: "fixture",
    usage: ZERO_USAGE,
    stopReason: "toolUse",
    timestamp: 2,
  });

  const specEntryId = manager.appendMessage({
    role: "toolResult",
    toolCallId: "tc-read-spec",
    toolName: "read",
    content: [{ type: "text", text: "spec line\n".repeat(100) }],
    isError: false,
    timestamp: 3,
  });
  manager.appendContextEdit(specEntryId, {
    content: [
      {
        type: "text",
        text: `${FOLDED_OUTPUT_MARKER}read output (1.0 KiB) at milestone ...]`,
      },
    ],
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "tc-edit-a",
    toolName: "edit",
    content: [{ type: "text", text: "Edited src/a.ts" }],
    isError: false,
    timestamp: 4,
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "tc-test",
    toolName: "bash",
    content: [{ type: "text", text: "12 passing" }],
    isError: false,
    timestamp: 5,
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "tc-edit-b",
    toolName: "write",
    content: [{ type: "text", text: "Wrote src/b.ts" }],
    isError: false,
    timestamp: 6,
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "tc-fold",
    toolName: "context_fold",
    content: [{ type: "text", text: "Milestone recorded" }],
    isError: false,
    timestamp: 7,
  });
  manager.appendCustomEntry("subagent-finished", {
    id: "sa-1",
    origin: "model",
    status: "done",
    evidence: {
      generation: 1,
      handoff: {
        mode: "snapshot",
        changedFiles: 2,
        commitSha: "deadbeef12345678",
      },
    },
  });

  // Compaction #1
  const kept1 = manager.appendMessage({
    role: "user",
    content: "Continue phase 2",
    timestamp: 8,
  });
  const c1Id = manager.appendCompaction("Summary #1", kept1, 20_000);
  const c1Entry = manager.getEntry(c1Id)!;
  handlers.get("session_compact")?.({ compactionEntry: c1Entry }, ctx);

  // Verify persisted ledger entry exists AND raw CompactionEntry.summary on disk is untouched!
  const rawC1 = manager.getEntry(c1Id) as { type: string; summary?: string };
  assert.equal(rawC1.summary, "Summary #1");
  const ledgerEntries = manager
    .getBranch()
    .filter(
      (e) =>
        e.type === "custom" && e.customType === COMPACTION_LEDGER_ENTRY_TYPE,
    );
  assert.equal(ledgerEntries.length, 1);

  // Verify context_with_system preserves leading system message at index 0, grafts <execution-ledger>,
  // and produces 100% byte-identical output across consecutive turns (preserving KV-cache)!
  const makeRequestMessages = (summaryText: string) => [
    { role: "system", content: "SYSTEM_PROMPT" },
    {
      role: "compactionSummary",
      summary: summaryText,
      tokensBefore: 20_000,
      timestamp: 9,
    },
    { role: "user", content: "Continue", timestamp: 10 },
  ];

  const turnA = handlers.get("context_with_system")?.(
    { messages: makeRequestMessages("Summary #1") },
    ctx,
  ) as { messages: Array<{ role: string; summary?: string }> };
  const turnB = handlers.get("context_with_system")?.(
    { messages: makeRequestMessages("Summary #1") },
    ctx,
  ) as { messages: Array<{ role: string; summary?: string }> };

  assert.equal(turnA.messages[0]!.role, "system");
  assert.equal(turnA.messages[1]!.summary, turnB.messages[1]!.summary);
  const grafted1 = turnA.messages[1]!.summary!;
  assert.match(grafted1, /<execution-ledger>/);
  assert.match(grafted1, /\[observed\]/);
  assert.match(grafted1, /- mutated_files: src\/a\.ts, src\/b\.ts/);
  assert.match(grafted1, /- last_verification: `bun test` -> PASS \[STALE/);
  assert.match(
    grafted1,
    /- subagents: sa-1:g1\[done\] \(snapshot 2f @deadbeef\)/,
  );
  assert.match(grafted1, new RegExp(`${specEntryId}\\(read:docs/spec\\.md\\)`));
  assert.match(
    grafted1,
    /\[claimed milestones\]\n- Spec requires epoch monotonic check in b\.ts/,
  );

  // Compactions #2 and #3: fresh verification passes -> STALE flips to fresh, zero nested <execution-ledger> duplication!
  manager.appendMessage({
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "tc-test-2",
        name: "bash",
        arguments: { command: "bun run test" },
      },
    ],
    api: "openai-responses",
    provider: "openai",
    model: "fixture",
    usage: ZERO_USAGE,
    stopReason: "toolUse",
    timestamp: 11,
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "tc-test-2",
    toolName: "bash",
    content: [{ type: "text", text: "all green" }],
    isError: false,
    timestamp: 12,
  });

  const kept2 = manager.appendMessage({
    role: "user",
    content: "Phase 3",
    timestamp: 13,
  });
  const c2Id = manager.appendCompaction("Summary #2", kept2, 30_000);
  handlers.get("session_compact")?.(
    { compactionEntry: manager.getEntry(c2Id) },
    ctx,
  );

  const kept3 = manager.appendMessage({
    role: "user",
    content: "Phase 4",
    timestamp: 14,
  });
  const c3Id = manager.appendCompaction("Summary #3", kept3, 40_000);
  handlers.get("session_compact")?.(
    { compactionEntry: manager.getEntry(c3Id) },
    ctx,
  );

  const afterC3 = handlers.get("context_with_system")?.(
    {
      messages: [
        { role: "system", content: "SYSTEM_PROMPT" },
        {
          role: "compactionSummary",
          summary: "Summary #3",
          tokensBefore: 40_000,
          timestamp: 15,
        },
        {
          role: "branchSummary",
          summary: "Tried alternate approach",
          fromId: "b1",
          timestamp: 16,
        },
      ],
    },
    ctx,
  ) as { messages: Array<{ role: string; summary?: string }> };

  const grafted3 = afterC3.messages[1]!.summary!;
  assert.equal(
    grafted3.split("<execution-ledger>").length - 1,
    1,
    "must contain exactly one <execution-ledger> block after 3 compactions",
  );
  assert.match(grafted3, /- mutated_files: src\/a\.ts, src\/b\.ts/);
  assert.match(
    grafted3,
    /- last_verification: `bun run test` -> PASS \[fresh\]/,
  );
  assert.match(afterC3.messages[2]!.summary!, /\[branch-state-notice\]/);
});
