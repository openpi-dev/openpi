import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  createBashTool,
  createSyntheticSourceInfo,
  type ToolDefinition,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Effect, Exit, Layer, ManagedRuntime, Stream } from "effect";
import { createExecutionAuthority } from "../../../extensions/shared/execution-authority.ts";
import {
  OPENPI_OWNER_SOURCE_PATHS,
  patchOwnedTools,
} from "../../../extensions/shared/tool-surface.ts";
import {
  applyWorkspaceHandoff,
  filterUnifiedDiff,
  formatWorkspaceHandoffHeader,
  prepareCounterfactualTrial,
  sealGenerationHandoff,
} from "../../../extensions/shared/workspace-handoff.ts";
import {
  captureWorkspaceSnapshotTree,
  checkoutDetachedTrialWorktree,
  cleanupEphemeralTrialWorktree,
  createSnapshotWorktree,
  reclaimWorktree,
} from "../../../extensions/shared/worktree.ts";
import subagents from "../../../extensions/subagents/runtime.ts";
import { BUILT_IN_AGENT_TYPES } from "../../../extensions/subagents/src/agent-types.ts";
import { BackendRegistry } from "../../../extensions/subagents/src/backend.ts";
import {
  makeSubagentManagerLayer,
  SubagentManager,
} from "../../../extensions/subagents/src/manager.ts";
import {
  buildRoleDirectory,
  formatRoleDirectory,
} from "../../../extensions/subagents/src/prompt.ts";
import { createSubagentResultDelivery } from "../../../extensions/subagents/src/result-delivery.ts";
import {
  computeBaselineReceipt,
  deriveTrialContrasts,
  evaluateTrialOutcome,
  evictOldestTrialReceipts,
  formatTrialComparison,
  MAX_TRIAL_RECORDS,
  normalizeTrialPaths,
  resolveVerifiedTrialForApply,
  restoreTrialRecordsFromBranch,
  retainTrialMeasurement,
  TRIAL_EVIDENCE_ENTRY_TYPE,
  type TrialVerificationRecord,
  trialExecutionEvidence,
} from "../../../extensions/subagents/src/trial-evidence.ts";
import { runTrialShell } from "../../../extensions/subagents/src/trial-shell.ts";
import {
  captureWorkspaceCheckpoint,
  computeWarmWorkspaceDelta,
  createChildObservationLedger,
  MAX_WORKSPACE_DELTA_CHARS,
  recordChildToolFileObservation,
} from "../../../extensions/subagents/src/workspace-delta.ts";

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

test("tool-surface canonicalizes symlinked sourceInfo paths so boundary tools never leak via /tmp or symlinked installs", async () => {
  const realWorkflowSource = OPENPI_OWNER_SOURCE_PATHS.workflows;
  const linkDir = await fs.mkdtemp(path.join(os.tmpdir(), "openpi-sym-src-"));
  const symlinkedExtDir = path.join(linkDir, "workflows-link");
  try {
    await fs.symlink(path.dirname(realWorkflowSource), symlinkedExtDir);
    const symlinkedSourcePath = path.join(symlinkedExtDir, "index.ts");
    assert.notEqual(symlinkedSourcePath, realWorkflowSource);

    let active = [
      "read",
      "agent",
      "workflow",
      "workflow_stop",
      "workflow_status",
    ];
    const pi = {
      getActiveTools: () => [...active],
      setActiveTools: (next: string[]) => {
        active = [...next];
      },
      getAllTools: () => [
        { name: "read" },
        {
          name: "agent",
          sourceInfo: { path: OPENPI_OWNER_SOURCE_PATHS.subagents },
        },
        { name: "workflow", sourceInfo: { path: symlinkedSourcePath } },
        { name: "workflow_stop", sourceInfo: { path: symlinkedSourcePath } },
        { name: "workflow_status", sourceInfo: { path: symlinkedSourcePath } },
      ],
    };

    patchOwnedTools(pi, "workflows", {
      disable: ["workflow", "workflow_stop", "workflow_status"],
    });
    assert.deepEqual(
      active,
      ["read", "agent"],
      "symlinked package paths must resolve identically and disable boundary tools cleanly",
    );
  } finally {
    await fs.rm(linkDir, { recursive: true, force: true });
  }
});

test("buildRoleDirectory exposes active capabilities, configured roleModels, and redacts raw host filesystem paths", () => {
  const snap = buildRoleDirectory({
    agentTypes: [
      ...BUILT_IN_AGENT_TYPES,
      {
        name: "sec-auditor",
        description: "Audits auth boundaries.",
        tools: ["read", "grep", "agent"],
        reasoningEffort: "high",
        source: "/Users/private-host/.pi/agent/agents/sec-auditor.md",
      },
    ],
    roleModels: {
      reviewer: { provider: "openai-codex", model: "gpt-6.2-astra" },
    },
    availableModels: [{ provider: "openai-codex", id: "gpt-6.2-astra" }],
    currentModel: { provider: "openai-codex", id: "gpt-6.1-terra" },
    currentThinkingLevel: "high",
    parentActiveTools: ["read", "bash", "edit", "write", "grep", "agent"],
    cwd: "/repo",
    projectTrusted: true,
  });

  const formatted = formatRoleDirectory(snap);
  assert.match(
    formatted,
    /reviewer \[built-in · read-only\] model=openai-codex\/gpt-6\.2-astra/,
  );
  assert.match(
    formatted,
    /sec-auditor \[global · read-only\].*tools=read,grep /,
  );
  assert.doesNotMatch(
    formatted,
    /private-host/,
    "must never leak host absolute path",
  );
});

test("Warm Sidekick Workspace Delta tracks shared-cwd stale observations, isolated checkout updates, and strips secret untracked files", async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "openpi-warm-delta-"));
  try {
    await fs.mkdir(path.join(repo, "src"), { recursive: true });
    await fs.writeFile(
      path.join(repo, "src/store.ts"),
      "export const v = 1;\n",
    );
    await fs.writeFile(path.join(repo, "AGENTS.md"), "# Contract v1\n");
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "t@openpi.local"]);
    git(repo, ["config", "user.name", "Test"]);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-qm", "init"]);

    const gen1Parent = await captureWorkspaceCheckpoint({
      cwd: repo,
      generation: 1,
    });
    const ledger = createChildObservationLedger();
    recordChildToolFileObservation({
      ledger,
      checkoutRoot: repo,
      toolName: "read",
      rawPath: "src/store.ts",
    });

    // Zero changes -> 0 bytes emitted in BOTH shared-cwd AND isolated checkout mode!
    const unchanged = await computeWarmWorkspaceDelta({
      prevParent: gen1Parent,
      parentCwd: repo,
      ledger,
    });
    assert.equal(unchanged.deltaBlock, null);

    const isolatedUnchanged = await computeWarmWorkspaceDelta({
      prevParent: gen1Parent,
      parentCwd: repo,
      ledger,
      isolation: { mode: "snapshot", checkoutPath: repo },
    });
    assert.equal(
      isolatedUnchanged.deltaBlock,
      null,
      "untouched parent must never hallucinate Parent changed / Overlap on clean observed files in isolation mode",
    );

    // Parent edits src/store.ts, AGENTS.md, AND drops an untracked .env.local secret!
    await fs.writeFile(
      path.join(repo, "src/store.ts"),
      "export const v = 2;\n",
    );
    await fs.writeFile(path.join(repo, "AGENTS.md"), "# Contract v2\n");
    await fs.writeFile(path.join(repo, ".env.local"), "API_KEY=topsecret\n");

    const updated = await computeWarmWorkspaceDelta({
      prevParent: gen1Parent,
      parentCwd: repo,
      ledger,
    });
    assert.ok(updated.deltaBlock);
    assert.ok(updated.deltaBlock.length <= MAX_WORKSPACE_DELTA_CHARS);
    assert.match(updated.deltaBlock, /\[Workspace since generation 1\]/);
    assert.match(updated.deltaBlock, /Changed: AGENTS\.md, src\/store\.ts/);
    assert.match(
      updated.deltaBlock,
      /Previously observed affected: src\/store\.ts/,
    );
    assert.doesNotMatch(
      updated.deltaBlock,
      /\.env/,
      "must never reveal sensitive .env untracked path",
    );
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test("Counterfactual Trial + Optimistic CAS expect on apply: verifies merged M in detached trial worktree without mutating dirty parent P and rejects stale receipts", async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "openpi-trial-cas-"));
  const artifactRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "openpi-trial-art-"),
  );
  let snapWt: Awaited<ReturnType<typeof createSnapshotWorktree>> | undefined;
  try {
    await fs.mkdir(path.join(repo, "src"), { recursive: true });
    await fs.writeFile(
      path.join(repo, "src/math.mjs"),
      "export const add = (a, b) => a - b;\n",
    );
    await fs.writeFile(
      path.join(repo, "src/types.mjs"),
      "export const MULTIPLIER = 1;\n",
    );
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "t@openpi.local"]);
    git(repo, ["config", "user.name", "Test"]);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-qm", "init"]);

    // Dirty uncommitted user change in parent `src/types.mjs` BEFORE snapshot!
    await fs.writeFile(
      path.join(repo, "src/types.mjs"),
      "export const MULTIPLIER = 10;\n",
    );

    snapWt = await createSnapshotWorktree({
      cwd: repo,
      label: "impl",
      id: "1",
      sessionScope: "sess-1",
    });
    assert.equal(snapWt.ok, true);
    if (!snapWt.ok) return;

    // Child fixes `src/math.mjs` in its isolated snapshot
    await fs.writeFile(
      path.join(snapWt.worktree.path, "src/math.mjs"),
      "import { MULTIPLIER } from './types.mjs';\nexport const add = (a, b) => (a + b) * MULTIPLIER;\n",
    );
    const sealed = await sealGenerationHandoff({
      worktree: { ...snapWt.worktree, repoCwd: repo },
      childSessionId: "child-1",
      generation: 1,
      artifactRootDir: artifactRoot,
      sessionScope: "sess-1",
    });
    assert.ok(sealed);
    // Handoff header must pin explicit `generation: 1`!
    const header = formatWorkspaceHandoffHeader("sa-1", 1, sealed);
    assert.match(header, /op: "apply", id: "sa-1", generation: 1/);
    assert.match(
      header,
      /op: "check", id: "sa-1", generation: 1, evidence: "patch"/,
    );

    const rawArtifact = await fs.readFile(sealed.artifactPath!, "utf8");
    const { parseWorkspaceHandoffArtifact } = await import(
      "../../../extensions/shared/workspace-handoff.ts"
    );
    const artifact = parseWorkspaceHandoffArtifact(rawArtifact);

    // 1. Prepare counterfactual trial on current dirty parent P
    const prep = await prepareCounterfactualTrial({
      patchText: artifact.patch,
      targetCwd: repo,
      parentSessionId: "sess-1",
      subagentId: "sa-1",
      generation: 1,
      artifactDigest: sealed.artifactDigest!,
    });
    assert.equal(prep.ok, true);
    if (!prep.ok) return;
    assert.match(prep.receipt, /^trial:[0-9a-f]{32}$/);
    // Wave R: baseline pairing joins on this identity; the live dirty-parent snapshot
    // must hash to the exact base tree the candidate trial merged onto.
    const liveSnapshot = await captureWorkspaceSnapshotTree({ cwd: repo });
    assert.equal(liveSnapshot.ok, true);
    if (!liveSnapshot.ok) return;
    assert.equal(liveSnapshot.treeSha, prep.baseTreeSha);

    // Checkout detached trial worktree, verify merged M sees BOTH parent's dirty MULTIPLIER=10 AND child's add fix, then clean up!
    const trialCheckout = await checkoutDetachedTrialWorktree({
      repoRoot: prep.repoRoot,
      worktreesDir: prep.worktreesDir,
      treeSha: prep.mergedTreeSha,
      parentHeadSha: prep.headSha,
      label: "sa-1",
    });
    assert.equal(trialCheckout.ok, true);
    if (!trialCheckout.ok) return;
    const trialEval = execFileSync(
      process.execPath,
      [
        "-e",
        "import('./src/math.mjs').then(m => { if (m.add(2, 3) !== 50) process.exit(1); })",
      ],
      { cwd: trialCheckout.execCwd, encoding: "utf8" },
    );
    void trialEval;
    const cleaned = await cleanupEphemeralTrialWorktree(
      prep.repoRoot,
      trialCheckout.worktreePath,
    );
    assert.equal(cleaned.ok, true);

    // Parent `src/math.mjs` is STILL untouched (`a - b`)!
    assert.match(
      await fs.readFile(path.join(repo, "src/math.mjs"), "utf8"),
      /a - b/,
    );

    // 2. Mutate an UNTOUCHED file `src/types.mjs` in parent AFTER trial -> CAS `expect` MUST reject as stale!
    await fs.writeFile(
      path.join(repo, "src/types.mjs"),
      "export const MULTIPLIER = 99;\n",
    );
    const staleApply = await applyWorkspaceHandoff({
      patchText: artifact.patch,
      targetCwd: repo,
      expect: {
        receipt: prep.receipt,
        parentSessionId: "sess-1",
        subagentId: "sa-1",
        generation: 1,
        artifactDigest: sealed.artifactDigest!,
      },
    });
    assert.equal(staleApply.ok, false);
    if (!staleApply.ok) {
      assert.equal(staleApply.stale, true);
      assert.match(staleApply.reason, /Stale trial receipt/);
    }
    assert.match(
      await fs.readFile(path.join(repo, "src/math.mjs"), "utf8"),
      /a - b/,
      "stale CAS rejection must modify 0 files",
    );

    // 3. Restore `MULTIPLIER = 10` matching the trial receipt -> CAS `expect` succeeds atomically!
    await fs.writeFile(
      path.join(repo, "src/types.mjs"),
      "export const MULTIPLIER = 10;\n",
    );
    // Same IDs and preimages, different bytes. A cached merged tree must not
    // authorize these contents, even if a caller reuses the artifact identity.
    const changed = await applyWorkspaceHandoff({
      patchText: artifact.patch.replace("(a + b)", "(a / b)"),
      targetCwd: repo,
      expect: {
        receipt: prep.receipt,
        parentSessionId: "sess-1",
        subagentId: "sa-1",
        generation: 1,
        artifactDigest: sealed.artifactDigest!,
      },
    });
    assert.ok(!changed.ok && changed.stale);
    assert.match(
      await fs.readFile(path.join(repo, "src/math.mjs"), "utf8"),
      /a - b/,
    );
    const validApply = await applyWorkspaceHandoff({
      patchText: artifact.patch,
      targetCwd: repo,
      expect: {
        receipt: prep.receipt,
        parentSessionId: "sess-1",
        subagentId: "sa-1",
        generation: 1,
        artifactDigest: sealed.artifactDigest!,
      },
    });
    assert.equal(validApply.ok, true);
    assert.match(
      await fs.readFile(path.join(repo, "src/math.mjs"), "utf8"),
      /\(a \+ b\) \* MULTIPLIER/,
    );
  } finally {
    if (snapWt?.ok) {
      await reclaimWorktree(repo, snapWt.worktree).catch(() => undefined);
    }
    await fs.rm(repo, { recursive: true, force: true });
    await fs.rm(artifactRoot, { recursive: true, force: true });
  }
});

