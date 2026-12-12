import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { JsonValue } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  ProjectedSessionEntry,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  BRANCH_LESSONS_ENTRY_TYPE,
  BRANCH_LESSONS_OPEN_TAG,
  buildBranchLessons,
} from "../../../extensions/model-info/compaction-ledger.ts";
import {
  classifySourceSyntax,
  EDIT_CHAIN_DRIFT_MARKER,
  POST_EDIT_SYNTAX_MARKER,
} from "../../../extensions/model-info/edit-diagnostics.ts";
import modelInfo from "../../../extensions/model-info/index.ts";

const TS = "2026-12-13T00:00:00.000Z";

function assistantCallEntry(
  id: string,
  parentId: string | null,
  toolCallId: string,
  toolName: string,
  args: Record<string, JsonValue>,
): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: TS,
    message: {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: toolCallId,
          name: toolName,
          arguments: args,
        },
      ],
      api: "openai-responses",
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
      stopReason: "toolUse",
      timestamp: 0,
    },
  } as SessionEntry;
}

function toolResultEntry(
  id: string,
  parentId: string | null,
  toolCallId: string,
  toolName: string,
  text: string,
  isError = false,
  details?: Record<string, unknown>,
): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: TS,
    message: {
      role: "toolResult",
      toolCallId,
      toolName,
      content: [{ type: "text", text }],
      isError,
      ...(details ? { details } : {}),
      timestamp: 0,
    },
  } as SessionEntry;
}

function toProjected(entry: SessionEntry): ProjectedSessionEntry {
  const msg = (entry as Extract<SessionEntry, { type: "message" }>).message;
  return {
    sourceEntry: entry,
    messages: [msg],
  };
}

