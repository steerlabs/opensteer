import {
  OpensteerError,
  type UserId,
  type RunnerId,
  type AgentGrant,
  type AuthSessionId,
  type DeploymentId,
} from "@opensteer/core";
import {
  agentConnectionAccessTokenMilliseconds,
  agentConnectionSignInWindowMilliseconds,
  type AgentConnectionStore,
  type HostedConsentOrder,
  type Company,
} from "@opensteer/database";
import type {
  AgentConnectionIdentityAtConsent,
  AgentDirectoryDocument,
} from "@opensteer/control-plane-protocol";
import { isIdentityStillVerified } from "@opensteer/database/agent-directory-verification";
import {
  agentConnectionConsentRefusals,
  agentConnectionLegacyMcpPath,
  agentConnectionMcpPath,
  agentConnectionResource,
  agentConnectionSignInStatusPath,
  agentConnectionVerificationChangedMessage,
  type AgentConnection,
  type AgentConnectionPendingSignIn,
  type AgentConnectionRoute,
  type AgentConnectionSignInStatus,
  type HostApiCommand,
} from "@opensteer/protocol";
import {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  sign,
  verify,
  timingSafeEqual,
  type KeyObject,
} from "node:crypto";
import { z } from "zod";
import { outsideName } from "@opensteer/shared/outsideName";
import {
  credentialHash,
  connectionCredentialPrefix,
  connectionRefreshPrefix,
  ConnectionAuthenticator,
} from "./connection-authenticator.js";
import {
  describeIdentity,
  resolveConsentIdentity,
  unverifiedConsentIdentity,
} from "./consent-identity.js";
import { ConnectionAttemptLog } from "./connection-attempts.js";

export const mcpResourcePath = agentConnectionMcpPath;
export const mcpLegacyResourcePath = agentConnectionLegacyMcpPath;
export const mcpIssuerPath = "/oauth/mcp";
export const mcpResourceMetadataPath = `/.well-known/oauth-protected-resource${agentConnectionMcpPath}`;
export const mcpLegacyResourceMetadataPath = `/.well-known/oauth-protected-resource${agentConnectionLegacyMcpPath}`;
export const mcpServerMetadataPath = "/.well-known/oauth-authorization-server/oauth/mcp";
export const mcpStatusPath = agentConnectionSignInStatusPath;
/** The scopes a client may name. Every connection may refresh, whichever it names. */
export const mcpScopes = ["opensteer", "offline_access"] as const;
/**
 * The cookie that binds a sign-in to the browser that started it. Only that browser may read the
 * sign-in's code and state, and only it may finish the sign-in. On HTTPS it is a `__Host-` cookie
 * (Secure, `Path=/`, no Domain), which no other site, a sibling under the same parent included,
 * can set; on a loopback Home, which is plain HTTP, it keeps this name, scoped to the sign-in path.
 */
export const mcpBrowserCookie = "opensteer_mcp_browser";
export const mcpSecureBrowserCookie = "__Host-opensteer_mcp_browser";
const consentTtl = 10 * 60_000;
/** How long a decided sign-in waits for the page that started it to finish it. */
const decidedTtl = 2 * 60_000;
/**
 * How long the starting browser keeps its binding: the whole time its sign-in may wait, then the
 * time a sign-in answered at its last moment waits to be finished.
 */
export const mcpBrowserCookieSeconds = (consentTtl + decidedTtl) / 1000;
const codeTtl = 60_000;
const intentTtl = 10 * 60_000;
const maximumPending = 1_000;
/**
 * Undecided sign-ins one client address may hold; a newer one from that address replaces its
 * oldest. A client id bounds nothing (anyone may register any), so it never evicts.
 */
const maximumPendingPerAddress = 3;
const maximumIntents = 16;
const maximumListed = 100;
/** Wrong codes an approval may try before the sign-in ends. */
const maximumCodeAttempts = 5;
/** How long one status request waits for an answer before it says "waiting". */
const statusWaitMs = 25_000;
const maximumWaitersPerRequest = 4;
const maximumWaitersPerAddress = 4;
const maximumWaiters = 256;
/** At most one notice that the waiting sign-ins changed, per this long. */
const noticeIntervalMs = 1_000;
const opaqueId = () => randomBytes(32).toString("base64url");
const opaquePattern = /^[A-Za-z0-9_-]{43}$/;
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;
const challengePattern = /^[A-Za-z0-9_-]{43}$/;
const RedirectValueSchema = z.string().min(1).max(2048);
const RedirectSchema = RedirectValueSchema.refine(validRedirect);
const ClientFields = {
  name: z.string().min(1).max(100),
  redirects: z.array(RedirectSchema).min(1).max(5),
};
/**
 * A registered client is named by the Deployment that signed it (v2), so it signs in at every
 * address Opensteer is reached at, before and after it moves. A v1 client named the issuer it
 * registered at, which stays accepted wherever this Deployment was reached before.
 */
const ClientSchema = z.discriminatedUnion("v", [
  z.object({ v: z.literal(1), issuer: z.string(), ...ClientFields }),
  z.object({ v: z.literal(2), deploymentId: z.string(), ...ClientFields }),
]);
type Client = z.infer<typeof ClientSchema>;
const defaultClientName = "MCP client";
/** A client's own name enters the Home clean, as every name from outside does. */
function sanitizeClientName(name: string): string {
  return outsideName(name, 100);
}
const RegistrationSchema = z.object({
  client_name: z
    .string()
    .transform(sanitizeClientName)
    .pipe(z.string().min(1).max(100))
    .default(defaultClientName),
  redirect_uris: z.array(z.string()).min(1).max(5),
});
/** Any well-formed scope is accepted, none or `offline_access` included; every grant is the same. */
const ScopeSchema = z
  .string()
  .max(2048)
  .regex(/^(?:[\x21\x23-\x5B\x5D-\x7E]+(?: [\x21\x23-\x5B\x5D-\x7E]+)*)?$/u)
  .optional();
