/**
 * Domain model for subagents.
 *
 * Everything downstream of a backend (manager, tools, UI) speaks only these
 * types. A backend translates its native stream (pi session events) into the
 * normalized `SubagentEvent` union.
 */

import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { Data } from "effect";
import type { ChildWriteCapability } from "../../shared/child-execution-admission.ts";
import type { ChildToolSources } from "../../shared/child-session.ts";
import type { DelegatedUsageWriter } from "../../shared/delegated-usage.ts";
import type { ExecutionAuthority } from "../../shared/execution-authority.ts";
import type { ToolArgumentPreview } from "../../shared/tool-arguments.ts";
import type { WorkspaceHandoffSummary } from "../../shared/workspace-handoff.ts";
import type { InheritedContext } from "./context-inherit.ts";

import {
  BACKEND_NAMES,
  type BackendName,
  formatElapsed,
  latestText,
  REASONING_EFFORTS,
  type ReasoningEffort,
} from "./domain-helpers.ts";

export {
  BACKEND_NAMES,
  type BackendName,
  formatElapsed,
  latestText,
  REASONING_EFFORTS,
  type ReasoningEffort,
};

/** Who initiated the session. User asides stay out of model-facing tooling. */
export type SubagentOrigin = "model" | "btw";

export type SubagentStatus = "running" | "done" | "error";
export type SubagentOutcome = "completed" | "failed" | "interrupted";

/** Parent-session context resolved by the tool layer and passed opaquely. */
export interface ParentContext {
  readonly writeUsage?: DelegatedUsageWriter;
  readonly parentCwd: string;
  readonly sessionId?: string;
  readonly originEntryId?: string | null;
  readonly projectTrusted: boolean;
  /** Parent pi model, for the pi backend's "inherit" default. */
  readonly inheritedModel?: { readonly provider: string; readonly id: string };
  readonly inheritedThinkingLevel?: string;
  /** Parent model registry; required by the pi backend to resolve models. */
  readonly modelRegistry?: ModelRegistry;
}

export interface ExplorationGroup {
  readonly groupId: string;
  readonly index: number;
  readonly count: number;
  readonly topic: string;
  readonly angle?: string;
}

export interface SpawnTask {
  readonly retainStartup?: (quiescence: Promise<boolean>) => void;
  readonly reportCapability?: (value: ChildWriteCapability) => void;
  readonly authority?: ExecutionAuthority;
  readonly canWakeParent?: () => boolean;
  readonly explorationGroup?: ExplorationGroup;
  readonly fork?: InheritedContext;
  /** Omitted for normal tool-driven spawns. */
  readonly origin?: SubagentOrigin;
  readonly prompt: string;
  readonly title: string;
  readonly cwd: string;
  /**
   * Model hint: "provider/model-id", or a bare model id resolved against the
   * parent's provider. Omitted = inherit the parent model.
   */
  readonly model?: string;
  /** Thinking level for the child; omitted inherits the parent level. */
  readonly reasoningEffort?: ReasoningEffort;
  /** True when `reasoning_effort` was explicitly supplied on the spawn call. */
  readonly explicitReasoningEffort?: boolean;
  /**
   * Agent-type fields, resolved by the tool layer. The backend applies them
   * verbatim; it does not know where they came from.
   */
  readonly appendSystemPrompt?: readonly string[];
  /**
   * Tool allowlist for the child. Composed with (never replacing) the child
   * denylist, so this can only narrow. Omitted = the normal child tool set.
   */
  readonly tools?: readonly string[];
  readonly toolSources?: ChildToolSources;
  /**
   * True when `tools` was projected from the parent's live tool surface rather
   * than declared by an agent type. A name the child cannot expose then
   * narrows the child instead of failing the spawn.
   */
  readonly inheritedTools?: boolean;
  /** Agent type that supplied the above, for the session label. */
  readonly agentTypeName?: string;
  /** Optional JSON Schema for one terminating, validated child result. */
  readonly outputSchema?: unknown;
  /** Optional runtime ceiling on assistant turns for a single run. */
  readonly maxTurns?: number;
  /** Optional runtime wall-clock ceiling in milliseconds for a single run. */
  readonly timeoutMs?: number;
  /**
   * Isolated git worktree this child runs in, created by the tool layer. The
   * backend only reclaims it when the session scope closes; it does not know
   * how it was made.
   */
  readonly worktree?: {
    readonly path: string;
    readonly branch: string;
    /** Repository the worktree belongs to, for the reclaim call. */
    readonly repoCwd: string;
    /** Creation-time commit; reclaim measures "produced nothing" against it. */
    readonly baseSha?: string;
    readonly mode?: "worktree" | "snapshot";
    readonly parentHeadSha?: string;
    readonly subdir?: string;
  };
  readonly parent: ParentContext;
}

