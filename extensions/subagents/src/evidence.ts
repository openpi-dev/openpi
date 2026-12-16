import { createHash } from "node:crypto";
import type {
  ExtensionToolContext,
  SessionEntry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { DelegationCompletion } from "../../shared/delegation-completion.ts";
import {
  filterUnifiedDiff,
  parseWorkspaceHandoffArtifact,
  type WorkspaceHandoffArtifact,
} from "../../shared/workspace-handoff.ts";
import type { DirectEvidenceBinding } from "./domain.ts";

// Parent records persist only the locator. Keep the live child reachable
// through its owner while the session exists, never serialize the seed.
const liveSessions = new WeakMap<
  DirectEvidenceBinding,
  WeakRef<SessionManager>
>();
export function bindMemoryEvidence(
  binding: DirectEvidenceBinding,
  manager: SessionManager,
) {
  liveSessions.set(binding, new WeakRef(manager));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DIRECT_EVIDENCE_MAX_BYTES = 16 * 1024;
const SINGLE_PAGE_MAX_BYTES = 64 * 1024;
export const PAGED_SOURCE_MAX_PAGES = 80;
export const PAGED_SOURCE_MAX_BYTES = 4 * 1024 * 1024;

export function directEvidenceRef(binding: DirectEvidenceBinding | undefined) {
  return binding?.sealed &&
    binding.parentBound &&
    Number.isSafeInteger(binding.generation) &&
    binding.generation > 0 &&
    typeof binding.sessionId === "string" &&
    UUID.test(binding.sessionId) &&
    typeof binding.endEntryId === "string" &&
    binding.endEntryId &&
    (binding.startEntryId === null || typeof binding.startEntryId === "string")
    ? `direct:${binding.sessionId}:run:${binding.generation}`
    : undefined;
}

export interface DirectFinishedEvidence {
  readonly id: string;
  readonly origin: "model";
  readonly evidence?: DirectEvidenceBinding;
  readonly completion: DelegationCompletion;
}

export interface DirectEvidenceQuery {
  readonly id: string;
  readonly generation?: number;
  readonly evidence?:
    | "transcript"
    | "final"
    | "structured"
    | "handoff"
    | "patch";
  readonly paths?: readonly string[];
  readonly hunks?: readonly number[];
  /** Unicode code-point offset, not a file or entry offset. */
  readonly offset?: number;
  readonly limit?: number;
}

function unavailable(reason: string) {
  return { status: "unavailable" as const, reason };
}

// Validate only the structure consumed by indexing, ancestry and final selection.
function isEvidenceEntry(value: unknown): value is SessionEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  if (
    typeof entry.id !== "string" ||
    !entry.id ||
    typeof entry.type !== "string" ||
    !entry.type ||
    (entry.parentId !== null &&
      (typeof entry.parentId !== "string" || !entry.parentId))
  )
    return false;
  if (entry.type !== "message") return true;
  if (!entry.message || typeof entry.message !== "object") return false;
  const message = entry.message as Record<string, unknown>;
  if (typeof message.role !== "string" || !message.role) return false;
  if (message.role !== "assistant") return true;
  return (
    Array.isArray(message.content) &&
    message.content.every((value: unknown) => {
      if (!value || typeof value !== "object") return false;
      const part = value as Record<string, unknown>;
      switch (part.type) {
        case "text":
          return typeof part.text === "string";
        case "thinking":
          return typeof part.thinking === "string";
        case "toolCall":
          return (
            typeof part.id === "string" &&
            !!part.id &&
            typeof part.name === "string" &&
            !!part.name &&
            !!part.arguments &&
            typeof part.arguments === "object" &&
            !Array.isArray(part.arguments)
          );
        default:
          return false;
      }
    })
  );
}

interface ReadTruncationMeta {
  readonly truncated?: boolean;
  readonly firstLineExceedsLimit?: boolean;
  readonly outputLines?: number;
}

async function readPagedLines(options: {
  readonly ctx: ExtensionToolContext;
  readonly path: string;
  readonly signal?: AbortSignal;
  readonly maxPages?: number;
  readonly maxBytes?: number;
  readonly validateFirstLine?: (firstLine: string) => string | undefined;
}) {
  const maxPages = options.maxPages ?? PAGED_SOURCE_MAX_PAGES;
  const maxBytes = options.maxBytes ?? PAGED_SOURCE_MAX_BYTES;
  const collected: string[] = [];
  let nextLine = 1;
  let totalBytes = 0;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    options.signal?.throwIfAborted();
    const args =
      pageIndex === 0
        ? { path: options.path }
        : { path: options.path, offset: nextLine };
    const outcome = await options.ctx.executeTool("read", args, {
      signal: options.signal,
    });
    options.signal?.throwIfAborted();
    if (outcome.isError) return unavailable("read-denied-or-missing");
    const details = outcome.result.details as
      | { truncation?: ReadTruncationMeta }
      | undefined;
    const trunc = details?.truncation;
    const rawText = outcome.result.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");

    if (trunc?.firstLineExceedsLimit) {
      return unavailable("oversized");
    }
    let pageLines: string[];
    if (trunc?.truncated) {
      if (
        !Number.isSafeInteger(trunc.outputLines) ||
        (trunc.outputLines ?? 0) < 1
      ) {
        return unavailable("oversized");
      }
      pageLines = rawText.split("\n").slice(0, trunc.outputLines);
    } else {
      if (Buffer.byteLength(rawText, "utf8") > SINGLE_PAGE_MAX_BYTES) {
        return unavailable("oversized");
      }
      pageLines = rawText.split("\n");
    }

    const pageJoined = pageLines.join("\n");
    totalBytes += Buffer.byteLength(pageJoined, "utf8");
    if (totalBytes > maxBytes) {
      return unavailable("oversized");
    }

    if (pageIndex === 0 && options.validateFirstLine) {
      const firstNonEmpty =
        pageLines.find((line) => line.trim().length > 0) ?? "";
      const firstError = options.validateFirstLine(firstNonEmpty);
      if (firstError) return unavailable(firstError);
    }

    collected.push(...pageLines);
    if (!trunc?.truncated) {
      return { status: "available" as const, lines: collected };
    }
    nextLine += trunc.outputLines!;
  }

  return unavailable("oversized");
}

