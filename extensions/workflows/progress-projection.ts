import {
  type AgentSession,
  calculateContextTokens,
  estimateTokens,
} from "@earendil-works/pi-coding-agent";
import { projectNestedToolResults } from "../../web/protocol/types.ts";
import { type AgentUsage, emptyUsage, type TranscriptEntry } from "./model.ts";
import { safeStringify, truncateUtf8 } from "./serialization.ts";

const TRANSCRIPT_ENTRY_MAX_BYTES = 16 * 1024;
const TRANSCRIPT_TOTAL_MAX_BYTES = 256 * 1024;
const TRANSCRIPT_MAX_ENTRIES = 200;

type AgentMessage = AgentSession["messages"][number];
export type ProgressAssistantMessage = Extract<
  AgentMessage,
  { role: "assistant" }
>;

export interface ProgressToolTiming {
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
}

type ContextTokens = number | null | undefined;

interface ProjectedTranscriptEntry extends Omit<TranscriptEntry, "toolCallId"> {
  sourceTextTruncated: boolean;
  sourceToolCallId?: string;
  textBytes: number;
  evidenceBytes: number;
  entryBytes: number;
  truncatedToolCallId?: string;
  truncatedParentToolCallId?: string;
  baseItem: TranscriptEntry;
}

const EMPTY_TOOL_TIMINGS: ReadonlyMap<string, ProgressToolTiming> = new Map();
const TAIL_CAPACITY = TRANSCRIPT_MAX_ENTRIES - 1;

export interface AgentProgressProjectionSnapshot {
  preview: string;
  usage: AgentUsage;
  latestAssistant?: ProgressAssistantMessage;
  transcript: TranscriptEntry[];
}

function validAssistantContextTokens(message: ProgressAssistantMessage) {
  if (
    message.stopReason === "aborted" ||
    message.stopReason === "error" ||
    !message.usage
  ) {
    return undefined;
  }
  const tokens = calculateContextTokens(message.usage);
  return tokens > 0 ? tokens : undefined;
}

function boundedSourceText(text: string) {
  const bounded = truncateUtf8(text, TRANSCRIPT_ENTRY_MAX_BYTES);
  return {
    text: bounded,
    textBytes: Buffer.byteLength(bounded, "utf8"),
    sourceTextTruncated: bounded !== text,
  };
}

function safeJson(value: unknown) {
  return safeStringify(value, {
    maxBytes: TRANSCRIPT_ENTRY_MAX_BYTES,
    maxDepth: 12,
    maxNodes: 2_000,
  });
}

function makeProjectedEntry(
  fields: Omit<ProjectedTranscriptEntry, "entryBytes" | "baseItem">,
): ProjectedTranscriptEntry {
  const entryBytes = fields.textBytes + fields.evidenceBytes;
  const baseItem: TranscriptEntry = {
    role: fields.role,
    text: fields.sourceTextTruncated
      ? `${fields.text}\n[transcript entry truncated]`
      : fields.text,
    ...(fields.name === undefined ? {} : { name: fields.name }),
    ...(fields.truncatedToolCallId === undefined
      ? {}
      : { toolCallId: fields.truncatedToolCallId }),
    ...(fields.isError === undefined ? {} : { isError: fields.isError }),
    ...(fields.parentToolCallId === undefined
      ? {}
      : {
          parentToolCallId: fields.truncatedParentToolCallId!,
          status: fields.status,
          argsTruncated: fields.argsTruncated || fields.sourceTextTruncated,
          evidenceArguments: fields.evidenceArguments,
        }),
    ...(fields.timestamp === undefined ? {} : { timestamp: fields.timestamp }),
  };
  return { ...fields, entryBytes, baseItem };
}

