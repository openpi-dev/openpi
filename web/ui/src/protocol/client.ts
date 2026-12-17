import type {
  TurnUndoRequest,
  TurnUndoResult,
} from "../../../protocol/turn-undo.ts";
import type {
  WebCapabilityActionRequest,
  WebExploreSummary,
  WebSubagentDetail,
  WebWorkflowAgentDetail,
} from "../../../../extensions/shared/web-observer-registry.ts";
import {
  ARTIFACT_MAX_BYTES,
  type ArtifactMetadata,
  type ArtifactPreview,
  type WorkspaceFileListing,
  type WorkspaceFileMutation,
  type WorkspaceFileMutationResult,
  type WorkspaceTrashListing,
} from "../../../protocol/artifacts.ts";
import type {
  WebPromptFilesResponse,
  WebPromptFileUpload,
} from "../../../protocol/prompt-files.ts";
import type { WebProviderLogin } from "../../../protocol/provider-login.ts";
import {
  type WebQuestionAnswers,
  type WebQuestionReceipt,
  type WebQuestionRequest,
} from "../../../protocol/questions.ts";
import type { WebSessionSources } from "../../../protocol/session-sources.ts";
import type { WebTurnChangesResult } from "../../../protocol/turn-changes.ts";
import {
  WEB_MAX_MODEL_SEARCH_RESULTS,
  type WebArchivedSessionQuery,
  type WebCommandDiscoveryResult,
  type WebGitReviewResult,
  type WebHistoryAnchor,
  type WebInteractiveTerminal,
  type WebInteractiveTerminalEvent,
  type WebModelSearchResult,
  type WebModelSummary,
  type WebPromptAdmissionState,
  type WebPromptDelivery,
  type WebPromptIdentity,
  type WebPromptImage,
  type WebSessionHistoryPage,
  type WebSessionProjection,
  type WebSessionPromptHistoryPage,
  type WebSessionPromptPreview,
  type WebSessionSummary,
  type WebSettingsCatalog,
  type WebSettingsPreferencesPatch,
  type WebSidebarPinTarget,
  type WebSnapshot,
  type WebThinkingState,
  type WebTranscriptArchiveFilter,
} from "../../../protocol/types.ts";
import type { WebProjectTrustStatus } from "../../../runtime/trust-status.ts";
import type {
  WebModelConfiguration,
  WebModelConfigurations,
  WebModelDefaults,
  WebProviderAuthProjection,
  WebRetainedWorktrees,
  WebSessionDeleteRequest,
  WebSessionDeleteResult,
  WebSessionForkOptions,
  WebSessionForkRequest,
  WebSessionForkResult,
  WebWorktreeReleaseRequest,
  WebWorktreeReleaseResult,
} from "../../../runtime/types.ts";
import type { WebTranscriptSearchResponse } from "../../../search/transcript-search.ts";

const tokenStorageKey = "openpi.web.token";

import { controllerIdentity } from "./controller.ts";

export class WebApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "WebApiError";
  }
}

function readToken() {
  const pageToken = document.querySelector<HTMLMetaElement>(
    'meta[name="openpi-web-token"]',
  )?.content;
  const fragmentToken = new URLSearchParams(location.hash.slice(1)).get(
    "token",
  );
  const token =
    pageToken && /^[a-f0-9]{64}$/i.test(pageToken) ? pageToken : fragmentToken;
  if (fragmentToken)
    history.replaceState(null, "", `${location.pathname}${location.search}`);
  if (token) {
    try {
      window.sessionStorage.setItem(tokenStorageKey, token);
    } catch {}
    return token;
  }
  try {
    return window.sessionStorage.getItem(tokenStorageKey);
  } catch {
    return null;
  }
}

export interface CommandReceipt {
  id: string;
  accepted: boolean;
  state?: Exclude<WebPromptAdmissionState, "unknown">;
  pendingFollowUps?: number;
  pendingSteering?: number;
  delivery?: "prompt" | "followUp" | "steer";
}

export interface SessionMutationResult {
  cancelled?: boolean;
  path?: string;
  sessionPath?: string;
}

export interface ArchivedSessionPage {
  sessions: Omit<
    WebSessionSummary,
    "source" | "origin" | "controller" | "readOnly"
  >[];
  nextCursor?: string;
  truncation: {
    truncated: boolean;
    matchesOmitted: number;
    recordsUnscanned: number;
    maxPageSize: number;
    maxScanned: number;
  };
}

export interface SessionCreationResult {
  cancelled: boolean;
  commandId: string;
  sessionId: string;
  sessionPath?: string;
}

export interface WorkspaceSelectionResult {
  cancelled?: boolean;
  path?: string;
}

export class WebClient {
  readonly token = readToken();
  async headers(json = false) {
    return {
      Authorization: `Bearer ${this.token ?? ""}`,
      "X-OpenPI-Web-Controller": await controllerIdentity(),
      ...(json ? { "Content-Type": "application/json" } : {}),
    };
  }

