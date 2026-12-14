import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import {
  ArrowDown,
  Bot,
  Check,
  ChevronRight,
  CircleAlert,
  Clipboard,
  Clock3,
  Ellipsis,
  GitBranch,
  Globe,
  History,
  Lightbulb,
  Pencil,
  RotateCcw,
  Wifi,
  Workflow,
  Wrench,
  X,
} from "lucide-react";
import {
  Fragment,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { isGatewayConcurrencyLimit } from "../../../../../extensions/shared/provider-errors.ts";
import type {
  WebSubagentActivity,
  WebWorkflowActivity,
} from "../../../../../extensions/shared/web-observer-registry.ts";
import {
  type EvidenceState,
  evidenceText,
  isEvidenceTool,
  toolArguments,
} from "../../../../protocol/evidence.ts";
import type { WebTurnChanges } from "../../../../protocol/turn-changes.ts";
import type { WebTurnTiming } from "../../../../protocol/turn-timing.ts";
import type {
  WebHistoryAnchor,
  WebLiveMessage,
  WebMessagePart,
  WebSessionProjection,
  WebSnapshot,
} from "../../../../protocol/types.ts";
import type { WebSessionExecution } from "../../../../runtime/types.ts";
import { Markdown } from "../../components/Markdown.tsx";
import { copyText } from "../../lib/clipboard.ts";
import {
  compactSummary,
  formatElapsedMs,
  formatTurnTime,
} from "../../lib/format.ts";
import { isControlledSession } from "../../lib/session-control.ts";
import type { LiveEntry } from "../../store/web-store.ts";
import {
  type RecordedSubagent,
  recordedSubagents,
  subagentTitle,
} from "../subagents/recorded-subagents.ts";
import { SubagentTaskRow } from "../subagents/SubagentTaskRow.tsx";
import { AskQuestionCard } from "./AskQuestionCard.tsx";
import { CompactionStatus } from "./CompactionStatus.tsx";
import { type CodemodeChild, codemodeChildren } from "./codemode-tools.ts";
import { FullMessageText } from "./FullMessageText.tsx";
import {
  type OpenPlanPreview,
  PlanCard,
  planPresentation,
} from "./PlanCard.tsx";
import {
  type ReadingPosition,
  rememberSessionReading,
  type SessionReadingCache,
  sessionReadingScope,
} from "./session-reading-state.ts";
import { ToolEvidence } from "./ToolEvidence.tsx";
import {
  type OpenArtifactTab,
  type OpenTurnReview,
  TurnChangesCard,
} from "./TurnChangesCard.tsx";
import { RunningTurnElapsed, SettledTurnElapsed } from "./TurnElapsed.tsx";
import { TurnNavigation, type TurnNavigationItem } from "./TurnNavigation.tsx";
import {
  toolActivity,
  toolActivityLabel,
  toolActivityTag,
  toolActivityTarget,
} from "./tool-activity.ts";
import {
  buildEntries,
  type DisplayEntry,
  displayedThinkingDuration,
  type TranscriptPresentationState,
} from "./transcript-entries.ts";
import { UserImageAttachments } from "./UserImageAttachments.tsx";
import { UserMessageContent } from "./UserMessageContent.tsx";
import { usePromptNavigation } from "./use-prompt-navigation.ts";
import { useReadingAnchor } from "./use-reading-anchor.ts";
import { useSessionHistory } from "./use-session-history.ts";
import "./provider-outcomes.css";
import "./conversation-navigation.css";
import "./message-branch.css";

import type { PlanTextReference } from "../review/review-reference.ts";

interface TranscriptProps {
  onReferencePlan?: (reference: PlanTextReference) => void;
  label?: string;
  notice?: ReactNode;
  activityObserved?: boolean;
  snapshot: WebSnapshot;
  liveMessages: LiveEntry[];
  liveRunning: boolean;
  liveActiveTurn?: ActiveTurn | null;
  livePhase: "idle" | "preparing" | "running";
  liveRetry: NonNullable<WebSessionExecution["retry"]> | null;
  thinkingStarts: Record<string, number>;
  thinkingDurations: Record<string, number>;
  scrollToBottom: number;
  readingCache?: SessionReadingCache;
  readingRestorePending?: boolean;
  historyNavigation?:
    | (WebHistoryAnchor & {
        revision: number;
        session: WebSessionProjection;
        restorePosition?: ReadingPosition;
      })
    | null;
  onResend?: (content: string, retryEntryId?: string) => Promise<boolean>;
  onEdit?: (anchor: WebHistoryAnchor, content: string) => Promise<boolean>;
  onRegenerate?: (anchor: WebHistoryAnchor) => Promise<boolean>;
  onOpenOriginal?: (anchor: WebHistoryAnchor) => Promise<boolean>;
  onFork?: (anchor: WebHistoryAnchor) => Promise<boolean>;
  forkAvailable?: boolean;
  forkPending?: boolean;
  resultExposureEnabled?: boolean;
  onInspectSubagent?: (id: string, kind?: "workflows") => void;
  onReviewTurn?: OpenTurnReview;
  onOpenPlanPreview?: OpenPlanPreview;
  onOpenArtifactTab?: OpenArtifactTab;
  onHistoryAnchorChange?: (anchor: WebHistoryAnchor | null) => void;
  onRefreshHistory?: () => Promise<boolean>;
  onNavigateToMessage?: (
    anchor: WebHistoryAnchor,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  onPromptProjection?: (
    sessionId: string,
    sessionPath: string,
    pairs: { key: string; entryId: string }[],
  ) => void;
}

type Status = "running" | "done" | "error" | "warn" | "unknown";
interface RenderRow {
  key: string;
  turn: number;
  kind: "prompt" | "process" | "response" | "outcome" | "custom";
  content: ReactNode;
  final?: boolean;
  processType?: "thinking" | "tool" | "activity";
  processPreview?: string;
  processToolName?: string;
  processStatus?: Status;
  error?: boolean;
  outcome?: "completed" | "failed" | "interrupted";
  pendingPrompt?: boolean;
  promptCommandId?: string;
  promptEntryId?: string;
  responseEntryId?: string;
  commandHandledInputId?: string;
  commandHandledCommandId?: string;
  forkSnapshotBoundary?: true;
  timing?: WebTurnTiming;
}

type ActiveTurn = NonNullable<WebSnapshot["runtime"]["activeTurn"]>;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function parseArguments(raw: string) {
  try {
    return record(JSON.parse(raw));
  } catch {
    return {};
  }
}

function canonicalStatus(value: unknown): Status {
  if (value === "running") return "running";
  if (value === "done" || value === "completed") return "done";
  if (
    ["error", "failed", "aborted", "killed", "timed_out"].includes(
      String(value),
    )
  ) {
    return "error";
  }
  if (value === "uncertain") return "warn";
  return "unknown";
}

function resultStatus(
  message?: WebLiveMessage,
  liveState?: EvidenceState,
): Status {
  if (message?.forkSnapshotToolResult) return "unknown";
  if (liveState === "running") return "running";
  if (liveState === "unknown") return "unknown";
  if (liveState === "failed" || message?.isError) return "error";
  if (liveState === "cancelled" || liveState === "timed_out") return "warn";
  // Returned snapshots can describe a still-running background task. Only
  // execution events keep the call busy; the task owns its separate indicator.
  // Preserve explicit process failures/uncertainty in ordinary tool evidence.
  if (!message?.toolName?.startsWith("subagent")) {
    const status = canonicalStatus(record(message?.details).status);
    if (status !== "unknown" && status !== "running") return status;
  }
  return liveState === "returned" || message?.isError === false
    ? "done"
    : "unknown";
}

function StatusMark({ status }: { status: Status }) {
  const { t } = useTranslation();
  if (status === "running") {
    return (
      <span
        className="status-mark running"
        role="img"
        aria-label={t("toolState_running")}
      >
        <i />
      </span>
    );
  }
  if (status === "done")
    return (
      <Check className="status-mark done" aria-label={t("execution_done")} />
    );
  if (status === "error")
    return (
      <X className="status-mark error" aria-label={t("toolState_failed")} />
    );
  if (status === "warn")
    return (
      <span
        className="status-mark warn"
        role="img"
        aria-label={t("toolState_unknown")}
      >
        ?
      </span>
    );
  return null;
}

function ErrorNotice({
  label,
  message,
  children,
}: {
  label: string;
  message: string;
  children?: ReactNode;
}) {
  return (
    <div className="execution-error" role="alert" aria-label={label}>
      <CircleAlert aria-hidden="true" />
      <div className="execution-error-content">
        <p>{message}</p>
        {children}
      </div>
    </div>
  );
}

function ProviderOutcome({
  failed,
  error,
  retryPrompt,
  retryEntryId,
  canRetry,
  onRetry,
}: {
  failed: boolean;
  error?: string;
  retryPrompt?: string;
  retryEntryId?: string;
  canRetry: boolean;
  onRetry?: (content: string, retryEntryId?: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [retrying, setRetrying] = useState(false);
  if (!failed)
    return (
      <div className="provider-outcome aborted" role="status">
        {t("modelRequestStopped")}
      </div>
    );
  return (
    <ErrorNotice
      label={t("modelRequestFailed")}
      message={
        isGatewayConcurrencyLimit(error)
          ? t("modelConcurrencyLimit")
          : error || t("modelFailureUnknown")
      }
    >
      {isGatewayConcurrencyLimit(error) && error && (
        <details className="provider-error-details">
          <summary>{t("modelErrorDetails")}</summary>
          <pre>{error}</pre>
        </details>
      )}
      {retryPrompt !== undefined && retryEntryId && onRetry && (
        <div className="provider-outcome-actions">
          <button
            type="button"
            disabled={!canRetry || retrying}
            onClick={() => {
              setRetrying(true);
              void onRetry(retryPrompt, retryEntryId).finally(() =>
                setRetrying(false),
              );
            }}
          >
            <RotateCcw aria-hidden="true" />
            {t(retrying ? "retryingPrompt" : "retryPrompt")}
          </button>
        </div>
      )}
    </ErrorNotice>
  );
}

type ProviderAttemptState =
  | "recovered"
  | "retrying"
  | "interrupted"
  | "earlier";

function ProviderAttempts({
  attempts,
  state,
  retry,
  observed = true,
}: {
  attempts: { entry: DisplayEntry; content?: RenderRow[] }[];
  state: ProviderAttemptState;
  retry?: WebSessionExecution["retry"];
  observed?: boolean;
}) {
  const { t } = useTranslation();
  const unavailable = state === "retrying" && !observed;
  const attempt = retry?.attempt;
  const maxAttempts = retry?.maxAttempts;
  const hasCounts =
    typeof attempt === "number" &&
    Number.isSafeInteger(attempt) &&
    attempt > 0 &&
    typeof maxAttempts === "number" &&
    Number.isSafeInteger(maxAttempts) &&
    maxAttempts >= attempt;
  const concurrencyLimited = isGatewayConcurrencyLimit(
    retry?.errorMessage ?? attempts.at(-1)?.entry.message.errorMessage,
  );
  const hasDetails = attempts.length > 0 || Boolean(retry?.errorMessage);
  const heading = (
    <>
      {state === "retrying" ? (
        <Wifi aria-hidden="true" />
      ) : (
        <History aria-hidden="true" />
      )}
      <span role={state === "retrying" ? "status" : undefined}>
        {unavailable
          ? t("modelReconnectUnknown")
          : t(
              state === "recovered"
                ? "modelRequestRecovered"
                : state === "retrying"
                  ? retry
                    ? concurrencyLimited
                      ? "modelConcurrencyRetrying"
                      : "modelRetrying"
                    : "modelEarlierAttempts"
                  : state === "interrupted"
                    ? "modelRequestStopped"
                    : "modelEarlierAttempts",
            )}
        {state === "retrying" && hasCounts && ` ${attempt}/${maxAttempts}`}
      </span>
      {state !== "retrying" && (
        <span className="provider-attempts-count">
          {t("modelFailedAttempts", { count: attempts.length })}
        </span>
      )}
      {hasDetails && (
        <ChevronRight className="reconnect-chevron" aria-hidden="true" />
      )}
    </>
  );
  const className = `provider-attempts ${state}${unavailable ? " unavailable" : ""}`;
  if (!hasDetails) return <div className={className}>{heading}</div>;
  return (
    <details className={className}>
      <summary>{heading}</summary>
      <ol>
        {attempts.length === 0 && (
          <li>
            <p>{retry?.errorMessage}</p>
          </li>
        )}
        {attempts.map(({ entry, content }, index) => (
          <li key={entry.key} data-history-entry={entry.entryId ?? entry.key}>
            <span className="provider-attempt-index" aria-hidden="true">
              {String(index + 1).padStart(2, "0")}
            </span>
            <div className="provider-attempt-body">
              <p>{entry.message.errorMessage || t("modelFailureUnknown")}</p>
              {content?.map((row) => (
                <Fragment key={row.key}>{row.content}</Fragment>
              ))}
            </div>
          </li>
        ))}
      </ol>
    </details>
  );
}

/** A Pi run keeps failed attempts in history even after a later response. */
function providerFailures(
  entries: DisplayEntry[],
  running: boolean,
  retrying: boolean,
  activeTurn?: WebSessionExecution["activeTurn"] | null,
) {
  const supersededInPrompt = new Set<number>();
  const currentPromptAssistants = new Set<number>();
  let laterAssistant = false;
  let laterPrompt = false;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.optimistic) continue;
    if (
      entry.message.role === "user" ||
      (entry.message.role === "custom" &&
        entry.message.customType === "openpi-setup-request")
    ) {
      laterAssistant = false;
      laterPrompt = true;
    } else if (entry.message.role === "assistant") {
      if (laterAssistant) supersededInPrompt.add(index);
      if (!laterPrompt) currentPromptAssistants.add(index);
      laterAssistant = true;
    }
  }
  const finalErrors = new Set<number>();
  const groups = new Map<
    number,
    {
      attempts: DisplayEntry[];
      state: ProviderAttemptState;
    }
  >();
  let failures: number[] = [];
  let lastAssistant = -1;
  const finishRun = (
    timing?: WebTurnTiming,
    live = false,
    forkSnapshot = false,
  ) => {
    if (failures.length > 0) {
      const terminal = entries[lastAssistant]?.message.stopReason;
      const interrupted =
        timing?.outcome === "cancelled" || terminal === "aborted";
      const finalError =
        terminal === "error" &&
        !supersededInPrompt.has(lastAssistant) &&
        !(
          currentPromptAssistants.has(lastAssistant) &&
          running &&
          activeTurn &&
          timing &&
          activeTurn.commandId !== timing.commandId
        ) &&
        !interrupted &&
        !(live && running) &&
        !forkSnapshot;
      if (finalError) finalErrors.add(lastAssistant);
      const collapsed = finalError ? failures.slice(0, -1) : failures;
      const groupIndex = collapsed.at(-1);
      if (groupIndex !== undefined) {
        groups.set(groupIndex, {
          attempts: collapsed.map((index) => entries[index]!),
          state: interrupted
            ? "interrupted"
            : terminal === "stop" ||
                terminal === "length" ||
                terminal === "toolUse"
              ? "recovered"
              : live && running && retrying
                ? "retrying"
                : "earlier",
        });
      }
    }
    failures = [];
    lastAssistant = -1;
  };
  entries.forEach((entry, index) => {
    if (entry.optimistic) return;
    if (entry.timing) finishRun(entry.timing);
    else if (entry.forkSnapshotBoundary) finishRun(undefined, false, true);
    else if (
      entry.message.role === "user" ||
      (entry.message.role === "custom" &&
        entry.message.customType === "openpi-setup-request")
    )
      finishRun();
    else if (entry.message.role === "assistant") {
      lastAssistant = index;
      if (entry.message.stopReason === "error") failures.push(index);
    }
  });
  finishRun(undefined, true);
  return { finalErrors, groups };
}

function toolSummary(name: string, args: Record<string, unknown>) {
  return compactSummary(
    toolActivityTarget(name, args).split("\n").find(Boolean),
    120,
  );
}

function cleanThinkingParagraph(paragraph: string) {
  const cleaned = paragraph
    .split(/\r?\n/u)
    .map((line) =>
      line
        .trim()
        .replace(/^#{1,6}\s+/u, "")
        .replace(/^>\s*/u, "")
        .replace(/[*_~`]+/gu, "")
        .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
        .trim(),
    )
    .filter(Boolean)
    .join(" ");
  return compactSummary(cleaned, 600);
}

function thinkingPreview(body: string, active = false) {
  const paragraphs = body
    .split(/\r?\n\s*\r?\n/u)
    .map((part) => part.trim())
    .filter(Boolean);
  if (paragraphs.length === 0) return "";
  const trailingBlank = /\r?\n\s*\r?\n\s*$/u.test(body);
  // While streaming, prefer the most recently completed paragraph before an unfinished trailing one.
  const candidate =
    active && !trailingBlank && paragraphs.length > 1
      ? paragraphs[paragraphs.length - 2]!
      : paragraphs[paragraphs.length - 1]!;
  return cleanThinkingParagraph(candidate);
}

function EvidenceDetails({
  body,
  icon,
  name,
  status,
  summary,
  output,
  outputUnavailable = false,
  evidenceState,
  note,
  rawDetails,
  children,
  snapshotMissingResult = false,
  defaultOpen = false,
}: {
  body: string;
  icon?: ReactNode;
  name: string;
  status: Status;
  summary?: string;
  output?: string;
  outputUnavailable?: boolean;
  evidenceState?: EvidenceState;
  note?: string;
  rawDetails?: unknown;
  children?: ReactNode;
  snapshotMissingResult?: boolean;
  defaultOpen?: boolean;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(defaultOpen);
  useEffect(() => setExpanded(defaultOpen), [defaultOpen]);
  const state =
    evidenceState ??
    (status === "done"
      ? "returned"
      : status === "error"
        ? "failed"
        : status === "running"
          ? "running"
          : "unknown");
  return (
    <details
      className={`message-details tool-line ${status}`}
      data-tool={name}
      open={expanded}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary>
        <span className="tool-icon" aria-hidden="true">
          {icon}
        </span>
        {toolActivity(name).action === "call" && (
          <span className="tool-kind" title={name}>
            {toolActivityTag(name)}
          </span>
        )}
        <span className="details-title">
          <span className="tool-action">
            {toolActivityLabel(t, name, state)}
          </span>
          {summary && <span className="tool-summary">{summary}</span>}
        </span>
        {snapshotMissingResult && (
          <span className="evidence-status">
            {t("toolSnapshotMissingResult")}
          </span>
        )}
        {outputUnavailable && state === "unknown" && (
          <span className="evidence-status">{t("toolState_unknown")}</span>
        )}
        <ChevronRight className="tool-disclosure" aria-hidden="true" />
        <StatusMark status={status} />
      </summary>
      {(note || outputUnavailable) && (
        <p className="evidence-note">{note || t("toolNestedOutputMissing")}</p>
      )}
      {output === undefined || outputUnavailable ? (
        <pre className="details-body tool-evidence">
          {evidenceText(body).text}
        </pre>
      ) : (
        <>
          <figure aria-label={t("toolCallArguments")} style={{ margin: 0 }}>
            <pre className="details-body tool-evidence">
              {evidenceText(body).text}
            </pre>
          </figure>
          <figure aria-label={t("toolCallOutput")} style={{ margin: 0 }}>
            <pre className="details-body tool-evidence">
              {evidenceText(output).text || t("noOutput")}
            </pre>
          </figure>
        </>
      )}
      {rawDetails !== undefined && (
        <details className="evidence-raw">
          <summary>{t("toolRawEvidence")}</summary>
          <pre>{evidenceText(JSON.stringify(rawDetails, null, 2)).text}</pre>
        </details>
      )}
      {children}
    </details>
  );
}

function ActivityCard({
  body,
  family,
  meta,
  status,
  title,
  defaultOpen = false,
}: {
  body: string;
  family: "subagent" | "workflow";
  meta?: string;
  status: Status;
  title: string;
  defaultOpen?: boolean;
}) {
  return (
    <details
      className={`message-details activity-card ${family}`}
      open={defaultOpen || undefined}
    >
      <summary>
        <span className="activity-icon" aria-hidden="true">
          {family === "subagent" ? <Bot /> : <Workflow />}
        </span>
        <span className="activity-main">
          <span className="activity-title">{title}</span>
          {meta && <span className="activity-meta">{meta}</span>}
        </span>
        <StatusMark status={status} />
        <ChevronRight className="tool-disclosure" aria-hidden="true" />
      </summary>
      <pre className="details-body tool-evidence">{body}</pre>
    </details>
  );
}

function subagentTargets(
  args: Record<string, unknown>,
  details: Record<string, unknown>,
) {
  const ids =
    typeof args.id === "string"
      ? [args.id]
      : Array.isArray(args.ids)
        ? args.ids
        : typeof details.id === "string"
          ? [details.id]
          : Array.isArray(details.results)
            ? details.results.map((item) => record(item).id)
            : [];
  return [
    ...new Set(
      ids.filter((id): id is string => typeof id === "string" && Boolean(id)),
    ),
  ];
}

function SubagentToolCall({
  call,
  result,
  status,
  sessionId,
  subagents,
  records,
  onInspect,
  defaultOpen,
}: {
  call: Extract<WebMessagePart, { type: "toolCall" }>;
  result?: WebLiveMessage;
  status: Status;
  sessionId: string;
  subagents: readonly WebSubagentActivity[];
  records: readonly RecordedSubagent[];
  onInspect?: (id: string) => void;
  defaultOpen: boolean;
}) {
  const { t } = useTranslation();
  const targets = subagentTargets(
    parseArguments(call.arguments),
    record(result?.details),
  );
  const action = toolActivityLabel(
    t,
    call.name,
    status === "done" ? "returned" : status === "error" ? "failed" : status,
  );
  return (
    <section className="subagent-operation">
      {(targets.length ? targets : [undefined]).map((id) => (
        <SubagentTaskRow
          key={id ?? call.id}
          identity={`${sessionId}:${id ?? call.id}`}
          title={id ? subagentTitle(id, subagents, records) : ""}
          action={action}
          state={status === "warn" ? "unknown" : status}
          label={t(
            `toolState_${status === "done" ? "returned" : status === "error" ? "failed" : status === "warn" ? "unknown" : status}`,
          )}
          onInspect={id && onInspect ? () => onInspect(id) : undefined}
        />
      ))}
      <details
        className="subagent-operation-receipt"
        open={defaultOpen || undefined}
      >
        <summary aria-label={t("toolRawEvidence")} title={t("toolRawEvidence")}>
          <Ellipsis aria-hidden="true" />
        </summary>
        {call.arguments !== "{}" && (
          <pre>{evidenceText(call.arguments).text}</pre>
        )}
        <pre>{evidenceText(result?.content ?? "").text || t("noOutput")}</pre>
      </details>
    </section>
  );
}

function familyCard(
  part: Extract<WebMessagePart, { type: "toolCall" }>,
  result?: WebLiveMessage,
  options: {
    sessionId: string;
    subagents?: readonly WebSubagentActivity[];
    records?: readonly RecordedSubagent[];
    workflows?: readonly WebWorkflowActivity[];
    onInspectSubagent?: (id: string, kind?: "workflows") => void;
    liveState?: EvidenceState;
    defaultOpen?: boolean;
    observed?: boolean;
  } = { sessionId: "" },
) {
  if (result?.forkSnapshotToolResult) return null;
  const {
    sessionId,
    subagents = [],
    records = [],
    workflows = [],
    onInspectSubagent,
    liveState,
    defaultOpen = false,
    observed = true,
  } = options;
  const name = part.name || "";
  const args = parseArguments(part.arguments);
  const details = record(result?.details);
  const nativeStatus = resultStatus(result, liveState);
  const status =
    !observed && nativeStatus === "running" ? "unknown" : nativeStatus;
  if (name === "subagent_spawn") {
    return (
      <SubagentCard
        sessionId={sessionId}
        id={typeof details.id === "string" ? details.id : undefined}
        title={String(details.title || args.name || "subagent")}
        body={result?.content || String(args.prompt || part.arguments)}
        activity={subagents.find((item) => item.id === details.id)}
        saved={records.find((item) => item.id === details.id)}
        spawnFailed={result?.isError === true}
        observed={observed}
        defaultOpen={defaultOpen}
        onInspect={onInspectSubagent}
      />
    );
  }
  if (name.startsWith("subagent")) {
    return (
      <SubagentToolCall
        call={part}
        result={result}
        sessionId={sessionId}
        subagents={subagents}
        records={records}
        onInspect={onInspectSubagent}
        defaultOpen={defaultOpen}
        status={status}
      />
    );
  }
  if (name === "workflow") {
    const script =
      typeof args.script === "string" ? args.script : part.arguments;
    const workflowName = String(
      details.name ||
        script.match(/\bname:\s*["'`]([^"'`]+)["'`]/u)?.[1] ||
        "unnamed",
    );
    const agents = record(details.agents);
    const children = workflows.find(
      (item) => item.runId === details.runId,
    )?.children;
    const meta = [
      details.runId,
      details.status,
      agents.total
        ? `${Number(agents.total) - Number(agents.running || 0)}/${agents.total} agents`
        : "",
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <>
        <ActivityCard
          family="workflow"
          title={`Workflow · ${workflowName}`}
          meta={meta}
          body={result?.content || script}
          status={status}
        />
        <WorkflowChildren
          sessionId={sessionId}
          tasks={children}
          observed={observed}
          onInspect={onInspectSubagent}
        />
      </>
    );
  }
  if (name.startsWith("workflow")) {
    return (
      <ActivityCard
        family="workflow"
        title={name.replaceAll("_", " ")}
        meta={String(args.runId || "")}
        body={result?.content || part.arguments}
        status={status}
      />
    );
  }
  return null;
}

function SubagentCard({
  sessionId,
  id,
  title,
  body,
  activity,
  saved,
  spawnFailed,
  onInspect,
  defaultOpen = false,
  observed = true,
}: {
  sessionId: string;
  id?: string;
  title: string;
  body: string;
  activity?: WebSubagentActivity;
  saved?: RecordedSubagent;
  spawnFailed: boolean;
  onInspect?: (id: string) => void;
  defaultOpen?: boolean;
  observed?: boolean;
}) {
  const { t } = useTranslation();
  const nativeState =
    activity?.outcome === "interrupted"
      ? "interrupted"
      : (activity?.status ??
        (saved?.state === "running" ? undefined : saved?.state));
  const state =
    !observed && (nativeState === "running" || (!nativeState && !spawnFailed))
      ? "unknown"
      : nativeState;
  const label =
    state === "unknown"
      ? t("toolState_unknown")
      : state
        ? t(`subagentState_${state}`)
        : spawnFailed
          ? t("subagentSpawnFailed")
          : id
            ? t("subagentStateUnavailable")
            : t("subagentStarting");
  return (
    <section className="activity-card subagent subagent-activity">
      <SubagentTaskRow
        identity={`${sessionId}:${id ?? title}`}
        title={title}
        state={state}
        label={label}
        onInspect={id && onInspect ? () => onInspect(id) : undefined}
      />
      {(defaultOpen || spawnFailed) && (
        <details className="subagent-receipt" open={defaultOpen || undefined}>
          <summary>{t("subagentSpawnReceipt")}</summary>
          <p>{t("subagentSpawnReceiptHint")}</p>
          <pre className="details-body tool-evidence">{body}</pre>
        </details>
      )}
    </section>
  );
}

function WorkflowChildren({
  sessionId,
  tasks,
  observed,
  onInspect,
}: {
  sessionId: string;
  tasks: WebWorkflowActivity["children"];
  observed: boolean;
  onInspect?: (id: string, kind?: "workflows") => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      {tasks?.items.map((child) => {
        const state =
          child.outcome === "interrupted"
            ? "interrupted"
            : !observed && child.status === "running"
              ? "unknown"
              : child.status;
        return (
          <SubagentTaskRow
            key={child.id}
            identity={`${sessionId}:${child.id}`}
            title={child.title}
            state={state}
            label={t(
              state === "unknown"
                ? "toolState_unknown"
                : `subagentState_${state}`,
            )}
            onInspect={
              onInspect ? () => onInspect(child.id, "workflows") : undefined
            }
          />
        );
      })}
      {Boolean(tasks?.omitted) && (
        <p className="inspection-note">
          {t("subagentListTruncated", { count: tasks?.omitted })}
        </p>
      )}
    </>
  );
}

function ThinkingEvidence({
  body,
  duration,
  status,
  level,
  defaultOpen,
  truncated,
  source,
}: {
  body: string;
  duration?: number;
  status: "running" | "done" | "unknown";
  level?: string;
  defaultOpen: boolean;
  truncated?: boolean;
  source?: WebHistoryAnchor & { partIndex: number };
}) {
  const { t } = useTranslation();
  const active = status === "running";
  const [expanded, setExpanded] = useState(defaultOpen);
  const [fullText, setFullText] = useState<string>();
  useEffect(() => setExpanded(defaultOpen), [defaultOpen]);
  const settled = duration !== undefined ? formatElapsedMs(0, duration) : "";
  const preview = thinkingPreview(body, active);
  const name = [
    status === "unknown"
      ? t("toolState_unknown")
      : active
        ? level
          ? t("thinkingActiveLevel", { level })
          : t("thinkingActive")
        : t("thinkingDone"),
    settled,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <details
      className={`message-details tool-line thinking-line ${status}`}
      open={expanded}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary
        aria-label={[name, !expanded ? preview : ""]
          .filter(Boolean)
          .join(" · ")}
        title={!expanded ? preview || name : name}
      >
        <span className="tool-icon" aria-hidden="true">
          <Lightbulb />
        </span>
        <span className="details-title">
          <span className="tool-action">{name}</span>
          {!expanded && preview && (
            <span className="tool-summary">{preview}</span>
          )}
        </span>
        <ChevronRight className="tool-disclosure" aria-hidden="true" />
      </summary>
      {expanded && (
        <div className="details-body thinking-evidence">
          {truncated && source && !active ? (
            <FullMessageText
              {...source}
              preview={body}
              markdown
              purpose="thinking"
              fullText={fullText}
              onComplete={setFullText}
            />
          ) : (
            <>
              <Markdown streaming={active}>{body}</Markdown>
              {truncated && (
                <p className="evidence-warning">{t("thinkingPreviewOnly")}</p>
              )}
            </>
          )}
        </div>
      )}
    </details>
  );
}

function MessageActions({
  content,
  editable,
  copyRequiresFull = false,
  timestamp,
  onResend,
  onRegenerate,
  onFork,
  canFork = false,
  forkPending = false,
}: {
  content: string;
  editable: boolean;
  copyRequiresFull?: boolean;
  timestamp?: string;
  onResend?: (value: string) => Promise<boolean>;
  onRegenerate?: () => Promise<boolean>;
  onFork?: () => Promise<boolean>;
  canFork?: boolean;
  forkPending?: boolean;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [copying, setCopying] = useState(false);
  const copyGeneration = useRef(0);
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      copyGeneration.current += 1;
      window.clearTimeout(copyTimer.current);
    },
    [],
  );
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(content);
  const [submitting, setSubmitting] = useState(false);
  const editInput = useRef<HTMLTextAreaElement>(null);
  const editHintId = useId();
  useEffect(() => {
    if (editing) editInput.current?.focus();
  }, [editing]);
  const submitEdit = async () => {
    if (submitting || !draft.trim() || !editable || !onResend) return;
    setSubmitting(true);
    try {
      if (await onResend(draft.trim())) setEditing(false);
    } finally {
      setSubmitting(false);
    }
  };
  if (editing) {
    return (
      <div className="message-editor">
        <textarea
          ref={editInput}
          value={draft}
          aria-label={t("editMessage")}
          aria-describedby={editHintId}
          readOnly={submitting}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || submitting) return;
            if (event.key === "Escape") setEditing(false);
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void submitEdit();
            }
          }}
        />
        <p className="message-edit-hint" id={editHintId}>
          {t("editMessageHint")}
        </p>
        <div className="message-edit-actions">
          <button
            type="button"
            disabled={submitting}
            onClick={() => setEditing(false)}
          >
            {t("cancel")}
          </button>
          <button
            type="button"
            className="confirm"
            disabled={submitting || !draft.trim() || !editable}
            onClick={() => void submitEdit()}
          >
            {t("confirmEdit")}
          </button>
        </div>
      </div>
    );
  }
  const time = formatTurnTime(timestamp);
  return (
    <div className={`message-actions${copyFailed ? " copy-failed" : ""}`}>
      {time && <time dateTime={timestamp}>{time}</time>}
      {onFork && (
        <Tooltip
          content={t(
            forkPending
              ? "forkSessionPending"
              : canFork
                ? "forkMessageHint"
                : "forkSessionUnavailable",
          )}
          placement="above"
        >
          <button
            type="button"
            aria-label={t("forkMessage")}
            disabled={!canFork || forkPending}
            onClick={() => void onFork()}
          >
            <GitBranch aria-hidden="true" />
          </button>
        </Tooltip>
      )}
      {editable && (
        <Tooltip content={t("editMessage")} placement="above">
          <button
            type="button"
            aria-label={t("editMessage")}
            onClick={() => {
              setDraft(content);
              setEditing(true);
            }}
          >
            <Pencil />
          </button>
        </Tooltip>
      )}
      {onRegenerate && (
        <Tooltip content={t("regenerateMessageHint")} placement="above">
          <button
            type="button"
            aria-label={t("regenerateMessage")}
            disabled={!canFork || forkPending}
            onClick={() => void onRegenerate()}
          >
            <RotateCcw aria-hidden="true" />
          </button>
        </Tooltip>
      )}
      <Tooltip
        content={
          copyRequiresFull
            ? t("messageCopyRequiresFull")
            : copied
              ? t("copiedMessage")
              : t("copyMessage")
        }
        placement="above"
      >
        <button
          type="button"
          aria-label={copied ? t("copiedMessage") : t("copyMessage")}
          data-copied={copied || undefined}
          disabled={copying || copyRequiresFull}
          onClick={() => {
            const generation = ++copyGeneration.current;
            window.clearTimeout(copyTimer.current);
            setCopying(true);
            setCopied(false);
            setCopyFailed(false);
            void copyText(content).then((success) => {
              if (generation !== copyGeneration.current) return;
              setCopying(false);
              setCopied(success);
              setCopyFailed(!success);
              if (success)
                copyTimer.current = window.setTimeout(
                  () => setCopied(false),
                  1_200,
                );
            });
          }}
        >
          {copied ? <Check /> : <Clipboard />}
        </button>
      </Tooltip>
      {copyFailed && (
        <span className="copy-error" role="status">
          {t("copyFailed")}
        </span>
      )}
    </div>
  );
}

