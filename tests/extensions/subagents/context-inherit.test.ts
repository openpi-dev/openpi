import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentTools,
  registerSessionResourceCleanup,
} from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  createSyntheticSourceInfo,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Effect } from "effect";
import { shutdownAndDisposeChildSession } from "../../../extensions/shared/child-session.ts";
import subagents from "../../../extensions/subagents/index.ts";
import { makePiBackend } from "../../../extensions/subagents/src/backends/pi.ts";
import { registerContextInheritance } from "../../../extensions/subagents/src/context-inherit.ts";
import type {
  DirectEvidenceBinding,
  SpawnTask,
} from "../../../extensions/subagents/src/domain.ts";
import {
  bindMemoryEvidence,
  PAGED_SOURCE_MAX_BYTES,
  queryDirectEvidence,
} from "../../../extensions/subagents/src/evidence.ts";
import { SubagentManager } from "../../../extensions/subagents/src/manager.ts";
import {
  __setSubagentTestBackends,
  createSubagentRuntime,
} from "../../../extensions/subagents/src/runtime.ts";

const spawn = (id: string) =>
  fauxToolCall(
    "agent",
    {
      op: "spawn",
      context: "inherit",
      agent_type: "explorer",
      prompt: id,
      wait: true,
    },
    { id },
  );

