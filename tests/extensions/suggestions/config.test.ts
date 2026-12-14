import assert from "node:assert/strict";
import test from "node:test";
import {
  applyFooterConfig,
  DEFAULT_FOOTER_LINES,
  DEFAULT_SETUP_CONFIG,
  flattenFooterItems,
  footerLinesFromItems,
  formatFooterLines,
  formatSetupConfig,
  normalizeFooterLines,
  parseSetupConfig,
  resolveFooterPreset,
} from "../../../extensions/shared/setup-config.ts";

const defaultUi = {
  webTheme: "system" as const,
  webAppearance: {
    palette: "default" as const,
    accent: "",
    background: "",
    foreground: "",
    font: "codex" as const,
  },
  webChatWidth: 820,
  webChatWidthAuto: true,
  webChatFontSize: 14,
  webSidebarWidth: 280,
  webAuxiliaryWidth: 520,
  webAuxiliaryWidthAuto: true,
  webExpandThinking: false,
  webFollowUpBehavior: "followUp" as const,
  webHiddenThinkingLevels: [],
  webPinnedSort: "manual" as const,
  webSidebarGrouping: "project" as const,
  webChatsSort: "updated" as const,
  webProjectsInRecents: true,
  showHeader: false,
  customFooter: true,
  footerStyle: "plain" as const,
  footerLines: DEFAULT_FOOTER_LINES,
  subagentResultDisplay: "compact" as const,
  bashToolDisplay: "compact" as const,
  fileMutationDisplay: "compact" as const,
};

test("setup defaults to disabled next-action suggestions", () => {
  assert.deepEqual(parseSetupConfig(undefined), DEFAULT_SETUP_CONFIG);
  assert.equal(
    formatSetupConfig(parseSetupConfig(undefined)),
    "Code Mode default: off · Pi native codemode in CLI and Web parents · native tool selections take precedence · children retain inherited tool limits\n" +
      `Next-action suggestions: disabled\nBrowser control: off · default embedded · embedded allowed · external none\nBrowser choices: embedded (Chromium host), chrome, edge, brave, chromium, safari, firefox; Safari/Firefox use native tabs.\nWeb search: off · current Session model and Pi credentials · unsupported or unknown connections receive no search tool · 0 explicit model support declarations · no search-provider fallback\nResponse preferences: verbosity default · reasoning summary default · Responses APIs only; default preserves Pi's request\nHidden Web thinking levels: none · presentation only; native support and current effort are unchanged\nWorkflows: off · 8 concurrent agents · 128 total calls\nSession child executions: unbounded (disabled)\nUI: Web theme system · palette default · accent theme default / background theme default / foreground theme default · font codex · chat auto / 14px / thinking collapsed · panes 280px / auto · sidebar project / chats updated / pinned manual / projects in recents on · large header off · custom footer on · plain · ${formatFooterLines(DEFAULT_FOOTER_LINES)}\nWeb follow-up behavior: queue for the next turn (default)\nSubagent results: compact status summary (Ctrl+O expands full output)\nBash operations: one-line activity summary (Ctrl+O restores native evidence)\nWrite/Edit operations: one-line activity summary (Ctrl+O restores native evidence)\nPost-edit command: off\nPi Skills and packages: native configuration · Web setup requests review changes · explicit idle Session reload\nAgent role models (Subagents + Workflows): explorer inherit · implementer inherit · reviewer inherit · advisor inherit`,
  );
});

