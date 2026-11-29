import {
  BrowserSourcePairV6InputSchema,
  browserSourceTabWire,
  browserSourceTabDetachWire,
  browserSourceTabDetachReplayWire,
  browserSourceTabFrameBytes,
  browserSourceTabBufferedBytes,
} from "@opensteer/browser-source-wire/frames";
import type { ChromeSharedTabs } from "./chrome-shared-tabs.js";
import type { AdministrationCommandIdentity } from "@opensteer/database";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import WebSocket, { type RawData } from "ws";
import {
  OpensteerError,
  browserSessionClosedReason,
  isLoopbackHostname,
  type BrowserSourceId,
  type DeviceId,
  type Request,
  type RequestId,
  type RunId,
  type ThreadId,
  type UserId,
  type DeploymentId,
} from "@opensteer/core";
import {
  browserSiteDomain,
  validateBrowserSourceSnapshot,
} from "@opensteer/browser-profile/source-state";
import type { BrowserSessionId } from "@opensteer/protocol";
import {
  BrowserSignInRequestResponseSchema,
  BrowserSourceClientMessageSchema,
  browserSourceWireCurrent,
  browserSourceWireFloor,
  maxBrowserSourceFrameBytes,
  negotiateWire,
  parseWireQuery,
  readClientMessage,
  type ChromeCookiesResult,
  type ChromeCookiesUnavailableReason,
  type BrowserExtensionInstallType,
  type BrowserSignInDecision,
  type BrowserSignInOutcome,
  type BrowserSignInProblem,
  type BrowserSignInRequestResponse,
  type BrowserSourceClientFrame,
  type BrowserSourceClientMessage,
  type BrowserSourceHostFrame,
  type BrowserSourceHostMessage,
  type BrowserSourceInspection,
  type BrowserSourceReconnectReason,
  type BrowserSourceStatus,
  type BrowserSourcesState,
  type UnknownMessage,
  type WireNegotiation,
} from "@opensteer/protocol/browser-sources";
import type {
  BrowserSignInActor,
  BrowserSignInReceipt,
  BrowserSiteGrantRecord,
  BrowserSourceRecord,
  BrowserSourceStore,
  RequestStore,
} from "@opensteer/database";
import {
  BrowserSourcePairChallengeSchema,
  browserSourceChallengeBytes,
  browserSourcePairChallengeBytes,
  browserSourceRouteChangedBytes,
  type BrowserSourceChallenge,
  type PersonalHostAccessRouteEnvelope,
} from "@opensteer/deployment-authority";
import type { BrowserService, BrowserSignInTarget } from "./browser-service.js";
import { OperationOutcomeUnknown } from "../agent-sessions/agent-session-service.js";
import {
  admitSignIn,
  admitWithin,
  parseSignInSessionId,
  parseSignInSite,
  signInSiteRefusal,
} from "./sign-in-admission.js";

const pairingLifetimeMs = 15 * 60_000;
const operationTimeoutMs = 25_000;
const helloTimeoutMs = 10_000;
const heartbeatMs = 15_000;
const maxPendingOperations = 8;
const maxPendingSourceConnections = 8;
const pairChallengeWindowMs = 60_000;
const maxPairChallengesPerAddress = 30;
const drainPageSize = 64;
/** The first wire whose peers read frames tolerantly; wire-4 peers keep today's strict schemas. */
const tolerantWire = 5;

type AgentCopyInput = {
  readonly ownerId: UserId;
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly deploymentId: DeploymentId;
  readonly callId: string;
  readonly tabId: import("@opensteer/protocol").BrowserSurfaceId;
  readonly site: string;
  readonly reason: string;
};

/** A wire-4 peer's frames parse strictly; a newer peer's tolerantly. */
type ClientMessage = BrowserSourceClientMessage | BrowserSourceClientFrame;
type SourceReply = Extract<ClientMessage, { operationId: string }>;
type SourceSocket = {
  tabRelay?: ReturnType<ChromeSharedTabs["connectSource"]>;
  readonly liveTabsOnly: boolean;
  readonly sourceId: BrowserSourceId;
  readonly ownerId: UserId;
  readonly generation: number;
  readonly socket: WebSocket;
  readonly origin: string;
  readonly routeGeneration: number | null;
  readonly wire: number;
  readonly connectedAt: number;
  readonly extensionVersion?: string | undefined;
  readonly extensionInstallType?: BrowserExtensionInstallType | undefined;
  ready: boolean;
  lastPongAt: number;
  readonly pending: Map<
    string,
    {
      readonly resolve: (message: SourceReply) => void;
      readonly reject: (error: Error) => void;
      readonly timeout: ReturnType<typeof setTimeout>;
    }
  >;
};
type Candidate = {
  readonly source: BrowserSourceRecord;
  readonly status: BrowserSourceStatus | "offline";
};
/**
 * A delivery that stopped at the last check before import: a standing sign-in
 * whose site was removed, or a Request that is no longer pending.
 */
type Delivery =
  | BrowserSignInOutcome
  | { readonly status: "grant-removed" }
  | { readonly status: "request-closed" };
type DeliveryInput = {
  readonly actor: BrowserSignInActor;
  readonly invocationId: string;
  readonly ownerId: UserId;
  /** Create the site's grant on success (an owner's own click), rather than only use it. */
  readonly rememberSite: boolean;
  readonly requestId: RequestId | null;
  readonly expectedRequestRevision?: string;
  readonly settlementSessionId?: string;
  /** A standing sign-in stops if the site stops being allowed before import. */
  readonly requireGrant: boolean;
  readonly site: string;
  readonly source: BrowserSourceRecord;
  readonly target: BrowserSignInTarget;
};
type RequestDelivery = BrowserSignInOutcome | { readonly status: "request-closed" };
type SourceChoice =
  | { readonly source: BrowserSourceRecord }
  | { readonly problem: BrowserSignInProblem; readonly sourceName: string | null };
type SignInRequests = Pick<
  RequestStore,
  | "create"
  | "declineBrowserSignInRequest"
  | "findByCallIdentity"
  | "findPendingBrowserSignIn"
  | "fulfilBrowserSignInRequest"
  | "get"
  | "listDeliverableBrowserSignIns"
  | "listUngrantedBrowserSignIns"
  | "skipBrowserSignInRequest"
>;

/**
 * Chrome sign-ins: the connected Chrome profiles (sources), the sites each
 * person may use, and delivering one site's sign-in into a live Browser
 * Session. The Host is the only party that imports: it exports from Chrome,
 * checks the site scope, re-checks authority, and sends `state.import` itself.
 */
export class BrowserSourceService {
  readonly liveTabs: ChromeSharedTabs | undefined;
  readonly #deploymentId: DeploymentId;
  readonly #store: BrowserSourceStore;
  readonly #requests: SignInRequests;
  readonly #browser: Pick<BrowserService, "applySiteCookies" | "signInTarget">;
  /** Signs with the Host identity key the invitation's authority names. */
  readonly #sign: (bytes: Uint8Array) => string;
  readonly #canonicalOrigin: string;
  readonly #extensionDirectory: string | null;
  readonly #fixedBundledExtensionVersion: string | null | undefined;
  #cachedManifestMtimeMs: number | null = null;
  #cachedManifestVersion: string | null = null;
  readonly #currentRoute: () => Promise<PersonalHostAccessRouteEnvelope | null>;
  readonly #log: (event: string, fields: Record<string, unknown>) => void;
  readonly #onError: (error: unknown) => void;
  readonly #now: () => number;
  readonly #connections = new Map<BrowserSourceId, SourceSocket>();
  readonly #sockets = new Set<WebSocket>();
  readonly #pendingHandshakes = new Set<WebSocket>();
  /** Authenticated sources not yet ready; they replace a live connection only once ready. */
  readonly #authenticating = new Set<SourceSocket>();
  readonly #pendingByAddress = new Map<string, number>();
  readonly #turns = new Map<string, Promise<unknown>>();
  /** Invocations whose `state.import` crossed the submit edge and lost their reply (rule 4). */
  readonly #uncertainInvocations = new Set<string>();
  readonly #pairChallenges = new Map<string, number[]>();
  readonly #drains = new Map<UserId, Promise<void>>();
  readonly #calls = new Map<string, number[]>();
  readonly #heartbeat: ReturnType<typeof setInterval>;
  readonly #computerName:
    ((ownerId: UserId, deviceId: DeviceId) => Promise<string | null>) | undefined;
  readonly #pairingDevice: ((ownerId: UserId) => Promise<DeviceId | undefined>) | undefined;
  readonly #refusesSite: (site: string) => Promise<boolean>;
  #closed = false;

