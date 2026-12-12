import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
  Skill,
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
  let sessionTree:
    | ((event: unknown, ctx: ExtensionContext) => unknown)
    | undefined;
  const pi = {
    on(event: string, handler: unknown) {
      if (event === "session_start") {
        sessionStart = handler as typeof sessionStart;
      } else if (event === "session_tree") {
        sessionTree = handler as typeof sessionTree;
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

  assert.ok(sessionTree);
  // Simulate navigateTree restoring an old branch loadout contrary to current config.
  enabled = false;
  sessionTree({}, ctx);
  assert.deepEqual(active, ["read", "third_party_tool"]);

  enabled = true;
  active = ["read"];
  sessionTree({}, ctx);
  assert.deepEqual(active, [
    "read",
    "workflow",
    "workflow_stop",
    "workflow_status",
  ]);
});

test("before_agent_start hides only the bundled workflows skill while disabled and restores it when enabled", () => {
  let enabled = false;
  let active = ["read"];
  let sessionStart:
    | ((event: unknown, ctx: ExtensionContext) => unknown)
    | undefined;
  let beforeAgentStart:
    | ((event: BeforeAgentStartEvent, ctx: ExtensionContext) => unknown)
    | undefined;
  const pi = {
    on(event: string, handler: unknown) {
      if (event === "session_start") {
        sessionStart = handler as typeof sessionStart;
      } else if (event === "before_agent_start") {
        beforeAgentStart = handler as typeof beforeAgentStart;
      }
    },
    registerTool(tool: { name: string }) {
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
  assert.ok(beforeAgentStart);

  const ctx = {
    cwd: process.cwd(),
    hasUI: false,
    mode: "print",
    isIdle: () => true,
    isProjectTrusted: () => false,
    sessionManager: {
      getSessionId: () => "skill-projection-session",
      getEntries: () => [],
    },
    ui: { setStatus() {}, setWidget() {} },
  } as unknown as ExtensionContext;

  const bundledDir = fileURLToPath(
    new URL("../../../skills/workflows", import.meta.url),
  );
  const externalRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "openpi-ext-workflows-skill-"),
  );
  try {
    const makeSkills = (): Skill[] => [
      {
        name: "workflows",
        description: "Bundled OpenPI workflows",
        filePath: path.join(bundledDir, "SKILL.md"),
        baseDir: bundledDir,
      } as Skill,
      {
        name: "workflows",
        description: "User external workflows",
        filePath: path.join(externalRoot, "SKILL.md"),
        baseDir: externalRoot,
      } as Skill,
    ];

    sessionStart({}, ctx);
    const disabledOptions = {
      selectedTools: [...active],
      skills: makeSkills(),
    };
    beforeAgentStart(
      {
        systemPromptOptions: disabledOptions,
      } as unknown as BeforeAgentStartEvent,
      ctx,
    );
    assert.deepEqual(
      disabledOptions.skills.map((skill) => skill.description),
      ["User external workflows"],
    );

    enabled = true;
    sessionStart({}, ctx);
    const enabledOptions = {
      selectedTools: [...active],
      skills: makeSkills(),
    };
    beforeAgentStart(
      {
        systemPromptOptions: enabledOptions,
      } as unknown as BeforeAgentStartEvent,
      ctx,
    );
    assert.deepEqual(
      enabledOptions.skills.map((skill) => skill.description),
      ["Bundled OpenPI workflows", "User external workflows"],
    );
  } finally {
    fs.rmSync(externalRoot, { recursive: true, force: true });
  }
});
