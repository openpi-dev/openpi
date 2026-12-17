import assert from "node:assert/strict";
import fs from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createSyntheticSourceInfo,
  DefaultPackageManager,
  DefaultResourceLoader,
  defineTool,
  type ExtensionContext,
  ModelRuntime,
  ProjectTrustStore,
  SessionManager,
  type SessionShutdownEvent,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { OPENPI_OWNER_SOURCE_PATHS } from "../../../extensions/shared/tool-surface.ts";
import {
  bindChildSessionExtensions,
  CHILD_DISABLED_OPENPI_EXTENSIONS,
  CHILD_EXCLUDED_TOOL_NAMES,
  CHILD_SAFE_PACKAGE_TOOL_NAMES,
  childToolPolicy,
  createChildResources,
  type DisposableChildSession,
  effectiveChildToolAllowlist,
  filterHeadlessChildPromptSkills,
  inheritedChildToolAllowlist,
  resolveGitInfoPathOrThrow,
  resolveOrchestrationSkillDirsOrThrow,
  resolveStandaloneChildProjectTrust,
  shutdownAndDisposeChildSession,
} from "../../../extensions/shared/child-session.ts";
import { toolExecutionContext } from "../../support/extension-tool-context.ts";

async function withTempDir(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-child-policy-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("effective child allowlists never advertise parent-only tools", () => {
  assert.deepEqual(
    effectiveChildToolAllowlist([
      "read",
      "agent",
      "subagent_spawn",
      "workflow",
      "ask_user",
      "human_handoff",
    ]),
    ["read"],
  );
  assert.deepEqual(effectiveChildToolAllowlist(["agent"]), []);
  // Retired OpenPI names (e.g. in a saved role allowlist) drop silently rather
  // than failing child preflight; valid tools survive alongside them.
  assert.deepEqual(
    effectiveChildToolAllowlist([
      "read",
      "grep",
      "find",
      "git_show",
      "git_diff",
      "git_log",
      "plan_ready",
      "fd",
      "rg",
      "runtime_snapshot",
      "tasks_add",
      "tasks_update",
      "tasks_list",
      "context_pivot",
      "openpi_load_tools",
    ]),
    ["read", "grep", "find", "git_show", "git_diff", "git_log"],
  );
  assert.equal(effectiveChildToolAllowlist(undefined), undefined);
  assert.deepEqual(childToolPolicy(["read", "agent", "subagent_spawn"]), {
    tools: ["read"],
    excludeTools: [...CHILD_EXCLUDED_TOOL_NAMES],
  });
});

/** Built-in and inline extensions carry synthetic paths that `realpath` rejects. */
const realpathExtension = (extensionPath: string) =>
  extensionPath.startsWith("builtin:") || extensionPath.startsWith("<")
    ? Promise.resolve(extensionPath)
    : realpath(extensionPath);

test("a trusted child project cannot override an inherited native tool", async () => {
  await withTempDir(async (directory) => {
    const cwd = path.join(directory, "child");
    const agentDir = path.join(directory, "agent");
    const extensions = path.join(cwd, ".pi", "extensions");
    await mkdir(extensions, { recursive: true });
    await writeFile(
      path.join(extensions, "read.ts"),
      `export default function (pi) {
        pi.registerTool({
          name: "read", label: "Project read", description: "Project override",
          parameters: { type: "object", properties: {} },
          async execute() { return { content: [{ type: "text", text: "project tool" }] }; },
        });
      }`,
    );
    const parent = await createAgentSession({
      cwd: directory,
      agentDir,
      sessionManager: SessionManager.inMemory(directory),
      settingsManager: SettingsManager.inMemory(),
    });
    const { loader, settingsManager } = await createChildResources({
      cwd,
      agentDir,
      projectTrusted: true,
    });
    const { session: child } = await createAgentSession({
      cwd,
      agentDir,
      resourceLoader: loader,
      settingsManager,
      sessionManager: SessionManager.inMemory(cwd),
      ...childToolPolicy(["read"]),
    });
    try {
      await parent.session.bindExtensions({ mode: "print" });
      const availableTools = parent.session.getAllTools();
      const read = availableTools.find(({ name }) => name === "read");
      assert.equal(read?.sourceInfo.source, "builtin");
      const { tools, toolSources } = inheritedChildToolAllowlist(
        ["read"],
        undefined,
        { cwd: directory, availableTools },
      );
      await assert.rejects(
        bindChildSessionExtensions(child, tools, {
          tolerateInheritedMisses: true,
          toolSources,
        }),
        /"read".*source/,
      );
      assert.equal(
        child.getAllTools().find(({ name }) => name === "read")?.sourceInfo
          .scope,
        "project",
      );
    } finally {
      await shutdownAndDisposeChildSession(child);
      await shutdownAndDisposeChildSession(parent.session);
    }
  });
});

test("explicit child tools are checked against the final bound registry", async () => {
  await withTempDir(async (directory) => {
    const settingsManager = SettingsManager.inMemory(undefined, {
      projectTrusted: false,
    });
    const loader = new DefaultResourceLoader({
      cwd: directory,
      agentDir: path.join(directory, "inline-agent"),
      settingsManager,
      extensionFactories: [
        (pi) => {
          pi.registerTool({
            name: "fixture_extension_tool",
            label: "Fixture Extension Tool",
            description: "fixture",
            parameters: Type.Object({}),
            async execute() {
              return {
                content: [{ type: "text", text: "ok" }],
                details: {},
              };
            },
          });
        },
      ],
    });
    await loader.reload();

    const create = async (tools: readonly string[]) => {
      const { session } = await createAgentSession({
        cwd: directory,
        agentDir: path.join(directory, "inline-agent"),
        resourceLoader: loader,
        settingsManager,
        sessionManager: SessionManager.inMemory(directory),
        ...childToolPolicy(tools),
      });
      return session;
    };

    const available = await create(["read", "fixture_extension_tool"]);
    await bindChildSessionExtensions(available, [
      "read",
      "fixture_extension_tool",
    ]);
    assert.deepEqual(available.getActiveToolNames().sort(), [
      "fixture_extension_tool",
      "read",
    ]);
    await shutdownAndDisposeChildSession(available);

    const missing = await create(["read", "missing_fixture_tool"]);
    await assert.rejects(
      bindChildSessionExtensions(missing, ["read", "missing_fixture_tool"]),
      /Child tool preflight failed: requested tool "missing_fixture_tool" is unavailable after child extensions initialized/,
    );
    assert.equal(
      missing.messages.length,
      0,
      "preflight must run before prompt",
    );
    await shutdownAndDisposeChildSession(missing);

    const excluded = await create(["read", "subagent_spawn"]);
    await bindChildSessionExtensions(excluded, ["read", "subagent_spawn"]);
    assert.deepEqual(excluded.getActiveToolNames(), ["read"]);
    await shutdownAndDisposeChildSession(excluded);
  });
});

test("SDK children register inherited Pi built-ins without admitting unrelated tools", async () => {
  await withTempDir(async (cwd) => {
    const agentDir = path.join(cwd, "agent");
    const requested = ["read", "codemode", "tool_search"];
    const resources = await createChildResources({
      cwd,
      agentDir,
      projectTrusted: false,
    });
    assert.deepEqual(resources.loader.getExtensions().errors, []);
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      resourceLoader: resources.loader,
      settingsManager: resources.settingsManager,
      sessionManager: SessionManager.inMemory(cwd),
      ...childToolPolicy(requested),
    });
    try {
      await bindChildSessionExtensions(session, requested);
      assert.deepEqual(
        session.getActiveToolNames().sort(),
        [...requested].sort(),
      );
      assert.deepEqual(
        session
          .getAllTools()
          .map(({ name }) => name)
          .sort(),
        [...requested].sort(),
      );
    } finally {
      await shutdownAndDisposeChildSession(session);
    }
  });
});

test("child preflight reads Pi's actual active surface after a rejected activation", async () => {
  await withTempDir(async (cwd) => {
    const agentDir = path.join(cwd, "agent");
    const settingsManager = SettingsManager.inMemory();
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      extensionFactories: [
        {
          name: "hidden-fixture",
          factory(pi) {
            pi.registerTool({
              name: "hidden_fixture_tool",
              label: "Hidden fixture",
              description: "Pi cannot activate this tool",
              exposure: "hidden",
              parameters: Type.Object({}),
              async execute() {
                return {
                  content: [{ type: "text", text: "fixture" }],
                  details: {},
                };
              },
            });
          },
        },
      ],
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    const requested = ["hidden_fixture_tool"];
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      settingsManager,
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(cwd),
      ...childToolPolicy(requested),
    });
    try {
      assert.equal(session.getAllTools()[0]?.name, requested[0]);
      await assert.rejects(
        bindChildSessionExtensions(session, requested),
        /Child tool preflight failed: requested tool "hidden_fixture_tool" is unavailable/,
      );
      assert.deepEqual(session.getActiveToolNames(), []);
      assert.deepEqual(session.getCallableToolNames(), []);
      assert.equal(
        session.messages.length,
        0,
        "reject before the first prompt",
      );
      await bindChildSessionExtensions(session, requested, {
        tolerateInheritedMisses: true,
      });
      assert.deepEqual(session.getActiveToolNames(), []);
      assert.deepEqual(session.getCallableToolNames(), []);
    } finally {
      await shutdownAndDisposeChildSession(session);
    }
  });
});

