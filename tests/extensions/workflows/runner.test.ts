import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  type AgentSession,
  createAgentSession,
  createSyntheticSourceInfo,
  ModelRuntime,
  type ExtensionAPI,
  type AgentSessionEvent,
  type AgentSessionEventListener,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { childToolGuard } from "../../../extensions/shared/child-session.ts";
import { RunController } from "../../../extensions/workflows/controller.ts";
import { ChildExecutionAdmission } from "../../../extensions/shared/child-execution-admission.ts";
import { Type } from "typebox";
import { workflowToolRenderer } from "../../../extensions/workflows/tool-renderer.ts";
import {
  agentFailureMessage,
  guardWorkflowChildTools,
  observeAssistantSettlement,
  recordToolExecutionTiming,
  runAgent,
  type ToolExecutionTiming,
  transcriptFromMessages,
  type WorkflowAgentSessionFactory,
  workflowChildTools,
} from "../../../extensions/workflows/runner.ts";

async function withTempDir(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(path.join(tmpdir(), "workflow-preflight-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function settleWithin<T>(operation: Promise<T>, timeoutMs = 250) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(new Error(`Operation did not settle within ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function runnerHarness(options: {
  bind?: () => Promise<void>;
  prompt?: (
    promptOptions?: Parameters<AgentSession["prompt"]>[1],
  ) => Promise<void>;
  abort?: () => Promise<void>;
  shutdown?: () => Promise<void>;
  onMessageRead?: () => void;
  onContextUsage?: () => void;
}) {
  const listeners = new Set<AgentSessionEventListener>();
  const observedMessages = (value: AgentSession["messages"]) =>
    new Proxy(value, {
      get(target, property, receiver) {
        if (typeof property === "string" && /^\d+$/.test(property)) {
          options.onMessageRead?.();
        }
        return Reflect.get(target, property, receiver);
      },
    });
  let messages = observedMessages([]);
  const firstDisposal = deferred<void>();
  let bindings = 0;
  let prompts = 0;
  let aborts = 0;
  let disposals = 0;
  const session = {
    get messages() {
      return messages;
    },
    model: undefined,
    extensionRunner: {
      hasHandlers: () => options.shutdown !== undefined,
      emit: async () => options.shutdown?.(),
    },
    async bindExtensions() {
      bindings++;
      await options.bind?.();
    },
    subscribe(listener: AgentSessionEventListener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async prompt(
      _text: string,
      promptOptions?: Parameters<AgentSession["prompt"]>[1],
    ) {
      prompts++;
      await options.prompt?.(promptOptions);
    },
    async abort() {
      aborts++;
      await options.abort?.();
    },
    dispose() {
      disposals++;
      firstDisposal.resolve();
    },
    getContextUsage: () => {
      options.onContextUsage?.();
      return undefined;
    },
    getAllTools: () => [],
    getToolDefinition: () => undefined,
  } as unknown as AgentSession;
  const factory: WorkflowAgentSessionFactory = async () => ({ session });
  return {
    factory,
    session,
    get messages() {
      return messages;
    },
    replaceMessages: (next: AgentSession["messages"]) => {
      messages = observedMessages(next);
    },
    emit: (event: AgentSessionEvent) => {
      for (const listener of listeners) listener(event);
    },
    bindings: () => bindings,
    prompts: () => prompts,
    aborts: () => aborts,
    disposals: () => disposals,
    firstDisposal: firstDisposal.promise,
  };
}

function runHarnessAgent(
  harness: ReturnType<typeof runnerHarness>,
  overrides: Partial<Parameters<typeof runAgent>[0]> = {},
) {
  return runAgent({
    prompt: "fixture",
    cwd: process.cwd(),
    loader: {} as Parameters<typeof runAgent>[0]["loader"],
    settingsManager: SettingsManager.inMemory(),
    modelRegistry: { find: () => undefined } as unknown as Parameters<
      typeof runAgent
    >[0]["modelRegistry"],
    sessionFactory: harness.factory,
    ...overrides,
  });
}

const zeroUsage = {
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
};

function assistantTextMessage(text: string) {
  return {
    role: "assistant",
    content: [{ type: "text" as const, text }],
    api: "openai-responses",
    provider: "fixture",
    model: "fixture",
    usage: zeroUsage,
    stopReason: "stop" as const,
    timestamp: 1_000,
  } satisfies AgentSession["messages"][number];
}

function parallelToolMessages(): AgentSession["messages"] {
  return [
    { role: "user", content: "run both", timestamp: 900 },
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "call-a",
          name: "first",
          arguments: { value: 1 },
        },
        {
          type: "toolCall",
          id: "call-b",
          name: "second",
          arguments: { value: 2 },
        },
      ],
      api: "openai-responses",
      provider: "fixture",
      model: "fixture",
      usage: zeroUsage,
      stopReason: "toolUse",
      timestamp: 950,
    },
    {
      role: "toolResult",
      toolCallId: "call-a",
      toolName: "first",
      content: [{ type: "text", text: "first result" }],
      isError: false,
      timestamp: 1_040,
    },
    {
      role: "toolResult",
      toolCallId: "call-b",
      toolName: "second",
      content: [{ type: "text", text: "second result" }],
      isError: false,
      timestamp: 1_041,
    },
  ];
}

