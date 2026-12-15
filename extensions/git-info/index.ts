import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Effect, Fiber, Schedule } from "effect";
import {
  emptyGitInfoState,
  GIT_INFO_CHANNEL,
  REFRESH_CHANNEL,
  type PullRequestInfo,
} from "../shared/dashboard-state.ts";
import {
  loadChangedFiles,
  showChangedFiles,
} from "./src/changed-files-view.ts";
import { runCommand, type CommandRunner } from "./src/process.ts";
import { makeRefreshCoordinator } from "./src/refresh-coordinator.ts";
import {
  createRuntime,
  runEffect,
  type GitInfoRuntime,
} from "./src/runtime.ts";

const POLL_INTERVAL_MS = 5_000;
const GIT_TIMEOUT_MS = 3_000;
const GH_TIMEOUT_MS = 10_000;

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

function countChangedFiles(status: string) {
  if (!status.trim()) return 0;
  return status.split("\n").filter(Boolean).length;
}

function parsePullRequest(value: unknown) {
  if (typeof value !== "object" || value === null) return null;
  if (!("number" in value) || typeof value.number !== "number") return null;
  if (!("url" in value) || typeof value.url !== "string") return null;
  if (!("state" in value) || value.state !== "OPEN") return null;

  return {
    number: value.number,
    url: value.url,
    isDraft: "isDraft" in value && value.isDraft === true,
  } satisfies PullRequestInfo;
}

function parsePullRequestJson(value: string) {
  try {
    return parsePullRequest(JSON.parse(value));
  } catch {
    return null;
  }
}

export interface GitInfoOptions {
  readonly pollIntervalMs?: number;
}

