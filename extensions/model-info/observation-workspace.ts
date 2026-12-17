import { createHash } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isBoundChildSessionManager } from "../shared/child-identity.ts";

export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export function authorized(ctx: ExtensionContext) {
  return (
    !!ctx?.cwd &&
    typeof ctx.sessionManager?.getSessionId === "function" &&
    !isBoundChildSessionManager(ctx.sessionManager) &&
    ctx.isProjectTrusted?.() === true
  );
}

// Unknown coverage aborts the candidate transaction, never an empty result.
export function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unknown observation coverage");
}

const sensitive =
  /^(?:\.env|\.git$|\.ssh$|\.aws$|\.azure$|\.gnupg$|\.kube$|\.docker$|\.gcloud$|\.yarnrc|\.gitconfig$|\.htpasswd$|\.vault|\.terraform$|\.auth|.*api[-_]?key|\.config$|\.netrc$|\.npmrc$|\.pypirc$|\.pi$|id_(?:rsa|dsa|ed25519|ecdsa)|.*(?:credential|secret|private[-_]?key|password|token|auth\.json|\.pem$|\.key$|\.p12$|\.pfx$|\.jks$|\.kdbx$))/i;
export function relativeName(cwd: string, raw: unknown) {
  requireEvidence(
    typeof raw === "string" &&
      raw.length > 0 &&
      !raw.startsWith("~") &&
      !raw.startsWith("@") &&
      (process.platform === "win32" || !raw.includes("\\")) &&
      !raw.split(/[\\/]/).includes(".."),
  );
  const name = path
    .relative(cwd, path.resolve(cwd, raw))
    .split(path.sep)
    .join("/");
  requireEvidence(
    name.length <= 512 &&
      (process.platform !== "win32" || !/[:]|[. ](?:\/|$)/.test(name)) &&
      name !== ".." &&
      !name.startsWith("../") &&
      !path.isAbsolute(name) &&
      !name.split("/").some((part) => sensitive.test(part)),
  );
  return name;
}
export const within = (scope: string, name: string) =>
  !scope || name.startsWith(scope + "/");
type Scan = { scope: string; kind: "find" | "grep"; explicitGlob: boolean };
export class IncompleteQuery extends Error {}

// Match each component separately. A star cannot cross a slash. Retry only
// the last star, avoiding regex backtracking on repository-controlled rules.
function component(pattern: string, name: string) {
  let i = 0,
    j = 0,
    star = -1,
    retry = 0;
  while (j < name.length) {
    if (pattern[i] === "*") {
      star = ++i;
      retry = j;
      continue;
    }
    const end = pattern[i] === "[" ? pattern.indexOf("]", i) : i;
    if (
      end === i
        ? pattern[i] === name[j]
        : pattern.slice(i + 1, end).includes(name[j])
    ) {
      i = end + 1;
      j++;
      continue;
    }
    if (star < 0) return false;
    i = star;
    j = ++retry;
  }
  return i === pattern.length || pattern.slice(i) === "*";
}