function createHarness(
  cwd: string,
  branchesByLeaf: Map<string, SessionEntry[]>,
  activeLeafRef: { current: string },
) {
  const handlers = new Map<
    string,
    Array<(event: unknown, ctx: ExtensionContext) => unknown>
  >();
  const appended: Array<{ customType: string; data: unknown }> = [];

  const pi = {
    on(name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    appendEntry(customType: string, data: unknown) {
      appended.push({ customType, data });
      const active = branchesByLeaf.get(activeLeafRef.current);
      if (active) {
        const last = active.at(-1);
        active.push({
          type: "custom",
          id: `custom-${appended.length}`,
          parentId: last?.id ?? null,
          timestamp: TS,
          customType,
          data,
        } as SessionEntry);
      }
    },
    getActiveTools: () => ["read", "edit", "write", "bash", "agent"],
    events: {
      on: () => () => {},
      emit: () => {},
    },
  } as unknown as ExtensionAPI;

  modelInfo(pi);

  const ctx = {
    cwd,
    model: {
      provider: "openai-codex",
      id: "gpt-6.1-terra",
      contextWindow: 400_000,
    },
    getContextUsage: () => ({ tokens: 8_000, contextWindow: 400_000 }),
    sessionManager: {
      getSessionId: () => "sess-wave-c",
      getLeafId: () => activeLeafRef.current,
      getBranch: (leafId?: string) =>
        branchesByLeaf.get(leafId ?? activeLeafRef.current) ?? [],
      getEntry: (id: string) => {
        for (const list of branchesByLeaf.values()) {
          const found = list.find((e) => e.id === id);
          if (found) return found;
        }
        return undefined;
      },
    },
  } as unknown as ExtensionContext;

  const emit = (name: string, event: unknown) => {
    let lastResult: unknown;
    for (const fn of handlers.get(name) ?? []) {
      const res = fn(event, ctx);
      if (res !== undefined) lastResult = res;
    }
    return lastResult;
  };

  return { emit, appended, ctx };
}

test("branch-lessons preserves abandoned-branch disk mutations and failing/zero-test checks across /tree while redacting omitted entries and staying silent on clean or aborted switches", () => {
  const rootEntry: SessionEntry = {
    type: "message",
    id: "u0",
    parentId: null,
    timestamp: TS,
    message: {
      role: "user",
      content: [{ type: "text", text: "Fix router" }],
      timestamp: 0,
    },
  } as SessionEntry;

  const a1 = assistantCallEntry("a1", "u0", "tc-edit-1", "edit", {
    path: "src/router.ts",
  });
  const r1 = toolResultEntry(
    "r1",
    "a1",
    "tc-edit-1",
    "edit",
    "Successfully replaced text in src/router.ts.",
    false,
  );
  const a2 = assistantCallEntry("a2", "r1", "tc-test-1", "bash", {
    command: "bun test tests/router.test.ts",
  });
  const r2 = toolResultEntry(
    "r2",
    "a2",
    "tc-test-1",
    "bash",
    "AssertionError: expected status 200 to equal 401\n1 fail",
    true,
    { exitCode: 1 },
  );
  const a3 = assistantCallEntry("a3", "r2", "tc-zero-1", "bash", {
    command: "node --test --test-name-pattern=NONEXISTENT tests/router.test.ts",
  });
  const r3 = toolResultEntry(
    "r3",
    "a3",
    "tc-zero-1",
    "bash",
    "TAP version 13\n# Subtest: tests/router.test.ts\n    1..0\nok 1 - tests/router.test.ts\n1..1\n# tests 1\n# pass 1\n# fail 0",
    false,
    { exitCode: 0 },
  );
  const a4 = assistantCallEntry("a4", "r3", "tc-edit-fail", "edit", {
    path: "src/auth.ts",
  });
  const r4 = toolResultEntry(
    "r4",
    "a4",
    "tc-edit-fail",
    "edit",
    "Error: Could not find exact oldText in src/auth.ts",
    true,
  );

  const abandonedEntries = [a1, r1, a2, r2, a3, r3, a4, r4];
  const fullAbandoned = [rootEntry, ...abandonedEntries];

  // 1. Aborted session_before_tree must NOT persist branch lessons even if session_tree later fires.
  const branches = new Map<string, SessionEntry[]>([
    ["r4", [...fullAbandoned]],
    ["u0", [rootEntry]],
  ]);
  const activeLeaf = { current: "r4" };
  const harness = createHarness("/repo", branches, activeLeaf);

  const abortController = new AbortController();
  harness.emit("session_before_tree", {
    preparation: {
      targetId: "u0",
      oldLeafId: "r4",
      commonAncestorId: "u0",
      entriesToSummarize: abandonedEntries,
      userWantsSummary: true,
    },
    signal: abortController.signal,
  });
  abortController.abort();
  activeLeaf.current = "u0";
  harness.emit("session_tree", {
    oldLeafId: "r4",
    newLeafId: "u0",
    summaryEntry: {
      type: "branch_summary",
      id: "bs-aborted",
      parentId: "u0",
      timestamp: TS,
      fromId: "r4",
      summary: "LLM summary after abort",
    },
  });
  assert.equal(harness.appended.length, 0);

  // 2. Clean read-only branch produces 0 bytes of <branch-lessons>.
  const cleanReadCall = assistantCallEntry("ar1", "u0", "tc-read", "read", {
    path: "src/router.ts",
  });
  const cleanReadRes = toolResultEntry(
    "rr1",
    "ar1",
    "tc-read",
    "read",
    "export const ok = true;",
    false,
  );
  assert.equal(
    buildBranchLessons({
      abandonedEntries: [cleanReadCall, cleanReadRes],
      cwd: "/repo",
    }).xml,
    "",
  );

  // 3. Committed /tree navigation with summary persists <branch-lessons> and injects into branchSummary.
  activeLeaf.current = "r4";
  harness.emit("session_before_tree", {
    preparation: {
      targetId: "u0",
      oldLeafId: "r4",
      commonAncestorId: "u0",
      entriesToSummarize: abandonedEntries,
      userWantsSummary: true,
    },
    signal: new AbortController().signal,
  });

  const summaryEntry: Extract<SessionEntry, { type: "branch_summary" }> = {
    type: "branch_summary",
    id: "bs-1",
    parentId: "u0",
    timestamp: TS,
    fromId: "r4",
    summary:
      "Explored a router middleware approach that broke auth status codes.",
  };
  branches.set("bs-1", [rootEntry, summaryEntry]);
  activeLeaf.current = "bs-1";

  harness.emit("session_tree", {
    oldLeafId: "r4",
    newLeafId: "bs-1",
    summaryEntry,
    fromExtension: false,
  });

  assert.equal(harness.appended.length, 1);
  assert.equal(harness.appended[0]?.customType, BRANCH_LESSONS_ENTRY_TYPE);

  const injected = harness.emit("context_with_system", {
    messages: [
      {
        role: "branchSummary",
        summary: summaryEntry.summary,
        fromId: "r4",
        timestamp: 0,
      },
    ],
  }) as { messages: Array<{ role: string; summary: string }> } | undefined;

  assert.ok(injected);
  const renderedSummary = injected.messages[0]!.summary;
  assert.ok(renderedSummary.includes(BRANCH_LESSONS_OPEN_TAG));
  assert.match(
    renderedSummary,
    /disk_edits_still_on_worktree: src\/router\.ts/,
  );
  assert.match(
    renderedSummary,
    /failed_check: `bun test tests\/router\.test\.ts` -> FAIL \(AssertionError: expected status 200 to equal 401\)/,
  );
  assert.match(renderedSummary, /ZERO-TESTS/);
  assert.match(renderedSummary, /tool_error: edit\(src\/auth\.ts\) failed/);
  assert.ok(renderedSummary.includes("[branch-state-notice]"));

  // 4. Omitted / externally redacted entries mask paths and failure lines as [redacted].
  const omitEdit: SessionEntry = {
    type: "context_edit",
    id: "ce-omit-r1",
    parentId: "r4",
    timestamp: TS,
    targetId: "r1",
    replacement: null,
  } as SessionEntry;
  const omitFail: SessionEntry = {
    type: "context_edit",
    id: "ce-omit-r4",
    parentId: "ce-omit-r1",
    timestamp: TS,
    targetId: "r4",
    replacement: null,
  } as SessionEntry;
  const redacted = buildBranchLessons({
    abandonedEntries,
    fullAbandonedBranch: [...fullAbandoned, omitEdit, omitFail],
    cwd: "/repo",
  });
  assert.ok(!redacted.xml.includes("src/router.ts"));
  assert.ok(!redacted.xml.includes("src/auth.ts"));
  assert.match(redacted.xml, /disk_edits_still_on_worktree: \[redacted\]/);
  assert.match(redacted.xml, /edit\(\[redacted\]\) failed: \[redacted\]/);
});

test("post-edit turn-end sensor catches valid->broken syntax regressions quietly without TS enum/JSX false alarms and tracks edit-chain line drift until full read", async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "openpi-wave-c-edit-"),
  );
  const warnings: string[] = [];
  const onWarning = (w: Error) => {
    warnings.push(`${w.name}: ${w.message}`);
  };
  process.on("warning", onWarning);

  try {
    // 1. Direct classifier boundaries: TS enum is valid; JSX/tsconfig are unsupported; zero ExperimentalWarnings.
    assert.deepEqual(
      classifySourceSyntax(
        "src/mode.ts",
        'export enum RunMode {\n  Fast = "fast",\n  Deep = "deep",\n}\nexport const pick = (m: RunMode): string => m;\n',
      ),
      { kind: "valid" },
    );
    assert.deepEqual(
      classifySourceSyntax(
        "src/view.tsx",
        "export function View() { return <div>Hello</div>; }\n",
      ),
      { kind: "unsupported" },
    );
    assert.deepEqual(
      classifySourceSyntax(
        "tsconfig.json",
        '{\n  // JSONC comment allowed in tsconfig\n  "compilerOptions": { "strict": true, }\n}\n',
      ),
      { kind: "unsupported" },
    );
    assert.equal(
      classifySourceSyntax("pkg.json", '{\n  "name": "x",\n}\n').kind,
      "syntax_error",
    );

    const activeLeaf = { current: "leaf" };
    const branches = new Map<string, SessionEntry[]>([["leaf", []]]);
    const harness = createHarness(tmpDir, branches, activeLeaf);

    // 2. Syntax regression (`valid` -> `syntax_error`) on `.ts` emits Turn-0 diagnostic with line snippet.
    const tsRel = "src/service.ts";
    const tsAbs = path.join(tmpDir, tsRel);
    await fs.mkdir(path.dirname(tsAbs), { recursive: true });
    await fs.writeFile(
      tsAbs,
      [
        "export interface Config {",
        "  retries: number;",
        "}",
        "export function runService(cfg: Config): number {",
        "  return cfg.retries + 1;",
        "}",
      ].join("\n"),
      "utf8",
    );

    harness.emit("tool_call", {
      toolCallId: "tc-break-ts",
      toolName: "edit",
      input: { path: tsRel },
    });
    // Simulate edit introducing an unclosed paren/brace on line 4.
    await fs.writeFile(
      tsAbs,
      [
        "export interface Config {",
        "  retries: number;",
        "}",
        "export function runService(cfg: Config {",
        "  return cfg.retries + 1;",
        "}",
      ].join("\n"),
      "utf8",
    );
    harness.emit("tool_result", {
      toolCallId: "tc-break-ts",
      toolName: "edit",
      input: { path: tsRel },
      content: [{ type: "text", text: `Successfully edited ${tsRel}.` }],
      isError: false,
      details: {
        patch:
          "@@ -4,1 +4,1 @@\n-export function runService(cfg: Config): number {\n+export function runService(cfg: Config {",
      },
    });

    const callEntry1 = assistantCallEntry("c1", null, "tc-break-ts", "edit", {
      path: tsRel,
    });
    const resEntry1 = toolResultEntry(
      "tr1",
      "c1",
      "tc-break-ts",
      "edit",
      `Successfully edited ${tsRel}.`,
      false,
    );
    const turn1 = harness.emit("turn_end", {
      outcome: "completed",
      turnIndex: 1,
      toolResults: [{ role: "toolResult", toolCallId: "tc-break-ts" }],
      toolResultEntryIds: ["tr1"],
      entries: [],
      context: {
        contextEntries: [toProjected(callEntry1), toProjected(resEntry1)],
      },
    }) as
      | {
          entries: Array<{
            type: string;
            targetId?: string;
            replacement?: { content: Array<{ text: string }> };
          }>;
        }
      | undefined;

    assert.ok(turn1);
    const syntaxEdit = turn1.entries.find(
      (e) => e.type === "context_edit" && e.targetId === "tr1",
    );
    assert.ok(syntaxEdit);
    const syntaxText = syntaxEdit.replacement!.content[0]!.text;
    assert.ok(syntaxText.includes(POST_EDIT_SYNTAX_MARKER));
    assert.match(syntaxText, /src\/service\.ts at L4/);
    assert.match(syntaxText, /runService\(cfg: Config \{/);

    // 3. Pre-broken file edited and still broken (`syntax_error` -> `syntax_error`) emits ZERO diagnostics.
    harness.emit("tool_call", {
      toolCallId: "tc-still-broken",
      toolName: "edit",
      input: { path: tsRel },
    });
    harness.emit("tool_result", {
      toolCallId: "tc-still-broken",
      toolName: "edit",
      input: { path: tsRel },
      content: [{ type: "text", text: `Successfully edited ${tsRel}.` }],
      isError: false,
      details: {
        patch:
          "@@ -5,1 +5,1 @@\n-  return cfg.retries + 1;\n+  return cfg.retries + 2;",
      },
    });
    const resBroken2 = toolResultEntry(
      "tr2",
      "c1",
      "tc-still-broken",
      "edit",
      `Successfully edited ${tsRel}.`,
      false,
    );
    const turn2 = harness.emit("turn_end", {
      outcome: "completed",
      turnIndex: 2,
      toolResults: [{ role: "toolResult", toolCallId: "tc-still-broken" }],
      toolResultEntryIds: ["tr2"],
      entries: [],
      context: {
        contextEntries: [toProjected(resBroken2)],
      },
    });
    assert.equal(turn2, undefined);

    // 4. Same-turn break + fix (`valid` -> broken in edit A -> `valid` in edit B) emits ZERO syntax regression!
    const mjsRel = "src/calc.mjs";
    const mjsAbs = path.join(tmpDir, mjsRel);
    const initialLines = Array.from(
      { length: 30 },
      (_, idx) => `export const v${idx + 1} = ${idx + 1};`,
    );
    await fs.writeFile(mjsAbs, initialLines.join("\n"), "utf8");

    harness.emit("tool_call", {
      toolCallId: "tc-mjs-1",
      toolName: "edit",
      input: { path: mjsRel },
    });
    await fs.writeFile(
      mjsAbs,
      `export const broken = (\n${initialLines.slice(1).join("\n")}`,
      "utf8",
    );
    harness.emit("tool_result", {
      toolCallId: "tc-mjs-1",
      toolName: "edit",
      input: { path: mjsRel },
      content: [{ type: "text", text: "Edited calc.mjs (1)" }],
      isError: false,
      details: {
        patch:
          "@@ -1,1 +1,1 @@\n-export const v1 = 1;\n+export const broken = (",
      },
    });

    harness.emit("tool_call", {
      toolCallId: "tc-mjs-2",
      toolName: "edit",
      input: { path: mjsRel },
    });
    await fs.writeFile(mjsAbs, initialLines.join("\n"), "utf8");
    harness.emit("tool_result", {
      toolCallId: "tc-mjs-2",
      toolName: "edit",
      input: { path: mjsRel },
      content: [{ type: "text", text: "Edited calc.mjs (2)" }],
      isError: false,
      details: {
        patch:
          "@@ -1,1 +1,1 @@\n-export const broken = (\n+export const v1 = 1;",
      },
    });

    const resMjs1 = toolResultEntry(
      "tr-m1",
      null,
      "tc-mjs-1",
      "edit",
      "Edited calc.mjs (1)",
    );
    const resMjs2 = toolResultEntry(
      "tr-m2",
      "tr-m1",
      "tc-mjs-2",
      "edit",
      "Edited calc.mjs (2)",
    );
    const turn3 = harness.emit("turn_end", {
      outcome: "completed",
      turnIndex: 3,
      toolResults: [
        { role: "toolResult", toolCallId: "tc-mjs-1" },
        { role: "toolResult", toolCallId: "tc-mjs-2" },
      ],
      toolResultEntryIds: ["tr-m1", "tr-m2"],
      entries: [],
      context: {
        contextEntries: [toProjected(resMjs1), toProjected(resMjs2)],
      },
    });
    assert.equal(turn3, undefined);

    // 5. Edit-chain drift sensor: full `read` resets drift; tiny +1-line edit stays silent;
    //    large +14-line insertion above >=5 trailing lines emits `[edit-chain drift: ...]`.
    harness.emit("tool_result", {
      toolCallId: "tc-full-read",
      toolName: "read",
      input: { path: mjsRel },
      content: [{ type: "text", text: initialLines.join("\n") }],
      isError: false,
    });

    // Tiny +1-line edit -> silent (0 tokens).
    harness.emit("tool_call", {
      toolCallId: "tc-tiny",
      toolName: "edit",
      input: { path: mjsRel },
    });
    const plusOneLines = [
      ...initialLines.slice(0, 3),
      "export const extraTiny = 99;",
      ...initialLines.slice(3),
    ];
    await fs.writeFile(mjsAbs, plusOneLines.join("\n"), "utf8");
    harness.emit("tool_result", {
      toolCallId: "tc-tiny",
      toolName: "edit",
      input: { path: mjsRel },
      content: [{ type: "text", text: "Tiny edit ok." }],
      isError: false,
      details: {
        patch:
          "@@ -3,1 +3,2 @@\n export const v3 = 3;\n+export const extraTiny = 99;",
      },
    });
    const resTiny = toolResultEntry(
      "tr-tiny",
      null,
      "tc-tiny",
      "edit",
      "Tiny edit ok.",
    );
    const turnTiny = harness.emit("turn_end", {
      outcome: "completed",
      turnIndex: 4,
      toolResults: [{ role: "toolResult", toolCallId: "tc-tiny" }],
      toolResultEntryIds: ["tr-tiny"],
      entries: [],
      context: { contextEntries: [toProjected(resTiny)] },
    });
    assert.equal(turnTiny, undefined);

    // Second edit inserting +12 lines near top -> triggers edit-chain drift note with shifted-below line anchor!
    harness.emit("tool_call", {
      toolCallId: "tc-big",
      toolName: "edit",
      input: { path: mjsRel },
    });
    const insertedBlock = Array.from(
      { length: 12 },
      (_, idx) => `export const added${idx} = ${idx};`,
    );
    const shiftedLines = [
      ...plusOneLines.slice(0, 5),
      ...insertedBlock,
      ...plusOneLines.slice(5),
    ];
    await fs.writeFile(mjsAbs, shiftedLines.join("\n"), "utf8");
    harness.emit("tool_result", {
      toolCallId: "tc-big",
      toolName: "edit",
      input: { path: mjsRel },
      content: [{ type: "text", text: "Big block edit ok." }],
      isError: false,
      details: { patch: "@@ -5,1 +5,13 @@\n export const v4 = 4;\n+..." },
    });
    const resBig = toolResultEntry(
      "tr-big",
      null,
      "tc-big",
      "edit",
      "Big block edit ok.",
    );
    const turnBig = harness.emit("turn_end", {
      outcome: "completed",
      turnIndex: 5,
      toolResults: [{ role: "toolResult", toolCallId: "tc-big" }],
      toolResultEntryIds: ["tr-big"],
      entries: [],
      context: { contextEntries: [toProjected(resBig)] },
    }) as
      | {
          entries: Array<{
            type: string;
            targetId?: string;
            replacement?: { content: Array<{ text: string }> };
          }>;
        }
      | undefined;

    assert.ok(turnBig);
    const driftEdit = turnBig.entries.find(
      (e) => e.type === "context_edit" && e.targetId === "tr-big",
    );
    assert.ok(driftEdit);
    const driftText = driftEdit.replacement!.content[0]!.text;
    assert.ok(driftText.includes(EDIT_CHAIN_DRIFT_MARKER));
    assert.match(
      driftText,
      /src\/calc\.mjs now 43 lines \(net \+13 across 2 edit\(s\) since last full read; lines below L17 shifted by \+12/,
    );

    // Full read resets cumulative drift so a subsequent +1-line edit stays silent again!
    harness.emit("tool_result", {
      toolCallId: "tc-full-read-2",
      toolName: "read",
      input: { path: mjsRel },
      content: [{ type: "text", text: shiftedLines.join("\n") }],
      isError: false,
    });
    harness.emit("tool_call", {
      toolCallId: "tc-after-reset",
      toolName: "edit",
      input: { path: mjsRel },
    });
    const afterResetLines = [
      ...shiftedLines.slice(0, 2),
      "export const postReset = true;",
      ...shiftedLines.slice(2),
    ];
    await fs.writeFile(mjsAbs, afterResetLines.join("\n"), "utf8");
    harness.emit("tool_result", {
      toolCallId: "tc-after-reset",
      toolName: "edit",
      input: { path: mjsRel },
      content: [{ type: "text", text: "Post-reset small edit ok." }],
      isError: false,
      details: {
        patch:
          "@@ -2,1 +2,2 @@\n export const v2 = 2;\n+export const postReset = true;",
      },
    });
    const resReset = toolResultEntry(
      "tr-reset",
      null,
      "tc-after-reset",
      "edit",
      "Post-reset small edit ok.",
    );
    const turnAfterReset = harness.emit("turn_end", {
      outcome: "completed",
      turnIndex: 6,
      toolResults: [{ role: "toolResult", toolCallId: "tc-after-reset" }],
      toolResultEntryIds: ["tr-reset"],
      entries: [],
      context: { contextEntries: [toProjected(resReset)] },
    });
    assert.equal(turnAfterReset, undefined);

    // Ensure zero Node ExperimentalWarnings leaked during stripTypeScriptTypes checks!
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(
      warnings.filter((w) => w.includes("stripTypeScriptTypes")),
      [],
    );
  } finally {
    process.off("warning", onWarning);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
