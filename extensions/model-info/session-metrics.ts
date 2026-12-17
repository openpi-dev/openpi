import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { entryUsage } from "../shared/delegated-usage.ts";

type SessionMetricsManager = {
  getSessionId(): string;
  getEntries?(): SessionEntry[];
  getEntryCount?(): number;
  getLeafId(): string | null;
  getEntry(id: string): SessionEntry | undefined;
};

interface ChildCumulativeCounter {
  readonly cacheRead: number;
  readonly promptTokens: number;
}

type PrefixMetrics = Readonly<{
  cost: number;
  nativeChildren: ReadonlySet<string>;
  cacheRead: number;
  promptTokens: number;
  childCumulativeSpends: ReadonlyMap<string, ChildCumulativeCounter>;
}>;

const EMPTY_PREFIX: PrefixMetrics = Object.freeze({
  cost: 0,
  nativeChildren: new Set<string>(),
  cacheRead: 0,
  promptTokens: 0,
  childCumulativeSpends: new Map<string, ChildCumulativeCounter>(),
});

interface SubagentSpendItem {
  readonly childKey: string;
  readonly cacheRead: number;
  readonly promptTokens: number;
}

function resolveStableChildKey(
  id: unknown,
  completion: unknown,
  fallbackEntryId: string,
): string {
  const execId = (
    completion as { identity?: { executionId?: unknown } } | undefined
  )?.identity?.executionId;
  if (typeof execId === "string" && execId && execId !== "unknown") {
    const runSplit = execId.indexOf(":run:");
    return runSplit > 0 ? execId.slice(0, runSplit) : execId;
  }
  if (typeof id === "string" && id) {
    return id;
  }
  return fallbackEntryId;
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
    const childKey = resolveStableChildKey(id, completion, entry.id);
    return { childKey, cacheRead, promptTokens };
  };

  if (entry.type === "custom" && entry.customType === "subagent-result") {
    const details = (
      entry.data as
        | {
            details?: Record<string, unknown> & {
              results?: Array<Record<string, unknown>>;
            };
          }
        | undefined
    )?.details;
    if (Array.isArray(details?.results)) {
      const out: SubagentSpendItem[] = [];
      for (const r of details.results) {
        const item = extractOne(r?.id, r?.completion, r?.spend);
        if (item) out.push(item);
      }
      return out;
    }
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

function addUsage(prefix: PrefixMetrics, entry: SessionEntry): PrefixMetrics {
  const usage = entryUsage(entry);
  const childSpends = extractSubagentSpendItems(entry);
  if (!usage && childSpends.length === 0) return prefix;

  const cost = prefix.cost + (usage?.cost.total ?? 0);
  if (entry.type === "usage") {
    const id =
      entry.kind === "subagent" && typeof entry.note === "string"
        ? /^openpi:subagent:(.+):entry:[^:]+$/.exec(entry.note)?.[1]
        : undefined;
    if (!id || prefix.nativeChildren.has(id)) return { ...prefix, cost };
    const nativeChildren = new Set(prefix.nativeChildren);
    let { cacheRead, promptTokens } = prefix;
    for (const key of [id, `direct:${id}`]) {
      nativeChildren.add(key);
      const prior = prefix.childCumulativeSpends.get(key);
      cacheRead -= prior?.cacheRead ?? 0;
      promptTokens -= prior?.promptTokens ?? 0;
    }
    return { ...prefix, cost, nativeChildren, cacheRead, promptTokens };
  }

  const read = usage?.cacheRead ?? 0;
  const prompt = usage ? usage.input + read + usage.cacheWrite : 0;
  let cacheRead = prefix.cacheRead + read;
  let promptTokens = prefix.promptTokens + prompt;
  let childCumulativeSpends = prefix.childCumulativeSpends;

  if (childSpends.length > 0) {
    let nextMap: Map<string, ChildCumulativeCounter> | undefined;
    for (const item of childSpends) {
      if (prefix.nativeChildren.has(item.childKey)) continue;
      const activeMap = nextMap ?? childCumulativeSpends;
      const prev = activeMap.get(item.childKey) ?? {
        cacheRead: 0,
        promptTokens: 0,
      };
      const deltaCacheRead = Math.max(0, item.cacheRead - prev.cacheRead);
      const deltaPromptTokens = Math.max(
        0,
        item.promptTokens - prev.promptTokens,
      );
      if (deltaCacheRead === 0 && deltaPromptTokens === 0) {
        continue;
      }
      nextMap ??= new Map(childCumulativeSpends);
      nextMap.set(item.childKey, {
        cacheRead: Math.max(prev.cacheRead, item.cacheRead),
        promptTokens: Math.max(prev.promptTokens, item.promptTokens),
      });
      cacheRead += deltaCacheRead;
      promptTokens += deltaPromptTokens;
    }
    if (nextMap) childCumulativeSpends = nextMap;
  }

  return Object.freeze({
    cost,
    nativeChildren: prefix.nativeChildren,
    cacheRead,
    promptTokens,
    childCumulativeSpends,
  });
}

// Monetary spend is session-wide. Cache attribution follows branch ancestry.
export function createSessionTotals() {
  let sessionId: string | undefined;
  let count = 0;
  let cost = 0;
  let input = 0,
    output = 0,
    cacheRead = 0,
    cacheWrite = 0;
  return (manager: SessionMetricsManager) => {
    if (!manager?.getEntries) return;
    const id = manager.getSessionId();
    const size = manager.getEntryCount?.();
    if (id !== sessionId || (size !== undefined && size < count)) {
      sessionId = id;
      count = cost = input = output = cacheRead = cacheWrite = 0;
    }
    if (size !== count) {
      const entries = manager.getEntries();
      for (; count < entries.length; count++) {
        const entry = entries[count];
        const usage = entryUsage(entry);
        if (!usage) continue;
        cost += usage.cost.total;
        input += usage.input;
        output += usage.output;
        cacheRead += usage.cacheRead;
        cacheWrite += usage.cacheWrite;
      }
    }
    return {
      cost,
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens: input + output + cacheRead + cacheWrite,
    };
  };
}

export function createSessionMetricsTracker() {
  let sessionId: string | undefined;
  let totals = createSessionTotals();
  let prefixes = new Map<string, PrefixMetrics>();

  const reset = () => {
    sessionId = undefined;
    totals = createSessionTotals();
    prefixes = new Map();
  };

  const sync = (manager: SessionMetricsManager) => {
    const nextSessionId = manager.getSessionId();
    if (sessionId !== nextSessionId) reset();
    sessionId = nextSessionId;

    const cumulative = totals(manager);
    const toMetrics = (prefix: PrefixMetrics) => {
      const { cacheRead: read, promptTokens: prompt } = prefix;
      return {
        cost: cumulative?.cost ?? prefix.cost,
        cachePercent: prompt > 0 ? (read / prompt) * 100 : null,
      };
    };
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
