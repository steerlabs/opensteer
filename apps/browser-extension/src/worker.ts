import { browserSiteDomain, browserSiteFromUrl } from "@opensteer/browser-source-wire/site";
import { isLoopbackHostname } from "@opensteer/browser-source-wire/frozen";
import {
  verifyBrowserSourceChallenge,
  verifyBrowserSourceRouteChanged,
} from "@opensteer/browser-source-wire/frozen";
import {
  BrowserExtensionInstallTypeSchema,
  browserSourceWireFloor,
  browserSourceWireCurrent,
  readHostMessage,
  maxBrowserSourceFrameBytes,
  type BrowserExtensionInstallType,
  type BrowserSourceClientFrame as BrowserSourceClientMessage,
  type BrowserSourceHostFrame as BrowserSourceHostMessage,
  type BrowserSourceStatus,
} from "@opensteer/browser-source-wire/frames";
import { listCookieSites, readSiteCookies } from "./cookies.js";
import {
  ConnectProblem,
  chooseDestination,
  readInvitation,
  requestNativeInvitation,
  requestPairing,
  websocketUrl,
} from "./host.js";
import {
  UiRequestSchema,
  type ConnectionState,
  type ConnectionView,
  type NativeConnectState,
  uiFailure,
  type Status,
  type UiRequest,
} from "./messages.js";
import { reloadWhenReplaced } from "./reload-when-replaced.js";
import {
  storageTurn,
  loadQuarantine,
  forgetQuarantine,
  addConnection,
  forgetDisconnects,
  loadConnection,
  loadConnections,
  mayConnectByItself,
  rememberDisconnect,
  removeConnection,
  restrictCredentialStorage,
  updateConnection,
  type Connection,
} from "./storage.js";

interface Link {
  readonly sourceId: string;
  backoffAttempt: number;
  bulkCopyNotifiedAt?: number | undefined;
  bulkCopySites?: Set<string> | undefined;
  generation: number;
  ready: boolean;
  moveUnconfirmed?: boolean;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  socket: WebSocket | null;
  state: ConnectionState;
  wire?: number | undefined;
}

interface Handshake {
  /** The nonce this socket's challenge sent; the Host signs it before or instead of its proof. */
  nonce: string | null;
  proofAccepted: boolean;
}

type HeldState =
  "ended" | "route-changed" | "update-required" | "host-outdated" | "different-opensteer";

const links = new Map<string, Link>();
let pairingInProgress = false;
/** Settles when the pairing in progress has ended. */
let pairingEnded: Promise<void> = Promise.resolve();
let nativeState: NativeConnectState = "idle";
let cachedInstallType: Promise<BrowserExtensionInstallType | undefined> | null = null;

function extensionVersion(): string | undefined {
  try {
    const version = chrome.runtime.getManifest?.().version?.trim();
    return version && version.length <= 64 ? version : undefined;
  } catch {
    return undefined;
  }
}

function extensionInstallType(): Promise<BrowserExtensionInstallType | undefined> {
  if (!cachedInstallType) {
    cachedInstallType = (async () => {
      try {
        const self = await chrome.management?.getSelf();
        const parsed = BrowserExtensionInstallTypeSchema.safeParse(self?.installType);
        return parsed.success ? parsed.data : undefined;
      } catch {
        return undefined;
      }
    })();
  }
  return cachedInstallType;
}

const attentionStates = new Set<ConnectionState>([
  "ended",
  "route-changed",
  "update-required",
  "host-outdated",
  "different-opensteer",
  "move-unconfirmed",
  "pairing-incomplete",
]);

let alertQueue: Promise<void> = Promise.resolve();

/**
 * Serializes badge and held-notification updates against current stored state
 * so out-of-order transitions can never leave a stale badge or recreate a
 * notification after recovery, removal, or re-pair.
 */
function reconcileAlerts(options?: {
  readonly clearSourceId?: string;
  readonly notifySourceId?: string;
  readonly pruneOrphans?: boolean;
}): Promise<void> {
  const run = async () => {
    const connections = await loadConnections();
    const byId = new Map<string, Connection>(connections.map((item) => [item.sourceId, item]));
    if (options?.clearSourceId && chrome.notifications) {
      await chrome.notifications
        .clear(`${heldNotificationPrefix}${options.clearSourceId}`)
        .catch(() => undefined);
    }
    if (options?.pruneOrphans && chrome.notifications?.getAll) {
      try {
        const active = await chrome.notifications.getAll();
        for (const id of Object.keys(active)) {
          if (!id.startsWith(heldNotificationPrefix)) continue;
          const sourceId = id.slice(heldNotificationPrefix.length);
          const connection = byId.get(sourceId);
          const state = connection ? displayState(connection) : null;
          if (!connection || !state || !heldNotificationCopy(connection.deploymentName, state)) {
            await chrome.notifications.clear(id).catch(() => undefined);
          }
        }
      } catch {
        // Notification inspection is best-effort.
      }
    }
    if (options?.notifySourceId && chrome.notifications) {
      const connection = byId.get(options.notifySourceId);
      const state = connection ? displayState(connection) : null;
      const copy =
        connection && state
          ? heldNotificationCopy(
              connection.deploymentName,
              state,
              state === "route-changed" ? await localComputerName() : undefined,
            )
          : null;
      if (connection && copy) {
        await chrome.notifications
          .create(`${heldNotificationPrefix}${connection.sourceId}`, {
            iconUrl: new URL("icons/icon-128.png", import.meta.url).href,
            message: copy.message,
            priority: 0,
            title: copy.title,
            type: "basic",
          })
          .catch(() => undefined);
      } else {
        await chrome.notifications
          .clear(`${heldNotificationPrefix}${options.notifySourceId}`)
          .catch(() => undefined);
      }
    }
    if (!chrome.action) return;
    try {
      let severity: "none" | "warn" | "bad" = "none";
      for (const connection of connections) {
        const state = displayState(connection);
        if (state === "ended") {
          severity = "bad";
          break;
        }
        if (state && attentionStates.has(state)) severity = "warn";
      }
      if (severity === "none") {
        await chrome.action.setBadgeText({ text: "" });
        return;
      }
      await chrome.action.setBadgeBackgroundColor({
        color: severity === "bad" ? "#e77e76" : "#dfb36b",
      });
      await chrome.action.setBadgeTextColor?.({ color: "#1b120e" });
      await chrome.action.setBadgeText({ text: "!" });
    } catch {
      // Badge APIs are best-effort across Chromium forks.
    }
  };
  const next = alertQueue.then(run, run);
  alertQueue = next.catch(() => undefined);
  return next;
}

