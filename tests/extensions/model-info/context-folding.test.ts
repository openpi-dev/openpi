import assert from "node:assert/strict";
import test from "node:test";
import type { JsonValue } from "@earendil-works/pi-ai";
import type {
  ProjectedSessionEntry,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  FOLDED_OUTPUT_MARKER,
  normalizeCommandKey,
  planTurnEndContextFolding,
} from "../../../extensions/model-info/context-folding.ts";

function assistantToolCallEntry(
  entryId: string,
  toolCallId: string,
  toolName: string,
  args: Record<string, string>,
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
  text: string,
  extraImage = false,
  isError = false,
  details?: JsonValue,
): ProjectedSessionEntry {
  const content = extraImage
    ? [
        { type: "text" as const, text },
        { type: "image" as const, data: "AAAA", mimeType: "image/png" },
      ]
    : [{ type: "text" as const, text }];
  const message = {
    role: "toolResult" as const,
    toolCallId,
    toolName,
    content,
    isError,
    ...(details ? { details } : {}),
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

test("folds earlier large bash output when superseded by a fresh run of the same command, keeping current turn intact", () => {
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

  const plan = planTurnEndContextFolding({
    contextEntries: entries,
    currentTurnToolResultIds: new Set(["e6"]),
  });

  assert.equal(plan.edits.length, 1);
  assert.equal(plan.edits[0]?.targetId, "e2");
  assert.ok(plan.savedChars > 18_000);
  const replacementText = (
    plan.edits[0]?.replacement?.content as Array<{ text: string }>
  )[0]!.text;
  assert.ok(replacementText.includes(FOLDED_OUTPUT_MARKER));
  assert.ok(replacementText.includes("FIRST_FAILURE"));
  assert.ok(replacementText.includes("[chunk-0]"));
  assert.equal(
    normalizeCommandKey("node scripts/build-and-test.mjs"),
    normalizeCommandKey(
      'node scripts/build-and-test.mjs > /tmp/out.log 2>&1; status=$?; tail -5 /tmp/out.log; exit "$status"',
    ),
  );
});

test("refuses to fold when cached suffix makes cache invalidation unprofitable or when output includes images", () => {
  const firstRunLog = noisyLog(320, "EARLY_RUN"); // ~19KB
  const hugeCachedConversation = "cached reasoning ".repeat(3_500); // ~59KB suffix

  const unprofitable: ProjectedSessionEntry[] = [
    assistantToolCallEntry("e1", "tc-1", "bash", { command: "npm test" }),
    toolResultEntry("e2", "tc-1", "bash", firstRunLog),
    assistantToolCallEntry("e3", "tc-2", "read", { path: "big.md" }),
    toolResultEntry("e4", "tc-2", "read", hugeCachedConversation),
    assistantToolCallEntry("e5", "tc-3", "bash", { command: "npm test" }),
    toolResultEntry("e6", "tc-3", "bash", firstRunLog),
  ];

  assert.equal(
    planTurnEndContextFolding({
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
