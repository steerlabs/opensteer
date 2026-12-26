import { matchPath } from "react-router";
import { clientLoginId } from "@opensteer/core";
import { rememberSignedInAt } from "../account/signed-in-at.js";
import { initializeBrowserMessageOutbox } from "./message-outbox.js";
import { HostTransportError } from "@opensteer/client/connections";
import type { ClientLifecycle, HttpHostClientOptions } from "@opensteer/client/host";
import {
  HttpHostClient,
  createPersonalStreamCache,
  personalCacheFormat,
  type BrowserPreferencesStorage,
  type WebSocketClient,
} from "@opensteer/client/host";
import { desktopBridge } from "../desktop/desktop-bridge.js";
import { desktopPresenceProver } from "./desktop-presence.js";
import type { DesktopMediaPortOpener } from "../media/media-viewer-client.js";
import {
  disposeWebMediaViewer,
  registerDesktopMediaPortOpener,
} from "../media/media-viewer-registry.js";
import { browserClientLifecycle } from "./browser-lifecycle.js";
import {
  checkpointDatabaseName,
  checkpointSessionMarker,
  dropOtherCheckpointFormats,
  indexedDbCheckpointStorage,
  keepCheckpointSession,
} from "./personal-checkpoint-storage.js";

export interface BrowserHostClientOptions {
  readonly desktopMedia?: boolean;
  readonly authorityKey?: string;
  /** The browser can open its own origin's socket while learning which Home is there. */
  readonly discovery?: Promise<string | undefined>;
  readonly presentation?: import("@opensteer/client/connections").ConnectionPresentation;
  readonly assetRoute?: HttpHostClientOptions["assetRoute"];
  readonly passkeys?: HttpHostClientOptions["passkeys"];
  readonly iphoneSetup?: HttpHostClientOptions["iphoneSetup"];
  readonly capabilities: Exclude<HttpHostClientOptions["capabilities"], undefined>;
  readonly currentApiVersion?: HttpHostClientOptions["currentApiVersion"];
  /** The Desktop renderer attaches to a selected Deployment rather than to the
   * origin that served this bundle. */
  readonly baseUrl?: string;
  /** Whose saved copy this client keeps, where the Host's session can't tell; null keeps none. */
  readonly savedCopy?: string | null;
  /** Settles once a Host still starting is there to be asked; until then its copy is shown. */
  readonly arrival?: Promise<unknown>;
  readonly fetch?: typeof globalThis.fetch;
  readonly pacedUploads?: HttpHostClientOptions["pacedUploads"];
  readonly realtimeLiveness?: HttpHostClientOptions["realtimeLiveness"];
  /** The Desktop renderer states how long its hidden sockets last; a browser tab cannot. */
  readonly lifecycle?: ClientLifecycle;
  readonly webSocketFactory?: (url: string) => WebSocketClient;
  readonly openMediaPort?: DesktopMediaPortOpener;
}

/**
 * The Host client with this browser's capabilities supplied: the origin it was
 * served from and the document's own lifecycle. The shared
 * client reads none of these itself — a React Native bundle has no document —
 * so this is the one place the web app hands them over.
 */
