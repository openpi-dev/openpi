import { Button } from "@astryxdesign/core/Button";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import {
  ArrowLeft,
  Blocks,
  ChevronDown,
  Info,
  Plus,
  Bot,
  ChevronRight,
  CircleAlert,
  Globe2,
  Layers3,
  Plug,
  RefreshCw,
  Search,
  Shield,
  X,
} from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type { WebCapabilitySnapshot } from "../../../../../extensions/shared/web-observer-registry.ts";
import type {
  WebModelSummary,
  WebSettingsPluginSummary,
  WebSnapshot,
  WebThemePreference,
  WebWorkspaceSummary,
} from "../../../../protocol/types.ts";
import { BrowserSettingsPanel } from "./BrowserSettingsPanel.tsx";
import { ConfigurationSettingsPanel } from "./ConfigurationSettingsPanel.tsx";
import {
  PluginsSettingsPanel,
  pluginState,
  SkillsSettingsPanel,
  SubagentsSettingsPanel,
  useInstallDraft,
} from "./SettingsPanels.tsx";
import { useSettingsCopy } from "./settings-copy.ts";
import { useSettingsLocation } from "./useSettingsLocation.ts";
import { useSettingsSetupController } from "./useSettingsSetupController.ts";
import { WebSearchSettingsPanel } from "./WebSearchSettingsPanel.tsx";
import "./plugin-manager.css";

export type PluginManagerTab =
  | "plugins"
  | "skills"
  | "subagents"
  | "web-search"
  | "browser"
  | "configuration";

type PluginView = "overview" | PluginManagerTab;

export interface PluginManagerPageProps {
  sessionId: string;
  sessionPath?: string;
  cwd: string;
  initialTab?: PluginManagerTab;
  settingsOpen?: boolean;
  models: WebModelSummary[];
  currentModel?: WebModelSummary;
  thinkingLevel?: string;
  theme?: WebThemePreference;
  preferences?: WebSnapshot["preferences"];
  workspaces?: WebWorkspaceSummary[];
  capabilities?: WebCapabilitySnapshot;
  setupBusy: boolean;
  setupBlockedReason?: string;
  plan?: WebSnapshot["runtime"]["plan"];
  planSelectionPending?: boolean;
  onExitPlan?: () => Promise<void>;
  setupOutcome?: WebSnapshot["runtime"]["setup"];
  modelSelectionPending?: boolean;
  onSelectModel?: (value: string) => Promise<boolean> | boolean;
  onConfigureOpenPi: (request: string) => Promise<boolean>;
  interaction?: ReactNode;
  onPreferencesChanged: () => Promise<boolean>;
  onOpenRuntimeStatus: () => void;
  onClose?: () => void;
}

const suppressInitialOutcomeTabs: readonly PluginView[] = [
  "plugins",
  "skills",
  "web-search",
];

function packageDisplayName(
  plugin: WebSettingsPluginSummary,
  autoLabel: string,
  builtinLabel: string,
) {
  if (plugin.name) return plugin.name;
  if (plugin.source === "auto") return autoLabel;
  if (plugin.source === "builtin") return builtinLabel;
  return plugin.source;
}