test("runAgent uses a caller-supplied in-memory session manager", async () => {
  const harness = runnerHarness({});
  const sessionManager = SessionManager.inMemory(process.cwd());
  let observed: unknown;
  const factory: WorkflowAgentSessionFactory = async (options) => {
    observed = options?.sessionManager;
    return harness.factory(options);
  };

  await runHarnessAgent(harness, {
    sessionManager,
    sessionFactory: factory,
  });

  assert.equal(observed, sessionManager);
});

test("completed parallel tool calls pair lifecycle timings with calls and results", () => {
  const timings = new Map<string, ToolExecutionTiming>();
  recordToolExecutionTiming(
    timings,
    {
      type: "tool_execution_start",
      toolCallId: "call-a",
      toolName: "first",
      args: { value: 1 },
    },
    1_000,
  );
  recordToolExecutionTiming(
    timings,
    {
      type: "tool_execution_start",
      toolCallId: "call-b",
      toolName: "second",
      args: { value: 2 },
    },
    1_002,
  );
  // Parallel calls can finish in a different order than their result messages.
  recordToolExecutionTiming(
    timings,
    {
      type: "tool_execution_end",
      toolCallId: "call-b",
      toolName: "second",
      result: { content: [{ type: "text", text: "second result" }] },
      isError: false,
    },
    1_012,
  );
  recordToolExecutionTiming(
    timings,
    {
      type: "tool_execution_end",
      toolCallId: "call-a",
      toolName: "first",
      result: { content: [{ type: "text", text: "first result" }] },
      isError: false,
    },
    1_030,
  );

  const transcript = transcriptFromMessages(parallelToolMessages(), timings);
  const toolEntries = transcript.filter((entry) => entry.role === "tool");
  const resultEntries = transcript.filter(
    (entry) => entry.role === "toolResult",
  );

  for (const entries of [toolEntries, resultEntries]) {
    assert.deepEqual(
      entries.map(({ toolCallId, startedAt, finishedAt, durationMs }) => ({
        toolCallId,
        startedAt,
        finishedAt,
        durationMs,
      })),
      [
        {
          toolCallId: "call-a",
          startedAt: 1_000,
          finishedAt: 1_030,
          durationMs: 30,
        },
        {
          toolCallId: "call-b",
          startedAt: 1_002,
          finishedAt: 1_012,
          durationMs: 10,
        },
      ],
    );
  }
});

test("in-flight aborted tool calls retain start timing without completion", () => {
  const timings = new Map<string, ToolExecutionTiming>();
  recordToolExecutionTiming(
    timings,
    {
      type: "tool_execution_start",
      toolCallId: "call-a",
      toolName: "first",
      args: { value: 1 },
    },
    2_000,
  );

  const transcript = transcriptFromMessages(
    parallelToolMessages().slice(0, 2),
    timings,
  );
  const first = transcript.find((entry) => entry.toolCallId === "call-a");

  assert.equal(first?.startedAt, 2_000);
  assert.equal(first?.finishedAt, undefined);
  assert.equal(first?.durationMs, undefined);
  assert.equal(
    transcript.some((entry) => entry.role === "toolResult"),
    false,
  );
});

test("assistant settlement survives failed compaction and clears after recovery", () => {
  const overflow = {
    role: "assistant",
    content: [],
    api: "openai-responses",
    provider: "fixture",
    model: "fixture",
    usage: zeroUsage,
    stopReason: "error",
    errorMessage: "input exceeds the context window",
    timestamp: 1_000,
  } satisfies AgentSession["messages"][number];
  const recovered = {
    ...overflow,
    content: [
      {
        type: "toolCall" as const,
        id: "structured-result",
        name: "structured_output",
        arguments: { ok: true },
      },
    ],
    stopReason: "toolUse" as const,
    errorMessage: undefined,
    timestamp: 2_000,
  };

  let settlement = observeAssistantSettlement(undefined, overflow);
  assert.deepEqual(settlement, {
    stopReason: "error",
    errorMessage: "input exceeds the context window",
  });
  assert.equal(
    agentFailureMessage(settlement),
    "input exceeds the context window",
  );

  // Pi removes the overflow assistant from active messages before compacting.
  // A failed compaction emits no newer assistant, so the observed error stays.
  settlement = observeAssistantSettlement(settlement, undefined);
  assert.equal(
    agentFailureMessage(settlement),
    "input exceeds the context window",
  );

  // A successful compact-and-retry emits a newer assistant and supersedes it.
  settlement = observeAssistantSettlement(settlement, recovered);
  assert.deepEqual(settlement, {
    stopReason: "toolUse",
    errorMessage: undefined,
  });
  assert.equal(agentFailureMessage(settlement), undefined);
  assert.equal(
    agentFailureMessage(settlement, "prompt rejected"),
    "prompt rejected",
    "a thrown prompt error must remain independent from assistant recovery",
  );
});

