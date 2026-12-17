import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  type AssistantMessage,
  createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import type {
  AgentSession,
  CreateAgentSessionOptions,
  ExtensionContext,
  ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import {
  createSyntheticSourceInfo,
  createAgentSession,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { Effect, Layer, ManagedRuntime, Stream } from "effect";
import { ChildExecutionAdmission } from "../../../extensions/shared/child-execution-admission.ts";
import { createExecutionAuthority } from "../../../extensions/shared/execution-authority.ts";
import type {
  SubagentBackend,
  SubagentCleanupReceipt,
  SubagentSession,
} from "../../../extensions/subagents/src/backend.ts";
import { BackendRegistry } from "../../../extensions/subagents/src/backend.ts";
import {
  makePiBackend,
  type PiAgentSessionFactory,
} from "../../../extensions/subagents/src/backends/pi.ts";
import type {
  BackendName,
  SpawnTask,
  SubagentEvent,
} from "../../../extensions/subagents/src/domain.ts";
import {
  makeSubagentManagerLayer,
  SubagentManager,
} from "../../../extensions/subagents/src/manager.ts";
import { toolExecutionContext } from "../../support/extension-tool-context.ts";
import {
  createPiAgentSessionHarness,
  type PiAgentSessionHarness,
  type PiAgentSessionHarnessOptions,
} from "../../support/pi-agent-session-harness.ts";

const FIXTURE_MODEL = {
  provider: "fixture",
  id: "fixture-model",
  name: "Fixture Model",
  api: "openai-completions",
  baseUrl: "http://127.0.0.1:1",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8_192,
  maxTokens: 1_024,
};

const MODEL_REGISTRY = {
  find: (provider: string, id: string) =>
    provider === FIXTURE_MODEL.provider && id === FIXTURE_MODEL.id
      ? FIXTURE_MODEL
      : undefined,
  getAll: () => [FIXTURE_MODEL],
} as unknown as ModelRegistry;

type SessionCreationOptions = NonNullable<CreateAgentSessionOptions>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = 2_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(predicate(), `timed out waiting for ${label}`);
}

function task(prompt: string, overrides: Partial<SpawnTask> = {}): SpawnTask {
  return {
    prompt,
    title: "lifecycle fixture",
    cwd: process.cwd(),
    model: `${FIXTURE_MODEL.provider}/${FIXTURE_MODEL.id}`,
    reasoningEffort: "high",
    tools: ["read", "agent"],
    parent: {
      parentCwd: process.cwd(),
      projectTrusted: false,
      inheritedModel: {
        provider: FIXTURE_MODEL.provider,
        id: FIXTURE_MODEL.id,
      },
      inheritedThinkingLevel: "medium",
      modelRegistry: MODEL_REGISTRY,
    },
    ...overrides,
  };
}

function harnessFactory(
  configure: (
    options: SessionCreationOptions,
    index: number,
  ) => PiAgentSessionHarnessOptions = () => ({}),
) {
  const creations: SessionCreationOptions[] = [];
  const harnesses: PiAgentSessionHarness[] = [];
  const factory: PiAgentSessionFactory = async (options) => {
    assert.ok(options);
    const index = creations.length;
    creations.push(options);
    const harness = createPiAgentSessionHarness({
      model: options.model,
      activeTools: options.tools,
      ...configure(options, index),
    });
    harnesses.push(harness);
    return { session: harness.session };
  };
  return { factory, creations, harnesses };
}

function createManagerRuntime(
  backend: SubagentBackend,
  admission?: ChildExecutionAdmission,
) {
  const registry = Layer.succeed(
    BackendRegistry,
    new Map<BackendName, SubagentBackend>([["pi", backend]]),
  );
  return ManagedRuntime.make(
    makeSubagentManagerLayer({ admission }).pipe(Layer.provide(registry)),
  );
}

async function spawnDirect(
  backend: SubagentBackend,
  spawnTask: SpawnTask,
  drive: (session: SubagentSession) => void | Promise<void>,
) {
  const events: SubagentEvent[] = [];
  const firstSettlement = deferred<void>();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* backend.spawn(spawnTask);
        yield* Effect.forkScoped(
          Stream.runForEach(session.events, (event) =>
            Effect.sync(() => {
              events.push(event);
              if (event._tag === "RunSettled") firstSettlement.resolve();
            }),
          ),
        );
        yield* Effect.promise(() => Promise.resolve(drive(session)));
        yield* Effect.promise(() => firstSettlement.promise);
      }),
    ),
  );
  return events;
}

test("the production Pi adapter bridges startup, first response, tools, usage, and one settlement", async () => {
  const fixtures = harnessFactory();
  const backend = makePiBackend({
    sessionFactory: fixtures.factory,
    shutdownTimeoutMs: 50,
  });

  const events = await spawnDirect(
    backend,
    task("inspect the repository"),
    () => {
      const harness = fixtures.harnesses[0];
      assert.ok(harness);
      harness.setStreaming(true);
      harness.emit({ type: "agent_start" });
      harness.emitUser("inspect the repository");
      harness.emitTextDelta("Looking");
      harness.emit({
        type: "tool_execution_start",
        toolCallId: "tool-1",
        toolName: "read",
        args: { path: "README.md" },
      });
      harness.emit({
        type: "tool_execution_update",
        toolCallId: "tool-1",
        toolName: "read",
        args: { path: "README.md" },
        partialResult: { content: [{ type: "text", text: "partial\nrest" }] },
      });
      harness.emit({
        type: "tool_execution_end",
        toolCallId: "tool-1",
        toolName: "read",
        result: { content: [{ type: "text", text: "complete\nrest" }] },
        isError: false,
      });
      harness.setContextUsage({ tokens: 321, contextWindow: 8_192 });
      harness.emitAssistant("Repository inspected");
      harness.setStreaming(false);
      harness.emit({ type: "agent_settled", ...{ aborted: false } });
      harness.resolvePrompt();
      harness.emit({ type: "agent_settled", ...{ aborted: false } });
    },
  );

  const creation = fixtures.creations[0];
  const harness = fixtures.harnesses[0];
  assert.ok(creation);
  assert.ok(harness);
  assert.equal(creation.cwd, process.cwd());
  assert.equal(creation.model, FIXTURE_MODEL);
  assert.equal(creation.thinkingLevel, "high");
  assert.deepEqual(creation.tools, ["read"]);
  assert.ok(creation.excludeTools?.includes("agent"));
  assert.ok(creation.resourceLoader);
  assert.ok(creation.settingsManager);
  assert.ok(creation.sessionManager);
  assert.deepEqual(harness.activeTools(), ["read"]);
  assert.deepEqual(harness.calls.bindings, [{ mode: "print" }]);
  assert.deepEqual(harness.calls.prompts, ["inspect the repository"]);
  assert.deepEqual(harness.calls.sessionNames, ["subagent: lifecycle fixture"]);

  assert.ok(events.some((event) => event._tag === "AssistantDelta"));
  assert.ok(events.some((event) => event._tag === "ToolStart"));
  assert.ok(events.some((event) => event._tag === "ToolUpdate"));
  assert.ok(events.some((event) => event._tag === "ToolEnd"));
  assert.ok(
    events.some(
      (event) =>
        event._tag === "UsageChanged" &&
        event.tokens === 321 &&
        event.contextWindow === 8_192,
    ),
  );
  assert.ok(
    events.some(
      (event) =>
        event._tag === "MetaChanged" &&
        event.meta.modelLabel === "fixture/fixture-model",
    ),
  );
  assert.deepEqual(
    events
      .filter((event) => event._tag === "RunSettled")
      .map((event) => event.outcome),
    [{ _tag: "Completed", finalText: "Repository inspected" }],
  );
  assert.equal(harness.calls.clearQueues, 1);
  assert.equal(harness.calls.aborts, 1);
  assert.equal(harness.calls.disposals, 1);
});

