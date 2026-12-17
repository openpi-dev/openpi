import { readVerificationReceipt } from "../../web/protocol/review-verification.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  SessionManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { createTurnChangeRecorder } from "../../web/runtime/turn-changes.ts";
import {
  analyzeReviewResult,
  observeReviewFile,
  verificationObserver,
} from "../../web/runtime/verification-receipts.ts";

test("only structured success exits count, and native failure lines retain termination", () => {
  const command = "bun test a.test.ts";
  const content = "a.test.ts:\n1 pass\n0 fail\nCommand exited with code 0";
  assert.equal(
    analyzeReviewResult(command, { content, isError: false }).exitCode,
    undefined,
  );
  for (const [line, termination] of [
    ["Command aborted", "cancelled"],
    ["Command timed out after 10 seconds", "timeout"],
    ["Command exited with code 2", "exited"],
  ]) {
    const result = analyzeReviewResult(command, {
      content: line,
      isError: true,
    });
    assert.equal(result.termination, termination);
    assert.equal(result.exitCode, termination === "exited" ? 2 : undefined);
  }
  const pass =
    "a.test.ts:\n(pass) works\n1 pass\n0 fail\nRan 1 test across 1 file.";
  for (const output of [pass, "a.test.ts:\n0 pass\n1 fail"]) {
    const result = analyzeReviewResult(command, {
      content: pass,
      isError: false,
      structuredContent: { exit_code: 0, output },
    });
    assert.equal(
      result.executionInconclusive,
      output === pass ? undefined : true,
    );
  }
  for (const details of [
    { exitCode: 1 },
    { truncation: { truncated: true } },
    { timedOut: true },
  ]) {
    const result = analyzeReviewResult(command, {
      content,
      isError: false,
      details,
      structuredContent: { exit_code: 0 },
    });
    assert.equal(result.executionInconclusive, true);
  }
  for (const text of [
    "0 pass\n1 skip",
    "No tests found",
    "0 pass\n0 fail",
    "1..0",
  ]) {
    assert.equal(
      analyzeReviewResult(command, {
        content: "a.test.ts:\n" + text,
        isError: false,
        structuredContent: { exit_code: 0 },
      }).executionInconclusive,
      true,
    );
  }
});
test("write, check and edit share actual sequence, drift is recorded, and shutdown or persistence failure cannot change tools", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "review-receipts-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const manager = SessionManager.inMemory(cwd);
  const recorder = createTurnChangeRecorder(manager, cwd);
  const events = new Map<
    string,
    ((event: unknown, ctx: { cwd: string }) => unknown)[]
  >();
  for (const extension of [
    recorder.extension,
    verificationObserver(manager, cwd, recorder.currentTurn, {
      getShellPath: () => undefined,
      getShellCommandPrefix: () => undefined,
    }),
  ]) {
    if (typeof extension === "function")
      throw Error("inline extension required");
    extension.factory({
      getAllTools: () => [{ name: "bash", sourceInfo: { source: "builtin" } }],
      on(name: string, handler: (e: unknown) => unknown) {
        events.set(name, [...(events.get(name) ?? []), handler]);
      },
    } as ExtensionAPI);
  }
  async function emit(name: string, event: unknown = {}) {
    for (const handler of events.get(name) ?? [])
      assert.equal(await handler(event, { cwd }), undefined);
  }
  const message = { role: "user" as const, content: "test", timestamp: 1 };
  await emit("message_start", { message });
  manager.appendMessage(message);
  const path = "a.test.ts";
  const write = (id: string, content: string) =>
    recorder.writeTool.execute(
      id,
      { path, content },
      undefined,
      undefined,
      undefined!,
    );
  await write("write", "one");
  const call = {
    toolName: "bash",
    toolCallId: "test",
    input: { command: "bun test a.test.ts" },
  };
  const result = {
    ...call,
    isError: false,
    content: [{ type: "text", text: "a.test.ts:\n1 pass\n0 fail" }],
    structuredContent: { exit_code: 0, truncated: true },
  };
  await emit("tool_call", call);
  await writeFile(join(cwd, path), "external");
  await emit("tool_result", result);
  const entry = manager.getBranch().at(-1);
  assert.ok(
    entry?.type === "custom" && entry.customType === "openpi-web-verification",
  );
  const receipt = readVerificationReceipt(entry.data);
  assert.ok(receipt);
  assert.equal(receipt.startedSeq, 2);
  assert.equal(receipt.completedSeq, 3);
  assert.equal(receipt.exitCode, 0);
  assert.equal(receipt.truncated, true);
  assert.notEqual(receipt.targets[0].startHash, receipt.targets[0].endHash);
  assert.ok(!("command" in receipt));
  await write("edit", "two");
  assert.deepEqual(
    recorder.currentTurn()?.mutations.map((f) => f.seq),
    [1, 4],
  );
  const before = structuredClone(result);
  const append = t.mock.method(manager, "appendCustomEntry", () => {
    throw Error("disk full");
  });
  await emit("tool_call", call);
  await emit("tool_result", result);
  assert.equal(append.mock.callCount(), 1);
  assert.deepEqual(result, before);
  await emit("tool_call", call);
  await emit("session_shutdown");
  await emit("tool_result", result);
  assert.equal(append.mock.callCount(), 1);
  assert.equal(recorder.currentTurn(), undefined);
  await symlink(path, join(cwd, "alias"));
  assert.equal(await observeReviewFile(cwd, "alias"), undefined);
  assert.equal(await observeReviewFile(cwd, "../outside"), undefined);
});