test("a reused operator reports only the current activation's preview and usage", async () => {
  const sessionManager = SessionManager.inMemory(process.cwd());
  const charged: number[] = [];
  const activate = async (answer: string, input: number) => {
    const previews: string[] = [];
    const harness = runnerHarness({
      prompt: async () => {
        const message = assistantTextMessage(answer);
        message.usage = {
          ...zeroUsage,
          input,
          output: 3,
          cacheRead: 2,
          cacheWrite: 1,
          totalTokens: input + 6,
          cost: { ...zeroUsage.cost, total: 0.25 },
        };
        sessionManager.appendMessage(message);
        harness.messages.push(message);
        harness.emit({ type: "message_end", message });
      },
    });
    Object.assign(harness.session, { sessionManager });
    harness.replaceMessages(sessionManager.buildSessionContext().messages);
    const outcome = await runHarnessAgent(harness, {
      sessionManager,
      writeUsage: ({ usage }) => {
        charged.push(usage.input);
        return "recorded";
      },
      onProgress: (event) => previews.push(event.preview),
    });
    return { outcome, previews };
  };
  const first = await activate("first", 19);
  assert.equal(first.outcome.output, "first");
  const { outcome: second, previews } = await activate("", 7);
  assert.equal(second.ok, true);
  assert.ok(previews.length > 0);
  assert.ok(previews.every((preview) => preview === ""));
  assert.deepEqual(charged, [19, 7]);
  assert.equal(second.output, "");
  assert.deepEqual(
    [
      second.usage.turns,
      second.usage.input,
      second.usage.output,
      second.usage.cacheRead,
      second.usage.cacheWrite,
      second.usage.cost,
    ],
    [1, 7, 3, 2, 1, 0.25],
  );
});

test("schema-less agents fail when prompt resolves without an assistant response", async () => {
  const harness = runnerHarness({});

  const outcome = await runHarnessAgent(harness);

  assert.equal(outcome.ok, false);
  assert.equal(outcome.aborted, false);
  assert.equal(outcome.output, "");
  assert.equal(outcome.error, "Agent finished without an assistant response.");
  assert.equal(harness.aborts(), 0);
  assert.equal(harness.disposals(), 1);
});

test("workflow agents fail when final settlement remains stopReason length without structured output", async () => {
  let respond = () => {};
  const harness = runnerHarness({ prompt: async () => respond() });
  respond = () => {
    const message = {
      ...assistantTextMessage("partial report cut at token limit"),
      stopReason: "length" as const,
    };
    harness.messages.push(message);
    harness.emit({ type: "message_end", message });
  };

  const outcome = await runHarnessAgent(harness);

  assert.equal(outcome.ok, false);
  assert.equal(outcome.aborted, false);
  assert.equal(outcome.output, "partial report cut at token limit");
  assert.match(
    outcome.error ?? "",
    /truncated at the model output token limit/,
  );
});

test("schema-less agents accept an empty assistant message_end", async () => {
  let respond = () => {};
  const harness = runnerHarness({ prompt: async () => respond() });
  respond = () => {
    const message = assistantTextMessage("");
    harness.messages.push(message);
    harness.emit({ type: "message_end", message });
  };

  const outcome = await runHarnessAgent(harness);

  assert.equal(outcome.ok, true);
  assert.equal(outcome.aborted, false);
  assert.equal(outcome.output, "");
  assert.equal(outcome.error, undefined);
  assert.equal(harness.disposals(), 1);
});

test("runAgent projects a long tool loop without rescanning canonical history", async () => {
  let messageReads = 0;
  let contextUsageReads = 0;
  let respond = () => {};
  const harness = runnerHarness({
    onMessageRead: () => messageReads++,
    onContextUsage: () => contextUsageReads++,
    prompt: async () => respond(),
  });
  respond = () => {
    for (let index = 0; index < 100; index++) {
      const toolCallId = `call-${index}`;
      const assistant = {
        ...assistantTextMessage(`cycle ${index}`),
        content: [
          { type: "text" as const, text: `cycle ${index}` },
          {
            type: "toolCall" as const,
            id: toolCallId,
            name: "read",
            arguments: { path: `fixture-${index}.txt` },
          },
        ],
        stopReason: "toolUse" as const,
        timestamp: 1_000 + index * 2,
      };
      const result = {
        role: "toolResult" as const,
        toolCallId,
        toolName: "read",
        content: [{ type: "text" as const, text: `result ${index}` }],
        isError: false,
        timestamp: 1_001 + index * 2,
      };
      harness.messages.push(assistant);
      harness.emit({ type: "message_end", message: assistant });
      harness.emit({
        type: "tool_execution_start",
        toolCallId,
        toolName: "read",
        args: { path: `fixture-${index}.txt` },
      });
      harness.emit({
        type: "tool_execution_end",
        toolCallId,
        toolName: "read",
        result,
        isError: false,
      });
      harness.messages.push(result);
      harness.emit({ type: "message_end", message: result });
    }
    // Pi state is canonical even if a final projection event is missed.
    harness.messages.push(assistantTextMessage("unannounced final state"));
  };

  const outcome = await runHarnessAgent(harness);

  assert.equal(outcome.ok, true);
  assert.equal(outcome.output, "unannounced final state");
  assert.equal(outcome.usage.turns, 101);
  assert.equal(
    outcome.transcript.some(
      (entry) => entry.role === "toolResult" && entry.text === "result 99",
    ),
    true,
  );
  assert.ok(
    messageReads <= harness.messages.length * 4,
    `${harness.messages.length} messages caused ${messageReads} canonical history reads`,
  );
  assert.ok(
    messageReads >= harness.messages.length,
    "terminal reconciliation must read every canonical message",
  );
  assert.equal(
    contextUsageReads,
    2,
    "context occupancy should be sampled only at hydrate and final reconcile",
  );
  const renderer = workflowToolRenderer(outcome.transcript);
  assert.ok(renderer);
  const retained = new Set(
    outcome.transcript.flatMap((entry) =>
      entry.toolCallId ? [entry.toolCallId] : [],
    ),
  );
  const executions = Reflect.get(renderer, "executions") as Map<
    string,
    unknown
  >;
  assert.deepEqual(new Set(executions.keys()), retained);
  assert.ok(retained.has("call-99"));
  assert.equal(retained.has("call-0"), false);
});

