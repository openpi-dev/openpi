import assert from "node:assert/strict";
import test from "node:test";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import {
  createResourceMeterTracker,
  estimateToolResultsTokens,
} from "../../../extensions/model-info/resource-meter.ts";

function textToolResult(chars: number): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: "tc-1",
    toolName: "bash",
    content: [{ type: "text", text: "x".repeat(chars) }],
    isError: false,
    timestamp: 0,
  };
}

test("short low-context turns emit zero resource meter noise", () => {
  const tracker = createResourceMeterTracker();
  const line = tracker.observe({
    contextTokens: 8_000,
    toolResultsTokens: estimateToolResultsTokens([textToolResult(4_000)]),
    contextWindow: 500_000,
    turnIndex: 2,
    cachePercent: 90,
    cost: 0.004,
    elapsedMs: 5_000,
  });
  assert.equal(line, null);
});

test("crossing a token or window threshold emits once per cycle and resets on compaction", () => {
  const tracker = createResourceMeterTracker();

  const first = tracker.observe({
    contextTokens: 26_000,
    toolResultsTokens: estimateToolResultsTokens([textToolResult(32_000)]), // +8k -> 34k >= 32k
    contextWindow: 500_000,
    turnIndex: 3,
    cachePercent: 88.4,
    cost: 0.145,
    elapsedMs: 18_200,
  });
  assert.equal(
    first,
    "[resources] context ~34k/500k (7%) · turn 4 · cached 88% · branch ~$0.14 · elapsed 18s",
  );

  // Staying between 32k and 64k does not re-emit on subsequent turns.
  const duplicate = tracker.observe({
    contextTokens: 45_000,
    toolResultsTokens: 2_000,
    contextWindow: 500_000,
    turnIndex: 4,
    cachePercent: 91,
    cost: 0.19,
    elapsedMs: 25_000,
  });
  assert.equal(duplicate, null);

  // Crossing 50% on a smaller window emits once.
  const pctCross = tracker.observe({
    contextTokens: 52_000,
    toolResultsTokens: 0,
    contextWindow: 100_000,
    turnIndex: 5,
    cachePercent: null,
    cost: 0,
    elapsedMs: 500,
  });
  assert.equal(pctCross, "[resources] context ~52k/100k (52%) · turn 6");

  // Resetting after compaction allows re-triggering if context grows large again.
  tracker.reset();
  const afterCompact = tracker.observe({
    contextTokens: 33_000,
    toolResultsTokens: 0,
    contextWindow: 500_000,
    turnIndex: 8,
    cachePercent: 75,
    cost: 0.3,
    elapsedMs: 42_000,
  });
  assert.ok(afterCompact?.includes("context ~33k/500k"));
});
