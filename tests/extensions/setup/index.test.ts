import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createEventBus,
  CustomMessageComponent,
  DefaultPackageManager,
  initTheme,
  type MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import { onSetupApply } from "../../../extensions/shared/setup-apply.ts";
import {
  registerWebQuestionBridge,
  type WebQuestionOutcome,
} from "../../../extensions/ask-user/web-bridge.ts";
import { tmpdir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { join } from "node:path";
import test, { after } from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  OPENPI_SETUP_EPISODE_CHANNEL,
  type OpenPiSetupEpisodeState,
} from "../../../extensions/shared/setup-episode-state.ts";
import { SUBAGENT_ROLE_NAMES } from "../../../extensions/shared/subagent-roles.ts";

const setupAgentDir = mkdtempSync(join(tmpdir(), "openpi-setup-index-"));
process.env.PI_CODING_AGENT_DIR = setupAgentDir;

const {
  default: setupExtension,
  applySubagentRoleModelUpdates,
  buildInteractiveSetupPrompt,
  buildSetupNoopClosureText,
  buildSetupSuccessText,
  CONFIGURE_MY_PI_SETUP_TOOL_NAME,
  SUBAGENT_ROLE_MODELS_SCHEMA,
  summarizeAvailableFusionPairings,
} = await import("../../../extensions/setup/index.ts");
const { SETUP_CONFIG_PATH, loadSetupConfig } = await import(
  "../../../extensions/shared/setup-config.ts"
);

after(() => rmSync(setupAgentDir, { recursive: true, force: true }));

test("Setup rejects planning, ready and invalid branches before starting a model turn, including the alias", async () => {
  for (const status of ["planning", "ready", "invalid"]) {
    const branch: unknown[] = [
      {
        type: "custom",
        customType: "my-pi-setup-plan-mode-state",
        data: {
          version: 1,
          status,
          ...(status === "ready" ? { plan: "Review this plan" } : {}),
        },
      },
    ];
    const h = visibilityHarness({ branch });
    await h.emit("session_start");
    for (const name of ["openpi-setup", "my-pi-setup"]) {
      await assert.rejects(
        h.runCommand(name, "use dark theme"),
        /Exit Plan mode/,
      );
    }
    assert.equal(h.isActive(), false);
    assert.equal(h.setupRequests().length, 0);
    assert.equal(h.closures().length, 2);
    assert.ok(
      h
        .closures()
        .every(
          ({ message }) =>
            (message as { details: { reason: string } }).details.reason ===
            "plan_mode_active",
        ),
    );
    branch.push({
      type: "custom",
      customType: "my-pi-setup-plan-mode-state",
      data: { version: 1, status: "inactive" },
    });
    await h.runCommand("openpi-setup", "use dark theme");
    assert.equal(h.setupRequests().length, 1);
  }
});

type Handler = (
  event: Record<string, unknown>,
  ctx: ExtensionContext,
) => unknown;

test("queued setup rechecks the branch before exposing its writer", async () => {
  const branch: unknown[] = [];
  const h = visibilityHarness({ branch, idle: false });
  await h.emit("session_start");
  await h.runCommand("openpi-setup", "use dark theme");
  branch.push({
    type: "custom",
    customType: "my-pi-setup-plan-mode-state",
    data: { version: 1, status: "planning" },
  });
  await h.emit("agent_settled");
  assert.equal(h.isActive(), false);
  assert.equal(h.setupRequests().length, 0);
  assert.match(JSON.stringify(h.closures()), /plan_mode_active/);
});

interface CapturedSetupTool {
  readonly name: string;
  readonly parameters: unknown;
  readonly execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    onUpdate: (update: unknown) => void,
    ctx: ExtensionContext,
  ) => Promise<unknown>;
}

