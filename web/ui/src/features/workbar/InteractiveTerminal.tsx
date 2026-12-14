import { Dialog } from "@astryxdesign/core/Dialog";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import { ArrowDown, RefreshCw, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { WebInteractiveTerminalEvent } from "../../../../protocol/types.ts";
import { WebClient } from "../../protocol/client.ts";
import { useWorkbarReadingState } from "./workbar-reading-state.ts";

type TerminalStatus =
  | "connecting"
  | "reconnecting"
  | "restarting"
  | "ready"
  | "exited"
  | "error";

type TerminalConnection = {
  reconnect: () => void;
  suspend: () => void;
  scrollToBottom: () => void;
  activate: () => void;
};

function isDarkMode() {
  if (typeof document === "undefined") return true;
  const root = document.documentElement;
  const theme = root.dataset.theme;
  if (theme === "dark" || theme === "pine") return true;
  if (theme === "light" || theme === "mist" || theme === "rose") return false;
  if (typeof getComputedStyle === "function") {
    const scheme = getComputedStyle(root).colorScheme;
    if (scheme.includes("dark")) return true;
    if (scheme.includes("light")) return false;
  }
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
}

const DEFAULT_TERMINAL_FONT_FAMILY =
  '"SF Mono", "JetBrains Mono", "Fira Code", Consolas, "Liberation Mono", Menlo, monospace';
const DEFAULT_TERMINAL_FONT_SIZE = 13;

function readRootCssVar(name: string) {
  if (typeof document === "undefined") return "";
  const root = document.documentElement;
  const inline = root.style?.getPropertyValue(name)?.trim() ?? "";
  if (inline) return inline;
  if (typeof getComputedStyle === "function") {
    return getComputedStyle(root).getPropertyValue(name).trim();
  }
  return "";
}

function terminalFontOptions() {
  const rawSize = readRootCssVar("--dsh-terminal-font-size");
  const parsedSize = rawSize ? Number.parseFloat(rawSize) : Number.NaN;
  const fontSize =
    Number.isFinite(parsedSize) && parsedSize >= 8 && parsedSize <= 40
      ? parsedSize
      : DEFAULT_TERMINAL_FONT_SIZE;
  const rawFamily = readRootCssVar("--dsh-terminal-font-family");
  const fontFamily = rawFamily || DEFAULT_TERMINAL_FONT_FAMILY;
  return { fontSize, fontFamily };
}

function readColor(value: string | undefined, fallback: string) {
  if (!value || value === "transparent" || value === "rgba(0, 0, 0, 0)")
    return fallback;
  return value;
}

function terminalTheme(host?: HTMLElement | null) {
  const dark = isDarkMode();
  const style =
    host && typeof getComputedStyle === "function"
      ? getComputedStyle(host)
      : null;
  const background = readColor(
    style?.backgroundColor,
    dark ? "#151517" : "#ffffff",
  );
  const foreground = readColor(style?.color, dark ? "#f9fafb" : "#0f1115");
  if (!dark) {
    return {
      background,
      foreground,
      cursor: foreground,
      cursorAccent: background,
      selectionBackground: "rgba(65, 118, 230, 0.22)",
      black: "#1b1b1c",
      red: "#c41a16",
      green: "#01873c",
      yellow: "#a36a16",
      blue: "#2563eb",
      magenta: "#7c3aed",
      cyan: "#0e7490",
      white: "#61666b",
      brightBlack: "#81858c",
      brightRed: "#dc2626",
      brightGreen: "#16a34a",
      brightYellow: "#ca8a04",
      brightBlue: "#4176e6",
      brightMagenta: "#9333ea",
      brightCyan: "#0891b2",
      brightWhite: "#0f1115",
    };
  }
  return {
    background,
    foreground,
    cursor: foreground,
    cursorAccent: background,
    selectionBackground: "rgba(122, 170, 255, 0.26)",
    black: "#1d2227",
    red: "#ff7b72",
    green: "#56d364",
    yellow: "#e3b341",
    blue: "#79c0ff",
    magenta: "#d2a8ff",
    cyan: "#39c5cf",
    white: "#e6edf3",
    brightBlack: "#6e7681",
    brightRed: "#ffa198",
    brightGreen: "#7ee787",
    brightYellow: "#f2cc60",
    brightBlue: "#a5d6ff",
    brightMagenta: "#d2a8ff",
    brightCyan: "#56d4dd",
    brightWhite: "#ffffff",
  };
}

export function InteractiveTerminal({
  sessionId,
  cwd,
  tabId,
  active = true,
  canFocusOnMount,
  onConnectionChange,
}: {
  sessionId: string;
  cwd: string;
  tabId?: string;
  active?: boolean;
  canFocusOnMount?: () => boolean;
  onConnectionChange?: (state: { id: string | null; pending: boolean }) => void;
}) {
  const { t } = useTranslation();
  const client = useMemo(() => new WebClient(), []);
  const reading = useWorkbarReadingState();
  const saved = tabId ? reading?.terminals?.[tabId] : reading?.terminal;
  const cwdName =
    cwd
      .replace(/[\\/]+$/u, "")
      .split(/[\\/]/u)
      .pop() || cwd;
  const activeRef = useRef(active);
  activeRef.current = active;
  const mountFocus = useRef(canFocusOnMount);
  const container = useRef<HTMLDivElement>(null);
  const restartFocusIntent = useRef<{
    sessionId: string;
    cwd: string;
    generation: number;
  } | null>(null);
  const terminalId = useRef<string | null>(saved?.id ?? null);
  const [status, setStatus] = useState<TerminalStatus>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [outputResynced, setOutputResynced] = useState(false);
  const [generation, setGeneration] = useState(0);
  const connection = useRef<TerminalConnection | null>(null);
  const restartInFlight = useRef<TerminalConnection | null>(null);
  const [restartOpen, setRestartOpen] = useState(false);
  const [restartPending, setRestartPending] = useState(false);
  const [restartError, setRestartError] = useState<string | null>(null);
  const connectionChange = useRef(onConnectionChange);
  connectionChange.current = onConnectionChange;
  useEffect(() => {
    connectionChange.current?.({
      id: terminalId.current,
      pending: ["connecting", "reconnecting", "restarting"].includes(status),
    });
  }, [status]);

  useEffect(() => {
    const host = container.current;
    if (!host) return;
    const savedTerminal = tabId
      ? reading?.terminals?.[tabId]
      : reading?.terminal;
    terminalId.current ??= savedTerminal?.id ?? null;
    let disposed = false;
    let exited = false;
    let connected = false;
    let opening = false;
    let offset: number | undefined;
    let inputStopped = false;
    let pendingInput = Promise.resolve<unknown>(undefined);
    let bufferedInput: { data: string } | null = null;
    let streamAbort = new AbortController();
    setStatus("connecting");
    setError(null);
    setExitCode(null);
    setShowScrollToBottom(false);
    setOutputResynced(false);
    setRestartOpen(false);
    setRestartPending(false);
    setRestartError(null);

    const initialFont = terminalFontOptions();
    const terminal = new XTerm({
      minimumContrastRatio: 4.5,
      cursorBlink: true,
      fontFamily: initialFont.fontFamily,
      fontSize: initialFont.fontSize,
      lineHeight: 1.25,
      scrollback: 8_000,
      screenReaderMode: true,
      disableStdin: true,
      theme: terminalTheme(host),
    });
    let restoreViewport = savedTerminal ? { ...savedTerminal } : undefined;
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host);
    const syncTerminalAppearance = () => {
      if (disposed) return;
      terminal.options.theme = terminalTheme(host);
      const nextFont = terminalFontOptions();
      const fontChanged =
        terminal.options.fontSize !== nextFont.fontSize ||
        terminal.options.fontFamily !== nextFont.fontFamily;
      if (fontChanged) {
        terminal.options.fontSize = nextFont.fontSize;
        terminal.options.fontFamily = nextFont.fontFamily;
        if (host.offsetWidth && host.offsetHeight) {
          try {
            fit.fit();
          } catch {}
        }
      }
    };
    const themeObserver =
      typeof MutationObserver === "undefined"
        ? undefined
        : new MutationObserver(syncTerminalAppearance);
    themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-palette", "style", "class"],
    });
    const colorSchemeMedia = window.matchMedia?.(
      "(prefers-color-scheme: dark)",
    );
    colorSchemeMedia?.addEventListener?.("change", syncTerminalAppearance);
    const focusIntent = restartFocusIntent.current;
    restartFocusIntent.current = null;
    // Opening the tool is the focus intent. A delayed connection must not
    // steal focus back after the user has moved to another input or panel.
    if (
      !host.closest("[hidden], [inert]") &&
      ((generation === 0 && (mountFocus.current?.() ?? true)) ||
        host
          .closest(".interactive-terminal")
          ?.contains(document.activeElement) ||
        (focusIntent?.sessionId === sessionId &&
          focusIntent.cwd === cwd &&
          focusIntent.generation === generation &&
          document.activeElement === document.body))
    )
      terminal.focus();
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      const key = event.key.toLowerCase();
      if (key === "escape") event.stopPropagation();
      if ((event.ctrlKey || event.metaKey) && key === "v") return false;
      if (
        (event.ctrlKey || event.metaKey) &&
        key === "c" &&
        terminal.hasSelection()
      )
        return false;
      return true;
    });

    const isCurrent = (controller: AbortController) =>
      !disposed && streamAbort === controller && !controller.signal.aborted;
    const suspend = () => {
      connected = false;
      inputStopped = true;
      bufferedInput = null;
      terminal.options.disableStdin = true;
      streamAbort.abort();
    };
    const failInput = (reason: unknown) => {
      if (disposed) return;
      suspend();
      setError(reason instanceof Error ? reason.message : t("terminalError"));
      setStatus("error");
    };
    const enqueueInput = (request: () => Promise<unknown>) => {
      if (inputStopped || disposed) return;
      const controller = streamAbort;
      pendingInput = pendingInput
        .then(() => {
          if (isCurrent(controller) && !inputStopped && connected && !exited)
            return request();
        })
        .catch((reason) => {
          if (isCurrent(controller)) failInput(reason);
        });
    };
    const writeInput = (data: string) => {
      const id = terminalId.current;
      if (!id || !activeRef.current || !connected || exited || inputStopped)
        return;
      for (const chunk of data.match(/[\s\S]{1,32768}/gu) ?? []) {
        if (
          bufferedInput &&
          bufferedInput.data.length + chunk.length <= 65_536
        ) {
          bufferedInput.data += chunk;
          continue;
        }
        const next = { data: chunk };
        bufferedInput = next;
        enqueueInput(async () => {
          if (bufferedInput === next) bufferedInput = null;
          await client.writeInteractiveTerminal(sessionId, id, next.data);
        });
      }
    };
    const resize = (cols: number, rows: number) => {
      const id = terminalId.current;
      if (!id || !connected || exited || inputStopped) return;
      bufferedInput = null;
      enqueueInput(() =>
        client.resizeInteractiveTerminal(sessionId, id, cols, rows),
      );
    };
    const fitTerminal = () => {
      if (!host.offsetWidth || !host.offsetHeight) return;
      try {
        fit.fit();
      } catch {}
    };
    const syncReadingPosition = (
      viewport = terminal.buffer.active.viewportY,
    ) => {
      const atBottom = viewport >= terminal.buffer.active.baseY;
      setShowScrollToBottom(!atBottom);
      const id = terminalId.current;
      if (reading && id && !restoreViewport) {
        const value = {
          ...(tabId ? reading.terminals?.[tabId] : reading.terminal),
          id,
          viewport,
          atBottom,
        };
        if (tabId) (reading.terminals ??= {})[tabId] = value;
        else reading.terminal = value;
      }
    };
    const applyEvent = (event: WebInteractiveTerminalEvent) => {
      if (disposed) return;
      if (event.type === "output") {
        if (event.reset) {
          terminal.reset();
          // Initial replay also resets a fresh display; only a reset after a
          // known cursor means the existing output was resynchronized.
          if (offset !== undefined) setOutputResynced(true);
        } else if (offset !== undefined && event.offset <= offset) return;
        terminal.write(event.data, () => {
          if (disposed) return;
          if (restoreViewport) {
            if (restoreViewport.atBottom) terminal.scrollToBottom();
            else terminal.scrollToLine(restoreViewport.viewport);
            restoreViewport = undefined;
          }
          syncReadingPosition();
        });
        offset = event.offset;
        return;
      }
      exited = true;
      connected = false;
      terminal.options.disableStdin = true;
      streamAbort.abort();
      setExitCode(event.type === "exit" ? event.exitCode : null);
      setStatus("exited");
    };
    const onData = terminal.onData(writeInput);
    const onScroll = terminal.onScroll(syncReadingPosition);
    const onResize = terminal.onResize(({ cols, rows }) => resize(cols, rows));
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(fitTerminal);
    observer?.observe(host);

    const start = async () => {
      if (disposed || opening || connected) return;
      opening = true;
      suspend();
      const controller = new AbortController();
      streamAbort = controller;
      // An interrupted input is never retried with the new connection.
      pendingInput = Promise.resolve();
      const id = terminalId.current;
      setStatus(id ? "reconnecting" : "connecting");
      setError(null);
      fitTerminal();
      try {
        const info = id
          ? await client.interactiveTerminal(sessionId, id, controller.signal)
          : await client.createInteractiveTerminal(
              sessionId,
              terminal.cols,
              terminal.rows,
              controller.signal,
              tabId ? `${tabId}:${generation}` : undefined,
            );
        if (!isCurrent(controller)) return;
        if (
          !info.id ||
          info.sessionId !== sessionId ||
          info.cwd !== cwd ||
          (id && info.id !== id)
        )
          throw new Error(t("inspectionChanged"));
        opening = false;
        terminalId.current = info.id;
        if (reading) {
          const value = {
            viewport: 0,
            atBottom: true,
            ...(tabId ? reading.terminals?.[tabId] : reading.terminal),
            id: info.id,
          };
          if (tabId) (reading.terminals ??= {})[tabId] = value;
          else reading.terminal = value;
        }
        exited = info.exited;
        connected = !info.exited;
        inputStopped = info.exited;
        terminal.options.disableStdin = info.exited;
        setStatus(info.exited ? "exited" : "ready");
        setExitCode(info.exitCode);
        fitTerminal();
        if (!info.exited) resize(terminal.cols, terminal.rows);
        await client.streamInteractiveTerminal(
          sessionId,
          info.id,
          offset,
          controller.signal,
          (event) => {
            if (isCurrent(controller)) applyEvent(event);
          },
        );
        if (isCurrent(controller) && !exited)
          failInput(new Error(t("terminalDisconnected")));
      } catch (reason) {
        if (isCurrent(controller)) failInput(reason);
      } finally {
        if (streamAbort === controller) opening = false;
      }
    };
    const scope = {
      reconnect: () => {
        void start();
      },
      suspend,
      scrollToBottom: () => {
        if (disposed) return;
        terminal.scrollToBottom();
        terminal.focus();
      },
      activate: () => {
        if (disposed || !host.offsetWidth || !host.offsetHeight) return;
        try {
          fit.fit();
        } catch {}
        const focused = document.activeElement;
        if (
          !host.closest("[hidden], [inert]") &&
          (focused === null ||
            focused === document.body ||
            Boolean(host.closest(".workbar-panel")?.contains(focused))) &&
          !document.querySelector('[role="dialog"]')
        ) {
          terminal.focus();
        }
      },
    };
    connection.current = scope;
    void start();

    return () => {
      disposed = true;
      themeObserver?.disconnect();
      colorSchemeMedia?.removeEventListener?.("change", syncTerminalAppearance);
      suspend();
      if (connection.current === scope) connection.current = null;
      if (restartInFlight.current === scope) restartInFlight.current = null;
      observer?.disconnect();
      onData.dispose();
      onScroll.dispose();
      onResize.dispose();
      void pendingInput.catch(() => undefined);
      terminal.dispose();
      terminalId.current = null;
    };
  }, [client, cwd, generation, sessionId, t, reading, tabId]);

  const wasActive = useRef(active);
  useEffect(() => {
    const previouslyActive = wasActive.current;
    wasActive.current = active;
    if (active && !previouslyActive) {
      connection.current?.activate();
    }
  }, [active]);

  const restart = async (returnFocus: boolean) => {
    const scope = connection.current;
    if (!scope || restartInFlight.current) return;
    restartInFlight.current = scope;
    setRestartPending(true);
    setRestartError(null);
    setStatus("restarting");
    setError(null);
    scope.suspend();
    const id = terminalId.current;
    try {
      if (id) await client.closeInteractiveTerminal(sessionId, id);
      if (connection.current !== scope) return;
      terminalId.current = null;
      if (reading) {
        if (tabId) {
          const title = reading.terminals?.[tabId]?.title;
          (reading.terminals ??= {})[tabId] = {
            viewport: 0,
            atBottom: true,
            title,
          };
        } else reading.terminal = undefined;
      }
      if (returnFocus)
        restartFocusIntent.current = {
          sessionId,
          cwd,
          generation: generation + 1,
        };
      setRestartOpen(false);
      setGeneration((value) => value + 1);
    } catch (reason) {
      if (connection.current === scope) {
        const message =
          reason instanceof Error ? reason.message : t("terminalError");
        setError(message);
        setRestartError(message);
        setStatus("error");
        restartInFlight.current = null;
        setRestartPending(false);
      }
    }
  };

  const resting = status === "ready" && !error && !outputResynced;

  return (
    <section
      className="interactive-terminal"
      aria-label={t("terminal")}
      data-resting={resting || undefined}
      title={resting ? cwd : undefined}
    >
      <header
        className="interactive-terminal-status"
        data-resting={resting || undefined}
      >
        <div className={resting ? "sr-only" : undefined}>
          <span
            className={`terminal-status-dot ${status}`}
            aria-hidden="true"
          />
          <span className="terminal-cwd" title={cwd}>
            {cwdName}
          </span>
          {resting && <span>{t("connected")}</span>}
        </div>
        <div className="interactive-terminal-actions">
          {status === "error" && (
            <button
              type="button"
              aria-label={t("reconnectTerminal")}
              title={t("reconnectTerminal")}
              className="terminal-reconnect-action"
              disabled={restartPending}
              onClick={() => connection.current?.reconnect()}
            >
              <RefreshCw aria-hidden="true" />
              <span>{t("reconnectTerminal")}</span>
            </button>
          )}
          <Tooltip content={t("restartTerminal")} placement="below">
            <button
              type="button"
              aria-label={t("restartTerminal")}
              disabled={
                restartPending ||
                status === "connecting" ||
                status === "reconnecting"
              }
              onClick={() => {
                setRestartError(null);
                setRestartOpen(true);
              }}
            >
              <RotateCcw aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
      </header>
      {!resting && (
        <div className="interactive-terminal-notice" aria-live="polite">
          {error ? (
            <span className="error">{error}</span>
          ) : status === "exited" ? (
            <span>
              {exitCode === null
                ? t("terminalExited")
                : t("terminalExitCode", { code: exitCode })}
            </span>
          ) : status === "connecting" ? (
            <span>{t("terminalConnecting")}</span>
          ) : status === "reconnecting" ? (
            <span>{t("terminalReconnecting")}</span>
          ) : status === "restarting" ? (
            <span>{t("terminalRestarting")}</span>
          ) : null}
          {outputResynced && (
            <span className="terminal-output-resynced">
              {t("terminalOutputResynced")}
            </span>
          )}
        </div>
      )}
      <div className="interactive-terminal-viewport">
        <div ref={container} className="interactive-terminal-host" />
        {showScrollToBottom && (
          <button
            type="button"
            className="terminal-scroll-bottom"
            onClick={() => connection.current?.scrollToBottom()}
          >
            <ArrowDown aria-hidden="true" />
            <span>{t("terminalScrollToBottom")}</span>
          </button>
        )}
      </div>
      <Dialog
        key={`${sessionId}:${cwd}`}
        isOpen={restartOpen}
        purpose="form"
        width={430}
        aria-label={t("restartTerminalTitle")}
        onOpenChange={(open: boolean) => {
          if (!open && !restartInFlight.current) setRestartOpen(false);
        }}
      >
        <form
          className="openpi-dialog"
          aria-busy={restartPending}
          onSubmit={(event) => {
            event.preventDefault();
            void restart(event.currentTarget.contains(document.activeElement));
          }}
        >
          <strong>{t("restartTerminalTitle")}</strong>
          <p>{t("restartTerminalDetail")}</p>
          {restartError && (
            <p className="terminal-restart-error" role="alert">
              {restartError}
            </p>
          )}
          <div className="dialog-actions">
            <button
              type="button"
              disabled={restartPending}
              onClick={() => {
                if (!restartInFlight.current) setRestartOpen(false);
              }}
            >
              {t("cancel")}
            </button>
            <button type="submit" className="danger" disabled={restartPending}>
              {t(restartPending ? "terminalRestarting" : "restartTerminal")}
            </button>
          </div>
        </form>
      </Dialog>
    </section>
  );
}