/** Resolve only owner records on the active parent branch; never open a Session bypassing tools. */
export async function queryDirectEvidence(
  ctx: ExtensionToolContext,
  query: DirectEvidenceQuery,
  signal?: AbortSignal,
) {
  const branch = ctx.sessionManager.getBranch();
  const candidates = branch.filter(
    (entry) =>
      entry.type === "custom" && entry.customType === "subagent-finished",
  );
  const record = [...candidates].reverse().find((entry) => {
    const data =
      entry.type === "custom"
        ? (entry.data as Partial<DirectFinishedEvidence> | undefined)
        : undefined;
    return (
      data?.id === query.id &&
      (query.generation === undefined ||
        data.evidence?.generation === query.generation)
    );
  });
  if (!record || record.type !== "custom")
    return unavailable("missing-or-pruned");
  const data = record.data as Partial<DirectFinishedEvidence> | undefined;
  const binding = data?.evidence;
  if (data?.origin !== "model" || !binding)
    return unavailable("legacy-or-non-model");
  if (!directEvidenceRef(binding)) return unavailable("unsealed-or-unbound");
  const originIndex = branch.findIndex(
    (entry) => entry.id === binding.parentOriginEntryId,
  );
  if (
    binding.parentSessionId !== ctx.sessionManager.getSessionId() ||
    originIndex < 0 ||
    originIndex >= branch.indexOf(record)
  )
    return unavailable("origin-not-on-active-branch");
  if (!query.evidence)
    return {
      status: "available" as const,
      generation: binding.generation,
      completion: data.completion,
      ...(binding.contextMode
        ? {
            contextMode: binding.contextMode,
            inheritedContextTokens: binding.inheritedContextTokens,
            forkEntryId: binding.forkEntryId,
          }
        : {}),
    };

  if (query.evidence === "handoff" || query.evidence === "patch") {
    const handoffMeta = binding.handoff;
    if (!handoffMeta?.artifactPath || !handoffMeta.artifactDigest) {
      return unavailable("no-workspace-handoff");
    }
    const rawHandoff = await readPagedLines({
      ctx,
      path: handoffMeta.artifactPath,
      signal,
    });
    if (rawHandoff.status !== "available") return rawHandoff;
    const handoffJson = rawHandoff.lines.join("\n");
    if (
      createHash("sha256").update(handoffJson, "utf8").digest("hex") !==
      handoffMeta.artifactDigest
    ) {
      return unavailable("artifact-identity-mismatch");
    }
    let parsedHandoff: WorkspaceHandoffArtifact;
    try {
      parsedHandoff = parseWorkspaceHandoffArtifact(handoffJson);
    } catch {
      return unavailable("invalid-handoff-artifact");
    }
    let handoffText: string;
    if (query.evidence === "handoff") {
      const { patch: _omittedPatch, ...summaryOnly } = parsedHandoff;
      handoffText = JSON.stringify(summaryOnly, null, 2);
    } else if (parsedHandoff.patchTruncated) {
      return unavailable("oversized");
    } else if (query.paths !== undefined && query.paths.length === 0) {
      return unavailable("requested-paths-not-in-patch");
    } else if (query.hunks !== undefined && query.hunks.length === 0) {
      return unavailable("requested-hunks-not-in-patch");
    } else if (!parsedHandoff.patch) {
      handoffText = "";
    } else if (
      (query.paths && query.paths.length > 0) ||
      (query.hunks && query.hunks.length > 0)
    ) {
      try {
        handoffText = filterUnifiedDiff(parsedHandoff.patch, {
          paths: query.paths,
          hunks: query.hunks,
        }).patch;
      } catch {
        return unavailable(
          query.hunks && query.hunks.length > 0 && !query.paths
            ? "requested-hunks-not-in-patch"
            : "requested-paths-not-in-patch",
        );
      }
    } else {
      handoffText = parsedHandoff.patch;
    }

    const points = Array.from(handoffText);
    const offset = query.offset ?? 0;
    const limit = query.limit ?? 2048;
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > points.length ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 4096
    ) {
      return unavailable("invalid-pagination");
    }
    let end = Math.min(points.length, offset + limit);
    const page = {
      status: "available" as const,
      generation: binding.generation,
      evidence: query.evidence,
      offset,
      text: points.slice(offset, end).join(""),
      nextOffset: end < points.length ? end : undefined,
      total: points.length,
    };
    while (
      Buffer.byteLength(JSON.stringify(page)) > DIRECT_EVIDENCE_MAX_BYTES &&
      end > offset
    ) {
      end--;
      page.text = points.slice(offset, end).join("");
      page.nextOffset = end;
    }
    return page;
  }

  const readStructured = async () => {
    if (
      binding.structured.status !== "saved" ||
      !binding.structured.path ||
      !binding.structured.digest
    )
      return unavailable(
        binding.structured.status === "failed"
          ? "failed-persistence"
          : "not-run",
      );
    const artifact = await readPagedLines({
      ctx,
      path: binding.structured.path,
      signal,
    });
    if (artifact.status !== "available") return artifact;
    const artifactText = artifact.lines.join("\n");
    // Native read may remove the trailing newline; the artifact writer stores JSON exactly.
    if (
      createHash("sha256").update(artifactText).digest("hex") !==
      binding.structured.digest
    )
      return unavailable("artifact-identity-mismatch");
    return pageEvidence(query, binding.generation, [artifactText]);
  };

  let byId: Map<string, SessionEntry> | undefined;
  const manager = liveSessions.get(binding)?.deref();
  if (binding.sessionPersistence === "memory") {
    if (query.evidence === "structured") return readStructured();
    if (!manager) return unavailable("ephemeral-session-expired");
  } else {
    if (!binding.sessionPath) return unavailable("missing-session-binding");
    const source = await readPagedLines({
      ctx,
      path: binding.sessionPath,
      signal,
      validateFirstLine: (firstLine) => {
        if (!firstLine) return "invalid-or-oversized-session";
        try {
          const header = JSON.parse(firstLine) as {
            type?: unknown;
            id?: unknown;
          };
          if (header?.type !== "session" || header.id !== binding.sessionId) {
            return "session-identity-mismatch";
          }
          return undefined;
        } catch {
          return "invalid-or-oversized-session";
        }
      },
    });
    if (source.status !== "available") return source;

    let entries: SessionEntry[];
    try {
      const nonEmpty = source.lines.filter((line) => line.trim().length > 0);
      const parsedLines = nonEmpty.map((line) => JSON.parse(line));
      if (
        parsedLines[0]?.type !== "session" ||
        parsedLines[0].id !== binding.sessionId
      )
        return unavailable("session-identity-mismatch");
      const parsed: unknown[] = parsedLines.slice(1);
      if (!parsed.every(isEvidenceEntry)) return unavailable("invalid-session");
      entries = parsed;
    } catch {
      return unavailable("invalid-or-oversized-session");
    }
    byId = new Map(entries.map((entry) => [entry.id, entry]));
    if (byId.size !== entries.length) return unavailable("invalid-session");
  }
  const run: SessionEntry[] = [];
  const seen = new Set<string>();
  let id = binding.endEntryId;
  while (id !== binding.startEntryId) {
    if (id === null || seen.has(id))
      return unavailable("missing-or-pruned-anchors");
    seen.add(id);
    if (seen.size > 65536) return unavailable("oversized");
    const entry = manager ? manager.getEntry(id) : byId?.get(id);
    if (
      !entry ||
      (typeof entry.parentId !== "string" && entry.parentId !== null)
    )
      return unavailable("missing-or-pruned-anchors");
    run.push(entry);
    id = entry.parentId;
  }
  if (
    binding.startEntryId !== null &&
    !(manager
      ? manager.getEntry(binding.startEntryId)
      : byId?.has(binding.startEntryId))
  )
    return unavailable("missing-or-pruned-anchors");
  if (query.evidence === "structured") return readStructured();
  run.reverse();

  const chunks: string[] = [];
  let remaining = PAGED_SOURCE_MAX_BYTES;
  const append = (value: unknown) => {
    // Refuse giant strings and deep or wide tool data before JSON.stringify
    // can allocate a copy. Enforce the exact UTF-8 budget after escaping.
    if (manager && !fitsSource(value, remaining)) return false;
    const line = JSON.stringify(value);
    remaining -= Buffer.byteLength(line) + (chunks.length ? 1 : 0);
    if (remaining < 0) return false;
    if (chunks.length) chunks.push("\n");
    chunks.push(line);
    return true;
  };
  if (query.evidence === "final") {
    const final = run.find((entry) => entry.id === binding.finalEntryId);
    if (
      !final ||
      final.type !== "message" ||
      final.message.role !== "assistant"
    )
      return unavailable("missing-final-identity");
    if (!append(final.message)) return unavailable("oversized");
  } else {
    for (const entry of run)
      if (!append(entry)) return unavailable("oversized");
  }
  return pageEvidence(query, binding.generation, chunks);
}