export default function gitInfo(pi: ExtensionAPI, options?: GitInfoOptions) {
  const pollIntervalMs = options?.pollIntervalMs ?? POLL_INTERVAL_MS;
  let state = emptyGitInfoState();
  let runtime: GitInfoRuntime | undefined;
  let pollingFiber: Fiber.Fiber<void> | undefined;
  let currentContext: ExtensionContext | undefined;
  let generation = 0;
  let queriedPrBranch: string | null = null;
  const refreshCoordinator = makeRefreshCoordinator();

  const getRuntime = () => (runtime ??= createRuntime());
  const publish = () => pi.events.emit(GIT_INFO_CHANNEL, { ...state });
  const run = (command: string, args: string[], cwd: string, timeout: number) =>
    runCommand(command, args, cwd, timeout);

  const lookupPullRequest = (cwd: string, branch: string) =>
    Effect.gen(function* () {
      const result = yield* run(
        "gh",
        ["pr", "view", branch, "--json", "number,url,state,isDraft"],
        cwd,
        GH_TIMEOUT_MS,
      );
      if (result.code !== 0) return null;
      return parsePullRequestJson(result.stdout);
    });

  const refreshEffect = (
    ctx: ExtensionContext,
    forcePullRequest: boolean,
    refreshGeneration: number,
  ) =>
    Effect.suspend(() => {
      if (refreshGeneration !== generation) return Effect.void;
      // Validate context liveness once per refresh pass before spawning git subprocesses.
      const cwd = ctx.cwd;
      currentContext = ctx;

      return Effect.gen(function* () {
        const repo = yield* run(
          "git",
          ["rev-parse", "--is-inside-work-tree"],
          cwd,
          GIT_TIMEOUT_MS,
        );
        if (refreshGeneration !== generation) return;

        if (repo.code !== 0 || repo.stdout.trim() !== "true") {
          queriedPrBranch = null;
          state = emptyGitInfoState();
          publish();
          return;
        }

        const [branchResult, statusResult] = yield* Effect.all(
          [
            run("git", ["branch", "--show-current"], cwd, GIT_TIMEOUT_MS),
            run(
              "git",
              ["status", "--porcelain=v1", "--untracked-files=all"],
              cwd,
              GIT_TIMEOUT_MS,
            ),
          ],
          { concurrency: "unbounded" },
        );
        if (refreshGeneration !== generation) return;

        const branchName = branchResult.stdout.trim();
        let shortHead = "";
        if (!branchName) {
          const headResult = yield* run(
            "git",
            ["rev-parse", "--short", "HEAD"],
            cwd,
            GIT_TIMEOUT_MS,
          );
          if (refreshGeneration !== generation) return;
          shortHead = headResult.stdout.trim();
        }
        const branch =
          branchName || (shortHead ? `detached@${shortHead}` : "detached");
        const branchChanged = branchName !== queriedPrBranch;

        state = {
          ...state,
          isRepository: true,
          branch,
          changedFiles:
            statusResult.code === 0
              ? countChangedFiles(statusResult.stdout)
              : 0,
          pullRequest: branchChanged ? null : state.pullRequest,
        };
        publish();

        if (!branchName) {
          // queriedPrBranch is never "", so branchChanged already cleared pullRequest.
          queriedPrBranch = null;
          return;
        }

        if (forcePullRequest) {
          queriedPrBranch = branchName;
          const pullRequest = yield* lookupPullRequest(cwd, branchName);
          if (refreshGeneration !== generation) return;
          state = { ...state, pullRequest };
          publish();
        }
      });
    });

  const refresh = (ctx: ExtensionContext, forcePullRequest = false) =>
    refreshCoordinator.run(refreshEffect(ctx, forcePullRequest, generation));

  const refreshIfIdle = (
    ctx: ExtensionContext,
    refreshGeneration = generation,
  ) =>
    refreshCoordinator.runIfIdle(refreshEffect(ctx, false, refreshGeneration));

  const reportBackgroundDefect = (defect: unknown) =>
    Effect.sync(() => {
      currentContext = undefined;
    }).pipe(
      Effect.andThen(
        Effect.logError("git-info background task defect", defect),
      ),
    );

  const poll = (ctx: ExtensionContext, pollGeneration: number) =>
    Effect.suspend(() =>
      pollGeneration === generation
        ? refreshIfIdle(ctx, pollGeneration)
        : Effect.fail("stale polling session"),
    ).pipe(
      Effect.repeat(Schedule.fixed(pollIntervalMs)),
      Effect.catch(() => Effect.void),
      Effect.delay(pollIntervalMs),
      Effect.asVoid,
    );

  const forkBackground = (effect: Effect.Effect<void, never, CommandRunner>) =>
    getRuntime().runFork(
      effect.pipe(Effect.catchDefect(reportBackgroundDefect)),
    );

  const refreshInBackground = (ctx: ExtensionContext) => {
    forkBackground(refreshIfIdle(ctx));
  };

  const stopPolling = async (activeRuntime = runtime) => {
    const previousPollingFiber = pollingFiber;
    pollingFiber = undefined;
    if (previousPollingFiber && activeRuntime) {
      await activeRuntime.runPromise(Fiber.interrupt(previousPollingFiber));
    }
  };

  const stopRefreshListener = pi.events.on(REFRESH_CHANNEL, () => {
    if (currentContext && currentContext.mode === "tui") {
      refreshInBackground(currentContext);
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    const sessionGeneration = ++generation;
    queriedPrBranch = null;

    await stopPolling();
    if (sessionGeneration !== generation) return;
    if (ctx.mode !== "tui") {
      currentContext = undefined;
      return;
    }

    // Do not block Pi startup on GitHub/network I/O. The initial refresh publishes
    // state when it completes; polling continues to keep it current afterwards.
    refreshInBackground(ctx);
    pollingFiber = forkBackground(poll(ctx, sessionGeneration));
  });

  pi.on("input", (_event, ctx) => {
    if (ctx.mode === "tui") refreshInBackground(ctx);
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
    refreshInBackground(ctx);
  });

  pi.on("session_shutdown", async () => {
    stopRefreshListener();
    generation += 1;
    currentContext = undefined;
    const closing = runtime;
    await stopPolling(closing);
    runtime = undefined;
    await closing?.dispose();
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

      const files = await runEffect(getRuntime(), loadChangedFiles(ctx.cwd), {
        signal: ctx.signal,
        interruptMessage: "Loading changed files was cancelled.",
      });
      if (files === null) {
        ctx.ui.notify("Not a git repository", "warning");
        return;
      }
      if (files.length === 0) {
        ctx.ui.notify("Working tree is clean", "info");
        return;
      }

      await showChangedFiles(ctx, files);
    },
  });

  pi.registerCommand("pr", {
    description: "Look up pull request information for the current branch",
    handler: async (_args, ctx) => {
      await runEffect(getRuntime(), refresh(ctx, true), {
        signal: ctx.signal,
        interruptMessage: "Git and pull request refresh was cancelled.",
      });
      if (!state.isRepository) {
        ctx.ui.notify("Not a git repository", "warning");
      } else if (state.pullRequest) {
        ctx.ui.notify(
          `PR #${state.pullRequest.number}: ${state.pullRequest.url}`,
          "info",
        );
      } else {
        ctx.ui.notify(`No open PR found for ${state.branch}`, "info");
      }
    },
  });
}
