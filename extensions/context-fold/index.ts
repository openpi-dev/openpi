import {
  buildSessionProjection,
  type ContextEditEntryDraft,
  defineTool,
  type ExtensionAPI,
  type ProjectedSessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { FOLDED_OUTPUT_MARKER } from "../model-info/context-folding.ts";
import {
  OPENPI_TOOL_SURFACE,
  patchOwnedTools,
} from "../shared/tool-surface.ts";

export const MIN_EXPLICIT_CALL_FOLD_CHARS = 512;
export const MIN_SWEEP_CALL_FOLD_CHARS = 2_048;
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
 *
 * Safety invariants:
 * - Never touches `user`, `system`, `assistant` (toolCall), or governance entries.
 * - Never folds tool results belonging to the current in-flight assistant turn.
 * - Explicit empty `callIds: []` or `entryIds: []` is a strict no-op (never widens
 *   into a historical sweep).
 * - Reused `toolCallId`s matching more than one historical `toolResult` are skipped
 *   as ambiguous rather than blindly folding multiple entries.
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

export const CONTEXT_FOLD_TOOL_DESCRIPTION =
  "Fold obsolete heavy tool outputs from earlier turns into a milestone summary (raw history preserved).";

export const CONTEXT_FOLD_PROMPT_SNIPPET =
  "Fold obsolete tool outputs at milestones";

const ContextFoldParams = Type.Object({
  summary: Type.String(),
  call_ids: Type.Optional(Type.Array(Type.String(), { maxItems: 64 })),
  entry_ids: Type.Optional(Type.Array(Type.String(), { maxItems: 64 })),
  keep_recent_turns: Type.Optional(Type.Integer({ minimum: 0, maximum: 20 })),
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
    const deduped: ContextEditEntryDraft[] = [];
    for (const item of queued) {
      if (alreadyEdited.has(item.draft.targetId)) continue;
      alreadyEdited.add(item.draft.targetId);
      deduped.push(item.draft);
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
        const trimmedSummary = params.summary.trim();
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
      renderCall(_args, theme) {
        return new Text(theme.fg("toolTitle", "context_fold"), 0, 0);
      },
      renderResult(result, _options, theme) {
        const details = result.details as
          | { foldedCount?: number; savedChars?: number }
          | undefined;
        if (details && typeof details.foldedCount === "number") {
          return new Text(
            `${theme.fg("toolTitle", "Folded")}  ${theme.fg("dim", `${details.foldedCount} tool output(s) · ~${formatKiB(details.savedChars ?? 0)} estimated`)}`,
            0,
            0,
          );
        }
        const first = result.content[0];
        return new Text(
          first?.type === "text" ? first.text : "(no output)",
          0,
          0,
        );
      },
    }),
  );
}
