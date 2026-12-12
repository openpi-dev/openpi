import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { Effect, Exit, Layer, ManagedRuntime, Stream } from "effect";
import {
  OPENPI_OWNER_SOURCE_PATHS,
  patchOwnedTools,
} from "../../../extensions/shared/tool-surface.ts";
import {
  applyWorkspaceHandoff,
  formatWorkspaceHandoffHeader,
  prepareCounterfactualTrial,
  sealGenerationHandoff,
} from "../../../extensions/shared/workspace-handoff.ts";
import {
  checkoutDetachedTrialWorktree,
  cleanupEphemeralTrialWorktree,
  createSnapshotWorktree,
  reclaimWorktree,
} from "../../../extensions/shared/worktree.ts";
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
    /reviewer \[built-in · inherited-tools\] model=openai-codex\/gpt-6\.2-astra/,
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
