import { consumeAnonymousRateLimit } from "../identity/anonymous-rate-limit.js";
import { PersonalDesktopUpdate } from "./personal-desktop-update.js";
import { PersonalDesktopUpdateStore } from "@opensteer/database";
import {
  generateOAuthBrokerEphemeralKeyPair,
  openOAuthBrokerPayload,
} from "@opensteer/control-plane-protocol/broker-sealing";
import {
  PersonalRemoteAdministration,
  refuseManagedAccountUnlink,
  requirePersonalAdministrator,
} from "./personal-remote-administration.js";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  createId,
  OpensteerError,
  type AuthenticatedSession,
  type AuthSessionId,
} from "@opensteer/core";
import { requestSettlementActor, type DatabaseSchema } from "@opensteer/database";
import {
  LeasedAccountHostSessionGrantClaimsSchema,
  AccountLinkGenerationSchema,
  ConnectOperationIdSchema,
  type AccountHostSessionClientSurface,
  PersonalHostAccountLinkCompletionGrantClaimsSchema,
  PersonalHostAccountLinkCompletionPayloadSchema,
  personalHostAccountLinkCompletionContext,
  PersonalHostAccountLinkChallengeIdSchema,
  PersonalHostAccountAuthoritySchema,
  PersonalHostAccessRouteDocumentSchema,
  isNetworkedPersonalAuthority,
  PersonalHostAccountLinkProofEnvelopeSchema,
  RevokeConnectRequestSchema,
  type RevokeConnectRequest,
  type RevokeConnectResponse,
  type UpdateAccountProfileRequest,
  personalHostAccessRouteEnvelopeSha256,
  type IssuePersonalHostAccountLinkChallengeResponse,
  type PersonalHostAccountAuthority,
  type PersonalHostAccessRouteDocument,
  type PersonalHostAccessRouteEnvelope,
} from "@opensteer/control-plane-protocol";
import type { IdentityService, IssuedPersonalRemoteSession } from "@opensteer/identity";
import {
  ConfigurePersonalRemoteAccessRequestSchema,
  ApprovePersonalHostAccountLinkRequestSchema,
  ConsumePersonalHostAccountLinkRequestSchema,
  PersonalRemoteAccessStatusSchema,
  PublishPersonalConnectProjectionRequestSchema,
  type PublishPersonalConnectProjectionRequest,
  sessionExchangeDeliveryForClientSurface,
  ResumePersonalHostAccountLinkRequestSchema,
  type ConfigurePersonalRemoteAccessRequest,
  type PersonalRemoteAccessStatus,
  type PersonalRemoteConnectorReport,
  type PersonalRemoteReach,
  PersonalAccountLinkStatusSchema,
  type PersonalAccountLinkStatus,
} from "@opensteer/protocol";
import { sql, type Kysely, type Selectable, type Transaction } from "kysely";
import type { HostKeyPair } from "../identity/host-keys.js";
import { signHostDiscovery, signPersonalHostAccessRoute } from "../identity/host-keys.js";
import { signPersonalHostAccountLinkProof } from "../identity/host-keys.js";
import type { PersonalAccountGrantVerifier } from "./personal-account-grant-verifier.js";
import {
  AccountDirectoryClient,
  AccountRequestError,
  PersonalAccountLinkActivationExpiredError,
  PersonalAccountLinkCancelledError,
  PersonalAccountLinkNotFoundError,
} from "./account-directory-client.js";

/**
 * What an exchange arm hands back: the response headers the delivery needs —
 * a `Set-Cookie` for the cookie family, none for the header family — and the
 * issued session itself, which carries the credential only when there is
 * nowhere else to put it.
 */
export interface PersonalRemoteSessionExchange {
  readonly headers: Headers;
  readonly issued: IssuedPersonalRemoteSession;
}

type AccountLink = Selectable<DatabaseSchema["personalRemoteAccountLink"]>;
type AccountOperation = NonNullable<AccountLink["accountOperation"]>;
type AccountOperationInput = AccountOperation extends infer Operation
  ? Operation extends AccountOperation
    ? Omit<Operation, "id">
    : never
  : never;

/** Says whether this Home can be reached right now. It changes nothing, so only the newest counts. */
function isReachReport(operation: AccountOperationInput): boolean {
  return operation.kind === "projection" && operation.projection.state !== "disabled";
}

const sessionGrantReplayRetentionMilliseconds = 10 * 60 * 1_000;
const maximumSessionExchangesPerAccount = 30;
const maximumSessionExchangesPerIp = 60;
const connectReachLiveMaxAgeMs = 150_000;
const connectReachOfflineDownAfterMs = 120_000;

export interface PersonalRemoteSessionAuthenticator {
  authenticateRemoteCredential(credential: string): Promise<AuthenticatedSession | null>;
  authenticateRemoteSession(
    headers: Readonly<Record<string, string | readonly string[] | number | undefined>>,
    options?: { readonly mutation?: boolean },
  ): Promise<AuthenticatedSession | null>;
}

/**
 * Durable Personal reachability authority and the Opensteer Account link.
 * Every main computer is reached at one stable Connect route this service
 * signs and fences: a Mac Home (loopback-only, its route turned on by the
 * person through the Mac app) and a Cloud Computer's Home (`managed`: its
 * route is always on, held by the Home itself, see `ensureManagedConnect`).
 * A Home on its own server has no routes — its canonical origin is its route —
 * so only the Account link is used there.
 */
