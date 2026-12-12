import type {
  ContextEditEntryDraft,
  ProjectedSessionEntry,
} from "@earendil-works/pi-coding-agent";

export const FOLDED_OUTPUT_MARKER = "[... folded ";
export const MIN_SUPERSEDED_FOLD_CHARS = 12_288; // 12 KiB
export const MIN_STALE_BATCH_ENTRY_CHARS = 20_480; // 20 KiB
export const MIN_STALE_BATCH_TOTAL_CHARS = 24_576; // 24 KiB
export const MIN_STALE_ASSISTANT_TURNS_AGO = 3;

const HEAD_LINES = 6;
const TAIL_LINES = 18;
const MAX_FOLDED_CHARS = 1_600;
const CHARS_PER_ESTIMATED_TOKEN = 4;

interface ToolCallSignature {
  readonly toolName: string;
  readonly key: string | null;
}

export function normalizeCommandKey(command: unknown) {
  if (typeof command !== "string") return null;
  // Strip trailing log redirection / status capture / head|tail filters models often add on re-runs
  // (e.g. `node scripts/build.mjs > /tmp/out.log 2>&1; status=$?; tail -5 /tmp/out.log; exit "$status"`).
  const firstClause =
    command.split(/\s*(?:;|\|\s*(?:tail|head|tee)\b)/u)[0] ?? "";
  const strippedRedirects = firstClause
    .replace(/\s+(?:\d*>>?|\d*>&\d+)\s*\S+/gu, "")
    .trim()
    .replace(/\s+/gu, " ");
  return strippedRedirects.length > 0 ? `bash:${strippedRedirects}` : null;
}

function normalizeFullReadKey(args: Record<string, unknown>) {
  // OpenAI/Codex strict grammar emits explicit `null` for omitted optional parameters.
  if (args.offset != null || args.limit != null) return null;
  const rawPath = args.path;
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) return null;
  return `read:${rawPath.trim()}`;
}

function extractToolCallSignature(
  toolName: string,
  args: unknown,
): ToolCallSignature {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { toolName, key: null };
  }
  const record = args as Record<string, unknown>;
  if (toolName === "bash" || toolName === "powershell") {
    return { toolName, key: normalizeCommandKey(record.command) };
  }
  if (toolName === "read") {
    return { toolName, key: normalizeFullReadKey(record) };
  }
  return { toolName, key: null };
}

function extractPureText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const chunks: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") return null;
    const typed = part as { type?: unknown; text?: unknown };
    if (typed.type !== "text" || typeof typed.text !== "string") {
      // Never fold tool results carrying images or non-text blocks.
      return null;
    }
    chunks.push(typed.text);
  }
  return chunks.join("\n");
}

function estimateMessageChars(messages: ProjectedSessionEntry["messages"]) {
  let chars = 0;
  for (const msg of messages) {
    const record = msg as unknown as { content?: unknown };
    if (typeof record.content === "string") {
      chars += record.content.length;
    } else if (Array.isArray(record.content)) {
      for (const part of record.content) {
        if (part && typeof part === "object") {
          const text = (part as { text?: unknown }).text;
          if (typeof text === "string") chars += text.length;
        }
      }
    }
  }
  return chars;
}

function formatKiB(chars: number) {
  return `${(chars / 1024).toFixed(1)} KiB`;
}

