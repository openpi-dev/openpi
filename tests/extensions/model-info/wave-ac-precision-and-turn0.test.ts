import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  DEDUPED_OUTPUT_MARKER,
  planTurnEndContextFolding,
} from "../../../extensions/model-info/context-folding.ts";
import {
  classifySourceSyntax,
  diagnoseTurnEndPostEdit,
  POST_EDIT_IGNORED_MARKER,
  POST_EDIT_SYNTAX_MARKER,
  preloadGitIgnoredTargets,
} from "../../../extensions/model-info/edit-diagnostics.ts";
import { createResourceMeterTracker } from "../../../extensions/model-info/resource-meter.ts";
import {
  classifyVerificationCommand,
  createStaleVerificationTracker,
} from "../../../extensions/model-info/verification-guard.ts";
import { buildWorkspaceMap } from "../../../extensions/model-info/workspace-map.ts";
import {
  extractTailVerificationSegments,
  shellCommandMayMutate,
} from "../../../extensions/model-info/workspace-mutation-probe.ts";

test("wave AC-1: compound tail scopes, concurrent attribution, binary/data exclusion, read-only hardening, and compaction P75 retention", () => {
  const isVerif = (seg: string) =>
    classifyVerificationCommand(seg).isVerification;

  // AB-01 / AC-04: `pytest && python generate.py && tsc --noEmit` and `;` boundary only promote `tsc --noEmit`.
  assert.deepEqual(
    extractTailVerificationSegments(
      "pytest && python3 generate.py && tsc --noEmit",
      isVerif,
    ),
    ["tsc --noEmit"],
  );
  assert.deepEqual(
    extractTailVerificationSegments(
      "python3 generate.py && bun run check; tsc --noEmit",
      isVerif,
    ),
    ["tsc --noEmit"],
  );
  const compoundTracker = createStaleVerificationTracker();
  compoundTracker.observeToolCall({
    toolCallId: "c1",
    toolName: "bash",
    input: { command: "pytest && python3 generate.py && tsc --noEmit" },
  });
  compoundTracker.observeToolResult({
    toolCallId: "c1",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "5 passed in 0.1s" }],
  });
  compoundTracker.observeShellWorkspaceMutations(["src/generated.ts"], {
    withinPassingVerification: true,
    toolCallId: "c1",
    tailVerificationSegments: ["tsc --noEmit"],
  });
  const staleNotice = compoundTracker.checkBeforeSettle();
  assert.match(
    staleNotice ?? "",
    /passed earlier.*src\/generated\.ts.*only.*tsc --noEmit/,
  );

  // AB-02: concurrent edit overlapping a compound verification cannot be silently cleared.
  const raceTracker = createStaleVerificationTracker();
  raceTracker.observeToolCall({
    toolCallId: "r-base",
    toolName: "bash",
    input: { command: "pytest" },
  });
  raceTracker.observeToolResult({
    toolCallId: "r-base",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "5 passed in 0.1s" }],
  });
  raceTracker.observeToolCall({
    toolCallId: "r-shell",
    toolName: "bash",
    input: { command: "python3 gen_a.py && pytest" },
  });
  raceTracker.observeToolCall({
    toolCallId: "r-edit",
    toolName: "edit",
    input: { path: "src/b.py" },
  });
  raceTracker.observeToolResult({
    toolCallId: "r-edit",
    toolName: "edit",
    isError: false,
  });
  raceTracker.observeToolResult({
    toolCallId: "r-shell",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "5 passed in 0.1s" }],
  });
  raceTracker.observeShellWorkspaceMutations(["src/a.py"], {
    withinPassingVerification: true,
    toolCallId: "r-shell",
    tailVerificationSegments: ["pytest"],
  });
  assert.match(
    raceTracker.checkBeforeSettle() ?? "",
    /src\/b\.py.*modified after the last passing check/,
  );

  // AB-03 / 1B: shell-generated data/binary artifacts count as workspace writes but never stale code verification.
  const dataTracker = createStaleVerificationTracker();
  dataTracker.observeToolCall({
    toolCallId: "d-test",
    toolName: "bash",
    input: { command: "pytest" },
  });
  dataTracker.observeToolResult({
    toolCallId: "d-test",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
    content: [{ type: "text", text: "10 passed" }],
  });
  dataTracker.observeShellWorkspaceMutations([
    "out/result.csv",
    "shards/shard_0.bin",
    "weights/model.npy",
    "weights/ckpt.pt",
  ]);
  assert.equal(dataTracker.getDeliverySnapshot().workspaceMutationCount, 4);
  assert.equal(dataTracker.checkBeforeSettle(), null);

  // AB-05: uniq and rg --pre are not treated as strictly read-only.
  assert.equal(shellCommandMayMutate("uniq input.txt output.py"), true);
  assert.equal(shellCommandMayMutate("rg --pre ./helper.sh foo src/"), true);

  // AB-07: compaction resets context thresholds without wiping P75 pacing samples.
  const meter = createResourceMeterTracker();
  meter.observe({
    contextTokens: 20_000,
    contextWindow: 128_000,
    turnIndex: 0,
    cachePercent: 90,
    cost: 0,
    elapsedMs: 40_000,
    lastTurnMs: 40_000,
  });
  meter.observe({
    contextTokens: 36_000,
    contextWindow: 128_000,
    turnIndex: 1,
    cachePercent: 90,
    cost: 0,
    elapsedMs: 80_000,
    lastTurnMs: 40_000,
  });
  assert.equal(meter.getPacingSnapshot().p75TurnMs, 40_000);
  meter.resetContextThresholds();
  assert.equal(meter.getPacingSnapshot().p75TurnMs, 40_000);
});

