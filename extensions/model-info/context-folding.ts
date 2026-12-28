import { createHash } from "node:crypto";
import type {
  ContextEditEntryDraft,
  CustomEntryDraft,
  ProjectedSessionEntry,
} from "@earendil-works/pi-coding-agent";
import { bashFailureEvidence } from "./bash-diagnostics.ts";
import {
  diagnoseFailedEdit,
  diagnoseTurnEndPostEdit,
  EDIT_CHAIN_DRIFT_MARKER,
  EDIT_DIAGNOSTIC_MARKER,
  POST_EDIT_CONTRACT_MARKER,
  POST_EDIT_IGNORED_MARKER,
  POST_EDIT_SYNTAX_MARKER,
  type Turn0SuccessfulMutationObservation,
} from "./edit-diagnostics.ts";
import {
  EDIT_ATTRIBUTION_MARKER,
  formatOffloadPathNote,
  MIN_TURN0_LOSSLESS_GREP_CHARS,
  type OffloadedToolOutputResult,
  PROJECTED_OUTPUT_MARKER,
  persistOffloadedToolOutputDetailed,
  projectTurn0ShellOutput,
  RESCUED_HEAD_MARKER,
  RESCUED_MIDDLE_MARKER,
  type Turn0ShellObservation,
} from "./output-projection.ts";
import { analyzeVerificationExecution } from "./verification-evidence.ts";
import { classifyVerificationCommand } from "./verification-guard.ts";
import { shellCommandMayMutate } from "./workspace-mutation-probe.ts";

export const FOLDED_OUTPUT_MARKER = "[... folded ";
export const DEDUPED_OUTPUT_MARKER = "[deduped ";
export const MIN_HISTORICAL_FOLD_OCCUPANCY = 0.75;
const DEFAULT_UNKNOWN_CACHE_READ_COST_RATIO = 0.15;
export const MIN_TURN0_DEDUP_CHARS = 1_024;
export const RESCUED_HEAD_SEPARATOR =
  "\n--- [retained tail output below] ---\n";
export const OPENPI_FOLD_PROVENANCE_ENTRY_TYPE = "openpi-fold-provenance";

export interface OpenPiFoldProvenanceData {
  readonly targetId: string;
  readonly sha256: string;
  readonly rescuedHead?: string;
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function buildFoldProvenanceDraft(
  targetId: string,
  replacementText: string,
  rescuedHead?: string,
): CustomEntryDraft {
  return {
    type: "custom",
    customType: OPENPI_FOLD_PROVENANCE_ENTRY_TYPE,
    data: {
      targetId,
      sha256: sha256Text(replacementText),
      ...(rescuedHead ? { rescuedHead } : {}),
    } satisfies OpenPiFoldProvenanceData,
  };
}

/**
 * Verifies whether a `context_edit` replacement text is an authentic OpenPI
 * fold/projection for `targetId` (either cryptographically matched against a
 * persisted `openpi-fold-provenance` SHA-256 record, or matching the exact
 * entryId-anchored canonical footer format).
 */
export function isVerifiedOpenPiFoldReplacement(
  targetId: string,
  repText: string,
  provenanceDigests: ReadonlySet<string> | undefined,
): boolean {
  if (provenanceDigests && provenanceDigests.size > 0) {
    return provenanceDigests.has(sha256Text(repText));
  }
  if (/\[redacted\b/iu.test(repText)) {
    if (
      repText.includes(POST_EDIT_SYNTAX_MARKER) ||
      repText.includes(EDIT_CHAIN_DRIFT_MARKER) ||
      repText.includes(EDIT_DIAGNOSTIC_MARKER)
    ) {
      return true;
    }
    return false;
  }
  const lines = repText.trimEnd().split("\n");
  if (
    lines.some(
      (line) =>
        line.startsWith(FOLDED_OUTPUT_MARKER) &&
        line.endsWith(`session entry ${targetId} ...]`),
    )
  ) {
    return true;
  }
  const lastLine = lines.at(-1) ?? "";
  if (
    (lastLine.startsWith(PROJECTED_OUTPUT_MARKER) ||
      lastLine.startsWith(DEDUPED_OUTPUT_MARKER)) &&
    lastLine.endsWith(`; raw output in session entry ${targetId}]`)
  ) {
    return true;
  }
  if (
    repText.includes(POST_EDIT_SYNTAX_MARKER) ||
    repText.includes(POST_EDIT_IGNORED_MARKER) ||
    repText.includes(POST_EDIT_CONTRACT_MARKER) ||
    repText.includes(EDIT_ATTRIBUTION_MARKER) ||
    repText.includes(EDIT_CHAIN_DRIFT_MARKER) ||
    repText.includes(EDIT_DIAGNOSTIC_MARKER)
  ) {
    return true;
  }
  return false;
}
export const MIN_RESOLVED_ERROR_FOLD_CHARS = 8_192; // 8 KiB when error -> success
export const MIN_SUPERSEDED_FOLD_CHARS = 12_288; // 12 KiB when success -> success or read -> read
export const MIN_STALE_BATCH_ENTRY_CHARS = 20_480; // 20 KiB for stale or error -> error
export const MIN_STALE_BATCH_TOTAL_CHARS = 24_576; // 24 KiB net stale batch minimum
export const MIN_DUPLICATE_SUBAGENT_FOLD_CHARS = 4_096; // 4 KiB duplicate subagent report
export const MIN_STALE_ASSISTANT_TURNS_AGO = 3;
export const MIN_PRESSURE_FOLD_CHARS = 8_192; // 8 KiB historical payload under pre-compaction pressure
export const MIN_PRESSURE_BATCH_TOKENS = 3_072; // Minimum net tokens shed to justify pre-compaction deflation
export const DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384;
export const PRE_COMPACTION_TRIGGER_RATIO = 0.82;
export const PRE_COMPACTION_TARGET_RATIO = 0.72;

const HEAD_LINES = 6;
const TAIL_LINES = 18;
const MAX_FOLDED_CHARS = 1_600;
const CHARS_PER_ESTIMATED_TOKEN = 4;

interface ToolCallSignature {
  readonly toolName: string;
  readonly key: string | null;
  readonly dedupKey: string | null;
  readonly rawCommand?: string;
  readonly mayMutate?: boolean;
}

const LOG_CAPTURE_WRAPPER_RE =
  /^([^\n;|&]+?)\s*(?:>\s*\S+(?:\s+2>&1)?|2>&1\s*>\s*\S+)\s*;\s*(status|rc|code)=\$\?\s*;\s*(?:(?:tail|head|cat)\b[^;&|\n$=]*;\s*)?exit\s+["']?\$\2["']?\s*$/u;

const TRAILING_REDIRECTS_RE = /(?:\s+(?:2>&1|\d*>>?\s*\S+|\d*>&\d+))+\s*$/u;

function collapseUnquotedWhitespace(input: string) {
  let out = "";
  let quote: "'" | '"' | null = null;
  let inSpace = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        out += ch + input[++i]!;
        continue;
      }
      if (ch === quote) quote = null;
      out += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      inSpace = false;
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "\n") {
      out = out.trimEnd();
      if (out.length > 0 && !out.endsWith("\n")) {
        out += "\n";
      }
      inSpace = true;
      continue;
    }
    if (/[ \t\r\f\v]/u.test(ch)) {
      if (!inSpace) {
        out += " ";
        inSpace = true;
      }
      continue;
    }
    inSpace = false;
    out += ch;
  }
  return out.trim();
}

export function normalizeCommandKey(
  command: unknown,
  shellToolName: "bash" | "powershell" | "codemode" = "bash",
) {
  if (typeof command !== "string") return null;
  let body = command.trim();
  if (!body) return null;

  // Unwrap only a verified status-preserving log capture wrapper, never arbitrary `;` clauses
  // or trailing pipelines (`npm test | tail -20` returns tail's exit status 0 even when tests fail!).
  const captured = body.match(LOG_CAPTURE_WRAPPER_RE);
  if (captured?.[1]) {
    body = captured[1].trim();
  } else if (!body.includes("|")) {
    body = body.replace(TRAILING_REDIRECTS_RE, "").trim();
  }

  const normalized = collapseUnquotedWhitespace(body);
  return normalized.length > 0 ? `${shellToolName}:${normalized}` : null;
}

function normalizeFullReadKey(args: Record<string, unknown>) {
  // OpenAI/Codex strict grammar emits explicit `null` for omitted optional parameters.
  if (args.offset != null || args.limit != null) return null;
  const rawPath = args.path;
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) return null;
  return `read:${rawPath.trim()}`;
}

