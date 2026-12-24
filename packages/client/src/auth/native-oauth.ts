import { AccountRuntimeOwner } from "./account-runtime-owner.js";
import { HostSignInOutcomeError } from "./host-sign-in-outcome.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { encodeBase64Url, decodeBase64Url } from "@opensteer/shared/base64url";
import { readBoundedJson } from "@opensteer/shared/boundedJson";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import {
  AccountSignInProviderSchema,
  IdentityEmailSchema,
  bareServiceOrigin,
  isSecureOrLoopbackOrigin,
  opensteerAccountDeleteOAuthScopes,
  opensteerAccountOAuthScopes,
  opensteerHostOAuthScopes,
  type AccountSignInProvider,
  type DeploymentId,
} from "@opensteer/core";
import {
  ControlPlaneAccountIdSchema,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import {
  HostDescriptorSchema,
  hostAuthorityIdentityMatches,
  hostKeyFingerprint,
  verifyHostIdentityProof,
} from "@opensteer/deployment-authority";
import {
  DesktopAccountAuthStateSchema,
  hasAsciiControl,
  type DesktopAccountAuthState,
} from "@opensteer/protocol/desktop";
import { z } from "zod";
import { ClientOperationError, unrefTimer } from "../connections/operation-error.js";
import type {
  DeploymentCatalogStore,
  AccountDeploymentConnectionSource,
  DeploymentConnection,
} from "../connections/deployment-catalog.js";
import { resolveConnection } from "../connections/connection-resolver.js";
import { usesHostNativeOAuth } from "../connections/home-address.js";
import type { HostCredentialProvider } from "../connections/host-attachment-fence.js";
import type { NativeOAuthIdentity } from "./oauth-identity.js";
import {
  AccountCredentialSchema,
  HostCredentialSchema,
  credentialStorageError,
  emptyProtectedAuthState,
  type AccountCredential,
  type HostCredential,
  type ProtectedAuthState,
  type ProtectedAuthStore,
} from "./protected-auth-store.js";

/**
 * The token endpoint answered and refused the grant. It is the one refresh
 * failure that says a credential is dead; a refresh that never got an answer
 * says nothing about the credential at all.
 */
class OAuthGrantRefusedError extends Error {}

/** The token endpoint answered without a verdict on the grant, so the credential stands. */
class OAuthTokenEndpointFailedError extends ClientOperationError {
  constructor() {
    super("The authorization server could not complete the token exchange.", "transient");
  }
}

// RFC 6749 §5.2: the verdicts that the grant or its client can never be used again.
const OAuthGrantRefusalSchema = z.object({ error: z.enum(["invalid_grant", "invalid_client"]) });

const authorizationFlowLifetimeMs = 5 * 60_000;
const accessTokenRefreshSkewMs = 60_000;
const idTokenExpiryHorizonMs = 5_000;
const maximumOAuthResponseBytes = 128 * 1_024;
const maximumPendingAuthorizationFlows = 8;
const defaultOAuthNetworkTimeoutMs = 30_000;
const accountAuthorizationExpiredDetail =
  "Your Opensteer account authorization expired. Sign in again.";
const accountUnreachableDetail =
  "Your Opensteer account couldn’t be reached. Check your connection and try again.";
const accountRenewalFailedDetail =
  "Your Opensteer account couldn’t renew your sign-in. Try again in a moment.";
const hostUnreachableDetail = "Opensteer couldn’t be reached. Check your connection and try again.";
const hostRenewalFailedDetail = "Opensteer couldn’t renew your sign-in. Try again in a moment.";
export const differentHomeDetail = "This address now answers as a different Opensteer.";
const revocationUnconfirmedDetail =
  "Signed out on this device. Opensteer couldn’t confirm the sign-in ended there too.";
const hostAuthorizationTimedOutDetail = "Authorization timed out. Sign in again.";

type BeforeAccountIdentityChange = (
  next: AccountDeploymentConnectionSource | null,
) => Promise<void>;

interface AccountSessions {
  removeAllAccountIdentities(): Promise<boolean | void>;
  removeOtherAccountIdentities(source: AccountDeploymentConnectionSource): Promise<void>;
}

type NativeOAuthFlow =
  | {
      readonly callback: string;
      readonly createdAt: number;
      readonly issuerOrigin: string;
      readonly generation: number;
      readonly kind: "account";
      /** Optional advice for the sign-in screen (`apple` or `google`); never identity. */
      readonly loginHint?: AccountSignInProvider;
      /**
       * The provider the person chose in the app (`apple` or `google`): the account server sends
       * the browser straight to that provider's own sign-in, with no page of choices between.
       * Never identity, and never set from a remembered hint.
       */
      readonly provider?: AccountSignInProvider;
      /**
       * Present only when the flow re-verifies one already signed-in subject.
       * The pinned subject is what the callback must return; the issuer is
       * already pinned by the flow's own `issuerOrigin`.
       */
      readonly reauthorization: {
        readonly subject: ControlPlaneAccountId;
        /** For "Confirm it's you" (`reverifyAccount`): the account's ordinary scopes. */
        readonly presence?: true;
      } | null;
      readonly state: string;
      readonly verifier: string;
    }
  | {
      readonly callback: string;
      readonly connection: DeploymentConnection;
      readonly createdAt: number;
      readonly signal: AbortSignal;
      readonly kind: "host";
      readonly accountIdentity: HostCredential["accountIdentity"];
      readonly state: string;
      readonly verifier: string;
    };

type HostNativeOAuthFlow = Extract<NativeOAuthFlow, { readonly kind: "host" }>;

type AccountAuthStateListener = (state: DesktopAccountAuthState) => void;
type OAuthFetch = (input: string, init: RequestInit) => Promise<Response>;

type HostOAuthStatus = "authorizing" | "error" | "signed-in" | "signed-out";

export interface HostOAuthState {
  readonly connection: DeploymentConnection;
  readonly detail: string | null;
  /** The attachment key this state belongs to, so no observer re-resolves it. */
  readonly key: string;
  readonly status: HostOAuthStatus;
  readonly viewLoginId?: string;
}

export interface HostEntryFence {
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

/**
 * One live Account authorization capability. Its signal is invalidated before
 * sign-out, identity replacement, or credential rejection starts destructive
 * cleanup, so Account-derived effects cannot commit after that boundary.
 */
interface AccountAuthorizationLease {
  readonly authorization: string;
  readonly issuer: string;
  readonly signal: AbortSignal;
  readonly subject: ControlPlaneAccountId;
}

/** Token authorization, independent of the team runtime and interactive entry attempts. */
interface AccountSession {
  readonly controller: AbortController;
  readonly credential: AccountCredential;
}

/** `failure`: why the sign-in this state ends never came back from the browser. */
type HostOAuthStateListener = (state: HostOAuthState, failure?: unknown) => void;

const OAuthTokenResponseSchema = z
  .object({
    access_token: z.string().min(16).max(65_536),
    expires_in: z.number().int().min(1).max(31_536_000),
    id_token: z.string().min(16).max(65_536).optional(),
    refresh_token: z.string().min(16).max(65_536).optional(),
    scope: z.string().min(1).max(4_096).optional(),
    token_type: z.string().refine((value) => value.toLowerCase() === "bearer"),
  })
  .passthrough();

// Only the result of an interrupted renewal can arrive after its access lifetime.
// Its rotated credential must be saved before another renewal can start.
const MobileRenewalSchema = OAuthTokenResponseSchema.extend({
  expires_in: z.number().int().min(0).max(31_536_000),
  refresh_token: z.string().min(16).max(65_536),
});

export class NativeOAuthManager implements HostCredentialProvider {
  readonly #beforeAccountIdentityChange: BeforeAccountIdentityChange;
  readonly #beforeAccountChange: () => Promise<void>;
  readonly #accountChangedHosts = new Set<string>();
  readonly #identityListeners = new Set<() => void>();
  readonly #onAccountIdentityChange: () => void;
  readonly #beforeHostChange: (connection: DeploymentConnection) => Promise<void>;
  readonly #accountOrigin: string | null;
  readonly #accountSessions: AccountSessions;
  readonly #catalog: Pick<DeploymentCatalogStore, "load" | "upsert" | "remove">;
  readonly #fetch: OAuthFetch;
  readonly #accountListeners = new Set<AccountAuthStateListener>();
  readonly #flowExpiries = new Map<string, () => void>();
  readonly #signedOutHosts = new Set<DeploymentId>();
  readonly #hostListeners = new Set<HostOAuthStateListener>();
  readonly #networkTimeoutMs: number;
  readonly #now: () => Date;
  readonly #oauth: NativeOAuthIdentity;
  readonly #openExternal: (url: string, callback?: string) => Promise<void>;
  readonly #pending = new Map<string, NativeOAuthFlow>();
  /** `reverifyAccount` waiters, by flow state: true once that fresh sign-in committed. */
  readonly #reverifying = new Map<string, (committed: boolean) => void>();
  readonly #randomBytes: (size: number) => Uint8Array;
  readonly #refreshes = new Map<string, Promise<string | null>>();
  readonly #scheduleExpiry: (callback: () => void, delayMilliseconds: number) => () => void;
  readonly #store: ProtectedAuthStore;
  #accountDetail: string | null = null;
  #accountCredentialRetained = false;
  /** The last account sign-in's failure to save what the account answered, as it was thrown. */
  #accountStorageFailure: ClientOperationError | null = null;
  #accountFlowGeneration = 0;
  #accountSession: AccountSession | null = null;
  #accountSignInProvider: AccountSignInProvider | null = null;
  #accountRuntime = new AccountRuntimeOwner(null);

  readonly accountRuntime = (): AccountRuntimeOwner => this.#accountRuntime;
  #pendingAccountWrite: AccountCredential | null = null;
  readonly #pendingHostWrites = new Map<DeploymentId, HostCredential>();
  #hostCredentials: readonly HostCredential[] = [];
  #hostDetails = new Map<string, string>();
  #disposed = false;
  readonly #hostControllers = new Map<DeploymentId, AbortController>();
  /** Homes that proved, in this app session, that their address still answers as them. */
  readonly #provenHomes = new Set<string>();
  #initialized = false;
  readonly #credentialMutations = new MutationQueue();
  /** What the last read of the saved credentials failed with; null once one succeeded. */
  #storageError: ClientOperationError | null = null;
  #storageRead: Promise<void> | null = null;
  #withholdAccount = false;

  constructor(options: {
    readonly beforeAccountIdentityChange?: BeforeAccountIdentityChange;
    readonly beforeAccountChange?: () => Promise<void>;
    readonly onAccountIdentityChange?: () => void;
    readonly beforeHostChange?: (connection: DeploymentConnection) => Promise<void>;
    readonly accountOrigin: URL | string | null;
    readonly accountSessions: AccountSessions;
    readonly catalog: Pick<DeploymentCatalogStore, "load" | "upsert" | "remove">;
    readonly fetch?: OAuthFetch;
    readonly now?: () => Date;
    readonly networkTimeoutMs?: number;
    readonly oauth: NativeOAuthIdentity;
    readonly openExternal: (url: string, callback?: string) => Promise<void>;
    readonly randomBytes?: (size: number) => Uint8Array;
    readonly scheduleExpiry?: (callback: () => void, delayMilliseconds: number) => () => void;
    readonly store: ProtectedAuthStore;
  }) {
    this.#beforeAccountIdentityChange =
      options.beforeAccountIdentityChange ?? (async () => undefined);
    this.#beforeAccountChange = options.beforeAccountChange ?? (async () => undefined);
    this.#onAccountIdentityChange = options.onAccountIdentityChange ?? (() => undefined);
    this.#beforeHostChange = options.beforeHostChange ?? (async () => undefined);
    this.#accountOrigin =
      options.accountOrigin === null
        ? null
        : bareServiceOrigin(options.accountOrigin, "OAuth issuer");
    this.#accountSessions = options.accountSessions;
    this.#catalog = options.catalog;
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#now = options.now ?? (() => new Date());
    this.#networkTimeoutMs = boundedOAuthNetworkTimeout(
      options.networkTimeoutMs ?? defaultOAuthNetworkTimeoutMs,
    );
    this.#oauth = options.oauth;
    this.#openExternal = options.openExternal;
    this.#randomBytes = options.randomBytes ?? secureRandomBytes;
    this.#scheduleExpiry =
      options.scheduleExpiry ??
      ((callback, delayMilliseconds) => {
        const timer = setTimeout(callback, delayMilliseconds);
        unrefTimer(timer);
        return () => clearTimeout(timer);
      });
    this.#store = options.store;
  }

  /**
   * `withholdAccount`: a Sign out on this device hasn't finished (the app saved that it began), so
   * the saved Account credential is not used again: the account stays signed out until that
   * sign-out finishes (`signOutAccount` removes the credential) or the person signs in here anew.
   */
  async initialize(options: { readonly withholdAccount?: boolean } = {}): Promise<void> {
    if (this.#initialized) return;
    this.#initialized = true;
    this.#withholdAccount = options.withholdAccount ?? false;
    // A failed read is a state the app starts in (`state`), and the next need reads again.
    await this.#readStorage().catch(() => undefined);
  }

  subscribe(listener: AccountAuthStateListener): () => void {
    this.#accountListeners.add(listener);
    return () => this.#accountListeners.delete(listener);
  }

  subscribeHostCredentials(listener: HostOAuthStateListener): () => void {
    this.#hostListeners.add(listener);
    return () => this.#hostListeners.delete(listener);
  }

  async state(): Promise<DesktopAccountAuthState> {
    this.#assertInitialized();
    await this.#ensureStorageReady().catch(() => undefined);
    return this.#accountState();
  }

  async #accountState(): Promise<DesktopAccountAuthState> {
    this.#expirePendingFlows();
    const accountPending = [...this.#pending.values()].some(({ kind }) => kind === "account");
    const accountIdentity = accountIdentityOf(this.#accountSession, this.#accountSignInProvider);
    const accountSignedIn = accountIdentity !== null;
    const storageDetail = this.#storageError?.message;
    return DesktopAccountAuthStateSchema.parse({
      // With no account service there is no sign-in to have failed to read, or to try again.
      account:
        this.#accountOrigin === null
          ? {
              available: false,
              detail: "Opensteer account sign-in isn't available yet.",
              identity: null,
              status: "signed-out",
            }
          : storageDetail
            ? { available: false, detail: storageDetail, identity: null, status: "error" }
            : accountPending
              ? {
                  available: true,
                  detail: "Complete authorization in your browser.",
                  identity: accountIdentity,
                  status: "authorizing",
                }
              : this.#accountDetail
                ? {
                    available: true,
                    detail: this.#accountDetail,
                    identity: accountIdentity,
                    status: accountSignedIn ? "signed-in" : "error",
                  }
                : {
                    available: true,
                    detail: null,
                    identity: accountIdentity,
                    status: accountSignedIn ? "signed-in" : "signed-out",
                  },
      schemaVersion: 2,
    });
  }

  hostCredentialState(connection: DeploymentConnection): HostOAuthState {
    this.#assertInitialized();
    this.#expirePendingFlows();
    const key = hostAttachmentKey(connection);
    const pending = [...this.#pending.values()].some(
      (flow) => flow.kind === "host" && hostAttachmentKey(flow.connection) === key,
    );
    const credential = this.#hostCredential(connection.authority.document.deploymentId);
    const detail =
      this.#storageError?.message ??
      this.#hostDetails.get(key) ??
      (this.#accountChangedHosts.has(connection.authority.document.deploymentId)
        ? "Changing your account signed this device out of Opensteer."
        : null) ??
      (credential && !credentialMatchesConnection(credential, connection)
        ? "Sign in again to keep using Opensteer here."
        : null);
    return {
      connection: structuredClone(connection),
      ...(credential?.viewLoginId ? { viewLoginId: credential.viewLoginId } : {}),
      detail: pending ? "Complete authorization in your browser." : detail,
      key,
      status: this.#storageError
        ? "error"
        : pending
          ? "authorizing"
          : credential && credentialMatchesConnection(credential, connection)
            ? "signed-in"
            : detail
              ? "error"
              : "signed-out",
    };
  }

  /** Local continuity only; never returns a credential or refreshes one. */
  hostViewLoginId(connection: DeploymentConnection): string | undefined {
    const credential = this.#hostCredential(connection.authority.document.deploymentId);
    return credential && credentialMatchesConnection(credential, connection)
      ? credential.viewLoginId
      : undefined;
  }

  accountViewLoginId(): string | undefined {
    return this.#accountSession?.credential.viewLoginId;
  }

  credentialStorageFailure(): ClientOperationError | null {
    return this.#storageError;
  }

  /**
   * Why the last account sign-in didn't end signed in, when the account answered and only
   * saving its answer on this device failed; null for any other outcome.
   */
  accountSignInStorageFailure(): ClientOperationError | null {
    return this.#accountStorageFailure;
  }

  async beginAccountSignIn(options?: {
    readonly loginHint?: AccountSignInProvider;
    readonly provider?: AccountSignInProvider;
  }): Promise<DesktopAccountAuthState> {
    const provider = AccountSignInProviderSchema.safeParse(options?.provider);
    const parsedHint = AccountSignInProviderSchema.safeParse(
      options?.provider ?? options?.loginHint,
    );
    return this.#beginAccountAuthorization(
      null,
      parsedHint.success ? parsedHint.data : undefined,
      undefined,
      provider.success ? provider.data : undefined,
    );
  }

  /** The account sign-in waiting in the browser, when one is. */
  #pendingAccountFlow(): Extract<NativeOAuthFlow, { readonly kind: "account" }> | null {
    this.#expirePendingFlows();
    for (const flow of this.#pending.values()) if (flow.kind === "account") return flow;
    return null;
  }

  /**
   * The address the waiting account sign-in opened, for a person who wants it in another browser;
   * null when none is waiting.
   */
  accountSignInUrl(): string | null {
    const flow = this.#pendingAccountFlow();
    if (!flow) return null;
    return authorizationUrl(
      accountEndpoints(flow.issuerOrigin),
      flow,
      accountAuthorizationScopes(flow),
      this.#oauth.clientId,
    );
  }

  /** Opens the waiting account sign-in in the browser again, for a tab that was closed or lost. */
  async reopenAccountSignIn(): Promise<void> {
    const flow = this.#pendingAccountFlow();
    const url = this.accountSignInUrl();
    if (!flow || !url) throw new Error("No sign-in is waiting in your browser.");
    await this.#openExternal(url, flow.callback);
  }

  async beginAccountReauthorization(): Promise<DesktopAccountAuthState> {
    await this.#ensureStorageReady();
    if (this.#accountOrigin === null) {
      throw new Error("Opensteer account sign-in isn't available yet.");
    }
    const session = this.#accountSession;
    if (!session) {
      throw new Error("Sign in to your Opensteer account before verifying it again.");
    }
    return this.#beginAccountAuthorization({ subject: session.credential.subject });
  }

  /**
   * "Confirm it's you" where this computer cannot prompt (a Mac without Touch ID): the person
   * signs in to the same Opensteer account again in the system browser (`prompt=login`,
   * `max_age=0`, its `auth_time` checked), with the account's ordinary scopes. Resolves true once
   * that fresh sign-in committed; false when it ended any other way (failed, replaced by another
   * sign-in, expired) or no account is signed in here.
   */
  async reverifyAccount(): Promise<boolean> {
    await this.#ensureStorageReady();
    const session = this.#accountSession;
    if (this.#accountOrigin === null || !session) return false;
    let committed: Promise<boolean> = Promise.resolve(false);
    await this.#beginAccountAuthorization(
      { subject: session.credential.subject, presence: true },
      undefined,
      (state) => {
        committed = new Promise((resolve) => this.#reverifying.set(state, resolve));
      },
    );
    return committed;
  }

  #settleReverify(state: string, committed: boolean): void {
    const settle = this.#reverifying.get(state);
    this.#reverifying.delete(state);
    settle?.(committed);
  }

  /**
   * Opens a browser flow. Only the flow fence advances here: the live Account
   * session keeps working until a callback actually commits a new identity.
   */
  async #beginAccountAuthorization(
    reauthorization: Extract<NativeOAuthFlow, { readonly kind: "account" }>["reauthorization"],
    loginHint?: AccountSignInProvider,
    /** Told the flow's state before the browser opens, so its answer cannot arrive first. */
    started?: (state: string) => void,
    provider?: AccountSignInProvider,
  ): Promise<DesktopAccountAuthState> {
    await this.#beforeAccountChange();
    await this.#assertStorageWritable();
    if (this.#accountOrigin === null) {
      throw new Error("Opensteer account sign-in isn't available yet.");
    }
    this.#accountDetail = null;
    this.#accountStorageFailure = null;
    this.#removePending((flow) => flow.kind === "account");
    const flow: NativeOAuthFlow = {
      callback: this.#oauth.accountCallback,
      createdAt: this.#now().getTime(),
      generation: this.#advanceAccountFlowGeneration(),
      issuerOrigin: this.#accountOrigin,
      kind: "account",
      ...(loginHint ? { loginHint } : {}),
      ...(provider ? { provider } : {}),
      reauthorization,
      state: this.#newState(),
      verifier: this.#randomValue(64),
    };
    started?.(flow.state);
    await this.#begin(
      flow,
      accountEndpoints(this.#accountOrigin),
      accountAuthorizationScopes(flow),
    );
    return this.state();
  }

  /** A Home at its own address's own sign-in, in the system browser. */
  async beginHostSignIn(
    connectionInput: DeploymentConnection,
    entry = this.hostEntryFence(connectionInput.authority.document.deploymentId, true),
  ): Promise<HostOAuthState> {
    const connection = structuredClone(connectionInput);
    if (!usesHostNativeOAuth(connection)) {
      throw new Error("Only a Home at its own address uses deployment-native OAuth.");
    }
    // Claimed before the first await. Protected storage can take long enough
    // for a person to leave the flow, and only this fence sees that boundary.
    entry.assertCurrent();
    const accountIdentity = this.#currentAccountIdentity();
    await this.resumeHostSignIn(connection);
    entry.assertCurrent();
    await this.#beforeHostChange(connection);
    await this.#assertStorageWritable();
    entry.assertCurrent();
    await this.#proveSameHome(connection);
    entry.assertCurrent();
    const key = hostAttachmentKey(connection);
    this.#hostDetails.delete(key);
    this.#removePending(
      (flow) => flow.kind === "host" && hostAttachmentKey(flow.connection) === key,
    );
    const flow: NativeOAuthFlow = {
      callback: this.#oauth.hostCallback,
      connection,
      createdAt: this.#now().getTime(),
      signal: entry.signal,
      kind: "host",
      accountIdentity,
      state: this.#newState(),
      verifier: this.#randomValue(64),
    };
    await this.#begin(
      flow,
      hostEndpoints(connection.authority.document.canonicalOrigin),
      opensteerHostOAuthScopes,
    );
    return this.hostCredentialState(connection);
  }

  subscribeAccountIdentityChanges(listener: () => void): () => void {
    this.#identityListeners.add(listener);
    return () => {
      this.#identityListeners.delete(listener);
    };
  }

  hostEntryFence(deploymentId: DeploymentId, claim = false): HostEntryFence {
    this.#accountRuntime.assertCurrent();
    if (claim) this.#advanceHostEntry(deploymentId);
    let controller = this.#hostControllers.get(deploymentId);
    if (!controller) this.#hostControllers.set(deploymentId, (controller = new AbortController()));
    // The Account owns these controllers directly. Every reader observes the
    // same signal, including cleanup that only checks it after an await.
    const signal = controller.signal;
    return { signal, assertCurrent: () => signal.throwIfAborted() };
  }

  isHostSignInSuppressed(connection: DeploymentConnection): boolean {
    return this.#signedOutHosts.has(connection.authority.document.deploymentId);
  }

  async resumeHostSignIn(
    connection: DeploymentConnection,
    entry = this.hostEntryFence(connection.authority.document.deploymentId),
  ): Promise<void> {
    entry.assertCurrent();
    await this.#mutateCredentials(async () => {
      entry.assertCurrent();
      this.#signedOutHosts.delete(connection.authority.document.deploymentId);
      await this.#store.setHostSignOutSuppression?.(
        connection.authority.document.deploymentId,
        false,
      );
    });
  }

  /**
   * A Home at its own address signs its owner in with its native OAuth: a held
   * credential answers at once, and only an interactive call opens the browser.
   */
  async signInHome(connection: DeploymentConnection, interactive = true): Promise<HostOAuthState> {
    if (!usesHostNativeOAuth(connection))
      throw new Error("Only a Home at its own address signs in here.");
    if (await this.authorizationHeader(connection)) return this.hostCredentialState(connection);
    if (!interactive) throw new HostSignInOutcomeError({ status: "sign-in-required" });
    const deploymentId = connection.authority.document.deploymentId;
    const entry = this.hostEntryFence(deploymentId, true);
    let stop = () => {};
    let stopAbort = () => {};
    const ended = new Promise<HostOAuthState>((resolve, reject) => {
      let authorizing = false;
      stop = this.subscribeHostCredentials((state, failure) => {
        if (state.connection.authority.document.deploymentId !== deploymentId) return;
        if (state.status === "authorizing") authorizing = true;
        else if (authorizing && failure !== undefined) reject(failure);
        else if (authorizing) resolve(state);
      });
    });
    try {
      const final = await Promise.race([
        this.beginHostSignIn(connection, entry).then((begun) =>
          begun.status === "authorizing" ? ended : begun,
        ),
        ended,
        new Promise<never>((_resolve, reject) => {
          const abort = () => reject(entry.signal.reason);
          stopAbort = () => entry.signal.removeEventListener("abort", abort);
          if (entry.signal.aborted) abort();
          else entry.signal.addEventListener("abort", abort, { once: true });
        }),
      ]);
      if (final.status !== "signed-in")
        throw new ClientOperationError(
          final.detail ?? "Signing in didn’t finish. Try again.",
          "blocked",
        );
      return final;
    } finally {
      stop();
      stopAbort();
    }
  }

  /** Stops one Deployment's pending or exchanging browser authorization. */
  abandonHostSignIn(deploymentId: DeploymentId): void {
    if (!this.#initialized || this.#disposed) return;
    const belongsToDeployment = (flow: NativeOAuthFlow): boolean =>
      flow.kind === "host" && flow.connection.authority.document.deploymentId === deploymentId;
    const abandoned: HostNativeOAuthFlow[] = [];
    for (const flow of this.#pending.values()) {
      if (flow.kind === "host" && belongsToDeployment(flow)) abandoned.push(flow);
    }
    this.#advanceHostEntry(deploymentId);
    this.#removePending(belongsToDeployment);
    for (const flow of abandoned) {
      this.#hostDetails.delete(hostAttachmentKey(flow.connection));
      this.#emitHost(flow.connection);
    }
  }

  async handleCallback(rawUrl: string): Promise<boolean> {
    this.#assertInitialized();
    this.#expirePendingFlows();
    const callback = parseOAuthCallback(rawUrl, this.#oauth);
    if (!callback) return false;
    const flow = this.#pending.get(callback.state);
    if (!flow || flow.callback !== callback.callback) return true;
    this.#pending.delete(callback.state); // Consume before any network work: codes are single-use.
    this.#clearFlowExpiry(callback.state);
    let committedAccount = false;
    let uncommittedCredential:
      | {
          readonly endpoints: OAuthEndpoints;
          readonly refreshToken: string;
          readonly resource: string;
        }
      | undefined;
    try {
      const expectedIssuer =
        flow.kind === "account"
          ? flow.issuerOrigin
          : flow.connection.authority.document.canonicalOrigin;
      if (callback.issuer !== expectedIssuer) {
        throw new Error("The authorization callback issuer did not match the requested service.");
      }
      if (callback.error) {
        throw new Error(
          callback.error === "access_denied"
            ? "Authorization was denied."
            : "Authorization could not be completed.",
        );
      }
      if (!callback.code) throw new Error("The authorization callback did not include a code.");
      if (flow.kind === "account") {
        const tokens = await this.#exchangeAuthorizationCode(
          accountEndpoints(flow.issuerOrigin),
          flow.callback,
          flow.verifier,
          callback.code,
          flow.issuerOrigin,
          accountAuthorizationScopes(flow),
        );
        const { idToken, ...credentialTokens } = tokens;
        // Claimed from here on: every later failure must revoke it remotely.
        uncommittedCredential = {
          endpoints: accountEndpoints(flow.issuerOrigin),
          refreshToken: credentialTokens.refreshToken,
          resource: flow.issuerOrigin,
        };
        if (!idToken) {
          throw new Error("The Account authorization server omitted an ID token.");
        }
        const identity = accountIdentityFromIdToken({
          clientId: this.#oauth.clientId,
          idToken,
          issuer: flow.issuerOrigin,
          now: this.#now(),
          reauthorizedAfter: flow.reauthorization ? flow.createdAt : null,
        });
        if (flow.reauthorization && identity.subject !== flow.reauthorization.subject) {
          throw new Error(
            "That verification returned a different Opensteer account. Sign out before switching accounts.",
          );
        }
        const previousCredential = this.#accountSession?.credential ?? null;
        const credential = AccountCredentialSchema.parse({
          ...credentialTokens,
          // Confirming it's the person signed in here is no new sign-in: what this device keeps
          // under that one stays its own.
          viewLoginId:
            (flow.reauthorization ? previousCredential?.viewLoginId : undefined) ??
            globalThis.crypto.randomUUID(),
          ...(identity.email ? { email: identity.email } : {}),
          issuerOrigin: flow.issuerOrigin,
          subject: identity.subject,
        });
        const committed = await this.#mutateCredentials(async () => {
          if (!this.#isFlowCurrent(flow)) return false;
          if (
            !previousCredential ||
            previousCredential.issuerOrigin !== credential.issuerOrigin ||
            previousCredential.subject !== credential.subject
          ) {
            this.#accountSession?.controller.abort(new Error("The Account identity changed."));
            this.#replaceAccountRuntime({
              issuer: credential.issuerOrigin,
              subject: credential.subject,
            });
            void this.#emitAccount();
            await this.#beforeAccountIdentityChange(accountSource(credential));
            if (!this.#isFlowCurrent(flow)) return false;
          }
          await this.#accountSessions.removeOtherAccountIdentities(accountSource(credential));
          this.#adoptHostCredentials((await this.#store.setAccount(credential)).hosts);
          // Committing the new identity is what ends the previous one.
          this.#replaceAccountSession(newAccountSession(credential));
          this.#accountDetail = null;
          return true;
        });
        if (!committed) {
          await this.#revokeLateCredential(
            accountEndpoints(flow.issuerOrigin),
            credential.refreshToken,
            flow.issuerOrigin,
          );
          uncommittedCredential = undefined;
        } else {
          uncommittedCredential = undefined;
          committedAccount = true;
          if (
            previousCredential &&
            previousCredential.issuerOrigin === flow.issuerOrigin &&
            previousCredential.refreshToken !== credential.refreshToken
          ) {
            void this.#revokeLateCredential(
              accountEndpoints(flow.issuerOrigin),
              previousCredential.refreshToken,
              flow.issuerOrigin,
            );
          }
        }
      } else {
        const origin = flow.connection.authority.document.canonicalOrigin;
        const tokens = await this.#exchangeAuthorizationCode(
          hostEndpoints(origin),
          flow.callback,
          flow.verifier,
          callback.code,
          origin,
          opensteerHostOAuthScopes,
        );
        const { idToken: _idToken, ...credentialTokens } = tokens;
        const credential = HostCredentialSchema.parse({
          ...credentialTokens,
          accountIdentity: flow.accountIdentity,
          viewLoginId: globalThis.crypto.randomUUID(),
          canonicalOrigin: origin,
          deploymentId: flow.connection.authority.document.deploymentId,
          hostInstanceId: flow.connection.authority.document.hostInstanceId,
          hostKeyFingerprint: hostKeyFingerprint(flow.connection.authority.publicKey.spki),
        });
        uncommittedCredential = {
          endpoints: hostEndpoints(origin),
          refreshToken: credential.refreshToken,
          resource: origin,
        };
        const committed = await this.#mutateCredentials(async () => {
          if (!this.#isFlowCurrent(flow)) return false;
          const state = await this.#store.setHost(credential);
          this.#pendingHostWrites.delete(credential.deploymentId);
          this.#adoptHostCredentials(state.hosts);
          if (!this.#isFlowCurrent(flow)) {
            this.#adoptHostCredentials(
              (await this.#store.clearHost(credential.deploymentId)).hosts,
            );
            return false;
          }
          this.#hostDetails.delete(hostAttachmentKey(flow.connection));
          this.#accountChangedHosts.delete(credential.deploymentId);
          return true;
        });
        if (committed) {
          uncommittedCredential = undefined;
        } else {
          await this.#revokeLateCredential(hostEndpoints(origin), credential.refreshToken, origin);
          uncommittedCredential = undefined;
        }
      }
    } catch (error) {
      if (uncommittedCredential) {
        await this.#revokeLateCredential(
          uncommittedCredential.endpoints,
          uncommittedCredential.refreshToken,
          uncommittedCredential.resource,
        );
      }
      if (flow.kind === "account" && this.#accountSession?.controller.signal.aborted)
        this.#replaceAccountSession(null);
      const detail = publicError(error, "Authorization could not be completed.");
      if (this.#isFlowCurrent(flow)) {
        if (flow.kind === "account") {
          this.#accountDetail = detail;
          this.#accountStorageFailure = credentialStorageFailureOf(error);
        } else this.#hostDetails.set(hostAttachmentKey(flow.connection), detail);
      }
    }
    if (flow.kind === "account") {
      // Committed only if this flow's sign-in is now the account's session.
      this.#settleReverify(callback.state, committedAccount);
      await this.#emitAccount();
    } else this.#emitHost(flow.connection);
    return true;
  }

  async authorizationHeader(connection: DeploymentConnection): Promise<string | null> {
    // Personal connections ride the partition session cookie, so they must
    // never also carry a self-hosted bearer token; only a Home at its own
    // address signs in here. Answered before the saved credentials are read:
    // this computer's own Opensteer opens whatever became of them.
    if (!usesHostNativeOAuth(connection)) return null;
    await this.#ensureStorageReady();
    const owner = this.#accountRuntime;
    await owner.run(() => this.#retryCredentialWrite(connection.authority.document.deploymentId));
    const credential = this.#hostCredential(connection.authority.document.deploymentId);
    if (!credential || !credentialMatchesConnection(credential, connection)) {
      return null;
    }
    await this.#proveSameHome(connection);
    if (
      Date.parse(credential.accessTokenExpiresAt) >
      this.#now().getTime() + accessTokenRefreshSkewMs
    ) {
      return `Bearer ${credential.accessToken}`;
    }
    return this.#refreshHostCredential(connection, credential);
  }

  /** Refreshes Host-native OAuth only after the Host returned an actual 401. */
  async recoverHostAuthorization(
    connection: DeploymentConnection,
    rejectedAuthorization?: string | null,
  ): Promise<boolean> {
    const refreshed = await this.refreshHostAuthorization(connection, rejectedAuthorization);
    return refreshed !== null && refreshed !== rejectedAuthorization;
  }

  async refreshHostAuthorization(
    connection: DeploymentConnection,
    rejectedAuthorization?: string | null,
  ): Promise<string | null> {
    if (!usesHostNativeOAuth(connection)) return null;
    await this.#ensureStorageReady();
    const credential = this.#hostCredential(connection.authority.document.deploymentId);
    if (!credential || !credentialMatchesConnection(credential, connection)) return null;
    if (
      rejectedAuthorization !== undefined &&
      rejectedAuthorization !== `Bearer ${credential.accessToken}`
    )
      return this.authorizationHeader(connection);
    return this.#refreshHostCredential(connection, credential);
  }

  /**
   * A saved Home at its own address signs a fresh nonce with the key saved for
   * it before this app sends it anything: the address may now be served by a
   * different Opensteer, which must receive no refresh token, bearer or sign-in.
   */
  async #proveSameHome(connection: DeploymentConnection): Promise<void> {
    if (!usesHostNativeOAuth(connection)) return;
    const saved = connection.authority;
    const key = `${saved.document.deploymentId}:${saved.publicKey.spki}:${saved.document.canonicalOrigin}`;
    if (this.#provenHomes.has(key)) return;
    const nonce = encodeBase64Url(this.#randomBytes(32));
    const endpoint = `${new URL("/.well-known/opensteer", saved.document.canonicalOrigin).href}?proof=${nonce}`;
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new Error("The server timed out.")),
      this.#networkTimeoutMs,
    );
    unrefTimer(timeout);
    let body: unknown;
    try {
      const response = await this.#fetch(endpoint, {
        cache: "no-store",
        credentials: "omit",
        headers: { accept: "application/json" },
        method: "GET",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`The server answered ${response.status}.`);
      body = await readBoundedJson(response, boundedJsonOptions);
    } catch (error) {
      throw new ClientOperationError(hostUnreachableDetail, "transient", { cause: error });
    } finally {
      clearTimeout(timeout);
    }
    const descriptor = HostDescriptorSchema.safeParse(body);
    const proof = descriptor.success ? descriptor.data.identityProof : undefined;
    if (
      !proof ||
      proof.nonce !== nonce ||
      !verifyHostIdentityProof({ saved, nonce, signature: proof.signature })
    )
      throw new ClientOperationError(differentHomeDetail, "blocked");
    this.#provenHomes.add(key);
  }

  async #refreshHostCredential(
    connection: DeploymentConnection,
    credential: HostCredential,
  ): Promise<string | null> {
    await this.#proveSameHome(connection);
    const deploymentId = connection.authority.document.deploymentId;
    const key = hostAttachmentKey(connection);
    const owner = this.#accountRuntime;
    return this.#serializedRefresh(`host:${deploymentId}:${credential.refreshToken}`, async () => {
      const current = this.#hostCredential(deploymentId);
      if (
        !current ||
        current.refreshToken !== credential.refreshToken ||
        !credentialMatchesConnection(current, connection)
      ) {
        return null;
      }
      let refreshed: OAuthCredentialFields;
      try {
        refreshed = await this.#refreshCredential(
          hostEndpoints(credential.canonicalOrigin),
          credential.refreshToken,
          credential.canonicalOrigin,
          opensteerHostOAuthScopes,
        );
      } catch (error) {
        // As for the Account: an unanswered refresh keeps the credential.
        if (error instanceof OAuthGrantRefusedError) {
          owner.assertCurrent();
          await this.#mutateCredentials(async () => {
            owner.assertCurrent();
            if (this.#hostCredential(deploymentId)?.refreshToken !== credential.refreshToken)
              return;
            this.#pendingHostWrites.delete(deploymentId);
            this.#hostCredentials = this.#hostCredentials.filter(
              (host) => host.deploymentId !== deploymentId,
            );
            this.#adoptHostCredentials((await this.#store.clearHost(deploymentId)).hosts);
          });
          this.#emitHost(connection);
          return null;
        }
        throw new ClientOperationError(
          error instanceof OAuthTokenEndpointFailedError
            ? hostRenewalFailedDetail
            : hostUnreachableDetail,
          "transient",
          { cause: error },
        );
      }
      let next: HostCredential;
      try {
        next = HostCredentialSchema.parse({ ...credential, ...refreshed });
      } catch {
        return null;
      }
      const committed = await this.#mutateCredentials(async () => {
        if (
          owner.signal.aborted ||
          this.#hostCredential(deploymentId)?.refreshToken !== credential.refreshToken
        ) {
          return false;
        }
        let state: ProtectedAuthState | undefined;
        try {
          state = await this.#store.setHost(next);
        } catch {
          // Rotation already invalidated the old token; storage cannot undo it.
        }
        if (
          owner.signal.aborted ||
          this.#hostCredential(deploymentId)?.refreshToken !== credential.refreshToken
        ) {
          return false;
        }
        this.#pendingHostWrites.delete(deploymentId);
        if (state) this.#adoptHostCredentials(state.hosts);
        else {
          this.#hostCredentials = [
            ...this.#hostCredentials.filter((candidate) => candidate.deploymentId !== deploymentId),
            next,
          ];
          this.#pendingHostWrites.set(deploymentId, next);
        }
        this.#hostDetails.delete(key);
        return true;
      });
      if (!committed) {
        await this.#revokeLateCredential(
          hostEndpoints(credential.canonicalOrigin),
          next.refreshToken,
          credential.canonicalOrigin,
        );
        return null;
      }
      this.#emitHost(connection);
      return `Bearer ${next.accessToken}`;
    });
  }

  async accountAuthorizationHeader(): Promise<string | null> {
    const session = await this.#usableAccountSession();
    return session ? `Bearer ${session.credential.accessToken}` : null;
  }

  async accountAuthorizationLease(): Promise<AccountAuthorizationLease | null> {
    const session = await this.#usableAccountSession();
    if (!session) return null;
    return {
      authorization: `Bearer ${session.credential.accessToken}`,
      issuer: session.credential.issuerOrigin,
      signal: session.controller.signal,
      subject: session.credential.subject,
    };
  }

  accountIdentity(): {
    readonly email?: string;
    readonly issuer: string;
    readonly signInProvider?: AccountSignInProvider;
    readonly subject: ControlPlaneAccountId;
  } | null {
    this.#assertInitialized();
    return accountIdentityOf(this.#accountSession, this.#accountSignInProvider);
  }

  /** Records the sign-in provider reported by `/v1/account/profile` for the live session. */
  async setAccountSignInProvider(
    identity: { readonly issuer: string; readonly subject: ControlPlaneAccountId },
    provider: AccountSignInProvider | null,
  ): Promise<void> {
    this.#assertInitialized();
    const session = this.#accountSession;
    if (
      !session ||
      session.controller.signal.aborted ||
      session.credential.issuerOrigin !== identity.issuer ||
      session.credential.subject !== identity.subject
    ) {
      return;
    }
    const parsed =
      provider === null ? null : (AccountSignInProviderSchema.safeParse(provider).data ?? null);
    if (this.#accountSignInProvider === parsed) return;
    this.#accountSignInProvider = parsed;
    await this.#emitAccount();
  }

  /**
   * The live session with an access token that is still usable, refreshing it
   * first when it is not. One reader returns the whole session so a caller can
   * never pair one identity's token with another identity's signal.
   */
  async #usableAccountSession(): Promise<AccountSession | null> {
    await this.#ensureStorageReady();
    await this.#retryCredentialWrite();
    const session = this.#accountSession;
    if (!session || session.controller.signal.aborted) return null;
    if (
      Date.parse(session.credential.accessTokenExpiresAt) >
      this.#now().getTime() + accessTokenRefreshSkewMs
    ) {
      return session;
    }
    if (
      (await this.#serializedRefresh("account", () => this.#refreshAccountSession(session))) ===
      null
    ) {
      return null;
    }
    const refreshed = this.#accountSession;
    return refreshed?.controller === session.controller ? refreshed : null;
  }

  async #refreshAccountSession(session: AccountSession, followUp = true): Promise<string | null> {
    const credential = session.credential;
    const issuerOrigin = credential.issuerOrigin;
    // A second rotation would make the last durable credential unrecoverable.
    if (this.#pendingAccountWrite && this.#store.accountRenewalKey)
      throw credentialStorageError(undefined);
    const key = await this.#store.accountRenewalKey?.().catch((error: unknown) => {
      throw credentialStorageError(error);
    });
    // Retrying the same rotation after a crash derives the exact same operation
    // without another storage write or any dependency on the device clock.
    const operation =
      key &&
      encodeBase64Url(
        hmac(
          sha256,
          new TextEncoder().encode(key),
          new TextEncoder().encode(credential.refreshToken),
        ),
      );
    if (this.#accountSession !== session || session.controller.signal.aborted) return null;
    let refreshed: OAuthCredentialFields;
    try {
      refreshed = await this.#refreshCredential(
        accountEndpoints(issuerOrigin),
        credential.refreshToken,
        issuerOrigin,
        opensteerAccountOAuthScopes,
        operation,
      );
    } catch (error) {
      // Only the Account refusing the grant says the credential is dead. A
      // refresh that never got an answer — a laptop waking onto no network, an
      // outage, a rate limit — keeps the session for the next request to retry.
      if (error instanceof OAuthGrantRefusedError) {
        await this.#expireAccountSession(session, accountAuthorizationExpiredDetail);
        return null;
      }
      if (this.#accountSession !== session) return null;
      throw new ClientOperationError(
        error instanceof OAuthTokenEndpointFailedError
          ? accountRenewalFailedDetail
          : accountUnreachableDetail,
        "transient",
        { cause: error },
      );
    }
    let next: AccountCredential;
    try {
      next = AccountCredentialSchema.parse({ ...credential, ...refreshed });
    } catch {
      await this.#expireAccountSession(session, accountAuthorizationExpiredDetail);
      return null;
    }
    let detailCleared = false;
    const committed = await this.#mutateCredentials(async () => {
      if (this.#accountSession !== session) return false;
      let state: ProtectedAuthState | undefined;
      try {
        state = await this.#store.setAccount(next);
      } catch {
        // Keep the rotated credential until protected storage accepts it.
      }
      if (this.#accountSession !== session) return false;
      if (state) this.#adoptHostCredentials(state.hosts);
      // Same identity, so the outstanding capability is carried forward.
      this.#replaceAccountSession({ controller: session.controller, credential: next });
      if (!state) this.#pendingAccountWrite = next;
      detailCleared = this.#accountDetail !== null;
      this.#accountDetail = null;
      return true;
    });
    if (!committed) {
      await this.#revokeLateCredential(
        accountEndpoints(issuerOrigin),
        next.refreshToken,
        issuerOrigin,
      );
      return null;
    }
    // A rotated token is invisible state: listeners hear from a refresh only
    // when it cleared something they were showing.
    if (detailCleared) await this.#emitAccount();
    if (
      operation &&
      Date.parse(next.accessTokenExpiresAt) <= this.#now().getTime() + accessTokenRefreshSkewMs
    ) {
      const current = this.#accountSession;
      if (current?.credential !== next || current.controller.signal.aborted) return null;
      if (!followUp) throw new OAuthTokenEndpointFailedError();
      return this.#refreshAccountSession(current, false);
    }
    return `Bearer ${next.accessToken}`;
  }

  /**
   * Drops the Account credential after the control plane refused it, so the
   * renderer's Account re-authorization surface is what the operator sees
   * instead of a Host sign-in gate the Deployment can never satisfy.
   */
  async notifyAccountCredentialRejected(): Promise<void> {
    if (!this.#initialized || this.#disposed || this.#storageError) return;
    const session = this.#accountSession;
    if (!session) return;
    await this.#expireAccountSession(session, accountAuthorizationExpiredDetail);
  }

  assertAccountSource(source: AccountDeploymentConnectionSource): void {
    const session = this.#accountSession;
    if (
      !session ||
      session.controller.signal.aborted ||
      session.credential.issuerOrigin !== source.issuer ||
      session.credential.subject !== source.subject
    )
      throw new Error("Sign in to this Account before connecting this Mac.");
  }

  /**
   * Whether the last {@link signOutAccount} left the Account credential saved, so the next
   * launch would restore the Account it signed out.
   */
  get accountCredentialRetained(): boolean {
    return this.#accountCredentialRetained;
  }

  async signOutAccount(): Promise<DesktopAccountAuthState> {
    this.#assertStorageRead();
    this.#removePending((flow) => flow.kind === "account");
    const flowGeneration = this.#advanceAccountFlowGeneration();
    const credential = this.#accountSession?.credential ?? null;
    // The capability dies before any cleanup awaits, so nothing issued during
    // sign-out can outlive the identity it was issued for.
    const invalidation = this.#beforeAccountChange();
    this.#replaceAccountSession(null);
    void this.#emitAccount();
    await invalidation;
    await this.#beforeAccountIdentityChange(null);
    if (this.#accountFlowGeneration !== flowGeneration) return this.state();
    this.#accountDetail = null;
    await this.#emitAccount();
    let detail: string | null = null;
    this.#accountCredentialRetained = true;
    try {
      await this.#clearPersistedAccount();
      this.#accountCredentialRetained = false;
    } catch (error) {
      detail = publicError(error, "Signed out locally; the saved credential could not be removed.");
    }
    const unconfirmed = "Signed out on this device. Some computers couldn’t confirm it yet.";
    const [homesResult, accountRevokeResult] = await Promise.allSettled([
      this.#mutateCredentials(() => this.#accountSessions.removeAllAccountIdentities()),
      credential
        ? this.#revoke(
            accountEndpoints(credential.issuerOrigin),
            credential.refreshToken,
            credential.issuerOrigin,
          )
        : Promise.resolve(),
    ]);
    if (homesResult.status === "rejected") {
      detail ??= publicError(homesResult.reason, unconfirmed);
    } else if (homesResult.value === false) {
      detail ??= unconfirmed;
    }
    if (accountRevokeResult.status === "rejected") {
      detail ??= revocationUnconfirmedDetail;
    }
    // Only the sign-out that is still the current Account state may report on it.
    if (
      detail !== null &&
      this.#accountSession === null &&
      this.#accountFlowGeneration === flowGeneration
    ) {
      this.#accountDetail = detail;
    }
    await this.#emitAccount();
    return this.state();
  }

  async signOutHost(
    connection: DeploymentConnection,
    options?: { removed: boolean },
  ): Promise<HostOAuthState> {
    this.#assertStorageRead();
    const deploymentId = connection.authority.document.deploymentId;
    const key = hostAttachmentKey(connection);
    const credential = this.#hostCredential(deploymentId);
    this.#signedOutHosts.add(deploymentId);
    this.#removePending(
      (flow) =>
        flow.kind === "host" && flow.connection.authority.document.deploymentId === deploymentId,
    );
    const signal = this.hostEntryFence(deploymentId, true).signal;
    this.#hostCredentials = this.#hostCredentials.filter(
      (candidate) => candidate.deploymentId !== deploymentId,
    );
    this.#pendingHostWrites.delete(deploymentId);
    this.#hostDetails.delete(key);
    this.#emitHost(connection);
    await this.#beforeHostChange(connection);
    await this.#mutateCredentials(async () => {
      // A sign-in that finished after this sign-out began owns the stored credential now.
      if (signal.aborted) return;
      await this.#store.setHostSignOutSuppression?.(deploymentId, true);
      this.#adoptHostCredentials((await this.#store.clearHost(deploymentId)).hosts);
    });
    this.#emitHost(connection);
    if (credential) {
      const revoke = this.#revoke(
        hostEndpoints(credential.canonicalOrigin),
        credential.refreshToken,
        credential.canonicalOrigin,
      );
      if (options?.removed) void revoke.catch(() => undefined);
      else
        await revoke.catch(() => {
          if (!signal.aborted && !this.#hostCredential(deploymentId))
            this.#hostDetails.set(key, revocationUnconfirmedDetail);
        });
    }
    this.#emitHost(connection);
    return this.hostCredentialState(connection);
  }

  /** Removes credentials whose Deployment authority is no longer in the verified catalog. */
  async reconcileCatalog(): Promise<void> {
    this.#assertInitialized();
    if (this.#storageError) return;
    await this.#reconcileCatalogReady();
  }

  async #reconcileCatalogReady(): Promise<void> {
    const catalog = await this.#catalog.load();
    const connections = new Map(
      catalog.deployments.map((connection) => [
        connection.authority.document.deploymentId,
        connection,
      ]),
    );
    const stale = this.#hostCredentials.filter((credential) => {
      const connection = connections.get(credential.deploymentId);
      return !connection || !credentialMatchesConnection(credential, connection);
    });
    if (stale.length === 0) return;
    for (const credential of stale) {
      this.#advanceHostEntry(credential.deploymentId);
      this.#removePending(
        (flow) =>
          flow.kind === "host" &&
          flow.connection.authority.document.deploymentId === credential.deploymentId,
      );
    }
    await this.#mutateCredentials(async () => {
      const state = await this.#store.clearHosts(stale.map(({ deploymentId }) => deploymentId));
      for (const credential of stale) this.#pendingHostWrites.delete(credential.deploymentId);
      this.#adoptHostCredentials(state.hosts);
    });
    for (const credential of stale) {
      void this.#revokeLateCredential(
        hostEndpoints(credential.canonicalOrigin),
        credential.refreshToken,
        credential.canonicalOrigin,
      );
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#retireAccountRuntime();
    this.#replaceAccountSession(null);
    for (const cancel of this.#flowExpiries.values()) cancel();
    this.#flowExpiries.clear();
    for (const state of this.#reverifying.keys()) this.#settleReverify(state, false);
    this.#pending.clear();
    this.#refreshes.clear();
    this.#hostCredentials = [];
    this.#pendingHostWrites.clear();
    this.#accountListeners.clear();
    this.#hostListeners.clear();
    this.#identityListeners.clear();
  }

  async #begin(
    flow: NativeOAuthFlow,
    endpoints: OAuthEndpoints,
    scopes: readonly string[],
  ): Promise<void> {
    this.#pending.set(flow.state, flow);
    if (flow.kind === "host") this.#armHostFlowExpiry(flow);
    if (flow.kind === "account") await this.#emitAccount();
    else this.#emitHost(flow.connection);
    try {
      const authorization = authorizationUrl(endpoints, flow, scopes, this.#oauth.clientId);
      await this.#openExternal(authorization, flow.callback);
    } catch (error) {
      this.#clearFlowExpiry(flow.state);
      this.#pending.delete(flow.state);
      this.#settleReverify(flow.state, false);
      const detail = publicError(error, "The system browser could not be opened.");
      if (this.#isFlowCurrent(flow)) {
        if (flow.kind === "account") this.#accountDetail = detail;
        else this.#hostDetails.set(hostAttachmentKey(flow.connection), detail);
      }
      if (flow.kind === "account") await this.#emitAccount();
      else this.#emitHost(flow.connection, error);
      throw error;
    }
  }

  #armHostFlowExpiry(flow: HostNativeOAuthFlow): void {
    const cancel = this.#scheduleExpiry(() => {
      this.#flowExpiries.delete(flow.state);
      if (this.#pending.get(flow.state) !== flow) return;
      this.#pending.delete(flow.state);
      this.#expireHostFlow(flow);
    }, authorizationFlowLifetimeMs);
    this.#flowExpiries.set(flow.state, cancel);
  }

  #expireHostFlow(flow: HostNativeOAuthFlow): void {
    if (this.#disposed) return;
    this.#hostDetails.set(hostAttachmentKey(flow.connection), hostAuthorizationTimedOutDetail);
    this.#emitHost(flow.connection);
  }

  #clearFlowExpiry(state: string): void {
    const cancel = this.#flowExpiries.get(state);
    if (!cancel) return;
    this.#flowExpiries.delete(state);
    cancel();
  }

  async #exchangeAuthorizationCode(
    endpoints: OAuthEndpoints,
    callback: string,
    verifier: string,
    code: string,
    resource: string,
    scopes: readonly string[],
  ): Promise<OAuthCredentialFields> {
    const response = await this.#tokenRequest(endpoints.token, {
      client_id: this.#oauth.clientId,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: callback,
      resource,
    });
    if (!response.refresh_token)
      throw new Error("The authorization server omitted a refresh token.");
    return {
      ...tokenCredentialFields(response, response.refresh_token, scopes, this.#now()),
      ...(response.id_token === undefined ? {} : { idToken: response.id_token }),
    };
  }

  async #refreshCredential(
    endpoints: OAuthEndpoints,
    refreshToken: string,
    resource: string,
    scopes: readonly string[],
    operation?: string,
  ): Promise<OAuthCredentialFields> {
    // RFC 6749 §6: a refresh without an explicit scope inherits whatever the
    // grant carries, so one elevated re-verification would otherwise elevate
    // the long-lived credential forever.
    const response = await this.#tokenRequest(
      endpoints.token,
      {
        client_id: this.#oauth.clientId,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        resource,
        scope: scopes.join(" "),
      },
      operation,
    );
    if (response.expires_in === 0 && response.refresh_token === refreshToken)
      throw new OAuthTokenEndpointFailedError();
    return tokenCredentialFields(
      response,
      response.refresh_token ?? refreshToken,
      scopes,
      this.#now(),
    );
  }

  async #tokenRequest(endpoint: string, form: Record<string, string>, operation?: string) {
    const response = await this.#postForm(endpoint, form, true, operation);
    if (response.ok && response.body !== undefined) {
      return (operation ? MobileRenewalSchema : OAuthTokenResponseSchema).parse(response.body);
    }
    // RFC 6749 §5.2 answers a refused grant with 400, or 401 for the client. A
    // bare 400 or 401 can come from a proxy or a misconfigured server instead.
    if (
      (response.status === 400 || response.status === 401) &&
      OAuthGrantRefusalSchema.safeParse(response.body).success
    ) {
      throw new OAuthGrantRefusedError("The authorization server rejected the token exchange.");
    }
    throw new OAuthTokenEndpointFailedError();
  }

  async #revoke(endpoints: OAuthEndpoints, token: string, resource: string): Promise<void> {
    const response = await this.#postForm(
      endpoints.revoke,
      {
        client_id: this.#oauth.clientId,
        resource,
        token,
        token_type_hint: "refresh_token",
      },
      false,
    );
    if (!response.ok) {
      throw new Error("Server-side authorization revocation failed.");
    }
  }

  async #postForm(
    endpoint: string,
    form: Record<string, string>,
    acceptJson: boolean,
    operation?: string,
  ): Promise<{ readonly body?: unknown; readonly ok: boolean; readonly status: number }> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new Error("The authorization server timed out.")),
      this.#networkTimeoutMs,
    );
    unrefTimer(timeout);
    try {
      const response = await this.#fetch(endpoint, {
        body: new URLSearchParams(form).toString(),
        cache: "no-store",
        credentials: "omit",
        headers: {
          ...(acceptJson ? { accept: "application/json" } : {}),
          ...(operation ? { "x-opensteer-renewal": operation } : {}),
          "content-type": "application/x-www-form-urlencoded",
        },
        method: "POST",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      });
      if (response.redirected || (response.url !== "" && response.url !== endpoint)) {
        throw new Error("The authorization server endpoint redirected.");
      }
      const json =
        acceptJson &&
        response.headers.get("content-type")?.split(";", 1)[0]?.trim() === "application/json";
      if (acceptJson && response.ok) {
        if (!json) {
          await response.body?.cancel();
          throw new Error("The authorization server did not return application/json.");
        }
        return {
          body: await readBoundedJson(response, boundedJsonOptions),
          ok: true,
          status: response.status,
        };
      }
      // A refusal's body says whether the grant is dead; an unreadable one says nothing.
      if (json) {
        return {
          body: await readBoundedJson(response, boundedJsonOptions).catch(() => undefined),
          ok: false,
          status: response.status,
        };
      }
      await response.body?.cancel();
      return { ok: response.ok, status: response.status };
    } catch (error) {
      if (controller.signal.aborted) {
        throw controller.signal.reason instanceof Error
          ? controller.signal.reason
          : new Error("The authorization server timed out.", { cause: error });
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  #serializedRefresh(key: string, operation: () => Promise<string | null>): Promise<string | null> {
    const active = this.#refreshes.get(key);
    if (active) return active;
    const refresh = operation().finally(() => this.#refreshes.delete(key));
    this.#refreshes.set(key, refresh);
    return refresh;
  }

  #mutateCredentials<T>(operation: () => Promise<T>): Promise<T> {
    return this.#credentialMutations.run(operation);
  }

  async #retryCredentialWrite(deploymentId?: DeploymentId): Promise<void> {
    const credential = deploymentId
      ? this.#pendingHostWrites.get(deploymentId)
      : this.#pendingAccountWrite;
    if (!credential) return;
    await this.#mutateCredentials(async () => {
      if ("deploymentId" in credential) {
        if (
          this.#pendingHostWrites.get(credential.deploymentId) !== credential ||
          this.#hostCredential(credential.deploymentId) !== credential
        )
          return;
        try {
          const state = await this.#store.setHost(credential);
          if (this.#hostCredential(credential.deploymentId) !== credential) return;
          this.#pendingHostWrites.delete(credential.deploymentId);
          this.#adoptHostCredentials(state.hosts);
        } catch {
          // A later credential read retries without rotating the token again.
        }
      } else {
        if (
          this.#pendingAccountWrite !== credential ||
          this.#accountSession?.credential !== credential
        )
          return;
        try {
          const state = await this.#store.setAccount(credential);
          if (this.#accountSession?.credential !== credential) return;
          this.#pendingAccountWrite = null;
          this.#adoptHostCredentials(state.hosts);
        } catch {
          // A later credential read retries without rotating the token again.
        }
      }
    });
  }

  #adoptHostCredentials(hosts: readonly HostCredential[]): void {
    this.#hostCredentials = [
      ...hosts.filter((credential) => !this.#pendingHostWrites.has(credential.deploymentId)),
      ...this.#pendingHostWrites.values(),
    ];
  }

  /** Credential rotation replaces authorization; only a different identity retires team work. */
  #replaceAccountSession(next: AccountSession | null): void {
    const previous = this.#accountSession;
    this.#accountSession = next;
    if (this.#pendingAccountWrite !== next?.credential) this.#pendingAccountWrite = null;
    if (previous && previous.controller !== next?.controller)
      previous.controller.abort(new Error("The Account authorization changed."));
    if (previous?.controller !== next?.controller) this.#accountSignInProvider = null;
    const identityChanged =
      previous?.credential.issuerOrigin !== next?.credential.issuerOrigin ||
      previous?.credential.subject !== next?.credential.subject;
    if (identityChanged && !this.#disposed) {
      this.#replaceAccountRuntime(next ? accountSource(next.credential) : null);
      this.#removePending((flow) => flow.kind === "host");
      const affected = this.#hostCredentials.filter(
        (host) => !this.#bindingMatches(host.accountIdentity),
      );
      for (const host of affected) this.#accountChangedHosts.add(host.deploymentId);
      for (const host of affected) this.#pendingHostWrites.delete(host.deploymentId);
      void this.#mutateCredentials(async () => {
        this.#adoptHostCredentials(
          (await this.#store.clearHosts(affected.map((host) => host.deploymentId))).hosts,
        );
      }).catch(() => undefined);
      for (const host of affected)
        void this.#revokeLateCredential(
          hostEndpoints(host.canonicalOrigin),
          host.refreshToken,
          host.canonicalOrigin,
        );
    }
  }

  /** Adopts persisted credentials, replacing whatever the process held. */
  #adoptProtectedState(state: ProtectedAuthState): void {
    this.#hostCredentials = state.hosts;
    for (const id of state.signedOutTeams ?? []) this.#signedOutHosts.add(id);
    const credential = state.account?.issuerOrigin === this.#accountOrigin ? state.account : null;
    this.#replaceAccountSession(credential ? newAccountSession(credential) : null);
  }

  /** Ends one Account session locally after its authorization stopped working. */
  async #expireAccountSession(session: AccountSession, detail: string): Promise<void> {
    if (this.#accountSession !== session) return;
    const invalidation = this.#beforeAccountChange();
    this.#replaceAccountSession(null);
    void this.#emitAccount();
    await invalidation;
    await this.#clearPersistedAccount();
    if (this.#accountSession === null) this.#accountDetail = detail;
    await this.#emitAccount();
  }

  /** Drops the persisted Account credential only while no session owns it. */
  #clearPersistedAccount(): Promise<void> {
    return this.#mutateCredentials(async () => {
      if (this.#accountSession !== null) return;
      this.#adoptHostCredentials((await this.#store.clearAccount()).hosts);
    });
  }

  #advanceAccountFlowGeneration(): number {
    this.#accountFlowGeneration = nextAuthGeneration(this.#accountFlowGeneration);
    return this.#accountFlowGeneration;
  }

  #retireAccountRuntime(): void {
    this.#accountRuntime.retire();
    for (const controller of this.#hostControllers.values())
      controller.abort(this.#accountRuntime.signal.reason);
    this.#hostControllers.clear();
  }

  #replaceAccountRuntime(
    identity: { readonly issuer: string; readonly subject: string } | null,
  ): void {
    if (this.#accountRuntime.matches(identity)) return;
    this.#retireAccountRuntime();
    this.#accountRuntime = new AccountRuntimeOwner(identity);
    this.#notifyIdentityChange();
  }

  #notifyIdentityChange(): void {
    this.#onAccountIdentityChange();
    for (const listener of this.#identityListeners) listener();
  }

  #currentAccountIdentity(): Exclude<HostCredential["accountIdentity"], undefined> {
    const account = this.#accountSession?.credential;
    return account ? { issuer: account.issuerOrigin, subject: account.subject } : null;
  }

  #bindingMatches(binding: HostCredential["accountIdentity"]): boolean {
    if (binding === undefined) return false;
    const current = this.#currentAccountIdentity();
    return binding === null
      ? current === null
      : current !== null &&
          current !== undefined &&
          binding.issuer === current.issuer &&
          binding.subject === current.subject &&
          !this.#accountSession?.controller.signal.aborted;
  }

  #hostCredential(deploymentId: DeploymentId | string): HostCredential | undefined {
    return this.#hostCredentials.find(
      (candidate) =>
        candidate.deploymentId === deploymentId &&
        !this.#signedOutHosts.has(candidate.deploymentId) &&
        this.#bindingMatches(candidate.accountIdentity),
    );
  }

  #advanceHostEntry(deploymentId: DeploymentId): void {
    this.#hostControllers
      .get(deploymentId)
      ?.abort(new ClientOperationError("The sign-in changed. Try again.", "transient"));
    this.#hostControllers.delete(deploymentId);
  }

  #isFlowCurrent(flow: NativeOAuthFlow): boolean {
    if (this.#disposed) return false;
    return flow.kind === "account"
      ? flow.generation === this.#accountFlowGeneration
      : !flow.signal.aborted && this.#bindingMatches(flow.accountIdentity);
  }

  async #revokeLateCredential(
    endpoints: OAuthEndpoints,
    refreshToken: string,
    resource: string,
  ): Promise<void> {
    try {
      await this.#revoke(endpoints, refreshToken, resource);
    } catch {
      // The local generation fence is authoritative even when remote cleanup is unavailable.
    }
  }

  #randomValue(size: number): string {
    const value = encodeBase64Url(this.#randomBytes(size));
    if (value.length < 43 || value.length > 128 || !/^[A-Za-z0-9_-]+$/u.test(value)) {
      throw new Error("Secure OAuth randomness is unavailable.");
    }
    return value;
  }

  #newState(): string {
    this.#expirePendingFlows();
    if (this.#pending.size >= maximumPendingAuthorizationFlows) {
      throw new Error("Too many authorization requests are already in progress.");
    }
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const state = this.#randomValue(32);
      if (!this.#pending.has(state)) return state;
    }
    throw new Error("Secure OAuth state generation failed.");
  }

  #removePending(predicate: (flow: NativeOAuthFlow) => boolean): void {
    for (const [state, flow] of this.#pending) {
      if (!predicate(flow)) continue;
      this.#pending.delete(state);
      this.#clearFlowExpiry(state);
      this.#settleReverify(state, false);
    }
  }

  #expirePendingFlows(): void {
    const threshold = this.#now().getTime() - authorizationFlowLifetimeMs;
    const expired: HostNativeOAuthFlow[] = [];
    for (const [state, flow] of this.#pending) {
      if (flow.createdAt >= threshold) continue;
      this.#pending.delete(state);
      this.#clearFlowExpiry(state);
      this.#settleReverify(state, false);
      if (flow.kind === "host") expired.push(flow);
    }
    for (const flow of expired) this.#expireHostFlow(flow);
  }

  async #emitAccount(): Promise<void> {
    if (this.#accountListeners.size === 0) return;
    const state = await this.#accountState();
    for (const listener of this.#accountListeners) {
      try {
        listener(state);
      } catch {
        // A renderer can disappear between state calculation and delivery.
      }
    }
  }

  #emitHost(connection: DeploymentConnection, failure?: unknown): void {
    if (this.#hostListeners.size === 0) return;
    const state = this.hostCredentialState(connection);
    for (const listener of this.#hostListeners) {
      try {
        listener(state, failure);
      } catch {
        // A consumer can disappear between state calculation and delivery.
      }
    }
  }

  #assertInitialized(): void {
    if (!this.#initialized || this.#disposed) {
      throw new Error("Native authorization is not initialized.");
    }
  }

  /**
   * The one way to the saved credentials. A read under way is waited for, and one that failed is
   * made again: a failure is never an answer to a later question, so whatever stopped it (a locked
   * phone, a keychain that refused) only has to pass.
   */
  async #ensureStorageReady(): Promise<void> {
    if (!this.#storageUnread()) return;
    await this.#readStorage();
    this.#assertInitialized();
  }

  #storageUnread(): boolean {
    this.#assertInitialized();
    return this.#storageRead !== null || this.#storageError !== null;
  }

  /**
   * For signing out, which must end the session within the call and so can't wait for a read. While
   * the credentials can't be read there is no session here to end, and one that a read brought back
   * meanwhile would outlive the sign-out: it refuses, and is asked for again once they are read.
   */
  #assertStorageRead(): void {
    if (this.#storageUnread()) throw this.#storageError ?? credentialStorageError(undefined);
  }

  /** Shared until the credentials are held, and no longer: from then on sign-out must not wait. */
  #readStorage(): Promise<void> {
    // Begun a tick later, so that it is held here before it can end.
    return (this.#storageRead ??= Promise.resolve().then(() => this.#readStorageOnce()));
  }

  async #readStorageOnce(): Promise<void> {
    const again = this.#storageError !== null;
    try {
      const state = await this.#store.load();
      this.#storageRead = null;
      if (this.#disposed) return;
      this.#adoptProtectedState(this.#withholdAccount ? { ...state, account: null } : state);
      this.#storageError = null;
    } catch (error) {
      this.#storageRead = null;
      this.#storageError = nativeCredentialStorageError(error);
      this.#adoptProtectedState(emptyProtectedAuthState());
      // Said once: observers answer news by asking again, so repeating it would feed itself.
      if (!again) await this.#emitAccount();
      throw this.#storageError;
    }
    // Startup reconciles for itself. A catalog that can't be read is no fault of the credentials.
    if (again) await this.#reconcileCatalogReady().catch(() => undefined);
    await this.#emitAccount();
  }

  /** Before a browser opens: what it brings back must be able to be saved. */
  async #assertStorageWritable(): Promise<void> {
    await this.#ensureStorageReady();
    await this.#store.assertAvailable().catch((error: unknown) => {
      throw nativeCredentialStorageError(error);
    });
  }
}

