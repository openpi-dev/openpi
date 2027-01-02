import type { BigIntStats } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type {
  WebTranscriptArchiveFilter,
  WebTranscriptMatchSource,
  WebTranscriptSearchHit,
  WebTranscriptSearchMatch,
  WebTranscriptSearchSource,
} from "../protocol/types.ts";

export type {
  WebTranscriptArchiveFilter,
  WebTranscriptMatchSource,
  WebTranscriptSearchHit,
  WebTranscriptSearchMatch,
  WebTranscriptSearchSource,
} from "../protocol/types.ts";

import { WEB_TRANSCRIPT_SEARCH_MAX_QUERY_CHARACTERS } from "../protocol/types.ts";

export { WEB_TRANSCRIPT_SEARCH_MAX_QUERY_CHARACTERS };
export const WEB_TRANSCRIPT_SEARCH_MAX_FILES = 250;
export const WEB_TRANSCRIPT_SEARCH_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
export const WEB_TRANSCRIPT_SEARCH_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const WEB_TRANSCRIPT_SEARCH_MAX_LINE_BYTES = 256 * 1024;
export const WEB_TRANSCRIPT_SEARCH_MAX_RESULTS = 100;
export const WEB_TRANSCRIPT_SEARCH_MAX_SNIPPET_BYTES = 512;
export const WEB_TRANSCRIPT_SEARCH_MAX_DURATION_MS = 1_000;

const READ_CHUNK_BYTES = 64 * 1024;
const AUTH_BATCH_SIZE = 32;
const IO_CONCURRENCY = 8;
const MAX_CACHE_ENTRIES = 256;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_SINGLE_CACHE_ENTRY_BYTES = 4 * 1024 * 1024;
const TRANSCRIPT_CACHE_RACY_CLEAN_MS = 2_000;
const decoder = new TextDecoder("utf-8", { fatal: true });

export type WebTranscriptSearchPartialReason =
  | "file-limit"
  | "byte-limit"
  | "per-file-byte-limit"
  | "result-limit"
  | "time-limit"
  | "malformed-session"
  | "changed-session"
  | "unavailable-session"
  | "unauthorized-session";

export interface WebTranscriptSearchSession {
  id: string;
  name?: string;
  path: string;
  cwd: string;
  modified: string;
  source: WebTranscriptSearchSource;
  archived?: boolean;
}

export interface WebTranscriptSearchLimits {
  maxFiles: number;
  maxTotalBytes: number;
  maxFileBytes: number;
  maxLineBytes: number;
  maxResults: number;
  maxSnippetBytes: number;
  maxDurationMs: number;
}

export interface WebTranscriptSearchResponse {
  matches: WebTranscriptSearchMatch[];
  scannedFiles: number;
  scannedBytes: number;
  skippedFiles: number;
  malformedLines: number;
  partial: boolean;
  partialReasons: WebTranscriptSearchPartialReason[];
  limits: WebTranscriptSearchLimits;
}

export interface WebTranscriptSearchOptions {
  query: string;
  sessions: readonly WebTranscriptSearchSession[];
  allowedSessionRoots: readonly string[];
  allowedWorkspaces: readonly string[];
  includeArchived?: boolean;
  archiveFilter?: WebTranscriptArchiveFilter;
  signal?: AbortSignal;
  limits?: Partial<WebTranscriptSearchLimits>;
  now?: () => number;
}

interface SearchEvidence {
  source: WebTranscriptMatchSource;
  text: string;
  toolName?: string;
}

interface CachedEvidenceItem {
  messageId: string;
  turnId?: string;
  parentId?: string;
  timestamp?: string;
  timestampMs: number;
  source: WebTranscriptMatchSource;
  toolName?: string;
  text: string;
  normalizedText?: string;
  lineOffset: number;
}

interface CachedTranscriptFile {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  readLimit: number;
  maxLineBytes: number;
  bytes: number;
  truncated: boolean;
  malformedLines: number;
  headerSeen: boolean;
  headerType?: string;
  headerId?: string;
  headerRawCwd?: string;
  items: CachedEvidenceItem[];
  combinedNormalized: string;
  estimatedBytes: number;
}

interface RankedMatch {
  match: WebTranscriptSearchMatch;
  timestampMs: number;
}

interface FileScanResult {
  status: "ok";
  matches: RankedMatch[];
  matchedBeyondLimit: boolean;
  malformedLines: number;
  bytes: number;
  truncated: boolean;
}

