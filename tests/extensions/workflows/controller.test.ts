import assert from "node:assert/strict";
import { test } from "node:test";
import { RunController } from "../../../extensions/workflows/controller.ts";
import { shutdownActiveWorkflowRuns } from "../../../extensions/workflows/index.ts";
import {
  ChildExecutionAdmission,
  getSessionChildExecutionAdmission,
  sessionChildExecutionAdmission,
} from "../../../extensions/shared/child-execution-admission.ts";

const delay = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

test("RunController reserves calls synchronously and caps global fanout", async () => {
  const controller = new RunController(undefined, 4);
  let active = 0;
  let peak = 0;
  const tasks = Array.from({ length: 12 }, (_, index) =>
    controller.schedule(async () => {
      active++;
      peak = Math.max(peak, active);
      await delay(5);
      active--;
      return index;
    }),
  );
  assert.deepEqual(
    await Promise.all(tasks),
    Array.from({ length: 12 }, (_, i) => i),
  );
  assert.equal(peak, 4);
  assert.equal(await controller.settle(), true);
});

test("FAIL: workflow waits for the shared Session slot before creating its child", async () => {
  const admission = new ChildExecutionAdmission({ maxActive: 1 });
  const direct = await admission.acquire("direct");
  const controller = new RunController(undefined, 2, 8, admission);
  let factoryCalls = 0;
  const workflow = controller.schedule(async () => {
    factoryCalls++;
    return "workflow started";
  });

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(factoryCalls, 0);
  assert.deepEqual(admission.snapshot().queuedByOrigin, {
    workflow: 1,
    direct: 0,
    btw: 0,
  });
  direct.release();
  assert.equal(await workflow, "workflow started");
  assert.equal(factoryCalls, 1);
  assert.equal(admission.snapshot().held, 0);
});

test("retains the shared Session slot when child cleanup is uncertain", async () => {
  const owner = {};
  const admission = sessionChildExecutionAdmission(owner, { maxActive: 1 });
  const controller = new RunController(undefined, 1, 8, admission);

  await controller.schedule(async (_signal, retainAdmissionLease, classify) => {
    classify("writer");
    assert.equal(admission.snapshot().writers, 1);
    retainAdmissionLease();
  });
  assert.equal(admission.snapshot().unknown, 1);
  assert.equal(admission.snapshot().held, 1);

  const queued = controller.schedule(async () => "must remain queued");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(admission.snapshot().queued, 1);
  admission.shutdown();
  await assert.rejects(queued, /parent Session is shutting down/);

  // Reload uses the same SessionManager. Uncertain terminal cleanup must not
  // disappear when the new extensions ask for their shared admission owner.
  for (const origin of ["direct", "btw", "workflow"] as const) {
    const reloaded = sessionChildExecutionAdmission(owner, { maxActive: 1 });
    await assert.rejects(
      reloaded.acquire(origin),
      /parent Session is shutting down/,
    );
  }
  assert.equal(getSessionChildExecutionAdmission(owner)?.snapshot().held, 1);
});

test("reload preserves a timed-out workflow lease until its late terminal release", async () => {
  const owner = {};
  const admission = sessionChildExecutionAdmission(owner, { maxActive: 1 });
  const controller = new RunController(undefined, 1, 8, admission);
  let finish!: () => void;
  const started = new Promise<void>((resolveStarted) => {
    finish = resolveStarted;
  });
  let complete!: () => void;
  const pending = controller.schedule(() => {
    finish();
    return new Promise<void>((resolve) => {
      complete = resolve;
    });
  });
  await started;
  assert.equal(await controller.settle({ abort: true, timeoutMs: 1 }), false);
  admission.shutdown();

  const reloaded = sessionChildExecutionAdmission(owner, { maxActive: 1 });
  await assert.rejects(
    reloaded.acquire("direct"),
    /parent Session is shutting down/,
  );
  assert.equal(getSessionChildExecutionAdmission(owner)?.snapshot().held, 1);

  complete();
  await pending;
  assert.equal(getSessionChildExecutionAdmission(owner)?.snapshot().held, 0);
  const recovered = sessionChildExecutionAdmission(owner, { maxActive: 1 });
  const lease = await recovered.acquire("direct");
  assert.equal(recovered.snapshot().held, 1);
  // The old controller has settled; it cannot release this new attempt.
  await controller.settle();
  assert.equal(recovered.snapshot().held, 1);
  lease.release();
});

