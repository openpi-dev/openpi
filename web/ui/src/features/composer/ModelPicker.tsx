import {
  ComplexSelector,
  type ComplexSelectorHandle,
} from "@astryxdesign/core/ComplexSelector";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  RotateCcw,
  Search,
  Settings2,
  X,
} from "lucide-react";
import { Fragment, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  WebModelSummary,
  WebSnapshot,
} from "../../../../protocol/types.ts";
import { isControlledSession } from "../../lib/session-control.ts";
import type {
  ModelSearchState,
  WebStoreActions,
} from "../../store/web-store.ts";
import { ProviderIcon } from "../settings/ProviderIcon.tsx";
import { modelIdentity } from "./model-identity.ts";
import {
  formatThinkingLevel,
  getVisibleThinkingLevels,
  ThinkingPicker,
} from "./ThinkingPicker.tsx";

interface ModelPickerProps {
  openRequest?: number;
  snapshot: WebSnapshot | null;
  currentModel?: WebModelSummary;
  draftModel?: WebModelSummary | null;
  modelSearch: ModelSearchState;
  modelSelectionPending: boolean;
  promptAdmissionPending: boolean;
  sessionSwitching: boolean;
  liveRunning: boolean;
  workspaceDraft: boolean;
  thinkingPendingLevel?: string | null;
  thinkingNeedsSession?: boolean;
  thinkingDisabledReason?: string | null;
  onOpenProviders?: () => void;
  actions: WebStoreActions;
}

type PickerPane = "root" | "models" | "thinking";

const MODEL_SEARCH_DEBOUNCE_MS = 250;

