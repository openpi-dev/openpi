import {
  buildSessionProjection,
  type ContextEditEntryDraft,
  type CustomEntryDraft,
  defineTool,
  type ExtensionAPI,
  type ProjectedSessionEntry,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  buildFoldProvenanceDraft,
  FOLDED_OUTPUT_MARKER,
  isVerifiedOpenPiFoldReplacement,
  OPENPI_FOLD_PROVENANCE_ENTRY_TYPE,
  type OpenPiFoldProvenanceData,
  RESCUED_HEAD_SEPARATOR,
  sha256Text,
} from "../model-info/context-folding.ts";
import {
  PROJECTED_OUTPUT_MARKER,
  RESCUED_HEAD_MARKER,
} from "../model-info/output-projection.ts";
import {
  OPENPI_TOOL_SURFACE,
  patchOwnedTools,
} from "../shared/tool-surface.ts";

export const MIN_EXPLICIT_CALL_FOLD_CHARS = 512;
export const MIN_SWEEP_CALL_FOLD_CHARS = 2_048;
export const RECALL_MAX_BYTES = 8 * 1024;
const DEFAULT_RECALL_LINE_LIMIT = 80;
const MAX_RECALL_LINE_LIMIT = 200;
const QUERY_HALO_LINES = 2;
const MIN_NET_SAVED_CHARS = 256;
const MILESTONE_TAIL_LINES = 3;
const MILESTONE_TAIL_MAX_CHARS = 240;

function formatKiB(chars: number) {
  return `${(chars / 1024).toFixed(1)} KiB`;
}

function extractPureText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const chunks: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") return null;
    const typed = part as { type?: unknown; text?: unknown };
    if (typed.type !== "text" || typeof typed.text !== "string") {
      return null;
    }
    chunks.push(typed.text);
  }
  return chunks.join("\n");
}

function buildMilestoneFoldStub(
  rawText: string,
  toolName: string,
  entryId: string,
) {
  const lines = rawText.split("\n");
  const tail = lines
    .slice(-MILESTONE_TAIL_LINES)
    .join("\n")
    .slice(-MILESTONE_TAIL_MAX_CHARS)
    .trim();
  const header = `${FOLDED_OUTPUT_MARKER}${toolName} output (${formatKiB(rawText.length)}) at milestone; raw output preserved in session entry ${entryId} ...]`;
  return tail.length > 0 ? `${header}\n${tail}` : header;
}

export interface PlannedMilestoneEdit {
  readonly draft: ContextEditEntryDraft;
  readonly stubText: string;
  readonly savedChars: number;
}

export interface MilestoneFoldPlan {
  readonly items: PlannedMilestoneEdit[];
  readonly edits: ContextEditEntryDraft[];
  readonly savedChars: number;
  readonly skippedAmbiguousCallIds: string[];
}

/**
 * Computes safe `context_edit` drafts for earlier `toolResult` entries on the
 * active branch.
 */
