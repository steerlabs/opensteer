import { useEffect, useRef, useState, type ReactNode } from "react";
import type {
  HostClient,
  HostedBrowser,
  HostedBrowserPasskeyState,
  PlaceItem,
} from "@opensteer/client/host";
import { Link } from "react-router";
import { hostedNoRoom, hostedOpeningMessage, hostedRetryMessage } from "@opensteer/client/host";
import {
  useHostedExit,
  useHostedMissing,
  useHostedState,
  useHostedDownloadNotice,
  useHostedRestore,
  useHostedWatch,
  hostedIcon,
} from "@opensteer/client/react";
import { deriveBrowserSecurityState, TabIdSchema } from "@opensteer/core";
import { desktopBridge } from "../../desktop/desktop-bridge.js";
import { useWorkspace } from "../workspace/workspace-context.js";
import { BrowserToolbar } from "./browser-chrome.js";
import { useBrowserCommandKeys } from "./browser-command-keys.js";
import { actsInPage, Frame } from "./hosted-frame.js";
import { Icon } from "../icon.js";
import { type ReportFailure } from "../use-action.js";

function HostedPasskeyBar({
  passkey,
  onContinue,
}: {
  readonly passkey: NonNullable<HostedBrowserPasskeyState>;
  readonly onContinue: () => Promise<void>;
}) {
  const [continuing, setContinuing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="browser-passkey-bar" role="status">
      {passkey.kind === "notice" ? (
        <span>{passkey.message}</span>
      ) : (
        <>
          <span>
            <strong>{passkey.rpId}</strong> wants to use a passkey
            {error ? <small>{error}</small> : null}
          </span>
          <button
            className="btn"
            type="button"
            disabled={continuing}
            onClick={() => {
              setContinuing(true);
              setError(null);
              void onContinue().catch(() => {
                setError("The passkey request ended. Try again on the page.");
                setContinuing(false);
              });
            }}
          >
            Continue
          </button>
        </>
      )}
    </div>
  );
}

export function HostedWatch({
  person,
  hostClient,
  tabId,
  threadId,
  shown,
  onPainted,
}: {
  person: HostedBrowser;
  hostClient: HostClient;
  tabId: string;
  threadId: string;
  shown: boolean;
  onPainted: (value: boolean) => void;
}) {
  const { watch, live, painted, picture, phase } = useHostedWatch(
    hostClient,
    person,
    tabId,
    threadId,
    shown,
    onPainted,
  );
  const words = live
    ? null
    : painted
      ? "Earlier picture"
      : phase === "sleeping"
        ? "This tab is asleep."
        : null;
  return (
    <span className="viewfinder__picture" style={{ pointerEvents: "none" }} aria-hidden="true">
      <Frame browser={watch} shown={shown} tabId={tabId} />
      {!live && picture ? (
        <img
          src={picture.uri}
          alt=""
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            objectFit: "contain",
          }}
        />
      ) : null}
      {words ? (
        <>
          <span className="place-picture__words">{words}</span>
          <span className="hosted-watch__badge" title={words}>
            <Icon name="clock" />
          </span>
        </>
      ) : null}
    </span>
  );
}

