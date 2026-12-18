import {
  fileStamp,
  sameFile,
  workspaceState,
  withWorkspaceWrite,
} from "./turn-undo-fs.ts";
import {
  PLAN_SAFE_TOOLS,
  planBashDecision,
} from "../../extensions/plan-mode/bash-policy.ts";
import { captureUndoAuthority } from "../../extensions/shared/execution-control.ts";
import { UndoJournal } from "./turn-undo-journal.ts";
import { undoPath } from "../protocol/turn-undo.ts";
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  mkdir,
  open,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  createEditToolDefinition,
  defineTool,
  generateUnifiedPatch,
  type InlineExtension,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";
import { countGitDiffLines } from "../host/git-review.ts";
import { jsonByteLength, type WebGitReviewFile } from "../protocol/types.ts";
import {
  type FileMutationFact,
  WEB_MAX_TURN_CHANGE_FILES,
  WEB_MAX_TURN_CHANGE_RECORD_BYTES,
  WEB_TURN_CHANGES_ENTRY,
  type WebTurnChangesDetail,
} from "../protocol/turn-changes.ts";
import { createEvidenceWriteTool } from "./write-evidence.ts";

const FILE_BYTES = 256 * 1024;
const TURN_BYTES = 8 * 1024 * 1024;
interface Observation {
  hash: string;
  text?: string;
  stamp?: string;
  binary?: boolean;
}
interface EditEvidence {
  path: string;
  before?: Observation;
  after: Observation;
  uncertain?: WebGitReviewFile["statsUnavailable"];
}
interface PendingTurn {
  undo: {
    opaqueGeneration: number;
    sessionId: string;
    sessionPath: string;
    incomplete?: "unavailable";
  };
  sessionId: string;
  beforeEntryId: string | null;
  files: Map<string, EditEvidence>;
  bytes: number;
  incomplete: boolean;
  seq: number;
  epoch: number;
  mutations: FileMutationFact[];
}

async function fingerprint(path: string) {
  const info = await stat(path, { bigint: true });
  return fileStamp(info);
}
function absent(): Observation {
  return { hash: "absent", text: "" };
}
function observe(content: string | Buffer, turn: PendingTurn): Observation {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const binary = bytes.includes(0) || !isUtf8(bytes);
  const keep =
    !binary &&
    bytes.length <= FILE_BYTES &&
    turn.bytes + bytes.length <= TURN_BYTES;
  if (keep) turn.bytes += bytes.length;
  return {
    hash: createHash("sha256").update(bytes).digest("hex"),
    ...(binary ? { binary } : {}),
    ...(keep ? { text: bytes.toString("utf8") } : {}),
  };
}
function promptEntryId(manager: SessionManager, turn: PendingTurn) {
  if (manager.getSessionId() !== turn.sessionId) return undefined;
  const branch = manager.getBranch();
  const before =
    turn.beforeEntryId === null
      ? -1
      : branch.findIndex((entry) => entry.id === turn.beforeEntryId);
  if (turn.beforeEntryId !== null && before < 0) return undefined;
  return branch
    .slice(before + 1)
    .find((entry) => entry.type === "message" && entry.message.role === "user")
    ?.id;
}

