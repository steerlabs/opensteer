import { usePageVisible } from "../../ui-utils.js";
import { observePageVisibility, pageVisible } from "../../page-visibility.js";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { browserSourceNeedsUpdate, unwrapRpcResult, type HostClient } from "@opensteer/client/host";
import type { BrowserSourceId } from "@opensteer/core";
import type {
  BrowserSourcesState,
  BrowserSourceSummary,
} from "@opensteer/protocol/browser-sources";
import { Icon } from "../icon.js";
import type { ChromeConnectEnvironment } from "./chrome-environment.js";

export type ConnectChromeClient = Pick<HostClient, "dispatch" | "rpc">;

const extensionsPage = "chrome://extensions";
const probeEveryMs = 1_500;
const pollEveryMs = 2_000;

type Stage =
  | { readonly kind: "detecting" }
  | { readonly kind: "install" }
  | { readonly kind: "waiting-extension" }
  | { readonly kind: "connected"; readonly name: string };

/**
 * Connecting Chrome, wherever it starts: Settings, a sign-in card, the browser
 * toolbar, or Add a device. The Opensteer Chrome extension connects by itself
 * through Chrome Native Messaging once Opensteer is open and signed in on this
 * Mac, so this panel only guides installing or updating the extension and
 * watches `browser.sources.get` until the Chrome profile appears connected.
 */
