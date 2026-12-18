import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import {
  estimateTokens,
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  getPackageDir,
} from "@earendil-works/pi-coding-agent";
import { isCanonicalInspection } from "../shared/child-session.ts";
import {
  filterHeadlessChildPromptSkills,
  isBoundChildSessionManager,
  releaseBoundChildSessionManager,
} from "../shared/child-identity.ts";
import {
  emptyModelInfoState,
  MODEL_INFO_CHANNEL,
  REFRESH_CHANNEL,
} from "../shared/dashboard-state.ts";
import { applyResponsePreferencesToPayload } from "../shared/response-preferences.ts";
import { loadSetupConfig } from "../shared/setup-config.ts";
import {
  CACHE_DIAGNOSTICS_CHANNEL,
  type CacheTurnIdentity,
  createCacheDiagnosticsTracker,
  fingerprintCacheSurface,
} from "./cache-diagnostics.ts";
import type {
  PendingBranchLessons,
  PersistedBranchLessons,
} from "./compaction-ledger.ts";
import type { Turn0EditFailureObservation } from "./context-folding.ts";
import type {
  PreEditModuleContractSample,
  SyntaxCheckResult,
  Turn0SuccessfulMutationObservation,
} from "./edit-diagnostics.ts";
import { createObservationCoherence } from "./observation-coherence.ts";
import type { Turn0ShellObservation } from "./output-projection.ts";
import {
  createResourceMeterTracker,
  type ExternalDeadline,
  RESOURCE_METER_CUSTOM_TYPE,
  resetSharedRelativeDeadline,
  resolveExternalDeadline,
} from "./resource-meter.ts";
import { createSessionMetricsTracker } from "./session-metrics.ts";
import {
  buildSoftSplitCodemodePlan,
  INDEPENDENT_ACCEPTANCE_CHECK_GUIDELINE,
  shouldSuggestIndependentAcceptanceChecks,
} from "./soft-split-codemode.ts";
import {
  createThrashSensorTracker,
  THRASH_SENSOR_CUSTOM_TYPE,
} from "./thrash-sensor.ts";
import {
  analyzeVerificationExecution,
  createEvaluationMetricTracker,
  createVerificationDeltaTracker,
  type VerificationEvidence,
} from "./verification-evidence.ts";
import {
  classifyVerificationCommand,
  createStaleVerificationTracker,
  extractShellExitCode,
  extractToolOutputText,
  isBenignBooleanProbeExit1,
  STALE_VERIFICATION_CUSTOM_TYPE,
} from "./verification-guard.ts";
import { buildWorkspaceMap } from "./workspace-map.ts";

function resolveEffectiveRuntimeModel(
  model: unknown,
  modelRegistry?: {
    find?(provider: string, id: string): unknown;
    getAll?(): readonly unknown[];
  },
  preferredPhysicalModelId?: string,
): unknown {
  if (!model || typeof model !== "object") return model;
  const m = model as { api?: unknown; provider?: unknown; id?: unknown };
  if (m.api !== "pi-virtual" || !modelRegistry) return model;
  const candidates: string[] = [];
  if (preferredPhysicalModelId) candidates.push(preferredPhysicalModelId);
  if (typeof m.id === "string" && m.id.includes(":")) {
    const baseId = m.id.slice(0, m.id.indexOf(":"));
    if (baseId) candidates.push(baseId);
  }
  for (const cid of candidates) {
    if (typeof m.provider === "string" && modelRegistry.find) {
      const same = modelRegistry.find(m.provider, cid) as
        | { api?: unknown }
        | undefined;
      if (same && same.api !== "pi-virtual") return same;
    }
    if (modelRegistry.getAll) {
      const matches = modelRegistry.getAll().filter((entry) => {
        const e = entry as { id?: unknown; api?: unknown } | null;
        return e && e.id === cid && e.api !== "pi-virtual";
      });
      if (matches.length === 1) return matches[0];
    }
  }
  return model;
}

function resolveModelCostTierThreshold(model: unknown): number | undefined {
  if (!model || typeof model !== "object") return undefined;
  const tiers = (model as { cost?: { tiers?: unknown } }).cost?.tiers;
  if (!Array.isArray(tiers)) return undefined;
  let minThreshold: number | undefined;
  for (const tier of tiers) {
    const above =
      tier && typeof tier === "object"
        ? (tier as { inputTokensAbove?: unknown }).inputTokensAbove
        : undefined;
    if (typeof above === "number" && Number.isFinite(above) && above > 0) {
      minThreshold =
        minThreshold === undefined ? above : Math.min(minThreshold, above);
    }
  }
  return minThreshold;
}

function hasImageContentBlock(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "image"
    ) {
      return true;
    }
  }
  return false;
}

const CODEMODE_TRUNC_PREAMBLE_RE =
  /^Warning: truncated output \(original token count: \d+\)\nTotal output lines: \d+\n\n/u;
const CODEMODE_MIDDLE_TRUNC_GLOBAL_RE = /…(\d+)\s+tokens truncated…/gu;
const TERMINAL_BASH_TIMEOUT_RE =
  /(?:^|\n)Command timed out after (\d+(?:\.\d+)?) seconds\s*$/u;

function computeCodemodeOmittedMiddleWindow(
  content: readonly { readonly type?: unknown; readonly text?: unknown }[],
  fileSizeBytes: number,
): {
  offsetBytes: number;
  lengthBytes: number;
  startLineOffset: number;
  headEndedWithNewline: boolean;
} | null {
  let truncBlock: string | undefined;
  for (const part of content) {
    if (
      part &&
      part.type === "text" &&
      typeof part.text === "string" &&
      CODEMODE_TRUNC_PREAMBLE_RE.test(part.text)
    ) {
      truncBlock = part.text;
      break;
    }
  }
  if (!truncBlock) return null;
  const preambleMatch = CODEMODE_TRUNC_PREAMBLE_RE.exec(truncBlock);
  if (!preambleMatch) return null;
  let body = truncBlock.slice(preambleMatch[0].length);
  const fullOutIdx = body.lastIndexOf("\n\n[Full output:");
  if (fullOutIdx >= 0) {
    body = body.slice(0, fullOutIdx);
  } else {
    const failedSpillIdx = body.lastIndexOf(
      "\n\n[Could not save the full output:",
    );
    if (failedSpillIdx >= 0) body = body.slice(0, failedSpillIdx);
  }

  let chosen: { head: string; tail: string } | null = null;
  for (const m of body.matchAll(CODEMODE_MIDDLE_TRUNC_GLOBAL_RE)) {
    const idx = m.index;
    if (idx === undefined) continue;
    const head = body.slice(0, idx);
    const tail = body.slice(idx + m[0].length);
    if (Math.abs(head.length - tail.length) <= 4) {
      if (chosen !== null) {
        return null;
      }
      chosen = { head, tail };
    }
  }
  if (!chosen) return null;

  let safeHead = chosen.head;
  if (safeHead.length > 0) {
    const lastCode = safeHead.charCodeAt(safeHead.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      safeHead = safeHead.slice(0, -1);
    }
  }
  let safeTail = chosen.tail;
  if (safeTail.length > 0) {
    const firstCode = safeTail.charCodeAt(0);
    if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
      safeTail = safeTail.slice(1);
    }
  }

  const headBytes = Buffer.byteLength(safeHead, "utf8");
  const tailBytes = Buffer.byteLength(safeTail, "utf8");
  const omittedBytes = fileSizeBytes - headBytes - tailBytes;
  if (omittedBytes < 256) return null;

  let startLineOffset = 1;
  for (let i = 0; i < safeHead.length; i++) {
    if (safeHead.charCodeAt(i) === 10) startLineOffset += 1;
  }
  return {
    offsetBytes: headBytes,
    lengthBytes: Math.min(omittedBytes, 131_072),
    startLineOffset,
    headEndedWithNewline: safeHead.length === 0 || safeHead.endsWith("\n"),
  };
}

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const moduleRequire =
  typeof require === "function" && typeof __filename === "string"
    ? require
    : createRequire(import.meta.url);
const requireLocal = (relPath: string) =>
  moduleRequire(path.resolve(MODULE_DIR, relPath));

let cachedCompactionLedger: typeof import("./compaction-ledger.ts") | undefined;
const getCompactionLedger = () =>
  (cachedCompactionLedger ??= requireLocal(
    "./compaction-ledger.ts",
  ) as typeof import("./compaction-ledger.ts"));

let cachedContextFolding: typeof import("./context-folding.ts") | undefined;
const getContextFolding = () => {
  if (!cachedContextFolding) {
    const mod = requireLocal(
      "./context-folding.ts",
    ) as typeof import("./context-folding.ts");
    mod.setContextFoldingTokenEstimator((message) =>
      estimateTokens(message as Parameters<typeof estimateTokens>[0]),
    );
    cachedContextFolding = mod;
  }
  return cachedContextFolding;
};

let cachedEditDiagnostics: typeof import("./edit-diagnostics.ts") | undefined;
const getEditDiagnostics = () =>
  (cachedEditDiagnostics ??= requireLocal(
    "./edit-diagnostics.ts",
  ) as typeof import("./edit-diagnostics.ts"));

let cachedOutputProjection: typeof import("./output-projection.ts") | undefined;
const getOutputProjection = () =>
  (cachedOutputProjection ??= requireLocal(
    "./output-projection.ts",
  ) as typeof import("./output-projection.ts"));

let cachedWorkspaceMutationProbeModule:
  | typeof import("./workspace-mutation-probe.ts")
  | undefined;
const getWorkspaceMutationProbeModule = () =>
  (cachedWorkspaceMutationProbeModule ??= requireLocal(
    "./workspace-mutation-probe.ts",
  ) as typeof import("./workspace-mutation-probe.ts"));

const CHARS_PER_ESTIMATED_TOKEN = 4;
const LIVE_UPDATE_INTERVAL_MS = 200;

const OPENPI_BUNDLED_SKILLS_ROOT = (() => {
  try {
    return fs.realpathSync.native(
      path.resolve(import.meta.dirname, "..", "..", "skills"),
    );
  } catch {
    return null;
  }
})();

function buildCompactBundledSkillsSection(
  skills: readonly {
    readonly name: string;
    readonly description: string;
    readonly filePath?: string;
    readonly disableModelInvocation?: boolean;
  }[],
): string | null {
  if (!OPENPI_BUNDLED_SKILLS_ROOT || skills.length === 0) return null;
  const visible = skills.filter((s) => !s.disableModelInvocation);
  if (visible.length === 0) return null;

  const entries: { name: string; description: string }[] = [];
  for (const skill of visible) {
    if (!skill.filePath) return null;
    let realFile: string;
    try {
      realFile = fs.realpathSync.native(skill.filePath);
    } catch {
      return null;
    }
    const expectedFile = path.join(
      OPENPI_BUNDLED_SKILLS_ROOT,
      skill.name,
      "SKILL.md",
    );
    if (realFile !== expectedFile) {
      // Any third-party, user, or project skill present -> preserve native Pi skill rendering.
      return null;
    }
    entries.push({
      name: skill.name,
      description: skill.description.trim().replace(/\s+/gu, " "),
    });
  }

  const rootDisplay = OPENPI_BUNDLED_SKILLS_ROOT.replace(/\\/gu, "/");
  const lines = [
    `Read matching SKILL.md (${rootDisplay}/<name>/SKILL.md); resolve relative paths from its dir:`,
    ...entries.map((e) => `- ${e.name}: ${e.description}`),
  ];
  return lines.join("\n");
}

function estimateContentTokens(characters: number) {
  return Math.ceil(characters / CHARS_PER_ESTIMATED_TOKEN);
}

