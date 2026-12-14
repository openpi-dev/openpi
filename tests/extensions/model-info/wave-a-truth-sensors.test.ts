import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { JsonValue } from "@earendil-works/pi-ai";
import type {
  ProjectedSessionEntry,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { buildCompactionLedger } from "../../../extensions/model-info/compaction-ledger.ts";
import {
  DEDUPED_OUTPUT_MARKER,
  planTurnEndContextFolding,
} from "../../../extensions/model-info/context-folding.ts";
import { diagnoseFailedEdit } from "../../../extensions/model-info/edit-diagnostics.ts";
import { projectTurn0ShellOutput } from "../../../extensions/model-info/output-projection.ts";
import { createThrashSensorTracker } from "../../../extensions/model-info/thrash-sensor.ts";
import {
  analyzeVerificationExecution,
  createVerificationDeltaTracker,
} from "../../../extensions/model-info/verification-evidence.ts";
import {
  classifyVerificationCommand,
  createStaleVerificationTracker,
  isVerificationCommand,
} from "../../../extensions/model-info/verification-guard.ts";

function assistantCall(
  entryId: string,
  toolCallId: string,
  toolName: string,
  args: Record<string, JsonValue>,
): ProjectedSessionEntry {
  const message = {
    role: "assistant" as const,
    content: [
      {
        type: "toolCall" as const,
        id: toolCallId,
        name: toolName,
        arguments: args,
      },
    ],
    api: "openai-responses" as const,
    provider: "openai",
    model: "test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse" as const,
    timestamp: 0,
  };
  return {
    sourceEntry: {
      type: "message",
      id: entryId,
      parentId: null,
      timestamp: "2026-12-13T00:00:00Z",
      message,
    } as SessionEntry,
    messages: [message],
  };
}

function toolRes(
  entryId: string,
  toolCallId: string,
  toolName: string,
  text: string,
  isError = false,
): ProjectedSessionEntry {
  const message = {
    role: "toolResult" as const,
    toolCallId,
    toolName,
    content: [{ type: "text" as const, text }],
    isError,
    timestamp: 0,
  };
  return {
    sourceEntry: {
      type: "message",
      id: entryId,
      parentId: null,
      timestamp: "2026-12-13T00:00:00Z",
      message,
    } as SessionEntry,
    messages: [message],
  };
}

test("zero-test, all-skipped, and collection-only exit-0 runs never pollute verification-guard, thrash-sensor, context-folding, or compaction-ledger", () => {
  // Command classifier hardening: `#` comment & background `&` rejected; `python -m pytest` & `bunx vitest` accepted.
  assert.equal(isVerificationCommand("echo ok # && bun test"), false);
  assert.equal(isVerificationCommand("bun test & echo done"), false);
  assert.equal(isVerificationCommand("python -m pytest tests/"), true);
  assert.equal(isVerificationCommand("bunx vitest run"), true);
  assert.equal(isVerificationCommand("bun test 2>&1"), true);
  assert.equal(
    isVerificationCommand(
      'node --test > /tmp/out.log 2>&1; status=$?; tail -20 /tmp/out.log; exit "$status"',
    ),
    true,
  );

  // Node v22 `--test-name-pattern=legacy_smoke` empty subtest TAP plan (`1..0` + outer `# pass 1` file wrapper) -> zero-tests!
  const nodeFilteredEmpty = {
    command:
      "node --test --test-name-pattern=legacy_smoke test/telemetry.test.mjs",
    scopeKey: "bash:node --test",
    isError: false,
    exitCode: 0,
    rawOutput: [
      "TAP version 13",
      "1..0",
      "# Subtest: test/telemetry.test.mjs",
      "ok 1 - test/telemetry.test.mjs",
      "1..1",
      "# tests 1",
      "# pass 1",
      "# fail 0",
    ].join("\n"),
  };
  assert.equal(
    analyzeVerificationExecution(nodeFilteredEmpty).outcome,
    "zero-tests",
  );
  const command = "node --test | tail -n 30";
  assert.equal(
    analyzeVerificationExecution({
      ...nodeFilteredEmpty,
      command,
      exitCodeReliable: classifyVerificationCommand(command).exitCodeReliable,
    }).outcome,
    "zero-tests",
  );

  // Cargo multi-target: 14 unit tests pass + 0 doctests -> genuinely passed!
  const cargoOk = analyzeVerificationExecution({
    command: "cargo test",
    scopeKey: "bash:cargo test",
    isError: false,
    exitCode: 0,
    rawOutput: [
      "running 14 tests",
      "test result: ok. 14 passed; 0 failed; 0 ignored; 0 measured",
      "Doc-tests my_crate",
      "running 0 tests",
      "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured",
    ].join("\n"),
  });
  assert.equal(cargoOk.outcome, "passed");

  // Silent typecheck exit 0 -> passed!
  const tscOk = analyzeVerificationExecution({
    command: "tsc --noEmit",
    scopeKey: "bash:tsc --noEmit",
    isError: false,
    exitCode: 0,
    rawOutput: "",
  });
  assert.equal(tscOk.outcome, "passed");

  // 1. Stale verification guard: `vitest run --passWithNoTests` ("No test files found") does NOT clear dirty files!
  const guard = createStaleVerificationTracker();
  guard.observeToolCall({
    toolCallId: "t0",
    toolName: "bash",
    input: { command: "vitest run" },
  });
  guard.observeToolResult({
    toolCallId: "t0",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "Tests  12 passed (12)" }],
  });
  guard.observeToolCall({
    toolCallId: "e1",
    toolName: "edit",
    input: { path: "src/auth.ts" },
  });
  guard.observeToolResult({
    toolCallId: "e1",
    toolName: "edit",
    isError: false,
  });
  guard.observeToolCall({
    toolCallId: "t-empty",
    toolName: "bash",
    input: { command: "vitest run --passWithNoTests -t nonExistent" },
  });
  guard.observeToolResult({
    toolCallId: "t-empty",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [
      { type: "text", text: "No test files found, exiting with code 0" },
    ],
  });
  // Another edit happens without real verification -> src/auth.ts MUST still be listed as unverified!
  guard.observeToolCall({
    toolCallId: "e2",
    toolName: "edit",
    input: { path: "src/token.ts" },
  });
  guard.observeToolResult({
    toolCallId: "e2",
    toolName: "edit",
    isError: false,
  });
  const notice = guard.checkBeforeSettle();
  assert.match(notice ?? "", /src\/auth\.ts, src\/token\.ts/);

  // 2. Thrash sensor: zero-test exit 0 does NOT reset consecutive failure counter!
  const thrash = createThrashSensorTracker();
  thrash.observeToolCall({
    toolCallId: "f1",
    toolName: "bash",
    input: { command: "pytest -k login" },
  });
  thrash.observeToolResult({
    toolCallId: "f1",
    toolName: "bash",
    isError: true,
    details: { exitCode: 1 },
    content: [{ type: "text", text: "FAILED tests/auth.py::test_login" }],
  });
  thrash.observeToolCall({
    toolCallId: "z1",
    toolName: "bash",
    input: { command: "pytest --collect-only" },
  });
  thrash.observeToolResult({
    toolCallId: "z1",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "collected 4 items" }],
  });
  thrash.observeToolCall({
    toolCallId: "f2",
    toolName: "bash",
    input: { command: "pytest -k login" },
  });
  thrash.observeToolResult({
    toolCallId: "f2",
    toolName: "bash",
    isError: true,
    details: { exitCode: 1 },
    content: [{ type: "text", text: "FAILED tests/auth.py::test_login" }],
  });
  const thrashMsg = thrash.evaluateAtTurnEnd({
    turnIndex: 4,
    canUseAgentTool: true,
  });
  assert.match(thrashMsg ?? "", /2 consecutive verification failures/);

  // 3. Context folding: zero-test exit 0 MUST NOT fold away Turn N-1's real 10KiB failure output!
  const realFailureText = `${"FAIL stack line\n".repeat(620)}AssertionError: real bug`;
  const foldPlan = planTurnEndContextFolding({
    contextEntries: [
      assistantCall("a1", "c1", "bash", {
        command: "vitest run --passWithNoTests",
      }),
      toolRes("r1", "c1", "bash", realFailureText, true),
      assistantCall("a2", "c2", "bash", {
        command: "vitest run --passWithNoTests",
      }),
      toolRes(
        "r2",
        "c2",
        "bash",
        "No test files found, exiting with code 0",
        false,
      ),
    ],
    currentTurnToolResultIds: new Set(["r2"]),
  });
  assert.equal(
    foldPlan.edits.some((e) => e.targetId === "r1"),
    false,
    "must not fold real error r1 when r2 executed 0 tests",
  );

  // 4. Compaction ledger: `pytest --collect-only` and `No tests found` must NOT record PASS [fresh]!
  const ledger = buildCompactionLedger({
    branch: [
      assistantCall("m1", "tc1", "edit", {
        path: "src/queue.py",
        oldText: "1",
        newText: "2",
      }).sourceEntry,
      toolRes("m2", "tc1", "edit", "Edited src/queue.py").sourceEntry,
      assistantCall("m3", "tc2", "bash", {
        command: "pytest --collect-only",
      }).sourceEntry,
      toolRes("m4", "tc2", "bash", "collected 12 items", false).sourceEntry,
    ],
  });
  assert.match(ledger.xml, /COLLECT-ONLY \[0 passing assertions executed/);
  assert.doesNotMatch(ledger.xml, /PASS \[fresh\]/);
});

