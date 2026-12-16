import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import gitInfo from "../../../extensions/git-info/index.ts";
import {
  GIT_INFO_CHANNEL,
  type GitInfoState,
  isGitInfoState,
} from "../../../extensions/shared/dashboard-state.ts";

interface RegisteredCommand {
  handler: (args: string, ctx: ExtensionContext) => Promise<void>;
}

test("automatic refresh with a spaced fixture path stays local until /pr explicitly requests GitHub data", async () => {
  const root = mkdtempSync(join(tmpdir(), "git info explicit pr-"));
  const bin = join(root, "bin");
  const callLog = join(root, "gh-calls.log");
  mkdirSync(bin);

  const isWindows = process.platform === "win32";
  const gitPath = join(bin, isWindows ? "git.exe" : "git");
  const ghPath = join(bin, isWindows ? "gh.exe" : "gh");
  const commandRunner = join(root, "command-runner.cjs");
  if (isWindows) {
    // Direct Node spawning does not resolve .cmd fixtures without a shell, so
    // use copied Node executables with a per-process command shim instead.
    writeFileSync(
      commandRunner,
      `const { appendFileSync, writeFileSync } = require("node:fs");
// This preload must exit before Node tries to load Git's arguments as a file.
// Windows pipes are asynchronous: flush the fixture output before exiting.
const output = (text) => writeFileSync(1, text);
const command = /[\\\\/]git\\.exe$/i.test(process.execPath)
  ? "git"
  : /[\\\\/]gh\\.exe$/i.test(process.execPath)
    ? "gh"
    : null;
const args = [
  ...(process.argv[1]?.split(/[\\\\/]/).pop() ? [process.argv[1].split(/[\\\\/]/).pop()] : []),
  ...process.argv.slice(2),
];
if (command === "git") {
  const key = \`\${args[0] ?? ""} \${args[1] ?? ""}\`;
  if (key === "rev-parse --is-inside-work-tree") output("true\\n");
  else if (key === "branch --show-current") output("main\\n");
  else if (key === "rev-parse --short") output("abc123\\n");
  else if (key === "status --porcelain=v1") output(" M local.ts\\n?? new.ts\\n");
  else process.exitCode = 2;
  process.exit();
} else if (command === "gh") {
  appendFileSync(process.env.GH_CALL_LOG, args.join(" ") + "\\n");
  output("{\\"number\\":42,\\"url\\":\\"https://example.test/pr/42\\",\\"state\\":\\"OPEN\\",\\"isDraft\\":false}\\n");
  process.exit();
}
`,
    );
    copyFileSync(process.execPath, gitPath);
    copyFileSync(process.execPath, ghPath);
  } else {
    writeFileSync(
      gitPath,
      `#!/bin/sh
case "$1 $2" in
  "rev-parse --is-inside-work-tree") echo true ;;
  "branch --show-current") echo main ;;
  "rev-parse --short") echo abc123 ;;
  "status --porcelain=v1") printf ' M local.ts\\n?? new.ts\\n' ;;
  *) exit 2 ;;
esac
`,
    );
    chmodSync(gitPath, 0o755);
    writeFileSync(
      ghPath,
      `#!/bin/sh
printf '%s\\n' "$*" >> "$GH_CALL_LOG"
printf '%s\\n' '{"number":42,"url":"https://example.test/pr/42","state":"OPEN","isDraft":false}'
`,
    );
    chmodSync(ghPath, 0o755);
  }

  const previousPath = process.env.PATH;
  const previousLog = process.env.GH_CALL_LOG;
  const previousNodeOptions = process.env.NODE_OPTIONS;
  process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
  process.env.GH_CALL_LOG = callLog;
  if (isWindows) {
    process.env.NODE_OPTIONS = [
      previousNodeOptions,
      `--require=${JSON.stringify(commandRunner)}`,
    ]
      .filter(Boolean)
      .join(" ");
    // A freshly copied Node executable pays a one-time cold start on Windows
    // (image load and on-access scanning) that can exceed the extension's
    // 3s Git budget. Launch each fixture once, untimed, so the refresh under
    // test measures the extension rather than the fixture's first exec.
    for (const fixture of [gitPath, ghPath]) {
      execFileSync(fixture, ["rev-parse", "--is-inside-work-tree"], {
        env: { ...process.env, GH_CALL_LOG: join(root, "warmup.log") },
        stdio: "ignore",
      });
    }
  }

  const hooks = new Map<
    string,
    (event: unknown, ctx: ExtensionContext) => unknown
  >();
  const commands = new Map<string, RegisteredCommand>();
  const notifications: string[] = [];
  let resolveLocal!: (state: GitInfoState) => void;
  const localPublished = new Promise<GitInfoState>((resolve) => {
    resolveLocal = resolve;
  });

  const api = {
    events: {
      on: () => () => undefined,
      emit: (channel: string, value: unknown) => {
        if (channel === GIT_INFO_CHANNEL && isGitInfoState(value)) {
          resolveLocal(value);
        }
      },
    },
    on: (
      event: string,
      handler: (event: unknown, ctx: ExtensionContext) => unknown,
    ) => {
      hooks.set(event, handler);
    },
    registerCommand: (name: string, command: RegisteredCommand) => {
      commands.set(name, command);
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: root,
    mode: "tui",
    signal: undefined,
    ui: {
      notify: (message: string) => notifications.push(message),
    },
  } as unknown as ExtensionContext;

  gitInfo(api);

  try {
    await hooks.get("session_start")?.({}, ctx);
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const local = await Promise.race([
      localPublished,
      new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(
          () => reject(new Error("Timed out waiting for local git info")),
          5_000,
        );
      }),
    ]).finally(() => clearTimeout(timeoutHandle));
    assert.equal(
      local.isRepository,
      true,
      "the initial Git fixture refresh must recognize the repository",
    );
    assert.equal(local.branch, "main");
    assert.equal(local.changedFiles, 2);
    assert.equal(local.pullRequest, null);

    await commands.get("pr")?.handler("", ctx);

    assert.equal(existsSync(callLog), true);
    assert.deepEqual(readFileSync(callLog, "utf8").trim().split("\n"), [
      "pr view main --json number,url,state,isDraft",
    ]);
    assert.deepEqual(notifications, ["PR #42: https://example.test/pr/42"]);
  } finally {
    await hooks.get("session_shutdown")?.({}, ctx);
    process.env.PATH = previousPath;
    if (previousLog === undefined) delete process.env.GH_CALL_LOG;
    else process.env.GH_CALL_LOG = previousLog;
    if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previousNodeOptions;
    // Windows can keep a just-exited copied `gh.exe` handle open briefly.
    // Retry the bounded fixture cleanup instead of turning that OS race into
    // a failure after all assertions have passed.
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: process.platform === "win32" ? 10 : 0,
      retryDelay: 100,
    });
  }
});

