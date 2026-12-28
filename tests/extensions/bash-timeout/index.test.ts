import assert from "node:assert/strict";
import test from "node:test";
import { parseCodemodeSource } from "@earendil-works/pi-codemode";
import bashTimeout, {
  computeDeadlineCapSeconds,
  DEFAULT_BASH_TIMEOUT_SECONDS,
  DEFAULT_HEADLESS_CODEMODE_TIMEOUT_MS,
  formatDeadlineClampedTimeoutNote,
} from "../../../extensions/bash-timeout/index.ts";
import { boundChildSessionManagers } from "../../../extensions/shared/child-identity.ts";
import { resetSharedRelativeDeadline } from "../../../extensions/model-info/resource-meter.ts";

function harness() {
  const handlers = new Map<string, (event: never, ctx: never) => unknown>();
  bashTimeout({
    on(name: string, handler: (event: never, ctx: never) => unknown) {
      handlers.set(name, handler);
    },
  } as never);
  return {
    toolCall(event: unknown, ctx: { mode: string; sessionManager?: object }) {
      return handlers.get("tool_call")!(event as never, ctx as never);
    },
    toolResult(event: unknown) {
      return handlers.get("tool_result")!(
        event as never,
        { mode: "print" } as never,
      );
    },
  };
}

function bashCall(toolCallId: string, timeout?: number) {
  return {
    type: "tool_call",
    toolName: "bash",
    toolCallId,
    input: {
      command: "sleep 5",
      ...(timeout === undefined ? {} : { timeout }),
    },
  };
}

function bashResult(toolCallId: string, text: string, isError: boolean) {
  return {
    type: "tool_result",
    toolName: "bash",
    toolCallId,
    input: {},
    content: [{ type: "text", text }],
    isError,
  };
}

const TIMED_OUT = `Command timed out after ${DEFAULT_BASH_TIMEOUT_SECONDS} seconds`;

for (const mode of ["print", "json"]) {
  test(`injects the default timeout in ${mode} mode`, () => {
    const h = harness();
    const event = bashCall("tc-1");
    h.toolCall(event, { mode });
    assert.equal(event.input.timeout, 600);
  });
}

test("never overrides a timeout the model passed", () => {
  const h = harness();
  const event = bashCall("tc-1", 5);
  h.toolCall(event, { mode: "print" });
  assert.equal(event.input.timeout, 5);
});

for (const mode of ["tui", "rpc"]) {
  test(`leaves ${mode} mode untouched`, () => {
    const h = harness();
    const event = bashCall("tc-1");
    h.toolCall(event, { mode });
    assert.equal(event.input.timeout, undefined);
  });
}

test("ignores non-bash calls", () => {
  const h = harness();
  const event = bashCall("tc-1");
  event.toolName = "powershell";
  h.toolCall(event, { mode: "print" });
  assert.equal(event.input.timeout, undefined);
});

test("appends the note when an injected call times out", () => {
  const h = harness();
  h.toolCall(bashCall("tc-1"), { mode: "print" });
  const result = h.toolResult(
    bashResult("tc-1", `partial output\n${TIMED_OUT}`, true),
  );
  assert.ok(result);
  const content = (result as { content: { type: string; text?: string }[] })
    .content;
  assert.equal(content.length, 2);
  assert.match(content[1]!.text ?? "", /600-second/);
  assert.doesNotMatch(content[1]!.text ?? "", /120/);
});

test("bound children keep their limit and Pi 1.10 reports the applied duration", () => {
  const h = harness();
  const sessionManager = {};
  boundChildSessionManagers().add(sessionManager);
  const event = bashCall("child");
  h.toolCall(event, { mode: "json", sessionManager });
  assert.equal(event.input.timeout, 120);
  const result = h.toolResult(
    bashResult(
      "child",
      "Command timed out after 120 seconds. The shell exited with code 0 after 0.4 seconds, but background processes it started kept writing output until the timeout.",
      true,
    ),
  ) as { content: { text: string }[] };
  assert.match(result.content[1]!.text, /120-second/);
  assert.doesNotMatch(result.content[1]!.text, /600/);
});