function link(sourceId: string): Link {
  let existing = links.get(sourceId);
  if (!existing) {
    existing = {
      backoffAttempt: 0,
      generation: 0,
      ready: false,
      reconnectTimer: null,
      socket: null,
      sourceId,
      state: "connecting",
    };
    links.set(sourceId, existing);
  }
  return existing;
}

function hasWorkingConnection(connections: readonly Connection[]): boolean {
  return connections.some((connection) => {
    if (persistedState(connection) !== null) return false;
    const current = links.get(connection.sourceId);
    return current?.ready === true || current?.state === "connected";
  });
}

async function defaultChromeName(): Promise<string> {
  try {
    const { os } = await chrome.runtime.getPlatformInfo();
    const names: Record<string, string> = {
      cros: "Chrome on ChromeOS",
      linux: "Chrome on Linux",
      mac: "Chrome on Mac",
      win: "Chrome on Windows",
    };
    return names[os] ?? "Chrome";
  } catch {
    return "Chrome";
  }
}

async function connectAll(): Promise<void> {
  const connections = await loadConnections();
  for (const connection of connections) {
    const current = link(connection.sourceId);
    void connectLink(current).catch(() => {
      dropSocket(current, "offline");
      scheduleReconnect(current);
    });
  }
  if (
    connections.some(needsReplacement) ||
    connections.every((item) => persistedState(item) !== null)
  ) {
    await connectViaNativeHost();
    return;
  }
  if (hasWorkingConnection(connections)) return;
  // Give existing stored connections a short window to finish their handshake
  // before asking the desktop app for a new connection.
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    if (hasWorkingConnection(await loadConnections())) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!hasWorkingConnection(await loadConnections())) {
    await connectViaNativeHost();
  }
}

function clearReconnect(current: Link): void {
  if (current.reconnectTimer !== null) clearTimeout(current.reconnectTimer);
  current.reconnectTimer = null;
}

function scheduleReconnect(current: Link): void {
  if (persistedStates.has(current.state) || current.reconnectTimer !== null) return;
  if (!links.has(current.sourceId)) return;
  const delay = Math.min(60_000, 1_000 * 2 ** Math.min(current.backoffAttempt, 6));
  current.backoffAttempt += 1;
  current.reconnectTimer = setTimeout(() => {
    current.reconnectTimer = null;
    // A desktop restart can beat the alarm by a full minute.
    void checkForUpdate()
      .then(async (reloading) => {
        if (!reloading && links.get(current.sourceId) === current) await connectLink(current);
      })
      .catch(() => {
        dropSocket(current, "offline");
        scheduleReconnect(current);
      });
  }, delay);
}

/** Fences the current socket off; late frames from it are ignored by generation. */
function dropSocket(current: Link, state: ConnectionState, reason?: string): void {
  current.generation += 1;
  current.ready = false;
  current.bulkCopySites = undefined;
  current.wire = undefined;
  current.state = state;
  const socket = current.socket;
  current.socket = null;
  try {
    socket?.close(reason ? 1008 : 1000, reason);
  } catch {
    // Already closed; the generation fence still applies.
  }
}

const persistedStates = new Set<ConnectionState>(["ended", "route-changed", "update-required"]);
/**
 * Named, but still retrying: nothing secret leaves before the Host's proof, and
 * a Host updates itself, so these clear once the right, current Host answers.
 */
const retryingStates = new Set<ConnectionState>([
  "offline",
  "different-opensteer",
  "host-outdated",
]);

function persistedState(connection: Connection): HeldState | null {
  const held = connection.held;
  if (!held || !persistedStates.has(held.state)) return null;
  if (held.state === "update-required" && held.version !== browserSourceWireCurrent) return null;
  return held.state;
}

function needsEndCheck(connection: Connection): boolean {
  const held = connection.held;
  return held?.state === "ended" && held.endReason === undefined;
}

function needsReplacement(connection: Connection): boolean {
  return connection.held?.state === "ended" && connection.held.endReason === "upgrade";
}

// The popup, badge and notifications all distinguish automatic recovery from a real disconnect.
function displayState(connection: Connection): ConnectionState {
  const current = links.get(connection.sourceId);
  if (current?.moveUnconfirmed && connection.held?.state !== "ended") return "move-unconfirmed";
  if (connection.pending && !current?.ready) {
    return nativeState === "connecting" ? "connecting" : "pairing-incomplete";
  }
  if (needsReplacement(connection)) {
    return nativeState === "connecting" ? "connecting" : "waiting-for-desktop";
  }
  const live = current?.state ?? "connecting";
  if (needsEndCheck(connection)) return live === "ended" ? "connecting" : live;
  return persistedState(connection) ?? live;
}