export function createBrowserHostClient(options: BrowserHostClientOptions): HttpHostClient {
  const baseUrl = options.baseUrl ?? window.location.origin;
  const origin = new URL(baseUrl).origin;
  // The format before per-scope keys lived in this tab's sessionStorage; it is dropped, not read.
  for (const key of Object.keys(window.sessionStorage))
    if (key.startsWith("opensteer.personal-stream.v")) window.sessionStorage.removeItem(key);
  void dropOtherCheckpointFormats(personalCacheFormat, origin);
  // Saved private state is kept and read only under the session the Host last confirmed here.
  const { arrival, discovery, savedCopy } = options;
  let authorityKey = options.authorityKey;
  const ready =
    arrival ??
    discovery?.then((key) => {
      authorityKey = key;
    });
  let here = !ready;
  // An origin holds no "#", so no copy is another origin's.
  const place = savedCopy ? `${origin}#${savedCopy}` : origin;
  const session = checkpointSessionMarker(place);
  const savedState =
    typeof indexedDB === "undefined" || savedCopy === null
      ? undefined
      : indexedDbCheckpointStorage(
          checkpointDatabaseName(personalCacheFormat, place),
          session.current,
          session.holds,
        );
  const streamCache = savedState === undefined ? undefined : createPersonalStreamCache(savedState);
  function clientScope() {
    // The session saved may not be the one the Host answers with, so nothing is queued under it.
    if (!here) return null;
    const snapshot = client.getSnapshot();
    return snapshot.deploymentId && snapshot.user && snapshot.sessionId
      ? {
          authorityKey: authorityKey ?? options.baseUrl ?? window.location.origin,
          deploymentId: snapshot.deploymentId,
          viewerId: snapshot.user.id,
          loginId: clientLoginId(snapshot.sessionId),
        }
      : null;
  }
  const client: HttpHostClient = new HttpHostClient({
    ...(options.assetRoute ? { assetRoute: options.assetRoute } : {}),
    ...(options.desktopMedia ? { desktopMedia: true } : {}),
    ...(options.presentation ? { presentation: options.presentation } : {}),
    clientScope,
    presence: desktopPresenceProver(desktopBridge, () => client.getSnapshot().deploymentId),
    ...(options.passkeys ? { passkeys: options.passkeys } : {}),
    ...(options.iphoneSetup ? { iphoneSetup: options.iphoneSetup } : {}),
    capabilities: options.capabilities ?? null,
    ...(options.currentApiVersion ? { currentApiVersion: options.currentApiVersion } : {}),
    baseUrl,
    ...(streamCache ? { streamCache, savedStart: "immediate" as const } : {}),
    ...(arrival ? { prepareSocket: () => arrival } : {}),
    ...(discovery ? { beforeAttach: ready } : {}),
    ...(ready
      ? { fetch: onceHere(ready, options.fetch ?? globalThis.fetch.bind(globalThis)) }
      : options.fetch
        ? { fetch: options.fetch }
        : {}),
    ...(options.pacedUploads ? { pacedUploads: true } : {}),
    ...(options.realtimeLiveness ? { realtimeLiveness: options.realtimeLiveness } : {}),
    lifecycle: options.lifecycle ?? browserClientLifecycle(),
    browserPreferencesStorage,
    reportRealtimeFrame: (record) =>
      void desktopBridge()
        ?.reportRealtimeDiagnostic?.(record)
        .catch(() => undefined),
    viewerPlatform: /Mac|iPhone|iPad|iPod/u.test(navigator.platform) ? "mac" : "pc",
    origin: { app: desktopBridge() ? "desktop" : "web", device: browserDevice() },
    ...(options.webSocketFactory ? { webSocketFactory: options.webSocketFactory } : {}),
  });
  void ready?.then(() => {
    here = true;
    // A saved session may have arrived first. Restore its local outbox even when offline.
    if (discovery) client.connection.setLocalScope(clientScope());
  });
  if (options.openMediaPort) {
    registerDesktopMediaPortOpener(client, options.openMediaPort);
  }
  const baseDispose = client.dispose.bind(client);
  client.dispose = () => {
    disposeWebMediaViewer(client);
    baseDispose();
  };
  initializeBrowserMessageOutbox(client);
  if (savedCopy !== null) keepCheckpointSession(client, session, savedState);
  const { authorityKey } = options;
  // The page this Opensteer served; the desktop app signs in through its account.
  if (authorityKey && options.baseUrl === undefined)
    client.connection.subscribe(() => {
      if (client.connection.getSnapshot().phase === "ready") rememberSignedInAt(authorityKey);
    });
  window.addEventListener("pagehide", () => client.flushSavedState());
  // A task link already names the selected scope. Include it in client.attach while the
  // workspace waits for the shell. ThreadView takes over the same selection when it mounts.
  const linked = matchPath("/tasks/:threadId", window.location.pathname);
  if (linked?.params.threadId) client.activateThread(linked.params.threadId);
  void client.load().catch(() => undefined);
  return client;
}

/** Reads the Host answers to a POST. */
const postedReads =
  /\/rpc\/(asset\.urls|file\.(open|search)|references\.resolve|thread\.(browserUsage\.get|messages\.list))$/u;

/**
 * Until its Host is here, what a view reads waits for it, so nothing opened meanwhile stays stale;
 * what acts is not sent at all, as when a connection drops, so nothing pressed happens later.
 */
function onceHere(arrival: Promise<unknown>, fetch: typeof globalThis.fetch) {
  let here = false;
  void arrival.then(() => (here = true));
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!here) {
      const { method, signal, url } = new Request(input, init);
      if (method !== "GET" && !postedReads.test(url)) throw new HostTransportError("unreachable");
      await arrival;
      signal.throwIfAborted();
    }
    return fetch(input, init);
  };
}

/** iPadOS reports itself as a Mac, so touch tells the two apart. */
function browserDevice(): "phone" | "tablet" | "computer" {
  const agent = navigator.userAgent;
  if (/iPad|Tablet/u.test(agent) || (/Macintosh/u.test(agent) && navigator.maxTouchPoints > 1))
    return "tablet";
  if (/Android/u.test(agent)) return /Mobile/u.test(agent) ? "phone" : "tablet";
  return /Mobi|iPhone|iPod/u.test(agent) ? "phone" : "computer";
}

/**
 * Browser preferences use device storage; old local history is removed at startup. Another
 * window of the app writing the same storage is heard through the browser's `storage` event,
 * which fires only in the windows that did not write.
 */
export const browserPreferencesStorage: BrowserPreferencesStorage = {
  keys: () => Object.keys(window.localStorage),
  getItem: (key) => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
  removeItem: (key) => window.localStorage.removeItem(key),
  subscribe: (listener) => {
    const heard = (event: StorageEvent) => {
      if (event.storageArea === window.localStorage) listener(event.key);
    };
    window.addEventListener("storage", heard);
    return () => window.removeEventListener("storage", heard);
  },
};
