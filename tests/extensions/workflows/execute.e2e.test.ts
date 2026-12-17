/**
 * Execute-level workflow tests: real tool registration through index.ts, the
 * sandbox child process, artifact persistence, and the background follow-up
 * message — with agent sessions faked through the test-only
 * `__setWorkflowTestAgentSessionFactory` injection seam.
 */

import { Type } from "typebox";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type {
  AgentSession,
  AgentSessionEventListener,
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  createAgentSession,
  createEventBus,
  createSyntheticSourceInfo,
  DefaultResourceLoader,
  keyHint,
  keyText,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  createChildResources,
  shutdownAndDisposeChildSession,
} from "../../../extensions/shared/child-session.ts";
import {
  createExecutionAuthority,
  AUTHORITY_CHANNEL,
} from "../../../extensions/shared/execution-authority.ts";
import { registerExecutionControl } from "../../../extensions/shared/execution-control.ts";
import { getSessionChildExecutionAdmission } from "../../../extensions/shared/child-execution-admission.ts";
import { SPINNER_INTERVAL_MS } from "../../../extensions/shared/spinner.ts";
import {
  webCapabilityDetail,
  webCapabilitySnapshot,
} from "../../../extensions/shared/web-observer-registry.ts";
import { reclaimWorktree } from "../../../extensions/shared/worktree.ts";
import { persistWorkflowJson } from "../../../extensions/workflows/artifacts.ts";
import {
  MAX_SETTLED_RUNS,
  type WorkflowDetails,
} from "../../../extensions/workflows/model.ts";
import type { WorkflowAgentSessionFactory } from "../../../extensions/workflows/runner.ts";
import { toolExecutionContext } from "../../support/extension-tool-context.ts";

const agentDir = mkdtempSync(join(tmpdir(), "my-pi-setup-wf-e2e-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

// A clean committed git checkout: replay identity fingerprints the repository
// (HEAD, diff, untracked files), so resume tests need a real repo without
// untracked or ignored content.
const repoDir = mkdtempSync(join(tmpdir(), "my-pi-setup-wf-e2e-repo-"));
function git(args: readonly string[]) {
  execFileSync("git", args, {
    cwd: repoDir,
    stdio: ["ignore", "ignore", "ignore"],
  });
}
git(["init", "-q"]);
git(["config", "user.email", "workflow-e2e@example.com"]);
git(["config", "user.name", "Workflow E2E"]);
writeFileSync(join(repoDir, "fixture.txt"), "fixture\n");
git(["add", "."]);
git(["commit", "-q", "-m", "fixture"]);

// Replay tests deliberately opt into a bounded custom role. Built-in roles
// now inherit tools and cannot promise a repository-only replay identity.
mkdirSync(join(agentDir, "agents"), { recursive: true });
writeFileSync(
  join(agentDir, "agents", "bounded-reviewer.md"),
  "---\nname: bounded-reviewer\ndescription: Replay fixture\ntools: [read]\n---\nInspect the repository without modifications.\n",
);
writeFileSync(
  join(agentDir, "agents", "explicit-parent-fixture.md"),
  "---\nname: explicit-parent-fixture\ndescription: Requires a parent fixture\ntools: [read, parent_fixture]\n---\nUse parent_fixture to verify the result.\n",
);
for (const tool of ["git_log", "git_diff"]) {
  const role = tool.replace("_", "-") + "-reviewer";
  writeFileSync(
    join(agentDir, "agents", `${role}.md`),
    `---\nname: ${role}\ndescription: Git inspection fixture\ntools: [${tool}]\n---\nInspect Git state.\n`,
  );
}

const {
  default: workflows,
  __setWorkflowTestAgentSessionFactory,
  __setWorkflowTestLifecycleHooks,
  shutdownActiveWorkflowRuns,
} = await import("../../../extensions/workflows/index.ts");

type CapturedTool = {
  name: string;
  renderResult?: ToolDefinition["renderResult"];
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: ExtensionContext,
  ) => unknown;
};

type SentMessage = {
  message: Record<string, unknown> & {
    customType?: string;
    details?: { runId?: unknown };
  };
  options: unknown;
};

const tools = new Map<string, CapturedTool>();
let activeTools: string[] = ["read"];
const handlers = new Map<
  string,
  Array<(event: unknown, ctx: ExtensionContext) => unknown>
>();
const sentMessages: SentMessage[] = [];
let modelIdle = true;
let sendFailures = 0;

function fixtureToolSource(name: string) {
  return ["read", "bash", "write"].includes(name)
    ? createSyntheticSourceInfo(`builtin:${name}`, { source: "builtin" })
    : createSyntheticSourceInfo(`<sdk:${name}>`, { source: "sdk" });
}

const pi = {
  registerTool(tool: CapturedTool) {
    tools.set(tool.name, tool);
    activeTools = [
      ...activeTools.filter((name) => name !== tool.name),
      tool.name,
    ];
  },
  registerCommand() {},
  registerMessageRenderer() {},
  on(event: string, handler: unknown) {
    handlers.set(event, [
      ...(handlers.get(event) ?? []),
      handler as (event: unknown, ctx: ExtensionContext) => unknown,
    ]);
  },
  getThinkingLevel: () => "off",
  getActiveTools: () => [...activeTools],
  getAllTools: () =>
    activeTools.map((name) => ({
      name,
      sourceInfo: fixtureToolSource(name),
    })),
  setActiveTools(names: string[]) {
    activeTools = [...names];
  },
  sendMessage(message: SentMessage["message"], options: unknown) {
    if (sendFailures > 0) {
      sendFailures--;
      throw new Error("injected completion transport failure");
    }
    sentMessages.push({ message, options });
  },
} as unknown as ExtensionAPI;

const ctx = {
  cwd: repoDir,
  mode: "tui",
  hasUI: true,
  isIdle: () => modelIdle,
  isProjectTrusted: () => false,
  sessionManager: {
    getSessionId: () => "wf-e2e-session",
    getEntries: () => [],
  },
  model: undefined,
  modelRegistry: { find: () => undefined },
  ui: {
    theme: {
      fg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    },
    setStatus() {},
    setWidget() {},
  },
} as unknown as ExtensionContext;

for (const [runId, status] of [
  ["wf_1e9acd0e", "completed"],
  ["wf_1e9acbad", "running"],
] as const) {
  const runDir = join(agentDir, "workflows", runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(runDir, "workflow.json"),
    JSON.stringify({
      runId,
      sessionId: "wf-e2e-session",
      status,
      background: true,
      startedAt: 1,
      ...(status === "completed" ? { finishedAt: 2, result: "old" } : {}),
      phases: [],
      agents: [],
    }),
  );
}

workflows(pi, {
  settledRetention: { maxRuns: 8, maxBytes: 64 * 1024 },
});
for (const handler of handlers.get("session_start") ?? []) {
  await handler({}, {
    ...ctx,
    mode: "print",
    hasUI: true,
  } as unknown as ExtensionContext);
}

const restoredLegacyDone = JSON.parse(
  readFileSync(
    join(agentDir, "workflows", "wf_1e9acd0e", "workflow.json"),
    "utf8",
  ),
) as Record<string, unknown>;
const restoredLegacyStale = JSON.parse(
  readFileSync(
    join(agentDir, "workflows", "wf_1e9acbad", "workflow.json"),
    "utf8",
  ),
) as Record<string, unknown>;
assert.equal(restoredLegacyDone.delivery, undefined);
assert.equal(restoredLegacyStale.status, "uncertain");
assert.equal(
  (restoredLegacyStale.delivery as Record<string, unknown>).id,
  "workflow:wf_1e9acbad",
);
await waitFor(
  () => sentMessages.length === 1,
  "legacy stale recovery delivery",
);
assert.match(String(sentMessages[0]?.message.content), /wf_1e9acbad/);
sentMessages.length = 0;

const workflow = tools.get("workflow")!;
const workflowStop = tools.get("workflow_stop")!;
const status = tools.get("workflow_status")!;
assert.ok(workflow && workflowStop && status);

function runDirFor(runId: unknown) {
  assert.equal(typeof runId, "string");
  return join(agentDir, "workflows", runId as string);
}

function readWorkflowJson(runId: unknown) {
  return JSON.parse(
    readFileSync(join(runDirFor(runId), "workflow.json"), "utf8"),
  ) as Record<string, unknown>;
}

async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = 20_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(predicate(), `timed out waiting for ${label}`);
}

/** A minimal AgentSession stand-in for one successful child agent call. */
function fakeAgentSession(
  output: string,
  promptGate?: Promise<void>,
  onPrompt?: (prompt: string) => void,
) {
  const listeners = new Set<AgentSessionEventListener>();
  // The reviewer agent type requests the read-only tool surface; the child
  // preflight in bindChildSessionExtensions requires all of them active.
  const toolNames = [
    "read",
    "grep",
    "find",
    "ls",
    "fd",
    "rg",
    "git_show",
    "git_diff",
    "git_log",
  ];
  const messages = [
    { role: "user", content: "fixture prompt", timestamp: 1 },
    {
      role: "assistant",
      content: [{ type: "text", text: output }],
      api: "openai-responses",
      provider: "fixture",
      model: "fixture",
      usage: {
        input: 3,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 8,
        cost: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0,
        },
      },
      stopReason: "stop",
      timestamp: 2,
    },
  ] satisfies AgentSession["messages"];
  return {
    messages,
    model: undefined,
    extensionRunner: { hasHandlers: () => false, emit: async () => {} },
    async bindExtensions() {},
    subscribe(listener: AgentSessionEventListener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async prompt(promptValue?: unknown) {
      onPrompt?.(typeof promptValue === "string" ? promptValue : "");
      await promptGate;
      const assistant = messages.find(
        (message) => message.role === "assistant",
      );
      assert.ok(assistant);
      for (const listener of listeners) {
        listener({ type: "message_end", message: assistant });
      }
    },
    async abort() {},
    dispose() {},
    getContextUsage: () => undefined,
    getAllTools: () =>
      toolNames.map((name) => ({ name, sourceInfo: fixtureToolSource(name) })),
    getToolDefinition: () => undefined,
    getActiveToolNames: () => [...toolNames],
    setActiveToolsByName() {},
  } as unknown as AgentSession;
}

test("foreground run without agents returns the result and persists artifacts", async () => {
  const result = (await workflow.execute(
    "e2e-foreground",
    {
      script:
        'export const meta = { name: "plain-run", description: "no agents" };\nlog("hi");\nreturn { x: 1 };',
      wait: true,
    },
    undefined,
    undefined,
    ctx,
  )) as {
    content: Array<{ type: string; text: string }>;
    details: { runId?: unknown; status?: unknown };
  };

  assert.equal(result.details.status, "completed");
  const text = result.content[0]!.text;
  assert.match(text, /"plain-run" completed/);
  assert.match(text, /"x":\s*1/);

  const runId = result.details.runId;
  const runDir = runDirFor(runId);
  assert.ok(existsSync(join(runDir, "script.js")));
  const persisted = readWorkflowJson(runId);
  assert.equal(persisted.status, "completed");
  assert.equal(persisted.resultArtifact, "result.json");
  assert.deepEqual(
    JSON.parse(readFileSync(join(runDir, "result.json"), "utf8")),
    { x: 1 },
  );

  // The run left activeRuns: the in-memory status listing holds it exactly
  // once (active and settled would both list it), settled and completed.
  const listing = (await status.execute("e2e-foreground-status", {})) as {
    details: { runs: Array<{ runId: unknown; status: unknown }> };
  };
  const mine = listing.details.runs.filter((run) => run.runId === runId);
  assert.equal(mine.length, 1);
  assert.equal(mine[0]!.status, "completed");
});

