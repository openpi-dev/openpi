export interface UndoSelection {
  sessionId: string;
  sessionPath: string;
  promptEntryId: string;
  path?: string;
  mutationSeq?: number;
}
export type TurnUndoRequest = UndoSelection &
  (
    | { mode: "preview" }
    | {
        mode: "apply";
        previewId: string;
        expectedCurrentHashes: Record<string, string>;
      }
  );
export type UndoOutcome =
  | "completed"
  | "rolled_back"
  | "unchanged"
  | "concurrent_change"
  | "rollback_refused"
  | "authority_revoked"
  | "unknown";
export type UndoReason =
  | "rolled_back"
  | "rollback_refused"
  | "unchanged"
  | "cancelled_after_write"
  | "failed_after_write"
  | "binary"
  | "content_limit"
  | "before_unavailable"
  | "concurrent_change"
  | "opaque_mutation"
  | "evicted"
  | "unavailable"
  | "conflict"
  | "created_file_modified"
  | "missing"
  | "unsafe_path"
  | "ambiguous_merge"
  | "work_limit"
  | "authority_revoked"
  | "atomic_cas_unavailable"
  | "atomic_batch_unavailable"
  | "busy"
  | "stale_preview"
  | "already_applied"
  | "unknown";
type Range = { start: number; end: number };
export interface UndoRefusal {
  reason: UndoReason;
  path?: string;
  mutationSeq?: number;
  base?: Range;
  current?: Range;
  inverse?: Range;
}
export interface UndoFile {
  path: string;
  mutationSeq: number;
  action: "restore" | "merge" | "delete";
  preservedHunks: number;
  currentHash: string;
  resultHash: string | null;
  outcome?: "confirmed" | UndoOutcome;
}
export interface TurnUndoResult {
  ok: boolean;
  mode: TurnUndoRequest["mode"];
  canApply: boolean;
  previewId?: string;
  reason?: UndoReason;
  files: UndoFile[];
  refused: UndoRefusal[];
}
function field(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= max &&
    !!value.trim() &&
    !/[\u0000-\u001f]/u.test(value)
  );
}
export function undoPath(value: unknown): value is string {
  return (
    field(value, 2000) &&
    !/[\\:]/u.test(value) &&
    value.split("/").every((part) => part && part !== "." && part !== "..")
  );
}
export function isTurnUndoRequest(value: unknown): value is TurnUndoRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  const keys = [
    "mode",
    "sessionId",
    "sessionPath",
    "promptEntryId",
    "path",
    "mutationSeq",
  ];
  if (
    !field(body.sessionId, 128) ||
    !field(body.sessionPath, 4096) ||
    !field(body.promptEntryId, 128) ||
    ("path" in body && !undoPath(body.path)) ||
    ("mutationSeq" in body &&
      (!body.path ||
        !Number.isSafeInteger(body.mutationSeq) ||
        Number(body.mutationSeq) < 1))
  )
    return false;
  if (body.mode === "apply") {
    keys.push("previewId", "expectedCurrentHashes");
    const hashes = body.expectedCurrentHashes;
    if (
      !field(body.previewId, 128) ||
      !hashes ||
      typeof hashes !== "object" ||
      Array.isArray(hashes)
    )
      return false;
    const entries = Object.entries(hashes);
    if (
      !entries.length ||
      entries.length > 64 ||
      !entries.every(
        ([path, hash]) =>
          undoPath(path) &&
          typeof hash === "string" &&
          /^[a-f0-9]{64}$/u.test(hash),
      )
    )
      return false;
  } else if (body.mode !== "preview") return false;
  return Object.keys(body).every((key) => keys.includes(key));
}