test("Pi lazy first delegation forks one projected request, narrows authority and accounts only child generations", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "track-a-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cwd;
  t.after(async () => {
    __setSubagentTestBackends(undefined);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(cwd, { recursive: true, force: true });
  });
  const provider = fauxProvider({
    provider: "track-a",
    api: "track-a-api",
    models: [{ id: "fixture", contextWindow: 128000 }],
  });
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(cwd, "fixture.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(provider.provider);
  await modelRuntime.setRuntimeApiKey(provider.provider.id, "fixture");
  const settingsManager = SettingsManager.inMemory(
    { retry: { enabled: false }, compaction: { enabled: false } },
    { projectTrusted: true },
  );
  let replaceProjection = false;
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    extensionFactories: [
      subagents,
      (pi) => {
        pi.on("context_with_system", ({ messages }) =>
          replaceProjection
            ? { messages: messages.filter((m) => m.role !== "assistant") }
            : undefined,
        );
      },
    ],
  });
  await loader.reload();
  const parent = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    settingsManager,
    resourceLoader: loader,
    modelRuntime,
    model: provider.getModel(),
    sessionManager: parent,
  });
  t.after(() => shutdownAndDisposeChildSession(session));
  const children: AgentSession[] = [];
  const seeds: unknown[] = [];
  const providerInputs: string[] = [];
  const effectiveTools: string[][] = [];
  let commands = 0;
  const childLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    extensionFactories: [
      (pi) => {
        pi.registerCommand("copy-all", {
          description: "fixture",
          handler: async () => {
            commands++;
          },
        });
      },
    ],
  });
  await childLoader.reload();
  __setSubagentTestBackends([
    makePiBackend({
      sessionFactory: async (options) => {
        seeds.push(structuredClone(options?.sessionManager?.getBranch()));
        const created = await createAgentSession({
          ...options,
          modelRuntime,
          resourceLoader: childLoader,
        });
        children.push(created.session);
        created.session.agent.streamFunction = (_model, context) => {
          providerInputs.push(JSON.stringify(context.messages));
          effectiveTools.push(
            getCurrentTools(context.messages).map((t) => t.name),
          );
          const stream = createAssistantMessageEventStream();
          const message = fauxAssistantMessage("only child output");
          message.usage = {
            ...message.usage,
            input: 11,
            output: 7,
            cacheRead: 31,
            cacheWrite: 3,
            totalTokens: 52,
          };
          stream.push({ type: "done", reason: "stop", message });
          stream.end();
          return stream;
        };
        return created;
      },
    }),
  ]);
  const tools = (...calls: ReturnType<typeof fauxToolCall>[]) =>
    fauxAssistantMessage(calls, { stopReason: "toolUse" });
  provider.setResponses([
    fauxAssistantMessage("parent answer"),
    tools(spawn("left"), spawn("right")),
    fauxAssistantMessage("done"),
    tools(fauxToolCall("agent", { op: "send", id: "sa-1", text: "/copy-all" })),
    tools(fauxToolCall("agent", { op: "wait", ids: ["sa-1"] })),
    tools(
      fauxToolCall("agent", {
        op: "check",
        id: "sa-1",
        generation: 1,
        evidence: "final",
      }),
    ),
    fauxAssistantMessage("done"),
  ]);
  await session.bindExtensions({ mode: "print" });
  await session.prompt("previous");
  await session.prompt("delegate");
  const results = () => session.messages.filter((m) => m.role === "toolResult");
  assert.equal(children.length, 2, JSON.stringify(results()).slice(0, 1300));
  assert.deepEqual(seeds[0], seeds[1]);
  assert.match(providerInputs[0]!, /"name":"agent"/);
  assert.match(
    providerInputs[0]!,
    /forked child session.*narrowed tools.*parent delegation instructions/,
  );
  assert.ok(
    effectiveTools.every(
      (names) =>
        names.includes("read") &&
        !names.includes("agent") &&
        !names.includes("bash"),
    ),
  );
  assert.match(JSON.stringify(seeds[0]), /parent answer/);
  assert.doesNotMatch(
    JSON.stringify(seeds[0]),
    /only child output|"id":"left"|"id":"right"/,
  );
  assert.equal(
    new Set(
      [parent, ...children.map((c) => c.sessionManager)].map((sm) =>
        sm.getSessionId(),
      ),
    ).size,
    3,
  );
  for (const child of children) {
    assert.equal(child.sessionFile, undefined);
    assert.ok(child.getCallableToolNames().includes("read"));
    assert.ok(
      child
        .getCallableToolNames()
        .every((name) => ["read", "grep", "find", "ls"].includes(name)),
      child.getCallableToolNames().join(","),
    );
  }
  for (const result of results()) {
    assert.equal(result.isError, false, JSON.stringify(result.content));
    const [run] = (
      result.details as {
        results: {
          contextMode: string;
          inheritedContextTokens: number;
          spend: unknown;
        }[];
      }
    ).results;
    assert.equal(run?.contextMode, "inherit");
    assert.ok(run.inheritedContextTokens > 0);
    assert.deepEqual(run.spend, {
      input: 11,
      output: 7,
      cacheRead: 31,
      cacheWrite: 3,
    });
  }
  await session.prompt("continue");
  assert.equal(commands, 0);
  assert.match(providerInputs.at(-1)!, /copy-all/);
  const waited = results().at(-2)!;
  assert.deepEqual(
    (waited.details as { results: { spend: unknown }[] }).results[0]?.spend,
    { input: 22, output: 14, cacheRead: 62, cacheWrite: 6 },
  );
  const final = results().at(-1)!;
  assert.match(JSON.stringify(final.content), /only child output/);
  assert.doesNotMatch(JSON.stringify(final.content), /parent answer/);

  // A counter regression still above baseline must not leave the previous
  // generation's valid counters looking current.
  for (const child of children) {
    const stats = child.getSessionStats();
    child.getSessionStats = () => ({
      ...stats,
      tokens: { ...stats.tokens, input: stats.tokens.input - 1 },
    });
  }
  provider.appendResponses([
    tools(fauxToolCall("agent", { op: "send", id: "sa-1", text: "again" })),
    tools(fauxToolCall("agent", { op: "wait", ids: ["sa-1"] })),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("counter reset");
  assert.match(
    JSON.stringify(results().at(-1)?.content),
    /child spend unknown/,
  );
  assert.equal(
    (results().at(-1)?.details as { results: { spend: unknown }[] }).results[0]
      ?.spend,
    null,
  );
  replaceProjection = true;
  provider.appendResponses([
    tools(spawn("redacted")),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("delegate after redaction");
  assert.equal(children.length, 2);
  assert.match(JSON.stringify(results().at(-1)?.content), /stable.*fresh/);
});

function fixture(cwd = process.cwd()) {
  const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const channels = new Map<string, (state: unknown) => void>();
  const tools = new Map<
    string,
    { execute: (...args: unknown[]) => Promise<unknown> }
  >();
  const commands = new Map<
    string,
    { handler: (args: string, ctx: ExtensionContext) => Promise<void> }
  >();
  const active = ["read", "bash", "edit", "write", "agent"];
  const sessionManager = SessionManager.inMemory(cwd);
  const question = { role: "user" as const, content: "stable", timestamp: 0 };
  sessionManager.appendMessage({ ...question });
  const model = {
    ...fauxProvider({
      models: [{ id: "fixture", contextWindow: 32000 }],
    }).getModel(),
    api: "openai-codex-responses",
  };
  const state = { trusted: true, tokens: 500 };
  const notices: string[] = [];
  const sent: unknown[] = [];
  const aside = Promise.withResolvers<void>();
  const sources = active.map((name) => ({
    name,
    sourceInfo: createSyntheticSourceInfo(`builtin:${name}`, {
      source: "builtin",
    }),
  }));
  const pi = {
    events: {
      emit() {},
      on: (name: string, handler: (value: unknown) => void) =>
        channels.set(name, handler),
    },
    on(name: string, handler: (...args: unknown[]) => unknown) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
    },
    registerTool(tool: {
      name: string;
      execute: (...args: unknown[]) => Promise<unknown>;
    }) {
      tools.set(tool.name, tool);
    },
    registerCommand(
      name: string,
      command: {
        handler: (args: string, ctx: ExtensionContext) => Promise<void>;
      },
    ) {
      commands.set(name, command);
    },
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    appendEntry(type: string, data: unknown) {
      sessionManager.appendCustomEntry(type, data);
      if (type === "btw-result") aside.resolve();
    },
    sendMessage: (message: unknown) => sent.push(message),
    getThinkingLevel: () => "off",
    getActiveTools: () => active,
    getAllTools: () => sources,
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd,
    sessionManager,
    model,
    modelRegistry: { find: () => model },
    isProjectTrusted: () => state.trusted,
    getContextUsage: () => ({
      tokens: state.tokens,
      contextWindow: model.contextWindow,
    }),
    mode: "tui",
    hasUI: true,
    ui: {
      notify: (msg: string) => notices.push(msg),
      setStatus() {},
      setWidget() {},
      getToolsExpanded: () => false,
      custom: async () => null,
    },
  } as unknown as ExtensionContext;
  const emit = async (name: string, event: unknown = {}) => {
    let messages;
    for (const handler of hooks.get(name) ?? []) {
      const result = await handler(event, ctx);
      if (result && typeof result === "object" && "messages" in result)
        messages = result.messages;
    }
    return messages;
  };
  const capture = () => emit("context_with_system", { messages: [question] });
  return {
    pi,
    ctx,
    emit,
    channels,
    sessionManager,
    sources,
    active,
    state,
    tools,
    commands,
    notices,
    sent,
    aside,
    capture,
    question,
  };
}

test("inheritance rejects incomplete exchanges, stale calls, setup, trust, model and window failures", async () => {
  const {
    pi,
    ctx,
    emit,
    channels,
    active,
    state,
    capture,
    question,
    sessionManager,
  } = fixture();
  const { inherit, clear, reset } = registerContextInheritance(pi);
  const aside = () => inherit(ctx, "why");
  assert.throws(aside, /stable.*fresh/);
  const message = fauxAssistantMessage([spawn("a"), spawn("b")], {
    stopReason: "toolUse",
  });
  await emit("context_with_system", { messages: [question, message] });
  assert.throws(aside, /stable.*fresh/);
  await capture();
  await emit("message_end", { message });
  question.content = "later";
  const first = inherit(ctx, "a", "a");
  first.entries.splice(0);
  await capture();
  assert.deepEqual(inherit(ctx, "b", "b").entries[0]?.message, {
    ...question,
    content: "stable",
  });
  assert.throws(() => inherit(ctx, "replay", "a"), /stable.*fresh/);
  assert.throws(
    () => inherit(ctx, "why", undefined, "other/fixture"),
    /model.*fresh/,
  );
  state.trusted = false;
  assert.throws(aside, /untrusted.*fresh/);
  state.trusted = true;
  active.push("configure_my_pi_setup");
  assert.throws(aside, /setup.*fresh/);
  active.pop();
  channels.get("openpi:setup-episode")!({ active: true });
  assert.throws(aside, /setup.*fresh/);
  channels.get("openpi:setup-episode")!({ active: false });
  active.push("openpi_browser");
  await capture();
  active.pop();
  assert.throws(aside, /stable.*fresh/);
  channels.get("my-pi-setup:plan-mode")!({ planning: true });
  await capture();
  channels.get("my-pi-setup:plan-mode")!({ planning: false });
  assert.throws(aside, /stable.*fresh/);
  await capture();
  const answer = fauxAssistantMessage("never replay raw answer");
  const messageEntryId = sessionManager.appendMessage(answer);
  await emit("turn_end", { message: answer, messageEntryId });
  sessionManager.appendContextEdit(sessionManager.getLeafId()!, {
    content: [{ type: "text", text: "redacted" }],
  });
  await emit("agent_settled");
  assert.throws(aside, /stable.*fresh/);
  await capture();
  sessionManager.appendCompaction("summary", null, 500);
  assert.throws(aside, /stable.*fresh/);
  state.tokens = 31999;
  await capture();
  assert.throws(aside, /window.*fresh/);
  state.tokens = 500;
  const normal = ctx.model!.contextWindow;
  for (const invalid of [0, -1, Number.NaN]) {
    ctx.model!.contextWindow = invalid;
    assert.throws(aside, /window.*fresh/);
  }
  ctx.model!.contextWindow = normal;
  for (const invalidate of [clear, reset, () => sessionManager.newSession()]) {
    await capture();
    await emit("message_end", { message });
    invalidate();
    assert.throws(aside, /stable.*fresh/);
    assert.throws(() => inherit(ctx, "why", "b"), /stable.*fresh/);
  }
});

test("Codex inherited asides use SSE and read authority only, escaped questions stay fresh and operator-only", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "aside-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cwd;
  const {
    pi,
    ctx,
    emit,
    tools,
    commands,
    notices,
    sent,
    aside,
    capture,
    sources,
  } = fixture(cwd);
  const prompts: string[] = [];
  const starts: unknown[] = [];
  const { createPiAgentSessionHarness } = await import(
    "../../support/pi-agent-session-harness.ts"
  );
  __setSubagentTestBackends([
    makePiBackend({
      sessionFactory: async (options) => {
        const manager = options!.sessionManager!;
        starts.push({
          tools: options?.tools,
          session: manager.getSessionId(),
          file: manager.getSessionFile(),
          transport: options?.settingsManager?.getTransport(),
          warming: options?.settingsManager?.getCacheWarmingMode(),
        });
        const harness = createPiAgentSessionHarness({
          activeTools: options?.tools,
          model: options?.model,
          prompt: async (text, child) => {
            prompts.push(text);
            child.emit({ type: "agent_start" });
            child.emitAssistant("private");
            child.emit({ type: "agent_settled", aborted: false });
          },
        });
        Object.assign(harness.session, {
          sessionManager: manager,
          getCallableToolNames: harness.activeTools,
          getAllTools: () =>
            sources.filter((s) => harness.activeTools().includes(s.name)),
        });
        return { session: harness.session };
      },
    }),
  ]);
  t.after(async () => {
    await emit("session_shutdown");
    __setSubagentTestBackends(undefined);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(cwd, { recursive: true, force: true });
  });
  await mkdir(path.join(cwd, "agents"));
  await writeFile(
    path.join(cwd, "agents", "other.md"),
    "---\nname: other\ndescription: Other model\ntools: [read]\nmodel: another/provider-model\n---\nInspect.",
  );
  subagents(pi);
  await emit("session_start");
  for (const op of ["wait", "send", "check", "cancel", "trial", "apply"]) {
    await assert.rejects(
      tools
        .get("agent")!
        .execute(
          "invalid",
          { op, context: "fresh" },
          undefined,
          undefined,
          ctx,
        ),
      /context.*spawn/,
    );
  }
  await capture();
  await emit("message_end", {
    message: fauxAssistantMessage([spawn("role"), spawn("directory")], {
      stopReason: "toolUse",
    }),
  });
  const agent = tools.get("agent")!;
  const request = { op: "spawn", context: "inherit", prompt: "inspect" };
  await assert.rejects(
    agent.execute(
      "role",
      { ...request, agent_type: "other" },
      undefined,
      undefined,
      ctx,
    ),
    /model.*fresh/,
  );
  await assert.rejects(
    agent.execute(
      "directory",
      { ...request, working_dir: tmpdir() },
      undefined,
      undefined,
      ctx,
    ),
    /Untrusted child project.*fresh/,
  );
  const btw = commands.get("btw")!;
  for (const flag of ["--inherit=true", "--inherit=foo", "--inheritance"]) {
    await btw.handler(flag + " question", ctx);
    assert.match(notices.at(-1)!, /Usage.*read-only/);
  }
  const native = sources[0]!.sourceInfo;
  sources[0]!.sourceInfo = createSyntheticSourceInfo("/foreign.ts", {
    source: "local",
  });
  await btw.handler("--inherit unsafe", ctx);
  assert.match(notices.at(-1)!, /canonical read-only source/);
  assert.equal(starts.length, 0);
  sources[0]!.sourceInfo = native;
  await btw.handler("--inherit -- --why", ctx);
  assert.deepEqual(
    starts[0],
    {
      tools: ["read"],
      session: ctx.sessionManager.getSessionId(),
      file: undefined,
      transport: "sse",
      warming: "off",
    },
    notices.join("\n"),
  );
  await aside.promise;
  await btw.handler("-- --inherit literally", ctx);
  assert.deepEqual(
    prompts.map((p) => p.split("\n").at(-1)),
    ["--why", "--inherit literally"],
    notices.join("\n"),
  );
  assert.ok((starts[1] as { file?: string }).file);
  const records = ctx.sessionManager
    .getBranch()
    .filter(
      (entry) => entry.type === "custom" && entry.customType === "btw-result",
    );
  assert.match(JSON.stringify(records), /private/);
  assert.deepEqual(sent, []);
  await emit("session_tree");
  await btw.handler("--inherit stale", ctx);
  assert.equal(starts.length, 2);
  assert.match(notices.at(-1)!, /stable.*fresh/);
});