test("oversized workflow args fail before child sessions or journals are created", async () => {
  let sessionCreations = 0;
  __setWorkflowTestAgentSessionFactory(async () => {
    sessionCreations++;
    return { session: fakeAgentSession("unexpected child session") };
  });

  const script =
    'export const meta = { name: "oversized-workflow-args" };\nreturn 1;';
  const args = [JSON.stringify("x".repeat(300_000)), "x".repeat(300_000)];

  try {
    for (const rawArgs of args) {
      const launch = (await workflow.execute(
        "e2e-oversized-workflow-args",
        { script, args: rawArgs, wait: false },
        undefined,
        undefined,
        ctx,
      )) as { details: { runId?: unknown } };
      const runId = launch.details.runId;
      await waitFor(
        () => readWorkflowJson(runId).status === "failed",
        "oversized workflow args failure",
      );

      const runDir = runDirFor(runId);
      const persisted = readWorkflowJson(runId);
      assert.match(
        String(persisted.error),
        /Workflow args exceed the .* IPC limit/,
      );
      assert.deepEqual(persisted.agents, []);
      assert.equal(existsSync(join(runDir, "journal.json")), false);
      assert.equal(readFileSync(join(runDir, "args.json"), "utf8"), rawArgs);
    }
  } finally {
    __setWorkflowTestAgentSessionFactory(undefined);
  }

  assert.equal(sessionCreations, 0);
});

test("print hosts wait by default and reject detached delivery", async () => {
  const printCtx = {
    ...ctx,
    mode: "print",
    hasUI: false,
  } as unknown as ExtensionContext;
  const inline = (await workflow.execute(
    "e2e-print-default",
    {
      script:
        'export const meta = { name: "print-default" };\nreturn { inline: true };',
    },
    undefined,
    undefined,
    printCtx,
  )) as AgentToolResult<WorkflowDetails>;

  assert.equal(inline.details.status, "completed");
  assert.equal(inline.details.background, false);
  assert.equal(inline.details.delivery?.state, "consumed-inline");

  const legacyInline = (await workflow.execute(
    "e2e-print-legacy-inline",
    {
      script:
        'export const meta = { name: "print-legacy-inline" };\nreturn { inline: true };',
      background: false,
    },
    undefined,
    undefined,
    printCtx,
  )) as AgentToolResult<WorkflowDetails>;
  assert.equal(legacyInline.details.background, false);
  assert.equal(legacyInline.details.delivery?.state, "consumed-inline");
  assert.doesNotMatch(
    legacyInline.content
      .map((entry) => (entry.type === "text" ? entry.text : ""))
      .join("\n"),
    /deprecated|migration/i,
  );

  const workflowsDir = join(agentDir, "workflows");
  const runDirsBefore = readdirSync(workflowsDir).sort();
  const messagesBefore = sentMessages.length;
  for (const input of [{ wait: false }, { background: true }]) {
    await assert.rejects(
      Promise.resolve().then(() =>
        workflow.execute(
          "e2e-print-detached",
          { script: "return { detached: true };", ...input },
          undefined,
          undefined,
          printCtx,
        ),
      ),
      /cannot deliver.*wait: true/i,
    );
  }
  assert.deepEqual(readdirSync(workflowsDir).sort(), runDirsBefore);
  assert.equal(sentMessages.length, messagesBefore);
});

test("interrupting an inline wait leaves the run stoppable and delivers one terminal result", async () => {
  sentMessages.length = 0;
  modelIdle = true;
  let sessionCreated = false;
  let releasePrompt = () => {};
  const promptGate = new Promise<void>((resolve) => {
    releasePrompt = resolve;
  });
  __setWorkflowTestAgentSessionFactory(async () => {
    sessionCreated = true;
    return { session: fakeAgentSession("interrupted output", promptGate) };
  });

  try {
    const controller = new AbortController();
    let interruptedMessage = "";
    const execution = Promise.resolve(
      workflow.execute(
        "e2e-interrupted-inline-wait",
        {
          script:
            'export const meta = { name: "interrupted-inline-wait" };\n' +
            'return await agent("wait for interruption", { agent_type: "bounded-reviewer" });',
          wait: true,
        },
        controller.signal,
        undefined,
        ctx,
      ),
    ).then(
      () => assert.fail("interrupted inline wait unexpectedly resolved"),
      (error: unknown) => {
        interruptedMessage = String(
          error instanceof Error ? error.message : error,
        );
      },
    );

    await waitFor(() => sessionCreated, "inline workflow before interruption");
    controller.abort();
    await execution;
    const runId = interruptedMessage.match(/run (wf_[0-9a-f]+)/)?.[1];
    assert.ok(runId);
    assert.match(interruptedMessage, /continues in the background/);
    assert.equal(readWorkflowJson(runId).status, "running");

    await workflowStop.execute("e2e-interrupted-inline-stop", { runId });
    releasePrompt();
    await waitFor(
      () => readWorkflowJson(runId).status === "aborted",
      "interrupted inline workflow cancellation",
    );
    await waitFor(
      () =>
        sentMessages.filter((sent) => sent.message.details?.runId === runId)
          .length === 1,
      "interrupted inline terminal delivery",
    );
  } finally {
    releasePrompt();
    __setWorkflowTestAgentSessionFactory(undefined);
  }
});

test("background runs deliver a follow-up that triggers a turn only when idle", async () => {
  sentMessages.length = 0;

  modelIdle = true;
  const idleRun = (await workflow.execute(
    "e2e-bg-idle",
    {
      script: 'export const meta = { name: "bg-idle" };\nlog("bg");\nreturn 7;',
    },
    undefined,
    undefined,
    ctx,
  )) as { details: { runId?: unknown } };
  assert.equal(typeof idleRun.details.runId, "string");

  await waitFor(
    () =>
      sentMessages.some(
        (sent) => sent.message.details?.runId === idleRun.details.runId,
      ),
    "idle background follow-up",
  );
  const idleFollowUp = sentMessages.find(
    (sent) => sent.message.details?.runId === idleRun.details.runId,
  )!;
  assert.equal(idleFollowUp.message.customType, "workflow-result");
  assert.equal(idleFollowUp.message.display, true);
  assert.match(String(idleFollowUp.message.content), /bg-idle/);
  assert.deepEqual(idleFollowUp.options, {
    deliverAs: "followUp",
    triggerTurn: true,
  });

  modelIdle = false;
  const busyRun = (await workflow.execute(
    "e2e-bg-busy",
    {
      script: 'export const meta = { name: "bg-busy" };\nreturn 8;',
      wait: false,
    },
    undefined,
    undefined,
    ctx,
  )) as { details: { runId?: unknown } };
  assert.equal(typeof busyRun.details.runId, "string");

  await waitFor(
    () => readWorkflowJson(busyRun.details.runId).status === "completed",
    "busy workflow settlement",
  );
  assert.equal(
    sentMessages.some(
      (sent) => sent.message.details?.runId === busyRun.details.runId,
    ),
    false,
  );
  for (const handler of handlers.get("agent_settled") ?? []) {
    await handler({}, ctx);
  }
  await waitFor(
    () =>
      sentMessages.some(
        (sent) => sent.message.details?.runId === busyRun.details.runId,
      ),
    "busy background follow-up after parent settled",
  );
  const busyFollowUp = sentMessages.find(
    (sent) => sent.message.details?.runId === busyRun.details.runId,
  )!;
  assert.deepEqual(busyFollowUp.options, {
    deliverAs: "followUp",
    triggerTurn: true,
  });
});

test("a settled launch card does not repaint while its detached run stays active", async () => {
  modelIdle = true;
  sentMessages.length = 0;
  let releasePrompt = () => {};
  const promptGate = new Promise<void>((resolve) => {
    releasePrompt = resolve;
  });
  __setWorkflowTestAgentSessionFactory(async () => ({
    session: fakeAgentSession("detached output", promptGate),
  }));

  let runId: unknown;
  try {
    const launch = (await workflow.execute(
      "e2e-detached-render",
      {
        script:
          'export const meta = { name: "detached-render" };\n' +
          'return await agent("wait for release", { agent_type: "bounded-reviewer" });',
      },
      undefined,
      undefined,
      ctx,
    )) as AgentToolResult<WorkflowDetails>;
    runId = launch.details.runId;
    assert.equal(launch.details.status, "running");

    const renderResult = workflow.renderResult;
    assert.ok(renderResult);
    let invalidations = 0;
    const component = renderResult(
      launch,
      { expanded: false, isPartial: false },
      ctx.ui.theme,
      {
        args: {},
        toolCallId: "call-detached-render",
        invalidate: () => {
          invalidations += 1;
        },
        lastComponent: undefined,
        ...{ durationMs: undefined },
        ...{ outputPad: 0 },
        ...{ keyText, keyHint },
        state: {},
        cwd: repoDir,
        executionStarted: true,
        argsComplete: true,
        isPartial: false,
        expanded: false,
        showImages: false,
        isError: false,
      },
    );
    const first = component.render(100);

    await new Promise((resolve) =>
      setTimeout(resolve, SPINNER_INTERVAL_MS * 3),
    );
    assert.equal(invalidations, 0);
    assert.deepEqual(component.render(100), first);
  } finally {
    releasePrompt();
    if (runId !== undefined) {
      await waitFor(
        () => readWorkflowJson(runId).status === "completed",
        "detached render workflow settlement",
      );
      await waitFor(
        () =>
          sentMessages.some((sent) => sent.message.details?.runId === runId),
        "detached render workflow delivery",
      );
    }
    __setWorkflowTestAgentSessionFactory(undefined);
  }
});

test("failed completion delivery remains durable and retries once with the same id", async () => {
  sentMessages.length = 0;
  modelIdle = true;
  sendFailures = 1;
  const run = (await workflow.execute(
    "e2e-delivery-retry",
    {
      script:
        'export const meta = { name: "delivery-retry" };\nreturn { durable: true };',
    },
    undefined,
    undefined,
    ctx,
  )) as { details: { runId?: unknown } };

  await waitFor(() => {
    const persisted = readWorkflowJson(run.details.runId);
    const delivery = persisted.delivery as
      | { state?: unknown; attempts?: unknown; id?: unknown }
      | undefined;
    return delivery?.state === "pending" && delivery.attempts === 1;
  }, "pending durable delivery after transport failure");
  const before = readWorkflowJson(run.details.runId).delivery as {
    id: string;
  };

  for (const handler of handlers.get("agent_settled") ?? []) {
    await handler({}, ctx);
  }
  await waitFor(
    () =>
      sentMessages.some(
        (sent) => sent.message.details?.runId === run.details.runId,
      ),
    "retried workflow completion",
  );
  const after = readWorkflowJson(run.details.runId).delivery as {
    id: string;
    state: string;
    attempts: number;
  };
  assert.equal(after.id, before.id);
  assert.equal(after.state, "delivered");
  assert.equal(after.attempts, 2);
  assert.equal(
    sentMessages.filter(
      (sent) => sent.message.details?.runId === run.details.runId,
    ).length,
    1,
  );
});

