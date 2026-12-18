import {
  DEFAULT_MAX_BYTES,
  truncateLine,
} from "@earendil-works/pi-coding-agent";
import path from "node:path";
import {
  digest,
  IncompleteQuery,
  relativeName,
  requireEvidence,
  type ScopeManifest,
  type Workspace,
} from "./observation-workspace.ts";

type Query = {
  kind: "grep" | "find";
  scope: string;
  glob: string;
  pattern: string;
  dot: boolean;
  limit: number;
  explicitGlob: boolean;
};
export type FileContribution = {
  bytes: number;
  count: number;
  digest: string;
  references: number[];
  lineHashes: string[];
};
export type QueryObservation = {
  query: Query;
  manifest: ScopeManifest;
  contributions: Map<string, FileContribution>;
  count: number;
  digest: string;
};

export function supportedQuery(
  cwd: string,
  kind: Query["kind"],
  input: Record<string, unknown>,
) {
  const pattern = input.pattern;
  requireEvidence(
    typeof pattern === "string" &&
      pattern.length > 0 &&
      pattern.length <= 128 &&
      !/[\p{C}\u2028\u2029]/u.test(pattern),
  );
  const glob = kind === "find" ? pattern : (input.glob ?? "**/*");
  requireEvidence(
    typeof glob === "string" &&
      glob.length <= 128 &&
      (glob === "**/*" ||
        /^[\w.-]+$/.test(glob) ||
        /^[\w.-]*\*[\w.-]*$/.test(glob)),
  );
  const dot = pattern === "." && input.literal !== true;
  if (kind === "grep") {
    requireEvidence(
      !input.ignoreCase &&
        !input.context &&
        (input.literal === true || dot || !/[.*+?^${}()|[\]\\]/.test(pattern)),
    );
    requireEvidence(
      !/(?:bearer\s|(?:password|token|secret|api[_-]?key)\s*[:=]|sk-[\w-]{10})/i.test(
        pattern,
      ),
    );
  }
  const limit = input.limit ?? (kind === "grep" ? 100 : 1000);
  requireEvidence(
    typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0,
  );
  return {
    kind,
    limit,
    explicitGlob: kind === "grep" && input.glob !== undefined,
    pattern,
    glob,
    dot,
    scope: relativeName(cwd, input.path ?? "."),
  };
}

function matches(query: Query, name: string) {
  if (query.glob === "**/*") return true;
  let base = path.basename(name);
  const glob = query.glob;
  // fd uses smart case. rg globs are case sensitive.
  if (query.kind === "find" && !/[A-Z]/.test(glob)) base = base.toLowerCase();
  const [prefix, suffix] = glob.split("*");
  return suffix === undefined
    ? base === prefix
    : base.length >= prefix.length + suffix.length &&
        base.startsWith(prefix) &&
        base.endsWith(suffix);
}

function contribution(
  query: Query,
  name: string,
  text: string,
  rows?: string[],
) {
  const local = name.slice(query.scope ? query.scope.length + 1 : 0);
  if (query.kind === "find") {
    rows?.push(local);
    return {
      bytes: Buffer.byteLength(local) + 1,
      count: 1,
      digest: digest(name),
      references: [],
      lineHashes: [],
    };
  }
  const references: number[] = [],
    hashes: string[] = [];
  let bytes = 0;
  const lines = text.replace(/^\uFEFF/, "").split("\n");
  for (const [index, line] of lines.entries()) {
    if (query.dot ? !line : !line.includes(query.pattern)) continue;
    if (references.length >= 512) throw new IncompleteQuery();
    references.push(index + 1);
    hashes.push(digest(line.replace(/\r/g, "")));
    const clean = line.replace(/\r/g, "");
    if (truncateLine(clean).wasTruncated) throw new IncompleteQuery();
    const row = `${local}:${index + 1}: ${clean}`;
    bytes += Buffer.byteLength(row) + 1;
    rows?.push(row);
  }
  if (!references.length) return undefined;
  return {
    bytes,
    count: references.length,
    digest: digest(JSON.stringify([name, references, hashes])),
    references,
    lineHashes: hashes,
  };
}

