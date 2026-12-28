import assert from "node:assert/strict";
import test from "node:test";
import type { JsonValue, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  buildSessionProjection,
  type ProjectedSessionEntry,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  FOLDED_OUTPUT_MARKER,
  normalizeCommandKey,
  planTurnEndContextFolding,
} from "../../../extensions/model-info/context-folding.ts";
import {
  GROUPED_LINES_MARKER,
  PROJECTED_OUTPUT_MARKER,
} from "../../../extensions/model-info/output-projection.ts";

function assistantToolCallEntry(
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
      timestamp: "2026-12-12T00:00:00Z",
      message,
    } as SessionEntry,
    messages: [message],
  };
}

function toolResultEntry(
  entryId: string,
  toolCallId: string,
  toolName: string,
  text: string | string[],
  extraImage = false,
  isError = false,
  details?: JsonValue,
  nestedCalls?: ToolResultMessage["nestedCalls"],
): ProjectedSessionEntry {
  const blocks = (typeof text === "string" ? [text] : text).map((text) => ({
    type: "text" as const,
    text,
  }));
  const content = extraImage
    ? [
        ...blocks,
        { type: "image" as const, data: "AAAA", mimeType: "image/png" },
      ]
    : blocks;
  const message = {
    role: "toolResult" as const,
    toolCallId,
    toolName,
    content,
    isError,
    ...(details ? { details } : {}),
    ...(nestedCalls ? { nestedCalls } : {}),
    timestamp: 0,
  };
  return {
    sourceEntry: {
      type: "message",
      id: entryId,
      parentId: null,
      timestamp: "2026-12-12T00:00:00Z",
      message,
    } as SessionEntry,
    messages: [message],
  };
}

function noisyLog(linesCount: number, marker: string) {
  const lines = Array.from(
    { length: linesCount },
    (_, i) => `[chunk-${i}] compiling module_${i}.ts -> dist/chunk_${i}.mjs`,
  );
  lines.push(`ASSERTION_TAIL: ${marker}`);
  return lines.join("\n");
}

test("folds superseded historical bash output and Turn-0 projects current-turn repetitive flood", () => {
  const firstRunLog = noisyLog(450, "FIRST_FAILURE");
  const secondRunLog = noisyLog(450, "SECOND_FAILURE");
  assert.ok(firstRunLog.length > 20_000);

  const entries: ProjectedSessionEntry[] = [
    assistantToolCallEntry("e1", "tc-1", "bash", {
      command: "node scripts/build-and-test.mjs",
    }),
    toolResultEntry("e2", "tc-1", "bash", firstRunLog),
    assistantToolCallEntry("e3", "tc-2", "edit", {
      path: "src/a.mjs",
      oldText: "a",
      newText: "b",
    }),
    toolResultEntry("e4", "tc-2", "edit", "Edited src/a.mjs"),
    assistantToolCallEntry("e5", "tc-3", "bash", {
      command:
        'node scripts/build-and-test.mjs > /tmp/out.log 2>&1; status=$?; tail -5 /tmp/out.log; exit "$status"',
    }),
    toolResultEntry("e6", "tc-3", "bash", secondRunLog),
  ];

  const defaults = planTurnEndContextFolding({
    contextEntries: entries,
    currentTurnToolResultIds: new Set(["e6"]),
    contextTokens: 126000,
    contextWindow: 128000,
    reserveTokens: 8192,
  });
  assert.deepEqual(
    defaults.edits.map((edit) => edit.targetId),
    ["e6"],
  );

  const plan = planTurnEndContextFolding({
    foldHistory: true,
    contextEntries: entries,
    currentTurnToolResultIds: new Set(["e6"]),
  });

  assert.deepEqual(
    plan.edits.map((edit) => edit.targetId),
    ["e2", "e6"],
  );
  assert.ok(plan.savedChars > 40_000);
  const historicalFoldedText = (
    plan.edits[0]?.replacement?.content as Array<{ text: string }>
  )[0]!.text;
  assert.ok(historicalFoldedText.includes(FOLDED_OUTPUT_MARKER));
  assert.ok(historicalFoldedText.includes("FIRST_FAILURE"));
  assert.ok(historicalFoldedText.includes("[chunk-0]"));

  const currentProjectedText = (
    plan.edits[1]?.replacement?.content as Array<{ text: string }>
  )[0]!.text;
  assert.ok(currentProjectedText.includes(PROJECTED_OUTPUT_MARKER));
  assert.ok(currentProjectedText.includes(GROUPED_LINES_MARKER));
  assert.ok(currentProjectedText.includes("SECOND_FAILURE"));
  assert.equal(
    normalizeCommandKey("node scripts/build-and-test.mjs"),
    normalizeCommandKey(
      'node scripts/build-and-test.mjs > /tmp/out.log 2>&1; status=$?; tail -5 /tmp/out.log; exit "$status"',
    ),
  );
});