  constructor(options: {
    readonly liveTabs?: ChromeSharedTabs;
    readonly computerName?: (ownerId: UserId, deviceId: DeviceId) => Promise<string | null>;
    readonly pairingDevice?: (ownerId: UserId) => Promise<DeviceId | undefined>;
    readonly deploymentId: DeploymentId;
    readonly store: BrowserSourceStore;
    readonly requests: SignInRequests;
    readonly browser: Pick<BrowserService, "applySiteCookies" | "signInTarget">;
    readonly sign: (bytes: Uint8Array) => string;
    readonly canonicalOrigin: string;
    /** A networked Home's app host suffix: the sites of its apps are refused as its own. */
    readonly appHostSuffix?: string | undefined;
    /** The unpacked extension folder the desktop app keeps current, when there is one. */
    readonly extensionDirectory?: string | null;
    /** Version of the bundled extension; derived from `extensionDirectory/manifest.json` when omitted. */
    readonly bundledExtensionVersion?: string | null;
    readonly currentRoute: () => Promise<PersonalHostAccessRouteEnvelope | null>;
    readonly log?: (event: string, fields: Record<string, unknown>) => void;
    readonly onError?: (error: unknown) => void;
    readonly now?: () => number;
  }) {
    this.liveTabs = options.liveTabs;
    this.#pairingDevice = options.pairingDevice;
    this.#computerName = options.computerName;
    this.#deploymentId = options.deploymentId;
    this.#store = options.store;
    this.#requests = options.requests;
    this.#browser = options.browser;
    this.#sign = options.sign;
    this.#canonicalOrigin = options.canonicalOrigin;
    this.#extensionDirectory = options.extensionDirectory ?? null;
    this.#fixedBundledExtensionVersion =
      options.bundledExtensionVersion !== undefined
        ? normalizeDottedVersion(options.bundledExtensionVersion)
        : undefined;
    this.#currentRoute = options.currentRoute;
    this.#log = options.log ?? (() => {});
    this.#onError = options.onError ?? (() => {});
    this.#now = options.now ?? Date.now;
    this.#refusesSite = signInSiteRefusal({
      canonicalOrigin: options.canonicalOrigin,
      currentRoute: options.currentRoute,
      appHostSuffix: options.appHostSuffix,
    });
    this.#heartbeat = setInterval(() => {
      void this.#pulse().catch(() => {});
    }, heartbeatMs);
    this.#heartbeat.unref?.();
  }

  /** `route` is the remote destination the invitation lists, if any. */
  async createPairing(input: {
    readonly ownerId: UserId;
    readonly route: PersonalHostAccessRouteEnvelope | null;
    readonly replaceSourceId?: BrowserSourceId | null;
  }): Promise<{ readonly code: string; readonly expiresAt: string; readonly pairingId: string }> {
    const code = randomBytes(32).toString("base64url");
    const pairingId = randomUUID();
    const expiresAt = new Date(this.#now() + pairingLifetimeMs);
    const deviceId = await this.#pairingDevice?.(input.ownerId);
    await this.#store.createPairing({
      ...(deviceId ? { deviceId } : {}),
      codeHash: digest(code),
      ownerId: input.ownerId,
      expiresAt,
      canonicalOrigin: this.#canonicalOrigin,
      remoteOrigin: input.route?.document.route.origin ?? null,
      remoteGeneration: input.route?.document.route.generation ?? null,
      replaceSourceId: input.replaceSourceId ?? null,
      pairingId,
    });
    return { code, expiresAt: expiresAt.toISOString(), pairingId };
  }

  async pair(
    input: unknown,
    ingressOrigin: string,
  ): Promise<{ readonly sourceId: BrowserSourceId; readonly token: string }> {
    const parsed = BrowserSourcePairV6InputSchema.parse(input);
    if (
      parsed.version < browserSourceWireFloor ||
      parsed.version > browserSourceWireCurrent ||
      (parsed.capability === "live-tabs" &&
        (parsed.version < browserSourceTabWire || !this.liveTabs))
    ) {
      throw new OpensteerError({
        code: "bad_request",
        reason: "unsupported-version",
        message: "Update the Opensteer extension and Opensteer so their versions match.",
      });
    }
    await this.#admitDestination(parsed, ingressOrigin);
    const token = randomBytes(32).toString("base64url");
    const source = await this.#store.consumePairing({
      codeHash: digest(parsed.code),
      tokenHash: digest(token),
      liveTabsOnly: parsed.capability === "live-tabs",
      name: parsed.name,
      origin: parsed.origin,
      routeGeneration: parsed.routeGeneration,
      replaces: parsed.replaces
        ? { sourceId: parsed.replaces.sourceId, tokenHash: digest(parsed.replaces.token) }
        : null,
    });
    for (const retiredId of source.replacedSourceIds) {
      await this.liveTabs?.stopSource(retiredId);
      this.#endConnections(retiredId, source.ownerId);
    }
    this.#log("browser_source.paired", {
      sourceId: source.id,
      replacedCount: source.replacedSourceIds.length,
      ingress: ingressKind(ingressOrigin),
      version: parsed.version,
    });
    return { sourceId: source.id, token };
  }

  /**
   * Proves this Host holds the invitation's key for a destination it serves,
   * before the extension sends the one-use code or a replaced connection's
   * token. Unauthenticated, so bounded per address like source handshakes.
   */
  async pairChallenge(
    input: unknown,
    ingressOrigin: string,
    address: string,
  ): Promise<{ readonly signature: string }> {
    const challenge = BrowserSourcePairChallengeSchema.parse(input);
    if (!this.#admitPairChallenge(address)) {
      throw new OpensteerError({
        code: "resource_exhausted",
        message: "Too many Chrome connection attempts. Wait a minute and try again.",
      });
    }
    await this.#admitDestination(challenge, ingressOrigin);
    return { signature: this.#sign(browserSourcePairChallengeBytes(challenge)) };
  }

  /**
   * Accepts an upgraded source socket; only its first bounded frame may
   * authenticate it. `query` is the upgrade URL's: a wire-4 extension states no
   * `wire`, a newer one states the highest it speaks.
   */
  acceptSocket(
    socket: WebSocket,
    ingressOrigin: string,
    address: string,
    query: URLSearchParams,
  ): void {
    if (this.#closed) {
      socket.close(1012, "Host stopping");
      return;
    }
    const stated = parseWireQuery(query);
    if (stated.kind === "invalid") {
      socket.close(1008, "Invalid wire version");
      return;
    }
    const wire = negotiateWire(stated.kind === "valid" ? stated.wire : null);
    const tolerant = wire.kind === "negotiated" && wire.wire >= tolerantWire;
    if ((this.#pendingByAddress.get(address) ?? 0) >= maxPendingSourceConnections) {
      socket.close(1013, "Source connection capacity reached");
      return;
    }
    this.#sockets.add(socket);
    this.#pendingHandshakes.add(socket);
    this.#pendingByAddress.set(address, (this.#pendingByAddress.get(address) ?? 0) + 1);
    const clearPending = () => {
      if (!this.#pendingHandshakes.delete(socket)) return;
      const count = (this.#pendingByAddress.get(address) ?? 1) - 1;
      if (count === 0) this.#pendingByAddress.delete(address);
      else this.#pendingByAddress.set(address, count);
    };
    let peer: SourceSocket | null = null;
    let authenticating = false;
    let challengedSourceId: BrowserSourceId | null = null;
    let destination: { origin: string; routeGeneration: number | null } | null = null;
    let challengeAdmitted = false;
    let challenge: BrowserSourceChallenge | null = null;
    const helloTimer = setTimeout(() => {
      this.#log("browser_source.rejected", {
        reason: "auth-timeout",
        ingress: ingressKind(ingressOrigin),
      });
      socket.close(1008, "Source authentication timed out");
    }, helloTimeoutMs);
    socket.on("message", (raw: RawData, isBinary: boolean) => {
      if (isBinary) {
        socket.close(1003, "JSON frames only");
        return;
      }
      const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.toString());
      if (bytes.byteLength > (peer ? maxBrowserSourceFrameBytes : 4_096)) {
        socket.close(1009, "Frame too large");
        return;
      }
      const message = readSourceMessage(
        bytes.toString("utf8"),
        tolerant && wire.kind === "negotiated" ? wire.wire : 4,
      );
      if (!message) {
        socket.close(1007, "Invalid source frame");
        return;
      }
      if (message.type === "unknown") {
        if (!peer) socket.close(1008, "Verify Host before authentication");
        return;
      }
      if (!peer) {
        if (message.type === "source.challenge" && challengedSourceId === null && !authenticating) {
          challengedSourceId = message.sourceId;
          destination = { origin: message.origin, routeGeneration: message.routeGeneration };
          challenge = {
            origin: message.origin,
            routeGeneration: message.routeGeneration,
            sourceId: message.sourceId,
            nonce: message.nonce,
          };
          const challenged = challenge;
          void this.#admitDestination(destination, ingressOrigin)
            .then(() => {
              if (socket.readyState !== WebSocket.OPEN) return;
              const signature = this.#sign(browserSourceChallengeBytes(challenged));
              challengeAdmitted = true;
              socket.send(
                JSON.stringify(
                  tolerant && wire.kind === "negotiated"
                    ? ({
                        type: "source.proof",
                        nonce: message.nonce,
                        signature,
                        wire: wire.wire,
                      } satisfies BrowserSourceHostFrame)
                    : ({
                        type: "source.proof",
                        nonce: message.nonce,
                        signature,
                      } satisfies BrowserSourceHostMessage),
                ),
              );
            })
            .catch((error: unknown) => this.#rejectHandshake(socket, error, challenged));
          return;
        }
        if (
          message.type !== "source.hello" ||
          authenticating ||
          !challengeAdmitted ||
          challengedSourceId !== message.sourceId ||
          !destination
        ) {
          socket.close(1008, "Verify Host before authentication");
          return;
        }
        authenticating = true;
        void this.#authenticateSocket(socket, message, destination, ingressOrigin, wire)
          .then((connected) => {
            if (!connected) return;
            peer = connected;
            clearPending();
            clearTimeout(helloTimer);
            this.#sourceReady(connected);
          })
          .catch((error: unknown) => this.#rejectHandshake(socket, error, challenge));
        return;
      }
      if (message.type === "source.hello" || message.type === "source.challenge") {
        socket.close(1008, "Duplicate authentication");
        return;
      }
      if (message.type === "pong") {
        peer.lastPongAt = this.#now();
        return;
      }
      if (message.type === "source.disconnect") {
        const disconnecting = peer;
        void this.revokeSource({ ownerId: disconnecting.ownerId, sourceId: disconnecting.sourceId })
          .catch(this.#onError)
          .finally(() => socket.close(1000, "Disconnected in Chrome"));
        return;
      }
      if (
        message.type === "tab.shared" ||
        message.type === "tab.unshared" ||
        message.type === "tab.detached" ||
        message.type === "tab.result" ||
        message.type === "tab.event"
      ) {
        if (!peer.tabRelay) return;
        if (bytes.byteLength > browserSourceTabFrameBytes) {
          socket.close(1009, "Chrome tab frame too large");
          return;
        }
        try {
          const recorded = peer.tabRelay.receive(message);
          if (recorded && message.type === "tab.detached") {
            const source = peer;
            void recorded
              .then(() => {
                if (
                  wire.kind === "negotiated" &&
                  wire.wire >= browserSourceTabDetachReplayWire &&
                  socket.readyState === WebSocket.OPEN &&
                  this.#connections.get(source.sourceId) === source
                )
                  socket.send(JSON.stringify(message), (error) => {
                    if (error) socket.close();
                  });
              })
              .catch((error: unknown) => {
                this.#onError(error);
                socket.close(1011, "Chrome detach receipt could not be recorded");
              });
          }
        } catch {
          socket.close(1007, "Invalid Chrome tab frame");
        }
        return;
      }
      const pending = peer.pending.get(message.operationId);
      // A source can finish after the caller's timeout. Its stale reply must
      // not disconnect unrelated concurrent operations.
      if (!pending) return;
      peer.pending.delete(message.operationId);
      clearTimeout(pending.timeout);
      pending.resolve(message);
    });
    socket.on("close", (code: number, reason: Buffer) => {
      clearTimeout(helloTimer);
      this.#sockets.delete(socket);
      clearPending();
      if (!peer) return;
      if (this.#connections.get(peer.sourceId) === peer) this.#connections.delete(peer.sourceId);
      peer.tabRelay?.close();
      this.#log("browser_source.disconnected", {
        sourceId: peer.sourceId,
        code,
        reason: reason.toString("utf8") || null,
        lifetimeMs: Math.max(0, this.#now() - peer.connectedAt),
      });
      rejectPending(peer, new Error("Browser source disconnected"));
      void this.#store.markSeen(peer.sourceId).catch(this.#onError);
    });
    socket.on("error", () => socket.close());
  }

  async grantableChromeTabs(ownerId: UserId) {
    return (await this.chromeTabGrantCatalog(ownerId)).chromeTabs;
  }

  async chromeTabGrantCatalog(ownerId: UserId, sources?: readonly BrowserSourceRecord[]) {
    const companions = (sources ?? (await this.#store.list(ownerId))).filter(
      (source) => source.liveTabsOnly,
    );
    const entries = await Promise.all(
      companions.map(async ({ id, name, deviceId }) => {
        const computerName = deviceId && (await this.#computerName?.(ownerId, deviceId));
        return computerName ? { sourceId: id, computerName, paired: true } : name;
      }),
    );
    const chromeTabs = entries.filter((entry) => typeof entry !== "string");
    const chromeTabsRepairNames = entries.filter((entry) => typeof entry === "string");
    return {
      chromeTabs,
      chromeTabsNeedPairing: chromeTabsRepairNames.length > 0,
      chromeTabsRepairNames,
    };
  }

  async listState(input: { readonly ownerId: UserId }): Promise<BrowserSourcesState> {
    const [sources, grants, currentRoute] = await Promise.all([
      this.#store.list(input.ownerId),
      this.#store.listGrants(input.ownerId),
      this.#currentRoute(),
    ]);
    const active = new Set(sources.map((source) => source.id));
    const bundledExtensionVersion = this.#bundledExtensionVersion();
    return {
      ...(await this.chromeTabGrantCatalog(input.ownerId, sources)),
      ...(bundledExtensionVersion !== null ? { bundledExtensionVersion } : {}),
      extensionDirectory: this.#extensionDirectory,
      sources: sources.map((source) => {
        const peer = this.#connections.get(source.id);
        const connected = Boolean(peer?.ready);
        const extensionVersion = connected
          ? (peer?.extensionVersion ?? null)
          : source.extensionVersion;
        const extensionInstallType = connected
          ? (peer?.extensionInstallType ?? null)
          : source.extensionInstallType;
        const reconnectReason = this.#reconnectReason(source, currentRoute);
        return {
          connected,
          ...(source.liveTabsOnly ? { capability: "live-tabs" as const } : {}),
          createdAt: source.createdAt.toISOString(),
          ...(extensionInstallType !== null ? { extensionInstallType } : {}),
          ...(extensionVersion !== null ? { extensionVersion } : {}),
          id: source.id,
          lastSeenAt: source.lastSeenAt?.toISOString() ?? null,
          name: source.name,
          ...(source.pairingId !== null ? { pairingId: source.pairingId } : {}),
          ...(reconnectReason !== null ? { reconnectReason } : {}),
        };
      }),
      sites: grants.map((grant) => ({
        createdAt: grant.createdAt.toISOString(),
        lastSignedInAt: grant.lastSignedInAt?.toISOString() ?? null,
        preferredSourceId:
          grant.preferredSourceId && active.has(grant.preferredSourceId)
            ? grant.preferredSourceId
            : null,
        site: grant.site,
        deploymentId: grant.deploymentId,
      })),
      supportsReplaceSource: true,
    };
  }

  /** What each of the owner's Chrome profiles reports for the site of `url`. */
  async inspect(input: {
    readonly ownerId: UserId;
    readonly url: string;
  }): Promise<BrowserSourceInspection> {
    const site = parseSignInSite(input.url);
    const [sources, currentRoute] = await Promise.all([
      this.#cookieSources(input.ownerId),
      this.#currentRoute(),
    ]);
    const candidates = await this.#candidates(sources, site);
    return {
      site,
      supportsSkip: true,
      candidates: candidates.map((candidate) => {
        const reconnectReason = this.#reconnectReason(candidate.source, currentRoute);
        return {
          lastSeenAt: candidate.source.lastSeenAt?.toISOString() ?? null,
          name: candidate.source.name,
          ...(reconnectReason !== null ? { reconnectReason } : {}),
          sourceId: candidate.source.id,
          status: candidate.status,
        };
      }),
    };
  }

  async renameSource(input: {
    readonly ownerId: UserId;
    readonly sourceId: BrowserSourceId;
    readonly name: string;
  }): Promise<void> {
    if (!(await this.#store.rename(input))) {
      throw new OpensteerError({
        code: "not_found",
        message: "That Chrome is no longer connected.",
      });
    }
  }

  async revokeSource(input: {
    readonly ownerId: UserId;
    readonly sourceId: BrowserSourceId;
  }): Promise<boolean> {
    const revoked = await this.#store.revoke(input);
    if (revoked) {
      await this.liveTabs?.stopSource(input.sourceId);
      this.liveTabs?.closeForSource(input.sourceId);
      this.#endConnections(input.sourceId, input.ownerId);
    }
    return revoked;
  }

  /** Stops future sign-ins to the site; browsers already signed in stay signed in. */
  async removeSite(input: {
    readonly administration?: AdministrationCommandIdentity | undefined;
    readonly ownerId: UserId;
    readonly deploymentId: DeploymentId;
    readonly site: string;
  }): Promise<void> {
    await this.#store.removeGrant({ ...input, site: parseSignInSite(input.site) });
  }

  /**
   * The owner signs the site of `url` in, in a session they control, and the
   * site is remembered for the personal deployment. The click is the consent.
   */
  async sessionSignIn(input: {
    readonly ownerId: UserId;
    readonly surfaceId?: string;
    readonly sessionId: string;
    readonly url: string;
    readonly sourceId: BrowserSourceId | null;
    readonly idempotencyKey: string;
  }): Promise<BrowserSignInOutcome> {
    const site = parseSignInSite(input.url);
    if (await this.#refusesSite(site)) return problem("not-allowed", site, null);
    const target = await this.#browser.signInTarget({
      ownerId: input.ownerId,
      sessionId: parseSignInSessionId(input.sessionId),
      ...(input.surfaceId ? { surfaceId: input.surfaceId } : {}),
    });
    if (!target) {
      throw new OpensteerError({ code: "not_found", message: "Browser Session not found." });
    }
    const invocationId = invocationUuid(`owner:${input.ownerId}:${input.idempotencyKey}`);
    const receipt = await this.#store.getSignIn({ ownerId: input.ownerId, invocationId });
    if (receipt) return appliedOutcome(assertReceiptScope(receipt, target.sessionId, site));
    if (this.#uncertainInvocations.has(invocationId)) {
      throw new OperationOutcomeUnknown(
        "The sign-in may have been applied. Check the page before trying again.",
      );
    }
    if (!target.live) return problem("session-closed", site, null);
    if (!target.stateImport) return problem(stateImportRefusal(target), site, null);
    const choice = await this.#chooseForOwner(
      input.ownerId,
      target.deploymentId,
      site,
      input.sourceId,
    );
    if ("problem" in choice) return problem(choice.problem, site, choice.sourceName);
    const delivered = await this.#deliver({
      actor: "owner",
      invocationId,
      ownerId: input.ownerId,
      rememberSite: true,
      requestId: null,
      requireGrant: false,
      site,
      source: choice.source,
      target,
    });
    // Neither stop applies: an owner's own sign-in needs no grant or Request.
    if (delivered.status === "grant-removed" || delivered.status === "request-closed") {
      throw new Error("Owner sign-in stopped at a check it does not make");
    }
    return delivered;
  }

  /**
   * An agent copies one site's Chrome cookies into one live session. A
   * remembered site copies at once; anything else opens one Request, which
   * completes by itself once a connected Chrome can supply the cookies.
   */
  async agentCopyChromeCookies(input: AgentCopyInput): Promise<ChromeCookiesResult> {
    const site = parseSignInSite(input.site);
    if (await this.#refusesSite(site)) return unavailable(site, "not-allowed");
    const target = await this.#browser.signInTarget({
      agentBindingId: `run:${input.runId}`,
      ownerId: input.ownerId,
      tabId: input.tabId,
    });
    if (!target?.live) return unavailable(site, "session-closed");
    const sessionId = target.sessionId;
    const invocationId = invocationUuid(`agent:${input.runId}:${input.callId}`);
    const receipt = await this.#store.getSignIn({ ownerId: input.ownerId, invocationId });
    if (receipt) return copiedResult(assertReceiptScope(receipt, sessionId, site));
    if (this.#uncertainInvocations.has(invocationId)) {
      throw new OperationOutcomeUnknown(
        "The sign-in may have been applied. Check the page before trying again.",
      );
    }
    const prior = await this.#requests.findByCallIdentity({
      callId: input.callId,
      originatingRunId: input.runId,
    });
    if (prior) {
      this.#assertRequestTab(prior, input.tabId);
      return this.#requestResult(prior, sessionId, site);
    }
    if (!target.stateImport) return unavailable(site, stateImportRefusal(target));
    const grant = await this.#store.getGrant({
      ownerId: input.ownerId,
      site,
      deploymentId: target.deploymentId,
    });
    const sources = await this.#cookieSources(input.ownerId);
    const candidates = grant ? [] : await this.#candidates(sources, site);
    if (!this.#admitCall(input.runId, sessionId, site)) return unavailable(site, "rate-limited");
    if (candidates.length > 0 && candidates.every((candidate) => candidate.status === "no-state"))
      return unavailable(site, "chrome-signed-out");
    const pending = await this.#requests.findPendingBrowserSignIn({
      originatingRunId: input.runId,
      ownerId: input.ownerId,
      site,
    });
    if (pending) {
      this.#assertRequestTab(pending, input.tabId);
      return this.#completePending(pending, grant, sources, sessionId, site);
    }
    const ask = () => this.#openRequest({ ...input, site, target });
    if (grant) {
      const chosen = await this.#standingSource(grant, sources, site);
      if (chosen) {
        const delivered = await this.#deliver({
          actor: "agent",
          invocationId,
          ownerId: input.ownerId,
          rememberSite: false,
          requestId: null,
          requireGrant: true,
          site,
          source: chosen,
          target,
        });
        const result = agentResult(delivered, site);
        if (result) return result;
      }
      return ask();
    }
    const asked = await ask();
    // A Chrome that connected after `candidates` may have run its check before
    // this Request was stored; check again for it.
    const connectedSince = (await this.#cookieSources(input.ownerId)).some(
      (source) =>
        this.#isConnected(source.id) &&
        !candidates.some(
          (candidate) => candidate.source.id === source.id && candidate.status !== "offline",
        ),
    );
    if (asked.status === "pending" && !asked.replayed && connectedSince) {
      const request = await this.#requests.get(asked.requestId);
      if (request) await this.#endIfUnservable(input.ownerId, request, new Map());
    }
    return asked;
  }

  /**
   * The owner's answer to a sign-in Request. Allow remembers the site for the
   * personal deployment, then signs in; a problem leaves the Request pending
   * and is returned so the card can show how to fix it.
   */
  async respond(input: {
    readonly ownerId: UserId;
    readonly settlementSessionId?: string;
    readonly requestId: RequestId;
    readonly expectedRevision: string;
    readonly decision: BrowserSignInDecision;
  }): Promise<BrowserSignInOutcome | null> {
    const request = await this.#requests.get(input.requestId);
    if (
      !request ||
      request.requestedBy !== input.ownerId ||
      request.payload.kind !== "browser.sign-in"
    ) {
      throw new OpensteerError({ code: "not_found", message: "Sign-in Request not found." });
    }
    const { sessionId, site } = request.payload;
    if (input.decision.decision === "decline") {
      // In the Request's turn, so a delivery already past its last check
      // finishes first and one that has not reached it sees the decline.
      await this.#inTurn(`request\0${request.id}`, () =>
        this.#requests.declineBrowserSignInRequest({
          requestId: input.requestId,
          resolvedBy: input.ownerId,
          expectedRevision: input.expectedRevision,
          ...(input.settlementSessionId ? { settlementSessionId: input.settlementSessionId } : {}),
        }),
      );
      return null;
    }
    if (input.decision.decision === "skip") {
      await this.#inTurn(`request\0${request.id}`, () =>
        this.#requests.skipBrowserSignInRequest({
          requestId: input.requestId,
          resolvedBy: input.ownerId,
          expectedRevision: input.expectedRevision,
          ...(input.settlementSessionId ? { settlementSessionId: input.settlementSessionId } : {}),
        }),
      );
      return null;
    }
    if (request.status !== "pending") {
      const settled = BrowserSignInRequestResponseSchema.safeParse(
        request.status === "fulfilled" && request.response.kind === "external"
          ? request.response.value
          : undefined,
      );
      if (settled.success) {
        switch (settled.data.outcome) {
          case "applied":
            return {
              profileName: settled.data.profileName,
              site,
              sourceName: settled.data.sourceName,
              status: "applied",
            };
          case "not-signed-in":
            return problem("no-state", site, null);
          case "chrome-unreachable":
            return problem("chrome-offline", site, null);
          case "session-closed":
            return problem("session-closed", site, null);
          case "unconfirmed":
            throw new OperationOutcomeUnknown(
              "The sign-in may have been applied. Check the page before trying again.",
            );
        }
      }
      throw new OpensteerError({ code: "conflict", message: "The sign-in Request is closed." });
    }
    if (await this.#refusesSite(site)) return problem("not-allowed", site, null);
    const deliverDecision = input.decision;
    const delivered = await this.#inTurn(`request\0${request.id}`, async () => {
      const source = await this.#store.get(deliverDecision.sourceId, input.ownerId);
      if (!source || source.liveTabsOnly) {
        throw new OpensteerError({
          code: "not_found",
          message: "That Chrome is no longer connected.",
        });
      }
      if (deliverDecision.decision === "retry") {
        // Automatic retries must never recreate a site grant the owner removed.
        const grant = await this.#store.getGrant({
          ownerId: input.ownerId,
          deploymentId: this.#deploymentId,
          site,
        });
        if (!grant || grant.preferredSourceId !== source.id) {
          return problem("site-removed", site, source.name);
        }
      } else {
        await this.#store.upsertGrant({
          ownerId: input.ownerId,
          preferredSourceId: source.id,
          site,
          deploymentId: this.#deploymentId,
          requestReview: {
            requestId: input.requestId,
            revision: input.expectedRevision,
            browserSessionId: sessionId,
            ...(input.settlementSessionId
              ? { settlementSessionId: input.settlementSessionId }
              : {}),
          },
        });
      }
      return this.#deliverRequestInTurn(request, source, input);
    });
    if (delivered.status === "request-closed") {
      throw new OpensteerError({ code: "conflict", message: "The sign-in Request is closed." });
    }
    return delivered;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#heartbeat);
    this.liveTabs?.close();
    for (const socket of this.#sockets) socket.close(1001, "Host stopping");
    this.#connections.clear();
  }

  disconnectRouteAdmittedSources(): void {
    for (const peer of [...this.#connections.values(), ...this.#authenticating]) {
      if (peer.routeGeneration !== null) this.#routeChanged(peer.socket);
    }
  }

  /** Ends the source's live connection and any connection still authenticating for it. */
  #endConnections(sourceId: BrowserSourceId, ownerId: UserId): void {
    for (const peer of [this.#connections.get(sourceId), ...this.#authenticating]) {
      if (peer?.sourceId === sourceId && peer.ownerId === ownerId)
        this.#sourceUnauthorized(peer.socket);
    }
  }

  #sourceReady(peer: SourceSocket): void {
    this.#log("browser_source.connected", {
      sourceId: peer.sourceId,
      wire: peer.wire,
      extensionVersion: peer.extensionVersion ?? null,
      installType: peer.extensionInstallType ?? null,
      ingress: ingressKind(peer.origin),
    });
    void this.#inTurn(`source-health\0${peer.sourceId}`, () =>
      this.#store.recordAuthenticatedHello({
        sourceId: peer.sourceId,
        extensionVersion: peer.extensionVersion,
        extensionInstallType: peer.extensionInstallType,
      }),
    ).catch(this.#onError);
    if (peer.liveTabsOnly) return;
    const previous = this.#drains.get(peer.ownerId) ?? Promise.resolve();
    const drain = previous
      .then(() => this.#drain(peer.ownerId, peer.sourceId))
      .then(() => this.#endUnservable(peer.ownerId, peer.sourceId))
      .catch(this.#onError)
      .finally(() => {
        if (this.#drains.get(peer.ownerId) === drain) this.#drains.delete(peer.ownerId);
      });
    this.#drains.set(peer.ownerId, drain);
  }

  /**
   * Completes pending Requests this Chrome can now answer: those whose site
   * was allowed with this Chrome preferred, or allowed with no usable
   * preference when this is the only Chrome signed in. Others stay pending.
   */
  async #drain(ownerId: UserId, sourceId: BrowserSourceId): Promise<void> {
    let after: RequestId | null = null;
    for (;;) {
      if (this.#closed || !this.#isConnected(sourceId)) return;
      const page: readonly Request[] = await this.#requests.listDeliverableBrowserSignIns({
        after,
        limit: drainPageSize,
        ownerId,
        sourceId,
      });
      const sources = await this.#cookieSources(ownerId);
      const ready = sources.find((source) => source.id === sourceId);
      if (!ready) return;
      for (const request of page) {
        if (this.#closed || !this.#isConnected(sourceId)) return;
        if (request.payload.kind !== "browser.sign-in") continue;
        const grant = await this.#store.getGrant({
          ownerId,
          site: request.payload.site,
          deploymentId: this.#deploymentId,
        });
        if (!grant) continue;
        const chosen = await this.#standingSource(grant, sources, request.payload.site);
        if (chosen?.id !== sourceId) continue;
        try {
          await this.#deliverRequest(request, ready);
        } catch (error) {
          this.#onError(error);
        }
      }
      if (page.length < drainPageSize) return;
      after = page.at(-1)!.id;
    }
  }

  /**
   * Ends pending Requests nobody has allowed once every Chrome is connected
   * and none has a sign-in to the site, so the agent can try another way in
   * instead of waiting on a card with no Allow. The same rule
   * `agentCopyChromeCookies` applies before it opens one.
   */
  async #endUnservable(ownerId: UserId, sourceId: BrowserSourceId): Promise<void> {
    const unservable = new Map<string, Promise<BrowserSignInRequestResponse | null>>();
    let after: RequestId | null = null;
    for (;;) {
      if (this.#closed || !this.#isConnected(sourceId)) return;
      const page: readonly Request[] = await this.#requests.listUngrantedBrowserSignIns({
        after,
        limit: drainPageSize,
        ownerId,
      });
      if (page.length === 0) return;
      for (const request of page) {
        if (this.#closed || !this.#isConnected(sourceId)) return;
        try {
          await this.#endIfUnservable(ownerId, request, unservable);
        } catch (error) {
          this.#onError(error);
        }
      }
      if (page.length < drainPageSize) return;
      after = page.at(-1)!.id;
    }
  }

  /** `unservable` memoizes each site's check across one pass. */
  async #endIfUnservable(
    ownerId: UserId,
    request: Request,
    unservable: Map<string, Promise<BrowserSignInRequestResponse | null>>,
  ): Promise<void> {
    if (request.payload.kind !== "browser.sign-in") return;
    const { site } = request.payload;
    let check = unservable.get(site);
    if (!check) {
      check = this.#unservableResponse(ownerId, site);
      unservable.set(site, check);
    }
    const response = await check;
    if (!response) return;
    // In the Request's turn, after an Allow already delivering.
    await this.#inTurn(`request\0${request.id}`, async () => {
      const grant = await this.#store.getGrant({
        ownerId,
        site,
        deploymentId: this.#deploymentId,
      });
      if (grant) return;
      await this.#requests.fulfilBrowserSignInRequest({
        ownerId,
        requestId: request.id,
        response,
      });
    });
  }

  async #unservableResponse(
    ownerId: UserId,
    site: string,
  ): Promise<BrowserSignInRequestResponse | null> {
    const candidates = await this.#candidates(await this.#cookieSources(ownerId), site);
    if (
      candidates.length === 0 ||
      !candidates.every((candidate) => candidate.status === "no-state")
    ) {
      return null;
    }
    return { outcome: "not-signed-in" };
  }

  /**
   * The Chrome a standing grant signs in with right now: its preferred Chrome
   * when connected, else, with no usable preference, the only connected
   * Chrome signed in to the site. Null when the owner has to act.
   */
  async #standingSource(
    grant: BrowserSiteGrantRecord,
    sources: readonly BrowserSourceRecord[],
    site: string,
  ): Promise<BrowserSourceRecord | null> {
    const preferred = sources.find((source) => source.id === grant.preferredSourceId);
    if (preferred) return this.#isConnected(preferred.id) ? preferred : null;
    const available = (await this.#candidates(sources, site)).filter(
      (candidate) => candidate.status === "available",
    );
    return available.length === 1 ? available[0]!.source : null;
  }

  /**
   * An agent asked again while its Request is pending. If the site has been
   * allowed some other way since (the toolbar, another card) and a Chrome can
   * answer, the Request completes now instead of waiting for a reconnect.
   */
  async #completePending(
    request: Request,
    grant: BrowserSiteGrantRecord | null,
    sources: readonly BrowserSourceRecord[],
    sessionId: BrowserSessionId,
    site: string,
  ): Promise<ChromeCookiesResult> {
    const sameSession =
      request.payload.kind === "browser.sign-in" && request.payload.sessionId === sessionId;
    const chosen = grant && sameSession ? await this.#standingSource(grant, sources, site) : null;
    if (!chosen) return { status: "pending", site, requestId: request.id, replayed: true };
    try {
      const delivered = await this.#deliverRequest(request, chosen);
      if (delivered.status === "applied") return copiedResult(delivered);
    } catch (error) {
      if (!(error instanceof OperationOutcomeUnknown)) throw error;
    }
    const current = (await this.#requests.get(request.id)) ?? request;
    return this.#requestResult(current, sessionId, site);
  }

  /** One Request delivers at a time, and never alongside its decline. */
  #deliverRequest(request: Request, source: BrowserSourceRecord): Promise<RequestDelivery> {
    return this.#inTurn(`request\0${request.id}`, () =>
      this.#deliverRequestInTurn(request, source),
    );
  }

  async #deliverRequestInTurn(
    request: Request,
    source: BrowserSourceRecord,
    review?: { readonly settlementSessionId?: string; readonly expectedRevision: string },
  ): Promise<RequestDelivery> {
    if (request.payload.kind !== "browser.sign-in") throw new Error("Not a sign-in Request");
    const invocationId = invocationUuid(`request:${request.id}`);
    const { site } = request.payload;
    const sessionId = parseSignInSessionId(request.payload.sessionId);
    const target = await this.#browser.signInTarget({
      ownerId: request.requestedBy,
      sessionId,
      ...(request.payload.tabId ? { tabId: request.payload.tabId } : {}),
    });
    const closed = async (): Promise<RequestDelivery> => {
      const settled = await this.#requests.fulfilBrowserSignInRequest({
        ownerId: request.requestedBy,
        requestId: request.id,
        response: { outcome: "session-closed" },
      });
      if (!settled) return { status: "request-closed" };
      return problem("session-closed", site, null);
    };
    if (!target?.live || target.deploymentId !== this.#deploymentId) return closed();
    if (!target.stateImport) return problem(stateImportRefusal(target), site, null);
    if (!this.#isConnected(source.id)) return problem("chrome-offline", site, source.name);
    let delivered: Delivery;
    try {
      delivered = await this.#deliver({
        actor: "request",
        ...(review?.settlementSessionId ? { settlementSessionId: review.settlementSessionId } : {}),
        ...(review ? { expectedRequestRevision: review.expectedRevision } : {}),
        invocationId,
        ownerId: request.requestedBy,
        rememberSite: false,
        requestId: request.id,
        requireGrant: true,
        site,
        source,
        target,
      });
    } catch (error) {
      if (error instanceof OperationOutcomeUnknown) {
        // Durably settle the Request as unconfirmed (Sol 8) so cards clear on phone/web and
        // a Home restart cannot replay the import.
        await this.#requests.fulfilBrowserSignInRequest({
          ownerId: request.requestedBy,
          requestId: request.id,
          response: { outcome: "unconfirmed" },
        });
      }
      throw error;
    }
    if (delivered.status === "grant-removed") return problem("site-removed", site, null);
    if (delivered.status === "problem" && delivered.problem === "session-closed") return closed();
    return delivered;
  }

  async #openRequest(input: {
    readonly ownerId: UserId;
    readonly runId: RunId;
    readonly threadId: ThreadId;
    readonly deploymentId: DeploymentId;
    readonly callId: string;
    readonly reason: string;
    readonly site: string;
    readonly target: BrowserSignInTarget;
  }): Promise<ChromeCookiesResult> {
    const current = await this.#browser.signInTarget({
      ownerId: input.ownerId,
      agentBindingId: `run:${input.runId}`,
      sessionId: input.target.sessionId,
      ...(input.target.tabId ? { tabId: input.target.tabId } : {}),
    });
    if (!current?.live) return unavailable(input.site, "session-closed");
    const created = await this.#requests
      .create({
        callId: input.callId,
        kind: "browser.sign-in",
        mode: "durable",
        originatingRunId: input.runId,
        originatingThreadId: input.threadId,
        payload: {
          kind: "browser.sign-in",
          ...(input.target.tabId ? { tabId: input.target.tabId } : {}),
          reason: input.reason,
          sessionId: input.target.sessionId,
          site: input.site,
        },
        presentation: {
          detail: input.reason,
          kind: "external",
          subject: { id: input.site, kind: "browser-site" },
          title: `Use your Chrome sign-in for ${browserSiteDomain(input.site)}`,
        },
        requestedBy: input.ownerId,
        requiredActor: "requester",
      })
      .catch((error: unknown) => {
        // Method selection used a snapshot; the session can end before the
        // Request is stored, which the database refuses as closed.
        if (error instanceof OpensteerError && error.reason === browserSessionClosedReason) {
          return null;
        }
        throw error;
      });
    if (!created) return unavailable(input.site, "session-closed");
    return this.#requestResult(
      created.request,
      input.target.sessionId,
      input.site,
      created.replayed,
    );
  }

  #assertRequestTab(request: Request, tabId?: import("@opensteer/protocol").BrowserSurfaceId) {
    if (tabId && request.payload.kind === "browser.sign-in" && request.payload.tabId !== tabId)
      throw new OpensteerError({
        code: "conflict",
        message: "This sign-in Request belongs to a different tab. Return to that tab to continue.",
      });
  }

  #requestResult(
    request: Request,
    sessionId: BrowserSessionId,
    site: string,
    replayed = true,
  ): ChromeCookiesResult {
    if (
      request.payload.kind !== "browser.sign-in" ||
      request.payload.site !== site ||
      request.payload.sessionId !== sessionId
    ) {
      throw new OpensteerError({
        code: "conflict",
        message: "This call already asked for a different site or tab.",
      });
    }
    return chromeCookiesResult(request, replayed);
  }

  async #chooseForOwner(
    ownerId: UserId,
    deploymentId: DeploymentId,
    site: string,
    sourceId: BrowserSourceId | null,
  ): Promise<SourceChoice> {
    if (sourceId) {
      const source = await this.#store.get(sourceId, ownerId);
      if (!source || source.liveTabsOnly) {
        throw new OpensteerError({
          code: "not_found",
          message: "That Chrome is no longer connected.",
        });
      }
      return this.#isConnected(source.id)
        ? { source }
        : { problem: "chrome-offline", sourceName: source.name };
    }
    const [grant, sources] = await Promise.all([
      this.#store.getGrant({ ownerId, site, deploymentId }),
      this.#cookieSources(ownerId),
    ]);
    const preferred = sources.find((source) => source.id === grant?.preferredSourceId);
    if (preferred && this.#isConnected(preferred.id)) return { source: preferred };
    if (sources.length === 0) return { problem: "no-chrome", sourceName: null };
    const candidates = await this.#candidates(sources, site);
    const available = candidates.filter((candidate) => candidate.status === "available");
    if (available.length === 1 && available[0]) return { source: available[0].source };
    if (available.length > 1) return { problem: "choose-source", sourceName: null };
    const offline = candidates.filter((candidate) => candidate.status === "offline");
    const online = candidates.filter((candidate) => candidate.status !== "offline");
    const only = (list: readonly Candidate[]) => (list.length === 1 ? list[0]!.source.name : null);
    if (offline.length > 0 && online.every((candidate) => candidate.status === "no-state")) {
      return { problem: "chrome-offline", sourceName: only(offline) };
    }
    const blocked = online.find((candidate) => candidate.status !== "no-state");
    if (blocked && blocked.status !== "available" && blocked.status !== "offline") {
      return { problem: blocked.status, sourceName: blocked.source.name };
    }
    return { problem: "no-state", sourceName: only(online) };
  }

  /**
   * One sign-in: export from Chrome, check the scope, re-check authority, apply
   * to the live context, then record it. Sign-ins into one browser context and
   * site run one at a time, and an invocation already recorded is returned
   * without exporting again.
   */
  #deliver(input: DeliveryInput): Promise<Delivery> {
    return this.#inTurn(
      `context\0${input.target.profileId ?? input.target.sessionId}\0${input.site}`,
      () => this.#performDelivery(input),
    );
  }

  /** Runs `operation` after every earlier operation with the same key settles. */
  #inTurn<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.#turns.get(key) ?? Promise.resolve();
    const result = previous.then(operation, operation);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.#turns.set(key, settled);
    void settled.then(() => {
      if (this.#turns.get(key) === settled) this.#turns.delete(key);
    });
    return result;
  }

  async #performDelivery(input: DeliveryInput): Promise<Delivery> {
    const { site, source, target } = input;
    const receipt = await this.#store.getSignIn(input);
    if (receipt) return appliedOutcome(assertReceiptScope(receipt, target.sessionId, site));
    if (this.#uncertainInvocations.has(input.invocationId)) {
      throw new OperationOutcomeUnknown(
        "The sign-in may have been applied. Check the page before trying again.",
      );
    }
    if (await this.#refusesSite(site)) return problem("not-allowed", site, null);
    const peer = this.#connections.get(source.id);
    if (!peer?.ready) return problem("chrome-offline", site, source.name);
    let reply: SourceReply;
    try {
      reply = await this.#request(peer, { type: "source.export", operationId: randomUUID(), site });
    } catch {
      return problem("chrome-offline", site, source.name);
    }
    if (reply.type !== "source.export.result") return problem("chrome-offline", site, source.name);
    if (reply.result.status !== "exported") return problem(reply.result.status, site, source.name);
    let cookies;
    try {
      cookies = validateBrowserSourceSnapshot(site, reply.result.snapshot).cookies;
    } catch {
      // One site Chrome and the Host scope differently fails alone; the connection stays.
      return problem("unsupported", site, source.name);
    }
    // Every check below runs after the last round trip before the import, so
    // nothing that changed while Chrome exported is missed.
    const current = await this.#browser.signInTarget({
      ownerId: input.ownerId,
      sessionId: target.sessionId,
      ...(target.tabId ? { tabId: target.tabId } : {}),
      ...(target.agentBindingId ? { agentBindingId: target.agentBindingId } : {}),
    });
    if (!current?.live || current.deploymentId !== target.deploymentId) {
      return problem("session-closed", site, null);
    }
    const fence = await this.#store.fence({
      ownerId: input.ownerId,
      rememberSite: input.rememberSite,
      requestId: input.requestId,
      ...(input.settlementSessionId ? { settlementSessionId: input.settlementSessionId } : {}),
      ...(input.expectedRequestRevision
        ? { expectedRequestRevision: input.expectedRequestRevision }
        : {}),
      requireGrant: input.requireGrant,
      sessionId: target.sessionId,
      site,
      sourceGeneration: peer.generation,
      sourceId: source.id,
      deploymentId: target.deploymentId,
    });
    if (fence === "source-changed" || this.#connections.get(source.id) !== peer) {
      return problem("chrome-offline", site, source.name);
    }
    if (fence === "grant-removed") return { status: "grant-removed" };
    if (fence === "request-closed") return { status: "request-closed" };
    if (fence === "deployment-unavailable") {
      throw new OpensteerError({
        code: "forbidden",
        message: "Personal deployment is unavailable",
      });
    }
    const admitted = await this.#browser.signInTarget({
      ownerId: input.ownerId,
      sessionId: target.sessionId,
      ...(target.tabId ? { tabId: target.tabId } : {}),
      ...(target.agentBindingId ? { agentBindingId: target.agentBindingId } : {}),
    });
    if (!admitted?.live) return problem("session-closed", site, null);
    let applied: Awaited<ReturnType<BrowserService["applySiteCookies"]>>;
    try {
      applied = await this.#browser.applySiteCookies(target.sessionId, site, cookies);
    } catch (error) {
      if (error instanceof OperationOutcomeUnknown && input.requestId === null) {
        this.#uncertainInvocations.add(input.invocationId);
      }
      throw error;
    }
    if (applied !== "applied") return problem(applied, site, null);
    const committed = await this.#store.commitSignIn({
      actor: input.actor,
      ...(input.settlementSessionId ? { settlementSessionId: input.settlementSessionId } : {}),
      invocationId: input.invocationId,
      ownerId: input.ownerId,
      profileName: current.profileName,
      rememberSite: input.rememberSite,
      requestId: input.requestId,
      sessionId: target.sessionId,
      site,
      sourceId: source.id,
      sourceName: source.name,
      deploymentId: target.deploymentId,
    });
    return appliedOutcome(committed.receipt);
  }

  /** Inspects every connected Chrome in parallel; a failed inspect reads as offline. */
  async #candidates(
    sources: readonly BrowserSourceRecord[],
    site: string,
  ): Promise<readonly Candidate[]> {
    return Promise.all(
      sources.map(async (source): Promise<Candidate> => {
        const peer = this.#connections.get(source.id);
        if (!peer?.ready) {
          this.#log("browser_source.inspect.offline", {
            sourceId: source.id,
            reason: peer ? "not-ready" : "not-connected",
          });
          return { source, status: "offline" };
        }
        try {
          const reply = await this.#request(peer, {
            type: "source.inspect",
            operationId: randomUUID(),
            site,
          });
          if (reply.type !== "source.inspect.result" || this.#connections.get(source.id) !== peer) {
            this.#log("browser_source.inspect.offline", {
              sourceId: source.id,
              reason: "superseded",
            });
            return { source, status: "offline" };
          }
          return { source, status: reply.status };
        } catch (error) {
          this.#log("browser_source.inspect.offline", {
            sourceId: source.id,
            reason:
              error instanceof Error && error.message.includes("timed out") ? "timeout" : "error",
          });
          return { source, status: "offline" };
        }
      }),
    );
  }

  /** Derived from durable destination binding vs. current route, or post-auth version refusal. */
  #reconnectReason(
    source: BrowserSourceRecord,
    currentRoute: PersonalHostAccessRouteEnvelope | null,
  ): BrowserSourceReconnectReason | null {
    if (this.#isConnected(source.id)) return null;
    if (source.pairedOrigin !== null) {
      if (source.pairedRouteGeneration === null) {
        if (source.pairedOrigin !== this.#canonicalOrigin) return "route-changed";
      } else if (
        currentRoute?.document.route.origin !== source.pairedOrigin ||
        currentRoute.document.route.generation !== source.pairedRouteGeneration
      ) {
        return "route-changed";
      }
    }
    if (source.unsupportedVersionAt !== null) return "update-required";
    return null;
  }

  /** In-memory, so a restart forgets it; the admission ledger still bounds each Run. */
  #admitCall(runId: RunId, sessionId: BrowserSessionId, site: string): boolean {
    return admitSignIn(this.#calls, this.#now(), { runId, target: sessionId, site });
  }

  #admitPairChallenge(address: string): boolean {
    return admitWithin(this.#pairChallenges, this.#now(), pairChallengeWindowMs, [
      [address, maxPairChallengesPerAddress],
    ]);
  }

  #bundledExtensionVersion(): string | null {
    if (this.#fixedBundledExtensionVersion !== undefined) return this.#fixedBundledExtensionVersion;
    if (!this.#extensionDirectory) return null;
    const manifestPath = path.join(this.#extensionDirectory, "manifest.json");
    try {
      const mtimeMs = statSync(manifestPath).mtimeMs;
      if (this.#cachedManifestMtimeMs === mtimeMs) return this.#cachedManifestVersion;
      const version = readBundledExtensionVersion(manifestPath);
      this.#cachedManifestMtimeMs = mtimeMs;
      this.#cachedManifestVersion = version;
      return version;
    } catch {
      this.#cachedManifestMtimeMs = null;
      this.#cachedManifestVersion = null;
      return null;
    }
  }

  #isConnected(sourceId: BrowserSourceId): boolean {
    const peer = this.#connections.get(sourceId);
    return peer?.ready === true && !peer.liveTabsOnly;
  }

  async #cookieSources(ownerId: UserId): Promise<readonly BrowserSourceRecord[]> {
    return (await this.#store.list(ownerId)).filter((source) => !source.liveTabsOnly);
  }

  async #admitDestination(
    destination: { readonly origin: string; readonly routeGeneration: number | null },
    ingressOrigin: string,
  ): Promise<void> {
    if (destination.origin !== ingressOrigin)
      throw new OpensteerError({ code: "forbidden", message: "Browser source route changed" });
    if (destination.routeGeneration === null) {
      if (destination.origin === this.#canonicalOrigin) return;
    } else {
      const current = await this.#currentRoute();
      if (
        current?.document.route.origin === destination.origin &&
        current.document.route.generation === destination.routeGeneration
      )
        return;
    }
    throw new OpensteerError({ code: "forbidden", message: "Browser source route changed" });
  }

  /**
   * Before its connection proof the extension trusts this notice only when
   * signed over its own challenge, so a handshake refusal carries one.
   */
  #routeChanged(socket: WebSocket, challenge: BrowserSourceChallenge | null = null): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(
      JSON.stringify({
        type: "source.error",
        code: "route-changed",
        ...(challenge ? { signature: this.#sign(browserSourceRouteChangedBytes(challenge)) } : {}),
      } satisfies BrowserSourceHostMessage),
    );
    socket.close(1008, "Source route changed");
  }

  #sourceUnauthorized(socket: WebSocket): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(
      JSON.stringify({
        type: "source.error",
        code: "source-unauthorized",
      } satisfies BrowserSourceHostMessage),
    );
    socket.close(1008, "Browser source authorization ended");
  }

  #rejectHandshake(
    socket: WebSocket,
    error: unknown,
    challenge: BrowserSourceChallenge | null,
  ): void {
    if (
      error instanceof OpensteerError &&
      error.code === "forbidden" &&
      error.message === "Browser source route changed"
    ) {
      this.#log("browser_source.rejected", { reason: "route-changed" });
      this.#routeChanged(socket, challenge);
      return;
    }
    if (error instanceof OpensteerError && error.code === "forbidden") {
      if (error.message === "Invalid source credential") {
        this.#log("browser_source.rejected", { reason: "source-unauthorized" });
        this.#sourceUnauthorized(socket);
        return;
      }
      this.#log("browser_source.rejected", { reason: "forbidden" });
      socket.close(1008, "Source authentication failed");
      return;
    }
    this.#log("browser_source.rejected", { reason: "unavailable" });
    socket.close(1011, "Source temporarily unavailable");
  }

  /**
   * Authenticates the token, its owner and the destination it was paired on
   * before checking the version, so an unauthenticated hello learns nothing and
   * changes nothing; a live connection is replaced only once this one is ready.
   * Null when the version was refused.
   */
  async #authenticateSocket(
    socket: WebSocket,
    message: Extract<ClientMessage, { type: "source.hello" }>,
    destination: { readonly origin: string; readonly routeGeneration: number | null },
    ingressOrigin: string,
    wire: WireNegotiation,
  ): Promise<SourceSocket | null> {
    await this.#admitDestination(destination, ingressOrigin);
    const source = await this.#store.authenticate(digest(message.token));
    if (!source || source.id !== message.sourceId)
      throw new OpensteerError({ code: "forbidden", message: "Invalid source credential" });
    if (!(await this.#store.claimDestination({ sourceId: source.id, ...destination })))
      throw new OpensteerError({ code: "forbidden", message: "Browser source route changed" });
    if (wire.kind !== "negotiated" || message.version !== wire.wire) {
      const supportedVersion = wire.kind === "negotiated" ? wire.wire : wire.supportedVersion;
      if (message.version < browserSourceWireFloor) {
        // Post-auth only: record that this source's extension is below the minimum
        // supported wire, serialized per source so a parallel refusal cannot
        // overwrite a live ready peer.
        void this.#inTurn(`source-health\0${source.id}`, async () => {
          if (this.#isConnected(source.id)) return;
          await this.#store.recordUnsupportedVersion(source.id);
        }).catch(this.#onError);
      }
      this.#log("browser_source.rejected", {
        sourceId: source.id,
        reason: "unsupported-version",
        requestedVersion: message.version,
        supportedVersion,
      });
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(
          JSON.stringify({
            type: "source.error",
            code: "unsupported-version",
            supportedVersion,
          } satisfies BrowserSourceHostMessage),
        );
      }
      socket.close(1008, "Browser extension update required");
      return null;
    }
    const liveTabsOnly = "capability" in message && message.capability === "live-tabs";
    if (
      liveTabsOnly !== !!source.liveTabsOnly ||
      (liveTabsOnly && (wire.wire < browserSourceTabWire || !this.liveTabs))
    )
      throw new OpensteerError({
        code: "forbidden",
        message: "This Chrome extension cannot use that sharing mode.",
      });
    const extensionVersion =
      "extensionVersion" in message
        ? (normalizeDottedVersion(message.extensionVersion) ?? undefined)
        : undefined;
    const extensionInstallType = "installType" in message ? message.installType : undefined;
    const now = this.#now();
    const peer: SourceSocket = {
      liveTabsOnly,
      sourceId: source.id,
      ownerId: source.ownerId,
      generation: source.generation,
      socket,
      origin: destination.origin,
      routeGeneration: destination.routeGeneration,
      wire: wire.wire,
      connectedAt: now,
      extensionVersion,
      extensionInstallType,
      ready: false,
      lastPongAt: now,
      pending: new Map(),
    };
    // Registered before the re-check, so a revoke that lands meanwhile ends it.
    this.#authenticating.add(peer);
    try {
      const stillAuthorized = await this.#store.get(source.id, source.ownerId);
      if (!stillAuthorized || stillAuthorized.generation !== peer.generation)
        throw new OpensteerError({ code: "forbidden", message: "Invalid source credential" });
      if (!(await this.#destinationIsCurrent(destination)))
        throw new OpensteerError({ code: "forbidden", message: "Browser source route changed" });
      if (socket.readyState !== WebSocket.OPEN) {
        throw new Error("Browser source changed during authentication");
      }
      const previous = this.#connections.get(source.id);
      if (previous) {
        previous.tabRelay?.close();
        rejectPending(previous, new Error("Browser source superseded"));
        previous.socket.close(1008, "New connection");
      }
      if (liveTabsOnly && this.liveTabs) {
        const fail = () => socket.close(1013, "Chrome tab transport overloaded");
        peer.tabRelay = this.liveTabs.connectSource({
          sourceId: source.id,
          ownerId: source.ownerId,
          name: source.name,
          ...(source.deviceId ? { deviceId: source.deviceId } : {}),
          detachReceipts: wire.wire >= browserSourceTabDetachWire,
          detachReplay: wire.wire >= browserSourceTabDetachReplayWire,
          fail,
          write: (frame) => {
            const data = JSON.stringify(frame);
            if (socket.readyState !== WebSocket.OPEN) return false;
            if (socket.bufferedAmount + Buffer.byteLength(data) > browserSourceTabBufferedBytes) {
              fail();
              return false;
            }
            socket.send(data, (error) => {
              if (error) socket.close();
            });
            return true;
          },
        });
      }
      this.#connections.set(source.id, peer);
      peer.ready = true;
      socket.send(
        JSON.stringify({
          type: "source.ready",
          sourceId: source.id,
          ...(liveTabsOnly ? { capability: "live-tabs" as const } : {}),
        } satisfies BrowserSourceHostFrame),
      );
      return peer;
    } finally {
      this.#authenticating.delete(peer);
    }
  }

  async #request(
    peer: SourceSocket,
    message: Extract<BrowserSourceHostMessage, { operationId: string }>,
  ): Promise<SourceReply> {
    if (peer.liveTabsOnly)
      throw new OpensteerError({
        code: "forbidden",
        message: "This Chrome connection shares live tabs.",
      });
    if (!(await this.#destinationIsCurrent(peer))) {
      this.#routeChanged(peer.socket);
      throw new OpensteerError({ code: "runner_offline", message: "Browser source route changed" });
    }
    if (
      this.#connections.get(peer.sourceId) !== peer ||
      !peer.ready ||
      peer.socket.readyState !== WebSocket.OPEN
    )
      throw new OpensteerError({ code: "runner_offline", message: "Browser source is offline" });
    if (peer.pending.size >= maxPendingOperations)
      throw new OpensteerError({ code: "resource_exhausted", message: "Browser source is busy" });
    return new Promise<SourceReply>((resolve, reject) => {
      const timeout = setTimeout(() => {
        peer.pending.delete(message.operationId);
        reject(new Error("Browser source operation timed out"));
      }, operationTimeoutMs);
      peer.pending.set(message.operationId, { resolve, reject, timeout });
      peer.socket.send(JSON.stringify(message), (error) => {
        if (error) {
          clearTimeout(timeout);
          peer.pending.delete(message.operationId);
          reject(error);
        }
      });
    });
  }

  async #pulse(): Promise<void> {
    if (this.#closed) return;
    for (const peer of this.#connections.values()) {
      if (this.#now() - peer.lastPongAt > heartbeatMs * 3) {
        peer.socket.close(1008, "Source heartbeat lost");
        continue;
      }
      try {
        const current = await this.#store.get(peer.sourceId, peer.ownerId);
        if (!current || current.generation !== peer.generation) {
          this.#sourceUnauthorized(peer.socket);
          continue;
        }
        if (!(await this.#destinationIsCurrent(peer))) {
          this.#routeChanged(peer.socket);
          continue;
        }
        peer.socket.send(
          JSON.stringify({ type: "ping", nonce: randomUUID() } satisfies BrowserSourceHostMessage),
        );
      } catch {
        // A transient database failure must not throw from the interval callback.
      }
    }
  }

  async #destinationIsCurrent(destination: {
    readonly origin: string;
    readonly routeGeneration: number | null;
  }): Promise<boolean> {
    try {
      await this.#admitDestination(destination, destination.origin);
      return true;
    } catch (error) {
      if (
        error instanceof OpensteerError &&
        error.code === "forbidden" &&
        error.message === "Browser source route changed"
      )
        return false;
      throw error;
    }
  }
}

