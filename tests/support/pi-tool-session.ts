import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import {
  type ExtensionFactory,
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

export async function piSession(
  t: TestContext,
  extensions: ExtensionFactory[],
  tools?: string[],
  codeMode = false,
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-oc-session-"));
  const cwd = path.join(root, "work"),
    agentDir = path.join(root, "agent");
  fs.mkdirSync(cwd);
  fs.mkdirSync(agentDir);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const provider = fauxProvider({
    api: "oc-test",
    provider: "oc-host",
    models: [{ id: "fixture", name: "Fixture", reasoning: false }],
  });
  const settingsManager = SettingsManager.inMemory(
    {
      ...(codeMode && { codemode: { mode: "on" as const } }),
      retry: { enabled: false },
      compaction: { enabled: false },
    },
    { projectTrusted: true },
  );
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, "fixture-auth.json"),
    modelsPath: path.join(agentDir, "fixture-models.json"),
  });
  modelRuntime.registerNativeProvider(provider.provider);
  await modelRuntime.setRuntimeApiKey(provider.provider.id, "fixture");
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: codeMode
      ? [
          {
            name: "codemode",
            builtin: true,
            factory: createCodemodeExtension({ models: false }),
          },
          ...extensions,
        ]
      : extensions,
    noSkills: true,
    noPromptTemplates: true,
  });
  await resourceLoader.reload();
  const sessionManager = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: provider.getModel(),
    resourceLoader,
    settingsManager,
    sessionManager,
    tools,
  });
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: "print" });
  return { cwd, session, sessionManager, provider };
}