test("shutdown preserves a failed completion for reload recovery", async () => {
  sentMessages.length = 0;
  modelIdle = false;
  sendFailures = 1;
  const run = (await workflow.execute(
    "e2e-shutdown-reload-delivery",
    {
      script:
        'export const meta = { name: "shutdown-reload-delivery" };\nreturn { durable: true };',
      background: true,
    },
    undefined,
    undefined,
    ctx,
  )) as { details: { runId?: unknown } };

  await waitFor(
    () =>
      (readWorkflowJson(run.details.runId).delivery as { state?: string })
        ?.state === "pending",
    "pending completion before shutdown",
  );
  for (const handler of handlers.get("session_shutdown") ?? []) {
    await handler({}, ctx);
  }
  assert.equal(
    (readWorkflowJson(run.details.runId).delivery as { state?: string }).state,
    "pending",
  );

  // A native reload replaces the disposed SessionManager and its closed pool.
  Object.defineProperty(ctx, "sessionManager", {
    value: { ...ctx.sessionManager },
  });
  const reloadedHandlers = new Map<
    string,
    Array<(event: unknown, ctx: ExtensionContext) => unknown>
  >();
  const reloadedPi = {
    ...pi,
    registerTool() {},
    on(event: string, handler: unknown) {
      reloadedHandlers.set(event, [
        ...(reloadedHandlers.get(event) ?? []),
        handler as (event: unknown, ctx: ExtensionContext) => unknown,
      ]);
    },
  } as unknown as ExtensionAPI;
  workflows(reloadedPi);

  modelIdle = true;
  for (const handler of reloadedHandlers.get("session_start") ?? []) {
    await handler({}, { ...ctx, mode: "print" } as unknown as ExtensionContext);
  }
  await waitFor(
    () =>
      sentMessages.filter(
        (sent) => sent.message.details?.runId === run.details.runId,
      ).length === 1,
    "completion after reload recovery",
  );
  assert.equal(
    (readWorkflowJson(run.details.runId).delivery as { state?: string }).state,
    "delivered",
  );

  // The original instance represents the process that was replaced. Its
  // owner was disposed at shutdown, so the shared inbox must dead-letter the
  // stale in-memory retry rather than append a duplicate to the revived
  // Session. The fresh instance recovered solely from canonical durable state.
  for (const handler of handlers.get("agent_settled") ?? []) {
    await handler({}, ctx);
  }
  assert.equal(sentMessages.length, 1);
  sentMessages.length = 0;
  // Later cases use the original fixture instance again. Re-establish its
  // native Session lifecycle rather than reviving it from a tool callback.
  for (const handler of handlers.get("session_start") ?? []) {
    await handler({}, { ...ctx, mode: "print" } as ExtensionContext);
  }
});

test("cancelled detached delivery preserves aborted status after artifact persistence failure", async () => {
  sentMessages.length = 0;
  modelIdle = true;
  let sessionCreated = false;
  let releasePrompt = () => {};
  const promptGate = new Promise<void>((resolve) => {
    releasePrompt = resolve;
  });
  __setWorkflowTestAgentSessionFactory(async () => {
    sessionCreated = true;
    return { session: fakeAgentSession("cancelled output", promptGate) };
  });

  try {
    const launch = (await workflow.execute(
      "e2e-cancelled-persistence-failure",
      {
        script:
          'export const meta = { name: "cancelled-persistence-failure" };\n' +
          'return await agent("wait for cancellation", { agent_type: "bounded-reviewer" });',
        background: true,
      },
      undefined,
      undefined,
      ctx,
    )) as { details: { runId?: unknown } };
    const runId = launch.details.runId;
    const transcripts = join(runDirFor(runId), "transcripts.json");
    await waitFor(
      () => sessionCreated && existsSync(transcripts),
      "active detached workflow before cancellation",
    );

    // Make the final artifact write fail after the cancellation path has
    // selected `aborted`; terminal recovery can still rewrite workflow.json.
    rmSync(transcripts);
    mkdirSync(transcripts);
    writeFileSync(join(transcripts, "blocker"), "keep directory non-empty\n");

    await workflowStop.execute("e2e-cancel-stop", { runId });
    releasePrompt();

    await waitFor(
      () => sentMessages.some((sent) => sent.message.details?.runId === runId),
      "cancelled completion delivery",
    );

    const persisted = readWorkflowJson(runId);
    assert.equal(persisted.status, "aborted");
    assert.match(String(persisted.error), /Workflow was aborted/);
    assert.match(String(persisted.error), /Artifact persistence failed/);

    const delivered = sentMessages.find(
      (sent) => sent.message.details?.runId === runId,
    );
    assert.ok(delivered);
    const deliveredDetails = delivered.message.details as {
      entries?: Array<{ status?: unknown; alerts?: unknown[] }>;
    };
    const deliveredEntry = deliveredDetails.entries?.[0];
    assert.equal(deliveredEntry?.status, "aborted");
    assert.ok(
      deliveredEntry?.alerts?.some((alert) =>
        String(alert).includes("Workflow was aborted"),
      ),
    );
    assert.ok(
      deliveredEntry?.alerts?.some((alert) =>
        String(alert).includes("Artifact persistence failed"),
      ),
    );
  } finally {
    releasePrompt();
    __setWorkflowTestAgentSessionFactory(undefined);
  }
});

test("a failing script reports the error and records the run as failed", async () => {
  await assert.rejects(
    Promise.resolve(
      workflow.execute(
        "e2e-failing",
        {
          script:
            'export const meta = { name: "boom-run" };\nthrow new Error("kaboom");',
          wait: true,
        },
        undefined,
        undefined,
        ctx,
      ),
    ),
    /kaboom/,
  );

  const runs = (await status.execute("e2e-failing-status", {})) as {
    details: {
      runs: Array<{ runId: unknown; name: unknown; status: unknown }>;
    };
  };
  const failed = runs.details.runs.find((run) => run.name === "boom-run");
  assert.ok(failed);
  assert.equal(failed.status, "failed");
  const persisted = readWorkflowJson(failed.runId);
  assert.equal(persisted.status, "failed");
  assert.match(String(persisted.error), /kaboom/);
});

test("settled retention is bounded while status and artifacts remain observable", async () => {
  const before = (await status.execute("e2e-retention-before", {})) as {
    details: { settledRunsEvicted: number };
  };
  const runIds: string[] = [];

  for (let index = 0; index < MAX_SETTLED_RUNS + 1; index++) {
    const result = (await workflow.execute(
      `e2e-retention-${index}`,
      {
        script: `export const meta = { name: "retention-${index}" };\nreturn ${index};`,
        wait: true,
      },
      undefined,
      undefined,
      ctx,
    )) as { details: { runId?: unknown } };
    assert.equal(typeof result.details.runId, "string");
    runIds.push(result.details.runId as string);
  }

  const after = (await status.execute("e2e-retention-after", {})) as {
    content: Array<{ text?: string }>;
    details: {
      runs: Array<{ runId: unknown }>;
      settledRunsEvicted: number;
    };
  };
  assert.ok(after.details.runs.length <= MAX_SETTLED_RUNS);
  assert.ok(
    after.details.settledRunsEvicted >= before.details.settledRunsEvicted + 1,
  );
  assert.match(
    after.content[0]?.text ?? "",
    /Retention \(current session\): .* evicted\/omitted .*Canonical artifacts remain available on disk\./,
  );

  const oldestRunId = runIds[0]!;
  assert.equal(existsSync(join(runDirFor(oldestRunId), "workflow.json")), true);
  const lookup = (await status.execute("e2e-retention-lookup", {
    runId: oldestRunId,
  })) as {
    details: { runs: Array<{ runId: unknown; status: unknown }> };
  };
  assert.equal(lookup.details.runs[0]?.runId, oldestRunId);
  assert.equal(lookup.details.runs[0]?.status, "completed");
});

test("Web workflow children resolve only exact active or retained owner evidence", async () => {
  const ownerTools = new Map<string, CapturedTool>();
  const ownerHandlers = new Map<
    string,
    Array<(event: unknown, ctx: ExtensionContext) => unknown>
  >();
  const ownerCtx = {
    ...ctx,
    sessionManager: {
      getSessionId: () => "wf-web-owner-session",
      getEntries: () => [],
    },
  } as unknown as ExtensionContext;
  workflows(
    {
      ...pi,
      registerTool(tool: CapturedTool) {
        ownerTools.set(tool.name, tool);
      },
      on(event: string, handler: unknown) {
        ownerHandlers.set(event, [
          ...(ownerHandlers.get(event) ?? []),
          handler as (event: unknown, ctx: ExtensionContext) => unknown,
        ]);
      },
    } as unknown as ExtensionAPI,
    { settledRetention: { maxRuns: 8, maxBytes: 64 * 1024 } },
  );
  for (const handler of ownerHandlers.get("session_start") ?? []) {
    await handler({}, { ...ownerCtx, mode: "print" } as ExtensionContext);
  }
  const ownerWorkflow = ownerTools.get("workflow")!;
  const scope = ownerCtx.sessionManager;
  let releasePrompt = () => {};
  const promptGate = new Promise<void>((resolve) => {
    releasePrompt = resolve;
  });
  let prompted = false;
  __setWorkflowTestAgentSessionFactory(async () => ({
    session: fakeAgentSession("owned workflow answer", promptGate, () => {
      prompted = true;
    }),
  }));

  try {
    const script =
      'export const meta = { name: "web-owner" };\nreturn await agent("Inspect the fixture", { agent_type: "bounded-reviewer", label: "Inspector" });';
    const launch = (await ownerWorkflow.execute(
      "e2e-web-workflow-owner",
      { script, wait: false },
      undefined,
      undefined,
      ownerCtx,
    )) as { details: { runId: string } };
    const runId = launch.details.runId;
    const id = `${runId}:call:1`;
    await waitFor(() => prompted, "Web workflow active child");
    const active = webCapabilitySnapshot(scope)?.workflows?.items.find(
      (item) => item.runId === runId,
    );
    assert.equal(active?.children?.items[0]?.id, id);
    assert.equal(active?.children?.items[0]?.status, "running");
    const activeReceipt = webCapabilityDetail(scope, "workflows", id);
    assert.equal(activeReceipt.status, "found");
    assert.ok(
      activeReceipt.status === "found" &&
        activeReceipt.detail.kind === "workflows",
    );
    assert.equal(activeReceipt.detail.transcriptUnavailable, false);
    assert.equal(
      webCapabilityDetail({}, "workflows", id).status,
      "unavailable",
    );
    assert.equal(
      webCapabilityDetail(scope, "workflows", `${runId}:call:01`).status,
      "missing",
    );
    assert.equal(
      webCapabilityDetail(scope, "workflows", "Inspector").status,
      "missing",
    );

    releasePrompt();
    await waitFor(
      () =>
        webCapabilitySnapshot(scope)?.workflows?.items.find(
          (item) => item.runId === runId,
        )?.status === "completed",
      "Web workflow retained child",
    );
    const settled = webCapabilityDetail(scope, "workflows", id);
    assert.ok(
      settled.status === "found" && settled.detail.kind === "workflows",
    );
    assert.equal(settled.detail.status, "done");
    assert.equal(settled.detail.transcriptUnavailable, true);
    assert.deepEqual(settled.detail.transcript, []);
    assert.equal(settled.detail.finalText, "");
    assert.equal(
      JSON.stringify(settled).includes("owned workflow answer"),
      false,
    );
    assert.ok(
      readFileSync(join(runDirFor(runId), "transcripts.json"), "utf8").includes(
        "owned workflow answer",
      ),
    );

    const resumed = (await ownerWorkflow.execute(
      "e2e-web-workflow-replay",
      { script, resume_from_run_id: runId, wait: true },
      undefined,
      undefined,
      ownerCtx,
    )) as { details: WorkflowDetails };
    const replayDetail = webCapabilityDetail(
      scope,
      "workflows",
      `${resumed.details.runId}:call:1`,
    );
    assert.ok(
      replayDetail.status === "found" &&
        replayDetail.detail.kind === "workflows",
    );
    assert.notEqual(replayDetail.detail.id, id);
    assert.equal(replayDetail.detail.replayed, true);
    assert.equal(replayDetail.detail.transcriptUnavailable, true);
    assert.equal(replayDetail.detail.finalText, "");

    // Canonical disk evidence deliberately stays outside this in-memory Web seam.
    for (let index = 0; index < 8; index++) {
      await ownerWorkflow.execute(
        `e2e-web-owner-eviction-${index}`,
        { script: `return ${index};`, wait: true },
        undefined,
        undefined,
        ownerCtx,
      );
    }
    assert.equal(webCapabilityDetail(scope, "workflows", id).status, "missing");
    assert.equal(existsSync(join(runDirFor(runId), "transcripts.json")), true);
  } finally {
    releasePrompt();
    __setWorkflowTestAgentSessionFactory(undefined);
    for (const handler of ownerHandlers.get("session_shutdown") ?? []) {
      await handler({}, ownerCtx);
    }
  }
});

