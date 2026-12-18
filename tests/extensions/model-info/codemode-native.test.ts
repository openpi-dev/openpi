import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  fauxAssistantMessage,
  fauxProvider,
  getCurrentSystemPrompt,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import type { ExtensionError } from "@earendil-works/pi-coding-agent";
import modelInfoExtension from "../../../extensions/model-info/index.ts";
import { INDEPENDENT_ACCEPTANCE_CHECK_GUIDELINE } from "../../../extensions/model-info/soft-split-codemode.ts";

// Point OPENPI_TEST_PI_SDK at another installed pi-coding-agent/dist/index.js
// to exercise the same checkout against a second host without changing dependencies.
const sdk = process.env.OPENPI_TEST_PI_SDK;
const pi: typeof import("@earendil-works/pi-coding-agent") = await import(
  sdk ? pathToFileURL(sdk).href : "@earendil-works/pi-coding-agent"
);
const workspace = ["read", "grep", "find", "ls"];
const tools = [...workspace, "bash", "edit", "write", "codemode"];

for (const mode of ["on", "only"] as const) {
  test(`Pi Code Mode ${mode} preserves native declarations and acceptance guidance`, async (t) => {
    const cwd = await mkdtemp(path.join(tmpdir(), "openpi-codemode-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const agentDir = path.join(cwd, "agent");
    const settingsManager = pi.SettingsManager.inMemory({
      codemode: { mode },
      retry: { enabled: false },
    });
    const resourceLoader = new pi.DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noContextFiles: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [
        {
          name: "codemode",
          builtin: true,
          factory: pi.createCodemodeExtension({ models: false }),
        },
        modelInfoExtension,
      ],
    });
    await resourceLoader.reload();
    // Independent of OpenPI's detection: does this host install its own
    // Code Mode prompt handler, even when no extra namespaces are listed?
    const codemode = resourceLoader
      .getExtensions()
      .extensions.find((ext) => ext.tools.has("codemode"));
    assert.ok(codemode);
    const native = codemode.handlers.has("before_agent_start");
    const provider = fauxProvider();
    const modelRuntime = await pi.ModelRuntime.create({
      authPath: path.join(agentDir, "auth.json"),
      modelsPath: path.join(agentDir, "models.json"),
    });
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.setRuntimeApiKey(provider.provider.id, "fixture");
    const { session } = await pi.createAgentSession({
      cwd,
      agentDir,
      resourceLoader,
      settingsManager,
      modelRuntime,
      model: provider.getModel(),
      tools,
      sessionManager: pi.SessionManager.inMemory(cwd),
    });
    t.after(() => session.dispose());
    const errors: ExtensionError[] = [];
    await session.bindExtensions({
      mode: "print",
      onError: (e) => errors.push(e),
    });
    let prompt = "";
    let declared: string[] = [];
    provider.setResponses([
      (context) => {
        prompt = getCurrentSystemPrompt(context.messages) ?? "";
        declared = getCurrentTools(context.messages).map((tool) => tool.name);
        return fauxAssistantMessage("done");
      },
    ]);
    await session.prompt("Inspect this workspace.");
    assert.deepEqual(errors, []);
    assert.deepEqual(
      declared.sort(),
      mode === "only" ? ["codemode"] : [...tools].sort(),
    );
    t.diagnostic(
      `native=${native}, prompt=${prompt.length}, section=${prompt.includes("<codemode>")}`,
    );
    if (mode === "only" && native) assert.ok(prompt.includes("<codemode>"));
    assert.ok(prompt.includes(INDEPENDENT_ACCEPTANCE_CHECK_GUIDELINE));
    const split = mode === "on" && !native;
    assert.equal(prompt.includes("<codemode_tools>"), split);
    const direct = prompt.match(/<tools>([\s\S]*?)<\/tools>/)?.[1];
    assert.ok(direct);
    for (const name of workspace) {
      const snippet = session.getToolDefinition(name)?.promptSnippet;
      assert.ok(snippet);
      if (mode === "on") assert.equal(direct.includes(snippet), native, name);
      if (split) assert.ok(prompt.includes("### `" + name + "`"));
    }
  });
}
