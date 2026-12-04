import { useEffect, useSyncExternalStore } from "react";
import { useLocation } from "react-router";
import { buildUiThemeStylesheet, deriveUiThemeTokens, type ActiveUiTheme } from "@opensteer/core";
import type { HostClient } from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { isSafeModeSearch } from "../apps/surface-frame.js";
import { useToast } from "../toast.js";

const pausedStorageKey = "opensteer:custom-theme-paused";

let pausedListeners = new Set<() => void>();
let activeThemeTokens: Readonly<Record<string, string>> | null = null;
let tokenListeners = new Set<() => void>();
let themeStyleSheet: CSSStyleSheet | null = null;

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

function ensureThemeStyleSheet(): CSSStyleSheet | null {
  if (typeof CSSStyleSheet === "undefined") return null;
  if (!themeStyleSheet) {
    try {
      themeStyleSheet = new CSSStyleSheet();
    } catch {
      return null;
    }
  }
  return themeStyleSheet;
}

function detachThemeStyleSheet(): void {
  if (typeof document === "undefined" || !themeStyleSheet) return;
  try {
    const adopted = document.adoptedStyleSheets;
    if (adopted) {
      const current = Array.from(adopted);
      if (current.includes(themeStyleSheet)) {
        document.adoptedStyleSheets = current.filter((sheet) => sheet !== themeStyleSheet);
      }
    }
    themeStyleSheet.replaceSync("");
  } catch {
    // Ignore on engines without constructable stylesheet support (e.g. Safari < 16.4).
  }
}

/**
 * Applies the active theme via a constructable stylesheet (`document.adoptedStyleSheets`)
 * rather than an inline `<style>` tag so the shell's strict `style-src 'self'` CSP remains intact.
 */
function applyUiThemeToDocument(theme: ActiveUiTheme | null, includeCss: boolean): void {
  if (typeof document === "undefined") return;
  if (!theme) {
    detachThemeStyleSheet();
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.customTheme;
    setActiveThemeTokens(null);
    return;
  }
  const sheet = ensureThemeStyleSheet();
  const stylesheet = buildUiThemeStylesheet(theme, { includeCss });
  if (sheet && document.adoptedStyleSheets) {
    try {
      sheet.replaceSync(stylesheet);
      const current = Array.from(document.adoptedStyleSheets);
      if (!current.includes(sheet)) {
        document.adoptedStyleSheets = [...current, sheet];
      }
    } catch {
      // Ignore on engines without constructable stylesheet support (e.g. Safari < 16.4).
    }
  }
  document.documentElement.dataset.theme = theme.appearance;
  document.documentElement.dataset.customTheme = theme.id;
  setActiveThemeTokens(deriveUiThemeTokens(theme).appFrameTokens);
}

/**
 * Applies the active `<Agent home>/themes/<id>.json` theme live to the web/desktop
 * shell, respects `?safe-mode=1`, gates raw `css` on explicit person approval pinned to
 * the theme's revision, and provides `Cmd+Option+Shift+T` / `Ctrl+Alt+Shift+T`
 * as a zero-latency escape hatch if a theme ever makes the UI hard to use.
 */
export function UiThemeController({ hostClient }: { readonly hostClient: HostClient }) {
  const location = useLocation();
  const toast = useToast();
  const uiTheme = useHostSelector(hostClient, (current) => current.uiTheme ?? null);
  const paused = useCustomThemePaused();
  const safeMode = isSafeModeSearch(location.search);
  const active = !safeMode && !paused ? (uiTheme?.active ?? null) : null;
  const includeCss = Boolean(
    active?.css?.trim() && uiTheme?.approvedCssRevision === active.revision,
  );

  useEffect(() => {
    applyUiThemeToDocument(active, includeCss);
  }, [active, includeCss]);

  useEffect(() => {
    return () => {
      applyUiThemeToDocument(null, false);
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