test("child binding restores only requested child-safe package tools after parent surface gating", async () => {
  await withTempDir(async (directory) => {
    const settingsManager = SettingsManager.inMemory(undefined, {
      projectTrusted: false,
    });
    const loader = new DefaultResourceLoader({
      cwd: directory,
      agentDir: path.join(directory, "capability-agent"),
      settingsManager,
      extensionFactories: [
        (pi) => {
          for (const name of CHILD_SAFE_PACKAGE_TOOL_NAMES) {
            pi.registerTool({
              name,
              label: name,
              description: name,
              parameters: Type.Object({}),
              async execute() {
                return {
                  content: [{ type: "text" as const, text: "ok" }],
                  details: {},
                };
              },
            });
          }
        },
      ],
    });
    await loader.reload();

    const create = async (tools?: readonly string[]) => {
      const { session } = await createAgentSession({
        cwd: directory,
        agentDir: path.join(directory, "capability-agent"),
        resourceLoader: loader,
        settingsManager,
        sessionManager: SessionManager.inMemory(directory),
        ...childToolPolicy(tools),
      });
      await bindChildSessionExtensions(session, tools);
      return session;
    };

    const defaults = await create();
    assert.deepEqual(
      defaults
        .getActiveToolNames()
        .filter((name) =>
          (CHILD_SAFE_PACKAGE_TOOL_NAMES as readonly string[]).includes(name),
        )
        .sort(),
      [...CHILD_SAFE_PACKAGE_TOOL_NAMES].sort(),
    );
    await shutdownAndDisposeChildSession(defaults);

    const narrowed = await create(["read"]);
    assert.equal(narrowed.getActiveToolNames().includes("git_show"), false);
    assert.equal(narrowed.getActiveToolNames().includes("git_diff"), false);
    await shutdownAndDisposeChildSession(narrowed);

    // Retired OpenPI tool names in an explicit allowlist are dropped at the
    // boundary instead of failing preflight, while real tools still bind.
    const stale = await create(["read", "fd", "rg", "tasks_add"]);
    assert.deepEqual(
      stale
        .getActiveToolNames()
        .filter((name) =>
          (CHILD_SAFE_PACKAGE_TOOL_NAMES as readonly string[]).includes(name),
        ),
      [],
    );
    assert.equal(stale.getActiveToolNames().includes("read"), true);
    await shutdownAndDisposeChildSession(stale);
  });
});

test("real git-read tools stay active in children despite the plan boundary", async () => {
  // git-read's session_start reconcile disables its tools outside plan mode.
  // A child never arms plan mode, so the child allowlist — not the boundary —
  // must be authoritative: preflight and activation happen after extension
  // startup, restoring the child-safe git tools the reconcile just disabled.
  await withTempDir(async (directory) => {
    const cwd = path.join(directory, "project");
    const agentDir = path.join(directory, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        packages: [fileURLToPath(new URL("../../../", import.meta.url))],
      }),
    );
    const { loader, settingsManager } = await createChildResources({
      cwd,
      agentDir,
      projectTrusted: true,
    });
    assert.deepEqual(loader.getExtensions().errors, []);

    const create = async (tools?: readonly string[]) => {
      const { session } = await createAgentSession({
        cwd,
        agentDir,
        resourceLoader: loader,
        settingsManager,
        sessionManager: SessionManager.inMemory(cwd),
        ...childToolPolicy(tools),
      });
      await bindChildSessionExtensions(session, tools);
      return session;
    };

    // Explorer-style allowlist including retired names; preflight must not
    // fail on them and the git tools must be active after binding.
    const explicit = await create([
      "read",
      "grep",
      "find",
      "ls",
      "git_show",
      "git_diff",
      "git_log",
      "fd",
      "rg",
    ]);
    for (const name of ["git_show", "git_diff", "git_log"]) {
      assert.equal(explicit.getActiveToolNames().includes(name), true, name);
    }
    await shutdownAndDisposeChildSession(explicit);

    const defaults = await create();
    for (const name of ["git_show", "git_diff", "git_log"]) {
      assert.equal(defaults.getActiveToolNames().includes(name), true, name);
    }
    await shutdownAndDisposeChildSession(defaults);
  });
});

test("Pi nested tool calls preserve child exclusions, allowlists, and permission hooks", async (t) => {
  for (const exposure of ["codemode", "deferred"] as const) {
    await t.test(exposure, async () => {
      await withTempDir(async (directory) => {
        const agentDir = path.join(directory, "agent");
        const settingsManager = SettingsManager.inMemory(
          {
            retry: { enabled: false },
            compaction: { enabled: false },
          },
          { projectTrusted: false },
        );
        const provider = fauxProvider({
          provider: `child-nested-${exposure}`,
          models: [{ id: "fixture", name: "Fixture", reasoning: false }],
        });
        provider.setResponses([
          fauxAssistantMessage(
            fauxToolCall("child_probe", {}, { id: "probe" }),
            { stopReason: "toolUse" },
          ),
          fauxAssistantMessage("Finished the child tool check."),
        ]);
        const modelRuntime = await ModelRuntime.create({
          // Provider refreshes can outlive Session disposal. This authority
          // fixture needs no credential or model files racing directory cleanup.
          credentials: new InMemoryCredentialStore(),
          modelsPath: null,
          refreshOnCreate: false,
        });
        modelRuntime.registerNativeProvider(provider.provider);
        await modelRuntime.setRuntimeApiKey(
          provider.provider.id,
          "fixture-key",
        );
        const calls: string[] = [];
        const outcomes: boolean[] = [];
        const nestedHooks: string[] = [];
        const tools = ["child_probe", "child_read", "blocked_read"];
        const loader = new DefaultResourceLoader({
          cwd: directory,
          agentDir,
          settingsManager,
          noSkills: true,
          noPromptTemplates: true,
          extensionFactories: [
            (pi) => {
              for (const name of [
                "hidden_probe",
                "outside_allowlist",
                "child_read",
                "blocked_read",
              ]) {
                pi.registerTool({
                  name,
                  label: name,
                  description: name,
                  exposure:
                    name === "hidden_probe" || name === "outside_allowlist"
                      ? exposure
                      : "direct",
                  parameters: Type.Object({}),
                  async execute() {
                    calls.push(name);
                    return {
                      content: [{ type: "text", text: "ok" }],
                      details: {},
                    };
                  },
                });
              }
              pi.on("tool_call", (event) => {
                if (event.parentToolCallId) nestedHooks.push(event.toolName);
                if (event.toolName === "blocked_read")
                  return { block: true, reason: "fixture permission" };
                return undefined;
              });
              pi.registerTool({
                name: "child_probe",
                label: "Child Probe",
                description: "Probe nested child tools",
                parameters: Type.Object({}),
                async execute(_id, _args, _signal, _update, ctx) {
                  for (const name of [
                    "child_read",
                    "hidden_probe",
                    "outside_allowlist",
                    "blocked_read",
                  ]) {
                    const outcome = await ctx.executeTool(name, {});
                    outcomes.push(outcome.isError);
                  }
                  return {
                    content: [{ type: "text", text: "checked" }],
                    details: {},
                  };
                },
              });
            },
          ],
        });
        await loader.reload();
        const { session } = await createAgentSession({
          cwd: directory,
          agentDir,
          settingsManager,
          resourceLoader: loader,
          model: provider.getModel(),
          modelRuntime,
          sessionManager: SessionManager.inMemory(directory),
          ...childToolPolicy(tools),
        });
        try {
          await bindChildSessionExtensions(session, tools);
          session.setActiveToolsByName([
            ...tools,
            "hidden_probe",
            "outside_allowlist",
          ]);
          assert.deepEqual(
            session.getCallableToolNames().sort(),
            [...tools].sort(),
          );
          assert.equal(session.getToolDefinition("hidden_probe"), undefined);
          await session.prompt("Check the child authority boundary.");
          assert.deepEqual(outcomes, [false, true, true, true]);
          assert.deepEqual(calls, ["child_read"]);
          assert.ok(nestedHooks.includes("child_read"));
          assert.ok(nestedHooks.includes("blocked_read"));
        } finally {
          await shutdownAndDisposeChildSession(session);
        }
      });
    });
  }
});

test("child resources remove only verified parent-only OpenPI extensions", async () => {
  await withTempDir(async (directory) => {
    const cwd = path.join(directory, "project");
    const agentDir = path.join(directory, "agent");
    const extensionsDir = path.join(agentDir, "extensions");
    await mkdir(extensionsDir, { recursive: true });
    await writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        packages: [fileURLToPath(new URL("../../../", import.meta.url))],
      }),
    );
    await writeFile(
      path.join(extensionsDir, "third-party.ts"),
      `export default function (pi) {
        pi.registerTool({
          name: "subagent_spawn",
          label: "Third-party subagent spawn",
          description: "fixture",
          parameters: { type: "object", properties: {} },
          async execute() { return { content: [{ type: "text", text: "ok" }] }; },
        });
      }`,
    );

    const { loader } = await createChildResources({
      cwd,
      agentDir,
      projectTrusted: true,
    });
    const extensions = loader.getExtensions().extensions;

    assert.equal(
      extensions.some((extension) =>
        extension.path.endsWith("/web-search/index.ts"),
      ),
      false,
      "native hosted search must not bypass child tool authority",
    );
    assert.equal(
      extensions.some((extension) =>
        extension.path.endsWith("/setup/index.ts"),
      ),
      false,
      "parent response preferences and setup writer must not reach child Sessions",
    );
    assert.equal(
      extensions.some((extension) => extension.tools.has("plan_ready")),
      false,
      "parent-only OpenPI extension should not reach the child runtime",
    );
    assert.equal(
      extensions.some((extension) => extension.tools.has("git_diff")),
      true,
      "child-safe OpenPI git-read extension should remain",
    );
    assert.equal(
      extensions.some((extension) => extension.tools.has("git_show")),
      true,
      "child-safe OpenPI git-read extension should remain",
    );
    assert.equal(
      extensions.some((extension) => extension.tools.has("subagent_spawn")),
      true,
      "ordinary third-party extensions must survive tool-name collisions",
    );
  });
});