const AuthorizationSchema = z.object({
  client_id: z.string().max(16_384),
  redirect_uri: RedirectSchema,
  response_type: z.literal("code"),
  code_challenge: z.string().regex(challengePattern),
  code_challenge_method: z.literal("S256"),
  resource: z.unknown().optional(),
  state: z.string().max(2048).optional(),
  scope: ScopeSchema,
});
const TokenSchema = z.object({
  grant_type: z.literal("authorization_code"),
  code: z.string().regex(challengePattern),
  client_id: z.string().max(16_384),
  redirect_uri: RedirectSchema,
  code_verifier: z.string().regex(verifierPattern),
  resource: z.unknown().optional(),
});
const RefreshSchema = z.object({
  grant_type: z.literal("refresh_token"),
  refresh_token: z.string().max(256),
  client_id: z.string().max(16_384),
  resource: z.unknown().optional(),
  scope: ScopeSchema,
});
type Authorization = Omit<z.infer<typeof AuthorizationSchema>, "resource"> & { resource: string };
interface Consent {
  /** The nonce the starting page holds; kept so the owner's apps can list and answer it. */
  readonly requestId: string;
  readonly authorization: Authorization;
  readonly client: Client;
  readonly origin: string;
  readonly route: AgentConnectionRoute;
  readonly createdAt: number;
  expiresAt: number;
  readonly identityAtConsent: AgentConnectionIdentityAtConsent;
  /** SHA-256 of the client ID: what the connection is bound to. */
  readonly clientFingerprint: string;
  /** The client address that started it: what the cap on waiting sign-ins counts. */
  readonly address: string;
  /** SHA-256 of the cookie of the browser that started it. */
  readonly browser: string;
  /** Shown only on the page that started it; an approval must carry it. */
  readonly code: string;
  codeAttempts: number;
  decision?: {
    userId: UserId;
    sessionId: AuthSessionId;
    fingerprint: string;
    connectionId: string | null;
  };
  approving?: boolean;
  verificationChanged?: boolean;
  /** The one redirect `complete` gives, minted once; repeating it gives the same. */
  completion?: string;
  readonly waiters: Set<() => void>;
}
interface Code {
  readonly authorization: Authorization;
  readonly connectionId: string;
  readonly origin: string;
  readonly expiresAt: number;
  /** The consent it finishes, which goes once the code is spent. */
  readonly consentKey: string;
}
/** The person chose to connect one agent (a directory id). */
interface Intent {
  readonly createdAt: number;
  readonly expiresAt: number;
  /** Sign-ins verified as that agent since: it is expected only while there is exactly one. */
  arrivals: number;
}
export class ConnectionOAuthError extends Error {
  readonly error: string;
  readonly status: number;
  constructor(error: string, status = 400) {
    super(error);
    this.error = error;
    this.status = status;
  }
}

interface ConnectionOAuthOptions {
  readonly deploymentId: DeploymentId;
  readonly store: AgentConnectionStore;
  readonly company: Pick<Company, "policy">;
  readonly signingKey: KeyObject;
  readonly verificationKey: KeyObject;
  /**
   * The secret a refresh's successor is derived from. It is the Opensteer's own, not this Host's
   * (`refreshSuccessorKey`), so it moves with the Opensteer: a refresh retried on the computer
   * Opensteer moved to, after its answer was lost on the one it left, gets the very same pair.
   * A direct access token is derived from it too (`createToken`), for the same reason.
   */
  readonly refreshKey: Buffer;
  /**
   * The public keys of the Host instances that ran this Deployment before it moved to this
   * computer: a client they registered keeps working, so its agent need not connect again.
   */
  readonly predecessorVerificationKeys?: readonly KeyObject[];
  /**
   * The addresses this Deployment was reached at besides the request's own (its own canonical
   * origin, its earlier Hosts'): a v1 client registered at one of them keeps signing in.
   */
  readonly formerOrigins?: readonly string[];
  readonly now?: () => number;
  readonly refreshHostedProfiles?: () => Promise<void>;
  readonly hostedProfileErased?: (id: string) => boolean;
  /** A managed main computer provisions its browsers through the Account. */
  readonly makeHostedProfile?: (
    userId: UserId,
    homeRunnerId: RunnerId | null,
    name: string,
    key: string,
  ) => Promise<HostedConsentOrder | null>;
  readonly onMaintenanceChanged?: () => void;
  /**
   * The waiting sign-ins or the connections changed on their own (one arrived, was decided or
   * expired, or an agent finished signing in). Called at most once a second.
   */
  readonly onPendingChanged?: () => void;
  /**
   * The Home revoked a connection itself, as the person's Disconnect does (one of its retired
   * refresh tokens came back): what follows a Disconnect's commit follows this.
   */
  readonly onRevoked?: (userId: UserId, connectionId: string) => void;
  /** How long one status request waits; tests shorten it. */
  readonly statusWaitMs?: number;
  /** Called once when a connection completes its very first authenticated MCP call. */
  readonly onFirstUse?: (userId: UserId) => void;
  /**
   * The Account-signed directory of known agents, from the Home's own Account origin. Absent when
   * the Home has none: every client is then shown as the name it gave itself.
   */
  readonly directory?: {
    issuer?: string;
    get(): Promise<AgentDirectoryDocument | null>;
    current(): AgentDirectoryDocument | null;
  };
}