export class PersonalRemoteAccessService implements PersonalRemoteSessionAuthenticator {
  readonly desktopUpdates: PersonalDesktopUpdate;
  readonly administration: PersonalRemoteAdministration;
  readonly #authority: PersonalHostAccountAuthority;
  readonly #database: Kysely<DatabaseSchema>;
  readonly #identity: IdentityService;
  readonly #keys: Pick<HostKeyPair, "privateKey" | "publicKey">;
  readonly #grantVerifier: PersonalAccountGrantVerifier | undefined;
  readonly #now: () => Date;
  readonly #fetch: typeof globalThis.fetch;
  readonly #accountOperations = new Map<string, Promise<RevokeConnectResponse | undefined>>();
  #lastReport: Promise<void> = Promise.resolve();
  #waitingReport:
    { send: () => Promise<void>; readonly sender: string; sent: Promise<void> } | undefined;
  readonly #disconnectRunners: () => Promise<void>;
  readonly #accountLinkChanged: () => void;
  readonly #routeChanged: (routeOrigin: string | null) => void;
  readonly #managed: boolean;
  #connectProjection: {
    readonly state: "ready" | "offline" | "disabled";
    readonly connector: PersonalRemoteConnectorReport | undefined;
    readonly observedAt: Date;
  } | null = null;
  #connectingSince: Date | null = null;
  #offlineSince: Date | null = null;
  #reachTracking: {
    readonly state: PersonalRemoteReach["state"];
    readonly since: Date;
  } | null = null;
  #reachTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: {
    readonly authority: PersonalHostAccountAuthority;
    readonly database: Kysely<DatabaseSchema>;
    /**
     * Drops the computers that reached this Deployment over the route being
     * replaced. Injected because reachability is durable state and the Runner
     * registry is live state: this service owns the first and knows nothing
     * about the second.
     */
    readonly disconnectRunners?: () => Promise<void>;
    readonly identity: IdentityService;
    readonly keys: Pick<HostKeyPair, "privateKey" | "publicKey">;
    readonly grantVerifier?: PersonalAccountGrantVerifier;
    readonly fetch?: typeof globalThis.fetch;
    readonly now?: () => Date;
    /** Called after a link becomes active or ends, so what follows the Account can catch up. */
    readonly onAccountLinkChanged?: () => void;
    /**
     * Called after the route changed and committed, with the committed route's origin (null when
     * Remote access is off): this Home's addresses are published from it, never read again.
     */
    readonly onRouteChanged?: (routeOrigin: string | null) => void;
    /**
     * A Cloud Computer's Home: its Connect route is part of what the Account provides, kept on
     * by the Home itself (the person's purchase is the consent the Mac app asks for), and nobody
     * configures it by hand.
     */
    readonly managed?: boolean;
  }) {
    this.desktopUpdates = new PersonalDesktopUpdate(
      new PersonalDesktopUpdateStore(options.database),
    );
    this.administration = new PersonalRemoteAdministration({
      authorityEnvelope: signHostDiscovery(options.keys, options.authority),
      database: options.database,
      readAccess: () => this.status(),
      readReach: (mode) => this.reach(mode),
      onClose: () => this.#clearReachTimer(),
      resumeAccountOperation: (intent) => this.#resumeAccountOperation(intent.action === "unlink"),
      accountIssuer: options.grantVerifier?.issuer ?? null,
    });
    this.#authority = PersonalHostAccountAuthoritySchema.parse(options.authority);
    this.#database = options.database;
    this.#identity = options.identity;
    this.#keys = options.keys;
    this.#grantVerifier = options.grantVerifier;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? (() => new Date());
    this.#disconnectRunners = options.disconnectRunners ?? (async () => undefined);
    this.#accountLinkChanged = options.onAccountLinkChanged ?? (() => undefined);
    this.#routeChanged = options.onRouteChanged ?? (() => undefined);
    this.#managed = options.managed ?? false;
  }

  status(): Promise<PersonalRemoteAccessStatus> {
    return this.#readStatus(this.#database);
  }

  /** The current route's origin, null when Remote access is off: one narrow read, no signing. */
  async routeOrigin(): Promise<string | null> {
    const state = await this.#database
      .selectFrom("personalRemoteAccess")
      .select(["mode", "routeOrigin"])
      .where("singletonKey", "=", "personal")
      .executeTakeFirstOrThrow();
    return state.mode === "off" ? null : state.routeOrigin;
  }

  /** Every active remote origin this Home answers on (committed origin plus any non-expired legacy rehome aliases). */
  async remoteOrigins(): Promise<readonly string[]> {
    const state = await this.#database
      .selectFrom("personalRemoteAccess")
      .select(["mode", "routeOrigin", "legacyRouteOrigins", "legacyRouteOriginsExpiresAt"])
      .where("singletonKey", "=", "personal")
      .executeTakeFirstOrThrow();
    if (state.mode === "off" || state.routeOrigin === null) return [];
    if (state.mode !== "connect") return [state.routeOrigin];
    const now = this.#now().getTime();
    const active =
      state.legacyRouteOriginsExpiresAt != null &&
      new Date(state.legacyRouteOriginsExpiresAt).getTime() > now;
    const legacy =
      active && Array.isArray(state.legacyRouteOrigins)
        ? state.legacyRouteOrigins.filter(
            (origin): origin is string =>
              typeof origin === "string" && origin !== state.routeOrigin,
          )
        : [];
    return [state.routeOrigin, ...legacy];
  }

  /** Live Connect reachability derived from the desktop connector's latest projection report. */
  reach(mode: PersonalRemoteAccessStatus["mode"]): PersonalRemoteReach | null {
    if (mode !== "connect") return null;
    const now = this.#now();
    const projection = this.#connectProjection;
    let nextState: PersonalRemoteReach["state"] = "connecting";
    if (!projection) {
      this.#connectingSince ??= now;
      const waitingMs = now.getTime() - this.#connectingSince.getTime();
      nextState = waitingMs > connectReachOfflineDownAfterMs ? "down" : "connecting";
    } else {
      const connectorState = projection.connector?.state;
      const ageMs = now.getTime() - projection.observedAt.getTime();
      if (connectorState === "rejected") {
        nextState = "down";
      } else if (
        projection.state === "ready" &&
        (connectorState === undefined || connectorState === "healthy")
      ) {
        if (ageMs < connectReachLiveMaxAgeMs) {
          nextState = "live";
        } else if (ageMs >= connectReachLiveMaxAgeMs + connectReachOfflineDownAfterMs) {
          nextState = "down";
        } else {
          nextState = "connecting";
        }
      } else if (projection.state === "offline") {
        const offlineMs = now.getTime() - (this.#offlineSince ?? projection.observedAt).getTime();
        nextState = offlineMs > connectReachOfflineDownAfterMs ? "down" : "connecting";
      }
    }
    if (this.#reachTracking?.state !== nextState) {
      this.#reachTracking = { state: nextState, since: now };
    }
    return {
      state: nextState,
      since: this.#reachTracking.since.toISOString(),
    };
  }

  #clearReachTimer(): void {
    if (this.#reachTimer !== null) {
      clearTimeout(this.#reachTimer);
      this.#reachTimer = null;
    }
  }

  #scheduleReachTimer(): void {
    this.#clearReachTimer();
    const projection = this.#connectProjection;
    if (!projection || projection.state === "disabled") return;
    if (projection.connector?.state === "rejected") return;
    const nowMs = this.#now().getTime();
    let nextBoundaryMs: number | null = null;
    if (
      projection.state === "ready" &&
      (projection.connector === undefined || projection.connector.state === "healthy")
    ) {
      const staleAt = projection.observedAt.getTime() + connectReachLiveMaxAgeMs;
      const downAt = staleAt + connectReachOfflineDownAfterMs;
      if (nowMs < staleAt) nextBoundaryMs = staleAt - nowMs;
      else if (nowMs < downAt) nextBoundaryMs = downAt - nowMs;
    } else if (projection.state === "offline") {
      const downAt =
        (this.#offlineSince ?? projection.observedAt).getTime() + connectReachOfflineDownAfterMs;
      if (nowMs <= downAt) nextBoundaryMs = downAt - nowMs + 1;
    }
    if (nextBoundaryMs === null) return;
    this.#reachTimer = setTimeout(
      () => {
        this.#reachTimer = null;
        const before = this.#reachTracking?.state ?? null;
        const after = this.reach("connect")?.state ?? null;
        if (before !== after) this.administration.changed();
        this.#scheduleReachTimer();
      },
      Math.max(1, nextBoundaryMs),
    );
    this.#reachTimer.unref?.();
  }

  async #readStatus(database: Kysely<DatabaseSchema>): Promise<PersonalRemoteAccessStatus> {
    const state = await database
      .selectFrom("personalRemoteAccess")
      .leftJoin("personalRemoteAccountLink", (join) =>
        join.on("personalRemoteAccountLink.singletonKey", "=", "opensteer-account"),
      )
      .selectAll("personalRemoteAccess")
      .select([
        "personalRemoteAccountLink.issuer as accountIssuer",
        "personalRemoteAccountLink.linkGeneration as accountGeneration",
        "personalRemoteAccountLink.state as accountState",
        "personalRemoteAccountLink.subject as accountSubject",
      ])
      .where("personalRemoteAccess.singletonKey", "=", "personal")
      .executeTakeFirstOrThrow();
    const shared = {
      generation: Number(state.generation),
      mode: state.mode,
      route: state.mode === "off" ? null : this.#signedRoute(state),
      schemaVersion: 2,
    } as const;
    return PersonalRemoteAccessStatusSchema.parse({
      accountLink: state.accountIssuer
        ? {
            generation: state.accountGeneration,
            issuer: state.accountIssuer,
            state: state.accountState,
            subject: state.accountSubject,
          }
        : null,
      ...shared,
    });
  }

  async configure(
    caller: { readonly session: AuthenticatedSession },
    input: ConfigurePersonalRemoteAccessRequest | unknown,
    afterResponse?: (effect: () => void) => void,
  ): Promise<PersonalRemoteAccessStatus> {
    if (isNetworkedPersonalAuthority(this.#authority))
      throw new OpensteerError({
        code: "not_found",
        message: "This Opensteer is reached at its own address",
      });
    await requirePersonalAdministrator(this.#database, caller.session);
    const request = ConfigurePersonalRemoteAccessRequestSchema.parse(input);
    let reconfigured = false;
    let committedRoute: string | null = null;
    let ended: readonly AuthSessionId[] = [];
    await this.#database.transaction().execute(async (transaction) => {
      await lockRemoteAccess(transaction);
      const current = await transaction
        .selectFrom("personalRemoteAccess")
        .selectAll()
        .where("singletonKey", "=", "personal")
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const account = await transaction
        .selectFrom("personalRemoteAccountLink")
        .select(["singletonKey", "state", "accountOperation"])
        .where("singletonKey", "=", "opensteer-account")
        .forShare()
        .executeTakeFirst();
      if (
        request.mode === "connect" &&
        (account?.state !== "active" || account.accountOperation?.kind === "unlink")
      ) {
        throw new OpensteerError({
          code: "conflict",
          message: "Sign in to your Opensteer account first.",
        });
      }
      const unchanged =
        current.mode === request.mode && current.routeOrigin === request.routeOrigin;
      if (unchanged) {
        await requestSettlementActor(transaction, caller.session.user.id, caller.session.id);
        return;
      }
      // Rehoming an already-committed Connect route (legacy domain -> current domain) was durably
      // authorized by the linked Account's own credential response (persisted in
      // `pendingRehomeOrigin` so it survives Host restarts); every other change requires the
      // person's unfinished `personal.remoteAccess.request` operation (AD10).
      const rehomeApproved =
        request.mode === "connect" &&
        current.mode === "connect" &&
        current.routeOrigin !== null &&
        typeof current.pendingRehomeOrigin === "string" &&
        current.pendingRehomeOrigin === request.routeOrigin;
      if (!rehomeApproved) await requireRemoteAccessOperation(transaction, request.mode);
      const generation = Number(current.generation) + 1;
      if (!Number.isSafeInteger(generation)) {
        throw new OpensteerError({ code: "conflict", message: "Route generation is exhausted" });
      }
      // Revocation and the generation change commit together. A stale cookie
      // cannot outlive this transaction even if connector shutdown is delayed.
      ended = await revokeRemoteSessions(transaction, caller.session);
      await transaction
        .selectFrom("personalRemoteSessionGrantUses")
        .select("grantId")
        .orderBy("grantId", "asc")
        // FOR UPDATE: the following statement deletes these rows.
        .forUpdate()
        .execute();
      await transaction.deleteFrom("personalRemoteSessionGrantUses").execute();
      const legacyUpdates =
        request.mode !== "connect"
          ? { legacyRouteOrigins: JSON.stringify([]), legacyRouteOriginsExpiresAt: null }
          : {};
      await transaction
        .updateTable("personalRemoteAccess")
        .set({
          generation,
          mode: request.mode,
          pendingRehomeOrigin: null,
          routeOrigin: request.routeOrigin,
          ...legacyUpdates,
          updatedAt: this.#now(),
        })
        .where("singletonKey", "=", "personal")
        .executeTakeFirstOrThrow();
      reconfigured = true;
      committedRoute = request.mode === "off" ? null : (request.routeOrigin ?? null);
    });
    // Their browser and realtime connections end with the logins, after commit.
    const announce = () => this.#identity.announceSessionsEnded(ended);
    if (afterResponse) afterResponse(announce);
    else announce();
    // After the commit, never inside it: the computers reached this Deployment
    // over the route this generation replaced, so the new generation has to be
    // durable before their connections are taken away. Nothing is revoked —
    // each of them reconnects when a route exists again, and until then its
    // shell sessions have ended as the disconnection they are.
    if (reconfigured) {
      if (request.mode === "connect") {
        this.#connectingSince = this.#now();
      } else {
        this.#clearReachTimer();
        this.#connectProjection = null;
        this.#connectingSince = null;
        this.#offlineSince = null;
        this.#reachTracking = null;
      }
      this.administration.changed();
      // From the route this transaction committed, before the computers are taken away: what they
      // reconnect to issues tickets with it, and agents attached under the old set attach again.
      this.#routeChanged(committedRoute);
      await this.#disconnectRunners();
    }
    return this.status();
  }

  /**
   * A Cloud Computer's Home keeps its Connect route on by itself: it asks the Account for the
   * connector credential with its own deployment credential (exactly the call the Mac app makes
   * through `connectCredentialForExecutor`), and commits the route the Account answers. The
   * address is the Deployment's, so a Home that arrived from a Mac (or from another Cloud
   * Computer) finds its route already committed at the same origin and keeps its generation: every
   * app session, device and agent made before the move goes on working. Only a different origin
   * (a domain the Account moved) starts a new generation, as on a Mac. Returns the token for the
   * connector beside the Host with the link it was given to, or null while the Account link is not
   * active yet.
   */
  async ensureManagedConnect(localOrigin: string) {
    if (!this.#managed) throw new Error("Only a Cloud Computer's Home keeps its own Connect route");
    const link = await managedConnectLink(this.#database);
    if (!link) return null;
    const credential = await this.#accountClient(link).connectCredential(
      {
        hostInstanceId: this.#authority.hostInstanceId,
        localOrigin,
        operationId: ConnectOperationIdSchema.parse(`cop_${randomUUID()}`),
      },
      false,
    );
    let ended: readonly AuthSessionId[] = [];
    const changed = await this.#database.transaction().execute(async (transaction) => {
      await lockRemoteAccess(transaction);
      const current = await transaction
        .selectFrom("personalRemoteAccess")
        .selectAll()
        .where("singletonKey", "=", "personal")
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      // What the Account answered was for the link that asked.
      if ((await managedConnectLink(transaction, true))?.key !== link.key)
        throw accountLinkChanged();
      if (current.mode === "connect" && current.routeOrigin === credential.routeOrigin)
        return false;
      const generation = Number(current.generation) + 1;
      if (!Number.isSafeInteger(generation))
        throw new OpensteerError({ code: "conflict", message: "Route generation is exhausted" });
      ended = await revokeRemoteSessions(transaction, undefined);
      await transaction
        .selectFrom("personalRemoteSessionGrantUses")
        .select("grantId")
        .orderBy("grantId", "asc")
        // FOR UPDATE: the following statement deletes these rows.
        .forUpdate()
        .execute();
      await transaction.deleteFrom("personalRemoteSessionGrantUses").execute();
      await transaction
        .updateTable("personalRemoteAccess")
        .set({
          generation,
          mode: "connect",
          pendingRehomeOrigin: null,
          routeOrigin: credential.routeOrigin,
          legacyRouteOrigins: JSON.stringify([]),
          legacyRouteOriginsExpiresAt: null,
          updatedAt: this.#now(),
        })
        .where("singletonKey", "=", "personal")
        .executeTakeFirstOrThrow();
      return true;
    });
    if (changed) {
      this.#identity.announceSessionsEnded(ended);
      this.#connectingSince = this.#now();
      this.administration.changed();
      this.#routeChanged(credential.routeOrigin);
      await this.#disconnectRunners();
    }
    return { link: link.key, tunnelToken: credential.tunnelToken };
  }

  /** The link a Cloud Computer's connector may run for, as a key that changes with it, or null. */
  async managedConnectLink(): Promise<string | null> {
    return (await managedConnectLink(this.#database))?.key ?? null;
  }

  /** Runs `start` if `link` still stands, and lets nothing change it meanwhile. */
  async underManagedConnectLink(link: string, start: () => void): Promise<void> {
    await this.#database.transaction().execute(async (transaction) => {
      if ((await managedConnectLink(transaction, true))?.key === link) start();
    });
  }

  /**
   * Tells the Account whether a Cloud Computer's connector is up, as the Mac app's heartbeat does:
   * the route the Home committed, with a liveness the Account lists for two minutes.
   */
  async publishManagedProjection(state: "ready" | "offline"): Promise<void> {
    if (!this.#managed) throw new Error("Only a Cloud Computer's Home keeps its own Connect route");
    await this.#reportReach("connector", () => this.#publishManagedProjection(state));
  }

  async #publishManagedProjection(state: "ready" | "offline"): Promise<void> {
    await this.#resumeAccountOperation();
    const admitted = await this.#database.transaction().execute(async (transaction) => {
      await lockRemoteAccess(transaction);
      const status = await this.#readStatus(transaction);
      if (status.mode !== "connect" || !status.route) return undefined;
      const linked = await transaction
        .selectFrom("personalRemoteAccountLink")
        .selectAll()
        .where("singletonKey", "=", "opensteer-account")
        .where("state", "=", "active")
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!linked || linked.accountOperation?.kind === "unlink") return undefined;
      return this.#admitAccountOperation(transaction, linked, {
        kind: "projection",
        projection: { accessRoute: status.route, generation: status.generation, state },
      });
    });
    this.#recordConnectProjection(state, undefined);
    if (admitted) await this.#executeAccountOperation(admitted);
  }

  async approveAccountLink(
    caller: { readonly session: AuthenticatedSession },
    input: IssuePersonalHostAccountLinkChallengeResponse | unknown,
  ) {
    await requirePersonalAdministrator(this.#database, caller.session);
    const challenge = ApprovePersonalHostAccountLinkRequestSchema.parse(input);
    if (!this.#grantVerifier || challenge.account.issuer !== this.#grantVerifier.issuer) {
      throw new OpensteerError({
        code: "forbidden",
        message: "That Opensteer account can’t hold this Opensteer.",
      });
    }
    if (!constantTimeJsonEqual(challenge.authorityEnvelope.document, this.#authority)) {
      throw new OpensteerError({
        code: "forbidden",
        message: "That sign-in is for a different Opensteer.",
      });
    }
    const issuedAt = this.#now();
    await this.purgeExpiredAccountLinkKeys();
    const completionKeys = await this.#database.transaction().execute(async (transaction) => {
      await lockRemoteAccess(transaction);
      const existing = await transaction
        .selectFrom("personalAccountLinkKeys")
        .selectAll()
        .where("challengeId", "=", challenge.challengeId)
        .executeTakeFirst();
      const linked = await transaction
        .selectFrom("personalRemoteAccountLink")
        .selectAll()
        .where("singletonKey", "=", "opensteer-account")
        .executeTakeFirst();
      if (linked) {
        throw new OpensteerError({
          code: "conflict",
          message: "Opensteer is already in an Opensteer account.",
        });
      }
      await requestSettlementActor(transaction, caller.session.user.id, caller.session.id);
      if (existing) return existing;
      const keys = generateOAuthBrokerEphemeralKeyPair();
      return transaction
        .insertInto("personalAccountLinkKeys")
        .values({
          challengeId: challenge.challengeId,
          ...keys,
          // The Account retains an unactivated reservation for one day, including crash recovery.
          expiresAt: new Date(
            Math.min(Date.parse(challenge.expiresAt), issuedAt.getTime() + 5 * 60_000) +
              24 * 60 * 60_000,
          ),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    });
    const expiresAt = new Date(
      Math.min(
        challenge.expiresAt ? Date.parse(challenge.expiresAt) : Number.MAX_SAFE_INTEGER,
        issuedAt.getTime() + 5 * 60_000,
      ),
    );
    return PersonalHostAccountLinkProofEnvelopeSchema.parse(
      signPersonalHostAccountLinkProof(this.#keys, {
        account: challenge.account,
        authority: this.#authority,
        challenge: {
          credentialSha256: createHash("sha256")
            .update(challenge.challengeCredential, "utf8")
            .digest("base64url"),
          id: challenge.challengeId,
        },
        documentVersion: 3,
        completionPublicKey: completionKeys.publicKey,
        expiresAt: expiresAt.toISOString(),
        issuedAt: issuedAt.toISOString(),
        purpose: "opensteer-personal-host-account-link",
      }),
    );
  }

  async consumeAccountLink(
    caller: { readonly session: AuthenticatedSession },
    input: unknown,
  ): Promise<PersonalRemoteAccessStatus> {
    await requirePersonalAdministrator(this.#database, caller.session);
    const request = ConsumePersonalHostAccountLinkRequestSchema.parse(input);
    const grantVerifier = this.#grantVerifier;
    if (!grantVerifier)
      throw new OpensteerError({
        code: "not_found",
        message: "Adding Opensteer to an account isn’t available here.",
      });
    await this.purgeExpiredAccountLinkKeys();
    // Reading and decrypting does not consume the key. JWKS can require a network
    // fetch, so only the later fenced transaction may consume this exact key.
    const existing = await this.#database
      .selectFrom("personalRemoteAccountLink")
      .selectAll()
      .where("singletonKey", "=", "opensteer-account")
      .executeTakeFirst();
    const keys = existing
      ? undefined
      : await this.#database
          .selectFrom("personalAccountLinkKeys")
          .selectAll()
          .where("challengeId", "=", request.challengeId)
          .executeTakeFirst();
    let completion:
      | {
          payload: import("@opensteer/control-plane-protocol").PersonalHostAccountLinkCompletionPayload;
          claims: import("@opensteer/control-plane-protocol").PersonalHostAccountLinkCompletionGrantClaims;
        }
      | undefined;
    if (!existing) {
      if (!keys || keys.expiresAt <= this.#now()) throw expiredAccountCompletion();
      let payload;
      try {
        payload = PersonalHostAccountLinkCompletionPayloadSchema.parse(
          openOAuthBrokerPayload(
            request.sealedCompletion,
            keys.privateKey,
            personalHostAccountLinkCompletionContext(
              this.#authority,
              request.challengeId,
              request.linkGeneration,
            ),
          ),
        );
      } catch {
        throw new OpensteerError({
          code: "forbidden",
          message: "Adding Opensteer to your account didn’t finish. Try again.",
        });
      }
      let claims;
      try {
        claims = PersonalHostAccountLinkCompletionGrantClaimsSchema.parse(
          await grantVerifier.verifyLink(payload.completionGrant),
        );
      } catch {
        throw new OpensteerError({
          code: "forbidden",
          message: "Adding Opensteer to your account took too long. Try again.",
          reason: "personal-account-link-grant-expired",
        });
      }
      if (
        !constantTimeJsonEqual(claims.authority, this.#authority) ||
        claims.challengeId !== request.challengeId ||
        claims.linkGeneration !== request.linkGeneration ||
        payload.linkGeneration !== request.linkGeneration ||
        payload.resultExpiresAt !== request.resultExpiresAt ||
        Date.parse(payload.resultExpiresAt) <= this.#now().getTime()
      ) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Adding Opensteer to your account took too long. Try again.",
        });
      }
      completion = { payload, claims };
    }
    const linked = await this.#database.transaction().execute(async (transaction) => {
      await lockRemoteAccess(transaction);
      const current = await transaction
        .selectFrom("personalRemoteAccountLink")
        .selectAll()
        .where("singletonKey", "=", "opensteer-account")
        .forNoKeyUpdate()
        .executeTakeFirst();
      const pendingKeys = current
        ? []
        : await transaction
            .selectFrom("personalAccountLinkKeys")
            .selectAll()
            .orderBy("challengeId", "asc")
            // FOR UPDATE: reserve every pending key before deleting them on completion.
            .forUpdate()
            .execute();
      await requestSettlementActor(transaction, caller.session.user.id, caller.session.id);
      if (current) {
        assertStoredAccountLinkConsume(current, request);
        if (current.state === "active") return current;
        return this.#admitAccountOperation(transaction, current, { kind: "activate" });
      }
      const key = pendingKeys.find((pending) => pending.challengeId === request.challengeId);
      if (
        !completion ||
        !keys ||
        !key ||
        key.privateKey !== keys.privateKey ||
        key.publicKey !== keys.publicKey ||
        key.expiresAt <= this.#now()
      )
        throw expiredAccountCompletion();
      if (
        Date.parse(completion.payload.resultExpiresAt) <= this.#now().getTime() ||
        completion.claims.exp * 1000 <= this.#now().getTime()
      )
        throw expiredAccountCompletion();
      await transaction.deleteFrom("personalAccountLinkKeys").execute();
      return transaction
        .insertInto("personalRemoteAccountLink")
        .values({
          accountOperation: { id: randomUUID(), kind: "activate" },
          challengeId: completion.claims.challengeId,
          grantId: completion.claims.jti,
          hostCredential: completion.payload.hostCredential,
          issuer: completion.claims.account.issuer,
          linkGeneration: request.linkGeneration,
          linkedAt: this.#now(),
          singletonKey: "opensteer-account",
          state: "activating",
          subject: completion.claims.account.subject,
          updatedAt: this.#now(),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    });
    this.administration.changed();
    if (linked.accountOperation?.kind === "activate") await this.#executeAccountOperation(linked);
    return this.status();
  }

  async resumeAccountLink(
    caller: { readonly session: AuthenticatedSession },
    input: unknown,
  ): Promise<PersonalRemoteAccessStatus> {
    await requirePersonalAdministrator(this.#database, caller.session);
    ResumePersonalHostAccountLinkRequestSchema.parse(input);
    const linked = await this.#database.transaction().execute(async (transaction) => {
      await lockRemoteAccess(transaction);
      const stored = await transaction
        .selectFrom("personalRemoteAccountLink")
        .selectAll()
        .where("singletonKey", "=", "opensteer-account")
        .forNoKeyUpdate()
        .executeTakeFirst();
      await requestSettlementActor(transaction, caller.session.user.id, caller.session.id);
      if (!stored)
        throw new OpensteerError({
          code: "not_found",
          message: "Opensteer isn’t in an Opensteer account.",
        });
      return this.#admitAccountOperation(transaction, stored, { kind: "activate" });
    });
    await this.#executeAccountOperation(linked);
    return this.status();
  }

  /** The owner's view of the Account link alone, whatever Remote access is doing. */
  async accountLinkStatus(session: AuthenticatedSession): Promise<PersonalAccountLinkStatus> {
    const status = await this.administration.status(session);
    let managed = false;
    try {
      await refuseManagedAccountUnlink(this.#database);
    } catch {
      managed = true;
    }
    return PersonalAccountLinkStatusSchema.parse({
      accountIssuer: status.accountIssuer,
      accountLink: status.access.accountLink,
      authorityEnvelope: status.authorityEnvelope,
      managed,
    });
  }

  /**
   * Ends the Account link on this Host's own authority, as the desktop
   * executor would step it: the Account's sessions here first, then the link.
   */
  async unlinkAccount(
    caller: { readonly session: AuthenticatedSession },
    afterResponse?: (effect: () => void) => void,
  ): Promise<void> {
    await requirePersonalAdministrator(this.#database, caller.session);
    await refuseManagedAccountUnlink(this.#database);
    await this.revokeAccountSessions(caller, afterResponse);
    await this.removeAccountLink(caller, afterResponse);
  }

  async revokeAccountSessions(
    caller: { readonly session: AuthenticatedSession },
    afterResponse?: (effect: () => void) => void,
  ): Promise<void> {
    await requirePersonalAdministrator(this.#database, caller.session);
    const ended = await this.#database.transaction().execute(async (transaction) => {
      await lockRemoteAccess(transaction);
      return await revokeRemoteSessions(transaction, caller.session, { routeKind: "connect" });
    });
    const announce = () => this.#identity.announceSessionsEnded(ended);
    if (afterResponse) afterResponse(announce);
    else announce();
  }

  async removeAccountLink(
    caller: { readonly session: AuthenticatedSession },
    afterResponse?: (effect: () => void) => void,
  ): Promise<void> {
    await requirePersonalAdministrator(this.#database, caller.session);
    await refuseManagedAccountUnlink(this.#database);
    const linked = await this.#database.transaction().execute(async (transaction) => {
      await lockRemoteAccess(transaction);
      await requireConnectDisabled(transaction);
      await transaction
        .selectFrom("personalAccountLinkKeys")
        .select("challengeId")
        .orderBy("challengeId", "asc")
        // FOR UPDATE: reserve pending keys before deleting them on unlink.
        .forUpdate()
        .execute();
      const stored = await transaction
        .selectFrom("personalRemoteAccountLink")
        .selectAll()
        .where("singletonKey", "=", "opensteer-account")
        .forNoKeyUpdate()
        .executeTakeFirst();
      await requestSettlementActor(transaction, caller.session.user.id, caller.session.id);
      await transaction.deleteFrom("personalAccountLinkKeys").execute();
      return stored
        ? this.#admitAccountOperation(transaction, stored, { kind: "unlink" })
        : undefined;
    });
    if (linked) await this.#executeAccountOperation(linked, afterResponse);
  }

  /**
   * Whether this Deployment can honour Account-brokered session grants at all.
   * The verifier exists only once the Deployment is linked to an Account
   * issuer, so exchange routes derive their presence from this probe instead
   * of advertising an arm that would always refuse.
   */
  accountSessionExchangeEnabled(): boolean {
    return this.#grantVerifier !== undefined;
  }

  async exchangeAccountSessionGrant(input: {
    readonly clientAddress: string;
    readonly expectedRoute?: PersonalHostAccessRouteEnvelope | undefined;
    readonly grant: string;
    readonly portalOrigin?: string | undefined;
    readonly routeOrigin: string | undefined;
    readonly surface: AccountHostSessionClientSurface;
    readonly userAgent: string | null;
  }): Promise<PersonalRemoteSessionExchange> {
    if (!this.#grantVerifier) {
      throw new OpensteerError({
        code: "not_found",
        message: "Signing in with an Opensteer account isn’t available here.",
      });
    }
    const claims = LeasedAccountHostSessionGrantClaimsSchema.parse(
      await this.#grantVerifier.verifySession(input.grant),
    );
    if (
      claims.targetKind !== "personal-connect" ||
      claims.clientSurface !== input.surface ||
      !constantTimeJsonEqual(claims.authority, this.#authority) ||
      (input.surface === "browser"
        ? claims.portalOrigin !== input.portalOrigin
        : claims.portalOrigin !== undefined)
    ) {
      throw new OpensteerError({
        code: "forbidden",
        message: "That sign-in can’t be used here. Sign in again.",
      });
    }
    if (
      input.routeOrigin !== claims.route.route.origin ||
      (input.expectedRoute && !constantTimeJsonEqual(claims.route, input.expectedRoute.document))
    ) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Open Opensteer at its usual address, then sign in again.",
      });
    }
    const now = this.#now();
    await this.#consumeSessionExchangeRateLimit(
      `account:${claims.account.issuer}:${claims.account.subject}`,
      maximumSessionExchangesPerAccount,
      now,
    );
    await this.#consumeSessionExchangeRateLimit(
      `ip:${input.clientAddress}`,
      maximumSessionExchangesPerIp,
      now,
    );
    const result = await this.#database.transaction().execute(async (transaction) => {
      await lockRemoteAccess(transaction);
      const state = await transaction
        .selectFrom("personalRemoteAccess")
        .selectAll()
        .where("singletonKey", "=", "personal")
        .forShare()
        .executeTakeFirstOrThrow();
      this.#assertCurrentRoute(state, claims.route, "connect");
      const currentRoute = this.#signedRoute(state);
      if (
        state.routeOrigin !== input.routeOrigin ||
        claims.routeGeneration !== Number(state.generation) ||
        claims.personalHostAccessRouteEnvelopeSha256 !==
          personalHostAccessRouteEnvelopeSha256(currentRoute) ||
        (input.expectedRoute && !constantTimeJsonEqual(currentRoute, input.expectedRoute))
      ) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Opensteer’s address changed. Try again.",
        });
      }
      const linked = await transaction
        .selectFrom("personalRemoteAccountLink")
        .selectAll()
        .where("singletonKey", "=", "opensteer-account")
        .where("state", "=", "active")
        .forShare()
        .executeTakeFirst();
      if (
        !linked ||
        linked.issuer !== claims.account.issuer ||
        linked.subject !== claims.account.subject
      ) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Your Opensteer account doesn’t hold this Opensteer.",
        });
      }
      await transaction
        .selectFrom("users")
        .select("id")
        .where("disabledAt", "is", null)
        .orderBy("id", "asc")
        .forShare()
        .execute();
      // Verification has already rejected expired grants. Keep replay
      // tombstones well beyond the two-minute grant lifetime, then bound this
      // table without weakening one-use behavior for any still-valid token.
      await transaction
        .selectFrom("personalRemoteSessionGrantUses")
        .select("grantId")
        .where("consumedAt", "<", new Date(now.getTime() - sessionGrantReplayRetentionMilliseconds))
        .orderBy("grantId", "asc")
        // FOR UPDATE: delete expired replay tombstones in primary-key order.
        .forUpdate()
        .execute();
      await transaction
        .deleteFrom("personalRemoteSessionGrantUses")
        .where("consumedAt", "<", new Date(now.getTime() - sessionGrantReplayRetentionMilliseconds))
        .execute();
      const inserted = await transaction
        .insertInto("personalRemoteSessionGrantUses")
        .values({ consumedAt: now, generation: state.generation, grantId: claims.jti })
        .onConflict((conflict) => conflict.column("grantId").doNothing())
        .executeTakeFirst();
      if (inserted.numInsertedOrUpdatedRows !== 1n) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Account session grant was already used",
        });
      }
      return this.#identity.issuePersonalRemoteSession(transaction, {
        // Delivery follows the surface the Account signed, never anything the
        // caller asked for: the route already refused a request whose declared
        // delivery disagreed with this grant.
        cloudBrowserGrantId: claims.jti,
        delivery: sessionExchangeDeliveryForClientSurface(claims.clientSurface),
        now,
        routeGeneration: state.generation,
        routeKind: "connect",
        routeOrigin: state.routeOrigin!,
        // A browser's session lasts only as long as the website sign-in its grant came from.
        ...(claims.clientSurface === "browser" ? { accountGrantId: claims.jti } : {}),
        userAgent: input.userAgent,
      });
    });
    return { headers: result.headers, issued: result.data };
  }

  async #consumeSessionExchangeRateLimit(
    rawKey: string,
    maximum: number,
    now: Date,
  ): Promise<void> {
    const key = `account-host-session:${createHash("sha256").update(rawKey).digest("hex")}`;
    const allowed = await consumeAnonymousRateLimit(this.#database, key, maximum, now);
    if (!allowed) {
      throw new OpensteerError({
        code: "resource_exhausted",
        message: "Account session exchange rate limit exceeded",
      });
    }
  }

  async publishConnectProjection(
    caller: { readonly session: AuthenticatedSession },
    input: unknown,
  ): Promise<void> {
    await requirePersonalAdministrator(this.#database, caller.session);
    const request = PublishPersonalConnectProjectionRequestSchema.parse(input);
    const publish = () => this.#publishConnectProjection(caller, request);
    if (request.state === "disabled") return publish();
    const sender = JSON.stringify([caller.session.id, request.expectedAccessRoute]);
    await this.#reportReach(sender, publish);
  }

  async #publishConnectProjection(
    caller: { readonly session: AuthenticatedSession },
    request: PublishPersonalConnectProjectionRequest,
  ): Promise<void> {
    const admitted = await this.#database.transaction().execute(async (transaction) => {
      await lockRemoteAccess(transaction);
      const status = await this.#readStatus(transaction);
      const linked = await transaction
        .selectFrom("personalRemoteAccountLink")
        .selectAll()
        .where("singletonKey", "=", "opensteer-account")
        .where("state", "=", "active")
        .forNoKeyUpdate()
        .executeTakeFirst();
      await requestSettlementActor(transaction, caller.session.user.id, caller.session.id);
      if (!linked) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Sign in to your Opensteer account first.",
        });
      }
      // Publishing Connect as on is the step of the person's Connect (or rotate) operation;
      // refreshing liveness for an already-committed Connect route (matching the exact signed
      // route) keeps that authorized route reachable across restarts and heartbeats, and
      // publishing it as off narrows (the Mac app's startup cleanup does it with none).
      const alreadyCommittedConnectRoute =
        request.state !== "disabled" &&
        status.mode === "connect" &&
        status.route !== null &&
        constantTimeJsonEqual(status.route, request.expectedAccessRoute);
      if (request.state !== "disabled" && !alreadyCommittedConnectRoute)
        await requireRemoteAccessOperation(transaction, "connect");
      if (request.state === "disabled" && status.mode === "connect") {
        throw new OpensteerError({
          code: "conflict",
          message: "Disconnect Opensteer first.",
        });
      }
      if (request.state !== "disabled" && (status.mode !== "connect" || !status.route)) {
        throw new OpensteerError({
          code: "conflict",
          message: "Opensteer’s address isn’t ready yet. Try again.",
        });
      }
      if (
        request.state !== "disabled" &&
        !constantTimeJsonEqual(status.route, request.expectedAccessRoute)
      ) {
        throw new OpensteerError({
          code: "conflict",
          message: "Opensteer’s address changed before it could be saved. Try again.",
        });
      }
      // Publishing Connect as off takes Remote access away only: it needs no operation (the Mac
      // app's startup cleanup does it with none), and the person can see it happened (AD10).
      if (request.state === "disabled")
        await recordRemoteAccessNarrowing(transaction, caller.session, "remote-access.connect-off");
      return this.#admitAccountOperation(transaction, linked, {
        kind: "projection",
        projection: {
          accessRoute: request.state === "disabled" ? null : status.route,
          generation: status.generation,
          state: request.state,
        },
      });
    });
    this.#recordConnectProjection(request.state, request.connector);
    await this.#executeAccountOperation(admitted);
  }

  #recordConnectProjection(
    state: "ready" | "offline" | "disabled",
    connector: PersonalRemoteConnectorReport | undefined,
  ): void {
    const now = this.#now();
    const before = this.#reachTracking?.state ?? null;
    if (state === "disabled") {
      this.#clearReachTimer();
      this.#connectProjection = null;
      this.#connectingSince = null;
      this.#offlineSince = null;
      this.#reachTracking = null;
      if (before !== null) this.administration.changed();
      return;
    }
    this.#connectingSince = null;
    this.#connectProjection = { state, connector, observedAt: now };
    if (state === "offline") {
      this.#offlineSince ??= now;
    } else {
      this.#offlineSince = null;
    }
    const after = this.reach("connect")?.state ?? null;
    this.#scheduleReachTimer();
    if (before !== after) this.administration.changed();
  }

  async purgeExpiredAccountLinkKeys(): Promise<void> {
    await this.#database
      .deleteFrom("personalAccountLinkKeys")
      .where("expiresAt", "<=", this.#now())
      .execute();
  }

  /**
   * Runtime-internal: the Host re-asserts its signed identity to the Account on
   * every start, so there is no session to authorize and nothing to require
   * beyond an active link. An unlinked Host has nothing to publish, and it
   * needs no later attempt either: activation seeds the Account's copy from
   * this same signed document, so the next start is the next refresh.
   */
  /**
   * The owner's name as the linked Account holds it, with the Account it came from; null while no
   * link is active. Never inside a Host transaction: this waits on the Account.
   */
  async readOwnerProfile() {
    const link = await this.#activeLink();
    if (!link) return null;
    return { account: link.account, profile: await link.client.ownerProfile() };
  }

  /**
   * Which of these browser grants the linked Account says ended; null while no link is active or
   * while the Account can't say (unreachable, or older than the question), so nothing ends then
   * and the next check asks again. Never inside a Host transaction: this waits on the Account.
   */
  async endedBrowserGrants(
    grantIds: readonly string[],
    timeoutMs?: number,
  ): Promise<readonly string[] | null> {
    const link = await this.#activeLink().catch(() => null);
    if (!link) return null;
    return link.client.endedBrowserSessions(grantIds, timeoutMs).catch(() => null);
  }

  /**
   * Saves a new owner name to the linked Account; null while no link is active. Refused when the
   * link is to another Account than the one the person was editing for.
   */
  async updateOwnerProfile(request: UpdateAccountProfileRequest, subject: string) {
    const link = await this.#activeLink();
    if (!link) return null;
    if (link.account.subject !== subject)
      throw new OpensteerError({
        code: "conflict",
        message:
          "This computer is now in another Opensteer account. Check your name, then try again.",
      });
    return { account: link.account, ...(await link.client.updateOwnerProfile(request)) };
  }

  async #activeLink() {
    if (!this.#grantVerifier) return null;
    const linked = await this.#database
      .selectFrom("personalRemoteAccountLink")
      .selectAll()
      .where("singletonKey", "=", "opensteer-account")
      .executeTakeFirst();
    if (!linked || linked.state !== "active" || linked.accountOperation?.kind === "unlink")
      return null;
    return {
      account: {
        issuer: linked.issuer,
        subject: linked.subject,
        linkGeneration: linked.linkGeneration,
      },
      client: this.#accountClient(linked),
    };
  }

  async publishAccountAuthority(): Promise<"published" | "unlinked"> {
    if (!this.#grantVerifier) return "unlinked";
    await this.#resumeAccountOperation();
    const linked = await this.#database
      .selectFrom("personalRemoteAccountLink")
      .selectAll()
      .where("singletonKey", "=", "opensteer-account")
      .executeTakeFirst();
    if (!linked || linked.state !== "active") return "unlinked";
    await this.#accountClient(linked).publishAuthority();
    return "published";
  }

  async revokeConnectResource(
    caller: { readonly session: AuthenticatedSession },
    input: RevokeConnectRequest | unknown,
  ): Promise<RevokeConnectResponse> {
    await requirePersonalAdministrator(this.#database, caller.session);
    const request = RevokeConnectRequestSchema.parse(input);
    if (request.hostInstanceId !== this.#authority.hostInstanceId) {
      throw new OpensteerError({
        code: "conflict",
        message: "Opensteer changed before it could disconnect. Try again.",
      });
    }
    const admitted = await this.#database.transaction().execute(async (transaction) => {
      await lockRemoteAccess(transaction);
      const linked = await transaction
        .selectFrom("personalRemoteAccountLink")
        .selectAll()
        .where("singletonKey", "=", "opensteer-account")
        .where("state", "=", "active")
        .forNoKeyUpdate()
        .executeTakeFirst();
      await requestSettlementActor(transaction, caller.session.user.id, caller.session.id);
      if (!linked) {
        throw new OpensteerError({
          code: "conflict",
          message: "Sign in to your Opensteer account first.",
        });
      }
      // Revoking the Connect resource takes Remote access away only: no operation is needed, and
      // the person can see that it was cleaned up on this Mac, and when (AD10).
      await recordRemoteAccessNarrowing(
        transaction,
        caller.session,
        "remote-access.connect-removed",
      );
      return this.#admitAccountOperation(transaction, linked, { kind: "revoke", request });
    });
    const result = await this.#executeAccountOperation(admitted);
    if (!result) throw new Error("Connect revocation did not return an acknowledgement");
    return result;
  }

  async connectCredentialForExecutor(
    input:
      | import("@opensteer/control-plane-protocol").ProvisionConnectRequest
      | import("@opensteer/control-plane-protocol").RotateConnectCredentialRequest,
    rotate: boolean,
  ) {
    const link = await this.#database
      .selectFrom("personalRemoteAccountLink")
      .selectAll()
      .where("singletonKey", "=", "opensteer-account")
      .where("state", "=", "active")
      .executeTakeFirst();
    if (!link || link.accountOperation?.kind === "unlink")
      throw new OpensteerError({
        code: "conflict",
        message: "Sign in to your Opensteer account first.",
      });
    // A Connect credential is the step of the person's Connect, rotate, or repair operation,
    // or a self-heal reconnect of an already-committed Connect route (which widens nothing).
    const admission = await requireRemoteAccessOperation(
      this.#database,
      rotate ? "rotate" : "connect-repair",
    );
    const credential = await this.#accountClient(link).connectCredential(input, rotate);
    const isRepair = admission.via === "repair" || admission.action === "repair";
    const parsedExpiry = credential.legacyRouteOriginsExpiresAt
      ? new Date(credential.legacyRouteOriginsExpiresAt)
      : null;
    const hasValidExpiry =
      parsedExpiry !== null &&
      Number.isFinite(parsedExpiry.getTime()) &&
      parsedExpiry.getTime() > this.#now().getTime();
    // Fail closed: never persist legacy aliases without a valid future expiry from the Account.
    const legacyRouteOrigins = hasValidExpiry
      ? (credential.legacyRouteOrigins ?? []).filter((origin) => origin !== credential.routeOrigin)
      : [];
    const legacyRouteOriginsExpiresAt = legacyRouteOrigins.length > 0 ? parsedExpiry : null;
    let pendingRehomeOrigin: string | null = null;
    if (isRepair) {
      if (admission.committedOrigin === null) {
        throw new OpensteerError({
          code: "conflict",
          message: "Opensteer’s address changed while reconnecting. Try again.",
        });
      }
      const sameOrigin = credential.routeOrigin === admission.committedOrigin;
      const rehomeFromCommitted =
        credential.legacyRouteOrigins?.includes(admission.committedOrigin) ?? false;
      if (!sameOrigin && !rehomeFromCommitted) {
        throw new OpensteerError({
          code: "conflict",
          message: "Opensteer’s address changed while reconnecting. Try again.",
        });
      }
      if (rehomeFromCommitted && !sameOrigin) {
        pendingRehomeOrigin = credential.routeOrigin;
      }
    }
    // Persist the Account's authoritative legacy aliases, expiry, and approved rehome target in
    // PostgreSQL so they survive Host restarts and clear once the move commits or aliases end.
    await this.#database.transaction().execute(async (transaction) => {
      await lockRemoteAccess(transaction);
      await transaction
        .updateTable("personalRemoteAccess")
        .set({
          legacyRouteOrigins: JSON.stringify(legacyRouteOrigins),
          legacyRouteOriginsExpiresAt,
          pendingRehomeOrigin,
        })
        .where("singletonKey", "=", "personal")
        .executeTakeFirstOrThrow();
      if (isRepair) {
        await transaction
          .insertInto("securityAudit")
          .values({
            id: createId("securityAudit"),
            action: "remote-access.connect-repaired",
            actorUserId: null,
            actorSessionId: null,
            requestId: null,
            targetType: "remote-access",
            targetId: null,
            metadata: JSON.stringify({
              repair: true,
              by: admission.via === "operation" ? "person" : "app-reconnect",
              detail: "Opensteer reconnected",
              rehomed:
                admission.committedOrigin !== null &&
                credential.routeOrigin !== admission.committedOrigin,
            }) as never,
          })
          .execute();
      }
    });
    return credential;
  }

  #accountClient(link: { readonly issuer: string; readonly hostCredential: string }) {
    if (!this.#grantVerifier || link.issuer !== this.#grantVerifier.issuer) {
      throw new OpensteerError({
        code: "not_found",
        message: "Opensteer accounts aren’t available here.",
      });
    }
    return new AccountDirectoryClient({
      authorityEnvelope: signHostDiscovery(this.#keys, this.#authority),
      controlApiOrigin: new URL(link.issuer),
      deployment: {
        activeHostInstanceId: this.#authority.hostInstanceId,
        lifecycle: "active",
      },
      fetch: this.#fetch,
      hostCredential: link.hostCredential,
    });
  }

  async #admitAccountOperation(
    transaction: Transaction<DatabaseSchema>,
    link: AccountLink,
    input: AccountOperationInput,
  ): Promise<AccountLink> {
    // The caller has acquired the access/link locks and the shared session
    // fence. Commit the exact external step before releasing that authority.
    if (link.accountOperation) {
      const { id: _id, ...pending } = link.accountOperation;
      if (isDeepStrictEqual(pending, input)) return link;
      // Unlink may cancel an activation whose response was lost, and turning Connect
      // off or unlinking may replace a projection the Account will never accept.
      // A newer report of the Home's reach replaces one that never got through.
      // A replaced step's finalizer is fenced by its id, so it cannot land later.
      const replaces =
        (input.kind === "unlink" && pending.kind === "activate") ||
        ((input.kind === "unlink" || input.kind === "revoke") && pending.kind === "projection") ||
        (input.kind === "projection" && isReachReport(pending));
      if (!replaces)
        throw new OpensteerError({
          code: "conflict",
          message: "An earlier change to your Opensteer Account hasn’t finished. Try again.",
        });
    }
    const accountOperation: AccountOperation = { ...input, id: randomUUID() };
    await transaction
      .updateTable("personalRemoteAccountLink")
      .set({ accountOperation, updatedAt: this.#now() })
      .where("singletonKey", "=", "opensteer-account")
      .where("linkGeneration", "=", link.linkGeneration)
      .executeTakeFirstOrThrow();
    return { ...link, accountOperation };
  }

  /**
   * Sends one report of the Home's reach at a time, so the newest is also the last one sent. While
   * one waits, a newer one from the same `sender` takes its place, and both hear how that went.
   * Any other waits for a turn of its own, since each is checked for itself.
   */
  #reportReach(sender: string, send: () => Promise<void>): Promise<void> {
    if (this.#waitingReport?.sender === sender) {
      this.#waitingReport.send = send;
      return this.#waitingReport.sent;
    }
    const waiting = { send, sender, sent: Promise.resolve() };
    waiting.sent = this.#lastReport
      .catch(() => undefined)
      .then(() => {
        if (this.#waitingReport === waiting) this.#waitingReport = undefined;
        return waiting.send();
      });
    this.#waitingReport = waiting;
    this.#lastReport = waiting.sent;
    return waiting.sent;
  }

  async #resumeAccountOperation(cancellingActivation = false): Promise<void> {
    const linked = await this.#database
      .selectFrom("personalRemoteAccountLink")
      .selectAll()
      .where("singletonKey", "=", "opensteer-account")
      .executeTakeFirst();
    if (!linked?.accountOperation) return;
    const pending = linked.accountOperation;
    if (cancellingActivation && pending.kind === "activate") return;
    // Nothing waits for an old report: the next one says how it is now. Its address may even be
    // one the Account no longer takes.
    if (isReachReport(pending)) return;
    await this.#executeAccountOperation(linked);
  }

  async #executeAccountOperation(
    link: AccountLink,
    afterResponse?: (effect: () => void) => void,
  ): Promise<RevokeConnectResponse | undefined> {
    if (!link.accountOperation) return;
    const id = link.accountOperation.id;
    const running = this.#accountOperations.get(id);
    if (running) return running;
    const execution = this.#runAccountOperation(link, afterResponse).catch(
      async (error: unknown) => {
        const accountError =
          error instanceof OpensteerError && !(error instanceof AccountRequestError)
            ? error.cause
            : error;
        const operation = link.accountOperation;
        if (
          operation &&
          accountError instanceof AccountRequestError &&
          accountError.refuses(operation.kind) &&
          (operation.kind !== "projection" || operation.projection.state === "disabled")
        ) {
          // A refusal cannot be recovered by replaying it. Retire only that exact
          // step, keeping the link credential for prerequisites such as revocation.
          const retired = await this.#database.transaction().execute(async (transaction) => {
            await lockRemoteAccess(transaction);
            return transaction
              .updateTable("personalRemoteAccountLink")
              .set({ accountOperation: null, updatedAt: this.#now() })
              .where("singletonKey", "=", link.singletonKey)
              .where("challengeId", "=", link.challengeId)
              .where("linkGeneration", "=", link.linkGeneration)
              .where("grantId", "=", link.grantId)
              .where("hostCredential", "=", link.hostCredential)
              .where("issuer", "=", link.issuer)
              .where("subject", "=", link.subject)
              .where(sql<string>`${sql.ref("accountOperation")} ->> 'id'`, "=", id)
              .executeTakeFirstOrThrow();
          });
          if (retired.numUpdatedRows > 0n) this.administration.changed();
        }
        throw error;
      },
    );
    this.#accountOperations.set(id, execution);
    try {
      return await execution;
    } finally {
      this.#accountOperations.delete(id);
    }
  }

  async #runAccountOperation(
    link: AccountLink,
    afterResponse?: (effect: () => void) => void,
  ): Promise<RevokeConnectResponse | undefined> {
    const operation = link.accountOperation;
    if (!operation) return;
    const client = this.#accountClient(link);
    let result: RevokeConnectResponse | undefined;
    if (operation.kind === "activate") await this.#activateAccountLink(link);
    else if (operation.kind === "unlink") {
      // Keep the only credential capable of retrying an ambiguous unlink until
      // Account acknowledgement. A definitive not-found is acknowledgement too.
      try {
        await client.unlinkPersonalHost({
          challengeId: PersonalHostAccountLinkChallengeIdSchema.parse(link.challengeId),
          linkGeneration: AccountLinkGenerationSchema.parse(link.linkGeneration),
        });
      } catch (error) {
        if (!(error instanceof PersonalAccountLinkNotFoundError)) throw error;
      }
    } else if (operation.kind === "projection") {
      try {
        await client.publishPersonalConnect(operation.projection);
      } catch (error) {
        // Only "off" is true of a link that ended. Acknowledging "ready" would report
        // a route whose tunnel no longer exists.
        if (operation.projection.state !== "disabled" || !(await linkEnded(client, link, error)))
          throw error;
      }
    } else {
      try {
        result = await client.revokePersonalConnect(
          RevokeConnectRequestSchema.parse(operation.request),
        );
      } catch (error) {
        if (!(await linkEnded(client, link, error))) throw error;
        result = { generation: 0, revoked: true };
      }
    }

    let ended: readonly AuthSessionId[] = [];
    let staleProjection = false;
    await this.#database.transaction().execute(async (transaction) => {
      await lockRemoteAccess(transaction);
      if (operation.kind === "unlink") await requireConnectDisabled(transaction);
      if (operation.kind === "projection") {
        const status = await this.#readStatus(transaction);
        staleProjection = status.generation !== operation.projection.generation;
      }
      const currentQuery = transaction
        .selectFrom("personalRemoteAccountLink")
        .selectAll()
        .where("singletonKey", "=", "opensteer-account");
      const current = await (
        operation.kind === "unlink"
          ? currentQuery.forUpdate() // FOR UPDATE: unlink deletes the Account link.
          : currentQuery.forNoKeyUpdate()
      ).executeTakeFirst();
      if (!current && operation.kind === "unlink") return;
      if (
        !current ||
        current.challengeId !== link.challengeId ||
        current.linkGeneration !== link.linkGeneration ||
        current.grantId !== link.grantId ||
        current.hostCredential !== link.hostCredential ||
        current.issuer !== link.issuer ||
        current.subject !== link.subject
      )
        throw accountLinkChanged();
      if (!current.accountOperation) return; // Another replay finalized this same step.
      if (current.accountOperation.id !== operation.id) throw accountLinkChanged();
      if (operation.kind === "unlink") {
        ended = await revokeRemoteSessions(transaction, undefined, { routeKind: "connect" });
        await transaction
          .deleteFrom("personalRemoteAccountLink")
          .where("singletonKey", "=", "opensteer-account")
          .where("linkGeneration", "=", link.linkGeneration)
          .executeTakeFirst();
      } else {
        await transaction
          .updateTable("personalRemoteAccountLink")
          .set({
            accountOperation: null,
            ...(operation.kind === "activate" ? { state: "active" as const } : {}),
            updatedAt: this.#now(),
          })
          .where("singletonKey", "=", "opensteer-account")
          .where("linkGeneration", "=", link.linkGeneration)
          .executeTakeFirstOrThrow();
      }
    });
    this.administration.changed();
    if (operation.kind === "activate" || operation.kind === "unlink") this.#accountLinkChanged();
    if (ended.length) {
      const announce = () => this.#identity.announceSessionsEnded(ended);
      if (afterResponse) afterResponse(announce);
      else announce();
    }
    if (staleProjection)
      throw new OpensteerError({
        code: "conflict",
        message: "Opensteer’s address changed while it was being saved. Try again.",
      });
    return result;
  }

  async #activateAccountLink(link: {
    readonly challengeId: string;
    readonly hostCredential: string;
    readonly issuer: string;
    readonly linkGeneration: string;
  }): Promise<void> {
    try {
      const client = this.#accountClient(link);
      await client.activatePersonalAccountLink({
        challengeId: PersonalHostAccountLinkChallengeIdSchema.parse(link.challengeId),
        linkGeneration: AccountLinkGenerationSchema.parse(link.linkGeneration),
      });
      // Activation seeds the Account's copy from the challenge, which was signed
      // when the link was requested. The Host that exists now is the one other
      // devices must verify, so the link is not active until the current
      // document is published; both calls are idempotent, so a lost response
      // simply replays them.
      await client.publishAuthority();
    } catch (error) {
      // Three central answers, three different things the owner must do, so
      // they stay three errors rather than one prose message the Desktop would
      // have to guess at. None of them is retryable from here: the reservation
      // this Host holds a credential for is gone or unusable.
      if (error instanceof PersonalAccountLinkActivationExpiredError) {
        throw new OpensteerError({
          cause: error,
          code: "conflict",
          message: "Adding Opensteer to your account took too long. Try again.",
          reason: "personal-account-link-reservation-expired",
        });
      }
      if (error instanceof PersonalAccountLinkCancelledError) {
        throw new OpensteerError({
          cause: error,
          code: "conflict",
          message: "Adding Opensteer to your account was cancelled.",
          reason: "personal-account-link-cancelled",
        });
      }
      if (error instanceof PersonalAccountLinkNotFoundError) {
        throw new OpensteerError({
          cause: error,
          code: "not_found",
          message: "Your Opensteer account doesn’t list this Opensteer.",
          reason: "personal-account-link-not-found",
        });
      }
      throw error;
    }
  }

  accessRoute(): Promise<PersonalHostAccessRouteEnvelope | null> {
    return this.#database
      .selectFrom("personalRemoteAccess")
      .selectAll()
      .where("singletonKey", "=", "personal")
      .executeTakeFirstOrThrow()
      .then((state) => (state.mode === "off" ? null : this.#signedRoute(state)));
  }

  async authenticateRemoteSession(
    headers: Readonly<Record<string, string | readonly string[] | number | undefined>>,
    options: { readonly mutation?: boolean } = {},
  ): Promise<AuthenticatedSession | null> {
    return this.#identity.authenticatePersonalRemoteSession(toWebHeaders(headers), options);
  }

  async authenticateRemoteCredential(credential: string): Promise<AuthenticatedSession | null> {
    return this.#identity.authenticatePersonalRemoteCredential(credential);
  }

  #signedRoute(state: {
    readonly generation: number | string;
    readonly mode: "off" | "connect" | "private";
    readonly routeOrigin: string | null;
  }): PersonalHostAccessRouteEnvelope {
    if (state.mode === "off" || state.routeOrigin === null) {
      throw new Error("An inactive Personal route cannot be signed");
    }
    return signPersonalHostAccessRoute(this.#keys, {
      authority: this.#authority,
      documentVersion: 2,
      purpose: "opensteer-personal-access-route",
      route: {
        generation: Number(state.generation),
        kind: state.mode,
        origin: state.routeOrigin,
      },
    });
  }

  #assertCurrentRoute(
    state: {
      readonly generation: number | string;
      readonly mode: "off" | "connect" | "private";
      readonly routeOrigin: string | null;
    },
    expected: PersonalHostAccessRouteDocument,
    kind: "connect" | "private",
  ): void {
    if (state.mode !== kind || state.routeOrigin === null) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Opensteer’s address changed. Try again.",
      });
    }
    const current = this.#signedRoute(state).document;
    const parsed = PersonalHostAccessRouteDocumentSchema.parse(expected);
    if (!constantTimeJsonEqual(current, parsed)) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Opensteer’s address changed. Try again.",
      });
    }
  }
}

