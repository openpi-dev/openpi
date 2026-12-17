import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

function groupStopped(pid: number) {
  try {
    process.kill(-pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

// Only used by direct execution contexts without Pi's bash executor.
export async function runTrialShell(
  command: string,
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = 120_000,
) {
  if (signal?.aborted)
    return {
      termination: "cancelled" as const,
      code: null,
      output: "",
      quiescent: true,
    };
  const windows = process.platform === "win32";
  const child = spawn("sh", ["-c", command], {
    cwd,
    detached: !windows,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const chunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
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
    const quiescent = killed && !!pid && (windows || groupStopped(pid));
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