function pause(
  current: Link,
  generation: number,
  state: "different-opensteer" | "host-outdated",
): void {
  if (generation !== current.generation) return;
  dropSocket(current, state, "Stopped by extension");
  void reconcileAlerts();
  scheduleReconnect(current);
}

async function connectLink(current: Link): Promise<void> {
  const connection = await loadConnection(current.sourceId);
  if (!connection) {
    current.state = "offline";
    return;
  }
  const held = persistedState(connection);
  if (held && !needsEndCheck(connection)) {
    current.state = held;
    void reconcileAlerts();
    return;
  }
  if (!held && connection.held !== undefined) {
    // A newer build than the one the Host refused may try again.
    await updateConnection(connection.sourceId, (item) => {
      const { held: _held, ...rest } = item;
      return { connection: rest, result: true };
    });
  }
  if (
    current.socket &&
    (current.socket.readyState === WebSocket.OPEN ||
      current.socket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }
  const generation = ++current.generation;
  // A retry Chrome makes by itself leaves an offline connection saying so
  // until one succeeds, rather than flickering through Connecting on every
  // attempt; an attempt someone asked for says it is connecting.
  if (!retryingStates.has(current.state)) current.state = "connecting";
  current.ready = false;
  let socket: WebSocket;
  try {
    socket = new WebSocket(websocketUrl(connection.origin));
  } catch {
    current.state = "offline";
    scheduleReconnect(current);
    return;
  }
  current.socket = socket;
  const handshake: Handshake = { nonce: null, proofAccepted: false };
  const readyTimer = setTimeout(
    () => reject(current, generation, "Opensteer did not finish"),
    15_000,
  );
  socket.addEventListener("open", () => {
    if (generation !== current.generation) return;
    handshake.nonce = crypto.randomUUID();
    try {
      send(current, generation, {
        nonce: handshake.nonce,
        origin: connection.origin,
        routeGeneration: connection.routeGeneration,
        sourceId: connection.sourceId,
        type: "source.challenge",
      });
    } catch {
      reject(current, generation, "Challenge failed");
    }
  });
  socket.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (generation !== current.generation) return;
    void receive(event.data, connection, current, generation, handshake)
      .then(() => {
        if (current.ready) clearTimeout(readyTimer);
      })
      .catch(() => reject(current, generation, "Invalid frame"));
  });
  const onClosed = (): void => {
    clearTimeout(readyTimer);
    if (generation !== current.generation) return;
    current.generation += 1;
    current.socket = null;
    current.ready = false;
    current.wire = undefined;
    current.state = "offline";
    // A failed check keeps the saved end intact. The next alarm can ask a newer Host.
    if (!needsEndCheck(connection)) scheduleReconnect(current);
  };
  socket.addEventListener("close", onClosed);
  socket.addEventListener("error", onClosed);
}

/** Sends on the socket of `generation` only; false when that socket is gone or replaced. */
function send(current: Link, generation: number, frame: BrowserSourceClientMessage): boolean {
  if (
    generation !== current.generation ||
    !current.socket ||
    current.socket.readyState !== WebSocket.OPEN
  ) {
    return false;
  }
  const payload = JSON.stringify(frame);
  const bytes = new TextEncoder().encode(payload).byteLength;
  if (bytes > maxBrowserSourceFrameBytes) {
    throw new RangeError("Frame too large");
  }
  current.socket.send(payload);
  return true;
}

function reject(current: Link, generation: number, reason: string): void {
  if (generation !== current.generation) return;
  dropSocket(current, "offline", reason);
  scheduleReconnect(current);
}

/** Save the refusal and its reason before deciding whether to retry, even across restarts. */
async function hold(
  connection: Connection,
  current: Link,
  generation: number,
  state: HeldState,
  endReason?: "upgrade" | "disconnected",
): Promise<void> {
  if (generation !== current.generation) return;
  clearReconnect(current);
  dropSocket(current, state, "Stopped by Opensteer");
  const marker: Partial<Connection> = {
    held: {
      state,
      ...(state === "update-required" ? { version: browserSourceWireCurrent } : {}),
      ...(endReason ? { endReason } : {}),
    },
  };
  const changed = await updateConnection(
    connection.sourceId,
    (item) => ({
      connection: { ...item, ...marker },
      result: item.held?.state !== state,
    }),
    connection.token,
  );
  if (state === "ended" && endReason !== "disconnected")
    await reconcileAlerts({ clearSourceId: connection.sourceId });
  else
    await reconcileAlerts(changed === true ? { notifySourceId: connection.sourceId } : undefined);
}

/** Which side has to update: only the older one can fix a version refusal. */
function refusal(error: Extract<BrowserSourceHostMessage, { type: "source.error" }>): HeldState {
  if (error.code === "source-unauthorized") return "ended";
  if (error.code === "route-changed") return "route-changed";
  return error.supportedVersion < browserSourceWireCurrent ? "host-outdated" : "update-required";
}