function savedChanges(turn: PendingTurn, id: string): WebTurnChangesDetail {
  const files: WebGitReviewFile[] = [];
  for (const edit of turn.files.values()) {
    if (!edit.uncertain && edit.before?.hash === edit.after.hash) continue;
    const binary = edit.before?.binary || edit.after.binary;
    const reason =
      edit.uncertain ??
      (!edit.before
        ? "before_unavailable"
        : edit.before.text === undefined || edit.after.text === undefined
          ? "content_limit"
          : undefined);
    const diff =
      !reason && !binary
        ? generateUnifiedPatch(edit.path, edit.before!.text!, edit.after.text!)
        : "";
    files.push({
      path: edit.path,
      status: edit.before?.hash === "absent" ? "added" : "modified",
      diff,
      diffLoaded: true,
      diffTruncated: Boolean(reason),
      ...countGitDiffLines(diff),
      ...(binary ? { binary: true } : {}),
      ...(reason ? { statsUnavailable: reason } : {}),
    });
  }
  const record: WebTurnChangesDetail = {
    version: 2,
    ...(turn.mutations.length ? { mutations: turn.mutations } : {}),
    source: "file-tools",
    sessionId: turn.sessionId,
    promptEntryId: id,
    state:
      turn.incomplete || files.some((file) => file.diffTruncated)
        ? "partial"
        : "complete",
    fileCount: turn.incomplete ? null : files.length,
    files,
    additions: files.reduce((n, file) => n + file.additions, 0),
    deletions: files.reduce((n, file) => n + file.deletions, 0),
  };
  // Preview limits do not erase confirmed file identities or known line counts.
  // Track serialized bytes incrementally so large multi-file turns avoid O(N^2) JSON.stringify.
  let estimatedBytes = jsonByteLength(record);
  if (estimatedBytes > WEB_MAX_TURN_CHANGE_RECORD_BYTES && record.mutations) {
    delete record.mutations;
    estimatedBytes = jsonByteLength(record);
  }
  if (estimatedBytes > WEB_MAX_TURN_CHANGE_RECORD_BYTES) {
    for (let i = files.length - 1; i >= 0; i--) {
      const file = files[i]!;
      if (estimatedBytes <= WEB_MAX_TURN_CHANGE_RECORD_BYTES) {
        estimatedBytes = jsonByteLength(record);
        if (estimatedBytes <= WEB_MAX_TURN_CHANGE_RECORD_BYTES) break;
      }
      if (file.diff.length > 0) {
        const saved = Buffer.byteLength(JSON.stringify(file.diff), "utf8") - 2;
        file.diff = "";
        file.diffTruncated = true;
        record.state = "partial";
        estimatedBytes -= Math.max(0, saved);
      }
    }
    estimatedBytes = jsonByteLength(record);
    while (
      estimatedBytes > WEB_MAX_TURN_CHANGE_RECORD_BYTES &&
      files.length > 0
    ) {
      const removed = files.pop()!;
      record.fileCount = null;
      record.state = "partial";
      estimatedBytes -= jsonByteLength(removed) + 1;
      if (estimatedBytes <= WEB_MAX_TURN_CHANGE_RECORD_BYTES) {
        estimatedBytes = jsonByteLength(record);
      }
    }
  }
  record.additions = files.reduce((n, file) => n + file.additions, 0);
  record.deletions = files.reduce((n, file) => n + file.deletions, 0);
  return record;
}