export function planMilestoneContextFold(options: {
  readonly contextEntries: readonly ProjectedSessionEntry[];
  readonly callIds?: readonly string[];
  readonly entryIds?: readonly string[];
  readonly keepRecentTurns?: number;
}): MilestoneFoldPlan {
  const { contextEntries } = options;
  if (contextEntries.length === 0) {
    return {
      items: [],
      edits: [],
      savedChars: 0,
      skippedAmbiguousCallIds: [],
    };
  }

  const hasExplicitSelector =
    options.callIds !== undefined || options.entryIds !== undefined;
  const requestedCallIds =
    options.callIds !== undefined ? new Set(options.callIds) : null;
  const requestedEntryIds =
    options.entryIds !== undefined ? new Set(options.entryIds) : null;

  if (
    hasExplicitSelector &&
    (requestedCallIds?.size ?? 0) === 0 &&
    (requestedEntryIds?.size ?? 0) === 0
  ) {
    return {
      items: [],
      edits: [],
      savedChars: 0,
      skippedAmbiguousCallIds: [],
    };
  }

  let totalAssistantTurns = 0;
  const entryTurn = new Array<number>(contextEntries.length).fill(0);
  const historicalCallIdCounts = new Map<string, number>();

  for (let i = 0; i < contextEntries.length; i++) {
    for (const msg of contextEntries[i]!.messages) {
      if (msg.role === "assistant") {
        totalAssistantTurns += 1;
      }
    }
    entryTurn[i] = totalAssistantTurns;
  }

  for (let i = 0; i < contextEntries.length; i++) {
    if (entryTurn[i]! >= totalAssistantTurns) continue;
    const projected = contextEntries[i]!;
    if (projected.messages.length !== 1) continue;
    const msg = projected.messages[0]!;
    if (msg.role !== "toolResult") continue;
    historicalCallIdCounts.set(
      msg.toolCallId,
      (historicalCallIdCounts.get(msg.toolCallId) ?? 0) + 1,
    );
  }

  const skippedAmbiguousCallIds = requestedCallIds
    ? [...requestedCallIds].filter(
        (id) => (historicalCallIdCounts.get(id) ?? 0) > 1,
      )
    : [];
  const ambiguousSet = new Set(skippedAmbiguousCallIds);

  const keepRecentTurns = Math.max(0, options.keepRecentTurns ?? 1);
  const maxFoldableTurn = totalAssistantTurns - 1 - keepRecentTurns;

  const items: PlannedMilestoneEdit[] = [];
  let savedChars = 0;

  for (let i = 0; i < contextEntries.length; i++) {
    if (entryTurn[i]! >= totalAssistantTurns) continue;
    if (!hasExplicitSelector && entryTurn[i]! > maxFoldableTurn) continue;

    const projected = contextEntries[i]!;
    if (projected.messages.length !== 1) continue;
    const msg = projected.messages[0]!;
    if (msg.role !== "toolResult") continue;

    const entryId = projected.sourceEntry.id;
    if (hasExplicitSelector) {
      const matchedByEntryId = requestedEntryIds?.has(entryId) === true;
      const matchedByUniqueCallId =
        requestedCallIds?.has(msg.toolCallId) === true &&
        !ambiguousSet.has(msg.toolCallId);
      if (!matchedByEntryId && !matchedByUniqueCallId) continue;
    }

    const rawText = extractPureText(
      (msg as unknown as { content?: unknown }).content,
    );
    const minChars = hasExplicitSelector
      ? MIN_EXPLICIT_CALL_FOLD_CHARS
      : MIN_SWEEP_CALL_FOLD_CHARS;
    if (
      !rawText ||
      rawText.length < minChars ||
      rawText.includes(FOLDED_OUTPUT_MARKER)
    ) {
      continue;
    }

    const toolName = msg.toolName ?? "tool";
    const stub = buildMilestoneFoldStub(rawText, toolName, entryId);
    const netSaved = rawText.length - stub.length;
    if (netSaved < MIN_NET_SAVED_CHARS) continue;

    items.push({
      draft: {
        type: "context_edit",
        targetId: entryId,
        replacement: {
          content: [{ type: "text", text: stub }],
        },
      },
      stubText: stub,
      savedChars: netSaved,
    });
    savedChars += netSaved;
  }

  return {
    items,
    edits: items.map((item) => item.draft),
    savedChars,
    skippedAmbiguousCallIds,
  };
}

function extractRescuedHeadBlock(repText: string): string | undefined {
  if (!repText.startsWith(RESCUED_HEAD_MARKER)) return undefined;
  const sepIdx = repText.indexOf(RESCUED_HEAD_SEPARATOR);
  if (sepIdx > 0) return repText.slice(0, sepIdx);
  const projIdx = repText.indexOf(`\n\n${PROJECTED_OUTPUT_MARKER}`);
  if (projIdx > 0) return repText.slice(0, projIdx);
  const foldIdx = repText.indexOf(`\n\n${FOLDED_OUTPUT_MARKER}`);
  if (foldIdx > 0) return repText.slice(0, foldIdx);
  return undefined;
}

function clampUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const points = Array.from(text);
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(points.slice(0, mid).join(""), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return points.slice(0, lo).join("");
}