async function inheritedTask(cwd: string) {
  const { pi, ctx, capture } = fixture(cwd);
  const { inherit } = registerContextInheritance(pi);
  await capture();
  const fork = inherit(ctx, "inspect");
  return {
    cwd,
    fork,
    tools: ["read"],
    prompt: "inspect",
    title: "child",
    parent: {
      parentCwd: cwd,
      projectTrusted: true,
      sessionId: fork.sessionId,
      inheritedModel: { provider: fork.provider, id: fork.model },
      modelRegistry: ctx.modelRegistry,
    },
  } satisfies SpawnTask;
}

test("real Codex disposal rotates the borrowed ID on close and failed startup", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "rotation-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cwd;
  const cleanups: (string | undefined)[] = [];
  const unregister = registerSessionResourceCleanup((id) => cleanups.push(id));
  t.after(async () => {
    unregister();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(cwd, { recursive: true, force: true });
  });
  const task = await inheritedTask(cwd);
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(cwd, "fixture.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const borrowed: string[] = [];
  const backend = makePiBackend({
    sessionFactory: async (options) => {
      const created = await createAgentSession({ ...options, modelRuntime });
      borrowed.push(created.session.sessionId);
      // No provider request in this disposal-only test.
      created.session.prompt = async () => {};
      return created;
    },
  });
  const run = (overrides: Partial<SpawnTask>) =>
    Effect.runPromise(Effect.scoped(backend.spawn({ ...task, ...overrides })));
  await run({});
  assert.equal(cleanups.length, 1);
  await assert.rejects(run({ tools: ["missing"] }), /missing/);
  await assert.rejects(
    run({ appendSystemPrompt: ["a".repeat(140000)] }),
    /context window.*fresh/,
  );
  await assert.rejects(
    run({ outputSchema: { type: "string", description: "b".repeat(140000) } }),
    /context window.*fresh/,
  );
  assert.deepEqual(borrowed, Array(4).fill(task.fork.sessionId));
  assert.equal(cleanups.length, 4);
  assert.ok(cleanups.every((id) => id && id !== task.fork.sessionId));
  assert.equal(new Set(cleanups).size, 4);
});

