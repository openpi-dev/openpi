import assert from "node:assert/strict";
import test from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import modelInfo from "../../../extensions/model-info/index.ts";
import {
  createStaleVerificationTracker,
  isCodeOrConfigPath,
  isVerificationCommand,
  STALE_VERIFICATION_CUSTOM_TYPE,
} from "../../../extensions/model-info/verification-guard.ts";

test("classifies verification commands and code/config paths without flagging pure docs", () => {
  for (const cmd of [
    "bun test",
    "bun run check",
    "npm run test:unit",
    "pnpm typecheck",
    "pytest -q tests/auth",
    "cargo test --workspace",
    "go test ./...",
    "node --experimental-strip-types --test tests/foo.test.ts",
    "tsc --noEmit",
  ]) {
    assert.equal(isVerificationCommand(cmd), true, cmd);
  }
  for (const nonVerify of [
    "ls -la",
    "git status",
    "cat package.json",
    "rg test src/",
    "echo 'bun run test'",
    "rg 'pytest' README.md",
    "git commit -m 'fix cargo test'",
    "bun run checker",
    "npm run test-fixtures",
    "pytest || true",
    "bun test; true",
  ]) {
    assert.equal(isVerificationCommand(nonVerify), false, nonVerify);
  }

  assert.equal(isCodeOrConfigPath("src/auth.ts"), true);
  assert.equal(isCodeOrConfigPath("package.json"), true);
  assert.equal(isCodeOrConfigPath("README.md"), false);
  assert.equal(isCodeOrConfigPath("docs/guide.mdx"), false);
  assert.equal(isCodeOrConfigPath("CHANGELOG.md"), false);
  assert.equal(isCodeOrConfigPath("LICENSE"), false);
});

test("reminds at most once per post-verification code edit generation and ignores doc edits or already-run failing checks", () => {
  const tracker = createStaleVerificationTracker();

  // Pure edits without any prior verification run never nag.
  tracker.observeToolCall({
    toolCallId: "c1",
    toolName: "edit",
    input: { path: "src/app.ts" },
  });
  tracker.observeToolResult({
    toolCallId: "c1",
    toolName: "edit",
    isError: false,
  });
  assert.equal(tracker.checkBeforeSettle(), null);

  // Passing verification establishes a verified baseline.
  tracker.observeToolCall({
    toolCallId: "c2",
    toolName: "bash",
    input: { command: "bun test" },
  });
  tracker.observeToolResult({
    toolCallId: "c2",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
  });
  assert.equal(tracker.checkBeforeSettle(), null);

  // Trailing README update does not invalidate code verification.
  tracker.observeToolCall({
    toolCallId: "c3",
    toolName: "edit",
    input: { path: "README.md" },
  });
  tracker.observeToolResult({
    toolCallId: "c3",
    toolName: "edit",
    isError: false,
  });
  assert.equal(tracker.checkBeforeSettle(), null);

  // Code edit after passing verification triggers exactly ONE reminder, never looping.
  tracker.observeToolCall({
    toolCallId: "c4",
    toolName: "edit",
    input: { path: "src/app.ts" },
  });
  tracker.observeToolResult({
    toolCallId: "c4",
    toolName: "edit",
    isError: false,
  });
  const firstNotice = tracker.checkBeforeSettle();
  assert.match(firstNotice ?? "", /src\/app\.ts.*bun test/);
  assert.equal(
    tracker.checkBeforeSettle(),
    null,
    "must not repeat for the same mutation generation",
  );

  // Another edit followed by an attempted (even failing) test run means verification WAS attempted — no stale nag.
  tracker.observeToolCall({
    toolCallId: "c5",
    toolName: "write",
    input: { path: "src/helper.ts" },
  });
  tracker.observeToolResult({
    toolCallId: "c5",
    toolName: "write",
    isError: false,
  });
  tracker.observeToolCall({
    toolCallId: "c6",
    toolName: "bash",
    input: { command: "bun test" },
  });
  tracker.observeToolResult({
    toolCallId: "c6",
    toolName: "bash",
    isError: true,
    details: { exitCode: 1 },
  });
  assert.equal(tracker.checkBeforeSettle(), null);
});

