import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

import {
  createBashToolDefinition,
  type ExtensionAPI,
  type ExtensionToolContext,
  getShellConfig,
  type ToolLoadout,
} from "@earendil-works/pi-coding-agent";

function groupStopped(pid: number) {
  try {
    process.kill(-pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export async function runTrialShell(
  command: string,
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = 120_000,
  options?: {
    shellPath?: string;
    env?: NodeJS.ProcessEnv;
    onData?: (chunk: Buffer) => void;
  },
) {
  const windows = process.platform === "win32";
  if (signal?.aborted)
    return {
      termination: "cancelled" as const,
      code: null,
      output: "",
      quiescent: !windows,
    };
  const { shell, args } = getShellConfig(options?.shellPath);
  const child = spawn(shell, [...args, command], {
    env: options?.env,
    cwd,
    detached: !windows,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const chunks: Buffer[] = [];
  const onData = options?.onData ?? ((chunk: Buffer) => chunks.push(chunk));
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  let termination: "cancelled" | "timeout" | undefined;
  let killTree: Promise<boolean> | undefined;
  let deadline: NodeJS.Timeout | undefined;
  const pid = child.pid;
  const { promise, resolve, reject } = Promise.withResolvers<number | null>();
  child.once("error", reject);
  child.once("close", resolve);
  const stop = (reason: "cancelled" | "timeout") => {
    if (termination) return;
    termination = reason;
    // Escaped descendants can hold the pipes open even after the shell exits.
    deadline = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      resolve(null);
      killTree = Promise.resolve(false);
    }, 2_000);
    killTree = (async () => {
      if (!pid) return false;
      try {
        if (windows)
          await promisify(execFile)(
            "taskkill",
            ["/PID", String(pid), "/T", "/F"],
            { timeout: 1500 },
          );
        else process.kill(-pid, "SIGKILL");
        return true;
      } catch {
        child.kill("SIGKILL");
        return false;
      }
    })();
  };
  const onAbort = () => stop("cancelled");
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => stop("timeout"), timeoutMs);
  try {
    const code = await promise;
    const killed = killTree ? await killTree : true;
    const quiescent = !windows && killed && !!pid && groupStopped(pid);
    return {
      code,
      termination,
      quiescent,
      output: Buffer.concat(chunks).toString("utf8"),
    };
  } finally {
    clearTimeout(timer);
    clearTimeout(deadline);
    signal?.removeEventListener("abort", onAbort);
  }
}

// Preserve Pi's nested hooks, argument validation, shell environment and
// output limits. Only the executor owning this exact invocation can publish
// termination evidence. Other Bash calls retain their original executor.
export function createTrialDispatcher(pi: ExtensionAPI) {
  type Evidence = Awaited<ReturnType<typeof runTrialShell>>;
  type Request = {
    command: string;
    cwd: string;
    ctx: ExtensionToolContext;
    authorize: () => void;
    evidence?: Evidence;
  };
  const current = new AsyncLocalStorage<Request>();
  const wrapped = new WeakSet<object>();
  return {
    prepareLoadout({ registered }: ToolLoadout) {
      const bash = registered.find((tool) => tool.name === "bash");
      if (!bash || wrapped.has(bash)) return;
      const execute = bash.execute;
      bash.execute = async (id, params, signal, update, ...rest) => {
        const request = current.getStore();
        if (!request)
          return execute.call(bash, id, params, signal, update, ...rest);
        const source = pi
          .getAllTools()
          .find((tool) => tool.name === "bash")?.sourceInfo;
        if (
          source?.source !== "builtin" ||
          source.path !== "builtin:bash" ||
          (params as { command?: unknown }).command !== request.command
        )
          throw new Error("Trial requires an unchanged native Bash call.");
        const settings = pi.getSettings();
        const owned = createBashToolDefinition(request.cwd, {
          commandPrefix: settings.shellCommandPrefix,
          operations: {
            async exec(command, _cwd, options) {
              request.authorize();
              const result = await runTrialShell(
                command,
                request.cwd,
                options.signal,
                120_000,
                {
                  shellPath: settings.shellPath,
                  env: options.env,
                  onData: options.onData,
                },
              );
              request.evidence = result;
              return { exitCode: result.code };
            },
          },
        });
        return owned.execute(
          id,
          { command: request.command, timeout: 120 },
          signal,
          update,
          request.ctx,
        );
      };
      wrapped.add(bash);
      return undefined;
    },
    async run(
      ctx: ExtensionToolContext,
      cwd: string,
      command: string,
      authorize: () => void,
      signal?: AbortSignal,
    ) {
      const request: Request = { ctx, cwd, command, authorize };
      const outcome = await current.run(request, () =>
        ctx.executeTool("bash", { command, timeout: 120 }, { signal }),
      );
      return { outcome, evidence: request.evidence };
    },
  };
}
