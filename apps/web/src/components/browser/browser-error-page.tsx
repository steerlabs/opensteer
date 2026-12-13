import type { BrowserNavigationError } from "@opensteer/core";
import { webSearchUrl } from "@opensteer/client/host";
import { memo, useEffect, useRef } from "react";
import { Icon } from "../icon.js";

export const BrowserErrorPage = memo(function BrowserErrorPage({
  error,
  connected,
  enabled,
  canGoBack,
  onBack,
  onReload,
  onNavigate,
}: {
  error: BrowserNavigationError;
  connected: boolean;
  enabled: boolean;
  canGoBack: boolean;
  onBack: () => void;
  onReload: () => void;
  onNavigate: (url: string, typed: boolean) => void;
}) {
  const host = URL.canParse(error.failedUrl) ? new URL(error.failedUrl).hostname : "";
  const site = host || "This site";
  const unreachable = "This site can’t be reached";
  const [title, detail] = {
    dns: [unreachable, `Check if there is a typo in ${host || "the address"}.`],
    offline: [
      "You’re not connected to the internet",
      "This page will reload when you’re back online.",
    ],
    timeout: [
      unreachable,
      `${site} took too long to respond. Check your connection and try again.`,
    ],
    "connection-refused": [`${site} refused to connect`, "Check the address and try again later."],
    tls: [
      "Your connection isn’t private",
      `The browser couldn’t verify the identity of ${host || "this site"}. To protect your passwords and personal information, go back or try again later.`,
    ],
    crashed: ["Aw, snap — this page stopped working", "Reload the page to continue browsing."],
    blocked: [
      "This page is blocked",
      "The browser or a network policy prevented this page from opening.",
    ],
    unknown: ["This page couldn’t load", "Check the address or reload the page to try again."],
  }[error.kind];
  const previous = useRef(connected);
  const retryPending = useRef(false);
  const reloadRef = useRef(onReload);
  reloadRef.current = onReload;
  useEffect(() => {
    if (error.kind !== "offline") return;
    const online = () => {
      retryPending.current = !enabled;
      if (enabled) reloadRef.current();
    };
    if ((!previous.current && connected) || (retryPending.current && enabled)) online();
    previous.current = connected;
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, [connected, enabled, error.kind]);
  return (
    <div className="browser-error" role="alert">
      <div className="browser-error__content">
        <Icon
          name={
            error.kind === "tls"
              ? "shield"
              : error.kind === "offline"
                ? "wifi"
                : error.kind === "crashed"
                  ? "alert-circle"
                  : "globe"
          }
        />
        <h2>{title}</h2>
        <p>{detail}</p>
        <code>{error.detail?.match(/ERR_[A-Z0-9_]+/u)?.[0] ?? error.code}</code>
        <div className="browser-error__actions">
          {error.kind === "tls" ? (
            <button
              type="button"
              className="btn"
              disabled={!enabled || !canGoBack}
              onClick={onBack}
            >
              Go back
            </button>
          ) : null}
          <button
            type="button"
            className={error.kind === "tls" ? "btn btn--ghost" : "btn"}
            disabled={!enabled}
            onClick={onReload}
          >
            <Icon name="reload" />
            {error.kind === "crashed" ? "Reload page" : "Reload"}
          </button>
          {error.kind === "dns" && host ? (
            <button
              type="button"
              className="btn btn--ghost"
              disabled={!enabled}
              onClick={() => onNavigate(webSearchUrl(host), false)}
            >
              Search for “{host}”
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
});
