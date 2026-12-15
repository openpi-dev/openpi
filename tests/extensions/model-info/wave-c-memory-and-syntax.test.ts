import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
  buildCompactionLedger,
  COMPACTION_LEDGER_ENTRY_TYPE,
  resolveActiveCompactionLedgerXml,
} from "../../../extensions/model-info/compaction-ledger.ts";
import {
  DEDUPED_OUTPUT_MARKER,
  planTurnEndContextFolding,
} from "../../../extensions/model-info/context-folding.ts";
import {
  classifySourceSyntax,
  diagnoseTurnEndPostEdit,
  EDIT_CHAIN_DRIFT_MARKER,
  POST_EDIT_CONTRACT_MARKER,
  POST_EDIT_IGNORED_MARKER,
  POST_EDIT_SYNTAX_MARKER,
  samplePreEditModuleContract,
} from "../../../extensions/model-info/edit-diagnostics.ts";
import modelInfo from "../../../extensions/model-info/index.ts";
import {
  diagnoseShellFailureEnvironment,
  EDIT_ATTRIBUTION_MARKER,
  projectTurn0ShellOutput,
  rescueTruncatedShellHead,
} from "../../../extensions/model-info/output-projection.ts";
import { createThrashSensorTracker } from "../../../extensions/model-info/thrash-sensor.ts";
import {
  analyzeVerificationExecution,
  createVerificationDeltaTracker,
} from "../../../extensions/model-info/verification-evidence.ts";
import {
  createStaleVerificationTracker,
  isCodeOrConfigPath,
  isVerificationCommand,
} from "../../../extensions/model-info/verification-guard.ts";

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
    // 1. Direct classifier boundaries: TS enum & TSX are valid; broken TSX is syntax_error; .d.ts/tsconfig are unsupported; zero ExperimentalWarnings.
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
        "export function View({ label }: { label: string }) { return <div>{label}</div>; }\n",
      ),
      { kind: "valid" },
    );
    assert.equal(
      classifySourceSyntax(
        "src/broken-view.tsx",
        "export function View() { return <div></span>; }\n",
      ).kind,
      "syntax_error",
    );
    assert.deepEqual(
      classifySourceSyntax(
        "src/ambient.d.ts",
        "export interface Ambient { readonly ok: boolean; }\n",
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

    // 5. Edit-chain drift sensor: full `read` resets drift; silent on full-read files and small edits;
    //    fires only after windowed `read(offset, limit)` + large shift (>=24 lines) above >=15 trailing lines.
    harness.emit("tool_result", {
      toolCallId: "tc-full-read",
      toolName: "read",
      input: { path: mjsRel },
      content: [{ type: "text", text: initialLines.join("\n") }],
      isError: false,
    });
    harness.emit("tool_result", {
      toolCallId: "tc-windowed-read",
      toolName: "read",
      input: { path: mjsRel, offset: 1, limit: 20 },
      content: [{ type: "text", text: initialLines.slice(0, 20).join("\n") }],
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

    // Second edit inserting +24 lines near top on a windowed-read file -> triggers edit-chain drift note!
    harness.emit("tool_call", {
      toolCallId: "tc-big",
      toolName: "edit",
      input: { path: mjsRel },
    });
    const insertedBlock = Array.from(
      { length: 24 },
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
      details: { patch: "@@ -5,1 +5,25 @@\n export const v4 = 4;\n+..." },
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
      /src\/calc\.mjs now 55 lines \(net \+25 across 2 edit\(s\) since last full read; lines below L29 shifted by \+24/,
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

test("Wave D: template-aware Turn-0 edge compression (-70%+), post-compaction redaction invalidation, TAP-vs-Go disambiguation, duplicate lexical check in TS enum files, and trial CAS verification handoff", () => {
  // 1. D1: 384-line NDJSON flood starting at line 0 collapses to <2,800 chars while preserving interior anomalies.
  const ndjsonLines = Array.from({ length: 384 }, (_, partition) => {
    if (partition === 173) {
      return JSON.stringify({
        ts: "2026-12-13T00:00:00.000Z",
        level: "info",
        component: "partition-replay",
        partition,
        http_status: 200,
        committed: 0,
        dropped: 2,
        lag_ms: 12,
      });
    }
    if (partition === 289) {
      return JSON.stringify({
        ts: "2026-12-13T00:00:00.000Z",
        level: "info",
        component: "partition-replay",
        partition,
        http_status: 207,
        committed: 1,
        dropped: 1,
        lag_ms: 18450,
      });
    }
    return JSON.stringify({
      ts: "2026-12-13T00:00:00.000Z",
      level: "info",
      component: "partition-replay",
      partition,
      http_status: 200,
      committed: 2,
      dropped: 0,
      lag_ms: 12,
    });
  });
  ndjsonLines.push("Production replay integrity check failed: anomalies=2");
  const rawNdjson = ndjsonLines.join("\n");
  const projected = projectTurn0ShellOutput({
    rawText: rawNdjson,
    toolName: "bash",
    entryId: "e-wave-d",
    observation: { isError: true, exitCode: 1 },
  });
  assert.ok(projected);
  assert.ok(
    projected.projectedText.length < 2_800,
    `expected template-aware edge compression < 2800 chars, got ${projected.projectedText.length}`,
  );
  assert.match(projected.projectedText, /"partition":173.*"committed":0/);
  assert.match(projected.projectedText, /"partition":289.*"http_status":207/);
  assert.match(
    projected.projectedText,
    /Production replay integrity check failed/,
  );

  // Startup rescue fallback deduplicates repetitive startup lines while keeping leading git status lines.
  const omittedHead = [
    " M src/config/retention-policy.mjs",
    "M  src/consumers/audit-exporter.mjs",
    ...ndjsonLines.slice(0, 75),
  ].join("\n");
  const rescued = rescueTruncatedShellHead({
    fullOutput: `${omittedHead}\n${ndjsonLines.slice(75).join("\n")}`,
    fullTruncated: false,
    totalLines: 387,
    outputLines: 310,
    isError: true,
  });
  assert.ok(rescued);
  assert.match(rescued, /L1: {2}M src\/config\/retention-policy\.mjs/);
  assert.match(rescued, /L2: M {2}src\/consumers\/audit-exporter\.mjs/);
  assert.match(rescued, /\+73 repetitive startup line\(s\) omitted/);

  // 2. A3: Post-compaction non-null external redaction invalidates persisted compaction ledger XML.
  const secretEditCall = assistantCallEntry("sc1", null, "tc-sec", "edit", {
    path: "src/secret-token.ts",
  });
  const secretEditRes = toolResultEntry(
    "sr1",
    "sc1",
    "tc-sec",
    "edit",
    "Edited src/secret-token.ts",
  );
  const compEntry: SessionEntry = {
    type: "compaction",
    id: "comp-1",
    parentId: "sr1",
    timestamp: TS,
    summary: "Compacted",
    firstKeptEntryId: "comp-1",
    tokensBefore: 10_000,
  } as SessionEntry;
  const initialLedger = buildCompactionLedger({
    branch: [secretEditCall, secretEditRes, compEntry],
    compactionEntryId: "comp-1",
    cwd: "/repo",
  });
  assert.ok(initialLedger.xml.includes("src/secret-token.ts"));
  const persistedCustom: SessionEntry = {
    type: "custom",
    id: "cust-ledger-1",
    parentId: "comp-1",
    timestamp: TS,
    customType: COMPACTION_LEDGER_ENTRY_TYPE,
    data: { compactionId: "comp-1", xml: initialLedger.xml },
  } as SessionEntry;
  const postCompactionRedaction: SessionEntry = {
    type: "context_edit",
    id: "ce-ext-redact",
    parentId: "cust-ledger-1",
    timestamp: TS,
    targetId: "sr1",
    replacement: {
      role: "toolResult",
      toolCallId: "tc-sec",
      toolName: "edit",
      content: [{ type: "text", text: "[REDACTED BY DLP]" }],
      isError: false,
      timestamp: 0,
    },
  } as SessionEntry;
  const resolvedAfterRedact = resolveActiveCompactionLedgerXml({
    branch: [
      secretEditCall,
      secretEditRes,
      compEntry,
      persistedCustom,
      postCompactionRedaction,
    ],
    cwd: "/repo",
  });
  assert.ok(resolvedAfterRedact);
  assert.ok(
    !resolvedAfterRedact.xml.includes("src/secret-token.ts"),
    "external redaction after compaction must never leak pre-compaction path from persisted ledger",
  );
  assert.match(resolvedAfterRedact.xml, /\[redacted\]/);

  // 3. A4: Non-Node TAP `# SKIP` / `# TODO` output is all-skipped (never mistaken for Go `ok <pkg>`).
  const tapSkipped = analyzeVerificationExecution({
    command: "npx tape test/*.js",
    scopeKey: "tap",
    isError: false,
    exitCode: 0,
    rawOutput:
      "TAP version 13\nok 1 - db suite # SKIP\nok 2 - cache # TODO\n1..2\n",
  });
  assert.equal(tapSkipped.outcome, "all-skipped");
  const goPassed = analyzeVerificationExecution({
    command: "go test ./...",
    scopeKey: "go",
    isError: false,
    exitCode: 0,
    rawOutput:
      "ok  \texample.com/router\t0.014s\nok  \texample.com/auth\t(cached)\n",
  });
  assert.equal(goPassed.outcome, "passed");

  // 4. A6.1: TS file with `enum` AND duplicate lexical `const` is caught as syntax_error via Acorn post-transform.
  assert.equal(
    classifySourceSyntax(
      "src/dup.ts",
      "export enum Kind { A = 1 }\nconst x = 1;\nconst x = 2;\n",
    ).kind,
    "syntax_error",
  );

  // 5. D2.2: CAS-verified `agent({ op: "apply", details: { verifiedTrialCommand } })` satisfies verification-guard and clears thrash-sensor.
  const guard = createStaleVerificationTracker();
  const thrash = createThrashSensorTracker();
  guard.observeToolCall({
    toolCallId: "b1",
    toolName: "bash",
    input: { command: "node --test" },
  });
  const failEv = analyzeVerificationExecution({
    command: "node --test",
    scopeKey: "node --test",
    isError: true,
    exitCode: 1,
    rawOutput: "✖ suite (2ms)\nℹ fail 1\n",
  });
  guard.observeToolResult(
    {
      toolCallId: "b1",
      toolName: "bash",
      isError: true,
      content: [{ type: "text", text: "fail" }],
    },
    failEv,
  );
  thrash.observeToolCall({
    toolCallId: "b1",
    toolName: "bash",
    input: { command: "node --test" },
  });
  thrash.observeToolResult(
    {
      toolCallId: "b1",
      toolName: "bash",
      isError: true,
      content: [{ type: "text", text: "fail" }],
    },
    failEv,
  );

  const casApplyResult = {
    toolCallId: "ap1",
    toolName: "agent",
    isError: false,
    details: {
      op: "apply",
      applied: true,
      dryRun: false,
      target: "parent",
      touchedPaths: ["src/router.ts"],
      verifiedTrialCommand: "node --test",
    },
  };
  guard.observeToolResult(casApplyResult);
  thrash.observeToolResult(casApplyResult);
  assert.equal(
    guard.checkBeforeSettle(),
    null,
    "CAS-verified apply must satisfy verification-guard without forcing a redundant parent test turn",
  );
});

test("wave E: canonical passing-test Turn-0 projection, EOF summary-table protection, universal Turn-0 dedup, and cross-file broken contract diagnostics", async () => {
  // 1. Verbose Node TAP passing test output (~4.5 KiB) compresses >50% while preserving inline warnings & TAP counts.
  const tapBlocks: string[] = [
    "TAP version 13",
    "(node:41200) [DEP0040] DeprecationWarning: The `punycode` module is deprecated.",
  ];
  for (let idx = 1; idx <= 28; idx++) {
    const title =
      idx === 14
        ? `handles syntax_error and failed token edge case #${idx}`
        : `validates request pipeline invariant and schema normalization case #${idx}`;
    tapBlocks.push(
      `# Subtest: ${title}`,
      `ok ${idx} - ${title}`,
      "  ---",
      `  duration_ms: 1.${idx}42`,
      "  type: 'test'",
      "  ...",
    );
  }
  tapBlocks.push(
    "1..28",
    "# tests 28",
    "# suites 4",
    "# pass 28",
    "# fail 0",
    "# cancelled 0",
    "# skipped 0",
    "# duration_ms 48.21",
  );
  const rawTap = tapBlocks.join("\n");
  assert.ok(rawTap.length > 3_500);
  const projectedTap = projectTurn0ShellOutput({
    toolName: "bash",
    rawText: rawTap,
    entryId: "tap-entry-1",
    observation: { isError: false, exitCode: 0 },
  });
  assert.ok(
    projectedTap,
    "passing TAP output >= 2.5 KiB must project at Turn-0",
  );
  assert.ok(
    projectedTap.projectedText.length < rawTap.length * 0.5,
    `expected >50% compression, got ${projectedTap.projectedText.length} vs ${rawTap.length}`,
  );
  assert.match(projectedTap.projectedText, /DeprecationWarning/);
  assert.match(projectedTap.projectedText, /# pass 28/);
  assert.match(projectedTap.projectedText, /# fail 0/);

  // 2. EOF 16-row Markdown summary table is NOT omitted even though 16 >= MIN_REPETITIVE_TEMPLATE_RUN (12).
  const progressLines = Array.from(
    { length: 260 },
    (_, idx) =>
      `[build-step] compiling shard ${idx + 1}/260 -> cached ok (12ms)`,
  );
  const eofTable = [
    "| Shard | Latency | Cache |",
    "| --- | --- | --- |",
    ...Array.from(
      { length: 16 },
      (_, idx) => `| shard-${idx + 1} | ${10 + idx}ms | HIT |`,
    ),
  ];
  const rawWithTable = [...progressLines, ...eofTable].join("\n");
  const projectedTable = projectTurn0ShellOutput({
    toolName: "bash",
    rawText: rawWithTable,
    entryId: "table-entry-1",
    observation: { isError: false, exitCode: 0 },
  });
  assert.ok(projectedTable);
  assert.match(projectedTable.projectedText, /\| shard-1 \| 10ms \| HIT \|/);
  assert.match(projectedTable.projectedText, /\| shard-16 \| 25ms \| HIT \|/);

  // 3. Universal Turn-0 SHA-256 deduplication deduplicates repeated `read(offset, limit)` and `grep` >= 2 KiB.
  const largeSlice = Array.from(
    { length: 70 },
    (_, i) =>
      `L${100 + i}: export const CONST_${i} = "payload_${i}_abcdef0123456789";`,
  ).join("\n");
  assert.ok(largeSlice.length >= 2_048);
  const cRead1 = assistantCallEntry("cr1", null, "tc-r1", "read", {
    path: "src/big.ts",
    offset: 100,
    limit: 70,
  });
  const rRead1 = toolResultEntry(
    "tr-r1",
    "cr1",
    "tc-r1",
    "read",
    largeSlice,
    false,
  );
  const cGrep1 = assistantCallEntry("cg1", "tr-r1", "tc-g1", "grep", {
    pattern: "CONST_",
    path: "src",
  });
  const rGrep1 = toolResultEntry(
    "tr-g1",
    "cg1",
    "tc-g1",
    "grep",
    largeSlice,
    false,
  );
  const cRead2 = assistantCallEntry("cr2", "tr-g1", "tc-r2", "read", {
    path: "src/big.ts",
    offset: 100,
    limit: 70,
  });
  const rRead2 = toolResultEntry(
    "tr-r2",
    "cr2",
    "tc-r2",
    "read",
    largeSlice,
    false,
  );
  const cGrep2 = assistantCallEntry("cg2", "tr-r2", "tc-g2", "grep", {
    pattern: "CONST_",
    path: "src",
  });
  const rGrep2 = toolResultEntry(
    "tr-g2",
    "cg2",
    "tc-g2",
    "grep",
    largeSlice,
    false,
  );

  const dedupPlan = planTurnEndContextFolding({
    contextEntries: [
      cRead1,
      rRead1,
      cGrep1,
      rGrep1,
      cRead2,
      rRead2,
      cGrep2,
      rGrep2,
    ].map(toProjected),
    currentTurnToolResultIds: new Set(["tr-r2", "tr-g2"]),
    alreadyEditedTargetIds: new Set(),
    canReadWorkspaceFiles: true,
    contextTokens: 8_000,
    contextWindow: 128_000,
    reserveTokens: 16_384,
    compactionEnabled: true,
  });
  assert.equal(dedupPlan.edits.length, 2);
  for (const edit of dedupPlan.edits) {
    const txt = (edit.replacement as { content: Array<{ text: string }> })
      .content[0]!.text;
    assert.ok(txt.includes(DEDUPED_OUTPUT_MARKER));
  }

  // 4. Cross-file broken import/export contract diagnostic at Turn-End.
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "openpi-wave-e-contract-"),
  );
  try {
    await fs.mkdir(path.join(tmpDir, "src"), { recursive: true });
    const contractsAbs = path.join(tmpDir, "src/contracts.ts");
    const checkoutAbs = path.join(tmpDir, "src/checkout.ts");
    await fs.writeFile(
      contractsAbs,
      "export function computeTotal(n: number) { return n * 10; }\nexport const TAX = 0.1;\n",
      "utf8",
    );
    await fs.writeFile(
      checkoutAbs,
      'import { computeTotal } from "./contracts.js";\nexport const run = () => computeTotal(3);\n',
      "utf8",
    );

    const activeLeaf = { current: "leaf" };
    const branches = new Map<string, SessionEntry[]>([["leaf", []]]);
    const harness = createHarness(tmpDir, branches, activeLeaf);

    // Case 4a: Remove `computeTotal` in `src/contracts.ts` WITHOUT updating `src/checkout.ts` -> flags broken consumer!
    harness.emit("tool_call", {
      toolCallId: "tc-edit-contracts",
      toolName: "edit",
      input: { path: "src/contracts.ts" },
    });
    await fs.writeFile(
      contractsAbs,
      "export function computeGrandTotal(n: number) { return n * 10; }\nexport const TAX = 0.1;\n",
      "utf8",
    );
    harness.emit("tool_result", {
      toolCallId: "tc-edit-contracts",
      toolName: "edit",
      input: { path: "src/contracts.ts" },
      content: [{ type: "text", text: "Edited src/contracts.ts." }],
      isError: false,
      details: {
        patch:
          "@@ -1,1 +1,1 @@\n-export function computeTotal\n+export function computeGrandTotal",
      },
    });
    const ce1 = assistantCallEntry("ce1", null, "tc-edit-contracts", "edit", {
      path: "src/contracts.ts",
    });
    const re1 = toolResultEntry(
      "tre1",
      "ce1",
      "tc-edit-contracts",
      "edit",
      "Edited src/contracts.ts.",
      false,
    );
    const turnA = harness.emit("turn_end", {
      outcome: "completed",
      turnIndex: 1,
      toolResults: [{ role: "toolResult", toolCallId: "tc-edit-contracts" }],
      toolResultEntryIds: ["tre1"],
      entries: [],
      context: { contextEntries: [toProjected(ce1), toProjected(re1)] },
    }) as
      | {
          entries: Array<{
            type: string;
            targetId?: string;
            replacement?: { content: Array<{ text: string }> };
          }>;
        }
      | undefined;
    assert.ok(turnA);
    const contractMsg = turnA.entries[0]!.replacement!.content[0]!.text;
    assert.ok(contractMsg.includes(POST_EDIT_CONTRACT_MARKER));
    assert.match(
      contractMsg,
      /src\/checkout\.ts:L1 still imports "computeTotal"/,
    );

    // Case 4b: Atomic multi-edit in the SAME turn (updating both exporter and consumer) emits ZERO false alarms!
    harness.emit("turn_start", { turnIndex: 2 });
    await fs.writeFile(
      contractsAbs,
      "export function computeGrandTotal(n: number) { return n * 10; }\nexport const TAX = 0.1;\n",
      "utf8",
    );
    await fs.writeFile(
      checkoutAbs,
      'import { computeGrandTotal } from "./contracts.js";\nexport const run = () => computeGrandTotal(3);\n',
      "utf8",
    );
    harness.emit("tool_call", {
      toolCallId: "tc-atomic-1",
      toolName: "edit",
      input: { path: "src/contracts.ts" },
    });
    await fs.writeFile(
      contractsAbs,
      "export function computeFinalTotal(n: number) { return n * 10; }\nexport const TAX = 0.1;\n",
      "utf8",
    );
    harness.emit("tool_result", {
      toolCallId: "tc-atomic-1",
      toolName: "edit",
      input: { path: "src/contracts.ts" },
      content: [{ type: "text", text: "Edited src/contracts.ts." }],
      isError: false,
      details: {
        patch: "@@ -1,1 +1,1 @@\n-computeGrandTotal\n+computeFinalTotal",
      },
    });
    harness.emit("tool_call", {
      toolCallId: "tc-atomic-2",
      toolName: "edit",
      input: { path: "src/checkout.ts" },
    });
    await fs.writeFile(
      checkoutAbs,
      'import { computeFinalTotal } from "./contracts.js";\nexport const run = () => computeFinalTotal(3);\n',
      "utf8",
    );
    harness.emit("tool_result", {
      toolCallId: "tc-atomic-2",
      toolName: "edit",
      input: { path: "src/checkout.ts" },
      content: [{ type: "text", text: "Edited src/checkout.ts." }],
      isError: false,
      details: {
        patch: "@@ -1,1 +1,1 @@\n-computeGrandTotal\n+computeFinalTotal",
      },
    });
    const reAtomic1 = toolResultEntry(
      "tre-a1",
      "ce1",
      "tc-atomic-1",
      "edit",
      "Edited src/contracts.ts.",
      false,
    );
    const reAtomic2 = toolResultEntry(
      "tre-a2",
      "ce1",
      "tc-atomic-2",
      "edit",
      "Edited src/checkout.ts.",
      false,
    );
    const turnB = harness.emit("turn_end", {
      outcome: "completed",
      turnIndex: 2,
      toolResults: [
        { role: "toolResult", toolCallId: "tc-atomic-1" },
        { role: "toolResult", toolCallId: "tc-atomic-2" },
      ],
      toolResultEntryIds: ["tre-a1", "tre-a2"],
      entries: [],
      context: {
        contextEntries: [toProjected(reAtomic1), toProjected(reAtomic2)],
      },
    });
    assert.equal(
      turnB,
      undefined,
      "same-turn coordinated rename across exporter and consumer must emit zero false alarms",
    );

    // Case 4c: Full-file `write` growing a file by >= 20 lines must NOT emit `[edit-chain drift]` (only incremental `edit` can drift).
    harness.emit("turn_start", { turnIndex: 3 });
    harness.emit("tool_call", {
      toolCallId: "tc-full-write",
      toolName: "write",
      input: { path: "src/contracts.ts" },
    });
    await fs.writeFile(
      contractsAbs,
      [
        "export function computeFinalTotal(n: number) { return n * 10; }",
        "export const TAX = 0.1;",
        ...Array.from(
          { length: 24 },
          (_, idx) => `export const EXTRA_${idx} = ${idx};`,
        ),
      ].join("\n"),
      "utf8",
    );
    harness.emit("tool_result", {
      toolCallId: "tc-full-write",
      toolName: "write",
      input: { path: "src/contracts.ts" },
      content: [
        { type: "text", text: "Successfully wrote to src/contracts.ts" },
      ],
      isError: false,
    });
    const reWrite = toolResultEntry(
      "tre-w1",
      "ce1",
      "tc-full-write",
      "write",
      "Successfully wrote to src/contracts.ts",
      false,
    );
    const turnC = harness.emit("turn_end", {
      outcome: "completed",
      turnIndex: 3,
      toolResults: [{ role: "toolResult", toolCallId: "tc-full-write" }],
      toolResultEntryIds: ["tre-w1"],
      entries: [],
      context: { contextEntries: [toProjected(reWrite)] },
    });
    assert.equal(
      turnC,
      undefined,
      "full-file write must not trigger edit-chain drift noise",
    );

    // 5. Wave F: Turn-0 monster-line / minified .js.map bomb clipper shrinks 27-line 32KiB grep output by >90%!
    const mapBlob = `hooks/dist/hooks.js.map:1:{"version":3,"sources":["../src/index.js"],"mappings":"${"AAAA,SAAS;".repeat(1600)}"}`;
    const umdBlob = `hooks/dist/hooks.umd.js:1:!function(n,t){${"var a=1;".repeat(1800)}}()`;
    const preactGrepOut = [
      "hooks/src/index.js:355: if (!currentComponent.componentDidCatch) {",
      "hooks/test/browser/errorBoundary.test.js:29: const [err, reset] = useErrorBoundary();",
      mapBlob,
      umdBlob,
    ].join("\n");
    assert.ok(preactGrepOut.length > 30_000);
    const clippedGrep = projectTurn0ShellOutput({
      toolName: "grep",
      rawText: preactGrepOut,
      entryId: "grep-map-bomb",
      fullOutputPath: "/tmp/full-grep.log",
    });
    assert.ok(
      clippedGrep,
      "monster minified lines in grep/bash must clip even when totalLines < 66",
    );
    assert.ok(clippedGrep.projectedText.length < 2_500);
    assert.match(clippedGrep.projectedText, /hooks\/src\/index\.js:355/);
    assert.match(clippedGrep.projectedText, /clipped \d+ chars on single line/);
    assert.match(clippedGrep.projectedText, /2 oversized line\(s\) clipped/);
    assert.match(clippedGrep.projectedText, /\/tmp\/full-grep\.log/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("wave G: parent docs compaction, grep file-coverage projection, git-ignored edit & stale build artifact sensors, failure-triggered manifest facts, and thrash/guard false-positive fixes", async () => {
  // 1. G2: Wide unique-hit grep output (>=12 KiB across 5 files) groups by file coverage.
  const uniqueHits: string[] = [];
  for (let f = 1; f <= 5; f++) {
    for (let ln = 1; ln <= 36; ln++) {
      uniqueHits.push(
        `src/module_${f}/handler.ts:${ln * 10}: export function processUniqueVariant_${f}_${ln}(ctx: Context${f}) { return ctx.field_${ln}; }`,
      );
    }
  }
  const rawGrepFlood = uniqueHits.join("\n");
  assert.ok(rawGrepFlood.length >= 14_000);
  const groupedGrep = projectTurn0ShellOutput({
    toolName: "grep",
    rawText: rawGrepFlood,
    entryId: "grep-cov-1",
    fullOutputPath: "/tmp/grep-cov.log",
  });
  assert.ok(groupedGrep, "wide unique-hit grep must project by file coverage");
  assert.match(
    groupedGrep.projectedText,
    /\[search coverage: 180 matches across 5 files\]/,
  );
  assert.ok(groupedGrep.projectedText.length < rawGrepFlood.length * 0.45);

  // 2. G4: verification-guard ignores scratch `reproduce.py` & recognizes Django `./tests/runtests.py`;
  //        thrash-sensor ignores 2 distinct pre-fix reproduction failures with zero edits in between.
  assert.equal(isCodeOrConfigPath("reproduce.py"), false);
  assert.equal(isCodeOrConfigPath("/tmp/repro_bug.py"), false);
  assert.equal(isCodeOrConfigPath("src/core/parser.py"), true);
  assert.equal(
    isVerificationCommand(
      "./tests/runtests.py --verbosity 2 expressions.tests",
    ),
    true,
  );

  const thrash = createThrashSensorTracker();
  thrash.observeToolCall({
    toolCallId: "p1",
    toolName: "bash",
    input: { command: "pytest -k test_case_a" },
  });
  thrash.observeToolResult({
    toolCallId: "p1",
    toolName: "bash",
    isError: true,
    details: { exitCode: 1 },
    content: [{ type: "text", text: "FAILED test_case_a\n1 failed" }],
  });
  thrash.observeToolCall({
    toolCallId: "p2",
    toolName: "bash",
    input: { command: "pytest -k test_case_b" },
  });
  thrash.observeToolResult({
    toolCallId: "p2",
    toolName: "bash",
    isError: true,
    details: { exitCode: 1 },
    content: [{ type: "text", text: "FAILED test_case_b\n1 failed" }],
  });
  assert.equal(
    thrash.evaluateAtTurnEnd({ turnIndex: 2, canUseAgentTool: true }),
    null,
    "distinct pre-fix reproduction runs with zero code mutations must not trigger thrash nudge",
  );

  // 3. G1, G3a, G3b & G5 in a real git temp repo
  const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), "openpi-wave-g-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: tmpRepo });
    await fs.writeFile(path.join(tmpRepo, ".gitignore"), "dist/\n", "utf8");
    await fs.mkdir(path.join(tmpRepo, "packages/parser/src"), {
      recursive: true,
    });
    await fs.mkdir(path.join(tmpRepo, "packages/parser/lib"), {
      recursive: true,
    });
    await fs.mkdir(path.join(tmpRepo, "dist"), { recursive: true });
    await fs.writeFile(
      path.join(tmpRepo, "package.json"),
      JSON.stringify({ scripts: { build: "gulp build", test: "jest" } }),
      "utf8",
    );
    await fs.writeFile(
      path.join(tmpRepo, "Makefile"),
      "build:\n\tyarn build\ntest:\n\tyarn test\n",
      "utf8",
    );

    const activeLeaf = { current: "leaf" };
    const branches = new Map<string, SessionEntry[]>([["leaf", []]]);
    const harness = createHarness(tmpRepo, branches, activeLeaf);

    // G1: Parent before_agent_start compacts sections.docs
    const sysOpts: { sections: { docs?: string } } = { sections: {} };
    harness.emit("before_agent_start", {
      systemPrompt: "base",
      systemPromptOptions: sysOpts,
    });
    assert.ok(
      typeof sysOpts.sections.docs === "string" &&
        sysOpts.sections.docs.includes("README.md and docs/"),
      "parent session must compact Pi SDK docs section",
    );

    // G3a: Editing git-ignored `dist/bundle.js` emits POST_EDIT_IGNORED_MARKER
    const distAbs = path.join(tmpRepo, "dist/bundle.js");
    await fs.writeFile(distAbs, "export const v = 1;\n", "utf8");
    harness.emit("tool_call", {
      toolCallId: "tc-ign",
      toolName: "edit",
      input: { path: "dist/bundle.js" },
    });
    await fs.writeFile(distAbs, "export const v = 2;\n", "utf8");
    harness.emit("tool_result", {
      toolCallId: "tc-ign",
      toolName: "edit",
      input: { path: "dist/bundle.js" },
      content: [{ type: "text", text: "Edited dist/bundle.js" }],
      isError: false,
    });
    const reIgn = toolResultEntry(
      "tr-ign",
      null,
      "tc-ign",
      "edit",
      "Edited dist/bundle.js",
      false,
    );
    const turnIgn = harness.emit("turn_end", {
      outcome: "completed",
      turnIndex: 1,
      toolResults: [{ role: "toolResult", toolCallId: "tc-ign" }],
      toolResultEntryIds: ["tr-ign"],
      entries: [],
      context: { contextEntries: [toProjected(reIgn)] },
    }) as
      | {
          entries: Array<{
            replacement?: { content: Array<{ text: string }> };
          }>;
        }
      | undefined;
    assert.ok(turnIgn);
    assert.ok(
      turnIgn.entries[0]!.replacement!.content[0]!.text.includes(
        POST_EDIT_IGNORED_MARKER,
      ),
    );

    // G3b & G5: Stale compiled lib artifact + failure-triggered manifest facts
    const libAbs = path.join(tmpRepo, "packages/parser/lib/index.js");
    const srcAbs = path.join(tmpRepo, "packages/parser/src/index.js");
    await fs.writeFile(libAbs, "exports.old = 1;\n", "utf8");
    const past = new Date(Date.now() - 60_000);
    await fs.utimes(libAbs, past, past);
    await fs.writeFile(srcAbs, "export const fresh = 2;\n", "utf8");

    const envDiag = diagnoseShellFailureEnvironment({
      cwd: tmpRepo,
      exitCode: 127,
      isError: true,
      rawOutput:
        "sh: 1: jest: command not found\n    at parse (packages/parser/lib/index.js:12:4)\n",
      mutatedAbsPaths: new Set([srcAbs]),
      alreadyEmittedManifestFacts: false,
    });
    assert.equal(envDiag.emittedManifestFacts, true);
    assert.match(
      envDiag.notice ?? "",
      /\[build artifact stale: packages\/parser\/lib\/index\.js/,
    );
    assert.match(
      envDiag.notice ?? "",
      /\[repo facts: package\.json scripts: build, test/,
    );

    // Wave H2: missing search CLI (`rg: command not found`) must NOT emit [repo facts]
    const rgMiss = diagnoseShellFailureEnvironment({
      cwd: tmpRepo,
      exitCode: 127,
      isError: true,
      rawOutput: "/bin/bash: line 1: rg: command not found\n",
      mutatedAbsPaths: new Set(),
      alreadyEmittedManifestFacts: false,
    });
    assert.equal(rgMiss.emittedManifestFacts, undefined);
    assert.equal(rgMiss.notice, undefined);

    // Wave H3: relative import pointing to a local sub-package directory with package.json
    // must NOT false-positive as broken import even when built dist/ entry is absent.
    await fs.mkdir(path.join(tmpRepo, "hooks"), { recursive: true });
    await fs.mkdir(path.join(tmpRepo, "test/ts"), { recursive: true });
    await fs.writeFile(
      path.join(tmpRepo, "hooks/package.json"),
      JSON.stringify({ name: "hooks", main: "dist/hooks.js" }),
      "utf8",
    );
    const tsxAbs = path.join(tmpRepo, "test/ts/app.tsx");
    await fs.writeFile(
      tsxAbs,
      'import { useState } from "../../hooks";\nexport const x = useState;\n',
      "utf8",
    );
    const subpkgDiag = diagnoseTurnEndPostEdit(
      {
        toolCallId: "tc-subpkg",
        toolName: "edit",
        rawPath: "test/ts/app.tsx",
        absPath: tsxAbs,
        preSyntax: "valid",
        preLineCount: 1,
        hunks: [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 2 }],
        turnEditCountOnFile: 1,
        runEditCountSinceFullRead: 1,
        cumulativeLineDeltaSinceRead: 1,
        hadWindowedRead: false,
        preExports: new Set(),
        preCompleteStaticExports: true,
        preUnresolvedSpecifiers: new Set(),
        preMissingImportedSymbols: new Set(),
      },
      tmpRepo,
    );
    assert.equal(subpkgDiag, null);
  } finally {
    await fs.rm(tmpRepo, { recursive: true, force: true });
  }
});

test("wave I: verification quiet-skip & cross-scope ledger, evidence preservation, lossless grep, impact & attribution, and read-slice dedup", async () => {
  // I-2a: pytest quiet summary without === must NOT false-pass on all-skipped / xfailed
  const qSkip = analyzeVerificationExecution({
    command: "pytest -q tests/test_win.py",
    scopeKey: "bash:pytest -q tests/test_win.py",
    isError: false,
    exitCode: 0,
    rawOutput: "s\n1 skipped in 0.03s\n",
  });
  assert.equal(qSkip.outcome, "all-skipped");

  const qXfail = analyzeVerificationExecution({
    command: "pytest -q tests/test_x.py",
    scopeKey: "bash:pytest -q tests/test_x.py",
    isError: false,
    exitCode: 0,
    rawOutput: "x\n1 xfailed in 0.10s\n",
  });
  assert.equal(qXfail.outcome, "all-skipped");

  // Reversed verbose pytest lines + cross-scope regression ledger
  const tracker = createVerificationDeltaTracker();
  const run1 = analyzeVerificationExecution({
    command: "pytest -v testing/test_conftest.py",
    scopeKey: "bash:pytest -v testing/test_conftest.py",
    isError: false,
    exitCode: 0,
    rawOutput:
      "testing/test_conftest.py::test_subdirs PASSED [100%]\n1 passed in 0.12s\n",
  });
  assert.equal(run1.outcome, "passed");
  assert.ok(
    run1.passingCases.includes("testing/test_conftest.py::test_subdirs"),
  );
  assert.equal(tracker.observe(run1), undefined);

  const run2 = analyzeVerificationExecution({
    command: "pytest -v testing/test_conftest.py -k subdirs",
    scopeKey: "bash:pytest -v testing/test_conftest.py -k subdirs",
    isError: true,
    exitCode: 1,
    rawOutput:
      "testing/test_conftest.py::test_subdirs FAILED [100%]\n1 failed in 0.15s\n",
  });
  const crossDelta = tracker.observe(run2);
  assert.match(crossDelta ?? "", /cross-scope regression/i);
  assert.match(crossDelta ?? "", /test_subdirs/);

  // I-4 Evidence preservation: wide grep (>12 KiB) keeps trailing FATAL line; monster-line keeps tail ERROR
  const wideHits = Array.from(
    { length: 260 },
    (_, idx) =>
      `src/mod${idx % 4}.ts:${idx + 1}: const unique_symbol_payload_${idx} = compute(${idx}, "tag_${idx}");`,
  );
  wideHits.push("FATAL: EVIDENCE_ABC");
  const wideProj = projectTurn0ShellOutput({
    rawText: wideHits.join("\n"),
    toolName: "bash",
    entryId: "tr-wide-fatal",
    observation: { exitCode: 1, isError: true },
  });
  assert.ok(wideProj);
  assert.ok(
    wideProj.projectedText.includes("FATAL: EVIDENCE_ABC"),
    "wide grep projection must preserve trailing FATAL line",
  );

  const monsterWithTailErr = `${"x".repeat(5_800)} ERROR: DATA_END`;
  const monsterProj = projectTurn0ShellOutput({
    rawText: monsterWithTailErr,
    toolName: "bash",
    entryId: "tr-monster-err",
    observation: { exitCode: 1, isError: true },
  });
  assert.ok(monsterProj);
  assert.ok(
    monsterProj.projectedText.includes("ERROR: DATA_END"),
    "monster-line clipping must preserve trailing error",
  );

  // I-4a Lossless medium grep grouping (2-12 KiB) preserves 100% of match bodies & non-match lines
  const medGrep = Array.from(
    { length: 45 },
    (_, idx) =>
      `packages/core/src/deep/nested/resolver_module.ts:${idx + 10}: return resolveSymbol_${idx}(ctx);`,
  );
  medGrep.push("Command exited with code 0");
  const medRaw = medGrep.join("\n");
  assert.ok(medRaw.length > 2_048 && medRaw.length < 12_288);
  const medProj = projectTurn0ShellOutput({
    rawText: medRaw,
    toolName: "bash",
    entryId: "tr-med-grep",
    observation: { exitCode: 0, isError: false },
  });
  assert.ok(medProj);
  assert.ok(
    medProj.projectedText.includes(
      "packages/core/src/deep/nested/resolver_module.ts\n  10:",
    ),
  );
  assert.ok(medProj.projectedText.includes("resolveSymbol_44(ctx);"));
  assert.ok(medProj.projectedText.includes("Command exited with code 0"));

  // I-2b Traceback-diff attribution in a real git tmp repo (automatic synchronous git-grep impact pruned in Wave K2)
  const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), "openpi-wavei-"));
  try {
    await fs.mkdir(path.join(tmpRepo, "src"), { recursive: true });
    const pathLibAbs = path.join(tmpRepo, "src/pathlib.py");
    await fs.writeFile(
      pathLibAbs,
      "def unique_path(p):\n    return str(p).lower()\n",
      "utf8",
    );
    execFileSync("git", ["init", "-q"], { cwd: tmpRepo });
    execFileSync("git", ["config", "user.email", "t@example.com"], {
      cwd: tmpRepo,
    });
    execFileSync("git", ["config", "user.name", "T"], { cwd: tmpRepo });
    execFileSync("git", ["add", "."], { cwd: tmpRepo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: tmpRepo });

    await fs.writeFile(
      pathLibAbs,
      "def unique_path(p):\n    return str(p)\n",
      "utf8",
    );

    // Traceback ∩ diff attribution (neutral overlap fact, no causal overclaim)
    const attr = diagnoseShellFailureEnvironment({
      cwd: tmpRepo,
      exitCode: 1,
      isError: true,
      rawOutput:
        'Traceback (most recent call last):\n  File "src/pathlib.py", line 2, in unique_path\nAssertionError: boom\n',
      mutatedAbsPaths: new Set([pathLibAbs]),
      alreadyEmittedManifestFacts: true,
    });
    assert.ok(attr.notice?.includes(EDIT_ATTRIBUTION_MARKER));
    assert.ok(attr.notice?.includes("src/pathlib.py:2"));
    assert.ok(attr.notice?.includes("overlaps lines changed vs HEAD"));
  } finally {
    await fs.rm(tmpRepo, { recursive: true, force: true });
  }

  // I-3 Read-slice containment & cross-tool content-addressed dedup (Turn-0 only)
  const fullReadBody = Array.from(
    { length: 60 },
    (_, i) =>
      `line ${i + 1}: export const item_${i + 1} = "payload_${i + 1}_padding";`,
  ).join("\n");
  const sliceBody = fullReadBody.split("\n").slice(10, 35).join("\n");
  assert.ok(sliceBody.length >= 1_024);

  const a1 = assistantCallEntry("a1", null, "c1", "read", {
    path: "src/app.ts",
  });
  const r1 = toolResultEntry("r1", "a1", "c1", "read", fullReadBody, false);
  const a2 = assistantCallEntry("a2", "r1", "c2", "read", {
    path: "./src/app.ts",
    offset: 11,
    limit: 25,
  });
  const r2 = toolResultEntry("r2", "a2", "c2", "read", sliceBody, false);
  const a3 = assistantCallEntry("a3", "r2", "c3", "bash", {
    command: "cat src/app.ts",
  });
  const r3 = toolResultEntry("r3", "a3", "c3", "bash", fullReadBody, false);

  const foldPlan = planTurnEndContextFolding({
    contextEntries: [a1, r1, a2, r2, a3, r3].map(toProjected),
    currentTurnToolResultIds: new Set(["r2", "r3"]),
    contextTokens: 4_000,
    contextWindow: 200_000,
  });
  const editsByTarget = new Map(
    foldPlan.edits.map((e) => {
      const first =
        e.replacement && Array.isArray(e.replacement.content)
          ? e.replacement.content[0]
          : undefined;
      const text =
        first && typeof first === "object" && "text" in first
          ? String(first.text)
          : "";
      return [e.targetId, text] as const;
    }),
  );
  assert.ok(
    editsByTarget.get("r2")?.startsWith(DEDUPED_OUTPUT_MARKER),
    "contained read slice should dedup against earlier intact visible read",
  );
  assert.ok(
    editsByTarget.get("r3")?.startsWith(DEDUPED_OUTPUT_MARKER),
    "cross-tool byte-identical bash cat should dedup against earlier visible read",
  );
});

test("wave K: codemode-only skill compaction, nested sensor rollup preserving identity projection, and agent.trial isolation", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openpi-wavek-"));
  try {
    const fileAbs = path.join(tmpDir, "calc.js");
    await fs.writeFile(
      fileAbs,
      "export function add(a, b) { return a + b; }\n",
      "utf8",
    );

    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const piStub = {
      on(event: string, fn: (...args: unknown[]) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      events: {
        on: () => () => undefined,
        emit: () => undefined,
      },
      getActiveTools: () => ["codemode", "agent"],
      getThinkingLevel: () => "medium",
      getSettings: () => ({}),
      appendEntry: () => undefined,
    };
    modelInfo(piStub as never);

    const ctx = {
      cwd: tmpDir,
      model: {
        provider: "openai-codex",
        id: "gpt-6.3-astra",
        contextWindow: 400000,
        reasoning: true,
      },
      getContextUsage: () => ({
        tokens: 2000,
        contextWindow: 400000,
        percent: 0.5,
      }),
      sessionManager: {
        getSessionId: () => "sess-k",
        getBranch: () => [],
        getLeafId: () => null,
      },
    };

    // 1. hasSkillReader must recognize codemode-only (`selectedTools: ["codemode", "agent"]`)
    const beforeStart = handlers.get("before_agent_start") ?? [];
    const sysOpts = {
      selectedTools: ["codemode", "agent"],
      sections: {} as Record<string, unknown>,
      promptGuidelines: [] as string[],
      skills: [
        {
          name: "subagents",
          description: "Fresh-context subagent delegation skill.",
          filePath: path.join(process.cwd(), "skills/subagents/SKILL.md"),
          baseDir: path.join(process.cwd(), "skills/subagents"),
          sourceInfo: {
            path: path.join(process.cwd(), "skills/subagents/SKILL.md"),
            source: "openpi",
          },
          disableModelInvocation: false,
        },
        {
          name: "workflows",
          description: "Multi-phase workflow skill.",
          filePath: path.join(process.cwd(), "skills/workflows/SKILL.md"),
          baseDir: path.join(process.cwd(), "skills/workflows"),
          sourceInfo: {
            path: path.join(process.cwd(), "skills/workflows/SKILL.md"),
            source: "openpi",
          },
          disableModelInvocation: false,
        },
      ],
    };
    for (const fn of beforeStart) {
      await fn({ systemPrompt: "sys", systemPromptOptions: sysOpts }, ctx);
    }
    assert.equal(
      sysOpts.skills.length,
      0,
      "codemode-only must compact pure bundled OpenPI skills",
    );
    assert.equal(typeof sysOpts.sections.skills, "string");
    assert.match(sysOpts.sections.skills as string, /subagents/);
    assert.doesNotMatch(
      sysOpts.sections.skills as string,
      /workflows/,
      "inactive workflow tool must omit bundled workflows skill",
    );
    assert.equal(
      sysOpts.promptGuidelines.length,
      0,
      "must not inject speculative promptGuidelines into parent sessions (reverted after k=3 TB-4.1 ablation)",
    );

    // Wave L3: nested codemode failed edits dedup per (parentToolCallId, path) in thrash-sensor
    const nestedThrash = createThrashSensorTracker();
    for (let i = 1; i <= 3; i++) {
      nestedThrash.observeToolCall(
        {
          toolCallId: `cm-root/e${i}`,
          parentToolCallId: "cm-root",
          toolName: "edit",
          input: { path: "calc.js" },
        },
        tmpDir,
      );
      nestedThrash.observeToolResult({
        toolCallId: `cm-root/e${i}`,
        parentToolCallId: "cm-root",
        toolName: "edit",
        isError: true,
      });
    }
    assert.equal(
      nestedThrash.evaluateAtTurnEnd({
        turnIndex: 1,
        canUseAgentTool: true,
        codemodeOnly: true,
      }),
      null,
      "3 failed edits inside a single codemode try/fallback script must count as 1, not trip thrash-sensor",
    );
    for (const root of ["cm-root-2", "cm-root-3"]) {
      nestedThrash.observeToolCall(
        {
          toolCallId: `${root}/e1`,
          parentToolCallId: root,
          toolName: "edit",
          input: { path: "calc.js" },
        },
        tmpDir,
      );
      nestedThrash.observeToolResult({
        toolCallId: `${root}/e1`,
        parentToolCallId: root,
        toolName: "edit",
        isError: true,
      });
    }
    assert.match(
      nestedThrash.evaluateAtTurnEnd({
        turnIndex: 2,
        canUseAgentTool: true,
        codemodeOnly: true,
      }) ?? "",
      /3 consecutive failed edits on `calc\.js`/,
      "3 failed edits across distinct codemode turns must fire pure factual evidence",
    );

    // 2. Nested tools.edit (syntax regression) + nested tools.bash (zero-tests) inside codemode
    const toolCallHandlers = handlers.get("tool_call") ?? [];
    const toolResultHandlers = handlers.get("tool_result") ?? [];
    const turnEndHandlers = handlers.get("turn_end") ?? [];

    for (const fn of toolCallHandlers) {
      fn(
        {
          toolCallId: "cm-1",
          toolName: "codemode",
          input: { code: "/* script */" },
        },
        ctx,
      );
      fn(
        {
          toolCallId: "cm-1/1",
          parentToolCallId: "cm-1",
          toolName: "edit",
          input: { path: "calc.js" },
        },
        ctx,
      );
    }
    // Mutate file on disk to introduce a syntax error
    await fs.writeFile(
      fileAbs,
      "export function add(a, b) { return a + ; }\n",
      "utf8",
    );
    for (const fn of toolResultHandlers) {
      fn(
        {
          toolCallId: "cm-1/1",
          parentToolCallId: "cm-1",
          toolName: "edit",
          input: { path: "calc.js" },
          content: [{ type: "text", text: "ok" }],
          isError: false,
        },
        ctx,
      );
    }

    // Nested bash inside codemode returning zero tests
    for (const fn of toolCallHandlers) {
      fn(
        {
          toolCallId: "cm-1/2",
          parentToolCallId: "cm-1",
          toolName: "bash",
          input: { command: "pytest -q" },
        },
        ctx,
      );
    }
    for (const fn of toolResultHandlers) {
      fn(
        {
          toolCallId: "cm-1/2",
          parentToolCallId: "cm-1",
          toolName: "bash",
          input: { command: "pytest -q" },
          content: [
            { type: "text", text: "collected 0 items\nno tests ran in 0.01s" },
          ],
          isError: false,
          details: { exitCode: 0 },
        },
        ctx,
      );
    }

    // Nested agent.trial -> bash passing inside ephemeral checkout MUST NOT satisfy parent verification
    for (const fn of toolCallHandlers) {
      fn(
        { toolCallId: "ag-1", toolName: "agent", input: { op: "trial" } },
        ctx,
      );
      fn(
        {
          toolCallId: "ag-1/1",
          parentToolCallId: "ag-1",
          toolName: "bash",
          input: { command: "pytest -q" },
        },
        ctx,
      );
    }
    for (const fn of toolResultHandlers) {
      fn(
        {
          toolCallId: "ag-1/1",
          parentToolCallId: "ag-1",
          toolName: "bash",
          input: { command: "pytest -q" },
          content: [{ type: "text", text: "3 passed in 0.10s" }],
          isError: false,
          details: { exitCode: 0 },
        },
        ctx,
      );
    }

    const originalCodemodeBlocks = [
      { type: "text", text: "custom script header" },
      { type: "text", text: "exact metric=0.987654321\n".repeat(400) },
    ];
    const cmResultMsg = {
      role: "toolResult",
      toolCallId: "cm-1",
      toolName: "codemode",
      content: originalCodemodeBlocks,
      isError: false,
      timestamp: 1,
    };
    let turnEndRes:
      | {
          entries?: Array<{
            type: string;
            targetId?: string;
            replacement?: { content?: Array<{ text?: string }> };
          }>;
        }
      | undefined;
    for (const fn of turnEndHandlers) {
      const res = fn(
        {
          outcome: "completed",
          turnIndex: 1,
          toolResults: [cmResultMsg],
          toolResultEntryIds: ["e-cm-1"],
          entries: [],
          context: {
            contextEntries: [
              {
                sourceEntry: {
                  id: "e-cm-1",
                  type: "message",
                  message: cmResultMsg,
                },
                messages: [cmResultMsg],
              },
            ],
          },
        },
        ctx,
      ) as typeof turnEndRes;
      if (res?.entries) turnEndRes = res;
    }

    const cmEdit = turnEndRes?.entries?.find(
      (e) => e.type === "context_edit" && e.targetId === "e-cm-1",
    );
    assert.ok(
      cmEdit,
      "expected rolled-up nested notice block on parent codemode entry",
    );
    const blocks = cmEdit!.replacement?.content ?? [];
    assert.equal(
      blocks.length,
      3,
      "must preserve all original codemode blocks intact (identity projection) and append 1 notice block",
    );
    assert.equal(blocks[0]!.text, originalCodemodeBlocks[0]!.text);
    assert.equal(blocks[1]!.text, originalCodemodeBlocks[1]!.text);
    assert.match(blocks[2]!.text ?? "", /\[edit diagnostic: syntax regression/);
    assert.match(blocks[2]!.text ?? "", /\[verification.*0 tests/i);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("wave N: lossless grep column preservation, honest thrash-sensor unchanged/critic facts, inline multi-export & gitignore dedup, and unknown-occupancy cache freeze", async () => {
  // N1: thrash-sensor must NOT falsely claim [unchanged: ...] when failure changes A -> B,
  // and must NOT recommend a same-model reviewer when no cross-model critic is configured.
  const tracker = createThrashSensorTracker();
  tracker.observeToolCall({
    toolCallId: "b1",
    toolName: "bash",
    input: { command: "pytest -q" },
  });
  tracker.observeToolResult({
    toolCallId: "b1",
    toolName: "bash",
    isError: true,
    content: [
      {
        type: "text",
        text: "FAILED tests/test_a.py::test_alpha\n1 failed in 0.2s\n",
      },
    ],
  });
  tracker.observeToolCall({
    toolCallId: "e1",
    toolName: "edit",
    input: { path: "src/app.py" },
  });
  tracker.observeToolResult({
    toolCallId: "e1",
    toolName: "edit",
    isError: false,
    content: [{ type: "text", text: "ok" }],
  });
  tracker.observeToolCall({
    toolCallId: "b2",
    toolName: "bash",
    input: { command: "pytest -q" },
  });
  tracker.observeToolResult({
    toolCallId: "b2",
    toolName: "bash",
    isError: true,
    content: [
      {
        type: "text",
        text: "FAILED tests/test_b.py::test_beta\n1 failed in 0.2s\n",
      },
    ],
  });
  // First edit + first post-edit failure after pre-edit baseline repro stays silent (normal TDD).
  assert.equal(
    tracker.evaluateAtTurnEnd({
      turnIndex: 2,
      canUseAgentTool: true,
      currentModelKey: "openai-codex/gpt-6.3-astra",
      roleModels: {},
    }),
    null,
    "pre-edit baseline failure + first edit attempt must not false-alarm as thrash",
  );
  tracker.observeToolCall({
    toolCallId: "e2",
    toolName: "edit",
    input: { path: "src/app.py" },
  });
  tracker.observeToolResult({
    toolCallId: "e2",
    toolName: "edit",
    isError: false,
    content: [{ type: "text", text: "ok" }],
  });
  tracker.observeToolCall({
    toolCallId: "b3",
    toolName: "bash",
    input: { command: "pytest -q" },
  });
  tracker.observeToolResult({
    toolCallId: "b3",
    toolName: "bash",
    isError: true,
    content: [
      {
        type: "text",
        text: "FAILED tests/test_c.py::test_gamma\n1 failed in 0.2s\n",
      },
    ],
  });
  const sameModelNudge = tracker.evaluateAtTurnEnd({
    turnIndex: 3,
    canUseAgentTool: true,
    currentModelKey: "openai-codex/gpt-6.3-astra",
    roleModels: {},
  });
  assert.ok(sameModelNudge, "expected thrash nudge on 2nd post-edit failure");
  assert.doesNotMatch(
    sameModelNudge!,
    /\[unchanged:/,
    "distinct failure B after failure A must NOT be labeled unchanged",
  );
  assert.doesNotMatch(
    sameModelNudge!,
    /reviewer/i,
    "same-model fallback must NOT suggest reviewer subagent",
  );

  // N2: lossless grep file grouping preserves column numbers (`file:line:col:text`).
  const grepLines = Array.from(
    { length: 40 },
    (_, i) =>
      `src/app/components/generated/long-name/file.js:${100 + i}:${17 + (i % 5)}:const v${i} = x`,
  ).join("\n");
  const projectedGrep = projectTurn0ShellOutput({
    rawText: grepLines,
    toolName: "grep",
    entryId: "e-grep-col",
    observation: { isError: false, exitCode: 0 },
  });
  assert.ok(projectedGrep, "expected lossless grep grouping");
  assert.ok(
    projectedGrep!.projectedText.includes("  100:17:const v0 = x"),
    `expected column number 17 preserved, got:\n${projectedGrep!.projectedText.slice(0, 300)}`,
  );

  // N4: single-line multi-export JS must NOT false-positive as missing export,
  // and git-ignored target notice must be deduplicated across repeated edits.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openpi-waven-"));
  try {
    await fs.writeFile(
      path.join(tmpDir, "module.js"),
      "export const a = 1; export const b = 2;\n",
      "utf8",
    );
    const consumerAbs = path.join(tmpDir, "consumer.js");
    await fs.writeFile(
      consumerAbs,
      'import { b } from "./module.js";\nexport const out = b;\n',
      "utf8",
    );
    const multiExportDiag = diagnoseTurnEndPostEdit(
      {
        toolCallId: "tc-me",
        toolName: "edit",
        rawPath: "consumer.js",
        absPath: consumerAbs,
        preSyntax: "valid",
        preLineCount: 1,
        hunks: [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 2 }],
        turnEditCountOnFile: 1,
        runEditCountSinceFullRead: 1,
        cumulativeLineDeltaSinceRead: 1,
        hadWindowedRead: false,
      },
      tmpDir,
    );
    assert.equal(
      multiExportDiag,
      null,
      `inline second export 'b' must not false-positive: ${multiExportDiag}`,
    );

    // Git-ignored dedup check using a real git repo
    execFileSync("git", ["init", "-q"], { cwd: tmpDir });
    await fs.writeFile(path.join(tmpDir, ".gitignore"), "out/\n", "utf8");
    await fs.mkdir(path.join(tmpDir, "out"), { recursive: true });
    const ignoredAbs = path.join(tmpDir, "out/gen.js");
    await fs.writeFile(ignoredAbs, "export const x = 1;\n", "utf8");
    const noted = new Set<string>();
    const obs = {
      toolCallId: "tc-ig1",
      toolName: "edit" as const,
      rawPath: "out/gen.js",
      absPath: ignoredAbs,
      preSyntax: "valid" as const,
      preLineCount: 1,
      hunks: [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 1 }],
      turnEditCountOnFile: 1,
      runEditCountSinceFullRead: 1,
      cumulativeLineDeltaSinceRead: 0,
      hadWindowedRead: false,
    };
    assert.match(
      diagnoseTurnEndPostEdit(obs, tmpDir, noted) ?? "",
      /git-ignored target/,
    );
    assert.equal(
      diagnoseTurnEndPostEdit(obs, tmpDir, noted),
      null,
      "second edit on same git-ignored target must be deduplicated",
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // N5: live runtime with contextWindow but unknown contextTokens freezes historical prefix folding,
  // and Turn-0 dedup does NOT drop a codemode entry that carries pending nested notices.
  const repeatedOutput = "identical script stdout ".repeat(200);
  const oldBigOutput = "old historical flood line\n".repeat(1200);
  const cmEntries = [
    toProjected(
      assistantCallEntry("a1", null, "c-old", "bash", { command: "npm test" }),
    ),
    toProjected(
      toolResultEntry("e-old", "a1", "c-old", "bash", oldBigOutput, false),
    ),
    toProjected(
      assistantCallEntry("a2", "e-old", "c-cm1", "codemode", {
        code: "return 1",
      }),
    ),
    toProjected(
      toolResultEntry(
        "e-cm1",
        "a2",
        "c-cm1",
        "codemode",
        repeatedOutput,
        false,
      ),
    ),
    toProjected(
      assistantCallEntry("a3", "e-cm1", "c-cm2", "codemode", {
        code: "return 2",
      }),
    ),
    toProjected(
      toolResultEntry(
        "e-cm2",
        "a3",
        "c-cm2",
        "codemode",
        repeatedOutput,
        false,
      ),
    ),
  ];
  const plan = planTurnEndContextFolding({
    contextEntries: cmEntries,
    currentTurnToolResultIds: new Set(["e-cm2"]),
    contextWindow: 400_000,
    contextTokens: null,
    turn0NestedNoticesByRoot: new Map([
      ["c-cm2", ["[edit diagnostic: syntax regression in a.ts]"]],
    ]),
  });
  assert.equal(
    plan.edits.some((e) => e.targetId === "e-old"),
    false,
    "unknown occupancy with known contextWindow must freeze historical folding",
  );
  const cm2Edit = plan.edits.find((e) => e.targetId === "e-cm2");
  assert.ok(cm2Edit, "expected codemode nested notice appended on e-cm2");
  const cm2Text = (cm2Edit!.replacement?.content as Array<{ text: string }>)
    .map((b) => b.text)
    .join("\n");
  assert.match(cm2Text, /\[edit diagnostic: syntax regression in a\.ts\]/);
  assert.doesNotMatch(cm2Text, /byte-identical/);

  // Wave P: quantitative benchmark percentile/throughput lines (e.g. P99=6.61s) survive
  // Turn-0 template folding intact rather than being masked into `#` runs.
  const perfFlood = [
    ...Array.from({ length: 140 }, (_, i) => `req #${i} ok latency=1.10s`),
    "summary: p99=6.61s throughput=12400 req/s",
    ...Array.from(
      { length: 140 },
      (_, i) => `req #${i + 140} ok latency=1.12s`,
    ),
  ].join("\n");
  const projectedPerf = projectTurn0ShellOutput({
    rawText: perfFlood,
    toolName: "bash",
    entryId: "e-perf",
    observation: { isError: false, exitCode: 0 },
  });
  assert.ok(projectedPerf, "expected Turn-0 flood projection on perf logs");
  assert.ok(
    projectedPerf!.projectedText.includes(
      "summary: p99=6.61s throughput=12400 req/s",
    ),
    "quantitative p99/throughput summary line must survive Turn-0 projection verbatim",
  );
});

test("Wave Q: nested codemode env diagnostics, symmetric full-read drift clear, recovered nested edit/verification cleanup, edit-diagnostics precision, and lossless codemode/anchor dedup", async () => {
  const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), "openpi-waveq-"));
  try {
    await fs.writeFile(
      path.join(tmpRepo, "package.json"),
      JSON.stringify({ scripts: { test: "vitest run" } }),
      "utf8",
    );
    await fs.writeFile(
      path.join(tmpRepo, "obj.ts"),
      "export const obj = { a: 1, b: 2 };\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tmpRepo, "consumer.ts"),
      'import fs from "node:fs";\nimport { missing } from "./missing-mod";\nexport const y = [fs, missing];\n',
      "utf8",
    );

    // 1. `export const obj = { a: 1, b: 2 }` must not fabricate `b` as an export;
    //    external import preceding a relative import must still catch `./missing-mod`.
    const consumerAbs = path.join(tmpRepo, "consumer.ts");
    const preSample = samplePreEditModuleContract(
      "consumer.ts",
      consumerAbs,
      'import fs from "node:fs";\nexport const y = fs;\n',
      tmpRepo,
    );
    const brokenImportDiag = diagnoseTurnEndPostEdit(
      {
        toolCallId: "tc-imp",
        toolName: "edit",
        rawPath: "consumer.ts",
        absPath: consumerAbs,
        preSyntax: "valid",
        preLineCount: 2,
        ...preSample,
        hunks: [{ oldStart: 2, oldCount: 1, newStart: 2, newCount: 2 }],
        turnEditCountOnFile: 1,
        runEditCountSinceFullRead: 1,
        cumulativeLineDeltaSinceRead: 1,
        hadWindowedRead: false,
      },
      tmpRepo,
    );
    assert.match(brokenImportDiag ?? "", /\.\/missing-mod/);

    const objAbs = path.join(tmpRepo, "obj.ts");
    const objSample = samplePreEditModuleContract(
      "obj.ts",
      objAbs,
      "export const obj = { a: 1, b: 2 };\n",
      tmpRepo,
    );
    assert.equal(objSample.preExports?.has("obj"), true);
    assert.equal(objSample.preExports?.has("b"), false);

    // 2. Brand-new file written with syntax error is caught via `isNewFile: true`.
    const brokenNewAbs = path.join(tmpRepo, "brand-new.ts");
    await fs.writeFile(brokenNewAbs, "export function broken( {\n", "utf8");
    const newFileDiag = diagnoseTurnEndPostEdit(
      {
        toolCallId: "tc-new",
        toolName: "write",
        rawPath: "brand-new.ts",
        absPath: brokenNewAbs,
        preSyntax: "unsupported",
        isNewFile: true,
        preLineCount: null,
        hunks: [],
        turnEditCountOnFile: 1,
        runEditCountSinceFullRead: 0,
        cumulativeLineDeltaSinceRead: 0,
        hadWindowedRead: false,
      },
      tmpRepo,
    );
    assert.match(newFileDiag ?? "", /syntax regression in brand-new\.ts/);

    // 3. End-to-end model-info nested codemode parity:
    //    - nested exit 127 emits [repo facts]
    //    - nested zero-test warning cleared by later same-scope pass
    //    - nested failed edit recovered by later edit drops noisy retry notice
    const activeLeaf = { current: "leaf" };
    const branches = new Map<string, SessionEntry[]>([["leaf", []]]);
    const harness = createHarness(tmpRepo, branches, activeLeaf);
    harness.emit("turn_start", {});
    harness.emit("tool_call", {
      toolCallId: "cm-root",
      toolName: "codemode",
      input: { code: "..." },
    });
    // Nested exit 127
    harness.emit("tool_call", {
      toolCallId: "cm-root/1",
      parentToolCallId: "cm-root",
      toolName: "bash",
      input: { command: "jest" },
    });
    harness.emit("tool_result", {
      toolCallId: "cm-root/1",
      parentToolCallId: "cm-root",
      toolName: "bash",
      isError: true,
      details: { exitCode: 127 },
      content: [{ type: "text", text: "sh: 1: jest: command not found" }],
    });
    // Nested zero-test followed by same-scope genuine pass
    harness.emit("tool_call", {
      toolCallId: "cm-root/2",
      parentToolCallId: "cm-root",
      toolName: "bash",
      input: { command: "pytest tests/" },
    });
    harness.emit("tool_result", {
      toolCallId: "cm-root/2",
      parentToolCallId: "cm-root",
      toolName: "bash",
      isError: false,
      details: { exitCode: 0 },
      content: [
        { type: "text", text: "collected 0 items\nno tests ran in 0.01s" },
      ],
    });
    harness.emit("tool_call", {
      toolCallId: "cm-root/3",
      parentToolCallId: "cm-root",
      toolName: "bash",
      input: { command: "pytest tests/" },
    });
    harness.emit("tool_result", {
      toolCallId: "cm-root/3",
      parentToolCallId: "cm-root",
      toolName: "bash",
      isError: false,
      details: { exitCode: 0 },
      content: [{ type: "text", text: "=== 4 passed in 0.10s ===" }],
    });
    // Nested failed edit immediately recovered by fallback edit
    harness.emit("tool_call", {
      toolCallId: "cm-root/4",
      parentToolCallId: "cm-root",
      toolName: "edit",
      input: { path: "obj.ts", oldText: "missing" },
    });
    harness.emit("tool_result", {
      toolCallId: "cm-root/4",
      parentToolCallId: "cm-root",
      toolName: "edit",
      input: { path: "obj.ts", oldText: "missing" },
      isError: true,
      content: [
        { type: "text", text: "Could not find the exact text in obj.ts." },
      ],
    });
    harness.emit("tool_call", {
      toolCallId: "cm-root/5",
      parentToolCallId: "cm-root",
      toolName: "edit",
      input: { path: "obj.ts", oldText: "b: 2" },
    });
    harness.emit("tool_result", {
      toolCallId: "cm-root/5",
      parentToolCallId: "cm-root",
      toolName: "edit",
      input: { path: "obj.ts", oldText: "b: 2" },
      isError: false,
      content: [{ type: "text", text: "Edited obj.ts" }],
    });
    const cmRes = toolResultEntry(
      "tr-cm",
      null,
      "cm-root",
      "codemode",
      "Script completed\nWall time 0.2 seconds\nOutput:\ndone",
      false,
    );
    const turnOut = harness.emit("turn_end", {
      outcome: "completed",
      turnIndex: 1,
      toolResults: [{ role: "toolResult", toolCallId: "cm-root" }],
      toolResultEntryIds: ["tr-cm"],
      entries: [],
      context: { contextEntries: [toProjected(cmRes)] },
    }) as
      | {
          entries: Array<{
            replacement?: { content: Array<{ text: string }> };
          }>;
        }
      | undefined;
    assert.ok(turnOut);
    const joined = turnOut.entries[0]!.replacement!.content.map(
      (b) => b.text,
    ).join("\n");
    assert.match(joined, /\[repo facts: package\.json scripts: test/);
    assert.doesNotMatch(joined, /0 tests executed/);
    assert.doesNotMatch(joined, /overwrote obj\.ts/);

    // 4. Cross-turn codemode body dedup (ignoring variable Wall time) + clipped shell anchor safety + mixed-content notice preservation.
    const bigPayload = `${"line-alpha-beta-gamma-0123456789\n".repeat(600)}`;
    const cm1Text = `Script completed\nWall time 0.4 seconds\nOutput:\n${bigPayload}`;
    const cm2Text = `Script completed\nWall time 1.9 seconds\nOutput:\n${bigPayload}`;
    const cmDedupPlan = planTurnEndContextFolding({
      contextEntries: [
        toProjected(
          toolResultEntry("cm-e1", null, "cm-c1", "codemode", cm1Text, false),
        ),
        toProjected(
          toolResultEntry("cm-e2", null, "cm-c2", "codemode", cm2Text, false),
        ),
      ],
      currentTurnToolResultIds: new Set(["cm-e2"]),
    });
    const cmDedupEdit = cmDedupPlan.edits.find((e) => e.targetId === "cm-e2");
    assert.ok(
      cmDedupEdit,
      "identical cross-turn codemode body must deduplicate",
    );
    const cmDedupText = (
      cmDedupEdit!.replacement?.content as Array<{ text: string }>
    )[0]!.text;
    assert.match(
      cmDedupText,
      /^Script completed\nWall time 1\.9 seconds\nOutput:\n\[deduped codemode output/,
    );

    // Same-turn clipped 1st shell result must NOT become an intact anchor for 2nd identical shell result!
    const floodText = Array.from(
      { length: 280 },
      (_, i) => `req #${i} status=200 latency=1.10s worker=alpha`,
    ).join("\n");
    const sameTurnFloodPlan = planTurnEndContextFolding({
      contextEntries: [
        toProjected(
          toolResultEntry("sh-1", null, "tc-sh1", "bash", floodText, false),
        ),
        toProjected(
          toolResultEntry("sh-2", null, "tc-sh2", "bash", floodText, false),
        ),
      ],
      currentTurnToolResultIds: new Set(["sh-1", "sh-2"]),
    });
    const sh2Edit = sameTurnFloodPlan.edits.find((e) => e.targetId === "sh-2");
    assert.ok(sh2Edit);
    const sh2Text = (
      sh2Edit!.replacement?.content as Array<{ text: string }>
    )[0]!.text;
    assert.doesNotMatch(
      sh2Text,
      /byte-identical.*sh-1/,
      "clipped turn-0 result must not be cited as intact visible anchor",
    );

    // Mixed-content (text + image) codemode result preserves trailing nested notice.
    const mixedEntry: SessionEntry = {
      type: "message",
      id: "cm-mix",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc-mix",
        toolName: "codemode",
        content: [
          { type: "text", text: "rendered chart" },
          { type: "image", data: "AA==", mimeType: "image/png" },
        ],
        isError: false,
        timestamp: 1,
      },
    } as SessionEntry;
    const mixedPlan = planTurnEndContextFolding({
      contextEntries: [toProjected(mixedEntry)],
      currentTurnToolResultIds: new Set(["cm-mix"]),
      turn0NestedNoticesByRoot: new Map([
        ["tc-mix", ["[repo facts: package.json scripts: test]"]],
      ]),
    });
    const mixedEdit = mixedPlan.edits.find((e) => e.targetId === "cm-mix");
    assert.ok(
      mixedEdit,
      "mixed-content codemode result must keep nested notices",
    );
    assert.equal((mixedEdit!.replacement?.content as unknown[]).length, 3);
  } finally {
    await fs.rm(tmpRepo, { recursive: true, force: true });
  }
});

test("a successful tail without pytest counts cannot record a pass in either memory", () => {
  const branch = [
    assistantCallEntry("a", null, "tc", "bash", {
      command: "pytest | tail -n 1",
    }),
    toolResultEntry("r", "a", "tc", "bash", "done", false, { exitCode: 0 }),
  ];
  assert.match(buildCompactionLedger({ branch }).xml, /-> UNCERTAIN/);
  assert.match(
    buildBranchLessons({ abandonedEntries: branch }).xml,
    /-> UNKNOWN/,
  );
});

test("nested edits compare the final file to the first ordered baseline only", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "turn-edits-"));
  try {
    const file = path.join(cwd, "value.ts");
    const valid = "export const value = 1;";
    const invalid = "export const value = ;";
    const run = async (final: string, overlap = false) => {
      await fs.writeFile(file, valid);
      const { emit } = createHarness(cwd, new Map(), { current: "leaf" });
      emit("turn_start", {});
      emit("tool_call", { toolName: "codemode", toolCallId: "cm", input: {} });
      const edit = (id: string) => ({
        toolName: "edit",
        toolCallId: id,
        parentToolCallId: "cm",
        input: { path: "value.ts" },
      });
      const finish = (id: string) =>
        emit("tool_result", { ...edit(id), isError: false, content: [] });
      emit("tool_call", edit("a"));
      await fs.writeFile(file, invalid);
      if (!overlap) finish("a");
      emit("tool_call", edit("b"));
      await fs.writeFile(file, final);
      finish("b");
      if (overlap) finish("a");
      const result = toolResultEntry(
        "r",
        null,
        "cm",
        "codemode",
        "done",
        false,
      );
      return JSON.stringify(
        emit("turn_end", {
          outcome: "completed",
          turnIndex: 1,
          toolResults: [{ role: "toolResult", toolCallId: "cm" }],
          toolResultEntryIds: ["r"],
          entries: [],
          context: { contextEntries: [toProjected(result)] },
        }) ?? {},
      );
    };
    assert.ok((await run(invalid + "\n")).includes(POST_EDIT_SYNTAX_MARKER));
    assert.ok(!(await run(valid)).includes(POST_EDIT_SYNTAX_MARKER));
    assert.ok(!(await run(invalid, true)).includes(POST_EDIT_SYNTAX_MARKER));
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