async function receive(
  raw: unknown,
  connection: Connection,
  current: Link,
  generation: number,
  handshake: Handshake,
): Promise<void> {
  if (
    typeof raw !== "string" ||
    new TextEncoder().encode(raw).byteLength > maxBrowserSourceFrameBytes
  ) {
    reject(current, generation, "Invalid frame");
    return;
  }
  const message = readHostMessage(raw);
  if (!message) {
    reject(current, generation, "Invalid frame");
    return;
  }
  if (message.type === "unknown") return;
  const checking = needsEndCheck(connection);
  if (
    checking &&
    message.type !== "source.proof" &&
    !(
      handshake.proofAccepted &&
      message.type === "source.error" &&
      message.code === "source-unauthorized"
    )
  ) {
    // No alternate response, including ready or a changed route, can turn an end into access.
    dropSocket(current, "offline");
    return;
  }
  if (message.type === "source.error") {
    // Anyone answering on this address could send an error; only a Host that
    // proved the pinned identity may end or pause the connection. A Host that
    // no longer serves this address cannot prove it, so it signs the notice
    // over this socket's challenge instead.
    if (!handshake.proofAccepted) {
      const signedRouteChange =
        message.code === "route-changed" &&
        message.signature !== undefined &&
        handshake.nonce !== null &&
        verifyBrowserSourceRouteChanged({
          authority: { publicKey: { algorithm: "Ed25519", spki: connection.publicKey } },
          nonce: handshake.nonce,
          origin: connection.origin,
          routeGeneration: connection.routeGeneration,
          signature: message.signature,
          sourceId: connection.sourceId,
        });
      if (signedRouteChange) await hold(connection, current, generation, "route-changed");
      else reject(current, generation, "Proof required");
      return;
    }
    const refused = refusal(message);
    if (refused === "host-outdated") pause(current, generation, refused);
    else if (message.code !== "source-unauthorized") {
      await hold(connection, current, generation, refused);
    } else if (!message.connectAgain) {
      await hold(connection, current, generation, "ended", "disconnected");
    } else if (checking) {
      await hold(connection, current, generation, "ended", "upgrade");
      await connectViaNativeHost();
    } else {
      // Older Hosts also sent connectAgain for deliberate disconnects. Only source.check
      // verifies that a migration retired this profile. Persist the pending check first.
      await hold(connection, current, generation, "ended");
      await connectLink(current);
    }
    return;
  }
  if (message.type === "source.proof") {
    if (
      !handshake.nonce ||
      handshake.proofAccepted ||
      message.nonce !== handshake.nonce ||
      !verifyBrowserSourceChallenge({
        authority: { publicKey: { algorithm: "Ed25519", spki: connection.publicKey } },
        nonce: message.nonce,
        origin: connection.origin,
        routeGeneration: connection.routeGeneration,
        signature: message.signature,
        sourceId: connection.sourceId,
      })
    ) {
      pause(current, generation, "different-opensteer");
      return;
    }
    handshake.nonce = null;
    handshake.proofAccepted = true;
    const negotiated = message.wire ?? 4;
    if (checking) {
      if (negotiated < 5 || negotiated > browserSourceWireCurrent) dropSocket(current, "offline");
      else
        send(current, generation, {
          type: "source.check",
          sourceId: connection.sourceId,
          token: connection.token,
        });
      return;
    }
    if (negotiated < browserSourceWireFloor) {
      pause(current, generation, "host-outdated");
      return;
    }
    if (negotiated > browserSourceWireCurrent) {
      await hold(connection, current, generation, "update-required");
      return;
    }
    current.wire = negotiated;
    const version = negotiated >= 5 ? extensionVersion() : undefined;
    const installType = negotiated >= 5 ? await extensionInstallType() : undefined;
    send(current, generation, {
      ...(negotiated >= 5 ? { canConnectAgain: true, canListSites: true } : {}),
      ...(version ? { extensionVersion: version } : {}),
      ...(installType ? { installType } : {}),
      sourceId: connection.sourceId,
      token: connection.token,
      type: "source.hello",
      version: negotiated,
    });
    return;
  }
  if (!handshake.proofAccepted) {
    reject(current, generation, "Proof required");
    return;
  }
  if (message.type === "ping") {
    send(current, generation, { nonce: message.nonce, type: "pong" });
    return;
  }
  if (message.type === "source.ready") {
    if (message.sourceId !== connection.sourceId) {
      reject(current, generation, "Wrong connection");
      return;
    }
    if (current.generation !== generation) return;
    current.ready = true;
    current.moveUnconfirmed = false;
    current.state = "connected";
    current.backoffAttempt = 0;
    void reconcileAlerts({ clearSourceId: connection.sourceId });
    return;
  }
  if (!current.ready) {
    reject(current, generation, "Not ready");
    return;
  }
  if (message.type === "source.inspect") {
    const status = await inspectSite(connection.sourceId, message.site);
    send(current, generation, {
      operationId: message.operationId,
      status,
      type: "source.inspect.result",
    });
    return;
  }
  if (message.type === "source.sites") {
    const sites = await listShareableSites(connection);
    if (
      send(current, generation, {
        operationId: message.operationId,
        sites,
        type: "source.sites.result",
      }) &&
      sites.length > 0
    ) {
      current.bulkCopySites = new Set(sites);
      current.bulkCopyNotifiedAt = Date.now();
      notifyCopyStarted(connection, sites.length);
    }
    return;
  }
  if (message.type !== "source.export") return;
  try {
    await exportSite(connection, current, generation, message.site, message.operationId);
  } catch {
    send(current, generation, {
      operationId: message.operationId,
      result: { status: "unsupported" },
      type: "source.export.result",
    });
  }
}

type Gate = Exclude<BrowserSourceStatus, "available" | "no-state" | "too-large"> | null;

function siteDomainOf(origin: string): string | null {
  try {
    return browserSiteDomain(browserSiteFromUrl(origin));
  } catch {
    return null;
  }
}

async function loadExcludedDomains(): Promise<Set<string>> {
  const excluded = new Set<string>();
  for (const connection of await loadConnections()) {
    for (const origin of connection.excludedOrigins) {
      const domain = origin === undefined ? null : siteDomainOf(origin);
      if (domain !== null) excluded.add(domain);
    }
  }
  return excluded;
}

/**
 * Sites Chrome never shares. Loopback carries every local service's cookies,
 * and an Opensteer's own site would sign an agent in to Opensteer itself,
 * where it could approve its own requests. Scheme is ignored on purpose: the
 * same cookies can reach http and https.
 */
