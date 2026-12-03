import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import type { HostClient } from "@opensteer/client/host";
import { useAppView } from "@opensteer/client/react";
import type { AppUiSlot, UiSurfaceBinding } from "@opensteer/core";
import { isAppOriginUrl } from "@opensteer/shared/appFrame";
import { Icon } from "../icon.js";
import { AppFrame, AppLoading, useAppTheme } from "./app-frame.js";

const safeModeStorageKey = "opensteer:safe-mode";

/**
 * `?safe-mode=1` always bypasses custom UI surfaces and loads Opensteer's default chrome.
 * Once entered, safe mode stays sticky for the browser tab session across in-app navigations
 * until the tab is closed or `?safe-mode=0` is visited.
 */
export function isSafeModeSearch(search: string): boolean {
  try {
    const param = new URLSearchParams(search).get("safe-mode");
    if (param === "1") {
      globalThis.sessionStorage?.setItem(safeModeStorageKey, "1");
      return true;
    }
    if (param === "0") {
      globalThis.sessionStorage?.removeItem(safeModeStorageKey);
      return false;
    }
    return globalThis.sessionStorage?.getItem(safeModeStorageKey) === "1";
  } catch {
    return false;
  }
}

export function SurfaceFrame({
  binding,
  fallback,
  hostClient,
  onReset,
  resetPending,
  slot,
}: {
  readonly binding: UiSurfaceBinding;
  readonly fallback: ReactNode;
  readonly hostClient: HostClient;
  readonly onReset: () => Promise<boolean>;
  readonly resetPending: boolean;
  readonly slot: AppUiSlot;
}) {
  const theme = useAppTheme();
  const [temporaryDefault, setTemporaryDefault] = useState(false);
  const { view, failed, retry, reopen } = useAppView(
    hostClient,
    binding.appId,
    theme,
    !temporaryDefault,
  );
  const slotTitle = slot === "home" ? "Home" : "Sidebar";

  if (temporaryDefault) {
    return (
      <div className={`surface-host surface-host--${slot}`}>
        <div className="surface-chrome">
          <span className="surface-chrome__name">Default {slotTitle}</span>
          <span className="surface-chrome__actions">
            <button
              className="btn btn--ghost btn--small"
              onClick={() => setTemporaryDefault(false)}
              type="button"
            >
              Show {binding.appName}
            </button>
          </span>
        </div>
        {fallback}
      </div>
    );
  }

  // Real Hosts require an isolated app origin for custom UI surfaces so window.opensteer works.
  // Mock mode uses postMessage bridge directly.
  const canBridge = Boolean(
    view && (isAppOriginUrl(view.url) || hostClient.handleAppBridgeMock !== undefined),
  );
  if (view && !canBridge) {
    return (
      <div className={`surface-host surface-host--${slot}`}>
        <div className="surface-chrome" role="status">
          <span className="surface-chrome__name">
            Custom {slotTitle} needs an isolated app origin — showing default
          </span>
          <span className="surface-chrome__actions">
            <button
              className="btn btn--ghost btn--small"
              disabled={resetPending}
              onClick={() => void onReset()}
              type="button"
            >
              Reset
            </button>
          </span>
        </div>
        {fallback}
      </div>
    );
  }

  return (
    <div className={`surface-host surface-host--${slot}`} data-surface-slot={slot}>
      <header className="surface-chrome">
        <span className="surface-chrome__name">
          <Icon name="app" />
          <span>{binding.appName}</span>
        </span>
        <span className="surface-chrome__actions">
          <Link className="btn btn--ghost btn--small" to="/apps">
            Apps
          </Link>
          <button
            aria-label={`Reset ${slotTitle} to default Opensteer UI`}
            className="btn btn--ghost btn--small"
            disabled={resetPending}
            onClick={() => void onReset()}
            type="button"
          >
            Default {slotTitle}
          </button>
        </span>
      </header>
      <div className="surface-host__body">
        {failed ? (
          <div className="place-state" role="alert">
            <p className="place-state__title">Could not load custom {slotTitle}</p>
            <p className="place-state__detail">
              {binding.appName} failed to load. You can retry or return to Opensteer’s default{" "}
              {slotTitle.toLowerCase()}.
            </p>
            <div className="surface-host__recovery">
              <button className="btn" onClick={retry} type="button">
                Try again
              </button>
              <button
                className="btn"
                disabled={resetPending}
                onClick={() => void onReset()}
                type="button"
              >
                Reset to default {slotTitle}
              </button>
              <button
                className="btn btn--ghost"
                onClick={() => setTemporaryDefault(true)}
                type="button"
              >
                Use default for now
              </button>
            </div>
          </div>
        ) : view ? (
          <AppFrame
            appId={binding.appId}
            fill
            hostClient={hostClient}
            key={view.url}
            recovery={
              <button
                className="btn btn--small"
                disabled={resetPending}
                onClick={() => void onReset()}
                type="button"
              >
                Reset {slotTitle}
              </button>
            }
            reopen={reopen}
            retry={retry}
            theme={theme}
            title={view.title}
            url={view.url}
          />
        ) : (
          <AppLoading fill />
        )}
      </div>
    </div>
  );
}
