import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";

type SessionMetricsManager = {
  getSessionId(): string;
  getLeafId(): string | null;
  getEntry(id: string): SessionEntry | undefined;
};

type PrefixMetrics = Readonly<{
  cost: number;
  cacheRead: number;
  promptTokens: number;
  countedSubagentIds: ReadonlySet<string>;
}>;

const EMPTY_PREFIX: PrefixMetrics = Object.freeze({
  cost: 0,
  cacheRead: 0,
  promptTokens: 0,
  countedSubagentIds: new Set<string>(),
});

interface SubagentSpendItem {
  readonly key: string;
  readonly cacheRead: number;
  readonly promptTokens: number;
}

function extractSubagentSpendItems(entry: SessionEntry): SubagentSpendItem[] {
  const extractOne = (
    id: unknown,
    completion: unknown,
    spend: unknown,
  ): SubagentSpendItem | null => {
    if (!spend || typeof spend !== "object") return null;
    const s = spend as {
      input?: unknown;
      cacheRead?: unknown;
      cacheWrite?: unknown;
    };
    const input =
      typeof s.input === "number" && Number.isFinite(s.input)
        ? Math.max(0, s.input)
        : 0;
    const cacheRead =
      typeof s.cacheRead === "number" && Number.isFinite(s.cacheRead)
        ? Math.max(0, s.cacheRead)
        : 0;
    const cacheWrite =
      typeof s.cacheWrite === "number" && Number.isFinite(s.cacheWrite)
        ? Math.max(0, s.cacheWrite)
        : 0;
    const promptTokens = input + cacheRead + cacheWrite;
    if (promptTokens <= 0) return null;
    const execId = (
      completion as { identity?: { executionId?: unknown } } | undefined
    )?.identity?.executionId;
    const key =
      typeof execId === "string" && execId && execId !== "unknown"
        ? execId
        : typeof id === "string" && id
          ? `${id}@${entry.id}`
          : entry.id;
    return { key, cacheRead, promptTokens };
  };

  if (entry.type === "custom" && entry.customType === "subagent-result") {
    const details = (
      entry.data as { details?: Record<string, unknown> } | undefined
    )?.details;
    const single = extractOne(details?.id, details?.completion, details?.spend);
    return single ? [single] : [];
  }
  if (
    entry.type === "message" &&
    entry.message.role === "toolResult" &&
    (entry.message.toolName === "agent" ||
      entry.message.toolName === "subagent_wait")
  ) {
    const results = (
      entry.message.details as
        | { results?: Array<Record<string, unknown>> }
        | undefined
    )?.results;
    if (!Array.isArray(results)) return [];
    const out: SubagentSpendItem[] = [];
    for (const r of results) {
      const item = extractOne(r?.id, r?.completion, r?.spend);
      if (item) out.push(item);
    }
    return out;
  }
  return [];
}

function getUsage(entry: SessionEntry): Usage | undefined {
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

function addUsage(prefix: PrefixMetrics, entry: SessionEntry): PrefixMetrics {
  const usage = getUsage(entry);
  const childSpends = extractSubagentSpendItems(entry);
  if (!usage && childSpends.length === 0) return prefix;

  let cost = prefix.cost + (usage ? usage.cost.total : 0);
  let cacheRead = prefix.cacheRead + (usage ? usage.cacheRead : 0);
  let promptTokens =
    prefix.promptTokens +
    (usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0);
  let countedSubagentIds = prefix.countedSubagentIds;

  if (childSpends.length > 0) {
    let nextSet: Set<string> | undefined;
    for (const item of childSpends) {
      if (
        countedSubagentIds.has(item.key) ||
        (nextSet && nextSet.has(item.key))
      ) {
        continue;
      }
      nextSet ??= new Set(countedSubagentIds);
      nextSet.add(item.key);
      cacheRead += item.cacheRead;
      promptTokens += item.promptTokens;
    }
    if (nextSet) countedSubagentIds = nextSet;
  }

  return Object.freeze({
    cost,
    cacheRead,
    promptTokens,
    countedSubagentIds,
  });
}

function toMetrics(prefix: PrefixMetrics) {
  return {
    cost: prefix.cost,
    cachePercent:
      prefix.promptTokens > 0
        ? (prefix.cacheRead / prefix.promptTokens) * 100
        : null,
  };
}

export function createSessionMetricsTracker() {
  let sessionId: string | undefined;
  let prefixes = new Map<string, PrefixMetrics>();

  const reset = () => {
    sessionId = undefined;
    prefixes = new Map();
  };

  const sync = (manager: SessionMetricsManager) => {
    const nextSessionId = manager.getSessionId();
    if (sessionId !== nextSessionId) reset();
    sessionId = nextSessionId;

    const leafId = manager.getLeafId();
    if (!leafId) return toMetrics(EMPTY_PREFIX);

    const cachedLeaf = prefixes.get(leafId);
    if (cachedLeaf) return toMetrics(cachedLeaf);

    const suffix: SessionEntry[] = [];
    let currentId: string | null = leafId;
    while (currentId && !prefixes.has(currentId)) {
      const entry = manager.getEntry(currentId);
      if (!entry) break;
      suffix.push(entry);
      currentId = entry.parentId;
    }

    let prefix = currentId
      ? (prefixes.get(currentId) ?? EMPTY_PREFIX)
      : EMPTY_PREFIX;
    for (const entry of suffix.reverse()) {
      prefix = addUsage(prefix, entry);
      prefixes.set(entry.id, prefix);
    }

    return toMetrics(prefixes.get(leafId) ?? EMPTY_PREFIX);
  };

  return { sync, reset };
}
