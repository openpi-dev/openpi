import {
  inode,
  pinRoot,
  withWorkspaceWrite,
} from "../../extensions/shared/workspace-write.ts";
export {
  workspaceState,
  withWorkspaceWrite,
} from "../../extensions/shared/workspace-write.ts";
import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, rename, unlink, link } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  undoPath,
  type UndoReason,
  type UndoOutcome,
} from "../protocol/turn-undo.ts";
import { MAX_TEXT_BYTES } from "../shared/line-edits.ts";

export const hashBytes = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
export interface Observed {
  bytes: Buffer;
  identity: string;
}
export type Observe = (
  path: string,
  expected?: string,
  exact?: boolean,
  authorized?: () => boolean,
) => Promise<Observed | UndoReason>;
export interface ConditionalOperation {
  path: string;
  identity: string;
  currentHash: string;
  bytes: Buffer | null;
  creationIdentity?: string;
}
export interface Publication {
  outcome: UndoOutcome;
  targets: Map<string, UndoOutcome>;
  restored: Map<string, string>;
}
export interface ConditionalUndoPublisher {
  batch: boolean;
  apply(
    operations: readonly ConditionalOperation[],
    authorized: () => boolean,
  ):
    | Promise<Publication>
    | "completed"
    | "concurrent_change"
    | "authority_revoked"
    | "unknown";
}

export const fileStamp = (s: BigIntStats) =>
  [inode(s), s.mode, s.nlink, s.uid, s.gid, s.size, s.mtimeNs, s.ctimeNs].join(
    ":",
  );
export const sameFile = (a: string, b: string) =>
  a.split(":").slice(0, -3).join(":") === b.split(":").slice(0, -3).join(":");
const stat = (path: string) => lstat(path, { bigint: true });
type Root = NonNullable<ReturnType<typeof pinRoot>>;
function guard(authorized: () => boolean) {
  if (!authorized()) throw Error("authority_revoked");
}
async function parents(root: Root, path: string, authorized: () => boolean) {
  let dir = root.root;
  const ids = [];
  for (const part of ["", ...path.split("/").slice(0, -1)]) {
    dir = join(dir, part);
    const s = await stat(dir);
    guard(authorized);
    if (!s.isDirectory() || (!part && inode(s) !== root.key))
      throw Error("unsafe_path");
    ids.push(inode(s));
  }
  return ids.join("/");
}
const always = () => true;
function observer(root: Root): Observe {
  return async (path, expected, exact, authorized = always) => {
    if (!undoPath(path)) return "unsafe_path";
    const file = join(root.root, path);
    try {
      guard(authorized);
      const prefix = await parents(root, path, authorized);
      guard(authorized);
      const before = await stat(file).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
      });
      guard(authorized);
      if (!before) return "missing";
      if (
        !before.isFile() ||
        before.nlink !== 1n ||
        (await realpath(file)) !== file
      )
        return "unsafe_path";
      guard(authorized);
      const stamp = fileStamp(before);
      const identity = prefix + "/" + stamp;
      // Journal evidence binds the leaf; a preview additionally pins every parent.
      const compare = expected?.includes("/") ? identity : stamp;
      if (
        expected &&
        !(exact ? compare === expected : sameFile(compare, expected))
      )
        return "concurrent_change";
      if (before.size > BigInt(MAX_TEXT_BYTES)) return "content_limit";
      const handle = await open(
        file,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      );
      try {
        guard(authorized);
        if (fileStamp(await handle.stat({ bigint: true })) !== stamp)
          return "concurrent_change";
        guard(authorized);
        const bytes = Buffer.alloc(Number(before.size));
        const read = await handle.read(bytes, 0, bytes.length, 0);
        guard(authorized);
        if (
          read.bytesRead !== bytes.length ||
          fileStamp(await handle.stat({ bigint: true })) !== stamp
        )
          return "concurrent_change";
        guard(authorized);
        if (prefix !== (await parents(root, path, authorized)))
          return "concurrent_change";
        guard(authorized);
        if (fileStamp(await stat(file)) !== stamp) return "concurrent_change";
        guard(authorized);
        if (bytes.includes(0) || !isUtf8(bytes)) return "binary";
        return { bytes, identity };
      } finally {
        await handle.close();
        guard(authorized);
      }
    } catch {
      return authorized() ? "unsafe_path" : "authority_revoked";
    }
  };
}
export function workspaceObserver(cwd: string): Observe {
  const root = pinRoot(cwd);
  return root ? observer(root) : async () => "unsafe_path";
}

