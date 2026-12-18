/**
 * SubagentManager — owns the registry of running/finished subagents.
 *
 * Each subagent is a scoped `SubagentSession` from a `SubagentBackend` plus a
 * pump fiber that folds its normalized event stream into a mutable
 * `SubagentSnapshot`. Closing a subagent's scope kills the underlying
 * session/process and stops the pump.
 *
 * The manager also exposes a synchronous `SubagentReadModel` so the
 * imperative TUI components (which render synchronously) can read snapshots
 * and issue fire-and-forget commands without touching the Effect runtime.
 *
 * Pi owns provider transport timeouts and retries. This manager owns explicit
 * cancellation, settlement, and bounded cleanup, not model-output deadlines.
 */

import {
  Context,
  Effect,
  Exit,
  Fiber,
  Layer,
  Result,
  Scope,
  Stream,
} from "effect";
import type { AgentToolRenderer } from "../../shared/agent-tool-renderer.ts";
import type {
  ChildExecutionAdmission,
  ChildExecutionAdmissionSnapshot,
  ChildExecutionLease,
  ChildWriteCapability,
} from "../../shared/child-execution-admission.ts";
import type { SubagentBackend, SubagentSession } from "./backend.ts";
import { BackendRegistry } from "./backend.ts";
import type {
  BackendName,
  LiveToolState,
  RunOutcome,
  SpawnTask,
  SubagentEvent,
  SubagentMeta,
  SubagentOrigin,
  SubagentSnapshot,
  SubagentSpend,
  SubagentStatus,
  TranscriptItem,
} from "./domain.ts";
import {
  BackendUnavailableError,
  ConcurrencyLimitError,
  SendError,
  SpawnError,
} from "./domain.ts";
import { MAX_RUNNING } from "./domain-helpers.ts";

/** Model-spawned subagents get their own pool so a user aside cannot starve it. */
export { MAX_RUNNING };
/**
 * User "by the way" asides run in a separate, smaller pool. Keeping them off the
 * model pool means a hung btw session can never consume a slot the model needs,
 * and the model's "max N" error can honestly reflect only the model's own pool.
 */
export const MAX_RUNNING_BTW = 3;
export const MAX_TRACKED = 64;
const STOP_TIMEOUT_MS = 5_000;
/** Session abort/shutdown (5s) plus bounded direct-worktree cleanup (4s). */
const ENTRY_CLOSE_TIMEOUT_MS = 10_000;
const ERROR_TEXT_MAX_LENGTH = 4_096;
const TRANSCRIPT_TEXT_MAX_LENGTH = 64 * 1_024;
const LIVE_ASSISTANT_MAX_LENGTH = 128 * 1_024;
const FINAL_TEXT_MAX_LENGTH = 1_024 * 1_024;
const MAX_TRANSCRIPT_ITEMS = 512;

function bounded(text: string) {
  return text.slice(0, ERROR_TEXT_MAX_LENGTH);
}

function boundedTranscriptText(text: string) {
  return text.slice(0, TRANSCRIPT_TEXT_MAX_LENGTH);
}

function appendTranscript(snapshot: MutableSnapshot, item: TranscriptItem) {
  snapshot.transcript.push(item);
  if (snapshot.transcript.length > MAX_TRANSCRIPT_ITEMS) {
    snapshot.transcript.splice(
      0,
      snapshot.transcript.length - MAX_TRANSCRIPT_ITEMS,
    );
  }
  // Monotonic version so UI projections can detect transcript changes by
  // O(1) comparison instead of scanning the mutable array.
  snapshot.transcriptVersion++;
}

// --- Internal state -----------------------------------------------------------

/** Mutable snapshot; exposed to readers via the readonly SubagentSnapshot type. */
interface MutableSnapshot {
  canWakeParent?: () => boolean;
  explorationGroup?: SubagentSnapshot["explorationGroup"];
  id: string;
  origin: SubagentOrigin;
  backend: BackendName;
  title: string;
  prompt: string;
  cwd: string;
  status: SubagentStatus;
  outcome?: SubagentSnapshot["outcome"];
  executionUncertain?: boolean;
  worktreeBranch?: string;
  worktreeBaseSha?: string;
  requestedCwd?: string;
  runGeneration?: number;
  runStartEntryId?: string | null;
  completionGeneration?: number;
  evidence?: SubagentSnapshot["evidence"];
  runTranscriptStart: number;
  createdAt: number;
  settledAt?: number;
  errorText?: string;
  meta: SubagentMeta;
  usage: { tokens?: number; contextWindow?: number };
  spend?: SubagentSpend;
  transcript: TranscriptItem[];
  /** Bumped on every transcript mutation; UI caches key on this. */
  transcriptVersion: number;
  liveAssistant?: { text: string; thinking: string };
  liveTools: LiveToolState[];
  queued: SubagentSnapshot["queued"];
  finalText: string;
  structuredResult?: SubagentSnapshot["structuredResult"];
  turns: number;
}

interface Entry {
  snapshot: MutableSnapshot;
  session: SubagentSession;
  scope: Scope.Closeable;
  pump?: Fiber.Fiber<void>;
  liveToolMap: Map<string, LiveToolState>;
  retainedRenderTools: Set<string>;
  /** Idle restart dispatched but RunStarted not folded yet; counts as running
   * so concurrent restarts cannot race past the cap. */
  restarting?: boolean;
  restartWake?: () => boolean;
  capability?: ChildWriteCapability;
  admissionLease?: ChildExecutionLease;
  admissionAbort?: AbortController;
  /** A timed-out stop has no trustworthy terminal evidence: retain its lease. */
  admissionUncertain?: boolean;
}

// --- Read model ----------------------------------------------------------------

