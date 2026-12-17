import {
  controlExecution,
  readExecutionControl,
  registerExecutionControl,
  subscribeExecutionControl,
} from "../../../extensions/shared/execution-control.ts";
import { sessionChildExecutionAdmission } from "../../../extensions/shared/child-execution-admission.ts";
import { createExecutionAuthority } from "../../../extensions/shared/execution-authority.ts";

import { prepareTestLoadout } from "../../support/extension-tool-context.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import planMode, {
  PLAN_MODE_STATE_ENTRY,
} from "../../../extensions/plan-mode/index.ts";
import {
  controlPlan,
  projectPlanControl,
} from "../../../extensions/plan-mode/control.ts";

function harness() {
  const branch: Array<Record<string, unknown>> = [];
  const handlers = new Map<
    string,
    (event: never, ctx: ExtensionContext) => unknown
  >();
  const messages: unknown[] = [];
  let failAppend = false;
  let busy = false;
  const ctx = {
    hasUI: false,
    isIdle: () => !busy,
    sessionManager: { getBranch: () => branch },
    ui: { notify() {}, setStatus() {} },
  } as unknown as ExtensionContext;
  planMode({
    registerTool: prepareTestLoadout,
    registerCommand() {},
    getActiveTools: () => [],
    getAllTools: () => [
      { name: "read", sourceInfo: { source: "builtin", path: "builtin:read" } },
    ],
    setActiveTools() {},
    events: { emit() {} },
    on: (
      name: string,
      handler: (event: never, ctx: ExtensionContext) => unknown,
    ) => handlers.set(name, handler),
    appendEntry(customType: string, data: unknown) {
      if (failAppend) throw new Error("disk failure");
      branch.push({
        type: "custom",
        customType,
        data,
        id: `entry-${branch.length}`,
      });
    },
    sendMessage(message: unknown) {
      messages.push(message);
    },
  } as unknown as ExtensionAPI);
  const emit = (name: string, event: unknown = {}) =>
    handlers.get(name)?.(event as never, ctx);
  emit("session_start");
  return {
    branch,
    ctx,
    emit,
    messages,
    setBusy: (value: boolean) => {
      busy = value;
    },
    failAppend: () => {
      failAppend = true;
    },
    set: (
      enabled: boolean,
      expectedRevision = projectPlanControl(branch).revision,
    ) =>
      controlPlan(ctx.sessionManager, {
        action: "mode",
        enabled,
        expectedRevision,
      }),
    prepare: (expectedRevision = projectPlanControl(branch).revision) =>
      controlPlan(ctx.sessionManager, {
        action: "prepare",
        expectedRevision,
      }),
    authorize: (
      prompt: string,
      expectedRevision = projectPlanControl(branch).revision,
    ) =>
      controlPlan(ctx.sessionManager, {
        action: "authorize",
        expectedRevision,
        prompt,
      }),
    implement: (expectedRevision = projectPlanControl(branch).revision) =>
      controlPlan(ctx.sessionManager, {
        action: "implement",
        expectedRevision,
      }),
    cancel: (expectedRevision = projectPlanControl(branch).revision) =>
      controlPlan(ctx.sessionManager, { action: "cancel", expectedRevision }),
  };
}

test("mode-only control persists and gates tools without sending a model turn; restores and cleans up", () => {
  const h = harness();
  const on = h.set(true);
  assert.equal(on.status, "planning");
  assert.equal(on.hasPrompt, false);
  assert.deepEqual(h.messages, []);
  assert.equal(
    (h.emit("tool_call", { toolName: "write" }) as { block: boolean }).block,
    true,
  );
  assert.equal(h.emit("tool_call", { toolName: "read" }), undefined);
  assert.match(
    JSON.stringify(h.emit("context", { messages: [] })),
    /Plan mode is active/,
  );
  const count = h.branch.length;
  h.set(true);
  assert.equal(h.branch.length, count);
  h.branch.push({
    type: "message",
    message: { role: "user", content: "Plan export" },
  });
  assert.equal(projectPlanControl(h.branch).hasPrompt, true);
  h.emit("session_tree");
  assert.equal(projectPlanControl(h.branch).hasPrompt, true);
  h.set(false);
  assert.equal(h.emit("tool_call", { toolName: "write" }), undefined);
  assert.match(
    JSON.stringify(h.emit("context", { messages: [] })),
    /Plan mode is inactive/,
  );
  assert.equal(projectPlanControl(h.branch).hasPrompt, false);
  assert.deepEqual(h.messages, []);
  h.emit("session_shutdown");
  assert.throws(() => h.set(true), /unavailable/);
});

test("inactive context follows the current branch and never authorizes a previous plan", () => {
  const h = harness();
  assert.equal(h.emit("context", { messages: [] }), undefined);
  h.set(true);
  h.set(false);
  h.emit("session_tree");
  const input = {
    messages: [
      {
        role: "custom",
        customType: "openpi-setup-request",
        content: "Change theme",
      },
    ],
  };
  const projection = h.emit("context", input);
  const prompt = JSON.stringify(projection);
  assert.match(prompt, /Plan mode is inactive/);
  assert.match(prompt, /does not authorize implementation/);
  assert.equal(input.messages.length, 1);
  assert.deepEqual(h.emit("context", projection), projection);
  assert.deepEqual(h.messages, []);
  h.branch.length = 0;
  h.emit("session_tree");
  assert.equal(h.emit("context", { messages: [] }), undefined);
  h.emit("session_shutdown");
});

