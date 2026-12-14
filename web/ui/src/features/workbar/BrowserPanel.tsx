import { Tooltip } from "@astryxdesign/core/Tooltip";
import {
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  Globe2,
  Plus,
  RefreshCw,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { browserAddress } from "./browser-address.ts";
import { useBrowserBridge } from "./browser-bridge.ts";
import { useWorkbarReadingState } from "./workbar-reading-state.ts";

import { browserReadingIdForTab, MAX_BROWSER_TABS } from "./workbar-tabs.ts";
type BrowserTabActions = {
  onNewTab?: (url?: string) => void;
  tabLimitReached?: boolean;
};

function DirectBrowserPage({
  onNewTab,
  tabLimitReached,
  onTitle,
  onReady,
  initialUrl = "",
  readingId,
  active = true,
}: BrowserTabActions & {
  onTitle: (title: string) => void;
  onReady?: (open: ((url: string) => string | undefined) | undefined) => void;
  initialUrl?: string;
  readingId: number;
  active?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.resolvedLanguage ?? i18n.language ?? "en")
    .toLowerCase()
    .startsWith("zh");
  const prefix = useId();
  const addressInput = useRef<HTMLInputElement>(null);
  const reading = useWorkbarReadingState();
  const savedReading = reading?.browser?.pages[readingId];
  const [draft, setDraft] = useState(savedReading?.draft ?? initialUrl);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState({
    history: savedReading?.history ?? (initialUrl ? [initialUrl] : []),
    index: savedReading?.index ?? (initialUrl ? 0 : -1),
    revision: 0,
    loaded: false,
    unknown: false,
  });
  const url = page.history[page.index];
  const lastKnownUrl = useRef(url);
  useLayoutEffect(() => {
    if (reading?.browser)
      reading.browser.pages[readingId] = {
        draft,
        history: page.history.map((item, index) =>
          index === page.index ? (lastKnownUrl.current ?? item) : item,
        ),
        index: page.index,
      };
  }, [reading, readingId, draft, page]);
  const containerId = `${prefix}-container`;
  const pageId = `${prefix}-${page.revision}`;
  const revisionRef = useRef(page.revision);
  const loading = Boolean(url) && !page.loaded && !page.unknown;

  const navigate = useCallback(
    (history: string[], index: number) => {
      const next = history[index];
      if (!next) return;
      lastKnownUrl.current = next;
      const nextRevision = revisionRef.current + 1;
      revisionRef.current = nextRevision;
      setPage({
        history,
        index,
        revision: nextRevision,
        loaded: false,
        unknown: false,
      });
      setDraft(next);
      setError(null);
      onTitle(new URL(next).host);
      return `${prefix}-${nextRevision}`;
    },
    [onTitle, prefix],
  );

  const openAddress = useCallback(
    (rawUrl: string) => {
      const next = browserAddress(rawUrl, window.location.origin);
      if (!next) {
        setError(t("browserAddressNotAllowed"));
        return undefined;
      }
      if (next === url) return navigate(page.history, page.index);
      const history = [...page.history.slice(0, page.index + 1), next].slice(
        -64,
      );
      return navigate(history, history.length - 1);
    },
    [navigate, page.history, page.index, t, url],
  );
  const openAddressRef = useRef(openAddress);
  openAddressRef.current = openAddress;
  useEffect(() => {
    if (!active) {
      onReady?.(undefined);
      return;
    }
    onReady?.((targetUrl) => openAddressRef.current(targetUrl));
    return () => onReady?.(undefined);
  }, [active, onReady]);

  const bridge = useBrowserBridge(
    pageId,
    (state) => {
      lastKnownUrl.current = state.url;
      const cached = reading?.browser?.pages[readingId];
      if (cached)
        cached.history = cached.history.map((item, index) =>
          index === cached.index ? state.url : item,
        );
      if (document.activeElement !== addressInput.current) setDraft(state.url);
      onTitle(state.title || new URL(state.url).host);
    },
    (nextUrl) => {
      if (!active) return;
      if (onNewTab) onNewTab(nextUrl);
      else openAddressRef.current(nextUrl);
    },
  );
  const currentUrl = bridge.page?.url ?? url;
  const addressStale = Boolean(currentUrl) && draft.trim() !== currentUrl;

  return (
    <div
      id={containerId}
      data-openpi-browser-target={url ? pageId : undefined}
      className="browser-tool browser-direct-tool"
      aria-busy={loading || undefined}
    >
      <form
        className="browser-toolbar"
        onSubmit={(event) => {
          event.preventDefault();
          openAddress(draft);
        }}
      >
        <div className="browser-navigation">
          <Tooltip content={t("browserBack")} placement="below">
            <button
              type="button"
              aria-label={t("browserBack")}
              disabled={
                bridge.page
                  ? !bridge.page.canGoBack
                  : page.unknown || page.index <= 0
              }
              onClick={() =>
                bridge.page
                  ? bridge.command("back")
                  : navigate(page.history, page.index - 1)
              }
            >
              <ArrowLeft aria-hidden="true" />
            </button>
          </Tooltip>
          <Tooltip content={t("browserForward")} placement="below">
            <button
              type="button"
              aria-label={t("browserForward")}
              disabled={
                bridge.page
                  ? !bridge.page.canGoForward
                  : page.unknown || page.index >= page.history.length - 1
              }
              onClick={() =>
                bridge.page
                  ? bridge.command("forward")
                  : navigate(page.history, page.index + 1)
              }
            >
              <ArrowRight aria-hidden="true" />
            </button>
          </Tooltip>
          <Tooltip content={t("browserReload")} placement="below">
            <button
              type="button"
              aria-label={t("browserReload")}
              disabled={!url}
              onClick={() =>
                bridge.page
                  ? bridge.command("reload")
                  : navigate(page.history, page.index)
              }
            >
              <RefreshCw aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
        <div className="browser-address-box">
          <input
            ref={addressInput}
            className="browser-address"
            aria-label={t("browserAddress")}
            title={t(bridge.page ? "browserAddress" : "browserEnteredAddress")}
            value={draft}
            placeholder="https://"
            spellCheck={false}
            data-stale={addressStale ? "true" : undefined}
            onChange={(event) => {
              setDraft(event.currentTarget.value);
              setError(null);
            }}
          />
          <Tooltip content={t("browserGo")} placement="below">
            <button
              type="submit"
              className="browser-address-go"
              aria-label={t("browserGo")}
              disabled={!draft.trim()}
            >
              <ArrowRight aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
        {onNewTab && (
          <Tooltip
            content={
              tabLimitReached
                ? t("browserTabLimit", { count: MAX_BROWSER_TABS })
                : t("browserAddTab")
            }
            placement="below"
          >
            <button
              type="button"
              aria-label={t("browserAddTab")}
              disabled={tabLimitReached}
              onClick={() => onNewTab()}
            >
              <Plus aria-hidden="true" />
            </button>
          </Tooltip>
        )}
        <Tooltip
          content={
            currentUrl && !bridge.page
              ? t("browserDirectHint")
              : t("openExternalBrowser")
          }
          placement="below"
        >
          <button
            type="button"
            aria-label={t("openExternalBrowser")}
            disabled={!currentUrl || (!bridge.page && page.unknown)}
            onClick={() =>
              currentUrl &&
              window.open(currentUrl, "_blank", "noopener,noreferrer")
            }
          >
            <ExternalLink aria-hidden="true" />
          </button>
        </Tooltip>
      </form>
      <div className="browser-feedback">
        {error && (
          <p className="workbar-error" role="alert">
            {error}
          </p>
        )}
      </div>
      <div className="browser-direct-viewport" aria-busy={loading || undefined}>
        {loading && (
          <div className="browser-loading-bar" role="status" aria-live="polite">
            <span className="browser-loading-label">
              {isZh ? "正在加载页面…" : "Loading page…"}
            </span>
          </div>
        )}
        {url ? (
          <iframe
            key={page.revision}
            data-openpi-browser-page={pageId}
            data-openpi-browser-document={bridge.page?.document}
            data-openpi-browser-url={bridge.page?.url}
            data-openpi-browser-title={bridge.page?.title}
            src={url}
            title={t("browserPageTitle", { address: new URL(url).host })}
            referrerPolicy="no-referrer"
            sandbox="allow-scripts allow-forms allow-same-origin allow-popups allow-popups-to-escape-sandbox"
            onLoad={() =>
              setPage((current) =>
                current.revision !== page.revision
                  ? current
                  : {
                      ...current,
                      loaded: true,
                      unknown: current.loaded,
                    },
              )
            }
          />
        ) : (
          <div className="browser-placeholder">
            <Globe2 aria-hidden="true" />
            <span>{t("browserReady")}</span>
            <small className="browser-permission-note">
              {bridge.ready
                ? isZh
                  ? "浏览增强已开启 · 受限站点可在外部浏览器打开"
                  : "Enhanced mode · Open restricted sites externally"
                : isZh
                  ? "沙箱内嵌预览 · 受限站点可在外部浏览器打开"
                  : "Sandboxed embed · Open restricted sites externally"}
            </small>
          </div>
        )}
      </div>
      {url && page.unknown && !bridge.page && (
        <p className="browser-notice" role="status">
          {t("browserLocationUnknown")}
        </p>
      )}
    </div>
  );
}

export function BrowserPanel({
  tabId,
  initialUrl,
  active = true,
  onReady,
  onTitleChange,
  onNewTab,
  tabLimitReached,
}: BrowserTabActions & {
  tabId?: string;
  initialUrl?: string;
  active?: boolean;
  onReady?: (open: ((url: string) => string | undefined) | undefined) => void;
  onTitleChange?: (title: string) => void;
}) {
  const reading = useWorkbarReadingState();
  const readingId = browserReadingIdForTab(tabId);
  const savedTab = reading?.browser?.tabs.find((item) => item.id === readingId);
  const [title, setTitle] = useState(savedTab?.title ?? "");
  const handleTitle = useCallback(
    (nextTitle: string) => {
      setTitle(nextTitle);
      onTitleChange?.(nextTitle);
    },
    [onTitleChange],
  );
  useLayoutEffect(() => {
    if (!reading) return;
    const existingTabs = reading.browser?.tabs ?? [];
    const others = existingTabs.filter((item) => item.id !== readingId);
    reading.browser = {
      tabs: [
        ...others,
        {
          id: readingId,
          title,
          ...(initialUrl ? { initialUrl } : {}),
        },
      ],
      selected: active ? readingId : (reading.browser?.selected ?? readingId),
      pages: reading.browser?.pages ?? {},
    };
  }, [reading, readingId, title, initialUrl, active]);
  return (
    <div className="browser-workspace">
      <DirectBrowserPage
        readingId={readingId}
        onNewTab={onNewTab}
        tabLimitReached={tabLimitReached}
        initialUrl={initialUrl ?? savedTab?.initialUrl}
        active={active}
        onReady={onReady}
        onTitle={handleTitle}
      />
    </div>
  );
}