test("refuses to fold historical output when cached suffix makes cache invalidation unprofitable or when output includes images", () => {
  const firstRunLog = noisyLog(320, "EARLY_RUN"); // ~19KB
  const hugeCachedConversation = "cached reasoning ".repeat(3_500); // ~59KB suffix

  const unprofitable: ProjectedSessionEntry[] = [
    assistantToolCallEntry("e1", "tc-1", "bash", { command: "npm test" }),
    toolResultEntry("e2", "tc-1", "bash", firstRunLog),
    assistantToolCallEntry("e3", "tc-2", "read", { path: "big.md" }),
    toolResultEntry("e4", "tc-2", "read", hugeCachedConversation),
    assistantToolCallEntry("e5", "tc-3", "bash", { command: "npm test" }),
    toolResultEntry("e6", "tc-3", "bash", "All 42 tests passed"),
  ];

  assert.equal(
    planTurnEndContextFolding({
      foldHistory: true,
      contextEntries: unprofitable,
      currentTurnToolResultIds: new Set(["e6"]),
    }).edits.length,
    0,
  );

  const withImage: ProjectedSessionEntry[] = [
    assistantToolCallEntry("i1", "tc-1", "read", { path: "shot.png" }),
    toolResultEntry("i2", "tc-1", "read", firstRunLog, true),
    assistantToolCallEntry("i3", "tc-2", "read", { path: "shot.png" }),
    toolResultEntry("i4", "tc-2", "read", firstRunLog, false),
  ];
  assert.equal(
    planTurnEndContextFolding({
      foldHistory: true,
      contextEntries: withImage,
      currentTurnToolResultIds: new Set(["i4"]),
    }).edits.length,
    0,
  );
});

test("preserves distinct compound commands and shells while folding medium resolved error->success outputs", () => {
  // 1. Compound `;` commands, pipelines (`| tail`), quoted spaces, and distinct shells must never collide.
  assert.notEqual(
    normalizeCommandKey("cd repo; bun test a", "bash"),
    normalizeCommandKey("cd repo; bun test b", "bash"),
  );
  assert.notEqual(
    normalizeCommandKey("npm test", "bash"),
    normalizeCommandKey("npm test | tail -20", "bash"),
  );
  assert.notEqual(
    normalizeCommandKey('node run.mjs "a   b"', "bash"),
    normalizeCommandKey('node run.mjs "a b"', "bash"),
  );
  assert.notEqual(
    normalizeCommandKey("bun test", "bash"),
    normalizeCommandKey("bun test", "powershell"),
  );

  // Reused toolCallId across turns must not misclassify an earlier git_diff result as bash!
  const bigGitDiff = noisyLog(300, "GIT_DIFF_PATCH");
  const reusedCallIdEntries: ProjectedSessionEntry[] = [
    assistantToolCallEntry("g1", "tc-reused", "git_diff", { from: "main" }),
    toolResultEntry("g2", "tc-reused", "git_diff", bigGitDiff),
    assistantToolCallEntry("g3", "tc-reused", "bash", { command: "npm test" }),
    toolResultEntry("g4", "tc-reused", "bash", "PASS"),
  ];
  assert.equal(
    planTurnEndContextFolding({
      foldHistory: true,
      contextEntries: reusedCallIdEntries,
      currentTurnToolResultIds: new Set(["g4"]),
    }).edits.length,
    0,
  );

  const distinctCompoundLog = noisyLog(260, "SUITE_A_FAIL"); // ~15.5 KiB
  const compoundEntries: ProjectedSessionEntry[] = [
    assistantToolCallEntry("c1", "tc-1", "bash", {
      command: "cd repo; bun test a",
    }),
    toolResultEntry("c2", "tc-1", "bash", distinctCompoundLog, false, true),
    assistantToolCallEntry("c3", "tc-2", "bash", {
      command: "cd repo; bun test b",
    }),
    toolResultEntry("c4", "tc-2", "bash", "ok", false, false),
  ];
  assert.equal(
    planTurnEndContextFolding({
      foldHistory: true,
      contextEntries: compoundEntries,
      currentTurnToolResultIds: new Set(["c4"]),
    }).edits.length,
    0,
  );

  // 2. Medium error->error (<20 KiB) stays intact so distinct failure stages are not wiped,
  // while error->success (>=8 KiB) folds with an explicit factual banner.
  const mediumErrorLog = noisyLog(170, "TYPECHECK_ERROR"); // ~10 KiB (between 8 KiB and 12 KiB)
  assert.ok(mediumErrorLog.length >= 8_192 && mediumErrorLog.length < 12_288);

  const errorThenError: ProjectedSessionEntry[] = [
    assistantToolCallEntry("f1", "tc-1", "bash", {
      command: "bun run typecheck",
    }),
    toolResultEntry("f2", "tc-1", "bash", mediumErrorLog, false, true),
    assistantToolCallEntry("f3", "tc-2", "bash", {
      command: "bun run typecheck",
    }),
    toolResultEntry("f4", "tc-2", "bash", mediumErrorLog, false, true),
  ];
  assert.equal(
    planTurnEndContextFolding({
      foldHistory: true,
      contextEntries: errorThenError,
      currentTurnToolResultIds: new Set(["f4"]),
    }).edits.length,
    0,
  );

  const errorThenSuccess: ProjectedSessionEntry[] = [
    assistantToolCallEntry("p1", "tc-1", "bash", {
      command: "bun run typecheck",
    }),
    toolResultEntry("p2", "tc-1", "bash", mediumErrorLog, false, true),
    assistantToolCallEntry("p3", "tc-2", "bash", {
      command: "bun run typecheck",
    }),
    toolResultEntry("p4", "tc-2", "bash", "0 errors", false, false),
  ];
  const resolvedPlan = planTurnEndContextFolding({
    foldHistory: true,
    contextEntries: errorThenSuccess,
    currentTurnToolResultIds: new Set(["p4"]),
  });
  assert.equal(resolvedPlan.edits.length, 1);
  assert.equal(resolvedPlan.edits[0]?.targetId, "p2");
  const resolvedText = (
    resolvedPlan.edits[0]?.replacement?.content as Array<{ text: string }>
  )[0]!.text;
  assert.match(resolvedText, /earlier failing bash output/);
});