test("deterministic Test Delta surfaces regressions, fixes, unchanged failures, and scope shrinkage while staying silent on green runs", () => {
  const delta = createVerificationDeltaTracker();

  // Run 1: 2 failures, 1 pass
  const r1 = analyzeVerificationExecution({
    command: "node --test",
    scopeKey: "repo::bash:node --test",
    isError: true,
    exitCode: 1,
    rawOutput: [
      "✔ auth.revoke (2.1ms)",
      "✖ auth.expiry (4.5ms)",
      "✖ auth.refresh (1.2ms)",
      "# tests 3",
      "# pass 1",
      "# fail 2",
    ].join("\n"),
  });
  assert.equal(delta.observe(r1), undefined);

  // Run 2: auth.expiry fixed, auth.refresh still failing, auth.revoke REGRESSED!
  const r2 = analyzeVerificationExecution({
    command: "node --test",
    scopeKey: "repo::bash:node --test",
    isError: true,
    exitCode: 1,
    rawOutput: [
      "✖ auth.revoke (3.0ms)",
      "✔ auth.expiry (1.9ms)",
      "✖ auth.refresh (1.1ms)",
      "# tests 3",
      "# pass 1",
      "# fail 2",
    ].join("\n"),
  });
  const d2 = delta.observe(r2);
  assert.ok(d2);
  assert.match(d2, /\+regressed\(1\): auth\.revoke/);
  assert.match(d2, /-fixed\(1\): auth\.expiry/);
  assert.match(d2, /=unchanged\(1\): auth\.refresh/);

  // Run 3: empty filter exit 0 right after failure!
  const rEmpty = analyzeVerificationExecution({
    command: "node --test",
    scopeKey: "repo::bash:node --test",
    isError: false,
    exitCode: 0,
    rawOutput: ["# tests 0", "# pass 0", "# fail 0"].join("\n"),
  });
  const dEmpty = delta.observe(rEmpty);
  assert.match(
    dEmpty ?? "",
    /0 tests executed.*Prior run of this scope had 2 failure\(s\)/,
  );

  // Run 4: all 3 pass -> 0 tokens!
  const rPass = analyzeVerificationExecution({
    command: "node --test",
    scopeKey: "repo::bash:node --test",
    isError: false,
    exitCode: 0,
    rawOutput: [
      "✔ auth.revoke (1.1ms)",
      "✔ auth.expiry (1.0ms)",
      "✔ auth.refresh (0.9ms)",
      "# tests 3",
      "# pass 3",
      "# fail 0",
    ].join("\n"),
  });
  assert.equal(delta.observe(rPass), undefined);
  assert.equal(delta.observe(rPass), undefined);
});