async function refusedSite(domain: string): Promise<boolean> {
  if (isLoopbackHostname(domain)) return true;
  return (await loadExcludedDomains()).has(domain);
}

/** The checks that come before any cookie is read, in the order the spec names them. */
async function gate(connection: Connection, site: string): Promise<Gate> {
  let domain: string;
  try {
    // Throws for anything that is not a registrable site, public suffixes included.
    domain = browserSiteDomain(site);
  } catch {
    return "unsupported";
  }
  if (await refusedSite(domain)) return "unsupported";
  if (connection.stoppedSites.includes(site)) return "stopped";
  if (!(await chrome.permissions.contains({ origins: [`${site}/*`] }))) return "chrome-blocked";
  return null;
}

async function listShareableSites(pinned: Connection): Promise<string[]> {
  try {
    const connection = await loadConnection(pinned.sourceId);
    if (!connection || connection.token !== pinned.token) return [];
    const stopped = new Set(connection.stoppedSites);
    const excludedDomains = await loadExcludedDomains();
    const candidates = await listCookieSites();
    const shareable: string[] = [];
    for (const site of candidates) {
      if (shareable.length >= 2_000) break;
      if (stopped.has(site)) continue;
      let domain: string;
      try {
        domain = browserSiteDomain(site);
      } catch {
        continue;
      }
      if (isLoopbackHostname(domain) || excludedDomains.has(domain)) continue;
      if (!(await chrome.permissions.contains({ origins: [`${site}/*`] }))) continue;
      shareable.push(site);
    }
    return shareable;
  } catch {
    return [];
  }
}

async function inspectSite(sourceId: string, site: string): Promise<BrowserSourceStatus> {
  try {
    const connection = await loadConnection(sourceId);
    if (!connection) return "unsupported";
    const blocked = await gate(connection, site);
    if (blocked) return blocked;
    const cookies = await readSiteCookies(site);
    return cookies.status === "exported" ? "available" : cookies.status;
  } catch {
    return "unsupported";
  }
}

/**
 * True when Chrome's "On specific sites" host access leaves out the non-HTTPS or subdomain
 * patterns that Chrome checks before returning non-Secure or subdomain cookies.
 */
async function hasLimitedSiteAccess(site: string): Promise<boolean> {
  let domain: string;
  try {
    domain = browserSiteDomain(site);
  } catch {
    return false;
  }
  const origins = site.startsWith("https://")
    ? [`http://${domain}/*`, `https://*.${domain}/*`, `http://*.${domain}/*`]
    : [`http://*.${domain}/*`];
  try {
    return !(await chrome.permissions.contains({ origins }));
  } catch {
    return false;
  }
}

async function exportSite(
  pinned: Connection,
  current: Link,
  generation: number,
  site: string,
  operationId: string,
): Promise<void> {
  const reply = (
    status: Exclude<BrowserSourceStatus, "available">,
    partialPermissions = false,
  ): void => {
    send(current, generation, {
      operationId,
      result: { status, ...(partialPermissions ? { partialPermissions: true as const } : {}) },
      type: "source.export.result",
    });
  };
  const connection = await loadConnection(pinned.sourceId);
  if (!connection || connection.token !== pinned.token) {
    reply("unsupported");
    return;
  }
  const blocked = await gate(connection, site).catch((): Gate => "unsupported");
  if (blocked) {
    reply(blocked);
    return;
  }
  const partialPermissions = (current.wire ?? 4) >= 5 ? await hasLimitedSiteAccess(site) : false;
  const cookies = await readSiteCookies(site);
  if (cookies.status !== "exported") {
    reply(cookies.status, cookies.status === "no-state" && partialPermissions);
    return;
  }
  const frame: BrowserSourceClientMessage = {
    operationId,
    result: {
      ...cookies,
      ...(partialPermissions ? { partialPermissions: true as const } : {}),
    },
    type: "source.export.result",
  };
  if (new TextEncoder().encode(JSON.stringify(frame)).byteLength > maxBrowserSourceFrameBytes) {
    reply("too-large");
    return;
  }
  // Record durably before any cookies leave; a stopped or replaced socket sends nothing.
  const now = Date.now();
  const recorded = await updateConnection(
    connection.sourceId,
    (item): { connection: Connection; result: "stopped" | "again" | number } | null => {
      if (item.stoppedSites.includes(site)) return { connection: item, result: "stopped" };
      const previous = item.sharedSites[site];
      if (generation !== current.generation || !current.ready) return null;
      if (previous) {
        return {
          connection: {
            ...item,
            sharedSites: { ...item.sharedSites, [site]: { ...previous, lastSharedAt: now } },
          },
          result: "again",
        };
      }
      const nextSharedSites = {
        ...item.sharedSites,
        [site]: { firstSharedAt: now, lastSharedAt: now },
      };
      const firstToday = Object.values(nextSharedSites).filter(
        (entry) => entry.firstSharedAt >= now - bulkCopyWindowMs,
      ).length;
      return { connection: { ...item, sharedSites: nextSharedSites }, result: firstToday };
    },
    connection.token,
  );
  if (recorded === "stopped") {
    reply(recorded);
    return;
  }
  if (recorded === null) {
    reply("unsupported");
    return;
  }
  const final = await loadConnection(connection.sourceId);
  if (!final || final.token !== connection.token || final.stoppedSites.includes(site)) {
    reply(final?.stoppedSites.includes(site) ? "stopped" : "unsupported");
    return;
  }
  if (!send(current, generation, frame)) return;
  if (current.bulkCopySites?.delete(site) || typeof recorded !== "number") return;
  if (recorded > bulkCopyThreshold) {
    if (!current.bulkCopyNotifiedAt || now - current.bulkCopyNotifiedAt >= bulkCopyWindowMs) {
      current.bulkCopyNotifiedAt = now;
      notifyCopyStarted(connection, recorded);
    }
  } else {
    await notifyFirstShare(connection, site).catch(() => undefined);
  }
}