interface OAuthEndpoints {
  readonly authorization: string;
  readonly revoke: string;
  readonly token: string;
}

interface OAuthCredentialFields {
  readonly accessToken: string;
  readonly accessTokenExpiresAt: string;
  readonly grantedScopes: readonly string[];
  readonly idToken?: string;
  readonly refreshToken: string;
  readonly updatedAt: string;
}

function accountEndpoints(origin: string): OAuthEndpoints {
  return endpointSet(origin, "/api/auth/oauth2");
}

function hostEndpoints(origin: string): OAuthEndpoints {
  return endpointSet(origin, "/v1/auth/native/oauth2");
}

function endpointSet(origin: string, prefix: string): OAuthEndpoints {
  const normalized = bareServiceOrigin(origin, "OAuth issuer");
  return {
    authorization: new URL(`${prefix}/authorize`, normalized).toString(),
    revoke: new URL(`${prefix}/revoke`, normalized).toString(),
    token: new URL(`${prefix}/token`, normalized).toString(),
  };
}

function authorizationUrl(
  endpoints: OAuthEndpoints,
  flow: NativeOAuthFlow,
  scopes: readonly string[],
  clientId: string,
): string {
  const url = new URL(endpoints.authorization);
  const resource =
    flow.kind === "account"
      ? flow.issuerOrigin
      : flow.connection.authority.document.canonicalOrigin;
  url.searchParams.set("client_id", clientId);
  url.searchParams.set(
    "code_challenge",
    encodeBase64Url(sha256(new TextEncoder().encode(flow.verifier))),
  );
  url.searchParams.set("code_challenge_method", "S256");
  const accountAuthorization = flow.kind === "account";
  const reauthorization = accountAuthorization && flow.reauthorization;
  if (accountAuthorization) url.searchParams.set("prompt", "login");
  if (accountAuthorization && flow.loginHint) url.searchParams.set("login_hint", flow.loginHint);
  // The person already chose: the account server goes straight to that provider, asking nothing.
  if (accountAuthorization && flow.provider) url.searchParams.set("provider", flow.provider);
  if (reauthorization) url.searchParams.set("max_age", "0");
  url.searchParams.set("redirect_uri", flow.callback);
  url.searchParams.set("resource", resource);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", scopes.join(" "));
  url.searchParams.set("state", flow.state);
  if (!isSecureOrLoopbackOrigin(url)) {
    throw new Error("Native authorization must use HTTPS or HTTP loopback.");
  }
  if (url.username || url.password || url.hash || url.toString().length > 8_192) {
    throw new Error("Native authorization URL is invalid.");
  }
  return url.toString();
}