function expiredAccountCompletion(): OpensteerError {
  return new OpensteerError({
    code: "forbidden",
    message: "Adding Opensteer to your account took too long. Try again.",
  });
}

/**
 * A deleted Account leaves this credential answering 401 forever, which alone can't
 * be told from a proxy's refusal. Activation can tell, and unlike unlink it changes
 * nothing: a live link answers success, and only an ended one answers these two.
 */
async function linkEnded(
  client: AccountDirectoryClient,
  link: { readonly challengeId: string; readonly linkGeneration: string },
  refusal: unknown,
): Promise<boolean> {
  if (!(refusal instanceof AccountRequestError) || refusal.status !== 401) return false;
  try {
    await client.activatePersonalAccountLink({
      challengeId: PersonalHostAccountLinkChallengeIdSchema.parse(link.challengeId),
      linkGeneration: AccountLinkGenerationSchema.parse(link.linkGeneration),
    });
    return false;
  } catch (error) {
    return (
      error instanceof PersonalAccountLinkNotFoundError ||
      error instanceof PersonalAccountLinkCancelledError
    );
  }
}

/**
 * The active link that is not being ended, with a key that changes when it or its credential does.
 * `held` keeps its row as it is until the transaction ends: a claim writes it without this
 * service's lock.
 */
