import { withWorkspaceWrite, workspaceState } from "../runtime/turn-undo-fs.ts";
import { isTurnUndoRequest } from "../protocol/turn-undo.ts";
import { parseSideAction, SIDE_ACTION_MAX_BYTES } from "../protocol/side-conversation.ts";
import { webRuntimeStartup } from "./runtime-info.ts";
import { execFile } from "node:child_process";
import { registerWebBrowserBridge } from "../../extensions/browser/web-bridge.ts";
import { WebBrowserBroker, validBrowserPages, validBrowserIdentity } from "./browser-control.ts";
import { isBrowserId, isBrowserList, isExternalBrowser } from "../../extensions/shared/browser-config.ts";
import { installedBrowsers, browserSetupAction, browserExtensionPath, portableBrowserExtensionPath, BROWSER_EXTENSION_VERSION } from "./browser-setup.ts";
import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { BigIntStats } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { listenBrowserPort } from "./browser-port.ts";
import { openSessionDirectory, sessionOpenTargets } from "./session-open.ts";
import { validProviderDiscovery } from "../runtime/provider-model-discovery.ts";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { URL } from "node:url";
import { promisify } from "node:util";
import {
  brotliCompressSync,
  constants as zlibConstants,
  gzipSync,
} from "node:zlib";
import {
  runWebCapabilityAction,
  subscribeWebCapabilities,
  webCapabilityDetail,
  webCapabilitySnapshot,
} from "../../extensions/shared/web-observer-registry.ts";
import { DEFAULT_WEB_APPEARANCE, MAX_WEB_CHAT_WIDTH, MIN_WEB_CHAT_WIDTH, webWidthPatch, MAX_WEB_AUXILIARY_WIDTH, MAX_WEB_CHAT_FONT_SIZE, MAX_WEB_SIDEBAR_WIDTH, MIN_WEB_AUXILIARY_WIDTH, MIN_WEB_CHAT_FONT_SIZE, MIN_WEB_SIDEBAR_WIDTH, inspectSetupConfig, isDetailDisplay, isFooterStyle, isHiddenThinkingLevels, isWebAppearancePreference, isWebTheme, loadSetupConfig, updateSetupConfig } from "../../extensions/shared/setup-config.ts";
import { projectWebSetupConfig, projectWebSetupInspection } from "../runtime/settings-catalog.ts";
import { validModelConfiguration, validProviderConfigurationChange } from "../runtime/model-configuration.ts";
import { projectPlanControl } from "../../extensions/plan-mode/control.ts";
import { projectSetupOutcome } from "../protocol/setup-outcome.ts";
import { registerWebCommandFeedback, WEB_COMMAND_FEEDBACK } from "../../extensions/shared/web-command-feedback.ts";
import {
  PiWebAdapter,
  WEB_SESSION_MARKDOWN_MAX_BYTES,
  WebReadOnlySessionError,
} from "../adapter/pi-adapter.ts";
import {
  isExecutionAuthorityRequest,
  fitLiveMessage,
  jsonByteLength,
  boundThinkingProjection,
  WEB_MAX_ARCHIVED_SESSION_PAGE,
  WEB_MAX_EVENT_BYTES,
  WEB_MAX_EVENTS,
  WEB_MAX_MODEL_QUERY,
  WEB_MAX_MODEL_SEARCH_RESULTS,
  WEB_MAX_SNAPSHOT_BYTES,
  WEB_PROMPT_IMAGE_MAX_BASE64_CHARS,
  WEB_PROMPT_IMAGE_MAX_TOTAL_BYTES,
  WEB_PROMPT_MAX_TEXT_LENGTH,
  WEB_PROTOCOL_VERSION,
  type WebEvent,
  type WebAppearancePreference,
  type WebSettingsPreferencesPatch,
  type WebInteractiveTerminalEvent,
  type WebLiveMessage,
  type WebPromptImage,
  type WebPromptAdmissionState,
  type WebSidebarPinTarget,
  type WebSnapshot,
} from "../protocol/types.ts";
import {
  WebRuntimeRequestError,
  type WebRuntimeController,
} from "../runtime/types.ts";
import { elapsed, traceWeb } from "../trace.ts";
import { reduceLiveTools } from "../protocol/live-tools.ts";
import type { LiveToolEvidence } from "../protocol/evidence.ts";
import { ArtifactError, ArtifactReader } from "./artifacts.ts";
import { WEB_PROMPT_FILE_MAX_BYTES } from "../protocol/prompt-files.ts";
import {
  boundReviewText,
  GitReviewBaselineStore,
  type GitReviewService,
} from "./git-review.ts";
import {
  InteractiveTerminalManager,
  INTERACTIVE_TERMINAL_MAX_INPUT,
  type InteractiveTerminalService,
} from "./interactive-terminal.ts";
import { registerWebQuestionBridge } from "../../extensions/ask-user/web-bridge.ts";
import { isWebControllerId, WEB_QUESTION_BODY_BYTES } from "../protocol/questions.ts";
import { WebQuestionBroker } from "./questions.ts";
import { WEB_TRANSCRIPT_SEARCH_MAX_QUERY_CHARACTERS } from "../search/transcript-search.ts";
import { persistPromptFiles, PromptFileError, WEB_PROMPT_FILES_BODY_BYTES } from "./prompt-files.ts";
import { parsePromptImages, promptImageSignature } from "./prompt-images.ts";

const HOST = "127.0.0.1";
const UI_ROOT = new URL("../dist/", import.meta.url);
const MAX_COMMAND_BYTES = 16 * 1024;
const MAX_PROMPT_REQUEST_BYTES =
  Math.ceil(WEB_PROMPT_IMAGE_MAX_TOTAL_BYTES / 3) * 4 +
  WEB_PROMPT_MAX_TEXT_LENGTH * 6 + 64 * 1024;
const MAX_SSE_CLIENTS = 8;
const MAX_TERMINAL_STREAMS = 8;
const MAX_SSE_BUFFER_BYTES = 256 * 1024;
const MAX_SSE_REPLAY_BYTES = MAX_SSE_BUFFER_BYTES;
const DEFAULT_SSE_HEARTBEAT_MS = 15_000;
const SERVER_CLOSE_DRAIN_MS = 500;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const MAX_PROMPT_ADMISSIONS = 128;
const STATIC_ASSET_CACHE_MAX_ENTRIES = 64;
const STATIC_ASSET_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const HEARTBEAT_RECORD = ": heartbeat\n\n";
const HEARTBEAT_RECORD_BYTES = Buffer.byteLength(HEARTBEAT_RECORD);
const CONNECTED_RECORD = ": connected\n\n";
const CONNECTED_RECORD_BYTES = Buffer.byteLength(CONNECTED_RECORD);

type CachedStaticAsset = {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  body: Buffer;
  etag: string;
  brBody?: Buffer;
  brEtag?: string;
  gzipBody?: Buffer;
  gzipEtag?: string;
};

const MIN_COMPRESS_ASSET_BYTES = 1_024;
const staticAssetCache = new Map<string, CachedStaticAsset>();
let staticAssetCacheBytes = 0;

function cachedStaticAssetBytes(entry: CachedStaticAsset): number {
  return (
    entry.body.byteLength +
    (entry.brBody?.byteLength ?? 0) +
    (entry.gzipBody?.byteLength ?? 0)
  );
}

function sameStaticAssetIdentity(
  left: Pick<CachedStaticAsset, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">,
  right: Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">,
) {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function deleteStaticAssetCacheEntry(file: string) {
  const existing = staticAssetCache.get(file);
  if (!existing) return;
  staticAssetCache.delete(file);
  staticAssetCacheBytes -= cachedStaticAssetBytes(existing);
}

function negotiateStaticEncoding(
  header: string | string[] | undefined,
): "br" | "gzip" | null {
  if (!header) return null;
  const raw = Array.isArray(header) ? header.join(",") : header;
  let brQ = 0;
  let gzipQ = 0;
  for (const part of raw.split(",")) {
    const pieces = part.trim().split(";");
    const token = pieces[0]?.trim().toLowerCase();
    if (token !== "br" && token !== "gzip") continue;
    let q = 1;
    for (let i = 1; i < pieces.length; i++) {
      const m = /^q\s*=\s*([0-9.]+)$/iu.exec(pieces[i]!.trim());
      if (m) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (token === "br") brQ = Math.max(brQ, q);
    else gzipQ = Math.max(gzipQ, q);
  }
  if (brQ > 0 && brQ >= gzipQ) return "br";
  if (gzipQ > 0) return "gzip";
  return null;
}

function resolveStaticRepresentation(
  file: string,
  asset: CachedStaticAsset,
  acceptEncoding: string | string[] | undefined,
): { readonly body: Buffer; readonly etag: string; readonly encoding: "br" | "gzip" | null } {
  const encoding =
    asset.body.byteLength >= MIN_COMPRESS_ASSET_BYTES
      ? negotiateStaticEncoding(acceptEncoding)
      : null;
  if (encoding === "br") {
    if (!asset.brBody) {
      const compressed = brotliCompressSync(asset.body, {
        params: {
          [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
          [zlibConstants.BROTLI_PARAM_SIZE_HINT]: asset.body.byteLength,
        },
      });
      if (compressed.byteLength < asset.body.byteLength) {
        asset.brBody = compressed;
        asset.brEtag = `"${asset.etag.slice(1, -1)}-br"`;
        if (staticAssetCache.get(file) === asset) {
          staticAssetCacheBytes += compressed.byteLength;
          while (
            staticAssetCache.size > 1 &&
            staticAssetCacheBytes > STATIC_ASSET_CACHE_MAX_BYTES
          ) {
            const oldest = staticAssetCache.keys().next().value;
            if (oldest === undefined || oldest === file) break;
            deleteStaticAssetCacheEntry(oldest);
          }
        }
      }
    }
    if (asset.brBody && asset.brEtag) {
      return { body: asset.brBody, etag: asset.brEtag, encoding: "br" };
    }
  } else if (encoding === "gzip") {
    if (!asset.gzipBody) {
      const compressed = gzipSync(asset.body, { level: 6 });
      if (compressed.byteLength < asset.body.byteLength) {
        asset.gzipBody = compressed;
        asset.gzipEtag = `"${asset.etag.slice(1, -1)}-gzip"`;
        if (staticAssetCache.get(file) === asset) {
          staticAssetCacheBytes += compressed.byteLength;
          while (
            staticAssetCache.size > 1 &&
            staticAssetCacheBytes > STATIC_ASSET_CACHE_MAX_BYTES
          ) {
            const oldest = staticAssetCache.keys().next().value;
            if (oldest === undefined || oldest === file) break;
            deleteStaticAssetCacheEntry(oldest);
          }
        }
      }
    }
    if (asset.gzipBody && asset.gzipEtag) {
      return { body: asset.gzipBody, etag: asset.gzipEtag, encoding: "gzip" };
    }
  }
  return { body: asset.body, etag: asset.etag, encoding: null };
}

async function loadStaticAsset(file: string): Promise<CachedStaticAsset> {
  const fileUrl = new URL(file, UI_ROOT);
  let info: BigIntStats;
  try {
    info = await stat(fileUrl, { bigint: true });
  } catch (error) {
    deleteStaticAssetCacheEntry(file);
    throw error;
  }
  const existing = staticAssetCache.get(file);
  if (existing && sameStaticAssetIdentity(existing, info)) {
    staticAssetCache.delete(file);
    staticAssetCache.set(file, existing);
    return existing;
  }
  const handle = await open(fileUrl, "r");
  let before: BigIntStats;
  let body: Buffer;
  let after: BigIntStats;
  try {
    before = await handle.stat({ bigint: true });
    body = await handle.readFile();
    after = await handle.stat({ bigint: true });
  } finally {
    await handle.close();
  }
  const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 24)}"`;
  const entry: CachedStaticAsset = {
    dev: after.dev,
    ino: after.ino,
    size: after.size,
    mtimeNs: after.mtimeNs,
    ctimeNs: after.ctimeNs,
    body,
    etag,
  };
  deleteStaticAssetCacheEntry(file);
  if (
    sameStaticAssetIdentity(before, after) &&
    body.byteLength === Number(after.size) &&
    body.byteLength <= STATIC_ASSET_CACHE_MAX_BYTES
  ) {
    staticAssetCache.set(file, entry);
    staticAssetCacheBytes += body.byteLength;
    while (
      staticAssetCache.size > STATIC_ASSET_CACHE_MAX_ENTRIES ||
      staticAssetCacheBytes > STATIC_ASSET_CACHE_MAX_BYTES
    ) {
      const oldest = staticAssetCache.keys().next().value;
      if (oldest === undefined) break;
      deleteStaticAssetCacheEntry(oldest);
    }
  }
  return entry;
}

function ifNoneMatchMatches(
  header: string | string[] | undefined,
  etag: string,
) {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  for (const part of raw.split(",")) {
    const candidate = part.trim();
    if (!candidate) continue;
    if (candidate === "*") return true;
    const normalized = candidate.startsWith("W/")
      ? candidate.slice(2).trim()
      : candidate;
    if (normalized === etag) return true;
  }
  return false;
}
const LIVE_MESSAGE_EVENTS = new Set([
  "message_start",
  "message_update",
  "message_end",
]);
const THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const execFileAsync = promisify(execFile);

export const WINDOWS_DIRECTORY_CHOOSER_SCRIPT =
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $dialog = New-Object -ComObject Shell.Application; $folder = $dialog.BrowseForFolder(0, 'Choose a workspace', 0); if ($folder) { $folder.Self.Path }";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isWebAppearancePatch(value: unknown): value is Partial<WebAppearancePreference> {
  return isRecord(value) && Object.keys(value).length > 0 &&
    Object.keys(value).every((key) => Object.hasOwn(DEFAULT_WEB_APPEARANCE, key)) &&
    isWebAppearancePreference({ ...DEFAULT_WEB_APPEARANCE, ...value });
}

function isThinkingLevelVisibility(value: unknown): value is NonNullable<WebSettingsPreferencesPatch["thinkingLevelVisibility"]> {
  return isRecord(value) && Object.keys(value).length === 2 &&
    typeof value.level === "string" && THINKING_LEVELS.has(value.level) &&
    typeof value.visible === "boolean";
}

function boundedIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function isBoundedInteger(
  value: unknown,
  min: number,
  max: number,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

type PromptAdmissionResponse = {
  readonly status: number;
  readonly body: Record<string, unknown>;
};

type PromptAdmission = {
  readonly sessionId: string;
  readonly sessionPath: string;
  readonly nativeSessionPath: string;
  readonly content: string;
  readonly imageSignature: string;
  readonly planRevision?: string;
  readonly controllerId?: string;
  readonly streamingBehavior: "followUp" | "steer";
  readonly expectedTurnCommandId?: string;
  readonly retryEntryId?: string;
  readonly completion: Promise<PromptAdmissionResponse>;
  result?: PromptAdmissionResponse;
  state?: WebPromptAdmissionState;
};

function matchesSideSession(
  manager: WebRuntimeController["sessionManager"],
  id: unknown,
  path: unknown,
) {
  const file = manager.getSessionFile();
  return id === manager.getSessionId() &&
    (path === undefined ? file === undefined : path === (file ?? `current:${id}`));
}

function validSessionPath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\u0000");
}

function validSidebarIdentity(value: unknown): value is Record<string, unknown> & { path: string; id: string } {
  return Boolean(value && typeof value === "object" && "path" in value && "id" in value && validSessionPath(value.path) && value.path.length <= 4096 && typeof value.id === "string" && value.id.length > 0 && value.id.length <= 500 && !/[\u0000-\u001f\u007f]/u.test(value.id));
}

function validSidebarPinTarget(value: unknown): value is WebSidebarPinTarget {
  if (!isRecord(value)) return false;
  return value.kind === "workspace"
    ? validSessionPath(value.path) && value.path.length <= 4096 && Object.keys(value).every((key) => ["kind", "path"].includes(key))
    : value.kind === "session" && validSidebarIdentity(value) && Object.keys(value).every((key) => ["kind", "path", "id"].includes(key));
}

type WebRequestErrorCode =
  | "INVALID_REQUEST_BODY"
  | "REQUEST_BODY_TOO_LARGE";

class WebRequestError extends Error {
  readonly code: WebRequestErrorCode;
  readonly statusCode: 400 | 413;
  readonly maxBytes?: number;

  constructor(
    message: string,
    code: WebRequestErrorCode,
    statusCode: 400 | 413,
    maxBytes?: number,
  ) {
    super(message);
    this.name = "WebRequestError";
    this.code = code;
    this.statusCode = statusCode;
    this.maxBytes = maxBytes;
  }
}

export interface WebHostOptions {
  runtime: WebRuntimeController;
  onEvent?: (type: string, detail?: Record<string, unknown>) => void;
  /** CLI-owned shutdown, invoked once after an acceptance response is sent. */
  onShutdown?: () => void;
  port?: number;
  token?: string;
  allowedOrigins?: readonly string[];
  directoryChooser?: (signal: AbortSignal) => Promise<string | undefined>;
  gitReviews?: GitReviewService;
  interactiveTerminals?: InteractiveTerminalService;
  shutdownTimeoutMs?: number;
  sseHeartbeatMs?: number;
}

export class WebHost {
  private readonly server: Server;
  private readonly token: Buffer;
  private readonly adapter: PiWebAdapter;
  private readonly clients = new Set<ServerResponse>();
  private readonly terminalStreams = new Set<ServerResponse>();
  private readonly clientHeartbeats = new Map<
    ServerResponse,
    ReturnType<typeof setInterval>
  >();
  private events: {
    event: WebEvent;
    record: string;
    recordBytes: number;
  }[] = [];
  private eventsHead = 0;
  private cachedIndexHtml?: { etag: string; body: Buffer };
  private sequence = 0;
  private liveTools: LiveToolEvidence[] = [];
  private readonly artifacts: ArtifactReader;
  private port = 0;
  private readonly runtime: WebRuntimeController;
  private readonly requestedPort: number;
  private readonly onEvent?: WebHostOptions["onEvent"];
  private readonly onShutdown?: WebHostOptions["onShutdown"];
  private shutdownRequested = false;
  private readonly allowedOrigins: ReadonlySet<string>;
  private readonly directoryChooser: NonNullable<
    WebHostOptions["directoryChooser"]
  >;
  private readonly gitReviews: GitReviewService;
  private readonly interactiveTerminals: InteractiveTerminalService;
  private readonly shutdownTimeoutMs: number;
  private readonly sseHeartbeatMs: number;
  private readonly unsubscribeCapabilities: () => void;
  private readonly unsubscribeRuntime: () => void;
  private readonly chooserAbort = new AbortController();
  private readonly leaseSensitiveRequests = new Set<Promise<void>>();
  private readonly leaseSensitiveMessages = new Set<IncomingMessage>();
  private sessionFileMutation: Promise<unknown> = Promise.resolve();
  private readonly promptAdmissions = new Map<
    string,
    PromptAdmission
  >();
  private stopping = false;
  private stopPromise?: Promise<void>;
  private readonly questions: WebQuestionBroker;
  private readonly browser: WebBrowserBroker;
  private unregisterBrowser?: () => void;
  private questionSession?: object;
  private unregisterQuestions?: () => void;
  private promptFileUploads = 0;

  constructor(options: WebHostOptions) {
    this.runtime = options.runtime;
    const turnOwner = () => {
      if (this.stopping || !this.runtime.workspaceSelected) return undefined;
      const turn = this.runtime.getActiveTurn();
      const admission = turn && this.promptAdmissions.get(turn.originCommandId ?? turn.commandId);
      if (!turn || !admission?.controllerId || admission.sessionId !== turn.sessionId ||
          !this.adapter.isCurrentSession({ id: admission.sessionId, path: admission.sessionPath })) return undefined;
      return { ...turn, workspace: this.runtime.cwd, controllerId: admission.controllerId };
    };
    this.questions = new WebQuestionBroker(turnOwner, () => this.publish("questions_changed"));
    this.browser = new WebBrowserBroker(turnOwner);
    this.artifacts = new ArtifactReader(() => this.runtime.workspaceSelected && !this.stopping ? { sessionId: this.runtime.sessionManager.getSessionId(), sessionPath: this.runtime.sessionManager.getSessionFile() ?? `current:${this.runtime.sessionManager.getSessionId()}`, cwd: this.runtime.cwd } : undefined);
    this.requestedPort = options.port ?? 0;
    this.token = options.token
      ? Buffer.from(options.token, "hex")
      : randomBytes(32);
    if (this.token.length !== 32)
      throw new Error("Web host token must be 64 hexadecimal characters");
    this.allowedOrigins = new Set(options.allowedOrigins ?? []);
    this.directoryChooser =
      options.directoryChooser ?? (() => this.chooseDirectory());
    this.gitReviews =
      options.gitReviews ??
      new GitReviewBaselineStore(this.runtime.sessionDirectory);
    this.interactiveTerminals =
      options.interactiveTerminals ?? new InteractiveTerminalManager();
    this.shutdownTimeoutMs =
      options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    if (
      !Number.isSafeInteger(this.shutdownTimeoutMs) ||
      this.shutdownTimeoutMs <= 0
    ) {
      throw new Error("Web host shutdown timeout must be a positive integer");
    }
    this.sseHeartbeatMs =
      options.sseHeartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS;
    if (
      !Number.isSafeInteger(this.sseHeartbeatMs) ||
      this.sseHeartbeatMs <= 0
    ) {
      throw new Error("SSE heartbeat interval must be a positive integer");
    }
    this.adapter = new PiWebAdapter(options.runtime);
    this.onEvent = options.onEvent;
    this.onShutdown = options.onShutdown;
    this.unsubscribeCapabilities = subscribeWebCapabilities((scope) => {
      if (scope === this.runtime.sessionManager) this.publish("runtime_changed");
    });
    this.unsubscribeRuntime = this.runtime.subscribe(({ type, detail }) => {
      const state = type === "prompt_accepted" ? "accepted"
        : type === "prompt_blocked" ? "blocked"
        : type === "prompt_held" ? "held"
        : type === "prompt_discarded" ? "discarded" : undefined;
      if (state && typeof detail?.commandId === "string") {
        const admission = this.promptAdmissions.get(detail.commandId);
        if (admission && detail.sessionId === admission.sessionId &&
            detail.sessionPath === admission.nativeSessionPath)
          admission.state = state;
      }
      this.publish(type, detail);
    });
    this.server = createServer((request, response) => {
      const leaseSensitive = this.isLeaseSensitiveMutation(request);
      if (this.stopping && leaseSensitive) {
        request.resume();
        response.setHeader("Connection", "close");
        this.json(response, 503, {
          code: "HOST_STOPPING",
          error: "Web host is stopping",
        });
        response.once("finish", () => request.socket.destroy());
        return;
      }
      const operation = this.dispatchRequest(request, response);
      if (leaseSensitive) {
        this.leaseSensitiveRequests.add(operation);
        this.leaseSensitiveMessages.add(request);
        void operation.then(
          () => {
            this.leaseSensitiveRequests.delete(operation);
            this.leaseSensitiveMessages.delete(request);
          },
          () => {
            this.leaseSensitiveRequests.delete(operation);
            this.leaseSensitiveMessages.delete(request);
          },
        );
      }
      void operation;
    });
    this.syncQuestionBridge();
  }

