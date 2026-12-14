import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { Check, ChevronDown, ChevronUp } from "lucide-react";
import { useLayoutEffect, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  WebSettingsCatalog,
  WebSettingsPreferencesPatch,
} from "../../../../protocol/types.ts";
import {
  defaultAppearance as defaults,
  appearanceFonts as fonts,
} from "./appearance.ts";
import { useSettingsCopy } from "./settings-copy.ts";

const MIN_CHAT_FONT_SIZE = 10;
const MAX_CHAT_FONT_SIZE = 22;
const MIN_CODE_FONT_SIZE = 10;
const MAX_CODE_FONT_SIZE = 16;
const DEFAULT_CODE_FONT_SIZE = 11;
const MIN_TERMINAL_FONT_SIZE = 10;
const MAX_TERMINAL_FONT_SIZE = 20;
const DEFAULT_TERMINAL_FONT_SIZE = 13;

export const EXTRA_FONTS_STORAGE_KEY = "openpi.dsh.fonts.v1";
const EXTRA_FONTS_EVENT = "openpi-dsh-fonts-change";

export const extraFontPresetIds = [
  "default",
  "sf-mono",
  "jetbrains-mono",
  "fira-code",
  "menlo",
  "system-mono",
] as const;

export type ExtraFontPresetId = (typeof extraFontPresetIds)[number];

export interface SavedExtraFonts {
  codeFontFamily: ExtraFontPresetId;
  codeFontSize: number;
  terminalFontFamily: ExtraFontPresetId;
  terminalFontSize: number;
}

const DEFAULT_MONO_STACK =
  '"SF Mono", "JetBrains Mono", "Fira Code", Consolas, "Liberation Mono", Menlo, Courier, "PingFang SC", "Microsoft YaHei", monospace';

const EXTRA_FONT_STACKS: Record<ExtraFontPresetId, string> = {
  default: DEFAULT_MONO_STACK,
  "sf-mono": '"SF Mono", ui-monospace, Menlo, monospace',
  "jetbrains-mono": '"JetBrains Mono", ui-monospace, Menlo, monospace',
  "fira-code": '"Fira Code", ui-monospace, Menlo, monospace',
  menlo: 'Menlo, Consolas, "Liberation Mono", monospace',
  "system-mono": "ui-monospace, monospace",
};

const DEFAULT_EXTRA_FONTS: SavedExtraFonts = {
  codeFontFamily: "default",
  codeFontSize: DEFAULT_CODE_FONT_SIZE,
  terminalFontFamily: "default",
  terminalFontSize: DEFAULT_TERMINAL_FONT_SIZE,
};

function clampExtraFontSize(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function normalizeExtraFontPreset(value: unknown): ExtraFontPresetId {
  return extraFontPresetIds.find((id) => id === value) ?? "default";
}

export function resolveExtraFontCss(preset: ExtraFontPresetId): string {
  return EXTRA_FONT_STACKS[preset] ?? DEFAULT_MONO_STACK;
}

export function readSavedExtraFonts(): SavedExtraFonts {
  if (typeof window === "undefined") return { ...DEFAULT_EXTRA_FONTS };
  try {
    const raw = window.localStorage.getItem(EXTRA_FONTS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_EXTRA_FONTS };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ...DEFAULT_EXTRA_FONTS };
    }
    const record = parsed as Record<string, unknown>;
    return {
      codeFontFamily: normalizeExtraFontPreset(record.codeFontFamily),
      codeFontSize: clampExtraFontSize(
        record.codeFontSize,
        MIN_CODE_FONT_SIZE,
        MAX_CODE_FONT_SIZE,
        DEFAULT_CODE_FONT_SIZE,
      ),
      terminalFontFamily: normalizeExtraFontPreset(record.terminalFontFamily),
      terminalFontSize: clampExtraFontSize(
        record.terminalFontSize,
        MIN_TERMINAL_FONT_SIZE,
        MAX_TERMINAL_FONT_SIZE,
        DEFAULT_TERMINAL_FONT_SIZE,
      ),
    };
  } catch {
    return { ...DEFAULT_EXTRA_FONTS };
  }
}

export function applyExtraFontsToRoot(extra: SavedExtraFonts) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.style.setProperty(
    "--dsh-code-font-family",
    resolveExtraFontCss(extra.codeFontFamily),
  );
  root.style.setProperty("--dsh-code-font-size", `${extra.codeFontSize}px`);
  root.style.setProperty(
    "--dsh-terminal-font-family",
    resolveExtraFontCss(extra.terminalFontFamily),
  );
  root.style.setProperty(
    "--dsh-terminal-font-size",
    `${extra.terminalFontSize}px`,
  );
}