async function managedConnectLink(database: Kysely<DatabaseSchema>, held = false) {
  const query = database
    .selectFrom("personalRemoteAccountLink")
    .selectAll()
    .where("singletonKey", "=", "opensteer-account")
    .where("state", "=", "active");
  const link = await (held ? query.forShare() : query).executeTakeFirst();
  if (!link || link.accountOperation?.kind === "unlink") return undefined;
  const { challengeId, grantId, hostCredential, issuer, linkGeneration, subject } = link;
  // A digest, because the credential stays in this service.
  const key = createHash("sha256")
    .update(
      JSON.stringify([challengeId, grantId, hostCredential, issuer, linkGeneration, subject]),
      "utf8",
    )
    .digest("base64url");
  return { ...link, key };
}

function accountLinkChanged(): OpensteerError {
  return new OpensteerError({
    code: "conflict",
    message: "Your account changed while this was running. Try again.",
  });
}

function assertStoredAccountLinkConsume(
  stored: { readonly challengeId: string; readonly linkGeneration: string },
  request: { readonly challengeId: string; readonly linkGeneration: string },
): void {
  if (
    stored.challengeId !== request.challengeId ||
    stored.linkGeneration !== request.linkGeneration
  ) {
    throw new OpensteerError({
      code: "conflict",
      message: "Opensteer belongs to a different Opensteer account.",
    });
  }
}

