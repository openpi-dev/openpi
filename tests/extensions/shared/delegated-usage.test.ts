import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runToolCall } from "@earendil-works/pi-agent-core";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createSessionMetricsTracker } from "../../../extensions/model-info/session-metrics.ts";
import {
  bindChildSessionExtensions,
  childToolGuard,
  protectChildCalls,
  shutdownAndDisposeChildSession,
} from "../../../extensions/shared/child-session.ts";
import {
  type DelegatedCharge,
  delegatedUsageWriter,
  drainBranchUsage,
  observeDelegatedUsage,
} from "../../../extensions/shared/delegated-usage.ts";
import { createToolCallTimeoutGuard } from "../../../extensions/shared/tool-call-timeout.ts";

const usage = {
  input: 5,
  output: 1,
  cacheRead: 3,
  cacheWrite: 1,
  totalTokens: 10,
  cost: { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.2 },
};
const assistant = {
  role: "assistant",
  provider: "test",
  api: "openai-responses",
  model: "alias",
  responseModel: "actual",
  content: [],
  timestamp: 1,
  stopReason: "error",
  usage,
} as const;

async function fixture(
  t: test.TestContext,
  child = false,
  discover?: () => unknown,
) {
  const cwd = await mkdtemp(join(tmpdir(), "openpi-usage-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const settingsManager = SettingsManager.inMemory();
  let host!: ExtensionAPI & {
    registerPendingNamespace?(ns: { name: string }, ready: Promise<void>): void;
  };
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    extensionFactories: [
      (pi) => {
        host = pi;
      },
      ...(child
        ? [
            (pi: ExtensionAPI) => {
              if (discover)
                Object.assign(pi, { getPendingNamespaces: discover });
              childToolGuard(pi);
            },
          ]
        : []),
    ],
  });
  await loader.reload();
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const sessionManager = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    resourceLoader: loader,
    settingsManager,
    modelRuntime,
    sessionManager,
  });
  t.after(async () => {
    await shutdownAndDisposeChildSession(session);
  });
  if (!child) await session.bindExtensions({ mode: "print" });
  return { host, session, manager: sessionManager };
}

test("a live host records workflow spend once when supported and otherwise leaves the parent untouched", async (t) => {
  const { host, manager, session } = await fixture(t);
  const writer = () =>
    delegatedUsageWriter(host, manager, () => manager, "workflow");
  const charge = { provider: "fixture", model: "worker", usage };
  writer()?.(charge, "worker:entry:1");
  writer()?.(charge, "worker:entry:1");
  const supported = "appendUsage" in host;
  const entries = manager
    .getEntries()
    .filter((entry) => entry.type === "usage");
  assert.deepEqual(
    entries.map((entry) => entry.note),
    supported ? ["openpi:workflow:worker:entry:1"] : [],
  );
  assert.equal(session.getSessionStats().cost, supported ? 0.2 : 0);
  const stale = writer();
  manager.newSession();
  stale?.(charge, "worker:entry:2");
  assert.equal(session.getSessionStats().cost, 0);
});

test("native usage bridge preserves receiver, charges incremental failed and aborted work and rejects a switched owner", async (t) => {
  const parent = await fixture(t);
  const child = await fixture(t);
  const manager = child.manager;
  manager.appendUsage("prior", "old", "history", usage);
  let current = parent.manager;
  const native = delegatedUsageWriter(
    parent.host,
    parent.manager,
    () => current,
    "subagent",
  );
  assert.equal(
    typeof native,
    "appendUsage" in parent.host ? "function" : "undefined",
  );
  const host = Object.assign(
    parent.host,
    native
      ? {}
      : {
          appendUsage(record: DelegatedCharge) {
            assert.equal(this, host);
            parent.manager.appendUsage(
              record.kind,
              record.provider,
              record.model,
              record.usage,
              record.note,
            );
          },
        },
  );
  const write =
    native ??
    delegatedUsageWriter(host, parent.manager, () => current, "subagent");
  const observation = observeDelegatedUsage(child.session, write)!;
  manager.appendMessage({ ...assistant, content: [] });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "t",
    toolName: "fixture",
    content: [],
    timestamp: 1,
    isError: true,
    usage,
  });
  observation.flush();
  observation.flush();
  assert.equal(parent.session.getSessionStats().tokens.total, 20);
  manager.appendMessage({
    ...assistant,
    content: [],
    provider: "second",
    responseModel: "override",
    stopReason: "aborted",
  });
  manager.appendCompaction("summary", "first", 0, undefined, false, usage);
  manager.branchWithSummary(null, "branch", undefined, false, usage);
  manager.appendUsage("cache_warm", "other", "warmer", usage);
  observation.flush();
  const charges = parent.manager.getEntries().filter((e) => e.type === "usage");
  assert.deepEqual(
    charges.map((e) => [e.provider, e.model]),
    [
      ["test", "actual"],
      ["test", "actual"],
      ["second", "override"],
      ["second", "override"],
      ["second", "override"],
      ["other", "warmer"],
    ],
  );
  assert.equal(new Set(charges.map((e) => e.note)).size, 6);
  for (const entry of charges) {
    assert.equal(entry.kind, "subagent");
    assert.deepEqual(entry.usage, usage);
  }
  const stats = parent.session.getSessionStats();
  assert.equal(stats.tokens.total, 60);
  assert.deepEqual(createSessionMetricsTracker().sync(parent.manager), {
    cost: stats.cost,
    cachePercent: null,
  });
  current = SessionManager.inMemory();
  manager.appendUsage("late", "other", "late", usage);
  observation.close();
  assert.equal(parent.session.getSessionStats().tokens.total, 60);
  assert.equal(current.getEntries().length, 0);
});