/** Synchronous bridge for the TUI. Snapshots are live objects; do not mutate. */
export interface SubagentReadModel {
  list(): ReadonlyArray<SubagentSnapshot>;
  get(id: string): SubagentSnapshot | undefined;
  /** True when the subagent is running, restarting, or has uncertain termination. */
  isBusy?(id: string): boolean;
  /** Native tool projection retained by the live child session, when present. */
  getToolRenderer?(id: string): AgentToolRenderer | undefined;
  size(): number;
  /** Shared Session admission state; no task prompts are exposed here. */
  childExecutionAdmission?(): ChildExecutionAdmissionSnapshot | undefined;
  /** Any-change notification (footer status, dashboard). */
  subscribe(listener: () => void): () => void;
  /** Per-subagent notification (takeover view). */
  subscribeTo(id: string, listener: () => void): () => void;
  /** Fire-and-forget: steer/continue a subagent (takeover input). */
  requestSend(id: string, text: string): void;
  /** Fire-and-forget: abort a running subagent (dashboard `x`, takeover). */
  requestAbort(id: string): void;
  /**
   * Register the settle hook. `consumed` is true when an active
   * subagent_wait/cancel is collecting the result (so it must not also be
   * delivered as a follow-up message).
   */
  setOnSettled(
    hook: ((snap: SubagentSnapshot, consumed: boolean) => void) | undefined,
  ): void;
  setOnWaitAbortedRestore?(
    hook: ((snaps: ReadonlyArray<SubagentSnapshot>) => void) | undefined,
  ): void;
}

// --- Service --------------------------------------------------------------------

export type WaitMode = "all" | "any";

export interface WaitForOptions {
  readonly mode?: WaitMode;
  readonly onPending?: (pending: string[]) => void;
}

export interface SettledWaitItem {
  readonly id: string;
  readonly generation: number;
  readonly status: SubagentStatus;
  readonly outcome?: SubagentSnapshot["outcome"];
  readonly snapshot: SubagentSnapshot;
}

export interface WaitForResult {
  readonly mode: WaitMode;
  readonly settled: ReadonlyArray<SettledWaitItem>;
  readonly pending: ReadonlyArray<string>;
}

export interface CancelResult {
  readonly id: string;
  readonly title: string;
  readonly status: SubagentStatus;
  readonly cancelled: boolean;
  readonly terminationUncertain?: boolean;
}

export interface SubagentManagerShape {
  spawn(
    backend: BackendName,
    task: SpawnTask,
    authorize?: () => void,
  ): Effect.Effect<
    SubagentSnapshot,
    SpawnError | ConcurrencyLimitError | BackendUnavailableError
  >;
  /**
   * Wait until all listed subagents are settled. Unknown ids are treated as
   * settled (the tool layer validates ids first). While waiting, settles for
   * these ids are marked "consumed". Interruption (tool abort) releases the
   * interest and leaves the subagents running.
   */
  waitFor(
    ids: ReadonlyArray<string>,
    optionsOrOnPending?: ((pending: string[]) => void) | WaitForOptions,
  ): Effect.Effect<WaitForResult>;
  /** Cancel running subagents; resolves when they have settled. */
  cancel(
    ids: ReadonlyArray<string>,
  ): Effect.Effect<ReadonlyArray<CancelResult>>;
  send(
    id: string,
    text: string,
    authorize?: () => void,
    canWakeParent?: () => boolean,
  ): Effect.Effect<void, SendError>;
  get(id: string): Effect.Effect<SubagentSnapshot | undefined>;
  readonly list: Effect.Effect<ReadonlyArray<SubagentSnapshot>>;
  readonly disposeAll: Effect.Effect<void>;
  syncWatermarks(counters: {
    readonly modelCounter: number;
    readonly btwCounter: number;
  }): void;
  readonly view: SubagentReadModel;
}

export class SubagentManager extends Context.Service<
  SubagentManager,
  SubagentManagerShape
>()("subagents/SubagentManager") {}

// --- Implementation --------------------------------------------------------------