test("wave AC-2: two-pass priority workspace-map surfaces manifests/src/tests ahead of dot-dirs and assets", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-ac2-map-"));
  try {
    for (const d of [
      ".agents",
      ".github",
      "assets",
      "benchmarks",
      "docs",
      "src",
      "tests",
      "scripts",
    ]) {
      fs.mkdirSync(path.join(dir, d), { recursive: true });
    }
    for (let i = 0; i < 20; i++) {
      fs.writeFileSync(path.join(dir, "assets", `img_${i}.png`), "png");
      fs.writeFileSync(path.join(dir, ".agents", `s_${i}.md`), "# s\n");
      fs.writeFileSync(path.join(dir, "docs", `doc_${i}.md`), "# d\n");
    }
    fs.writeFileSync(path.join(dir, "package.json"), '{"name":"demo"}\n');
    fs.writeFileSync(path.join(dir, "Makefile"), "test:\n\tpytest\n");
    fs.writeFileSync(
      path.join(dir, "src", "engine.ts"),
      "export const x = 1;\n",
    );
    fs.writeFileSync(
      path.join(dir, "tests", "engine.test.ts"),
      "export const t = 1;\n",
    );
    fs.writeFileSync(
      path.join(dir, "scripts", "build.mjs"),
      "console.log(1)\n",
    );

    const map = buildWorkspaceMap(dir);
    assert.ok(map);
    assert.ok(map.length <= 1_100, `expected <= 1100 chars, got ${map.length}`);
    assert.ok(
      map.includes("Makefile") && map.includes("package.json"),
      `root manifests must be surfaced: ${map}`,
    );
    assert.ok(
      map.includes("src/: engine.ts") && map.includes("tests/: engine.test.ts"),
      `src and tests must be expanded ahead of .agents/assets: ${map}`,
    );
    assert.ok(
      map.indexOf("src/:") < map.indexOf(".agents/"),
      `src must precede .agents: ${map}`,
    );
    // AC-10: tiny maxChars on large workspace still returns non-empty bounded content.
    const tiny = buildWorkspaceMap(dir, { maxChars: 10 });
    assert.ok(tiny !== null && tiny.length > 0 && tiny.length <= 10);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("wave AC-2: read-only codemode nestedCalls preserves dedup anchors and WebSocket API freezes historical prefix up to 80%", () => {
  const repeatedBody = Array.from(
    { length: 80 },
    (_, i) => `export const line_${i} = ${i}; // repeated module content`,
  ).join("\n");

  const entries: Parameters<
    typeof planTurnEndContextFolding
  >[0]["contextEntries"][number][] = [
    {
      sourceEntry: {
        type: "message",
        id: "a1",
        parentId: null,
        timestamp: "2026-01-01T00:00:00Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc1",
              name: "read",
              arguments: { path: "src/mod.ts" },
            },
          ],
          api: "openai-codex-responses",
          provider: "openai-codex",
          model: "test",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason: "toolUse",
          timestamp: 0,
        },
      },
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc1",
              name: "read",
              arguments: { path: "src/mod.ts" },
            },
          ],
          api: "openai-codex-responses",
          provider: "openai-codex",
          model: "test",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason: "toolUse",
          timestamp: 0,
        },
      ],
    },
    {
      sourceEntry: {
        type: "message",
        id: "r1",
        parentId: "a1",
        timestamp: "2026-01-01T00:00:01Z",
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "read",
          content: [{ type: "text", text: repeatedBody }],
          isError: false,
          timestamp: 1,
        },
      },
      messages: [
        {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "read",
          content: [{ type: "text", text: repeatedBody }],
          isError: false,
          timestamp: 1,
        },
      ],
    },
    {
      sourceEntry: {
        type: "message",
        id: "a2",
        parentId: "r1",
        timestamp: "2026-01-01T00:00:02Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc2",
              name: "codemode",
              arguments: { code: "tools.bash({ command: 'ls' })" },
            },
          ],
          api: "openai-codex-responses",
          provider: "openai-codex",
          model: "test",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason: "toolUse",
          timestamp: 2,
        },
      },
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc2",
              name: "codemode",
              arguments: { code: "tools.bash({ command: 'ls' })" },
            },
          ],
          api: "openai-codex-responses",
          provider: "openai-codex",
          model: "test",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason: "toolUse",
          timestamp: 2,
        },
      ],
    },
    {
      sourceEntry: {
        type: "message",
        id: "r2",
        parentId: "a2",
        timestamp: "2026-01-01T00:00:03Z",
        message: {
          role: "toolResult",
          toolCallId: "tc2",
          toolName: "codemode",
          content: [{ type: "text", text: "ok" }],
          details: {
            calls: [{ name: "bash", args: "{command:'ls'}", status: "ok" }],
          },
          nestedCalls: {
            complete: true,
            calls: [
              { name: "bash", arguments: { command: "ls" }, status: "ok" },
            ],
          },
          isError: false,
          timestamp: 3,
        } as never,
      },
      messages: [
        {
          role: "toolResult",
          toolCallId: "tc2",
          toolName: "codemode",
          content: [{ type: "text", text: "ok" }],
          isError: false,
          timestamp: 3,
        },
      ],
    },
    {
      sourceEntry: {
        type: "message",
        id: "a3",
        parentId: "r2",
        timestamp: "2026-01-01T00:00:04Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc3",
              name: "read",
              arguments: { path: "src/mod.ts" },
            },
          ],
          api: "openai-codex-responses",
          provider: "openai-codex",
          model: "test",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason: "toolUse",
          timestamp: 4,
        },
      },
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc3",
              name: "read",
              arguments: { path: "src/mod.ts" },
            },
          ],
          api: "openai-codex-responses",
          provider: "openai-codex",
          model: "test",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason: "toolUse",
          timestamp: 4,
        },
      ],
    },
    {
      sourceEntry: {
        type: "message",
        id: "r3",
        parentId: "a3",
        timestamp: "2026-01-01T00:00:05Z",
        message: {
          role: "toolResult",
          toolCallId: "tc3",
          toolName: "read",
          content: [{ type: "text", text: repeatedBody }],
          isError: false,
          timestamp: 5,
        },
      },
      messages: [
        {
          role: "toolResult",
          toolCallId: "tc3",
          toolName: "read",
          content: [{ type: "text", text: repeatedBody }],
          isError: false,
          timestamp: 5,
        },
      ],
    },
  ];

  // Read-only codemode call with nestedCalls MUST preserve r1 as a dedup anchor for r3!
  const plan = planTurnEndContextFolding({
    contextEntries: entries,
    currentTurnToolResultIds: new Set(["r3"]),
    contextTokens: 150_000,
    contextWindow: 272_000,
    providerApi: "openai-codex-responses",
  });
  assert.equal(plan.edits.length, 1);
  assert.equal(plan.edits[0]?.targetId, "r3");
  const r3Content = JSON.stringify(plan.edits[0]?.replacement);
  assert.ok(r3Content.includes(DEDUPED_OUTPUT_MARKER));
});

