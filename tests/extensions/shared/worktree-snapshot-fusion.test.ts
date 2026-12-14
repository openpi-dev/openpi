import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  cleanupSessionSnapshotRefs,
  createSnapshotWorktree,
  reclaimWorktree,
} from "../../../extensions/shared/worktree.ts";
import {
  applyWorkspaceHandoff,
  filterUnifiedDiff,
  formatWorkspaceHandoffHeader,
  parseWorkspaceHandoffArtifact,
  sealGenerationHandoff,
} from "../../../extensions/shared/workspace-handoff.ts";

function git(cwd: string, args: readonly string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function sha256File(filePath: string) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

test("createSnapshotWorktree captures MM + untracked state with zero parent index mutation, deduplicates S, and blocks untracked secrets", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-snap-fusion-"));
  const artifactRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "openpi-handoff-artifacts-"),
  );
  try {
    git(repo, ["init", "-q"]);
    git(repo, ["config", "core.autocrlf", "false"]);
    git(repo, ["config", "user.email", "test@openpi.local"]);
    git(repo, ["config", "user.name", "OpenPI Test"]);

    const initialLines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`);
    fs.writeFileSync(
      path.join(repo, "store.mjs"),
      `${initialLines.join("\n")}\n`,
      "utf8",
    );
    git(repo, ["add", "store.mjs"]);
    git(repo, ["commit", "-qm", "initial"]);
    const headBefore = git(repo, ["rev-parse", "HEAD"]).trim();

    // Create staged + unstaged (MM) on store.mjs, plus safe untracked codec.mjs and .env.example
    const stagedLines = [...initialLines];
    stagedLines[0] = "STAGED-HEADER";
    fs.writeFileSync(
      path.join(repo, "store.mjs"),
      `${stagedLines.join("\n")}\n`,
      "utf8",
    );
    git(repo, ["add", "store.mjs"]);

    const unstagedLines = [...stagedLines];
    unstagedLines[1] = "UNSTAGED-SECOND";
    fs.writeFileSync(
      path.join(repo, "store.mjs"),
      `${unstagedLines.join("\n")}\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(repo, "codec.mjs"),
      "export const VERSION = 1;\n",
      "utf8",
    );
    fs.writeFileSync(path.join(repo, ".env.example"), "PORT=3000\n", "utf8");

    // 1. Secret admission gate: untracked .env MUST fail closed before writing objects!
    fs.writeFileSync(
      path.join(repo, ".env"),
      "OPENAI_API_KEY=sk-super-secret-value-do-not-leak\n",
      "utf8",
    );
    const blocked = await createSnapshotWorktree({
      cwd: repo,
      label: "blocked",
      id: "0",
      sessionScope: "sess-1",
    });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.match(blocked.reason, /secret\/credential file \(\.env\)/);
    }
    // Verify the secret never entered .git/objects!
    const allObjects = git(repo, [
      "cat-file",
      "--batch-check",
      "--batch-all-objects",
    ]);
    for (const row of allObjects.split("\n").filter(Boolean)) {
      const [oid, kind] = row.split(" ");
      if (kind === "blob" && oid) {
        const content = git(repo, ["cat-file", "-p", oid]);
        assert.doesNotMatch(content, /sk-super-secret-value-do-not-leak/);
      }
    }
    fs.rmSync(path.join(repo, ".env"));

    // 2. Capture parent index SHA-256 & git status before spawning 2 parallel snapshots
    const indexPath = path.join(repo, ".git", "index");
    const indexShaBefore = sha256File(indexPath);
    const statusBefore = git(repo, ["status", "--porcelain=v1"]);
    assert.match(statusBefore, /^MM store\.mjs$/m);

    const snap1 = await createSnapshotWorktree({
      cwd: repo,
      label: "candidate-a",
      id: "1",
      sessionScope: "sess-1",
    });
    const snap2 = await createSnapshotWorktree({
      cwd: repo,
      label: "candidate-b",
      id: "2",
      sessionScope: "sess-1",
    });
    const snapEmpty = await createSnapshotWorktree({
      cwd: repo,
      label: "empty-observer",
      id: "3",
      sessionScope: "sess-1",
    });

    assert.equal(snap1.ok, true);
    assert.equal(snap2.ok, true);
    assert.equal(snapEmpty.ok, true);
    if (!snap1.ok || !snap2.ok || !snapEmpty.ok) return;

    // Parent .git/index, HEAD, and git status MUST be 100% untouched!
    assert.equal(sha256File(indexPath), indexShaBefore);
    assert.equal(git(repo, ["rev-parse", "HEAD"]).trim(), headBefore);
    assert.equal(git(repo, ["status", "--porcelain=v1"]), statusBefore);

    // Parallel snapshots share the exact same deduplicated baseline S != HEAD!
    assert.ok(snap1.worktree.baseSha);
    assert.notEqual(snap1.worktree.baseSha, headBefore);
    assert.equal(snap1.worktree.baseSha, snap2.worktree.baseSha);

    // Both isolated checkouts see the parent's dirty MM + untracked files
    assert.match(
      fs.readFileSync(path.join(snap1.worktree.path, "store.mjs"), "utf8"),
      /STAGED-HEADER\nUNSTAGED-SECOND/,
    );
    assert.equal(
      fs.readFileSync(path.join(snap1.worktree.path, "codec.mjs"), "utf8"),
      "export const VERSION = 1;\n",
    );

    // 3. Candidate A edits Hunk 1 (line 5) + adds helper.mjs (uncommitted!)
    const c1Lines = [...unstagedLines];
    c1Lines[4] = "CANDIDATE-A-LINE-5";
    fs.writeFileSync(
      path.join(snap1.worktree.path, "store.mjs"),
      `${c1Lines.join("\n")}\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(snap1.worktree.path, "helper.mjs"),
      "export const HELPER = true;\n",
      "utf8",
    );

    // Candidate B edits Hunk 1 differently (line 5) AND fixes Hunk 2 (line 19) + adds adversarial test!
    const c2Lines = [...unstagedLines];
    c2Lines[4] = "CANDIDATE-B-LINE-5-ALT";
    c2Lines[18] = "CANDIDATE-B-LINE-19-FIX";
    fs.writeFileSync(
      path.join(snap2.worktree.path, "store.mjs"),
      `${c2Lines.join("\n")}\n`,
      "utf8",
    );
    fs.mkdirSync(path.join(snap2.worktree.path, "test"), { recursive: true });
    fs.writeFileSync(
      path.join(snap2.worktree.path, "test", "adversarial.test.mjs"),
      "export const ADV_TEST = 42;\n",
      "utf8",
    );

    const handoff1 = await sealGenerationHandoff({
      worktree: { ...snap1.worktree, repoCwd: repo },
      subagentId: "sa-1",
      generation: 1,
      artifactRootDir: artifactRoot,
      sessionScope: "sess-1",
    });
    const handoff2 = await sealGenerationHandoff({
      worktree: { ...snap2.worktree, repoCwd: repo },
      subagentId: "sa-2",
      generation: 1,
      artifactRootDir: artifactRoot,
      sessionScope: "sess-1",
    });
    assert.ok(handoff1?.artifactPath);
    assert.ok(handoff2?.artifactPath);
    assert.equal(handoff1.changedFiles, 2);
    assert.equal(handoff2.changedFiles, 2);

    const headerText = formatWorkspaceHandoffHeader("sa-1", 1, handoff1);
    assert.match(headerText, /\[Workspace Handoff · snapshot/);
    assert.match(headerText, /Changed: 2 files/);

    const artifact1 = parseWorkspaceHandoffArtifact(
      fs.readFileSync(handoff1.artifactPath!, "utf8"),
    );
    const artifact2 = parseWorkspaceHandoffArtifact(
      fs.readFileSync(handoff2.artifactPath!, "utf8"),
    );

    // 4. Cross-child counterfactual test injection: inject Candidate B's adversarial test into Candidate A's worktree!
    const crossInject = await applyWorkspaceHandoff({
      patchText: artifact2.patch,
      targetCwd: snap1.worktree.path,
      paths: ["test/adversarial.test.mjs"],
    });
    assert.equal(crossInject.ok, true);
    assert.equal(
      fs.readFileSync(
        path.join(snap1.worktree.path, "test", "adversarial.test.mjs"),
        "utf8",
      ),
      "export const ADV_TEST = 42;\n",
    );

    // 5. Parent also makes a concurrent edit at line 11, then fuses Candidate A (all) + Candidate B (Hunk 2 on store.mjs)!
    const parentLive = [...unstagedLines];
    parentLive[10] = "PARENT-LIVE-LINE-11";
    fs.writeFileSync(
      path.join(repo, "store.mjs"),
      `${parentLive.join("\n")}\n`,
      "utf8",
    );

    const fuseA = await applyWorkspaceHandoff({
      patchText: artifact1.patch,
      targetCwd: repo,
    });
    assert.equal(fuseA.ok, true);

    // Find the hunk index in artifact2 corresponding to line 19 of store.mjs
    const hunkForLine19 = artifact2.hunksIndex.find(
      (h) => h.path === "store.mjs" && h.header.includes("-16,"),
    );
    assert.ok(hunkForLine19, "expected second hunk in store.mjs");

    const fuseBHunk2 = await applyWorkspaceHandoff({
      patchText: artifact2.patch,
      targetCwd: repo,
      paths: ["store.mjs"],
      hunks: [hunkForLine19.hunk],
    });
    assert.equal(fuseBHunk2.ok, true);

    // Parent .git/index MUST STILL BE 100% UNCHANGED byte-for-byte!
    assert.equal(sha256File(indexPath), indexShaBefore);

    const fusedStore = fs
      .readFileSync(path.join(repo, "store.mjs"), "utf8")
      .trim()
      .split("\n");
    assert.equal(fusedStore[0], "STAGED-HEADER");
    assert.equal(fusedStore[1], "UNSTAGED-SECOND");
    assert.equal(fusedStore[4], "CANDIDATE-A-LINE-5");
    assert.equal(fusedStore[10], "PARENT-LIVE-LINE-11");
    assert.equal(fusedStore[18], "CANDIDATE-B-LINE-19-FIX");
    assert.equal(
      fs.readFileSync(path.join(repo, "helper.mjs"), "utf8"),
      "export const HELPER = true;\n",
    );

    // 6. Conflict atomicity: applying Candidate B's conflicting Hunk 1 MUST fail cleanly with 0 working-tree or index corruption!
    const beforeConflictText = fs.readFileSync(
      path.join(repo, "store.mjs"),
      "utf8",
    );
    const conflictAttempt = await applyWorkspaceHandoff({
      patchText: artifact2.patch,
      targetCwd: repo,
      paths: ["store.mjs"],
      hunks: [1],
    });
    assert.equal(conflictAttempt.ok, false);
    assert.equal(
      fs.readFileSync(path.join(repo, "store.mjs"), "utf8"),
      beforeConflictText,
    );
    assert.doesNotMatch(beforeConflictText, /<<<<<<</);
    assert.equal(sha256File(indexPath), indexShaBefore);

    // 7. Empty snapshot worktree reclaims cleanly without --force!
    const emptyCleanup = await reclaimWorktree(repo, snapEmpty.worktree);
    assert.equal(emptyCleanup.removed, true);
    assert.equal(emptyCleanup.branchDeleted, true);

    await cleanupSessionSnapshotRefs(repo, "sess-1");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(artifactRoot, { recursive: true, force: true });
  }
});

test("hardened handoff v2: zero .env git-object leak, >75KiB multi-page chunked read, diff.noprefix + pathspec magic + CJK/space paths, and symlink/empty-filter guards", async () => {
  const { createReadTool, SessionManager } = await import(
    "@earendil-works/pi-coding-agent"
  );
  const { resolveVerifiedHandoffArtifact } = await import(
    "../../../extensions/subagents/src/evidence.ts"
  );
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-snap-hardened-"));
  const artifactRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "openpi-handoff-v2-"),
  );
  try {
    git(repo, ["init", "-q"]);
    git(repo, ["config", "core.autocrlf", "false"]);
    git(repo, ["config", "user.email", "test@openpi.local"]);
    git(repo, ["config", "user.name", "OpenPI Test"]);
    // Adversarial git config: diff.noprefix=true!
    git(repo, ["config", "diff.noprefix", "true"]);

    fs.writeFileSync(path.join(repo, "base.txt"), "initial\n", "utf8");
    git(repo, ["add", "base.txt"]);
    git(repo, ["commit", "-qm", "init"]);

    // NTFS forbids colons. Keep a literal glob path on Windows.
    const magicPath =
      process.platform === "win32" ? "[bad]magic.txt" : ":(bad)magic.txt";
    fs.writeFileSync(path.join(repo, magicPath), "magic-ok\n", "utf8");
    const snap = await createSnapshotWorktree({
      cwd: repo,
      label: "hardened",
      id: "h1",
      sessionScope: "sess-h2",
    });
    assert.equal(snap.ok, true);
    if (!snap.ok) return;
    assert.equal(
      fs.readFileSync(path.join(snap.worktree.path, magicPath), "utf8"),
      "magic-ok\n",
    );

    // Inside child worktree:
    // 1. Write an untracked `.env` with a unique sentinel secret -> MUST NEVER enter `.git/objects`!
    const secretSentinel = "SUPER_SECRET_NEVER_IN_GIT_OBJECT_STORE_987654321";
    fs.writeFileSync(
      path.join(snap.worktree.path, ".env"),
      `SECRET=${secretSentinel}\n`,
      "utf8",
    );
    // 2. Write a >80 KiB file + a CJK/space filename to verify v2 multi-chunk paging (>50 KiB read limit) & C-octal unquoting!
    const bigLines = Array.from(
      { length: 1_800 },
      (_, idx) => `export const ROW_${idx} = "${"payload_".repeat(6)}${idx}";`,
    ).join("\n");
    fs.writeFileSync(
      path.join(snap.worktree.path, "big-module.mjs"),
      `${bigLines}\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(snap.worktree.path, "中文 file.txt"),
      "unicode-space-ok\n",
      "utf8",
    );

    const handoff = await sealGenerationHandoff({
      worktree: { ...snap.worktree, repoCwd: repo },
      subagentId: "sa-9",
      childSessionId: "11111111-2222-4333-8444-555555555555",
      generation: 1,
      artifactRootDir: artifactRoot,
      sessionScope: "sess-h2",
    });
    assert.ok(handoff?.artifactPath);
    assert.ok(
      handoff.patchBytes > 75 * 1024,
      `expected >75KiB, got ${handoff.patchBytes}`,
    );
    assert.ok(
      handoff.untrackedSkipped?.some((s) => s.includes(".env")),
      "expected .env in untrackedSkipped",
    );

    // Verify ZERO git objects in repository contain `secretSentinel`!
    const allObjs = git(repo, ["rev-list", "--objects", "--all"]);
    const catCheck = execFileSync(
      "git",
      ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
      {
        cwd: repo,
        input: execFileSync(
          "git",
          ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"],
          { cwd: repo },
        ),
      },
    ).toString("utf8");
    for (const line of catCheck.split("\n").filter(Boolean)) {
      const [oid, type] = line.split(" ");
      if (type === "blob" && oid) {
        const blobContent = git(repo, ["cat-file", "-p", oid]);
        assert.equal(
          blobContent.includes(secretSentinel),
          false,
          `Leaked untracked .env secret into git blob ${oid}! (${allObjs.length})`,
        );
      }
    }

    // Stream the >80 KiB multi-line chunked artifact through Pi's REAL `createReadTool` (`50 KiB` per page)!
    const readTool = createReadTool(artifactRoot);
    const parentSm = SessionManager.inMemory();
    const originId = parentSm.appendMessage({
      role: "user",
      content: "spawn",
      timestamp: 1,
    });
    parentSm.appendCustomEntry("subagent-finished", {
      id: "sa-9",
      origin: "model",
      status: "done",
      elapsed: "1s",
      evidence: {
        generation: 1,
        sessionId: "11111111-2222-4333-8444-555555555555",
        startEntryId: null,
        endEntryId: "e1",
        parentSessionId: parentSm.getSessionId(),
        parentOriginEntryId: originId,
        parentBound: true,
        sealed: true,
        structured: { status: "not-run" },
        handoff,
      },
    });
    const resolved = await resolveVerifiedHandoffArtifact(
      {
        sessionManager: parentSm,
        executeTool: async (_name: string, args: Record<string, unknown>) => {
          try {
            const result = await readTool.execute("r1", args as never);
            return { result, isError: false };
          } catch (err) {
            return {
              result: {
                content: [{ type: "text", text: String(err) }],
                details: {},
              },
              isError: true,
            };
          }
        },
      } as never,
      { id: "sa-9" },
    );
    assert.equal(resolved.ok, true);
    if (!resolved.ok) return;

    // Empty filters fail closed
    assert.throws(() =>
      filterUnifiedDiff(resolved.artifact.patch, { paths: [] }),
    );
    assert.throws(() =>
      filterUnifiedDiff(resolved.artifact.patch, { hunks: [] }),
    );

    // Apply CJK + space filename cleanly even with diff.noprefix=true in repo!
    const applyUnicode = await applyWorkspaceHandoff({
      patchText: resolved.artifact.patch,
      targetCwd: repo,
      paths: ["中文 file.txt"],
    });
    assert.equal(applyUnicode.ok, true);
    assert.equal(
      fs.readFileSync(path.join(repo, "中文 file.txt"), "utf8"),
      "unicode-space-ok\n",
    );

    // Symlinked directory traversal fails closed!
    const outsideDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "openpi-outside-"),
    );
    try {
      fs.symlinkSync(
        outsideDir,
        path.join(repo, "symdir"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const maliciousPatch = [
        "diff --git a/symdir/pwn.txt b/symdir/pwn.txt",
        "new file mode 100644",
        "index 0000000000000000000000000000000000000000..e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
        "--- /dev/null",
        "+++ b/symdir/pwn.txt",
        "@@ -0,0 +1 @@",
        "+pwned",
        "",
      ].join("\n");
      const symAttempt = await applyWorkspaceHandoff({
        patchText: maliciousPatch,
        targetCwd: repo,
      });
      assert.equal(symAttempt.ok, false);
      assert.equal(fs.existsSync(path.join(outsideDir, "pwn.txt")), false);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(artifactRoot, { recursive: true, force: true });
  }
});

