import assert from "node:assert/strict";
import test from "node:test";
import type {
  AssistantMessage,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  estimateTokens,
} from "@earendil-works/pi-coding-agent";
import modelInfo from "../../../extensions/model-info/index.ts";
import {
  createResourceMeterTracker,
  estimateToolResultsTokens,
  RESOURCE_METER_CUSTOM_TYPE,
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
    contextWindow: 500_000,
    turnIndex: 8,
    cachePercent: 75,
    cost: 0.3,
    elapsedMs: 42_000,
  });
  assert.ok(afterCompact?.includes("context ~33k/500k"));
});

test("model-info turn_end does not double-count trailing toolResult tokens already included by Pi getContextUsage", async () => {
  const assistantMsg: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text: "running test" }],
    api: "openai-responses",
    provider: "openai",
    model: "test",
    usage: {
      input: 29_000,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 29_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: 0,
  };
  const trailingResult = textToolResult(8_000); // ~2,000 tokens -> Pi reports 31,000 total (< 32k!)
  const piReportedTokens =
    calculateContextTokens(assistantMsg.usage) + estimateTokens(trailingResult);
  assert.equal(piReportedTokens, 31_000);

  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  modelInfo({
    events: { on: () => () => undefined, emit: () => undefined },
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(event, handler);
    },
    getThinkingLevel: () => "high",
  } as never);

  let reportedTokens: number | null = piReportedTokens;
  const ctx = {
    model: {
      provider: "openai",
      id: "test",
      name: "Test",
      contextWindow: 500_000,
      reasoning: true,
    },
    sessionManager: {
      getSessionId: () => "s1",
      getLeafId: () => null,
      getEntry: () => undefined,
    },
    getContextUsage: () => ({
      tokens: reportedTokens,
      contextWindow: 500_000,
      percent: ((reportedTokens ?? 0) / 500_000) * 100,
    }),
  };

  await handlers.get("session_start")?.({}, ctx);
  const subThreshold = (await handlers.get("turn_end")?.(
    {
      outcome: "completed",
      turnIndex: 1,
      message: assistantMsg,
      toolResults: [trailingResult],
      entries: [],
    },
    ctx,
  )) as { entries?: Array<{ customType?: string }> } | undefined;

  // 31,000 < 32,000: must NOT prematurely fire or consume the 32k alert!
  assert.equal(subThreshold, undefined);

  // Next turn genuinely crosses 32,500 -> now the 32k threshold fires once.
  reportedTokens = 32_500;
  const crossed = (await handlers.get("turn_end")?.(
    {
      outcome: "completed",
      turnIndex: 2,
      message: assistantMsg,
      toolResults: [trailingResult],
      entries: [],
    },
    ctx,
  )) as
    | { entries?: Array<{ customType?: string; content?: string }> }
    | undefined;

  assert.equal(crossed?.entries?.length, 1);
  assert.equal(crossed?.entries?.[0]?.customType, RESOURCE_METER_CUSTOM_TYPE);
  assert.match(crossed?.entries?.[0]?.content ?? "", /context ~33k\/500k/);
});
