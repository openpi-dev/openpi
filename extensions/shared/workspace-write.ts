import { realpathSync, statSync, type BigIntStats } from "node:fs";
import { mkdir, rmdir } from "node:fs/promises";

export function pinRoot(cwd: string) {
  try {
    const root = realpathSync.native(cwd);
    const stat = statSync(root, { bigint: true });
    if (stat.isDirectory()) return { root, key: inode(stat) };
  } catch {
    /* The session may outlive its directory. */
  }
}
export const inode = (s: BigIntStats) => [s.dev, s.ino].join(":");
interface WorkspaceState {
  tail?: Promise<void>;
  opaqueGeneration: number;
}
const slot = Symbol.for("@tt-a1i/openpi/workspace-writes/v1");
const installed: unknown = Reflect.get(globalThis, slot);
if (installed !== undefined && !(installed instanceof Map))
  throw Error("Incompatible workspace lock");
const workspaces: Map<string, WorkspaceState> = installed ?? new Map();
if (!installed) Object.defineProperty(globalThis, slot, { value: workspaces });

export function cooperatingWorkspace(cwd: string) {
  if (!cwd || !workspaces.size) return;
  const pinned = pinRoot(cwd);
  if (pinned) return workspaces.get(pinned.key);
}
export function workspaceState(cwd: string) {
  const key = pinRoot(cwd)?.key ?? cwd;
  let state = workspaces.get(key);
  if (!state) workspaces.set(key, (state = { opaqueGeneration: 0 }));
  return state;
}

// Serialize participating Web writers, including aliases and separate runtime
// instances. The exclusive POSIX directory also excludes other cooperating
// local processes. A crashed owner's lock requires manual recovery, never TTL.
export async function withWorkspaceWrite<T>(
  cwd: string,
  work: () => Promise<T>,
) {
  const pinned = pinRoot(cwd);
  if (!pinned) throw Error("Workspace unavailable");
  const state = workspaceState(cwd);
  const previous = state.tail;
  let release!: () => void;
  const tail = (state.tail = new Promise<void>((resolve) => {
    release = resolve;
  }));
  const lock = "/tmp/openpi-workspace-" + pinned.key;
  try {
    await previous;
    if (process.platform !== "win32") await mkdir(lock, { mode: 0o700 });
    try {
      if (pinRoot(cwd)?.key !== pinned.key) throw Error("Workspace changed");
      return await work();
    } finally {
      if (process.platform !== "win32") await rmdir(lock);
    }
  } finally {
    if (state.tail === tail) delete state.tail;
    release();
  }
}