test("setup config accepts suggestion models and migrates the recap key", () => {
  const configured = parseSetupConfig({
    summaries: {
      enabled: true,
      model: {
        provider: " seal ",
        model: " deepseek-v4-flash ",
        reasoning: "off",
      },
    },
  });
  assert.deepEqual(configured, {
    codeMode: { enabled: false },
    webSearch: { enabled: false, modelSupport: [] },
    response: { verbosity: "default", reasoningSummary: "default" },
    suggestions: {
      enabled: true,
      model: {
        provider: "seal",
        model: "deepseek-v4-flash",
        reasoning: "off",
      },
    },
    workflows: { enabled: false, concurrency: 8, maxAgentCalls: 128 },
    childExecutions: {},
    browser: {
      control: false,
      embedded: true,
      defaultBrowser: "embedded",
      externalBrowsers: [],
    },
    ui: defaultUi,
    postEdit: { command: "" },
    subagents: { roleModels: {} },
  });
  assert.equal(
    formatSetupConfig(configured),
    "Code Mode default: off · Pi native codemode in CLI and Web parents · native tool selections take precedence · children retain inherited tool limits\n" +
      `Next-action suggestions: seal/deepseek-v4-flash · off · Right accepts\nBrowser control: off · default embedded · embedded allowed · external none\nBrowser choices: embedded (Chromium host), chrome, edge, brave, chromium, safari, firefox; Safari/Firefox use native tabs.\nWeb search: off · current Session model and Pi credentials · unsupported or unknown connections receive no search tool · 0 explicit model support declarations · no search-provider fallback\nResponse preferences: verbosity default · reasoning summary default · Responses APIs only; default preserves Pi's request\nHidden Web thinking levels: none · presentation only; native support and current effort are unchanged\nWorkflows: off · 8 concurrent agents · 128 total calls\nSession child executions: unbounded (disabled)\nUI: Web theme system · palette default · accent theme default / background theme default / foreground theme default · font codex · chat auto / 14px / thinking collapsed · panes 280px / auto · sidebar project / chats updated / pinned manual / projects in recents on · large header off · custom footer on · plain · ${formatFooterLines(DEFAULT_FOOTER_LINES)}\nWeb follow-up behavior: queue for the next turn (default)\nSubagent results: compact status summary (Ctrl+O expands full output)\nBash operations: one-line activity summary (Ctrl+O restores native evidence)\nWrite/Edit operations: one-line activity summary (Ctrl+O restores native evidence)\nPost-edit command: off\nPi Skills and packages: native configuration · Web setup requests review changes · explicit idle Session reload\nAgent role models (Subagents + Workflows): explorer inherit · implementer inherit · reviewer inherit · advisor inherit`,
  );

  assert.deepEqual(
    parseSetupConfig({
      suggestions: {
        enabled: true,
        model: { provider: "", model: 42, reasoning: "turbo" },
      },
    }),
    {
      codeMode: { enabled: false },
      webSearch: { enabled: false, modelSupport: [] },
      response: { verbosity: "default", reasoningSummary: "default" },
      suggestions: { enabled: false },
      workflows: { enabled: false, concurrency: 8, maxAgentCalls: 128 },
      childExecutions: {},
      browser: {
        control: false,
        embedded: true,
        defaultBrowser: "embedded",
        externalBrowsers: [],
      },
      ui: defaultUi,
      postEdit: { command: "" },
      subagents: { roleModels: {} },
    },
  );
});

test("subagent role models parse partially and drop malformed persisted entries", () => {
  const config = parseSetupConfig({
    subagents: {
      roleModels: {
        explorer: { provider: " provider ", model: " explorer-model " },
        reviewer: { provider: "", model: "missing-provider" },
        advisor: { provider: "valid", model: 42 },
        unknown: { provider: "ignored", model: "ignored" },
      },
    },
  });

  assert.deepEqual(config.subagents.roleModels, {
    explorer: { provider: "provider", model: "explorer-model" },
  });
  assert.match(
    formatSetupConfig(config),
    /Agent role models \(Subagents \+ Workflows\): explorer provider\/explorer-model · implementer inherit · reviewer inherit · advisor inherit/,
  );
});

test("workflow limits default safely and accept configured fan-out", () => {
  assert.deepEqual(parseSetupConfig({}), DEFAULT_SETUP_CONFIG);
  assert.equal(
    parseSetupConfig({ suggestions: {} }).suggestions.enabled,
    false,
  );
  assert.deepEqual(
    parseSetupConfig({
      workflows: { concurrency: 16, maxAgentCalls: 256 },
    }).workflows,
    { enabled: false, concurrency: 16, maxAgentCalls: 256 },
  );
  assert.deepEqual(
    parseSetupConfig({
      workflows: { concurrency: 65, maxAgentCalls: 1_025 },
    }).workflows,
    { enabled: false, concurrency: 8, maxAgentCalls: 128 },
  );
});

test("UI defaults to a compact header and one-line plain footer", () => {
  assert.deepEqual(parseSetupConfig({}).ui, defaultUi);
  assert.deepEqual(
    parseSetupConfig({ ui: { showHeader: true, customFooter: false } }).ui,
    {
      webTheme: "system",
      webAppearance: {
        palette: "default",
        accent: "",
        background: "",
        foreground: "",
        font: "codex",
      },
      webChatWidth: 820,
      webChatWidthAuto: true,
      webChatFontSize: 14,
      webSidebarWidth: 280,
      webAuxiliaryWidth: 520,
      webAuxiliaryWidthAuto: true,
      webExpandThinking: false,
      webFollowUpBehavior: "followUp" as const,
      webHiddenThinkingLevels: [],
      webPinnedSort: "manual" as const,
      webSidebarGrouping: "project" as const,
      webChatsSort: "updated" as const,
      webProjectsInRecents: true,
      showHeader: true,
      customFooter: false,
      footerStyle: "plain",
      footerLines: DEFAULT_FOOTER_LINES,
      subagentResultDisplay: "compact",
      bashToolDisplay: "compact",
      fileMutationDisplay: "compact",
    },
  );
  assert.equal(
    parseSetupConfig({ ui: { webTheme: "dark" } }).ui.webTheme,
    "dark",
  );
  assert.equal(
    parseSetupConfig({ ui: { webTheme: "unexpected" } }).ui.webTheme,
    "system",
  );
  assert.equal(
    parseSetupConfig({ ui: { webChatWidth: 960 } }).ui.webChatWidth,
    960,
  );
  assert.equal(
    parseSetupConfig({ ui: { webChatWidth: 819 } }).ui.webChatWidth,
    820,
  );
  assert.equal(
    parseSetupConfig({ ui: { webChatFontSize: 16 } }).ui.webChatFontSize,
    16,
  );
  assert.equal(
    parseSetupConfig({ ui: { webChatFontSize: 25 } }).ui.webChatFontSize,
    14,
  );
  assert.equal(
    parseSetupConfig({ ui: { webExpandThinking: true } }).ui.webExpandThinking,
    true,
  );
  assert.equal(
    parseSetupConfig({ ui: { subagentResultDisplay: "compact" } }).ui
      .subagentResultDisplay,
    "compact",
  );
  assert.equal(
    parseSetupConfig({ ui: { subagentResultDisplay: "unknown" } }).ui
      .subagentResultDisplay,
    "compact",
  );
  assert.equal(
    parseSetupConfig({ ui: { bashToolDisplay: "full" } }).ui.bashToolDisplay,
    "full",
  );
  assert.equal(
    parseSetupConfig({ ui: { bashToolDisplay: "unknown" } }).ui.bashToolDisplay,
    "compact",
  );
  assert.equal(
    parseSetupConfig({ ui: { fileMutationDisplay: "full" } }).ui
      .fileMutationDisplay,
    "full",
  );
  assert.equal(
    parseSetupConfig({ ui: { fileMutationDisplay: "unknown" } }).ui
      .fileMutationDisplay,
    "compact",
  );
});