function parseOAuthCallback(
  rawUrl: string,
  oauth: NativeOAuthIdentity,
): {
  readonly callback: string;
  readonly code: string | null;
  readonly error: string | null;
  readonly issuer: string;
  readonly state: string;
} | null {
  if (rawUrl.length > 8_192) return null;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const callback = nativeCallbackIdentity(url);
  if (callback !== oauth.accountCallback && callback !== oauth.hostCallback) {
    return null;
  }
  if (url.username || url.password || url.port || url.hash) return null;
  const allowed = new Set(["code", "error", "error_description", "error_uri", "iss", "state"]);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1) return null;
  }
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");
  const issuer = url.searchParams.get("iss");
  if (!state || !/^[A-Za-z0-9_-]{43,128}$/u.test(state)) return null;
  if (Boolean(code) === Boolean(error)) return null;
  if (code && (code.length > 4_096 || hasAsciiControl(code))) return null;
  if (error && (error.length > 200 || !/^[A-Za-z0-9._-]+$/u.test(error))) return null;
  if (!issuer || issuer.length > 2_048 || hasAsciiControl(issuer)) return null;
  let normalizedIssuer: string;
  try {
    normalizedIssuer = bareServiceOrigin(issuer, "OAuth issuer");
  } catch {
    return null;
  }
  if (issuer !== normalizedIssuer) return null;
  return { callback, code, error, issuer, state };
}

