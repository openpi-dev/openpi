import { spawn as nodeSpawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const moduleRequire =
  typeof require === "function" && typeof __filename === "string"
    ? require
    : createRequire(import.meta.url);
const requireLocal = (relPath: string) =>
  moduleRequire(resolve(MODULE_DIR, relPath));

const PI_CODING_AGENT_ENTRY_ENV = "OPENPI_PI_CODING_AGENT_ENTRY";

let cachedPiEntryMod:
  | typeof import("../../web/host/pi-coding-agent-entry.ts")
  | undefined;
const getPiEntryMod = () =>
  (cachedPiEntryMod ??= requireLocal(
    "../../web/host/pi-coding-agent-entry.ts",
  ) as typeof import("../../web/host/pi-coding-agent-entry.ts"));

let cachedTerminalTextMod:
  | typeof import("../shared/terminal-text.ts")
  | undefined;
const getTerminalTextMod = () =>
  (cachedTerminalTextMod ??= requireLocal(
    "../shared/terminal-text.ts",
  ) as typeof import("../shared/terminal-text.ts"));

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const WEB_ERROR_TAIL_MAX_BYTES = 8 * 1024;

interface WebProcessErrorStream {
  on(event: "data", listener: (chunk: Buffer | string) => void): this;
  removeListener(
    event: "data",
    listener: (chunk: Buffer | string) => void,
  ): this;
}

export interface WebProcess {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly stderr: WebProcessErrorStream | null;
  once(event: "error", listener: (error: Error) => void): this;
  once(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  kill(signal?: NodeJS.Signals): boolean;
}

interface SpawnWebOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  shell: false;
  stdio: ["inherit", "inherit", "pipe"];
}

function webProcessEnvironment(
  cwd: string,
  piCodingAgentEntry: string | undefined,
) {
  const environment: NodeJS.ProcessEnv = { ...process.env, PWD: cwd };
  delete environment.OLDPWD;
  delete environment.INIT_CWD;
  delete environment.PI_SESSION_ID;
  delete environment.PI_SESSION_FILE;
  if (piCodingAgentEntry) {
    environment[PI_CODING_AGENT_ENTRY_ENV] = piCodingAgentEntry;
  } else {
    delete environment[PI_CODING_AGENT_ENTRY_ENV];
  }
  return environment;
}

export interface WebCommandDependencies {
  entrypoint: string;
  spawn(command: string, args: string[], options: SpawnWebOptions): WebProcess;
  writeStderr(chunk: Buffer | string): void;
  clearTerminal(): void;
  holdParentSigint(): () => void;
  resolvePiCodingAgentEntry(): string | undefined;
  shutdownTimeoutMs: number;
}

type WebExit =
  | {
      kind: "close";
      code: number | null;
      signal: NodeJS.Signals | null;
      errorDetail?: string;
    }
  | { kind: "error"; error: Error };

interface ActiveWebProcess {
  child: WebProcess;
  closed: Promise<void>;
}

const defaultDependencies: WebCommandDependencies = {
  entrypoint: fileURLToPath(new URL("../../bin/openpi.js", import.meta.url)),
  spawn(command, args, options) {
    return nodeSpawn(command, args, options);
  },
  writeStderr(chunk) {
    process.stderr.write(chunk);
  },
  clearTerminal() {
    process.stdout.write("\u001b[2J\u001b[H");
  },
  holdParentSigint() {
    const keepPiAlive = () => {};
    process.on("SIGINT", keepPiAlive);
    return () => process.removeListener("SIGINT", keepPiAlive);
  },
  resolvePiCodingAgentEntry: () =>
    getPiEntryMod().resolvePiCodingAgentEntry({ source: "host" }),
  shutdownTimeoutMs: DEFAULT_SHUTDOWN_TIMEOUT_MS,
};

function delay(milliseconds: number) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref();
  });
}

function boundedUtf8Tail(text: string, maxBytes: number) {
  let bytes = 0;
  let start = text.length;
  for (const character of Array.from(text).reverse()) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > maxBytes) break;
    bytes += characterBytes;
    start -= character.length;
  }
  return text.slice(start);
}

function actionableWebError(stderr: string) {
  const lines = stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const newestFirst = [...lines].reverse();
  return (
    newestFirst.find((line) =>
      line.includes("Failed to start OpenPI Web Workbench:"),
    ) ?? newestFirst.find((line) => /^(?:Error|Failed):/u.test(line))
  );
}

async function stopWebProcess(active: ActiveWebProcess, timeoutMs: number) {
  if (active.child.exitCode !== null || active.child.signalCode !== null)
    return;
  active.child.kill("SIGTERM");
  const timedOut = await Promise.race([
    active.closed.then(() => false),
    delay(timeoutMs).then(() => true),
  ]);
  if (!timedOut) return;
  if (active.child.exitCode === null && active.child.signalCode === null) {
    active.child.kill("SIGKILL");
    await Promise.race([active.closed, delay(timeoutMs)]);
  }
}