  async request<T>(
    path: string,
    options: RequestInit & { timeoutMs?: number; timeoutMessage?: string } = {},
  ) {
    const {
      timeoutMs = 15_000,
      timeoutMessage = "Request timed out. Please try again.",
      ...requestOptions
    } = options;
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort();
    if (options.signal?.aborted) abort();
    options.signal?.addEventListener("abort", abort, { once: true });
    const timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const response = await fetch(path, {
        ...requestOptions,
        signal: controller.signal,
        headers: {
          ...(await this.headers(Boolean(options.body))),
          ...options.headers,
        },
      });
      const body = (await response.json()) as {
        error?: string;
        code?: string;
      } & T;
      if (controller.signal.aborted) throw new Error("Request aborted");
      if (
        path === "/api/turn-undo" &&
        response.status === 409 &&
        "refused" in body
      )
        return body as T;
      if (!response.ok)
        throw new WebApiError(
          body.error || `Request failed (${response.status})`,
          response.status,
          body.code,
        );
      return body as T;
    } catch (error) {
      if (timedOut) throw new Error(timeoutMessage);
      throw error;
    } finally {
      window.clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
    }
  }

  shutdown() {
    return this.request<{ accepted: boolean }>("/api/shutdown", {
      method: "POST",
    });
  }

  snapshot(
    path?: string | null,
    historyAnchor?: WebHistoryAnchor,
    expectedSessionId?: string,
  ) {
    const query = new URLSearchParams();
    if (path) query.set("path", path);
    if (expectedSessionId) query.set("sessionId", expectedSessionId);
    if (historyAnchor && historyAnchor.sessionPath === path) {
      query.set("historyAnchor", historyAnchor.entryId);
      query.set("historySessionId", historyAnchor.sessionId);
    }
    const suffix = query.size ? `?${query}` : "";
    return this.request<WebSnapshot>(`/api/snapshot${suffix}`);
  }

  searchTranscripts(
    query: string,
    options: {
      archiveFilter?: WebTranscriptArchiveFilter;
      includeArchived?: boolean;
      signal?: AbortSignal;
    } = {},
  ) {
    const params = new URLSearchParams({ q: query });
    if (options.archiveFilter !== undefined) {
      params.set("archiveFilter", options.archiveFilter);
      if (options.archiveFilter !== "exclude") {
        params.set("includeArchived", "1");
      }
    } else if (options.includeArchived) {
      params.set("includeArchived", "1");
    }
    return this.request<WebTranscriptSearchResponse>(
      `/api/sessions/search?${params}`,
      { signal: options.signal },
    );
  }

  async sessionMessageWindow(anchor: WebHistoryAnchor, signal?: AbortSignal) {
    const result = await this.request<{ session: WebSessionProjection }>(
      `/api/session/message-window?${new URLSearchParams({ sessionId: anchor.sessionId, path: anchor.sessionPath, entryId: anchor.entryId })}`,
      { signal },
    );
    return result.session;
  }

  async sessionHistory(
    anchor: WebHistoryAnchor,
    beforeEntryId: string,
    signal: AbortSignal,
  ) {
    const result = await this.request<{ session: WebSessionHistoryPage }>(
      `/api/session/history?${new URLSearchParams({ sessionId: anchor.sessionId, path: anchor.sessionPath, anchorEntryId: anchor.entryId, beforeEntryId })}`,
      { signal, timeoutMessage: "History request timed out. Please retry." },
    );
    return result.session;
  }

  sessionPromptHistory(
    anchor: WebHistoryAnchor,
    beforeEntryId: string | null,
    signal: AbortSignal,
  ) {
    return this.request<WebSessionPromptHistoryPage>(
      `/api/session/prompt-history?${new URLSearchParams({
        sessionId: anchor.sessionId,
        path: anchor.sessionPath,
        anchorEntryId: anchor.entryId,
        ...(beforeEntryId === null ? {} : { beforeEntryId }),
      })}`,
      {
        signal,
        timeoutMessage: "Prompt history request timed out. Please retry.",
      },
    );
  }

  sessionPromptPreview(
    anchor: WebHistoryAnchor,
    entryId: string,
    signal: AbortSignal,
  ) {
    return this.request<WebSessionPromptPreview>(
      `/api/session/prompt-preview?${new URLSearchParams({
        sessionId: anchor.sessionId,
        path: anchor.sessionPath,
        anchorEntryId: anchor.entryId,
        entryId,
      })}`,
      {
        signal,
        timeoutMessage: "Prompt preview request timed out. Please retry.",
      },
    );
  }

  sessionItem(
    sessionId: string,
    sessionPath: string,
    entryId: string,
    cursor: number,
    signal: AbortSignal,
    purpose?: "plan" | "thinking",
    partIndex?: number,
  ) {
    return this.request<{
      entryId: string;
      text: string;
      nextCursor: number | null;
      totalChars: number;
      planStatus?: "ready";
      partIndex?: number;
    }>(
      `/api/session/item?${new URLSearchParams({ sessionId, sessionPath, entryId, cursor: String(cursor), ...(purpose ? { purpose } : {}), ...(partIndex !== undefined ? { partIndex: String(partIndex) } : {}) })}`,
      { signal, timeoutMessage: "Message request timed out. Please retry." },
    );
  }

  turnUndo(body: TurnUndoRequest) {
    return this.request<TurnUndoResult>("/api/turn-undo", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  turnChanges(
    sessionId: string,
    sessionPath: string,
    promptEntryId: string,
    signal: AbortSignal,
    filePath?: string,
  ) {
    return this.request<WebTurnChangesResult>(
      `/api/turn-changes?${new URLSearchParams({ sessionId, sessionPath, promptEntryId, ...(filePath ? { filePath } : {}) })}`,
      {
        signal,
        timeoutMessage: "Turn changes request timed out. Please retry.",
      },
    );
  }

  gitReview(
    sessionId: string,
    path: string,
    signal?: AbortSignal,
    options?: {
      source: import("../../../protocol/types.ts").WebGitReviewSource;
      file?: string;
      offset?: string;
      revision?: string;
      baseRef?: string;
    },
  ) {
    return this.request<WebGitReviewResult>(
      `/api/git-review?${new URLSearchParams({ sessionId, path, ...options })}`,
      { signal, timeoutMessage: "Git review timed out. Please retry." },
    );
  }

  workspaceFiles(
    sessionId: string,
    sessionPath: string,
    path: string,
    query: string,
    signal: AbortSignal,
    cursor?: string,
  ) {
    return this.request<WorkspaceFileListing>(
      `/api/artifacts/files?${new URLSearchParams({ sessionId, sessionPath, path: encodeURI(path), query, ...(cursor ? { cursor } : {}) })}`,
      { signal },
    );
  }

  releaseFileListing(cursor: string) {
    return this.request(
      `/api/artifacts/files?${new URLSearchParams({ cursor })}`,
      { method: "DELETE" },
    );
  }

  mutateWorkspaceFile(
    sessionId: string,
    sessionPath: string,
    mutation: WorkspaceFileMutation,
  ) {
    return this.request<WorkspaceFileMutationResult>("/api/files/mutate", {
      method: "POST",
      body: JSON.stringify({
        sessionId,
        sessionPath,
        access: "write-workspace-file",
        kind: mutation.kind,
        ...(mutation.kind === "restore"
          ? { id: mutation.id, identity: mutation.identity }
          : mutation.kind === "trash"
            ? { path: encodeURI(mutation.path), identity: mutation.identity }
            : {
                directory: encodeURI(mutation.directory),
                name: mutation.name,
                ...(mutation.kind === "move"
                  ? {
                      path: encodeURI(mutation.path),
                      identity: mutation.identity,
                    }
                  : {}),
                ...(mutation.kind === "import-file"
                  ? {
                      data: mutation.data,
                      ...(mutation.createParents
                        ? { createParents: true }
                        : {}),
                    }
                  : {}),
              }),
      }),
    });
  }

  workspaceTrash(
    sessionId: string,
    sessionPath: string,
    signal?: AbortSignal,
    cursor?: string,
  ) {
    return this.request<WorkspaceTrashListing>(
      `/api/artifacts/trash?${new URLSearchParams({ sessionId, sessionPath, ...(cursor ? { cursor } : {}) })}`,
      { signal },
    );
  }

  resolveArtifact(
    sessionId: string,
    reference: string,
    parent?: string,
    signal?: AbortSignal,
  ) {
    return this.request<{ handle: string }>("/api/artifacts/resolve", {
      method: "POST",
      body: JSON.stringify({
        sessionId,
        reference,
        parent,
        access: "read-file",
      }),
      signal,
    });
  }

  artifactMetadata(sessionId: string, handle: string, signal?: AbortSignal) {
    return this.request<{ identity: string }>(
      `/api/artifacts/content?${new URLSearchParams({ sessionId, handle, metadata: "1" })}`,
      { signal },
    );
  }

  artifactPreview(
    sessionId: string,
    handle: string,
    signal?: AbortSignal,
    page?: { offset: number; revision: string },
  ) {
    return this.request<ArtifactPreview>(
      `/api/artifacts/content?${new URLSearchParams({ sessionId, handle, ...(page ? { offset: String(page.offset), revision: page.revision } : {}) })}`,
      { signal },
    );
  }

  authorizeArtifact(
    sessionId: string,
    reference: string,
    signal?: AbortSignal,
  ) {
    return this.request<{ handle: string }>("/api/artifacts/authorize-file", {
      method: "POST",
      body: JSON.stringify({
        sessionId,
        reference,
        access: "read-external-file",
      }),
      signal,
    });
  }

  releaseArtifact(sessionId: string, handle: string) {
    return this.request(
      "/api/artifacts/content?" + new URLSearchParams({ sessionId, handle }),
      { method: "DELETE" },
    );
  }

  saveArtifact(artifact: ArtifactMetadata, revision: string, text: string) {
    return this.request<{ revision: string }>("/api/artifacts/save", {
      method: "POST",
      body: JSON.stringify({
        sessionId: artifact.sessionId,
        handle: artifact.handle,
        revision,
        text,
        access: "write-workspace-file",
      }),
    });
  }

  async downloadArtifact(
    artifact: Pick<ArtifactMetadata, "sessionId" | "handle" | "revision">,
    signal: AbortSignal,
  ) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const timer = window.setTimeout(abort, 15_000);
    try {
      const response = await fetch(
        `/api/artifacts/content?${new URLSearchParams({ sessionId: artifact.sessionId, handle: artifact.handle, revision: artifact.revision, download: "1" })}`,
        { headers: await this.headers(), signal: controller.signal },
      );
      if (!response.ok) {
        const body = (await response.json()) as {
          error?: string;
          code?: string;
        };
        throw new WebApiError(
          body.error || "Download failed",
          response.status,
          body.code,
        );
      }
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Download body unavailable");
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      let total = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > ARTIFACT_MAX_BYTES)
            throw new Error("Download exceeds the 20 MiB limit");
          chunks.push(new Uint8Array(value));
        }
      } finally {
        await reader.cancel();
      }
      return new Blob(chunks, { type: "application/octet-stream" });
    } finally {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }

  chooseWorkspace() {
    return this.request<WorkspaceSelectionResult>("/api/workspaces/select", {
      method: "POST",
    });
  }

  createInteractiveTerminal(
    sessionId: string,
    cols: number,
    rows: number,
    signal?: AbortSignal,
    createKey?: string,
  ) {
    return this.request<WebInteractiveTerminal>("/api/terminal", {
      method: "POST",
      body: JSON.stringify({
        sessionId,
        cols,
        rows,
        ...(createKey ? { createKey } : {}),
      }),
      signal,
    });
  }

  interactiveTerminal(sessionId: string, id: string, signal?: AbortSignal) {
    return this.request<WebInteractiveTerminal>(
      `/api/terminal?${new URLSearchParams({ sessionId, id })}`,
      { signal },
    );
  }

  closeInteractiveTerminal(sessionId: string, id: string) {
    return this.request<{ closed: true }>(
      `/api/terminal?${new URLSearchParams({ sessionId, id })}`,
      { method: "DELETE" },
    );
  }

  writeInteractiveTerminal(sessionId: string, id: string, data: string) {
    return this.request<{ written: true }>("/api/terminal/input", {
      method: "POST",
      body: JSON.stringify({ sessionId, id, data }),
    });
  }

  resizeInteractiveTerminal(
    sessionId: string,
    id: string,
    cols: number,
    rows: number,
  ) {
    return this.request<{ resized: true }>("/api/terminal/resize", {
      method: "POST",
      body: JSON.stringify({ sessionId, id, cols, rows }),
    });
  }

  async streamInteractiveTerminal(
    sessionId: string,
    id: string,
    after: number | undefined,
    signal: AbortSignal,
    onEvent: (event: WebInteractiveTerminalEvent) => void,
  ) {
    const query = new URLSearchParams({ sessionId, id });
    if (after !== undefined) query.set("after", String(after));
    const response = await fetch(`/api/terminal/events?${query}`, {
      headers: await this.headers(),
      signal,
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
      };
      throw new WebApiError(
        body.error || `Terminal stream failed (${response.status})`,
        response.status,
        body.code,
      );
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Terminal stream is unavailable");
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        while (true) {
          const boundary = buffer.search(/\r?\n\r?\n/u);
          if (boundary < 0) break;
          const frame = buffer.slice(0, boundary);
          const separatorLength = buffer.startsWith("\r\n", boundary) ? 4 : 2;
          buffer = buffer.slice(boundary + separatorLength);
          const data = frame
            .split(/\r?\n/u)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n");
          if (!data) continue;
          onEvent(JSON.parse(data) as WebInteractiveTerminalEvent);
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  renameWorkspace(path: string, name: string) {
    return this.request<{ path: string; name: string }>("/api/workspaces", {
      method: "PATCH",
      body: JSON.stringify({ path, name }),
    });
  }

  removeWorkspace(path: string) {
    return this.request<{ path: string; removed: true }>(
      `/api/workspaces?path=${encodeURIComponent(path)}`,
      { method: "DELETE" },
    );
  }

  createSession(workspacePath: string, commandId: string) {
    return this.request<SessionCreationResult>("/api/sessions", {
      method: "POST",
      body: JSON.stringify({ workspacePath, commandId }),
    });
  }

  selectSession(path: string, expectedSessionId?: string) {
    return this.request<SessionMutationResult>("/api/sessions/select", {
      method: "POST",
      body: JSON.stringify({
        path,
        ...(expectedSessionId ? { expectedSessionId } : {}),
      }),
    });
  }

  forkSession(request: WebSessionForkRequest) {
    return this.request<WebSessionForkResult>("/api/session/fork", {
      method: "POST",
      body: JSON.stringify(request),
    });
  }

  deleteSession(request: WebSessionDeleteRequest) {
    return this.request<
      WebSessionDeleteResult & { metadataCleanupPending?: boolean }
    >("/api/sessions/delete", {
      method: "POST",
      body: JSON.stringify(request),
    });
  }

  workspaceWorktrees(path: string, cursor?: string) {
    const query = new URLSearchParams({ path });
    if (cursor !== undefined) query.set("cursor", cursor);
    return this.request<WebRetainedWorktrees>(
      `/api/workspaces/worktrees?${query}`,
    );
  }

  releaseSessionWorktree(request: WebWorktreeReleaseRequest) {
    return this.request<WebWorktreeReleaseResult>(
      "/api/sessions/worktree-release",
      {
        method: "POST",
        body: JSON.stringify(request),
      },
    );
  }

  sessionMarkdown(path: string, id: string) {
    return this.request<{ markdown: string }>(
      `/api/sessions/markdown?${new URLSearchParams({ sessionPath: path, sessionId: id })}`,
    );
  }

  sessionOpenTargets(path: string, id: string) {
    return this.request<{ targets: { id: string; label: string }[] }>(
      `/api/sessions/open-targets?${new URLSearchParams({ sessionPath: path, sessionId: id })}`,
    );
  }

  sessionForkOptions(path: string, id: string) {
    return this.request<WebSessionForkOptions>(
      `/api/sessions/fork-options?${new URLSearchParams({ sessionPath: path, sessionId: id })}`,
    );
  }

  cancelSessionFork(
    request: Pick<
      WebSessionForkRequest,
      "commandId" | "sessionId" | "sessionPath"
    >,
  ) {
    return this.request<{ state: "requested" | "too-late" | "not-found" }>(
      "/api/session/fork/cancel",
      { method: "POST", body: JSON.stringify(request) },
    );
  }

  openSessionIn(path: string, id: string, target: string) {
    return this.request<{ opened: true }>("/api/sessions/open", {
      method: "POST",
      body: JSON.stringify({ sessionPath: path, sessionId: id, target }),
    });
  }

  renameSession(path: string, name: string) {
    return this.request<{ path: string; name: string }>("/api/sessions", {
      method: "PATCH",
      body: JSON.stringify({ path, name }),
    });
  }

  setSessionPin(
    path: string,
    id: string,
    pinned: boolean,
    before?: { path: string; id: string } | null,
  ) {
    return this.request<{ saved: true }>("/api/sessions/pin", {
      method: "POST",
      body: JSON.stringify({ path, id, pinned, before }),
    });
  }

  setSidebarPin(
    target: WebSidebarPinTarget,
    pinned: boolean,
    before?: WebSidebarPinTarget | null,
  ) {
    return this.request<{ saved: true }>("/api/sidebar/pin", {
      method: "POST",
      body: JSON.stringify({ target, pinned, before }),
    });
  }

  setWorkspaceOrder(path: string, before?: string | null) {
    return this.request<{ saved: true }>("/api/workspaces/order", {
      method: "POST",
      body: JSON.stringify({ path, before }),
    });
  }

  setSessionOrder(
    path: string,
    id: string,
    before?: { path: string; id: string } | null,
  ) {
    return this.request<{ saved: true }>("/api/sessions/order", {
      method: "POST",
      body: JSON.stringify({ path, id, before }),
    });
  }

  setSessionRead(
    path: string,
    id: string,
    read: boolean,
    expectedRevision: string,
  ) {
    return this.request<{ saved: true }>("/api/sessions/read", {
      method: "POST",
      body: JSON.stringify({
        path,
        id,
        read,
        expectedRevision,
      }),
    });
  }

  archiveSession(path: string) {
    return this.request<{ path: string; archived: true }>(
      `/api/sessions/archive?path=${encodeURIComponent(path)}`,
      { method: "POST" },
    );
  }

  unarchiveSession(path: string) {
    return this.request<{ path: string; archived: false }>(
      `/api/sessions/unarchive?path=${encodeURIComponent(path)}`,
      { method: "POST" },
    );
  }

  listArchivedSessions(
    options: WebArchivedSessionQuery = {},
    signal?: AbortSignal,
  ) {
    const query = new URLSearchParams();
    if (options.query !== undefined) query.set("q", options.query);
    if (options.cursor !== undefined) query.set("cursor", options.cursor);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.sort !== undefined) query.set("sort", options.sort);
    if (options.cwd !== undefined) query.set("cwd", options.cwd);
    return this.request<ArchivedSessionPage>(
      `/api/sessions/archived?${query}`,
      { signal },
    );
  }

  thinking(sessionId: string, signal: AbortSignal) {
    return this.request<WebThinkingState & { sessionId: string }>(
      `/api/thinking?sessionId=${encodeURIComponent(sessionId)}`,
      { signal },
    );
  }

  setThinkingLevel(sessionId: string, level: string, sessionPath: string) {
    return this.request<WebThinkingState & { sessionId: string }>(
      "/api/thinking",
      {
        method: "POST",
        body: JSON.stringify({ sessionId, sessionPath, level }),
      },
    );
  }

  controlExecutionAuthority(
    request: import("../../../protocol/types.ts").WebExecutionAuthorityRequest,
  ) {
    return this.request<{
      executionAuthority: import("../../../protocol/types.ts").WebExecutionAuthorityState;
    }>("/api/execution-authority", {
      method: "POST",
      body: JSON.stringify(request),
    });
  }

  setPlanMode(
    sessionId: string,
    sessionPath: string,
    enabled: boolean,
    expectedRevision: string | null,
  ) {
    return this.request<{ sessionId: string }>("/api/plan", {
      method: "POST",
      body: JSON.stringify({
        sessionId,
        sessionPath,
        enabled,
        expectedRevision,
      }),
    });
  }

  compactSession(sessionId: string, sessionPath: string) {
    return this.request<{ sessionId: string }>("/api/compact", {
      method: "POST",
      body: JSON.stringify({ sessionId, sessionPath }),
      timeoutMs: 300_000,
    });
  }

  updatePromptQueue(
    sessionId: string,
    sessionPath: string,
    action: "retry" | "clear",
  ) {
    return this.request<{ sessionId: string }>("/api/prompt-queue", {
      method: "POST",
      body: JSON.stringify({ sessionId, sessionPath, action }),
    });
  }

  discardBlockedPrompt(identity: WebPromptIdentity) {
    return this.request<{ sessionId: string }>("/api/prompt-queue", {
      method: "POST",
      body: JSON.stringify({ ...identity, action: "discard" }),
    });
  }

  promptAdmissionStatus(identity: WebPromptIdentity, signal?: AbortSignal) {
    const query = new URLSearchParams({ ...identity });
    return this.request<{ state: WebPromptAdmissionState }>(
      `/api/prompt?${query}`,
      { signal },
    );
  }

  preparePlanImplementation(
    sessionId: string,
    sessionPath: string,
    expectedRevision: string | null,
  ) {
    return this.request<{
      sessionId: string;
      status: "ready";
      revision: string | null;
      hasPrompt: boolean;
      prompt: string;
    }>("/api/plan/implement", {
      method: "POST",
      body: JSON.stringify({ sessionId, sessionPath, expectedRevision }),
    });
  }

  trust(sessionId: string, signal: AbortSignal) {
    return this.request<WebProjectTrustStatus>(
      `/api/trust?sessionId=${encodeURIComponent(sessionId)}`,
      { signal },
    );
  }

  providerAuth(sessionId: string, signal: AbortSignal) {
    return this.request<WebProviderAuthProjection>(
      `/api/providers/auth-status?sessionId=${encodeURIComponent(sessionId)}`,
      { signal },
    );
  }

  saveProviderKey(
    sessionId: string,
    provider: string,
    apiKey: string,
    signal?: AbortSignal,
  ) {
    return this.request<{ saved: true }>("/api/providers/api-key", {
      method: "POST",
      body: JSON.stringify({ sessionId, provider, apiKey }),
      signal,
    });
  }

  providerLogin(sessionId: string, id?: string, signal?: AbortSignal) {
    const query = new URLSearchParams({ sessionId, ...(id ? { id } : {}) });
    return this.request<WebProviderLogin | null>(
      `/api/providers/login?${query}`,
      { signal },
    );
  }

  startProviderLogin(sessionId: string, provider: string) {
    return this.request<WebProviderLogin>("/api/providers/login", {
      method: "POST",
      body: JSON.stringify({ sessionId, provider }),
    });
  }

  respondProviderLogin(
    sessionId: string,
    id: string,
    promptId: string,
    value: string,
  ) {
    return this.request<WebProviderLogin>("/api/providers/login/respond", {
      method: "POST",
      body: JSON.stringify({ sessionId, id, promptId, value }),
    });
  }

  cancelProviderLogin(sessionId: string, id: string) {
    return this.request<WebProviderLogin>("/api/providers/login/cancel", {
      method: "POST",
      body: JSON.stringify({ sessionId, id }),
    });
  }

  logoutProvider(sessionId: string, provider: string) {
    return this.request<{ refreshRequired?: boolean }>(
      "/api/providers/logout",
      { method: "POST", body: JSON.stringify({ sessionId, provider }) },
    );
  }

  modelConfigurations(sessionId: string, signal?: AbortSignal) {
    return this.request<WebModelConfigurations>(
      `/api/models/configuration?sessionId=${encodeURIComponent(sessionId)}`,
      { signal },
    );
  }

  saveModelConfiguration(
    sessionId: string,
    revision: string,
    model: WebModelConfiguration,
    signal?: AbortSignal,
  ) {
    return this.request<{ saved: true }>("/api/models/configuration", {
      method: "POST",
      body: JSON.stringify({ sessionId, revision, model }),
      signal,
    });
  }

  changeProviderConfiguration(
    sessionId: string,
    revision: string,
    change: import("../../../runtime/types.ts").WebProviderConfigurationChange,
    signal?: AbortSignal,
  ) {
    return this.request<{ saved: true }>("/api/providers/configuration", {
      method: "POST",
      body: JSON.stringify({ sessionId, revision, change }),
      signal,
    });
  }

  commands(sessionId: string, signal?: AbortSignal) {
    return this.request<WebCommandDiscoveryResult>(
      `/api/commands?sessionId=${encodeURIComponent(sessionId)}`,
      { signal },
    );
  }

  settingsCatalog(sessionId: string, signal?: AbortSignal) {
    return this.request<WebSettingsCatalog>(
      `/api/settings/catalog?sessionId=${encodeURIComponent(sessionId)}`,
      { signal },
    );
  }

  reloadSettingsResources(sessionId: string, sessionPath: string) {
    return this.request<{ reloaded: true }>("/api/settings/reload", {
      method: "POST",
      body: JSON.stringify({ sessionId, sessionPath }),
    });
  }

  savePreferences(patch: WebSettingsPreferencesPatch) {
    return this.request<{ saved: true; setup: WebSettingsCatalog["setup"] }>(
      "/api/settings/preferences",
      {
        method: "POST",
        body: JSON.stringify(patch),
      },
    );
  }

  discoverProviderModels(
    sessionId: string,
    connection: import("../../../runtime/provider-model-discovery.ts").ProviderModelDiscovery,
    signal: AbortSignal,
  ) {
    return this.request<{
      models: import("../../../runtime/provider-model-discovery.ts").DiscoveredProviderModel[];
      truncated: boolean;
    }>("/api/models/discover", {
      method: "POST",
      body: JSON.stringify({ sessionId, connection }),
      signal,
    });
  }

  saveModelConfigurations(
    sessionId: string,
    revision: string,
    models: import("../../../runtime/types.ts").WebModelConfiguration[],
    signal: AbortSignal,
  ) {
    return this.request<{ saved: true }>("/api/models/configurations", {
      method: "POST",
      body: JSON.stringify({ sessionId, revision, models }),
      signal,
    });
  }

  subagentDetail(
    sessionId: string,
    id: string,
    signal: AbortSignal,
    sessionPath?: string,
    side = false,
  ) {
    return this.request<{
      sessionId: string;
      sessionPath?: string;
      detail: WebSubagentDetail;
    }>(
      `/api/capabilities/detail?kind=subagents&${side ? "side=true&" : ""}id=${encodeURIComponent(id)}&sessionId=${encodeURIComponent(sessionId)}${sessionPath ? `&sessionPath=${encodeURIComponent(sessionPath)}` : ""}`,
      { signal },
    );
  }

  workflowAgentDetail(
    sessionId: string,
    id: string,
    signal: AbortSignal,
    sessionPath?: string,
  ) {
    return this.request<{ sessionId: string; detail: WebWorkflowAgentDetail }>(
      `/api/capabilities/detail?kind=workflows&id=${encodeURIComponent(id)}&sessionId=${encodeURIComponent(sessionId)}${sessionPath ? `&sessionPath=${encodeURIComponent(sessionPath)}` : ""}`,
      { signal },
    );
  }

  subagentAction<T extends WebCapabilityActionRequest>(
    sessionId: string,
    action: T,
    signal: AbortSignal,
    sessionPath: string,
  ) {
    return this.request<{
      sessionId: string;
      sessionPath: string;
      detail: T extends { action: "spawn-explore" }
        ? WebExploreSummary
        : WebSubagentDetail;
    }>("/api/capabilities/action", {
      method: "POST",
      body: JSON.stringify({ sessionId, sessionPath, ...action }),
      signal,
    });
  }

  modelDefaults(sessionId: string, signal?: AbortSignal) {
    return this.request<WebModelDefaults>(
      `/api/models/default?sessionId=${encodeURIComponent(sessionId)}`,
      { signal },
    );
  }

  saveModelDefault(
    provider: string,
    modelId: string,
    sessionId: string,
    sessionPath: string,
  ) {
    return this.request<WebModelDefaults>("/api/models/default", {
      method: "POST",
      body: JSON.stringify({ provider, modelId, sessionId, sessionPath }),
    });
  }

  selectModel(
    provider: string,
    modelId: string,
    sessionId: string,
    sessionPath: string,
  ) {
    return this.request<WebModelSummary>("/api/model", {
      method: "POST",
      body: JSON.stringify({ provider, modelId, sessionId, sessionPath }),
    });
  }

  searchModels(
    query: string,
    sessionId?: string,
    signal?: AbortSignal,
    provider?: string,
  ) {
    const params = new URLSearchParams({
      query,
      limit: String(WEB_MAX_MODEL_SEARCH_RESULTS),
    });
    if (sessionId) params.set("sessionId", sessionId);
    if (provider) params.set("provider", provider);
    return this.request<WebModelSearchResult>(`/api/models?${params}`, {
      signal,
    });
  }

  cancelActiveTurn(turn: NonNullable<WebSnapshot["runtime"]["activeTurn"]>) {
    return this.request<{ state: "accepted" | "already-settled" }>(
      "/api/turns/cancel",
      {
        method: "POST",
        body: JSON.stringify({
          sessionId: turn.sessionId,
          commandId: turn.commandId,
          epoch: turn.epoch,
        }),
      },
    );
  }

  pendingQuestions(sessionId: string, signal?: AbortSignal) {
    return this.request<{ pending: WebQuestionRequest | null }>(
      `/api/questions/pending?sessionId=${encodeURIComponent(sessionId)}`,
      { signal },
    );
  }

  async answerQuestions(
    request: WebQuestionRequest,
    answers: WebQuestionAnswers | null,
    signal?: AbortSignal,
  ) {
    try {
      return await this.request<WebQuestionReceipt>("/api/questions/answer", {
        method: "POST",
        body: JSON.stringify({
          sessionId: request.sessionId,
          requestId: request.requestId,
          action: answers === null ? "dismiss" : "answer",
          ...(answers === null ? {} : { answers }),
        }),
        signal,
      });
    } catch (error) {
      if (error instanceof WebApiError && error.code === "STALE_QUESTION")
        return { state: "stale" } as const;
      throw error;
    }
  }

  async sessionSources(
    sessionId: string,
    path: string,
    signal: AbortSignal,
    offset = 0,
    revision?: string,
  ) {
    const query = new URLSearchParams({
      sessionId,
      path,
      offset: String(offset),
      ...(revision ? { revision } : {}),
    });
    return this.request<WebSessionSources>(`/api/session-sources?${query}`, {
      signal,
    });
  }

  async sourceImage(
    sessionId: string,
    path: string,
    entryId: string,
    part: number,
    signal: AbortSignal,
  ) {
    const query = new URLSearchParams({
      sessionId,
      path,
      entryId,
      part: String(part),
    });
    return this.request<{ data: string; mimeType: string }>(
      `/api/session-sources/image?${query}`,
      { signal },
    );
  }

  uploadPromptFiles(
    sessionId: string,
    sessionPath: string,
    files: readonly WebPromptFileUpload[],
    signal?: AbortSignal,
  ) {
    return this.request<WebPromptFilesResponse>("/api/prompt-files", {
      method: "POST",
      body: JSON.stringify({ sessionId, sessionPath, files }),
      signal,
      timeoutMs: 60_000,
      timeoutMessage:
        "File upload timed out. Keep the attachments and retry; an identical upload safely recovers its original paths.",
    });
  }

  async prompt(
    sessionId: string,
    content: string,
    commandId: string,
    sessionPath: string,
    retry = false,
    images: readonly WebPromptImage[] = [],
    planRevision?: string,
    delivery?: WebPromptDelivery,
  ) {
    const receipt = await this.request<CommandReceipt>("/api/prompt", {
      method: "POST",
      body: JSON.stringify({
        sessionId,
        sessionPath,
        content,
        commandId,
        retry,
        images,
        ...(planRevision !== undefined ? { planRevision } : {}),
        ...delivery,
        controllerId: await controllerIdentity(),
      }),
      timeoutMs: 30_000,
      timeoutMessage:
        "Request timed out; admission may still be pending. Retry the same message to recover its receipt.",
    });
    if (
      typeof receipt.id !== "string" ||
      !receipt.id ||
      (receipt.state === "held" ||
      receipt.state === "blocked" ||
      receipt.state === "discarded"
        ? receipt.accepted !== false
        : receipt.accepted !== true)
    ) {
      throw new Error(
        "Invalid prompt receipt; retry the same message to recover its admission.",
      );
    }
    return receipt;
  }
}
