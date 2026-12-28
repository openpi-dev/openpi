import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { planTurnEndContextFolding } from "../../../extensions/model-info/context-folding.ts";
import {
  parseUnifiedPatchChangedLineSpans,
  parseUnifiedPatchHunks,
  rebaseEditedLineRanges,
} from "../../../extensions/model-info/edit-diagnostics.ts";
import {
  diagnoseShellFailureEnvironment,
  PROJECTED_OUTPUT_MARKER,
} from "../../../extensions/model-info/output-projection.ts";
import { isWorkspaceScratchFilePath } from "../../../extensions/model-info/verification-guard.ts";
import { buildWorkspaceMap } from "../../../extensions/model-info/workspace-map.ts";
import { createWorkspaceMutationProbe } from "../../../extensions/model-info/workspace-mutation-probe.ts";
import { createAgentToolSurface } from "../../../extensions/subagents/src/wire-schema.ts";

test("Wave AF-1: workspace_map validates executables, rejects symlinks/FIFOs, bounds huge dist/, and protects src/", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-af-wsmap-"));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-af-out-"));
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    fs.mkdirSync(path.join(dir, ".venv", "bin"), { recursive: true });
    fs.mkdirSync(path.join(dir, "node_modules", ".bin", "tsc"), {
      recursive: true,
    }); // Directory trap — must NOT be reported as runnable binary
    fs.writeFileSync(
      path.join(dir, "src", "index.ts"),
      "export const x = 1;\n",
    );
    fs.writeFileSync(path.join(dir, "dist", "bundle.js.map"), '{"version":3}');

    // Executable .venv/bin/pytest MUST be reported with exact workspace-relative path
    const pytestBin = path.join(dir, ".venv", "bin", "pytest");
    fs.writeFileSync(pytestBin, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(pytestBin, 0o755);

    // Non-executable .venv/bin/python MUST NOT be reported
    const nonExecPy = path.join(dir, ".venv", "bin", "python");
    fs.writeFileSync(nonExecPy, "#!/bin/sh\n");
    fs.chmodSync(nonExecPy, 0o644);

    // Dangling symlink vitest MUST NOT be reported
    fs.symlinkSync(
      path.join(outsideDir, "nonexistent-vitest"),
      path.join(dir, "node_modules", ".bin", "vitest"),
    );

    // Symlinked package.json pointing outside workspace MUST NOT be read
    const outsidePkg = path.join(outsideDir, "package.json");
    fs.writeFileSync(
      outsidePkg,
      JSON.stringify({ scripts: { test: "SECRET_OUTSIDE" } }),
    );
    fs.symlinkSync(outsidePkg, path.join(dir, "package.json"));

    // Real Makefile in workspace is read safely when package.json symlink is rejected
    fs.writeFileSync(path.join(dir, "Makefile"), "build:\n\techo ok\n");

    const map = buildWorkspaceMap(dir, { includeEnvSummary: true });
    assert.ok(map);
    assert.ok(map.includes("dist/"), `expected dist/ unmasked, got:\n${map}`);
    assert.ok(map.includes("bins=.venv/bin/pytest"), `got:\n${map}`);
    if (process.platform !== "win32") {
      assert.ok(!map.includes(".venv/bin/python"), "non-exec bin leaked");
    }
    assert.ok(!map.includes("vitest"), "dangling symlink bin leaked");
    assert.ok(!map.includes("tsc"), "directory trap leaked as bin");
    assert.ok(!map.includes("scripts="), "symlinked package.json was read");
    assert.ok(map.includes("make=build"), `expected Makefile target:\n${map}`);
    assert.ok(!map.includes("vcs=none"), "must not falsely claim vcs=none");
    assert.ok(!map.includes("budget="), "volatile budget must not be frozen");

    // Ancestor .git detection inside nested subdirectory
    const gitRoot = path.join(dir, "repo");
    const nested = path.join(gitRoot, "sub");
    fs.mkdirSync(path.join(gitRoot, ".git"), { recursive: true });
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, "app.py"), "x = 1\n");
    const nestedMap = buildWorkspaceMap(nested, { includeEnvSummary: true });
    assert.ok(
      nestedMap?.includes("vcs=git"),
      `expected ancestor vcs=git:\n${nestedMap}`,
    );

    // FIFO package.json MUST NOT hang buildWorkspaceMap on POSIX
    if (process.platform !== "win32") {
      const fifoDir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-af-fifo-"));
      try {
        fs.writeFileSync(path.join(fifoDir, "index.ts"), "export {};\n");
        execFileSync("mkfifo", [path.join(fifoDir, "package.json")]);
        const t0 = performance.now();
        const fifoMap = buildWorkspaceMap(fifoDir, { includeEnvSummary: true });
        const elapsedMs = performance.now() - t0;
        assert.ok(fifoMap?.includes("index.ts"));
        assert.ok(!fifoMap?.includes("scripts="));
        assert.ok(
          elapsedMs < 500,
          `FIFO manifest probe took ${elapsedMs}ms (must never block)`,
        );
      } finally {
        fs.rmSync(fifoDir, { recursive: true, force: true });
      }
    }

    // Small workspace priority: build/ long filenames must never evict src/
    const smallTight = fs.mkdtempSync(
      path.join(os.tmpdir(), "openpi-af-tight-"),
    );
    try {
      fs.mkdirSync(path.join(smallTight, "build"), { recursive: true });
      fs.mkdirSync(path.join(smallTight, "src"), { recursive: true });
      for (let i = 0; i < 8; i++) {
        fs.writeFileSync(
          path.join(
            smallTight,
            "build",
            `generated_artifact_chunk_very_long_name_${i}.js`,
          ),
          "x",
        );
      }
      fs.writeFileSync(
        path.join(smallTight, "src", "main.ts"),
        "export const a = 1;\n",
      );
      const tightMap = buildWorkspaceMap(smallTight, {
        maxChars: 240,
        includeEnvSummary: false,
      });
      assert.ok(
        tightMap?.includes("src/"),
        `build/ evicted src/:\n${tightMap}`,
      );
    } finally {
      fs.rmSync(smallTight, { recursive: true, force: true });
    }

    // Huge dist/ triggers bounded early-stop without starving src/
    const hugeDist = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-af-huge-"));
    try {
      fs.mkdirSync(path.join(hugeDist, "src"), { recursive: true });
      fs.mkdirSync(path.join(hugeDist, "dist"), { recursive: true });
      fs.writeFileSync(
        path.join(hugeDist, "src", "core.ts"),
        "export const y = 2;\n",
      );
      for (let i = 0; i < 200; i++) {
        fs.writeFileSync(path.join(hugeDist, "dist", `chunk-${i}.js`), "0");
      }
      const hugeMap = buildWorkspaceMap(hugeDist, { includeEnvSummary: true });
      assert.ok(hugeMap?.includes("src/: core.ts"), `src starved:\n${hugeMap}`);
      assert.ok(hugeMap?.includes("dist/"), `dist missing:\n${hugeMap}`);
    } finally {
      fs.rmSync(hugeDist, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("Wave AF-2: codemode fast projection enforces passed verification & ok mutations; patch spans rebase accurately and respect Git clean/untracked status", () => {
  const offloadRootDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "openpi-af-fold-"),
  );
  try {
    // 3.5 KiB passing pytest output (above 2.5 KiB fast test gate, below 12 KiB general gate)
    const passingBody = [
      ...Array.from(
        { length: 45 },
        (_, i) =>
          `tests/test_dispatch.py::test_route_constraint_${String(i).padStart(2, "0")} PASSED [100%]`,
      ),
      "============================== 45 passed in 0.42s ==============================",
    ].join("\n");
    const header = "Script completed\nWall time 0.5 seconds\nOutput:\n";
    const makeCodemode = (editStatus: "ok" | "error") => ({
      role: "toolResult" as const,
      toolCallId: "cm-eb-1",
      toolName: "codemode",
      isError: false,
      content: [
        { type: "text" as const, text: header },
        { type: "text" as const, text: passingBody },
      ],
      nestedCalls: {
        complete: true,
        calls: [
          {
            id: "n1",
            name: "edit",
            arguments: { path: "dispatch.py" },
            status: editStatus,
          },
          {
            id: "n2",
            name: "bash",
            arguments: { command: "pytest -v" },
            status: "ok" as const,
          },
        ],
      },
    });

    // 1. Positive control: edit status=ok + verificationOutcome="passed" -> projects at 2.5 KiB gate
    const okMsg = makeCodemode("ok");
    const planPass = planTurnEndContextFolding({
      contextEntries: [
        {
          sourceEntry: { id: "e-cm-eb", type: "message", message: okMsg },
          messages: [okMsg],
        } as never,
      ],
      currentTurnToolResultIds: new Set(["e-cm-eb"]),
      turn0ShellObservations: new Map([
        ["cm-eb-1", { isError: false, verificationOutcome: "passed" }],
      ]),
      offloadRootDir,
      sessionScope: "af-sess-pass",
    });
    const passEdit = planPass.edits.find((e) => e.targetId === "e-cm-eb");
    assert.ok(
      passEdit,
      "expected verified-passed edit+bash codemode to project",
    );
    assert.ok(
      (passEdit.replacement as { content: Array<{ text: string }> }).content
        .map((c) => c.text)
        .join("\n")
        .includes(PROJECTED_OUTPUT_MARKER),
    );

    // 2. Negative control (P2-08): missing verificationOutcome MUST NOT hit fast 2.5 KiB gate
    const planUnknown = planTurnEndContextFolding({
      contextEntries: [
        {
          sourceEntry: { id: "e-cm-eb", type: "message", message: okMsg },
          messages: [okMsg],
        } as never,
      ],
      currentTurnToolResultIds: new Set(["e-cm-eb"]),
      turn0ShellObservations: new Map([["cm-eb-1", { isError: false }]]),
      offloadRootDir,
      sessionScope: "af-sess-unknown",
    });
    assert.equal(
      planUnknown.edits.find((e) => e.targetId === "e-cm-eb"),
      undefined,
      "unknown verificationOutcome must not trigger codemode fast projection",
    );

    // 3. Negative control (P2-08): verificationOutcome="failed" MUST NOT hit fast 2.5 KiB gate
    const planFailed = planTurnEndContextFolding({
      contextEntries: [
        {
          sourceEntry: { id: "e-cm-eb", type: "message", message: okMsg },
          messages: [okMsg],
        } as never,
      ],
      currentTurnToolResultIds: new Set(["e-cm-eb"]),
      turn0ShellObservations: new Map([
        ["cm-eb-1", { isError: false, verificationOutcome: "failed" }],
      ]),
      offloadRootDir,
      sessionScope: "af-sess-fail",
    });
    assert.equal(
      planFailed.edits.find((e) => e.targetId === "e-cm-eb"),
      undefined,
      "failed verificationOutcome must not trigger codemode fast projection",
    );

    // 4. Negative control (P2-10): nested edit with status="error" MUST NOT project lossily
    const errEditMsg = makeCodemode("error");
    const planErrEdit = planTurnEndContextFolding({
      contextEntries: [
        {
          sourceEntry: { id: "e-cm-eb", type: "message", message: errEditMsg },
          messages: [errEditMsg],
        } as never,
      ],
      currentTurnToolResultIds: new Set(["e-cm-eb"]),
      turn0ShellObservations: new Map([
        ["cm-eb-1", { isError: false, verificationOutcome: "passed" }],
      ]),
      offloadRootDir,
      sessionScope: "af-sess-erredit",
    });
    assert.equal(
      planErrEdit.edits.find((e) => e.targetId === "e-cm-eb"),
      undefined,
      "failed nested edit must block mixed codemode lossy projection",
    );

    // 5. Patch body changed-line parsing + rebasing (P2-11 & P2-12)
    const patch1 = [
      "@@ -96,9 +96,9 @@",
      " ctx96",
      " ctx97",
      " ctx98",
      " ctx99",
      "-old100",
      "+new100",
      " ctx101",
      " ctx102",
      " ctx103",
      " ctx104",
    ].join("\n");
    const spans1 = parseUnifiedPatchChangedLineSpans(patch1);
    assert.deepEqual(
      spans1,
      [[100, 100]],
      "must exclude 4 unchanged Pi context lines on each side",
    );

    // Subsequent edit inserts 50 lines at line 10 -> old line 100 rebases to 150!
    const patch2 = "@@ -10,1 +10,51 @@\n-old10\n+new10\n";
    const rebased = rebaseEditedLineRanges(
      spans1,
      parseUnifiedPatchHunks(patch2),
      [[10, 60]],
    );
    assert.deepEqual(rebased, [
      [10, 60],
      [150, 150],
    ]);

    // 6. Git clean/reverted tracked file vs untracked file (P2-13)
    const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-af-gitattr-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: gitDir });
      execFileSync("git", ["config", "user.email", "t@e.st"], { cwd: gitDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: gitDir });
      const tracked = path.join(gitDir, "tracked.py");
      fs.writeFileSync(tracked, "def run():\n    return 1 / 0\n");
      execFileSync("git", ["add", "tracked.py"], { cwd: gitDir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: gitDir });

      // Tracked file is clean vs HEAD (e.g. edited then reverted) -> MUST NOT fall back!
      const cleanDiag = diagnoseShellFailureEnvironment({
        cwd: gitDir,
        exitCode: 1,
        isError: true,
        rawOutput:
          'Traceback:\n  File "tracked.py", line 2, in run\nZeroDivisionError\n',
        mutatedAbsPaths: new Set([tracked]),
        alreadyEmittedManifestFacts: false,
        sessionEditedRangesByRelPath: new Map([["tracked.py", [[2, 2]]]]),
      });
      assert.equal(
        cleanDiag.notice,
        undefined,
        "clean tracked file reverted to HEAD must not attribute stale in-memory ranges",
      );

      // Untracked file in the same Git repo DOES get per-file in-memory attribution!
      const untracked = path.join(gitDir, "new_helper.py");
      fs.writeFileSync(untracked, "def f():\n    return 1 / 0\n");
      const untrackedDiag = diagnoseShellFailureEnvironment({
        cwd: gitDir,
        exitCode: 1,
        isError: true,
        rawOutput:
          'Traceback:\n  File "new_helper.py", line 2, in f\nZeroDivisionError\n',
        mutatedAbsPaths: new Set([untracked]),
        alreadyEmittedManifestFacts: false,
        sessionEditedRangesByRelPath: new Map([["new_helper.py", [[1, 2]]]]),
      });
      assert.ok(
        untrackedDiag.notice?.includes("new_helper.py:2") &&
          untrackedDiag.notice.includes("overlaps session-edited lines"),
        `expected untracked file attribution, got: ${untrackedDiag.notice}`,
      );
    } finally {
      fs.rmSync(gitDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(offloadRootDir, { recursive: true, force: true });
  }
});

