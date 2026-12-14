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
    getActiveTools: () => ["read", "bash", "edit", "write", "agent"],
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
        text: `${FOLDED_OUTPUT_MARKER}read output (1.0 KiB) at milestone; full output: /tmp/openpi-offload-spec.log (inspect via read/grep); raw output preserved in session entry ${specEntryId} ...]`,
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
  assert.match(
    grafted1,
    new RegExp(
      `folded_outputs:.*${specEntryId}\\(read:docs/spec\\.md -> /tmp/openpi-offload-spec\\.log\\)`,
    ),
  );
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

test("buildCompactionLedger tracks agent apply mutations, strips inline env secrets, flags same-turn overlap UNCERTAIN, and clamps multibyte UTF-8 <= 1800 bytes", async () => {
  const { buildCompactionLedger, MAX_EXECUTION_LEDGER_BYTES } = await import(
    "../../../extensions/model-info/compaction-ledger.ts"
  );
  const manager = SessionManager.inMemory();
  manager.appendMessage({ role: "user", content: "Fuse & test", timestamp: 1 });
  // Turn 1: agent apply + inline-secret verification in SAME parallel assistant turn -> UNCERTAIN!
  manager.appendMessage({
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "tc-apply",
        name: "agent",
        arguments: { op: "apply", id: "sa-1", paths: ["src/fused.ts"] },
      },
      {
        type: "toolCall",
        id: "tc-env-test",
        name: "bash",
        arguments: {
          command: "OPENAI_API_KEY=sk-secret-123456 bun test",
        },
      },
      {
        type: "toolCall",
        id: "tc-cjk-fold",
        name: "context_fold",
        arguments: { summary: "完成多模块融合架构验证".repeat(40) },
      },
    ],
    api: "openai-responses",
    provider: "openai",
    model: "fixture",
    usage: ZERO_USAGE,
    stopReason: "toolUse",
    timestamp: 2,
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "tc-apply",
    toolName: "agent",
    content: [{ type: "text", text: "Applied 3-way fused changes" }],
    details: { op: "apply", applied: true, touchedPaths: ["src/fused.ts"] },
    isError: false,
    timestamp: 3,
  } as Parameters<typeof manager.appendMessage>[0]);
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "tc-env-test",
    toolName: "bash",
    content: [{ type: "text", text: "pass" }],
    isError: false,
    timestamp: 4,
  });
  for (let k = 0; k < 12; k++) {
    manager.appendMessage({
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: `tc-m-${k}`,
          name: "context_fold",
          arguments: {
            summary: `里程碑记录-${k}-` + "高保真上下文压缩验证".repeat(18),
          },
        },
      ],
      api: "openai-responses",
      provider: "openai",
      model: "fixture",
      usage: ZERO_USAGE,
      stopReason: "toolUse",
      timestamp: 10 + k * 2,
    });
    manager.appendMessage({
      role: "toolResult",
      toolCallId: `tc-m-${k}`,
      toolName: "context_fold",
      content: [{ type: "text", text: "Milestone recorded" }],
      isError: false,
      timestamp: 11 + k * 2,
    });
  }

  const ledger = buildCompactionLedger({
    branch: manager.getBranch(),
    cwd: "/repo",
  });
  assert.match(ledger.xml, /mutated_files: src\/fused\.ts/);
  assert.doesNotMatch(ledger.xml, /sk-secret-123456/);
  assert.match(ledger.xml, /\[env\] bun test/);
  assert.match(ledger.xml, /UNCERTAIN/);
  assert.ok(
    Buffer.byteLength(ledger.xml, "utf8") <= MAX_EXECUTION_LEDGER_BYTES,
  );
  assert.ok(ledger.xml.endsWith("</execution-ledger>"));
});

