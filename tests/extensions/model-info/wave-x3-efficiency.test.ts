import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import modelInfo from "../../../extensions/model-info/index.ts";
import {
  collapseCarriageReturnProgress,
  projectTurn0ShellOutput,
} from "../../../extensions/model-info/output-projection.ts";
import { buildWorkspaceMap } from "../../../extensions/model-info/workspace-map.ts";

test("wave X.3: buildWorkspaceMap produces bounded depth-2 summary ignoring noise dirs and freezes across turns for KV-cache safety", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-wsmap-"));
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
    fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(dir, "Makefile"), "test:\n\techo ok\n");
    fs.writeFileSync(
      path.join(dir, "src", "solver.cpp"),
      "int main() {\n  return 0;\n}\n",
    );
    fs.writeFileSync(
      path.join(dir, "tests", "test_solver.py"),
      "def test_ok():\n    assert True\n",
    );
    fs.writeFileSync(
      path.join(dir, "node_modules", "pkg", "index.js"),
      "module.exports = 1;\n",
    );

    const map = buildWorkspaceMap(dir);
    assert.ok(map);
    assert.ok(map.includes("src/: solver.cpp (3L)"));
    assert.ok(map.includes("tests/: test_solver.py (2L)"));
    assert.ok(map.includes("Makefile (2L)"));
    assert.ok(!map.includes("node_modules"));
    assert.ok(!map.includes(".git"));
    assert.ok(map.length <= 900);

    // Wire into model-info before_agent_start and verify it freezes across turns even if a new file appears.
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const pi = {
      on(event: string, handler: (...args: unknown[]) => unknown) {
        handlers.set(event, handler);
      },
      events: { on: () => () => {}, emit() {} },
      getThinkingLevel: () => "medium",
    } as unknown as ExtensionAPI;
    const ctx = {
      cwd: dir,
      model: { provider: "openai-codex", id: "gpt-6.3-astra", reasoning: true },
      getContextUsage: () => ({
        tokens: 2_000,
        contextWindow: 272_000,
        percent: 1,
      }),
      sessionManager: {
        getSessionId: () => "wsmap-sess",
        getBranch: () => [],
        getLeafId: () => null,
      },
    } as unknown as ExtensionContext;

    modelInfo(pi);
    handlers.get("session_start")?.({}, ctx);

    const turn1Opts = {
      selectedTools: ["read", "bash", "edit", "write"],
      sections: {} as Record<string, string>,
      promptGuidelines: [] as string[],
      skills: [],
    };
    handlers.get("before_agent_start")?.(
      { systemPrompt: "", systemPromptOptions: turn1Opts },
      ctx,
    );
    assert.equal(turn1Opts.sections.workspace_map, map);
    assert.equal(
      turn1Opts.promptGuidelines.length,
      0,
      "must not inject speculative promptGuidelines",
    );

    // Mutate workspace on disk; turn 2 must keep the exact frozen Turn-1 map for 100% KV-cache stability!
    fs.writeFileSync(path.join(dir, "new_file.txt"), "hello\n");
    const turn2Opts = {
      selectedTools: ["read", "bash", "edit", "write"],
      sections: {} as Record<string, string>,
      promptGuidelines: [] as string[],
      skills: [],
    };
    handlers.get("before_agent_start")?.(
      { systemPrompt: "", systemPromptOptions: turn2Opts },
      ctx,
    );
    assert.equal(
      turn2Opts.sections.workspace_map,
      map,
      "workspace_map must remain frozen across turns for KV-cache prefix stability",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("wave X.3: Turn-0 projection collapses \\r progress overwrites losslessly on both small and medium outputs", () => {
  // 1. \r progress bar overwrite collapse (tqdm / cargo / pip)
  const progressFrames = Array.from(
    { length: 40 },
    (_, i) => `Downloading [${"#".repeat(i % 20)}] ${i * 2}%`,
  ).join("\r");
  const rawCr = `Starting build\n${progressFrames}\rDownloading [####################] 100%\nBuild succeeded\n`;
  const cr = collapseCarriageReturnProgress(rawCr);
  assert.ok(cr && cr.savedChars >= 512);
  assert.ok(cr.text.includes("Downloading [####################] 100%"));
  assert.ok(!cr.text.includes(" 2%\n"));

  const projectedCr = projectTurn0ShellOutput({
    rawText: rawCr,
    toolName: "bash",
    entryId: "e-cr",
    observation: { isError: false, exitCode: 0 },
  });
  assert.ok(projectedCr);
  assert.ok(projectedCr.projectedText.includes("progress overwrites"));
  assert.ok(projectedCr.projectedText.includes("Build succeeded"));

  // 2. \r progress spam before an error preserves the exact error message while dropping overwritten frames.
  const rawErrCr = `Compiling crate\n${progressFrames}\rerror[E0308]: mismatched types in src/main.rs:42\n`;
  const projectedErrCr = projectTurn0ShellOutput({
    rawText: rawErrCr,
    toolName: "bash",
    entryId: "e-err-cr",
    observation: { isError: true, exitCode: 1 },
  });
  assert.ok(projectedErrCr);
  assert.ok(
    projectedErrCr.projectedText.includes(
      "error[E0308]: mismatched types in src/main.rs:42",
    ),
  );
  assert.ok(projectedErrCr.savedChars >= 512);
});
