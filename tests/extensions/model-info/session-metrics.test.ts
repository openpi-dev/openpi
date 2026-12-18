import assert from "node:assert/strict";
import test from "node:test";
import {
  SessionManager,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import {
  createSessionMetricsTracker,
  createSessionTotals,
} from "../../../extensions/model-info/session-metrics.ts";

const timestamp = "2026-08-27T00:00:00.000Z";

function usage(overrides: Partial<Usage> = {}): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
    ...overrides,
  };
}

function message(
  id: string,
  parentId: string | null,
  role: "user" | "assistant" | "toolResult",
  messageUsage?: Usage,
): SessionEntry {
  if (role === "assistant") {
    return {
      type: "message",
      id,
      parentId,
      timestamp,
      message: {
        role,
        content: [],
        api: "openai-responses",
        provider: "openai",
        model: "test",
        usage: messageUsage ?? usage(),
        stopReason: "stop",
        timestamp: 0,
      },
    };
  }

  if (role === "toolResult") {
    return {
      type: "message",
      id,
      parentId,
      timestamp,
      message: {
        role,
        toolCallId: `${id}-call`,
        toolName: "test",
        content: [],
        isError: false,
        timestamp: 0,
        ...(messageUsage ? { usage: messageUsage } : {}),
      },
    };
  }

  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: { role, content: [], timestamp: 0 },
  };
}

function compaction(
  id: string,
  parentId: string | null,
  entryUsage?: Usage,
): SessionEntry {
  return {
    type: "compaction",
    id,
    parentId,
    timestamp,
    summary: "summary",
    firstKeptEntryId: "kept",
    tokensBefore: 0,
    ...(entryUsage ? { usage: entryUsage } : {}),
  };
}

function branchSummary(
  id: string,
  parentId: string | null,
  entryUsage?: Usage,
): SessionEntry {
  return {
    type: "branch_summary",
    id,
    parentId,
    timestamp,
    fromId: "from",
    summary: "summary",
    ...(entryUsage ? { usage: entryUsage } : {}),
  };
}

function entryUsage(entry: SessionEntry) {
  if (entry.type === "message") {
    return entry.message.role === "assistant" ||
      entry.message.role === "toolResult"
      ? entry.message.usage
      : undefined;
  }
  return entry.type === "compaction" || entry.type === "branch_summary"
    ? entry.usage
    : undefined;
}

class InstrumentedSessionManager {
  readonly entries = new Map<string, SessionEntry>();
  readonly visits = new Map<string, number>();
  sessionId = "session-a";
  leafId: string | null = null;

  constructor(entries: SessionEntry[]) {
    for (const entry of entries) this.entries.set(entry.id, entry);
  }

  getSessionId() {
    return this.sessionId;
  }

  getLeafId() {
    return this.leafId;
  }

  getEntry(id: string) {
    this.visits.set(id, (this.visits.get(id) ?? 0) + 1);
    return this.entries.get(id);
  }

  setLeaf(id: string | null) {
    this.leafId = id;
  }

  append(entry: SessionEntry) {
    this.entries.set(entry.id, entry);
    this.leafId = entry.id;
  }

  visitCount() {
    return [...this.visits.values()].reduce((total, count) => total + count, 0);
  }
}

function fullActiveBranchMetrics(manager: InstrumentedSessionManager) {
  const entries: SessionEntry[] = [];
  let currentId = manager.leafId;
  while (currentId) {
    const entry = manager.entries.get(currentId);
    if (!entry) break;
    entries.push(entry);
    currentId = entry.parentId;
  }

  let cost = 0;
  let cacheRead = 0;
  let promptTokens = 0;
  for (const entry of entries.reverse()) {
    const currentUsage = entryUsage(entry);
    if (!currentUsage) continue;
    cost += currentUsage.cost.total;
    cacheRead += currentUsage.cacheRead;
    promptTokens +=
      currentUsage.input + currentUsage.cacheRead + currentUsage.cacheWrite;
  }
  return {
    cost,
    cachePercent: promptTokens > 0 ? (cacheRead / promptTokens) * 100 : null,
  };
}