  async start() {
    await this.adapter.initialize();
    this.port = await listenBrowserPort(this.server, this.requestedPort, HOST);
    this.publish("web_host_started", {
      port: this.port,
      ...(this.runtime.workspaceSelected === true
        ? { cwd: this.runtime.cwd }
        : {}),
      mode: "local-workbench",
    });
  }

  get origin() {
    return `http://${HOST}:${this.port}`;
  }

  get url() {
    return `${this.origin}/#token=${this.token.toString("hex")}`;
  }

  private pendingMessageUpdate?: {
    key: string;
    detail?: Record<string, unknown>;
  };
  private pendingMessageUpdateTimer?: ReturnType<typeof setTimeout>;
  private lastMessageUpdateKey?: string;
  private lastMessageUpdateAt = 0;

  private pendingToolUpdate?: {
    key: string;
    detail?: Record<string, unknown>;
  };
  private pendingToolUpdateTimer?: ReturnType<typeof setTimeout>;
  private lastToolUpdateKey?: string;
  private lastToolUpdateAt = 0;

  private messageUpdateCoalesceKey(detail?: Record<string, unknown>) {
    const sessionId =
      typeof detail?.sessionId === "string" ? detail.sessionId : "";
    const messageKey =
      typeof detail?.messageKey === "string" ? detail.messageKey : "";
    return messageKey ? `${sessionId}\0${messageKey}` : undefined;
  }

  private toolUpdateCoalesceKey(detail?: Record<string, unknown>) {
    const sessionId =
      typeof detail?.sessionId === "string" ? detail.sessionId : "";
    const toolCallId =
      typeof detail?.toolCallId === "string" ? detail.toolCallId : "";
    return toolCallId ? `${sessionId}\0${toolCallId}` : undefined;
  }

  private flushPendingMessageUpdate(drop = false) {
    if (this.pendingMessageUpdateTimer) {
      clearTimeout(this.pendingMessageUpdateTimer);
      this.pendingMessageUpdateTimer = undefined;
    }
    const pending = this.pendingMessageUpdate;
    this.pendingMessageUpdate = undefined;
    if (!drop && pending) {
      this.lastMessageUpdateKey = pending.key;
      this.lastMessageUpdateAt = Date.now();
      this.emitPublished("message_update", pending.detail);
    }
  }

  private flushPendingToolUpdate(drop = false) {
    if (this.pendingToolUpdateTimer) {
      clearTimeout(this.pendingToolUpdateTimer);
      this.pendingToolUpdateTimer = undefined;
    }
    const pending = this.pendingToolUpdate;
    this.pendingToolUpdate = undefined;
    if (!drop && pending) {
      this.lastToolUpdateKey = pending.key;
      this.lastToolUpdateAt = Date.now();
      this.emitPublished("tool_execution_update", pending.detail);
    }
  }

  publish(type: string, detail?: Record<string, unknown>) {
    if (type === "message_update") {
      if (this.pendingToolUpdate) {
        this.flushPendingToolUpdate();
      }
      const coalesceKey = this.messageUpdateCoalesceKey(detail);
      if (coalesceKey) {
        if (
          this.pendingMessageUpdate &&
          this.pendingMessageUpdate.key !== coalesceKey
        ) {
          this.flushPendingMessageUpdate();
        }
        const now = Date.now();
        const elapsed =
          this.lastMessageUpdateKey === coalesceKey
            ? now - this.lastMessageUpdateAt
            : 16;
        if (elapsed < 16) {
          this.pendingMessageUpdate = { key: coalesceKey, detail };
          if (!this.pendingMessageUpdateTimer) {
            this.pendingMessageUpdateTimer = setTimeout(() => {
              this.pendingMessageUpdateTimer = undefined;
              this.flushPendingMessageUpdate();
            }, 16 - elapsed);
            this.pendingMessageUpdateTimer.unref?.();
          }
          return;
        }
        if (this.pendingMessageUpdate?.key === coalesceKey) {
          this.flushPendingMessageUpdate(true);
        }
        this.lastMessageUpdateKey = coalesceKey;
        this.lastMessageUpdateAt = now;
      }
      this.emitPublished(type, detail);
      return;
    }
    if (type === "tool_execution_update") {
      if (this.pendingMessageUpdate) {
        this.flushPendingMessageUpdate();
      }
      const coalesceKey = this.toolUpdateCoalesceKey(detail);
      if (coalesceKey) {
        if (
          this.pendingToolUpdate &&
          this.pendingToolUpdate.key !== coalesceKey
        ) {
          this.flushPendingToolUpdate();
        }
        const now = Date.now();
        const elapsed =
          this.lastToolUpdateKey === coalesceKey
            ? now - this.lastToolUpdateAt
            : 16;
        if (elapsed < 16) {
          this.pendingToolUpdate = { key: coalesceKey, detail };
          if (!this.pendingToolUpdateTimer) {
            this.pendingToolUpdateTimer = setTimeout(() => {
              this.pendingToolUpdateTimer = undefined;
              this.flushPendingToolUpdate();
            }, 16 - elapsed);
            this.pendingToolUpdateTimer.unref?.();
          }
          return;
        }
        if (this.pendingToolUpdate?.key === coalesceKey) {
          this.flushPendingToolUpdate(true);
        }
        this.lastToolUpdateKey = coalesceKey;
        this.lastToolUpdateAt = now;
      }
      this.emitPublished(type, detail);
      return;
    }
    if (this.pendingMessageUpdate) {
      const dropSuperseded =
        type === "message_end" &&
        this.messageUpdateCoalesceKey(detail) ===
          this.pendingMessageUpdate.key;
      this.flushPendingMessageUpdate(dropSuperseded);
    }
    if (this.pendingToolUpdate) {
      const dropSuperseded =
        type === "tool_execution_end" &&
        this.toolUpdateCoalesceKey(detail) === this.pendingToolUpdate.key;
      this.flushPendingToolUpdate(dropSuperseded);
    }
    if (type === "message_end") {
      this.lastMessageUpdateKey = undefined;
      this.lastMessageUpdateAt = 0;
    }
    if (type === "tool_execution_end") {
      this.lastToolUpdateKey = undefined;
      this.lastToolUpdateAt = 0;
    }
    this.emitPublished(type, detail);
  }

  private emitPublished(type: string, detail?: Record<string, unknown>) {
    if (type === "tool_execution_update") {
      this.liveTools = reduceLiveTools(this.liveTools, type, detail ?? {});
    } else if (type !== "message_update") {
      this.syncQuestionBridge();
      this.questions.reconcile();
      this.browser.reconcile();
      if (["session_start", "session_switched", "session_created", "session_archived", "workspace_removed"].includes(type)) {
        this.artifacts.revoke();
        if (this.runtime.workspaceSelected) {
          this.interactiveTerminals.retain(
            this.runtime.sessionManager.getSessionId(),
            this.runtime.cwd,
          );
        } else {
          this.interactiveTerminals.dispose();
        }
      }
      this.liveTools = reduceLiveTools(this.liveTools, type, detail ?? {});
    }
    let event: WebEvent = {
      protocolVersion: WEB_PROTOCOL_VERSION,
      sequence: ++this.sequence,
      type,
      timestamp: new Date().toISOString(),
      ...(detail ? { detail } : {}),
    };
    const message = detail?.message;
    // Fast pre-check for oversized streaming live messages: avoid triple full JSON.stringify
    // when the message's raw text/thinking/parts already exceed the event byte budget.
    if (
      LIVE_MESSAGE_EVENTS.has(type) &&
      message &&
      typeof message === "object"
    ) {
      const liveMsg = message as WebLiveMessage;
      let lowerBoundChars = 0;
      if (Array.isArray(liveMsg.parts)) {
        for (const p of liveMsg.parts) {
          if ("text" in p && typeof p.text === "string") {
            lowerBoundChars += p.text.length;
          }
        }
      }
      if (lowerBoundChars > WEB_MAX_EVENT_BYTES - 512) {
        const envelopeOnlyBytes = jsonByteLength({
          ...event,
          detail: { ...detail, message: null },
        });
        event = {
          ...event,
          detail: {
            ...detail,
            message: fitLiveMessage(
              liveMsg,
              Math.max(1024, WEB_MAX_EVENT_BYTES - envelopeOnlyBytes),
            ),
          },
        };
      }
    }
    let serialized = JSON.stringify(event);
    let bytes = Buffer.byteLength(serialized);
    if (
      bytes > WEB_MAX_EVENT_BYTES &&
      LIVE_MESSAGE_EVENTS.has(type) &&
      message &&
      typeof message === "object"
    ) {
      // Each live update repeats the whole message. Trim its reply text to
      // what this exact envelope leaves room for, rather than invalidating
      // every update of a long reply; the persisted entry keeps the full text.
      const currentMessage = (event.detail?.message ?? message) as WebLiveMessage;
      const envelopeBytes = bytes - jsonByteLength(currentMessage);
      event = {
        ...event,
        detail: {
          ...detail,
          message: fitLiveMessage(
            currentMessage,
            WEB_MAX_EVENT_BYTES - envelopeBytes,
          ),
        },
      };
      serialized = JSON.stringify(event);
      bytes = Buffer.byteLength(serialized);
    }
    if (bytes > WEB_MAX_EVENT_BYTES) {
      event = {
        protocolVersion: WEB_PROTOCOL_VERSION,
        sequence: event.sequence,
        type: "state_invalidated",
        timestamp: event.timestamp,
        detail: { reason: "event_too_large", originalType: type },
      };
      serialized = JSON.stringify(event);
    }
    const record = `id: ${event.sequence}\ndata: ${serialized}\n\n`;
    const recordBytes = Buffer.byteLength(record);
    this.events.push({ event, record, recordBytes });
    if (this.events.length - this.eventsHead > WEB_MAX_EVENTS) {
      this.eventsHead += 1;
      if (this.eventsHead >= 64 && this.eventsHead * 2 >= this.events.length) {
        this.events = this.events.slice(this.eventsHead);
        this.eventsHead = 0;
      }
    }
    for (const client of this.clients) {
      this.writeSseRecord(client, record, recordBytes);
    }
    this.onEvent?.(event.type, event.detail);
    traceWeb("sse_event", {
      type: event.type,
      sequence: event.sequence,
      detailKeys: event.detail ? Object.keys(event.detail) : [],
    });
  }

  private syncQuestionBridge() {
    const scope = this.stopping ? undefined : this.runtime.sessionManager;
    if (scope === this.questionSession) return;
    this.unregisterQuestions?.();
    this.unregisterBrowser?.();
    this.unregisterBrowser = undefined;
    if (this.stopping) this.browser.dispose();
    else this.browser.close();
    this.unregisterCommandFeedback?.();
    this.unregisterCommandFeedback = undefined;
    this.unregisterQuestions = undefined;
    this.questionSession = scope;
    this.questions.cancel();
    if (scope) this.unregisterQuestions = registerWebQuestionBridge(scope,
      (toolCallId, questions, signal, handoff) => this.questions.request(toolCallId, questions, signal, handoff));
    if (scope) this.unregisterBrowser = registerWebBrowserBridge(scope, (request, signal) => this.browser.execute(request, signal));
    if (scope) this.unregisterCommandFeedback = registerWebCommandFeedback(scope, (text, level) => {
      if (this.stopping || scope !== this.runtime.sessionManager) return;
      scope.appendCustomEntry(WEB_COMMAND_FEEDBACK, { text: text.slice(0, 12_000), level, truncated: text.length > 12_000 });
      this.publish("command_feedback");
    });
  }

  private unregisterCommandFeedback?: () => void;