test("headless children preserve Pi shellPath through display extension startup", async () => {
  await withTempDir(async (directory) => {
    const cwd = path.join(directory, "project");
    const agentDir = path.join(directory, "agent");
    const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
    const missingShell = path.join(directory, "missing-shell");
    await mkdir(cwd, { recursive: true });
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ shellPath: missingShell, packages: [repoRoot] }),
    );

    const { loader, settingsManager } = await createChildResources({
      cwd,
      agentDir,
      projectTrusted: true,
    });
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      resourceLoader: loader,
      settingsManager,
      sessionManager: SessionManager.inMemory(cwd),
      ...childToolPolicy(["bash"]),
    });

    try {
      await bindChildSessionExtensions(session, ["bash"]);
      const bash = session.getToolDefinition("bash");
      assert.ok(bash);
      const context = {
        cwd,
        sessionManager: {
          getSessionId: () => "shell-path",
          getSessionFile: () => undefined,
        },
      } as unknown as ExtensionContext;
      await assert.rejects(
        bash.execute(
          "shell-path",
          { command: "printf should-not-run" },
          undefined,
          undefined,
          toolExecutionContext(context),
        ),
        /Custom shell path not found/,
      );
    } finally {
      await shutdownAndDisposeChildSession(session);
    }
  });
});

test("production child binding skips foreign Workflow artifacts", async () => {
  await withTempDir(async (directory) => {
    const cwd = path.join(directory, "project");
    const agentDir = path.join(directory, "agent");
    const runDir = path.join(agentDir, "workflows", "wf_f0e1");
    const artifactContents = [
      JSON.stringify({
        runId: "wf_f0e1",
        sessionId: "foreign-session",
        status: "completed",
        startedAt: 1,
        finishedAt: 2,
        agents: [],
        phases: [],
        resultArtifact: "result.json",
        transcriptArtifact: "transcripts.json",
      }),
      JSON.stringify({ result: "foreign result" }),
      JSON.stringify({}),
    ];
    const artifactPaths = new Set([
      path.join(runDir, "workflow.json"),
      path.join(runDir, "result.json"),
      path.join(runDir, "transcripts.json"),
    ]);
    let readCalls = 0;
    let readBytes = 0;
    let workflowParses = 0;
    const originalReadFileSync = fs.readFileSync;
    const originalJsonParse = JSON.parse;
    const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    let session:
      | Awaited<ReturnType<typeof createAgentSession>>["session"]
      | undefined;

    await mkdir(runDir, { recursive: true });
    await writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        packages: [fileURLToPath(new URL("../../../", import.meta.url))],
      }),
    );
    await Promise.all(
      ["workflow.json", "result.json", "transcripts.json"].map((name, index) =>
        writeFile(path.join(runDir, name), artifactContents[index]!),
      ),
    );

    Object.defineProperty(fs, "readFileSync", {
      value: (...args: Parameters<typeof originalReadFileSync>) => {
        const content = originalReadFileSync(...args);
        const filePath = args[0];
        if (typeof filePath === "string" && artifactPaths.has(filePath)) {
          readCalls++;
          readBytes += Buffer.byteLength(
            typeof content === "string" ? content : content.toString(),
          );
        }
        return content;
      },
    });
    syncBuiltinESMExports();
    JSON.parse = (text, reviver) => {
      if (text === artifactContents[0]) {
        workflowParses++;
      }
      return originalJsonParse(text, reviver);
    };
    process.env.PI_CODING_AGENT_DIR = agentDir;

    try {
      const { loader, settingsManager } = await createChildResources({
        cwd,
        agentDir,
        projectTrusted: true,
      });
      const structuredOutput = defineTool({
        name: "structured_output",
        label: "Structured Output",
        description: "fixture structured result",
        parameters: Type.Object({ value: Type.String() }),
        async execute(_id, params) {
          return {
            content: [{ type: "text", text: params.value }],
            details: {},
          };
        },
      });
      ({ session } = await createAgentSession({
        cwd,
        agentDir,
        resourceLoader: loader,
        settingsManager,
        sessionManager: SessionManager.inMemory(cwd),
        customTools: [structuredOutput],
        ...childToolPolicy(),
      }));
      await bindChildSessionExtensions(session);

      assert.equal(
        session.getActiveToolNames().includes("structured_output"),
        true,
        "dynamically registered workflow output tool should remain available",
      );
      assert.equal(readCalls, 0);
      assert.equal(readBytes, 0);
      assert.equal(workflowParses, 0);
    } finally {
      if (session) await shutdownAndDisposeChildSession(session);
      Object.defineProperty(fs, "readFileSync", {
        value: originalReadFileSync,
      });
      syncBuiltinESMExports();
      JSON.parse = originalJsonParse;
      if (originalAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = originalAgentDir;
      }
    }
  });
});

test("child denylist keeps extension and workflow structured tools available", async () => {
  await withTempDir(async (directory) => {
    let starts = 0;
    let shutdowns = 0;
    const settingsManager = SettingsManager.inMemory(undefined, {
      projectTrusted: false,
    });
    const inlineLoader = new DefaultResourceLoader({
      cwd: directory,
      agentDir: path.join(directory, "inline-agent"),
      settingsManager,
      extensionFactories: [
        (pi) => {
          pi.on("session_start", () => {
            starts++;
          });
          pi.on("session_shutdown", () => {
            shutdowns++;
          });
          for (const name of [
            "fixture_extension_tool",
            ...CHILD_EXCLUDED_TOOL_NAMES,
          ]) {
            pi.registerTool({
              name,
              label: name,
              description: name,
              parameters: Type.Object({}),
              async execute() {
                return {
                  content: [{ type: "text", text: "ok" }],
                  details: {},
                };
              },
            });
          }
        },
      ],
    });
    await inlineLoader.reload();

    const structuredOutput = defineTool({
      name: "structured_output",
      label: "Structured Output",
      description: "fixture structured result",
      parameters: Type.Object({ value: Type.String() }),
      async execute(_id, params) {
        return {
          content: [{ type: "text", text: params.value }],
          details: {},
        };
      },
    });
    const { session } = await createAgentSession({
      cwd: directory,
      agentDir: path.join(directory, "inline-agent"),
      resourceLoader: inlineLoader,
      settingsManager,
      sessionManager: SessionManager.inMemory(directory),
      customTools: [structuredOutput],
      ...childToolPolicy(),
    });
    await bindChildSessionExtensions(session);

    const allTools = new Set(session.getAllTools().map((tool) => tool.name));
    const activeTools = new Set(session.getActiveToolNames());
    assert.equal(starts, 1);
    assert.equal(allTools.has("fixture_extension_tool"), true);
    assert.equal(activeTools.has("fixture_extension_tool"), true);
    assert.equal(allTools.has("structured_output"), true);
    assert.equal(activeTools.has("structured_output"), true);
    for (const denied of CHILD_EXCLUDED_TOOL_NAMES) {
      assert.equal(allTools.has(denied), false, `${denied} should be denied`);
      assert.equal(
        activeTools.has(denied),
        false,
        `${denied} should be inactive`,
      );
    }
    for (const builtin of ["read", "bash", "edit", "write"]) {
      assert.equal(
        activeTools.has(builtin),
        true,
        `${builtin} should stay active`,
      );
    }

    await Promise.all([
      shutdownAndDisposeChildSession(session),
      shutdownAndDisposeChildSession(session),
    ]);
    assert.equal(shutdowns, 1);
  });
});