/** What a step of the Mac app's Remote access executor would do, as its operation must ask. */
export type RemoteAccessStep =
  ConfigurePersonalRemoteAccessRequest["mode"] | "rotate" | "connect-repair";

export type RemoteAccessStepAdmission =
  | {
      readonly via: "operation";
      readonly action: string;
      readonly committedOrigin: string | null;
    }
  | {
      readonly via: "repair";
      readonly action: "repair";
      readonly committedOrigin: string;
    };

/**
 * The one check every executor step makes (AD10): the step stands only while the latest Remote
 * access operation is admitted, unfinished, and asks for it. Turning Remote access off belongs to
 * any of them (unlink, rotate and a change of mode each pass through off); Connect to the
 * operation that asked for Connect, a rotate of it, or an explicit repair; private to the one that
 * asked for private; a new Connect credential by rotation only to a rotate. Reconnecting an
 * already-committed Connect route (`connect-repair`) also stands without a fresh operation, because
 * it keeps only the route the person already authorized reachable and widens nothing.
 */
export async function requireRemoteAccessOperation(
  executor: Kysely<DatabaseSchema>,
  step: RemoteAccessStep,
): Promise<RemoteAccessStepAdmission> {
  const operation = await executor
    .selectFrom("personalRemoteAdministration")
    .select(["intent", "state"])
    .orderBy("position", "desc")
    .limit(1)
    // A plain read under the Remote access lock a step already holds: a row lock here would
    // come before the sessions it ends, the reverse of every other path.
    .executeTakeFirst();
  const intent = operation?.intent as
    { readonly action: string; readonly mode?: string } | undefined;
  const unfinished = operation?.state === "pending" || operation?.state === "running";
  const carriesOperation =
    unfinished &&
    (step === "off" ||
      (step === "rotate"
        ? intent?.action === "rotate"
        : (intent?.action === "configure" &&
            (intent.mode === step || (step === "connect-repair" && intent.mode === "connect"))) ||
          ((step === "connect" || step === "connect-repair") && intent?.action === "rotate") ||
          (step === "connect-repair" && intent?.action === "repair")));
  if (carriesOperation) {
    if (step === "connect-repair" && intent?.action === "repair") {
      const access = await executor
        .selectFrom("personalRemoteAccess")
        .select(["mode", "routeOrigin"])
        .where("singletonKey", "=", "personal")
        .executeTakeFirstOrThrow();
      if (access.mode !== "connect" || access.routeOrigin === null) {
        throw new OpensteerError({
          code: "conflict",
          message: "This changes only as part of a change you asked for in Opensteer.",
        });
      }
      return { via: "operation", action: "repair", committedOrigin: access.routeOrigin };
    }
    return { via: "operation", action: intent!.action, committedOrigin: null };
  }
  if (step === "connect-repair") {
    const access = await executor
      .selectFrom("personalRemoteAccess")
      .select(["mode", "routeOrigin"])
      .where("singletonKey", "=", "personal")
      .executeTakeFirstOrThrow();
    if (access.mode === "connect" && access.routeOrigin !== null) {
      return { via: "repair", action: "repair", committedOrigin: access.routeOrigin };
    }
  }
  throw new OpensteerError({
    code: "conflict",
    message: "This changes only as part of a change you asked for in Opensteer.",
  });
}

