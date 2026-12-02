import { browserSiteDomain, browserSiteFromUrl } from "@opensteer/browser-source-wire/site";
import { isLoopbackHostname } from "@opensteer/browser-source-wire/frozen";
import {
  verifyBrowserSourceChallenge,
  verifyBrowserSourceRouteChanged,
  type BrowserSourceInvitation,
} from "@opensteer/browser-source-wire/frozen";
import {
  BrowserExtensionInstallTypeSchema,
  browserSourceWireFloor,
  browserSourceTabWire,
  browserSourceTabDetachWire,
  browserSourceTabDetachReplayWire,
  browserSourceTabFrameBytes,
  browserSourceTabBufferedBytes,
  readHostMessage,
  maxBrowserSourceFrameBytes,
  type BrowserExtensionInstallType,
  type BrowserSourceClientFrame as BrowserSourceClientMessage,
  type BrowserSourceHostFrame as BrowserSourceHostMessage,
  type BrowserSourceStatus,
} from "@opensteer/browser-source-wire/frames";
import { extensionWire, liveTabsOnly } from "./variant.js";
import { ChromeTabDebugger, TabShareProblem, type ChromeTabLink } from "./tab-debugger.js";
import { readSiteCookies } from "./cookies.js";
import {
  ConnectProblem,
  chooseDestination,
  readInvitation,
  requestPairing,
  websocketUrl,
} from "./host.js";
import {
  UiRequestSchema,
  type ConnectResult,
  type ConnectionState,
  type ConnectionView,
  type InvitationCheck,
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
  dailyNewSiteBudget,
  budgetWindowMs,
  loadConnection,
  loadConnections,
  recentNewShares,
  removeConnection,
  restrictCredentialStorage,
  updateConnection,
  type Connection,
} from "./storage.js";

interface Link {
  readonly sourceId: string;
  backoffAttempt: number;
  generation: number;
  ready: boolean;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  socket: WebSocket | null;
  state: ConnectionState;
  tabLink?: ChromeTabLink;
}

interface Handshake {
  /** The nonce this socket's challenge sent; the Host signs it before or instead of its proof. */
  nonce: string | null;
  proofAccepted: boolean;
  wire: number;
}

type HeldState =
  "ended" | "route-changed" | "update-required" | "host-outdated" | "different-opensteer";

const links = new Map<string, Link>();
const liveTabs =
  liveTabsOnly && chrome.debugger
    ? new ChromeTabDebugger(
        chrome.debugger,
        chrome.tabs,
        chrome.webNavigation,
        chrome.declarativeNetRequest,
        chrome.cookies,
      )
    : undefined;
let pairingInProgress = false;
/** Settles when the pairing in progress has ended. */
let pairingEnded: Promise<void> = Promise.resolve();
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
          const state = connection ? persistedState(connection) : null;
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
      const state = connection ? persistedState(connection) : null;
      const copy =
        connection && state ? heldNotificationCopy(connection.deploymentName, state) : null;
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
        const state = persistedState(connection) ?? links.get(connection.sourceId)?.state ?? null;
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

function connectAll(): void {
  void (async () => {
    for (const connection of await loadConnections()) {
      const current = link(connection.sourceId);
      void connectLink(current).catch(() => {
        dropSocket(current, "offline");
        scheduleReconnect(current);
      });
    }
  })().catch(() => undefined);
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
    void connectLink(current).catch(() => {
      dropSocket(current, "offline");
      scheduleReconnect(current);
    });
  }, delay);
}

