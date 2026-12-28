import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { probeDeliverableInvariants } from "../../../extensions/model-info/deliverable-probe.ts";
import { buildWorkspaceMap } from "../../../extensions/model-info/workspace-map.ts";

test("workspace facts ignore prompt paths and Python keywords", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-ag-map-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "package.json"), "{}");
  fs.writeFileSync(
    path.join(dir, "planner.ts"),
    "export function internalSignature() {}",
  );
  const options = {
    maxChars: 2200,
    prompt: "Use Python with planner.ts and data.db",
  };
  const map = buildWorkspaceMap(dir, options);
  assert.ok(map?.includes("planner.ts"));
  assert.equal(map, buildWorkspaceMap(dir, { maxChars: 2200 }));
  assert.doesNotMatch(map ?? "", /internalSignature|py=/);
});

test("Wave AG-2: deliverable physical invariant probe handles JSONC, multiline RFC-4180 CSV, non-JSON .map, SQLite headers", () => {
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