test("agent calls run through the injected session factory and resume replays the journal", async () => {
  let sessionCreations = 0;
  const factory: WorkflowAgentSessionFactory = async () => {
    sessionCreations += 1;
    return { session: fakeAgentSession("injected agent output") };
  };
  __setWorkflowTestAgentSessionFactory(factory);

  const agentScript =
    'export const meta = { name: "agent-run" };\n' +
    'const r = await agent("say something", { agent_type: "bounded-reviewer", label: "speaker" });\n' +
    'log("agent said: " + r.output);\n' +
    "return { ok: r.ok, output: r.output };";

  try {
    const first = (await workflow.execute(
      "e2e-agent-first",
      { script: agentScript, wait: true },
      undefined,
      undefined,
      ctx,
    )) as {
      content: Array<{ type: string; text: string }>;
      details: WorkflowDetails;
    };
    const firstText = first.content[0]!.text;
    assert.match(firstText, /"agent-run" completed/);
    assert.match(firstText, /injected agent output/);
    assert.equal(sessionCreations, 1);
    assert.equal(
      first.details.agents[0]?.completion?.observed.outcome,
      "success",
    );
    assert.equal(
      first.details.agents[0]?.completion?.verification.status,
      "unknown",
    );

    const firstRunId = first.details.runId;
    const queried = (await status.execute("e2e-completion-query", {
      runId: firstRunId,
    })) as { details: { completions: unknown[] } };
    assert.deepEqual(
      queried.details.completions[0],
      first.details.agents[0]?.completion,
    );
    const firstDir = runDirFor(firstRunId);
    const textRef = first.details.agents[0]?.completion?.modelClaimed.textRef;
    assert.equal(textRef, `${firstRunId}/agent-results/agent-0001.json`);
    // Resolve through the existing workflow run owner, not a new registry.
    const savedResult = JSON.parse(
      readFileSync(
        join(firstDir, textRef.slice(firstRunId.length + 1)),
        "utf8",
      ),
    );
    assert.equal(savedResult.output, "injected agent output");
    assert.equal(
      JSON.stringify(first.details.agents[0]?.completion).includes(firstDir),
      false,
    );
    // A replay-safe read-only agent call is journaled on success.
    const journal = JSON.parse(
      readFileSync(join(firstDir, "journal.json"), "utf8"),
    ) as {
      entries: Array<{ origin?: { executionId: string; evidenceRef: string } }>;
    };
    assert.equal(journal.entries.length, 1);
    assert.equal(
      journal.entries[0]?.origin?.executionId,
      `${firstRunId}:call:1`,
    );
    assert.equal(
      journal.entries[0]?.origin?.evidenceRef,
      `${firstRunId}/agent-results/agent-0001.json`,
    );

    // Resume with identical script and call content: the journal hit means no
    // new child session is created.
    const resumed = (await workflow.execute(
      "e2e-agent-resume",
      {
        script: agentScript,
        resume_from_run_id: String(firstRunId),
        wait: true,
      },
      undefined,
      undefined,
      ctx,
    )) as {
      content: Array<{ type: string; text: string }>;
      details: WorkflowDetails;
    };
    const resumedText = resumed.content[0]!.text;
    assert.match(resumedText, /injected agent output/);
    assert.match(resumedText, /Resumed from .*replayed 1\/1 agent call/);
    assert.match(resumedText, /replay=no-new-execution/);
    assert.deepEqual(resumed.details.agents[0]?.completion?.replay, {
      newExecution: false,
      origin: journal.entries[0]?.origin,
    });
    assert.equal(sessionCreations, 1);
    const replayQuery = (await status.execute("e2e-replay-query", {
      runId: resumed.details.runId,
    })) as { details: { completions: unknown[] } };
    assert.deepEqual(
      replayQuery.details.completions[0],
      resumed.details.agents[0]?.completion,
    );

    const persisted = readWorkflowJson(resumed.details.runId);
    const agents = persisted.agents as Array<{
      state: unknown;
      replayed?: unknown;
      resultArtifact?: unknown;
    }>;
    assert.equal(agents.length, 1);
    assert.equal(agents[0]!.state, "done");
    assert.equal(agents[0]!.replayed, true);
    assert.equal(agents[0]!.resultArtifact, "agent-results/agent-0001.json");
    assert.deepEqual(
      JSON.parse(
        readFileSync(
          join(
            runDirFor(resumed.details.runId),
            String(agents[0]!.resultArtifact),
          ),
          "utf8",
        ),
      ),
      { output: "injected agent output" },
    );
  } finally {
    __setWorkflowTestAgentSessionFactory(undefined);
  }
});

type ReplayAcceptanceVerdict = "rejected" | "missing" | "malformed";

type ReplayAcceptanceAgent = {
  state: unknown;
  replayed?: unknown;
  invocation?: {
    admissionState?: unknown;
    executionState?: unknown;
    outcome?: unknown;
  };
  acceptance?: { status?: unknown };
  error?: unknown;
  resultArtifact?: unknown;
  resultRef?: unknown;
};

type ReplayAcceptanceFixture = {
  resumed: {
    content: Array<{ type: string; text: string }>;
    details: { runId?: unknown };
  };
  agents: ReplayAcceptanceAgent[];
  runDir: string;
  sessionCreations: number;
};

let replayAcceptanceFixtureId = 0;

function tamperedAcceptance(verdict: ReplayAcceptanceVerdict) {
  if (verdict === "rejected") {
    return {
      acceptance: {
        criteria: [{ id: "tests", status: "rejected", evidence: ["command"] }],
      },
    };
  }
  if (verdict === "missing") return {};
  return {
    acceptance: {
      criteria: [
        {
          id: `\u001b[31m${"x".repeat(3_000)}\u001b[0m`,
          status: "rejected",
          evidence: ["command"],
        },
      ],
    },
  };
}

async function runTamperedAcceptanceReplay(
  verdict: ReplayAcceptanceVerdict,
): Promise<ReplayAcceptanceFixture> {
  let sessionCreations = 0;
  const factory: WorkflowAgentSessionFactory = async (options) => {
    sessionCreations++;
    const structuredTool = options?.customTools?.find(
      (tool) => tool.name === "structured_output",
    );
    assert.ok(structuredTool);
    const session = fakeAgentSession("acceptance replay output");
    const existingTools = session.getAllTools();
    session.getAllTools = () => [
      ...existingTools,
      {
        name: structuredTool.name,
        exposure: "direct",
        description: structuredTool.description,
        parameters: structuredTool.parameters,
        promptGuidelines: structuredTool.promptGuidelines,
        sourceInfo: {
          path: "<custom:structured_output>",
          source: "custom",
          scope: "temporary",
          origin: "top-level",
        },
      },
    ];
    session.getActiveToolNames = () => [
      ...existingTools.map((tool) => tool.name),
      structuredTool.name,
    ];
    session.getToolDefinition = (name) =>
      name === structuredTool.name ? structuredTool : undefined;
    const prompt = session.prompt.bind(session);
    session.prompt = async () => {
      await structuredTool.execute(
        "acceptance-replay",
        {
          acceptance: {
            criteria: [
              { id: "tests", status: "accepted", evidence: ["command"] },
            ],
          },
        },
        new AbortController().signal,
        () => {},
        toolExecutionContext(ctx),
      );
      await prompt("fixture prompt");
    };
    return { session };
  };
  __setWorkflowTestAgentSessionFactory(factory);

  const fixtureId = ++replayAcceptanceFixtureId;
  const script =
    `export const meta = { name: "acceptance-replay-${fixtureId}" };\n` +
    'const r = await agent("verify the fixture", { agent_type: "bounded-reviewer", acceptance: { criteria: [{ id: "tests", description: "Focused tests pass", requiredEvidence: ["command"] }] } });\n' +
    "return { ok: r.ok, error: r.error, acceptanceWarning: r.acceptanceWarning };";

  try {
    const first = (await workflow.execute(
      `e2e-acceptance-replay-source-${fixtureId}`,
      { script, wait: true },
      undefined,
      undefined,
      ctx,
    )) as { details: { runId?: unknown } };
    const sourceDir = runDirFor(first.details.runId);
    const journalPath = join(sourceDir, "journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      entries: Array<Record<string, unknown>>;
    };
    assert.equal(journal.entries.length, 1);
    if (verdict === "missing") delete journal.entries[0]!.structured;
    else journal.entries[0]!.structured = tamperedAcceptance(verdict);
    writeFileSync(journalPath, JSON.stringify(journal));

    const resumed = (await workflow.execute(
      `e2e-acceptance-replay-resume-${fixtureId}`,
      {
        script,
        resume_from_run_id: String(first.details.runId),
        wait: true,
      },
      undefined,
      undefined,
      ctx,
    )) as ReplayAcceptanceFixture["resumed"];
    const persisted = readWorkflowJson(resumed.details.runId);
    return {
      resumed,
      agents: persisted.agents as ReplayAcceptanceAgent[],
      runDir: runDirFor(resumed.details.runId),
      sessionCreations,
    };
  } finally {
    __setWorkflowTestAgentSessionFactory(undefined);
  }
}

const replayAcceptanceVerdicts = [
  "rejected",
  "missing",
  "malformed",
] as const satisfies readonly ReplayAcceptanceVerdict[];

// Keep the three projections independent: the deprecated model judgment, the
// runtime execution record, and success-only filesystem side effects.
test("replay self-attestation verdicts do not override runtime success", async () => {
  for (const verdict of replayAcceptanceVerdicts) {
    const fixture = await runTamperedAcceptanceReplay(verdict);
    const projected = fixture.resumed.content
      .map((entry) => entry.text)
      .join("\n");
    assert.match(projected, /"ok"\s*:\s*true/);
    assert.doesNotMatch(projected, /"error"/);
    assert.match(projected, /model self-attestation/);
  }
});

test("replay self-attestation remains distinct from runtime records", async () => {
  for (const verdict of replayAcceptanceVerdicts) {
    const { agents, sessionCreations } =
      await runTamperedAcceptanceReplay(verdict);
    assert.equal(sessionCreations, 1);
    assert.equal(agents.length, 1);
    assert.equal(agents[0]?.state, "done");
    assert.equal(agents[0]?.replayed, true);
    assert.equal(agents[0]?.invocation?.admissionState, "replayed");
    assert.equal(agents[0]?.invocation?.executionState, "settled");
    assert.equal(agents[0]?.invocation?.outcome, "success");
    assert.equal(agents[0]?.acceptance?.status, verdict);
    assert.equal(agents[0]?.error, undefined);
    assert.equal(typeof agents[0]?.resultArtifact, "string");
    assert.equal(typeof agents[0]?.resultRef, "string");
  }
});

test("replayed runtime successes retain artifacts despite self-attestation", async () => {
  for (const verdict of replayAcceptanceVerdicts) {
    const { runDir } = await runTamperedAcceptanceReplay(verdict);
    assert.equal(
      existsSync(join(runDir, "agent-results/agent-0001.json")),
      true,
    );
    assert.equal(existsSync(join(runDir, "journal.json")), true);
  }
});