function formatQuerySnippetLine(
  rawLine: string,
  needleLower: string,
  maxChars = 1_800,
): string {
  if (rawLine.length <= maxChars) return rawLine;
  const matchPos = rawLine.toLowerCase().indexOf(needleLower);
  if (matchPos < 0 || matchPos < Math.floor(maxChars * 0.6)) {
    return `${rawLine.slice(0, maxChars)}…`;
  }
  const half = Math.floor(maxChars / 2);
  const start = Math.max(0, matchPos - Math.floor(half * 0.6));
  const end = Math.min(rawLine.length, start + maxChars);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < rawLine.length ? "…" : "";
  return `${prefix}${rawLine.slice(start, end)}${suffix}`;
}

export interface RecallBranchEntryResult {
  readonly text: string;
  readonly entryId: string;
  readonly totalLines: number;
  readonly returnedLines: number;
  readonly nextOffset?: number;
  readonly nextCharOffset?: number;
}

/**
 * Recalls raw or security-redacted text of a folded `toolResult` or
 * `subagent-result` entry on the active `branch` without mutating historical
 * `context_edit`s (preserving 100% prompt KV-cache).
 *
 * Enforces:
 * - Active-branch ancestry (cross-branch `/tree` entries are rejected).
 * - Entry-kind whitelist (`toolResult` and `subagent-result` only).
 * - Ordered `context_edit` redaction chain (`replacement: null` omissions fail
 *   closed; third-party security redactions supersede raw content; OpenPI's own
 *   fold/projection stubs are peeled back while keeping Turn-0 rescued heads).
 * - Bounded `<= 8 KiB` output with zero-ReDoS literal `query` or line/char paging.
 */