function stableShortArgsKey(record: Record<string, unknown>): string {
  const entries = Object.entries(record)
    .filter(([, v]) => v !== undefined && v !== null)
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

function extractToolCallSignature(
  toolName: string,
  args: unknown,
): ToolCallSignature {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { toolName, key: null, dedupKey: null };
  }
  const record = args as Record<string, unknown>;
  if (toolName === "agent") {
    return {
      toolName,
      key: null,
      dedupKey: null,
      mayMutate: isParentApply(record),
    };
  }
  if (toolName === "bash" || toolName === "powershell") {
    const key = normalizeCommandKey(record.command, toolName);
    return {
      toolName,
      key,
      dedupKey: key,
      mayMutate: shellCommandMayMutate(
        typeof record.command === "string" ? record.command : undefined,
        toolName,
      ),
      ...(typeof record.command === "string"
        ? { rawCommand: record.command }
        : {}),
    };
  }
  if (toolName === "codemode") {
    // JavaScript scripts are not shell commands and can observe mutable external state;
    // do not semantically supersede earlier codemode results by normalized code text.
    return {
      toolName,
      key: null,
      dedupKey: null,
    };
  }
  if (toolName === "read") {
    const fullKey = normalizeFullReadKey(record);
    const rawPath = typeof record.path === "string" ? record.path.trim() : "";
    const normPath = rawPath.replace(/^@+/u, "").replace(/^\.\//u, "");
    const dedupKey = normPath
      ? `read:${normPath}@${record.offset ?? ""}:${record.limit ?? ""}`
      : null;
    return { toolName, key: fullKey, dedupKey };
  }
  if (toolName === "grep" || toolName === "find" || toolName === "ls") {
    return {
      toolName,
      key: null,
      dedupKey: `${toolName}:${stableShortArgsKey(record)}`,
    };
  }
  return { toolName, key: null, dedupKey: null };
}

const CODEMODE_HEADER_RE =
  /^Script (?:completed|failed)\nWall time \d+(?:\.\d+)? seconds\nOutput:\n/u;

function splitCodemodeHeader(text: string, content: unknown) {
  const header = CODEMODE_HEADER_RE.exec(text)?.[0];
  if (!header) return null;
  // Pi emits one header block ending in LF and one joined text output block.
  // A single inline block has no join separator, even if the body starts with LF.
  if (Array.isArray(content) && content.length > 1) {
    if (content.length !== 2 || content[0]?.text !== header) return null;
    return { header, separate: true, body: text.slice(header.length + 1) };
  }
  return { header, separate: false, body: text.slice(header.length) };
}

function isParentApply(args: unknown) {
  if (!args || typeof args !== "object") return false;
  const record = args as Record<string, unknown>;
  return (
    record.op === "apply" &&
    record.dry_run !== true &&
    record.dryRun !== true &&
    (record.target === undefined || record.target === "parent") &&
    record.applied !== false
  );
}

function hasNestedMutation(details: unknown) {
  if (!details || typeof details !== "object") return false;
  if ("complete" in details && details.complete === false) return true;
  return (
    "calls" in details &&
    Array.isArray(details.calls) &&
    details.calls.some((call) => {
      if (call?.name === "bash" || call?.name === "powershell") {
        return shellCommandMayMutate(
          typeof call.arguments?.command === "string"
            ? call.arguments.command
            : undefined,
          call.name,
        );
      }
      if (call?.status !== "ok" && call?.status !== "unfinished") return false;
      return (
        call.name === "edit" ||
        call.name === "write" ||
        (call.name === "agent" && isParentApply(call.arguments))
      );
    })
  );
}

function visibleDedupAnchor(
  projected: ProjectedSessionEntry,
  digests?: ReadonlySet<string>,
) {
  const source = projected.sourceEntry;
  const msg = projected.messages[0];
  if (
    source.type !== "message" ||
    source.message.role !== "toolResult" ||
    projected.messages.length !== 1 ||
    msg?.role !== "toolResult" ||
    msg.content === source.message.content
  )
    return;
  const text = extractPureText(msg.content);
  if (
    !text?.includes(DEDUPED_OUTPUT_MARKER) ||
    text === extractPureText(source.message.content)
  )
    return;
  // The marker precedes any appended notices and may follow a two-block Pi header.
  const marker = text
    .replace(CODEMODE_HEADER_RE, "")
    .replace(/^\n/u, "")
    .split("\n", 1)[0]!;
  const match =
    /^\[deduped (?:\w+ output · byte-identical \([\d.]+ KiB\) to earlier visible|read slice \([\d.]+ KiB\) · identical to earlier visible read in) session entry (\S+) above; raw output in session entry (\S+)\]$/u.exec(
      marker,
    );
  if (match?.[2] !== source.id) return;
  if (
    isVerifiedOpenPiFoldReplacement(source.id, digests ? text : marker, digests)
  )
    return match[1];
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

const singleMessageTokenCache = new WeakMap<
  object,
  { readonly content: unknown; readonly tokens: number }
>();
const assistantCallsCache = new WeakMap<
  object,
  Map<string, ToolCallSignature | null>
>();
const messageDigestCache = new WeakMap<
  object,
  { readonly payload: string; readonly digest: string }
>();

function cachedSha256ForMessage(msg: object, payload: string): string {
  const cached = messageDigestCache.get(msg);
  if (cached && cached.payload === payload) return cached.digest;
  const digest = sha256Text(payload);
  messageDigestCache.set(msg, { payload, digest });
  return digest;
}

function extractAssistantTurnCalls(
  content: readonly unknown[],
): Map<string, ToolCallSignature | null> {
  const cached = assistantCallsCache.get(content);
  if (cached) return cached;
  const calls = new Map<string, ToolCallSignature | null>();
  for (const block of content) {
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
      if (typeof call.id === "string" && typeof call.name === "string") {
        calls.set(
          call.id,
          calls.has(call.id)
            ? null
            : extractToolCallSignature(call.name, call.arguments),
        );
      }
    }
  }
  assistantCallsCache.set(content, calls);
  return calls;
}

let configuredEstimateTokens: ((message: unknown) => number) | null = null;

/**
 * Injects Pi's runtime `estimateTokens` from the statically loaded extension
 * entry point so `context-folding.ts` stays free of runtime imports from
 * `@earendil-works/pi-coding-agent` when lazy-loaded via `require()`.
 */
export function setContextFoldingTokenEstimator(
  fn: (message: unknown) => number,
) {
  configuredEstimateTokens = fn;
}

function estimateContentCharsFallback(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const block = part as {
      type?: unknown;
      text?: unknown;
      thinking?: unknown;
      name?: unknown;
      arguments?: unknown;
    };
    if (block.type === "text" && typeof block.text === "string") {
      chars += block.text.length;
    } else if (
      block.type === "thinking" &&
      typeof block.thinking === "string"
    ) {
      chars += block.thinking.length;
    } else if (block.type === "toolCall") {
      if (typeof block.name === "string") chars += block.name.length;
      if (block.arguments !== undefined) {
        try {
          chars += JSON.stringify(block.arguments).length;
        } catch {
          // Ignore non-serializable toolCall arguments.
        }
      }
    } else if (block.type === "image") {
      chars += 4_800;
    }
  }
  return chars;
}

function estimateMessageTokens(message: unknown): number {
  if (configuredEstimateTokens) {
    return configuredEstimateTokens(message);
  }
  if (!message || typeof message !== "object") return 0;
  const msg = message as {
    content?: unknown;
    sections?: Record<string, string | undefined>;
    toolsAdded?: unknown;
  };
  let chars = estimateContentCharsFallback(msg.content);
  if (msg.sections) {
    for (const section of Object.values(msg.sections)) {
      if (typeof section === "string") chars += section.length;
    }
  }
  if (msg.toolsAdded !== undefined) {
    try {
      chars += JSON.stringify(msg.toolsAdded).length;
    } catch {
      // Ignore non-serializable tool lists.
    }
  }
  return Math.ceil(chars / 4);
}

function isToolResultWorkspaceMutating(
  original:
    | {
        readonly role?: unknown;
        readonly toolName?: unknown;
        readonly isError?: unknown;
        readonly details?: unknown;
      }
    | undefined,
  sig: ToolCallSignature | null,
): boolean {
  if (original?.role !== "toolResult") return false;
  if (sig?.mayMutate) return true;
  if (original.toolName === "agent" && isParentApply(original.details)) {
    return true;
  }
  if (
    !original.isError &&
    (original.toolName === "edit" || original.toolName === "write")
  ) {
    return true;
  }
  if (original.toolName === "codemode") {
    const nested = (original as { nestedCalls?: unknown }).nestedCalls;
    const payload =
      nested &&
      typeof nested === "object" &&
      ("calls" in nested || "complete" in nested)
        ? nested
        : original.details;
    return hasNestedMutation(payload);
  }
  return false;
}

export function estimateProjectedEntryTokens(
  messages: ProjectedSessionEntry["messages"],
) {
  let tokens = 0;
  for (const msg of messages) {
    if (msg && typeof msg === "object") {
      const content = (msg as { content?: unknown }).content;
      const cached = singleMessageTokenCache.get(msg);
      if (cached && cached.content === content) {
        tokens += cached.tokens;
        continue;
      }
      const estimated = estimateMessageTokens(msg);
      singleMessageTokenCache.set(msg, { content, tokens: estimated });
      tokens += estimated;
    } else {
      tokens += estimateMessageTokens(msg);
    }
  }
  return tokens;
}

function formatKiB(chars: number) {
  return `${(chars / 1024).toFixed(1)} KiB`;
}