export function HostedBrowserView({
  browser,
  client,
  place,
  leading,
  trailing,
  selected,
  visible,
  compact,
  onLeavePage,
  reportFailure,
}: {
  browser: HostedBrowser;
  client: HostClient;
  place: PlaceItem | null;
  leading: ReactNode;
  trailing: ReactNode;
  selected: boolean;
  visible: boolean;
  compact: boolean;
  onLeavePage: () => void;
  reportFailure: ReportFailure;
}) {
  const tabId = place?.key ?? null;
  const { nav, selection } = useWorkspace();
  const { asleep, restore, opening } = useHostedRestore(client, tabId, visible, (id) =>
    nav.showPlace({ kind: "tab", tabId: id }),
  );
  const exit = useHostedExit(client, browser);
  const missing = useHostedMissing(client, browser);
  const state = useHostedState(browser);
  const stageRef = useRef<HTMLDivElement>(null);
  const follow = useRef<((tabId: string) => void) | null>(null);
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState("");
  const id = browser.guest(tabId ?? undefined);
  const tab = asleep ? undefined : state.tabs.find((row) => row.id === id);
  const caps = state.caps;
  const icon = hostedIcon(tab?.icon);
  const live = !!tab && state.phase === "live";
  const focus = () => browser.send({ t: "focus" });
  const stopFind = () => browser.send({ t: "find-stop", action: "clear" });
  const closeFind = () => {
    stopFind();
    setFinding(false);
    focus();
  };
  const find = (text: string, forward: boolean) => browser.send({ t: "find", text, forward });
  const stop = () => {
    if (id) browser.send({ t: "stop", tabId: id });
  };
  const factor = tab?.zoom ?? 1;
  const zoom =
    id && caps.zoom
      ? {
          factor,
          change: (by: -1 | 0 | 1) =>
            browser.zoom(
              id,
              by === 0 ? 1 : Math.max(0.25, Math.min(5, Math.round(factor * 10 + by) / 10)),
            ),
        }
      : undefined;
  const url = tab?.pendingUrl || tab?.committedUrl || tab?.url || "";
  const pendingUrl = !tab && !asleep ? (place?.tab.url ?? browser.openingUrl ?? "") : "";
  const shownUrl = url || pendingUrl;
  const shownTitle = tab?.title || (!asleep ? place?.title || pendingUrl : "");
  const blank = live && url === "about:blank";
  const key = tabId ?? TabIdSchema.parse("opening");
  useBrowserCommandKeys({
    autofillShown: false,
    visible,
    live,
    native: !!caps.find,
    loading: !!tab?.loading,
    hardReload: !!caps.hardReload,
    zoom: zoom?.change,
    canGoBack: tab?.canGoBack,
    canGoForward: tab?.canGoForward,
    stageRef,
    surfaceId: key,
    finding,
    findQuery: query,
    setFinding,
    find,
    closeFind,
    stopFind,
    fullscreen: !!state.fullscreen,
    exitFullscreen: () => browser.send({ t: "exit-fullscreen" }),
    onLeavePage,
    stop,
    send: (command) => {
      browser.navigate(command);
    },
    reportFailure,
  });
  useEffect(() => {
    if (!id || !live || !visible || !browser.frame.visible) return;
    if (caps.history) browser.history(id);
    if (caps.zoom && tab?.zoom === undefined) browser.zoom(id);
  }, [
    browser,
    id,
    visible,
    live,
    caps.history,
    caps.zoom,
    tab?.zoom,
    tab?.documentId,
    tab?.committedUrl,
    tab?.url,
  ]);
  useEffect(() => {
    setFinding(false);
    setQuery("");
  }, [id]);
  useEffect(
    () =>
      browser.onTabSwitch(visible ? id : undefined, (next) => {
        // The person's own: the page they just acted in opened it (the browser is in it already),
        // and no agent works there.
        const agents = tabId ? client.getSnapshot().tabs.get(tabId)?.usedBy.length : 0;
        if (!agents && browser.inputTab() === browser.guest(next) && actsInPage(stageRef.current))
          follow.current?.(next);
        nav.showPlace({ kind: "tab", tabId: next }, { follows: true, unasked: true });
      }),
    [browser, client, id, nav, tabId, visible],
  );
  const retryMessage = hostedRetryMessage(state.phase);
  // Selecting a sleeping page opens it at once, so a browser that is not there fails to open first.
  const failure =
    missing.words && (missing.erased || state.phase === "offline" || state.phase === "retrying")
      ? missing.words
      : state.phase === "signedOut"
        ? "Sign in to use this browser."
        : state.phase === "closed"
          ? "This browser has closed."
          : state.phase === "capacity"
            ? hostedNoRoom
            : retryMessage;
  const download = useHostedDownloadNotice(state, tab?.id);
  const error = tab?.loadError?.name ?? state.error;
  const openingBrowser =
    !asleep && !failure && (opening || (!tabId && browser.creating) || !browser.listed);
  const activeTab =
    tab && tabId
      ? { active: true, id: tabId, title: tab.title, url }
      : !asleep && shownUrl
        ? { active: true, id: key, title: shownTitle, url: shownUrl }
        : undefined;
  return (
    <section
      hidden={!selected}
      inert={!selected}
      className="place place--page"
      aria-label={shownTitle || "Browser"}
      data-place-key={tabId ?? ""}
    >
      <div className="browser-view" data-browser-tab={selected ? (tabId ?? "") : undefined}>
        {selected ? (
          <BrowserToolbar
            place={place}
            hosted={browser.placement}
            activeTab={activeTab}
            compact={compact}
            leading={leading}
            disabled={!live}
            localAddress
            omnibox={{
              hostClient: client,
              choice: { kind: "profile", profileId: browser.placement.profileId },
            }}
            loading={!!tab?.loading || openingBrowser}
            security={tab?.loadError ? "error" : url ? deriveBrowserSecurityState(url) : undefined}
            options={place ? {} : undefined}
            canGoBack={tab?.canGoBack}
            canGoForward={tab?.canGoForward}
            mark={icon ? <img width={16} height={16} src={icon} alt="" /> : null}
            history={state.history?.tabId === id ? state.history : undefined}
            onHistory={(index, url) => {
              if (id) browser.history(id, { index, url });
            }}
            onBack={() => {
              if (id) browser.send({ t: "back", tabId: id });
            }}
            onForward={() => {
              if (id) browser.send({ t: "forward", tabId: id });
            }}
            onReload={() => {
              if (id) browser.send({ t: "reload", tabId: id });
            }}
            onNavigate={(url, typed) => {
              if (id) browser.send({ t: "navigate", url, tabId: id, typed });
            }}
            onNavigated={focus}
            onStop={stop}
            zoom={zoom}
            notice={
              error ? (
                <span>{error}</span>
              ) : download && !desktopBridge()?.downloads ? (
                <span
                  className={
                    state.download?.state === "failed" ? undefined : "browser-download-status"
                  }
                  title={download}
                >
                  {download}
                </span>
              ) : null
            }
            focusAddress={blank}
            find={
              finding && caps.find
                ? {
                    query,
                    activeMatch: state.find?.active ?? 0,
                    matches: state.find?.matches ?? 0,
                    onQuery: (value) => {
                      setQuery(value);
                      find(value, true);
                    },
                    onStep: (forward) => find(query, forward),
                    onClose: closeFind,
                  }
                : null
            }
            actions={tab?.audible ? <span aria-label="Playing audio">♪</span> : null}
            trailing={trailing}
          />
        ) : null}
        {selected && exit?.notice ? (
          <div className="card__row" role="status">
            {exit.description} <Link to="/settings/sign-ins/browsers">Review connection</Link>
          </div>
        ) : null}
        {selected && state.passkey && state.passkey.tabId === id ? (
          <HostedPasskeyBar
            key={state.passkey.kind === "offer" ? state.passkey.id : state.passkey.reason}
            passkey={state.passkey}
            onContinue={() =>
              state.passkey?.kind === "offer"
                ? browser.claimPasskey(state.passkey.tabId, state.passkey.id)
                : Promise.resolve()
            }
          />
        ) : null}
        <div ref={stageRef} className="browser-stage">
          <div
            hidden={(asleep && !opening) || missing.erased}
            style={asleep ? { visibility: "hidden" } : undefined}
          >
            <Frame
              blank={blank}
              browser={browser}
              follow={follow}
              focusDestination={
                selection.kind === "place" && !asleep && !place?.tab.usedBy.length
                  ? selection.destination.tabId
                  : null
              }
              tabId={asleep ? undefined : (tabId ?? undefined)}
              shown={visible && !missing.erased && (!asleep || opening)}
              wasChosen={nav.wasChosen}
            />
          </div>
          {asleep && !opening && !missing.erased ? (
            <div role="status" className="place-state">
              <span>{missing.words ?? "This page has closed."}</span>
              <button className="btn btn--small" type="button" onClick={restore}>
                {missing.words ? "Try again" : "Open page"}
              </button>
            </div>
          ) : failure || opening || (!tabId && browser.creating) || !browser.listed ? (
            <div role="status" className="place-state">
              <span>{failure ?? hostedOpeningMessage(state.phase)}</span>
              {retryMessage && !missing.erased ? (
                <button
                  type="button"
                  className="btn btn--small"
                  onClick={() => browser.frame.retry()}
                >
                  Try again
                </button>
              ) : null}
              {!tabId ? (
                <button type="button" className="btn btn--small" onClick={() => browser.cancel()}>
                  Cancel
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}
