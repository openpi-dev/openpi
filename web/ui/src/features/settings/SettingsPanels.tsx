import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Button } from "@astryxdesign/core/Button";
import { Switch } from "@astryxdesign/core/Switch";
import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  Clipboard,
  CornerDownRight,
  Cpu,
  ExternalLink,
  FileText,
  FolderCog,
  Gauge,
  Keyboard,
  KeyRound,
  ListPlus,
  type LucideIcon,
  PanelBottom,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";
import { useLayoutEffect, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { WebCapabilitySnapshot } from "../../../../../extensions/shared/web-observer-registry.ts";
import type {
  WebModelSummary,
  WebSettingsCatalog,
  WebSettingsPluginSummary,
  WebSettingsPreferencesPatch,
  WebSettingsSkillSummary,
  WebThemePreference,
  WebWorkspaceSummary,
} from "../../../../protocol/types.ts";
import { copyText } from "../../lib/clipboard.ts";
import { AppearanceSettingsPanel } from "./AppearanceSettingsPanel.tsx";
import { ArchivedChatsSettingsPanel } from "./ArchivedChatsSettingsPanel.tsx";
import { FontSettingsGroup } from "./FontSettingsGroup.tsx";
import { RuntimeInfoPanel } from "./RuntimeInfoPanel.tsx";
import { SettingsSelect } from "./SettingsSelect.tsx";
import { useSettingsCopy } from "./settings-copy.ts";

const roles = ["explorer", "implementer", "reviewer", "advisor"] as const;

function SettingsLoadState({
  catalog,
  error,
  onRefresh,
}: {
  catalog: WebSettingsCatalog | null;
  error: string | null;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  if (!error && !catalog) {
    return (
      <div className="settings-load-state" role="status">
        <RefreshCw className="settings-spin" aria-hidden="true" />
        <span>{t("settingsCatalogLoading")}</span>
      </div>
    );
  }
  const unreadable =
    catalog?.setupWritable === false ||
    Boolean(catalog?.resources.diagnostics.settingsErrors);
  if (!error && !unreadable) return null;
  return (
    <div className="settings-load-state error" role="alert">
      <strong>
        {t(unreadable ? "configurationReadFailure" : "settingsCatalogFailed")}
      </strong>
      <span>{error}</span>
      <button type="button" onClick={onRefresh}>
        {t("retryAdmissionCheck")}
      </button>
    </div>
  );
}

function SettingsToggleRow({
  id,
  icon: Icon,
  title,
  description,
  value,
  disabled,
  loading,
  onChange,
}: {
  id: string;
  icon: LucideIcon;
  title: string;
  description?: string;
  value: boolean;
  disabled: boolean;
  loading: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div id={id} className="settings-inline-control settings-toggle-row">
      <Icon aria-hidden="true" />
      <span className="settings-inline-copy">
        <strong>{title}</strong>
        {description && <small>{description}</small>}
      </span>
      <Switch
        label={title}
        isLabelHidden
        value={value}
        size="sm"
        isDisabled={disabled}
        isLoading={loading}
        onChange={onChange}
      />
    </div>
  );
}

function SetupAction({
  isPending,
  isBlocked = false,
  onConfigure,
  request,
  label,
}: {
  isPending: boolean;
  isBlocked?: boolean;
  onConfigure: (request: string) => Promise<boolean>;
  request: string;
  label: string;
}) {
  return (
    <Button
      label={label}
      variant="secondary"
      size="sm"
      icon={<Wrench aria-hidden="true" />}
      isDisabled={isPending || isBlocked}
      isLoading={isPending}
      onClick={() => void onConfigure(request)}
    />
  );
}

function SetupRequestForm({
  pending,
  onConfigure,
  placeholder,
}: {
  pending: boolean;
  onConfigure: (request: string) => Promise<boolean>;
  placeholder: string;
}) {
  const { t } = useTranslation();
  const [request, setRequest] = useState("");
  return (
    <form
      className="settings-edit-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!pending && request.trim()) void onConfigure(request.trim());
      }}
    >
      <label className="settings-form-field">
        {t("setupConfigurationRequest")}
        <textarea
          required
          maxLength={2000}
          value={request}
          disabled={pending}
          placeholder={placeholder}
          onChange={(event) => setRequest(event.target.value)}
        />
      </label>
      <button type="submit" disabled={pending || !request.trim()}>
        {t("configureViaSetup")}
      </button>
      <small>{t("setupFormDetail")}</small>
    </form>
  );
}