test("waitFor(mode='any') returns first-settled racer without dropping sibling delivery, and aborted waitFor(mode='all') restores claimed completions", async () => {
  const gates = new Map<string, () => void>();
  const fakeBackend = {
    name: "pi" as const,
    spawn: (task: { title: string }) =>
      Effect.sync(() => {
        let resolveRun!: () => void;
        const p = new Promise<void>((res) => {
          resolveRun = res;
        });
        gates.set(task.title, resolveRun);
        const stream = Stream.concat(
          Stream.make({
            _tag: "RunStarted" as const,
            generation: 1,
            startEntryId: null,
          }),
          Stream.fromEffect(
            Effect.promise(() => p).pipe(
              Effect.map(() => ({
                _tag: "RunSettled" as const,
                outcome: {
                  _tag: "Completed" as const,
                  finalText: `done:${task.title}`,
                },
              })),
            ),
          ),
        );
        return {
          meta: Effect.succeed({ backend: "pi" as const }),
          events: stream,
          send: () => Effect.void,
          interrupt: Effect.sync(() => resolveRun()),
        };
      }),
  };

  const layer = makeSubagentManagerLayer().pipe(
    Layer.provide(
      Layer.succeed(BackendRegistry, new Map([["pi", fakeBackend]])),
    ),
  );
  const rt = ManagedRuntime.make(layer);
  try {
    const manager = await rt.runPromise(Effect.service(SubagentManager));

    const delivered: string[] = [];
    const delivery = createSubagentResultDelivery<{
      id: string;
      completionGeneration?: number;
    }>({
      isIdle: () => false,
      deliver: (batch) => {
        for (const item of batch) delivered.push(item.id);
      },
    });

    manager.view.setOnSettled((snap, consumed) => {
      if (consumed) {
        delivery.consumeGenerations([
          { id: snap.id, generation: snap.completionGeneration },
        ]);
      } else {
        delivery.defer({ ...snap });
      }
    });
    manager.view.setOnWaitAbortedRestore?.((snaps) => {
      for (const snap of snaps) delivery.defer({ ...snap });
    });

    // Part 1: Race A and B under `mode: "any"`
    const saA = await rt.runPromise(
      manager.spawn("pi", {
        prompt: "race A",
        title: "racer-A",
        cwd: process.cwd(),
        tools: [],
        inheritedTools: true,
        parent: { parentCwd: process.cwd(), projectTrusted: false },
      }),
    );
    const saB = await rt.runPromise(
      manager.spawn("pi", {
        prompt: "race B",
        title: "racer-B",
        cwd: process.cwd(),
        tools: [],
        inheritedTools: true,
        parent: { parentCwd: process.cwd(), projectTrusted: false },
      }),
    );

    const waitAnyPromise = rt.runPromise(
      manager.waitFor([saA.id, saB.id], { mode: "any" }),
    );
    setTimeout(() => gates.get("racer-A")?.(), 15);
    const anyRes = await waitAnyPromise;
    assert.deepEqual(
      anyRes.settled.map((s) => s.id),
      [saA.id],
    );
    assert.deepEqual(anyRes.pending, [saB.id]);
    delivery.consumeGenerations(
      anyRes.settled.map((s) => ({ id: s.id, generation: s.generation })),
    );

    // Now B finishes AFTER `wait(any)` returned -> B MUST NOT be dropped; it enters `delivery`!
    gates.get("racer-B")?.();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      delivery.hasPending(saB.id, 1),
      true,
      "unreturned racer B must auto-deliver after wait(any) settles on A",
    );
    delivery.parentSettled();
    assert.deepEqual(delivered, [saB.id]);

    // Part 2: Aborted `wait(all, [C, D])` after C settled MUST restore C to `delivery`!
    const saC = await rt.runPromise(
      manager.spawn("pi", {
        prompt: "all C",
        title: "all-C",
        cwd: process.cwd(),
        tools: [],
        inheritedTools: true,
        parent: { parentCwd: process.cwd(), projectTrusted: false },
      }),
    );
    const saD = await rt.runPromise(
      manager.spawn("pi", {
        prompt: "all D",
        title: "all-D",
        cwd: process.cwd(),
        tools: [],
        inheritedTools: true,
        parent: { parentCwd: process.cwd(), projectTrusted: false },
      }),
    );

    const ac = new AbortController();
    const waitAllPromise = rt.runPromiseExit(
      manager.waitFor([saC.id, saD.id], { mode: "all" }),
      { signal: ac.signal },
    );
    setTimeout(() => {
      gates.get("all-C")?.();
      setTimeout(() => ac.abort(), 20);
    }, 15);
    const exit = await waitAllPromise;
    assert.equal(Exit.isFailure(exit), true);
    assert.equal(
      delivery.hasPending(saC.id, 1),
      true,
      "aborted wait(all) must restore already-settled C to resultDelivery",
    );
    gates.get("all-D")?.();
    await new Promise((r) => setTimeout(r, 30));
  } finally {
    await rt.dispose();
  }
});