test("compaction rebuilds progress after Pi finishes mutating active messages", async () => {
  let contextUsageReads = 0;
  let respond = async () => {};
  const progress: Array<
    Parameters<NonNullable<Parameters<typeof runAgent>[0]["onProgress"]>>[0]
  > = [];
  const harness = runnerHarness({
    onContextUsage: () => contextUsageReads++,
    prompt: () => respond(),
  });
  respond = async () => {
    const discarded = assistantTextMessage("discarded before compaction");
    harness.messages.push(discarded);
    harness.emit({ type: "message_end", message: discarded });

    harness.emit({
      type: "compaction_end",
      reason: "threshold",
      result: {
        summary: "fixture summary",
        firstKeptEntryId: "fixture-entry",
        tokensBefore: 1_000,
        estimatedTokensAfter: 100,
      },
      aborted: false,
      willRetry: false,
    });
    // Pi emits first, then can synchronously finish mutating active state.
    const retained = assistantTextMessage("retained summary context");
    harness.replaceMessages([retained]);
    await Promise.resolve();

    const compacted = progress.at(-1);
    assert.equal(compacted?.preview, "retained summary context");
    assert.equal(
      compacted?.transcript.some((entry) =>
        entry.text.includes("discarded before compaction"),
      ),
      false,
    );

    const completed = assistantTextMessage("completed after compaction");
    harness.messages.push(completed);
    harness.emit({ type: "message_end", message: completed });
  };

  const outcome = await runHarnessAgent(harness, {
    onProgress: (update) => progress.push(update),
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.output, "completed after compaction");
  assert.equal(outcome.usage.turns, 2);
  assert.equal(
    outcome.transcript.some((entry) =>
      entry.text.includes("discarded before compaction"),
    ),
    false,
  );
  assert.equal(contextUsageReads, 3);
});

test("a deferred compaction projection failure stays inside the child outcome", async () => {
  let respond = () => Promise.resolve();
  const harness = runnerHarness({ prompt: () => respond() });
  respond = () => {
    harness.emit({
      type: "compaction_end",
      reason: "threshold",
      result: {
        summary: "fixture summary",
        firstKeptEntryId: "fixture-entry",
        tokensBefore: 1_000,
        estimatedTokensAfter: 100,
      },
      aborted: false,
      willRetry: false,
    });
    harness.replaceMessages([assistantTextMessage("compacted")]);
    return new Promise<void>(() => {});
  };

  const outcome = await settleWithin(
    runHarnessAgent(harness, {
      onProgress: () => {
        throw new Error("progress writer failed");
      },
    }),
  );

  assert.equal(outcome.ok, false);
  assert.match(
    outcome.error ?? "",
    /failed to reconcile agent progress.*progress writer failed/i,
  );
  assert.equal(harness.aborts(), 1);
  assert.equal(harness.disposals(), 1);
});

test("a persistent reconciliation failure cannot bypass child cleanup", async () => {
  let contextUsageReads = 0;
  let respond = () => Promise.resolve();
  const harness = runnerHarness({
    prompt: () => respond(),
    onContextUsage: () => {
      contextUsageReads++;
      if (contextUsageReads > 1) throw new Error("context accessor failed");
    },
  });
  respond = () => {
    harness.emit({
      type: "compaction_end",
      reason: "threshold",
      result: {
        summary: "fixture summary",
        firstKeptEntryId: "fixture-entry",
        tokensBefore: 1_000,
        estimatedTokensAfter: 100,
      },
      aborted: false,
      willRetry: false,
    });
    return new Promise<void>(() => {});
  };

  const outcome = await settleWithin(runHarnessAgent(harness));

  assert.equal(outcome.ok, false);
  assert.match(
    outcome.error ?? "",
    /failed to reconcile agent progress.*context accessor failed/i,
  );
  assert.equal(harness.aborts(), 1);
  assert.equal(harness.disposals(), 1);
});

test("a startup projection hydration failure cannot leak the child session", async () => {
  const harness = runnerHarness({
    onContextUsage: () => {
      throw new Error("startup context accessor failed");
    },
  });

  const outcome = await settleWithin(runHarnessAgent(harness));

  assert.equal(outcome.ok, false);
  assert.match(outcome.error ?? "", /startup context accessor failed/i);
  assert.equal(harness.prompts(), 0);
  assert.equal(harness.aborts(), 1);
  assert.equal(harness.disposals(), 1);
});

test("a pre-aborted startup does not create or bind a child session", async () => {
  const harness = runnerHarness({});
  const controller = new AbortController();
  let factoryCalls = 0;
  const factory: WorkflowAgentSessionFactory = async (options) => {
    factoryCalls++;
    return harness.factory(options);
  };
  controller.abort(new Error("cancel before startup"));

  const outcome = await settleWithin(
    runHarnessAgent(harness, {
      signal: controller.signal,
      sessionFactory: factory,
    }),
  );

  assert.equal(outcome.ok, false);
  assert.equal(outcome.aborted, true);
  assert.equal(factoryCalls, 0);
  assert.equal(outcome.quiescenceError, undefined);
  assert.equal(harness.bindings(), 0);
  assert.equal(harness.prompts(), 0);
  assert.equal(harness.disposals(), 0);
});

test("cancel during session creation returns before a late session is disposed", async () => {
  const harness = runnerHarness({});
  const creationStarted = deferred<void>();
  const creation = deferred<{ session: AgentSession }>();
  const controller = new AbortController();
  const outcomePromise = runHarnessAgent(harness, {
    signal: controller.signal,
    sessionFactory: () => {
      creationStarted.resolve();
      return creation.promise;
    },
  });
  await creationStarted.promise;

  controller.abort(new Error("cancel during creation"));
  let outcome;
  try {
    outcome = await settleWithin(outcomePromise);
  } finally {
    creation.resolve({ session: harness.session });
  }

  assert.equal(outcome.ok, false);
  assert.equal(outcome.aborted, true);
  assert.match(outcome.quiescenceError ?? "", /session creation.*pending/);
  assert.equal(harness.bindings(), 0);
  assert.equal(harness.prompts(), 0);
  await settleWithin(harness.firstDisposal);
  assert.equal(harness.aborts(), 1);
  assert.equal(harness.disposals(), 1);
});

test("cancel during session creation observes a late factory failure", async () => {
  const harness = runnerHarness({});
  const creationStarted = deferred<void>();
  const creation = deferred<{ session: AgentSession }>();
  const controller = new AbortController();
  const outcomePromise = runHarnessAgent(harness, {
    signal: controller.signal,
    sessionFactory: () => {
      creationStarted.resolve();
      return creation.promise;
    },
  });
  await creationStarted.promise;

  controller.abort(new Error("cancel before factory failure"));
  let outcome;
  try {
    outcome = await settleWithin(outcomePromise);
  } finally {
    creation.reject(new Error("late factory failure"));
  }
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(outcome.ok, false);
  assert.equal(outcome.aborted, true);
  assert.equal(harness.bindings(), 0);
  assert.equal(harness.prompts(), 0);
  assert.equal(harness.aborts(), 0);
  assert.equal(harness.disposals(), 0);
});

test("cancel during extension binding owns the session and observes a late failure", async () => {
  const bindingStarted = deferred<void>();
  const binding = deferred<void>();
  const harness = runnerHarness({
    bind: () => {
      bindingStarted.resolve();
      return binding.promise;
    },
  });
  const controller = new AbortController();
  const outcomePromise = runHarnessAgent(harness, {
    signal: controller.signal,
  });
  await bindingStarted.promise;

  controller.abort(new Error("cancel during binding"));
  let outcome;
  try {
    outcome = await settleWithin(outcomePromise);
  } finally {
    binding.reject(new Error("late binding failure"));
  }
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(outcome.ok, false);
  assert.equal(outcome.aborted, true);
  assert.equal(harness.bindings(), 1);
  assert.match(outcome.quiescenceError ?? "", /extension binding.*pending/);
  assert.equal(harness.prompts(), 0);
  assert.equal(harness.aborts(), 1);
  assert.equal(harness.disposals(), 1);
});

test("cancel during prompt owns the session and returns after bounded disposal", async () => {
  const prompt = deferred<void>();
  const abort = deferred<void>();
  const harness = runnerHarness({
    prompt: () => prompt.promise,
    abort: () => abort.promise,
  });
  const controller = new AbortController();
  const outcomePromise = runHarnessAgent(harness, {
    signal: controller.signal,
    shutdownTimeoutMs: 10,
  });

  await new Promise((resolve) => setTimeout(resolve, 0));
  controller.abort(new Error("cancel fixture"));
  const outcome = await outcomePromise;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.aborted, true);
  assert.equal(outcome.retainAdmissionLease, true);
  assert.match(outcome.error ?? "", /aborted.*abort timed out/i);
  assert.equal(harness.aborts(), 1);
  assert.equal(harness.disposals(), 1);
  prompt.resolve();
  abort.resolve();
});

