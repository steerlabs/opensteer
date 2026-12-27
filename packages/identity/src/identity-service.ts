import { writeCookies } from "@opensteer/shared/browserCookies";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { digestSecret, equalSecretDigests } from "@opensteer/shared/secretDigest";
import {
  AuthSessionIdSchema,
  AuthAdmissionIdSchema,
  AuthenticatedSessionSchema,
  CanonicalOriginSchema,
  DeploymentIdSchema,
  HostInstanceIdSchema,
  HostKeyFingerprintSchema,
  IdentityPasswordSchema,
  IdentityConfigSchema,
  NativeOAuthClientSetSchema,
  NativeOAuthRegistrationMetadataSchema,
  OpensteerError,
  PendingNativeAuthorizationSchema,
  pendingNativeAuthorizationMarker,
  PersonalRemoteSessionCredentialSchema,
  personalRemoteAuthorizationScheme,
  UserIdSchema,
  createId,
  normalizeIdentityEmail,
  personNameFromSignIn,
  sameStringSet,
  type AuthSessionSummary,
  type AuthSessionId,
  type AuthAdmissionId,
  type AuthenticatedSession,
  type IdentityConfig,
  type NativeOAuthApplication,
  type NativeOAuthRegistrationMetadata,
  type PersonalRemoteSessionCredential,
  type PersonalRemoteSessionDelivery,
  type UserId,
  LocalPasswordRecoveryTokenSchema,
  identityPasswordMaxLength,
  identityPasswordMinLength,
} from "@opensteer/core";
import type { DatabaseSchema } from "@opensteer/database";
import { describeSessionDevice } from "./session-device.js";
import { sso } from "@better-auth/sso";
import {
  oauthProvider,
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { APIError, betterAuth, type BetterAuthOptions, type BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { verifyJwsAccessToken } from "better-auth/oauth2";
import { jwt } from "better-auth/plugins";
import { compactVerify, createLocalJWKSet, decodeJwt, type JWTPayload } from "jose";
import { sql, type ExpressionBuilder, type Kysely, type Transaction } from "kysely";
import { z } from "zod";
import type {
  AccountAdoptionAccount,
  AccountAdoptionAuthority,
  ConsumedAccountAdoptionProof,
  IdentityServiceOptions,
  IssuedAccountAdoptionProof,
} from "./types.js";

const internalAuthPath = "/internal/better-auth";
/** The Home web app's page for a sign-in that could not be completed. */
const homeSignInErrorPath = "/auth/error";
/** What Better Auth reports when the browser came back without this sign-in's state. */
const lapsedStateErrors = new Set(["invalid_state", "state_mismatch", "state_not_found"]);
/** The refusal of a sign-in by an identity this Home has no person for. */
const signupAdmissionRequiredCode = "SIGNUP_ADMISSION_REQUIRED";
/** The Home's page names a managed Home's refusal of another Opensteer account by this. */
export const anotherAccountSignInError = "another_account";
/** As long as a started sign-in's state can come back (Better Auth keeps it ten minutes). */
const restartedSignInLifetimeMs = 10 * 60_000;
const maximumRestartedSignIns = 1_000;
const publicNativeAuthPath = "/v1/auth/native";
const idleSessionSeconds = 7 * 24 * 60 * 60;
const absoluteSessionMilliseconds = 30 * 24 * 60 * 60 * 1_000;
/** How long a sign-in from before a switch still stands once its device is back to replace it. */
const givingWayMilliseconds = 2 * 60 * 1_000;
const hostedAdmissionLifetimeMilliseconds = 10 * 60 * 1_000;
// A local Host's setup admission only unlocks a loopback listener, and whoever
// holds it could read the Host's own configuration anyway. Expiring it in
// minutes protects nothing and turns any mistake mid-setup into a restart loop,
// so a local admission lives as long as a working day.
const localAdmissionLifetimeMilliseconds = 24 * 60 * 60 * 1_000;
/**
 * Over HTTPS every cookie that takes part in issuing a Home session is `__Host-`: an app on a name
 * under the Home's (or on a Cloud Computer, a sibling Home's) can set a cookie for a parent name,
 * which the Home would receive beside its own, but never one with this prefix.
 */
function admissionCookieName(origin: URL): string {
  return origin.protocol === "https:" ? "__Host-opensteer.admission" : "opensteer.admission";
}
const personalRemoteCookieName = "__Host-opensteer.session";
const localSessionCookieName = "opensteer.session";
/**
 * The reference every managed native registration carries. Rows written before
 * the Host registered more than one application still carry the bare prefix,
 * so both spellings are read and only the qualified one is written.
 */
const legacyNativeOAuthReference = "opensteer-native-client";
const nativeOAuthReference = (clientId: string) => `${legacyNativeOAuthReference}:${clientId}`;
const nativeOAuthScopes = ["openid", "profile", "email", "offline_access", "host:access"] as const;
const maxPendingAdmissions = 1_024;
const maxPendingAdmissionsPerSubject = 1;
const accountAdoptionProofLifetimeMilliseconds = 5 * 60 * 1_000;
const maxPendingAccountAdoptionProofs = 64;
const accountAdoptionProofIdPattern =
  /^hap_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const accountAdoptionCredentialPattern = /^oap_[A-Za-z0-9_-]{43}$/u;
const controlPlaneAccountSubjectPattern =
  /^acct_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

type OpensteerAuth = ReturnType<typeof createOpensteerAuth>;

export interface TokenFreeAuthResponse<T> {
  readonly data: T;
  readonly headers: Headers;
  readonly status: number;
}

export type CookieSessionAuthentication =
  | { readonly kind: "browser-cookie"; readonly session: AuthenticatedSession }
  | { readonly kind: "personal-remote-cookie"; readonly session: AuthenticatedSession };

export type IssuedPersonalRemoteSession =
  | { readonly delivery: "cookie"; readonly session: AuthenticatedSession }
  | {
      readonly credential: {
        readonly absoluteExpiresAt: string;
        readonly expiresAt: string;
        readonly token: PersonalRemoteSessionCredential;
      };
      readonly delivery: "header";
      readonly session: AuthenticatedSession;
    };

export interface PasswordCredentials {
  readonly email: string;
  readonly password: string;
}

export interface PasswordSignup extends PasswordCredentials {
  /** Optional. Defaults to the email local part, editable later in account settings. */
  readonly displayName?: string;
}

interface NativeOAuthAccessTokenClaims {
  readonly absoluteExpiresAt: Date;
  /** The Opensteer application the trusted registration names, never a token claim. */
  readonly application: NativeOAuthApplication;
  readonly clientId: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly sessionId: AuthSessionId;
  readonly subject: UserId;
}

/**
 * The first-owner code for a Host reachable only from its own machine.
 *
 * Deriving it from the Host's own signing secret means there is nothing extra to
 * generate, persist, rotate, or hand to an operator: the Host can hand the code
 * to itself on every start and the value stays stable across restarts. It is
 * only ever exchanged over loopback, and it stops working the moment an
 * administrator exists.
 */
export function deriveLocalSetupToken(secret: string): string {
  return createHmac("sha256", secret).update("opensteer-local-setup-token-v1").digest("base64url");
}

export class IdentityService {
  readonly #admissionLifetimeMilliseconds: number;
  #auth: OpensteerAuth;
  /**
   * A Personal Host's first-owner steps, one at a time. Claiming spans Better
   * Auth's own sign-up transaction, so no database lock can hold across it;
   * one Host process owns a Personal database, so queuing here is what lets
   * exactly one of several concurrent claims win without leaving the loser's
   * account behind.
   */
  #ownerSetup: Promise<unknown> = Promise.resolve();
  /**
   * The state of each sign-in this Home started again after its state lapsed,
   * until it could no longer come back. One restart per attempt: a sign-in
   * that comes back without its state twice ends on the Home's own page.
   */
  readonly #restartedSignIns = new Map<string, number>();
  readonly #database: Kysely<DatabaseSchema>;
  #options: IdentityServiceOptions;

  constructor(database: Kysely<DatabaseSchema>, options: IdentityServiceOptions) {
    if (options.secret.length < 32) {
      throw new Error("Opensteer identity secret must contain at least 32 characters");
    }
    if (options.localMachineOwner && options.exposure !== "loopback") {
      throw new Error("A local machine owner is allowed only on an unmanaged loopback Host");
    }
    if (
      options.managedOwner &&
      (options.localMachineOwner ||
        options.localPasswordEnabled ||
        !options.oidcProviders.some(
          (provider) => provider.providerId === options.managedOwner?.providerId,
        ))
    )
      throw new Error("A managed Home signs its one owner in with its Opensteer Account only");
    this.#admissionLifetimeMilliseconds =
      options.exposure === "loopback"
        ? localAdmissionLifetimeMilliseconds
        : hostedAdmissionLifetimeMilliseconds;
    this.#database = database;
    this.#options = options;
    this.#auth = this.#createAuth();
  }

  async #handleAuth(request: Request): Promise<Response> {
    return this.#withLastingSession(await this.#auth.handler(request));
  }

  /** The sign-in library's answer, with the session cookie it gives lasting (`sessionCookie`). */
  #withLastingSession(response: Response): Response {
    const cookies = response.headers.getSetCookie();
    const lasting = cookies.map((cookie) =>
      cookie.startsWith(`${this.#sessionCookieName()}=`)
        ? cookie.replace(
            `Max-Age=${idleSessionSeconds}`,
            `Max-Age=${absoluteSessionMilliseconds / 1_000}`,
          )
        : cookie,
    );
    if (lasting.every((cookie, index) => cookie === cookies[index])) return response;
    const headers = new Headers(response.headers);
    headers.delete("set-cookie");
    writeCookies(headers, lasting);
    return new Response(response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  }

  #createAuth() {
    return createOpensteerAuth(this.#database, this.#options, (request) =>
      this.#requireSignupAdmission(request),
    );
  }

  async initialize(): Promise<void> {
    // Better Auth starts this check in the background. Join it before a failed
    // bootstrap can close the database underneath its schema query.
    const context = await this.#auth.$context;
    await context.checkSchema?.();
    await this.#ensureInitialOwnerEnrollment();
    await this.#ensureNativeOAuthClients();
  }

  /**
   * Reconciles the configured native client allowlist against the managed rows
   * this Host already owns.
   *
   * Configuration is the authority over the applications and their callbacks,
   * so growing the set — adding the phone next to the desktop — adds a row and
   * leaves every other registration, its grants, and its sessions alone. A
   * changed callback set is an administrative update, not evidence of a
   * corrupted Host: the rows are derived configuration, not user data.
   */
  async #ensureNativeOAuthClients(): Promise<void> {
    const native = this.#options.nativeOAuth;
    if (!native) return;
    const configured = NativeOAuthClientSetSchema.parse(native.clients);
    const configuredIds = configured.map((client) => client.clientId);
    await this.#database.transaction().execute(async (transaction) => {
      await sqlAdvisoryLock(transaction, "native-oauth-client");
      const managedClients = await transaction
        .selectFrom("hostOAuthClients")
        .select(["clientId", "id", "metadata", "redirectUris", "referenceId"])
        .where((expression) =>
          expression.or([
            expression("referenceId", "=", legacyNativeOAuthReference),
            expression("referenceId", "like", `${legacyNativeOAuthReference}:%`),
          ]),
        )
        .orderBy("id", "asc")
        .forNoKeyUpdate()
        .execute();
      const managedRowIds = new Set(managedClients.map((candidate) => candidate.id));
      // A client ID an operator registered by hand is somebody else's
      // credential. Reconciliation rewrites whatever it touches, so it must
      // refuse to touch a registration it does not manage.
      const occupied = await transaction
        .selectFrom("hostOAuthClients")
        .select(["clientId", "id"])
        .where("clientId", "in", configuredIds)
        .execute();
      for (const candidate of occupied) {
        if (!managedRowIds.has(candidate.id)) {
          throw new Error(
            `Native OAuth client ID ${candidate.clientId} is already owned by another registration`,
          );
        }
      }
      const now = new Date();
      for (const client of configured) {
        const existing = managedClients.find((candidate) => candidate.clientId === client.clientId);
        if (existing) {
          const durable = nativeOAuthRegistration(existing.metadata);
          // The application a client ID was registered as is a binding, not a
          // label. Letting configuration move it would relabel every token the
          // old application is still holding.
          if (durable.application !== client.application) {
            throw new Error(
              `Native OAuth client ID ${client.clientId} is registered to the ${durable.application} application`,
            );
          }
          await transaction
            .updateTable("hostOAuthClients")
            .set({
              disabled: false,
              metadata: sqlJson(durable),
              name: client.displayName,
              redirectUris: sqlJson(client.redirectUris),
              referenceId: nativeOAuthReference(client.clientId),
              scopes: sqlJson([...nativeOAuthScopes]),
              skipConsent: false,
              softwareId: client.softwareId,
              updatedAt: now,
            })
            .where("id", "=", existing.id)
            .executeTakeFirstOrThrow();
          // A code was issued against the callbacks the client had when it was
          // minted, so a changed set must not leave one redeemable. Reordering
          // the same set changes nothing a code could be delivered to.
          if (!sameStringSet(existing.redirectUris, client.redirectUris)) {
            await invalidateNativeAuthorizations(transaction, client.clientId, now);
          }
        } else {
          await transaction
            .insertInto("hostOAuthClients")
            .values({
              clientId: client.clientId,
              clientSecret: null,
              contacts: null,
              createdAt: now,
              disabled: false,
              enableEndSession: true,
              grantTypes: sqlJson(["authorization_code", "refresh_token"]),
              icon: null,
              id: `hoc_${crypto.randomUUID()}`,
              metadata: sqlJson({ application: client.application }),
              name: client.displayName,
              policy: null,
              postLogoutRedirectUris: null,
              applicationType: "native",
              redirectUris: sqlJson(client.redirectUris),
              referenceId: nativeOAuthReference(client.clientId),
              requirePkce: true,
              responseTypes: sqlJson(["code"]),
              scopes: sqlJson([...nativeOAuthScopes]),
              skipConsent: false,
              softwareId: client.softwareId,
              softwareStatement: null,
              softwareVersion: null,
              subjectType: "public",
              tokenEndpointAuthMethod: "none",
              tos: null,
              updatedAt: now,
              uri: null,
              userId: null,
            })
            .executeTakeFirstOrThrow();
        }
      }
      const stale = managedClients.filter(
        (candidate) => !configuredIds.includes(candidate.clientId),
      );
      if (stale.length === 0) return;
      // Disabling the registration stops new authorizations; the credentials
      // it already issued outlive it unless they are revoked here. A JWT access
      // token has no row to delete, so the revocation line on the registration
      // is what retires it — and it survives re-registering the same client ID,
      // which would otherwise resurrect every token inside the JWT lifetime.
      // The browser sessions those tokens reference are deliberately untouched:
      // the person is still signed in, the retired application is not.
      for (const candidate of stale) {
        await transaction
          .updateTable("hostOAuthClients")
          .set({
            disabled: true,
            metadata: sqlJson({
              ...nativeOAuthRegistration(candidate.metadata),
              credentialsNotBefore: now.toISOString(),
            }),
            updatedAt: now,
          })
          .where("id", "=", candidate.id)
          .executeTakeFirstOrThrow();
        await invalidateNativeAuthorizations(transaction, candidate.clientId, now);
      }
      const staleClientIds = stale.map((candidate) => candidate.clientId);
      await transaction
        .deleteFrom("hostOAuthAccessTokens")
        .where("clientId", "in", staleClientIds)
        .execute();
      await transaction
        .updateTable("hostOAuthRefreshTokens")
        .set({ revoked: now })
        .where("clientId", "in", staleClientIds)
        .where("revoked", "is", null)
        .execute();
      await transaction
        .deleteFrom("hostOAuthConsents")
        .where("clientId", "in", staleClientIds)
        .execute();
    });
  }

  async authenticateNativeAccessToken(token: string): Promise<NativeOAuthAccessTokenClaims> {
    if (!this.#options.nativeOAuth) {
      throw new OpensteerError({
        code: "unauthorized",
        message: "Native authentication is disabled",
      });
    }
    let payload: JWTPayload;
    try {
      payload = await verifyJwsAccessToken(token, {
        jwksCacheKey: this,
        jwksFetch: () => this.#auth.api.getJwks(),
        verifyOptions: {
          algorithms: ["EdDSA"],
          audience: this.#options.publicOrigin.origin,
          issuer: this.#options.publicOrigin.origin,
        },
      });
    } catch (error) {
      throw new OpensteerError({
        cause: error,
        code: "unauthorized",
        message: "Native access token is invalid",
      });
    }
    if (
      !new Set(typeof payload.scope === "string" ? payload.scope.split(" ") : []).has("host:access")
    ) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Native access token scope is invalid",
      });
    }
    const subject = UserIdSchema.safeParse(payload.sub);
    const sessionId = AuthSessionIdSchema.safeParse(payload.sid);
    // `azp` only selects which registration is claimed; configuration decides
    // whether that registration is one this Host still serves.
    const client =
      typeof payload.azp === "string"
        ? this.#options.nativeOAuth.clients.find((candidate) => candidate.clientId === payload.azp)
        : undefined;
    const expiresAt =
      typeof payload.exp === "number" && Number.isSafeInteger(payload.exp) && payload.exp > 0
        ? new Date(payload.exp * 1_000)
        : null;
    const issuedAt =
      typeof payload.iat === "number" && Number.isSafeInteger(payload.iat) && payload.iat > 0
        ? payload.iat
        : null;
    if (!subject.success || !sessionId.success || !client || !expiresAt || !issuedAt) {
      throw new OpensteerError({ code: "unauthorized", message: "Native access token is invalid" });
    }
    // The managed registration is joined in so a client an operator disabled
    // out from under the configuration stops authenticating immediately,
    // rather than at the next Host restart.
    const session = await this.#database
      .selectFrom("authSessions")
      .innerJoin("users", "users.id", "authSessions.userId")
      .innerJoin("hostOAuthClients", (join) =>
        join
          .on("hostOAuthClients.clientId", "=", client.clientId)
          .on("hostOAuthClients.referenceId", "=", nativeOAuthReference(client.clientId))
          .on("hostOAuthClients.disabled", "=", false),
      )
      .select([
        "authSessions.absoluteExpiresAt",
        "authSessions.memberGeneration",
        "authSessions.createdAt",
        "authSessions.expiresAt",
        "hostOAuthClients.metadata as registration",
        "users.disabledAt",
      ])
      .where("authSessions.id", "=", sessionId.data)
      .where("authSessions.userId", "=", subject.data)
      .executeTakeFirst();
    const now = new Date();
    if (
      !session ||
      session.disabledAt ||
      session.expiresAt <= now ||
      session.absoluteExpiresAt <= now
    ) {
      throw new OpensteerError({ code: "unauthorized", message: "Native access token is invalid" });
    }
    // The registration row, not the configuration, is the trusted statement of
    // which application holds this credential and of when the credentials it
    // issued stopped counting. A JWT access token has no row to delete, so
    // retiring a client — even one later re-registered under the same ID —
    // shows up here as a token issued before the line.
    const registration = NativeOAuthRegistrationMetadataSchema.safeParse(session.registration);
    if (!registration.success) {
      throw new OpensteerError({ code: "unauthorized", message: "Native access token is invalid" });
    }
    // `iat` is second-granular, so a token minted in the same second as the
    // retirement cannot be placed on either side of the line. It is refused:
    // the only cost is that a re-registered client's first login waits for the
    // second to tick over, and the alternative is honouring a revoked token.
    const notBefore = registration.data.credentialsNotBefore;
    if (notBefore && issuedAt <= Math.floor(new Date(notBefore).getTime() / 1_000)) {
      throw new OpensteerError({ code: "unauthorized", message: "Native access token is revoked" });
    }
    return {
      absoluteExpiresAt: session.absoluteExpiresAt,
      application: registration.data.application,
      clientId: client.clientId,
      createdAt: session.createdAt,
      expiresAt: new Date(Math.min(expiresAt.getTime(), session.expiresAt.getTime())),
      sessionId: sessionId.data,
      subject: subject.data,
    };
  }

  nativeOpenIdConfiguration(): ((request: Request) => Promise<Response>) | null {
    return this.#options.nativeOAuth
      ? publicNativeOAuthMetadata(
          oauthProviderOpenIdConfigMetadata(this.#auth),
          this.#options.publicOrigin,
        )
      : null;
  }

  nativeOAuthAuthorizationServerMetadata(): ((request: Request) => Promise<Response>) | null {
    return this.#options.nativeOAuth
      ? publicNativeOAuthMetadata(
          oauthProviderAuthServerMetadata(this.#auth),
          this.#options.publicOrigin,
        )
      : null;
  }

  async handleNativeOAuthRequest(
    request: Request,
    afterResponse?: (effect: () => void) => void,
  ): Promise<Response> {
    if (!this.#options.nativeOAuth) {
      return new Response(JSON.stringify({ error: "not_found" }), {
        headers: { "content-type": "application/json" },
        status: 404,
      });
    }
    const url = new URL(request.url);
    const publicPath = url.pathname.slice(publicNativeAuthPath.length);
    if (request.method === "GET" && publicPath === "/oauth2/authorize") {
      forceInteractiveConsent(url);
    }
    if (publicPath === "/oauth2/end-session") {
      if (request.method === "GET")
        return this.#endNativeAuthorization(url.searchParams, afterResponse);
      if (request.method === "POST") {
        const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim();
        if (mediaType !== "application/x-www-form-urlencoded") {
          return nativeOAuthError(415, "invalid_request", "end-session requires a form body");
        }
        return this.#endNativeAuthorization(
          new URLSearchParams(await request.text()),
          afterResponse,
        );
      }
    }
    url.pathname = `${internalAuthPath}${publicPath}`;
    if (request.method === "POST" && publicPath === "/oauth2/revoke") {
      return this.#revokeNativeAuthorization(url, request, afterResponse);
    }
    return this.#handleAuth(new Request(url, request));
  }

  async #endNativeAuthorization(
    parameters: URLSearchParams,
    afterResponse?: (effect: () => void) => void,
  ): Promise<Response> {
    // Managed native registrations declare no post-logout callbacks. Refuse a
    // redirect before ending anything instead of accepting an unregistered URL.
    if (parameters.has("post_logout_redirect_uri")) {
      return nativeOAuthError(400, "invalid_request", "post_logout_redirect_uri is unsupported");
    }
    const token = parameters.get("id_token_hint");
    if (!token) return nativeOAuthError(400, "invalid_request", "id_token_hint is required");
    let unverified: JWTPayload;
    try {
      // This decode selects the audience needed for verification; no claim is
      // trusted until the signature, issuer, and selected audience pass below.
      unverified = decodeJwt(token);
    } catch {
      return nativeOAuthError(401, "invalid_token", "id token is invalid");
    }
    const audience = typeof unverified.aud === "string" ? unverified.aud : unverified.aud?.[0];
    const clientId = parameters.get("client_id") ?? audience;
    const client = this.#options.nativeOAuth?.clients.find(
      (candidate) => candidate.clientId === clientId,
    );
    if (!client) return nativeOAuthError(400, "invalid_client", "client is invalid");
    let payload: JWTPayload;
    try {
      // The internal JWKS route is intentionally not exposed by Host.
      // Verify against its in-process key set. Logout deliberately accepts an
      // expired ID token: its signed sid remains the session being ended after
      // the ten-minute ID-token lifetime, while refresh sessions last 30 days.
      await compactVerify(token, createLocalJWKSet(await this.#auth.api.getJwks()), {
        algorithms: ["EdDSA"],
      });
      payload = decodeJwt(token);
      const audiences = typeof payload.aud === "string" ? [payload.aud] : (payload.aud ?? []);
      if (
        payload.iss !== this.#options.publicOrigin.origin ||
        !audiences.includes(client.clientId)
      ) {
        throw new Error("ID token issuer or audience is invalid");
      }
    } catch {
      return nativeOAuthError(401, "invalid_token", "id token is invalid");
    }
    const sessionId = AuthSessionIdSchema.safeParse(payload.sid);
    const userId = UserIdSchema.safeParse(payload.sub);
    if (!sessionId.success || !userId.success) {
      return nativeOAuthError(400, "invalid_request", "id token is missing its session");
    }
    await this.#database
      .deleteFrom("authSessions")
      .where("id", "=", sessionId.data)
      .where("userId", "=", userId.data)
      .execute();
    this.announceSessionsEnded([sessionId.data], afterResponse);
    return new Response(null, { status: 200 });
  }

  /**
   * Revocation ends the Host session the revoked token family is anchored to.
   *
   * The authorization server revokes the refresh token and deletes the access
   * tokens minted from it, but a JWT access token has no row to delete and
   * stays valid for its whole ten minutes — so a phone that signed out would
   * keep reading the Deployment until then. `authenticateNativeAccessToken`
   * requires the session row on every call, so ending that row is what stops
   * the token at once, and every access and refresh row cascades away with it.
   *
   * Only the session the presented token names is ended. A desktop and a phone
   * authorize from different browsers and therefore hold different sessions,
   * so one application signing out never signs the other out.
   */
  async #revokeNativeAuthorization(
    url: URL,
    request: Request,
    afterResponse?: (effect: () => void) => void,
  ): Promise<Response> {
    const body = await request.text();
    const anchor = await this.#nativeTokenAnchor(new URLSearchParams(body));
    const response = await this.#handleAuth(
      new Request(url, { body, headers: request.headers, method: "POST" }),
    );
    // A token the authorization server refused is evidence of nothing, and a
    // session is never ended on it.
    if (!response.ok || !anchor) return response;
    await this.#database
      .deleteFrom("authSessions")
      .where("id", "=", anchor.sessionId)
      .where("userId", "=", anchor.userId)
      .execute();
    this.announceSessionsEnded([anchor.sessionId], afterResponse);
    return response;
  }

  /** Whose session the token in a revocation request belongs to, if any. */
  async #nativeTokenAnchor(form: URLSearchParams): Promise<NativeTokenAnchor | null> {
    const clientId = form.get("client_id");
    const presented = form.get("token");
    if (!clientId || !presented) return null;
    const token = presented.startsWith("Bearer ") ? presented.slice("Bearer ".length) : presented;
    const refresh = await this.#database
      .selectFrom("hostOAuthRefreshTokens")
      .select(["sessionId", "userId"])
      .where("token", "=", storedNativeTokenDigest(token))
      .where("clientId", "=", clientId)
      .executeTakeFirst();
    if (refresh) return { sessionId: refresh.sessionId, userId: refresh.userId };
    // RFC 7009 lets a client present either half of the pair, and a token this
    // Host cannot authenticate names no session to end.
    try {
      const claims = await this.authenticateNativeAccessToken(token);
      return claims.clientId === clientId
        ? { sessionId: claims.sessionId, userId: claims.subject }
        : null;
    } catch {
      return null;
    }
  }

  async #ensureInitialOwnerEnrollment(): Promise<void> {
    const enrollment = this.#options.initialOwnerEnrollment;
    if (!enrollment) return;
    const tokenHash = enrollment.tokenDigest;
    // An operator holds a networked Home's code and re-issues it by starting
    // the Host with a new one. A loopback Host's code is derived from the
    // desktop's claim, so a different live one is stale configuration.
    const operatorHeld = enrollment.renewable !== true;
    await this.#database.transaction().execute(async (transaction) => {
      await sqlAdvisoryLock(transaction, "initial-owner-enrollment");
      const existingAdministrator = await transaction
        .selectFrom("users")
        .select("id")
        .where("disabledAt", "is", null)
        .executeTakeFirst();
      if (existingAdministrator) {
        // The durable administrator and consumed enrollment are authoritative. A stale deployment
        // secret must be removed by the operator, but it must never make an otherwise healthy Host
        // fail to restart. Exchange also checks both durable conditions before admitting signup.
        return;
      }
      if (operatorHeld)
        await transaction
          .selectFrom("authAdmissions")
          .select("id")
          .where("purpose", "=", "setup")
          .where("consumedAt", "is", null)
          .orderBy("id")
          .forNoKeyUpdate()
          .execute();
      const existingEnrollment = await transaction
        .selectFrom("ownerEnrollments")
        .selectAll()
        .where("kind", "=", "initial")
        .where("idempotencyKey", "=", "initial-owner-bootstrap")
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!existingEnrollment) {
        await transaction
          .insertInto("ownerEnrollments")
          .values({
            consumedAt: null,
            consumedBy: null,
            expiresAt: enrollment.expiresAt,
            id: createId("ownerEnrollment"),
            idempotencyKey: "initial-owner-bootstrap",
            kind: "initial",
            requestFingerprint: tokenHash,
            tokenHash,
          })
          .executeTakeFirstOrThrow();
        return;
      }
      if (
        existingEnrollment.requestFingerprint === tokenHash &&
        existingEnrollment.tokenHash === tokenHash
      ) {
        // Same code, so this is a restart rather than a rotation. A renewable
        // code moves its deadline forward, because a local Host that sat idle
        // past the original window must not become permanently unclaimable. An
        // operator-configured code keeps its fixed deadline.
        if (enrollment.renewable && existingEnrollment.expiresAt < enrollment.expiresAt) {
          await transaction
            .updateTable("ownerEnrollments")
            .set({ expiresAt: enrollment.expiresAt })
            .where("id", "=", existingEnrollment.id)
            .where("consumedAt", "is", null)
            .execute();
        }
        return;
      }
      if (
        existingEnrollment.consumedAt ||
        (!operatorHeld && existingEnrollment.expiresAt > new Date())
      ) {
        throw new Error("Initial owner enrollment secret does not match durable Host state");
      }
      // The old link stops admitting anyone, and so does every admission it issued.
      if (operatorHeld)
        await transaction
          .updateTable("authAdmissions")
          .set({ expiresAt: new Date() })
          .where("purpose", "=", "setup")
          .where("consumedAt", "is", null)
          .execute();
      await transaction
        .updateTable("ownerEnrollments")
        .set({
          consumedAt: null,
          consumedBy: null,
          expiresAt: enrollment.expiresAt,
          requestFingerprint: tokenHash,
          tokenHash,
        })
        .where("id", "=", existingEnrollment.id)
        .executeTakeFirstOrThrow();
      await transaction
        .insertInto("securityAudit")
        .values({
          action: "instance.initial-owner-enrollment-rotated",
          actorSessionId: null,
          actorUserId: null,
          id: createId("securityAudit"),
          metadata: sqlJson({}),
          requestId: null,
          targetId: existingEnrollment.id,
          targetType: "owner-enrollment",
        })
        .executeTakeFirstOrThrow();
    });
  }

  async configuration(database = this.#database): Promise<IdentityConfig> {
    const administrator = await database
      .selectFrom("users")
      .select("id")
      .where("disabledAt", "is", null)
      .executeTakeFirst();
    return IdentityConfigSchema.parse({
      deployment: this.#options.deployment,
      emailDeliveryAvailable: this.#options.emailDeliveryAvailable ?? false,
      localPasswordEnabled: this.#options.localPasswordEnabled,
      // The seeded local owner is an identity only in the database. It becomes
      // a person's identity the moment password sign-in is on, because then
      // somebody can actually sign in as it.
      machineOwner:
        this.#options.localMachineOwner !== undefined && !this.#options.localPasswordEnabled,
      oidcProviders: this.#options.oidcProviders.map((provider) => ({
        id: provider.providerId,
        label: provider.label,
        type: "oidc",
      })),
      passkeysEnabled: false,
      exposure: this.#options.exposure,
      ...(this.#options.homeKind ? { homeKind: this.#options.homeKind } : {}),
      ...(this.#options.homePlatform ? { homePlatform: this.#options.homePlatform } : {}),
      portalOrigin: this.#options.portalOrigin?.origin ?? null,
      publicOrigin: this.#options.publicOrigin.origin,
      setupState: administrator ? "complete" : "required",
      signupPolicy: this.#options.signupPolicy,
    });
  }

  /**
   * Canonical browser-cookie authentication: this Deployment's own session, at
   * its own origin.
   *
   * A Personal remote session is deliberately not one. Its credential is a
   * Better Auth session token like any other, so presenting it under the
   * canonical cookie name would otherwise authenticate it here — with
   * `surface: "canonical"`, past the mutation origin check, and past
   * `canonicalAuthorizationRequired`. Excluding every session that has a
   * `personalRemoteSessions` row is the positive fence, and it lives in the
   * one lookup every canonical caller goes through rather than in any single
   * route's chain.
   */
  async authenticate(headers: Headers): Promise<AuthenticatedSession | null> {
    // The ordinary case in one statement: the Home's own session, live, with nothing due. All
    // else (a renewal, an ended session, a disabled person, a remote session, an ID or a cookie
    // this doesn't read) is left untouched for the path below, which alone renews, cleans up and
    // refuses.
    const signedValue = readSignedCookieValue(headers.get("cookie"), this.#sessionCookieName());
    const row = signedValue ? await this.#findSignedTokenRow(signedValue) : null;
    const now = new Date();
    if (
      row &&
      row.remoteSessionId === null &&
      !row.disabledAt &&
      row.absoluteExpiresAt > now &&
      // Due well before it expires, so an expired session never passes here either.
      !sessionRenewalDue(row.expiresAt, now) &&
      AuthSessionIdSchema.safeParse(row.id).success &&
      UserIdSchema.safeParse(row.userId).success
    )
      return this.#admitSessionRow(row, now);
    const session = await this.#authenticateSessionCookie(headers);
    if (!session) return null;
    const remote = await this.#database
      .selectFrom("personalRemoteSessions")
      .select("authSessionId")
      .where("authSessionId", "=", session.id)
      .executeTakeFirst();
    // A refusal, not a fence violation: this is a live remote session offered
    // in the wrong presentation, and its own arm still has to honour it.
    return remote ? null : session;
  }

  async isSessionCurrent(
    sessionId: AuthSessionId,
    userId: UserId,
    expected?: {
      readonly remote?: boolean;
      readonly delivery?: PersonalRemoteSessionDelivery;
    },
  ): Promise<boolean> {
    const now = new Date();
    const row = await this.#database
      .selectFrom("authSessions")
      .innerJoin("users", "users.id", "authSessions.userId")
      .leftJoin("personalRemoteSessions", "personalRemoteSessions.authSessionId", "authSessions.id")
      .leftJoin("personalRemoteAccess", (join) =>
        join.on("personalRemoteAccess.singletonKey", "=", "personal"),
      )
      .select([
        "personalRemoteSessions.authSessionId as remoteSessionId",
        "personalRemoteSessions.delivery as remoteDelivery",
        "personalRemoteSessions.routeKind",
        "personalRemoteSessions.routeGeneration",
        "personalRemoteSessions.routeOrigin as sessionOrigin",
        "personalRemoteSessions.accountGrantId",
        "personalRemoteSessions.accountGrantConfirmedAt",
        "personalRemoteAccess.mode",
        "personalRemoteAccess.generation",
        "personalRemoteAccess.routeOrigin as currentOrigin",
      ])
      .where("authSessions.id", "=", sessionId)
      .where("authSessions.userId", "=", userId)
      .where("users.disabledAt", "is", null)
      .where("authSessions.expiresAt", ">", now)
      .where("authSessions.absoluteExpiresAt", ">", now)
      .executeTakeFirst();
    if (!row) return false;
    const remote = row.remoteSessionId !== null;
    if (expected?.remote !== undefined && expected.remote !== remote) return false;
    if (!remote) return true;
    if (expected?.delivery !== undefined && row.remoteDelivery !== expected.delivery) return false;
    // A browser's session stands only while its route does and the Account sign-in behind it
    // holds, whoever asks.
    return (
      personalRemoteRouteIntact(
        {
          routeKind: row.routeKind,
          routeGeneration: row.routeGeneration,
          routeOrigin: row.sessionOrigin,
        },
        { mode: row.mode, generation: row.generation, routeOrigin: row.currentOrigin },
      ) && (await this.#accountGrantHolds(sessionId, row))
    );
  }

  /** Whether the Account sign-in behind a browser's session still stands; every admission asks. */
  async #accountGrantHolds(
    sessionId: AuthSessionId,
    remote: {
      readonly accountGrantId: string | null;
      readonly accountGrantConfirmedAt: Date | null;
    },
  ): Promise<boolean> {
    if (
      !remote.accountGrantId ||
      !remote.accountGrantConfirmedAt ||
      !this.#options.accountGrantHolds
    )
      return true;
    return this.#options.accountGrantHolds({
      sessionId,
      grantId: remote.accountGrantId,
      confirmedAt: remote.accountGrantConfirmedAt,
    });
  }

  /**
   * The session a signed token (`<token>.<hmac-sha256-base64>`) names, with its person, its remote
   * binding and the current remote access route, in one statement. Reads only: what the row admits
   * is the caller's to decide.
   */
  async #findSignedTokenRow(signedValue: string) {
    const token = verifySignedSessionToken(signedValue, this.#options.secret);
    if (!token) return null;
    const row = await this.#database
      .selectFrom("authSessions")
      .innerJoin("users", "users.id", "authSessions.userId")
      .leftJoin("personalRemoteSessions", "personalRemoteSessions.authSessionId", "authSessions.id")
      .leftJoin("personalRemoteAccess", (join) =>
        join.on("personalRemoteAccess.singletonKey", "=", "personal"),
      )
      .select([
        "authSessions.absoluteExpiresAt",
        "authSessions.createdAt",
        "authSessions.expiresAt",
        "authSessions.id",
        "authSessions.lastSeenAt",
        "users.disabledAt",
        "users.displayName",
        "users.email",
        "users.emailVerified",
        "users.id as userId",
        "users.image",
        "personalRemoteSessions.authSessionId as remoteSessionId",
        "personalRemoteSessions.delivery as remoteDelivery",
        "personalRemoteSessions.routeKind as remoteRouteKind",
        "personalRemoteSessions.routeGeneration as remoteRouteGeneration",
        "personalRemoteSessions.routeOrigin as remoteRouteOrigin",
        "personalRemoteSessions.accountGrantId as remoteAccountGrantId",
        "personalRemoteSessions.accountGrantConfirmedAt as remoteAccountGrantConfirmedAt",
        "personalRemoteAccess.mode as accessMode",
        "personalRemoteAccess.generation as accessGeneration",
        "personalRemoteAccess.routeOrigin as accessRouteOrigin",
      ])
      .where("authSessions.token", "=", token)
      .executeTakeFirst();
    return row ?? null;
  }

  /**
   * Single-query authentication of a Better Auth signed session token, preserving Better Auth's
   * HMAC signature, expiry cleanup, 24h sliding refresh, and 5m `lastSeenAt` semantics.
   */
  async #readSignedTokenSession(
    signedValue: string,
    sourceHeaders?: Headers,
  ): Promise<{
    readonly access: {
      readonly generation: string | number;
      readonly mode: string;
      readonly routeOrigin: string | null;
    } | null;
    readonly remote: {
      readonly delivery: PersonalRemoteSessionDelivery;
      readonly routeGeneration: string | number;
      readonly routeKind: string;
      readonly routeOrigin: string;
      readonly accountGrantId: string | null;
      readonly accountGrantConfirmedAt: Date | null;
    } | null;
    readonly session: AuthenticatedSession;
  } | null> {
    const row = await this.#findSignedTokenRow(signedValue);
    const now = new Date();
    if (!row || row.disabledAt || row.expiresAt <= now || row.absoluteExpiresAt <= now) {
      if (row) {
        await this.#database.deleteFrom("authSessions").where("id", "=", row.id).execute();
      }
      return null;
    }
    // Whether the session is a route's is decided by its remote row alone: a row missing any of
    // its route facts admits nothing, rather than passing for the Home's own session.
    let remote: {
      readonly delivery: PersonalRemoteSessionDelivery;
      readonly routeGeneration: string | number;
      readonly routeKind: string;
      readonly routeOrigin: string;
      readonly accountGrantId: string | null;
      readonly accountGrantConfirmedAt: Date | null;
    } | null = null;
    if (row.remoteSessionId !== null) {
      if (
        row.remoteDelivery === null ||
        row.remoteRouteKind === null ||
        row.remoteRouteGeneration === null ||
        row.remoteRouteOrigin === null
      )
        return null;
      remote = {
        delivery: row.remoteDelivery,
        routeGeneration: row.remoteRouteGeneration,
        routeKind: row.remoteRouteKind,
        routeOrigin: row.remoteRouteOrigin,
        accountGrantId: row.remoteAccountGrantId,
        accountGrantConfirmedAt: row.remoteAccountGrantConfirmedAt,
      };
    }
    let expiresAt = row.expiresAt;
    // Better Auth refreshes a sliding session once its remaining lifetime drops past updateAge (24h).
    // Delegate that once-per-day refresh to Better Auth so sliding expiry and `dont_remember` match exactly.
    if (sessionRenewalDue(expiresAt, now)) {
      const cookieName = this.#sessionCookieName();
      let refreshHeaders: Headers;
      if (sourceHeaders) {
        const existingCookie = sourceHeaders.get("cookie");
        if (readSignedCookieValue(existingCookie, cookieName) === signedValue) {
          refreshHeaders = sourceHeaders;
        } else {
          // Local HTTP Personal remote cookie carries `__Host-opensteer.session` while Better Auth
          // expects `opensteer.session`: keep all other request cookies (including `dont_remember`)
          // and map only the session cookie name.
          refreshHeaders = new Headers(sourceHeaders);
          const preserved = (existingCookie ?? "")
            .split(";")
            .map((part) => part.trim())
            .filter((part) => part.length > 0 && !part.startsWith(`${cookieName}=`));
          preserved.push(`${cookieName}=${encodeURIComponent(signedValue)}`);
          refreshHeaders.set("cookie", preserved.join("; "));
        }
      } else {
        refreshHeaders = new Headers({
          cookie: `${cookieName}=${encodeURIComponent(signedValue)}`,
        });
      }
      const refreshed = await this.#auth.api.getSession({ headers: refreshHeaders });
      if (!refreshed) return null;
      expiresAt = new Date(refreshed.session.expiresAt);
    }
    const session = await this.#admitSessionRow({ ...row, expiresAt }, now);
    const access =
      row.accessMode !== null && row.accessGeneration !== null
        ? {
            generation: row.accessGeneration,
            mode: row.accessMode,
            routeOrigin: row.accessRouteOrigin,
          }
        : null;
    return { access, remote, session };
  }

  /**
   * Single-pass cookie authentication for an HTTPS Home (where canonical and Personal remote
   * cookies share `__Host-opensteer.session`), classifying and validating the session in one query
   * without duplicating the lookup across the remote and canonical branches.
   */
  async authenticateCookieSession(
    headers: Headers,
    options: { readonly mutation?: boolean } = {},
  ): Promise<CookieSessionAuthentication | null> {
    const signedValue = readSignedCookieValue(headers.get("cookie"), this.#sessionCookieName());
    if (!signedValue) return null;
    const resolved = await this.#readSignedTokenSession(signedValue, headers);
    if (!resolved) return null;
    if (resolved.remote) {
      if (!resolved.access || !personalRemoteRouteIntact(resolved.remote, resolved.access)) {
        await this.#database
          .deleteFrom("authSessions")
          .where("id", "=", resolved.session.id)
          .execute();
        return null;
      }
      if (resolved.remote.delivery !== "cookie") return null;
      if (options.mutation && headers.get("origin") !== resolved.access.routeOrigin) return null;
      if (!(await this.#accountGrantHolds(resolved.session.id, resolved.remote))) return null;
      return { kind: "personal-remote-cookie", session: resolved.session };
    }
    return { kind: "browser-cookie", session: resolved.session };
  }

  async #authenticateSessionCookie(headers: Headers): Promise<AuthenticatedSession | null> {
    const raw = await this.#auth.api.getSession({ headers });
    if (!raw) return null;
    const sessionId = AuthSessionIdSchema.safeParse(raw.session.id);
    const userId = UserIdSchema.safeParse(raw.user.id);
    if (!sessionId.success || !userId.success) return null;
    const row = await this.#database
      .selectFrom("authSessions")
      .innerJoin("users", "users.id", "authSessions.userId")
      .select([
        "authSessions.absoluteExpiresAt",
        "authSessions.memberGeneration",
        "authSessions.createdAt",
        "authSessions.expiresAt",
        "authSessions.id",
        "authSessions.lastSeenAt",
        "users.disabledAt",
        "users.displayName",
        "users.email",
        "users.emailVerified",
        "users.id as userId",
        "users.image",
      ])
      .where("authSessions.id", "=", sessionId.data)
      .where("users.id", "=", userId.data)
      .executeTakeFirst();
    const now = new Date();
    if (!row || row.disabledAt || row.expiresAt <= now || row.absoluteExpiresAt <= now) {
      if (row) {
        await this.#database.deleteFrom("authSessions").where("id", "=", row.id).execute();
      }
      return null;
    }
    return this.#admitSessionRow(row, now);
  }

  /** Advances `lastSeenAt`, at most every five minutes, and describes a session just admitted. */
  async #admitSessionRow(
    row: {
      readonly absoluteExpiresAt: Date;
      readonly createdAt: Date;
      readonly displayName: string;
      readonly email: string;
      readonly emailVerified: boolean;
      readonly expiresAt: Date;
      readonly id: AuthSessionId;
      readonly image: string | null;
      readonly lastSeenAt: Date;
      readonly userId: UserId;
    },
    now: Date,
  ): Promise<AuthenticatedSession> {
    if (now.getTime() - row.lastSeenAt.getTime() >= 5 * 60 * 1_000) {
      await this.#database
        .updateTable("authSessions")
        .set({ lastSeenAt: now })
        .where("id", "=", row.id)
        .where("lastSeenAt", "=", row.lastSeenAt)
        .execute();
    }
    return AuthenticatedSessionSchema.parse({
      absoluteExpiresAt: row.absoluteExpiresAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      id: row.id,
      user: {
        disabledAt: null,
        displayName: row.displayName,
        email: row.email,
        emailVerified: row.emailVerified,
        id: row.userId,
        image: row.image,
      },
    });
  }

  /**
   * Trusted-proof boundary used only after the Personal Host atomically
   * consumes an Account session grant. Session lifetime,
   * cookie signing, owner lookup, and the route-generation fence remain owned
   * by Identity rather than being recreated by a Host route handler.
   */
  async issuePersonalRemoteSession(
    transaction: Transaction<DatabaseSchema>,
    input: {
      /** On a managed Home, every exchange names the sign-in used for its cloud browser. */
      readonly cloudBrowserGrantId?: string;
      readonly delivery: PersonalRemoteSessionDelivery;
      readonly now: Date;
      readonly routeGeneration: number | string;
      readonly routeKind: "connect" | "private";
      readonly routeOrigin: string;
      /**
       * A browser's Account grant (its `jti`): the Home ends this session once the Account says
       * the sign-in behind that grant ended. An app's session carries none.
       */
      readonly accountGrantId?: string;
      /** When the person last signed in to the Account, as its grant said. */
      readonly signedInAt?: Date;
      /** The exchanging client's own header, so the device list can name it. */
      readonly userAgent: string | null;
    },
  ): Promise<TokenFreeAuthResponse<IssuedPersonalRemoteSession>> {
    // A Mac's Home (its machine owner, on loopback) and a Cloud Computer's (its managed owner)
    // sign apps in the same way: the Account's grant, exchanged at the Connect route.
    if (
      !(this.#options.localMachineOwner && this.#options.exposure === "loopback") &&
      !this.#options.managedOwner
    ) {
      throw new OpensteerError({
        code: "not_found",
        message: "This isn’t available on this Opensteer",
      });
    }
    const owner = await transaction
      .selectFrom("users")
      .selectAll()
      .where("disabledAt", "is", null)
      .where("disabledAt", "is", null)
      .forShare()
      .executeTakeFirst();
    if (!owner) {
      throw new OpensteerError({ code: "conflict", message: "Personal owner is unavailable" });
    }
    const now = new Date(input.now);
    const id = createId("authSession");
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(now.getTime() + idleSessionSeconds * 1_000);
    const absoluteExpiresAt = new Date(now.getTime() + absoluteSessionMilliseconds);
    await transaction
      .insertInto("authSessions")
      .values({
        absoluteExpiresAt,
        createdAt: now,
        deviceLabel: describeSessionDevice(input.userAgent).label,
        expiresAt,
        id,
        ipAddress: null,
        lastSeenAt: now,
        token,
        updatedAt: now,
        userAgent: input.userAgent,
        userId: owner.id,
        ...(this.#options.managedOwner && input.cloudBrowserGrantId
          ? { grantId: input.cloudBrowserGrantId }
          : {}),
        ...(input.signedInAt ? { signedInAt: input.signedInAt } : {}),
      })
      .executeTakeFirstOrThrow();
    await transaction
      .insertInto("personalRemoteSessions")
      .values({
        authSessionId: id,
        createdAt: now,
        delivery: input.delivery,
        routeGeneration: input.routeGeneration,
        routeKind: input.routeKind,
        routeOrigin: input.routeOrigin,
        // The Account vouched for the grant just now, as it signed it.
        ...(input.accountGrantId
          ? { accountGrantId: input.accountGrantId, accountGrantConfirmedAt: now }
          : {}),
      })
      .executeTakeFirstOrThrow();
    const session = AuthenticatedSessionSchema.parse({
      absoluteExpiresAt: absoluteExpiresAt.toISOString(),
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      id,
      user: {
        disabledAt: null,
        displayName: owner.displayName,
        email: owner.email,
        emailVerified: owner.emailVerified,
        id: owner.id,
        image: owner.image,
      },
    });
    const credential = `${token}.${createHmac("sha256", this.#options.secret).update(token).digest("base64")}`;
    const responseHeaders = new Headers();
    responseHeaders.set("cache-control", "no-store");
    if (input.delivery === "cookie") {
      writeCookies(
        responseHeaders,
        sessionCookie(personalRemoteCookieName, credential, absoluteSessionMilliseconds),
      );
      return { data: { delivery: "cookie", session }, headers: responseHeaders, status: 200 };
    }
    // A native client has no cookie jar the Host can write to, so the same
    // signed pair travels in the body and comes back in an Authorization
    // header. Nothing about the session's authority changes with it.
    return {
      data: {
        credential: {
          absoluteExpiresAt: absoluteExpiresAt.toISOString(),
          expiresAt: expiresAt.toISOString(),
          token: credential,
        },
        delivery: "header",
        session,
      },
      headers: responseHeaders,
      status: 200,
    };
  }

  /** Authenticate only a current, generation-fenced Personal HTTPS cookie. */
  /** The name the Home's own session cookie goes by, which the session lookup reads. */
  #sessionCookieName(): string {
    return this.#options.publicOrigin.protocol === "https:"
      ? personalRemoteCookieName
      : localSessionCookieName;
  }

  async authenticatePersonalRemoteSession(
    headers: Headers,
    options: { readonly mutation?: boolean } = {},
  ): Promise<AuthenticatedSession | null> {
    const signedValue = readSignedCookieValue(headers.get("cookie"), personalRemoteCookieName);
    if (!signedValue) return null;
    return this.#authenticatePersonalRemoteToken(signedValue, headers, {
      delivery: "cookie",
      // An ambient cookie is attached by the user agent whatever caused the
      // request, so a mutation still has to prove it came from the signed
      // route itself.
      ...(options.mutation ? { requiredOrigin: headers.get("origin") } : {}),
    });
  }

  /**
   * Authenticate a header-delivered Personal remote session. There is no
   * ambient credential to forge a request with, so — exactly as the `mutation`
   * scope already treats a Bearer caller — no Origin is demanded; every other
   * user, expiry, delivery and route fence is the cookie arm's.
   */
  async authenticatePersonalRemoteCredential(
    credential: string,
  ): Promise<AuthenticatedSession | null> {
    if (!PersonalRemoteSessionCredentialSchema.safeParse(credential).success) return null;
    // Only the credential: nothing else the request carried — another
    // Deployment's cookie above all — may reach the session lookup.
    return this.#authenticatePersonalRemoteToken(credential, undefined, { delivery: "header" });
  }

  /**
   * Whether the sign-in these headers carry stands (`SessionStandingSchema`). The computer Opensteer
   * ran on before signed it with a key of its own, so it admits nothing here; its record came along,
   * and is gone once the person signed that device out. One that stands from before is about to give
   * way to a new sign-in, which the account still has to grant: it ends shortly.
   */
  async signInStands(headers: Headers): Promise<boolean> {
    const cookie = readSignedCookieValue(headers.get("cookie"), personalRemoteCookieName);
    const [scheme, given] = headers.get("authorization")?.split(" ") ?? [];
    const { data: credential } = PersonalRemoteSessionCredentialSchema.safeParse(
      cookie ?? (scheme === personalRemoteAuthorizationScheme ? given : undefined),
    );
    if (!credential) return false;
    if (verifySignedSessionToken(credential, this.#options.secret))
      return (
        (cookie
          ? await this.authenticatePersonalRemoteSession(headers)
          : await this.authenticatePersonalRemoteCredential(credential)) !== null
      );
    const now = new Date();
    const ended = await this.#database
      .updateTable("authSessions")
      .set({
        expiresAt: sql<Date>`least(expires_at, ${new Date(now.getTime() + givingWayMilliseconds)})`,
      })
      .where("token", "=", credential.slice(0, credential.indexOf(".")))
      .where("expiresAt", ">", now)
      .where("absoluteExpiresAt", ">", now)
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom("personalRemoteSessions")
            .select("authSessionId")
            .whereRef("personalRemoteSessions.authSessionId", "=", "authSessions.id")
            .where("personalRemoteSessions.delivery", "=", cookie ? "cookie" : "header")
            .where(comesBackByItself),
        ),
      )
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom("users")
            .select("users.id")
            .whereRef("users.id", "=", "authSessions.userId")
            .where("users.disabledAt", "is", null),
        ),
      )
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom("deploymentPredecessors")
            .select("deploymentPredecessors.hostInstanceId")
            .whereRef("deploymentPredecessors.supersededAt", ">", "authSessions.createdAt"),
        ),
      )
      .executeTakeFirst();
    return ended.numUpdatedRows > 0n;
  }

  async #authenticatePersonalRemoteToken(
    signedValue: string,
    sourceHeaders: Headers | undefined,
    fence: {
      readonly delivery: PersonalRemoteSessionDelivery;
      readonly requiredOrigin?: string | null;
    },
  ): Promise<AuthenticatedSession | null> {
    const resolved = await this.#readSignedTokenSession(signedValue, sourceHeaders);
    if (!resolved) return null;
    // Route facts only. A session whose signed route is gone or has rotated is
    // dead for good, so it is deleted here rather than left to be retried.
    // A session that was never the route's is simply not this credential: an HTTPS Home's own
    // session cookie carries the same `__Host-` name, and it stays the Home's.
    if (!resolved.remote) return null;
    if (!resolved.access || !personalRemoteRouteIntact(resolved.remote, resolved.access)) {
      await this.#database
        .deleteFrom("authSessions")
        .where("id", "=", resolved.session.id)
        .execute();
      return null;
    }
    // Presentation, not the fence: a credential minted for one family says
    // nothing about the route when it turns up in the other, and an Origin a
    // request did not send is a refusal rather than a reason to end a session
    // the legitimate client still holds.
    if (resolved.remote.delivery !== fence.delivery) return null;
    if (
      fence.requiredOrigin !== undefined &&
      fence.requiredOrigin !== resolved.access.routeOrigin
    ) {
      return null;
    }
    if (!(await this.#accountGrantHolds(resolved.session.id, resolved.remote))) return null;
    return resolved.session;
  }

  async requireSession(headers: Headers) {
    const session = await this.authenticate(headers);
    if (!session) {
      throw new OpensteerError({ code: "unauthorized", message: "Authentication required" });
    }
    return session;
  }

  async userSessionProfile(userId: UserId): Promise<AuthenticatedSession["user"]> {
    const row = await this.#database
      .selectFrom("users")
      .selectAll()
      .where("id", "=", UserIdSchema.parse(userId))
      .executeTakeFirst();
    if (!row || row.disabledAt) {
      throw new OpensteerError({ code: "unauthorized", message: "Authentication required" });
    }
    return AuthenticatedSessionSchema.shape.user.parse({
      disabledAt: null,
      displayName: row.displayName,
      email: row.email,
      emailVerified: row.emailVerified,
      id: row.id,
      image: row.image,
    });
  }

  /**
   * Records an administrator's explicit approval and returns the raw
   * proof credential once, pinned to the Account identity the administrator
   * selected. The control plane will independently compare that identity with
   * its authenticated Account session.
   */
  async issueAccountAdoptionProof(
    session: AuthenticatedSession,
    requestedAccount: AccountAdoptionAccount,
  ): Promise<IssuedAccountAdoptionProof> {
    const account = parseAccountAdoptionAccount(requestedAccount);
    const proofId = `hap_${globalThis.crypto.randomUUID()}`;
    const proofCredential = `oap_${randomBytes(32).toString("base64url")}`;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + accountAdoptionProofLifetimeMilliseconds);
    const deployment = await this.#database.transaction().execute(async (transaction) => {
      await sqlAdvisoryLock(transaction, "account-adoption-proof-issuance");
      const authority = await activeDeploymentAuthority(
        transaction,
        true,
        requiredHostKeyFingerprint(this.#options.hostKeyFingerprint),
      );
      await requireLiveAdministratorSession(transaction, session, now);

      await transaction
        .deleteFrom("hostAccountAdoptionProofs")
        .where("consumedAt", "is", null)
        .where((expression) =>
          expression.or([
            expression("expiresAt", "<=", now),
            expression("authorizedByUserId", "=", session.user.id),
          ]),
        )
        .execute();
      const pending = await transaction
        .selectFrom("hostAccountAdoptionProofs")
        .select((expression) => expression.fn.countAll<string>().as("count"))
        .where("consumedAt", "is", null)
        .where("expiresAt", ">", now)
        .executeTakeFirstOrThrow();
      if (Number(pending.count) >= maxPendingAccountAdoptionProofs) {
        throw new OpensteerError({
          code: "timeout",
          message: "Too many pending Account attachment attempts; try again shortly",
          retryable: true,
        });
      }

      await transaction
        .insertInto("hostAccountAdoptionProofs")
        .values({
          authorizedBySessionId: session.id,
          authorizedByUserId: session.user.id,
          canonicalOrigin: authority.canonicalOrigin,
          completedAt: null,
          consumedAt: null,
          credentialHash: digestSecret(proofCredential),
          deploymentId: authority.deploymentId,
          expectedIssuer: account.issuer,
          expectedSubject: account.subject,
          expiresAt,
          hostInstanceId: authority.hostInstanceId,
          hostKeyFingerprint: authority.hostKeyFingerprint,
          id: proofId,
        })
        .executeTakeFirstOrThrow();
      await transaction
        .insertInto("securityAudit")
        .values({
          action: "instance.account-adoption-proof-issued",
          actorSessionId: session.id,
          actorUserId: session.user.id,
          id: createId("securityAudit"),
          metadata: sqlJson({
            deploymentId: authority.deploymentId,
            hostInstanceId: authority.hostInstanceId,
            hostKeyFingerprint: authority.hostKeyFingerprint,
          }),
          requestId: null,
          targetId: proofId,
          targetType: "account-adoption-proof",
        })
        .executeTakeFirstOrThrow();
      return authority;
    });
    return { account, deployment, expiresAt, proofCredential, proofId };
  }

  /**
   * One public, credential-authenticated operation used by the control plane.
   * It proves local administrator approval but does not attach an Account or
   * grant a Host session.
   */
  async consumeAccountAdoptionProof(input: {
    readonly expectedAccount: AccountAdoptionAccount;
    readonly expectedDeployment: AccountAdoptionAuthority;
    readonly proofCredential: string;
    readonly proofId: string;
  }): Promise<ConsumedAccountAdoptionProof> {
    const proofId = parseAccountAdoptionProofId(input.proofId);
    const proofCredential = parseAccountAdoptionCredential(input.proofCredential);
    const expectedAccount = parseAccountAdoptionAccount(input.expectedAccount);
    const expectedDeployment = parseAccountAdoptionAuthority(input.expectedDeployment);
    const now = new Date();
    return this.#database.transaction().execute(async (transaction) => {
      await sqlAdvisoryLock(transaction, `account-adoption-proof:${proofId}`);
      // Every authority-changing operation locks the Deployment row first.
      // Keep that order here as well so a transfer and proof consumption
      // serialize without an inverted row-lock dependency.
      const liveDeployment = await activeDeploymentAuthority(
        transaction,
        true,
        requiredHostKeyFingerprint(this.#options.hostKeyFingerprint),
      );
      if (!sameAccountAdoptionAuthority(liveDeployment, expectedDeployment)) {
        throw invalidAccountAdoptionProof();
      }
      const observed = await transaction
        .selectFrom("hostAccountAdoptionProofs")
        .select(["authorizedByUserId", "authorizedBySessionId"])
        .where("id", "=", proofId)
        .executeTakeFirst();
      if (!observed) throw invalidAccountAdoptionProof();
      await transaction
        .selectFrom("users")
        .select("id")
        .where("id", "=", observed.authorizedByUserId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      await transaction
        .selectFrom("authSessions")
        .select("id")
        .where("id", "=", observed.authorizedBySessionId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      const proof = await transaction
        .selectFrom("hostAccountAdoptionProofs")
        .selectAll()
        .where("id", "=", proofId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (
        !proof ||
        proof.completedAt ||
        proof.expectedIssuer !== expectedAccount.issuer ||
        proof.expectedSubject !== expectedAccount.subject ||
        !equalSecretDigests(proof.credentialHash, digestSecret(proofCredential))
      ) {
        throw invalidAccountAdoptionProof();
      }
      const proofDeployment = accountAdoptionAuthorityFromRow(proof);
      if (!sameAccountAdoptionAuthority(proofDeployment, expectedDeployment)) {
        throw invalidAccountAdoptionProof();
      }
      // A consume request may have succeeded even though its response never
      // reached the control plane. Return the original receipt only for the
      // exact credential, Account, and authority tuple. Any changed member is
      // rejected above, and completion remains one-use.
      if (proof.consumedAt) {
        return {
          account: expectedAccount,
          authorizedBy: {
            sessionId: proof.authorizedBySessionId,
            userId: proof.authorizedByUserId,
          },
          consumedAt: proof.consumedAt,
          deployment: proofDeployment,
          proofId,
        };
      }
      if (proof.expiresAt <= now) throw invalidAccountAdoptionProof();
      await requireLiveAdministratorSession(
        transaction,
        {
          id: proof.authorizedBySessionId,
          user: { id: proof.authorizedByUserId },
        },
        now,
      );

      const consumed = await transaction
        .updateTable("hostAccountAdoptionProofs")
        .set({
          consumedAt: now,
          expectedIssuer: expectedAccount.issuer,
          expectedSubject: expectedAccount.subject,
        })
        .where("id", "=", proofId)
        .where("consumedAt", "is", null)
        .executeTakeFirst();
      if (consumed.numUpdatedRows !== 1n) throw invalidAccountAdoptionProof();
      await transaction
        .insertInto("securityAudit")
        .values({
          action: "instance.account-adoption-proof-consumed",
          actorSessionId: proof.authorizedBySessionId,
          actorUserId: proof.authorizedByUserId,
          id: createId("securityAudit"),
          metadata: sqlJson({
            deploymentId: liveDeployment.deploymentId,
            issuer: expectedAccount.issuer,
          }),
          requestId: null,
          targetId: proofId,
          targetType: "account-adoption-proof",
        })
        .executeTakeFirstOrThrow();
      return {
        account: expectedAccount,
        authorizedBy: {
          sessionId: proof.authorizedBySessionId,
          userId: proof.authorizedByUserId,
        },
        consumedAt: now,
        deployment: liveDeployment,
        proofId,
      };
    });
  }

  async signInPassword(
    credentials: PasswordCredentials,
    headers: Headers,
    oauthQuery?: string,
  ): Promise<
    TokenFreeAuthResponse<{
      readonly redirectUrl: string | null;
      readonly session: AuthenticatedSession;
    }>
  > {
    if (!this.#options.localPasswordEnabled) {
      throw new OpensteerError({ code: "not_found", message: "Password login is disabled" });
    }
    return this.#signInPassword(credentials, headers, { oauthQuery, recordSignIn: true });
  }

  /** Record the sign-in time only when the person typed their password. */
  async #signInPassword(
    credentials: PasswordCredentials,
    headers: Headers,
    options: { readonly oauthQuery?: string | undefined; readonly recordSignIn: boolean },
  ): Promise<
    TokenFreeAuthResponse<{
      readonly redirectUrl: string | null;
      readonly session: AuthenticatedSession;
    }>
  > {
    const { oauthQuery } = options;
    const response = await this.#handleAuth(
      new Request(new URL(`${internalAuthPath}/sign-in/email`, this.#options.publicOrigin), {
        body: JSON.stringify({
          email: normalizeIdentityEmail(credentials.email),
          ...(oauthQuery ? { oauth_query: oauthQuery } : {}),
          password: credentials.password,
          rememberMe: true,
        }),
        headers: forwardedAuthHeaders(headers, true),
        method: "POST",
      }),
    );
    if (response.status === 429) {
      throw new OpensteerError({
        code: "timeout",
        message: "Too many sign-in attempts; try again later",
        retryable: true,
      });
    }
    if (!response.ok) {
      throw new OpensteerError({
        code: "unauthorized",
        message: "Email or password is incorrect",
      });
    }
    const session = await authenticateFromResponseCookie(this, headers, response.headers);
    if (options.recordSignIn)
      await this.#database
        .updateTable("authSessions")
        .set({ signedInAt: new Date() })
        .where("id", "=", session.id)
        .execute();
    const redirectUrl = oauthQuery
      ? await oauthRedirectUrl(response.clone(), this.#options.publicOrigin)
      : null;
    return { data: { redirectUrl, session }, headers: response.headers, status: response.status };
  }

  async resetPasswordWithOperatorRecovery(
    tokenValue: string,
    passwordValue: string,
  ): Promise<void> {
    if (!this.#options.localPasswordEnabled) {
      throw new OpensteerError({ code: "not_found", message: "Password login is disabled" });
    }
    const token = LocalPasswordRecoveryTokenSchema.parse(tokenValue);
    const newPassword = IdentityPasswordSchema.parse(passwordValue);
    const passwordHash = await (await this.#auth.$context).password.hash(newPassword);
    const now = new Date();
    // Better Auth's reset deletes every session in one unordered statement
    // inside its own transaction, so the Host consumes its own capability here
    // and fences the sessions in id order first.
    const { recovery, sessions } = await this.#database
      .transaction()
      .execute(async (transaction) => {
        const verification = await transaction
          .deleteFrom("authVerifications")
          .where("identifier", "=", `reset-password:${token}`)
          .where("expiresAt", ">", now)
          .returning("value")
          .executeTakeFirst();
        const userId = UserIdSchema.safeParse(verification?.value);
        const recovery = userId.success
          ? await transaction
              .selectFrom("users")
              .select(["id as userId", "disabledAt"])
              .where("id", "=", userId.data)
              .forNoKeyUpdate()
              .executeTakeFirst()
          : undefined;
        if (!recovery || recovery.disabledAt !== null) {
          throw invalidOperatorRecoveryLink();
        }
        const sessions = await transaction
          .selectFrom("authSessions")
          .select("id")
          .where("userId", "=", recovery.userId)
          .orderBy("id", "asc")
          // FOR UPDATE: fence the exact ordered deletion set.
          .forUpdate()
          .execute();
        await transaction
          .deleteFrom("authSessions")
          .where("userId", "=", recovery.userId)
          .execute();
        const updated = await transaction
          .updateTable("authAccounts")
          .set({ password: passwordHash, updatedAt: now })
          .where("userId", "=", recovery.userId)
          .where("providerId", "=", "credential")
          .executeTakeFirst();
        if (updated.numUpdatedRows !== 1n) throw invalidOperatorRecoveryLink();
        return { recovery, sessions };
      });
    for (const session of sessions) this.#options.onSessionEnded?.(session.id);

    await this.#database
      .insertInto("securityAudit")
      .values({
        action: "auth.password-reset-by-local-operator",
        actorSessionId: null,
        actorUserId: null,
        id: createId("securityAudit"),
        metadata: sqlJson({ revokedSessionCount: sessions.length }),
        requestId: null,
        targetId: recovery.userId,
        targetType: "user",
      })
      .executeTakeFirstOrThrow();
  }

  async signUpPassword(
    input: PasswordSignup,
    headers: Headers,
  ): Promise<TokenFreeAuthResponse<{ readonly session: AuthenticatedSession }>> {
    // A Home has one owner and admits nobody else by sign-up: its owner is created
    // only by the claim below. Open sign-up exists for development identities alone.
    if (!this.#options.localPasswordEnabled || this.#options.signupPolicy !== "open") {
      throw new OpensteerError({ code: "not_found", message: "Password signup is disabled" });
    }
    return this.#signUpPassword(input, headers);
  }

  async #signUpPassword(
    input: PasswordSignup,
    headers: Headers,
  ): Promise<TokenFreeAuthResponse<{ readonly session: AuthenticatedSession }>> {
    if (!IdentityPasswordSchema.safeParse(input.password).success) {
      throw new OpensteerError({
        code: "bad_request",
        message: `Password must contain between ${identityPasswordMinLength} and ${identityPasswordMaxLength} characters`,
      });
    }
    const email = normalizeIdentityEmail(input.email);
    const displayName = personNameFromSignIn(input.displayName, email);
    const response = await this.#handleAuth(
      new Request(new URL(`${internalAuthPath}/sign-up/email`, this.#options.publicOrigin), {
        body: JSON.stringify({ email, name: displayName, password: input.password }),
        headers: forwardedAuthHeaders(headers, true),
        method: "POST",
      }),
    );
    await assertSuccessfulBetterAuthResponse(response);
    const session = await authenticateFromResponseCookie(this, headers, response.headers);
    return { data: { session }, headers: response.headers, status: response.status };
  }

  /**
   * Claims an unclaimed Host in one call: establish the owner's identity and
   * promote them to administrator, holding a valid setup admission throughout.
   *
   * This is deliberately one operation rather than the sign-up and promote pair
   * a caller could chain. Chaining leaves a window in which the user row exists
   * but the Host is still unclaimed, and the only route out of that window is
   * the setup screen, which cannot sign an existing user in. Collapsing the two
   * removes the window instead of recovering from it.
   */
  async claimInitialOwner(
    credentials: PasswordCredentials,
    headers: Headers,
  ): Promise<TokenFreeAuthResponse<{ readonly session: AuthenticatedSession }>> {
    if (this.#options.managedOwner) throw managedOwnerSetupRefused();
    if (!this.#options.localPasswordEnabled) {
      throw new OpensteerError({ code: "not_found", message: "Password setup is disabled" });
    }
    return this.#claimInitialOwner(credentials, headers, true);
  }

  #serializeOwnerSetup<Value>(step: () => Promise<Value>): Promise<Value> {
    const result = this.#ownerSetup.then(step, step);
    this.#ownerSetup = result.catch(() => undefined);
    return result;
  }

  #claimInitialOwner(
    credentials: PasswordSignup,
    headers: Headers,
    recordSignIn: boolean,
  ): Promise<TokenFreeAuthResponse<{ readonly session: AuthenticatedSession }>> {
    return this.#serializeOwnerSetup(() =>
      this.#claimInitialOwnerNow(credentials, headers, recordSignIn),
    );
  }

  /**
   * Creates the owner, their password credential and spends both setup proofs
   * (the enrollment and this browser's admission) in one transaction, and only
   * then signs them in. A crash or refusal leaves either nothing or a finished
   * claim; one admission can never yield a second user.
   */
  async #claimInitialOwnerNow(
    credentials: PasswordSignup,
    headers: Headers,
    recordSignIn: boolean,
  ): Promise<TokenFreeAuthResponse<{ readonly session: AuthenticatedSession }>> {
    const admission = await this.#admissionFromHeaders(headers);
    if (!admission || admission.purpose !== "setup") {
      throw new OpensteerError({ code: "forbidden", message: "Setup admission required" });
    }
    if (!IdentityPasswordSchema.safeParse(credentials.password).success) {
      throw new OpensteerError({
        code: "bad_request",
        message: `Password must contain between ${identityPasswordMinLength} and ${identityPasswordMaxLength} characters`,
      });
    }
    const email = normalizeIdentityEmail(credentials.email);
    const passwords = (await this.#auth.$context).password;
    const passwordHash = await passwords.hash(credentials.password);
    await this.#database.transaction().execute(async (transaction) => {
      await sqlAdvisoryLock(transaction, "initial-owner-setup");
      const now = new Date();
      const held = await transaction
        .selectFrom("authAdmissions")
        .select(["consumedBy", "expiresAt"])
        .where("id", "=", admission.id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      const enrollment = await transaction
        .selectFrom("ownerEnrollments")
        .selectAll()
        .where("id", "=", admission.subjectSelector)
        .where("kind", "=", "initial")
        .forNoKeyUpdate()
        .executeTakeFirst();
      const owner = await transaction
        .selectFrom("users")
        .select(["email", "id"])
        .where("disabledAt", "is", null)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (owner) {
        // The owner's own retry: their claim committed and only the answer was lost.
        if (owner.email === email && enrollment?.consumedBy === owner.id) return;
        // An owner an interrupted claim of an earlier release created: finished
        // only by the person who knows that owner's password.
        const credential =
          owner.email === email && enrollment && !enrollment.consumedAt
            ? await transaction
                .selectFrom("authAccounts")
                .select("password")
                .where("userId", "=", owner.id)
                .where("providerId", "=", "credential")
                .executeTakeFirst()
            : undefined;
        if (
          !credential?.password ||
          !held ||
          held.consumedBy ||
          held.expiresAt <= now ||
          enrollment!.expiresAt <= now ||
          !(await passwords.verify({ hash: credential.password, password: credentials.password }))
        )
          throw new OpensteerError({ code: "conflict", message: "Setup is already complete" });
        await this.#spendSetupProofs(transaction, enrollment!.id, admission.id, owner.id, now);
        return;
      }
      if (
        !enrollment ||
        enrollment.consumedAt ||
        enrollment.expiresAt <= now ||
        !held ||
        held.consumedBy ||
        held.expiresAt <= now
      )
        throw new OpensteerError({ code: "forbidden", message: "Setup enrollment is invalid" });
      const userId = createId("user");
      await transaction
        .insertInto("users")
        .values({
          createdAt: now,
          disabledAt: null,
          displayName: personNameFromSignIn(credentials.displayName, email),
          email,
          emailVerified: false,
          id: userId,
          image: null,
          updatedAt: now,
        })
        .executeTakeFirstOrThrow();
      await transaction
        .insertInto("authAccounts")
        .values({
          accountId: userId,
          createdAt: now,
          id: createId("authAccount"),
          password: passwordHash,
          providerId: "credential",
          updatedAt: now,
          userId,
        })
        .executeTakeFirstOrThrow();
      await this.#spendSetupProofs(transaction, enrollment.id, admission.id, userId, now);
    });

    const authenticated = await this.#signInPassword(
      { email, password: credentials.password },
      headers,
      { recordSignIn },
    );
    const merged = new Headers();
    for (const cookie of authenticated.headers.getSetCookie()) writeCookies(merged, cookie);
    for (const cookie of clearAdmissionCookie(this.#options.publicOrigin).getSetCookie())
      writeCookies(merged, cookie);
    return { data: { session: authenticated.data.session }, headers: merged, status: 200 };
  }

  async #spendSetupProofs(
    transaction: Transaction<DatabaseSchema>,
    enrollmentId: string,
    admissionId: AuthAdmissionId,
    owner: UserId,
    now: Date,
  ): Promise<void> {
    await transaction
      .updateTable("ownerEnrollments")
      .set({ consumedAt: now, consumedBy: owner })
      .where("id", "=", enrollmentId)
      .where("consumedAt", "is", null)
      .executeTakeFirstOrThrow();
    const admitted = await transaction
      .updateTable("authAdmissions")
      .set({ consumedAt: now, consumedBy: owner })
      .where("id", "=", admissionId)
      .where("consumedAt", "is", null)
      .executeTakeFirst();
    if (admitted.numUpdatedRows !== 1n)
      throw new OpensteerError({ code: "conflict", message: "Admission was already consumed" });
    await transaction
      .insertInto("securityAudit")
      .values({
        action: "instance.initial-owner-claimed",
        actorSessionId: null,
        actorUserId: owner,
        id: createId("securityAudit"),
        metadata: sqlJson({}),
        requestId: null,
        targetId: owner,
        targetType: "user",
      })
      .executeTakeFirstOrThrow();
  }

  /**
   * Establishes the Desktop's Host-local owner session without asking the
   * person to create an Opensteer password. This is deliberately available
   * only when the composition root selected the loopback machine-owner mode.
   * Repeated calls sign the same durable owner back in; they never create a
   * second user or replace the owner. The proof is this computer's start token
   * alone, never a password: a Home that moved here has its owner from the
   * computer before, with whatever password and email they had there, and
   * keeps both.
   */
  async claimLocalMachineOwner(
    enrollmentToken: string,
    headers: Headers = new Headers(),
  ): Promise<TokenFreeAuthResponse<{ readonly session: AuthenticatedSession }>> {
    const owner = this.#options.localMachineOwner;
    if (!owner || this.#options.exposure !== "loopback") {
      throw new OpensteerError({ code: "not_found", message: "Local owner setup is unavailable" });
    }
    const configuredDigest = this.#options.initialOwnerEnrollment?.tokenDigest;
    if (!configuredDigest || !equalSecretDigests(configuredDigest, digestSecret(enrollmentToken))) {
      throw new OpensteerError({ code: "forbidden", message: "Local owner proof is invalid" });
    }
    // The Home's owner is its first user, as everywhere (`personalDeploymentOwner`).
    const established = await this.#database
      .selectFrom("users")
      .select(["disabledAt", "id"])
      .orderBy("createdAt", "asc")
      .orderBy("id", "asc")
      .executeTakeFirst();
    if (established) {
      if (established.disabledAt)
        throw new OpensteerError({ code: "conflict", message: "This Home's owner is disabled" });
      // Every Host start claims again; the session the caller already holds is
      // kept, so restarts don't leave a trail of "Opensteer app" sessions. Its
      // cookie is handed back too: one an older Home gave could end before it.
      const name = this.#sessionCookieName();
      const credential = readSignedCookieValue(headers.get("cookie"), name);
      const held = await this.#authenticateSessionCookie(headers);
      const left = held ? Date.parse(held.absoluteExpiresAt) - Date.now() : 0;
      if (
        credential &&
        held?.user.id === established.id &&
        left > absoluteSessionMilliseconds / 2
      ) {
        const kept = new Headers();
        writeCookies(kept, sessionCookie(name, credential, left));
        return { data: { session: held }, headers: kept, status: 200 };
      }
      return this.#signInLocalMachineOwner(established.id, headers);
    }

    const email = normalizeIdentityEmail(owner.email);
    const password = createHmac("sha256", this.#options.secret)
      .update("opensteer-local-machine-owner-password-v1")
      .digest("base64url");
    const admission = await this.exchangeInitialOwnerEnrollment(enrollmentToken, headers);
    const admittedHeaders = headersWithResponseCookies(headers, admission.headers);
    const claimed = await this.#claimInitialOwner(
      { displayName: owner.displayName, email, password },
      admittedHeaders,
      false,
    );
    return claimed;
  }

  async #signInLocalMachineOwner(
    userId: UserId,
    headers: Headers,
  ): Promise<TokenFreeAuthResponse<{ readonly session: AuthenticatedSession }>> {
    const forwarded = forwardedAuthHeaders(headers, true);
    const response = this.#withLastingSession(
      await this.#auth.api.signInLocalMachineOwner({
        asResponse: true,
        body: { userId },
        headers: forwarded,
        request: new Request(this.#options.publicOrigin, { headers: forwarded }),
      }),
    );
    if (!response.ok)
      throw new OpensteerError({ code: "internal", message: "Local owner sign-in failed" });
    return {
      data: { session: await authenticateFromResponseCookie(this, headers, response.headers) },
      headers: response.headers,
      status: response.status,
    };
  }

  /**
   * Claims a managed Home for the Account subject a verified, Account-signed
   * assertion names. The caller has already checked every binding of that
   * assertion; this owns the setup code, the one owner and the receipt.
   *
   * Exactly one claim commits: the owner, its Account sign-in link, the spent
   * setup code, whatever `commit` adds (the Account link) and the receipt in
   * one transaction. The same claim again (same code, subject and `claimKey`)
   * answers the first receipt; anything else against an owned Home is refused.
   */
  claimManagedOwner<Receipt>(input: {
    readonly setupCode: string;
    readonly subject: string;
    readonly issuer: string;
    readonly cloudComputerId: string;
    readonly owner: {
      readonly email: string;
      readonly displayName: string;
      readonly emailVerified: boolean;
    };
    readonly claimKey: string;
    readonly receipt: Receipt;
    readonly commit: (transaction: Transaction<DatabaseSchema>, existing: boolean) => Promise<void>;
  }): Promise<{ readonly receipt: Receipt; readonly replayed: boolean }> {
    const managed = this.#options.managedOwner;
    if (!managed)
      return Promise.reject(
        new OpensteerError({
          code: "not_found",
          message: "This Home is claimed with its setup link, not by an Opensteer Account",
        }),
      );
    const provider = this.#options.oidcProviders.find(
      (candidate) => candidate.providerId === managed.providerId,
    )!;
    return this.#serializeOwnerSetup(async () => {
      await this.#ensureInitialOwnerEnrollment();
      const tokenHash = digestSecret(input.setupCode.trim());
      return this.#database.transaction().execute(async (transaction) => {
        await sqlAdvisoryLock(transaction, "initial-owner-setup");
        const enrollment = await transaction
          .selectFrom("ownerEnrollments")
          .selectAll()
          .where("kind", "=", "initial")
          .where("tokenHash", "=", tokenHash)
          .forNoKeyUpdate()
          .executeTakeFirst();
        const link = await transaction
          .selectFrom("personalRemoteAccountLink")
          .select("singletonKey")
          .where("singletonKey", "=", "opensteer-account")
          .where("challengeId", "=", input.cloudComputerId)
          .where("issuer", "=", input.issuer)
          .where("subject", "=", input.subject)
          .where("state", "=", "active")
          .forNoKeyUpdate()
          .executeTakeFirst();
        const existing = await transaction
          .selectFrom("users")
          .select("id")
          .where("disabledAt", "is", null)
          .forNoKeyUpdate()
          .executeTakeFirst();
        if (existing) {
          const account = await transaction
            .selectFrom("authAccounts")
            .select("userId")
            .where("userId", "=", existing.id)
            .where("providerId", "=", oidcIdentityProviderId(provider))
            .where("accountId", "=", input.subject)
            .executeTakeFirst();
          if (!account || !link)
            throw new OpensteerError({
              code: "conflict",
              message: "This Home already has a different owner",
              reason: "managed-home-owned",
            });
          const claimed = await transaction
            .selectFrom("securityAudit")
            .select("metadata")
            .where("action", "=", "instance.managed-owner-claimed")
            .where("targetId", "=", existing.id)
            .where(sql<string>`metadata->>'claimKey'`, "=", input.claimKey)
            .executeTakeFirst();
          if (claimed) return { receipt: claimed.metadata["receipt"] as Receipt, replayed: true };
        }
        if (
          !existing &&
          (!enrollment || enrollment.consumedAt || enrollment.expiresAt <= new Date())
        )
          throw new OpensteerError({
            code: "forbidden",
            message: "That setup code is incorrect or expired",
            reason: "managed-home-setup-code-invalid",
          });
        const now = new Date();
        const owner = existing?.id ?? createId("user");
        if (!existing && enrollment) {
          await transaction
            .insertInto("users")
            .values({
              createdAt: now,
              disabledAt: null,
              displayName: personNameFromSignIn(input.owner.displayName, input.owner.email),
              email: normalizeIdentityEmail(input.owner.email),
              emailVerified: input.owner.emailVerified,
              id: owner,
              image: null,
              updatedAt: now,
            })
            .executeTakeFirstOrThrow();
          // The owner's Opensteer Account is their only way in: SSO finds this link by subject.
          await transaction
            .insertInto("authAccounts")
            .values({
              accountId: input.subject,
              createdAt: now,
              id: createId("authAccount"),
              providerId: oidcIdentityProviderId(provider),
              updatedAt: now,
              userId: owner,
            })
            .executeTakeFirstOrThrow();
          await transaction
            .updateTable("ownerEnrollments")
            .set({ consumedAt: now, consumedBy: owner })
            .where("id", "=", enrollment.id)
            .where("consumedAt", "is", null)
            .executeTakeFirstOrThrow();
        }
        await input.commit(transaction, Boolean(existing));
        await transaction
          .insertInto("securityAudit")
          .values({
            action: "instance.managed-owner-claimed",
            actorSessionId: null,
            actorUserId: null,
            id: createId("securityAudit"),
            metadata: sqlJson({ claimKey: input.claimKey, receipt: input.receipt }),
            requestId: null,
            targetId: owner,
            targetType: "user",
          })
          .executeTakeFirstOrThrow();
        return { receipt: input.receipt, replayed: false };
      });
    });
  }

  async signOut(headers: Headers): Promise<TokenFreeAuthResponse<{ readonly signedOut: true }>> {
    const session = await this.#authenticateSessionCookie(headers);
    const response = await this.#auth.api.signOut({ asResponse: true, headers });
    await assertSuccessfulBetterAuthResponse(response);
    if (session) this.#options.onSessionEnded?.(session.id);
    return { data: { signedOut: true }, headers: response.headers, status: response.status };
  }

  async beginOidcSignIn(input: {
    /** Ask the provider who is signing in, even when it holds a session. */
    readonly chooseAccount?: boolean;
    readonly headers: Headers;
    readonly oauthQuery?: string;
    readonly providerId: string;
    readonly returnPath: string;
  }): Promise<TokenFreeAuthResponse<{ readonly redirectUrl: string }>> {
    const provider = this.#options.oidcProviders.find(
      (candidate) => candidate.providerId === input.providerId,
    );
    if (!provider) {
      throw new OpensteerError({ code: "not_found", message: "Identity provider not found" });
    }
    const callbackUrl = new URL(input.returnPath, this.#options.publicOrigin);
    if (callbackUrl.origin !== this.#options.publicOrigin.origin) {
      throw new OpensteerError({ code: "bad_request", message: "OIDC return path is invalid" });
    }
    if (input.oauthQuery) {
      if (callbackUrl.pathname !== "/" || callbackUrl.search || callbackUrl.hash) {
        throw new OpensteerError({
          code: "bad_request",
          message: "Native authorization must return to the Host root",
        });
      }
      // The OAuth provider signs this complete query before login. Carry that
      // opaque continuation in the SSO callback URL as well as in the provider
      // hook so the browser returns to consent even when a different Better
      // Auth sign-in plugin creates the Host session.
      callbackUrl.search = input.oauthQuery;
    }
    const request = new Request(
      new URL(`${internalAuthPath}/sign-in/sso`, this.#options.publicOrigin),
      {
        body: JSON.stringify({
          callbackURL: callbackUrl.toString(),
          ...(input.oauthQuery ? { oauth_query: input.oauthQuery } : {}),
          ...(input.chooseAccount ? { additionalParams: { max_age: "0", prompt: "login" } } : {}),
          providerId: oidcIdentityProviderId(provider),
          requestSignUp: true,
        }),
        headers: forwardedAuthHeaders(input.headers, true),
        method: "POST",
      },
    );
    const response = await this.#handleAuth(request);
    await assertSuccessfulBetterAuthResponse(response);
    const body = (await response.json()) as { url?: unknown };
    if (typeof body.url !== "string") {
      throw new OpensteerError({ code: "internal", message: "OIDC provider returned no redirect" });
    }
    return {
      data: {
        redirectUrl: body.url,
      },
      headers: response.headers,
      status: response.status,
    };
  }

  async handleOidcCallback(request: Request): Promise<Response> {
    const url = new URL(request.url);
    url.pathname = `${internalAuthPath}/sso/callback`;
    const callback: { sessionId?: string; authenticatedAt?: Date } = {};
    const response = await oidcCallback.run(callback, () =>
      this.#handleAuth(
        new Request(url, { headers: forwardedAuthHeaders(request.headers), method: "GET" }),
      ),
    );
    // Record the authentication time from the verified ID token.
    if (callback.sessionId && callback.authenticatedAt)
      await this.#database
        .updateTable("authSessions")
        .set({ signedInAt: callback.authenticatedAt })
        .where("id", "=", callback.sessionId as AuthSessionId)
        .execute();
    if (response.status < 300 || response.status >= 400) return response;
    const refused = this.#anotherAccount(response);
    if (refused) return refused;
    const restart = await this.#restartLapsedSignIn(request, response);
    if (restart) return restart;
    const admission = await this.#admissionFromHeaders(request.headers);
    const authenticatedHeaders = headersWithResponseCookies(request.headers, response.headers);
    if (!admission) return response;
    const completionHeaders =
      admission.purpose === "setup"
        ? (await this.completeInitialOwnerSetup(authenticatedHeaders)).headers
        : undefined;
    if (!completionHeaders) return response;
    const headers = new Headers(response.headers);
    for (const cookie of completionHeaders.getSetCookie()) writeCookies(headers, cookie);
    headers.set("location", this.#options.publicOrigin.origin);
    return new Response(response.body, { headers, status: response.status });
  }

  /**
   * A managed Home's one owner is its Opensteer account. An account the Home has
   * no person for is refused where Better Auth would create one, and Better Auth
   * sends that refusal to the Home's page under its own code; this names it as
   * the one error that page explains, with the response's cookies unchanged.
   */
  #anotherAccount(response: Response): Response | null {
    if (!this.#options.managedOwner) return null;
    const location = new URL(response.headers.get("location") ?? "/", this.#options.publicOrigin);
    if (location.origin !== this.#options.publicOrigin.origin) return null;
    if (location.pathname !== homeSignInErrorPath) return null;
    if (location.searchParams.get("error") !== signupAdmissionRequiredCode) return null;
    const named = new URL(homeSignInErrorPath, this.#options.publicOrigin);
    named.searchParams.set("error", anotherAccountSignInError);
    const headers = new Headers(response.headers);
    headers.set("location", named.toString());
    headers.set("cache-control", "no-store");
    return new Response(null, { headers, status: response.status });
  }

  /**
   * A sign-in whose state this browser no longer holds (its five-minute cookie
   * lapsed while the person signed in at their identity provider) starts again
   * once, from the Home's one provider: that provider's live session passes it
   * straight back with a fresh state. Anything else stays on the Home's page.
   */
  async #restartLapsedSignIn(request: Request, response: Response): Promise<Response | null> {
    const location = new URL(response.headers.get("location") ?? "/", this.#options.publicOrigin);
    if (location.origin !== this.#options.publicOrigin.origin) return null;
    if (location.pathname !== homeSignInErrorPath) return null;
    if (!lapsedStateErrors.has(location.searchParams.get("error") ?? "")) return null;
    const [provider, ...others] = this.#options.oidcProviders;
    const now = Date.now();
    for (const [state, until] of this.#restartedSignIns)
      if (until <= now) this.#restartedSignIns.delete(state);
    const state = new URL(request.url).searchParams.get("state");
    if (!provider || others.length > 0 || !state || this.#restartedSignIns.has(state)) return null;
    if (this.#restartedSignIns.size >= maximumRestartedSignIns) return null;
    const begun = await this.beginOidcSignIn({
      headers: request.headers,
      providerId: provider.providerId,
      returnPath: "/",
    });
    const restartedState = new URL(begun.data.redirectUrl).searchParams.get("state");
    if (restartedState) this.#restartedSignIns.set(restartedState, now + restartedSignInLifetimeMs);
    const headers = new Headers({ "cache-control": "no-store", location: begun.data.redirectUrl });
    for (const cookie of begun.headers.getSetCookie()) writeCookies(headers, cookie);
    return new Response(null, { headers, status: 302 });
  }

  async listSessions(current: AuthenticatedSession): Promise<readonly AuthSessionSummary[]> {
    const authenticated = AuthenticatedSessionSchema.parse(current);
    return this.listUserSessions(authenticated.user.id, authenticated.id);
  }

  /** An admitted caller can read its owner's inventory without inventing a current session. */
  async listUserSessions(
    userId: UserId,
    currentId?: AuthSessionId,
  ): Promise<readonly AuthSessionSummary[]> {
    const rows = await this.#database
      .selectFrom("authSessions")
      .select([
        "authSessions.absoluteExpiresAt",
        "authSessions.memberGeneration",
        "authSessions.createdAt",
        "authSessions.deviceLabel",
        "authSessions.deviceId",
        "authSessions.expiresAt",
        "authSessions.id",
        "authSessions.lastSeenAt",
        "authSessions.userAgent",
        // From before a switch, and no device may come back with it (`signInStands`).
        ({ and, exists, not, selectFrom }) =>
          and([
            exists(
              selectFrom("deploymentPredecessors")
                .select("deploymentPredecessors.hostInstanceId")
                .whereRef("deploymentPredecessors.supersededAt", ">", "authSessions.createdAt"),
            ),
            not(
              exists(
                selectFrom("personalRemoteSessions")
                  .select("personalRemoteSessions.authSessionId")
                  .whereRef("personalRemoteSessions.authSessionId", "=", "authSessions.id")
                  .where(comesBackByItself),
              ),
            ),
          ]).as("leftBehind"),
      ])
      .where("authSessions.userId", "=", UserIdSchema.parse(userId))
      .where("authSessions.expiresAt", ">", new Date())
      .where("authSessions.absoluteExpiresAt", ">", new Date())
      .orderBy("authSessions.lastSeenAt", "desc")
      .limit(101)
      .execute();
    if (rows.length > 100) {
      throw new OpensteerError({ code: "conflict", message: "Session inventory limit exceeded" });
    }
    return rows.map((row) => {
      // Described from the header on every read, so sessions stored before
      // labels were readable are named like new ones. A session with no header
      // keeps the label it was given when it was issued.
      const device = row.userAgent === null ? null : describeSessionDevice(row.userAgent);
      return {
        absoluteExpiresAt: row.absoluteExpiresAt.toISOString(),
        createdAt: row.createdAt.toISOString(),
        current: row.id === currentId,
        deviceLabel: device?.label ?? row.deviceLabel,
        deviceId: row.deviceId,
        expiresAt: row.expiresAt.toISOString(),
        form: device?.form ?? null,
        id: row.id,
        lastSeenAt: row.lastSeenAt.toISOString(),
        ...(row.leftBehind ? { leftBehind: true as const } : {}),
      };
    });
  }

  /**
   * Logins another owner of the session table deleted in its own transaction.
   * Their live connections end exactly as a sign-out's do.
   */
  announceSessionsEnded(
    sessionIds: readonly AuthSessionId[],
    afterResponse?: (effect: () => void) => void,
  ): void {
    const announce = () => {
      for (const sessionId of sessionIds) this.#options.onSessionEnded?.(sessionId);
    };
    if (afterResponse) afterResponse(announce);
    else announce();
  }

  /**
   * Ends the live connections of every login made on the person's other devices. The logins stay:
   * whether one may come back is asked as it tries.
   */
  async disconnectRemoteSessions(): Promise<void> {
    const sessions = await this.#database
      .selectFrom("personalRemoteSessions")
      .select("authSessionId")
      .execute();
    this.announceSessionsEnded(sessions.map(({ authSessionId }) => authSessionId));
  }

  async revokeSession(
    current: AuthenticatedSession,
    sessionId: string,
    afterResponse?: (effect: () => void) => void,
  ): Promise<void> {
    const authenticated = AuthenticatedSessionSchema.parse(current);
    const parsedId = AuthSessionIdSchema.parse(sessionId);
    const result = await this.#database
      .deleteFrom("authSessions")
      .where("id", "=", parsedId)
      .where("userId", "=", authenticated.user.id)
      .executeTakeFirst();
    if (result.numDeletedRows !== 1n) {
      throw new OpensteerError({ code: "not_found", message: "Session not found" });
    }
    this.announceSessionsEnded([parsedId], afterResponse);
  }

  exchangeInitialOwnerEnrollment(
    token: string,
    headers: Headers = new Headers(),
  ): Promise<TokenFreeAuthResponse<{ readonly admitted: true }>> {
    // Queued behind a claim in flight, so a second browser's exchange cannot
    // replace the admission a claim is completing with.
    return this.#serializeOwnerSetup(() => this.#exchangeInitialOwnerEnrollment(token, headers));
  }

  async #exchangeInitialOwnerEnrollment(
    token: string,
    headers: Headers,
  ): Promise<TokenFreeAuthResponse<{ readonly admitted: true }>> {
    if (this.#options.managedOwner) throw managedOwnerSetupRefused();
    await this.#ensureInitialOwnerEnrollment();
    const tokenHash = digestSecret(token.trim());
    const [enrollment, administrator] = await Promise.all([
      this.#database
        .selectFrom("ownerEnrollments")
        .select(["consumedAt", "expiresAt", "id"])
        .where("tokenHash", "=", tokenHash)
        .where("kind", "=", "initial")
        .executeTakeFirst(),
      this.#database
        .selectFrom("users")
        .select("id")
        .where("disabledAt", "is", null)
        .executeTakeFirst(),
    ]);
    if (
      administrator ||
      !enrollment ||
      enrollment.consumedAt ||
      enrollment.expiresAt <= new Date()
    ) {
      throw new OpensteerError({
        code: "forbidden",
        message:
          "That setup code is incorrect or expired. Use the current one-time code generated for this Host.",
      });
    }
    const admission = await this.#createOrReuseAdmission(
      {
        purpose: "setup",
        reservedEmail: null,
        subjectSelector: enrollment.id,
      },
      headers,
    );
    return { data: { admitted: true }, headers: admission.headers, status: 200 };
  }

  async completeInitialOwnerSetup(headers: Headers): Promise<{
    readonly headers: Headers;
    readonly userId: UserId;
  }> {
    const session = await this.requireSession(headers);
    const admission = await this.#admissionFromHeaders(headers);
    if (!admission || admission.purpose !== "setup") {
      throw new OpensteerError({ code: "forbidden", message: "Setup admission required" });
    }
    await this.#database.transaction().execute(async (transaction) => {
      await sqlAdvisoryLock(transaction, "initial-owner-setup");
      const enrollment = await transaction
        .selectFrom("ownerEnrollments")
        .selectAll()
        .where("id", "=", admission.subjectSelector)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!enrollment || enrollment.expiresAt <= new Date()) {
        throw new OpensteerError({ code: "forbidden", message: "Setup enrollment is invalid" });
      }
      if (enrollment.consumedAt) {
        if (enrollment.consumedBy !== session.user.id) {
          throw new OpensteerError({ code: "conflict", message: "Setup is already complete" });
        }
        return;
      }
      const historicalAdministrator = await transaction
        .selectFrom("users")
        .select("id")
        .where("disabledAt", "is", null)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (historicalAdministrator && historicalAdministrator.id !== session.user.id) {
        throw new OpensteerError({ code: "conflict", message: "Setup is already complete" });
      }
      const now = new Date();
      await transaction
        .updateTable("users")
        .set({ updatedAt: now })
        .where("id", "=", session.user.id)
        .executeTakeFirstOrThrow();
      await transaction
        .updateTable("ownerEnrollments")
        .set({ consumedAt: now, consumedBy: session.user.id })
        .where("id", "=", enrollment.id)
        .where("consumedAt", "is", null)
        .executeTakeFirstOrThrow();
      await transaction
        .insertInto("securityAudit")
        .values({
          action: "instance.initial-owner-claimed",
          actorSessionId: session.id,
          actorUserId: session.user.id,
          id: createId("securityAudit"),
          metadata: sqlJson({}),
          requestId: null,
          targetId: session.user.id,
          targetType: "user",
        })
        .executeTakeFirstOrThrow();
    });
    await this.#consumeAdmission(admission.id, session.user.id);
    return { headers: clearAdmissionCookie(this.#options.publicOrigin), userId: session.user.id };
  }

  async #createAdmission(input: {
    readonly purpose: "setup" | "recovery" | "invitation";
    readonly reservedEmail: string | null;
    readonly subjectSelector: string;
    readonly maxPending?: number;
  }): Promise<{ readonly headers: Headers }> {
    const id = createId("authAdmission");
    const nonce = randomBytes(32).toString("base64url");
    const now = new Date();
    await this.#database.transaction().execute(async (transaction) => {
      await sqlAdvisoryLock(transaction, "auth-admission-capacity");
      await transaction.deleteFrom("authAdmissions").where("expiresAt", "<=", now).execute();

      // The initial setup secret is an operator-held, one-time capability. If a browser loses
      // its admission cookie or signup fails after reserving the admission, requiring the
      // operator to wait for expiry creates a needless ten-minute lockout. Rotate that one
      // unfinished admission while holding the global capacity lock. Invitation admissions
      // remain non-replaceable because shared invitation links must not let one browser evict
      // another browser's in-progress acceptance.
      if (input.purpose === "setup") {
        await transaction
          .deleteFrom("authAdmissions")
          .where("purpose", "=", "setup")
          .where("subjectSelector", "=", input.subjectSelector)
          .where("consumedAt", "is", null)
          .execute();
      }

      const total = await transaction
        .selectFrom("authAdmissions")
        .select((expression) => expression.fn.countAll<string>().as("count"))
        .where("consumedAt", "is", null)
        .executeTakeFirstOrThrow();
      const subjectCount =
        input.purpose === "setup"
          ? 0
          : Number(
              (
                await transaction
                  .selectFrom("authAdmissions")
                  .select((expression) => expression.fn.countAll<string>().as("count"))
                  .where("consumedAt", "is", null)
                  .where("subjectSelector", "=", input.subjectSelector)
                  .executeTakeFirstOrThrow()
              ).count,
            );
      if (
        Number(total.count) >= maxPendingAdmissions ||
        subjectCount >= (input.maxPending ?? maxPendingAdmissionsPerSubject)
      ) {
        throw new OpensteerError({
          code: "timeout",
          message: "Too many pending authentication attempts; try again later",
          retryable: true,
        });
      }
      await transaction
        .insertInto("authAdmissions")
        .values({
          browserNonceHash: digestSecret(nonce),
          consumedAt: null,
          consumedBy: null,
          createdAt: now,
          expiresAt: new Date(now.getTime() + this.#admissionLifetimeMilliseconds),
          id,
          purpose: input.purpose,
          reservedAt: input.reservedEmail ? now : null,
          reservedEmail: input.reservedEmail,
          subjectSelector: input.subjectSelector,
        })
        .executeTakeFirstOrThrow();
    });
    const headers = new Headers();
    writeCookies(
      headers,
      admissionCookie(
        `${id}.${nonce}`,
        this.#options.publicOrigin,
        this.#admissionLifetimeMilliseconds,
      ),
    );
    return { headers };
  }

  async #createOrReuseAdmission(
    input: {
      readonly purpose: "setup" | "recovery" | "invitation";
      readonly reservedEmail: string | null;
      readonly subjectSelector: string;
      readonly maxPending?: number;
    },
    headers: Headers,
  ): Promise<{ readonly headers: Headers }> {
    const existing = await this.#admissionFromHeaders(headers);
    if (
      existing &&
      !existing.consumedBy &&
      existing.purpose === input.purpose &&
      existing.subjectSelector === input.subjectSelector &&
      existing.reservedEmail === input.reservedEmail
    ) {
      return { headers: new Headers() };
    }
    return this.#createAdmission(input);
  }

  async #admissionFromHeaders(headers: Headers): Promise<{
    readonly consumedBy: UserId | null;
    readonly id: AuthAdmissionId;
    readonly purpose: "setup" | "recovery" | "invitation";
    readonly reservedEmail: string | null;
    readonly subjectSelector: string;
  } | null> {
    const value = readCookie(
      headers.get("cookie"),
      admissionCookieName(this.#options.publicOrigin),
    );
    if (!value) return null;
    const separator = value.indexOf(".");
    if (separator < 1) return null;
    const id = AuthAdmissionIdSchema.safeParse(value.slice(0, separator));
    if (!id.success) return null;
    const nonce = value.slice(separator + 1);
    const row = await this.#database
      .selectFrom("authAdmissions")
      .select([
        "browserNonceHash",
        "consumedBy",
        "expiresAt",
        "id",
        "purpose",
        "reservedEmail",
        "subjectSelector",
      ])
      .where("id", "=", id.data)
      .executeTakeFirst();
    if (!row || row.expiresAt <= new Date() || row.browserNonceHash !== digestSecret(nonce)) {
      return null;
    }
    return row;
  }

  async #requireSignupAdmission(_request: Request | undefined): Promise<void> {
    if (this.#options.signupPolicy === "open") return;
    // A Home's one owner is created by its setup claim, never by a sign-up.
    throw new APIError("FORBIDDEN", {
      code: signupAdmissionRequiredCode,
      message: "Signup admission required",
    });
  }

  async #consumeAdmission(id: AuthAdmissionId, userId: UserId): Promise<void> {
    const now = new Date();
    const result = await this.#database
      .updateTable("authAdmissions")
      .set({ consumedAt: now, consumedBy: userId })
      .where("id", "=", id)
      .where((expression) =>
        expression.or([
          expression("consumedAt", "is", null),
          expression("consumedBy", "=", userId),
        ]),
      )
      .executeTakeFirst();
    if (result.numUpdatedRows !== 1n) {
      throw new OpensteerError({ code: "conflict", message: "Admission was already consumed" });
    }
  }
}