export function ModelPicker(props: ModelPickerProps) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.resolvedLanguage ?? i18n.language ?? "en")
    .toLowerCase()
    .startsWith("zh");
  const effortTitle = isZh ? "推理等级" : t("thinkingLevel");
  const [query, setQuery] = useState("");
  const [view, setView] = useState<PickerPane | null>(null);
  const [open, setOpen] = useState(false);
  const shownSearch = useRef(props.modelSearch);
  useEffect(() => {
    if (open) shownSearch.current = props.modelSearch;
  }, [open, props.modelSearch]);
  const modelSearch = open ? props.modelSearch : shownSearch.current;
  const preparation = useRef<ReturnType<
    WebStoreActions["prepareSession"]
  > | null>(null);
  const outsideFocus = useRef<HTMLElement | null>(null);
  const returningFrom = useRef<"models" | "thinking" | null>(null);
  const selector = useRef<ComplexSelectorHandle>(null);
  const input = useRef<HTMLInputElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const rootModelCell = useRef<HTMLButtonElement>(null);
  const rootThinkingCell = useRef<HTMLButtonElement>(null);
  const optionsId = useId();
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const selected = props.draftModel ?? props.currentModel;
  const thinking =
    props.thinkingDisabledReason === "thinkingInactiveHint"
      ? undefined
      : props.snapshot?.thinking;
  const supportsThinking = thinking?.supported === true;
  const level = props.thinkingPendingLevel ?? thinking?.level ?? "off";
  const visibleThinkingLevels = getVisibleThinkingLevels(
    props.snapshot,
    props.thinkingPendingLevel ?? null,
  );
  // Before the first Session, Pi may only advertise a placeholder "off".
  // Resolve native capabilities when the user actually opens this submenu.
  const hasRootMenu =
    supportsThinking ||
    Boolean(props.thinkingNeedsSession && selected && thinking);
  const activePane: PickerPane = view ?? (hasRootMenu ? "root" : "models");
  const snapshotModels = props.snapshot?.models ?? [];
  const canSearch = (props.snapshot?.truncation.modelsOmitted ?? 0) > 0;
  const hasCatalog = snapshotModels.length > 0 || canSearch;
  const totalModels =
    snapshotModels.length + (props.snapshot?.truncation.modelsOmitted ?? 0);
  const showSearch = hasCatalog && (totalModels > 4 || canSearch);
  const normalizedQuery = showSearch ? query.trim() : "";
  useEffect(() => {
    if (!showSearch && query) {
      setQuery("");
      props.actions.clearModelSearch();
    }
  }, [showSearch, query, props.actions]);
  const searchMatchesQuery = modelSearch.query === normalizedQuery;
  const searchPending =
    canSearch &&
    Boolean(normalizedQuery) &&
    (!searchMatchesQuery || modelSearch.status === "loading");
  const matchingModels = normalizedQuery
    ? canSearch
      ? searchMatchesQuery
        ? modelSearch.models
        : []
      : snapshotModels.filter((model) =>
          [model.provider, model.id, model.name, model.label].some((value) =>
            value
              .toLocaleLowerCase()
              .includes(normalizedQuery.toLocaleLowerCase()),
          ),
        )
    : snapshotModels;
  const groups = new Map<string, WebModelSummary[]>();
  for (const model of matchingModels) {
    const group = groups.get(model.provider);
    if (group) group.push(model);
    else groups.set(model.provider, [model]);
  }
  const models = [...groups.values()].flat();
  const selectedModelOptionIndex = useRef(-1);
  selectedModelOptionIndex.current = models.findIndex(
    (m) => m.provider === selected?.provider && m.id === selected?.id,
  );
  const searchModels = props.actions.searchModels;
  const searchQuery = props.modelSearch.query;
  const searchStatus = props.modelSearch.status;

  useEffect(() => {
    if (
      !open ||
      activePane !== "models" ||
      !canSearch ||
      !normalizedQuery ||
      (searchQuery === normalizedQuery && searchStatus !== "idle")
    )
      return;
    const timer = window.setTimeout(() => {
      void searchModels(normalizedQuery);
    }, MODEL_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [
    open,
    activePane,
    canSearch,
    normalizedQuery,
    searchModels,
    searchQuery,
    searchStatus,
  ]);

  const select = (model: WebModelSummary, close: () => void) => {
    void props.actions.selectModel(`${model.provider}/${model.id}`);
    close();
  };

  const backToRoot = (from: "models" | "thinking") => () => {
    returningFrom.current = from;
    setView("root");
  };

  const triggerLabel = selected
    ? modelIdentity(selected)
    : t(
        !props.snapshot
          ? "loadingModels"
          : hasCatalog
            ? "selectModel"
            : "configureModels",
      );
  const disabled =
    !props.snapshot ||
    props.sessionSwitching ||
    props.modelSelectionPending ||
    props.promptAdmissionPending ||
    (!props.workspaceDraft &&
      Boolean(props.snapshot?.selectedSession) &&
      !isControlledSession(props.snapshot)) ||
    props.liveRunning;

  useEffect(() => {
    if (!open) {
      preparation.current = null;
      return;
    }
    if (
      props.thinkingNeedsSession &&
      activePane === "thinking" &&
      !preparation.current
    ) {
      const pending = props.actions.prepareSession();
      preparation.current = pending;
      void pending.then((target) => {
        if (preparation.current === pending && !target) {
          preparation.current = null;
          selector.current?.close();
        }
      });
    }
  }, [open, activePane, props.thinkingNeedsSession, props.actions]);

  useEffect(() => {
    if (!open || (props.thinkingNeedsSession && activePane === "thinking"))
      return;
    const frame = requestAnimationFrame(() => {
      if (activePane === "root") {
        const target =
          returningFrom.current === "thinking"
            ? rootThinkingCell.current
            : rootModelCell.current;
        returningFrom.current = null;
        target?.focus();
      } else if (activePane === "models") {
        if (showSearch) {
          input.current?.focus();
        } else {
          const selectedIndex = selectedModelOptionIndex.current;
          const selectedButton =
            selectedIndex >= 0 ? optionRefs.current[selectedIndex] : null;
          const target =
            (selectedButton && !selectedButton.disabled
              ? selectedButton
              : null) ??
            optionRefs.current.find(
              (button) => button !== null && !button.disabled,
            ) ??
            settingsButton.current;
          target?.focus();
        }
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [open, activePane, showSearch, props.thinkingNeedsSession]);

  useEffect(() => {
    if (!open) return;
    const rememberOutsideClick = (event: PointerEvent) => {
      const target = event.target;
      outsideFocus.current =
        target instanceof Element &&
        !target.closest(".astryx-complex-selector-popup, .model-picker")
          ? target.closest<HTMLElement>(
              "button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex], [contenteditable='true']",
            )
          : null;
    };
    document.addEventListener("pointerdown", rememberOutsideClick, true);
    return () =>
      document.removeEventListener("pointerdown", rememberOutsideClick, true);
  }, [open]);

  const owner = JSON.stringify([
    props.snapshot?.currentSessionId,
    props.snapshot?.currentSessionPath,
    selected?.provider,
    selected?.id,
  ]);
  const previousOwner = useRef(owner);
  useEffect(() => {
    if (previousOwner.current !== owner && !preparation.current) {
      setView(null);
      if (activePane === "thinking") selector.current?.close();
    }
    previousOwner.current = owner;
    if (!props.thinkingNeedsSession) preparation.current = null;
  }, [owner, activePane, props.thinkingNeedsSession]);

  useEffect(() => {
    if (disabled && !preparation.current) selector.current?.close();
  }, [disabled]);
  const consumedOpenRequest = useRef(props.openRequest);
  useEffect(() => {
    if (props.openRequest === consumedOpenRequest.current) return;
    consumedOpenRequest.current = props.openRequest;
    if (props.openRequest && !disabled) {
      setView("models");
      selector.current?.open();
    }
  }, [props.openRequest, disabled]);

  const handleRootKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    targetPane: "models" | "thinking",
    close: () => void,
  ) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      setView(targetPane);
      return;
    }
    const cells = [rootModelCell.current, rootThinkingCell.current].filter(
      (cell): cell is HTMLButtonElement => cell !== null && !cell.disabled,
    );
    if (cells.length === 0) return;
    const index = cells.indexOf(event.currentTarget);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      cells[(index + delta + cells.length) % cells.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      cells[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      cells[cells.length - 1]?.focus();
    }
  };

  const findEnabledOptionIndex = (
    startIndex: number,
    delta: 1 | -1,
    wrap = true,
  ): number | null => {
    const count = models.length;
    if (count === 0) return null;
    for (let step = 0; step < count; step++) {
      const candidate = startIndex + delta * step;
      if (!wrap && (candidate < 0 || candidate >= count)) return null;
      const idx = ((candidate % count) + count) % count;
      const button = optionRefs.current[idx];
      if (button && !button.disabled) return idx;
    }
    return null;
  };

  return (
    <ComplexSelector
      className={`model-selector model-picker${open ? " is-open" : ""}`}
      label={
        supportsThinking
          ? `${triggerLabel}, ${effortTitle}: ${level}`
          : triggerLabel
      }
      isLabelHidden
      value={selected ? `${selected.provider}/${selected.id}` : ""}
      triggerLabel={
        <span className="model-thinking-label" title={triggerLabel}>
          {selected && (
            <ProviderIcon
              id={selected.provider}
              modelId={selected.id}
              modelName={selected.name}
            />
          )}
          <span className="model-picker-label">
            {selected?.name || selected?.id || triggerLabel}
          </span>
          {supportsThinking && (
            <span className="model-picker-thinking">
              {formatThinkingLevel(level, t("unknownState"))}
            </span>
          )}
        </span>
      }
      variant="ghost"
      size="sm"
      placement="above"
      alignment="end"
      isDisabled={disabled}
      isLoading={props.modelSelectionPending}
      handleRef={selector}
      onOpenChange={(nextOpen: boolean) => {
        setOpen(nextOpen);
        if (nextOpen) {
          setQuery("");
        } else {
          setView(null);
          returningFrom.current = null;
          props.actions.clearModelSearch();
          // ComplexSelector restores its trigger first; preserve an explicit
          // outside click so the user can immediately continue composing.
          if (outsideFocus.current?.isConnected)
            outsideFocus.current.focus({ preventScroll: true });
          outsideFocus.current = null;
        }
      }}
    >
      {(
        _value: string,
        _onChange: (value: string) => void,
        close: () => void,
      ) =>
        props.thinkingNeedsSession && activePane === "thinking" ? (
          <p className="thinking-preparing" role="status">
            {t("switchingSession")}
          </p>
        ) : activePane === "root" ? (
          <div
            className="model-picker-root"
            role="menu"
            aria-label={t("selectModel")}
          >
            <button
              ref={rootModelCell}
              type="button"
              role="menuitem"
              className="model-picker-cell"
              onClick={() => setView("models")}
              onKeyDown={(event) => handleRootKeyDown(event, "models", close)}
            >
              <span className="model-picker-cell-label">
                {t("composerModel")}
              </span>
              <span className="model-picker-cell-value">
                {selected?.name || selected?.id || triggerLabel}
              </span>
              <ChevronRight
                className="model-picker-cell-chevron"
                aria-hidden="true"
              />
            </button>
            {hasRootMenu && (
              <button
                ref={rootThinkingCell}
                type="button"
                role="menuitem"
                className="model-picker-cell"
                onClick={() => setView("thinking")}
                onKeyDown={(event) =>
                  handleRootKeyDown(event, "thinking", close)
                }
              >
                <span className="model-picker-cell-label">{effortTitle}</span>
                {supportsThinking && (
                  <span className="model-picker-cell-value">
                    {formatThinkingLevel(level, t("unknownState"))}
                  </span>
                )}
                <ChevronRight
                  className="model-picker-cell-chevron"
                  aria-hidden="true"
                />
              </button>
            )}
            {thinking && !visibleThinkingLevels.includes(thinking.level) && (
              <p className="thinking-control-notice" role="status">
                {t("thinkingLevelMismatch")}
              </p>
            )}
          </div>
        ) : activePane === "thinking" ? (
          <ThinkingPicker
            key={JSON.stringify([owner, open])}
            active={open}
            snapshot={props.snapshot}
            pending={props.thinkingPendingLevel ?? null}
            disabled={disabled || !!props.thinkingDisabledReason}
            actions={props.actions}
            onBack={hasRootMenu ? backToRoot("thinking") : undefined}
            onClose={close}
          />
        ) : (
          <div
            className={`model-search-panel ${canSearch ? "searchable" : ""}`}
          >
            {hasRootMenu && (
              <button
                ref={backButton}
                type="button"
                className="model-thinking-back"
                onClick={backToRoot("models")}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229)
                    return;
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    backToRoot("models")();
                  } else if (event.key === "ArrowDown") {
                    event.preventDefault();
                    event.stopPropagation();
                    if (showSearch) input.current?.focus();
                    else {
                      const nextIndex = findEnabledOptionIndex(0, 1, false);
                      if (nextIndex !== null) {
                        optionRefs.current[nextIndex]?.focus();
                      }
                    }
                  } else if (event.key === "ArrowUp") {
                    event.preventDefault();
                    event.stopPropagation();
                    const lastIndex = findEnabledOptionIndex(
                      models.length - 1,
                      -1,
                      false,
                    );
                    if (lastIndex !== null) {
                      optionRefs.current[lastIndex]?.focus();
                    }
                  }
                }}
              >
                <ArrowLeft aria-hidden="true" />
                <span>{t("composerModel")}</span>
              </button>
            )}
            {canSearch && (
              <p className="model-search-truncation" role="status">
                {t("modelsTruncated", {
                  shown: snapshotModels.length,
                  omitted: props.snapshot?.truncation.modelsOmitted ?? 0,
                })}
              </p>
            )}
            {props.snapshot && !hasCatalog && (
              <p className="model-search-status" role="status">
                {t("noModels")}
              </p>
            )}
            {showSearch && (
              <label className="model-search-input">
                <Search aria-hidden="true" />
                <span className="sr-only">{t("searchModels")}</span>
                <input
                  ref={input}
                  name="model-search"
                  autoComplete="off"
                  spellCheck={false}
                  aria-controls={optionsId}
                  value={query}
                  placeholder={t("searchModelsPlaceholder")}
                  onChange={(event) => {
                    const next = event.currentTarget.value;
                    setQuery(next);
                    if (!next.trim()) props.actions.clearModelSearch();
                  }}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229)
                      return;
                    if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      if (hasRootMenu) backToRoot("models")();
                      else close();
                    } else if (event.key === "ArrowDown" && models.length) {
                      event.preventDefault();
                      event.stopPropagation();
                      const firstIndex = findEnabledOptionIndex(0, 1, false);
                      if (firstIndex !== null) {
                        optionRefs.current[firstIndex]?.focus();
                      }
                    } else if (event.key === "ArrowUp" && models.length) {
                      event.preventDefault();
                      event.stopPropagation();
                      const lastIndex = findEnabledOptionIndex(
                        models.length - 1,
                        -1,
                        false,
                      );
                      if (lastIndex !== null) {
                        optionRefs.current[lastIndex]?.focus();
                      }
                    }
                  }}
                />
                {query !== "" && (
                  <button
                    type="button"
                    className="model-search-clear"
                    aria-label={t("closeSearch")}
                    onClick={() => {
                      setQuery("");
                      props.actions.clearModelSearch();
                      input.current?.focus();
                    }}
                  >
                    <X aria-hidden="true" />
                  </button>
                )}
              </label>
            )}
            {searchPending && (
              <p className="model-search-status" role="status">
                {t("searchingModels")}
              </p>
            )}
            {canSearch &&
              normalizedQuery &&
              searchMatchesQuery &&
              modelSearch.status === "error" && (
                <div
                  className="model-search-status model-search-error"
                  role="alert"
                >
                  <span>{modelSearch.error ?? t("modelSearchFailed")}</span>
                  <Tooltip content={t("retryModelSearch")} placement="above">
                    <button
                      type="button"
                      className="model-search-retry"
                      aria-label={t("retryModelSearch")}
                      onClick={() => void searchModels(normalizedQuery)}
                    >
                      <RotateCcw aria-hidden="true" />
                    </button>
                  </Tooltip>
                </div>
              )}
            {hasCatalog &&
              normalizedQuery &&
              (!canSearch ||
                (searchMatchesQuery && modelSearch.status === "ready")) &&
              models.length === 0 && (
                <p className="model-search-status" role="status">
                  {t("noMatchingModels")}
                </p>
              )}
            {canSearch &&
              normalizedQuery &&
              searchMatchesQuery &&
              modelSearch.status === "ready" &&
              modelSearch.matchesOmitted > 0 && (
                <p className="model-search-status" role="status">
                  {t("modelSearchTruncated", {
                    omitted: modelSearch.matchesOmitted,
                  })}
                </p>
              )}
            {hasCatalog && (
              <div
                className="model-search-options"
                id={optionsId}
                role="listbox"
                aria-label={t("selectModel")}
                aria-busy={searchPending}
              >
                {models.map((model, index) => {
                  const isSelected =
                    selected?.provider === model.provider &&
                    selected.id === model.id;
                  return (
                    <Fragment key={`${model.provider}/${model.id}`}>
                      {(index === 0 ||
                        models[index - 1]?.provider !== model.provider) && (
                        <div
                          className="model-provider-heading"
                          aria-hidden="true"
                        >
                          {model.provider}
                        </div>
                      )}
                      <button
                        className="model-search-option"
                        type="button"
                        disabled={props.thinkingPendingLevel != null}
                        role="option"
                        aria-selected={isSelected}
                        aria-label={modelIdentity(model)}
                        title={modelIdentity(model)}
                        ref={(element) => {
                          optionRefs.current[index] = element;
                        }}
                        onClick={() => select(model, close)}
                        onKeyDownCapture={(event) => {
                          if (
                            event.nativeEvent.isComposing ||
                            event.keyCode === 229
                          )
                            return;
                          if (event.key === "Escape") {
                            event.preventDefault();
                            event.stopPropagation();
                            if (hasRootMenu) backToRoot("models")();
                            else close();
                            return;
                          }
                          if (event.key === "Home") {
                            event.preventDefault();
                            event.stopPropagation();
                            const firstIndex = findEnabledOptionIndex(
                              0,
                              1,
                              false,
                            );
                            if (firstIndex !== null) {
                              optionRefs.current[firstIndex]?.focus();
                            }
                            return;
                          }
                          if (event.key === "End") {
                            event.preventDefault();
                            event.stopPropagation();
                            const lastIndex = findEnabledOptionIndex(
                              models.length - 1,
                              -1,
                              false,
                            );
                            if (lastIndex !== null) {
                              optionRefs.current[lastIndex]?.focus();
                            }
                            return;
                          }
                          if (event.key === "ArrowUp") {
                            event.preventDefault();
                            event.stopPropagation();
                            const prevIndex = findEnabledOptionIndex(
                              index - 1,
                              -1,
                              false,
                            );
                            if (prevIndex !== null) {
                              optionRefs.current[prevIndex]?.focus();
                            } else if (showSearch) {
                              input.current?.focus();
                            } else if (hasRootMenu) {
                              backButton.current?.focus();
                            } else {
                              const wrapped = findEnabledOptionIndex(
                                models.length - 1,
                                -1,
                                false,
                              );
                              if (wrapped !== null) {
                                optionRefs.current[wrapped]?.focus();
                              }
                            }
                            return;
                          }
                          if (event.key === "ArrowDown") {
                            event.preventDefault();
                            event.stopPropagation();
                            const nextIndex = findEnabledOptionIndex(
                              index + 1,
                              1,
                              false,
                            );
                            if (nextIndex !== null) {
                              optionRefs.current[nextIndex]?.focus();
                            } else if (showSearch) {
                              input.current?.focus();
                            } else {
                              const wrapped = findEnabledOptionIndex(
                                0,
                                1,
                                false,
                              );
                              if (wrapped !== null) {
                                optionRefs.current[wrapped]?.focus();
                              }
                            }
                          }
                        }}
                      >
                        <span className="model-option-icon" aria-hidden="true">
                          <ProviderIcon
                            id={model.provider}
                            modelId={model.id}
                            modelName={model.name}
                          />
                        </span>
                        <span className="model-menu-item-text">
                          <span className="model-menu-item-label">
                            {model.name || model.id}
                          </span>
                          {model.name && model.name !== model.id && (
                            <span className="model-menu-item-sub">
                              {model.id}
                            </span>
                          )}
                        </span>
                        {isSelected && (
                          <span
                            className="model-option-check"
                            aria-hidden="true"
                          >
                            <Check strokeWidth={2} />
                          </span>
                        )}
                      </button>
                    </Fragment>
                  );
                })}
              </div>
            )}
            {props.onOpenProviders && (
              <>
                {selected &&
                  thinking &&
                  !supportsThinking &&
                  !props.thinkingNeedsSession && (
                    <p className="model-search-status">
                      {t("modelThinkingNotEnabled")}
                    </p>
                  )}
                <button
                  ref={settingsButton}
                  className="model-settings-command"
                  type="button"
                  onClick={() => {
                    close();
                    props.onOpenProviders?.();
                  }}
                >
                  <Settings2 aria-hidden="true" />
                  <span>{t("openModelSettings")}</span>
                  <ChevronRight
                    className="model-settings-chevron"
                    aria-hidden="true"
                  />
                </button>
              </>
            )}
          </div>
        )
      }
    </ComplexSelector>
  );
}