/** Observe native local write operations inside Pi's admission and mutation queue. */
export function createTurnChangeRecorder(
  manager: SessionManager,
  cwd: string,
  options: {
    customShell?: () => boolean;
    finalFingerprint?: typeof fingerprint;
  } = {},
) {
  const journal = new UndoJournal(workspaceState(cwd));
  const identity = () => ({
    sessionId: manager.getSessionId(),
    sessionPath:
      manager.getSessionFile() ?? `current:${manager.getSessionId()}`,
  });
  let pending: PendingTurn | undefined;
  const settle = () => {
    const turn = pending;
    pending = undefined;
    if (!turn || turn.epoch !== journal.epoch) return;
    let id: string | undefined;
    try {
      if (turn.undo.sessionPath !== identity().sessionPath) return;
      id = promptEntryId(manager, turn);
      if (!id) return;
      manager.appendCustomEntry(WEB_TURN_CHANGES_ENTRY, savedChanges(turn, id));
    } catch {
      /* Optional UI evidence must never change the native turn outcome. */
    } finally {
      if (turn.incomplete) turn.undo.incomplete = "unavailable";
      journal.settle(turn.undo, id);
    }
  };
  const extension: InlineExtension = {
    name: "openpi-web-turn-changes",
    hidden: true,
    factory(pi) {
      pi.on("message_start", (event) => {
        if (event.message.role !== "user") return;
        settle();
        pending = {
          epoch: journal.epoch,
          undo: { ...identity(), opaqueGeneration: journal.opaqueGeneration },
          sessionId: manager.getSessionId(),
          beforeEntryId: manager.getLeafId(),
          files: new Map(),
          bytes: 0,
          incomplete: false,
          seq: 0,
          mutations: [],
        };
      });
      // Pi captures shell settings when constructing the native tool.
      // A prefix, custom shell or overridden bash can change the command.
      const initialPlainShell = !options.customShell?.();
      const observational = (command: unknown) =>
        initialPlainShell &&
        !options.customShell?.() &&
        planBashDecision(command).allowed;
      pi.on("user_bash", (event) => {
        if (!observational(event.command)) journal.opaque();
      });
      pi.on("tool_call", (event) => {
        if (
          ["edit", "write"].includes(event.toolName) ||
          PLAN_SAFE_TOOLS.has(event.toolName)
        )
          return;
        if (
          event.toolName === "bash" &&
          observational(event.input?.command) &&
          pi.getAllTools().find((tool) => tool.name === "bash")?.sourceInfo
            .source === "builtin"
        )
          return;
        if (
          event.toolName === "agent" &&
          ["list", "wait", "status", "check"].includes(String(event.input?.op))
        )
          return;
        journal.opaque();
      });
      pi.on("tool_result", (event) => {
        if (pending && ["write", "edit"].includes(event.toolName))
          journal.terminal(
            pending.undo,
            event.toolCallId,
            event.isError ? "failed_after_write" : "completed",
          );
      });
      pi.on("agent_settled", settle);
      pi.on("session_tree", () => {
        journal.clear();
        pending = undefined;
      });
      pi.on("session_shutdown", () => {
        journal.clear();
        pending = undefined;
      });
    },
  };

  function operations(
    turn: PendingTurn | undefined,
    toolCallId: string,
    onWrite?: (evidence: EditEvidence) => void,
  ) {
    const current = () =>
      turn &&
      pending === turn &&
      turn.epoch === journal.epoch &&
      manager.getSessionId() === turn.sessionId;
    let readObservation: Observation | undefined;
    return {
      access: (path: string) => access(path, constants.R_OK | constants.W_OK),
      mkdir: async (path: string) => {
        await mkdir(path, { recursive: true });
      },
      readFile: async (path: string) => {
        // This read is requested by the native edit tool, never added to write.
        const before = await fingerprint(path).catch(() => undefined);
        const bytes = await readFile(path);
        if (turn && current()) {
          try {
            readObservation = observe(bytes, turn);
            const after = await fingerprint(path).catch(() => undefined);
            if (current() && before === after) readObservation.stamp = after;
          } catch {
            turn.incomplete = true;
          }
        }
        return bytes;
      },
      writeFile: async (path: string, content: string) => {
        if (!turn) return writeFile(path, content, "utf8");
        const stamp = await fingerprint(path).catch(() => undefined);
        const canonical = await realpath(path)
          .catch(async () =>
            join(await realpath(dirname(path)), basename(path)),
          )
          .catch(() => path);
        const previous = turn.files.get(canonical);
        let before =
          readObservation ??
          (stamp && stamp === previous?.after.stamp
            ? previous.after
            : undefined);
        let uncertain: EditEvidence["uncertain"] =
          readObservation && (!stamp || readObservation.stamp !== stamp)
            ? "concurrent_change"
            : undefined;
        // Exclusive creation proves absence without reading an unauthorized old file.
        let created = false;
        let writtenStamp: string | undefined;
        try {
          if (!stamp) {
            const handle = await open(path, "wx").catch(
              (error: NodeJS.ErrnoException) => {
                if (error.code === "EEXIST") return undefined;
                throw error;
              },
            );
            if (handle) {
              try {
                await handle.writeFile(content, "utf8");
                writtenStamp = await handle
                  .stat({ bigint: true })
                  .then(fileStamp, () => undefined);
                created = true;
                before = absent();
              } finally {
                await handle.close();
              }
            }
          }
          if (!created) {
            const handle = await open(path, "w");
            try {
              await handle.writeFile(content, "utf8");
              writtenStamp = await handle
                .stat({ bigint: true })
                .then(fileStamp, () => undefined);
            } finally {
              await handle.close();
            }
          }
        } catch (error) {
          // An I/O failure can leave partial bytes behind; do not claim a complete inventory.
          if (current()) {
            turn.incomplete = true;
            journal.opaque();
          }
          throw error;
        }
        // Record completed writes even if Pi observes cancellation immediately after this await.
        if (!current()) return;
        try {
          const seq = ++turn.seq;
          const at = Date.now();
          const after = observe(content, turn);
          after.stamp = await (options.finalFingerprint ?? fingerprint)(
            path,
          ).catch(() => undefined);
          if (!current()) return;
          if (
            writtenStamp !== after.stamp ||
            (!created &&
              before &&
              (!before.stamp ||
                !writtenStamp ||
                !sameFile(before.stamp, writtenStamp)))
          )
            uncertain = "concurrent_change";
          const root = await realpath(cwd).catch(() => cwd);
          if (!current()) return;
          const displayPath =
            relative(root, canonical).split(sep).join("/") ||
            basename(canonical);
          if (displayPath.length > 2_000) {
            turn.incomplete = true;
            return;
          }
          const latest = turn.files.get(canonical);
          if (!latest && turn.files.size >= WEB_MAX_TURN_CHANGE_FILES) {
            turn.incomplete = true;
            return;
          }
          if (
            latest !== previous ||
            (latest &&
              (!before ||
                latest.after.hash !== before.hash ||
                latest.after.stamp !== before.stamp))
          )
            uncertain = "concurrent_change";
          const resolvedInput = resolve(cwd, path);
          const inputRoot =
            resolvedInput === root || resolvedInput.startsWith(root + sep)
              ? root
              : cwd;
          const unsafe =
            !undoPath(displayPath) ||
            resolve(root, relative(inputRoot, resolvedInput)) !== canonical;
          try {
            journal.record(
              {
                turn: turn.undo,
                path: displayPath,
                toolCallId,
                mutationSeq: seq,
              },
              before,
              after,
              unsafe
                ? "unsafe_path"
                : uncertain || !after.stamp
                  ? "concurrent_change"
                  : undefined,
            );
          } catch {
            turn.undo.incomplete = "unavailable";
          }
          turn.files.set(canonical, {
            path: displayPath,
            before: latest ? latest.before : before,
            after,
            uncertain: latest?.uncertain ?? uncertain,
          });
          if (turn.mutations.length < WEB_MAX_TURN_CHANGE_FILES) {
            turn.mutations.push({
              toolCallId,
              path: displayPath,
              seq,
              at,
              afterHash: after.hash,
              ...(uncertain || !after.stamp || after.text === undefined
                ? { uncertain: true as const }
                : {}),
            });
            turn.mutations.sort((a, b) => a.seq - b.seq);
          } else turn.incomplete = true;
          onWrite?.({ path: displayPath, before, after, uncertain });
        } catch {
          turn.incomplete = true;
        }
      },
    };
  }
  function execute<T>(
    id: string,
    signal: AbortSignal | undefined,
    operation: () => Promise<T>,
  ) {
    const turn = pending;
    const grant = captureUndoAuthority(manager);
    return withWorkspaceWrite(cwd, async () => {
      if (grant && !grant.current()) throw Error("Write authority revoked");
      if (turn !== pending || (turn && turn.epoch !== journal.epoch))
        throw Error("Session changed");
      try {
        return await operation();
      } catch (error) {
        if (turn && pending === turn && turn.epoch === journal.epoch)
          journal.terminal(
            turn.undo,
            id,
            signal?.aborted ? "cancelled_after_write" : "failed_after_write",
          );
        throw error;
      }
    });
  }
  const nativeEdit = createEditToolDefinition(cwd);
  const editTool = defineTool({
    ...nativeEdit,
    execute: (...args: Parameters<typeof nativeEdit.execute>) =>
      execute(args[0], args[2], () =>
        createEditToolDefinition(cwd, {
          operations: operations(pending, args[0]),
        }).execute(...args),
      ),
  });
  const nativeWrite = createEvidenceWriteTool(cwd);
  const writeTool = {
    ...nativeWrite,
    execute: async (...args: Parameters<typeof nativeWrite.execute>) => {
      let write: EditEvidence | undefined;
      const result = await execute(args[0], args[2], () =>
        createEvidenceWriteTool(cwd, {
          operations: operations(pending, args[0], (evidence) => {
            write = evidence;
          }),
        }).execute(...args),
      );
      if (
        !write ||
        write.uncertain ||
        write.before?.binary ||
        write.after.binary ||
        write.before?.text === undefined ||
        write.after.text === undefined
      )
        return result;
      try {
        return {
          ...result,
          details: {
            diff:
              write.before.text === write.after.text
                ? ""
                : generateUnifiedPatch(
                    write.path,
                    write.before.text,
                    write.after.text,
                  ),
            change:
              write.before.hash === "absent"
                ? ("created" as const)
                : write.before.hash === write.after.hash
                  ? ("unchanged" as const)
                  : ("overwritten" as const),
          },
        };
      } catch {
        // A successful native operation stays successful when optional evidence fails.
        return result;
      }
    },
  };
  function currentTurn() {
    const turn = pending;
    if (!turn) return;
    const prompt = promptEntryId(manager, turn);
    if (prompt)
      return {
        prompt,
        sessionId: turn.sessionId,
        mutations: turn.mutations,
        next: () => ++turn.seq,
      };
  }
  return { journal, extension, editTool, writeTool, currentTurn };
}