/** Fences the current socket off; late frames from it are ignored by generation. */
function dropSocket(current: Link, state: ConnectionState, reason?: string): void {
  liveTabs?.disconnect(current.sourceId);
  delete current.tabLink;
  current.generation += 1;
  current.ready = false;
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
  if (held.state === "update-required" && held.version !== extensionWire) return null;
  return held.state;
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
  if (held) {
    current.state = held;
    void reconcileAlerts();
    return;
  }
  if (connection.held !== undefined) {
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
  const handshake: Handshake = { nonce: null, proofAccepted: false, wire: 4 };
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
    liveTabs?.disconnect(current.sourceId);
    delete current.tabLink;
    current.generation += 1;
    current.socket = null;
    current.ready = false;
    current.state = "offline";
    scheduleReconnect(current);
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
  const tabFrame = frame.type.startsWith("tab.");
  if (bytes > (tabFrame ? browserSourceTabFrameBytes : maxBrowserSourceFrameBytes)) {
    throw new RangeError("Frame too large");
  }
  if (tabFrame && current.socket.bufferedAmount + bytes > browserSourceTabBufferedBytes)
    return false;
  current.socket.send(payload);
  return true;
}

function reject(current: Link, generation: number, reason: string): void {
  if (generation !== current.generation) return;
  dropSocket(current, "offline", reason);
  scheduleReconnect(current);
}

/** A proven Host refusal stops retries until the person acts; the marker survives restarts. */
async function hold(
  connection: Connection,
  current: Link,
  generation: number,
  state: HeldState,
): Promise<void> {
  if (generation !== current.generation) return;
  clearReconnect(current);
  dropSocket(current, state, "Stopped by Opensteer");
  const marker: Partial<Connection> = {
    held: { state, ...(state === "update-required" ? { version: extensionWire } : {}) },
  };
  const changed = await updateConnection(
    connection.sourceId,
    (item) => ({
      connection: { ...item, ...marker },
      result: item.held?.state !== state,
    }),
    connection.token,
  );
  await reconcileAlerts(changed === true ? { notifySourceId: connection.sourceId } : undefined);
}

/** Which side has to update: only the older one can fix a version refusal. */
function refusal(error: Extract<BrowserSourceHostMessage, { type: "source.error" }>): HeldState {
  if (error.code === "source-unauthorized") return "ended";
  if (error.code === "route-changed") return "route-changed";
  return error.supportedVersion < extensionWire ? "host-outdated" : "update-required";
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
  const message = readHostMessage(raw, handshake.wire);
  if (!message) {
    reject(current, generation, "Invalid frame");
    return;
  }
  if (message.type === "unknown") return;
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
    else await hold(connection, current, generation, refused);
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
    if (negotiated < (liveTabsOnly ? browserSourceTabWire : browserSourceWireFloor)) {
      pause(current, generation, "host-outdated");
      return;
    }
    if (negotiated > extensionWire) {
      await hold(connection, current, generation, "update-required");
      return;
    }
    handshake.wire = negotiated;
    const version = negotiated >= 5 ? extensionVersion() : undefined;
    const installType = negotiated >= 5 ? await extensionInstallType() : undefined;
    send(current, generation, {
      ...(version ? { extensionVersion: version } : {}),
      ...(installType ? { installType } : {}),
      sourceId: connection.sourceId,
      token: connection.token,
      type: "source.hello",
      version: negotiated,
      ...(liveTabsOnly ? { capability: "live-tabs" } : {}),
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
    if (
      message.sourceId !== connection.sourceId ||
      (liveTabsOnly && message.capability !== "live-tabs")
    ) {
      reject(current, generation, "Wrong connection");
      return;
    }
    const replay = liveTabs && handshake.wire >= browserSourceTabDetachReplayWire;
    const stored = replay && (await loadConnection(connection.sourceId));
    if (current.generation !== generation) return;
    if (replay && (!stored || stored.token !== connection.token)) {
      reject(current, generation, "Chrome pairing changed");
      return;
    }
    current.ready = true;
    current.state = "connected";
    current.backoffAttempt = 0;
    if (liveTabs && handshake.wire >= browserSourceTabWire) {
      const record = async (shareId: string, detached: boolean) => {
        await updateConnection(
          connection.sourceId,
          (entry) => {
            const receipts = new Set(entry.chromeDetachReceipts);
            if (detached) receipts.add(shareId);
            else receipts.delete(shareId);
            return { connection: { ...entry, chromeDetachReceipts: [...receipts] }, result: true };
          },
          connection.token,
        );
      };
      current.tabLink = liveTabs.connect(
        current.sourceId,
        (frame) => send(current, generation, frame),
        () => reject(current, generation, "Chrome tab transport overloaded"),
        handshake.wire >= browserSourceTabDetachWire,
        stored
          ? {
              pending: stored.chromeDetachReceipts ?? [],
              record: (shareId) => record(shareId, true),
              acknowledge: (shareId) => record(shareId, false),
            }
          : undefined,
        // The Home this connection paired with: no shared tab an agent drives goes there.
        connection.excludedOrigins,
      );
    }
    void reconcileAlerts({ clearSourceId: connection.sourceId });
    return;
  }
  if (!current.ready) {
    reject(current, generation, "Not ready");
    return;
  }
  if (message.type === "tab.detached") {
    await liveTabs?.acknowledgeDetach(current.sourceId, message.shareId);
    return;
  }
  if (message.type === "tab.command") {
    if (new TextEncoder().encode(raw).byteLength > browserSourceTabFrameBytes) {
      reject(current, generation, "Chrome tab frame too large");
      return;
    }
    current.tabLink?.read(message);
    return;
  }
  if (!OPENSTEER_LIVE_TABS) {
    if (message.type === "source.inspect") {
      const status = await inspectSite(connection.sourceId, message.site);
      send(current, generation, {
        operationId: message.operationId,
        status,
        type: "source.inspect.result",
      });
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
}

type Gate = Exclude<BrowserSourceStatus, "available" | "no-state" | "too-large"> | null;

function siteDomainOf(origin: string): string | null {
  try {
    return browserSiteDomain(browserSiteFromUrl(origin));
  } catch {
    return null;
  }
}

/**
 * Sites Chrome never shares. Loopback carries every local service's cookies,
 * and an Opensteer's own site would sign an agent in to Opensteer itself,
 * where it could approve its own requests. Scheme is ignored on purpose: the
 * same cookies can reach http and https.
 */
async function refusedSite(domain: string): Promise<boolean> {
  if (isLoopbackHostname(domain)) return true;
  for (const connection of await loadConnections()) {
    const origins = connection.excludedOrigins;
    if (origins.some((origin) => origin !== undefined && siteDomainOf(origin) === domain)) {
      return true;
    }
  }
  return false;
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
  if (
    !Object.hasOwn(connection.sharedSites, site) &&
    recentNewShares(connection).length >= dailyNewSiteBudget
  ) {
    return "limit";
  }
  return null;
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

async function exportSite(
  pinned: Connection,
  current: Link,
  generation: number,
  site: string,
  operationId: string,
): Promise<void> {
  const reply = (status: Exclude<BrowserSourceStatus, "available">): void => {
    send(current, generation, { operationId, result: { status }, type: "source.export.result" });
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
  const cookies = await readSiteCookies(site);
  if (cookies.status !== "exported") {
    reply(cookies.status);
    return;
  }
  const frame: BrowserSourceClientMessage = {
    operationId,
    result: cookies,
    type: "source.export.result",
  };
  if (new TextEncoder().encode(JSON.stringify(frame)).byteLength > maxBrowserSourceFrameBytes) {
    reply("too-large");
    return;
  }
  // Reserve durably before any cookies leave; an uncertain send stays counted.
  const now = Date.now();
  const recorded = await updateConnection(
    connection.sourceId,
    (item): { connection: Connection; result: "stopped" | "limit" | "first" | "again" } | null => {
      if (item.stoppedSites.includes(site)) return { connection: item, result: "stopped" };
      const previous = item.sharedSites[site];
      const recent = recentNewShares(item, now);
      if (!previous && recent.length >= dailyNewSiteBudget) {
        return { connection: item, result: "limit" };
      }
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
      return {
        connection: {
          ...item,
          newShares: [...recent, now],
          sharedSites: { ...item.sharedSites, [site]: { firstSharedAt: now, lastSharedAt: now } },
        },
        result: "first",
      };
    },
    connection.token,
  );
  if (recorded === "stopped" || recorded === "limit") {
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
  if (recorded === "first") await notifyFirstShare(connection, site).catch(() => undefined);
}

// ---- Notifications ----

const shareNotificationPrefix = "share\n";
const heldNotificationPrefix = "held\n";

function heldNotificationCopy(
  deploymentName: string,
  state: HeldState,
): { readonly title: string; readonly message: string } | null {
  switch (state) {
    case "route-changed":
      return {
        title: `Reconnect Chrome to ${deploymentName}`,
        message: `${deploymentName}'s address changed. Open Opensteer and choose Reconnect.`,
      };
    case "update-required":
      return {
        title: "Update the Opensteer extension",
        message: `${deploymentName} requires a newer Opensteer extension before Chrome can connect.`,
      };
    case "ended":
      return {
        title: `${deploymentName} disconnected this Chrome`,
        message: "Open Settings → Chrome in Opensteer to connect again.",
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

if (!OPENSTEER_LIVE_TABS)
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
  const now = Date.now();
  const recent = recentNewShares(connection, now);
  const held = persistedState(connection);
  return {
    budget: {
      limit: dailyNewSiteBudget,
      nextAt: recent.length >= dailyNewSiteBudget ? Math.min(...recent) + budgetWindowMs : null,
      used: recent.length,
    },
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
    canShareTab: liveTabs?.canShare(connection.sourceId) ?? false,
    sharedTabs: [...(liveTabs?.list(connection.sourceId) ?? [])],
    state: held ?? links.get(connection.sourceId)?.state ?? "connecting",
  };
}

async function status(): Promise<Status> {
  return { connections: (await loadConnections()).map(view), quarantined: await loadQuarantine() };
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

/** The connection a new pairing replaces: one Deployment keeps one signing key. */
async function existingFor(invitation: BrowserSourceInvitation): Promise<Connection | null> {
  return (
    (await loadConnections()).find(
      (item) =>
        item.deploymentId === invitation.authority.document.deploymentId &&
        item.publicKey === invitation.authority.publicKey.spki,
    ) ?? null
  );
}

/**
 * Chrome can forget a tab's opener (it is gone once that tab closes, and tab
 * switching may clear it), so the origin seen when the page first loaded is
 * kept for its Connect click. Keyed by tab; a service worker restart only
 * means the page must be opened again.
 */
const openerByTab = new Map<number, string>();

async function openerOrigin(tab: ChromeTab | undefined): Promise<string | null> {
  if (tab?.id === undefined) return null;
  try {
    const self = await chrome.tabs.get(tab.id);
    if (self.openerTabId !== undefined) {
      const opener = await chrome.tabs.get(self.openerTabId);
      if (opener.url) {
        const origin = new URL(opener.url).origin;
        openerByTab.set(tab.id, origin);
        return origin;
      }
    }
  } catch {
    // Treated as no opener below.
  }
  return openerByTab.get(tab.id) ?? null;
}

/**
 * The connect page is reachable from any website, and an invitation is only
 * self-consistent: any Deployment can sign one naming itself "Home". Opensteer
 * opens the page from its own tab (the web app, or `/connect/chrome` on the
 * Host), so the tab that opened it must be one of the invitation's addresses.
 */
async function readOpenedInvitation(
  text: string,
  tab: ChromeTab | undefined,
): Promise<BrowserSourceInvitation> {
  const invitation = readInvitation(text);
  const opener = await openerOrigin(tab);
  if (
    opener === null ||
    !invitation.destinations.some((destination) => new URL(destination.origin).origin === opener)
  ) {
    throw new ConnectProblem("not-from-opensteer", null, invitation.deploymentName);
  }
  return invitation;
}

async function checkInvitation(text: string, tab: ChromeTab | undefined): Promise<InvitationCheck> {
  const invitation = await readOpenedInvitation(text, tab);
  const existing = await existingFor(invitation);
  const destination = await chooseDestination(invitation);
  return {
    deploymentName: invitation.deploymentName,
    existing: existing ? "reconnect" : "none",
    name: existing?.name ?? null,
    origin: destination.origin,
  };
}

/**
 * Always pairs, even when a connection to the same Deployment is healthy: the
 * Opensteer page that opened this one completes only when it sees a new
 * connection, and the Host retires the replaced one in the same transaction.
 */
async function connect(
  text: string,
  name: string,
  tab: ChromeTab | undefined,
): Promise<ConnectResult> {
  if (pairingInProgress) throw new ConnectProblem("busy");
  pairingInProgress = true;
  let endPairing = () => {};
  pairingEnded = new Promise((resolve) => {
    endPairing = resolve;
  });
  try {
    const invitation = await readOpenedInvitation(text, tab);
    const existing = await existingFor(invitation);
    // Proven just now, with the invitation's key, which is also the replaced
    // connection's key: the code and the old token reach only that Deployment.
    const destination = await chooseDestination(invitation);
    const paired = await requestPairing({
      code: invitation.code,
      deploymentName: invitation.deploymentName,
      destination,
      name,
      replaces: existing ? { sourceId: existing.sourceId, token: existing.token } : null,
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
        newShares: existing ? [...existing.newShares] : [],
        origin: destination.origin,
        routeGeneration: destination.route?.document.route.generation ?? null,
        sharedSites: existing ? { ...existing.sharedSites } : {},
        sourceId: paired.sourceId,
        stoppedSites: existing ? [...existing.stoppedSites] : [],
        token: paired.token,
      },
      existing?.sourceId ?? null,
    );
    if (existing) {
      await reconcileAlerts({ clearSourceId: existing.sourceId });
    }
    const current = link(paired.sourceId);
    current.backoffAttempt = 0;
    // Pairing is an attempt someone asked for, even on a link that was offline.
    if (current.state === "offline") current.state = "connecting";
    await connectLink(current);
    const state = await waitForState(paired.sourceId, (value) => value !== "connecting", 10_000);
    return { deploymentName: invitation.deploymentName, ready: state === "connected" };
  } finally {
    pairingInProgress = false;
    endPairing();
  }
}

async function handle(request: UiRequest, tab: ChromeTab | undefined): Promise<unknown> {
  switch (request.type) {
    case "ui.quarantine.forget":
      await forgetQuarantine(request.id);
      return await status();
    case "ui.status":
      return await status();
    case "ui.invitation.check":
      return await checkInvitation(request.invitation, tab);
    case "ui.connect":
      return await connect(request.invitation, request.name, tab);
    case "ui.tab.share": {
      if (!liveTabs) throw new TabShareProblem("unsupported");
      const tab = await chrome.tabs.get(request.tabId).catch((cause: unknown) => {
        throw new TabShareProblem("tab-unavailable", { cause });
      });
      await liveTabs.share(request.sourceId, tab);
      return await status();
    }
    case "ui.tab.stop":
      liveTabs?.stop(request.sourceId, request.shareId);
      return await status();
    case "ui.site.stop":
    case "ui.site.share":
      await setSiteStopped(request.sourceId, request.site, request.type === "ui.site.stop");
      return await status();
    case "ui.budget.reset":
      await updateConnection(request.sourceId, (item) => ({
        connection: { ...item, newShares: [] },
        result: true,
      }));
      return await status();
    case "ui.retry": {
      const connection = await loadConnection(request.sourceId);
      if (
        connection &&
        connection.held?.state !== "ended" &&
        connection.held?.state !== "route-changed"
      ) {
        await updateConnection(request.sourceId, (item) => {
          const { held: _held, ...rest } = item;
          return { connection: rest, result: true };
        });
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
      // Forget first so no reconnect (alarm or backoff) can pick it up again.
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
  // Only this extension's own top-level pages may drive it. connect.html is
  // reachable from the web, so a framed copy must not be able to pair.
  const extensionOrigin = chrome.runtime.getURL("");
  const tabShare =
    typeof request === "object" &&
    request !== null &&
    "type" in request &&
    request.type === "ui.tab.share";
  if (
    sender.id !== chrome.runtime.id ||
    !sender.url?.startsWith(extensionOrigin) ||
    (sender.frameId !== undefined && sender.frameId !== 0)
  ) {
    sendResponse(uiFailure(tabShare ? "untrusted-request" : undefined));
    return false;
  }
  const parsed = UiRequestSchema.safeParse(request);
  if (!parsed.success) {
    sendResponse(uiFailure(tabShare ? "invalid-request" : undefined));
    return false;
  }
  void handle(parsed.data, sender.tab)
    .then((value) => sendResponse({ ok: true, value }))
    .catch((error: unknown) => {
      if (error instanceof ConnectProblem)
        sendResponse({
          code: error.code,
          deploymentName: error.deploymentName,
          ok: false,
          origin: error.origin,
        });
      else if (error instanceof TabShareProblem) sendResponse(uiFailure(error.reason));
      else {
        if (tabShare) console.error("Chrome tab sharing failed", error);
        sendResponse(uiFailure(tabShare ? "unexpected" : undefined));
      }
    });
  return true;
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "reconnect") {
    void checkForUpdate().then(connectAll);
  }
});
chrome.runtime.onStartup.addListener(connectAll);
chrome.runtime.onInstalled.addListener(() => {
  void restrictCredentialStorage().catch(() => undefined);
});
void (async () => {
  await restrictCredentialStorage();
  // Chrome stops an idle service worker; the alarm wakes it to reconnect.
  await chrome.alarms.create("reconnect", { periodInMinutes: 1 });
  await checkForUpdate();
  await reconcileAlerts({ pruneOrphans: true });
  connectAll();
})().catch(() => undefined);

async function checkForUpdate(): Promise<void> {
  await reloadWhenReplaced({
    self: import.meta.url,
    replacement: workerOnDisk,
    pairing: () => (pairingInProgress ? pairingEnded : null),
    storageTurn,
    reload: () => chrome.runtime.reload(),
  });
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
