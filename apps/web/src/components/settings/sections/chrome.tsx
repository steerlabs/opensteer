import { usePageVisible } from "../../../ui-utils.js";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  browserSiteLabel,
  browserSourceNeedsUpdate,
  chromeProfilePresence,
  formatRelativeTime,
  mutationIdempotencyKey,
  unwrapRpcResult,
} from "@opensteer/client/host";
import { shouldOfferDeviceApps } from "@opensteer/client/computers";
import type {
  BrowserSiteGrant,
  BrowserSourcesState,
  BrowserSourceSummary,
} from "@opensteer/protocol/browser-sources";
import { act, failureWords, runRead } from "../../use-action.js";
import { useShell } from "../../app-shell.js";
import { ConnectChrome } from "../../chrome/connect-chrome.js";
import { useShellChromeEnvironment } from "../../chrome/use-shell-chrome-environment.js";
import { Icon } from "../../icon.js";
import { LoadingRows } from "../../loading-rows.js";
import { usePopUps } from "../../pop-up.js";
import { SettingsError } from "../primitives.js";
import { InlineFailure } from "../../notice.js";

const refreshEveryMs = 10_000;

/**
 * Settings → Chrome. Two things only: the Chrome profiles connected to this
 * Opensteer, and the sites your agent may sign in to.
 */