function visibilityHarness(
  options: {
    initialActive?: string[];
    mode?: ExtensionCommandContext["mode"];
    idle?: boolean;
    branch?: unknown[];
    setupSourcePath?: string;
  } = {},
) {
  const commands = new Map<
    string,
    { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }
  >();
  const tools = new Map<string, CapturedSetupTool>();
  const messageRenderers = new Map<string, MessageRenderer>();
  const handlers = new Map<string, Handler[]>();
  let activeTools = [
    ...(options.initialActive ?? ["read", "bash", "edit", "write"]),
  ];
  const userMessages: Array<{ content: unknown; options: unknown }> = [];
  const customMessages: Array<{ message: unknown; options: unknown }> = [];
  const setActiveCalls: string[][] = [];
  const setupEpisodeStates: OpenPiSetupEpisodeState[] = [];
  const notifications: Array<{ message: string; level: string | undefined }> =
    [];
  let idle = options.idle ?? true;
  let setupSourcePath = options.setupSourcePath;
  const events = createEventBus();
  events.on(OPENPI_SETUP_EPISODE_CHANNEL, (state) => {
    setupEpisodeStates.push(state as OpenPiSetupEpisodeState);
  });

  const pi = {
    events,
    registerCommand(
      name: string,
      command: {
        handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
      },
    ) {
      commands.set(name, command);
    },
    registerMessageRenderer(customType: string, renderer: MessageRenderer) {
      messageRenderers.set(customType, renderer);
    },
    registerTool(tool: CapturedSetupTool) {
      tools.set(tool.name, tool);
      // Pi refreshTools() adds newly registered names to the active set.
      if (!activeTools.includes(tool.name)) {
        activeTools = [...activeTools, tool.name];
      }
    },
    on(event: string, handler: Handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    getActiveTools() {
      return [...activeTools];
    },
    setActiveTools(names: string[]) {
      setActiveCalls.push([...names]);
      activeTools = [...names];
    },
    getAllTools() {
      return [...tools.keys()].map((name) => ({
        name,
        ...(name === CONFIGURE_MY_PI_SETUP_TOOL_NAME && setupSourcePath
          ? {
              sourceInfo: {
                path: setupSourcePath,
                source: "extension",
              },
            }
          : {}),
      }));
    },
    getThinkingLevel() {
      return "off";
    },
    sendUserMessage(content: unknown, sendOptions?: unknown) {
      userMessages.push({ content, options: sendOptions });
    },
    sendMessage(message: unknown, sendOptions?: unknown) {
      customMessages.push({ message, options: sendOptions });
    },
  } as unknown as ExtensionAPI;

  setupExtension(pi);

  const ctx = {
    mode: options.mode ?? "rpc",
    hasUI: false,
    cwd: "/tmp/setup-visibility-test",
    sessionManager: { getBranch: () => options.branch ?? [] },
    isIdle: () => idle,
    model: undefined,
    ui: {
      confirm: async () => false,
      notify(message: string, level?: string) {
        notifications.push({ message, level });
      },
      setWorkingMessage() {},
    },
  } as unknown as ExtensionCommandContext & ExtensionContext;

  return {
    events,
    tools,
    messageRenderers,
    commands,
    userMessages,
    customMessages,
    setActiveCalls,
    setupEpisodeStates,
    notifications,
    ctx,
    isActive() {
      return activeTools.includes(CONFIGURE_MY_PI_SETUP_TOOL_NAME);
    },
    activeNames() {
      return [...activeTools];
    },
    setActiveNames(names: string[]) {
      activeTools = [...names];
    },
    setupRequests() {
      return customMessages.filter(
        ({ message }) =>
          (message as { customType?: string }).customType ===
          "openpi-setup-request",
      );
    },
    closures() {
      return customMessages.filter(
        ({ message }) =>
          (message as { customType?: string }).customType ===
          "openpi-setup-closed",
      );
    },
    async emit(event: string, data: Record<string, unknown> = {}) {
      const results = [];
      for (const handler of handlers.get(event) ?? []) {
        results.push(await handler({ type: event, ...data }, ctx));
      }
      return results;
    },
    async runCommand(name: string, args = "") {
      const command = commands.get(name);
      assert.ok(command, `missing command ${name}`);
      await command.handler(args, ctx);
    },
    setIdle(value: boolean) {
      idle = value;
    },
    setSetupSourcePath(value: string) {
      setupSourcePath = value;
    },
  };
}

test("setup broadcasts its episode demand for interaction tools", async () => {
  const h = visibilityHarness();
  await h.emit("session_start");
  assert.deepEqual(h.setupEpisodeStates.at(-1), { active: false });

  await h.runCommand("openpi-setup", "调整 Footer");
  assert.deepEqual(h.setupEpisodeStates.at(-1), { active: true });
  await h.emit("agent_settled");
  assert.deepEqual(h.setupEpisodeStates.at(-1), { active: false });
});

test("both setup entry flows require an explicit user choice before replacing invalid requested values", async () => {
  for (const request of [
    "",
    'Set ui.footerStyle to "compact" and workflows.concurrency to 0.',
  ]) {
    const h = visibilityHarness();
    await h.emit("session_start");
    await h.runCommand("openpi-setup", request);
    const prompt = JSON.stringify(h.setupRequests());
    assert.match(prompt, /invalid requested value/);
    assert.match(prompt, /legal values or range/);
    assert.match(prompt, /Do not clamp, substitute, or reinterpret/);
    assert.match(prompt, /explicitly chooses a legal alternative/);
    assert.match(prompt, /prior assistant explanation is not user consent/);
  }
});

test("registers the canonical setup command, legacy alias, and one constrained tool", () => {
  const h = visibilityHarness();
  assert.deepEqual([...h.commands.keys()].sort(), [
    "my-pi-setup",
    "openpi-setup",
  ]);
  assert.equal(h.tools.has(CONFIGURE_MY_PI_SETUP_TOOL_NAME), true);
  const parameters = h.tools.get(CONFIGURE_MY_PI_SETUP_TOOL_NAME)!
    .parameters as {
    properties: Record<string, unknown>;
  };
  assert.equal("suggestions_enabled" in parameters.properties, true);
  assert.equal("suggestion_model" in parameters.properties, true);
  assert.equal("capability_discovery" in parameters.properties, false);
  assert.equal("ui_web_theme" in parameters.properties, true);
  const appearance = parameters.properties.ui_web_appearance as {
    required: string[];
    additionalProperties: boolean;
    properties: Record<string, unknown>;
  };
  assert.deepEqual(appearance.required, [
    "palette",
    "accent",
    "background",
    "foreground",
    "font",
  ]);
  assert.equal(appearance.additionalProperties, false);
  assert.equal("ui_web_chat_width" in parameters.properties, true);
  assert.equal("ui_web_sidebar_width" in parameters.properties, true);
  assert.equal("ui_web_auxiliary_width" in parameters.properties, true);
  assert.equal("ui_web_chat_font_size" in parameters.properties, true);
  assert.equal("ui_web_expand_thinking" in parameters.properties, true);
  assert.equal("response_verbosity" in parameters.properties, true);
  assert.equal("response_reasoning_summary" in parameters.properties, true);
  assert.equal("web_hidden_thinking_levels" in parameters.properties, true);
  assert.equal("child_execution_limit" in parameters.properties, true);
  const postEdit = parameters.properties.post_edit_command as {
    description?: string;
  };
  assert.match(postEdit.description ?? "", /only when.*explicitly asks/i);
  assert.match(postEdit.description ?? "", /omit to preserve/i);
  assert.equal(
    Object.keys(parameters.properties).some((name) =>
      name.startsWith("summary"),
    ),
    false,
  );
});

test("Code Mode setup persists only its preference and rejects invalid values", async () => {
  rmSync(SETUP_CONFIG_PATH, { force: true });
  const h = visibilityHarness();
  const tool = h.tools.get(CONFIGURE_MY_PI_SETUP_TOOL_NAME)!;
  const apply = (params: Record<string, unknown>) =>
    tool.execute(
      "code-mode-setup",
      params,
      new AbortController().signal,
      () => {},
      h.ctx,
    );
  try {
    await apply({ code_mode_enabled: false, ui_web_theme: "pine" });
    assert.equal(loadSetupConfig().codeMode.enabled, false);
    await apply({ workflow_concurrency: 4 });
    assert.equal(loadSetupConfig().codeMode.enabled, false);
    const before = readFileSync(SETUP_CONFIG_PATH, "utf8");
    await assert.rejects(apply({ code_mode_enabled: "on" }));
    assert.equal(readFileSync(SETUP_CONFIG_PATH, "utf8"), before);
    await apply({ code_mode_enabled: true });
    assert.equal(loadSetupConfig().codeMode.enabled, true);
    assert.equal(loadSetupConfig().ui.webTheme, "pine");
    assert.equal(loadSetupConfig().workflows.concurrency, 4);
  } finally {
    rmSync(SETUP_CONFIG_PATH, { force: true });
  }
});

test("response and picker preferences persist through setup without changing unrelated choices", async () => {
  rmSync(SETUP_CONFIG_PATH, { force: true });
  const h = visibilityHarness();
  const tool = h.tools.get(CONFIGURE_MY_PI_SETUP_TOOL_NAME)!;
  const apply = (
    params: Record<string, unknown>,
    signal = new AbortController().signal,
  ) => tool.execute("response-setup", params, signal, () => {}, h.ctx);
  try {
    await apply({
      response_verbosity: "high",
      response_reasoning_summary: "none",
      web_hidden_thinking_levels: ["minimal", "xhigh"],
      ui_web_theme: "pine",
    });
    assert.deepEqual(loadSetupConfig().response, {
      verbosity: "high",
      reasoningSummary: "none",
    });
    assert.deepEqual(loadSetupConfig().ui.webHiddenThinkingLevels, [
      "minimal",
      "xhigh",
    ]);
    await apply({ workflow_concurrency: 4 });
    assert.deepEqual(loadSetupConfig().response, {
      verbosity: "high",
      reasoningSummary: "none",
    });
    assert.equal(loadSetupConfig().ui.webTheme, "pine");
    const before = readFileSync(SETUP_CONFIG_PATH, "utf8");
    for (const invalid of [
      { response_verbosity: "verbose" },
      { response_reasoning_summary: "off" },
      { web_hidden_thinking_levels: ["high", "high"] },
      { web_hidden_thinking_levels: ["unsupported"] },
    ]) {
      await assert.rejects(apply(invalid));
      assert.equal(readFileSync(SETUP_CONFIG_PATH, "utf8"), before);
    }
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      apply({ response_verbosity: "low" }, controller.signal),
    );
    assert.equal(readFileSync(SETUP_CONFIG_PATH, "utf8"), before);
    await apply({
      response_verbosity: "default",
      response_reasoning_summary: "default",
      web_hidden_thinking_levels: [],
    });
    assert.deepEqual(loadSetupConfig().response, {
      verbosity: "default",
      reasoningSummary: "default",
    });
    assert.deepEqual(loadSetupConfig().ui.webHiddenThinkingLevels, []);
    assert.equal(loadSetupConfig().ui.webTheme, "pine");
  } finally {
    rmSync(SETUP_CONFIG_PATH, { force: true });
  }
});

