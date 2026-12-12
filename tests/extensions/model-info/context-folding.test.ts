import assert from "node:assert/strict";
import test from "node:test";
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
    isError: false,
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