interface FileScanFailure {
  status: "changed" | "unavailable" | "time";
  bytes: number;
}

const transcriptCache = new Map<string, CachedTranscriptFile>();
let transcriptCacheBytes = 0;

function isRacyClean(info: BigIntStats) {
  return Date.now() - Number(info.mtimeNs / 1_000_000n) > TRANSCRIPT_CACHE_RACY_CLEAN_MS;
}

function getCachedTranscript(
  canonicalPath: string,
  info: BigIntStats,
  readLimit: number,
  maxLineBytes: number,
): CachedTranscriptFile | undefined {
  if (!isRacyClean(info)) return undefined;
  const cached = transcriptCache.get(canonicalPath);
  if (!cached) return undefined;
  if (
    cached.dev !== info.dev ||
    cached.ino !== info.ino ||
    cached.size !== info.size ||
    cached.mtimeNs !== info.mtimeNs ||
    cached.ctimeNs !== info.ctimeNs ||
    cached.readLimit !== readLimit ||
    cached.maxLineBytes !== maxLineBytes
  ) {
    return undefined;
  }
  // Refresh LRU order.
  transcriptCache.delete(canonicalPath);
  transcriptCache.set(canonicalPath, cached);
  return cached;
}

function deleteCachedTranscript(canonicalPath: string) {
  const existing = transcriptCache.get(canonicalPath);
  if (!existing) return;
  transcriptCache.delete(canonicalPath);
  transcriptCacheBytes -= existing.estimatedBytes;
}

function setCachedTranscript(
  canonicalPath: string,
  entry: CachedTranscriptFile,
) {
  deleteCachedTranscript(canonicalPath);
  if (entry.estimatedBytes > MAX_SINGLE_CACHE_ENTRY_BYTES) return;
  transcriptCache.set(canonicalPath, entry);
  transcriptCacheBytes += entry.estimatedBytes;
  while (
    transcriptCache.size > MAX_CACHE_ENTRIES ||
    transcriptCacheBytes > MAX_CACHE_BYTES
  ) {
    const oldestKey = transcriptCache.keys().next().value;
    if (oldestKey === undefined) break;
    deleteCachedTranscript(oldestKey);
  }
}

const defaultLimits: WebTranscriptSearchLimits = {
  maxFiles: WEB_TRANSCRIPT_SEARCH_MAX_FILES,
  maxTotalBytes: WEB_TRANSCRIPT_SEARCH_MAX_TOTAL_BYTES,
  maxFileBytes: WEB_TRANSCRIPT_SEARCH_MAX_FILE_BYTES,
  maxLineBytes: WEB_TRANSCRIPT_SEARCH_MAX_LINE_BYTES,
  maxResults: WEB_TRANSCRIPT_SEARCH_MAX_RESULTS,
  maxSnippetBytes: WEB_TRANSCRIPT_SEARCH_MAX_SNIPPET_BYTES,
  maxDurationMs: WEB_TRANSCRIPT_SEARCH_MAX_DURATION_MS,
};

function boundedLimit(
  value: number | undefined,
  fallback: number,
  maximum: number,
) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("Transcript search limits must be positive integers");
  }
  return Math.min(value, maximum);
}

function searchLimits(
  requested: Partial<WebTranscriptSearchLimits> | undefined,
) {
  return {
    maxFiles: boundedLimit(
      requested?.maxFiles,
      defaultLimits.maxFiles,
      WEB_TRANSCRIPT_SEARCH_MAX_FILES,
    ),
    maxTotalBytes: boundedLimit(
      requested?.maxTotalBytes,
      defaultLimits.maxTotalBytes,
      WEB_TRANSCRIPT_SEARCH_MAX_TOTAL_BYTES,
    ),
    maxFileBytes: boundedLimit(
      requested?.maxFileBytes,
      defaultLimits.maxFileBytes,
      WEB_TRANSCRIPT_SEARCH_MAX_FILE_BYTES,
    ),
    maxLineBytes: boundedLimit(
      requested?.maxLineBytes,
      defaultLimits.maxLineBytes,
      WEB_TRANSCRIPT_SEARCH_MAX_LINE_BYTES,
    ),
    maxResults: boundedLimit(
      requested?.maxResults,
      defaultLimits.maxResults,
      WEB_TRANSCRIPT_SEARCH_MAX_RESULTS,
    ),
    maxSnippetBytes: boundedLimit(
      requested?.maxSnippetBytes,
      defaultLimits.maxSnippetBytes,
      WEB_TRANSCRIPT_SEARCH_MAX_SNIPPET_BYTES,
    ),
    maxDurationMs: boundedLimit(
      requested?.maxDurationMs,
      defaultLimits.maxDurationMs,
      WEB_TRANSCRIPT_SEARCH_MAX_DURATION_MS,
    ),
  } satisfies WebTranscriptSearchLimits;
}

