import type { Usage } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  ExtensionAPI,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  completionOwnerFor,
  type CompletionSessionIdentity,
} from "./completion-inbox.ts";

export interface DelegatedCharge {
  kind: "subagent" | "workflow";
  provider: string;
  model: string;
  usage: Usage;
  note: string;
}

function validCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validUsage(value: unknown): value is Usage {
  if (!value || typeof value !== "object") return false;
  const u = value as Partial<Usage>;
  return [
    u.input,
    u.output,
    u.cacheRead,
    u.cacheWrite,
    u.totalTokens,
    u.cost?.input,
    u.cost?.output,
    u.cost?.cacheRead,
    u.cost?.cacheWrite,
    u.cost?.total,
  ].every(validCounter);
}

export function entryUsage(entry: SessionEntry) {
  const usage = rawUsage(entry);
  if (validUsage(usage)) return usage;
  if (entry.type === "usage" || usage !== undefined)
    console.warn(
      "[openpi] incomplete accounting: invalid usage entry",
      entry.id,
    );
}

function rawUsage(entry: SessionEntry) {
  if (entry.type === "message") {
    const message = entry.message;
    if (message.role === "assistant" || message.role === "toolResult")
      return message.usage;
  }
  if (
    entry.type === "usage" ||
    entry.type === "compaction" ||
    entry.type === "branch_summary"
  )
    return entry.usage;
}

type UsageHost = ExtensionAPI & { appendUsage?(charge: DelegatedCharge): void };
type Owner = CompletionSessionIdentity & {
  getEntries(): SessionEntry[];
  getLeafId(): string | null;
  getBranch(): SessionEntry[];
};
type WriteOutcome = "recorded" | "duplicate" | "rejected" | "failed";

// An append always descends from the active leaf. Hold off-branch charges
// across child close without mutating Pi's leaf or borrowing another owner.
const held = new WeakMap<Owner, Map<string, () => WriteOutcome>>();
export function drainBranchUsage(parent: Owner) {
  const pending = held.get(parent);
  if (!pending) return;
  for (const [note, retry] of pending) {
    const result = retry();
    if (result === "recorded" || result === "duplicate") pending.delete(note);
  }
}
export function closeBranchUsage(parent: Owner, kind: DelegatedCharge["kind"]) {
  drainBranchUsage(parent);
  const pending = held.get(parent);
  if (!pending) return;
  for (const note of pending.keys()) {
    if (!note.startsWith(`openpi:${kind}:`)) continue;
    console.warn(
      "[openpi] incomplete accounting: off-branch usage pending at shutdown",
      note,
    );
    pending.delete(note);
  }
}

// Capture ownership at launch, before any asynchronous setup or admission.
export function delegatedUsageWriter(
  host: UsageHost,
  parent: Owner,
  current: () => Owner | undefined,
  kind: DelegatedCharge["kind"],
) {
  if (typeof host.appendUsage !== "function") return;
  const owner = completionOwnerFor(parent);
  const origin = parent.getLeafId();
  const write = (
    charge: Omit<DelegatedCharge, "kind" | "note">,
    reference: string,
  ): WriteOutcome => {
    try {
      if (
        current() !== parent ||
        completionOwnerFor(parent) !== owner ||
        typeof host.appendUsage !== "function" ||
        !validUsage(charge.usage)
      )
        return "rejected";
      const note = `openpi:${kind}:${reference}`;
      const recorded = () =>
        parent
          .getEntries()
          .some((entry) => entry.type === "usage" && entry.note === note);
      if (recorded()) return "duplicate";
      if (
        origin !== null &&
        !parent.getBranch().some((entry) => entry.id === origin)
      ) {
        let pending = held.get(parent);
        if (!pending) held.set(parent, (pending = new Map()));
        pending.set(note, () => write(charge, reference));
        return "rejected";
      }
      host.appendUsage({ kind, ...charge, note });
      if (!recorded()) return "failed";
      held.get(parent)?.delete(note);
      return "recorded";
    } catch (error) {
      console.warn("[openpi] delegated usage append failed", error);
      return "failed";
    }
  };
  return write;
}

export type DelegatedUsageWriter = ReturnType<typeof delegatedUsageWriter>;

// The initial prefix may contain a parent fork or a previous operator run.
// Keep the cursor across warm prompts, including idle warming between runs.
export function observeDelegatedUsage(
  session: AgentSession,
  write: DelegatedUsageWriter,
  childId?: string,
) {
  if (!write) return;
  const manager = session.sessionManager;
  const identity = childId ?? manager.getSessionId();
  let cursor = manager.getEntryCount();
  let model = session.model && {
    provider: session.model.provider,
    model: session.model.id,
  };
  const flush = () => {
    try {
      if (manager.getEntryCount() === cursor) return;
      const entries = manager.getEntries();
      // Continue staging later charges while off branch, but commit only
      // the contiguous acknowledged prefix of the transcript.
      let effectiveModel = model;
      let blocked: "failed" | "rejected" | undefined;
      for (let index = cursor; index < entries.length; index++) {
        const entry = entries[index];
        if (entry.type === "model_change")
          effectiveModel = { provider: entry.provider, model: entry.modelId };
        if (entry.type === "message" && entry.message.role === "assistant") {
          const message = entry.message;
          effectiveModel = {
            provider: message.provider,
            model: message.responseModel ?? message.model,
          };
        }
        const usage = entryUsage(entry);
        if (!usage) {
          if (!blocked) {
            model = effectiveModel;
            cursor++;
          }
          continue;
        }
        // Tool results and summaries have no model fields in Pi. Attribute
        // them to the effective child model at this point in its transcript.
        const source = entry.type === "usage" ? entry : effectiveModel;
        if (!source) return "rejected";
        const outcome = write(
          { provider: source.provider, model: source.model, usage },
          `${identity}:entry:${entry.id}`,
        );
        if (outcome !== "recorded" && outcome !== "duplicate")
          blocked ??= outcome;
        if (!blocked) {
          model = effectiveModel;
          cursor++;
        }
      }
      return blocked;
    } catch (error) {
      // Retry the same entry on the next drain. A post-append error is
      // reconciled by the persisted note, without changing child settlement.
      console.warn("[openpi] delegated usage append failed", error);
      return "failed";
    }
  };
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "entry_appended" || event.type === "agent_settled")
      flush();
  });
  return {
    flush,
    close() {
      unsubscribe();
      const outcome = flush();
      if (outcome)
        console.warn("[openpi] incomplete delegated usage drain", outcome);
      return outcome;
    },
  };
}
