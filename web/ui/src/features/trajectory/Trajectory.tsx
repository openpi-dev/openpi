import type { TFunction } from "i18next";
import {
  Activity,
  Bot,
  Check,
  Clock3,
  Cpu,
  FileDiff,
  Info,
  Layers,
  Lightbulb,
  ListTree,
  Minimize2,
  Settings,
  Sparkles,
  Tag,
  Terminal,
  User,
  Wrench,
  X,
} from "lucide-react";
import {
  type CSSProperties,
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  evidenceText,
  projectToolEvidence,
  toolArguments,
} from "../../../../protocol/evidence.ts";
import type { WebTurnTiming } from "../../../../protocol/turn-timing.ts";
import type { WebSnapshot } from "../../../../protocol/types.ts";
import { Markdown } from "../../components/Markdown.tsx";
import { compactSummary } from "../../lib/format.ts";
import { toolActivityTarget } from "../transcript/tool-activity.ts";
import { useSessionHistory } from "../transcript/use-session-history.ts";
import { TrajectoryPayload } from "./TrajectoryPayload.tsx";
import { TrajectoryTimeline } from "./TrajectoryTimeline.tsx";
import { TrajectoryToolbar } from "./TrajectoryToolbar.tsx";
import {
  deriveTrajectoryTimeline,
  deriveTrajectoryTurns,
  nodeDurationMs,
  nodeStartedAtMs,
  rangeKeysFromTimeline,
  type TrajectoryTimelineMode,
  type TrajectoryTimeRange,
} from "./timeline.ts";
import {
  type TrajectoryNode,
  trajectoryDuration,
  trajectoryRecords,
} from "./trajectory.ts";
import "./trajectory.css";

type SessionEntry = NonNullable<
  WebSnapshot["selectedSession"]
>["entries"][number];

const EMPTY: SessionEntry[] = [];
const EMPTY_TURN_IDS: ReadonlySet<number> = new Set();
const EMPTY_KEY_SET: ReadonlySet<string> = new Set();
const DETAILS_MIN_WIDTH = 320;
const DETAILS_MAX_WIDTH = 720;
const TABLE_MIN_WIDTH = 280;
const DETAILS_RESIZE_STEP = 16;
const VIRTUALIZE_THRESHOLD = 100;
const ROW_HEIGHT = 30;
const SUMMARY_ROW_HEIGHT = 20;
const OVERSCAN_PX = 360;
const DEFAULT_VIEWPORT_HEIGHT = 600;
const DURATION_STORAGE_KEY = "openpi.trajectory.duration";