test("structured agent results survive handoff refs and downstream inputs", async () => {
  let sessionCreations = 0;
  let downstreamPrompt = "";
  const factory: WorkflowAgentSessionFactory = async (options) => {
    sessionCreations++;
    if (sessionCreations > 1) {
      return {
        session: fakeAgentSession("downstream output", undefined, (prompt) => {
          downstreamPrompt = prompt;
        }),
      };
    }

    const structuredTool = options?.customTools?.find(
      (tool) => tool.name === "structured_output",
    );
    assert.ok(structuredTool);
    const session = fakeAgentSession("");
    const existingTools = session.getAllTools();
    session.getAllTools = () => [
      ...existingTools,
      {
        name: structuredTool.name,
        exposure: "direct",
        description: structuredTool.description,
        parameters: structuredTool.parameters,
        promptGuidelines: structuredTool.promptGuidelines,
        sourceInfo: {
          path: "<custom:structured_output>",
          source: "custom",
          scope: "temporary",
          origin: "top-level",
        },
      },
    ];
    session.getActiveToolNames = () => [
      ...existingTools.map((tool) => tool.name),
      structuredTool.name,
    ];
    session.getToolDefinition = (name) =>
      name === structuredTool.name ? structuredTool : undefined;
    session.prompt = async () => {
      await structuredTool.execute(
        "structured-handoff",
        { verdict: "accepted", score: 7 },
        new AbortController().signal,
        () => {},
        toolExecutionContext(ctx),
      );
    };
    return { session };
  };
  __setWorkflowTestAgentSessionFactory(factory);

  try {
    const result = (await workflow.execute(
      "e2e-structured-handoff",
      {
        script:
          'export const meta = { name: "structured-handoff" };\n' +
          'const first = await agent("produce a verdict", { agent_type: "bounded-reviewer", schema: { type: "object", properties: { verdict: { type: "string" }, score: { type: "number" } }, required: ["verdict", "score"] } });\n' +
          'const second = await agent("consume the upstream verdict", { agent_type: "bounded-reviewer", inputs: [first.ref] });\n' +
          "return { firstOk: first.ok, firstRef: first.ref ?? null, secondOk: second.ok, secondOutput: second.output };",
        wait: true,
      },
      undefined,
      undefined,
      ctx,
    )) as { details: { runId?: unknown } };

    const runId = result.details.runId;
    const runDir = runDirFor(runId);
    const returned = JSON.parse(
      readFileSync(join(runDir, "result.json"), "utf8"),
    ) as {
      firstOk: unknown;
      firstRef: unknown;
      secondOk: unknown;
      secondOutput: unknown;
    };
    assert.equal(returned.firstOk, true);
    assert.equal(typeof returned.firstRef, "string");
    assert.equal(returned.secondOk, true);
    assert.equal(returned.secondOutput, "downstream output");
    assert.match(downstreamPrompt, /accepted/);

    const persisted = readWorkflowJson(runId);
    const agents = persisted.agents as Array<{
      callId?: unknown;
      state: unknown;
      resultArtifact?: unknown;
      resultRef?: unknown;
      inputCallIds?: unknown;
    }>;
    assert.equal(agents.length, 2);
    assert.equal(agents[0]?.state, "done");
    assert.equal(agents[0]?.resultArtifact, "agent-results/agent-0001.json");
    assert.equal(typeof agents[0]?.resultRef, "string");
    assert.equal(agents[1]?.state, "done");
    assert.equal(agents[1]?.resultArtifact, "agent-results/agent-0002.json");
    assert.deepEqual(agents[1]?.inputCallIds, [agents[0]?.callId]);
    assert.equal(sessionCreations, 2);
  } finally {
    __setWorkflowTestAgentSessionFactory(undefined);
  }
});

test("oversized authoritative agent results fail without a success record", async () => {
  const factory: WorkflowAgentSessionFactory = async (options) => {
    const structuredTool = options?.customTools?.find(
      (tool) => tool.name === "structured_output",
    );
    assert.ok(structuredTool);
    const session = fakeAgentSession("");
    const existingTools = session.getAllTools();
    session.getAllTools = () => [
      ...existingTools,
      {
        name: structuredTool.name,
        exposure: "direct",
        description: structuredTool.description,
        parameters: structuredTool.parameters,
        promptGuidelines: structuredTool.promptGuidelines,
        sourceInfo: {
          path: "<custom:structured_output>",
          source: "custom",
          scope: "temporary",
          origin: "top-level",
        },
      },
    ];
    session.getActiveToolNames = () => [
      ...existingTools.map((tool) => tool.name),
      structuredTool.name,
    ];
    session.getToolDefinition = (name) =>
      name === structuredTool.name ? structuredTool : undefined;
    session.prompt = async () => {
      await structuredTool.execute(
        "oversized-structured-output",
        { blob: "x".repeat(3 * 1024 * 1024) },
        new AbortController().signal,
        () => {},
        toolExecutionContext(ctx),
      );
    };
    return { session };
  };
  __setWorkflowTestAgentSessionFactory(factory);

  try {
    const result = (await workflow.execute(
      "e2e-agent-result-budget",
      {
        script:
          'export const meta = { name: "oversized-agent-result" };\n' +
          'const r = await agent("return a large fixture", { agent_type: "bounded-reviewer", schema: { type: "object", properties: { blob: { type: "string" } }, required: ["blob"] } });\n' +
          "return { ok: r.ok, error: r.error };",
        wait: true,
      },
      undefined,
      undefined,
      ctx,
    )) as { details: { runId?: unknown } };

    const persisted = readWorkflowJson(result.details.runId);
    const agents = persisted.agents as Array<{
      state: unknown;
      error?: unknown;
      resultArtifact?: unknown;
      resultRef?: unknown;
    }>;
    assert.equal(agents.length, 1);
    assert.equal(agents[0]?.state, "error");
    assert.match(String(agents[0]?.error), /agent result artifact exceeded/i);
    assert.equal(agents[0]?.resultArtifact, undefined);
    assert.equal(agents[0]?.resultRef, undefined);
    assert.equal(
      existsSync(
        join(runDirFor(result.details.runId), "agent-results/agent-0001.json"),
      ),
      false,
    );
    assert.equal(
      existsSync(join(runDirFor(result.details.runId), "journal.json")),
      false,
    );
  } finally {
    __setWorkflowTestAgentSessionFactory(undefined);
  }
});

test("an oversized legacy replay is rejected without a success record", async () => {
  let sessionCreations = 0;
  const factory: WorkflowAgentSessionFactory = async () => {
    sessionCreations++;
    return { session: fakeAgentSession("legacy replay source") };
  };
  __setWorkflowTestAgentSessionFactory(factory);
  const script =
    'export const meta = { name: "oversized-replay" };\n' +
    'const r = await agent("replay fixture", { agent_type: "bounded-reviewer" });\n' +
    "return { ok: r.ok, error: r.error };";

  try {
    const first = (await workflow.execute(
      "e2e-oversized-replay-source",
      { script, wait: true },
      undefined,
      undefined,
      ctx,
    )) as { details: { runId?: unknown } };
    const sourceDir = runDirFor(first.details.runId);
    const journalPath = join(sourceDir, "journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      entries: Array<Record<string, unknown>>;
    };
    let tooDeep: Record<string, unknown> = { leaf: true };
    for (let depth = 0; depth < 40; depth++) tooDeep = { next: tooDeep };
    journal.entries[0]!.structured = tooDeep;
    writeFileSync(journalPath, JSON.stringify(journal));

    const resumed = (await workflow.execute(
      "e2e-oversized-replay-resume",
      {
        script,
        resume_from_run_id: String(first.details.runId),
        wait: true,
      },
      undefined,
      undefined,
      ctx,
    )) as { details: { runId?: unknown } };

    assert.equal(sessionCreations, 1);
    const resumedDir = runDirFor(resumed.details.runId);
    const persisted = readWorkflowJson(resumed.details.runId);
    const agents = persisted.agents as Array<{
      state: unknown;
      replayed?: unknown;
      error?: unknown;
      resultArtifact?: unknown;
      resultRef?: unknown;
    }>;
    assert.equal(agents[0]?.state, "error");
    assert.equal(agents[0]?.replayed, undefined);
    assert.match(String(agents[0]?.error), /agent result artifact exceeded/i);
    assert.equal(agents[0]?.resultArtifact, undefined);
    assert.equal(agents[0]?.resultRef, undefined);
    assert.equal(
      existsSync(join(resumedDir, "agent-results/agent-0001.json")),
      false,
    );
    assert.equal(existsSync(join(resumedDir, "journal.json")), false);
  } finally {
    __setWorkflowTestAgentSessionFactory(undefined);
  }
});

test("extension retention stays bounded and reports evictions under settled-run pressure", async () => {
  const before = (await status.execute("e2e-retention-before", {})) as {
    details: {
      retention: {
        retainedRuns: number;
        retainedBytes: number;
        evictedRuns: number;
      };
    };
  };
  const beforeEvictions = before.details.retention.evictedRuns;
  let sessionCreations = 0;
  __setWorkflowTestAgentSessionFactory(async () => {
    sessionCreations++;
    return { session: fakeAgentSession(`pressure output ${sessionCreations}`) };
  });
  const script =
    'export const meta = { name: "retention-pressure" };\n' +
    'const r = await agent("pressure fixture", { agent_type: "bounded-reviewer", label: "pressure-agent" });\n' +
    'log("pressure log: " + r.output);\n' +
    "return { ok: r.ok, output: r.output };";

  const runIds: string[] = [];
  try {
    for (let index = 0; index < 16; index++) {
      const result = (await workflow.execute(
        `e2e-retention-pressure-${index}`,
        { script, wait: true },
        undefined,
        undefined,
        ctx,
      )) as { details: { runId?: unknown; status?: unknown } };
      assert.equal(result.details.status, "completed");
      assert.equal(typeof result.details.runId, "string");
      runIds.push(result.details.runId as string);
    }
  } finally {
    __setWorkflowTestAgentSessionFactory(undefined);
  }

  for (const runId of runIds) {
    const persisted = readWorkflowJson(runId);
    assert.equal((persisted.agents as unknown[]).length, 1);
    assert.equal((persisted.logs as unknown[]).length, 1);
  }

  const after = (await status.execute("e2e-retention-after", {})) as {
    content: Array<{ text: string }>;
    details: {
      runs: Array<{ name?: unknown; total: number }>;
      retention: {
        retainedRuns: number;
        retainedBytes: number;
        evictedRuns: number;
        settledRunsEvicted: number;
      };
      settledRunsEvicted: number;
    };
  };
  assert.equal(sessionCreations, 16);
  assert.equal(after.details.retention.retainedRuns, 8);
  assert.ok(after.details.retention.retainedBytes <= 64 * 1024);
  assert.ok(after.details.retention.evictedRuns - beforeEvictions >= 8);
  assert.equal(
    after.details.retention.settledRunsEvicted,
    after.details.retention.evictedRuns,
  );
  assert.equal(
    after.details.settledRunsEvicted,
    after.details.retention.evictedRuns,
  );
  const retainedPressureRuns = after.details.runs.filter(
    (run) => run.name === "retention-pressure",
  );
  assert.equal(retainedPressureRuns.length, 8);
  assert.ok(retainedPressureRuns.every((run) => run.total === 1));
  assert.match(after.content[0]!.text, /evicted\/omitted/);
});