test("cancellation during prompt preflight does not enter the provider loop", async () => {
  const preflightStarted = deferred<void>();
  const preflightRelease = deferred<void>();
  let providerCalls = 0;
  const harness = runnerHarness({
    prompt: async (promptOptions) => {
      preflightStarted.resolve();
      await preflightRelease.promise;
      promptOptions?.preflightResult?.("started");
      providerCalls++;
    },
  });
  const controller = new AbortController();
  const outcomePromise = runHarnessAgent(harness, {
    signal: controller.signal,
    shutdownTimeoutMs: 10,
  });

  await preflightStarted.promise;
  controller.abort(new Error("cancel during prompt preflight"));
  const outcome = await outcomePromise;
  preflightRelease.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(outcome.ok, false);
  assert.equal(outcome.aborted, true);
  assert.equal(providerCalls, 0);
  assert.equal(harness.aborts(), 1);
  assert.equal(harness.disposals(), 1);
});

test("cancel during a hanging tool ignores late events and progress writers", async () => {
  const prompt = deferred<void>();
  const harness = runnerHarness({ prompt: () => prompt.promise });
  const controller = new AbortController();
  let progress = 0;
  const outcomePromise = runHarnessAgent(harness, {
    signal: controller.signal,
    shutdownTimeoutMs: 20,
    onProgress: () => progress++,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  harness.emit({
    type: "tool_execution_start",
    toolCallId: "hanging",
    toolName: "fixture",
    args: {},
  });
  controller.abort();
  const outcome = await outcomePromise;
  const settledProgress = progress;
  harness.emit({
    type: "tool_execution_end",
    toolCallId: "hanging",
    toolName: "fixture",
    result: { content: [{ type: "text", text: "late" }] },
    isError: false,
  });
  assert.equal(progress, settledProgress);
  assert.equal(outcome.aborted, true);
  assert.match(outcome.quiescenceError ?? "", /prompt did not settle/i);
  assert.equal(
    outcome.transcript.some((entry) => entry.finishedAt !== undefined),
    false,
  );
  prompt.resolve();
});

test("silent provider turns can complete after the former 45 second cutoff", async (t) => {
  const prompt = deferred<void>();
  const harness = runnerHarness({ prompt: () => prompt.promise });
  const pending = runHarnessAgent(harness);
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    harness.emit({ type: "turn_start" });
    t.mock.timers.tick(46_000);
    assert.equal(harness.aborts(), 0);
    const completed = assistantTextMessage(
      "provider completed after quiet thinking",
    );
    harness.messages.push(completed);
    harness.emit({ type: "message_end", message: completed });
    prompt.resolve();
    const outcome = await pending;
    assert.equal(outcome.ok, true);
    assert.equal(outcome.output, "provider completed after quiet thinking");
  } finally {
    t.mock.timers.reset();
    prompt.resolve();
    await pending;
  }
});

test("later quiet turns retain Pi transport failures instead of manufacturing a timeout", async (t) => {
  const prompt = deferred<void>();
  const harness = runnerHarness({ prompt: () => prompt.promise });
  const pending = runHarnessAgent(harness);
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const first = assistantTextMessage("earlier evidence");
    harness.emit({ type: "turn_start" });
    harness.messages.push(first);
    harness.emit({ type: "message_end", message: first });
    harness.emit({ type: "turn_start" });
    t.mock.timers.tick(60_000);
    assert.equal(harness.aborts(), 0);
    const failure = {
      ...assistantTextMessage(""),
      stopReason: "error" as const,
      errorMessage:
        "Provider HTTP 429: account rate limit after native retries",
    };
    harness.messages.push(failure);
    harness.emit({ type: "message_end", message: failure });
    prompt.resolve();
    const outcome = await pending;
    assert.equal(outcome.ok, false);
    assert.equal(outcome.aborted, false);
    assert.equal(outcome.error, failure.errorMessage);
    assert.match(outcome.output, /earlier evidence/);
  } finally {
    t.mock.timers.reset();
    prompt.resolve();
    await pending;
  }
});

