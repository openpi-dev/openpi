import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { createLazyExtensionDelegate } from "../shared/lazy-extension-delegate.ts";
import { onSetupApply, SETUP_APPLY_CHANNEL } from "../shared/setup-apply.ts";
import {
  isOwnedToolActive,
  OPENPI_TOOL_SURFACE,
  patchOwnedTools,
} from "../shared/tool-surface.ts";
import {
  WORKFLOW_LIFECYCLE_PROMPT_SNIPPET,
  WORKFLOW_PROMPT_GUIDELINES,
  WORKFLOW_PROMPT_SNIPPET,
  WORKFLOW_STATUS_TOOL_DESCRIPTION,
  WORKFLOW_STOP_TOOL_DESCRIPTION,
  WORKFLOW_TOOL_DESCRIPTION,
  WorkflowParams,
  WorkflowStatusParams,
  WorkflowStopParams,
} from "./wire-schema.ts";

export type {
  ActiveWorkflowRunLifecycle,
  WorkflowExtensionOptions,
} from "./runtime.ts";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const IN_JITI = typeof require === "function" && typeof __filename === "string";
const localRequire = IN_JITI ? require : createRequire(import.meta.url);

let cachedRuntimeMod: typeof import("./runtime.ts") | undefined;
let cachedRuntimeModPromise: Promise<typeof import("./runtime.ts")> | undefined;
function loadRuntimeModule(): typeof import("./runtime.ts") {
  if (!cachedRuntimeMod) {
    cachedRuntimeMod = localRequire(
      path.resolve(MODULE_DIR, "./runtime.ts"),
    ) as typeof import("./runtime.ts");
  }
  return cachedRuntimeMod;
}

async function loadRuntimeModuleAsync(): Promise<
  typeof import("./runtime.ts")
> {
  if (cachedRuntimeMod) return cachedRuntimeMod;
  cachedRuntimeModPromise ??= import("./runtime.ts").then((mod) => {
    cachedRuntimeMod = mod;
    return mod;
  });
  return cachedRuntimeModPromise;
}

export function __setWorkflowTestAgentSessionFactory(
  ...args: Parameters<
    typeof import("./runtime.ts").__setWorkflowTestAgentSessionFactory
  >
) {
  return loadRuntimeModule().__setWorkflowTestAgentSessionFactory(...args);
}

export function resolveRunDir(target: string) {
  return loadRuntimeModule().resolveRunDir(target);
}

export function findRunDir(target: string) {
  return loadRuntimeModule().findRunDir(target);
}

export function __setWorkflowTestLifecycleHooks(
  ...args: Parameters<
    typeof import("./runtime.ts").__setWorkflowTestLifecycleHooks
  >
) {
  return loadRuntimeModule().__setWorkflowTestLifecycleHooks(...args);
}

export function shutdownActiveWorkflowRuns(
  ...args: Parameters<typeof import("./runtime.ts").shutdownActiveWorkflowRuns>
) {
  return loadRuntimeModule().shutdownActiveWorkflowRuns(...args);
}

function isWorkflowsEnabledFast(
  options?: import("./runtime.ts").WorkflowExtensionOptions,
): boolean {
  if (options?.loadConfig) {
    return options.loadConfig().workflows.enabled;
  }
  try {
    const raw = fs.readFileSync(
      path.join(getAgentDir(), "my-pi-setup.json"),
      "utf8",
    );
    const parsed = JSON.parse(raw) as { workflows?: { enabled?: unknown } };
    return parsed?.workflows?.enabled === true;
  } catch {
    return false;
  }
}

function hasPersistedWorkflowRunsFast(): boolean {
  try {
    const entries = fs.readdirSync(path.join(getAgentDir(), "workflows"));
    return entries.length > 0;
  } catch {
    return false;
  }
}

