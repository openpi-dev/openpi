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
    assert.ok(map.includes("src/: solver.cpp (27B)"));
    assert.ok(map.includes("tests/: test_solver.py (31B)"));
    assert.match(map, /Makefile \(\d+B\)/);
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
      isProjectTrusted: () => true,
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

    // Untrusted projects must NEVER receive an automatic workspace_map in system prompt.
    const untrustedCtx = {
      ...ctx,
      isProjectTrusted: () => false,
    } as unknown as ExtensionContext;
    const untrustedOpts = {
      selectedTools: ["read", "bash", "edit", "write"],
      sections: {} as Record<string, string>,
      promptGuidelines: [] as string[],
      skills: [],
    };
    handlers.get("before_agent_start")?.(
      { systemPrompt: "", systemPromptOptions: untrustedOpts },
      untrustedCtx,
    );
    assert.equal(untrustedOpts.sections.workspace_map, undefined);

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

    // Strict maxChars cap holds even with very long filenames on the first line.
    const longDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "openpi-wsmap-long-"),
    );
    try {
      fs.mkdirSync(path.join(longDir, "alpha"));
      for (let i = 0; i < 6; i++) {
        fs.writeFileSync(
          path.join(
            longDir,
            "alpha",
            `${"very_long_filename_segment_".repeat(5)}${i}.ts`,
          ),
          "export const x = 1;\n",
        );
      }
      const capped = buildWorkspaceMap(longDir, { maxChars: 120 });
      assert.ok(capped && capped.length <= 120);
    } finally {
      fs.rmSync(longDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("wave X.3: Turn-0 projection collapses repetitive \\r progress frames with locator while preserving diagnostics and non-progress CR data", () => {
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
    fullOutputPath: "/tmp/offload-cr.log",
  });
  assert.ok(projectedCr);
  assert.ok(projectedCr.projectedText.includes("progress overwrites"));
  assert.ok(projectedCr.projectedText.includes("raw entry: e-cr"));
  assert.ok(projectedCr.projectedText.includes("/tmp/offload-cr.log"));
  assert.ok(projectedCr.projectedText.includes("Build succeeded"));

  // 2. Interior diagnostic before progress frames on the same line is preserved.
  const rawErrCr = `Compiling crate\n${progressFrames}\rerror[E0308]: mismatched types in src/main.rs:42\rDownloading [####################] 100%\n`;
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

  // 3. Heterogeneous CR-delimited data is NOT collapsed.
  const crData = Array.from(
    { length: 40 },
    (_, i) =>
      `rec${i}_${"a".repeat(i % 7)}_${i % 2 === 0 ? "alpha" : "beta,gamma,delta"}:${i * 13}`,
  ).join("\r");
  assert.equal(collapseCarriageReturnProgress(crData), null);
});