// ---- Notifications ----

const shareNotificationPrefix = "share\n";
const heldNotificationPrefix = "held\n";
const copyNotificationPrefix = "copy\n";
const bulkCopyThreshold = 20;
const bulkCopyWindowMs = 24 * 60 * 60 * 1_000;

function notifyCopyStarted(connection: Connection, count: number): void {
  if (!chrome.notifications) return;
  void chrome.notifications
    .create(`${copyNotificationPrefix}${connection.sourceId}`, {
      iconUrl: new URL("icons/icon-128.png", import.meta.url).href,
      message: "Opensteer is copying from this Chrome. Click to view shared sites or stop.",
      priority: 0,
      title: `Copying your sign-ins (${count} ${count === 1 ? "site" : "sites"})`,
      type: "basic",
    })
    .catch(() => undefined);
}

function popupPageUrl(): string {
  const manifestPopup = chrome.runtime.getManifest?.().action?.default_popup;
  return manifestPopup
    ? chrome.runtime.getURL(manifestPopup)
    : new URL("popup.html", import.meta.url).href;
}

async function localComputerName(): Promise<string> {
  try {
    const { os } = await chrome.runtime.getPlatformInfo();
    if (os === "mac") return "Mac";
    if (os === "win") return "Windows PC";
    if (os === "linux") return "Linux computer";
  } catch {
    // The notification also works without platform information.
  }
  return "computer";
}

function heldNotificationCopy(
  deploymentName: string,
  state: ConnectionState,
  computer = "computer",
): { readonly title: string; readonly message: string } | null {
  switch (state) {
    case "route-changed":
      return {
        title: `Reconnect Chrome to ${deploymentName}`,
        message: `Open Opensteer on this ${computer} and sign in so Chrome can reconnect.`,
      };
    case "update-required":
      return {
        title: "Update the Opensteer extension",
        message: `${deploymentName} requires a newer Opensteer extension before Chrome can connect.`,
      };
    case "ended":
      return {
        title: `${deploymentName} disconnected this Chrome`,
        message: "To reconnect, open the Opensteer extension and choose Try again.",
      };
    default:
      return null;
  }
}

function siteHost(site: string): string {
  return browserSiteDomain(site);
}

async function notifyFirstShare(connection: Connection, site: string): Promise<void> {
  if (!chrome.notifications) return;
  await chrome.notifications.create(`${shareNotificationPrefix}${connection.sourceId}\n${site}`, {
    buttons: [{ title: "Stop sharing" }],
    iconUrl: new URL("icons/icon-128.png", import.meta.url).href,
    message: `Opensteer agents can now use ${siteHost(site)} as you. You can stop this any time.`,
    priority: 0,
    title: `${siteHost(site)} sign-in shared with ${connection.deploymentName}`,
    type: "basic",
  });
}

function parseShareNotification(id: string): { site: string; sourceId: string } | null {
  if (!id.startsWith(shareNotificationPrefix)) return null;
  const [sourceId, site] = id.slice(shareNotificationPrefix.length).split("\n");
  return sourceId && site ? { site, sourceId } : null;
}

chrome.notifications?.onClicked?.addListener((id) => {
  if (!id.startsWith(copyNotificationPrefix)) return;
  void chrome.notifications?.clear(id).catch(() => undefined);
  const openFallback = () => chrome.tabs.create({ url: popupPageUrl() });
  void (
    chrome.action?.openPopup ? chrome.action.openPopup().catch(openFallback) : openFallback()
  ).catch(() => undefined);
});

chrome.notifications?.onButtonClicked.addListener((id, buttonIndex) => {
  const target = parseShareNotification(id);
  if (!target || buttonIndex !== 0) return;
  void (async () => {
    const connection = await setSiteStopped(target.sourceId, target.site, true);
    await chrome.notifications?.clear(id);
    if (!connection) return;
    await chrome.notifications?.create(`stopped\n${target.sourceId}\n${target.site}`, {
      iconUrl: new URL("icons/icon-128.png", import.meta.url).href,
      message: `Share it again from the Opensteer button in Chrome's toolbar.`,
      priority: 0,
      title: `Stopped sharing ${siteHost(target.site)} with ${connection.deploymentName}`,
      type: "basic",
    });
  })().catch(() => undefined);
});

// ---- UI requests ----

async function setSiteStopped(
  sourceId: string,
  site: string,
  stopped: boolean,
): Promise<Connection | null> {
  return await updateConnection(sourceId, (item) => {
    const others = item.stoppedSites.filter((candidate) => candidate !== site);
    const next = { ...item, stoppedSites: stopped ? [...others, site] : others };
    return { connection: next, result: next };
  });
}

function view(connection: Connection): ConnectionView {
  return {
    deploymentName: connection.deploymentName,
    name: connection.name,
    origin: connection.origin,
    // A stop can exist for a site this connection never shared (carried from a
    // previous connection), and it must still be visible to undo.
    sites: [...new Set([...Object.keys(connection.sharedSites), ...connection.stoppedSites])]
      .map((site) => ({
        lastSharedAt: connection.sharedSites[site]?.lastSharedAt ?? 0,
        site,
        stopped: connection.stoppedSites.includes(site),
      }))
      .sort((left, right) => right.lastSharedAt - left.lastSharedAt),
    sourceId: connection.sourceId,
    state: displayState(connection),
  };
}

async function status(): Promise<Status> {
  return {
    connections: (await loadConnections()).map(view),
    nativeState,
    quarantined: await loadQuarantine(),
  };
}