test("busy, stale, ready and failed persistence never silently open the Plan gate", () => {
  const h = harness();
  h.set(true);
  h.setBusy(true);
  assert.throws(() => h.set(false), /Stop the current turn/);
  h.setBusy(false);
  assert.throws(() => h.set(false, null), /changed/);
  h.branch.push({
    type: "custom",
    customType: PLAN_MODE_STATE_ENTRY,
    id: "ready",
    data: { version: 1, status: "ready", plan: "Review this plan" },
  });
  h.emit("session_tree");
  assert.throws(() => h.set(true), /explicitly exit/);
  assert.throws(() => h.implement("stale"), /changed/);
  assert.equal(projectPlanControl(h.branch).status, "ready");
  h.failAppend();
  assert.throws(() => h.set(false), /disk failure/);
  assert.equal(projectPlanControl(h.branch).status, "ready");
  h.authorize("Implement Review this plan", "ready");
  assert.equal(
    h.emit("before_agent_start", { prompt: "Implement Review this plan" }),
    undefined,
  );
  assert.throws(() => h.implement("ready"), /disk failure/);
  assert.equal(projectPlanControl(h.branch).status, "ready");
  assert.match(
    JSON.stringify(h.emit("context", { messages: [] })),
    /plan is ready[\s\S]*Do not start implementation/,
  );
  assert.equal(
    (h.emit("tool_call", { toolName: "write" }) as { block: boolean }).block,
    true,
  );
  h.emit("session_shutdown");
});

for (const busyAtAdmission of [false, true]) {
  test(`preparing is read-only; an admitted approved prompt clears the gate (busy=${busyAtAdmission})`, () => {
    const h = harness();
    h.branch.push({
      type: "custom",
      customType: PLAN_MODE_STATE_ENTRY,
      id: "ready",
      data: { version: 1, status: "ready", plan: "Review this plan" },
    });
    h.emit("session_tree");

    const branchLength = h.branch.length;
    const prepared = h.prepare("ready");
    assert.equal(prepared.status, "ready");
    assert.equal(prepared.revision, "ready");
    assert.match(prepared.prompt ?? "", /Review this plan/);
    assert.equal(h.branch.length, branchLength);
    assert.equal(projectPlanControl(h.branch).status, "ready");
    assert.equal(
      (h.emit("tool_call", { toolName: "write" }) as { block: boolean }).block,
      true,
    );

    const approvedPrompt = "Implement Review this plan";
    const authorized = h.authorize(approvedPrompt, "ready");
    assert.equal(authorized.status, "ready");
    assert.equal(projectPlanControl(h.branch).status, "ready");
    h.emit("before_agent_start", {
      messageType: "custom",
      message: { content: approvedPrompt },
    });
    assert.throws(
      () => h.implement("ready"),
      /did not start the approved implementation prompt/,
    );
    h.setBusy(true);
    assert.throws(() => h.implement("ready"), /Stop the current turn/);
    h.setBusy(false);
    assert.equal(projectPlanControl(h.branch).status, "ready");
    assert.equal(
      h.emit("before_agent_start", { prompt: "an unrelated prompt" }),
      undefined,
    );
    assert.match(
      JSON.stringify(h.emit("context", { messages: [] })),
      /plan is ready[\s\S]*Do not start implementation/,
    );
    assert.equal(
      h.emit("before_agent_start", {
        prompt: approvedPrompt,
      }),
      undefined,
    );
    assert.equal(projectPlanControl(h.branch).status, "ready");
    assert.equal(
      (h.emit("tool_call", { toolName: "write" }) as { block: boolean }).block,
      true,
    );
    assert.match(
      JSON.stringify(h.emit("context", { messages: [] })),
      /plan is ready[\s\S]*Do not start implementation/,
    );

    h.setBusy(busyAtAdmission);
    if (busyAtAdmission) {
      assert.throws(() => h.set(false), /Stop the current turn/);
      assert.throws(() => h.prepare("ready"), /Stop the current turn/);
      assert.throws(
        () => h.authorize(approvedPrompt, "ready"),
        /Stop the current turn/,
      );
      assert.throws(() => h.implement("stale"), /Stop the current turn/);
    }
    const result = h.implement("ready");
    assert.equal(result.status, "inactive");
    assert.match(result.prompt ?? "", /Review this plan/);
    assert.deepEqual(h.branch.at(-1), {
      type: "custom",
      customType: PLAN_MODE_STATE_ENTRY,
      id: `entry-${h.branch.length - 1}`,
      data: { version: 1, status: "inactive" },
    });
    assert.equal(h.emit("tool_call", { toolName: "write" }), undefined);
    assert.match(
      JSON.stringify(h.emit("context", { messages: [] })),
      /Plan mode is inactive/,
    );
    h.setBusy(false);
    assert.throws(() => h.implement("ready"), /changed/);
    assert.equal(projectPlanControl(h.branch).status, "inactive");
    h.emit("session_shutdown");
  });
}