test("response preferences use exact APIs and current model identity and preserve native payload fields", async () => {
  rmSync(SETUP_CONFIG_PATH, { force: true });
  const h = visibilityHarness();
  const tool = h.tools.get(CONFIGURE_MY_PI_SETUP_TOOL_NAME)!;
  const model = {
    id: "current",
    name: "Current",
    provider: "fixture",
    api: "openai-responses" as const,
    baseUrl: "http://127.0.0.1/v1",
    reasoning: true,
    input: ["text"] as ("text" | "image")[],
    contextWindow: 128000,
    maxTokens: 2048,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  h.ctx.model = model;
  const payload = {
    model: "current",
    input: [{ role: "user", content: "fixture" }],
    tools: [{ type: "function", name: "read" }],
    text: { format: { type: "text" }, verbosity: "medium" },
    reasoning: { effort: "high", summary: "auto", encrypted: "fixture" },
  };
  try {
    assert.deepEqual(await h.emit("before_provider_request", { payload }), [
      undefined,
    ]);
    await tool.execute(
      "response-setup",
      { response_verbosity: "low", response_reasoning_summary: "none" },
      new AbortController().signal,
      () => {},
      h.ctx,
    );
    const expected = {
      ...payload,
      text: { ...payload.text, verbosity: "low" },
      reasoning: { effort: "high", encrypted: "fixture" },
    };
    for (const api of ["openai-responses", "openai-codex-responses"] as const) {
      h.ctx.model = { ...model, api };
      assert.deepEqual(await h.emit("before_provider_request", { payload }), [
        expected,
      ]);
    }
    assert.equal(payload.reasoning.summary, "auto");
    assert.equal(payload.text.verbosity, "medium");
    for (const api of [
      "openai-completions",
      "anthropic-messages",
      "azure-openai-responses",
    ] as const) {
      h.ctx.model = { ...model, api };
      assert.deepEqual(await h.emit("before_provider_request", { payload }), [
        undefined,
      ]);
    }
    h.ctx.model = model;
    assert.deepEqual(
      await h.emit("before_provider_request", {
        payload: { ...payload, model: "old-model" },
      }),
      [undefined],
    );
    await tool.execute(
      "response-setup",
      { response_verbosity: "default", response_reasoning_summary: "detailed" },
      new AbortController().signal,
      () => {},
      h.ctx,
    );
    h.ctx.model = { ...model, reasoning: false };
    assert.deepEqual(await h.emit("before_provider_request", { payload }), [
      undefined,
    ]);
    h.ctx.model = model;
    const { reasoning: _reasoning, ...withoutReasoning } = payload;
    assert.deepEqual(
      await h.emit("before_provider_request", { payload: withoutReasoning }),
      [undefined],
    );
    assert.deepEqual(await h.emit("before_provider_request", { payload }), [
      { ...payload, reasoning: { ...payload.reasoning, summary: "detailed" } },
    ]);
  } finally {
    rmSync(SETUP_CONFIG_PATH, { force: true });
  }
});

test("setup saves a complete Web appearance object and preserves the selected mode", async () => {
  const h = visibilityHarness();
  await h.emit("session_start");
  await h.runCommand(
    "openpi-setup",
    "Use a rose palette with serif text and blue accents",
  );
  const appearance = {
    palette: "rose",
    accent: "#123ABC",
    background: "",
    foreground: "",
    font: "serif",
  };
  const previousTheme = loadSetupConfig().ui.webTheme;
  await h.tools
    .get(CONFIGURE_MY_PI_SETUP_TOOL_NAME)!
    .execute(
      "appearance-save",
      { ui_web_appearance: appearance },
      new AbortController().signal,
      () => {},
      h.ctx,
    );
  assert.deepEqual(loadSetupConfig().ui.webAppearance, appearance);
  assert.equal(loadSetupConfig().ui.webTheme, previousTheme);
});

test("native search setup defaults off, preserves preferences, and binds support to the current connection", async () => {
  rmSync(SETUP_CONFIG_PATH, { force: true });
  const h = visibilityHarness();
  const tool = h.tools.get(CONFIGURE_MY_PI_SETUP_TOOL_NAME)!;
  const apply = (params: Record<string, unknown>) =>
    tool.execute(
      "search-setup",
      params,
      new AbortController().signal,
      () => {},
      h.ctx,
    );
  assert.equal(loadSetupConfig().webSearch.enabled, false);
  await apply({ web_search_enabled: true });
  assert.equal(loadSetupConfig().webSearch.enabled, true);
  await apply({ ui_web_theme: "dark" });
  assert.equal(loadSetupConfig().webSearch.enabled, true);
  await assert.rejects(
    apply({ web_search_model_support: true }),
    /Select a current Session model/u,
  );
  h.ctx.model = {
    id: "current",
    name: "Current",
    provider: "gateway",
    api: "openai-responses",
    baseUrl: "http://127.0.0.1:8080/v1",
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 2048,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  await apply({ web_search_model_support: true });
  assert.deepEqual(loadSetupConfig().webSearch.modelSupport, [
    {
      provider: "gateway",
      model: "current",
      api: "openai-responses",
      baseUrl: "http://127.0.0.1:8080/v1",
      supported: true,
    },
  ]);
  await apply({ web_search_model_support: null, web_search_enabled: false });
  assert.deepEqual(loadSetupConfig().webSearch, {
    enabled: false,
    modelSupport: [],
  });
  assert.equal(loadSetupConfig().ui.webTheme, "dark");
  rmSync(SETUP_CONFIG_PATH, { force: true });
});

test("post-edit stays off or preserved unless the setup request changes it", async () => {
  rmSync(SETUP_CONFIG_PATH, { force: true });
  const h = visibilityHarness();
  const tool = h.tools.get(CONFIGURE_MY_PI_SETUP_TOOL_NAME);
  assert.ok(tool);
  const apply = (params: Record<string, unknown>) =>
    tool.execute(
      "setup-call",
      params,
      new AbortController().signal,
      () => {},
      h.ctx,
    );

  await apply({ ui_show_header: true });
  assert.equal(loadSetupConfig().postEdit.command, "");

  await apply({ ui_web_theme: "dark" });
  assert.equal(loadSetupConfig().ui.webTheme, "dark");

  await apply({
    ui_web_chat_width: 960,
    ui_web_sidebar_width: 320,
    ui_web_auxiliary_width: 600,
    ui_web_chat_font_size: 16,
    ui_web_expand_thinking: true,
    ui_web_sidebar_grouping: "list",
    ui_web_chats_sort: "manual",
    ui_web_projects_in_recents: false,
  });
  assert.equal(loadSetupConfig().ui.webChatWidth, 960);
  assert.equal(loadSetupConfig().ui.webSidebarWidth, 320);
  assert.equal(loadSetupConfig().ui.webAuxiliaryWidth, 600);
  await apply({ ui_web_chat_width: 820, ui_web_auxiliary_width: 520 });
  assert.equal(loadSetupConfig().ui.webChatWidthAuto, false);
  assert.equal(loadSetupConfig().ui.webAuxiliaryWidthAuto, false);
  await apply({ ui_web_chat_width: "auto", ui_web_auxiliary_width: "auto" });
  assert.equal(loadSetupConfig().ui.webChatWidthAuto, true);
  assert.equal(loadSetupConfig().ui.webAuxiliaryWidthAuto, true);
  assert.equal(loadSetupConfig().ui.webChatFontSize, 16);
  assert.equal(loadSetupConfig().ui.webExpandThinking, true);
  assert.equal(loadSetupConfig().ui.webSidebarGrouping, "list");
  assert.equal(loadSetupConfig().ui.webChatsSort, "manual");
  assert.equal(loadSetupConfig().ui.webProjectsInRecents, false);

  await apply({ post_edit_command: "  npm run format  " });
  assert.equal(loadSetupConfig().postEdit.command, "npm run format");

  await apply({ workflow_concurrency: 4 });
  assert.equal(loadSetupConfig().postEdit.command, "npm run format");

  await apply({ child_execution_limit: 3 });
  assert.equal(loadSetupConfig().childExecutions.maxActive, 3);

  await apply({ workflow_max_agent_calls: 64 });
  assert.equal(loadSetupConfig().childExecutions.maxActive, 3);

  await apply({ child_execution_limit: null });
  assert.equal(loadSetupConfig().childExecutions.maxActive, undefined);

  await apply({ post_edit_command: "" });
  assert.equal(loadSetupConfig().postEdit.command, "");
});

test("legacy ui_footer_items stays an input adapter and persists only footerLines", async () => {
  rmSync(SETUP_CONFIG_PATH, { force: true });
  const h = visibilityHarness();
  const tool = h.tools.get(CONFIGURE_MY_PI_SETUP_TOOL_NAME);
  assert.ok(tool);

  await tool.execute(
    "setup-footer-call",
    { ui_footer_items: ["model", "cache", "git"] },
    new AbortController().signal,
    () => {},
    h.ctx,
  );

  assert.deepEqual(loadSetupConfig().ui.footerLines, [
    ["model", "cache", "flex", "git"],
  ]);
  const stored = JSON.parse(readFileSync(SETUP_CONFIG_PATH, "utf8"));
  assert.equal("footerItems" in stored.ui, false);
});

test("session_start hides configure_my_pi_setup after registration refresh", async () => {
  const h = visibilityHarness();
  assert.equal(h.isActive(), true, "registerTool refresh activates the tool");
  await h.emit("session_start");
  assert.equal(h.isActive(), false);
  assert.equal(h.tools.has(CONFIGURE_MY_PI_SETUP_TOOL_NAME), true);
});

test("openpi-setup and my-pi-setup expose the tool then inject the setup message", async () => {
  const prompts: string[] = [];
  for (const name of ["openpi-setup", "my-pi-setup"] as const) {
    const h = visibilityHarness();
    await h.emit("session_start");
    assert.equal(h.isActive(), false);
    await h.runCommand(name, "关闭下一步预测");
    assert.equal(h.isActive(), true);
    assert.deepEqual(h.setupRequests()[0]?.options, { triggerTurn: true });
    const content = (h.setupRequests()[0]?.message as { content?: unknown })
      .content;
    assert.match(String(content), /关闭下一步预测/);
    assert.match(String(content), /available only for this setup run/i);
    assert.match(String(content), /\/openpi-setup <request>/);
    assert.doesNotMatch(String(content), /intercom/i);
    prompts.push(String(content));
    assert.deepEqual(
      (h.setupRequests()[0]?.message as { details?: unknown }).details,
      {
        requestId: "setup-1",
        command: name,
        request: "关闭下一步预测",
      },
    );
    assert.deepEqual(h.userMessages, []);
  }
  assert.equal(
    prompts[0],
    prompts[1],
    "presentation metadata must not alter the model-facing setup prompt",
  );
});

test("setup metadata retains the original argument text independently of the expanded prompt", async () => {
  const h = visibilityHarness();
  await h.emit("session_start");
  await h.runCommand("my-pi-setup", "  set theme to dark\n");
  const message = h.setupRequests()[0]?.message as {
    details: { request: string; command: string };
    content: string;
  };
  assert.equal(message.details.request, "  set theme to dark\n");
  assert.equal(message.details.command, "my-pi-setup");
  assert.match(message.content, /this request:\nset theme to dark\n/u);
});

test("setup requests default to the actual command and original request, not internal instructions", async () => {
  initTheme("dark", false);
  const h = visibilityHarness();
  await h.emit("session_start");
  await h.runCommand("my-pi-setup", "  set theme to dark\n保持其他配置");
  const renderer = h.messageRenderers.get("openpi-setup-request");
  assert.ok(renderer, "setup request must register a custom message renderer");
  const message = h.setupRequests()[0]
    ?.message as Parameters<MessageRenderer>[0];
  const component = new CustomMessageComponent(message, renderer);
  const text = component
    .render(120)
    .map((line) => stripVTControlCharacters(line).trimEnd())
    .join("\n");
  assert.match(text, /\[OpenPi\] my-pi-setup/);
  assert.match(text, / {2}set theme to dark\n保持其他配置/);
  assert.doesNotMatch(
    text,
    /Current configuration|configure_my_pi_setup|new OpenPI setup episode/,
  );
});

test("Pi expansion reveals the unchanged full setup prompt and can collapse it again", async () => {
  initTheme("dark", false);
  const h = visibilityHarness();
  await h.emit("session_start");
  await h.runCommand("openpi-setup", "保持配置");
  const renderer = h.messageRenderers.get("openpi-setup-request");
  assert.ok(renderer);
  const message = h.setupRequests()[0]
    ?.message as Parameters<MessageRenderer>[0];
  const before = JSON.stringify(h.customMessages);
  const component = new CustomMessageComponent(message, renderer);
  const collapsed = component.render(100);
  component.setExpanded(true);
  // Expanded rendering is exactly Pi's native full-content projection.
  assert.deepEqual(
    component.render(100),
    new CustomMessageComponent(message).render(100),
  );
  assert.match(component.render(100).join("\n"), /Current configuration/);
  component.setExpanded(false);
  assert.deepEqual(component.render(100), collapsed);
  assert.equal(JSON.stringify(h.customMessages), before);
  assert.deepEqual(h.setupRequests()[0]?.options, { triggerTurn: true });
  assert.equal(message.display, true);
  const reloaded = visibilityHarness().messageRenderers.get(
    "openpi-setup-request",
  );
  assert.ok(reloaded);
  const restored: Parameters<MessageRenderer>[0] = JSON.parse(
    JSON.stringify(message),
  );
  assert.deepEqual(
    new CustomMessageComponent(restored, reloaded).render(100),
    collapsed,
  );
  assert.equal(
    h.isActive(),
    true,
    "rendering must not close the writer episode",
  );
  await h.emit("agent_settled");
  assert.equal(h.isActive(), false);
  assert.equal(h.closures().length, 1);
  assert.equal(h.messageRenderers.has("openpi-setup-closed"), false);
});

test("legacy and invalid setup metadata keep Pi's native full-content fallback", () => {
  initTheme("dark", false);
  const h = visibilityHarness();
  const renderer = h.messageRenderers.get("openpi-setup-request");
  assert.ok(renderer);
  for (const details of [
    undefined,
    null,
    [],
    "request",
    {},
    { request: "text" },
    { command: "openpi-setup" },
    { command: "unknown", request: "text" },
    { command: "openpi-setup", request: 42 },
  ]) {
    const message = {
      role: "custom" as const,
      customType: "openpi-setup-request",
      timestamp: 0,
      display: true,
      content: "Legacy full prompt with current configuration and constraints.",
      details,
    };
    for (const expanded of [false, true]) {
      const component = new CustomMessageComponent(message, renderer);
      component.setExpanded(expanded);
      assert.deepEqual(
        component.render(80),
        new CustomMessageComponent(message).render(80),
      );
    }
  }
});

test("setup summaries preserve empty and multiline requests, wrap CJK, and sanitize only the display", async () => {
  initTheme("dark", false);
  for (const request of [
    "",
    "  ",
    "**保留原话**\n下一行",
    "中文👩‍💻".repeat(50),
    "safe\u001b[31mred\u001b[0m\u001b]52;c;secret\u0007",
  ]) {
    const h = visibilityHarness();
    await h.emit("session_start");
    await h.runCommand("openpi-setup", request);
    const renderer = h.messageRenderers.get("openpi-setup-request");
    assert.ok(renderer);
    const message = h.setupRequests()[0]
      ?.message as Parameters<MessageRenderer>[0];
    const before = JSON.stringify(message);
    const component = new CustomMessageComponent(message, renderer);
    const lines = component
      .render(120)
      .map((line) => stripVTControlCharacters(line).trimEnd());
    assert.match(lines[1]!, /\[OpenPi\] openpi-setup/);
    if (!request.trim())
      assert.equal(lines[2], "", "no fabricated request for no-argument setup");
    if (request.startsWith("**"))
      assert.deepEqual(lines.slice(2), ["**保留原话**", "下一行"]);
    if (request.startsWith("safe"))
      assert.deepEqual(lines.slice(2), ["safered"]);
    for (const width of [12, 30, 80]) {
      assert.ok(
        component.render(width).every((line) => visibleWidth(line) <= width),
      );
    }
    assert.equal(
      JSON.stringify(message),
      before,
      "raw user text must remain in message metadata",
    );
  }
});

test("setup activation fails closed for a foreign same-name writer", async () => {
  const h = visibilityHarness({
    setupSourcePath: "<foreign:configure_my_pi_setup>",
  });
  await h.emit("session_start");

  await assert.rejects(
    h.runCommand("openpi-setup", "关闭下一步预测"),
    /could not find its owned configuration writer/i,
  );

  assert.equal(
    h.isActive(),
    true,
    "OpenPI must preserve the foreign namesake while refusing setup",
  );
  assert.deepEqual(h.userMessages, []);
  assert.deepEqual(h.setupEpisodeStates.at(-1), { active: false });
  assert.match(JSON.stringify(h.closures()), /writer_activation_failed/);
});

test("successful configure_my_pi_setup hides the tool", async () => {
  const h = visibilityHarness();
  await h.emit("session_start");
  await h.runCommand("openpi-setup", "关闭下一步预测");
  assert.equal(h.isActive(), true);
  await h.emit("tool_execution_end", {
    toolCallId: "configure-1",
    toolName: CONFIGURE_MY_PI_SETUP_TOOL_NAME,
    isError: false,
  });
  assert.equal(
    h.isActive(),
    true,
    "unadmitted results cannot close the episode",
  );
  await h.emit("tool_call", {
    toolCallId: "configure-1",
    toolName: CONFIGURE_MY_PI_SETUP_TOOL_NAME,
    input: {},
  });
  await h.emit("tool_execution_end", {
    toolCallId: "configure-1",
    toolName: CONFIGURE_MY_PI_SETUP_TOOL_NAME,
    isError: false,
  });
  assert.equal(h.isActive(), false);
  await h.emit("agent_settled");
  assert.deepEqual(h.closures(), []);
});

test("optional package setup rejects mixed changes, requires native UI, and preserves files on cancellation", async () => {
  const h = visibilityHarness();
  const tool = h.tools.get(CONFIGURE_MY_PI_SETUP_TOOL_NAME)!;
  const before = existsSync(SETUP_CONFIG_PATH)
    ? readFileSync(SETUP_CONFIG_PATH, "utf8")
    : undefined;
  const execute = (params: Record<string, unknown>) =>
    tool.execute(
      "web-setup",
      params,
      new AbortController().signal,
      () => {},
      h.ctx,
    );
  await assert.rejects(
    execute({ web_access_action: "install-exa", ui_web_theme: "dark" }),
    /web_access_action alone/u,
  );
  await assert.rejects(
    execute({ web_access_action: "install-exa" }),
    /native confirmation UI/u,
  );
  h.ctx.hasUI = true;
  let confirmations = 0;
  h.ctx.ui.confirm = async (title, detail) => {
    confirmations++;
    assert.match(title, /Enable web search/u);
    assert.match(detail, /npm:pi-web-access@0\.38\.0/u);
    return false;
  };
  await assert.rejects(
    execute({ web_access_action: "install-exa" }),
    /cancelled/u,
  );
  assert.equal(confirmations, 1);
  assert.equal(existsSync(join(setupAgentDir, "web-search.json")), false);
  assert.equal(
    existsSync(SETUP_CONFIG_PATH)
      ? readFileSync(SETUP_CONFIG_PATH, "utf8")
      : undefined,
    before,
  );
});

test("optional package setup reviews Web permissions through the owning Session and fails closed without an exact approval", async (t) => {
  const h = visibilityHarness();
  const tool = h.tools.get(CONFIGURE_MY_PI_SETUP_TOOL_NAME)!;
  const signal = new AbortController().signal;
  const execute = () =>
    tool.execute(
      "web-setup-review",
      { web_access_action: "install-exa" },
      signal,
      () => {},
      h.ctx,
    );
  const before = existsSync(SETUP_CONFIG_PATH)
    ? readFileSync(SETUP_CONFIG_PATH, "utf8")
    : undefined;
  const outcomes: WebQuestionOutcome[] = [
    { kind: "dismissed" },
    { kind: "cancelled" },
    { kind: "expired" },
    { kind: "unavailable" },
    {
      kind: "answered",
      answers: [{ id: "web_access_review", selected: "取消" }],
    },
    {
      kind: "answered",
      answers: [{ id: "web_access_review", custom: "确认应用" }],
    },
    {
      kind: "answered",
      answers: [
        { id: "web_access_review", selected: "确认应用", note: "先不要安装" },
      ],
    },
  ];
  let reviews = 0;
  for (const outcome of outcomes) {
    const unregister = registerWebQuestionBridge(
      h.ctx.sessionManager,
      async (id, questions, receivedSignal) => {
        reviews++;
        assert.equal(id, "web-setup-review");
        assert.equal(receivedSignal, signal);
        assert.equal(questions.length, 1);
        assert.match(questions[0]!.question, /npm:pi-web-access@0\.38\.0/u);
        assert.match(
          questions[0]!.question,
          /Third-party Pi packages execute local code/u,
        );
        assert.match(questions[0]!.question, /Search queries go to Exa/u);
        assert.deepEqual(
          questions[0]!.options.map((option) => option.label),
          ["取消", "确认应用"],
        );
        return outcome;
      },
    );
    try {
      await assert.rejects(execute(), /cancelled/u);
    } finally {
      unregister();
    }
  }
  assert.equal(reviews, outcomes.length);
  assert.equal(existsSync(join(setupAgentDir, "web-search.json")), false);
  assert.equal(
    existsSync(SETUP_CONFIG_PATH)
      ? readFileSync(SETUP_CONFIG_PATH, "utf8")
      : undefined,
    before,
  );
  await assert.rejects(execute(), /native confirmation UI/u);
  const install = t.mock.method(
    DefaultPackageManager.prototype,
    "install",
    async () => {
      throw new Error("review approved before installation");
    },
  );
  const unregister = registerWebQuestionBridge(
    h.ctx.sessionManager,
    async () => ({
      kind: "answered",
      answers: [{ id: "web_access_review", selected: "确认应用" }],
    }),
  );
  try {
    await assert.rejects(execute(), /review approved before installation/u);
    assert.equal(install.mock.callCount(), 1);
  } finally {
    unregister();
    rmSync(join(setupAgentDir, "web-search.json"), { force: true });
  }
});

test("invalid explicit footer styles and presets list allowed values without writing or applying", async () => {
  const original =
    '{"configVersion":1,"ui":{"footerStyle":"powerline","footerLines":[["cwd"]]}}\n';
  writeFileSync(SETUP_CONFIG_PATH, original);
  const h = visibilityHarness();
  let applies = 0;
  onSetupApply({ events: h.events }, () => {
    applies += 1;
  });
  for (const [params, error] of [
    [
      { ui_footer_style: "compact" },
      /ui_footer_style.*plain, powerline, powerline-mono/,
    ],
    [
      { ui_footer_preset: "plain" },
      /ui_footer_preset.*compact, powerline, powerline-mono/,
    ],
    [
      { ui_footer_preset: "compact", ui_footer_style: "compact" },
      /ui_footer_style.*plain, powerline, powerline-mono/,
    ],
  ] as const) {
    await assert.rejects(
      h.tools
        .get(CONFIGURE_MY_PI_SETUP_TOOL_NAME)!
        .execute(
          "invalid-footer",
          params,
          new AbortController().signal,
          () => {},
          h.ctx,
        ),
      error,
    );
    assert.equal(readFileSync(SETUP_CONFIG_PATH, "utf8"), original);
    assert.equal(applies, 0);
  }
});

test("both setup entry paths prohibit silently replacing an explicit invalid field value", async () => {
  rmSync(SETUP_CONFIG_PATH, { force: true });
  for (const request of ["", 'set footerStyle to "compact"']) {
    const h = visibilityHarness();
    await h.runCommand("openpi-setup", request);
    const prompt = JSON.stringify(h.customMessages);
    assert.match(prompt, /explicitly names a configuration field/);
    assert.match(prompt, /list the allowed values/);
    assert.match(prompt, /Do not call the writer/);
    assert.match(prompt, /Do not silently substitute/);
  }
});

test("compact saves report unchanged effective configuration, including first save and legacy migration", async () => {
  for (const existing of [
    undefined,
    "{}",
    '{"configVersion":1}',
    '{"configVersion":2}',
  ]) {
    rmSync(SETUP_CONFIG_PATH, { force: true });
    if (existing !== undefined) writeFileSync(SETUP_CONFIG_PATH, existing);
    const h = visibilityHarness();
    h.ctx.hasUI = true;
    const result = (await h.tools
      .get(CONFIGURE_MY_PI_SETUP_TOOL_NAME)!
      .execute(
        "compact-save",
        { ui_footer_preset: "compact" },
        new AbortController().signal,
        () => {},
        h.ctx,
      )) as { content: Array<{ type: string; text: string }> };
    const text = result.content[0].text;
    assert.match(text, /Saved OpenPI setup/);
    assert.match(text, /Effective configuration unchanged/);
    assert.doesNotMatch(text, /Updated OpenPI setup|Changed effective fields:/);
    assert.match(
      h.notifications.at(-1)!.message,
      /Effective configuration unchanged/,
    );
    const saved = JSON.parse(readFileSync(SETUP_CONFIG_PATH, "utf8"));
    assert.equal(saved.configVersion, 2);
    assert.equal(saved.ui.footerStyle, "plain");
    assert.deepEqual(saved.ui.footerLines, [
      ["model", "context", "flex", "git", "pr", "cwd"],
    ]);
  }
});

test("setup receipts distinguish real changes from equivalent presets without exposing private commands", async () => {
  writeFileSync(SETUP_CONFIG_PATH, '{"configVersion":1}');
  const h = visibilityHarness();
  const apply = async (params: Record<string, unknown>) => {
    const result = (await h.tools
      .get(CONFIGURE_MY_PI_SETUP_TOOL_NAME)!
      .execute(
        "receipt-save",
        params,
        new AbortController().signal,
        () => {},
        h.ctx,
      )) as { content: Array<{ type: string; text: string }> };
    return result.content[0].text;
  };
  const changed = await apply({ ui_footer_preset: "powerline" });
  assert.match(changed, /Changed effective fields: ui.footerStyle\./);
  assert.doesNotMatch(changed, /Effective configuration unchanged/);
  assert.equal(loadSetupConfig().ui.footerStyle, "powerline");

  const restored = await apply({ ui_footer_preset: "compact" });
  assert.match(restored, /Changed effective fields: ui.footerStyle\./);
  assert.equal(loadSetupConfig().ui.footerStyle, "plain");

  const mixed = await apply({
    ui_footer_preset: "compact",
    post_edit_command: "echo PRIVATE_COMMAND",
  });
  assert.match(mixed, /Changed effective fields: postEdit.command\./);
  assert.doesNotMatch(mixed, /PRIVATE_COMMAND|Changed effective fields:.*ui\./);
});

test("successful setup result closes the episode and names the only re-entry", () => {
  const result = buildSetupSuccessText(
    "Footer style: plain.",
    ["ui.footerStyle"],
    " Normalized or migrated stored values: ui.footerStyle.",
  );

  assert.match(result, /Saved OpenPI setup/);
  assert.match(result, /Footer style: plain/);
  assert.match(result, /Normalized or migrated.*ui\.footerStyle/);
  assert.match(result, /setup episode is complete/i);
  assert.match(result, /configure_my_pi_setup.*hidden/i);
  assert.match(result, /do not call it again within this completed episode/i);
  assert.match(result, /new episode and makes the writer available again/i);
  assert.match(result, /do not edit.*configuration files/i);
  assert.match(result, /\/openpi-setup <request>/);
});

test("no-op setup result records the bounded re-entry contract", () => {
  const result = buildSetupNoopClosureText();

  assert.match(result, /no configuration update was confirmed/i);
  assert.match(result, /now hidden/i);
  assert.match(result, /for this closed episode/i);
  assert.match(result, /new episode and makes the writer available again/i);
  assert.match(result, /\/openpi-setup <request>/);
  assert.match(result, /do not edit configuration files directly/i);
});

test("keep-without-apply hides after the setup agent run settles", async () => {
  const h = visibilityHarness();
  await h.emit("session_start");
  await h.runCommand("openpi-setup", "");
  assert.equal(h.isActive(), true);
  await h.emit("agent_settled");
  assert.equal(h.isActive(), false);
  assert.equal(h.closures().length, 1);
  assert.equal(h.closures()[0]?.options, undefined);
  assert.deepEqual(h.closures()[0]?.message, {
    customType: "openpi-setup-closed",
    content: buildSetupNoopClosureText(),
    display: true,
    details: { reason: "settled_without_successful_apply" },
  });
  assert.equal(
    h.userMessages.length,
    0,
    "closure must not trigger a user turn",
  );
});

test("busy follow-up keeps the writer hidden until its request is delivered", async () => {
  const h = visibilityHarness({ idle: false });
  await h.emit("session_start");
  await h.runCommand("openpi-setup", "切换 Footer 为 powerline");
  assert.deepEqual(h.setupRequests(), []);
  assert.equal(h.isActive(), false);
  // Retry/continuation events from the prior run cannot expose the writer.
  await h.emit("agent_start");
  assert.equal(h.isActive(), false);
  await h.emit("agent_settled");
  assert.deepEqual(h.setupRequests()[0]?.options, { triggerTurn: true });
  assert.equal(h.isActive(), true);
  await h.emit("agent_settled");
  assert.equal(h.isActive(), false);
});

test("queued setup fails closed if writer provenance changes before delivery", async () => {
  const h = visibilityHarness({ idle: false });
  await h.emit("session_start");
  await h.runCommand("openpi-setup", "切换 Footer 为 powerline");
  h.setSetupSourcePath("<foreign:configure_my_pi_setup>");
  h.setActiveNames([...h.activeNames(), CONFIGURE_MY_PI_SETUP_TOOL_NAME]);

  await h.emit("agent_settled");

  assert.deepEqual(h.setupRequests(), []);
  assert.equal(h.isActive(), true, "the foreign namesake must be preserved");
  assert.deepEqual(h.setupEpisodeStates.at(-1), { active: false });
  assert.deepEqual(h.notifications, []);
  assert.deepEqual(h.closures()[0]?.options, { triggerTurn: false });
  assert.match(
    String(
      (h.closures()[0]?.message as { content?: unknown } | undefined)?.content,
    ),
    /setup was not started/i,
  );
});

test("one setup episode admits one writer call at a time and permits retry after failure", async () => {
  const h = visibilityHarness();
  await h.emit("session_start");
  await h.runCommand("openpi-setup", "关闭下一步预测");

  const first = await h.emit("tool_call", {
    toolCallId: "",
    toolName: CONFIGURE_MY_PI_SETUP_TOOL_NAME,
    input: {},
  });
  const parallel = await h.emit("tool_call", {
    toolCallId: "",
    toolName: CONFIGURE_MY_PI_SETUP_TOOL_NAME,
    input: {},
  });
  assert.deepEqual(first, [undefined]);
  assert.deepEqual(parallel, [
    {
      block: true,
      reason:
        "This setup episode already admitted one configure_my_pi_setup call. Wait for its result before retrying.",
    },
  ]);

  await h.emit("tool_execution_end", {
    toolCallId: "",
    toolName: CONFIGURE_MY_PI_SETUP_TOOL_NAME,
    isError: true,
  });
  const prematureRetry = await h.emit("tool_call", {
    toolCallId: "apply-3",
    toolName: CONFIGURE_MY_PI_SETUP_TOOL_NAME,
    input: {},
  });
  assert.equal(
    (prematureRetry[0] as { block?: boolean } | undefined)?.block,
    true,
  );
  await h.emit("tool_execution_end", {
    toolCallId: "",
    toolName: CONFIGURE_MY_PI_SETUP_TOOL_NAME,
    isError: true,
  });
  const retry = await h.emit("tool_call", {
    toolCallId: "apply-3",
    toolName: CONFIGURE_MY_PI_SETUP_TOOL_NAME,
    input: {},
  });
  assert.deepEqual(retry, [undefined]);
  await h.emit("tool_execution_end", {
    toolCallId: "apply-3",
    toolName: CONFIGURE_MY_PI_SETUP_TOOL_NAME,
    isError: false,
  });
  assert.equal(h.isActive(), false);
});

test("overlapping openpi-setup follow-up survives the prior apply", async () => {
  const h = visibilityHarness();
  await h.emit("session_start");
  await h.runCommand("openpi-setup", "关闭下一步预测");
  h.setIdle(false);
  await h.runCommand("openpi-setup", "开启下一步预测");
  assert.equal(h.setupRequests().length, 1);
  assert.equal(h.isActive(), true);
  await h.emit("tool_call", {
    toolCallId: "first-apply",
    toolName: CONFIGURE_MY_PI_SETUP_TOOL_NAME,
    input: {},
  });
  await h.emit("tool_execution_end", {
    toolCallId: "first-apply",
    toolName: CONFIGURE_MY_PI_SETUP_TOOL_NAME,
    isError: false,
  });
  assert.equal(h.isActive(), false);
  await h.emit("agent_settled");
  assert.equal(h.setupRequests().length, 2);
  assert.deepEqual(h.setupRequests()[1]?.options, { triggerTurn: true });
  assert.equal(h.isActive(), true);
  await h.emit("agent_settled");
  assert.equal(h.isActive(), false);
});

test("a second openpi-setup after hide re-exposes via get+add", async () => {
  const h = visibilityHarness({
    initialActive: ["read", "bash", "ask_user", "workflow"],
  });
  await h.emit("session_start");
  await h.runCommand("openpi-setup", "关闭下一步预测");
  await h.emit("agent_settled");
  assert.equal(h.isActive(), false);

  const beforeSecond = h.setActiveCalls.length;
  await h.runCommand("openpi-setup", "开启下一步预测");
  assert.equal(h.isActive(), true);
  const last = h.setActiveCalls.at(-1);
  assert.ok(last);
  assert.ok(last.includes("ask_user"));
  assert.ok(last.includes("workflow"));
  assert.ok(last.includes(CONFIGURE_MY_PI_SETUP_TOOL_NAME));
  assert.ok(h.setActiveCalls.length > beforeSecond);
});

test("session_start after host re-includes tools hides configure tool", async () => {
  let activeTools = ["read", "bash", CONFIGURE_MY_PI_SETUP_TOOL_NAME];
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, { name: string }>();
  const pi = {
    events: { emit() {} },
    registerMessageRenderer() {},
    registerCommand() {},
    registerTool(tool: { name: string; parameters: unknown }) {
      tools.set(tool.name, tool);
      if (!activeTools.includes(tool.name)) {
        activeTools = [...activeTools, tool.name];
      }
    },
    on(event: string, handler: Handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    getActiveTools() {
      return [...activeTools];
    },
    setActiveTools(names: string[]) {
      activeTools = [...names];
    },
    getAllTools() {
      return [...tools.keys()].map((name) => ({ name }));
    },
    getThinkingLevel() {
      return "off";
    },
    sendUserMessage() {},
  } as unknown as ExtensionAPI;
  setupExtension(pi);
  // Host reload includes all extension tools.
  activeTools = [
    "read",
    "bash",
    "edit",
    "write",
    CONFIGURE_MY_PI_SETUP_TOOL_NAME,
  ];
  const ctx = { mode: "rpc", hasUI: false } as unknown as ExtensionContext;
  for (const handler of handlers.get("session_start") ?? []) {
    await handler({ type: "session_start" }, ctx);
  }
  assert.equal(activeTools.includes(CONFIGURE_MY_PI_SETUP_TOOL_NAME), false);
  assert.equal(tools.has(CONFIGURE_MY_PI_SETUP_TOOL_NAME), true);
});

test("setActiveTools never snapshot-restores unrelated tools away", async () => {
  const h = visibilityHarness({
    initialActive: ["read", "bash", "ask_user", "workflow", "git_show"],
  });
  await h.emit("session_start");
  assert.deepEqual(h.activeNames().sort(), [
    "ask_user",
    "bash",
    "git_show",
    "read",
    "workflow",
  ]);
  await h.runCommand("openpi-setup", "x");
  assert.deepEqual(h.activeNames().sort(), [
    "ask_user",
    "bash",
    CONFIGURE_MY_PI_SETUP_TOOL_NAME,
    "git_show",
    "read",
    "workflow",
  ]);
  await h.emit("agent_settled");
  assert.deepEqual(h.activeNames().sort(), [
    "ask_user",
    "bash",
    "git_show",
    "read",
    "workflow",
  ]);
});

test("failed configure_my_pi_setup stays visible until the setup run settles", async () => {
  const h = visibilityHarness();
  await h.emit("session_start");
  await h.runCommand("openpi-setup", "关闭下一步预测");
  await h.emit("tool_call", {
    toolCallId: "failed-apply",
    toolName: CONFIGURE_MY_PI_SETUP_TOOL_NAME,
    input: {},
  });
  await h.emit("tool_execution_end", {
    toolCallId: "failed-apply",
    toolName: CONFIGURE_MY_PI_SETUP_TOOL_NAME,
    isError: true,
  });
  assert.equal(h.isActive(), true);
  await h.emit("agent_settled");
  assert.equal(h.isActive(), false);
});

test("the role-model schema exposes every built-in role as an optional property", () => {
  const schema = SUBAGENT_ROLE_MODELS_SCHEMA as unknown as {
    readonly properties: Record<
      string,
      { readonly anyOf: readonly { readonly additionalProperties?: boolean }[] }
    >;
    readonly required?: readonly string[];
    readonly additionalProperties?: boolean;
  };
  assert.deepEqual(Object.keys(schema.properties), [...SUBAGENT_ROLE_NAMES]);
  assert.equal(schema.required, undefined);
  assert.equal(schema.additionalProperties, false);
  assert.equal(
    schema.properties.explorer?.anyOf[0]?.additionalProperties,
    false,
  );
});

test("builds a model-guided first-run setup prompt with impacts", () => {
  const message = buildInteractiveSetupPrompt({
    currentConfiguration: "Next-action suggestions: disabled",
    currentModel: "seal/gpt-5.6-sol",
    currentThinking: "high",
    savedConfigExists: false,
  }).join("\n");

  assert.match(message, /This is the first setup/);
  assert.match(message, /Use ask_user/);
  assert.match(message, /Current Pi model: seal\/gpt-5\.6-sol/);
  assert.match(message, /dim inline text on the first row/);
  assert.match(message, /reserved cells.*CJK IME preedit/);
  assert.match(message, /Right accepts it without submitting/);
  assert.match(message, /concurrency controls simultaneous agents/);
  assert.match(message, /large header costs vertical space/);
  assert.match(
    message,
    /OpenPI Web mode is system \(default\), light, or dark/,
  );
  assert.match(message, /complete ui_web_appearance object defaults/);
  assert.match(message, /palette supports default\/mist\/rose\/pine/);
  assert.match(message, /font supports codex\/sans\/serif\/mono/);
  assert.match(message, /empty for the theme default or #RRGGBB/);
  assert.match(message, /Legacy ui_web_theme.*take precedence/);
  assert.match(message, /ui_web_theme=dark/);
  assert.match(message, /Chat content width.*820-2000px/);
  assert.match(message, /ui_web_chat_width=960/);
  assert.match(message, /ui_web_expand_thinking=true/);
  assert.match(message, /powerline.*powerline-mono.*compact/);
  assert.match(message, /Nerd Font/);
  assert.match(message, /ui_footer_preset=powerline/);
  assert.match(message, /activity.*core status/);
  assert.match(message, /Result detail display/);
  assert.match(message, /all three default to compact/);
  assert.match(message, /Recommend compact/);
  assert.match(message, /Post-edit defaults off/);
  assert.match(message, /Agent role models/);
  assert.doesNotMatch(message, /intercom/i);
  assert.match(message, /explorer, implementer, reviewer, and advisor/);
  assert.match(message, /agent and workflow agent_type/);
  assert.match(message, /subagent_role_models=\{explorer/);
  assert.match(message, /maximum 500 characters/);
  assert.match(message, /successful Write\/Edit operations/);
  assert.match(message, /post_edit_command="npm run format"/);
  assert.match(message, /call configure_my_pi_setup at most once/);
  assert.match(message, /available only for this setup run/i);
  assert.match(message, /\/openpi-setup <request>/);
});

test("partially assigns and clears validated subagent role models", () => {
  const registry = (provider: string, model: string) =>
    provider === "input" && model === "requested"
      ? { provider: "canonical", id: "resolved" }
      : undefined;

  const assigned = applySubagentRoleModelUpdates(
    { explorer: { provider: "old", model: "old-model" } },
    {
      explorer: { provider: "input", model: "requested" },
      advisor: { provider: "input", model: "requested" },
    },
    registry,
  );
  assert.deepEqual(assigned, {
    explorer: { provider: "canonical", model: "resolved" },
    advisor: { provider: "canonical", model: "resolved" },
  });

  assert.deepEqual(
    applySubagentRoleModelUpdates(assigned, { explorer: null }, registry),
    { advisor: { provider: "canonical", model: "resolved" } },
  );
  assert.throws(
    () =>
      applySubagentRoleModelUpdates(
        {},
        { reviewer: { provider: "unknown", model: "missing" } },
        registry,
      ),
    /Unknown configured subagent role model for reviewer: unknown\/missing/,
  );
});

test("builds a focused review prompt when configuration already exists", () => {
  const message = buildInteractiveSetupPrompt({
    currentConfiguration:
      "Next-action suggestions: seal/deepseek-v4-flash · off · Right accepts\nWorkflows: 8 concurrent agents · 128 total calls",
    currentModel: "seal/gpt-5.6-sol",
    currentThinking: "high",
    savedConfigExists: true,
  }).join("\n");

  assert.match(message, /already been configured/);
  assert.match(message, /Explain the current settings/);
  assert.match(
    message,
    /keep them or change Code Mode, optional Web search, Response preferences, Next-action suggestions, Workflow limits, OpenPI Web appearance, UI\/Footer, result detail display, Post-edit, Agent role models/,
  );
  assert.match(message, /keeps the current settings, do not call/);
  assert.match(message, /available only for this setup run/i);
  assert.match(message, /\/openpi-setup <request>/);
  assert.doesNotMatch(message, /This is the first setup/);
});

test("summarizeAvailableFusionPairings detects fast explorer and cross-provider blind-review candidates from user's own models without hardcoding defaults", () => {
  const summary = summarizeAvailableFusionPairings({
    currentModel: { provider: "openai-codex", id: "gpt-6.1-terra" },
    availableModels: [
      {
        provider: "openai-codex",
        id: "gpt-6.1-terra",
        reasoning: true,
        cost: { input: 2, output: 10 },
      },
      {
        provider: "openai-codex",
        id: "gpt-6.1-mini",
        reasoning: true,
        cost: { input: 0.25, output: 1.5 },
      },
      {
        provider: "anthropic",
        id: "claude-opus-4-6",
        reasoning: true,
        cost: { input: 5, output: 25 },
      },
    ],
  });
  assert.match(summary, /Available authenticated models \(3\)/);
  assert.match(summary, /fast explorer -> openai-codex\/gpt-6\.1-mini/);
  assert.match(
    summary,
    /cross-provider blind reviewer\/advisor -> anthropic\/claude-opus-4-6/,
  );

  const guided = buildInteractiveSetupPrompt({
    currentConfiguration: "Agent role models: inherit",
    currentModel: "openai-codex/gpt-6.1-terra",
    currentThinking: "high",
    savedConfigExists: false,
    availableFusionSummary: summary,
  }).join("\n");
  assert.match(guided, /Detected Fusion pairing candidates/);
});

function assertBoundedConfigurationPath(message: string, detail: string) {
  const match = /error @ (.+?): (.+?)\)/u.exec(message);
  assert.ok(match);
  const displayedPath = match[1]!;
  assert.ok(Array.from(displayedPath).length <= 80);
  if (displayedPath.endsWith("…"))
    assert.ok(SETUP_CONFIG_PATH.startsWith(displayedPath.slice(0, -1)));
  else assert.equal(displayedPath, SETUP_CONFIG_PATH);
  assert.equal(match[2], detail);
}

test("session start reports configuration load errors without changing the file or starting setup", async () => {
  for (const [raw, detail] of [
    ['{"PRIVATE_VALUE":', `error @ ${SETUP_CONFIG_PATH}: Malformed JSON`],
    [
      '{"configVersion":999}',
      "error @ configVersion: Unsupported configuration version",
    ],
    [
      '{"configVersion":1,"ui":{"footerStyle":"PRIVATE_VALUE"}}',
      "error @ ui.footerStyle: Invalid or unsupported value",
    ],
  ]) {
    writeFileSync(SETUP_CONFIG_PATH, raw);
    const h = visibilityHarness();
    h.ctx.hasUI = true;
    await h.emit("session_start");
    assert.equal(h.notifications.length, 1);
    const notice = h.notifications[0];
    assert.equal(notice.level, "error");
    assert.match(notice.message, /safe defaults/i);
    assert.match(notice.message, /writes are blocked/i);
    assert.match(notice.message, /\/openpi-setup/);
    if (detail.includes(SETUP_CONFIG_PATH))
      assertBoundedConfigurationPath(notice.message, "Malformed JSON");
    else assert.ok(notice.message.includes(detail));
    assert.doesNotMatch(notice.message, /PRIVATE_VALUE/);
    assert.equal(readFileSync(SETUP_CONFIG_PATH, "utf8"), raw);
    assert.equal(h.isActive(), false);
    assert.deepEqual(h.customMessages, []);
    assert.deepEqual(h.userMessages, []);
  }
  rmSync(SETUP_CONFIG_PATH);
});

test("session start is silent for a writable legacy-only file without migrating it", async () => {
  const raw = "{}";
  writeFileSync(SETUP_CONFIG_PATH, raw);
  const h = visibilityHarness();
  h.ctx.hasUI = true;
  await h.emit("session_start");
  assert.deepEqual(h.notifications, []);
  assert.equal(readFileSync(SETUP_CONFIG_PATH, "utf8"), raw);
  assert.equal(h.isActive(), false);
  assert.deepEqual(h.customMessages, []);
  rmSync(SETUP_CONFIG_PATH);
});

test("session start warns about unknown fields with their location without migrating the file", async () => {
  const raw = '{"future":{"token":"PRIVATE_VALUE"}}';
  writeFileSync(SETUP_CONFIG_PATH, raw);
  const h = visibilityHarness();
  h.ctx.hasUI = true;
  await h.emit("session_start");
  assert.equal(h.notifications.length, 1);
  const notice = h.notifications[0];
  assert.equal(notice.level, "warning");
  assert.match(notice.message, /warning @ future: Unknown field preserved/);
  assert.doesNotMatch(notice.message, /legacy format or unknown fields/i);
  assert.doesNotMatch(notice.message, /configVersion/);
  assert.match(notice.message, /\/openpi-setup/);
  assert.doesNotMatch(
    notice.message,
    /PRIVATE_VALUE|token|safe defaults|writes are blocked/,
  );
  assert.equal(readFileSync(SETUP_CONFIG_PATH, "utf8"), raw);
  assert.equal(h.isActive(), false);
  assert.deepEqual(h.customMessages, []);
  rmSync(SETUP_CONFIG_PATH);
});

test("session start bounds and sanitizes unknown diagnostic paths", async () => {
  const longKey = `unknown-long-\u001bfield\n${"😀".repeat(100)}`;
  const raw = JSON.stringify({
    configVersion: 1,
    [longKey]: true,
    futureSecond: true,
    futureThird: true,
    futureFourth: true,
    futureFifth: true,
  });
  writeFileSync(SETUP_CONFIG_PATH, raw);
  try {
    const h = visibilityHarness();
    h.ctx.hasUI = true;
    await h.emit("session_start");
    assert.equal(h.notifications.length, 1);
    const notice = h.notifications[0];
    assert.equal(notice.level, "warning");
    assert.equal((notice.message.match(/warning @ /g) ?? []).length, 3);
    assert.match(notice.message, /…/);
    assert.match(notice.message, /unknown-long-/);
    assert.doesNotMatch(notice.message, /futureFourth|futureFifth/);
    assert.doesNotMatch(notice.message, /[\u0000-\u001f\u007f-\u009f]/);
    const firstPath = /warning @ (.*?): Unknown field preserved/.exec(
      notice.message,
    )?.[1];
    assert.ok(firstPath);
    assert.ok(Array.from(firstPath).length <= 80);
    assert.equal(readFileSync(SETUP_CONFIG_PATH, "utf8"), raw);
  } finally {
    rmSync(SETUP_CONFIG_PATH, { force: true });
  }
});

test("session start is quiet for missing or valid configuration and clears errors after repair", async () => {
  rmSync(SETUP_CONFIG_PATH, { force: true });
  const h = visibilityHarness();
  h.ctx.hasUI = true;
  await h.emit("session_start");
  assert.equal(existsSync(SETUP_CONFIG_PATH), false);
  assert.deepEqual(h.notifications, []);
  writeFileSync(SETUP_CONFIG_PATH, '{"configVersion":1}');
  await h.emit("session_start");
  assert.deepEqual(h.notifications, []);
  writeFileSync(SETUP_CONFIG_PATH, "{broken");
  await h.emit("session_start");
  assert.equal(h.notifications.length, 1);
  writeFileSync(SETUP_CONFIG_PATH, '{"configVersion":1}');
  await h.emit("session_start");
  assert.equal(h.notifications.length, 1);
  assert.equal(h.isActive(), false);
  assert.deepEqual(h.customMessages, []);
  rmSync(SETUP_CONFIG_PATH);
});

test("session start reports read errors without turning them into a missing config", async () => {
  rmSync(SETUP_CONFIG_PATH, { force: true });
  mkdirSync(SETUP_CONFIG_PATH);
  try {
    const h = visibilityHarness();
    h.ctx.hasUI = true;
    await h.emit("session_start");
    assert.equal(h.notifications.length, 1);
    assert.equal(h.notifications[0].level, "error");
    assert.match(h.notifications[0].message, /writes are blocked/i);
    assertBoundedConfigurationPath(
      h.notifications[0].message,
      "Unable to read configuration",
    );
    assert.equal(existsSync(SETUP_CONFIG_PATH), true);
    assert.deepEqual(h.customMessages, []);
  } finally {
    rmSync(SETUP_CONFIG_PATH, { recursive: true });
  }
});

test("doctor exposes load errors without arming a writer or triggering a model turn", async () => {
  const raw = '{"postEdit":{"command":42}}';
  writeFileSync(SETUP_CONFIG_PATH, raw);
  const h = visibilityHarness();
  await h.emit("session_start");
  await assert.rejects(
    h.runCommand("openpi-setup"),
    /Configuration writes: blocked/,
  );
  assert.equal(h.isActive(), false);
  assert.deepEqual(h.setupRequests(), []);
  assert.match(JSON.stringify(h.closures()), /config_read_failed/);
  assert.doesNotMatch(JSON.stringify(h.closures()), /postEdit|command.*42/);
  assert.equal(readFileSync(SETUP_CONFIG_PATH, "utf8"), raw);
  rmSync(SETUP_CONFIG_PATH);
});

test("setup tool propagates real consumer failure and preserves disk and runtime state", async () => {
  writeFileSync(SETUP_CONFIG_PATH, "{}");
  const h = visibilityHarness();
  let header = false;
  onSetupApply(h, () => {
    header = loadSetupConfig().ui.showHeader;
    if (header) throw new Error("failed header install");
  });
  const tool = h.tools.get(CONFIGURE_MY_PI_SETUP_TOOL_NAME)!;
  await assert.rejects(
    tool.execute(
      "apply",
      { ui_show_header: true },
      new AbortController().signal,
      () => {},
      h.ctx,
    ),
    /previous file and configuration restored/,
  );
  assert.equal(header, false);
  assert.equal(readFileSync(SETUP_CONFIG_PATH, "utf8"), "{}");
  rmSync(SETUP_CONFIG_PATH);
});

test("configure_my_pi_setup preserves malformed UTF-8 without applying", async () => {
  const original = Buffer.concat([
    Buffer.from('{"configVersion":1,"future":{"note":"'),
    Buffer.from([0xff]),
    Buffer.from('"}}\n'),
  ]);
  writeFileSync(SETUP_CONFIG_PATH, original);
  const h = visibilityHarness();
  let applies = 0;
  onSetupApply({ events: h.events }, () => {
    applies += 1;
  });
  const error = await h.tools
    .get(CONFIGURE_MY_PI_SETUP_TOOL_NAME)!
    .execute(
      "invalid-utf8",
      { ui_show_header: true },
      new AbortController().signal,
      () => {},
      h.ctx,
    )
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  assert.deepEqual(
    {
      rejected: error instanceof Error,
      applies,
      unchanged: readFileSync(SETUP_CONFIG_PATH).equals(original),
    },
    { rejected: true, applies: 0, unchanged: true },
  );
});