export interface ForkProvenance {
  readonly contextMode?: "inherit";
  readonly inheritedContextTokens?: number;
  readonly forkEntryId?: string;
}

export interface SubagentMeta extends ForkProvenance {
  readonly backend: BackendName;
  /** Requested model hint when explicitly supplied or configured by role. */
  readonly requestedModel?: string;
  /** Display label, e.g. "seal/kimi-k3". */
  readonly modelLabel?: string;
  /** Effective thinking level applied to the child session. */
  readonly thinkingLevel?: string;
  /** Context window capacity for utilization display, when known. */
  readonly contextWindow?: number;
  /** Native child identity and file, retained for read-only history. */
  readonly sessionId?: string;
  readonly sessionFilePath?: string;
}

// --- Transcript ------------------------------------------------------------

export interface ToolCallMetadata extends ToolArgumentPreview {
  /** Pi-native identity, never inferred from tool id spelling or order. */
  readonly parentToolCallId?: string;
}

export type TranscriptPart =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "thinking";
      readonly text: string;
      readonly redacted?: boolean;
    }
  | (ToolCallMetadata & {
      readonly type: "toolCall";
      readonly toolId: string;
      readonly name: string;
    });

export type TranscriptItem =
  | { readonly kind: "user"; readonly text: string }
  | {
      readonly kind: "assistant";
      readonly parts: ReadonlyArray<TranscriptPart>;
    }
  | (ToolCallMetadata & {
      readonly kind: "toolResult";
      readonly toolId: string;
      readonly name: string;
      readonly isError: boolean;
      readonly outputPreview?: string;
      /** Native saved nested-call outcome; unfinished is not success. */
      readonly status?: "ok" | "error" | "unfinished";
      /** Pi's saved nested ledger does not contain child result bodies. */
      readonly outputUnavailable?: boolean;
    });

export interface LiveToolState extends ToolCallMetadata {
  readonly toolId: string;
  readonly name: string;
  readonly outputPreview?: string;
  readonly done?: boolean;
  readonly isError?: boolean;
}

export interface QueuedMessage {
  readonly text: string;
  readonly kind: "steer" | "follow-up";
}

// --- Events ------------------------------------------------------------------

export type RunOutcome =
  | {
      readonly _tag: "Completed";
      readonly finalText: string;
      readonly structuredResult?: StructuredSubagentResult;
    }
  | {
      readonly _tag: "Failed";
      readonly errorText: string;
      readonly partialText?: string;
    }
  | { readonly _tag: "Interrupted"; readonly partialText?: string };

/**
 * Normalized activity stream. Previews (`argsPreview`, `outputPreview`) stay
 * bounded, pre-flattened strings; the UI may compact known argument fields but
 * never retains arbitrary raw tool payloads.
 */
export type SubagentEvent =
  // lifecycle (a session can run multiple turns via send())
  | {
      readonly _tag: "RunStarted";
      readonly canWakeParent?: () => boolean;
      readonly generation?: number;
      readonly startEntryId?: string | null;
    }
  | {
      readonly _tag: "RunSettled";
      readonly outcome: RunOutcome;
      readonly evidence?: DirectEvidenceBinding;
      readonly notStarted?: boolean;
      readonly keepLease?: boolean;
    }
  // transcript building blocks
  | { readonly _tag: "UserMessage"; readonly text: string }
  | {
      readonly _tag: "AssistantDelta";
      readonly kind: "text" | "thinking";
      readonly delta: string;
    }
  | {
      readonly _tag: "AssistantMessage";
      readonly parts: ReadonlyArray<TranscriptPart>;
    }
  | (ToolCallMetadata & {
      readonly _tag: "ToolStart";
      readonly toolId: string;
      readonly name: string;
    })
  | {
      readonly _tag: "ToolUpdate";
      readonly toolId: string;
      readonly outputPreview?: string;
    }
  | {
      readonly _tag: "ToolEnd";
      readonly parentToolCallId?: string;
      readonly toolId: string;
      readonly name: string;
      readonly isError: boolean;
      readonly outputPreview?: string;
    }
  // bookkeeping
  | {
      readonly _tag: "QueueChanged";
      readonly queued: ReadonlyArray<QueuedMessage>;
    }
  | {
      readonly _tag: "UsageChanged";
      readonly tokens?: number;
      readonly contextWindow?: number;
      /** null invalidates a prior measurement when the baseline no longer reconciles. */
      readonly spend?: SubagentSpend | null;
    }
  | { readonly _tag: "MetaChanged"; readonly meta: Partial<SubagentMeta> }
  /** Non-fatal diagnostics. Fatal failures arrive as a RunSettled outcome. */
  | { readonly _tag: "BackendError"; readonly message: string };