test("slow preflight can complete before the first provider turn", async () => {
  let run = async () => {};
  const harness = runnerHarness({ prompt: () => run() });
  run = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    const completed = assistantTextMessage("completed after preflight");
    harness.emit({ type: "turn_start" });
    harness.messages.push(completed);
    harness.emit({ type: "message_end", message: completed });
  };

  const outcome = await runHarnessAgent(harness);

  assert.equal(outcome.ok, true);
  assert.equal(outcome.output, "completed after preflight");
  assert.equal(harness.aborts(), 0);
});

test("model-visible deltas preserve assistant completion", async () => {
  let run = async () => {};
  const harness = runnerHarness({ prompt: () => run() });
  run = async () => {
    const partial = assistantTextMessage("");
    harness.emit({ type: "turn_start" });
    harness.emit({ type: "message_start", message: partial });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const progressing = assistantTextMessage("working");
    harness.emit({
      type: "message_update",
      message: progressing,
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "working",
        partial: progressing,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const completed = assistantTextMessage("done");
    harness.messages.push(completed);
    harness.emit({ type: "message_end", message: completed });
  };

  const outcome = await runHarnessAgent(harness);

  assert.equal(outcome.ok, true);
  assert.equal(outcome.output, "done");
  assert.equal(harness.aborts(), 0);
});

test("cleanup timeout is surfaced instead of reporting agent success", async () => {
  const harness = runnerHarness({ shutdown: () => new Promise(() => {}) });
  const outcome = await runHarnessAgent(harness, { shutdownTimeoutMs: 5 });
  assert.equal(outcome.ok, false);
  assert.match(outcome.error ?? "", /cleanup failed.*shutdown timed out/i);
  assert.equal(harness.disposals(), 1);
});

test("structured role children keep their terminating tool without widening capabilities", () => {
  assert.deepEqual(workflowChildTools(["read", "rg"], true), [
    "read",
    "rg",
    "structured_output",
  ]);
  assert.deepEqual(workflowChildTools(["read"], false), ["read"]);
  assert.equal(
    workflowChildTools(undefined, true),
    undefined,
    "an untyped child must retain its normal inherited tool set",
  );
});

test("workflow agents reject a missing declared tool before prompting", async () => {
  await withTempDir(async (cwd) => {
    const settingsManager = SettingsManager.inMemory(undefined, {
      projectTrusted: false,
    });
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: path.join(cwd, "agent"),
      settingsManager,
      extensionFactories: [
        (pi) => {
          pi.registerTool({
            name: "available_fixture_tool",
            label: "Available fixture tool",
            description: "fixture",
            parameters: Type.Object({}),
            async execute() {
              return {
                content: [{ type: "text", text: "ok" }],
                details: {},
              };
            },
          });
        },
      ],
    });
    await loader.reload();
    const model = {
      provider: "fixture",
      id: "fixture-model",
      name: "Fixture Model",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8_192,
      maxTokens: 1_024,
    } as NonNullable<Parameters<typeof runAgent>[0]["model"]>;
    const outcome = await runAgent({
      prompt: "must never reach the provider",
      model,
      cwd,
      loader,
      settingsManager,
      modelRegistry: {
        find: () => undefined,
      } as unknown as Parameters<typeof runAgent>[0]["modelRegistry"],
      tools: ["read", "available_fixture_tool", "missing_fixture_tool"],
    });

    assert.equal(outcome.ok, false);
    assert.match(
      outcome.error ?? "",
      /Failed to create agent session: Child tool preflight failed: requested tool "missing_fixture_tool" is unavailable after child extensions initialized/,
    );
    assert.deepEqual(outcome.transcript, []);
    assert.equal(outcome.usage.turns, 0);
  });
});

