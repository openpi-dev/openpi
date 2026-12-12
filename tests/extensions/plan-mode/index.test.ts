import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SlashCommandInfo,
} from "@earendil-works/pi-coding-agent";
import { controlPlan } from "../../../extensions/plan-mode/control.ts";
import planMode, {
  PLAN_MODE_STATE_ENTRY,
} from "../../../extensions/plan-mode/index.ts";
import { projectWebCommands } from "../../../web/runtime/command-discovery.ts";

function createHarness(initialBranch: Array<Record<string, unknown>> = []) {
  const branch = [...initialBranch];
  const handlers = new Map<
    string,
    (event: never, ctx: ExtensionContext) => unknown
  >();
  const registeredTools: string[] = [];
  const registeredCommands = new Map<
    string,
    {
      description?: string;
      handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
    }
  >();
  const notifications: Array<{ text: string; level?: string }> = [];
  let sentUserMessages = 0;
  let idle = true;
  const ctx = {
    hasUI: true,
    isIdle: () => idle,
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
    registerCommand(
      name: string,
      options: {
        description?: string;
        handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
      },
    ) {
      registeredCommands.set(name, options);
    },
    sendUserMessage() {
      sentUserMessages += 1;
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
    sentUserMessages: () => sentUserMessages,
    setIdle: (next: boolean) => {
      idle = next;
    },
  };
}

test("retired plan-mode registers zero tools, exposes compatibility /plan command for Web/TUI intercept, and passes ordinary tool calls through", async () => {
  const h = createHarness();
  h.emit("session_start");
  assert.deepEqual(h.registeredTools, []);
  assert.deepEqual([...h.registeredCommands.keys()], ["plan"]);
  assert.equal(h.emit("tool_call", { toolName: "write" }), undefined);
  assert.equal(h.emit("tool_call", { toolName: "bash" }), undefined);

  // Verify Web command discovery still recognizes /plan with support: "plan" so /plan <task> cannot fall through as a writable prompt!
  const planCmd = h.registeredCommands.get("plan")!;
  const planExtensionPath = fileURLToPath(
    new URL("../../../extensions/plan-mode/index.ts", import.meta.url),
  );
  const discovered = projectWebCommands([
    {
      name: "plan",
      description: planCmd.description ?? "",
      source: "extension",
      sourceInfo: { path: planExtensionPath, source: "extension" },
    } as unknown as SlashCommandInfo,
  ]);
  assert.equal(discovered.commands[0]?.availability, "available");
  assert.equal(discovered.commands[0]?.support, "plan");

  // Running `/plan some task` intercepts cleanly without starting a model turn or writing state.
  await planCmd.handler(
    "refactor everything",
    h.ctx as unknown as ExtensionCommandContext,
  );
  assert.equal(h.sentUserMessages(), 0);
  assert.equal(h.branch.length, 0);
  assert.match(h.notifications.at(-1)?.text ?? "", /retired/);

  h.emit("session_shutdown");
});

test("historical planning, ready, or malformed session branches remain fail-closed until exited via controlPlan or /plan off", async () => {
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

    // TUI `/plan off` refuses while busy, then unlocks when idle.
    const planCmd = h.registeredCommands.get("plan")!;
    h.setIdle(false);
    await planCmd.handler("off", h.ctx as unknown as ExtensionCommandContext);
    assert.equal(
      (
        h.emit("tool_call", { toolName: "write" }) as
          | { block: boolean }
          | undefined
      )?.block,
      true,
    );

    h.setIdle(true);
    await planCmd.handler("off", h.ctx as unknown as ExtensionCommandContext);
    assert.equal(h.emit("tool_call", { toolName: "write" }), undefined);

    // Also verify programmatic controlPlan({ action: "mode", enabled: false }) works idempotently.
    const cleared = controlPlan(h.ctx.sessionManager, {
      action: "mode",
      enabled: false,
      expectedRevision: `entry-${h.branch.length - 1}`,
    });
    assert.equal(cleared.status, "inactive");
    h.emit("session_shutdown");
  }
});