function messageEntries(message: AgentMessage): ProjectedTranscriptEntry[] {
  if (message.role === "user") {
    const source =
      typeof message.content === "string"
        ? message.content
        : message.content
            .map((part) =>
              part.type === "text" ? part.text : `[image: ${part.mimeType}]`,
            )
            .join("\n");
    if (!source.trim()) return [];
    return [
      makeProjectedEntry({
        role: "user",
        ...boundedSourceText(source),
        evidenceBytes: 0,
        timestamp: message.timestamp,
      }),
    ];
  }

  if (message.role === "assistant") {
    const entries: ProjectedTranscriptEntry[] = [];
    for (const part of message.content) {
      if (part.type === "text" && part.text.trim()) {
        entries.push(
          makeProjectedEntry({
            role: "assistant",
            ...boundedSourceText(part.text),
            evidenceBytes: 0,
            timestamp: message.timestamp,
          }),
        );
        continue;
      }
      if (part.type === "thinking" && part.thinking.trim()) {
        entries.push(
          makeProjectedEntry({
            role: "thinking",
            ...boundedSourceText(part.thinking),
            evidenceBytes: 0,
            timestamp: message.timestamp,
          }),
        );
        continue;
      }
      if (part.type === "toolCall") {
        entries.push(
          makeProjectedEntry({
            role: "tool",
            ...boundedSourceText(safeJson(part.arguments)),
            evidenceBytes: 0,
            name: part.name,
            sourceToolCallId: part.id,
            truncatedToolCallId: truncateUtf8(part.id, 1024),
            timestamp: message.timestamp,
          }),
        );
      }
    }
    return entries;
  }

  if (message.role !== "toolResult") return [];
  const source = message.content
    .map((part) =>
      part.type === "text" ? part.text : `[image: ${part.mimeType}]`,
    )
    .join("\n");
  return [
    ...projectNestedToolResults(message.toolCallId, message.nestedCalls).map(
      (nested): ProjectedTranscriptEntry =>
        makeProjectedEntry({
          role: "toolResult",
          ...boundedSourceText(nested.argsPreview ?? ""),
          evidenceBytes: nested.evidenceArguments
            ? Buffer.byteLength(JSON.stringify(nested.evidenceArguments))
            : 0,
          name: nested.name,
          sourceToolCallId: nested.toolId,
          truncatedToolCallId: truncateUtf8(nested.toolId, 1024),
          parentToolCallId: nested.parentToolCallId,
          truncatedParentToolCallId:
            nested.parentToolCallId === undefined
              ? undefined
              : truncateUtf8(nested.parentToolCallId, 1024),
          status: nested.status,
          isError: nested.isError,
          argsTruncated: nested.argsTruncated,
          evidenceArguments: nested.evidenceArguments,
          timestamp: message.timestamp,
        }),
    ),
    makeProjectedEntry({
      role: "toolResult",
      ...boundedSourceText(source),
      evidenceBytes: 0,
      name: message.toolName,
      sourceToolCallId: message.toolCallId,
      truncatedToolCallId: truncateUtf8(message.toolCallId, 1024),
      isError: message.isError,
      timestamp: message.timestamp,
    }),
  ];
}