test("model-info wires stale-verification notice into agent_before_settle boundary continuation", () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const pi = {
    on(event: string, handler: (...args: unknown[]) => unknown) {
      handlers.set(event, handler);
    },
    events: {
      on() {
        return () => {};
      },
      emit() {},
    },
    getThinkingLevel: () => "high",
  } as unknown as ExtensionAPI;
  const ctx = {
    model: { provider: "openai-codex", id: "gpt-6.1-terra", reasoning: true },
    getContextUsage: () => ({
      tokens: 4_000,
      contextWindow: 128_000,
      percent: 3,
    }),
    sessionManager: {
      getSessionId: () => "verify-session",
      getBranch: () => [],
      getLeafId: () => null,
    },
  } as unknown as ExtensionContext;

  modelInfo(pi);
  handlers.get("session_start")?.({}, ctx);
  handlers.get("agent_start")?.({}, ctx);

  handlers.get("tool_call")?.(
    { toolCallId: "t1", toolName: "bash", input: { command: "bun run check" } },
    ctx,
  );
  handlers.get("tool_result")?.(
    {
      toolCallId: "t1",
      toolName: "bash",
      isError: false,
      details: { exitCode: 0 },
    },
    ctx,
  );
  handlers.get("tool_call")?.(
    { toolCallId: "t2", toolName: "edit", input: { path: "src/index.ts" } },
    ctx,
  );
  handlers.get("tool_result")?.(
    { toolCallId: "t2", toolName: "edit", isError: false },
    ctx,
  );

  const settleResult = handlers.get("agent_before_settle")?.(
    {
      type: "agent_before_settle",
      outcome: "completed",
      continue: false,
      entries: [],
      context: { pendingMessages: [] },
    },
    ctx,
  ) as
    | {
        continue?: boolean;
        entries?: Array<{
          type: string;
          customType?: string;
          content?: string;
        }>;
      }
    | undefined;

  assert.equal(settleResult?.continue, true);
  assert.equal(settleResult?.entries?.length, 1);
  assert.equal(
    settleResult?.entries?.[0]?.customType,
    STALE_VERIFICATION_CUSTOM_TYPE,
  );
  assert.match(settleResult?.entries?.[0]?.content ?? "", /src\/index\.ts/);

  // Settling again without further edits must allow immediate settlement (no infinite loop).
  const secondSettle = handlers.get("agent_before_settle")?.(
    {
      type: "agent_before_settle",
      outcome: "completed",
      continue: false,
      entries: [],
      context: { pendingMessages: [] },
    },
    ctx,
  );
  assert.equal(secondSettle, undefined);
});

test("verification tracker handles concurrent edit-during-test ordering, structuredContent exit_code, structured_output suppression, and boundary continuations", () => {
  const tracker = createStaleVerificationTracker();

  // Establish initial verified baseline using native Pi structuredContent.exit_code = 0.
  tracker.observeToolCall({
    toolCallId: "base",
    toolName: "bash",
    input: { command: "bun test" },
  });
  tracker.observeToolResult({
    toolCallId: "base",
    toolName: "bash",
    isError: false,
    structuredContent: { exit_code: 0 },
  });

  // Concurrent race: T2 starts test -> T3 edits code while test is running -> T4 test finishes.
  // Because T2 started BEFORE T3's mutation completed, T2 did NOT verify T3's edit!
  tracker.observeToolCall({
    toolCallId: "race-test",
    toolName: "bash",
    input: { command: "bun test" },
  });
  tracker.observeToolCall({
    toolCallId: "race-edit",
    toolName: "edit",
    input: { path: "src/race.ts" },
  });
  tracker.observeToolResult({
    toolCallId: "race-edit",
    toolName: "edit",
    isError: false,
  });
  tracker.observeToolResult({
    toolCallId: "race-test",
    toolName: "bash",
    isError: false,
    structuredContent: { exit_code: 0 },
  });

  // structured_output termination turn must NOT be hijacked by a text continuation reminder.
  tracker.observeToolCall({
    toolCallId: "so-1",
    toolName: "structured_output",
    input: { ok: true },
  });
  assert.equal(tracker.checkBeforeSettle(), null);

  // On a fresh prompt without structured_output, concurrent edit-during-test DOES fire reminder,
  // and simulated agent_start boundary continuation does NOT wipe the reminded state!
  tracker.reset();
  tracker.observeToolCall({
    toolCallId: "b1",
    toolName: "bash",
    input: { command: "pytest" },
  });
  tracker.observeToolResult({
    toolCallId: "b1",
    toolName: "bash",
    isError: false,
    structuredContent: { exit_code: 0 },
  });
  tracker.observeToolCall({
    toolCallId: "b2-test",
    toolName: "bash",
    input: { command: "pytest" },
  });
  tracker.observeToolCall({
    toolCallId: "b3-edit",
    toolName: "edit",
    input: { path: "app/main.py" },
  });
  tracker.observeToolResult({
    toolCallId: "b3-edit",
    toolName: "edit",
    isError: false,
  });
  tracker.observeToolResult({
    toolCallId: "b2-test",
    toolName: "bash",
    isError: false,
    structuredContent: { exit_code: 0 },
  });
  const reminder = tracker.checkBeforeSettle();
  assert.match(reminder ?? "", /app\/main\.py.*pytest/);
  assert.equal(tracker.checkBeforeSettle(), null);
});