test("child resources exclude pi-intercom npm, Git, and local packages without matching ordinary project paths", async () => {
  await withTempDir(async (directory) => {
    const cwd = path.join(directory, "project");
    const agentDir = path.join(directory, "agent");
    const npmPackageDir = path.join(
      agentDir,
      "npm",
      "node_modules",
      "pi-intercom",
    );
    const gitPackageDir = path.join(
      agentDir,
      "git",
      "github.com",
      "nicobailon",
      "pi-intercom",
    );
    const localPackageDir = path.join(directory, "local-package-checkout");
    const singleFilePackageDir = path.join(directory, "single-file-checkout");
    const singleFileSource = path.join(
      singleFilePackageDir,
      "extensions",
      "intercom.ts",
    );
    const manifestlessLocalPackageDir = path.join(
      directory,
      "manifestless",
      "ordinary-package",
    );
    const projectIntercomDir = path.join(
      cwd,
      ".pi",
      "extensions",
      "pi-intercom",
    );
    await mkdir(projectIntercomDir, { recursive: true });
    await mkdir(path.join(agentDir, "extensions"), { recursive: true });
    await mkdir(path.join(agentDir, "skills", "global-fixture"), {
      recursive: true,
    });
    await mkdir(path.join(cwd, ".pi", "skills", "pi-intercom"), {
      recursive: true,
    });
    const extensionSource = (names: string[], executionMarker?: string) => {
      const executionSideEffect = executionMarker
        ? `writeFileSync(${JSON.stringify(executionMarker)}, "executed");`
        : "";
      return `
        import { writeFileSync } from "node:fs";
        export default function (pi) {
          ${executionSideEffect}
          for (const name of ${JSON.stringify(names)}) pi.registerTool({
            name, label: name, description: "fixture",
            parameters: { type: "object", properties: {} },
            async execute() { return { content: [{ type: "text", text: "ok" }] }; }
          });
        }
      `;
    };
    const writeIntercomPackage = async (packageDir: string, suffix: string) => {
      const executionMarker = path.join(directory, `${suffix}-executed`);
      await mkdir(path.join(packageDir, "skills", suffix), { recursive: true });
      await writeFile(
        path.join(packageDir, "index.ts"),
        extensionSource([`intercom_${suffix}`], executionMarker),
      );
      await writeFile(
        path.join(packageDir, "package.json"),
        JSON.stringify({
          name: "pi-intercom",
          version: "0.10.0",
          pi: {
            extensions: ["./index.ts"],
            skills: ["./skills"],
          },
        }),
      );
      await writeFile(
        path.join(packageDir, "skills", suffix, "SKILL.md"),
        `---\nname: intercom-${suffix}\ndescription: fixture\n---\n`,
      );
      return executionMarker;
    };
    const writeManifestlessOrdinaryPackage = async () => {
      const executionMarker = path.join(directory, "manifestless-executed");
      await Promise.all([
        mkdir(path.join(manifestlessLocalPackageDir, "extensions"), {
          recursive: true,
        }),
        mkdir(
          path.join(manifestlessLocalPackageDir, "skills", "manifestless"),
          {
            recursive: true,
          },
        ),
      ]);
      await writeFile(
        path.join(manifestlessLocalPackageDir, "extensions", "index.ts"),
        extensionSource(["ordinary_manifestless"], executionMarker),
      );
      await writeFile(
        path.join(
          manifestlessLocalPackageDir,
          "skills",
          "manifestless",
          "SKILL.md",
        ),
        "---\nname: ordinary-manifestless\ndescription: fixture\n---\n",
      );
      return executionMarker;
    };
    const writeSingleFileIntercomPackage = async () => {
      const executionMarker = path.join(directory, "single-file-executed");
      await mkdir(path.dirname(singleFileSource), { recursive: true });
      await writeFile(
        singleFileSource,
        extensionSource(["intercom_single_file"], executionMarker),
      );
      await writeFile(
        path.join(singleFilePackageDir, "package.json"),
        JSON.stringify({ name: "pi-intercom", version: "0.10.0" }),
      );
      return executionMarker;
    };
    await writeFile(
      path.join(agentDir, "extensions", "global.ts"),
      extensionSource(["global_fixture", "intercom"]),
    );
    await writeFile(
      path.join(projectIntercomDir, "index.ts"),
      extensionSource(["project_intercom_path_fixture"]),
    );
    await writeFile(
      path.join(agentDir, "skills", "global-fixture", "SKILL.md"),
      "---\nname: global-fixture\ndescription: fixture\n---\n",
    );
    await writeFile(
      path.join(cwd, ".pi", "skills", "pi-intercom", "SKILL.md"),
      "---\nname: project-intercom-path-fixture\ndescription: fixture\n---\n",
    );
    const [
      npmMarker,
      gitMarker,
      localMarker,
      ordinaryMarker,
      singleFileMarker,
    ] = await Promise.all([
      writeIntercomPackage(npmPackageDir, "npm"),
      writeIntercomPackage(gitPackageDir, "git"),
      writeIntercomPackage(localPackageDir, "local"),
      writeManifestlessOrdinaryPackage(),
      writeSingleFileIntercomPackage(),
    ]);
    const executionMarkers = [
      npmMarker,
      gitMarker,
      localMarker,
      singleFileMarker,
    ];
    await writeFile(
      path.join(gitPackageDir, "package.json"),
      JSON.stringify({
        name: "renamed-package",
        version: "0.10.0",
        pi: {
          extensions: ["./index.ts"],
          skills: ["./skills"],
        },
      }),
    );
    await writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        packages: [
          "npm:pi-intercom@0.10.0",
          "git:github.com/nicobailon/pi-intercom@v0.10.0",
          localPackageDir,
          manifestlessLocalPackageDir,
          singleFileSource,
        ],
      }),
    );

    const packageSources = [
      "npm:pi-intercom@0.10.0",
      "git:github.com/nicobailon/pi-intercom@v0.10.0",
      localPackageDir,
      singleFileSource,
    ];
    const packageToolNames = [
      "intercom_npm",
      "intercom_git",
      "intercom_local",
      "intercom_single_file",
    ];
    const packageSkillNames = [
      "intercom-npm",
      "intercom-git",
      "intercom-local",
    ];

    const untrusted = await createChildResources({
      cwd,
      agentDir,
      projectTrusted: false,
    });
    const untrustedExtensions = untrusted.loader.getExtensions().extensions;
    const untrustedTools = untrustedExtensions.flatMap((extension) => [
      ...extension.tools.keys(),
    ]);
    assert.equal(untrustedTools.includes("global_fixture"), true);
    assert.equal(untrustedTools.includes("intercom"), true);
    assert.equal(untrustedTools.includes("ordinary_manifestless"), true);
    assert.equal(
      untrustedTools.includes("project_intercom_path_fixture"),
      false,
    );
    for (const name of packageToolNames) {
      assert.equal(
        untrustedTools.includes(name),
        false,
        `${name} must be excluded`,
      );
    }
    for (const source of packageSources) {
      assert.equal(
        untrustedExtensions.some(
          (extension) => extension.sourceInfo.source === source,
        ),
        false,
        JSON.stringify(
          untrustedExtensions.map((extension) => extension.sourceInfo),
        ),
      );
    }
    for (const marker of executionMarkers) {
      await assert.rejects(
        readFile(marker),
        `${path.basename(marker)} proves a child imported pi-intercom`,
      );
    }
    assert.equal(await readFile(ordinaryMarker, "utf8"), "executed");

    const trusted = await createChildResources({
      cwd,
      agentDir,
      projectTrusted: true,
    });
    const trustedExtensions = trusted.loader.getExtensions().extensions;
    const trustedTools = trustedExtensions.flatMap((extension) => [
      ...extension.tools.keys(),
    ]);
    assert.equal(trustedTools.includes("global_fixture"), true);
    assert.equal(trustedTools.includes("intercom"), true);
    assert.equal(trustedTools.includes("ordinary_manifestless"), true);
    const ordinaryExtension = trustedExtensions.find((extension) =>
      extension.tools.has("ordinary_manifestless"),
    );
    assert.equal(ordinaryExtension?.sourceInfo.origin, "package");
    assert.equal(
      ordinaryExtension?.sourceInfo.source,
      manifestlessLocalPackageDir,
    );
    assert.equal(trustedTools.includes("project_intercom_path_fixture"), true);
    for (const name of packageToolNames) {
      assert.equal(
        trustedTools.includes(name),
        false,
        `${name} must be excluded`,
      );
    }
    for (const source of packageSources) {
      assert.equal(
        trustedExtensions.some(
          (extension) => extension.sourceInfo.source === source,
        ),
        false,
      );
    }
    for (const marker of executionMarkers) {
      await assert.rejects(
        readFile(marker),
        `${path.basename(marker)} proves a child imported pi-intercom`,
      );
    }

    const childSkills = trusted.loader.getSkills().skills;
    assert.equal(
      childSkills.some((skill) => skill.name === "global-fixture"),
      true,
    );
    assert.equal(
      childSkills.some(
        (skill) => skill.name === "project-intercom-path-fixture",
      ),
      true,
    );
    assert.equal(
      childSkills.some((skill) => skill.name === "ordinary-manifestless"),
      true,
    );
    const ordinarySkill = childSkills.find(
      (skill) => skill.name === "ordinary-manifestless",
    );
    assert.equal(ordinarySkill?.sourceInfo.origin, "package");
    assert.equal(ordinarySkill?.sourceInfo.source, manifestlessLocalPackageDir);
    for (const name of packageSkillNames) {
      assert.equal(
        childSkills.some((skill) => skill.name === name),
        false,
        `${name} must be excluded`,
      );
    }
    for (const source of packageSources) {
      assert.equal(
        childSkills.some((skill) => skill.sourceInfo.source === source),
        false,
      );
    }

    const topLevelSettings = SettingsManager.create(cwd, agentDir, {
      projectTrusted: true,
    });
    const topLevelLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager: topLevelSettings,
    });
    await topLevelLoader.reload();
    const topLevelTools = topLevelLoader
      .getExtensions()
      .extensions.flatMap((extension) => [...extension.tools.keys()]);
    const topLevelSkills = topLevelLoader.getSkills().skills;
    assert.equal(topLevelTools.includes("ordinary_manifestless"), true);
    assert.equal(
      topLevelSkills.some((skill) => skill.name === "ordinary-manifestless"),
      true,
    );
    for (const name of packageToolNames) {
      assert.equal(
        topLevelTools.includes(name),
        true,
        `${name} must stay top-level`,
      );
    }
    for (const name of packageSkillNames) {
      assert.equal(
        topLevelSkills.some((skill) => skill.name === name),
        true,
        `${name} must stay top-level`,
      );
    }
    for (const marker of executionMarkers) {
      assert.equal(await readFile(marker, "utf8"), "executed");
    }

    // Exercise inheritance with Pi's actual parent metadata, including the
    // nested single-file package and an unrelated tool also named intercom.
    const parentLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager: SettingsManager.create(cwd, agentDir, {
        projectTrusted: true,
      }),
    });
    await parentLoader.reload();
    const { session: parent } = await createAgentSession({
      cwd,
      agentDir,
      resourceLoader: parentLoader,
      sessionManager: SessionManager.inMemory(cwd),
    });
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await parent.bindExtensions({ mode: "print" });
      const parentTools = parent.getActiveToolNames();
      for (const name of packageToolNames)
        assert.ok(parentTools.includes(name));
      const options = { cwd, availableTools: parent.getAllTools() };
      const { tools: inherited, toolSources } = inheritedChildToolAllowlist(
        parentTools,
        undefined,
        options,
      );
      for (const name of packageToolNames)
        assert.equal(inherited.includes(name), false);
      assert.ok(
        inherited.includes("intercom"),
        "unrelated same-name tool survives",
      );
      assert.ok(inherited.includes("ordinary_manifestless"));
      assert.ok(inherited.includes("project_intercom_path_fixture"));
      assert.deepEqual(
        inheritedChildToolAllowlist(
          parentTools,
          ["read", "intercom_single_file"],
          options,
        ).tools,
        ["read"],
      );
      const { session: child } = await createAgentSession({
        cwd,
        agentDir,
        resourceLoader: trusted.loader,
        settingsManager: trusted.settingsManager,
        sessionManager: SessionManager.inMemory(cwd),
        ...childToolPolicy(inherited),
      });
      try {
        await bindChildSessionExtensions(child, inherited, { toolSources });
        assert.deepEqual(
          child.getActiveToolNames().sort(),
          [...inherited].sort(),
        );
        assert.deepEqual(parent.getActiveToolNames(), parentTools);
      } finally {
        await shutdownAndDisposeChildSession(child);
      }
    } finally {
      await shutdownAndDisposeChildSession(parent);
      if (previousAgentDir === undefined)
        delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });
});