test("failed working-tree apply preserves concurrent external edits instead of rolling them back", {
  skip:
    process.platform === "win32" && "POSIX shell shim cannot intercept git.exe",
}, async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-rollback-race-"));
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-git-shim-"));
  const realGit = execFileSync("sh", ["-c", "command -v git"], {
    encoding: "utf8",
  }).trim();
  const originalPath = process.env.PATH;
  try {
    git(repo, ["init", "-q"]);
    git(repo, ["config", "core.autocrlf", "false"]);
    git(repo, ["config", "user.email", "test@openpi.local"]);
    git(repo, ["config", "user.name", "OpenPI Test"]);
    fs.writeFileSync(path.join(repo, "a.txt"), "a-original\n", "utf8");
    fs.writeFileSync(path.join(repo, "b.txt"), "b-original\n", "utf8");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-qm", "initial"]);
    const patchText = [
      "diff --git a/a.txt b/a.txt",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1 +1 @@",
      "-a-original",
      "+a-from-patch",
      "diff --git a/b.txt b/b.txt",
      "--- a/b.txt",
      "+++ b/b.txt",
      "@@ -1 +1 @@",
      "-b-original",
      "+b-from-patch",
      "diff --git a/new.txt b/new.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1 @@",
      "+new-from-patch",
      "",
    ].join("\n");

    // An external writer lands between the clean index-only preflight and the
    // working-tree apply: it edits a.txt and creates new.txt itself.
    const shim = path.join(shimDir, "git");
    fs.writeFileSync(
      shim,
      [
        "#!/bin/sh",
        'case " $* " in',
        '  *" --cached "*) ;;',
        `  *" apply "*"--3way"*) printf 'a-external-user-edit\\n' > a.txt; printf 'new-external-user-file\\n' > new.txt ;;`,
        "esac",
        `exec "${realGit}" "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    process.env.PATH = `${shimDir}${path.delimiter}${originalPath ?? ""}`;

    const result = await applyWorkspaceHandoff({
      patchText,
      targetCwd: repo,
    });
    process.env.PATH = originalPath;

    assert.equal(result.ok, false);
    assert.ok(!result.ok);
    assert.deepEqual([...(result.preservedPaths ?? [])].sort(), [
      "a.txt",
      "new.txt",
    ]);
    assert.match(result.reason, /rolled back patch writes; preserved/);
    assert.match(result.reason, /a\.txt/);
    assert.match(result.reason, /new\.txt/);
    // External work survives the failed apply's rollback byte-for-byte.
    assert.equal(
      fs.readFileSync(path.join(repo, "a.txt"), "utf8"),
      "a-external-user-edit\n",
    );
    assert.equal(
      fs.readFileSync(path.join(repo, "new.txt"), "utf8"),
      "new-external-user-file\n",
    );
    // The untouched path stays at its preimage.
    assert.equal(
      fs.readFileSync(path.join(repo, "b.txt"), "utf8"),
      "b-original\n",
    );
  } finally {
    process.env.PATH = originalPath;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(shimDir, { recursive: true, force: true });
  }
});