async function waitForState(
  sourceId: string,
  done: (state: ConnectionState) => boolean,
  timeoutMs: number,
): Promise<ConnectionState> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = links.get(sourceId)?.state ?? "offline";
    if (done(state) || Date.now() >= deadline) return state;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Asks the Opensteer desktop app on this computer for a fresh invitation over
 * Chrome Native Messaging and completes the challenge/registration flow.
 */
async function connectViaNativeHost(options?: { readonly force?: boolean }): Promise<void> {
  if (pairingInProgress) {
    if (!options?.force) {
      await pairingEnded;
      return;
    }
    // The person's Connect waits out an automatic pass, which may have declined, then pairs.
    while (pairingInProgress) await pairingEnded;
  }
  // Take the pairing before any await, so two wake-ups (install, startup, alarm) never both pair.
  pairingInProgress = true;
  let endPairing = () => {};
  pairingEnded = new Promise((resolve) => {
    endPairing = resolve;
  });
  try {
    const connections = await loadConnections();
    if (!options?.force) {
      // The person's Disconnect, and an end the Home made, hold until the person chooses Connect.
      if (!(await mayConnectByItself())) return;
      if (!connections.some(needsReplacement) && hasWorkingConnection(connections)) {
        nativeState = "idle";
        return;
      }
    }
    nativeState = "connecting";
    const canTarget = (item: Connection) =>
      item.held?.state !== "ended" || (options?.force && item.pending);
    const profiles = connections
      .filter(
        (item) =>
          canTarget(item) &&
          !connections.some((other) => other !== item && other.deploymentId === item.deploymentId),
      )
      .map(({ deploymentId, sourceId, pending }) => ({
        deploymentId,
        sourceId,
        ...(pending ? { pending } : {}),
      }));
    const reply = await requestNativeInvitation(profiles);
    if (!reply.ok) {
      nativeState = "needs-desktop";
      return;
    }
    const invitation = readInvitation(reply.invitation);
    const saved = await loadConnections();
    // A move gives the Home a new signing key. Only the signed-in desktop can
    // confirm that this Home still holds the exact profile we want to replace.
    const sameHome = saved.filter(
      (item) => item.deploymentId === invitation.authority.document.deploymentId,
    );
    const pinned = sameHome.find((item) => item.publicKey === invitation.authority.publicKey.spki);
    // An ended profile is gone from the Home. On an explicit reconnect, keep
    // its local site choices even if the Home moved. Only a pinned key gets the old token.
    const ended =
      options?.force && sameHome.length === 1 && sameHome[0]?.held?.state === "ended"
        ? sameHome[0]
        : undefined;
    const existing = reply.replaces
      ? sameHome.find((item) => item.sourceId === reply.replaces && canTarget(item))
      : (pinned ?? ended);
    if (!existing && (reply.replaces || sameHome.length)) {
      // Older desktops can issue a fresh invitation but cannot confirm a move.
      // Keep the old pin and its site choices while the desktop updates.
      if (!reply.replaces && sameHome.length === 1) {
        const current = links.get(sameHome[0]!.sourceId);
        if (current && !current.ready) {
          current.moveUnconfirmed = true;
          void reconcileAlerts();
        }
      }
      nativeState = "needs-desktop";
      return;
    }
    // A missing answer is not permission to create a new profile or to retry
    // in the background. Try again must resolve the previous pairing first.
    if (existing?.pending && !(options?.force && reply.replaces && reply.pending)) {
      nativeState = "needs-desktop";
      return;
    }
    // An upgrade may replace only its own profile on the same, pinned Opensteer.
    if (
      !options?.force &&
      saved.some(needsReplacement) &&
      !(existing && needsReplacement(existing))
    ) {
      nativeState = "needs-desktop";
      return;
    }
    const destination = await chooseDestination(invitation);
    const name = existing?.name ?? reply.defaultName ?? (await defaultChromeName());
    if (!options?.force && !(await mayConnectByItself())) {
      nativeState = "idle";
      return;
    }
    if (existing && reply.replaces && reply.pending) {
      // Persist the lookup before spending the link. addConnection clears it
      // atomically with saving the new credential, even across worker restarts.
      const savedPending = await updateConnection(
        existing.sourceId,
        (item) => ({
          connection: { ...item, pending: reply.pending },
          result: true,
        }),
        existing.token,
      );
      if (!savedPending) {
        nativeState = "idle";
        return;
      }
    }
    const paired = await requestPairing({
      code: invitation.code,
      deploymentName: invitation.deploymentName,
      destination,
      name,
      replaces:
        pinned && !reply.replaces ? { sourceId: pinned.sourceId, token: pinned.token } : null,
    });
    if (existing) {
      const old = links.get(existing.sourceId);
      if (old) {
        clearReconnect(old);
        dropSocket(old, "offline");
        links.delete(existing.sourceId);
      }
    }
    await addConnection(
      {
        schema: 2,
        deploymentId: invitation.authority.document.deploymentId,
        publicKey: invitation.authority.publicKey.spki,
        canonicalOrigin: invitation.authority.document.canonicalOrigin,
        excludedOrigins: [
          ...new Set([
            invitation.authority.document.canonicalOrigin,
            ...invitation.destinations.map((item) => item.origin),
          ]),
        ],
        connectedAt: Date.now(),
        deploymentName: invitation.deploymentName,
        name,
        origin: destination.origin,
        routeGeneration: destination.route?.document.route.generation ?? null,
        sharedSites: {},
        sourceId: paired.sourceId,
        stoppedSites: [],
        token: paired.token,
      },
      existing?.sourceId ?? null,
    );
    if (existing) {
      await reconcileAlerts({ clearSourceId: existing.sourceId });
    }
    const current = link(paired.sourceId);
    current.backoffAttempt = 0;
    if (current.state === "offline") current.state = "connecting";
    await connectLink(current);
    await waitForState(paired.sourceId, (value) => value !== "connecting", 10_000);
    nativeState = "idle";
  } catch (error) {
    nativeState =
      error instanceof ConnectProblem && error.code === "busy" ? "busy" : "needs-desktop";
  } finally {
    pairingInProgress = false;
    endPairing();
  }
}