function CustomResult({
  message,
  fullSubagent = false,
  sessionId,
  onInspectSubagent,
}: {
  message: WebLiveMessage;
  fullSubagent?: boolean;
  sessionId: string;
  onInspectSubagent?: (id: string) => void;
}) {
  const { t } = useTranslation();
  if (message.customType === "openpi-web-command-feedback")
    return (
      <div className="command-feedback" role="status">
        {message.content}
        {message.truncation?.truncated && (
          <p>{t("commandFeedbackTruncated")}</p>
        )}
      </div>
    );
  const details = record(message.details);
  if (
    message.customType === "openpi-setup-request" ||
    message.customType === "openpi-setup-closed"
  ) {
    return (
      <EvidenceDetails
        body={message.content}
        icon={<Wrench />}
        name={t("configureOpenPi")}
        summary={
          message.customType === "openpi-setup-closed"
            ? compactSummary(message.content)
            : undefined
        }
        status="unknown"
      />
    );
  }
  if (message.customType === "subagent-result") {
    const results = Array.isArray(details.results)
      ? details.results.map(record)
      : [details];
    const ownedIds = new Set(
      recordedSubagents([message]).map((item) => item.id),
    );
    return (
      <section className="activity-card subagent subagent-activity">
        {results.map((result) => {
          const id = typeof result.id === "string" ? result.id : "";
          const state =
            result.outcome === "interrupted"
              ? "interrupted"
              : result.status === "done" ||
                  result.status === "error" ||
                  result.status === "running"
                ? result.status
                : "unknown";
          return (
            <SubagentTaskRow
              key={id || JSON.stringify(result)}
              identity={`${sessionId}:${id}`}
              title={String(result.title || id || t("subagentDetails"))}
              state={state}
              label={t(
                state === "unknown" ? "unknownState" : `subagentState_${state}`,
              )}
              onInspect={
                onInspectSubagent && ownedIds.has(id)
                  ? () => onInspectSubagent(id)
                  : undefined
              }
            />
          );
        })}
        <details
          className="subagent-result-evidence"
          open={fullSubagent || undefined}
        >
          <summary>
            {t("subagentBackgroundResult", { count: results.length })}
          </summary>
          <pre className="details-body tool-evidence">
            {!fullSubagent && typeof details.displayContent === "string"
              ? details.displayContent
              : message.content}
          </pre>
        </details>
      </section>
    );
  }
  if (message.customType === "workflow-result") {
    const entries = Array.isArray(details.entries)
      ? details.entries.map(record)
      : [];
    const statuses = entries.map((entry) => canonicalStatus(entry.status));
    const status: Status = statuses.includes("error")
      ? "error"
      : statuses.includes("warn")
        ? "warn"
        : statuses.length > 0 && statuses.every((value) => value === "done")
          ? "done"
          : statuses.includes("running")
            ? "running"
            : "unknown";
    const body = entries.length
      ? entries
          .map(
            (entry) =>
              `${entry.status === "completed" ? "✓" : "✗"} ${String(entry.summary || entry.runId || "run")}${entry.resultPreview ? `\nResult: ${entry.resultPreview}` : ""}`,
          )
          .join("\n")
      : message.content;
    return (
      <ActivityCard
        family="workflow"
        title={
          entries.length > 1
            ? `Workflow results · ${entries.length} runs`
            : `Workflow ${String(entries[0]?.runId || "result")}`
        }
        body={body}
        status={status}
      />
    );
  }
  return null;
}

