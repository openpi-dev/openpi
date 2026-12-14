import { useEffect } from "react";
import type { SettingsSection } from "./ProviderSettingsPage.tsx";

// A modal temporarily owns the deep link while the page underneath stays open.
export function useSettingsLocation(section?: SettingsSection) {
  useEffect(() => {
    if (!section) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get("settings") !== section) {
      url.searchParams.set("settings", section);
      window.history.replaceState(window.history.state, "", url);
    }
    return () => {
      const current = new URL(window.location.href);
      if (current.searchParams.get("settings") !== section) return;
      current.searchParams.delete("settings");
      window.history.replaceState(window.history.state, "", current);
    };
  }, [section]);
}