test("Wave AF-3: real shell mutation probe distinguishes artifacts and scratch files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-af-settle-"));
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
    const srcPath = path.join(dir, "src", "app.ts");
    const testPath = path.join(dir, "tests", "app.test.ts");
    fs.writeFileSync(srcPath, "export const v = 1;\n");
    fs.writeFileSync(testPath, "export const t = 1;\n");

    // 1. Real shell mutation probe observes shell-generated dist/ artifacts (P1-07)
    // AND shell-created scratch files (P2-16) WITHOUT polluting changedPaths with dist/!
    const probe = createWorkspaceMutationProbe();
    probe.ensureBaseline(dir);

    const nowSec = Date.now() / 1_000;
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    const artVendor = path.join(dir, "dist", "vendor.js");
    const artApp = path.join(dir, "dist", "app.js");
    fs.writeFileSync(artVendor, "console.log('vendor');\n");
    fs.utimesSync(artVendor, nowSec - 10, nowSec - 10);
    fs.writeFileSync(artApp, "console.log('app');\n");
    fs.utimesSync(artApp, nowSec - 8, nowSec - 8);

    const buildDiff = probe.diffAndAdvance(dir);
    assert.deepEqual(
      buildDiff.changedPaths,
      [],
      "dist/ outputs must not enter source changedPaths",
    );
    assert.ok(
      buildDiff.artifactChangedPaths.includes("dist/vendor.js") &&
        buildDiff.artifactChangedPaths.includes("dist/app.js"),
      `expected shell build artifacts captured, got: ${JSON.stringify(buildDiff.artifactChangedPaths)}`,
    );

    // Shell creates tmp_verify.py during verification
    const shellScratch = path.join(dir, "tmp_verify.py");
    fs.writeFileSync(shellScratch, "print('ok')\n");
    const scratchDiff = probe.diffAndAdvance(dir);
    assert.ok(scratchDiff.createdPaths.includes("tmp_verify.py"));
    assert.equal(isWorkspaceScratchFilePath("reproduce.py"), false);
    assert.equal(isWorkspaceScratchFilePath("reproduction.md"), false);
    assert.equal(isWorkspaceScratchFilePath("reprocessor.ts"), false);
    assert.equal(isWorkspaceScratchFilePath("tmp_probe.py"), true);
    assert.equal(isWorkspaceScratchFilePath("scratch_check.js"), true);
    assert.equal(isWorkspaceScratchFilePath("a.out"), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave AF-4: agent wire-schema exposes optional boolean wait on spawn", () => {
  const surface = createAgentToolSurface();
  const props = (
    surface.parameters as {
      properties?: Record<string, { type?: string }>;
    }
  ).properties;
  assert.equal(props?.wait?.type, "boolean");
});