test("wave AC-2: Python/Shell syntax regression and batch git check-ignore", () => {
  assert.equal(
    classifySourceSyntax("app.py", "def f(x):\n    return x + 1\n").kind,
    "valid",
  );
  const badPy = classifySourceSyntax("app.py", "def f(x)\n    return x\n");
  assert.equal(badPy.kind, "syntax_error");
  assert.equal(badPy.line, 1);

  if (process.platform !== "win32") {
    assert.equal(
      classifySourceSyntax("run.sh", "if true; then echo ok; fi\n").kind,
      "valid",
    );
    assert.equal(
      classifySourceSyntax(
        "run.sh",
        "#!/usr/bin/env bash\nitems=(a b c)\necho ${items[0]}\n",
      ).kind,
      "valid",
    );
    assert.equal(
      classifySourceSyntax(
        "script.bash",
        "items=(one two three)\necho ${#items[@]}\n",
      ).kind,
      "valid",
    );
    const badSh = classifySourceSyntax("run.sh", "if true; then echo ok\n");
    assert.equal(badSh.kind, "syntax_error");
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-ac2-git-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    fs.writeFileSync(path.join(dir, ".gitignore"), "*.gen.py\n");
    const ignoredFile = path.join(dir, "out.gen.py");
    const trackedFile = path.join(dir, "main.py");
    fs.writeFileSync(ignoredFile, "x = 1\n");
    fs.writeFileSync(trackedFile, "def broken(\n");

    preloadGitIgnoredTargets([ignoredFile, trackedFile], dir);

    const noted = new Set<string>();
    const ignoredDiag = diagnoseTurnEndPostEdit(
      {
        toolCallId: "e1",
        toolName: "write",
        rawPath: "out.gen.py",
        absPath: ignoredFile,
        preSyntax: "valid",
        preLineCount: 1,
        turnEditCountOnFile: 1,
        runEditCountSinceFullRead: 0,
        cumulativeLineDeltaSinceRead: 0,
        hadWindowedRead: false,
        lastCallLineDelta: 0,
        hunks: [],
      },
      dir,
      noted,
    );
    assert.ok(ignoredDiag?.includes(POST_EDIT_IGNORED_MARKER));

    const pySyntaxDiag = diagnoseTurnEndPostEdit(
      {
        toolCallId: "e2",
        toolName: "edit",
        rawPath: "main.py",
        absPath: trackedFile,
        preSyntax: "valid",
        preLineCount: 1,
        turnEditCountOnFile: 1,
        runEditCountSinceFullRead: 1,
        cumulativeLineDeltaSinceRead: 0,
        hadWindowedRead: false,
        lastCallLineDelta: 0,
        hunks: [],
      },
      dir,
      noted,
    );
    assert.ok(pySyntaxDiag?.includes(POST_EDIT_SYNTAX_MARKER));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