const maxFile = 128 * 1024;
const stamp = (s: fs.BigIntStats) =>
  [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
export type ScopeManifest = {
  scope: string;
  files: Map<string, string>;
  dirs: Set<string>;
  ignoreRevision: string;
};
export function fits(manifests: Iterable<ScopeManifest>) {
  const scopes = new Set<string>(),
    files = new Set<string>(),
    dirs = new Set<string>();
  for (const m of manifests) {
    scopes.add(m.scope);
    for (const name of m.files.keys()) files.add(name);
    for (const dir of m.dirs) dirs.add(dir);
  }
  return scopes.size <= 4 && files.size <= 512 && dirs.size <= 64;
}

// One short-lived read cache per transaction. Never retain file text in the registry.
export function workspace(ctx: ExtensionContext, canRead: boolean) {
  requireEvidence(authorized(ctx));
  requireEvidence(!fs.lstatSync(ctx.cwd).isSymbolicLink());
  const root = fs.realpathSync.native(ctx.cwd);
  const rootStat = fs.lstatSync(root, { bigint: true });
  const identity = [root, rootStat.dev, rootStat.ino].join(":");
  const deadline = performance.now() + 50;
  const cache = new Map<
    string,
    { text: string; digest: string; version: string }
  >();
  const manifests = new Map<string, ScopeManifest>();
  const changed = new Set<string>();
  let remaining = 512 * 1024;
  function check() {
    requireEvidence(performance.now() < deadline);
  }
  function stat(name: string) {
    check();
    let current = root;
    let s = fs.lstatSync(root, { bigint: true });
    requireEvidence(
      s.isDirectory() && s.dev === rootStat.dev && s.ino === rootStat.ino,
    );
    for (const part of name ? name.split("/") : []) {
      requireEvidence(
        part &&
          part !== ".." &&
          part !== "." &&
          !sensitive.test(part) &&
          s.isDirectory(),
      );
      current = path.join(current, part);
      const next = fs.lstatSync(current, {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (!next) return undefined;
      requireEvidence(
        next.isDirectory() || (next.isFile() && next.nlink === 1n),
      );
      s = next;
    }
    return s;
  }
  function open(name: string, directory = false) {
    const mode = directory ? fs.constants.O_DIRECTORY : 0;
    const flags =
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW;
    // Darwin's O_NOFOLLOW_ANY is not exposed by Node. On Linux walk pinned directories.
    if (process.platform === "darwin")
      return fs.openSync(
        path.join(root, name),
        mode | fs.constants.O_NONBLOCK | 0x20000000,
      );
    // Windows has no O_NOFOLLOW. Require a canonical path and verify the
    // descriptor identity against the non-link lstat before reading any byte.
    if (process.platform === "win32") {
      const file = path.join(root, name);
      requireEvidence(fs.realpathSync.native(file) === file);
      return fs.openSync(file, fs.constants.O_RDONLY);
    }
    requireEvidence(process.platform === "linux");
    let fd = fs.openSync(root, flags | fs.constants.O_DIRECTORY);
    try {
      if (!name) return fs.openSync(`/proc/self/fd/${fd}/.`, flags | mode);
      const parts = name.split("/");
      for (const part of parts.slice(0, -1)) {
        const next = fs.openSync(
          `/proc/self/fd/${fd}/${part}`,
          flags | fs.constants.O_DIRECTORY,
        );
        fs.closeSync(fd);
        fd = next;
      }
      return fs.openSync(`/proc/self/fd/${fd}/${parts.at(-1)}`, flags | mode);
    } finally {
      fs.closeSync(fd);
    }
  }
  function read(name: string, expected?: string) {
    check();
    const hit = cache.get(name);
    if (hit) {
      requireEvidence(!expected || expected === hit.version);
      return hit;
    }
    const before = stat(name);
    if (!before) {
      requireEvidence(!expected);
      return undefined;
    }
    requireEvidence(
      before.isFile() && before.size <= maxFile && before.size <= remaining,
    );
    const version = stamp(before);
    requireEvidence(!expected || expected === version);
    const fd = open(name);
    try {
      const actual = fs.fstatSync(fd, { bigint: true });
      requireEvidence(
        actual.isFile() && actual.nlink === 1n && stamp(actual) === version,
      );
      requireEvidence(
        fs.realpathSync.native(path.join(root, name)) === path.join(root, name),
      );
      const bytes = Buffer.alloc(Number(actual.size));
      remaining -= bytes.length;
      requireEvidence(
        fs.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length &&
          stamp(fs.fstatSync(fd, { bigint: true })) === version,
      );
      const after = stat(name);
      requireEvidence(after && stamp(after) === version);
      const text = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes);
      requireEvidence(
        !/[\x00-\x08\x0e-\x1f]/.test(text) &&
          !text.split("\n").some((line) => line.length > 65536),
      );
      const file = { text, digest: digest(text), version };
      cache.set(name, file);
      return file;
    } finally {
      fs.closeSync(fd);
    }
  }

  function ignorePolicy({ scope, kind, explicitGlob }: Scan) {
    const rules: string[] = [];
    const controls = new Map<string, string | undefined>();
    const excluded: {
      base: string;
      parts: string[];
      anchored: boolean;
      directory: boolean;
      negate: boolean;
      priority: number;
    }[] = [];
    const git = (dir: string) =>
      fs.lstatSync(path.join(root, dir, ".git"), { throwIfNoEntry: false });
    const inGit = !!git("");
    const sources = [
      ...(inGit || kind === "find" ? [".gitignore"] : []),
      ".ignore",
      kind === "grep" ? ".rgignore" : ".fdignore",
    ];
    function loadRules(dir: string) {
      // Nested repositories change ancestry and ignore precedence.
      requireEvidence(!dir || !git(dir));
      const base = dir ? dir + "/" : "";
      for (const [priority, file] of sources.entries()) {
        const name = base + file;
        // A metadata-only find cannot prove rules by opening control files.
        // Refuse that scope if policy would require reading one.
        if (kind === "find" && !canRead) {
          requireEvidence(!stat(name));
          controls.set(name, undefined);
          continue;
        }
        const data = read(name);
        controls.set(name, data?.version);
        if (!data) continue;
        rules.push(JSON.stringify([name, data.digest]));
        for (const line of data.text.split(/\r?\n/)) {
          if (!line || line.startsWith("#")) continue;
          const negate = line.startsWith("!");
          const directory = line.endsWith("/");
          const rule = line.slice(negate ? 1 : 0, directory ? -1 : undefined);
          const parts = rule.replace(/^\//, "").split("/");
          requireEvidence(
            line.length <= 256 &&
              excluded.length < 128 &&
              !rule.includes("**") &&
              parts.every((part) =>
                /^(?:[\w.*-]|\[[a-zA-Z0-9_]+\])+$/.test(part),
              ),
          );
          excluded.push({
            base,
            parts,
            anchored: rule.includes("/"),
            directory,
            negate,
            priority,
          });
        }
      }
    }
    function ignored(name: string, directory: boolean) {
      if (!directory && explicitGlob) return false;
      let priority = -1,
        ignore = false;
      for (const rule of excluded) {
        if (
          rule.priority < priority ||
          !name.startsWith(rule.base) ||
          (rule.directory && !directory)
        )
          continue;
        const parts = rule.anchored
          ? name.slice(rule.base.length).split("/")
          : [path.basename(name)];
        if (
          parts.length === rule.parts.length &&
          parts.every((part, i) => component(rule.parts[i], part))
        ) {
          priority = rule.priority;
          ignore = !rule.negate;
        }
      }
      return ignore;
    }
    let ancestor = "";
    for (const part of scope ? scope.split("/") : []) {
      requireEvidence(controls.size < 64 * sources.length);
      loadRules(ancestor);
      ancestor = ancestor ? ancestor + "/" + part : part;
      requireEvidence(!ignored(ancestor, true));
    }
    function revision() {
      for (const [name, version] of controls) {
        const current = stat(name);
        requireEvidence((current ? stamp(current) : undefined) === version);
      }
      return digest(JSON.stringify([inGit, rules.sort()]));
    }
    return { loadRules, ignored, revision };
  }

  function openDirectory(dir: string, expected: fs.BigIntStats) {
    requireEvidence(
      process.platform === "linux" || process.platform === "darwin",
    );
    const fd = open(dir, true);
    try {
      const pinned = fs.fstatSync(fd, { bigint: true });
      requireEvidence(
        pinned.isDirectory() && stamp(pinned) === stamp(expected),
      );
      // Node has no fdopendir. Keep the inode pinned while opening via procfs
      // or Darwin volfs. Unsupported filesystems must fail closed, never fall
      // back to enumerating a replaceable workspace pathname.
      const alias =
        process.platform === "linux"
          ? `/proc/self/fd/${fd}`
          : `/.vol/${pinned.dev}/${pinned.ino}`;
      requireEvidence(
        stamp(fs.statSync(alias, { bigint: true })) === stamp(pinned),
      );
      return fs.opendirSync(alias);
    } finally {
      fs.closeSync(fd);
    }
  }
  function scan(query: Scan) {
    const { scope, kind, explicitGlob } = query;
    const key = JSON.stringify([scope, kind, explicitGlob]);
    const previous = manifests.get(key);
    if (previous) return previous;
    const files = new Map<string, string>(),
      dirs = new Set<string>();
    const versions = new Map<string, string>();
    let entries = 0;
    const { loadRules, ignored, revision } = ignorePolicy(query);
    function visit(dir: string) {
      const s = stat(dir);
      requireEvidence(s && s.isDirectory() && dirs.size < 64);
      dirs.add(dir);
      versions.set(dir, stamp(s));
      loadRules(dir);
      const handle = openDirectory(dir, s);
      try {
        const opened = stat(dir);
        requireEvidence(opened && stamp(opened) === stamp(s));
        for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
          check();
          requireEvidence(++entries <= 1024);
          const name = dir ? dir + "/" + entry.name : entry.name;
          requireEvidence(name.length <= 512 && !/[\r\n\\\uFFFD]/.test(name));
          if (sensitive.test(entry.name)) continue;
          const info = stat(name);
          requireEvidence(info);
          if (ignored(name, info.isDirectory())) continue;
          if (info.isDirectory()) visit(name);
          else {
            requireEvidence(files.size < 512);
            files.set(name, stamp(info));
          }
        }
      } finally {
        handle.closeSync();
      }
    }
    visit(scope);
    for (const [dir, version] of versions) {
      const now = stat(dir);
      requireEvidence(now && stamp(now) === version);
    }
    const manifest = {
      scope,
      files,
      dirs,
      ignoreRevision: revision(),
    };
    requireEvidence(fits([...manifests.values(), manifest]));
    manifests.set(key, manifest);
    return manifest;
  }
  function version(name: string) {
    const s = stat(name);
    return s ? stamp(s) : undefined;
  }
  function change(name: string) {
    if (changed.size >= 16 && !changed.has(name)) throw new IncompleteQuery();
    changed.add(name);
  }
  function verifyRoot() {
    requireEvidence(
      authorized(ctx) && fs.realpathSync.native(ctx.cwd) === root,
    );
    const now = fs.lstatSync(root, { bigint: true });
    requireEvidence(now.dev === rootStat.dev && now.ino === rootStat.ino);
  }
  function exhausted() {
    return (
      performance.now() >= deadline || remaining === 0 || changed.size >= 16
    );
  }
  return {
    exhausted,
    verifyRoot,
    identity,
    read,
    scan,
    change,
    check,
    version,
  };
}
export type Workspace = ReturnType<typeof workspace>;