test("wave L1: reminds once on unexecuted final code/config edit after arbitrary shell use without test-runner regex", () => {
  const tracker = createStaleVerificationTracker();

  // 1. Write-only prompt (no prior confirmed shell execution) stays silent.
  tracker.observeToolCall({
    toolCallId: "w1",
    toolName: "write",
    input: { path: "scripts/release.ts" },
  });
  tracker.observeToolResult({
    toolCallId: "w1",
    toolName: "write",
    isError: false,
  });
  assert.equal(tracker.checkBeforeSettle(), null);

  // 2. Arbitrary shell command (e.g. `bun run release`, NOT matching isVerificationCommand) confirms shell is usable.
  tracker.observeToolCall({
    toolCallId: "s1",
    toolName: "bash",
    input: { command: "bun run release" },
  });
  tracker.observeToolResult({
    toolCallId: "s1",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
  });
  assert.equal(tracker.checkBeforeSettle(), null);

  // 3. Pure data file edit (.csv) stays silent for L1.
  tracker.observeToolCall({
    toolCallId: "d1",
    toolName: "write",
    input: { path: "output/results.csv" },
  });
  tracker.observeToolResult({
    toolCallId: "d1",
    toolName: "write",
    isError: false,
  });
  assert.equal(tracker.checkBeforeSettle(), null);

  // 4. Subsequent code edit with zero execution triggers exactly ONE L1 reminder.
  tracker.observeToolCall({
    toolCallId: "e1",
    toolName: "edit",
    input: { path: "scripts/release.ts" },
  });
  tracker.observeToolResult({
    toolCallId: "e1",
    toolName: "edit",
    isError: false,
  });
  assert.equal(
    tracker.checkBeforeSettle({ allowUnexecutedFallback: false }),
    null,
    "bound child session suppresses L1 fallback",
  );
  const notice = tracker.checkBeforeSettle();
  assert.match(
    notice ?? "",
    /No command execution was observed after the latest edit to scripts\/release\.ts/,
  );
  assert.equal(
    tracker.checkBeforeSettle(),
    null,
    "L1 must fire at most once per prompt",
  );

  // 5. Running any arbitrary command after an edit suppresses L1 cleanly.
  tracker.reset();
  tracker.observeToolCall({
    toolCallId: "e2",
    toolName: "edit",
    input: { path: "cracker.py" },
  });
  tracker.observeToolResult({
    toolCallId: "e2",
    toolName: "edit",
    isError: false,
  });
  tracker.observeToolCall({
    toolCallId: "s2",
    toolName: "bash",
    input: { command: "python3 -c 'import cracker'" },
  });
  tracker.observeToolResult({
    toolCallId: "s2",
    toolName: "bash",
    isError: false,
    details: { exitCode: 0 },
  });
  assert.equal(tracker.checkBeforeSettle(), null);
});

