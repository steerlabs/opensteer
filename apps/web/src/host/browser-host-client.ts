import { clientLoginId } from "@opensteer/core";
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
  type ClientLogin,
} from "./personal-checkpoint-storage.js";

export interface BrowserHostClientOptions {
  readonly desktopMedia?: boolean;
  readonly authorityKey?: string;
  readonly presentation?: import("@opensteer/client/connections").ConnectionPresentation;
  readonly assetRoute?: HttpHostClientOptions["assetRoute"];
  readonly passkeys?: HttpHostClientOptions["passkeys"];
  readonly iphoneSetup?: HttpHostClientOptions["iphoneSetup"];
  readonly capabilities: Exclude<HttpHostClientOptions["capabilities"], undefined>;
  readonly currentApiVersion?: HttpHostClientOptions["currentApiVersion"];
  /** The Desktop renderer attaches to a selected Deployment rather than to the
   * origin that served this bundle. */
  readonly baseUrl?: string;
  /** The desktop app's login this client is made under. A browser has only the Host's session. */
  readonly login?: ClientLogin;
  /** Settles once the Host may be asked anything; the socket opens after it. */
  readonly prepareSocket?: HttpHostClientOptions["prepareSocket"];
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
  const { login } = options;
  const session = checkpointSessionMarker(origin, Date.now, login);
  // Before the app named its logins, a message waited under the session alone. The first login
  // named since takes those over; a sign-out in between forgets that session, and them with it.
  const adoptsUnnamed = login
    ? login.name !== null && checkpointSessionMarker(origin).holds()
    : true;
  const savedState =
    typeof indexedDB === "undefined"
      ? undefined
      : indexedDbCheckpointStorage(
          checkpointDatabaseName(personalCacheFormat, origin),
          session.current,
          session.holds,
          login?.name,
        );
  const streamCache = savedState === undefined ? undefined : createPersonalStreamCache(savedState);
  const client = new HttpHostClient({
    ...(options.assetRoute ? { assetRoute: options.assetRoute } : {}),
    ...(options.desktopMedia ? { desktopMedia: true } : {}),
    ...(options.presentation ? { presentation: options.presentation } : {}),
    clientScope: () => {
      if (login && !login.stands()) return null;
      const snapshot = client.getSnapshot();
      return snapshot.deploymentId && snapshot.user && snapshot.sessionId
        ? {
            authorityKey: options.authorityKey ?? options.baseUrl ?? window.location.origin,
            deploymentId: snapshot.deploymentId,
            viewerId: snapshot.user.id,
            loginId: clientLoginId(snapshot.sessionId),
            ...(login ? { accountLoginId: login.name ?? "none" } : {}),
          }
        : null;
    },
    presence: desktopPresenceProver(desktopBridge, () => client.getSnapshot().deploymentId),
    ...(options.passkeys ? { passkeys: options.passkeys } : {}),
    ...(options.iphoneSetup ? { iphoneSetup: options.iphoneSetup } : {}),
    capabilities: options.capabilities ?? null,
    ...(options.currentApiVersion ? { currentApiVersion: options.currentApiVersion } : {}),
    baseUrl,
    ...(streamCache ? { streamCache, savedStart: "immediate" as const } : {}),
    ...(options.prepareSocket ? { prepareSocket: options.prepareSocket } : {}),
    ...(options.fetch ? { fetch: whileStanding(login, options.fetch) } : {}),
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
    ...(options.webSocketFactory
      ? { webSocketFactory: whileStanding(login, options.webSocketFactory) }
      : {}),
  });
  if (options.openMediaPort) {
    registerDesktopMediaPortOpener(client, options.openMediaPort);
  }
  const baseDispose = client.dispose.bind(client);
  client.dispose = () => {
    disposeWebMediaViewer(client);
    baseDispose();
  };
  initializeBrowserMessageOutbox(client, undefined, adoptsUnnamed);
  keepCheckpointSession(client, session, savedState);
  window.addEventListener("pagehide", () => client.flushSavedState());
  void client.load().catch(() => undefined);
  return client;
}

/** As when a connection drops, nothing leaves for a login the app no longer names. */
function whileStanding<Args extends unknown[], Result>(
  login: ClientLogin | undefined,
  send: (...args: Args) => Result,
): (...args: Args) => Result {
  return (...args) => {
    if (login && !login.stands()) throw new HostTransportError("unreachable");
    return send(...args);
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