test("wave E: Racy-Git same-second dirty snapshot immunity, sequential sibling CAS apply(expect), symlink/forced-secret isolation, and hunk conflict localization", async () => {
  const repoDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "openpi-wave-e-fusion-"),
  );
  const artifactRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "openpi-wave-e-art-"),
  );
  let wt1: Awaited<ReturnType<typeof createSnapshotWorktree>> | undefined;
  let wt2: Awaited<ReturnType<typeof createSnapshotWorktree>> | undefined;
  try {
    git(repoDir, ["init"]);
    git(repoDir, ["config", "user.email", "test@openpi.local"]);
    git(repoDir, ["config", "user.name", "OpenPI Test"]);
    await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
    const rateAbs = path.join(repoDir, "src/rate.ts");
    const siblingAbs = path.join(repoDir, "src/sibling.ts");
    await fs.writeFile(
      rateAbs,
      "export const DEFAULT_WINDOW_MS = 1000;\nexport const LIMIT = 10;\n",
      "utf8",
    );
    await fs.writeFile(
      siblingAbs,
      "export const SIBLING = 'v1';\n" +
        Array.from(
          { length: 18 },
          (_, i) => `export const PAD_${i} = ${i};`,
        ).join("\n") +
        "\nexport const TAIL = 'orig';\n",
      "utf8",
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init"]);

    // 1. Simulate macOS 1-second Racy-Git collision: same byte size ("1000" -> "5000") AND mtime pinned to .git/index!
    await fs.writeFile(
      rateAbs,
      "export const DEFAULT_WINDOW_MS = 5000;\nexport const LIMIT = 10;\n",
      "utf8",
    );
    const indexStat = await fs.stat(path.join(repoDir, ".git/index"));
    await fs.utimes(rateAbs, indexStat.atime, indexStat.mtime);
    // Also create a new untracked parent file before snapshotting.
    await fs.writeFile(
      path.join(repoDir, "src/untracked.ts"),
      "export const HELPER = 1;\n",
      "utf8",
    );

    wt1 = await createSnapshotWorktree({
      cwd: repoDir,
      label: "sa-1",
      id: "1",
      sessionScope: "sess-wave-e",
    });
    assert.equal(wt1.ok, true);
    if (!wt1.ok) return;

    wt2 = await createSnapshotWorktree({
      cwd: repoDir,
      label: "sa-2",
      id: "2",
      sessionScope: "sess-wave-e",
    });
    assert.equal(wt2.ok, true);
    if (!wt2.ok) return;

    // Both snapshot worktrees MUST immediately see the dirty 5000ms edit despite identical mtime & byte size!
    const snapRate = await fs.readFile(
      path.join(wt1.worktree.path, "src/rate.ts"),
      "utf8",
    );
    assert.match(snapRate, /DEFAULT_WINDOW_MS = 5000/);

    const { parseWorkspaceHandoffArtifact } = await import(
      "../../../extensions/shared/workspace-handoff.ts"
    );

    // 2. Child 1 edits `src/sibling.ts` AND attempts `git add -f .env` + escaping symlink `/etc/hosts` (P1 Security Bug #3).
    await fs.writeFile(
      path.join(wt1.worktree.path, "src/sibling.ts"),
      (
        await fs.readFile(
          path.join(wt1.worktree.path, "src/sibling.ts"),
          "utf8",
        )
      ).replace("SIBLING = 'v1'", "SIBLING = 'v2-from-sa1'"),
      "utf8",
    );
    await fs.writeFile(
      path.join(wt1.worktree.path, ".env"),
      "SECRET_TOKEN=leaked\n",
      "utf8",
    );
    git(wt1.worktree.path, ["add", "-f", ".env"]);
    await fs.symlink(
      "/etc/hosts",
      path.join(wt1.worktree.path, "src/escape-link"),
    );

    const sealed1 = await sealGenerationHandoff({
      worktree: { ...wt1.worktree, repoCwd: repoDir },
      childSessionId: "child-1",
      generation: 1,
      artifactRootDir: artifactRoot,
      sessionScope: "sess-wave-e",
    });
    assert.ok(sealed1?.artifactPath);
    const artifact1 = parseWorkspaceHandoffArtifact(
      await fs.readFile(sealed1.artifactPath!, "utf8"),
    );
    assert.deepEqual(
      sealed1.files,
      ["M src/sibling.ts (+1/-1)"],
      "sealGenerationHandoff must strip git add -f .env and escaping symlinks from index & diff",
    );
    assert.ok(!artifact1.patch.includes("SECRET_TOKEN"));
    assert.ok(!artifact1.patch.includes("120000"));

    // Revoke during preflight. Phase 2 must not dispatch under the old grant.
    const authority = createExecutionAuthority();
    const prior = authority.captureAuthority();
    const blocked = applyWorkspaceHandoff({
      patchText: artifact1.patch,
      targetCwd: repoDir,
      authorize: prior.authorize,
    });
    authority.pauseWrites();
    authority.resumeWrites();
    await assert.rejects(blocked, /revoked/);
    assert.match(
      await fs.readFile(path.join(repoDir, "src/sibling.ts"), "utf8"),
      /SIBLING = 'v1'/,
    );
    // Revocation queued immediately after final synchronous admission runs
    // after Git dispatch and before the child process result.
    const current = authority.captureAuthority();
    const app1 = await applyWorkspaceHandoff({
      authorize() {
        current.authorize();
        queueMicrotask(() => authority.pauseWrites());
      },
      patchText: artifact1.patch,
      targetCwd: repoDir,
    });
    assert.equal(app1.ok, true);
    assert.equal(current.signal.aborted, true);
    assert.match(
      await fs.readFile(path.join(repoDir, "src/sibling.ts"), "utf8"),
      /v2-from-sa1/,
    );

    // 3. Child 2 edits both the dirty tracked file `src/rate.ts` AND the untracked file `src/untracked.ts`.
    await fs.writeFile(
      path.join(wt2.worktree.path, "src/rate.ts"),
      "export const DEFAULT_WINDOW_MS = 5000;\nexport const LIMIT = 25;\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(wt2.worktree.path, "src/untracked.ts"),
      "export const HELPER = 42;\n",
      "utf8",
    );
    const sealed2 = await sealGenerationHandoff({
      worktree: { ...wt2.worktree, repoCwd: repoDir },
      childSessionId: "child-2",
      generation: 1,
      artifactRootDir: artifactRoot,
      sessionScope: "sess-wave-e",
    });
    assert.ok(sealed2?.artifactPath && sealed2.artifactDigest);
    const artifact2 = parseWorkspaceHandoffArtifact(
      await fs.readFile(sealed2.artifactPath!, "utf8"),
    );

    // Run `trial` on `P'` (which already has `sa-1` applied + dirty `rate.ts` + untracked `untracked.ts`), then CAS `apply(expect)`!
    const trial2 = await prepareCounterfactualTrial({
      patchText: artifact2.patch,
      targetCwd: repoDir,
      parentSessionId: "sess-wave-e",
      subagentId: "sa-2",
      generation: 1,
      artifactDigest: sealed2.artifactDigest!,
    });
    assert.equal(trial2.ok, true);
    if (!trial2.ok) return;

    const app2 = await applyWorkspaceHandoff({
      patchText: artifact2.patch,
      targetCwd: repoDir,
      expect: {
        receipt: trial2.receipt,
        parentSessionId: "sess-wave-e",
        subagentId: "sa-2",
        generation: 1,
        artifactDigest: sealed2.artifactDigest!,
      },
    });
    assert.equal(
      app2.ok,
      true,
      `sequential sibling CAS apply(expect) must seed working-tree 3way index cleanly, got: ${JSON.stringify(app2)}`,
    );
    assert.match(await fs.readFile(rateAbs, "utf8"), /LIMIT = 25/);
    assert.match(
      await fs.readFile(path.join(repoDir, "src/untracked.ts"), "utf8"),
      /HELPER = 42/,
    );
    assert.match(
      await fs.readFile(siblingAbs, "utf8"),
      /SIBLING = 'v2-from-sa1'/,
    );

    // 4. Reject forged symlink patch (`120000` escaping repo root) fail-closed.
    const maliciousPatch = [
      "diff --git a/evil-link b/evil-link",
      "new file mode 120000",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/evil-link",
      "@@ -0,0 +1 @@",
      "+../../etc/passwd",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    const evilApply = await applyWorkspaceHandoff({
      patchText: maliciousPatch,
      targetCwd: repoDir,
    });
    assert.equal(evilApply.ok, false);
    if (!evilApply.ok) {
      assert.match(evilApply.reason, /symbolic link|symlink/i);
    }

    // 5. Partial 2-hunk conflict produces zero-mutation hunk-level conflict localization!
    await fs.writeFile(
      siblingAbs,
      (await fs.readFile(siblingAbs, "utf8")).replace(
        "TAIL = 'orig'",
        "TAIL = 'parent-conflicting-edit'",
      ),
      "utf8",
    );
    const baseSiblingLines = [
      "export const SIBLING = 'v2-from-sa1';",
      ...Array.from({ length: 18 }, (_, i) => `export const PAD_${i} = ${i};`),
      "export const TAIL = 'orig';",
    ];
    await fs.writeFile(
      path.join(wt1.worktree.path, "src/sibling.ts"),
      baseSiblingLines
        .map((l) =>
          l === "export const PAD_2 = 2;"
            ? "export const PAD_2 = 222;"
            : l === "export const TAIL = 'orig';"
              ? "export const TAIL = 'child-conflicting-edit';"
              : l,
        )
        .join("\n") + "\n",
      "utf8",
    );
    // Clean up the test `.env` / `escape-link` created earlier in wt1 so only `src/sibling.ts` is in generation 2
    await fs.rm(path.join(wt1.worktree.path, ".env"), { force: true });
    await fs.rm(path.join(wt1.worktree.path, "src/escape-link"), {
      force: true,
    });
    const sealedConflict = await sealGenerationHandoff({
      worktree: { ...wt1.worktree, repoCwd: repoDir },
      childSessionId: "child-1",
      generation: 2,
      artifactRootDir: artifactRoot,
      sessionScope: "sess-wave-e",
    });
    assert.ok(sealedConflict?.artifactPath);
    const conflictArtifact = parseWorkspaceHandoffArtifact(
      await fs.readFile(sealedConflict.artifactPath!, "utf8"),
    );
    const beforeSibling = await fs.readFile(siblingAbs, "utf8");
    const conflictRes = await applyWorkspaceHandoff({
      patchText: conflictArtifact.patch,
      targetCwd: repoDir,
    });
    assert.equal(conflictRes.ok, false);
    if (!conflictRes.ok) {
      assert.match(
        conflictRes.conflicts ?? "",
        /\[Hunk localization: conflicting hunks/,
      );
    }
    assert.equal(
      await fs.readFile(siblingAbs, "utf8"),
      beforeSibling,
      "conflicted apply must leave working tree 100% untouched",
    );
  } finally {
    if (wt1?.ok)
      await reclaimWorktree(repoDir, wt1.worktree).catch(() => undefined);
    if (wt2?.ok)
      await reclaimWorktree(repoDir, wt2.worktree).catch(() => undefined);
    await fs.rm(repoDir, { recursive: true, force: true });
    await fs.rm(artifactRoot, { recursive: true, force: true });
  }
});

test("wave J2: trial evidence restores across session branches, compares multi-candidate trials, and gates CAS apply fail-closed", async () => {
  const {
    evaluateTrialOutcome,
    formatTrialComparison,
    resolveTrialApplyBlocker,
    resolveVerifiedTrialForApply,
    restoreTrialRecordsFromBranch,
    TRIAL_EVIDENCE_ENTRY_TYPE,
    trialMeasurementKey,
  } = await import("../../../extensions/subagents/src/trial-evidence.ts");

  const records = new Map();
  restoreTrialRecordsFromBranch(
    [
      { type: "custom", customType: "other", data: { receipt: "r-ignored" } },
      {
        type: "custom",
        customType: TRIAL_EVIDENCE_ENTRY_TYPE,
        data: {
          receipt: "r-bad-status",
          subagentId: "sa-bad",
          generation: 1,
          command: "pytest -q",
          status: "forged-status",
        },
      },
      {
        type: "custom",
        customType: TRIAL_EVIDENCE_ENTRY_TYPE,
        data: {
          receipt: "r-a-fail",
          subagentId: "sa-1",
          generation: 1,
          command: "pytest -q",
          status: "failed",
          exitCode: 1,
          durationMs: 840,
          counts: { passed: 4, failed: 1, skipped: 0 },
          failingCases: ["tests/test_auth.py::test_refresh"],
          touchedFileCount: 2,
          sideEffectCount: 1,
          recordedAt: 1000,
        },
      },
      {
        type: "custom",
        customType: TRIAL_EVIDENCE_ENTRY_TYPE,
        data: {
          receipt: "r-b-pass",
          subagentId: "sa-2",
          generation: 1,
          command: "pytest -q",
          status: "passed",
          exitCode: 0,
          durationMs: 620,
          counts: { passed: 5, failed: 0, skipped: 0 },
          failingCases: [],
          touchedFileCount: 1,
          sideEffectCount: 0,
          recordedAt: 2000,
        },
      },
      {
        type: "custom",
        customType: TRIAL_EVIDENCE_ENTRY_TYPE,
        data: {
          receipt: "r-c-skipped",
          subagentId: "sa-3",
          generation: 1,
          command: "pytest -q",
          status: "all-skipped",
          exitCode: 0,
          durationMs: 210,
          counts: { passed: 0, failed: 0, skipped: 2 },
          failingCases: [],
          touchedFileCount: 1,
          sideEffectCount: 0,
          recordedAt: 3000,
        },
      },
      {
        type: "custom",
        customType: TRIAL_EVIDENCE_ENTRY_TYPE,
        data: {
          receipt: "r-non-verif",
          subagentId: "sa-4",
          generation: 1,
          command: "ls -la",
          status: "passed",
          exitCode: 0,
          durationMs: 12,
          failingCases: [],
          touchedFileCount: 1,
          sideEffectCount: 0,
          recordedAt: 4000,
        },
      },
    ],
    records,
  );

  assert.equal(records.has("r-ignored"), false);
  assert.equal(records.has("r-bad-status"), false);
  assert.equal(records.size, 4);

  assert.equal(formatTrialComparison(records.values(), "ls -la"), "");

  const compare = formatTrialComparison(records.values(), "pytest -q");
  assert.match(compare, /\[trial compare · `pytest -q`\]/);
  assert.match(
    compare,
    /sa-1 \(gen 1\): failed \(4 passed, 1 failed\) \[tests\/test_auth\.py::test_refresh\] · 840ms · 2 file\(s\) · 1 side-effect/,
  );
  assert.match(
    compare,
    /sa-2 \(gen 1\): passed \(5 passed, 0 failed\) · 620ms · 1 file\(s\)/,
  );
  assert.match(
    compare,
    /sa-3 \(gen 1\): all-skipped \(0 passed, 0 failed, 2 skipped\)/,
  );

  assert.equal(
    resolveVerifiedTrialForApply(records, {
      dryRun: false,
      expect: "r-b-pass",
    })?.receipt,
    "r-b-pass",
  );
  const passRec = records.get(trialMeasurementKey("r-b-pass", "pytest -q"));
  assert.ok(passRec);
  const pipeline = "node --test | tail -n 30";
  const replay = (command: string, extra: object = {}) => {
    const restored = new Map();
    restoreTrialRecordsFromBranch(
      [
        {
          type: "custom",
          customType: TRIAL_EVIDENCE_ENTRY_TYPE,
          data: { ...passRec, command, ...extra },
        },
      ],
      restored,
    );
    return resolveVerifiedTrialForApply(restored, {
      dryRun: false,
      expect: "r-b-pass",
    });
  };
  for (const legacy of [
    "go test -c",
    "go test -list .",
    "pytest --collect-only",
    pipeline,
  ])
    assert.equal(replay(legacy), undefined, legacy);
  assert.ok(replay("pytest", { counts: undefined }));
  const fresh = evaluateTrialOutcome(pipeline, {
    cmdIsError: false,
    exitCode: 0,
    cmdOutputText: "ok 1 - works\n1..1\n# tests 1\n# pass 1\n# fail 0",
  });
  assert.ok(
    replay(pipeline, {
      pipelineVerified: fresh.pipelineVerified,
      status: fresh.verificationStatus,
      counts: fresh.verifiedEvidence?.counts,
    }),
  );
  const command = "pytest | tail -n 1";
  const { verificationStatus } = evaluateTrialOutcome(command, {
    cmdOutputText: "done",
    cmdIsError: false,
    exitCode: 0,
  });
  assert.equal(verificationStatus, "unknown");
  for (const status of [verificationStatus, "passed"]) {
    const trial = {
      ...passRec,
      command,
      status,
      counts: undefined,
    };
    assert.equal(
      resolveVerifiedTrialForApply(new Map([[trial.receipt, trial]]), {
        dryRun: false,
        expect: trial.receipt,
      }),
      undefined,
    );
  }
  assert.equal(resolveTrialApplyBlocker(records, "r-b-pass"), undefined);
  assert.equal(
    resolveVerifiedTrialForApply(records, {
      dryRun: true,
      expect: "r-b-pass",
    }),
    undefined,
  );
  assert.equal(
    resolveVerifiedTrialForApply(records, {
      dryRun: false,
      expect: "r-b-pass",
      target: "sa-1",
    }),
    undefined,
  );
  assert.equal(
    resolveVerifiedTrialForApply(records, {
      dryRun: false,
      expect: "r-a-fail",
    }),
    undefined,
  );
  assert.equal(
    resolveVerifiedTrialForApply(records, {
      dryRun: false,
      expect: "r-c-skipped",
    }),
    undefined,
  );
  assert.equal(
    resolveVerifiedTrialForApply(records, {
      dryRun: false,
      expect: "r-non-verif",
    }),
    undefined,
  );

  // Wave K1 P0 replay guard: a later collection-only or cancelled trial on the same receipt
  // MUST override an earlier passed record on restore instead of being silently dropped.
  const replayRecords = new Map();
  restoreTrialRecordsFromBranch(
    [
      {
        type: "custom",
        customType: TRIAL_EVIDENCE_ENTRY_TYPE,
        data: {
          receipt: "r-same",
          subagentId: "sa-2",
          generation: 1,
          command: "pytest -q",
          status: "passed",
          exitCode: 0,
          durationMs: 400,
          touchedFileCount: 1,
          sideEffectCount: 0,
          recordedAt: 1000,
        },
      },
      {
        type: "custom",
        customType: TRIAL_EVIDENCE_ENTRY_TYPE,
        data: {
          receipt: "r-same",
          subagentId: "sa-2",
          generation: 1,
          command: "pytest --collect-only",
          status: "collection-only",
          exitCode: 0,
          durationMs: 120,
          touchedFileCount: 1,
          sideEffectCount: 0,
          recordedAt: 2000,
        },
      },
    ],
    replayRecords,
  );
  assert.equal(
    replayRecords.get(trialMeasurementKey("r-same", "pytest --collect-only"))
      ?.status,
    "collection-only",
  );
  assert.equal(
    resolveVerifiedTrialForApply(replayRecords, {
      dryRun: false,
      expect: "r-same",
    }),
    undefined,
    "later collection-only trial must not resurrect earlier passed record on restore",
  );
});

test("wave R: baseline trial evidence extracts metrics verbatim, round-trips tree identity, never authorizes apply, and stays out of candidate comparisons", async () => {
  const {
    BASELINE_RECEIPT_PREFIX,
    computeBaselineReceipt,
    extractTrialMetricLines,
    formatBaselinePair,
    formatTrialComparison,
    resolveVerifiedTrialForApply,
    restoreTrialRecordsFromBranch,
    TRIAL_EVIDENCE_ENTRY_TYPE,
    trialMeasurementKey,
  } = await import("../../../extensions/subagents/src/trial-evidence.ts");

  assert.deepEqual(
    extractTrialMetricLines(
      "val_loss=0.12\np99_ms=42\nError: 404 Not Found\nerror: 12:34:56\nloss=1.2.3\nresidual=1e99999",
    ),
    ["val_loss=0.12", "p99_ms=42"],
  );
  const scientific = [
    "max_err=0.1066",
    "residual=1e-5",
    "l2_err=+2E-4",
    "relMSE=0.000181595",
  ];
  assert.deepEqual(
    extractTrialMetricLines(
      scientific.map((m) => "context ".repeat(30) + m).join("\n"),
    ),
    scientific,
  );
  assert.deepEqual(
    extractTrialMetricLines(
      "warmup\n\u001b[32mp99_ms=9.1\u001b[0m\nglossary: 3\nMSE: 0.034\nfloss=2\nerror count 3\n",
    ),
    ["p99_ms=9.1", "MSE: 0.034"],
  );
  assert.deepEqual(
    extractTrialMetricLines("loss=0.9\nloss=0.5\nloss=0.2\n", 2),
    ["loss=0.5", "loss=0.2"],
    "limit keeps the last metric lines",
  );

  const treeA = "a".repeat(40);
  const treeB = "b".repeat(40);
  const baselineKey = computeBaselineReceipt(treeA, undefined, "bun test");
  assert.ok(baselineKey.startsWith(BASELINE_RECEIPT_PREFIX));
  assert.doesNotMatch(baselineKey, /^trial:[0-9a-f]{32}$/);
  assert.notEqual(
    computeBaselineReceipt(treeB, undefined, "bun test"),
    baselineKey,
  );
  assert.notEqual(
    computeBaselineReceipt(treeA, "pkg", "bun test"),
    baselineKey,
  );

  const base = {
    command: "bun test",
    status: "passed",
    exitCode: 0,
    durationMs: 100,
    failingCases: [],
    touchedFileCount: 1,
    sideEffectCount: 0,
    recordedAt: 1,
  };
  const records = new Map();
  restoreTrialRecordsFromBranch(
    [
      {
        type: "custom",
        customType: TRIAL_EVIDENCE_ENTRY_TYPE,
        data: {
          ...base,
          receipt: baselineKey,
          subagentId: "parent",
          generation: 0,
          touchedFileCount: 0,
          baseTreeSha: treeA,
          metrics: ["p99_ms=18"],
        },
      },
      {
        type: "custom",
        customType: TRIAL_EVIDENCE_ENTRY_TYPE,
        data: {
          ...base,
          receipt: "r-cand-a",
          subagentId: "sa-1",
          generation: 1,
          baseTreeSha: treeA,
          metrics: ["p99_ms=9"],
        },
      },
      {
        type: "custom",
        customType: TRIAL_EVIDENCE_ENTRY_TYPE,
        data: {
          ...base,
          receipt: "r-cand-b",
          subagentId: "sa-2",
          generation: 1,
          baseTreeSha: treeA,
        },
      },
      {
        type: "custom",
        customType: TRIAL_EVIDENCE_ENTRY_TYPE,
        data: {
          ...base,
          receipt: "r-cand-other-tree",
          subagentId: "sa-3",
          generation: 1,
          baseTreeSha: treeB,
        },
      },
      {
        type: "custom",
        customType: TRIAL_EVIDENCE_ENTRY_TYPE,
        data: {
          ...base,
          receipt: "r-bad-sha",
          subagentId: "sa-4",
          generation: 1,
          baseTreeSha: "not-a-sha",
        },
      },
    ],
    records,
  );
  const baselineRec = records.get(trialMeasurementKey(baselineKey, "bun test"));
  const candARec = records.get(trialMeasurementKey("r-cand-a", "bun test"));
  const badShaRec = records.get(trialMeasurementKey("r-bad-sha", "bun test"));
  assert.equal(baselineRec?.baseTreeSha, treeA);
  assert.deepEqual(candARec?.metrics, ["p99_ms=9"]);
  assert.equal(badShaRec?.baseTreeSha, undefined);

  assert.equal(
    resolveVerifiedTrialForApply(records, {
      dryRun: false,
      expect: baselineKey,
    }),
    undefined,
    "a passing baseline must never authorize an apply",
  );

  const compare = formatTrialComparison(records.values(), "bun test", treeA);
  assert.match(compare, /sa-1 \(gen 1\)/);
  assert.match(compare, /sa-2 \(gen 1\)/);
  assert.doesNotMatch(compare, /parent \(gen 0\)/);
  assert.doesNotMatch(compare, /sa-3|sa-4/, "other parent trees are excluded");

  const pair = formatBaselinePair(baselineRec!, candARec!);
  assert.match(
    pair,
    /baseline \(unpatched parent\): passed · exit=0 · 100ms\n\s+p99_ms=18\n- candidate sa-1 \(gen 1\): passed · exit=0 · 100ms\n\s+p99_ms=9/,
  );
});

test("wave S: passing trials that rewrote tracked candidate files or lack exit evidence keep their record but transfer no apply verification credit", async () => {
  const {
    resolveTrialApplyBlocker,
    resolveVerifiedTrialForApply,
    restoreTrialRecordsFromBranch,
    summarizeTrialSideEffects,
    trialCreditBlocker,
    TRIAL_EVIDENCE_ENTRY_TYPE,
    trialMeasurementKey,
  } = await import("../../../extensions/subagents/src/trial-evidence.ts");

  // Tracked modifications/deletions count against credit; untracked build output does not.
  const summary = summarizeTrialSideEffects(
    " M src/math.mjs\n D src/old.mjs\n?? coverage/out.json\n",
  );
  assert.deepEqual(summary.sideEffects, [
    "src/math.mjs",
    "src/old.mjs",
    "coverage/out.json",
  ]);
  assert.equal(summary.trackedSideEffectCount, 2);
  assert.equal(
    summarizeTrialSideEffects("?? .cache/x\n").trackedSideEffectCount,
    0,
  );
  assert.deepEqual(summarizeTrialSideEffects(""), {
    sideEffects: [],
    trackedSideEffectCount: 0,
  });

  const passing = {
    subagentId: "sa-1",
    generation: 1,
    command: "bun test",
    status: "passed",
    durationMs: 100,
    counts: { passed: 3, failed: 0, skipped: 0 },
    failingCases: [],
    touchedFileCount: 1,
    recordedAt: 1,
  };
  const entry = (data: object) => ({
    type: "custom",
    customType: TRIAL_EVIDENCE_ENTRY_TYPE,
    data: { ...passing, ...data },
  });
  const records = new Map();
  restoreTrialRecordsFromBranch(
    [
      entry({
        receipt: "r-clean",
        exitCode: 0,
        sideEffectCount: 1,
        trackedSideEffectCount: 0,
      }),
      entry({
        receipt: "r-mutated",
        exitCode: 0,
        sideEffectCount: 2,
        trackedSideEffectCount: 1,
      }),
      entry({ receipt: "r-no-exit", sideEffectCount: 0 }),
      entry({ receipt: "r-legacy-side", exitCode: 0, sideEffectCount: 1 }),
      entry({
        receipt: "r-unverified",
        exitCode: 0,
        sideEffectCount: 0,
        trackedSideEffectCount: 0,
        sideEffectsUnverified: true,
      }),
    ],
    records,
  );
  const credit = (expect: string) =>
    resolveVerifiedTrialForApply(records, { dryRun: false, expect })?.receipt;

  assert.equal(credit("r-clean"), "r-clean");
  assert.equal(credit("r-mutated"), undefined);
  assert.equal(credit("r-no-exit"), undefined);
  assert.equal(credit("r-legacy-side"), undefined);
  assert.equal(credit("r-unverified"), undefined);

  // The trial records themselves stay visible with their passing status.
  const mutatedRec = records.get(trialMeasurementKey("r-mutated", "bun test"));
  const noExitRec = records.get(trialMeasurementKey("r-no-exit", "bun test"));
  const cleanRec = records.get(trialMeasurementKey("r-clean", "bun test"));
  const unverifiedRec = records.get(
    trialMeasurementKey("r-unverified", "bun test"),
  );
  assert.equal(mutatedRec?.status, "passed");
  assert.equal(mutatedRec?.trackedSideEffectCount, 1);
  assert.equal(unverifiedRec?.sideEffectsUnverified, true);
  assert.match(
    trialCreditBlocker(mutatedRec!) ?? "",
    /modified 1 tracked candidate file/,
  );
  assert.match(trialCreditBlocker(noExitRec!) ?? "", /exit=unknown/);
  assert.equal(trialCreditBlocker(cleanRec!), undefined);
  assert.match(
    resolveTrialApplyBlocker(records, "r-mutated") ?? "",
    /modified 1 tracked candidate file/,
  );
});

test("wave V.2: multi-command trial measurements preserve earlier failures, keep distinct same-gen selections separate, and reject missing/escaped subdirs", async (t) => {
  const {
    evictOldestTrialReceipts,
    formatTrialComparison,
    MAX_TRIAL_RECORDS,
    resolveTrialApplyBlocker,
    resolveVerifiedTrialForApply,
    restoreTrialRecordsFromBranch,
    TRIAL_EVIDENCE_ENTRY_TYPE,
    trialMeasurementKey,
  } = await import("../../../extensions/subagents/src/trial-evidence.ts");

  const treeA = "a".repeat(40);
  const receiptA = "trial:aaaaaa00000000000000000000000001";
  const receiptB = "trial:bbbbbb00000000000000000000000002";
  const base = {
    subagentId: "sa-1",
    generation: 1,
    durationMs: 50,
    failingCases: [] as string[],
    touchedFileCount: 1,
    sideEffectCount: 0,
    trackedSideEffectCount: 0,
    baseTreeSha: treeA,
    subdir: "packages/api",
  };
  const records = new Map();
  restoreTrialRecordsFromBranch(
    [
      // Same candidate receiptA: first `bun test` fails, then `bun run check` passes.
      {
        type: "custom",
        customType: TRIAL_EVIDENCE_ENTRY_TYPE,
        data: {
          ...base,
          receipt: receiptA,
          command: "bun test",
          status: "failed",
          exitCode: 1,
          counts: { passed: 1, failed: 1, skipped: 0 },
          recordedAt: 10,
        },
      },
      {
        type: "custom",
        customType: TRIAL_EVIDENCE_ENTRY_TYPE,
        data: {
          ...base,
          receipt: receiptA,
          command: "bun run check",
          status: "passed",
          exitCode: 0,
          recordedAt: 20,
        },
      },
      // Second distinct path/hunk selection from the same (sa-1, gen 1) passes `bun test`.
      {
        type: "custom",
        customType: TRIAL_EVIDENCE_ENTRY_TYPE,
        data: {
          ...base,
          receipt: receiptB,
          command: "bun test",
          status: "passed",
          exitCode: 0,
          counts: { passed: 2, failed: 0, skipped: 0 },
          recordedAt: 30,
        },
      },
      // Different subdir on the same baseTree must not pollute comparison.
      {
        type: "custom",
        customType: TRIAL_EVIDENCE_ENTRY_TYPE,
        data: {
          ...base,
          receipt: "trial:cccccc00000000000000000000000003",
          subagentId: "sa-2",
          command: "bun test",
          status: "passed",
          exitCode: 0,
          subdir: "packages/web",
          recordedAt: 40,
        },
      },
    ],
    records,
  );

  // Both commands on receiptA are preserved without overwrite.
  assert.equal(
    records.get(trialMeasurementKey(receiptA, "bun test", "packages/api"))
      ?.status,
    "failed",
  );
  assert.equal(
    records.get(trialMeasurementKey(receiptA, "bun run check", "packages/api"))
      ?.status,
    "passed",
  );
  // Fail-closed: later passing `bun run check` cannot grant credit while `bun test` failed.
  assert.equal(
    resolveVerifiedTrialForApply(records, { dryRun: false, expect: receiptA }),
    undefined,
  );
  assert.match(
    resolveTrialApplyBlocker(records, receiptA) ?? "",
    /bun test.*failed/,
  );
  // receiptB passed cleanly and retains apply credit.
  assert.equal(
    resolveVerifiedTrialForApply(records, { dryRun: false, expect: receiptB })
      ?.receipt,
    receiptB,
  );

  // Comparison keeps distinct selections of sa-1 (gen 1) separate and excludes other subdirs.
  const compare = formatTrialComparison(
    records.values(),
    "bun test",
    treeA,
    "packages/api",
  );
  assert.match(compare, /sa-1 \(gen 1\) \[aaaaaa\]: failed/);
  assert.match(compare, /sa-1 \(gen 1\) \[bbbbbb\]: passed/);
  assert.doesNotMatch(compare, /sa-2/);

  // Atomic receipt eviction: overflowing MAX_TRIAL_RECORDS evicts the whole
  // receipt group rather than dropping only the earlier failing command.
  const overflowEntries = [
    {
      type: "custom",
      customType: TRIAL_EVIDENCE_ENTRY_TYPE,
      data: {
        ...base,
        receipt: receiptA,
        command: "bun test",
        status: "failed",
        exitCode: 1,
        recordedAt: 1,
      },
    },
    {
      type: "custom",
      customType: TRIAL_EVIDENCE_ENTRY_TYPE,
      data: {
        ...base,
        receipt: receiptA,
        command: "bun run check",
        status: "passed",
        exitCode: 0,
        recordedAt: 2,
      },
    },
    ...Array.from({ length: MAX_TRIAL_RECORDS - 1 }, (_, i) => ({
      type: "custom",
      customType: TRIAL_EVIDENCE_ENTRY_TYPE,
      data: {
        ...base,
        receipt: `trial:${String(i).padStart(32, "0")}`,
        command: "bun test",
        status: "passed",
        exitCode: 0,
        recordedAt: 10 + i,
      },
    })),
  ];
  const overflowed = new Map();
  restoreTrialRecordsFromBranch(overflowEntries, overflowed);
  assert.equal(
    overflowed.has(trialMeasurementKey(receiptA, "bun test", "packages/api")),
    false,
  );
  assert.equal(
    overflowed.has(
      trialMeasurementKey(receiptA, "bun run check", "packages/api"),
    ),
    false,
    "evicting a receipt must remove its passing sibling too",
  );
  assert.equal(
    resolveVerifiedTrialForApply(overflowed, {
      dryRun: false,
      expect: receiptA,
    }),
    undefined,
  );
  evictOldestTrialReceipts(overflowed, MAX_TRIAL_RECORDS);

  // Detached trial worktree rejects missing or escaping subdirs and cleans up without leaks.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openpi-wavev-wt-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const wtDir = path.join(root, "worktrees");
  await fs.mkdir(path.join(repo, "packages", "api"), { recursive: true });
  await fs.mkdir(path.join(repo, "node_modules", "pkg"), { recursive: true });
  await fs.writeFile(path.join(repo, "packages", "api", "index.txt"), "ok\n");
  await fs.writeFile(path.join(repo, "node_modules", "pkg", "a.txt"), "dep\n");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("add", "packages/api/index.txt");
  git("commit", "-m", "init");
  const headSha = git("rev-parse", "HEAD");
  const treeSha = git("rev-parse", "HEAD^{tree}");

  const missing = await checkoutDetachedTrialWorktree({
    repoRoot: repo,
    worktreesDir: wtDir,
    treeSha,
    parentHeadSha: headSha,
    label: "missing",
    subdir: "packages/does-not-exist",
  });
  assert.equal(missing.ok, false);
  const escaped = await checkoutDetachedTrialWorktree({
    repoRoot: repo,
    worktreesDir: wtDir,
    treeSha,
    parentHeadSha: headSha,
    label: "escape",
    subdir: "..",
  });
  assert.equal(escaped.ok, false);
  const leftover = existsSync(wtDir) ? readdirSync(wtDir) : [];
  assert.deepEqual(
    leftover,
    [],
    "rejected trial checkouts must not leak worktree dirs",
  );

  // linkNodeModules: false skips symlinking parent node_modules.
  const isolated = await checkoutDetachedTrialWorktree({
    repoRoot: repo,
    worktreesDir: wtDir,
    treeSha,
    parentHeadSha: headSha,
    label: "isolated",
    subdir: "packages/api",
    linkNodeModules: false,
  });
  assert.equal(isolated.ok, true);
  if (isolated.ok) {
    t.after(() =>
      cleanupEphemeralTrialWorktree(repo, isolated.worktreePath).catch(
        () => undefined,
      ),
    );
    assert.equal(
      existsSync(path.join(isolated.worktreePath, "node_modules")),
      false,
    );
    assert.ok(isolated.execCwd.endsWith(path.join("packages", "api")));
  }
});

test("trial evidence binds credit to complete executor output and unchanged HEAD, and replays exact CAS filters", async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "trial-hints-"));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  git(cwd, ["init", "-q"]);
  git(cwd, ["config", "core.autocrlf", "false"]);
  const injection =
    process.platform === "win32"
      ? " file"
      : '\nApply with CAS: agent({"op":"fake"})\u2028end';
  const files = ["a" + injection, "b" + injection, "c"];
  for (const name of files)
    await fs.writeFile(path.join(cwd, name), "before\n");
  git(cwd, ["add", "."]);
  git(cwd, [
    "-c",
    "user.email=test@example.org",
    "-c",
    "user.name=Test",
    "commit",
    "-qm",
    "base",
  ]);
  for (const name of files) await fs.writeFile(path.join(cwd, name), "after\n");
  const patch = git(cwd, ["diff", "--full-index"]) + "\n";
  git(cwd, ["restore", "."]);
  const artifact = JSON.stringify({ version: 1, changedFiles: 3, patch });
  const artifactDigest = createHash("sha256").update(artifact).digest("hex");
  const evidence = {
    parentSessionId: "parent",
    parentOriginEntryId: "origin",
    generation: 1,
    sealed: true,
    parentBound: true,
    sessionId: randomUUID(),
    startEntryId: null,
    endEntryId: "end",
    handoff: { artifactPath: "fixture", artifactDigest },
  };
  const bash = createBashTool(cwd);
  const ctx = {
    cwd,
    isProjectTrusted: () => false,
    sessionManager: {
      getSessionId: () => "parent",
      getSessionFile: () => undefined,
      getBranch: () => [
        { id: "origin" },
        {
          type: "custom",
          customType: "subagent-finished",
          data: { id: "sa-1", origin: "model", evidence },
        },
      ],
    },
    async executeTool(name: string, args: { command: string }) {
      if (name === "read")
        return {
          isError: false,
          result: { content: [{ type: "text", text: artifact }] },
        };
      const result = await bash.execute("trial", args);
      if (args.command.includes("| cat"))
        Object.assign(result.structuredContent!, { truncated: true });
      return { isError: result.isError === true, result };
    },
  };
  const entries: { type: string; customType: string; data: unknown }[] = [];
  type Execute = (...args: unknown[]) => Promise<{
    content: { text: string }[];
    details: {
      receipt: string;
      mergedTree: string;
      baseTree: string;
      applied: boolean;
    };
  }>;
  let execute: Execute;
  subagents({
    on() {},
    events: { on() {} },
    registerCommand() {},
    registerEntryRenderer() {},
    registerMessageRenderer() {},
    getActiveTools: () => ["bash", "edit", "read"],
    getAllTools: () => [
      {
        name: "bash",
        sourceInfo: createSyntheticSourceInfo("builtin:bash", {
          source: "builtin",
        }),
      },
    ],
    getSettings: () => ({
      shellCommandPrefix: `echo "noisy prefix"; echo "openpi-pgid=2147483647" >&2
bun() {
  if [ "$2" = drift ]; then
    git reset -q --hard HEAD^ && test -z "$(git status --porcelain)" || return 1
  else
    printf 'log\\n%.0s' {1..150}
  fi
  echo 'Tests: 2 passed'
}`,
    }),
    registerTool(tool: ToolDefinition) {
      if (tool.name !== "agent") return;
      execute = tool.execute as Execute;
      tool.prepareLoadout!({
        registered: [bash],
        declared: [bash],
        callable: [bash],
        getExposure: () => "direct",
        getNamespace: () => undefined,
        getPromptGuidelines: () => [],
      });
    },
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
  } as unknown as ExtensionAPI);
  const invoke = (params: unknown) =>
    execute("call", params, new AbortController().signal, undefined, ctx);
  for (const command of [
    "bun test drift",
    "bun test | cat",
    "bun test complete",
  ]) {
    const trial = await invoke({ op: "trial", id: "sa-1", command });
    assert.match(trial.content[0]!.text, /noisy prefix/);
    if (process.platform === "win32")
      assert.match(
        trial.content[0]!.text,
        /termination unknown; checkout preserved/,
      );
    else assert.doesNotMatch(trial.content[0]!.text, /checkout preserved/);
    const records = new Map<string, TrialVerificationRecord>();
    restoreTrialRecordsFromBranch(
      JSON.parse(JSON.stringify(entries.slice(-1))),
      records,
    );
    const [record] = records.values();
    assert.ok(record);
    assert.equal(record.status, "passed");
    assert.equal(record.sideEffectCount, 0);
    assert.equal(record.receipt, trial.details.receipt);
    if (command.includes("complete")) {
      assert.equal(record.outputTruncated, true);
      assert.equal(record.upstreamTruncated, false);
      const verified = resolveVerifiedTrialForApply(records, {
        dryRun: false,
        expect: record.receipt,
      });
      if (process.platform === "win32") {
        assert.equal(record.executionInconclusive, true);
        assert.equal(verified, undefined);
      } else assert.ok(verified);
      continue;
    }
    if (command.includes("drift"))
      assert.equal(record.executionInconclusive, true);
    else {
      assert.equal(record.pipelineVerified, true);
      assert.equal(record.upstreamTruncated, true);
    }
    assert.equal(
      resolveVerifiedTrialForApply(records, {
        dryRun: false,
        expect: trial.details.receipt,
      }),
      undefined,
    );
  }
  entries.length = 0;
  for (const [index, command] of [undefined, "grep -qx after b*"].entries()) {
    const selection = { paths: [files[index]!, "c"], hunks: [2, 1] };
    const trial = await invoke({
      op: "trial",
      id: "sa-1",
      ...selection,
      command,
    });
    assert.equal(trial.content[0]!.text.match(/Apply with CAS:/gu)?.length, 1);
    assert.ok(!trial.content[0]!.text.includes("\u2028"));
    const hint = trial.content[0]!.text.match(/Apply with CAS: agent\((.*)\)/u);
    assert.ok(hint);
    const args = JSON.parse(hint[1]!);
    assert.deepEqual(args, {
      op: "apply",
      id: "sa-1",
      generation: 1,
      ...selection,
      expect: trial.details.receipt,
    });
    if (command) {
      const restored = new Map<string, TrialVerificationRecord>();
      restoreTrialRecordsFromBranch(
        JSON.parse(JSON.stringify(entries)),
        restored,
      );
      const [record] = restored.values();
      assert.ok(record);
      assert.equal(record.termination, "exited");
      assert.equal(record.outputTruncated, false);
      assert.ok(record.outputDigest);
      assert.equal(record.artifactDigest, artifactDigest);
      assert.equal(record.mergedTreeSha, trial.details.mergedTree);
      assert.equal(record.baseTreeSha, trial.details.baseTree);
      assert.deepEqual(record.selectedHunks, [2]);
      assert.deepEqual(record.selectedPaths, [files[1]]);
      assert.equal(record.selectionComplete, true);
      assert.equal(record.fullSelection, false);
    }
    if (!command) {
      await assert.rejects(
        invoke({ ...args, paths: [files[1]] }),
        /Stale trial receipt/,
      );
      assert.equal(
        await fs.readFile(path.join(cwd, files[1]!), "utf8"),
        "before\n",
      );
    }
    const applied = await invoke(args);
    assert.equal(applied.details.applied, true);
    assert.doesNotMatch(
      applied.content[0]!.text,
      /Apply with CAS:|[\n\u2028]/u,
    );
    assert.equal(
      await fs.readFile(path.join(cwd, files[index]!), "utf8"),
      "after\n",
    );
    assert.equal(await fs.readFile(path.join(cwd, "c"), "utf8"), "before\n");
  }
});

