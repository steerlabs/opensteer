import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  browserSourceNeedsUpdate,
  chromeConnectOrigins,
  chromeConnectPageUrl,
  mutationIdempotencyKey,
  unwrapRpcResult,
  type HostClient,
} from "@opensteer/client/host";
import type { BrowserSourceId } from "@opensteer/core";
import type {
  BrowserSourcesState,
  BrowserSourcePairing,
  BrowserSourceSummary,
} from "@opensteer/protocol/browser-sources";
import type {
  DesktopExternalBrowserId,
  DesktopInstalledBrowser,
} from "@opensteer/protocol/desktop";
import { act, failureWords } from "../use-action.js";
import { useOptionalShell } from "../app-shell.js";
import { Icon } from "../icon.js";
import type { ChromeConnectEnvironment } from "./chrome-environment.js";

export type ConnectChromeClient = Pick<HostClient, "dispatch" | "rpc">;

const extensionsPage = "chrome://extensions";
/** Said in the Mac app where Chrome isn't installed: connecting works only inside Chrome. */
const chromeNeededSentence =
  "Connecting needs Google Chrome on this Mac. Install Chrome, then try again.";
const probeEveryMs = 1_500;
const pollEveryMs = 2_000;
const replaceUnsupported =
  "Update Opensteer on this computer to reconnect in place, or disconnect and add Chrome again.";

type Stage =
  | { readonly kind: "detecting" }
  | { readonly kind: "install" }
  | { readonly kind: "ready"; readonly detected: boolean }
  | { readonly kind: "working" }
  | {
      readonly kind: "waiting";
      /** The link a person can open themselves when no tab could be opened for them. */
      readonly link: string | null;
      readonly retry: (() => void) | null;
    }
  | { readonly kind: "expired" }
  | { readonly kind: "handed-off" }
  | { readonly kind: "connected"; readonly name: string };

/**
 * Connecting Chrome, wherever it starts: Settings, a sign-in card, the browser
 * toolbar, or the public page a link opens. It installs the extension when it
 * is missing, hands the one-use link to the extension's own connect tab, and
 * says Connected once the new Chrome appears.
 *
 * `client` is null only on the public page, which already holds its link and
 * cannot see the Deployment: it hands off and tells the person to go back.
 *
 * `replaceSourceId` reconnects a Chrome that is offline or outdated: the new
 * connection retires it and keeps its allowed sites. With `requireUpdate`, the
 * person reloads the extension first, and only a connection at the bundled
 * version counts. In the desktop app the person picks which installed browser
 * opens the page, defaulting to the one `targetName` names.
 */