test("a model-supplied timeout gets no note", () => {
  const h = harness();
  h.toolCall(bashCall("tc-1", 5), { mode: "print" });
  const result = h.toolResult(
    bashResult("tc-1", "Command timed out after 5 seconds", true),
  );
  assert.equal(result, undefined);
});

test("a successful injected call returns nothing", () => {
  const h = harness();
  h.toolCall(bashCall("tc-1"), { mode: "print" });
  const result = h.toolResult(bashResult("tc-1", "done", false));
  assert.equal(result, undefined);
});

test("nested bash waives default ONLY when proven under a bounded codemode parent", () => {
  const h = harness();
  // 1. Unknown/non-codemode nested caller keeps fail-closed default.
  const unknownParentCall = {
    ...bashCall("tc-ext/1"),
    parentToolCallId: "ext-1",
  };
  h.toolCall(unknownParentCall, { mode: "json" });
  assert.equal(unknownParentCall.input.timeout, DEFAULT_BASH_TIMEOUT_SECONDS);
  assert.equal(
    h.toolResult({
      ...bashResult("tc-ext/1", `partial\n${TIMED_OUT}`, true),
      parentToolCallId: "ext-1",
    }),
    undefined,
  );

  // 2. Proven bounded codemode parent waives silent default.
  const cmCall = {
    type: "tool_call",
    toolName: "codemode",
    toolCallId: "tc-cm",
    input: { code: "await tools.bash({ command: 'sleep 5' });" },
  };
  h.toolCall(cmCall, { mode: "json" });
  const nestedCall = { ...bashCall("tc-cm/1"), parentToolCallId: "tc-cm" };
  h.toolCall(nestedCall, { mode: "json" });
  assert.equal(nestedCall.input.timeout, undefined);
  h.toolResult({
    type: "tool_result",
    toolName: "codemode",
    toolCallId: "tc-cm",
    input: {},
    content: [{ type: "text", text: "Script completed" }],
    isError: false,
  });
});

test("computeDeadlineCapSeconds is strictly monotonically non-decreasing across all remaining budgets", () => {
  const now = 100_000;
  let prev = 0;
  for (const remSec of [
    0, 1, 2, 5, 10, 11, 20, 44, 45, 46, 47, 50, 55, 56, 60, 120, 300,
  ]) {
    const cap = computeDeadlineCapSeconds(
      {
        kind: "absolute",
        deadlineMonoMs: now + remSec * 1_000,
        budgetMs: 600_000,
      },
      now,
    );
    assert.ok(
      cap >= prev,
      `cap dropped at remainingSec=${remSec}: ${cap} < ${prev}`,
    );
    prev = cap;
  }
  assert.equal(
    computeDeadlineCapSeconds(
      { kind: "absolute", deadlineMonoMs: now + 46_000, budgetMs: 600_000 },
      now,
    ),
    10,
  );
  assert.equal(
    computeDeadlineCapSeconds(
      { kind: "absolute", deadlineMonoMs: now + 60_000, budgetMs: 600_000 },
      now,
    ),
    15,
  );
});

test("injects bounded timeout_ms into headless codemode without overriding explicit @options", () => {
  const h = harness();
  const cmEvent = {
    type: "tool_call",
    toolName: "codemode",
    toolCallId: "cm-1",
    input: { code: "return 42;" },
  };
  h.toolCall(cmEvent, { mode: "json" });
  assert.equal(
    cmEvent.input.code,
    `// @options: {"timeout_ms":${DEFAULT_HEADLESS_CODEMODE_TIMEOUT_MS}}\nreturn 42;`,
  );

  // Explicit @options header is preserved verbatim.
  const explicit = {
    type: "tool_call",
    toolName: "codemode",
    toolCallId: "cm-2",
    input: { code: '// @options: {"timeout_ms":90000}\nreturn 1;' },
  };
  h.toolCall(explicit, { mode: "json" });
  assert.equal(
    explicit.input.code,
    '// @options: {"timeout_ms":90000}\nreturn 1;',
  );
});

