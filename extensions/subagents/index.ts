import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  createAuthorityResolver,
  LOADOUT_CHANNEL,
} from "../shared/execution-authority.ts";
import { createLazyExtensionDelegate } from "../shared/lazy-extension-delegate.ts";
import { PLAN_MODE_CHANNEL } from "../shared/plan-mode-state.ts";
import { onSetupApply, SETUP_APPLY_CHANNEL } from "../shared/setup-apply.ts";
import {
  registerWebCapabilityActions,
  runWebCapabilityAction,
} from "../shared/web-observer-registry.ts";
import { createTrialDispatcher } from "./src/trial-shell.ts";
import { registerContextInheritance } from "./src/context-inherit.ts";
import {
  createAgentToolSurface,
  SUBAGENT_SPAWN_PROMPT_GUIDELINES,
  SUBAGENT_SPAWN_PROMPT_SNIPPET,
} from "./src/wire-schema.ts";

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

export function truncatedOutput(
  ...args: Parameters<typeof import("./runtime.ts").truncatedOutput>
) {
  return loadRuntimeModule().truncatedOutput(...args);
}

export function createSubagentResultDispatcher(
  ...args: Parameters<
    typeof import("./runtime.ts").createSubagentResultDispatcher
  >
) {
  return loadRuntimeModule().createSubagentResultDispatcher(...args);
}