test("workflow child guards enforce the replay filesystem boundary", async () => {
  await withTempDir(async (cwd) => {
    let observations = 0;
    let violations = 0;
    const read = {
      name: "read",
      label: "read",
      description: "fixture",
      parameters: Type.Object({ path: Type.String() }),
      async execute(_toolCallId: string, _params: { path: string }) {
        observations++;
        return {
          content: [{ type: "text" as const, text: "observed" }],
          details: {},
        };
      },
    } satisfies ToolDefinition;
    const session = {
      getAllTools: () => [
        {
          name: "read",
          sourceInfo: createSyntheticSourceInfo("<builtin:read>", {
            source: "builtin",
          }),
        },
      ],
      getToolDefinition: () => read,
      subscribe: () => () => {},
    };
    const { dispose: unsubscribe } = guardWorkflowChildTools(session, 1_000, {
      repositoryRoot: cwd,
      cwd,
      onViolation: () => {
        violations++;
      },
    });

    assert.equal(
      (await read.execute("local", { path: "." })).content[0]?.text,
      "observed",
    );
    await assert.rejects(
      read.execute("external", { path: path.dirname(cwd) }),
      /Replay filesystem boundary blocked/,
    );
    assert.equal(observations, 1);
    assert.equal(violations, 1);
    unsubscribe();
  });
});