export function ConnectChrome({
  bundledExtensionVersion = null,
  client,
  compact = false,
  environment,
  intro = null,
  invitation = null,
  onConnected,
  replaceSourceId = null,
  requireUpdate = false,
  sourcesState,
  targetName = null,
  linkExtensionDirectory = null,
}: {
  /** The extension version a reconnect must reach; read from the Host when not given. */
  readonly bundledExtensionVersion?: string | null;
  readonly sourcesState?: BrowserSourcesState | null;
  /** On the public page: the managed folder the desktop's local hand-off named. */
  readonly linkExtensionDirectory?: string | null;
  readonly client: ConnectChromeClient | null;
  readonly compact?: boolean;
  readonly environment: ChromeConnectEnvironment;
  /** Says why Chrome is needed, above the button; the install steps carry their own. */
  readonly intro?: string | null;
  readonly invitation?: string | null;
  readonly onConnected?: (source: BrowserSourceSummary) => void;
  /** The Chrome this connection replaces; it is retired and its sites carry over. */
  readonly replaceSourceId?: BrowserSourceId | null;
  /** The extension must be updated before reconnecting counts as done. */
  readonly requireUpdate?: boolean;
  /** The name of the Chrome being reconnected, to preselect its browser. */
  readonly targetName?: string | null;
}) {
  const [stage, setStage] = useState<Stage>(() =>
    environment.place === "chromium" ? { kind: "detecting" } : { detected: false, kind: "ready" },
  );
  const [error, setError] = useState<string | null>(null);
  const [elsewhere, setElsewhere] = useState<ElsewhereState>({ kind: "idle" });
  const [hostState, setHostState] = useState<BrowserSourcesState | null>(null);
  const hostStateRef = useRef<BrowserSourcesState | null>(null);
  const extensionDirectory = hostState?.extensionDirectory ?? null;
  const sourceState = useRef<Promise<void> | null>(null);
  const known = useRef<ReadonlySet<string> | null>(null);
  /** The links this panel made, matched exactly when the Host names them. */
  const pairingIds = useRef<ReadonlySet<string>>(new Set());
  // After a reconnect that came back outdated, that connection is the one to replace.
  const [replacedBy, setReplacedBy] = useState<BrowserSourceId | null>(null);
  const replaceTarget = replaceSourceId ? (replacedBy ?? replaceSourceId) : null;
  const replaceBlocked =
    replaceTarget !== null && hostState !== null && hostState.supportsReplaceSource !== true;
  const [stale, setStale] = useState<string | null>(null);
  const minimumVersion = bundledExtensionVersion ?? hostState?.bundledExtensionVersion ?? null;
  const updateFolder =
    client && (environment.hostHere || environment.place === "desktop") ? extensionDirectory : null;
  const verify = useRef({ minimumVersion, requireUpdate, updateFolder });
  verify.current = { minimumVersion, requireUpdate, updateFolder };
  const [watchUntil, setWatchUntil] = useState<number | null>(null);
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;
  const headingId = useId();
  const statusRef = useRef<HTMLParagraphElement>(null);
  const browserGroup = useId();
  const [browsers, setBrowsers] = useState<readonly DesktopInstalledBrowser[]>([]);
  const [browserId, setBrowserId] = useState<DesktopExternalBrowserId | null>(null);
  const browser = browsers.find(({ id }) => id === browserId) ?? null;

  // The desktop app can open the page in a browser other than the default one.
  useEffect(() => {
    if (environment.place !== "desktop" || !environment.listInstalledBrowsers) return;
    let active = true;
    void environment
      .listInstalledBrowsers()
      .then((found) => {
        if (!active) return;
        setBrowsers(found);
        setBrowserId((current) => current ?? preferredBrowser(found, targetName));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [environment, targetName]);

  useEffect(() => {
    known.current = null;
  }, [client]);

  useEffect(() => {
    let active = true;
    const receive = (state: BrowserSourcesState) => {
      if (!active) return;
      known.current ??= new Set(state.sources.map((source) => source.id));
      hostStateRef.current = state;
      setHostState(state);
    };
    sourceState.current = sourcesState
      ? Promise.resolve(receive(sourcesState))
      : client
        ? client.rpc["browser.sources.get"]({})
            .then(unwrapRpcResult)
            .then(receive)
            .catch(() => undefined)
        : null;
    return () => {
      active = false;
    };
  }, [client, sourcesState]);

  // Detection runs until the extension answers, so installing it in another
  // tab moves this one on by itself.
  const probing = stage.kind === "detecting" || stage.kind === "install";
  useEffect(() => {
    if (!probing) return;
    let active = true;
    let timer: number | undefined;
    const probe = async () => {
      const found = await environment.probeExtension();
      if (!active) return;
      if (found) {
        setStage((current) => ({
          detected: current.kind === "install",
          kind: "ready",
        }));
        return;
      }
      setStage((current) => (current.kind === "detecting" ? { kind: "install" } : current));
      timer = window.setTimeout(() => void probe(), probeEveryMs);
    };
    void probe();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [environment, probing]);

  // The extension pairs with the Host directly; the only sign here is the
  // Chrome this link created, connected. A Host that names the link is matched
  // on it exactly; an older one by a new id appearing, whatever else left the
  // list. A reconnect that must update counts only at the bundled version.
  useEffect(() => {
    if (!client || watchUntil === null) return;
    let active = true;
    const timer = window.setInterval(() => {
      if (Date.now() > watchUntil) {
        window.clearInterval(timer);
        setWatchUntil(null);
        setStage((current) => (current.kind === "waiting" ? { kind: "expired" } : current));
        return;
      }
      void client.rpc["browser.sources.get"]({})
        .then(unwrapRpcResult)
        .then((state) => {
          if (!active) return;
          const links = pairingIds.current;
          const added = state.sources.find(
            (source) =>
              source.connected &&
              (links.size > 0
                ? !!source.pairingId && links.has(source.pairingId)
                : !known.current?.has(source.id)),
          );
          if (!added) return;
          active = false;
          window.clearInterval(timer);
          setWatchUntil(null);
          setElsewhere({ kind: "idle" });
          const minimum = verify.current.minimumVersion ?? state.bundledExtensionVersion ?? null;
          if (verify.current.requireUpdate && browserSourceNeedsUpdate(added, minimum)) {
            known.current = new Set([...(known.current ?? []), added.id]);
            setReplacedBy(added.id);
            setStale(
              `That browser still connected with extension v${added.extensionVersion ?? ""}. Reload the unpacked extension${verify.current.updateFolder ? " from the folder above" : ""}, then reconnect again.`,
            );
            setStage({ detected: false, kind: "ready" });
            return;
          }
          setStage({ kind: "connected", name: added.name });
          onConnectedRef.current?.(added);
        })
        .catch(() => undefined);
    }, pollEveryMs);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [client, watchUntil]);

  useEffect(() => {
    if (stage.kind === "connected" || (stage.kind === "ready" && stage.detected)) {
      statusRef.current?.focus();
    }
  }, [stage]);

  const session = useOptionalShell()?.hostClient ?? null;
  /** Every action pairs afresh: a link is one-use and short-lived, so none is kept. */
  const pair = useCallback(async (): Promise<BrowserSourcePairing> => {
    if (!client) throw new Error("Go back to Opensteer and choose Connect Chrome again.");
    await sourceState.current;
    let state = hostStateRef.current;
    if (!state || !known.current) {
      state = unwrapRpcResult(await client.rpc["browser.sources.get"]({}));
      known.current ??= new Set(state.sources.map((source) => source.id));
    }
    // An older Host rejects a targeted re-pair; it never gets one.
    if (replaceTarget && state.supportsReplaceSource !== true) throw new Error(replaceUnsupported);
    const result = await client.dispatch({
      idempotencyKey: mutationIdempotencyKey("browser-source-pair"),
      ...(replaceTarget ? { replaceSourceId: replaceTarget } : {}),
      type: "browser.source.pair",
    });
    if (result.type !== "browser.source.pair") throw new Error("Opensteer answered unexpectedly.");
    if (result.pairing.pairingId) {
      pairingIds.current = new Set([...pairingIds.current, result.pairing.pairingId]);
    }
    setWatchUntil(Date.parse(result.pairing.expiresAt));
    return result.pairing;
  }, [client, replaceTarget]);

  const connect = async () => {
    setError(null);
    setStale(null);
    // The public page already holds its link and hands it straight over.
    if (!client) {
      if (!invitation) return;
      if (environment.openExtensionConnect(invitation)) {
        setStage({ kind: "handed-off" });
      } else {
        setError("Chrome blocked the tab. Allow pop-ups for this page, then try again.");
      }
      return;
    }
    setStage({ kind: "working" });
    try {
      const pairing = await act(
        session,
        { label: "connect Chrome", done: "connected", happened: "Chrome connected" },
        pair,
      );
      const origin = environment.hostHere
        ? chromeConnectOrigins(pairing).here
        : (chromeConnectOrigins(pairing).elsewhere ?? chromeConnectOrigins(pairing).here);
      // The desktop opens Chrome on this same computer, so that page can name
      // the folder it keeps current; a copied link may be opened anywhere.
      const pageLink = chromeConnectPageUrl(
        origin,
        pairing.invitation,
        environment.place === "desktop" && environment.hostHere ? extensionDirectory : null,
      );
      if (environment.place === "chromium") {
        const opened = environment.openExtensionConnect(pairing.invitation);
        setStage({
          kind: "waiting",
          link: null,
          retry: opened ? null : () => environment.openExtensionConnect(pairing.invitation),
        });
      } else if (environment.place === "desktop") {
        if ((await environment.openInChrome(pageLink, browser?.id)) === "no-chrome") {
          setWatchUntil(null);
          setError(chromeNeededSentence);
          setStage({ detected: false, kind: "ready" });
          return;
        }
        setStage({ kind: "waiting", link: pageLink, retry: null });
      } else {
        const copied = await environment.copy(pageLink);
        setStage({ kind: "waiting", link: copied ? null : pageLink, retry: null });
        if (!copied) setError("Couldn’t copy. Select the link below and copy it.");
      }
    } catch (reason) {
      setError(failureWords(reason));
      setStage({ detected: false, kind: "ready" });
    }
  };

  const copyElsewhere = async () => {
    if (!client) return;
    setElsewhere({ kind: "working" });
    try {
      const pairing = await act(
        session,
        { label: "connect Chrome", done: "connected", happened: "Chrome connected" },
        pair,
      );
      const origins = chromeConnectOrigins(pairing);
      const origin = origins.elsewhere ?? origins.here;
      const link = chromeConnectPageUrl(origin, pairing.invitation);
      const copied = await environment.copy(link);
      setElsewhere({ copied, kind: "copied", link, remote: origins.elsewhere !== null });
    } catch (reason) {
      setElsewhere({ kind: "failed", message: failureWords(reason) ?? "" });
    }
  };

  let body: ReactNode;
  switch (stage.kind) {
    case "detecting":
      body = (
        <p className="connect-chrome__status" role="status">
          <span aria-hidden className="spinner" /> Checking Chrome…
        </p>
      );
      break;
    case "install":
      body = (
        <InstallSteps
          compact={compact}
          publicPage={client === null}
          environment={environment}
          extensionDirectory={
            client
              ? environment.hostHere || environment.place === "desktop"
                ? extensionDirectory
                : null
              : linkExtensionDirectory
          }
        />
      );
      break;
    case "ready":
    case "working":
    case "expired":
      body = (
        <ReadyStep
          blocked={replaceBlocked}
          browser={browser}
          browserGroup={browserGroup}
          browsers={browsers}
          intro={intro}
          onBrowser={setBrowserId}
          reconnect={replaceSourceId !== null}
          busy={stage.kind === "working"}
          detected={stage.kind === "ready" && stage.detected}
          expired={stage.kind === "expired"}
          onConnect={() => void connect()}
          place={environment.place}
          publicPage={client === null}
          statusRef={statusRef}
        >
          {replaceBlocked ? (
            <p className="notice notice--warn" role="status">
              <Icon name="alert-circle" />
              <span>{replaceUnsupported}</span>
            </p>
          ) : requireUpdate ? (
            <UpdateStep
              directory={updateFolder}
              environment={environment}
              version={minimumVersion}
            />
          ) : null}
          {stale ? (
            <p className="notice notice--warn" role="alert">
              <Icon name="alert-circle" />
              <span>{stale}</span>
            </p>
          ) : null}
        </ReadyStep>
      );
      break;
    case "waiting":
      body = (
        <div className="connect-chrome__waiting">
          <p className="connect-chrome__status" role="status">
            <span aria-hidden className="spinner" />
            {waitingSentence(environment.place, stage.retry !== null, browser?.name ?? null)}
          </p>
          {stage.retry ? (
            <button className="btn btn--small" onClick={stage.retry} type="button">
              Open the Chrome tab
            </button>
          ) : null}
          {stage.link ? (
            <>
              {environment.place === "desktop" ? (
                <p className="connect-chrome__hint">
                  {browser
                    ? `If ${browser.name} didn’t open, copy this link into it.`
                    : "If Chrome didn’t open, copy this link into Chrome."}{" "}
                  It works once, for 15 minutes.
                </p>
              ) : null}
              <LinkField link={stage.link} />
            </>
          ) : null}
        </div>
      );
      break;
    case "handed-off":
      body = (
        <p className="connect-chrome__status connect-chrome__status--done" role="status">
          <Icon name="check-circle" />
          Finish in the Chrome tab that opened. When it says Connected, return to Opensteer.
        </p>
      );
      break;
    case "connected":
      body = (
        <p
          className="connect-chrome__status connect-chrome__status--done"
          ref={statusRef}
          role="status"
          tabIndex={-1}
        >
          <Icon name="check-circle" />
          Connected {stage.name}.
        </p>
      );
      break;
  }

  const showElsewhere =
    client !== null && !compact && !replaceBlocked && stage.kind !== "connected";
  return (
    <section
      aria-labelledby={compact ? undefined : headingId}
      aria-label={compact ? "Connect Chrome" : undefined}
      className={compact ? "connect-chrome connect-chrome--compact" : "connect-chrome"}
    >
      {compact ? null : (
        <h3 className="visually-hidden" id={headingId}>
          Connect Chrome
        </h3>
      )}
      {body}
      {error ? (
        <p className="notice notice--error" role="alert">
          <Icon name="alert-circle" />
          <span>{error}</span>
        </p>
      ) : null}
      {showElsewhere ? (
        <ElsewhereRow onCopy={() => void copyElsewhere()} state={elsewhere} />
      ) : null}
    </section>
  );
}

/** The installed browser `targetName` names (the longest match wins), else Chrome, else the first. */
function preferredBrowser(
  browsers: readonly DesktopInstalledBrowser[],
  targetName: string | null,
): DesktopExternalBrowserId | null {
  const target = targetName?.toLowerCase() ?? "";
  const named = browsers
    .filter(({ name }) => target.includes(name.toLowerCase()))
    .sort((left, right) => right.name.length - left.name.length)[0];
  return (named ?? browsers.find(({ id }) => id === "chrome") ?? browsers[0])?.id ?? null;
}

function waitingSentence(
  place: ChromeConnectEnvironment["place"],
  blocked: boolean,
  browserName: string | null,
): string {
  if (blocked) return "Chrome blocked the tab. Open it to finish.";
  if (place === "chromium") return "Finish in the Chrome tab that opened. This updates by itself.";
  if (place === "desktop") return `Finish in ${browserName ?? "Chrome"}. This updates by itself.`;
  return "Link copied. Paste it into Chrome on this computer. This updates by itself.";
}

/* ---- Ready: one button, named for what it does here ---- */

function ReadyStep({
  blocked,
  browser,
  browserGroup,
  browsers,
  busy,
  children,
  detected,
  expired,
  intro,
  onBrowser,
  onConnect,
  place,
  publicPage,
  reconnect,
  statusRef,
}: {
  /** This Host can't reconnect in place; the button waits for an update. */
  readonly blocked: boolean;
  readonly browser: DesktopInstalledBrowser | null;
  readonly browserGroup: string;
  readonly browsers: readonly DesktopInstalledBrowser[];
  readonly busy: boolean;
  /** Notes that come before the button: an update to make first, or why it waits. */
  readonly children?: ReactNode;
  readonly detected: boolean;
  readonly expired: boolean;
  readonly intro: string | null;
  readonly onBrowser: (browser: DesktopExternalBrowserId) => void;
  readonly onConnect: () => void;
  readonly place: ChromeConnectEnvironment["place"];
  readonly publicPage: boolean;
  readonly reconnect: boolean;
  readonly statusRef: React.RefObject<HTMLParagraphElement | null>;
}) {
  if (place === "phone") {
    return (
      <p className="connect-chrome__lead">
        Connect Chrome from Opensteer on your computer. Chrome on a phone can’t share sign-ins.
      </p>
    );
  }
  if (place === "other-browser" && publicPage) {
    return (
      <p className="connect-chrome__lead">
        This step needs Chrome. Copy this page’s address and open it in Chrome on this computer.
      </p>
    );
  }
  const label =
    place === "chromium"
      ? reconnect
        ? "Reconnect"
        : "Connect Chrome"
      : place === "desktop"
        ? `Open in ${browser?.name ?? "Chrome"}`
        : "Copy link for Chrome";
  const hint =
    place === "chromium"
      ? publicPage
        ? "Chrome opens a tab to confirm, then closes it. If you use multiple profiles, open this link in the profile you want to connect."
        : "Chrome opens a tab to confirm, then closes it."
      : place === "desktop"
        ? browser
          ? `More than one ${browser.name} profile? Open it in the one that’s signed in.`
          : "Opens a page in Chrome to finish connecting."
        : "This browser can’t connect Chrome. Paste the link into Chrome on this computer.";
  return (
    <div className="connect-chrome__ready">
      {intro && !detected ? <p className="connect-chrome__lead">{intro}</p> : null}
      {detected ? (
        <p
          className="connect-chrome__status connect-chrome__status--done"
          ref={statusRef}
          role="status"
          tabIndex={-1}
        >
          <Icon name="check-circle" />
          Extension added.
        </p>
      ) : null}
      {expired ? (
        <p className="connect-chrome__status" role="status">
          That link expired. Connect again to get a new one.
        </p>
      ) : null}
      {children}
      {place === "desktop" && browsers.length > 1 ? (
        <fieldset className="connect-chrome__browsers">
          <legend className="visually-hidden">Open in</legend>
          <span aria-hidden className="connect-chrome__browsers-label">
            Open in
          </span>
          {browsers.map((option) => (
            <label className="connect-chrome__browser" key={option.id}>
              <input
                checked={option.id === browser?.id}
                className="visually-hidden"
                disabled={busy || blocked}
                name={browserGroup}
                onChange={() => onBrowser(option.id)}
                type="radio"
              />
              {option.name}
            </label>
          ))}
        </fieldset>
      ) : null}
      <div className="connect-chrome__action">
        <button
          className="btn btn--primary"
          disabled={busy || blocked}
          onClick={onConnect}
          type="button"
        >
          {busy ? <span aria-hidden className="spinner" /> : null}
          {label}
        </button>
        <p className="connect-chrome__hint">{hint}</p>
      </div>
    </div>
  );
}

/* ---- Update: reload the extension before reconnecting ---- */

function UpdateStep({
  directory,
  environment,
  version,
}: {
  readonly directory: string | null;
  readonly environment: ChromeConnectEnvironment;
  readonly version: string | null;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="connect-chrome__update">
      <p>
        Update the extension first{version ? ` to v${version}` : ""}. In{" "}
        <code>{extensionsPage}</code>, choose <strong>Reload</strong> on Opensteer
        {directory ? (
          <>
            , or <strong>Load unpacked</strong> and pick this folder:
          </>
        ) : (
          "."
        )}
      </p>
      {directory ? (
        <div className="connect-chrome__omnibox">
          <code>{directory}</code>
          <button
            className="btn btn--small btn--ghost"
            onClick={() => void environment.copy(directory).then(setCopied)}
            type="button"
          >
            <Icon name={copied ? "check" : "copy"} />
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      ) : null}
      <p className="connect-chrome__hint">Then reconnect. Opensteer checks the new version.</p>
    </div>
  );
}

/* ---- Install: three steps, each with the thing it asks for ---- */

function InstallSteps({
  compact,
  environment,
  extensionDirectory,
  publicPage,
}: {
  readonly compact: boolean;
  readonly environment: ChromeConnectEnvironment;
  readonly extensionDirectory: string | null;
  readonly publicPage: boolean;
}) {
  const [folderCopied, setFolderCopied] = useState(false);
  const [copied, setCopied] = useState<boolean | null>(null);
  const copy = async () => setCopied(await environment.copy(extensionsPage));
  return (
    <div className="connect-chrome__install">
      <p className="connect-chrome__lead">
        The Opensteer extension is missing or turned off in this {compact ? "Chrome" : "profile"}.
        Add it, or turn it on in Chrome’s extensions page.
      </p>
      <p className="connect-chrome__hint">
        If you use multiple profiles, open {publicPage ? "this link" : "Opensteer"} in the profile
        you want to connect.
      </p>
      <ol className="connect-chrome__steps">
        <li className="connect-chrome__step">
          <span aria-hidden className="connect-chrome__number">
            1
          </span>
          <div className="connect-chrome__step-body">
            {extensionDirectory ? (
              <>
                <p>
                  Choose <strong>Load unpacked</strong> and pick this folder:
                </p>
                <div className="connect-chrome__omnibox">
                  <code>{extensionDirectory}</code>
                  <button
                    className="btn btn--small btn--ghost"
                    type="button"
                    onClick={() => void environment.copy(extensionDirectory).then(setFolderCopied)}
                  >
                    <Icon name={folderCopied ? "check" : "copy"} />
                    {folderCopied ? "Copied" : "Copy"}
                  </button>
                </div>
                <p className="connect-chrome__hint">
                  In the folder picker, press ⌘⇧G to paste a path. Opensteer keeps this folder up to
                  date.
                </p>
              </>
            ) : (
              <>
                <p>Download the extension and unzip it.</p>
                <a className="btn btn--small" download href="/browser-extension.zip">
                  <Icon name="arrow-up" className="connect-chrome__download-icon" />
                  Download
                </a>
              </>
            )}
          </div>
        </li>
        <li className="connect-chrome__step">
          <span aria-hidden className="connect-chrome__number">
            2
          </span>
          <div className="connect-chrome__step-body">
            <p>Open a new tab and go to Chrome’s extensions page.</p>
            <div className="connect-chrome__omnibox">
              <code>{extensionsPage}</code>
              <button
                aria-label={`Copy ${extensionsPage}`}
                className="btn btn--small btn--ghost"
                onClick={() => void copy()}
                type="button"
              >
                <Icon name={copied ? "check" : "copy"} />
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
            <span aria-live="polite" className="visually-hidden">
              {copied === true
                ? "Copied. Paste it into Chrome’s address bar."
                : copied === false
                  ? "Couldn’t copy. Type chrome://extensions into the address bar."
                  : ""}
            </span>
          </div>
        </li>
        <li className="connect-chrome__step">
          <span aria-hidden className="connect-chrome__number">
            3
          </span>
          <div className="connect-chrome__step-body">
            <p>
              Turn on <strong>Developer mode</strong>, choose <strong>Load unpacked</strong>, and
              pick {extensionDirectory ? "the folder above" : "the unzipped folder"}.
            </p>
            <div aria-hidden className="connect-chrome__sketch">
              <span className="connect-chrome__sketch-button">Load unpacked</span>
              <span className="connect-chrome__sketch-toggle">
                Developer mode
                <span className="connect-chrome__sketch-switch" />
              </span>
            </div>
          </div>
        </li>
      </ol>
      <p className="connect-chrome__status" role="status">
        <span aria-hidden className="spinner" /> Looking for the extension. This moves on by itself.
      </p>
    </div>
  );
}

/* ---- Another computer or Chrome profile ---- */

type ElsewhereState =
  | { readonly kind: "idle" }
  | { readonly kind: "working" }
  | { readonly kind: "failed"; readonly message: string }
  | {
      readonly copied: boolean;
      readonly kind: "copied";
      readonly link: string;
      readonly remote: boolean;
    };

function ElsewhereRow({
  onCopy,
  state,
}: {
  readonly onCopy: () => void;
  readonly state: ElsewhereState;
}) {
  return (
    <div className="connect-chrome__elsewhere">
      <button
        className="connect-chrome__link"
        disabled={state.kind === "working"}
        onClick={onCopy}
        type="button"
      >
        <Icon name="copy" />
        Copy a link for Chrome on another computer or profile
      </button>
      <div aria-live="polite">
        {state.kind === "copied" ? (
          <>
            <p className="connect-chrome__hint">
              {state.copied ? "Link copied. " : "Copy this link. "}
              Open it in that Chrome within 15 minutes; it works once.
              {state.remote
                ? ""
                : " It only works on this computer. To connect Chrome on another computer, turn on Remote access in Settings › Account."}
            </p>
            {state.copied ? null : <LinkField link={state.link} />}
          </>
        ) : state.kind === "failed" ? (
          <p className="connect-chrome__hint connect-chrome__hint--error" role="alert">
            {state.message}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function LinkField({ link }: { readonly link: string }) {
  return (
    <input
      aria-label="Link for Chrome"
      className="text-input connect-chrome__link-field"
      onFocus={(event) => event.currentTarget.select()}
      readOnly
      spellCheck={false}
      value={link}
    />
  );
}