test("thrash-sensor suppresses false alarm during error reduction (12 -> 2) and fires on consecutive failed edits with lazy getRoleModels", () => {
  const thrash = createThrashSensorTracker();
  let roleModelsLoaded = 0;

  // Fail 1: 12 errors
  thrash.observeToolCall({
    toolCallId: "t1",
    toolName: "bash",
    input: { command: "vitest run" },
  });
  thrash.observeToolResult({
    toolCallId: "t1",
    toolName: "bash",
    isError: true,
    details: { exitCode: 1 },
    content: [{ type: "text", text: "Tests  12 failed | 30 passed (42)" }],
  });

  // Fail 2: drops from 12 failed -> 2 failed (real forward progress!)
  thrash.observeToolCall({
    toolCallId: "t2",
    toolName: "bash",
    input: { command: "vitest run" },
  });
  thrash.observeToolResult({
    toolCallId: "t2",
    toolName: "bash",
    isError: true,
    details: { exitCode: 1 },
    content: [{ type: "text", text: "Tests  2 failed | 40 passed (42)" }],
  });

  assert.equal(
    thrash.evaluateAtTurnEnd({
      turnIndex: 2,
      canUseAgentTool: true,
      getRoleModels: () => {
        roleModelsLoaded += 1;
        return undefined;
      },
    }),
    null,
    "must not emit thrash warning when failure count dropped 12 -> 2",
  );
  assert.equal(
    roleModelsLoaded,
    0,
    "must not read setup config on non-thrash turn",
  );

  // 3 consecutive failed edits on the same file triggers edit-spin guidance!
  thrash.reset();
  for (let k = 1; k <= 3; k++) {
    thrash.observeToolCall(
      {
        toolCallId: `ed-${k}`,
        toolName: "edit",
        input: { path: "src/parser.ts" },
      },
      "/repo",
    );
    thrash.observeToolResult({
      toolCallId: `ed-${k}`,
      toolName: "edit",
      isError: true,
    });
  }
  const editSpin = thrash.evaluateAtTurnEnd({
    turnIndex: 5,
    canUseAgentTool: true,
  });
  assert.match(
    editSpin ?? "",
    /3 consecutive failed edits on `src\/parser\.ts`/,
  );
});