test("forced settlement persists worktree cleanup that finishes later", async () => {
  const selectedRepo = join(agentDir, "worktree-source");
  execFileSync("git", ["clone", "--quiet", repoDir, selectedRepo]);
  modelIdle = true;
  for (const handler of handlers.get("agent_settled") ?? []) {
    await handler({}, ctx);
  }
  sentMessages.length = 0;
  let activeRun:
    | Parameters<typeof shutdownActiveWorkflowRuns>[0][number]
    | undefined;
  let markCleanupStarted = () => {};
  let releaseCleanup = () => {};
  const cleanupStarted = new Promise<void>((resolve) => {
    markCleanupStarted = resolve;
  });
  const cleanupGate = new Promise<void>((resolve) => {
    releaseCleanup = resolve;
  });
  let actualCleanup: Awaited<ReturnType<typeof reclaimWorktree>> | undefined;
  let latePersistenceFailures = 0;

  __setWorkflowTestAgentSessionFactory(async () => ({
    session: fakeAgentSession("isolated agent output"),
  }));
  __setWorkflowTestLifecycleHooks({
    persistWorkflow(runDir, details, journal) {
      if (
        latePersistenceFailures === 0 &&
        details.status === "failed" &&
        details.agents.some((agent) => agent.worktreeCleanup !== undefined)
      ) {
        latePersistenceFailures++;
        throw new Error("injected late cleanup persistence failure");
      }
      persistWorkflowJson(runDir, details, journal);
    },
    onRunStarted(run) {
      activeRun = run;
    },
    async reclaimWorktree(repoCwd, worktree) {
      assert.equal(repoCwd, selectedRepo);
      markCleanupStarted();
      await cleanupGate;
      actualCleanup = await reclaimWorktree(repoCwd, worktree);
      return actualCleanup;
    },
  });

  try {
    const launch = (await workflow.execute(
      "e2e-forced-worktree-cleanup",
      {
        script:
          'export const meta = { name: "forced-worktree-cleanup" };\n' +
          'await agent("finish in isolation", { agent_type: "bounded-reviewer", isolation: "worktree", working_dir: ' +
          JSON.stringify(selectedRepo) +
          " });\n" +
          "return true;",
        background: true,
      },
      undefined,
      undefined,
      ctx,
    )) as { details: { runId?: unknown } };

    await cleanupStarted;
    assert.ok(activeRun);
    assert.equal(await shutdownActiveWorkflowRuns([activeRun], 10), false);

    const forced = readWorkflowJson(launch.details.runId);
    assert.equal(forced.status, "failed");
    const forcedAgent = (forced.agents as Array<Record<string, unknown>>)[0];
    assert.equal(forcedAgent?.worktreeCleanup, undefined);

    releaseCleanup();
    await activeRun.completion;
    assert.ok(actualCleanup);
    assert.equal(latePersistenceFailures, 1);

    const deliveriesForRun = () =>
      sentMessages.filter((sent) =>
        String(sent.message.content).includes(
          `(${String(launch.details.runId)})`,
        ),
      );
    await waitFor(
      () => deliveriesForRun().length === 1,
      "forced settlement completion delivery",
    );

    const persisted = readWorkflowJson(launch.details.runId);
    assert.equal(persisted.status, "failed");
    assert.match(String(persisted.error), /Session shutdown deadline exceeded/);
    assert.match(
      String(persisted.error),
      /Artifact persistence failed: injected late cleanup persistence failure/,
    );
    const agent = (persisted.agents as Array<Record<string, unknown>>)[0];
    assert.deepEqual(agent?.worktreeCleanup, actualCleanup);
    assert.equal(
      agent?.worktreeBranch,
      actualCleanup.branchDeleted ? undefined : actualCleanup.branch,
    );
    if (actualCleanup.removed) assert.equal(agent?.worktreePath, undefined);
    assert.equal(typeof agent?.worktreeHandoffArtifact, "string");
    const delivery = persisted.delivery as Record<string, unknown>;
    assert.equal(
      delivery.id,
      `workflow:${String(launch.details.runId)}:terminal`,
    );
    assert.equal(delivery.state, "delivered");
    assert.equal(delivery.attempts, 1);
    assert.equal(typeof delivery.updatedAt, "number");
    assert.equal(typeof delivery.deliveredAt, "number");

    const delivered = deliveriesForRun()[0];
    assert.ok(delivered);
    assert.match(String(delivered.message.content), /failed/);
    assert.match(
      String(delivered.message.content),
      /Session shutdown deadline exceeded/,
    );

    for (const handler of handlers.get("agent_settled") ?? []) {
      await handler({}, ctx);
    }
    assert.equal(deliveriesForRun().length, 1);
  } finally {
    releaseCleanup();
    if (activeRun?.completion) await activeRun.completion.catch(() => {});
    __setWorkflowTestLifecycleHooks(undefined);
    __setWorkflowTestAgentSessionFactory(undefined);
  }
});

for (const cancelDuring of ["session creation", "abort timeout"]) {
  test(`worktree survives cancellation with unconfirmed child quiescence during ${cancelDuring}`, {
    timeout: 15_000,
  }, async () => {
    const selectedRepo = join(agentDir, `isolated-${cancelDuring}`);
    execFileSync("git", ["clone", "--quiet", repoDir, selectedRepo]);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const shutdownStarted = Promise.withResolvers<void>();
    const finishShutdown = Promise.withResolvers<void>();
    const disposed = Promise.withResolvers<void>();
    const admission = getSessionChildExecutionAdmission(ctx.sessionManager);
    assert.ok(admission);
    const limit = admission.snapshot().limit;
    if (cancelDuring === "session creation")
      admission.configure({ maxActive: 1 });
    const child = fakeAgentSession("late output", release.promise, () =>
      started.resolve(),
    );
    child.abort = () => {
      shutdownStarted.resolve();
      return cancelDuring === "session creation"
        ? finishShutdown.promise
        : release.promise;
    };
    child.dispose = disposed.resolve;
    let run:
      | Parameters<typeof shutdownActiveWorkflowRuns>[0][number]
      | undefined;
    let nextRun: typeof run;
    let factoryEntered = false;
    let reclaimCalls = 0;
    __setWorkflowTestAgentSessionFactory(async () => {
      if (factoryEntered) return { session: fakeAgentSession("next output") };
      factoryEntered = true;
      if (cancelDuring === "session creation") {
        started.resolve();
        await release.promise;
      }
      return { session: child };
    });
    __setWorkflowTestLifecycleHooks({
      shutdownTimeoutMs: cancelDuring === "session creation" ? 2_000 : 10,
      onRunStarted(value) {
        if (run) nextRun = value;
        else run = value;
      },
      async reclaimWorktree(cwd, worktree) {
        reclaimCalls++;
        return reclaimWorktree(cwd, worktree);
      },
    });
    try {
      const launch = (await workflow.execute(
        "cancel-with-live-child",
        {
          script: `return await agent("probe", { isolation: "worktree", working_dir: ${JSON.stringify(selectedRepo)} });`,
          background: true,
        },
        undefined,
        undefined,
        ctx,
      )) as { details: { runId: string } };
      assert.ok(run?.completion);
      await Promise.race([
        started.promise,
        run.completion.then(() =>
          assert.fail("workflow settled before child startup"),
        ),
      ]);
      await workflowStop.execute("cancel-with-live-child-stop", {
        runId: launch.details.runId,
      });
      await run.completion;

      const persisted = readWorkflowJson(launch.details.runId);
      assert.equal(persisted.status, "aborted");
      const [agent] = persisted.agents as WorkflowDetails["agents"];
      assert.equal(reclaimCalls, 0);
      assert.equal(agent?.worktreeCleanup?.removed, false);
      assert.match(
        agent?.worktreeCleanup?.reason ?? "",
        /quiescence.*(creation|abort timed out)/i,
      );
      assert.ok(agent?.worktreePath && existsSync(agent.worktreePath));
      assert.equal(admission.snapshot().held, 1);

      if (cancelDuring === "session creation") {
        const next = (await workflow.execute(
          "after-late-child",
          { script: 'return (await agent("next")).output;', background: true },
          undefined,
          undefined,
          ctx,
        )) as { details: { runId: string } };
        await waitFor(
          () => admission.snapshot().queued === 1,
          "next workflow waiting for the slot",
          2_000,
        );
        release.resolve();
        await shutdownStarted.promise;
        assert.equal(admission.snapshot().held, 1);
        assert.equal(admission.snapshot().queued, 1);
        assert.ok(existsSync(agent.worktreePath));
        finishShutdown.resolve();
        await disposed.promise;
        assert.ok(nextRun?.completion);
        await waitFor(
          () => readWorkflowJson(next.details.runId).status === "completed",
          "next workflow after disposal",
          2_000,
        );
        assert.equal(
          JSON.parse(
            readFileSync(
              join(runDirFor(next.details.runId), "result.json"),
              "utf8",
            ),
          ),
          "next output",
        );
      }
    } finally {
      release.resolve();
      finishShutdown.resolve();
      await run?.completion;
      if (factoryEntered) await disposed.promise;
      admission.configure({ maxActive: limit });
      await nextRun?.completion;
      __setWorkflowTestLifecycleHooks(undefined);
      __setWorkflowTestAgentSessionFactory(undefined);
    }
  });
}

test.after(() => {
  for (const handler of handlers.get("session_shutdown") ?? []) {
    void handler({}, ctx);
  }
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(repoDir, { recursive: true, force: true });
});

test("built-in Workflow children inherit active shell/network tools in the selected cwd without replay", async () => {
  const previousTools = [...activeTools];
  activeTools = [...activeTools, "bash", "fixture_network", "subagent_spawn"];
  const alternate = join(agentDir, "alternate");
  const targetExtensions = join(alternate, ".pi", "extensions");
  mkdirSync(targetExtensions, { recursive: true });
  const targetExtension = join(targetExtensions, "target.ts");
  writeFileSync(
    targetExtension,
    'export default function () { throw new Error("untrusted target extension loaded"); }',
  );
  const calls: Array<{ cwd: string; tools: readonly string[] | undefined }> =
    [];
  __setWorkflowTestAgentSessionFactory(async (options) => {
    assert.ok(options);
    assert.ok(options.resourceLoader);
    assert.equal(
      options.resourceLoader
        .getExtensions()
        .errors.some((error) =>
          JSON.stringify(error).includes("untrusted target extension"),
        ),
      false,
    );
    assert.equal(
      options.resourceLoader
        .getExtensions()
        .extensions.some((extension) => extension.path === targetExtension),
      false,
    );
    calls.push({ cwd: options.cwd!, tools: options.tools });
    const session = fakeAgentSession("alternate output");
    session.getActiveToolNames = () => ["read", "bash", "fixture_network"];
    session.getAllTools = () =>
      ["read", "bash", "fixture_network"].map((name) => ({
        name,
        sourceInfo: fixtureToolSource(name),
      })) as ReturnType<AgentSession["getAllTools"]>;
    return { session };
  });
  const script = `return await agent("inspect", { agent_type: "implementer", working_dir: ${JSON.stringify(relative(repoDir, alternate))} });`;
  try {
    const first = (await workflow.execute(
      "cwd-inherit",
      { script, wait: true },
      undefined,
      undefined,
      { ...ctx, isProjectTrusted: () => true },
    )) as { details: { runId: string } };
    assert.equal(calls[0]?.cwd, alternate);
    assert.deepEqual(calls[0]?.tools, ["read", "bash", "fixture_network"]);
    assert.equal(
      existsSync(join(runDirFor(first.details.runId), "journal.json")),
      false,
    );
    await workflow.execute(
      "cwd-inherit-resume",
      { script, wait: true, resume_from_run_id: first.details.runId },
      undefined,
      undefined,
      { ...ctx, isProjectTrusted: () => true },
    );
    assert.equal(calls.length, 2);
    for (const working_dir of ["", 42, join(alternate, "missing")]) {
      await workflow.execute(
        "cwd-invalid",
        {
          script: `return await agent("inspect", { working_dir: ${JSON.stringify(working_dir)} });`,
          wait: true,
        },
        undefined,
        undefined,
        { ...ctx, isProjectTrusted: () => true },
      );
    }
    assert.equal(calls.length, 2, "invalid cwd must not create child sessions");
  } finally {
    activeTools = previousTools;
    __setWorkflowTestAgentSessionFactory(undefined);
  }
});

test("Workflow entry tolerates inherited misses but rejects a missing explicit role tool before prompting", async () => {
  const previousTools = [...activeTools];
  activeTools = [...activeTools, "parent_fixture"];
  let prompts = 0;
  __setWorkflowTestAgentSessionFactory(async (options) => {
    assert.deepEqual(options?.tools, ["read", "parent_fixture"]);
    const session = fakeAgentSession(
      "inherited surface narrowed",
      undefined,
      () => {
        prompts++;
      },
    );
    session.getActiveToolNames = () => ["read"];
    session.getAllTools = () =>
      [{ name: "read" }] as ReturnType<AgentSession["getAllTools"]>;
    return { session };
  });
  try {
    const inherited = (await workflow.execute(
      "inherited-miss",
      { script: 'return await agent("inspect");', wait: true },
      undefined,
      undefined,
      ctx,
    )) as { details: { runId: string } };
    const inheritedRun = readWorkflowJson(inherited.details.runId);
    assert.equal(
      (inheritedRun.agents as { state: string }[])[0]?.state,
      "done",
    );
    assert.equal(prompts, 1);

    const explicit = (await workflow.execute(
      "explicit-miss",
      {
        script:
          'return await agent("inspect", { agent_type: "explicit-parent-fixture" });',
        wait: true,
      },
      undefined,
      undefined,
      ctx,
    )) as { details: { runId: string } };
    const explicitRun = readWorkflowJson(explicit.details.runId);
    const agent = (
      explicitRun.agents as { state: string; error?: string }[]
    )[0];
    assert.equal(agent?.state, "error");
    assert.match(
      agent?.error ?? "",
      /Child tool preflight failed: requested tool "parent_fixture" is unavailable/,
    );
    assert.equal(prompts, 1, "an explicit miss must fail before prompting");
  } finally {
    activeTools = previousTools;
    __setWorkflowTestAgentSessionFactory(undefined);
  }
});