test("cancelling a rejected prompt keeps Plan Ready and the write gate closed", () => {
  const h = harness();
  h.branch.push({
    type: "custom",
    customType: PLAN_MODE_STATE_ENTRY,
    id: "ready",
    data: { version: 1, status: "ready", plan: "Review this plan" },
  });
  h.emit("session_tree");
  h.authorize("Implement Review this plan", "ready");
  assert.equal(
    h.emit("before_agent_start", {
      prompt: "Implement Review this plan",
    }),
    undefined,
  );
  h.cancel("ready");

  assert.equal(projectPlanControl(h.branch).status, "ready");
  assert.match(
    JSON.stringify(h.emit("context", { messages: [] })),
    /Do not start implementation/,
  );
  assert.throws(() => h.implement("ready"), /Pi did not start/);
  assert.equal(
    (h.emit("tool_call", { toolName: "write" }) as { block: boolean }).block,
    true,
  );
  h.emit("session_shutdown");
});

test("live control shares Plan restrictions and reload ownership", () => {
  const h = harness();
  const scope = h.ctx.sessionManager;
  const { authorityId } = readExecutionControl(scope)!;
  h.set(true);
  h.setBusy(true);
  const pause = () =>
    controlExecution(scope, { authorityId, action: "pauseWrites" });
  const paused = pause();
  assert.equal(paused.planning, true);
  assert.equal(
    controlExecution(scope, {
      authorityId,
      action: "resumeWrites",
      expectedGeneration: paused.generation,
    }).mode,
    "read-only",
  );
  pause();
  h.setBusy(false);
  h.set(false);
  assert.equal(readExecutionControl(scope)?.mode, "read-only");
  h.emit("session_shutdown", { reason: "reload" });
  assert.equal(readExecutionControl(scope), undefined);
  h.emit("session_start", { reason: "reload" });
  assert.equal(readExecutionControl(scope)?.authorityId, authorityId);
  assert.equal(readExecutionControl(scope)?.paused, true);
  h.emit("session_shutdown");
});

test("reload upgrades pre-Web authority and rolls back a failed subscription", async () => {
  const h = harness();
  const scope = h.ctx.sessionManager;
  const reloads = Reflect.get(
    globalThis,
    Symbol.for("openpi.execution.reload"),
  );
  h.emit("session_shutdown", { reason: "reload" });
  const legacy = createExecutionAuthority();
  const oldGrant = legacy.captureAuthority();
  legacy.registerEffect("parent_tool");
  legacy.pauseWrites();
  for (const method of ["snapshot", "subscribe", "updateChildren"])
    Reflect.deleteProperty(legacy, method);
  reloads.get(scope).authority = legacy;
  h.emit("session_start", { reason: "reload" });
  const state = readExecutionControl(scope)!;
  assert.equal(state.paused, true);
  assert.equal(state.mode, "read-only");
  assert.equal(state.quiescence, "unknown");
  assert.equal(state.counts.unknown, 1);
  assert.equal(oldGrant.isEffectAuthorized(), false);
  h.emit("session_shutdown", { reason: "reload" });
  const broken = createExecutionAuthority();
  broken.subscribe = () => {
    throw new Error("subscription failure");
  };
  reloads.get(scope).authority = broken;
  assert.throws(
    () => h.emit("session_start", { reason: "reload" }),
    /subscription failure/,
  );
  const pool = sessionChildExecutionAdmission(scope, { maxActive: 1 });
  const held = await pool.acquire("direct");
  assert.equal(broken.snapshot().children.unknown, 0);
  assert.equal(readExecutionControl(scope), undefined);
  h.emit("session_start");
  assert.equal(readExecutionControl(scope)?.children.unknown, 1);
  h.set(true);
  assert.equal(readExecutionControl(scope)?.planning, true);
  held.release();
  h.emit("session_shutdown");
});

test("execution control observes late owners and rejects duplicate and stale bindings", () => {
  const scope = {};
  const owner = createExecutionAuthority();
  const observed: boolean[] = [];
  const stop = subscribeExecutionControl(scope, () =>
    observed.push(!!readExecutionControl(scope)),
  );
  const remove = registerExecutionControl(scope, owner);
  assert.throws(() => registerExecutionControl(scope, owner), /already/);
  remove();
  assert.throws(
    () =>
      controlExecution(scope, { authorityId: "old", action: "pauseWrites" }),
    { statusCode: 501 },
  );
  const end = registerExecutionControl(scope, owner);
  remove();
  assert.equal(
    readExecutionControl(scope)?.authorityId,
    owner.snapshot().authorityId,
  );
  end();
  stop();
  owner.pauseWrites();
  assert.deepEqual(observed, [true, false, true, false]);
});
