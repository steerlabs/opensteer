import { presentActionFailure } from "../feedback/client-issue.js";
import { HostSignInOutcomeError } from "./host-sign-in-outcome.js";
import { DeploymentIdSchema, type DeploymentId } from "@opensteer/core";
import { type HostBootstrapMethod } from "@opensteer/deployment-authority";
import { createHttpHostApiClient } from "../host/host-api-client.js";
import { AccountRequestError } from "../connections/account-deployment-directory.js";
import { HostVersionMismatchError } from "../connections/deployment-catalog.js";
import type {
  DeploymentCatalogStore,
  AccountDeploymentConnectionSource,
  DeploymentConnection,
} from "../connections/deployment-catalog.js";
import {
  describeConnectionAccess,
  type ResolvedConnection,
} from "../connections/connection-resolver.js";
import { HostResponseDeadline } from "../connections/host-response-deadline.js";
import { ClientOperationError } from "../connections/operation-error.js";
import {
  type SessionExchangeFetch,
  HostSessionExchangeError,
  type HostSessionExchange,
} from "./host-session-exchange.js";
import { type HostOAuthState, type NativeOAuthManager } from "./native-oauth.js";

const defaultRecoveryCooldownMs = 30_000;
/** The first pause after a try that got no answer; each further one in a row doubles it. */
const unansweredCooldownMs = 2_000;

type AccountBrokeredSessionListener = (deploymentIds: readonly string[]) => void;

interface BrokeredSessionOptions {
  readonly catalog: Pick<DeploymentCatalogStore, "load" | "removeAccountDeployments">;
  readonly clearDeploymentSession: (deploymentId: string) => Promise<void>;
  readonly fetch: SessionExchangeFetch;
  /** Desktop uses its partition cookie. Mobile owns a header credential instead. */
  readonly authorization?: (deploymentId: DeploymentId) => Promise<string | null>;
  /** Desktop can skip network sign-out for an empty partition that holds no cookies. */
  readonly hasSession?: (deploymentId: DeploymentId, origin: string) => Promise<boolean>;
}

/**
 * The catalog records which Homes the Account opened, including signed Connect
 * routes that are currently asleep and have no preferred endpoint.
 */
export class AccountBrokeredHostSessions {
  readonly #options: BrokeredSessionOptions;
  readonly #listeners = new Set<AccountBrokeredSessionListener>();
  readonly #endedDuringLeave = new Map<DeploymentId, boolean>();
  #membershipLeaveDepth = 0;

  constructor(options: BrokeredSessionOptions) {
    this.#options = options;
  }

