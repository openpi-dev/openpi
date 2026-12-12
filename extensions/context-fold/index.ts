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

export interface MilestoneFoldPlan {
  readonly edits: ContextEditEntryDraft[];
  readonly savedChars: number;
}

/**
 * Computes safe `context_edit` drafts for earlier `toolResult` entries on the
 * active branch.
 *
 * Safety invariants:
 * - Never touches `user`, `system`, `assistant` (toolCall), or governance entries.
 * - Never folds tool results belonging to the current in-flight assistant turn.
 * - Preserves `toolCallId` envelopes intact (replaces only `toolResult.content`),
 *   so provider `toolCall` <-> `toolResult` pairing can never break.
 */
export function planMilestoneContextFold(options: {
  readonly contextEntries: readonly ProjectedSessionEntry[];
  readonly callIds?: readonly string[];
  readonly keepRecentTurns?: number;
}): MilestoneFoldPlan {
  const { contextEntries } = options;
  if (contextEntries.length === 0) {
    return { edits: [], savedChars: 0 };
  }

  let totalAssistantTurns = 0;
  const entryTurn = new Array<number>(contextEntries.length).fill(0);
  for (let i = 0; i < contextEntries.length; i++) {
    for (const msg of contextEntries[i]!.messages) {
      if (msg.role === "assistant") {
        totalAssistantTurns += 1;
      }
    }
    entryTurn[i] = totalAssistantTurns;
  }

  const explicitCallIds =
    options.callIds && options.callIds.length > 0
      ? new Set(options.callIds)
      : null;
  const keepRecentTurns = Math.max(0, options.keepRecentTurns ?? 1);
  // Current turn is `totalAssistantTurns`; keep it plus `keepRecentTurns` completed turns unfolded.
  const maxFoldableTurn = totalAssistantTurns - 1 - keepRecentTurns;

  const edits: ContextEditEntryDraft[] = [];
  let savedChars = 0;

  for (let i = 0; i < contextEntries.length; i++) {
    // Never fold tool results from the current in-flight assistant turn.
    if (entryTurn[i]! >= totalAssistantTurns) continue;
    if (!explicitCallIds && entryTurn[i]! > maxFoldableTurn) continue;

    const projected = contextEntries[i]!;
    if (projected.messages.length !== 1) continue;
    const msg = projected.messages[0]!;
    if (msg.role !== "toolResult") continue;
    if (explicitCallIds && !explicitCallIds.has(msg.toolCallId)) continue;

    const rawText = extractPureText(
      (msg as unknown as { content?: unknown }).content,
    );
    const minChars = explicitCallIds
      ? MIN_EXPLICIT_CALL_FOLD_CHARS
      : MIN_SWEEP_CALL_FOLD_CHARS;
    if (
      !rawText ||
      rawText.length < minChars ||
      rawText.includes(FOLDED_OUTPUT_MARKER)
    ) {
      continue;
    }

    const entryId = projected.sourceEntry.id;
    const toolName = msg.toolName ?? "tool";
    const stub = buildMilestoneFoldStub(rawText, toolName, entryId);
    const netSaved = rawText.length - stub.length;
    if (netSaved < MIN_NET_SAVED_CHARS) continue;

    edits.push({
      type: "context_edit",
      targetId: entryId,
      replacement: {
        content: [{ type: "text", text: stub }],
      },
    });
    savedChars += netSaved;
  }

  return { edits, savedChars };
}

export const CONTEXT_FOLD_TOOL_DESCRIPTION =
  "Fold obsolete heavy tool outputs from earlier turns into a milestone summary (raw history preserved).";

export const CONTEXT_FOLD_PROMPT_SNIPPET =
  "Fold obsolete tool outputs at milestones";

const ContextFoldParams = Type.Object({
  summary: Type.String(),
  call_ids: Type.Optional(Type.Array(Type.String(), { maxItems: 64 })),
  keep_recent_turns: Type.Optional(Type.Integer({ minimum: 0, maximum: 20 })),
});

export default function contextFold(pi: ExtensionAPI) {
  let pendingEdits: ContextEditEntryDraft[] = [];

  const syncTools = () =>
    patchOwnedTools(pi, "contextFold", {
      enable: OPENPI_TOOL_SURFACE.contextFold.resident,
    });

  pi.on("session_start", () => {
    pendingEdits = [];
    syncTools();
  });

  pi.on("session_tree", () => {
    pendingEdits = [];
    syncTools();
  });

  pi.on("turn_start", () => {
    pendingEdits = [];
  });

  pi.on("turn_end", (event) => {
    if (pendingEdits.length === 0) return undefined;
    const queued = pendingEdits;
    pendingEdits = [];
    if (event.outcome !== "completed" || !Array.isArray(event.entries)) {
      return undefined;
    }
    const alreadyEdited = new Set(
      event.entries.flatMap((entry) =>
        entry.type === "context_edit" ? [entry.targetId] : [],
      ),
    );
    const deduped: ContextEditEntryDraft[] = [];
    for (const edit of queued) {
      if (alreadyEdited.has(edit.targetId)) continue;
      alreadyEdited.add(edit.targetId);
      deduped.push(edit);
    }
    if (deduped.length === 0) return undefined;
    return {
      entries: [...event.entries, ...deduped],
    };
  });

  pi.on("session_shutdown", () => {
    pendingEdits = [];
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
          ...(params.call_ids ? { callIds: params.call_ids } : {}),
          ...(params.keep_recent_turns !== undefined
            ? { keepRecentTurns: params.keep_recent_turns }
            : {}),
        });

        const queuedIds = new Set(pendingEdits.map((edit) => edit.targetId));
        const freshEdits = plan.edits.filter(
          (edit) => !queuedIds.has(edit.targetId),
        );
        pendingEdits.push(...freshEdits);

        const text =
          freshEdits.length > 0
            ? `Milestone recorded (${freshEdits.length} earlier tool output(s) folded, ~${formatKiB(plan.savedChars)} reclaimed).\nSummary: ${trimmedSummary}`
            : `Milestone recorded (no eligible earlier heavy tool outputs to fold).\nSummary: ${trimmedSummary}`;

        return {
          content: [{ type: "text", text }],
          details: {
            foldedCount: freshEdits.length,
            savedChars: plan.savedChars,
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
            `${theme.fg("toolTitle", "Folded")}  ${theme.fg("dim", `${details.foldedCount} tool output(s) · ~${formatKiB(details.savedChars ?? 0)} reclaimed`)}`,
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
