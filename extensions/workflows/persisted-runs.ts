import * as fs from "node:fs";
import * as path from "node:path";
import {
  type ExtensionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { decodeDelegationReplayOrigin } from "../shared/delegation-completion.ts";
import { sanitizeTerminalText } from "../shared/terminal-text.ts";
import { projectToolArguments } from "../shared/tool-arguments.ts";
import { isAcceptanceLedger } from "./acceptance.ts";
import { recoverPendingWorkflowCommit } from "./artifacts.ts";
import { decodeExecutionTimingSummary } from "./execution-timing.ts";
import { projectWorkflowGraph } from "./graph-projection.ts";
import {
  classifyInterruptedInvocation,
  decodeInvocationRecord,
} from "./invocation-ledger.ts";
import {
  type AgentRecord,
  type AgentUsage,
  isWorkflowRunId,
  MAX_LOG_TEXT,
  sanitizeLine,
  type TranscriptEntry,
  type WorkflowDetails,
  type WorkflowLogEntry,
  workflowGraphRecords,
} from "./model.ts";

export function runsDir(): string {
  return path.join(getAgentDir(), "workflows");
}

/** Every persisted run id on disk; empty when no runs directory exists. */
export function listPersistedRunIds(): string[] {
  try {
    return fs.readdirSync(runsDir()).filter(isWorkflowRunId);
  } catch {
    // No runs yet.
  }
  return [];
}

/** Hydrate the result/transcript side artifacts referenced by workflow.json. */
export function hydrateRunArtifacts(runId: string, details: WorkflowDetails) {
  const runDir = path.join(runsDir(), runId);
  if (details.resultArtifact) {
    try {
      details.result = JSON.parse(
        fs.readFileSync(
          path.join(runDir, path.basename(details.resultArtifact)),
          "utf8",
        ),
      );
    } catch {
      // Keep the compact compatibility marker from workflow.json.
    }
  }
  if (details.transcriptArtifact) {
    try {
      const transcripts = JSON.parse(
        fs.readFileSync(
          path.join(runDir, path.basename(details.transcriptArtifact)),
          "utf8",
        ),
      ) as Record<string, unknown>;
      for (const agent of details.agents) {
        agent.transcript = normalizeTranscript(
          transcripts[String(agent.index)],
        );
      }
    } catch {
      // Older or partially written artifacts simply lack transcripts.
    }
  }
}

export interface ReadPersistedRunOptions {
  /** Hydrate result and transcript side artifacts referenced by workflow.json. */
  hydrateArtifacts?: boolean;
  /** Ignore other sessions before reading their result/transcript artifacts. */
  sessionId?: string;
}

/**
 * The single read entry for a persisted workflow.json: parse, normalize
 * (including runs written by older tooling), and optionally hydrate the side
 * artifacts. Unreadable or invalid runs read as undefined. Stale "running"
 * reconciliation stays with callers so selection filters can run on the
 * recorded timestamps first (`recoverStaleWorkflowDetails`).
 */
export function readPersistedWorkflowDetails(
  runId: string,
  options: ReadPersistedRunOptions = {},
): WorkflowDetails | undefined {
  const raw = readPersistedWorkflowRecord(runId);
  if (
    options.sessionId !== undefined &&
    typeof raw === "object" &&
    raw !== null &&
    typeof (raw as { sessionId?: unknown }).sessionId === "string" &&
    (raw as { sessionId: string }).sessionId !== options.sessionId
  ) {
    return undefined;
  }
  const details = normalizeReadRecord(runId, raw);
  if (!details) return undefined;
  if (
    options.sessionId !== undefined &&
    details.sessionId !== options.sessionId
  )
    return undefined;
  if (options.hydrateArtifacts) hydrateRunArtifacts(runId, details);
  return details;
}

export function normalizeReadRecord(runId: string, raw: unknown) {
  try {
    return normalizePersistedWorkflowDetails(runId, raw);
  } catch {
    return undefined;
  }
}

export function readPersistedWorkflowRecord(runId: string) {
  recoverPendingWorkflowCommit(path.join(runsDir(), runId));
  try {
    const raw: unknown = JSON.parse(
      fs.readFileSync(path.join(runsDir(), runId, "workflow.json"), "utf8"),
    );
    return raw && typeof raw === "object"
      ? (raw as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function matchesRunScope(
  record: { startedAt?: unknown; finishedAt?: unknown; sessionId?: unknown },
  runId: string,
  sessionId: string,
  referencedRunIds: ReadonlySet<string>,
  startedSince: number,
  fromRetention = false,
) {
  const touchedAt = Math.max(
    typeof record.startedAt === "number" ? record.startedAt : 0,
    typeof record.finishedAt === "number" ? record.finishedAt : 0,
  );
  return (
    touchedAt >= startedSince &&
    (fromRetention ||
      record.sessionId === sessionId ||
      referencedRunIds.has(runId))
  );
}

function isWorktreeCleanup(
  value: unknown,
): value is NonNullable<AgentRecord["worktreeCleanup"]> {
  if (!value || typeof value !== "object") return false;
  const cleanup = value as Record<string, unknown>;
  return (
    typeof cleanup.removed === "boolean" &&
    typeof cleanup.branchDeleted === "boolean" &&
    typeof cleanup.branch === "string" &&
    typeof cleanup.detached === "boolean"
  );
}

function normalizeUsage(value: unknown): AgentUsage {
  const raw = value && typeof value === "object" ? value : {};
  const record = raw as Record<string, unknown>;
  const number = (field: string) => {
    const candidate = record[field];
    return typeof candidate === "number" &&
      Number.isFinite(candidate) &&
      candidate >= 0
      ? candidate
      : 0;
  };
  return {
    input: number("input"),
    output: number("output"),
    cacheRead: number("cacheRead"),
    cacheWrite: number("cacheWrite"),
    cost: number("cost"),
    ...(number("contextTokens") > 0
      ? { contextTokens: number("contextTokens") }
      : {}),
    turns: number("turns"),
  };
}

function normalizeDelivery(value: unknown): WorkflowDetails["delivery"] {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const state = record.state;
  if (
    state !== "none" &&
    state !== "held-for-inline" &&
    state !== "pending" &&
    state !== "delivered" &&
    state !== "consumed-inline"
  ) {
    return undefined;
  }
  if (typeof record.id !== "string" || record.id.length === 0) return undefined;
  const attempts =
    typeof record.attempts === "number" &&
    Number.isSafeInteger(record.attempts) &&
    record.attempts >= 0
      ? record.attempts
      : 0;
  const updatedAt =
    typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)
      ? record.updatedAt
      : 0;
  return {
    id: sanitizeLine(record.id, 256),
    ...(typeof record.ownerSessionId === "string" && record.ownerSessionId
      ? { ownerSessionId: sanitizeLine(record.ownerSessionId, 256) }
      : {}),
    ...(typeof record.ownerEpoch === "number" &&
    Number.isSafeInteger(record.ownerEpoch) &&
    record.ownerEpoch >= 0
      ? { ownerEpoch: record.ownerEpoch }
      : {}),
    state,
    attempts,
    updatedAt,
    ...(typeof record.deliveredAt === "number" &&
    Number.isFinite(record.deliveredAt)
      ? { deliveredAt: record.deliveredAt }
      : {}),
    ...(typeof record.lastError === "string"
      ? { lastError: sanitizeLine(record.lastError, 2_000) }
      : {}),
  };
}

function normalizeTranscriptsOmitted(
  value: unknown,
): WorkflowDetails["transcriptsOmitted"] {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const positiveInt = (candidate: unknown) =>
    typeof candidate === "number" &&
    Number.isSafeInteger(candidate) &&
    candidate > 0
      ? candidate
      : 0;
  const agents = positiveInt(record.agents);
  if (agents <= 0) return undefined;
  return { agents, entries: positiveInt(record.entries) };
}

function normalizeTranscript(value: unknown): TranscriptEntry[] {
  if (!Array.isArray(value)) return [];
  const transcript: TranscriptEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (
      entry.role !== "user" &&
      entry.role !== "assistant" &&
      entry.role !== "thinking" &&
      entry.role !== "tool" &&
      entry.role !== "toolResult"
    ) {
      continue;
    }
    if (typeof entry.text !== "string") continue;
    transcript.push({
      role: entry.role,
      text: sanitizeTerminalText(entry.text),
      name:
        typeof entry.name === "string"
          ? sanitizeLine(entry.name, 160) || undefined
          : undefined,
      toolCallId:
        typeof entry.toolCallId === "string"
          ? sanitizeLine(entry.toolCallId, 1_024) || undefined
          : undefined,
      isError: entry.isError === true,
      ...(entry.role === "toolResult" &&
      typeof entry.parentToolCallId === "string" &&
      entry.parentToolCallId
        ? {
            parentToolCallId:
              sanitizeLine(entry.parentToolCallId, 1_024) || undefined,
            status:
              entry.status === "ok" ||
              entry.status === "error" ||
              entry.status === "unfinished"
                ? entry.status
                : "unfinished",
            argsTruncated: entry.argsTruncated === true,
            evidenceArguments: projectToolArguments(entry.evidenceArguments)
              .evidenceArguments,
          }
        : {}),
      timestamp:
        typeof entry.timestamp === "number" ? entry.timestamp : undefined,
    });
  }
  return transcript;
}

function normalizeAgentState(value: unknown): AgentRecord["state"] {
  switch (value) {
    case "done":
    case "completed":
      return "done";
    case "error":
    case "failed":
      return "error";
    case "running":
    case "uncertain":
      return value;
    default:
      return "uncertain";
  }
}

function normalizeWorkflowStatus(value: unknown): WorkflowDetails["status"] {
  switch (value) {
    case "running":
    case "completed":
    case "failed":
    case "aborted":
    case "uncertain":
      return value;
    default:
      return "uncertain";
  }
}

/** Leniently normalize a workflow.json (including runs from older tooling). */
export function normalizePersistedWorkflowDetails(
  runId: string,
  raw: unknown,
): WorkflowDetails | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const meta = (record.meta ?? {}) as Record<string, unknown>;

  const rawAgents = Array.isArray(record.agents) ? record.agents : [];
  const startedAt = typeof record.startedAt === "number" ? record.startedAt : 0;
  const agents: AgentRecord[] = [];
  for (const item of rawAgents) {
    if (!item || typeof item !== "object") continue;
    const a = item as Record<string, unknown>;
    const state = normalizeAgentState(a.state);
    const index = typeof a.index === "number" ? a.index : agents.length + 1;
    const decodedInvocation = decodeInvocationRecord(a.invocation);
    const invocation =
      decodedInvocation &&
      decodedInvocation.executionState !== "settled" &&
      decodedInvocation.executionState !== "uncertain"
        ? classifyInterruptedInvocation(
            decodedInvocation,
            Math.max(
              Date.now(),
              decodedInvocation.requestedAt,
              decodedInvocation.claimedAt ?? 0,
              decodedInvocation.runningAt ?? 0,
            ),
          )
        : decodedInvocation;
    const replayOrigin = decodeDelegationReplayOrigin(a.replayOrigin);
    const executionOutcome =
      a.executionOutcome === "success" ||
      a.executionOutcome === "failure" ||
      a.executionOutcome === "cancelled" ||
      a.executionOutcome === "uncertain" ||
      a.executionOutcome === "replayed"
        ? a.executionOutcome
        : undefined;
    const timing =
      executionOutcome === "replayed" ||
      invocation?.admissionState === "replayed"
        ? undefined
        : decodeExecutionTimingSummary(a.timing);
    const timingArtifact =
      typeof a.timingArtifact === "string" &&
      /^agent-timing\/agent-\d{4,8}\.json$/u.test(a.timingArtifact)
        ? a.timingArtifact
        : undefined;
    agents.push({
      index,
      ...(timing ? { timing } : {}),
      ...(timingArtifact ? { timingArtifact } : {}),
      ...(a.timingArtifactState === "saved" ||
      a.timingArtifactState === "failed"
        ? { timingArtifactState: a.timingArtifactState }
        : {}),
      ...(executionOutcome ? { executionOutcome } : {}),
      ...(a.resultPersistence === "saved" || a.resultPersistence === "failed"
        ? { resultPersistence: a.resultPersistence }
        : {}),
      ...(typeof a.resultHasText === "boolean"
        ? { resultHasText: a.resultHasText }
        : {}),
      ...(a.resultHasStructured === true ? { resultHasStructured: true } : {}),
      ...(typeof a.requestedCwd === "string" && a.requestedCwd.length <= 4096
        ? { requestedCwd: a.requestedCwd }
        : {}),
      ...(typeof a.effectiveCwd === "string" && a.effectiveCwd.length <= 4096
        ? { effectiveCwd: a.effectiveCwd }
        : {}),
      ...(a.isolation === "shared" || a.isolation === "worktree"
        ? { isolation: a.isolation }
        : {}),
      ...(replayOrigin
        ? { replayOrigin }
        : a.replayOrigin === "unknown"
          ? { replayOrigin: "unknown" as const }
          : {}),
      ...(typeof a.callId === "string" && a.callId
        ? { callId: sanitizeLine(a.callId, 256) }
        : {}),
      ...(invocation ? { invocation } : {}),
      ...(typeof a.operatorKey === "string" && a.operatorKey
        ? { operatorKey: sanitizeLine(a.operatorKey, 80) }
        : {}),
      ...(Array.isArray(a.inputCallIds)
        ? {
            inputCallIds: a.inputCallIds
              .filter((value): value is string => typeof value === "string")
              .slice(0, 64)
              .map((value) => sanitizeLine(value, 256)),
          }
        : {}),
      ...(typeof a.resultRef === "string" && a.resultRef
        ? { resultRef: sanitizeLine(a.resultRef, 256) }
        : {}),
      ...(typeof a.resultArtifact === "string" &&
      a.resultArtifact.startsWith("agent-results/") &&
      !a.resultArtifact.includes("..")
        ? { resultArtifact: sanitizeLine(a.resultArtifact, 256) }
        : {}),
      label:
        typeof a.label === "string"
          ? sanitizeLine(a.label, 160) || `agent-${index}`
          : `agent-${index}`,
      phase:
        typeof a.phase === "string"
          ? sanitizeLine(a.phase, 160) || undefined
          : undefined,
      state,
      model:
        typeof a.model === "string"
          ? sanitizeLine(a.model, 240) || undefined
          : undefined,
      contextWindow:
        typeof a.contextWindow === "number" &&
        Number.isFinite(a.contextWindow) &&
        a.contextWindow > 0
          ? a.contextWindow
          : undefined,
      startedAt: typeof a.startedAt === "number" ? a.startedAt : startedAt,
      finishedAt: typeof a.finishedAt === "number" ? a.finishedAt : undefined,
      error:
        typeof a.error === "string" && a.error !== "[undefined]"
          ? sanitizeLine(a.error, 2_000) || undefined
          : undefined,
      preview:
        typeof a.preview === "string" ? sanitizeLine(a.preview, 4_000) : "",
      usage: normalizeUsage(a.usage),
      ...(a.replayed === true ? { replayed: true } : {}),
      ...(isAcceptanceLedger(a.acceptance) ? { acceptance: a.acceptance } : {}),
      ...(typeof a.worktreeBranch === "string"
        ? { worktreeBranch: a.worktreeBranch }
        : {}),
      ...(typeof a.worktreePath === "string"
        ? { worktreePath: a.worktreePath }
        : {}),
      ...(isWorktreeCleanup(a.worktreeCleanup)
        ? { worktreeCleanup: a.worktreeCleanup }
        : {}),
      ...(typeof a.worktreeHandoffArtifact === "string"
        ? { worktreeHandoffArtifact: a.worktreeHandoffArtifact }
        : {}),
      transcript: normalizeTranscript(a.transcript),
    });
  }

  const rawPhases = Array.isArray(record.phases)
    ? record.phases
    : Array.isArray(meta.phases)
      ? meta.phases
      : [];
  const phases: WorkflowDetails["phases"] = [];
  for (const item of rawPhases) {
    if (!item || typeof item !== "object") continue;
    const p = item as Record<string, unknown>;
    if (typeof p.title !== "string") continue;
    const title = sanitizeLine(p.title, 160);
    if (!title) continue;
    const detail =
      typeof p.detail === "string" ? sanitizeLine(p.detail, 2_000) : "";
    phases.push({ title, ...(detail ? { detail } : {}) });
  }

  const rawLogs = Array.isArray(record.logs) ? record.logs : [];
  const logs: WorkflowLogEntry[] = [];
  for (const item of rawLogs) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.text !== "string") continue;
    // Re-sanitized on the way in: this file was written by an earlier run and
    // is read back as untrusted data, not as something we just produced.
    logs.push({
      at: typeof entry.at === "number" ? entry.at : startedAt,
      text: sanitizeLine(entry.text, MAX_LOG_TEXT),
      ...(entry.kind === "pipeline-drop"
        ? { kind: "pipeline-drop" as const }
        : {}),
    });
  }

  let status = normalizeWorkflowStatus(record.status);
  if (status !== "running") {
    for (const agent of agents) {
      if (agent.state !== "running" && agent.state !== "uncertain") continue;
      status = "uncertain";
      agent.state = "uncertain";
      agent.error =
        agent.error ??
        "Persisted terminal workflow contained an agent without terminal evidence";
    }
  }

  const transcriptsOmitted = normalizeTranscriptsOmitted(
    record.transcriptsOmitted,
  );

  return {
    runId,
    sessionId:
      typeof record.sessionId === "string" ? record.sessionId : undefined,
    name:
      typeof record.name === "string"
        ? sanitizeLine(record.name, 160) || undefined
        : typeof meta.name === "string"
          ? sanitizeLine(meta.name, 160) || undefined
          : undefined,
    description:
      typeof record.description === "string"
        ? sanitizeLine(record.description, 2_000) || undefined
        : typeof meta.description === "string"
          ? sanitizeLine(meta.description, 2_000) || undefined
          : undefined,
    background: record.background === true,
    delivery: normalizeDelivery(record.delivery),
    status,
    startedAt,
    finishedAt:
      typeof record.finishedAt === "number" ? record.finishedAt : undefined,
    phases,
    currentPhase:
      typeof record.currentPhase === "string"
        ? sanitizeLine(record.currentPhase, 160) || undefined
        : undefined,
    agents,
    ...(logs.length > 0 ? { logs } : {}),
    ...(typeof record.logsDropped === "number" && record.logsDropped > 0
      ? { logsDropped: record.logsDropped }
      : {}),
    ...(transcriptsOmitted ? { transcriptsOmitted } : {}),
    ...(agents.some((agent) => agent.callId)
      ? {
          graph: projectWorkflowGraph(workflowGraphRecords(agents)),
        }
      : {}),
    result: record.result,
    resultArtifact:
      typeof record.resultArtifact === "string"
        ? record.resultArtifact
        : undefined,
    transcriptArtifact:
      typeof record.transcriptArtifact === "string"
        ? record.transcriptArtifact
        : undefined,
    resumedFrom:
      typeof record.resumedFrom === "string" ? record.resumedFrom : undefined,
    resumeNote:
      typeof record.resumeNote === "string" ? record.resumeNote : undefined,
    error:
      typeof record.error === "string"
        ? sanitizeLine(record.error, 2_000) || undefined
        : undefined,
  };
}