test("legacy footerItems migrates onto the default one-line skeleton", () => {
  const ui = parseSetupConfig({
    ui: {
      footerItems: ["model", "context", "cache", "git", "model", "bogus"],
    },
  }).ui;

  assert.deepEqual(ui.footerLines, [
    ["model", "context", "cache", "flex", "git"],
  ]);
  assert.equal("footerItems" in ui, false);
  assert.equal(ui.footerStyle, "plain");
});

test("empty legacy footerItems falls back to the default layout", () => {
  assert.deepEqual(
    parseSetupConfig({ ui: { footerItems: [] } }).ui.footerLines,
    DEFAULT_FOOTER_LINES,
  );
});

test("optional-only legacy footerItems remains visible after migration", () => {
  assert.deepEqual(
    parseSetupConfig({ ui: { footerItems: ["cache"] } }).ui.footerLines,
    [["cache", "flex"]],
  );
});

test("normalizeFooterLines drops unknowns, duplicates, extra flex, and empty rows", () => {
  assert.deepEqual(
    normalizeFooterLines([
      ["cwd", "flex", "flex", "model", "bogus"],
      [],
      ["model", "git", "flex"],
      ["flex"],
      ["cache"],
    ]),
    [["cwd", "flex", "model"], ["git", "flex"], ["cache"]],
  );
  assert.deepEqual(normalizeFooterLines([["nope"], []]), DEFAULT_FOOTER_LINES);
  assert.deepEqual(
    flattenFooterItems(normalizeFooterLines([["cwd", "flex", "git"]])),
    ["cwd", "git"],
  );
});

test("footerLines is the source of truth when both legacy fields exist", () => {
  const ui = parseSetupConfig({
    ui: {
      footerItems: ["model"],
      footerLines: [["cwd", "flex", "git"]],
      footerStyle: "powerline",
    },
  }).ui;
  assert.equal(ui.footerStyle, "powerline");
  assert.deepEqual(ui.footerLines, [["cwd", "flex", "git"]]);
  assert.equal("footerItems" in ui, false);
});

test("presets map to style and lines", () => {
  assert.equal(resolveFooterPreset("compact").style, "plain");
  assert.equal(resolveFooterPreset("compact").lines.length, 1);
  assert.equal(resolveFooterPreset("powerline").style, "powerline");
  assert.equal(resolveFooterPreset("powerline-mono").style, "powerline-mono");
});

test("applyFooterConfig order is current → preset → style/lines; items conflicts with lines", () => {
  const base = {
    footerStyle: "plain" as const,
    footerLines: DEFAULT_FOOTER_LINES,
  };

  const fromPreset = applyFooterConfig(base, { preset: "powerline" });
  assert.equal(fromPreset.footerStyle, "powerline");
  assert.deepEqual(
    fromPreset.footerLines,
    resolveFooterPreset("powerline").lines,
  );

  const overridden = applyFooterConfig(base, {
    preset: "powerline",
    style: "plain",
    lines: [["model", "flex", "git"]],
  });
  assert.equal(overridden.footerStyle, "plain");
  assert.deepEqual(overridden.footerLines, [["model", "flex", "git"]]);

  const fromItems = applyFooterConfig(base, {
    items: ["model", "context", "git"],
  });
  assert.deepEqual(
    fromItems.footerLines,
    footerLinesFromItems(["model", "context", "git"]),
  );

  assert.throws(
    () =>
      applyFooterConfig(base, {
        items: ["model"],
        lines: [["cwd"]],
      }),
    /cannot be provided together/,
  );
});
