/**
 * End-to-end smoke tests: manager behavior through a real ManagedRuntime,
 * exactly as the tool handlers drive it. The registry is test-only: the
 * scripted stub stands in for pi, whose own preconditions are covered in
 * pi-backend.test.ts.
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { Effect, Layer, ManagedRuntime, Stream } from "effect";
import { AgentToolRenderLedger } from "../../../extensions/shared/agent-tool-renderer.ts";
import { ChildExecutionAdmission } from "../../../extensions/shared/child-execution-admission.ts";
import { projectToolArguments } from "../../../extensions/shared/tool-arguments.ts";
import {
  BackendRegistry,
  type SubagentBackend,
} from "../../../extensions/subagents/src/backend.ts";
import { subagentCompletion } from "../../../extensions/subagents/src/completion.ts";
import type {
  BackendName,
  ParentContext,
  SpawnTask,
  SubagentEvent,
  SubagentStatus,
} from "../../../extensions/subagents/src/domain.ts";
import { SendError } from "../../../extensions/subagents/src/domain.ts";
import {
  MAX_RUNNING,
  MAX_RUNNING_BTW,
  makeSubagentManagerLayer,
  SubagentManager,
  type SubagentManagerConfig,
  type SubagentManagerShape,
} from "../../../extensions/subagents/src/manager.ts";
import { runTool } from "../../../extensions/subagents/src/runtime.ts";
import { makeStubBackend, stubSpend } from "../../support/subagents-stub.ts";

const STATUS_WAIT_TIMEOUT_MS = 5_000;

interface StatusWaitOptions {
  readonly agentId: string;
  readonly target: string;
  readonly read: () => SubagentStatus | undefined;
  readonly subscribe: (listener: () => void) => () => void;
  readonly matches: (status: SubagentStatus | undefined) => boolean;
  readonly timeoutMs?: number;
}

async function waitForStatus({
  agentId,
  target,
  read,
  subscribe,
  matches,
  timeoutMs = STATUS_WAIT_TIMEOUT_MS,
}: StatusWaitOptions) {
  let lastObserved = read();
  if (matches(lastObserved)) return lastObserved;

  await new Promise<void>((resolve, reject) => {
    let finished = false;
    let unsubscribe = () => {};
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      unsubscribe();
      reject(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for subagent ${agentId} to ${target}; last observed status: ${lastObserved ?? "missing"}`,
        ),
      );
    }, timeoutMs);
    const observe = () => {
      if (finished) return;
      lastObserved = read();
      if (!matches(lastObserved)) return;
      finished = true;
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };

    unsubscribe = subscribe(observe);
    if (finished) unsubscribe();
    else observe();
  });

  return lastObserved;
}

function waitForManagerStatus(
  manager: SubagentManagerShape,
  agentId: string,
  target: string,
  matches: (status: SubagentStatus | undefined) => boolean,
) {
  return waitForStatus({
    agentId,
    target,
    read: () => manager.view.get(agentId)?.status,
    subscribe: (listener) => manager.view.subscribeTo(agentId, listener),
    matches,
  });
}

const isSettledStatus = (status: SubagentStatus | undefined) =>
  status === "done" || status === "error";

describe("subagent manager", {
  concurrency: process.env.CI || process.platform === "win32" ? 1 : 4,
}, () => {
  test("direct transcript eviction releases completed native tool payloads", async () => {
    const ledger = new AgentToolRenderLedger();
    const events: SubagentEvent[] = [{ _tag: "RunStarted" }];
    for (let index = 0; index < 600; index++) {
      events.push({
        _tag: "ToolStart",
        toolId: `tool-${index}`,
        name: "fixture",
      });
      events.push({
        _tag: "ToolEnd",
        toolId: `tool-${index}`,
        name: "fixture",
        isError: false,
        outputPreview: "saved",
      });
    }
    events.push({
      _tag: "RunSettled",
      outcome: { _tag: "Completed", finalText: "done" },
    });
    const backend: SubagentBackend = {
      name: "pi",
      spawn: () =>
        Effect.succeed({
          meta: Effect.succeed({ backend: "pi", modelLabel: "fixture" }),
          events: Stream.fromIterable(events).pipe(
            Stream.map((event) => {
              if (event._tag === "ToolStart")
                ledger.start(event.toolId, event.name, {});
              if (event._tag === "ToolEnd")
                ledger.end(
                  event.toolId,
                  event.name,
                  { content: [{ type: "text", text: "saved" }] },
                  false,
                );
              return event;
            }),
          ),
          send: () => Effect.void,
          interrupt: Effect.void,
          toolRenderer: ledger,
        }),
    };
    await withManager(
      async (manager, runtime) => {
        const spawned = await runTool(
          runtime,
          manager.spawn("pi", task("retention")),
        );
        await runTool(runtime, manager.waitFor([spawned.id]));
        assert.equal(manager.view.get(spawned.id)?.transcript.length, 512);
        assert.equal(
          ledger.renderTool({ toolId: "tool-0", name: "fixture" }, 80),
          undefined,
        );
        // A retained result still has its native definition/result record, rather
        // than falling back to a truncated transcript-only rendering.
        assert.notEqual(
          Reflect.get(ledger, "executions").get("tool-599"),
          undefined,
        );
        assert.equal(Reflect.get(ledger, "executions").size, 512);
      },
      undefined,
      [backend],
    );
  });

  test("completed nested tools retain bounded start arguments and native parent identity", async () => {
    const args = projectToolArguments({
      padding: "x".repeat(12_000),
      path: "src/known.ts",
      offset: 4,
    });
    const events: SubagentEvent[] = [
      { _tag: "RunStarted" },
      {
        _tag: "ToolStart",
        toolId: "opaque-native-child",
        name: "read",
        parentToolCallId: "native-wrapper",
        ...args,
      },
      {
        _tag: "ToolEnd",
        toolId: "opaque-native-child",
        name: "read",
        isError: false,
        outputPreview: "# file content",
      },
      {
        _tag: "ToolEnd",
        toolId: "unobserved-start",
        name: "bash",
        parentToolCallId: "other-wrapper",
        isError: true,
        outputPreview: "200 7867",
      },
      { _tag: "RunSettled", outcome: { _tag: "Completed", finalText: "done" } },
    ];
    const backend: SubagentBackend = {
      name: "pi",
      spawn: () =>
        Effect.succeed({
          meta: Effect.succeed({ backend: "pi" }),
          events: Stream.fromIterable(events),
          send: () => Effect.void,
          interrupt: Effect.void,
        }),
    };
    await withManager(
      async (manager, runtime) => {
        const spawned = await runTool(
          runtime,
          manager.spawn("pi", task("nested calls")),
        );
        await runTool(runtime, manager.waitFor([spawned.id]));
        const snapshot = manager.view.get(spawned.id)!;
        assert.deepEqual(snapshot.liveTools, []);
        const result = snapshot.transcript[0];
        assert.equal(result?.kind, "toolResult");
        if (result?.kind !== "toolResult") throw new Error("Missing result");
        assert.equal(result.toolId, "opaque-native-child");
        assert.equal(result.parentToolCallId, "native-wrapper");
        assert.deepEqual(result.evidenceArguments, {
          path: "src/known.ts",
          offset: 4,
        });
        assert.equal(result.argsTruncated, true);
        assert.ok(Buffer.byteLength(result.argsPreview!) <= 4096);
        assert.equal(result.outputPreview, "# file content");
        const orphan = snapshot.transcript[1];
        assert.ok(orphan?.kind === "toolResult");
        assert.equal(orphan.parentToolCallId, "other-wrapper");
        assert.equal(orphan.argsPreview, undefined);
        assert.equal(orphan.evidenceArguments, undefined);
        assert.equal(orphan.argsTruncated, undefined);
      },
      undefined,
      [backend],
    );
  });

  const stubBackend = () =>
    makeStubBackend({
      backend: "pi",
      defaultModelLabel: "stub/sonnet",
      contextWindow: 200_000,
      toolName: "Bash",
      cadenceMs: 40,
    });

  const createTestRuntime = (
    managerConfig?: SubagentManagerConfig,
    backends: readonly SubagentBackend[] = [stubBackend()],
  ) =>
    ManagedRuntime.make(
      makeSubagentManagerLayer(managerConfig).pipe(
        Layer.provide(
          Layer.sync(
            BackendRegistry,
            () =>
              new Map<BackendName, SubagentBackend>(
                backends.map((backend) => [backend.name, backend]),
              ),
          ),
        ),
      ),
    );

  const parent: ParentContext = {
    parentCwd: process.cwd(),
    projectTrusted: false,
  };

  function task(prompt: string): SpawnTask {
    return { prompt, title: "test", cwd: process.cwd(), parent };
  }

  async function withManager(
    run: (
      manager: SubagentManagerShape,
      runtime: ReturnType<typeof createTestRuntime>,
    ) => Promise<void>,
    managerConfig?: SubagentManagerConfig,
    backends?: readonly SubagentBackend[],
  ) {
    const runtime = createTestRuntime(managerConfig, backends);
    try {
      const manager = await runtime.runPromise(SubagentManager);
      await run(manager, runtime);
    } finally {
      await runtime.dispose();
    }
  }

  test("status waits fail within their own deadline with diagnostic state", async () => {
    let unsubscribed = false;

    await assert.rejects(
      waitForStatus({
        agentId: "sa-stuck",
        target: "leave running",
        read: () => "running",
        subscribe: () => () => {
          unsubscribed = true;
        },
        matches: isSettledStatus,
        timeoutMs: 10,
      }),
      /Timed out after 10ms waiting for subagent sa-stuck to leave running; last observed status: running/,
    );
    assert.equal(unsubscribed, true);
  });

  test("FAIL: Direct and BTW share session admission without weakening their local pools", async () => {
    const admission = new ChildExecutionAdmission({ maxActive: 1 });
    await withManager(
      async (manager, runtime) => {
        const direct = await runTool(
          runtime,
          manager.spawn("pi", task("Direct holds the shared slot")),
        );
        const abort = new AbortController();
        const btw = runTool(
          runtime,
          manager.spawn("pi", { ...task("BTW waits"), origin: "btw" }),
          { signal: abort.signal },
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.deepEqual(admission.snapshot().heldByOrigin, {
          workflow: 0,
          direct: 1,
          btw: 0,
        });
        assert.deepEqual(admission.snapshot().queuedByOrigin, {
          workflow: 0,
          direct: 0,
          btw: 1,
        });
        abort.abort(new Error("BTW launch cancelled"));
        await assert.rejects(btw, /Operation was aborted/);
        await runTool(runtime, manager.waitFor([direct.id]));
        assert.equal(admission.snapshot().held, 0);
        assert.equal(admission.snapshot().queued, 0);
      },
      { admission },
    );
  });

  test("FAIL: a waiting Direct spawn does not call its child factory", async () => {
    const admission = new ChildExecutionAdmission({ maxActive: 1 });
    const base = stubBackend();
    let factoryCalls = 0;
    const countingBackend: SubagentBackend = {
      ...base,
      spawn: (spawnTask) => {
        factoryCalls++;
        return base.spawn(spawnTask);
      },
    };
    await withManager(
      async (manager, runtime) => {
        const held = await runTool(
          runtime,
          manager.spawn("pi", task("Direct owns the only slot")),
        );
        assert.equal(factoryCalls, 1);
        const abort = new AbortController();
        const queued = runTool(
          runtime,
          manager.spawn("pi", task("must not construct yet")),
          { signal: abort.signal },
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(factoryCalls, 1);
        abort.abort();
        await assert.rejects(queued, /Operation was aborted/);
        await runTool(runtime, manager.waitFor([held.id]));
      },
      { admission },
      [countingBackend],
    );
  });

  test("releases the Direct pool reservation when shared admission is cancelled", async () => {
    const admission = new ChildExecutionAdmission({ maxActive: 1 });
    await withManager(
      async (manager, runtime) => {
        const blocker = await admission.acquire("workflow");
        const abort = new AbortController();
        const queued = runTool(
          runtime,
          manager.spawn("pi", task("cancelled Direct reservation")),
          { signal: abort.signal },
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(admission.snapshot().queuedByOrigin.direct, 1);
        abort.abort(new Error("cancel queued Direct spawn"));
        await assert.rejects(queued, /Operation was aborted/);
        blocker.release();

        const spawned = await runTool(
          runtime,
          Effect.forEach(
            Array.from({ length: MAX_RUNNING }, (_, index) =>
              task(`Direct ${index + 1}`),
            ),
            (spawnTask) => manager.spawn("pi", spawnTask),
            { concurrency: "unbounded" },
          ),
        );
        assert.equal(spawned.length, MAX_RUNNING);
      },
      { admission },
    );
  });

  test("releases the BTW pool reservation when shared admission is cancelled", async () => {
    const admission = new ChildExecutionAdmission({ maxActive: 1 });
    await withManager(
      async (manager, runtime) => {
        const blocker = await admission.acquire("workflow");
        const abort = new AbortController();
        const queued = runTool(
          runtime,
          manager.spawn("pi", {
            ...task("cancelled BTW reservation"),
            origin: "btw",
          }),
          { signal: abort.signal },
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(admission.snapshot().queuedByOrigin.btw, 1);
        abort.abort(new Error("cancel queued BTW spawn"));
        await assert.rejects(queued, /Operation was aborted/);
        blocker.release();

        const spawned = await runTool(
          runtime,
          Effect.forEach(
            Array.from({ length: MAX_RUNNING_BTW }, (_, index) => ({
              ...task(`BTW ${index + 1}`),
              origin: "btw" as const,
            })),
            (spawnTask) => manager.spawn("pi", spawnTask),
            { concurrency: "unbounded" },
          ),
        );
        assert.equal(spawned.length, MAX_RUNNING_BTW);
      },
      { admission },
    );
  });

  test("releases local pool reservations when shared admission rejects queued spawns", async () => {
    for (const [origin, limit] of [
      ["model", MAX_RUNNING],
      ["btw", MAX_RUNNING_BTW],
    ] as const) {
      const admission = new ChildExecutionAdmission({
        maxActive: 1,
        maxQueued: 0,
      });
      await withManager(
        async (manager, runtime) => {
          const blocker = await admission.acquire("workflow");
          for (let index = 0; index < limit + 1; index++) {
            await assert.rejects(
              runTool(
                runtime,
                manager.spawn("pi", {
                  ...task(`rejected ${origin} reservation ${index}`),
                  origin,
                }),
              ),
              /Too many child executions are already waiting/,
            );
          }
          blocker.release();

          const spawned = await runTool(
            runtime,
            manager.spawn("pi", {
              ...task(`${origin} after rejection`),
              origin,
            }),
          );
          assert.equal(spawned.origin, origin === "btw" ? "btw" : "model");
        },
        { admission },
      );
    }
  });

  test("FAIL: a Direct spawn aborted as admission grants its slot releases the permit", async () => {
    const admission = new ChildExecutionAdmission({ maxActive: 1 });
    await withManager(
      async (manager, runtime) => {
        const blocker = await admission.acquire("workflow");
        const abort = new AbortController();
        const queued = runTool(
          runtime,
          manager.spawn("pi", task("granted then aborted")),
          { signal: abort.signal },
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(admission.snapshot().queuedByOrigin.direct, 1);
        // The Workflow child settles and the user presses Esc in the same turn:
        // admission grants the queued spawn before its fiber can resume.
        blocker.release();
        abort.abort(new Error("Esc"));
        await assert.rejects(queued);
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(manager.view.list().length, 0);
        assert.equal(admission.snapshot().held, 0);
      },
      { admission },
    );
  });

  test("FAIL: one Esc aborting two parallel Direct spawns leaves no held permit", async () => {
    const base = stubBackend();
    // Real Pi child startup takes long enough for one turn abort to interrupt
    // the first spawn mid-startup while the second is still queued.
    const slow: SubagentBackend = {
      ...base,
      spawn: (spawnTask) =>
        Effect.andThen(Effect.sleep("2 seconds"), base.spawn(spawnTask)),
    };
    const admission = new ChildExecutionAdmission({ maxActive: 1 });
    await withManager(
      async (manager, runtime) => {
        const turn = new AbortController();
        const spawns = ["A", "B"].map((name) =>
          runTool(runtime, manager.spawn("pi", task(name)), {
            signal: turn.signal,
          }).catch((error: unknown) => error),
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(admission.snapshot().held, 1);
        assert.equal(admission.snapshot().queued, 1);
        turn.abort(new Error("Esc"));
        await Promise.all(spawns);
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(manager.view.list().length, 0);
        assert.equal(admission.snapshot().held, 0);
        assert.equal(admission.snapshot().queued, 0);
      },
      { admission },
      [slow],
    );
  });

  test("FAIL: a Direct restart aborted as admission grants its slot releases the permit", async () => {
    const admission = new ChildExecutionAdmission({ maxActive: 1 });
    await withManager(
      async (manager, runtime) => {
        const snap = await runTool(
          runtime,
          manager.spawn("pi", task("settle before restart")),
        );
        await runTool(runtime, manager.waitFor([snap.id]));
        assert.equal(admission.snapshot().held, 0);

        const blocker = await admission.acquire("workflow");
        const abort = new AbortController();
        const restart = runTool(runtime, manager.send(snap.id, "again"), {
          signal: abort.signal,
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(admission.snapshot().queuedByOrigin.direct, 1);
        blocker.release();
        abort.abort(new Error("Esc"));
        await assert.rejects(restart);
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(admission.snapshot().held, 0);
      },
      { admission },
    );
  });

  test("FAIL: explicit cancel at a restart grant prevents the backend send", async () => {
    const admission = new ChildExecutionAdmission({ maxActive: 1 });
    const sent: string[] = [];
    const base = stubBackend();
    const backend: SubagentBackend = {
      ...base,
      spawn: (spawnTask) =>
        base.spawn(spawnTask).pipe(
          Effect.map((session) => ({
            ...session,
            send: (text) => {
              sent.push(text);
              return session.send(text);
            },
          })),
        ),
    };
    await withManager(
      async (manager, runtime) => {
        const snap = await runTool(runtime, manager.spawn("pi", task("First")));
        await runTool(runtime, manager.waitFor([snap.id]));
        const firstGeneration = snap.runGeneration;
        const firstText = snap.finalText;
        const blocker = await admission.acquire("workflow");
        const restart = runTool(runtime, manager.send(snap.id, "cancelled"));
        const rejected = assert.rejects(restart, /aborted/);
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(admission.snapshot().queued, 1);
        let cancelled = false;
        const unsubscribe = admission.subscribe(() => {
          if (cancelled || admission.snapshot().heldByOrigin.direct !== 1)
            return;
          cancelled = runtime.runSync(manager.cancel([snap.id]))[0]!.cancelled;
        });
        try {
          blocker.release();
          await rejected;
          await runTool(runtime, manager.waitFor([snap.id]));
          assert.equal(cancelled, true);
          assert.deepEqual(sent, []);
          assert.equal(snap.runGeneration, firstGeneration);
          assert.equal(snap.finalText, firstText);
          assert.equal(admission.snapshot().held, 0);
          assert.equal(admission.snapshot().queued, 0);
        } finally {
          unsubscribe();
        }
      },
      { admission },
      [backend],
    );
  });

  test("FAIL: cancelled restart cleanup cannot overwrite an immediate replacement", async () => {
    const admission = new ChildExecutionAdmission({ maxActive: 1 });
    await withManager(
      async (manager, runtime) => {
        const snap = await runTool(runtime, manager.spawn("pi", task("First")));
        await runTool(runtime, manager.waitFor([snap.id]));
        const firstGeneration = snap.runGeneration!;
        const blocker = await admission.acquire("workflow");
        const restart = runTool(runtime, manager.send(snap.id, "cancelled"));
        const rejected = assert.rejects(restart, /aborted/);
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(admission.snapshot().queued, 1);
        let cancelled = false;
        let replacement: Promise<void> | undefined;
        const unsubscribe = admission.subscribe(() => {
          if (cancelled || admission.snapshot().heldByOrigin.direct !== 1)
            return;
          cancelled = runtime.runSync(manager.cancel([snap.id]))[0]!.cancelled;
          replacement = runTool(runtime, manager.send(snap.id, "replacement"));
        });
        try {
          blocker.release();
          await rejected;
          assert.equal(cancelled, true);
          assert.ok(replacement);
          await replacement;
          await runTool(runtime, manager.waitFor([snap.id]));
          assert.equal(snap.runGeneration, firstGeneration + 1);
          assert.match(snap.finalText, /replacement/);
          assert.doesNotMatch(snap.finalText, /cancelled/);
          assert.equal(admission.snapshot().held, 0);
          assert.equal(admission.snapshot().queued, 0);
        } finally {
          unsubscribe();
          await replacement?.catch(() => {});
        }
      },
      { admission },
    );
  });

  test("FAIL: a second send cannot bypass a queued restart's admission", async () => {
    const admission = new ChildExecutionAdmission({ maxActive: 1 });
    const sent: string[] = [];
    const base = stubBackend();
    const backend: SubagentBackend = {
      ...base,
      spawn: (spawnTask) =>
        base.spawn(spawnTask).pipe(
          Effect.map((session) => ({
            ...session,
            send: (text) => {
              sent.push(text);
              return session.send(text);
            },
          })),
        ),
    };
    await withManager(
      async (manager, runtime) => {
        const snap = await runTool(runtime, manager.spawn("pi", task("First")));
        await runTool(runtime, manager.waitFor([snap.id]));
        const firstGeneration = snap.runGeneration;
        const blocker = await admission.acquire("workflow");
        const restart = runTool(runtime, manager.send(snap.id, "admitted"));
        await new Promise((resolve) => setTimeout(resolve, 0));
        const queued = admission.snapshot();
        assert.equal(queued.queuedByOrigin.direct, 1);
        try {
          await assert.rejects(
            runTool(runtime, manager.send(snap.id, "bypass")),
            /restart is waiting for a shared child execution slot/,
          );
          assert.deepEqual(sent, []);
          assert.equal(snap.runGeneration, firstGeneration);
          assert.deepEqual(admission.snapshot(), queued);
        } finally {
          blocker.release();
          await restart;
        }
        await runTool(runtime, manager.waitFor([snap.id]));
        assert.deepEqual(sent, ["admitted"]);
        assert.equal(admission.snapshot().held, 0);
        assert.equal(admission.snapshot().queued, 0);
      },
      { admission },
      [backend],
    );
  });

  test("FAIL: cleanup after lease storage preserves a replacement's cancellation identity", async () => {
    const admission = new ChildExecutionAdmission({ maxActive: 1 });
    await withManager(
      async (manager, runtime) => {
        const snap = await runTool(runtime, manager.spawn("pi", task("First")));
        await runTool(runtime, manager.waitFor([snap.id]));
        const firstGeneration = snap.runGeneration;
        const firstText = snap.finalText;
        const blocker = await admission.acquire("workflow");
        const acquire = admission.acquire.bind(admission);
        let intercept = true;
        let firstCancelled = false;
        let replacementCancelled = false;
        let replacementGranted = false;
        let replacement: Promise<void> | undefined;
        admission.acquire = (origin, signal) => {
          const pending = acquire(origin, signal);
          if (origin === "direct" && intercept) {
            intercept = false;
            void pending.then(() =>
              // Let the manager's continuation store the old lease, then
              // cancel before the Effect fiber resumes and dispatches it.
              queueMicrotask(() => {
                firstCancelled = runtime.runSync(manager.cancel([snap.id]))[0]!
                  .cancelled;
                replacement = runTool(
                  runtime,
                  manager.send(snap.id, "replacement"),
                );
                void replacement.catch(() => {});
              }),
            );
          }
          return pending;
        };
        const unsubscribe = admission.subscribe(() => {
          const state = admission.snapshot();
          if (
            !firstCancelled ||
            replacementGranted ||
            state.heldByOrigin.direct !== 1 ||
            state.queued !== 0
          )
            return;
          replacementGranted = true;
          replacementCancelled = runtime.runSync(manager.cancel([snap.id]))[0]!
            .cancelled;
        });
        const restart = runTool(runtime, manager.send(snap.id, "cancelled"));
        const rejected = assert.rejects(restart, /aborted/);
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(admission.snapshot().queued, 1);
        try {
          blocker.release();
          await rejected;
          assert.ok(replacement);
          assert.equal(replacementCancelled, true);
          await assert.rejects(replacement, /aborted/);
          await runTool(runtime, manager.waitFor([snap.id]));
          assert.equal(snap.runGeneration, firstGeneration);
          assert.equal(snap.finalText, firstText);
          assert.equal(admission.snapshot().held, 0);
          assert.equal(admission.snapshot().queued, 0);
        } finally {
          unsubscribe();
          await replacement?.catch(() => {});
        }
      },
      { admission },
    );
  });

  test("FAIL: a backend-rejected restart releases its lease and retry still needs admission", async () => {
    const admission = new ChildExecutionAdmission({ maxActive: 1 });
    const base = stubBackend();
    let rejectNextSend = true;
    const backend: SubagentBackend = {
      ...base,
      spawn: (spawnTask) =>
        base.spawn(spawnTask).pipe(
          Effect.map((session) => ({
            ...session,
            send: (text) =>
              Effect.suspend(() => {
                if (rejectNextSend) {
                  rejectNextSend = false;
                  return new SendError({ message: "backend rejected restart" });
                }
                return session.send(text);
              }),
          })),
        ),
    };
    await withManager(
      async (manager, runtime) => {
        const snap = await runTool(runtime, manager.spawn("pi", task("First")));
        await runTool(runtime, manager.waitFor([snap.id]));
        await assert.rejects(
          runTool(runtime, manager.send(snap.id, "rejected")),
          /backend rejected restart/,
        );
        assert.equal(admission.snapshot().held, 0);

        const blocker = await admission.acquire("workflow");
        const retry = runTool(runtime, manager.send(snap.id, "retry"));
        try {
          await new Promise((resolve) => setTimeout(resolve, 0));
          assert.equal(admission.snapshot().queuedByOrigin.direct, 1);
        } finally {
          blocker.release();
          await retry;
        }
        await runTool(runtime, manager.waitFor([snap.id]));
        assert.match(snap.finalText, /retry/);
        assert.equal(admission.snapshot().held, 0);
        assert.equal(admission.snapshot().queued, 0);
      },
      { admission },
      [backend],
    );
  });

  test("FAIL: an uncertain Direct stop retains its shared slot and cannot restart", async () => {
    const admission = new ChildExecutionAdmission({ maxActive: 1 });
    await withManager(
      async (manager, runtime) => {
        const snap = await runTool(
          runtime,
          manager.spawn("pi", task("HANG: STUCKSTOP: stop remains uncertain")),
        );
        await runTool(runtime, manager.cancel([snap.id]));
        assert.equal(admission.snapshot().held, 1);
        assert.equal(subagentCompletion(snap).observed.outcome, "uncertain");
        assert.match(
          manager.view.get(snap.id)?.errorText ?? "",
          /termination is uncertain/,
        );
        await assert.rejects(
          runTool(runtime, manager.send(snap.id, "do not restart")),
          /previous termination is uncertain/,
        );
      },
      { admission, stopTimeoutMs: 10 },
    );
  });

  test("stub subagent completes and delivers a final result", async () => {
    await withManager(async (manager, runtime) => {
      const settled: Array<{ id: string; consumed: boolean }> = [];
      manager.view.setOnSettled((snap, consumed) =>
        settled.push({ id: snap.id, consumed }),
      );

      const snap = await runTool(
        runtime,
        manager.spawn("pi", task("Say hello to the tests")),
      );
      assert.equal(snap.status, "running");
      assert.equal(snap.backend, "pi");
      assert.ok(snap.meta.sessionFilePath);

      const pendingUpdates: string[][] = [];
      let liveUpdates = 0;
      const unsubscribe = manager.view.subscribeTo(
        snap.id,
        () => liveUpdates++,
      );
      try {
        await runTool(
          runtime,
          manager.waitFor([snap.id], (pending) => pendingUpdates.push(pending)),
        );
      } finally {
        unsubscribe();
      }
      assert.deepEqual(pendingUpdates, [[snap.id]]);
      assert.ok(
        liveUpdates > 1,
        "live progress subscribers still receive streaming events",
      );
      const done = manager.view.get(snap.id);
      assert.ok(done);
      assert.equal(done.status, "done");
      assert.equal(done.outcome, "completed");
      assert.match(
        done.finalText,
        /\[stub:pi\] completed: Say hello to the tests/,
      );
      assert.ok(done.turns >= 2);
      assert.ok(done.transcript.some((item) => item.kind === "toolResult"));
      // The waitFor marked the settle as consumed.
      assert.deepEqual(settled, [{ id: snap.id, consumed: true }]);
    });
  });

  test("usage events fold cumulative spend onto the snapshot", async () => {
    await withManager(async (manager, runtime) => {
      const snap = await runTool(
        runtime,
        manager.spawn("pi", task("measure spend")),
      );
      await runTool(runtime, manager.waitFor([snap.id]));
      // The stub emits spend on the mid-turn UsageChanged only; the final
      // usage event carries none, so the settled snapshot kept the last value.
      assert.deepEqual(manager.view.get(snap.id)?.spend, stubSpend(0));

      await runTool(runtime, manager.send(snap.id, "Second turn"));
      await waitForManagerStatus(
        manager,
        snap.id,
        "start the second run",
        (status) => status === "running",
      );
      await runTool(runtime, manager.waitFor([snap.id]));
      assert.deepEqual(manager.view.get(snap.id)?.spend, stubSpend(1));
    });
  });

  test("FAIL: prompts settle as errors; unconsumed settles are delivered", async () => {
    await withManager(async (manager, runtime) => {
      const settled: Array<{ id: string; consumed: boolean }> = [];
      manager.view.setOnSettled((snap, consumed) =>
        settled.push({ id: snap.id, consumed }),
      );

      const snap = await runTool(
        runtime,
        manager.spawn("pi", task("FAIL: blow up please")),
      );
      // Observe without wait-interest so the settle is delivered unconsumed.
      await waitForManagerStatus(
        manager,
        snap.id,
        "settle after the failed run",
        isSettledStatus,
      );
      const failed = manager.view.get(snap.id);
      assert.equal(failed?.status, "error");
      assert.equal(failed?.outcome, "failed");
      assert.match(failed?.errorText ?? "", /task failed/);
      assert.deepEqual(settled, [{ id: snap.id, consumed: false }]);
    });
  });

  test("cancel interrupts a running stub subagent", async () => {
    await withManager(async (manager, runtime) => {
      const snap = await runTool(
        runtime,
        manager.spawn("pi", {
          ...task("Long running task"),
          worktree: {
            path: "/repo/.git/pi-worktrees/impl-1",
            branch: "pi/impl-1",
            repoCwd: "/repo",
          },
        }),
      );
      assert.equal(snap.worktreeBranch, "pi/impl-1");
      const report = await runTool(runtime, manager.cancel([snap.id]));
      assert.deepEqual(report, [
        { id: snap.id, title: "test", status: "error", cancelled: true },
      ]);
      assert.equal(manager.view.get(snap.id)?.errorText, "Run was aborted");
      assert.equal(manager.view.get(snap.id)?.outcome, "interrupted");
    });
  });

  test("spawn origin propagates to ids, snapshots, and settlement", async () => {
    await withManager(async (manager, runtime) => {
      const settled: Array<{ id: string; origin: string }> = [];
      manager.view.setOnSettled((snap) =>
        settled.push({ id: snap.id, origin: snap.origin }),
      );

      const model = await runTool(
        runtime,
        manager.spawn("pi", task("model task")),
      );
      const btw = await runTool(
        runtime,
        manager.spawn("pi", { ...task("side question"), origin: "btw" }),
      );

      assert.match(model.id, /^sa-/);
      assert.equal(model.origin, "model");
      assert.match(btw.id, /^btw-/);
      assert.equal(btw.origin, "btw");

      await runTool(runtime, manager.cancel([model.id, btw.id]));
      assert.deepEqual(
        settled.sort((a, b) => a.id.localeCompare(b.id)),
        [
          { id: btw.id, origin: "btw" },
          { id: model.id, origin: "model" },
        ].sort((a, b) => a.id.localeCompare(b.id)),
      );
    });
  });

  test("restored session counters continue both id sequences without reuse", async () => {
    await withManager(
      async (manager, runtime) => {
        const model = await runTool(
          runtime,
          manager.spawn("pi", task("model task")),
        );
        const btw = await runTool(
          runtime,
          manager.spawn("pi", { ...task("side question"), origin: "btw" }),
        );

        assert.equal(model.id, "sa-42");
        assert.equal(btw.id, "btw-8");
      },
      { initialModelCounter: 41, initialBtwCounter: 7 },
    );
  });

  test("by-the-way sessions run in their own pool, separate from the model pool", async () => {
    await withManager(async (manager, runtime) => {
      // Fill the entire btw pool.
      const btwTasks: SpawnTask[] = Array.from(
        { length: MAX_RUNNING_BTW },
        () => ({
          ...task("side question"),
          origin: "btw" as const,
        }),
      );
      const btwSpawns = await runTool(
        runtime,
        Effect.forEach(
          btwTasks,
          (spawnTask) => manager.spawn("pi", spawnTask),
          {
            concurrency: "unbounded",
          },
        ),
      );
      assert.equal(btwSpawns.length, MAX_RUNNING_BTW);

      // A full btw pool must NOT starve the model pool: the model can still spawn
      // its full quota. This is the regression guard for the phantom-slot bug.
      const modelTasks: SpawnTask[] = Array.from(
        { length: MAX_RUNNING },
        (_, n) => task(`Task ${n + 1}`),
      );
      const modelSpawns = await runTool(
        runtime,
        Effect.forEach(
          modelTasks,
          (spawnTask) => manager.spawn("pi", spawnTask),
          {
            concurrency: "unbounded",
          },
        ),
      );
      assert.equal(modelSpawns.length, MAX_RUNNING);

      // An extra btw aside is rejected against the btw cap, naming that pool.
      await assert.rejects(
        runTool(
          runtime,
          manager.spawn("pi", { ...task("another aside"), origin: "btw" }),
        ),
        /Max 2 by-the-way sessions/,
      );
    });
  });

  test("the concurrency cap rejects a fifth running subagent", async () => {
    await withManager(async (manager, runtime) => {
      const spawns = await runTool(
        runtime,
        Effect.forEach(
          [1, 2, 3, 4],
          (n) => manager.spawn("pi", task(`Task ${n}`)),
          { concurrency: "unbounded" },
        ),
      );
      assert.equal(spawns.length, 4);
      await assert.rejects(
        runTool(runtime, manager.spawn("pi", task("Task 5"))),
        /Max 4 subagent sessions/,
      );
    });
  });

  test("a refused spawn releases its concurrency reservation", async () => {
    await withManager(async (manager, runtime) => {
      await assert.rejects(
        runTool(runtime, manager.spawn("pi", task("SPAWNFAIL: refuse me"))),
        /refused to spawn/,
      );
      // The failed spawn must release its concurrency reservation.
      const snap = await runTool(runtime, manager.spawn("pi", task("ok")));
      assert.equal(snap.backend, "pi");
    });
  });

  test("idle restarts respect the concurrency cap", async () => {
    await withManager(async (manager, runtime) => {
      // Settle one subagent, then fill all four slots with running ones.
      const settled = await runTool(
        runtime,
        manager.spawn("pi", task("early finisher")),
      );
      await runTool(runtime, manager.waitFor([settled.id]));
      await runTool(
        runtime,
        Effect.forEach(
          [1, 2, 3, 4],
          (n) => manager.spawn("pi", task(`Task ${n}`)),
          { concurrency: "unbounded" },
        ),
      );
      // Restarting the settled one would be a fifth concurrent run.
      await assert.rejects(
        runTool(runtime, manager.send(settled.id, "go again")),
        /Max 4 subagent sessions/,
      );
      assert.equal(manager.view.get(settled.id)?.status, "done");
    });
  });

  test("restarting a settled subagent settles again so its result re-delivers", async () => {
    // subagent_send relies on this: the restart must re-fire onSettled with
    // consumed=false, which is what re-delivers the new result to the parent.
    await withManager(async (manager, runtime) => {
      const settles: Array<{ id: string; consumed: boolean }> = [];
      manager.view.setOnSettled((snap, consumed) =>
        settles.push({ id: snap.id, consumed }),
      );
      const snap = await runTool(runtime, manager.spawn("pi", task("First")));
      // Let the first run settle on its own (unconsumed, as after a spawn).
      await waitForManagerStatus(
        manager,
        snap.id,
        "settle after the first run",
        isSettledStatus,
      );
      assert.equal(settles.length, 1);
      assert.equal(settles[0]?.consumed, false);

      await runTool(runtime, manager.send(snap.id, "Second"));
      await waitForManagerStatus(
        manager,
        snap.id,
        "start the restarted run",
        (status) => status === "running",
      );
      await waitForManagerStatus(
        manager,
        snap.id,
        "settle after the restarted run",
        isSettledStatus,
      );
      assert.equal(settles.length, 2);
      assert.equal(settles[1]?.id, snap.id);
      assert.equal(settles[1]?.consumed, false);
    });
  });

  test("send steers an idle subagent into another turn", async () => {
    await withManager(async (manager, runtime) => {
      const snap = await runTool(
        runtime,
        manager.spawn("pi", task("First turn")),
      );
      await runTool(runtime, manager.waitFor([snap.id]));
      const afterFirst = manager.view.get(snap.id);
      assert.equal(afterFirst?.status, "done");
      const firstGeneration = afterFirst?.runGeneration;
      assert.equal(firstGeneration, 1);
      const firstCompletion = subagentCompletion(afterFirst!);

      await runTool(runtime, manager.send(snap.id, "Second turn"));
      // The fresh run flips the status back to running...
      await waitForManagerStatus(
        manager,
        snap.id,
        "start the second turn",
        (status) => status === "running",
      );
      const running = manager.view.get(snap.id)!;
      assert.equal(running.finalText, "");
      assert.equal(subagentCompletion(running).observed.evidenceRef, undefined);
      assert.equal(subagentCompletion(running).modelClaimed.status, "unknown");
      await runTool(runtime, manager.waitFor([snap.id]));
      const afterSecond = manager.view.get(snap.id);
      assert.equal(afterSecond?.status, "done");
      assert.equal(afterSecond?.runGeneration, 2);
      assert.equal(afterSecond?.completionGeneration, 2);
      assert.notEqual(
        subagentCompletion(afterSecond!).identity.executionId,
        firstCompletion.identity.executionId,
      );
      assert.match(afterSecond?.finalText ?? "", /Second turn/);
    });
  });

  test("cancel issued in the restart window stops the new run", () => {
    return withManager(async (manager, runtime) => {
      const snap = await runTool(runtime, manager.spawn("pi", task("First")));
      await runTool(runtime, manager.waitFor([snap.id]));
      assert.equal(manager.view.get(snap.id)?.status, "done");

      await runTool(runtime, manager.send(snap.id, "Second"));
      const report = await runTool(runtime, manager.cancel([snap.id]));
      assert.deepEqual(report, [
        { id: snap.id, title: "test", status: "error", cancelled: true },
      ]);
      assert.equal(manager.view.get(snap.id)?.errorText, "Run was aborted");
    });
  });

  test("a wait issued alongside a restart does not return the stale run", () => {
    // pi executes same-message tool calls in parallel, so subagent_send and
    // subagent_wait can start together. The restart occupies the slot before
    // RunStarted flips status, so waitFor must honor `restarting` or it returns
    // the previous run's output as the answer to the message just sent.
    return withManager(async (manager, runtime) => {
      const snap = await runTool(runtime, manager.spawn("pi", task("First")));
      await runTool(runtime, manager.waitFor([snap.id]));
      assert.equal(manager.view.get(snap.id)?.status, "done");

      await runTool(runtime, manager.send(snap.id, "Second"));
      // Without the fix this resolves immediately against the settled run.
      await runTool(runtime, manager.waitFor([snap.id]));
      const after = manager.view.get(snap.id);
      assert.equal(after?.status, "done");
      assert.match(after?.finalText ?? "", /Second/);
    });
  });

  test("responsive runs preserve their final outcome", async () => {
    await withManager(async (manager, runtime) => {
      const snap = await runTool(
        runtime,
        manager.spawn("pi", task("Slow but responsive")),
      );
      await runTool(runtime, manager.waitFor([snap.id]));
      const done = manager.view.get(snap.id);
      assert.equal(done?.status, "done");
      assert.match(
        done?.finalText ?? "",
        /\[stub:pi\] completed: Slow but responsive/,
      );
      assert.equal(done?.errorText, undefined);
    });
  });
});