function saveExtraFonts(next: SavedExtraFonts) {
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(
        EXTRA_FONTS_STORAGE_KEY,
        JSON.stringify(next),
      );
    } catch {
      // Ignore storage failures (e.g. private browsing / quota).
    }
  }
  applyExtraFontsToRoot(next);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(EXTRA_FONTS_EVENT));
  }
}

export function restoreSavedExtraFonts(): SavedExtraFonts {
  const saved = readSavedExtraFonts();
  applyExtraFontsToRoot(saved);
  return saved;
}

export function resetSavedExtraFonts(): SavedExtraFonts {
  const next = { ...DEFAULT_EXTRA_FONTS };
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(EXTRA_FONTS_STORAGE_KEY);
    } catch {
      // Ignore storage failures.
    }
  }
  applyExtraFontsToRoot(next);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(EXTRA_FONTS_EVENT));
  }
  return next;
}

function FontSizeStepper({
  label,
  value,
  min,
  max,
  disabled,
  increaseLabel,
  decreaseLabel,
  onStep,
}: {
  value: number;
  min: number;
  max: number;
  disabled?: boolean;
  label: string;
  increaseLabel: string;
  decreaseLabel: string;
  onStep: (delta: number) => void;
}) {
  return (
    <div className="dsh-font-control">
      <div className="dsh-font-stepper">
        <span
          className="dsh-font-stepper-value"
          role="spinbutton"
          aria-label={label}
          aria-valuenow={value}
          aria-valuemin={min}
          aria-valuemax={max}
          aria-disabled={disabled}
          tabIndex={disabled ? -1 : 0}
          onKeyDown={(event) => {
            if (disabled || event.altKey || event.ctrlKey || event.metaKey)
              return;
            if (event.key === "Home" || event.key === "End") {
              event.preventDefault();
              onStep((event.key === "Home" ? min : max) - value);
            } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
              event.preventDefault();
              onStep(event.key === "ArrowUp" ? 1 : -1);
            }
          }}
        >
          {value}
        </span>
        <span className="dsh-font-stepper-arrows">
          <button
            type="button"
            className="dsh-font-stepper-arrow"
            aria-label={increaseLabel}
            disabled={disabled || value >= max}
            onClick={() => onStep(1)}
          >
            <ChevronUp aria-hidden="true" />
          </button>
          <button
            type="button"
            className="dsh-font-stepper-arrow"
            aria-label={decreaseLabel}
            disabled={disabled || value <= min}
            onClick={() => onStep(-1)}
          >
            <ChevronDown aria-hidden="true" />
          </button>
        </span>
      </div>
      <span className="dsh-font-unit">px</span>
    </div>
  );
}