/**
 * A step that only takes Remote access away, on record for the person's activity, with who acted:
 * the person, when an operation they asked for stands behind it, or the Mac app cleaning up on its
 * own at startup, when none does. The desktop sends both on the person's session, so the session
 * alone cannot say; the record must never tell the person they did what the app did.
 */
async function recordRemoteAccessNarrowing(
  transaction: Transaction<DatabaseSchema>,
  session: AuthenticatedSession,
  action: "remote-access.connect-off" | "remote-access.connect-removed",
): Promise<void> {
  const operation = await transaction
    .selectFrom("personalRemoteAdministration")
    .select("state")
    .orderBy("position", "desc")
    .limit(1)
    .executeTakeFirst();
  const by =
    operation?.state === "pending" || operation?.state === "running" ? "person" : "app-cleanup";
  await transaction
    .insertInto("securityAudit")
    .values({
      id: createId("securityAudit"),
      action,
      actorUserId: session.user.id,
      actorSessionId: session.id,
      requestId: null,
      targetType: "remote-access",
      targetId: null,
      metadata: JSON.stringify({ narrowing: true, by }) as never,
    })
    .execute();
}

async function lockRemoteAccess(transaction: Transaction<DatabaseSchema>): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended('personal-remote-access', 0))`.execute(
    transaction,
  );
}

/** The logins it deleted, to be announced once the transaction commits. */
async function revokeRemoteSessions(
  transaction: Transaction<DatabaseSchema>,
  session: AuthenticatedSession | undefined,
  options: {
    readonly routeKind?: "connect";
  } = {},
): Promise<readonly AuthSessionId[]> {
  let remoteSessions = transaction.selectFrom("personalRemoteSessions").select("authSessionId");
  if (options.routeKind) remoteSessions = remoteSessions.where("routeKind", "=", options.routeKind);
  await transaction
    .selectFrom("authSessions")
    .select("id")
    .where((expression) =>
      expression.or([
        ...(session ? [expression("id", "=", session.id)] : []),
        expression("id", "in", remoteSessions),
      ]),
    )
    .orderBy("id", "asc")
    // FOR UPDATE: reserve the deletion set and caller together before validating the caller.
    .forUpdate()
    .execute();
  if (session) await requestSettlementActor(transaction, session.user.id, session.id);
  const rows = await transaction
    .deleteFrom("authSessions")
    .where("id", "in", remoteSessions)
    .returning("id")
    .execute();
  return rows.map((row) => row.id);
}

async function requireConnectDisabled(transaction: Transaction<DatabaseSchema>): Promise<void> {
  const state = await transaction
    .selectFrom("personalRemoteAccess")
    .select("mode")
    .where("singletonKey", "=", "personal")
    .forShare()
    .executeTakeFirstOrThrow();
  if (state.mode === "connect") {
    throw new OpensteerError({
      code: "conflict",
      message: "Disconnect Opensteer before removing it from its account.",
    });
  }
}

function constantTimeJsonEqual(left: unknown, right: unknown): boolean {
  const a = Buffer.from(JSON.stringify(left));
  const b = Buffer.from(JSON.stringify(right));
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

function toWebHeaders(
  input: Readonly<Record<string, string | readonly string[] | number | undefined>>,
): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, String(value));
    }
  }
  return headers;
}