function accountAuthorizationScopes(
  flow: Extract<NativeOAuthFlow, { readonly kind: "account" }>,
): readonly string[] {
  return flow.reauthorization && !flow.reauthorization.presence
    ? opensteerAccountDeleteOAuthScopes
    : opensteerAccountOAuthScopes;
}

function nativeCallbackIdentity(url: URL): string {
  return `${url.protocol}${url.host ? `//${url.host}` : ""}${url.pathname}`;
}

function tokenCredentialFields(
  response: z.infer<typeof OAuthTokenResponseSchema>,
  refreshToken: string,
  requestedScopes: readonly string[],
  now: Date,
): OAuthCredentialFields {
  const grantedScopes = response.scope
    ? [...new Set(response.scope.split(/\s+/u).filter(Boolean))]
    : [...requestedScopes];
  if (!requestedScopes.every((scope) => grantedScopes.includes(scope))) {
    throw new Error("The authorization server did not grant the required scopes.");
  }
  if (!grantedScopes.every((scope) => requestedScopes.includes(scope))) {
    throw new Error("The authorization server granted more than this request asked for.");
  }
  const updatedAt = now.toISOString();
  return {
    accessToken: response.access_token,
    accessTokenExpiresAt: new Date(now.getTime() + response.expires_in * 1_000).toISOString(),
    grantedScopes,
    refreshToken,
    updatedAt,
  };
}