function runStaleScopeScript(
  steps: readonly (
    | { readonly edit: string }
    | {
        readonly bash: string;
        readonly exitCode: number;
        readonly output?: string;
      }
  )[],
) {
  const tracker = createStaleVerificationTracker();
  steps.forEach((step, index) => {
    const toolCallId = `scope-${index}`;
    if ("edit" in step) {
      tracker.observeToolCall({
        toolCallId,
        toolName: "edit",
        input: { path: step.edit },
      });
      tracker.observeToolResult({
        toolCallId,
        toolName: "edit",
        isError: false,
      });
      return;
    }
    tracker.observeToolCall({
      toolCallId,
      toolName: "bash",
      input: { command: step.bash },
    });
    tracker.observeToolResult({
      toolCallId,
      toolName: "bash",
      isError: step.exitCode !== 0,
      details: { exitCode: step.exitCode },
      ...(step.output !== undefined
        ? { content: [{ type: "text", text: step.output }] }
        : {}),
    });
  });
  return tracker;
}

test("wave R: reminds once when a passing test scope was not re-run after a later edit covered only by another check kind", () => {
  const tracker = runStaleScopeScript([
    { bash: "bun test", exitCode: 0 },
    { edit: "src/auth.ts" },
    { bash: "eslint .", exitCode: 0 },
  ]);
  assert.equal(
    tracker.checkBeforeSettle({ allowStaleScopeReminder: false }),
    null,
    "bound child sessions suppress the stale-scope reminder",
  );
  assert.match(
    tracker.checkBeforeSettle() ?? "",
    /`bun test` passed earlier.*src\/auth\.ts.*eslint/,
  );
  assert.equal(tracker.checkBeforeSettle(), null, "fires at most once");
});