function abortError(signal: AbortSignal) {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("Transcript search was cancelled.");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw abortError(signal);
}

function pathWithin(path: string, root: string) {
  const remainder = relative(root, path);
  return (
    remainder === "" ||
    (!remainder.startsWith(`..${sep}`) &&
      remainder !== ".." &&
      !isAbsolute(remainder))
  );
}

function isAsciiString(value: string) {
  for (let index = 0; index < value.length; index++) {
    if (value.charCodeAt(index) > 0x7f) return false;
  }
  return true;
}

function normalizeSearchText(value: string) {
  if (isAsciiString(value)) return value.toLowerCase();
  return value.normalize("NFKC").toLocaleLowerCase("en-US");
}

function queryTokens(query: string) {
  const trimmed = query.trim();
  if (!trimmed) throw new Error("Transcript search query must not be empty");
  if (trimmed.length > WEB_TRANSCRIPT_SEARCH_MAX_QUERY_CHARACTERS) {
    throw new Error(
      `Transcript search query must not exceed ${WEB_TRANSCRIPT_SEARCH_MAX_QUERY_CHARACTERS} characters`,
    );
  }
  return normalizeSearchText(trimmed).split(/\s+/u);
}

function textContent(value: unknown) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  let joined = "";
  for (let index = 0; index < value.length; index++) {
    const part = value[index];
    if (!part || typeof part !== "object" || Array.isArray(part)) continue;
    const record = part as Record<string, unknown>;
    if (record.type === "text" && typeof record.text === "string") {
      if (joined) joined += "\n";
      joined += record.text;
    }
  }
  return joined;
}

function messageEvidence(message: unknown): SearchEvidence[] {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return [];
  }
  const record = message as Record<string, unknown>;
  const role = record.role;
  if (role === "user" || role === "assistant") {
    const evidence: SearchEvidence[] = [];
    const text = textContent(record.content);
    if (text) evidence.push({ source: role, text });
    if (role === "assistant" && Array.isArray(record.content)) {
      for (const part of record.content) {
        if (!part || typeof part !== "object" || Array.isArray(part)) continue;
        const tool = part as Record<string, unknown>;
        if (tool.type !== "toolCall" || typeof tool.name !== "string") continue;
        evidence.push({
          source: "tool_call",
          toolName: tool.name,
          text: tool.name,
        });
      }
    }
    return evidence;
  }
  if (role !== "toolResult") return [];
  const toolName =
    typeof record.toolName === "string" ? record.toolName : undefined;
  // Tool output can contain credentials, paths, or other private payloads.
  // Keep only the stable, non-secret tool identity searchable.
  const text = toolName ?? "";
  return text
    ? [{ source: "tool_result", text, ...(toolName ? { toolName } : {}) }]
    : [];
}

function safePlainText(value: string) {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, " ")
    .replace(/[\u202a-\u202e\u2066-\u2069]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function utf8Prefix(value: string, maxBytes: number) {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const midpoint = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, midpoint), "utf8") <= maxBytes) {
      low = midpoint;
    } else {
      high = midpoint - 1;
    }
  }
  while (low > 0 && /[\uD800-\uDBFF]/u.test(value[low - 1] ?? "")) low--;
  return value.slice(0, low);
}

function utf8Suffix(value: string, maxBytes: number) {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const midpoint = Math.floor((low + high) / 2);
    if (Buffer.byteLength(value.slice(midpoint), "utf8") <= maxBytes) {
      high = midpoint;
    } else {
      low = midpoint + 1;
    }
  }
  while (low < value.length && /[\uDC00-\uDFFF]/u.test(value[low] ?? "")) low++;
  return value.slice(low);
}

