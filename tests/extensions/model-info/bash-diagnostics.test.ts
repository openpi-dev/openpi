import assert from "node:assert/strict";
import test from "node:test";
import {
  bashFailureEvidence,
  diagnoseBashFailure,
  formatPosixSignalDiagnostic,
  readCgroupOomSample,
} from "../../../extensions/model-info/bash-diagnostics.ts";
import modelInfo from "../../../extensions/model-info/index.ts";
import { extractShellExitCode } from "../../../extensions/model-info/verification-guard.ts";

const failure = {
  isError: true,
  content: [{ type: "text", text: "spawn bash ENOENT" }],
};

test("launch diagnostics distinguish missing cwd from unresolved executable without guessing the cause", () => {
  assert.match(
    diagnoseBashFailure(failure, process.cwd()) ?? "",
    /directory exists.*unconfirmed/,
  );
  assert.match(
    diagnoseBashFailure(failure, import.meta.filename) ?? "",
    /not a directory/,
  );
  assert.equal(
    diagnoseBashFailure(
      { ...failure, details: { exitCode: 127 } },
      process.cwd(),
    ),
    undefined,
  );
  assert.equal(
    diagnoseBashFailure(
      { ...failure, content: [...failure.content, ...failure.content] },
      process.cwd(),
    ),
    undefined,
  );
});

test("only terminal, consistent exit metadata supports signal diagnostics", () => {
  assert.equal(bashFailureEvidence({}, 137), 137);
  assert.equal(
    bashFailureEvidence({ details: { exitCode: 0 } }, 137),
    undefined,
  );
  assert.equal(
    bashFailureEvidence({ details: { truncation: { truncated: true } } }, 137),
    undefined,
  );
  assert.equal(formatPosixSignalDiagnostic(137, "win32"), undefined);
  assert.equal(formatPosixSignalDiagnostic(127), undefined);
  assert.equal(
    extractShellExitCode({ structuredContent: { exit_code: 0 } }),
    0,
  );
  for (const details of [
    { exitCode: 0 },
    { exitCode: 137.5 },
    { nonTerminal: true },
    { bashProcess: { state: "cancelled" } },
    { bashProcess: { state: "timed_out" } },
  ]) {
    const event = {
      ...failure,
      details,
      structuredContent: { exit_code: 137 },
    };
    assert.equal(extractShellExitCode(event), undefined);
    assert.equal(diagnoseBashFailure(event, process.cwd()), undefined);
  }
  assert.equal(
    diagnoseBashFailure(
      {
        ...failure,
        content: [{ type: "text", text: "Command exited with code 137" }],
      },
      process.cwd(),
    ),
    undefined,
  );
  assert.equal(
    diagnoseBashFailure(
      { ...failure, structuredContent: { exit_code: 137, truncated: true } },
      process.cwd(),
    ),
    undefined,
  );
  if (process.platform === "win32") return;
  for (const [code, name] of [
    [137, "SIGKILL"],
    [139, "SIGSEGV"],
    [134, "SIGABRT"],
    [152, "SIGXCPU"],
  ] as const) {
    assert.ok(
      formatPosixSignalDiagnostic(code)?.includes("consistent with " + name),
    );
  }
});

test("cgroup OOM deltas require matching scope and file identity and never attribute a kill to the command", () => {
  const sample = (counter: string, ino = 42n, group = "/job", v1 = false) =>
    readCgroupOomSample("linux", (file) => {
      const files: Record<string, string> = {
        "/proc/self/cgroup": v1 ? "4:memory:/job" : "0::" + group,
        "/proc/self/mountinfo":
          "51 24 0:50 / /sys/fs/cgroup rw - " +
          (v1 ? "cgroup cgroup rw,memory" : "cgroup2 cgroup rw"),
        ["/sys/fs/cgroup/job/" + (v1 ? "memory.oom_control" : "memory.events")]:
          "oom 3\noom_kill " + counter + "\n",
      };
      const content = files[file];
      return content === undefined ? undefined : { content, dev: 1n, ino };
    });
  const before = sample("9007199254740992");
  assert.ok(before);
  assert.equal(sample("1\noom_kill 2"), undefined);
  assert.equal(sample("1", 42n, "/x/../job"), undefined);
  assert.equal(sample("4", 42n, "/job", true)?.count, 4n);
  if (process.platform === "win32") return;
  const event = {
    ...failure,
    content: [{ type: "text", text: "Killed" }],
    structuredContent: { exit_code: 137 },
  };
  const observe = (after: typeof before | undefined) =>
    diagnoseBashFailure(event, process.cwd(), before, () => after);
  assert.match(
    observe(sample("9007199254740993")) ?? "",
    /consistent with SIGKILL.*oom_kill increased by 1 during this call\.$/,
  );
  for (const after of [
    before,
    sample("1"),
    sample("9007199254740993", 43n),
    undefined,
  ]) {
    assert.equal(observe(after), formatPosixSignalDiagnostic(137));
  }
});

test("fresh bash results project launch evidence without mutating Pi's original result", () => {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  modelInfo({
    on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) =>
      handlers.set(name, fn),
    events: { on() {}, emit() {} },
  } as never);
  const ctx = {
    cwd: process.cwd(),
    sessionManager: { getSessionId: () => "s", getLeafId: () => null },
    getContextUsage: () => undefined,
  };
  const call = {
    toolCallId: "b",
    toolName: "bash",
    input: { command: "echo hello" },
  };
  handlers.get("tool_call")!(call, ctx);
  const message = { role: "toolResult", ...call, ...failure, details: {} };
  const raw = structuredClone(message);
  assert.equal(handlers.get("tool_result")!(message, ctx), undefined);
  const result = handlers.get("turn_end")!(
    {
      turnIndex: 0,
      outcome: "completed",
      toolResults: [message],
      toolResultEntryIds: ["current"],
      entries: [],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "current", type: "message", message },
            messages: [message],
          },
        ],
      },
    },
    ctx,
  );
  assert.deepEqual(message, raw);
  assert.match(JSON.stringify(result ?? {}), /\[bash\] Spawn ENOENT/);
});