test("wave R: stale-scope reminder stays silent when the same kind, a wildcard check, or only lint/doc scopes apply, and collection-only runs never clear a scope", () => {
  const silentCases = {
    "same kind clears a targeted run": [
      { bash: "bun test a.test.ts", exitCode: 0 },
      { edit: "src/a.ts" },
      { bash: "bun test", exitCode: 0 },
    ],
    "wildcard check alias clears every scope": [
      { bash: "bun test", exitCode: 0 },
      { edit: "src/a.ts" },
      { bash: "bun run check", exitCode: 0 },
    ],
    "only passing scopes are reported": [
      { bash: "bun test", exitCode: 1 },
      { edit: "src/a.ts" },
      { bash: "tsc --noEmit", exitCode: 0 },
    ],
    "doc-only edits do not stale a scope": [
      { bash: "bun test", exitCode: 0 },
      { edit: "README.md" },
      { bash: "tsc --noEmit", exitCode: 0 },
    ],
    "lint is never reported": [
      { bash: "eslint .", exitCode: 0 },
      { edit: "src/a.ts" },
      { bash: "bun test", exitCode: 0 },
    ],
  } as const;
  for (const [name, steps] of Object.entries(silentCases)) {
    assert.equal(runStaleScopeScript(steps).checkBeforeSettle(), null, name);
  }

  const collectOnly = runStaleScopeScript([
    { bash: "pytest", exitCode: 0, output: "3 passed in 0.10s" },
    { edit: "app/models.py" },
    { bash: "tsc --noEmit", exitCode: 0 },
    {
      bash: "pytest --collect-only",
      exitCode: 0,
      output: "3 tests collected in 0.01s",
    },
  ]);
  assert.match(
    collectOnly.checkBeforeSettle() ?? "",
    /`pytest` passed earlier.*app\/models\.py/,
    "a collection-only run must not clear the test scope",
  );

  const goList = runStaleScopeScript([
    { bash: "go test ./...", exitCode: 0, output: "ok pkg 0.01s" },
    { edit: "pkg/main.go" },
    { bash: "tsc --noEmit", exitCode: 0 },
    { bash: "go test -list .", exitCode: 0, output: "TestOne\nok pkg 0.01s" },
  ]);
  assert.match(
    goList.checkBeforeSettle() ?? "",
    /`go test .*passed earlier.*main\.go/,
  );

  const pathArgsNotMisclassified = runStaleScopeScript([
    { bash: "pytest tests/lint/", exitCode: 0, output: "2 passed in 0.05s" },
    { edit: "app/models.py" },
    { bash: "mypy app", exitCode: 0 },
  ]);
  assert.match(
    pathArgsNotMisclassified.checkBeforeSettle() ?? "",
    /`pytest tests\/lint\/` passed earlier.*app\/models\.py/,
    "a test path containing 'lint' must stay classified as test, not lint",
  );

  const verifyPathNotWildcard = runStaleScopeScript([
    { bash: "mypy app", exitCode: 0 },
    { edit: "app/models.py" },
    { bash: "pytest tests/verify/", exitCode: 0, output: "2 passed in 0.05s" },
  ]);
  assert.match(
    verifyPathNotWildcard.checkBeforeSettle() ?? "",
    /`mypy app` passed earlier.*app\/models\.py/,
    "a test path containing 'verify' must not act as a wildcard check clearing typecheck",
  );
});

test("wave X.2: adequacy challenge catches filtered verification and scratch-only /tmp execution without flagging unfiltered suites or log redirects", () => {
  // 1. Filtered test run (-k / ::case) triggers once; unfiltered run stays silent.
  const filtered = runStaleScopeScript([
    { edit: "src/compaction.py" },
    {
      bash: "pytest tests/test_compaction.py -k basic",
      exitCode: 0,
      output: "1 passed in 0.1s",
    },
  ]);
  assert.equal(
    filtered.checkBeforeSettle({ allowAdequacyChallenge: false }),
    null,
    "bound children suppress adequacy challenge",
  );
  assert.match(
    filtered.checkBeforeSettle() ?? "",
    /filtered\/narrow check.*src\/compaction\.py/,
  );
  assert.equal(filtered.checkBeforeSettle(), null, "fires at most once");

  const unfiltered = runStaleScopeScript([
    { edit: "src/compaction.py" },
    { bash: "pytest", exitCode: 0, output: "12 passed in 1.2s" },
  ]);
  assert.equal(unfiltered.checkBeforeSettle(), null);

  // 2. Scratch-only /tmp driver execution triggers once; log redirection (> /tmp/out.log) is NOT scratch-only.
  const scratchOnly = runStaleScopeScript([
    { edit: "solution.cpp" },
    {
      bash: "g++ -O3 solution.cpp /tmp/gauss.cpp -o /tmp/gauss && /tmp/gauss",
      exitCode: 0,
      output: "relative mse 1e-24",
    },
  ]);
  assert.match(
    scratchOnly.checkBeforeSettle() ?? "",
    /scratch\/tmp command.*solution\.cpp/,
  );
  assert.equal(scratchOnly.checkBeforeSettle(), null);

  const logRedirect = runStaleScopeScript([
    { edit: "solution.cpp" },
    {
      bash: "make -C /app -j2 test > /tmp/make.log 2>&1; rc=$?; tail -n 20 /tmp/make.log; exit $rc",
      exitCode: 0,
      output: "5 passed",
    },
  ]);
  assert.equal(logRedirect.checkBeforeSettle(), null);

  // 3. Delivery snapshot distinguishes scratch /tmp writes from real workspace writes (including doc/txt deliverables).
  const scratchWrite = createStaleVerificationTracker();
  scratchWrite.observeToolCall({
    toolCallId: "sw1",
    toolName: "write",
    input: { path: "/tmp/probe.py" },
  });
  scratchWrite.observeToolResult({
    toolCallId: "sw1",
    toolName: "write",
    isError: false,
  });
  assert.deepEqual(scratchWrite.getDeliverySnapshot(), {
    workspaceMutationCount: 0,
    sawScratchActivity: true,
  });

  scratchWrite.observeToolCall({
    toolCallId: "dw1",
    toolName: "write",
    input: { path: "output/report.txt" },
  });
  scratchWrite.observeToolResult({
    toolCallId: "dw1",
    toolName: "write",
    isError: false,
  });
  assert.deepEqual(scratchWrite.getDeliverySnapshot(), {
    workspaceMutationCount: 1,
    sawScratchActivity: true,
  });

  // 4. Non-executing make flags (-n, -t) are rejected as verification, and workspace runs with /tmp args are NOT scratch-only.
  assert.equal(isVerificationCommand("make -n test"), false);
  assert.equal(isVerificationCommand("make -t check"), false);
  assert.equal(isVerificationCommand("make -C /app -j2 test"), true);

  const workspaceWithTmpArg = runStaleScopeScript([
    { edit: "src/main.py" },
    {
      bash: "python3 src/main.py --output /tmp/result.json",
      exitCode: 0,
      output: "ok",
    },
  ]);
  assert.equal(workspaceWithTmpArg.checkBeforeSettle(), null);
});