  subscribe(listener: AccountBrokeredSessionListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Coordinates Desktop membership leave with Account sign-out so authenticated
   * leave commands run first, then each left Deployment's Home session is
   * revoked right before its local partition is cleared once.
   */
  async duringMembershipLeave<T>(run: () => Promise<T>): Promise<T> {
    if (this.#membershipLeaveDepth === 0) this.#endedDuringLeave.clear();
    this.#membershipLeaveDepth += 1;
    try {
      return await run();
    } catch (error) {
      if (this.#membershipLeaveDepth === 1) this.#endedDuringLeave.clear();
      throw error;
    } finally {
      this.#membershipLeaveDepth -= 1;
    }
  }

  /**
   * Clears one Deployment's local session. During an active Account membership
   * leave, revokes its Home session first and records the outcome so catalog
   * cleanup does not revoke or wipe the partition a second time. Catalog read
   * failures never block local partition cleanup.
   */
  async clearOrEndMembershipSession(deploymentId: DeploymentId): Promise<void> {
    if (this.#membershipLeaveDepth === 0) {
      await this.#options.clearDeploymentSession(deploymentId);
      return;
    }
    let origin: string | null = null;
    let confirmed = false;
    try {
      const { deployments } = await this.#options.catalog.load();
      const connection = deployments.find(
        (entry) => entry.authority.document.deploymentId === deploymentId,
      );
      if (connection?.source.kind === "account") {
        const { route } = describeConnectionAccess(connection, null);
        if (route?.document.route.kind === "connect") origin = route.document.route.origin;
      } else {
        confirmed = true;
      }
    } catch {
      confirmed = false;
    }
    if (origin) confirmed = await this.#revoke(deploymentId, origin);
    await this.#options.clearDeploymentSession(deploymentId);
    this.#endedDuringLeave.set(deploymentId, confirmed);
    this.#notifyCleared([deploymentId]);
  }

  removeAllAccountIdentities(): Promise<boolean> {
    return this.#remove(() => true);
  }

  async removeOtherAccountIdentities(next: AccountDeploymentConnectionSource): Promise<void> {
    // An unreachable old Home must not prevent the new Account from signing in.
    await this.#remove((source) => !sameAccount(source, next));
  }

  removeAccountIdentity(account: AccountDeploymentConnectionSource): Promise<boolean> {
    return this.#remove((source) => sameAccount(source, account));
  }

  async #outgoing(include: (source: AccountDeploymentConnectionSource) => boolean) {
    const { deployments } = await this.#options.catalog.load();
    const sources = new Map<string, AccountDeploymentConnectionSource>();
    const homes = new Map<DeploymentId, { readonly origin: string; readonly sourceKey: string }>();
    for (const connection of deployments) {
      const { source } = connection;
      if (source.kind !== "account" || !include(source)) continue;
      const sourceKey = `${source.issuer}\u0000${source.subject}`;
      sources.set(sourceKey, source);
      // A sleeping Home can still have a signed Connect route. Never send
      // credentials to a fallback address or to a private pairing route.
      try {
        const { deploymentId, route } = describeConnectionAccess(connection, null);
        if (route?.document.route.kind === "connect")
          homes.set(deploymentId, { origin: route.document.route.origin, sourceKey });
      } catch {
        // An invalid catalog endpoint must not block cleanup of other Homes.
      }
    }
    return { homes, sources };
  }

  async #remove(include: (source: AccountDeploymentConnectionSource) => boolean) {
    const alreadyEnded = new Map(this.#endedDuringLeave);
    this.#endedDuringLeave.clear();
    const { homes, sources } = await this.#outgoing(include);
    const failedSourceKeys = new Set<string>();
    const clearedIds: DeploymentId[] = [];
    const cleared = await Promise.allSettled(
      [...homes].map(async ([id, { origin, sourceKey }]) => {
        if (alreadyEnded.has(id)) return alreadyEnded.get(id)!;
        const confirmed = await this.#revoke(id, origin);
        try {
          await this.#options.clearDeploymentSession(id);
        } catch (error) {
          failedSourceKeys.add(sourceKey);
          throw error;
        }
        clearedIds.push(id);
        return confirmed;
      }),
    );
    const removed = await Promise.allSettled(
      [...sources.entries()]
        .filter(([sourceKey]) => !failedSourceKeys.has(sourceKey))
        .map(async ([, source]) => this.#options.catalog.removeAccountDeployments(source)),
    );
    if (clearedIds.length > 0) this.#notifyCleared(clearedIds);
    for (const result of [...cleared, ...removed])
      if (result.status === "rejected") throw result.reason;
    return cleared.every((result) => result.status === "fulfilled" && result.value);
  }

  #notifyCleared(deploymentIds: readonly DeploymentId[]): void {
    for (const listener of this.#listeners) {
      try {
        listener(deploymentIds);
      } catch {
        // Cleanup is authoritative even if an observer is already gone.
      }
    }
  }

  async #revoke(id: DeploymentId, origin: string): Promise<boolean> {
    // Use only the existing credential. An authenticated transport that recovers
    // a 401 could open a new session during the very sign-out meant to end it.
    const deadline = new HostResponseDeadline();
    deadline.reset(5_000);
    try {
      const authorization = this.#options.authorization
        ? await deadline.wait(this.#options.authorization(id))
        : undefined;
      if (authorization === null) return true;
      if (!authorization && this.#options.hasSession) {
        const present = await deadline.wait(this.#options.hasSession(id, origin)).catch(() => true);
        if (!present) return true;
      }
      const { signal } = deadline.controller;
      let unauthorized = false;
      const client = createHttpHostApiClient({
        baseUrl: new URL(origin),
        fetch: async (input, init) => {
          const endpoint = input instanceof URL ? input.href : String(input);
          const headers = new Headers(init?.headers);
          headers.set("origin", origin);
          if (authorization) headers.set("authorization", authorization);
          const response = await this.#options.fetch(id, endpoint, {
            ...init,
            cache: "no-store",
            credentials: authorization ? "omit" : "include",
            headers: Object.fromEntries(headers.entries()),
            redirect: "error",
            referrerPolicy: "no-referrer",
            signal,
          });
          if (response.redirected || (response.url && response.url !== endpoint)) {
            throw new Error("Host sign-out redirected unexpectedly.");
          }
          if (response.status === 401) unauthorized = true;
          return response;
        },
        onAuthenticationRequired: () => {
          unauthorized = true;
        },
      });
      const result = await deadline.wait(client["auth.signOut"]({}, { signal }));
      return result.ok || unauthorized;
    } catch {
      return false;
    } finally {
      deadline.dispose();
    }
  }
}

function sameAccount(
  source: AccountDeploymentConnectionSource,
  next: AccountDeploymentConnectionSource | null,
) {
  return source.issuer === next?.issuer && source.subject === next.subject;
}

export type HostSessionOutcome = "authorizing" | "blocked" | "needs-sign-in" | "ready";

export interface HostSessionObservation {
  readonly attachmentKey: string;
  readonly deploymentId: string;
  readonly detail?: string;
  /** Which side is behind, when it is a version that keeps them apart. */
  readonly reason?: HostVersionMismatchError["code"];
  readonly outcome: HostSessionOutcome;
}

export type HostSessionRecoveryOutcome =
  | "account-required"
  | "blocked"
  | "pairing-required"
  | "recovered"
  | "unavailable"
  | "unsupported"
  | HostSignInOutcomeError;

export interface HostSessionRecovery {
  assertSessionAllowed?(deploymentId: string): Promise<void>;
  sessionEnded?(attachment: SelectedAttachment): void;
  recoverUnauthorized(attachment: SelectedAttachment): Promise<HostSessionRecoveryOutcome>;
  dispose?(): void;
}

/**
 * The transport's cached resolution of the selected Deployment. Reading it is
 * how this class stays out of the routing decision entirely — and how
 * `#isCurrent` stopped loading the catalog file on every call.
 */
export interface SelectedAttachment {
  readonly connection: DeploymentConnection;
  readonly resolved: ResolvedConnection;
}

export interface HostAttachment {
  current(): Promise<SelectedAttachment>;
  currentKey(): string | null;
}

type HostOAuth = Pick<
  NativeOAuthManager,
  | "abandonHostSignIn"
  | "signInHome"
  | "hostCredentialState"
  | "recoverHostAuthorization"
  | "signOutHost"
  | "subscribe"
  | "subscribeHostCredentials"
>;

/**
 * The machine that runs a Personal Host owns its session directly, with no
 * credential to exchange. Only a supervisor that actually launched the Host
 * can answer this, so the application supplies it; a phone never does.
 */
export interface LocalOwnerSession {
  ownsHostSession(resolved: Pick<ResolvedConnection, "access">): boolean;
  recoverOwnerSession(resolved: Pick<ResolvedConnection, "access">): Promise<boolean>;
}

type HostSessionListener = (observation: HostSessionObservation) => void;

/**
 * Owns Host-session truth for every attachment method.
 *
 * Account OAuth deliberately is not part of this interface. Account grants are
 * only one way to establish a Host-local session; once established, the Host
 * session remains valid independently of Account credential refreshes.
 */
export class HostSession implements HostSessionRecovery {
  readonly #retiredAttempts = new Map<string, Promise<unknown>[]>();
  readonly #blockedDeployments = new Set<string>();
  readonly #authorizationControllers = new Map<string, AbortController>();
  readonly #assertSessionAllowed: (deploymentId: string) => Promise<void>;
  readonly #onSessionEstablished: (attachment: SelectedAttachment) => Promise<void> | void;
  readonly #onUnauthorized: (attachment: SelectedAttachment) => Promise<void>;
  readonly #onSessionEnded: (attachment: SelectedAttachment) => Promise<void>;
  readonly #endedSessions = new Map<string, Promise<void>>();
  readonly #abandonEpochs = new Map<string, number>();
  #lastOAuthReadyKey: string | null = null;
  readonly #accountCredentialRejected: () => void | Promise<void>;
  readonly #onDispose: (() => void) | undefined;
  readonly #attachment: HostAttachment;
  readonly #attemptDeployments = new Map<string, string>();
  readonly #clearDeploymentSession: (deploymentId: string) => Promise<void>;
  readonly #establishments = new Map<string, Promise<HostSessionObservation>>();
  readonly #exchange: Pick<HostSessionExchange, "establish" | "probe" | "supports">;
  readonly #listeners = new Set<HostSessionListener>();
  readonly #localOwner: LocalOwnerSession;
  readonly #now: () => number;
  readonly #oauth: HostOAuth;
  readonly #recoveries = new Map<string, Promise<HostSessionRecoveryOutcome>>();
  readonly #recoveryCooldownMs: number;
  readonly #recoveryFailures = new Map<
    string,
    { readonly at: number; readonly outcome: HostSessionRecoveryOutcome; readonly pauseMs: number }
  >();
  readonly #unsubscribeAccount: () => void;
  readonly #unsubscribeOAuth: () => void;
  #disposed = false;