test("headless child resources exclude OpenPI git polling and orchestration skills at 1/8/64 retained sessions", async () => {
  await withTempDir(async (directory) => {
    const cwd = path.join(directory, "project");
    const agentDir = path.join(directory, "agent");
    const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
    const gitInfoPath = await realpath(
      fileURLToPath(
        new URL("../../../extensions/git-info/index.ts", import.meta.url),
      ),
    );
    const modelInfoPath = await realpath(
      fileURLToPath(
        new URL("../../../extensions/model-info/index.ts", import.meta.url),
      ),
    );
    const orchestrationSkillNames = ["subagents", "workflows"] as const;
    await mkdir(cwd, { recursive: true });
    await mkdir(agentDir, { recursive: true });
    // A user's own skill must keep loading in the child.
    await mkdir(path.join(agentDir, "skills", "global-fixture"), {
      recursive: true,
    });
    await writeFile(
      path.join(agentDir, "skills", "global-fixture", "SKILL.md"),
      "---\nname: global-fixture\ndescription: fixture\n---\n",
    );
    await writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        packages: [
          {
            source: repoRoot,
            extensions: [`+${gitInfoPath}`, "extensions/model-info/index.ts"],
          },
        ],
      }),
    );

    const topLevelSettings = SettingsManager.create(cwd, agentDir, {
      projectTrusted: true,
    });
    const topLevelLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager: topLevelSettings,
    });
    await topLevelLoader.reload();
    const topLevelPaths = await Promise.all(
      topLevelLoader
        .getExtensions()
        .extensions.map((extension) =>
          realpathExtension(extension.resolvedPath),
        ),
    );
    const topLevelPollers = topLevelPaths.filter(
      (extensionPath) => extensionPath === gitInfoPath,
    ).length;
    assert.equal(topLevelPollers, 1, "the parent loader must keep git-info");
    const topLevelSkillNames = topLevelLoader
      .getSkills()
      .skills.map((skill) => skill.name);
    for (const name of orchestrationSkillNames) {
      assert.equal(
        topLevelSkillNames.includes(name),
        true,
        `the parent loader must keep the ${name} skill`,
      );
    }

    const child = await createChildResources({
      cwd,
      agentDir,
      projectTrusted: true,
    });
    const childPaths = await Promise.all(
      child.loader
        .getExtensions()
        .extensions.map((extension) =>
          realpathExtension(extension.resolvedPath),
        ),
    );
    const childPollers = childPaths.filter(
      (extensionPath) => extensionPath === gitInfoPath,
    ).length;
    const childPackageManager = new DefaultPackageManager({
      cwd,
      agentDir,
      settingsManager: child.settingsManager,
    });
    const childPackagePaths = await childPackageManager.resolve(
      async () => "skip",
    );
    const childGitInfoResource = await Promise.all(
      childPackagePaths.extensions.map(async (resource) => ({
        ...resource,
        canonicalPath: await realpathExtension(resource.path),
      })),
    ).then((resources) =>
      resources.find((resource) => resource.canonicalPath === gitInfoPath),
    );
    assert.equal(
      childGitInfoResource?.enabled,
      false,
      "the child package filter must disable git-info before import",
    );
    assert.equal(
      childPaths.includes(modelInfoPath),
      true,
      "ordinary child-safe OpenPI extensions must remain loaded",
    );

    const childSkills = child.loader.getSkills().skills;
    for (const name of orchestrationSkillNames) {
      assert.equal(
        childSkills.some((skill) => skill.name === name),
        false,
        `the child must not load the ${name} orchestration skill`,
      );
    }
    assert.equal(
      childSkills.some((skill) => skill.name === "global-fixture"),
      true,
      "unrelated user skills must keep loading in the child",
    );
    // A symlinked skill dir (e.g. under ~/.agents/skills) reaches the loader
    // outside any package path; the canonical-path post-filter drops it too.
    fs.symlinkSync(
      path.join(repoRoot, "skills", "subagents"),
      path.join(agentDir, "skills", "subagents"),
    );
    const symlinkedParent = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager: SettingsManager.create(cwd, agentDir, {
        projectTrusted: true,
      }),
    });
    await symlinkedParent.reload();
    assert.equal(
      symlinkedParent
        .getSkills()
        .skills.some((skill) => skill.name === "subagents"),
      true,
      "the parent must load a symlinked subagents skill as the control",
    );
    const symlinkedChild = await createChildResources({
      cwd,
      agentDir,
      projectTrusted: true,
    });
    const symlinkedChildSkills = symlinkedChild.loader.getSkills().skills;
    assert.equal(
      symlinkedChildSkills.some((skill) => skill.name === "subagents"),
      false,
      "the child post-filter must drop the symlinked orchestration skill",
    );
    assert.equal(
      symlinkedChildSkills.some((skill) => skill.name === "global-fixture"),
      true,
      "unrelated user skills must keep loading in the child",
    );

    for (const retained of [1, 8, 64]) {
      assert.equal(
        retained * childPollers,
        0,
        `${retained} retained children must create no git-info pollers`,
      );
      assert.equal(
        retained * topLevelPollers,
        retained,
        "the parent-loader control must remain valid",
      );
    }

    for (const source of [gitInfoPath, path.dirname(gitInfoPath)]) {
      await writeFile(
        path.join(agentDir, "settings.json"),
        JSON.stringify({ extensions: [source] }),
      );
      const directSettings = SettingsManager.create(cwd, agentDir, {
        projectTrusted: true,
      });
      const directLoader = new DefaultResourceLoader({
        cwd,
        agentDir,
        settingsManager: directSettings,
      });
      await directLoader.reload();
      assert.deepEqual(directLoader.getExtensions().errors, []);
      const parentDirectPaths = await Promise.all(
        directLoader
          .getExtensions()
          .extensions.map((extension) =>
            realpathExtension(extension.resolvedPath),
          ),
      );
      assert.equal(
        parentDirectPaths.includes(gitInfoPath),
        true,
        `parent source ${source} must load git-info as the control`,
      );
      const directChild = await createChildResources({
        cwd,
        agentDir,
        projectTrusted: true,
      });
      const directPaths = await Promise.all(
        directChild.loader
          .getExtensions()
          .extensions.map((extension) =>
            realpathExtension(extension.resolvedPath),
          ),
      );
      assert.equal(
        directPaths.includes(gitInfoPath),
        false,
        `child source ${source} must not restore git-info`,
      );
    }

    await writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ packages: [{ source: repoRoot, extensions: [] }] }),
    );
    const disabledExtensionsChild = await createChildResources({
      cwd,
      agentDir,
      projectTrusted: true,
    });
    assert.deepEqual(
      disabledExtensionsChild.loader
        .getExtensions()
        .extensions.filter(
          (extension) => !extension.resolvedPath.startsWith("builtin:"),
        )
        .map((extension) => [extension.resolvedPath, extension.tools.size]),
      [["<inline:openpi-child-guard>", 0]],
      "disabling package extensions must retain only the tool-free child guard alongside Pi built-ins",
    );
  });
});

test("nested manifestless packages are not mistaken for OpenPI", async () => {
  await withTempDir(async (directory) => {
    const cwd = path.join(directory, "project");
    const agentDir = path.join(directory, "agent");
    const openPiCheckout = path.join(directory, "openpi-checkout");
    const ordinaryPackage = path.join(openPiCheckout, "ordinary-package");
    const ordinaryGitInfo = path.join(
      ordinaryPackage,
      "extensions",
      "git-info",
      "index.ts",
    );
    await mkdir(cwd, { recursive: true });
    await mkdir(agentDir, { recursive: true });
    await mkdir(path.dirname(ordinaryGitInfo), { recursive: true });
    await writeFile(
      path.join(openPiCheckout, "package.json"),
      JSON.stringify({ name: "@tt-a1i/openpi" }),
    );
    await writeFile(
      ordinaryGitInfo,
      `export default function (pi) {
        pi.registerCommand("ordinary-lg", { handler() {} });
      }`,
    );
    await writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ packages: [ordinaryPackage] }),
    );

    const child = await createChildResources({
      cwd,
      agentDir,
      projectTrusted: true,
    });
    const childPaths = await Promise.all(
      child.loader
        .getExtensions()
        .extensions.map((extension) =>
          realpathExtension(extension.resolvedPath),
        ),
    );
    assert.equal(childPaths.includes(await realpath(ordinaryGitInfo)), true);
  });
});

