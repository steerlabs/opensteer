import { readBoundedText } from "@opensteer/shared/boundedJson";
import {
  AccountSessionProfileSchema,
  CancelPersonalHostAccountLinkOperationResponseSchema,
  CompletePersonalHostAccountLinkRequestSchema,
  CompletePersonalHostAccountLinkResponseSchema,
  ControlPlaneErrorResponseSchema,
  IssuePersonalHostAccountLinkChallengeRequestSchema,
  IssuePersonalHostAccountLinkChallengeResponseSchema,
  IssueAccountHostSessionGrantResponseSchema,
  IssuePersonalAccountHostSessionGrantRequestSchema,
  ListAccountDeploymentsResponseSchema,
  accountPathWithUnderstanding,
  accountProfilePath,
  connectLivenessLifetimeMilliseconds,
  declareAccountUnderstanding,
  UpdateAccountDeploymentNameRequestSchema,
  UpdateAccountDeploymentNameResponseSchema,
  type AccountDeployment,
  type AccountDeploymentDirectoryEntry,
  type AccountSessionProfile,
  type CompletePersonalHostAccountLinkRequest,
  type CompletePersonalHostAccountLinkResponse,
  type ControlPlaneAccountId,
  type ControlPlaneErrorCode,
  type IssueAccountHostSessionGrantResponse,
  type IssuePersonalHostAccountLinkChallengeRequest,
  type IssuePersonalHostAccountLinkChallengeResponse,
  type IssuePersonalAccountHostSessionGrantRequest,
  type PersonalHostAccountLinkOperationId,
  type PersonalHostAccountLinkChallengeId,
} from "@opensteer/control-plane-protocol";
import { DeploymentIdSchema, bareServiceOrigin, type DeploymentId } from "@opensteer/core";
import {
  HostDiscoveryEnvelopeSchema,
  PersonalHostAccessRouteEnvelopeSchema,
  hostAuthorityIdentityMatches,
  hostKeyFingerprint,
  personalHostAccessRouteEnvelopeSha256,
  verifyHostDiscoveryEnvelope,
  sameDiscoveryDocument,
  verifyPersonalHostAccessRouteEnvelope,
} from "@opensteer/deployment-authority";
import type { DesktopDeploymentUnavailableReason } from "@opensteer/protocol/desktop";
import {
  HostVersionMismatchError,
  deploymentConnectionFromVerifiedEndpoints,
  deploymentConnectionFromVerifiedPersonalRoute,
  verifyPersonalAccessEndpoint,
  verifyAccessEndpoint,
  VerifiedAccessEndpointSchema,
  DeploymentConnectionInputSchema,
  isVisiblyNotPersonal,
  type DeploymentCatalogStore,
  type AccountDeploymentConnectionSource,
} from "./deployment-catalog.js";
import {
  ClientOperationError,
  clientTimeoutError,
  transientHttpStatus,
  unrefTimer,
} from "./operation-error.js";

const directoryTimeoutMs = 15_000;
const maximumDirectoryResponseBytes = 1 * 1_024 * 1_024;
const verificationConcurrency = 4;

export class AccountRequestError extends ClientOperationError {
  readonly code: ControlPlaneErrorCode | null;
  readonly reason: string | null;
  readonly status: number;

  constructor(input: {
    readonly code: ControlPlaneErrorCode | null;
    readonly status: number;
    readonly message: string;
    readonly reason?: string | null;
  }) {
    super(input.message, transientHttpStatus(input.status) ? "transient" : "blocked");
    this.name = "AccountRequestError";
    this.code = input.code;
    this.reason = input.reason ?? null;
    this.status = input.status;
  }
}

export interface AccountDeploymentDirectoryAuthorization {
  accountAuthorizationLease(): Promise<{
    readonly authorization: string;
    readonly issuer: string;
    readonly signal: AbortSignal;
    readonly subject: ControlPlaneAccountId;
  } | null>;
  /**
   * Who is signed in, known without a usable token. Present wherever the
   * session is held locally, so naming the Account never waits on a refresh
   * and never fails because the Account is briefly out of reach.
   */
  accountIdentity?(): { readonly issuer: string; readonly subject: ControlPlaneAccountId } | null;
}