export function ChromeSection() {
  const { hostClient, snapshot } = useShell();
  const offerConnection = shouldOfferDeviceApps(snapshot);
  const environment = useShellChromeEnvironment();
  const [state, setState] = useState<BrowserSourcesState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  // The Chrome being reconnected, as it was when Reconnect opened: the tray
  // lives outside the rows, so a refresh that replaces this row never ends it.
  const [selection, setReconnecting] = useState<BrowserSourceSummary | null>(null);
  const reconnecting = offerConnection ? selection : null;
  const cardRef = useRef<HTMLDivElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const popUps = usePopUps();

  const load = useCallback(async () => {
    const result = await runRead(hostClient, {
      resource: "your Chromes",
      read: async () => unwrapRpcResult(await hostClient.rpc["browser.sources.get"]({})),
    });
    if (result.ok) setState(result.value);
    setError(result.ok ? null : result.words);
  }, [hostClient]);

  // Online and last seen change without anyone touching this page. Background
  // polling pauses while reconnecting, so the list doesn't shift under the tray.
  const visible = usePageVisible();
  const isReconnecting = reconnecting !== null;
  useEffect(() => {
    if (isReconnecting || !visible) return;
    void load();
    const timer = window.setInterval(() => void load(), refreshEveryMs);
    return () => window.clearInterval(timer);
  }, [load, isReconnecting, visible]);

  /** Closes the tray and returns focus to its row's Reconnect, or to a control that stays. */
  const closeReconnect = () => {
    const id = reconnecting?.id;
    setReconnecting(null);
    window.requestAnimationFrame(() => {
      const row = id
        ? cardRef.current?.querySelector<HTMLButtonElement>(`[data-reconnect="${id}"]`)
        : null;
      (
        row ??
        addRef.current ??
        cardRef.current?.querySelector<HTMLButtonElement>("button")
      )?.focus();
    });
  };

  const sources = state?.sources ?? [];
  const connectedFirst = [...sources].sort(
    (left, right) => Number(right.connected) - Number(left.connected),
  );
  const bundledExtensionVersion = state?.bundledExtensionVersion ?? null;
  const reconnectUpdate =
    reconnecting !== null &&
    (browserSourceNeedsUpdate(reconnecting, bundledExtensionVersion) ||
      reconnecting.reconnectReason === "update-required");

  return (
    <>
      <section aria-labelledby="chrome-profiles-title" className="settings-group">
        <h2 className="settings-group__title" id="chrome-profiles-title">
          Chrome
        </h2>
        <div className="card" ref={cardRef}>
          {state === null ? (
            error ? null : (
              <LoadingRows label="Loading Chrome" rows={2} />
            )
          ) : (
            <>
              {connectedFirst.map((source) => (
                <ChromeProfileRow
                  bundledExtensionVersion={bundledExtensionVersion}
                  key={source.id}
                  offerConnection={offerConnection === true}
                  onChanged={load}
                  onReconnectingChange={(active) => {
                    if (active) setReconnecting(source);
                    else if (reconnecting?.id === source.id) closeReconnect();
                  }}
                  reconnecting={reconnecting?.id === source.id}
                  source={source}
                />
              ))}
              {reconnecting ? (
                <div className="card__form chrome-settings__connect" key={reconnecting.id}>
                  <ConnectChrome
                    bundledExtensionVersion={bundledExtensionVersion}
                    client={hostClient}
                    compact
                    environment={environment}
                    intro={
                      reconnectUpdate
                        ? `Update Opensteer in ${reconnecting.name}. Your allowed sites stay the same.`
                        : `Reconnect ${reconnecting.name}. Its allowed sites stay.`
                    }
                    onConnected={(next) => {
                      closeReconnect();
                      popUps.done(`Reconnected ${next.name}.`);
                      void load();
                    }}
                    replaceSourceId={reconnecting.id}
                    requireUpdate={reconnectUpdate}
                    sourcesState={state}
                    targetName={reconnecting.name}
                  />
                  <button
                    className="btn btn--small btn--ghost chrome-settings__cancel"
                    onClick={() => {
                      closeReconnect();
                      void load();
                    }}
                    type="button"
                  >
                    Cancel
                  </button>
                </div>
              ) : null}
              {offerConnection === null ? (
                <LoadingRows label="Loading computers" rows={1} />
              ) : !offerConnection ? (
                <p className="card__empty">To connect Chrome, you need a Mac in Opensteer.</p>
              ) : sources.length === 0 ? (
                reconnecting ? null : (
                  <div className="card__form chrome-settings__connect">
                    <p className="chrome-settings__empty">
                      Connect the Chrome profile you’re signed in with. Opensteer asks it for a
                      site’s sign-in only after you allow that site.
                    </p>
                    <ConnectChrome
                      client={hostClient}
                      sourcesState={state}
                      environment={environment}
                      onConnected={(source) => {
                        popUps.done(`Connected ${source.name}.`);
                        void load();
                      }}
                    />
                  </div>
                )
              ) : (
                <div className="card__form chrome-settings__connect">
                  {adding ? (
                    <>
                      <ConnectChrome
                        client={hostClient}
                        sourcesState={state}
                        environment={environment}
                        onConnected={(source) => {
                          setAdding(false);
                          popUps.done(`Connected ${source.name}.`);
                          void load();
                        }}
                      />
                      <button
                        className="btn btn--small btn--ghost chrome-settings__cancel"
                        onClick={() => setAdding(false)}
                        type="button"
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      className="btn btn--small chrome-settings__add"
                      onClick={() => setAdding(true)}
                      ref={addRef}
                      type="button"
                    >
                      <Icon name="plus" />
                      Connect another Chrome
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </div>
        <SettingsError message={error} />
      </section>
      {offerConnection || state?.sites.length ? (
        <AllowedSites onChanged={load} sites={state?.sites ?? null} />
      ) : null}
    </>
  );
}

/* ---- One Chrome profile ---- */

function ChromeProfileRow({
  bundledExtensionVersion,
  offerConnection,
  onChanged,
  onReconnectingChange,
  reconnecting,
  source,
}: {
  readonly bundledExtensionVersion: string | null;
  readonly offerConnection: boolean;
  readonly onChanged: () => Promise<void>;
  readonly onReconnectingChange: (active: boolean) => void;
  readonly reconnecting: boolean;
  readonly source: BrowserSourceSummary;
}) {
  const { hostClient } = useShell();
  const popUps = usePopUps();
  const [mode, setMode] = useState<"view" | "rename" | "disconnect">("view");
  const [draft, setDraft] = useState(source.name);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const renameRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const outdated = browserSourceNeedsUpdate(source, bundledExtensionVersion);
  const reconnectLabel = outdated ? "Update extension" : source.connected ? null : "Reconnect";
  const presence = outdated
    ? `Outdated · v${source.extensionVersion ?? ""}`
    : chromeProfilePresence(source);

  useEffect(() => {
    if (mode === "rename") inputRef.current?.select();
    if (mode === "disconnect") confirmRef.current?.focus();
  }, [mode]);

  const close = () => {
    setMode("view");
    setError(null);
    window.requestAnimationFrame(() => renameRef.current?.focus());
  };

  const rename = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = draft.trim();
    if (!name || pending) return;
    if (name === source.name) {
      close();
      return;
    }
    setPending(true);
    setError(null);
    void act(
      hostClient,
      { label: "rename this Chrome", done: "renamed", happened: "this Chrome was renamed" },
      () =>
        hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey(`browser-source-rename:${source.id}`),
          name,
          sourceId: source.id,
          type: "browser.source.rename",
        }),
    )
      .then(onChanged)
      .then(close)
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(false));
  };

  const disconnect = () => {
    if (pending) return;
    setPending(true);
    setError(null);
    void act(
      hostClient,
      {
        label: "disconnect this Chrome",
        done: "disconnected",
        happened: "this Chrome disconnected",
      },
      () =>
        hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey(`browser-source-revoke:${source.id}`),
          sourceId: source.id,
          type: "browser.source.revoke",
        }),
    )
      .then(() => {
        popUps.done(`Disconnected ${source.name}.`);
        return onChanged();
      })
      .catch((reason: unknown) => {
        setError(failureWords(reason));
        setPending(false);
      });
  };

  return (
    <div className="settings-item">
      <div className="card__row">
        <span className="card__row-glyph">
          <Icon name="browser" />
        </span>
        {mode === "rename" ? (
          <form className="settings-item__rename" onSubmit={rename}>
            <input
              aria-label={`New name for ${source.name}`}
              className="text-input"
              disabled={pending}
              maxLength={120}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setDraft(source.name);
                  close();
                }
              }}
              ref={inputRef}
              value={draft}
            />
            <button className="btn btn--small" onClick={close} type="button">
              Cancel
            </button>
            <button
              className="btn btn--small btn--primary"
              disabled={pending || !draft.trim()}
              type="submit"
            >
              {pending ? "Saving…" : "Save"}
            </button>
          </form>
        ) : (
          <>
            <span className="card__row-body">
              <span className="card__row-title">{source.name}</span>
              <span
                className={`card__row-detail chrome-profile__presence${
                  outdated || source.reconnectReason ? " chrome-profile__presence--warn" : ""
                }`}
              >
                <span
                  aria-hidden
                  className={`status-dot ${
                    outdated || source.reconnectReason
                      ? "status-dot--warn"
                      : source.connected
                        ? "status-dot--ok"
                        : "status-dot--muted"
                  }`}
                />
                {presence}
              </span>
            </span>
            <span className="card__row-actions">
              <button
                aria-label={`Rename ${source.name}`}
                className="icon-btn icon-btn--small"
                onClick={() => {
                  setDraft(source.name);
                  setMode("rename");
                }}
                ref={renameRef}
                title="Rename"
                type="button"
              >
                <Icon name="pencil" />
              </button>
              {offerConnection && reconnectLabel ? (
                <button
                  aria-expanded={reconnecting}
                  className="btn btn--small"
                  data-reconnect={source.id}
                  onClick={() => {
                    setMode("view");
                    onReconnectingChange(!reconnecting);
                  }}
                  type="button"
                >
                  {reconnectLabel}
                </button>
              ) : null}
              <button
                aria-expanded={mode === "disconnect"}
                className="btn btn--small"
                onClick={() => {
                  onReconnectingChange(false);
                  setMode(mode === "disconnect" ? "view" : "disconnect");
                }}
                type="button"
              >
                Disconnect
              </button>
            </span>
          </>
        )}
      </div>
      {mode === "disconnect" ? (
        <div
          className="settings-item__confirm"
          role="group"
          aria-label={`Disconnect ${source.name}`}
        >
          <p>
            Agents stop getting new sign-ins from {source.name}. Browsers already signed in stay
            signed in.{offerConnection ? " You can connect it again anytime." : ""}
          </p>
          <div className="settings-item__confirm-actions">
            <button className="btn btn--small" onClick={close} type="button">
              Cancel
            </button>
            <button
              className="btn btn--small btn--danger"
              disabled={pending}
              onClick={disconnect}
              ref={confirmRef}
              type="button"
            >
              {pending ? "Disconnecting…" : `Disconnect ${source.name}`}
            </button>
          </div>
        </div>
      ) : null}
      {error ? <InlineFailure>{error}</InlineFailure> : null}
    </div>
  );
}