test("matches a full scan of the active branch", () => {
  const manager = new InstrumentedSessionManager([
    message("user", null, "user"),
    message(
      "assistant",
      "user",
      "assistant",
      usage({
        input: 100,
        cacheRead: 50,
        cacheWrite: 25,
        cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
      }),
    ),
    message(
      "tool",
      "assistant",
      "toolResult",
      usage({
        input: 10,
        cacheRead: 5,
        cacheWrite: 0,
        cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
      }),
    ),
  ]);
  manager.setLeaf("tool");

  assert.deepEqual(
    createSessionMetricsTracker().sync(manager),
    fullActiveBranchMetrics(manager),
  );
});

test("returns null cache percentage for zero and missing usage", () => {
  const manager = new InstrumentedSessionManager([
    message("user", null, "user"),
    message("assistant", "user", "assistant", usage()),
    message("tool", "assistant", "toolResult"),
    compaction("compaction", "tool"),
    branchSummary("summary", "compaction"),
  ]);
  manager.setLeaf("summary");

  assert.deepEqual(createSessionMetricsTracker().sync(manager), {
    cost: 0,
    cachePercent: null,
  });
});

test("does not revisit entries for a repeated sync of the same leaf", () => {
  const manager = new InstrumentedSessionManager([
    message("user", null, "user"),
    message("assistant", "user", "assistant", usage({ input: 10 })),
  ]);
  manager.setLeaf("assistant");
  const tracker = createSessionMetricsTracker();

  tracker.sync(manager);
  const visitsAfterFirstSync = manager.visitCount();

  tracker.sync(manager);

  assert.equal(manager.visitCount(), visitsAfterFirstSync);
});

test("visits each appended suffix entry once without revisiting cached ancestors", () => {
  const manager = new InstrumentedSessionManager([
    message("user", null, "user"),
    message("assistant", "user", "assistant", usage({ input: 10 })),
  ]);
  manager.setLeaf("assistant");
  const tracker = createSessionMetricsTracker();
  tracker.sync(manager);
  const cachedAncestorVisits = {
    user: manager.visits.get("user"),
    assistant: manager.visits.get("assistant"),
  };

  manager.append(
    message("tool", "assistant", "toolResult", usage({ input: 5 })),
  );
  manager.append(message("next", "tool", "assistant", usage({ input: 3 })));
  tracker.sync(manager);

  assert.equal(manager.visits.get("tool"), 1);
  assert.equal(manager.visits.get("next"), 1);
  assert.equal(manager.visits.get("user"), cachedAncestorVisits.user);
  assert.equal(manager.visits.get("assistant"), cachedAncestorVisits.assistant);
});

test("returns cached totals when switching to a cached ancestor", () => {
  const manager = new InstrumentedSessionManager([
    message("user", null, "user"),
    message("assistant", "user", "assistant", usage({ input: 10 })),
    message("tool", "assistant", "toolResult", usage({ input: 5 })),
  ]);
  manager.setLeaf("tool");
  const tracker = createSessionMetricsTracker();
  tracker.sync(manager);
  const visitsAfterInitialSync = manager.visitCount();

  manager.setLeaf("assistant");

  assert.deepEqual(tracker.sync(manager), fullActiveBranchMetrics(manager));
  assert.equal(manager.visitCount(), visitsAfterInitialSync);
});

test("visits an unseen sibling once without revisiting its cached ancestors", () => {
  const manager = new InstrumentedSessionManager([
    message("user", null, "user"),
    message("assistant", "user", "assistant", usage({ input: 10 })),
    message("tool", "assistant", "toolResult", usage({ input: 5 })),
    message("sibling", "assistant", "assistant", usage({ input: 7 })),
  ]);
  manager.setLeaf("tool");
  const tracker = createSessionMetricsTracker();
  tracker.sync(manager);
  const cachedAncestorVisits = {
    user: manager.visits.get("user"),
    assistant: manager.visits.get("assistant"),
  };

  manager.setLeaf("sibling");

  assert.deepEqual(tracker.sync(manager), fullActiveBranchMetrics(manager));
  assert.equal(manager.visits.get("sibling"), 1);
  assert.equal(manager.visits.get("user"), cachedAncestorVisits.user);
  assert.equal(manager.visits.get("assistant"), cachedAncestorVisits.assistant);
});