  constructor(options: {
    readonly assertSessionAllowed?: (deploymentId: string) => Promise<void>;
    readonly onSessionEstablished?: (attachment: SelectedAttachment) => Promise<void> | void;
    readonly onUnauthorized?: (attachment: SelectedAttachment) => Promise<void>;
    readonly onSessionEnded?: (attachment: SelectedAttachment) => Promise<void>;
    readonly accountCredentialRejected?: () => void | Promise<void>;
    readonly onDispose?: () => void;
    readonly attachment: HostAttachment;
    readonly clearDeploymentSession: (deploymentId: string) => Promise<void>;
    readonly exchange: Pick<HostSessionExchange, "establish" | "probe" | "supports">;
    readonly localOwner: LocalOwnerSession;
    readonly now?: () => number;
    readonly oauth: HostOAuth;
    readonly recoveryCooldownMs?: number;
  }) {
    this.#assertSessionAllowed = options.assertSessionAllowed ?? (async () => undefined);
    this.#onSessionEstablished = options.onSessionEstablished ?? (() => undefined);
    this.#onUnauthorized = options.onUnauthorized ?? (async () => undefined);
    this.#onSessionEnded = options.onSessionEnded ?? (async () => undefined);
    this.#accountCredentialRejected = options.accountCredentialRejected ?? (() => undefined);
    this.#onDispose = options.onDispose;
    this.#attachment = options.attachment;
    this.#clearDeploymentSession = options.clearDeploymentSession;
    this.#exchange = options.exchange;
    this.#localOwner = options.localOwner;
    this.#now = options.now ?? (() => performance.now());
    this.#oauth = options.oauth;
    this.#recoveryCooldownMs = boundedRecoveryCooldown(
      options.recoveryCooldownMs ?? defaultRecoveryCooldownMs,
    );
    this.#unsubscribeOAuth = options.oauth.subscribeHostCredentials((state) => {
      this.#recoveryFailures.clear();
      this.#publishOAuthStateIfCurrent(state);
    });
    // A failure says nothing about the credential a new sign-in brought.
    this.#unsubscribeAccount = options.oauth.subscribe(() => this.#recoveryFailures.clear());
  }

  subscribe(listener: HostSessionListener): () => void {
    this.#assertActive();
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Drops every live attempt and pending browser flow for one Deployment. */
  abandonAuthorization(deploymentId: string): void {
    this.#assertActive();
    this.#abandonEpochs.set(deploymentId, this.#abandonEpoch(deploymentId) + 1);
    this.#authorizationControllers
      .get(deploymentId)
      ?.abort(new Error("This Deployment's authorization was stopped."));
    this.#authorizationControllers.delete(deploymentId);
    for (const [key, owner] of this.#attemptDeployments) {
      if (owner !== deploymentId) continue;
      this.#establishments.delete(key);
      this.#recoveries.delete(key);
      this.#recoveryFailures.delete(key);
      this.#attemptDeployments.delete(key);
    }
    this.#oauth.abandonHostSignIn(DeploymentIdSchema.parse(deploymentId));
  }

  assertSessionAllowed(deploymentId: string): Promise<void> {
    return this.#assertAuthorization(deploymentId, this.#abandonEpoch(deploymentId));
  }

  blockDeployment(deploymentId: string): void {
    this.#blockedDeployments.add(deploymentId);
    const pending = this.#retiredAttempts.get(deploymentId) ?? [];
    for (const [key, owner] of this.#attemptDeployments) {
      if (owner !== deploymentId) continue;
      const attempt = this.#establishments.get(key) ?? this.#recoveries.get(key);
      if (attempt) pending.push(attempt);
    }
    this.#retiredAttempts.set(deploymentId, pending);
    this.abandonAuthorization(deploymentId);
  }

  async allowDeployment(deploymentId: string): Promise<void> {
    const epoch = this.#abandonEpoch(deploymentId);
    await Promise.allSettled(this.#retiredAttempts.get(deploymentId) ?? []);
    if (this.#abandonEpoch(deploymentId) !== epoch)
      throw new HostSessionError("blocked", "Device setup changed before authorization resumed.");
    this.#retiredAttempts.delete(deploymentId);
    this.abandonAuthorization(deploymentId);
    this.#blockedDeployments.delete(deploymentId);
  }

  sessionEnded(attachment: SelectedAttachment): void {
    const id = attachment.resolved.deploymentId;
    if (this.#endedSessions.has(id)) return;
    const pending = this.#onSessionEnded(attachment);
    this.#endedSessions.set(id, pending);
    void pending
      .finally(() => {
        if (this.#endedSessions.get(id) === pending) this.#endedSessions.delete(id);
      })
      .catch(() => undefined);
  }

  async #assertAuthorization(deploymentId: string, epoch: number): Promise<void> {
    await this.#endedSessions.get(deploymentId);
    await this.#assertSessionAllowed(deploymentId);
    if (
      this.#disposed ||
      this.#blockedDeployments.has(deploymentId) ||
      this.#abandonEpoch(deploymentId) !== epoch
    )
      throw new HostSessionError(
        "blocked",
        "This device was signed out. Connect it again to reconnect.",
      );
  }

  #authorizationSignal(deploymentId: string): AbortSignal {
    const current = this.#authorizationControllers.get(deploymentId);
    if (current) return current.signal;
    const controller = new AbortController();
    this.#authorizationControllers.set(deploymentId, controller);
    return controller.signal;
  }

  async establish(deploymentId: string, interactive = true): Promise<HostSessionObservation> {
    this.#assertActive();
    const epoch = this.#abandonEpoch(deploymentId);
    await this.#assertAuthorization(deploymentId, epoch);
    const attachment = await this.#attachment.current();
    await this.#assertAuthorization(deploymentId, epoch);
    if (attachment.resolved.deploymentId !== deploymentId) {
      throw new Error("The selected deployment changed before access was established.");
    }
    const key = attachment.resolved.key;
    const existing = this.#establishments.get(key);
    if (existing) return existing;
    const activeRecovery = this.#recoveries.get(key);
    const establishment = (
      activeRecovery
        ? activeRecovery.then((outcome) => observationFromRecovery(attachment.resolved, outcome))
        : this.#establishExact(attachment, epoch, interactive)
    ).then(async (observation) => {
      await this.#assertAuthorization(deploymentId, epoch);
      this.#assertCurrent(key);
      if (this.#abandonEpoch(deploymentId) === epoch) {
        if (!activeRecovery && observation.outcome === "ready") {
          this.#notifySessionEstablished(attachment);
        }
        this.#publish(observation);
      }
      return observation;
    });
    this.#establishments.set(key, establishment);
    this.#attemptDeployments.set(key, deploymentId);
    try {
      return await establishment;
    } finally {
      if (this.#establishments.get(key) === establishment) this.#establishments.delete(key);
      this.#forgetIdleKey(key);
    }
  }

  async recoverUnauthorized(attachment: SelectedAttachment): Promise<HostSessionRecoveryOutcome> {
    this.#assertActive();
    const key = attachment.resolved.key;
    const deploymentId = attachment.resolved.deploymentId;
    const epoch = this.#abandonEpoch(deploymentId);
    try {
      await this.#onUnauthorized(attachment);
      await this.#assertAuthorization(deploymentId, epoch);
    } catch {
      return "blocked";
    }
    const existing = this.#recoveries.get(key);
    if (existing) return existing;
    const establishment = this.#establishments.get(key);
    if (establishment) {
      return establishment.then(
        (observation) => recoveryFromObservation(attachment.resolved, observation),
        (error: unknown) => recoveryFailure(error),
      );
    }
    const failure = this.#recoveryFailures.get(key);
    if (failure && this.#now() - failure.at < failure.pauseMs) return failure.outcome;
    const recovery = (async () => {
      if (!this.#isCurrent(key)) return "unavailable" as const;
      const recovered = await this.#recoverExact(attachment, epoch);
      try {
        await this.#assertAuthorization(deploymentId, epoch);
      } catch {
        await this.#clearDeploymentSession(deploymentId);
        return "blocked" as const;
      }
      return recovered === "recovered" && !this.#isCurrent(key)
        ? ("unavailable" as const)
        : recovered;
    })().then((outcome) => {
      if (outcome === "recovered") {
        this.#recoveryFailures.delete(key);
        this.#notifySessionEstablished(attachment);
      } else {
        // A no is asked again after the whole pause. A computer that Opensteer has just switched to
        // may only need some seconds more, and then nobody should wait for the rest of it.
        const pauseMs =
          outcome === "unavailable"
            ? Math.min(
                this.#recoveryCooldownMs,
                failure?.outcome === "unavailable" ? failure.pauseMs * 2 : unansweredCooldownMs,
              )
            : this.#recoveryCooldownMs;
        this.#recoveryFailures.set(key, { at: this.#now(), outcome, pauseMs });
      }
      return outcome;
    });
    this.#recoveries.set(key, recovery);
    this.#attemptDeployments.set(key, attachment.resolved.deploymentId);
    try {
      return await recovery;
    } finally {
      if (this.#recoveries.get(key) === recovery) this.#recoveries.delete(key);
      this.#forgetIdleKey(key);
    }
  }

  async signOut(attachment: SelectedAttachment): Promise<void> {
    this.#assertActive();
    await this.#clearDeploymentSession(attachment.resolved.deploymentId);
    if (supportsHostNativeSignIn(attachment.resolved.bootstrapMethods)) {
      await this.#oauth.signOutHost(attachment.connection);
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const controller of this.#authorizationControllers.values()) controller.abort();
    this.#authorizationControllers.clear();
    this.#unsubscribeOAuth();
    this.#unsubscribeAccount();
    this.#listeners.clear();
    this.#establishments.clear();
    this.#recoveries.clear();
    this.#recoveryFailures.clear();
    this.#attemptDeployments.clear();
    this.#onDispose?.();
  }

  #abandonEpoch(deploymentId: string): number {
    return this.#abandonEpochs.get(deploymentId) ?? 0;
  }

  #forgetIdleKey(key: string): void {
    if (this.#establishments.has(key) || this.#recoveries.has(key)) return;
    this.#attemptDeployments.delete(key);
  }

  /**
   * One decision, three outcomes, taken from the resolved access arm rather
   * than by probing each possibility in turn: this machine already owns the
   * session, the attachment presents a credential to the one session-exchange
   * contract, or the Host signs the person in itself.
   */
  async #establishExact(
    attachment: SelectedAttachment,
    epoch: number,
    interactive: boolean,
  ): Promise<HostSessionObservation> {
    const { connection, resolved } = attachment;
    if (resolved.access === "owner") {
      if (this.#localOwner.ownsHostSession(resolved)) return observation(resolved, "ready");
      throw new HostSessionError(
        "unavailable",
        "That computer can’t be used from here yet. Sign in to Opensteer on it, then try again.",
      );
    }

    if (this.#exchange.supports(resolved) || resolved.access === "private") {
      try {
        const probe = await this.#exchange.probe(resolved);
        if (probe === "authenticated") return observation(resolved, "ready");
        if (probe === "blocked") {
          return observation(resolved, "blocked", "This Opensteer no longer lets this device in.");
        }
        if (!this.#exchange.supports(resolved)) {
          return observation(
            resolved,
            "needs-sign-in",
            "Sign in to your Opensteer account to reconnect.",
          );
        }
        await this.#assertAuthorization(resolved.deploymentId, epoch);
        await this.#exchange.establish(resolved, {
          signal: this.#authorizationSignal(resolved.deploymentId),
        });
        try {
          await this.#assertAuthorization(resolved.deploymentId, epoch);
        } catch (error) {
          await this.#clearDeploymentSession(resolved.deploymentId);
          throw error;
        }
        return observation(resolved, "ready");
      } catch (error) {
        return this.#establishmentFailure(resolved, error);
      }
    }

    if (supportsHostNativeSignIn(resolved.bootstrapMethods)) {
      const before = this.#oauth.hostCredentialState(connection);
      if (before.status === "authorizing") {
        return observation(resolved, "authorizing", before.detail ?? undefined);
      }
      if (this.#abandonEpoch(resolved.deploymentId) !== epoch) {
        throw new HostSessionError(
          "unavailable",
          "Signing in to this Opensteer was stopped before it opened.",
        );
      }
      try {
        return oauthObservation(await this.#oauth.signInHome(connection, interactive));
      } catch (error) {
        if (error instanceof HostSignInOutcomeError) {
          if (error.outcome.status === "sign-in-required" || error.outcome.status === "suppressed")
            return observation(resolved, "needs-sign-in", error.message);
          if (error.outcome.status === "update-required")
            return observation(
              resolved,
              "blocked",
              error.message,
              updateRequiredReason(error.outcome.error),
            );
        }
        throw error;
      }
    }

    throw new HostSessionError(
      "unavailable",
      "That computer can’t be used from here yet. Sign in to Opensteer on it, then try again.",
    );
  }

  async #recoverExact(
    attachment: SelectedAttachment,
    epoch: number,
  ): Promise<HostSessionRecoveryOutcome> {
    const { connection, resolved } = attachment;
    try {
      if (resolved.access === "owner") {
        return (await this.#localOwner.recoverOwnerSession(resolved)) ? "recovered" : "unavailable";
      }
      if (this.#exchange.supports(resolved)) {
        await this.#assertAuthorization(resolved.deploymentId, epoch);
        await this.#exchange.establish(resolved, {
          signal: this.#authorizationSignal(resolved.deploymentId),
        });
        return "recovered";
      }
      if (supportsHostNativeSignIn(resolved.bootstrapMethods)) {
        return (await this.#oauth.recoverHostAuthorization(connection, resolved.authorization))
          ? "recovered"
          : "account-required";
      }
      return "unsupported";
    } catch (error) {
      return recoveryFailure(error);
    }
  }

  #establishmentFailure(resolved: ResolvedConnection, error: unknown): HostSessionObservation {
    const failure = recoveryFailure(error);
    if (failure === "account-required") {
      void Promise.resolve(this.#accountCredentialRejected()).catch(() => undefined);
      return observation(
        resolved,
        "needs-sign-in",
        "Sign in to your Opensteer account again to reconnect.",
      );
    }
    if (failure === "blocked") {
      return observation(
        resolved,
        "blocked",
        presentActionFailure(error, "connect"),
        error instanceof HostSessionExchangeError ? error.reason : undefined,
      );
    }
    throw new HostSessionError("unavailable", presentActionFailure(error, "open this Opensteer"), {
      cause: error,
    });
  }

  #publishOAuthStateIfCurrent(state: HostOAuthState): void {
    if (
      this.#disposed ||
      this.#blockedDeployments.has(state.connection.authority.document.deploymentId) ||
      !this.#isCurrent(state.key)
    )
      return;
    const next = oauthObservation(state);
    if (next.outcome === "ready") {
      if (this.#lastOAuthReadyKey !== state.key) {
        this.#lastOAuthReadyKey = state.key;
        void this.#attachment
          .current()
          .then((attachment) => {
            if (
              !this.#disposed &&
              attachment.resolved.key === state.key &&
              !this.#blockedDeployments.has(attachment.resolved.deploymentId)
            ) {
              this.#notifySessionEstablished(attachment);
            }
          })
          .catch(() => undefined);
      }
    } else if (this.#lastOAuthReadyKey === state.key) {
      this.#lastOAuthReadyKey = null;
    }
    this.#publish(next);
  }

  #notifySessionEstablished(attachment: SelectedAttachment): void {
    void Promise.resolve()
      .then(() => this.#onSessionEstablished(attachment))
      .catch(() => undefined);
  }

  #publish(observation: HostSessionObservation): void {
    for (const listener of this.#listeners) {
      try {
        listener(observation);
      } catch {
        // A consumer can disappear between observation and delivery.
      }
    }
  }

  #assertCurrent(key: string): void {
    if (!this.#isCurrent(key)) {
      throw new Error(
        "The selected deployment’s connection changed before authorization completed.",
      );
    }
  }

  #isCurrent(key: string): boolean {
    return this.#attachment.currentKey() === key;
  }

  #assertActive(): void {
    if (this.#disposed) throw new Error("These Host sessions are disposed.");
  }
}