export function GeneralSettingsPanel({
  reveal,
  catalog,
  error,
  currentModel,
  thinkingLevel,
  cwd,
  theme = "system",
  workspaces = [],
  onRestoreSession,
  setupPending,
  setupBlocked = false,
  preferencePending,
  setupBusy,
  setupBlockedReason,
  onConfigure,
  onUpdatePreferences,
  onOpenRuntimeStatus,
  onRefresh,
}: {
  catalog: WebSettingsCatalog | null;
  error: string | null;
  currentModel?: WebModelSummary;
  thinkingLevel: string;
  cwd: string;
  theme?: WebThemePreference;
  workspaces?: WebWorkspaceSummary[];
  onRestoreSession?: (path: string) => Promise<boolean>;
  reveal?: { group: string };
  setupPending: boolean;
  setupBlocked?: boolean;
  preferencePending: boolean;
  setupBusy: boolean;
  setupBlockedReason?: string;
  onConfigure: (request: string) => Promise<boolean>;
  onUpdatePreferences: (patch: WebSettingsPreferencesPatch) => Promise<boolean>;
  onOpenRuntimeStatus: () => void;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  const copy = useSettingsCopy();
  const setup = catalog?.setup;
  const unreadable =
    catalog?.setupWritable === false ||
    Boolean(catalog?.resources.diagnostics.settingsErrors);
  const appearanceDisabled =
    preferencePending || !setup || Boolean(error) || unreadable;
  const configuredConcurrency = setup?.workflows.concurrency ?? 0;
  const configuredCalls = setup?.workflows.maxAgentCalls ?? 0;
  const [concurrency, setConcurrency] = useState(configuredConcurrency);
  const [maxCalls, setMaxCalls] = useState(configuredCalls);

  useEffect(
    () => setConcurrency(configuredConcurrency),
    [configuredConcurrency],
  );
  useEffect(() => setMaxCalls(configuredCalls), [configuredCalls]);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [runtimeOpen, setRuntimeOpen] = useState(false);
  const loading = !catalog && !error;
  useLayoutEffect(() => {
    if (reveal?.group === "runtime") setRuntimeOpen(true);
    if (reveal?.group === "data") setArchiveOpen(true);
  }, [reveal]);
  useEffect(() => {
    if (!reveal || loading) return;
    // Resolve the row after the matching disclosure has mounted its controls.
    const frame = requestAnimationFrame(() => {
      const row = document.getElementById(`dsh-general-group-${reveal.group}`);
      row?.scrollIntoView?.({ block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [reveal, loading]);
  const isMac =
    typeof navigator !== "undefined" &&
    /mac/iu.test(navigator.platform || navigator.userAgent);
  const modKey = isMac ? "⌘" : "Ctrl+";

  return (
    <section className="dsh-general-section settings-general-panel">
      <h2 className="dsh-settings-page-title">{copy.generalNav}</h2>

      {setupBusy && (
        <p className="settings-pending-hint" role="status">
          {setupBlockedReason || t("settingsSetupBusyHint")}
        </p>
      )}

      <SettingsLoadState
        catalog={catalog}
        error={error}
        onRefresh={onRefresh}
      />

      <section
        className="dsh-general-group"
        aria-labelledby="dsh-general-group-preferences"
      >
        <h3
          id="dsh-general-group-preferences"
          className="dsh-general-group-title"
        >
          {copy.preferencesGroup}
        </h3>
        <div className="dsh-general-card">
          <AppearanceSettingsPanel
            revealAdvanced={
              reveal?.group.startsWith("advanced-") ? reveal : undefined
            }
            catalog={catalog}
            theme={theme}
            pending={preferencePending}
            error={error}
            onRefresh={onRefresh}
            onUpdatePreferences={onUpdatePreferences}
            embedded
          />
          <FontSettingsGroup
            revealFonts={
              reveal?.group.startsWith("fonts-") ? reveal : undefined
            }
            catalog={catalog}
            disabled={appearanceDisabled}
            onUpdatePreferences={onUpdatePreferences}
          />
        </div>
      </section>

      {setup && (
        <section
          className="dsh-general-group"
          aria-labelledby="dsh-general-group-chat"
        >
          <h3 id="dsh-general-group-chat" className="dsh-general-group-title">
            {copy.chatExperienceGroup}
          </h3>
          <div className="dsh-general-card">
            <div className="dsh-general-row">
              <div className="dsh-general-row-copy">
                <strong>{t("expandThinkingByDefault")}</strong>
              </div>
              <Switch
                label={t("expandThinkingByDefault")}
                isLabelHidden
                value={setup.ui.webExpandThinking}
                size="sm"
                isDisabled={appearanceDisabled}
                onChange={(expandThinking: boolean) =>
                  void onUpdatePreferences({ expandThinking })
                }
              />
            </div>

            <SettingsToggleRow
              id="dsh-general-group-suggestions"
              icon={Sparkles}
              title={t("nextActionSuggestions")}
              description={
                setup.suggestions.model
                  ? `${t("nextActionSuggestionsDetail")} · ${setup.suggestions.model.provider}/${setup.suggestions.model.model}`
                  : t("nextActionSuggestionsDetail")
              }
              value={setup.suggestions.enabled}
              disabled={setupPending || setupBlocked}
              loading={setupPending}
              onChange={(checked: boolean) =>
                void onConfigure(
                  t(
                    checked
                      ? "setupRequestEnableSuggestions"
                      : "setupRequestDisableSuggestions",
                  ),
                )
              }
            />

            {(
              [
                ["subagentResultDisplay", "subagentResults", Cpu],
                ["bashToolDisplay", "bashOperations", Terminal],
                ["fileMutationDisplay", "fileMutations", FileText],
              ] as const
            ).map(([key, label, Icon]) => (
              <label
                key={key}
                id={`dsh-general-group-${label}`}
                className="settings-inline-control"
                htmlFor={`settings-${key}`}
              >
                <Icon aria-hidden="true" />
                <span className="settings-inline-copy">
                  <strong>{t(label)}</strong>
                </span>
                <SettingsSelect
                  id={`settings-${key}`}
                  className="settings-select-control"
                  label={t(label)}
                  value={setup.ui[key]}
                  disabled={appearanceDisabled}
                  onChange={(value) => {
                    if (value === "full" || value === "compact")
                      void onUpdatePreferences({ [key]: value });
                  }}
                  options={[
                    {
                      value: "compact",
                      label: t("detailDisplay_compact"),
                    },
                    { value: "full", label: t("detailDisplay_full") },
                  ]}
                />
              </label>
            ))}

            <SettingsToggleRow
              id="dsh-general-group-footer"
              icon={PanelBottom}
              title={t("terminalFooter")}
              value={setup.ui.customFooter}
              disabled={appearanceDisabled}
              loading={preferencePending}
              onChange={(checked: boolean) =>
                void onUpdatePreferences({ customFooter: checked })
              }
            />

            <label
              className="settings-inline-control"
              id="dsh-general-group-footerStyle"
              htmlFor="settings-footer-style"
            >
              <span className="settings-inline-copy">
                <strong>{t("terminalFooterStyle")}</strong>
                <small>{t("terminalFooterHint")}</small>
              </span>
              <SettingsSelect
                id="settings-footer-style"
                className="settings-select-control"
                label={t("terminalFooterStyle")}
                value={setup.ui.footerStyle}
                disabled={appearanceDisabled || !setup.ui.customFooter}
                onChange={(value) => {
                  if (
                    value === "plain" ||
                    value === "powerline" ||
                    value === "powerline-mono"
                  )
                    void onUpdatePreferences({ footerStyle: value });
                }}
                options={[
                  { value: "plain", label: "Plain" },
                  { value: "powerline", label: "Powerline" },
                  { value: "powerline-mono", label: "Powerline Mono" },
                ]}
              />
            </label>
          </div>
        </section>
      )}

      <section
        className="dsh-general-group"
        aria-labelledby="dsh-general-group-interaction"
      >
        <h3
          id="dsh-general-group-interaction"
          className="dsh-general-group-title"
        >
          {copy.interactionAndShortcutsGroup}
        </h3>
        <div className="dsh-general-card">
          {setup && (
            <div className="dsh-general-row dsh-general-row-follow-up">
              <div className="dsh-general-row-copy">
                <strong>{t("followUpBehavior")}</strong>
                <small>{t("followUpBehaviorDetail")}</small>
              </div>
              <fieldset
                className="settings-follow-up-choices"
                disabled={appearanceDisabled}
              >
                <legend className="sr-only">{t("followUpBehavior")}</legend>
                {(["followUp", "steer"] as const).map((mode) => (
                  <label key={mode}>
                    <input
                      type="radio"
                      name="follow-up-behavior"
                      value={mode}
                      aria-label={t(
                        mode === "steer" ? "followUpSteer" : "followUpQueue",
                      )}
                      checked={
                        (setup.ui.webFollowUpBehavior ?? "followUp") === mode
                      }
                      onChange={() =>
                        void onUpdatePreferences({ followUpBehavior: mode })
                      }
                    />
                    <span className="settings-follow-up-option">
                      {mode === "steer" ? (
                        <CornerDownRight aria-hidden="true" />
                      ) : (
                        <ListPlus aria-hidden="true" />
                      )}
                      <span className="settings-follow-up-option-copy">
                        <strong>
                          {t(
                            mode === "steer"
                              ? "followUpSteer"
                              : "followUpQueue",
                          )}
                        </strong>
                        <small>
                          {t(
                            mode === "steer"
                              ? "followUpSteerDetail"
                              : "followUpQueueDetail",
                          )}
                        </small>
                      </span>
                    </span>
                  </label>
                ))}
              </fieldset>
            </div>
          )}

          <div
            id="dsh-general-group-shortcuts"
            className="dsh-general-row dsh-general-row-shortcuts"
          >
            <Keyboard className="dsh-row-icon" aria-hidden="true" />
            <div className="dsh-general-row-copy">
              <strong>{copy.shortcutsSummaryTitle}</strong>
              <small>{copy.shortcutsSummaryDesc}</small>
            </div>
            <div className="dsh-shortcuts-list">
              <span className="dsh-shortcut-chip">
                <span>{copy.shortcutSendLabel}</span>
                <kbd>Enter</kbd>
              </span>
              <span className="dsh-shortcut-chip">
                <span>{copy.shortcutNewlineLabel}</span>
                <kbd>Shift+Enter</kbd>
              </span>
              <span className="dsh-shortcut-chip">
                <span>{copy.shortcutNewSessionLabel}</span>
                <kbd>{`${modKey}N`}</kbd>
              </span>
              <span className="dsh-shortcut-chip">
                <span>{copy.shortcutSearchLabel}</span>
                <kbd>{`${modKey}K`}</kbd>
              </span>
            </div>
          </div>
        </div>
      </section>

      <section
        className="dsh-general-group"
        aria-labelledby="dsh-general-group-data"
      >
        <h3 id="dsh-general-group-data" className="dsh-general-group-title">
          {copy.dataManagementGroup}
        </h3>
        <div className="dsh-general-card">
          <div className="dsh-general-row">
            <Archive className="dsh-row-icon" aria-hidden="true" />
            <div className="dsh-general-row-copy">
              <strong>{t("settingsArchivedChats")}</strong>
              <small>{copy.archivedChatsDescription}</small>
            </div>
            <Button
              label={archiveOpen ? copy.collapse : copy.manageArchived}
              variant="secondary"
              size="sm"
              aria-expanded={archiveOpen}
              onClick={() => setArchiveOpen((value) => !value)}
            />
          </div>
          {archiveOpen && (
            <div className="dsh-general-inline-panel">
              <ArchivedChatsSettingsPanel
                workspaces={workspaces}
                onRestore={onRestoreSession ?? (async () => false)}
                embedded
              />
            </div>
          )}
        </div>
      </section>

      <section
        className="dsh-general-group"
        aria-labelledby="dsh-general-group-updates"
      >
        <h3 id="dsh-general-group-updates" className="dsh-general-group-title">
          {copy.versionAndSetupGroup}
        </h3>
        <div className="dsh-general-card">
          {setup && (
            <div className="settings-chat-controls">
              <form
                className="settings-limits-control"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!setupPending && !setupBlocked && !unreadable)
                    void onConfigure(
                      t("setupRequestLimits", { concurrency, calls: maxCalls }),
                    );
                }}
              >
                <span>
                  <Gauge aria-hidden="true" />
                  {t("workflowLimits")}
                </span>
                <small>
                  {t("workflowLimitsValue", {
                    concurrency: setup.workflows.concurrency,
                    calls: setup.workflows.maxAgentCalls,
                  })}
                </small>
                <label>
                  {t("workflowConcurrency")}
                  <input
                    type="number"
                    min={1}
                    value={concurrency}
                    disabled={setupPending || setupBlocked || unreadable}
                    onChange={(event) =>
                      setConcurrency(Number(event.target.value))
                    }
                    required
                  />
                </label>
                <label>
                  {t("workflowCalls")}
                  <input
                    type="number"
                    min={1}
                    value={maxCalls}
                    disabled={setupPending || setupBlocked || unreadable}
                    onChange={(event) =>
                      setMaxCalls(Number(event.target.value))
                    }
                    required
                  />
                </label>
                <button
                  type="submit"
                  disabled={
                    setupPending ||
                    setupBlocked ||
                    unreadable ||
                    (concurrency === setup.workflows.concurrency &&
                      maxCalls === setup.workflows.maxAgentCalls)
                  }
                >
                  {t("configureViaSetup")}
                </button>
              </form>
            </div>
          )}
          <div
            id="dsh-general-group-setup"
            className="dsh-general-row dsh-general-row-setup"
          >
            <div className="dsh-general-row-copy">
              <strong>OpenPI Setup</strong>
              <small title={cwd}>
                {currentModel?.label ?? t("noModels")} · {thinkingLevel} · {cwd}
              </small>
            </div>
            <div className="dsh-general-row-actions">
              <SetupAction
                isPending={setupPending}
                isBlocked={setupBlocked}
                onConfigure={onConfigure}
                request={t("setupRequestReviewAll")}
                label={t("configureOpenPi")}
              />
              <Button
                label={t("openRuntimeDetails")}
                variant="secondary"
                size="sm"
                icon={<FolderCog aria-hidden="true" />}
                onClick={onOpenRuntimeStatus}
              />
            </div>
          </div>

          <div id="dsh-general-group-runtime" className="dsh-general-row">
            <div className="dsh-general-row-copy">
              <strong>{copy.versionAndRuntimeInfo}</strong>
              <small>{copy.versionAndRuntimeHint}</small>
            </div>
            <button
              type="button"
              className="dsh-disclosure-pill"
              aria-expanded={runtimeOpen}
              onClick={() => setRuntimeOpen((value) => !value)}
            >
              <span>{runtimeOpen ? copy.collapse : copy.expand}</span>
              {runtimeOpen ? (
                <ChevronDown aria-hidden="true" />
              ) : (
                <ChevronRight aria-hidden="true" />
              )}
            </button>
          </div>
          {runtimeOpen && (
            <div className="dsh-general-inline-panel">
              <RuntimeInfoPanel embedded />
            </div>
          )}
        </div>
      </section>
    </section>
  );
}

function resourceSourceLabel(source: string) {
  const parts = source.split(/[\\/]/u).filter(Boolean);
  return parts.at(-1) || source;
}

function ResourceToolbar({
  kind,
  query,
  scope,
  onQuery,
  onScope,
  onAdd,
}: {
  kind: "skills" | "plugins";
  query: string;
  scope: string;
  onQuery: (value: string) => void;
  onScope: (value: string) => void;
  onAdd: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="settings-resource-toolbar">
      <div className="settings-resource-toolbar-heading">
        <strong>{t("resources")}</strong>
        <Button
          label={t(kind === "skills" ? "addSkill" : "addPlugin")}
          variant="secondary"
          size="sm"
          icon={<Plus aria-hidden="true" />}
          onClick={onAdd}
        />
      </div>
      <label className="settings-resource-search">
        <Search aria-hidden="true" />
        <input
          type="search"
          aria-label={t("searchResources")}
          placeholder={t("searchResources")}
          value={query}
          onChange={(event) => onQuery(event.target.value)}
        />
      </label>
      <SettingsSelect
        label={t("filterResourceScope")}
        value={scope}
        onChange={onScope}
        options={[
          { value: "all", label: t("allResourceScopes") },
          ...(["project", "user", "temporary"] as const).map((value) => ({
            value,
            label: t(`resourceScope_${value}`),
          })),
        ]}
      />
    </div>
  );
}

export function useInstallDraft() {
  const [draft, setDraft] = useState<{ source: string; scope: string }>();
  const cancel = () => setDraft(undefined);
  const open = () =>
    setDraft((current) => current ?? { source: "", scope: "user" });
  return { draft, setDraft, cancel, open };
}
type Installation = ReturnType<typeof useInstallDraft>;

function ResourceInstallForm({
  installation,
  kind,
  pending,
  onConfigure,
}: {
  installation: Installation;
  kind: "skills" | "plugins";
  pending: boolean;
  onConfigure: (request: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  if (!installation.draft) return null;
  const { source, scope } = installation.draft;
  return (
    <section className="settings-resource-install">
      <header className="settings-detail-heading">
        <div>
          <h2>{t(kind === "skills" ? "addSkill" : "addPlugin")}</h2>
          <p>{t("resourceInstallIntro")}</p>
        </div>
      </header>
      <form
        className="settings-edit-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!pending && source.trim())
            void onConfigure(
              t("setupResourceInstallRequest", {
                kind: t(
                  kind === "skills" ? "skillsSettings" : "pluginsSettings",
                ),
                source: JSON.stringify(source.trim()),
                scope,
              }),
            );
        }}
      >
        <label className="settings-form-field">
          {t("resourcePackageSource")}
          <input
            required
            maxLength={1000}
            value={source}
            placeholder={t("resourcePackageSourcePlaceholder")}
            disabled={pending}
            onChange={(event) => {
              installation.setDraft({ source: event.target.value, scope });
            }}
          />
        </label>
        <label className="settings-form-field" htmlFor="resource-install-scope">
          {t("scope")}
          <SettingsSelect
            id="resource-install-scope"
            label={t("scope")}
            value={scope}
            disabled={pending}
            onChange={(scope) => installation.setDraft({ source, scope })}
            options={[
              { value: "user", label: t("resourceScope_user") },
              { value: "project", label: t("resourceScope_project") },
            ]}
          />
        </label>
        <div className="settings-resource-actions">
          <Button
            type="submit"
            label={t("configureViaSetup")}
            variant="secondary"
            size="sm"
            isDisabled={pending || !source.trim()}
          />
          <Button
            label={t("cancel")}
            variant="ghost"
            size="sm"
            onClick={installation.cancel}
          />
        </div>
        <small>{t("resourceInstallReview")}</small>
      </form>
      {kind === "skills" && (
        <a
          className="settings-resource-link"
          href="https://skills.sh"
          target="_blank"
          rel="noreferrer"
        >
          {t("browseSkills")}
          <ExternalLink aria-hidden="true" />
        </a>
      )}
    </section>
  );
}

function ResourceFooter({
  catalog,
  pending,
  onReload,
  kind,
  onConfigure,
  children,
}: {
  catalog: WebSettingsCatalog | null;
  pending: boolean;
  onReload?: () => Promise<void>;
  kind: "skills" | "plugins";
  onConfigure: (request: string) => Promise<boolean>;
  children?: import("react").ReactNode;
}) {
  const { t } = useTranslation();
  const [review, setReview] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  return (
    <section className="settings-resource-management">
      {children && <div className="settings-resource-actions">{children}</div>}
      <div className="settings-resource-reload">
        <div>
          <strong>{t("resourceSessionState")}</strong>
          <p>{t("resourcesReloadNote")}</p>
        </div>
        <Button
          label={t("reloadResources")}
          variant="secondary"
          size="sm"
          icon={<RefreshCw aria-hidden="true" />}
          isDisabled={
            pending || reloading || !catalog?.sessionPath || !onReload
          }
          isLoading={reloading}
          onClick={() => setReview(true)}
        />
      </div>
      {result && (
        <p className="settings-resource-notice" role="status">
          {result}
        </p>
      )}
      <details className="settings-resource-advanced">
        <summary>{t("advancedResourceConfiguration")}</summary>
        <SetupRequestForm
          pending={pending}
          onConfigure={onConfigure}
          placeholder={t(
            kind === "skills"
              ? "setupSkillsPlaceholder"
              : "setupPluginsPlaceholder",
          )}
        />
      </details>
      {review && (
        <AlertDialog
          isOpen
          onOpenChange={setReview}
          title={t("reloadResources")}
          description={t("resourceReloadReview")}
          cancelLabel={t("cancel")}
          actionLabel={t("reloadResources")}
          onAction={() => {
            setReview(false);
            setReloading(true);
            setResult(null);
            void onReload?.()
              .then(
                () => setResult(t("resourceReloaded")),
                (error: unknown) =>
                  setResult(
                    error instanceof Error
                      ? error.message
                      : t("resourceReloadFailed"),
                  ),
              )
              .finally(() => setReloading(false));
          }}
        />
      )}
    </section>
  );
}

function ResourceDiagnostics({
  catalog,
}: {
  catalog: WebSettingsCatalog | null;
}) {
  const { t } = useTranslation();
  if (!catalog) return null;
  const { diagnostics, truncation } = catalog.resources;
  if (
    !diagnostics.settingsErrors &&
    !diagnostics.extensionErrors &&
    !diagnostics.skillErrors &&
    !truncation.truncated
  )
    return null;
  return (
    <p className="settings-resource-notice" role="status">
      {t("resourceDiagnostics", diagnostics)}
      {diagnostics.settingsErrors
        ? ` ${t("resourceConfigurationDiagnostics", { count: diagnostics.settingsErrors })}`
        : ""}
      {truncation.truncated && ` ${t("resourceCatalogTruncated")}`}
    </p>
  );
}

export function SkillsSettingsPanel({
  installation,
  catalog,
  error,
  loading,
  refreshing = false,
  onRefresh,
  setupPending,
  onConfigure,
  onReload,
}: {
  catalog: WebSettingsCatalog | null;
  error: string | null;
  loading?: boolean;
  refreshing?: boolean;
  onRefresh: () => void;
  setupPending: boolean;
  onConfigure: (request: string) => Promise<boolean>;
  onReload?: () => Promise<void>;
  installation: Installation;
}) {
  const { t } = useTranslation();
  const isLoading = loading ?? (!catalog && !error);
  const skills = catalog?.resources.skills ?? [];
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState("all");
  const adding = !!installation.draft;
  const filtered = useMemo(
    () =>
      skills.filter(
        (skill) =>
          (scope === "all" || skill.scope === scope) &&
          `${skill.name} ${skill.description} ${skill.source}`
            .toLocaleLowerCase()
            .includes(query.trim().toLocaleLowerCase()),
      ),
    [skills, query, scope],
  );
  const skillGroups = useMemo(() => {
    const order = ["project", "user", "temporary"] as const;
    return order
      .map((scope) => ({
        scope,
        skills: filtered.filter((skill) => skill.scope === scope),
      }))
      .filter((group) => group.skills.length > 0);
  }, [filtered]);
  const [selectedId, setSelectedId] = useState("");
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed" | null>(
    null,
  );
  const selected =
    filtered.find((skill) => skill.id === selectedId) ?? filtered[0];
  const manageable = filtered.filter((skill) => skill.canManage !== false);
  const bulkPaths = JSON.stringify(manageable.map((skill) => skill.filePath));
  const bulkTooLarge = new TextEncoder().encode(bulkPaths).length > 12_000;

  useEffect(() => {
    if (skills.length && !skills.some((skill) => skill.id === selectedId)) {
      setSelectedId(skills[0]!.id);
    }
  }, [selectedId, skills]);

  const copyInvocation = (skill: WebSettingsSkillSummary) => {
    setCopyStatus(null);
    void copyText(`/skill:${skill.name} `).then((success) =>
      setCopyStatus(success ? "copied" : "failed"),
    );
  };

  return (
    <section className="settings-content-page settings-managed-panel">
      <header className="settings-page-heading">
        <div>
          <h1>{t("skillsSettings")}</h1>
          <p>{t("skillsEmptyIntro")}</p>
        </div>
      </header>
      <aside className="settings-resource-sidebar">
        <ResourceToolbar
          kind="skills"
          query={query}
          scope={scope}
          onQuery={setQuery}
          onScope={setScope}
          onAdd={installation.open}
        />
        <div className="settings-resource-list">
          {skillGroups.map((group) => (
            <section className="settings-resource-group" key={group.scope}>
              <span className="settings-sidebar-label">
                {t(`resourceScope_${group.scope}`)}
              </span>
              {group.skills.map((skill) => (
                <button
                  key={skill.id}
                  type="button"
                  className="settings-resource-item"
                  aria-current={skill.id === selected?.id ? "page" : undefined}
                  onClick={() => {
                    setSelectedId(skill.id);
                    setCopyStatus(null);
                    installation.cancel();
                  }}
                >
                  <Sparkles aria-hidden="true" />
                  <span>
                    <strong>{skill.name}</strong>
                    <small>
                      {t(
                        skill.disableModelInvocation
                          ? "explicitOnly"
                          : "availableToModel",
                      )}
                    </small>
                  </span>
                </button>
              ))}
            </section>
          ))}
          {isLoading && (
            <SettingsLoadState
              catalog={catalog}
              error={error}
              onRefresh={onRefresh}
            />
          )}
          {catalog && !filtered.length && (
            <p className="settings-resource-empty">
              {t(skills.length ? "noMatchingResources" : "noSkillsFound")}
            </p>
          )}
        </div>
        <div className="settings-sidebar-footer">
          <span>
            {isLoading
              ? t("settingsCatalogLoading")
              : t("skillCount", { count: skills.length })}
          </span>
          <button
            type="button"
            aria-label={t("refreshStatus")}
            disabled={isLoading || refreshing}
            onClick={onRefresh}
          >
            <RefreshCw
              className={refreshing ? "settings-spin" : undefined}
              aria-hidden="true"
            />
          </button>
        </div>
      </aside>
      <div className="settings-resource-detail">
        <ResourceDiagnostics catalog={catalog} />
        {adding ? (
          <ResourceInstallForm
            kind="skills"
            pending={setupPending}
            onConfigure={onConfigure}
            installation={installation}
          />
        ) : error ? (
          <SettingsLoadState
            catalog={catalog}
            error={error}
            onRefresh={onRefresh}
          />
        ) : isLoading ? (
          <SettingsLoadState
            catalog={catalog}
            error={error}
            onRefresh={onRefresh}
          />
        ) : selected ? (
          <>
            <header className="settings-detail-heading">
              <div>
                <h2>{selected.name}</h2>
                <p>{selected.description}</p>
              </div>
              <Button
                label={
                  copyStatus === "copied"
                    ? t("copiedMessage")
                    : t("copySkillInvocation")
                }
                variant="secondary"
                size="sm"
                icon={copyStatus === "copied" ? <Check /> : <Clipboard />}
                onClick={() => copyInvocation(selected)}
              />
            </header>
            <dl className="settings-detail-metadata">
              <div>
                <dt>{t("source")}</dt>
                <dd>
                  {selected.source === "auto"
                    ? t("resourceSourceAuto")
                    : selected.source === "local"
                      ? t("resourceSourceLocal")
                      : selected.source === "builtin"
                        ? t("builtIn")
                        : selected.source}
                </dd>
              </div>
              <div>
                <dt>{t("scope")}</dt>
                <dd>{t(`resourceScope_${selected.scope}`)}</dd>
              </div>
              <div>
                <dt>{t("invocation")}</dt>
                <dd>
                  <code>{`/skill:${selected.name}`}</code>
                </dd>
              </div>
              <div>
                <dt>{t("modelInvocation")}</dt>
                <dd>
                  {t(
                    selected.disableModelInvocation
                      ? "explicitOnly"
                      : "availableToModel",
                  )}
                </dd>
              </div>
            </dl>
            <section className="settings-path-block">
              <FileText aria-hidden="true" />
              <div>
                <strong>{t("skillFile")}</strong>
                <code>{selected.filePath}</code>
              </div>
            </section>
            <div className="settings-resource-actions">
              <SetupAction
                isPending={setupPending}
                isBlocked={selected.canManage === false}
                onConfigure={onConfigure}
                label={t(
                  selected.disableModelInvocation
                    ? "enableSkillInvocation"
                    : "disableSkillInvocation",
                )}
                request={t("setupSkillInvocationRequest", {
                  path: selected.filePath,
                  disabled: !selected.disableModelInvocation,
                })}
              />
              <SetupAction
                isPending={setupPending}
                isBlocked={selected.canManage === false}
                onConfigure={onConfigure}
                label={t("updateResource")}
                request={t("setupSkillManageRequest", {
                  action: "update",
                  path: JSON.stringify(selected.filePath),
                  source: JSON.stringify(selected.source),
                  scope: selected.scope,
                })}
              />
              <SetupAction
                isPending={setupPending}
                isBlocked={selected.canManage === false}
                onConfigure={onConfigure}
                label={t("removeResource")}
                request={t("setupSkillManageRequest", {
                  action: "remove",
                  path: JSON.stringify(selected.filePath),
                  source: JSON.stringify(selected.source),
                  scope: selected.scope,
                })}
              />
            </div>
            {selected.canManage === false && (
              <p className="settings-resource-notice">
                {t("resourceTargetTruncated")}
              </p>
            )}
            {copyStatus === "failed" && (
              <p className="inspection-warning">{t("copyFailed")}</p>
            )}
          </>
        ) : (
          <div className="settings-empty-detail">
            <Sparkles aria-hidden="true" />
            <h2>
              {t(skills.length ? "noMatchingResources" : "skillsEmptyTitle")}
            </h2>
            <Button
              label={t("addSkill")}
              variant="secondary"
              size="sm"
              icon={<Plus aria-hidden="true" />}
              onClick={installation.open}
            />
          </div>
        )}
        {!adding && (
          <ResourceFooter
            catalog={catalog}
            pending={setupPending}
            onReload={onReload}
            kind="skills"
            onConfigure={onConfigure}
          >
            {manageable.length > 1 && (
              <>
                <SetupAction
                  isPending={setupPending}
                  isBlocked={bulkTooLarge}
                  onConfigure={onConfigure}
                  label={t("enableVisibleSkills", { count: manageable.length })}
                  request={t("setupSkillsBulkRequest", {
                    paths: bulkPaths,
                    disabled: false,
                  })}
                />
                <SetupAction
                  isPending={setupPending}
                  isBlocked={bulkTooLarge}
                  onConfigure={onConfigure}
                  label={t("disableVisibleSkills", {
                    count: manageable.length,
                  })}
                  request={t("setupSkillsBulkRequest", {
                    paths: bulkPaths,
                    disabled: true,
                  })}
                />
              </>
            )}
            {bulkTooLarge && (
              <p className="settings-resource-caption">
                {t("resourceBulkTooLarge")}
              </p>
            )}
          </ResourceFooter>
        )}
      </div>
    </section>
  );
}

export function SubagentsSettingsPanel({
  catalog,
  error,
  currentModel,
  models,
  activity,
  setupPending,
  setupBlocked = false,
  onConfigure,
  onRefresh,
}: {
  catalog: WebSettingsCatalog | null;
  error: string | null;
  currentModel?: WebModelSummary;
  models: WebModelSummary[];
  activity?: WebCapabilitySnapshot["subagents"];
  setupPending: boolean;
  setupBlocked?: boolean;
  onConfigure: (request: string) => Promise<boolean>;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  const [selectedRole, setSelectedRole] =
    useState<(typeof roles)[number]>("explorer");
  const assignment = catalog?.setup.subagents.roleModels[selectedRole];
  const [roleModel, setRoleModel] = useState("");
  const [concurrency, setConcurrency] = useState(1);
  useEffect(() => {
    const assignment = catalog?.setup.subagents.roleModels[selectedRole];
    setRoleModel(
      assignment ? `${assignment.provider}/${assignment.model}` : "",
    );
    setConcurrency(catalog?.setup.workflows.concurrency ?? 1);
  }, [selectedRole, catalog]);
  const active =
    activity?.items.filter((item) => item.status === "running").length ?? 0;
  const completed =
    activity?.items.filter((item) => item.status !== "running").length ?? 0;

  return (
    <section className="settings-content-page settings-subagents-panel">
      <header className="settings-page-heading">
        <div>
          <h1>{t("subagentsSettings")}</h1>
          <p>{t("subagentConfigurationIntro")}</p>
        </div>
        <SetupAction
          isPending={setupPending}
          isBlocked={setupBlocked}
          onConfigure={onConfigure}
          request={t("setupRequestSubagents")}
          label={t("configureRoles")}
        />
      </header>
      <SettingsLoadState
        catalog={catalog}
        error={error}
        onRefresh={onRefresh}
      />
      <div className="settings-control-group">
        <label className="settings-control-row" htmlFor="subagent-role">
          <span className="settings-control-copy">
            <strong>{t("builtInRoles")}</strong>
            <span>{t(`subagentRoleShort_${selectedRole}`)}</span>
          </span>
          <SettingsSelect
            id="subagent-role"
            name="subagentRole"
            label={t("builtInRoles")}
            value={selectedRole}
            onChange={(value) => {
              const role = roles.find((item) => item === value);
              if (role) setSelectedRole(role);
            }}
            options={roles.map((role) => ({
              value: role,
              label: t(`subagentRole_${role}`),
            }))}
          />
        </label>
      </div>
      <div className="settings-role-detail">
        {catalog && (
          <>
            <header className="settings-detail-heading">
              <div>
                <h2>{t(`subagentRole_${selectedRole}`)}</h2>
                <p>{t(`subagentRoleDescription_${selectedRole}`)}</p>
              </div>
            </header>
            <form
              className="settings-edit-form settings-role-form"
              onSubmit={(event) => {
                event.preventDefault();
                if (setupPending || setupBlocked) return;
                void onConfigure(
                  t("setupRoleFormRequest", {
                    role: selectedRole,
                    model: roleModel || t("inheritParentModel"),
                    concurrency,
                  }),
                );
              }}
            >
              <div className="settings-control-group">
                <label className="settings-control-row" htmlFor="role-model">
                  <span className="settings-control-copy">
                    <strong>{t("modelAssignment")}</strong>
                  </span>
                  <SettingsSelect
                    id="role-model"
                    name="roleModel"
                    label={t("modelAssignment")}
                    value={roleModel}
                    disabled={setupPending || setupBlocked}
                    onChange={setRoleModel}
                    menuWidth="min(380px, calc(100vw - 32px))"
                    options={[
                      { value: "", label: t("inheritParentModel") },
                      ...(roleModel &&
                      !models.some(
                        (model) =>
                          `${model.provider}/${model.id}` === roleModel,
                      )
                        ? [{ value: roleModel, label: roleModel }]
                        : []),
                      ...models.map((model) => ({
                        value: `${model.provider}/${model.id}`,
                        label: model.label,
                      })),
                    ]}
                  />
                </label>
                <div className="settings-control-row">
                  <span className="settings-control-copy">
                    <strong>{t("effectiveModel")}</strong>
                  </span>
                  <span className="settings-control-value">
                    {assignment
                      ? `${assignment.provider}/${assignment.model}`
                      : (currentModel?.label ?? t("unknownState"))}
                  </span>
                </div>
                <label className="settings-control-row">
                  <span className="settings-control-copy">
                    <strong>{t("workflowConcurrencyLabel")}</strong>
                  </span>
                  <input
                    name="concurrency"
                    type="number"
                    autoComplete="off"
                    min={1}
                    max={64}
                    required
                    value={concurrency}
                    disabled={setupPending || setupBlocked}
                    onChange={(event) =>
                      setConcurrency(Number(event.target.value))
                    }
                  />
                </label>
                <div className="settings-control-row">
                  <span className="settings-control-copy">
                    <strong>{t("workflowCallLimit")}</strong>
                  </span>
                  <span className="settings-control-value">
                    {catalog.setup.workflows.maxAgentCalls}
                  </span>
                </div>
              </div>
              <button type="submit" disabled={setupPending || setupBlocked}>
                {t("configureViaSetup")}
              </button>
              <small className="settings-resource-caption">
                {t("setupFormDetail")}
              </small>
            </form>
            <section className="settings-role-principles">
              <h2>{t("runtimeBoundaries")}</h2>
              <div className="settings-control-group">
                <div className="settings-control-row">
                  <KeyRound aria-hidden="true" />
                  <p>{t("subagentAuthorityNote")}</p>
                </div>
                <div className="settings-control-row">
                  <Cpu aria-hidden="true" />
                  <p>{t("subagentModelNote")}</p>
                </div>
              </div>
              <p className="settings-resource-caption">
                {t("subagentActiveCount", { count: active })} ·{" "}
                {t("subagentCompletedCount", { count: completed })}
              </p>
            </section>
          </>
        )}
      </div>
    </section>
  );
}

function pluginCount(plugin: WebSettingsPluginSummary) {
  return (
    plugin.extensions.length +
    plugin.skills.length +
    plugin.prompts.length +
    plugin.themes.length
  );
}

export function pluginState(plugin: WebSettingsPluginSummary, global = false) {
  if (plugin.enabled === false) return "disabled";
  if (plugin.configured && !plugin.installed) return "missing";
  if (plugin.diagnostics?.length) return "error";
  if (global) return plugin.installed ? "installedGlobal" : "discovered";
  if (pluginCount(plugin)) return "loaded";
  return plugin.installed ? "installed" : "notLoaded";
}

function resourceOriginLabel(
  origin: string,
  t: (key: string) => string,
  zh: boolean,
) {
  if (origin === "top-level" || origin === "topLevel") {
    return t("resourceOrigin_topLevel");
  }
  if (origin === "package") {
    return t("resourceOrigin_package");
  }
  const camelOrigin = origin.replace(/-([a-z])/g, (_, ch: string) =>
    ch.toUpperCase(),
  );
  const key = `resourceOrigin_${camelOrigin}`;
  const translated = t(key);
  if (translated !== key) return translated;
  return origin.replace(/-/g, " ") || (zh ? "未知来源" : "Unknown origin");
}

export function PluginsSettingsPanel({
  installation,
  catalog,
  global = false,
  error,
  loading,
  refreshing = false,
  selectedPackageId,
  query: controlledQuery,
  scope: controlledScope,
  onQueryChange,
  onScopeChange,
  onOpenPackage,
  onBack,
  onRefresh,
  setupPending,
  onConfigure,
  onReload,
}: {
  catalog: WebSettingsCatalog | null;
  error: string | null;
  loading?: boolean;
  refreshing?: boolean;
  global?: boolean;
  selectedPackageId?: string;
  query?: string;
  scope?: string;
  onQueryChange?: (query: string) => void;
  onScopeChange?: (scope: string) => void;
  onOpenPackage?: (packageId: string) => void;
  onBack?: () => void;
  onRefresh: () => void;
  setupPending: boolean;
  onConfigure: (request: string) => Promise<boolean>;
  onReload?: () => Promise<void>;
  installation: Installation;
}) {
  const { t } = useTranslation();
  const copy = useSettingsCopy();
  const isLoading = loading ?? (!catalog && !error);
  const plugins = catalog?.resources.plugins ?? [];
  const standaloneMode = selectedPackageId !== undefined;
  const [internalQuery, setInternalQuery] = useState("");
  const [internalScope, setInternalScope] = useState("all");
  const query = controlledQuery ?? internalQuery;
  const scope = controlledScope ?? internalScope;
  const setQuery = onQueryChange ?? setInternalQuery;
  const setScope = onScopeChange ?? setInternalScope;
  const adding = !!installation.draft;
  const filtered = useMemo(
    () =>
      plugins.filter(
        (plugin) =>
          (scope === "all" || plugin.scope === scope) &&
          `${plugin.name ?? ""} ${plugin.source}`
            .toLocaleLowerCase()
            .includes(query.trim().toLocaleLowerCase()),
      ),
    [plugins, query, scope],
  );
  const [selectedId, setSelectedId] = useState(selectedPackageId ?? "");
  const selected = standaloneMode
    ? plugins.find((plugin) => plugin.id === selectedPackageId)
    : (filtered.find((plugin) => plugin.id === selectedId) ?? filtered[0]);
  const manageable = filtered.filter(
    (plugin) => plugin.configured && plugin.canManage !== false,
  );
  const sourceLabel = (plugin: WebSettingsPluginSummary) =>
    plugin.name ??
    (plugin.source === "auto"
      ? t("resourceSourceAuto")
      : plugin.source === "builtin"
        ? t("builtIn")
        : resourceSourceLabel(plugin.source));
  const bulkPackages = JSON.stringify(
    manageable.map(({ source, scope, baseDir }) => ({
      source,
      scope,
      path: baseDir,
    })),
  );
  const bulkTooLarge = new TextEncoder().encode(bulkPackages).length > 12_000;

  useEffect(() => {
    if (selectedPackageId !== undefined) {
      setSelectedId(selectedPackageId);
      return;
    }
    if (plugins.length && !plugins.some((plugin) => plugin.id === selectedId)) {
      setSelectedId(plugins[0]!.id);
    }
  }, [plugins, selectedId, selectedPackageId]);

  return (
    <section
      className={`settings-content-page settings-managed-panel${standaloneMode ? " is-standalone-package" : ""}`}
    >
      <header className="settings-page-heading">
        <div>
          <h1>{t("pluginsSettings")}</h1>
          <p>{t("pluginsEmptyIntro")}</p>
        </div>
      </header>
      {!standaloneMode && (
        <aside className="settings-resource-sidebar">
          <ResourceToolbar
            kind="plugins"
            query={query}
            scope={scope}
            onQuery={setQuery}
            onScope={setScope}
            onAdd={installation.open}
          />
          <div className="settings-resource-list">
            {filtered.map((plugin) => (
              <button
                key={plugin.id}
                type="button"
                className="settings-resource-item"
                data-package-id={plugin.id}
                aria-current={plugin.id === selected?.id ? "page" : undefined}
                onClick={() => {
                  if (onOpenPackage) {
                    onOpenPackage(plugin.id);
                    return;
                  }
                  setSelectedId(plugin.id);
                  installation.cancel();
                }}
              >
                <Plug aria-hidden="true" />
                <span>
                  <strong>{sourceLabel(plugin)}</strong>
                  <small>
                    {t(`resourceScope_${plugin.scope}`)} ·{" "}
                    {t(`pluginState_${pluginState(plugin, global)}`)}
                  </small>
                </span>
              </button>
            ))}
            {isLoading && (
              <SettingsLoadState
                catalog={catalog}
                error={error}
                onRefresh={onRefresh}
              />
            )}
            {catalog && !filtered.length && (
              <p className="settings-resource-empty">
                {t(plugins.length ? "noMatchingResources" : "noPluginsFound")}
              </p>
            )}
          </div>
          <div className="settings-sidebar-footer">
            <span>
              {isLoading
                ? t("settingsCatalogLoading")
                : t("pluginCount", { count: plugins.length })}
            </span>
            <button
              type="button"
              aria-label={t("refreshStatus")}
              disabled={isLoading || refreshing}
              onClick={onRefresh}
            >
              <RefreshCw
                className={refreshing ? "settings-spin" : undefined}
                aria-hidden="true"
              />
            </button>
          </div>
        </aside>
      )}
      <div className="settings-resource-detail">
        <ResourceDiagnostics catalog={catalog} />
        {adding && !standaloneMode ? (
          <ResourceInstallForm
            kind="plugins"
            pending={setupPending}
            onConfigure={onConfigure}
            installation={installation}
          />
        ) : error ? (
          <SettingsLoadState
            catalog={catalog}
            error={error}
            onRefresh={onRefresh}
          />
        ) : isLoading ? (
          <SettingsLoadState
            catalog={catalog}
            error={error}
            onRefresh={onRefresh}
          />
        ) : selected ? (
          <>
            <header className="settings-detail-heading">
              <div>
                <h2>{sourceLabel(selected)}</h2>
                <code>{selected.source}</code>
              </div>
              <span
                className={`settings-status-badge ${["loaded", "installedGlobal", "discovered"].includes(pluginState(selected, global)) ? "healthy" : ""}`}
              >
                {t(`pluginState_${pluginState(selected, global)}`)}
              </span>
            </header>
            <dl className="settings-detail-metadata settings-detail-metadata-wide">
              <div>
                <dt>{t("scope")}</dt>
                <dd>{t(`resourceScope_${selected.scope}`)}</dd>
              </div>
              <div>
                <dt>{t("resourceOrigin")}</dt>
                <dd>{resourceOriginLabel(selected.origin, t, copy.zh)}</dd>
              </div>
              <div>
                <dt>{t("installedVersion")}</dt>
                <dd>{selected.installedVersion ?? t("notReported")}</dd>
              </div>
              <div>
                <dt>{t("configuredVersion")}</dt>
                <dd>
                  {selected.configuredVersion ?? t("resourceVersionUnpinned")}
                </dd>
              </div>
              <div>
                <dt>{t("resources")}</dt>
                <dd>{copy.pluginResourceSummary(selected)}</dd>
              </div>
              <div>
                <dt>{t("baseDirectory")}</dt>
                <dd title={selected.baseDir}>
                  {selected.baseDir ?? t("notReported")}
                </dd>
              </div>
            </dl>
            {[...new Set(selected.diagnostics)].map((diagnostic) => (
              <p
                key={diagnostic}
                className="settings-resource-notice"
                role="status"
              >
                {diagnostic}
              </p>
            ))}
            {selected.canManage === false && (
              <p className="settings-resource-notice">
                {t("resourceTargetTruncated")}
              </p>
            )}
            {selected.configured && selected.canManage !== false && (
              <div className="settings-resource-actions settings-resource-primary-actions">
                {(
                  [
                    selected.enabled === false ? "enable" : "disable",
                    "update",
                    "remove",
                  ] as const
                ).map((action) => (
                  <SetupAction
                    key={action}
                    isPending={setupPending}
                    onConfigure={onConfigure}
                    label={t(`pluginAction_${action}`)}
                    request={t("setupPluginOperationRequest", {
                      action,
                      source: JSON.stringify(selected.source),
                      path: JSON.stringify(selected.baseDir ?? null),
                      scope: selected.scope,
                    })}
                  />
                ))}
              </div>
            )}
            <p className="settings-resource-caption">
              {t("pluginLoadedResources", { count: pluginCount(selected) })}
            </p>
            <section className="settings-resource-groups">
              {selected.extensions.length > 0 && (
                <div>
                  <h2>{t("extensions")}</h2>
                  <ul>
                    {selected.extensions.map((extension) => (
                      <li key={extension.path}>
                        <div>
                          <strong>{extension.name}</strong>
                          <code>{extension.path}</code>
                        </div>
                        <span>
                          {t("extensionSurfaceCount", {
                            tools: extension.toolCount,
                            commands: extension.commandCount,
                          })}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {selected.skills.length > 0 && (
                <div>
                  <h2>{t("skillsSettings")}</h2>
                  <p>{selected.skills.join(" · ")}</p>
                </div>
              )}
              {selected.prompts.length > 0 && (
                <div>
                  <h2>{t("prompts")}</h2>
                  <p>{selected.prompts.join(" · ")}</p>
                </div>
              )}
              {selected.themes.length > 0 && (
                <div>
                  <h2>{t("themes")}</h2>
                  <p>{selected.themes.join(" · ")}</p>
                </div>
              )}
            </section>
          </>
        ) : standaloneMode ? (
          <div className="settings-empty-detail" role="status">
            <Plug aria-hidden="true" />
            <h2>{copy.pluginUnavailableTitle}</h2>
            <p className="settings-resource-caption">
              {copy.pluginUnavailableDescription}
            </p>
            <div className="settings-resource-actions">
              {onBack && (
                <Button
                  label={copy.pluginBackToOverview}
                  variant="secondary"
                  size="sm"
                  onClick={onBack}
                />
              )}
              <Button
                label={t("refreshStatus")}
                variant="secondary"
                size="sm"
                onClick={onRefresh}
              />
            </div>
          </div>
        ) : (
          <div className="settings-empty-detail">
            <Plug aria-hidden="true" />
            <h2>
              {t(plugins.length ? "noMatchingResources" : "pluginsEmptyTitle")}
            </h2>
            <Button
              label={t("addPlugin")}
              variant="secondary"
              size="sm"
              icon={<Plus aria-hidden="true" />}
              onClick={installation.open}
            />
          </div>
        )}
        {!adding && !standaloneMode && (
          <ResourceFooter
            catalog={catalog}
            pending={setupPending}
            onReload={onReload}
            kind="plugins"
            onConfigure={onConfigure}
          >
            {manageable.length > 1 && (
              <>
                <SetupAction
                  isPending={setupPending}
                  isBlocked={bulkTooLarge}
                  onConfigure={onConfigure}
                  label={t("enableVisiblePlugins", {
                    count: manageable.length,
                  })}
                  request={t("setupPluginsBulkRequest", {
                    packages: bulkPackages,
                    disabled: false,
                  })}
                />
                <SetupAction
                  isPending={setupPending}
                  isBlocked={bulkTooLarge}
                  onConfigure={onConfigure}
                  label={t("disableVisiblePlugins", {
                    count: manageable.length,
                  })}
                  request={t("setupPluginsBulkRequest", {
                    packages: bulkPackages,
                    disabled: true,
                  })}
                />
              </>
            )}
            {bulkTooLarge && (
              <p className="settings-resource-caption">
                {t("resourceBulkTooLarge")}
              </p>
            )}
          </ResourceFooter>
        )}
      </div>
    </section>
  );
}