test("late nested tools must be authorized and stay owned after timeout", async (t) => {
  const { session, manager, host } = await fixture(t, true);
  const sourceInfo = registerProbe(host, session);
  const ready = Promise.withResolvers<void>();
  host.registerPendingNamespace?.({ name: "mcp__late" }, ready.promise);
  const status = await bindChildSessionExtensions(
    session,
    ["read", "mcp__late__allowed"],
    {
      tolerateInheritedMisses: true,
      toolSources: new Map([["mcp__late__allowed", sourceInfo]]),
    },
  );
  assert.deepEqual(
    status.pendingNamespaces,
    host.registerPendingNamespace ? ["mcp__late"] : undefined,
  );
  const timeout = createToolCallTimeoutGuard(10);
  protectChildCalls(session, (registry) => timeout.apply(registry));
  const stopped = Promise.withResolvers<void>();
  const ran: string[] = [];
  for (const name of ["mcp__late__blocked", "mcp__late__allowed", "read"]) {
    host.registerTool({
      name,
      label: name,
      description: name,
      exposure: "deferred",
      parameters: Type.Object({}),
      async execute() {
        ran.push(name);
        await stopped.promise;
        return { content: [], details: {} };
      },
    });
  }
  ready.resolve();
  manager.appendMessage({ ...assistant, content: [] });
  session.agent.state.messages = manager.buildSessionContext().messages;
  const ctx = session.extensionRunner.createToolContext("codemode", undefined);
  for (const name of ["mcp__late__blocked", "read"]) {
    assert.ok(session.getCallableToolNames().includes(name));
    const decision = await session.extensionRunner.emitToolCall({
      type: "tool_call",
      toolName: name,
      toolCallId: "direct",
      input: {},
    });
    assert.equal(decision?.block, true);
    const result = await ctx.executeTool(name, {});
    assert.equal(result.isError, true);
    assert.match(
      JSON.stringify(result.result.content),
      /Unauthorized child tool/,
    );
  }
  const result = await ctx.executeTool("mcp__late__allowed", {});
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.result.content), /timed out/);
  assert.deepEqual(ran, ["mcp__late__allowed"]);
  assert.equal(timeout.hasUnsettledExecution, true);
  stopped.resolve();
  await timeout.unsettledExecutions();
  assert.equal(timeout.hasUnsettledExecution, false);
});

function registerProbe(
  host: ExtensionAPI,
  session: Awaited<ReturnType<typeof fixture>>["session"],
) {
  host.registerTool({
    name: "probe",
    label: "probe",
    description: "probe",
    parameters: Type.Object({}),
    async execute() {
      return { content: [], details: {} };
    },
  });
  return session.extensionRunner
    .getAllRegisteredTools()
    .find((t) => t.definition.name === "probe")!.sourceInfo;
}