/** Reconcile durable facts from a run that has no live owner in this process. */
export function recoverStaleWorkflowDetails(
  details: WorkflowDetails,
  recoveredAt = Date.now(),
): WorkflowDetails {
  if (details.status !== "running") return details;
  details.status = "uncertain";
  details.finishedAt = details.finishedAt ?? recoveredAt;
  details.error =
    details.error ??
    "Workflow owner was lost; completion and external side effects are uncertain";
  if (!details.delivery) {
    details.delivery = {
      id: `workflow:${details.runId}`,
      state: "pending",
      attempts: 0,
      updatedAt: recoveredAt,
      lastError: "Migrated a pre-delivery run after its owner disappeared",
    };
  } else if (
    details.delivery.state !== "delivered" &&
    details.delivery.state !== "consumed-inline"
  ) {
    details.delivery = {
      ...details.delivery,
      state: "pending",
      updatedAt: recoveredAt,
      lastError: "Recovered after the workflow owner process ended",
    };
  }
  for (const agent of details.agents) {
    if (agent.state !== "running") continue;
    agent.state = "uncertain";
    agent.error =
      agent.error ??
      "Workflow owner was lost before this agent produced terminal evidence";
    agent.finishedAt = details.finishedAt;
  }
  details.graph = projectWorkflowGraph(workflowGraphRecords(details.agents));
  return details;
}

export function sessionWorkflowRunIds(ctx: ExtensionContext): Set<string> {
  const runIds = new Set<string>();
  for (const entry of ctx.sessionManager.getEntries()) {
    if (
      entry.type !== "message" ||
      entry.message.role !== "toolResult" ||
      entry.message.toolName !== "workflow"
    ) {
      continue;
    }
    const details = entry.message.details;
    if (!details || typeof details !== "object") continue;
    const runId = (details as Record<string, unknown>).runId;
    if (typeof runId === "string") runIds.add(runId);
  }
  return runIds;
}
