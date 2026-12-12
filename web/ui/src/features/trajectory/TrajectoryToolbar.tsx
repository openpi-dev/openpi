/** Trajectory toolbar: timeline mode and ledger fold controls. */
/** Adapted from DeepSeek Harness TrajectoryToolbar.tsx at 741a7ae1a5; see LICENSE.dsh. */

import { Search } from "lucide-react";
import { useTranslation } from "react-i18next";

export interface TrajectoryToolbarProps {
  /** Whether timeline blocks use recorded durations instead of equal widths. */
  actualDuration: boolean;
  /** Toggle recorded-duration vs equal-width blocks. */
  onActualDurationChange: (actualDuration: boolean) => void;
  /** Whether timeline retains real wall-clock idle gaps between events. */
  actualTime: boolean;
  /** Toggle wall-clock timing vs idle-compressed timing. */
  onActualTimeChange: (actualTime: boolean) => void;
  /** Whether every collapsible turn is currently folded. */
  allTurnsCollapsed: boolean;
  /** Fold or expand every collapsible turn. */
  onToggleAllTurns: () => void;
  /** Whether every collapsible assistant's tool calls are currently folded. */
  allAssistantsCollapsed: boolean;
  /** Fold or expand tool calls under every collapsible assistant. */
  onToggleAllAssistants: () => void;
  /** Whether every parent tool's nested subcalls are currently folded. */
  allSubCallsCollapsed: boolean;
  /** Fold or expand nested subcalls under every tool. */
  onToggleAllSubCalls: () => void;
  /** Current live ledger search query. */
  searchQuery: string;
  /** Update the live ledger search query. */
  onSearchQueryChange: (query: string) => void;
}

export function TrajectoryToolbar({
  actualDuration,
  onActualDurationChange,
  actualTime,
  onActualTimeChange,
  allTurnsCollapsed,
  onToggleAllTurns,
  allAssistantsCollapsed,
  onToggleAllAssistants,
  allSubCallsCollapsed,
  onToggleAllSubCalls,
  searchQuery,
  onSearchQueryChange,
}: TrajectoryToolbarProps) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language?.toLowerCase().startsWith("zh");

  const labels = isZh
    ? {
        toolbarAria: "轨迹工具栏",
        duration: "时长",
        useActualDuration: "使用实际时长",
        useEqualWidth: "使用等宽操作",
        actualTime: "实际时间",
        actualTimeTitle: "在时间轴中保留真实等待间隔",
        turns: "轮次",
        expandTurns: "展开所有轮次",
        collapseTurns: "收起所有轮次",
        calls: "调用",
        expandCalls: "展开所有调用",
        collapseCalls: "收起所有调用",
        subCalls: "子调用",
        expandSubCalls: "展开所有子调用",
        collapseSubCalls: "收起所有子调用",
        searchPlaceholder: "搜索",
      }
    : {
        toolbarAria: "Trajectory toolbar",
        duration: "Duration",
        useActualDuration: "Use actual duration",
        useEqualWidth: "Use equal-width blocks",
        actualTime: "Actual time",
        actualTimeTitle: "Retain real wall-clock idle gaps on timeline",
        turns: "Turns",
        expandTurns: "Expand all turns",
        collapseTurns: "Collapse all turns",
        calls: "Calls",
        expandCalls: "Expand all calls",
        collapseCalls: "Collapse all calls",
        subCalls: "Sub-calls",
        expandSubCalls: "Expand all sub-calls",
        collapseSubCalls: "Collapse all sub-calls",
        searchPlaceholder: "Search",
      };

  return (
    <div
      className="trajectory-toolbar"
      role="toolbar"
      aria-label={labels.toolbarAria}
    >
      <div className="trajectory-toolbar-inner">
        <div className="trajectory-toolbar-actions">
          <button
            type="button"
            className="trajectory-toolbar-toggle"
            aria-label={labels.useActualDuration}
            aria-pressed={actualDuration}
            title={
              actualDuration ? labels.useEqualWidth : labels.useActualDuration
            }
            onClick={() => onActualDurationChange(!actualDuration)}
          >
            <svg
              className="trajectory-toolbar-toggle-icon"
              viewBox="0 0 16 16"
              fill="none"
              aria-hidden="true"
            >
              <circle cx="8" cy="8" r="5.25" />
              <path d="M8 4.75V8l2.25 1.5" />
            </svg>
            {labels.duration}
          </button>
          <button
            type="button"
            className="trajectory-toolbar-control"
            role="switch"
            aria-checked={actualTime}
            title={labels.actualTimeTitle}
            hidden
            onClick={() => onActualTimeChange(!actualTime)}
          >
            <span>{labels.actualTime}</span>
            <span
              className="trajectory-control-track"
              data-on={actualTime || undefined}
              aria-hidden="true"
            >
              <span className="trajectory-control-thumb" />
            </span>
          </button>
          <button
            type="button"
            className="trajectory-toolbar-action"
            aria-label={
              allTurnsCollapsed ? labels.expandTurns : labels.collapseTurns
            }
            aria-pressed={allTurnsCollapsed}
            title={
              allTurnsCollapsed ? labels.expandTurns : labels.collapseTurns
            }
            onClick={onToggleAllTurns}
          >
            <span className="trajectory-action-icon" aria-hidden="true">
              {allTurnsCollapsed ? "⊞" : "⊟"}
            </span>
            {labels.turns}
          </button>
          <button
            type="button"
            className="trajectory-toolbar-action"
            aria-label={
              allAssistantsCollapsed ? labels.expandCalls : labels.collapseCalls
            }
            aria-pressed={allAssistantsCollapsed}
            title={
              allAssistantsCollapsed ? labels.expandCalls : labels.collapseCalls
            }
            onClick={onToggleAllAssistants}
          >
            <span className="trajectory-action-icon" aria-hidden="true">
              {allAssistantsCollapsed ? "⊞" : "⊟"}
            </span>
            {labels.calls}
          </button>
          <button
            type="button"
            className="trajectory-toolbar-action"
            aria-label={
              allSubCallsCollapsed
                ? labels.expandSubCalls
                : labels.collapseSubCalls
            }
            aria-pressed={allSubCallsCollapsed}
            title={
              allSubCallsCollapsed
                ? labels.expandSubCalls
                : labels.collapseSubCalls
            }
            onClick={onToggleAllSubCalls}
          >
            <span className="trajectory-action-icon" aria-hidden="true">
              {allSubCallsCollapsed ? "⊞" : "⊟"}
            </span>
            {labels.subCalls}
          </button>
        </div>
        <label className="trajectory-search">
          <Search aria-hidden="true" />
          <input
            type="search"
            aria-label={t("trajectorySearch")}
            placeholder={labels.searchPlaceholder}
            value={searchQuery}
            onChange={(event) => onSearchQueryChange(event.currentTarget.value)}
          />
        </label>
      </div>
    </div>
  );
}
