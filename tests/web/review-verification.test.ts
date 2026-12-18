import { reviewContextHash } from "../../web/runtime/verification-receipts.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  collectReviewEvidence,
  projectReviewEvidence,
} from "../../web/host/review-verification.ts";
import {
  reviewCommand,
  safeReviewText,
  type VerificationReceipt,
} from "../../web/protocol/review-verification.ts";

const path = "a.test.ts",
  hash = "a".repeat(64),
  other = "b".repeat(64);
const files = [
  { path, status: "modified" as const },
  { path: "b.ts", status: "added" as const },
];
const sessionId = "s",
  promptEntryId = "p";
const write = { path, afterHash: hash, seq: 1, toolCallId: "write" };
const target = {
  path,
  mutationPrompt: promptEntryId,
  mutationSeq: 1,
  startHash: hash,
  endHash: hash,
};
const user = { id: "p", type: "message", message: { role: "user" } };
function call(id: string, name: string, input: unknown) {
  return {
    id,
    type: "message",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id, name, arguments: input }],
    },
  };
}
function changes(mutations = [write]) {
  return {
    type: "custom",
    id: "changes",
    customType: "openpi-web-turn-changes",
    data: {
      version: 2,
      sessionId,
      promptEntryId,
      source: "file-tools",
      state: "complete",
      files: [...new Set(mutations.map((f) => f.path))].map((path) => ({
        path,
        status: "modified",
        diff: "",
        diffTruncated: false,
        additions: 0,
        deletions: 0,
      })),
      fileCount: new Set(mutations.map((f) => f.path)).size,
      mutations,
    },
  };
}
function run(
  seq = 2,
  overrides: Partial<VerificationReceipt> = {},
  command = "bun test " + path,
  output?: string,
) {
  const toolCallId = "test-" + seq;
  const data: VerificationReceipt = {
    version: 1,
    sessionId,
    promptEntryId,
    toolCallId,
    contextHash: reviewContextHash("/workspace", command),
    startedSeq: seq,
    completedSeq: seq + 1,
    kind: "test",
    outcome: "passed",
    termination: "exited",
    exitCode: 0,
    truncated: false,
    targets: [target],
    counts: { passed: 1, failed: 0, skipped: 0 },
    ...overrides,
  };
  const isError = data.exitCode === 1;
  return [
    call(toolCallId, "bash", { command }),
    {
      id: "receipt-" + seq,
      type: "custom",
      customType: "openpi-web-verification",
      data,
    },
    {
      id: "result-" + seq,
      type: "message",
      message: {
        role: "toolResult",
        toolCallId,
        toolName: "bash",
        isError,
        content: [
          {
            type: "text",
            text:
              output ??
              path +
                ":\n" +
                (isError
                  ? data.kind === "test"
                    ? "(fail) bad\n0 pass\n1 fail\nRan 1 test across 1 file."
                    : "error TS2322"
                  : "(pass) works\n1 pass\n0 fail\nRan 1 test across 1 file."),
          },
        ],
      },
    },
  ];
}
function written(toolCallId: string, toolName = "write") {
  return {
    id: "result-" + toolCallId,
    type: "message",
    message: { role: "toolResult", toolCallId, toolName, isError: false },
  };
}
const base = [user, call("write", "write", { path }), written("write")];
const branch = [
  ...base,
  ...run(),
  call("b", "write", { path: "b.ts" }),
  written("b"),
  changes([write, { ...write, path: "b.ts", seq: 4, toolCallId: "b" }]),
];
function project(
  entries: Parameters<typeof collectReviewEvidence>[0],
  current = hash,
  limits = {},
) {
  return projectReviewEvidence(
    collectReviewEvidence(entries, { sessionId, cwd: "/workspace", ...limits }),
    files,
    new Map([
      [path, current],
      ["b.ts", hash],
    ]),
  );
}
test("the explicit executed test alone earns a pass and every content boundary matters", () => {
  const projected = project(branch);
  assert.deepEqual(
    projected.files.map((f) => f.status),
    ["fresh", "unverified"],
  );
  assert.equal(
    project(branch, hash, { undo: new Map([[path, "changes"]]) }).files[0]
      ?.status,
    "inconclusive",
  );
  assert.equal(
    project(branch, hash, { undo: new Map([[path, "write"]]) }).files[0]
      ?.status,
    "fresh",
  );
  assert.ok(!JSON.stringify(projected).includes(hash));
  assert.equal(project(branch, other).files[0]?.status, "inconclusive");
  assert.equal(project(branch, other).partial, true);
  for (const change of [
    { startHash: other },
    { endHash: other },
    { mutationSeq: 4 },
    { uncertain: true as const },
  ]) {
    assert.equal(
      project([
        ...base,
        ...run(2, { targets: [{ ...target, ...change }] }),
        changes(),
      ]).files[0]?.status,
      "inconclusive",
    );
  }
  for (const seq of [3, 5]) {
    const edited = { ...write, toolCallId: "edit", seq, afterHash: other };
    const result = project(
      [
        ...base,
        ...run(2, { completedSeq: 4 }),
        call("edit", "edit", { path }),
        written("edit", "edit"),
        changes([write, edited]),
      ],
      other,
    );
    assert.equal(result.files[0]?.status, seq === 5 ? "stale" : "inconclusive");
  }
});
test("same scope can recover, but a passing test cannot clear a typecheck failure", () => {
  const failed = { outcome: "failed" as const, exitCode: 1, counts: undefined };
  for (const type of [true, false]) {
    const first = type
      ? run(2, { ...failed, kind: "typecheck" }, "tsc --noEmit " + path)
      : run(2, { ...failed, counts: { passed: 0, failed: 1, skipped: 0 } });
    assert.equal(
      project([...base, ...first, changes()]).files[0]?.status,
      "failed",
    );
    const result = project([...base, ...first, ...run(4), changes()]);
    assert.equal(result.files[0]?.status, type ? "failed" : "fresh");
  }
});
test("incomplete, conflicting, forged or out-of-window evidence never revives a pass", () => {
  for (const override of [
    { contextHash: undefined },
    { contextHash: reviewContextHash("/other", "bun test " + path) },
    {
      contextHash: reviewContextHash(
        "/workspace",
        "cd ../other && bun test " + path,
      ),
    },
    { truncated: true },
    { exitCode: undefined },
    { executionInconclusive: true as const },
    { sessionId: "wrong" },
    { termination: "cancelled" as const },
    { termination: "timeout" as const },
    { outcome: "zero-tests" as const },
    { outcome: "collection-only" as const },
    { outcome: "all-skipped" as const },
  ]) {
    assert.notEqual(
      project([...base, ...run(2, override), changes()]).files[0]?.status,
      "fresh",
    );
  }
  for (const output of [
    "other-a.test.ts:\na.test.ts:\n(pass) works\n1 pass\n0 fail\nRan 1 test across 1 file.",
    "a.test.ts:\n1 pass\n0 fail\nRan 0 tests across 1 file.",
    "a.test.ts:\n(pass) works\n1 pass\n0 fail\nRan 2 tests across 1 file.",
    "Command exited with code 0",
    "1 pass\n0 fail",
    "b.test.ts:\n1 pass\n0 fail",
    "a.test.ts:\n0 pass\n1 skip",
    "No tests found",
    "a.test.ts:\n1 pass\n0 fail\nRan 1 test across 2 files.",
  ]) {
    assert.notEqual(
      project([...base, ...run(2, {}, undefined, output), changes()]).files[0]
        ?.status,
      "fresh",
    );
  }
  for (const cmd of [
    "bun run test",
    "bun test *.ts",
    "bun test a.test.ts | tail",
    "cd tmp && bun test a.test.ts",
  ]) {
    assert.notEqual(
      project([...base, ...run(2, {}, cmd), changes()]).files[0]?.status,
      "fresh",
    );
  }
  for (const limits of [{ events: 3 }, { runs: 0 }]) {
    const result = project(branch, hash, limits);
    assert.equal(result.partial, true);
    assert.ok(!result.files.some((f) => f.status === "fresh"));
  }
  for (const entries of [
    branch.filter((e) => e.type !== "custom"),
    branch.filter((e) => e.id !== "receipt-2"),
    branch.slice(0, -1),
    [
      ...branch.slice(0, -1),
      {
        type: "custom",
        id: "legacy",
        customType: "openpi-web-turn-changes",
        data: { version: 1, sessionId, promptEntryId, fileCount: 1 },
      },
    ],
    [...branch, call("unrecorded", "edit", { path })],
    [...branch, ...run(6).filter((e) => e.id !== "receipt-6")],
  ]) {
    assert.notEqual(project(entries).files[0]?.status, "fresh");
  }
  const long = Array.from({ length: 200 }, (_, i) => ({
    path: "测".repeat(400) + i,
    status: "modified" as const,
  }));
  const result = projectReviewEvidence(
    collectReviewEvidence(branch, { sessionId }),
    long,
    new Map(),
  );
  assert.equal(result.partial, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 65536);
  const safe = reviewCommand(
    "bun test --token secret123 /Users/name/private\x1b[31m" + "x".repeat(700),
  );
  assert.equal(safe.commandModified, true);
  assert.doesNotMatch(safe.command, /secret123|Users|\x1b/u);
  assert.ok(safe.command.length <= 512);
});
test("CAS can link a candidate, never assert parent per-file coverage", () => {
  const receipt = "trial:" + "a".repeat(32),
    command = "bun test";
  const trial = {
    type: "custom",
    customType: "openpi-trial-evidence",
    id: "trial",
    data: {
      receipt,
      command,
      status: "passed",
      subagentId: "sa-1",
      generation: 1,
      exitCode: 0,
      termination: "exited",
      counts: { passed: 1, failed: 0, skipped: 0 },
      sideEffectCount: 0,
      touchedFileCount: 1,
      durationMs: 100,
      recordedAt: 1,
    },
  };
  const apply = (input = {}) => [
    call("apply", "agent", {
      op: "apply",
      id: "sa-1",
      expect: receipt,
      ...input,
    }),
    {
      id: "done",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "apply",
        toolName: "agent",
        isError: false,
        details: {
          id: "sa-1",
          generation: 1,
          op: "apply",
          applied: true,
          target: "parent",
          dryRun: false,
          touchedPaths: [path],
          verifiedTrialCommand: command,
          verifiedTrialEvidence: { status: "passed", command },
        },
      },
    },
  ];
  const ok = project([user, trial, ...apply()]);
  assert.equal(ok.runs[0]?.scope, "applied");
  assert.equal(ok.files[0]?.status, "unverified");
  for (const params of [
    { dry_run: true },
    { target: "other" },
    { expect: "mismatch" },
  ])
    assert.equal(
      project([user, trial, ...apply(params)]).runs[0]?.scope,
      "candidate",
    );
  assert.equal(project([user, trial]).runs[0]?.scope, "candidate");
  const failureIdentity = {
    kind: "assertion",
    fingerprint: "deadbeef",
    summary: "Expected 1",
  };
  const failed = {
    ...trial,
    id: "bad",
    data: { ...trial.data, status: "failed", exitCode: 1, failureIdentity },
  };
  const result = project([
    user,
    { ...trial, data: { ...trial.data, receipt: "baseline:123" } },
    failed,
  ]);
  assert.equal(result.runs.length, 1);
  assert.deepEqual(result.runs[0]?.failure, failureIdentity);
  const secret = project([
    user,
    {
      ...failed,
      data: {
        ...failed.data,
        failureIdentity: {
          ...failureIdentity,
          summary:
            'failure --password="do not expose ' + "secret ".repeat(40) + '"',
        },
      },
    },
  ]);
  assert.equal(secret.runs[0]?.failure?.summary, "failure [redacted]");
  for (const blocked of [
    failed,
    {
      ...trial,
      id: "truncated",
      data: { ...trial.data, outputTruncated: true },
    },
    { ...trial, id: "sideEffect", data: { ...trial.data, sideEffectCount: 1 } },
  ])
    assert.ok(
      !project([user, blocked, trial, ...apply()]).runs.some(
        (r) => r.scope === "applied",
      ),
    );
});