function fitsSource(value: unknown, budget: number) {
  function visit(item: unknown, depth: number): boolean {
    if (depth > 128 || --budget < 0) return false;
    if (typeof item === "string") budget -= item.length;
    else if (item && typeof item === "object") {
      if (Array.isArray(item) && item.length > budget) return false;
      for (const key in item) {
        if (!Object.hasOwn(item, key)) continue;
        if (!Array.isArray(item)) budget -= key.length;
        if (!visit((item as Record<string, unknown>)[key], depth + 1))
          return false;
      }
    }
    return budget >= 0;
  }
  return visit(value, 0);
}

function pageEvidence(
  query: DirectEvidenceQuery,
  generation: number,
  chunks: string[],
) {
  const offset = query.offset ?? 0;
  const limit = query.limit ?? 2048;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 4096
  )
    return unavailable("invalid-pagination");
  const points: string[] = [];
  let total = 0;
  for (const chunk of chunks)
    for (const point of chunk) {
      if (total >= offset && points.length < limit) points.push(point);
      total++;
    }
  if (offset > total) return unavailable("invalid-pagination");
  const page = {
    status: "available" as const,
    generation,
    evidence: query.evidence,
    offset,
    text: points.join(""),
    nextOffset:
      offset + points.length < total ? offset + points.length : undefined,
    total,
  };
  while (
    Buffer.byteLength(JSON.stringify(page)) > DIRECT_EVIDENCE_MAX_BYTES &&
    points.length
  ) {
    points.length = Math.floor(points.length * 0.9);
    page.text = points.join("");
    page.nextOffset = offset + points.length;
  }
  return page;
}