/**
 * One OIDC callback as it runs: the session it creates and when its verified ID token says the
 * person authenticated (`auth_time`).
 */
const oidcCallback = new AsyncLocalStorage<{ sessionId?: string; authenticatedAt?: Date }>();

/**
 * Signs a user in without a password. No request can reach it: only `claimLocalMachineOwner`
 * calls it, once this computer's start token is proven.
 */
const localMachineOwnerSignIn = {
  id: "local-machine-owner",
  endpoints: {
    signInLocalMachineOwner: createAuthEndpoint.serverOnly(
      { body: z.object({ userId: z.string() }), method: "POST" },
      async (ctx) => {
        const { internalAdapter } = ctx.context;
        const user = await internalAdapter.findUserById(ctx.body.userId);
        const session = user && (await internalAdapter.createSession(user.id));
        if (!user || !session) throw new APIError("INTERNAL_SERVER_ERROR");
        await setSessionCookie(ctx, { session, user });
        return ctx.json({ success: true });
      },
    ),
  },
} satisfies BetterAuthPlugin;

function createOpensteerAuth(
  database: Kysely<DatabaseSchema>,
  options: IdentityServiceOptions,
  requireSignupAdmission: (request: Request | undefined, email: string) => Promise<void>,
) {
  const secure = options.publicOrigin.protocol === "https:";
  const providerOrigins = options.oidcProviders.flatMap((provider) => [
    // A configured provider's issuer is the party this Host already trusts to
    // authenticate its users, so its origin is always trusted — the SSO
    // plugin's discovery validator refuses to fetch endpoint documents from
    // an untrusted origin. The extra per-provider origins remain a private-
    // network affordance for local development.
    new URL(provider.issuer).origin,
    ...(provider.allowPrivateNetwork
      ? provider.trustedOrigins.map((origin) => new URL(origin).origin)
      : []),
  ]);
  const databaseOption = {
    db: database,
    transaction: true,
    type: "postgres",
  } as unknown as BetterAuthOptions["database"];
  return betterAuth({
    account: {
      accountLinking: { disableImplicitLinking: true, enabled: false },
      encryptOAuthTokens: true,
      modelName: "authAccounts",
      storeAccountCookie: false,
    },
    advanced: {
      ipAddress: { ipAddressHeaders: [vettedClientAddressHeader] },
      cookies: {
        session_token: {
          attributes: { httpOnly: true, path: "/", sameSite: "lax", secure },
          name: secure ? "__Host-opensteer.session" : "opensteer.session",
        },
      },
      crossSubDomainCookies: { enabled: false },
      // Its other cookies, the sign-in state that binds a provider's callback among them, are
      // `__Host-` over HTTPS too, so no app beside the Home can plant one (see the admission's).
      ...(secure ? { cookiePrefix: "__Host-opensteer" } : {}),
      defaultCookieAttributes: { httpOnly: true, path: "/", sameSite: "lax", secure },
      disableCSRFCheck: false,
      disableOriginCheck: false,
      database: {
        generateId: ({ model }) => {
          if (model === "user") return createId("user");
          if (model === "session") return createId("authSession");
          if (model === "account") return createId("authAccount");
          if (model === "verification") return createId("authVerification");
          return `bat_${globalThis.crypto.randomUUID()}`;
        },
      },
      useSecureCookies: false,
    },
    appName: "Opensteer",
    // Every sign-in failure lands on the Home's own page, which says what
    // happened and offers to start again. The default is an internal path.
    onAPIError: { errorURL: new URL(homeSignInErrorPath, options.publicOrigin).toString() },
    basePath: internalAuthPath,
    baseURL: options.publicOrigin.origin,
    database: databaseOption,
    databaseHooks: {
      session: {
        create: {
          before: async (session, context) => {
            const now = new Date();
            // Better Auth assigns createdAt before this hook. Anchor the hard
            // lifetime to that durable timestamp instead of sampling the clock
            // again, which can otherwise extend the policy by a few milliseconds.
            const createdAt = new Date(session.createdAt);
            return {
              data: {
                ...session,
                absoluteExpiresAt: new Date(createdAt.getTime() + absoluteSessionMilliseconds),
                deviceLabel: describeSessionDevice(
                  context?.request?.headers.get("user-agent") ?? null,
                ).label,
                lastSeenAt: now,
              },
            };
          },
          after: async (session) => {
            const callback = oidcCallback.getStore();
            if (callback) callback.sessionId = session.id;
          },
        },
      },
      user: {
        create: {
          before: async (user, context) => {
            const email = normalizeIdentityEmail(user.email);
            await requireSignupAdmission(context?.request, email);
            return { data: { ...user, email } };
          },
        },
      },
    },
    disabledPaths: [
      "/change-email",
      "/delete-user",
      "/link-social",
      "/request-password-reset",
      "/reset-password",
      "/sso/delete-provider",
      "/sso/get-provider",
      "/sso/providers",
      "/sso/register",
      "/sso/request-domain-verification",
      "/sso/saml2/callback/:providerId",
      "/sso/saml2/logout/:providerId",
      "/sso/saml2/sp/acs/:providerId",
      "/sso/saml2/sp/metadata",
      "/sso/update-provider",
      "/sso/verify-domain",
      "/unlink-account",
    ],
    emailAndPassword: {
      disableSignUp: !options.localPasswordEnabled && !options.localMachineOwner,
      enabled: options.localPasswordEnabled || options.localMachineOwner !== undefined,
      maxPasswordLength: identityPasswordMaxLength,
      minPasswordLength: identityPasswordMinLength,
      requireEmailVerification: false,
    },
    plugins: [
      localMachineOwnerSignIn,
      ...(options.oidcProviders.length === 0
        ? []
        : [
            sso({
              redirectURI: new URL("/v1/auth/oidc/callback", options.publicOrigin).toString(),
              defaultSSO: options.oidcProviders.map((provider) => ({
                domain: new URL(provider.issuer).hostname,
                oidcConfig: {
                  clientId: provider.clientId,
                  clientSecret: provider.clientSecret,
                  discoveryEndpoint:
                    provider.discoveryEndpoint ??
                    `${provider.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
                  issuer: provider.issuer,
                  pkce: true,
                  scopes: ["openid", "email", "profile"],
                },
                providerId: oidcIdentityProviderId(provider),
              })),
              disableImplicitSignUp: options.signupPolicy !== "open",
              // The plugin verified this ID token before it calls here, on every sign-in.
              provisionUserOnEveryLogin: true,
              provisionUser: ({ token }) => {
                const callback = oidcCallback.getStore();
                const authTime = token?.idToken ? decodeJwt(token.idToken).auth_time : undefined;
                if (callback && typeof authTime === "number" && Number.isFinite(authTime))
                  callback.authenticatedAt = new Date(authTime * 1_000);
              },
              domainVerification: { enabled: false },
              modelName: "authSsoProviders",
              organizationProvisioning: { disabled: true },
              providersLimit: 0,
            }),
          ]),
      ...(options.nativeOAuth
        ? [
            jwt({
              disableSettingJwtHeader: true,
              jwt: {
                audience: options.publicOrigin.origin,
                issuer: options.publicOrigin.origin,
              },
              schema: { jwks: { modelName: "authJwks" } },
            }),
            oauthProvider({
              accessTokenExpiresIn: 10 * 60,
              allowDynamicClientRegistration: false,
              allowPublicClientPrelogin: false,
              allowUnauthenticatedClientRegistration: false,
              codeExpiresIn: 5 * 60,
              consentPage: "/",
              grantTypes: ["authorization_code", "refresh_token"],
              idTokenExpiresIn: 10 * 60,
              loginPage: "/",
              refreshTokenExpiresIn: 30 * 24 * 60 * 60,
              schema: {
                oauthAccessToken: { modelName: "hostOAuthAccessTokens" },
                oauthClient: {
                  fields: { requirePKCE: "requirePkce" },
                  modelName: "hostOAuthClients",
                },
                oauthConsent: { modelName: "hostOAuthConsents" },
                oauthResource: { modelName: "hostOAuthResources" },
                oauthClientResource: { modelName: "hostOAuthClientResources" },
                oauthClientAssertion: { modelName: "hostOAuthClientAssertions" },
                oauthRefreshToken: { modelName: "hostOAuthRefreshTokens" },
              },
              scopes: [...nativeOAuthScopes],
              storeClientSecret: "hashed",
              storeTokens: "hashed",
              resources: [options.publicOrigin.origin],
              enforcePerClientResources: false,
            }),
          ]
        : []),
    ],
    // These limits exist to blunt credential stuffing, not to police an operator
    // setting up their own Host. A `hosted` Host already gates signup behind an
    // invitation admission that is separately rate limited, so a tight limit
    // here is a redundant second layer whose only reliable effect is locking out
    // the legitimate user mid-setup. One set of values, generous enough that
    // normal use never reaches them.
    rateLimit: {
      customRules: {
        "/sign-in/email": { max: 30, window: 60 },
        "/sign-in/sso": { max: 30, window: 60 },
        "/sign-up/email": { max: 30, window: 300 },
        "/verify-password": { max: 20, window: 300 },
      },
      enabled: true,
      max: 300,
      modelName: "authRateLimits",
      storage: "database",
      window: 60,
    },
    secret: options.secret,
    session: {
      additionalFields: {
        absoluteExpiresAt: { input: false, returned: false, type: "date" },
        memberGeneration: { input: false, returned: false, required: false, type: "string" },
        deviceLabel: { input: false, returned: false, type: "string" },
        lastSeenAt: { input: false, returned: false, type: "date" },
      },
      cookieCache: { enabled: false },
      expiresIn: idleSessionSeconds,
      modelName: "authSessions",
      updateAge: 24 * 60 * 60,
    },
    trustedOrigins: [options.publicOrigin.origin, ...providerOrigins],
    user: {
      additionalFields: {
        disabledAt: { input: false, required: false, returned: false, type: "date" },
      },
      deleteUser: { enabled: false },
      fields: { name: "displayName" },
      modelName: "users",
    },
    verification: { modelName: "authVerifications" },
  });
}

export function oidcIdentityProviderId(
  provider: IdentityServiceOptions["oidcProviders"][number],
): string {
  return oidcIdentityProviderIdForIssuer(provider.providerId, provider.issuer);
}

export function oidcIdentityProviderIdForIssuer(providerId: string, issuerValue: string): string {
  const parsedProviderId = parseLogicalProviderId(providerId);
  const issuer = new URL(issuerValue).toString().replace(/\/$/u, "");
  const issuerDigest = createHash("sha256").update(issuer).digest("base64url").slice(0, 22);
  return `oidc.${parsedProviderId}.${issuerDigest}`;
}

function parseLogicalProviderId(value: string): string {
  const providerId = value.trim();
  if (!/^[a-z][a-z0-9._-]{0,63}$/u.test(providerId)) {
    throw new Error("Account identity provider ID is invalid");
  }
  return providerId;
}

function parseAccountAdoptionProofId(value: string): string {
  if (!accountAdoptionProofIdPattern.test(value)) throw invalidAccountAdoptionProof();
  return value;
}

function parseAccountAdoptionCredential(value: string): string {
  if (!accountAdoptionCredentialPattern.test(value)) throw invalidAccountAdoptionProof();
  return value;
}

function parseAccountAdoptionAccount(input: AccountAdoptionAccount): AccountAdoptionAccount {
  const issuer = CanonicalOriginSchema.safeParse(input?.issuer);
  const issuerUrl = issuer.success ? new URL(issuer.data) : null;
  const httpLoopback =
    issuerUrl?.protocol === "http:" &&
    ["127.0.0.1", "localhost", "[::1]"].includes(issuerUrl.hostname);
  if (
    !issuer.success ||
    (issuerUrl?.protocol !== "https:" && !httpLoopback) ||
    !controlPlaneAccountSubjectPattern.test(input?.subject ?? "")
  ) {
    throw invalidAccountAdoptionProof();
  }
  return { issuer: issuer.data, subject: input.subject };
}

function parseAccountAdoptionAuthority(input: AccountAdoptionAuthority): AccountAdoptionAuthority {
  const deploymentId = DeploymentIdSchema.safeParse(input?.deploymentId);
  const hostInstanceId = HostInstanceIdSchema.safeParse(input?.hostInstanceId);
  const canonicalOrigin = CanonicalOriginSchema.safeParse(input?.canonicalOrigin);
  const hostKeyFingerprint = HostKeyFingerprintSchema.safeParse(input?.hostKeyFingerprint);
  if (
    !deploymentId.success ||
    !hostInstanceId.success ||
    !canonicalOrigin.success ||
    !hostKeyFingerprint.success
  ) {
    throw invalidAccountAdoptionProof();
  }
  return {
    canonicalOrigin: canonicalOrigin.data,
    deploymentId: deploymentId.data,
    hostInstanceId: hostInstanceId.data,
    hostKeyFingerprint: hostKeyFingerprint.data,
  };
}

function accountAdoptionAuthorityFromRow(input: {
  readonly canonicalOrigin: string;
  readonly deploymentId: string;
  readonly hostInstanceId: string;
  readonly hostKeyFingerprint: string;
}): AccountAdoptionAuthority {
  return parseAccountAdoptionAuthority({
    canonicalOrigin: input.canonicalOrigin,
    deploymentId: DeploymentIdSchema.parse(input.deploymentId),
    hostInstanceId: HostInstanceIdSchema.parse(input.hostInstanceId),
    hostKeyFingerprint: HostKeyFingerprintSchema.parse(input.hostKeyFingerprint),
  });
}

async function activeDeploymentAuthority(
  transaction: Transaction<DatabaseSchema>,
  lock: boolean,
  hostKeyFingerprint: ReturnType<typeof HostKeyFingerprintSchema.parse>,
): Promise<AccountAdoptionAuthority> {
  let query = transaction
    .selectFrom("deployments")
    .select(["activeHostInstanceId", "canonicalOrigin", "id", "lifecycle"])
    .where("singletonKey", "=", "primary");
  if (lock) query = query.forNoKeyUpdate();
  const deployment = await query.executeTakeFirst();
  if (!deployment || deployment.lifecycle !== "active") {
    throw new OpensteerError({
      code: "conflict",
      message: "Deployment authority is not active",
    });
  }
  return accountAdoptionAuthorityFromRow({
    canonicalOrigin: deployment.canonicalOrigin,
    deploymentId: deployment.id,
    hostInstanceId: deployment.activeHostInstanceId,
    hostKeyFingerprint,
  });
}

async function requireLiveAdministratorSession(
  transaction: Transaction<DatabaseSchema>,
  session: { readonly id: AuthSessionId; readonly user: { readonly id: UserId } },
  now: Date,
): Promise<void> {
  const row = await transaction
    .selectFrom("authSessions as s")
    .innerJoin("users as u", "u.id", "s.userId")
    .select(["s.expiresAt", "s.absoluteExpiresAt", "u.disabledAt"])
    .where("s.id", "=", session.id)
    .where("s.userId", "=", session.user.id)
    .forShare("s")
    .executeTakeFirst();
  const owner = await transaction
    .selectFrom("users")
    .select("id")
    .orderBy("createdAt")
    .orderBy("id")
    .executeTakeFirst();
  if (
    !row ||
    !owner ||
    owner.id !== session.user.id ||
    row.disabledAt ||
    row.expiresAt <= now ||
    row.absoluteExpiresAt <= now
  )
    throw new OpensteerError({ code: "unauthorized", message: "Owner session is no longer live" });
}

function sameAccountAdoptionAuthority(
  left: AccountAdoptionAuthority,
  right: AccountAdoptionAuthority,
): boolean {
  return (
    left.deploymentId === right.deploymentId &&
    left.hostInstanceId === right.hostInstanceId &&
    left.hostKeyFingerprint === right.hostKeyFingerprint &&
    left.canonicalOrigin === right.canonicalOrigin
  );
}

function requiredHostKeyFingerprint(
  value: ReturnType<typeof HostKeyFingerprintSchema.parse> | undefined,
): ReturnType<typeof HostKeyFingerprintSchema.parse> {
  const parsed = HostKeyFingerprintSchema.safeParse(value);
  if (!parsed.success) {
    throw new OpensteerError({
      code: "not_found",
      message: "Account attachment is unavailable without a pinned Host key",
    });
  }
  return parsed.data;
}

function invalidAccountAdoptionProof(): OpensteerError {
  return new OpensteerError({
    code: "unauthorized",
    message: "Account attachment proof is invalid or expired",
  });
}

function invalidOperatorRecoveryLink(): OpensteerError {
  return new OpensteerError({
    code: "unauthorized",
    message: "This password recovery link is invalid, expired, or already used",
  });
}

/**
 * The cookie is only how the credential travels; the session row is the fence. Its idle deadline
 * moves forward on use, but no later response rewrites the cookie, so a cookie that expired on the
 * idle deadline would sign out a device in steady use exactly a week after it signed in. It lives
 * as long as the session can, and the Host refuses it sooner when the row has gone idle.
 */
function sessionCookie(name: string, credential: string, lifetimeMilliseconds: number): string {
  const maxAge = Math.floor(lifetimeMilliseconds / 1_000);
  const secure = name.startsWith("__Host-") ? " Secure;" : "";
  return `${name}=${encodeURIComponent(credential)}; Path=/; Max-Age=${maxAge}; HttpOnly;${secure} SameSite=Lax`;
}

async function authenticateFromResponseCookie(
  service: IdentityService,
  requestHeaders: Headers,
  responseHeaders: Headers,
): Promise<AuthenticatedSession> {
  const headers = headersWithResponseCookies(requestHeaders, responseHeaders);
  const session = await service.authenticate(headers);
  if (!session) {
    throw new OpensteerError({ code: "internal", message: "Session was not created" });
  }
  return session;
}

function headersWithResponseCookies(requestHeaders: Headers, responseHeaders: Headers): Headers {
  const headers = new Headers(requestHeaders);
  const jar = parseCookieHeader(requestHeaders.get("cookie"));
  for (const setCookie of responseHeaders.getSetCookie()) {
    const pair = decodeCookiePair(setCookie.split(";", 1)[0] ?? "");
    if (!pair) continue;
    const separator = pair.indexOf("=");
    if (separator === -1) continue;
    const name = pair.slice(0, separator);
    const value = pair.slice(separator + 1);
    if (!name) continue;
    if (!value) {
      jar.delete(name);
    } else {
      jar.set(name, value);
    }
  }
  const serialized = [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
  if (serialized) {
    headers.set("cookie", serialized);
  } else {
    headers.delete("cookie");
  }
  return headers;
}

function parseCookieHeader(header: string | null): Map<string, string> {
  const jar = new Map<string, string>();
  if (!header) return jar;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf("=");
    if (separator === -1) continue;
    const name = trimmed.slice(0, separator);
    const value = trimmed.slice(separator + 1);
    if (name) jar.set(name, value);
  }
  return jar;
}

function decodeCookiePair(pair: string): string | null {
  const separator = pair.indexOf("=");
  if (separator === -1) return pair || null;
  const name = pair.slice(0, separator);
  const value = pair.slice(separator + 1);
  if (!name) return null;
  try {
    return `${name}=${decodeURIComponent(value)}`;
  } catch {
    return pair;
  }
}

async function oauthRedirectUrl(response: Response, publicOrigin: URL): Promise<string> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new OpensteerError({
      cause: error,
      code: "internal",
      message: "Native sign-in did not return to the application",
    });
  }
  const url =
    typeof body === "object" && body !== null && "url" in body
      ? (body as { readonly url?: unknown }).url
      : undefined;
  if (typeof url !== "string") {
    throw new OpensteerError({
      code: "internal",
      message: "Native sign-in did not return to the application",
    });
  }
  const redirect = new URL(url, publicOrigin);
  if (redirect.origin !== publicOrigin.origin) {
    throw new OpensteerError({
      code: "internal",
      message: "Native sign-in did not return to the application",
    });
  }
  return redirect.toString();
}

/** The session one native token family hangs from. */
interface NativeTokenAnchor {
  readonly sessionId: AuthSessionId;
  readonly userId: UserId;
}

/**
 * How the authorization server stores a token under the `storeTokens: "hashed"`
 * configuration above: unpadded base64url of its SHA-256. The plugin owns that
 * format and the revocation integration test is what proves this still matches
 * it — a revocation that found no row would end no session and say nothing.
 */
function storedNativeTokenDigest(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("base64url");
}

const NativeTokenResponseSchema = z.object({
  access_token: z.string().min(16),
  expires_in: z.number().int().positive(),
  refresh_token: z.string().min(16),
  scope: z.string().min(1),
  token_type: z.literal("Bearer"),
});
export type NativeTokenResponse = z.infer<typeof NativeTokenResponseSchema>;

/** The next step of an in-process native authorization, from its JSON redirect answer. */
function nativeOAuthError(status: number, error: string, description: string): Response {
  return new Response(JSON.stringify({ error, error_description: description }), {
    headers: { "content-type": "application/json" },
    status,
  });
}

function forceInteractiveConsent(url: URL): void {
  const prompts = new Set(
    (url.searchParams.get("prompt") ?? "")
      .split(/\s+/u)
      .map((value) => value.trim())
      .filter(Boolean),
  );
  prompts.delete("none");
  prompts.add("consent");
  url.searchParams.set("prompt", [...prompts].join(" "));
}

function publicNativeOAuthMetadata(
  metadata: (request: Request) => Promise<Response>,
  publicOrigin: URL,
): (request: Request) => Promise<Response> {
  const internalPrefix = `${publicOrigin.origin}${internalAuthPath}`;
  const publicPrefix = `${publicOrigin.origin}${publicNativeAuthPath}`;
  return async (request) => {
    const response = await metadata(request);
    const parsed = (await response.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Native OAuth metadata is invalid");
    }
    const body = { ...(parsed as Record<string, unknown>) };
    for (const key of [
      "authorization_endpoint",
      "end_session_endpoint",
      "introspection_endpoint",
      "jwks_uri",
      "registration_endpoint",
      "revocation_endpoint",
      "token_endpoint",
      "userinfo_endpoint",
    ]) {
      const value = body[key];
      if (value === undefined) continue;
      if (typeof value !== "string" || !value.startsWith(`${internalPrefix}/`)) {
        throw new Error(`Native OAuth metadata contains an unexpected ${key}`);
      }
      body[key] = `${publicPrefix}${value.slice(internalPrefix.length)}`;
    }
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(JSON.stringify(body), {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  };
}

async function assertSuccessfulBetterAuthResponse(response: Response): Promise<void> {
  if (response.ok) return;
  if (response.status === 429) {
    throw new OpensteerError({
      code: "timeout",
      message: "Too many attempts; try again shortly",
      retryable: true,
    });
  }
  let message = "Authentication request failed";
  try {
    const body = (await response.clone().json()) as { message?: unknown };
    if (typeof body.message === "string" && body.message.length <= 240) message = body.message;
  } catch {
    // The public error intentionally stays bounded and token-free.
  }
  throw new OpensteerError({
    code:
      response.status === 401
        ? "unauthorized"
        : response.status === 403
          ? "forbidden"
          : "bad_request",
    message,
  });
}

/**
 * The one header the sign-in library reads a client's address from. The Host
 * sets it at ingress to the address its own proxy policy vetted and overwrites
 * any value a client sent; forwarding headers never reach the library.
 */
export const vettedClientAddressHeader = "x-opensteer-client-address";

function forwardedAuthHeaders(headers: Headers, json = false): Headers {
  const forwarded = new Headers();
  for (const name of ["cookie", "origin", "referer", "user-agent", vettedClientAddressHeader]) {
    const value = headers.get(name);
    if (value) forwarded.set(name, value);
  }
  if (json) forwarded.set("content-type", "application/json");
  return forwarded;
}

function admissionCookie(value: string, origin: URL, lifetimeMilliseconds: number): string {
  const secure = origin.protocol === "https:";
  return `${admissionCookieName(origin)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(
    lifetimeMilliseconds / 1_000,
  )}${secure ? "; Secure" : ""}`;
}

function clearAdmissionCookie(origin: URL): Headers {
  const headers = new Headers();
  writeCookies(
    headers,
    `${admissionCookieName(origin)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${
      origin.protocol === "https:" ? "; Secure" : ""
    }`,
  );
  return headers;
}

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return null;
}

/** Matches `better-call`'s `parseCookies` + `getSignedCookie` decoding semantics. */
function readSignedCookieValue(header: string | null, name: string): string | null {
  if (!header) return null;
  let index = 0;
  while (index < header.length) {
    const eqIdx = header.indexOf("=", index);
    if (eqIdx === -1) break;
    let endIdx = header.indexOf(";", index);
    if (endIdx === -1) endIdx = header.length;
    else if (endIdx < eqIdx) {
      index = header.lastIndexOf(";", eqIdx - 1) + 1;
      continue;
    }
    const key = header.slice(index, eqIdx).trim();
    if (key === name) {
      let value = header.slice(eqIdx + 1, endIdx).trim();
      if (value.codePointAt(0) === 34) value = value.slice(1, -1);
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
    index = endIdx + 1;
  }
  return null;
}

/** Better Auth renews a sliding session once less than its lifetime minus `updateAge` (24h) is left. */
function sessionRenewalDue(expiresAt: Date, now: Date): boolean {
  return expiresAt.getTime() - idleSessionSeconds * 1_000 + 24 * 60 * 60 * 1_000 <= now.getTime();
}

/**
 * A browser's or a phone's sign-in, with which it comes back by itself after a switch. The desktop
 * app's window, a cookie without an Account grant, signs in through its account instead.
 */
function comesBackByItself(session: ExpressionBuilder<DatabaseSchema, "personalRemoteSessions">) {
  return session.or([
    session("personalRemoteSessions.delivery", "=", "header"),
    session("personalRemoteSessions.accountGrantId", "is not", null),
  ]);
}

/** Constant-time HMAC-SHA256 verification matching `better-call`'s signed cookie format. */
function verifySignedSessionToken(signedValue: string, secret: string): string | null {
  const signatureStartPos = signedValue.lastIndexOf(".");
  if (signatureStartPos < 1) return null;
  const token = signedValue.slice(0, signatureStartPos);
  const signature = signedValue.slice(signatureStartPos + 1);
  if (signature.length !== 44 || !signature.endsWith("=")) return null;
  const expected = createHmac("sha256", secret).update(token).digest("base64");
  const actualBuf = Buffer.from(signature, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.byteLength !== expectedBuf.byteLength) return null;
  return timingSafeEqual(actualBuf, expectedBuf) ? token : null;
}

/**
 * Reads what a managed native registration durably remembers about itself.
 *
 * A row written before this Host distinguished applications carries no
 * binding, and there was exactly one native client then: the desktop. Seeding
 * it that way is the migration, which is why it happens here at reconciliation
 * and never where a token is authenticated.
 */
function nativeOAuthRegistration(metadata: unknown): NativeOAuthRegistrationMetadata {
  const parsed = NativeOAuthRegistrationMetadataSchema.safeParse(metadata);
  return parsed.success ? parsed.data : { application: "desktop" };
}

/**
 * Drops authorization codes a client has outstanding. A code was issued
 * against the callback set the client had at the time, so once that set
 * changes — or the registration is retired — redeeming it would complete a
 * flow nobody would authorize again.
 */
async function invalidateNativeAuthorizations(
  transaction: Transaction<DatabaseSchema>,
  clientId: string,
  now: Date,
): Promise<void> {
  const pending = await transaction
    .selectFrom("authVerifications")
    .select(["id", "value"])
    .where("expiresAt", ">", now)
    .where("value", "like", `%${pendingNativeAuthorizationMarker}%`)
    .execute();
  const stale = pending
    .filter((candidate) => {
      let value: unknown;
      try {
        value = JSON.parse(candidate.value);
      } catch {
        return false;
      }
      const parsed = PendingNativeAuthorizationSchema.safeParse(value);
      return parsed.success && parsed.data.query.client_id === clientId;
    })
    .map((candidate) => candidate.id);
  if (stale.length === 0) return;
  await transaction.deleteFrom("authVerifications").where("id", "in", stale).execute();
}

async function sqlAdvisoryLock(
  transaction: Transaction<DatabaseSchema>,
  key: string,
): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(transaction);
}

function sqlJson<T>(value: T) {
  return sql<T>`${JSON.stringify(value)}::jsonb`;
}

function personalRemoteRouteIntact(
  remote:
    | {
        routeKind: string | null;
        routeGeneration: string | number | null;
        routeOrigin: string | null;
      }
    | undefined,
  state:
    | { mode: string | null; generation: string | number | null; routeOrigin: string | null }
    | undefined,
): boolean {
  return (
    remote !== undefined &&
    state !== undefined &&
    state.mode !== null &&
    state.mode !== "off" &&
    remote.routeKind === state.mode &&
    Number(remote.routeGeneration) === Number(state.generation) &&
    remote.routeOrigin === state.routeOrigin
  );
}

function managedOwnerSetupRefused(): OpensteerError {
  return new OpensteerError({
    code: "not_found",
    message: "This Home is set up by its Opensteer Account, not with a setup link",
    reason: "managed-home-setup-link-refused",
  });
}