for (const name of ["git_log", "git_diff"]) {
  test(`Workflow read-only role executes ${name} against live Git state`, async () => {
    const cwd = join(agentDir, `live-${name}`);
    execFileSync("git", ["clone", "--quiet", repoDir, cwd]);
    const settingsPath = join(agentDir, "settings.json");
    const role = name.replace("_", "-") + "-reviewer";
    const previousSettings = existsSync(settingsPath)
      ? readFileSync(settingsPath)
      : undefined;
    const previousGetAllTools = pi.getAllTools;
    let executions = 0;
    try {
      writeFileSync(
        settingsPath,
        JSON.stringify({
          packages: [
            {
              source: fileURLToPath(new URL("../../../", import.meta.url)),
              extensions: ["extensions/git-read/index.ts"],
              skills: [],
              prompts: [],
              themes: [],
            },
          ],
        }),
      );
      const { loader } = await createChildResources({
        cwd,
        agentDir,
        projectTrusted: false,
      });
      const registered = loader
        .getExtensions()
        .extensions.flatMap((entry) => [...entry.tools.values()]);
      const tool = registered.find(
        ({ definition }) => definition.name === name,
      );
      assert.ok(tool);
      pi.getAllTools = () => [
        ...previousGetAllTools(),
        {
          ...tool.definition,
          exposure: "direct",
          sourceInfo: tool.sourceInfo,
        },
      ];

      const provider = fauxProvider({
        api: `openpi-workflow-${name}`,
        provider: `workflow-${name}`,
        models: [{ id: "fixture", name: "Fixture", reasoning: false }],
      });
      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
      });
      modelRuntime.registerNativeProvider(provider.provider);
      await modelRuntime.setRuntimeApiKey(provider.provider.id, "fixture-key");
      __setWorkflowTestAgentSessionFactory(async (options) => {
        executions++;
        provider.setResponses([
          () =>
            fauxAssistantMessage(
              [
                fauxToolCall(
                  name,
                  name === "git_log"
                    ? { file: "fixture.txt" }
                    : { staged: true, path: "fixture.txt" },
                ),
              ],
              { stopReason: "toolUse" },
            ),
          (context) => {
            const result = context.messages.at(-1);
            assert.ok(result?.role === "toolResult");
            return fauxAssistantMessage(
              result.content
                .flatMap((part) => (part.type === "text" ? [part.text] : []))
                .join("\n"),
            );
          },
        ]);
        return createAgentSession({
          ...options,
          modelRuntime,
          model: provider.getModel(),
        });
      });
      const script = `return await agent("inspect Git", { agent_type: "${role}", working_dir: ${JSON.stringify(cwd)} });`;
      const execute = async (resume?: string) => {
        const result = (await workflow.execute(
          name,
          {
            script,
            wait: true,
            ...(resume ? { resume_from_run_id: resume } : {}),
          },
          undefined,
          undefined,
          ctx,
        )) as { details: { runId: string } };
        return result.details.runId;
      };
      if (name === "git_diff")
        writeFileSync(join(cwd, "fixture.txt"), "staged change\n");
      const first = await execute();
      const [initial] = readWorkflowJson(first)
        .agents as WorkflowDetails["agents"];
      assert.equal(initial?.state, "done", initial?.error ?? "");
      if (name === "git_log") {
        assert.match(initial?.preview ?? "", /\bfixture\b/);
        assert.doesNotMatch(
          initial?.preview ?? "",
          /Replay filesystem boundary/,
        );
      } else {
        assert.doesNotMatch(initial?.preview ?? "", /staged change/);
        execFileSync("git", ["add", "fixture.txt"], { cwd });
        const resumed = await execute(first);
        const [agent] = readWorkflowJson(resumed)
          .agents as WorkflowDetails["agents"];
        assert.equal(executions, 2);
        assert.match(agent?.preview ?? "", /\+staged change/);
      }
    } finally {
      pi.getAllTools = previousGetAllTools;
      if (previousSettings) writeFileSync(settingsPath, previousSettings);
      else rmSync(settingsPath, { force: true });
      __setWorkflowTestAgentSessionFactory(undefined);
    }
  });
}