function result(
  query: Query,
  manifest: ScopeManifest,
  contributions: Map<string, FileContribution>,
) {
  let count = 0,
    bytes = -1;
  const hashes = [];
  for (const value of contributions.values()) {
    count += value.count;
    bytes += value.bytes;
    hashes.push(value.digest);
  }
  if (count >= query.limit || count > 512 || bytes > DEFAULT_MAX_BYTES)
    throw new IncompleteQuery();
  return {
    query,
    manifest,
    contributions,
    count,
    digest: digest(hashes.sort().join("")),
  };
}

export function evaluateQueryDelta(
  ws: Workspace,
  query: Query,
  old?: QueryObservation,
  forced?: Set<string>,
  output?: string,
) {
  const manifest = ws.scan(query);
  requireEvidence(
    !old || old.manifest.ignoreRevision === manifest.ignoreRevision,
  );
  const next = new Map(old?.contributions);
  const rows = old ? undefined : ([] as string[]);
  if (old) {
    for (const name of old.manifest.files.keys()) {
      if (matches(query, name) && !manifest.files.has(name)) {
        ws.change(name);
        next.delete(name);
      }
    }
  }
  for (const [name, version] of manifest.files) {
    if (old && old.manifest.files.get(name) === version && !forced?.has(name))
      continue;
    if (!matches(query, name)) continue;
    if (old) {
      if (query.kind === "find" && old.manifest.files.has(name)) continue;
      ws.change(name);
    }
    const text = query.kind === "find" ? "" : ws.read(name, version)?.text;
    requireEvidence(text !== undefined);
    const part = contribution(query, name, text, rows);
    if (part) next.set(name, part);
    else next.delete(name);
    requireEvidence(!rows || rows.length <= 512);
  }
  if (query.kind === "find") {
    for (const dir of old?.manifest.dirs ?? []) {
      if (!manifest.dirs.has(dir) && next.delete(dir + "/")) ws.change(dir);
    }
    for (const dir of manifest.dirs) {
      if (dir !== query.scope && matches(query, dir)) {
        if (old && !old.manifest.dirs.has(dir)) ws.change(dir);
        next.set(dir + "/", contribution(query, dir + "/", "", rows)!);
      }
    }
  }
  const observation = result(query, manifest, next);
  if (rows) {
    requireEvidence(typeof output === "string");
    const empty =
      query.kind === "grep"
        ? "No matches found"
        : "No files found matching pattern";
    requireEvidence(
      rows.length
        ? JSON.stringify(rows.sort()) ===
            JSON.stringify(output.split("\n").sort())
        : output === empty,
    );
  }
  ws.check();
  return observation;
}

// A touch or atomic same-content rewrite may change every stat field. Compare
// the pre-image contribution itself before suppressing any part of a query.
export function matchesPreImage(
  old: QueryObservation,
  name: string,
  text: string | undefined,
) {
  if (!matches(old.query, name)) return false;
  if (old.manifest.files.has(name) !== (text !== undefined)) return false;
  const before =
    text === undefined ? undefined : contribution(old.query, name, text);
  return before?.digest === old.contributions.get(name)?.digest;
}

// Reuse the proven membership for just this path. Other changes stay pending.
export function advanceWrite(
  ws: Workspace,
  old: QueryObservation,
  name: string,
  newParents: readonly string[],
) {
  const manifest = ws.scan(old.query);
  requireEvidence(manifest.ignoreRevision === old.manifest.ignoreRevision);
  const version = manifest.files.get(name);
  if (!version) return old;
  const files = new Map(old.manifest.files);
  files.set(name, version);
  const next = new Map(old.contributions);
  if (matches(old.query, name)) {
    const text = old.query.kind === "find" ? "" : ws.read(name, version)?.text;
    requireEvidence(text !== undefined);
    const part = contribution(old.query, name, text);
    if (part) next.set(name, part);
    else next.delete(name);
  }
  const dirs = new Set(old.manifest.dirs);
  for (const dir of newParents) {
    if (!manifest.dirs.has(dir) || dir === old.query.scope) continue;
    dirs.add(dir);
    if (old.query.kind === "find" && matches(old.query, dir))
      next.set(dir + "/", contribution(old.query, dir + "/", "")!);
  }
  return result(old.query, { ...old.manifest, files, dirs }, next);
}