export function recallBranchEntry(options: {
  readonly branch: readonly SessionEntry[];
  readonly recallEntryId: string;
  readonly query?: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly charOffset?: number;
}): RecallBranchEntryResult {
  const { branch, recallEntryId } = options;
  const target = branch.find((entry) => entry.id === recallEntryId);
  if (!target) {
    throw new Error(
      `Entry "${recallEntryId}" is not on the active session branch.`,
    );
  }

  let baseText: string | null = null;
  let sourceKindLabel = "toolResult";
  if (target.type === "message" && target.message.role === "toolResult") {
    baseText = extractPureText(
      (target.message as unknown as { content?: unknown }).content,
    );
    sourceKindLabel = target.message.toolName ?? "toolResult";
  } else if (
    target.type === "custom_message" &&
    target.customType === "subagent-result"
  ) {
    baseText = extractPureText(target.content);
    sourceKindLabel = "subagent-result";
  } else {
    throw new Error(
      `Entry "${recallEntryId}" is not a recallable toolResult or subagent-result entry.`,
    );
  }

  if (baseText === null) {
    throw new Error(
      `Entry "${recallEntryId}" contains non-text/binary content and cannot be recalled as text.`,
    );
  }

  const provenanceDigests = new Set<string>();
  const provenanceRescuedHeads = new Map<string, string>();
  for (const entry of branch) {
    if (
      entry.type === "custom" &&
      entry.customType === OPENPI_FOLD_PROVENANCE_ENTRY_TYPE &&
      entry.data &&
      typeof entry.data === "object"
    ) {
      const data = entry.data as Partial<OpenPiFoldProvenanceData>;
      if (data.targetId === recallEntryId && typeof data.sha256 === "string") {
        provenanceDigests.add(data.sha256);
        if (typeof data.rescuedHead === "string" && data.rescuedHead) {
          provenanceRescuedHeads.set(data.sha256, data.rescuedHead);
        }
      }
    }
  }

  let effectiveText = baseText;
  let rescuedHead: string | undefined;

  for (const entry of branch) {
    if (entry.type !== "context_edit" || entry.targetId !== recallEntryId) {
      continue;
    }
    if (entry.replacement === null) {
      throw new Error(
        `Entry "${recallEntryId}" was omitted from context and cannot be recalled.`,
      );
    }
    const repText = extractPureText(
      (entry.replacement as { content?: unknown }).content,
    );
    if (repText === null) {
      throw new Error(
        `Entry "${recallEntryId}" was replaced with non-text content and cannot be recalled.`,
      );
    }
    const digest = sha256Text(repText);
    const verifiedOpenPiEdit = isVerifiedOpenPiFoldReplacement(
      recallEntryId,
      repText,
      provenanceDigests,
    );
    if (verifiedOpenPiEdit) {
      const head =
        provenanceRescuedHeads.get(digest) ?? extractRescuedHeadBlock(repText);
      if (head) {
        rescuedHead = head;
      }
    } else {
      // External redaction/rewrite takes precedence over raw disk text!
      effectiveText = repText;
      rescuedHead = undefined;
    }
  }

  if (rescuedHead && !effectiveText.startsWith(RESCUED_HEAD_MARKER)) {
    effectiveText = `${rescuedHead}\n\n${effectiveText}`;
  }

  const allLines = effectiveText.split("\n");
  const totalLines = allLines.length;
  const needle = options.query?.trim();

  if (needle) {
    const needleDisplay =
      needle.length > 80 ? `${needle.slice(0, 77)}...` : needle;
    const needleLower = needle.toLowerCase();
    const startSearchIdx = Math.max(0, (options.offset ?? 1) - 1);
    const matchIndices: number[] = [];
    for (let i = startSearchIdx; i < totalLines; i++) {
      if (allLines[i]!.toLowerCase().includes(needleLower)) {
        matchIndices.push(i);
      }
    }
    if (matchIndices.length === 0) {
      const header = clampUtf8Bytes(
        `[Recalled ${sourceKindLabel} entry ${recallEntryId} · ${totalLines} lines] 0 literal matches for ${JSON.stringify(needleDisplay)}${startSearchIdx > 0 ? ` from line ${startSearchIdx + 1}` : ""}.`,
        RECALL_MAX_BYTES,
      );
      return {
        text: header,
        entryId: recallEntryId,
        totalLines,
        returnedLines: 0,
      };
    }

    const includedLines = new Set<number>();
    for (const mIdx of matchIndices) {
      const lo = Math.max(startSearchIdx, mIdx - QUERY_HALO_LINES);
      const hi = Math.min(totalLines - 1, mIdx + QUERY_HALO_LINES);
      for (let k = lo; k <= hi; k++) includedLines.add(k);
    }
    const sorted = [...includedLines].sort((a, b) => a - b);

    const header = `[Recalled ${sourceKindLabel} entry ${recallEntryId} · ${matchIndices.length} match(es) for ${JSON.stringify(needleDisplay)} across ${totalLines} lines]`;
    const sampleFooter = `\n[Truncated at 8 KiB cap; continue with context_fold({ recall_entry_id: "${recallEntryId}", query: ${JSON.stringify(needleDisplay)}, offset: ${totalLines} })]`;
    const bodyMaxBytes = Math.max(
      256,
      RECALL_MAX_BYTES -
        Buffer.byteLength(header, "utf8") -
        Buffer.byteLength(sampleFooter, "utf8") -
        4,
    );

    const outBody: string[] = [];
    let usedBytes = 0;
    let lastIncluded = -1;
    let nextOffset: number | undefined;
    let returnedLines = 0;

    for (const idx of sorted) {
      const gap = lastIncluded >= 0 && idx > lastIncluded + 1 ? "  ..." : null;
      const rawLine = allLines[idx]!;
      const snippet = formatQuerySnippetLine(rawLine, needleLower, 1_800);
      let formatted = `L${idx + 1}: ${snippet}`;
      if (
        returnedLines === 0 &&
        Buffer.byteLength(formatted, "utf8") > bodyMaxBytes - 16
      ) {
        formatted = clampUtf8Bytes(formatted, bodyMaxBytes - 20) + "…";
      }
      const chunk = gap ? `${gap}\n${formatted}` : formatted;
      const chunkBytes = Buffer.byteLength(chunk, "utf8") + 1;
      if (usedBytes + chunkBytes > bodyMaxBytes && returnedLines > 0) {
        nextOffset = idx + 1;
        break;
      }
      if (gap) outBody.push(gap);
      outBody.push(formatted);
      usedBytes += chunkBytes;
      lastIncluded = idx;
      returnedLines += 1;
    }

    const footer =
      nextOffset !== undefined
        ? `\n[Truncated at 8 KiB cap; continue with context_fold({ recall_entry_id: "${recallEntryId}", query: ${JSON.stringify(needleDisplay)}, offset: ${nextOffset} })]`
        : "";
    return {
      text: clampUtf8Bytes(
        `${header}\n${outBody.join("\n")}${footer}`,
        RECALL_MAX_BYTES,
      ),
      entryId: recallEntryId,
      totalLines,
      returnedLines,
      ...(nextOffset !== undefined ? { nextOffset } : {}),
    };
  }

  // Line + code-point slice recall
  const startLine = options.offset ?? 1;
  if (
    !Number.isSafeInteger(startLine) ||
    startLine < 1 ||
    startLine > totalLines
  ) {
    throw new Error(
      `Recall offset ${startLine} is out of bounds (entry "${recallEntryId}" has ${totalLines} line(s)).`,
    );
  }
  const lineLimit = Math.min(
    MAX_RECALL_LINE_LIMIT,
    Math.max(1, options.limit ?? DEFAULT_RECALL_LINE_LIMIT),
  );
  const charOffset = options.charOffset ?? 0;
  if (!Number.isSafeInteger(charOffset) || charOffset < 0) {
    throw new Error(`Invalid char_offset ${charOffset}.`);
  }

  // Single-line / long-line char_offset mode when charOffset > 0 or startLine itself exceeds budget
  const firstPoints = Array.from(allLines[startLine - 1]!);
  if (
    charOffset > 0 ||
    Buffer.byteLength(allLines[startLine - 1]!, "utf8") > RECALL_MAX_BYTES - 512
  ) {
    if (charOffset > firstPoints.length) {
      throw new Error(
        `char_offset ${charOffset} exceeds line ${startLine} length (${firstPoints.length} chars).`,
      );
    }
    const maxBudgetBytes = RECALL_MAX_BYTES - 320;
    let endPoint = Math.min(firstPoints.length, charOffset + maxBudgetBytes);
    let slice = firstPoints.slice(charOffset, endPoint).join("");
    while (
      Buffer.byteLength(slice, "utf8") > maxBudgetBytes &&
      endPoint > charOffset + 1
    ) {
      endPoint = Math.max(
        charOffset + 1,
        charOffset + Math.floor((endPoint - charOffset) * 0.8),
      );
      slice = firstPoints.slice(charOffset, endPoint).join("");
    }
    const nextCharOffset = endPoint < firstPoints.length ? endPoint : undefined;
    const nextOffset =
      nextCharOffset === undefined && startLine < totalLines
        ? startLine + 1
        : undefined;
    const header = `[Recalled ${sourceKindLabel} entry ${recallEntryId} · line ${startLine}/${totalLines}, chars ${charOffset}..${endPoint} of ${firstPoints.length}]`;
    const footer =
      nextCharOffset !== undefined
        ? `\n[Continue long line with context_fold({ recall_entry_id: "${recallEntryId}", offset: ${startLine}, char_offset: ${nextCharOffset} })]`
        : nextOffset !== undefined
          ? `\n[Continue next line with context_fold({ recall_entry_id: "${recallEntryId}", offset: ${nextOffset} })]`
          : "";
    return {
      text: clampUtf8Bytes(
        `${header}\nL${startLine}: ${slice}${footer}`,
        RECALL_MAX_BYTES,
      ),
      entryId: recallEntryId,
      totalLines,
      returnedLines: 1,
      ...(nextOffset !== undefined ? { nextOffset } : {}),
      ...(nextCharOffset !== undefined ? { nextCharOffset } : {}),
    };
  }

  const endLineLimit = Math.min(totalLines, startLine - 1 + lineLimit);
  const sampleHeader = `[Recalled ${sourceKindLabel} entry ${recallEntryId} · lines ${startLine}-${totalLines} of ${totalLines}]`;
  const sampleFooter = `\n[More lines available: context_fold({ recall_entry_id: "${recallEntryId}", offset: ${totalLines} })]`;
  const maxBodyBytes = Math.max(
    256,
    RECALL_MAX_BYTES -
      Buffer.byteLength(sampleHeader, "utf8") -
      Buffer.byteLength(sampleFooter, "utf8") -
      4,
  );
  const outLines: string[] = [];
  let usedBytes = 0;
  let nextOffset: number | undefined;
  let lastLineShown = startLine - 1;

  for (let idx = startLine - 1; idx < endLineLimit; idx++) {
    const formatted = `L${idx + 1}: ${allLines[idx]!}`;
    const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
    if (usedBytes + lineBytes > maxBodyBytes && outLines.length > 0) {
      nextOffset = idx + 1;
      break;
    }
    outLines.push(formatted);
    usedBytes += lineBytes;
    lastLineShown = idx + 1;
  }
  if (nextOffset === undefined && lastLineShown < totalLines) {
    nextOffset = lastLineShown + 1;
  }

  const header = `[Recalled ${sourceKindLabel} entry ${recallEntryId} · lines ${startLine}-${lastLineShown} of ${totalLines}]`;
  const footer =
    nextOffset !== undefined
      ? `\n[More lines available: context_fold({ recall_entry_id: "${recallEntryId}", offset: ${nextOffset} })]`
      : "";

  return {
    text: clampUtf8Bytes(
      `${header}\n${outLines.join("\n")}${footer}`,
      RECALL_MAX_BYTES,
    ),
    entryId: recallEntryId,
    totalLines,
    returnedLines: outLines.length,
    ...(nextOffset !== undefined ? { nextOffset } : {}),
  };
}