function snippet(value: string, token: string, maxBytes: number) {
  const safe = safePlainText(value);
  if (Buffer.byteLength(safe, "utf8") <= maxBytes) {
    return { value: safe, truncated: false };
  }
  const normalized = normalizeSearchText(safe);
  const match = Math.max(0, normalized.indexOf(token));
  const before = safe.slice(0, match);
  const beforeContext = utf8Suffix(before, Math.floor(maxBytes / 3));
  const prefix = beforeContext.length < before.length ? "…" : "";
  const suffix = "…";
  const tailBudget = Math.max(
    1,
    maxBytes - Buffer.byteLength(prefix + beforeContext + suffix, "utf8"),
  );
  return {
    value: utf8Prefix(
      `${prefix}${beforeContext}${utf8Prefix(safe.slice(match), tailBudget)}${suffix}`,
      maxBytes,
    ),
    truncated: true,
  };
}

function parseTimestamp(value: unknown): { iso?: string; ms: number } {
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(value);
    const ms = date.getTime();
    return Number.isNaN(ms) ? { ms: 0 } : { iso: date.toISOString(), ms };
  }
  if (typeof value === "string") {
    const date = new Date(value);
    const ms = date.getTime();
    return Number.isNaN(ms) ? { ms: 0 } : { iso: date.toISOString(), ms };
  }
  return { ms: 0 };
}

function rankedMatchOrder(left: RankedMatch, right: RankedMatch) {
  const time = right.timestampMs - left.timestampMs;
  if (time !== 0) return time;
  const path = left.match.sessionPath.localeCompare(right.match.sessionPath);
  if (path !== 0) return path;
  if (left.match.lineOffset !== right.match.lineOffset) {
    return right.match.lineOffset - left.match.lineOffset;
  }
  return left.match.source.localeCompare(right.match.source);
}

function sameIdentity(before: BigIntStats, after: BigIntStats) {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

function matchCachedEntry(
  cached: CachedTranscriptFile,
  session: WebTranscriptSearchSession,
  canonicalPath: string,
  authorizedWorkspace: string,
  headerWorkspace: string | undefined,
  tokens: string[],
  limits: WebTranscriptSearchLimits,
): FileScanResult {
  const headerValid =
    cached.headerSeen &&
    cached.headerType === "session" &&
    cached.headerId === session.id &&
    headerWorkspace === authorizedWorkspace;
  const malformedLines =
    cached.malformedLines + (cached.headerSeen && !headerValid ? 1 : 0);
  if (!headerValid) {
    return {
      status: "ok",
      matches: [],
      matchedBeyondLimit: false,
      malformedLines,
      bytes: cached.bytes,
      truncated: cached.truncated,
    };
  }
  // Fast whole-file negative pre-filter before inspecting individual entries.
  for (let index = 0; index < tokens.length; index++) {
    if (!cached.combinedNormalized.includes(tokens[index]!)) {
      return {
        status: "ok",
        matches: [],
        matchedBeyondLimit: false,
        malformedLines,
        bytes: cached.bytes,
        truncated: cached.truncated,
      };
    }
  }

  const matched: RankedMatch[] = [];
  const firstToken = tokens[0]!;
  const sessionName = session.name ? session.name.slice(0, 160) : undefined;
  const archived =
    typeof session.archived === "boolean" ? session.archived : undefined;

  for (let index = 0; index < cached.items.length; index++) {
    const item = cached.items[index]!;
    let searchable = item.normalizedText;
    if (searchable === undefined) {
      searchable = normalizeSearchText(item.text);
      item.normalizedText = searchable;
    }
    let allMatch = true;
    for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex++) {
      if (!searchable.includes(tokens[tokenIndex]!)) {
        allMatch = false;
        break;
      }
    }
    if (!allMatch) continue;
    const projected = snippet(item.text, firstToken, limits.maxSnippetBytes);
    matched.push({
      timestampMs: item.timestampMs,
      match: {
        sessionId: session.id,
        sessionPath: canonicalPath,
        workspace: authorizedWorkspace,
        sessionSource: session.source,
        ...(archived !== undefined ? { archived } : {}),
        ...(sessionName !== undefined ? { sessionName } : {}),
        messageId: item.messageId,
        ...(item.turnId ? { turnId: item.turnId } : {}),
        ...(item.parentId ? { parentId: item.parentId } : {}),
        ...(item.timestamp ? { timestamp: item.timestamp } : {}),
        source: item.source,
        ...(item.toolName ? { toolName: item.toolName } : {}),
        snippet: projected.value,
        snippetFormat: "plain-text",
        snippetTruncated: projected.truncated,
        lineOffset: item.lineOffset,
      },
    });
  }

  let matchedBeyondLimit = false;
  if (matched.length > limits.maxResults) {
    matched.sort(rankedMatchOrder);
    matched.length = limits.maxResults;
    matchedBeyondLimit = true;
  }

  return {
    status: "ok",
    matches: matched,
    matchedBeyondLimit,
    malformedLines,
    bytes: cached.bytes,
    truncated: cached.truncated,
  };
}

