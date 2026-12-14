import { Dialog } from "@astryxdesign/core/Dialog";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { Slider } from "@astryxdesign/core/Slider";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { useTheme } from "@astryxdesign/core/theme";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Monitor,
  Moon,
  RefreshCw,
  RotateCcw,
  Sun,
} from "lucide-react";
import { useLayoutEffect, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  WebAppearancePreference,
  WebSettingsCatalog,
  WebSettingsPreferencesPatch,
  WebThemePreference,
} from "../../../../protocol/types.ts";
import { copyText } from "../../lib/clipboard.ts";
import {
  appearanceColors,
  appearanceMode,
  appearancePalette,
  defaultAppearance as defaults,
  appearancePalettes as palettes,
  parseAppearanceTheme,
} from "./appearance.ts";
import { resetSavedExtraFonts } from "./FontSettingsGroup.tsx";
import { useSettingsCopy } from "./settings-copy.ts";

const accents = ["", "#2563EB", "#7C3AED", "#DB2777", "#D97706", "#16A34A"];

/** DSH AppearanceRow cube order: Light, Dark, System. */
const dshAppearanceModes = ["light", "dark", "system"] as const;

const modeIcons = {
  light: Sun,
  dark: Moon,
  system: Monitor,
} as const;

function AppearanceMenu({
  label,
  value,
  options,
  disabled,
  onSelect,
}: {
  label: string;
  value: string;
  options: { id: string; label: string; color?: string }[];
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  const selected = options.find((option) => option.id === value);
  return (
    <DropdownMenu
      className="settings-select-menu"
      button={{
        label: selected?.label ?? value,
        "aria-label": label,
        variant: "secondary",
        size: "sm",
        className: "appearance-menu-trigger",
        isDisabled: disabled,
        ...(selected?.color
          ? {
              icon: (
                <span
                  className="appearance-color-dot"
                  style={{ background: selected.color }}
                />
              ),
            }
          : {}),
      }}
      menuWidth={200}
      alignment="end"
      items={options.map((option) => ({
        id: option.id || "default",
        label: option.label,
        isDisabled: disabled,
        ...(option.color
          ? {
              icon: (
                <span
                  className="appearance-color-dot"
                  style={{ background: option.color }}
                />
              ),
            }
          : {}),
        endContent:
          value === option.id ? (
            <span className="settings-select-check" aria-hidden="true">
              <Check />
            </span>
          ) : undefined,
        onClick: () => onSelect(option.id),
      }))}
    />
  );
}

function AppearanceColor({
  label,
  value,
  fallback,
  disabled,
  onSave,
}: {
  label: string;
  value: string;
  fallback: string;
  disabled: boolean;
  onSave: (color: string) => Promise<boolean>;
}) {
  const saved = (value || fallback).toUpperCase();
  const latestSaved = useRef(saved);
  latestSaved.current = saved;
  const [draft, setDraft] = useState(saved);
  useEffect(() => setDraft(saved), [saved]);
  const save = (color: string) => {
    setDraft(color);
    if (color !== saved && /^#[0-9a-f]{6}$/iu.test(color))
      void onSave(color).then((ok) => {
        if (!ok) setDraft(latestSaved.current);
      });
  };
  return (
    <div className="appearance-color-input">
      <label className="appearance-color-picker">
        <span className="appearance-color-dot" style={{ background: saved }} />
        <input
          aria-label={`${label} — ${saved}`}
          type="color"
          value={saved}
          disabled={disabled}
          onChange={(event) => save(event.target.value.toUpperCase())}
        />
      </label>
      <input
        className="appearance-color-hex"
        type="text"
        aria-label={label}
        value={draft}
        maxLength={7}
        spellCheck={false}
        disabled={disabled}
        onChange={(event) => save(event.target.value.toUpperCase())}
        onBlur={() => setDraft(saved)}
      />
    </div>
  );
}

export function AppearanceSettingsPanel({
  catalog,
  theme,
  pending,
  error,
  onRefresh,
  onUpdatePreferences,
  embedded = false,
  revealAdvanced,
}: {
  catalog: WebSettingsCatalog | null;
  theme: WebThemePreference;
  pending: boolean;
  error: string | null;
  onRefresh: () => void;
  onUpdatePreferences: (patch: WebSettingsPreferencesPatch) => Promise<boolean>;
  embedded?: boolean;
  revealAdvanced?: object;
}) {
  const { t } = useTranslation();
  const copy = useSettingsCopy();
  const { mode: resolvedMode } = useTheme();
  const setup = catalog?.setup;
  const savedTheme = setup?.ui.webTheme ?? theme;
  const appearance = setup?.ui.webAppearance ?? defaults;
  const palette = appearancePalette(savedTheme, appearance);
  const mode = appearanceMode(savedTheme);
  const [advanced, setAdvanced] = useState(false);
  useLayoutEffect(() => {
    if (revealAdvanced) setAdvanced(true);
  }, [revealAdvanced]);
  const [importOpen, setImportOpen] = useState(false);
  const [importValue, setImportValue] = useState("");
  const [importError, setImportError] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"saved" | "failed" | null>(null);
  const [chatWidth, setChatWidth] = useState(setup?.ui.webChatWidth ?? 820);
  const explicitChatWidth = !(
    setup?.ui.webChatWidthAuto ?? setup?.ui.webChatWidth === 820
  );
  const savedChatWidth = useRef(chatWidth);
  if (setup) savedChatWidth.current = setup.ui.webChatWidth;
  useEffect(() => {
    if (setup) setChatWidth(setup.ui.webChatWidth);
  }, [setup]);
  const sliderInteractionRef = useRef<{
    value: number;
    changed: boolean;
    cancelled: boolean;
  } | null>(null);
  const unreadable =
    catalog?.setupWritable === false ||
    !!catalog?.resources.diagnostics.settingsErrors;
  const disabled = pending || !setup || !!error || unreadable;
  const parsedImport = parseAppearanceTheme(importValue);
  const saveAppearance = (patch: Partial<WebAppearancePreference>) =>
    onUpdatePreferences({ appearance: patch });
  const closeImport = () => {
    if (pending) return;
    setImportOpen(false);
    setImportValue("");
    setImportError(false);
  };
  const updateChatWidth = async (nextWidth: number, nextExplicit: boolean) => {
    setChatWidth(nextWidth);
    try {
      const ok = await onUpdatePreferences({
        chatWidth: nextExplicit ? nextWidth : "auto",
      });
      if (!ok) setChatWidth(savedChatWidth.current);
    } catch {
      setChatWidth(savedChatWidth.current);
    }
  };
  const dark =
    mode === "dark" || (mode === "system" && resolvedMode === "dark");
  const fallback = appearanceColors(palette, dark);

  const content = (
    <>
      {!embedded && (!setup || error || unreadable) && (
        <div
          className="settings-load-state"
          role={error || unreadable ? "alert" : "status"}
        >
          <RefreshCw aria-hidden="true" />
          <span>
            {t(
              unreadable
                ? "configurationReadFailure"
                : error
                  ? "settingsCatalogFailed"
                  : "settingsCatalogLoading",
            )}
          </span>
          {(error || unreadable) && (
            <button type="button" onClick={onRefresh}>
              {t("retryAdmissionCheck")}
            </button>
          )}
        </div>
      )}

      <div className="dsh-appearance-row">
        <div className="dsh-appearance-mode-title">{t("appearance")}</div>
        <fieldset aria-label={t("appearanceMode")} className="dsh-theme-cubes">
          {dshAppearanceModes.map((id) => {
            const Icon = modeIcons[id];
            const active = mode === id;
            const label = t(
              id === "light"
                ? "themeLight"
                : id === "dark"
                  ? "themeDark"
                  : "themeSystem",
            );
            return (
              <button
                key={id}
                type="button"
                className={`dsh-theme-cube${active ? " is-active" : ""}`}
                aria-pressed={active}
                disabled={disabled}
                onClick={() => void onUpdatePreferences({ theme: id })}
              >
                <Icon aria-hidden="true" />
                <span>{label}</span>
              </button>
            );
          })}
        </fieldset>

        <div className="dsh-appearance-advanced-wrap">
          <button
            type="button"
            className="appearance-advanced-toggle dsh-appearance-advanced-toggle"
            aria-expanded={advanced}
            aria-controls="appearance-advanced"
            onClick={() => setAdvanced(!advanced)}
          >
            {advanced ? (
              <ChevronDown aria-hidden="true" />
            ) : (
              <ChevronRight aria-hidden="true" />
            )}
            <span>{copy.advancedAppearance}</span>
          </button>

          {advanced && (
            <div
              id="appearance-advanced"
              className="dsh-appearance-advanced-panel"
            >
              <div
                id="dsh-general-group-advanced-theme"
                className="appearance-row appearance-theme-row"
              >
                <span>{t("appearanceTheme")}</span>
                <div className="appearance-theme-actions">
                  <Tooltip content={t("appearanceImport")}>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={t("appearanceImport")}
                      disabled={disabled}
                      onClick={() => {
                        setImportError(false);
                        setImportOpen(true);
                      }}
                    >
                      <Download aria-hidden="true" />
                    </button>
                  </Tooltip>
                  <Tooltip content={t("appearanceCopy")}>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={t("appearanceCopy")}
                      disabled={disabled}
                      onClick={() => {
                        void copyText(
                          JSON.stringify({
                            version: 1,
                            theme: mode,
                            appearance: { ...appearance, palette },
                          }),
                        ).then((ok) => setCopyStatus(ok ? "saved" : "failed"));
                      }}
                    >
                      <Copy aria-hidden="true" />
                    </button>
                  </Tooltip>
                </div>
              </div>
              <div
                role="radiogroup"
                aria-label={t("appearanceTheme")}
                aria-busy={pending}
                className="appearance-palette-options"
              >
                {palettes.map((id) => {
                  const colors = appearanceColors(id, dark);
                  const label =
                    id === "default"
                      ? "OpenPI"
                      : t(`theme${id[0]!.toUpperCase()}${id.slice(1)}`);
                  return (
                    <label key={id} className="appearance-palette-option">
                      <input
                        type="radio"
                        name="openpi-appearance-palette"
                        aria-label={label}
                        checked={palette === id}
                        disabled={disabled}
                        onChange={() => void saveAppearance({ palette: id })}
                      />
                      <span
                        className="appearance-palette-preview"
                        aria-hidden="true"
                        style={{
                          background: colors.background,
                          color: colors.foreground,
                        }}
                      >
                        <span
                          className="appearance-palette-shell"
                          style={{ background: colors.sidebar }}
                        >
                          <span className="appearance-palette-sidebar">
                            <b />
                            <i />
                            <i />
                            <i />
                          </span>
                          <span
                            className="appearance-palette-canvas"
                            style={{ background: colors.background }}
                          >
                            <b />
                            <i />
                            <i />
                            <em style={{ borderColor: colors.accent }}>
                              <span
                                className="appearance-palette-send"
                                style={{ background: colors.accent }}
                              />
                            </em>
                          </span>
                        </span>
                        <span className="appearance-palette-check">
                          <Check />
                        </span>
                      </span>
                      <span className="appearance-palette-label">{label}</span>
                    </label>
                  );
                })}
              </div>
              {copyStatus && (
                <p
                  role={copyStatus === "failed" ? "alert" : "status"}
                  className="appearance-share-status"
                >
                  {t(
                    copyStatus === "saved"
                      ? "appearanceCopied"
                      : "appearanceCopyFailed",
                  )}
                </p>
              )}
              <div
                id="dsh-general-group-advanced-accent"
                className="appearance-row"
              >
                <span>{t("appearanceAccent")}</span>
                <div className="appearance-accent-controls">
                  <AppearanceMenu
                    label={t("appearanceAccent")}
                    value={appearance.accent}
                    options={accents.map((color, index) => ({
                      id: color,
                      label: t(`appearanceAccent${index}`),
                      color: color || "var(--text)",
                    }))}
                    disabled={disabled}
                    onSelect={(accent) => void saveAppearance({ accent })}
                  />
                  <AppearanceColor
                    label={t("appearanceCustomAccent")}
                    value={appearance.accent}
                    fallback="#2563EB"
                    disabled={disabled}
                    onSave={(accent) => saveAppearance({ accent })}
                  />
                </div>
              </div>
              <div
                id="dsh-general-group-advanced-background"
                className="appearance-row"
              >
                <span>{t("appearanceBackground")}</span>
                <AppearanceColor
                  label={t("appearanceBackground")}
                  value={appearance.background}
                  fallback={fallback.background}
                  disabled={disabled}
                  onSave={(background) => saveAppearance({ background })}
                />
              </div>
              <div
                id="dsh-general-group-advanced-foreground"
                className="appearance-row"
              >
                <span>{t("appearanceForeground")}</span>
                <AppearanceColor
                  label={t("appearanceForeground")}
                  value={appearance.foreground}
                  fallback={fallback.foreground}
                  disabled={disabled}
                  onSave={(foreground) => saveAppearance({ foreground })}
                />
              </div>
              {setup && (
                <div
                  id="dsh-general-group-advanced-width"
                  className="appearance-slider-row"
                >
                  <div className="settings-slider-heading">
                    <span>{t("chatContentWidth")}</span>
                    <output>
                      {chatWidth <= 820 && !explicitChatWidth
                        ? copy.chatWidthAutoLabel
                        : `${chatWidth}px`}
                    </output>
                    <button
                      type="button"
                      className="settings-reset-button"
                      aria-label={t("resetChatContentWidth")}
                      title={
                        copy.zh ? "恢复自动宽度" : "Reset to automatic width"
                      }
                      disabled={
                        disabled || (chatWidth <= 820 && !explicitChatWidth)
                      }
                      onClick={() => void updateChatWidth(820, false)}
                    >
                      <RotateCcw aria-hidden="true" />
                    </button>
                  </div>
                  <div
                    onPointerDownCapture={() => {
                      sliderInteractionRef.current = {
                        value: chatWidth,
                        changed: false,
                        cancelled: false,
                      };
                    }}
                    onPointerCancelCapture={() => {
                      if (sliderInteractionRef.current) {
                        sliderInteractionRef.current.cancelled = true;
                        setChatWidth(savedChatWidth.current);
                      }
                    }}
                    onKeyDownCapture={() => {
                      sliderInteractionRef.current = {
                        value: chatWidth,
                        changed: false,
                        cancelled: false,
                      };
                    }}
                  >
                    <Slider
                      label={t("chatContentWidth")}
                      isLabelHidden
                      value={chatWidth}
                      min={820}
                      max={2000}
                      step={10}
                      width="100%"
                      valueDisplay="none"
                      isDisabled={disabled}
                      onChange={(value: number) => {
                        if (
                          sliderInteractionRef.current &&
                          value !== sliderInteractionRef.current.value
                        ) {
                          sliderInteractionRef.current.changed = true;
                        }
                        setChatWidth(value);
                      }}
                      onChangeEnd={(value: number) => {
                        const interaction = sliderInteractionRef.current;
                        sliderInteractionRef.current = null;
                        if (interaction?.cancelled) {
                          setChatWidth(savedChatWidth.current);
                          return;
                        }
                        const changed =
                          interaction !== null
                            ? value !== interaction.value || interaction.changed
                            : value !== setup.ui.webChatWidth;
                        if (!changed && value === setup.ui.webChatWidth) {
                          return;
                        }
                        if (
                          value !== setup.ui.webChatWidth ||
                          !explicitChatWidth
                        ) {
                          void updateChatWidth(value, true);
                        }
                      }}
                    />
                  </div>
                </div>
              )}
              <div
                id="dsh-general-group-advanced-reset"
                className="appearance-row"
              >
                <span>{t("appearanceReset")}</span>
                <button
                  type="button"
                  className="appearance-reset"
                  disabled={disabled}
                  onClick={() => {
                    void Promise.resolve(
                      onUpdatePreferences({
                        theme: "system",
                        appearance: defaults,
                        chatWidth: "auto",
                        chatFontSize: 14,
                      }),
                    ).then(
                      (ok) => {
                        if (ok) resetSavedExtraFonts();
                      },
                      () => {},
                    );
                  }}
                >
                  <RotateCcw aria-hidden="true" />
                  {t("appearanceResetAction")}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      <Dialog
        isOpen={importOpen}
        onOpenChange={(open: boolean) => {
          if (!open) closeImport();
        }}
        aria-label={t("appearanceImport")}
        width={480}
        className="appearance-import-dialog"
      >
        <h2 className="appearance-import-title">{t("appearanceImport")}</h2>
        <form
          className="appearance-import-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!parsedImport || disabled) return;
            setImportError(false);
            void onUpdatePreferences(parsedImport).then((ok) => {
              if (ok) {
                setImportOpen(false);
                setImportValue("");
              } else setImportError(true);
            });
          }}
        >
          <label>
            {t("appearanceThemeValue")}
            <textarea
              maxLength={2000}
              value={importValue}
              disabled={pending}
              placeholder={t("appearanceImportPlaceholder")}
              onChange={(event) => {
                setImportError(false);
                setImportValue(event.target.value);
              }}
            />
          </label>
          {importValue && !parsedImport && (
            <p role="alert">{t("appearanceImportInvalid")}</p>
          )}
          {importError && (
            <p role="alert">{t("settingsPreferencesSaveFailed")}</p>
          )}
          <div className="appearance-import-actions">
            <button type="button" disabled={pending} onClick={closeImport}>
              {t("cancel")}
            </button>
            <button type="submit" disabled={disabled || !parsedImport}>
              {t(pending ? "savingSettings" : "appearanceImportAction")}
            </button>
          </div>
        </form>
      </Dialog>
    </>
  );

  if (embedded) return content;

  return (
    <section className="dsh-general-section settings-appearance-panel">
      <h2 className="dsh-settings-page-title">{t("appearance")}</h2>
      <div className="dsh-general-card dsh-settings-card">{content}</div>
    </section>
  );
}
