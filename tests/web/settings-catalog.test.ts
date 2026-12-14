import assert from "node:assert/strict";
import test from "node:test";
import { parseSetupConfig } from "../../extensions/shared/setup-config.ts";
import {
  projectWebSettingsResources,
  projectGlobalSettingsResources,
  projectWebSetupConfig,
} from "../../web/runtime/settings-catalog.ts";

const packageSource = {
  source: "openpi",
  scope: "user" as const,
  origin: "package" as const,
  baseDir: "/packages/openpi",
};

test("global discovery never projects active-workspace or temporary resources and diagnostics", () => {
  const sources = [
    { ...packageSource, source: "private-project", scope: "project" as const },
    { ...packageSource, source: "temporary", scope: "temporary" as const },
    packageSource,
  ];
  const catalog = projectGlobalSettingsResources(
    {
      getExtensions: () => ({
        extensions: sources.map((sourceInfo) => ({
          sourceInfo,
          path: sourceInfo.source,
          tools: new Map(),
          commands: new Map(),
        })),
        errors: [{ path: "private-project", error: "private-project" }],
      }),
      getSkills: () => ({
        skills: sources.map((sourceInfo) => ({
          sourceInfo,
          name: sourceInfo.source,
          filePath: sourceInfo.source,
          description: "",
          disableModelInvocation: false,
        })),
        diagnostics: ["private-project"],
      }),
      getPrompts: () => ({
        prompts: sources.map((sourceInfo) => ({
          sourceInfo,
          name: sourceInfo.source,
        })),
      }),
      getThemes: () => ({
        themes: sources.map((sourceInfo) => ({
          sourceInfo,
          name: sourceInfo.source,
        })),
      }),
    },
    { packages: [], errors: [] },
  );
  assert.deepEqual(catalog.totals, {
    extensions: 1,
    skills: 1,
    prompts: 1,
    themes: 1,
  });
  assert.deepEqual(
    catalog.skills.map((skill) => skill.scope),
    ["user"],
  );
  assert.deepEqual(
    catalog.plugins.map((plugin) => plugin.scope),
    ["user"],
  );
  assert.doesNotMatch(JSON.stringify(catalog), /private-project|temporary/u);
});

test("projects bounded Pi resources into the settings catalog", () => {
  const catalog = projectWebSettingsResources({
    getExtensions: () => ({
      extensions: [
        {
          path: "/packages/openpi/extensions/setup/index.ts",
          sourceInfo: packageSource,
          tools: new Map([["configure_my_pi_setup", {}]]),
          commands: new Map([["openpi-setup", {}]]),
        },
        {
          hidden: true,
          path: "/packages/openpi/extensions/hidden/index.ts",
          sourceInfo: packageSource,
          tools: new Map(),
          commands: new Map(),
        },
      ],
      errors: [new Error("fixture extension warning")],
    }),
    getSkills: () => ({
      skills: [
        {
          name: "subagents",
          description: "Delegate a bounded task.",
          filePath: "/packages/openpi/skills/subagents/SKILL.md",
          sourceInfo: packageSource,
          disableModelInvocation: false,
        },
      ],
      diagnostics: [],
    }),
    getPrompts: () => ({
      prompts: [{ name: "review", sourceInfo: packageSource }],
    }),
    getThemes: () => ({
      themes: [{ name: "openpi", sourceInfo: packageSource }],
    }),
  });

  assert.equal(catalog.skills.length, 1);
  assert.equal(catalog.skills[0]?.name, "subagents");
  assert.equal(catalog.plugins.length, 1);
  assert.deepEqual(catalog.plugins[0]?.extensions, [
    {
      name: "setup",
      path: "/packages/openpi/extensions/setup/index.ts",
      toolCount: 1,
      commandCount: 1,
    },
  ]);
  assert.deepEqual(catalog.plugins[0]?.prompts, ["review"]);
  assert.deepEqual(catalog.plugins[0]?.themes, ["openpi"]);
  assert.deepEqual(catalog.totals, {
    extensions: 1,
    skills: 1,
    prompts: 1,
    themes: 1,
  });
  assert.deepEqual(catalog.diagnostics, {
    extensionErrors: 1,
    skillErrors: 0,
  });
});

test("projects canonical Web appearance values without exposing the post-edit command", () => {
  const projection = projectWebSetupConfig(
    parseSetupConfig({
      ui: {
        webTheme: "pine",
        webAppearance: {
          palette: "rose",
          accent: "#123ABC",
          background: "",
          foreground: "#123456",
          font: "mono",
        },
        webChatWidth: 960,
        webChatFontSize: 16,
        webExpandThinking: true,
        webHiddenThinkingLevels: ["minimal", "xhigh"],
      },
      response: { verbosity: "high", reasoningSummary: "none" },
      postEdit: { command: "npm run format" },
    }),
  );

  assert.deepEqual(
    {
      webTheme: projection.ui.webTheme,
      webAppearance: projection.ui.webAppearance,
      webChatWidth: projection.ui.webChatWidth,
      webChatFontSize: projection.ui.webChatFontSize,
      webExpandThinking: projection.ui.webExpandThinking,
    },
    {
      webTheme: "pine",
      webAppearance: {
        palette: "rose",
        accent: "#123ABC",
        background: "",
        foreground: "#123456",
        font: "mono",
      },
      webChatWidth: 960,
      webChatFontSize: 16,
      webExpandThinking: true,
    },
  );
  assert.equal(projection.postEditConfigured, true);
  assert.equal("command" in projection, false);
  assert.deepEqual(projection.response, {
    verbosity: "high",
    reasoningSummary: "none",
  });
  assert.deepEqual(projection.ui.webHiddenThinkingLevels, ["minimal", "xhigh"]);
});

test("older configuration still projects a complete default Web appearance", () => {
  assert.deepEqual(
    projectWebSetupConfig(parseSetupConfig({ ui: { webTheme: "mist" } })).ui
      .webAppearance,
    {
      palette: "default",
      accent: "",
      background: "",
      foreground: "",
      font: "codex",
    },
  );
});