export class HostSessionError extends ClientOperationError {
  readonly code: HostSessionRecoveryOutcome;

  constructor(code: HostSessionRecoveryOutcome, message: string, options?: ErrorOptions) {
    // Only an unreachable Host can become reachable again on its own; every
    // other outcome needs the operator to change something first.
    super(message, code === "unavailable" ? "transient" : "blocked", options);
    this.name = "HostSessionError";
    this.code = code;
  }
}

function observation(
  attachment: { readonly deploymentId: string; readonly key: string },
  outcome: HostSessionOutcome,
  detail?: string,
  reason?: HostVersionMismatchError["code"],
): HostSessionObservation {
  return {
    attachmentKey: attachment.key,
    deploymentId: attachment.deploymentId,
    ...(detail ? { detail } : {}),
    ...(reason ? { reason } : {}),
    outcome,
  };
}

function oauthObservation(state: HostOAuthState): HostSessionObservation {
  const target = {
    deploymentId: state.connection.authority.document.deploymentId,
    key: state.key,
  };
  if (state.status === "signed-in") return observation(target, "ready");
  if (state.status === "authorizing") {
    return observation(target, "authorizing", state.detail ?? undefined);
  }
  return observation(
    target,
    "needs-sign-in",
    state.detail ?? "Sign in to this Opensteer to continue.",
  );
}