function assistantText(message: ProgressAssistantMessage) {
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function addAssistantUsage(
  usage: AgentUsage,
  message: ProgressAssistantMessage,
) {
  usage.turns++;
  const current = message.usage;
  if (!current) return;
  usage.input += current.input || 0;
  usage.output += current.output || 0;
  usage.cacheRead += current.cacheRead || 0;
  usage.cacheWrite += current.cacheWrite || 0;
  usage.cost += current.cost?.total || 0;
}

function toolMetadata(
  toolCallId: string,
  truncatedToolCallId: string,
  timings: ReadonlyMap<string, ProgressToolTiming>,
) {
  const timing = timings.size > 0 ? timings.get(toolCallId) : undefined;
  return {
    toolCallId: truncatedToolCallId,
    ...(timing?.startedAt === undefined ? {} : { startedAt: timing.startedAt }),
    ...(timing?.finishedAt === undefined
      ? {}
      : { finishedAt: timing.finishedAt }),
    ...(timing?.durationMs === undefined
      ? {}
      : { durationMs: timing.durationMs }),
  };
}

/**
 * Bounded, ephemeral projection of Pi's active child messages.
 *
 * Pi remains canonical. Normal finalized messages are folded once; startup,
 * compaction, and terminal settlement replace this state from Pi's messages.
 */
export class AgentProgressProjection {
  private usage = emptyUsage();
  private preview = "";
  private latestAssistant?: ProgressAssistantMessage;
  private firstEntry?: ProjectedTranscriptEntry;
  private tailRing: Array<ProjectedTranscriptEntry | undefined> = [];
  private tailHead = 0;
  private tailCount = 0;
  private tailBytes = 0;
  private totalEntries = 0;
  private contextTokens: ContextTokens;
  private version = 0;
  private cachedEmptyTimingsVersion = -1;
  private cachedEmptyTimingsTranscript?: TranscriptEntry[];

  constructor(
    messages: readonly AgentMessage[] = [],
    contextTokens?: ContextTokens,
  ) {
    this.replace(messages, contextTokens);
  }

  replace(messages: readonly AgentMessage[], contextTokens?: ContextTokens) {
    this.usage = emptyUsage();
    this.preview = "";
    this.latestAssistant = undefined;
    this.firstEntry = undefined;
    this.tailRing = [];
    this.tailHead = 0;
    this.tailCount = 0;
    this.tailBytes = 0;
    this.totalEntries = 0;
    this.contextTokens = contextTokens;
    this.version++;
    for (const message of messages) this.ingest(message, false);
  }

  append(message: AgentMessage) {
    this.version++;
    this.ingest(message, true);
  }

  private ingest(message: AgentMessage, updateContext: boolean) {
    if (message.role === "assistant") {
      addAssistantUsage(this.usage, message);
      this.latestAssistant = message;
      const text = assistantText(message);
      if (text) this.preview = text;
    }

    if (updateContext && this.contextTokens !== undefined) {
      const assistantTokens =
        message.role === "assistant"
          ? validAssistantContextTokens(message)
          : undefined;
      if (assistantTokens !== undefined) {
        this.contextTokens = assistantTokens;
      } else if (this.contextTokens !== null) {
        this.contextTokens += estimateTokens(message);
      }
    }

    for (const entry of messageEntries(message)) this.pushEntry(entry);
  }

  private pushEntry(entry: ProjectedTranscriptEntry) {
    this.totalEntries++;
    if (!this.firstEntry) {
      this.firstEntry = entry;
      return;
    }
    if (this.tailCount < TAIL_CAPACITY) {
      this.tailRing.push(entry);
      this.tailCount++;
      this.tailBytes += entry.entryBytes;
    } else {
      const evicted = this.tailRing[this.tailHead]!;
      this.tailBytes -= evicted.entryBytes;
      this.tailRing[this.tailHead] = entry;
      this.tailBytes += entry.entryBytes;
      this.tailHead = (this.tailHead + 1) % TAIL_CAPACITY;
    }
  }

  private projectEntry(
    entry: ProjectedTranscriptEntry,
    remaining: number,
    toolTimings: ReadonlyMap<string, ProgressToolTiming>,
  ): { item: TranscriptEntry; bytes: number } {
    if (
      entry.entryBytes <= remaining &&
      (toolTimings.size === 0 ||
        entry.sourceToolCallId === undefined ||
        !toolTimings.has(entry.sourceToolCallId))
    ) {
      return { item: entry.baseItem, bytes: entry.entryBytes };
    }
    const evidenceBytes = entry.evidenceBytes;
    const retainEvidence = evidenceBytes <= remaining;
    const textBudget = Math.min(
      TRANSCRIPT_ENTRY_MAX_BYTES,
      remaining - (retainEvidence ? evidenceBytes : 0),
    );
    let text: string;
    let textBytes: number;
    if (entry.textBytes <= textBudget) {
      text = entry.text;
      textBytes = entry.textBytes;
    } else {
      text = truncateUtf8(entry.text, textBudget);
      textBytes = Buffer.byteLength(text, "utf8");
    }
    const truncated = entry.sourceTextTruncated || text !== entry.text;
    const item: TranscriptEntry = {
      role: entry.role,
      text: truncated ? `${text}\n[transcript entry truncated]` : text,
      ...(entry.name === undefined ? {} : { name: entry.name }),
      ...(entry.sourceToolCallId === undefined
        ? {}
        : toolMetadata(
            entry.sourceToolCallId,
            entry.truncatedToolCallId!,
            toolTimings,
          )),
      ...(entry.isError === undefined ? {} : { isError: entry.isError }),
      ...(entry.parentToolCallId === undefined
        ? {}
        : {
            parentToolCallId: entry.truncatedParentToolCallId!,
            status: entry.status,
            argsTruncated: entry.argsTruncated || truncated || !retainEvidence,
            evidenceArguments: retainEvidence
              ? entry.evidenceArguments
              : undefined,
          }),
      ...(entry.timestamp === undefined ? {} : { timestamp: entry.timestamp }),
    };
    return { item, bytes: textBytes + (retainEvidence ? evidenceBytes : 0) };
  }

  snapshot(
    toolTimings: ReadonlyMap<string, ProgressToolTiming> = EMPTY_TOOL_TIMINGS,
  ): AgentProgressProjectionSnapshot {
    const emptyTimings = toolTimings.size === 0;
    if (
      emptyTimings &&
      this.cachedEmptyTimingsVersion === this.version &&
      this.cachedEmptyTimingsTranscript !== undefined
    ) {
      return {
        preview: this.preview,
        usage: {
          ...this.usage,
          ...(typeof this.contextTokens === "number"
            ? { contextTokens: this.contextTokens }
            : {}),
        },
        latestAssistant: this.latestAssistant,
        transcript: this.cachedEmptyTimingsTranscript.slice(),
      };
    }

    let transcript: TranscriptEntry[];
    if (
      emptyTimings &&
      this.firstEntry &&
      this.firstEntry.entryBytes + this.tailBytes < TRANSCRIPT_TOTAL_MAX_BYTES
    ) {
      // Fast path: all retained entries fit under the byte cap with no timings.
      const retainedCount = 1 + this.tailCount;
      const truncated = retainedCount < this.totalEntries;
      transcript = new Array<TranscriptEntry>(
        retainedCount + (truncated ? 1 : 0),
      );
      transcript[0] = this.firstEntry.baseItem;
      if (this.tailCount < TAIL_CAPACITY) {
        for (let index = 0; index < this.tailCount; index++) {
          transcript[index + 1] = this.tailRing[index]!.baseItem;
        }
      } else {
        const firstPart = TAIL_CAPACITY - this.tailHead;
        for (let index = 0; index < firstPart; index++) {
          transcript[index + 1] =
            this.tailRing[this.tailHead + index]!.baseItem;
        }
        for (let index = 0; index < this.tailHead; index++) {
          transcript[firstPart + index + 1] = this.tailRing[index]!.baseItem;
        }
      }
      if (truncated) {
        transcript[retainedCount] = {
          role: "toolResult",
          name: "transcript",
          text: `[transcript truncated: retained ${retainedCount} of ${this.totalEntries} entries]`,
        };
      }
    } else {
      // Reserve the initial task, then spend the remaining byte budget on the
      // newest evidence. Forward selection would silently discard final errors
      // after enough large tool results, even below the entry-count limit.
      transcript = [];
      let totalBytes = 0;
      if (this.firstEntry) {
        const first = this.projectEntry(
          this.firstEntry,
          TRANSCRIPT_TOTAL_MAX_BYTES,
          toolTimings,
        );
        transcript.push(first.item);
        totalBytes += first.bytes;

        const tailNewestFirst: TranscriptEntry[] = [];
        for (let offset = this.tailCount - 1; offset >= 0; offset--) {
          const remaining = TRANSCRIPT_TOTAL_MAX_BYTES - totalBytes;
          if (remaining <= 0) break;
          const ringIndex =
            this.tailCount < TAIL_CAPACITY
              ? offset
              : (this.tailHead + offset) % TAIL_CAPACITY;
          const projected = this.projectEntry(
            this.tailRing[ringIndex]!,
            remaining,
            toolTimings,
          );
          tailNewestFirst.push(projected.item);
          totalBytes += projected.bytes;
        }
        // Budgeting order is not display order: keep the retained tail chronological.
        for (let index = tailNewestFirst.length - 1; index >= 0; index--) {
          transcript.push(tailNewestFirst[index]!);
        }
      }
      if (transcript.length < this.totalEntries) {
        transcript.push({
          role: "toolResult",
          name: "transcript",
          text: `[transcript truncated: retained ${transcript.length} of ${this.totalEntries} entries]`,
        });
      }
    }
    if (emptyTimings) {
      this.cachedEmptyTimingsVersion = this.version;
      this.cachedEmptyTimingsTranscript = transcript.slice();
    }
    return {
      preview: this.preview,
      usage: {
        ...this.usage,
        ...(typeof this.contextTokens === "number"
          ? { contextTokens: this.contextTokens }
          : {}),
      },
      latestAssistant: this.latestAssistant,
      transcript,
    };
  }
}

export function transcriptFromMessages(
  messages: AgentMessage[],
  toolTimings: ReadonlyMap<string, ProgressToolTiming> = EMPTY_TOOL_TIMINGS,
) {
  return new AgentProgressProjection(messages).snapshot(toolTimings).transcript;
}
