import { randomUUID } from "node:crypto";
import type {
  ExtensionContext,
  ToolCallEvent,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import {
  advanceWrite,
  evaluateQueryDelta,
  matchesPreImage,
  type QueryObservation,
  supportedQuery,
} from "./observation-query.ts";
import {
  authorized,
  IncompleteQuery,
  digest,
  fits,
  relativeName,
  requireEvidence,
  within,
  workspace,
} from "./observation-workspace.ts";

const customType = "openpi-observation-delta";
type ReadObservation = {
  name: string;
  digest: string;

  version?: string;
};
type Observation = ReadObservation | QueryObservation;
type WriteReceipt = {
  name: string;
  preDigest?: string;
  read?: Observation;
  queries: Set<QueryObservation>;
  newParents: string[];
  expected: string;
};
type DeltaIdentity = {
  id: string;
  from: Observation;
  to?: Observation;
  line: string;
};
type Call = {
  tool: string;
  parent?: string;
  receipt?: WriteReceipt;
  concurrent: boolean;
};
const missing = "absent";

// Pi's codemode puts the completion header and visible output in separate blocks.
// Require one successful, identified nested call and the entire unmodified output.
function forwarded(event: ToolResultEvent, callId: string) {
  const { content, details } = event;
  if (
    event.isError !== false ||
    content.length !== 2 ||
    !details ||
    typeof details !== "object" ||
    Object.keys(details).length !== 1 ||
    !("calls" in details)
  )
    return;
  const calls = details.calls;
  if (
    !Array.isArray(calls) ||
    calls.length !== 1 ||
    calls[0]?.id !== callId ||
    calls[0].status !== "ok"
  )
    return;
  const [header, output] = content;
  if (
    header.type === "text" &&
    /^Script completed\nWall time [0-9.]+ seconds\nOutput:\n$/.test(
      header.text,
    ) &&
    output.type === "text" &&
    output.text.length <= 128 * 1024
  )
    return output.text;
}
function completeText(event: ToolResultEvent) {
  const { details, content } = event;
  if (
    event.isError !== false ||
    content?.length !== 1 ||
    content[0].type !== "text"
  )
    return;
  if (details !== undefined) {
    if (!details || typeof details !== "object" || Array.isArray(details))
      return;
    for (const [key, value] of Object.entries(details)) {
      if (key === "linesTruncated" && value === false) continue;
      if (
        key === "truncation" &&
        value?.truncated === false &&
        !value.firstLineExceedsLimit
      )
        continue;
      return;
    }
  }
  if (
    typeof content[0].text === "string" &&
    content[0].text.length <= 128 * 1024
  )
    return content[0].text;
}

// Only unique, non-overlapping exact edits. Fuzzy or ambiguous matches get no exemption.
function expectedContent(
  tool: string,
  input: Record<string, unknown>,
  text?: string,
) {
  if (tool === "write") {
    requireEvidence(
      typeof input.content === "string" && input.content.length <= 128 * 1024,
    );
    return input.content;
  }
  requireEvidence(text !== undefined);
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const crlf = text.indexOf("\n") > 0 && text[text.indexOf("\n") - 1] === "\r";
  const normalize = (s: string) => s.replace(/\r\n?/g, "\n");
  const base = normalize(text.slice(bom.length));
  const edits = input.edits ?? [input];
  requireEvidence(
    Array.isArray(edits) && edits.length > 0 && edits.length <= 64,
  );
  const changes = edits
    .map(({ oldText, newText }) => {
      requireEvidence(
        typeof oldText === "string" &&
          oldText &&
          typeof newText === "string" &&
          newText.length <= 128 * 1024,
      );
      const old = normalize(oldText),
        index = base.indexOf(old);
      requireEvidence(index >= 0 && index === base.lastIndexOf(old));
      return { index, end: index + old.length, value: normalize(newText) };
    })
    .sort((a, b) => a.index - b.index);
  let cursor = 0,
    result = "";
  for (const change of changes) {
    requireEvidence(change.index >= cursor);
    result += base.slice(cursor, change.index) + change.value;
    requireEvidence(result.length <= 128 * 1024);
    cursor = change.end;
  }
  result += base.slice(cursor);
  return bom + (crlf ? result.replace(/\n/g, "\r\n") : result);
}

function safe(name: string) {
  const encoded = encodeURIComponent(name)
    .replaceAll("%2F", "/")
    .replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16));
  return encoded.length <= 84
    ? encoded
    : encoded.slice(0, 68) + "~" + digest(name).slice(0, 10);
}
function describe(old: QueryObservation, next: QueryObservation) {
  const refs: string[] = [];
  for (const [name, part] of next.contributions) {
    const prior = old.contributions.get(name);
    if (prior?.digest === part.digest) continue;
    const changed = part.references.find(
      (line, i) =>
        prior?.references[i] !== line ||
        prior.lineHashes[i] !== part.lineHashes[i],
    );
    refs.push(
      (old.contributions.has(name) ? "~" : "+") +
        safe(name) +
        (changed ? ":" + changed : ""),
    );
  }
  for (const name of old.contributions.keys())
    if (!next.contributions.has(name)) refs.push("-" + safe(name));
  return `${old.query.kind} #${digest(JSON.stringify(old.query)).slice(0, 8)} ${old.count} → ${next.count} (${refs.slice(0, 3).join(", ")}${refs.length > 3 ? ", …" : ""})`;
}

