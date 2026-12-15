import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { onSetupApply } from "../shared/setup-apply.ts";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const IN_JITI = typeof require === "function" && typeof __filename === "string";
const localRequire = IN_JITI ? require : createRequire(import.meta.url);

type UiRuntime = ReturnType<
  typeof import("./runtime.ts").createUiCustomizationRuntime
>;

export default function uiCustomization(pi: ExtensionAPI) {
  let runtime: UiRuntime | undefined;
  let runtimePromise: Promise<UiRuntime> | undefined;
  const ensureRuntime = (): UiRuntime => {
    if (!runtime) {
      const mod = localRequire(
        path.resolve(MODULE_DIR, "./runtime.ts"),
      ) as typeof import("./runtime.ts");
      runtime = mod.createUiCustomizationRuntime(pi);
    }
    return runtime;
  };
  const ensureRuntimeAsync = async (): Promise<UiRuntime> => {
    if (runtime) return runtime;
    runtimePromise ??= import("./runtime.ts").then((mod) => {
      runtime ??= mod.createUiCustomizationRuntime(pi);
      return runtime;
    });
    return runtimePromise;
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
    if (IN_JITI) {
      return ensureRuntimeAsync().then((rt) => {
        rt.onSessionStart(ctx);
      });
    }
    ensureRuntime().onSessionStart(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    runtime?.onSessionShutdown(ctx);
  });
}