export function PluginManagerPage({
  sessionId,
  cwd: _cwd,
  initialTab,
  settingsOpen = false,
  models,
  currentModel,
  preferences,
  capabilities,
  setupBusy: sessionBusy,
  setupBlockedReason,
  plan,
  planSelectionPending = false,
  onExitPlan,
  setupOutcome,
  onConfigureOpenPi,
  interaction,
  onPreferencesChanged,
  onOpenRuntimeStatus,
  onClose,
}: PluginManagerPageProps) {
  const { t } = useTranslation();
  const copy = useSettingsCopy();
  const setupBusy = sessionBusy || Boolean(setupBlockedReason);
  const [view, setView] = useState<PluginView>(initialTab ?? "overview");
  const [selectedPackageId, setSelectedPackageId] = useState<
    string | undefined
  >(undefined);
  const pluginInstall = useInstallDraft();
  const skillInstall = useInstallDraft();
  const [pluginQuery, setPluginQuery] = useState("");
  const [pluginScope, setPluginScope] = useState("all");
  const headerRef = useRef<HTMLElement>(null);
  const pageRef = useRef<HTMLElement>(null);
  const returnViewRef = useRef<PluginView>("overview");
  const lastOpenedPackageRef = useRef<{
    view: PluginView;
    packageId: string;
  } | null>(null);
  const savedScrollTopRef = useRef<Partial<Record<PluginView, number>>>({});
  const pendingScrollRestoreRef = useRef<{
    view: PluginView;
    packageId: string | undefined;
    top: number;
    focusPackageId?: string;
    focusViewId?: PluginView;
  } | null>(null);

  useEffect(() => {
    if (initialTab) {
      setView(initialTab);
      setSelectedPackageId(undefined);
    }
  }, [initialTab]);

  useLayoutEffect(() => {
    const pending = pendingScrollRestoreRef.current;
    if (!pending) return;
    if (pending.view !== view || pending.packageId !== selectedPackageId)
      return;
    pendingScrollRestoreRef.current = null;
    if (pageRef.current) {
      pageRef.current.scrollTop = pending.top;
      if (pending.focusPackageId) {
        const escaped =
          typeof CSS !== "undefined" && typeof CSS.escape === "function"
            ? CSS.escape(pending.focusPackageId)
            : pending.focusPackageId.replace(/["\\]/gu, "\\$&");
        const target = pageRef.current.querySelector<HTMLElement>(
          `[data-package-id="${escaped}"]`,
        );
        target?.focus({ preventScroll: true });
      } else if (pending.focusViewId) {
        pageRef.current
          .querySelector<HTMLElement>(
            `[data-plugin-view="${pending.focusViewId}"]`,
          )
          ?.focus({ preventScroll: true });
      }
    }
  }, [view, selectedPackageId]);

  useLayoutEffect(() => {
    const page = pageRef.current;
    const header = headerRef.current;
    if (!page || !header) return;
    // The compact title ends 46px from the top (18px inset + 28px line).
    // Measure the intro's travel again if it wraps or the language changes.
    let distance = 0;
    const scroll = () => {
      const top = Math.max(0, page.scrollTop);
      if (view === "overview") {
        header.style.setProperty(
          "--plugin-scroll",
          `${Math.min(top, distance)}px`,
        );
      }
      header.toggleAttribute(
        "data-compact",
        view === "overview" ? top >= distance : top > 4,
      );
    };
    const measure = () => {
      distance = Math.max(1, header.offsetHeight - 46);
      scroll();
    };
    measure();
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(measure)
        : undefined;
    observer?.observe(header);
    page.addEventListener("scroll", scroll);
    return () => {
      page.removeEventListener("scroll", scroll);
      observer?.disconnect();
      header.style.removeProperty("--plugin-scroll");
      header.removeAttribute("data-compact");
    };
  }, [view]);

  const {
    catalog,
    catalogError,
    catalogLoading,
    catalogRefreshing,
    refresh,
    setupPending,
    setupSubmitted,
    setupSection,
    preferencePending,
    preferencesSaved,
    setupError,
    setSetupError,
    planBlocked,
    setupDisabled,
    currentOutcome,
    setupNeedsAttention,
    configureOpenPi,
    reloadResources,
    updateWebPreferences,
  } = useSettingsSetupController<PluginView>({
    sessionId,
    currentModel,
    preferences,
    activeSection: view,
    setupBusy,
    plan,
    planSelectionPending,
    setupOutcome,
    onConfigureOpenPi,
    onPreferencesChanged,
    suppressInitialOutcomeSections: suppressInitialOutcomeTabs,
  });

  useSettingsLocation(
    settingsOpen ? undefined : view === "overview" ? "plugins" : view,
  );
  const wasCovered = useRef(settingsOpen);
  useEffect(() => {
    // A provider edit can change capabilities without changing the model ID.
    if (wasCovered.current && !settingsOpen) refresh();
    wasCovered.current = settingsOpen;
  }, [settingsOpen, refresh]);

  const selectView = (next: PluginView) => {
    if (selectedPackageId === undefined && pageRef.current) {
      savedScrollTopRef.current[view] = pageRef.current.scrollTop;
    }
    if (next !== "overview") {
      returnViewRef.current = "overview";
    }
    pendingScrollRestoreRef.current = {
      view: next,
      packageId: undefined,
      top: 0,
    };
    setSelectedPackageId(undefined);
    setView(next);
    setSetupError(null);
  };

  const openPackageDetail = (packageId: string) => {
    if (selectedPackageId === undefined && pageRef.current) {
      savedScrollTopRef.current[view] = pageRef.current.scrollTop;
    }
    returnViewRef.current = view;
    lastOpenedPackageRef.current = { view, packageId };
    pendingScrollRestoreRef.current = {
      view: "plugins",
      packageId,
      top: 0,
    };
    setSelectedPackageId(packageId);
    setView("plugins");
    setSetupError(null);
  };

  const handleBack = () => {
    const target =
      selectedPackageId !== undefined ? returnViewRef.current : "overview";
    const focusPackageId =
      selectedPackageId !== undefined &&
      lastOpenedPackageRef.current?.view === target
        ? lastOpenedPackageRef.current.packageId
        : undefined;
    pendingScrollRestoreRef.current = {
      view: target,
      packageId: undefined,
      top: savedScrollTopRef.current[target] ?? 0,
      focusPackageId,
      // Returning from a section page focuses the overview row that opened it.
      focusViewId:
        selectedPackageId === undefined && target === "overview"
          ? view
          : undefined,
    };
    setSelectedPackageId(undefined);
    setView(target);
    setSetupError(null);
  };

  const plugins = catalog?.resources.plugins ?? [];
  const skills = catalog?.resources.skills ?? [];
  const setup = catalog?.setup;
  const hasSession = sessionId.trim().length > 0;
  const hasWorkspace = _cwd.trim().length > 0;
  const readOnlyGlobal = !hasSession || !hasWorkspace;
  const catalogUnavailable = Boolean(catalogError) && !catalog;
  const mutationDisabled = setupDisabled || readOnlyGlobal;
  const openInstallation = (kind: "plugins" | "skills") => {
    if (mutationDisabled || catalogUnavailable) return;
    (kind === "plugins" ? pluginInstall : skillInstall).open();
    selectView(kind);
  };
  const gatedConfigureOpenPi = async (request: string) => {
    if (readOnlyGlobal) return false;
    return configureOpenPi(request);
  };
  const gatedReloadResources = readOnlyGlobal ? undefined : reloadResources;
  const activeSubagents =
    capabilities?.subagents?.items.filter((item) => item.status === "running")
      .length ?? 0;

  const capabilityRows: {
    id: PluginManagerTab;
    title: string;
    summary: string;
    badge: string;
    badgeTone?: "healthy" | "neutral";
    Icon: typeof Plug;
  }[] = [
    {
      id: "plugins",
      title: copy.pluginTabPlugins,
      summary: t("pluginsEmptyIntro"),
      badge: catalog
        ? copy.pluginsSummary(plugins.length)
        : catalogError
          ? t("unavailable")
          : "…",
      badgeTone: plugins.length > 0 ? "healthy" : "neutral",
      Icon: Blocks,
    },
    {
      id: "skills",
      title: copy.pluginTabSkills,
      summary: t("skillsEmptyIntro"),
      badge: catalog
        ? copy.skillsSummary(skills.length)
        : catalogError
          ? t("unavailable")
          : "…",
      badgeTone: skills.length > 0 ? "healthy" : "neutral",
      Icon: Layers3,
    },
    {
      id: "subagents",
      title: t("subagentsSettings"),
      summary: setup
        ? copy.subagentsSummary(
            setup.workflows.concurrency,
            setup.workflows.maxAgentCalls,
          )
        : t("subagentConfigurationIntro"),
      badge:
        activeSubagents > 0
          ? t("subagentActiveCount", { count: activeSubagents })
          : t("workflowLimits"),
      badgeTone: activeSubagents > 0 ? "healthy" : "neutral",
      Icon: Bot,
    },
    {
      id: "web-search",
      title: t("webSearchSettings"),
      summary: t("webSearchIntro"),
      badge: setup?.webSearch?.enabled ? t("enabled") : t("disabled"),
      badgeTone: setup?.webSearch?.enabled ? "healthy" : "neutral",
      Icon: Search,
    },
    {
      id: "browser",
      title: t("browserSettings"),
      summary: copy.browserSummary,
      badge: copy.pluginManageAction,
      badgeTone: "neutral",
      Icon: Globe2,
    },
    {
      id: "configuration",
      title: t("configurationSettings"),
      summary: copy.configSummary,
      badge: setup?.postEditConfigured
        ? t("configured")
        : copy.pluginManageAction,
      badgeTone: setup?.postEditConfigured ? "healthy" : "neutral",
      Icon: Shield,
    },
  ];

  const activeCapability = capabilityRows.find((row) => row.id === view);
  const standalonePackage =
    view === "plugins" && selectedPackageId !== undefined
      ? plugins.find((plugin) => plugin.id === selectedPackageId)
      : undefined;
  const standalonePackageTitle = standalonePackage
    ? packageDisplayName(
        standalonePackage,
        t("resourceSourceAuto"),
        t("builtIn"),
      )
    : undefined;
  const standalonePackageMissing =
    view === "plugins" &&
    selectedPackageId !== undefined &&
    Boolean(catalog) &&
    !standalonePackage;

  return (
    <section
      ref={pageRef}
      className="dsh-plugin-page"
      aria-label={copy.pluginPageTitle}
    >
      <div className="dsh-plugin-shell dsh-plugin-page-inner">
        <header
          ref={headerRef}
          className={`dsh-plugin-header${view === "overview" ? " is-overview" : ""}`}
        >
          <div className="dsh-plugin-header-main">
            {view !== "overview" && (
              <button
                type="button"
                className="dsh-plugin-back-btn"
                onClick={handleBack}
              >
                <ArrowLeft aria-hidden="true" />
                <span>
                  {selectedPackageId !== undefined &&
                  returnViewRef.current === "plugins"
                    ? copy.pluginBackToList
                    : copy.pluginBackToOverview}
                </span>
              </button>
            )}
            <h1 className="dsh-plugin-title">
              {view === "overview"
                ? copy.pluginPageTitle
                : selectedPackageId !== undefined
                  ? (standalonePackageTitle ?? copy.pluginTabPlugins)
                  : (activeCapability?.title ?? copy.pluginPageTitle)}
            </h1>
            <div className="dsh-plugin-subtitle">
              {view === "overview" ? (
                <>
                  {copy.pluginPageIntro}
                  <Tooltip content={copy.pluginPageHelp}>
                    <button
                      type="button"
                      className="dsh-plugin-info"
                      aria-label={copy.pluginHelpLabel}
                    >
                      <Info aria-hidden="true" />
                    </button>
                  </Tooltip>
                </>
              ) : selectedPackageId !== undefined ? (
                standalonePackage ? (
                  `${standalonePackage.source} · ${t(`pluginState_${pluginState(standalonePackage, readOnlyGlobal)}`)}`
                ) : standalonePackageMissing ? (
                  copy.pluginUnavailableDescription
                ) : (
                  t("pluginsEmptyIntro")
                )
              ) : (
                (activeCapability?.summary ?? copy.pluginPageIntro)
              )}
            </div>
          </div>
          <div className="dsh-plugin-header-actions">
            <button
              type="button"
              className="dsh-plugin-icon-btn dsh-plugin-refresh"
              aria-label={t("refreshStatus")}
              title={t("refreshStatus")}
              disabled={catalogLoading || catalogRefreshing}
              aria-busy={catalogLoading || catalogRefreshing}
              onClick={refresh}
            >
              <RefreshCw
                className={catalogRefreshing ? "settings-spin" : undefined}
                aria-hidden="true"
              />
              <span>{copy.refreshLabel}</span>
            </button>
            {view === "overview" && (
              <div className="dsh-plugin-split-btn">
                <button
                  type="button"
                  aria-label={t("addPlugin")}
                  className="dsh-plugin-add"
                  disabled={mutationDisabled || catalogUnavailable}
                  onClick={() => openInstallation("plugins")}
                >
                  <Plus aria-hidden="true" />
                  <span>{t("addPlugin")}</span>
                </button>
                <DropdownMenu
                  button={{
                    label: copy.pluginAddMenu,
                    icon: <ChevronDown aria-hidden="true" />,
                    isIconOnly: true,
                    size: "sm",
                    variant: "ghost",
                    className: "dsh-plugin-add-menu",
                    isDisabled: mutationDisabled || catalogUnavailable,
                  }}
                  alignment="end"
                  menuWidth={176}
                  hasChevron={false}
                  items={[
                    {
                      label: t("addPlugin"),
                      icon: <Plug aria-hidden="true" />,
                      onClick: () => openInstallation("plugins"),
                    },
                    {
                      label: t("addSkill"),
                      icon: <Layers3 aria-hidden="true" />,
                      onClick: () => openInstallation("skills"),
                    },
                  ]}
                />
              </div>
            )}
            {onClose && (
              <button
                type="button"
                className="dsh-plugin-icon-btn"
                aria-label={copy.pluginReturnToChat}
                title={copy.pluginReturnToChat}
                onClick={onClose}
              >
                <X aria-hidden="true" />
              </button>
            )}
          </div>
        </header>

        {planBlocked && view !== "browser" && (
          <div className="dsh-plugin-plan-notice" role="status">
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

        {catalogError && view !== "browser" && (
          <div className="dsh-plugin-error-banner" role="alert">
            <div className="dsh-plugin-error-main">
              <CircleAlert
                className="dsh-plugin-error-icon"
                aria-hidden="true"
              />
              <div className="dsh-plugin-error-copy">
                <strong>{t("settingsCatalogFailed")}</strong>
                <p>{catalogError}</p>
              </div>
            </div>
            <Button
              label={copy.zh ? "重试" : "Retry"}
              variant="secondary"
              size="sm"
              icon={<RefreshCw aria-hidden="true" />}
              onClick={refresh}
            />
          </div>
        )}

        {readOnlyGlobal && !catalogUnavailable && (
          <div className="dsh-plugin-readonly-notice" role="status">
            <span>
              {copy.zh
                ? "只读全局浏览：无需会话或工作区即可查看已安装的插件与技能；安装、启用、配置或重载需要先打开工作区和会话。"
                : "Read-only global mode: browse installed packages and skills without a workspace or session. Installing, enabling, configuring, or reloading requires an open workspace and session."}
            </span>
          </div>
        )}

        <div className="dsh-plugin-body">
          {view === "overview" && (
            <div className="dsh-plugin-overview">
              <section
                className="dsh-plugin-section"
                aria-labelledby="dsh-plugin-capabilities-heading"
              >
                <h2
                  id="dsh-plugin-capabilities-heading"
                  className="dsh-plugin-section-title"
                >
                  {copy.pluginCapabilitiesHeading}
                </h2>
                <div className="dsh-plugin-list">
                  {capabilityRows.map((item) => {
                    const Icon = item.Icon;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className="dsh-plugin-row"
                        data-plugin-view={item.id}
                        onClick={() => selectView(item.id)}
                      >
                        <span className="dsh-plugin-row-main">
                          <span
                            className="dsh-plugin-row-icon"
                            aria-hidden="true"
                          >
                            <Icon />
                          </span>
                          <span className="dsh-plugin-row-copy">
                            <strong>{item.title}</strong>
                            <p>{item.summary}</p>
                          </span>
                        </span>
                        <span className="dsh-plugin-row-aside">
                          <span
                            className={`dsh-plugin-row-badge${item.badgeTone === "healthy" ? " is-healthy" : ""}`}
                          >
                            {item.badge}
                          </span>
                          <ChevronRight
                            className="dsh-plugin-row-chevron"
                            aria-hidden="true"
                          />
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>

              <section
                className="dsh-plugin-section"
                aria-labelledby="dsh-plugin-packages-heading"
              >
                <div className="dsh-plugin-section-head">
                  <h2
                    id="dsh-plugin-packages-heading"
                    className="dsh-plugin-section-title"
                  >
                    {copy.pluginPackagesHeading}
                  </h2>
                  <button
                    type="button"
                    className="dsh-plugin-link-btn"
                    onClick={() => selectView("plugins")}
                  >
                    <span>{copy.pluginManageAll}</span>
                    <ChevronRight aria-hidden="true" />
                  </button>
                </div>
                {catalog ? (
                  plugins.length > 0 ? (
                    <div className="dsh-plugin-list">
                      {plugins.map((plugin) => {
                        const label = packageDisplayName(
                          plugin,
                          t("resourceSourceAuto"),
                          t("builtIn"),
                        );
                        const state = pluginState(plugin, readOnlyGlobal);
                        const healthy = [
                          "loaded",
                          "installed",
                          "installedGlobal",
                          "discovered",
                        ].includes(state);
                        const summaryText = `${copy.pluginResourceSummary(plugin)} · ${plugin.installedVersion ?? plugin.source}`;
                        return (
                          <button
                            key={plugin.id}
                            type="button"
                            className="dsh-plugin-row"
                            data-package-id={plugin.id}
                            onClick={() => openPackageDetail(plugin.id)}
                          >
                            <span className="dsh-plugin-row-main">
                              <span
                                className="dsh-plugin-row-icon"
                                aria-hidden="true"
                              >
                                <Plug />
                              </span>
                              <span className="dsh-plugin-row-copy">
                                <strong>{label}</strong>
                                <p>{summaryText}</p>
                              </span>
                            </span>
                            <span className="dsh-plugin-row-aside">
                              <span
                                className={`dsh-plugin-row-badge${healthy ? " is-healthy" : ""}`}
                              >
                                {t(`resourceScope_${plugin.scope}`)} ·{" "}
                                {t(`pluginState_${state}`)}
                              </span>
                              <ChevronRight
                                className="dsh-plugin-row-chevron"
                                aria-hidden="true"
                              />
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="dsh-plugin-empty-card">
                      <Plug aria-hidden="true" />
                      <p>{copy.pluginNoPackagesHint}</p>
                      <Button
                        label={copy.pluginTabPlugins}
                        variant="secondary"
                        size="sm"
                        onClick={() => selectView("plugins")}
                      />
                    </div>
                  )
                ) : (
                  !catalogError && (
                    <div className="dsh-plugin-empty-card" role="status">
                      <RefreshCw className="settings-spin" aria-hidden="true" />
                      <p>{t("settingsCatalogLoading")}</p>
                    </div>
                  )
                )}
              </section>
            </div>
          )}

          {view === "plugins" && !catalogUnavailable && (
            <div
              className={`dsh-plugin-detail-surface${selectedPackageId !== undefined ? " is-standalone-package" : ""}${standalonePackage ? " has-selected-package" : ""}`}
            >
              <PluginsSettingsPanel
                installation={pluginInstall}
                global={readOnlyGlobal}
                key={`${sessionId}:${selectedPackageId ?? "list"}`}
                catalog={catalog}
                error={null}
                loading={catalogLoading}
                refreshing={catalogRefreshing}
                selectedPackageId={selectedPackageId}
                query={pluginQuery}
                scope={pluginScope}
                onQueryChange={setPluginQuery}
                onScopeChange={setPluginScope}
                onOpenPackage={openPackageDetail}
                onBack={handleBack}
                onRefresh={refresh}
                setupPending={mutationDisabled}
                onConfigure={gatedConfigureOpenPi}
                onReload={gatedReloadResources}
              />
            </div>
          )}

          {view === "skills" && !catalogUnavailable && (
            <div className="dsh-plugin-detail-surface">
              <SkillsSettingsPanel
                installation={skillInstall}
                key={sessionId}
                catalog={catalog}
                error={null}
                loading={catalogLoading}
                refreshing={catalogRefreshing}
                onRefresh={refresh}
                setupPending={mutationDisabled}
                onConfigure={gatedConfigureOpenPi}
                onReload={gatedReloadResources}
              />
            </div>
          )}

          {view === "subagents" && !catalogUnavailable && (
            <div className="dsh-plugin-detail-surface">
              <SubagentsSettingsPanel
                catalog={catalog}
                error={null}
                currentModel={currentModel}
                models={models}
                activity={capabilities?.subagents}
                setupPending={setupPending || setupBusy || readOnlyGlobal}
                setupBlocked={
                  planBlocked || planSelectionPending || readOnlyGlobal
                }
                onConfigure={gatedConfigureOpenPi}
                onRefresh={refresh}
              />
            </div>
          )}

          {view === "web-search" && !catalogUnavailable && (
            <div className="dsh-plugin-detail-surface">
              <WebSearchSettingsPanel
                catalog={catalog}
                error={null}
                pending={mutationDisabled}
                onConfigure={gatedConfigureOpenPi}
                onRefresh={refresh}
              />
            </div>
          )}

          {view === "browser" && (
            <div className="dsh-plugin-detail-surface">
              <BrowserSettingsPanel
                onConfigure={gatedConfigureOpenPi}
                setupPending={mutationDisabled}
              />
            </div>
          )}

          {view === "configuration" && !catalogUnavailable && (
            <div className="dsh-plugin-detail-surface">
              <ConfigurationSettingsPanel
                catalog={catalog}
                error={null}
                pending={mutationDisabled}
                awaitingReceipt={
                  setupSubmitted &&
                  setupSection === "configuration" &&
                  (!currentOutcome || currentOutcome.status === "pending")
                }
                preferencePending={preferencePending}
                onConfigure={gatedConfigureOpenPi}
                onUpdatePreferences={updateWebPreferences}
                onOpenRuntimeStatus={onOpenRuntimeStatus}
              />
            </div>
          )}
        </div>

        {interaction && (
          <div className="dsh-plugin-interaction">{interaction}</div>
        )}
        {setupError && (
          <div className="dsh-plugin-status is-error" role="alert">
            {setupError}
          </div>
        )}
        {(preferencePending || preferencesSaved) &&
          !setupError &&
          !setupNeedsAttention && (
            <div className="dsh-plugin-status" role="status">
              {t(
                preferencePending
                  ? "savingSettings"
                  : "settingsPreferencesSaved",
              )}
            </div>
          )}
        {!preferencePending &&
          (!preferencesSaved || setupNeedsAttention) &&
          ((setupSubmitted && setupSection === view) || currentOutcome) &&
          !setupError && (
            <div
              className={`dsh-plugin-status${currentOutcome?.status === "failed" ? " is-error" : ""}`}
              role={currentOutcome?.status === "failed" ? "alert" : "status"}
            >
              {currentOutcome
                ? t(
                    (view === "skills" ||
                      view === "plugins" ||
                      view === "web-search") &&
                      ["unconfirmed", "saved", "unchanged"].includes(
                        currentOutcome.status,
                      )
                      ? "resourceRequestFinished"
                      : `setupOutcome_${currentOutcome.status}`,
                  )
                : t(
                    setupBusy
                      ? "setupRequestRunning"
                      : view === "skills" ||
                          view === "plugins" ||
                          view === "web-search"
                        ? "resourceRequestSubmitted"
                        : "setupRequestAccepted",
                  )}
              {currentOutcome?.error && <p>{currentOutcome.error}</p>}
            </div>
          )}
      </div>
    </section>
  );
}