test("workflow children guard structured, normal, and dynamically registered tools", async () => {
  const structuredResult = {
    content: [{ type: "text" as const, text: "recorded" }],
    details: { value: "fixture" },
    terminate: true,
  };
  const structured = {
    name: "structured_output",
    label: "Structured Output",
    description: "fixture",
    parameters: Type.Object({}),
    async execute() {
      return structuredResult;
    },
  } satisfies ToolDefinition;
  const definitions = new Map<string, ToolDefinition>([
    [structured.name, structured],
  ]);
  let listener: AgentSessionEventListener | undefined;
  const session = {
    getAllTools: () => [...definitions.keys()].map((name) => ({ name })),
    getToolDefinition: (name: string) => definitions.get(name),
    subscribe(next: AgentSessionEventListener) {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
  };

  const { dispose: unsubscribe } = guardWorkflowChildTools(session, 10);
  assert.equal(await structured.execute(), structuredResult);

  let dynamicSignal: AbortSignal | undefined;
  const dynamic = {
    name: "dynamic_fixture",
    label: "Dynamic Fixture",
    description: "fixture",
    parameters: Type.Object({}),
    async execute(
      _toolCallId: string,
      _params: Record<string, never>,
      signal?: AbortSignal,
    ) {
      dynamicSignal = signal;
      return new Promise<never>(() => {});
    },
  } satisfies ToolDefinition;
  const originalDynamicExecute = dynamic.execute;
  definitions.set(dynamic.name, dynamic);
  listener?.({ type: "agent_start" });
  assert.notEqual(dynamic.execute, originalDynamicExecute);

  await assert.rejects(
    dynamic.execute("fixture", {}, undefined),
    /Tool call "dynamic_fixture" timed out after 10 ms\./,
  );
  assert.equal(dynamicSignal?.aborted, true);
  unsubscribe();
});

test("runAgent captures tools absent from messages and classifies cancellation independently", async () => {
  let respond = () => {};
  const controller = new AbortController();
  const harness = runnerHarness({ prompt: async () => respond() });
  respond = () => {
    harness.emit({
      type: "tool_execution_start",
      toolCallId: "observed-only",
      toolName: "read",
      args: { private: "secret" },
    });
    harness.emit({
      type: "tool_execution_end",
      toolCallId: "observed-only",
      toolName: "read",
      result: {
        content: [{ type: "text", text: "secret output" }],
        details: {},
      },
      isError: false,
    });
    harness.emit({
      type: "tool_execution_start",
      toolCallId: "unfinished",
      toolName: "read",
      args: {},
    });
    controller.abort(new Error("fixture cancellation"));
  };
  const outcome = await runHarnessAgent(harness, { signal: controller.signal });
  assert.equal(outcome.timing?.summary.tools.started, 2);
  assert.equal(outcome.timing?.summary.tools.paired, 1);
  assert.equal(outcome.timing?.summary.tools.unclosedStarts, 1);
  assert.equal(outcome.timing?.summary.outcome, "cancelled");
  assert.equal(outcome.timing?.summary.coverage, "partial-tool-events");
  assert.equal(outcome.transcript.length, 0);
  assert.ok(!JSON.stringify(outcome.timing).includes("secret"));
});

test("late Pi workflow tool retaining execution after timeout keeps admission until settlement", async () => {
  await withTempDir(async (cwd) => {
    const admission = new ChildExecutionAdmission({ maxActive: 1 });
    const controller = new RunController(undefined, 1, 1, admission);
    const settingsManager = SettingsManager.inMemory();
    let host!: ExtensionAPI;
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
        childToolGuard,
      ],
    });
    await loader.reload();
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
    });
    const stop = deferred<void>();
    let disposed = false;
    let aborted = false;
    const outcome = await controller.schedule(async (signal, retain) => {
      const result = await runAgent({
        prompt: "test",
        cwd,
        settingsManager,
        loader,
        tools: ["late"],
        inheritedTools: true,
        signal,
        toolCallTimeoutMs: 5,
        modelRegistry: {} as Parameters<typeof runAgent>[0]["modelRegistry"],
        sessionFactory: async (options) => {
          const { session } = await createAgentSession({
            ...options,
            agentDir: cwd,
            modelRuntime,
          });
          const dispose = session.dispose.bind(session);
          session.dispose = () => {
            disposed = true;
            dispose();
          };
          session.prompt = async () => {
            host.registerTool({
              name: "late",
              label: "late",
              description: "late",
              parameters: Type.Object({}),
              async execute(_, __, signal) {
                signal?.addEventListener("abort", () => {
                  aborted = true;
                });
                await stop.promise;
                return { content: [], details: {} };
              },
            });
            session.agent.state.messages = [assistantTextMessage("before")];
            const call = await session.extensionRunner
              .createToolContext("parent", undefined)
              .executeTool("late", {});
            assert.match(JSON.stringify(call.result.content), /timed out/);
            session.agent.state.messages.push(
              assistantTextMessage("handled timeout"),
            );
          };
          return { session };
        },
      });
      if (result.retainAdmissionLease) retain(result.lateSessionQuiescence);
      return result;
    });
    assert.equal(aborted, true, outcome.error ?? "tool was not aborted");
    assert.equal(outcome.ok, false);
    assert.match(
      outcome.quiescenceError ?? "",
      /tool execution did not settle/,
    );
    assert.equal(admission.snapshot().held, 1);
    assert.equal(disposed, false);
    stop.resolve();
    assert.equal(await outcome.lateSessionQuiescence, true);
    assert.equal(disposed, true);
    assert.equal(admission.snapshot().held, 0);
  });
});