async function scanSessionFile(
  session: WebTranscriptSearchSession,
  canonicalPath: string,
  authorizedIdentity: BigIntStats,
  authorizedWorkspace: string,
  tokens: string[],
  byteBudget: number,
  limits: WebTranscriptSearchLimits,
  signal: AbortSignal | undefined,
  expired: () => boolean,
  resolveRealpath: (path: string) => Promise<string | undefined>,
): Promise<FileScanResult | FileScanFailure> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let bytesConsumed = 0;
  try {
    throwIfAborted(signal);
    if (expired()) return { status: "time", bytes: 0 };
    const beforePath = await stat(canonicalPath, { bigint: true });
    if (!sameIdentity(authorizedIdentity, beforePath)) {
      deleteCachedTranscript(canonicalPath);
      return { status: "changed", bytes: 0 };
    }
    const fileSize = Number(beforePath.size);
    const readLimit = Math.min(fileSize, byteBudget, limits.maxFileBytes);
    const cached = getCachedTranscript(
      canonicalPath,
      beforePath,
      readLimit,
      limits.maxLineBytes,
    );
    if (cached) {
      const headerWorkspace =
        cached.headerRawCwd && isAbsolute(cached.headerRawCwd)
          ? await resolveRealpath(cached.headerRawCwd)
          : undefined;
      return matchCachedEntry(
        cached,
        session,
        canonicalPath,
        authorizedWorkspace,
        headerWorkspace,
        tokens,
        limits,
      );
    }

    handle = await open(canonicalPath, "r");
    const before = await handle.stat({ bigint: true });
    if (
      !sameIdentity(authorizedIdentity, before) ||
      !sameIdentity(beforePath, before)
    ) {
      deleteCachedTranscript(canonicalPath);
      return { status: "changed", bytes: bytesConsumed };
    }

    const turnByEntry = new Map<string, string>();
    const items: CachedEvidenceItem[] = [];
    const textParts: string[] = [];
    let estimatedBytes = 256;
    let malformedLines = 0;
    let position = 0;
    let pending = Buffer.alloc(0);
    let pendingOffset = 0;
    let discardingLine = false;
    let headerSeen = false;
    let headerType: string | undefined;
    let headerId: string | undefined;
    let headerRawCwd: string | undefined;
    let headerIsSession = false;
    const readBuf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, readLimit)));

    const processLine = (bytes: Buffer, lineOffset: number) => {
      if (bytes.length > 0 && bytes[bytes.length - 1] === 0x0d) {
        bytes = bytes.subarray(0, -1);
      }
      if (bytes.length === 0) return;
      if (bytes.length > limits.maxLineBytes) {
        malformedLines++;
        return;
      }
      let value: unknown;
      try {
        value = JSON.parse(decoder.decode(bytes));
      } catch {
        malformedLines++;
        return;
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        malformedLines++;
        return;
      }
      const entry = value as Record<string, unknown>;
      if (!headerSeen) {
        headerSeen = true;
        headerType = typeof entry.type === "string" ? entry.type : undefined;
        headerId = typeof entry.id === "string" ? entry.id : undefined;
        headerRawCwd = typeof entry.cwd === "string" ? entry.cwd : undefined;
        headerIsSession = headerType === "session" && headerId !== undefined;
        return;
      }
      if (!headerIsSession) return;
      if (
        typeof entry.id !== "string" ||
        (entry.parentId !== null && typeof entry.parentId !== "string")
      ) {
        return;
      }
      const parentId =
        typeof entry.parentId === "string" ? entry.parentId : undefined;
      const message = entry.message as Record<string, unknown> | undefined;
      const isUser = message?.role === "user";
      const turnId = isUser
        ? entry.id
        : parentId
          ? turnByEntry.get(parentId)
          : undefined;
      if (turnId) turnByEntry.set(entry.id, turnId);
      if (entry.type !== "message") return;
      const evidenceList = messageEvidence(entry.message);
      if (evidenceList.length === 0) return;
      const parsedTime = parseTimestamp(message?.timestamp ?? entry.timestamp);
      for (let idx = 0; idx < evidenceList.length; idx++) {
        const evidence = evidenceList[idx]!;
        textParts.push(evidence.text);
        estimatedBytes += evidence.text.length * 4 + 128;
        items.push({
          messageId: entry.id,
          ...(turnId ? { turnId } : {}),
          ...(parentId ? { parentId } : {}),
          ...(parsedTime.iso ? { timestamp: parsedTime.iso } : {}),
          timestampMs: parsedTime.ms,
          source: evidence.source,
          ...(evidence.toolName ? { toolName: evidence.toolName } : {}),
          text: evidence.text,
          lineOffset,
        });
      }
    };

    while (position < readLimit) {
      throwIfAborted(signal);
      if (expired()) return { status: "time", bytes: bytesConsumed };
      const size = Math.min(readBuf.length, readLimit - position);
      const { bytesRead } = await handle.read(readBuf, 0, size, position);
      bytesConsumed += bytesRead;
      if (bytesRead !== size) {
        return { status: "changed", bytes: bytesConsumed };
      }
      const chunk = readBuf.subarray(0, bytesRead);
      const combined =
        pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      let lineStart = 0;
      let newlineIndex = combined.indexOf(0x0a, lineStart);
      while (newlineIndex !== -1) {
        if (expired()) return { status: "time", bytes: bytesConsumed };
        if (!discardingLine) {
          processLine(
            combined.subarray(lineStart, newlineIndex),
            pendingOffset + lineStart,
          );
        }
        discardingLine = false;
        lineStart = newlineIndex + 1;
        newlineIndex = combined.indexOf(0x0a, lineStart);
      }
      if (lineStart < combined.length) {
        const remainderLen = combined.length - lineStart;
        if (remainderLen > limits.maxLineBytes) {
          malformedLines++;
          pending = Buffer.alloc(0);
          pendingOffset = position + bytesRead;
          discardingLine = true;
        } else {
          pending = Buffer.from(combined.subarray(lineStart));
          pendingOffset = position + bytesRead - pending.length;
        }
      } else {
        pending = Buffer.alloc(0);
        pendingOffset = position + bytesRead;
      }
      position += bytesRead;
    }
    if (!discardingLine && readLimit === fileSize && pending.length > 0) {
      processLine(pending, pendingOffset);
    }
    if (!headerSeen) malformedLines++;
    let afterPath: BigIntStats;
    try {
      afterPath = await stat(canonicalPath, { bigint: true });
    } catch {
      deleteCachedTranscript(canonicalPath);
      return { status: "changed", bytes: bytesConsumed };
    }
    const after = await handle.stat({ bigint: true });
    if (!sameIdentity(before, after) || !sameIdentity(after, afterPath)) {
      deleteCachedTranscript(canonicalPath);
      return { status: "changed", bytes: bytesConsumed };
    }

    const combinedNormalized =
      textParts.length > 0 ? normalizeSearchText(textParts.join("\0")) : "";
    const parsedFile: CachedTranscriptFile = {
      dev: after.dev,
      ino: after.ino,
      size: after.size,
      mtimeNs: after.mtimeNs,
      ctimeNs: after.ctimeNs,
      readLimit,
      maxLineBytes: limits.maxLineBytes,
      bytes: bytesConsumed,
      truncated: readLimit < fileSize,
      malformedLines,
      headerSeen,
      headerType,
      headerId,
      headerRawCwd,
      items,
      combinedNormalized,
      estimatedBytes,
    };
    if (isRacyClean(after)) {
      setCachedTranscript(canonicalPath, parsedFile);
    } else {
      deleteCachedTranscript(canonicalPath);
    }

    const headerWorkspace =
      headerRawCwd && isAbsolute(headerRawCwd)
        ? await resolveRealpath(headerRawCwd)
        : undefined;
    return matchCachedEntry(
      parsedFile,
      session,
      canonicalPath,
      authorizedWorkspace,
      headerWorkspace,
      tokens,
      limits,
    );
  } catch (error) {
    if (typeof (error as NodeJS.ErrnoException).code === "string") {
      deleteCachedTranscript(canonicalPath);
      return { status: "unavailable", bytes: bytesConsumed };
    }
    throw error;
  } finally {
    await handle?.close();
  }
}