export const CONTEXT_FOLD_TOOL_DESCRIPTION =
  "Fold earlier tool outputs (summary) or recall a folded entry (recall_entry_id).";

export const CONTEXT_FOLD_PROMPT_SNIPPET = "Fold/recall earlier tool outputs";

const ContextFoldParams = Type.Object({
  summary: Type.Optional(Type.String()),
  call_ids: Type.Optional(Type.Array(Type.String(), { maxItems: 64 })),
  entry_ids: Type.Optional(Type.Array(Type.String(), { maxItems: 64 })),
  keep_recent_turns: Type.Optional(Type.Integer({ minimum: 0, maximum: 20 })),
  recall_entry_id: Type.Optional(Type.String()),
  query: Type.Optional(Type.String()),
  offset: Type.Optional(Type.Integer({ minimum: 1 })),
  limit: Type.Optional(
    Type.Integer({ minimum: 1, maximum: MAX_RECALL_LINE_LIMIT }),
  ),
  char_offset: Type.Optional(Type.Integer({ minimum: 0 })),
});

export default function contextFold(pi: ExtensionAPI) {
  let pendingItems: PlannedMilestoneEdit[] = [];

  const syncTools = () =>
    patchOwnedTools(pi, "contextFold", {
      enable: OPENPI_TOOL_SURFACE.contextFold.resident,
    });

  pi.on("session_start", () => {
    pendingItems = [];
    syncTools();
  });

  pi.on("session_tree", () => {
    pendingItems = [];
    syncTools();
  });

  pi.on("turn_start", () => {
    pendingItems = [];
  });

  pi.on("turn_end", (event, ctx) => {
    if (pendingItems.length === 0) return undefined;
    const queued = pendingItems;
    pendingItems = [];
    if (
      event.outcome !== "completed" ||
      ctx?.signal?.aborted ||
      !Array.isArray(event.entries)
    ) {
      return undefined;
    }
    const alreadyEdited = new Set(
      event.entries.flatMap((entry) =>
        entry.type === "context_edit" ? [entry.targetId] : [],
      ),
    );
    const deduped: Array<ContextEditEntryDraft | CustomEntryDraft> = [];
    for (const item of queued) {
      if (alreadyEdited.has(item.draft.targetId)) continue;
      alreadyEdited.add(item.draft.targetId);
      deduped.push(item.draft);
      deduped.push(
        buildFoldProvenanceDraft(item.draft.targetId, item.stubText),
      );
    }
    if (deduped.length === 0) return undefined;
    return {
      entries: [...event.entries, ...deduped],
    };
  });

  pi.on("session_shutdown", () => {
    pendingItems = [];
  });

  pi.registerTool(
    defineTool({
      name: "context_fold",
      label: "Fold Context",
      description: CONTEXT_FOLD_TOOL_DESCRIPTION,
      promptSnippet: CONTEXT_FOLD_PROMPT_SNIPPET,
      parameters: ContextFoldParams,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        if (params.recall_entry_id !== undefined) {
          if (
            params.summary !== undefined ||
            params.call_ids !== undefined ||
            params.entry_ids !== undefined ||
            params.keep_recent_turns !== undefined
          ) {
            throw new Error(
              "context_fold recall mode (recall_entry_id) cannot be combined with fold parameters (summary, call_ids, entry_ids, keep_recent_turns).",
            );
          }
          const recallId = params.recall_entry_id.trim();
          if (!recallId) {
            throw new Error(
              "context_fold recall requires a non-empty recall_entry_id.",
            );
          }
          const branch = ctx.sessionManager.getBranch();
          const recalled = recallBranchEntry({
            branch,
            recallEntryId: recallId,
            query: params.query,
            offset: params.offset,
            limit: params.limit,
            charOffset: params.char_offset,
          });
          return {
            content: [{ type: "text", text: recalled.text }],
            details: {
              recalledEntryId: recalled.entryId,
              totalLines: recalled.totalLines,
              returnedLines: recalled.returnedLines,
              ...(recalled.nextOffset !== undefined
                ? { nextOffset: recalled.nextOffset }
                : {}),
              ...(recalled.nextCharOffset !== undefined
                ? { nextCharOffset: recalled.nextCharOffset }
                : {}),
            },
          };
        }

        if (
          params.query !== undefined ||
          params.offset !== undefined ||
          params.limit !== undefined ||
          params.char_offset !== undefined
        ) {
          throw new Error(
            "query, offset, limit, and char_offset require recall_entry_id.",
          );
        }

        const trimmedSummary = (params.summary ?? "").trim();
        if (!trimmedSummary) {
          throw new Error(
            "context_fold requires a non-empty milestone summary.",
          );
        }

        const manager = ctx.sessionManager as {
          buildSessionProjection?: () => {
            entries: readonly ProjectedSessionEntry[];
          };
          getBranch: () => Parameters<typeof buildSessionProjection>[0];
        };
        const contextEntries =
          typeof manager.buildSessionProjection === "function"
            ? manager.buildSessionProjection().entries
            : buildSessionProjection(manager.getBranch()).entries;

        const plan = planMilestoneContextFold({
          contextEntries,
          ...(params.call_ids !== undefined
            ? { callIds: params.call_ids }
            : {}),
          ...(params.entry_ids !== undefined
            ? { entryIds: params.entry_ids }
            : {}),
          ...(params.keep_recent_turns !== undefined
            ? { keepRecentTurns: params.keep_recent_turns }
            : {}),
        });

        const queuedIds = new Set(
          pendingItems.map((item) => item.draft.targetId),
        );
        const freshItems = plan.items.filter(
          (item) => !queuedIds.has(item.draft.targetId),
        );
        const freshSavedChars = freshItems.reduce(
          (sum, item) => sum + item.savedChars,
          0,
        );
        pendingItems.push(...freshItems);

        const ambiguityNote =
          plan.skippedAmbiguousCallIds.length > 0
            ? ` Skipped ambiguous reused call_ids (${plan.skippedAmbiguousCallIds.join(", ")}); pass entry_ids for exact entry selection.`
            : "";
        const text =
          freshItems.length > 0
            ? `Milestone recorded (${freshItems.length} earlier tool output(s) queued for folding at turn end, ~${formatKiB(freshSavedChars)} estimated).${ambiguityNote}\nSummary: ${trimmedSummary}`
            : `Milestone recorded (no new eligible earlier heavy tool outputs to fold).${ambiguityNote}\nSummary: ${trimmedSummary}`;

        return {
          content: [{ type: "text", text }],
          details: {
            foldedCount: freshItems.length,
            savedChars: freshSavedChars,
          },
        };
      },
      renderCall(args, theme) {
        const suffix = args?.recall_entry_id ? " recall" : "";
        return new Text(theme.fg("toolTitle", `context_fold${suffix}`), 0, 0);
      },
      renderResult(result, _options, theme) {
        const first = result.content[0];
        const text = first?.type === "text" ? first.text : "";
        const firstLine = text.split("\n")[0] ?? "Milestone recorded";
        return new Text(theme.fg("dim", firstLine), 0, 0);
      },
    }),
  );
}