test("buildCompactionLedger invalidates a prior PASS after a nested codemode agent.apply and treats truncated nested logs as uncertain", async () => {
  const { buildCompactionLedger } = await import(
    "../../../extensions/model-info/compaction-ledger.ts"
  );
  const assistant = (id: string, name: string, args: object, ts: number) => ({
    role: "assistant" as const,
    content: [{ type: "toolCall" as const, id, name, arguments: { ...args } }],
    api: "openai-responses",
    provider: "openai",
    model: "fixture",
    usage: ZERO_USAGE,
    stopReason: "toolUse" as const,
    timestamp: ts,
  });
  const passingCheck = (manager: SessionManager, ts: number) => {
    manager.appendMessage(
      assistant("tc-test", "bash", { command: "bun test" }, ts),
    );
    manager.appendMessage({
      role: "toolResult",
      toolCallId: "tc-test",
      toolName: "bash",
      content: [{ type: "text", text: "12 pass\n0 fail" }],
      details: { exitCode: 0 },
      isError: false,
      timestamp: ts + 1,
    } as Parameters<typeof manager.appendMessage>[0]);
  };
  const codemodeResult = (
    manager: SessionManager,
    nestedCalls: object,
    ts: number,
  ) => {
    manager.appendMessage(
      assistant("tc-cm", "codemode", { code: "await tools.agent(...)" }, ts),
    );
    manager.appendMessage({
      role: "toolResult",
      toolCallId: "tc-cm",
      toolName: "codemode",
      content: [{ type: "text", text: "done" }],
      nestedCalls,
      isError: false,
      timestamp: ts + 1,
    } as Parameters<typeof manager.appendMessage>[0]);
  };

  // Baseline: the check alone is fresh.
  const baseline = SessionManager.inMemory();
  baseline.appendMessage({ role: "user", content: "go", timestamp: 1 });
  passingCheck(baseline, 2);
  assert.match(
    buildCompactionLedger({ branch: baseline.getBranch(), cwd: "/repo" }).xml,
    /last_verification: `bun test` -> PASS \[fresh\]/,
  );

  // Nested agent.apply with explicit paths records those paths and stales the PASS.
  const withPaths = SessionManager.inMemory();
  withPaths.appendMessage({ role: "user", content: "go", timestamp: 1 });
  passingCheck(withPaths, 2);
  codemodeResult(
    withPaths,
    {
      complete: true,
      calls: [
        {
          id: "tc-cm/1",
          name: "agent",
          status: "ok",
          arguments: { op: "apply", id: "sa-1", paths: ["src/fused.ts"] },
        },
      ],
    },
    4,
  );
  const withPathsXml = buildCompactionLedger({
    branch: withPaths.getBranch(),
    cwd: "/repo",
  }).xml;
  assert.match(withPathsXml, /mutated_files: src\/fused\.ts/);
  assert.match(withPathsXml, /PASS \[STALE \(files edited after this check/);
  assert.doesNotMatch(withPathsXml, /PASS \[fresh\]/);

  // Without paths the whole handoff is conservatively treated as a mutation.
  const noPaths = SessionManager.inMemory();
  noPaths.appendMessage({ role: "user", content: "go", timestamp: 1 });
  passingCheck(noPaths, 2);
  codemodeResult(
    noPaths,
    {
      complete: true,
      calls: [
        {
          id: "tc-cm/1",
          name: "agent",
          status: "ok",
          arguments: { op: "apply", id: "sa-1" },
        },
      ],
    },
    4,
  );
  const noPathsXml = buildCompactionLedger({
    branch: noPaths.getBranch(),
    cwd: "/repo",
  }).xml;
  assert.match(noPathsXml, /mutated_files: \(codemode agent apply\)/);
  assert.match(noPathsXml, /PASS \[STALE/);

  // Dry-run and child-target applies do not mutate the parent workspace.
  const dryRun = SessionManager.inMemory();
  dryRun.appendMessage({ role: "user", content: "go", timestamp: 1 });
  passingCheck(dryRun, 2);
  codemodeResult(
    dryRun,
    {
      complete: true,
      calls: [
        {
          id: "tc-cm/1",
          name: "agent",
          status: "ok",
          arguments: { op: "apply", id: "sa-1", dry_run: true },
        },
        {
          id: "tc-cm/2",
          name: "agent",
          status: "ok",
          arguments: { op: "apply", id: "sa-1", target: "sa-2" },
        },
      ],
    },
    4,
  );
  assert.match(
    buildCompactionLedger({ branch: dryRun.getBranch(), cwd: "/repo" }).xml,
    /PASS \[fresh\]/,
  );

  // A truncated nested log may have dropped an apply: never report fresh.
  const truncated = SessionManager.inMemory();
  truncated.appendMessage({ role: "user", content: "go", timestamp: 1 });
  passingCheck(truncated, 2);
  codemodeResult(
    truncated,
    {
      complete: false,
      calls: [
        {
          id: "tc-cm/1",
          name: "read",
          status: "ok",
          arguments: { path: "README.md" },
        },
      ],
    },
    4,
  );
  assert.match(
    buildCompactionLedger({ branch: truncated.getBranch(), cwd: "/repo" }).xml,
    /PASS \[UNCERTAIN \(incomplete nested call log; re-verify\)\]/,
  );
});