test("native lifecycle bounds constrain receipt sequences and missing writes", () => {
  const [, request, result] = base;
  for (const entries of [
    [user, ...run(), request!, result!, changes()],
    [user, request!, ...run(), changes()],
  ]) {
    assert.equal(project(entries).files[0]?.status, "inconclusive");
  }
  const [bash, receipt, done] = run();
  assert.notEqual(
    project([...base, bash!, done!, receipt!, changes()]).files[0]?.status,
    "fresh",
  );
});
test("a complete local proof survives unrelated expired and legacy history", () => {
  const legacy = {
    type: "custom",
    id: "legacy",
    customType: "openpi-web-turn-changes",
    data: { version: 1, sessionId, fileCount: 1 },
  };
  for (const prefix of [
    [legacy],
    Array.from({ length: 512 }, (_, i) => ({ type: "custom", id: "old-" + i })),
  ]) {
    const recovered = project([...prefix, ...branch]);
    assert.equal(recovered.partial, true);
    assert.equal(recovered.files[0]?.status, "fresh");
  }
  assert.notEqual(
    project([...base, legacy, ...run(), changes()]).files[0]?.status,
    "fresh",
  );
});
test("only direct workspace commands have workspace scope", () => {
  for (const command of [
    "cd ../other && bun test",
    "bun test --filter foo",
    "bun run test",
    "bun test > out",
    "(bun test)",
    "env -C other bun test",
    "bun test",
  ]) {
    const projected = project([user, ...run(2, { targets: [] }, command)]);
    if (command === "bun test")
      assert.equal(projected.runs[0]?.scope, "workspace");
    else if (command.startsWith("cd "))
      assert.equal(projected.runs[0]?.scope, "unscoped");
    else assert.ok(projected.runs.every((r) => r.scope === "unscoped"));
  }
});

