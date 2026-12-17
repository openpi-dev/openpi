import { reviewContextHash } from "../../web/runtime/verification-receipts.ts";
import { createHash } from "node:crypto";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { SessionManager } from "@earendil-works/pi-coding-agent";

// Synthetic projection data. Actual runner output is exercised in turn-changes.test.ts.
export function recordReviewFixture(
  manager: SessionManager,
  path: string,
  text: string,
  verify = true,
) {
  const sessionId = manager.getSessionId();
  const promptEntryId = manager.appendMessage({
    role: "user",
    content: "Review fixture",
    timestamp: 1,
  });
  const id = "write-" + promptEntryId;
  const afterHash = createHash("sha256").update(text).digest("hex");
  manager.appendMessage(
    fauxAssistantMessage(
      fauxToolCall("write", { path, content: text }, { id }),
      { stopReason: "toolUse" },
    ),
  );
  manager.appendMessage({
    role: "toolResult",
    toolName: "write",
    toolCallId: id,
    content: [{ type: "text", text: "written" }],
    isError: false,
    timestamp: 2,
  });
  if (verify) {
    const toolCallId = "check-" + promptEntryId;
    manager.appendMessage(
      fauxAssistantMessage(
        fauxToolCall(
          "bash",
          { command: "bun test " + path },
          { id: toolCallId },
        ),
        { stopReason: "toolUse" },
      ),
    );
    manager.appendCustomEntry("openpi-web-verification", {
      version: 1,
      sessionId,
      promptEntryId,
      toolCallId,
      startedSeq: 2,
      completedSeq: 3,
      contextHash: reviewContextHash(manager.getCwd(), "bun test " + path),
      kind: "test",
      counts: { passed: 1, failed: 0, skipped: 0 },
      outcome: "passed",
      exitCode: 0,
      termination: "exited",
      truncated: false,
      targets: [
        {
          path,
          mutationPrompt: promptEntryId,
          mutationSeq: 1,
          startHash: afterHash,
          endHash: afterHash,
        },
      ],
    });
    manager.appendMessage({
      role: "toolResult",
      toolName: "bash",
      toolCallId,
      content: [
        {
          type: "text",
          text:
            path +
            ":\n(pass) fixture\n1 pass\n0 fail\nRan 1 test across 1 file.",
        },
      ],
      isError: false,
      timestamp: 3,
    });
  }
  manager.appendCustomEntry("openpi-web-turn-changes", {
    version: 2,
    source: "file-tools",
    sessionId,
    promptEntryId,
    state: "complete",
    fileCount: 1,
    files: [
      {
        path,
        status: "modified",
        diff: "",
        diffTruncated: false,
        additions: 0,
        deletions: 0,
      },
    ],
    additions: 0,
    deletions: 0,
    mutations: [{ path, seq: 1, toolCallId: id, afterHash }],
  });
}
