import { useLayoutEffect, useRef } from "react";

const gap = 4;
const maxHeight = 400;
const topMargin = 84;
const bottomMargin = 16;

export function useSuggestionMenu<T extends HTMLElement>(
  open: boolean,
  preferBelow: boolean,
  active: object | undefined,
) {
  const menu = useRef<T>(null);
  useLayoutEffect(() => {
    const element = menu.current;
    const composer = element?.parentElement;
    if (!open || !element || !composer) return;

    const updateOverflow = () => {
      element.toggleAttribute(
        "data-overflow-below",
        element.scrollTop + element.clientHeight < element.scrollHeight - 1,
      );
    };
    const placeMenu = () => {
      const viewport = window.visualViewport;
      const top = viewport?.offsetTop ?? 0;
      const bottom = top + (viewport?.height ?? window.innerHeight);
      const rect = composer.getBoundingClientRect();
      if (!rect.height) {
        element.dataset.placement = preferBelow ? "below" : "above";
        element.style.removeProperty("--slash-command-available-height");
        return;
      }

      const below = Math.max(0, bottom - rect.bottom - gap - bottomMargin);
      const above = Math.max(0, rect.top - top - gap - topMargin);
      const desired = Math.min(element.scrollHeight, maxHeight);
      const useBelow = preferBelow && (below >= desired || below >= above);
      element.dataset.placement = useBelow ? "below" : "above";
      element.style.setProperty(
        "--slash-command-available-height",
        `${Math.min(maxHeight, Math.floor(useBelow ? below : above))}px`,
      );
      updateOverflow();
    };

    placeMenu();
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(placeMenu)
        : null;
    observer?.observe(element);
    observer?.observe(composer);
    const list = element.querySelector('[role="listbox"]');
    if (list) observer?.observe(list);
    element.addEventListener("scroll", updateOverflow, { passive: true });
    window.addEventListener("resize", placeMenu);
    window.visualViewport?.addEventListener("resize", placeMenu);
    window.visualViewport?.addEventListener("scroll", placeMenu);
    return () => {
      observer?.disconnect();
      element.removeEventListener("scroll", updateOverflow);
      window.removeEventListener("resize", placeMenu);
      window.visualViewport?.removeEventListener("resize", placeMenu);
      window.visualViewport?.removeEventListener("scroll", placeMenu);
    };
  }, [open, preferBelow]);

  useLayoutEffect(() => {
    if (!open || !active) return;
    menu.current
      ?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [open, active]);
  return menu;
}
