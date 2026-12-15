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
  resolveExternalDeadline,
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

  // On >=200K windows, 34k (7%) is premature noise and stays silent.
  assert.equal(
    tracker.observe({
      contextTokens: 26_000,
      toolResultsTokens: estimateToolResultsTokens([textToolResult(32_000)]),
      contextWindow: 500_000,
      turnIndex: 3,
      cachePercent: 88.4,
      cost: 0.145,
      elapsedMs: 18_200,
    }),
    null,
  );

  // On smaller (<200K) windows, crossing 32k emits once.
  const first = tracker.observe({
    contextTokens: 26_000,
    toolResultsTokens: estimateToolResultsTokens([textToolResult(32_000)]), // +8k -> 34k >= 32k
    contextWindow: 128_000,
    turnIndex: 3,
    cachePercent: 88.4,
    cost: 0.145,
    elapsedMs: 18_200,
  });
  assert.equal(
    first,
    "[resources] context ~34k/128k (27%) · turn 4 · elapsed 18s",
  );

  // Staying between 32k and 64k does not re-emit on subsequent turns.
  const duplicate = tracker.observe({
    contextTokens: 45_000,
    toolResultsTokens: 2_000,
    contextWindow: 128_000,
    turnIndex: 4,
    cachePercent: 91,
    cost: 0.19,
    elapsedMs: 25_000,
  });
  assert.equal(duplicate, null);

  // 50% on a large 500K window stays quiet (no premature watermark noise); crossing 75% emits cleanly.
  const quietAt52 = tracker.observe({
    contextTokens: 260_000,
    toolResultsTokens: 0,
    contextWindow: 500_000,
    turnIndex: 5,
    cachePercent: null,
    cost: 0,
    elapsedMs: 500,
  });
  assert.equal(quietAt52, null);

  const pctCross = tracker.observe({
    contextTokens: 380_000,
    toolResultsTokens: 0,
    contextWindow: 500_000,
    turnIndex: 6,
    cachePercent: null,
    cost: 0,
    elapsedMs: 500,
  });
  assert.equal(pctCross, "[resources] context ~380k/500k (76%) · turn 7");

  // Resetting after compaction allows re-triggering if context grows large again.
  tracker.reset();
  const afterCompact = tracker.observe({
    contextTokens: 33_000,
    contextWindow: 128_000,
    turnIndex: 8,
    cachePercent: 75,
    cost: 0.3,
    elapsedMs: 42_000,
  });
  assert.ok(afterCompact?.includes("context ~33k/128k"));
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
      contextWindow: 128_000,
      reasoning: true,
    },
    sessionManager: {
      getSessionId: () => "s1",
      getLeafId: () => null,
      getEntry: () => undefined,
    },
    getContextUsage: () => ({
      tokens: reportedTokens,
      contextWindow: 128_000,
      percent: ((reportedTokens ?? 0) / 128_000) * 100,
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
  assert.match(crossed?.entries?.[0]?.content ?? "", /context ~33k\/128k/);
});

