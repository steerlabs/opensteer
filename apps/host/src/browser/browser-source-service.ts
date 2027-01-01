import type { AdministrationCommandIdentity } from "@opensteer/database";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import WebSocket, { type RawData } from "ws";
import {
  BrowserSiteSchema,
  OpensteerError,
  raisedBeforeEffect,
  browserSessionClosedReason,
  isLoopbackHostname,
  type BrowserProfileId,
  type BrowserSourceId,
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
  BrowserSourcePairInputSchema,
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
  type BrowserSignInCopyResult,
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
  BrowserSourcePairingCaller,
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
import { siteOf } from "@opensteer/browser-runtime-core";
import type { BrowserService, BrowserSignInTarget } from "./browser-service.js";
import { storageSites } from "./site-storage-carry.js";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { PendingConnections } from "../server/pending-connections.js";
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
const pairingWindowMs = 60_000;
const maxPairingAttemptsPerStep = 30;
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
// Wire 5 predates Devices. Released 0.1 builds from 822 onward understood the reason
// before they could advertise it. New builds advertise it independently of version numbers.
function understandsConnectAgain(
  message: Extract<ClientMessage, { type: "source.hello" }>,
): boolean {
  if ("canConnectAgain" in message && message.canConnectAgain) return true;
  const release = "extensionVersion" in message && message.extensionVersion;
  return !!release && /^0\.1\.\d+$/u.test(release) && Number(release.split(".")[2]) >= 822;
}

type SourceReply = Extract<ClientMessage, { operationId: string }>;
type SourceSocket = {
  readonly sourceId: BrowserSourceId;
  readonly ownerId: UserId;
  readonly generation: number;
  readonly socket: WebSocket;
  readonly origin: string;
  readonly routeGeneration: number | null;
  readonly wire: number;
  readonly canListSites: boolean;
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
type TrackInspection = (
  inspect: () => Promise<readonly Candidate[]>,
) => Promise<readonly Candidate[]>;
/**
 * A delivery that stopped at the last check before import: a standing sign-in
 * whose site was removed, or a Request that is no longer pending.
 */
type Delivery =
  | BrowserSignInOutcome
  | { readonly status: "grant-removed" }
  | { readonly status: "request-closed" };
type SignInBrowser = Pick<BrowserService, "applySiteCookies" | "signInTarget"> &
  Partial<
    Pick<
      BrowserService,
      | "hasProfile"
      | "readProfileCookies"
      | "applyProfileCookies"
      | "visitedAddresses"
      | "carryProfileStorage"
      | "holdProfile"
    >
  >;
type SignInCopy = Omit<BrowserSignInCopyResult, "type">;
type DeliveryInput = {
  readonly actor: BrowserSignInActor;
  readonly invocationId: string;
  readonly ownerId: UserId;
  /** Create the site's grant on success (an owner's own click), rather than only use it. */
  readonly rememberSite: boolean;
  /** Re-admits an approved proposal right before cookies are imported. */
  readonly readmitProposal?: (() => Promise<void>) | undefined;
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
  readonly #deploymentId: DeploymentId;
  readonly #store: BrowserSourceStore;
  readonly #requests: SignInRequests;
  readonly #browser: SignInBrowser;
  /** Signs with the Host identity key the invitation's authority names. */
  readonly #sign: (bytes: Uint8Array) => string;
  readonly #canonicalOrigin: string;
  readonly #extensionDirectory: string | null;
  readonly #fixedBundledExtensionVersion: string | null | undefined;
  #cachedManifestMtimeMs: number | null = null;
  #cachedManifestVersion: string | null = null;
  readonly #currentRoute: () => Promise<PersonalHostAccessRouteEnvelope | null>;
  readonly #onSourcesChanged: () => void;
  readonly #log: (event: string, fields: Record<string, unknown>) => void;
  readonly #onError: (error: unknown) => void;
  readonly #now: () => number;
  readonly #connections = new Map<BrowserSourceId, SourceSocket>();
  readonly #sockets = new Set<WebSocket>();
  /** Authenticated sources not yet ready; they replace a live connection only once ready. */
  readonly #authenticating = new Set<SourceSocket>();
  readonly #pending = new PendingConnections();
  readonly #turns = new Map<string, Promise<unknown>>();
  /** Invocations whose `state.import` crossed the submit edge and lost their reply (rule 4). */
  readonly #uncertainInvocations = new Set<string>();
  readonly #pairingAttempts = new Map<string, number[]>();
  readonly #drains = new Map<UserId, Promise<void>>();
  readonly #calls = new Map<string, number[]>();
  #heartbeat: ReturnType<typeof setInterval> | undefined;
  readonly #refusesSite: (site: string) => Promise<boolean>;
  #closed = false;

  constructor(options: {
    readonly deploymentId: DeploymentId;
    readonly store: BrowserSourceStore;
    readonly requests: SignInRequests;
    readonly browser: SignInBrowser;
    readonly sign: (bytes: Uint8Array) => string;
    readonly canonicalOrigin: string;
    /** A networked Home's app host suffix: the sites of its apps are refused as its own. */
    readonly appHostSuffix?: string | undefined;
    /** The Account this Home belongs to: no sign-in for it is copied. */
    readonly accountOrigins?: readonly string[] | undefined;
    /** The unpacked extension folder the desktop app keeps current, when there is one. */
    readonly extensionDirectory?: string | null;
    /** Version of the bundled extension; derived from `extensionDirectory/manifest.json` when omitted. */
    readonly bundledExtensionVersion?: string | null;
    readonly currentRoute: () => Promise<PersonalHostAccessRouteEnvelope | null>;
    readonly onSourcesChanged?: () => void;
    readonly log?: (event: string, fields: Record<string, unknown>) => void;
    readonly onError?: (error: unknown) => void;
    readonly now?: () => number;
  }) {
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
    this.#onSourcesChanged = options.onSourcesChanged ?? (() => {});
    this.#log = options.log ?? (() => {});
    this.#onError = options.onError ?? (() => {});
    this.#now = options.now ?? Date.now;
    this.#refusesSite = signInSiteRefusal({
      canonicalOrigin: options.canonicalOrigin,
      currentRoute: options.currentRoute,
      appHostSuffix: options.appHostSuffix,
      accountOrigins: options.accountOrigins,
    });
  }

  /**
   * `route` is the remote destination the invitation lists, if any. The connection belongs to
   * the device the store derives from `caller`, never one the caller names.
   */
  async createPairing(input: {
    readonly ownerId: UserId;
    readonly caller: BrowserSourcePairingCaller;
    readonly route: PersonalHostAccessRouteEnvelope | null;
    readonly replaceSourceId?: BrowserSourceId | null;
  }): Promise<{ readonly code: string; readonly expiresAt: string; readonly pairingId: string }> {
    const code = randomBytes(32).toString("base64url");
    const pairingId = randomUUID();
    const expiresAt = new Date(this.#now() + pairingLifetimeMs);
    await this.#store.createPairing({
      caller: input.caller,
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
    address: string,
  ): Promise<{ readonly sourceId: BrowserSourceId; readonly token: string }> {
    const parsed = BrowserSourcePairInputSchema.parse(input);
    if (parsed.version < browserSourceWireFloor || parsed.version > browserSourceWireCurrent) {
      throw new OpensteerError({
        code: "bad_request",
        reason: "unsupported-version",
        message: "Update the Opensteer extension and Opensteer so their versions match.",
      });
    }
    this.#admitPairing("pair", address);
    await this.#admitDestination(parsed, ingressOrigin);
    const token = randomBytes(32).toString("base64url");
    const source = await this.#store.consumePairing({
      codeHash: digest(parsed.code),
      tokenHash: digest(token),
      name: parsed.name,
      origin: parsed.origin,
      routeGeneration: parsed.routeGeneration,
      replaces: parsed.replaces
        ? { sourceId: parsed.replaces.sourceId, tokenHash: digest(parsed.replaces.token) }
        : null,
    });
    for (const retiredId of source.replacedSourceIds) {
      this.#endConnections(retiredId, source.ownerId);
    }
    this.#onSourcesChanged();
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
    this.#admitPairing("challenge", address);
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
    const clearPending = this.#pending.acquire(address);
    if (!clearPending) {
      socket.close(1013, "Source connection capacity reached");
      return;
    }
    this.#sockets.add(socket);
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
          (message.type !== "source.hello" && message.type !== "source.check") ||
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
      if (
        message.type === "source.hello" ||
        message.type === "source.challenge" ||
        message.type === "source.check"
      ) {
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
      this.#beat();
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

  connected(ownerId: UserId, sourceId: BrowserSourceId) {
    const peer = this.#connections.get(sourceId);
    return peer?.ownerId === ownerId && peer.ready;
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
    };
  }

  /** What each of the owner's Chrome profiles reports for the site of `url`. */
  async inspect(input: {
    readonly ownerId: UserId;
    readonly url: string;
  }): Promise<BrowserSourceInspection> {
    const site = parseSignInSite(input.url);
    const [sources, currentRoute] = await Promise.all([
      this.#store.list(input.ownerId),
      this.#currentRoute(),
    ]);
    const candidates = await this.#candidates(sources, site);
    return {
      site,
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
      this.#onSourcesChanged();
      this.#endConnections(input.sourceId, input.ownerId);
    }
    return revoked;
  }

  /** Ends live sockets for sources already revoked in the database (e.g. device removal). */
  disconnectSources(
    sources: readonly { readonly id: BrowserSourceId; readonly ownerId: UserId }[],
  ): void {
    if (sources.length) this.#onSourcesChanged();
    for (const source of sources) {
      this.#endConnections(source.id, source.ownerId);
    }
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
   * Copies sign-in cookies from a browser profile or paired Chrome into a target browser profile.
   * One command for UI and agents: `sites` omitted copies every site the source holds (except
   * Opensteer's own addresses and loopback); whole-site replacement means the source wins cleanly.
   */
  async copySignIns(input: {
    readonly callerKey?: string | undefined;
    readonly ownerId: UserId;
    readonly from: BrowserProfileId | BrowserSourceId;
    readonly to: BrowserProfileId;
    readonly sites?: readonly string[];
    readonly idempotencyKey: string;
    /**
     * Re-admits the caller (agent grant, mode, device browser switch, or approved Request)
     * after reading and before any write begins.
     */
    readonly readmit?: (() => Promise<void>) | undefined;
  }): Promise<SignInCopy> {
    if (input.from === input.to)
      throw raisedBeforeEffect(
        new OpensteerError({ code: "bad_request", message: "Choose two different browsers." }),
      );
    const invocationId = invocationUuid(
      `copy:${input.ownerId}:${input.callerKey ?? ""}:${input.idempotencyKey}`,
    );
    if (this.#uncertainInvocations.has(invocationId))
      throw new OperationOutcomeUnknown(
        "The sign-in may have been applied. Check the page before trying again.",
      );
    if (
      !this.#browser.hasProfile ||
      !this.#browser.readProfileCookies ||
      !this.#browser.applyProfileCookies
    )
      throw raisedBeforeEffect(
        new OpensteerError({ code: "conflict", message: "Browser transfer is unavailable." }),
      );
    const skipped: { site: string; reason: BrowserSignInProblem }[] = [];
    const skippedSites = new Set<string>();
    const skip = (site: string, reason: BrowserSignInProblem) => {
      if (skippedSites.has(site)) return;
      skippedSites.add(site);
      skipped.push({ site, reason });
    };
    const limitedAccess: string[] = [];
    const limitedSites = new Set<string>();
    const noteLimited = (site: string) => {
      if (limitedSites.has(site)) return;
      limitedSites.add(site);
      limitedAccess.push(site);
    };
    const visited: string[] = [];
    const entries: {
      readonly site: string;
      readonly cookies: readonly import("@opensteer/browser-profile/cookies").BrowserCookie[];
    }[] = [];
    let chromePeer: SourceSocket | undefined;
    // One pre-write check for every source and caller: verify the source is still the same
    // live unrevoked Chrome connection (same id, unrevoked, same generation) or existing profile,
    // the target profile still exists, and any agent/proposal admission still holds.
    const assertSourceAndAccess = async () => {
      if (chromePeer) {
        const current = await this.#store.get(chromePeer.sourceId, input.ownerId);
        if (!current || current.generation !== chromePeer.generation)
          throw new OpensteerError({
            code: "not_found",
            message: "That Chrome is no longer connected.",
          });
        if (this.#connections.get(chromePeer.sourceId) !== chromePeer || !chromePeer.ready)
          throw new OpensteerError({ code: "runner_offline", message: "That Chrome is offline." });
      } else if (
        !(await this.#browser.hasProfile!(input.ownerId, input.from as BrowserProfileId))
      ) {
        throw new OpensteerError({ code: "not_found", message: "Browser profile not found." });
      }
      if (!(await this.#browser.hasProfile!(input.ownerId, input.to)))
        throw new OpensteerError({ code: "not_found", message: "Browser profile not found." });
      await input.readmit?.();
    };
    try {
      // Check placement before asking even the first site, not once per site.
      if (!(await this.#browser.hasProfile(input.ownerId, input.to, true)))
        throw new OpensteerError({ code: "not_found", message: "Browser profile not found." });
      const admitSites = async (rawSites: readonly string[], throwMalformed: boolean) => {
        const seen = new Set<string>();
        const admitted: string[] = [];
        for (const raw of rawSites) {
          let site: string;
          try {
            site = parseSignInSite(raw);
          } catch (error) {
            const fallback = normalizeUnsupportedSite(raw);
            if (fallback) {
              skip(fallback, "unsupported");
              continue;
            }
            if (throwMalformed) throw error;
            continue;
          }
          if (seen.has(site)) continue;
          seen.add(site);
          if (await this.#refusesSite(site)) skip(site, "not-allowed");
          else admitted.push(site);
        }
        return admitted;
      };
      const allowed = input.sites ? await admitSites(input.sites, true) : undefined;
      if (allowed && allowed.length === 0) return { copied: 0, skipped };
      if (input.from.startsWith("bsr_")) {
        const source = await this.#store.get(input.from as BrowserSourceId, input.ownerId);
        if (!source)
          throw new OpensteerError({
            code: "not_found",
            message: "That Chrome is no longer connected.",
          });
        const peer = this.#connections.get(source.id);
        if (!peer?.ready || peer.ownerId !== input.ownerId || peer.generation !== source.generation)
          throw new OpensteerError({ code: "runner_offline", message: "That Chrome is offline." });
        chromePeer = peer;
        let chromeSites: string[];
        if (allowed) {
          chromeSites = allowed;
        } else {
          if (peer.wire < tolerantWire || !peer.canListSites)
            throw new OpensteerError({
              code: "conflict",
              reason: "chrome-update-required",
              message: "Update the Opensteer Chrome extension or pass sites to copy from Chrome.",
            });
          let reply: SourceReply;
          try {
            reply = await this.#request(peer, { type: "source.sites", operationId: randomUUID() });
          } catch (error) {
            await assertSourceAndAccess();
            throw error instanceof OpensteerError
              ? error
              : new OpensteerError({
                  code: "runner_offline",
                  message: "That Chrome went offline.",
                });
          }
          if (reply.type !== "source.sites.result") {
            await assertSourceAndAccess();
            throw new OpensteerError({
              code: "runner_offline",
              message: "That Chrome went offline.",
            });
          }
          chromeSites = await admitSites(reply.sites, false);
        }
        for (const site of chromeSites) {
          if (this.#connections.get(peer.sourceId) !== peer || !peer.ready) break;
          const exported = await this.#exportChromeSite(source, site, peer);
          if (exported.status === "exported") {
            if (exported.peer !== peer) break;
            if (exported.partialPermissions) noteLimited(site);
            entries.push({ site, cookies: exported.cookies });
          } else if (this.#connections.get(peer.sourceId) !== peer || !peer.ready) {
            break;
          } else {
            if (exported.partialPermissions) noteLimited(site);
            skip(site, exported.problem);
          }
        }
      } else {
        const read = await this.#browser.readProfileCookies(
          input.ownerId,
          input.from as BrowserProfileId,
          allowed,
        );
        for (const item of read.skipped) skip(item.site, item.reason);
        for (const entry of read.entries) {
          if (await this.#refusesSite(entry.site)) skip(entry.site, "not-allowed");
          else entries.push(entry);
        }
        const been = await this.#browser.visitedAddresses?.(
          input.ownerId,
          input.from as BrowserProfileId,
        );
        for (const address of been ?? []) {
          const site = siteOf(address);
          if (site === null) continue;
          if (allowed ? allowed.includes(site) : !(await this.#refusesSite(site)))
            visited.push(address);
        }
      }
      await assertSourceAndAccess();
    } catch (error) {
      throw error instanceof Error && !(error instanceof OperationOutcomeUnknown)
        ? raisedBeforeEffect(error)
        : error;
    }
    const write = async (): Promise<SignInCopy> => {
      let copied = 0;
      try {
        if (entries.length > 0) {
          const applied = await this.#browser.applyProfileCookies!(
            input.ownerId,
            input.to,
            entries,
          );
          for (const item of applied.skipped) skip(item.site, item.reason);
          copied = applied.copied;
        }
      } catch (error) {
        if (error instanceof OperationOutcomeUnknown) this.#uncertainInvocations.add(invocationId);
        throw error;
      }
      if (input.from.startsWith("bsr_") || !this.#browser.carryProfileStorage)
        return { copied, skipped, ...(limitedAccess.length > 0 ? { limitedAccess } : {}) };
      // Between two profiles of ours, what a site keeps beside cookies follows its cookies.
      const sites = storageSites(entries, visited);
      for (const { site, reason } of skipped) if (reason !== "no-state") sites.delete(site);
      const outcomes = await this.#browser.carryProfileStorage(
        input.ownerId,
        input.from as BrowserProfileId,
        input.to,
        sites,
        assertSourceAndAccess,
      );
      // A site the history alone knew counts once its storage is in.
      const more = [...outcomes].filter(([s, o]) => o === "copied" && !sites.get(s)!.cookies);
      return {
        copied: copied + more.length,
        skipped: skipped.filter(({ site }) => (outcomes.get(site) ?? "nothing") === "nothing"),
        storage: [...outcomes].flatMap(([site, reason]) =>
          reason === "copied" || reason === "nothing" ? [] : [{ site, reason }],
        ),
      };
    };
    if (entries.length + visited.length === 0)
      return { copied: 0, skipped, ...(limitedAccess.length > 0 ? { limitedAccess } : {}) };
    return this.#browser.holdProfile
      ? this.#browser.holdProfile(input.ownerId, input.to, write)
      : write();
  }

  /** Resolve the default for the person's card without exporting anything from Chrome. */
  async proposedSignInSource(
    ownerId: UserId,
    command: {
      readonly sessionId: string;
      readonly surfaceId?: string | undefined;
      readonly url: string;
    },
    track: TrackInspection,
  ): Promise<BrowserSourceId | null> {
    const site = parseSignInSite(command.url);
    if (await this.#refusesSite(site)) return null;
    const target = await this.#browser.signInTarget({
      ownerId,
      sessionId: parseSignInSessionId(command.sessionId),
      ...(command.surfaceId ? { surfaceId: command.surfaceId } : {}),
    });
    if (!target?.live || !target.stateImport) return null;
    const choice = await this.#chooseForOwner(
      ownerId,
      target.deploymentId,
      site,
      null,
      true,
      track,
    );
    return "source" in choice ? choice.source.id : null;
  }

  /**
   * Shim for one-site Chrome sign-in into a live session (`browser.session.sign-in`), built on the
   * same Chrome export and cookie-apply core as `copySignIns`.
   * Kept alive on the wire by:
   * - `apps/web/src/components/browser/browser-sign-in.tsx` (in-tab sign-in toolbar)
   * - `apps/mobile/src/browser/chrome-sign-in-action.tsx` and already-shipped mobile/web builds
   * - Fresh/Guest sessions (`profileId === null`) which have no profile ID for `browser.sign-in.copy`.
   */
  async sessionSignIn(input: {
    readonly ownerId: UserId;
    readonly surfaceId?: string;
    readonly sessionId: string;
    readonly url: string;
    readonly sourceId: BrowserSourceId | null;
    readonly idempotencyKey: string;
    readonly readmitProposal?: (() => Promise<void>) | undefined;
  }): Promise<BrowserSignInOutcome> {
    const site = parseSignInSite(input.url);
    if (await this.#refusesSite(site)) return problem("not-allowed", site, null);
    const target = await this.#browser.signInTarget({
      ownerId: input.ownerId,
      sessionId: parseSignInSessionId(input.sessionId),
      ...(input.surfaceId ? { surfaceId: input.surfaceId } : {}),
    });
    if (!target) {
      throw raisedBeforeEffect(
        new OpensteerError({ code: "not_found", message: "Browser Session not found." }),
      );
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
    const forAgents = input.readmitProposal !== undefined;
    const choice = await this.#chooseForOwner(
      input.ownerId,
      target.deploymentId,
      site,
      input.sourceId,
      forAgents,
    );
    if ("problem" in choice) return problem(choice.problem, site, choice.sourceName);
    // A Chrome that appeared after review was never named on the approved card.
    if (forAgents && !input.sourceId) return problem("choose-source", site, null);
    const delivered = await this.#deliver({
      actor: "owner",
      invocationId,
      ownerId: input.ownerId,
      ...(input.readmitProposal ? { readmitProposal: input.readmitProposal } : {}),
      rememberSite: !forAgents,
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
    // Only Chrome on a device that lends to agents is inspected or used for an agent.
    const sources = await this.#store.list(input.ownerId, { forAgents: true });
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
    const connectedSince = (await this.#store.list(input.ownerId, { forAgents: true })).some(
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
      // The sign-in goes into an agent's session, so the source's device must lend to agents.
      const source = await this.#store.get(deliverDecision.sourceId, input.ownerId, {
        forAgents: true,
      });
      if (!source) {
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
    for (const socket of this.#sockets) socket.close(1001, "Host stopping");
    this.#connections.clear();
    this.#beat();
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
    )
      .then(this.#onSourcesChanged)
      .catch(this.#onError);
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
      const sources = await this.#store.list(ownerId, { forAgents: true });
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
    const candidates = await this.#candidates(
      await this.#store.list(ownerId, { forAgents: true }),
      site,
    );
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
    forAgents = false,
    track?: TrackInspection,
  ): Promise<SourceChoice> {
    if (sourceId) {
      const source = await this.#store.get(sourceId, ownerId, { forAgents });
      if (!source) {
        throw raisedBeforeEffect(
          new OpensteerError({
            code: "not_found",
            message: "That Chrome is no longer connected.",
          }),
        );
      }
      return this.#isConnected(source.id)
        ? { source }
        : { problem: "chrome-offline", sourceName: source.name };
    }
    const [grant, sources] = await Promise.all([
      this.#store.getGrant({ ownerId, site, deploymentId }),
      this.#store.list(ownerId, { forAgents }),
    ]);
    const preferred = sources.find((source) => source.id === grant?.preferredSourceId);
    if (preferred && this.#isConnected(preferred.id)) return { source: preferred };
    if (sources.length === 0) return { problem: "no-chrome", sourceName: null };
    // Naming the only connected profile on a card needs no message to Chrome.
    // When there is a choice, the proposer's Disconnect must cover the inspection.
    if (track) {
      const connected = sources.filter((source) => this.#isConnected(source.id));
      if (connected.length === 0) return { problem: "chrome-offline", sourceName: null };
      if (connected.length === 1) return { source: connected[0]! };
    }
    const inspect = () => this.#candidates(sources, site);
    const candidates = await (track ? track(inspect) : inspect());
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

  async #exportChromeSite(
    source: BrowserSourceRecord,
    site: string,
    expectedPeer?: SourceSocket,
  ): Promise<
    | {
        readonly status: "exported";
        readonly peer: SourceSocket;
        readonly cookies: readonly import("@opensteer/browser-profile/cookies").BrowserCookie[];
        readonly partialPermissions?: true;
      }
    | {
        readonly status: "problem";
        readonly problem: BrowserSignInProblem;
        readonly partialPermissions?: true;
      }
  > {
    const peer = this.#connections.get(source.id);
    if (!peer?.ready || (expectedPeer && peer !== expectedPeer))
      return { status: "problem", problem: "chrome-offline" };
    let reply: SourceReply;
    try {
      reply = await this.#request(peer, { type: "source.export", operationId: randomUUID(), site });
    } catch {
      return { status: "problem", problem: "chrome-offline" };
    }
    if (reply.type !== "source.export.result")
      return { status: "problem", problem: "chrome-offline" };
    const partialPermissions =
      "partialPermissions" in reply.result && reply.result.partialPermissions === true
        ? ({ partialPermissions: true } as const)
        : {};
    if (reply.result.status !== "exported")
      return { status: "problem", problem: reply.result.status, ...partialPermissions };
    try {
      return {
        status: "exported",
        peer,
        cookies: validateBrowserSourceSnapshot(site, reply.result.snapshot).cookies,
        ...partialPermissions,
      };
    } catch {
      // One site Chrome and the Host scope differently fails alone; the connection stays.
      return { status: "problem", problem: "unsupported" };
    }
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
    const exported = await this.#exportChromeSite(source, site);
    if (exported.status !== "exported") return problem(exported.problem, site, source.name);
    const { peer, cookies } = exported;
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
      forAgents: input.actor !== "owner" || input.readmitProposal !== undefined,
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
      throw raisedBeforeEffect(
        new OpensteerError({
          code: "forbidden",
          message: "Opensteer is unavailable right now",
        }),
      );
    }
    const admitted = await this.#browser.signInTarget({
      ownerId: input.ownerId,
      sessionId: target.sessionId,
      ...(target.tabId ? { tabId: target.tabId } : {}),
      ...(target.agentBindingId ? { agentBindingId: target.agentBindingId } : {}),
    });
    if (!admitted?.live) return problem("session-closed", site, null);
    if (input.readmitProposal) {
      try {
        await input.readmitProposal();
      } catch (error) {
        throw error instanceof Error && !(error instanceof OperationOutcomeUnknown)
          ? raisedBeforeEffect(error)
          : error;
      }
    }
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

  #admitPairing(step: "challenge" | "pair", address: string): void {
    // A challenge must leave room to redeem the invitation it just verified.
    const admitted = admitWithin(this.#pairingAttempts, this.#now(), pairingWindowMs, [
      [`${step}\0${address}`, maxPairingAttemptsPerStep],
    ]);
    if (!admitted) {
      throw new OpensteerError({
        code: "resource_exhausted",
        message: "Too many Chrome connection attempts. Wait a minute and try again.",
      });
    }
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
    return peer?.ready === true;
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

  /** `connectAgain` only to a wire >= 5 peer: a wire-4 extension reads the frame strictly. */
  #sourceUnauthorized(socket: WebSocket, connectAgain = false): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(
      JSON.stringify(
        connectAgain
          ? ({
              type: "source.error",
              code: "source-unauthorized",
              connectAgain: true,
            } satisfies BrowserSourceHostFrame)
          : ({
              type: "source.error",
              code: "source-unauthorized",
            } satisfies BrowserSourceHostMessage),
      ),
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
    message: Extract<ClientMessage, { type: "source.hello" | "source.check" }>,
    destination: { readonly origin: string; readonly routeGeneration: number | null },
    ingressOrigin: string,
    wire: WireNegotiation,
  ): Promise<SourceSocket | null> {
    await this.#admitDestination(destination, ingressOrigin);
    const tokenHash = digest(message.token);
    // A check can only resolve an old refusal. It cannot bind a route, replace a socket,
    // or make a source ready, even when the supplied connection is still valid.
    const source =
      message.type === "source.check" ? null : await this.#store.authenticate(tokenHash);
    if (message.type === "source.check" || !source || source.id !== message.sourceId) {
      const reconnect =
        !source && (await this.#store.retiredWithoutDevice(message.sourceId, tokenHash));
      if (reconnect && message.type === "source.hello" && !understandsConnectAgain(message)) {
        // A permanent refusal would outlive the upgrade. Wire 4 understands an update request.
        // Early wire 5 would pin that request to the same wire, so let its updater retry instead.
        this.#log("browser_source.rejected", {
          reason: "extension-upgrade",
          wire: message.version,
        });
        if (socket.readyState === WebSocket.OPEN) {
          if (message.version < tolerantWire) {
            socket.send(
              JSON.stringify({
                type: "source.error",
                code: "unsupported-version",
                supportedVersion: tolerantWire,
              } satisfies BrowserSourceHostMessage),
            );
          }
          socket.close(1012, "Browser extension update required");
        }
        return null;
      }
      this.#log("browser_source.rejected", {
        reason: "source-unauthorized",
        ...(reconnect ? { connectAgain: true } : {}),
        ...(message.type === "source.check" ? { check: true } : {}),
      });
      this.#sourceUnauthorized(socket, reconnect);
      return null;
    }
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
    const extensionVersion =
      "extensionVersion" in message
        ? (normalizeDottedVersion(message.extensionVersion) ?? undefined)
        : undefined;
    const extensionInstallType = "installType" in message ? message.installType : undefined;
    const now = this.#now();
    const peer: SourceSocket = {
      sourceId: source.id,
      ownerId: source.ownerId,
      generation: source.generation,
      socket,
      origin: destination.origin,
      routeGeneration: destination.routeGeneration,
      wire: wire.wire,
      canListSites: "canListSites" in message && message.canListSites === true,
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
        rejectPending(previous, new Error("Browser source superseded"));
        previous.socket.close(1008, "New connection");
      }
      this.#connections.set(source.id, peer);
      this.#beat();
      peer.ready = true;
      socket.send(
        JSON.stringify({
          type: "source.ready",
          sourceId: source.id,
        } satisfies BrowserSourceHostFrame),
      );
      return peer;
    } finally {
      this.#authenticating.delete(peer);
    }
  }

  async #request(
    peer: SourceSocket,
    message: Extract<BrowserSourceHostMessage | BrowserSourceHostFrame, { operationId: string }>,
  ): Promise<SourceReply> {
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

  /** The heartbeat runs only while a source is connected. */
  #beat(): void {
    if (this.#connections.size === 0) {
      clearInterval(this.#heartbeat);
      this.#heartbeat = undefined;
    } else if (!this.#heartbeat) {
      this.#heartbeat = setInterval(() => {
        void this.#pulse().catch(() => {});
      }, heartbeatMs);
      this.#heartbeat.unref();
    }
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
  if (wire >= tolerantWire) return readClientMessage(raw);
  try {
    return BrowserSourceClientMessageSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

function normalizeUnsupportedSite(raw: string): string | null {
  const trimmed = raw.trim();
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
      return null;
    }
    const candidate = `${url.protocol}//${url.hostname}`;
    return BrowserSiteSchema.safeParse(candidate).success ? candidate : null;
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