  stop() {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.flushPendingMessageUpdate(true);
    this.flushPendingToolUpdate(true);
    this.stopPromise = (async () => {
      this.syncQuestionBridge();
      this.unsubscribeCapabilities();
      this.artifacts.dispose();
      this.interactiveTerminals.dispose();
      this.unsubscribeRuntime();
      this.chooserAbort.abort();
      for (const client of [...this.clients]) this.removeSseClient(client, "end");
      for (const stream of [...this.terminalStreams]) {
        if (!stream.writableEnded) stream.end();
      }
      this.terminalStreams.clear();
      const closeServer = this.server.listening
        ? new Promise<void>((resolve) => {
            const forceClose = setTimeout(
              () => {
                for (const request of this.leaseSensitiveMessages) {
                  request.destroy();
                }
                this.server.closeAllConnections();
              },
              SERVER_CLOSE_DRAIN_MS,
            );
            forceClose.unref();
            this.server.close(() => {
              clearTimeout(forceClose);
              resolve();
            });
            this.server.closeIdleConnections();
          })
        : Promise.resolve();
      const disposeRuntime = (async () => {
        await this.drainLeaseSensitiveRequests();
        await Promise.all([
          this.runtime.dispose(),
          this.gitReviews.dispose?.(),
        ]);
      })();
      const cleanup = Promise.all([disposeRuntime, closeServer]).then(
        () => undefined,
      );
      void cleanup.catch(() => undefined);
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () =>
            reject(
              new Error(
                `Web runtime cleanup did not settle within ${this.shutdownTimeoutMs} ms; cleanup state is uncertain`,
              ),
            ),
          this.shutdownTimeoutMs,
        );
        void cleanup.then(
          () => {
            clearTimeout(timeout);
            resolve();
          },
          (error) => {
            clearTimeout(timeout);
            reject(error);
          },
        );
      });
    })();
    return this.stopPromise;
  }

  private async dispatchRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ) {
    try {
      await this.handle(request, response);
    } catch (error) {
      if (response.destroyed || response.writableEnded) return;
      if (error instanceof PromptFileError) return this.json(response, error.statusCode, { code: error.code, error: error.message });
      if (error instanceof ArtifactError) return this.json(response, error.statusCode, { code: error.code, error: error.message });
      if (error instanceof WebRuntimeRequestError) return this.json(response, error.statusCode, { code: error.code, error: error.message });
      if (error instanceof WebRequestError) {
        return this.json(response, error.statusCode, {
          code: error.code,
          error: error.message,
          ...(error.maxBytes === undefined
            ? {}
            : { maxBytes: error.maxBytes }),
        });
      }
      this.json(response, 500, {
        error: error instanceof Error ? error.message : "request failed",
      });
    }
  }

  private isLeaseSensitiveMutation(request: IncomingMessage) {
    if (request.method === "GET" || request.method === "HEAD") return false;
    const pathname = new URL(request.url ?? "/", `http://${HOST}`).pathname;
    if (pathname === "/api/prompt") return false;
    if (pathname === "/api/prompt-files") return true;
    if (pathname === "/api/artifacts/save" || pathname === "/api/files/mutate") return true;
    if (pathname === "/api/turns/cancel") return true;
    if (pathname === "/api/questions/answer") return true;
    if (pathname.startsWith("/api/browser/")) return true;
    if (pathname === "/api/session/fork") return true;
    if (pathname === "/api/execution-authority" || pathname === "/api/turn-undo") return true;
    if (pathname.startsWith("/api/plan")) return true;
    if (pathname === "/api/compact" || pathname === "/api/prompt-queue") return true;
    return pathname.startsWith("/api/workspaces") ||
      pathname.startsWith("/api/sidebar/") ||
      pathname.startsWith("/api/sessions") ||
      pathname.startsWith("/api/terminal") ||
      pathname === "/api/model" ||
      pathname === "/api/thinking" ||
      pathname === "/api/capabilities/action";
  }

  private async drainLeaseSensitiveRequests() {
    while (this.leaseSensitiveRequests.size > 0) {
      await Promise.allSettled([...this.leaseSensitiveRequests]);
    }
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", `http://${HOST}`);
    const expectedHost = `${HOST}:${this.port}`;
    // Native extension transport has a separate credential and origin scope. It never grants Web API access.
    if (url.pathname === "/api/browser/native" && request.headers.host === expectedHost) {
      const connectionId = url.searchParams.get("connectionId") ?? "";
      const origin = request.headers.origin;
      if (request.method === "OPTIONS" && this.browser.allowsOrigin(connectionId, origin)) {
        response.writeHead(204, { "Access-Control-Allow-Origin": origin!, "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "authorization, content-type", "Vary": "Origin", "Cache-Control": "no-store" });
        return response.end();
      }
      if (!this.browser.authenticate(connectionId, request.headers.authorization, origin)) return this.json(response, 401, { error: "Invalid browser connection credential" });
      if (origin) response.setHeader("Access-Control-Allow-Origin", origin);
      if (request.method !== "POST") return this.json(response, 405, { error: "Browser transport requires POST" });
      const body = await this.readJson(request, 4_300_000);
      if (body.closed === true) { this.browser.disconnect(connectionId); return this.json(response, 200, { closed: true }); }
      if (!validBrowserPages(body.pages, 64) || body.pages.some((page) => !page.id.startsWith(`${connectionId}/`)) ||
        (body.requestId !== undefined && !isWebControllerId(body.requestId)) ||
        (body.error !== undefined && typeof body.error !== "string")) return this.json(response, 400, { error: "Invalid browser transport message" });
      const state = this.browser.pollNative(connectionId, body.pages);
      if (typeof body.requestId === "string") {
        const accepted = this.browser.resultNative(connectionId, body.requestId, body.result, body.error as string | undefined);
        return this.json(response, accepted ? 200 : 409, { accepted, enabled: state.enabled });
      }
      return this.json(response, 200, state);
    }
    if (
      request.headers.host !== expectedHost ||
      (request.headers.origin &&
        request.headers.origin !== `http://${expectedHost}` &&
        !this.allowedOrigins.has(request.headers.origin))
    ) {
      this.json(response, 403, { error: "invalid host or origin" });
      return;
    }
    if (url.pathname === "/" && request.method === "GET") {
      // The credential is issued only to the exact local document origin.
      // allowedOrigins remains an API compatibility option, not a bootstrap grant.
      const site = request.headers["sec-fetch-site"];
      const destination = request.headers["sec-fetch-dest"];
      const mode = request.headers["sec-fetch-mode"];
      let foreignReferrer = false;
      if (request.headers.referer) {
        try { foreignReferrer = new URL(request.headers.referer).origin !== this.origin; }
        catch { foreignReferrer = true; }
      }
      if (
        (request.headers.origin && request.headers.origin !== this.origin) ||
        (site !== undefined && site !== "none" && site !== "same-origin") ||
        (destination !== undefined && destination !== "document") ||
        (mode !== undefined && mode !== "navigate") || foreignReferrer
      ) {
        return this.json(response, 403, { error: "Open the local Web address directly in your browser." });
      }
      const asset = await loadStaticAsset("index.html");
      if (this.cachedIndexHtml?.etag !== asset.etag) {
        const template = asset.body.toString("utf8");
        const rendered = template.replace(
          "<head>",
          `<head><meta name="openpi-web-token" content="${this.token.toString("hex")}">`,
        );
        this.cachedIndexHtml = {
          etag: asset.etag,
          body: Buffer.from(rendered, "utf8"),
        };
      }
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": this.cachedIndexHtml.body.byteLength,
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-src http: https: 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        "Referrer-Policy": "no-referrer",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Cross-Origin-Opener-Policy": "same-origin",
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
      });
      response.end(this.cachedIndexHtml.body);
      return;
    }
    if (
      url.pathname === "/styles.css" ||
      url.pathname === "/app.js" ||
      url.pathname === "/favicon.svg" ||
      /^\/app-[a-zA-Z0-9_.-]+\.js$/u.test(url.pathname) ||
      url.pathname === "/pdf.worker.min.mjs"
    ) {
      if (request.method !== "GET")
        return this.json(response, 405, {
          error: "static assets accept GET only",
        });
      const file = url.pathname.slice(1);
      const asset = await loadStaticAsset(file);
      const rep = resolveStaticRepresentation(
        file,
        asset,
        request.headers["accept-encoding"],
      );
      if (ifNoneMatchMatches(request.headers["if-none-match"], rep.etag)) {
        response.writeHead(304, {
          ETag: rep.etag,
          Vary: "Accept-Encoding",
          "Cache-Control": "no-cache",
        });
        response.end();
        return;
      }
      response.writeHead(200, {
        "Content-Type": file.endsWith(".css")
          ? "text/css; charset=utf-8"
          : file.endsWith(".svg")
            ? "image/svg+xml; charset=utf-8"
            : "text/javascript; charset=utf-8",
        "Content-Length": rep.body.byteLength,
        ETag: rep.etag,
        Vary: "Accept-Encoding",
        ...(rep.encoding ? { "Content-Encoding": rep.encoding } : {}),
        "Cache-Control": "no-cache",
      });
      response.end(rep.body);
      return;
    }
    if (!this.authorized(request))
      return this.json(response, 401, { error: "invalid or missing token" });
    if (url.pathname === "/api/shutdown") {
      request.resume();
      if (request.method !== "POST") {
        response.setHeader("Allow", "POST");
        return this.json(response, 405, { error: "Shutdown requires POST" });
      }
      const shutdown = this.onShutdown;
      if (!shutdown)
        return this.json(response, 503, {
          code: "SHUTDOWN_UNAVAILABLE",
          error: "This host does not provide application shutdown",
        });
      // Do not await cleanup inside this request: the CLI stops the server and
      // drains requests. Finish the receipt first, then hand lifecycle ownership
      // back to the CLI. A disconnected receipt can be retried safely.
      response.once("finish", () => {
        if (this.shutdownRequested) return;
        this.shutdownRequested = true;
        setImmediate(shutdown);
      });
      return this.json(response, 202, { accepted: true });
    }
    if (url.pathname === "/api/browser/connections" && request.method === "POST") {
      const body = await this.readJson(request);
      const controller = request.headers["x-openpi-web-controller"];
      if (!isWebControllerId(controller) || !validBrowserIdentity(body)) return this.json(response, 400, { error: "Invalid browser identity" });
      return this.json(response, 200, this.browser.connect(controller, body));
    }
    if (url.pathname === "/api/settings/browser") {
      const controller = request.headers["x-openpi-web-controller"];
      if (request.method === "POST") {
        const body = await this.readJson(request);
        const { control, embedded, defaultBrowser, externalBrowsers } = body;
        if (!Object.keys(body).length || Object.keys(body).some((key) => !["control", "embedded", "defaultBrowser", "externalBrowsers"].includes(key)) ||
          (control !== undefined && typeof control !== "boolean") || (embedded !== undefined && typeof embedded !== "boolean") ||
          (defaultBrowser !== undefined && !isBrowserId(defaultBrowser)) || (externalBrowsers !== undefined && !isBrowserList(externalBrowsers))) return this.json(response, 400, { error: "Invalid browser preferences" });
        return this.json(response, 403, { error: "Browser permissions and default selection require /openpi-setup." });
      } else if (request.method !== "GET") return this.json(response, 405, { error: "Use GET or POST" });
      return this.json(response, 200, { config: loadSetupConfig().browser, profiles: this.browser.profiles(typeof controller === "string" ? controller : undefined), browsers: await installedBrowsers(), extensionPath: browserExtensionPath, portableExtensionPath: portableBrowserExtensionPath, extensionVersion: BROWSER_EXTENSION_VERSION });
    }
    if (url.pathname === "/api/settings/browser/action" && request.method === "POST") {
      const body = await this.readJson(request);
      if (!isExternalBrowser(body.browser) || !["folder", "manage", "connect"].includes(String(body.action)) || Object.keys(body).some((key) => !["browser", "action"].includes(key))) return this.json(response, 400, { error: "Invalid browser setup action" });
      try { return this.json(response, 200, await browserSetupAction(body.browser, body.action as "folder" | "manage" | "connect", this.origin)); }
      catch { return this.json(response, 422, { error: "Could not open that browser. Open it yourself, then follow the setup steps." }); }
    }
    if (url.pathname === "/api/browser/control" && request.method === "POST") {
      const body = await this.readJson(request, 4_300_000);
      const controller = request.headers["x-openpi-web-controller"];
      if (!isWebControllerId(controller) || typeof body.sessionId !== "string" || !this.adapter.isCurrentSession({ id: body.sessionId, path: typeof body.sessionPath === "string" ? body.sessionPath : "" })) return this.json(response, 409, { error: "An exact active Session and browser controller are required" });
      if (body.requestId !== undefined) {
        if (!isWebControllerId(body.requestId) || (body.error !== undefined && typeof body.error !== "string")) return this.json(response, 400, { error: "Invalid browser result" });
        if (body.pages !== undefined) {
          if (!validBrowserPages(body.pages)) return this.json(response, 400, { error: "Invalid embedded pages" });
          this.browser.poll(body.sessionId, controller, body.pages);
        }
        const accepted = this.browser.result(body.sessionId, controller, body.requestId, body.result, body.error as string | undefined);
        return this.json(response, accepted ? 200 : 409, { accepted });
      }
      if (!validBrowserPages(body.pages)) return this.json(response, 400, { error: "Invalid embedded pages" });
      return this.json(response, 200, { pending: this.browser.poll(body.sessionId, controller, body.pages) });
    }
    if (url.pathname === "/api/terminal/events") {
      if (request.method !== "GET")
        return this.json(response, 405, {
          error: "terminal events require GET",
        });
      return this.interactiveTerminalEvents(request, response, url);
    }
    if (url.pathname === "/api/terminal") {
      if (request.method === "POST") {
        const body = await this.readJson(request);
        if (
          Object.keys(body).some((key) => !["sessionId", "cols", "rows", "createKey"].includes(key)) ||
          typeof body.sessionId !== "string" ||
          !isBoundedInteger(body.cols, 2, 1_000) ||
          !isBoundedInteger(body.rows, 2, 1_000) ||
          (body.createKey !== undefined &&
            (typeof body.createKey !== "string" ||
              !/^[a-zA-Z0-9:_-]{1,160}$/u.test(body.createKey)))
        ) {
          return this.json(response, 400, {
            code: "INVALID_TERMINAL_CREATE_REQUEST",
            error:
              "an exact Session id and bounded terminal dimensions are required",
          });
        }
        const terminalRequest = { sessionId: body.sessionId, cols: body.cols, rows: body.rows,
          ...(typeof body.createKey === "string" ? { createKey: body.createKey } : {}) };
        return this.serializeSessionFileMutation(async () => {
          const cwd = await this.requireActiveToolSession(terminalRequest.sessionId, response);
          if (!cwd) return;
          workspaceState(cwd).opaqueGeneration++;
          const terminal = await this.interactiveTerminals.create({
            ...terminalRequest,
            cwd,
          });
          return this.json(response, terminal.reused ? 200 : 201, terminal);
        });
      }
      const sessionId = url.searchParams.get("sessionId");
      const id = url.searchParams.get("id");
      if (
        !this.validTerminalQuery(url, ["sessionId", "id"]) ||
        !sessionId ||
        !id
      ) {
        return this.json(response, 400, {
          code: "INVALID_TERMINAL_TARGET",
          error: "an exact terminal and Session id are required",
        });
      }
      if (!(await this.requireActiveToolSession(sessionId, response))) return;
      if (request.method === "GET") {
        const terminal = this.interactiveTerminals.get(sessionId, id);
        return terminal
          ? this.json(response, 200, terminal)
          : this.json(response, 404, {
              code: "TERMINAL_NOT_FOUND",
              error: "the interactive terminal expired or closed",
            });
      }
      if (request.method === "DELETE") {
        this.interactiveTerminals.close(sessionId, id);
        return this.json(response, 200, { closed: true });
      }
      return this.json(response, 405, {
        error: "terminal accepts GET, POST, or DELETE",
      });
    }
    if (url.pathname === "/api/terminal/input") {
      if (request.method !== "POST")
        return this.json(response, 405, {
          error: "terminal input requires POST",
        });
      const body = await this.readJson(request);
      if (
        Object.keys(body).length !== 3 ||
        typeof body.sessionId !== "string" ||
        typeof body.id !== "string" ||
        typeof body.data !== "string" ||
        body.data.length === 0 ||
        body.data.length > INTERACTIVE_TERMINAL_MAX_INPUT
      ) {
        return this.json(response, 400, {
          code: "INVALID_TERMINAL_INPUT",
          error: "bounded input for an exact terminal is required",
        });
      }
      if (!(await this.requireActiveToolSession(body.sessionId, response)))
        return;
      return this.interactiveTerminals.write(
        body.sessionId,
        body.id,
        body.data,
      )
        ? this.json(response, 200, { written: true })
        : this.json(response, 404, {
            code: "TERMINAL_NOT_FOUND",
            error: "the interactive terminal expired or closed",
          });
    }
    if (url.pathname === "/api/terminal/resize") {
      if (request.method !== "POST")
        return this.json(response, 405, {
          error: "terminal resize requires POST",
        });
      const body = await this.readJson(request);
      if (
        Object.keys(body).length !== 4 ||
        typeof body.sessionId !== "string" ||
        typeof body.id !== "string" ||
        !isBoundedInteger(body.cols, 2, 1_000) ||
        !isBoundedInteger(body.rows, 2, 1_000)
      ) {
        return this.json(response, 400, {
          code: "INVALID_TERMINAL_RESIZE",
          error: "bounded dimensions for an exact terminal are required",
        });
      }
      if (!(await this.requireActiveToolSession(body.sessionId, response)))
        return;
      return this.interactiveTerminals.resize(
        body.sessionId,
        body.id,
        body.cols,
        body.rows,
      )
        ? this.json(response, 200, { resized: true })
        : this.json(response, 404, {
            code: "TERMINAL_NOT_FOUND",
            error: "the interactive terminal expired or closed",
          });
    }
    if (url.pathname.startsWith("/api/artifacts/") || url.pathname === "/api/files/mutate") {
      try { await this.adapter.requireWorkspace(this.runtime.cwd); }
      catch { throw new ArtifactError("ARTIFACT_DENIED", 403, "File access requires an available Session workspace."); }
    }
    if (url.pathname === "/api/files/mutate") {
      if (request.method !== "POST") return this.json(response, 405, { error: "Workspace file changes require POST" });
      const body = await this.readJson(request, Math.ceil(WEB_PROMPT_FILE_MAX_BYTES / 3) * 4 + 64 * 1024);
      const imported = body.kind === "import-file";
      const move = body.kind === "move";
      const trash = body.kind === "trash";
      const restore = body.kind === "restore";
      if (body.access !== "write-workspace-file" || typeof body.sessionId !== "string" || !body.sessionId || body.sessionId.length > 128 ||
        typeof body.sessionPath !== "string" || !body.sessionPath || body.sessionPath.length > 4096 ||
        (!trash && !restore && (typeof body.directory !== "string" || typeof body.name !== "string")) ||
        !["create-file", "create-directory", "import-file", "move", "trash", "restore"].includes(String(body.kind)) ||
        Object.keys(body).some((key) => !["access", "sessionId", "sessionPath", "kind", ...(restore ? ["id", "identity"] : trash ? ["path", "identity"] : ["directory", "name", ...(move ? ["path", "identity"] : []), ...(imported ? ["data", "createParents"] : [])])].includes(key)) ||
        (imported && (typeof body.data !== "string" || (body.createParents !== undefined && typeof body.createParents !== "boolean"))) ||
        ((move || trash) && (typeof body.path !== "string" || typeof body.identity !== "string")) ||
        (restore && (typeof body.id !== "string" || typeof body.identity !== "string")))
        return this.json(response, 400, { error: "An explicit exact-Session workspace-file change is required" });
      let mutation: import("../protocol/artifacts.ts").WorkspaceFileMutation;
      if (restore && typeof body.id === "string" && typeof body.identity === "string") mutation = { kind: "restore", id: body.id, identity: body.identity };
      else if (trash && typeof body.path === "string" && typeof body.identity === "string") mutation = { kind: "trash", path: body.path, identity: body.identity };
      else if (typeof body.directory === "string" && typeof body.name === "string") {
        const common = { directory: body.directory, name: body.name };
        if (move && typeof body.path === "string" && typeof body.identity === "string") mutation = { ...common, kind: "move", path: body.path, identity: body.identity };
        else if (imported && typeof body.data === "string") mutation = { ...common, kind: "import-file", data: body.data, ...(body.createParents === true ? { createParents: true } : {}) };
        else mutation = { ...common, kind: body.kind === "create-directory" ? "create-directory" : "create-file" };
      } else return this.json(response, 400, { error: "Invalid workspace file operation" });
      const {sessionId, sessionPath} = body;
      const result = await withWorkspaceWrite(this.runtime.cwd, () => this.artifacts.mutateFile(sessionId, sessionPath, mutation));
      return this.json(response, 201, result);
    }
    if (url.pathname === "/api/artifacts/trash") {
      if (request.method !== "GET") return this.json(response, 405, { error: "Workspace trash listing requires GET" });
      return this.json(response, 200, await this.artifacts.listTrash(url.searchParams.get("sessionId") ?? "", url.searchParams.get("sessionPath") ?? "", url.searchParams.get("cursor") ?? undefined));
    }
    if (url.pathname === "/api/artifacts/resolve") {
      if (request.method !== "POST") return this.json(response, 405, { error: "File access requires POST" });
      const body = await this.readJson(request);
      if (typeof body.sessionId !== "string" || typeof body.reference !== "string" || body.access !== "read-file" || (body.parent !== undefined && typeof body.parent !== "string")) return this.json(response, 400, { error: "An explicit Session file-read request is required" });
      const handle = await this.artifacts.resolveFile(body.sessionId, body.reference, body.parent);
      return this.json(response, 200, { handle });
    }
    if (url.pathname === "/api/artifacts/files") {
      if (request.method === "DELETE") {
        const cursor = url.searchParams.get("cursor");
        if (!cursor || cursor.length > 100) return this.json(response, 400, { error: "A file-list cursor is required" });
        this.artifacts.releaseListing(cursor);
        return this.json(response, 200, { released: true });
      }
      if (request.method !== "GET") return this.json(response, 405, { error: "Directory listing requires GET" });
      const sessionId = url.searchParams.get("sessionId");
      const sessionPath = url.searchParams.get("sessionPath");
      if (!sessionId || !sessionPath || sessionId.length > 128 || sessionPath.length > 4096) return this.json(response, 400, { error: "An exact Session is required" });
      return this.json(response, 200, await this.artifacts.listFiles(sessionId, url.searchParams.get("path") ?? ".", url.searchParams.get("query") ?? "", sessionPath, url.searchParams.get("cursor") ?? undefined));
    }
    if (url.pathname === "/api/artifacts/authorize-file") {
      if (request.method !== "POST") return this.json(response, 405, { error: "File authorization requires POST" });
      const body = await this.readJson(request);
      if (Object.keys(body).length !== 3 || typeof body.sessionId !== "string" || typeof body.reference !== "string" || body.access !== "read-external-file")
        return this.json(response, 400, { error: "An explicit single-file authorization is required" });
      const handle = await this.artifacts.authorizeFile(body.sessionId, body.reference);
      return this.json(response, 200, { handle });
    }
    if (url.pathname === "/api/artifacts/save") {
      if (request.method !== "POST") return this.json(response, 405, { error: "Saving requires POST" });
      const body = await this.readJson(request, 6 * 1024 * 1024 + 2048);
      if (body.access !== "write-workspace-file" || typeof body.sessionId !== "string" || typeof body.handle !== "string" || typeof body.revision !== "string" || typeof body.text !== "string") return this.json(response, 400, { error: "An explicit versioned workspace-file save is required" });
      const {handle, sessionId, revision, text} = body;
      return this.json(response, 200, await withWorkspaceWrite(this.runtime.cwd, () => this.artifacts.save(handle, sessionId, revision, text)));
    }
    if (url.pathname === "/api/artifacts/content") {
      const handle = url.searchParams.get("handle");
      const sessionId = url.searchParams.get("sessionId");
      if (!handle || !sessionId || handle.length > 100 || sessionId.length > 500) return this.json(response, 400, { error: "File handle and Session are required" });
      if (request.method === "DELETE") {
        this.artifacts.release(handle, sessionId);
        return this.json(response, 200, { released: true });
      }
      if (request.method !== "GET") return this.json(response, 405, { error: "File content accepts GET or DELETE" });
      const download = url.searchParams.get("download") === "1";
      if (url.searchParams.get("metadata") === "1" && !download)
        return this.json(response, 200, await this.artifacts.metadata(handle, sessionId));
      const revision = url.searchParams.get("revision") ?? undefined;
      if (download && !/^[a-f0-9]{64}$/u.test(revision ?? "")) return this.json(response, 400, { error: "Download requires the preview content revision" });
      const offset = Number(url.searchParams.get("offset") ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > 20 * 1024 * 1024) return this.json(response, 400, { error: "A bounded text offset is required" });
      const result = await this.artifacts.read(handle, sessionId, revision, offset);
      if (!download) return this.json(response, 200, result.preview);
      response.writeHead(200, {
        "Content-Type": "application/octet-stream", "Content-Length": result.bytes.length,
        "Content-Disposition": `attachment; filename="artifact"; filename*=UTF-8''${encodeURIComponent(result.preview.artifact.name).replace(/['()*]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin",
      });
      response.end(result.bytes);
      return;
    }
    if (
      url.pathname === "/api/workspaces/select" &&
      request.method === "POST"
    ) {
      const path = await this.directoryChooser(this.chooserAbort.signal);
      if (!path) return this.json(response, 200, { cancelled: true });
      const importedPath = await this.adapter.importWorkspace(path);
      this.publish("workspace_imported", { path: importedPath });
      return this.json(response, 201, { path: importedPath });
    }
    if (url.pathname === "/api/workspaces" && request.method === "POST") {
      const body = await this.readJson(request);
      if (typeof body.path !== "string" || body.path.trim().length === 0) {
        return this.json(response, 400, {
          error: "workspace path is required",
        });
      }
      const path = await this.adapter.importWorkspace(body.path);
      this.publish("workspace_imported", { path });
      return this.json(response, 201, { path });
    }
    if (url.pathname === "/api/workspaces" && request.method === "PATCH") {
      const body = await this.readJson(request);
      if (typeof body.path !== "string" || typeof body.name !== "string") {
        return this.json(response, 400, {
          error: "workspace path and name are required",
        });
      }
      const name = await this.adapter.renameWorkspace(body.path, body.name);
      this.publish("workspace_renamed", { path: body.path, name });
      return this.json(response, 200, { path: body.path, name });
    }
    if (url.pathname === "/api/workspaces" && request.method === "DELETE") {
      const path = url.searchParams.get("path");
      if (!path)
        return this.json(response, 400, {
          error: "workspace path is required",
        });
      await this.adapter.removeWorkspace(path);
      this.publish("workspace_removed", { path });
      return this.json(response, 200, { path, removed: true });
    }
    if (url.pathname === "/api/sessions" && request.method === "POST") {
      const body = await this.readJson(request);
      if (
        typeof body.workspacePath !== "string" ||
        typeof body.commandId !== "string" ||
        body.commandId.length === 0 ||
        body.commandId.length > 128
      ) {
        return this.json(response, 400, {
          error: "workspace path and bounded commandId are required",
        });
      }
      const workspacePath = await this.adapter.requireWorkspace(
        body.workspacePath,
      );
      const result = await this.runtime.newSession(workspacePath, {
        commandId: body.commandId,
      });
      const sessionPath =
        result.sessionPath ??
        this.runtime.sessionManager.getSessionFile() ??
        `current:${result.sessionId}`;
      await this.gitReviews.capture(sessionPath, this.runtime.cwd);
      if (!result.replayed) this.publish("session_created", {
        workspacePath,
        sessionId: result.sessionId,
        commandId: body.commandId,
        ...(result.sessionPath ? { sessionPath: result.sessionPath } : {}),
      });
      return this.json(response, 201, {
        ...result,
        commandId: body.commandId,
      });
    }
    if (url.pathname === "/api/sessions" && request.method === "PATCH") {
      const body = await this.readJson(request);
      if (typeof body.path !== "string" || typeof body.name !== "string") {
        return this.json(response, 400, {
          error: "session path and name are required",
        });
      }
      const path = body.path;
      const requestedName = body.name;
      const name = await this.serializeSessionFileMutation(() => this.adapter.renameSession(path, requestedName));
      this.publish("session_renamed", { sessionPath: body.path, name });
      return this.json(response, 200, { path: body.path, name });
    }
    if (url.pathname === "/api/workspaces/worktrees" && request.method === "GET") {
      const path = url.searchParams.get("path");
      const cursor = url.searchParams.get("cursor") ?? undefined;
      if (!path || path.length > 4096 || !isAbsolute(path) || /[\u0000-\u001f\u007f]/u.test(path) ||
          [...url.searchParams.keys()].some((key) => !["path", "cursor"].includes(key) || url.searchParams.getAll(key).length !== 1) || (cursor?.length ?? 0) > 256)
        return this.json(response, 400, { error: "An exact workspace and bounded cursor are required" });
      if (!this.runtime.listRetainedWorktrees) return this.json(response, 501, { error: "Managed worktree discovery is unavailable" });
      try {
        const workspace = await this.adapter.requireWorkspace(path);
        return this.json(response, 200, await this.runtime.listRetainedWorktrees(workspace, cursor));
      } catch (error) {
        const failure = this.runtimeRequestFailure(error, "WORKTREE_LIST_FAILED", "Managed worktrees could not be inspected");
        return this.json(response, failure.status, { code: failure.code, error: failure.error });
      }
    }
    if (url.pathname === "/api/sessions/worktree-release" && request.method === "POST") {
      const body = await this.readJson(request);
      if (Object.keys(body).length !== 4 || !Object.keys(body).every((key) => ["commandId", "sessionId", "sessionPath", "worktreePath"].includes(key)) ||
          !boundedIdentity(body.commandId) || !boundedIdentity(body.sessionId) || !validSessionPath(body.sessionPath) || body.sessionPath.length > 4096 ||
          typeof body.worktreePath !== "string" || !isAbsolute(body.worktreePath) || body.worktreePath.length > 4096 || /[\u0000-\u001f\u007f]/u.test(body.worktreePath))
        return this.json(response, 400, { error: "An exact managed worktree and native child identity are required" });
      if (!this.runtime.releaseSessionWorktree) return this.json(response, 501, { error: "Managed worktree release is unavailable" });
      const exact = { commandId: body.commandId, sessionId: body.sessionId, sessionPath: body.sessionPath, worktreePath: body.worktreePath };
      try {
        const result = await this.serializeSessionFileMutation(() => this.runtime.releaseSessionWorktree!(exact,
          () => this.interactiveTerminals.hasWorktreeReferences?.(exact.worktreePath) !== false));
        return this.json(response, 200, result);
      } catch (error) {
        const failure = this.runtimeRequestFailure(error, "WORKTREE_RELEASE_FAILED", "The managed worktree release could not be confirmed");
        return this.json(response, failure.status, { code: failure.code, error: failure.error });
      }
    }
    if (url.pathname === "/api/sessions/delete" && request.method === "POST") {
      const body = await this.readJson(request);
      if (Object.keys(body).length !== 3 || !Object.keys(body).every((key) => ["commandId", "sessionId", "sessionPath"].includes(key)) ||
        !boundedIdentity(body.commandId) || !boundedIdentity(body.sessionId) || !validSessionPath(body.sessionPath) || body.sessionPath.length > 4096)
        return this.json(response, 400, { code: "INVALID_SESSION_DELETE", error: "An exact Session and command identity are required" });
      if (!this.runtime.deleteSession) return this.json(response, 501, { code: "SESSION_DELETE_UNAVAILABLE", error: "Native Session deletion is unavailable" });
      const exact = { commandId: body.commandId, sessionId: body.sessionId, sessionPath: body.sessionPath };
      try {
        const result = await this.serializeSessionFileMutation(async () => {
          // Runtime validates the actual file and owns quiescence, cancellation
          // and retry receipts, including retries after the file is gone.
          const deleted = await this.runtime.deleteSession!(exact);
          if (deleted.state !== "deleted") return deleted;
          let metadataCleanupPending = false;
          try { await this.adapter.forgetDeletedSession(exact.sessionPath, exact.sessionId); }
          catch { metadataCleanupPending = true; }
          this.publish("session_deleted", { sessionPath: exact.sessionPath, sessionId: exact.sessionId });
          return { ...deleted, ...(metadataCleanupPending ? { metadataCleanupPending } : {}) };
        });
        return this.json(response, 200, result);
      } catch (error) {
        const failure = this.runtimeRequestFailure(error, "SESSION_DELETE_FAILED", "The Session could not be deleted");
        return this.json(response, failure.status, { code: failure.code, error: failure.error });
      }
    }
    if (["/api/sessions/markdown", "/api/sessions/open-targets", "/api/sessions/fork-options"].includes(url.pathname) && request.method === "GET") {
      const path = url.searchParams.get("sessionPath");
      const id = url.searchParams.get("sessionId");
      if (!validSessionPath(path) || path.length > 4096 || !boundedIdentity(id) || url.searchParams.size !== 2)
        return this.json(response, 400, { error: "An exact Session identity is required" });
      try {
        const session = await this.adapter.requireSession(path).catch(() => undefined);
        if (!session || session.id !== id) throw new WebRuntimeRequestError("The exact Session is unavailable", "SESSION_CONFLICT", 409);
        if (url.pathname === "/api/sessions/fork-options") {
          if (session.archived || !this.runtime.sessionForkOptions) return this.json(response, 200, { local: false, worktree: false, reason: session.archived ? "archived" : "unavailable" });
          return this.json(response, 200, await this.runtime.sessionForkOptions({ sessionPath: path, sessionId: id }));
        }
        return url.pathname === "/api/sessions/markdown"
          ? this.json(response, 200, await this.adapter.sessionMarkdown(path, id), WEB_SESSION_MARKDOWN_MAX_BYTES)
          : this.json(response, 200, { targets: await sessionOpenTargets() });
      } catch (error) {
        const failure = this.runtimeRequestFailure(error, "SESSION_READ_FAILED", "The Session could not be read");
        return this.json(response, failure.status, { code: failure.code, error: failure.error });
      }
    }
    if (url.pathname === "/api/sessions/open" && request.method === "POST") {
      const body = await this.readJson(request);
      if (Object.keys(body).length !== 3 || !Object.keys(body).every((key) => ["sessionId", "sessionPath", "target"].includes(key)) ||
        !boundedIdentity(body.sessionId) || !validSessionPath(body.sessionPath) || body.sessionPath.length > 4096 || !boundedIdentity(body.target))
        return this.json(response, 400, { error: "An exact Session identity and application are required" });
      try {
        const session = await this.adapter.requireSession(body.sessionPath).catch(() => undefined);
        if (!session || session.id !== body.sessionId) throw new WebRuntimeRequestError("The exact Session is unavailable", "SESSION_CONFLICT", 409);
        return this.json(response, 200, await openSessionDirectory(session.cwd, body.target));
      } catch (error) {
        const failure = this.runtimeRequestFailure(error, "SESSION_OPEN_FAILED", "The project directory could not be opened");
        return this.json(response, failure.status, { code: failure.code, error: failure.error });
      }
    }
    if (url.pathname === "/api/sidebar/pin" && request.method === "POST") {
      const body = await this.readJson(request);
      if (Object.keys(body).some((key) => !["target", "pinned", "before"].includes(key)) || !validSidebarPinTarget(body.target) || typeof body.pinned !== "boolean" || (body.before !== undefined && body.before !== null && !validSidebarPinTarget(body.before))) return this.json(response, 400, { error: "An exact sidebar target, pin state and optional pin anchor are required" });
      await this.adapter.setSidebarPin(body.target, body.pinned, body.before as WebSidebarPinTarget | null | undefined);
      this.publish("sidebar_pins_changed", {});
      return this.json(response, 200, { saved: true });
    }
    if (url.pathname === "/api/workspaces/order" && request.method === "POST") {
      const body = await this.readJson(request);
      const validPath = (path: unknown): path is string => typeof path === "string" && isAbsolute(path) && path.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(path);
      if (Object.keys(body).some((key) => !["path", "before"].includes(key)) || !validPath(body.path) || body.before !== undefined && body.before !== null && !validPath(body.before)) return this.json(response, 400, { error: "A project path and optional project order anchor are required" });
      await this.adapter.setWorkspaceOrder(body.path, body.before as string | null | undefined);
      this.publish("workspace_order_changed", {});
      return this.json(response, 200, { saved: true });
    }
    if (url.pathname === "/api/sessions/order" && request.method === "POST") {
      const body = await this.readJson(request);
      if (Object.keys(body).some((key) => !["path", "id", "before"].includes(key)) || !validSidebarIdentity(body) || (body.before !== undefined && body.before !== null && (!validSidebarIdentity(body.before) || Object.keys(body.before).some((key) => !["path", "id"].includes(key))))) return this.json(response, 400, { error: "An exact Session identity and optional order anchor are required" });
      await this.adapter.setSessionOrder(body.path, body.id, body.before as { path: string; id: string } | null | undefined);
      this.publish("session_order_changed", {});
      return this.json(response, 200, { saved: true });
    }
    if (url.pathname === "/api/sessions/read" && request.method === "POST") {
      const body = await this.readJson(request);
      if (Object.keys(body).some((key) => !["path", "id", "read", "expectedRevision"].includes(key)) || !validSidebarIdentity(body) || typeof body.read !== "boolean" || typeof body.expectedRevision !== "string" || !body.expectedRevision || body.expectedRevision.length > 200 || /[\u0000-\u001f\u007f]/u.test(body.expectedRevision)) return this.json(response, 400, { error: "An exact Session identity, reading state and observed read revision are required" });
      await this.adapter.setSessionRead(body.path, body.id, body.read, body.expectedRevision);
      this.publish("session_read_state_changed", { sessionPath: body.path, sessionId: body.id });
      return this.json(response, 200, { saved: true });
    }
    if (url.pathname === "/api/sessions/pin" && request.method === "POST") {
      const body = await this.readJson(request);
      const before = body.before;
      if (typeof body.path !== "string" || typeof body.id !== "string" || typeof body.pinned !== "boolean") {
        return this.json(response, 400, { error: "Session identity and pin state are required" });
      }
      let anchor: { path: string; id: string } | null | undefined;
      if (before === null) anchor = null;
      else if (before !== undefined) {
        if (typeof before !== "object" || !("path" in before) || !("id" in before) || typeof before.path !== "string" || typeof before.id !== "string") {
          return this.json(response, 400, { error: "Invalid pin order anchor" });
        }
        anchor = { path: before.path, id: before.id };
      }
      await this.adapter.setSessionPin(body.path, body.id, body.pinned, anchor);
      this.publish("session_pins_changed", {});
      return this.json(response, 200, { saved: true });
    }
    if (url.pathname === "/api/sessions/archive" && request.method === "POST") {
      const path = url.searchParams.get("path");
      if (!path) return this.json(response, 400, { error: "session path is required" });
      await this.adapter.archiveSession(path);
      this.publish("session_archived", { sessionPath: path });
      return this.json(response, 200, { path, archived: true });
    }
    if (url.pathname === "/api/sessions/unarchive" && request.method === "POST") {
      const path = url.searchParams.get("path");
      if (!path) return this.json(response, 400, { error: "session path is required" });
      await this.adapter.unarchiveSession(path);
      this.publish("session_unarchived", { sessionPath: path });
      return this.json(response, 200, { path, archived: false });
    }
    if (url.pathname === "/api/sessions/select" && request.method === "POST") {
      const body = await this.readJson(request);
      if (typeof body.path !== "string" || body.path.trim().length === 0 || body.expectedSessionId !== undefined && !boundedIdentity(body.expectedSessionId)) {
        return this.json(response, 400, { error: "session path is required" });
      }
      const session = await this.adapter.requireSession(body.path);
      if (body.expectedSessionId !== undefined && session.id !== body.expectedSessionId)
        return this.json(response, 409, { code: "SESSION_CONFLICT", error: "The exact Session is no longer available" });
      const result =
        this.adapter.isCurrentSession(session)
          ? { cancelled: false }
          : await this.runtime.switchSession(session.path);
      this.publish("session_selected", { sessionPath: session.path });
      return this.json(response, 200, result);
    }
    if (["/api/providers/login", "/api/providers/login/respond", "/api/providers/login/cancel", "/api/providers/logout"].includes(url.pathname) && request.method === "POST") {
      const body = await this.readJson(request);
      const action = url.pathname.split("/").at(-1);
      const fields = action === "respond" ? ["sessionId", "id", "promptId", "value"] : action === "cancel" ? ["sessionId", "id"] : ["sessionId", "provider"];
      if (Object.keys(body).length !== fields.length || fields.some((field) => typeof body[field] !== "string") ||
        typeof body.sessionId !== "string" || !body.sessionId || body.sessionId.length > 128 ||
        ("provider" in body && (typeof body.provider !== "string" || !/^[a-zA-Z0-9._-]{1,160}$/u.test(body.provider))) ||
        ("id" in body && (typeof body.id !== "string" || !body.id || body.id.length > 128)) ||
        ("promptId" in body && (typeof body.promptId !== "string" || !body.promptId || body.promptId.length > 128)) ||
        ("value" in body && (typeof body.value !== "string" || body.value.length > 8192 || /[\r\n\u0000]/u.test(body.value))))
        return this.json(response, 400, { error: "Invalid account login request" });
      if (body.sessionId !== this.runtime.sessionManager.getSessionId()) return this.json(response, 409, { code: "PROVIDER_LOGIN_CONFLICT", error: "The active Session changed. Refresh before continuing." });
      try {
        if (action === "respond" && typeof body.id === "string" && typeof body.promptId === "string" && typeof body.value === "string" && this.runtime.respondProviderLogin)
          return this.json(response, 200, this.runtime.respondProviderLogin(body.sessionId, body.id, body.promptId, body.value));
        if (action === "cancel" && typeof body.id === "string" && this.runtime.cancelProviderLogin)
          return this.json(response, 200, this.runtime.cancelProviderLogin(body.sessionId, body.id));
        if (action === "login" && typeof body.provider === "string" && this.runtime.startProviderLogin)
          return this.json(response, 200, await this.runtime.startProviderLogin(body.sessionId, body.provider));
        if (action === "logout" && typeof body.provider === "string" && this.runtime.logoutProvider) {
          const result = await this.runtime.logoutProvider(body.sessionId, body.provider);
          this.publish("settings_changed", {});
          return this.json(response, 200, result);
        }
        return this.json(response, 501, { error: "Account login is unavailable" });
      } catch (error) {
        // Native errors may carry a committed credential or an authorization code.
        return this.json(response, error instanceof WebRuntimeRequestError ? error.statusCode : 422, {
          error: "Could not complete account login. Refresh its status before retrying.",
          ...(error instanceof WebRuntimeRequestError ? { code: error.code } : {}),
        });
      }
    }
    if (url.pathname === "/api/providers/api-key" && request.method === "POST") {
      const body = await this.readJson(request);
      if (Object.keys(body).length !== 3 || typeof body.sessionId !== "string" || typeof body.provider !== "string" || body.provider.length > 160 || typeof body.apiKey !== "string" || !body.apiKey.trim() || body.apiKey.length > 8192 || /[\r\n\u0000]/u.test(body.apiKey)) {
        return this.json(response, 400, { error: "sessionId, provider and a valid API key are required" });
      }
      if (!this.runtime.saveProviderKey) return this.json(response, 501, { error: "Provider configuration unavailable" });
      try {
        await this.runtime.saveProviderKey(body.sessionId, body.provider, body.apiKey.trim());
        this.publish("settings_changed", {});
        return this.json(response, 200, { saved: true });
      } catch (error) {
        // Provider errors can contain credential material. Never project them.
        return this.json(response, error instanceof WebRuntimeRequestError ? error.statusCode : 422, {
          error: "Could not complete credential save. Wait for an idle Session, refresh status and retry; this provider may require additional authentication settings.",
        });
      }
    }
    if (url.pathname === "/api/providers/configuration" && request.method === "POST") {
      const body = await this.readJson(request);
      if (Object.keys(body).length !== 3 || typeof body.sessionId !== "string" || typeof body.revision !== "string" || !validProviderConfigurationChange(body.change)) return this.json(response, 400, { error: "Invalid provider configuration" });
      if (!this.runtime.changeProviderConfiguration) return this.json(response, 501, { error: "Provider configuration unavailable" });
      try {
        await this.runtime.changeProviderConfiguration(body.sessionId, body.revision, body.change);
        this.publish("settings_changed", {});
        return this.json(response, 200, { saved: true });
      } catch (error) {
        return this.json(response, error instanceof WebRuntimeRequestError ? error.statusCode : 422, {
          error: "Could not save provider configuration. Refresh configuration before retrying.",
          ...(error instanceof WebRuntimeRequestError ? { code: error.code } : {}),
        });
      }
    }
    if (url.pathname === "/api/models/default" && request.method === "POST") {
      const body = await this.readJson(request);
      if (Object.keys(body).length !== 4 ||
        typeof body.sessionId !== "string" || !body.sessionId || body.sessionId.length > 128 ||
        !validSessionPath(body.sessionPath) ||
        typeof body.provider !== "string" || !/^[a-zA-Z0-9._-]{1,160}$/u.test(body.provider) ||
        typeof body.modelId !== "string" || !body.modelId || body.modelId.length > 256 || /[\u0000-\u001f]/u.test(body.modelId)) {
        return this.json(response, 400, { error: "Invalid model default" });
      }
      if (!this.runtime.saveModelDefault) return this.json(response, 501, { error: "Model defaults unavailable" });
      try {
        const defaults = await this.runtime.saveModelDefault(body.provider, body.modelId, {
          expectedSessionId: body.sessionId, expectedSessionPath: body.sessionPath,
        });
        this.publish("settings_changed", {});
        return this.json(response, 200, defaults);
      } catch (error) {
        return this.json(response, error instanceof WebRuntimeRequestError ? error.statusCode : 422, {
          error: "Could not save the model default. Refresh status before retrying.",
          ...(error instanceof WebRuntimeRequestError ? { code: error.code } : {}),
        });
      }
    }
    if (url.pathname === "/api/models/configuration" && request.method === "POST") {
      const body = await this.readJson(request);
      if (Object.keys(body).length !== 3 || typeof body.sessionId !== "string" || typeof body.revision !== "string" || !validModelConfiguration(body.model)) return this.json(response, 400, { error: "Invalid model configuration" });
      if (!this.runtime.saveModelConfiguration) return this.json(response, 501, { error: "Model configuration unavailable" });
      try {
        await this.runtime.saveModelConfiguration(body.sessionId, body.revision, body.model);
        this.publish("settings_changed", {});
        return this.json(response, 200, { saved: true });
      } catch (error) {
        // Native/provider failures can include secrets. Only project typed codes.
        const typed = error instanceof WebRuntimeRequestError;
        return this.json(response, typed ? error.statusCode : 422, {
          ...(typed ? { code: error.code } : {}),
          error: typed && error.code === "MODEL_CONFIGURATION_CONFLICT"
            ? "Model configuration changed; refresh before saving"
            : "Could not complete model save. Wait for an idle Session and refresh configuration before retrying.",
        });
      }
    }
    if (url.pathname === "/api/models/discover" && request.method === "POST") {
      const body = await this.readJson(request);
      if (Object.keys(body).some((key) => !["sessionId", "connection"].includes(key)) || typeof body.sessionId !== "string" || !validProviderDiscovery(body.connection)) return this.json(response, 400, { error: "Invalid provider connection" });
      if (!this.runtime.discoverProviderModels) return this.json(response, 501, { error: "Model discovery unavailable" });
      const controller = new AbortController();
      const cancel = () => controller.abort();
      response.once("close", cancel);
      try {
        const result = await this.runtime.discoverProviderModels(body.sessionId, body.connection, AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]));
        return this.json(response, 200, result);
      } catch {
        return this.json(response, 422, { error: "Could not read model catalog. Check the endpoint and credentials, or add a model manually." });
      } finally { response.off("close", cancel); }
    }
    if (url.pathname === "/api/models/configurations" && request.method === "POST") {
      const body = await this.readJson(request);
      if (Object.keys(body).some((key) => !["sessionId", "revision", "models"].includes(key)) || typeof body.sessionId !== "string" || typeof body.revision !== "string" || !Array.isArray(body.models) || !body.models.length || body.models.length > 100 || !body.models.every(validModelConfiguration)) return this.json(response, 400, { error: "Invalid model configurations" });
      if (!this.runtime.saveModelConfigurations) return this.json(response, 501, { error: "Model configuration unavailable" });
      try {
        await this.runtime.saveModelConfigurations(body.sessionId, body.revision, body.models);
        this.publish("settings_changed", {});
        return this.json(response, 200, { saved: true });
      } catch (error) {
        return this.json(response, error instanceof WebRuntimeRequestError ? error.statusCode : 422, { error: "Could not save models. Refresh configuration before retrying.", ...(error instanceof WebRuntimeRequestError ? { code: error.code } : {}) });
      }
    }
    if (url.pathname === "/api/settings/reload" && request.method === "POST") {
      const body = await this.readJson(request);
      if (Object.keys(body).some((key) => !["sessionId", "sessionPath"].includes(key)) || typeof body.sessionId !== "string" || !body.sessionId || body.sessionId.length > 128 || typeof body.sessionPath !== "string" || !body.sessionPath || body.sessionPath.length > 4096) {
        return this.json(response, 400, { error: "The active Session id and path are required" });
      }
      if (!this.runtime.reloadSettingsResources) return this.json(response, 501, { error: "Resource reload is unavailable" });
      try {
        await this.runtime.reloadSettingsResources(body.sessionId, body.sessionPath);
        this.publish("settings_changed", {});
        return this.json(response, 200, { reloaded: true });
      } catch (error) {
        return this.json(response, error instanceof WebRuntimeRequestError ? error.statusCode : 422, { error: "Could not reload Pi resources. Refresh and inspect diagnostics before retrying.", ...(error instanceof WebRuntimeRequestError ? { code: error.code } : {}) });
      }
    }
    if (url.pathname === "/api/settings/preferences" && request.method === "POST") {
      const body = await this.readJson(request);
      const keys = Object.keys(body);
      const { theme, appearance, chatWidth, sidebarWidth, auxiliaryWidth, chatFontSize, expandThinking, followUpBehavior, hiddenThinkingLevels, thinkingLevelVisibility, pinnedSort, sidebarGrouping, chatsSort, projectsInRecents, subagentResultDisplay, bashToolDisplay, fileMutationDisplay, customFooter, footerStyle } = body;
      // Web preferences only change presentation and composer defaults. Saving
      // them never admits a prompt or changes execution, including on Plan turns.
      if (!keys.length || keys.some((key) => !["theme", "appearance", "chatWidth", "sidebarWidth", "auxiliaryWidth", "chatFontSize", "expandThinking", "followUpBehavior", "hiddenThinkingLevels", "thinkingLevelVisibility", "pinnedSort", "sidebarGrouping", "chatsSort", "projectsInRecents", "subagentResultDisplay", "bashToolDisplay", "fileMutationDisplay", "customFooter", "footerStyle"].includes(key)) ||
        (followUpBehavior !== undefined && followUpBehavior !== "followUp" && followUpBehavior !== "steer") ||
        (hiddenThinkingLevels !== undefined && !isHiddenThinkingLevels(hiddenThinkingLevels)) ||
        (thinkingLevelVisibility !== undefined && (!isThinkingLevelVisibility(thinkingLevelVisibility) || hiddenThinkingLevels !== undefined)) ||
        (subagentResultDisplay !== undefined && !isDetailDisplay(subagentResultDisplay)) ||
        (bashToolDisplay !== undefined && !isDetailDisplay(bashToolDisplay)) ||
        (fileMutationDisplay !== undefined && !isDetailDisplay(fileMutationDisplay)) ||
        (customFooter !== undefined && typeof customFooter !== "boolean") ||
        (footerStyle !== undefined && !isFooterStyle(footerStyle)) ||
        (pinnedSort !== undefined && pinnedSort !== "manual" && pinnedSort !== "updated") ||
        (sidebarGrouping !== undefined && sidebarGrouping !== "project" && sidebarGrouping !== "list") ||
        (chatsSort !== undefined && chatsSort !== "manual" && chatsSort !== "updated") ||
        (projectsInRecents !== undefined && typeof projectsInRecents !== "boolean") ||
        (theme !== undefined && !isWebTheme(theme)) ||
        (appearance !== undefined && !isWebAppearancePatch(appearance)) ||
        (chatWidth !== undefined && chatWidth !== "auto" && (typeof chatWidth !== "number" || !Number.isInteger(chatWidth) || chatWidth < MIN_WEB_CHAT_WIDTH || chatWidth > MAX_WEB_CHAT_WIDTH)) ||
        (sidebarWidth !== undefined && (typeof sidebarWidth !== "number" || !Number.isInteger(sidebarWidth) || sidebarWidth < MIN_WEB_SIDEBAR_WIDTH || sidebarWidth > MAX_WEB_SIDEBAR_WIDTH)) ||
        (auxiliaryWidth !== undefined && auxiliaryWidth !== "auto" && (typeof auxiliaryWidth !== "number" || !Number.isInteger(auxiliaryWidth) || auxiliaryWidth < MIN_WEB_AUXILIARY_WIDTH || auxiliaryWidth > MAX_WEB_AUXILIARY_WIDTH)) ||
        (chatFontSize !== undefined && (typeof chatFontSize !== "number" || !Number.isInteger(chatFontSize) || chatFontSize < MIN_WEB_CHAT_FONT_SIZE || chatFontSize > MAX_WEB_CHAT_FONT_SIZE)) ||
        (expandThinking !== undefined && typeof expandThinking !== "boolean")) {
        return this.json(response, 400, { error: "Invalid Web appearance preferences" });
      }
      try {
        const result = await updateSetupConfig((current) => {
          const appearancePatch = isWebAppearancePatch(appearance) ? appearance : undefined;
          const visibility = isThinkingLevelVisibility(thinkingLevelVisibility) ? thinkingLevelVisibility : undefined;
          const legacyPalette = (["mist", "rose", "pine"] as const).find((palette) => palette === current.ui.webTheme);
          const migratePalette = legacyPalette && (theme !== undefined || appearancePatch?.palette !== undefined);
          return {
            ...current,
            ui: {
              ...current.ui,
              ...(theme !== undefined ? { webTheme: theme } : migratePalette ? { webTheme: legacyPalette === "pine" ? "dark" : "light" } : {}),
              ...(appearancePatch || migratePalette ? { webAppearance: { ...current.ui.webAppearance, ...(migratePalette ? { palette: legacyPalette } : {}), ...appearancePatch } } : {}),
              ...webWidthPatch(chatWidth, auxiliaryWidth),
              ...(sidebarWidth !== undefined ? { webSidebarWidth: sidebarWidth } : {}),
              ...(chatFontSize !== undefined ? { webChatFontSize: chatFontSize } : {}),
              ...(expandThinking !== undefined ? { webExpandThinking: expandThinking } : {}),
              ...(followUpBehavior !== undefined ? { webFollowUpBehavior: followUpBehavior } : {}),
              ...(isHiddenThinkingLevels(hiddenThinkingLevels) ? { webHiddenThinkingLevels: hiddenThinkingLevels } : {}),
              ...(visibility ? { webHiddenThinkingLevels: visibility.visible
                ? current.ui.webHiddenThinkingLevels.filter((level) => level !== visibility.level)
                : [...new Set([...current.ui.webHiddenThinkingLevels, visibility.level])] } : {}),
              ...(pinnedSort !== undefined ? { webPinnedSort: pinnedSort } : {}),
              ...(sidebarGrouping !== undefined ? { webSidebarGrouping: sidebarGrouping } : {}),
              ...(chatsSort !== undefined ? { webChatsSort: chatsSort } : {}),
              ...(projectsInRecents !== undefined ? { webProjectsInRecents: projectsInRecents } : {}),
              ...(isDetailDisplay(subagentResultDisplay) ? { subagentResultDisplay } : {}),
              ...(isDetailDisplay(bashToolDisplay) ? { bashToolDisplay } : {}),
              ...(isDetailDisplay(fileMutationDisplay) ? { fileMutationDisplay } : {}),
              ...(typeof customFooter === "boolean" ? { customFooter } : {}),
              ...(isFooterStyle(footerStyle) ? { footerStyle } : {}),
            },
          };
        });
        this.publish("settings_changed", {});
        return this.json(response, 200, { saved: true, setup: projectWebSetupConfig(result.config) });
      } catch {
        return this.json(response, 422, { error: "Could not save Web preferences. Inspect configuration diagnostics before retrying." });
      }
    }
    if (url.pathname === "/api/model" && request.method === "POST") {
      const body = await this.readJson(request);
      if (
        typeof body.provider !== "string" ||
        typeof body.modelId !== "string" ||
        typeof body.sessionId !== "string" ||
        !validSessionPath(body.sessionPath)
      ) {
        return this.json(response, 400, {
          error: "provider, modelId, sessionId, and sessionPath are required",
        });
      }
      if (this.runtime.workspaceSelected !== true) {
        return this.json(response, 409, {
          code: "WORKSPACE_REQUIRED",
          error: "Choose a workspace before using the Web runtime",
        });
      }
      try {
        if (!this.adapter.isCurrentSession({ id: body.sessionId, path: body.sessionPath })) {
          throw new WebRuntimeRequestError("Only the active Web session accepts model changes", "SESSION_CONFLICT", 409);
        }
        const model = await this.runtime.setModel(body.provider, body.modelId, {
          expectedSessionId: body.sessionId,
          expectedSessionPath: body.sessionPath,
        });
        this.publish("model_selected", {
          provider: model.provider,
          modelId: model.id,
        });
        return this.json(response, 200, model);
      } catch (error) {
        const failure = this.runtimeRequestFailure(
          error,
          "MODEL_SELECTION_FAILED",
          "model selection failed",
        );
        return this.json(response, failure.status, {
          code: failure.code,
          error: failure.error,
        });
      }
    }
    if (url.pathname === "/api/prompt-files") {
      if (request.method !== "POST") return this.json(response, 405, { error: "File uploads require POST." });
      // Reserve capacity before reading/parsing any large attachment payload.
      if (this.promptFileUploads >= 2) {
        request.resume();
        return this.json(response, 429, { code: "PROMPT_FILES_BUSY", error: "Two file uploads are already in progress. Try again shortly." });
      }
      this.promptFileUploads++;
      try {
        const body = await this.readJson(request, WEB_PROMPT_FILES_BODY_BYTES);
        return this.json(response, 200, await persistPromptFiles(this.runtime, body));
      } finally { this.promptFileUploads--; }
    }
    if (url.pathname === "/api/prompt" && request.method === "GET") {
      const commandId = url.searchParams.get("commandId");
      const sessionId = url.searchParams.get("sessionId");
      const sessionPath = url.searchParams.get("sessionPath");
      if (!boundedIdentity(commandId) || !boundedIdentity(sessionId) || !validSessionPath(sessionPath))
        return this.json(response, 400, { error: "Exact prompt and Session identities are required" });
      const admission = this.promptAdmissions.get(commandId);
      const state = admission?.sessionId === sessionId && admission.sessionPath === sessionPath
        ? admission.state : undefined;
      return this.json(response, 200, { state: state ?? "unknown" });
    }
    if (url.pathname === "/api/prompt" && request.method === "POST") {
      const requestStarted = performance.now();
      const body = await this.readJson(request, MAX_PROMPT_REQUEST_BYTES);
      const content =
        typeof body.content === "string" ? body.content.trim() : "";
      const parsedImages = parsePromptImages(body.images);
      if (!parsedImages.ok) {
        return this.json(response, 400, {
          code: "INVALID_PROMPT_IMAGES",
          error: parsedImages.error,
        });
      }
      if ((!content && parsedImages.images.length === 0 && body.retryEntryId === undefined) || content.length > WEB_PROMPT_MAX_TEXT_LENGTH) {
        return this.json(response, 400, {
          code: "INVALID_PROMPT",
          error: `prompt must contain text or images and at most ${WEB_PROMPT_MAX_TEXT_LENGTH} characters`,
        });
      }
      const imageSignature = promptImageSignature(parsedImages.images);
      const commandId =
        typeof body.commandId === "string" && body.commandId.length > 0
          ? body.commandId
          : randomUUID();
      if (commandId.length > 128) {
        return this.json(response, 400, {
          error: "commandId must be at most 128 characters",
        });
      }
      if (body.retry !== undefined && typeof body.retry !== "boolean") {
        return this.json(response, 400, {
          error: "retry must be a boolean when provided",
        });
      }
      if (
        body.planRevision !== undefined &&
        (typeof body.planRevision !== "string" ||
          body.planRevision.length === 0 ||
          body.planRevision.length > 256)
      ) {
        return this.json(response, 400, {
          code: "INVALID_PLAN_APPROVAL",
          error: "planRevision must be a non-empty bounded string",
        });
      }
      if (typeof body.sessionId !== "string" || !validSessionPath(body.sessionPath)) {
        return this.json(response, 400, {
          error: "sessionId and sessionPath are required",
        });
      }
      if (body.controllerId !== undefined && !isWebControllerId(body.controllerId)) {
        return this.json(response, 400, { code: "INVALID_CONTROLLER", error: "a valid browser controller id is required" });
      }
      if (body.streamingBehavior !== undefined && body.streamingBehavior !== "followUp" && body.streamingBehavior !== "steer") {
        return this.json(response, 400, { code: "INVALID_PROMPT_DELIVERY", error: "streamingBehavior must be followUp or steer" });
      }
      const streamingBehavior = body.streamingBehavior === "steer" ? "steer" : "followUp";
      if (body.retryEntryId !== undefined && (typeof body.retryEntryId !== "string" || !body.retryEntryId || body.retryEntryId.length > 128 || /[\u0000-\u001f\u007f]/u.test(body.retryEntryId) || content || streamingBehavior === "steer" || body.planRevision !== undefined || parsedImages.images.length > 0)) {
        return this.json(response, 400, { code: "INVALID_PROMPT", error: "Provider retry requires an exact failed entry and cannot include images, steering, or plan approval" });
      }
      if (streamingBehavior === "steer") {
        if (typeof body.expectedTurnCommandId !== "string" || body.expectedTurnCommandId.length === 0 || body.expectedTurnCommandId.length > 128 || /[\u0000-\u001f]/u.test(body.expectedTurnCommandId) || body.planRevision !== undefined) {
          return this.json(response, 400, { code: "INVALID_PROMPT_DELIVERY", error: "steering requires an exact active turn and cannot approve a plan" });
        }
      } else if (body.expectedTurnCommandId !== undefined) {
        return this.json(response, 400, { code: "INVALID_PROMPT_DELIVERY", error: "expectedTurnCommandId applies only to steering" });
      }
      const existing = this.promptAdmissions.get(commandId);
      if (existing) {
        if (
          existing.sessionId !== body.sessionId ||
          existing.sessionPath !== body.sessionPath ||
          existing.content !== content ||
          existing.imageSignature !== imageSignature ||
          existing.planRevision !== body.planRevision ||
          existing.controllerId !== body.controllerId ||
          existing.streamingBehavior !== streamingBehavior ||
          existing.expectedTurnCommandId !== body.expectedTurnCommandId ||
          existing.retryEntryId !== body.retryEntryId
        ) {
          return this.json(response, 409, {
            code: "COMMAND_CONFLICT",
            error: "commandId is already bound to a different prompt",
          });
        }
        const result = await existing.completion;
        traceWeb("prompt_admission_replayed", {
          commandId,
          sessionId: body.sessionId,
          status: result.status,
          elapsedMs: elapsed(requestStarted),
        });
        return this.json(response, result.status, result.status === 202
          ? { ...result.body, accepted: existing.state === "accepted", state: existing.state }
          : result.body);
      }
      if (body.retry === true) {
        return this.json(response, 409, {
          code: "COMMAND_ADMISSION_UNKNOWN",
          error: "previous prompt admission is unknown; refresh canonical state before sending a new request",
        });
      }
      if (this.runtime.workspaceSelected !== true) {
        return this.json(response, 409, {
          code: "WORKSPACE_REQUIRED",
          error: "Choose a workspace before using the Web runtime",
        });
      }
      if (
        !this.adapter.isCurrentSession({ id: body.sessionId, path: body.sessionPath })
      ) {
        return this.json(response, 409, {
          code: "SESSION_CONFLICT",
          error: "Only the active Web session accepts messages",
        });
      }
      if (!this.makePromptAdmissionSpace()) {
        return this.json(response, 503, {
          code: "PROMPT_ADMISSION_CAPACITY",
          error: "prompt admission capacity is full; wait for a pending admission to settle",
        });
      }
      const admission = this.beginPromptAdmission(
        commandId,
        body.sessionId,
        body.sessionPath,
        content,
        parsedImages.images,
        imageSignature,
        body.planRevision,
        body.controllerId,
        streamingBehavior,
        body.expectedTurnCommandId,
        body.streamingBehavior !== undefined,
        body.retryEntryId,
      );
      const result = await admission.completion;
      return this.json(response, result.status, result.body);
    }
    if (url.pathname === "/api/questions/pending" && request.method === "GET") {
      const sessionId = url.searchParams.get("sessionId");
      const controller = request.headers["x-openpi-web-controller"];
      if (!sessionId || sessionId.length > 128 || !isWebControllerId(controller)) {
        return this.json(response, 400, { code: "INVALID_QUESTION_TARGET", error: "Session and browser controller are required" });
      }
      return this.json(response, 200, { pending: this.questions.read(sessionId, controller) });
    }
    if (url.pathname === "/api/questions/answer" && request.method === "POST") {
      const body = await this.readJson(request, WEB_QUESTION_BODY_BYTES);
      const controller = request.headers["x-openpi-web-controller"];
      if (!isWebControllerId(controller) || !isWebControllerId(body.requestId) ||
          typeof body.sessionId !== "string" || !body.sessionId || body.sessionId.length > 128) {
        return this.json(response, 400, { code: "INVALID_QUESTION_TARGET", error: "An exact question request and browser controller are required" });
      }
      const result = this.questions.answer(body.sessionId, body.requestId, controller, body.action, body.answers);
      return this.json(response, result.status, result.body);
    }
    if (url.pathname === "/api/turns/cancel" && request.method === "POST") {
      const body = await this.readJson(request);
      if (
        typeof body.sessionId !== "string" ||
        body.sessionId.length === 0 ||
        body.sessionId.length > 128 ||
        typeof body.commandId !== "string" ||
        body.commandId.length === 0 ||
        body.commandId.length > 128 ||
        typeof body.epoch !== "number" ||
        !Number.isSafeInteger(body.epoch) ||
        body.epoch <= 0
      ) {
        return this.json(response, 400, {
          code: "INVALID_TURN",
          error: "bounded sessionId, commandId, and positive turn epoch are required",
        });
      }
      if (this.runtime.workspaceSelected !== true) {
        return this.json(response, 409, {
          code: "WORKSPACE_REQUIRED",
          error: "Choose a workspace before using the Web runtime",
        });
      }
      const result = await this.runtime.cancelTurn({
        sessionId: body.sessionId,
        commandId: body.commandId,
        epoch: body.epoch,
      });
      traceWeb("turn_cancel_receipt", { ...result });
      const status =
        result.state === "accepted"
          ? 202
          : result.state === "already-settled"
            ? 200
            : result.state === "failed"
              ? 500
              : 409;
      return this.json(response, status, {
        ...result,
        accepted: result.state === "accepted",
        cursor: this.sequence,
      });
    }
    if (["/api/compact", "/api/prompt-queue"].includes(url.pathname) && request.method === "POST") {
      const body = await this.readJson(request, 8192);
      const isQueue = url.pathname === "/api/prompt-queue";
      if (typeof body.sessionId !== "string" || !body.sessionId || body.sessionId.length > 256 || !validSessionPath(body.sessionPath) ||
        Object.keys(body).some((key) => !["sessionId", "sessionPath", ...(isQueue ? ["action", "commandId"] : [])].includes(key)) ||
        (isQueue && (body.action === "discard" ? !boundedIdentity(body.commandId) :
          (body.action !== "retry" && body.action !== "clear") || body.commandId !== undefined)))
        return this.json(response, 400, { error: "An exact Session identity and supported action are required" });
      try {
        if (!this.adapter.isCurrentSession({ id: body.sessionId, path: body.sessionPath }))
          throw new WebRuntimeRequestError("Only the active Web session accepts this action", "SESSION_CONFLICT", 409);
        if (isQueue) {
          if (!this.runtime.updatePromptQueue) return this.json(response, 501, { error: "Queue control is unavailable" });
          const target = { sessionId: body.sessionId, sessionPath: body.sessionPath };
          if (body.action === "discard" && boundedIdentity(body.commandId))
            this.runtime.updatePromptQueue({ ...target, action: body.action, commandId: body.commandId });
          else if (body.action === "retry" || body.action === "clear")
            this.runtime.updatePromptQueue({ ...target, action: body.action });
        } else {
          if (!this.runtime.compactSession) return this.json(response, 501, { error: "Compaction is unavailable" });
          await this.runtime.compactSession({ sessionId: body.sessionId, sessionPath: body.sessionPath });
        }
        return this.json(response, 200, { sessionId: body.sessionId });
      } catch (error) {
        const failure = this.runtimeRequestFailure(error, "SESSION_ACTION_FAILED", "The Session action could not be completed");
        return this.json(response, failure.status, { code: failure.code, error: failure.error });
      }
    }

    if (url.pathname === "/api/plan/implement" && request.method === "POST") {
      const body = await this.readJson(request, 8192);
      if (typeof body.sessionId !== "string" || !body.sessionId || body.sessionId.length > 256 ||
        !validSessionPath(body.sessionPath) || body.sessionPath.length > 4096 ||
        !(body.expectedRevision === null || (typeof body.expectedRevision === "string" && body.expectedRevision.length <= 256)) ||
        Object.keys(body).some((key) => !["sessionId", "sessionPath", "expectedRevision"].includes(key)))
        return this.json(response, 400, { code: "INVALID_PLAN_REQUEST", error: "A Session, path and expected Plan revision are required" });
      if (!this.runtime.preparePlanImplementation)
        return this.json(response, 501, { code: "PLAN_CONTROL_UNAVAILABLE", error: "Plan implementation is unavailable" });
      try {
        const plan = await this.runtime.preparePlanImplementation({
          sessionId: body.sessionId,
          sessionPath: body.sessionPath,
          expectedRevision: body.expectedRevision,
        });
        return this.json(response, 200, { sessionId: body.sessionId, ...plan });
      } catch (error) {
        const failure = this.runtimeRequestFailure(error, "PLAN_SELECTION_FAILED", "Plan implementation could not be prepared");
        return this.json(response, failure.status, { code: failure.code, error: failure.error });
      }
    }
    if (url.pathname === "/api/turn-undo") {
      if (request.method !== "POST") return this.json(response, 405, { error: "POST required" });
      if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json")
        return this.json(response, 400, { error: "JSON required" });
      const body = await this.readJson(request, 256 * 1024);
      if (url.search || !isTurnUndoRequest(body))
        return this.json(response, 400, { error: "Invalid undo request" });
      if (this.stopping || !this.runtime.turnUndo)
        return this.json(response, 501, { error: "Undo unavailable" });
      if (!this.adapter.isCurrentSession({ id: body.sessionId, path: body.sessionPath }))
        return this.json(response, 409, { error: "Session changed" });
      try {
        const cwd = this.runtime.cwd;
        const available = () => !this.stopping && cwd === this.runtime.cwd && this.adapter.workspaceVisible(cwd) &&
          this.interactiveTerminals.hasWorktreeReferences?.(cwd) === false;
        if (!await this.adapter.requireWorkspace(cwd).catch(() => undefined) || !available())
          return this.json(response, 409, { mode: body.mode, ok: false, canApply: false, files: [], reason: "busy", refused: [{reason:"busy"}] });
        const result = await this.runtime.turnUndo(body, available);
        return this.json(response, result.ok ? 200 : 409, result);
      } catch (error) {
        return this.json(response, error instanceof WebRuntimeRequestError ? error.statusCode : 500, {
          error: "Undo unavailable",
        });
      }
    }

    if (url.pathname === "/api/execution-authority" && request.method === "POST") {
      const body = await this.readJson(request, 8192);
      if (!isExecutionAuthorityRequest(body))
        return this.json(response, 400, { code: "INVALID_EXECUTION_AUTHORITY_REQUEST", error: "Invalid execution authority request" });
      if (this.stopping || !this.runtime.controlExecutionAuthority)
        return this.json(response, 501, { code: "EXECUTION_AUTHORITY_UNAVAILABLE", error: "Write authority is unavailable" });
      const { sessionId, sessionPath, action, expectedGeneration } = body;
      if (action === "resumeWrites" && expectedGeneration === undefined)
        return this.json(response, 409, { code: "EXECUTION_AUTHORITY_PRECONDITION_REQUIRED", error: "Resume requires the current generation" });
      try {
        if (!this.adapter.isCurrentSession({ id: sessionId, path: sessionPath }))
          throw new WebRuntimeRequestError("The active Session changed", "SESSION_CONFLICT", 409);
        const executionAuthority = this.runtime.controlExecutionAuthority(body);
        return this.json(response, 200, { executionAuthority });
      } catch (error) {
        const known = error instanceof WebRuntimeRequestError;
        return this.json(response, known ? error.statusCode : 500, {
          code: known ? error.code : "EXECUTION_AUTHORITY_FAILED", error: "Write authority could not be confirmed",
        });
      }
    }
    if (url.pathname === "/api/plan" && request.method === "POST") {
      const body = await this.readJson(request, 1024);
      if (typeof body.sessionId !== "string" || !body.sessionId || body.sessionId.length > 256 ||
        !validSessionPath(body.sessionPath) ||
        typeof body.enabled !== "boolean" ||
        !(body.expectedRevision === null || (typeof body.expectedRevision === "string" && body.expectedRevision.length <= 256)) ||
        Object.keys(body).some((key) => !["sessionId", "sessionPath", "enabled", "expectedRevision"].includes(key)))
        return this.json(response, 400, { code: "INVALID_PLAN_REQUEST", error: "An exact Session id and path, enabled flag and expected Plan revision are required" });
      if (!this.runtime.setPlanMode)
        return this.json(response, 501, { code: "PLAN_CONTROL_UNAVAILABLE", error: "Plan control is unavailable" });
      try {
        if (!this.adapter.isCurrentSession({ id: body.sessionId, path: body.sessionPath }))
          throw new WebRuntimeRequestError("Only the active Web session accepts Plan changes", "SESSION_CONFLICT", 409);
        const plan = await this.runtime.setPlanMode({ sessionId: body.sessionId, sessionPath: body.sessionPath, enabled: body.enabled, expectedRevision: body.expectedRevision });
        return this.json(response, 200, { sessionId: body.sessionId, ...plan });
      } catch (error) {
        const failure = this.runtimeRequestFailure(error, "PLAN_SELECTION_FAILED", "Plan mode could not be changed");
        return this.json(response, failure.status, { code: failure.code, error: failure.error });
      }
    }
    if (url.pathname === "/api/session/fork/cancel" && request.method === "POST") {
      const body = await this.readJson(request);
      if (Object.keys(body).length !== 3 || !Object.keys(body).every((key) => ["commandId", "sessionId", "sessionPath"].includes(key)) ||
        !boundedIdentity(body.commandId) || !boundedIdentity(body.sessionId) || !validSessionPath(body.sessionPath) || body.sessionPath.length > 4096)
        return this.json(response, 400, { code: "INVALID_SESSION_FORK", error: "An exact fork command and source Session are required" });
      if (!this.runtime.cancelSessionFork) return this.json(response, 501, { error: "Fork cancellation is unavailable" });
      try {
        return this.json(response, 200, await this.runtime.cancelSessionFork({ commandId: body.commandId, sessionId: body.sessionId, sessionPath: body.sessionPath }));
      } catch (error) {
        const failure = this.runtimeRequestFailure(error, "SESSION_FORK_CANCEL_FAILED", "The fork cancellation could not be confirmed");
        return this.json(response, failure.status, { code: failure.code, error: failure.error });
      }
    }
    if (url.pathname === "/api/session/fork" && request.method === "POST") {
      const body = await this.readJson(request, WEB_PROMPT_MAX_TEXT_LENGTH * 6 + 8192);
      const keys = Object.keys(body);
      const rerun = body.rerun;
      const validRerun = rerun === undefined || isRecord(rerun) && (
        rerun.mode === "regenerate" && Object.keys(rerun).length === 1 ||
        rerun.mode === "edit" && Object.keys(rerun).length === 2 && typeof rerun.content === "string" && rerun.content.trim().length > 0 && rerun.content.length <= WEB_PROMPT_MAX_TEXT_LENGTH
      );
      const conversation = body.scope === "conversation";
      const validScope = conversation
        ? (keys.length === 4 || keys.length === 5) && keys.every((key) => ["scope", "commandId", "sessionId", "sessionPath", "environment"].includes(key)) && (body.environment === undefined || body.environment === "local" || body.environment === "worktree")
        : (body.scope === undefined || body.scope === "message") && keys.every((key) => ["scope", "commandId", "sessionId", "sessionPath", "entryId", "rerun"].includes(key)) && boundedIdentity(body.entryId) && validRerun;
      if (!validScope || !boundedIdentity(body.commandId) || !boundedIdentity(body.sessionId) ||
          !validSessionPath(body.sessionPath) || body.sessionPath.length > 4096) {
        return this.json(response, 400, { code: "INVALID_SESSION_FORK", error: "An exact Session, saved message, and command identity are required" });
      }
      if (!this.runtime.forkSession) return this.json(response, 501, { code: "SESSION_FORK_UNAVAILABLE", error: "Native Session forking is unavailable" });
      try {
        const source = await this.adapter.requireSession(body.sessionPath).catch(() => undefined);
        if (!source || source.id !== body.sessionId) throw new WebRuntimeRequestError("The exact source Session is unavailable", "SESSION_CONFLICT", 409);
        if (source.source !== "web-session") throw new WebRuntimeRequestError("Only a Web-owned Session can fork", "SESSION_FORK_UNAVAILABLE", 409);
        if (source.archived) throw new WebRuntimeRequestError("Restore this Session before forking", "SESSION_FORK_UNAVAILABLE", 409);
        const identity = { commandId: body.commandId, sessionId: body.sessionId, sessionPath: body.sessionPath };
        const result = await this.runtime.forkSession(conversation ? { ...identity, scope: "conversation", ...(body.environment === "worktree" ? { environment: "worktree" as const } : {}) } : { ...identity, entryId: body.entryId as string,
          ...(isRecord(rerun) && rerun.mode === "edit" && typeof rerun.content === "string" ? { rerun: { mode: "edit" as const, content: rerun.content } } : rerun !== undefined ? { rerun: { mode: "regenerate" as const } } : {}),
        });
        if (result.state === "forked" && result.sessionPath && result.sessionId) {
          // Events carry identity only. Original image bytes stay in the
          // authenticated response, never the host's broadcast replay buffer.
          const { prompt: _prompt, ...eventResult } = result;
          this.publish("session_forked", eventResult);
        }
        return this.json(response, 200, result, MAX_PROMPT_REQUEST_BYTES);
      } catch (error) {
        const failure = this.runtimeRequestFailure(error, "SESSION_FORK_FAILED", "The Session fork could not be completed");
        return this.json(response, failure.status, { code: failure.code, error: failure.error });
      }
    }
    if (url.pathname === "/api/thinking" && request.method === "POST") {
      const body = await this.readJson(request);
      if (
        typeof body.sessionId !== "string" ||
        body.sessionId.length > 256 ||
        !validSessionPath(body.sessionPath) ||
        typeof body.level !== "string" ||
        !THINKING_LEVELS.has(body.level)
      ) {
        return this.json(response, 400, {
          error: "sessionId, sessionPath, and a valid level are required",
        });
      }
      if (this.runtime.workspaceSelected !== true) {
        return this.json(response, 409, {
          code: "WORKSPACE_REQUIRED",
          error: "Choose a workspace before using the Web runtime",
        });
      }
      if (!this.runtime.setThinkingLevel) {
        return this.json(response, 501, {
          code: "THINKING_CONTROL_UNAVAILABLE",
          error: "thinking control is unavailable",
        });
      }
      try {
        if (!this.adapter.isCurrentSession({ id: body.sessionId, path: body.sessionPath })) {
          throw new WebRuntimeRequestError("Only the active Web session accepts thinking changes", "SESSION_CONFLICT", 409);
        }
        const projection = await this.runtime.setThinkingLevel(body.level, {
          expectedSessionId: body.sessionId,
          expectedSessionPath: body.sessionPath,
        });
        return this.json(response, 200, {
          sessionId: body.sessionId,
          ...boundThinkingProjection(projection),
          revision: this.sequence,
        });
      } catch (error) {
        const failure = this.runtimeRequestFailure(
          error,
          "THINKING_SELECTION_FAILED",
          "thinking selection failed",
        );
        return this.json(response, failure.status, {
          code: failure.code,
          error: failure.error,
        });
      }
    }
    if (
      url.pathname === "/api/capabilities/action" &&
      request.method === "POST"
    ) {
      const body = await this.readJson(request, SIDE_ACTION_MAX_BYTES);
      const sessionId = body.sessionId;
      const requestAction = parseSideAction(body);
      if (typeof sessionId !== "string" || !sessionId || sessionId.length > 128 || !requestAction) {
        return this.json(response, 400, {
          code: "INVALID_CAPABILITY_ACTION",
          error: "a bounded action for the active Session is required",
        });
      }
      const scope = this.runtime.sessionManager;
      const sessionPath = body.sessionPath;
      const current = () => scope === this.runtime.sessionManager &&
        matchesSideSession(scope, sessionId, sessionPath);
      if (!current()) {
        return this.json(response, 409, {
          code: "SESSION_CHANGED",
          error: "The active Session changed. Reopen the tool panel.",
        });
      }
      if (this.runtime.workspaceSelected !== true) {
        return this.json(response, 409, {
          code: "WORKSPACE_REQUIRED",
          error: "Choose a workspace before using Session tools",
        });
      }
      const controller = new AbortController();
      const abort = () => controller.abort();
      request.once("aborted", abort);
      response.once("close", abort);
      try {
        const detail = await runWebCapabilityAction(
          scope,
          requestAction,
          controller.signal,
          () => {
            if (!current() || !this.runtime.workspaceSelected)
              throw new Error("The active Session changed. Reopen the tool panel.");
          },
        );
        if (!detail) {
          return this.json(response, 501, {
            code: "CAPABILITY_ACTION_UNAVAILABLE",
            error: "This Session does not expose the requested action",
          });
        }
        if (!current()) return this.json(response, 409, { code: "SESSION_CHANGED", error: "The active Session changed" });
        return this.json(response, 200, { sessionId, sessionPath, detail });
      } catch (error) {
        return this.json(response, 409, {
          code: "CAPABILITY_ACTION_FAILED",
          error:
            error instanceof Error
              ? error.message
              : "The capability action failed",
        });
      } finally {
        request.off("aborted", abort);
        response.off("close", abort);
      }
    }
    if (request.method !== "GET") {
      return this.json(response, 405, { error: "method not allowed" });
    }
    const diagnosticSession = url.searchParams.get("sessionId");
    if (
      diagnosticSession !== null &&
      ["/api/thinking", "/api/trust", "/api/providers/auth-status", "/api/models/configuration", "/api/models/default", "/api/settings/catalog"].includes(url.pathname) &&
      diagnosticSession !== this.runtime.sessionManager.getSessionId()
    ) {
      return this.json(response, 409, {
        code: "SESSION_CHANGED",
        error: "The active Session changed. Reopen the panel to inspect it.",
      });
    }
    if (url.pathname === "/events") return this.eventsStream(request, response);
    if (url.pathname === "/api/commands") {
      if (
        diagnosticSession === null ||
        diagnosticSession.length === 0 ||
        diagnosticSession.length > 128 ||
        url.searchParams.getAll("sessionId").length !== 1 ||
        [...url.searchParams.keys()].some((key) => key !== "sessionId")
      ) {
        return this.json(response, 400, {
          code: "INVALID_COMMAND_DISCOVERY_REQUEST",
          error: "the active Session id is required",
        });
      }
      if (diagnosticSession !== this.runtime.sessionManager.getSessionId()) {
        return this.json(response, 409, {
          code: "SESSION_CHANGED",
          error: "The active Session changed. Reopen command discovery.",
        });
      }
      if (this.runtime.workspaceSelected !== true) {
        return this.json(response, 409, {
          code: "WORKSPACE_REQUIRED",
          error: "Choose a workspace before discovering commands",
        });
      }
      if (!this.runtime.listCommands) {
        return this.json(response, 501, {
          code: "COMMAND_DISCOVERY_UNAVAILABLE",
          error: "Pi command discovery is unavailable",
        });
      }
      return this.json(response, 200, this.runtime.listCommands());
    }
    if (url.pathname === "/api/settings/catalog/global") {
      // Read-only browsing without a Session or workspace: never selects,
      // creates, or marks a Session, and never trusts a project scope.
      if ([...url.searchParams.keys()].length > 0) {
        return this.json(response, 400, {
          code: "INVALID_SETTINGS_CATALOG_REQUEST",
          error: "the global settings catalog takes no parameters",
        });
      }
      if (!this.runtime.listGlobalSettingsResources) {
        return this.json(response, 501, {
          code: "SETTINGS_CATALOG_UNAVAILABLE",
          error: "Pi settings resources are unavailable",
        });
      }
      const inspectedSetup = inspectSetupConfig();
      const resources = this.runtime.listGlobalSettingsResources();
      const setupErrors = inspectedSetup.diagnostics.filter((diagnostic) => diagnostic.severity === "error").length;
      return this.json(response, 200, {
        sessionId: "",
        ...projectWebSetupInspection(inspectedSetup),
        resources: { ...resources, diagnostics: { ...resources.diagnostics, settingsErrors: (resources.diagnostics.settingsErrors ?? 0) + setupErrors } },
      });
    }
    if (url.pathname === "/api/settings/catalog") {
      if (
        diagnosticSession === null ||
        diagnosticSession.length === 0 ||
        diagnosticSession.length > 128 ||
        url.searchParams.getAll("sessionId").length !== 1 ||
        [...url.searchParams.keys()].some((key) => key !== "sessionId")
      ) {
        return this.json(response, 400, {
          code: "INVALID_SETTINGS_CATALOG_REQUEST",
          error: "the active Session id is required",
        });
      }
      if (this.runtime.workspaceSelected !== true) {
        return this.json(response, 409, {
          code: "WORKSPACE_REQUIRED",
          error: "Choose a workspace before reading settings resources",
        });
      }
      if (!this.runtime.listSettingsResources) {
        return this.json(response, 501, {
          code: "SETTINGS_CATALOG_UNAVAILABLE",
          error: "Pi settings resources are unavailable",
        });
      }
      const inspectedSetup = inspectSetupConfig();
      const resources = this.runtime.listSettingsResources();
      const setupErrors = inspectedSetup.diagnostics.filter((diagnostic) => diagnostic.severity === "error").length;
      return this.json(response, 200, {
        sessionId: diagnosticSession,
        sessionPath: this.runtime.sessionManager.getSessionFile(),
        ...projectWebSetupInspection(inspectedSetup),
        webSearch: this.runtime.getWebSearchSupport?.() ?? { available: false, reason: "unknown-connection" },
        responseSupport: this.runtime.getResponseSupport?.() ?? { verbosity: false, reasoningSummary: false },
        ...(this.runtime.getThinkingState ? { thinking: { ...boundThinkingProjection(this.runtime.getThinkingState()), revision: this.sequence } } : {}),
        resources: { ...resources, diagnostics: { ...resources.diagnostics, settingsErrors: (resources.diagnostics.settingsErrors ?? 0) + setupErrors } },
      });
    }
    if (url.pathname === "/api/session-sources" || url.pathname === "/api/session-sources/image") {
      const sessionId = url.searchParams.get("sessionId");
      const path = url.searchParams.get("path");
      const entryId = url.searchParams.get("entryId");
      const part = url.searchParams.get("part");
      const offset = url.searchParams.get("offset") ?? "0";
      const revision = url.searchParams.get("revision") ?? undefined;
      const image = url.pathname.endsWith("/image");
      const keys = image ? ["sessionId", "path", "entryId", "part"] : ["sessionId", "path", "offset", "revision"];
      if (request.method !== "GET" || !sessionId || sessionId.length > 256 || !path || path.length > 4096 ||
        [...url.searchParams.keys()].some((key) => !keys.includes(key) || url.searchParams.getAll(key).length !== 1) ||
        (image ? !entryId || entryId.length > 256 || part === null || !/^\d{1,5}$/u.test(part) :
          !/^\d{1,5}$/u.test(offset) || Number(offset) > 10_000 || (Number(offset) > 0 && !revision) || (revision?.length ?? 0) > 256))
        return this.json(response, 400, { error: "Invalid Session source target" });
      const result = image
        ? await this.adapter.getSourceImage(sessionId, path, entryId!, Number(part))
        : await this.adapter.getSessionSources(sessionId, path, Number(offset), revision);
      if (!result) return this.json(response, 404, { error: "Session source unavailable" });
      if ("changed" in result) return this.json(response, 409, { error: "Session sources changed; refresh the list" });
      return this.json(response, 200, result, image ? WEB_PROMPT_IMAGE_MAX_BASE64_CHARS + 256 : WEB_MAX_SNAPSHOT_BYTES);
    }
    if (url.pathname === "/api/git-review") {
      const sessionId = url.searchParams.get("sessionId");
      const sessionPath = url.searchParams.get("path");
      const source = url.searchParams.get("source") ?? "unstaged";
      const filePath = url.searchParams.get("file");
      const offset = url.searchParams.get("offset");
      const expectedRevision = url.searchParams.get("revision");
      const baseRef = url.searchParams.get("baseRef");
      if (
        !["unstaged", "staged", "branch", "session"].includes(source) ||
        (offset !== null && (!/^\d{1,4}$/u.test(offset) || filePath !== null)) ||
        (offset !== null && Number(offset) > 0 && !expectedRevision) ||
        (expectedRevision !== null && (!/^[a-f0-9]{64}$/u.test(expectedRevision) || (offset === null && filePath === null))) ||
        (baseRef !== null && (source !== "branch" || baseRef.length > 1024 || !/^refs\/(?:heads|remotes)\/.+/u.test(baseRef) || /[\u0000-\u0020\u007f]/u.test(baseRef))) ||
        url.searchParams.getAll("baseRef").length > 1 ||
        url.searchParams.getAll("offset").length > 1 ||
        url.searchParams.getAll("revision").length > 1 ||
        (filePath !== null && (!filePath || filePath.length > 4096 || filePath.includes("\0"))) ||
        url.searchParams.getAll("source").length > 1 ||
        url.searchParams.getAll("file").length > 1 ||
        !sessionId ||
        sessionId.length > 256 ||
        !sessionPath ||
        url.searchParams.getAll("sessionId").length !== 1 ||
        url.searchParams.getAll("path").length !== 1 ||
        [...url.searchParams.keys()].some(
          (key) => !["sessionId", "path", "source", "file", "offset", "revision", "baseRef"].includes(key),
        )
      ) {
        return this.json(response, 400, {
          code: "INVALID_GIT_REVIEW_REQUEST",
          error: "an exact Session id and path are required",
        });
      }
      const session = await this.adapter.getReviewContext(sessionId, sessionPath, filePath === null);
      if (!session || session.id !== sessionId) {
        return this.json(response, 404, {
          code: "SESSION_NOT_FOUND",
          error: "the Session is not available in the current workspace",
        });
      }
      const result = await this.gitReviews.read(session.path, session.cwd, {
        evidence: session.evidence,
        source: source as import("../protocol/types.ts").WebGitReviewSource,
        summary: filePath === null,
        ...(offset === null ? {} : { offset: Number(offset) }),
        ...(expectedRevision === null ? {} : { expectedRevision }),
        ...(filePath === null ? {} : { filePath }),
        ...(baseRef === null ? {} : { baseRef }),
      });
      if (result.ok) boundReviewText(result);
      if (result.ok && result.snapshot.verification && jsonByteLength(result) > WEB_MAX_SNAPSHOT_BYTES)
        delete result.snapshot.verification;
      return this.json(response, 200, result);
    }
    if (url.pathname === "/api/sessions") {
      const projection = await this.adapter.listSessionProjection(undefined, loadSetupConfig().ui.webChatsSort);
      return this.json(response, 200, {
        sessions: projection.sessions,
        truncation: {
          truncated: projection.omitted > 0,
          sessionsOmitted: projection.omitted,
        },
      });
    }
    if (url.pathname === "/api/terminal-sessions") {
      const query = url.searchParams.get("query") ?? "";
      if (query.length > 200) {
        return this.json(response, 400, {
          code: "QUERY_TOO_LONG",
          error: "query must be at most 200 characters",
        });
      }
      const cursor = this.parseCursor(url.searchParams.get("cursor"));
      if (cursor.invalid) {
        return this.json(response, 400, {
          code: "INVALID_CURSOR",
          error: "cursor must be a non-negative integer",
        });
      }
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? 50 : Number(rawLimit);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        return this.json(response, 400, {
          code: "INVALID_LIMIT",
          error: "limit must be an integer from 1 to 100",
        });
      }
      const controller = new AbortController();
      const abort = () => controller.abort();
      request.once("aborted", abort);
      response.once("close", abort);
      const signal = AbortSignal.any([controller.signal, this.chooserAbort.signal]);
      try {
        const path = url.searchParams.get("path");
        if (path) {
          return this.json(
            response,
            200,
            await this.adapter.getReadOnlyTerminalSession(path, { signal }),
          );
        }
        return this.json(
          response,
          200,
          await this.adapter.listReadOnlyTerminalSessions({
            query,
            cursor: cursor.value,
            limit,
            signal,
          }),
        );
      } catch (error) {
        if (error instanceof WebReadOnlySessionError) {
          return this.json(response, error.statusCode, {
            code: error.code,
            error: error.message,
          });
        }
        throw error;
      } finally {
        request.off("aborted", abort);
        response.off("close", abort);
      }
    }
    if (url.pathname === "/api/sessions/search" && request.method === "GET") {
      const query = url.searchParams.get("q") ?? "";
      const archived = url.searchParams.get("includeArchived");
      const archiveFilterParam = url.searchParams.get("archiveFilter");
      const archiveFilter =
        archiveFilterParam === "exclude" ||
        archiveFilterParam === "all" ||
        archiveFilterParam === "only"
          ? archiveFilterParam
          : undefined;
      if (!query.trim() || query.length > WEB_TRANSCRIPT_SEARCH_MAX_QUERY_CHARACTERS ||
        /[\u0000-\u001f\u007f]/u.test(query) ||
        (archived !== null && archived !== "1") ||
        (archiveFilterParam !== null && !archiveFilter) ||
        [...url.searchParams.keys()].some((key) => !["q", "includeArchived", "archiveFilter"].includes(key)) ||
        url.searchParams.getAll("q").length !== 1 || url.searchParams.getAll("includeArchived").length > 1 ||
        url.searchParams.getAll("archiveFilter").length > 1) {
        return this.json(response, 400, { code: "INVALID_TRANSCRIPT_QUERY", error: "A bounded message query is required" });
      }
      const controller = new AbortController();
      const abort = () => controller.abort();
      request.once("aborted", abort);
      response.once("close", abort);
      try {
        return this.json(response, 200, await this.adapter.searchTranscripts(query, {
          ...(archiveFilter ? { archiveFilter } : {}),
          includeArchived: archived === "1",
          signal: controller.signal,
        }));
      } finally {
        request.off("aborted", abort);
        response.off("close", abort);
      }
    }
    if (url.pathname === "/api/sessions/archived") {
      if (request.method !== "GET") return this.json(response, 405, { error: "Archived Sessions require GET" });
      const sort = url.searchParams.get("sort");
      if ((sort !== null && sort !== "updated" && sort !== "created") ||
        [...url.searchParams.keys()].some((key) => !["sort", "cwd", "cursor", "limit", "q"].includes(key) || url.searchParams.getAll(key).length > 1)) {
        return this.json(response, 400, { code: "INVALID_ARCHIVED_SESSION_QUERY", error: "archived Session sort and project must be unambiguous" });
      }
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? undefined : Number(rawLimit);
      if (
        rawLimit !== null &&
        (!/^\d+$/u.test(rawLimit) ||
          !Number.isSafeInteger(limit) ||
          limit! <= 0 ||
          limit! > WEB_MAX_ARCHIVED_SESSION_PAGE)
      ) {
        return this.json(response, 400, {
          code: "INVALID_ARCHIVED_SESSION_QUERY",
          error: "archived Session limit must be a bounded positive integer",
        });
      }
      const controller = new AbortController();
      const abort = () => controller.abort();
      request.once("aborted", abort);
      response.once("close", abort);
      try {
        const result = await this.adapter.listArchivedSessions({
          ...(sort !== null ? { sort } : {}),
          ...(url.searchParams.has("cwd") ? { cwd: url.searchParams.get("cwd") ?? "" } : {}),
          ...(url.searchParams.has("cursor")
            ? { cursor: url.searchParams.get("cursor") ?? "" }
            : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(url.searchParams.has("q")
            ? { query: url.searchParams.get("q") ?? "" }
            : {}),
        }, AbortSignal.any([controller.signal, this.chooserAbort.signal]));
        if (result.status === "invalid") {
          return this.json(response, 400, {
            code: "INVALID_ARCHIVED_SESSION_QUERY",
            error: "archived Session query is invalid or exceeds its bounds",
          });
        }
        if (result.status === "stale_cursor") {
          return this.json(response, 409, {
            code: "ARCHIVED_SESSION_CURSOR_STALE",
            error: "archived Session cursor is stale for this query",
          });
        }
        return this.json(response, 200, {
          sessions: result.sessions,
          ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
          truncation: result.truncation,
        });
      } finally {
        request.off("aborted", abort);
        response.off("close", abort);
      }
    }
    if (url.pathname === "/api/models")
      {
        const query = url.searchParams.get("query") ?? "";
        const limitText = url.searchParams.get("limit");
        const limit = limitText === null ? WEB_MAX_MODEL_SEARCH_RESULTS : Number(limitText);
        const sessionId = url.searchParams.get("sessionId");
        const provider = url.searchParams.get("provider") ?? undefined;
        if (provider !== undefined && (!/^[a-zA-Z0-9._-]{1,160}$/u.test(provider) || url.searchParams.getAll("provider").length !== 1)) {
          return this.json(response, 400, { error: "Invalid model provider" });
        }
        if (query.length > WEB_MAX_MODEL_QUERY) {
          return this.json(response, 400, {
            code: "INVALID_MODEL_QUERY",
            error: `model query must be at most ${WEB_MAX_MODEL_QUERY} characters`,
          });
        }
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > WEB_MAX_MODEL_SEARCH_RESULTS) {
          return this.json(response, 400, {
            code: "INVALID_MODEL_LIMIT",
            error: `model limit must be an integer between 1 and ${WEB_MAX_MODEL_SEARCH_RESULTS}`,
          });
        }
        if (
          sessionId !== null &&
          sessionId !== this.runtime.sessionManager.getSessionId()
        ) {
          return this.json(response, 409, {
            code: "SESSION_CHANGED",
            error: "The active Session changed. Refresh the model list.",
          });
        }
        const result = this.runtime.searchModels(query, limit, provider);
        return this.json(response, 200, result);
      }
    if (url.pathname === "/api/trust") {
      if (!this.runtime.getProjectTrustStatus) {
        return this.json(response, 501, {
          code: "PROJECT_TRUST_STATUS_UNAVAILABLE",
          error: "project Trust status is unavailable",
        });
      }
      return this.json(response, 200, this.runtime.getProjectTrustStatus());
    }
    if (url.pathname === "/api/capabilities/detail") {
      const kind = url.searchParams.get("kind");
      const id = url.searchParams.get("id");
      if (
        (kind !== "subagents" && kind !== "workflows") ||
        id === null
      ) {
        return this.json(response, 400, {
          code: "INVALID_CAPABILITY_DETAIL_TARGET",
          error: "a supported capability kind and exact id are required",
        });
      }
      const sessionPath = url.searchParams.get("sessionPath");
      // Side controls only read the currently running manager. Historical
      // inspection below retains its separate, exact saved-session lookup.
      const side = url.searchParams.get("side");
      if (side !== null || (kind === "subagents" && id.startsWith("btw-") &&
          (sessionPath === null || diagnosticSession === this.runtime.sessionManager.getSessionId()))) {
        if ((side !== null && side !== "true") || !id || id.length > 160 ||
          /[\u0000-\u001f\u007f]/u.test(id) ||
          [...url.searchParams.keys()].some(key =>
            !["kind", "id", "sessionId", "sessionPath", "side"].includes(key) ||
            url.searchParams.getAll(key).length !== 1))
          return this.json(response, 400, { code: "INVALID_CAPABILITY_DETAIL_TARGET", error: "An exact Session and child identity are required" });
        const manager = this.runtime.sessionManager;
        if (kind !== "subagents" || !matchesSideSession(manager, diagnosticSession, sessionPath ?? undefined))
          return this.json(response, 409, { code: "SESSION_CHANGED", error: "The active Session changed" });
        const receipt = webCapabilityDetail(manager, kind, id);
        if (receipt.status !== "found" || receipt.detail.kind !== "subagents" || receipt.detail.origin !== "btw")
          return this.json(response, 404, { code: "CAPABILITY_NOT_FOUND", error: "Side conversation unavailable" });
        return this.json(response, 200, { sessionId: diagnosticSession, sessionPath, detail: receipt.detail });
      }
      if (sessionPath !== null) {
        if (!diagnosticSession || !validSessionPath(sessionPath) || !id || id.length > 160 || /[\u0000-\u001f\u007f]/u.test(id) ||
          ["kind", "id", "sessionId", "sessionPath"].some((key) => url.searchParams.getAll(key).length !== 1) ||
          [...url.searchParams.keys()].some((key) => !["kind", "id", "sessionId", "sessionPath"].includes(key)))
          return this.json(response, 400, { code: "INVALID_CAPABILITY_DETAIL_TARGET", error: "An exact Session and child identity are required" });
        let detail;
        try { detail = await this.adapter.capabilityDetail(diagnosticSession, sessionPath, kind, id); } catch {}
        return detail ? this.json(response, 200, { sessionId: diagnosticSession, sessionPath, detail })
          : this.json(response, 404, { code: "CAPABILITY_NOT_FOUND", error: "Saved child history is unavailable for this Session" });
      }
      if (diagnosticSession !== null && diagnosticSession !== this.runtime.sessionManager.getSessionId())
        return this.json(response, 409, { code: "SESSION_CHANGED", error: "The active Session changed" });
      const receipt = webCapabilityDetail(
        this.runtime.sessionManager,
        kind,
        id,
      );
      if (receipt.status === "invalid") {
        return this.json(response, 400, {
          code: "INVALID_CAPABILITY_DETAIL_TARGET",
          error: "a supported capability kind and exact id are required",
        });
      }
      if (receipt.status === "unavailable") {
        return this.json(response, 404, {
          code: "CAPABILITY_DETAILS_UNAVAILABLE",
          error: "capability details are unavailable for the active Session",
        });
      }
      if (receipt.status === "missing") {
        return this.json(response, 404, {
          code: "CAPABILITY_NOT_FOUND",
          error: "capability resource was not found in the active Session",
        });
      }
      return this.json(response, 200, {
        sessionId: this.runtime.sessionManager.getSessionId(),
        detail: receipt.detail,
      });
    }
    if (url.pathname === "/api/capabilities")
      return this.json(response, 200, {
        sessionId: this.runtime.sessionManager.getSessionId(),
        capabilities: webCapabilitySnapshot(this.runtime.sessionManager),
      });
    if (url.pathname === "/api/diagnostics")
      return this.json(response, 200, {
        node: process.version,
        openpi: webRuntimeStartup,
        cwd: this.runtime.cwd,
        sessionId: this.runtime.sessionManager.getSessionId(),
        workspaceSelected: this.runtime.workspaceSelected,
        models: this.runtime.listModels().filter((model) => model.current),
      });
    if (url.pathname === "/api/models/default") {
      if (!this.runtime.readModelDefaults) return this.json(response, 501, { error: "Model defaults unavailable" });
      try {
        return this.json(response, 200, this.runtime.readModelDefaults());
      } catch {
        return this.json(response, 422, { error: "Could not read Pi model defaults" });
      }
    }
    if (url.pathname === "/api/models/configuration") {
      if (!this.runtime.readModelConfigurations) return this.json(response, 501, { error: "Model configuration unavailable" });
      try {
        return this.json(response, 200, await this.runtime.readModelConfigurations());
      } catch {
        return this.json(response, 422, { error: "Cannot read models.json; check its JSON format" });
      }
    }
    if (url.pathname === "/api/providers/login") {
      const sessionId = url.searchParams.get("sessionId");
      const id = url.searchParams.get("id");
      if (!sessionId || sessionId.length > 128 || url.searchParams.getAll("sessionId").length !== 1 ||
        (id !== null && (!id || id.length > 128 || url.searchParams.getAll("id").length !== 1)) ||
        [...url.searchParams.keys()].some((key) => key !== "sessionId" && key !== "id"))
        return this.json(response, 400, { error: "An exact Session and login identity are required" });
      if (sessionId !== this.runtime.sessionManager.getSessionId()) return this.json(response, 409, { code: "PROVIDER_LOGIN_CONFLICT", error: "The active Session changed" });
      if (!this.runtime.readProviderLogin) return this.json(response, 501, { error: "Account login is unavailable" });
      try { return this.json(response, 200, this.runtime.readProviderLogin(sessionId, id ?? undefined)); }
      catch { return this.json(response, 409, { code: "PROVIDER_LOGIN_CONFLICT", error: "This login has changed. Refresh its status." }); }
    }
    if (url.pathname === "/api/providers/auth-status") {
      if (!this.runtime.listProviderAuth) {
        return this.json(response, 501, {
          code: "PROVIDER_AUTH_STATUS_UNAVAILABLE",
          error: "provider authentication status is unavailable",
        });
      }
      return this.json(response, 200, this.runtime.listProviderAuth());
    }
    if (url.pathname === "/api/thinking") {
      let sessionId = "";
      try {
        sessionId = this.runtime.sessionManager.getSessionId();
        const projection = this.runtime.getThinkingState?.();
        return this.json(response, 200, {
          sessionId,
          ...(projection
            ? boundThinkingProjection(projection)
            : {
                level: "unknown",
                available: [],
                supported: false,
              }),
          revision: this.sequence,
        });
      } catch {
        return this.json(response, 200, {
          sessionId,
          level: "unknown",
          available: [],
          supported: false,
          revision: this.sequence,
        });
      }
    }
    if (url.pathname === "/api/snapshot") {
      const expectedSessionId = url.searchParams.get("sessionId");
      const linkedPath = url.searchParams.get("path");
      if (expectedSessionId !== null && (!boundedIdentity(expectedSessionId) || !validSessionPath(linkedPath) || linkedPath.length > 4096 || url.searchParams.getAll("sessionId").length !== 1 || url.searchParams.getAll("path").length !== 1))
        return this.json(response, 400, { error: "An exact Session link is required" });
      const historyEntry = url.searchParams.get("historyAnchor");
      const historySession = url.searchParams.get("historySessionId");
      if ((historyEntry !== null || historySession !== null) &&
        (!historyEntry || !historySession || historyEntry.length > 128 || historySession.length > 128 ||
         /[\s\u0000-\u001f]/u.test(historyEntry) || url.searchParams.getAll("historyAnchor").length !== 1 ||
         url.searchParams.getAll("historySessionId").length !== 1))
        return this.json(response, 400, { error: "a bounded history Session and entry anchor are required" });
      const cursor = this.sequence;
      const setup = loadSetupConfig();
      const projection = await this.adapter.getSnapshot(
        url.searchParams.get("path") ?? undefined,
        historyEntry && historySession ? { sessionId: historySession, entryId: historyEntry } : undefined,
        setup.ui.webChatsSort,
      );
      if (expectedSessionId !== null && (projection.selectedSession?.id !== expectedSessionId || projection.selectedSession.path !== url.searchParams.get("path")))
        return this.json(response, 409, { code: "SESSION_CONFLICT", error: "The linked Session is no longer available" });
      const snapshot: WebSnapshot = {
        protocolVersion: WEB_PROTOCOL_VERSION,
        generatedAt: new Date().toISOString(),
        cursor,
        preferences: {
          theme: setup.ui.webTheme,
          appearance: { ...setup.ui.webAppearance },
          chatWidth: setup.ui.webChatWidth,
          chatWidthAuto: setup.ui.webChatWidthAuto,
          sidebarWidth: setup.ui.webSidebarWidth,
          auxiliaryWidth: setup.ui.webAuxiliaryWidth,
          auxiliaryWidthAuto: setup.ui.webAuxiliaryWidthAuto,
          chatFontSize: setup.ui.webChatFontSize,
          expandThinking: setup.ui.webExpandThinking,
          followUpBehavior: setup.ui.webFollowUpBehavior,
          hiddenThinkingLevels: setup.ui.webHiddenThinkingLevels,
          pinnedSort: setup.ui.webPinnedSort,
          sidebarGrouping: setup.ui.webSidebarGrouping,
          chatsSort: setup.ui.webChatsSort,
          projectsInRecents: setup.ui.webProjectsInRecents,
          subagentResultDisplay: setup.ui.subagentResultDisplay,
          bashToolDisplay: setup.ui.bashToolDisplay,
          fileMutationDisplay: setup.ui.fileMutationDisplay,
        },
        ...projection,
        runtime: { ...projection.runtime, liveTools: this.liveTools, ...this.webPlanState(),
          setup: this.runtime.workspaceSelected ? projectSetupOutcome(this.runtime.sessionManager.getBranch(), projection.runtime.status === "running") : undefined,
        },
        thinking: projection.thinking
          ? { ...projection.thinking, revision: this.sequence }
          : undefined,
      };
      const waitingSessionId = this.questions.waitingSessionId();
      for (const session of snapshot.sessions) {
        if (session.execution && session.id === waitingSessionId && this.adapter.isCurrentSession(session)) session.execution.waitingForInput = true;
      }
      let body = JSON.stringify(snapshot);
      let finalBytes = Buffer.byteLength(body);
      if (finalBytes > WEB_MAX_SNAPSHOT_BYTES && snapshot.runtime.liveTools?.length) {
        let drop = 0;
        let freed = 0;
        const needed = finalBytes - WEB_MAX_SNAPSHOT_BYTES;
        while (drop < snapshot.runtime.liveTools.length && freed < needed) {
          freed += jsonByteLength(snapshot.runtime.liveTools[drop]) + 1;
          drop += 1;
        }
        snapshot.runtime.liveTools = snapshot.runtime.liveTools.slice(drop);
        snapshot.truncation.truncated = true;
        body = JSON.stringify(snapshot);
        finalBytes = Buffer.byteLength(body);
        while (finalBytes > WEB_MAX_SNAPSHOT_BYTES && snapshot.runtime.liveTools.length) {
          snapshot.runtime.liveTools = snapshot.runtime.liveTools.slice(1);
          body = JSON.stringify(snapshot);
          finalBytes = Buffer.byteLength(body);
        }
      }
      if (finalBytes > WEB_MAX_SNAPSHOT_BYTES && snapshot.selectedExecution?.liveTools.length) {
        let drop = 0;
        let freed = 0;
        const needed = finalBytes - WEB_MAX_SNAPSHOT_BYTES;
        while (drop < snapshot.selectedExecution.liveTools.length && freed < needed) {
          freed += jsonByteLength(snapshot.selectedExecution.liveTools[drop]) + 1;
          drop += 1;
        }
        snapshot.selectedExecution.liveTools = snapshot.selectedExecution.liveTools.slice(drop);
        snapshot.selectedExecution.liveToolsOmitted += drop;
        snapshot.truncation.truncated = true;
        body = JSON.stringify(snapshot);
        finalBytes = Buffer.byteLength(body);
        while (finalBytes > WEB_MAX_SNAPSHOT_BYTES && snapshot.selectedExecution.liveTools.length) {
          snapshot.selectedExecution.liveTools = snapshot.selectedExecution.liveTools.slice(1);
          snapshot.selectedExecution.liveToolsOmitted++;
          body = JSON.stringify(snapshot);
          finalBytes = Buffer.byteLength(body);
        }
      }
      while (snapshot.truncation.bytes !== finalBytes) {
        snapshot.truncation.bytes = finalBytes;
        body = JSON.stringify(snapshot);
        finalBytes = Buffer.byteLength(body);
      }
      return this.jsonRaw(response, 200, body, finalBytes);
    }
    if (url.pathname === "/api/session/prompt-history" || url.pathname === "/api/session/prompt-preview") {
      if (request.method !== "GET") return this.json(response, 405, { error: "GET required" });
      const preview = url.pathname === "/api/session/prompt-preview";
      const keys = ["sessionId", "path", "anchorEntryId", preview ? "entryId" : "beforeEntryId"];
      const required = preview ? keys : keys.slice(0, 3);
      if ([...url.searchParams.keys()].some((key) => !keys.includes(key)) ||
        required.some((key) => !url.searchParams.has(key)) ||
        keys.some((key) => {
          if (!url.searchParams.has(key)) return false;
          const value = url.searchParams.get(key);
          return url.searchParams.getAll(key).length !== 1 || !value ||
            value.length > (key === "path" ? 4096 : 128) ||
            (key === "path" ? /[\u0000-\u001f]/u : /[\s\u0000-\u001f]/u).test(value);
        })) return this.json(response, 400, { code: "INVALID_HISTORY_REQUEST", error: "An exact Session and native prompt boundaries are required" });
      const sessionId = url.searchParams.get("sessionId")!;
      const path = url.searchParams.get("path")!;
      const anchorEntryId = url.searchParams.get("anchorEntryId")!;
      const result = preview
        ? await this.adapter.getSessionPromptPreview(sessionId, path, anchorEntryId, url.searchParams.get("entryId")!)
        : await this.adapter.getSessionPromptHistory(sessionId, path, anchorEntryId, url.searchParams.get("beforeEntryId"));
      if (result.status === "not_found") return this.json(response, 404, { code: "SESSION_NOT_FOUND", error: "Session is unavailable" });
      if (result.status === "changed") return this.json(response, 409, { code: "SESSION_HISTORY_CHANGED", error: "The prompt boundaries are not on the current Session branch" });
      return this.json(response, 200, "preview" in result ? result.preview : result.page);
    }
    if (url.pathname === "/api/session/message-window") {
      if (request.method !== "GET") return this.json(response, 405, { error: "GET required" });
      const keys = ["sessionId", "path", "entryId"] as const;
      const values = keys.map((key) => url.searchParams.get(key));
      if ([...url.searchParams.keys()].some((key) => !keys.includes(key as typeof keys[number])) ||
        keys.some((key, index) => url.searchParams.getAll(key).length !== 1 || !values[index] || values[index]!.length > (key === "path" ? 4096 : 128) || /[\u0000-\u001f]/u.test(values[index]!)))
        return this.json(response, 400, { code: "INVALID_HISTORY_REQUEST", error: "An exact Session and message are required" });
      const window = await this.adapter.getSessionMessageWindow(values[0]!, values[1]!, values[2]!);
      if (window.status === "not_found") return this.json(response, 404, { code: "SESSION_NOT_FOUND", error: "Session is unavailable" });
      if (window.status === "changed") return this.json(response, 409, { code: "SESSION_HISTORY_CHANGED", error: "The message is not on the current Session branch" });
      return this.json(response, 200, { session: window.session });
    }
    if (url.pathname === "/api/session/history") {
      if (request.method !== "GET") return this.json(response, 405, { error: "GET required" });
      const keys = ["sessionId", "path", "anchorEntryId", "beforeEntryId"] as const;
      const values = keys.map((key) => url.searchParams.get(key));
      if ([...url.searchParams.keys()].some((key) => !keys.includes(key as typeof keys[number])) ||
        keys.some((key, index) => url.searchParams.getAll(key).length !== 1 || !values[index] ||
          values[index]!.length > (key === "path" ? 4096 : 128) || /[\u0000-\u001f]/u.test(values[index]!)))
        return this.json(response, 400, { code: "INVALID_HISTORY_REQUEST", error: "an exact Session id, path and native entry boundaries are required" });
      const page = await this.adapter.getSessionHistory(values[0]!, values[1]!, values[2]!, values[3]!);
      if (page.status === "not_found") return this.json(response, 404, { code: "SESSION_NOT_FOUND", error: "Session is not in the selected workspace" });
      if (page.status === "changed") return this.json(response, 409, { code: "SESSION_HISTORY_CHANGED", error: "The Session branch changed. Refresh the conversation before loading history." });
      return this.json(response, 200, { session: page.session });
    }
    if (url.pathname === "/api/session/item") {
      if (request.method !== "GET") return this.json(response, 405, { error: "GET required" });
      const keys = ["sessionId", "sessionPath", "entryId", "cursor", "purpose", "partIndex"] as const;
      const required = keys.slice(0, 4);
      if ([...url.searchParams.keys()].some((key) => !keys.includes(key as typeof keys[number])) ||
        required.some((key) => {
          const value = url.searchParams.get(key);
          return url.searchParams.getAll(key).length !== 1 || !value ||
            value.length > (key === "sessionPath" ? 4096 : 128) || /[\u0000-\u001f]/u.test(value);
        }) || !/^(0|[1-9]\d{0,9})$/u.test(url.searchParams.get("cursor") ?? "") ||
        (url.searchParams.has("purpose") && (url.searchParams.getAll("purpose").length !== 1 || !["plan", "thinking"].includes(url.searchParams.get("purpose")!))) ||
        (url.searchParams.get("purpose") === "thinking"
          ? url.searchParams.getAll("partIndex").length !== 1 || !/^(0|[1-9]\d{0,5})$/u.test(url.searchParams.get("partIndex") ?? "")
          : url.searchParams.has("partIndex")))
        return this.json(response, 400, { code: "INVALID_SESSION_ITEM_REQUEST", error: "an exact Session item and bounded cursor are required" });
      const result = await this.adapter.getSessionItem(
        url.searchParams.get("sessionId")!,
        url.searchParams.get("sessionPath")!,
        url.searchParams.get("entryId")!,
        Number(url.searchParams.get("cursor")),
        url.searchParams.get("purpose") === "thinking" ? "thinking" : url.searchParams.get("purpose") === "plan" ? "plan" : undefined,
        url.searchParams.has("partIndex") ? Number(url.searchParams.get("partIndex")) : undefined,
      );
      if (result.status === "not_found") return this.json(response, 404, { code: "SESSION_NOT_FOUND", error: "Session is not in the selected workspace" });
      if (result.status === "changed") return this.json(response, 409, { code: "SESSION_HISTORY_CHANGED", error: "Session item is no longer on this branch" });
      if (result.status === "invalid_cursor") return this.json(response, 400, { code: "INVALID_SESSION_ITEM_CURSOR", error: "Cursor is beyond the native message" });
      return this.json(response, 200, result.page);
    }
    if (url.pathname === "/api/turn-changes") {
      if (request.method !== "GET") return this.json(response, 405, { error: "GET required" });
      const keys = ["sessionId", "sessionPath", "promptEntryId", "filePath"] as const;
      const required = keys.slice(0, 3);
      if ([...url.searchParams.keys()].some((key) => !keys.includes(key as typeof keys[number])) ||
        required.some((key) => {
          const value = url.searchParams.get(key);
          return url.searchParams.getAll(key).length !== 1 || !value ||
            value.length > (key === "sessionPath" ? 4096 : 128) || /[\u0000-\u001f]/u.test(value);
        }) || url.searchParams.getAll("filePath").length > 1 ||
        (url.searchParams.has("filePath") &&
          (!url.searchParams.get("filePath") || url.searchParams.get("filePath")!.length > 4096 ||
            /[\u0000-\u001f]/u.test(url.searchParams.get("filePath")!))))
        return this.json(response, 400, { code: "INVALID_TURN_CHANGES_REQUEST", error: "an exact Session and prompt entry are required" });
      const result = await this.adapter.getTurnChanges(
        url.searchParams.get("sessionId")!,
        url.searchParams.get("sessionPath")!,
        url.searchParams.get("promptEntryId")!,
        url.searchParams.get("filePath") ?? undefined,
      );
      return this.json(response, 200, result);
    }
    if (url.pathname === "/api/session") {
      const path = url.searchParams.get("path");
      if (!path)
        return this.json(response, 400, { error: "session path is required" });
      const session = await this.adapter.getSession(path);
      return session
        ? this.json(response, 200, { session })
        : this.json(response, 404, {
            error: "session is not in the current workspace",
          });
    }
    this.json(response, 404, { error: "not found" });
  }

  private async chooseDirectory() {
    try {
      if (process.platform === "darwin") {
        const { stdout } = await execFileAsync(
          "osascript",
          [
            "-e",
            'tell application "System Events" to activate',
            "-e",
            'POSIX path of (choose folder with prompt "Choose a workspace")',
          ],
          { signal: this.chooserAbort.signal },
        );
        return stdout.trim() || undefined;
      }
      if (process.platform === "win32") {
        const { stdout } = await execFileAsync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            WINDOWS_DIRECTORY_CHOOSER_SCRIPT,
          ],
          { signal: this.chooserAbort.signal, encoding: "utf8" },
        );
        return stdout.trim() || undefined;
      }
      const { stdout } = await execFileAsync(
        "zenity",
        ["--file-selection", "--directory", "--title=Choose a workspace"],
        { signal: this.chooserAbort.signal },
      );
      return stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  private makePromptAdmissionSpace() {
    const activeTurn = this.runtime.getActiveTurn();
    while (this.promptAdmissions.size >= MAX_PROMPT_ADMISSIONS) {
      const settled = [...this.promptAdmissions.entries()].find(
        ([commandId, admission]) => admission.result !== undefined &&
          admission.state !== "held" && admission.state !== "blocked" &&
          commandId !== activeTurn?.commandId && commandId !== activeTurn?.originCommandId,
      );
      if (!settled) return false;
      this.promptAdmissions.delete(settled[0]);
    }
    return true;
  }

  private beginPromptAdmission(
    commandId: string,
    sessionId: string,
    sessionPath: string,
    content: string,
    images: readonly WebPromptImage[],
    imageSignature: string,
    planRevision?: string,
    controllerId?: string,
    streamingBehavior: "followUp" | "steer" = "followUp",
    expectedTurnCommandId?: string,
    explicitDelivery = false,
    retryEntryId?: string,
  ) {
    let settle!: (result: PromptAdmissionResponse) => void;
    const admission: PromptAdmission = {
      sessionId,
      sessionPath,
      nativeSessionPath: this.runtime.sessionManager.getSessionFile() ?? `current:${sessionId}`,
      content,
      imageSignature,
      ...(planRevision !== undefined ? { planRevision } : {}),
      controllerId,
      streamingBehavior,
      expectedTurnCommandId,
      retryEntryId,
      completion: new Promise<PromptAdmissionResponse>((resolve) => {
        settle = resolve;
      }),
    };
    // Store before dispatch: a client retry can only replay this record.
    this.promptAdmissions.set(commandId, admission);
    try {
      traceWeb("prompt_received", {
        commandId,
        sessionId,
        chars: content.length,
        images: images.length,
      });
    } catch {}
    void Promise.resolve()
      .then(() =>
        this.runtime.sendPrompt(content, {
          commandId,
          expectedSessionId: sessionId,
          expectedSessionPath: sessionPath,
          ...(images.length > 0 ? { images } : {}),
          ...(planRevision !== undefined ? { planRevision } : {}),
          ...(explicitDelivery || streamingBehavior === "steer" ? { streamingBehavior } : {}),
          ...(expectedTurnCommandId !== undefined ? { expectedTurnCommandId } : {}),
          ...(retryEntryId !== undefined ? { retryEntryId } : {}),
        }),
      )
      .then(
        (receipt) => {
          const published = admission.state !== undefined;
          const state = admission.state ??= receipt.state ?? "accepted";
          const result: PromptAdmissionResponse = {
            status: 202,
            body: {
              id: commandId,
              accepted: state === "accepted",
              state,
              pendingFollowUps: receipt.pendingFollowUps,
              ...(receipt.pendingSteering !== undefined ? { pendingSteering: receipt.pendingSteering } : {}),
              ...(receipt.delivery !== undefined ? { delivery: receipt.delivery } : {}),
              cursor: this.sequence,
            },
          };
          try {
            if (!published) this.publish(state === "accepted" ? "prompt_accepted" : state === "blocked" ? "prompt_blocked" : "prompt_held", {
              commandId,
              sessionId,
              sessionPath,
              ...(receipt.state ? { fromCompactionQueue: true } : {}),
              pendingFollowUps: receipt.pendingFollowUps,
              ...(receipt.pendingSteering !== undefined ? { pendingSteering: receipt.pendingSteering } : {}),
              ...(receipt.delivery !== undefined ? { delivery: receipt.delivery } : {}),
            });
            result.body.cursor = this.sequence;
          } catch {}
          return result;
        },
        (error) => {
          const failure = this.runtimeRequestFailure(error);
          return {
            status: failure.status,
            body: { code: failure.code, error: failure.error },
          };
        },
      )
      .then((result: PromptAdmissionResponse) => {
        admission.result = result;
        settle(result);
        try {
          traceWeb(
            result.status === 202
              ? "prompt_admission_finished"
              : "prompt_admission_failed",
            {
              commandId,
              sessionId,
              status: result.status,
              ...(typeof result.body.error === "string"
                ? { error: result.body.error }
                : {}),
            },
          );
        } catch {}
      })
      .catch((error) => {
        if (admission.result) return;
        const failure = this.runtimeRequestFailure(error);
        const result: PromptAdmissionResponse = {
          status: failure.status,
          body: { code: failure.code, error: failure.error },
        };
        admission.result = result;
        settle(result);
      });
    return admission;
  }

  private webPlanState() {
    if (!this.runtime.workspaceSelected) return undefined;
    try {
      if (!this.runtime.listCommands?.().commands.some((command) => command.support === "plan")) return undefined;
      const state = projectPlanControl(this.runtime.sessionManager.getBranch());
      return { plan: state.status, planRevision: state.revision, planHasPrompt: state.hasPrompt };
    } catch { return undefined; }
  }

  private async readJson(request: IncomingMessage, maxBytes = MAX_COMMAND_BYTES) {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maxBytes) {
        throw new WebRequestError(
          "request body is too large",
          "REQUEST_BODY_TOO_LARGE",
          413,
          maxBytes,
        );
      }
      chunks.push(buffer);
    }
    let value: unknown;
    try {
      value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new WebRequestError(
        "request body is invalid JSON",
        "INVALID_REQUEST_BODY",
        400,
      );
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new WebRequestError(
        "request body must be an object",
        "INVALID_REQUEST_BODY",
        400,
      );
    }
    return value as Record<string, unknown>;
  }

  private async requireActiveToolSession(
    sessionId: string,
    response: ServerResponse,
  ) {
    if (
      sessionId.length === 0 ||
      sessionId.length > 128 ||
      /[\u0000-\u001f\u007f]/u.test(sessionId)
    ) {
      this.json(response, 400, {
        code: "INVALID_SESSION_ID",
        error: "a bounded active Session id is required",
      });
      return undefined;
    }
    if (!this.runtime.workspaceSelected) {
      this.json(response, 409, {
        code: "WORKSPACE_REQUIRED",
        error: "Choose a workspace before using Session tools",
      });
      return undefined;
    }
    const expectedSessionManager = this.runtime.sessionManager;
    const expectedSessionPath = expectedSessionManager.getSessionFile();
    const expectedCwd = this.runtime.cwd;
    if (sessionId !== expectedSessionManager.getSessionId()) {
      this.json(response, 409, {
        code: "SESSION_CHANGED",
        error: "The active Session changed. Reopen the tool panel.",
      });
      return undefined;
    }
    try {
      const workspace = await this.adapter.requireWorkspace(expectedCwd);
      const activeSessionManager = this.runtime.sessionManager;
      if (
        !this.runtime.workspaceSelected ||
        this.runtime.cwd !== expectedCwd ||
        activeSessionManager !== expectedSessionManager ||
        activeSessionManager.getSessionId() !== sessionId ||
        activeSessionManager.getSessionFile() !== expectedSessionPath
      ) {
        this.json(response, 409, {
          code: "SESSION_CHANGED",
          error: "The active Session changed. Reopen the tool panel.",
        });
        return undefined;
      }
      return workspace;
    } catch {
      this.json(response, 403, {
        code: "WORKSPACE_UNAVAILABLE",
        error: "The active Session workspace is unavailable",
      });
      return undefined;
    }
  }

  private validTerminalQuery(
    url: URL,
    required: readonly string[],
    optional: readonly string[] = [],
  ) {
    const allowed = new Set([...required, ...optional]);
    const keys = [...url.searchParams.keys()];
    return (
      required.every(
        (key) => url.searchParams.getAll(key).length === 1,
      ) &&
      optional.every(
        (key) => url.searchParams.getAll(key).length <= 1,
      ) &&
      keys.every((key) => allowed.has(key))
    );
  }

  private async interactiveTerminalEvents(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ) {
    const sessionId = url.searchParams.get("sessionId");
    const id = url.searchParams.get("id");
    const afterValue = url.searchParams.get("after");
    const after = this.parseCursor(afterValue);
    if (
      !this.validTerminalQuery(url, ["sessionId", "id"], ["after"]) ||
      !sessionId ||
      !id ||
      id.length > 128 ||
      /[\u0000-\u001f\u007f]/u.test(id) ||
      after.invalid ||
      (url.searchParams.has("after") && afterValue === "")
    ) {
      return this.json(response, 400, {
        code: "INVALID_TERMINAL_STREAM",
        error: "an exact terminal, Session, and optional output cursor are required",
      });
    }
    if (!(await this.requireActiveToolSession(sessionId, response))) return;
    if (this.terminalStreams.size >= MAX_TERMINAL_STREAMS) {
      return this.json(response, 503, {
        code: "TERMINAL_STREAM_LIMIT",
        error: "too many interactive terminal streams",
      });
    }

    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    let ready = false;
    const pendingEvents: WebInteractiveTerminalEvent[] = [];
    let subscription: ReturnType<
      InteractiveTerminalService["subscribe"]
    >;
    const cleanup = (close?: "end" | "destroy") => {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      subscription?.unsubscribe();
      this.terminalStreams.delete(response);
      request.off("aborted", abort);
      response.off("close", onClose);
      if (close === "end" && !response.writableEnded) response.end();
      else if (close === "destroy" && !response.destroyed) response.destroy();
    };
    const abort = () => cleanup("destroy");
    const onClose = () => cleanup();
    const send = (event: WebInteractiveTerminalEvent) => {
      if (!ready) {
        pendingEvents.push(event);
        return;
      }
      if (closed || response.destroyed || response.writableEnded) return;
      if (response.writableLength > MAX_SSE_BUFFER_BYTES) {
        cleanup("destroy");
        return;
      }
      const eventId = event.type === "output" ? `id: ${event.offset}\n` : "";
      response.write(`${eventId}data: ${JSON.stringify(event)}\n\n`);
      if (event.type === "exit" || event.type === "closed") cleanup("end");
    };
    subscription = this.interactiveTerminals.subscribe(
      sessionId,
      id,
      send,
      after.value,
    );
    if (!subscription) {
      return this.json(response, 404, {
        code: "TERMINAL_NOT_FOUND",
        error: "the interactive terminal expired or closed",
      });
    }
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    this.terminalStreams.add(response);
    request.once("aborted", abort);
    response.once("close", onClose);
    ready = true;
    response.write(": connected\n\n");
    send(subscription.output);
    for (const event of pendingEvents.splice(0)) send(event);
    if (subscription.exited && !closed) {
      send({ type: "exit", exitCode: subscription.exitCode ?? 0 });
    }
    if (closed) return;
    heartbeat = setInterval(() => {
      if (
        response.destroyed ||
        response.writableEnded ||
        response.writableLength > MAX_SSE_BUFFER_BYTES
      ) {
        cleanup("destroy");
      } else response.write(": heartbeat\n\n");
    }, this.sseHeartbeatMs);
    heartbeat.unref();
  }

  private authorized(request: IncomingMessage) {
    const value = request.headers.authorization?.replace(/^Bearer\s+/i, "");
    if (!value || !/^[0-9a-f]{64}$/i.test(value)) return false;
    const candidate = Buffer.from(value, "hex");
    return (
      candidate.length === this.token.length &&
      timingSafeEqual(candidate, this.token)
    );
  }

  private eventsStream(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/events", `http://${HOST}`);
    const queryCursor = this.parseCursor(url.searchParams.get("cursor"));
    const headerValue = request.headers["last-event-id"];
    const headerCursor = this.parseCursor(
      Array.isArray(headerValue) ? headerValue[0] : headerValue,
    );
    if (queryCursor.invalid || headerCursor.invalid) {
      return this.json(response, 400, {
        code: "INVALID_CURSOR",
        error: "cursor must be a non-negative integer",
      });
    }
    if (
      queryCursor.value !== undefined &&
      headerCursor.value !== undefined &&
      queryCursor.value !== headerCursor.value
    ) {
      return this.json(response, 400, {
        code: "CURSOR_MISMATCH",
        error: "cursor and Last-Event-ID must match",
      });
    }
    const cursor = queryCursor.value ?? headerCursor.value;
    const oldestEvent = this.events[this.eventsHead];
    const oldestCursor = oldestEvent?.event.sequence
      ? oldestEvent.event.sequence - 1
      : this.sequence;
    if (
      cursor === undefined ||
      cursor < oldestCursor ||
      cursor > this.sequence
    ) {
      return this.json(response, 409, {
        code: "RESYNC_REQUIRED",
        error: "event history is not available for this cursor",
        cursor: this.sequence,
        oldestCursor,
      });
    }
    if (this.clients.size >= MAX_SSE_CLIENTS) {
      return this.json(response, 503, {
        code: "SSE_CLIENT_LIMIT",
        error: "too many event clients",
      });
    }
    const replay: string[] = [];
    let replayBytes = CONNECTED_RECORD_BYTES;
    for (let index = this.eventsHead; index < this.events.length; index++) {
      const entry = this.events[index]!;
      if (entry.event.sequence <= cursor) continue;
      replay.push(entry.record);
      replayBytes += entry.recordBytes;
    }
    if (replayBytes > MAX_SSE_REPLAY_BYTES) {
      return this.json(response, 409, {
        code: "RESYNC_REQUIRED",
        error: "event replay exceeds the bounded transport budget",
        cursor: this.sequence,
        oldestCursor,
      });
    }
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    response.write(CONNECTED_RECORD);
    // The complete replay is bounded before headers. A false return only means
    // Node buffered the write; finishing this synchronous replay preserves
    // ordering without treating normal backpressure as a broken client.
    for (const record of replay) response.write(record);
    this.clients.add(response);
    const heartbeat = setInterval(() => {
      this.writeSseRecord(response, HEARTBEAT_RECORD, HEARTBEAT_RECORD_BYTES);
    }, this.sseHeartbeatMs);
    heartbeat.unref();
    this.clientHeartbeats.set(response, heartbeat);
    response.on("close", () => this.removeSseClient(response));
  }

  private writeSseRecord(
    response: ServerResponse,
    record: string,
    recordBytes = Buffer.byteLength(record),
  ) {
    if (
      response.destroyed ||
      response.writableEnded ||
      response.writableLength + recordBytes > MAX_SSE_BUFFER_BYTES
    ) {
      this.removeSseClient(response, "destroy");
      return;
    }
    // false means Node buffered this write, not that the connection failed.
    // Keep native ordering while bounding each client's outstanding bytes.
    response.write(record);
  }

  private removeSseClient(
    response: ServerResponse,
    close?: "destroy" | "end",
  ) {
    this.clients.delete(response);
    const heartbeat = this.clientHeartbeats.get(response);
    if (heartbeat) clearInterval(heartbeat);
    this.clientHeartbeats.delete(response);
    if (close === "destroy" && !response.destroyed) response.destroy();
    else if (close === "end" && !response.writableEnded) response.end();
  }

  private parseCursor(value: string | undefined | null) {
    if (value === undefined || value === null || value === "") {
      return { invalid: false, value: undefined };
    }
    if (!/^\d+$/.test(value)) return { invalid: true, value: undefined };
    const parsed = Number(value);
    return Number.isSafeInteger(parsed)
      ? { invalid: false, value: parsed }
      : { invalid: true, value: undefined };
  }

  private runtimeRequestFailure(
    error: unknown,
    fallbackCode = "PROMPT_ADMISSION_FAILED",
    fallbackMessage = "prompt admission failed",
  ) {
    if (error instanceof WebRuntimeRequestError) {
      return {
        status: error.statusCode,
        code: error.code,
        error: error.message,
      };
    }
    return {
      status: 500,
      code: fallbackCode,
      error: error instanceof Error ? error.message : fallbackMessage,
    };
  }

  private serializeSessionFileMutation<T>(mutation: () => Promise<T>) {
    // Rename must not recreate a Session file after native deletion finishes.
    const operation = this.sessionFileMutation.then(mutation);
    this.sessionFileMutation = operation.catch(() => undefined);
    return operation;
  }

  private jsonRaw(
    response: ServerResponse,
    status: number,
    body: string,
    bodyBytes: number,
    maxBytes = WEB_MAX_SNAPSHOT_BYTES,
  ) {
    if (bodyBytes > maxBytes) {
      status = 500;
      body = JSON.stringify({
        code: "RESPONSE_TOO_LARGE",
        error: "response exceeded the Web protocol byte limit",
        maxBytes,
      });
      bodyBytes = Buffer.byteLength(body);
    }
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": bodyBytes,
    });
    response.end(body);
  }

  private json(response: ServerResponse, status: number, value: unknown, maxBytes = WEB_MAX_SNAPSHOT_BYTES) {
    const body = JSON.stringify(value);
    this.jsonRaw(response, status, body, Buffer.byteLength(body), maxBytes);
  }
}
