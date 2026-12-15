import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { onSetupApply } from "../shared/setup-apply.ts";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const localRequire =
  typeof require === "function" && typeof __filename === "string"
    ? require
    : createRequire(import.meta.url);

type UiRuntime = ReturnType<
  typeof import("./runtime.ts").createUiCustomizationRuntime
>;

export default function uiCustomization(pi: ExtensionAPI) {
  let runtime: UiRuntime | undefined;
  const ensureRuntime = (): UiRuntime => {
    if (!runtime) {
      const mod = localRequire(
        path.resolve(MODULE_DIR, "./runtime.ts"),
      ) as typeof import("./runtime.ts");
      runtime = mod.createUiCustomizationRuntime(pi);
    }
    return runtime;
  };

  // Kept for process lifetime so configure_my_pi_setup still refreshes later sessions.
  onSetupApply(pi, () => {
    runtime?.onSetupApply();
  });

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") {
      runtime?.onSessionShutdown(ctx);
      return;
    }
    ensureRuntime().onSessionStart(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    runtime?.onSessionShutdown(ctx);
  });
}
