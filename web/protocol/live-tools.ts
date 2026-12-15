import { evidenceRecord, LIVE_TOOL_LIMIT, type LiveToolEvidence } from "./evidence.ts";
import type { WebLiveMessage, WebMessagePart } from "./types.ts";

const LIVE_TOOLS_MAX_BYTES = 512 * 1024;
const utf8Encoder = new TextEncoder();
const liveToolJsonBytesCache = new WeakMap<LiveToolEvidence, number>();

function liveToolJsonBytes(entry: LiveToolEvidence): number {
  let cached = liveToolJsonBytesCache.get(entry);
  if (cached === undefined) {
    cached = utf8Encoder.encode(JSON.stringify(entry)).byteLength;
    liveToolJsonBytesCache.set(entry, cached);
  }
  return cached;
}

/** Input is the bounded Host protocol; partial results are complete snapshots. */
export function reduceLiveTools(current: LiveToolEvidence[], type: string, detail: Record<string, unknown>) {
  if (["session_start", "session_switched", "session_created"].includes(type)) return current.length === 0 ? current : [];
  if (["agent_settled", "turn_settled"].includes(type)) {
    if (!current.some((item) => item.state === "running")) return current;
    return current.map((item) => item.state === "running" ? { ...item, state: "unknown" as const } : item);
  }
  if (!type.startsWith("tool_execution_")) return current;
  const id = detail.toolCallId;
  if (typeof id !== "string" || id.length > 500) return current;
  const existing = current.find((item) => item.call.id === id);
  if (existing && existing.state !== "running" && !(existing.state === "unknown" && type === "tool_execution_end")) return current;
  const rawCall = evidenceRecord(detail.call);
  const call = rawCall.type === "toolCall" && typeof rawCall.name === "string" && typeof rawCall.arguments === "string"
    ? rawCall as Extract<WebMessagePart, { type: "toolCall" }>
    : existing?.call;
  if (!call || call.evidenceTruncated && call.id?.includes("[truncated]")) return current;
  const rawResult = evidenceRecord(detail.result);
  const result = typeof rawResult.content === "string" ? rawResult as unknown as WebLiveMessage : existing?.result;
  const parentToolCallId = typeof detail.parentToolCallId === "string" && detail.parentToolCallId.length <= 500 ? detail.parentToolCallId : existing?.parentToolCallId;
  const item: LiveToolEvidence = { call, result, ...(parentToolCallId ? { parentToolCallId } : {}), state: type === "tool_execution_end" ? detail.isError === true ? "failed" : "returned" : "running" };
  // A parallel call finishing first must not move ahead of calls started earlier.
  const next = (existing ? current.map((entry) => entry.call.id === id ? item : entry) : [...current, item]).slice(-LIVE_TOOL_LIMIT);
  // Exact JSON array UTF-8 byte length: 2 ("[]") + sum(itemBytes) + (len - 1) commas.
  const sizes = next.map(liveToolJsonBytes);
  let totalBytes = 2 + Math.max(0, next.length - 1);
  for (const s of sizes) totalBytes += s;
  let drop = 0;
  while (drop < next.length && totalBytes > LIVE_TOOLS_MAX_BYTES) {
    totalBytes -= sizes[drop]! + (next.length - drop > 1 ? 1 : 0);
    drop += 1;
  }
  return drop > 0 ? next.slice(drop) : next;
}
