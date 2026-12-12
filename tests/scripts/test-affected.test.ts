import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  getChangedFiles,
  parseArgs,
  selectAffectedTests,
  // @ts-expect-error The affected test selector is a JavaScript module without declarations.
} from "../../scripts/test-affected.mjs";

function makeRepoFixture() {
  const root = mkdtempSync(join(tmpdir(), "openpi-test-affected-"));
  for (const dir of [
    "extensions/alpha",
    "web/ui/src",
    "tests/extensions/alpha",
    "tests/web",
    "docs",
  ]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  writeFileSync(
    join(root, "extensions/alpha/leaf.ts"),
    "export const leaf = 1;\n",
  );
  writeFileSync(
    join(root, "extensions/alpha/mid.ts"),
    'import { leaf } from "./leaf.ts";\nexport const mid = leaf + 1;\n',
  );
  writeFileSync(
    join(root, "tests/extensions/alpha/mid.test.ts"),
    'import { mid } from "../../../extensions/alpha/mid.ts";\nconsole.log(mid);\n',
  );
  writeFileSync(
    join(root, "web/ui/src/widget.tsx"),
    "export const Widget = () => null;\n",
  );
  writeFileSync(
    join(root, "tests/web/widget.spec.ts"),
    'import { Widget } from "../../web/ui/src/widget";\nconsole.log(Widget);\n',
  );
  writeFileSync(join(root, "docs/guide.md"), "# Guide\n");
  return root;
}

test("selectAffectedTests walks reverse imports transitively and handles direct test edits", () => {
  const root = makeRepoFixture();
  try {
    const transitive = selectAffectedTests({
      root,
      changedFiles: ["extensions/alpha/leaf.ts"],
    });
    assert.equal(transitive.mode, "affected");
    assert.deepEqual(transitive.nodeTests, [
      "tests/extensions/alpha/mid.test.ts",
    ]);
    assert.deepEqual(transitive.vitestTests, []);

    const ui = selectAffectedTests({
      root,
      changedFiles: ["web/ui/src/widget.tsx"],
    });
    assert.equal(ui.mode, "affected");
    assert.deepEqual(ui.nodeTests, []);
    assert.deepEqual(ui.vitestTests, ["tests/web/widget.spec.ts"]);

    const direct = selectAffectedTests({
      root,
      changedFiles: ["tests/extensions/alpha/mid.test.ts"],
    });
    assert.equal(direct.mode, "affected");
    assert.deepEqual(direct.nodeTests, ["tests/extensions/alpha/mid.test.ts"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("selectAffectedTests fails safe to full suite on core config changes and reports zero on docs changes", () => {
  const root = makeRepoFixture();
  try {
    const core = selectAffectedTests({
      root,
      changedFiles: ["package.json", "docs/guide.md"],
    });
    assert.equal(core.mode, "full");
    assert.match(core.reason, /package\.json/);
    assert.deepEqual(core.nodeTests, ["tests/extensions/alpha/mid.test.ts"]);
    assert.deepEqual(core.vitestTests, ["tests/web/widget.spec.ts"]);

    const docsOnly = selectAffectedTests({
      root,
      changedFiles: ["docs/guide.md"],
    });
    assert.equal(docsOnly.mode, "none");
    assert.match(docsOnly.reason, /0 tests affected/);
    assert.deepEqual(docsOnly.nodeTests, []);
    assert.deepEqual(docsOnly.vitestTests, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseArgs validates --base and --dry-run flags", () => {
  assert.deepEqual(parseArgs([]), { base: undefined, dryRun: false });
  assert.deepEqual(parseArgs(["--dry-run", "--base", "main"]), {
    base: "main",
    dryRun: true,
  });
  assert.deepEqual(parseArgs(["--base=HEAD~1"]), {
    base: "HEAD~1",
    dryRun: false,
  });
  assert.throws(() => parseArgs(["--base"]), /Missing ref/);
  assert.throws(() => parseArgs(["--unknown"]), /Unknown argument/);
});

test("getChangedFiles preserves unescaped non-ASCII paths from git", () => {
  const root = mkdtempSync(join(tmpdir(), "openpi-test-affected-git-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    });
  try {
    git("init", "-q", "-b", "main");
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs", "指南.md"), "# initial\n");
    git("add", ".");
    git("commit", "-qm", "initial");
    writeFileSync(join(root, "docs", "指南.md"), "# updated\n");
    writeFileSync(join(root, "docs", "新文档.md"), "# untracked\n");
    assert.deepEqual(getChangedFiles({ root }), [
      "docs/指南.md",
      "docs/新文档.md",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