test("rapid session starts do not leave a stale polling context", async () => {
  const root = process.cwd();
  const hooks = new Map<
    string,
    (event: unknown, ctx: ExtensionContext) => unknown
  >();
  let activeSession = 1;
  let staleReads = 0;
  let currentSessionReads = 0;
  const api = {
    events: {
      on: () => () => undefined,
      emit: () => undefined,
    },
    on: (
      event: string,
      handler: (event: unknown, ctx: ExtensionContext) => unknown,
    ) => {
      hooks.set(event, handler);
    },
    registerCommand: () => undefined,
  } as unknown as ExtensionAPI;
  const makeContext = (session: number) => {
    const ctx = {
      mode: "tui",
      signal: undefined,
      ui: { notify: () => undefined },
    } as Record<string, unknown>;
    Object.defineProperty(ctx, "cwd", {
      get: () => {
        if (session !== activeSession) {
          staleReads += 1;
          throw new Error(
            "This extension ctx is stale after session replacement",
          );
        }
        currentSessionReads += 1;
        return root;
      },
    });
    return ctx as unknown as ExtensionContext;
  };
  const start = (event: unknown, ctx: ExtensionContext) =>
    hooks.get("session_start")?.(event, ctx);
  const ctx1 = makeContext(1);

  gitInfo(api);
  try {
    await start({}, ctx1);
    await new Promise((resolve) => setTimeout(resolve, 100));

    activeSession = 10;
    const starts = Array.from({ length: 9 }, (_, index) =>
      start({}, makeContext(index + 2)),
    );
    await Promise.all(starts);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(currentSessionReads > 0, true);
    currentSessionReads = 0;
    staleReads = 0;
    await new Promise((resolve) => setTimeout(resolve, 6_000));

    assert.equal(currentSessionReads > 0, true);
    assert.equal(staleReads, 0);
  } finally {
    await hooks.get("session_shutdown")?.({}, makeContext(activeSession));
  }
});