test("clamps bash and codemode timeouts against an external deadline with safety reserve", () => {
  const prev = process.env.OPENPI_TIME_BUDGET_SEC;
  resetSharedRelativeDeadline();
  try {
    process.env.OPENPI_TIME_BUDGET_SEC = "900";
    const bounded = bashCall("bounded");
    harness().toolCall(bounded, { mode: "print" });
    assert.equal(bounded.input.timeout, 120);
    resetSharedRelativeDeadline();
    process.env.OPENPI_TIME_BUDGET_SEC = "90";
    const h = harness();
    // 90s budget - 45s reserve = 45s cap (clamps even a model-supplied 300s timeout).
    const bashEvent = bashCall("tc-dl", 300);
    h.toolCall(bashEvent, { mode: "print" });
    assert.ok(
      typeof bashEvent.input.timeout === "number" &&
        bashEvent.input.timeout >= 40 &&
        bashEvent.input.timeout <= 45,
      `expected clamped timeout ~45s, got ${bashEvent.input.timeout}`,
    );

    const cmEvent = {
      type: "tool_call",
      toolName: "codemode",
      toolCallId: "cm-dl",
      input: { code: "return 1;" },
    };
    h.toolCall(cmEvent, { mode: "json" });
    assert.ok(
      (parseCodemodeSource(cmEvent.input.code).options.timeoutMs ?? 0) <=
        45_000,
    );

    // Existing @options header (exact Pi prefix) AND non-Pi spacing variants (`//@options:` / `//  @options:`)
    // must all parse to a bounded timeoutMs under Pi's real parseCodemodeSource.
    for (const raw of [
      '// @options: {"max_output_tokens":4000,"timeout_ms":300000}\nreturn 2;',
      '//@options: {"timeout_ms":300000}\nreturn 3;',
      '//  @options: {"timeout_ms":300000}\nreturn 4;',
    ]) {
      const ev = {
        type: "tool_call",
        toolName: "codemode",
        toolCallId: "cm-dl-opts",
        input: { code: raw },
      };
      h.toolCall(ev, { mode: "json" });
      const parsed = parseCodemodeSource(ev.input.code);
      assert.ok(
        parsed.options.timeoutMs !== undefined &&
          parsed.options.timeoutMs >= 40_000 &&
          parsed.options.timeoutMs <= 45_000,
        `expected Pi parseCodemodeSource timeoutMs in 40-45s for ${JSON.stringify(raw)}, got ${parsed.options.timeoutMs}`,
      );
    }

    // Clamped bash timeout reports the actual clamped duration instead of the default note.
    const clampedSec = bashEvent.input.timeout as number;
    const clampedResult = h.toolResult(
      bashResult(
        "tc-dl",
        `partial\nCommand timed out after ${clampedSec} seconds`,
        true,
      ),
    ) as { content: { text: string }[] } | undefined;
    assert.equal(
      clampedResult?.content[1]?.text,
      formatDeadlineClampedTimeoutNote(clampedSec),
    );
  } finally {
    resetSharedRelativeDeadline();
    if (prev === undefined) delete process.env.OPENPI_TIME_BUDGET_SEC;
    else process.env.OPENPI_TIME_BUDGET_SEC = prev;
  }

  // Remaining time below 10s never grants a floor exceeding remaining budget.
  const prevAt = process.env.OPENPI_DEADLINE_AT_MS;
  process.env.OPENPI_DEADLINE_AT_MS = String(Date.now() + 5_000);
  try {
    const hShort = harness();
    const shortBash = bashCall("tc-short");
    hShort.toolCall(shortBash, { mode: "print" });
    assert.ok(
      typeof shortBash.input.timeout === "number" &&
        shortBash.input.timeout >= 1 &&
        shortBash.input.timeout <= 4,
      `expected short timeout <= 4s, got ${shortBash.input.timeout}`,
    );
  } finally {
    if (prevAt === undefined) delete process.env.OPENPI_DEADLINE_AT_MS;
    else process.env.OPENPI_DEADLINE_AT_MS = prevAt;
  }
});