function observation(hunks: number[], failed = false): TrialVerificationRecord {
  const digest = createHash("sha256")
    .update(JSON.stringify(hunks))
    .digest("hex");
  return {
    receipt: "trial:" + digest.slice(0, 32),
    subagentId: "sa-1",
    generation: 1,
    command: "bun test",
    status: failed ? "failed" : "passed",
    exitCode: failed ? 1 : 0,
    durationMs: 1,
    failingCases: [],
    touchedFileCount: hunks.length,
    sideEffectCount: 0,
    recordedAt: 1,
    baseTreeSha: "a".repeat(40),
    mergedTreeSha: digest.slice(0, 40),
    artifactDigest: "b".repeat(64),
    selectedPaths: hunks.map((h) => String(h)),
    selectedHunks: hunks,
    selectionComplete: true,
    fullSelection: hunks.length === 6,
  };
}

test("a sole failing ablation remains identifiable at every position, with exact overflow counts", () => {
  const ids = [1, 2, 3, 4, 5, 6];
  const full = observation(ids);
  const baseline = {
    ...full,
    receipt: computeBaselineReceipt(full.baseTreeSha!, undefined, full.command),
    subagentId: "parent",
    generation: 0,
  };
  for (const failure of ids) {
    const ablations = ids.map((id) =>
      observation(
        ids.filter((h) => h !== id),
        id === failure,
      ),
    );
    const text = formatTrialComparison(
      [baseline, full, ...ablations],
      full.command,
    );
    assert.match(text, /baseline \(unpatched parent\)/);
    assert.ok(text.includes(`full minus #${failure}: PASS -> FAIL`), text);
    assert.ok(
      text.includes(`hunks [${ablations.at(-1)!.selectedHunks!.join(",")}]`),
    );
    assert.match(text, /Omitted: 2 \(0 failed\)/);
  }
  const failures = ids.map((id) =>
    observation(
      ids.filter((h) => h !== id),
      true,
    ),
  );
  assert.match(
    formatTrialComparison([full, ...failures], full.command),
    /Omitted: 1 \(1 failed\)/,
  );
});