const makeManager = (config: SubagentManagerConfig = {}) =>
  Effect.gen(function* () {
    const registry = yield* BackendRegistry;
    // Detached forker for sync contexts (read-model commands, pruning) that
    // preserves the manager's services instead of using the global runtime.
    const runDetached = Effect.runForkWith(yield* Effect.context());

    interface WaitSession {
      readonly targetIds: ReadonlySet<string>;
      readonly mode: WaitMode;
      readonly claimedSettles: Map<string, SubagentSnapshot>;
      completed: boolean;
    }

    const entries = new Map<string, Entry>();
    const retentionPins = new Map<string, number>();
    const cancelInterest = new Map<string, number>();
    const activeWaitSessions = new Set<WaitSession>();
    const listeners = new Set<() => void>();
    /** One-shot nextChange waiters, swapped out before invocation so waiters
     * re-registering during notification are not visited in the same sweep. */
    let changeWaiters: Array<{ ready: () => boolean; resume: () => void }> = [];
    const idListeners = new Map<string, Set<() => void>>();
    const cleanups = new Set<Fiber.Fiber<unknown>>();
    let modelCounter = config.initialModelCounter ?? 0;
    let btwCounter = config.initialBtwCounter ?? 0;
    // Reservations are tracked per pool so the model and user "by the way" asides
    // never contend for the same slots.
    let reservedModel = 0;
    let reservedBtw = 0;
    let disposed = false;
    let onSettled:
      | ((snap: SubagentSnapshot, consumed: boolean) => void)
      | undefined;
    let onWaitAbortedRestore:
      | ((snaps: ReadonlyArray<SubagentSnapshot>) => void)
      | undefined;

    const notify = (id?: string) => {
      const waiters = changeWaiters;
      changeWaiters = [];
      for (const waiter of waiters) {
        if (waiter.ready()) waiter.resume();
        else changeWaiters.push(waiter);
      }
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch {
          // A failed status/render listener must not corrupt lifecycle state.
        }
      }
      if (id) {
        for (const listener of idListeners.get(id) ?? []) {
          try {
            listener();
          } catch {
            // Same.
          }
        }
      }
    };
    // Workflow and Direct/BTW all mutate this one Session-owned fact. Forward
    // its changes through the existing view subscription so an already-open
    // operator dashboard repaints without a separate counter projection.
    const unsubscribeAdmission = config.admission?.subscribe(() => notify());

    /** Resolves on the next state change. Interruption unregisters the waiter. */
    const nextChange = (ready = () => true) =>
      Effect.callback<void>((resume) => {
        const waiter = { ready, resume: () => resume(Effect.void) };
        changeWaiters.push(waiter);
        return Effect.sync(() => {
          const index = changeWaiters.indexOf(waiter);
          if (index >= 0) changeWaiters.splice(index, 1);
        });
      });

    /**
     * A restart dispatched by `send` occupies a slot immediately, but the
     * `RunStarted` that flips `snapshot.status` only arrives on the async pump.
     * Every caller that asks "is this busy?" must honor that window, or a
     * wait/cancel issued in the same turn as the restart would observe the old
     * settled run and return (or cancel) the wrong thing.
     */
    const isBusy = (entry: Entry | undefined) =>
      entry !== undefined &&
      (entry.snapshot.status === "running" || entry.restarting === true);

    const runningCount = (origin?: SubagentOrigin) =>
      [...entries.values()].filter(
        (e) =>
          (isBusy(e) || e.snapshot.executionUncertain) &&
          (origin === undefined || e.snapshot.origin === origin),
      ).length;

    /** Per-pool capacity: model asides and user "by the way" asides never mix. */
    const poolLimit = (origin: SubagentOrigin) =>
      origin === "btw" ? MAX_RUNNING_BTW : MAX_RUNNING;
    const poolReserved = (origin: SubagentOrigin) =>
      origin === "btw" ? reservedBtw : reservedModel;
    const atPoolCapacity = (origin: SubagentOrigin) =>
      runningCount(origin) + poolReserved(origin) >= poolLimit(origin);

    const addPin = (ids: ReadonlyArray<string>) => {
      for (const id of ids) {
        retentionPins.set(id, (retentionPins.get(id) ?? 0) + 1);
      }
    };
    const releasePin = (ids: ReadonlyArray<string>) => {
      for (const id of ids) {
        const count = (retentionPins.get(id) ?? 1) - 1;
        if (count <= 0) retentionPins.delete(id);
        else retentionPins.set(id, count);
      }
    };
    const addCancelInterest = (ids: ReadonlyArray<string>) => {
      addPin(ids);
      for (const id of ids) {
        cancelInterest.set(id, (cancelInterest.get(id) ?? 0) + 1);
      }
    };
    const releaseCancelInterest = (ids: ReadonlyArray<string>) => {
      releasePin(ids);
      for (const id of ids) {
        const count = (cancelInterest.get(id) ?? 1) - 1;
        if (count <= 0) cancelInterest.delete(id);
        else cancelInterest.set(id, count);
      }
    };

    const closeEntryScope = (entry: Entry) =>
      Scope.close(entry.scope, Exit.void).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            const receipt = entry.session.cleanupReceipt?.();
            if (!receipt?.uncertain) return;
            const current = entry.snapshot.errorText;
            entry.snapshot.errorText = current
              ? `${current}; ${receipt.message}`
              : receipt.message;
            notify(entry.snapshot.id);
          }),
        ),
        Effect.ignore,
      );

    const pruneSettled = () => {
      if (entries.size <= MAX_TRACKED) return;
      const candidates = [...entries.values()]
        .filter(
          (e) =>
            !isBusy(e) &&
            !e.snapshot.executionUncertain &&
            !retentionPins.has(e.snapshot.id),
        )
        .sort(
          (a, b) =>
            (a.snapshot.settledAt ?? a.snapshot.createdAt) -
            (b.snapshot.settledAt ?? b.snapshot.createdAt),
        );
      for (const entry of candidates) {
        if (entries.size <= MAX_TRACKED) break;
        entries.delete(entry.snapshot.id);
        const fiber = runDetached(closeEntryScope(entry));
        cleanups.add(fiber);
        fiber.addObserver(() => cleanups.delete(fiber));
      }
    };

    const settle = (
      entry: Entry,
      outcome: RunOutcome,
      releaseAdmission = true,
      keepLease = false,
    ) => {
      const s = entry.snapshot;
      const wasRestarting = entry.restarting === true;
      entry.restarting = false;
      if (s.status !== "running") {
        if (!wasRestarting) return;
        // A cancel can clear a queued restart before RunStarted reaches the
        // manager. Its RunSettled still belongs to the new run, not the old
        // settled snapshot, so promote the lifecycle before applying it.
        if (s.runGeneration !== undefined) s.runGeneration++;
        if (entry.restartWake) s.canWakeParent = entry.restartWake;
        entry.restartWake = undefined;
        s.runTranscriptStart = s.transcriptVersion;
        s.status = "running";
        s.settledAt = undefined;
        s.errorText = undefined;
      }
      s.settledAt = Date.now();
      s.completionGeneration = s.runGeneration;
      const pending = entry.session.unsettledExecutions?.();
      s.executionUncertain = !releaseAdmission || !!pending;
      if (s.executionUncertain) entry.admissionLease?.classify("unknown");
      if (pending && releaseAdmission && !keepLease) {
        releaseAdmission = false;
        void pending.then(
          () => {
            if (entry.admissionUncertain) return;
            s.executionUncertain = false;
            entry.admissionLease?.release();
            entry.admissionLease = undefined;
            notify(s.id);
          },
          () => {
            // A failed drain cannot certify termination. Keep the lease.
            entry.admissionUncertain = true;
            notify(s.id);
          },
        );
      }
      if (!releaseAdmission) s.spend = undefined;
      switch (outcome._tag) {
        case "Completed":
          s.status = "done";
          s.outcome = "completed";
          s.errorText = undefined;
          s.finalText = outcome.finalText.slice(0, FINAL_TEXT_MAX_LENGTH);
          s.structuredResult = outcome.structuredResult;
          break;
        case "Failed":
          s.status = "error";
          s.outcome = "failed";
          s.errorText = bounded(outcome.errorText);
          // Never let a failed run report the previous run's successful output.
          s.finalText = (outcome.partialText ?? "").slice(
            0,
            FINAL_TEXT_MAX_LENGTH,
          );
          s.structuredResult = undefined;
          break;
        case "Interrupted":
          s.status = "error";
          s.outcome = "interrupted";
          s.errorText = "Run was aborted";
          s.finalText = (outcome.partialText ?? "").slice(
            0,
            FINAL_TEXT_MAX_LENGTH,
          );
          s.structuredResult = undefined;
          break;
      }
      s.liveAssistant = undefined;
      entry.liveToolMap.clear();
      s.liveTools = [];
      s.queued = [];
      entry.admissionAbort = undefined;
      if (releaseAdmission && !keepLease) {
        entry.admissionLease?.release();
        entry.admissionLease = undefined;
      }
      if (keepLease) {
        entry.restarting = true;
      }
      const frozenCopy: SubagentSnapshot = { ...s, meta: { ...s.meta } };
      let claimedByWaiter = false;
      for (const w of activeWaitSessions) {
        if (!w.completed && w.targetIds.has(s.id)) {
          w.claimedSettles.set(s.id, frozenCopy);
          claimedByWaiter = true;
        }
      }
      const consumed = (cancelInterest.get(s.id) ?? 0) > 0 || claimedByWaiter;
      notify(s.id);
      try {
        // During teardown, don't queue results into a shutting-down session.
        if (!disposed) onSettled?.(s, consumed);
      } catch {
        // The parent session may be unavailable; settlement stays final.
      }
      pruneSettled();
    };

    const foldEvent = (entry: Entry, event: SubagentEvent) => {
      const s = entry.snapshot;
      const transcriptVersion = s.transcriptVersion;
      switch (event._tag) {
        case "RunStarted":
          for (const w of activeWaitSessions) {
            w.claimedSettles.delete(s.id);
          }
          if (event.generation !== undefined) {
            s.runGeneration = event.generation;
          } else if (s.status !== "running") {
            s.runGeneration = (s.runGeneration ?? 0) + 1;
          }
          if (s.status !== "running") {
            s.runTranscriptStart = s.transcriptVersion;
          }
          s.spend = undefined;
          s.evidence = undefined;
          s.runStartEntryId = event.startEntryId;
          s.canWakeParent =
            event.canWakeParent ?? entry.restartWake ?? s.canWakeParent;
          entry.restartWake = undefined;
          entry.restarting = false;
          s.status = "running";
          s.outcome = undefined;
          s.executionUncertain = undefined;
          s.settledAt = undefined;
          s.errorText = undefined;
          s.finalText = "";
          s.completionGeneration = undefined;
          s.structuredResult = undefined;
          break;
        case "RunSettled":
          if (event.notStarted) s.runGeneration = undefined;
          s.evidence = event.evidence;
          settle(entry, event.outcome, true, Boolean(event.keepLease));
          return; // settle() already notified
        case "UserMessage":
          appendTranscript(s, {
            kind: "user",
            text: boundedTranscriptText(event.text),
          });
          break;
        case "AssistantDelta": {
          const live = s.liveAssistant ?? { text: "", thinking: "" };
          s.liveAssistant =
            event.kind === "text"
              ? {
                  ...live,
                  text: (live.text + event.delta).slice(
                    -LIVE_ASSISTANT_MAX_LENGTH,
                  ),
                }
              : {
                  ...live,
                  thinking: (live.thinking + event.delta).slice(
                    -LIVE_ASSISTANT_MAX_LENGTH,
                  ),
                };
          break;
        }
        case "AssistantMessage":
          appendTranscript(s, {
            kind: "assistant",
            parts: event.parts.map((part) =>
              part.type === "toolCall"
                ? {
                    ...part,
                    argsPreview: part.argsPreview
                      ? boundedTranscriptText(part.argsPreview)
                      : undefined,
                  }
                : { ...part, text: boundedTranscriptText(part.text) },
            ),
          });
          s.liveAssistant = undefined;
          s.turns++;
          break;
        case "ToolStart":
          entry.liveToolMap.set(event.toolId, {
            toolId: event.toolId,
            name: event.name,
            ...(event.evidenceArguments !== undefined
              ? { evidenceArguments: event.evidenceArguments }
              : {}),
            ...(event.argsTruncated !== undefined
              ? { argsTruncated: event.argsTruncated }
              : {}),
            ...(event.parentToolCallId !== undefined
              ? { parentToolCallId: event.parentToolCallId }
              : {}),
            argsPreview: event.argsPreview
              ? boundedTranscriptText(event.argsPreview)
              : undefined,
          });
          s.liveTools = [...entry.liveToolMap.values()];
          break;
        case "ToolUpdate": {
          const current = entry.liveToolMap.get(event.toolId);
          if (current) {
            entry.liveToolMap.set(event.toolId, {
              ...current,
              outputPreview: event.outputPreview
                ? boundedTranscriptText(event.outputPreview)
                : current.outputPreview,
            });
            s.liveTools = [...entry.liveToolMap.values()];
          }
          break;
        }
        case "ToolEnd": {
          const start = entry.liveToolMap.get(event.toolId);
          entry.liveToolMap.delete(event.toolId);
          s.liveTools = [...entry.liveToolMap.values()];
          appendTranscript(s, {
            ...start,
            kind: "toolResult",
            toolId: event.toolId,
            name: event.name,
            ...(event.parentToolCallId !== undefined
              ? { parentToolCallId: event.parentToolCallId }
              : {}),
            isError: event.isError,
            outputPreview: event.outputPreview
              ? boundedTranscriptText(event.outputPreview)
              : undefined,
          });
          break;
        }
        case "QueueChanged":
          s.queued = event.queued;
          break;
        case "UsageChanged":
          if (s.executionUncertain) return;
          s.usage = {
            tokens: event.tokens ?? s.usage.tokens,
            contextWindow: event.contextWindow ?? s.usage.contextWindow,
          };
          if (event.spend !== undefined) s.spend = event.spend ?? undefined;
          break;
        case "MetaChanged":
          s.meta = { ...s.meta, ...event.meta };
          break;
        case "BackendError":
          s.errorText = bounded(event.message);
          break;
      }
      if (s.transcriptVersion !== transcriptVersion) {
        const retained = new Set(entry.liveToolMap.keys());
        for (const item of s.transcript) {
          if (item.kind === "toolResult") retained.add(item.toolId);
          else if (item.kind === "assistant") {
            for (const part of item.parts) {
              if (part.type === "toolCall") retained.add(part.toolId);
            }
          }
        }
        // Backend events can be queued ahead of this projection. Release only
        // IDs we actually observed leaving history, never unseen future data.
        const evicted = new Set(
          [...entry.retainedRenderTools].filter((id) => !retained.has(id)),
        );
        entry.session.toolRenderer?.releaseTools?.(evicted);
        entry.retainedRenderTools = retained;
      }
      notify(s.id);
    };

    // The availability check and acquisition run in one JS turn. Explore
    // never queues behind a sibling that the operator may leave running.
    const acquireSlot = (
      admission: ChildExecutionAdmission,
      origin: SubagentOrigin,
      signal: AbortSignal,
      immediate: boolean,
    ) => {
      if (immediate) {
        const { held, limit, queued } = admission.snapshot();
        if (queued || (limit !== undefined && held >= limit))
          return Promise.reject(
            new Error(
              `No shared child execution slot available (${held}/${limit} active).`,
            ),
          );
      }
      return admission.acquire(origin === "btw" ? "btw" : "direct", signal);
    };

    const spawn = (
      backendName: BackendName,
      task: SpawnTask,
      authorize?: () => void,
    ) =>
      Effect.gen(function* () {
        const origin: SubagentOrigin = task.origin ?? "model";
        let capability: ChildWriteCapability = "unknown";
        let admissionLease: ChildExecutionLease | undefined;
        let admissionAbandoned = false;
        let poolReservationHeld = false;
        let leaseTransferred = false;
        const doSpawn = Effect.gen(function* () {
          // Reserve synchronously before the first asynchronous operation so
          // parallel tool calls cannot race past the pool cap.
          yield* Effect.suspend(
            (): Effect.Effect<void, SpawnError | ConcurrencyLimitError> => {
              if (disposed) {
                return new SpawnError({
                  message: "Subagent manager is shutting down.",
                });
              }
              if (atPoolCapacity(origin)) {
                return new ConcurrencyLimitError({
                  message: `Max ${poolLimit(origin)} ${
                    origin === "btw" ? "by-the-way" : "subagent"
                  } sessions can run concurrently. Wait for one to finish before spawning another.`,
                });
              }
              if (origin === "btw") reservedBtw++;
              else reservedModel++;
              poolReservationHeld = true;
              return Effect.void;
            },
          );
          if (config.admission) {
            const admission = config.admission;
            yield* Effect.tryPromise({
              // Take the lease in the promise continuation, not after the
              // fiber resumes: an interrupt can land after admission granted
              // the permit but before this fiber runs again, and the
              // finalizer below must still find (or already have released) it.
              try: (signal) => {
                return acquireSlot(
                  admission,
                  origin,
                  signal,
                  !!task.explorationGroup,
                ).then((lease) => {
                  if (admissionAbandoned) lease.release();
                  else admissionLease = lease;
                });
              },
              catch: (error) =>
                new SpawnError({
                  message:
                    error instanceof Error
                      ? error.message
                      : "Could not acquire a shared child execution slot.",
                }),
            });
          }
          const backend: SubagentBackend | undefined =
            registry.get(backendName);
          if (!backend) {
            return yield* new BackendUnavailableError({
              message: `Unknown backend "${backendName}".`,
            });
          }
          const scope = yield* Scope.make();
          const session = yield* Scope.provide(
            Effect.suspend(() => {
              try {
                authorize?.();
                return backend.spawn({
                  ...task,
                  retainStartup(quiescence) {
                    task.retainStartup?.(quiescence);
                    const lease = admissionLease;
                    if (!lease || leaseTransferred) return;
                    leaseTransferred = true;
                    lease.classify("unknown");
                    void quiescence.then(
                      (safe) => {
                        if (safe) lease.release();
                      },
                      () => {},
                    );
                  },
                  reportCapability(value) {
                    capability = value;
                    admissionLease?.classify(value);
                  },
                });
              } catch (error) {
                return new SpawnError({
                  message:
                    error instanceof Error ? error.message : String(error),
                });
              }
            }),
            scope,
          ).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
          if (disposed) {
            yield* Scope.close(scope, Exit.void);
            return yield* new SpawnError({
              message: "Subagent manager shut down while spawning.",
            });
          }

          const id =
            origin === "btw" ? `btw-${++btwCounter}` : `sa-${++modelCounter}`;
          const meta = yield* session.meta;
          const entry: Entry = {
            snapshot: {
              id,
              canWakeParent: task.canWakeParent,
              origin,
              ...(task.explorationGroup
                ? { explorationGroup: task.explorationGroup }
                : {}),
              backend: backendName,
              title: task.title,
              prompt: task.prompt,
              cwd: task.cwd,
              requestedCwd: task.worktree?.repoCwd ?? task.cwd,
              ...(task.parent.originEntryId !== undefined
                ? { parentOriginEntryId: task.parent.originEntryId }
                : {}),
              runGeneration: 1,
              runTranscriptStart: 0,
              status: "running",
              ...(task.worktree
                ? {
                    worktreePath: task.worktree.path,
                    worktreeBranch: task.worktree.branch,
                    worktreeBaseSha: task.worktree.baseSha,
                    ...(task.worktree.mode
                      ? { worktreeMode: task.worktree.mode }
                      : {}),
                  }
                : {}),
              createdAt: Date.now(),
              meta,
              usage: { contextWindow: meta.contextWindow },
              transcript: [],
              transcriptVersion: 0,
              liveTools: [],
              queued: [],
              finalText: "",
              turns: 0,
            },
            session,
            scope,
            liveToolMap: new Map(),
            retainedRenderTools: new Set(),
            capability,
            ...(admissionLease ? { admissionLease } : {}),
          };
          entries.set(id, entry);
          leaseTransferred = true;

          // Pump: fold the event stream into the snapshot. Tied to the entry
          // scope, so closing the scope stops it. If the stream ends while the
          // subagent still looks running, the backend died out from under us.
          const pump = Stream.runForEach(session.events, (event) =>
            Effect.sync(() => foldEvent(entry, event)),
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (isBusy(entry)) {
                  settle(entry, {
                    _tag: "Failed",
                    errorText: "Backend event stream ended unexpectedly",
                  });
                }
              }),
            ),
          );
          entry.pump = yield* Scope.provide(Effect.forkScoped(pump), scope);

          notify(id);
          return entry.snapshot as SubagentSnapshot;
        });

        return yield* doSpawn.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              admissionAbandoned = true;
              if (poolReservationHeld) {
                if (origin === "btw") reservedBtw--;
                else reservedModel--;
              }
              if (!leaseTransferred) admissionLease?.release();
              notify();
            }),
          ),
        );
      });

    const waitFor = (
      ids: ReadonlyArray<string>,
      optionsOrOnPending?: ((pending: string[]) => void) | WaitForOptions,
    ) =>
      Effect.suspend(() => {
        const opts: WaitForOptions =
          typeof optionsOrOnPending === "function"
            ? { mode: "all", onPending: optionsOrOnPending }
            : (optionsOrOnPending ?? {});
        const mode: WaitMode = opts.mode ?? "all";
        const unique = [...new Set(ids)];
        addPin(unique);
        const session: WaitSession = {
          targetIds: new Set(unique),
          mode,
          claimedSettles: new Map(),
          completed: false,
        };
        activeWaitSessions.add(session);

        const collectResult = (): WaitForResult | undefined => {
          const pending: string[] = [];
          const settled: SettledWaitItem[] = [];
          for (const id of unique) {
            const entry = entries.get(id);
            if (isBusy(entry)) {
              pending.push(id);
            } else if (entry) {
              const snap = session.claimedSettles.get(id) ?? {
                ...entry.snapshot,
                meta: { ...entry.snapshot.meta },
              };
              settled.push({
                id,
                generation:
                  snap.completionGeneration ?? snap.runGeneration ?? 1,
                status: snap.status,
                ...(snap.outcome ? { outcome: snap.outcome } : {}),
                snapshot: snap,
              });
            }
          }
          const ready =
            mode === "any"
              ? settled.length > 0 || pending.length === 0
              : pending.length === 0;
          if (!ready) return undefined;
          session.completed = true;
          activeWaitSessions.delete(session);
          return { mode, settled, pending };
        };

        const loop = Effect.gen(function* () {
          while (true) {
            const readyResult = collectResult();
            if (readyResult) return readyResult;
            const pending = unique.filter((id) => isBusy(entries.get(id)));
            opts.onPending?.(pending);
            yield* nextChange(() =>
              mode === "any"
                ? unique.some((id) => !isBusy(entries.get(id)))
                : pending.some((id) => !isBusy(entries.get(id))),
            );
          }
        });

        return loop.pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              activeWaitSessions.delete(session);
              releasePin(unique);
              if (
                !Exit.isSuccess(exit) &&
                !disposed &&
                session.claimedSettles.size > 0
              ) {
                const toRestore: SubagentSnapshot[] = [];
                for (const [id, claimedSnap] of session.claimedSettles) {
                  const stillClaimed = [...activeWaitSessions].some(
                    (other) => !other.completed && other.targetIds.has(id),
                  );
                  const live = entries.get(id)?.snapshot;
                  if (
                    !stillClaimed &&
                    live &&
                    !isBusy(entries.get(id)) &&
                    live.completionGeneration ===
                      claimedSnap.completionGeneration
                  ) {
                    toRestore.push(claimedSnap);
                  }
                }
                if (toRestore.length > 0) {
                  try {
                    onWaitAbortedRestore?.(toRestore);
                  } catch {
                    // Ignore during teardown
                  }
                }
              }
              pruneSettled();
            }),
          ),
        );
      });

    /** Interrupt one busy entry, including the pre-RunStarted restart window. */
    const abortEntry = (entry: Entry) =>
      Effect.gen(function* () {
        if (!isBusy(entry)) return;
        if (entry.restarting && entry.admissionAbort) {
          // This restart is only queued at the shared admission boundary; do
          // not call into a dormant child Session that has not started again.
          entry.admissionAbort.abort(new Error("Subagent restart was aborted"));
          entry.admissionAbort = undefined;
          entry.restarting = false;
          notify(entry.snapshot.id);
          return;
        }
        const graceful = yield* entry.session.interrupt.pipe(
          Effect.timeout(config.stopTimeoutMs ?? STOP_TIMEOUT_MS),
          Effect.result,
        );
        if (Result.isFailure(graceful)) {
          // Settle before closing the scope so the pump's stream-ended
          // fallback ("Backend event stream ended unexpectedly") cannot win
          // the race and report the wrong terminal reason.
          yield* Effect.sync(() => {
            // The SDK did not produce terminal evidence in time. The legacy
            // snapshot remains an error so the user sees the interruption, but
            // admission stays held and this dormant Session cannot be revived:
            // otherwise a timed-out stop could oversell the shared limit.
            entry.admissionUncertain = true;
            settle(entry, { _tag: "Interrupted" }, false);
            entry.snapshot.errorText =
              "Abort deadline exceeded; child termination is uncertain";
            notify(entry.snapshot.id);
          });
          // Bound the close like disposeAll does: a stuck backend finalizer
          // must not hang cancel after the run is already settled.
          yield* closeEntryScope(entry).pipe(
            Effect.timeout(ENTRY_CLOSE_TIMEOUT_MS),
            Effect.ignore,
          );
        }
      });

    const cancel = (ids: ReadonlyArray<string>) =>
      Effect.suspend(() => {
        const unique = [...new Set(ids)];
        const running = unique
          .map((id) => entries.get(id))
          .filter((entry): entry is Entry => isBusy(entry));
        const runningIds = running.map((entry) => entry.snapshot.id);
        // Mark consumed before interrupting so cancellation does not also
        // enqueue duplicate automatic result messages into the parent.
        addCancelInterest(runningIds);
        const work = Effect.gen(function* () {
          yield* Effect.forEach(running, abortEntry, {
            concurrency: "unbounded",
          });
          while (running.some(isBusy)) yield* nextChange();
        });
        return work.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              releaseCancelInterest(runningIds);
              pruneSettled();
            }),
          ),
          Effect.map(
            (): ReadonlyArray<CancelResult> =>
              unique.map((id) => {
                const entry = entries.get(id);
                const snapshot = entry?.snapshot;
                return {
                  id,
                  title: snapshot?.title ?? "?",
                  status: snapshot?.status ?? "error",
                  cancelled: runningIds.includes(id),
                  ...(entry?.snapshot.executionUncertain
                    ? { terminationUncertain: true }
                    : {}),
                };
              }),
          ),
        );
      });

    const send = (
      id: string,
      text: string,
      authorize?: () => void,
      canWakeParent?: () => boolean,
    ) =>
      Effect.suspend((): Effect.Effect<void, SendError> => {
        const entry = entries.get(id);
        if (!entry || disposed) {
          return new SendError({
            message: `Subagent "${id}" is no longer tracked.`,
          });
        }
        if (entry.admissionAbort) {
          return new SendError({
            message:
              "A subagent restart is waiting for a shared child execution slot.",
          });
        }
        if (entry.snapshot.executionUncertain && !entry.admissionUncertain)
          return new SendError({
            message:
              "Child tool termination uncertain. Wait for the underlying execution to settle before restarting.",
          });
        if (entry.admissionUncertain) {
          return new SendError({
            message:
              "Cannot restart this child because its session is closed and its previous termination is uncertain. End the parent Session before starting more child executions.",
          });
        }
        // Restarting a settled subagent occupies a running slot again, so it
        // must respect the same cap as spawn. Steering an already-running one
        // does not consume additional capacity.
        if (!isBusy(entry)) {
          const origin = entry.snapshot.origin;
          if (atPoolCapacity(origin)) {
            return new SendError({
              message: `Max ${poolLimit(origin)} ${
                origin === "btw" ? "by-the-way" : "subagent"
              } sessions can run concurrently; restarting "${id}" would exceed that.`,
            });
          }
          // Occupy the slot synchronously: the RunStarted that flips status
          // arrives via the async pump, and two concurrent restarts must not
          // both pass the check in that window. Cleared by RunStarted/settle,
          // or here when the backend rejects the send.
          entry.restarting = true;
          let admissionAbandoned = false;
          let restartLease: ChildExecutionLease | undefined;
          const admissionAbort = config.admission
            ? new AbortController()
            : undefined;
          entry.admissionAbort = admissionAbort;
          return Effect.gen(function* () {
            if (config.admission && admissionAbort) {
              const admission = config.admission;
              yield* Effect.tryPromise({
                // Same interrupt window as spawn: hand the lease to the entry
                // from the continuation so onError below can always release it.
                try: (signal) => {
                  const abortForEffect = () =>
                    admissionAbort.abort(signal.reason);
                  signal.addEventListener("abort", abortForEffect, {
                    once: true,
                  });
                  return acquireSlot(
                    admission,
                    origin,
                    admissionAbort.signal,
                    !!entry.snapshot.explorationGroup,
                  )
                    .then((lease) => {
                      if (admissionAbandoned || admissionAbort.signal.aborted) {
                        lease.release();
                        throw (
                          admissionAbort.signal.reason ??
                          new Error("Subagent restart was aborted")
                        );
                      }
                      restartLease = lease;
                      lease.classify(entry.capability ?? "unknown");
                      entry.admissionLease = lease;
                    })
                    .finally(() =>
                      signal.removeEventListener("abort", abortForEffect),
                    );
                },
                catch: (error) =>
                  new SendError({
                    message:
                      error instanceof Error
                        ? error.message
                        : "Could not acquire a shared child execution slot.",
                  }),
              });
              // Explicit cancel can land after the promise continuation but
              // before this fiber resumes. Never dispatch that stale restart.
              if (admissionAbort.signal.aborted) {
                return yield* new SendError({
                  message: "Subagent restart was aborted",
                });
              }
              entry.admissionAbort = undefined;
            }
            if (authorize)
              yield* Effect.try({
                try: authorize,
                catch: (error) => new SendError({ message: String(error) }),
              });
            entry.restartWake = canWakeParent;
            return yield* entry.session.send(text, authorize, canWakeParent);
          }).pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit)
                ? Effect.void
                : Effect.sync(() => {
                    admissionAbandoned = true;
                    // A cancelled attempt can reject or interrupt after another send has
                    // already reserved this entry. Only clear our own attempt.
                    if (
                      !admissionAbort ||
                      entry.admissionAbort === admissionAbort ||
                      (entry.admissionAbort === undefined &&
                        restartLease !== undefined &&
                        entry.admissionLease === restartLease)
                    ) {
                      entry.restartWake = undefined;
                      entry.restarting = false;
                      entry.admissionAbort = undefined;
                    }
                    admissionAbort?.abort();
                    if (entry.admissionLease === restartLease)
                      entry.admissionLease = undefined;
                    restartLease?.release();
                    notify(entry.snapshot.id);
                  }),
            ),
          );
        }
        try {
          authorize?.();
        } catch (error) {
          return new SendError({ message: String(error) });
        }
        return entry.session.send(text, authorize, canWakeParent).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit)
              ? Effect.void
              : Effect.sync(() => {
                  if (entry.restarting && !entry.admissionAbort) {
                    entry.restarting = false;
                    if (entry.snapshot.status !== "running") {
                      entry.admissionLease?.release();
                      entry.admissionLease = undefined;
                    }
                    notify(entry.snapshot.id);
                  }
                }),
          ),
        );
      });

    const disposeAll = Effect.gen(function* () {
      disposed = true;
      const all = [...entries.values()];
      entries.clear();
      for (const entry of all) entry.admissionAbort?.abort();
      yield* Effect.forEach(
        all,
        (entry) =>
          closeEntryScope(entry).pipe(
            Effect.timeout(ENTRY_CLOSE_TIMEOUT_MS),
            Effect.ignore,
          ),
        { concurrency: "unbounded" },
      );
      // Pruning cleanups are detached; bound them like everything else so a
      // stuck backend finalizer cannot block runtime shutdown indefinitely.
      yield* Effect.forEach(
        [...cleanups],
        (fiber) =>
          Fiber.await(fiber).pipe(
            Effect.timeout(STOP_TIMEOUT_MS),
            Effect.ignore,
          ),
        { concurrency: "unbounded" },
      ).pipe(Effect.ignore);
      yield* Effect.sync(() => notify());
    });

    const view: SubagentReadModel = {
      list: () => [...entries.values()].map((entry) => entry.snapshot),
      get: (id) => entries.get(id)?.snapshot,
      isBusy: (id) => {
        const entry = entries.get(id);
        return (
          isBusy(entry) ||
          Boolean(
            entry?.admissionUncertain || entry?.snapshot.executionUncertain,
          )
        );
      },
      getToolRenderer: (id) => entries.get(id)?.session.toolRenderer,
      size: () => entries.size,
      childExecutionAdmission: () => config.admission?.snapshot(),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      subscribeTo: (id, listener) => {
        let set = idListeners.get(id);
        if (!set) {
          set = new Set();
          idListeners.set(id, set);
        }
        set.add(listener);
        return () => {
          set.delete(listener);
          if (set.size === 0) idListeners.delete(id);
        };
      },
      requestSend: (id, text) => {
        runDetached(send(id, text).pipe(Effect.ignore));
      },
      requestAbort: (id) => {
        const entry = entries.get(id);
        if (!entry) return;
        // UI-initiated aborts are not "consumed": the failed result still
        // flows back to the parent as a follow-up message, matching v1.
        runDetached(abortEntry(entry).pipe(Effect.ignore));
      },
      setOnSettled: (hook) => {
        onSettled = hook;
      },
      setOnWaitAbortedRestore: (hook) => {
        onWaitAbortedRestore = hook;
      },
    };

    // Safety net: disposing the ManagedRuntime tears everything down even if
    // the extension forgot to call disposeAll explicitly.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => unsubscribeAdmission?.()).pipe(
        Effect.andThen(disposeAll),
      ),
    );

    return SubagentManager.of({
      spawn,
      waitFor,
      cancel,
      send,
      get: (id) => Effect.sync(() => entries.get(id)?.snapshot),
      list: Effect.sync(() => [...entries.values()].map((e) => e.snapshot)),
      disposeAll,
      syncWatermarks(counters) {
        modelCounter = Math.max(modelCounter, counters.modelCounter);
        btwCounter = Math.max(btwCounter, counters.btwCounter);
      },
      view,
    });
  });

export interface SubagentManagerConfig {
  /** Session-branch high-water marks restored by the extension host. */
  initialModelCounter?: number;
  initialBtwCounter?: number;
  /** Parent-session slot owner, shared with the Workflow extension. */
  admission?: ChildExecutionAdmission;
  /** Test-only seam for forced-stop lifecycle coverage. */
  stopTimeoutMs?: number;
}

export const makeSubagentManagerLayer = (config: SubagentManagerConfig = {}) =>
  Layer.effect(SubagentManager, makeManager(config));

export const SubagentManagerLive = makeSubagentManagerLayer();