test("R6-F structured JSON status:503, drop-to-zero rows:0, TAP not ok, and ran 0 tests survive Turn-0 projection", () => {
  const jsonLines = [
    "Starting NDJSON shard sweep...",
    ...Array.from({ length: 500 }, (_, i) => {
      const shard = i + 1;
      if (shard === 187) {
        return JSON.stringify({ shard, status: 503, rows: 120 });
      }
      if (shard === 311) {
        return JSON.stringify({ shard, status: 200, rows: 0 });
      }
      return JSON.stringify({ shard, status: 200, rows: 100 + (shard % 17) });
    }),
    "Sweep done.",
  ].join("\n");

  const projected = projectTurn0ShellOutput({
    rawText: jsonLines,
    toolName: "bash",
    entryId: "e-json",
    observation: { isError: false, exitCode: 0 },
  });
  assert.ok(projected);
  assert.match(projected.projectedText, /"shard":187,"status":503/);
  assert.match(projected.projectedText, /"shard":311,"status":200,"rows":0/);

  const zeroTestLines = [
    "Running worker validation...",
    ...Array.from({ length: 400 }, (_, i) =>
      i === 199
        ? "INFO worker_199 shard validation ran 0 tests"
        : `INFO worker_${i} shard validation ok count=64`,
    ),
    "Done.",
  ].join("\n");
  const projectedZero = projectTurn0ShellOutput({
    rawText: zeroTestLines,
    toolName: "bash",
    entryId: "e-zero",
  });
  assert.ok(projectedZero);
  assert.match(
    projectedZero.projectedText,
    /worker_199 shard validation ran 0 tests/,
  );
});

