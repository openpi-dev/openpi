import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { REFRESH_CHANNEL } from "../shared/dashboard-state.ts";

/** Tools that cannot mutate the Git worktree, so ending them skips spawning `git`. */
const READ_ONLY_GIT_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "git_show",
  "git_diff",
  "git_log",
  "web_search",
  "source_check",
  "fetch_content",
  "get_search_content",
  "ask_user",
  "human_handoff",
  "plan_ready",
  "workflow_status",
  "configure_my_pi_setup",
]);

export interface GitInfoOptions {
  readonly pollIntervalMs?: number;
}

type GitInfoController = ReturnType<
  typeof import("./src/controller.ts").createGitInfoController
>;

export default function gitInfo(pi: ExtensionAPI, options?: GitInfoOptions) {
  let controllerPromise: Promise<GitInfoController> | undefined;
  let loadedController: GitInfoController | undefined;
  let outerGeneration = 0;
  let closed = false;

  const getController = (): Promise<GitInfoController> => {
    if (!controllerPromise) {
      controllerPromise = import("./src/controller.ts").then((mod) => {
        const controller = mod.createGitInfoController(pi, options);
        loadedController = controller;
        return controller;
      });
    }
    return controllerPromise;
  };

  const stopRefreshListener = pi.events.on(REFRESH_CHANNEL, () => {
    loadedController?.onRefreshEvent();
  });

  pi.on("session_start", async (_event, ctx) => {
    const startGeneration = ++outerGeneration;
    if (ctx.mode !== "tui") {
      if (controllerPromise) {
        const controller = await controllerPromise;
        if (closed || startGeneration !== outerGeneration) return;
        await controller.onSessionStart(ctx);
      }
      return;
    }

    const controller = await getController();
    if (closed || startGeneration !== outerGeneration) return;
    await controller.onSessionStart(ctx);
  });

  pi.on("input", (_event, ctx) => {
    if (ctx.mode === "tui") {
      if (loadedController) {
        loadedController.onTuiRefresh(ctx);
      } else {
        const startGeneration = outerGeneration;
        void getController().then((controller) => {
          if (!closed && startGeneration === outerGeneration) {
            controller.onTuiRefresh(ctx);
          }
        });
      }
    }
    return { action: "continue" };
  });

  pi.on("tool_execution_end", (event, ctx) => {
    if (ctx.mode !== "tui") return;
    if (
      typeof event.toolName === "string" &&
      READ_ONLY_GIT_TOOLS.has(event.toolName)
    ) {
      return;
    }
    if (loadedController) {
      loadedController.onTuiRefresh(ctx);
    } else {
      const startGeneration = outerGeneration;
      void getController().then((controller) => {
        if (!closed && startGeneration === outerGeneration) {
          controller.onTuiRefresh(ctx);
        }
      });
    }
  });

  pi.on("session_shutdown", async () => {
    closed = true;
    outerGeneration += 1;
    stopRefreshListener();
    if (controllerPromise) {
      const controller = await controllerPromise;
      await controller.shutdown();
    }
  });

  pi.registerCommand("lg", {
    description: "Browse changed files and their diffs",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify(
          "The local changes viewer requires the interactive TUI",
          "warning",
        );
        return;
      }
      const controller = await getController();
      await controller.handleLg(ctx);
    },
  });

  pi.registerCommand("pr", {
    description: "Look up pull request information for the current branch",
    handler: async (_args, ctx) => {
      const controller = await getController();
      await controller.handlePr(ctx);
    },
  });
}
