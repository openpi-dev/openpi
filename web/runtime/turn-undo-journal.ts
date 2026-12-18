import type { UndoReason, UndoSelection } from "../protocol/turn-undo.ts";
import { MAX_TEXT_BYTES } from "../shared/line-edits.ts";

interface Turn {
  sessionId: string;
  sessionPath: string;
  promptEntryId?: string;
  opaqueGeneration?: number;
  incomplete?: UndoReason;
}
interface Key {
  turn: Turn;
  path: string;
  toolCallId: string;
  mutationSeq: number;
}
export type UndoMutation = Key &
  (
    | { reason: UndoReason }
    | {
        before: Buffer | null;
        after: Buffer;
        beforeHash: string;
        afterHash: string;
        beforeStamp?: string;
        afterStamp: string;
        disposition:
          | "pending"
          | "completed"
          | "failed_after_write"
          | "cancelled_after_write";
        unresolved?: boolean;
        applied?: boolean;
      }
  );
interface Image {
  stamp?: string;
  hash: string;
  text?: string;
  binary?: boolean;
}
function size(record: UndoMutation) {
  return "reason" in record
    ? 0
    : (record.before?.length ?? 0) + record.after.length;
}
function copy(text: string) {
  const bytes = Buffer.alloc(Buffer.byteLength(text));
  bytes.write(text);
  return bytes;
}
export class UndoJournal {
  private entries: UndoMutation[] = [];
  private evicted: Key[] = [];
  bytes = 0;
  revision = 0;
  epoch = 0;
  onClear?: () => void;
  private readonly workspace: { opaqueGeneration: number };
  constructor(workspace = { opaqueGeneration: 0 }) {
    this.workspace = workspace;
  }
  get opaqueGeneration() {
    return this.workspace.opaqueGeneration;
  }
  opaque() {
    this.workspace.opaqueGeneration++;
    this.revision++;
  }
  terminal(
    turn: Turn,
    id: string,
    disposition: "completed" | "cancelled_after_write" | "failed_after_write",
  ) {
    for (const record of this.entries) {
      if (
        record.turn === turn &&
        record.toolCallId === id &&
        "before" in record &&
        record.disposition === "pending"
      ) {
        record.disposition = disposition;
        this.revision++;
      }
    }
  }

  record(
    key: Key,
    before: Image | undefined,
    after: Image,
    reason?: UndoReason,
  ) {
    const { turn, path, toolCallId, mutationSeq } = key;
    if (path.length > 2000 || toolCallId.length > 1024) {
      turn.incomplete = "unavailable";
      return;
    }
    turn.opaqueGeneration ??= this.opaqueGeneration;
    const identity = { turn, path, toolCallId, mutationSeq };
    if (!before) reason ??= "before_unavailable";
    if (!after.stamp || (before && before.hash !== "absent" && !before.stamp))
      reason ??= "concurrent_change";
    if (before?.binary || after.binary) reason ??= "binary";
    const old = before?.text,
      next = after.text;
    const limited =
      old === undefined ||
      next === undefined ||
      Buffer.byteLength(old) > MAX_TEXT_BYTES ||
      Buffer.byteLength(next) > MAX_TEXT_BYTES;
    const created = before?.hash === "absent";
    const cost =
      reason || limited
        ? 0
        : Buffer.byteLength(next) + (created ? 0 : Buffer.byteLength(old));
    while (this.entries.length >= 64 || this.bytes + cost > 8 * 1024 * 1024) {
      const entry = this.entries.shift()!;
      this.bytes -= size(entry);
      entry.turn.incomplete ??= "evicted";
      this.evicted.push({
        turn: entry.turn,
        path: entry.path,
        mutationSeq: entry.mutationSeq,
        toolCallId: entry.toolCallId,
      });
      if (this.evicted.length > 128) this.evicted.shift();
    }
    this.entries.push(
      reason || limited || !before
        ? { ...identity, reason: reason ?? "content_limit" }
        : {
            ...identity,
            before: created ? null : copy(old),
            after: copy(next),
            beforeStamp: before.stamp,
            afterStamp: after.stamp!,
            disposition: "pending",
            beforeHash: before.hash,
            afterHash: after.hash,
          },
    );
    this.bytes += cost;
    this.revision++;
  }
  settle(turn: Turn, id?: string) {
    if (id) turn.promptEntryId = id;
    else {
      this.entries = this.entries.filter((entry) => entry.turn !== turn);
      this.evicted = this.evicted.filter((entry) => entry.turn !== turn);
      this.bytes = this.entries.reduce((n, entry) => n + size(entry), 0);
    }
    this.revision++;
  }
  select(scope: UndoSelection): UndoMutation[] | UndoReason {
    const sameTurn = ({ turn }: Key) =>
      turn.sessionId === scope.sessionId &&
      turn.sessionPath === scope.sessionPath &&
      turn.promptEntryId === scope.promptEntryId;
    if (
      this.entries.some(
        (r) => sameTurn(r) && r.turn.opaqueGeneration !== this.opaqueGeneration,
      )
    )
      return "opaque_mutation";
    const matches = ({ turn, path, mutationSeq }: Key) =>
      turn.sessionId === scope.sessionId &&
      turn.sessionPath === scope.sessionPath &&
      turn.promptEntryId === scope.promptEntryId &&
      (!scope.path || scope.path === path) &&
      (!scope.mutationSeq || scope.mutationSeq === mutationSeq);
    if (this.evicted.some(matches)) return "evicted";
    const records = this.entries.filter(matches);
    if (!records.length) return "unavailable";
    for (const r of records) {
      if ("reason" in r) continue;
      if (r.unresolved || r.disposition === "pending") return "unknown";
      if (r.disposition !== "completed") return r.disposition;
      if (
        !r.before &&
        r.afterStamp &&
        this.entries
          .slice(this.entries.indexOf(r) + 1)
          .some((later) => later.path === r.path && !records.includes(later))
      )
        return "concurrent_change";
    }
    const incomplete = records[0]!.turn.incomplete;
    if (incomplete && (!scope.mutationSeq || incomplete !== "evicted"))
      return incomplete;
    return records.sort((a, b) => b.mutationSeq - a.mutationSeq);
  }
  clear() {
    this.epoch++;
    this.onClear?.();
    this.entries = [];
    this.evicted = [];
    this.bytes = 0;
    this.revision++;
  }
}