type AuthorizedSession =
  | {
      status: "ok";
      session: WebTranscriptSearchSession;
      canonicalPath: string;
      info: BigIntStats;
      authorizedWorkspace: string;
    }
  | {
      status: "skip";
      reason: "unauthorized-session" | "unavailable-session";
    };

/**
 * Search a caller-authorized Session catalog without discovering additional
 * paths. The catalog, content reads, retained matches, and elapsed time are all
 * bounded independently; Session files remain the source of truth.
 */
export async function searchWebTranscripts(
  options: WebTranscriptSearchOptions,
): Promise<WebTranscriptSearchResponse> {
  const tokens = queryTokens(options.query);
  const limits = searchLimits(options.limits);
  const now = options.now ?? (() => performance.now());
  const startedAt = now();
  const expired = () => now() - startedAt >= limits.maxDurationMs;
  const reasons = new Set<WebTranscriptSearchPartialReason>();
  const allMatches: RankedMatch[] = [];
  const requestedSessionRoots = options.allowedSessionRoots.map((root) =>
    resolve(root),
  );
  const sessionRoots = await Promise.all(
    requestedSessionRoots.map((root) => realpath(root)),
  );
  const realpathCache = new Map<string, Promise<string | undefined>>();
  const resolveRealpath = (path: string) => {
    let promise = realpathCache.get(path);
    if (!promise) {
      promise = realpath(path).catch(() => undefined);
      realpathCache.set(path, promise);
    }
    return promise;
  };
  const workspaces = new Set(
    (
      await Promise.all(
        options.allowedWorkspaces.map((path) => resolveRealpath(path)),
      )
    ).filter((path): path is string => path !== undefined),
  );
  const archiveFilter: WebTranscriptArchiveFilter =
    options.archiveFilter ??
    (options.includeArchived === true ? "all" : "exclude");
  const filteredSessions = options.sessions.filter((session) => {
    if (archiveFilter === "only") return session.archived === true;
    if (archiveFilter === "all") return true;
    return session.archived !== true;
  });
  if (filteredSessions.length > limits.maxFiles) reasons.add("file-limit");
  const sessions = filteredSessions
    .sort((left, right) => {
      const modified =
        (Date.parse(right.modified) || 0) - (Date.parse(left.modified) || 0);
      return modified || left.path.localeCompare(right.path);
    })
    .slice(0, limits.maxFiles);
  let scannedFiles = 0;
  let scannedBytes = 0;
  let skippedFiles = 0;
  let malformedLines = 0;

  const authorizeSession = async (
    session: WebTranscriptSearchSession,
  ): Promise<AuthorizedSession> => {
    throwIfAborted(options.signal);
    const authorizedWorkspace = isAbsolute(session.cwd)
      ? await resolveRealpath(session.cwd)
      : undefined;
    if (!authorizedWorkspace || !workspaces.has(authorizedWorkspace)) {
      return { status: "skip", reason: "unauthorized-session" };
    }
    const candidate = resolve(session.path);
    if (!requestedSessionRoots.some((root) => pathWithin(candidate, root))) {
      return { status: "skip", reason: "unauthorized-session" };
    }
    let info: BigIntStats;
    let canonicalPath: string;
    try {
      info = await lstat(candidate, { bigint: true });
      if (!info.isFile() || info.isSymbolicLink()) {
        return { status: "skip", reason: "unauthorized-session" };
      }
      canonicalPath = await realpath(candidate);
    } catch {
      return { status: "skip", reason: "unavailable-session" };
    }
    if (!sessionRoots.some((root) => pathWithin(canonicalPath, root))) {
      return { status: "skip", reason: "unauthorized-session" };
    }
    return {
      status: "ok",
      session,
      canonicalPath,
      info,
      authorizedWorkspace,
    };
  };

  const applyScanResult = (
    scanned: FileScanResult | FileScanFailure,
    budget: number,
  ) => {
    scannedBytes += scanned.bytes;
    if (scanned.status !== "ok") {
      if (scannedBytes >= limits.maxTotalBytes) reasons.add("byte-limit");
      if (scanned.status === "time") {
        reasons.add("time-limit");
        return false;
      }
      skippedFiles++;
      reasons.add(
        scanned.status === "changed"
          ? "changed-session"
          : "unavailable-session",
      );
      return true;
    }
    scannedFiles++;
    malformedLines += scanned.malformedLines;
    if (scanned.malformedLines > 0) reasons.add("malformed-session");
    if (scanned.truncated) {
      reasons.add(
        budget < limits.maxFileBytes || scannedBytes >= limits.maxTotalBytes
          ? "byte-limit"
          : "per-file-byte-limit",
      );
    }
    if (scanned.matchedBeyondLimit) reasons.add("result-limit");
    for (let m = 0; m < scanned.matches.length; m++) {
      allMatches.push(scanned.matches[m]!);
    }
    return true;
  };

  let stopSearch = false;
  for (
    let batchStart = 0;
    batchStart < sessions.length && !stopSearch;
    batchStart += AUTH_BATCH_SIZE
  ) {
    throwIfAborted(options.signal);
    if (expired()) {
      reasons.add("time-limit");
      break;
    }
    const batchEnd = Math.min(sessions.length, batchStart + AUTH_BATCH_SIZE);
    const batch = sessions.slice(batchStart, batchEnd);
    const authorizedBatch = await Promise.all(batch.map(authorizeSession));
    throwIfAborted(options.signal);

    // Only parallelize a contiguous prefix whose cumulative expected reads fit
    // strictly within maxTotalBytes, so an earlier unavailable/changed file can
    // never cause a later file to receive a speculatively truncated budget.
    const parallelScanIndices: number[] = [];
    let projectedBytes = scannedBytes;
    let sequentialStart = authorizedBatch.length;
    for (let index = 0; index < authorizedBatch.length; index++) {
      const auth = authorizedBatch[index]!;
      if (auth.status === "skip") continue;
      const expectedRead = Math.min(Number(auth.info.size), limits.maxFileBytes);
      if (projectedBytes + expectedRead > limits.maxTotalBytes) {
        sequentialStart = index;
        break;
      }
      projectedBytes += expectedRead;
      parallelScanIndices.push(index);
    }

    const parallelResults = new Array<
      FileScanResult | FileScanFailure | undefined
    >(sequentialStart);
    let nextScanCursor = 0;
    const workerCount = Math.min(IO_CONCURRENCY, parallelScanIndices.length);
    if (workerCount > 0) {
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (nextScanCursor < parallelScanIndices.length) {
            const authIndex = parallelScanIndices[nextScanCursor++]!;
            const auth = authorizedBatch[authIndex] as Extract<
              AuthorizedSession,
              { status: "ok" }
            >;
            parallelResults[authIndex] = await scanSessionFile(
              auth.session,
              auth.canonicalPath,
              auth.info,
              auth.authorizedWorkspace,
              tokens,
              limits.maxFileBytes,
              limits,
              options.signal,
              expired,
              resolveRealpath,
            );
          }
        }),
      );
    }

    for (let index = 0; index < sequentialStart; index++) {
      const auth = authorizedBatch[index]!;
      if (auth.status === "skip") {
        skippedFiles++;
        reasons.add(auth.reason);
        continue;
      }
      if (!applyScanResult(parallelResults[index]!, limits.maxFileBytes)) {
        stopSearch = true;
        break;
      }
    }

    for (
      let index = sequentialStart;
      index < authorizedBatch.length && !stopSearch;
      index++
    ) {
      throwIfAborted(options.signal);
      if (expired()) {
        reasons.add("time-limit");
        stopSearch = true;
        break;
      }
      const auth = authorizedBatch[index]!;
      if (auth.status === "skip") {
        skippedFiles++;
        reasons.add(auth.reason);
        continue;
      }
      const remainingBytes = limits.maxTotalBytes - scannedBytes;
      if (remainingBytes <= 0) {
        reasons.add("byte-limit");
        stopSearch = true;
        break;
      }
      const budget = Math.min(remainingBytes, limits.maxFileBytes);
      const scanned = await scanSessionFile(
        auth.session,
        auth.canonicalPath,
        auth.info,
        auth.authorizedWorkspace,
        tokens,
        budget,
        limits,
        options.signal,
        expired,
        resolveRealpath,
      );
      if (!applyScanResult(scanned, budget)) {
        stopSearch = true;
        break;
      }
    }
  }

  allMatches.sort(rankedMatchOrder);
  if (allMatches.length > limits.maxResults) {
    reasons.add("result-limit");
    allMatches.length = limits.maxResults;
  }

  return {
    matches: allMatches.map((item) => item.match),
    scannedFiles,
    scannedBytes,
    skippedFiles,
    malformedLines,
    partial: reasons.size > 0,
    partialReasons: [...reasons],
    limits,
  };
}