export function createObservationCoherence(
  access: () => (kind: string) => boolean,
) {
  const receipts = new Map<
    string,
    { tool: string; receipt: WriteReceipt; anchor: string | null }
  >();
  let cursor: string | null = null;
  let allowed = (_kind: string) => false;
  const kindOf = (v: Observation) => ("query" in v ? v.query.kind : "read");
  const permitted = (v: Observation) => allowed(kindOf(v));
  const compacted = new Set<string>();
  const registry = new Map<string, Observation>();
  const calls = new Map<string, Call>();
  const nested = new Map<
    string,
    { callId: string; hash: string; id: string; value: Observation } | null
  >();
  const forced = new Set<string>();
  let epoch = 0,
    session = "",
    root = "",
    paused = false;
  let pending:
    | {
        epoch: number;
        token: string;
        content: string;
        changes: DeltaIdentity[];
      }
    | undefined;
  function clearCalls() {
    receipts.clear();
    calls.clear();
    nested.clear();
  }
  function invalidateCalls() {
    epoch++;
    clearCalls();
    pending = undefined;
  }
  function reset(suspend = false) {
    invalidateCalls();
    cursor = null;
    paused = suspend;
    registry.clear();
    compacted.clear();
    forced.clear();
    session = root = "";
  }
  function install(id: string, value: Observation) {
    const queries = [...registry].flatMap(([key, v]) =>
      key !== id && "query" in v ? [v] : [],
    );
    if ("query" in value) {
      if (
        queries.filter((v) => v.query.kind === value.query.kind).length >=
        (value.query.kind === "grep" ? 12 : 4)
      )
        return;
      queries.push(value);
      if (
        !fits(queries.map((v) => v.manifest)) ||
        queries.reduce((sum, v) => sum + v.count, 0) > 512
      )
        return;
    } else if (!registry.has(id)) {
      const reads = [...registry].filter(([, v]) => "name" in v);
      if (reads.length >= 32) registry.delete(reads[0][0]);
    }
    registry.delete(id);
    registry.set(id, value);
  }

  // Inspect new branch entries even without a draft: boundary compactions
  // bypass session_compact. History alone never proves model visibility.
  function confirm(ctx: ExtensionContext) {
    const manager = ctx.sessionManager;
    const leaf = manager.getLeafId();
    let id = leaf;
    const draft = pending;
    let candidate: string | undefined;
    let compact = false;
    while (id && id !== cursor) {
      const entry = manager.getEntry(id);
      if (!entry) {
        reset();
        return;
      }
      if (entry.type === "compaction") compact = true;
      if (
        draft &&
        entry.type === "custom_message" &&
        entry.customType === customType &&
        entry.content === draft.content &&
        entry.details === draft.token
      )
        candidate = id;
      id = entry.parentId;
    }
    if (id !== cursor) {
      reset();
      return;
    }
    cursor = leaf;
    const projected =
      candidate &&
      draft &&
      manager
        .buildSessionProjection()
        .entries.some(
          (e) =>
            e.sourceEntry.id === candidate &&
            e.messages.some(
              (m) =>
                m.role === "custom" &&
                m.customType === customType &&
                m.content === draft.content,
            ),
        );
    if (compact) {
      // Discard all branch evidence. If the checkpoint swallowed our draft,
      // retry only a path-free invalidation, never its stale counts or paths.
      const lost = projected
        ? []
        : [...compacted, ...(draft?.changes.map((c) => kindOf(c.from)) ?? [])];
      const current = session;
      reset();
      session = current;
      cursor = leaf;
      for (const kind of lost) compacted.add(kind);
      return;
    }
    if (!draft || !candidate || draft.epoch !== epoch) return;
    pending = undefined;
    if (!projected) return;
    compacted.clear();
    for (const change of draft.changes) {
      if (registry.get(change.id) !== change.from) continue;
      if (change.to) install(change.id, change.to);
      else registry.delete(change.id);
    }
  }
  function active(ctx: ExtensionContext) {
    if (paused) return false;
    if (!authorized(ctx)) {
      reset();
      return false;
    }
    const key = JSON.stringify([ctx.cwd, ctx.sessionManager.getSessionId()]);
    if (session && session !== key) reset();
    if (!session) cursor = ctx.sessionManager.getLeafId?.() ?? null;
    session = key;
    allowed = access();
    for (const kind of compacted) if (!allowed(kind)) compacted.delete(kind);
    for (const [id, v] of registry) if (!permitted(v)) registry.delete(id);
    if (pending) {
      pending.changes = pending.changes.filter((c) => permitted(c.from));
      if (!pending.changes.length && !compacted.size) pending = undefined;
    }
    for (const [id, v] of nested)
      if (v && !permitted(v.value)) nested.delete(id);
    for (const [id, call] of calls) {
      if (["read", "grep", "find"].includes(call.tool) && !allowed(call.tool))
        calls.delete(id);
      if (!allowed("read")) call.receipt = undefined;
    }
    if (!allowed("read")) receipts.clear();
    if (!registry.size) forced.clear();
    if (typeof ctx.sessionManager.getLeafId === "function") confirm(ctx);
    return true;
  }
  function begin(ctx: ExtensionContext) {
    const ws = workspace(ctx, allowed("read"));
    if (root && root !== ws.identity) {
      reset();
      throw new Error("Workspace changed");
    }
    root = ws.identity;
    return ws;
  }

  function onToolCall(event: ToolCallEvent, ctx: ExtensionContext) {
    if (!active(ctx)) return;
    const { toolName: tool, toolCallId: id, parentToolCallId: parent } = event;
    if (
      ![
        "read",
        "grep",
        "find",
        "edit",
        "write",
        "bash",
        "agent",
        "codemode",
      ].includes(tool)
    )
      return;
    if (["read", "grep", "find"].includes(tool) && !allowed(tool)) return;
    const call: Call = { tool, parent, concurrent: false };
    const mutates = (name: string) =>
      ["edit", "write", "bash", "agent"].includes(name);
    if (mutates(tool))
      for (const other of calls.values())
        if (mutates(other.tool)) other.concurrent = call.concurrent = true;
    calls.set(id, call);
    if (
      parent ||
      !registry.size ||
      !allowed("read") ||
      call.concurrent ||
      (tool !== "write" && tool !== "edit")
    )
      return;
    try {
      const input: Record<string, unknown> = event.input;
      const name = relativeName(ctx.cwd, input.path);
      if (
        ![...registry.values()].some((v) =>
          "name" in v ? v.name === name : within(v.query.scope, name),
        )
      )
        return;
      const ws = begin(ctx);

      const pre = ws.read(name);
      const queries = new Set<QueryObservation>();
      for (const old of registry.values()) {
        if (
          "query" in old &&
          within(old.query.scope, name) &&
          matchesPreImage(old, name, pre?.text)
        )
          queries.add(old);
      }
      const newParents: string[] = [];
      let parentDir = "";
      for (const part of name.split("/").slice(0, -1)) {
        parentDir = parentDir ? parentDir + "/" + part : part;
        if (ws.version(parentDir) === undefined) newParents.push(parentDir);
      }
      ws.check();
      call.receipt = {
        name,
        read: registry.get("read:" + name),
        preDigest: pre?.digest,
        queries,
        newParents,
        expected: digest(expectedContent(tool, input, pre?.text)),
      };
    } catch {
      /* No proof of ownership. */
    }
  }

  function onToolResult(event: ToolResultEvent, ctx: ExtensionContext) {
    if (!active(ctx)) return;
    const {
      toolName: tool,
      toolCallId: id,
      parentToolCallId: parent,
      input,
    } = event;
    const call = calls.get(id);
    calls.delete(id);
    if (!call || call.tool !== tool || parent !== call.parent) return;
    try {
      if (tool === "edit" || tool === "write") {
        const name = relativeName(ctx.cwd, input.path);
        observeChangedPath(ctx, name);
        const r = call.receipt;
        if (!r || r.name !== name || call.concurrent || event.isError !== false)
          return;
        if (allowed("read"))
          receipts.set(id, {
            tool,
            receipt: r,
            anchor: ctx.sessionManager.getLeafId(),
          });
        return;
      }
      const output = completeText(event);
      if (tool === "codemode") {
        const candidate = nested.get(id);
        nested.delete(id);
        if (
          !parent &&
          candidate &&
          candidate.hash ===
            digest(forwarded(event, candidate.callId) ?? output ?? "")
        )
          install(candidate.id, candidate.value);
        return;
      }
      if (output === undefined) return;
      let key: string, value: Observation;
      if (tool === "read") {
        requireEvidence(
          input.offset === undefined && input.limit === undefined,
        );
        const name = relativeName(ctx.cwd, input.path);
        const ws = begin(ctx);

        const file = ws.read(name);
        requireEvidence(file && file.text === output);
        key = "read:" + name;
        value = {
          name,
          digest: file.digest,
          version: file.version,
        };
      } else if (tool === "grep" || tool === "find") {
        const q = supportedQuery(ctx.cwd, tool, input);
        key = JSON.stringify(q);
        value = evaluateQueryDelta(begin(ctx), q, undefined, undefined, output);
      } else return;
      if (!parent) install(key, value);
      else if (calls.get(parent)?.tool === "codemode" && output) {
        nested.set(
          parent,
          nested.has(parent)
            ? null
            : { callId: id, hash: digest(output), id: key, value },
        );
      }
    } catch {
      /* Incomplete, unsupported or unknown. Never replace a proven observation. */
    }
  }

  function observeChangedPath(ctx: ExtensionContext, raw: string) {
    if (!registry.size || !authorized(ctx)) return;
    try {
      const name = relativeName(ctx.cwd, raw);
      if (
        forced.size < 512 &&
        [...registry.values()].some((v) =>
          "name" in v ? v.name === name : v.manifest.files.has(name),
        )
      )
        forced.add(name);
    } catch {
      /* Outside the observation domain. */
    }
  }

  function confirmWrites(
    ctx: ExtensionContext,
    ws: ReturnType<typeof workspace>,
  ) {
    if (!receipts.size) return;
    const staged = [...receipts];
    receipts.clear();
    const branch = ctx.sessionManager.getBranch();
    for (const [id, { tool, receipt: r, anchor }] of staged) {
      const start =
        anchor === null ? -1 : branch.findIndex((e) => e.id === anchor);
      if (anchor !== null && start < 0) continue;
      const entry = branch
        .slice(start + 1)
        .find(
          (e) =>
            e.type === "message" &&
            e.message.role === "toolResult" &&
            e.message.toolCallId === id,
        );
      if (
        entry?.type !== "message" ||
        entry.message.role !== "toolResult" ||
        entry.message.toolName !== tool ||
        entry.message.isError !== false
      )
        continue;
      try {
        const post = ws.read(r.name);
        if (post?.digest !== r.expected) continue;
        for (const [key, old] of [...registry]) {
          if ("name" in old) {
            if (old === r.read && old.digest === (r.preDigest ?? missing))
              install(key, {
                name: r.name,
                digest: post.digest,
                version: post.version,
              });
          } else if (r.queries.has(old)) {
            try {
              const next = advanceWrite(ws, old, r.name, r.newParents);
              install(key, next);
              // Carry only this verified transition into subsequent receipts.
              for (const [, later] of staged)
                if (later.receipt.queries.delete(old))
                  later.receipt.queries.add(next);
            } catch {
              /* No proof for this scope. */
            }
          }
        }
      } catch {
        /* A raced or unreadable post-image cannot establish ownership. */
      }
    }
  }

  function boundary(ctx: ExtensionContext) {
    if (!active(ctx)) return;
    pending = undefined;
    if (compacted.size) {
      const content =
        "<observation-delta>\nWorkspace changes omitted by compaction, recheck prior observations.\n</observation-delta>";
      const token = randomUUID();
      pending = { epoch, token, content, changes: [] };
      return { customType, display: false, content, details: token };
    }
    if (!registry.size) return;
    try {
      const ws = begin(ctx);
      confirmWrites(ctx, ws);
      const changes: DeltaIdentity[] = [];
      const xml = (lines: string[]) =>
        ["<observation-delta>", ...lines, "</observation-delta>"].join("\n");
      const projected = new Map(registry);
      for (const [id, from] of [...registry]) {
        if (changes.length === 4 || ws.exhausted()) break;
        let to: Observation | undefined, line: string;
        try {
          if ("name" in from) {
            if (
              !forced.has(from.name) &&
              ws.version(from.name) === from.version
            )
              continue;
            ws.change(from.name);
            const file = ws.read(from.name);
            to = {
              name: from.name,
              digest: file?.digest ?? missing,
              version: file?.version,
            };
            if (from.digest === to.digest) {
              install(id, to);
              continue;
            }
            line = `read ${safe(from.name)}: ${file ? "content changed" : "deleted"}`;
          } else {
            const next = evaluateQueryDelta(ws, from.query, from, forced);
            const queries = [...projected].flatMap(([key, v]) =>
              key !== id && "query" in v ? [v] : [],
            );
            queries.push(next);
            if (
              !fits(queries.map((v) => v.manifest)) ||
              queries.reduce((n, v) => n + v.count, 0) > 512
            )
              throw new IncompleteQuery();
            if (next.digest === from.digest) {
              install(id, next);
              projected.set(id, next);
              continue;
            }
            to = next;
            line = describe(from, next);
          }
        } catch (error) {
          if ("name" in from || !(error instanceof IncompleteQuery)) {
            // Rotate a failing observation behind its peers so even exhausted
            // byte/time budgets cannot starve them on the next boundary.
            registry.delete(id);
            registry.set(id, from);
            continue;
          }
          line = `${from.query.kind} #${digest(id).slice(0, 8)} incomplete, recheck`;
        }
        if (Buffer.byteLength(xml([...changes.map((c) => c.line), line])) > 512)
          break;
        changes.push({ id, from, to, line });
        if (to) projected.set(id, to);
        else projected.delete(id);
      }
      forced.clear();
      if (!changes.length) return;
      ws.verifyRoot();
      const content = xml(changes.map((c) => c.line));
      const token = randomUUID();
      pending = { epoch, token, content, changes };
      return { customType, display: false, content, details: token };
    } catch {
      return undefined;
    }
  }
  return {
    reset,
    invalidateCalls,
    clearCalls,
    active,
    onToolCall,
    onToolResult,
    observeChangedPath,
    boundary,
  };
}