test("RunController propagates invocation cancellation without aborting the run", async () => {
  const controller = new RunController(undefined, 1);
  const invocation = new AbortController();
  const pending = controller.schedule(
    (signal) =>
      new Promise<string>((resolve) => {
        signal.addEventListener("abort", () => resolve("stopped"), {
          once: true,
        });
      }),
    invocation.signal,
  );

  invocation.abort(new Error("Workflow agent request was cancelled"));
  await assert.rejects(pending, /request was cancelled/);
  assert.equal(controller.signal.aborted, false);
  assert.equal(await controller.schedule(async () => "recovered"), "recovered");
  assert.equal(await controller.settle(), true);
});

test("RunController enforces call budget and aborts queued tasks", async () => {
  const maxAgentCalls = 7;
  const controller = new RunController(undefined, 1, maxAgentCalls);
  const blocker = controller.schedule(
    (signal) =>
      new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      ),
  );
  const queued = Array.from({ length: maxAgentCalls - 1 }, () =>
    controller.schedule(async () => "queued"),
  );
  await assert.rejects(
    controller.schedule(async () => "too many"),
    /exceeded the limit/,
  );
  controller.abort();
  await blocker;
  const results = await Promise.allSettled(queued);
  assert.ok(results.every((result) => result.status === "rejected"));
  assert.equal(await controller.settle({ abort: true }), true);
});

test("RunController double cancel and settle share one terminal result", async () => {
  const controller = new RunController();
  let aborts = 0;
  const pending = controller.schedule(
    (signal) =>
      new Promise<void>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            aborts++;
            resolve();
          },
          { once: true },
        );
      }),
  );

  await new Promise((resolve) => setTimeout(resolve, 0));
  controller.abort("first");
  controller.abort("second");
  const first = controller.settle({ abort: true, timeoutMs: 100 });
  const second = controller.settle({ abort: true, timeoutMs: 1 });
  assert.equal(first, second);
  assert.equal(await first, true);
  await pending;
  assert.equal(aborts, 1);
});

test("session shutdown aborts active child controllers and bounds completions", async () => {
  let aborts = 0;
  let settles = 0;
  const forced: string[] = [];
  const runs = [1, 2].map((index) => ({
    details: {
      runId: `wf_${index}`,
      background: true,
      status: "running" as const,
      startedAt: 0,
      phases: [],
      agents: [],
    },
    controller: {
      abort() {
        aborts++;
      },
      settle() {
        settles++;
        return new Promise<boolean>(() => {});
      },
    },
    completion: new Promise<void>(() => {}),
    forceSettle(error: string) {
      forced.push(error);
    },
  }));

  const shutdown = shutdownActiveWorkflowRuns(runs, 10);
  assert.equal(await shutdown, false);
  assert.equal(await shutdown, false, "one shutdown promise has one result");
  assert.equal(aborts, 2);
  assert.equal(settles, 2);
  assert.deepEqual(forced, [
    "Session shutdown deadline exceeded",
    "Session shutdown deadline exceeded",
  ]);
});

test("RunController cleanup timeout is bounded and remains terminal after late completion", async () => {
  const controller = new RunController();
  let finish: (() => void) | undefined;
  const pending = controller.schedule(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(await controller.settle({ abort: true, timeoutMs: 10 }), false);
  finish?.();
  await pending;
  assert.equal(await controller.settle(), false);
  await assert.rejects(
    controller.schedule(async () => "late"),
    /settling/,
  );
});