export function buildFoldedToolResultText(
  rawText: string,
  toolName: string,
  entryId: string,
  resolvedBySuccess = false,
  underContextPressure = false,
  fullOutputPath?: string,
  offload?: OffloadedToolOutputResult,
): string {
  const pathNote = formatOffloadPathNote(
    offload?.path ?? fullOutputPath,
    offload,
  );
  const qualifier = resolvedBySuccess
    ? `earlier failing ${toolName} output (a later run of the same command completed without error)`
    : underContextPressure
      ? `earlier ${toolName} output (deflated under context pressure before compaction)`
      : `earlier ${toolName} output`;
  const lines = rawText.split("\n");
  if (lines.length <= HEAD_LINES + TAIL_LINES + 4) {
    const headSlice = rawText.slice(0, 420);
    const tailSlice = rawText.slice(-820);
    const omittedChars = Math.max(
      0,
      rawText.length - headSlice.length - tailSlice.length,
    );
    return `${headSlice}\n${FOLDED_OUTPUT_MARKER}${formatKiB(omittedChars)} of ${qualifier}${pathNote}; raw output preserved in session entry ${entryId} ...]\n${tailSlice}`;
  }

  const head = lines.slice(0, HEAD_LINES).join("\n").slice(0, 480);
  const tail = lines.slice(-TAIL_LINES).join("\n").slice(-880);
  const omittedLines = Math.max(1, lines.length - HEAD_LINES - TAIL_LINES);
  const banner = `${FOLDED_OUTPUT_MARKER}${omittedLines} lines (${formatKiB(rawText.length)}) of ${qualifier}${pathNote}; raw output preserved in session entry ${entryId} ...]`;
  const combined = `${head}\n${banner}\n${tail}`;
  return combined.length <= MAX_FOLDED_CHARS
    ? combined
    : `${head.slice(0, 360)}\n${banner}\n${tail.slice(-760)}`;
}

interface VerifiedSubagentIdentity {
  readonly key: string;
  readonly executionId: string;
  readonly evidenceRef: string;
}

function parseCompletionIdentity(
  completion: unknown,
  artifactSaveFailed = false,
): VerifiedSubagentIdentity | null {
  if (artifactSaveFailed || !completion || typeof completion !== "object") {
    return null;
  }
  const record = completion as {
    identity?: { owner?: unknown; executionId?: unknown };
    observed?: { outcome?: unknown; evidenceRef?: unknown };
    modelClaimed?: { textRef?: unknown; structuredRef?: unknown };
    persistence?: { status?: unknown };
  };
  const owner = record.identity?.owner;
  const executionId = record.identity?.executionId;
  const outcome = record.observed?.outcome;
  const evidenceRef = record.observed?.evidenceRef;
  const claimRef =
    record.modelClaimed?.structuredRef ?? record.modelClaimed?.textRef;
  const persistence = record.persistence?.status;

  if (
    owner !== "direct" ||
    typeof executionId !== "string" ||
    !executionId ||
    outcome !== "success" ||
    typeof evidenceRef !== "string" ||
    !evidenceRef.startsWith("direct:") ||
    typeof claimRef !== "string" ||
    !claimRef ||
    claimRef === "unknown" ||
    (persistence !== "saved" && persistence !== "unknown")
  ) {
    return null;
  }
  return {
    key: `${evidenceRef}|${claimRef}`,
    executionId,
    evidenceRef,
  };
}

function extractVerifiedSubagentIdentities(
  projected: ProjectedSessionEntry,
): VerifiedSubagentIdentity[] | null {
  const source = projected.sourceEntry;
  if (
    source.type === "custom_message" &&
    source.customType === "subagent-result"
  ) {
    const details = source.details as
      | {
          completion?: unknown;
          artifactSaveFailed?: boolean;
          results?: Array<{
            completion?: unknown;
            artifactSaveFailed?: boolean;
          }>;
        }
      | undefined;
    if (!details) return null;
    if (Array.isArray(details.results)) {
      if (details.results.length === 0) return null;
      const parsed: VerifiedSubagentIdentity[] = [];
      for (const item of details.results) {
        const id = parseCompletionIdentity(
          item?.completion,
          Boolean(item?.artifactSaveFailed),
        );
        if (!id) return null;
        parsed.push(id);
      }
      return parsed;
    }
    const single = parseCompletionIdentity(
      details.completion,
      Boolean(details.artifactSaveFailed),
    );
    return single ? [single] : null;
  }

  if (source.type === "message" && projected.messages.length === 1) {
    const msg = projected.messages[0]!;
    if (
      msg.role === "toolResult" &&
      (msg.toolName === "subagent_wait" || msg.toolName === "agent")
    ) {
      const details = (msg as { details?: unknown }).details as
        | {
            results?: Array<{
              completion?: unknown;
              artifactSaveFailed?: boolean;
            }>;
          }
        | undefined;
      if (!Array.isArray(details?.results) || details.results.length === 0) {
        return null;
      }
      const parsed: VerifiedSubagentIdentity[] = [];
      for (const item of details.results) {
        const id = parseCompletionIdentity(
          item?.completion,
          Boolean(item?.artifactSaveFailed),
        );
        if (!id) return null;
        parsed.push(id);
      }
      return parsed;
    }
  }
  return null;
}

function extractSourceEntryPureText(
  sourceEntry: ProjectedSessionEntry["sourceEntry"],
): string | null {
  if (sourceEntry.type === "custom_message") {
    return extractPureText(sourceEntry.content);
  }
  if (sourceEntry.type === "message") {
    return extractPureText(
      (sourceEntry.message as unknown as { content?: unknown } | undefined)
        ?.content,
    );
  }
  return null;
}

export interface Turn0EditFailureObservation {
  readonly input: Record<string, unknown>;
  readonly errorText: string;
  readonly overwrittenInSameTurn?: boolean;
}

export interface ContextFoldingPlan {
  readonly edits: ContextEditEntryDraft[];
  readonly provenanceDrafts?: CustomEntryDraft[];
  readonly savedChars: number;
  readonly savedTokensEstimate: number;
}

