import fs from "node:fs";
import path from "node:path";
import { piSession } from "../../support/pi-tool-session.ts";
import { prepareTestLoadout } from "../../support/extension-tool-context.ts";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { agentLoop, type AgentTool } from "@earendil-works/pi-agent-core";
import {
  fauxProvider,
  fauxToolCall,
  fauxAssistantMessage,
  createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { OPENPI_OWNER_SOURCE_PATHS } from "../../../extensions/shared/tool-surface.ts";
import subagents from "../../../extensions/subagents/index.ts";
import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import planMode from "../../../extensions/plan-mode/index.ts";
import {
  createExecutionAuthority,
  sessionAuthority,
} from "../../../extensions/shared/execution-authority.ts";

test("revocation precedes abort listeners and late terminal evidence survives resume", () => {
  const session = createExecutionAuthority();
  const first = session.captureAuthority();
  const write = session.registerEffect("child_write");
  const apply = session.registerEffect("apply");
  let authorizedAtAbort: boolean | undefined;
  first.signal.addEventListener("abort", () => {
    authorizedAtAbort = first.isEffectAuthorized();
  });
  const paused = session.pauseWrites();
  assert.equal(authorizedAtAbort, false);
  assert.equal(paused.state, "draining");
  assert.equal(paused.running, 2);
  session.markUnknown(write);
  session.settleEffect(apply, "completed");
  const resumed = session.resumeWrites();
  assert.deepEqual(
    [first.generation, paused.generation, resumed.generation],
    [1, 2, 3],
  );
  assert.equal(resumed.state, "unknown");
  assert.equal(resumed.completed, 1);
  assert.throws(first.authorize, /revoked/);
  session.captureAuthority().authorize();
  session.settleEffect(write, "cancelled");
  session.settleEffect(write, "completed");
  const receipt = session.buildQuiescenceReceipt();
  assert.equal(receipt.state, "quiescent");
  assert.equal(receipt.cancelled, 1);
  assert.equal(receipt.completed, 1);
  assert.equal(receipt.blocked, 1);
});

test("Pi commands revoke a parent batch and nested script, isolate switches and compose with Plan", async () => {
  const events = new EventEmitter();
  const hooks = new Map<
    string,
    (event: unknown, ctx: unknown) => { block?: boolean } | undefined
  >();
  const commands = new Map<
    string,
    { handler(args: string, ctx: unknown): Promise<void> }
  >();
  const messages: string[] = [];
  let foreign = false;
  const ctx = {
    hasUI: true,
    ui: {
      setStatus() {},
      notify(message: string) {
        messages.push(message);
      },
    },
    sessionManager: { getBranch: () => [] },
  };
  planMode({
    events,
    getActiveTools: () => ["agent"],
    getAllTools: () => [
      ...["bash", "read", "codemode"].map((name) => ({
        name,
        sourceInfo: {
          source: "builtin",
          path: foreign && name === "read" ? "/foreign.ts" : "builtin:" + name,
        },
      })),
      {
        name: "agent",
        sourceInfo: { path: OPENPI_OWNER_SOURCE_PATHS.subagents },
      },
    ],
    setActiveTools() {},
    registerTool: prepareTestLoadout,
    appendEntry() {},
    sendMessage() {},
    registerCommand(
      name: string,
      command: NonNullable<ReturnType<typeof commands.get>>,
    ) {
      commands.set(name, command);
    },
    on(name: string, handler: NonNullable<ReturnType<typeof hooks.get>>) {
      hooks.set(name, handler);
    },
  } as unknown as ExtensionAPI);
  const emit = (name: string, event: unknown = {}) =>
    hooks.get(name)!(event, ctx);
  const command = (name: string) => commands.get(name)!.handler("", ctx);
  const call = (
    toolName: string,
    toolCallId: string,
    parentToolCallId?: string,
    input = {},
  ) => emit("tool_call", { toolName, toolCallId, parentToolCallId, input });
  emit("session_start");
  const session = sessionAuthority(events)!;
  emit("agent_start");
  assert.equal(call("codemode", "script"), undefined);
  assert.equal(call("write", "one", "script"), undefined);
  await command("pause-writes");
  assert.match(messages[0]!, /generation 2.*draining\n.*running 1/u);
  assert.equal(call("codemode", "new")?.block, true);
  assert.equal(call("write", "paused", "script")?.block, true);
  emit("tool_execution_end", { toolCallId: "one", isError: false });
  assert.equal(session.snapshot().quiescence, "quiescent");
  assert.equal(session.snapshot().counts.completed, 1);
  assert.equal(
    call("bash", "status", "script", { command: "git status" }),
    undefined,
  );
  assert.equal(call("read", "read", "script"), undefined);
  foreign = true;
  assert.equal(call("read", "foreign", "script")?.block, true);
  foreign = false;
  assert.equal(
    call("agent", "cancel", undefined, { op: "cancel", ids: ["sa-1"] }),
    undefined,
  );
  await command("resume-writes");
  assert.equal(call("edit", "two", "script")?.block, true);
  assert.equal(call("write", "later")?.block, true);
  emit("agent_start");
  assert.equal(call("write", "continued")?.block, true);
  emit("agent_settled");
  emit("agent_start");
  assert.equal(
    call("bash", "three", "script", { command: "touch stale" })?.block,
    true,
  );
  assert.equal(call("write", "orphan", "missing")?.block, true);
  assert.equal(session.buildQuiescenceReceipt().blocked, 8);
  assert.equal(call("write", "fresh"), undefined);
  const prior = session.captureAuthority();
  await command("plan");
  assert.equal(prior.signal.aborted, true);
  await command("resume-writes");
  assert.equal(call("write", "plan")?.block, true);
  assert.equal(
    call("agent", "stop", undefined, { op: "cancel", ids: ["sa-1"] }),
    undefined,
  );
  await command("pause-writes");
  const unknown = session.registerEffect("child_write");
  const pending = session.pendingEffectCount;
  emit("session_start", { reason: "reload" });
  assert.equal(call("write", "reload")?.block, true);
  assert.equal(
    sessionAuthority(events)?.buildQuiescenceReceipt().unknown,
    pending,
  );
  session.settleEffect(unknown, "completed");
  assert.equal(session.buildQuiescenceReceipt().unknown, pending - 1);
  emit("session_tree");
  assert.equal(call("write", "tree")?.block, true);
  emit("session_start", { reason: "switch" });
  const fresh = sessionAuthority(events)!;
  assert.equal(fresh.captureAuthority().generation, 1);
  assert.equal(fresh.buildQuiescenceReceipt().running, 0);
  assert.equal(fresh.captureAuthority().isEffectAuthorized(), true);
  assert.equal(session.captureAuthority().isEffectAuthorized(), false);
});

test("Pi parallel agentLoop refuses prepared parent and nested writes after pause and resume", async () => {
  const events = new EventEmitter();
  const commands = new Map<
    string,
    { handler(args: string, ctx: unknown): Promise<void> }
  >();
  const hooks = new Map<
    string,
    ((
      event: unknown,
      ctx: unknown,
    ) => { block: true; reason: string } | undefined)[]
  >();
  const definitions = new Map<string, ToolDefinition>();
  const ctx = {
    hasUI: false,
    ui: { notify() {} },
    sessionManager: { getBranch: () => [] },
  };
  const pi = {
    events,
    getActiveTools: () => ["read", "write"],
    setActiveTools() {},
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    registerTool(tool: ToolDefinition) {
      definitions.set(tool.name, tool);
    },
    registerCommand(
      name: string,
      command: NonNullable<ReturnType<typeof commands.get>>,
    ) {
      commands.set(name, command);
    },
    on(
      name: string,
      handler: NonNullable<ReturnType<typeof hooks.get>>[number],
    ) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
    },
    getAllTools: () =>
      ["write", "read", "codemode"].map((name) => ({
        name,
        sourceInfo: { source: "builtin", path: "builtin:" + name },
      })),
  } as unknown as ExtensionAPI;
  subagents(pi);
  planMode(pi);
  const executed: string[] = [];
  let sandbox: AbortSignal | undefined;
  let running: AbortSignal | undefined;
  const tools: AgentTool[] = ["write", "read", "codemode"].map((name) => ({
    name,
    label: name,
    description: name,
    parameters: Type.Object({}),
    async execute(id, _, signal) {
      executed.push(id);
      if (id === "script") sandbox = signal;
      if (id === "in-flight") running = signal;
      return { content: [], details: {} };
    },
  }));
  definitions.get("agent")!.prepareLoadout!({
    registered: tools,
    declared: tools,
    callable: tools,
    getExposure: () => "direct",
    getNamespace: () => undefined,
    getPromptGuidelines: () => [],
  });
  const call = (
    toolName: string,
    toolCallId: string,
    parentToolCallId?: string,
  ) =>
    hooks.get("tool_call")![0]!(
      { toolName, toolCallId, input: {}, parentToolCallId },
      ctx,
    );
  for (const hook of hooks.get("agent_start")!) hook({}, ctx);
  const session = sessionAuthority(events)!;
  const stop = new AbortController();
  assert.equal(call("codemode", "script"), undefined);
  await tools[2]!.execute("script", {}, stop.signal);
  assert.equal(call("codemode", "prepared"), undefined);
  assert.equal(call("write", "in-flight", "script"), undefined);
  await tools[0]!.execute("in-flight", {}, new AbortController().signal);
  assert.equal(running?.aborted, false);
  const prepared: string[] = [];
  const responses = [
    fauxAssistantMessage(
      ["write", "read"].map((name) => fauxToolCall(name, {}, { id: name })),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("done"),
  ];
  const loop = agentLoop(
    [{ role: "user", content: "batch", timestamp: 0 }],
    { messages: [], tools },
    {
      model: fauxProvider().getModel(),
      convertToLlm: () => [],
      toolExecution: "parallel",
      async beforeToolCall({ toolCall }) {
        const decision = call(toolCall.name, toolCall.id);
        assert.equal(decision, undefined);
        prepared.push(toolCall.name);
        if (toolCall.name === "read") {
          assert.equal(session.generation, 1);
          assert.equal(call("write", "nested", "script"), undefined);
          for (const name of ["pause-writes", "resume-writes"])
            await commands.get(name)!.handler("", ctx);
        }
        return decision;
      },
    },
    undefined,
    () => {
      const stream = createAssistantMessageEventStream();
      const message = responses.shift()!;
      stream.push({
        type: "done",
        reason: message.stopReason as "toolUse" | "stop",
        message,
      });
      return stream;
    },
  );
  const results = await loop.result();
  assert.equal(session.generation, 3);
  assert.deepEqual(prepared, ["write", "read"]);
  assert.deepEqual(
    executed,
    ["script", "in-flight", "read"],
    JSON.stringify(results),
  );
  assert.ok(
    results.some(
      (m) =>
        m.role === "toolResult" &&
        m.toolCallId === "write" &&
        m.isError &&
        JSON.stringify(m.content).includes("revoked"),
    ),
  );
  assert.equal(running?.aborted, true);
  assert.equal(sandbox?.aborted, false);
  stop.abort();
  assert.equal(sandbox?.aborted, true);
  await assert.rejects(tools[2]!.execute("prepared", {}), /revoked/);
  await assert.rejects(tools[0]!.execute("nested", {}), /revoked/);
});

test("abandoned trial evidence stays cumulative after call cleanup", () => {
  const session = createExecutionAuthority();
  for (let i = 0; i < 100; i++) {
    session.trackCall("trial", "trial");
    session.unknownCall("trial");
    session.endCall("trial", "failed");
  }
  const receipt = session.buildQuiescenceReceipt();
  assert.equal(receipt.running, 0);
  assert.equal(receipt.unknown, 100);
  assert.equal(session.pendingEffectCount, 0);
  assert.equal(receipt.failed, 0);
});

test("empty revocation ignores history and lost effects never imply settlement", () => {
  const authority = createExecutionAuthority();
  const revisions: number[] = [];
  authority.subscribe(() => {
    throw new Error("broken observer");
  });
  authority.subscribe((state) => revisions.push(state.revision));
  const effect = authority.registerEffect("apply");
  authority.settleEffect(effect, "completed");
  const before = authority.snapshot();
  authority.settleEffect(effect, "cancelled");
  assert.equal(authority.pauseWrites().state, "revoked");
  assert.equal(authority.snapshot().quiescence, "revoked");
  assert.equal(before.paused, false);
  authority.resumeWrites();
  authority.trackCall("lost", "parent_tool");
  authority.unknownCall("lost");
  authority.endCall("lost", "completed");
  assert.equal(authority.pendingEffectCount, 0);
  assert.equal(authority.pauseWrites().state, "unknown");
  assert.equal(authority.resumeWrites().unknown, 1);
  assert.deepEqual(revisions, [2, 3, 4, 5, 6, 7, 8, 9]);
});

for (const native of [true, false])
  test(native
    ? "running Pi sandbox drains a paused write, reads, rejects stale dispatch and stops on session abort"
    : "a running non-builtin codemode is itself revoked by Pause", {
    timeout: 15000,
  }, async (t) => {
    const started = Promise.withResolvers<AbortSignal>();
    const paused = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const inspected = Promise.withResolvers<string>();
    const stale = Promise.withResolvers<void>();
    const executions: string[] = [];
    let api!: ExtensionAPI;
    let settled: string | undefined;
    let ended = false;
    let failed = false;
    const probe = (pi: ExtensionAPI) => {
      api = pi;
      const name = native ? "write" : "codemode";
      pi.registerTool({
        name,
        label: name,
        description: "Hold a controlled effect until released",
        parameters: Type.Object(
          native
            ? { path: Type.String(), content: Type.String() }
            : { code: Type.String() },
        ),
        async execute(id, _params, signal) {
          executions.push(id);
          assert.ok(signal);
          started.resolve(signal);
          await release.promise;
          signal.throwIfAborted();
          return { content: [], details: {} };
        },
      });
      pi.on("tool_call", async (e) => {
        if (e.toolName === "read" && e.input.path === "gate")
          await paused.promise;
      });
      pi.on("tool_result", (e) => {
        if (
          e.toolName !== "read" ||
          e.parentToolCallId !== "script" ||
          e.isError
        )
          return;
        if (e.input.path === "during")
          inspected.resolve(JSON.stringify(e.content));
        if (e.input.path === "blocked") stale.resolve();
      });
      pi.on("tool_execution_end", (e) => {
        if (e.toolCallId === "script") {
          ended = true;
          failed = e.isError;
        }
        if (
          e.toolName === "write" &&
          e.parentToolCallId === "script" &&
          e.toolCallId === executions[0]
        ) {
          const owner = sessionAuthority(pi.events)!;
          settled = owner.snapshot().quiescence;
          owner.resumeWrites();
        }
      });
    };
    const { session, provider, cwd } = await piSession(
      t,
      [subagents, planMode, probe],
      ["agent", "codemode", "read", "write"],
      native,
    );
    fs.writeFileSync(path.join(cwd, "gate"), "ready");
    fs.writeFileSync(path.join(cwd, "during"), "still readable");
    fs.writeFileSync(path.join(cwd, "blocked"), "confirmed");
    const owner = sessionAuthority(api.events)!;
    const code = `
    const pending=tools.write({path:"first",content:"pending"}).catch(()=>{});
    await tools.read({path:"gate"});
    await tools.read({path:"during"});
    await pending;
    try { await tools.write({path:"late",content:"stale"}); }
    catch(error) {
      if(!String(error).includes("generation 3")) throw error;
      await tools.read({path:"blocked"});
      while(true){}
    }`;
    provider.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("codemode", { code }, { id: "script" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done"),
    ]);
    const running = session.prompt("run");
    const premature = running.then(() => {
      throw Error(
        "Script ended before reaching the expected checkpoint: " +
          JSON.stringify(session.messages),
      );
    });
    try {
      const signal = await Promise.race([started.promise, premature]);
      assert.equal(signal.aborted, false);
      assert.equal(owner.generation, 1);
      const receipt = owner.pauseWrites();
      assert.equal(receipt.generation, 2);
      assert.equal(receipt.state, "draining");
      assert.equal(receipt.running, 1);
      assert.equal(signal.aborted, true);
      paused.resolve();
      if (native) {
        assert.match(
          await Promise.race([inspected.promise, premature]),
          /still readable/,
        );
        assert.equal(owner.snapshot().quiescence, "draining");
      }
      release.resolve();
      if (native) {
        await Promise.race([stale.promise, premature]);
        assert.equal(settled, "quiescent");
        assert.equal(owner.generation, 3);
        assert.equal(owner.snapshot().counts.blocked, 1);
        assert.equal(executions.length, 1);
        assert.equal(ended, false);
        await session.abort();
      }
      await running;
      assert.equal(ended, true);
      assert.equal(failed, true);
      assert.equal(owner.snapshot().counts.running, 0);
    } finally {
      paused.resolve();
      release.resolve();
      await session.abort();
      await running;
    }
  });