export function ConnectChrome({
  bundledExtensionVersion = null,
  client,
  compact = false,
  environment,
  intro = null,
  invitation = null,
  onConnected,
  requestOwned = false,
  replaceSourceId = null,
  requireUpdate = false,
  sourcesState,
  linkExtensionDirectory = null,
}: {
  /** The extension version a reconnect must reach; read from the Host when not given. */
  readonly bundledExtensionVersion?: string | null;
  readonly sourcesState?: BrowserSourcesState | null;
  /** On a standalone page: the managed folder, if known. */
  readonly linkExtensionDirectory?: string | null;
  readonly client: ConnectChromeClient | null;
  readonly compact?: boolean;
  readonly environment: ChromeConnectEnvironment;
  /** Says why Chrome is needed, above the instructions. */
  readonly intro?: string | null;
  readonly invitation?: string | null;
  readonly onConnected?: (source: BrowserSourceSummary) => void;
  /** A Request closes on the exact pairing observed by the Home. */
  readonly requestOwned?: boolean;
  /** The Chrome being replaced or reconnected, when known. */
  readonly replaceSourceId?: BrowserSourceId | null;
  /** The extension must be updated before reconnecting counts as done. */
  readonly requireUpdate?: boolean;
  readonly targetName?: string | null;
}) {
  const [stage, setStage] = useState<Stage>(() =>
    environment.place === "chromium" ? { kind: "detecting" } : { kind: "install" },
  );
  const [handedOff, setHandedOff] = useState(false);
  const [popupBlocked, setPopupBlocked] = useState(false);
  const [hostState, setHostState] = useState<BrowserSourcesState | null>(sourcesState ?? null);
  const initialSources = useRef<BrowserSourcesState["sources"] | null>(null);
  const minimumVersion = bundledExtensionVersion ?? hostState?.bundledExtensionVersion ?? null;
  const extensionDirectory =
    (client
      ? environment.hostHere || environment.place === "desktop"
        ? (hostState?.extensionDirectory ?? null)
        : null
      : linkExtensionDirectory) ?? null;
  const verify = useRef({ minimumVersion, replaceSourceId, requireUpdate });
  verify.current = { minimumVersion, replaceSourceId, requireUpdate };
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;
  const headingId = useId();
  const statusRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    initialSources.current = null;
  }, [client]);

  useEffect(() => {
    let active = true;
    const receive = (state: BrowserSourcesState) => {
      if (!active) return;
      initialSources.current ??= state.sources;
      setHostState(state);
    };
    if (sourcesState) {
      receive(sourcesState);
    } else if (client) {
      void client.rpc["browser.sources.get"]({})
        .then(unwrapRpcResult)
        .then(receive)
        .catch(() => undefined);
    }
    return () => {
      active = false;
    };
  }, [client, sourcesState]);

  // Inside Chromium, detect whether the extension is already installed so we can
  // avoid showing the install steps when it is already present.
  const visible = usePageVisible();
  const probing = stage.kind === "detecting" || stage.kind === "install";
  useEffect(() => {
    if (environment.place !== "chromium" || !probing || !visible) return;
    let active = true;
    let timer: number | undefined;
    const probe = async () => {
      const found = await environment.probeExtension();
      if (!active) return;
      if (found) {
        setStage({ kind: "waiting-extension" });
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
  }, [environment, probing, visible]);

  // Watch for the extension to connect on its own.
  useEffect(() => {
    if (!client || requestOwned || stage.kind === "connected") return;
    let active = true;
    const poll = () => {
      void client.rpc["browser.sources.get"]({})
        .then(unwrapRpcResult)
        .then((state) => {
          if (!active) return;
          const initial = (initialSources.current ??= state.sources);
          const minimum = verify.current.minimumVersion ?? state.bundledExtensionVersion ?? null;
          const { requireUpdate, replaceSourceId } = verify.current;
          const target = state.sources.find((source) => source.id === replaceSourceId);
          const added = state.sources.find((source) => {
            if (!source.connected) return false;
            if (
              requireUpdate &&
              minimum &&
              (!source.extensionVersion || browserSourceNeedsUpdate(source, minimum))
            )
              return false;
            // A worker reload keeps the profile ID, even if polling missed the brief disconnect.
            if (target?.connected) return source.id === target.id;
            // Reinstalling can leave the old profile offline. Accept a fresh pairing, but
            // don't mistake a different saved profile coming online for the replacement.
            const previous = initial.find((item) => item.id === source.id);
            return replaceSourceId ? !previous : !previous?.connected;
          });
          if (!added) return;
          active = false;
          window.clearInterval(timer);
          setStage({ kind: "connected", name: added.name });
          onConnectedRef.current?.(added);
        })
        .catch(() => undefined);
    };
    let timer: number | undefined;
    const sync = () => {
      window.clearInterval(timer);
      if (active && pageVisible()) {
        poll();
        timer = window.setInterval(poll, pollEveryMs);
      }
    };
    if (pageVisible()) timer = window.setInterval(poll, pollEveryMs);
    const stop = observePageVisibility(sync);
    return () => {
      stop();
      active = false;
      window.clearInterval(timer);
    };
  }, [client, requestOwned, stage.kind]);

  useEffect(() => {
    if (stage.kind === "connected") {
      statusRef.current?.focus();
    }
  }, [stage]);

  let body: ReactNode;
  if (stage.kind === "connected") {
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
  } else if (environment.place === "phone") {
    body = (
      <p className="connect-chrome__lead">
        Install the Opensteer Chrome extension on a Mac signed in to Opensteer. Chrome on a phone
        can’t share sign-ins.
      </p>
    );
  } else if (requireUpdate) {
    body = (
      <div className="connect-chrome__ready">
        {intro ? <p className="connect-chrome__lead">{intro}</p> : null}
        <UpdateStep
          directory={extensionDirectory}
          environment={environment}
          version={minimumVersion}
        />
        {client ? (
          <p className="connect-chrome__status" role="status">
            <span aria-hidden className="spinner" /> Waiting for your browser to reconnect…
          </p>
        ) : null}
      </div>
    );
  } else if (stage.kind === "detecting") {
    body = (
      <p className="connect-chrome__status" role="status">
        <span aria-hidden className="spinner" /> Checking Chrome…
      </p>
    );
  } else if (stage.kind === "waiting-extension") {
    body = invitation ? (
      <div className="connect-chrome__ready">
        {intro ? <p className="connect-chrome__lead">{intro}</p> : null}
        <p className="connect-chrome__lead">
          {handedOff
            ? "Finish connecting in the new tab, then return to Opensteer."
            : "Open the extension tab to finish connecting this Chrome profile."}
        </p>
        <div className="connect-chrome__actions">
          <button
            className="btn btn--primary"
            onClick={() => {
              const opened = environment.openExtensionConnect(invitation);
              setHandedOff(opened);
              setPopupBlocked(!opened);
            }}
            type="button"
          >
            {handedOff ? "Open connect tab again" : "Connect Chrome"}
          </button>
        </div>
        {popupBlocked ? (
          <p className="connect-chrome__hint connect-chrome__hint--error" role="alert">
            Chrome blocked the new tab. Allow pop-ups for this page and try again.
          </p>
        ) : null}
      </div>
    ) : (
      <div className="connect-chrome__ready">
        {intro ? <p className="connect-chrome__lead">{intro}</p> : null}
        <p className="connect-chrome__lead">
          The extension is installed. Keep this browser open and sign in to Opensteer on this Mac.
        </p>
        <ReconnectHelp />
        {client ? (
          <p className="connect-chrome__status" role="status">
            <span aria-hidden className="spinner" /> Waiting for your browser to connect…
          </p>
        ) : null}
      </div>
    );
  } else {
    body = (
      <InstallSteps
        compact={compact}
        environment={environment}
        extensionDirectory={extensionDirectory}
        intro={intro}
        waiting={client !== null}
      />
    );
  }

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
    </section>
  );
}

