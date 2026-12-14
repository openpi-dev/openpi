import { Dialog } from "@astryxdesign/core/Dialog";
import { Clipboard, RefreshCw, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { WebProjectTrustStatus } from "../../../../runtime/trust-status.ts";
import { copyText } from "../../lib/clipboard.ts";
import { WebClient } from "../../protocol/client.ts";

export interface InspectionTarget {
  sessionId: string;
  sessionPath: string;
  cwd: string;
  model: string;
  modelKey?: string;
}

interface InspectionData {
  thinking?: {
    level: string;
    available: readonly string[];
    supported?: boolean;
    revision?: number;
  };
  trust?: WebProjectTrustStatus;
  errors: string[];
}

export function InspectionPanel({
  target,
  onClose,
  onOpenProviders,
}: {
  target: InspectionTarget;
  onClose: () => void;
  onOpenProviders?: () => void;
}) {
  const { t } = useTranslation();
  const client = useMemo(() => new WebClient(), []);
  const [revision, refresh] = useState(0);
  const [data, setData] = useState<InspectionData | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed" | null>(
    null,
  );
  const copy = (value: string) => {
    setCopyStatus(null);
    void copyText(value).then((success) =>
      setCopyStatus(success ? "copied" : "failed"),
    );
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision explicitly triggers a manual refresh.
  useEffect(() => {
    const controller = new AbortController();
    setData(null);
    setUpdatedAt(null);
    setCopyStatus(null);
    const read = async () => {
      const next: InspectionData = { errors: [] };
      const [thinking, trust] = await Promise.allSettled([
        client.thinking(target.sessionId, controller.signal),
        client.trust(target.sessionId, controller.signal),
      ]);
      if (
        thinking.status === "fulfilled" &&
        thinking.value.sessionId === target.sessionId
      )
        next.thinking = thinking.value;
      else next.errors.push(t("thinkingUnavailable"));
      if (
        trust.status === "fulfilled" &&
        (trust.value.workspace === undefined ||
          trust.value.workspace === target.cwd)
      )
        next.trust = trust.value;
      else next.errors.push(t("trustUnavailable"));
      if (controller.signal.aborted) return;
      setData(next);
      setUpdatedAt(new Date().toLocaleTimeString());
    };
    void read();
    return () => controller.abort();
  }, [client, target, revision, t]);

  const title = t("runtimeStatus");
  return (
    <Dialog
      isOpen
      onOpenChange={(open: boolean) => !open && onClose()}
      width={640}
      aria-label={title}
    >
      <section className="inspection-panel">
        <header className="inspection-heading">
          <div>
            <h2>{title}</h2>
            <p className="inspection-subtitle">{target.cwd}</p>
          </div>
          <div className="inspection-actions">
            <button
              type="button"
              className="icon-button"
              aria-label={t("refreshStatus")}
              disabled={!data}
              onClick={() => refresh((value) => value + 1)}
            >
              <RefreshCw />
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label={t("close")}
              onClick={onClose}
            >
              <X />
            </button>
          </div>
        </header>
        {copyStatus && (
          <p role="status">
            {t(copyStatus === "copied" ? "copiedMessage" : "copyFailed")}
          </p>
        )}
        {!data ? (
          <div className="inspection-loading" role="status">
            <p>{t("inspectionLoading")}</p>
            <div aria-hidden="true">
              <i />
              <i />
              <i />
            </div>
          </div>
        ) : (
          <>
            {data.errors.map((error) => (
              <p className="inspection-warning" role="alert" key={error}>
                {error}
              </p>
            ))}
            <section className="inspection-section">
              <h3>{t("modelAndThinking")}</h3>
              <dl>
                <dt>{t("selectedModel")}</dt>
                <dd>{target.model || t("noModels")}</dd>
                <dt>{t("thinkingLevel")}</dt>
                <dd>
                  {data.thinking?.supported === false
                    ? t("thinkingUnsupported")
                    : (data.thinking?.level ?? t("unknownState"))}
                </dd>
                {Boolean(data.thinking?.available.length) && (
                  <>
                    <dt>{t("availableThinking")}</dt>
                    <dd>{data.thinking?.available.join(" · ")}</dd>
                  </>
                )}
              </dl>
              {data.thinking?.supported === false && (
                <p className="inspection-note">
                  {t("thinkingUnsupportedHint")}
                </p>
              )}
              {data.thinking &&
                data.thinking.supported !== false &&
                !data.thinking.available.includes(data.thinking.level) && (
                  <p className="inspection-warning" role="status">
                    {t("thinkingLevelMismatch")}
                  </p>
                )}
            </section>
            <section className="inspection-section">
              <h3>{t("projectTrust")}</h3>
              <p>{t(`trust_${data.trust?.state ?? "unknown"}`)}</p>
              <dl>
                <dt>{t("savedTrustDecision")}</dt>
                <dd>
                  {t(`trustDecision_${data.trust?.decision ?? "unknown"}`)}
                </dd>
                <dt>{t("activeSessionTrust")}</dt>
                <dd>
                  {data.trust?.sessionTrusted === true
                    ? t("trustActiveYes")
                    : data.trust?.sessionTrusted === false
                      ? t("trustActiveNo")
                      : t("unknownState")}
                </dd>
              </dl>
              {data.trust?.refreshRequired === true && (
                <p className="inspection-warning">{t("trustRefreshNeeded")}</p>
              )}
            </section>
            {onOpenProviders && (
              <button
                type="button"
                className="inspection-provider-link"
                aria-label={t("openProviderSettings")}
                onClick={onOpenProviders}
              >
                <span>
                  <strong>{t("providerAvailability")}</strong>
                  <small>{t("authNotVerified")}</small>
                </span>
                {t("openProviderSettings")}
              </button>
            )}
            <div className="inspection-setup">
              <p className="inspection-note">{t("configurationViaPi")}</p>
              <code>/openpi-setup</code>
              <button
                type="button"
                className="inspection-copy"
                aria-label={t("copySetupCommand")}
                title={t("copySetupCommand")}
                onClick={() => copy("/openpi-setup")}
              >
                <Clipboard aria-hidden="true" />
              </button>
            </div>
            <p className="inspection-updated">
              {t("statusCaptured", { time: updatedAt })}
            </p>
          </>
        )}
      </section>
    </Dialog>
  );
}