test("KV-cache economics: <50% occupancy freezes historical prefix while Turn-0 deduplicates identical reads, negative Turn-0 delta never triggers 82% pressure, and rejected candidates write 0 offload files", async () => {
  const offloadRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "openpi-kv-econ-"),
  );
  try {
    const bigSource = Array.from(
      { length: 240 },
      (_, i) => `export const line_${i} = "${"v".repeat(36)}_${i}";`,
    ).join("\n"); // ~14.5 KiB
    const bigBash = Array.from(
      { length: 300 },
      (_, i) =>
        `[step-${i}] unique_token_${(i * 97) % 997}_${"z".repeat(i % 29)}`,
    ).join("\n"); // ~14 KiB non-repetitive

    // Use a read-only command so the intervening shell preserves read anchors.
    const entries: ProjectedSessionEntry[] = [
      assistantCall("a1", "tc1", "bash", { command: "cat build.log" }),
      toolRes("e-hist-bash", "tc1", "bash", bigBash),
      assistantCall("a2", "tc2", "read", { path: "src/core.ts" }),
      toolRes("e-first-read", "tc2", "read", bigSource),
      assistantCall("a3", "tc3", "bash", { command: "cat build.log" }),
      toolRes("e-curr-bash", "tc3", "bash", "ok"),
      assistantCall("a4", "tc4", "read", { path: "src/core.ts" }),
      toolRes("e-dup-read", "tc4", "read", bigSource),
    ];

    // At 18% occupancy (20,000 / 111,616):
    // 1) Historical `e-hist-bash` and `e-first-read` MUST stay 100% frozen (0 KV-cache invalidation!)
    // 2) Current-turn `e-dup-read` MUST be Turn-0 deduplicated pointing to `e-first-read`!
    // 3) Rejected `e-hist-bash` MUST NOT write any `.log` file to `offloadRoot`!
    const lowPressurePlan = planTurnEndContextFolding({
      contextEntries: entries,
      currentTurnToolResultIds: new Set(["e-curr-bash", "e-dup-read"]),
      offloadRootDir: offloadRoot,
      contextTokens: 20_000,
      contextWindow: 128_000,
    });

    assert.deepEqual(
      lowPressurePlan.edits.map((e) => e.targetId),
      ["e-dup-read"],
    );
    const dedupText = (
      lowPressurePlan.edits[0]!.replacement?.content as Array<{ text: string }>
    )[0]!.text;
    assert.ok(dedupText.startsWith(DEDUPED_OUTPUT_MARKER));
    assert.match(dedupText, /e-first-read/);

    const offloadDir = path.join(
      offloadRoot,
      "cache",
      "openpi",
      "offloaded-logs",
    );
    await assert.rejects(
      fs.readdir(offloadDir),
      "rejected historical candidate must perform zero offload disk I/O",
    );

    // At 0.05x cacheReadCostRatio (65% occupancy, so above 50% freeze), a 3,500-token save with
    // a 6,000-token cached suffix loses money (`8 * 0.05 * 3500 = 1400 < 0.95 * 6300 = 5985`) -> rejected!
    const cachedSuffixText = "cached context ".repeat(1_600); // ~6,000 tokens
    const pricedEntries: ProjectedSessionEntry[] = [
      assistantCall("p1", "ptc1", "bash", { command: "node check.mjs" }),
      toolRes("p-old", "ptc1", "bash", bigBash),
      assistantCall("p2", "ptc2", "read", { path: "notes.md" }),
      toolRes("p-suffix", "ptc2", "read", cachedSuffixText),
      assistantCall("p3", "ptc3", "bash", { command: "node check.mjs" }),
      toolRes("p-new", "ptc3", "bash", "ok"),
    ];
    const unprofitableAt005 = planTurnEndContextFolding({
      contextEntries: pricedEntries,
      currentTurnToolResultIds: new Set(["p-new"]),
      contextTokens: 70_000,
      contextWindow: 128_000,
      cacheReadCostRatio: 0.05,
    });
    assert.equal(unprofitableAt005.edits.length, 0);

    // Negative Turn-0 `savedTokens` (adding a 160-char verification diagnostic right at 81,999 / 100,000 ceiling)
    // MUST NOT trigger Stage 4c historical pressure folding!
    const nearCeilingEntries: ProjectedSessionEntry[] = [
      assistantCall("n1", "ntc1", "read", { path: "src/heavy.ts" }),
      toolRes("n-heavy-read", "ntc1", "read", bigSource),
      assistantCall("n2", "ntc2", "read", { path: "src/tiny.ts" }),
      toolRes("n-tiny", "ntc2", "read", "x"),
      assistantCall("n3", "ntc3", "bash", { command: "vitest run" }),
      toolRes("n-curr", "ntc3", "bash", "No test files found"),
    ];
    const nearCeilingPlan = planTurnEndContextFolding({
      contextEntries: nearCeilingEntries,
      currentTurnToolResultIds: new Set(["n-curr"]),
      turn0ShellObservations: new Map([
        [
          "ntc3",
          {
            isError: false,
            exitCode: 0,
            verificationNotice:
              "[verification] exit 0 · 0 tests executed (filter matched no cases; dirty edits remain unverified — padding extra chars to exceed threshold).",
          },
        ],
      ]),
      contextTokens: 81_999,
      contextWindow: 116_384, // ceiling = 116,384 - 16,384 = 100,000 (82% trigger = 82,000)
      reserveTokens: 16_384,
    });
    assert.deepEqual(
      nearCeilingPlan.edits.map((e) => e.targetId),
      ["n-curr"],
      "Turn-0 diagnostic notice must not push 81,999 over 82,000 and fold n-heavy-read",
    );
  } finally {
    await fs.rm(offloadRoot, { recursive: true, force: true });
  }
});