export function FontSettingsGroup({
  revealFonts,
  catalog,
  disabled,
  onUpdatePreferences,
}: {
  revealFonts?: object;
  catalog: WebSettingsCatalog | null;
  disabled: boolean;
  onUpdatePreferences: (patch: WebSettingsPreferencesPatch) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const copy = useSettingsCopy();
  const setup = catalog?.setup;
  const appearance = setup?.ui.webAppearance ?? defaults;
  const savedFontSize = setup?.ui.webChatFontSize ?? 14;
  const [fontSize, setFontSize] = useState(savedFontSize);
  const [extraFonts, setExtraFonts] = useState<SavedExtraFonts>(() =>
    readSavedExtraFonts(),
  );
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    if (revealFonts) setOpen(true);
  }, [revealFonts]);
  const regionId = useId();
  const savedRef = useRef(savedFontSize);
  savedRef.current = savedFontSize;

  useEffect(() => {
    setFontSize(savedFontSize);
  }, [savedFontSize]);

  useEffect(() => {
    setExtraFonts(restoreSavedExtraFonts());
    const sync = () => setExtraFonts(restoreSavedExtraFonts());
    const onStorage = (event: StorageEvent) => {
      if (event.key === EXTRA_FONTS_STORAGE_KEY || event.key === null) sync();
    };
    window.addEventListener(EXTRA_FONTS_EVENT, sync);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(EXTRA_FONTS_EVENT, sync);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const stepFontSize = (delta: number) => {
    const next = Math.min(
      MAX_CHAT_FONT_SIZE,
      Math.max(MIN_CHAT_FONT_SIZE, fontSize + delta),
    );
    if (next === fontSize || disabled) return;
    setFontSize(next);
    void onUpdatePreferences({ chatFontSize: next }).then((ok) => {
      if (!ok) setFontSize(savedRef.current);
    });
  };

  const updateExtraFonts = (patch: Partial<SavedExtraFonts>) => {
    setExtraFonts((prev) => {
      const next: SavedExtraFonts = { ...prev, ...patch };
      saveExtraFonts(next);
      return next;
    });
  };

  const stepExtraFontSize = (
    role: "codeFontSize" | "terminalFontSize",
    delta: number,
  ) => {
    const min =
      role === "codeFontSize" ? MIN_CODE_FONT_SIZE : MIN_TERMINAL_FONT_SIZE;
    const max =
      role === "codeFontSize" ? MAX_CODE_FONT_SIZE : MAX_TERMINAL_FONT_SIZE;
    const current = extraFonts[role];
    const next = Math.min(max, Math.max(min, current + delta));
    if (next === current) return;
    updateExtraFonts({ [role]: next });
  };

  const currentFont = appearance.font === "system" ? "codex" : appearance.font;
  const fontLabel = (id: (typeof fonts)[number]) =>
    id === "codex" ? copy.fontDefaultLabel : t(`appearanceFont_${id}`);

  const extraFontLabel = (id: ExtraFontPresetId) => {
    switch (id) {
      case "default":
        return copy.fontPresetDefault;
      case "sf-mono":
        return "SF Mono";
      case "jetbrains-mono":
        return "JetBrains Mono";
      case "fira-code":
        return "Fira Code";
      case "menlo":
        return "Menlo";
      case "system-mono":
        return copy.fontPresetSystemMono;
    }
  };

  const bodyFontCss =
    currentFont === "sans"
      ? "Arial, Helvetica, sans-serif"
      : currentFont === "serif"
        ? "Georgia, 'Times New Roman', serif"
        : currentFont === "mono"
          ? "var(--dsh-font-code)"
          : "var(--openpi-default-font)";

  const codeFontCss = resolveExtraFontCss(extraFonts.codeFontFamily);
  const terminalFontCss = resolveExtraFontCss(extraFonts.terminalFontFamily);

  return (
    <div className="dsh-font-group">
      <div className="dsh-font-row" id="dsh-general-group-size">
        <div className="dsh-font-row-text">
          <div className="dsh-font-row-title">{copy.fontSizeTitle}</div>
          <div className="dsh-font-row-desc">{copy.fontSizeDescription}</div>
        </div>
        <div className="dsh-font-control">
          <FontSizeStepper
            label={t("chatFontSize")}
            value={fontSize}
            min={MIN_CHAT_FONT_SIZE}
            max={MAX_CHAT_FONT_SIZE}
            disabled={disabled}
            increaseLabel={copy.fontSizeIncrease}
            decreaseLabel={copy.fontSizeDecrease}
            onStep={stepFontSize}
          />
          <button
            type="button"
            className="dsh-font-expander"
            aria-label={copy.fontSizeMore}
            title={copy.fontSizeMore}
            aria-expanded={open}
            aria-controls={regionId}
            onClick={() => setOpen((value) => !value)}
          >
            <ChevronDown aria-hidden="true" />
          </button>
        </div>
      </div>

      {open && (
        <div id={regionId} className="dsh-font-expanded">
          <div
            id="dsh-general-group-fonts-text"
            className="dsh-font-row dsh-font-row-stacked"
          >
            <div className="dsh-font-row-main">
              <div className="dsh-font-row-text">
                <div className="dsh-font-row-title">{copy.textFontTitle}</div>
                <div className="dsh-font-row-desc">
                  {copy.textFontDescription}
                </div>
              </div>
              <DropdownMenu
                className="settings-select-menu"
                button={{
                  label: fontLabel(currentFont),
                  "aria-label": copy.textFontTitle,
                  variant: "secondary",
                  size: "sm",
                  className: "appearance-menu-trigger",
                  isDisabled: disabled,
                }}
                menuWidth={200}
                alignment="end"
                items={fonts.map((id) => ({
                  id,
                  label: fontLabel(id),
                  isDisabled: disabled,
                  endContent:
                    currentFont === id ? (
                      <span
                        className="settings-select-check"
                        aria-hidden="true"
                      >
                        <Check />
                      </span>
                    ) : undefined,
                  onClick: () => {
                    void onUpdatePreferences({ appearance: { font: id } });
                  },
                }))}
              />
            </div>
            <div
              className="dsh-font-preview"
              style={{
                fontFamily: bodyFontCss,
                fontSize: `${fontSize}px`,
              }}
            >
              OpenPI — {copy.textFontTitle} ({fontLabel(currentFont)} ·{" "}
              {fontSize}px)
            </div>
          </div>

          <div
            id="dsh-general-group-fonts-code"
            className="dsh-font-row dsh-font-row-stacked"
          >
            <div className="dsh-font-row-main">
              <div className="dsh-font-row-text">
                <div className="dsh-font-row-title">{copy.codeFontTitle}</div>
                <div className="dsh-font-row-desc">
                  {copy.codeFontDescription}
                </div>
              </div>
              <div className="dsh-font-controls-pair">
                <DropdownMenu
                  className="settings-select-menu"
                  button={{
                    label: extraFontLabel(extraFonts.codeFontFamily),
                    "aria-label": copy.codeFontTitle,
                    variant: "secondary",
                    size: "sm",
                    className: "appearance-menu-trigger",
                  }}
                  menuWidth={200}
                  alignment="end"
                  items={extraFontPresetIds.map((id) => ({
                    id,
                    label: extraFontLabel(id),
                    endContent:
                      extraFonts.codeFontFamily === id ? (
                        <span
                          className="settings-select-check"
                          aria-hidden="true"
                        >
                          <Check />
                        </span>
                      ) : undefined,
                    onClick: () => updateExtraFonts({ codeFontFamily: id }),
                  }))}
                />
                <FontSizeStepper
                  label={copy.codeFontSizeTitle}
                  value={extraFonts.codeFontSize}
                  min={MIN_CODE_FONT_SIZE}
                  max={MAX_CODE_FONT_SIZE}
                  increaseLabel={`${copy.codeFontSizeTitle} +`}
                  decreaseLabel={`${copy.codeFontSizeTitle} -`}
                  onStep={(delta) => stepExtraFontSize("codeFontSize", delta)}
                />
              </div>
            </div>
            <pre
              className="dsh-font-preview dsh-font-preview-mono"
              style={{
                fontFamily: codeFontCss,
                fontSize: `${extraFonts.codeFontSize}px`,
              }}
            >
              {`const session = await openpi.run({ model: "auto" });`}
            </pre>
          </div>

          <div
            id="dsh-general-group-fonts-terminal"
            className="dsh-font-row dsh-font-row-stacked"
          >
            <div className="dsh-font-row-main">
              <div className="dsh-font-row-text">
                <div className="dsh-font-row-title">
                  {copy.terminalFontTitle}
                </div>
                <div className="dsh-font-row-desc">
                  {copy.terminalFontDescription}
                </div>
              </div>
              <div className="dsh-font-controls-pair">
                <DropdownMenu
                  className="settings-select-menu"
                  button={{
                    label: extraFontLabel(extraFonts.terminalFontFamily),
                    "aria-label": copy.terminalFontTitle,
                    variant: "secondary",
                    size: "sm",
                    className: "appearance-menu-trigger",
                  }}
                  menuWidth={200}
                  alignment="end"
                  items={extraFontPresetIds.map((id) => ({
                    id,
                    label: extraFontLabel(id),
                    endContent:
                      extraFonts.terminalFontFamily === id ? (
                        <span
                          className="settings-select-check"
                          aria-hidden="true"
                        >
                          <Check />
                        </span>
                      ) : undefined,
                    onClick: () => updateExtraFonts({ terminalFontFamily: id }),
                  }))}
                />
                <FontSizeStepper
                  label={copy.terminalFontSizeTitle}
                  value={extraFonts.terminalFontSize}
                  min={MIN_TERMINAL_FONT_SIZE}
                  max={MAX_TERMINAL_FONT_SIZE}
                  increaseLabel={`${copy.terminalFontSizeTitle} +`}
                  decreaseLabel={`${copy.terminalFontSizeTitle} -`}
                  onStep={(delta) =>
                    stepExtraFontSize("terminalFontSize", delta)
                  }
                />
              </div>
            </div>
            <pre
              className="dsh-font-preview dsh-font-preview-mono"
              style={{
                fontFamily: terminalFontCss,
                fontSize: `${extraFonts.terminalFontSize}px`,
              }}
            >
              {`~/workspace $ openpi --status  # ready`}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