test("sensitive shell words stay redacted through escapes and summary limits", () => {
  for (const value of [
    String.raw`--token=foo\ bar`,
    '--token="abc"def',
    String.raw`--password="hello \"test\" world"`,
    String.raw`PASSWORD=foo\ bar`,
  ]) {
    assert.equal(
      reviewCommand("bun test " + value).command,
      "bun test [redacted]",
    );
    const summary =
      "Failure " + "note ".repeat(31) + " " + value + "x".repeat(300);
    assert.equal(
      safeReviewText(summary),
      "Failure " + "note ".repeat(31) + " [redacted]",
    );
  }
});

test("Pi receipts survive reopen and invalidate earlier sibling verification without retaining contents", async (t) => {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { invalidateUndo, undoBoundary, UNDO_INVALIDATION } = await import(
    "../../web/runtime/undo-invalidation.ts"
  );
  const root = await mkdtemp(join(tmpdir(), "undo-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sibling = SessionManager.inMemory(root);
  const manager = SessionManager.create(root, root);
  manager.appendMessage({
    role: "user",
    content: "change",
    timestamp: Date.now(),
  });
  const leaf = manager.appendMessage({
    role: "assistant",
    content: [],
    api: "openai-responses",
    provider: "fixture",
    model: "fixture",
    stopReason: "stop",
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const timestamp = invalidateUndo(manager, [path], leaf);
  const reopened = SessionManager.open(manager.getSessionFile()!, root);
  const entry = reopened.getEntries().at(-1);
  assert.ok(entry?.type === "custom" && entry.customType === UNDO_INVALIDATION);
  assert.deepEqual(entry.data, { paths: [path], timestamp, leaf });
  assert.equal(
    project([
      ...branch,
      { ...entry, data: { paths: [path], timestamp, leaf: "changes" } },
    ]).files[0]?.status,
    "inconclusive",
  );
  for (const session of [sibling, reopened]) {
    const undo = undoBoundary(session.getCwd());
    const earlier = branch.map((e) => ({
      ...e,
      timestamp: new Date(timestamp - 1).toISOString(),
    }));
    assert.equal(project(earlier).files[0]?.status, "fresh");
    assert.equal(
      project(earlier, hash, { undo }).files[0]?.status,
      "inconclusive",
    );
  }
});