async function handle(request: UiRequest): Promise<unknown> {
  switch (request.type) {
    case "ui.quarantine.forget":
      await forgetQuarantine(request.id);
      return await status();
    case "ui.status":
      return await status();
    case "ui.connect.local":
      await forgetDisconnects();
      await connectViaNativeHost({ force: true });
      return await status();
    case "ui.site.stop":
    case "ui.site.share":
      await setSiteStopped(request.sourceId, request.site, request.type === "ui.site.stop");
      return await status();
    case "ui.retry": {
      const connection = await loadConnection(request.sourceId);
      if (connection && needsReplacement(connection)) {
        await connectViaNativeHost();
      } else if (
        connection &&
        (connection.held?.state !== "ended" || needsEndCheck(connection)) &&
        connection.held?.state !== "route-changed"
      ) {
        if (!needsEndCheck(connection)) {
          await updateConnection(
            request.sourceId,
            (item) => {
              const { held: _held, ...rest } = item;
              return { connection: rest, result: true };
            },
            connection.token,
          );
        }
        const current = link(request.sourceId);
        clearReconnect(current);
        dropSocket(current, "connecting");
        current.backoffAttempt = 0;
        await reconcileAlerts({ clearSourceId: request.sourceId });
        await connectLink(current);
        await waitForState(request.sourceId, (state) => state !== "connecting", 5_000);
      }
      return await status();
    }
    case "ui.disconnect": {
      nativeState = "idle";
      // Remember it first, then forget the connection, so no reconnect (alarm, backoff, or a
      // restarted service worker) can pick it up again until the person chooses Connect.
      const disconnecting = await loadConnection(request.sourceId);
      if (disconnecting) await rememberDisconnect(disconnecting.deploymentId);
      await removeConnection(request.sourceId);
      const current = links.get(request.sourceId);
      if (current) {
        links.delete(request.sourceId);
        clearReconnect(current);
        const socket = current.socket;
        if (current.ready && socket?.readyState === WebSocket.OPEN) {
          // Opensteer retires this Chrome itself, as its own Disconnect would,
          // and closes the socket; a silent Host must not hold the popup.
          const closed = new Promise<void>((resolve) => {
            socket.addEventListener("close", () => resolve(), { once: true });
            setTimeout(resolve, 2_000);
          });
          try {
            send(current, current.generation, { type: "source.disconnect" });
            await closed;
          } catch {
            // Forgetting locally still stands; Opensteer shows it offline.
          }
        }
        dropSocket(current, "offline");
      }
      await reconcileAlerts({ clearSourceId: request.sourceId });
      return await status();
    }
  }
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  // Only this extension's own top-level pages may drive it.
  const extensionOrigin = chrome.runtime.getURL("");
  if (
    sender.id !== chrome.runtime.id ||
    !sender.url?.startsWith(extensionOrigin) ||
    (sender.frameId !== undefined && sender.frameId !== 0)
  ) {
    sendResponse(uiFailure());
    return false;
  }
  const parsed = UiRequestSchema.safeParse(request);
  if (!parsed.success) {
    sendResponse(uiFailure());
    return false;
  }
  void handle(parsed.data)
    .then((value) => sendResponse({ ok: true, value }))
    .catch((error: unknown) => {
      if (error instanceof ConnectProblem)
        sendResponse({
          code: error.code,
          deploymentName: error.deploymentName,
          ok: false,
          origin: error.origin,
        });
      else sendResponse(uiFailure());
    });
  return true;
});

// Startup, install and the alarm may wake the same worker together. Check the bundle before
// reconnecting on every path, and leave all work to the replacement once reload starts.
let checkingUpdate: Promise<boolean> | undefined;
let waking: Promise<void> | undefined;
function wake(): void {
  waking ??= (async () => {
    await restrictCredentialStorage();
    if (await checkForUpdate()) return;
    await reconcileAlerts({ pruneOrphans: true });
    await connectAll();
  })()
    .catch(() => undefined)
    .finally(() => {
      waking = undefined;
    });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "reconnect") wake();
});
chrome.runtime.onStartup.addListener(wake);
chrome.runtime.onInstalled.addListener(wake);
void chrome.alarms.create("reconnect", { periodInMinutes: 1 }).catch(() => undefined);
wake();

function checkForUpdate(): Promise<boolean> {
  return (checkingUpdate ??= reloadWhenReplaced({
    self: import.meta.url,
    replacement: workerOnDisk,
    pairing: () => (pairingInProgress ? pairingEnded : null),
    storageTurn,
    reload: () => chrome.runtime.reload(),
  }).finally(() => {
    checkingUpdate = undefined;
  }));
}

/** The service worker the manifest on disk names, or null when it cannot be read. */
async function workerOnDisk(): Promise<string | null> {
  try {
    const response = await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" });
    const manifest: unknown = await response.json();
    if (typeof manifest !== "object" || manifest === null || !("background" in manifest))
      return null;
    const background = manifest.background;
    if (typeof background !== "object" || background === null || !("service_worker" in background))
      return null;
    return typeof background.service_worker === "string"
      ? chrome.runtime.getURL(background.service_worker)
      : null;
  } catch {
    /* A failed read leaves this worker running. */
    return null;
  }
}