function credentialMatchesConnection(
  credential: HostCredential,
  connection: DeploymentConnection,
): boolean {
  return hostAuthorityIdentityMatches(
    connection.authority.document,
    hostKeyFingerprint(connection.authority.publicKey.spki),
    credential,
  );
}

/**
 * Only a networked Home reaches Host-native OAuth, which is not a Personal
 * stack this client supervises, so its access arm resolves without
 * any live runtime.
 */
function hostAttachmentKey(connection: DeploymentConnection): string {
  return resolveConnection(connection, null, { authorization: null }).key;
}

function newAccountSession(credential: AccountCredential): AccountSession {
  return { controller: new AbortController(), credential };
}

function accountIdentityOf(
  session: AccountSession | null,
  signInProvider: AccountSignInProvider | null,
): {
  readonly email?: string;
  readonly issuer: string;
  readonly signInProvider?: AccountSignInProvider;
  readonly subject: ControlPlaneAccountId;
} | null {
  if (!session || session.controller.signal.aborted) return null;
  const { email, issuerOrigin, subject } = session.credential;
  return {
    ...(email ? { email } : {}),
    issuer: issuerOrigin,
    ...(signInProvider ? { signInProvider } : {}),
    subject,
  };
}

function accountSource(credential: AccountCredential): AccountDeploymentConnectionSource {
  return {
    issuer: credential.issuerOrigin,
    kind: "account",
    subject: credential.subject,
  };
}

