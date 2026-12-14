import { ArrowLeft, Check, LoaderCircle } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { WebSnapshot } from "../../../../protocol/types.ts";
import type { WebStoreActions } from "../../store/web-store.ts";

export function formatThinkingLevel(level: string, fallback: string) {
  return level ? level[0]!.toUpperCase() + level.slice(1) : fallback;
}

export function getVisibleThinkingLevels(
  snapshot: WebSnapshot | null,
  pending: string | null,
) {
  const thinking = snapshot?.thinking;
  const shown = pending ?? thinking?.level ?? "";
  const hidden = snapshot?.preferences.hiddenThinkingLevels ?? [];
  return (thinking?.available ?? []).filter(
    (level) =>
      !hidden.some((item) => item === level) ||
      level === shown ||
      level === thinking?.level,
  );
}

export function ThinkingPicker({
  snapshot,
  pending,
  disabled,
  actions,
  onBack,
  onClose,
  active = true,
}: {
  active?: boolean;
  snapshot: WebSnapshot | null;
  pending: string | null;
  disabled: boolean;
  actions: WebStoreActions;
  onBack?: () => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.resolvedLanguage ?? i18n.language ?? "en")
    .toLowerCase()
    .startsWith("zh");
  const effortTitle = isZh ? "推理等级" : t("thinkingLevel");
  const thinking = snapshot?.thinking;
  const shown = pending ?? thinking?.level ?? "";
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const rawLevels = getVisibleThinkingLevels(snapshot, pending);
  const levelsKey = rawLevels.join("\0");
  const levels = useMemo(
    () => (levelsKey ? levelsKey.split("\0") : []),
    [levelsKey],
  );
  const backRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const label = (level: string) =>
    formatThinkingLevel(level, t("unknownState"));

  useEffect(() => {
    if (!active) return;
    const frame = requestAnimationFrame(() => {
      const checkedIndex = levels.indexOf(shownRef.current);
      const checkedButton =
        checkedIndex >= 0 ? optionRefs.current[checkedIndex] : null;
      const target =
        (checkedButton && !checkedButton.disabled ? checkedButton : null) ??
        optionRefs.current.find(
          (button) => button !== null && !button.disabled,
        ) ??
        backRef.current;
      target?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [active, levels]);

  const moveFocus = (
    current: HTMLElement,
    direction: 1 | -1 | "first" | "last",
  ) => {
    const items = [
      ...(backRef.current ? [backRef.current] : []),
      ...optionRefs.current.filter(
        (button): button is HTMLButtonElement =>
          button !== null && !button.disabled,
      ),
    ];
    if (items.length === 0) return;
    if (direction === "first") {
      items[0]?.focus();
      return;
    }
    if (direction === "last") {
      items[items.length - 1]?.focus();
      return;
    }
    const index = items.indexOf(current as HTMLButtonElement);
    const next =
      index === -1
        ? direction > 0
          ? 0
          : items.length - 1
        : (index + direction + items.length) % items.length;
    items[next]?.focus();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (onBack) onBack();
      else onClose();
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) {
        if (onBack) onBack();
        else onClose();
      } else {
        event.currentTarget.click();
      }
      return;
    }
    if (event.key === "ArrowLeft" && onBack) {
      event.preventDefault();
      event.stopPropagation();
      onBack();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      moveFocus(event.currentTarget, 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      moveFocus(event.currentTarget, -1);
    } else if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      moveFocus(event.currentTarget, "first");
    } else if (event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      moveFocus(event.currentTarget, "last");
    }
  };

  return (
    <div className="thinking-menu">
      {onBack && (
        <button
          ref={backRef}
          type="button"
          className="model-thinking-back"
          onClick={onBack}
          onKeyDown={handleKeyDown}
        >
          <ArrowLeft aria-hidden="true" />
          <span>{effortTitle}</span>
        </button>
      )}
      <div className="thinking-options" role="menu" aria-label={effortTitle}>
        {levels.length === 0 ? (
          <p className="model-search-status" role="status">
            {t("thinkingUnsupported")}
          </p>
        ) : (
          levels.map((level, index) => {
            const isSelected = shown === level;
            const isPending = pending === level;
            return (
              <button
                key={level}
                ref={(element) => {
                  optionRefs.current[index] = element;
                }}
                type="button"
                role="menuitemradio"
                aria-checked={isSelected}
                className={`thinking-option${isSelected ? " is-selected" : ""}`}
                disabled={disabled || !thinking?.supported}
                onClick={() => {
                  if (disabled || !thinking?.supported) return;
                  if (level !== shown) {
                    void actions.selectThinking(level);
                  }
                  onClose();
                }}
                onKeyDown={handleKeyDown}
              >
                <span className="thinking-option-label">{label(level)}</span>
                <span className="model-option-check" aria-hidden="true">
                  {isPending ? (
                    <LoaderCircle className="model-option-spinner" />
                  ) : isSelected ? (
                    <Check strokeWidth={2} />
                  ) : null}
                </span>
              </button>
            );
          })
        )}
      </div>
      {thinking && !levels.includes(thinking.level) && (
        <p className="thinking-control-notice" role="status">
          {t("thinkingLevelMismatch")}
        </p>
      )}
    </div>
  );
}
