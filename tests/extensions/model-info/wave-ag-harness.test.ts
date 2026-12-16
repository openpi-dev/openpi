import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { probeDeliverableInvariants } from "../../../extensions/model-info/deliverable-probe.ts";
import { createStaleVerificationTracker } from "../../../extensions/model-info/verification-guard.ts";
import { buildWorkspaceMap } from "../../../extensions/model-info/workspace-map.ts";

test("Wave AG-1: Turn-0 prompt-conditioned workspace_map extracts safe sanitized outlines, handles sentence punctuation and >32KiB files, and rejects symlinks/external paths", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-ag-prewarm-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-ag-out-"));
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "other"), { recursive: true });
    // Large >32 KiB file with default-arg secret literal and multiline docstring trap
    fs.writeFileSync(
      path.join(dir, "src", "planner.py"),
      [
        '"""',
        "def fake_inside_docstring():",
        '"""',
        "class FlightPlanner:",
        '    def compute_weight(self, leg, api_token="TOP_SECRET_VALUE"):',
        "        return leg.weight + 42",
        "def solve_schedule(flights, limit=10):",
        "    secret_body = 'NEVER_INLINE_BODY'",
        "    return flights",
        `# ${"x".repeat(40_000)}`,
      ].join("\n"),
    );
    // Same-basename sibling in another dir: exact path match must exclude it!
    fs.writeFileSync(
      path.join(dir, "other", "planner.py"),
      "def wrong_sibling():\n    pass\n",
    );
    // Symlinked file mentioned in prompt MUST NOT be read
    const secretOutside = path.join(outside, "leak.py");
    fs.writeFileSync(secretOutside, "def leaked_fn():\n    pass\n");
    fs.symlinkSync(secretOutside, path.join(dir, "leak.py"));

    // External absolute path `/etc/external_only.py` must NOT match workspace `src/external_only.py`
    fs.writeFileSync(
      path.join(dir, "src", "external_only.py"),
      "def should_not_extract():\n    pass\n",
    );

    // Sentence-ending punctuation `src/planner.py.` must still match!
    const prompt = `Fix src/planner.py. Ignore ${path.join(outside, "external_only.py")} and leak.py.`;
    const map = buildWorkspaceMap(dir, {
      includeEnvSummary: true,
      prompt,
      maxChars: 2_200,
    });
    assert.ok(map);
    assert.ok(
      map.includes("# Outline src/planner.py:") &&
        map.includes("L4:class FlightPlanner") &&
        map.includes("L5:def compute_weight(self, leg, api_token)") &&
        map.includes("L7:def solve_schedule(flights, limit)"),
      `expected sanitized outline in map, got:\n${map}`,
    );
    assert.ok(
      !map.includes("TOP_SECRET_VALUE"),
      "must strip default-arg literal values",
    );
    assert.ok(
      !map.includes("fake_inside_docstring"),
      "must ignore declarations inside multiline docstrings",
    );
    assert.ok(
      !map.includes("NEVER_INLINE_BODY"),
      "must not inline function bodies",
    );
    assert.ok(
      !map.includes("wrong_sibling"),
      "exact path match must exclude same-basename sibling",
    );
    assert.ok(
      !map.includes("should_not_extract"),
      "external absolute path must not trigger workspace basename match",
    );
    assert.ok(
      !map.includes("leaked_fn"),
      "must not follow symlinked prompt-referenced file",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("Wave AG-2: deliverable physical invariant probe handles JSONC, multiline RFC-4180 CSV, non-JSON .map, SQLite headers, identity replacement, and starvation resistance", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-ag-deliv-"));
  const outside = fs.mkdtempSync(
    path.join(os.tmpdir(), "openpi-ag-deliv-out-"),
  );
  try {
    fs.mkdirSync(path.join(dir, "output"), { recursive: true });
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });

    // Valid files that MUST NOT false-positive:
    // 1. JSONC tsconfig.json with comments & trailing comma
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      '{\n  // comment\n  "compilerOptions": { "strict": true, }\n}\n',
    );
    // 2. Multiline quoted CSV field + escaped quotes
    fs.writeFileSync(
      path.join(dir, "output", "multiline.csv"),
      'id,description\n1,"first line\nsecond ""quoted"" line"\n2,plain\n',
    );
    // 3. Non-JSON C/C++ linker .map file
    fs.writeFileSync(
      path.join(dir, "output", "firmware.map"),
      "Archive member included to satisfy reference by file (symbol)\n",
    );
    // 4. Pre-existing empty CSV/JSONL (created: false) & py.typed marker (created: true)
    fs.writeFileSync(path.join(dir, "output", "empty_existing.csv"), "");
    fs.writeFileSync(path.join(dir, "py.typed"), "");
    // 5. Valid SQLite 100-byte header
    const validSqlite = Buffer.alloc(100);
    validSqlite.write("SQLite format 3\0", 0, "latin1");
    validSqlite.writeUInt16BE(4096, 16);
    fs.writeFileSync(path.join(dir, "output", "ok.sqlite"), validSqlite);

    // Real external escape path pointing directly to the random outside fixture
    const extBad = path.join(outside, "ext.json");
    fs.writeFileSync(extBad, '{"secret_token": broken');
    const relEscape = path.relative(dir, extBad).split(path.sep).join("/");
    fs.symlinkSync(extBad, path.join(dir, "output", "sym.json"));

    const cleanFindings = probeDeliverableInvariants(
      dir,
      new Map([
        ["tsconfig.json", { created: false }],
        ["output/multiline.csv", { created: true }],
        ["output/firmware.map", { created: true }],
        ["output/empty_existing.csv", { created: false }],
        ["py.typed", { created: true }],
        ["output/ok.sqlite", { created: true }],
        ["output/sym.json", { created: true }],
        [relEscape, { created: true }],
      ]),
    );
    assert.deepEqual(
      cleanFindings,
      [],
      `valid deliverables & rejected escapes must produce zero findings, got: ${JSON.stringify(cleanFindings)}`,
    );

    // Real defects that MUST be flagged (without leaking raw file secrets!):
    fs.writeFileSync(
      path.join(dir, "output", "secret_bad.json"),
      '{"api_key": "DO_NOT_LEAK_SECRET", ',
    );
    fs.writeFileSync(
      path.join(dir, "output", "unterminated.csv"),
      'id,desc\n1,"unterminated field\n2,ok\n',
    );
    fs.writeFileSync(
      path.join(dir, "output", "corrupt.sqlite"),
      "NOT_A_SQLITE_HEADER_AT_ALL_" + "x".repeat(100),
    );
    const badFindings = probeDeliverableInvariants(
      dir,
      new Map([
        ["output/secret_bad.json", { created: true }],
        ["output/unterminated.csv", { created: false }],
        ["output/corrupt.sqlite", { created: false }],
      ]),
    );
    assert.equal(badFindings.length, 3);
    assert.ok(
      badFindings[0]!.includes("secret_bad.json has invalid JSON syntax"),
    );
    assert.ok(
      !badFindings[0]!.includes("DO_NOT_LEAK_SECRET"),
      "JSON diagnostic must never leak raw file content",
    );
    assert.ok(badFindings[1]!.includes("unterminated quoted field"));
    assert.ok(badFindings[2]!.includes("does not have a valid SQLite header"));

    // Starvation test + real absolute-path mutation provenance + identity replacement:
    const tracker = createStaleVerificationTracker();
    // Register 12 ordinary .ts edits first — must NOT starve output/secret_bad.json!
    for (let i = 0; i < 12; i++) {
      const tsPath = path.join(dir, "src", `mod${i}.ts`);
      fs.writeFileSync(tsPath, `export const x${i} = ${i};\n`);
      tracker.observeSessionDeliverable(tsPath, { created: false, cwd: dir });
    }
    tracker.observeSessionDeliverable(
      path.join(dir, "output", "secret_bad.json"),
      { created: false, cwd: dir },
    );
    const settleNotice = tracker.checkBeforeSettle({
      cwd: dir,
      isProjectTrusted: true,
    });
    assert.ok(
      settleNotice?.includes("secret_bad.json has invalid JSON syntax"),
      `ordinary source edits must not starve malformed JSON deliverable, got: ${settleNotice}`,
    );

    // External replacement (new inode) invalidates session deliverable identity!
    const tracker2 = createStaleVerificationTracker();
    const replacedPath = path.join(dir, "output", "replaced.json");
    fs.writeFileSync(replacedPath, '{"ok": true}');
    tracker2.observeSessionDeliverable("output/replaced.json", {
      created: true,
      cwd: dir,
    });
    const tmpNew = path.join(dir, "output", "replaced.json.new");
    fs.writeFileSync(tmpNew, "{corrupt_by_external_process");
    fs.renameSync(tmpNew, replacedPath);
    assert.equal(
      tracker2.checkBeforeSettle({ cwd: dir, isProjectTrusted: true }),
      null,
      "externally replaced inode must invalidate stale session deliverable identity",
    );

    // Generated data JSON under output/ after passing `npx tsc --noEmit` must NOT
    // falsely nag to re-run TypeScript typecheck (real Wave AF react-lead-form catch!),
    // while corrupt output/*.json IS still caught by deliverable-probe!
    const tracker3 = createStaleVerificationTracker();
    tracker3.observeToolCall({
      toolCallId: "e-ts",
      toolName: "edit",
      input: { path: "src/mod0.ts" },
    });
    tracker3.observeToolResult({
      toolCallId: "e-ts",
      toolName: "edit",
      isError: false,
    });
    tracker3.observeToolCall({
      toolCallId: "tsc-1",
      toolName: "bash",
      input: { command: "npx tsc --noEmit" },
    });
    tracker3.observeToolResult({
      toolCallId: "tsc-1",
      toolName: "bash",
      isError: false,
      content: [{ type: "text", text: "" }],
      details: { exitCode: 0 },
    });
    fs.writeFileSync(
      path.join(dir, "output", "submission.json"),
      '{"status":"ok"}\n',
    );
    tracker3.observeShellWorkspaceMutations(["output/submission.json"], {
      createdPaths: ["output/submission.json"],
      cwd: dir,
    });
    assert.equal(
      tracker3.checkBeforeSettle({ cwd: dir, isProjectTrusted: true }),
      null,
      "valid output/*.json data generation after passing tsc must stay silent",
    );

    // Wave AG.1 live catch (react-lead-form): `npx tsc && npm test && npm run build && npm run submit`
    // emits `dist/` artifacts + `output/*.json` without changing source code; it must NOT bump
    // source `mutationSeq` or trigger a bogus `[verification] workspace files modified` loop!
    const tracker4 = createStaleVerificationTracker();
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    const distFile = path.join(dir, "dist", "app.js");
    const nowSec = Date.now() / 1_000;
    fs.writeFileSync(distFile, "console.log('built');\n");
    fs.utimesSync(distFile, nowSec - 10, nowSec - 10);
    tracker4.observeToolCall({
      toolCallId: "e-src-4",
      toolName: "edit",
      input: { path: "src/mod0.ts" },
    });
    tracker4.observeToolResult({
      toolCallId: "e-src-4",
      toolName: "edit",
      isError: false,
    });
    tracker4.observeToolCall({
      toolCallId: "compound-4",
      toolName: "bash",
      input: {
        command: "npx tsc && npm test && npm run build && npm run submit",
      },
    });
    tracker4.observeToolResult({
      toolCallId: "compound-4",
      toolName: "bash",
      isError: false,
      content: [{ type: "text", text: "Tests 20 passed (20)\n" }],
      details: { exitCode: 0 },
    });
    tracker4.observeShellWorkspaceMutations(["output/submission.json"], {
      createdPaths: ["output/submission.json"],
      artifactChangedPaths: ["dist/app.js"],
      cwd: dir,
      toolCallId: "compound-4",
    });
    assert.equal(
      tracker4.checkBeforeSettle({ cwd: dir, isProjectTrusted: true }),
      null,
      "pure dist/ build artifact updates must not invalidate passing verification",
    );

    // Direct write to a derived artifact must also leave source verification freshness intact.
    tracker4.observeToolCall({
      toolCallId: "w-dist-4",
      toolName: "write",
      input: { path: "dist/app.js" },
    });
    tracker4.observeToolResult({
      toolCallId: "w-dist-4",
      toolName: "write",
      isError: false,
    });
    assert.equal(
      tracker4.checkBeforeSettle({ cwd: dir, isProjectTrusted: true }),
      null,
      "direct artifact write must not trigger stale-verification loop",
    );

    // Subsequent real source edit after build STILL flags stale derived artifact via artifactCausalSeq!
    const srcMod0 = path.join(dir, "src", "mod0.ts");
    fs.writeFileSync(srcMod0, "export const x = 2;\n");
    fs.utimesSync(srcMod0, nowSec, nowSec);
    tracker4.observeToolCall({
      toolCallId: "e-src-5",
      toolName: "edit",
      input: { path: "src/mod0.ts" },
    });
    tracker4.observeToolResult({
      toolCallId: "e-src-5",
      toolName: "edit",
      isError: false,
    });
    tracker4.observeToolCall({
      toolCallId: "v-5",
      toolName: "bash",
      input: { command: "npx tsc && npm test" },
    });
    tracker4.observeToolResult({
      toolCallId: "v-5",
      toolName: "bash",
      isError: false,
      content: [{ type: "text", text: "Tests 20 passed (20)\n" }],
      details: { exitCode: 0 },
    });
    const staleArtNotice = tracker4.checkBeforeSettle({
      cwd: dir,
      isProjectTrusted: true,
    });
    assert.ok(
      staleArtNotice?.includes("[workspace] Derived artifact(s)") &&
        staleArtNotice.includes("dist/app.js"),
      `expected stale artifact notice after later source edit, got: ${staleArtNotice}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