export default function workflows(
  pi: ExtensionAPI,
  options: import("./runtime.ts").WorkflowExtensionOptions = {},
) {
  let bridge: ReturnType<typeof createLazyExtensionDelegate> | undefined;
  let lastSessionStart:
    | { readonly event: unknown; readonly ctx: ExtensionContext }
    | undefined;

  const initBridgeWithModule = (mod: typeof import("./runtime.ts")) => {
    if (!bridge) {
      const next = createLazyExtensionDelegate(pi);
      mod.default(next.delegatePi, options);
      bridge = next;
      if (lastSessionStart) {
        next.invokeHooks(
          "session_start",
          lastSessionStart.event,
          lastSessionStart.ctx,
        );
      }
    }
    return bridge;
  };

  const ensureRuntime = () => initBridgeWithModule(loadRuntimeModule());
  const ensureRuntimeAsync = async () =>
    bridge ?? initBridgeWithModule(await loadRuntimeModuleAsync());

  const bundledWorkflowSkillDir = (() => {
    try {
      return fs.realpathSync.native(
        path.resolve(MODULE_DIR, "../../skills/workflows"),
      );
    } catch {
      return undefined;
    }
  })();

  const syncDisabledSurfaceFast = () => {
    patchOwnedTools(pi, "workflows", {
      disable: OPENPI_TOOL_SURFACE.workflows.boundary,
    });
  };

  if (pi.events) {
    onSetupApply(pi, async () => {
      if (bridge) {
        const request = { tasks: [] as Promise<void>[] };
        bridge.emitChannel(SETUP_APPLY_CHANNEL, request);
        await Promise.all(request.tasks);
      } else if (isWorkflowsEnabledFast(options)) {
        const request = { tasks: [] as Promise<void>[] };
        (await ensureRuntimeAsync()).emitChannel(SETUP_APPLY_CHANNEL, request);
        await Promise.all(request.tasks);
      } else {
        syncDisabledSurfaceFast();
      }
    });
  }

  pi.on("session_start", (event, ctx) => {
    lastSessionStart = { event, ctx };
    if (bridge) {
      bridge.invokeHooks("session_start", event, ctx);
      return;
    }
    if (
      ctx.mode === "tui" ||
      isWorkflowsEnabledFast(options) ||
      hasPersistedWorkflowRunsFast()
    ) {
      if (IN_JITI) {
        return ensureRuntimeAsync().then(() => undefined);
      }
      ensureRuntime();
      return;
    }
    syncDisabledSurfaceFast();
  });

  pi.on("before_agent_start", (event) => {
    if (!bundledWorkflowSkillDir) return;
    const promptOptions = event.systemPromptOptions;
    if (
      promptOptions.selectedTools.includes("workflow") &&
      isOwnedToolActive(pi, "workflows", "workflow")
    ) {
      return;
    }
    promptOptions.skills = promptOptions.skills.filter((skill) => {
      try {
        return (
          fs.realpathSync.native(skill.baseDir) !== bundledWorkflowSkillDir
        );
      } catch {
        return true;
      }
    });
  });

  pi.on("agent_settled", (event, ctx) => {
    bridge?.invokeHooks("agent_settled", event, ctx);
  });

  pi.on("session_tree", (event, ctx) => {
    if (bridge) {
      bridge.invokeHooks("session_tree", event, ctx);
    } else if (isWorkflowsEnabledFast(options)) {
      ensureRuntime().invokeHooks("session_tree", event, ctx);
    } else {
      syncDisabledSurfaceFast();
    }
  });

  pi.on("input", (event, ctx) => {
    bridge?.invokeHooks("input", event, ctx);
  });

  pi.on("session_shutdown", async (event, ctx) => {
    lastSessionStart = undefined;
    if (!bridge) return;
    await bridge.invokeHooksAsync("session_shutdown", event, ctx);
  });

  pi.registerCommand("workflows", {
    description:
      "List workflow runs (`/workflows <runId>` for detail, `/workflows <runId> stop` to cancel)",
    handler: async (rawArgs, ctx) => {
      const cmd = (await ensureRuntimeAsync()).captured.commands.get(
        "workflows",
      );
      await cmd?.handler?.(rawArgs, ctx);
    },
  });

  pi.registerTool({
    name: "workflow",
    label: "Workflow",
    description: WORKFLOW_TOOL_DESCRIPTION,
    promptSnippet: WORKFLOW_PROMPT_SNIPPET,
    promptGuidelines: WORKFLOW_PROMPT_GUIDELINES,
    parameters: WorkflowParams,
    async execute(...args) {
      const tool = (await ensureRuntimeAsync()).captured.tools.get("workflow");
      return (await tool?.execute?.(...args)) as never;
    },
    renderCall(...args) {
      const tool = ensureRuntime().captured.tools.get("workflow");
      return tool?.renderCall?.(...args) as never;
    },
    renderResult(...args) {
      const tool = ensureRuntime().captured.tools.get("workflow");
      return tool?.renderResult?.(...args) as never;
    },
  });

  pi.registerTool({
    name: "workflow_stop",
    label: "Stop Workflow",
    description: WORKFLOW_STOP_TOOL_DESCRIPTION,
    promptSnippet: WORKFLOW_LIFECYCLE_PROMPT_SNIPPET,
    parameters: WorkflowStopParams,
    async execute(...args) {
      const tool = (await ensureRuntimeAsync()).captured.tools.get(
        "workflow_stop",
      );
      return (await tool?.execute?.(...args)) as never;
    },
  });

  pi.registerTool({
    name: "workflow_status",
    label: "Workflow Status",
    description: WORKFLOW_STATUS_TOOL_DESCRIPTION,
    parameters: WorkflowStatusParams,
    async execute(...args) {
      const tool = (await ensureRuntimeAsync()).captured.tools.get(
        "workflow_status",
      );
      return (await tool?.execute?.(...args)) as never;
    },
  });

  pi.registerMessageRenderer("workflow-result", (...args) => {
    const renderer = ensureRuntime().captured.renderers.get("workflow-result");
    return renderer?.(...args) as never;
  });
}
