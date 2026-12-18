import { createExecutionAuthority } from "../../extensions/shared/execution-authority.ts";
import { registerExecutionControl } from "../../extensions/shared/execution-control.ts";
import { type TurnUndoRequest } from "../../web/protocol/turn-undo.ts";
import { UndoJournal } from "../../web/runtime/turn-undo-journal.ts";

import { createTurnUndo } from "../../web/runtime/turn-undo.ts";
import {
  hashBytes,
  type ConditionalUndoPublisher,
  type Observe,
} from "../../web/runtime/turn-undo-fs.ts";

export const scope = {
  sessionId: "session",
  sessionPath: "/session",
  promptEntryId: "prompt",
};
export const preview = { ...scope, mode: "preview" } as const;
export const image = (text: string) => ({
  text,
  hash: hashBytes(Buffer.from(text)),
});
export function add(
  journal: UndoJournal,
  path: string,
  before: string | null,
  after: string,
  mutationSeq = 1,
  turn = { ...scope },
  stamp = path,
) {
  journal.record(
    { turn, path, mutationSeq, toolCallId: String(mutationSeq) },
    before === null
      ? { hash: "absent", text: "" }
      : { ...image(before), stamp },
    { ...image(after), stamp },
  );
  journal.terminal(turn, String(mutationSeq), "completed");
}

// One synchronous map swap is the linearization point of this isolated
// store. It offers a real batch primitive that ordinary disk files lack.
export function store() {
  const journal = new UndoJournal(),
    owner = {},
    authority = createExecutionAuthority();
  const dispose = registerExecutionControl(owner, authority);
  let files = new Map<string, Buffer>();
  const save = (path: string, text: string) =>
    files.set(path, Buffer.from(text));
  const observe: Observe = async (path) => {
    const bytes = files.get(path);
    return bytes ? { bytes, identity: path } : "missing";
  };
  const invalidated: string[][] = [];
  let interrupt = () => {};
  const publisher: ConditionalUndoPublisher = {
    batch: true,
    apply(ops, authorized) {
      interrupt();
      const next = new Map(files);
      for (const op of ops) {
        const file = files.get(op.path);
        if (!file || hashBytes(file) !== op.currentHash)
          return "concurrent_change";
        if (op.bytes) next.set(op.path, op.bytes);
        else next.delete(op.path);
      }
      if (!authorized()) return "authority_revoked";
      files = next;
      return "completed";
    },
  };
  const undo = createTurnUndo(journal, observe, publisher);
  const run = (request: TurnUndoRequest = preview) =>
    undo.run(
      request,
      owner,
      "branch",
      () => undefined,
      (paths) => invalidated.push(paths),
    );
  return {
    journal,
    owner,
    authority,
    dispose,
    save,
    run,
    observe,
    invalidated,
    read: (path: string) => files.get(path),
    interrupt: (cb: () => void) => {
      interrupt = cb;
    },
  };
}