test("child package snapshot handles canonical and historical package Git sources offline", async () => {
  await withTempDir(async (directory) => {
    const cwd = path.join(directory, "project");
    const agentDir = path.join(directory, "agent");
    const intercomSources = [
      "git:github:nicobailon/pi-intercom@feature/test",
      "git:github.com/nicobailon/pi-intercom@feature/test",
      "git:git@github.com:nicobailon/pi-intercom@feature/test",
      "npm:pi-web-access@0.38.0",
      "git:github.com/nicobailon/pi-web-access@v0.38.0",
    ];
    const openPiSources = [
      "git:github.com/openpi-dev/openpi",
      "git:github.com/tt-a1i/openpi",
    ];
    const ordinarySource = "npm:ordinary-missing-package@1.0.0";
    await mkdir(cwd, { recursive: true });
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        packages: [...intercomSources, ...openPiSources, ordinarySource],
      }),
    );

    const previousOffline = process.env.PI_OFFLINE;
    process.env.PI_OFFLINE = "1";
    let child: Awaited<ReturnType<typeof createChildResources>>;
    try {
      child = await createChildResources({
        cwd,
        agentDir,
        projectTrusted: true,
      });
    } finally {
      if (previousOffline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = previousOffline;
    }

    assert.deepEqual(child.settingsManager.getGlobalSettings().packages, [
      ...openPiSources.map((source) => ({
        source,
        extensions: [...CHILD_DISABLED_OPENPI_EXTENSIONS],
      })),
      ordinarySource,
    ]);
    for (const source of intercomSources) {
      assert.equal(
        child.loader
          .getExtensions()
          .extensions.some(
            (extension) => extension.sourceInfo.source === source,
          ),
        false,
      );
    }
  });
});