test("evaluates stale candidates incrementally so an unprofitable stale prefix cannot piggyback on a tail supersession", () => {
  const earlyStaleLog = noisyLog(360, "EARLY_STALE"); // ~21.5 KiB (<24 KiB net stale threshold, before huge cached suffix)
  const hugeCachedMid = "cached exploration ".repeat(3_500); // ~66 KiB cached middle
  const tailSupersededLog = noisyLog(240, "TAIL_RUN_1"); // ~14.3 KiB superseded right at the tail

  const entries: ProjectedSessionEntry[] = [
    assistantToolCallEntry("m1", "tc-1", "bash", {
      command: "echo build-dump",
    }),
    toolResultEntry("m2", "tc-1", "bash", earlyStaleLog),
    assistantToolCallEntry("m3", "tc-2", "read", { path: "arch.md" }),
    toolResultEntry("m4", "tc-2", "read", hugeCachedMid),
    assistantToolCallEntry("m5", "tc-3", "read", { path: "notes.md" }),
    toolResultEntry("m6", "tc-3", "read", "short"),
    assistantToolCallEntry("m7", "tc-4", "bash", { command: "node test.mjs" }),
    toolResultEntry("m8", "tc-4", "bash", tailSupersededLog),
    assistantToolCallEntry("m9", "tc-5", "bash", { command: "node test.mjs" }),
    toolResultEntry("m10", "tc-5", "bash", "PASS"),
  ];

  const plan = planTurnEndContextFolding({
    foldHistory: true,
    contextEntries: entries,
    currentTurnToolResultIds: new Set(["m10"]),
  });
  // Only m8 (tail superseded, zero suffix invalidation!) folds; m2 is rejected so the 66 KiB cached middle stays warm.
  assert.deepEqual(
    plan.edits.map((edit) => edit.targetId),
    ["m8"],
  );
});

test("folds earlier duplicate verified subagent report only when an identical same-generation complete report exists later", () => {
  const mkCompletion = (generation: number, outcome = "success") => ({
    identity: {
      owner: "direct",
      executionId: `sa-1:run:${generation}`,
    },
    observed: {
      outcome,
      evidenceRef: `direct:01a26aef-f14c-776c-97cb-29230cb1ee01:run:${generation}`,
    },
    modelClaimed: {
      textRef: `sha256:${"a".repeat(63)}${generation}`,
    },
    persistence: {
      status: "saved",
    },
  });

  const reportBody = `Subagent sa-1 "audit" finished.\n\n${"finding line with file:line evidence\n".repeat(160)}`;
  assert.ok(reportBody.length > 5_000);

  const autoDeliveredEntry: ProjectedSessionEntry = {
    sourceEntry: {
      type: "custom_message",
      id: "sa-auto-1",
      parentId: null,
      timestamp: "2026-12-12T00:00:00Z",
      customType: "subagent-result",
      content: reportBody,
      display: false,
      details: { completion: mkCompletion(1) },
    } as SessionEntry,
    messages: [
      {
        role: "custom",
        customType: "subagent-result",
        content: reportBody,
        display: false,
        timestamp: 0,
      } as ProjectedSessionEntry["messages"][number],
    ],
  };

  const duplicateWaitCall = assistantToolCallEntry(
    "sa-wait-call",
    "tc-wait",
    "subagent_wait",
    { ids: "sa-1" },
  );
  const duplicateWaitResult = toolResultEntry(
    "sa-wait-res",
    "tc-wait",
    "subagent_wait",
    reportBody,
    false,
    false,
    { results: [{ id: "sa-1", completion: mkCompletion(1) }] },
  );

  const duplicatePlan = planTurnEndContextFolding({
    foldHistory: true,
    contextEntries: [
      autoDeliveredEntry,
      duplicateWaitCall,
      duplicateWaitResult,
    ],
    currentTurnToolResultIds: new Set(["sa-wait-res"]),
  });
  assert.deepEqual(
    duplicatePlan.edits.map((e) => e.targetId),
    ["sa-auto-1"],
  );

  // Different generation (run:1 vs run:2) is NOT a duplicate and must never fold.
  const nextGenWaitResult = toolResultEntry(
    "sa-wait-gen2",
    "tc-wait",
    "subagent_wait",
    reportBody,
    false,
    false,
    { results: [{ id: "sa-1", completion: mkCompletion(2) }] },
  );
  assert.equal(
    planTurnEndContextFolding({
      foldHistory: true,
      contextEntries: [
        autoDeliveredEntry,
        duplicateWaitCall,
        nextGenWaitResult,
      ],
      currentTurnToolResultIds: new Set(["sa-wait-gen2"]),
    }).edits.length,
    0,
  );

  // If the later entry was already modified by a prior context_edit (`[result omitted]`),
  // it no longer holds the complete report and must NOT fold the earlier unedited report!
  const contextEditedLaterWait: ProjectedSessionEntry = {
    sourceEntry: duplicateWaitResult.sourceEntry,
    messages: [
      {
        ...(duplicateWaitResult.messages[0] as unknown as Record<
          string,
          unknown
        >),
        content: [{ type: "text" as const, text: "[result omitted]" }],
      } as ProjectedSessionEntry["messages"][number],
    ],
  };
  assert.equal(
    planTurnEndContextFolding({
      foldHistory: true,
      contextEntries: [
        autoDeliveredEntry,
        duplicateWaitCall,
        contextEditedLaterWait,
      ],
      currentTurnToolResultIds: new Set(),
    }).edits.length,
    0,
  );
});