test("counts compaction and branch-summary usage", () => {
  const manager = new InstrumentedSessionManager([
    compaction(
      "compaction",
      null,
      usage({
        input: 20,
        cacheRead: 30,
        cacheWrite: 10,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 2 },
      }),
    ),
    branchSummary(
      "summary",
      "compaction",
      usage({
        input: 40,
        cacheRead: 20,
        cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 3 },
      }),
    ),
  ]);
  manager.setLeaf("summary");

  assert.deepEqual(createSessionMetricsTracker().sync(manager), {
    cost: 5,
    cachePercent: (50 / 120) * 100,
  });
});

test("recomputes all metrics after an explicit reset", () => {
  const manager = new InstrumentedSessionManager([
    message("user", null, "user"),
    message("assistant", "user", "assistant", usage({ input: 10 })),
  ]);
  manager.setLeaf("assistant");
  const tracker = createSessionMetricsTracker();
  tracker.sync(manager);
  const visitsAfterFirstSync = manager.visitCount();

  tracker.reset();

  assert.deepEqual(tracker.sync(manager), fullActiveBranchMetrics(manager));
  assert.equal(manager.visitCount(), visitsAfterFirstSync + 2);
});

test("resets automatically when a new session reuses entry ids", () => {
  const manager = new InstrumentedSessionManager([
    message(
      "entry",
      null,
      "assistant",
      usage({
        input: 10,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
      }),
    ),
  ]);
  manager.setLeaf("entry");
  const tracker = createSessionMetricsTracker();
  assert.deepEqual(tracker.sync(manager), { cost: 1, cachePercent: 0 });

  manager.sessionId = "session-b";
  manager.entries.set(
    "entry",
    message(
      "entry",
      null,
      "assistant",
      usage({
        input: 20,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 9 },
      }),
    ),
  );

  assert.deepEqual(tracker.sync(manager), { cost: 9, cachePercent: 0 });
  assert.equal(manager.visits.get("entry"), 2);
});

test("multi-generation child cumulative spend adds only incremental deltas and batched subagent-result counts all children", () => {
  const gen1: SessionEntry = {
    type: "custom",
    id: "sr-gen1",
    parentId: null,
    timestamp,
    customType: "subagent-result",
    data: {
      details: {
        id: "sa-1",
        completion: {
          identity: { executionId: "direct:child-uuid-1:run:1" },
        },
        spend: { input: 200, output: 50, cacheRead: 800, cacheWrite: 0 },
      },
    },
  };
  // Generation 2 of same child session (`SessionStats` cumulative: 300 in, 1300 cacheRead -> delta is +100 in, +500 cacheRead!)
  // Batched together with a second child `sa-2` (100 in, 300 cacheRead)!
  const gen2AndBatch: SessionEntry = {
    type: "custom",
    id: "sr-batch",
    parentId: "sr-gen1",
    timestamp,
    customType: "subagent-result",
    data: {
      details: {
        count: 2,
        results: [
          {
            id: "sa-1",
            completion: {
              identity: { executionId: "direct:child-uuid-1:run:2" },
            },
            spend: { input: 300, output: 90, cacheRead: 1300, cacheWrite: 0 },
          },
          {
            id: "sa-2",
            completion: {
              identity: { executionId: "direct:child-uuid-2:run:1" },
            },
            spend: { input: 100, output: 40, cacheRead: 300, cacheWrite: 0 },
          },
        ],
      },
    },
  };
  // Total expected across sa-1 (300 + 1300 = 1600) + sa-2 (100 + 300 = 400) = 2000 promptTokens, 1600 cacheRead -> 80%!
  // (Without delta deduplication, sa-1 gen1+gen2 would be double-counted as 1000 + 1600 + 400 = 3000!)
  const manager = {
    getSessionId: () => "sess-delta",
    getLeafId: () => "sr-batch",
    getEntry: (id: string) =>
      id === "sr-gen1" ? gen1 : id === "sr-batch" ? gen2AndBatch : undefined,
  };
  const metrics = createSessionMetricsTracker().sync(manager);
  assert.equal(metrics.cachePercent, (1600 / 2000) * 100);
});