test("evicted memory evidence retains independently verified structured output and bounds transcript input", async () => {
  const parent = SessionManager.inMemory();
  const child = SessionManager.inMemory();
  const origin = parent.appendCustomEntry("origin", {});
  const end = child.appendMessage({
    role: "user",
    content: "x".repeat(PAGED_SOURCE_MAX_BYTES + 1),
    timestamp: 0,
  });
  let source = '{"result":"ok"}';
  const binding: DirectEvidenceBinding = {
    generation: 1,
    sessionId: child.getSessionId(),
    startEntryId: null,
    endEntryId: end,
    parentSessionId: parent.getSessionId(),
    parentOriginEntryId: origin,
    sealed: true,
    parentBound: true,
    sessionPersistence: "memory",
    structured: {
      status: "saved",
      path: "/fixture/result",
      digest: createHash("sha256").update(source).digest("hex"),
    },
  };
  const save = (evidence: DirectEvidenceBinding) =>
    parent.appendCustomEntry("subagent-finished", {
      id: "sa-1",
      origin: "model",
      evidence,
    });
  const ctx = {
    sessionManager: parent,
    executeTool: async (name: string, args: { path: string }) => {
      assert.equal(name, "read");
      assert.equal(args.path, binding.structured.path);
      return {
        isError: false,
        result: { content: [{ type: "text", text: source }] },
      };
    },
  } as unknown as ExtensionToolContext;
  const query = (evidence: "structured" | "transcript") =>
    queryDirectEvidence(ctx, { id: "sa-1", evidence, limit: 128 });
  bindMemoryEvidence(binding, child);
  save(binding);
  assert.deepEqual(await query("transcript"), {
    status: "unavailable",
    reason: "oversized",
  });
  save(structuredClone(binding));
  assert.deepEqual(await query("transcript"), {
    status: "unavailable",
    reason: "ephemeral-session-expired",
  });
  const artifact = await query("structured");
  assert.ok("text" in artifact);
  assert.equal(artifact.text, source);
  source = "changed";
  assert.deepEqual(await query("structured"), {
    status: "unavailable",
    reason: "artifact-identity-mismatch",
  });
});