test("compaction-ledger tracks sequential codemode nestedCalls and redacts omitted mutated_files, and edit-diagnostics locates inline duplicate substrings", async () => {
  const codemodeCall = assistantCall("cm1", "tc-cm", "codemode", {
    code: "await tools.edit(...); await tools.bash(...);",
  }).sourceEntry;
  const codemodeResult = {
    type: "message",
    id: "cm2",
    parentId: "cm1",
    timestamp: "2026-12-13T00:00:01Z",
    message: {
      role: "toolResult",
      toolCallId: "tc-cm",
      toolName: "codemode",
      isError: false,
      content: [{ type: "text", text: "done" }],
      nestedCalls: {
        complete: true,
        calls: [
          {
            id: "tc-cm/1",
            name: "edit",
            status: "ok",
            arguments: { path: "src/shard.ts" },
          },
          {
            id: "tc-cm/2",
            name: "bash",
            status: "ok",
            arguments: { command: "bun test" },
          },
        ],
      },
    },
  } as unknown as SessionEntry;

  const redactedEditCall = assistantCall("re1", "tc-sec", "edit", {
    path: "src/secret-key.ts",
    oldText: "a",
    newText: "b",
  }).sourceEntry;
  const redactedEditRes = toolRes(
    "re2",
    "tc-sec",
    "edit",
    "Edited src/secret-key.ts",
  ).sourceEntry;
  const omitEdit: SessionEntry = {
    type: "context_edit",
    id: "ce-omit",
    parentId: "re2",
    timestamp: "2026-12-13T00:00:02Z",
    targetId: "re2",
    replacement: null,
  } as SessionEntry;

  const ledger = buildCompactionLedger({
    branch: [
      redactedEditCall,
      redactedEditRes,
      omitEdit,
      codemodeCall,
      codemodeResult,
    ],
  });
  assert.match(ledger.xml, /mutated_files: \[redacted\], src\/shard\.ts/);
  assert.doesNotMatch(ledger.xml, /secret-key\.ts/);
  assert.match(
    ledger.xml,
    /last_verification: `bun test` -> UNCERTAIN \[UNCERTAIN \(nested check output not persisted; re-verify if unsure\)\]/,
  );

  // Inline multi-occurrence substring detection in diagnoseFailedEdit
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openpi-inline-dup-"));
  try {
    await fs.writeFile(
      path.join(tmpDir, "tracker.ts"),
      [
        "const pendingCalls = new Map();",
        "function reset() { pendingCalls.clear(); }",
        "function add(id: string) { pendingCalls.set(id, 1); }",
      ].join("\n"),
      "utf8",
    );
    const diag = diagnoseFailedEdit({
      cwd: tmpDir,
      input: { path: "tracker.ts", oldText: "pendingCalls" },
      errorText: "Found 3 occurrences of the text in tracker.ts.",
    });
    assert.ok(diag);
    assert.match(diag, /Match 1 \(lines 1-1\)/);
    assert.match(diag, /Match 2 \(lines 2-2\)/);
    assert.match(diag, /Match 3 \(lines 3-3\)/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Wave Q: truthful verification evidence, piped checks, unittest summaries, non-executing watermark, and per-root thrash dedup", () => {
  // 1. D1: crashed or timed-out test run never reports `-resolved` and keeps prior baseline.
  const delta = createVerificationDeltaTracker();
  const initialFail = analyzeVerificationExecution({
    command: "pytest tests/",
    scopeKey: "repo::bash:pytest tests/",
    isError: true,
    exitCode: 1,
    rawOutput: [
      "FAILED tests/test_a.py::test_1",
      "FAILED tests/test_a.py::test_2",
      "FAILED tests/test_a.py::test_3",
      "=== 3 failed, 5 passed in 0.4s ===",
    ].join("\n"),
  });
  assert.equal(delta.observe(initialFail), undefined);

  const conftestCrash = analyzeVerificationExecution({
    command: "pytest tests/",
    scopeKey: "repo::bash:pytest tests/",
    isError: true,
    exitCode: 4,
    rawOutput:
      "ImportError while loading conftest '/app/tests/conftest.py': SyntaxError",
  });
  const crashDelta = delta.observe(conftestCrash);
  assert.match(crashDelta ?? "", /failed before reporting test cases/);
  assert.match(crashDelta ?? "", /prior 3 failure\(s\) still unresolved/);
  assert.doesNotMatch(crashDelta ?? "", /-resolved/);

  const timedOutRun = analyzeVerificationExecution({
    command: "pytest tests/",
    scopeKey: "repo::bash:pytest tests/",
    isError: true,
    rawOutput: "Command timed out after 120 seconds",
  });
  assert.equal(timedOutRun.outcome, "cancelled");
  assert.equal(delta.observe(timedOutRun), undefined);

  // Baseline survived both crash and timeout: next run with 2 remaining failures diffs against 3!
  const partialFix = analyzeVerificationExecution({
    command: "pytest tests/",
    scopeKey: "repo::bash:pytest tests/",
    isError: true,
    exitCode: 1,
    rawOutput: [
      "PASSED tests/test_a.py::test_1",
      "FAILED tests/test_a.py::test_2",
      "FAILED tests/test_a.py::test_3",
      "=== 2 failed, 6 passed in 0.4s ===",
    ].join("\n"),
  });
  assert.match(delta.observe(partialFix) ?? "", /failures 3 -> 2/);

  // 2. Python unittest summaries & piped verification (`| tail`)
  const skipOnly = analyzeVerificationExecution({
    command: "python -m unittest discover -s tests",
    scopeKey: "repo::unittest",
    isError: false,
    exitCode: 0,
    rawOutput: "sss\nRan 3 tests in 0.002s\n\nOK (skipped=3)\n",
  });
  assert.equal(skipOnly.outcome, "all-skipped");

  const pipedCmd = "python3 -m unittest discover -s tests 2>&1 | tail -15";
  const pipedClass = classifyVerificationCommand(pipedCmd);
  assert.equal(pipedClass.isVerification, true);
  assert.equal(pipedClass.exitCodeReliable, false);
  assert.equal(
    analyzeVerificationExecution({
      command: pipedCmd,
      scopeKey: "repo::piped",
      isError: false,
      exitCode: 0,
      rawOutput: "Ran 12 tests in 0.2s\n\nOK\n",
      exitCodeReliable: false,
    }).outcome,
    "passed",
  );
  assert.equal(
    analyzeVerificationExecution({
      command: pipedCmd,
      scopeKey: "repo::piped",
      isError: false,
      exitCode: 0,
      rawOutput: "Ran 12 tests in 0.2s\n\nFAILED (failures=2)\n",
      exitCodeReliable: false,
    }).outcome,
    "failed",
  );
  assert.equal(
    analyzeVerificationExecution({
      command: pipedCmd,
      scopeKey: "repo::piped",
      isError: false,
      exitCode: 0,
      rawOutput: "some truncated log lines with no summary",
      exitCodeReliable: false,
    }).outcome,
    "unknown",
  );

  // 3. `--collect-only` with exit 127 is `failed`, and exit-0 `--collect-only` never suppresses stale-verification.
  assert.equal(
    analyzeVerificationExecution({
      command: "pytest --collect-only",
      scopeKey: "repo::collect",
      isError: true,
      exitCode: 127,
      rawOutput: "sh: 1: pytest: command not found",
    }).outcome,
    "failed",
  );
  const guard = createStaleVerificationTracker();
  guard.observeToolCall({
    toolCallId: "v1",
    toolName: "bash",
    input: { command: "pytest tests/" },
  });
  guard.observeToolResult({
    toolCallId: "v1",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "=== 4 passed in 0.1s ===" }],
  });
  guard.observeToolCall({
    toolCallId: "e1",
    toolName: "edit",
    input: { path: "src/app.py" },
  });
  guard.observeToolResult({
    toolCallId: "e1",
    toolName: "edit",
    isError: false,
  });
  guard.observeToolCall({
    toolCallId: "v2",
    toolName: "bash",
    input: { command: "pytest --collect-only" },
  });
  guard.observeToolResult({
    toolCallId: "v2",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "collected 4 items" }],
  });
  assert.match(
    guard.checkBeforeSettle() ?? "",
    /src\/app\.py modified after the last passing check/,
  );

  // 4. Thrash sensor deduplicates identical verification failures within one parent codemode script.
  const thrash = createThrashSensorTracker();
  for (const id of ["cm-1/1", "cm-1/2"]) {
    thrash.observeToolCall({
      toolCallId: id,
      parentToolCallId: "cm-1",
      toolName: "bash",
      input: { command: "pytest tests/" },
    });
    thrash.observeToolResult({
      toolCallId: id,
      parentToolCallId: "cm-1",
      toolName: "bash",
      isError: true,
      details: { exitCode: 1 },
      content: [
        {
          type: "text",
          text: "FAILED tests/test_a.py::test_1\n=== 1 failed in 0.1s ===",
        },
      ],
    });
  }
  assert.equal(
    thrash.evaluateAtTurnEnd({
      turnIndex: 1,
      canUseAgentTool: true,
      codemodeOnly: true,
    }),
    null,
  );
});