test("real Pi codemode nested events retain arguments through the backend and manager", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "openpi-nested-backend-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, "known.txt"), "# file content\n");
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(cwd, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerProvider("fixture", {
    apiKey: "fixture",
    api: "openai-completions",
    baseUrl: FIXTURE_MODEL.baseUrl,
  });
  let nativeSession: AgentSession | undefined;
  const backend = makePiBackend({
    sessionFactory: async (options) => {
      const created = await createAgentSession({
        ...options,
        modelRuntime,
        sessionManager: SessionManager.inMemory(cwd),
      });
      nativeSession = created.session;
      let requested = false;
      created.session.agent.streamFunction = () => {
        const stream = createAssistantMessageEventStream();
        const message: AssistantMessage = {
          role: "assistant",
          api: "openai-completions",
          provider: "fixture",
          model: FIXTURE_MODEL.id,
          content: requested
            ? [{ type: "text", text: "done" }]
            : [
                {
                  type: "toolCall",
                  id: "native-wrapper",
                  name: "codemode",
                  arguments: {
                    code: "text(await Promise.allSettled([tools.read({path:'known.txt'}), tools.bash({command:'printf \\\"200 7867\\\"'}), tools.read({path:'missing.txt'})]));",
                  },
                },
              ],
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason: requested ? "stop" : "toolUse",
          timestamp: Date.now(),
        };
        requested = true;
        stream.push({
          type: "done",
          reason: message.stopReason as "stop" | "toolUse",
          message,
        });
        stream.end();
        return stream;
      };
      return created;
    },
  });
  const runtime = createManagerRuntime(backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const spawned = await runtime.runPromise(
      manager.spawn(
        "pi",
        task("inspect using codemode", {
          cwd,
          tools: ["read", "bash", "codemode"],
        }),
      ),
    );
    await runtime.runPromise(manager.waitFor([spawned.id]));
    const snapshot = manager.view.get(spawned.id)!;
    assert.equal(
      snapshot.outcome,
      "completed",
      snapshot.errorText ?? "Child did not complete",
    );
    const nested = snapshot.transcript.flatMap((item) =>
      item.kind === "toolResult" && item.parentToolCallId === "native-wrapper"
        ? [item]
        : [],
    );
    assert.equal(nested.length, 3);
    assert.deepEqual(nested.map((item) => item.name).sort(), [
      "bash",
      "read",
      "read",
    ]);
    const nativeResult = nativeSession?.messages.find(
      (message) =>
        message.role === "toolResult" &&
        message.toolCallId === "native-wrapper",
    );
    assert.ok(nativeResult?.role === "toolResult");
    assert.deepEqual(
      nested.map((item) => item.toolId).sort(),
      nativeResult.nestedCalls?.calls.map((call) => call.id).sort(),
    );
    for (const item of nested) {
      assert.ok(item.kind === "toolResult");
      assert.equal(item.argsTruncated, false);
      const args = JSON.parse(item.argsPreview!);
      assert.deepEqual(item.evidenceArguments, args);
      if (args.path === "known.txt")
        assert.match(item.outputPreview!, /# file content/);
      if (args.path === "missing.txt") assert.equal(item.isError, true);
      if (args.command) assert.equal(item.outputPreview, "200 7867");
    }
  } finally {
    await runtime.dispose();
  }
});

test("native aborted settlement interrupts a child without an aborted assistant message", async () => {
  for (const previousResult of [undefined, "stop", "error"] as const) {
    const fixtures = harnessFactory();
    const backend = makePiBackend({
      sessionFactory: fixtures.factory,
      shutdownTimeoutMs: 50,
    });
    const events = await spawnDirect(
      backend,
      task("run until interrupted"),
      () => {
        const harness = fixtures.harnesses[0]!;
        harness.emit({ type: "agent_start" });
        if (previousResult)
          harness.emitAssistant("partial result", {
            stopReason: previousResult,
          });
        harness.emit({ type: "agent_settled", ...{ aborted: true } });
        harness.resolvePrompt();
      },
    );
    assert.deepEqual(
      events
        .filter((event) => event._tag === "RunSettled")
        .map((event) => event.outcome),
      [
        {
          _tag: "Interrupted",
          partialText: previousResult ? "partial result" : undefined,
        },
      ],
    );
  }
});

test("a direct subagent validates, persists, and delivers structured output", async () => {
  const agentDir = await mkdtemp(
    path.join(tmpdir(), "openpi-structured-child-"),
  );
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const fixtures = harnessFactory();
    const backend = makePiBackend({
      sessionFactory: fixtures.factory,
      shutdownTimeoutMs: 50,
    });
    const events = await spawnDirect(
      backend,
      task("return a verdict", {
        outputSchema: {
          type: "object",
          properties: { verdict: { type: "string" } },
          required: ["verdict"],
          additionalProperties: false,
        },
      }),
      async () => {
        const creation = fixtures.creations[0];
        const harness = fixtures.harnesses[0];
        assert.ok(creation);
        assert.ok(harness);
        assert.deepEqual(creation.tools, ["read", "structured_output"]);
        assert.equal(creation.customTools?.length, 1);
        await creation.customTools?.[0]?.execute(
          "structured",
          { verdict: "pass" },
          undefined,
          undefined,
          toolExecutionContext({} as ExtensionContext),
        );
        harness.setStreaming(true);
        harness.emit({ type: "agent_start" });
        harness.emitAssistant("");
        harness.setStreaming(false);
        harness.emit({ type: "agent_settled", ...{ aborted: false } });
        harness.resolvePrompt();
      },
    );
    const settled = events.find((event) => event._tag === "RunSettled");
    assert.equal(settled?._tag, "RunSettled");
    if (settled?._tag !== "RunSettled") return;
    assert.equal(settled.outcome._tag, "Completed");
    if (settled.outcome._tag !== "Completed") return;
    assert.deepEqual(settled.outcome.structuredResult?.value, {
      verdict: "pass",
    });
    const artifactPath = settled.outcome.structuredResult?.artifactPath;
    assert.ok(artifactPath);
    assert.equal(await readFile(artifactPath, "utf8"), '{"verdict":"pass"}');
    assert.equal(settled.evidence?.structured.status, "saved");
    // A content-address collision is a real persistence failure, not an
    // execution failure. No additional model call is involved in this fixture.
    await writeFile(artifactPath, "collision");
    const failedSave = await spawnDirect(
      backend,
      task("return a verdict", { outputSchema: { type: "object" } }),
      async () => {
        const next = fixtures.harnesses[1];
        await fixtures.creations[1]?.customTools?.[0]?.execute(
          "structured",
          { verdict: "pass" },
          undefined,
          undefined,
          toolExecutionContext({} as ExtensionContext),
        );
        next.emit({ type: "agent_start" });
        next.emitAssistant("done");
        next.emit({ type: "agent_settled", ...{ aborted: false } });
        next.resolvePrompt();
      },
    );
    const storageFailure = failedSave.find(
      (event) => event._tag === "RunSettled",
    );
    assert.equal(storageFailure?._tag, "RunSettled");
    if (storageFailure?._tag === "RunSettled") {
      assert.equal(storageFailure.outcome._tag, "Completed");
      assert.equal(storageFailure.evidence?.structured.status, "failed");
      assert.equal(storageFailure.evidence?.structured.path, undefined);
    }
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("a direct structured subagent fails when it never submits", async () => {
  const fixtures = harnessFactory();
  const backend = makePiBackend({
    sessionFactory: fixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const events = await spawnDirect(
    backend,
    task("forget structured output", {
      outputSchema: { type: "object", additionalProperties: true },
    }),
    () => {
      const harness = fixtures.harnesses[0];
      assert.ok(harness);
      harness.setStreaming(true);
      harness.emit({ type: "agent_start" });
      harness.emitAssistant("plain text only");
      harness.setStreaming(false);
      harness.emit({ type: "agent_settled", ...{ aborted: false } });
      harness.resolvePrompt();
    },
  );
  const settled = events.find((event) => event._tag === "RunSettled");
  assert.equal(settled?._tag, "RunSettled");
  if (settled?._tag !== "RunSettled") return;
  assert.equal(settled.outcome._tag, "Failed");
  if (settled.outcome._tag !== "Failed") return;
  assert.match(settled.outcome.errorText, /without calling structured_output/);
});

test("by-the-way spawns retain native Session history on disk", async () => {
  let persisted: boolean | undefined;
  const fixtures = harnessFactory();
  const backend = makePiBackend({
    sessionFactory: async (options) => {
      persisted = options?.sessionManager?.isPersisted();
      return fixtures.factory(options);
    },
    shutdownTimeoutMs: 50,
  });

  await spawnDirect(
    backend,
    task("a retained aside", { origin: "btw" }),
    () => {
      const harness = fixtures.harnesses[0];
      assert.ok(harness);
      harness.emitAssistant("answer");
      harness.emit({ type: "agent_settled", ...{ aborted: false } });
      harness.resolvePrompt();
    },
  );

  assert.equal(persisted, true);
});

test("prompt rejection wins over an earlier agent_settled event", async () => {
  const prompt = deferred<void>();
  const fixtures = harnessFactory(() => ({
    prompt: () => prompt.promise,
  }));
  const backend = makePiBackend({
    sessionFactory: fixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const runtime = createManagerRuntime(backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const spawned = await runtime.runPromise(
      manager.spawn("pi", task("settled event before prompt rejection")),
    );
    const harness = fixtures.harnesses[0];
    assert.ok(harness);
    harness.setStreaming(true);
    harness.emit({ type: "agent_start" });
    harness.emitAssistant("partial provider output");
    harness.setStreaming(false);
    harness.emit({ type: "agent_settled", ...{ aborted: false } });

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(manager.view.get(spawned.id)?.status, "running");

    prompt.reject(new Error("provider rejected after settlement event"));
    await waitFor(
      () => manager.view.get(spawned.id)?.status === "error",
      "prompt rejection to settle",
    );
    assert.equal(
      manager.view.get(spawned.id)?.errorText,
      "provider rejected after settlement event",
    );
  } finally {
    prompt.resolve();
    await runtime.dispose();
  }
});

test("a prompt that resolves without lifecycle events fails explicitly", async () => {
  const fixtures = harnessFactory(() => ({ prompt: async () => {} }));
  const backend = makePiBackend({
    sessionFactory: fixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const runtime = createManagerRuntime(backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const spawned = await runtime.runPromise(
      manager.spawn("pi", task("extension handled prompt")),
    );
    await waitFor(
      () => manager.view.get(spawned.id)?.status === "error",
      "prompt without lifecycle to fail",
    );
    assert.match(
      manager.view.get(spawned.id)?.errorText ?? "",
      /prompt completed without lifecycle events/i,
    );
    const harness = fixtures.harnesses[0];
    assert.ok(harness);
    harness.setStreaming(true);
    harness.emit({ type: "agent_start" });
    harness.emitAssistant("late lifecycle output");
    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(manager.view.get(spawned.id)?.finalText, "");
  } finally {
    await runtime.dispose();
  }
});

test("a non-quiescent prompt preserves its worktree and exposes cleanup uncertainty", async () => {
  const stuckPreflight = deferred<void>();
  let cleanupCalls = 0;
  const fixtures = harnessFactory(() => ({
    preflight: () => stuckPreflight.promise,
  }));
  const backend = makePiBackend({
    sessionFactory: fixtures.factory,
    shutdownTimeoutMs: 25,
    worktreeCleanup: async () => {
      cleanupCalls++;
      throw new Error("worktree cleanup should not run");
    },
  });
  let cleanupReceipt: (() => SubagentCleanupReceipt | undefined) | undefined;
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* backend.spawn(
          task("stuck preflight worktree", {
            worktree: {
              path: "C:/fixture-worktree",
              branch: "pi/fixture-worktree",
              repoCwd: process.cwd(),
            },
          }),
        );
        cleanupReceipt = session.cleanupReceipt;
      }),
    ),
  );
  assert.equal(cleanupCalls, 0);
  assert.match(cleanupReceipt?.()?.message ?? "", /prompt did not quiesce/i);
  stuckPreflight.resolve();
});

test("streaming send steers while idle send starts a distinct run", async () => {
  const fixtures = harnessFactory();
  const backend = makePiBackend({
    sessionFactory: fixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const runtime = createManagerRuntime(backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const settlements: string[] = [];
    manager.view.setOnSettled((snapshot) =>
      settlements.push(`${snapshot.id}:${snapshot.finalText}`),
    );

    const first = await runtime.runPromise(
      manager.spawn("pi", task("first turn")),
    );
    const harness = fixtures.harnesses[0];
    assert.ok(harness);
    harness.setStreaming(true);
    harness.emit({ type: "agent_start" });
    harness.emitTextDelta("first response");
    harness.emit({ type: "agent_start" }); // provider retry, not another run

    await runtime.runPromise(manager.send(first.id, "steer the active run"));
    assert.deepEqual(harness.calls.steers, ["steer the active run"]);
    assert.deepEqual(harness.calls.prompts, ["first turn"]);

    harness.emitAssistant("first result");
    harness.setStreaming(false);
    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    harness.resolvePrompt();
    await runtime.runPromise(manager.waitFor([first.id]));
    assert.equal(manager.view.get(first.id)?.finalText, "first result");
    assert.equal(manager.view.get(first.id)?.runGeneration, 1);
    assert.equal(manager.view.get(first.id)?.evidence?.generation, 1);
    assert.equal(manager.view.get(first.id)?.evidence?.sealed, true);

    await runtime.runPromise(manager.send(first.id, "second turn"));
    assert.deepEqual(harness.calls.prompts, ["first turn", "second turn"]);
    harness.setStreaming(true);
    harness.emit({ type: "agent_start" });
    harness.emitTextDelta("second response");
    harness.emitAssistant("second result");
    harness.setStreaming(false);
    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    harness.resolvePrompt();
    await runtime.runPromise(manager.waitFor([first.id]));

    const afterRestart = manager.view.get(first.id);
    assert.equal(afterRestart?.status, "done");
    assert.equal(afterRestart?.finalText, "second result");
    assert.equal(afterRestart?.runGeneration, 2);
    assert.equal(afterRestart?.evidence?.generation, 2);
    assert.equal(afterRestart?.evidence?.sealed, true);
    assert.equal(settlements.length, 2);
    assert.deepEqual(
      settlements.map((entry) => entry.split(":", 1)[0]),
      [first.id, first.id],
    );

    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(settlements.length, 2);
  } finally {
    await runtime.dispose();
  }
});

test("cancelled active run restarts only after the old prompt is quiescent", async () => {
  const transcript = SessionManager.inMemory();
  const charges: number[] = [];
  const spawnTask = task("cancelled turn");
  const fixtures = harnessFactory();
  const backend = makePiBackend({
    sessionFactory: async (options) => {
      const result = await fixtures.factory(options);
      Object.assign(result.session, { sessionManager: transcript });
      return result;
    },
    shutdownTimeoutMs: 50,
  });
  const runtime = createManagerRuntime(backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    let settlements = 0;
    manager.view.setOnSettled(() => settlements++);

    const spawned = await runtime.runPromise(
      manager.spawn("pi", {
        ...spawnTask,
        parent: {
          ...spawnTask.parent,
          writeUsage: ({ usage }) => {
            charges.push(usage.input);
            return "recorded";
          },
        },
      }),
    );
    const harness = fixtures.harnesses[0];
    assert.ok(harness);
    harness.setStreaming(true);
    harness.emit({ type: "agent_start" });

    const cancellation = runtime.runPromise(manager.cancel([spawned.id]));
    await waitFor(() => harness.calls.aborts === 1, "active run abort");
    const partial = harness.emitAssistant("", { stopReason: "aborted" });
    transcript.appendMessage({
      ...partial,
      usage: { ...partial.usage, input: 13, totalTokens: 13 },
    });
    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    harness.resolvePrompt();
    const report = await cancellation;
    assert.equal(report[0]?.cancelled, true);
    assert.equal(settlements, 1);

    assert.deepEqual(charges, [13]);
    await runtime.runPromise(manager.send(spawned.id, "restarted turn"));
    assert.deepEqual(harness.calls.prompts, [
      "cancelled turn",
      "restarted turn",
    ]);
    await waitFor(
      () => manager.view.get(spawned.id)?.status === "running",
      "restarted run to reach the manager",
    );
    assert.equal(manager.view.get(spawned.id)?.status, "running");
    assert.equal(manager.view.get(spawned.id)?.finalText, "");
    assert.equal(settlements, 1);

    harness.setStreaming(true);
    harness.emit({ type: "agent_start" });
    const answer = harness.emitAssistant("fresh restarted result");
    transcript.appendMessage({
      ...answer,
      usage: { ...answer.usage, input: 7, totalTokens: 7 },
    });
    harness.setStreaming(false);
    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    harness.resolvePrompt();
    await runtime.runPromise(manager.waitFor([spawned.id]));
    assert.equal(manager.view.get(spawned.id)?.status, "done");
    assert.equal(
      manager.view.get(spawned.id)?.finalText,
      "fresh restarted result",
    );
    assert.deepEqual(charges, [13, 7]);
    assert.equal(settlements, 2);
  } finally {
    await runtime.dispose();
  }
});

test("preflight cancellation stays single-flight until the exact prompt settles", async () => {
  const firstPrompt = deferred<void>();
  const secondPrompt = deferred<void>();
  let promptIndex = 0;
  let concurrentPrompts = 0;
  let maxConcurrentPrompts = 0;
  const fixtures = harnessFactory(() => ({
    prompt: async () => {
      const index = promptIndex++;
      concurrentPrompts++;
      maxConcurrentPrompts = Math.max(maxConcurrentPrompts, concurrentPrompts);
      try {
        await (index === 0 ? firstPrompt.promise : secondPrompt.promise);
      } finally {
        concurrentPrompts--;
      }
    },
  }));
  const backend = makePiBackend({
    sessionFactory: fixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const runtime = createManagerRuntime(backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    let settlements = 0;
    manager.view.setOnSettled(() => settlements++);

    const spawned = await runtime.runPromise(
      manager.spawn("pi", task("cancel during preflight")),
    );
    const harness = fixtures.harnesses[0];
    assert.ok(harness);
    assert.deepEqual(harness.calls.prompts, ["cancel during preflight"]);
    await assert.rejects(
      runtime.runPromise(
        manager.send(spawned.id, "must not overlap preflight"),
      ),
      /prompt is still starting/,
    );
    assert.deepEqual(harness.calls.prompts, ["cancel during preflight"]);

    let cancelFinished = false;
    const cancellation = runtime
      .runPromise(manager.cancel([spawned.id]))
      .then((result) => {
        cancelFinished = true;
        return result;
      });
    await waitFor(() => harness.calls.aborts === 1, "initial preflight abort");
    await assert.rejects(
      runtime.runPromise(manager.send(spawned.id, "must not overlap cancel")),
      /cancellation is still in progress/,
    );
    assert.deepEqual(harness.calls.prompts, ["cancel during preflight"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(cancelFinished, false);
    assert.equal(settlements, 0);

    // A cancelled Pi preflight can resume after abort() returned, then enter
    // the agent lifecycle. These events still belong to prompt #1.
    harness.setStreaming(true);
    harness.emit({ type: "agent_start" });
    await waitFor(
      () => harness.calls.aborts === 2,
      "late preflight agent_start to be aborted again",
    );
    harness.emitTextDelta("stale delta");
    harness.emit({
      type: "tool_execution_start",
      toolCallId: "stale-tool",
      toolName: "read",
      args: { path: "stale.txt" },
    });
    harness.emitAssistant("stale cancelled result");
    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(cancelFinished, false);
    assert.equal(settlements, 0);

    firstPrompt.resolve();
    const report = await cancellation;
    assert.equal(report[0]?.cancelled, true);
    assert.equal(settlements, 1);
    assert.equal(manager.view.get(spawned.id)?.finalText, "");
    assert.equal(manager.view.get(spawned.id)?.transcript.length, 0);

    await runtime.runPromise(manager.send(spawned.id, "fresh restart"));
    assert.deepEqual(harness.calls.prompts, [
      "cancel during preflight",
      "fresh restart",
    ]);
    assert.equal(maxConcurrentPrompts, 1);

    harness.setStreaming(true);
    harness.emit({ type: "agent_start" });
    harness.emitTextDelta("fresh delta");
    harness.emitAssistant("fresh result");
    harness.setStreaming(false);
    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    secondPrompt.resolve();
    await runtime.runPromise(manager.waitFor([spawned.id]));

    const restarted = manager.view.get(spawned.id);
    assert.equal(restarted?.status, "done");
    assert.equal(restarted?.finalText, "fresh result");
    assert.equal(settlements, 2);
    assert.equal(
      restarted?.transcript.some((item) =>
        JSON.stringify(item).includes("stale"),
      ),
      false,
    );
  } finally {
    firstPrompt.resolve();
    secondPrompt.resolve();
    await runtime.dispose();
  }
});

test("settled restart waits for the previous prompt Promise microtask boundary", async () => {
  const firstPrompt = deferred<void>();
  const secondPrompt = deferred<void>();
  let promptIndex = 0;
  let concurrentPrompts = 0;
  let maxConcurrentPrompts = 0;
  const fixtures = harnessFactory(() => ({
    prompt: async () => {
      const index = promptIndex++;
      concurrentPrompts++;
      maxConcurrentPrompts = Math.max(maxConcurrentPrompts, concurrentPrompts);
      try {
        await (index === 0 ? firstPrompt.promise : secondPrompt.promise);
      } finally {
        concurrentPrompts--;
      }
    },
  }));
  const backend = makePiBackend({
    sessionFactory: fixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const runtime = createManagerRuntime(backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const spawned = await runtime.runPromise(
      manager.spawn("pi", task("first prompt")),
    );
    const harness = fixtures.harnesses[0];
    assert.ok(harness);
    harness.setStreaming(true);
    harness.emit({ type: "agent_start" });
    harness.emitAssistant("first result");
    harness.setStreaming(false);
    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(manager.view.get(spawned.id)?.status, "running");

    let restartAccepted = false;
    const restart = runtime
      .runPromise(manager.send(spawned.id, "second prompt"))
      .then(() => {
        restartAccepted = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(restartAccepted, false);
    assert.deepEqual(harness.calls.prompts, ["first prompt"]);

    firstPrompt.resolve();
    await restart;
    assert.deepEqual(harness.calls.prompts, ["first prompt", "second prompt"]);
    assert.equal(maxConcurrentPrompts, 1);

    harness.setStreaming(true);
    harness.emit({ type: "agent_start" });
    harness.emitAssistant("second result");
    harness.setStreaming(false);
    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    secondPrompt.resolve();
    await runtime.runPromise(manager.waitFor([spawned.id]));
    assert.equal(manager.view.get(spawned.id)?.finalText, "second result");
  } finally {
    firstPrompt.resolve();
    secondPrompt.resolve();
    await runtime.dispose();
  }
});

test("cancel invalidates a restart waiting on the previous prompt Promise", async () => {
  const firstPrompt = deferred<void>();
  const secondPrompt = deferred<void>();
  let promptIndex = 0;
  const fixtures = harnessFactory(() => ({
    prompt: () =>
      promptIndex++ === 0 ? firstPrompt.promise : secondPrompt.promise,
  }));
  const backend = makePiBackend({
    sessionFactory: fixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const runtime = createManagerRuntime(backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    let settlements = 0;
    manager.view.setOnSettled(() => settlements++);
    const spawned = await runtime.runPromise(
      manager.spawn("pi", task("completed but prompt still unwinding")),
    );
    const harness = fixtures.harnesses[0];
    assert.ok(harness);
    harness.setStreaming(true);
    harness.emit({ type: "agent_start" });
    harness.emitAssistant("first result");
    harness.setStreaming(false);
    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(manager.view.get(spawned.id)?.status, "running");

    const restart = runtime.runPromise(
      manager.send(spawned.id, "restart that will be cancelled"),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(harness.calls.prompts, [
      "completed but prompt still unwinding",
    ]);

    const cancellation = runtime.runPromise(manager.cancel([spawned.id]));
    await waitFor(
      () => harness.calls.aborts === 1,
      "pending restart cancellation",
    );
    firstPrompt.resolve();
    await restart;
    const report = await cancellation;

    assert.equal(report[0]?.cancelled, true);
    assert.deepEqual(harness.calls.prompts, [
      "completed but prompt still unwinding",
    ]);
    assert.equal(manager.view.get(spawned.id)?.status, "error");
    assert.equal(manager.view.get(spawned.id)?.finalText, "");
    assert.equal(settlements, 1);
  } finally {
    firstPrompt.resolve();
    secondPrompt.resolve();
    await runtime.dispose();
  }
});

test("an aborted send cannot start its deferred restart later", async () => {
  const firstPrompt = deferred<void>();
  const secondPrompt = deferred<void>();
  let promptIndex = 0;
  const fixtures = harnessFactory(() => ({
    prompt: () =>
      promptIndex++ === 0 ? firstPrompt.promise : secondPrompt.promise,
  }));
  const backend = makePiBackend({
    sessionFactory: fixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const runtime = createManagerRuntime(backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const spawned = await runtime.runPromise(
      manager.spawn("pi", task("completed before aborted send")),
    );
    const harness = fixtures.harnesses[0];
    assert.ok(harness);
    harness.setStreaming(true);
    harness.emit({ type: "agent_start" });
    harness.emitAssistant("stable prior result");
    harness.setStreaming(false);
    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(manager.view.get(spawned.id)?.status, "running");

    const controller = new AbortController();
    const send = runtime.runPromise(
      manager.send(spawned.id, "must never start"),
      { signal: controller.signal },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await assert.rejects(send);

    firstPrompt.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(harness.calls.prompts, ["completed before aborted send"]);
    assert.equal(manager.view.get(spawned.id)?.status, "done");
    assert.equal(
      manager.view.get(spawned.id)?.finalText,
      "stable prior result",
    );
  } finally {
    firstPrompt.resolve();
    secondPrompt.resolve();
    await runtime.dispose();
  }
});

test("run-local terminal evidence survives preflight and post-run compaction", async () => {
  const initialMessages = Array.from({ length: 64 }, (_, index) => ({
    role: "user" as const,
    content: `old context ${index}`,
    timestamp: index,
  })) as AgentSession["messages"];
  const fixtures = harnessFactory(() => ({ initialMessages }));
  const backend = makePiBackend({
    sessionFactory: fixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const runtime = createManagerRuntime(backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const spawned = await runtime.runPromise(
      manager.spawn("pi", task("complete after compaction")),
    );
    const harness = fixtures.harnesses[0];
    assert.ok(harness);

    // Pi may replace the entire message array during prompt preflight.
    harness.messages.splice(0, harness.messages.length, {
      role: "user",
      content: "compacted context",
      timestamp: Date.now(),
    });
    harness.setStreaming(true);
    harness.emit({ type: "agent_start" });
    harness.emitAssistant("fresh completed result");
    // Post-run compaction can replace it again before agent_settled.
    harness.messages.splice(0, harness.messages.length);
    harness.setStreaming(false);
    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    harness.resolvePrompt();
    await runtime.runPromise(manager.waitFor([spawned.id]));
    assert.equal(
      manager.view.get(spawned.id)?.finalText,
      "fresh completed result",
    );

    await runtime.runPromise(manager.send(spawned.id, "fail after compaction"));
    harness.setStreaming(true);
    harness.emit({ type: "agent_start" });
    harness.emitAssistant("fresh failed partial", {
      stopReason: "error",
      errorMessage: "fresh provider failure",
    });
    harness.messages.splice(0, harness.messages.length);
    harness.setStreaming(false);
    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    harness.resolvePrompt();
    await runtime.runPromise(manager.waitFor([spawned.id]));
    assert.equal(manager.view.get(spawned.id)?.status, "error");
    assert.equal(
      manager.view.get(spawned.id)?.errorText,
      "fresh provider failure",
    );
    assert.equal(
      manager.view.get(spawned.id)?.finalText,
      "fresh failed partial",
    );

    await runtime.runPromise(
      manager.send(spawned.id, "interrupt after compaction"),
    );
    harness.setStreaming(true);
    harness.emit({ type: "agent_start" });
    harness.emitTextDelta("fresh interrupted partial");
    harness.messages.splice(0, harness.messages.length);
    const cancellation = runtime.runPromise(manager.cancel([spawned.id]));
    await waitFor(() => harness.calls.aborts === 1, "compacted run abort");
    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    harness.resolvePrompt();
    await cancellation;
    assert.equal(manager.view.get(spawned.id)?.status, "error");
    assert.equal(
      manager.view.get(spawned.id)?.finalText,
      "fresh interrupted partial",
    );
  } finally {
    await runtime.dispose();
  }
});

test("cancelled restart preflight never reuses the previous run output", async () => {
  const restartPreflight = deferred<void>();
  let preflightIndex = 0;
  const fixtures = harnessFactory(() => ({
    preflight: () =>
      preflightIndex++ === 0 ? Promise.resolve() : restartPreflight.promise,
  }));
  const backend = makePiBackend({
    sessionFactory: fixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const runtime = createManagerRuntime(backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const spawned = await runtime.runPromise(
      manager.spawn("pi", task("successful first run")),
    );
    const harness = fixtures.harnesses[0];
    assert.ok(harness);
    harness.setStreaming(true);
    harness.emit({ type: "agent_start" });
    harness.emitAssistant("previous successful result");
    harness.setStreaming(false);
    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    harness.resolvePrompt();
    await runtime.runPromise(manager.waitFor([spawned.id]));
    assert.equal(
      manager.view.get(spawned.id)?.finalText,
      "previous successful result",
    );

    await runtime.runPromise(manager.send(spawned.id, "cancel this preflight"));
    await waitFor(
      () => harness.calls.prompts.length === 2,
      "restart preflight to begin",
    );
    const cancellation = runtime.runPromise(manager.cancel([spawned.id]));
    await waitFor(() => harness.calls.aborts === 1, "restart preflight abort");
    restartPreflight.resolve();
    const report = await cancellation;

    assert.equal(report[0]?.cancelled, true);
    assert.equal(manager.view.get(spawned.id)?.status, "error");
    assert.equal(manager.view.get(spawned.id)?.finalText, "");
  } finally {
    restartPreflight.resolve();
    await runtime.dispose();
  }
});

test("a preflight that ignores abort is force-closed without reopening the session", async () => {
  const stuckPreflight = deferred<void>();
  let providerRuns = 0;
  let cleanupCalls = 0;
  const fixtures = harnessFactory((_options, index) =>
    index === 0
      ? {
          preflight: () => stuckPreflight.promise,
          prompt: async () => {
            providerRuns++;
          },
        }
      : {},
  );
  const backend = makePiBackend({
    sessionFactory: fixtures.factory,
    shutdownTimeoutMs: 50,
    worktreeCleanup: async () => {
      cleanupCalls++;
      throw new Error("unsafe worktree cleanup should not run");
    },
  });
  const runtime = createManagerRuntime(backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const spawned = await runtime.runPromise(
      manager.spawn(
        "pi",
        task("never-ending preflight", {
          worktree: {
            path: "C:/fixture-worktree",
            branch: "pi/fixture-worktree",
            repoCwd: process.cwd(),
          },
        }),
      ),
    );
    const startedAt = Date.now();
    const report = await runtime.runPromise(manager.cancel([spawned.id]));
    assert.ok(Date.now() - startedAt >= 4_500);
    assert.equal(report[0]?.cancelled, true);
    assert.match(
      manager.view.get(spawned.id)?.errorText ?? "",
      /Abort deadline exceeded/,
    );
    assert.match(
      manager.view.get(spawned.id)?.errorText ?? "",
      /worktree cleanup skipped; checkout preserved at C:\/fixture-worktree/,
    );
    assert.equal(cleanupCalls, 0);
    await waitFor(
      () => fixtures.harnesses[0]?.calls.disposals === 1,
      "stuck preflight session disposal",
    );
    await assert.rejects(
      runtime.runPromise(manager.send(spawned.id, "must stay closed")),
      /session is closed/,
    );
    assert.deepEqual(fixtures.harnesses[0]?.calls.prompts, [
      "never-ending preflight",
    ]);
    stuckPreflight.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(providerRuns, 0);

    const fresh = await runtime.runPromise(
      manager.spawn("pi", task("fresh after forced close")),
    );
    assert.equal(fresh.status, "running");
    const freshCancellation = runtime.runPromise(manager.cancel([fresh.id]));
    const freshHarness = fixtures.harnesses[1];
    assert.ok(freshHarness);
    await waitFor(() => freshHarness.calls.aborts === 1, "fresh run abort");
    freshHarness.emit({ type: "agent_settled", ...{ aborted: false } });
    freshHarness.resolvePrompt();
    await freshCancellation;
  } finally {
    stuckPreflight.resolve();
    await runtime.dispose();
  }
});

test("prompt and tool cancellation ignore late completion and free capacity", async () => {
  const latePrompt = deferred<void>();
  const fixtures = harnessFactory((_options, index) =>
    index === 0 ? { prompt: () => latePrompt.promise } : {},
  );
  const backend = makePiBackend({
    sessionFactory: fixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const runtime = createManagerRuntime(backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    let settlements = 0;
    manager.view.setOnSettled(() => settlements++);
    const spawned = await Promise.all(
      [0, 1, 2, 3].map((index) =>
        runtime.runPromise(manager.spawn("pi", task(`cancel ${index}`))),
      ),
    );
    for (const harness of fixtures.harnesses) harness.setStreaming(true);
    for (const harness of fixtures.harnesses.slice(2)) {
      harness.emit({ type: "agent_start" });
      harness.emitTextDelta("tool run started");
      harness.emit({
        type: "tool_execution_start",
        toolCallId: `tool-${fixtures.harnesses.indexOf(harness)}`,
        toolName: "read",
        args: { path: "README.md" },
      });
    }
    await waitFor(
      () =>
        spawned
          .slice(2)
          .every(
            (snapshot) => manager.view.get(snapshot.id)?.liveTools.length === 1,
          ),
      "tool starts to reach the manager",
    );

    let cancellationFinished = false;
    const cancellation = runtime
      .runPromise(manager.cancel(spawned.map((snapshot) => snapshot.id)))
      .then((result) => {
        cancellationFinished = true;
        return result;
      });
    await waitFor(
      () => fixtures.harnesses.every((harness) => harness.calls.aborts === 1),
      "all prompt and tool aborts",
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(cancellationFinished, false);
    latePrompt.reject(new Error("late prompt rejection"));
    for (const harness of fixtures.harnesses.slice(1)) {
      harness.emit({ type: "agent_settled", ...{ aborted: false } });
      harness.resolvePrompt();
    }
    const report = await cancellation;
    assert.ok(report.every((result) => result.cancelled));
    assert.ok(
      spawned.every(
        (snapshot) =>
          manager.view.get(snapshot.id)?.errorText === "Run was aborted",
      ),
    );
    assert.equal(settlements, 4);

    const promptHarness = fixtures.harnesses[0];
    const toolHarness = fixtures.harnesses[2];
    assert.ok(promptHarness);
    assert.ok(toolHarness);
    promptHarness.emit({ type: "agent_start" });
    promptHarness.emitAssistant("late prompt completion");
    promptHarness.emit({ type: "agent_settled", ...{ aborted: false } });
    toolHarness.emit({
      type: "tool_execution_end",
      toolCallId: "tool-2",
      toolName: "read",
      result: { content: [{ type: "text", text: "late tool result" }] },
      isError: false,
    });
    toolHarness.emitAssistant("late tool completion");
    toolHarness.emit({ type: "agent_settled", ...{ aborted: false } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(settlements, 4);
    assert.equal(manager.view.get(spawned[0]!.id)?.finalText, "");
    assert.equal(
      manager.view.get(spawned[2]!.id)?.finalText,
      "tool run started",
    );

    const afterCancellation = await runtime.runPromise(
      manager.spawn("pi", task("capacity was released")),
    );
    assert.equal(afterCancellation.status, "running");
    const afterCancellationStop = runtime.runPromise(
      manager.cancel([afterCancellation.id]),
    );
    const afterCancellationHarness = fixtures.harnesses[4];
    assert.ok(afterCancellationHarness);
    await waitFor(
      () => afterCancellationHarness.calls.aborts === 1,
      "replacement run abort",
    );
    afterCancellationHarness.emit({
      type: "agent_settled",
      ...{ aborted: false },
    });
    afterCancellationHarness.resolvePrompt();
    await afterCancellationStop;
  } finally {
    await runtime.dispose();
  }
});

test("quiet provider thinking past 45 seconds remains live and can complete", async (t) => {
  const fixtures = harnessFactory(() => ({}));
  const runtime = createManagerRuntime(
    makePiBackend({ sessionFactory: fixtures.factory }),
  );
  try {
    const manager = await runtime.runPromise(SubagentManager);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const spawned = await runtime.runPromise(
      manager.spawn("pi", task("quiet thinking")),
    );
    const harness = fixtures.harnesses[0];
    assert.ok(harness);
    harness.emit({ type: "agent_start" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(46_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(manager.view.get(spawned.id)?.status, "running");
    assert.equal(harness.calls.aborts, 0);
    t.mock.timers.reset();
    harness.emitAssistant("completed after quiet thinking");
    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    harness.resolvePrompt();
    await runtime.runPromise(manager.waitFor([spawned.id]));
    assert.equal(manager.view.get(spawned.id)?.status, "done");
    assert.equal(
      manager.view.get(spawned.id)?.finalText,
      "completed after quiet thinking",
    );
  } finally {
    t.mock.timers.reset();
    await runtime.dispose();
  }
});

test("adapter scope cleanup is bounded across shutdown timeouts and failures", async (t) => {
  const never = new Promise<void>(() => {});
  const timedOutFixtures = harnessFactory(() => ({
    prompt: async () => {},
    shutdown: () => {
      // Start the clock at the owned cleanup seam, after resource loading.
      // Advancing the configured deadline verifies the bound without a wall-
      // time assertion that also charges unrelated parallel-suite startup.
      t.mock.timers.enable({ apis: ["setTimeout"] });
      setImmediate(() => t.mock.timers.tick(25));
      return never;
    },
  }));
  const timedOutBackend = makePiBackend({
    sessionFactory: timedOutFixtures.factory,
    shutdownTimeoutMs: 25,
  });
  try {
    await Effect.runPromise(
      Effect.scoped(timedOutBackend.spawn(task("timeout cleanup"))),
    );
  } finally {
    t.mock.timers.reset();
  }
  const timedOutHarness = timedOutFixtures.harnesses[0];
  assert.ok(timedOutHarness);
  assert.equal(timedOutHarness.calls.shutdowns, 1);
  assert.equal(timedOutHarness.calls.disposals, 1);

  const failedFixtures = harnessFactory(() => ({
    prompt: async () => {},
    shutdown: async () => {
      throw new Error("shutdown fixture failed");
    },
    dispose: () => {
      throw new Error("dispose fixture failed");
    },
  }));
  const failedBackend = makePiBackend({
    sessionFactory: failedFixtures.factory,
    shutdownTimeoutMs: 25,
  });
  await Effect.runPromise(
    Effect.scoped(failedBackend.spawn(task("failed cleanup"))),
  );
  const failedHarness = failedFixtures.harnesses[0];
  assert.ok(failedHarness);
  assert.equal(failedHarness.calls.shutdowns, 1);
  assert.equal(failedHarness.calls.disposals, 1);
});

for (const stage of ["factory", "binding"] as const) {
  test(`cancelling during child ${stage} disposes late acquisition exactly once`, async () => {
    const entered = deferred<void>();
    const gate = deferred<void>();
    const harness = createPiAgentSessionHarness({
      model: FIXTURE_MODEL as AgentSession["model"],
      activeTools: ["read"],
      shutdown: async () => {},
      bind:
        stage === "binding"
          ? async () => {
              entered.resolve();
              await gate.promise;
            }
          : undefined,
    });
    const backend = makePiBackend({
      sessionFactory: async () => {
        if (stage === "factory") {
          entered.resolve();
          await gate.promise;
        }
        return { session: harness.session };
      },
      shutdownTimeoutMs: 50,
    });
    const abort = new AbortController();
    const result = Effect.runPromise(
      Effect.scoped(backend.spawn(task("cancel acquisition"))),
      { signal: abort.signal },
    ).catch(() => undefined);
    try {
      await entered.promise;
      abort.abort();
      await result;
      if (stage === "binding") {
        await waitFor(
          () => harness.calls.disposals === 1,
          "cancelled binding cleanup",
        );
      }
      gate.resolve();
      await waitFor(() => harness.calls.disposals === 1, "late child cleanup");
      assert.equal(harness.calls.bindings.length, stage === "factory" ? 0 : 1);
      assert.equal(harness.calls.aborts, 1);
      assert.equal(harness.calls.shutdowns, 1);
      assert.equal(harness.calls.disposals, 1);
      assert.deepEqual(harness.calls.prompts, []);
    } finally {
      abort.abort();
      gate.resolve();
      await result;
    }
  });
}

test("usage events carry session stats as cumulative spend", async () => {
  const stats = () => ({
    sessionFile: undefined,
    sessionId: "fixture-session",
    userMessages: 1,
    assistantMessages: 1,
    toolCalls: 0,
    toolResults: 0,
    totalMessages: 2,
    tokens: {
      input: 1_000,
      output: 250,
      cacheRead: 600,
      cacheWrite: 40,
      total: 1_890,
    },
    cost: 0.042,
  });
  const fixtures = harnessFactory(() => ({ sessionStats: stats }));
  const backend = makePiBackend({
    sessionFactory: fixtures.factory,
    shutdownTimeoutMs: 50,
  });

  const events = await spawnDirect(backend, task("measure spend"), () => {
    const harness = fixtures.harnesses[0];
    assert.ok(harness);
    harness.setStreaming(true);
    harness.emit({ type: "agent_start" });
    harness.emitUser("measure spend");
    harness.emitAssistant("Done");
    harness.setStreaming(false);
    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    harness.resolvePrompt();
  });

  const usage = events.filter((event) => event._tag === "UsageChanged");
  assert.ok(usage.length > 0);
  // Pi SessionStats exposes cost, but OpenPI deliberately does not surface it.
  assert.deepEqual(usage.at(-1)?.spend, {
    input: 1_000,
    output: 250,
    cacheRead: 600,
    cacheWrite: 40,
  });
});

test("a failing getSessionStats omits spend but never fails the run", async () => {
  const fixtures = harnessFactory(() => ({
    sessionStats: () => {
      throw new Error("stats unavailable");
    },
  }));
  const backend = makePiBackend({
    sessionFactory: fixtures.factory,
    shutdownTimeoutMs: 50,
  });

  const events = await spawnDirect(backend, task("measure spend"), () => {
    const harness = fixtures.harnesses[0];
    assert.ok(harness);
    harness.setStreaming(true);
    harness.emit({ type: "agent_start" });
    harness.emitUser("measure spend");
    harness.emitAssistant("Done");
    harness.setStreaming(false);
    harness.emit({ type: "agent_settled", ...{ aborted: false } });
    harness.resolvePrompt();
  });

  assert.ok(
    events.every(
      (event) => event._tag !== "UsageChanged" || event.spend === undefined,
    ),
  );
  assert.deepEqual(
    events
      .filter((event) => event._tag === "RunSettled")
      .map((event) => event.outcome),
    [{ _tag: "Completed", finalText: "Done" }],
  );
});

test("unrecovered length truncation settles as Failed with partialText while recovered truncation completes", async () => {
  const unrecoveredFixtures = harnessFactory(() => ({}));
  const unrecoveredBackend = makePiBackend({
    sessionFactory: unrecoveredFixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const unrecoveredEvents = await spawnDirect(
    unrecoveredBackend,
    task("truncated output"),
    () => {
      const harness = unrecoveredFixtures.harnesses[0];
      assert.ok(harness);
      harness.setStreaming(true);
      harness.emit({ type: "agent_start" });
      harness.emitUser("truncated output");
      harness.emitAssistant("Halfway through the analysis...", {
        stopReason: "length",
      });
      harness.setStreaming(false);
      harness.emit({ type: "agent_settled", ...{ aborted: false } });
      harness.resolvePrompt();
    },
  );
  assert.deepEqual(
    unrecoveredEvents
      .filter((event) => event._tag === "RunSettled")
      .map((event) => event.outcome),
    [
      {
        _tag: "Failed",
        errorText:
          "Agent response was truncated at the model output token limit before completing.",
        partialText: "Halfway through the analysis...",
      },
    ],
  );

  const recoveredFixtures = harnessFactory(() => ({}));
  const recoveredBackend = makePiBackend({
    sessionFactory: recoveredFixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const recoveredEvents = await spawnDirect(
    recoveredBackend,
    task("recovered output"),
    () => {
      const harness = recoveredFixtures.harnesses[0];
      assert.ok(harness);
      harness.setStreaming(true);
      harness.emit({ type: "agent_start" });
      harness.emitUser("recovered output");
      harness.emitAssistant("cut off", { stopReason: "length" });
      harness.emitAssistant("Complete final report", { stopReason: "stop" });
      harness.setStreaming(false);
      harness.emit({ type: "agent_settled", ...{ aborted: false } });
      harness.resolvePrompt();
    },
  );
  assert.deepEqual(
    recoveredEvents
      .filter((event) => event._tag === "RunSettled")
      .map((event) => event.outcome),
    [{ _tag: "Completed", finalText: "Complete final report" }],
  );
});

test("runtime maxTurns and timeoutMs budgets abort runaway children and preserve partial findings", async () => {
  // 1. Reaching maxTurns with stopReason=toolUse aborts and reports budget exhaustion + partialText.
  const turnFixtures = harnessFactory(() => ({}));
  const turnBackend = makePiBackend({
    sessionFactory: turnFixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const turnEvents = await spawnDirect(
    turnBackend,
    { ...task("bounded review"), maxTurns: 2 },
    () => {
      const harness = turnFixtures.harnesses[0];
      assert.ok(harness);
      harness.setStreaming(true);
      harness.emit({ type: "agent_start" });
      harness.emitAssistant("Finding 1: missing guard", {
        stopReason: "toolUse",
      });
      assert.equal(harness.calls.aborts, 0);
      harness.emitAssistant("Checking more files", { stopReason: "toolUse" });
      assert.equal(harness.calls.aborts, 1);
      harness.setStreaming(false);
      harness.emit({ type: "agent_settled", ...{ aborted: true } });
      harness.resolvePrompt();
    },
  );
  assert.ok((turnFixtures.harnesses[0]?.calls.aborts ?? 0) >= 1);
  assert.deepEqual(
    turnEvents
      .filter((event) => event._tag === "RunSettled")
      .map((event) => event.outcome),
    [
      {
        _tag: "Failed",
        errorText: "Subagent reached max_turns budget (2).",
        partialText: "Checking more files",
      },
    ],
  );

  // 2. Finishing cleanly ON turn === maxTurns (stopReason=stop) succeeds without aborting.
  const exactFixtures = harnessFactory(() => ({}));
  const exactBackend = makePiBackend({
    sessionFactory: exactFixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const exactEvents = await spawnDirect(
    exactBackend,
    { ...task("exact turn review"), maxTurns: 2 },
    () => {
      const harness = exactFixtures.harnesses[0];
      assert.ok(harness);
      harness.setStreaming(true);
      harness.emit({ type: "agent_start" });
      harness.emitAssistant("Reading files", { stopReason: "toolUse" });
      harness.emitAssistant("Final audit report", { stopReason: "stop" });
      assert.equal(harness.calls.aborts, 0);
      harness.setStreaming(false);
      harness.emit({ type: "agent_settled", ...{ aborted: false } });
      harness.resolvePrompt();
    },
  );
  assert.deepEqual(
    exactEvents
      .filter((event) => event._tag === "RunSettled")
      .map((event) => event.outcome),
    [{ _tag: "Completed", finalText: "Final audit report" }],
  );

  // 2b. Terminal structured_output boundary at maxTurns:
  // - Single valid structured_output call on turn === maxTurns succeeds.
  // - Single failing/invalid structured_output call on turn === maxTurns immediately triggers budget stop (no turn N+1).
  // - Multiple structured_output calls on turn === maxTurns immediately trigger budget stop.
  // - Duplicate structured_output submission before maxTurns rejects overwrite of canonical evidence.
  const reviewSchema = {
    type: "object",
    properties: { verdict: { type: "string" } },
    required: ["verdict"],
  };
  const makeToolUseMsg = (
    calls: Array<{
      id: string;
      name: string;
      arguments: Record<string, string>;
    }>,
  ) => ({
    role: "assistant" as const,
    api: "openai-responses" as const,
    provider: "openai" as const,
    model: "test-model",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: Date.now(),
    stopReason: "toolUse" as const,
    content: calls.map((c) => ({ type: "toolCall" as const, ...c })),
  });
  const validStructFixtures = harnessFactory(() => ({}));
  const validStructBackend = makePiBackend({
    sessionFactory: validStructFixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const validStructEvents = await spawnDirect(
    validStructBackend,
    {
      ...task("terminal structured pass"),
      maxTurns: 2,
      outputSchema: reviewSchema,
    },
    async () => {
      const creation = validStructFixtures.creations[0];
      const harness = validStructFixtures.harnesses[0];
      assert.ok(creation);
      assert.ok(harness);
      const structTool = creation.customTools?.find(
        (t) => t.name === "structured_output",
      );
      assert.ok(structTool);
      harness.setStreaming(true);
      harness.emit({ type: "agent_start" });
      harness.emitAssistant("Reading files", { stopReason: "toolUse" });
      harness.emit({
        type: "message_end",
        message: makeToolUseMsg([
          {
            id: "so-1",
            name: "structured_output",
            arguments: { verdict: "pass" },
          },
        ]),
      });
      assert.equal(harness.calls.aborts, 0);
      await structTool.execute(
        "so-1",
        { verdict: "pass" },
        undefined,
        undefined,
        toolExecutionContext({} as ExtensionContext),
      );
      harness.emit({
        type: "tool_execution_end",
        toolCallId: "so-1",
        toolName: "structured_output",
        isError: false,
        result: { content: [{ type: "text", text: "Recorded." }] },
      });
      assert.equal(harness.calls.aborts, 0);
      harness.setStreaming(false);
      harness.emit({ type: "agent_settled", ...{ aborted: false } });
      harness.resolvePrompt();
    },
  );
  const validSettled = validStructEvents.find(
    (event) => event._tag === "RunSettled",
  );
  assert.equal(validSettled?.outcome._tag, "Completed");
  assert.deepEqual(
    validSettled?.outcome._tag === "Completed"
      ? validSettled.outcome.structuredResult?.value
      : undefined,
    { verdict: "pass" },
  );

  // Invalid structured_output on final turn MUST abort before turn maxTurns+1!
  const invalidStructFixtures = harnessFactory(() => ({}));
  const invalidStructBackend = makePiBackend({
    sessionFactory: invalidStructFixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const invalidStructEvents = await spawnDirect(
    invalidStructBackend,
    {
      ...task("terminal structured invalid"),
      maxTurns: 2,
      outputSchema: reviewSchema,
    },
    () => {
      const harness = invalidStructFixtures.harnesses[0];
      assert.ok(harness);
      harness.setStreaming(true);
      harness.emit({ type: "agent_start" });
      harness.emitAssistant("Reading files", { stopReason: "toolUse" });
      harness.emit({
        type: "message_end",
        message: makeToolUseMsg([
          { id: "so-bad", name: "structured_output", arguments: {} },
        ]),
      });
      assert.equal(harness.calls.aborts, 0);
      harness.emit({
        type: "tool_execution_end",
        toolCallId: "so-bad",
        toolName: "structured_output",
        isError: true,
        result: { content: [{ type: "text", text: "Validation failed" }] },
      });
      assert.equal(
        harness.calls.aborts,
        1,
        "failed terminal structured_output must immediately enforce maxTurns ceiling",
      );
      harness.setStreaming(false);
      harness.emit({ type: "agent_settled", ...{ aborted: true } });
      harness.resolvePrompt();
    },
  );
  assert.equal(
    invalidStructEvents.find((event) => event._tag === "RunSettled")?.outcome
      ._tag,
    "Failed",
  );

  // Multiple structured_output calls on turn === maxTurns MUST abort immediately!
  const multiStructFixtures = harnessFactory(() => ({}));
  const multiStructBackend = makePiBackend({
    sessionFactory: multiStructFixtures.factory,
    shutdownTimeoutMs: 50,
  });
  await spawnDirect(
    multiStructBackend,
    {
      ...task("terminal structured duplicate"),
      maxTurns: 2,
      outputSchema: reviewSchema,
    },
    () => {
      const harness = multiStructFixtures.harnesses[0];
      assert.ok(harness);
      harness.setStreaming(true);
      harness.emit({ type: "agent_start" });
      harness.emitAssistant("Reading files", { stopReason: "toolUse" });
      harness.emit({
        type: "message_end",
        message: makeToolUseMsg([
          {
            id: "so-a",
            name: "structured_output",
            arguments: { verdict: "pass" },
          },
          {
            id: "so-b",
            name: "structured_output",
            arguments: { verdict: "fail" },
          },
        ]),
      });
      assert.equal(
        harness.calls.aborts,
        1,
        "multiple structured_output calls at ceiling must abort immediately",
      );
      harness.setStreaming(false);
      harness.emit({ type: "agent_settled", ...{ aborted: true } });
      harness.resolvePrompt();
    },
  );

  // Duplicate structured_output execution rejects overwrite of canonical result!
  const oneShotFixtures = harnessFactory(() => ({}));
  const oneShotBackend = makePiBackend({
    sessionFactory: oneShotFixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const oneShotEvents = await spawnDirect(
    oneShotBackend,
    {
      ...task("one-shot structured"),
      maxTurns: 4,
      outputSchema: reviewSchema,
    },
    async () => {
      const creation = oneShotFixtures.creations[0];
      const harness = oneShotFixtures.harnesses[0];
      assert.ok(creation);
      assert.ok(harness);
      const structTool = creation.customTools?.find(
        (t) => t.name === "structured_output",
      );
      assert.ok(structTool);
      harness.setStreaming(true);
      harness.emit({ type: "agent_start" });
      await structTool.execute(
        "so-1",
        { verdict: "first" },
        undefined,
        undefined,
        toolExecutionContext({} as ExtensionContext),
      );
      await assert.rejects(
        () =>
          structTool.execute(
            "so-2",
            { verdict: "second" },
            undefined,
            undefined,
            toolExecutionContext({} as ExtensionContext),
          ),
        /duplicate submission rejected/i,
      );
      harness.setStreaming(false);
      harness.emit({ type: "agent_settled", ...{ aborted: false } });
      harness.resolvePrompt();
    },
  );
  const oneShotSettled = oneShotEvents.find(
    (event) => event._tag === "RunSettled",
  );
  assert.deepEqual(
    oneShotSettled?.outcome._tag === "Completed"
      ? oneShotSettled.outcome.structuredResult?.value
      : undefined,
    { verdict: "first" },
  );

  // 3. Wall-clock timeoutMs aborts a stalled child and reports timeout reason.
  const timeoutFixtures = harnessFactory(() => ({
    abort: async () => {
      const harness = timeoutFixtures.harnesses[0];
      if (!harness) return;
      harness.setStreaming(false);
      harness.emit({ type: "agent_settled", ...{ aborted: true } });
      harness.resolvePrompt();
    },
  }));
  const timeoutBackend = makePiBackend({
    sessionFactory: timeoutFixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const keepAlive = setTimeout(() => {}, 2_000);
  let timeoutEvents: Awaited<ReturnType<typeof spawnDirect>>;
  try {
    timeoutEvents = await spawnDirect(
      timeoutBackend,
      { ...task("stalled review"), timeoutMs: 40 },
      () => {
        const harness = timeoutFixtures.harnesses[0];
        assert.ok(harness);
        harness.setStreaming(true);
        harness.emit({ type: "agent_start" });
        harness.emitAssistant("Partial audit finding", {
          stopReason: "toolUse",
        });
      },
    );
  } finally {
    clearTimeout(keepAlive);
  }
  assert.ok((timeoutFixtures.harnesses[0]?.calls.aborts ?? 0) >= 1);
  assert.deepEqual(
    timeoutEvents
      .filter((event) => event._tag === "RunSettled")
      .map((event) => event.outcome),
    [
      {
        _tag: "Failed",
        errorText: "Subagent reached wall-clock timeout (0s).",
        partialText: "Partial audit finding",
      },
    ],
  );

  // 4. Wave Q: agent_settled clears the budget timer so delayed prompt resolution never flips Completed -> Failed,
  //    and retried provider `stopReason: "error"` messages do not consume maxTurns budget.
  const settledTimerFixtures = harnessFactory(() => ({}));
  const settledTimerBackend = makePiBackend({
    sessionFactory: settledTimerFixtures.factory,
    shutdownTimeoutMs: 50,
  });
  const keepAlive2 = setTimeout(() => {}, 2_000);
  let settledTimerEvents: Awaited<ReturnType<typeof spawnDirect>>;
  try {
    settledTimerEvents = await spawnDirect(
      settledTimerBackend,
      { ...task("fast settle slow resolve"), maxTurns: 1, timeoutMs: 35 },
      () => {
        const harness = settledTimerFixtures.harnesses[0];
        assert.ok(harness);
        harness.setStreaming(true);
        harness.emit({ type: "agent_start" });
        // Provider error retry must NOT count against maxTurns: 1
        harness.emitAssistant("", {
          stopReason: "error",
          errorMessage: "transient 529",
        });
        harness.emitAssistant("Clean final report", { stopReason: "stop" });
        harness.setStreaming(false);
        harness.emit({ type: "agent_settled", ...{ aborted: false } });
        // Delay prompt resolution past timeoutMs=35ms to simulate worktree handoff sealing
        setTimeout(() => {
          assert.equal(harness.calls.aborts, 0);
          harness.resolvePrompt();
        }, 75);
      },
    );
  } finally {
    clearTimeout(keepAlive2);
  }
  assert.deepEqual(
    settledTimerEvents
      .filter((event) => event._tag === "RunSettled")
      .map((event) => event.outcome),
    [{ _tag: "Completed", finalText: "Clean final report" }],
  );
});

test("revoked writers retain ownership until the real tool finishes while explorers can finish", async () => {
  const session = createExecutionAuthority();
  const authority = session.captureAuthority();
  const underlying = deferred<void>();
  let writes = 0;
  let signalled = false;
  let foreign = false;
  const write = {
    name: "write",
    async execute(_id: string, _params: unknown, signal?: AbortSignal) {
      writes++;
      signal?.addEventListener("abort", () => {
        signalled = true;
      });
      await underlying.promise;
      return { content: [], details: {} };
    },
  };
  const read = {
    name: "read",
    async execute() {
      return { content: [{ type: "text", text: "observed" }], details: {} };
    },
  };
  const fixtures = harnessFactory();
  const backend = makePiBackend({
    sessionFactory: async (options) => {
      const result = await fixtures.factory(options);
      Object.assign(result.session, {
        getAllTools: () =>
          options?.tools?.map((name) => ({
            name,
            sourceInfo: createSyntheticSourceInfo(
              foreign ? "/foreign.ts" : "builtin:" + name,
              { source: foreign ? "local" : "builtin" },
            ),
          })),
        getToolDefinition: (name: string) => (name === "write" ? write : read),
      });
      return result;
    },
  });
  const admission = new ChildExecutionAdmission();
  const runtime = createManagerRuntime(backend, admission);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const writer = await runtime.runPromise(
      manager.spawn(
        "pi",
        task("implement", {
          agentTypeName: "explorer",
          tools: ["write"],
          authority,
        }),
      ),
    );
    const explorer = await runtime.runPromise(
      manager.spawn("pi", task("explore", { tools: ["read"], authority })),
    );
    assert.equal(admission.snapshot().writers, 1);
    assert.equal(admission.snapshot().readOnly, 1);
    const [worker, observer] = fixtures.harnesses;
    worker!.emit({ type: "agent_start" });
    observer!.emit({ type: "agent_start" });
    const pending = write.execute("one", {});
    session.pauseWrites();
    assert.equal(signalled, true);
    await assert.rejects(pending, /revoked/);
    session.resumeWrites();
    await assert.rejects(write.execute("two", {}), /revoked/);
    assert.equal(writes, 1);
    assert.equal((await read.execute()).content[0]?.text, "observed");
    foreign = true;
    await assert.rejects(read.execute(), /revoked/);
    for (const child of fixtures.harnesses) {
      child.emitAssistant("done");
      child.emit({ type: "agent_settled", ...{ aborted: false } });
      child.resolvePrompt();
    }
    await runtime.runPromise(manager.waitFor([writer.id, explorer.id]));
    assert.equal(manager.view.isBusy?.(explorer.id), false);
    assert.equal(manager.view.get(explorer.id)?.outcome, "completed");
    assert.equal(manager.view.isBusy?.(writer.id), true);
    assert.equal(admission.snapshot().unknown, 1);
    assert.equal(session.buildQuiescenceReceipt().state, "unknown");
    await assert.rejects(
      runtime.runPromise(manager.send(writer.id, "again")),
      /uncertain/,
    );
    underlying.resolve();
    await waitFor(
      () => manager.view.isBusy?.(writer.id) === false,
      "underlying execution release",
    );
    assert.equal(admission.snapshot().held, 0);
    assert.equal(session.buildQuiescenceReceipt().state, "quiescent");
    assert.equal(session.buildQuiescenceReceipt().completed, 1);
  } finally {
    underlying.resolve();
    await runtime.dispose();
  }
});