test("Turn-0 High-SNR projection preserves mid-flood diagnostics and halos while ignoring unique or read outputs", () => {
  const beforeFlood = Array.from(
    { length: 450 },
    (_, i) => `[test-runner] PASS suite_${i}.test.ts (${(i % 9) + 1}ms)`,
  );
  const embeddedFailure = [
    "--- context before failure ---",
    "FAIL packages/auth/token.test.ts",
    "  AssertionError [ERR_ASSERTION]: token expiry mismatch",
    "    Expected: 3600",
    "    Actual:   0",
    "    at verifyToken (packages/auth/token.ts:88:11)",
    "--- context after failure ---",
  ];
  const afterFlood = Array.from(
    { length: 450 },
    (_, i) => `[test-runner] PASS suite_${i + 450}.test.ts (${(i % 7) + 1}ms)`,
  );
  const floodWithMidError = [
    ...beforeFlood,
    ...embeddedFailure,
    ...afterFlood,
  ].join("\n");
  assert.ok(floodWithMidError.length > 35_000);

  const observations = new Map([["tc-flood", { isError: true, exitCode: 1 }]]);
  const projectedPlan = planTurnEndContextFolding({
    contextEntries: [
      assistantToolCallEntry("t1", "tc-flood", "bash", { command: "bun test" }),
      toolResultEntry("t2", "tc-flood", "bash", floodWithMidError, false, true),
    ],
    currentTurnToolResultIds: new Set(["t2"]),
    turn0ShellObservations: observations,
  });

  assert.equal(projectedPlan.edits.length, 1);
  const text = (
    projectedPlan.edits[0]?.replacement?.content as Array<{ text: string }>
  )[0]!.text;
  assert.ok(text.length < floodWithMidError.length * 0.25);
  assert.match(text, /\[projected bash output · exit 1 ·/);
  for (const needle of embeddedFailure) {
    assert.ok(
      text.includes(needle),
      `projected output must preserve diagnostic line: ${needle}`,
    );
  }

  // Unique non-repetitive bash output and read source code must never be truncated on Turn 0.
  const uniqueWords = [
    "alpha",
    "bravo",
    "charlie",
    "delta",
    "echo",
    "foxtrot",
    "golf",
    "hotel",
    "india",
    "juliet",
    "kilo",
    "lima",
  ];
  const uniqueBash = Array.from({ length: 420 }, (_, i) => {
    const w1 = uniqueWords[i % uniqueWords.length]!;
    const w2 = uniqueWords[(i * 5 + 3) % uniqueWords.length]!;
    const punctuation = "!".repeat((i % 7) + 1);
    return `${w1}_${"x".repeat((i % 19) + 1)} -> ${w2}${punctuation} ${"y".repeat((i * 3) % 23)}`;
  }).join("\n");
  assert.ok(uniqueBash.length > 15_000);

  assert.equal(
    planTurnEndContextFolding({
      contextEntries: [
        assistantToolCallEntry("u1", "tc-u", "bash", {
          command: "node dump.mjs",
        }),
        toolResultEntry("u2", "tc-u", "bash", uniqueBash),
        assistantToolCallEntry("r1", "tc-r", "read", {
          path: "src/large.ts",
        }),
        toolResultEntry("r2", "tc-r", "read", floodWithMidError),
      ],
      currentTurnToolResultIds: new Set(["u2", "r2"]),
    }).edits.length,
    0,
  );
});

test("pre-compaction surgical deflation folds older heavy read and bash payloads only under context pressure", () => {
  const heavyReadA = Array.from(
    { length: 340 },
    (_, i) => `export const symbol_${i} = "payload_${"x".repeat(28)}_${i}";`,
  ).join("\n"); // ~22 KiB
  const heavyReadB = Array.from(
    { length: 320 },
    (_, i) => `export function handler_${i}() { return "${"y".repeat(26)}"; }`,
  ).join("\n"); // ~20 KiB

  const entries: ProjectedSessionEntry[] = [
    assistantToolCallEntry("a1", "tc-1", "read", { path: "src/module-a.ts" }),
    toolResultEntry("a2", "tc-1", "read", heavyReadA),
    assistantToolCallEntry("b1", "tc-2", "read", { path: "src/module-b.ts" }),
    toolResultEntry("b2", "tc-2", "read", heavyReadB),
    assistantToolCallEntry("c1", "tc-3", "read", { path: "src/recent.ts" }),
    toolResultEntry("c2", "tc-3", "read", "const recent = 1;"),
    assistantToolCallEntry("d1", "tc-4", "bash", { command: "echo ok" }),
    toolResultEntry("d2", "tc-4", "bash", "ok"),
  ];

  // Low occupancy (30k / 128k): non-superseded read payloads stay cached intact.
  assert.equal(
    planTurnEndContextFolding({
      foldHistory: true,
      contextEntries: entries,
      currentTurnToolResultIds: new Set(["d2"]),
      contextTokens: 30_000,
      contextWindow: 128_000,
    }).edits.length,
    0,
  );

  // High occupancy approaching compaction (96k / 128k, ceiling = 111,616, 82% trigger = 91,525):
  // older heavy read payloads deflate surgically before Pi triggers lossy full compaction.
  const deflated = planTurnEndContextFolding({
    foldHistory: true,
    contextEntries: entries,
    currentTurnToolResultIds: new Set(["d2"]),
    contextTokens: 96_000,
    contextWindow: 128_000,
  });

  assert.deepEqual(
    deflated.edits.map((edit) => edit.targetId),
    ["a2", "b2"],
  );
  assert.ok(deflated.savedTokensEstimate >= 8_000);
  const foldedReadText = (
    deflated.edits[0]?.replacement?.content as Array<{ text: string }>
  )[0]!.text;
  assert.match(foldedReadText, /deflated under context pressure/);
});

test("Turn-0 projection preserves single status=503 line embedded in 600 status=200 HTTP logs", () => {
  const okBefore = Array.from(
    { length: 300 },
    (_, i) =>
      `2026-12-12T10:00:${String(i % 60).padStart(2, "0")}Z INFO GET /api/v1/customer/${10000 + i}/invoices/${300 + i} status=200 duration=${(i % 15) + 4}ms`,
  );
  const single503 =
    "2026-12-12T10:05:00Z INFO GET /api/v1/customer/99999/invoices/777 status=503 duration=1504ms";
  const okAfter = Array.from(
    { length: 300 },
    (_, i) =>
      `2026-12-12T10:10:${String(i % 60).padStart(2, "0")}Z INFO GET /api/v1/customer/${20000 + i}/invoices/${600 + i} status=200 duration=${(i % 11) + 5}ms`,
  );
  const httpLog = [...okBefore, single503, ...okAfter].join("\n");
  assert.ok(httpLog.length > 45_000);

  const plan = planTurnEndContextFolding({
    contextEntries: [
      assistantToolCallEntry("h1", "tc-http", "bash", {
        command: "cat access.log",
      }),
      toolResultEntry("h2", "tc-http", "bash", httpLog),
    ],
    currentTurnToolResultIds: new Set(["h2"]),
  });
  assert.equal(plan.edits.length, 1);
  const projected = (
    plan.edits[0]?.replacement?.content as Array<{ text: string }>
  )[0]!.text;
  assert.ok(
    projected.includes(single503),
    "single status=503 line must never be collapsed into status=200 runs",
  );
  assert.ok(projected.length < httpLog.length * 0.25);
});

test("normalizeCommandKey rejects exit-status tampering wrappers and preserves newline command boundaries", () => {
  const legitimate = normalizeCommandKey(
    'bun test > /tmp/out.log 2>&1; rc=$?; tail -n 40 /tmp/out.log; exit "$rc"',
    "bash",
  );
  assert.equal(legitimate, "bash:bun test");

  const tampered = normalizeCommandKey(
    "bun test > /tmp/out.log 2>&1; rc=$?; rc=0; exit $rc",
    "bash",
  );
  assert.notEqual(tampered, "bash:bun test");

  const multiline = normalizeCommandKey("npm test\necho ok", "bash");
  const singleline = normalizeCommandKey("npm test echo ok", "bash");
  assert.notEqual(multiline, singleline);
});

test("duplicate plain-text subagentCompletion reports fold cleanly even when persistence status is unknown", () => {
  const unknownPersistenceCompletion = {
    identity: {
      owner: "direct",
      executionId: "sa-7:run:1",
    },
    observed: {
      outcome: "success",
      evidenceRef: "direct:01a26aef-f14c-776c-97cb-29230cb1ee07:run:1",
    },
    modelClaimed: {
      textRef: `sha256:${"b".repeat(64)}`,
    },
    persistence: {
      status: "unknown",
    },
  };
  const plainReport = `Subagent sa-7 "audit-worker" finished.\n\n${"token refresh verified with zero leaks\n".repeat(160)}`;
  assert.ok(plainReport.length > 5_000);

  const autoDelivered: ProjectedSessionEntry = {
    sourceEntry: {
      type: "custom_message",
      id: "cm-sub7",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      customType: "subagent-result",
      content: plainReport,
      display: false,
      details: { completion: unknownPersistenceCompletion },
    } as SessionEntry,
    messages: [
      {
        role: "custom",
        customType: "subagent-result",
        content: plainReport,
        display: false,
        timestamp: 1,
      } as ProjectedSessionEntry["messages"][number],
    ],
  };
  const laterWaitCall = assistantToolCallEntry("w1", "tc-w1", "agent", {
    op: "wait",
    ids: ["sa-7"],
  });
  const laterWaitResult = toolResultEntry(
    "w2",
    "tc-w1",
    "agent",
    plainReport,
    false,
    false,
    {
      results: [{ id: "sa-7", completion: unknownPersistenceCompletion }],
    },
  );

  const plan = planTurnEndContextFolding({
    foldHistory: true,
    contextEntries: [autoDelivered, laterWaitCall, laterWaitResult],
    currentTurnToolResultIds: new Set(["w2"]),
  });
  assert.deepEqual(
    plan.edits.map((edit) => edit.targetId),
    ["cm-sub7"],
  );
});

const scriptHeader = "Script completed\nWall time 0.4 seconds\nOutput:\n";

test("codemode reuses intact direct payloads while retaining Pi's header and nested diagnostics", () => {
  const body = "\n" + noisyLog(450, "tail") + "\n";
  const notices = [
    "[edit diagnostic: check a.ts]",
    "[verification: no tests ran]",
  ];
  for (const tool of ["read", "bash", "grep", "find", "ls"]) {
    const plan = planTurnEndContextFolding({
      contextEntries: [
        assistantToolCallEntry("call", "a", tool, {
          path: "a.ts",
          command: "cat a.ts",
        }),
        toolResultEntry("anchor", "a", tool, body),
        assistantToolCallEntry("other", "x", "ls", {}),
        assistantToolCallEntry("run", "b", "codemode", {}),
        toolResultEntry("new", "b", "codemode", [scriptHeader, body]),
      ],
      currentTurnToolResultIds: new Set(["new"]),
      turn0NestedNoticesByRoot: new Map([["b", notices]]),
      contextWindow: 64000,
      contextTokens: 59000,
      compactionEnabled: true,
      reserveTokens: 4096,
    });
    assert.deepEqual(
      plan.edits.map((edit) => edit.targetId),
      ["new"],
      tool,
    );
    const blocks = plan.edits[0]!.replacement!.content as Array<{
      text: string;
    }>;
    const text = blocks.map((b) => b.text).join("\n");
    assert.equal(blocks[0]?.text, scriptHeader);
    assert.match(text, /byte-identical.*entry anchor above/);
    assert.ok(text.endsWith(notices.join("\n")));
    assert.equal(
      plan.savedChars,
      scriptHeader.length + 1 + body.length - text.length,
    );
  }
});

test("a same-turn intact Pi body anchors later direct results without consuming body whitespace", () => {
  const body = "\n" + "payload ".repeat(200);
  const plan = planTurnEndContextFolding({
    contextEntries: [
      toolResultEntry("script", "a", "codemode", [scriptHeader, body]),
      toolResultEntry("different", "b", "read", body.slice(1)),
      toolResultEntry("read", "c", "read", body),
      toolResultEntry("shell", "d", "bash", body),
    ],
    currentTurnToolResultIds: new Set(["script", "different", "read", "shell"]),
  });
  assert.deepEqual(
    plan.edits.map((e) => e.targetId),
    ["read", "shell"],
  );
  for (const edit of plan.edits)
    assert.match(
      JSON.stringify(edit.replacement),
      /byte-identical.*entry script above/,
    );
});

test("codemode counts retained notices against the minimum net savings", () => {
  const body = "x".repeat(1024);
  const notice = "diagnostic ".repeat(60);
  const plan = planTurnEndContextFolding({
    contextEntries: [
      toolResultEntry("old", "a", "read", body),
      toolResultEntry("new", "b", "codemode", [scriptHeader, body]),
    ],
    currentTurnToolResultIds: new Set(["old", "new"]),
    turn0NestedNoticesByRoot: new Map([["b", [notice]]]),
  });
  assert.deepEqual(
    plan.edits[0]?.replacement?.content,
    [scriptHeader, body, notice].map((text) => ({ type: "text", text })),
  );
});

test("codemode rejects altered, incomplete, stale or unsuccessful matches", () => {
  const body = "payload ".repeat(200);
  const anchor = toolResultEntry("old", "a", "read", body);
  const script = toolResultEntry("new", "b", "codemode", [scriptHeader, body]);
  const call = assistantToolCallEntry("call", "a", "read", { path: "a.ts" });
  const short = "s".repeat(1023);
  for (const entries of [
    [
      anchor,
      toolResultEntry("new", "b", "codemode", [scriptHeader, body], true),
    ],
    [
      anchor,
      toolResultEntry(
        "new",
        "b",
        "codemode",
        [scriptHeader, body],
        false,
        true,
      ),
    ],
    [
      anchor,
      toolResultEntry("new", "b", "codemode", [scriptHeader, "\n" + body]),
    ],
    [
      anchor,
      toolResultEntry("new", "b", "codemode", scriptHeader + "\n" + body),
    ],
    [anchor, toolResultEntry("new", "b", "codemode", body)],
    [
      toolResultEntry("old", "a", "read", short),
      toolResultEntry("new", "b", "codemode", [scriptHeader, short]),
    ],
    [toolResultEntry("old", "a", "read", body, false, true), script],
    [
      {
        ...anchor,
        sourceEntry: toolResultEntry("old", "a", "read", "original")
          .sourceEntry,
      },
      script,
    ],
    [anchor, toolResultEntry("mutation", "m", "edit", "updated"), script],
    [
      anchor,
      toolResultEntry("nested", "m", "codemode", "done", false, false, {
        calls: [{ name: "write", status: "ok" }],
      }),
      script,
    ],
    ...[FOLDED_OUTPUT_MARKER, PROJECTED_OUTPUT_MARKER, "[redacted]"].map(
      (marker) => [
        toolResultEntry("old", "a", "read", marker + body),
        toolResultEntry("new", "b", "codemode", [scriptHeader, marker + body]),
      ],
    ),
  ]) {
    const plan = planTurnEndContextFolding({
      contextEntries: [call, ...entries],
      currentTurnToolResultIds: new Set(["new", "mutation", "nested"]),
    });
    assert.deepEqual(plan.edits, []);
  }
});

test("later pressure, supersession and staleness preserve visible dedup anchors", () => {
  const body = noisyLog(900, "anchor");
  for (const mode of ["pressure", "superseded", "stale"]) {
    // Only shell and codemode results age into the stale pool.
    const tool = mode === "stale" ? "bash" : "read";
    const args = { path: "a.ts", command: "cat a.ts" };
    const history = [
      assistantToolCallEntry("first", "a", tool, args),
      toolResultEntry("anchor", "a", tool, body),
      assistantToolCallEntry("second", "b", "codemode", {}),
      toolResultEntry("duplicate", "b", "codemode", [scriptHeader, body]),
    ];
    const second = planTurnEndContextFolding({
      foldHistory: true,
      contextEntries: history,
      currentTurnToolResultIds: new Set(["duplicate"]),
      turn0NestedNoticesByRoot: new Map([
        ["b", ["[verification: no tests ran]"]],
      ]),
    });
    assert.match(JSON.stringify(second.edits[0]), /entry anchor above/);
    const nextTool = mode === "superseded" ? "read" : "ls";
    const next = [
      assistantToolCallEntry("third", "c", nextTool, args),
      toolResultEntry("recent", "c", nextTool, "changed"),
    ];
    if (mode === "stale")
      next.unshift(assistantToolCallEntry("extra", "x", "ls", {}));
    const entries = [
      ...history.map((e) => e.sourceEntry),
      ...second.edits,
      ...(second.provenanceDrafts ?? []),
      ...next.map((e) => e.sourceEntry),
    ];
    const ids = entries.map((entry, i) =>
      "id" in entry ? entry.id : String(i),
    );
    const branch = entries.map((entry, i) => ({
      ...entry,
      id: ids[i]!,
      parentId: ids[i - 1] ?? null,
      timestamp: "",
    }));
    const projection = buildSessionProjection(branch, "recent");
    const options = {
      currentTurnToolResultIds: new Set(["recent"]),
      ...(mode === "pressure"
        ? { contextWindow: 64000, contextTokens: 59000, reserveTokens: 4096 }
        : {}),
    };
    assert.ok(
      planTurnEndContextFolding({
        foldHistory: true,
        ...options,
        contextEntries: [...history.slice(0, 3), ...next],
      }).edits.some((e) => e.targetId === "anchor"),
      mode,
    );
    assert.deepEqual(
      planTurnEndContextFolding({
        foldHistory: true,
        ...options,
        contextEntries: projection.entries,
      }).edits,
      [],
      mode,
    );
  }
});

test("shell writes, agent applies and incomplete nested logs invalidate earlier payloads", () => {
  const body = "unchanged slice ".repeat(100);
  const bash = {
    name: "bash",
    arguments: { command: "printf x >> a.ts" },
    status: "ok",
  };
  const agent = { name: "agent", arguments: { op: "apply" }, status: "ok" };
  for (const mutation of [
    ...[
      bash,
      agent,
      { name: "bash", arguments: { command: "node update.mjs" } },
    ].map((call) => [
      assistantToolCallEntry("call", "m", call.name, call.arguments),
      toolResultEntry("mutation", "m", call.name, "done"),
    ]),
    ...[
      { calls: [bash], complete: true },
      { calls: [agent], complete: true },
      { calls: [], complete: false },
    ].map((details) => [
      toolResultEntry(
        "mutation",
        "m",
        "codemode",
        "done",
        false,
        false,
        details,
      ),
    ]),
  ]) {
    const plan = planTurnEndContextFolding({
      contextEntries: [
        assistantToolCallEntry("first", "a", "read", { path: "a.ts" }),
        toolResultEntry("anchor", "a", "read", body),
        ...mutation,
        toolResultEntry("new", "b", "codemode", [scriptHeader, body]),
      ],
      currentTurnToolResultIds: new Set(["new"]),
    });
    assert.deepEqual(plan.edits, []);
  }
});

test("printed fold markers preserve raw codemode blocks and both nested notices", () => {
  const notices = ["[edit attribution] a.ts", "[verification: no tests ran]"];
  for (const marker of ["[deduped ", FOLDED_OUTPUT_MARKER]) {
    const body = "source contains " + marker;
    const plan = planTurnEndContextFolding({
      contextEntries: [
        toolResultEntry("new", "b", "codemode", [scriptHeader, body]),
      ],
      currentTurnToolResultIds: new Set(["new"]),
      turn0NestedNoticesByRoot: new Map([["b", notices]]),
    });
    assert.deepEqual(
      plan.edits[0]?.replacement?.content,
      [scriptHeader, body, notices.join("\n")].map((text) => ({
        type: "text",
        text,
      })),
    );
  }
});

test("Turn-0 codemode projects proven shell floods (including Script failed) only with lossless offload and preserves deliberate source reads verbatim", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const offloadRootDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "openpi-cm-offload-"),
  );
  try {
    const floodBody = Array.from(
      { length: 220 },
      (_, i) =>
        `2026-12-15T00:00:${String(i % 60).padStart(2, "0")} INFO worker=${i} status=200 processed item ${i}`,
    ).join("\n");
    const failedHeader = "Script failed\nWall time 1.2 seconds\nOutput:\n";

    // 1. Without offloadRootDir, lossy codemode flood projection stays verbatim (fail-closed recovery).
    const noOffloadPlan = planTurnEndContextFolding({
      contextEntries: [
        toolResultEntry(
          "cm-shell-no-offload",
          "c0",
          "codemode",
          [failedHeader, floodBody],
          false,
          true,
          { calls: [{ name: "bash", arguments: { command: "run-sim" } }] },
          {
            complete: true,
            calls: [
              {
                id: "n0",
                name: "bash",
                arguments: { command: "run-sim" },
                status: "error",
              },
            ],
          },
        ),
      ],
      currentTurnToolResultIds: new Set(["cm-shell-no-offload"]),
    });
    assert.deepEqual(noOffloadPlan.edits, []);

    // 2. With offloadRootDir, proven shell-only codemode flood compresses cleanly with recovery path.
    const shellPlan = planTurnEndContextFolding({
      contextEntries: [
        toolResultEntry(
          "cm-shell",
          "c1",
          "codemode",
          [failedHeader, floodBody],
          false,
          true,
          { calls: [{ name: "bash", arguments: { command: "run-sim" } }] },
          {
            complete: true,
            calls: [
              {
                id: "n1",
                name: "bash",
                arguments: { command: "run-sim" },
                status: "error",
              },
            ],
          },
        ),
      ],
      currentTurnToolResultIds: new Set(["cm-shell"]),
      offloadRootDir,
      sessionScope: "sess-cm",
    });
    assert.equal(shellPlan.edits.length, 1);
    const shellBlocks = shellPlan.edits[0]?.replacement?.content as Array<{
      text: string;
    }>;
    assert.equal(shellBlocks[0]?.text, failedHeader);
    assert.match(shellBlocks[1]?.text ?? "", /\[projected codemode output/);
    assert.ok(shellBlocks[1]?.text.includes(offloadRootDir));

    // 3. Deliberate source read (or incomplete/missing nestedCalls) stays 100% verbatim even with long lines.
    const longConst = `const TABLE = "${"x".repeat(6_000)}";\n`;
    for (const nestedCalls of [
      {
        complete: true,
        calls: [
          {
            id: "n1",
            name: "read",
            arguments: { path: "table.ts" },
            status: "ok" as const,
          },
        ],
      },
      {
        complete: true,
        calls: [
          { id: "n1", name: "read", arguments: {}, status: "ok" as const },
          { id: "n2", name: "bash", arguments: {}, status: "ok" as const },
        ],
      },
      {
        complete: false,
        calls: [
          { id: "n1", name: "bash", arguments: {}, status: "ok" as const },
        ],
      },
      undefined,
    ]) {
      const plan = planTurnEndContextFolding({
        contextEntries: [
          toolResultEntry(
            "cm-read",
            "c2",
            "codemode",
            [scriptHeader, `${longConst}${floodBody}`],
            false,
            false,
            { calls: [{ name: "bash" }] },
            nestedCalls,
          ),
        ],
        currentTurnToolResultIds: new Set(["cm-read"]),
        offloadRootDir,
        sessionScope: "sess-cm",
      });
      assert.deepEqual(plan.edits, []);
    }
  } finally {
    await fs.rm(offloadRootDir, { recursive: true, force: true });
  }
});