function problem(
  reason: BrowserSignInProblem,
  site: string,
  sourceName: string | null,
): BrowserSignInOutcome {
  return { problem: reason, site, sourceName, status: "problem" };
}

function appliedOutcome(receipt: BrowserSignInReceipt): BrowserSignInOutcome {
  return {
    profileName: receipt.profileName,
    site: receipt.site,
    sourceName: receipt.sourceName,
    status: "applied",
  };
}

function assertReceiptScope(
  receipt: BrowserSignInReceipt,
  sessionId: string,
  site: string,
): BrowserSignInReceipt {
  if (receipt.sessionId !== sessionId || receipt.site !== site) {
    throw new OpensteerError({
      code: "conflict",
      message: "This call already signed in a different site or tab.",
    });
  }
  return receipt;
}

/**
 * What the agent learns from one delivery, or null when the owner has to be
 * asked instead: the chosen Chrome went away, or the site stopped being allowed.
 */
function agentResult(delivery: Delivery, site: string): ChromeCookiesResult | null {
  if (delivery.status === "grant-removed" || delivery.status === "request-closed") return null;
  if (delivery.status === "applied") return copiedResult(delivery);
  switch (delivery.problem) {
    case "no-state":
      return unavailable(site, "chrome-signed-out");
    case "chrome-offline":
    case "no-chrome":
    case "choose-source":
    case "site-removed":
      return null;
    case "stopped":
    case "chrome-blocked":
    case "limit":
    case "unsupported":
    case "too-large":
    case "session-closed":
    case "runtime-outdated":
    case "unsupported-operation":
    case "not-allowed":
      return unavailable(site, delivery.problem);
  }
}