function readPersistedActualDuration(): boolean {
  try {
    if (typeof window === "undefined") return false;
    return window.localStorage.getItem(DURATION_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function writePersistedActualDuration(value: boolean): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(DURATION_STORAGE_KEY, value ? "true" : "false");
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

function clampDetailsWidth(candidate: number, splitWidth: number): number {
  const maxForSplit = Math.max(DETAILS_MIN_WIDTH, splitWidth - TABLE_MIN_WIDTH);
  return Math.max(
    DETAILS_MIN_WIDTH,
    Math.min(DETAILS_MAX_WIDTH, maxForSplit, candidate),
  );
}

function stripMarkdown(value: unknown): string {
  const text = String(value ?? "");
  if (!text) return "";
  return (
    text
      // Strip fenced code block markers while retaining inner lines.
      .replace(/^[ \t]*(?:```+|~~~+)[^\n]*$/gmu, "")
      // Strip reference link definitions.
      .replace(/^[ \t]*\[[^\]]+\]:[ \t]*\S+[^\n]*$/gmu, "")
      // Strip ATX heading markers and optional trailing hashes.
      .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gmu, "")
      .replace(/[ \t]+#+\s*$/gmu, "")
      // Strip blockquote prefixes.
      .replace(/^[ \t]{0,3}(?:>[ \t]?)+/gmu, "")
      // Strip list item bullets and task checkboxes.
      .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gmu, "")
      // Strip horizontal rules.
      .replace(/^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/gmu, "")
      // Strip GFM table delimiter rows and normalize pipe-table rows.
      .replace(
        /^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/gmu,
        "",
      )
      .replace(/^[ \t]*\|.*$/gmu, (line) =>
        line
          .split(/(?<!\\)(?<!\|)\|(?!\|)/u)
          .map((cell) => cell.trim())
          .filter(Boolean)
          .join(" · "),
      )
      .replace(/(?<=\S)[ \t]+\|[ \t]+(?=\S)/gu, " · ")
      // Convert Markdown images and links to their readable text.
      .replace(/!\[([^\]]*)\]\((?:[^()\s]+|\([^)]*\))*\)/gu, "$1")
      .replace(/\[([^\]]+)\]\((?:[^()\s]+|\([^)]*\))*\)/gu, "$1")
      .replace(/\[([^\]]+)\]\[[^\]]*\]/gu, "$1")
      .replace(/<(https?:\/\/[^>]+)>/gu, "$1")
      // Strip inline code backticks.
      .replace(/`+([^`\n]+)`+/gu, "$1")
      // Strip bold, italic, and strikethrough markers without corrupting snake_case or math.
      .replace(/\*\*([^\n*](?:[^\n]*?[^\n*])?)\*\*/gu, "$1")
      .replace(/(?<!\w)__([^\n_](?:[^\n]*?[^\n_])?)__(?!\w)/gu, "$1")
      .replace(/\*([^\s*\n](?:[^\n*]*[^\s*\n])?)\*/gu, "$1")
      .replace(/(?<!\w)_([^\s_\n](?:[^\n_]*[^\s_\n])?)_(?!\w)/gu, "$1")
      .replace(/~~([^\n~]+)~~/gu, "$1")
      // Remove stray unclosed emphasis or inline-code delimiters from truncated prose.
      .replace(/(^|\s)\*\*(?=\S)|(?<=\S)\*\*(\s|$)/gu, "$1$2")
      .replace(/(^|\s)__(?=\S)|(?<=\S)__(\s|$)/gu, "$1$2")
      .replace(/`/gu, "")
  );
}

function cleanMarkdownSummary(value: unknown, limit = 96): string {
  return compactSummary(stripMarkdown(value), limit);
}

function reasoning(node: TrajectoryNode) {
  if (node.kind === "call" || node.kind === "result") return "";
  return (node.message?.parts ?? [])
    .filter((part) => part.type === "thinking")
    .map((part) => part.text)
    .join("\n\n");
}

function title(node: TrajectoryNode, t: TFunction, isZh = false) {
  if (node.kind === "event") {
    if (node.turnTiming) {
      const outcomeLabels: Record<WebTurnTiming["outcome"], string> = isZh
        ? {
            completed: "回合执行完成",
            cancelled: "回合已取消",
            failed: "回合执行失败",
            uncertain: "回合状态未知",
          }
        : {
            completed: "Turn completed",
            cancelled: "Turn cancelled",
            failed: "Turn failed",
            uncertain: "Turn outcome uncertain",
          };
      return outcomeLabels[node.turnTiming.outcome];
    }
    if (node.turnChanges) {
      return isZh ? "回合文件变更" : "Turn file changes";
    }
    if (node.forkSnapshotBoundary) {
      return isZh ? "分支前缀快照" : "Fork snapshot boundary";
    }
    switch (node.title) {
      case "context_edit":
        return isZh ? "上下文编辑" : "Context edited";
      case "branch_summary":
      case "branchSummary":
        return isZh ? "分支摘要" : "Branch summary";
      case "compactionSummary":
        return isZh ? "压缩摘要" : "Compaction summary";
      case "usage":
        return isZh ? "用量记录" : "Usage recorded";
      case "label":
        return isZh ? "会话标记" : "Session label";
      case "subagent-finished":
        return isZh ? "子代理已完成" : "Subagent finished";
      case "subagent-result":
        return isZh ? "子代理结果" : "Subagent result";
      case "openpi-web-command-handled":
        return isZh ? "命令已处理" : "Command handled";
      case "openpi-web-command-feedback":
        return isZh ? "命令反馈" : "Command feedback";
      case "openpi-web-command-input":
        return isZh ? "命令输入" : "Command input";
      case "openpi-setup-request":
        return isZh ? "配置请求" : "Setup request";
      case "openpi-setup-closed":
        return isZh ? "配置已关闭" : "Setup closed";
      case "openpi-plan-context":
        return isZh ? "计划上下文" : "Plan context";
      case "plan-mode-armed":
        return isZh ? "计划模式已就绪" : "Plan mode armed";
      case "plan-finalize-requested":
        return isZh ? "请求完成计划" : "Plan finalize requested";
      case "openpi-web-provider-retry":
        return isZh ? "模型请求重试" : "Provider retry";
      case "workflow-result":
        return isZh ? "工作流结果" : "Workflow result";
      case "cron-fire":
        return isZh ? "定时任务触发" : "Scheduled run";
      case "summary-recap":
        return isZh ? "摘要回顾" : "Summary recap";
      case "bashExecution":
        return isZh ? "终端命令" : "Shell execution";
      case "custom_message":
        return isZh ? "上下文消息" : "Context message";
      case "custom":
        return node.message
          ? isZh
            ? "扩展消息"
            : "Extension message"
          : isZh
            ? "扩展状态"
            : "Extension state";
      case "model_change":
      case "thinking_level_change":
      case "compaction":
      case "session_info":
        return t(`trajectoryEvent_${node.title}`, { defaultValue: node.title });
      default:
        return node.title;
    }
  }
  if (node.kind === "call" || node.kind === "result") return node.title;
  if (node.kind === "assistant" && !node.message?.content && reasoning(node)) {
    return t("trajectoryReasoningTitle");
  }
  return t(`trajectory_${node.kind}`);
}

function eventContentSummary(
  node: TrajectoryNode,
  isZh: boolean,
  t: TFunction,
): string {
  const baseTitle = title(node, t, isZh);
  if (node.turnChanges) {
    const count = node.turnChanges.fileCount ?? node.turnChanges.files.length;
    const stats = `(+${node.turnChanges.additions} -${node.turnChanges.deletions})`;
    return isZh
      ? `${baseTitle} · ${count} 个文件 ${stats}`
      : `${baseTitle} · ${count} file${count === 1 ? "" : "s"} ${stats}`;
  }
  if (node.forkSnapshotBoundary) {
    return `${baseTitle} · ${node.forkSnapshotBoundary.sourceEntryId}`;
  }
  if (node.message?.role === "custom") {
    const details =
      node.message.details &&
      typeof node.message.details === "object" &&
      !Array.isArray(node.message.details)
        ? (node.message.details as Record<string, unknown>)
        : undefined;
    if (node.title === "subagent-finished" && details) {
      const subTitle = typeof details.title === "string" ? details.title : "";
      const status = typeof details.status === "string" ? details.status : "";
      const parts = [baseTitle, subTitle, status].filter(Boolean);
      return parts.join(" · ");
    }
    if (node.title === "openpi-web-command-handled" && details) {
      const cmdId =
        typeof details.commandId === "string" ? details.commandId : "";
      return cmdId ? `${baseTitle} · ${cmdId}` : baseTitle;
    }
    if (node.message.content) {
      return `${baseTitle} · ${cleanMarkdownSummary(node.message.content, 120)}`;
    }
  }
  if (node.message?.content) {
    return `${baseTitle} · ${cleanMarkdownSummary(node.message.content, 120)}`;
  }
  return baseTitle;
}

function recordPreview(node: TrajectoryNode) {
  if (node.input !== undefined || node.evidenceArguments) {
    const target = toolActivityTarget(
      node.title,
      toolArguments({
        type: "toolCall",
        name: node.title,
        arguments: node.input ?? "",
        evidenceArguments: node.evidenceArguments,
      }),
    );
    if (target) return evidenceText(target).text;
  }
  if (node.argumentsOmitted && node.input === "{}") return "";
  return (
    node.input ||
    node.message?.content ||
    node.message?.errorMessage ||
    node.error ||
    reasoning(node) ||
    node.result?.content ||
    ""
  );
}

type VisualKind =
  | "user"
  | "message"
  | "step"
  | "tool"
  | "subtool"
  | "result"
  | "compacted"
  | "context"
  | "model"
  | "thinking"
  | "usage"
  | "session"
  | "label"
  | "turn_timing"
  | "changes"
  | "subagent"
  | "command"
  | "extension"
  | "system";

function visualKindOf(node: TrajectoryNode): VisualKind {
  if (node.kind === "user") return "user";
  if (node.kind === "assistant") {
    const hasToolCalls = Boolean(
      node.message?.parts?.some((part) => part.type === "toolCall"),
    );
    if (
      !node.message?.content &&
      (node.message?.stopReason === "toolUse" || hasToolCalls)
    ) {
      return "step";
    }
    return "message";
  }
  if (node.kind === "call") return node.parentKey ? "subtool" : "tool";
  if (node.kind === "result") return "result";
  if (node.turnTiming) return "turn_timing";
  if (node.turnChanges) return "changes";
  if (node.forkSnapshotBoundary) return "context";
  switch (node.title) {
    case "compaction":
    case "compactionSummary":
      return "compacted";
    case "context_edit":
    case "branch_summary":
    case "branchSummary":
    case "custom_message":
    case "openpi-plan-context":
    case "plan-mode-armed":
    case "plan-finalize-requested":
    case "summary-recap":
      return "context";
    case "model_change":
    case "openpi-web-provider-retry":
      return "model";
    case "thinking_level_change":
      return "thinking";
    case "usage":
      return "usage";
    case "session_info":
    case "openpi-setup-request":
    case "openpi-setup-closed":
      return "session";
    case "label":
      return "label";
    case "subagent-finished":
    case "subagent-result":
    case "workflow-result":
      return "subagent";
    case "openpi-web-command-handled":
    case "openpi-web-command-feedback":
    case "openpi-web-command-input":
    case "cron-fire":
    case "bashExecution":
      return "command";
    case "custom":
      return node.message ? "context" : "extension";
    default:
      if (node.message?.role === "bashExecution") return "command";
      if (node.message?.customType) return "context";
      return "system";
  }
}

function KindIcon({ kind }: { kind: VisualKind }) {
  switch (kind) {
    case "user":
      return <User size={13} aria-hidden="true" />;
    case "message":
      return <Sparkles size={13} aria-hidden="true" />;
    case "step":
      return <Activity size={13} aria-hidden="true" />;
    case "tool":
    case "subtool":
    case "result":
      return <Wrench size={13} aria-hidden="true" />;
    case "compacted":
      return <Minimize2 size={13} aria-hidden="true" />;
    case "context":
      return <Layers size={13} aria-hidden="true" />;
    case "model":
      return <Cpu size={13} aria-hidden="true" />;
    case "thinking":
      return <Lightbulb size={13} aria-hidden="true" />;
    case "usage":
      return <Activity size={13} aria-hidden="true" />;
    case "session":
      return <Info size={13} aria-hidden="true" />;
    case "label":
      return <Tag size={13} aria-hidden="true" />;
    case "turn_timing":
      return <Clock3 size={13} aria-hidden="true" />;
    case "changes":
      return <FileDiff size={13} aria-hidden="true" />;
    case "subagent":
      return <Bot size={13} aria-hidden="true" />;
    case "command":
      return <Terminal size={13} aria-hidden="true" />;
    case "extension":
    case "system":
      return <Settings size={13} aria-hidden="true" />;
  }
}

function kindLabel(kind: VisualKind, isZh: boolean, t: TFunction): string {
  if (isZh) {
    switch (kind) {
      case "user":
        return "用户";
      case "message":
        return "助手";
      case "step":
        return "步骤";
      case "tool":
        return "工具";
      case "subtool":
        return "子工具";
      case "result":
        return "结果";
      case "compacted":
        return "压缩";
      case "context":
        return "上下文";
      case "model":
        return "模型切换";
      case "thinking":
        return "思考级别";
      case "usage":
        return "用量";
      case "session":
        return "会话";
      case "label":
        return "标记";
      case "turn_timing":
        return "回合";
      case "changes":
        return "变更";
      case "subagent":
        return "子代理";
      case "command":
        return "命令";
      case "extension":
        return "扩展";
      case "system":
        return "内部事件";
    }
  }
  switch (kind) {
    case "user":
      return "User";
    case "message":
      return "Assistant";
    case "step":
      return "Step";
    case "tool":
      return "Tool";
    case "subtool":
      return "Subtool";
    case "result":
      return t("trajectoryRole_result");
    case "compacted":
      return "Compacted";
    case "context":
      return "Context";
    case "model":
      return "Model";
    case "thinking":
      return "Thinking";
    case "usage":
      return "Usage";
    case "session":
      return "Session";
    case "label":
      return "Label";
    case "turn_timing":
      return "Turn";
    case "changes":
      return "Changes";
    case "subagent":
      return "Subagent";
    case "command":
      return "Command";
    case "extension":
      return "Extension";
    case "system":
      return "Internal";
  }
}

function Outcome({ node }: { node: TrajectoryNode }) {
  const { t } = useTranslation();
  if (!node.outcome) return null;
  const state =
    node.state ??
    (node.result
      ? projectToolEvidence(
          {
            type: "toolCall",
            name: node.title,
            id: node.callId,
            arguments: node.input ?? "",
          },
          node.result,
        ).state
      : undefined);
  const distinctState =
    state === "cancelled" || state === "timed_out" || state === "running";
  const label = distinctState
    ? t(`toolState_${state}`)
    : t(`trajectory_${node.outcome}`);
  const Icon =
    state === "running" || state === "timed_out"
      ? Clock3
      : node.outcome === "returned"
        ? Check
        : X;
  return (
    <span className={`trajectory-outcome ${node.outcome}`} title={label}>
      <Icon aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

function Evidence({ label, value }: { label: string; value: string }) {
  return (
    <section className="trajectory-evidence">
      <h3>{label}</h3>
      <TrajectoryPayload text={value} />
    </section>
  );
}

function Usage({ message }: { message?: TrajectoryNode["message"] }) {
  const { t } = useTranslation();
  const usage = message?.usage;
  if (!usage) {
    return <p className="trajectory-missing">{t("trajectoryUsageUnknown")}</p>;
  }
  return (
    <dl className="trajectory-facts">
      {(["input", "cacheRead", "cacheWrite", "output"] as const).map((key) => (
        <div key={key}>
          <dt>{t(`trajectoryUsage_${key}`)}</dt>
          <dd>{usage[key]?.toLocaleString() ?? "—"}</dd>
        </div>
      ))}
    </dl>
  );
}

function TrajectoryInput({ node }: { node: TrajectoryNode }) {
  const { t } = useTranslation();
  const [raw, setRaw] = useState(false);
  let code: string | undefined;
  if (node.title === "codemode") {
    try {
      const args: unknown = JSON.parse(node.input ?? "");
      if (
        args &&
        typeof args === "object" &&
        "code" in args &&
        typeof args.code === "string"
      ) {
        code = args.code;
      }
    } catch {
      /* Truncated arguments remain raw evidence. */
    }
  }
  return (
    <section className="trajectory-evidence">
      <h3>
        {t(code ? "trajectoryCode" : "trajectoryArguments")}
        {code && (
          <button type="button" aria-pressed={raw} onClick={() => setRaw(!raw)}>
            {t("trajectoryRawArguments")}
          </button>
        )}
      </h3>
      {node.argumentsOmitted && (
        <p className="trajectory-missing">{t("toolNestedArgumentsMissing")}</p>
      )}
      {(!node.argumentsOmitted || node.input !== "{}") && (
        <TrajectoryPayload
          text={code && !raw ? code : (node.input ?? "")}
          code={Boolean(code && !raw)}
        />
      )}
    </section>
  );
}

function Inspector({
  node,
  entry,
  number,
  turnTiming,
  splitRef,
  width,
  tabHistory,
  tabRevision,
  onSelectTab,
  onWidthChange,
  onResetWidth,
  onClose,
}: {
  node: TrajectoryNode;
  entry?: SessionEntry;
  number: number;
  turnTiming?: WebTurnTiming;
  splitRef: React.RefObject<HTMLDivElement | null>;
  width: number | null;
  tabHistory: readonly string[];
  tabRevision: number;
  onSelectTab: (tab: string) => void;
  onWidthChange: (width: number) => void;
  onResetWidth: () => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language?.toLowerCase().startsWith("zh");
  const id = useId();
  const resizeDragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    splitWidth: number;
  } | null>(null);

  const output = node.result;
  const message = node.message;
  const thought = reasoning(node);
  const isTool = node.kind === "call" || node.kind === "result";
  const vKind = visualKindOf(node);
  const renderedLabel = isZh ? "渲染结果" : "Rendered";
  const rawLabel = isZh ? "原始内容" : "Raw";
  const sourceLabel = isZh ? "来源" : "Source";

  const tabs = isTool
    ? [
        { key: "summary", label: t("trajectorySummary") },
        ...(node.input !== undefined
          ? [{ key: "input", label: t("trajectoryInputTab") }]
          : []),
        { key: "output", label: t("trajectoryResultTab") },
        { key: "timing", label: t("trajectoryTimingTab") },
        { key: "source", label: sourceLabel },
      ]
    : [
        { key: "rendered", label: renderedLabel },
        ...(message ? [{ key: "raw", label: rawLabel }] : []),
        { key: "timing", label: t("trajectoryTimingTab") },
        ...(message?.role === "assistant" || node.title === "usage"
          ? [{ key: "usage", label: t("trajectoryUsageTab") }]
          : []),
        { key: "source", label: sourceLabel },
      ];

  const activeTab = useMemo(() => {
    void tabRevision;
    const available = new Set(tabs.map((item) => item.key));
    const recent = [...tabHistory]
      .reverse()
      .find((candidate) => available.has(candidate));
    return recent ?? tabs[0]?.key ?? "rendered";
  }, [tabHistory, tabRevision, tabs]);

  const nodeTimingMap = useMemo(
    () => (turnTiming ? new Map([[node.key, turnTiming]]) : undefined),
    [node.key, turnTiming],
  );

  const startedAtMs = useMemo(
    () => nodeStartedAtMs(node, nodeTimingMap),
    [node, nodeTimingMap],
  );

  const recordedDurationMs = useMemo(
    () => nodeDurationMs(node, nodeTimingMap),
    [node, nodeTimingMap],
  );

  const date = startedAtMs !== null ? new Date(startedAtMs) : null;
  const recordedAt =
    date && Number.isFinite(date.getTime())
      ? date.toLocaleString(i18n.language, { hour12: false })
      : node.timestamp;

  const toolCallParts = useMemo(
    () =>
      (message?.parts ?? []).filter(
        (part): part is Extract<typeof part, { type: "toolCall" }> =>
          part.type === "toolCall",
      ),
    [message?.parts],
  );

  const result = (
    <>
      {output ? (
        <Evidence
          label={t("trajectoryOutput")}
          value={output.content || t("noOutput")}
        />
      ) : (
        <p className="trajectory-missing">
          {t(
            node.missingOutput
              ? "trajectoryNestedOutputMissing"
              : "trajectoryMissingResult",
          )}
        </p>
      )}
      {activeTab === "output" && output?.details !== undefined && (
        <details className="trajectory-disclosure">
          <summary>{t("trajectoryStructured")}</summary>
          <TrajectoryPayload text={JSON.stringify(output.details, null, 2)} />
        </details>
      )}
    </>
  );

  const renderedContent = (() => {
    if (message) {
      return (
        <div className="trajectory-rendered">
          {message.content && (
            <section className="trajectory-evidence">
              <h3>{t("trajectoryRecordedContent")}</h3>
              <div className="trajectory-rendered-markdown">
                <Markdown>{message.content}</Markdown>
              </div>
            </section>
          )}
          {thought && (
            <details
              className="trajectory-disclosure trajectory-reasoning"
              open={!message.content}
            >
              <summary>
                <Lightbulb aria-hidden="true" />
                {t("trajectoryThinking")}
              </summary>
              <pre>{thought}</pre>
            </details>
          )}
          {toolCallParts.length > 0 && (
            <section className="trajectory-evidence">
              <h3>{isZh ? "工具调用" : "Tool calls"}</h3>
              <ul className="trajectory-rendered-calls">
                {toolCallParts.map((part, idx) => (
                  <li key={part.id ?? `${part.name}-${idx}`}>
                    <span className="trajectory-tool-name">{part.name}</span>
                    {part.id && (
                      <span className="trajectory-rendered-call-id">
                        {part.id}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {!message.content && !thought && toolCallParts.length === 0 && (
            <p className="trajectory-missing">{t("noOutput")}</p>
          )}
        </div>
      );
    }

    if (node.turnTiming) {
      return (
        <dl className="trajectory-facts">
          <div>
            <dt>{isZh ? "回合结果" : "Outcome"}</dt>
            <dd>{node.turnTiming.outcome}</dd>
          </div>
          <div>
            <dt>{isZh ? "耗时" : "Elapsed"}</dt>
            <dd>{trajectoryDuration(node.turnTiming.elapsedMs)}</dd>
          </div>
          <div>
            <dt>{isZh ? "命令 ID" : "Command ID"}</dt>
            <dd>{node.turnTiming.commandId}</dd>
          </div>
          <div>
            <dt>{isZh ? "执行轮次" : "Epoch"}</dt>
            <dd>{node.turnTiming.epoch}</dd>
          </div>
          {node.turnTiming.promptEntryId && (
            <div>
              <dt>{isZh ? "输入记录" : "Prompt entry"}</dt>
              <dd>{node.turnTiming.promptEntryId}</dd>
            </div>
          )}
          {node.turnTiming.resultEntryId && (
            <div>
              <dt>{isZh ? "结果记录" : "Result entry"}</dt>
              <dd>{node.turnTiming.resultEntryId}</dd>
            </div>
          )}
        </dl>
      );
    }

    if (node.turnChanges) {
      return (
        <div className="trajectory-rendered">
          <dl className="trajectory-facts">
            <div>
              <dt>{isZh ? "状态" : "State"}</dt>
              <dd>{node.turnChanges.state}</dd>
            </div>
            <div>
              <dt>{isZh ? "文件数" : "Files"}</dt>
              <dd>
                {node.turnChanges.fileCount ?? node.turnChanges.files.length}
              </dd>
            </div>
            <div>
              <dt>{isZh ? "行变更" : "Diff stats"}</dt>
              <dd>
                +{node.turnChanges.additions} / -{node.turnChanges.deletions}
              </dd>
            </div>
          </dl>
          {node.turnChanges.files.length > 0 && (
            <section className="trajectory-evidence">
              <h3>{isZh ? "变更文件" : "Changed files"}</h3>
              <ul className="trajectory-rendered-calls">
                {node.turnChanges.files.map((file) => (
                  <li key={file.path}>
                    <span className="trajectory-tool-name">{file.status}</span>
                    <span>{file.path}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      );
    }

    if (node.forkSnapshotBoundary) {
      return (
        <dl className="trajectory-facts">
          <div>
            <dt>{isZh ? "来源记录" : "Source entry"}</dt>
            <dd>{node.forkSnapshotBoundary.sourceEntryId}</dd>
          </div>
          <div>
            <dt>{isZh ? "快照时间" : "Captured at"}</dt>
            <dd>
              {new Date(node.forkSnapshotBoundary.capturedAt).toLocaleString(
                i18n.language,
                { hour12: false },
              )}
            </dd>
          </div>
        </dl>
      );
    }

    return (
      <div className="trajectory-rendered">
        <dl className="trajectory-facts">
          <div>
            <dt>{t("trajectoryEventType")}</dt>
            <dd>{node.title}</dd>
          </div>
          {entry?.parentId !== undefined && (
            <div>
              <dt>{isZh ? "父记录 ID" : "Parent ID"}</dt>
              <dd>{entry.parentId ?? "—"}</dd>
            </div>
          )}
        </dl>
        <p className="trajectory-missing">{t("trajectoryEventOnly")}</p>
      </div>
    );
  })();

  const rawContent = message && (
    <Evidence
      label={rawLabel}
      value={JSON.stringify(
        {
          role: message.role,
          ...(message.customType ? { customType: message.customType } : {}),
          ...(message.content ? { content: message.content } : {}),
          ...(message.parts?.length ? { parts: message.parts } : {}),
          ...(message.details !== undefined
            ? { details: message.details }
            : {}),
          ...(message.errorMessage
            ? { errorMessage: message.errorMessage }
            : {}),
          ...(message.stopReason ? { stopReason: message.stopReason } : {}),
        },
        null,
        2,
      )}
    />
  );

  const sourceJsonValue = useMemo(() => {
    if (entry) return JSON.stringify(entry, null, 2);
    if (message || output) {
      return JSON.stringify(
        {
          key: node.key,
          kind: node.kind,
          title: node.title,
          ...(node.timestamp ? { timestamp: node.timestamp } : {}),
          ...(node.callId ? { callId: node.callId } : {}),
          ...(message ? { message } : {}),
          ...(output ? { result: output } : {}),
        },
        null,
        2,
      );
    }
    return JSON.stringify(node, null, 2);
  }, [entry, message, node, output]);

  const metadataList = (
    <dl>
      {recordedAt && (
        <>
          <dt>{t("trajectoryRecordedAt")}</dt>
          <dd>
            <time dateTime={node.timestamp}>{recordedAt}</time>
          </dd>
        </>
      )}
      {node.callId && (
        <>
          <dt>{t("trajectoryCallId")}</dt>
          <dd>{node.callId}</dd>
        </>
      )}
      <dt>{t("trajectoryRecordId")}</dt>
      <dd>{node.key}</dd>
      {node.kind === "event" && (
        <>
          <dt>{t("trajectoryEventType")}</dt>
          <dd>{node.title}</dd>
        </>
      )}
      {node.parentKey && (
        <>
          <dt>{isZh ? "父调用" : "Parent call"}</dt>
          <dd>{node.parentKey}</dd>
        </>
      )}
    </dl>
  );

  return (
    <aside
      className="trajectory-inspector"
      aria-label={t("trajectoryDetails")}
      style={width === null ? undefined : { width }}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: Scrollable evidence must remain reachable with a keyboard.
      tabIndex={0}
    >
      <hr
        className="trajectory-inspector-resize"
        aria-label={isZh ? "调整详情面板宽度" : "Resize details panel"}
        aria-controls={`${id}-panel`}
        aria-orientation="vertical"
        aria-valuenow={width ?? 380}
        aria-valuemin={DETAILS_MIN_WIDTH}
        aria-valuemax={DETAILS_MAX_WIDTH}
        tabIndex={0}
        title={
          isZh
            ? "拖动或使用左右方向键调整宽度，双击恢复默认"
            : "Drag or use Left/Right arrows to resize, double-click to reset"
        }
        onDoubleClick={onResetWidth}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          const inspector = event.currentTarget.parentElement;
          const split = splitRef.current;
          if (!inspector || !split) return;
          resizeDragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startWidth: inspector.getBoundingClientRect().width,
            splitWidth: split.getBoundingClientRect().width,
          };
          if (typeof event.currentTarget.setPointerCapture === "function") {
            event.currentTarget.setPointerCapture(event.pointerId);
          }
          event.preventDefault();
        }}
        onPointerMove={(event) => {
          const drag = resizeDragRef.current;
          if (!drag || drag.pointerId !== event.pointerId) return;
          onWidthChange(
            clampDetailsWidth(
              drag.startWidth + drag.startX - event.clientX,
              drag.splitWidth,
            ),
          );
        }}
        onPointerUp={(event) => {
          if (resizeDragRef.current?.pointerId !== event.pointerId) return;
          resizeDragRef.current = null;
          if (typeof event.currentTarget.releasePointerCapture === "function") {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
        }}
        onPointerCancel={() => {
          resizeDragRef.current = null;
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          const inspector = event.currentTarget.parentElement;
          const split = splitRef.current;
          if (!inspector || !split) return;
          const direction = event.key === "ArrowLeft" ? 1 : -1;
          const next = clampDetailsWidth(
            inspector.getBoundingClientRect().width +
              direction * DETAILS_RESIZE_STEP,
            split.getBoundingClientRect().width,
          );
          onWidthChange(next);
          event.preventDefault();
        }}
      />
      <header className="trajectory-inspector-heading">
        <span className={`trajectory-role ${vKind}`}>
          {kindLabel(vKind, isZh, t)}
        </span>
        <div>
          <p className="trajectory-inspector-number">
            {t("trajectoryRecordNumber", { number })}
          </p>
          <h2 id={`${id}-title`}>{title(node, t, isZh)}</h2>
        </div>
        <button
          type="button"
          className="trajectory-inspector-close"
          aria-label={t("close")}
          onClick={onClose}
        >
          <X aria-hidden="true" />
        </button>
      </header>
      {node.outcome && <Outcome node={node} />}
      {node.error && <p className="trajectory-failure">{node.error}</p>}
      {message?.errorMessage && (
        <p className="trajectory-failure">{message.errorMessage}</p>
      )}
      {tabs.length > 1 && (
        <div
          className="trajectory-tabs"
          role="tablist"
          aria-label={t("trajectoryDetails")}
          onKeyDown={(event) => {
            const index = tabs.findIndex((item) => item.key === activeTab);
            const next =
              event.key === "ArrowRight"
                ? (index + 1) % tabs.length
                : event.key === "ArrowLeft"
                  ? (index + tabs.length - 1) % tabs.length
                  : event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? tabs.length - 1
                      : undefined;
            if (next === undefined) return;
            event.preventDefault();
            onSelectTab(tabs[next]!.key);
            event.currentTarget.querySelectorAll("button")[next]?.focus();
          }}
        >
          {tabs.map((item) => (
            <button
              type="button"
              role="tab"
              key={item.key}
              id={`${id}-${item.key}`}
              aria-controls={`${id}-panel`}
              aria-selected={activeTab === item.key}
              tabIndex={activeTab === item.key ? 0 : -1}
              onClick={() => onSelectTab(item.key)}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
      <section
        className="trajectory-detail-content"
        role={tabs.length > 1 ? "tabpanel" : undefined}
        id={`${id}-panel`}
        aria-labelledby={tabs.length > 1 ? `${id}-${activeTab}` : `${id}-title`}
      >
        {(message?.truncation || output?.truncation) && (
          <p className="trajectory-warning">
            {t("trajectoryEvidenceTruncated")}
          </p>
        )}
        {(activeTab === "summary" || activeTab === "input") &&
          node.input !== undefined && <TrajectoryInput node={node} />}
        {(activeTab === "summary" || activeTab === "output") &&
          isTool &&
          result}
        {activeTab === "rendered" && renderedContent}
        {activeTab === "raw" && rawContent}
        {activeTab === "timing" && (
          <dl className="trajectory-facts">
            <div>
              <dt>{t("trajectoryRecordedAt")}</dt>
              <dd>
                {recordedAt ? (
                  <time dateTime={node.timestamp}>{recordedAt}</time>
                ) : (
                  t("trajectoryNotRecorded")
                )}
              </dd>
            </div>
            {turnTiming && Number.isFinite(turnTiming.finishedAt) && (
              <div>
                <dt>{isZh ? "完成时间" : "Finished at"}</dt>
                <dd>
                  {new Date(turnTiming.finishedAt).toLocaleString(
                    i18n.language,
                    {
                      hour12: false,
                    },
                  )}
                </dd>
              </div>
            )}
            <div>
              <dt>{t("trajectoryDurationLabel")}</dt>
              <dd>
                {trajectoryDuration(
                  recordedDurationMs === null ? undefined : recordedDurationMs,
                )}
              </dd>
            </div>
            <div>
              <dt>{t("trajectoryTimingSource")}</dt>
              <dd>
                {recordedDurationMs === null
                  ? t("trajectoryTimingUnknown")
                  : turnTiming
                    ? isZh
                      ? "回合执行计时 (Web turn timing)"
                      : "Web turn timing"
                    : t("trajectoryTimingNative")}
              </dd>
            </div>
            <div>
              <dt>{t("trajectoryTTFT")}</dt>
              <dd>{t("trajectoryNotRecorded")}</dd>
            </div>
            <div>
              <dt>{t("trajectoryGenerationTime")}</dt>
              <dd>{t("trajectoryNotRecorded")}</dd>
            </div>
            <div>
              <dt>{t("trajectoryThroughput")}</dt>
              <dd>{t("trajectoryNotRecorded")}</dd>
            </div>
          </dl>
        )}
        {activeTab === "usage" && (
          <>
            <Usage message={message} />
            <dl className="trajectory-facts">
              <div>
                <dt>{t("trajectoryProvider")}</dt>
                <dd>{message?.provider ?? "—"}</dd>
              </div>
              <div>
                <dt>{t("trajectoryModel")}</dt>
                <dd>{message?.model ?? "—"}</dd>
              </div>
            </dl>
          </>
        )}
        {activeTab === "source" && (
          <div className="trajectory-source-panel">
            <div className="trajectory-facts">{metadataList}</div>
            <Evidence
              label={isZh ? "来源 JSON" : "Source JSON"}
              value={sourceJsonValue}
            />
          </div>
        )}
        {(activeTab === "summary" || activeTab === "rendered") && (
          <details className="trajectory-disclosure trajectory-metadata">
            <summary>
              <Info aria-hidden="true" />
              {t("trajectoryRecordInfo")}
            </summary>
            {metadataList}
          </details>
        )}
      </section>
    </aside>
  );
}

interface AssistantCallsGroup {
  assistantKey: string;
  children: TrajectoryNode[];
}

interface SubCallsGroup {
  parentKey: string;
  children: TrajectoryNode[];
}

type TableDisplayRow =
  | {
      kind: "node";
      node: TrajectoryNode;
      turn: number | null;
      turnStart: boolean;
      turnEnd: boolean;
      visualKind: VisualKind;
      assistantCalls?: AssistantCallsGroup;
      subCalls?: SubCallsGroup;
    }
  | {
      kind: "summary";
      key: string;
      summaryKind: "turn" | "assistant" | "tool";
      turn: number | null;
      summaryText: string;
      expandTarget:
        | { type: "turn"; turn: number }
        | { type: "assistant"; key: string }
        | { type: "tool"; key: string };
    };

export const Trajectory = memo(function Trajectory({
  snapshot,
  running,
}: {
  snapshot: WebSnapshot;
  running: boolean;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language?.toLowerCase().startsWith("zh");
  const splitRef = useRef<HTMLDivElement>(null);
  const ledger = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const requestedScroll = useRef(false);
  const beforePrepend = useRef<{ height: number; top: number } | null>(null);

  const history = useSessionHistory(snapshot.selectedSession, {
    beforePrepend: () => {
      if (ledger.current) {
        beforePrepend.current = {
          height: ledger.current.scrollHeight,
          top: ledger.current.scrollTop,
        };
      }
    },
  });

  const entries = history.session?.entries ?? EMPTY;
  const liveTools =
    snapshot.currentSessionPath === snapshot.selectedSession?.path
      ? snapshot.runtime.liveTools
      : undefined;

  const nodes = useMemo(
    () => trajectoryRecords(entries, liveTools),
    [entries, liveTools],
  );

  const entryById = useMemo(
    () => new Map(entries.map((entry) => [entry.id, entry])),
    [entries],
  );

  // Attach turn-level elapsed duration ONLY to the turn-timing event entry itself
  // (never onto resultEntryId / assistant messages).
  const eventTimingsByKey = useMemo(() => {
    const map = new Map<string, WebTurnTiming>();
    for (const entry of entries) {
      if (!entry.turnTiming) continue;
      map.set(entry.id, entry.turnTiming);
    }
    return map;
  }, [entries]);

  // P0: Inspector starts CLOSED with NO selected node.
  const [selectedKey, select] = useState<string | null>(null);
  const [detailsWidth, setDetailsWidth] = useState<number | null>(null);
  const [query, search] = useState("");
  const [collapsedTurns, setCollapsedTurns] =
    useState<ReadonlySet<number>>(EMPTY_TURN_IDS);
  const [collapsedAssistants, setCollapsedAssistants] =
    useState<ReadonlySet<string>>(EMPTY_KEY_SET);
  const [collapsedTools, setCollapsedTools] =
    useState<ReadonlySet<string>>(EMPTY_KEY_SET);
  const inspectorTabHistoryRef = useRef<string[]>([]);
  const [inspectorTabRevision, setInspectorTabRevision] = useState(0);
  const appliedBrushRangeRef = useRef<TrajectoryTimeRange | null>(null);
  const [actualDuration, setActualDuration] = useState(
    readPersistedActualDuration,
  );
  const [actualTime, setActualTime] = useState(false);
  const sessionIdentity =
    history.session?.path ?? snapshot.selectedSession?.path ?? "";
  const [rangeSelection, setRangeSelection] = useState<{
    sessionPath: string;
    range: TrajectoryTimeRange;
  } | null>(null);
  const [scrollState, setScrollState] = useState({
    scrollTop: 0,
    viewportHeight: 0,
  });

  const handleSelectInspectorTab = useCallback((nextTab: string) => {
    inspectorTabHistoryRef.current = [
      ...inspectorTabHistoryRef.current.filter((item) => item !== nextTab),
      nextTab,
    ];
    setInspectorTabRevision((current) => current + 1);
  }, []);

  const timelineMode: TrajectoryTimelineMode = actualDuration
    ? actualTime
      ? "actual"
      : "duration"
    : actualTime
      ? "time"
      : "sequence";

  // Assign stable turn numbers across the complete loaded node list using native user
  // messages and recorded promptEntryId turn anchors, shared with timeline boundaries.
  const { promptEntryIds, turnByKey } = useMemo(
    () => deriveTrajectoryTurns(nodes, eventTimingsByKey),
    [nodes, eventTimingsByKey],
  );

  const turnTimingByTurn = useMemo(() => {
    const map = new Map<number, WebTurnTiming>();
    for (const entry of entries) {
      if (!entry.turnTiming) continue;
      const turn =
        turnByKey.get(entry.id) ??
        (entry.turnTiming.promptEntryId
          ? turnByKey.get(entry.turnTiming.promptEntryId)
          : undefined) ??
        (entry.turnTiming.resultEntryId
          ? turnByKey.get(entry.turnTiming.resultEntryId)
          : undefined) ??
        null;
      if (turn !== null) {
        map.set(turn, entry.turnTiming);
      }
    }
    return map;
  }, [entries, turnByKey]);

  const betweenTurnsLabel = isZh ? "轮次之间" : "Between turns";
  const trimmedQuery = query.trim();
  const hasQuery = trimmedQuery.length > 0;

  const searchMatchKeys = useMemo(() => {
    if (!hasQuery) return null;
    const terms = trimmedQuery.toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return null;
    const matches = new Set<string>();
    for (const node of nodes) {
      const turn = turnByKey.get(node.key) ?? null;
      const haystack = [
        turn === null
          ? betweenTurnsLabel
          : isZh
            ? `第 ${turn} 轮`
            : `Turn ${turn}`,
        turn === null ? "between turns" : `turn ${turn}`,
        title(node, t, isZh),
        kindLabel(visualKindOf(node), isZh, t),
        node.title,
        node.kind,
        node.callId,
        node.input,
        recordPreview(node),
        node.result?.content,
        reasoning(node),
        node.error,
        node.message?.errorMessage,
      ]
        .filter((part): part is string => Boolean(part))
        .join("\n")
        .toLocaleLowerCase();
      if (terms.every((term) => haystack.includes(term))) {
        matches.add(node.key);
      }
    }
    return matches;
  }, [betweenTurnsLabel, hasQuery, isZh, nodes, t, trimmedQuery, turnByKey]);

  const filtered = useMemo(() => {
    if (searchMatchKeys === null) return nodes;
    return nodes.filter((node) => searchMatchKeys.has(node.key));
  }, [nodes, searchMatchKeys]);

  const visible = filtered;

  // Single shared projection computed over the full unfiltered ledger so search
  // dims non-matches via searchMatchKeys without shifting timeline coordinates.
  const projection = useMemo(
    () => deriveTrajectoryTimeline(nodes, timelineMode, eventTimingsByKey),
    [nodes, timelineMode, eventTimingsByKey],
  );

  const range =
    projection !== null &&
    rangeSelection !== null &&
    rangeSelection.sessionPath === sessionIdentity &&
    rangeSelection.range.end >= projection.start &&
    rangeSelection.range.start <= projection.end
      ? rangeSelection.range
      : null;

  const rangeKeys = useMemo(
    () => rangeKeysFromTimeline(projection, range),
    [projection, range],
  );

  // P0: No fallback to defaultTrajectoryNode(nodes). Closed when selectedKey is null.
  // Resolve from all nodes so search filtering keeps the inspector open.
  const selected =
    selectedKey === null
      ? undefined
      : nodes.find((node) => node.key === selectedKey);

  useLayoutEffect(() => {
    const previous = beforePrepend.current;
    if (previous && ledger.current) {
      ledger.current.scrollTop =
        previous.top + ledger.current.scrollHeight - previous.height;
      beforePrepend.current = null;
    }
  });

  const hasLedger = visible.length > 0;
  const hasHistoryMore = Boolean(history.session?.history?.beforeEntryId);

  // Compute collapsible turn / assistant-call / tool-subcall groups over `visible`.
  const {
    displayRows,
    collapsibleTurnIds,
    collapsibleAssistantIds,
    collapsibleToolIds,
  } = useMemo(() => {
    const turnCounts = new Map<number, number>();
    const turnFirstPrompt = new Map<number, TrajectoryNode>();
    for (const node of visible) {
      const turn = turnByKey.get(node.key) ?? null;
      if (turn === null) continue;
      turnCounts.set(turn, (turnCounts.get(turn) ?? 0) + 1);
      if (
        (node.kind === "user" || promptEntryIds.has(node.key)) &&
        !turnFirstPrompt.has(turn)
      ) {
        turnFirstPrompt.set(turn, node);
      }
    }

    const turnIds = [...turnCounts.entries()]
      .filter(([, count]) => count > 1)
      .map(([turn]) => turn);

    const assistantChildren = new Map<string, TrajectoryNode[]>();
    for (let i = 0; i < visible.length; i++) {
      const node = visible[i]!;
      if (node.kind !== "assistant") continue;
      const nodeTurn = turnByKey.get(node.key) ?? null;
      const children: TrajectoryNode[] = [];
      for (let j = i + 1; j < visible.length; j++) {
        const candidate = visible[j]!;
        if ((turnByKey.get(candidate.key) ?? null) !== nodeTurn) break;
        if (candidate.kind !== "call" && candidate.kind !== "result") break;
        children.push(candidate);
      }
      if (children.length > 0) {
        assistantChildren.set(node.key, children);
      }
    }

    const toolChildren = new Map<string, TrajectoryNode[]>();
    for (let i = 0; i < visible.length; i++) {
      const node = visible[i]!;
      if (node.kind !== "call" || node.parentKey) continue;
      const children: TrajectoryNode[] = [];
      for (let j = i + 1; j < visible.length; j++) {
        const candidate = visible[j]!;
        if (candidate.parentKey !== node.key) break;
        children.push(candidate);
      }
      if (children.length > 0) {
        toolChildren.set(node.key, children);
      }
    }

    const rows: TableDisplayRow[] = [];
    const seenTurns = new Set<number | null>();

    for (let i = 0; i < visible.length; i++) {
      const node = visible[i]!;
      const turn = turnByKey.get(node.key) ?? null;
      const prevTurn =
        i > 0 ? (turnByKey.get(visible[i - 1]!.key) ?? null) : undefined;
      const nextTurn =
        i + 1 < visible.length
          ? (turnByKey.get(visible[i + 1]!.key) ?? null)
          : undefined;
      const turnStart = !seenTurns.has(turn) || prevTurn !== turn;
      seenTurns.add(turn);

      // Whole-turn fold
      if (
        !hasQuery &&
        turn !== null &&
        collapsedTurns.has(turn) &&
        (turnCounts.get(turn) ?? 0) > 1
      ) {
        const promptNode = turnFirstPrompt.get(turn);
        const promptPreview = promptNode
          ? cleanMarkdownSummary(recordPreview(promptNode), 120)
          : "";
        const count = turnCounts.get(turn) ?? 0;
        const turnSummary = isZh
          ? `第 ${turn} 轮${promptPreview ? ` · ${promptPreview}` : ""}（已折叠 ${count} 条）`
          : `Turn ${turn}${promptPreview ? ` · ${promptPreview}` : ""} (${count} events folded)`;
        rows.push({
          kind: "summary",
          key: `summary:turn:${turn}`,
          summaryKind: "turn",
          turn,
          summaryText: turnSummary,
          expandTarget: { type: "turn", turn },
        });
        while (
          i + 1 < visible.length &&
          (turnByKey.get(visible[i + 1]!.key) ?? null) === turn
        ) {
          i++;
        }
        continue;
      }

      const aChildren = assistantChildren.get(node.key);
      const tChildren = toolChildren.get(node.key);
      const willFoldAssistant =
        !hasQuery &&
        aChildren !== undefined &&
        collapsedAssistants.has(node.key);
      const willFoldTool =
        !hasQuery && tChildren !== undefined && collapsedTools.has(node.key);

      const turnEnd = nextTurn !== turn && !willFoldAssistant && !willFoldTool;

      rows.push({
        kind: "node",
        node,
        turn,
        turnStart,
        turnEnd,
        visualKind: visualKindOf(node),
        ...(aChildren
          ? { assistantCalls: { assistantKey: node.key, children: aChildren } }
          : {}),
        ...(tChildren
          ? { subCalls: { parentKey: node.key, children: tChildren } }
          : {}),
      });

      if (willFoldAssistant && aChildren) {
        const callCount = aChildren.length;
        const lastChildIdx = i + callCount;
        const afterFoldTurn =
          lastChildIdx + 1 < visible.length
            ? (turnByKey.get(visible[lastChildIdx + 1]!.key) ?? null)
            : undefined;
        rows.push({
          kind: "summary",
          key: `summary:assistant:${node.key}`,
          summaryKind: "assistant",
          turn,
          summaryText: isZh
            ? `已折叠 ${callCount} 次调用`
            : `${callCount} call${callCount === 1 ? "" : "s"} folded`,
          expandTarget: { type: "assistant", key: node.key },
        });
        if (afterFoldTurn !== turn && rows.at(-1)?.kind === "summary") {
          // Turn ends after the folded calls
        }
        i += callCount;
        continue;
      }

      if (willFoldTool && tChildren) {
        const subCount = tChildren.length;
        rows.push({
          kind: "summary",
          key: `summary:tool:${node.key}`,
          summaryKind: "tool",
          turn,
          summaryText: isZh
            ? `已折叠 ${subCount} 个子调用`
            : `${subCount} sub-call${subCount === 1 ? "" : "s"} folded`,
          expandTarget: { type: "tool", key: node.key },
        });
        i += subCount;
      }
    }

    return {
      displayRows: rows,
      collapsibleTurnIds: turnIds,
      collapsibleAssistantIds: [...assistantChildren.keys()],
      collapsibleToolIds: [...toolChildren.keys()],
    };
  }, [
    collapsedAssistants,
    collapsedTools,
    collapsedTurns,
    hasQuery,
    isZh,
    promptEntryIds,
    turnByKey,
    visible,
  ]);

  const isVirtualized =
    displayRows.length > VIRTUALIZE_THRESHOLD || hasHistoryMore;

  useLayoutEffect(() => {
    if (!hasLedger) return;
    const element = ledger.current;
    if (!element) return;
    const updateViewport = () => {
      const nextHeight = element.clientHeight;
      const nextTop = isVirtualized ? element.scrollTop : 0;
      setScrollState((current) =>
        current.viewportHeight === nextHeight &&
        (!isVirtualized || current.scrollTop === nextTop)
          ? current
          : { scrollTop: nextTop, viewportHeight: nextHeight },
      );
    };
    updateViewport();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateViewport);
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasLedger, isVirtualized]);

  const { rowOffsets, totalRowsHeight, rowIndexByKey } = useMemo(() => {
    const offsets: number[] = new Array(displayRows.length + 1);
    const indexMap = new Map<string, number>();
    offsets[0] = 0;
    for (let i = 0; i < displayRows.length; i++) {
      const row = displayRows[i]!;
      const height = row.kind === "summary" ? SUMMARY_ROW_HEIGHT : ROW_HEIGHT;
      offsets[i + 1] = offsets[i]! + height;
      if (row.kind === "node") {
        indexMap.set(row.node.key, i);
      }
    }
    return {
      rowOffsets: offsets,
      totalRowsHeight: offsets[displayRows.length] ?? 0,
      rowIndexByKey: indexMap,
    };
  }, [displayRows]);

  const { virtualStart, virtualEnd, topSpacerHeight, bottomSpacerHeight } =
    useMemo(() => {
      if (!isVirtualized) {
        return {
          virtualStart: 0,
          virtualEnd: displayRows.length,
          topSpacerHeight: 0,
          bottomSpacerHeight: 0,
        };
      }
      const effectiveHeight =
        scrollState.viewportHeight > 0
          ? scrollState.viewportHeight
          : DEFAULT_VIEWPORT_HEIGHT;
      const effectiveScrollTop = Math.max(
        0,
        scrollState.scrollTop - (history.hasMore ? ROW_HEIGHT : 0),
      );
      const minY = Math.max(0, effectiveScrollTop - OVERSCAN_PX);
      const maxY = effectiveScrollTop + effectiveHeight + OVERSCAN_PX;

      let low = 0;
      let high = displayRows.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if ((rowOffsets[mid + 1] ?? 0) <= minY) low = mid + 1;
        else high = mid;
      }
      const startIndex = low;

      low = startIndex;
      high = displayRows.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if ((rowOffsets[mid] ?? 0) < maxY) low = mid + 1;
        else high = mid;
      }
      const endIndex = low;

      return {
        virtualStart: startIndex,
        virtualEnd: endIndex,
        topSpacerHeight: rowOffsets[startIndex] ?? 0,
        bottomSpacerHeight: Math.max(
          0,
          totalRowsHeight - (rowOffsets[endIndex] ?? totalRowsHeight),
        ),
      };
    }, [
      displayRows.length,
      history.hasMore,
      isVirtualized,
      rowOffsets,
      scrollState.scrollTop,
      scrollState.viewportHeight,
      totalRowsHeight,
    ]);

  const renderedRows = isVirtualized
    ? displayRows.slice(virtualStart, virtualEnd)
    : displayRows;

  const scrollToRecordKey = useCallback(
    (key: string) => {
      const element = ledger.current;
      if (!element) return;
      const rowIndex = rowIndexByKey.get(key);
      if (rowIndex !== undefined && isVirtualized) {
        const loadRowOffset = history.hasMore ? ROW_HEIGHT : 0;
        const rowTop = loadRowOffset + (rowOffsets[rowIndex] ?? 0);
        const rowBottom =
          loadRowOffset + (rowOffsets[rowIndex + 1] ?? rowTop + ROW_HEIGHT);
        const effectiveHeight =
          element.clientHeight > 0
            ? element.clientHeight
            : DEFAULT_VIEWPORT_HEIGHT;
        if (
          rowTop < element.scrollTop ||
          rowBottom > element.scrollTop + effectiveHeight
        ) {
          const nextTop = Math.max(
            0,
            rowTop - effectiveHeight / 2 + (rowBottom - rowTop) / 2,
          );
          element.scrollTop = nextTop;
          setScrollState({
            scrollTop: nextTop,
            viewportHeight: element.clientHeight,
          });
        }
      }
      requestAnimationFrame(() => {
        ledger.current
          ?.querySelector<HTMLTableRowElement>(
            `tr[data-record-key="${CSS.escape(key)}"]`,
          )
          ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      });
    },
    [history.hasMore, isVirtualized, rowIndexByKey, rowOffsets],
  );

  useEffect(() => {
    if (!selected?.key) return;
    if (!following.current && !requestedScroll.current) return;
    requestedScroll.current = false;
    scrollToRecordKey(selected.key);
  }, [scrollToRecordKey, selected?.key]);

  useEffect(() => {
    if (range === null) {
      appliedBrushRangeRef.current = null;
      return;
    }
    if (appliedBrushRangeRef.current === range || rangeKeys === null) return;
    const focusedIndices: number[] = [];
    for (let i = 0; i < displayRows.length; i++) {
      const row = displayRows[i]!;
      if (row.kind === "node" && rangeKeys.has(row.node.key)) {
        focusedIndices.push(i);
      }
    }
    if (focusedIndices.length === 0) return;
    const firstIndex = focusedIndices[0]!;
    const lastIndex = focusedIndices.at(-1)!;
    const element = ledger.current;
    if (!element) return;
    appliedBrushRangeRef.current = range;
    following.current = false;
    const effectiveHeight =
      element.clientHeight > 0 ? element.clientHeight : DEFAULT_VIEWPORT_HEIGHT;
    const focusHeight =
      (rowOffsets[lastIndex + 1] ?? 0) - (rowOffsets[firstIndex] ?? 0);
    const fitsViewport = focusHeight <= effectiveHeight;
    const targetIndex = fitsViewport
      ? focusedIndices[Math.floor((focusedIndices.length - 1) / 2)]!
      : firstIndex;
    const loadRowOffset = history.hasMore ? ROW_HEIGHT : 0;
    const rowTop = loadRowOffset + (rowOffsets[targetIndex] ?? 0);
    const rowBottom =
      loadRowOffset + (rowOffsets[targetIndex + 1] ?? rowTop + ROW_HEIGHT);
    const nextTop = fitsViewport
      ? Math.max(0, rowTop - effectiveHeight / 2 + (rowBottom - rowTop) / 2)
      : rowTop;
    element.scrollTop = nextTop;
    if (isVirtualized) {
      setScrollState({
        scrollTop: nextTop,
        viewportHeight: element.clientHeight,
      });
    } else {
      const targetRow = displayRows[targetIndex];
      if (targetRow?.kind === "node") {
        element
          .querySelector<HTMLTableRowElement>(
            `tr[data-record-key="${CSS.escape(targetRow.node.key)}"]`,
          )
          ?.scrollIntoView?.({
            behavior: "smooth",
            block: fitsViewport ? "center" : "start",
          });
      }
    }
  }, [
    displayRows,
    history.hasMore,
    isVirtualized,
    range,
    rangeKeys,
    rowOffsets,
  ]);

  const allTurnsCollapsed =
    collapsibleTurnIds.length > 0 &&
    collapsibleTurnIds.every((turn) => collapsedTurns.has(turn));
  const allAssistantsCollapsed =
    collapsibleAssistantIds.length > 0 &&
    collapsibleAssistantIds.every((id) => collapsedAssistants.has(id));
  const allSubCallsCollapsed =
    collapsibleToolIds.length > 0 &&
    collapsibleToolIds.every((id) => collapsedTools.has(id));

  const toggleAllTurns = useCallback(() => {
    setCollapsedTurns((current) => {
      const next = new Set(current);
      if (allTurnsCollapsed) {
        for (const id of collapsibleTurnIds) next.delete(id);
      } else {
        for (const id of collapsibleTurnIds) next.add(id);
      }
      return next;
    });
  }, [allTurnsCollapsed, collapsibleTurnIds]);

  const toggleAllAssistants = useCallback(() => {
    setCollapsedAssistants((current) => {
      const next = new Set(current);
      if (allAssistantsCollapsed) {
        for (const id of collapsibleAssistantIds) next.delete(id);
      } else {
        for (const id of collapsibleAssistantIds) next.add(id);
      }
      return next;
    });
  }, [allAssistantsCollapsed, collapsibleAssistantIds]);

  const toggleAllSubCalls = useCallback(() => {
    setCollapsedTools((current) => {
      const next = new Set(current);
      if (allSubCallsCollapsed) {
        for (const id of collapsibleToolIds) next.delete(id);
      } else {
        for (const id of collapsibleToolIds) next.add(id);
      }
      return next;
    });
  }, [allSubCallsCollapsed, collapsibleToolIds]);

  const toggleTurn = useCallback((turn: number) => {
    setCollapsedTurns((current) => {
      const next = new Set(current);
      if (next.has(turn)) next.delete(turn);
      else next.add(turn);
      return next;
    });
  }, []);

  const toggleAssistant = useCallback((key: string) => {
    setCollapsedAssistants((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const toggleTool = useCallback((key: string) => {
    setCollapsedTools((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const expandSummary = useCallback(
    (target: Extract<TableDisplayRow, { kind: "summary" }>["expandTarget"]) => {
      if (target.type === "turn") {
        setCollapsedTurns((current) => {
          const next = new Set(current);
          next.delete(target.turn);
          return next;
        });
      } else if (target.type === "assistant") {
        setCollapsedAssistants((current) => {
          const next = new Set(current);
          next.delete(target.key);
          return next;
        });
      } else {
        setCollapsedTools((current) => {
          const next = new Set(current);
          next.delete(target.key);
          return next;
        });
      }
    },
    [],
  );

  const uncollapseTargetAncestors = useCallback(
    (key: string) => {
      const targetIndex = nodes.findIndex((node) => node.key === key);
      if (targetIndex < 0) return;
      const targetNode = nodes[targetIndex]!;
      const targetTurn = turnByKey.get(key) ?? null;

      if (targetTurn !== null) {
        setCollapsedTurns((current) => {
          if (!current.has(targetTurn)) return current;
          const next = new Set(current);
          next.delete(targetTurn);
          return next;
        });
      }

      const parentToolKey = targetNode.parentKey;
      if (parentToolKey) {
        setCollapsedTools((current) => {
          if (!current.has(parentToolKey)) return current;
          const next = new Set(current);
          next.delete(parentToolKey);
          return next;
        });
      }

      if (targetNode.kind === "call" || targetNode.kind === "result") {
        for (let i = targetIndex - 1; i >= 0; i--) {
          const candidate = nodes[i]!;
          if ((turnByKey.get(candidate.key) ?? null) !== targetTurn) break;
          if (candidate.kind === "call" || candidate.kind === "result") {
            continue;
          }
          if (candidate.kind === "assistant") {
            setCollapsedAssistants((current) => {
              if (!current.has(candidate.key)) return current;
              const next = new Set(current);
              next.delete(candidate.key);
              return next;
            });
          }
          break;
        }
      }
    },
    [nodes, turnByKey],
  );

  const selectTableRecord = useCallback(
    (key: string) => {
      requestedScroll.current = true;
      select(key);
      if (rangeKeys !== null && !rangeKeys.has(key)) {
        setRangeSelection(null);
      }
    },
    [rangeKeys],
  );

  const numbers = useMemo(
    () => new Map(nodes.map((node, index) => [node.key, index + 1])),
    [nodes],
  );
  const truncation = history.session?.truncation;
  const activeTurn = selected ? (turnByKey.get(selected.key) ?? null) : null;
  const selectedEntry = selected
    ? (entryById.get(selected.key) ??
      entryById.get(selected.key.split(":call:")[0] ?? ""))
    : undefined;

  return (
    <section
      className="conversation trajectory"
      data-conversation-composer-overlay=""
      aria-label={t("trajectory")}
    >
      <TrajectoryToolbar
        actualDuration={actualDuration}
        onActualDurationChange={(next) => {
          setActualDuration(next);
          writePersistedActualDuration(next);
          setRangeSelection(null);
        }}
        actualTime={actualTime}
        onActualTimeChange={(next) => {
          setActualTime(next);
          setRangeSelection(null);
        }}
        allTurnsCollapsed={allTurnsCollapsed}
        onToggleAllTurns={toggleAllTurns}
        allAssistantsCollapsed={allAssistantsCollapsed}
        onToggleAllAssistants={toggleAllAssistants}
        allSubCallsCollapsed={allSubCallsCollapsed}
        onToggleAllSubCalls={toggleAllSubCalls}
        searchQuery={query}
        onSearchQueryChange={search}
      />
      {nodes.length > 0 && (
        <TrajectoryTimeline
          nodes={nodes}
          mode={timelineMode}
          turnTimingsByKey={eventTimingsByKey}
          projection={projection}
          selectedKey={selected?.key ?? null}
          range={range}
          searchMatchKeys={searchMatchKeys}
          onRange={(nextRange) =>
            setRangeSelection(
              nextRange
                ? { sessionPath: sessionIdentity, range: nextRange }
                : null,
            )
          }
          onSelect={(key) => {
            requestedScroll.current = true;
            select(key);
            uncollapseTargetAncestors(key);
          }}
          onFocusNearest={(key) => {
            scrollToRecordKey(key);
          }}
        />
      )}
      {running && (
        <p className="trajectory-live" role="status">
          {t("trajectoryRunning")}
        </p>
      )}
      {truncation?.truncated && (
        <p className="trajectory-warning">
          {t("trajectoryTruncated", {
            entries: truncation.entriesOmitted,
            parts: truncation.messagePartsOmitted,
            messages: truncation.messagesTruncated,
          })}
        </p>
      )}
      {nodes.length === 0 ? (
        <div className="trajectory-empty">
          <ListTree aria-hidden="true" />
          <p>{t("trajectoryEmpty")}</p>
        </div>
      ) : (
        <div
          ref={splitRef}
          className="trajectory-body"
          data-inspector-open={Boolean(selected) || undefined}
        >
          <div
            className="trajectory-ledger"
            data-range={Boolean(range) || undefined}
            ref={ledger}
            onScroll={(event) => {
              const element = event.currentTarget;
              following.current =
                element.scrollHeight -
                  element.scrollTop -
                  element.clientHeight <
                40;
              if (isVirtualized) {
                setScrollState({
                  scrollTop: element.scrollTop,
                  viewportHeight: element.clientHeight,
                });
              }
            }}
          >
            {!visible.length ? (
              <div className="trajectory-empty">
                <ListTree aria-hidden="true" />
                <p>{t("trajectoryNoMatches")}</p>
              </div>
            ) : (
              <table
                className="trajectory-table"
                data-virtualized={isVirtualized || undefined}
                data-total-rows={displayRows.length}
              >
                <colgroup>
                  <col className="trajectory-event-col" />
                  <col className="trajectory-content-col" />
                </colgroup>
                <tbody>
                  {history.hasMore && (
                    <tr className="trajectory-load-row">
                      <td colSpan={2}>
                        <button
                          type="button"
                          className="trajectory-load"
                          disabled={history.loading || history.verifying}
                          onClick={() => {
                            void history.loadOlder();
                          }}
                        >
                          {t(
                            history.loading
                              ? "trajectoryHistoryLoading"
                              : "trajectoryLoadHistory",
                          )}
                        </button>
                      </td>
                    </tr>
                  )}
                  {history.error && (
                    <tr className="trajectory-load-row">
                      <td colSpan={2}>
                        <p className="trajectory-warning" role="alert">
                          {t(history.error)}
                        </p>
                      </td>
                    </tr>
                  )}
                  {topSpacerHeight > 0 && (
                    <tr className="trajectory-virtual-spacer">
                      <td
                        colSpan={2}
                        style={{ height: `${topSpacerHeight}px` }}
                      />
                    </tr>
                  )}
                  {renderedRows.map((row) => {
                    if (row.kind === "summary") {
                      const turnTiming =
                        row.summaryKind === "turn" && row.turn !== null
                          ? turnTimingByTurn.get(row.turn)
                          : undefined;
                      return (
                        <tr
                          key={row.key}
                          tabIndex={0}
                          className="trajectory-row"
                          data-collapsed-summary={row.summaryKind}
                          onClick={() => expandSummary(row.expandTarget)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              expandSummary(row.expandTarget);
                            }
                          }}
                        >
                          <td className="trajectory-event-td">
                            {row.turn !== null && activeTurn === row.turn && (
                              <span
                                className="trajectory-turn-rail"
                                aria-hidden="true"
                              />
                            )}
                          </td>
                          <td className="trajectory-content-td">
                            <span
                              className="trajectory-collapsed-content"
                              title={row.summaryText}
                            >
                              <span className="trajectory-collapsed-ellipsis">
                                …
                              </span>
                              <span className="trajectory-collapsed-text">
                                {row.summaryText}
                              </span>
                              {turnTiming && (
                                <span className="trajectory-row-duration">
                                  {trajectoryDuration(turnTiming.elapsedMs)}
                                </span>
                              )}
                            </span>
                          </td>
                        </tr>
                      );
                    }

                    const { node, turn, turnStart, turnEnd, visualKind } = row;
                    const isSelected = node.key === selected?.key;
                    const isError =
                      node.outcome === "error" ||
                      (node.kind === "assistant" &&
                        (node.message?.stopReason === "error" ||
                          node.message?.stopReason === "aborted"));
                    const outsideRange =
                      rangeKeys !== null && !rangeKeys.has(node.key);
                    const preview = recordPreview(node);
                    const isToolRow =
                      visualKind === "tool" ||
                      visualKind === "subtool" ||
                      visualKind === "result";
                    const rawResultText =
                      node.result?.content || node.error || "";
                    const resultSummary = rawResultText
                      ? cleanMarkdownSummary(rawResultText, 120)
                      : node.missingOutput
                        ? isZh
                          ? "无输出"
                          : "No output"
                        : node.outcome === "unknown"
                          ? isZh
                            ? "等待中"
                            : "Pending"
                          : "";
                    const durationText =
                      node.durationMs !== undefined
                        ? trajectoryDuration(node.durationMs)
                        : undefined;
                    const labelText = kindLabel(visualKind, isZh, t);
                    const turnTimingForTurn =
                      turnStart && turn !== null
                        ? turnTimingByTurn.get(turn)
                        : undefined;
                    const turnDurationText = turnTimingForTurn
                      ? trajectoryDuration(turnTimingForTurn.elapsedMs)
                      : undefined;
                    const turnLabelFull =
                      turn === null
                        ? betweenTurnsLabel
                        : isZh
                          ? `第 ${turn} 轮`
                          : `Turn ${turn}`;
                    const turnLabelTooltip = turnDurationText
                      ? `${turnLabelFull} · ${turnDurationText}`
                      : turnLabelFull;
                    const turnLabelCompact = turn === null ? "—" : `#${turn}`;
                    const assistantOnlyTools =
                      node.kind === "assistant" &&
                      !node.message?.content &&
                      !reasoning(node) &&
                      Boolean(row.assistantCalls?.children.length);
                    const eventSummary =
                      node.kind === "event"
                        ? eventContentSummary(node, isZh, t)
                        : "";
                    const rowTitle =
                      node.kind === "event"
                        ? eventSummary
                        : isToolRow
                          ? compactSummary(preview, 220)
                          : cleanMarkdownSummary(preview, 220);

                    return (
                      <tr
                        key={node.key}
                        tabIndex={0}
                        className="trajectory-row"
                        aria-selected={isSelected}
                        data-record-key={node.key}
                        data-kind={visualKind}
                        data-nested={Boolean(node.parentKey) || undefined}
                        data-turn-start={turnStart || undefined}
                        data-turn-end={turnEnd || undefined}
                        data-selected={isSelected || undefined}
                        data-error={isError || undefined}
                        data-response-error={
                          (node.kind === "assistant" &&
                            (node.message?.stopReason === "error" ||
                              node.message?.stopReason === "aborted")) ||
                          undefined
                        }
                        data-timeline-focus={
                          rangeKeys === null
                            ? undefined
                            : outsideRange
                              ? "outside"
                              : "inside"
                        }
                        title={rowTitle}
                        onClick={() => selectTableRecord(node.key)}
                        onDoubleClick={(event) => {
                          if (row.assistantCalls) {
                            event.preventDefault();
                            toggleAssistant(row.assistantCalls.assistantKey);
                            return;
                          }
                          if (row.subCalls) {
                            event.preventDefault();
                            toggleTool(row.subCalls.parentKey);
                            return;
                          }
                          if (turnStart && turn !== null) {
                            event.preventDefault();
                            toggleTurn(turn);
                          }
                        }}
                        onKeyDown={(event) => {
                          if (event.key !== "Enter" && event.key !== " ")
                            return;
                          event.preventDefault();
                          selectTableRecord(node.key);
                        }}
                      >
                        <td
                          className="trajectory-event-td"
                          data-turn-start={turnStart || undefined}
                        >
                          {turn !== null && activeTurn === turn && (
                            <span
                              className="trajectory-turn-rail"
                              aria-hidden="true"
                            />
                          )}
                          {isSelected && (
                            <span
                              className="trajectory-selection-rail"
                              aria-hidden="true"
                            />
                          )}
                          {turnStart && (
                            <span
                              className={`trajectory-turn-label ${
                                turn !== null && activeTurn === turn
                                  ? "is-active"
                                  : ""
                              }`}
                              title={turnLabelTooltip}
                            >
                              <span
                                className="trajectory-turn-label-full"
                                aria-hidden="true"
                              >
                                {turnLabelFull}
                              </span>
                              <span
                                className="trajectory-turn-label-compact"
                                aria-hidden="true"
                              >
                                {turnLabelCompact}
                              </span>
                            </span>
                          )}
                          <div className="trajectory-event-inner">
                            <span className="trajectory-kind-slot">
                              <span
                                className={`trajectory-kind-tag ${visualKind}`}
                                data-role-kind={visualKind}
                                title={labelText}
                              >
                                <span
                                  className="trajectory-kind-tag-icon"
                                  aria-hidden="true"
                                >
                                  <KindIcon kind={visualKind} />
                                </span>
                                <span className="trajectory-kind-tag-label">
                                  {labelText}
                                </span>
                              </span>
                            </span>
                          </div>
                        </td>
                        <td className="trajectory-content-td">
                          {isToolRow ? (
                            <span className="trajectory-result-preview">
                              <span className="trajectory-result-request">
                                <span className="trajectory-tool-name">
                                  {node.title}
                                </span>
                                {preview && (
                                  <span className="trajectory-tool-args">
                                    {compactSummary(preview, 140)}
                                  </span>
                                )}
                              </span>
                              {(resultSummary || durationText) && (
                                <span
                                  className={`trajectory-inline-result ${
                                    node.outcome === "error" ? "error" : ""
                                  }`}
                                >
                                  <span
                                    className="trajectory-arrow"
                                    aria-hidden="true"
                                  >
                                    →
                                  </span>
                                  <span
                                    className={`trajectory-inline-result-text ${
                                      node.missingOutput && !rawResultText
                                        ? "is-muted"
                                        : ""
                                    }`}
                                  >
                                    {resultSummary || durationText}
                                  </span>
                                  {resultSummary && durationText && (
                                    <span className="trajectory-row-duration">
                                      {durationText}
                                    </span>
                                  )}
                                </span>
                              )}
                            </span>
                          ) : (
                            <span className="trajectory-content-text">
                              {node.kind === "event" ? (
                                <>
                                  <span className="trajectory-event-title">
                                    {eventSummary}
                                  </span>
                                  {eventTimingsByKey.get(node.key) && (
                                    <span className="trajectory-row-duration">
                                      {trajectoryDuration(
                                        eventTimingsByKey.get(node.key)
                                          ?.elapsedMs,
                                      )}
                                    </span>
                                  )}
                                </>
                              ) : assistantOnlyTools ? (
                                <span className="trajectory-tool-call-only">
                                  {isZh
                                    ? "（仅工具调用）"
                                    : "(tool calls only)"}
                                </span>
                              ) : (
                                <span className="trajectory-content-summary">
                                  {cleanMarkdownSummary(preview, 220) ||
                                    title(node, t, isZh)}
                                </span>
                              )}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {bottomSpacerHeight > 0 && (
                    <tr className="trajectory-virtual-spacer">
                      <td
                        colSpan={2}
                        style={{ height: `${bottomSpacerHeight}px` }}
                      />
                    </tr>
                  )}
                </tbody>
              </table>
            )}
          </div>
          {selected && (
            <Inspector
              key={selected.key}
              node={selected}
              entry={selectedEntry}
              number={numbers.get(selected.key)!}
              turnTiming={eventTimingsByKey.get(selected.key)}
              splitRef={splitRef}
              width={detailsWidth}
              tabHistory={inspectorTabHistoryRef.current}
              tabRevision={inspectorTabRevision}
              onSelectTab={handleSelectInspectorTab}
              onWidthChange={setDetailsWidth}
              onResetWidth={() => setDetailsWidth(null)}
              onClose={() => {
                const keyToFocus = selected.key;
                select(null);
                requestAnimationFrame(() => {
                  ledger.current
                    ?.querySelector<HTMLTableRowElement>(
                      `tr[data-record-key="${CSS.escape(keyToFocus)}"]`,
                    )
                    ?.focus();
                });
              }}
            />
          )}
        </div>
      )}
    </section>
  );
});