test("native session spend includes idle warming and sibling branches while cache stays branch-local", () => {
  const manager = SessionManager.inMemory();
  const main = manager.appendMessage({
    role: "assistant",
    content: [],
    provider: "fixture",
    model: "main",
    api: "openai-responses",
    timestamp: 0,
    stopReason: "stop",
    usage: usage({ input: 30, cacheRead: 10 }),
  });
  const tracker = createSessionMetricsTracker();
  const totals = createSessionTotals();
  const paid = usage({
    cacheRead: 100,
    output: 1,
    cost: { ...usage().cost, total: 0.2 },
  });
  manager.appendUsage("cache_warm", "fixture", "main", paid);
  assert.deepEqual(tracker.sync(manager), { cost: 0.2, cachePercent: 25 });
  assert.equal(totals(manager)?.totalTokens, 141);
  manager.branch(main);
  manager.appendUsage("workflow", "fixture", "worker", paid);
  assert.deepEqual(tracker.sync(manager), { cost: 0.4, cachePercent: 25 });
  assert.equal(totals(manager)?.totalTokens, 242);
  manager.branch(main);
  assert.deepEqual(tracker.sync(manager), { cost: 0.4, cachePercent: 25 });
});

test("native subagent spend supersedes legacy cumulative results even when delivered out of order", () => {
  const manager = SessionManager.inMemory();
  const tracker = createSessionMetricsTracker();
  const details = {
    id: "child",
    spend: { input: 10, cacheRead: 90, output: 1 },
  };
  manager.appendCustomEntry("subagent-result", { details });
  assert.deepEqual(tracker.sync(manager), { cost: 0, cachePercent: 90 });
  manager.appendUsage(
    "subagent",
    "fixture",
    "child",
    usage({ ...details.spend, cost: { ...usage().cost, total: 0.75 } }),
    "openpi:subagent:child:entry:1",
  );
  manager.appendCustomEntry("subagent-result", { details });
  assert.deepEqual(tracker.sync(manager), { cost: 0.75, cachePercent: null });
  assert.equal(createSessionTotals()(manager)?.totalTokens, 101);
});

test("sibling native charges and unrelated children leave legacy branch cache intact", () => {
  const manager = SessionManager.inMemory();
  const tracker = createSessionMetricsTracker();
  const root = manager.appendCustomEntry("root", {});
  const a = manager.appendCustomEntry("subagent-result", {
    details: { id: "legacy", spend: { input: 10, cacheRead: 90 } },
  });
  assert.equal(tracker.sync(manager).cachePercent, 90);
  manager.branch(root);
  manager.appendUsage(
    "subagent",
    "p",
    "m",
    usage(),
    "openpi:subagent:legacy:entry:x",
  );
  tracker.sync(manager);
  manager.branch(a);
  assert.equal(tracker.sync(manager).cachePercent, 90);
  manager.appendUsage(
    "subagent",
    "p",
    "m",
    usage(),
    "openpi:subagent:other:entry:y",
  );
  assert.equal(tracker.sync(manager).cachePercent, 90);
});

test("invalid native counters and costs never poison incremental metrics", () => {
  const manager = SessionManager.inMemory();
  const tracker = createSessionMetricsTracker();
  const totals = createSessionTotals();
  const good = usage({ input: 5, cost: { ...usage().cost, total: 1 } });
  manager.appendUsage("workflow", "p", "m", good);
  for (const record of [
    { input: 1 },
    { ...good, input: -1 },
    { ...good, cacheRead: NaN },
    { ...good, totalTokens: Infinity },
    { ...good, cost: { ...good.cost, total: Infinity } },
    { ...good, cost: { ...good.cost, output: -1 } },
  ]) {
    manager.appendUsage("workflow", "p", "m", record as Usage);
    assert.deepEqual(tracker.sync(manager), { cost: 1, cachePercent: null });
    assert.equal(totals(manager)?.totalTokens, 5);
  }
});