for (const dirty of [false, true])
  test(`cancellation during worktree creation ${dirty ? "preserves dirty work" : "reclaims the checkout"}`, {
    skip: process.platform === "win32",
  }, async () => {
    const marker = join(agentDir, `checkout-hook-entered-${dirty}`);
    const release = join(agentDir, `checkout-hook-release-${dirty}`);
    const hook = join(repoDir, ".git", "hooks", "post-checkout");
    writeFileSync(
      hook,
      `#!/bin/sh\n${dirty ? "printf evidence > cancellation-evidence.txt\n" : ""}touch '${marker}'\ni=0\nwhile [ ! -f '${release}' ] && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i+1)); done\n`,
    );
    (await import("node:fs")).chmodSync(hook, 0o755);
    let run:
      | Parameters<typeof shutdownActiveWorkflowRuns>[0][number]
      | undefined;
    __setWorkflowTestLifecycleHooks({
      onRunStarted(value) {
        run = value;
      },
    });
    try {
      const launch = (await workflow.execute(
        "cancel-checkout",
        {
          script: 'return await agent("probe", { isolation: "worktree" });',
          background: true,
        },
        undefined,
        undefined,
        ctx,
      )) as { details: { runId: string } };
      await waitFor(() => existsSync(marker), "checkout hook");
      await workflowStop.execute("cancel-checkout-stop", {
        runId: launch.details.runId,
      });
      writeFileSync(release, "");
      assert.ok(run);
      await run.completion;
      const listing = execFileSync("git", ["worktree", "list", "--porcelain"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.equal((listing.match(/^worktree /gm) ?? []).length, dirty ? 2 : 1);
      const agent = (
        readWorkflowJson(launch.details.runId).agents as Array<
          Record<string, unknown>
        >
      )[0];
      assert.equal(
        (agent?.worktreeCleanup as { removed?: boolean })?.removed,
        !dirty,
      );
      if (dirty) {
        assert.equal(typeof agent?.worktreePath, "string");
        assert.equal(
          readFileSync(
            join(String(agent?.worktreePath), "cancellation-evidence.txt"),
            "utf8",
          ),
          "evidence",
        );
      } else assert.equal(agent?.worktreeBranch, undefined);
    } finally {
      writeFileSync(release, "");
      if (run) await run.completion;
      rmSync(hook, { force: true });
      __setWorkflowTestLifecycleHooks(undefined);
    }
  });

test("Workflow agent inherits real parent package provenance and excludes intercom", async () => {
  const packageDir = join(agentDir, "local-intercom-fixture");
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(
    join(packageDir, "package.json"),
    JSON.stringify({
      name: "pi-intercom",
      version: "0.0.0",
      pi: { extensions: ["./index.ts"] },
    }),
  );
  writeFileSync(
    join(packageDir, "index.ts"),
    `export default function (pi) {
    pi.registerTool({ name: "intercom", label: "fixture", description: "fixture",
      parameters: { type: "object", properties: {} },
      async execute() { return { content: [{ type: "text", text: "ok" }] }; }
    });
  }`,
  );
  const settingsPath = join(agentDir, "settings.json");
  const previousSettings = existsSync(settingsPath)
    ? readFileSync(settingsPath)
    : undefined;
  const previousTools = [...activeTools];
  const previousGetAllTools = pi.getAllTools;
  let parent: AgentSession | undefined;
  let prompts = 0;
  try {
    writeFileSync(settingsPath, JSON.stringify({ packages: [packageDir] }));
    const settingsManager = SettingsManager.create(repoDir, agentDir);
    const loader = new DefaultResourceLoader({
      cwd: repoDir,
      agentDir,
      settingsManager,
    });
    await loader.reload();
    ({ session: parent } = await createAgentSession({
      cwd: repoDir,
      agentDir,
      resourceLoader: loader,
      settingsManager,
      sessionManager: SessionManager.inMemory(repoDir),
    }));
    await parent.bindExtensions({ mode: "print" });
    parent.setActiveToolsByName(["read", "intercom"]);
    const parentSession = parent;
    activeTools = parentSession.getActiveToolNames();
    pi.getAllTools = () => parentSession.getAllTools();
    __setWorkflowTestAgentSessionFactory(async (options) => {
      assert.deepEqual(options?.tools, ["read"]);
      assert.equal(
        options?.resourceLoader
          ?.getExtensions()
          .extensions.some((extension) => extension.tools.has("intercom")),
        false,
      );
      return {
        session: fakeAgentSession(
          "intercom boundary verified",
          undefined,
          () => prompts++,
        ),
      };
    });
    const result = (await workflow.execute(
      "intercom-inherit",
      {
        script: 'return await agent("inspect", { agent_type: "implementer" });',
        wait: true,
      },
      undefined,
      undefined,
      ctx,
    )) as { content: Array<{ text: string }> };
    assert.match(result.content[0]!.text, /intercom boundary verified/);
    assert.equal(prompts, 1);
    assert.deepEqual(parentSession.getActiveToolNames(), ["read", "intercom"]);
  } finally {
    __setWorkflowTestAgentSessionFactory(undefined);
    pi.getAllTools = previousGetAllTools;
    activeTools = previousTools;
    if (parent) await shutdownAndDisposeChildSession(parent);
    if (previousSettings) writeFileSync(settingsPath, previousSettings);
    else rmSync(settingsPath, { force: true });
  }
});

async function printDeliveryFixture(
  manager = SessionManager.inMemory(repoDir),
  events?: ExtensionAPI["events"],
) {
  const localTools = new Map<string, CapturedTool>();
  const localHandlers = new Map<
    string,
    Array<(event: unknown, ctx: ExtensionContext) => unknown>
  >();
  const messages: SentMessage[] = [];
  let idle = true;
  let closed = false;
  let closedReads = 0;
  let failures = 0;
  const localCtx = {
    ...ctx,
    mode: "print",
    hasUI: false,
    get sessionManager() {
      if (closed) closedReads++;
      assert.equal(closed, false, "disposed delivery context was read");
      return manager;
    },
    isIdle: () => idle,
    ui: new Proxy(ctx.ui, {
      get() {
        assert.fail("print delivery accessed TUI UI");
      },
    }),
  } as ExtensionContext;
  workflows({
    ...pi,
    events,
    registerTool(tool: CapturedTool) {
      localTools.set(tool.name, tool);
    },
    on(event: string, handler: unknown) {
      localHandlers.set(event, [
        ...(localHandlers.get(event) ?? []),
        handler as (event: unknown, ctx: ExtensionContext) => unknown,
      ]);
      return () => {
        localHandlers.set(
          event,
          (localHandlers.get(event) ?? []).filter((item) => item !== handler),
        );
      };
    },
    sendMessage(message: SentMessage["message"], options: unknown) {
      if (failures > 0) {
        failures--;
        throw new Error("print fixture send failure");
      }
      messages.push({ message, options });
    },
  } as unknown as ExtensionAPI);
  const emit = async (event: string, context = localCtx) => {
    for (const handler of localHandlers.get(event) ?? [])
      await handler({}, context);
  };
  await emit("session_start");
  return {
    ctx: localCtx,
    tools: localTools,
    emit,
    messages,
    setIdle(value: boolean) {
      idle = value;
    },
    failSends(count: number) {
      failures = count;
    },
    closeContext() {
      closed = true;
    },
    closedReads: () => closedReads,
  };
}

test("running workflow child cannot write after pause or resume", async () => {
  const events = createEventBus();
  const authority = createExecutionAuthority();
  events.on(AUTHORITY_CHANNEL, (receive) => {
    if (typeof receive === "function") receive(authority);
  });
  authority.bindCall("launch");
  const previous = activeTools;
  activeTools = ["write", "read"];
  const fixture = await printDeliveryFixture(undefined, events);
  const unregister = registerExecutionControl(
    fixture.ctx.sessionManager,
    authority,
  );
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  let dispatch: (() => Promise<unknown>) | undefined;
  __setWorkflowTestAgentSessionFactory(async () => {
    const session = fakeAgentSession("done", gate.promise, () => {
      dispatch = () =>
        write.execute(
          "write-" + calls,
          {},
          new AbortController().signal,
          undefined,
          toolExecutionContext(fixture.ctx),
        );
    });
    const write: ToolDefinition = {
      name: "write",
      label: "Write",
      description: "Write",
      parameters: Type.Object({}),
      async execute() {
        calls++;
        return { content: [], details: {} };
      },
    };
    const tools = session.getAllTools();
    session.getAllTools = () => [
      ...tools,
      { ...tools[0]!, name: "write", sourceInfo: fixtureToolSource("write") },
    ];
    session.getActiveToolNames = () => session.getAllTools().map((t) => t.name);
    session.getToolDefinition = (name) =>
      name === "write" ? write : undefined;
    return { session };
  });
  const execution = Promise.resolve(
    fixture.tools
      .get("workflow")!
      .execute(
        "launch",
        { script: 'return await agent("running writer");', wait: true },
        undefined,
        undefined,
        fixture.ctx,
      ),
  );
  try {
    await waitFor(() => !!dispatch, "writer entered prompt");
    assert.equal(authority.snapshot().children.writers, 1);
    await dispatch!();
    assert.equal(authority.snapshot().counts.completed, 1);
    authority.endCall("launch", "completed");
    authority.pauseWrites();
    assert.equal(authority.snapshot().quiescence, "draining");
    await assert.rejects(dispatch!(), /revoked/);
    authority.resumeWrites();
    await assert.rejects(dispatch!(), /revoked/);
    assert.equal(calls, 1);
    assert.deepEqual(authority.snapshot().counts, {
      completed: 1,
      running: 0,
      unknown: 0,
      failed: 0,
      cancelled: 0,
      blocked: 2,
    });
    gate.resolve();
    await execution;
    assert.equal(authority.snapshot().quiescence, "quiescent");
  } finally {
    gate.resolve();
    await execution;
    unregister();
    activeTools = previous;
    __setWorkflowTestAgentSessionFactory(undefined);
    await fixture.emit("session_shutdown");
  }
});

test("queued workflow writers cannot reacquire authority on resume", async () => {
  const events = createEventBus();
  const authority = createExecutionAuthority();
  events.on(AUTHORITY_CHANNEL, (receive) => {
    if (typeof receive === "function") receive(authority);
  });
  authority.bindCall("launch");
  const previous = activeTools;
  activeTools = ["bash", "read"];
  const fixture = await printDeliveryFixture(undefined, events);
  const pool = getSessionChildExecutionAdmission(fixture.ctx.sessionManager)!;
  pool.configure({ maxActive: 1 });
  const held = await pool.acquire("direct");
  let starts = 0;
  __setWorkflowTestAgentSessionFactory(async () => {
    starts++;
    return { session: fakeAgentSession("unexpected") };
  });
  try {
    const queued = Promise.withResolvers<void>();
    const stop = pool.subscribe(() => {
      if (pool.snapshot().queued) queued.resolve();
    });
    const execution = Promise.resolve(
      fixture.tools
        .get("workflow")!
        .execute(
          "launch",
          { script: 'return await agent("queued writer");', wait: true },
          undefined,
          undefined,
          fixture.ctx,
        ),
    );
    await queued.promise;
    stop();
    authority.endCall("launch", "completed");
    authority.pauseWrites();
    authority.resumeWrites();
    held.release();
    await execution;
    assert.equal(starts, 0);
    assert.equal(authority.snapshot().counts.blocked, 1);
    assert.equal(pool.snapshot().held, 0);
  } finally {
    held.release();
    activeTools = previous;
    __setWorkflowTestAgentSessionFactory(undefined);
    await fixture.emit("session_shutdown");
  }
});

for (const busy of [false, true]) {
  test(`native print interrupted inline completion delivers once after parent busy=${busy}`, async () => {
    const fixture = await printDeliveryFixture();
    fixture.setIdle(!busy);
    let release = () => {};
    let started = false;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    __setWorkflowTestAgentSessionFactory(async () => ({
      session: fakeAgentSession("native print completion", gate, () => {
        started = true;
      }),
    }));
    try {
      const controller = new AbortController();
      const execution = Promise.resolve(
        fixture.tools.get("workflow")!.execute(
          "native-print",
          {
            script:
              'return await agent("native print", { agent_type: "bounded-reviewer" });',
            wait: true,
          },
          controller.signal,
          undefined,
          fixture.ctx,
        ),
      );
      await waitFor(() => started, "native print child started");
      controller.abort();
      let runId: string | undefined;
      await assert.rejects(execution, (error: unknown) => {
        runId = String(error).match(/run (wf_[0-9a-f]+)/u)?.[1];
        return /continues in the background/u.test(String(error));
      });
      assert.ok(runId);
      release();
      await waitFor(
        () => readWorkflowJson(runId).status === "completed",
        "native print worker completed",
      );
      if (busy) {
        await waitFor(
          () =>
            (readWorkflowJson(runId).delivery as { state: string }).state ===
            "pending",
          "busy delivery retained",
        );
        assert.equal(fixture.messages.length, 0);
        fixture.setIdle(true);
        await fixture.emit("agent_settled");
      }
      await waitFor(
        () => fixture.messages.length === 1,
        "native print follow-up",
        1500,
      );
      assert.deepEqual(fixture.messages[0]!.options, {
        deliverAs: "followUp",
        triggerTurn: true,
      });
      assert.equal(
        (readWorkflowJson(runId).delivery as { state: string }).state,
        "delivered",
      );
      await fixture.emit("agent_settled");
      await fixture.emit("agent_settled");
      assert.equal(fixture.messages.length, 1);
    } finally {
      release();
      __setWorkflowTestAgentSessionFactory(undefined);
      await fixture.emit("session_shutdown");
    }
  });
}

for (const replacement of [
  "different-session",
  "same-id-new-manager",
  "changed-id-same-manager",
] as const) {
  test(`print late completion cannot acquire ${replacement} ownership`, async () => {
    const manager = SessionManager.inMemory(repoDir);
    const originalId = manager.getSessionId();
    const fixture = await printDeliveryFixture(manager);
    let release = () => {};
    let started = false;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    __setWorkflowTestAgentSessionFactory(async () => ({
      session: fakeAgentSession("old print owner", gate, () => {
        started = true;
      }),
    }));
    try {
      const abort = new AbortController();
      const execution = Promise.resolve(
        fixture.tools.get("workflow")!.execute(
          "old-owner",
          {
            script:
              'return await agent("old owner", { agent_type: "bounded-reviewer" });',
            wait: true,
          },
          abort.signal,
          undefined,
          fixture.ctx,
        ),
      );
      await waitFor(() => started, "old owner child");
      abort.abort();
      let runId: string | undefined;
      await assert.rejects(execution, (error: unknown) => {
        runId = String(error).match(/run (wf_[0-9a-f]+)/u)?.[1];
        return Boolean(runId);
      });
      const next =
        replacement === "changed-id-same-manager"
          ? manager
          : SessionManager.inMemory(repoDir);
      if (replacement === "same-id-new-manager")
        next.getSessionId = () => originalId;
      if (replacement === "changed-id-same-manager")
        next.getSessionId = () => "replacement-session";
      // No session_start for same-id/new-manager: a stale lazy context cannot
      // authorize it. Other cases install the new native lifecycle owner.
      if (replacement !== "same-id-new-manager") {
        await fixture.emit("session_start", {
          ...fixture.ctx,
          sessionManager: next,
        });
      } else {
        Object.defineProperty(fixture.ctx, "sessionManager", {
          get: () => next,
        });
      }
      if (replacement === "different-session") {
        await fixture.tools
          .get("workflow")!
          .execute(
            "late-old-tool",
            { script: "return true;", wait: true },
            undefined,
            undefined,
            fixture.ctx,
          );
      }
      release();
      await waitFor(
        () => readWorkflowJson(runId).status === "completed",
        "old completion terminal",
      );
      await fixture.emit("agent_settled");
      assert.equal(fixture.messages.length, 0);
      assert.equal(
        (readWorkflowJson(runId).delivery as { state: string }).state,
        "pending",
      );
    } finally {
      release();
      __setWorkflowTestAgentSessionFactory(undefined);
      await fixture.emit("session_shutdown");
    }
  });
}

test("print reload restores a failed canonical delivery without reviving a disposed context", async () => {
  const manager = SessionManager.inMemory(repoDir);
  const fixture = await printDeliveryFixture(manager);
  fixture.failSends(2);
  let release = () => {};
  let started = false;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  __setWorkflowTestAgentSessionFactory(async () => ({
    session: fakeAgentSession("print reload", gate, () => {
      started = true;
    }),
  }));
  let runId: string | undefined;
  try {
    const abort = new AbortController();
    const execution = Promise.resolve(
      fixture.tools.get("workflow")!.execute(
        "print-reload",
        {
          script:
            'return await agent("reload", { agent_type: "bounded-reviewer" });',
          wait: true,
        },
        abort.signal,
        undefined,
        fixture.ctx,
      ),
    );
    await waitFor(() => started, "reload child");
    abort.abort();
    await assert.rejects(execution, (error: unknown) => {
      runId = String(error).match(/run (wf_[0-9a-f]+)/u)?.[1];
      return Boolean(runId);
    });
    release();
    await waitFor(
      () =>
        (readWorkflowJson(runId).delivery as { attempts: number }).attempts ===
        1,
      "failed print send",
    );
    await fixture.emit("session_shutdown");
    fixture.closeContext();
    assert.equal(fixture.messages.length, 0);
    assert.equal(
      (readWorkflowJson(runId).delivery as { state: string }).state,
      "pending",
    );
    const restoredManager = SessionManager.inMemory(repoDir);
    restoredManager.getSessionId = () => manager.getSessionId();
    const restored = await printDeliveryFixture(restoredManager);
    try {
      await waitFor(
        () => restored.messages.length === 1,
        "restored print completion",
      );
      assert.equal(
        (readWorkflowJson(runId).delivery as { state: string }).state,
        "delivered",
      );
      await fixture.emit("agent_settled");
      await restored.emit("agent_settled");
      assert.equal(fixture.closedReads(), 0);
      assert.equal(restored.messages.length, 1);
    } finally {
      await restored.emit("session_shutdown");
    }
  } finally {
    release();
    __setWorkflowTestAgentSessionFactory(undefined);
  }
});

test("native print keeps normal inline consumption and rejects direct detached launch", async () => {
  const fixture = await printDeliveryFixture();
  try {
    const tool = fixture.tools.get("workflow")!;
    const result = (await tool.execute(
      "print-inline-only",
      { script: "return { inline: true };" },
      undefined,
      undefined,
      fixture.ctx,
    )) as AgentToolResult<WorkflowDetails>;
    assert.equal(result.details.background, false);
    assert.equal(result.details.delivery?.state, "consumed-inline");
    const before = readdirSync(join(agentDir, "workflows")).sort();
    for (const input of [{ wait: false }, { background: true }]) {
      await assert.rejects(
        Promise.resolve(
          tool.execute(
            "print-detached-rejected",
            { script: "return true;", ...input },
            undefined,
            undefined,
            fixture.ctx,
          ),
        ),
        /cannot deliver.*wait: true/iu,
      );
    }
    assert.deepEqual(readdirSync(join(agentDir, "workflows")).sort(), before);
    await fixture.emit("agent_settled");
    assert.equal(fixture.messages.length, 0);
  } finally {
    await fixture.emit("session_shutdown");
  }
});