/**
 * Cumulative token spend for a child session, mirroring Pi `SessionStats`.
 * Unlike `usage` (context occupancy), these counters only grow and survive
 * compaction; a resumed child keeps accumulating.
 */
export interface SubagentSpend {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

// --- Snapshot ---------------------------------------------------------------

/**
 * The manager folds `SubagentEvent`s into one snapshot per subagent. This is
 * everything the tools, footer status, and both TUI views read.
 */
export interface SubagentSnapshot {
  readonly canWakeParent?: () => boolean;
  readonly explorationGroup?: ExplorationGroup;
  readonly id: string;
  readonly origin: SubagentOrigin;
  readonly backend: BackendName;
  readonly title: string;
  readonly prompt: string;
  readonly cwd: string;
  readonly status: SubagentStatus;
  readonly outcome?: SubagentOutcome;
  /** Terminal presentation after a stop deadline is not proof of quiescence. */
  readonly executionUncertain?: boolean;
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
  readonly worktreeBaseSha?: string;
  readonly worktreeMode?: "worktree" | "snapshot";
  readonly requestedCwd?: string;
  /** Parent branch leaf entry active when this subagent was spawned. */
  readonly parentOriginEntryId?: string | null;
  /** Session-local execution generation; absent on legacy snapshots. */
  readonly runGeneration?: number;
  /** Native boundary before this run; earlier answers remain history, not its result. */
  readonly runStartEntryId?: string | null;
  /** Generation that supplied the settled output/evidence; legacy data is unknown. */
  readonly completionGeneration?: number;
  readonly evidence?: DirectEvidenceBinding;
  /** Absolute transcript item offset at the start of this execution. */
  readonly runTranscriptStart?: number;
  readonly createdAt: number;
  readonly settledAt?: number;
  readonly errorText?: string;
  readonly meta: SubagentMeta;
  readonly usage: { readonly tokens?: number; readonly contextWindow?: number };
  /** Cumulative token spend across the child session. */
  readonly spend?: SubagentSpend;
  readonly transcript: ReadonlyArray<TranscriptItem>;
  /** Monotonic version bumped on every transcript mutation (see manager). */
  readonly transcriptVersion: number;
  /** Streaming assistant buffers, cleared when the finalized message lands. */
  readonly liveAssistant?: { readonly text: string; readonly thinking: string };
  readonly liveTools: ReadonlyArray<LiveToolState>;
  readonly queued: ReadonlyArray<QueuedMessage>;
  /** Final text of the most recent completed run (v1 `finalOutput`). */
  readonly finalText: string;
  /** Present only when this run supplied and satisfied output_schema. */
  readonly structuredResult?: StructuredSubagentResult;
  /** Count of finalized assistant messages (for subagent_check). */
  readonly turns: number;
}

/** Private owner binding, persisted only in the parent's subagent-finished entry. */
export interface DirectEvidenceBinding extends ForkProvenance {
  readonly generation: number;
  readonly sessionId: string;
  readonly sessionPath?: string;
  /** SessionManager's file name alone is not proof that evidence reached disk. */
  readonly sessionPersistence?: "unknown" | "memory";
  readonly startEntryId: string | null;
  readonly endEntryId: string | null;
  readonly finalEntryId?: string;
  readonly parentSessionId?: string;
  readonly parentOriginEntryId?: string | null;
  readonly sealed: boolean;
  parentBound?: boolean;
  readonly structured: {
    readonly status: "saved" | "failed" | "not-run";
    readonly path?: string;
    readonly digest?: string;
  };
  readonly handoff?: WorkspaceHandoffSummary;
}

export interface StructuredSubagentResult {
  readonly value: unknown;
  readonly json: string;
  readonly byteLength: number;
  readonly artifactPath: string;
}

// --- Errors -------------------------------------------------------------------

export class SpawnError extends Data.TaggedError("SpawnError")<{
  readonly message: string;
}> {}

export class BackendUnavailableError extends Data.TaggedError(
  "BackendUnavailableError",
)<{
  readonly message: string;
}> {}

export class ConcurrencyLimitError extends Data.TaggedError(
  "ConcurrencyLimitError",
)<{
  readonly message: string;
}> {}

export class SendError extends Data.TaggedError("SendError")<{
  readonly message: string;
}> {}