function copiedResult(
  applied: Pick<BrowserSignInReceipt, "profileName" | "site" | "sourceName">,
): ChromeCookiesResult {
  return {
    status: "copied",
    site: applied.site,
    sourceName: applied.sourceName,
    profileName: applied.profileName,
  };
}

function unavailable(site: string, reason: ChromeCookiesUnavailableReason): ChromeCookiesResult {
  return { status: "unavailable", site, reason };
}

/** What a `chrome_cookies_request` call learns from its Chrome Request. */
export function chromeCookiesResult(request: Request, replayed = true): ChromeCookiesResult {
  if (request.payload.kind !== "browser.sign-in") throw new Error("Not a Chrome sign-in Request");
  const { site } = request.payload;
  switch (request.status) {
    case "pending":
      return { status: "pending", site, requestId: request.id, replayed };
    case "declined":
      return { status: "declined", site, requestId: request.id };
    case "fulfilled": {
      const response = BrowserSignInRequestResponseSchema.parse(
        request.response.kind === "external" ? request.response.value : undefined,
      );
      switch (response.outcome) {
        case "applied":
          return copiedResult({ ...response, site });
        case "not-signed-in":
          return unavailable(site, "chrome-signed-out");
        case "chrome-unreachable":
          return unavailable(site, "chrome-unreachable");
        case "session-closed":
          return unavailable(site, "session-closed");
        case "unconfirmed":
          return unavailable(site, "unconfirmed");
      }
    }
    case "cancelled":
    case "withdrawn":
      return unavailable(site, "needs-approval");
  }
}