/**
 * Reads the identity out of an ID token this client just fetched itself.
 *
 * The token is not signature-verified, and deliberately so: it arrives in the
 * body of a TLS request this client made directly to the pinned token endpoint
 * of the flow's own issuer, with redirects refused, so OIDC Core §3.1.3.7
 * clause 6 applies. Every claim that binds the token to this exact request is
 * still enforced here.
 */
function accountIdentityFromIdToken(input: {
  readonly clientId: string;
  readonly idToken: string;
  readonly issuer: string;
  readonly now: Date;
  /** Flow start, in milliseconds, when the flow demanded a fresh sign-in. */
  readonly reauthorizedAfter: number | null;
}): { readonly email?: string; readonly subject: ControlPlaneAccountId } {
  const segments = input.idToken.split(".");
  if (segments.length !== 3 || !segments[1]) throw new Error("The Account ID token is invalid.");
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder().decode(decodeBase64Url(segments[1]))) as unknown;
  } catch (error) {
    throw new Error("The Account ID token is invalid.", { cause: error });
  }
  const claims = z
    .object({
      aud: z.union([z.string(), z.array(z.string())]),
      auth_time: z.number().int().optional(),
      azp: z.string().optional(),
      email: z.unknown().optional(),
      exp: z.number().int(),
      iss: z.string(),
      sub: ControlPlaneAccountIdSchema,
    })
    .passthrough()
    .parse(decoded);
  const audiences = typeof claims.aud === "string" ? [claims.aud] : claims.aud;
  if (claims.iss !== input.issuer || !audiences.includes(input.clientId)) {
    throw new Error("The Account ID token identity does not match this authorization.");
  }
  if (claims.azp === undefined ? audiences.length > 1 : claims.azp !== input.clientId) {
    throw new Error("The Account ID token was issued for another client.");
  }
  if (claims.exp * 1_000 <= input.now.getTime() + idTokenExpiryHorizonMs) {
    throw new Error("The Account ID token is expired.");
  }
  if (
    input.reauthorizedAfter !== null &&
    claims.auth_time !== undefined &&
    claims.auth_time < Math.floor(input.reauthorizedAfter / 1_000)
  ) {
    throw new Error("The Account did not sign in again for this verification.");
  }
  const email = IdentityEmailSchema.safeParse(claims.email);
  return { ...(email.success ? { email: email.data } : {}), subject: claims.sub };
}