export function planTurnEndContextFolding(options: {
  readonly contextEntries: readonly ProjectedSessionEntry[];
  /** Only explicit planner callers may replace previously sent messages. */
  readonly foldHistory?: boolean;
  readonly currentTurnToolResultIds: ReadonlySet<string>;
  readonly alreadyEditedTargetIds?: ReadonlySet<string>;
  readonly canReadWorkspaceFiles?: boolean;
  readonly turn0ShellObservations?: ReadonlyMap<string, Turn0ShellObservation>;
  readonly turn0FailedEdits?: ReadonlyMap<string, Turn0EditFailureObservation>;
  readonly turn0PostEditMutations?: ReadonlyMap<
    string,
    Turn0SuccessfulMutationObservation
  >;
  readonly turn0NestedNoticesByRoot?: ReadonlyMap<string, readonly string[]>;
  readonly alreadyNotedGitIgnoredPaths?: Set<string>;
  readonly cwd?: string;
  readonly offloadRootDir?: string;
  readonly sessionScope?: string;
  readonly contextTokens?: number | null;
  readonly contextWindow?: number;
  readonly reserveTokens?: number;
  /** Optional provider pricing tier cliff (e.g. 272_000 input tokens on OpenAI Codex). */
  readonly costTierThreshold?: number;
  readonly compactionEnabled?: boolean;
  readonly cacheReadCostRatio?: number;
  readonly providerApi?: string;
  readonly estimatedRemainingTurns?: number;
}): ContextFoldingPlan {
  const {
    contextEntries,
    currentTurnToolResultIds,
    alreadyEditedTargetIds,
    canReadWorkspaceFiles = true,
    turn0ShellObservations,
    turn0FailedEdits,
    turn0PostEditMutations,
    turn0NestedNoticesByRoot,
    alreadyNotedGitIgnoredPaths,
    cwd,
    offloadRootDir,
    sessionScope,
    cacheReadCostRatio,
  } = options;
  if (contextEntries.length === 0) {
    return {
      edits: [],
      provenanceDrafts: [],
      savedChars: 0,
      savedTokensEstimate: 0,
    };
  }

  // Provably guaranteed historical freeze when occupancy is already below the
  // historical fold threshold before Turn-0 savings (since positive Turn-0
  // savings can only reduce occupancy further) or when contextWindow is present
  // with unknown live contextTokens. For stateful WebSocket delta APIs
  // (`openai-codex-responses` / `openai-responses`), preserve `previous_response_id`
  // incremental continuations and GPT-6.2/6.3 encrypted reasoning chains (`#12367`
  // `prefix_mismatch`) up to 90% of the effective ceiling.
  const WEBSOCKET_DELTA_FREEZE_OCCUPANCY = 0.9;
  const effectiveMinHistoricalFoldOccupancy =
    options.providerApi === "openai-codex-responses" ||
    options.providerApi === "openai-responses"
      ? WEBSOCKET_DELTA_FREEZE_OCCUPANCY
      : MIN_HISTORICAL_FOLD_OCCUPANCY;
  const COST_TIER_CLIFF_MARGIN_TOKENS = 8_192;
  const computeEffectiveCeiling = (
    contextWindow: number | undefined,
    reserveTokens: number,
    costTierThreshold: number | undefined,
  ) => {
    const windowCeiling = (contextWindow ?? 0) - reserveTokens;
    if (
      costTierThreshold === undefined ||
      !Number.isFinite(costTierThreshold) ||
      costTierThreshold <= COST_TIER_CLIFF_MARGIN_TOKENS
    ) {
      return windowCeiling;
    }
    const tierCeiling = costTierThreshold - COST_TIER_CLIFF_MARGIN_TOKENS;
    return windowCeiling > 0
      ? Math.min(windowCeiling, tierCeiling)
      : tierCeiling;
  };
  const preReserveTokens =
    options.reserveTokens ?? DEFAULT_COMPACTION_RESERVE_TOKENS;
  const preCompactionCeiling = computeEffectiveCeiling(
    options.contextWindow,
    preReserveTokens,
    options.costTierThreshold,
  );
  const guaranteedHistoricalFreeze =
    options.foldHistory !== true ||
    (options.contextWindow != null && options.contextTokens == null) ||
    (options.contextTokens != null &&
      preCompactionCeiling > 4_096 &&
      options.contextTokens / preCompactionCeiling <
        effectiveMinHistoricalFoldOccupancy);

  // 1. Bind toolResult entries to their originating assistant turn in transcript order
  // (never overwriting earlier signatures when a later turn reuses a toolCallId), and measure tokens via Pi.
  const entryCallSignatures = new Array<ToolCallSignature | null>(
    contextEntries.length,
  ).fill(null);
  let activeTurnCalls = new Map<string, ToolCallSignature | null>();
  let totalAssistantTurns = 0;
  const entryAssistantTurnIndex = new Array<number>(contextEntries.length).fill(
    0,
  );
  const provenanceByTarget = new Map<string, Set<string>>();
  const entryTokens = new Array<number>(contextEntries.length).fill(0);
  const entryMutates = new Uint8Array(contextEntries.length);
  let firstCurrentTurnIndex = contextEntries.length;
  let lastMutationBeforeCurrent = -1;

  for (let i = 0; i < contextEntries.length; i++) {
    const projected = contextEntries[i]!;
    const source = projected.sourceEntry;
    if (
      firstCurrentTurnIndex === contextEntries.length &&
      currentTurnToolResultIds.has(source.id)
    ) {
      firstCurrentTurnIndex = i;
    }
    if (
      source.type === "custom" &&
      source.customType === OPENPI_FOLD_PROVENANCE_ENTRY_TYPE
    ) {
      const data = source.data as Partial<OpenPiFoldProvenanceData> | undefined;
      if (
        typeof data?.targetId === "string" &&
        typeof data.sha256 === "string"
      ) {
        const digests =
          provenanceByTarget.get(data.targetId) ?? new Set<string>();
        digests.add(data.sha256);
        provenanceByTarget.set(data.targetId, digests);
      }
    }
    if (!guaranteedHistoricalFreeze) {
      entryTokens[i] = estimateProjectedEntryTokens(projected.messages);
    }
    for (const msg of projected.messages) {
      if (msg.role === "assistant") {
        totalAssistantTurns += 1;
        activeTurnCalls = Array.isArray(msg.content)
          ? extractAssistantTurnCalls(msg.content)
          : new Map();
      }
    }
    // An omitted result can still have changed the workspace.
    if (source.type === "message" && source.message.role === "toolResult") {
      const sig = activeTurnCalls.get(source.message.toolCallId) ?? null;
      entryCallSignatures[i] = sig;
      if (isToolResultWorkspaceMutating(source.message, sig)) {
        entryMutates[i] = 1;
        if (i < firstCurrentTurnIndex) {
          lastMutationBeforeCurrent = i;
        }
      }
    }
    entryAssistantTurnIndex[i] = totalAssistantTurns;
  }

  // 2. Separate current-turn genuinely passing keys from current-turn failing shell keys.
  // Zero-test / collection-only / all-skipped verification runs must NEVER mark earlier errors as resolved!
  const pinnedHistoricalIds = new Set<string>();
  const currentSuccessKeys = new Set<string>();
  const currentErrorShellKeys = new Set<string>();
  if (!guaranteedHistoricalFreeze) {
    for (let i = 0; i < contextEntries.length; i++) {
      const projected = contextEntries[i]!;
      const entryId = projected.sourceEntry.id;
      const anchorId = visibleDedupAnchor(
        projected,
        provenanceByTarget.get(entryId),
      );
      if (anchorId) pinnedHistoricalIds.add(anchorId);
      if (projected.messages.length !== 1) continue;
      const msg = projected.messages[0]!;
      if (msg.role !== "toolResult") continue;
      const sig = entryCallSignatures[i];
      if (!currentTurnToolResultIds.has(entryId)) continue;
      if (!sig?.key) continue;

      if (!msg.isError) {
        if (
          (sig.toolName === "bash" || sig.toolName === "powershell") &&
          sig.rawCommand
        ) {
          const verifClass = classifyVerificationCommand(sig.rawCommand);
          if (verifClass.isVerification) {
            const obs = turn0ShellObservations?.get(msg.toolCallId);
            const outcome =
              obs?.verificationOutcome ??
              analyzeVerificationExecution({
                command: sig.rawCommand,
                scopeKey: sig.key,
                isError: false,
                exitCode: obs?.exitCode,
                rawOutput:
                  extractPureText(
                    (msg as unknown as { content?: unknown }).content,
                  ) ?? undefined,
                exitCodeReliable: verifClass.exitCodeReliable,
              }).outcome;
            if (outcome === "passed") {
              currentSuccessKeys.add(sig.key);
            }
          } else {
            currentSuccessKeys.add(sig.key);
          }
        } else {
          currentSuccessKeys.add(sig.key);
        }
      } else if (
        sig.toolName === "bash" ||
        sig.toolName === "powershell" ||
        sig.toolName === "codemode"
      ) {
        currentErrorShellKeys.add(sig.key);
      }
    }
  }

  // 3. Track latest surviving complete, unedited subagent report occurrence for each verified (evidenceRef|claimRef).
  const latestSubagentKeyIndex = new Map<string, number>();
  const entrySubagentIdentities = new Array<VerifiedSubagentIdentity[] | null>(
    contextEntries.length,
  ).fill(null);
  if (!guaranteedHistoricalFreeze) {
    for (let i = 0; i < contextEntries.length; i++) {
      const projected = contextEntries[i]!;
      if (projected.messages.length !== 1) continue;
      const rawText = extractPureText(
        (projected.messages[0] as unknown as { content?: unknown }).content,
      );
      const originalSourceText = extractSourceEntryPureText(
        projected.sourceEntry,
      );
      // Reject any entry whose projected content was modified by an earlier context_edit or truncated!
      if (
        !rawText ||
        originalSourceText !== rawText ||
        rawText.includes(FOLDED_OUTPUT_MARKER) ||
        rawText.includes("[Output truncated:") ||
        rawText.includes("[wait output truncated") ||
        rawText.includes("[Automatic subagent result batch truncated")
      ) {
        continue;
      }
      const ids = extractVerifiedSubagentIdentities(projected);
      if (!ids) continue;
      entrySubagentIdentities[i] = ids;
      for (const item of ids) {
        latestSubagentKeyIndex.set(item.key, i);
      }
    }
  }

  interface Candidate {
    readonly index: number;
    readonly entryId: string;
    readonly foldedContent: ContextEditEntryDraft["replacement"];
    readonly replacementText: string;
    readonly rescuedHead?: string;
    readonly savedChars: number;
    readonly savedTokens: number;
    readonly superseded: boolean;
    readonly deferredOffload?: {
      readonly toolName: string;
      readonly rawText: string;
      readonly resolvedErrorToSuccess: boolean;
      readonly underContextPressure: boolean;
    };
  }

  // Index intact results in transcript order so mutations also invalidate same-turn anchors.
  type Anchor = { index: number; entryId: string; text: string };
  const visibleIntactByHash = new Map<string, Anchor>();
  const visibleHistoricalIntactByKeyAndHash = new Map<string, Anchor>();
  const visibleIntactReadsByNormPath = new Map<string, Anchor>();
  const turn0Candidates: Candidate[] = [];
  const candidates: Candidate[] = [];
  // When historical folding is guaranteed frozen, all historical anchors before the
  // last mutation prior to the current turn are unconditionally cleared anyway, so
  // Pass 2 can jump straight past them (O(tail) instead of O(full transcript)!).
  const pass2Start =
    guaranteedHistoricalFreeze && lastMutationBeforeCurrent >= 0
      ? lastMutationBeforeCurrent
      : 0;
  for (let i = pass2Start; i < contextEntries.length; i++) {
    const projected = contextEntries[i]!;
    const entryId = projected.sourceEntry.id;
    const source = projected.sourceEntry;
    const original = source.type === "message" ? source.message : undefined;
    if (entryMutates[i] === 1) {
      visibleIntactByHash.clear();
      visibleHistoricalIntactByKeyAndHash.clear();
      visibleIntactReadsByNormPath.clear();
    }
    if (alreadyEditedTargetIds?.has(entryId)) continue;
    if (projected.messages.length !== 1) continue;
    const msg = projected.messages[0]!;

    const rawText = extractPureText(
      (msg as unknown as { content?: unknown }).content,
    );
    // Preserve identity-only nested notices on mixed-content (e.g. text + image) codemode results!
    if (
      rawText === null &&
      currentTurnToolResultIds.has(entryId) &&
      msg.role === "toolResult" &&
      (msg.toolName ?? entryCallSignatures[i]?.toolName) === "codemode"
    ) {
      const nestedNotices = turn0NestedNoticesByRoot?.get(msg.toolCallId);
      const existingText = Array.isArray(msg.content)
        ? msg.content
            .filter(
              (c): c is { type: "text"; text: string } =>
                Boolean(c) &&
                typeof c === "object" &&
                (c as { type?: unknown }).type === "text" &&
                typeof (c as { text?: unknown }).text === "string",
            )
            .map((c) => c.text)
            .join("\n")
        : "";
      const filteredNotices = nestedNotices?.filter(
        (n) => n.trim().length > 0 && !existingText.includes(n),
      );
      if (
        filteredNotices &&
        filteredNotices.length > 0 &&
        Array.isArray(msg.content)
      ) {
        const joined = filteredNotices.join("\n");
        const capped =
          joined.length > 1_600 ? `${joined.slice(0, 1_597)}...` : joined;
        const appendedContent = [
          ...msg.content,
          { type: "text" as const, text: capped },
        ];
        const savedChars = -capped.length;
        turn0Candidates.push({
          index: i,
          entryId,
          foldedContent: {
            content: appendedContent,
          },
          replacementText: existingText ? `${existingText}\n${capped}` : capped,
          savedChars,
          savedTokens: Math.trunc(savedChars / CHARS_PER_ESTIMATED_TOKEN),
          superseded: true,
        });
      }
      continue;
    }
    const current = currentTurnToolResultIds.has(entryId);
    const rawScript =
      current &&
      original?.role === "toolResult" &&
      original.toolName === "codemode" &&
      msg.role === "toolResult";
    if (rawText === null || (!rawText && !rawScript)) continue;
    const hasMarker =
      rawText.includes(FOLDED_OUTPUT_MARKER) ||
      rawText.includes(DEDUPED_OUTPUT_MARKER);
    // Printed markers exclude deduplication, but genuine script output still needs its notices.
    if (
      hasMarker &&
      (!rawScript || extractPureText(original.content) !== rawText)
    )
      continue;

    const sig = entryCallSignatures[i];
    const toolName =
      msg.role === "toolResult" ? (msg.toolName ?? sig?.toolName) : undefined;
    let pendingAnchor:
      | (Anchor & { digest: string; normReadPath: string | null })
      | undefined;
    if (
      msg.role === "toolResult" &&
      !msg.isError &&
      !hasMarker &&
      original?.role === "toolResult" &&
      !original.isError &&
      original.toolCallId === msg.toolCallId &&
      original.toolName === toolName &&
      (current || sig?.dedupKey || toolName === "codemode") &&
      rawText.length >= MIN_TURN0_DEDUP_CHARS &&
      !rawText.includes(PROJECTED_OUTPUT_MARKER) &&
      !rawText.includes("[Output truncated:") &&
      !rawText.includes("Warning: truncated output (original token count:") &&
      !(
        original.details &&
        typeof original.details === "object" &&
        (("truncation" in original.details && original.details.truncation) ||
          ("fullOutputPath" in original.details &&
            original.details.fullOutputPath))
      ) &&
      !/\[redacted\b/iu.test(rawText) &&
      extractPureText(original.content) === rawText
    ) {
      const shellObs =
        current &&
        (toolName === "bash" ||
          toolName === "powershell" ||
          toolName === "codemode")
          ? turn0ShellObservations?.get(msg.toolCallId)
          : undefined;
      const split =
        toolName === "codemode"
          ? splitCodemodeHeader(rawText, msg.content)
          : null;
      const payload = split?.body ?? rawText;
      if (
        (toolName === "read" ||
          toolName === "grep" ||
          toolName === "find" ||
          toolName === "ls" ||
          toolName === "bash" ||
          toolName === "powershell" ||
          (split &&
            splitCodemodeHeader(rawText, original.content)?.body ===
              payload)) &&
        !shellObs?.verificationNotice &&
        !shellObs?.rescuedHeadBlock &&
        payload.length >= MIN_TURN0_DEDUP_CHARS
      ) {
        const digest = cachedSha256ForMessage(msg, payload);
        const key = sig?.dedupKey ? `${sig.dedupKey}::${digest}` : null;
        const readKey = toolName === "read" ? sig?.dedupKey : null;
        const normReadPath = readKey?.startsWith("read:")
          ? readKey.slice(5, readKey.lastIndexOf("@"))
          : null;
        if (current) {
          const exactAnchor =
            (key ? visibleHistoricalIntactByKeyAndHash.get(key) : undefined) ??
            visibleIntactByHash.get(digest);
          if (exactAnchor?.text === payload) {
            const notices = split
              ? turn0NestedNoticesByRoot
                  ?.get(msg.toolCallId)
                  ?.filter((n) => n.trim())
                  .join("\n")
              : undefined;
            const marker = `${DEDUPED_OUTPUT_MARKER}${toolName} output · byte-identical (${formatKiB(payload.length)}) to earlier visible session entry ${exactAnchor.entryId} above; raw output in session entry ${entryId}]`;
            const blocks = split?.separate
              ? [split.header, marker]
              : [(split?.header ?? "") + marker];
            if (notices) blocks.push(notices);
            const dedupedText = blocks.join("\n");
            const savedChars = rawText.length - dedupedText.length;
            if (savedChars >= 512) {
              pinnedHistoricalIds.add(exactAnchor.entryId);
              turn0Candidates.push({
                index: i,
                entryId,
                foldedContent: {
                  content: blocks.map((text) => ({
                    type: "text" as const,
                    text,
                  })),
                },
                replacementText: dedupedText,
                savedChars,
                savedTokens: Math.trunc(savedChars / CHARS_PER_ESTIMATED_TOKEN),
                superseded: true,
              });
              continue;
            }
          }
          // Containment remains limited to native reads of the same unmodified path.
          if (normReadPath) {
            const readAnchor = visibleIntactReadsByNormPath.get(normReadPath);
            if (
              readAnchor &&
              readAnchor.index < i &&
              readAnchor.text.length > rawText.length &&
              readAnchor.text.includes(rawText)
            ) {
              pinnedHistoricalIds.add(readAnchor.entryId);
              const dedupedText = `${DEDUPED_OUTPUT_MARKER}read slice (${formatKiB(rawText.length)}) · identical to earlier visible read in session entry ${readAnchor.entryId} above; raw output in session entry ${entryId}]`;
              const savedChars = rawText.length - dedupedText.length;
              if (savedChars >= 512) {
                turn0Candidates.push({
                  index: i,
                  entryId,
                  foldedContent: {
                    content: [{ type: "text" as const, text: dedupedText }],
                  },
                  replacementText: dedupedText,
                  savedChars,
                  savedTokens: Math.trunc(
                    savedChars / CHARS_PER_ESTIMATED_TOKEN,
                  ),
                  superseded: true,
                });
                continue;
              }
            }
          }
        }
        pendingAnchor = {
          index: i,
          entryId,
          text: payload,
          digest,
          normReadPath,
        };
        if (!current && key && !visibleHistoricalIntactByKeyAndHash.has(key)) {
          visibleHistoricalIntactByKeyAndHash.set(key, pendingAnchor);
        }
      }
    }

    let currentEntryRewritten = false;
    if (current) {
      if (msg.role === "toolResult") {
        if (toolName === "codemode") {
          // Turn-0 cache-safe codemode projection: preserve deliberate source reads and
          // mixed-media script outputs verbatim; compress only repetitive template floods
          // or lossless grep blocks via Stage 1 before they enter the provider KV-cache
          // prefix (with lossless disk offload), and append at most one bounded trailing
          // factual notice block from nested calls.
          const cmShellObs = turn0ShellObservations?.get(msg.toolCallId);
          const rescuedMiddle =
            cmShellObs?.rescuedHeadBlock &&
            !rawText.includes(RESCUED_MIDDLE_MARKER) &&
            !rawText.includes(RESCUED_HEAD_MARKER)
              ? cmShellObs.rescuedHeadBlock
              : undefined;
          const nestedNotices = turn0NestedNoticesByRoot?.get(msg.toolCallId);
          // Place higher-priority exact nested failures/edits FIRST so rescued
          // middle diagnostics can never evict terminal failure facts from the budget.
          const combinedNotices = [
            ...(nestedNotices ?? []),
            ...(rescuedMiddle ? [rescuedMiddle] : []),
          ];
          const filteredNotices =
            combinedNotices.length > 0
              ? combinedNotices.filter((n) => {
                  if (n.trim().length === 0 || rawText.includes(n))
                    return false;
                  if (n.startsWith("[nested shell fact]")) {
                    const match = /exited (\d+):\s*`([^`]+)`/u.exec(n);
                    if (match) {
                      const code = match[1]!;
                      const cmd = match[2]!;
                      const cmdPrefix = cmd.slice(0, 32);
                      const mentionsCmd =
                        cmdPrefix.length > 0 && rawText.includes(cmdPrefix);
                      const mentionsCode = new RegExp(
                        `\\b(?:exit(?:ed|_code|\\s+code)?|rc|returncode)\\s*[:=]?\\s*${code}\\b`,
                        "iu",
                      ).test(rawText);
                      if (mentionsCmd && mentionsCode) {
                        return false;
                      }
                    }
                  }
                  return true;
                })
              : undefined;
          const MAX_NESTED_NOTICES = 4;
          const MAX_NESTED_NOTICE_CHARS = 1_600;
          const cappedNotice =
            filteredNotices && filteredNotices.length > 0
              ? (() => {
                  const kept: string[] = [];
                  let used = 0;
                  const reserveForOmission = (remaining: number) =>
                    remaining > 0
                      ? `\n[+${remaining} additional nested notice(s) omitted]`
                          .length
                      : 0;
                  for (let idx = 0; idx < filteredNotices.length; idx++) {
                    const notice = filteredNotices[idx]!;
                    const sep = kept.length > 0 ? 1 : 0;
                    const remainingAfterThis =
                      filteredNotices.length - (idx + 1);
                    const remainingFromHere = filteredNotices.length - idx;
                    if (kept.length >= MAX_NESTED_NOTICES) {
                      kept.push(
                        `[+${remainingFromHere} additional nested notice(s) omitted]`,
                      );
                      break;
                    }
                    const needed =
                      used +
                      sep +
                      notice.length +
                      reserveForOmission(remainingAfterThis);
                    if (kept.length > 0 && needed > MAX_NESTED_NOTICE_CHARS) {
                      kept.push(
                        `[+${remainingFromHere} additional nested notice(s) omitted]`,
                      );
                      break;
                    }
                    if (kept.length === 0 && needed > MAX_NESTED_NOTICE_CHARS) {
                      const tailNote =
                        remainingAfterThis > 0
                          ? `\n[+${remainingAfterThis} additional nested notice(s) omitted]`
                          : "";
                      const maxHead = Math.max(
                        16,
                        MAX_NESTED_NOTICE_CHARS - tailNote.length - 3,
                      );
                      kept.push(`${notice.slice(0, maxHead)}...${tailNote}`);
                      break;
                    }
                    kept.push(notice);
                    used += sep + notice.length;
                  }
                  return kept.join("\n");
                })()
              : undefined;

          let projectedBody: string | undefined;
          const originalNestedCalls =
            original?.role === "toolResult"
              ? (
                  original as unknown as {
                    nestedCalls?: {
                      complete?: unknown;
                      calls?: ReadonlyArray<{
                        name?: unknown;
                        status?: unknown;
                      }>;
                    };
                  }
                ).nestedCalls
              : undefined;
          // Allow proven-successful edit/write alongside bash/powershell/grep in Turn-0
          // flood projection while preserving failed/unfinished mutations and deliberate
          // `tools.read` outputs 100% verbatim.
          const isProvenShellOrGrepOnlyCodemode =
            originalNestedCalls?.complete === true &&
            Array.isArray(originalNestedCalls.calls) &&
            originalNestedCalls.calls.length > 0 &&
            originalNestedCalls.calls.some(
              (call) =>
                call?.name === "bash" ||
                call?.name === "powershell" ||
                call?.name === "grep",
            ) &&
            originalNestedCalls.calls.every((call) => {
              if (
                call?.name === "bash" ||
                call?.name === "powershell" ||
                call?.name === "grep"
              ) {
                return call.status !== "unfinished";
              }
              if (call?.name === "edit" || call?.name === "write") {
                return call.status === "ok";
              }
              return false;
            });
          const canProjectCodemode =
            isProvenShellOrGrepOnlyCodemode &&
            !hasMarker &&
            !rawText.includes(PROJECTED_OUTPUT_MARKER) &&
            original?.role === "toolResult" &&
            extractPureText(original.content) === rawText;
          const cmSplit = canProjectCodemode
            ? splitCodemodeHeader(rawText, msg.content)
            : null;
          if (
            cmSplit &&
            original?.role === "toolResult" &&
            splitCodemodeHeader(rawText, original.content)?.body ===
              cmSplit.body &&
            cmSplit.body.length >= MIN_TURN0_LOSSLESS_GREP_CHARS
          ) {
            const cmObs: Turn0ShellObservation = {
              isError: Boolean(msg.isError),
              ...(cmShellObs?.verificationOutcome !== undefined
                ? { verificationOutcome: cmShellObs.verificationOutcome }
                : {}),
            };
            const stage1Probe = projectTurn0ShellOutput({
              rawText: cmSplit.body,
              toolName: "codemode",
              entryId,
              observation: cmObs,
            });
            if (stage1Probe) {
              const isLosslessGrouping = stage1Probe.lossless === true;
              if (isLosslessGrouping) {
                projectedBody = stage1Probe.projectedText;
              } else if (offloadRootDir) {
                const offload = persistOffloadedToolOutputDetailed({
                  rootDir: offloadRootDir,
                  sessionScope,
                  entryId,
                  rawText: cmSplit.body,
                });
                if (offload) {
                  const stage1Final = projectTurn0ShellOutput({
                    rawText: cmSplit.body,
                    toolName: "codemode",
                    entryId,
                    observation: cmObs,
                    fullOutputPath: offload.path,
                    offload,
                  });
                  if (stage1Final?.projectedText.includes(offload.path)) {
                    projectedBody = stage1Final.projectedText;
                  }
                }
              }
            }
          }

          if (projectedBody !== undefined && cmSplit) {
            currentEntryRewritten = true;
            const blocks = cmSplit.separate
              ? [cmSplit.header, projectedBody]
              : [cmSplit.header + projectedBody];
            if (cappedNotice) blocks.push(cappedNotice);
            const replacementText = blocks.join("\n");
            const savedChars = rawText.length - replacementText.length;
            turn0Candidates.push({
              index: i,
              entryId,
              foldedContent: {
                content: blocks.map((text) => ({
                  type: "text" as const,
                  text,
                })),
              },
              replacementText,
              savedChars,
              savedTokens: Math.trunc(savedChars / CHARS_PER_ESTIMATED_TOKEN),
              superseded: true,
            });
          } else if (cappedNotice) {
            currentEntryRewritten = true;
            const existingBlocks = Array.isArray(msg.content)
              ? msg.content
              : rawText
                ? [{ type: "text" as const, text: rawText }]
                : [];
            const appendedContent = [
              ...existingBlocks,
              { type: "text" as const, text: cappedNotice },
            ];
            const replacementText = rawText
              ? `${rawText}\n${cappedNotice}`
              : cappedNotice;
            const savedChars = rawText.length - replacementText.length;
            turn0Candidates.push({
              index: i,
              entryId,
              foldedContent: {
                content: appendedContent,
              },
              replacementText,
              savedChars,
              savedTokens: Math.trunc(savedChars / CHARS_PER_ESTIMATED_TOKEN),
              superseded: true,
            });
          }
        } else if (
          toolName === "bash" ||
          toolName === "powershell" ||
          toolName === "grep"
        ) {
          const observation = turn0ShellObservations?.get(msg.toolCallId) ?? {
            isError: Boolean(msg.isError),
          };
          const probe = projectTurn0ShellOutput({
            rawText,
            toolName,
            entryId,
            observation,
          });
          const offload =
            probe && !observation.fullOutputPath && offloadRootDir
              ? persistOffloadedToolOutputDetailed({
                  rootDir: offloadRootDir,
                  sessionScope,
                  entryId,
                  rawText,
                })
              : undefined;
          const offloadPath = offload?.path ?? observation.fullOutputPath;
          const projectedTurn0 =
            probe && offloadPath && offloadPath !== observation.fullOutputPath
              ? projectTurn0ShellOutput({
                  rawText,
                  toolName,
                  entryId,
                  observation,
                  fullOutputPath: offloadPath,
                  ...(offload ? { offload } : {}),
                })
              : probe;
          const rescued =
            observation.rescuedHeadBlock &&
            !rawText.includes(RESCUED_HEAD_MARKER)
              ? observation.rescuedHeadBlock
              : undefined;
          const diagnostic =
            toolName === "bash" &&
            msg.isError &&
            observation.diagnosticNotice &&
            bashFailureEvidence(msg, observation.exitCode) ===
              (observation.exitCode ?? "launch")
              ? observation.diagnosticNotice
              : undefined;
          const verificationNotice = [
            observation.verificationNotice,
            diagnostic,
          ]
            .filter((line) => line && !rawText.includes(line))
            .join("\n");
          if (projectedTurn0 || rescued || verificationNotice) {
            currentEntryRewritten = true;
            const tailBody = projectedTurn0
              ? projectedTurn0.projectedText
              : rawText;
            const withRescue = rescued
              ? `${rescued}${RESCUED_HEAD_SEPARATOR}${tailBody}`
              : tailBody;
            const combinedText = verificationNotice
              ? `${withRescue}\n${verificationNotice}`
              : withRescue;
            const savedChars = rawText.length - combinedText.length;
            turn0Candidates.push({
              index: i,
              entryId,
              foldedContent: {
                content: [{ type: "text" as const, text: combinedText }],
              },
              replacementText: combinedText,
              ...(rescued ? { rescuedHead: rescued } : {}),
              savedChars,
              savedTokens: Math.trunc(savedChars / CHARS_PER_ESTIMATED_TOKEN),
              superseded: true,
            });
          }
        } else if (
          toolName === "edit" &&
          msg.isError &&
          cwd &&
          canReadWorkspaceFiles &&
          !rawText.includes(EDIT_DIAGNOSTIC_MARKER)
        ) {
          const failedEdit = turn0FailedEdits?.get(msg.toolCallId);
          if (failedEdit) {
            const diagnostic = diagnoseFailedEdit({
              cwd,
              input: failedEdit.input,
              errorText: failedEdit.errorText,
              overwrittenInSameTurn: failedEdit.overwrittenInSameTurn,
            });
            if (diagnostic) {
              currentEntryRewritten = true;
              const combinedText = `${rawText}\n\n${diagnostic}`;
              const savedChars = rawText.length - combinedText.length;
              turn0Candidates.push({
                index: i,
                entryId,
                foldedContent: {
                  content: [{ type: "text" as const, text: combinedText }],
                },
                replacementText: combinedText,
                savedChars,
                savedTokens: Math.trunc(savedChars / CHARS_PER_ESTIMATED_TOKEN),
                superseded: true,
              });
            }
          }
        } else if (
          (toolName === "edit" || toolName === "write") &&
          !msg.isError &&
          cwd &&
          canReadWorkspaceFiles &&
          !rawText.includes(POST_EDIT_SYNTAX_MARKER) &&
          !rawText.includes(POST_EDIT_IGNORED_MARKER) &&
          !rawText.includes(POST_EDIT_CONTRACT_MARKER) &&
          !rawText.includes(EDIT_CHAIN_DRIFT_MARKER)
        ) {
          const postObs = turn0PostEditMutations?.get(msg.toolCallId);
          if (postObs) {
            const postDiag = diagnoseTurnEndPostEdit(
              postObs,
              cwd,
              alreadyNotedGitIgnoredPaths,
            );
            if (postDiag) {
              currentEntryRewritten = true;
              const combinedText = `${rawText}\n${postDiag}`;
              const savedChars = rawText.length - combinedText.length;
              turn0Candidates.push({
                index: i,
                entryId,
                foldedContent: {
                  content: [{ type: "text" as const, text: combinedText }],
                },
                replacementText: combinedText,
                savedChars,
                savedTokens: Math.trunc(savedChars / CHARS_PER_ESTIMATED_TOKEN),
                superseded: true,
              });
            }
          }
        }
      }
    }
    // A projected, clipped or notice-augmented result cannot anchor a later match.
    if (!currentEntryRewritten && pendingAnchor) {
      const { digest, normReadPath } = pendingAnchor;
      if (!visibleIntactByHash.has(digest))
        visibleIntactByHash.set(digest, pendingAnchor);
      if (normReadPath) {
        const prev = visibleIntactReadsByNormPath.get(normReadPath);
        if (!prev || rawText.length >= prev.text.length)
          visibleIntactReadsByNormPath.set(normReadPath, pendingAnchor);
      }
    }
    if (current || guaranteedHistoricalFreeze) continue;

    // Never historically fold an already Turn-0 projected output in Stage 4a/4b (preserves its rescued anomaly lines!).
    if (rawText.includes(PROJECTED_OUTPUT_MARKER)) {
      continue;
    }

    // 3a. Duplicate verified same-generation subagent report (an identical complete report exists later).
    const subagentIds = entrySubagentIdentities[i];
    if (
      subagentIds &&
      rawText.length >= MIN_DUPLICATE_SUBAGENT_FOLD_CHARS &&
      subagentIds.every(
        (item) => (latestSubagentKeyIndex.get(item.key) ?? -1) > i,
      )
    ) {
      const summaryIds = subagentIds
        .map((item) => `${item.executionId} (${item.evidenceRef})`)
        .join(", ");
      const foldedText = `${FOLDED_OUTPUT_MARKER}duplicate subagent report for ${summaryIds}; identical complete report remains in later context and raw session entry ${entryId} ...]`;
      const savedChars = rawText.length - foldedText.length;
      if (savedChars >= 2_048) {
        const isStringContent =
          typeof (msg as unknown as { content?: unknown }).content === "string";
        candidates.push({
          index: i,
          entryId,
          foldedContent: {
            content: isStringContent
              ? foldedText
              : [{ type: "text" as const, text: foldedText }],
          },
          replacementText: foldedText,
          savedChars,
          savedTokens: Math.max(
            1,
            Math.floor(savedChars / CHARS_PER_ESTIMATED_TOKEN),
          ),
          superseded: true,
        });
        continue;
      }
    }

    if (msg.role !== "toolResult") continue;

    if (
      toolName !== "bash" &&
      toolName !== "powershell" &&
      toolName !== "codemode" &&
      toolName !== "read"
    ) {
      continue;
    }

    const key = sig?.key ?? null;
    const supersededBySuccess = Boolean(key && currentSuccessKeys.has(key));
    const supersededByError = Boolean(
      key && !supersededBySuccess && currentErrorShellKeys.has(key),
    );
    const resolvedErrorToSuccess = Boolean(msg.isError && supersededBySuccess);

    const minSupersededChars = resolvedErrorToSuccess
      ? MIN_RESOLVED_ERROR_FOLD_CHARS
      : supersededByError
        ? MIN_STALE_BATCH_ENTRY_CHARS
        : MIN_SUPERSEDED_FOLD_CHARS;

    const superseded =
      (supersededBySuccess || supersededByError) &&
      rawText.length >= minSupersededChars;

    const turnsAgo = totalAssistantTurns - entryAssistantTurnIndex[i]!;
    const staleHeavy =
      !superseded &&
      (toolName === "bash" ||
        toolName === "powershell" ||
        toolName === "codemode") &&
      turnsAgo >= MIN_STALE_ASSISTANT_TURNS_AGO &&
      rawText.length >= MIN_STALE_BATCH_ENTRY_CHARS;

    if (!superseded && !staleHeavy) continue;

    // Defer disk I/O (`persistOffloadedToolOutput`) until after Stage 4a/4b accepts this candidate!
    const foldedText = buildFoldedToolResultText(
      rawText,
      toolName,
      entryId,
      resolvedErrorToSuccess,
      false,
      undefined,
    );
    const savedChars = rawText.length - foldedText.length;
    if (savedChars < 4_096) continue;

    candidates.push({
      index: i,
      entryId,
      foldedContent: {
        content: [{ type: "text" as const, text: foldedText }],
      },
      replacementText: foldedText,
      savedChars,
      savedTokens: Math.max(
        1,
        Math.floor(savedChars / CHARS_PER_ESTIMATED_TOKEN),
      ),
      superseded,
      ...(toolName !== "read" && offloadRootDir
        ? {
            deferredOffload: {
              toolName,
              rawText,
              resolvedErrorToSuccess,
              underContextPressure: false,
            },
          }
        : {}),
    });
  }

  const compactionEnabled = options.compactionEnabled ?? true;
  const reserveTokens =
    options.reserveTokens ?? DEFAULT_COMPACTION_RESERVE_TOKENS;
  const compactionCeiling = computeEffectiveCeiling(
    options.contextWindow,
    reserveTokens,
    options.costTierThreshold,
  );

  // Never allow negative Turn-0 `savedTokens` (from diagnostics) to inflate context pressure
  // and accidentally trigger historical prefix rewrites!
  const positiveTurn0SavedTokens = Math.max(
    0,
    turn0Candidates.reduce((sum, c) => sum + c.savedTokens, 0),
  );
  const postTurn0Tokens =
    options.contextTokens == null
      ? null
      : Math.max(0, options.contextTokens - positiveTurn0SavedTokens);
  const liveOccupancy =
    postTurn0Tokens !== null && compactionCeiling > 4_096
      ? postTurn0Tokens / compactionCeiling
      : null;

  // Freeze already-sent historical entries below the historical fold threshold — and also
  // when live runtime provides a contextWindow but current token occupancy is temporarily unknown —
  // so warm KV-cache prefixes and WebSocket `previous_response_id` delta continuations remain intact.
  const freezeHistoricalPrefix =
    guaranteedHistoricalFreeze ||
    (liveOccupancy !== null &&
      liveOccupancy < effectiveMinHistoricalFoldOccupancy) ||
    (options.contextWindow != null && liveOccupancy === null);

  const eligibleHistoricalCandidates = freezeHistoricalPrefix
    ? []
    : candidates.filter((c) => !pinnedHistoricalIds.has(c.entryId));

  // O(1) prefix sums for cached suffix tokens after `earliestIdx` excluding folded candidate
  // indices and current-turn uncached results (avoids O(N^2) suffix rescans in long sessions).
  // Lazily constructed on first query so frozen paths allocate nothing while Stage 4c
  // pre-compaction pressure folding still gets exact suffix scores even when Stage 4a/4b is empty.
  let prefixNonCurrentTokens: number[] | null = null;
  let totalNonCurrentTokens = 0;
  const ensurePrefixNonCurrentTokens = () => {
    if (prefixNonCurrentTokens !== null) return prefixNonCurrentTokens;
    const arr = new Array<number>(contextEntries.length + 1).fill(0);
    for (let i = 0; i < contextEntries.length; i++) {
      const add = currentTurnToolResultIds.has(
        contextEntries[i]!.sourceEntry.id,
      )
        ? 0
        : entryTokens[i]!;
      arr[i + 1] = arr[i]! + add;
    }
    prefixNonCurrentTokens = arr;
    totalNonCurrentTokens = arr[contextEntries.length]!;
    return arr;
  };
  const cachedSuffixTokensFrom = (
    earliestIdx: number,
    selectedIndices: ReadonlySet<number>,
  ) => {
    const prefix = ensurePrefixNonCurrentTokens();
    let suffixTokens = totalNonCurrentTokens - prefix[earliestIdx + 1]!;
    for (const idx of selectedIndices) {
      if (
        idx > earliestIdx &&
        idx < contextEntries.length &&
        !currentTurnToolResultIds.has(contextEntries[idx]!.sourceEntry.id)
      ) {
        suffixTokens -= entryTokens[idx]!;
      }
    }
    return suffixTokens;
  };

  const calibratedDefaultFutureRequests =
    typeof options.estimatedRemainingTurns === "number" &&
    Number.isFinite(options.estimatedRemainingTurns)
      ? options.estimatedRemainingTurns <= 0
        ? 0
        : Math.max(1, Math.min(8, Math.floor(options.estimatedRemainingTurns)))
      : 8;

  // Exact KV-cache break-even check (`D > ((1-r)/(N*r)) * (B + S)`).
  // When model cacheRead pricing is unavailable, fall back to a conservative
  // provider prefix-cache discount (r = 0.15) rather than busting the cached suffix.
  const isHistoricallyProfitable = (
    batch: readonly Candidate[],
    suffixTokens: number,
    _fallbackRatio: number,
    expectedFutureRequests = calibratedDefaultFutureRequests,
  ) => {
    const boundedFutureRequests = Math.min(
      expectedFutureRequests,
      calibratedDefaultFutureRequests,
    );
    const savedTokens = batch.reduce((sum, c) => sum + c.savedTokens, 0);
    const effectiveCacheRatio =
      typeof cacheReadCostRatio === "number" &&
      Number.isFinite(cacheReadCostRatio) &&
      cacheReadCostRatio >= 0 &&
      cacheReadCostRatio < 1
        ? cacheReadCostRatio
        : DEFAULT_UNKNOWN_CACHE_READ_COST_RATIO;
    // When cached prompt reads are explicitly free (r === 0), rewriting an
    // already-cached historical suffix never pays back in token cost; only
    // context-pressure compaction should rewrite history.
    if (effectiveCacheRatio === 0) return false;
    const replacementTokens = batch.reduce(
      (sum, c) =>
        sum + Math.ceil(c.replacementText.length / CHARS_PER_ESTIMATED_TOKEN),
      0,
    );
    const extraUncached = replacementTokens + suffixTokens;
    return (
      boundedFutureRequests * effectiveCacheRatio * savedTokens >=
      (1 - effectiveCacheRatio) * extraUncached
    );
  };

  // 4a. Evaluate superseded candidates independently.
  const supersededCandidates = eligibleHistoricalCandidates.filter(
    (c) => c.superseded,
  );
  let acceptedSuperseded: Candidate[] = [];
  if (supersededCandidates.length > 0) {
    const supEarliest = Math.min(...supersededCandidates.map((c) => c.index));
    const supIndices = new Set(supersededCandidates.map((c) => c.index));
    const supSuffixTokens = cachedSuffixTokensFrom(supEarliest, supIndices);
    if (isHistoricallyProfitable(supersededCandidates, supSuffixTokens, 0.5)) {
      acceptedSuperseded = supersededCandidates;
    }
  }

  // 4b. Evaluate stale candidates incrementally (must independently meet MIN_STALE_BATCH_TOTAL_CHARS
  // and pay any extra cached suffix tokens they invalidate before acceptedSuperseded).
  const staleCandidates = eligibleHistoricalCandidates.filter(
    (c) => !c.superseded,
  );
  let acceptedStale: Candidate[] = [];
  if (staleCandidates.length > 0) {
    const staleSavedChars = staleCandidates.reduce(
      (sum, c) => sum + c.savedChars,
      0,
    );
    if (staleSavedChars >= MIN_STALE_BATCH_TOTAL_CHARS) {
      const combined = [...acceptedSuperseded, ...staleCandidates];
      const combinedIndices = new Set(combined.map((c) => c.index));
      const combinedEarliest = Math.min(...combined.map((c) => c.index));
      const combinedSuffixTokens = cachedSuffixTokensFrom(
        combinedEarliest,
        combinedIndices,
      );

      const baseSuffixTokens =
        acceptedSuperseded.length > 0
          ? cachedSuffixTokensFrom(
              Math.min(...acceptedSuperseded.map((c) => c.index)),
              new Set(acceptedSuperseded.map((c) => c.index)),
            )
          : 0;
      const incrementalSuffixTokens = Math.max(
        0,
        combinedSuffixTokens - baseSuffixTokens,
      );

      if (
        isHistoricallyProfitable(
          staleCandidates,
          incrementalSuffixTokens,
          1.5,
          6,
        )
      ) {
        acceptedStale = staleCandidates;
      }
    }
  }

  // 4c. Tier-2 Pre-Compaction Surgical Deflation: when projected occupancy approaches Pi's
  // auto-compaction ceiling, proactively deflate heavy bash/powershell/read payloads
  // before lossy full-context LLM compaction triggers, preferring smaller suffix invalidation.
  const selectedHistoricalIndices = new Set(
    [...acceptedSuperseded, ...acceptedStale].map((c) => c.index),
  );
  const historicalStage1SavedTokens = [
    ...acceptedSuperseded,
    ...acceptedStale,
  ].reduce((sum, c) => sum + c.savedTokens, 0);

  let acceptedPressure: Candidate[] = [];
  const postStage1Tokens =
    postTurn0Tokens === null
      ? null
      : Math.max(0, postTurn0Tokens - historicalStage1SavedTokens);

  if (
    !freezeHistoricalPrefix &&
    compactionEnabled &&
    postStage1Tokens !== null &&
    compactionCeiling > 4_096 &&
    postStage1Tokens >=
      Math.floor(compactionCeiling * PRE_COMPACTION_TRIGGER_RATIO)
  ) {
    const targetTokens = Math.floor(
      compactionCeiling * PRE_COMPACTION_TARGET_RATIO,
    );
    const tokensToShed = Math.max(0, postStage1Tokens - targetTokens);
    if (tokensToShed > 0) {
      const pressurePool: Array<Candidate & { readonly score: number }> = [];
      for (let i = 0; i < contextEntries.length; i++) {
        if (
          selectedHistoricalIndices.has(i) ||
          pinnedHistoricalIds.has(contextEntries[i]!.sourceEntry.id)
        ) {
          continue;
        }
        const projected = contextEntries[i]!;
        const entryId = projected.sourceEntry.id;
        if (alreadyEditedTargetIds?.has(entryId)) continue;
        if (currentTurnToolResultIds.has(entryId)) continue;
        if (projected.messages.length !== 1) continue;
        const msg = projected.messages[0]!;
        if (msg.role !== "toolResult") continue;
        const turnsAgo = totalAssistantTurns - entryAssistantTurnIndex[i]!;
        if (turnsAgo < 2) continue;

        const sig = entryCallSignatures[i];
        const toolName = msg.toolName ?? sig?.toolName ?? "tool";
        if (
          toolName !== "bash" &&
          toolName !== "powershell" &&
          toolName !== "codemode" &&
          toolName !== "read"
        ) {
          continue;
        }
        const rawText = extractPureText(
          (msg as unknown as { content?: unknown }).content,
        );
        if (
          !rawText ||
          rawText.includes(FOLDED_OUTPUT_MARKER) ||
          rawText.includes(DEDUPED_OUTPUT_MARKER) ||
          rawText.length < MIN_PRESSURE_FOLD_CHARS
        ) {
          continue;
        }
        const foldedText = buildFoldedToolResultText(
          rawText,
          toolName,
          entryId,
          false,
          true,
          undefined,
        );
        const savedChars = rawText.length - foldedText.length;
        if (savedChars < 3_072) continue;
        const savedTokens = Math.max(
          1,
          Math.floor(savedChars / CHARS_PER_ESTIMATED_TOKEN),
        );
        const suffixAfter = cachedSuffixTokensFrom(i, new Set([i]));
        pressurePool.push({
          index: i,
          entryId,
          foldedContent: {
            content: [{ type: "text" as const, text: foldedText }],
          },
          replacementText: foldedText,
          savedChars,
          savedTokens,
          superseded: false,
          ...(toolName !== "read" && offloadRootDir
            ? {
                deferredOffload: {
                  toolName,
                  rawText,
                  resolvedErrorToSuccess: false,
                  underContextPressure: true,
                },
              }
            : {}),
          // Prefer shedding heavy payloads with shorter remaining cached suffixes first!
          score: savedTokens / (1 + suffixAfter / 16_384),
        });
      }

      pressurePool.sort((a, b) => b.score - a.score);
      const picked: Candidate[] = [];
      let shed = 0;
      for (const item of pressurePool) {
        picked.push(item);
        shed += item.savedTokens;
        if (shed >= tokensToShed && shed >= MIN_PRESSURE_BATCH_TOKENS) break;
      }
      if (shed >= MIN_PRESSURE_BATCH_TOKENS) {
        acceptedPressure = picked;
      }
    }
  }

  // Materialize `.log` offloads ONLY for accepted historical candidates (zero wasted I/O on rejected ones!).
  const materializeAccepted = (c: Candidate): Candidate => {
    if (!c.deferredOffload || !offloadRootDir) return c;
    const offload = persistOffloadedToolOutputDetailed({
      rootDir: offloadRootDir,
      sessionScope,
      entryId: c.entryId,
      rawText: c.deferredOffload.rawText,
    });
    if (!offload) return c;
    const finalFoldedText = buildFoldedToolResultText(
      c.deferredOffload.rawText,
      c.deferredOffload.toolName,
      c.entryId,
      c.deferredOffload.resolvedErrorToSuccess,
      c.deferredOffload.underContextPressure,
      offload.path,
      offload,
    );
    const savedChars =
      c.deferredOffload.rawText.length - finalFoldedText.length;
    return {
      ...c,
      foldedContent: {
        content: [{ type: "text" as const, text: finalFoldedText }],
      },
      replacementText: finalFoldedText,
      savedChars,
      savedTokens: Math.max(
        1,
        Math.floor(savedChars / CHARS_PER_ESTIMATED_TOKEN),
      ),
    };
  };

  const finalCandidates = [
    ...turn0Candidates,
    ...acceptedSuperseded.map(materializeAccepted),
    ...acceptedStale.map(materializeAccepted),
    ...acceptedPressure.map(materializeAccepted),
  ].sort((a, b) => a.index - b.index);
  if (finalCandidates.length === 0) {
    return {
      edits: [],
      provenanceDrafts: [],
      savedChars: 0,
      savedTokensEstimate: 0,
    };
  }

  const totalSavedChars = finalCandidates.reduce(
    (sum, c) => sum + c.savedChars,
    0,
  );
  const totalSavedTokens = finalCandidates.reduce(
    (sum, c) => sum + c.savedTokens,
    0,
  );

  const edits: ContextEditEntryDraft[] = finalCandidates.map((c) => ({
    type: "context_edit" as const,
    targetId: c.entryId,
    replacement: c.foldedContent,
  }));
  const provenanceDrafts: CustomEntryDraft[] = finalCandidates.map((c) =>
    buildFoldProvenanceDraft(c.entryId, c.replacementText, c.rescuedHead),
  );

  return {
    edits,
    provenanceDrafts,
    savedChars: totalSavedChars,
    savedTokensEstimate: totalSavedTokens,
  };
}