/**
 * Resolves and SHA-256-verifies a generation-bound workspace handoff artifact
 * for `op: "apply"`, enforcing active parent branch ownership.
 */
export async function resolveVerifiedHandoffArtifact(
  ctx: ExtensionToolContext,
  query: { readonly id: string; readonly generation?: number },
  signal?: AbortSignal,
): Promise<
  | {
      readonly ok: true;
      readonly generation: number;
      readonly artifactDigest: string;
      readonly artifact: WorkspaceHandoffArtifact;
    }
  | { readonly ok: false; readonly reason: string }
> {
  const branch = ctx.sessionManager.getBranch();
  const candidates = branch.filter(
    (entry) =>
      entry.type === "custom" && entry.customType === "subagent-finished",
  );
  const record = [...candidates].reverse().find((entry) => {
    const data =
      entry.type === "custom"
        ? (entry.data as Partial<DirectFinishedEvidence> | undefined)
        : undefined;
    return (
      data?.id === query.id &&
      (query.generation === undefined ||
        data.evidence?.generation === query.generation)
    );
  });
  if (!record || record.type !== "custom") {
    return {
      ok: false,
      reason: `No settled subagent "${query.id}"${query.generation !== undefined ? ` (generation ${query.generation})` : ""} found on the active session branch.`,
    };
  }
  const data = record.data as Partial<DirectFinishedEvidence> | undefined;
  const binding = data?.evidence;
  if (data?.origin !== "model" || !binding || !directEvidenceRef(binding)) {
    return {
      ok: false,
      reason: `Subagent "${query.id}" has no sealed execution evidence.`,
    };
  }
  const originIndex = branch.findIndex(
    (entry) => entry.id === binding.parentOriginEntryId,
  );
  if (
    binding.parentSessionId !== ctx.sessionManager.getSessionId() ||
    originIndex < 0 ||
    originIndex >= branch.indexOf(record)
  ) {
    return {
      ok: false,
      reason: `Subagent "${query.id}" belongs to a different session or tree branch.`,
    };
  }
  const handoffMeta = binding.handoff;
  if (!handoffMeta?.artifactPath || !handoffMeta.artifactDigest) {
    return {
      ok: false,
      reason: `Subagent "${query.id}" was not run with worktree/snapshot isolation or has no saved workspace handoff.`,
    };
  }
  if (handoffMeta.patchTruncated) {
    return {
      ok: false,
      reason: `Subagent "${query.id}" handoff patch exceeded 512 KiB; merge branch/commit ${handoffMeta.commitSha.slice(0, 12)} directly via git.`,
    };
  }
  const raw = await readPagedLines({
    ctx,
    path: handoffMeta.artifactPath,
    signal,
  });
  if (raw.status !== "available") {
    return {
      ok: false,
      reason: `Could not read handoff artifact (${raw.reason}).`,
    };
  }
  const jsonText = raw.lines.join("\n");
  if (
    createHash("sha256").update(jsonText, "utf8").digest("hex") !==
    handoffMeta.artifactDigest
  ) {
    return {
      ok: false,
      reason: "Handoff artifact SHA-256 digest mismatch (tampered or corrupt).",
    };
  }
  try {
    const artifact = parseWorkspaceHandoffArtifact(jsonText);
    return {
      ok: true,
      generation: binding.generation,
      artifactDigest: handoffMeta.artifactDigest,
      artifact,
    };
  } catch {
    return { ok: false, reason: "Handoff artifact JSON is malformed." };
  }
}
