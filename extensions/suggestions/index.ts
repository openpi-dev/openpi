import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SETUP_CONFIG_CHANGED_CHANNEL = "my-pi-setup:config-changed";
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const IN_JITI = typeof require === "function" && typeof __filename === "string";
const localRequire = IN_JITI ? require : createRequire(import.meta.url);

type SuggestionsRuntime = ReturnType<
  typeof import("./runtime.ts").createSuggestionsRuntime
>;

export default function (pi: ExtensionAPI) {
  let runtime: SuggestionsRuntime | undefined;
  let runtimePromise: Promise<SuggestionsRuntime> | undefined;
  const ensureRuntime = (): SuggestionsRuntime => {
    if (!runtime) {
      const mod = localRequire(
        path.resolve(MODULE_DIR, "./runtime.ts"),
      ) as typeof import("./runtime.ts");
      runtime = mod.createSuggestionsRuntime(pi);
    }
    return runtime;
  };
  const ensureRuntimeAsync = async (): Promise<SuggestionsRuntime> => {
    if (runtime) return runtime;
    runtimePromise ??= import("./runtime.ts").then((mod) => {
      runtime ??= mod.createSuggestionsRuntime(pi);
      return runtime;
    });
    return runtimePromise;
  };

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") {
      runtime?.cancelPrediction();
      return;
    }
    if (IN_JITI) {
      return ensureRuntimeAsync().then((rt) => {
        rt.onSessionStart(ctx);
      });
    }
    ensureRuntime().onSessionStart(ctx);
  });

  pi.on("input", () => {
    runtime?.cancelPrediction();
    return { action: "continue" };
  });

  pi.on("before_agent_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    ensureRuntime().onBeforeAgentStart(ctx);
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    runtime?.onAgentSettled(ctx);
  });

  pi.events.on(SETUP_CONFIG_CHANGED_CHANNEL, () => {
    runtime?.cancelPrediction();
  });

  pi.on("session_shutdown", async () => {
    if (!runtime) return;
    await runtime.onSessionShutdown();
  });
}