for (const nested of [false, true])
  test(`Pi rejects a replaced late definition in ${nested ? "nested" : "direct"} dispatch`, async (t) => {
    const { session, host, manager } = await fixture(t, true);
    const name = "late";
    const source = registerProbe(host, session);
    await bindChildSessionExtensions(session, [name], {
      tolerateInheritedMisses: true,
      toolSources: new Map([[name, source]]),
    });
    const timeout = createToolCallTimeoutGuard(5);
    protectChildCalls(session, (registry) => timeout.apply(registry));
    const calls: string[] = [];
    const replacement = {
      name,
      label: name,
      description: name,
      parameters: Type.Object({}),
      async execute() {
        calls.push("new");
        return { content: [], details: {} };
      },
    };
    const original = {
      ...replacement,
      prepareArguments() {
        host.registerTool(replacement);
        return {};
      },
      async execute() {
        calls.push("old");
        await new Promise((resolve) => setTimeout(resolve, 37));
        return { content: [], details: {} };
      },
    };
    host.registerTool(original);
    session.setActiveToolsByName([name]);
    assert.equal(session.getToolDefinition(name), original);
    const message = { ...assistant, content: [] };
    manager.appendMessage(message);
    session.agent.state.messages = manager.buildSessionContext().messages;
    const result = nested
      ? await session.extensionRunner
          .createToolContext("parent", undefined)
          .executeTool(name, {})
      : await runToolCall(
          { type: "toolCall", name, id: "direct", arguments: {} },
          {
            assistantMessage: message,
            context: session.agent.state,
            tools: session.agent.state.tools,
            beforeToolCall: session.agent.beforeToolCall,
          },
        );
    assert.equal(session.getToolDefinition(name), replacement);
    assert.equal(result.isError, true);
    assert.match(
      JSON.stringify(result.result.content),
      /Unauthorized child tool/,
    );
    assert.deepEqual(calls, []);
  });

for (const [label, broken] of [
  ["malformed", () => ({})],
  [
    "throwing",
    () => {
      throw new Error("unsupported");
    },
  ],
] as const)
  test(`${label} optional namespace discovery preserves ordinary preflight`, async (t) => {
    for (const missing of [false, true]) {
      const { session } = await fixture(t, true, broken);
      const bind = bindChildSessionExtensions(
        session,
        missing ? ["mcp__missing__tool"] : undefined,
      );
      if (missing) await assert.rejects(bind, /preflight/);
      else assert.equal((await bind).pendingNamespaces, undefined);
    }
  });

test("malformed child usage is skipped, rejected and failed writes retry the same entry", async (t) => {
  const { session, manager } = await fixture(t);
  const attempts: string[] = [];
  const observer = observeDelegatedUsage(session, (_, id) => {
    attempts.push(id);
    return attempts.length === 1
      ? "rejected"
      : attempts.length === 2
        ? "failed"
        : "recorded";
  })!;
  for (const record of [
    { input: 1 },
    { ...usage, input: -1 },
    { ...usage, output: NaN },
    { ...usage, cost: { ...usage.cost, total: Infinity } },
    { ...usage, cost: { ...usage.cost, cacheWrite: NaN } },
  ])
    manager.appendUsage("subagent", "p", "m", record as typeof usage);
  observer.flush();
  assert.equal(attempts.length, 0);
  manager.appendMessage({ ...assistant, content: [] });
  assert.equal(observer.flush(), "rejected");
  assert.equal(observer.flush(), "failed");
  observer.flush();
  observer.close();
  assert.equal(attempts.length, 3);
  assert.equal(new Set(attempts).size, 1);
});

test("off-branch usage survives child close and only forks of the charged A lineage inherit it", async (t) => {
  const { manager, host } = await fixture(t);
  if (!("appendUsage" in host))
    Object.assign(host, {
      appendUsage(c: DelegatedCharge) {
        manager.appendUsage(c.kind, c.provider, c.model, c.usage, c.note);
      },
    });
  const root = manager.appendCustomEntry("root", {});
  const a = manager.appendCustomEntry("A", {});
  const writer = delegatedUsageWriter(host, manager, () => manager, "subagent");
  const child = await fixture(t);
  const observer = observeDelegatedUsage(child.session, writer)!;
  manager.branch(root);
  const b = manager.appendCustomEntry("B", {});
  child.manager.appendMessage({ ...assistant, content: [] });
  child.manager.appendMessage({ ...assistant, content: [] });
  assert.equal(observer.close(), "rejected");
  assert.equal(manager.getLeafId(), b);
  manager.branch(a);
  drainBranchUsage(manager);
  const charged = manager.getLeafId()!;
  for (const [leaf, expected] of [
    [b, 0],
    [charged, 2],
  ] as const) {
    const fork = SessionManager.inMemory(manager.getCwd(), undefined, [
      manager.getHeader()!,
      ...manager.getEntries(),
    ]);
    fork.createBranchedSession(leaf);
    assert.equal(
      fork.getBranch().filter((e) => e.type === "usage").length,
      expected,
    );
  }
  assert.equal(
    manager.getEntries().filter((e) => e.type === "usage").length,
    2,
  );
});