function observationFromRecovery(
  resolved: ResolvedConnection,
  outcome: HostSessionRecoveryOutcome,
): HostSessionObservation {
  if (outcome instanceof HostSignInOutcomeError)
    return observation(
      resolved,
      "blocked",
      outcome.message,
      outcome.outcome.status === "update-required"
        ? updateRequiredReason(outcome.outcome.error)
        : undefined,
    );
  if (outcome === "recovered") return observation(resolved, "ready");
  if (outcome === "blocked") {
    return observation(resolved, "blocked", "connect");
  }
  if (outcome === "account-required") {
    return observation(
      resolved,
      "needs-sign-in",
      supportsHostNativeSignIn(resolved.bootstrapMethods)
        ? "Sign in to this Opensteer to continue."
        : "Sign in to your Opensteer account again to reconnect.",
    );
  }
  throw new HostSessionError("unavailable", "open this Opensteer");
}

function supportsHostNativeSignIn(bootstrapMethods: readonly HostBootstrapMethod[]): boolean {
  return bootstrapMethods.some((method) => method === "password" || method === "oidc");
}

function recoveryFromObservation(
  _resolved: ResolvedConnection,
  observation: HostSessionObservation,
): HostSessionRecoveryOutcome {
  if (observation.outcome === "ready") return "recovered";
  if (observation.outcome === "blocked") return "blocked";
  return observation.outcome === "authorizing" || observation.outcome === "needs-sign-in"
    ? "account-required"
    : "unavailable";
}

function recoveryFailure(error: unknown): HostSessionRecoveryOutcome {
  if (error instanceof HostSignInOutcomeError && error.outcome.status === "update-required")
    return error;
  if (error instanceof HostSessionExchangeError) return error.outcome;
  if (error instanceof AccountRequestError) {
    if (error.status === 401) return "account-required";
    if (error.status === 403 || error.status === 404) return "blocked";
  }
  return "unavailable";
}

function updateRequiredReason(error: unknown): HostVersionMismatchError["code"] | undefined {
  return error instanceof HostVersionMismatchError ? error.code : undefined;
}

function boundedRecoveryCooldown(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 300_000) {
    throw new TypeError("Host session recovery cooldown is invalid.");
  }
  return value;
}