export interface AccountHostSessionGrant {
  readonly response: IssueAccountHostSessionGrantResponse;
  readonly signal: AbortSignal;
}

/** Why one directory entry could not be verified, before it is named. */
interface DirectoryVerificationFailure {
  readonly deploymentId: DeploymentId;
  readonly reason: DesktopDeploymentUnavailableReason;
}

export interface AccountDeploymentDirectoryUnavailable extends DirectoryVerificationFailure {
  /** The directory's name for the place, since it never entered the local catalog. */
  readonly name: string;
  /** True when the Account says the person signed out on this main computer. */
  readonly signedOut?: boolean;
}

/** Where one listed Opensteer runs and whether it is moving, as the Account says. */
export interface AccountDeploymentMainComputerFacts {
  readonly deploymentId: DeploymentId;
  readonly name: string;
  readonly epoch: number;
  /** The Host instance the Account pins as its main computer's. */
  readonly activeHostInstanceId: string;
  readonly mainComputer: AccountDeploymentDirectoryEntry["mainComputer"];
  readonly leaseExpired: boolean;
  readonly transfer: AccountDeploymentDirectoryEntry["transfer"];
}

export function accountDeploymentMainComputerFacts(
  entry: AccountDeploymentDirectoryEntry,
): AccountDeploymentMainComputerFacts {
  return {
    deploymentId: entry.id,
    name: entry.name,
    epoch: entry.epoch,
    activeHostInstanceId: entry.authority.hostInstanceId,
    mainComputer: entry.mainComputer,
    leaseExpired: entry.leaseExpired,
    transfer: entry.transfer,
  };
}

export interface AccountDeploymentDirectorySync {
  /** Every Deployment the Account lists (all are this Account's own), reachable or not. */
  readonly ownedDeploymentIds: readonly DeploymentId[];
  /** The same Deployments' main computers, as listed. */
  readonly mainComputers: readonly AccountDeploymentMainComputerFacts[];
  readonly syncedDeploymentIds: readonly DeploymentId[];
  readonly unavailable: readonly AccountDeploymentDirectoryUnavailable[];
}

/**
 * Turns the Account directory into verified device-local routes.
 *
 * Account metadata is a discovery hint, never Host authorization. Every route
 * is fetched without Account credentials and must prove the exact Deployment,
 * Host instance and Account-pinned signing key before it
 * enters the local catalog.
 */
export class AccountDeploymentDirectoryService {
  readonly #accountOrigin: string | null;
  readonly #authorization: AccountDeploymentDirectoryAuthorization;
  readonly #catalog: Pick<DeploymentCatalogStore, "reconcileAccountDeployments">;
  readonly #fetch: typeof globalThis.fetch;
  readonly #personalProjection:
    | ((
        deployment: AccountDeploymentDirectoryEntry,
        source: AccountDeploymentConnectionSource,
        signal: AbortSignal,
      ) => Promise<void>)
    | undefined;
  readonly #requestTimeoutMs: number;
  #syncTail: Promise<AccountDeploymentDirectorySync> | undefined;

  constructor(options: {
    readonly accountOrigin: URL | string | null;
    readonly authorization: AccountDeploymentDirectoryAuthorization;
    readonly catalog: Pick<DeploymentCatalogStore, "reconcileAccountDeployments">;
    readonly fetch?: typeof globalThis.fetch;
    readonly requestTimeoutMs?: number;
    readonly personalProjection?: (
      deployment: AccountDeploymentDirectoryEntry,
      source: AccountDeploymentConnectionSource,
      signal: AbortSignal,
    ) => Promise<void>;
  }) {
    this.#accountOrigin =
      options.accountOrigin === null
        ? null
        : bareServiceOrigin(options.accountOrigin, "Opensteer Account origin");
    this.#authorization = options.authorization;
    this.#catalog = options.catalog;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#personalProjection = options.personalProjection;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? directoryTimeoutMs;
  }