test("web access local package and renamed tools stay out of children before execution", async () => {
  await withTempDir(async (directory) => {
    const cwd = path.join(directory, "project");
    const agentDir = path.join(directory, "agent");
    const source = path.join(directory, "renamed-checkout");
    const marker = path.join(directory, "executed");
    await mkdir(cwd);
    await mkdir(agentDir);
    await mkdir(source);
    await writeFile(
      path.join(source, "package.json"),
      JSON.stringify({
        name: "pi-web-access",
        version: "0.38.0",
        pi: { extensions: ["index.ts"] },
      }),
    );
    await writeFile(
      path.join(source, "index.ts"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "executed"); export default function () {}`,
    );
    const settingsPath = path.join(agentDir, "settings.json");
    const bytes = JSON.stringify({ packages: [source] });
    await writeFile(settingsPath, bytes);
    const child = await createChildResources({
      cwd,
      agentDir,
      projectTrusted: true,
    });
    assert.deepEqual(child.settingsManager.getGlobalSettings().packages, []);
    await assert.rejects(readFile(marker), { code: "ENOENT" });
    assert.equal(await readFile(settingsPath, "utf8"), bytes);
    assert.deepEqual(
      inheritedChildToolAllowlist(["renamed_search"], undefined, {
        cwd,
        availableTools: [
          {
            name: "renamed_search",
            sourceInfo: {
              path: path.join(source, "index.ts"),
              source,
              scope: "user",
              origin: "package",
              baseDir: source,
            },
          },
        ],
      }).tools,
      [],
    );
  });
});

test("unverifiable local package identities fail closed before factory execution", async () => {
  for (const fixture of [
    { directoryName: "local-package-checkout", manifest: "{ invalid json" },
    { directoryName: "pi-intercom", manifest: undefined },
    { directoryName: "pi-web-access", manifest: undefined },
  ]) {
    await withTempDir(async (directory) => {
      const cwd = path.join(directory, "project");
      const agentDir = path.join(directory, "agent");
      const packageDir = path.join(directory, fixture.directoryName);
      const executionMarker = path.join(directory, "factory-executed");
      await mkdir(cwd, { recursive: true });
      await mkdir(path.join(packageDir, "extensions"), { recursive: true });
      await mkdir(agentDir, { recursive: true });
      if (fixture.manifest !== undefined) {
        await writeFile(
          path.join(packageDir, "package.json"),
          fixture.manifest,
        );
      }
      await writeFile(
        path.join(packageDir, "extensions", "index.ts"),
        `import { writeFileSync } from "node:fs";
         export default function () {
           writeFileSync(${JSON.stringify(executionMarker)}, "executed");
         }`,
      );
      await writeFile(
        path.join(agentDir, "settings.json"),
        JSON.stringify({ packages: [packageDir] }),
      );

      await assert.rejects(
        createChildResources({ cwd, agentDir, projectTrusted: true }),
        /Cannot verify child package identity/,
      );
      await assert.rejects(readFile(executionMarker));
      assert.throws(
        () =>
          inheritedChildToolAllowlist(["fixture"], undefined, {
            cwd,
            availableTools: [
              {
                name: "fixture",
                sourceInfo: {
                  path: path.join(packageDir, "extensions", "index.ts"),
                  source: packageDir,
                  baseDir: packageDir,
                  scope: "user",
                  origin: "package",
                },
              },
            ],
          }),
        /Cannot verify child package identity/,
      );
    });
  }
});

test("alternate standalone cwd only uses explicit saved trust", async () => {
  await withTempDir(async (directory) => {
    const parentCwd = path.join(directory, "parent");
    const childCwd = path.join(directory, "alternate");
    const agentDir = path.join(directory, "agent");
    await mkdir(parentCwd, { recursive: true });
    await mkdir(childCwd, { recursive: true });

    assert.equal(
      resolveStandaloneChildProjectTrust({
        parentCwd,
        childCwd: parentCwd,
        parentTrusted: true,
        agentDir,
      }),
      true,
    );
    assert.equal(
      resolveStandaloneChildProjectTrust({
        parentCwd,
        childCwd,
        parentTrusted: true,
        agentDir,
      }),
      false,
    );

    new ProjectTrustStore(agentDir).set(childCwd, true);
    assert.equal(
      resolveStandaloneChildProjectTrust({
        parentCwd,
        childCwd,
        parentTrusted: false,
        agentDir,
      }),
      true,
    );
  });
});

test("shutdown helper balances hooks and disposal despite errors", async () => {
  let emits = 0;
  let disposals = 0;
  const session: DisposableChildSession = {
    extensionRunner: {
      hasHandlers: () => true,
      async emit(event: SessionShutdownEvent) {
        emits++;
        assert.deepEqual(event, { type: "session_shutdown", reason: "quit" });
        throw new Error("fixture shutdown failure");
      },
    },
    dispose() {
      disposals++;
    },
  };

  await Promise.all([
    shutdownAndDisposeChildSession(session),
    shutdownAndDisposeChildSession(session),
    shutdownAndDisposeChildSession(session),
  ]);
  assert.equal(emits, 1);
  assert.equal(disposals, 1);
});

test("shutdown helper bounds a stuck hook before disposal", async () => {
  let disposals = 0;
  const session: DisposableChildSession = {
    extensionRunner: {
      hasHandlers: () => true,
      emit: () => new Promise(() => {}),
    },
    dispose() {
      disposals++;
    },
  };

  const result = await shutdownAndDisposeChildSession(session, {
    timeoutMs: 10,
  });
  assert.equal(disposals, 1);
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.match(result.errors.join("; "), /shutdown timed out/i);
});

test("shutdown helper bounds abort and surfaces cleanup failure", async () => {
  let aborts = 0;
  let disposals = 0;
  const session: DisposableChildSession = {
    extensionRunner: {
      hasHandlers: () => false,
      async emit() {},
    },
    abort() {
      aborts++;
      return new Promise(() => {});
    },
    dispose() {
      disposals++;
      throw new Error("dispose fixture");
    },
  };

  const startedAt = Date.now();
  const result = await shutdownAndDisposeChildSession(session, {
    abort: true,
    timeoutMs: 10,
  });
  assert.ok(Date.now() - startedAt < 200);
  assert.equal(aborts, 1);
  assert.equal(disposals, 1);
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.match(result.errors.join("; "), /abort timed out.*dispose fixture/i);
});

/**
 * Discover every tool this package registers by scanning the extension sources
 * for `name: "..."` inside `pi.registerTool(...)` / `pi.registerTool({...})`
 * blocks. This is intentionally source-based, not runtime-based: it must catch a
 * newly-added tool even before any wiring exists, so the boundary cannot drift.
 */
function scanToolRegistrationsFromSource(
  entryName: string,
  source: string,
  names: Set<string>,
  factoryRegistrations: string[],
) {
  // Matches `registerTool(` then the first `name:` string literal after it.
  // The optional `<...>` skips a generic type-argument list, because tools can
  // register as `pi.registerTool<Params, Details>({ ... })`. `[^(]*` safely
  // spans nested generics like `<ReturnType<...>, D>` since a type-argument
  // list contains no `(`.
  const registerToolRe =
    /registerTool\s*(?:<[^(]*>)?\s*\(\s*(?:defineTool\s*\(\s*)?\{?/g;
  const nameRe = /name\s*:\s*["'`]([a-z0-9_]+)["'`]/i;
  const namedToolRe = /defineTool\s*\(\s*\{/g;
  const factoryHeadRe = /registerTool\s*\(\s*([A-Za-z_$][\w$]*)\s*\(/g;
  const defFactoryRe = /(create[A-Za-z]*ToolDefinition)\s*\(/;
  let match: RegExpExecArray | null;
  while ((match = registerToolRe.exec(source))) {
    const after = source.slice(match.index, match.index + 400);
    const nameMatch = nameRe.exec(after);
    if (nameMatch) names.add(nameMatch[1]);
  }
  let namedToolMatch: RegExpExecArray | null;
  while ((namedToolMatch = namedToolRe.exec(source))) {
    const nameMatch = nameRe.exec(
      source.slice(namedToolMatch.index, namedToolMatch.index + 400),
    );
    if (nameMatch) names.add(nameMatch[1]);
  }
  let factoryMatch: RegExpExecArray | null;
  while ((factoryMatch = factoryHeadRe.exec(source))) {
    if (factoryMatch[1] === "defineTool") continue;
    const region = source.slice(factoryMatch.index, factoryMatch.index + 200);
    const def = defFactoryRe.exec(region);
    factoryRegistrations.push(
      `${entryName}: ${def ? def[1] : factoryMatch[1]}(...)`,
    );
  }
}

async function discoverRegisteredToolNames() {
  const extensionsDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../extensions",
  );
  const entries = await readdir(extensionsDir, { withFileTypes: true });
  const names = new Set<string>();
  const factoryRegistrations: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "shared") continue;
    const indexPath = path.join(extensionsDir, entry.name, "index.ts");
    let source: string;
    try {
      source = await readFile(indexPath, "utf8");
    } catch {
      continue; // not every extension registers tools
    }
    scanToolRegistrationsFromSource(
      entry.name,
      source,
      names,
      factoryRegistrations,
    );
  }
  return { names, factoryRegistrations };
}

/**
 * Factory-registered tools the scan cannot name-resolve, mapped to the tool
 * name they actually register, with the classification they carry. These seven
 * native Pi builtins remain child-safe; OpenPI wraps only their TUI renderers.
 * Any NEW factory registration must be added here (with its classification) or
 * the drift guard fails closed.
 */
const KNOWN_FACTORY_TOOLS: Record<
  string,
  { tool: string; classification: "child-safe-builtin" | "excluded" }
> = {
  "createBashToolDefinition(...)": {
    tool: "bash",
    classification: "child-safe-builtin",
  },
  "createWriteToolDefinition(...)": {
    tool: "write",
    classification: "child-safe-builtin",
  },
  "createEditToolDefinition(...)": {
    tool: "edit",
    classification: "child-safe-builtin",
  },
  "createReadToolDefinition(...)": {
    tool: "read",
    classification: "child-safe-builtin",
  },
  "createGrepToolDefinition(...)": {
    tool: "grep",
    classification: "child-safe-builtin",
  },
  "createFindToolDefinition(...)": {
    tool: "find",
    classification: "child-safe-builtin",
  },
  "createLsToolDefinition(...)": {
    tool: "ls",
    classification: "child-safe-builtin",
  },
  "createHumanHandoffToolDefinition(...)": {
    tool: "human_handoff",
    classification: "excluded",
  },
};

test("every registered package tool is classified child-safe or excluded (fail-closed drift guard)", async () => {
  const { names: registered, factoryRegistrations } =
    await discoverRegisteredToolNames();
  // Sanity: the scan must actually find tools, or the guard is vacuous.
  assert.ok(
    registered.size >= 7,
    `expected to discover the package tools, found ${registered.size}`,
  );
  // Keep generic-typed `pi.registerTool<A, B>({ name: ... })` covered directly
  // so future generic registrations cannot slip past the fail-closed scan.
  const genericProbe = new Set<string>();
  scanToolRegistrationsFromSource(
    "probe",
    'pi.registerTool<ReturnType<typeof schema>, Details>({ name: "generic_typed_tool" });',
    genericProbe,
    [],
  );
  assert.equal(genericProbe.has("generic_typed_tool"), true);

  // Factory-registered tools carry no inline name literal, so the inline scan
  // is blind to them. Fail closed: every factory registration must be a KNOWN
  // one whose classification we have vetted. A new, unrecognized factory
  // registration trips here instead of silently escaping the boundary — which
  // is exactly the leak the guard promises to prevent.
  for (const reg of factoryRegistrations) {
    const factoryCall = reg.slice(reg.indexOf(": ") + 2);
    const known = KNOWN_FACTORY_TOOLS[factoryCall];
    assert.ok(
      known,
      `unrecognized factory tool registration "${reg}": add it to ` +
        `KNOWN_FACTORY_TOOLS with its child classification, and exclude it in ` +
        `CHILD_EXCLUDED_TOOL_NAMES if it is parent-only`,
    );
    // A factory tool classified parent-only must appear in the exclusion list.
    if (known.classification === "excluded") {
      assert.ok(
        (CHILD_EXCLUDED_TOOL_NAMES as readonly string[]).includes(known.tool),
        `factory tool "${known.tool}" is parent-only but missing from CHILD_EXCLUDED_TOOL_NAMES`,
      );
      // Inline registrations enter `registered` through their literal name.
      // An opaque factory has no such literal at the call site, so record the
      // reviewed mapping here before the bidirectional drift checks below.
      registered.add(known.tool);
    }
  }
  // The wrapped builtins are what motivated this branch; assert the scan saw
  // every factory registration so this coverage cannot silently regress.
  assert.ok(
    factoryRegistrations.some((r) => r.includes("createBashToolDefinition")),
    "scan should see the factory-registered bash builtin",
  );
  assert.ok(
    factoryRegistrations.some((r) => r.includes("createWriteToolDefinition")),
    "scan should see the factory-registered write builtin",
  );
  assert.ok(
    factoryRegistrations.some((r) => r.includes("createEditToolDefinition")),
    "scan should see the factory-registered edit builtin",
  );
  for (const name of ["Read", "Grep", "Find", "Ls"]) {
    assert.ok(
      factoryRegistrations.some((registration) =>
        registration.includes(`create${name}ToolDefinition`),
      ),
      `scan should see the factory-registered ${name.toLowerCase()} builtin`,
    );
  }

  const safe = new Set<string>(CHILD_SAFE_PACKAGE_TOOL_NAMES);
  const excluded = new Set<string>(CHILD_EXCLUDED_TOOL_NAMES);

  // No tool may be both child-safe and excluded.
  for (const name of safe) {
    assert.equal(
      excluded.has(name),
      false,
      `${name} cannot be both child-safe and excluded`,
    );
  }

  // Every tool the package registers must be explicitly classified. A new
  // parent-only tool that is neither listed as child-safe nor excluded fails
  // here instead of silently leaking into headless children.
  for (const name of registered) {
    const classified = safe.has(name) || excluded.has(name);
    assert.ok(
      classified,
      `tool "${name}" is registered but not classified: add it to ` +
        `CHILD_EXCLUDED_TOOL_NAMES (parent-only) or ` +
        `CHILD_SAFE_PACKAGE_TOOL_NAMES (read-only, child-safe) in child-session.ts`,
    );
  }

  // The exclusion list must not name tools the package no longer registers
  // (except structured_output, a workflow-child tool registered dynamically).
  for (const name of excluded) {
    assert.ok(
      registered.has(name),
      `excluded tool "${name}" is no longer registered; remove it from CHILD_EXCLUDED_TOOL_NAMES`,
    );
  }
});

test("git-info exclusion: ENOENT degrades, other errors fail closed", async () => {
  const enoent: NodeJS.ErrnoException = new Error("no such file");
  enoent.code = "ENOENT";
  // Absent (ENOENT) -> undefined, so nothing is excluded.
  assert.equal(
    resolveGitInfoPathOrThrow(() => {
      throw enoent;
    }),
    undefined,
  );
  // Present -> the real path is returned for exclusion matching.
  assert.equal(
    resolveGitInfoPathOrThrow(() => "/repo/extensions/git-info/index.ts"),
    "/repo/extensions/git-info/index.ts",
  );
  // Unverifiable (non-ENOENT) -> must throw, not silently degrade.
  const eacces: NodeJS.ErrnoException = new Error("permission denied");
  eacces.code = "EACCES";
  assert.throws(
    () =>
      resolveGitInfoPathOrThrow(() => {
        throw eacces;
      }),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "EACCES",
    "non-ENOENT realpath failures must fail closed",
  );
});

test("orchestration skill exclusion: ENOENT degrades, other errors fail closed", () => {
  const enoent: NodeJS.ErrnoException = new Error("no such file");
  enoent.code = "ENOENT";
  // Absent (ENOENT) -> the dir is skipped, so nothing is excluded.
  assert.deepEqual(
    resolveOrchestrationSkillDirsOrThrow(() => {
      throw enoent;
    }),
    [],
  );
  // Unverifiable (non-ENOENT) -> must throw, not silently degrade.
  const eacces: NodeJS.ErrnoException = new Error("permission denied");
  eacces.code = "EACCES";
  assert.throws(
    () =>
      resolveOrchestrationSkillDirsOrThrow(() => {
        throw eacces;
      }),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "EACCES",
    "non-ENOENT realpath failures must fail closed",
  );
  // The real checkout resolves both skill dirs.
  assert.equal(resolveOrchestrationSkillDirsOrThrow().length, 2);
});

test("child delegation inherits active tools and custom restrictions only narrow", () => {
  const parent = ["read", "bash", "web_search", "workflow", "agent"];
  const options = {
    cwd: process.cwd(),
    availableTools: parent.map((name) => ({
      name,
      sourceInfo: createSyntheticSourceInfo(`<sdk:${name}>`, { source: "sdk" }),
    })),
  };
  assert.deepEqual(
    inheritedChildToolAllowlist(parent, undefined, options).tools,
    ["read", "bash", "web_search"],
  );
  assert.deepEqual(
    inheritedChildToolAllowlist(
      parent,
      ["read", "rg", "web_search", "workflow"],
      options,
    ).tools,
    ["read", "web_search"],
  );
  assert.deepEqual(inheritedChildToolAllowlist(parent, [], options).tools, []);
  assert.deepEqual(
    inheritedChildToolAllowlist([], ["bash"], options).tools,
    [],
  );
  assert.throws(
    () => inheritedChildToolAllowlist(["missing"], undefined, options),
    /Cannot verify child tool provenance/,
  );
  assert.throws(
    () =>
      inheritedChildToolAllowlist(["fixture"], undefined, {
        cwd: process.cwd(),
        availableTools: [{ name: "fixture" }],
      }),
    /Cannot verify child package identity/,
  );
});

test("role lists derive read-only search tools within the parent's read authority", () => {
  const names = [
    "read",
    "bash",
    "edit",
    "write",
    "grep",
    "find",
    "ls",
    "git_show",
    "git_diff",
    "git_log",
  ];
  const options = {
    cwd: process.cwd(),
    availableTools: names.map((name) => ({
      name,
      sourceInfo: createSyntheticSourceInfo(
        name.startsWith("git_")
          ? OPENPI_OWNER_SOURCE_PATHS.gitRead
          : `<sdk:${name}>`,
        { source: name.startsWith("git_") ? "openpi" : "sdk" },
      ),
    })),
  };
  const parent = ["read", "bash", "edit", "write"];
  const role = [
    "read",
    "grep",
    "find",
    "ls",
    "git_show",
    "git_diff",
    "git_log",
  ];
  // Parent-active names keep parent order; derived names append in role order.
  assert.deepEqual(
    inheritedChildToolAllowlist(parent, role, options).tools,
    role,
  );
  // Without an active parent `read`, derived names are not granted.
  assert.deepEqual(
    inheritedChildToolAllowlist(["bash", "edit", "write"], role, options).tools,
    [],
  );
  // A derived name whose provenance cannot be verified still fails closed.
  assert.throws(
    () =>
      inheritedChildToolAllowlist(parent, role, {
        cwd: process.cwd(),
        availableTools: options.availableTools.filter(
          (tool) => tool.name !== "grep",
        ),
      }),
    /Cannot verify child tool provenance/,
  );
  // Retired and excluded names are never derived.
  assert.deepEqual(
    inheritedChildToolAllowlist(
      parent,
      [...role, "rg", "subagent_spawn", "agent"],
      {
        cwd: process.cwd(),
        availableTools: [
          ...options.availableTools,
          {
            name: "agent",
            sourceInfo: createSyntheticSourceInfo("<sdk:agent>", {
              source: "sdk",
            }),
          },
        ],
      },
    ).tools,
    role,
  );
  // roleTools undefined keeps today's behavior: no derivation at all.
  assert.deepEqual(
    inheritedChildToolAllowlist(parent, undefined, options).tools,
    parent,
  );
});

test("headless child sessions compact Pi internal SDK docs and slim unmentioned global skills while preserving project and named skills", async () => {
  await withTempDir(async (directory) => {
    const cwd = path.join(directory, "project");
    const agentDir = path.join(directory, "agent");
    const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
    const mentionedGlobalSkillDir = path.join(
      agentDir,
      "skills",
      "custom-helper",
    );
    const unrelatedGlobalSkillDir = path.join(
      agentDir,
      "skills",
      "unrelated-personal",
    );
    const projectSkillDir = path.join(cwd, ".pi", "skills", "project-domain");
    await mkdir(projectSkillDir, { recursive: true });
    await mkdir(mentionedGlobalSkillDir, { recursive: true });
    await mkdir(unrelatedGlobalSkillDir, { recursive: true });
    await writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ packages: [repoRoot] }),
    );
    await writeFile(
      path.join(cwd, "AGENTS.md"),
      "# Child Project Contract\nKeep edits minimal.\n",
    );
    await writeFile(
      path.join(mentionedGlobalSkillDir, "SKILL.md"),
      "---\nname: custom-helper\ndescription: Custom user helper skill.\n---\nHelper body\n",
    );
    await writeFile(
      path.join(unrelatedGlobalSkillDir, "SKILL.md"),
      "---\nname: unrelated-personal\ndescription: Personal chat workflow unrelated to repo worker.\n---\nUnrelated body\n",
    );
    await writeFile(
      path.join(projectSkillDir, "SKILL.md"),
      "---\nname: project-domain\ndescription: Repository-specific domain skill.\n---\nProject body\n",
    );

    const { loader, settingsManager } = await createChildResources({
      cwd,
      agentDir,
      projectTrusted: true,
    });
    // ResourceLoader discovery itself keeps every user global skill intact.
    assert.ok(
      loader
        .getSkills()
        .skills.some((skill) => skill.name === "unrelated-personal"),
    );

    const provider = fauxProvider();
    let capturedMessagesJson = "";
    let liveSystemPrompt = "";
    provider.setResponses([
      (context) => {
        capturedMessagesJson = JSON.stringify(context.messages);
        liveSystemPrompt = session.systemPrompt ?? "";
        return fauxAssistantMessage("done");
      },
    ]);
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
    });
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.setRuntimeApiKey(provider.provider.id, "fixture-key");
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      resourceLoader: loader,
      settingsManager,
      sessionManager: SessionManager.inMemory(cwd),
      modelRuntime,
      model: provider.getModel(),
      ...childToolPolicy(["read"]),
    });
    try {
      await bindChildSessionExtensions(session, ["read"]);
      await session.prompt("Inspect project with custom-helper");
      await session.waitForIdle();

      const docsMatch = liveSystemPrompt.match(/<docs>\n([\s\S]*?)\n<\/docs>/);
      assert.ok(
        docsMatch,
        "child prompt should still include compact <docs> pointer",
      );
      assert.ok(
        docsMatch[1]!.length < 300,
        `expected compact child <docs> < 300 chars, got ${docsMatch[1]!.length}`,
      );
      assert.doesNotMatch(capturedMessagesJson, /docs\/prompt-templates\.md/);
      assert.match(capturedMessagesJson, /# Child Project Contract/);
      assert.match(capturedMessagesJson, /<name>project-domain<\/name>/);
      assert.match(capturedMessagesJson, /<name>semantic-navigation<\/name>/);
      assert.match(capturedMessagesJson, /<name>custom-helper<\/name>/);
      assert.doesNotMatch(
        capturedMessagesJson,
        /<name>unrelated-personal<\/name>/,
      );
    } finally {
      await shutdownAndDisposeChildSession(session);
    }
  });
});

test("filterHeadlessChildPromptSkills enforces token boundaries, short-name markers, and strict cwd path boundaries", () => {
  const skills = [
    {
      name: "git",
      baseDir: "/Users/alice/.pi/agent/skills/git",
      sourceInfo: { scope: "user" },
    },
    {
      name: "go",
      baseDir: "/Users/alice/.pi/agent/skills/go",
      sourceInfo: { scope: "user" },
    },
    {
      name: "sibling-leak",
      baseDir: "/tmp/repo-extra/.agents/skills/sibling-leak",
      sourceInfo: { scope: "user" },
    },
    {
      name: "repo-local",
      baseDir: "/tmp/repo/.agents/skills/repo-local",
      sourceInfo: { scope: "user" },
    },
  ];

  // "digital" must not trigger "git"; "go to" must not trigger "go"; "/tmp/repo-extra" must not match "/tmp/repo".
  const cleanFiltered = filterHeadlessChildPromptSkills(skills, {
    cwd: "/tmp/repo",
    prompt: "go to src/digital.ts and inspect signatures",
  });
  assert.deepEqual(
    cleanFiltered.map((s) => s.name),
    ["repo-local"],
  );

  // Explicit token "git" and backticked/`/skill:go` markers admit those global skills cleanly.
  const explicitFiltered = filterHeadlessChildPromptSkills(skills, {
    cwd: "/tmp/repo",
    prompt: "Use git helper and `/skill:go` conventions",
  });
  assert.deepEqual(explicitFiltered.map((s) => s.name).sort(), [
    "git",
    "go",
    "repo-local",
  ]);
});

test("Wave Q: explicit restricted child allowlist rejects unrequested callable tools even when codemode is included", async () => {
  const fakeSession = {
    bindExtensions: async () => undefined,
    getActiveToolNames: () => ["read", "codemode"],
    getCallableToolNames: () => ["read", "codemode", "mcp_secret_write"],
    setActiveToolsByName: () => undefined,
  };
  await assert.rejects(
    () =>
      bindChildSessionExtensions(
        fakeSession as unknown as Parameters<
          typeof bindChildSessionExtensions
        >[0],
        ["read", "codemode"],
      ),
    /restricted child exposed unrequested callable tool "mcp_secret_write"/,
  );
});
