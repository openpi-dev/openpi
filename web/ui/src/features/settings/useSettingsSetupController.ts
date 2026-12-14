import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  WebModelSummary,
  WebSettingsPreferencesPatch,
  WebSnapshot,
} from "../../../../protocol/types.ts";
import { WebClient } from "../../protocol/client.ts";
import { useSettingsCatalog } from "./useSettingsCatalog.ts";

export function useSettingsSetupController<Section extends string>({
  sessionId,
  currentModel,
  preferences,
  activeSection,
  setupBusy,
  plan,
  planSelectionPending,
  setupOutcome,
  onConfigureOpenPi,
  onPreferencesChanged,
  suppressInitialOutcomeSections = [],
}: {
  sessionId: string;
  currentModel?: WebModelSummary;
  preferences?: WebSnapshot["preferences"];
  activeSection: Section;
  setupBusy: boolean;
  plan?: WebSnapshot["runtime"]["plan"];
  planSelectionPending: boolean;
  setupOutcome?: WebSnapshot["runtime"]["setup"];
  onConfigureOpenPi: (request: string) => Promise<boolean>;
  onPreferencesChanged: () => Promise<boolean>;
  suppressInitialOutcomeSections?: readonly Section[];
}) {
  const { t } = useTranslation();
  const [setupPending, setSetupPending] = useState(false);
  const [setupSubmitted, setSetupSubmitted] = useState(false);
  const [setupSection, setSetupSection] = useState<Section>(activeSection);
  const setupRefreshPending = useRef(false);
  const setupObservedBusy = useRef(false);
  const setupRefreshTimer = useRef(0);
  const [preferencePending, setPreferencePending] = useState(false);
  const preferenceInFlight = useRef(false);
  const [preferencesSaved, setPreferencesSaved] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);
  const setupBaseline = useRef<string | undefined>(undefined);

  const planBlocked = plan !== undefined && plan !== "inactive";
  const setupDisabled =
    setupPending || setupBusy || planBlocked || planSelectionPending;
  const suppressInitial =
    suppressInitialOutcomeSections.includes(activeSection);
  const currentOutcome =
    (setupSubmitted && setupSection !== activeSection) ||
    (!setupSubmitted && suppressInitial)
      ? undefined
      : !setupSubmitted || setupOutcome?.requestId !== setupBaseline.current
        ? setupOutcome
        : undefined;

  const {
    catalog,
    error: catalogError,
    loading: catalogLoading,
    refreshing: catalogRefreshing,
    refresh,
    updateSetup,
  } = useSettingsCatalog(
    sessionId,
    currentModel ? `${currentModel.provider}/${currentModel.id}` : "",
    JSON.stringify(preferences),
  );

  const setupNeedsAttention =
    currentOutcome !== undefined &&
    ["failed", "cancelled", "unconfirmed"].includes(currentOutcome.status);

  useEffect(() => {
    if (!setupSubmitted) return;
    if (
      currentOutcome &&
      currentOutcome.status !== "pending" &&
      setupRefreshPending.current
    ) {
      setupRefreshPending.current = false;
      setupObservedBusy.current = false;
      window.clearTimeout(setupRefreshTimer.current);
      void refresh();
      void onPreferencesChanged();
      return;
    }
    if (setupBusy) {
      setupObservedBusy.current = true;
      return;
    }
    if (!setupObservedBusy.current || !setupRefreshPending.current) return;
    setupRefreshPending.current = false;
    setupObservedBusy.current = false;
    window.clearTimeout(setupRefreshTimer.current);
    void refresh();
    void onPreferencesChanged();
  }, [
    onPreferencesChanged,
    refresh,
    setupBusy,
    setupSubmitted,
    currentOutcome,
  ]);

  useEffect(() => () => window.clearTimeout(setupRefreshTimer.current), []);

  const configureOpenPi = async (request: string) => {
    setPreferencesSaved(false);
    if (setupDisabled) return false;
    setupBaseline.current = setupOutcome?.requestId;
    setSetupSection(activeSection);
    setSetupPending(true);
    setSetupSubmitted(false);
    setupRefreshPending.current = false;
    setupObservedBusy.current = false;
    window.clearTimeout(setupRefreshTimer.current);
    setSetupError(null);
    try {
      const accepted = await onConfigureOpenPi(request);
      if (!accepted) {
        setSetupError(t("setupRequestFailed"));
      } else {
        setSetupSubmitted(true);
        setupRefreshPending.current = true;
        setupRefreshTimer.current = window.setTimeout(() => {
          if (!setupRefreshPending.current || setupObservedBusy.current) return;
          setupRefreshPending.current = false;
          setupObservedBusy.current = false;
          refresh();
          void onPreferencesChanged();
        }, 2_000);
      }
      return accepted;
    } catch (reason) {
      setSetupPending(false);
      setSetupError(
        reason instanceof Error ? reason.message : t("setupRequestFailed"),
      );
      return false;
    } finally {
      setSetupPending(false);
    }
  };

  const reloadResources = async () => {
    if (setupDisabled || !catalog?.sessionPath)
      throw new Error(t("resourceReloadFailed"));
    setSetupPending(true);
    try {
      await new WebClient().reloadSettingsResources(
        sessionId,
        catalog.sessionPath,
      );
      refresh();
      void onPreferencesChanged();
    } finally {
      setSetupPending(false);
    }
  };

  const updateWebPreferences = async (patch: WebSettingsPreferencesPatch) => {
    if (
      preferenceInFlight.current ||
      !catalog ||
      catalogError ||
      catalog.setupWritable === false ||
      catalog.resources.diagnostics.settingsErrors
    )
      return false;
    preferenceInFlight.current = true;
    setPreferencePending(true);
    setPreferencesSaved(false);
    setSetupError(null);
    try {
      const result = await new WebClient().savePreferences(patch);
      updateSetup(result.setup);
      setPreferencesSaved(true);
      void onPreferencesChanged();
      return true;
    } catch {
      setSetupError(t("settingsPreferencesSaveFailed"));
      return false;
    } finally {
      preferenceInFlight.current = false;
      setPreferencePending(false);
    }
  };

  return {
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
  };
}
