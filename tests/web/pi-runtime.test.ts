import { registerExecutionControl } from "../../extensions/shared/execution-control.ts";
import { createExecutionAuthority } from "../../extensions/shared/execution-authority.ts";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Agent } from "@earendil-works/pi-agent-core";
import type {
  AgentSessionServices,
  ExtensionAPI,
  PromptOptions,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { registerPlanControl } from "../../extensions/plan-mode/control.ts";
import { sessionChildExecutionAdmission } from "../../extensions/shared/child-execution-admission.ts";
import { jsonByteLength } from "../../web/protocol/types.ts";
import {
  createCommandDiscoveryBridge,
  registerCommandDiscoveryBridge,
} from "../../web/runtime/command-discovery.ts";
import { PiWebRuntime } from "../../web/runtime/pi-runtime.ts";
import { matchesSessionIdentity } from "../../web/runtime/session-identity.ts";
import {
  type WebRuntimeEvent,
  WebRuntimeRequestError,
} from "../../web/runtime/types.ts";
import { acquireWebHostLease } from "../../web/runtime/web-host-lease.ts";

type Trace = {
  commandId: string;
  sessionId: string;
  startedAt: number;
  started: boolean;
  queued: boolean;
  userMessageObserved?: boolean;
  epoch?: number;
  outcome?: "completed" | "cancelled" | "failed" | "uncertain";
};

type RuntimeHarness = {
  runtime: { session: object; dispose?: () => Promise<void> };
  activePromptTrace?: Trace;
  pendingPromptTraces: Trace[];
  listeners: Set<(event: WebRuntimeEvent) => void>;
  nextTurnEpoch: number;
  terminalTurnKeys: Set<string>;
  turnSettlementWaiters: Map<string, Set<(settlement: unknown) => void>>;
  turnAbortOperations: Map<string, Promise<unknown>>;
};

function deferred() {
  let resolve: () => void = () => undefined;
  let reject: (error?: unknown) => void = () => undefined;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function copiedSessionManagers(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "openpi-copied-runtime-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const originalPath = join(directory, "original.jsonl");
  const copiedPath = join(directory, "copied.jsonl");
  await writeFile(
    originalPath,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: "copied-session",
      timestamp: new Date().toISOString(),
      cwd: directory,
    })}\n`,
  );
  await copyFile(originalPath, copiedPath);
  const original = SessionManager.open(originalPath);
  const copied = SessionManager.open(copiedPath);
  assert.equal(original.getSessionId(), copied.getSessionId());
  assert.notEqual(original.getSessionFile(), copied.getSessionFile());
  return { original, copied, originalPath, copiedPath };
}

function assertSessionConflict(error: unknown) {
  assert.ok(error instanceof WebRuntimeRequestError);
  assert.equal(error.code, "SESSION_CONFLICT");
  assert.equal(error.statusCode, 409);
  return true;
}

test("Session identity normalizes file paths and keeps copied files distinct", async (t) => {
  const { original, copied, originalPath } = await copiedSessionManagers(t);
  const expected = {
    expectedSessionId: original.getSessionId(),
    expectedSessionPath: originalPath.replace(
      "original.jsonl",
      "unused/../original.jsonl",
    ),
  };
  assert.equal(matchesSessionIdentity(original, expected), true);
  assert.equal(matchesSessionIdentity(copied, expected), false);
  assert.equal(
    matchesSessionIdentity(original, {
      ...expected,
      expectedSessionId: "different-session",
    }),
    false,
  );
});

test("an in-memory Session accepts only its own current identity token", () => {
  const session = SessionManager.inMemory(process.cwd());
  assert.equal(session.getSessionFile(), undefined);
  assert.equal(
    matchesSessionIdentity(session, {
      expectedSessionId: session.getSessionId(),
      expectedSessionPath: `current:${session.getSessionId()}`,
    }),
    true,
  );
  assert.equal(
    matchesSessionIdentity(session, {
      expectedSessionPath: "current:another-session",
    }),
    false,
  );
  assert.equal(matchesSessionIdentity(session), true);
});

test("projects current Pi token and context statistics without inference", () => {
  const sessionManager = SessionManager.inMemory();
  const valid = {
    input: 53000,
    output: 13000,
    cacheRead: 480000,
    cacheWrite: 2000,
    totalTokens: 548000,
    cost: { input: 0.2, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.2 },
  };
  for (const record of [
    { input: 1 },
    { ...valid, input: -1 },
    { ...valid, output: NaN },
    { ...valid, cost: { ...valid.cost, total: Infinity } },
    valid,
  ]) {
    sessionManager.appendUsage(
      "subagent",
      "fixture",
      "model",
      record as typeof valid,
    );
  }
  const session = Object.assign(Object.create(AgentSession.prototype), {
    sessionManager,
    getContextUsage: () => ({
      tokens: 43520,
      contextWindow: 272000,
      percent: 16,
    }),
  });
  const usage = PiWebRuntime.prototype.getSessionUsage.call({
    runtime: { session },
  } as unknown as PiWebRuntime);
  assert.deepEqual(usage, {
    cost: 0.2,
    input: 53_000,
    output: 13_000,
    cacheRead: 480_000,
    cacheWrite: 2_000,
    total: 548_000,
    context: {
      tokens: 43_520,
      contextWindow: 272_000,
      percent: 16,
    },
  });
});

function promptSession(sessionId: string) {
  const calls: Array<{
    content: string;
    options: PromptOptions;
    run: ReturnType<typeof deferred>;
  }> = [];
  const listeners = new Set<
    (event: {
      type: "queue_update";
      steering: string[];
      followUp: string[];
    }) => void
  >();
  let followUpMessages: string[] = [];
  let steeringMessages: string[] = [];
  const steeringCalls: Array<{ content: string; images?: unknown[] }> = [];
  return {
    isStreaming: false,
    isCompacting: false,
    isRetrying: false,
    state: { pendingToolCalls: new Set<string>() },
    get isIdle() {
      return !this.isStreaming && !this.isCompacting;
    },
    pendingMessageCount: 0,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: (): string | undefined => undefined,
      getBranch: (): SessionEntry[] => [],
      appendCustomEntry: (_customType: string, _data?: unknown) =>
        "fixture-entry",
    },
    abort: async (): Promise<void> => undefined,
    subscribe(
      listener: (event: {
        type: "queue_update";
        steering: string[];
        followUp: string[];
      }) => void,
    ) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getFollowUpMessages: () => followUpMessages,
    getSteeringMessages: () => steeringMessages,
    async steer(content: string, images?: unknown[]) {
      steeringCalls.push({ content, images });
      steeringMessages.push(content);
      for (const listener of listeners) {
        listener({
          type: "queue_update",
          steering: steeringMessages,
          followUp: followUpMessages,
        });
      }
      return "queued" as const;
    },
    clearQueue() {
      const steering = steeringMessages;
      followUpMessages = [];
      steeringMessages = [];
      return { steering, followUp: [] };
    },
    emitFollowUpQueue(messages: string[]) {
      followUpMessages = messages;
      for (const listener of listeners) {
        listener({
          type: "queue_update",
          steering: steeringMessages,
          followUp: messages,
        });
      }
    },
    prompt(content: string, options: PromptOptions) {
      const run = deferred();
      calls.push({ content, options, run });
      return run.promise;
    },
    calls,
    steeringCalls,
  };
}

type PromptSession = ReturnType<typeof promptSession>;
type FakeAgentRuntime = {
  session: PromptSession;
  services?: AgentSessionServices;
  dispose: () => Promise<void>;
};
type PromptRuntimeHarness = {
  setPlanMode: PiWebRuntime["setPlanMode"];
  preparePlanImplementation: PiWebRuntime["preparePlanImplementation"];
  listCommands: PiWebRuntime["listCommands"];
  runtime: FakeAgentRuntime;
  listeners: Set<(event: WebRuntimeEvent) => void>;
  retainedRuntimes: Set<FakeAgentRuntime>;
  retainedSubscriptions: Map<FakeAgentRuntime, () => void>;
  inFlightRuntimes: Map<FakeAgentRuntime, number>;
  promptOperations: Set<Promise<void>>;
  runtimeOperations: Set<Promise<void>>;
  historyForkReceipts: Map<string, never>;
  candidateRuntimes: Set<FakeAgentRuntime>;
  runtimeDisposals: Set<Promise<void>>;
  runtimeDisposalFailure?: unknown;
  runtimeDisposalPromises: WeakMap<FakeAgentRuntime, Promise<void>>;
  promptAdmission: Promise<void>;
  pendingPromptTraces: Trace[];
  activePromptTrace?: Trace;
  nextTurnEpoch: number;
  terminalTurnKeys: Set<string>;
  turnSettlementWaiters: Map<string, Set<(settlement: unknown) => void>>;
  turnAbortOperations: Map<string, Promise<unknown>>;
  controllerMutation: Promise<void>;
  disposed: boolean;
  hasSelectedWorkspace: boolean;
  dispatcherLease: { release: () => Promise<void> };
  webHostLease: { release: () => Promise<void> };
  sendPrompt: PiWebRuntime["sendPrompt"];
  cancelTurn: PiWebRuntime["cancelTurn"];
  subscribe: PiWebRuntime["subscribe"];
  dispose: PiWebRuntime["dispose"];
};

type LifecycleSession = {
  isStreaming: boolean;
  readonly isIdle: boolean;
  sessionManager: { getSessionId: () => string };
  bindExtensions: (bindings?: { mode?: string }) => Promise<void>;
  bindModes: string[];
  abort: () => Promise<void>;
  subscribe: (listener: (event: { type: string }) => void) => () => void;
  binds: number;
  subscriptions: number;
  unsubscribes: number;
  aborts: number;
};

type LifecycleRuntime = {
  session: LifecycleSession;
  cwd: string;
  setRebindSession: (
    listener: (replacement: LifecycleSession) => Promise<void>,
  ) => void;
  rebindSession?: (replacement: LifecycleSession) => Promise<void>;
  dispose: () => Promise<void>;
  disposals: number;
};

type LifecycleHarness = {
  runtime: LifecycleRuntime;
  unsubscribeSession?: () => void;
  listeners: Set<(event: WebRuntimeEvent) => void>;
  retainedRuntimes: Set<LifecycleRuntime>;
  retainedSubscriptions: Map<LifecycleRuntime, () => void>;
  inFlightRuntimes: Map<LifecycleRuntime, number>;
  runtimeDisposalPromises: WeakMap<LifecycleRuntime, Promise<void>>;
  runtimeDisposals: Set<Promise<void>>;
  promptOperations: Set<Promise<void>>;
  runtimeOperations: Set<Promise<void>>;
  historyForkReceipts: Map<string, never>;
  candidateRuntimes: Set<LifecycleRuntime>;
  pendingPromptTraces: Trace[];
  activePromptTrace?: Trace;
  turnAbortOperations: Map<string, Promise<unknown>>;
  disposed: boolean;
  dispatcherLease: { release: () => Promise<void> };
  webHostLease: { release: () => Promise<void> };
  webSessionDirectory: string;
  dispose: PiWebRuntime["dispose"];
  newSession: PiWebRuntime["newSession"];
  switchSession: PiWebRuntime["switchSession"];
};

function lifecycleSession(
  sessionId: string,
  isStreaming: boolean,
  initialBinds = 1,
) {
  const session: LifecycleSession = {
    isStreaming,
    get isIdle() {
      return !this.isStreaming;
    },
    sessionManager: { getSessionId: () => sessionId },
    binds: initialBinds,
    subscriptions: 0,
    unsubscribes: 0,
    aborts: 0,
    bindModes: [],
    async bindExtensions(bindings?: { mode?: string }) {
      session.binds += 1;
      session.bindModes.push(bindings?.mode ?? "");
    },
    async abort() {
      session.aborts += 1;
    },
    subscribe() {
      session.subscriptions += 1;
      return () => {
        session.unsubscribes += 1;
      };
    },
  };
  return session;
}

function lifecycleRuntime(session: LifecycleSession) {
  const runtime: LifecycleRuntime = {
    session,
    cwd: "/workspace",
    setRebindSession(listener) {
      runtime.rebindSession = listener;
    },
    disposals: 0,
    async dispose() {
      runtime.disposals += 1;
    },
  };
  return runtime;
}

function lifecycleHarness(runtime: LifecycleRuntime) {
  const harness = Object.create(
    PiWebRuntime.prototype,
  ) as unknown as LifecycleHarness;
  harness.runtime = runtime;
  harness.listeners = new Set();
  harness.retainedRuntimes = new Set();
  harness.retainedSubscriptions = new Map();
  harness.inFlightRuntimes = new Map();
  harness.runtimeDisposalPromises = new WeakMap();
  harness.runtimeDisposals = new Set();
  harness.promptOperations = new Set();
  harness.runtimeOperations = new Set();
  harness.historyForkReceipts = new Map<string, never>();
  harness.candidateRuntimes = new Set();
  harness.pendingPromptTraces = [];
  harness.turnAbortOperations = new Map();
  harness.disposed = false;
  harness.dispatcherLease = { release: async () => undefined };
  harness.webHostLease = { release: async () => undefined };
  harness.webSessionDirectory = join(tmpdir(), "openpi-test-sessions");
  return harness;
}

test("an unbound runtime rejects prompts before touching its bootstrap Session", async () => {
  const session = promptSession("bootstrap-session");
  const runtime = promptHarness(session);
  runtime.hasSelectedWorkspace = false;

  await assert.rejects(
    runtime.sendPrompt("must not run"),
    (error: unknown) =>
      error instanceof WebRuntimeRequestError &&
      error.code === "WORKSPACE_REQUIRED" &&
      error.statusCode === 409,
  );
  assert.equal(session.calls.length, 0);
});

function promptHarness(session: ReturnType<typeof promptSession>) {
  const harness = Object.create(
    PiWebRuntime.prototype,
  ) as unknown as PromptRuntimeHarness;
  harness.runtime = { session, dispose: async () => undefined };
  harness.listeners = new Set();
  harness.retainedRuntimes = new Set();
  harness.retainedSubscriptions = new Map();
  harness.inFlightRuntimes = new Map();
  harness.promptOperations = new Set();
  harness.runtimeOperations = new Set();
  harness.historyForkReceipts = new Map<string, never>();
  harness.candidateRuntimes = new Set();
  harness.runtimeDisposals = new Set();
  harness.runtimeDisposalPromises = new WeakMap();
  harness.promptAdmission = Promise.resolve();
  harness.pendingPromptTraces = [];
  harness.nextTurnEpoch = 0;
  harness.terminalTurnKeys = new Set();
  harness.turnSettlementWaiters = new Map();
  harness.turnAbortOperations = new Map();
  harness.controllerMutation = Promise.resolve();
  harness.disposed = false;
  harness.hasSelectedWorkspace = true;
  harness.dispatcherLease = { release: async () => undefined };
  harness.webHostLease = { release: async () => undefined };
  return harness;
}

function finishCompaction(
  runtime: PromptRuntimeHarness,
  session: PromptSession,
  detail: Record<string, unknown> = {},
) {
  session.isCompacting = false;
  (
    runtime as unknown as {
      observeCompaction(session: object, event: object): void;
    }
  ).observeCompaction(session, { type: "compaction_end", ...detail });
}

test("native steering is admitted to the exact active turn and projects its actual queue", async () => {
  const session = promptSession("steering");
  session.isStreaming = true;
  const runtime = promptHarness(session);
  runtime.activePromptTrace = {
    commandId: "running",
    sessionId: "steering",
    startedAt: 1,
    started: true,
    queued: false,
    epoch: 4,
  };
  const image = {
    data: "aGVsbG8=",
    mimeType: "image/png" as const,
    name: "instruction.png",
  };
  const receipt = await runtime.sendPrompt("use this approach", {
    commandId: "instruction",
    streamingBehavior: "steer",
    expectedTurnCommandId: "running",
    expectedSessionId: "steering",
    expectedSessionPath: "current:steering",
    images: [image],
  });
  assert.deepEqual(receipt, {
    pendingFollowUps: 0,
    pendingSteering: 1,
    delivery: "steer",
  });
  assert.equal(session.calls.length, 0);
  assert.deepEqual(session.steeringCalls, [
    { content: "use this approach", images: [{ type: "image", ...image }] },
  ]);
  const execution = (runtime as unknown as PiWebRuntime).getSessionExecution(
    "steering",
    "current:steering",
  );
  assert.equal(execution.activeTurn?.commandId, "running");
  assert.equal(execution.pendingFollowUps, 0);
  assert.deepEqual(execution.steeringMessages, ["use this approach"]);
  assert.equal(execution.pendingSteering, 1);
  await Promise.all(runtime.promptOperations);
});

test("stale, compacting and cancelling steering targets reject without turning the draft into a prompt", async () => {
  for (const reason of [
    "stale",
    "compacting",
    "cancelling",
    "finished",
    "plan",
  ] as const) {
    const session = promptSession("steering");
    session.isStreaming = reason !== "finished";
    session.isCompacting = reason === "compacting";
    const runtime = promptHarness(session);
    runtime.activePromptTrace = {
      commandId: "running",
      sessionId: "steering",
      startedAt: 1,
      started: true,
      queued: false,
      epoch: 4,
    };
    if (reason === "cancelling")
      runtime.turnAbortOperations.set(
        "steering\u0000running\u00004",
        Promise.resolve(),
      );
    await assert.rejects(
      runtime.sendPrompt("keep this draft", {
        commandId: "instruction",
        streamingBehavior: "steer",
        expectedTurnCommandId: reason === "stale" ? "previous" : "running",
        ...(reason === "plan" ? { planRevision: "plan-revision" } : {}),
      }),
      (error) =>
        error instanceof WebRuntimeRequestError &&
        error.code === "TURN_CONFLICT",
    );
    assert.equal(session.calls.length, 0, reason);
    assert.equal(session.steeringCalls.length, 0, reason);
  }
});

test("steering rechecks its target after waiting for an earlier prompt admission", async () => {
  const session = promptSession("steering");
  session.isStreaming = true;
  const runtime = promptHarness(session);
  runtime.activePromptTrace = {
    commandId: "running",
    sessionId: "steering",
    startedAt: 1,
    started: true,
    queued: false,
    epoch: 4,
  };
  const earlier = deferred();
  runtime.promptAdmission = earlier.promise;
  const admission = runtime.sendPrompt("do not start a new turn", {
    commandId: "instruction",
    streamingBehavior: "steer",
    expectedTurnCommandId: "running",
  });
  session.isStreaming = false;
  runtime.activePromptTrace = undefined;
  earlier.resolve();
  await assert.rejects(
    admission,
    (error) =>
      error instanceof WebRuntimeRequestError && error.code === "TURN_CONFLICT",
  );
  assert.equal(session.calls.length, 0);
  assert.equal(session.steeringCalls.length, 0);
  await Promise.all(runtime.promptOperations);
});

test("a retained compaction follow-up queue does not convert current-turn steering into another follow-up", async () => {
  const session = promptSession("steering");
  session.isCompacting = true;
  const runtime = promptHarness(session);
  await runtime.sendPrompt("the next task", { commandId: "follow-up" });
  session.isCompacting = false;
  session.isStreaming = true;
  runtime.activePromptTrace = {
    commandId: "running",
    sessionId: "steering",
    startedAt: 1,
    started: true,
    queued: false,
    epoch: 4,
  };
  const receipt = await runtime.sendPrompt("current instruction", {
    commandId: "instruction",
    streamingBehavior: "steer",
    expectedTurnCommandId: "running",
  });
  assert.deepEqual(receipt, {
    pendingFollowUps: 0,
    pendingSteering: 1,
    delivery: "steer",
  });
  const execution = (runtime as unknown as PiWebRuntime).getSessionExecution(
    "steering",
    "current:steering",
  );
  assert.deepEqual(execution.queuedMessages, ["the next task"]);
  assert.deepEqual(execution.steeringMessages, ["current instruction"]);
  assert.equal(session.calls.length, 0);
  await Promise.all(runtime.promptOperations);
});

test("compaction-held messages preserve order and images through native admission", async () => {
  const session = promptSession("queue");
  const runtime = promptHarness(session);
  const api = runtime as unknown as PiWebRuntime;
  const events: WebRuntimeEvent[] = [];
  runtime.subscribe((event) => events.push(event));
  session.isCompacting = true;
  const image = {
    data: "aGVsbG8=",
    mimeType: "image/png" as const,
    name: "queued-diagram.png",
  };
  assert.deepEqual(
    await runtime.sendPrompt("first", { commandId: "q1", images: [image] }),
    {
      state: "held",
      pendingFollowUps: 1,
    },
  );
  await runtime.sendPrompt("second", { commandId: "q2" });
  assert.equal(session.calls.length, 0);
  assert.deepEqual(
    api.getSessionExecution("queue", "current:queue").queuedMessages,
    ["first", "second"],
  );
  finishCompaction(runtime, session);
  await new Promise(setImmediate);
  assert.equal(session.calls.length, 1);
  assert.equal(session.calls[0]!.content, "first");
  assert.equal(
    events.some((event) => event.type === "prompt_accepted"),
    false,
  );
  assert.deepEqual(
    (session.calls[0]!.options as { images: unknown[] }).images,
    [{ type: "image", ...image }],
  );
  session.isStreaming = true;
  session.calls[0]!.options.preflightResult!("started");
  await new Promise(setImmediate);
  assert.equal(session.calls[1]!.content, "second");
  assert.equal(
    (session.calls[1]!.options as { streamingBehavior: string })
      .streamingBehavior,
    "followUp",
  );
  session.emitFollowUpQueue(["second"]);
  session.calls[1]!.options.preflightResult!("queued");
  await new Promise(setImmediate);
  assert.deepEqual(
    api.getSessionExecution("queue", "current:queue").queuedMessages,
    ["second"],
  );
  assert.deepEqual(
    events
      .filter((event) => event.type === "prompt_accepted")
      .map((event) => [
        event.detail?.commandId,
        event.detail?.sessionId,
        event.detail?.sessionPath,
      ]),
    [
      ["q1", "queue", "current:queue"],
      ["q2", "queue", "current:queue"],
    ],
  );
  for (const call of session.calls) call.run.resolve();
  await Promise.all(runtime.promptOperations);
});

test("shutting down a runtime with a held prompt never dispatches it or claims Pi acceptance", async () => {
  const session = promptSession("restart");
  const runtime = promptHarness(session);
  const events: WebRuntimeEvent[] = [];
  runtime.subscribe((event) => events.push(event));
  session.isCompacting = true;
  assert.equal(
    (await runtime.sendPrompt("keep my draft", { commandId: "held" })).state,
    "held",
  );
  await runtime.dispose();
  finishCompaction(runtime, session);
  await new Promise(setImmediate);
  assert.deepEqual(session.calls, []);
  assert.equal(
    events.some((event) => event.type === "prompt_accepted"),
    false,
  );
  const restarted = promptHarness(
    promptSession("restart"),
  ) as unknown as PiWebRuntime;
  assert.equal(
    restarted.getSessionExecution("restart", "current:restart")
      .pendingFollowUps,
    0,
  );
});

test("streaming message updates project their content once during a traced prompt", () => {
  const session = promptSession("stream");
  const runtime = promptHarness(session);
  runtime.activePromptTrace = {
    commandId: "streaming",
    sessionId: "stream",
    startedAt: 1,
    started: true,
    queued: false,
  };
  let contentReads = 0;
  const events: WebRuntimeEvent[] = [];
  runtime.subscribe((event) => events.push(event));
  (
    runtime as unknown as { projectEvent(session: object, event: object): void }
  ).projectEvent(session, {
    type: "message_update",
    message: {
      role: "assistant",
      get content() {
        contentReads++;
        return [{ type: "text", text: "streamed answer" }];
      },
    },
  });
  // Snapshot reads `content` exactly once at emit time (immutable even if the
  // producer mutates streaming blocks in place before WebHost flushes), while
  // memoizing the deferred `projectMessage()` result across repeated reads.
  assert.equal(contentReads, 1);
  assert.equal(events[0]?.type, "message_update");
  assert.equal(
    (events[0]?.detail?.message as { content?: string }).content,
    "streamed answer",
  );
  assert.equal(
    (events[0]?.detail?.message as { content?: string }).content,
    "streamed answer",
  );
  assert.equal(contentReads, 1);
});

test("compaction and admission failure retain queued text until explicit retry or clear", async () => {
  const session = promptSession("retry");
  const runtime = promptHarness(session);
  const api = runtime as unknown as PiWebRuntime;
  const identity = { sessionId: "retry", sessionPath: "current:retry" };
  const events: WebRuntimeEvent[] = [];
  runtime.subscribe((event) => events.push(event));
  session.isCompacting = true;
  await runtime.sendPrompt("retained draft", { commandId: "retry-1" });
  finishCompaction(runtime, session, { errorMessage: "provider unavailable" });
  await new Promise(setImmediate);
  assert.equal(session.calls.length, 0);
  assert.equal(
    api.getSessionExecution(identity.sessionId, identity.sessionPath)
      .promptQueueBlocked,
    true,
  );
  api.updatePromptQueue({ ...identity, action: "retry" });
  await new Promise(setImmediate);
  session.calls[0]!.run.reject(new Error("provider unavailable"));
  await new Promise(setImmediate);
  assert.deepEqual(
    api.getSessionExecution(identity.sessionId, identity.sessionPath)
      .queuedMessages,
    ["retained draft"],
  );
  assert.equal(runtime.activePromptTrace, undefined);
  assert.equal(
    events.some((event) => event.type === "prompt_failed"),
    false,
  );
  assert.deepEqual(
    events
      .filter((event) => event.type === "prompt_blocked")
      .map((event) => event.detail),
    Array.from({ length: 2 }, () => ({
      ...identity,
      commandId: "retry-1",
      fromCompactionQueue: true,
    })),
  );
  const heldWhileBlocked = await runtime.sendPrompt("second draft", {
    commandId: "retry-2",
  });
  assert.equal(heldWhileBlocked.state, "blocked");
  api.updatePromptQueue({
    ...identity,
    action: "discard",
    commandId: "retry-2",
  });
  assert.deepEqual(
    api.getSessionExecution(identity.sessionId, identity.sessionPath)
      .queuedMessages,
    ["retained draft"],
  );
  assert.ok(
    events.some(
      (event) =>
        event.type === "prompt_discarded" &&
        event.detail?.commandId === "retry-2",
    ),
  );
  api.updatePromptQueue({ ...identity, action: "retry" });
  await new Promise(setImmediate);
  assert.equal(session.calls[1]!.content, "retained draft");
  session.emitFollowUpQueue(["retained draft"]);
  session.calls[1]!.options.preflightResult!("queued");
  session.calls[1]!.run.resolve();
  await new Promise(setImmediate);
  api.updatePromptQueue({ ...identity, action: "clear" });
  assert.deepEqual(session.getFollowUpMessages(), []);
  assert.equal(runtime.activePromptTrace, undefined);
  assert.ok(
    events.some(
      (event) =>
        event.type === "prompt_discarded" &&
        event.detail?.commandId === "retry-1",
    ),
  );
});

test("held queues are bounded and validate exact Session identity before acceptance", async () => {
  const session = promptSession("bounded");
  const runtime = promptHarness(session);
  const api = runtime as unknown as PiWebRuntime;
  session.isCompacting = true;
  await assert.rejects(
    runtime.sendPrompt("wrong", { expectedSessionId: "other" }),
    /active Web session/,
  );
  await assert.rejects(
    runtime.sendPrompt("wrong", {
      expectedSessionId: "bounded",
      expectedSessionPath: "/copied.jsonl",
    }),
    /active Web session/,
  );
  await assert.rejects(
    runtime.sendPrompt("x".repeat(16 * 1024 * 1024)),
    /queue is full/,
  );
  for (let index = 0; index < 16; index++)
    await runtime.sendPrompt(`message ${index}`);
  await assert.rejects(runtime.sendPrompt("overflow"), /queue is full/);
  assert.equal(
    api.getSessionExecution("bounded", "current:bounded").pendingFollowUps,
    16,
  );
  assert.throws(
    () =>
      api.updatePromptQueue({
        sessionId: "bounded",
        sessionPath: "/copied.jsonl",
        action: "clear",
      }),
    /active Web session/,
  );
  api.updatePromptQueue({
    sessionId: "bounded",
    sessionPath: "current:bounded",
    action: "clear",
  });
  finishCompaction(runtime, session);
  await new Promise(setImmediate);
  assert.equal(session.calls.length, 0);
  assert.equal(runtime.inFlightRuntimes.size, 0);
});

test("a held message stays with its retained runtime after switching Sessions", async () => {
  const session = promptSession("original");
  const runtime = promptHarness(session);
  const original = runtime.runtime;
  session.isCompacting = true;
  await runtime.sendPrompt("original only", { commandId: "original-command" });
  runtime.retainedRuntimes.add(original);
  const other = promptSession("other");
  runtime.runtime = { session: other, dispose: async () => undefined };
  finishCompaction(runtime, session);
  await new Promise(setImmediate);
  assert.equal(session.calls[0]!.content, "original only");
  assert.equal(other.calls.length, 0);
  session.calls[0]!.options.preflightResult!("started");
  session.calls[0]!.run.resolve();
  await new Promise(setImmediate);
  assert.equal(runtime.activePromptTrace, undefined);
  assert.equal(runtime.inFlightRuntimes.size, 0);
});

test("manual compaction uses Pi's compact lifecycle and holds concurrent sends", async () => {
  const session = promptSession("manual");
  const runtime = promptHarness(session);
  const api = runtime as unknown as PiWebRuntime;
  const compacted = deferred();
  let calls = 0;
  Object.assign(session, {
    compact: async () => {
      calls++;
      session.isCompacting = true;
      await compacted.promise;
      finishCompaction(runtime, session);
    },
  });
  await assert.rejects(
    api.compactSession({ sessionId: "manual", sessionPath: "/copied" }),
    /active Web session/,
  );
  const operation = api.compactSession({
    sessionId: "manual",
    sessionPath: "current:manual",
  });
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  await runtime.sendPrompt("after manual compact");
  assert.equal(session.calls.length, 0);
  compacted.resolve();
  await operation;
  await new Promise(setImmediate);
  assert.equal(session.calls[0]!.content, "after manual compact");
  session.calls[0]!.options.preflightResult!("started");
  session.calls[0]!.run.resolve();
  await Promise.all(runtime.promptOperations);
});

test("compaction is busy, accepts a held prompt, and projects native outcomes without Session writes", async () => {
  const session = promptSession("compacting-session");
  const runtime = promptHarness(session);
  const api = runtime as unknown as PiWebRuntime;
  // Private projection methods are exercised through their native subscriber seam.
  const projection = runtime as unknown as {
    projectEvent(session: object, event: object): void;
    getCompaction(
      session: object,
    ): { state: string; startedAt?: number; elapsedMs?: number } | undefined;
  };
  const events: WebRuntimeEvent[] = [];
  runtime.subscribe((event) => events.push(event));
  let writes = 0;
  session.sessionManager.appendCustomEntry = () => {
    writes++;
    return "unexpected";
  };
  session.isCompacting = true;
  assert.equal(api.isIdle(), false);
  assert.deepEqual(projection.getCompaction(session), { state: "running" });
  assert.deepEqual(
    await runtime.sendPrompt("extra", {
      expectedSessionId: "compacting-session",
    }),
    { pendingFollowUps: 1, state: "held" },
  );
  api.updatePromptQueue({
    sessionId: "compacting-session",
    sessionPath: "current:compacting-session",
    action: "clear",
  });
  assert.equal(session.calls.length, 0);
  for (const [detail, state] of [
    [{ result: { summary: "private summary" } }, "completed"],
    [{ aborted: true }, "cancelled"],
    [{ errorMessage: "private provider error" }, "failed"],
    [{}, "unchanged"],
  ] as const) {
    projection.projectEvent(session, {
      type: "compaction_start",
      reason: "overflow",
    });
    const running = projection.getCompaction(session)!;
    assert.equal(running.state, "running");
    assert.ok(running.startedAt! > 0);
    assert.ok(running.elapsedMs! >= 0);
    projection.projectEvent(session, {
      type: "compaction_end",
      reason: "overflow",
      result: undefined,
      aborted: false,
      willRetry: false,
      ...detail,
    });
    assert.equal(projection.getCompaction(session)?.state, state);
  }
  assert.equal(writes, 0);
  assert.equal(
    events.filter((event) => event.type === "session_progress").length,
    10,
  );
  assert.doesNotMatch(JSON.stringify(events), /private/);
  assert.equal(
    projection.getCompaction(promptSession("another-session")),
    undefined,
  );
  session.isCompacting = false;
  session.sessionManager.getSessionFile = () => "/different-copy.jsonl";
  assert.equal(projection.getCompaction(session), undefined);
  assert.equal(api.isIdle(), true);
});

test("compaction failure details remain bounded, redacted and local to the observed Session", () => {
  const session = promptSession("compaction-error");
  let path = "/tmp/compaction-error.jsonl";
  session.sessionManager.getSessionFile = () => path;
  const runtime = promptHarness(session);
  const api = runtime as unknown as PiWebRuntime;
  const errorMessage =
    "503 Service Unavailable\nhttp://127.0.0.1:8080/v1/responses Bearer fixture-secret; token=fixture-token";
  const projectedError =
    "503 Service Unavailable [redacted URL] Bearer [redacted]; token=[redacted]";
  finishCompaction(runtime, session, { errorMessage });
  const failed = { state: "failed", errorMessage: projectedError };
  assert.deepEqual(
    api.getSessionExecution("compaction-error", path).compaction,
    failed,
  );
  assert.deepEqual(
    api.getSessionExecution("compaction-error", path).compaction,
    failed,
  );
  assert.equal(
    api.getSessionExecution("compaction-error", "/tmp/copied.jsonl").compaction,
    undefined,
  );
  path = "/tmp/copied.jsonl";
  assert.equal(
    api.getSessionExecution("compaction-error", path).compaction,
    undefined,
  );
  path = "/tmp/compaction-error.jsonl";
  session.sessionManager.getSessionId = () => "different-session";
  assert.equal(
    api.getSessionExecution("different-session", path).compaction,
    undefined,
  );
  session.sessionManager.getSessionId = () => "compaction-error";
  const restarted = promptHarness(session) as unknown as PiWebRuntime;
  assert.equal(
    restarted.getSessionExecution("compaction-error", path).compaction,
    undefined,
  );
  finishCompaction(runtime, session, { aborted: true, errorMessage });
  assert.deepEqual(
    api.getSessionExecution("compaction-error", path).compaction,
    {
      state: "cancelled",
      errorMessage: projectedError,
    },
  );
  finishCompaction(runtime, session, {
    errorMessage: `${errorMessage}; ${"detail ".repeat(100)}`,
  });
  const bounded = api.getSessionExecution("compaction-error", path).compaction!
    .errorMessage!;
  assert.ok(bounded.length <= 512);
  assert.ok(bounded.endsWith("[truncated]"));
  assert.doesNotMatch(bounded, /fixture-secret|fixture-token|127\.0\.0\.1/);
  for (const detail of [
    {},
    { aborted: true },
    { result: { summary: "private summary" } },
  ]) {
    finishCompaction(runtime, session, detail);
    assert.equal(
      api.getSessionExecution("compaction-error", path).compaction
        ?.errorMessage,
      undefined,
    );
  }
  finishCompaction(runtime, session, { errorMessage });
  (
    runtime as unknown as { projectEvent(session: object, event: object): void }
  ).projectEvent(session, { type: "compaction_start", reason: "overflow" });
  assert.equal(
    api.getSessionExecution("compaction-error", path).compaction?.errorMessage,
    undefined,
  );
});

test("Plan control targets the active idle owned Session without admitting a prompt", async () => {
  const session = promptSession("session-a");
  const runtime = promptHarness(session);
  runtime.listCommands = () =>
    ({ commands: [{ name: "plan", support: "plan" }] }) as ReturnType<
      PiWebRuntime["listCommands"]
    >;
  let calls = 0;
  const controlActions: string[] = [];
  const unregister = registerPlanControl(session.sessionManager, (request) => {
    calls++;
    controlActions.push(request.action);
    if (request.action === "prepare")
      return {
        status: "ready",
        revision: "revision",
        hasPrompt: true,
        prompt: "Implement the approved plan",
      };
    if (request.action === "authorize" || request.action === "cancel")
      return {
        status: "ready",
        revision: "revision",
        hasPrompt: true,
      };
    if (request.action === "implement")
      return {
        status: "inactive",
        revision: "inactive-revision",
        hasPrompt: false,
        prompt: "Implement the approved plan",
      };
    return { status: "planning", revision: "revision", hasPrompt: false };
  });
  try {
    const request = {
      sessionId: "session-a",
      sessionPath: "current:session-a",
      enabled: true,
      expectedRevision: null,
    };
    assert.equal((await runtime.setPlanMode(request)).status, "planning");
    assert.equal(calls, 1);
    assert.equal(session.calls.length, 0);
    const prepared = await runtime.preparePlanImplementation({
      sessionId: "session-a",
      sessionPath: "current:session-a",
      expectedRevision: "revision",
    });
    assert.equal(prepared.prompt, "Implement the approved plan");
    assert.equal(prepared.status, "ready");
    assert.equal(calls, 2);
    const submitting = runtime.sendPrompt("Implement the approved plan", {
      commandId: "implementation",
      expectedSessionId: "session-a",
      expectedSessionPath: "current:session-a",
      planRevision: "revision",
    });
    await Promise.resolve();
    assert.equal(calls, 3);
    assert.deepEqual(controlActions, ["mode", "prepare", "authorize"]);
    assert.equal(session.calls.length, 1);
    assert.equal(session.calls[0]!.content, "Implement the approved plan");
    session.calls[0]!.options.preflightResult?.("started");
    assert.equal(calls, 4);
    assert.equal(controlActions.at(-1), "implement");
    assert.deepEqual(await submitting, { pendingFollowUps: 0 });
    session.calls[0]!.run.resolve();
    await assert.rejects(
      runtime.preparePlanImplementation({
        sessionId: "session-a",
        sessionPath: "current:another-session",
        expectedRevision: "revision",
      }),
      { code: "SESSION_CONFLICT" },
    );
    await assert.rejects(
      runtime.setPlanMode({ ...request, sessionId: "old" }),
      { code: "SESSION_CONFLICT" },
    );
    session.isStreaming = true;
    await assert.rejects(runtime.setPlanMode(request), { code: "PLAN_BUSY" });
    session.isStreaming = false;
    const preparing = Promise.resolve();
    runtime.promptOperations.add(preparing);
    await assert.rejects(runtime.setPlanMode(request), { code: "PLAN_BUSY" });
    runtime.promptOperations.delete(preparing);
    runtime.listCommands = () =>
      ({ commands: [] }) as unknown as ReturnType<PiWebRuntime["listCommands"]>;
    await assert.rejects(runtime.setPlanMode(request), {
      code: "PLAN_CONTROL_UNAVAILABLE",
    });
    assert.equal(calls, 4);
  } finally {
    unregister();
  }
});

test("Plan approval stays ready when Pi rejects preflight or handles input without starting a run", async () => {
  const session = promptSession("session-a");
  const runtime = promptHarness(session);
  let planStatus: "ready" | "inactive" = "ready";
  const actions: string[] = [];
  const unregister = registerPlanControl(session.sessionManager, (request) => {
    actions.push(request.action);
    if (request.action === "implement") planStatus = "inactive";
    if (request.action === "authorize" || request.action === "cancel")
      return { status: planStatus, revision: "revision", hasPrompt: false };
    return {
      status: planStatus,
      revision: "revision",
      hasPrompt: false,
      prompt: "Implement the approved plan",
    };
  });

  try {
    const rejected = runtime.sendPrompt("Implement the approved plan", {
      commandId: "rejected-implementation",
      expectedSessionId: "session-a",
      expectedSessionPath: "current:session-a",
      planRevision: "revision",
    });
    await Promise.resolve();
    assert.deepEqual(actions, ["authorize"]);
    assert.equal(planStatus, "ready");
    session.calls[0]!.run.reject(new Error("authentication unavailable"));
    await assert.rejects(rejected, { code: "PROMPT_REJECTED" });
    await Promise.resolve();
    assert.deepEqual(actions, ["authorize", "cancel"]);
    assert.equal(planStatus, "ready");

    const thrown = runtime.sendPrompt("Implement the approved plan", {
      commandId: "thrown-implementation",
      expectedSessionId: "session-a",
      expectedSessionPath: "current:session-a",
      planRevision: "revision",
    });
    await Promise.resolve();
    assert.equal(planStatus, "ready");
    session.calls[1]!.run.reject(new Error("prompt setup failed"));
    await assert.rejects(thrown, { code: "PROMPT_REJECTED" });
    await Promise.resolve();
    assert.deepEqual(actions, ["authorize", "cancel", "authorize", "cancel"]);
    assert.equal(planStatus, "ready");

    const handled = runtime.sendPrompt("Implement the approved plan", {
      commandId: "handled-implementation",
      expectedSessionId: "session-a",
      expectedSessionPath: "current:session-a",
      planRevision: "revision",
    });
    await Promise.resolve();
    session.calls[2]!.options.preflightResult?.("handled");
    assert.deepEqual(await handled, { pendingFollowUps: 0 });
    session.calls[2]!.run.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(planStatus, "ready");
    assert.deepEqual(actions.slice(-2), ["authorize", "cancel"]);
  } finally {
    unregister();
  }
});

test("prompt admission waits for Pi preflight acceptance", async () => {
  const session = promptSession("session-a");
  const runtime = promptHarness(session);
  let settled = false;

  const admission = runtime
    .sendPrompt("hello", {
      commandId: "command-a",
      expectedSessionId: "session-a",
    })
    .finally(() => {
      settled = true;
    });
  await Promise.resolve();
  assert.equal(session.calls.length, 1);
  assert.equal(settled, false);

  session.calls[0].options.preflightResult?.("started");
  assert.deepEqual(await admission, { pendingFollowUps: 0 });
  assert.equal(settled, true);

  session.calls[0].run.resolve();
  await Promise.resolve();
});

test("native prompt dispositions distinguish handled input from started or queued runs", async (t) => {
  for (const disposition of ["started", "queued", "handled"] as const) {
    await t.test(disposition, async () => {
      const session = promptSession("session-a");
      const runtime = promptHarness(session);
      const events: WebRuntimeEvent[] = [];
      runtime.subscribe((event) => events.push(event));
      const admission = runtime.sendPrompt("hello", { commandId: "command-a" });
      await Promise.resolve();
      // A queued input can replace an existing queue item without increasing its length.
      session.calls[0].options.preflightResult?.(disposition);
      assert.deepEqual(await admission, { pendingFollowUps: 0 });
      session.calls[0].run.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(
        events,
        disposition === "handled"
          ? [
              {
                type: "prompt_settled",
                detail: {
                  commandId: "command-a",
                  sessionId: "session-a",
                  outcome: "handled",
                },
              },
            ]
          : [],
      );
      if (disposition === "queued")
        assert.equal(runtime.activePromptTrace?.queued, true);
    });
  }
});

test("a terminal-only extension command is rejected before Pi dispatch and trace admission", async () => {
  const session = promptSession("session-a");
  const runtime = promptHarness(session);
  const services = Object.create(null) as AgentSessionServices;
  runtime.runtime.services = services;
  const bridge = createCommandDiscoveryBridge();
  const api = {
    getCommands: () => [
      {
        name: "sessions",
        source: "extension",
        sourceInfo: {
          path: fileURLToPath(
            new URL("../../extensions/sessions/index.ts", import.meta.url),
          ),
          source: "fixture",
          scope: "user",
          origin: "package",
        },
      },
    ],
  } as ExtensionAPI;
  await (typeof bridge.extension === "function"
    ? bridge.extension(api)
    : bridge.extension.factory(api));
  registerCommandDiscoveryBridge(services, bridge);
  await assert.rejects(
    runtime.sendPrompt("/sessions hello", {
      commandId: "blocked-command",
      expectedSessionId: "session-a",
    }),
    (error: unknown) => {
      assert.ok(error instanceof WebRuntimeRequestError);
      assert.equal(error.code, "PROMPT_REJECTED");
      assert.equal(error.statusCode, 422);
      assert.match(error.message, /not available in the Web runtime/u);
      return true;
    },
  );
  assert.equal(session.calls.length, 0);
  assert.equal(runtime.activePromptTrace, undefined);
  assert.deepEqual(runtime.pendingPromptTraces, []);
});

test("prompt admission snapshots Pi follow-up messages", async () => {
  const session = promptSession("session-a");
  session.isStreaming = true;
  const runtime = promptHarness(session);
  const admission = runtime.sendPrompt("queued", {
    commandId: "command-queued",
    expectedSessionId: "session-a",
  });
  await Promise.resolve();
  session.emitFollowUpQueue(["queued"]);
  session.calls[0].options.preflightResult?.("started");
  assert.deepEqual(await admission, { pendingFollowUps: 1 });
  session.calls[0].run.resolve();
  await Promise.resolve();
});

test("prompt admission snapshots a follow-up queue that shrinks before it grows", async () => {
  const session = promptSession("session-a");
  session.isStreaming = true;
  session.emitFollowUpQueue(["already pending"]);
  const runtime = promptHarness(session);
  const admission = runtime.sendPrompt("queued", {
    commandId: "command-queued",
    expectedSessionId: "session-a",
  });
  await Promise.resolve();

  session.emitFollowUpQueue([]);
  session.emitFollowUpQueue(["queued"]);
  session.calls[0].options.preflightResult?.("queued");
  assert.deepEqual(await admission, { pendingFollowUps: 1 });
  session.calls[0].run.resolve();
  await Promise.resolve();
});

test("prompt admission observes streaming after an earlier admission gate", async () => {
  const session = promptSession("session-a");
  const runtime = promptHarness(session);
  const first = runtime.sendPrompt("first", {
    commandId: "command-first",
    expectedSessionId: "session-a",
  });
  await Promise.resolve();
  const second = runtime.sendPrompt("second", {
    commandId: "command-second",
    expectedSessionId: "session-a",
  });
  await Promise.resolve();

  session.calls[0].options.preflightResult?.("started");
  session.isStreaming = true;
  assert.deepEqual(await first, { pendingFollowUps: 0 });
  session.calls[0].run.resolve();
  await Promise.resolve();
  session.emitFollowUpQueue(["second"]);
  session.calls[1].options.preflightResult?.("queued");
  assert.deepEqual(await second, { pendingFollowUps: 1 });

  session.calls[1].run.resolve();
  await Promise.resolve();
});

test("handled input snapshots an externally pending follow-up without claiming ownership", async () => {
  const session = promptSession("session-a");
  session.isStreaming = true;
  const runtime = promptHarness(session);
  const services = Object.create(null) as AgentSessionServices;
  runtime.runtime.services = services;
  registerCommandDiscoveryBridge(services, {
    extension: () => undefined,
    read: () => [
      {
        name: "openpi-setup",
        source: "extension",
        sourceInfo: {
          path: fileURLToPath(
            new URL("../../extensions/setup/index.ts", import.meta.url),
          ),
          source: "fixture",
          scope: "user",
          origin: "package",
        },
      },
    ],
  });
  const admission = runtime.sendPrompt("/openpi-setup", {
    commandId: "command-handled",
    expectedSessionId: "session-a",
  });
  await Promise.resolve();

  session.emitFollowUpQueue(["external delivery"]);
  session.calls[0].options.preflightResult?.("handled");
  assert.deepEqual(await admission, { pendingFollowUps: 1 });
  session.calls[0].run.resolve();
  await Promise.resolve();
});

test("an extension triggerTurn retains its admitted identity until delayed native agent_start", async (t) => {
  let clock = 100;
  t.mock.method(performance, "now", () => clock);
  const session = promptSession("session-a");
  const runtime = promptHarness(session);
  const services = Object.create(null) as AgentSessionServices;
  runtime.runtime.services = services;
  registerCommandDiscoveryBridge(services, {
    extension: () => undefined,
    read: () => [
      {
        name: "openpi-setup",
        source: "extension",
        sourceInfo: {
          path: fileURLToPath(
            new URL("../../extensions/setup/index.ts", import.meta.url),
          ),
          source: "fixture",
          scope: "user",
          origin: "package",
        },
      },
    ],
  });
  const events: WebRuntimeEvent[] = [];
  runtime.subscribe((event) => events.push(event));
  const admission = runtime.sendPrompt("/openpi-setup change theme", {
    commandId: "setup-command",
    expectedSessionId: "session-a",
  });
  await Promise.resolve();
  // sendCustomMessage has entered _runAgentPrompt, but extension listeners
  // have not yet finished delivering the agent_start event to Web.
  session.isStreaming = true;
  session.calls[0].options.preflightResult?.("started");
  session.calls[0].run.resolve();
  await admission;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(
    events.some((event) => event.type === "prompt_settled"),
    false,
  );
  assert.equal(runtime.activePromptTrace?.commandId, "setup-command");
  assert.equal(runtime.activePromptTrace?.started, false);
  const projectEvent = (
    PiWebRuntime.prototype as unknown as {
      projectEvent(
        this: PromptRuntimeHarness,
        session: object,
        event: object,
      ): void;
    }
  ).projectEvent;
  clock = 1100;
  projectEvent.call(runtime, session, { type: "agent_start" });
  assert.equal(
    events.find((event) => event.type === "turn_started")?.detail?.commandId,
    "setup-command",
  );
  assert.equal(
    events.find((event) => event.type === "turn_started")?.detail?.elapsedMs,
    0,
  );
  runtime.activePromptTrace!.outcome = "completed";
  clock = 3600;
  session.isStreaming = false;
  projectEvent.call(runtime, session, { type: "agent_settled" });
  assert.equal(
    events.find((event) => event.type === "turn_settled")?.detail?.elapsedMs,
    2500,
  );
  assert.equal(
    events.find((event) => event.type === "turn_settled")?.detail?.outcome,
    "completed",
  );
  assert.equal(runtime.activePromptTrace, undefined);
});

test("prompt preflight rejection is a typed non-admission", async () => {
  const session = promptSession("session-a");
  const runtime = promptHarness(session);
  const admission = runtime.sendPrompt("hello", {
    commandId: "command-a",
    expectedSessionId: "session-a",
  });
  await Promise.resolve();

  session.calls[0].run.reject(new Error("no model selected"));
  const outcome = await Promise.race([
    admission.then(
      () => "resolved" as const,
      (error: unknown) => error,
    ),
    new Promise<"pending">((resolve) => setImmediate(() => resolve("pending"))),
  ]);
  await Promise.resolve();
  assert.ok(outcome instanceof WebRuntimeRequestError);
  assert.equal(outcome.code, "PROMPT_REJECTED");
  assert.equal(outcome.statusCode, 422);
});

test("prompt completion without a Pi preflight result fails closed", async () => {
  const session = promptSession("session-a");
  const runtime = promptHarness(session);
  const admission = runtime.sendPrompt("hello", {
    expectedSessionId: "session-a",
  });
  await Promise.resolve();

  session.calls[0].run.resolve();
  await assert.rejects(admission, (error: unknown) => {
    assert.ok(error instanceof WebRuntimeRequestError);
    assert.equal(error.code, "PROMPT_REJECTED");
    return true;
  });
});

test("unadmitted queued prompts reject after the active Session changes even if the old runtime is retained", async () => {
  const sessionA = promptSession("session-a");
  const sessionB = promptSession("session-b");
  const runtime = promptHarness(sessionA);

  const first = runtime.sendPrompt("first", { expectedSessionId: "session-a" });
  await Promise.resolve();
  const second = runtime.sendPrompt("belongs-to-a", {
    expectedSessionId: "session-a",
  });
  runtime.retainedRuntimes.add(runtime.runtime);
  runtime.runtime = { session: sessionB, dispose: async () => undefined };

  sessionA.calls[0].options.preflightResult?.("started");
  await first;
  await Promise.resolve();
  assert.deepEqual(
    sessionA.calls.map((call) => call.content),
    ["first"],
  );
  assert.equal(sessionB.calls.length, 0);

  await assert.rejects(second, assertSessionConflict);
  for (const call of sessionA.calls) call.run.resolve();
  await Promise.resolve();
});

test("copied Session rejects a queued prompt before admission", async (t) => {
  const { original, originalPath, copiedPath } = await copiedSessionManagers(t);
  const session = {
    ...promptSession(original.getSessionId()),
    sessionManager: original,
  };
  const harness = promptHarness(session);
  const gate = deferred();
  harness.promptAdmission = gate.promise;
  const admission = harness
    .sendPrompt("belongs-to-original", {
      expectedSessionId: original.getSessionId(),
      expectedSessionPath: originalPath,
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    );

  // Pi may select another file without replacing the runtime or SessionManager.
  original.setSessionFile(copiedPath);
  gate.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  for (const call of session.calls) {
    call.options.preflightResult?.("started");
    call.run.resolve();
  }
  assertSessionConflict(await admission);
  assert.equal(session.calls.length, 0);
});

test("stale expected Session fails before prompt dispatch", async () => {
  const session = promptSession("session-a");
  const runtime = promptHarness(session);

  await assert.rejects(
    runtime.sendPrompt("wrong target", { expectedSessionId: "session-b" }),
    (error: unknown) => {
      assert.ok(error instanceof WebRuntimeRequestError);
      assert.equal(error.code, "SESSION_CONFLICT");
      assert.equal(error.statusCode, 409);
      return true;
    },
  );
  assert.equal(session.calls.length, 0);
});

test("provider auth projection is bounded and never serializes credentials", () => {
  const secret = "sk-must-never-reach-web";
  const providers = Array.from({ length: 252 }, (_, index) => ({
    id: index === 0 ? "invalid\u0000provider" : `provider-${index}`,
    name: index === 1 ? "n".repeat(500) : `Provider ${index}`,
    auth: {
      apiKey: { secret },
      ...(index % 2 === 0 ? { oauth: { token: secret } } : {}),
    },
  }));
  const modelRuntime = {
    getProviders: () => providers,
    getModels: () => [],
    getRegisteredProviderIds: () => [],
    getProviderAuthStatus: () => ({
      configured: true,
      source: "stored" as const,
      label: secret,
    }),
    isUsingSubscription: (id: string) => id === "provider-2",
  };
  const runtime = Object.create(PiWebRuntime.prototype) as {
    runtime: { services: { modelRuntime: typeof modelRuntime } };
    listProviderAuth: PiWebRuntime["listProviderAuth"];
  };
  runtime.runtime = { services: { modelRuntime } };

  const projection = runtime.listProviderAuth();
  assert.equal(projection.providers.length, 250);
  assert.equal(projection.truncation.providersOmitted, 2);
  assert.equal(projection.truncation.namesTruncated, 1);
  assert.equal(projection.truncation.truncated, true);
  assert.deepEqual(projection.providers[0], {
    id: "provider-1",
    name: `${"n".repeat(159)}…`,
    authMethods: ["api_key"],
    configured: true,
    source: "stored",
    subscription: false,
    nameTruncated: true,
    custom: true,
  });
  assert.deepEqual(projection.providers[1]?.authMethods, ["api_key", "oauth"]);
  assert.equal(projection.providers[1]?.subscription, true);
  assert.doesNotMatch(JSON.stringify(projection), /sk-must-never-reach-web/u);
  assert.doesNotMatch(JSON.stringify(projection), /label|token|secret/u);
});

test("model selection and Session activation are serialized", async () => {
  const applied = deferred();
  const model = { provider: "fixture", id: "model-a", name: "Model A" };
  const sessionA = {
    isStreaming: false,
    sessionManager: { getSessionId: () => "session-a" },
    model: undefined as typeof model | undefined,
    subscribe: () => () => undefined,
    async setModel(selected: typeof model) {
      await applied.promise;
      sessionA.model = selected;
    },
  };
  const modelRuntime = {
    getModel: () => model,
    getAvailableSnapshot: () => [model],
  };
  const runtimeA = { session: sessionA, services: { modelRuntime } };
  const runtimeB = {
    session: { model: undefined },
    services: { modelRuntime },
  };
  const harness = Object.create(PiWebRuntime.prototype) as {
    runtime: typeof runtimeA | typeof runtimeB;
    listeners: Set<(event: WebRuntimeEvent) => void>;
    retainedRuntimes: Set<typeof runtimeA>;
    retainedSubscriptions: Map<typeof runtimeA, () => void>;
    inFlightRuntimes: Map<typeof runtimeA, number>;
    runtimeOperations: Set<Promise<void>>;
    runtimeDisposals: Set<Promise<void>>;
    runtimeDisposalPromises: WeakMap<typeof runtimeA, Promise<void>>;
    controllerMutation: Promise<void>;
    disposed: boolean;
    hasSelectedWorkspace: boolean;
    setModel: PiWebRuntime["setModel"];
    switchSession: PiWebRuntime["switchSession"];
    switchActiveSession: (path: string) => Promise<{ cancelled: false }>;
  };
  harness.runtime = runtimeA;
  harness.listeners = new Set();
  harness.retainedRuntimes = new Set();
  harness.retainedSubscriptions = new Map();
  harness.inFlightRuntimes = new Map();
  harness.runtimeOperations = new Set();
  harness.runtimeDisposals = new Set();
  harness.runtimeDisposalPromises = new WeakMap();
  harness.controllerMutation = Promise.resolve();
  harness.disposed = false;
  harness.hasSelectedWorkspace = true;
  harness.switchActiveSession = async () => {
    harness.runtime = runtimeB;
    return { cancelled: false };
  };
  const events: WebRuntimeEvent[] = [];
  harness.listeners.add((event) => events.push(event));

  const selection = harness.setModel("fixture", "model-a");
  await Promise.resolve();
  const switching = harness.switchSession("session-b");
  await Promise.resolve();
  assert.equal(harness.runtime, runtimeA);
  applied.resolve();

  assert.deepEqual(await selection, {
    provider: "fixture",
    id: "model-a",
    name: "Model A",
    label: "Model A",
    current: true,
  });
  await switching;
  assert.equal(harness.runtime, runtimeB);
  assert.deepEqual(events, [
    {
      type: "model_select",
      detail: { provider: "fixture", modelId: "model-a" },
    },
  ]);
});

test("model projection omits Pi's unselected Agent placeholder", () => {
  const agent = new Agent({
    streamFn: () => assert.fail("model projection must not call a model"),
  });
  const available = [
    {
      ...agent.state.model,
      api: "openai-completions",
      baseUrl: "https://fixture.invalid",
      input: ["text"],
    },
  ];
  const harness = Object.create(PiWebRuntime.prototype) as {
    runtime: {
      session: { model: typeof agent.state.model };
      services: {
        modelRuntime: { getAvailableSnapshot: () => typeof available };
      };
    };
    listModels: PiWebRuntime["listModels"];
  };
  harness.runtime = {
    session: { model: agent.state.model },
    services: { modelRuntime: { getAvailableSnapshot: () => [] } },
  };
  assert.deepEqual(harness.listModels(), []);
  harness.runtime.services.modelRuntime.getAvailableSnapshot = () => available;
  assert.deepEqual(harness.listModels(), [
    {
      provider: "unknown",
      id: "unknown",
      name: "unknown",
      label: "unknown",
      current: false,
    },
  ]);
  assert.equal(agent.state.model.api, "unknown");
});

test("model projection preserves a real selected model named unknown outside the available catalog", () => {
  const agent = new Agent({
    streamFn: () => assert.fail("model projection must not call a model"),
  });
  const selected = {
    ...agent.state.model,
    api: "openai-completions" as const,
    baseUrl: "https://fixture.invalid",
    input: ["text" as const],
    contextWindow: 8192,
    maxTokens: 1024,
  };
  const selectedAgent = new Agent({
    initialState: { model: selected },
    streamFn: () => assert.fail("model projection must not call a model"),
  });
  const harness = Object.create(PiWebRuntime.prototype) as {
    runtime: {
      session: { model: typeof selectedAgent.state.model };
      services: {
        modelRuntime: { getAvailableSnapshot: () => (typeof selected)[] };
      };
    };
    listModels: PiWebRuntime["listModels"];
  };
  harness.runtime = {
    session: { model: selectedAgent.state.model },
    services: { modelRuntime: { getAvailableSnapshot: () => [] } },
  };
  assert.deepEqual(harness.listModels(), [
    {
      provider: "unknown",
      id: "unknown",
      name: "unknown",
      label: "unknown",
      current: true,
    },
  ]);
});

test("model projection does not classify other Pi model shapes by unknown identity or API alone", () => {
  const placeholder = new Agent({
    streamFn: () => assert.fail("model projection must not call a model"),
  }).state.model;
  const models = [
    { ...placeholder, provider: "fixture-native" },
    { ...placeholder, id: "custom" },
    { ...placeholder, name: "Custom" },
    { ...placeholder, api: "openai-completions" as const },
    { ...placeholder, baseUrl: "https://fixture.invalid" },
    { ...placeholder, reasoning: true },
    { ...placeholder, input: ["text" as const] },
    { ...placeholder, contextWindow: 8192 },
    { ...placeholder, maxTokens: 1024 },
    { ...placeholder, cost: { ...placeholder.cost, input: 1 } },
    { ...placeholder, cost: { ...placeholder.cost, output: 1 } },
    { ...placeholder, cost: { ...placeholder.cost, cacheRead: 1 } },
    { ...placeholder, cost: { ...placeholder.cost, cacheWrite: 1 } },
  ];
  const harness = Object.create(PiWebRuntime.prototype) as {
    runtime: {
      session: { model: typeof placeholder };
      services: { modelRuntime: { getAvailableSnapshot: () => typeof models } };
    };
    listModels: PiWebRuntime["listModels"];
  };
  harness.runtime = {
    session: { model: placeholder },
    services: { modelRuntime: { getAvailableSnapshot: () => [] } },
  };
  for (const model of models) {
    harness.runtime.session.model = model;
    assert.equal(harness.listModels()[0]?.current, true, JSON.stringify(model));
  }
});

test("model search matches provider and identity fields within a bounded result", () => {
  const models = Array.from({ length: 75 }, (_, index) => ({
    provider: index % 2 === 0 ? "alpha" : "beta",
    id: `model-${index}`,
    name: index === 70 ? "Long Context" : `Model ${index}`,
  }));
  const harness = Object.create(PiWebRuntime.prototype) as {
    runtime: {
      session: { model?: (typeof models)[number] };
      services: { modelRuntime: { getAvailableSnapshot: () => typeof models } };
    };
    listModels: PiWebRuntime["listModels"];
    searchModels: PiWebRuntime["searchModels"];
  };
  harness.runtime = {
    session: { model: models[70] },
    services: { modelRuntime: { getAvailableSnapshot: () => models } },
  };

  const result = harness.searchModels!("long context", 5);
  assert.equal(result.totalAvailable, 75);
  assert.equal(result.totalMatches, 1);
  assert.equal(result.truncation.matchesOmitted, 0);
  assert.deepEqual(result.models[0], {
    provider: "alpha",
    id: "model-70",
    name: "Long Context",
    label: "Long Context",
    current: true,
  });
});

test("model search reports count truncation separately from the available total", () => {
  const models = Array.from({ length: 75 }, (_, index) => ({
    provider: "fixture",
    id: `model-${index}`,
    name: `Model ${index}`,
  }));
  const harness = Object.create(PiWebRuntime.prototype) as {
    runtime: {
      session: { model?: (typeof models)[number] };
      services: { modelRuntime: { getAvailableSnapshot: () => typeof models } };
    };
    listModels: PiWebRuntime["listModels"];
    searchModels: PiWebRuntime["searchModels"];
  };
  harness.runtime = {
    session: { model: models[0] },
    services: { modelRuntime: { getAvailableSnapshot: () => models } },
  };

  const result = harness.searchModels!("model", 5);
  assert.equal(result.totalAvailable, 75);
  assert.equal(result.totalMatches, 75);
  assert.equal(result.models.length, 5);
  assert.equal(result.truncation.matchesOmitted, 70);
  assert.equal(result.truncation.truncated, true);
});

test("model search enforces the byte budget after the result count budget", () => {
  const models = Array.from({ length: 50 }, (_, index) => ({
    provider: `provider-${index}-${"p".repeat(700)}`,
    id: `model-${index}-${"i".repeat(700)}`,
    name: `Model ${index} ${"n".repeat(500)}`,
  }));
  const harness = Object.create(PiWebRuntime.prototype) as {
    runtime: {
      session: { model?: (typeof models)[number] };
      services: { modelRuntime: { getAvailableSnapshot: () => typeof models } };
    };
    listModels: PiWebRuntime["listModels"];
    searchModels: PiWebRuntime["searchModels"];
  };
  harness.runtime = {
    session: { model: models[0] },
    services: { modelRuntime: { getAvailableSnapshot: () => models } },
  };

  const result = harness.searchModels!("provider", 50);
  assert.ok(result.models.length < 50);
  assert.ok(result.truncation.matchesOmitted > 0);
  assert.ok(result.truncation.bytes <= result.truncation.maxBytes);
  assert.equal(result.models[0]?.provider, models[0]?.provider);
  assert.equal(result.models[0]?.id, models[0]?.id);
  assert.equal(result.truncation.bytes, jsonByteLength(result));
});

test("a delayed model selection cannot target a newly activated Session", async () => {
  const switchStarted = deferred();
  const allowSwitch = deferred();
  const model = { provider: "fixture", id: "model-a", name: "Model A" };
  const modelRuntime = {
    getModel: () => model,
    getAvailableSnapshot: () => [model],
  };
  const runtimeA = {
    session: {
      sessionManager: { getSessionId: () => "session-a" },
      model: undefined as typeof model | undefined,
      async setModel() {
        throw new Error("Session A should not be selected after switching");
      },
    },
    services: { modelRuntime },
  };
  let sessionBModelWrites = 0;
  const runtimeB = {
    session: {
      sessionManager: { getSessionId: () => "session-b" },
      model: undefined as typeof model | undefined,
      async setModel(selected: typeof model) {
        sessionBModelWrites += 1;
        runtimeB.session.model = selected;
      },
    },
    services: { modelRuntime },
  };
  const harness = Object.create(PiWebRuntime.prototype) as {
    runtime: typeof runtimeA | typeof runtimeB;
    runtimeOperations: Set<Promise<void>>;
    controllerMutation: Promise<void>;
    disposed: boolean;
    hasSelectedWorkspace: boolean;
    setModel: PiWebRuntime["setModel"];
    switchSession: PiWebRuntime["switchSession"];
    switchActiveSession: (path: string) => Promise<{ cancelled: false }>;
  };
  harness.runtime = runtimeA;
  harness.runtimeOperations = new Set();
  harness.controllerMutation = Promise.resolve();
  harness.disposed = false;
  harness.hasSelectedWorkspace = true;
  harness.switchActiveSession = async () => {
    switchStarted.resolve();
    await allowSwitch.promise;
    harness.runtime = runtimeB;
    return { cancelled: false };
  };

  const switching = harness.switchSession("session-b");
  await switchStarted.promise;
  const selection = harness.setModel("fixture", "model-a", {
    expectedSessionId: "session-a",
  });
  allowSwitch.resolve();
  await switching;

  await assert.rejects(selection, (error: unknown) => {
    assert.ok(error instanceof WebRuntimeRequestError);
    assert.equal(error.code, "SESSION_CONFLICT");
    assert.equal(error.statusCode, 409);
    return true;
  });
  assert.equal(sessionBModelWrites, 0);
});

test("copied Session rejects a queued model selection before writing", async (t) => {
  const { original, copied, originalPath } = await copiedSessionManagers(t);
  const model = { provider: "fixture", id: "model-a", name: "Model A" };
  let modelWrites = 0;
  const session = {
    ...promptSession(original.getSessionId()),
    sessionManager: original,
    model: undefined as typeof model | undefined,
    async setModel(selected: typeof model) {
      modelWrites += 1;
      session.model = selected;
      session.sessionManager.appendModelChange(selected.provider, selected.id);
    },
  };
  const harness = promptHarness(session) as PromptRuntimeHarness & {
    setModel: PiWebRuntime["setModel"];
  };
  Object.assign(harness.runtime, {
    services: {
      modelRuntime: {
        getModel: () => model,
        getAvailableSnapshot: () => [model],
      },
    },
  });
  const gate = deferred();
  harness.controllerMutation = gate.promise;
  const selection = harness.setModel("fixture", "model-a", {
    expectedSessionId: original.getSessionId(),
    expectedSessionPath: originalPath,
  });
  session.sessionManager = copied;
  gate.resolve();
  await assert.rejects(selection, assertSessionConflict);
  assert.equal(modelWrites, 0);
  assert.deepEqual(copied.getEntries(), []);
});

test("extension handler settlement is persisted only after the native handler returns", async (t) => {
  const session = promptSession("session-a");
  const runtime = promptHarness(session);
  const services = Object.create(null) as AgentSessionServices;
  runtime.runtime.services = services;
  registerCommandDiscoveryBridge(services, {
    extension: () => undefined,
    read: () => [
      {
        name: "plan",
        source: "extension",
        sourceInfo: {
          path: fileURLToPath(
            new URL("../../extensions/plan-mode/index.ts", import.meta.url),
          ),
          source: "fixture",
          scope: "user",
          origin: "package",
        },
      },
    ],
  });
  const entries: { type: string; data: unknown }[] = [];
  t.mock.method(
    session.sessionManager,
    "appendCustomEntry",
    (type: string, data: unknown) => {
      entries.push({ type, data });
      return `entry-${entries.length}`;
    },
  );
  const admission = runtime.sendPrompt("/plan off", {
    commandId: "native-command",
    expectedSessionId: "session-a",
  });
  await Promise.resolve();
  session.calls[0].options.preflightResult?.("handled");
  await admission;
  assert.deepEqual(
    entries.map((entry) => entry.type),
    ["openpi-web-command-input"],
  );
  session.calls[0].run.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(entries.at(-1), {
    type: "openpi-web-command-handled",
    data: { inputEntryId: "entry-1", commandId: "native-command" },
  });
});

test("handled prompt emits a correlated settlement without agent events", async () => {
  const session = promptSession("session-a");
  const runtime = promptHarness(session);
  const events: WebRuntimeEvent[] = [];
  runtime.subscribe((event) => events.push(event));

  const admission = runtime.sendPrompt("handled", {
    commandId: "command-a",
    expectedSessionId: "session-a",
  });
  await Promise.resolve();
  session.calls[0].options.preflightResult?.("handled");
  await admission;
  session.calls[0].run.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.deepEqual(events, [
    {
      type: "prompt_settled",
      detail: {
        commandId: "command-a",
        sessionId: "session-a",
        outcome: "handled",
      },
    },
  ]);
});

test("a command's delayed native turn retains its origin without lending it to another run", async () => {
  const session = promptSession("session-a");
  const runtime = promptHarness(session);
  const services = Object.create(null) as AgentSessionServices;
  runtime.runtime.services = services;
  registerCommandDiscoveryBridge(services, {
    extension: () => undefined,
    read: () => [],
  });
  const events: WebRuntimeEvent[] = [];
  runtime.subscribe((event) => events.push(event));
  const project = (
    PiWebRuntime.prototype as unknown as {
      projectEvent(
        this: PromptRuntimeHarness,
        session: object,
        event: object,
      ): void;
    }
  ).projectEvent;
  const delayed = deferred();
  session.prompt = async (_content, options) => {
    options.preflightResult?.("handled");
    // Created inside the real sendPrompt invocation, after handler return.
    setImmediate(() => {
      project.call(runtime, session, { type: "agent_start" });
      delayed.resolve();
    });
  };
  await runtime.sendPrompt("/command", {
    commandId: "owner",
    expectedSessionId: "session-a",
  });
  await delayed.promise;
  assert.equal(runtime.activePromptTrace?.commandId, "owner");
  assert.ok(
    events.some(
      (event) =>
        event.type === "agent_start" &&
        (event.detail?.activeTurn as { commandId?: string })?.commandId ===
          "owner",
    ),
  );
  project.call(runtime, session, { type: "agent_settled" });
  project.call(runtime, session, { type: "agent_start" });
  assert.match(
    String(
      (events.at(-1)?.detail?.activeTurn as { commandId?: string })?.commandId,
    ),
    /^native-/u,
  );
});

test("later prompt failures retain their command and Session correlation", async () => {
  const session = promptSession("session-a");
  const runtime = promptHarness(session);
  const failure = new Promise<WebRuntimeEvent>((resolve) => {
    runtime.subscribe((event) => {
      if (event.type === "prompt_failed") resolve(event);
    });
  });

  const admission = runtime.sendPrompt("hello", {
    commandId: "command-a",
    expectedSessionId: "session-a",
  });
  await Promise.resolve();
  session.calls[0].options.preflightResult?.("started");
  await admission;
  session.calls[0].run.reject(new Error("provider failed"));

  assert.deepEqual(await failure, {
    type: "prompt_failed",
    detail: {
      commandId: "command-a",
      sessionId: "session-a",
      error: "provider failed",
    },
  });
});

test("turn cancellation publishes blocked delivery for compaction-held drafts", async () => {
  const session = promptSession("cancelling-compaction");
  const runtime = promptHarness(session);
  const api = runtime as unknown as PiWebRuntime;
  const sessionId = "cancelling-compaction";
  const sessionPath = "current:cancelling-compaction";
  const turn = { sessionId, commandId: "active-turn", epoch: 1 };
  runtime.activePromptTrace = {
    ...turn,
    startedAt: 1,
    started: true,
    queued: false,
    outcome: "cancelled",
  };
  const events: WebRuntimeEvent[] = [];
  runtime.subscribe((event) => events.push(event));
  session.isCompacting = true;
  assert.equal(
    (await runtime.sendPrompt("unsent draft", { commandId: "held-draft" }))
      .state,
    "held",
  );
  session.abort = async () => {
    finishCompaction(runtime, session, { aborted: true });
    (
      runtime as unknown as {
        projectEvent(session: object, event: { type: string }): void;
      }
    ).projectEvent(session, { type: "agent_settled" });
  };

  assert.equal((await runtime.cancelTurn(turn)).state, "accepted");
  assert.equal(
    api.getSessionExecution(sessionId, sessionPath).promptQueueBlocked,
    true,
  );
  assert.deepEqual(
    events
      .filter(({ type }) => type === "prompt_blocked")
      .map(({ detail }) => detail),
    [
      {
        sessionId,
        sessionPath,
        commandId: "held-draft",
        fromCompactionQueue: true,
      },
    ],
  );
  assert.equal(session.calls.length, 0);
});

test("turn cancellation reports uncertainty without assistant terminal evidence", async () => {
  const session = promptSession("session-a");
  let aborts = 0;
  session.abort = async () => {
    aborts += 1;
  };
  const runtime = promptHarness(session);
  const trace: Trace = {
    commandId: "command-a",
    sessionId: "session-a",
    startedAt: 1,
    started: true,
    queued: false,
    epoch: 7,
  };
  runtime.activePromptTrace = trace;
  const projectEvent = (
    PiWebRuntime.prototype as unknown as {
      projectEvent(
        this: PromptRuntimeHarness,
        session: object,
        event: { type: string },
      ): void;
    }
  ).projectEvent;

  const cancellation = runtime.cancelTurn({
    sessionId: "session-a",
    commandId: "command-a",
    epoch: 7,
  });
  await Promise.resolve();
  projectEvent.call(runtime, session, { type: "agent_settled" });

  assert.deepEqual(await cancellation, {
    sessionId: "session-a",
    commandId: "command-a",
    epoch: 7,
    state: "failed",
    error:
      "Pi settled without a terminal assistant outcome for this cancellation",
  });
  assert.equal(aborts, 1);
  assert.equal(
    (
      await runtime.cancelTurn({
        sessionId: "session-a",
        commandId: "command-a",
        epoch: 7,
      })
    ).state,
    "already-settled",
  );
  assert.equal(
    (
      await runtime.cancelTurn({
        sessionId: "session-a",
        commandId: "command-a",
        epoch: 8,
      })
    ).state,
    "stale-turn",
  );
  assert.equal(
    (
      await runtime.cancelTurn({
        sessionId: "session-b",
        commandId: "command-a",
        epoch: 7,
      })
    ).state,
    "stale-session",
  );
  assert.equal(aborts, 1);
});

test("turn cancellation loses to a naturally completed terminal run", async () => {
  const session = promptSession("session-a");
  let aborts = 0;
  session.abort = async () => {
    aborts += 1;
  };
  const runtime = promptHarness(session);
  runtime.activePromptTrace = {
    commandId: "command-a",
    sessionId: "session-a",
    startedAt: 1,
    started: true,
    queued: false,
    epoch: 1,
    outcome: "completed",
  };
  const projectEvent = (
    PiWebRuntime.prototype as unknown as {
      projectEvent(
        this: PromptRuntimeHarness,
        session: object,
        event: { type: string },
      ): void;
    }
  ).projectEvent;

  const cancellation = runtime.cancelTurn({
    sessionId: "session-a",
    commandId: "command-a",
    epoch: 1,
  });
  await Promise.resolve();
  projectEvent.call(runtime, session, { type: "agent_settled" });

  assert.equal((await cancellation).state, "already-settled");
  assert.equal(aborts, 1);
});

test("a repeated cancellation does not issue another native abort while settling", async () => {
  const session = promptSession("session-a");
  let aborts = 0;
  session.abort = async () => {
    aborts += 1;
  };
  const runtime = promptHarness(session);
  runtime.activePromptTrace = {
    commandId: "command-a",
    sessionId: "session-a",
    startedAt: 1,
    started: true,
    queued: false,
    epoch: 1,
  };
  runtime.turnAbortOperations.set(
    "session-a\u0000command-a\u00001",
    new Promise(() => undefined),
  );

  assert.deepEqual(
    await runtime.cancelTurn({
      sessionId: "session-a",
      commandId: "command-a",
      epoch: 1,
    }),
    {
      sessionId: "session-a",
      commandId: "command-a",
      epoch: 1,
      state: "failed",
      error: "Cancellation is already waiting for Pi to settle this turn",
    },
  );
  assert.equal(aborts, 0);
});

test("turn cancellation reports native abort failures", async () => {
  const session = promptSession("session-a");
  session.abort = async () => {
    throw new Error("abort failed");
  };
  const runtime = promptHarness(session);
  runtime.activePromptTrace = {
    commandId: "command-a",
    sessionId: "session-a",
    startedAt: 1,
    started: true,
    queued: false,
    epoch: 1,
  };

  assert.deepEqual(
    await runtime.cancelTurn({
      sessionId: "session-a",
      commandId: "command-a",
      epoch: 1,
    }),
    {
      sessionId: "session-a",
      commandId: "command-a",
      epoch: 1,
      state: "failed",
      error: "abort failed",
    },
  );
});

test("retained Session cleanup waits for all of its prompt operations", async () => {
  const sessionA = promptSession("session-a");
  const sessionB = promptSession("session-b");
  let disposals = 0;
  const runtime = promptHarness(sessionA);
  runtime.runtime.dispose = async () => {
    disposals += 1;
  };
  const retainedRuntime = runtime.runtime;

  const first = runtime.sendPrompt("first", { expectedSessionId: "session-a" });
  await Promise.resolve();
  sessionA.calls[0].options.preflightResult?.("started");
  await first;
  const second = runtime.sendPrompt("second", {
    expectedSessionId: "session-a",
  });
  await Promise.resolve();
  sessionA.calls[1].options.preflightResult?.("started");
  await second;
  runtime.runtime = {
    session: sessionB,
    dispose: async () => undefined,
  };
  runtime.retainedRuntimes.add(retainedRuntime);
  runtime.retainedSubscriptions.set(retainedRuntime, () => undefined);

  sessionA.calls[0].run.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(disposals, 0);

  sessionA.calls[1].run.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(disposals, 1);
});

test("concurrent dispose calls await the same runtime cleanup", async () => {
  const cleanup = deferred();
  let aborts = 0;
  let disposals = 0;
  let dispatcherReleases = 0;
  let hostLeaseReleases = 0;
  const session = promptSession("session-a");
  session.abort = async () => {
    aborts += 1;
  };
  const runtime = promptHarness(session);
  runtime.runtime = {
    session,
    dispose: async () => {
      disposals += 1;
      await cleanup.promise;
    },
  };
  runtime.dispatcherLease = {
    release: async () => {
      dispatcherReleases += 1;
    },
  };
  runtime.webHostLease = {
    release: async () => {
      hostLeaseReleases += 1;
    },
  };

  let secondSettled = false;
  const first = runtime.dispose();
  const second = runtime.dispose().finally(() => {
    secondSettled = true;
  });
  await Promise.resolve();
  assert.equal(secondSettled, false);

  cleanup.resolve();
  await Promise.all([first, second]);
  assert.equal(aborts, 1);
  assert.equal(disposals, 1);
  assert.equal(dispatcherReleases, 1);
  assert.equal(hostLeaseReleases, 1);
});

test("promoting a retained runtime reattaches events without restarting extensions", async () => {
  const current = lifecycleRuntime(lifecycleSession("session-b", true));
  const retained = lifecycleRuntime(lifecycleSession("session-a", true));
  const harness = lifecycleHarness(current);
  harness.retainedRuntimes.add(retained);
  harness.retainedSubscriptions.set(retained, () => undefined);
  harness.unsubscribeSession = () => undefined;

  const promoteRetainedRuntime = (
    PiWebRuntime.prototype as unknown as {
      promoteRetainedRuntime(
        this: LifecycleHarness,
        runtime: LifecycleRuntime,
      ): Promise<void>;
    }
  ).promoteRetainedRuntime;
  await promoteRetainedRuntime.call(harness, retained);

  assert.equal(retained.session.binds, 1);
  assert.equal(harness.runtime, retained);
});

test("a retained runtime rebind cannot replace the active Session subscription", async () => {
  const sessionA = lifecycleSession("session-a", true, 0);
  const runtimeA = lifecycleRuntime(sessionA);
  const harness = lifecycleHarness(runtimeA);
  const startRuntimeSession = (
    PiWebRuntime.prototype as unknown as {
      startRuntimeSession(this: LifecycleHarness): Promise<void>;
    }
  ).startRuntimeSession;
  const replaceRuntime = (
    PiWebRuntime.prototype as unknown as {
      replaceRuntime(
        this: LifecycleHarness,
        runtime: LifecycleRuntime,
      ): Promise<void>;
    }
  ).replaceRuntime;
  await startRuntimeSession.call(harness);

  const sessionB = lifecycleSession("session-b", true, 0);
  const runtimeB = lifecycleRuntime(sessionB);
  await replaceRuntime.call(harness, runtimeB);
  const activeUnsubscribe = harness.unsubscribeSession;
  const activeUnsubscribes = sessionB.unsubscribes;
  const replacementA = lifecycleSession("session-a2", false, 0);

  assert.ok(runtimeA.rebindSession);
  runtimeA.session = replacementA;
  await assert.rejects(
    runtimeA.rebindSession(replacementA),
    /retained Web runtime cannot replace its Session/,
  );
  assert.equal(replacementA.binds, 0);
  assert.equal(harness.unsubscribeSession, activeUnsubscribe);
  assert.equal(sessionB.unsubscribes, activeUnsubscribes);
  assert.equal(harness.retainedRuntimes.has(runtimeA), false);
});

test("web sessions bind extensions as rpc, not print", async () => {
  const session = lifecycleSession("session-a", false, 0);
  const runtime = lifecycleRuntime(session);
  const harness = lifecycleHarness(runtime);
  const bindExtensions = (
    PiWebRuntime.prototype as unknown as {
      bindExtensions(
        this: LifecycleHarness,
        runtime: LifecycleRuntime,
        session: LifecycleSession,
      ): Promise<void>;
    }
  ).bindExtensions;
  await bindExtensions.call(harness, runtime, session);
  await bindExtensions.call(harness, runtime, session);
  assert.deepEqual(session.bindModes, ["rpc", "rpc"]);
});

test("failed replacement activation restores the previous runtime without rebinding it", async () => {
  const previousSession = lifecycleSession("session-a", false, 1);
  const previous = lifecycleRuntime(previousSession);
  const harness = lifecycleHarness(previous);
  harness.unsubscribeSession = previousSession.subscribe(() => undefined);
  const replacementSession = lifecycleSession("session-b", false, 0);
  replacementSession.bindExtensions = async () => {
    replacementSession.binds += 1;
    throw new Error("session_start failed");
  };
  const replacement = lifecycleRuntime(replacementSession);
  const replaceRuntime = (
    PiWebRuntime.prototype as unknown as {
      replaceRuntime(
        this: LifecycleHarness,
        runtime: LifecycleRuntime,
      ): Promise<void>;
    }
  ).replaceRuntime;

  await assert.rejects(
    replaceRuntime.call(harness, replacement),
    /session_start failed/,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(harness.runtime, previous);
  assert.equal(previousSession.binds, 1);
  assert.equal(previousSession.subscriptions, 1);
  assert.equal(previousSession.unsubscribes, 0);
  assert.equal(previous.disposals, 0);
  assert.equal(replacement.disposals, 1);
  assert.equal(harness.retainedRuntimes.has(previous), false);
  assert.ok(harness.unsubscribeSession);
});

test("dispose waits for pending candidate creation and cleans it before releasing the dispatcher", async () => {
  const active = lifecycleRuntime(lifecycleSession("session-a", false));
  const candidate = lifecycleRuntime(lifecycleSession("session-b", false, 0));
  const harness = lifecycleHarness(active);
  const createEntered = deferred();
  const allowCreate = deferred();
  let dispatcherReleases = 0;
  harness.dispatcherLease = {
    release: async () => {
      dispatcherReleases += 1;
    },
  };
  const runtimeConstructor = PiWebRuntime as unknown as {
    createRuntime: () => Promise<{
      runtime: LifecycleRuntime;
      dispatcherLease: typeof harness.dispatcherLease;
    }>;
  };
  const originalCreateRuntime = runtimeConstructor.createRuntime;
  runtimeConstructor.createRuntime = async () => {
    createEntered.resolve();
    await allowCreate.promise;
    return { runtime: candidate, dispatcherLease: harness.dispatcherLease };
  };

  try {
    const sessionChange = harness.newSession(process.cwd());
    await createEntered.promise;
    const disposal = harness.dispose();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(dispatcherReleases, 0);

    allowCreate.resolve();
    await assert.rejects(sessionChange, /Web runtime is stopped/);
    await disposal;

    assert.equal(active.disposals, 1);
    assert.equal(candidate.disposals, 1);
    assert.equal(dispatcherReleases, 1);
  } finally {
    runtimeConstructor.createRuntime = originalCreateRuntime;
  }
});

test("new session projects its command id and stable activated identity", async () => {
  const active = lifecycleRuntime(lifecycleSession("session-a", false));
  const candidateSession = lifecycleSession("session-b", false, 0);
  Object.assign(candidateSession.sessionManager, {
    getSessionFile: () => "/tmp/session-b.jsonl",
  });
  const candidate = lifecycleRuntime(candidateSession);
  const harness = lifecycleHarness(active) as LifecycleHarness & {
    activateCandidate(runtime: LifecycleRuntime): Promise<void>;
  };
  harness.activateCandidate = async (runtime) => {
    harness.runtime = runtime;
  };
  const events: WebRuntimeEvent[] = [];
  harness.listeners.add((event) => events.push(event));
  const runtimeConstructor = PiWebRuntime as unknown as {
    createRuntime: () => Promise<{
      runtime: LifecycleRuntime;
      dispatcherLease: typeof harness.dispatcherLease;
    }>;
  };
  const originalCreateRuntime = runtimeConstructor.createRuntime;
  runtimeConstructor.createRuntime = async () => ({
    runtime: candidate,
    dispatcherLease: harness.dispatcherLease,
  });

  try {
    const result = await harness.newSession(process.cwd(), {
      commandId: "create-command",
    });

    assert.deepEqual(result, {
      cancelled: false,
      commandId: "create-command",
      sessionId: "session-b",
      sessionPath: "/tmp/session-b.jsonl",
    });
    const eventCount = events.length;
    const replay = await harness.newSession(process.cwd(), {
      commandId: "create-command",
    });
    assert.deepEqual(replay, { ...result, replayed: true });
    assert.equal(
      events.length,
      eventCount,
      "receipt replay must not activate another Session",
    );
    await assert.rejects(
      harness.newSession("/different-workspace", {
        commandId: "create-command",
      }),
      /another workspace/,
    );

    assert.deepEqual(events.at(-1), {
      type: "session_switched",
      detail: {
        commandId: "create-command",
        sessionId: "session-b",
        sessionPath: "/tmp/session-b.jsonl",
      },
    });
  } finally {
    runtimeConstructor.createRuntime = originalCreateRuntime;
  }
});

test("dispose also waits for a pending switched-session candidate", async () => {
  const active = lifecycleRuntime(lifecycleSession("session-a", false));
  Object.assign(active.session.sessionManager, {
    getSessionFile: () => "/tmp/session-a.jsonl",
  });
  const candidate = lifecycleRuntime(lifecycleSession("session-b", false, 0));
  const harness = lifecycleHarness(active);
  const createEntered = deferred();
  const allowCreate = deferred();
  let dispatcherReleases = 0;
  harness.dispatcherLease = {
    release: async () => {
      dispatcherReleases += 1;
    },
  };
  const runtimeConstructor = PiWebRuntime as unknown as {
    createRuntime: () => Promise<{
      runtime: LifecycleRuntime;
      dispatcherLease: typeof harness.dispatcherLease;
    }>;
  };
  const originalCreateRuntime = runtimeConstructor.createRuntime;
  const originalOpen = SessionManager.open;
  SessionManager.open = (() => ({
    getCwd: () => process.cwd(),
  })) as unknown as typeof SessionManager.open;
  runtimeConstructor.createRuntime = async () => {
    createEntered.resolve();
    await allowCreate.promise;
    return { runtime: candidate, dispatcherLease: harness.dispatcherLease };
  };

  try {
    const sessionChange = harness.switchSession("/tmp/session-b.jsonl");
    await createEntered.promise;
    const disposal = harness.dispose();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(dispatcherReleases, 0);

    allowCreate.resolve();
    await assert.rejects(sessionChange, /Web runtime is stopped/);
    await disposal;

    assert.equal(active.disposals, 1);
    assert.equal(candidate.disposals, 1);
    assert.equal(dispatcherReleases, 1);
  } finally {
    runtimeConstructor.createRuntime = originalCreateRuntime;
    SessionManager.open = originalOpen;
  }
});

test("runtime creation failure releases the Web Host lease", async () => {
  const root = await mkdtemp(join(tmpdir(), "openpi-runtime-create-failure-"));
  const agentDirectory = join(root, "agent");
  const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR;
  const runtimeConstructor = PiWebRuntime as unknown as {
    createRuntime: () => Promise<never>;
  };
  const originalCreateRuntime = runtimeConstructor.createRuntime;
  process.env.PI_CODING_AGENT_DIR = agentDirectory;
  runtimeConstructor.createRuntime = async () => {
    throw new Error("runtime startup failed");
  };

  try {
    await assert.rejects(PiWebRuntime.create(root), /runtime startup failed/);
    const lease = await acquireWebHostLease(
      join(agentDirectory, "web-sessions"),
    );
    await lease.release();
  } finally {
    runtimeConstructor.createRuntime = originalCreateRuntime;
    if (previousAgentDirectory === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previousAgentDirectory;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("message_end and queued prompts do not settle a running turn", (t) => {
  t.mock.method(Date, "now", () => 10000);
  t.mock.method(performance, "now", () => 100);
  const session = {
    sessionManager: {
      getSessionId: () => "session",
      getSessionFile: () => undefined,
      getBranch: () => [],
    },
  };
  const harness = Object.create(PiWebRuntime.prototype) as RuntimeHarness;
  harness.runtime = { session };
  harness.pendingPromptTraces = [];
  harness.listeners = new Set();
  harness.nextTurnEpoch = 0;
  harness.terminalTurnKeys = new Set();
  harness.turnSettlementWaiters = new Map();
  harness.turnAbortOperations = new Map();
  const events: WebRuntimeEvent[] = [];
  harness.listeners.add((event) => events.push(event));
  harness.activePromptTrace = {
    commandId: "first",
    sessionId: "session",
    startedAt: 1,
    started: false,
    queued: false,
  };
  harness.pendingPromptTraces.push({
    commandId: "second",
    sessionId: "session",
    startedAt: 2,
    started: false,
    queued: true,
  });

  const projectEvent = (
    PiWebRuntime.prototype as unknown as {
      projectEvent(this: RuntimeHarness, session: object, event: object): void;
    }
  ).projectEvent;
  const userMessage = (text: string) => ({
    type: "message_start",
    message: { role: "user", content: [{ type: "text", text }] },
  });

  projectEvent.call(harness, session, { type: "agent_start" });
  projectEvent.call(harness, session, userMessage("first"));
  assert.equal(harness.activePromptTrace?.commandId, "first");
  assert.equal(harness.activePromptTrace?.started, true);

  projectEvent.call(harness, session, {
    type: "message_end",
    message: {
      role: "assistant",
      content: [],
      stopReason: "aborted",
      timestamp: 3,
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
    },
  });

  projectEvent.call(harness, session, {
    type: "message_end",
    message: {
      role: "assistant",
      content: [],
      stopReason: "stop",
      timestamp: 4,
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
    },
  });

  projectEvent.call(harness, session, userMessage("second"));
  assert.equal(harness.activePromptTrace?.commandId, "first");
  assert.equal(harness.activePromptTrace?.started, true);
  assert.equal(harness.activePromptTrace?.epoch, 1);
  assert.equal(harness.pendingPromptTraces.length, 1);
  assert.deepEqual(
    events.filter((event) => event.type === "turn_settled"),
    [],
  );

  projectEvent.call(harness, session, { type: "agent_settled" });
  assert.equal(harness.activePromptTrace, undefined);
  assert.equal(harness.pendingPromptTraces.length, 0);

  harness.activePromptTrace = {
    commandId: "third",
    sessionId: "session",
    startedAt: 5,
    started: false,
    queued: false,
  };
  projectEvent.call(harness, session, { type: "agent_start" });
  const thirdInput = userMessage("third");
  projectEvent.call(harness, session, thirdInput);
  assert.deepEqual(harness.activePromptTrace, {
    commandId: "third",
    sessionId: "session",
    startedAt: 5,
    started: true,
    queued: false,
    promptMessage: thirdInput.message,
    userMessageObserved: true,
    epoch: 2,
    executionStartedAt: 10000,
    executionClock: 100,
    sessionPath: "current:session",
  });
  assert.deepEqual(
    events
      .filter((event) => event.type.startsWith("turn_"))
      .map((event) => ({ type: event.type, detail: event.detail })),
    [
      {
        type: "turn_started",
        detail: {
          sessionId: "session",
          commandId: "first",
          epoch: 1,
          startedAt: 10000,
          elapsedMs: 0,
          sessionPath: "current:session",
        },
      },
      {
        type: "turn_settled",
        detail: {
          sessionId: "session",
          commandId: "first",
          epoch: 1,
          outcome: "cancelled",
          startedAt: 10000,
          elapsedMs: 0,
          sessionPath: "current:session",
        },
      },
      {
        type: "turn_started",
        detail: {
          sessionId: "session",
          commandId: "third",
          epoch: 2,
          startedAt: 10000,
          elapsedMs: 0,
          sessionPath: "current:session",
        },
      },
    ],
  );
});

test("live message keys stay per Session when another Session streams in between", () => {
  const sessionA = {
    sessionManager: {
      getSessionId: () => "session-a",
      getSessionFile: () => undefined,
      getBranch: () => [],
    },
  };
  const sessionB = {
    sessionManager: {
      getSessionId: () => "session-b",
      getSessionFile: () => undefined,
      getBranch: () => [],
    },
  };
  const harness = Object.create(PiWebRuntime.prototype) as RuntimeHarness;
  harness.runtime = { session: sessionA };
  harness.pendingPromptTraces = [];
  harness.listeners = new Set();
  const events: WebRuntimeEvent[] = [];
  harness.listeners.add((event) => events.push(event));

  const projectEvent = (
    PiWebRuntime.prototype as unknown as {
      projectEvent(this: RuntimeHarness, session: object, event: object): void;
    }
  ).projectEvent;
  const assistant = (text?: string) => ({
    type: text === undefined ? "message_start" : "message_update",
    message: {
      role: "assistant",
      content: text === undefined ? [] : [{ type: "text", text }],
    },
  });

  // Session A streams its answer while the reader watches it.
  projectEvent.call(harness, sessionA, assistant());
  projectEvent.call(harness, sessionA, assistant("partial from A"));

  // The reader creates another Session and prompts it; B streams through the
  // same runtime while A is retained mid-message.
  harness.runtime = { session: sessionB };
  projectEvent.call(harness, sessionB, assistant());
  projectEvent.call(harness, sessionB, {
    type: "message_end",
    message: {
      role: "assistant",
      content: [],
      stopReason: "stop",
      timestamp: 2,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  });

  // The reader switches back to A, whose original message is still streaming.
  harness.runtime = { session: sessionA };
  projectEvent.call(harness, sessionA, assistant("more from A"));

  const updates = events
    .filter((event) => event.type === "message_update")
    .map((event) => {
      const detail = event.detail as {
        sessionId?: string;
        messageKey?: string;
      };
      return { sessionId: detail.sessionId, messageKey: detail.messageKey };
    });
  assert.deepEqual(updates, [
    { sessionId: "session-a", messageKey: "live-1" },
    { sessionId: "session-a", messageKey: "live-1" },
  ]);
});

for (const aborted of [false, true]) {
  test(`toolUse without a terminal result preserves native aborted=${aborted}`, (t) => {
    t.mock.method(Date, "now", () => 10000);
    t.mock.method(performance, "now", () => 100);
    const session = {
      sessionManager: {
        getSessionId: () => "session",
        getSessionFile: () => undefined,
        getBranch: () => [],
      },
    };
    const harness = Object.create(PiWebRuntime.prototype) as RuntimeHarness;
    harness.runtime = { session };
    harness.pendingPromptTraces = [];
    harness.listeners = new Set();
    harness.nextTurnEpoch = 0;
    harness.terminalTurnKeys = new Set();
    harness.turnSettlementWaiters = new Map();
    harness.turnAbortOperations = new Map();
    const events: WebRuntimeEvent[] = [];
    harness.listeners.add((event) => events.push(event));
    harness.activePromptTrace = {
      commandId: "tool-use",
      sessionId: "session",
      startedAt: 1,
      started: false,
      queued: false,
    };

    const projectEvent = (
      PiWebRuntime.prototype as unknown as {
        projectEvent(
          this: RuntimeHarness,
          session: object,
          event: object,
        ): void;
      }
    ).projectEvent;

    projectEvent.call(harness, session, { type: "agent_start" });
    projectEvent.call(harness, session, {
      type: "message_end",
      message: {
        role: "assistant",
        content: [],
        stopReason: "toolUse",
        timestamp: 2,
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
      },
    });
    projectEvent.call(harness, session, { type: "agent_settled", aborted });

    assert.deepEqual(
      events
        .filter((event) => event.type === "turn_settled")
        .map((event) => event.detail),
      [
        {
          sessionId: "session",
          commandId: "tool-use",
          epoch: 1,
          outcome: aborted ? "cancelled" : "uncertain",
          startedAt: 10000,
          elapsedMs: 0,
          sessionPath: "current:session",
        },
      ],
    );
  });
}

test("background messages do not split a streaming write into repeated unconfirmed calls", () => {
  const session = promptSession("interleaved-messages");
  const harness = promptHarness(session);
  Object.defineProperty(harness, "cwd", { value: process.cwd() });
  const runtimeState = harness as unknown as RuntimeHarness;
  const projectEvent = (
    PiWebRuntime.prototype as unknown as {
      projectEvent(this: RuntimeHarness, session: object, event: object): void;
    }
  ).projectEvent;
  const events: WebRuntimeEvent[] = [];
  harness.listeners.add((event) => events.push(event));
  const assistant = { role: "assistant", timestamp: 1000, content: [] };
  projectEvent.call(runtimeState, session, {
    type: "message_start",
    message: assistant,
  });
  const assistantKey = events.at(-1)?.detail?.messageKey;
  const notice = {
    role: "custom",
    customType: "subagent-progress",
    timestamp: 1001,
    content: "Child running",
    display: true,
  };
  projectEvent.call(runtimeState, session, {
    type: "message_start",
    message: notice,
  });
  const noticeKey = events.at(-1)?.detail?.messageKey;
  projectEvent.call(runtimeState, session, {
    type: "message_end",
    message: notice,
  });
  assert.equal(events.at(-1)?.detail?.messageKey, noticeKey);
  assert.notEqual(noticeKey, assistantKey);
  for (let index = 0; index < 8; index++) {
    projectEvent.call(runtimeState, session, {
      type: "message_update",
      message: {
        ...assistant,
        content: [
          {
            type: "toolCall",
            id: "one-write",
            name: "write",
            arguments: { content: "part".repeat(index + 1) },
          },
        ],
      },
    });
    assert.equal(events.at(-1)?.detail?.messageKey, assistantKey);
  }
  projectEvent.call(runtimeState, session, {
    type: "message_end",
    message: {
      ...assistant,
      stopReason: "toolUse",
      content: [
        {
          type: "toolCall",
          id: "one-write",
          name: "write",
          arguments: { path: "one-file.md", content: "complete" },
        },
      ],
    },
  });
  assert.equal(events.at(-1)?.detail?.messageKey, assistantKey);
  projectEvent.call(runtimeState, session, {
    type: "message_update",
    message: { ...assistant },
  });
  assert.equal(events.at(-1)?.detail?.messageKey, undefined);
});

test("native retry completion preserves success, exhaustion and backoff cancellation at settlement", () => {
  const projectEvent = (
    PiWebRuntime.prototype as unknown as {
      projectEvent(this: RuntimeHarness, session: object, event: object): void;
    }
  ).projectEvent;
  for (const outcome of ["completed", "failed", "cancelled"] as const) {
    const timings: unknown[] = [];
    const session = {
      sessionManager: {
        getSessionId: () => "session",
        getSessionFile: () => undefined,
        appendCustomEntry: (_type: string, data: unknown) => timings.push(data),
        getBranch: () => [],
      },
    };
    const harness = Object.create(PiWebRuntime.prototype) as RuntimeHarness;
    harness.runtime = { session };
    harness.pendingPromptTraces = [];
    harness.listeners = new Set();
    harness.nextTurnEpoch = 0;
    harness.terminalTurnKeys = new Set();
    harness.turnSettlementWaiters = new Map();
    harness.turnAbortOperations = new Map();
    harness.activePromptTrace = {
      commandId: outcome,
      sessionId: "session",
      startedAt: 1,
      started: false,
      queued: false,
    };
    const events: WebRuntimeEvent[] = [];
    harness.listeners.add((event) => events.push(event));
    projectEvent.call(harness, session, { type: "agent_start" });
    projectEvent.call(harness, session, {
      type: "message_end",
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "502",
      },
    });
    projectEvent.call(harness, session, {
      type: "auto_retry_start",
      attempt: 1,
      maxAttempts: 3,
      delayMs: 1,
      errorMessage: "502",
    });
    projectEvent.call(harness, session, {
      type: "auto_retry_end",
      attempt: 1,
      success: outcome === "completed",
      ...(outcome === "cancelled"
        ? { finalError: "Retry cancelled" }
        : outcome === "failed"
          ? { finalError: "502 exhausted" }
          : {}),
    });
    if (outcome === "completed") {
      projectEvent.call(harness, session, {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Recovered" }],
          stopReason: "stop",
        },
      });
    }
    assert.equal(
      events.some((event) => event.type === "turn_settled"),
      false,
    );
    projectEvent.call(harness, session, { type: "agent_settled" });
    assert.equal(
      events.find((event) => event.type === "turn_settled")?.detail?.outcome,
      outcome,
    );
    assert.equal((timings[0] as { outcome: string }).outcome, outcome);
    assert.deepEqual(
      events.find((event) => event.type === "auto_retry_end")?.detail,
      {
        sessionId: "session",
        sessionPath: "current:session",
        attempt: 1,
        success: outcome === "completed",
        ...(outcome === "cancelled"
          ? { finalError: "Retry cancelled" }
          : outcome === "failed"
            ? { finalError: "502 exhausted" }
            : {}),
      },
    );
  }
});

test("retry snapshots retain native counts and redacted reasons across reconnects, with exact Session ownership", () => {
  const session = promptSession("retry-session");
  session.isStreaming = true;
  let path = "/tmp/retry-session.jsonl";
  session.sessionManager.getSessionFile = () => path;
  const harness = promptHarness(session);
  const api = harness as unknown as PiWebRuntime;
  const projectEvent = (
    PiWebRuntime.prototype as unknown as {
      projectEvent(
        this: PromptRuntimeHarness,
        session: object,
        event: object,
      ): void;
    }
  ).projectEvent;
  const events: WebRuntimeEvent[] = [];
  harness.listeners.add((event) => events.push(event));
  projectEvent.call(harness, session, {
    type: "auto_retry_start",
    attempt: 2,
    maxAttempts: 4,
    delayMs: 100,
    errorMessage: "stream closed; Bearer fixture-secret; token=fixture-token",
  });
  const retry = {
    attempt: 2,
    maxAttempts: 4,
    errorMessage: "stream closed; Bearer [redacted]; token=[redacted]",
  };
  assert.deepEqual(api.getSessionExecution("retry-session", path).retry, retry);
  assert.deepEqual(api.getSessionExecution("retry-session", path).retry, retry);
  assert.deepEqual(
    events.find((event) => event.type === "auto_retry_start")?.detail,
    {
      sessionId: "retry-session",
      sessionPath: path,
      ...retry,
      delayMs: 100,
    },
  );
  assert.equal(
    api.getSessionExecution("retry-session", "/tmp/copied.jsonl").retry,
    undefined,
  );
  path = "/tmp/copied.jsonl";
  assert.equal(api.getSessionExecution("retry-session", path).retry, undefined);
  path = "/tmp/retry-session.jsonl";
  projectEvent.call(harness, session, {
    type: "auto_retry_end",
    attempt: 2,
    success: true,
  });
  assert.equal(api.getSessionExecution("retry-session", path).retry, undefined);
  assert.equal(
    api.getSessionExecution("retry-session", path).status,
    "running",
  );
  session.isRetrying = true;
  assert.deepEqual(api.getSessionExecution("retry-session", path).retry, {});
  session.isRetrying = false;
});

type ThinkingHarness = {
  runtime: { session: ReturnType<typeof thinkingSession>["session"] };
  listeners: Set<(event: WebRuntimeEvent) => void>;
  controllerMutation: Promise<void>;
  runtimeOperations: Set<Promise<void>>;
  disposed: boolean;
  hasSelectedWorkspace: boolean;
  thinkingMutationInFlight: boolean;
  thinkingMutationPending?: {
    waiters: Array<{
      level: string;
      expectedSessionId?: string;
      expectedSessionPath?: string;
      resolve: (projection: {
        level: string;
        available: readonly string[];
        supported: boolean;
      }) => void;
      reject: (error: unknown) => void;
    }>;
  };
  retainRuntimeReference: (runtime: unknown) => void;
  getThinkingState: PiWebRuntime["getThinkingState"];
  setThinkingLevel: PiWebRuntime["setThinkingLevel"];
};

function thinkingSession(
  initial: {
    sessionId?: string;
    level?: string;
    available?: string[];
    supported?: boolean;
    apply?: boolean;
  } = {},
) {
  const state = {
    sessionId: initial.sessionId ?? "session-a",
    level: initial.level ?? "off",
    available: initial.available ?? ["off", "low", "medium", "high"],
    supported: initial.supported ?? true,
    apply: initial.apply ?? true,
    calls: [] as string[],
  };
  const session = {
    get thinkingLevel() {
      return state.level;
    },
    sessionManager: { getSessionId: () => state.sessionId },
    getAvailableThinkingLevels: () => [...state.available],
    supportsThinking: () => state.supported,
    setThinkingLevel(level: string) {
      state.calls.push(level);
      if (state.apply && state.available.includes(level)) state.level = level;
    },
  };
  return { session, state };
}

function thinkingHarness(
  session: ReturnType<typeof thinkingSession>["session"],
) {
  let retained = 0;
  const harness = Object.create(
    PiWebRuntime.prototype,
  ) as unknown as ThinkingHarness;
  harness.runtime = { session };
  harness.listeners = new Set();
  harness.controllerMutation = Promise.resolve();
  harness.runtimeOperations = new Set();
  harness.disposed = false;
  harness.hasSelectedWorkspace = true;
  harness.thinkingMutationInFlight = false;
  harness.retainRuntimeReference = () => {
    retained += 1;
  };
  return { harness, retained: () => retained };
}

test("thinking state projects the Pi supported flag", () => {
  const reasoning = thinkingSession({
    level: "high",
    available: ["off", "high"],
    supported: true,
  });
  const reasoningHarness = thinkingHarness(reasoning.session).harness;
  assert.deepEqual(reasoningHarness.getThinkingState(), {
    level: "high",
    available: ["off", "high"],
    supported: true,
  });

  const nonReasoning = thinkingSession({
    level: "off",
    available: ["off"],
    supported: false,
  });
  const nonReasoningHarness = thinkingHarness(nonReasoning.session).harness;
  assert.deepEqual(nonReasoningHarness.getThinkingState(), {
    level: "off",
    available: ["off"],
    supported: false,
  });
});

test("response support follows the current native API and reasoning capability without model-name guessing", () => {
  const cases = [
    {
      api: "openai-responses",
      reasoning: true,
      expected: { verbosity: true, reasoningSummary: true },
    },
    {
      api: "openai-codex-responses",
      reasoning: false,
      expected: { verbosity: true, reasoningSummary: false },
    },
    {
      api: "openai-completions",
      reasoning: true,
      expected: { verbosity: false, reasoningSummary: false },
    },
    {
      api: "azure-openai-responses",
      reasoning: true,
      expected: { verbosity: false, reasoningSummary: false },
    },
    {
      api: "anthropic-messages",
      reasoning: true,
      expected: { verbosity: false, reasoningSummary: false },
    },
  ];
  for (const { api, reasoning, expected } of cases) {
    assert.deepEqual(
      PiWebRuntime.prototype.getResponseSupport.call({
        assertActive() {},
        runtime: { session: { model: { id: "same-name", api, reasoning } } },
      } as unknown as PiWebRuntime),
      expected,
    );
  }
  assert.deepEqual(
    PiWebRuntime.prototype.getResponseSupport.call({
      assertActive() {},
      runtime: { session: { model: undefined } },
    } as unknown as PiWebRuntime),
    { verbosity: false, reasoningSummary: false },
  );
});

test("setThinkingLevel applies and confirms an available level without retaining", async () => {
  const fixture = thinkingSession();
  const { harness, retained } = thinkingHarness(fixture.session);
  const projection = await harness.setThinkingLevel("high", {
    expectedSessionId: "session-a",
  });
  assert.deepEqual(projection, {
    level: "high",
    available: ["off", "low", "medium", "high"],
    supported: true,
  });
  assert.deepEqual(fixture.state.calls, ["high"]);
  assert.equal(fixture.state.level, "high");
  assert.equal(retained(), 0);
});

test("setThinkingLevel rejects a mismatched expected Session", async () => {
  const fixture = thinkingSession();
  const { harness } = thinkingHarness(fixture.session);
  await assert.rejects(
    harness.setThinkingLevel("high", { expectedSessionId: "session-b" }),
    (error: unknown) => {
      assert.ok(error instanceof WebRuntimeRequestError);
      assert.equal(error.code, "SESSION_CONFLICT");
      assert.equal(error.statusCode, 409);
      return true;
    },
  );
  assert.deepEqual(fixture.state.calls, []);
});

test("setThinkingLevel rejects unavailable and unsupported levels", async () => {
  const unavailable = thinkingSession({ available: ["off", "low"] });
  const first = thinkingHarness(unavailable.session).harness;
  await assert.rejects(first.setThinkingLevel("high"), (error: unknown) => {
    assert.ok(error instanceof WebRuntimeRequestError);
    assert.equal(error.code, "THINKING_LEVEL_NOT_AVAILABLE");
    assert.equal(error.statusCode, 400);
    return true;
  });
  assert.deepEqual(unavailable.state.calls, []);

  const unsupported = thinkingSession({ supported: false, available: ["off"] });
  const second = thinkingHarness(unsupported.session).harness;
  await assert.rejects(second.setThinkingLevel("off"), (error: unknown) => {
    assert.ok(error instanceof WebRuntimeRequestError);
    assert.equal(error.code, "THINKING_LEVEL_NOT_AVAILABLE");
    return true;
  });
  assert.deepEqual(unsupported.state.calls, []);
});

test("setThinkingLevel fails closed when Pi does not confirm the level", async () => {
  const fixture = thinkingSession({ apply: false });
  const { harness } = thinkingHarness(fixture.session);
  await assert.rejects(
    harness.setThinkingLevel("high"),
    /Thinking level selection was not confirmed/u,
  );
  assert.deepEqual(fixture.state.calls, ["high"]);
});

test("thinking_level_changed projects the active session and level", () => {
  const fixture = thinkingSession({ sessionId: "session-a" });
  const { harness } = thinkingHarness(fixture.session);
  const events: WebRuntimeEvent[] = [];
  harness.listeners.add((event) => events.push(event));
  const projectEvent = (
    PiWebRuntime.prototype as unknown as {
      projectEvent(
        this: ThinkingHarness,
        session: unknown,
        event: { type: string; level?: string },
      ): void;
    }
  ).projectEvent;
  projectEvent.call(harness, fixture.session, {
    type: "thinking_level_changed",
    level: "high",
  });
  assert.deepEqual(events, [
    {
      type: "thinking_level_changed",
      detail: { sessionId: "session-a", level: "high" },
    },
  ]);
});

test("concurrent thinking selections coalesce to the last target", async () => {
  const fixture = thinkingSession({
    available: ["off", "low", "medium", "high"],
  });
  const { harness, retained } = thinkingHarness(fixture.session);
  const results = await Promise.all([
    harness.setThinkingLevel("low"),
    harness.setThinkingLevel("medium"),
    harness.setThinkingLevel("high"),
    harness.setThinkingLevel("medium"),
    harness.setThinkingLevel("high"),
  ]);

  assert.ok(
    fixture.state.calls.length <= 2,
    `expected at most two writes, saw ${fixture.state.calls.join(",")}`,
  );
  assert.equal(fixture.state.calls.includes("medium"), false);
  assert.equal(fixture.state.calls.at(-1), "high");
  assert.equal(fixture.state.level, "high");
  assert.equal(results.at(-1)?.level, "high");
  assert.equal(retained(), 0);
});

test("copied Session rejects a queued thinking selection before writing", async (t) => {
  const { original, copied, originalPath } = await copiedSessionManagers(t);
  const fixture = thinkingSession();
  const session = Object.assign(fixture.session, { sessionManager: original });
  const { harness } = thinkingHarness(session);
  const gate = deferred();
  harness.controllerMutation = gate.promise;
  const selection = harness.setThinkingLevel("high", {
    expectedSessionId: original.getSessionId(),
    expectedSessionPath: originalPath,
  });
  session.sessionManager = copied;
  gate.resolve();
  await assert.rejects(selection, assertSessionConflict);
  assert.deepEqual(fixture.state.calls, []);
});

test("copied Session stale last thinking waiter cannot overwrite a valid level", async (t) => {
  const { original, copied, originalPath, copiedPath } =
    await copiedSessionManagers(t);
  const fixture = thinkingSession();
  const session = Object.assign(fixture.session, { sessionManager: original });
  const { harness } = thinkingHarness(session);
  const gate = deferred();
  harness.controllerMutation = gate.promise;
  const first = harness.setThinkingLevel("high", {
    expectedSessionId: original.getSessionId(),
    expectedSessionPath: originalPath,
  });
  const valid = harness.setThinkingLevel("low", {
    expectedSessionId: original.getSessionId(),
    expectedSessionPath: originalPath,
  });
  session.sessionManager = copied;
  const staleLast = harness.setThinkingLevel("medium", {
    expectedSessionId: copied.getSessionId(),
    expectedSessionPath: copiedPath,
  });
  session.sessionManager = original;
  gate.resolve();

  const [firstResult, validResult, staleResult] = await Promise.allSettled([
    first,
    valid,
    staleLast,
  ]);
  assert.equal(firstResult.status, "fulfilled");
  assert.equal(validResult.status, "fulfilled");
  assert.equal(staleResult.status, "rejected");
  if (staleResult.status === "rejected")
    assertSessionConflict(staleResult.reason);
  if (validResult.status === "fulfilled")
    assert.equal(validResult.value.level, "low");
  assert.deepEqual(fixture.state.calls, ["high", "low"]);
});

test("a merged thinking selection rejects callers whose expected session changed", async () => {
  const fixture = thinkingSession({
    sessionId: "session-a",
    available: ["off", "low", "minimal", "high"],
  });
  const { harness } = thinkingHarness(fixture.session);
  const gate = deferred();
  harness.controllerMutation = gate.promise;

  // Two callers enqueue valid expectations while the mutation is gated, then
  // the active Session changes before the merged write can apply.
  const first = harness.setThinkingLevel("high", {
    expectedSessionId: "session-a",
  });
  const second = harness.setThinkingLevel("low", {
    expectedSessionId: "session-a",
  });
  fixture.state.sessionId = "session-b";
  const third = harness.setThinkingLevel("minimal", {
    expectedSessionId: "session-b",
  });

  gate.resolve();
  const [firstResult, secondResult, thirdResult] = await Promise.allSettled([
    first,
    second,
    third,
  ]);

  assert.equal(firstResult.status, "rejected");
  assert.equal(secondResult.status, "rejected");
  assert.equal(thirdResult.status, "fulfilled");
  for (const result of [firstResult, secondResult]) {
    if (result.status === "rejected") {
      const error = result.reason as WebRuntimeRequestError;
      assert.equal(error.code, "SESSION_CONFLICT");
      assert.equal(error.statusCode, 409);
    }
  }
  assert.equal(
    thirdResult.status === "fulfilled" ? thirdResult.value.level : "",
    "minimal",
  );
  // Only the still-active Session's intent is written.
  assert.deepEqual(fixture.state.calls, ["minimal"]);
});

const projectNativeTurnEvent = (
  PiWebRuntime.prototype as unknown as {
    projectEvent(
      this: PromptRuntimeHarness,
      session: object,
      event: object,
    ): void;
  }
).projectEvent;

function activeNativeTurn(runtime: PromptRuntimeHarness) {
  return PiWebRuntime.prototype.getActiveTurn.call(
    runtime as unknown as PiWebRuntime,
  );
}

test("a native run has one identity through retries and terminal native cancellation", () => {
  const session = promptSession("native-session");
  const runtime = promptHarness(session);
  const events: WebRuntimeEvent[] = [];
  runtime.subscribe((event) => events.push(event));
  projectNativeTurnEvent.call(runtime, session, { type: "agent_start" });
  const first = activeNativeTurn(runtime);
  assert.ok(first);
  assert.match(first.commandId, /^native-/u);
  assert.equal(first.sessionId, "native-session");
  assert.equal(first.sessionPath, "current:native-session");
  assert.equal(first.promptEntryId, undefined);
  projectNativeTurnEvent.call(runtime, session, { type: "agent_start" });
  assert.equal(activeNativeTurn(runtime)?.epoch, first.epoch);
  assert.equal(
    events.filter((event) => event.type === "turn_started").length,
    1,
  );
  projectNativeTurnEvent.call(runtime, session, {
    type: "message_end",
    message: { role: "assistant", content: [], stopReason: "stop" },
  });
  projectNativeTurnEvent.call(runtime, session, {
    type: "agent_settled",
    aborted: true,
  });
  assert.equal(
    events.find((event) => event.type === "turn_settled")?.detail?.outcome,
    "cancelled",
  );
  assert.equal(activeNativeTurn(runtime), undefined);
  projectNativeTurnEvent.call(runtime, session, { type: "agent_start" });
  assert.notEqual(activeNativeTurn(runtime)?.commandId, first.commandId);
  assert.ok(activeNativeTurn(runtime)!.epoch > first.epoch);
});

test("native synchronous abort settlement does not retain an abort operation", async () => {
  const session = promptSession("native-sync");
  const runtime = promptHarness(session);
  projectNativeTurnEvent.call(runtime, session, { type: "agent_start" });
  const turn = activeNativeTurn(runtime);
  assert.ok(turn);
  session.abort = async () => {
    projectNativeTurnEvent.call(runtime, session, {
      type: "agent_settled",
      aborted: true,
    });
  };
  assert.equal((await runtime.cancelTurn(turn)).state, "accepted");
  assert.equal(runtime.turnAbortOperations.size, 0);
  assert.equal((await runtime.cancelTurn(turn)).state, "already-settled");
});

test("a retained native run is projected only for its own Session and survives promotion", async () => {
  const session = promptSession("native-retained");
  session.isStreaming = true;
  const selected = promptSession("selected-b");
  const runtime = promptHarness(selected);
  const owner = { session, dispose: async () => undefined };
  let observe: ((event: object) => void) | undefined;
  session.subscribe = (listener) => {
    observe = listener as unknown as (event: object) => void;
    return () => true;
  };
  const lifecycle = runtime as unknown as {
    retainRuntime(candidate: typeof owner): void;
    promoteRetainedRuntime(candidate: typeof owner): Promise<void>;
  };
  const events: WebRuntimeEvent[] = [];
  runtime.subscribe((event) => events.push(event));
  lifecycle.retainRuntime(owner);
  observe!({ type: "agent_start" });
  assert.equal(activeNativeTurn(runtime), undefined);
  assert.equal(
    events.some((event) => event.type === "turn_started"),
    false,
  );
  await lifecycle.promoteRetainedRuntime(owner);
  const turn = activeNativeTurn(runtime);
  assert.ok(turn);
  assert.equal(turn.sessionId, "native-retained");
  assert.match(turn.commandId, /^native-/u);
  projectNativeTurnEvent.call(runtime, session, {
    type: "agent_settled",
    aborted: true,
  });
  assert.equal(
    events.find((event) => event.type === "turn_settled")?.detail?.commandId,
    turn.commandId,
  );
});

test("a retained native preparing Session is not disposed before public agent_start", () => {
  const session = promptSession("native-preparing");
  Object.defineProperty(session, "isIdle", { get: () => false });
  const runtime = promptHarness(promptSession("selected"));
  const owner = { session, dispose: async () => undefined };
  (
    runtime as unknown as { retainRuntime(candidate: typeof owner): void }
  ).retainRuntime(owner);
  assert.ok(runtime.retainedRuntimes.has(owner));
});

test("switching away from an idle parent retains active and queued children until delivery can wake it", async () => {
  const session = promptSession("parent-with-children");
  const admission = sessionChildExecutionAdmission(session.sessionManager, {
    maxActive: 1,
  });
  const first = await admission.acquire("direct");
  const queued = admission.acquire("btw");
  const runtime = promptHarness(promptSession("other-session"));
  let disposals = 0;
  const owner = {
    session,
    dispose: async () => {
      disposals++;
    },
  };
  const lifecycle = runtime as unknown as {
    retainRuntime(candidate: typeof owner): void;
  };
  lifecycle.retainRuntime(owner);
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
  assert.equal(disposals, 0);
  assert.ok(runtime.retainedRuntimes.has(owner));
  first.release();
  const second = await queued;
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
  assert.equal(disposals, 0);
  // The child releases its permit before its completion callback starts the
  // parent's native continuation. That callback must retain the same owner.
  second.release();
  session.isStreaming = true;
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
  assert.equal(disposals, 0);
  session.isStreaming = false;
  const release = runtime as unknown as {
    releaseRetainedRuntime(candidate: typeof owner): void;
  };
  release.releaseRetainedRuntime(owner);
  await Promise.resolve();
  assert.equal(disposals, 1);
});

test("a child-only retained parent is released after its last child settles without waking the parent", async () => {
  const session = promptSession("parent-with-btw");
  const admission = sessionChildExecutionAdmission(session.sessionManager, {});
  const child = await admission.acquire("btw");
  const runtime = promptHarness(promptSession("other-session"));
  let disposals = 0;
  const owner = {
    session,
    dispose: async () => {
      disposals++;
    },
  };
  (
    runtime as unknown as { retainRuntime(candidate: typeof owner): void }
  ).retainRuntime(owner);
  await Promise.resolve();
  assert.equal(disposals, 0);
  child.release();
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
  assert.equal(disposals, 1);
  assert.equal(runtime.retainedRuntimes.has(owner), false);
});

test("a native handle cannot follow the same Session id into a different file", () => {
  const session = promptSession("native-copy");
  let path = "/sessions/original.jsonl";
  session.sessionManager.getSessionFile = () => path;
  const runtime = promptHarness(session);
  projectNativeTurnEvent.call(runtime, session, { type: "agent_start" });
  assert.ok(activeNativeTurn(runtime));
  path = "/sessions/copied.jsonl";
  assert.equal(activeNativeTurn(runtime), undefined);
});

test("retained settlement rechecks a deferred native wake before disposing its owner", async () => {
  const session = promptSession("native-deferred");
  session.isStreaming = true;
  const runtime = promptHarness(promptSession("selected-other"));
  let disposals = 0;
  const owner = {
    session,
    dispose: async () => {
      disposals += 1;
    },
  };
  let observe: ((event: object) => void) | undefined;
  session.subscribe = (listener) => {
    observe = listener as unknown as (event: object) => void;
    return () => true;
  };
  (
    runtime as unknown as { retainRuntime(candidate: typeof owner): void }
  ).retainRuntime(owner);
  observe!({ type: "agent_start" });
  session.isStreaming = false;
  observe!({ type: "agent_settled", aborted: false });
  // Pi deferred settled actions synchronously mark the next run busy before
  // yielding in before_agent_start, after the public settled subscriber returns.
  Object.defineProperty(session, "isIdle", { get: () => false });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(disposals, 0);
  assert.ok(runtime.retainedRuntimes.has(owner));
});

function subscribedMessageFixture() {
  const makeSession = (id: string) => {
    const base = lifecycleSession(id, true);
    Object.assign(base.sessionManager, {
      getSessionFile: () => `/sessions/${id}.jsonl`,
    });
    const nativeListeners = {
      _eventListeners: [] as ((event: { type: string }) => void)[],
    };
    const callbacks: ((event: { type: string }) => void)[] = [];
    base.subscribe = (listener) => {
      callbacks.push(listener);
      return Reflect.apply(AgentSession.prototype.subscribe, nativeListeners, [
        listener,
      ]) as () => void;
    };
    return Object.assign(base, {
      callbacks,
      emit(event: {
        type: string;
        message: { role: string; content: string };
      }) {
        const emit = (
          AgentSession.prototype as unknown as {
            _emit(this: object, event: object): void;
          }
        )._emit;
        emit.call(nativeListeners, event);
      },
    });
  };
  const a = makeSession("session-a"),
    b = makeSession("session-b");
  const runtimeA = lifecycleRuntime(a),
    runtimeB = lifecycleRuntime(b);
  const harness = lifecycleHarness(runtimeA) as LifecycleHarness & {
    attachActiveSession(
      runtime: LifecycleRuntime,
      session: LifecycleSession,
    ): void;
    retainRuntime(runtime: LifecycleRuntime): void;
    promoteRetainedRuntime(runtime: LifecycleRuntime): Promise<void>;
  };
  const events: WebRuntimeEvent[] = [];
  harness.listeners.add((event) => events.push(event));
  // Production bind installs a phase observer before the projection observer.
  a.subscribe(() => undefined);
  b.subscribe(() => undefined);
  harness.attachActiveSession(runtimeA, a);
  harness.retainRuntime(runtimeB);
  // A native consumer after projection keeps listener-array mutation observable.
  a.subscribe(() => undefined);
  b.subscribe(() => undefined);
  const emit = (
    session: typeof a,
    type: string,
    role = "assistant",
    content = "",
  ) => session.emit({ type, message: { role, content } });
  return { a, b, runtimeA, runtimeB, harness, events, emit };
}

test("production subscriptions observe a first retained start before promotion", async (t) => {
  const f = subscribedMessageFixture();
  t.after(() => f.harness.dispose());
  f.emit(f.b, "message_start");
  f.emit(f.b, "message_update", "assistant", "hidden");
  assert.equal(
    f.events.some((event) => event.type.startsWith("message_")),
    false,
  );
  await f.harness.promoteRetainedRuntime(f.runtimeB);
  f.emit(f.b, "message_update", "assistant", "first");
  f.emit(f.b, "message_update", "assistant", "second");
  f.emit(f.b, "message_end", "assistant", "done");
  const messages = f.events.filter((event) =>
    event.type.startsWith("message_"),
  );
  assert.deepEqual(
    messages.map((event) => [
      event.detail?.sessionId,
      event.detail?.sessionPath,
      event.detail?.messageKey,
    ]),
    [
      ["session-b", "/sessions/session-b.jsonl", "live-1"],
      ["session-b", "/sessions/session-b.jsonl", "live-1"],
      ["session-b", "/sessions/session-b.jsonl", "live-1"],
    ],
  );
  f.emit(f.b, "message_update", "assistant", "no new native start");
  assert.equal(f.events.at(-1)?.detail?.messageKey, undefined);
});

test("production subscriptions replace retained end/start keys for every native message role", async (t) => {
  const f = subscribedMessageFixture();
  t.after(() => f.harness.dispose());
  f.emit(f.a, "message_start");
  await f.harness.promoteRetainedRuntime(f.runtimeB);
  f.emit(f.a, "message_end");
  for (const role of ["toolResult", "user"]) {
    f.emit(f.a, "message_start", role);
    f.emit(f.a, "message_end", role);
  }
  f.emit(f.a, "message_start");
  await f.harness.promoteRetainedRuntime(f.runtimeA);
  f.emit(f.a, "message_update", "assistant", "new response");
  f.emit(f.a, "message_update", "assistant", "same response");
  assert.deepEqual(
    f.events
      .filter((event) => event.type === "message_update")
      .map((event) => event.detail?.messageKey),
    ["live-4", "live-4"],
  );
});

test("production promotion during dispatch advances the owning key exactly once", async (t) => {
  const f = subscribedMessageFixture();
  t.after(() => f.harness.dispose());
  let promote = true;
  f.harness.listeners.add((event) => {
    if (promote && event.type === "message_start") {
      promote = false;
      void f.harness.promoteRetainedRuntime(f.runtimeB);
    }
  });
  f.emit(f.a, "message_start");
  f.emit(f.b, "message_start");
  f.emit(f.b, "message_end");
  await f.harness.promoteRetainedRuntime(f.runtimeA);
  f.emit(f.a, "message_update", "assistant", "resumed A");
  f.emit(f.a, "message_end");
  assert.equal(
    f.events.find((event) => event.type === "message_update")?.detail
      ?.messageKey,
    "live-1",
  );
  assert.equal(f.events.at(-1)?.detail?.messageKey, "live-1");
});

test("unsubscribed and disposed production callbacks cannot mutate a promoted key", async (t) => {
  const f = subscribedMessageFixture();
  t.after(() => f.harness.dispose());
  f.emit(f.a, "message_start");
  await f.harness.promoteRetainedRuntime(f.runtimeB);
  const oldRetained = f.a.callbacks.at(-1)!;
  await f.harness.promoteRetainedRuntime(f.runtimeA);
  oldRetained({
    type: "message_start",
    message: { role: "assistant", content: "late" },
  } as { type: string });
  f.emit(f.a, "message_update", "assistant", "still first");
  assert.equal(f.events.at(-1)?.detail?.messageKey, "live-1");
  await f.harness.dispose();
  const before = f.events.length;
  for (const callback of f.a.callbacks)
    callback({
      type: "message_start",
      message: { role: "assistant", content: "disposed" },
    } as { type: string });
  assert.equal(f.events.length, before);
});

test("production same-dispatch A/B/A projection emits one start and keeps end's owning key", async (t) => {
  const f = subscribedMessageFixture();
  t.after(() => f.harness.dispose());
  let switchOnce = true;
  f.harness.listeners.add((event) => {
    if (switchOnce && event.type === "message_start") {
      switchOnce = false;
      void f.harness.promoteRetainedRuntime(f.runtimeB);
      void f.harness.promoteRetainedRuntime(f.runtimeA);
    }
  });
  f.emit(f.a, "message_start");
  assert.equal(
    f.events.filter((event) => event.type === "message_start").length,
    1,
  );
  f.emit(f.a, "message_update", "assistant", "same key");
  f.emit(f.a, "message_end");
  assert.deepEqual(
    f.events
      .filter((event) => event.type.startsWith("message_"))
      .map((event) => event.detail?.messageKey),
    ["live-1", "live-1", "live-1"],
  );
});

test("a reentrant native start during end projection is not cleared by the prior end", async (t) => {
  const f = subscribedMessageFixture();
  t.after(() => f.harness.dispose());
  f.emit(f.a, "message_start");
  f.harness.listeners.add((event) => {
    if (event.type === "message_end") f.emit(f.a, "message_start");
  });
  f.emit(f.a, "message_end");
  f.emit(f.a, "message_update", "assistant", "new message");
  assert.equal(
    f.events.find((event) => event.type === "message_end")?.detail?.messageKey,
    "live-1",
  );
  assert.equal(f.events.at(-1)?.detail?.messageKey, "live-2");
});

test("Pause bypasses pending native Stop, rejects stale tabs and observes idle child settlement", async () => {
  const session = promptSession("live");
  const runtime = promptHarness(session);
  const api = runtime as unknown as PiWebRuntime;
  const scope = session.sessionManager;
  const events: WebRuntimeEvent[] = [];
  runtime.subscribe(() => {
    throw new Error("broken observer");
  });
  runtime.subscribe((event) => events.push(event));
  (
    runtime as unknown as {
      attachActiveSession(
        owner: FakeAgentRuntime,
        session: PromptSession,
      ): void;
    }
  ).attachActiveSession(runtime.runtime, session);
  const owner = createExecutionAuthority();
  const remove = registerExecutionControl(scope, owner);
  const { authorityId, sessionId, sessionPath, generation } =
    api.getExecutionAuthority()!;
  const request = {
    authorityId,
    sessionId,
    sessionPath,
    expectedGeneration: generation,
    action: "pauseWrites" as const,
  };
  const mutate = api.controlExecutionAuthority.bind(api);
  const extra = { ...request, force: true };
  assert.throws(() => mutate(extra), {
    code: "INVALID_EXECUTION_AUTHORITY_REQUEST",
  });
  assert.throws(() => mutate({ ...request, sessionPath: "other" }), {
    code: "SESSION_CONFLICT",
  });
  const entered = deferred(),
    release = deferred();
  projectNativeTurnEvent.call(runtime, session, { type: "agent_start" });
  session.abort = async () => {
    entered.resolve();
    await release.promise;
    projectNativeTurnEvent.call(runtime, session, {
      type: "agent_settled",
      aborted: true,
    });
  };
  const stop = runtime.cancelTurn(activeNativeTurn(runtime)!);
  await entered.promise;
  const paused = mutate(request);
  assert.equal(paused.paused, true);
  assert.throws(() => mutate(request), {
    code: "EXECUTION_AUTHORITY_CONFLICT",
  });
  assert.throws(
    () =>
      mutate({
        ...request,
        action: "resumeWrites",
        expectedGeneration: undefined,
      }),
    { code: "EXECUTION_AUTHORITY_PRECONDITION_REQUIRED" },
  );
  release.resolve();
  await stop;
  const lease = await sessionChildExecutionAdmission(scope, {}).acquire(
    "direct",
  );
  assert.equal(api.getExecutionAuthority()?.quiescence, "unknown");
  lease.classify("writer");
  assert.equal(
    mutate({ ...request, expectedGeneration: undefined }).quiescence,
    "draining",
  );
  lease.release();
  assert.deepEqual(
    events.at(-1)?.detail?.executionAuthority,
    api.getExecutionAuthority(),
  );
  assert.equal(api.getExecutionAuthority()?.quiescence, "quiescent");
  mutate({
    ...request,
    action: "resumeWrites",
    expectedGeneration: paused.generation,
  });
  mutate({ ...request, expectedGeneration: undefined });
  assert.throws(
    () =>
      mutate({
        ...request,
        action: "resumeWrites",
        expectedGeneration: paused.generation,
      }),
    { code: "EXECUTION_AUTHORITY_CONFLICT" },
  );
  remove();
  assert.equal(events.at(-1)?.detail?.executionAuthority, null);
  assert.throws(() => mutate(request), { statusCode: 501 });
  const end = registerExecutionControl(scope, createExecutionAuthority());
  assert.throws(() => mutate(request), { code: "SESSION_CONFLICT" });
  end();
});