const run = promisify(execFile);
async function plainMetadata(file: string) {
  // Node has no ACL/xattr API. Refuse nontrivial metadata or a missing probe.
  if (process.platform === "darwin") {
    const { stdout } = await run("/bin/ls", ["-lde@", file]);
    // macOS automatically stamps new files with its protected process
    // provenance attribute. Reject ACLs and every user-managed attribute.
    return (
      !stdout.slice(0, 11).includes("+") &&
      stdout
        .trimEnd()
        .split("\n")
        .slice(1)
        .every((line) => /^\s+com\.apple\.provenance\s+\d+$/u.test(line))
    );
  }
  if (process.platform !== "linux") return false;
  const { stdout } = await run("/usr/bin/python3", [
    "-I",
    "-c",
    "import os,sys; print(len(os.listxattr(sys.argv[1],follow_symlinks=False)))",
    file,
  ]);
  return stdout.trim() === "0";
}
interface Stage {
  path: string;
  identity: string;
  hash: string;
}
interface Target {
  op: ConditionalOperation;
  original: Observed;
  replacement?: Stage;
  recovery?: Stage;
  output?: Stage;
  moved?: boolean;
}

// Atomicity is per directory entry only. Independent editors can race even
// the last lstat/rename or unlink, including by substituting a parent (Node
// lacks renameat and compare-and-swap). Verify both sides and fail closed
// on interference. Recovery never overwrites a known subsequent save.
export function workspaceUndoPublisher(
  cwd: string,
  afterPublish?: (path: string) => Promise<void>,
) {
  const root = pinRoot(cwd);
  return {
    batch: true,
    async apply(
      operations: readonly ConditionalOperation[],
      authorized: () => boolean,
    ): Promise<Publication> {
      const targets = new Map(
        operations.map((o) => [o.path, "unchanged" as UndoOutcome]),
      );
      const restored = new Map<string, string>();
      const result = (outcome: UndoOutcome) => ({ outcome, targets, restored });
      if (
        !root ||
        process.platform === "win32" ||
        !operations.length ||
        targets.size !== operations.length
      )
        return result("concurrent_change");
      const read = observer(root);
      const absolute = (path: string) => join(root.root, path);
      const temporary = (path: string) =>
        join(dirname(path), ".openpi-undo-" + randomUUID());
      const batch: Target[] = [];
      const temps = new Map<
        string,
        { owner: string; prefix: string; stamp?: string }
      >();
      const check = () => guard(authorized);
      async function verify(stage: Stage, auth = authorized) {
        const image = await read(stage.path, stage.identity, true, auth);
        guard(auth);
        if (typeof image === "string" || hashBytes(image.bytes) !== stage.hash)
          throw Error("changed");
        return image;
      }
      async function directory(target: Target, auth = authorized) {
        const prefix = await parents(root!, target.op.path, auth);
        guard(auth);
        if (prefix !== dirname(target.op.identity))
          throw Error("directory changed");
        return prefix;
      }
      async function syncDir(target: Target, auth = authorized) {
        await directory(target, auth);
        guard(auth);
        const dir = await open(
          dirname(absolute(target.op.path)),
          constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
        try {
          guard(auth);
          await dir.sync();
          guard(auth);
        } finally {
          await dir.close();
          guard(auth);
        }
      }
      async function stage(
        target: Target,
        bytes: Buffer,
        original: BigIntStats,
      ) {
        const path = temporary(target.op.path);
        const prefix = await directory(target);
        check();
        const fd = await open(
          absolute(path),
          constants.O_CREAT |
            constants.O_EXCL |
            constants.O_WRONLY |
            constants.O_NOFOLLOW,
          0o600,
        );
        let identity: string;
        try {
          // Take ownership of the empty temp for cleanup even on revocation.
          const revoked = !authorized();
          const initial = await fd.stat({ bigint: true });
          temps.set(path, { owner: inode(initial), prefix });
          if (revoked) throw Error("authority_revoked");
          check();
          if (
            initial.uid !== original.uid ||
            initial.gid !== original.gid ||
            initial.nlink !== 1n
          )
            throw Error("ownership");
          await fd.writeFile(bytes);
          check();
          await fd.chmod(Number(original.mode & 0o777n));
          check();
          await fd.sync();
          check();
          const s = await fd.stat({ bigint: true });
          check();
          if (s.mode !== original.mode) throw Error("mode");
          temps.get(path)!.stamp = fileStamp(s);
          identity = prefix + "/" + fileStamp(s);
        } finally {
          await fd.close();
          check();
        }
        const staged = { path, identity, hash: hashBytes(bytes) };
        if (!(await plainMetadata(absolute(path)))) throw Error("metadata");
        check();
        await verify(staged);
        check();
        return staged;
      }
      async function moved(source: Stage, path: string, auth = authorized) {
        const image = await read(path, source.identity, false, auth);
        guard(auth);
        // Rename can change ctime, but cannot change mtime or the inode.
        if (
          typeof image === "string" ||
          image.identity.slice(0, image.identity.lastIndexOf(":")) !==
            source.identity.slice(0, source.identity.lastIndexOf(":")) ||
          hashBytes(image.bytes) !== source.hash
        )
          throw Error("changed");
        return { path, identity: image.identity, hash: source.hash };
      }
      async function remove(path: string) {
        const owner = temps.get(path);
        if (!owner) return;
        if ((await parents(root!, path, always)) !== owner.prefix)
          throw Error("changed");
        const s = await stat(absolute(path));
        if (
          inode(s) !== owner.owner ||
          (owner.stamp && fileStamp(s) !== owner.stamp) ||
          !s.isFile()
        )
          throw Error("changed");
        await unlink(absolute(path));
        temps.delete(path);
      }
      let acquired = false;
      return withWorkspaceWrite(cwd, async () => {
        acquired = true;
        let active: Target | undefined;
        let preparing: string | undefined;
        let outcome: UndoOutcome = "completed";
        let committed = false;
        try {
          check();
          if (pinRoot(cwd)?.key !== root.key) throw Error("workspace changed");
          for (const op of operations) {
            preparing = op.path;
            if (!op.bytes && op.creationIdentity !== op.identity)
              throw Error("unowned");
            const original = await verify({ ...op, hash: op.currentHash });
            check();
            batch.push({ op, original });
          }
          for (const target of batch) {
            const { op, original } = target;
            preparing = op.path;
            if (!op.bytes) continue;
            const s = await stat(absolute(op.path));
            check();
            if (s.mode & 0o7000n || !(await plainMetadata(absolute(op.path))))
              throw Error("metadata");
            check();
            target.replacement = await stage(target, op.bytes, s);
            check();
            target.recovery = await stage(target, original.bytes, s);
            check();
          }
          for (const target of batch) {
            active = target;
            const { op, replacement } = target;
            const original = {
              path: op.path,
              identity: op.identity,
              hash: op.currentHash,
            };
            const destination = replacement ? op.path : temporary(op.path);
            if (replacement) {
              await verify(replacement);
              check();
            }
            await verify(original);
            check();
            await rename(
              absolute(replacement?.path ?? op.path),
              absolute(destination),
            );
            target.moved = true;
            if (replacement) temps.delete(replacement.path);
            // Even if revoked during rename, identify our output for compensation.
            const revoked = !authorized();
            target.output = await moved(
              replacement ?? original,
              destination,
              always,
            );
            if (revoked) throw Error("authority_revoked");
            check();
            await syncDir(target);
            check();
            targets.set(op.path, "completed");
            if (afterPublish) {
              await afterPublish(op.path);
              check();
            }
          }
          for (const target of batch) {
            active = target;
            await verify(target.output!);
            check();
            if (!target.replacement) {
              // Never read the contents of a newly recreated file.
              const present = await stat(absolute(target.op.path)).catch(
                (error: NodeJS.ErrnoException) => {
                  if (error.code !== "ENOENT") throw error;
                },
              );
              check();
              if (present) throw Error("recreated");
              await directory(target);
              check();
            }
          }
          committed = true;
          for (const target of batch) {
            if (target.replacement) continue;
            await verify(target.output!);
            check();
            await unlink(absolute(target.output!.path));
            check();
            await syncDir(target);
            check();
          }
        } catch {
          outcome = authorized() ? "concurrent_change" : "authority_revoked";
          if (!active && preparing) targets.set(preparing, outcome);
          if (active && !active.moved) targets.set(active.op.path, outcome);
          if (committed) outcome = "unknown";
          else {
            // Compensation and reconciliation must run even after revocation.
            for (const target of batch.slice().reverse()) {
              if (!target.moved) continue;
              const { op, output, recovery } = target;
              try {
                if (!output) throw Error("unverified");
                await directory(target, always);
                if (recovery) {
                  await verify(recovery, always);
                  await verify(output, always);
                  await rename(absolute(recovery.path), absolute(op.path));
                  temps.delete(recovery.path);
                  restored.set(
                    op.path,
                    (await moved(recovery, op.path, always)).identity,
                  );
                } else {
                  await verify(output, always);
                  // link is exclusive: never replace a newly recreated path.
                  await link(absolute(output.path), absolute(op.path));
                  await unlink(absolute(output.path));
                  restored.set(
                    op.path,
                    (await moved(output, op.path, always)).identity,
                  );
                }
                await syncDir(target, always);
                targets.set(op.path, "rolled_back");
                if (outcome !== "rollback_refused") outcome = "rolled_back";
              } catch {
                if (recovery) temps.delete(recovery.path); // retain for operator recovery
                targets.set(op.path, "rollback_refused");
                outcome = "rollback_refused";
              }
            }
          }
        } finally {
          for (const path of temps.keys()) {
            try {
              await remove(path);
            } catch {
              outcome = "unknown";
            }
          }
        }
        return result(outcome);
      }).catch(() => result(acquired ? "unknown" : "unchanged"));
    },
  } satisfies ConditionalUndoPublisher;
}