export default function modelInfo(pi: ExtensionAPI) {
  let state = emptyModelInfoState();
  let contentStreamStart: number | null = null;
  let lastContentDeltaAt: number | null = null;
  let contentCharacters = 0;
  let firstContentDeltaCharacters = 0;
  let contentDeltaCount = 0;
  let sawToolCall = false;
  let runContentTokens = 0;
  let runContentStreamMs = 0;
  let lastLiveUpdate = 0;
  let currentContext: ExtensionContext | undefined;
  const sessionMetrics = createSessionMetricsTracker();
  const cacheDiagnostics = createCacheDiagnosticsTracker();
  const resourceMeter = createResourceMeterTracker();
  const staleVerification = createStaleVerificationTracker();
  const thrashSensor = createThrashSensorTracker();
  const verificationDelta = createVerificationDeltaTracker();
  const evalMetrics = createEvaluationMetricTracker();
  let currentTurnIndex = 0;
  let observedTurnMsEma: number | null = null;
  const pendingShellCommands = new Map<string, string>();
  const pendingShellStartWallMs = new Map<string, number>();
  const pendingShellStartMutationSeq = new Map<string, number>();
  const activeNestedShellByRoot = new Map<string, Map<string, string>>();
  const turn0NestedTimeoutsByRoot = new Map<string, Map<string, string>>();
  const turn0NestedVerifStateByRoot = new Map<
    string,
    {
      passedScopes: Set<string>;
      failedScopes: Set<string>;
      hasMutationError: boolean;
      dirtyAfterLastPass: boolean;
    }
  >();
  const getOrCreateNestedVerifState = (rootId: string) => {
    let entry = turn0NestedVerifStateByRoot.get(rootId);
    if (!entry) {
      entry = {
        passedScopes: new Set(),
        failedScopes: new Set(),
        hasMutationError: false,
        dirtyAfterLastPass: false,
      };
      turn0NestedVerifStateByRoot.set(rootId, entry);
    }
    return entry;
  };
  const sessionEditedRangesByRelPath = new Map<
    string,
    Array<readonly [number, number]>
  >();
  const inFlightMutatingShellCallIds = new Set<string>();
  const overlappingShellCallIds = new Set<string>();
  const turnCallAncestry = new Map<
    string,
    {
      readonly toolName: string;
      readonly rootToolCallId: string;
      readonly underAgent: boolean;
    }
  >();
  const turn0ShellObservations = new Map<string, Turn0ShellObservation>();
  const turn0FailedEdits = new Map<string, Turn0EditFailureObservation>();
  const turn0NestedFailedEditsByRoot = new Map<
    string,
    Map<string, Turn0EditFailureObservation>
  >();
  const turn0NestedVerificationsByRoot = new Map<string, Map<string, string>>();
  const turn0NestedShellEnvByRoot = new Map<
    string,
    Map<
      string,
      { readonly notice: string; readonly usesManifestFacts: boolean }
    >
  >();
  const turn0NestedNonZeroShellByRoot = new Map<string, Map<string, string>>();
  const turn0NestedShellEnvProbeCountByRoot = new Map<string, number>();
  const fileDriftByAbsPath = new Map<
    string,
    {
      editsSinceFullRead: number;
      cumulativeLineDelta: number;
      hadWindowedRead: boolean;
    }
  >();
  const sessionMutatedAbsPaths = new Set<string>();
  const emittedGitIgnoredPaths = new Set<string>();
  let emittedShellManifestFacts = false;
  const pendingEditPaths = new Map<
    string,
    { rawPath: string; absPath: string }
  >();
  // Reuse the first successful mutation's baseline. Overlapping calls have no
  // trustworthy ordering, so null disables attribution for the rest of the turn.
  type EditBaseline = {
    preSyntax?: SyntaxCheckResult["kind"];
    preRawContent?: string;
    isNewFile?: boolean;
    preLineCount: number | null;
  } & PreEditModuleContractSample;
  const turnEditBaselines = new Map<
    string,
    { baseline: EditBaseline; pending: boolean } | null
  >();
  const turnEditCountByPath = new Map<string, number>();
  const turn0LatestMutationByPath = new Map<
    string,
    Turn0SuccessfulMutationObservation & {
      readonly ownerToolCallId: string;
      readonly fromNested: boolean;
    }
  >();

  const isPathWithinWorkspace = (absPath: string, cwd: string): boolean => {
    try {
      const realCwd = fs.realpathSync(cwd);
      const realTarget = fs.realpathSync(absPath);
      const rel = path.relative(realCwd, realTarget);
      return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
    } catch {
      return false;
    }
  };
  let pendingBranchLessons: PendingBranchLessons | undefined;
  const cachedBranchLessons = new Map<string, string>();
  let runStartedAt: number | null = null;
  let lastObservedPhysicalModelId: string | undefined;
  let externalDeadline: ExternalDeadline | null = null;
  function workspaceAccess() {
    const tools = pi.getActiveTools?.() ?? [];
    // An active codemode cannot invoke an inactive direct tool.
    const active = new Set(tools);
    const registered = pi.getAllTools?.() ?? [];
    const source = registered.find((t) => t.name === "codemode")?.sourceInfo;
    if (source?.source !== "builtin" || source.path !== "builtin:codemode")
      active.delete("codemode");
    if (active.has("codemode")) {
      for (const tool of registered) {
        if (tool.exposure === "codemode" || tool.exposure === "deferred")
          active.add(tool.name);
      }
    }
    return (kind: string) =>
      active.has(kind) &&
      (kind === "codemode" || isCanonicalInspection(kind, registered));
  }
  function canSampleWorkspace() {
    // Preserve legacy diagnostic behavior on hosts without exposure metadata.
    // Observation registration always requires positive tool evidence.
    if (!pi.getActiveTools) return true;
    if (!pi.getAllTools) {
      const active = pi.getActiveTools();
      return active.includes("read") || active.includes("codemode");
    }
    return workspaceAccess()("read");
  }
  const coherence = createObservationCoherence(workspaceAccess);
  let workspaceMutationProbe:
    | ReturnType<
        typeof import("./workspace-mutation-probe.ts").createWorkspaceMutationProbe
      >
    | undefined;
  let frozenWorkspaceMap:
    | { readonly cwd: string; readonly value: string | null }
    | undefined;
  let turnStartedAtMono: number | null = null;
  let cacheIdentity: CacheTurnIdentity | undefined;
  let cachedLedger:
    | {
        readonly sessionId: string;
        readonly compactionId: string;
        readonly xml: string;
      }
    | undefined;

  const publish = () => pi.events.emit(MODEL_INFO_CHANNEL, { ...state });

  function refresh(ctx: ExtensionContext) {
    currentContext = ctx;
    const model = ctx.model;
    const usage = ctx.getContextUsage();

    state = {
      ...state,
      provider: model?.provider ?? "",
      modelId: model?.id ?? "no-model",
      modelName: model?.name ?? model?.id ?? "No model",
      thinking: model?.reasoning ? pi.getThinkingLevel() : "off",
      contextTokens: usage?.tokens ?? null,
      contextWindow: usage?.contextWindow ?? model?.contextWindow ?? 0,
      contextPercent: usage?.percent ?? null,
    };
    publish();
  }

  function syncSessionMetrics(ctx: ExtensionContext) {
    state = { ...state, ...sessionMetrics.sync(ctx.sessionManager) };
  }

  function resetMessageTracking() {
    contentStreamStart = null;
    lastContentDeltaAt = null;
    contentCharacters = 0;
    firstContentDeltaCharacters = 0;
    contentDeltaCount = 0;
    sawToolCall = false;
    lastLiveUpdate = 0;
  }

  const stopRefreshListener = pi.events.on(REFRESH_CHANNEL, () => {
    if (currentContext) {
      syncSessionMetrics(currentContext);
      refresh(currentContext);
    }
  });

  pi.on("session_start", (_event, ctx) => {
    coherence.reset();
    resetMessageTracking();
    runContentTokens = 0;
    runContentStreamMs = 0;
    state = { ...state, tokensPerSecond: null, generating: false };
    sessionMetrics.reset();
    cacheDiagnostics.reset();
    resourceMeter.reset();
    staleVerification.reset();
    thrashSensor.reset();
    lastObservedPhysicalModelId = undefined;
    workspaceMutationProbe?.reset();
    workspaceMutationProbe = undefined;
    verificationDelta.reset();
    evalMetrics.reset();
    currentTurnIndex = 0;
    observedTurnMsEma = null;
    pendingShellCommands.clear();
    pendingShellStartWallMs.clear();
    pendingShellStartMutationSeq.clear();
    activeNestedShellByRoot.clear();
    turn0NestedTimeoutsByRoot.clear();
    turn0NestedVerifStateByRoot.clear();
    inFlightMutatingShellCallIds.clear();
    overlappingShellCallIds.clear();
    turnCallAncestry.clear();
    turn0ShellObservations.clear();
    turn0FailedEdits.clear();
    turn0NestedFailedEditsByRoot.clear();
    turn0NestedVerificationsByRoot.clear();
    turn0NestedShellEnvByRoot.clear();
    turn0NestedNonZeroShellByRoot.clear();
    turn0NestedShellEnvProbeCountByRoot.clear();
    fileDriftByAbsPath.clear();
    sessionMutatedAbsPaths.clear();
    sessionEditedRangesByRelPath.clear();
    emittedGitIgnoredPaths.clear();
    emittedShellManifestFacts = false;
    pendingEditPaths.clear();
    turnEditBaselines.clear();
    turnEditCountByPath.clear();
    turn0LatestMutationByPath.clear();
    pendingBranchLessons = undefined;
    frozenWorkspaceMap = undefined;
    cachedBranchLessons.clear();
    runStartedAt = null;
    externalDeadline = null;
    turnStartedAtMono = null;
    cacheIdentity = undefined;
    cachedLedger = undefined;
    syncSessionMetrics(ctx);
    refresh(ctx);
  });

  pi.on("model_select", (event, ctx) => {
    cacheDiagnostics.mark("model-change");
    state = {
      ...state,
      provider: event.model.provider,
      modelId: event.model.id,
      modelName: event.model.name,
      thinking: event.model.reasoning ? pi.getThinkingLevel() : "off",
      contextWindow: event.model.contextWindow,
    };
    refresh(ctx);
  });

  pi.on("thinking_level_select", (event) => {
    cacheDiagnostics.mark("thinking-change");
    state = { ...state, thinking: event.level };
    publish();
  });

  pi.on("agent_start", (_event, ctx) => {
    runStartedAt ??= Date.now();
    externalDeadline ??= resolveExternalDeadline();
    runContentTokens = 0;
    runContentStreamMs = 0;
    resetMessageTracking();
    state = { ...state, tokensPerSecond: null, generating: true };
    refresh(ctx);
  });

  // Propagate saved response preferences (e.g. reasoningSummary: "none") to
  // in-process child sessions, where the parent-only `setup` extension is excluded.
  pi.on("before_provider_request", (event, ctx) => {
    if (!isBoundChildSessionManager(ctx.sessionManager)) return;
    return applyResponsePreferencesToPayload(
      event.payload,
      ctx.model,
      loadSetupConfig().response,
      ctx.modelRegistry,
    );
  });

  pi.on("before_agent_start", (event, ctx) => {
    staleVerification.reset();
    thrashSensor.reset();
    evalMetrics.reset();
    currentTurnIndex = 0;
    observedTurnMsEma = null;
    resourceMeter.resetPromptPacing();
    workspaceMutationProbe?.reset();
    workspaceMutationProbe = undefined;
    if (
      event.systemPromptOptions &&
      !event.systemPromptOptions.customPrompt &&
      event.systemPromptOptions.forceSystemPrompt === undefined
    ) {
      externalDeadline ??= resolveExternalDeadline();
      // Compact Pi's verbose built-in SDK docs section for BOTH parent and child sessions
      // (saves ~330 tokens/turn on every ordinary repo while preserving exact docs discovery path).
      if (
        event.systemPromptOptions.sections &&
        event.systemPromptOptions.sections.docs === undefined
      ) {
        const pkgDir = getPackageDir();
        event.systemPromptOptions.sections.docs = `For Pi/SDK tasks, read README.md and docs/ under ${pkgDir}.`;
      }
      if (
        isBoundChildSessionManager(ctx.sessionManager) &&
        Array.isArray(event.systemPromptOptions.skills)
      ) {
        const triggerPrompt =
          "prompt" in event && typeof event.prompt === "string"
            ? event.prompt
            : undefined;
        event.systemPromptOptions.skills = filterHeadlessChildPromptSkills(
          event.systemPromptOptions.skills,
          { cwd: ctx.cwd, prompt: triggerPrompt },
        );
      }
      // Omit OpenPI's bundled orchestration skills (`workflows`, `subagents`) when
      // their backing tools (`workflow`, `agent`) are inactive so Turn 1 stays lean
      // and models do not spend turns reading an unusable skill.
      const selectedToolsForSkills = event.systemPromptOptions.selectedTools;
      if (
        OPENPI_BUNDLED_SKILLS_ROOT &&
        Array.isArray(selectedToolsForSkills) &&
        Array.isArray(event.systemPromptOptions.skills) &&
        event.systemPromptOptions.skills.length > 0
      ) {
        const omitWorkflowsSkill = !selectedToolsForSkills.includes("workflow");
        const omitSubagentsSkill = !selectedToolsForSkills.includes("agent");
        if (omitWorkflowsSkill || omitSubagentsSkill) {
          const omittedSkillPaths = new Map<string, string>();
          if (omitWorkflowsSkill) {
            omittedSkillPaths.set(
              "workflows",
              path.join(OPENPI_BUNDLED_SKILLS_ROOT, "workflows", "SKILL.md"),
            );
          }
          if (omitSubagentsSkill) {
            omittedSkillPaths.set(
              "subagents",
              path.join(OPENPI_BUNDLED_SKILLS_ROOT, "subagents", "SKILL.md"),
            );
          }
          event.systemPromptOptions.skills =
            event.systemPromptOptions.skills.filter((skill) => {
              const targetPath = omittedSkillPaths.get(skill.name);
              if (!targetPath || !skill.filePath) return true;
              try {
                return fs.realpathSync.native(skill.filePath) !== targetPath;
              } catch {
                return true;
              }
            });
        }
      }
      // Compact pure OpenPI bundled skills into a single root-anchored directory
      // (saves ~150 tokens/turn while falling back to native Pi XML if any third-party/project skill is present).
      const hasSkillReader =
        !Array.isArray(selectedToolsForSkills) ||
        selectedToolsForSkills.includes("read") ||
        selectedToolsForSkills.includes("bash") ||
        selectedToolsForSkills.includes("codemode");
      const hasSourceReadAuthority =
        !Array.isArray(selectedToolsForSkills) ||
        selectedToolsForSkills.includes("read") ||
        selectedToolsForSkills.includes("codemode");
      const isHeadlessWithAgent =
        (ctx?.mode === "print" || ctx?.mode === "json") &&
        (!Array.isArray(selectedToolsForSkills) ||
          selectedToolsForSkills.includes("agent"));
      if (
        hasSkillReader &&
        event.systemPromptOptions.sections &&
        event.systemPromptOptions.sections.skills === undefined &&
        Array.isArray(event.systemPromptOptions.skills) &&
        event.systemPromptOptions.skills.length > 0
      ) {
        const compactSkills = buildCompactBundledSkillsSection(
          event.systemPromptOptions.skills,
        );
        if (compactSkills) {
          event.systemPromptOptions.skills = [];
          event.systemPromptOptions.sections.skills = compactSkills;
        }
      }
      if (
        isHeadlessWithAgent &&
        Array.isArray(event.systemPromptOptions.promptGuidelines)
      ) {
        const headlessGuideline =
          'Headless mode: background agent spawns do not outlive your final answer; pass wait: true on agent({ op: "spawn", prompt: "...", wait: true }) to wait inline.';
        if (
          !event.systemPromptOptions.promptGuidelines.includes(
            headlessGuideline,
          )
        ) {
          event.systemPromptOptions.promptGuidelines.push(headlessGuideline);
        }
      }
      // Only legacy Pi needs soft-split. Acceptance guidance is independent
      // of how Pi presents Code Mode.
      if (Array.isArray(selectedToolsForSkills)) {
        const isChildSession = isBoundChildSessionManager(ctx?.sessionManager);
        const allTools =
          typeof pi.getAllTools === "function" ? pi.getAllTools() : undefined;
        if (
          event.systemPromptOptions.sections &&
          event.systemPromptOptions.sections.tools === undefined &&
          event.systemPromptOptions.sections.codemode === undefined &&
          event.systemPromptOptions.sections.codemode_tools === undefined &&
          event.systemPromptOptions.toolSnippets &&
          typeof event.systemPromptOptions.toolSnippets === "object"
        ) {
          const codemodeMode =
            typeof pi.getSettings === "function"
              ? (
                  pi.getSettings() as
                    | { codemode?: { mode?: unknown } }
                    | undefined
                )?.codemode?.mode
              : undefined;
          const plan = buildSoftSplitCodemodePlan({
            selectedTools: selectedToolsForSkills,
            toolSnippets: event.systemPromptOptions.toolSnippets,
            allTools,
            codemodeMode,
            isChildSession,
          });
          if (plan) {
            for (const name of plan.omittedSnippetTools) {
              // Explicit empty-string override survives Pi's next-turn snippet merge
              // (`{ ...baseSnippets, ...overrides }`) so `<tools>` stays KV-cache frozen.
              event.systemPromptOptions.toolSnippets[name] = "";
              if (
                event.systemPromptOptions.toolGuidelines &&
                typeof event.systemPromptOptions.toolGuidelines === "object"
              ) {
                event.systemPromptOptions.toolGuidelines[name] = [];
              }
            }
            event.systemPromptOptions.sections.codemode_tools =
              plan.codemodeToolsSection;
          }
        }
        if (
          Array.isArray(event.systemPromptOptions.promptGuidelines) &&
          shouldSuggestIndependentAcceptanceChecks({
            selectedTools: selectedToolsForSkills,
            allTools,
            isChildSession,
          }) &&
          !event.systemPromptOptions.promptGuidelines.includes(
            INDEPENDENT_ACCEPTANCE_CHECK_GUIDELINE,
          )
        ) {
          event.systemPromptOptions.promptGuidelines.push(
            INDEPENDENT_ACCEPTANCE_CHECK_GUIDELINE,
          );
        }
      }
      // Wave X.3 / AD-1 / AG-1: Freeze a compact depth-2 workspace map once per trusted session
      // (only pre-warming prompt-referenced code outlines when the session holds read authority)
      // while remaining 100% KV-cache safe across turns 2..N.
      const isProjectTrusted =
        typeof ctx?.isProjectTrusted === "function"
          ? ctx.isProjectTrusted() === true
          : false;
      if (
        isProjectTrusted &&
        ctx?.cwd &&
        event.systemPromptOptions.sections &&
        event.systemPromptOptions.sections.workspace_map === undefined
      ) {
        if (!frozenWorkspaceMap || frozenWorkspaceMap.cwd !== ctx.cwd) {
          const turn0Prompt =
            hasSourceReadAuthority &&
            "prompt" in event &&
            typeof event.prompt === "string"
              ? event.prompt
              : undefined;
          frozenWorkspaceMap = {
            cwd: ctx.cwd,
            value: buildWorkspaceMap(ctx.cwd, {
              includeEnvSummary: true,
              ...(turn0Prompt ? { prompt: turn0Prompt, maxChars: 2_200 } : {}),
            }),
          };
        }
        if (frozenWorkspaceMap.value) {
          event.systemPromptOptions.sections.workspace_map =
            frozenWorkspaceMap.value;
        }
      }
    }
    const selectedTools = event.systemPromptOptions.selectedTools ?? [];
    cacheIdentity = {
      provider: ctx.model?.provider ?? "",
      modelId: ctx.model?.id ?? "no-model",
      thinking: ctx.model?.reasoning ? pi.getThinkingLevel() : "off",
      toolSurfaceFingerprint: fingerprintCacheSurface(selectedTools),
      systemPromptFingerprint: fingerprintCacheSurface(event.systemPrompt),
    };
    const message = coherence.boundary(ctx);
    if (message) return { message };
  });

  pi.on("turn_start", (event, ctx) => {
    coherence.clearCalls();
    coherence.active(ctx);
    turnStartedAtMono = performance.now();
    currentTurnIndex =
      typeof event.turnIndex === "number"
        ? event.turnIndex
        : currentTurnIndex + 1;
    pendingShellCommands.clear();
    pendingShellStartWallMs.clear();
    pendingShellStartMutationSeq.clear();
    activeNestedShellByRoot.clear();
    turn0NestedTimeoutsByRoot.clear();
    turn0NestedVerifStateByRoot.clear();
    inFlightMutatingShellCallIds.clear();
    overlappingShellCallIds.clear();
    turnCallAncestry.clear();
    turn0ShellObservations.clear();
    turn0FailedEdits.clear();
    turn0NestedFailedEditsByRoot.clear();
    turn0NestedVerificationsByRoot.clear();
    turn0NestedShellEnvByRoot.clear();
    turn0NestedNonZeroShellByRoot.clear();
    turn0NestedShellEnvProbeCountByRoot.clear();
    pendingEditPaths.clear();
    turnEditBaselines.clear();
    turnEditCountByPath.clear();
    turn0LatestMutationByPath.clear();
    if (
      typeof ctx.getSystemPrompt !== "function" ||
      typeof pi.getActiveTools !== "function"
    ) {
      return;
    }
    const activeTools = pi.getActiveTools();
    const piCodemodeMode =
      typeof pi.getSettings === "function"
        ? (pi.getSettings() as { codemode?: { mode?: unknown } } | undefined)
            ?.codemode?.mode
        : undefined;
    const codemodePresentation = activeTools.includes("codemode")
      ? piCodemodeMode === "only"
        ? "codemode:only"
        : "codemode:on"
      : undefined;
    cacheIdentity = {
      provider: ctx.model?.provider ?? "",
      modelId: ctx.model?.id ?? "no-model",
      thinking: ctx.model?.reasoning ? pi.getThinkingLevel() : "off",
      toolSurfaceFingerprint: fingerprintCacheSurface(
        codemodePresentation
          ? [...activeTools, codemodePresentation]
          : activeTools,
      ),
      systemPromptFingerprint: fingerprintCacheSurface(ctx.getSystemPrompt()),
    };
  });

  pi.on("message_start", (event) => {
    if (event.message.role === "assistant") resetMessageTracking();
  });

  pi.on("message_update", (event) => {
    if (event.message.role !== "assistant") return;

    const streamEvent = event.assistantMessageEvent;
    if (streamEvent.type === "toolcall_delta") {
      sawToolCall = true;
      return;
    }
    if (
      streamEvent.type !== "text_delta" &&
      streamEvent.type !== "thinking_delta"
    )
      return;
    if (!streamEvent.delta) return;

    const now = Date.now();
    if (contentStreamStart === null) {
      contentStreamStart = now;
      firstContentDeltaCharacters = streamEvent.delta.length;
    }
    lastContentDeltaAt = now;
    contentCharacters += streamEvent.delta.length;
    contentDeltaCount += 1;

    const elapsedMs = now - contentStreamStart;
    const streamedCharacters = contentCharacters - firstContentDeltaCharacters;
    if (
      contentDeltaCount < 2 ||
      elapsedMs <= 0 ||
      streamedCharacters <= 0 ||
      now - lastLiveUpdate < LIVE_UPDATE_INTERVAL_MS
    ) {
      return;
    }
    lastLiveUpdate = now;

    state = {
      ...state,
      tokensPerSecond:
        estimateContentTokens(streamedCharacters) / (elapsedMs / 1000),
    };
    publish();
  });

  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "assistant") return;

    sawToolCall ||= event.message.content.some(
      (block) => block.type === "toolCall",
    );

    if (contentStreamStart !== null && contentCharacters > 0) {
      const streamEnd = lastContentDeltaAt ?? contentStreamStart;
      const streamMs = streamEnd - contentStreamStart;
      const estimatedFirstDeltaTokens = estimateContentTokens(
        firstContentDeltaCharacters,
      );
      // Measure tokens received after the first content event over the interval
      // from the first event to the last. This avoids counting an initial chunk
      // as if it were generated instantaneously at t=0.
      const streamedTokens =
        !sawToolCall && event.message.usage.output > 0
          ? Math.max(0, event.message.usage.output - estimatedFirstDeltaTokens)
          : Math.max(
              0,
              estimateContentTokens(contentCharacters) -
                estimatedFirstDeltaTokens,
            );

      // A single event or a sub-50ms burst has no useful observable cadence.
      if (contentDeltaCount >= 2 && streamMs >= 50 && streamedTokens > 0) {
        runContentTokens += streamedTokens;
        runContentStreamMs += streamMs;
        state = {
          ...state,
          tokensPerSecond: runContentTokens / (runContentStreamMs / 1000),
        };
      }
    }

    resetMessageTracking();
    refresh(ctx);
  });

  pi.on("tool_call", (event, ctx) => {
    const parentAnc = event.parentToolCallId
      ? turnCallAncestry.get(event.parentToolCallId)
      : undefined;
    const rootToolCallId =
      parentAnc?.rootToolCallId ?? event.parentToolCallId ?? event.toolCallId;
    const underAgent =
      parentAnc !== undefined
        ? parentAnc.underAgent || parentAnc.toolName === "agent"
        : false;
    turnCallAncestry.set(event.toolCallId, {
      toolName: event.toolName,
      rootToolCallId,
      underAgent,
    });
    // Descendants of `agent` (e.g. `agent.trial` executing bash in an ephemeral checkout)
    // must never be attributed to the parent workspace.
    if (underAgent) return undefined;
    coherence.onToolCall(event, ctx);

    staleVerification.observeToolCall(event);
    thrashSensor.observeToolCall(event, ctx?.cwd);
    if (
      (event.toolName === "bash" || event.toolName === "powershell") &&
      event.input &&
      typeof event.input === "object" &&
      typeof (event.input as { command?: unknown }).command === "string"
    ) {
      const cmd = (event.input as { command: string }).command;
      pendingShellCommands.set(event.toolCallId, cmd);
      pendingShellStartWallMs.set(event.toolCallId, Date.now());
      pendingShellStartMutationSeq.set(
        event.toolCallId,
        staleVerification.getDeliverySnapshot().workspaceMutationCount,
      );
      if (event.parentToolCallId !== undefined) {
        let active = activeNestedShellByRoot.get(rootToolCallId);
        if (!active) {
          active = new Map();
          activeNestedShellByRoot.set(rootToolCallId, active);
        }
        active.set(event.toolCallId, cmd);
      }
      if (
        ctx?.cwd &&
        !isBoundChildSessionManager(ctx.sessionManager) &&
        typeof ctx.isProjectTrusted === "function" &&
        ctx.isProjectTrusted() === true
      ) {
        const probeMod = getWorkspaceMutationProbeModule();
        if (probeMod.shellCommandMayMutate(cmd, event.toolName)) {
          if (inFlightMutatingShellCallIds.size > 0) {
            for (const activeId of inFlightMutatingShellCallIds) {
              overlappingShellCallIds.add(activeId);
            }
            overlappingShellCallIds.add(event.toolCallId);
          }
          inFlightMutatingShellCallIds.add(event.toolCallId);
          workspaceMutationProbe ??= probeMod.createWorkspaceMutationProbe();
          workspaceMutationProbe.ensureBaseline(ctx.cwd);
        }
      }
    } else if (
      (event.toolName === "edit" || event.toolName === "write") &&
      canSampleWorkspace() &&
      ctx?.cwd &&
      event.input &&
      typeof event.input === "object" &&
      typeof (event.input as { path?: unknown }).path === "string"
    ) {
      const rawPath = (event.input as { path: string }).path;
      const absPath = path.resolve(ctx.cwd, rawPath.replace(/^@+/u, ""));
      const state = turnEditBaselines.get(absPath);
      if (state?.pending) {
        turnEditBaselines.set(absPath, null);
        turn0LatestMutationByPath.delete(absPath);
      } else if (state) {
        state.pending = true;
      } else if (state === undefined) {
        let sampled: EditBaseline;
        try {
          if (isPathWithinWorkspace(absPath, ctx.cwd)) {
            const st = fs.statSync(absPath);
            if (st.isFile() && st.size <= 512 * 1024) {
              const raw = fs.readFileSync(absPath, "utf8");
              let lineCount = 1;
              for (let idx = 0; idx < raw.length; idx++) {
                if (raw.charCodeAt(idx) === 10) lineCount += 1;
              }
              // Keep syntax checking 100% lazy (operates purely on captured preRawContent
              // only if post-edit syntax fails), while sampling pre-edit module contracts
              // up front for JS/TS files so cross-file dependency changes remain accurate.
              const editDiag = getEditDiagnostics();
              sampled = {
                preRawContent: raw,
                preLineCount: lineCount,
                ...editDiag.samplePreEditModuleContract(
                  rawPath,
                  absPath,
                  raw,
                  ctx.cwd,
                ),
              };
            } else {
              sampled = { preSyntax: "unsupported", preLineCount: null };
            }
          } else {
            const relLex = path.relative(ctx.cwd, absPath);
            const looksNewInWorkspace =
              event.toolName === "write" &&
              relLex !== "" &&
              !relLex.startsWith("..") &&
              !path.isAbsolute(relLex) &&
              !fs.existsSync(absPath);
            sampled = {
              preSyntax: "unsupported",
              ...(looksNewInWorkspace ? { isNewFile: true } : {}),
              preLineCount: null,
            };
          }
        } catch {
          sampled = { preSyntax: "unsupported", preLineCount: null };
        }
        turnEditBaselines.set(absPath, { baseline: sampled, pending: true });
      }
      pendingEditPaths.set(event.toolCallId, {
        rawPath,
        absPath,
      });
    }
    return undefined;
  });

  pi.on("tool_result", (event, ctx) => {
    const anc = turnCallAncestry.get(event.toolCallId);
    const rootToolCallId =
      anc?.rootToolCallId ?? event.parentToolCallId ?? event.toolCallId;
    const isNested = event.parentToolCallId !== undefined;
    const shellCmd = pendingShellCommands.get(event.toolCallId);
    pendingShellCommands.delete(event.toolCallId);
    const shellStartWallMs = pendingShellStartWallMs.get(event.toolCallId);
    pendingShellStartWallMs.delete(event.toolCallId);
    const wasOverlappingShell = overlappingShellCallIds.delete(
      event.toolCallId,
    );
    inFlightMutatingShellCallIds.delete(event.toolCallId);
    const editPath = pendingEditPaths.get(event.toolCallId);
    pendingEditPaths.delete(event.toolCallId);
    if (editPath) {
      const state = turnEditBaselines.get(editPath.absPath);
      if (state) {
        state.pending = false;
        if (event.isError && !turn0LatestMutationByPath.has(editPath.absPath)) {
          turnEditBaselines.delete(editPath.absPath);
        }
      }
    }

    if (anc?.underAgent) return undefined;
    coherence.onToolResult(event, ctx);

    if (
      event.toolName === "read" &&
      !event.isError &&
      ctx?.cwd &&
      event.input &&
      typeof event.input === "object"
    ) {
      const inp = event.input as {
        path?: unknown;
        offset?: unknown;
        limit?: unknown;
      };
      if (typeof inp.path === "string") {
        const abs = path.resolve(ctx.cwd, inp.path.replace(/^@+/u, ""));
        const readTruncated =
          (
            event.details as
              | { truncation?: { truncated?: unknown } }
              | undefined
          )?.truncation?.truncated === true;
        if (inp.offset == null && inp.limit == null && !readTruncated) {
          // Both direct and nested full `tools.read({ path })` clear windowed-read drift state symmetrically.
          fileDriftByAbsPath.delete(abs);
        } else {
          const prev = fileDriftByAbsPath.get(abs) ?? {
            editsSinceFullRead: 0,
            cumulativeLineDelta: 0,
            hadWindowedRead: false,
          };
          fileDriftByAbsPath.set(abs, { ...prev, hadWindowedRead: true });
        }
      }
    } else if (
      (event.toolName === "edit" || event.toolName === "write") &&
      !event.isError &&
      editPath
    ) {
      const patchText = (event.details as { patch?: unknown } | undefined)
        ?.patch;
      const hunks = getEditDiagnostics().parseUnifiedPatchHunks(patchText);
      const callLineDelta =
        event.toolName === "edit"
          ? hunks.reduce((s, h) => s + (h.newCount - h.oldCount), 0)
          : 0;
      const prevDrift =
        event.toolName === "write"
          ? {
              editsSinceFullRead: 0,
              cumulativeLineDelta: 0,
              hadWindowedRead: false,
            }
          : (fileDriftByAbsPath.get(editPath.absPath) ?? {
              editsSinceFullRead: 0,
              cumulativeLineDelta: 0,
              hadWindowedRead: false,
            });
      const nextDrift =
        event.toolName === "write"
          ? {
              editsSinceFullRead: 0,
              cumulativeLineDelta: 0,
              hadWindowedRead: false,
            }
          : {
              editsSinceFullRead: prevDrift.editsSinceFullRead + 1,
              cumulativeLineDelta:
                prevDrift.cumulativeLineDelta + callLineDelta,
              hadWindowedRead: prevDrift.hadWindowedRead,
            };
      fileDriftByAbsPath.set(editPath.absPath, nextDrift);
      sessionMutatedAbsPaths.add(editPath.absPath);
      if (ctx?.cwd) {
        workspaceMutationProbe?.syncKnownPath(ctx.cwd, editPath.rawPath);
        const relNorm = path
          .relative(ctx.cwd, editPath.absPath)
          .split(path.sep)
          .join("/");
        if (relNorm && !relNorm.startsWith("..") && !path.isAbsolute(relNorm)) {
          if (event.toolName === "write") {
            const writtenContent = (
              event.input as { content?: unknown } | undefined
            )?.content;
            if (typeof writtenContent === "string") {
              const lineCount = Math.max(1, writtenContent.split("\n").length);
              if (
                sessionEditedRangesByRelPath.has(relNorm) ||
                sessionEditedRangesByRelPath.size < 64
              ) {
                sessionEditedRangesByRelPath.set(relNorm, [[1, lineCount]]);
              }
            } else {
              sessionEditedRangesByRelPath.delete(relNorm);
            }
          } else if (hunks.length > 0) {
            const editDiagMod = getEditDiagnostics();
            const changedSpans =
              editDiagMod.parseUnifiedPatchChangedLineSpans(patchText);
            const fallbackSpans: Array<[number, number]> =
              changedSpans.length > 0
                ? changedSpans
                : hunks.map((h) => [
                    Math.max(1, h.newStart),
                    Math.max(1, h.newStart + Math.max(0, h.newCount - 1)),
                  ]);
            const existing = sessionEditedRangesByRelPath.get(relNorm) ?? [];
            const nextRanges = editDiagMod.rebaseEditedLineRanges(
              existing,
              hunks,
              fallbackSpans,
              16,
            );
            if (
              nextRanges.length > 0 &&
              (sessionEditedRangesByRelPath.has(relNorm) ||
                sessionEditedRangesByRelPath.size < 64)
            ) {
              sessionEditedRangesByRelPath.set(relNorm, nextRanges);
            }
          }
        }
      }
      if (isNested) {
        const nestedVerif = getOrCreateNestedVerifState(rootToolCallId);
        nestedVerif.dirtyAfterLastPass = true;
        nestedVerif.passedScopes.clear();
      }
      const nextTurnCount =
        (turnEditCountByPath.get(editPath.absPath) ?? 0) + 1;
      turnEditCountByPath.set(editPath.absPath, nextTurnCount);
      const baseline = turnEditBaselines.get(editPath.absPath)?.baseline;
      if (ctx?.cwd) {
        const relMut = path
          .relative(ctx.cwd, editPath.absPath)
          .split(path.sep)
          .join("/");
        if (relMut && !relMut.startsWith("..") && !path.isAbsolute(relMut)) {
          if (baseline?.isNewFile === true) {
            staleVerification.observeSessionCreatedScratchFile(relMut, ctx.cwd);
          }
          staleVerification.observeSessionDeliverable(relMut, {
            created: baseline?.isNewFile === true,
            cwd: ctx.cwd,
          });
        }
      }
      if (baseline) {
        turn0LatestMutationByPath.set(editPath.absPath, {
          toolCallId: event.toolCallId,
          ownerToolCallId: rootToolCallId,
          fromNested: isNested,
          toolName: event.toolName,
          rawPath: editPath.rawPath,
          absPath: editPath.absPath,
          ...baseline,
          turnEditCountOnFile: nextTurnCount,
          runEditCountSinceFullRead: nextDrift.editsSinceFullRead,
          cumulativeLineDeltaSinceRead: nextDrift.cumulativeLineDelta,
          hadWindowedRead: nextDrift.hadWindowedRead,
          lastCallLineDelta: callLineDelta,
          hunks,
        });
      }
      // A later successful edit/write on the same path recovers any earlier failed nested edit
      // (e.g. try { tools.edit } catch { tools.edit fallback }) across roots in this turn.
      for (const nestedFailed of turn0NestedFailedEditsByRoot.values()) {
        nestedFailed.delete(editPath.absPath);
      }
    } else if (
      (event.toolName === "edit" || event.toolName === "write") &&
      event.isError &&
      isNested
    ) {
      getOrCreateNestedVerifState(rootToolCallId).hasMutationError = true;
    } else if (event.toolName === "agent" && !event.isError && ctx?.cwd) {
      const details = event.details as
        | {
            op?: unknown;
            applied?: unknown;
            dryRun?: unknown;
            target?: unknown;
            repoRoot?: unknown;
            touchedPaths?: unknown;
          }
        | undefined;
      if (
        details?.op === "apply" &&
        details.applied === true &&
        details.dryRun !== true &&
        (details.target === undefined || details.target === "parent") &&
        Array.isArray(details.touchedPaths)
      ) {
        const baseDir =
          typeof details.repoRoot === "string" && details.repoRoot
            ? details.repoRoot
            : ctx.cwd;
        for (const tp of details.touchedPaths) {
          if (typeof tp === "string") {
            const abs = path.resolve(baseDir, tp);
            fileDriftByAbsPath.delete(abs);
            sessionMutatedAbsPaths.add(abs);
            const relNorm = path
              .relative(ctx.cwd, abs)
              .split(path.sep)
              .join("/");
            if (relNorm && !relNorm.startsWith("..")) {
              sessionEditedRangesByRelPath.delete(relNorm);
              staleVerification.observeSessionDeliverable(relNorm, {
                created: false,
                cwd: ctx.cwd,
              });
            }
            coherence.observeChangedPath(ctx, abs);
            workspaceMutationProbe?.syncKnownPath(ctx.cwd, abs);
          }
        }
      }
    }

    let verificationEvidence: VerificationEvidence | undefined;
    let verificationNotice: string | undefined;
    if (
      (event.toolName === "bash" || event.toolName === "powershell") &&
      shellCmd
    ) {
      const verifClass = classifyVerificationCommand(shellCmd);
      if (verifClass.isVerification) {
        const scopeKey = `${ctx.cwd ?? ""}::${getContextFolding().normalizeCommandKey(shellCmd, event.toolName) ?? shellCmd.trim()}`;
        verificationEvidence = analyzeVerificationExecution({
          command: shellCmd,
          scopeKey,
          isError: Boolean(event.isError),
          exitCode: extractShellExitCode(event),
          rawOutput: extractToolOutputText(event),
          exitCodeReliable: verifClass.exitCodeReliable,
        });
        verificationNotice = verificationDelta.observe(verificationEvidence);
        if (isNested) {
          if (verificationNotice) {
            let byScope = turn0NestedVerificationsByRoot.get(rootToolCallId);
            if (!byScope) {
              byScope = new Map<string, string>();
              turn0NestedVerificationsByRoot.set(rootToolCallId, byScope);
            }
            byScope.set(scopeKey, verificationNotice);
          } else if (verificationEvidence.outcome === "passed") {
            // A clean same-scope pass within the same codemode script clears any stale earlier warning!
            turn0NestedVerificationsByRoot
              .get(rootToolCallId)
              ?.delete(scopeKey);
          }
        }
      }
    }

    if (
      event.parentToolCallId === undefined &&
      !event.isError &&
      hasImageContentBlock(event.content)
    ) {
      staleVerification.observeImageInspection();
    }
    staleVerification.observeToolResult(event, verificationEvidence);
    let shellDiff:
      | ReturnType<
          ReturnType<
            typeof import("./workspace-mutation-probe.ts")["createWorkspaceMutationProbe"]
          >["diffAndAdvance"]
        >
      | undefined;
    let passedPureVerification = false;
    let tailVerificationSegments: string[] = [];
    let hasTailVerification = false;
    let verificationCoversCompound = false;
    if (
      workspaceMutationProbe &&
      ctx?.cwd &&
      !isBoundChildSessionManager(ctx.sessionManager) &&
      typeof ctx.isProjectTrusted === "function" &&
      ctx.isProjectTrusted() === true &&
      (event.toolName === "bash" || event.toolName === "powershell") &&
      workspaceMutationProbe.hasBaselineFor(ctx.cwd)
    ) {
      const probeMod = getWorkspaceMutationProbeModule();
      if (probeMod.shellCommandMayMutate(shellCmd, event.toolName)) {
        shellDiff = workspaceMutationProbe.diffAndAdvance(ctx.cwd);
        tailVerificationSegments = probeMod.extractTailVerificationSegments(
          shellCmd,
          (seg) => classifyVerificationCommand(seg).isVerification,
          event.toolName,
        );
        hasTailVerification = tailVerificationSegments.length > 0;
        // Overlapping mutating shells share one rolling baseline, so never discard
        // observed diffs or grant compound verification credit across them.
        passedPureVerification =
          !wasOverlappingShell &&
          verificationEvidence?.outcome === "passed" &&
          !probeMod.isCompoundShellCommand(shellCmd);
        verificationCoversCompound =
          !wasOverlappingShell &&
          verificationEvidence?.outcome === "passed" &&
          hasTailVerification;
      }
    }
    const allShellMutatedPaths =
      shellDiff && !passedPureVerification
        ? [...shellDiff.changedPaths, ...shellDiff.deletedPaths]
        : [];
    const hasShellArtifacts =
      shellDiff !== undefined &&
      (shellDiff.artifactChangedPaths.length > 0 ||
        shellDiff.artifactDeletedPaths.length > 0);
    if ((allShellMutatedPaths.length > 0 || hasShellArtifacts) && ctx?.cwd) {
      for (const rel of allShellMutatedPaths) {
        coherence.observeChangedPath(ctx, rel);
        sessionMutatedAbsPaths.add(path.resolve(ctx.cwd, rel));
        sessionEditedRangesByRelPath.delete(rel);
      }
      if (
        allShellMutatedPaths.length > 0 &&
        isNested &&
        !verificationCoversCompound
      ) {
        const nestedVerif = getOrCreateNestedVerifState(rootToolCallId);
        nestedVerif.dirtyAfterLastPass = true;
        nestedVerif.passedScopes.clear();
      }
      if (allShellMutatedPaths.length > 0) {
        if (hasTailVerification && !wasOverlappingShell) {
          // Reconcile preceding compound edits BEFORE the tail verification result
          // (whether passed or failed) so thrash-sensor attributes the mutation first.
          thrashSensor.observeShellMutations(allShellMutatedPaths);
          thrashSensor.observeToolResult(event, verificationEvidence);
        } else {
          thrashSensor.observeToolResult(event, verificationEvidence);
          thrashSensor.observeShellMutations(allShellMutatedPaths);
        }
      } else {
        thrashSensor.observeToolResult(event, verificationEvidence);
      }
      staleVerification.observeShellWorkspaceMutations(
        allShellMutatedPaths.length > 0 ? shellDiff!.changedPaths : [],
        {
          createdPaths:
            allShellMutatedPaths.length > 0 ? shellDiff!.createdPaths : [],
          deletedPaths:
            allShellMutatedPaths.length > 0 ? shellDiff!.deletedPaths : [],
          artifactChangedPaths: shellDiff!.artifactChangedPaths,
          artifactDeletedPaths: shellDiff!.artifactDeletedPaths,
          cwd: ctx.cwd,
          withinPassingVerification: verificationCoversCompound,
          toolCallId: event.toolCallId,
          tailVerificationSegments,
        },
      );
    } else {
      thrashSensor.observeToolResult(event, verificationEvidence);
    }
    // Observe shell/codemode and failed-edit metadata read-only; never mutate tool_result directly
    // so structuredContent (e.g. codemode), TUI renderers/edit.js deduplication, and raw JSONL remain intact.
    if (
      event.toolName === "bash" ||
      event.toolName === "powershell" ||
      event.toolName === "codemode"
    ) {
      const exitCode = extractShellExitCode(event);
      let rescuedHeadBlock: string | undefined;
      let fullOutputPath = (
        event.details as { fullOutputPath?: string } | undefined
      )?.fullOutputPath;
      if (event.parentToolCallId === undefined) {
        const trunc = (
          event.details as
            | {
                truncation?: {
                  truncated?: boolean;
                  totalLines?: number;
                  outputLines?: number;
                  lastLinePartial?: boolean;
                };
                fullOutputPath?: string;
              }
            | undefined
        )?.truncation;
        const structured = event.structuredContent as
          | { output?: unknown; truncated?: unknown }
          | undefined;
        let fromTextFallback = false;
        if (!fullOutputPath && event.isError && event.toolName === "bash") {
          const rawErr = extractToolOutputText(event);
          const m = rawErr ? /\bFull output:\s+(\S+)/u.exec(rawErr) : null;
          if (m?.[1]) {
            fullOutputPath = m[1];
            fromTextFallback = true;
          }
        }
        if (
          trunc?.truncated === true &&
          typeof structured?.output === "string" &&
          structured.output.length > 0
        ) {
          rescuedHeadBlock =
            getOutputProjection().rescueTruncatedShellHead({
              fullOutput: structured.output,
              fullTruncated: Boolean(structured.truncated),
              totalLines: trunc.totalLines,
              outputLines: trunc.outputLines,
              lastLinePartial: trunc.lastLinePartial,
              isError: Boolean(event.isError),
              fullOutputPath,
            }) ?? undefined;
        } else if (
          fullOutputPath &&
          (trunc?.truncated === true ||
            Boolean(event.isError) ||
            event.toolName === "codemode")
        ) {
          // Unified trusted-boundary read for Pi's offloaded `/tmp/pi-bash-*`
          // or codemode truncation files: enforce tmpdir containment, O_NOFOLLOW,
          // fstatSync identity, and UTF-8 safe decoding.
          // For `codemode`, Pi uses middle truncation (`head…N tokens truncated…tail`),
          // so seek directly to the omitted middle window instead of re-reading visible head lines.
          try {
            const tmpReal = fs.realpathSync.native(os.tmpdir());
            const candReal = fs.realpathSync.native(fullOutputPath);
            const inTmpDir = candReal.startsWith(`${tmpReal}${path.sep}`);
            const base = path.basename(candReal);
            const allowedName = fromTextFallback
              ? base.startsWith("pi-bash-")
              : base.startsWith("pi-") || base.startsWith("openpi-");
            if (inTmpDir && allowedName) {
              const openFlags =
                fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
              const fd = fs.openSync(candReal, openFlags);
              try {
                const st = fs.fstatSync(fd);
                const freshForCall =
                  !fromTextFallback ||
                  shellStartWallMs === undefined ||
                  st.mtimeMs >= shellStartWallMs - 1_000;
                if (st.isFile() && st.size > 0 && freshForCall) {
                  if (event.toolName === "codemode") {
                    const midWin = computeCodemodeOmittedMiddleWindow(
                      Array.isArray(event.content) ? event.content : [],
                      st.size,
                    );
                    if (midWin && midWin.lengthBytes > 0) {
                      const buf = Buffer.allocUnsafe(midWin.lengthBytes);
                      const bytesRead = fs.readSync(
                        fd,
                        buf,
                        0,
                        midWin.lengthBytes,
                        midWin.offsetBytes,
                      );
                      if (bytesRead > 0) {
                        const decoder = new StringDecoder("utf8");
                        let midText =
                          midWin.offsetBytes + bytesRead < st.size
                            ? decoder.write(buf.subarray(0, bytesRead))
                            : decoder.end(buf.subarray(0, bytesRead));
                        let lineStart = midWin.startLineOffset;
                        if (!midWin.headEndedWithNewline) {
                          const firstNl = midText.indexOf("\n");
                          if (firstNl >= 0) {
                            midText = midText.slice(firstNl + 1);
                            lineStart += 1;
                          }
                        }
                        rescuedHeadBlock =
                          getOutputProjection().rescueMiddleTruncatedOutput({
                            omittedMiddle: midText,
                            startLineOffset: lineStart,
                            fullOutputPath: candReal,
                          }) ?? undefined;
                      }
                    }
                  } else {
                    const maxRead = Math.min(st.size, 65_536);
                    const buf = Buffer.allocUnsafe(maxRead);
                    const bytesRead = fs.readSync(fd, buf, 0, maxRead, 0);
                    if (bytesRead > 0) {
                      const decoder = new StringDecoder("utf8");
                      const headText =
                        st.size > bytesRead
                          ? decoder.write(buf.subarray(0, bytesRead))
                          : decoder.end(buf.subarray(0, bytesRead));
                      rescuedHeadBlock =
                        getOutputProjection().rescueTruncatedShellHead({
                          fullOutput: headText,
                          fullTruncated: true,
                          totalLines: trunc?.totalLines,
                          outputLines: trunc?.outputLines,
                          lastLinePartial: trunc?.lastLinePartial,
                          isError: Boolean(event.isError),
                          fullOutputPath: candReal,
                        }) ?? undefined;
                    }
                  }
                }
              } finally {
                fs.closeSync(fd);
              }
            }
          } catch {
            // Best-effort read of temporary offloaded output.
          }
        }
        if (event.toolName === "codemode") {
          const unfinished = activeNestedShellByRoot.get(event.toolCallId);
          activeNestedShellByRoot.delete(event.toolCallId);
          if (unfinished && unfinished.size > 0 && event.isError) {
            const rawCm = extractToolOutputText(event) ?? "";
            if (/timed out/iu.test(rawCm)) {
              let byScope = turn0NestedTimeoutsByRoot.get(event.toolCallId);
              if (!byScope) {
                byScope = new Map();
                turn0NestedTimeoutsByRoot.set(event.toolCallId, byScope);
              }
              for (const [childId, unfinishedCmd] of unfinished) {
                const compactCmd = unfinishedCmd
                  .replace(/\s+/gu, " ")
                  .trim()
                  .slice(0, 100);
                byScope.set(
                  childId,
                  `[nested shell fact] outer codemode timed out while running: \`${compactCmd}\``,
                );
              }
            }
          }
        }
        let evalDeltaNotice: string | undefined;
        const startMutationSeq = pendingShellStartMutationSeq.get(
          event.toolCallId,
        );
        pendingShellStartMutationSeq.delete(event.toolCallId);
        if (
          (event.toolName === "bash" || event.toolName === "powershell") &&
          shellCmd &&
          getWorkspaceMutationProbeModule().shellCommandMayMutate(
            shellCmd,
            event.toolName,
          )
        ) {
          const endMutationSeq =
            staleVerification.getDeliverySnapshot().workspaceMutationCount;
          const hadOverlappingMutation =
            startMutationSeq !== undefined &&
            endMutationSeq !== startMutationSeq;
          if (!hadOverlappingMutation) {
            const scopeKey =
              getContextFolding().normalizeCommandKey(
                shellCmd,
                event.toolName,
              ) ?? shellCmd.trim();
            const evalRes = evalMetrics.observe({
              scopeKey,
              command: shellCmd,
              turnIndex: currentTurnIndex,
              mutationSeq: startMutationSeq ?? endMutationSeq,
              isError: Boolean(event.isError),
              exitCode,
              rawOutput: extractToolOutputText(event) ?? "",
            });
            evalDeltaNotice = evalRes.notice;
            thrashSensor.observeEvaluationStagnation({
              scopeKey,
              command: shellCmd,
              stagnantPostEditRuns: evalRes.stagnantPostEditRuns,
              comparable: evalRes.comparable,
            });
          }
        }
        let shellFailureNotice: string | undefined;
        if (
          ctx?.cwd &&
          (event.toolName === "bash" || event.toolName === "powershell") &&
          (Boolean(event.isError) || (exitCode !== undefined && exitCode !== 0))
        ) {
          const envDiag = getOutputProjection().diagnoseShellFailureEnvironment(
            {
              cwd: ctx.cwd,
              exitCode,
              isError: Boolean(event.isError),
              rawOutput: extractToolOutputText(event) ?? "",
              mutatedAbsPaths: sessionMutatedAbsPaths,
              alreadyEmittedManifestFacts: emittedShellManifestFacts,
              sessionEditedRangesByRelPath,
            },
          );
          if (envDiag.emittedManifestFacts) {
            emittedShellManifestFacts = true;
          }
          shellFailureNotice = envDiag.notice;
        }
        const combinedNotice = [
          verificationNotice,
          evalDeltaNotice,
          shellFailureNotice,
        ]
          .filter(Boolean)
          .join("\n");
        const nestedVerifState =
          event.toolName === "codemode"
            ? turn0NestedVerifStateByRoot.get(event.toolCallId)
            : undefined;
        const effectiveVerificationOutcome =
          verificationEvidence?.outcome ??
          (event.toolName === "codemode" && nestedVerifState
            ? !event.isError &&
              nestedVerifState.passedScopes.size > 0 &&
              nestedVerifState.failedScopes.size === 0 &&
              !nestedVerifState.hasMutationError &&
              !nestedVerifState.dirtyAfterLastPass &&
              (turn0NestedNonZeroShellByRoot.get(event.toolCallId)?.size ??
                0) === 0 &&
              (turn0NestedTimeoutsByRoot.get(event.toolCallId)?.size ?? 0) === 0
              ? ("passed" as const)
              : nestedVerifState.failedScopes.size > 0 ||
                  nestedVerifState.hasMutationError
                ? ("failed" as const)
                : undefined
            : undefined);
        turn0ShellObservations.set(event.toolCallId, {
          isError: Boolean(event.isError),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(rescuedHeadBlock ? { rescuedHeadBlock } : {}),
          ...(fullOutputPath ? { fullOutputPath } : {}),
          ...(combinedNotice ? { verificationNotice: combinedNotice } : {}),
          ...(effectiveVerificationOutcome
            ? { verificationOutcome: effectiveVerificationOutcome }
            : {}),
        });
      } else if (
        ctx?.cwd &&
        (event.toolName === "bash" || event.toolName === "powershell")
      ) {
        activeNestedShellByRoot.get(rootToolCallId)?.delete(event.toolCallId);
        const startMutationSeq = pendingShellStartMutationSeq.get(
          event.toolCallId,
        );
        pendingShellStartMutationSeq.delete(event.toolCallId);
        const shellScopeKey =
          (shellCmd
            ? getContextFolding().normalizeCommandKey(shellCmd, event.toolName)
            : null) ??
          shellCmd?.trim() ??
          event.toolCallId;
        const nestedVerif = getOrCreateNestedVerifState(rootToolCallId);
        if (verificationEvidence) {
          if (
            verificationEvidence.outcome === "passed" &&
            !event.isError &&
            (exitCode === undefined || exitCode === 0)
          ) {
            nestedVerif.failedScopes.delete(shellScopeKey);
            nestedVerif.passedScopes.add(shellScopeKey);
            nestedVerif.dirtyAfterLastPass = false;
          } else {
            nestedVerif.passedScopes.delete(shellScopeKey);
            nestedVerif.failedScopes.add(shellScopeKey);
          }
        } else if (!event.isError && exitCode === 0) {
          nestedVerif.failedScopes.delete(shellScopeKey);
        } else if (
          event.isError ||
          (exitCode !== undefined &&
            exitCode !== 0 &&
            !isBenignBooleanProbeExit1(
              shellCmd,
              event.toolName,
              exitCode,
              extractToolOutputText(event) ?? "",
            ))
        ) {
          nestedVerif.failedScopes.add(shellScopeKey);
        }
        if (
          shellCmd &&
          getWorkspaceMutationProbeModule().shellCommandMayMutate(
            shellCmd,
            event.toolName,
          )
        ) {
          const endMutationSeq =
            staleVerification.getDeliverySnapshot().workspaceMutationCount;
          const hadOverlappingMutation =
            startMutationSeq !== undefined &&
            endMutationSeq !== startMutationSeq;
          if (!hadOverlappingMutation) {
            const evalRes = evalMetrics.observe({
              scopeKey: shellScopeKey,
              command: shellCmd,
              turnIndex: currentTurnIndex,
              mutationSeq: startMutationSeq ?? endMutationSeq,
              isError: Boolean(event.isError),
              exitCode,
              rawOutput: extractToolOutputText(event) ?? "",
            });
            if (evalRes.notice) {
              let byScope = turn0NestedVerificationsByRoot.get(rootToolCallId);
              if (!byScope) {
                byScope = new Map();
                turn0NestedVerificationsByRoot.set(rootToolCallId, byScope);
              }
              byScope.set(`eval:${shellScopeKey}`, evalRes.notice);
            }
            thrashSensor.observeEvaluationStagnation({
              scopeKey: shellScopeKey,
              command: shellCmd,
              stagnantPostEditRuns: evalRes.stagnantPostEditRuns,
              comparable: evalRes.comparable,
            });
          }
        }
        if (!event.isError && exitCode === 0) {
          // Recovered retry inside the same codemode script clears earlier env & non-zero shell facts for this command.
          turn0NestedShellEnvByRoot.get(rootToolCallId)?.delete(shellScopeKey);
          turn0NestedNonZeroShellByRoot
            .get(rootToolCallId)
            ?.delete(shellScopeKey);
          turn0NestedTimeoutsByRoot.get(rootToolCallId)?.delete(shellScopeKey);
        } else if (
          event.isError ||
          (exitCode !== undefined && exitCode !== 0)
        ) {
          const rawOut = extractToolOutputText(event) ?? "";
          if (
            exitCode !== undefined &&
            exitCode !== 0 &&
            !isBenignBooleanProbeExit1(
              shellCmd,
              event.toolName,
              exitCode,
              rawOut,
            )
          ) {
            const firstDiagLine = rawOut
              .split("\n")
              .map((l) => l.trim())
              .find((l) => l.length > 0 && !l.startsWith("Command exited"));
            const compactCmd = (shellCmd ?? event.toolName)
              .replace(/\s+/gu, " ")
              .trim()
              .slice(0, 100);
            const summary = firstDiagLine
              ? ` — ${firstDiagLine.slice(0, 140)}`
              : "";
            let byScope = turn0NestedNonZeroShellByRoot.get(rootToolCallId);
            if (!byScope) {
              byScope = new Map();
              turn0NestedNonZeroShellByRoot.set(rootToolCallId, byScope);
            }
            byScope.set(
              shellScopeKey,
              `[nested shell fact] tools.${event.toolName} exited ${exitCode}: \`${compactCmd}\`${summary}`,
            );
          } else if (event.isError && exitCode === undefined) {
            const timeoutMatch = TERMINAL_BASH_TIMEOUT_RE.exec(rawOut);
            if (timeoutMatch) {
              const compactCmd = (shellCmd ?? event.toolName)
                .replace(/\s+/gu, " ")
                .trim()
                .slice(0, 100);
              let byScope = turn0NestedTimeoutsByRoot.get(rootToolCallId);
              if (!byScope) {
                byScope = new Map();
                turn0NestedTimeoutsByRoot.set(rootToolCallId, byScope);
              }
              byScope.set(
                shellScopeKey,
                `[nested shell fact] tools.${event.toolName} timed out after ${timeoutMatch[1]}s: \`${compactCmd}\``,
              );
            }
          }
          const probeCount =
            turn0NestedShellEnvProbeCountByRoot.get(rootToolCallId) ?? 0;
          if (probeCount < 4) {
            turn0NestedShellEnvProbeCountByRoot.set(
              rootToolCallId,
              probeCount + 1,
            );
            const envDiag =
              getOutputProjection().diagnoseShellFailureEnvironment({
                cwd: ctx.cwd,
                exitCode,
                isError: Boolean(event.isError),
                rawOutput: extractToolOutputText(event) ?? "",
                mutatedAbsPaths: sessionMutatedAbsPaths,
                alreadyEmittedManifestFacts: emittedShellManifestFacts,
                sessionEditedRangesByRelPath,
              });
            if (envDiag.notice) {
              let byScope = turn0NestedShellEnvByRoot.get(rootToolCallId);
              if (!byScope) {
                byScope = new Map();
                turn0NestedShellEnvByRoot.set(rootToolCallId, byScope);
              }
              byScope.set(shellScopeKey, {
                notice: envDiag.notice,
                usesManifestFacts: Boolean(envDiag.emittedManifestFacts),
              });
            }
          }
        }
      }
    } else if (event.toolName === "edit" && event.isError) {
      const errorText = Array.isArray(event.content)
        ? event.content
            .filter(
              (c): c is { type: "text"; text: string } =>
                c?.type === "text" && typeof c.text === "string",
            )
            .map((c) => c.text)
            .join("\n")
        : "";
      if (errorText && event.input && typeof event.input === "object") {
        const obs: Turn0EditFailureObservation = {
          input: event.input as Record<string, unknown>,
          errorText,
        };
        if (!isNested) {
          turn0FailedEdits.set(event.toolCallId, obs);
        } else if (ctx?.cwd) {
          const rawPath = (event.input as { path?: unknown }).path;
          const key =
            typeof rawPath === "string"
              ? path.resolve(ctx.cwd, rawPath.replace(/^@+/u, ""))
              : event.toolCallId;
          let byPath = turn0NestedFailedEditsByRoot.get(rootToolCallId);
          if (!byPath) {
            byPath = new Map<string, Turn0EditFailureObservation>();
            turn0NestedFailedEditsByRoot.set(rootToolCallId, byPath);
          }
          byPath.set(key, obs);
        }
      }
    } else if (
      event.parentToolCallId === undefined &&
      (event.toolName === "write" ||
        event.toolName === "edit" ||
        event.toolName === "agent") &&
      !event.isError &&
      turn0FailedEdits.size > 0
    ) {
      const overwrittenAbsPaths = new Set<string>();
      if (event.toolName === "write" || event.toolName === "edit") {
        const rawPath = (event.input as { path?: unknown } | undefined)?.path;
        if (typeof rawPath === "string") {
          overwrittenAbsPaths.add(
            path.resolve(ctx.cwd, rawPath.replace(/^@+/u, "")),
          );
        }
      } else if (event.toolName === "agent") {
        const details = event.details as
          | {
              op?: unknown;
              applied?: unknown;
              dryRun?: unknown;
              target?: unknown;
              repoRoot?: unknown;
              touchedPaths?: unknown;
            }
          | undefined;
        if (
          details?.op === "apply" &&
          details.applied === true &&
          details.dryRun !== true &&
          (details.target === undefined || details.target === "parent") &&
          Array.isArray(details.touchedPaths)
        ) {
          const baseDir =
            typeof details.repoRoot === "string" && details.repoRoot
              ? details.repoRoot
              : ctx.cwd;
          for (const tp of details.touchedPaths) {
            if (typeof tp === "string") {
              overwrittenAbsPaths.add(path.resolve(baseDir, tp));
            }
          }
        }
      }
      if (overwrittenAbsPaths.size > 0) {
        for (const [callId, failed] of turn0FailedEdits) {
          const targetPath =
            typeof failed.input.path === "string"
              ? path.resolve(ctx.cwd, failed.input.path.replace(/^@+/u, ""))
              : undefined;
          if (targetPath && overwrittenAbsPaths.has(targetPath)) {
            turn0FailedEdits.set(callId, {
              ...failed,
              overwrittenInSameTurn: true,
            });
          }
        }
      }
    }
    return undefined;
  });

  pi.on("turn_end", (event, ctx) => {
    coherence.active(ctx);
    syncSessionMetrics(ctx);
    refresh(ctx);
    // Failed/cancelled responses may carry placeholder zero usage. They do
    // not establish a cache observation or replace the last valid baseline.
    if (
      event.message?.role === "assistant" &&
      event.message.stopReason !== "error" &&
      event.message.stopReason !== "aborted" &&
      cacheIdentity
    ) {
      pi.events.emit(
        CACHE_DIAGNOSTICS_CHANNEL,
        cacheDiagnostics.observe({
          turnIndex: event.turnIndex,
          identity: cacheIdentity,
          usage: event.message.usage,
        }),
      );
    }

    if (
      event.outcome === "completed" &&
      Array.isArray(event.toolResults) &&
      event.toolResults.length > 0 &&
      Array.isArray(event.entries)
    ) {
      // Adjust baseline tokens for any context_edit drafts already emitted by earlier turn_end handlers (e.g. context_fold).
      const editedIds = new Set(
        event.entries.flatMap((entry) =>
          entry.type === "context_edit" ? [entry.targetId] : [],
        ),
      );
      let priorDraftSavedTokens = 0;
      if (Array.isArray(event.context?.contextEntries) && editedIds.size > 0) {
        for (const projected of event.context.contextEntries) {
          if (!editedIds.has(projected.sourceEntry.id)) continue;
          const sourceChars = JSON.stringify(projected.sourceEntry).length;
          const projectedChars = JSON.stringify(projected.messages).length;
          if (sourceChars > projectedChars) {
            priorDraftSavedTokens += Math.floor(
              (sourceChars - projectedChars) / CHARS_PER_ESTIMATED_TOKEN,
            );
          }
        }
      }
      const baselineContextTokens =
        state.contextTokens === null
          ? null
          : Math.max(0, state.contextTokens - priorDraftSavedTokens);

      const compactionSettings =
        typeof pi.getSettings === "function"
          ? (
              pi.getSettings() as
                | {
                    compaction?: {
                      enabled?: boolean;
                      reserveTokens?: number;
                      modelOverrides?: Record<
                        string,
                        { reserveTokens?: number }
                      >;
                    };
                  }
                | undefined
            )?.compaction
          : undefined;
      const modelKey = ctx.model
        ? `${ctx.model.provider}/${ctx.model.id}`
        : undefined;
      const effectiveReserveTokens =
        (modelKey
          ? compactionSettings?.modelOverrides?.[modelKey]?.reserveTokens
          : undefined) ??
        compactionSettings?.reserveTokens ??
        getContextFolding().DEFAULT_COMPACTION_RESERVE_TOKENS;
      const effectiveCompactionEnabled = compactionSettings?.enabled ?? true;

      const canReadWorkspaceFiles = canSampleWorkspace();

      if (
        event.message &&
        typeof event.message === "object" &&
        typeof (event.message as { model?: unknown }).model === "string"
      ) {
        lastObservedPhysicalModelId = (event.message as { model: string })
          .model;
      }
      const effectiveModel = resolveEffectiveRuntimeModel(
        ctx.model,
        ctx.modelRegistry,
        lastObservedPhysicalModelId,
      ) as
        | {
            api?: string;
            contextWindow?: number;
            cost?: { input?: number; cacheRead?: number; tiers?: unknown };
          }
        | undefined;
      const modelCost = effectiveModel?.cost;
      const cacheReadCostRatio =
        modelCost &&
        typeof modelCost.input === "number" &&
        modelCost.input > 0 &&
        typeof modelCost.cacheRead === "number" &&
        modelCost.cacheRead >= 0 &&
        modelCost.cacheRead < modelCost.input
          ? modelCost.cacheRead / modelCost.input
          : undefined;

      const turn0PostEditMutations = new Map<
        string,
        Turn0SuccessfulMutationObservation
      >();
      const turn0NestedNoticesByRoot = new Map<string, string[]>();
      const nestedBucketsByRoot = new Map<
        string,
        {
          nonZeroShell: string[];
          syntax: string[];
          failedEdit: string[];
          verification: string[];
          shellEnv: Array<{
            readonly notice: string;
            readonly usesManifestFacts: boolean;
          }>;
          otherEdit: string[];
        }
      >();
      const ensureBucket = (rootId: string) => {
        let b = nestedBucketsByRoot.get(rootId);
        if (!b) {
          b = {
            nonZeroShell: [],
            syntax: [],
            failedEdit: [],
            verification: [],
            shellEnv: [],
            otherEdit: [],
          };
          nestedBucketsByRoot.set(rootId, b);
        }
        return b;
      };
      if (
        ctx.cwd &&
        canReadWorkspaceFiles &&
        turn0LatestMutationByPath.size > 1
      ) {
        const batchPaths: string[] = [];
        for (const obs of turn0LatestMutationByPath.values()) {
          if (!emittedGitIgnoredPaths.has(obs.absPath)) {
            batchPaths.push(obs.absPath);
          }
        }
        if (batchPaths.length > 1) {
          getEditDiagnostics().preloadGitIgnoredTargets(batchPaths, ctx.cwd);
        }
      }
      for (const obs of turn0LatestMutationByPath.values()) {
        if (!obs.fromNested) {
          turn0PostEditMutations.set(obs.toolCallId, obs);
        } else if (ctx.cwd && canReadWorkspaceFiles) {
          const editDiag = getEditDiagnostics();
          const postDiag = editDiag.diagnoseTurnEndPostEdit(
            obs,
            ctx.cwd,
            emittedGitIgnoredPaths,
          );
          if (postDiag) {
            const b = ensureBucket(obs.ownerToolCallId);
            if (postDiag.includes(editDiag.POST_EDIT_SYNTAX_MARKER)) {
              b.syntax.push(postDiag);
            } else {
              b.otherEdit.push(postDiag);
            }
          }
        }
      }
      if (ctx.cwd && canReadWorkspaceFiles) {
        for (const [rootId, byPath] of turn0NestedFailedEditsByRoot) {
          for (const failed of byPath.values()) {
            const diag = getEditDiagnostics().diagnoseFailedEdit({
              cwd: ctx.cwd,
              input: failed.input,
              errorText: failed.errorText,
              overwrittenInSameTurn: failed.overwrittenInSameTurn,
            });
            if (diag) ensureBucket(rootId).failedEdit.push(diag);
          }
        }
      }
      for (const [rootId, byScope] of turn0NestedTimeoutsByRoot) {
        for (const notice of byScope.values()) {
          ensureBucket(rootId).failedEdit.push(notice);
        }
      }
      for (const [rootId, byScope] of turn0NestedVerificationsByRoot) {
        for (const notice of byScope.values()) {
          ensureBucket(rootId).verification.push(notice);
        }
      }
      for (const [rootId, byScope] of turn0NestedNonZeroShellByRoot) {
        for (const notice of byScope.values()) {
          ensureBucket(rootId).nonZeroShell.push(notice);
        }
      }
      for (const [rootId, byScope] of turn0NestedShellEnvByRoot) {
        for (const entry of byScope.values()) {
          ensureBucket(rootId).shellEnv.push(entry);
        }
      }
      for (const [rootId, b] of nestedBucketsByRoot) {
        const prioritizedEntries: Array<{
          readonly notice: string;
          readonly usesManifestFacts?: boolean;
        }> = [
          ...b.syntax.map((notice) => ({ notice })),
          ...b.failedEdit.map((notice) => ({ notice })),
          ...b.verification.map((notice) => ({ notice })),
          ...b.otherEdit.map((notice) => ({ notice })),
          ...b.shellEnv,
          ...b.nonZeroShell.map((notice) => ({ notice })),
        ].slice(0, 6);
        const prioritized: string[] = [];
        for (const item of prioritizedEntries) {
          if (item.usesManifestFacts) {
            if (emittedShellManifestFacts) continue;
            emittedShellManifestFacts = true;
          }
          prioritized.push(item.notice);
        }
        if (prioritized.length > 0) {
          turn0NestedNoticesByRoot.set(rootId, prioritized);
        }
      }

      const nowMono = performance.now();
      const lastTurnMs =
        turnStartedAtMono === null
          ? null
          : Math.max(0, nowMono - turnStartedAtMono);
      if (lastTurnMs !== null && lastTurnMs > 0) {
        const clampedSample = Math.max(3_000, lastTurnMs);
        observedTurnMsEma =
          observedTurnMsEma === null
            ? clampedSample
            : observedTurnMsEma * 0.65 + clampedSample * 0.35;
      }
      const remainingMs = externalDeadline
        ? Math.max(0, externalDeadline.deadlineMonoMs - nowMono)
        : null;
      const estimatedRemainingTurns =
        remainingMs !== null &&
        observedTurnMsEma !== null &&
        observedTurnMsEma > 0
          ? remainingMs / observedTurnMsEma
          : undefined;

      const folding =
        Array.isArray(event.context?.contextEntries) &&
        Array.isArray(event.toolResultEntryIds)
          ? getContextFolding().planTurnEndContextFolding({
              contextEntries: event.context.contextEntries,
              currentTurnToolResultIds: new Set(event.toolResultEntryIds),
              alreadyEditedTargetIds: editedIds,
              canReadWorkspaceFiles,
              turn0ShellObservations,
              turn0FailedEdits,
              turn0PostEditMutations,
              turn0NestedNoticesByRoot,
              alreadyNotedGitIgnoredPaths: emittedGitIgnoredPaths,
              cwd: ctx.cwd,
              offloadRootDir: canReadWorkspaceFiles ? getAgentDir() : undefined,
              sessionScope: ctx.sessionManager?.getSessionId?.(),
              contextTokens: baselineContextTokens,
              contextWindow:
                effectiveModel?.contextWindow ?? state.contextWindow,
              reserveTokens: effectiveReserveTokens,
              ...(resolveModelCostTierThreshold(effectiveModel) !== undefined
                ? {
                    costTierThreshold:
                      resolveModelCostTierThreshold(effectiveModel),
                  }
                : {}),
              compactionEnabled: effectiveCompactionEnabled,
              ...(cacheReadCostRatio !== undefined
                ? { cacheReadCostRatio }
                : {}),
              ...(effectiveModel?.api
                ? { providerApi: effectiveModel.api }
                : {}),
              ...(estimatedRemainingTurns !== undefined
                ? { estimatedRemainingTurns }
                : {}),
            })
          : {
              edits: [],
              provenanceDrafts: [],
              savedChars: 0,
              savedTokensEstimate: 0,
            };
      turn0ShellObservations.clear();
      turn0FailedEdits.clear();
      turn0NestedFailedEditsByRoot.clear();
      turn0NestedVerificationsByRoot.clear();
      turn0NestedShellEnvByRoot.clear();
      turn0NestedNonZeroShellByRoot.clear();
      turn0NestedTimeoutsByRoot.clear();
      turn0NestedVerifStateByRoot.clear();
      activeNestedShellByRoot.clear();
      pendingShellStartMutationSeq.clear();
      turn0NestedShellEnvProbeCountByRoot.clear();
      turnCallAncestry.clear();
      turnEditBaselines.clear();
      turnEditCountByPath.clear();
      turn0LatestMutationByPath.clear();

      const adjustedContextTokens =
        baselineContextTokens === null
          ? null
          : Math.max(0, baselineContextTokens - folding.savedTokensEstimate);

      const deliverySnapshot = staleVerification.getDeliverySnapshot();
      const meterLine = resourceMeter.observe({
        contextTokens: adjustedContextTokens,
        contextWindow: state.contextWindow,
        turnIndex: event.turnIndex,
        cachePercent: state.cachePercent,
        cost: state.cost,
        elapsedMs: runStartedAt === null ? null : Date.now() - runStartedAt,
        remainingMs,
        lastTurnMs,
        deadlineBudgetMs: externalDeadline?.budgetMs ?? null,
        workspaceMutationCount: deliverySnapshot.workspaceMutationCount,
        sawScratchActivity: deliverySnapshot.sawScratchActivity,
      });

      const thrashLine = thrashSensor.evaluateAtTurnEnd({
        turnIndex: event.turnIndex,
      });

      const delta = coherence.boundary(ctx);
      if (folding.edits.length > 0 || meterLine || thrashLine || delta) {
        return {
          entries: [
            ...event.entries,
            ...folding.edits,
            ...(folding.provenanceDrafts ?? []),
            ...(meterLine
              ? [
                  {
                    type: "custom_message" as const,
                    customType: RESOURCE_METER_CUSTOM_TYPE,
                    content: meterLine,
                    display: false,
                  },
                ]
              : []),
            ...(thrashLine
              ? [
                  {
                    type: "custom_message" as const,
                    customType: THRASH_SENSOR_CUSTOM_TYPE,
                    content: thrashLine,
                    display: false,
                  },
                ]
              : []),
            ...(delta ? [{ type: "custom_message" as const, ...delta }] : []),
          ],
        };
      }
    }
    return undefined;
  });

  // Compaction and branch moves rewrite history, so the cached percentage is
  // stale the moment they land. Pi reports unknown occupancy until the next
  // assistant reply, which is the honest state to show.
  pi.on("session_compact", (event, ctx) => {
    coherence.reset();
    cacheDiagnostics.mark("compaction");
    resourceMeter.resetContextThresholds();
    cachedLedger = undefined;
    try {
      const compactionId = event?.compactionEntry?.id;
      if (
        compactionId &&
        ctx.sessionManager &&
        typeof pi.appendEntry === "function"
      ) {
        const ledgerMod = getCompactionLedger();
        const branch = ledgerMod.walkActiveBranchEntries(ctx.sessionManager);
        if (branch.length > 0) {
          const ledger = ledgerMod.buildCompactionLedger({
            branch,
            compactionEntryId: compactionId,
            cwd: ctx.cwd,
          });
          pi.appendEntry(ledgerMod.COMPACTION_LEDGER_ENTRY_TYPE, {
            compactionId,
            xml: ledger.xml,
          });
          const sessionId = ctx.sessionManager.getSessionId?.() ?? "";
          cachedLedger = { sessionId, compactionId, xml: ledger.xml };
        }
      }
    } catch {
      // Never fail compaction handling if optional session metadata is stubbed.
    }
    syncSessionMetrics(ctx);
    refresh(ctx);
  });

  pi.on("session_before_tree", (event, ctx) => {
    coherence.invalidateCalls();
    pendingBranchLessons = undefined;
    workspaceMutationProbe?.reset();
    workspaceMutationProbe = undefined;
    const prep = event?.preparation;
    if (
      !prep?.userWantsSummary ||
      !Array.isArray(prep.entriesToSummarize) ||
      prep.entriesToSummarize.length === 0 ||
      event.signal?.aborted
    ) {
      return undefined;
    }
    try {
      const getBranchFn = ctx.sessionManager?.getBranch;
      const fullAbandonedBranch =
        prep.oldLeafId && typeof getBranchFn === "function"
          ? getBranchFn.call(ctx.sessionManager, prep.oldLeafId)
          : prep.entriesToSummarize;
      const lessons = getCompactionLedger().buildBranchLessons({
        abandonedEntries: prep.entriesToSummarize,
        fullAbandonedBranch,
        cwd: ctx.cwd,
      });
      if (lessons.xml.length > 0) {
        pendingBranchLessons = {
          oldLeafId: prep.oldLeafId,
          targetId: prep.targetId,
          commonAncestorId: prep.commonAncestorId,
          xml: lessons.xml,
        };
        event.signal?.addEventListener(
          "abort",
          () => {
            pendingBranchLessons = undefined;
          },
          { once: true },
        );
      }
    } catch {
      pendingBranchLessons = undefined;
    }
    return undefined;
  });

  pi.on("session_tree", (event, ctx) => {
    coherence.reset();
    const pending = pendingBranchLessons;
    pendingBranchLessons = undefined;
    frozenWorkspaceMap = undefined;
    cacheDiagnostics.mark("branch-change");
    resourceMeter.reset();
    staleVerification.reset();
    thrashSensor.reset();
    lastObservedPhysicalModelId = undefined;
    workspaceMutationProbe?.reset();
    workspaceMutationProbe = undefined;
    verificationDelta.reset();
    evalMetrics.reset();
    currentTurnIndex = 0;
    observedTurnMsEma = null;
    pendingShellCommands.clear();
    pendingShellStartWallMs.clear();
    pendingShellStartMutationSeq.clear();
    activeNestedShellByRoot.clear();
    turn0NestedTimeoutsByRoot.clear();
    turn0NestedVerifStateByRoot.clear();
    inFlightMutatingShellCallIds.clear();
    overlappingShellCallIds.clear();
    turnCallAncestry.clear();
    turn0NestedFailedEditsByRoot.clear();
    turn0NestedVerificationsByRoot.clear();
    turn0NestedShellEnvByRoot.clear();
    turn0NestedNonZeroShellByRoot.clear();
    turn0NestedShellEnvProbeCountByRoot.clear();
    fileDriftByAbsPath.clear();
    sessionMutatedAbsPaths.clear();
    sessionEditedRangesByRelPath.clear();
    cachedLedger = undefined;
    cachedBranchLessons.clear();
    try {
      const summaryEntry = event?.summaryEntry;
      if (
        summaryEntry &&
        summaryEntry.type === "branch_summary" &&
        pending &&
        pending.oldLeafId === event.oldLeafId &&
        pending.xml.length > 0 &&
        typeof pi.appendEntry === "function"
      ) {
        pi.appendEntry(getCompactionLedger().BRANCH_LESSONS_ENTRY_TYPE, {
          summaryEntryId: summaryEntry.id,
          fromId: summaryEntry.fromId,
          commonAncestorId: pending.commonAncestorId,
          xml: pending.xml,
        } satisfies PersistedBranchLessons);
        const sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
        cachedBranchLessons.set(
          `${sessionId}:${summaryEntry.fromId}`,
          pending.xml,
        );
      }
    } catch {
      // Never disrupt tree navigation if optional session metadata is stubbed.
    }
    syncSessionMetrics(ctx);
    refresh(ctx);
  });

  pi.on("context_with_system", (event, ctx) => {
    const messages = event.messages;
    if (!Array.isArray(messages) || messages.length === 0) return undefined;
    let hasSummaryMsg = false;
    for (const msg of messages) {
      if (msg.role === "compactionSummary" || msg.role === "branchSummary") {
        hasSummaryMsg = true;
        break;
      }
    }
    if (!hasSummaryMsg) return undefined;

    const ledgerMod = getCompactionLedger();
    let ledgerXml = "";
    const branch = ctx.sessionManager
      ? ledgerMod.walkActiveBranchEntries(ctx.sessionManager)
      : [];
    const hasBranchRedaction =
      branch.length > 0 && ledgerMod.branchHasExternalRedaction(branch);
    if (branch.length > 0) {
      const sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
      let latestCompactionId: string | undefined;
      for (let i = branch.length - 1; i >= 0; i--) {
        if (branch[i]!.type === "compaction") {
          latestCompactionId = branch[i]!.id;
          break;
        }
      }
      if (latestCompactionId) {
        if (
          !hasBranchRedaction &&
          cachedLedger &&
          cachedLedger.sessionId === sessionId &&
          cachedLedger.compactionId === latestCompactionId
        ) {
          ledgerXml = cachedLedger.xml;
        } else {
          const resolved = ledgerMod.resolveActiveCompactionLedgerXml({
            branch,
            cwd: ctx.cwd,
          });
          if (resolved) {
            ledgerXml = resolved.xml;
            if (!hasBranchRedaction) {
              cachedLedger = {
                sessionId,
                compactionId: resolved.compactionId,
                xml: resolved.xml,
              };
            }
          }
        }
      }
    }

    let changed = false;
    const nextMessages = messages.map((msg) => {
      if (
        msg.role === "compactionSummary" &&
        ledgerXml.length > 0 &&
        typeof msg.summary === "string" &&
        !msg.summary.includes(ledgerMod.EXECUTION_LEDGER_OPEN_TAG)
      ) {
        changed = true;
        return {
          ...msg,
          summary: `${msg.summary}\n\n${ledgerXml}`,
        };
      }
      if (
        msg.role === "branchSummary" &&
        typeof msg.summary === "string" &&
        !msg.summary.includes("[branch-state-notice]") &&
        !msg.summary.includes(ledgerMod.BRANCH_LESSONS_OPEN_TAG)
      ) {
        const fromId = (msg as { fromId?: unknown }).fromId;
        let lessonsXml = "";
        if (typeof fromId === "string" && fromId.length > 0) {
          const sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
          const cacheKey = `${sessionId}:${fromId}`;
          if (!hasBranchRedaction && cachedBranchLessons.has(cacheKey)) {
            lessonsXml = cachedBranchLessons.get(cacheKey)!;
          } else {
            lessonsXml = ledgerMod.resolveBranchLessonsXmlForSummary({
              fromId,
              activeBranch: branch,
              getBranchByLeaf:
                ctx.sessionManager &&
                typeof ctx.sessionManager.getBranch === "function"
                  ? (leafId: string) => ctx.sessionManager.getBranch(leafId)
                  : undefined,
              cwd: ctx.cwd,
            });
            if (!hasBranchRedaction) {
              cachedBranchLessons.set(cacheKey, lessonsXml);
            }
          }
        }
        changed = true;
        return {
          ...msg,
          summary: `${msg.summary}${lessonsXml ? `\n\n${lessonsXml}` : ""}${ledgerMod.BRANCH_STATE_NOTICE}`,
        };
      }
      return msg;
    });

    return changed ? { messages: nextMessages } : undefined;
  });

  pi.on("agent_before_settle", (event, ctx) => {
    if (
      event.outcome !== "completed" ||
      event.continue ||
      event.context.pendingMessages.length > 0
    ) {
      return undefined;
    }
    const isChild = isBoundChildSessionManager(ctx.sessionManager);
    const remainingMsAtSettle = externalDeadline
      ? Math.max(0, externalDeadline.deadlineMonoMs - performance.now())
      : null;
    const pacingAtSettle = resourceMeter.getPacingSnapshot();
    const isProjectTrusted =
      typeof ctx?.isProjectTrusted === "function"
        ? ctx.isProjectTrusted() === true
        : false;
    const modelSupportsImages =
      Array.isArray(ctx?.model?.input) && ctx.model.input.includes("image");
    const notice = staleVerification.checkBeforeSettle({
      allowUnexecutedFallback: !isChild,
      allowStaleScopeReminder: !isChild,
      remainingMs: remainingMsAtSettle,
      p75TurnMs: pacingAtSettle.p75TurnMs,
      cwd: ctx.cwd,
      isProjectTrusted,
      modelSupportsImages,
    });
    if (!notice) return undefined;
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message" as const,
          customType: STALE_VERIFICATION_CUSTOM_TYPE,
          content: notice,
          display: false,
        },
      ],
      continue: true,
    };
  });

  pi.on("agent_settled", (_event, ctx) => {
    coherence.clearCalls();
    coherence.active(ctx);
    runStartedAt = null;
    turnStartedAtMono = null;
    if (externalDeadline?.kind === "relative") {
      if (!isBoundChildSessionManager(ctx?.sessionManager)) {
        resetSharedRelativeDeadline();
      }
      externalDeadline = null;
      resourceMeter.resetDeadline();
    }
    staleVerification.reset();
    thrashSensor.reset();
    lastObservedPhysicalModelId = undefined;
    workspaceMutationProbe?.reset();
    workspaceMutationProbe = undefined;
    state = { ...state, generating: false };
    refresh(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    coherence.reset(true);
    frozenWorkspaceMap = undefined;
    releaseBoundChildSessionManager(ctx?.sessionManager);
    stopRefreshListener();
    currentContext = undefined;
    sessionMetrics.reset();
    cacheDiagnostics.reset();
    resourceMeter.reset();
    staleVerification.reset();
    thrashSensor.reset();
    lastObservedPhysicalModelId = undefined;
    workspaceMutationProbe?.reset();
    workspaceMutationProbe = undefined;
    verificationDelta.reset();
    evalMetrics.reset();
    currentTurnIndex = 0;
    observedTurnMsEma = null;
    pendingShellCommands.clear();
    pendingShellStartWallMs.clear();
    pendingShellStartMutationSeq.clear();
    activeNestedShellByRoot.clear();
    turn0NestedTimeoutsByRoot.clear();
    turn0NestedVerifStateByRoot.clear();
    inFlightMutatingShellCallIds.clear();
    overlappingShellCallIds.clear();
    turnCallAncestry.clear();
    turn0ShellObservations.clear();
    turn0FailedEdits.clear();
    turn0NestedFailedEditsByRoot.clear();
    turn0NestedVerificationsByRoot.clear();
    turn0NestedShellEnvByRoot.clear();
    turn0NestedNonZeroShellByRoot.clear();
    turn0NestedShellEnvProbeCountByRoot.clear();
    fileDriftByAbsPath.clear();
    sessionMutatedAbsPaths.clear();
    sessionEditedRangesByRelPath.clear();
    emittedGitIgnoredPaths.clear();
    emittedShellManifestFacts = false;
    pendingEditPaths.clear();
    turnEditBaselines.clear();
    turnEditCountByPath.clear();
    turn0LatestMutationByPath.clear();
    pendingBranchLessons = undefined;
    frozenWorkspaceMap = undefined;
    cachedBranchLessons.clear();
    runStartedAt = null;
    externalDeadline = null;
    turnStartedAtMono = null;
    cacheIdentity = undefined;
    cachedLedger = undefined;
  });
}
