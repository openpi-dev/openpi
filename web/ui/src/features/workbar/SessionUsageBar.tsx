import {
  Popover,
  type PopoverTriggerRenderProps,
} from "@astryxdesign/core/Popover";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { ArrowDown, ArrowUp, ChevronDown, Gauge, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  WebModelSummary,
  WebSessionUsage,
} from "../../../../protocol/types.ts";

function validCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function SessionUsageBar({
  usage,
  workspace,
  sessionId,
  model,
  variant = "header",
}: {
  variant?: "header" | "dock";
  usage?: WebSessionUsage;
  workspace?: string;
  sessionId?: string;
  model?: WebModelSummary;
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  if (
    !usage ||
    ![
      usage.input,
      usage.output,
      usage.cacheRead,
      usage.cacheWrite,
      usage.total,
    ].every(validCounter)
  )
    return null;
  const context = usage.context;
  const format = (value: number) =>
    new Intl.NumberFormat(i18n.resolvedLanguage).format(value);
  const compact = (value: number) =>
    new Intl.NumberFormat("en", {
      notation: "compact",
      maximumFractionDigits: 0,
    })
      .format(value)
      .toLowerCase();
  const percent =
    context?.percent == null
      ? t("usageUnknown")
      : `${Math.round(context.percent)}%`;
  const precisePercent =
    context?.percent == null
      ? t("usageUnknown")
      : `${new Intl.NumberFormat(i18n.resolvedLanguage, {
          maximumFractionDigits: 1,
        }).format(context.percent)}%`;
  const capacity = context ? compact(context.contextWindow) : t("usageUnknown");
  const details = (
    <div className="session-usage-details">
      <div className="usage-details-heading">
        <h2>{t("sessionOverview")}</h2>
        <Tooltip content={t("close")} placement="below">
          <button
            className="icon-button"
            type="button"
            aria-label={t("close")}
            onClick={() => setOpen(false)}
          >
            <X aria-hidden="true" />
          </button>
        </Tooltip>
      </div>
      <section className="usage-section">
        <div className="usage-context-heading">
          <h3>{t("usageContextLabel")}</h3>
          <span>{precisePercent}</span>
        </div>
        <p className="usage-context-value">
          <strong>
            {context?.tokens == null
              ? t("usageUnknown")
              : format(context.tokens)}
          </strong>
          {context && <span> / {format(context.contextWindow)} tokens</span>}
        </p>
        {context?.percent != null && (
          <progress
            value={Math.max(0, Math.min(100, context.percent))}
            max={100}
            aria-label={t("sessionContextUsage")}
          />
        )}
        <p className="usage-help">{t("usageContextHelp")}</p>
        {model && (
          <div className="usage-context-model">
            <span>{model.name}</span>
            <span>
              {model.provider} / {model.id}
            </span>
          </div>
        )}
      </section>
      <section className="usage-section">
        <h3>{t("usageObservedContext")}</h3>
        {usage.observedContext ? (
          <>
            <p className="usage-help">
              {t("usageObservationSource", {
                sequence: usage.observedContext.sequence,
              })}
            </p>
            <dl className="usage-metrics">
              <div>
                <dt>{t("usageObservedSystem")}</dt>
                <dd>{format(usage.observedContext.systemBytes)} B</dd>
              </div>
              <div>
                <dt>
                  {t("usageObservedTools", {
                    count: usage.observedContext.toolCount,
                  })}
                </dt>
                <dd>{format(usage.observedContext.toolBytes)} B</dd>
              </div>
              <div>
                <dt>
                  {t("usageObservedConversation", {
                    count: usage.observedContext.messageCount,
                  })}
                </dt>
                <dd>{format(usage.observedContext.conversationBytes)} B</dd>
              </div>
            </dl>
            <p className="usage-help">{t("usageObservationMeasure")}</p>
            <p className="usage-help">
              {t("usageObservationOmitted", {
                count: usage.observedContext.omittedBlocks,
              })}
            </p>
            <p className="usage-help">{t("usageObservationBoundary")}</p>
            {usage.observedContext.modelId && (
              <p className="usage-help">
                {usage.observedContext.provider} /{" "}
                {usage.observedContext.modelId}
              </p>
            )}
          </>
        ) : (
          <p className="usage-help">{t("usageObservationMissing")}</p>
        )}
      </section>
      <section className="usage-section">
        <h3>{t("usageSessionTotals")}</h3>
        <dl className="usage-metrics">
          <div>
            <dt>{t("usageInputLabel")}</dt>
            <dd>{format(usage.input)}</dd>
          </div>
          <div>
            <dt>{t("usageOutputLabel")}</dt>
            <dd>{format(usage.output)}</dd>
          </div>
          <div>
            <dt>{t("usageCacheReadLabel")}</dt>
            <dd>{format(usage.cacheRead)}</dd>
          </div>
          <div>
            <dt>{t("usageCacheWriteLabel")}</dt>
            <dd>{format(usage.cacheWrite)}</dd>
          </div>
          <div>
            <dt>{t("usageTotalLabel")}</dt>
            <dd>{format(usage.total)}</dd>
          </div>
          {validCounter(usage.cost) && (
            <div>
              <dt>{t("usageCostLabel")}</dt>
              <dd>${usage.cost.toFixed(2)}</dd>
            </div>
          )}
        </dl>
        <p className="usage-help">{t("usageTotalsHelp")}</p>
      </section>
      {workspace && (
        <dl className="usage-workspace">
          <dt>{t("usageWorkspaceLabel")}</dt>
          <dd>{workspace}</dd>
        </dl>
      )}
      {sessionId && (
        <details className="usage-identity">
          <summary>
            <span>{t("usageSessionId")}</span>
            <ChevronDown aria-hidden="true" />
          </summary>
          <code>{sessionId}</code>
        </details>
      )}
    </div>
  );
  const ringPercent = Math.max(0, Math.min(100, context?.percent ?? 0));
  const ringRadius = 6;
  const ringCircumference = 2 * Math.PI * ringRadius;
  if (variant === "dock") {
    return (
      <div className="dsh-usage-dock">
        <Popover
          isOpen={open}
          onOpenChange={setOpen}
          placement="above"
          alignment="center"
          width="min(264px, calc(100vw - 24px))"
          label={t("sessionUsage")}
          isModal={false}
          hasCloseButton={false}
          content={details}
        >
          {(props: PopoverTriggerRenderProps) => (
            <button
              {...props}
              className="dsh-context-trigger"
              type="button"
              aria-label={t("usageOpenDetails", {
                input: compact(usage.input),
                output: compact(usage.output),
                percent,
                capacity,
              })}
            >
              <svg
                className="dsh-context-ring"
                width="14"
                height="14"
                viewBox="0 0 14 14"
                aria-hidden="true"
              >
                <circle
                  className="dsh-context-ring-track"
                  cx="7"
                  cy="7"
                  r={ringRadius}
                  fill="none"
                  strokeWidth="2"
                />
                <circle
                  className="dsh-context-ring-value"
                  cx="7"
                  cy="7"
                  r={ringRadius}
                  fill="none"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeDasharray={ringCircumference}
                  strokeDashoffset={ringCircumference * (1 - ringPercent / 100)}
                  transform="rotate(-90 7 7)"
                />
              </svg>
              <span>{percent}</span>
            </button>
          )}
        </Popover>
      </div>
    );
  }
  return (
    <div className="session-usage">
      <Popover
        isOpen={open}
        onOpenChange={setOpen}
        placement="below"
        alignment="end"
        width="min(360px, calc(100vw - 24px))"
        label={t("sessionUsage")}
        isModal={false}
        hasCloseButton={false}
        content={details}
      >
        {(props: PopoverTriggerRenderProps) => (
          <Tooltip
            content={t("usageOpenDetails", {
              input: format(usage.input),
              output: format(usage.output),
              percent: precisePercent,
              capacity,
            })}
            placement="below"
            isEnabled={!open}
          >
            <button
              {...props}
              className="session-usage-trigger"
              type="button"
              aria-label={t("usageOpenDetails", {
                input: compact(usage.input),
                output: compact(usage.output),
                percent,
                capacity,
              })}
            >
              <span className="usage-stat">
                <ArrowUp aria-hidden="true" />
                <span>{compact(usage.input)}</span>
              </span>
              <span className="usage-stat">
                <ArrowDown aria-hidden="true" />
                <span>{compact(usage.output)}</span>
              </span>
              <span className="usage-stat">
                <Gauge aria-hidden="true" />
                <span>
                  {percent}
                  {context && (
                    <span className="usage-capacity"> / {capacity}</span>
                  )}
                </span>
              </span>
            </button>
          </Tooltip>
        )}
      </Popover>
    </div>
  );
}