/** Receipts are keyed by UUID; callers' identities are namespaced before hashing. */
function stateImportRefusal(
  target: BrowserSignInTarget,
): "unsupported-operation" | "runtime-outdated" {
  return target.engine === "wkwebview" || target.engine === "android-webview"
    ? "unsupported-operation"
    : "runtime-outdated";
}

function invocationUuid(identity: string): string {
  const bytes = createHash("sha256").update(`browser-sign-in:${identity}`).digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function readSourceMessage(raw: string, wire: number): ClientMessage | UnknownMessage | null {
  if (wire >= tolerantWire) return readClientMessage(raw, wire);
  try {
    return BrowserSourceClientMessageSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

function rejectPending(peer: SourceSocket, error: Error): void {
  for (const pending of peer.pending.values()) {
    clearTimeout(pending.timeout);
    pending.reject(error);
  }
  peer.pending.clear();
}

function ingressKind(origin: string): "loopback" | "remote" {
  try {
    return isLoopbackHostname(new URL(origin).hostname) ? "loopback" : "remote";
  } catch {
    return "remote";
  }
}

const dottedVersionPattern = /^\d+(?:\.\d+)*$/u;

function normalizeDottedVersion(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64 || !dottedVersionPattern.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function readBundledExtensionVersion(manifestPath: string): string | null {
  try {
    const raw = readFileSync(manifestPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "version" in parsed &&
      typeof parsed.version === "string"
    ) {
      return normalizeDottedVersion(parsed.version);
    }
    return null;
  } catch {
    return null;
  }
}
