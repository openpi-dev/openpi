import { createHash } from "node:crypto";
import type {
  ExtensionToolContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { DelegationCompletion } from "../../shared/delegation-completion.ts";
import type { DirectEvidenceBinding } from "./domain.ts";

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
  readonly evidence?: "transcript" | "final" | "structured";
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
    };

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
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  if (byId.size !== entries.length) return unavailable("invalid-session");
  const run: SessionEntry[] = [];
  const seen = new Set<string>();
  let id = binding.endEntryId;
  while (id !== binding.startEntryId) {
    if (id === null || seen.has(id))
      return unavailable("missing-or-pruned-anchors");
    seen.add(id);
    const entry = byId.get(id);
    if (
      !entry ||
      (typeof entry.parentId !== "string" && entry.parentId !== null)
    )
      return unavailable("missing-or-pruned-anchors");
    run.push(entry);
    id = entry.parentId;
  }
  if (binding.startEntryId !== null && !byId.has(binding.startEntryId))
    return unavailable("missing-or-pruned-anchors");
  run.reverse();
  let text: string;
  if (query.evidence === "structured") {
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
    text = artifactText;
  } else if (query.evidence === "final") {
    const final = run.find((entry) => entry.id === binding.finalEntryId);
    if (
      !final ||
      final.type !== "message" ||
      final.message.role !== "assistant"
    )
      return unavailable("missing-final-identity");
    text = JSON.stringify(final.message);
  } else {
    text = run.map((entry) => JSON.stringify(entry)).join("\n");
  }
  const points = Array.from(text);
  const offset = query.offset ?? 0;
  const limit = query.limit ?? 2048;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > points.length ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 4096
  )
    return unavailable("invalid-pagination");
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
  // JSON escaping, not just source bytes, counts toward the tool output cap.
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