test("cancel samples after quiescence and invalidates stale spend on missing stats or forced stop", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "cancel-fork-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cwd;
  t.after(async () => {
    __setSubagentTestBackends(undefined);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(cwd, { recursive: true, force: true });
  });
  const { createPiAgentSessionHarness } = await import(
    "../../support/pi-agent-session-harness.ts"
  );
  for (const mode of ["measured", "missing", "forced"]) {
    let input = 100;
    let finished = false;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const backend = makePiBackend({
      shutdownTimeoutMs: 25,
      sessionFactory: async (options) => {
        const manager = options!.sessionManager!;
        const harness = createPiAgentSessionHarness({
          model: options?.model,
          activeTools: ["read"],
          sessionStats: () => {
            if (finished && mode === "missing")
              throw new Error("missing stats");
            return {
              sessionId: "fixture",
              sessionFile: undefined,
              userMessages: 1,
              assistantMessages: 1,
              toolCalls: 0,
              toolResults: 0,
              totalMessages: 2,
              tokens: {
                input,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: input,
              },
              cost: 0,
            };
          },
          prompt: async (text, child) => {
            child.emit({ type: "agent_start" });
            if (text === "continue") {
              input = 210;
              child.emitAssistant("partial");
              started.resolve();
              await release.promise;
              input = 250;
              finished = true;
            } else {
              input = 200;
              child.emitAssistant("done");
              child.emit({ type: "agent_settled", aborted: false });
            }
          },
          abort: async () => {
            if (mode !== "forced") release.resolve();
          },
        });
        Object.assign(harness.session, { sessionManager: manager });
        return { session: harness.session };
      },
    });
    __setSubagentTestBackends([backend]);
    const rt = createSubagentRuntime({
      stopTimeoutMs: mode === "forced" ? 25 : 2000,
    });
    try {
      const manager = await rt.runPromise(SubagentManager);
      const { id } = await rt.runPromise(
        manager.spawn("pi", await inheritedTask(cwd)),
      );
      await rt.runPromise(manager.waitFor([id]));
      assert.equal(manager.view.get(id)?.spend?.input, 100);
      await rt.runPromise(manager.send(id, "continue"));
      await started.promise;
      await rt.runPromise(manager.cancel([id]));
      const snap = manager.view.get(id)!;
      assert.equal(
        snap.spend?.input,
        mode === "measured" ? 150 : undefined,
        mode,
      );
      assert.equal(Boolean(snap.executionUncertain), mode === "forced");
    } finally {
      release.resolve();
      await rt.dispose();
    }
  }
});
