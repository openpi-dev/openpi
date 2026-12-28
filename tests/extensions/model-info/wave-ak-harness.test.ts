import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { probeDeliverableInvariants } from "../../../extensions/model-info/deliverable-probe.ts";
import { projectTurn0ShellOutput } from "../../../extensions/model-info/output-projection.ts";
import { buildSoftSplitCodemodePlan } from "../../../extensions/model-info/soft-split-codemode.ts";

test("Wave AK-P0: codemode structured single-line JSON return values are NOT chopped by Stage 0 monsterClipMode", () => {
  const payload = JSON.stringify({
    sweep: Array.from({ length: 120 }, (_, i) => ({
      id: i,
      wavelength_nm: 1550 + i * 0.4,
      crosstalk_db: -32.5 - (i % 7) * 0.1,
      feasible: true,
    })),
  });
  assert.ok(payload.length > 5_000 && payload.length < 24 * 1024);

  // Structured JSON object from codemode must NOT be clipped by monsterClipMode!
  const cmProjected = projectTurn0ShellOutput({
    rawText: payload,
    toolName: "codemode",
    entryId: "e1",
  });
  assert.equal(cmProjected, null);

  // Minified non-JSON monster line from bash is still clipped cleanly
  const minifiedJs = `var a=1;${"function f(x){return x+1;}".repeat(300)}`;
  const bashProjected = projectTurn0ShellOutput({
    rawText: minifiedJs,
    toolName: "bash",
    entryId: "e2",
  });
  assert.ok(bashProjected?.projectedText.includes("clipped"));
});

test("Wave AK-P0: deliverable-probe catches NaN and Infinity literals in CSV/TSV deliverables", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-wave-ak-csv-"));
  try {
    fs.writeFileSync(
      path.join(dir, "bad.csv"),
      "sample,activity\nS1,12.5\nS2,NaN\n",
    );
    const longRows = ["id,val", "1,NaN"];
    for (let i = 2; i <= 250; i++) longRows.push(`${i},${i * 1.5}`);
    fs.writeFileSync(
      path.join(dir, "long_bad.csv"),
      `${longRows.join("\n")}\n`,
    );
    fs.writeFileSync(
      path.join(dir, "quoted_good.csv"),
      'id,note\n1,"before,NaN,after"\n2,"Infinity"\n',
    );
    fs.writeFileSync(
      path.join(dir, "good.csv"),
      "sample,activity\nS1,12.5\nS2,19.1\n",
    );
    const bad = probeDeliverableInvariants(
      dir,
      new Map([
        ["bad.csv", { created: true }],
        ["long_bad.csv", { created: true }],
      ]),
    );
    assert.equal(bad.length, 2);
    assert.ok(bad[0]?.includes("NaN"));
    assert.ok(bad[1]?.includes("NaN"));
    assert.deepEqual(
      probeDeliverableInvariants(
        dir,
        new Map([
          ["good.csv", { created: true }],
          ["quoted_good.csv", { created: true }],
        ]),
      ),
      [],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave AK-P0: Read-Split keeps bash visible in <tools>", () => {
  const plan = buildSoftSplitCodemodePlan({
    selectedTools: [
      "read",
      "bash",
      "edit",
      "write",
      "grep",
      "find",
      "ls",
      "codemode",
    ],
    codemodeMode: "on",
  });
  assert.ok(plan);
  assert.deepEqual(plan.omittedSnippetTools, ["read", "grep", "find", "ls"]);
  assert.ok(!plan.codemodeToolsSection.includes("### `bash`"));
  assert.ok(plan.codemodeToolsSection.includes("direct `bash`"));
  const modelOnlyBash = buildSoftSplitCodemodePlan({
    selectedTools: ["read", "bash", "grep", "edit", "codemode"],
    allTools: [
      { name: "read", exposure: "direct" },
      {
        name: "bash",
        exposure: "model-only",
        sourceInfo: { path: "/ext/guarded.ts" },
      },
      { name: "grep", exposure: "direct" },
      { name: "edit", exposure: "direct" },
      {
        name: "codemode",
        exposure: "model-only",
        sourceInfo: { path: "builtin:codemode" },
      },
    ],
    codemodeMode: "on",
  });
  assert.ok(modelOnlyBash);
  assert.ok(modelOnlyBash.codemodeToolsSection.includes("direct `bash`"));
  assert.ok(!modelOnlyBash.codemodeToolsSection.includes("tools.bash()"));
});

test("Wave AK-P1: Read-Split stays active on Pi default 4-tool loadout (read, bash, edit, write + codemode)", () => {
  const defaultLoadout = buildSoftSplitCodemodePlan({
    selectedTools: ["read", "bash", "edit", "write", "codemode"],
    codemodeMode: "on",
  });
  assert.ok(
    defaultLoadout,
    "Read-Split must activate even when `read` is the only eligible discovery tool",
  );
  assert.deepEqual(defaultLoadout.omittedSnippetTools, ["read"]);
  assert.ok(defaultLoadout.codemodeToolsSection.includes("### `read`"));
  assert.ok(
    defaultLoadout.codemodeToolsSection.includes(
      "comparing multiple candidates",
    ),
  );
});