function isEmptyToolOutput(content: string) {
  return ["", "[]", "{}", "null"].includes(content.trim());
}

function ProcessSequence({
  rows,
  active,
}: {
  rows: RenderRow[];
  active: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const single = rows.length === 1;
  const previousSingle = useRef(single);
  const summary = useRef<HTMLElement>(null);
  const viewport = useRef<HTMLElement>(null);
  const following = useRef(true);
  const lastScrollTop = useRef(0);
  const touchY = useRef<number | undefined>(undefined);
  const [edges, setEdges] = useState({ above: false, below: false });
  const updateEdges = useCallback(() => {
    const element = viewport.current;
    if (!element) return;
    const above = element.scrollTop > 1;
    const below =
      element.scrollHeight - element.clientHeight - element.scrollTop > 1;
    setEdges((previous) =>
      previous.above === above && previous.below === below
        ? previous
        : { above, below },
    );
  }, []);
  useLayoutEffect(() => {
    const element = viewport.current;
    const promoted = previousSingle.current && !single;
    // Adding the first tool must not fold reasoning the user is already reading.
    if (promoted && !open && element?.querySelector(".thinking-line[open]")) {
      setOpen(true);
      return;
    }
    previousSingle.current = single;
    if (!element || single || !open || rows.length === 0) return;
    // A native bookmark can move this scrollport before its scroll event arrives.
    if (
      !promoted &&
      element.scrollTop !== lastScrollTop.current &&
      element.scrollHeight - element.clientHeight - element.scrollTop > 24
    )
      following.current = false;
    if (promoted && !following.current)
      element.scrollTop = lastScrollTop.current;
    if (active && following.current) {
      element.scrollTop = element.scrollHeight;
      lastScrollTop.current = element.scrollTop;
    }
    updateEdges();
  }, [rows, active, open, single, updateEdges]);
  useEffect(() => {
    const element = viewport.current;
    const content = element?.firstElementChild;
    if (!element || !content || single || typeof ResizeObserver === "undefined")
      return;
    const observer = new ResizeObserver(() => {
      if (open && active && following.current) {
        element.scrollTop = element.scrollHeight;
        lastScrollTop.current = element.scrollTop;
      }
      updateEdges();
    });
    observer.observe(element);
    observer.observe(content);
    return () => observer.disconnect();
  }, [active, open, single, updateEdges]);
  const thoughts = rows.filter((row) => row.processType === "thinking").length;
  const tools = rows.filter((row) => row.processType === "tool").length;
  const activities = rows.filter(
    (row) => row.processType === "activity",
  ).length;
  const counts = [
    thoughts ? t("processThinkingCount", { count: thoughts }) : "",
    tools ? t("processToolCount", { count: tools }) : "",
    activities ? t("processActivityCount", { count: activities }) : "",
  ].filter(Boolean);
  const current = [...rows]
    .reverse()
    .find((row) => row.processStatus === "running");
  const preview =
    current?.processPreview ??
    (active ? [...rows].reverse() : rows).find((row) => row.processPreview)
      ?.processPreview;
  const previewText =
    current?.processToolName &&
    ["read", "write", "edit"].includes(current.processToolName)
      ? preview?.slice(
          Math.max(preview.lastIndexOf("/"), preview.lastIndexOf("\\")) + 1,
        )
      : preview;
  const failures = rows.filter(
    (row) => row.error || row.processStatus === "error",
  ).length;
  const failed = failures > 0;
  const status: Status = current
    ? "running"
    : failed
      ? "error"
      : rows.some((row) => row.processStatus === "warn")
        ? "warn"
        : rows.every((row) => row.processStatus === "done")
          ? "done"
          : "unknown";
  const toolNames = rows.flatMap((row) =>
    row.processToolName ? [row.processToolName] : [],
  );
  const actions = [
    ...new Set(toolNames.map((name) => toolActivity(name).action)),
  ];
  const actionLabels = actions.map((action) => t(`toolActionGroup_${action}`));
  const groupTitle = actions.length
    ? t(
        `toolGroup_${status === "done" ? "done" : status === "running" ? "running" : "unknown"}`,
        {
          actions: actionLabels.join(t("toolGroupSeparator")),
        },
      )
    : t(status === "running" ? "processRunning" : "processDetails");
  const title = current?.processToolName
    ? toolActivityLabel(t, current.processToolName, "running")
    : current?.processType === "thinking"
      ? t("thinkingActive")
      : open
        ? t("processDetails")
        : groupTitle;
  const representative = current?.processToolName ?? toolNames[0];
  const Icon =
    current?.processType === "thinking"
      ? Lightbulb
      : representative
        ? toolActivity(representative).Icon
        : Wrench;
  return (
    <>
      <details
        className={`process-sequence ${single ? "single-process " : ""}${status}`}
        open={single || open}
        data-status={status}
        data-running={status === "running" ? "true" : undefined}
        data-history-entry={rows[0]?.key}
        onToggle={(event) => {
          if (!single) setOpen(event.currentTarget.open);
        }}
      >
        <summary
          ref={summary}
          hidden={single}
          aria-label={[
            title,
            current ? preview : "",
            ...counts,
            failed ? t("processFailureCount", { count: failures }) : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        >
          <span className="tool-icon" aria-hidden="true">
            <Icon />
          </span>
          <span className="process-sequence-title">
            <strong>{title}</strong>
          </span>
          {preview && (current || (!active && !actions.length)) && (
            <span className="process-sequence-preview" title={preview}>
              {previewText}
            </span>
          )}
          <ChevronRight className="tool-disclosure" aria-hidden="true" />
          {!failed && <StatusMark status={status} />}
        </summary>
        <section
          ref={viewport}
          className="process-sequence-scroll"
          aria-label={
            single ? undefined : [t("processDetails"), ...counts].join(" · ")
          }
          tabIndex={single ? undefined : 0}
          data-scroll-above={edges.above || undefined}
          data-scroll-below={edges.below || undefined}
          onScrollCapture={(event) => {
            const target = event.target;
            if (
              single &&
              target instanceof HTMLElement &&
              target.classList.contains("thinking-evidence")
            ) {
              const top =
                target.getBoundingClientRect().top -
                event.currentTarget.getBoundingClientRect().top +
                target.scrollTop;
              const downward = top > lastScrollTop.current;
              lastScrollTop.current = top;
              following.current =
                (following.current || downward) &&
                target.scrollHeight - target.clientHeight - target.scrollTop <=
                  24;
            }
          }}
          onScroll={(event) => {
            if (single) return;
            const element = event.currentTarget;
            const downward = element.scrollTop > lastScrollTop.current;
            lastScrollTop.current = element.scrollTop;
            following.current =
              (following.current || downward) &&
              element.scrollHeight - element.clientHeight - element.scrollTop <=
                24;
            updateEdges();
          }}
          onWheel={(event) => {
            if (
              !event.defaultPrevented &&
              !event.ctrlKey &&
              !event.metaKey &&
              event.deltaY < 0 &&
              (single ||
                upwardInputReachesConversation(
                  event.nativeEvent,
                  event.currentTarget,
                ))
            )
              following.current = false;
          }}
          onKeyDown={(event) => {
            const target = event.target;
            if (
              !event.defaultPrevented &&
              !event.altKey &&
              !event.metaKey &&
              (!event.ctrlKey || event.key === "Home") &&
              (["ArrowUp", "PageUp", "Home"].includes(event.key) ||
                (event.key === " " && event.shiftKey)) &&
              target instanceof HTMLElement &&
              !target.isContentEditable &&
              !target.closest("input, textarea, select") &&
              !(event.key === " " && target.closest("button, summary")) &&
              (single ||
                upwardInputReachesConversation(
                  event.nativeEvent,
                  event.currentTarget,
                ))
            )
              following.current = false;
          }}
          onTouchStart={(event) => {
            touchY.current = event.touches[0]?.clientY;
          }}
          onTouchMove={(event) => {
            const next = event.touches[0]?.clientY;
            if (
              next !== undefined &&
              touchY.current !== undefined &&
              next > touchY.current &&
              (single ||
                upwardInputReachesConversation(
                  event.nativeEvent,
                  event.currentTarget,
                ))
            )
              following.current = false;
            touchY.current = next;
          }}
        >
          <div className="process-sequence-body">
            {rows.map((row) => (
              <div
                className={`process-step ${single ? "single-tool-step " : ""}${row.processStatus ?? "unknown"}`}
                data-status={row.processStatus ?? "unknown"}
                key={row.key}
              >
                {row.content}
              </div>
            ))}
          </div>
        </section>
      </details>
      <Tooltip
        anchorRef={summary}
        focusTrigger="always"
        content={[
          ...counts,
          failed ? t("processFailureCount", { count: failures }) : "",
        ]
          .filter(Boolean)
          .join(" · ")}
        placement="above"
        isEnabled={!single}
      />
    </>
  );
}

function groupRows(rows: RenderRow[], active: boolean) {
  const blocks: Array<{ process: boolean; rows: RenderRow[] }> = [];
  for (const row of rows) {
    const last = blocks.at(-1);
    const process = row.kind === "process";
    if (process && last?.process) last.rows.push(row);
    else blocks.push({ process, rows: [row] });
  }
  return blocks.flatMap((block, index) => {
    const blockKey = `${block.process ? "process" : "rows"}-${block.rows[0]?.key}`;
    if (!block.process) {
      return block.rows.map((row) => (
        <Fragment key={row.key}>{row.content}</Fragment>
      ));
    }
    return (
      <ProcessSequence
        key={blockKey}
        rows={block.rows}
        active={active && index === blocks.length - 1}
      />
    );
  });
}

/** One native run, bounded by its settled timing record, within a user turn. */
function TurnRun({
  rows,
  timing,
  active,
  timedTurn,
}: {
  rows: RenderRow[];
  timing?: WebTurnTiming;
  active: boolean;
  timedTurn?: ActiveTurn;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [open, setOpen] = useState(timing?.outcome !== "completed");
  const userOpened = useRef(false);
  const previousOutcome = useRef(timing?.outcome);
  useEffect(() => {
    if (
      previousOutcome.current !== timing?.outcome &&
      timing?.outcome === "completed"
    )
      setOpen(false);
    previousOutcome.current = timing?.outcome;
  }, [timing?.outcome]);
  const hasTiming = Boolean(timing || timedTurn);
  const blocks: Array<{ foldable: boolean; rows: RenderRow[] }> = [];
  for (const row of rows) {
    if (row.content === null) continue;
    // Fold only thinking + tool call process rows; never fold visible assistant text replies.
    const foldable = row.kind === "process";
    const previous = blocks.at(-1);
    if (foldable && previous?.foldable) previous.rows.push(row);
    else blocks.push({ foldable, rows: [row] });
  }
  const bodies = blocks.filter((block) => block.foldable);
  const bodyId = (index: number) => (index === 0 ? id : `${id}-${index}`);
  const hasProcess = bodies.length > 0;
  const elapsed = timing ? (
    <SettledTurnElapsed timing={timing} />
  ) : timedTurn ? (
    <RunningTurnElapsed
      key={JSON.stringify([
        timedTurn.sessionId,
        timedTurn.sessionPath,
        timedTurn.commandId,
        timedTurn.epoch,
        timedTurn.startedAt,
      ])}
      elapsedMs={timedTurn.elapsedMs!}
    />
  ) : null;
  return (
    <>
      {hasTiming && (
        <header className="turn-duration" data-outcome={timing?.outcome}>
          {hasProcess ? (
            <button
              type="button"
              className="turn-duration-toggle"
              aria-expanded={open}
              aria-controls={bodies.map((_, index) => bodyId(index)).join(" ")}
              onClick={(event) => {
                userOpened.current = event.nativeEvent.isTrusted;
                setOpen((value) => !value);
              }}
            >
              <Clock3 className="turn-duration-icon" aria-hidden="true" />
              {elapsed}
              <ChevronRight
                className="turn-duration-chevron"
                aria-hidden="true"
              />
            </button>
          ) : (
            elapsed
          )}
          {timing && timing.outcome !== "completed" && (
            <span className="turn-duration-outcome">
              {t(`turnElapsedOutcome_${timing.outcome}`)}
            </span>
          )}
        </header>
      )}
      {hasTiming
        ? blocks.map((block) =>
            block.foldable ? (
              <div
                className="turn-response-body"
                key={block.rows[0]!.key}
                id={bodyId(bodies.indexOf(block))}
                hidden={!open}
                inert={!open}
                data-user-toggle={userOpened.current || undefined}
              >
                {groupRows(block.rows, active && block === bodies.at(-1))}
              </div>
            ) : (
              <Fragment key={block.rows[0]!.key}>
                {groupRows(block.rows, false)}
              </Fragment>
            ),
          )
        : groupRows(rows, active)}
    </>
  );
}

function ConversationTurn({
  id,
  rows,
  active,
  observed = true,
  changes,
  session,
  timedTurn,
  onReviewTurn,
  onOpenArtifactTab,
}: {
  id: number;
  rows: RenderRow[];
  active: boolean;
  observed?: boolean;
  changes?: WebTurnChanges;
  session?: WebSessionProjection;
  timedTurn?: ActiveTurn;
  onReviewTurn?: OpenTurnReview;
  onOpenArtifactTab?: OpenArtifactTab;
}) {
  const { t } = useTranslation();
  const lastOutcome = [...rows]
    .reverse()
    .find((row) => row.outcome || row.timing);
  const outcome = lastOutcome?.timing?.outcome ?? lastOutcome?.outcome;
  const answered = rows.some((row) => row.kind === "response");
  const prompt = rows.find((row) => row.kind === "prompt");
  const commandHandled = Boolean(
    prompt?.promptEntryId &&
      rows.some(
        (row) =>
          row.commandHandledInputId === prompt.promptEntryId &&
          row.commandHandledCommandId === prompt.promptCommandId,
      ),
  );
  const forkSnapshotBoundary = rows.some((row) => row.forkSnapshotBoundary);
  const status = forkSnapshotBoundary
    ? "forked"
    : active
      ? observed
        ? "running"
        : "unknown"
      : outcome === "failed"
        ? "failed"
        : outcome === "interrupted" || outcome === "cancelled"
          ? "interrupted"
          : outcome === "completed" || answered || commandHandled
            ? "complete"
            : "waiting";
  const variant =
    status === "failed"
      ? "error"
      : status === "interrupted"
        ? "warning"
        : status === "running"
          ? "accent"
          : status === "complete"
            ? "success"
            : "neutral";
  const statusLabel =
    status === "unknown" ? t("toolState_unknown") : t(`turnState_${status}`);
  // A settled snapshot can arrive before the run-status notification.
  const currentTimedTurn = rows.some(
    (row) =>
      row.timing &&
      row.timing.commandId === timedTurn?.commandId &&
      row.timing.epoch === timedTurn?.epoch,
  )
    ? undefined
    : timedTurn;
  const content: ReactNode[] = [];
  let runRows: RenderRow[] = [];
  let runIndex = 0;
  const appendRun = (timing?: WebTurnTiming, current = false) => {
    content.push(
      <TurnRun
        key={`run-${runIndex++}`}
        rows={runRows}
        timing={timing}
        active={active && current}
        timedTurn={current ? currentTimedTurn : undefined}
      />,
    );
    runRows = [];
  };
  for (const row of rows) {
    if (row.kind === "prompt") {
      if (runRows.length) runRows.push(row);
      else content.push(<Fragment key={row.key}>{row.content}</Fragment>);
    } else if (row.timing) appendRun(row.timing);
    else runRows.push(row);
  }
  const awaitingContent =
    active &&
    observed &&
    (runRows.length > 0 ||
      Boolean(currentTimedTurn) ||
      !rows.some((row) => row.timing)) &&
    !runRows.some((row) => row.kind !== "prompt" && row.content !== null);
  if (runRows.length || currentTimedTurn) appendRun(undefined, true);
  const hasTiming = Boolean(timedTurn || rows.some((row) => row.timing));
  return (
    <section
      className={`conversation-turn${id === 0 ? " prelude" : ""}`}
      data-turn={id}
    >
      {id > 0 &&
        status !== "complete" &&
        (!hasTiming || forkSnapshotBoundary) && (
          <header className="turn-heading">
            <span className="sr-only">{t("turnLabel", { number: id })}</span>
            <span className={`turn-state ${status}`}>
              <StatusDot
                variant={variant}
                label={statusLabel}
                isPulsing={status === "running"}
                icon={
                  status === "failed" || status === "interrupted" ? (
                    <X aria-hidden="true" />
                  ) : status === "forked" ? (
                    <GitBranch aria-hidden="true" />
                  ) : undefined
                }
              />
              {statusLabel}
            </span>
          </header>
        )}
      {content}
      {awaitingContent && (
        <div className="conversation-waiting" aria-hidden="true">
          <span className="conversation-waiting-dots">
            <i />
            <i />
            <i />
          </span>
          <span>{t("modelRunning")}</span>
        </div>
      )}
      {changes && session && (
        <TurnChangesCard
          key={`${session.id}:${session.path}:${changes.promptEntryId}`}
          changes={changes}
          sessionPath={session.path}
          onReview={onReviewTurn}
          onOpenArtifactTab={onOpenArtifactTab}
        />
      )}
    </section>
  );
}

function groupConversationTurns(
  rows: RenderRow[],
  running: boolean,
  activeCommandId?: string,
  timedTurn?: ActiveTurn,
) {
  const promptIndexes = new Map<string, number>();
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    if (
      row.kind === "prompt" &&
      row.promptEntryId &&
      !promptIndexes.has(row.promptEntryId)
    )
      promptIndexes.set(row.promptEntryId, index);
  }
  const owners = new Map<RenderRow, number>();
  const attachRun = (promptEntryId: string | undefined, end: number) => {
    if (!promptEntryId) return;
    const start = promptIndexes.get(promptEntryId);
    if (start === undefined || start >= end) return;
    for (let index = start + 1; index < end; index++) {
      const row = rows[index]!;
      if (row.timing || row.forkSnapshotBoundary) return;
    }
    for (let index = start; index <= end; index++) {
      const row = rows[index]!;
      if (!row.pendingPrompt) owners.set(row, rows[start]!.turn);
    }
  };
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    if (row.timing) attachRun(row.timing.promptEntryId, index);
  }
  if (running && timedTurn) attachRun(timedTurn.promptEntryId, rows.length - 1);
  const turns: Array<{ id: number; rows: RenderRow[] }> = [];
  for (const row of rows) {
    const id = owners.get(row) ?? row.turn;
    const current = turns.at(-1);
    if (current?.id === id) current.rows.push(row);
    else turns.push({ id, rows: [row] });
  }
  if (turns.length === 0 && running) turns.push({ id: 0, rows: [] });
  const confirmedTurn = activeCommandId
    ? turns.find((turn) =>
        turn.rows.some(
          (row) =>
            row.promptCommandId === activeCommandId ||
            (timedTurn?.promptEntryId &&
              row.promptEntryId === timedTurn.promptEntryId),
        ),
      )
    : undefined;
  let nativeTurnIndex = turns.length - 1;
  while (
    nativeTurnIndex >= 0 &&
    turns[nativeTurnIndex]!.id !== 0 &&
    !turns[nativeTurnIndex]!.rows.some(
      (row) => row.kind === "prompt" && !row.pendingPrompt,
    )
  ) {
    nativeTurnIndex--;
  }
  return {
    turns,
    activeTurn: confirmedTurn?.id ?? turns[nativeTurnIndex]?.id,
  };
}

function renderTurns(
  rows: RenderRow[],
  running: boolean,
  activeCommandId?: string,
  changesByPrompt?: Map<string, WebTurnChanges>,
  session?: WebSessionProjection,
  timedTurn?: ActiveTurn,
  onReviewTurn?: OpenTurnReview,
  observed = true,
  executionRunning = running,
  onOpenArtifactTab?: OpenArtifactTab,
) {
  const { turns, activeTurn } = groupConversationTurns(
    rows,
    executionRunning,
    activeCommandId,
    timedTurn,
  );
  return turns.map((turn) => (
    <ConversationTurn
      id={turn.id}
      rows={turn.rows}
      active={
        running &&
        turn.id === activeTurn &&
        !turn.rows.some((row) => row.forkSnapshotBoundary)
      }
      observed={observed}
      changes={
        executionRunning && turn.id === activeTurn
          ? undefined
          : changesByPrompt?.get(
              turn.rows.find(
                (row) => row.kind === "prompt" && !row.pendingPrompt,
              )?.promptEntryId ?? "",
            )
      }
      session={session}
      timedTurn={
        running &&
        turn.id === activeTurn &&
        !turn.rows.some((row) => row.forkSnapshotBoundary)
          ? timedTurn
          : undefined
      }
      onReviewTurn={onReviewTurn}
      onOpenArtifactTab={onOpenArtifactTab}
      key={`turn-group-${turn.rows[0]?.key}`}
    />
  ));
}

export { buildEntries, groupConversationTurns };

function captureReadingPosition(
  element: HTMLElement,
  pinned: boolean,
  session?: WebSessionProjection,
) {
  const viewportBounds = element.getBoundingClientRect();
  const top = viewportBounds.top;
  const candidates = Array.from(
    element.querySelectorAll<HTMLElement>(
      "[data-history-entry], [data-history-message], [data-history-result]",
    ),
  ).filter((item) => {
    const bounds = item.getBoundingClientRect();
    let visibleTop = Math.max(bounds.top, viewportBounds.top);
    let visibleBottom = Math.min(bounds.bottom, viewportBounds.bottom);
    for (
      let parent: HTMLElement | null = item;
      parent && parent !== element;
      parent = parent.parentElement
    ) {
      if (parent.hidden) return false;
      if (
        parent instanceof HTMLDetailsElement &&
        !parent.open &&
        parent !== item &&
        !parent.querySelector(":scope > summary")?.contains(item)
      )
        return false;
      if (parent === item) continue;
      const style = getComputedStyle(parent);
      if (!/^(auto|scroll|overlay|hidden|clip)$/.test(style.overflowY))
        continue;
      const clip = parent.getBoundingClientRect();
      visibleTop = Math.max(visibleTop, clip.top);
      visibleBottom = Math.min(visibleBottom, clip.bottom);
    }
    return visibleBottom > visibleTop;
  });
  const anchor = candidates.find(
    (item) =>
      !candidates.some((child) => child !== item && item.contains(child)),
  );
  const key =
    anchor?.dataset.historyResult ??
    anchor?.dataset.historyEntry ??
    anchor?.dataset.historyMessage;
  const owner = anchor?.dataset.historyResult ?? anchor?.dataset.historyMessage;
  let entryId = session?.entries.find(
    (entry) => entry.id === owner || entry.id === key,
  )?.id;
  if (!entryId && key)
    for (const entry of session?.entries ?? []) {
      if (
        key.startsWith(`${entry.id}-`) &&
        (!entryId || entry.id.length > entryId.length)
      )
        entryId = entry.id;
    }
  return {
    key: entryId ? key : undefined,
    entryId,
    offset: (anchor?.getBoundingClientRect().top ?? top) - top,
    scrollTop: element.scrollTop,
    pinned,
  };
}

function revealReadingAncestors(target: HTMLElement, root: HTMLElement) {
  let deferred = false;
  for (
    let parent = target.parentElement;
    parent && parent !== root;
    parent = parent.parentElement
  ) {
    if (parent instanceof HTMLDetailsElement) parent.open = true;
    if (parent.classList.contains("turn-response-body") && parent.hidden) {
      const toggle = Array.from(
        root.querySelectorAll<HTMLButtonElement>("button[aria-controls]"),
      ).find((button) =>
        button.getAttribute("aria-controls")?.split(" ").includes(parent!.id),
      );
      if (toggle) {
        toggle.click();
        deferred = true;
      }
    }
  }
  return deferred;
}

function readingAnchorTop(
  target: HTMLElement,
  root: HTMLElement,
  position?: Pick<ReadingPosition, "offset" | "scrollTop">,
) {
  target.scrollIntoView?.({
    block: "nearest",
    inline: "nearest",
    behavior: "instant",
  });
  if (position) {
    root.scrollTop = position.scrollTop;
    for (
      let parent = target.parentElement;
      parent && parent !== root;
      parent = parent.parentElement
    ) {
      if (
        !/^(auto|scroll|overlay)$/.test(getComputedStyle(parent).overflowY) ||
        parent.scrollHeight <= parent.clientHeight
      )
        continue;
      parent.scrollTop +=
        target.getBoundingClientRect().top -
        root.getBoundingClientRect().top -
        position.offset;
    }
  }
  return Math.max(
    0,
    root.scrollTop +
      target.getBoundingClientRect().top -
      root.getBoundingClientRect().top -
      (position?.offset ?? 24),
  );
}

function upwardInputReachesConversation(event: Event, root: HTMLElement) {
  return verticalInputReachesConversation(event, root, "up");
}

function verticalInputReachesConversation(
  event: Event,
  root: HTMLElement,
  direction: "up" | "down",
) {
  for (const node of event.composedPath()) {
    if (node === root) return true;
    if (!(node instanceof HTMLElement)) continue;
    const style = getComputedStyle(node);
    if (!/^(auto|scroll|overlay)$/.test(style.overflowY)) continue;
    if (
      (direction === "up"
        ? node.scrollTop
        : node.scrollHeight - node.clientHeight - node.scrollTop) > 0 ||
      /^(contain|none)$/.test(style.overscrollBehaviorY)
    )
      return false;
  }
  return false;
}

export function Transcript(props: TranscriptProps) {
  const { t } = useTranslation();
  const viewport = useRef<HTMLDivElement>(null);
  const conversationContent = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const lastScrollTop = useRef(0);
  const scrollInput = useRef<"up" | "down" | "pointer" | null>(null);
  useEffect(() => {
    const element = viewport.current;
    const end = () => {
      scrollInput.current = null;
    };
    element?.addEventListener("scrollend", end);
    return () => element?.removeEventListener("scrollend", end);
  }, []);
  const followFrame = useRef<number | null>(null);
  const cancelFollowing = useCallback(() => {
    if (followFrame.current !== null) cancelAnimationFrame(followFrame.current);
    followFrame.current = null;
  }, []);
  const followLatest = useCallback(
    (smooth: boolean) => {
      const element = viewport.current;
      if (!element) return;
      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)");
      const immediate = (top = element.scrollHeight) => {
        cancelFollowing();
        if (typeof element.scrollTo === "function")
          element.scrollTo({ top, behavior: "instant" });
        else element.scrollTop = top;
        lastScrollTop.current = element.scrollTop;
      };
      if (
        !smooth ||
        reduced?.matches ||
        document.visibilityState === "hidden" ||
        !element.clientHeight
      ) {
        immediate();
        return;
      }
      if (followFrame.current !== null) return;
      const gap =
        element.scrollHeight - element.clientHeight - element.scrollTop;
      if (gap <= 1 || gap > element.clientHeight) {
        immediate();
        return;
      }
      let previous = performance.now();
      const advance = (now: number) => {
        followFrame.current = null;
        if (!pinned.current || viewport.current !== element) return;
        if (reduced?.matches || document.visibilityState === "hidden") {
          immediate();
          return;
        }
        const target = Math.max(0, element.scrollHeight - element.clientHeight);
        const gap = target - element.scrollTop;
        if (gap <= 1) {
          immediate(target);
          return;
        }
        const elapsed = Math.min(64, Math.max(1, now - previous));
        previous = now;
        // This loop supplies easing; CSS smooth scrolling must not queue
        // another animation that survives cancellation of the next frame.
        immediate(
          element.scrollTop + Math.max(1, gap * (1 - Math.exp(-elapsed / 48))),
        );
        followFrame.current = requestAnimationFrame(advance);
      };
      followFrame.current = requestAnimationFrame(advance);
    },
    [cancelFollowing],
  );
  const touchY = useRef<number | undefined>(undefined);
  const savePositionTimer = useRef(0);
  const restorePending = useRef(props.readingRestorePending);
  restorePending.current = props.readingRestorePending;
  const [readingHistory, setReadingHistory] = useState(false);
  const reveal = useRef<AbortController | null>(null);
  const navigationObserved =
    props.activityObserved !== false && props.resultExposureEnabled !== false;
  const cancelReveal = useCallback(() => {
    reveal.current?.abort();
    reveal.current = null;
  }, []);
  const lastPath = useRef<string | undefined>(undefined);
  const lastScrollRequest = useRef(props.scrollToBottom);
  const prependAnchor = useRef<{
    key?: string;
    offset: number;
    scrollTop: number;
    scrollHeight: number;
  } | null>(null);
  const readingCache = useMemo<SessionReadingCache>(
    () => props.readingCache ?? new Map(),
    [props.readingCache],
  );
  const navigation = props.historyNavigation;
  const navigationKey = navigation
    ? JSON.stringify([
        navigation.sessionId,
        navigation.sessionPath,
        navigation.entryId,
        navigation.revision,
      ])
    : null;
  const lastNavigation = useRef<string | null>(null);
  const [highlightedNavigation, setHighlightedNavigation] =
    useState<WebHistoryAnchor | null>(null);
  const history = useSessionHistory(
    props.snapshot.selectedSession,
    {
      onAnchorChange: props.onHistoryAnchorChange,
      onRefresh: props.onRefreshHistory,
      preload:
        props.activityObserved !== false &&
        props.resultExposureEnabled !== false,
      beforePrepend: () => {
        const element = viewport.current;
        if (!element) return;
        prependAnchor.current = {
          ...captureReadingPosition(element, false, readingSession.current),
          scrollHeight: element.scrollHeight,
        };
        pinned.current = false;
      },
    },
    readingCache,
    navigation,
  );
  const selected = history.session;
  const readingSession = useRef(selected);
  readingSession.current = selected;
  const selectedId = selected?.id;
  const selectedPath = selected?.path;
  const selectedCwd = selected?.cwd;
  const highlightedEntry =
    highlightedNavigation &&
    highlightedNavigation.sessionId === selectedId &&
    highlightedNavigation.sessionPath === selectedPath
      ? highlightedNavigation.entryId
      : undefined;
  const hydrationScope = JSON.stringify([selectedId, selectedPath]);
  const {
    capture: captureAnchor,
    restore: restoreAnchor,
    clear: clearAnchor,
  } = useReadingAnchor(viewport, pinned, hydrationScope, lastScrollTop);
  useLayoutEffect(() => {
    void hydrationScope;
    return cancelFollowing;
  }, [hydrationScope, cancelFollowing]);
  const promptScope = JSON.stringify([
    props.snapshot.selectedSession?.id,
    props.snapshot.selectedSession?.path,
    props.snapshot.selectedSession?.history?.leafEntryId ??
      props.snapshot.selectedSession?.entries.at(-1)?.id,
  ]);
  useLayoutEffect(() => {
    void promptScope;
    void navigationKey;
    if (!navigationObserved) cancelReveal();
    return cancelReveal;
  }, [promptScope, navigationKey, navigationObserved, cancelReveal]);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element || !selectedId || !selectedPath) return;
    const save = () => {
      if (restorePending.current) return;
      rememberSessionReading(readingCache, hydrationScope, {
        position: captureReadingPosition(
          element,
          pinned.current,
          readingSession.current,
        ),
      });
    };
    window.addEventListener("pagehide", save);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") save();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(savePositionTimer.current);
      window.removeEventListener("pagehide", save);
      document.removeEventListener("visibilitychange", onVisibility);
      save();
    };
  }, [hydrationScope, readingCache, selectedId, selectedPath]);
  const previousHydrationScope = useRef(hydrationScope);
  const [hydratedMessages, setHydratedMessages] = useState<
    Record<string, string>
  >({});
  useLayoutEffect(() => {
    if (previousHydrationScope.current === hydrationScope) return;
    previousHydrationScope.current = hydrationScope;
    setHydratedMessages({});
  }, [hydrationScope]);
  const changesByPrompt = useMemo(
    () =>
      new Map(
        (selected?.entries ?? []).flatMap((entry) =>
          entry.turnChanges && entry.turnChanges.sessionId === selected?.id
            ? [[entry.turnChanges.promptEntryId, entry.turnChanges] as const]
            : [],
        ),
      ),
    [selected?.entries, selected?.id],
  );
  const lastHistoryReset = useRef(history.reset);
  const historyPaused = history.hasNewer || history.verifying;
  const active = isControlledSession(props.snapshot, selected);
  const selectedExecution =
    props.snapshot.selectedExecution?.sessionId === selected?.id &&
    props.snapshot.selectedExecution?.sessionPath === selected?.path
      ? props.snapshot.selectedExecution
      : undefined;
  const running =
    active && props.liveActiveTurn !== undefined
      ? props.liveRunning
      : (active && props.liveRunning) ||
        (selectedExecution
          ? selectedExecution.status === "running"
          : active && props.snapshot.runtime.status === "running");
  // The controlled view receives reconciled store state, including an explicit
  // null after retry end. Its last snapshot can still describe the prior retry.
  const retry =
    !historyPaused && running
      ? active && props.liveActiveTurn !== undefined
        ? (props.liveRetry ?? undefined)
        : selectedExecution
          ? selectedExecution.retry
          : active
            ? (props.liveRetry ?? undefined)
            : undefined
      : undefined;
  const activeTurn =
    active && props.liveActiveTurn !== undefined
      ? props.liveActiveTurn
      : selectedExecution
        ? selectedExecution.activeTurn
        : active
          ? props.snapshot.runtime.activeTurn
          : undefined;
  const presentation = useRef<TranscriptPresentationState & { scope: string }>({
    scope: hydrationScope,
    nativeRowKeys: new Map(),
    ambiguousTimingIds: new Set(),
  });
  if (presentation.current.scope !== hydrationScope)
    presentation.current = {
      scope: hydrationScope,
      nativeRowKeys: new Map(),
      ambiguousTimingIds: new Set(),
    };
  const { entries, projectedPrompts } = useMemo(
    () =>
      buildEntries(
        { ...props.snapshot, selectedSession: selected },
        historyPaused
          ? []
          : props.liveMessages.filter((entry) =>
              entry.optimistic
                ? entry.optimistic.sessionId === selected?.id &&
                  entry.optimistic.sessionPath === selected?.path
                : active,
            ),
        presentation.current,
      ),
    [props.snapshot, selected, active, historyPaused, props.liveMessages],
  );
  useEffect(() => {
    if (selected && projectedPrompts.length > 0)
      props.onPromptProjection?.(selected.id, selected.path, projectedPrompts);
  }, [selected, projectedPrompts, props.onPromptProjection]);

  useEffect(() => {
    const element = viewport.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      // Composer growth and window resizing must preserve bottom following.
      // Reading older messages still owns the scroll position.
      if (!pinned.current) {
        restoreAnchor();
        captureAnchor();
        return;
      }
      followLatest(running);
    });
    observer.observe(element);
    if (conversationContent.current)
      observer.observe(conversationContent.current);
    return () => observer.disconnect();
  }, [followLatest, running, restoreAnchor, captureAnchor]);

  const { rows, turns } = useMemo(() => {
    const records = recordedSubagents(entries.map((entry) => entry.message));
    const failures = providerFailures(
      entries,
      running && !historyPaused,
      Boolean(retry),
      activeTurn &&
        activeTurn.sessionId === selectedId &&
        activeTurn.sessionPath === selectedPath
        ? activeTurn
        : undefined,
    );
    const lastFinalError = [...failures.finalErrors].at(-1);
    let lastAssistantIndex = -1;
    for (let index = entries.length - 1; index >= 0; index--) {
      if (entries[index]!.message.role === "assistant") {
        lastAssistantIndex = index;
        break;
      }
    }
    const attemptContents = new Map<string, RenderRow[]>();
    let retryRowKey: string | undefined;
    const results = new Map<string, DisplayEntry>();
    const toolCallsById = new Map<
      string,
      Extract<WebMessagePart, { type: "toolCall" }>
    >();
    const pairedToolIds = new Set<string>();
    // The native execution snapshot reconstructs pending top-level calls.
    // Only the exact active controller owns Host-observed nested result bodies;
    // prefer those events and supplement calls whose start was not observed.
    const observedTools = active
      ? (props.snapshot.runtime.liveTools ?? [])
      : [];
    const pendingTools = selectedExecution?.liveTools ?? [];
    const liveTools = historyPaused
      ? []
      : [
          ...observedTools,
          ...pendingTools.filter(
            (item) =>
              !observedTools.some(
                (observed) => observed.call.id === item.call.id,
              ),
          ),
        ];
    entries.forEach((entry) => {
      const { message } = entry;
      if (message.role === "toolResult" && message.toolCallId)
        results.set(message.toolCallId, entry);
      message.parts?.forEach((part) => {
        if (part.type === "toolCall" && part.id) {
          toolCallsById.set(part.id, part);
          if (!["ask_user", "human_handoff"].includes(part.name))
            pairedToolIds.add(part.id);
        }
      });
    });
    const turnItems: TurnNavigationItem[] = [];
    let turn = 0;
    let latestUserPrompt: string | undefined;
    let latestUserIndex = -1;
    let lastUserIndex = -1;
    for (let index = entries.length - 1; index >= 0; index--) {
      if (entries[index]?.message.role === "user") {
        lastUserIndex = index;
        break;
      }
      if (
        entries[index]?.message.role === "custom" &&
        entries[index]?.message.customType === "openpi-setup-request"
      )
        break;
    }
    const lastAssistantByTurn = new Set<number>();
    let assistantCandidate = -1;
    entries.forEach(({ message }, index) => {
      if (
        message.role === "user" ||
        (message.role === "custom" &&
          message.customType === "openpi-setup-request")
      ) {
        if (assistantCandidate >= 0)
          lastAssistantByTurn.add(assistantCandidate);
        assistantCandidate = -1;
      } else if (message.role === "assistant" && message.content.trim())
        assistantCandidate = index;
    });
    if (assistantCandidate >= 0) lastAssistantByTurn.add(assistantCandidate);

    const rendered = entries.flatMap((entry, index): RenderRow[] => {
      const message = entry.message;
      if (entry.forkSnapshotBoundary)
        return [
          {
            key: entry.key,
            turn,
            kind: "custom",
            forkSnapshotBoundary: true,
            content: null,
          },
        ];
      if (entry.timing)
        return [
          {
            key: entry.key,
            turn,
            kind: "custom",
            timing: entry.timing,
            content: null,
          },
        ];
      if (entry.compaction)
        return [
          {
            key: entry.key,
            turn,
            kind: "process",
            content: <CompactionStatus compaction={{ state: "completed" }} />,
          },
        ];
      if (message.role === "custom") {
        if (message.customType === "openpi-web-command-handled") {
          const details = message.details;
          if (
            details &&
            typeof details === "object" &&
            "inputEntryId" in details &&
            typeof details.inputEntryId === "string"
          ) {
            return [
              {
                key: entry.key,
                turn,
                kind: "custom",
                commandHandledInputId: details.inputEntryId,
                commandHandledCommandId:
                  "commandId" in details &&
                  typeof details.commandId === "string"
                    ? details.commandId
                    : undefined,
                content: null,
              },
            ];
          }
          return [];
        }
        if (
          message.display === false ||
          ![
            "openpi-web-command-feedback",
            "openpi-setup-request",
            "openpi-setup-closed",
            "subagent-result",
            "workflow-result",
          ].includes(message.customType ?? "")
        )
          return [];
        if (message.customType === "openpi-setup-request") {
          latestUserPrompt = undefined;
          latestUserIndex = -1;
          turn++;
        }
        return [
          {
            key: entry.key,
            turn,
            kind: "custom",
            content: (
              <article
                className="message-row assistant detail-only"
                data-history-entry={entry.entryId ?? entry.key}
                tabIndex={-1}
              >
                <div className="message-content">
                  <CustomResult
                    message={message}
                    sessionId={selectedId ?? ""}
                    onInspectSubagent={props.onInspectSubagent}
                    fullSubagent={
                      props.snapshot.preferences.subagentResultDisplay ===
                      "full"
                    }
                  />
                </div>
              </article>
            ),
          },
        ];
      }
      if (message.role === "user") {
        latestUserPrompt = message.content;
        latestUserIndex = index;
        turn++;
        turnItems.push({
          entryId: entry.entryId ?? entry.key,
          title: Array.from(
            (message.content || t("attachedImage")).replace(/\s+/g, " ").trim(),
          )
            .slice(0, 240)
            .join(""),
        });
        const hydrationKey = entry.entryId
          ? JSON.stringify([selectedId, selectedPath, entry.entryId])
          : "";
        const hydrated = hydratedMessages[hydrationKey];
        const awaitingFull = Boolean(
          message.truncation?.visibleText && hydrated === undefined,
        );
        return [
          {
            key: entry.key,
            turn,
            kind: "prompt",
            pendingPrompt: Boolean(entry.optimistic),
            promptCommandId: entry.optimistic?.commandId ?? message.commandId,
            promptEntryId: entry.entryId,
            content: (
              <article
                className="message-row user"
                id={`turn-${turn}`}
                data-latest={index === lastUserIndex ? "true" : undefined}
                data-history-entry={entry.entryId ?? entry.key}
                data-history-highlighted={
                  (highlightedEntry && entry.entryId === highlightedEntry) ||
                  undefined
                }
                tabIndex={-1}
              >
                <div className="message-content">
                  <UserImageAttachments
                    message={message}
                    sessionId={selectedId}
                    path={selectedPath}
                    entryId={entry.entryId}
                  />
                  {(message.content || message.truncation?.visibleText) &&
                    (entry.entryId &&
                    selectedId &&
                    selectedPath &&
                    message.truncation?.visibleText ? (
                      <FullMessageText
                        key={`${selectedId}:${selectedPath}:${entry.entryId}`}
                        preview={message.content}
                        sessionId={selectedId}
                        sessionPath={selectedPath}
                        entryId={entry.entryId}
                        markdown={false}
                        fullText={hydrated}
                        onComplete={(text) =>
                          setHydratedMessages((current) => ({
                            ...current,
                            [hydrationKey]: text,
                          }))
                        }
                      />
                    ) : (
                      <UserMessageContent content={message.content} />
                    ))}
                </div>
                <MessageActions
                  content={hydrated ?? message.content}
                  editable={
                    active &&
                    !running &&
                    Boolean(
                      props.forkAvailable &&
                        props.onEdit &&
                        entry.entryId &&
                        selectedId &&
                        selectedPath &&
                        !entry.optimistic,
                    ) &&
                    !awaitingFull
                  }
                  copyRequiresFull={awaitingFull}
                  timestamp={entry.timestamp}
                  onResend={(content) =>
                    props.onEdit && entry.entryId && selectedId && selectedPath
                      ? props.onEdit(
                          {
                            sessionId: selectedId,
                            sessionPath: selectedPath,
                            entryId: entry.entryId,
                          },
                          content,
                        )
                      : Promise.resolve(false)
                  }
                  onFork={
                    entry.entryId &&
                    selectedId &&
                    selectedPath &&
                    props.onFork &&
                    !entry.optimistic
                      ? () =>
                          props.onFork!({
                            sessionId: selectedId,
                            sessionPath: selectedPath,
                            entryId: entry.entryId!,
                          })
                      : undefined
                  }
                  canFork={active && !running && props.forkAvailable}
                  forkPending={props.forkPending}
                />
              </article>
            ),
          },
        ];
      }
      if (message.role === "assistant") {
        const landmark = turnItems.at(-1);
        if (landmark && message.content.trim())
          landmark.reply = Array.from(
            message.content.replace(/\s+/g, " ").trim(),
          )
            .slice(0, 240)
            .join("");
        const detailRows: RenderRow[] = [];
        const parts = message.parts ?? [];
        const searches = message.webSearch ?? [];
        const searchPosition = (search: (typeof searches)[number]) =>
          Math.min(parts.length, search.beforePartIndex ?? 0);
        const appendSearches = (beforePartIndex: number) => {
          for (const [searchIndex, search] of searches.entries()) {
            if (searchPosition(search) !== beforePartIndex) continue;
            const status =
              search.status === "completed"
                ? "done"
                : search.status === "failed"
                  ? "error"
                  : "warn";
            detailRows.push({
              key: `${entry.key}-native-search-${searchIndex}`,
              turn,
              kind: "process",
              processType: "tool",
              processToolName: "web_search",
              processPreview: search.query,
              processStatus: status,
              error: search.status === "failed",
              content: (
                <article
                  className="message-row assistant detail-only"
                  data-history-entry={`${entry.entryId ?? entry.key}-native-search-${searchIndex}-body`}
                  data-history-message={entry.entryId ?? entry.key}
                  tabIndex={-1}
                >
                  <div className="message-content">
                    <EvidenceDetails
                      body={search.query}
                      icon={<Globe />}
                      name="web_search"
                      summary={search.query}
                      status={status}
                    />
                  </div>
                </article>
              ),
            });
          }
        };
        const lastVisiblePart = parts.reduce(
          (last, part, partIndex) =>
            (part.type === "thinking" || part.type === "text") &&
            !part.text.trim()
              ? last
              : partIndex,
          -1,
        );
        const lastTextIndex = parts.reduce(
          (last, part, partIndex) => (part.type === "text" ? partIndex : last),
          -1,
        );
        const recoverable = Boolean(
          entry.entryId &&
            selectedId &&
            selectedPath &&
            message.truncation?.visibleText,
        );
        const fullPreview = message.content;
        const hydrationKey = entry.entryId
          ? JSON.stringify([selectedId, selectedPath, entry.entryId])
          : "";
        const hydrated = hydratedMessages[hydrationKey];
        const awaitingFull = Boolean(
          message.truncation?.visibleText && hydrated === undefined,
        );
        const appendText = (text: string, key: string, actions: boolean) => {
          if (recoverable && !actions) return;
          if (!recoverable && !text.trim()) return;
          const streaming =
            actions &&
            !historyPaused &&
            !retry &&
            props.activityObserved !== false &&
            running &&
            selectedExecution?.compaction?.state !== "running" &&
            !message.stopReason &&
            index === entries.length - 1 &&
            lastVisiblePart === lastTextIndex;
          const finalResponse =
            actions &&
            lastAssistantByTurn.has(index) &&
            !streaming &&
            (message.stopReason === "stop" ||
              message.stopReason === "length" ||
              message.stopReason === "error" ||
              message.stopReason === "aborted" ||
              (!running &&
                !message.parts?.some((part) => part.type === "toolCall")));
          detailRows.push({
            key,
            turn,
            kind: "response",
            responseEntryId: entry.entryId,
            final:
              actions &&
              (message.stopReason === "stop" ||
                message.stopReason === "length"),
            content: (
              <article
                className={`message-row assistant response${finalResponse ? " final-response" : ""}`}
                data-streaming={streaming || undefined}
                data-history-message={entry.entryId ?? entry.key}
                data-history-highlighted={
                  (highlightedEntry && entry.entryId === highlightedEntry) ||
                  undefined
                }
                tabIndex={-1}
                data-history-entry={
                  entry.entryId
                    ? `${entry.entryId}-${key.slice(entry.key.length + 1)}`
                    : key
                }
              >
                <div className="message-content">
                  {recoverable &&
                  selectedId &&
                  selectedPath &&
                  entry.entryId ? (
                    <FullMessageText
                      key={`${selectedId}:${selectedPath}:${entry.entryId}`}
                      preview={fullPreview}
                      sessionId={selectedId}
                      sessionPath={selectedPath}
                      entryId={entry.entryId}
                      markdown
                      fullText={hydrated}
                      onComplete={(text) =>
                        setHydratedMessages((current) => ({
                          ...current,
                          [hydrationKey]: text,
                        }))
                      }
                    />
                  ) : (
                    <Markdown key={hydrationScope} streaming={streaming}>
                      {text}
                    </Markdown>
                  )}
                </div>
                {finalResponse && (
                  <MessageActions
                    content={hydrated ?? message.content}
                    editable={false}
                    copyRequiresFull={awaitingFull}
                    timestamp={entry.timestamp}
                    onResend={props.onResend}
                    onRegenerate={
                      landmark?.entryId &&
                      selectedId &&
                      selectedPath &&
                      props.onRegenerate &&
                      !entry.optimistic &&
                      !message.isError &&
                      (message.stopReason === "stop" ||
                        message.stopReason === "length")
                        ? () =>
                            props.onRegenerate!({
                              sessionId: selectedId,
                              sessionPath: selectedPath,
                              entryId: landmark.entryId,
                            })
                        : undefined
                    }
                    onFork={
                      entry.entryId &&
                      selectedId &&
                      selectedPath &&
                      props.onFork
                        ? () =>
                            props.onFork!({
                              sessionId: selectedId,
                              sessionPath: selectedPath,
                              entryId: entry.entryId!,
                            })
                        : undefined
                    }
                    canFork={active && !running && props.forkAvailable}
                    forkPending={props.forkPending}
                  />
                )}
              </article>
            ),
          });
        };
        message.parts?.forEach((part, partIndex) => {
          appendSearches(partIndex);
          if (
            part.type === "text" &&
            (parts[partIndex - 1]?.type !== "text" ||
              searches.some((search) => searchPosition(search) === partIndex))
          ) {
            let text = part.text;
            let end = partIndex + 1;
            while (
              parts[end]?.type === "text" &&
              !searches.some((search) => searchPosition(search) === end)
            ) {
              const next = parts[end];
              if (next?.type === "text") text += next.text;
              end++;
            }
            appendText(
              text,
              `${entry.key}-text-${partIndex}`,
              end > lastTextIndex,
            );
          }
          // Some providers return only an opaque reasoning signature. An
          // empty part is not a visible reasoning note or disclosure body.
          if (part.type === "thinking" && part.text.trim()) {
            const current =
              !historyPaused &&
              !retry &&
              !message.stopReason &&
              selectedExecution?.compaction?.state !== "running" &&
              running &&
              index === entries.length - 1 &&
              partIndex === lastVisiblePart;
            const status = current
              ? props.activityObserved === false
                ? "unknown"
                : "running"
              : "done";
            detailRows.push({
              key: `${entry.key}-thinking-${partIndex}`,
              turn,
              kind: "process",
              processType: "thinking",
              processPreview: thinkingPreview(part.text, status === "running"),
              processStatus: status,
              content: (
                <article
                  className="message-row assistant detail-only"
                  data-history-entry={`${entry.entryId ?? entry.key}-thinking-${partIndex}-body`}
                  data-history-message={entry.entryId ?? entry.key}
                  data-history-highlighted={
                    (highlightedEntry && entry.entryId === highlightedEntry) ||
                    undefined
                  }
                  tabIndex={-1}
                >
                  <div className="message-content">
                    <ThinkingEvidence
                      key={JSON.stringify([
                        selectedId,
                        selectedPath,
                        entry.key,
                        partIndex,
                      ])}
                      body={part.text}
                      truncated={part.textTruncated}
                      source={
                        entry.entryId &&
                        selectedId &&
                        selectedPath &&
                        part.sourcePartIndex !== undefined
                          ? {
                              sessionId: selectedId,
                              sessionPath: selectedPath,
                              entryId: entry.entryId,
                              partIndex: part.sourcePartIndex,
                            }
                          : undefined
                      }
                      status={status}
                      level={
                        status === "running"
                          ? props.snapshot.thinking?.level
                          : undefined
                      }
                      duration={displayedThinkingDuration(
                        entry,
                        props.thinkingDurations,
                      )}
                      defaultOpen={
                        props.snapshot.preferences.expandThinking === true
                      }
                    />
                  </div>
                </article>
              ),
            });
          }
          if (part.type === "toolCall") {
            const outer = part;
            const outerLive = liveTools.find(
              (item) => item.call.id === outer.id,
            );
            const outerResultEntry = outer.id
              ? results.get(outer.id)
              : undefined;
            const outerResult = outerResultEntry?.message ?? outerLive?.result;
            const projection = codemodeChildren(
              outer,
              outerResult,
              // Child inspection can retain a nested start as its own row.
              // Project only calls without an independent transcript row.
              liveTools.filter(
                (item) => !pairedToolIds.has(item.call.id ?? ""),
              ),
              outerResultEntry ? undefined : outerLive?.state,
            );
            const projectedTools: {
              call: typeof part;
              child?: CodemodeChild;
            }[] = projection
              ? [
                  ...projection.children.map((child) => ({
                    call: child.call,
                    child,
                  })),
                  ...(projection.showWrapper ? [{ call: outer }] : []),
                ]
              : [{ call: outer }];
            for (const [
              projectedIndex,
              { call: part, child },
            ] of projectedTools.entries()) {
              const defaultOpen = part.name.startsWith("subagent")
                ? props.snapshot.preferences.subagentResultDisplay === "full"
                : part.name === "bash"
                  ? props.snapshot.preferences.bashToolDisplay === "full"
                  : part.name === "write" || part.name === "edit"
                    ? props.snapshot.preferences.fileMutationDisplay === "full"
                    : false;
              const live = part.id
                ? liveTools.find((item) => item.call.id === part.id)
                : undefined;
              const persistedResultEntry = child
                ? outerResultEntry
                : part.id
                  ? results.get(part.id)
                  : undefined;
              const persistedResult = child
                ? undefined
                : persistedResultEntry?.message;
              const result = child
                ? child.result
                : (persistedResult ?? live?.result);
              const liveState = child
                ? child.state
                : persistedResult
                  ? undefined
                  : live?.state;
              const nativeStatus = child
                ? child.state === "returned"
                  ? "done"
                  : child.state === "failed"
                    ? "error"
                    : child.state === "cancelled" || child.state === "timed_out"
                      ? "warn"
                      : child.state
                : resultStatus(result, liveState);
              const status =
                props.activityObserved === false && nativeStatus === "running"
                  ? "unknown"
                  : nativeStatus;
              const rawEvidence =
                projection &&
                projectedIndex === projectedTools.length - 1 &&
                !projection.showWrapper ? (
                  <details className="evidence-raw">
                    <summary>{t("toolCodemodeDetails")}</summary>
                    <pre>{evidenceText(outer.arguments).text}</pre>
                    <pre>{evidenceText(outerResult?.content ?? "").text}</pre>
                  </details>
                ) : null;
              const card =
                part.name === "plan_ready" &&
                result &&
                planPresentation(result) ? (
                  <PlanCard
                    key={`${entry.key}-${part.id || partIndex}-plan`}
                    result={result}
                    sessionId={selectedId}
                    sessionPath={selectedPath}
                    entryId={persistedResultEntry?.entryId}
                    onReference={active ? props.onReferencePlan : undefined}
                    onOpenPlanPreview={props.onOpenPlanPreview}
                  />
                ) : isEvidenceTool(part.name) &&
                  (!child?.outputMissing || result?.outputUnavailable) ? (
                  <ToolEvidence
                    key={`${entry.key}-${part.id || partIndex}-evidence`}
                    call={part}
                    result={result}
                    liveState={liveState}
                    observed={props.activityObserved}
                    cwd={selectedCwd}
                    defaultOpen={defaultOpen}
                    onOpenArtifactTab={props.onOpenArtifactTab}
                  >
                    {rawEvidence}
                  </ToolEvidence>
                ) : child?.outputMissing ? null : (
                  familyCard(part, result, {
                    sessionId: selectedId ?? "",
                    subagents: active
                      ? props.snapshot.runtime.capabilities.subagents?.items
                      : undefined,
                    workflows: active
                      ? props.snapshot.runtime.capabilities.workflows?.items
                      : undefined,
                    records,
                    onInspectSubagent: props.onInspectSubagent,
                    liveState,
                    defaultOpen,
                    observed: props.activityObserved !== false,
                  })
                );
              const args = toolArguments(part);
              const { Icon, action } = toolActivity(part.name);
              const target =
                action === "agent"
                  ? subagentTargets(args, record(result?.details))
                      .map((id) =>
                        subagentTitle(
                          id,
                          active
                            ? props.snapshot.runtime.capabilities.subagents
                                ?.items
                            : undefined,
                          records,
                        ),
                      )
                      .join(t("toolGroupSeparator"))
                  : toolActivityTarget(part.name, args);
              const toolIcon = (
                <Icon key={`${entry.key}-${part.id || partIndex}-icon`} />
              );
              detailRows.push({
                key: `${entry.key}-tool-${part.id || partIndex}`,
                turn,
                kind:
                  part.name === "plan_ready" &&
                  result &&
                  planPresentation(result)
                    ? "response"
                    : card &&
                        (part.name === "subagent_spawn" ||
                          part.name === "workflow")
                      ? "custom"
                      : "process",
                processType: /^(subagent|workflow)/u.test(part.name)
                  ? "activity"
                  : "tool",
                processToolName: part.name,
                processPreview: target.split("\n").find(Boolean),
                processStatus: status,
                error: status === "error",
                content: (
                  <article
                    className="message-row assistant detail-only"
                    data-history-message={entry.entryId ?? entry.key}
                    data-history-result={persistedResultEntry?.entryId}
                    data-history-highlighted={
                      (highlightedEntry &&
                        (entry.entryId === highlightedEntry ||
                          persistedResultEntry?.entryId ===
                            highlightedEntry)) ||
                      undefined
                    }
                    tabIndex={-1}
                  >
                    <div className="message-content">
                      {card || (
                        <EvidenceDetails
                          body={
                            part.name === "bash" &&
                            typeof args.command === "string"
                              ? args.command
                              : part.arguments
                          }
                          icon={toolIcon}
                          name={part.name || "tool"}
                          summary={
                            action === "search" && typeof args.path === "string"
                              ? t("toolSearchTarget", {
                                  path: args.path,
                                  pattern: toolSummary(part.name, args),
                                })
                              : toolSummary(part.name, args)
                          }
                          output={
                            child
                              ? (child.error ?? result?.content)
                              : part.id && pairedToolIds.has(part.id)
                                ? result?.content
                                : undefined
                          }
                          outputUnavailable={result?.outputUnavailable}
                          status={status}
                          evidenceState={
                            props.activityObserved === false &&
                            child?.state === "running"
                              ? "unknown"
                              : child?.state
                          }
                          rawDetails={
                            projection?.showWrapper && part.id === outer.id
                              ? outerResult?.details
                              : undefined
                          }
                          note={
                            child?.outputMissing
                              ? t(
                                  child.argumentsOmitted
                                    ? "toolNestedArgumentsMissing"
                                    : "toolNestedOutputMissing",
                                )
                              : undefined
                          }
                          snapshotMissingResult={result?.forkSnapshotToolResult}
                          defaultOpen={defaultOpen}
                        >
                          {rawEvidence}
                        </EvidenceDetails>
                      )}
                      {projection?.incomplete &&
                        projectedIndex === projectedTools.length - 1 && (
                          <p className="evidence-note" role="status">
                            {t("toolNestedIncomplete")}
                          </p>
                        )}
                      {card && !isEvidenceTool(part.name) && rawEvidence}
                      {!child &&
                        live?.parentToolCallId &&
                        !pairedToolIds.has(live.parentToolCallId) && (
                          <p className="evidence-note">
                            {t("toolNestedParentUnavailable")}
                          </p>
                        )}
                    </div>
                  </article>
                ),
              });
            }
          }
        });
        appendSearches(parts.length);
        if (lastTextIndex < 0)
          appendText(message.content, `${entry.key}-answer`, true);
        if (
          message.stopReason === "error" &&
          !failures.finalErrors.has(index)
        ) {
          attemptContents.set(entry.key, [...detailRows]);
          detailRows.length = 0;
        }
        const attempts = failures.groups.get(index);
        if (attempts) {
          if (attempts.state === "retrying" && retry)
            retryRowKey = `${attempts.attempts[0]!.key}-attempts`;
          detailRows.push({
            key: `${attempts.attempts[0]!.key}-attempts`,
            turn,
            kind: "outcome",
            outcome:
              attempts.state === "interrupted" ? "interrupted" : undefined,
            content: (
              <article className="message-row assistant outcome-row">
                <ProviderAttempts
                  state={attempts.state}
                  retry={attempts.state === "retrying" ? retry : undefined}
                  observed={
                    props.activityObserved !== false &&
                    selectedExecution?.status !== "unknown"
                  }
                  attempts={attempts.attempts.map((attempt) => ({
                    entry: attempt,
                    content: attemptContents.get(attempt.key),
                  }))}
                />
              </article>
            ),
          });
        }
        if (
          failures.finalErrors.has(index) ||
          message.stopReason === "aborted"
        ) {
          const failed = message.stopReason === "error";
          const retryPrompt =
            latestUserIndex === lastUserIndex &&
            index === lastFinalError &&
            index === lastAssistantIndex
              ? latestUserPrompt
              : undefined;
          detailRows.push({
            key: `${entry.key}-outcome`,
            turn,
            kind: "outcome",
            error: failed,
            outcome: failed ? "failed" : "interrupted",
            content: (
              <article className="message-row assistant outcome-row">
                <ProviderOutcome
                  failed={failed}
                  error={message.errorMessage}
                  retryPrompt={retryPrompt}
                  retryEntryId={entry.entryId}
                  canRetry={active && !historyPaused && !running}
                  onRetry={props.onResend}
                />
              </article>
            ),
          });
        } else if (
          message.stopReason === "stop" ||
          message.stopReason === "length"
        ) {
          detailRows.push({
            key: `${entry.key}-completed`,
            turn,
            kind: "outcome",
            outcome: "completed",
            content: null,
          });
        }
        return detailRows;
      }
      if (message.role === "toolResult") {
        if (message.toolCallId && pairedToolIds.has(message.toolCallId))
          return [];
        if (planPresentation(message))
          return [
            {
              key: entry.key,
              turn,
              kind: "response",
              content: (
                <article
                  className="message-row assistant detail-only"
                  data-history-message={entry.entryId ?? entry.key}
                  data-history-highlighted={
                    (highlightedEntry && entry.entryId === highlightedEntry) ||
                    undefined
                  }
                  tabIndex={-1}
                >
                  <div className="message-content">
                    <PlanCard
                      result={message}
                      sessionId={selectedId}
                      sessionPath={selectedPath}
                      entryId={entry.entryId}
                      onReference={active ? props.onReferencePlan : undefined}
                      onOpenPlanPreview={props.onOpenPlanPreview}
                    />
                  </div>
                </article>
              ),
            },
          ];
        const family = message.toolName?.startsWith("subagent")
          ? "subagent"
          : message.toolName?.startsWith("workflow")
            ? "workflow"
            : null;
        const nativeStatus = resultStatus(message);
        const status =
          props.activityObserved === false && nativeStatus === "running"
            ? "unknown"
            : nativeStatus;
        const toolName = message.toolName || "tool";
        const defaultOpen =
          family === "subagent"
            ? props.snapshot.preferences.subagentResultDisplay === "full"
            : toolName === "bash"
              ? props.snapshot.preferences.bashToolDisplay === "full"
              : toolName === "write" || toolName === "edit"
                ? props.snapshot.preferences.fileMutationDisplay === "full"
                : false;
        const { Icon } = toolActivity(toolName);
        const icon = <Icon key={`${entry.key}-icon`} />;
        const content =
          toolName === "ask_user" ? (
            <AskQuestionCard
              key={`${entry.key}-ask`}
              call={
                message.toolCallId
                  ? toolCallsById.get(message.toolCallId)
                  : undefined
              }
              result={message}
            />
          ) : family === "subagent" && !message.forkSnapshotToolResult ? (
            familyCard(
              {
                type: "toolCall",
                id: message.toolCallId,
                name: toolName,
                arguments: "{}",
              },
              message,
              {
                sessionId: selectedId ?? "",
                subagents: active
                  ? props.snapshot.runtime.capabilities.subagents?.items
                  : undefined,
                records,
                onInspectSubagent: props.onInspectSubagent,
                defaultOpen,
                observed: props.activityObserved !== false,
              },
            )
          ) : family && !message.forkSnapshotToolResult ? (
            <ActivityCard
              key={`${entry.key}-card`}
              family={family}
              title={`${toolName.replaceAll("_", " ")} · ${compactSummary(message.content)}`}
              body={message.content}
              status={status}
              defaultOpen={defaultOpen}
            />
          ) : isEmptyToolOutput(message.content) &&
            !message.outputUnavailable &&
            !message.forkSnapshotToolResult ? (
            <div className="tool-line-empty" key={`${entry.key}-empty`}>
              <span className="tool-icon">{icon}</span>
              <span className="tool-name">{toolName}</span>
              <span className="tool-summary">{t("noOutput")}</span>
              <StatusMark status={status} />
            </div>
          ) : (
            <EvidenceDetails
              key={`${entry.key}-evidence`}
              body={message.content}
              icon={icon}
              name={toolName}
              summary={
                isEvidenceTool(toolName)
                  ? t("toolArgumentsUnavailable")
                  : compactSummary(message.content)
              }
              outputUnavailable={message.outputUnavailable}
              status={status}
              snapshotMissingResult={message.forkSnapshotToolResult}
              defaultOpen={defaultOpen}
            />
          );
        return [
          {
            key: entry.key,
            turn,
            // Human answers are settled evidence, outside moving process groups.
            kind:
              toolName === "ask_user" || toolName === "human_handoff"
                ? "response"
                : "process",
            processType: family ? "activity" : "tool",
            processToolName: toolName,
            processStatus: status,
            error: status === "error",
            content: (
              <article
                className="message-row assistant detail-only"
                data-history-entry={`${entry.entryId ?? entry.key}-body`}
                data-history-message={entry.entryId ?? entry.key}
                data-history-highlighted={
                  (highlightedEntry && entry.entryId === highlightedEntry) ||
                  undefined
                }
                tabIndex={-1}
              >
                <div className="message-content">{content}</div>
              </article>
            ),
          },
        ];
      }
      return [];
    });
    let nativeEnd = rendered.length;
    while (nativeEnd > 0 && rendered[nativeEnd - 1]!.pendingPrompt) nativeEnd--;
    const pendingPreviews = rendered.length - nativeEnd;
    const nativeTurn = rendered[nativeEnd - 1]?.turn ?? 0;
    if (retry && !retryRowKey) {
      retryRowKey = "native-retry";
      rendered.splice(nativeEnd, 0, {
        key: "native-retry",
        turn: nativeTurn,
        kind: "outcome",
        content: (
          <article className="message-row assistant outcome-row">
            <ProviderAttempts
              attempts={[]}
              state="retrying"
              retry={retry}
              observed={
                props.activityObserved !== false &&
                selectedExecution?.status !== "unknown"
              }
            />
          </article>
        ),
      });
    }
    const compaction = !historyPaused && selectedExecution?.compaction;
    if (compaction && compaction.state !== "completed") {
      const retryIndex = rendered.findIndex((row) => row.key === retryRowKey);
      const compactionRow: RenderRow = {
        key: `native-compaction-${compaction.startedAt ?? compaction.state}`,
        turn: rendered[retryIndex]?.turn ?? nativeTurn,
        kind: "custom",
        content: (
          <CompactionStatus
            compaction={compaction}
            observed={
              props.activityObserved !== false &&
              selectedExecution?.status !== "unknown"
            }
          />
        ),
      };
      // Keep the current compaction before the observed reconnect status.
      // Completed compactions continue to use Pi's chronological entries.
      rendered.splice(
        retryIndex < 0 ? nativeEnd : retryIndex,
        0,
        compactionRow,
      );
      if (compaction.state === "failed" && compaction.errorMessage)
        rendered.splice(rendered.length - pendingPreviews, 0, {
          key: "native-compaction-error",
          turn: compactionRow.turn,
          kind: "custom",
          content: (
            <article className="message-row assistant outcome-row">
              <ErrorNotice
                label={t("compactionFailed")}
                message={compaction.errorMessage}
              />
            </article>
          ),
        });
    }
    return { rows: rendered, turns: turnItems };
  }, [
    active,
    activeTurn,
    running,
    selectedExecution,
    retry,
    props.activityObserved,
    historyPaused,
    entries,
    props.onResend,
    props.onEdit,
    props.onRegenerate,
    props.onFork,
    props.forkAvailable,
    props.forkPending,
    props.onInspectSubagent,
    props.onReferencePlan,
    props.onOpenPlanPreview,
    props.onOpenArtifactTab,
    props.snapshot.runtime.capabilities.subagents,
    props.snapshot.runtime.capabilities.workflows?.items,
    props.snapshot.preferences.expandThinking,
    props.snapshot.preferences.subagentResultDisplay,
    props.snapshot.preferences.bashToolDisplay,
    props.snapshot.preferences.fileMutationDisplay,
    props.snapshot.thinking?.level,
    props.thinkingDurations,
    props.snapshot.runtime.liveTools,
    selectedId,
    selectedPath,
    selectedCwd,
    hydratedMessages,
    hydrationScope,
    highlightedEntry,
    t,
  ]);

  const promptNavigation = usePromptNavigation(
    props.snapshot.selectedSession,
    turns,
    navigationObserved,
  );
  const navigateTurn = useCallback(
    async (entryId: string, scrub = false) => {
      cancelReveal();
      if (!navigationObserved || !selectedId || !selectedPath) return false;
      const element = viewport.current;
      const target = Array.from(
        element?.querySelectorAll<HTMLElement>("[data-history-entry]") ?? [],
      ).find((item) => item.dataset.historyEntry === entryId);
      if (element && target) {
        scrollInput.current = null;
        clearAnchor();
        pinned.current = false;
        setReadingHistory(true);
        setHighlightedNavigation({
          sessionId: selectedId,
          sessionPath: selectedPath,
          entryId,
        });
        const top = Math.max(
          0,
          element.scrollTop +
            target.getBoundingClientRect().top -
            element.getBoundingClientRect().top -
            16,
        );
        const reducedMotion = window.matchMedia?.(
          "(prefers-reduced-motion: reduce)",
        ).matches;
        element.scrollTo?.({
          top,
          behavior: scrub || reducedMotion ? "instant" : "smooth",
        });
        if (typeof element.scrollTo !== "function") element.scrollTop = top;
        lastScrollTop.current = element.scrollTop;
        captureAnchor();
        target.focus({ preventScroll: true });
        return true;
      }
      if (scrub) return;
      if (!props.onNavigateToMessage) return false;
      const controller = new AbortController();
      reveal.current = controller;
      const result = await props.onNavigateToMessage(
        { sessionId: selectedId, sessionPath: selectedPath, entryId },
        controller.signal,
      );
      if (controller.signal.aborted || reveal.current !== controller) return;
      reveal.current = null;
      return result;
    },
    [
      cancelReveal,
      captureAnchor,
      clearAnchor,
      navigationObserved,
      selectedId,
      selectedPath,
      props.onNavigateToMessage,
    ],
  );

  useLayoutEffect(() => {
    // Streamed content can grow without changing message keys.
    void entries;
    const element = viewport.current;
    if (!element || !selected) return;
    const identity = sessionReadingScope(selected);
    const identityChanged = lastPath.current !== identity;
    const historyChanged = lastHistoryReset.current !== history.reset;
    const changed = identityChanged || historyChanged;
    lastHistoryReset.current = history.reset;
    const requested = lastScrollRequest.current !== props.scrollToBottom;
    lastScrollRequest.current = props.scrollToBottom;
    if (
      navigation &&
      navigationKey !== lastNavigation.current &&
      navigation.sessionId === selected.id &&
      navigation.sessionPath === selected.path
    ) {
      pinned.current = false;
      prependAnchor.current = null;
      lastPath.current = identity;
      return;
    }
    if (requested && history.engaged) {
      prependAnchor.current = null;
      history.resetToLatest();
      return;
    }
    const restored =
      identityChanged && !historyChanged && !requested
        ? readingCache.get(identity)?.position
        : undefined;
    const restoredInWindow =
      restored?.key &&
      Array.from(
        element.querySelectorAll<HTMLElement>(
          "[data-history-entry], [data-history-message], [data-history-result]",
        ),
      ).some(
        (item) =>
          item.dataset.historyEntry === restored.key ||
          item.dataset.historyMessage === restored.key ||
          item.dataset.historyResult === restored.key,
      );
    const saved =
      prependAnchor.current ??
      (restored &&
      !restored.pinned &&
      (!restorePending.current || restoredInWindow)
        ? { ...restored, scrollHeight: element.scrollHeight }
        : null);
    prependAnchor.current = null;
    if (saved && (!changed || restored) && !requested) {
      const candidates = Array.from(
        element.querySelectorAll<HTMLElement>(
          "[data-history-entry], [data-history-message], [data-history-result]",
        ),
      );
      const anchor =
        saved.key === undefined
          ? undefined
          : (candidates.find(
              (item) => item.dataset.historyEntry === saved.key,
            ) ??
            candidates
              .reverse()
              .find(
                (item) =>
                  item.dataset.historyMessage === saved.key ||
                  item.dataset.historyResult === saved.key,
              ));
      pinned.current = false;
      scrollInput.current = null;
      clearAnchor();
      setReadingHistory(true);
      lastPath.current = identity;
      const locate = () => {
        if (anchor && !element.contains(anchor)) return;
        if (prependAnchor.current === saved) prependAnchor.current = null;
        const top = anchor
          ? readingAnchorTop(anchor, element, saved)
          : saved.scrollTop + element.scrollHeight - saved.scrollHeight;
        if (typeof element.scrollTo === "function")
          element.scrollTo({ top, behavior: "instant" });
        else element.scrollTop = top;
        lastScrollTop.current = element.scrollTop;
        captureAnchor();
      };
      if (anchor && revealReadingAncestors(anchor, element)) {
        // The elapsed disclosure is React-owned; measure after its native toggle.
        prependAnchor.current = saved;
        const frame = requestAnimationFrame(locate);
        return () => cancelAnimationFrame(frame);
      }
      locate();
      return;
    }
    if (changed || requested || pinned.current) {
      pinned.current = true;
      setReadingHistory(false);
      followLatest(running && !changed && !requested);
    }
    lastPath.current = identity;
  }, [
    selected,
    entries,
    history.reset,
    history.engaged,
    history.resetToLatest,
    props.scrollToBottom,
    readingCache,
    navigation,
    navigationKey,
    followLatest,
    captureAnchor,
    clearAnchor,
    running,
  ]);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (
      !element ||
      !selected ||
      !navigation ||
      navigationKey === lastNavigation.current ||
      navigation.sessionId !== selected.id ||
      navigation.sessionPath !== selected.path
    )
      return;
    const candidates = Array.from(
      element.querySelectorAll<HTMLElement>(
        "[data-history-entry], [data-history-message], [data-history-result]",
      ),
    );
    const matches = candidates.filter(
      (item) =>
        item.dataset.historyEntry === navigation.entryId ||
        item.dataset.historyMessage === navigation.entryId ||
        item.dataset.historyResult === navigation.entryId,
    );
    const restoredTarget = navigation.restorePosition?.key
      ? (candidates.find(
          (item) =>
            item.dataset.historyEntry === navigation.restorePosition!.key,
        ) ??
        [...candidates]
          .reverse()
          .find(
            (item) =>
              item.dataset.historyMessage === navigation.restorePosition!.key ||
              item.dataset.historyResult === navigation.restorePosition!.key,
          ))
      : undefined;
    const target =
      restoredTarget ??
      matches.find((item) => item.classList.contains("response")) ??
      matches.find(
        (item) =>
          item.dataset.historyMessage === navigation.entryId ||
          item.dataset.historyResult === navigation.entryId,
      ) ??
      matches[0];
    if (!target) return;
    scrollInput.current = null;
    clearAnchor();
    // Native details retain their disclosure state; reveal only the ancestors
    // needed to make this particular message reachable.
    revealReadingAncestors(target, element);
    const locate = () => {
      if (
        !element.contains(target) ||
        (navigation.restorePosition && lastNavigation.current === navigationKey)
      )
        return;
      const top = readingAnchorTop(
        target,
        element,
        restoredTarget ? navigation.restorePosition : undefined,
      );
      element.scrollTo?.({ top, behavior: "instant" });
      if (typeof element.scrollTo !== "function") element.scrollTop = top;
      lastScrollTop.current = element.scrollTop;
      if (!navigation.restorePosition) target.focus({ preventScroll: true });
      pinned.current = false;
      captureAnchor();
      setReadingHistory(true);
      if (!navigation.restorePosition) setHighlightedNavigation(navigation);
      lastNavigation.current = navigationKey;
      rememberSessionReading(readingCache, sessionReadingScope(selected), {
        position: captureReadingPosition(element, false, selected),
      });
    };
    // The message can render before the search promise closes its native modal.
    // A modal makes the transcript inert, so wait for its close event before
    // moving focus; its own opener restoration completes before the next frame.
    const dialog = document.querySelector<HTMLDialogElement>("dialog[open]");
    let frame: number | undefined;
    const schedule = () => {
      frame = requestAnimationFrame(locate);
    };
    if (dialog) dialog.addEventListener("close", schedule, { once: true });
    else schedule();
    return () => {
      dialog?.removeEventListener("close", schedule);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [
    selected,
    navigation,
    navigationKey,
    readingCache,
    clearAnchor,
    captureAnchor,
  ]);

  const runningLabel = !active
    ? t("backgroundSessionRunning")
    : retry
      ? `${t(isGatewayConcurrencyLimit(retry.errorMessage) ? "modelConcurrencyRetrying" : "modelRetrying")}${retry.attempt && retry.maxAttempts ? ` (${retry.attempt}/${retry.maxAttempts})` : ""}`
      : props.livePhase === "preparing"
        ? t("modelPreparing")
        : t("modelRunning");
  const observedRunningTools = !active
    ? (selectedExecution?.liveTools.filter((tool) => tool.state === "running")
        .length ?? 0)
    : 0;
  const timedTurn =
    running &&
    activeTurn &&
    selected &&
    activeTurn.sessionId === selected.id &&
    activeTurn.sessionPath === selected?.path &&
    typeof activeTurn.startedAt === "number" &&
    Number.isFinite(activeTurn.startedAt) &&
    typeof activeTurn.elapsedMs === "number" &&
    Number.isFinite(activeTurn.elapsedMs) &&
    activeTurn.elapsedMs >= 0
      ? activeTurn
      : undefined;
  // Reading a verified earlier window does not end the native run. Keep its
  // clock only when that exact owning prompt is present; never time an older
  // turn merely because it is the last visible one.
  const visibleTimedTurn =
    !history.verifying &&
    timedTurn &&
    (!historyPaused ||
      (timedTurn.promptEntryId &&
        rows.some((row) => row.promptEntryId === timedTurn.promptEntryId)))
      ? timedTurn
      : undefined;

  const readEarlierNearTop = (element: HTMLElement) => {
    if (
      history.hasMore &&
      !history.error &&
      !history.verifying &&
      props.activityObserved !== false &&
      props.resultExposureEnabled !== false &&
      element.scrollTop <= Math.max(element.clientHeight, 160)
    )
      void history.loadOlder();
  };
  const pauseFollowing = () => {
    scrollInput.current = "up";
    cancelFollowing();
    pinned.current = false;
    setReadingHistory(true);
    history.retainReading();
  };

  return (
    <div className="transcript-surface">
      <div
        ref={viewport}
        className="conversation"
        role="log"
        aria-label={props.label ?? "Conversation"}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: The scrollport needs keyboard reading with automatic pagination.
        tabIndex={0}
        onPointerDownCapture={(event) => {
          if (event.target === event.currentTarget)
            scrollInput.current = "pointer";
          if (navigation?.restorePosition)
            lastNavigation.current = navigationKey;
        }}
        onTouchStartCapture={(event) => {
          touchY.current = event.touches[0]?.clientY;
          scrollInput.current = null;
          if (navigation?.restorePosition)
            lastNavigation.current = navigationKey;
        }}
        onTouchMove={(event) => {
          const next = event.touches[0]?.clientY;
          if (
            next !== undefined &&
            touchY.current !== undefined &&
            next > touchY.current &&
            upwardInputReachesConversation(
              event.nativeEvent,
              event.currentTarget,
            )
          )
            pauseFollowing();
          else if (
            next !== undefined &&
            touchY.current !== undefined &&
            next < touchY.current &&
            verticalInputReachesConversation(
              event.nativeEvent,
              event.currentTarget,
              "down",
            )
          )
            scrollInput.current = "down";
          touchY.current = next;
        }}
        onScroll={(event) => {
          const element = event.currentTarget;
          const upward = element.scrollTop < lastScrollTop.current;
          const downward = element.scrollTop > lastScrollTop.current;
          lastScrollTop.current = element.scrollTop;
          // Keep an explicit reveal unpinned through its first smooth frames.
          // An older page restored at the bottom may resume normal following.
          const nearBottom =
            element.scrollTop + element.clientHeight >=
            element.scrollHeight - 48;
          // A shrinking viewport can emit scroll before ResizeObserver.
          // Only upward movement should interrupt an existing bottom follow.
          pinned.current = pinned.current
            ? !upward || nearBottom
            : downward &&
              nearBottom &&
              (scrollInput.current === "down" ||
                scrollInput.current === "pointer");
          if (!pinned.current) history.retainReading();
          setReadingHistory(!pinned.current);
          captureAnchor();
          window.clearTimeout(savePositionTimer.current);
          savePositionTimer.current = window.setTimeout(() => {
            if (
              !restorePending.current &&
              selectedId &&
              selectedPath &&
              element.isConnected
            )
              rememberSessionReading(readingCache, hydrationScope, {
                position: captureReadingPosition(
                  element,
                  pinned.current,
                  readingSession.current,
                ),
              });
          }, 200);
          if (upward) readEarlierNearTop(element);
        }}
        onWheel={(event) => {
          if (
            !event.defaultPrevented &&
            !event.ctrlKey &&
            !event.metaKey &&
            event.deltaY > 0 &&
            verticalInputReachesConversation(
              event.nativeEvent,
              event.currentTarget,
              "down",
            )
          )
            scrollInput.current = "down";
          if (navigation?.restorePosition)
            lastNavigation.current = navigationKey;
          if (
            !event.defaultPrevented &&
            !event.ctrlKey &&
            !event.metaKey &&
            event.deltaY < 0 &&
            upwardInputReachesConversation(
              event.nativeEvent,
              event.currentTarget,
            )
          ) {
            pauseFollowing();
            readEarlierNearTop(event.currentTarget);
          }
        }}
        onKeyDown={(event) => {
          if (
            navigation?.restorePosition &&
            [
              "ArrowUp",
              "ArrowDown",
              "PageUp",
              "PageDown",
              "Home",
              "End",
              " ",
            ].includes(event.key)
          )
            lastNavigation.current = navigationKey;
          const target = event.target;
          if (
            !event.defaultPrevented &&
            !event.altKey &&
            !event.metaKey &&
            (!event.ctrlKey || event.key === "End") &&
            (["ArrowDown", "PageDown", "End"].includes(event.key) ||
              (event.key === " " && !event.shiftKey)) &&
            target instanceof HTMLElement &&
            !target.isContentEditable &&
            !target.closest("input, textarea, select") &&
            !(event.key === " " && target.closest("button, summary")) &&
            verticalInputReachesConversation(
              event.nativeEvent,
              event.currentTarget,
              "down",
            )
          )
            scrollInput.current = "down";
          if (
            !event.defaultPrevented &&
            !event.altKey &&
            !event.metaKey &&
            (!event.ctrlKey || event.key === "Home") &&
            (["ArrowUp", "PageUp", "Home"].includes(event.key) ||
              (event.key === " " && event.shiftKey)) &&
            target instanceof HTMLElement &&
            !target.isContentEditable &&
            !target.closest("input, textarea, select") &&
            !(event.key === " " && target.closest("button, summary")) &&
            upwardInputReachesConversation(
              event.nativeEvent,
              event.currentTarget,
            )
          ) {
            pauseFollowing();
            readEarlierNearTop(event.currentTarget);
          }
        }}
      >
        <div ref={conversationContent} className="conversation-content">
          {props.notice}
          {selected?.rerun && props.onOpenOriginal && (
            <div className="message-branch-origin">
              <button
                type="button"
                onClick={() =>
                  void props.onOpenOriginal!(selected.rerun!.source)
                }
              >
                <GitBranch aria-hidden="true" /> {t("openOriginalConversation")}
              </button>
              <span>{t("messageRerunWorkspaceHint")}</span>
            </div>
          )}
          {(history.hasMore || history.error || history.verifying) && (
            <div className="conversation-history">
              {history.error && <p role="alert">{t(history.error)}</p>}
              {history.error && history.error !== "historyChanged" && (
                <button
                  type="button"
                  className="secondary"
                  disabled={history.loading}
                  onClick={() => void history.loadOlder()}
                >
                  {t("retryAdmissionCheck")}
                </button>
              )}
              {history.loading && <p role="status">{t("historyLoading")}</p>}
              {history.verifying && !history.error && !history.loading && (
                <p role="status">{t("historyVerifying")}</p>
              )}
              {history.hasMore && (
                <span>
                  {t("historyOmitted", {
                    count: selected?.truncation.entriesOmitted ?? 0,
                  })}
                </span>
              )}
            </div>
          )}
          {renderTurns(
            rows,
            running &&
              (!historyPaused || Boolean(visibleTimedTurn)) &&
              selectedExecution?.compaction?.state !== "running",
            activeTurn?.commandId,
            changesByPrompt,
            selected,
            props.activityObserved !== false ? visibleTimedTurn : undefined,
            props.onReviewTurn,
            props.activityObserved !== false,
            // Compaction hides activity animation, but does not finish a turn.
            running && (!historyPaused || Boolean(visibleTimedTurn)),
            props.onOpenArtifactTab,
          )}
          {running &&
            props.activityObserved !== false &&
            selectedExecution?.compaction?.state !== "running" && (
              <div
                className="conversation-execution-status sr-only"
                role="status"
                aria-live="polite"
              >
                <span>{runningLabel}</span>
                {observedRunningTools > 0 && (
                  <span>
                    {t("observedSessionTools", { count: observedRunningTools })}
                  </span>
                )}
                {(selectedExecution?.pendingFollowUps ?? 0) > 0 && (
                  <span>
                    {t("pendingFollowUpsHint", {
                      count: selectedExecution!.pendingFollowUps,
                    })}
                  </span>
                )}
              </div>
            )}
        </div>
      </div>
      {(readingHistory || history.hasNewer) && rows.length > 0 && (
        <Tooltip content={t("jumpToLatest")} placement="above">
          <button
            className="jump-to-latest"
            type="button"
            aria-label={t("jumpToLatest")}
            onClick={() => {
              const element = viewport.current;
              if (!element) return;
              cancelFollowing();
              pinned.current = true;
              setReadingHistory(false);
              setHighlightedNavigation(null);
              history.resetToLatest();
              element.scrollTo({
                top: element.scrollHeight,
                behavior: window.matchMedia?.(
                  "(prefers-reduced-motion: reduce)",
                ).matches
                  ? "instant"
                  : "smooth",
              });
              // Returning from a reading window can replace its rows in this commit.
              queueMicrotask(() => {
                if (viewport.current !== element) return;
                const latest = Array.from(
                  element.querySelectorAll<HTMLElement>(
                    '.message-row[tabindex="-1"]',
                  ),
                )
                  .reverse()
                  .find((row) => !row.closest("[hidden], details:not([open])"));
                (latest ?? element).focus({ preventScroll: true });
              });
            }}
          >
            {running && props.activityObserved !== false ? (
              <span className="latest-activity-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
            ) : (
              <ArrowDown aria-hidden="true" />
            )}
          </button>
        </Tooltip>
      )}
      <TurnNavigation
        key={promptScope}
        items={promptNavigation.items}
        viewport={viewport}
        enabled={navigationObserved}
        onHidden={cancelReveal}
        onRequestPreview={promptNavigation.requestPreview}
        readingHistory={readingHistory || history.hasNewer}
        onNavigate={navigateTurn}
      />
    </div>
  );
}