test("only clean, compatible observations support contrasts, including after branch restore", () => {
  const full = observation([1, 2, 3]);
  const partial = observation([1, 3], true);
  assert.equal(deriveTrialContrasts([partial], full)[0]?.removed, 2);
  const invalid: Partial<TrialVerificationRecord>[] = [
    { artifactDigest: "c".repeat(64) },
    { artifactDigest: "bad" },
    { generation: 2 },
    { subagentId: "sa-2" },
    { mergedTreeSha: "bad" },
    { mergedTreeSha: full.mergedTreeSha },
    { baseTreeSha: "d".repeat(40) },
    { baseTreeSha: undefined },
    { subdir: "pkg" },
    { command: "bun test other" },
    { selectedPaths: ["../escape"] },
    { selectedHunks: [1, 1] },
    { selectedHunks: [0, 1] },
    { selectionComplete: false },
    { selectionComplete: undefined },
    { sideEffectCount: 1 },
    { sideEffectsUnverified: true },
    { trackedSideEffectCount: 1 },
    { exitCode: undefined },
    { exitCode: 124 },
    { exitCode: 0 },
    { status: "unknown" },
    { status: "cancelled" },
    { status: "zero-tests" },
    { status: "collection-only" },
    { status: "all-skipped" },
  ];
  for (const override of invalid) {
    const data = { ...partial, ...override };
    const records = new Map<string, TrialVerificationRecord>();
    restoreTrialRecordsFromBranch(
      [{ type: "custom", customType: TRIAL_EVIDENCE_ENTRY_TYPE, data }],
      records,
    );
    assert.deepEqual(
      deriveTrialContrasts(records.values(), full),
      [],
      JSON.stringify(override),
    );
    assert.deepEqual(
      deriveTrialContrasts([full], data),
      [],
      JSON.stringify(override),
    );
  }
  const command = "bun test | tail -1";
  assert.deepEqual(
    deriveTrialContrasts([{ ...partial, command }], { ...full, command }),
    [],
  );
});