/* ---- Allowed sites ---- */

function AllowedSites({
  onChanged,
  sites,
}: {
  readonly onChanged: () => Promise<void>;
  readonly sites: readonly BrowserSiteGrant[] | null;
}) {
  const { hostClient } = useShell();
  const popUps = usePopUps();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sorted = sites
    ? [...sites].sort((left, right) =>
        browserSiteLabel(left.site).localeCompare(browserSiteLabel(right.site)),
      )
    : [];

  const remove = (grant: BrowserSiteGrant) => {
    if (pending) return;
    setPending(grant.site);
    setError(null);
    void act(
      hostClient,
      { label: "remove this site", done: "removed", happened: "this site was removed" },
      () =>
        hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey(`browser-site-remove:${grant.site}`),
          site: grant.site,
          type: "browser.site.remove",
        }),
    )
      .then(() => {
        popUps.done(`${browserSiteLabel(grant.site)} removed.`);
        return onChanged();
      })
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(null));
  };

  return (
    <section aria-labelledby="chrome-sites-title" className="settings-group">
      <h2 className="settings-group__title" id="chrome-sites-title">
        Allowed sites
      </h2>
      <div className="card">
        {sites === null ? (
          <LoadingRows label="Loading sites" rows={2} />
        ) : sorted.length === 0 ? (
          <p className="card__empty chrome-settings__sites-empty">
            No sites yet. The first time your agent needs a site you’re signed in to, it asks you in
            the task. Allow it once, and your agent can use the site.
          </p>
        ) : (
          <ul className="chrome-sites">
            {sorted.map((grant) => {
              const domain = browserSiteLabel(grant.site);
              return (
                <li className="chrome-site" key={grant.site}>
                  <div className="chrome-site__head">
                    <span className="card__row-glyph">
                      <Icon name="globe" />
                    </span>
                    <span className="card__row-body">
                      <span className="card__row-title">{domain}</span>
                      <span className="card__row-detail">
                        {grant.lastSignedInAt
                          ? `Last signed in ${relative(grant.lastSignedInAt)}`
                          : "Not signed in yet"}
                      </span>
                    </span>
                    <button
                      aria-label={`Remove ${domain}`}
                      className="btn btn--small btn--ghost"
                      disabled={pending !== null}
                      onClick={() => remove(grant)}
                      type="button"
                    >
                      {pending === grant.site ? "Removing…" : "Remove"}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <SettingsError message={error} />
      <details className="settings-footnote">
        <summary>About Chrome sign-ins</summary>
        <p>
          Removing a site stops new sign-ins; browsers already signed in stay signed in. Chrome
          shares a site’s sign-in cookies. Opensteer’s browser can’t use passkeys, so a site that
          asks for one, or relies on this device, may still ask you to sign in.
        </p>
      </details>
    </section>
  );
}

function relative(value: string): string {
  const ago = formatRelativeTime(value);
  if (ago === "now") return "just now";
  return /\d[mhd]$/u.test(ago) ? `${ago} ago` : `on ${ago}`;
}