/**
 * The refresh-successor secret, from the credential key and this Deployment's optional per-restore
 * derivation salt: the credential key travels in its sealed archive whenever it moves, while
 * Restore rotates the salt so replaying a post-backup token creation cannot mint the same bearer.
 */
export function refreshSuccessorKey(credentialKey: Buffer, derivationSalt?: string | null): Buffer {
  const mac = createHmac("sha256", credentialKey).update("opensteer/mcp-refresh-successor/v1");
  if (derivationSalt) mac.update("\0").update(derivationSalt);
  return mac.digest();
}

export class ConnectionOAuthRedirectError extends ConnectionOAuthError {
  readonly redirect: string;
  constructor(error: string, redirectUri: string, issuer: string, state: string | undefined) {
    super(error);
    const url = new URL(redirectUri);
    url.searchParams.set("error", error);
    url.searchParams.set("iss", issuer);
    if (state !== undefined) url.searchParams.set("state", state);
    this.redirect = url.toString();
  }
}

export class ConnectionOAuth {
  readonly authenticator: ConnectionAuthenticator;
  readonly attempts: ConnectionAttemptLog;
  readonly #consents = new Map<string, Consent>();
  /** Requests answered and sent back to the agent, so a late read says so instead of "expired". */
  readonly #answered = new Map<string, number>();
  readonly #codes = new Map<string, Code>();
  readonly #intents = new Map<string, Intent>();
  readonly #options: ConnectionOAuthOptions;
  #waiting = 0;
  /** Status requests held now, by the client address that sent each. */
  readonly #waitingByAddress = new Map<string, number>();
  #expiryTimer: ReturnType<typeof setTimeout> | null = null;
  #noticeTimer: ReturnType<typeof setTimeout> | null = null;
  #lastNotice = 0;
  constructor(options: ConnectionOAuthOptions) {
    this.#options = options;
    this.authenticator = new ConnectionAuthenticator(options.store, {
      company: options.company,
      onFirstUse: options.onFirstUse,
    });
    this.attempts = new ConnectionAttemptLog(() => this.#now());
  }
  get store() {
    return this.#options.store;
  }
  /** How many status requests are held for an answer right now. */
  get heldStatusRequests(): number {
    return this.#waiting;
  }
  #now() {
    return this.#options.now?.() ?? Date.now();
  }
  /** The company lets no agent connect here now. Those connected keep their place, and refresh. */
  #notAllowed(): boolean {
    return this.#options.company.policy?.only.has("agents") === true;
  }
  /** Tells the person's apps, at most once a second however many sign-ins move. */
  #notice() {
    if (this.#noticeTimer) return;
    this.#noticeTimer = setTimeout(
      () => {
        this.#noticeTimer = null;
        this.#lastNotice = Date.now();
        this.#options.onPendingChanged?.();
      },
      Math.max(0, this.#lastNotice + noticeIntervalMs - Date.now()),
    );
    this.#noticeTimer.unref();
  }
  /** Forgets a sign-in, waking the page that waits on it. */
  #drop(key: string, consent: Consent, answered: boolean) {
    this.#consents.delete(key);
    if (answered && this.#answered.size < maximumPending)
      this.#answered.set(key, this.#now() + consentTtl);
    for (const wake of consent.waiters) wake();
  }
  #sweep() {
    const now = this.#now();
    let unanswered = false;
    for (const [key, value] of this.#consents)
      if (value.expiresAt <= now && !value.approving) {
        if (!value.decision) unanswered = true;
        this.#drop(key, value, value.decision !== undefined);
      }
    for (const [key, value] of this.#codes) if (value.expiresAt <= now) this.#codes.delete(key);
    for (const [key, until] of this.#answered) if (until <= now) this.#answered.delete(key);
    for (const [key, value] of this.#intents) if (value.expiresAt <= now) this.#intents.delete(key);
    if (unanswered) this.#notice();
  }
  /** Wakes when the next undecided sign-in expires, so the owner's apps stop listing it. */
  #scheduleExpiry() {
    if (this.#expiryTimer) clearTimeout(this.#expiryTimer);
    this.#expiryTimer = null;
    let next = Infinity;
    for (const consent of this.#consents.values())
      if (!consent.decision) next = Math.min(next, consent.expiresAt);
    if (next === Infinity) return;
    this.#expiryTimer = setTimeout(
      () => {
        this.#expiryTimer = null;
        this.#sweep();
        this.#scheduleExpiry();
      },
      Math.min(Math.max(0, next - this.#now()) + 1, 2_147_483_647),
    );
    this.#expiryTimer.unref();
  }
  close() {
    if (this.#expiryTimer) clearTimeout(this.#expiryTimer);
    if (this.#noticeTimer) clearTimeout(this.#noticeTimer);
    this.#expiryTimer = this.#noticeTimer = null;
    for (const consent of this.#consents.values()) for (const wake of consent.waiters) wake();
    this.#consents.clear();
    this.#answered.clear();
    this.#codes.clear();
    this.#intents.clear();
    this.attempts.clear();
  }

  register(input: unknown) {
    const parsed = RegistrationSchema.safeParse(input);
    if (!parsed.success) throw new ConnectionOAuthError("invalid_client_metadata");
    const redirects = parsed.data.redirect_uris.filter(
      (uri) => RedirectSchema.safeParse(uri).success,
    );
    if (!redirects.length) throw new ConnectionOAuthError("invalid_client_metadata");
    const client: Client = {
      v: 2,
      deploymentId: this.#options.deploymentId,
      name: parsed.data.client_name,
      redirects,
    };
    const body = Buffer.from(JSON.stringify(client)).toString("base64url");
    const signature = sign(
      null,
      Buffer.from(`opensteer-mcp-client-v2.${body}`),
      this.#options.signingKey,
    ).toString("base64url");
    return {
      client_id: `${body}.${signature}`,
      client_name: client.name,
      redirect_uris: client.redirects,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    };
  }
  #client(clientId: string, origin: string): Client {
    const [body, signature, extra] = clientId.split(".");
    if (
      !body ||
      !signature ||
      extra ||
      clientId.length > 16_384 ||
      !/^[A-Za-z0-9_-]+$/.test(signature)
    )
      throw new ConnectionOAuthError("invalid_client");
    const signedAs = (version: 1 | 2) =>
      [this.#options.verificationKey, ...(this.#options.predecessorVerificationKeys ?? [])].some(
        (key) =>
          verify(
            null,
            Buffer.from(`opensteer-mcp-client-v${version}.${body}`),
            key,
            Buffer.from(signature, "base64url"),
          ),
      );
    try {
      const client = ClientSchema.parse(
        JSON.parse(Buffer.from(body, "base64url").toString("utf8")),
      );
      if (!signedAs(client.v)) throw new Error();
      if (client.v === 2 && client.deploymentId !== this.#options.deploymentId) throw new Error();
      if (
        client.v === 1 &&
        ![origin, ...(this.#options.formerOrigins ?? [])].some(
          (known) => client.issuer === known + mcpIssuerPath,
        )
      )
        throw new Error();
      return { ...client, name: sanitizeClientName(client.name) || defaultClientName };
    } catch {
      throw new ConnectionOAuthError("invalid_client");
    }
  }
  /**
   * Starts a sign-in in the browser that opened this, bound to it by `browser`, a new value for
   * its cookie minted for this sign-in alone (one the browser already sends is never reused): only
   * that browser may read its code and state, and only it may finish it. `address` is the client
   * address it came from, as far as the route it arrived by vouches for it.
   */
  async authorize(
    origin: string,
    input: unknown,
    address: string,
    route?: AgentConnectionRoute,
  ): Promise<{ readonly location: string; readonly browser: string }> {
    const boundary = AuthorizationSchema.pick({ client_id: true, state: true })
      .extend({ redirect_uri: RedirectValueSchema })
      .safeParse(input);
    if (!boundary.success) throw new ConnectionOAuthError("invalid_request");
    const client = this.#client(boundary.data.client_id, origin);
    if (!client.redirects.some((uri) => redirectMatches(uri, boundary.data.redirect_uri)))
      throw new ConnectionOAuthError("invalid_redirect_uri");
    const refusal = (error: string) =>
      new ConnectionOAuthRedirectError(
        error,
        boundary.data.redirect_uri,
        origin + mcpIssuerPath,
        boundary.data.state,
      );
    if (this.#notAllowed()) throw refusal("access_denied");
    const parsed = AuthorizationSchema.safeParse(input);
    if (!parsed.success) {
      const response = z
        .object({ response_type: z.unknown(), scope: z.unknown().optional() })
        .parse(input);
      throw refusal(
        response.response_type !== "code"
          ? "unsupported_response_type"
          : !ScopeSchema.safeParse(response.scope).success
            ? "invalid_scope"
            : "invalid_request",
      );
    }
    const resolvedRoute = route ?? routeKindForOrigin(origin);
    const resource = origin + mcpResourcePath;
    if (!matchesResource(parsed.data.resource, origin)) throw refusal("invalid_target");
    const authorization = { ...parsed.data, resource };
    const identity = resolveConsentIdentity({
      directory: (await this.#options.directory?.get()) ?? null,
      clientName: client.name,
      redirectUri: authorization.redirect_uri,
      now: () => this.#now(),
    });
    this.#sweep();
    const clientFingerprint = credentialHash(authorization.client_id);
    const own = [...this.#consents].filter(
      ([, consent]) => !consent.decision && !consent.approving && consent.address === address,
    );
    // An address that starts again abandons its oldest sign-in, so one address never holds more,
    // and no other caller (the same client id from elsewhere included) ends one it did not start.
    for (const [key, consent] of own.slice(
      0,
      Math.max(0, own.length + 1 - maximumPendingPerAddress),
    ))
      this.#drop(key, consent, false);
    if (this.#consents.size >= maximumPending)
      throw new ConnectionOAuthError("temporarily_unavailable", 503);
    const binding = opaqueId();
    const id = opaqueId();
    const now = this.#now();
    this.#consents.set(credentialHash(id), {
      requestId: id,
      authorization,
      client,
      origin,
      route: resolvedRoute,
      createdAt: now,
      expiresAt: now + consentTtl,
      identityAtConsent: identity,
      clientFingerprint,
      address,
      browser: credentialHash(binding),
      code: String(randomInt(0, 1_000_000)).padStart(6, "0"),
      codeAttempts: 0,
      waiters: new Set(),
    });
    if (identity.kind === "verified") {
      const intent = this.#intents.get(identity.directoryId);
      if (intent && intent.expiresAt > now) intent.arrivals += 1;
    }
    this.#scheduleExpiry();
    this.#notice();
    return {
      location: `/mcp-authorization?request=${id}&deploymentId=${this.#options.deploymentId}`,
      browser: binding,
    };
  }
  /**
   * Records that the owner just chose to connect `agent` (a directory id). For ten minutes, the
   * sign-in verified as it is expected while it is the only one to arrive. It approves nothing.
   */
  async expect(userId: UserId, agent: string): Promise<{ readonly expiresAt: string }> {
    await this.store.requireOwner(userId);
    this.#sweep();
    this.#intents.delete(agent);
    while (this.#intents.size >= maximumIntents)
      this.#intents.delete(this.#intents.keys().next().value!);
    const now = this.#now();
    this.#intents.set(agent, { createdAt: now, expiresAt: now + intentTtl, arrivals: 0 });
    this.#notice();
    return { expiresAt: new Date(now + intentTtl).toISOString() };
  }
  #expected(pending: Consent): boolean {
    const identity = this.#currentConsentIdentity(pending);
    if (identity.kind !== "verified") return false;
    const intent = this.#intents.get(identity.directoryId);
    return (
      intent !== undefined &&
      intent.expiresAt > this.#now() &&
      intent.createdAt <= pending.createdAt &&
      intent.arrivals === 1
    );
  }
  #find(requestId: string, origin?: string, browser?: string): Consent | null {
    const pending = this.#consents.get(credentialHash(requestId));
    if (
      !pending ||
      pending.expiresAt <= this.#now() ||
      (origin !== undefined && pending.origin !== origin)
    )
      return null;
    if (browser === undefined) return pending;
    const presented = Buffer.from(credentialHash(browser));
    const bound = Buffer.from(pending.browser);
    return opaquePattern.test(browser) &&
      presented.length === bound.length &&
      timingSafeEqual(presented, bound)
      ? pending
      : null;
  }
  #consent(requestId: string, origin?: string, browser?: string): Consent {
    const pending = this.#find(requestId, origin, browser);
    if (!pending) {
      const answered = (this.#answered.get(credentialHash(requestId)) ?? 0) > this.#now();
      throw new OpensteerError({
        code: "not_found",
        reason: answered
          ? agentConnectionConsentRefusals.answered
          : agentConnectionConsentRefusals.expired,
        message: answered
          ? "This agent connection request was already answered."
          : "This agent connection request expired. Start again from the agent.",
      });
    }
    return pending;
  }
  #currentConsentIdentity(pending: Consent): AgentConnectionIdentityAtConsent {
    const evidence = pending.identityAtConsent;
    if (evidence.kind === "unverified") return evidence;
    const directory = this.#options.directory?.current() ?? null;
    if (isIdentityStillVerified(evidence, directory)) return evidence;
    pending.verificationChanged = true;
    return unverifiedConsentIdentity(
      pending.authorization.redirect_uri,
      pending.client.name,
      directory,
      evidence.recordedAt,
    );
  }
  #view(requestId: string, pending: Consent) {
    const identity = this.#currentConsentIdentity(pending);
    return {
      requestId,
      clientName: pending.client.name,
      redirectUri: pending.authorization.redirect_uri,
      resource: pending.authorization.resource,
      expiresAt: new Date(pending.expiresAt).toISOString(),
      identityAtConsent: identity,
      identity: presentIdentity(identity),
      verificationSnapshot: verificationSnapshot(requestId, identity),
    };
  }

  async consent(requestId: string, userId: UserId) {
    await this.store.requireOwner(userId);
    const pending = this.#consent(requestId);
    // Keep the decision for completion and idempotent retries, but close the form immediately.
    if (pending.decision)
      throw new OpensteerError({
        code: "not_found",
        reason: agentConnectionConsentRefusals.answered,
        message: "This agent connection request was already answered.",
      });
    return this.#view(requestId, pending);
  }
  /** Sign-ins waiting for the owner's answer, oldest first, without their codes. */
  async pending(userId: UserId): Promise<AgentConnectionPendingSignIn[]> {
    await this.store.requireOwner(userId);
    this.#sweep();
    return [...this.#consents.values()]
      .filter((consent) => !consent.decision && !consent.approving)
      .sort((left, right) => left.createdAt - right.createdAt)
      .slice(0, maximumListed)
      .map((consent) => ({
        ...this.#view(consent.requestId, consent),
        createdAt: new Date(consent.createdAt).toISOString(),
        expected: this.#expected(consent),
      }));
  }
  /**
   * The owner's answer. Approving needs the sign-in's code, which only the page that started it
   * can read: that page sends it itself, any other device has the person type it. Five wrong
   * codes end the sign-in.
   */
  async decide(
    command: Extract<HostApiCommand, { type: "connection.authorize" }>,
    userId: UserId,
    sessionId: AuthSessionId,
  ) {
    // Only the Home's owner reads or answers a sign-in, a denial included.
    await this.store.requireOwner(userId);
    const key = credentialHash(command.requestId);
    const pending = this.#consent(command.requestId);
    const fingerprint = JSON.stringify(command.decision);
    if (pending.approving)
      throw new OpensteerError({
        code: "conflict",
        message: "This request is already being approved.",
      });
    if (pending.decision) {
      if (
        pending.decision.userId !== userId ||
        pending.decision.sessionId !== sessionId ||
        pending.decision.fingerprint !== fingerprint
      )
        throw new OpensteerError({
          code: "conflict",
          message: "This connection request has already been answered.",
        });
    } else {
      const decision = command.decision;
      if (decision.kind === "approve") {
        this.#checkCode(key, pending, decision.confirmationCode);
      }
      pending.approving = true;
      try {
        let connectionId: string | null = null;
        if (decision.kind === "approve") {
          const identity = this.#currentConsentIdentity(pending);
          const expected = verificationSnapshot(command.requestId, identity);
          if (
            decision.verificationSnapshot !== undefined
              ? decision.verificationSnapshot !== expected
              : pending.verificationChanged
          ) {
            throw new OpensteerError({
              code: "conflict",
              reason: agentConnectionConsentRefusals.verificationChanged,
              message: agentConnectionVerificationChangedMessage,
            });
          }
          const connection = await this.store.create({
            userId,
            label: decision.label,
            clientName: pending.client.name,
            accessMode: decision.accessMode,
            resource: agentConnectionResource[pending.route],
            // It becomes a connection only once the agent finishes signing in.
            expiresAt: new Date(this.#now() + agentConnectionSignInWindowMilliseconds),
            clientFingerprint: pending.clientFingerprint,
            redirectUri: pending.authorization.redirect_uri,
            identityAtConsent: identity,
            ...(this.#options.directory?.issuer
              ? { directoryIssuer: this.#options.directory.issuer }
              : {}),
            ...this.#browserGrant(userId, decision, key),
            sawSignInWarning: decision.sawSignInWarning === true,
          });
          connectionId = connection.id;
          this.#options.onMaintenanceChanged?.();
        }
        pending.decision = { userId, sessionId, fingerprint, connectionId };
        // The page that started it finishes it, wherever the person answered.
        pending.expiresAt = Math.max(pending.expiresAt, this.#now() + decidedTtl);
        for (const wake of pending.waiters) wake();
      } finally {
        pending.approving = false;
      }
      this.#scheduleExpiry();
      this.#notice();
    }
    return {
      type: "connection.authorize" as const,
      completionPath: completionPath(command.requestId),
    };
  }
  #checkCode(key: string, pending: Consent, presented: string | undefined) {
    if (presented === undefined)
      throw new OpensteerError({
        code: "conflict",
        reason: agentConnectionConsentRefusals.codeRequired,
        message: "Enter the code shown where this sign-in started.",
      });
    const expected = Buffer.from(pending.code);
    const given = Buffer.from(presented);
    if (given.length === expected.length && timingSafeEqual(given, expected)) return;
    pending.codeAttempts += 1;
    if (pending.codeAttempts >= maximumCodeAttempts) {
      this.#drop(key, pending, false);
      this.#scheduleExpiry();
      this.#notice();
      throw new OpensteerError({
        code: "not_found",
        reason: agentConnectionConsentRefusals.expired,
        message: "Too many wrong codes. Start connecting again from the agent.",
      });
    }
    throw new OpensteerError({
      code: "conflict",
      reason: agentConnectionConsentRefusals.codeMismatch,
      message: "That code doesn’t match. Check the page where this sign-in started.",
    });
  }
  /**
   * What the page that started a sign-in may learn, with its browser's cookie: its code while it
   * waits, where to finish it once answered on any device. With `wait` it holds the request for
   * an answer a short while, bounded per sign-in, per client `address` and in all. Anything else, a
   * browser without the cookie included, reads expired.
   */
  async status(
    requestId: string,
    origin: string,
    browser: string,
    wait: boolean,
    address: string,
    signal?: AbortSignal,
  ): Promise<AgentConnectionSignInStatus> {
    const read = (): AgentConnectionSignInStatus => {
      const pending = this.#find(requestId, origin, browser);
      if (!pending) return { status: "expired" };
      return pending.decision
        ? { status: "decided", completionPath: completionPath(requestId) }
        : {
            status: "waiting",
            code: pending.code,
            expiresAt: new Date(pending.expiresAt).toISOString(),
          };
    };
    const now = read();
    if (!wait || now.status !== "waiting") return now;
    const pending = this.#find(requestId, origin, browser)!;
    const fromAddress = this.#waitingByAddress.get(address) ?? 0;
    if (
      pending.waiters.size >= maximumWaitersPerRequest ||
      fromAddress >= maximumWaitersPerAddress ||
      this.#waiting >= maximumWaiters
    )
      throw new ConnectionOAuthError("slow_down", 429);
    this.#waiting += 1;
    this.#waitingByAddress.set(address, fromAddress + 1);
    try {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          pending.waiters.delete(wake);
          signal?.removeEventListener("abort", wake);
          resolve();
        };
        const timer = setTimeout(
          wake,
          Math.min(
            this.#options.statusWaitMs ?? statusWaitMs,
            Math.max(0, pending.expiresAt - this.#now()),
          ),
        );
        timer.unref?.();
        pending.waiters.add(wake);
        signal?.addEventListener("abort", wake, { once: true });
        if (signal?.aborted) wake();
      });
    } finally {
      this.#waiting -= 1;
      const left = (this.#waitingByAddress.get(address) ?? 1) - 1;
      if (left > 0) this.#waitingByAddress.set(address, left);
      else this.#waitingByAddress.delete(address);
    }
    return read();
  }
  /**
   * Sends the starting browser back to the agent with the answer. The code is minted once;
   * opening this again in that browser gives the same redirect until it is spent or expires.
   */
  complete(requestId: string, origin: string, browser: string): string {
    const pending = this.#consent(requestId, origin, browser);
    if (!pending.decision)
      throw new OpensteerError({
        code: "forbidden",
        message: "Approve this agent in Opensteer first.",
      });
    if (pending.completion) return pending.completion;
    this.#sweep();
    if (this.#codes.size >= maximumPending)
      throw new ConnectionOAuthError("temporarily_unavailable", 503);
    const redirect = new URL(pending.authorization.redirect_uri);
    redirect.searchParams.set("iss", origin + mcpIssuerPath);
    if (pending.authorization.state !== undefined)
      redirect.searchParams.set("state", pending.authorization.state);
    const expiresAt = this.#now() + codeTtl;
    if (pending.decision.connectionId === null) redirect.searchParams.set("error", "access_denied");
    else {
      const code = opaqueId();
      this.#codes.set(credentialHash(code), {
        authorization: pending.authorization,
        connectionId: pending.decision.connectionId,
        origin,
        expiresAt,
        consentKey: credentialHash(requestId),
      });
      redirect.searchParams.set("code", code);
    }
    pending.completion = redirect.toString();
    pending.expiresAt = expiresAt;
    return pending.completion;
  }
  browserForEdit(userId: UserId, connectionId: string, homeRunnerId: RunnerId | null) {
    const make = this.#options.makeHostedProfile;
    return {
      homeRunnerId,
      ...(make
        ? {
            refresh: this.#options.refreshHostedProfiles,
            erased: this.#options.hostedProfileErased,
            orderFor: (label: string) =>
              make(
                userId,
                homeRunnerId,
                `${outsideName(label, 110)}’s browser`,
                `edit-browser:${connectionId}`,
              ),
          }
        : {}),
    };
  }

  #browserGrant(
    userId: UserId,
    input: {
      label: string;
      grant: AgentGrant;
      newBrowser?: { homeRunnerId: RunnerId | null } | undefined;
    },
    key: string,
  ) {
    const { grant, newBrowser } = input;
    const make = this.#options.makeHostedProfile;
    if (newBrowser && make)
      return {
        grant,
        newBrowser: {
          ...newBrowser,
          order: () =>
            make(
              userId,
              newBrowser.homeRunnerId,
              `${outsideName(input.label, 110)}’s browser`,
              `consent-browser:${key}`,
            ),
        },
      };
    return { grant, newBrowser };
  }

  /**
   * Creates a direct access-token connection for an agent or script that cannot sign in with OAuth.
   * Both the connection id and bearer token are derived from the secret that moves with the
   * Opensteer (`refreshSuccessorKey`) and the idempotency key, so a retried command returns the
   * same token without storing raw secrets, on whichever computer the retry lands.
   */
  async createToken(
    userId: UserId,
    command: Extract<HostApiCommand, { type: "connection.token.create" }>,
  ): Promise<{
    readonly type: "connection.token.create";
    readonly connection: AgentConnection;
    readonly token: string;
  }> {
    const derived = (label: string) =>
      createHmac("sha256", this.#options.refreshKey).update(label).digest();
    const connectionId = `mcn_${uuidV8FromBytes(
      derived(`opensteer-mcp-direct-id-v2.${userId}.${command.idempotencyKey}`),
    )}`;
    const token =
      connectionCredentialPrefix +
      derived(`opensteer-mcp-direct-v2.${connectionId}`).toString("base64url");
    const { connection, created } = await this.store.createToken({
      userId,
      connectionId,
      label: command.label,
      accessMode: command.accessMode,
      ...this.#browserGrant(userId, command, connectionId),
      sawSignInWarning: command.sawSignInWarning === true,
      tokenHash: credentialHash(token),
    });
    if (created) {
      this.#options.onMaintenanceChanged?.();
      this.#notice();
    }
    return { type: "connection.token.create" as const, connection, token };
  }
  async exchange(origin: string, input: unknown, route?: AgentConnectionRoute) {
    const grant = z.object({ grant_type: z.string() }).safeParse(input);
    if (grant.success && grant.data.grant_type === "refresh_token")
      return this.#refresh(origin, input, route);
    // Spend a presented code before checking its binding, even on a failed exchange.
    const rawCode = z.object({ code: z.string().max(256) }).safeParse(input);
    const key = rawCode.success ? credentialHash(rawCode.data.code) : "";
    const pending = this.#codes.get(key);
    this.#codes.delete(key);
    if (pending) {
      const consent = this.#consents.get(pending.consentKey);
      if (consent) this.#drop(pending.consentKey, consent, true);
    }
    if (grant.success && grant.data.grant_type !== "authorization_code")
      throw new ConnectionOAuthError("unsupported_grant_type");
    const parsed = TokenSchema.safeParse(input);
    if (!parsed.success) throw new ConnectionOAuthError("invalid_grant");
    const token = parsed.data;
    this.#client(token.client_id, origin);
    if (
      !pending ||
      pending.expiresAt <= this.#now() ||
      pending.origin !== origin ||
      token.client_id !== pending.authorization.client_id ||
      token.redirect_uri !== pending.authorization.redirect_uri ||
      !equalChallenge(token.code_verifier, pending.authorization.code_challenge)
    )
      throw new ConnectionOAuthError("invalid_grant");
    if (!matchesResource(token.resource, origin)) throw new ConnectionOAuthError("invalid_target");
    if (this.#notAllowed()) throw new ConnectionOAuthError("invalid_grant");
    const tokens = issuedTokens(
      connectionCredentialPrefix + opaqueId(),
      connectionRefreshPrefix + opaqueId(),
    );
    if (!(await this.store.connect(pending.connectionId, tokens)))
      throw new ConnectionOAuthError("invalid_grant");
    this.#notice();
    return tokenResponse(tokens);
  }
  /**
   * A refresh token for a new pair. The pair is derived from the token presented, so a retry of
   * the same refresh, inside its short window, is given the very same pair again, on whichever
   * computer Opensteer is on by then.
   */
  async #refresh(origin: string, input: unknown, route?: AgentConnectionRoute) {
    const parsed = RefreshSchema.safeParse(input);
    if (!parsed.success) throw new ConnectionOAuthError("invalid_request");
    const token = parsed.data;
    if (!matchesResource(token.resource, origin)) throw new ConnectionOAuthError("invalid_target");
    this.#client(token.client_id, origin);
    if (!refreshPattern.test(token.refresh_token)) throw new ConnectionOAuthError("invalid_grant");
    const successor = this.#successor(token.refresh_token);
    const resolvedRoute = route ?? routeKindForOrigin(origin);
    const result = await this.store.refresh({
      presentedHash: credentialHash(token.refresh_token),
      clientFingerprint: credentialHash(token.client_id),
      resource: agentConnectionResource[resolvedRoute],
      successor,
    });
    if (result.kind === "reused") {
      this.#options.onRevoked?.(result.userId, result.connectionId);
      this.#notice();
    }
    if (result.kind !== "rotated" && result.kind !== "retried")
      throw new ConnectionOAuthError("invalid_grant");
    return tokenResponse(successor);
  }
  #successor(refreshToken: string) {
    // A keyed function of the token, known only to this Opensteer wherever it runs.
    const seed = createHmac("sha256", this.#options.refreshKey)
      .update(`opensteer-mcp-refresh-successor-v2.${refreshToken}`)
      .digest();
    const part = (label: string) =>
      createHash("sha256").update(label).update(seed).digest("base64url");
    return issuedTokens(
      connectionCredentialPrefix + part("access"),
      connectionRefreshPrefix + part("refresh"),
    );
  }
}
const refreshPattern = new RegExp(`^${connectionRefreshPrefix}[A-Za-z0-9_-]{43}$`);

function issuedTokens(accessToken: string, refreshToken: string) {
  return {
    accessToken,
    refreshToken,
    accessHash: credentialHash(accessToken),
    refreshHash: credentialHash(refreshToken),
  };
}
/**
 * Every grant is the same, whatever was asked for: Opensteer, refreshable until the connection
 * is disconnected or goes unused (RFC 6749 §3.3 lets the granted scope differ from the asked).
 */
function tokenResponse(tokens: ReturnType<typeof issuedTokens>) {
  return {
    access_token: tokens.accessToken,
    token_type: "Bearer",
    expires_in: Math.floor(agentConnectionAccessTokenMilliseconds / 1000),
    refresh_token: tokens.refreshToken,
    scope: mcpScopes.join(" "),
  };
}
function completionPath(requestId: string) {
  return `${mcpIssuerPath}/complete?request=${requestId}`;
}
function verificationSnapshot(
  requestId: string,
  identity: AgentConnectionIdentityAtConsent,
): string {
  return credentialHash(`${requestId}:${identity.kind}`);
}

/** The consent wording for a recorded identity, as the Host API carries it. */
export function presentIdentity(identity: AgentConnectionIdentityAtConsent) {
  const presentation = describeIdentity(identity);
  return { ...presentation, origins: [...presentation.origins] };
}

export function withConnectionIdentity(connection: AgentConnection): AgentConnection {
  return connection.identityAtConsent
    ? { ...connection, identity: presentIdentity(connection.identityAtConsent) }
    : connection;
}

function matchesResource(requested: unknown, origin: string): boolean {
  if (requested === undefined) return true;
  if (typeof requested !== "string") return false;
  const canonical = origin + mcpResourcePath;
  const legacy = origin + mcpLegacyResourcePath;
  return (
    requested === canonical ||
    requested === `${canonical}/` ||
    requested === legacy ||
    requested === `${legacy}/`
  );
}
function routeKindForOrigin(origin: string): AgentConnectionRoute {
  try {
    const url = new URL(origin);
    if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      return "local";
    }
  } catch {
    // Non-loopback origins are remote.
  }
  return "remote";
}
function uuidV8FromBytes(digest: Buffer): string {
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
function equalChallenge(verifier: string, challenge: string): boolean {
  const actual = Buffer.from(credentialHashBase64(verifier));
  const expected = Buffer.from(challenge);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function credentialHashBase64(value: string) {
  return Buffer.from(credentialHash(value), "hex").toString("base64url");
}
function validRedirect(value: string): boolean {
  if (value.includes("#")) return false;
  try {
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}
export function redirectMatches(registered: string, presented: string): boolean {
  if (!validRedirect(registered) || !validRedirect(presented)) return false;
  const left = new URL(registered),
    right = new URL(presented);
  if (left.protocol === "https:" || right.protocol === "https:") return registered === presented;
  return (
    left.protocol === right.protocol &&
    left.hostname === right.hostname &&
    left.pathname === right.pathname &&
    left.search === right.search
  );
}