function runWebInForeground(
  ctx: ExtensionCommandContext,
  dependencies: WebCommandDependencies,
  setActive: (active: ActiveWebProcess | undefined) => void,
  isShuttingDown: () => boolean,
  piCodingAgentEntry: string,
) {
  return ctx.ui.custom<WebExit>((tui, _theme, _keybindings, done) => {
    let finished = false;
    let tuiStopped = false;
    let stderrTail = "";
    let childStderr: WebProcessErrorStream | null | undefined;
    let resolveClosed = () => {};
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const sanitizer = new (getTerminalTextMod().TerminalTextSanitizer)();
    const releaseParentSigint = dependencies.holdParentSigint();
    const captureStderr = (chunk: Buffer | string) => {
      dependencies.writeStderr(chunk);
      stderrTail = boundedUtf8Tail(
        `${stderrTail}${sanitizer.push(String(chunk))}`,
        WEB_ERROR_TAIL_MAX_BYTES,
      );
    };

    const finish = (result: WebExit) => {
      if (finished) return;
      finished = true;
      childStderr?.removeListener("data", captureStderr);
      releaseParentSigint();
      setActive(undefined);
      resolveClosed();
      if (tuiStopped && !isShuttingDown()) {
        tui.start();
        tui.requestRender(true);
      }
      done(result);
    };

    try {
      tui.stop();
      tuiStopped = true;
      dependencies.clearTerminal();
      dependencies.writeStderr(
        "Starting OpenPI Web Workbench… Ctrl+C to stop.\n",
      );
      const childCwd = dirname(dependencies.entrypoint);
      const child = dependencies.spawn(
        process.execPath,
        [dependencies.entrypoint, "web", "--no-workspace"],
        {
          cwd: childCwd,
          env: webProcessEnvironment(childCwd, piCodingAgentEntry),
          shell: false,
          stdio: ["inherit", "inherit", "pipe"],
        },
      );
      childStderr = child.stderr;
      childStderr?.on("data", captureStderr);
      setActive({ child, closed });
      child.once("error", (error) => finish({ kind: "error", error }));
      child.once("close", (code, signal) =>
        finish({
          kind: "close",
          code,
          signal,
          errorDetail: actionableWebError(stderrTail),
        }),
      );
    } catch (error) {
      finish({
        kind: "error",
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }

    return { render: () => [], invalidate: () => {} };
  });
}

export default function web(
  pi: ExtensionAPI,
  dependencies: WebCommandDependencies = defaultDependencies,
) {
  let active: ActiveWebProcess | undefined;
  let running = false;
  let shuttingDown = false;

  pi.on("session_start", () => {
    shuttingDown = false;
  });

  pi.on("session_shutdown", async () => {
    shuttingDown = true;
    if (active) {
      await stopWebProcess(active, dependencies.shutdownTimeoutMs);
    }
  });

  pi.registerCommand("web", {
    description:
      "Open the separate OpenPI Web Workbench in this terminal until Ctrl+C",
    handler: async (args, ctx) => {
      if (args.trim()) {
        ctx.ui.notify("Usage: /web", "warning");
        return;
      }
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/web requires the interactive TUI.", "warning");
        return;
      }
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        ctx.ui.notify(
          "Wait until the current Pi Session is idle before starting /web.",
          "warning",
        );
        return;
      }
      if (running) {
        ctx.ui.notify("OpenPI Web Workbench is already running.", "warning");
        return;
      }
      const piCodingAgentEntry = dependencies.resolvePiCodingAgentEntry();
      if (!piCodingAgentEntry) {
        ctx.ui.notify(
          getPiEntryMod().missingPiCodingAgentDiagnostic(),
          "error",
        );
        return;
      }

      running = true;
      try {
        const result = await runWebInForeground(
          ctx,
          dependencies,
          (next) => {
            active = next;
          },
          () => shuttingDown,
          piCodingAgentEntry,
        );
        if (shuttingDown) return;
        if (result.kind === "error") {
          ctx.ui.notify(
            `Failed to start OpenPI Web Workbench: ${result.error.message}`,
            "error",
          );
          return;
        }
        if (result.signal !== null) {
          ctx.ui.notify(
            `OpenPI Web Workbench was terminated by ${result.signal}.`,
            "error",
          );
          return;
        }
        if (result.code !== 0) {
          ctx.ui.notify(
            result.errorDetail ??
              `OpenPI Web Workbench exited with code ${result.code ?? "unknown"}.`,
            "error",
          );
          return;
        }
        ctx.ui.notify("OpenPI Web Workbench stopped.", "info");
      } finally {
        active = undefined;
        running = false;
      }
    },
  });
}