export default function (
  pi: ExtensionAPI,
  options?: Parameters<typeof import("./runtime.ts").default>[1],
) {
  const trials = createTrialDispatcher(pi);
  const authority = createAuthorityResolver(pi.events);
  const boundaries = registerContextInheritance(pi);
  let bridge: ReturnType<typeof createLazyExtensionDelegate> | undefined;
  let lastSessionStart:
    | { readonly event: unknown; readonly ctx: ExtensionContext }
    | undefined;
  let parentActive = false;
  let lastPlanModeState: unknown;
  let sawPlanModeEvent = false;
  let unregisterLazyWebActions: (() => void) | undefined;

  const initBridgeWithModule = (mod: typeof import("./runtime.ts")) => {
    if (!bridge) {
      unregisterLazyWebActions?.();
      unregisterLazyWebActions = undefined;
      const next = createLazyExtensionDelegate(pi);
      mod.default(next.delegatePi, options, boundaries, authority, trials);
      bridge = next;
      if (sawPlanModeEvent) {
        next.emitChannel(PLAN_MODE_CHANNEL, lastPlanModeState);
      }
      if (lastSessionStart) {
        next.invokeHooks(
          "session_start",
          lastSessionStart.event,
          lastSessionStart.ctx,
        );
      }
      if (parentActive) next.invokeHooks("agent_start");
    }
    return bridge;
  };

  const ensureRuntime = () => initBridgeWithModule(loadRuntimeModule());
  const ensureRuntimeAsync = async () =>
    bridge ?? initBridgeWithModule(await loadRuntimeModuleAsync());

  // Test seams passing injected manager/runtime options initialize immediately.
  if (options !== undefined) {
    ensureRuntime();
  }

  pi.on("agent_start", (event, ctx) => {
    parentActive = true;
    bridge?.invokeHooks("agent_start", event, ctx);
  });
  pi.on("agent_settled", (event, ctx) => {
    parentActive = false;
    bridge?.invokeHooks("agent_settled", event, ctx);
  });

  if (pi.events) {
    onSetupApply(pi, async () => {
      const request = { tasks: [] as Promise<void>[] };
      (await ensureRuntimeAsync()).emitChannel(SETUP_APPLY_CHANNEL, request);
      await Promise.all(request.tasks);
    });
    pi.events.on(PLAN_MODE_CHANNEL, (state: unknown) => {
      authority.requireProvider();
      sawPlanModeEvent = true;
      lastPlanModeState = state;
      bridge?.emitChannel(PLAN_MODE_CHANNEL, state);
    });
  }

  const surface = createAgentToolSurface();
  const agentTool = defineTool({
    name: "agent",
    label: "Agent",
    exposure: "model-only",
    description: surface.description,
    promptSnippet: SUBAGENT_SPAWN_PROMPT_SNIPPET,
    promptGuidelines: SUBAGENT_SPAWN_PROMPT_GUIDELINES,
    parameters: surface.parameters,
    prepareLoadout(loadout) {
      trials.prepareLoadout(loadout);
      pi.events.emit(LOADOUT_CHANNEL, loadout);
      return undefined;
    },
    async execute(...args) {
      const tool = (await ensureRuntimeAsync()).captured.tools.get("agent");
      return (await tool?.execute?.(...args)) as never;
    },
    renderCall(...args) {
      const tool = ensureRuntime().captured.tools.get("agent");
      return tool?.renderCall?.(...args) as never;
    },
    renderResult(...args) {
      const tool = ensureRuntime().captured.tools.get("agent");
      return tool?.renderResult?.(...args) as never;
    },
  });

  pi.on("session_start", (event, ctx) => {
    authority.observe();
    boundaries.reset();
    lastSessionStart = { event, ctx };
    if (bridge) {
      bridge.invokeHooks("session_start", event, ctx);
      return;
    }
    pi.registerTool(agentTool);
    if (ctx.mode === "tui") {
      if (IN_JITI) {
        return ensureRuntimeAsync().then(() => undefined);
      }
      ensureRuntime();
      return;
    }
    // Preserve Web side-conversation actions on fresh headless/Web sessions without eager runtime load.
    const scope = ctx.sessionManager;
    if (scope) {
      unregisterLazyWebActions?.();
      unregisterLazyWebActions = registerWebCapabilityActions(scope, {
        kind: "subagents",
        run: async (request, signal, assertCurrent) => {
          unregisterLazyWebActions?.();
          unregisterLazyWebActions = undefined;
          await ensureRuntimeAsync();
          const detail = await runWebCapabilityAction(
            scope,
            request,
            signal,
            assertCurrent,
          );
          if (!detail) {
            throw new Error(
              "The active Session changed. Reopen side conversation.",
            );
          }
          return detail;
        },
      });
    }
  });

  pi.on("session_tree", (event, ctx) => {
    boundaries.clear();
    bridge?.invokeHooks("session_tree", event, ctx);
  });

  pi.on("input", (event, ctx) => {
    bridge?.invokeHooks("input", event, ctx);
  });

  pi.on("session_shutdown", async (event, ctx) => {
    boundaries.reset();
    lastSessionStart = undefined;
    parentActive = false;
    sawPlanModeEvent = false;
    unregisterLazyWebActions?.();
    unregisterLazyWebActions = undefined;
    if (!bridge) return;
    await bridge.invokeHooksAsync("session_shutdown", event, ctx);
  });

  pi.registerTool(agentTool);

  pi.registerMessageRenderer("subagent-result", (...args) => {
    const renderer = ensureRuntime().captured.renderers.get("subagent-result");
    return renderer?.(...args) as never;
  });

  if (typeof pi.registerEntryRenderer === "function") {
    for (const entryType of [
      "subagent-result",
      "subagent-finished",
      "btw-result",
    ] as const) {
      pi.registerEntryRenderer(entryType, (...args) => {
        const renderer = ensureRuntime().captured.renderers.get(
          `entry:${entryType}`,
        );
        return renderer?.(...args) as never;
      });
    }
  }

  pi.registerCommand("explore", {
    description:
      "Explore a topic along two or three read-only paths using current context.",
    handler: async (args, ctx) => {
      const cmd = (await ensureRuntimeAsync()).captured.commands.get("explore");
      await cmd?.handler?.(args, ctx);
    },
  });

  pi.registerCommand("btw", {
    description:
      "Ask a side question. Use --inherit for read-only conversation context.",
    handler: async (args, ctx) => {
      const cmd = (await ensureRuntimeAsync()).captured.commands.get("btw");
      await cmd?.handler?.(args, ctx);
    },
  });

  pi.registerCommand("subagents", {
    description: "List, inspect, and take over subagents",
    handler: async (args, ctx) => {
      const cmd = (await ensureRuntimeAsync()).captured.commands.get(
        "subagents",
      );
      await cmd?.handler?.(args, ctx);
    },
  });
}
