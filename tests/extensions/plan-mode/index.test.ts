import assert from "node:assert/strict";
import test from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { controlPlan } from "../../../extensions/plan-mode/control.ts";
import planMode, {
  PLAN_MODE_STATE_ENTRY,
} from "../../../extensions/plan-mode/index.ts";

function createHarness(initialBranch: Array<Record<string, unknown>> = []) {
  const branch = [...initialBranch];
  const handlers = new Map<
    string,
    (event: never, ctx: ExtensionContext) => unknown
  >();
  const registeredTools: string[] = [];
  const registeredCommands: string[] = [];
  const notifications: Array<{ text: string; level?: string }> = [];
  const ctx = {
    hasUI: true,
    isIdle: () => true,
    sessionManager: { getBranch: () => branch },
    ui: {
      notify(text: string, level?: string) {
        notifications.push({ text, level });
      },
      setStatus() {},
    },
  } as unknown as ExtensionContext;

  planMode({
    registerTool(tool: { name: string }) {
      registeredTools.push(tool.name);
    },
    registerCommand(name: string) {
      registeredCommands.push(name);
    },
    on(
      name: string,
      handler: (event: never, ctx: ExtensionContext) => unknown,
    ) {
      handlers.set(name, handler);
    },
    appendEntry(customType: string, data: unknown) {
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

  return {
    branch,
    ctx,
    emit,
    notifications,
    registeredCommands,
    registeredTools,
  };
}

test("retired plan-mode registers zero tools or commands and passes ordinary tool calls through", () => {
  const h = createHarness();
  h.emit("session_start");
  assert.deepEqual(h.registeredTools, []);
  assert.deepEqual(h.registeredCommands, []);
  assert.equal(h.emit("tool_call", { toolName: "write" }), undefined);
  assert.equal(h.emit("tool_call", { toolName: "bash" }), undefined);
  h.emit("session_shutdown");
});

test("historical planning, ready, or malformed session branches remain fail-closed until exited", () => {
  for (const data of [
    { version: 1, status: "planning" },
    { version: 1, status: "ready", plan: "Legacy plan" },
    { version: 2, status: "future" },
  ]) {
    const h = createHarness([
      {
        type: "custom",
        customType: PLAN_MODE_STATE_ENTRY,
        id: "legacy-1",
        data,
      },
    ]);
    h.emit("session_start");
    const blocked = h.emit("tool_call", { toolName: "write" }) as
      | { block: boolean; reason: string }
      | undefined;
    assert.equal(blocked?.block, true);
    assert.match(blocked?.reason ?? "", /fail-closed/);

    const cleared = controlPlan(h.ctx.sessionManager, {
      action: "mode",
      enabled: false,
      expectedRevision: "legacy-1",
    });
    assert.equal(cleared.status, "inactive");
    assert.equal(h.emit("tool_call", { toolName: "write" }), undefined);
    h.emit("session_shutdown");
  }
});