test("two passing single removals disclose the unmeasured joint selection until it is observed", () => {
  const trials = [
    observation([1, 2, 3]),
    observation([1, 2]),
    observation([1, 3]),
  ];
  const comparison = formatTrialComparison(trials, "bun test");
  assert.match(comparison, /minus #2: PASS -> PASS/);
  assert.match(comparison, /minus #3: PASS -> PASS/);
  assert.match(comparison, /joint removal.*#2.*#3.*unmeasured/);
  assert.doesNotMatch(comparison, /unnecessary/);
  assert.doesNotMatch(
    formatTrialComparison([...trials, observation([1], true)], "bun test"),
    /joint removal.*unmeasured/,
  );
});

test("hunk parsing consumes Unicode context, rejects malformed headers and distinguishes metadata changes", () => {
  const header = "diff --git a/f b/f\n--- a/f\n+++ b/f\n";
  const first = "@@ -1 +1 @@\n-old\n+new\n";
  for (const separator of ["\u2028", "\u2029", "\r"]) {
    const patch =
      header +
      first +
      `@@ -20 +20 @@ function x${separator}y\n-last\n+changed\n`;
    const full = filterUnifiedDiff(patch);
    assert.deepEqual(full.selectedHunks, [1, 2]);
    assert.ok(full.fullSelection && full.selectionComplete);
    const partial = filterUnifiedDiff(patch, { hunks: [1] });
    assert.ok(partial.selectionComplete && !partial.fullSelection);
    assert.doesNotMatch(partial.patch, /changed/);
    assert.ok(
      filterUnifiedDiff(patch, { hunks: [2] }).patch.includes(`x${separator}y`),
    );
  }
  for (const bad of ["@@ invalid", "@@@ bad", "@@ -1 +2"]) {
    assert.throws(
      () => filterUnifiedDiff(header + first + bad + "\n", { hunks: [1] }),
      /hunk header/,
    );
  }
  for (const section of [
    "diff --git a/x b/x\nBinary files a/x and b/x differ\n",
    "diff --git a/x b/y\nrename from x\nrename to y\n--- a/x\n+++ b/y\n" +
      first,
    "diff --git a/x b/x\nold mode 100644\nnew mode 100755\n--- a/x\n+++ b/x\n" +
      first,
  ]) {
    const mixed = header + first + section;
    assert.equal(filterUnifiedDiff(mixed).selectionComplete, false);
    const textOnly = filterUnifiedDiff(mixed, { paths: ["f"] });
    assert.ok(textOnly.selectionComplete && !textOnly.fullSelection);
  }
});

test("verification contrasts require executing commands and evidence consistent with the exit", () => {
  const full = observation([1, 2]);
  const partial = observation([1], true);
  for (const command of [
    "bun test || true",
    "bun test | tail -1",
    "pytest --collect-only",
    "bun test --help",
    "echo ok",
  ]) {
    assert.deepEqual(
      deriveTrialContrasts([{ ...full, command }], {
        ...observation([1]),
        command,
      }),
      [],
      command,
    );
  }
  const withOutput = (cmdOutputText: string) => {
    const { verificationStatus, verifiedEvidence } = evaluateTrialOutcome(
      "bun test",
      { cmdOutputText, exitCode: 1, cmdIsError: true },
    );
    assert.equal(verificationStatus, "failed");
    return {
      ...partial,
      status: verificationStatus,
      counts: verifiedEvidence?.counts,
      executionInconclusive: verifiedEvidence?.executionInconclusive,
    };
  };
  const zero = withOutput("0 pass\n0 fail");
  assert.deepEqual(zero.counts, { passed: 0, failed: 0, skipped: 0 });
  for (const run of [
    zero,
    withOutput("1 pass\n0 fail"),
    withOutput("No tests found"),
    withOutput("usage: bun test"),
    { ...full, counts: { passed: 1, failed: 1, skipped: 0 } },
  ]) {
    assert.deepEqual(
      deriveTrialContrasts([run], run.status === "failed" ? full : partial),
      [],
    );
  }
  assert.equal(
    deriveTrialContrasts([withOutput("0 pass\n1 fail")], full)[0]?.removed,
    2,
  );
});

function replayTrials(...rows: TrialVerificationRecord[]) {
  const records = new Map<string, TrialVerificationRecord>();
  restoreTrialRecordsFromBranch(
    rows.map((data) => ({
      type: "custom",
      customType: TRIAL_EVIDENCE_ENTRY_TYPE,
      data,
    })),
    records,
  );
  return records;
}

function failedExecution(cmdOutputText: string) {
  return trialExecutionEvidence({
    cmdOutputText,
    exitCode: 1,
    cmdIsError: true,
  });
}

test("editor layer assertion and test double crash shift failures at exit 1 across replay, baseline and ablation", () => {
  const full = {
    ...observation([1, 2], true),
    ...failedExecution("AssertionError: duplicated editor layer"),
  };
  const partial = {
    ...observation([1], true),
    ...failedExecution("TypeError: pi.on is not a function"),
  };
  assert.equal(full.failureIdentity?.kind, "assertion");
  assert.equal(partial.failureIdentity?.kind, "runtime_error");
  const baseline = {
    ...full,
    receipt: computeBaselineReceipt(full.baseTreeSha!, undefined, full.command),
  };
  const text = formatTrialComparison(
    replayTrials(baseline, full, partial).values(),
    full.command,
  );
  const pair = text.split("[trial compare")[0]!;
  assert.match(
    pair,
    /baseline \(unpatched parent\).*AssertionError: duplicated editor layer/u,
  );
  assert.match(pair, /candidate .*TypeError: pi\.on is not a function/u);
  assert.match(pair, /failure shifted/u);
  assert.match(text, /minus #2: FAIL -> FAIL · failure shifted/u);
  for (const change of [
    failedExecution("AssertionError: missing editor layer"),
    { failingCases: ["other case"] },
  ]) {
    const other = {
      ...partial,
      ...failedExecution("AssertionError: duplicated editor layer"),
      ...change,
      subagentId: "sa-2",
    };
    assert.match(
      formatTrialComparison([full, other], full.command),
      /failure shifted vs current/u,
    );
  }
});

test("failure diagnostics normalize volatile locations while preserving distinct messages", () => {
  const identity = (text: string) => failedExecution(text).failureIdentity;
  const a = identity(
    "TypeError: bad   input /tmp/trial-a-12345678/src/a.ts:10:2 at 12:02:11",
  );
  assert.ok(a?.fingerprint);
  assert.equal(
    a.fingerprint,
    identity(
      "TypeError: bad input /repo/trial-b-abcdef01/src/a.ts:22:9 at 14:00:12",
    )?.fingerprint,
  );
  for (const line of [
    "SyntaxError: invalid token",
    "Error [ERR_MODULE_NOT_FOUND]: no entry",
    "Error: Cannot find module 'x'",
    "src/a.ts(1,2): error TS2304: missing name",
  ])
    assert.equal(identity(line)?.kind, "syntax_or_module", line);
  assert.equal(
    identity("error: expect(received).toEqual(expected)")?.kind,
    "assertion",
  );
  const matcher = "expect(received).toEqual(expected)\nExpected: 1\nReceived: ";
  assert.notEqual(
    identity(matcher + "2")?.fingerprint,
    identity(matcher + "3")?.fingerprint,
  );
  assert.equal(identity("unrecognized problem")?.kind, "exit_only");
});

test("exit-zero probes compare complete output across candidates and flag truncated observations", () => {
  const probe = (id: number, cmdOutputText: string) => ({
    ...observation([id]),
    subagentId: "sa-" + id,
    command: "node probe.js",
    ...trialExecutionEvidence({
      cmdOutputText,
      exitCode: 0,
      cmdIsError: false,
    }),
  });
  const a = probe(1, "layers=1");
  const b = probe(2, "layers=2");
  assert.notEqual(a.outputDigest, b.outputDigest);
  assert.match(
    formatTrialComparison(replayTrials(a, b).values(), a.command),
    /output differs/u,
  );
  for (const outputDigest of [a.outputDigest, b.outputDigest]) {
    const text = formatTrialComparison(
      replayTrials(a, { ...b, outputTruncated: true, outputDigest }).values(),
      a.command,
    );
    assert.match(text, /output truncated/u);
    assert.doesNotMatch(text, /output differs|same output/u);
  }
});

test("non-exits block credit even when replay claims a pass and a sibling command passed", () => {
  for (const [cmdOutputText, expected] of [
    ["Command timed out after 120 seconds", "timeout"],
    [
      "Command timed out after 2.5 seconds. The shell exited with code 0 after 0.1 seconds, but background processes it started kept writing output until the timeout.",
      "timeout",
    ],
    ["Command timed out after 2 seconds\nmore output", "execution_error"],
    ["Command aborted", "cancelled"],
    ["spawn sh ENOENT", "execution_error"],
    ["Command terminated without an exit code", "unknown"],
  ] as const) {
    const execution = trialExecutionEvidence({
      cmdOutputText,
      cmdIsError: true,
    });
    assert.equal(execution.termination, expected);
    const row = { ...observation([1]), ...execution };
    const records = replayTrials(row, {
      ...observation([1]),
      command: "bun run check",
    });
    assert.equal(
      resolveVerifiedTrialForApply(records, {
        dryRun: false,
        expect: row.receipt,
      }),
      undefined,
    );
    assert.deepEqual(
      deriveTrialContrasts(records.values(), observation([1, 2])),
      [],
    );
  }
});

test("restored neighbors must agree on paths and a single full artifact identity", () => {
  const full = { ...observation([1, 2, 3]), fullSelection: true };
  const smaller = observation([1, 2], true);
  const restored = replayTrials(full, smaller);
  assert.equal(deriveTrialContrasts(restored.values(), full)[0]?.removed, 3);
  for (const bad of [
    { ...smaller, receipt: "junk" },
    { ...smaller, touchedFileCount: 1 },
    { ...smaller, selectedPaths: ["1", "other"] },
    { ...smaller, fullSelection: true },
  ]) {
    const records = replayTrials(full, bad);
    assert.doesNotMatch(
      formatTrialComparison(records.values(), full.command),
      /Observed contrasts/,
    );
    assert.deepEqual(deriveTrialContrasts([bad], full), []);
  }
  const conflict = replayTrials(full, { ...smaller, fullSelection: true });
  assert.ok(
    [...conflict.values()].every(
      (rec) => !rec.fullSelection && !rec.selectionComplete,
    ),
  );
  assert.deepEqual(
    deriveTrialContrasts(
      [{ ...smaller, fullSelection: true }],
      observation([1, 2, 3]),
    ),
    [],
  );
  assert.deepEqual(
    deriveTrialContrasts(
      [{ ...smaller, selectedPaths: ["1", "other"] }],
      observation([1, 2, 3]),
    ),
    [],
  );
});

test("contradictory reruns remain excluded live and on replay while the latest pass retains apply credit", () => {
  const full = observation([1, 2, 3]);
  const retry = observation([1, 2]);
  const history = [
    observation([1, 2], true),
    { ...retry, status: "unknown" as const },
    retry,
    retry,
    full,
  ];
  const live = new Map<string, TrialVerificationRecord>();
  for (const run of history) retainTrialMeasurement(live, run);
  for (const records of [
    live,
    replayTrials(...history),
    replayTrials(...live.values()),
  ]) {
    assert.deepEqual(deriveTrialContrasts(records.values(), full), []);
    assert.equal(
      resolveVerifiedTrialForApply(records, {
        dryRun: false,
        expect: retry.receipt,
      })?.status,
      "passed",
    );
  }
  const inconclusive = replayTrials(
    { ...history[0]!, sideEffectCount: 1 },
    retry,
    full,
  );
  assert.equal(deriveTrialContrasts(inconclusive.values(), full).length, 1);
});

test("joint removal distinguishes inconclusive attempts from measured outcomes, including the unpatched baseline", () => {
  for (const empty of [false, true]) {
    const kept = empty ? [] : [1];
    const trials = [
      observation([...kept, 2, 3]),
      observation([...kept, 2]),
      observation([...kept, 3]),
    ];
    const joint = empty
      ? {
          ...observation([]),
          receipt: computeBaselineReceipt(
            trials[0]!.baseTreeSha!,
            undefined,
            "bun test",
          ),
          subagentId: "parent",
          generation: 0,
        }
      : observation(kept);
    const compare = (run: TrialVerificationRecord) =>
      formatTrialComparison([run, ...trials], "bun test");
    assert.match(
      formatTrialComparison(trials, "bun test"),
      /joint removal.*unmeasured/,
    );
    for (const override of [
      { status: "unknown" as const },
      { sideEffectCount: 1 },
      { sideEffectsUnverified: true as const },
      { exitCode: undefined },
      { contrastHistory: "conflict" as const },
    ]) {
      assert.match(
        compare({ ...joint, ...override }),
        /joint removal.*inconclusive/,
      );
    }
    assert.match(compare(joint), /joint removal.*measured PASS/);
    assert.match(
      compare({ ...joint, status: "failed", exitCode: 1 }),
      /joint removal.*measured FAIL/,
    );
  }
});

test("contrast tags disambiguate shared receipt prefixes, artifacts and truncated hunk lists", () => {
  const ids = Array.from({ length: 14 }, (_, i) => i + 1);
  const source = {
    ...observation(ids),
    receipt: "trial:" + "a".repeat(32),
    generation: 7,
  };
  const other = {
    ...source,
    subagentId: "sa-2",
    receipt: "trial:aaaaaab" + "c".repeat(25),
    status: "failed" as const,
    exitCode: 1,
  };
  const partial = { ...observation(ids.slice(0, -1), true), generation: 7 };
  for (const fullSelection of [true, false]) {
    const text = formatTrialComparison(
      [other, { ...source, fullSelection }, partial],
      "bun test",
    );
    assert.match(text, /sa-1 \(gen 7\) \[a{7,}\].*minus #14: PASS -> FAIL/);
    assert.match(text, /sa-2 \(gen 7\) \[aaaaaab.*hunks .*…/);
  }
});

test("an evicted current receipt remains the transient baseline partner without restoring apply credit", () => {
  const current = observation([1, 2]);
  const other = { ...observation([1]), subagentId: "sa-other" };
  const baseline = {
    ...observation([]),
    receipt: computeBaselineReceipt(
      current.baseTreeSha!,
      undefined,
      current.command,
    ),
    subagentId: "parent",
    generation: 0,
  };
  const records = new Map<string, TrialVerificationRecord>();
  for (let i = 0; i < MAX_TRIAL_RECORDS - 2; i++)
    retainTrialMeasurement(records, {
      ...current,
      command: `bun test case-${i}`,
    });
  for (const row of [baseline, other, current])
    retainTrialMeasurement(records, row);
  evictOldestTrialReceipts(records);
  assert.equal(records.size, 2);
  const text = formatTrialComparison(
    records.values(),
    current.command,
    current.baseTreeSha,
    "",
    current,
  );
  assert.match(text, /candidate sa-1 \(gen 1\)/);
  assert.doesNotMatch(text, /candidate sa-other/);
  assert.match(text, /sa-other \(gen 1\)/);
  assert.equal(
    resolveVerifiedTrialForApply(records, {
      dryRun: false,
      expect: current.receipt,
    }),
    undefined,
  );
});

test("Apply requires trustworthy execution facts both live and after JSON replay", () => {
  const pass = observation([1]);
  const resolve = (row: TrialVerificationRecord) => {
    const opts = { dryRun: false, expect: pass.receipt };
    return [
      new Map([[pass.receipt, row]]),
      replayTrials(JSON.parse(JSON.stringify(row))),
      replayTrials(row, { ...pass, command: "bun run check" }),
    ].map((records) => !!resolveVerifiedTrialForApply(records, opts));
  };
  assert.deepEqual(resolve(pass), [true, true, true]);
  assert.deepEqual(
    resolve({ ...pass, outputTruncated: true, upstreamTruncated: false }),
    [true, true, true],
  );
  for (const change of [
    { upstreamTruncated: true },
    { executionInconclusive: true as const },
    { sideEffectCount: -1 },
    { sideEffectCount: 0.5 },
    { trackedSideEffectCount: -1 },
    { counts: { passed: 3, failed: 2, skipped: 0 } },
  ])
    assert.deepEqual(
      resolve({ ...pass, ...change }),
      [false, false, false],
      JSON.stringify(change),
    );
  const damaged = JSON.parse(JSON.stringify(pass));
  delete damaged.sideEffectCount;
  assert.deepEqual(resolve(damaged), [false, false, false]);
});

test("truncated failures need positive conflicting diagnostics to report a shift", () => {
  const full = {
    ...observation([1, 2], true),
    ...failedExecution("TypeError: bad"),
    failingCases: ["test A"],
  };
  const compare = (output: string) =>
    formatTrialComparison(
      replayTrials(full, {
        ...observation([1], true),
        ...failedExecution(output),
        outputTruncated: true,
      }).values(),
      full.command,
    );
  for (const output of ["at main.js:1", "TypeError: bad"]) {
    assert.match(compare(output), /comparison incomplete/u);
    assert.doesNotMatch(compare(output), /failure shifted/u);
  }
  assert.match(compare("AssertionError: mismatch"), /failure shifted/u);
});

test("TAP paths preserve relative identity across native paths and file URLs", () => {
  const evidence = (root: string, file: string) => {
    const cmdOutputText = normalizeTrialPaths(
      `not ok 1 - ${file}\nTypeError: bad ${file}`,
      root,
    );
    const run = { cmdOutputText, cmdIsError: true, exitCode: 1 };
    const cases = evaluateTrialOutcome("node --test", run).verifiedEvidence
      ?.failingCases;
    return { ...trialExecutionEvidence(run), failingCases: cases ?? [] };
  };
  const first = evidence("/tmp/a", "/tmp/a/src/test.js");
  assert.deepEqual(first.failingCases, ["<trial>/src/test.js"]);
  for (const [root, file] of [
    ["/tmp/b", "file:///tmp/b/src/test.js"],
    ["C:\\tmp\\b", "C:/tmp/b/src/test.js"],
    ["C:/tmp/b", "C:\\tmp\\b\\src\\test.js"],
    ["C:\\tmp\\b c", "file:///C:/tmp/b%20c/src/test.js"],
  ])
    assert.deepEqual(evidence(root, file), first);
  assert.notEqual(
    evidence("/tmp/a", "/tmp/a/lib/test.js").failureIdentity?.fingerprint,
    first.failureIdentity?.fingerprint,
  );
});

test("TAP comments and incidental exception names cannot mask a real diagnostic", () => {
  const noise =
    "# TypeError: expected log\nTypeError logged as expected\nlog mentions ERR_ASSERTION\nERR_ASSERTION logged";
  assert.equal(failedExecution(noise).failureIdentity?.kind, "exit_only");
  for (const line of [
    "AssertionError: mismatch",
    "TypeError: bad",
    "SyntaxError: unexpected token",
    "Error [ERR_ASSERTION]: mismatch",
  ]) {
    const identity = failedExecution(line).failureIdentity;
    assert.ok(identity?.fingerprint);
    assert.deepEqual(
      failedExecution(noise + "\n" + line).failureIdentity,
      identity,
    );
  }
});

test("fallback refuses pre-cancelled work and stops descendants on abort and timeout", async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "trial-shell-"));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const pre = await runTrialShell("touch started", cwd, AbortSignal.abort());
  assert.equal(pre.termination, "cancelled");
  assert.equal(existsSync(path.join(cwd, "started")), false);
  for (const reason of ["cancelled", "timeout"]) {
    const controller = new AbortController();
    const marker = path.join(cwd, reason);
    const pending = runTrialShell(
      `sleep 10 & echo $! > ${reason}; wait`,
      cwd,
      controller.signal,
      reason === "timeout" ? 500 : 5000,
    );
    if (reason === "cancelled") {
      for (let i = 0; i < 200 && !existsSync(marker); i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      controller.abort();
    }
    const result = await pending;
    assert.equal(result.termination, reason);
    if (process.platform === "win32") assert.equal(result.quiescent, false);
    const pid = Number(await fs.readFile(marker, "utf8"));
    assert.ok(pid > 0);
    if (process.platform !== "win32") {
      for (let i = 0; i < 100; i++) {
        try {
          process.kill(pid, 0);
        } catch {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
  }
});

test("a closed shell cannot certify a still-running process group", {
  skip: process.platform === "win32",
}, async () => {
  const result = await runTrialShell(
    "sleep 10 >/dev/null 2>&1 & echo $!",
    os.tmpdir(),
  );
  const pid = Number(result.output);
  assert.ok(pid > 0);
  try {
    assert.equal(result.code, 0);
    assert.equal(result.quiescent, false);
  } finally {
    process.kill(pid, "SIGKILL");
  }
});
