import { useEffect, useSyncExternalStore } from "react";
import { useLocation } from "react-router";
import { buildUiThemeStylesheet, deriveUiThemeTokens, type ActiveUiTheme } from "@opensteer/core";
import type { HostClient } from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { isSafeModeSearch } from "../apps/surface-frame.js";
import { useToast } from "../toast.js";

const themeStyleSelector = 'style[data-opensteer-ui-theme="1"]';
const pausedStorageKey = "opensteer:custom-theme-paused";

let pausedListeners = new Set<() => void>();
let activeThemeTokens: Readonly<Record<string, string>> | null = null;
let tokenListeners = new Set<() => void>();

export function isCustomThemePaused(): boolean {
  try {
    return globalThis.localStorage?.getItem(pausedStorageKey) === "1";
  } catch {
    return false;
  }
}

export function setCustomThemePaused(paused: boolean): void {
  try {
    if (paused) globalThis.localStorage?.setItem(pausedStorageKey, "1");
    else globalThis.localStorage?.removeItem(pausedStorageKey);
  } catch {
    // Ignore storage errors in private browsing.
  }
  for (const listener of pausedListeners) listener();
}

export function useCustomThemePaused(): boolean {
  return useSyncExternalStore(
    (listener) => {
      pausedListeners.add(listener);
      return () => {
        pausedListeners.delete(listener);
      };
    },
    isCustomThemePaused,
    () => false,
  );
}

export function currentAppFrameThemeTokens(): Readonly<Record<string, string>> | null {
  return activeThemeTokens;
}

export function subscribeAppFrameThemeTokens(listener: () => void): () => void {
  tokenListeners.add(listener);
  return () => {
    tokenListeners.delete(listener);
  };
}

function setActiveThemeTokens(next: Readonly<Record<string, string>> | null): void {
  activeThemeTokens = next;
  for (const listener of tokenListeners) listener();
}

function applyUiThemeToDocument(theme: ActiveUiTheme | null): void {
  if (typeof document === "undefined") return;
  const existing = document.head.querySelector<HTMLStyleElement>(themeStyleSelector);
  if (!theme) {
    existing?.remove();
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.customTheme;
    setActiveThemeTokens(null);
    return;
  }
  const style = existing ?? document.createElement("style");
  if (!existing) {
    style.setAttribute("data-opensteer-ui-theme", "1");
    document.head.appendChild(style);
  }
  style.textContent = buildUiThemeStylesheet(theme);
  document.documentElement.dataset.theme = theme.appearance;
  document.documentElement.dataset.customTheme = theme.id;
  setActiveThemeTokens(deriveUiThemeTokens(theme).appFrameTokens);
}

/**
 * Applies the active `<Agent home>/themes/<id>.json` theme live to the web/desktop
 * shell, respects `?safe-mode=1`, and provides `Cmd+Option+Shift+T` / `Ctrl+Alt+Shift+T`
 * as a zero-latency escape hatch if custom CSS ever makes the UI hard to use.
 */
export function UiThemeController({ hostClient }: { readonly hostClient: HostClient }) {
  const location = useLocation();
  const toast = useToast();
  const uiTheme = useHostSelector(hostClient, (current) => current.uiTheme ?? null);
  const paused = useCustomThemePaused();
  const safeMode = isSafeModeSearch(location.search);
  const active = !safeMode && !paused ? (uiTheme?.active ?? null) : null;

  useEffect(() => {
    applyUiThemeToDocument(active);
  }, [active]);

  useEffect(() => {
    return () => {
      applyUiThemeToDocument(null);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.altKey &&
        event.shiftKey &&
        event.key.toLowerCase() === "t"
      ) {
        if (!uiTheme?.active && !isCustomThemePaused()) return;
        event.preventDefault();
        const nextPaused = !isCustomThemePaused();
        setCustomThemePaused(nextPaused);
        toast.success(
          nextPaused
            ? "Custom theme paused on this device (press again to restore)."
            : "Custom theme resumed.",
        );
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toast, uiTheme?.active]);

  return null;
}
