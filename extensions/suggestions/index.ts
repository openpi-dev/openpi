import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SETUP_CONFIG_CHANGED_CHANNEL = "my-pi-setup:config-changed";
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const localRequire =
  typeof require === "function" && typeof __filename === "string"
    ? require
    : createRequire(import.meta.url);

type SuggestionsRuntime = ReturnType<
  typeof import("./runtime.ts").createSuggestionsRuntime
>;

export default function (pi: ExtensionAPI) {
  let runtime: SuggestionsRuntime | undefined;
  const ensureRuntime = (): SuggestionsRuntime => {
    if (!runtime) {
      const mod = localRequire(
        path.resolve(MODULE_DIR, "./runtime.ts"),
      ) as typeof import("./runtime.ts");
      runtime = mod.createSuggestionsRuntime(pi);
    }
    return runtime;
  };

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") {
      runtime?.cancelPrediction();
      return;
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