export function buildFoldedToolResultText(
  rawText: string,
  toolName: string,
  entryId: string,
): string {
  const lines = rawText.split("\n");
  if (lines.length <= HEAD_LINES + TAIL_LINES + 4) {
    const headSlice = rawText.slice(0, 420);
    const tailSlice = rawText.slice(-820);
    const omittedChars = Math.max(
      0,
      rawText.length - headSlice.length - tailSlice.length,
    );
    return `${headSlice}\n${FOLDED_OUTPUT_MARKER}${formatKiB(omittedChars)} of earlier ${toolName} output; raw output preserved in session entry ${entryId} ...]\n${tailSlice}`;
  }

  const head = lines.slice(0, HEAD_LINES).join("\n").slice(0, 480);
  const tail = lines.slice(-TAIL_LINES).join("\n").slice(-880);
  const omittedLines = Math.max(1, lines.length - HEAD_LINES - TAIL_LINES);
  const banner = `${FOLDED_OUTPUT_MARKER}${omittedLines} lines (${formatKiB(rawText.length)}) of earlier ${toolName} output; raw output preserved in session entry ${entryId} ...]`;
  const combined = `${head}\n${banner}\n${tail}`;
  return combined.length <= MAX_FOLDED_CHARS
    ? combined
    : `${head.slice(0, 360)}\n${banner}\n${tail.slice(-760)}`;
}

export interface ContextFoldingPlan {
  readonly edits: ContextEditEntryDraft[];
  readonly savedChars: number;
  readonly savedTokensEstimate: number;
}