function ReconnectHelp({ installed = true }: { readonly installed?: boolean }) {
  return (
    <details className="connect-chrome__help">
      <summary>{installed ? "Still waiting?" : "Already installed?"}</summary>
      <p>
        Older versions may need one reload. In <code>{extensionsPage}</code>, choose{" "}
        <strong>Reload</strong> on Opensteer.
      </p>
      <p>
        Open the Opensteer extension in your browser’s toolbar. If it says you’re disconnected,
        choose <strong>Try again</strong>.
      </p>
    </details>
  );
}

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
  if (!directory) {
    return (
      <div className="connect-chrome__ready">
        <p className="connect-chrome__lead">
          Update the extension{version ? ` to v${version}` : ""}. If you installed it from a ZIP,
          unzip the update into the same folder.
        </p>
        <a className="btn btn--small" download href="/browser-extension.zip">
          Download update
        </a>
        <ReconnectHelp />
      </div>
    );
  }
  return (
    <div className="connect-chrome__update">
      <p>
        Keep your browser open. Extensions loaded from Opensteer’s folder check every minute and
        update automatically.
      </p>
      <details className="connect-chrome__help">
        <summary>Still waiting?</summary>
        <p>
          In <code>{extensionsPage}</code>, choose <strong>Reload</strong> on Opensteer. If you
          installed a downloaded copy, choose <strong>Load unpacked</strong> and select this folder
          for automatic updates.
        </p>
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
        <p>
          If the extension says you’re disconnected, open it and choose <strong>Try again</strong>.
        </p>
      </details>
    </div>
  );
}

/* ---- Install: install the extension; it connects by itself ---- */

function InstallSteps({
  compact,
  environment,
  extensionDirectory,
  intro,
  waiting,
}: {
  readonly compact: boolean;
  readonly environment: ChromeConnectEnvironment;
  readonly extensionDirectory: string | null;
  readonly intro: string | null;
  readonly waiting: boolean;
}) {
  const [folderCopied, setFolderCopied] = useState(false);
  const [copied, setCopied] = useState<boolean | null>(null);
  const copy = async () => setCopied(await environment.copy(extensionsPage));
  return (
    <div className="connect-chrome__install">
      {intro ? <p className="connect-chrome__lead">{intro}</p> : null}
      <p className="connect-chrome__lead">
        Install the Opensteer Chrome extension on this Mac. It connects by itself while Opensteer is
        open and you’re signed in.
      </p>
      <ReconnectHelp installed={false} />
      {compact ? null : (
        <p className="connect-chrome__hint">
          If you use multiple Chrome profiles, install it in each profile you want to use.
        </p>
      )}
      <ol className="connect-chrome__steps">
        <li className="connect-chrome__step">
          <span aria-hidden className="connect-chrome__number">
            1
          </span>
          <div className="connect-chrome__step-body">
            {extensionDirectory ? (
              <>
                <p>Copy the extension folder path.</p>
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
            <p>In Chrome, open a new tab and go to Chrome’s extensions page.</p>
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
      {waiting ? (
        <p className="connect-chrome__status" role="status">
          <span aria-hidden className="spinner" /> Waiting for your browser to connect…
        </p>
      ) : null}
    </div>
  );
}