test("Go empty packages, discovery and compile-only commands do not imply executed tests", () => {
  const outcome = (
    command: string,
    rawOutput: string,
    exitCodeReliable = true,
  ) =>
    analyzeVerificationExecution({
      command,
      scopeKey: command,
      rawOutput,
      exitCodeReliable,
      exitCode: 0,
      isError: false,
    }).outcome;
  const empty = "ok pkg 0.001s [no tests to run]";
  assert.equal(outcome("go test -run Nope ./...", empty), "zero-tests");
  assert.equal(outcome("go test ./...", empty + "\nok other 0.012s"), "passed");
  assert.equal(
    outcome("go test -list .", "TestOne\nok pkg 0.001s"),
    "collection-only",
  );
  for (const flag of [
    "-c",
    "--c",
    "-c=true",
    "-c=1",
    "-test.c",
    "--test.c=T",
    "--list .",
    "-test.list .",
    "--test.list=.",
  ]) {
    assert.equal(
      outcome(`go test ./... ${flag}`, "ok pkg 0.001s"),
      "collection-only",
      flag,
    );
  }
  for (const flag of ["-c=false", "-c=0"]) {
    assert.equal(outcome(`go test ${flag}`, "ok pkg 0.001s"), "passed");
  }
  for (const reliable of [true, false]) {
    assert.equal(
      outcome(
        "go test ./...",
        empty + "\nok 9fans.net/go/real 0.002s",
        reliable,
      ),
      "passed",
    );
  }
  assert.equal(outcome("pytest -c pytest.ini", "2 passed in 0.1s"), "passed");
});