test("invalidated context without session_shutdown terminates polling instead of looping forever", async () => {
  const root = tmpdir();
  const hooks = new Map<
    string,
    (event: unknown, ctx: ExtensionContext) => unknown
  >();
  let invalidated = false;
  let healthyReads = 0;
  let staleThrows = 0;
  let onHealthyRead: (() => void) | undefined;
  let onStaleThrow: (() => void) | undefined;
  const sawHealthyPoll = new Promise<void>((resolve) => {
    onHealthyRead = resolve;
  });
  const sawStalePoll = new Promise<void>((resolve) => {
    onStaleThrow = resolve;
  });

  const api = {
    events: {
      on: () => () => undefined,
      emit: () => undefined,
    },
    on: (
      event: string,
      handler: (event: unknown, ctx: ExtensionContext) => unknown,
    ) => {
      hooks.set(event, handler);
    },
    registerCommand: () => undefined,
  } as unknown as ExtensionAPI;

  const ctx = {
    mode: "tui",
    signal: undefined,
    ui: { notify: () => undefined },
  } as Record<string, unknown>;
  Object.defineProperty(ctx, "cwd", {
    get: () => {
      if (invalidated) {
        staleThrows += 1;
        onStaleThrow?.();
        throw new Error(
          "This extension ctx is stale after session replacement or reload.",
        );
      }
      healthyReads += 1;
      if (healthyReads >= 2) onHealthyRead?.();
      return root;
    },
  });

  gitInfo(api, { pollIntervalMs: 25 });
  try {
    await hooks.get("session_start")?.({}, ctx as unknown as ExtensionContext);
    // Synchronize on at least two healthy refreshes (initial + first scheduled poll) before invalidating.
    await sawHealthyPoll;
    invalidated = true;
    // Synchronize on actually hitting the invalidated poll defect (never passing vacuously on 0).
    await sawStalePoll;
    assert.equal(staleThrows, 1);
    await new Promise((resolve) => setTimeout(resolve, 160));
    assert.equal(
      staleThrows,
      1,
      `expected polling to stop permanently after first stale throw, got ${staleThrows}`,
    );
  } finally {
    await hooks.get("session_shutdown")?.({}, {
      cwd: root,
      mode: "tui",
      signal: undefined,
      ui: { notify: () => undefined },
    } as unknown as ExtensionContext);
  }
});

test("non-tui sessions skip automatic dashboard git polling while keeping explicit /pr available", async () => {
  const hooks = new Map<
    string,
    (event: unknown, ctx: ExtensionContext) => unknown
  >();
  const commands = new Map<string, RegisteredCommand>();
  let cwdReads = 0;

  const api = {
    events: {
      on: () => () => undefined,
      emit: () => undefined,
    },
    on: (
      event: string,
      handler: (event: unknown, ctx: ExtensionContext) => unknown,
    ) => {
      hooks.set(event, handler);
    },
    registerCommand: (name: string, command: RegisteredCommand) => {
      commands.set(name, command);
    },
  } as unknown as ExtensionAPI;

  const headlessCtx = {
    mode: "print",
    signal: undefined,
    ui: { notify: () => undefined },
  } as Record<string, unknown>;
  Object.defineProperty(headlessCtx, "cwd", {
    get: () => {
      cwdReads += 1;
      return tmpdir();
    },
  });

  gitInfo(api, { pollIntervalMs: 25 });
  try {
    const typedCtx = headlessCtx as unknown as ExtensionContext;
    await hooks.get("session_start")?.({}, typedCtx);
    await hooks.get("input")?.({}, typedCtx);
    await hooks.get("tool_execution_end")?.({}, typedCtx);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(cwdReads, 0);

    await commands.get("pr")?.handler("", typedCtx);
    assert.equal(cwdReads > 0, true);
  } finally {
    await hooks.get("session_shutdown")?.(
      {},
      headlessCtx as unknown as ExtensionContext,
    );
  }
});

test("read-only tool_execution_end skips background git refresh while mutating tools still refresh", async () => {
  const hooks = new Map<
    string,
    (event: unknown, ctx: ExtensionContext) => unknown
  >();
  let cwdReads = 0;

  const api = {
    events: {
      on: () => () => undefined,
      emit: () => undefined,
    },
    on: (
      event: string,
      handler: (event: unknown, ctx: ExtensionContext) => unknown,
    ) => {
      hooks.set(event, handler);
    },
    registerCommand: () => undefined,
  } as unknown as ExtensionAPI;

  const tuiCtx = {
    mode: "tui",
    signal: undefined,
    ui: { notify: () => undefined },
  } as Record<string, unknown>;
  Object.defineProperty(tuiCtx, "cwd", {
    get: () => {
      cwdReads += 1;
      return tmpdir();
    },
  });

  gitInfo(api, { pollIntervalMs: 60_000 });
  try {
    const typedCtx = tuiCtx as unknown as ExtensionContext;
    for (const toolName of [
      "read",
      "grep",
      "find",
      "ls",
      "git_show",
      "git_diff",
      "git_log",
    ]) {
      await hooks.get("tool_execution_end")?.({ toolName }, typedCtx);
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(
      cwdReads,
      0,
      "read-only tools must not trigger background git refresh",
    );

    await hooks.get("tool_execution_end")?.({ toolName: "edit" }, typedCtx);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(
      cwdReads > 0,
      true,
      "mutating tools must still trigger background git refresh",
    );
  } finally {
    await hooks.get("session_shutdown")?.(
      {},
      tuiCtx as unknown as ExtensionContext,
    );
  }
});
