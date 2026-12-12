import assert from "node:assert/strict";
import test from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  controlPlan,
  PlanControlError,
  projectPlanControl,
} from "../../../extensions/plan-mode/control.ts";
import planMode, {
  PLAN_MODE_STATE_ENTRY,
} from "../../../extensions/plan-mode/index.ts";

function harness(initialBranch: Array<Record<string, unknown>> = []) {
  const branch = [...initialBranch];
  const handlers = new Map<
    string,
    (event: never, ctx: ExtensionContext) => unknown
  >();
  let failAppend = false;
  let busy = false;
  const ctx = {
    hasUI: false,
    isIdle: () => !busy,
    sessionManager: { getBranch: () => branch },
    ui: { notify() {}, setStatus() {} },
  } as unknown as ExtensionContext;
  planMode({
    registerTool() {},
    registerCommand() {},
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
  } as unknown as ExtensionAPI);
  const emit = (name: string, event: unknown = {}) =>
    handlers.get(name)?.(event as never, ctx);
  emit("session_start");
  return {
    branch,
    ctx,
    emit,
    setBusy: (value: boolean) => {
      busy = value;
    },
    failAppend: () => {
      failAppend = true;
    },
  };
}

test("retired Plan control rejects activation and legacy workflow transitions with PLAN_CONTROL_UNAVAILABLE (501)", () => {
  const h = harness([
    {
      type: "custom",
      customType: PLAN_MODE_STATE_ENTRY,
      id: "ready-1",
      data: { version: 1, status: "ready", plan: "Review this plan" },
    },
  ]);

  for (const request of [
    { action: "mode" as const, enabled: true, expectedRevision: "ready-1" },
    { action: "prepare" as const, expectedRevision: "ready-1" },
    {
      action: "authorize" as const,
      expectedRevision: "ready-1",
      prompt: "Implement",
    },
    { action: "implement" as const, expectedRevision: "ready-1" },
  ]) {
    assert.throws(
      () => controlPlan(h.ctx.sessionManager, request),
      (error: unknown) =>
        error instanceof PlanControlError &&
        error.code === "PLAN_CONTROL_UNAVAILABLE" &&
        error.statusCode === 501,
    );
  }
  h.emit("session_shutdown");
});

test("busy, stale, cancel, and failed persistence preserve fail-closed legacy gate", () => {
  const h = harness([
    {
      type: "custom",
      customType: PLAN_MODE_STATE_ENTRY,
      id: "legacy-plan",
      data: { version: 1, status: "planning" },
    },
  ]);

  assert.equal(projectPlanControl(h.branch).status, "planning");
  assert.equal(
    controlPlan(h.ctx.sessionManager, {
      action: "cancel",
      expectedRevision: "legacy-plan",
    }).status,
    "planning",
  );

  h.setBusy(true);
  assert.throws(
    () =>
      controlPlan(h.ctx.sessionManager, {
        action: "mode",
        enabled: false,
        expectedRevision: "legacy-plan",
      }),
    /Stop the current turn/,
  );
  h.setBusy(false);

  assert.throws(
    () =>
      controlPlan(h.ctx.sessionManager, {
        action: "mode",
        enabled: false,
        expectedRevision: "stale",
      }),
    /changed/,
  );

  h.failAppend();
  assert.throws(
    () =>
      controlPlan(h.ctx.sessionManager, {
        action: "mode",
        enabled: false,
        expectedRevision: "legacy-plan",
      }),
    /disk failure/,
  );
  assert.equal(
    (h.emit("tool_call", { toolName: "write" }) as { block: boolean }).block,
    true,
  );

  h.emit("session_shutdown");
  assert.throws(
    () =>
      controlPlan(h.ctx.sessionManager, {
        action: "mode",
        enabled: false,
        expectedRevision: "legacy-plan",
      }),
    /unavailable/,
  );
});
