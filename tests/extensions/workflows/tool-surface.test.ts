import assert from "node:assert/strict";
import test from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_SETUP_CONFIG } from "../../../extensions/shared/setup-config.ts";
import workflows from "../../../extensions/workflows/index.ts";

test("session start hides workflow tools by default and exposes them when enabled in setup", () => {
  let enabled = false;
  let active = ["read", "third_party_tool"];
  const registered: string[] = [];
  let sessionStart:
    | ((event: unknown, ctx: ExtensionContext) => unknown)
    | undefined;
  const pi = {
    on(event: string, handler: unknown) {
      if (event === "session_start") {
        sessionStart = handler as typeof sessionStart;
      }
    },
    registerTool(tool: { name: string }) {
      registered.push(tool.name);
      active = [...active.filter((name) => name !== tool.name), tool.name];
    },
    getActiveTools: () => [...active],
    setActiveTools(names: string[]) {
      active = [...names];
    },
    registerCommand() {},
    registerMessageRenderer() {},
  } as unknown as ExtensionAPI;

  workflows(pi, {
    loadConfig: () => ({
      ...DEFAULT_SETUP_CONFIG,
      workflows: { ...DEFAULT_SETUP_CONFIG.workflows, enabled },
    }),
  });
  assert.ok(sessionStart);
  const ctx = {
    cwd: process.cwd(),
    hasUI: false,
    mode: "print",
    isIdle: () => true,
    isProjectTrusted: () => false,
    sessionManager: {
      getSessionId: () => "tool-surface-session",
      getEntries: () => [],
    },
    ui: {
      setStatus() {},
      setWidget() {},
    },
  } as unknown as ExtensionContext;

  sessionStart({}, ctx);

  assert.deepEqual(registered, [
    "workflow",
    "workflow_stop",
    "workflow_status",
  ]);
  assert.deepEqual(active, ["read", "third_party_tool"]);

  enabled = true;
  sessionStart({}, ctx);
  assert.deepEqual(active, [
    "read",
    "third_party_tool",
    "workflow",
    "workflow_stop",
    "workflow_status",
  ]);
});