const boundedJsonOptions = {
  emptyError: () => new Error("The authorization server returned an empty response."),
  invalidJsonError: () => new Error("The authorization server returned invalid JSON."),
  maximumBytes: maximumOAuthResponseBytes,
  sizeError: () => new Error("The authorization server response is too large."),
} as const;

function boundedOAuthNetworkTimeout(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > defaultOAuthNetworkTimeoutMs) {
    throw new TypeError(
      `OAuth network timeout must be an integer from 1 through ${defaultOAuthNetworkTimeoutMs}.`,
    );
  }
  return value;
}

/**
 * The platform's cryptographic entropy. `globalThis.crypto` is the one source
 * a browser, Node and Hermes all expose, so no entropy port is needed.
 */
function secureRandomBytes(size: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(size));
}

function nextAuthGeneration(current: number): number {
  if (!Number.isSafeInteger(current) || current < 0 || current >= Number.MAX_SAFE_INTEGER) {
    throw new Error("Native authorization generation is exhausted.");
  }
  return current + 1;
}

function publicError(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : fallback;
  return message.replace(/[\r\n]/gu, " ").slice(0, 1_000) || fallback;
}

/** A failure of this device's credential storage itself, as its store reported it. */
function credentialStorageFailureOf(error: unknown): ClientOperationError | null {
  return error instanceof ClientOperationError &&
    error.failure.reason === "login-storage-unavailable"
    ? error
    : null;
}

function nativeCredentialStorageError(error: unknown): ClientOperationError {
  return credentialStorageError(
    error,
    publicError(error, "Protected credential storage is unavailable."),
  );
}