  sync(): Promise<AccountDeploymentDirectorySync> {
    this.#syncTail ??= this.#sync().finally(() => {
      this.#syncTail = undefined;
    });
    return this.#syncTail;
  }

  /**
   * The Account's list read now, only for where each Opensteer runs: nothing is verified or
   * projected into the catalog, so it is cheap enough to ask while Opensteer moves.
   */
  async readMainComputers(): Promise<readonly AccountDeploymentMainComputerFacts[]> {
    const accountOrigin = this.#accountOrigin;
    if (accountOrigin === null) throw new Error("Opensteer account isn't available yet.");
    const credential = await this.#authorization.accountAuthorizationLease();
    if (!credential)
      throw new AccountRequestError({
        code: null,
        status: 401,
        message: "Sign in to your Opensteer account to continue.",
      });
    if (credential.issuer !== accountOrigin)
      throw new Error("The signed-in Account issuer does not match this directory.");
    const deployments = await this.#fetchDirectory(
      accountOrigin,
      credential.authorization,
      credential.signal,
    );
    return deployments.map(accountDeploymentMainComputerFacts);
  }

  get accountOrigin(): string | null {
    return this.#accountOrigin;
  }

  async accountIdentity(): Promise<{
    readonly issuer: string;
    readonly subject: ControlPlaneAccountId;
  } | null> {
    const credential =
      this.#authorization.accountIdentity?.() ??
      (await this.#authorization.accountAuthorizationLease());
    return credential ? { issuer: credential.issuer, subject: credential.subject } : null;
  }

  async readAccountProfile(): Promise<{
    readonly identity: { readonly issuer: string; readonly subject: ControlPlaneAccountId };
    readonly profile: AccountSessionProfile;
  } | null> {
    if (this.#accountOrigin === null) return null;
    try {
      const result = await this.#accountJsonWithLease(accountProfilePath, { method: "GET" });
      const parsed = AccountSessionProfileSchema.safeParse(result.body);
      if (!parsed.success) return null;
      return { identity: result.identity, profile: parsed.data };
    } catch {
      return null;
    }
  }

  async issuePersonalHostAccountLinkChallenge(
    input: IssuePersonalHostAccountLinkChallengeRequest,
  ): Promise<IssuePersonalHostAccountLinkChallengeResponse> {
    const response = await this.#accountJson(
      accountPathWithUnderstanding("/v1/account/personal-host-links/challenges"),
      {
        body: JSON.stringify(IssuePersonalHostAccountLinkChallengeRequestSchema.parse(input)),
        method: "POST",
      },
    );
    return IssuePersonalHostAccountLinkChallengeResponseSchema.parse(response);
  }

  async completePersonalHostAccountLink(
    challengeId: PersonalHostAccountLinkChallengeId,
    input: CompletePersonalHostAccountLinkRequest,
  ): Promise<CompletePersonalHostAccountLinkResponse> {
    const response = await this.#accountJson(
      accountPathWithUnderstanding(
        `/v1/account/personal-host-links/${encodeURIComponent(challengeId)}/complete`,
      ),
      {
        body: JSON.stringify(CompletePersonalHostAccountLinkRequestSchema.parse(input)),
        method: "POST",
      },
    );
    const completion = CompletePersonalHostAccountLinkResponseSchema.safeParse(response);
    if (!completion.success)
      throw new Error(
        "Opensteer accounts need an update before this Opensteer can be added. Try again later.",
      );
    return completion.data;
  }

  async cancelPersonalHostAccountLinkOperation(
    operationId: PersonalHostAccountLinkOperationId,
  ): Promise<void> {
    const response = await this.#accountJson(
      `/v1/account/personal-host-link-operations/${encodeURIComponent(operationId)}`,
      { method: "DELETE" },
    );
    const cancelled = CancelPersonalHostAccountLinkOperationResponseSchema.parse(response);
    if (cancelled.operationId !== operationId) {
      throw new Error("Opensteer account cancelled a different Personal Host link operation.");
    }
  }

  async renamePersonalDeployment(
    deploymentId: DeploymentId,
    name: string,
  ): Promise<AccountDeployment> {
    const response = await this.#accountJson(
      `/v1/account/deployments/${encodeURIComponent(deploymentId)}/name`,
      {
        body: JSON.stringify(UpdateAccountDeploymentNameRequestSchema.parse({ name })),
        method: "PUT",
      },
    );
    return UpdateAccountDeploymentNameResponseSchema.parse(response).deployment;
  }

  async issuePersonalHostSessionGrant(
    deploymentId: DeploymentId,
    input: IssuePersonalAccountHostSessionGrantRequest,
    options?: { readonly signal?: AbortSignal },
  ): Promise<AccountHostSessionGrant> {
    const result = await this.#accountJsonWithLease(
      `/v1/account/deployments/${encodeURIComponent(deploymentId)}/personal-session-grants`,
      {
        body: JSON.stringify(IssuePersonalAccountHostSessionGrantRequestSchema.parse(input)),
        method: "POST",
        ...(options?.signal ? { signal: options.signal } : {}),
      },
    );
    return {
      response: IssueAccountHostSessionGrantResponseSchema.parse(result.body),
      signal: result.signal,
    };
  }

  async #sync(): Promise<AccountDeploymentDirectorySync> {
    const accountOrigin = this.#accountOrigin;
    if (accountOrigin === null) {
      throw new Error("Opensteer account deployment discovery isn't available yet.");
    }
    const credential = await this.#authorization.accountAuthorizationLease();
    if (!credential)
      throw new Error("Sign in to your Opensteer account to see your computers and servers.");
    if (credential.issuer !== accountOrigin) {
      throw new Error("The signed-in Account issuer does not match this directory.");
    }
    const source: AccountDeploymentConnectionSource = {
      issuer: credential.issuer,
      kind: "account",
      subject: credential.subject,
    };
    const deployments = await this.#fetchDirectory(
      accountOrigin,
      credential.authorization,
      credential.signal,
    );
    const syncedDeploymentIds: DeploymentId[] = [];
    const unavailable: AccountDeploymentDirectoryUnavailable[] = [];
    const connections: ReturnType<typeof deploymentConnectionFromVerifiedEndpoints>[] = [];
    for (let offset = 0; offset < deployments.length; offset += verificationConcurrency) {
      const batch = deployments.slice(offset, offset + verificationConcurrency);
      const results = await Promise.all(
        batch.map((deployment) => this.#verify(deployment, source)),
      );
      for (const [index, result] of results.entries()) {
        if ("connection" in result) {
          const deployment = batch[index]!;
          if (deployment.reachability === "routed") {
            credential.signal.throwIfAborted();
            await this.#personalProjection?.(deployment, source, credential.signal);
          }
          connections.push(result.connection);
          syncedDeploymentIds.push(result.deploymentId);
        } else {
          const deployment = batch[index]!;
          unavailable.push({
            ...result,
            name: deployment.name,
            ...(deployment.mainComputer?.signedOut ? { signedOut: true } : {}),
          });
        }
      }
    }
    credential.signal.throwIfAborted();
    await this.#catalog.reconcileAccountDeployments({
      connections,
      directoryDeployments: deployments,
      source,
    });
    return {
      ownedDeploymentIds: deployments.map(({ id }) => id),
      mainComputers: deployments.map(accountDeploymentMainComputerFacts),
      syncedDeploymentIds,
      unavailable,
    };
  }

  async #fetchDirectory(
    accountOrigin: string,
    authorization: string,
    accountSignal: AbortSignal,
  ): Promise<readonly AccountDeploymentDirectoryEntry[]> {
    const url = declareAccountUnderstanding(new URL("/v1/account/deployments", accountOrigin));
    const endpoint = url.toString();
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(clientTimeoutError("Account Host discovery timed out.")),
      this.#requestTimeoutMs,
    );
    unrefTimer(timeout);
    const relayAccountAbort = () => controller.abort(accountSignal.reason);
    if (accountSignal.aborted) relayAccountAbort();
    else accountSignal.addEventListener("abort", relayAccountAbort, { once: true });
    try {
      const response = await this.#fetch(endpoint, {
        cache: "no-store",
        credentials: "omit",
        headers: { accept: "application/json", authorization },
        method: "GET",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      });
      accountSignal.throwIfAborted();
      if (response.redirected || (response.url !== "" && response.url !== endpoint)) {
        throw new Error("Account Host discovery must not redirect.");
      }
      if (!response.ok) throw new Error("Account Host discovery was rejected.");
      if (response.headers.get("content-type")?.split(";", 1)[0]?.trim() !== "application/json") {
        throw new Error("Account Host discovery returned an invalid response.");
      }
      const decoded = JSON.parse(
        await readBoundedText(response, {
          maximumBytes: maximumDirectoryResponseBytes,
          signal: controller.signal,
          sizeError: () => new Error("Account Host discovery response is too large."),
        }),
      ) as unknown;
      // An older Account may still list a team server: it is dropped here, by the rule the
      // saved catalog applies, before anything counts or reconciles the list.
      return ListAccountDeploymentsResponseSchema.parse(withoutRetiredRows(decoded)).deployments;
    } catch (error) {
      if (controller.signal.aborted) {
        throw controller.signal.reason instanceof Error
          ? controller.signal.reason
          : new Error("Account Host discovery was cancelled.", { cause: error });
      }
      if (error instanceof SyntaxError) {
        throw new Error("Account Host discovery returned an invalid response.");
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      accountSignal.removeEventListener("abort", relayAccountAbort);
    }
  }

  /**
   * One Account API call with this service's credential, timeout and error reading,
   * for other Account features (Cloud Computers) so the app keeps one Account client.
   */
  accountRequest(
    path: string,
    input: { readonly method: "DELETE" | "GET" | "POST" | "PUT"; readonly body?: string },
  ): Promise<unknown> {
    return this.#accountJson(path, input);
  }

  async #accountJson(
    path: string,
    input: { readonly method: "DELETE" | "GET" | "POST" | "PUT"; readonly body?: string },
  ): Promise<unknown> {
    return (await this.#accountJsonWithLease(path, input)).body;
  }

  async #accountJsonWithLease(
    path: string,
    input: {
      readonly method: "DELETE" | "GET" | "POST" | "PUT";
      readonly body?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<{
    readonly body: unknown;
    readonly identity: { readonly issuer: string; readonly subject: ControlPlaneAccountId };
    readonly signal: AbortSignal;
  }> {
    input.signal?.throwIfAborted();
    const accountOrigin = this.#accountOrigin;
    if (accountOrigin === null) {
      throw new Error("Opensteer account isn't available yet.");
    }
    const lease = await this.#authorization.accountAuthorizationLease();
    input.signal?.throwIfAborted();
    if (!lease || !/^Bearer [^\p{Control}\s]+$/u.test(lease.authorization)) {
      // Reported as an unauthorized Account request so every caller classifies
      // a missing credential exactly like a rejected one.
      throw new AccountRequestError({
        code: null,
        status: 401,
        message: "Sign in to your Opensteer account to continue.",
      });
    }
    if (lease.issuer !== accountOrigin) {
      throw new Error("The signed-in Account issuer does not match this service.");
    }
    const endpoint = new URL(path, accountOrigin).toString();
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(clientTimeoutError("Opensteer account request timed out.")),
      this.#requestTimeoutMs,
    );
    unrefTimer(timeout);
    const relayAccountAbort = () => controller.abort(lease.signal.reason);
    if (lease.signal.aborted) relayAccountAbort();
    else lease.signal.addEventListener("abort", relayAccountAbort, { once: true });
    const relayCallerAbort = () => controller.abort(input.signal?.reason);
    if (input.signal?.aborted) relayCallerAbort();
    else input.signal?.addEventListener("abort", relayCallerAbort, { once: true });
    try {
      const response = await this.#fetch(endpoint, {
        cache: "no-store",
        credentials: "omit",
        headers: {
          accept: "application/json",
          authorization: lease.authorization,
          ...(input.body === undefined ? {} : { "content-type": "application/json" }),
        },
        method: input.method,
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
        ...(input.body === undefined ? {} : { body: input.body }),
      });
      lease.signal.throwIfAborted();
      input.signal?.throwIfAborted();
      if (response.redirected || (response.url !== "" && response.url !== endpoint)) {
        throw new Error("Opensteer Account requests must not redirect.");
      }
      const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim();
      if (!response.ok) {
        const errorBody =
          contentType === "application/json"
            ? ControlPlaneErrorResponseSchema.safeParse(
                JSON.parse(
                  await readBoundedText(response, {
                    maximumBytes: maximumDirectoryResponseBytes,
                    signal: controller.signal,
                    sizeError: () => new Error("Account Host discovery response is too large."),
                  }),
                ) as unknown,
              ).data
            : undefined;
        if (contentType !== "application/json") await response.body?.cancel();
        throw new AccountRequestError({
          code: errorBody?.error.code ?? null,
          reason: errorBody?.error.reason ?? null,
          status: response.status,
          message: errorBody?.error.message ?? `Opensteer account request was rejected.`,
        });
      }
      if (contentType !== "application/json") {
        throw new Error("Opensteer account returned an invalid response.");
      }
      const body = JSON.parse(
        await readBoundedText(response, {
          maximumBytes: maximumDirectoryResponseBytes,
          signal: controller.signal,
          sizeError: () => new Error("Account Host discovery response is too large."),
        }),
      ) as unknown;
      lease.signal.throwIfAborted();
      input.signal?.throwIfAborted();
      return {
        body,
        identity: { issuer: lease.issuer, subject: lease.subject },
        signal: lease.signal,
      };
    } catch (error) {
      if (controller.signal.aborted) {
        throw controller.signal.reason instanceof Error
          ? controller.signal.reason
          : new Error("The Opensteer account request was cancelled.", { cause: error });
      }
      if (error instanceof SyntaxError) {
        throw new Error("The Opensteer account returned an invalid response.");
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      lease.signal.removeEventListener("abort", relayAccountAbort);
      input.signal?.removeEventListener("abort", relayCallerAbort);
    }
  }

  async #verify(
    deployment: AccountDeploymentDirectoryEntry,
    source: AccountDeploymentConnectionSource,
  ): Promise<
    | {
        readonly connection: ReturnType<typeof deploymentConnectionFromVerifiedEndpoints>;
        readonly deploymentId: DeploymentId;
      }
    | DirectoryVerificationFailure
  > {
    const deploymentId = DeploymentIdSchema.parse(deployment.id);
    if (deployment.lifecycle !== "active") {
      return { deploymentId, reason: "not-active" };
    }
    let discovery;
    let authorityEnvelope;
    try {
      authorityEnvelope = HostDiscoveryEnvelopeSchema.parse(deployment.authorityEnvelope);
      discovery = verifyHostDiscoveryEnvelope(authorityEnvelope);
      if (
        !hostAuthorityIdentityMatches(
          discovery,
          hostKeyFingerprint(authorityEnvelope.publicKey.spki),
          deployment.authority,
        )
      ) {
        return { deploymentId, reason: "identity-mismatch" };
      }
      if (
        deployment.reachability === "canonical" &&
        deployment.canonicalOrigin !== discovery.canonicalOrigin
      ) {
        return { deploymentId, reason: "identity-mismatch" };
      }
    } catch {
      return { deploymentId, reason: "identity-mismatch" };
    }
    const signedOut = deployment.mainComputer?.signedOut === true;
    try {
      if (deployment.reachability === "routed") {
        const unroutableConnection = (input: {
          readonly accountLivenessExpiresAt: string | null;
          readonly personalAccessRoute: ReturnType<
            typeof verifyPersonalHostAccessRouteEnvelope
          > | null;
          readonly asleep?: boolean;
          readonly signedOut?: boolean;
        }) =>
          DeploymentConnectionInputSchema.parse({
            accountLivenessExpiresAt: input.accountLivenessExpiresAt,
            authority: authorityEnvelope,
            bootstrapMethods: [],
            endpoints: [
              VerifiedAccessEndpointSchema.parse({
                kind: "canonical",
                origin: discovery.canonicalOrigin,
                verifiedAt: deployment.updatedAt,
              }),
            ],
            kind: "personal",
            ...(input.signedOut ? { mainComputerSignedOut: true } : {}),
            ...(input.asleep ? { mainComputerAsleep: true } : {}),
            name: deployment.name,
            personalAccessRoute: input.personalAccessRoute,
            preferredEndpointOrigin: null,
            reachability: "routed",
            source,
          });
        const projected = deployment.connectRoute;
        if (!projected) {
          return {
            connection: unroutableConnection({
              accountLivenessExpiresAt: null,
              personalAccessRoute: null,
              signedOut,
            }),
            deploymentId,
          };
        }
        const accessRoute = verifyPersonalHostAccessRouteEnvelope(
          PersonalHostAccessRouteEnvelopeSchema.parse(projected),
        );
        if (
          !sameDiscoveryDocument(accessRoute.document.authority, discovery) ||
          hostKeyFingerprint(accessRoute.publicKey.spki) !==
            hostKeyFingerprint(authorityEnvelope.publicKey.spki)
        ) {
          return { deploymentId, reason: "identity-mismatch" };
        }
        if (signedOut) {
          return {
            connection: unroutableConnection({
              accountLivenessExpiresAt: null,
              personalAccessRoute: accessRoute,
              signedOut: true,
            }),
            deploymentId,
          };
        }
        // Account liveness is a coarse 2-minute heartbeat compared against the
        // device clock. When it looks expired, still probe the signed Connect
        // route with a short bounded timeout: a live cryptographically verified
        // Host is stronger evidence than a stale heartbeat, and an unreachable
        // route falls right back to the asleep projection.
        const livenessExpired =
          !deployment.lastSeenAt || Date.parse(deployment.lastSeenAt.expiresAt) <= Date.now();
        let verified;
        try {
          verified = await verifyPersonalAccessEndpoint({
            expectedDeploymentId: deploymentId,
            expectedDiscovery: discovery,
            fetch: this.#fetch,
            origin: accessRoute.document.route.origin,
            ...(livenessExpired ? { timeoutMs: 3_000 } : {}),
          });
        } catch (error) {
          if (livenessExpired && !(error instanceof HostVersionMismatchError)) {
            return {
              connection: unroutableConnection({
                accountLivenessExpiresAt: deployment.lastSeenAt?.expiresAt ?? deployment.updatedAt,
                personalAccessRoute: accessRoute,
                asleep: true,
              }),
              deploymentId,
            };
          }
          throw error;
        }
        // The canonical envelope digest is what the Host itself compares, so
        // the two sides agree without depending on property order.
        if (
          !sameDiscoveryDocument(verified.discovery, discovery) ||
          personalHostAccessRouteEnvelopeSha256(verified.accessRoute) !==
            personalHostAccessRouteEnvelopeSha256(accessRoute)
        ) {
          return { deploymentId, reason: "identity-mismatch" };
        }
        // When a live cryptographic probe proves the Host is awake past an
        // expired Account heartbeat, refresh the projected liveness lease so
        // desktop and mobile both agree it is ready.
        const accountLivenessExpiresAt = livenessExpired
          ? new Date(
              Date.parse(verified.endpoint.verifiedAt) + connectLivenessLifetimeMilliseconds,
            ).toISOString()
          : (deployment.lastSeenAt?.expiresAt ?? null);
        return {
          connection: deploymentConnectionFromVerifiedPersonalRoute({
            accountLivenessExpiresAt,
            name: deployment.name,
            source,
            verified,
          }),
          deploymentId,
        };
      }
      const verified = await verifyAccessEndpoint({
        expectedDeploymentId: deploymentId,
        expectedHostKeyFingerprint: deployment.authority.hostKeyFingerprint,
        fetch: this.#fetch,
        kind: "canonical",
        origin: deployment.canonicalOrigin,
      });
      if (
        !hostAuthorityIdentityMatches(
          verified.discovery,
          hostKeyFingerprint(verified.discoveryEnvelope.publicKey.spki),
          deployment.authority,
        )
      ) {
        return { deploymentId, reason: "identity-mismatch" };
      }
      return {
        connection: deploymentConnectionFromVerifiedEndpoints({
          endpoints: [verified],
          // A Home on its own server is listed at its canonical origin.
          kind: "personal",
          ...(signedOut ? { mainComputerSignedOut: true } : {}),
          name: deployment.name,
          source,
        }),
        deploymentId,
      };
    } catch (error) {
      // A Host that answered and named a protocol epoch is not unreachable —
      // it is on the wrong side of one, and only its own side can repair that.
      if (error instanceof HostVersionMismatchError) {
        return { deploymentId, reason: error.code };
      }
      return { deploymentId, reason: "host-unavailable" };
    }
  }
}

function withoutRetiredRows(decoded: unknown): unknown {
  if (typeof decoded !== "object" || decoded === null || !("deployments" in decoded))
    return decoded;
  const { deployments } = decoded;
  if (!Array.isArray(deployments)) return decoded;
  return { ...decoded, deployments: deployments.filter((row) => !isVisiblyNotPersonal(row)) };
}