test("piped TAP needs terminal evidence of real execution", () => {
  const outcome = (rawOutput: string, exitCodeReliable = false) =>
    analyzeVerificationExecution({
      command: exitCodeReliable ? "node --test" : "node --test | head",
      scopeKey: "tap",
      isError: false,
      exitCode: 0,
      rawOutput,
      exitCodeReliable,
    }).outcome;
  const summary = "# tests 1\n# pass 1\n# fail 0";
  const real = "ok 1 - works";
  for (const partial of [
    real,
    "ok 1",
    "ok 1 0.002s",
    summary,
    real + "\n# tests 1\n# pass 1",
    "ok 1 - test/foo.js\n1..1\n" + summary,
  ]) {
    assert.equal(outcome(partial), "unknown", partial);
  }
  assert.equal(outcome("1..0\nok 1 - test/foo.js\n" + summary), "zero-tests");
  assert.equal(outcome(real, true), "passed");
  assert.equal(outcome(real + "\n1..1"), "passed");
  for (const evidence of [real, "1..1"])
    assert.equal(outcome(evidence + "\n" + summary), "passed");
});

test("scientific sweeps retain both interior extrema within a compact projection", () => {
  for (const style of ["plain", "json", "prefixed"]) {
    const rawText = Array.from({ length: 600 }, (_, i) => {
      const value =
        i === 228
          ? "0.000181595"
          : i === 417
            ? "0.1066"
            : (0.01 + i / 100000).toFixed(6);
      if (style === "prefixed") return `INFO: residual=${value} iteration=${i}`;
      return style === "json"
        ? `{"iteration":${i},"residual":-${i + 1}e-${i === 228 ? 12 : i === 417 ? 2 : 6}}`
        : `iteration=${i} relMSE=${value}`;
    }).join("\n");
    const projected = projectTurn0ShellOutput({
      rawText,
      toolName: "bash",
      entryId: "sweep",
      observation: { isError: false, exitCode: 0 },
    });
    assert.ok(
      projected && projected.projectedText.length < rawText.length / 10,
    );
    for (const idx of [228, 417])
      assert.ok(projected.projectedText.includes(rawText.split("\n")[idx]!));
  }
});