export function planTurnEndContextFolding(options: {
  readonly contextEntries: readonly ProjectedSessionEntry[];
  readonly currentTurnToolResultIds: ReadonlySet<string>;
}): ContextFoldingPlan {
  const { contextEntries, currentTurnToolResultIds } = options;
  if (contextEntries.length === 0) {
    return { edits: [], savedChars: 0, savedTokensEstimate: 0 };
  }

  // 1. Index every assistant toolCall -> signature, and count assistant turns.
  const callSignatures = new Map<string, ToolCallSignature>();
  let totalAssistantTurns = 0;
  const entryAssistantTurnIndex = new Array<number>(contextEntries.length).fill(
    0,
  );
  const entryChars = new Array<number>(contextEntries.length).fill(0);

  for (let i = 0; i < contextEntries.length; i++) {
    const projected = contextEntries[i]!;
    entryChars[i] = estimateMessageChars(projected.messages);
    for (const msg of projected.messages) {
      if (msg.role === "assistant") {
        totalAssistantTurns += 1;
        if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (
              block &&
              typeof block === "object" &&
              (block as { type?: unknown }).type === "toolCall"
            ) {
              const call = block as {
                id?: unknown;
                name?: unknown;
                arguments?: unknown;
              };
              if (
                typeof call.id === "string" &&
                typeof call.name === "string"
              ) {
                callSignatures.set(
                  call.id,
                  extractToolCallSignature(call.name, call.arguments),
                );
              }
            }
          }
        }
      }
    }
    entryAssistantTurnIndex[i] = totalAssistantTurns;
  }

  // 2. Collect repeat-keys executed in the CURRENT turn (only successful results supersede prior ones).
  const currentTurnKeys = new Set<string>();
  for (const projected of contextEntries) {
    if (!currentTurnToolResultIds.has(projected.sourceEntry.id)) continue;
    for (const msg of projected.messages) {
      if (msg.role !== "toolResult") continue;
      if (msg.isError) continue;
      const sig = callSignatures.get(msg.toolCallId);
      if (sig?.key) currentTurnKeys.add(sig.key);
    }
  }
  // Also allow an erroring re-run of the exact same bash command to supersede an older giant run
  // because the fresh run already carries the current failure output.
  for (const projected of contextEntries) {
    if (!currentTurnToolResultIds.has(projected.sourceEntry.id)) continue;
    for (const msg of projected.messages) {
      if (msg.role !== "toolResult") continue;
      const sig = callSignatures.get(msg.toolCallId);
      if (
        sig?.key &&
        (sig.toolName === "bash" || sig.toolName === "powershell")
      ) {
        currentTurnKeys.add(sig.key);
      }
    }
  }

  interface Candidate {
    readonly index: number;
    readonly entryId: string;
    readonly toolName: string;
    readonly rawText: string;
    readonly foldedText: string;
    readonly savedChars: number;
    readonly superseded: boolean;
  }

  const candidates: Candidate[] = [];
  for (let i = 0; i < contextEntries.length; i++) {
    const projected = contextEntries[i]!;
    const entryId = projected.sourceEntry.id;
    // Never fold results produced in the current turn.
    if (currentTurnToolResultIds.has(entryId)) continue;
    if (projected.messages.length !== 1) continue;
    const msg = projected.messages[0]!;
    if (msg.role !== "toolResult") continue;

    const rawText = extractPureText(msg.content);
    if (!rawText || rawText.includes(FOLDED_OUTPUT_MARKER)) continue;
    if (rawText.length < MIN_SUPERSEDED_FOLD_CHARS) continue;

    const sig = callSignatures.get(msg.toolCallId);
    const toolName = sig?.toolName ?? msg.toolName ?? "tool";
    if (
      toolName !== "bash" &&
      toolName !== "powershell" &&
      toolName !== "read"
    ) {
      continue;
    }

    const superseded = Boolean(sig?.key && currentTurnKeys.has(sig.key));
    const turnsAgo = totalAssistantTurns - entryAssistantTurnIndex[i]!;
    const staleHeavy =
      (toolName === "bash" || toolName === "powershell") &&
      turnsAgo >= MIN_STALE_ASSISTANT_TURNS_AGO &&
      rawText.length >= MIN_STALE_BATCH_ENTRY_CHARS;

    if (!superseded && !staleHeavy) continue;

    const foldedText = buildFoldedToolResultText(rawText, toolName, entryId);
    const savedChars = rawText.length - foldedText.length;
    if (savedChars < 4_096) continue;

    candidates.push({
      index: i,
      entryId,
      toolName,
      rawText,
      foldedText,
      savedChars,
      superseded,
    });
  }

  if (candidates.length === 0) {
    return { edits: [], savedChars: 0, savedTokensEstimate: 0 };
  }

  // Decide whether to fold:
  // - Superseded candidates are folded when total savedChars >= 0.5 * suffixCharsBeforeCurrentTurn
  //   (break-even in ~4-5 turns even under strict prefix cache, and immediate win when suffix is small).
  // - Non-superseded stale batch candidates require total savedChars >= MIN_STALE_BATCH_TOTAL_CHARS
  //   AND total savedChars >= 1.5 * suffixCharsBeforeCurrentTurn.
  const hasSuperseded = candidates.some((c) => c.superseded);
  const activeCandidates = hasSuperseded
    ? candidates
    : candidates.filter((c) => !c.superseded);
  const totalSaved = activeCandidates.reduce((sum, c) => sum + c.savedChars, 0);

  if (!hasSuperseded && totalSaved < MIN_STALE_BATCH_TOTAL_CHARS) {
    return { edits: [], savedChars: 0, savedTokensEstimate: 0 };
  }

  const earliestIdx = Math.min(...activeCandidates.map((c) => c.index));
  const candidateIndices = new Set(activeCandidates.map((c) => c.index));
  let suffixCharsBeforeCurrentTurn = 0;
  for (let i = earliestIdx + 1; i < contextEntries.length; i++) {
    const entryId = contextEntries[i]!.sourceEntry.id;
    // Current-turn tool results are not yet cached in any prior provider request!
    if (currentTurnToolResultIds.has(entryId)) continue;
    if (candidateIndices.has(i)) continue;
    suffixCharsBeforeCurrentTurn += entryChars[i]!;
  }

  const requiredRatio = hasSuperseded ? 0.5 : 1.5;
  if (totalSaved < suffixCharsBeforeCurrentTurn * requiredRatio) {
    return { edits: [], savedChars: 0, savedTokensEstimate: 0 };
  }

  const edits: ContextEditEntryDraft[] = activeCandidates.map((c) => ({
    type: "context_edit" as const,
    targetId: c.entryId,
    replacement: {
      content: [{ type: "text" as const, text: c.foldedText }],
    },
  }));

  return {
    edits,
    savedChars: totalSaved,
    savedTokensEstimate: Math.floor(totalSaved / CHARS_PER_ESTIMATED_TOKEN),
  };
}
