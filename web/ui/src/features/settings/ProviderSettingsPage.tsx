import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Button } from "@astryxdesign/core/Button";
import { Dialog } from "@astryxdesign/core/Dialog";
import type { TFunction } from "i18next";
import { Database, Search, Settings, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { WebCapabilitySnapshot } from "../../../../../extensions/shared/web-observer-registry.ts";
import type {
  WebModelSummary,
  WebSnapshot,
  WebThemePreference,
  WebWorkspaceSummary,
} from "../../../../protocol/types.ts";
import { ProviderModelsSection } from "./ProviderModelsSection.tsx";
import { GeneralSettingsPanel } from "./SettingsPanels.tsx";
import { useSettingsCopy } from "./settings-copy.ts";
import { useSettingsLocation } from "./useSettingsLocation.ts";
import { useSettingsSetupController } from "./useSettingsSetupController.ts";

export type SettingsSection =
  | "general"
  | "appearance"
  | "archived-chats"
  | "configuration"
  | "models"
  | "browser"
  | "web-search"
  | "skills"
  | "subagents"
  | "plugins";

type ModalSettingsSection = "general" | "models";

function findGeneralSetting(
  query: string,
  t: TFunction,
  copy: ReturnType<typeof useSettingsCopy>,
) {
  const labels = {
    preferences: [copy.preferencesGroup, t("appearance"), t("appearanceMode")],
    "advanced-theme": [
      copy.advancedAppearance,
      t("appearanceTheme"),
      t("appearanceImport"),
      t("appearanceCopy"),
    ],
    "advanced-accent": [t("appearanceAccent"), t("appearanceCustomAccent")],
    "advanced-background": [t("appearanceBackground")],
    "advanced-foreground": [t("appearanceForeground")],
    "advanced-width": [t("chatContentWidth")],
    "advanced-reset": [t("appearanceReset"), t("appearanceResetAction")],
    size: [copy.fontSizeTitle, t("chatFontSize")],
    "fonts-text": [copy.textFontTitle, t("appearanceFont"), copy.fontSizeMore],
    "fonts-code": [copy.codeFontTitle, copy.codeFontSizeTitle],
    "fonts-terminal": [copy.terminalFontTitle, copy.terminalFontSizeTitle],
    chat: [copy.chatExperienceGroup, t("expandThinkingByDefault")],
    suggestions: [t("nextActionSuggestions")],
    subagentResults: [t("resultDisplay"), t("subagentResults")],
    bashOperations: [t("bashOperations")],
    fileMutations: [t("fileMutations")],
    footer: [t("terminalFooter")],
    footerStyle: [t("terminalFooterStyle")],
    interaction: [copy.interactionAndShortcutsGroup, t("followUpBehavior")],
    shortcuts: [
      copy.shortcutsSummaryTitle,
      copy.shortcutSendLabel,
      copy.shortcutNewlineLabel,
      copy.shortcutNewSessionLabel,
      copy.shortcutSearchLabel,
    ],
    data: [copy.dataManagementGroup, t("settingsArchivedChats")],
    runtime: [
      copy.versionAndRuntimeInfo,
      t("runtimeIdentity"),
      t("runtimeBackendVersion"),
      t("runtimePackageRoot"),
      t("runtimeStartedAt"),
      t("runtimeGitRevision"),
      t("runtimeGitState"),
      t("runtimeFrontendVersion"),
      t("runtimeFrontendBuild"),
      t("runtimeStartupBuild"),
    ],
    setup: [t("configureOpenPi"), t("openRuntimeDetails")],
    updates: [
      copy.versionAndSetupGroup,
      t("workflowLimits"),
      t("workflowConcurrency"),
      t("workflowCalls"),
    ],
  };
  let partial: string | undefined;
  for (const [target, terms] of Object.entries(labels)) {
    for (const term of terms) {
      const label = term.toLocaleLowerCase();
      if (label === query) return target;
      if (!partial && label.includes(query)) partial = target;
    }
  }
  return partial;
}

const modalSections = [
  {
    id: "general" as const,
    Icon: Settings,
  },
  {
    id: "models" as const,
    Icon: Database,
  },
] as const;

const allSettingsSectionIds: readonly SettingsSection[] = [
  "general",
  "appearance",
  "archived-chats",
  "configuration",
  "models",
  "browser",
  "web-search",
  "skills",
  "subagents",
  "plugins",
];

export function settingsSectionFromUrl(
  value: string | null,
): SettingsSection | undefined {
  const matched = allSettingsSectionIds.find((id) => id === value);
  if (!matched) return undefined;
  if (matched === "appearance" || matched === "configuration") {
    return "general";
  }
  return matched;
}

function normalizeModalSection(
  entry: SettingsSection | "credentials",
): ModalSettingsSection {
  return entry === "credentials" || entry === "models" ? "models" : "general";
}

export function ProviderSettingsPage({
  sessionId,
  sessionPath,
  cwd,
  entry = "general",
  models,
  currentModel,
  thinkingLevel,
  theme,
  preferences,
  workspaces = [],
  onRestoreSession,
  capabilities: _capabilities,
  setupBusy: sessionBusy,
  setupBlockedReason,
  plan,
  planSelectionPending = false,
  onExitPlan,
  setupOutcome,
  onConfigureOpenPi,
  interaction,
  onPreferencesChanged,
  onSelectModel,
  onOpenRuntimeStatus,
  onClose,
}: {
  sessionId: string;
  sessionPath?: string;
  cwd: string;
  entry?: SettingsSection | "credentials";
  models: WebModelSummary[];
  currentModel?: WebModelSummary;
  thinkingLevel: string;
  theme: WebThemePreference;
  preferences?: WebSnapshot["preferences"];
  workspaces?: WebWorkspaceSummary[];
  onRestoreSession?: (path: string) => Promise<boolean>;
  capabilities?: WebCapabilitySnapshot;
  setupBusy: boolean;
  setupBlockedReason?: string;
  plan?: WebSnapshot["runtime"]["plan"];
  planSelectionPending?: boolean;
  onExitPlan?: () => Promise<void>;
  setupOutcome?: WebSnapshot["runtime"]["setup"];
  modelSelectionPending: boolean;
  onSelectModel: (value: string) => Promise<boolean> | boolean;
  onConfigureOpenPi: (request: string) => Promise<boolean>;
  interaction?: import("react").ReactNode;
  onPreferencesChanged: () => Promise<boolean>;
  onOpenRuntimeStatus: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const copy = useSettingsCopy();
  const setupBusy = sessionBusy || Boolean(setupBlockedReason);
  const closeButton = useRef<HTMLButtonElement>(null);
  const tabs = useRef<HTMLDivElement>(null);
  const previousNavigationFocusRef = useRef<HTMLElement | null>(null);
  const wasPendingNavigationRef = useRef(false);
  const [narrowNav, setNarrowNav] = useState(
    () =>
      typeof window !== "undefined" &&
      (window.matchMedia?.("(max-width: 767px)").matches ?? false),
  );
  const [section, setSection] = useState<ModalSettingsSection>(() =>
    normalizeModalSection(entry),
  );
  const [search, setSearch] = useState<string | null>(null);
  const [reveal, setReveal] = useState<{ group: string } | undefined>(() =>
    entry === "archived-chats" ? { group: "data" } : undefined,
  );
  const searchInput = useRef<HTMLInputElement>(null);
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const initialSectionRef = useRef(section);
  const [generalVisited, setGeneralVisited] = useState(
    () => normalizeModalSection(entry) === "general",
  );
  const [modelsVisited, setModelsVisited] = useState(
    entry === "credentials" || entry === "models",
  );
  const [modelDraftDirty, setModelDraftDirty] = useState(false);
  const [modelSaving, setModelSaving] = useState(false);
  const [pendingNavigation, setPendingNavigation] = useState<{
    kind: "close" | "runtime";
  } | null>(null);
  const saving = modelSaving;

  const {
    catalog,
    catalogError,
    refresh,
    setupPending,
    setupSubmitted,
    setupSection,
    preferencePending,
    preferencesSaved,
    setupError,
    setSetupError,
    planBlocked,
    currentOutcome,
    setupNeedsAttention,
    configureOpenPi,
    updateWebPreferences,
  } = useSettingsSetupController<ModalSettingsSection>({
    sessionId,
    currentModel,
    preferences,
    activeSection: section,
    setupBusy,
    plan,
    planSelectionPending,
    setupOutcome,
    onConfigureOpenPi,
    onPreferencesChanged,
  });

  useEffect(() => {
    const activeTab = tabs.current?.querySelector<HTMLButtonElement>(
      `#settings-tab-${initialSectionRef.current}`,
    );
    (activeTab ?? closeButton.current)?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const media = window.matchMedia?.("(max-width: 767px)");
    if (!media) return;
    const sync = () => setNarrowNav(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    if (pendingNavigation) {
      wasPendingNavigationRef.current = true;
      return;
    }
    if (!wasPendingNavigationRef.current) return;
    wasPendingNavigationRef.current = false;
    const target = previousNavigationFocusRef.current;
    previousNavigationFocusRef.current = null;
    const frame = window.requestAnimationFrame(() => {
      if (target && target.isConnected) target.focus({ preventScroll: true });
      else closeButton.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [pendingNavigation]);

  const query = search?.trim().toLocaleLowerCase() ?? "";
  const matches = (text: string) => text.toLocaleLowerCase().includes(query);
  const group = query && findGeneralSetting(query, t, copy);
  const visibleSections = modalSections.filter(({ id }) =>
    id === "models"
      ? matches(t("modelSettings")) || matches(t("modelDefaultTitle"))
      : matches(copy.generalNav) || group,
  );
  const searching = search !== null;
  useEffect(() => {
    if (searching) searchInput.current?.focus();
  }, [searching]);
  const selectSection = (next: ModalSettingsSection) => {
    if (saving) return;
    setSection(next);
    if (searching) setSearch("");
    if (next === "general") {
      setGeneralVisited(true);
      if (group) setReveal({ group });
    }
    if (next === "models") setModelsVisited(true);
    setSetupError(null);
  };

  useSettingsLocation(section);

  const navigate = (
    target: NonNullable<typeof pendingNavigation>,
    discard = false,
  ) => {
    if (saving) return;
    if (modelDraftDirty && !discard) {
      previousNavigationFocusRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      setPendingNavigation(target);
      return;
    }
    wasPendingNavigationRef.current = false;
    previousNavigationFocusRef.current = null;
    setPendingNavigation(null);
    if (target.kind === "runtime") onOpenRuntimeStatus();
    else onClose();
  };

  const sectionLabel = (id: ModalSettingsSection) =>
    id === "general" ? copy.generalNav : t("modelSettings");

  return (
    <Dialog
      isOpen
      purpose="info"
      padding={0}
      width="calc(100vw - 32px)"
      maxHeight="calc(100dvh - 16px)"
      className="provider-settings-dialog"
      aria-label={t("settings")}
      onOpenChange={(open: boolean) => {
        if (!open && !pendingNavigation) navigate({ kind: "close" });
      }}
    >
      <section className="provider-settings-surface dsh-settings-grid">
        <div className="dsh-settings-title-cell">
          <strong className="provider-settings-title">{t("settings")}</strong>
        </div>

        <header className="dsh-settings-header-cell">
          <div
            className={
              searching
                ? "dsh-settings-header-actions dsh-settings-search"
                : "dsh-settings-header-actions"
            }
          >
            {searching ? (
              <>
                <Search aria-hidden="true" />
                <input
                  ref={searchInput}
                  type="search"
                  aria-label={t("settingsSearch")}
                  placeholder={t("settingsSearch")}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === "Enter" && visibleSections.length === 1) {
                      e.preventDefault();
                      selectSection(visibleSections[0].id);
                    } else if (e.key === "Escape") {
                      e.stopPropagation();
                      e.preventDefault();
                      setSearch(null);
                      requestAnimationFrame(() =>
                        searchTrigger.current?.focus(),
                      );
                    }
                  }}
                />
              </>
            ) : null}
            <button
              type="button"
              ref={searchTrigger}
              aria-label={
                searching ? t("settingsClearSearch") : t("settingsSearch")
              }
              title={searching ? t("settingsClearSearch") : t("settingsSearch")}
              className="icon-button dsh-settings-header-action"
              onClick={() => setSearch(searching ? null : "")}
            >
              {searching ? (
                <X aria-hidden="true" />
              ) : (
                <Search aria-hidden="true" />
              )}
            </button>
          </div>
          <button
            ref={closeButton}
            type="button"
            className="icon-button dsh-settings-header-action dsh-settings-close-btn"
            aria-label={t("close")}
            disabled={saving}
            title={saving ? t("savingSettings") : t("close")}
            onClick={() => navigate({ kind: "close" })}
          >
            <X aria-hidden="true" />
          </button>
        </header>

        <nav
          className="dsh-settings-nav-cell"
          aria-label={t("settingsNavigation")}
        >
          <div
            className="dsh-settings-nav-list provider-settings-navigation"
            ref={tabs}
            role="tablist"
            aria-label={t("settingsNavigation")}
            aria-orientation={narrowNav ? "horizontal" : "vertical"}
          >
            {visibleSections.length === 0 && (
              <span className="dsh-settings-empty" role="status">
                {t("settingsNoResults")}
              </span>
            )}
            {visibleSections.map(({ id, Icon }, index) => {
              const label = sectionLabel(id);
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  disabled={saving}
                  id={`settings-tab-${id}`}
                  tabIndex={
                    section === id || visibleSections.length === 1 ? 0 : -1
                  }
                  aria-selected={section === id}
                  aria-controls={`settings-panel-${id}`}
                  className={`provider-settings-tab dsh-settings-nav-item${section === id ? " is-active" : ""}`}
                  title={label}
                  onClick={() => selectSection(id)}
                  onFocus={(event) => {
                    event.currentTarget.scrollIntoView?.({
                      block: "nearest",
                      inline: "nearest",
                    });
                  }}
                  onKeyDown={(event) => {
                    if (
                      event.altKey ||
                      event.ctrlKey ||
                      event.metaKey ||
                      event.nativeEvent.isComposing
                    )
                      return;
                    const next =
                      event.key === "Home"
                        ? 0
                        : event.key === "End"
                          ? visibleSections.length - 1
                          : event.key === "ArrowDown" ||
                              event.key === "ArrowRight"
                            ? (index + 1) % visibleSections.length
                            : event.key === "ArrowUp" ||
                                event.key === "ArrowLeft"
                              ? (index + visibleSections.length - 1) %
                                visibleSections.length
                              : undefined;
                    if (next === undefined) return;
                    event.preventDefault();
                    const target = visibleSections[next]?.id;
                    if (!target) return;
                    selectSection(target);
                    tabs.current
                      ?.querySelector<HTMLButtonElement>(
                        `#settings-tab-${target}`,
                      )
                      ?.focus();
                  }}
                >
                  <Icon aria-hidden="true" />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>
        </nav>

        <div className="dsh-settings-options-cell provider-settings-body">
          {planBlocked && (
            <div className="settings-plan-notice" role="status">
              <span>{t(setupBusy ? "setupPlanBusy" : "setupPlanBlocked")}</span>
              <Button
                label={t("planModeExit")}
                variant="secondary"
                size="sm"
                isDisabled={setupBusy || planSelectionPending || !onExitPlan}
                onClick={() => void onExitPlan?.()}
              />
            </div>
          )}
          <div className="provider-settings-main">
            <div
              id="settings-panel-general"
              aria-labelledby="settings-tab-general"
              aria-label={copy.generalNav}
              role="tabpanel"
              hidden={section !== "general"}
            >
              {generalVisited && (
                <GeneralSettingsPanel
                  reveal={reveal}
                  catalog={catalog}
                  error={catalogError}
                  currentModel={currentModel}
                  thinkingLevel={thinkingLevel}
                  cwd={cwd}
                  theme={theme}
                  workspaces={workspaces}
                  onRestoreSession={onRestoreSession}
                  setupPending={setupPending || setupBusy}
                  preferencePending={preferencePending || !catalog}
                  setupBusy={setupBusy}
                  setupBlockedReason={setupBlockedReason}
                  setupBlocked={planBlocked || planSelectionPending}
                  onConfigure={configureOpenPi}
                  onUpdatePreferences={updateWebPreferences}
                  onOpenRuntimeStatus={() => navigate({ kind: "runtime" })}
                  onRefresh={refresh}
                />
              )}
            </div>

            <section
              id="settings-panel-models"
              aria-labelledby="settings-tab-models"
              aria-label={t("modelSettings")}
              className="settings-models"
              role="tabpanel"
              hidden={section !== "models"}
            >
              {modelsVisited && (
                <ProviderModelsSection
                  key={sessionId}
                  sessionId={sessionId}
                  sessionPath={sessionPath}
                  models={models}
                  currentModel={currentModel}
                  busy={setupBusy}
                  focusCredentials={entry === "credentials"}
                  onSaved={async () => {
                    refresh();
                    return onPreferencesChanged();
                  }}
                  onSelectModel={onSelectModel}
                  onDraftChange={setModelDraftDirty}
                  onSavingChange={setModelSaving}
                />
              )}
            </section>
          </div>
          {interaction}
          {setupError && (
            <div className="settings-global-error" role="alert">
              {setupError}
            </div>
          )}
          {(preferencePending || preferencesSaved) &&
            !setupError &&
            !setupNeedsAttention && (
              <div className="settings-global-status" role="status">
                {t(
                  preferencePending
                    ? "savingSettings"
                    : "settingsPreferencesSaved",
                )}
              </div>
            )}
          {!preferencePending &&
            (!preferencesSaved || setupNeedsAttention) &&
            ((setupSubmitted && setupSection === section) || currentOutcome) &&
            !setupError && (
              <div
                className={
                  currentOutcome?.status === "failed"
                    ? "settings-global-error"
                    : "settings-global-status"
                }
                role={currentOutcome?.status === "failed" ? "alert" : "status"}
              >
                {currentOutcome
                  ? t(`setupOutcome_${currentOutcome.status}`)
                  : t(
                      setupBusy
                        ? "setupRequestRunning"
                        : "setupRequestAccepted",
                    )}
                {currentOutcome?.error && <p>{currentOutcome.error}</p>}
              </div>
            )}
        </div>
      </section>
      {pendingNavigation && (
        <AlertDialog
          isOpen
          onOpenChange={(open: boolean) => {
            if (!open) setPendingNavigation(null);
          }}
          title={t("unsavedSettingsTitle")}
          description={t("unsavedSettingsDetail")}
          cancelLabel={t("keepEditing")}
          actionLabel={t("discardAndContinue")}
          onAction={() => navigate(pendingNavigation, true)}
        />
      )}
    </Dialog>
  );
}
