import assert from "node:assert/strict";
import test from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import modelInfo from "../../../extensions/model-info/index.ts";
import {
  isCodeOrConfigPath,
  isVerificationCommand,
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

test("model-info leaves settlement to Pi after a passing check followed by an edit", () => {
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

  assert.notEqual(settleResult?.continue, true);
  assert.ok(
    !settleResult?.entries?.some(
      (entry) => entry.customType === "openpi-stale-verification",
    ),
  );
});

test("make dry runs do not count as verification", () => {
  // 2. Non-executing make flags (-n, -t) are rejected as verification.
  assert.equal(isVerificationCommand("make -n test"), false);
  assert.equal(isVerificationCommand("make -t check"), false);
  assert.equal(isVerificationCommand("make -C /app -j2 test"), true);
});