test("deadline-aware resource meter fires sparsely at remaining thresholds even without contextTokens", () => {
  assert.equal(resolveExternalDeadline({}, 1_000_000, 100), null);

  const byBudget = resolveExternalDeadline(
    { OPENPI_TIME_BUDGET_SEC: "600" },
    1_000_000,
    500,
  );
  assert.deepEqual(byBudget, {
    kind: "relative",
    deadlineMonoMs: 600_500,
    budgetMs: 600_000,
  });

  const byEpoch = resolveExternalDeadline(
    { OPENPI_DEADLINE_AT_MS: "1600000" },
    1_000_000,
    500,
  );
  assert.deepEqual(byEpoch, {
    kind: "absolute",
    deadlineMonoMs: 600_500,
    budgetMs: 600_000,
  });

  // Expired absolute deadlines (>60s past) remain authoritative and never fall back to relative budget.
  const expiredEpoch = resolveExternalDeadline(
    { OPENPI_DEADLINE_AT_MS: "800000", OPENPI_TIME_BUDGET_SEC: "600" },
    1_000_000,
    500,
  );
  assert.deepEqual(expiredEpoch, {
    kind: "absolute",
    deadlineMonoMs: -199_500,
    budgetMs: null,
  });

  const tracker = createResourceMeterTracker();
  // Plenty of time left (400s > 180s): silent.
  assert.equal(
    tracker.observe({
      contextTokens: 20_000,
      contextWindow: 400_000,
      turnIndex: 4,
      cachePercent: 95,
      cost: 0.1,
      elapsedMs: 200_000,
      remainingMs: 400_000,
      lastTurnMs: 30_000,
      deadlineBudgetMs: 600_000,
    }),
    null,
  );

  // Crosses first threshold (180s remaining) even when contextTokens is null.
  const firstAlert = tracker.observe({
    contextTokens: null,
    contextWindow: 400_000,
    turnIndex: 11,
    cachePercent: 98,
    cost: 0.25,
    elapsedMs: 427_000,
    remainingMs: 173_000,
    lastTurnMs: 46_000,
    deadlineBudgetMs: 600_000,
  });
  assert.equal(
    firstAlert,
    "[resources] turn 12 · elapsed 7m07s · remaining 2m53s (~2 rounds at ~46s/round) · last turn 46s",
  );

  // Subsequent turn still above 75s stays silent (no repeat spam).
  assert.equal(
    tracker.observe({
      contextTokens: null,
      contextWindow: 400_000,
      turnIndex: 12,
      cachePercent: 98,
      cost: 0.27,
      elapsedMs: 460_000,
      remainingMs: 140_000,
      lastTurnMs: 33_000,
      deadlineBudgetMs: 600_000,
    }),
    null,
  );

  // Crosses final threshold (75s remaining) once.
  const finalAlert = tracker.observe({
    contextTokens: 42_000,
    contextWindow: 400_000,
    turnIndex: 14,
    cachePercent: 98,
    cost: 0.31,
    elapsedMs: 532_000,
    remainingMs: 68_000,
    lastTurnMs: 39_000,
    deadlineBudgetMs: 600_000,
  });
  assert.ok(finalAlert?.includes("remaining 1m08s"));
  assert.ok(finalAlert?.includes("last turn 39s"));

  // resetDeadline clears deadline alerts for a new run without re-firing context thresholds.
  tracker.resetDeadline();
  const nextRunAlert = tracker.observe({
    contextTokens: 42_000,
    contextWindow: 400_000,
    turnIndex: 15,
    cachePercent: 98,
    cost: 0.32,
    elapsedMs: 430_000,
    remainingMs: 170_000,
    lastTurnMs: 20_000,
    deadlineBudgetMs: 600_000,
  });
  assert.ok(nextRunAlert?.includes("remaining 2m50s"));
});

test("wave X.2: speed-adaptive pacing widens slow-turn deadline alerts and reports zero workspace writes with /tmp activity", () => {
  const tracker = createResourceMeterTracker();
  // Pure read-only long run (sawScratchActivity=false) never emits zero-write scratch notice.
  assert.equal(
    tracker.observe({
      contextTokens: 20_000,
      contextWindow: 400_000,
      turnIndex: 8,
      cachePercent: 97,
      cost: 0,
      elapsedMs: 220_000,
      lastTurnMs: 65_000,
      workspaceMutationCount: 0,
      sawScratchActivity: false,
    }),
    null,
  );

  // Slow-turn run (P75 = 65s) with /tmp scratch activity widens 600s early threshold (3.5 * 65s = 227.5s > 180s).
  const slowEarly = tracker.observe({
    contextTokens: 30_000,
    contextWindow: 400_000,
    turnIndex: 9,
    cachePercent: 98,
    cost: 0,
    elapsedMs: 390_000,
    remainingMs: 210_000,
    lastTurnMs: 65_000,
    deadlineBudgetMs: 600_000,
    workspaceMutationCount: 0,
    sawScratchActivity: true,
  });
  assert.ok(slowEarly?.includes("remaining 3m30s (~2 rounds at ~1m05s/round)"));
  assert.ok(
    slowEarly?.includes("0 non-/tmp workspace writes observed"),
    `expected zero-write scratch fact, got: ${slowEarly}`,
  );
});
