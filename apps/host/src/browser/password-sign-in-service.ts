import type { PersonalCommitReaction } from "@opensteer/database/personal-mutation";
import { BrowserSessionIdSchema } from "@opensteer/protocol/browser";
import { randomUUID } from "node:crypto";
import {
  OpensteerError,
  type Request,
  type RequestId,
  type RunId,
  type AgentConnectionId,
  type AgentOperationId,
  type BrowserProfileId,
  type RunnerId,
  type ThreadId,
  type UserId,
  type DeploymentId,
  type WorkOwner,
  requestOrigin,
} from "@opensteer/core";
import type { AgentWorkBinding, RequestStore } from "@opensteer/database";
import {
  cardUseLifetimeMs,
  type CardAvailability,
  type UseCardResult,
  UseCardResultSchema,
  passwordSignInAgentWaitMs,
  passwordLoginLifetimeMs,
  loginEnvelopeMaxLifetimeMs,
  PasswordSignInRequesterSchema,
  PasswordSignInRequestResponseSchema,
  type SavedLoginResult,
  type LoginText,
  type LoginReceiverKey,
  type LoginEnvelopeBinding,
  type LoginSealResult,
  type PasswordSignInAvailability,
  type PasswordSignInCancelReason,
  type LoginAuthorizationOutcome,
  type PasswordSignInCard,
  type PasswordSignInAuthorityCommand,
} from "@opensteer/protocol";
import { browserSiteDomain } from "@opensteer/browser-profile/source-state";
import type { ComputerAppHub, PasswordSignInHubEvent } from "../computer-apps/computer-app-hub.js";
import { canonicalJson } from "@opensteer/shared/canonicalJson";

interface PasswordSignInComputer {
  readonly name: string;
  readonly runnerId: RunnerId;
}

const defaultDeclineAnswerMs = 10_000;
const settlementRetryMs = 10_000;
const sweepPageSize = 64;

type PasswordSignInRequests = Pick<
  RequestStore,
  | "get"
  | "revision"
  | "hasActiveRunPasswordSignInAuthority"
  | "hasDurablePasswordSignInRequestAuthority"
  | "listPendingPasswordSignIns"
  | "openPasswordSignIn"
  | "settlePasswordSignInRequest"
> &
  Partial<Pick<RequestStore, "openAgentPasswordSignIn">>;
type Settlement = Parameters<RequestStore["settlePasswordSignInRequest"]>[0]["settlement"];
type Finish = "settled" | "ended-elsewhere" | "retrying";

/** A connected agent's direct operation asking for a saved login or card, in its open work. */
export interface AgentSignInScope {
  readonly bindingId: AgentWorkBinding;
  readonly connectionId: AgentConnectionId;
  readonly generation: number;
  readonly operationId: AgentOperationId;
  readonly grantRevision: number;
  readonly profileId: BrowserProfileId;
  readonly tabGeneration: number;
  readonly signal: AbortSignal;
  readonly authorized: (tabGeneration: number) => Promise<boolean>;
}

interface CallFields {
  /**
   * The authority a fill is scoped to beyond its deployment and site: for work in a connected
   * agent's lineage, its connection, grant revision and execution. Absent for the person's own
   * work, which shares leases as before.
   */
  readonly scope?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly surfaceId?: import("@opensteer/protocol").BrowserSurfaceId | undefined;
  readonly credential?: "card" | undefined;
  readonly callId: string;
  readonly arrivedAt?: number;
  readonly ownerId: UserId;
  readonly reason: string;
  readonly deploymentId: DeploymentId;
  /**
   * The Mac whose vault releases this login or card: for a browser page, the Mac whose
   * browser shows it. Every operation, lease and wait is that vault's alone.
   */
  readonly vaultRunnerId: RunnerId;
}
type Call = CallFields &
  (
    | { readonly runId: RunId; readonly threadId: ThreadId; readonly direct?: undefined }
    | {
        readonly runId?: undefined;
        readonly threadId?: undefined;
        readonly direct: AgentSignInScope;
      }
  );

type Operation = OperationShared &
  (
    | { credential: "login" }
    | { credential: "card"; publicCard: { brand: string; lastFour: string } | null }
  );
interface OperationShared {
  readonly id: string;
  readonly starter: Call;
  readonly target: PasswordSignInComputer;
  readonly loginRef: string;
  readonly site: string;
  readonly expiresAt: number;
  readonly calls: Map<string, Call>;
  readonly answers: Map<string, SavedLoginResult>;
  readonly waiters: Set<() => void>;
  cancelSent: PasswordSignInCancelReason | null;
  cancelledAt: number | null;
  /** The authority confirmed the cancel; it sends nothing more for this operation. */
  cancelConfirmed: boolean;
  need: "approval" | null;
  result: SavedLoginResult | null;
  requestId: RequestId | null;
  opening: Promise<void> | null;
  starting?: Promise<void>;
  sent: boolean;
  settlement: Settlement | null;
  settling: Promise<Finish> | null;
  settled: boolean;
  authorityEnded: boolean;
  pendingLease: PasswordLoginLease | null;
  deciding: boolean;
  settlementSessionId?: string | undefined;
  expectedRequestRevision?: string | undefined;
  settlementRetryAt?: number | undefined;
}

export type PasswordSignInContinuationState =
  | { readonly publishing: true }
  | {
      readonly publishing: false;
      readonly loginRef: string | undefined;
      readonly publicCard?: { readonly brand: string; readonly lastFour: string };
    };

export interface PasswordLoginLease {
  readonly loginRef: string;
  readonly deploymentId: DeploymentId;
  readonly site: string;
  readonly account: string;
  readonly publicCard?: { brand: string; lastFour: string };
  readonly expiresAt: number;
  readonly operationId: string;
}

/** Authorization settles once; the resulting lease lives until its authority ends. */
export class PasswordSignInService {
  readonly #authority: PasswordSignInServiceOptions["authority"];
  readonly #resolveVault: PasswordSignInServiceOptions["resolveVault"];
  readonly #agentWaitMs: number;
  readonly #declineAnswerMs: number;
  readonly #describe: PasswordSignInServiceOptions["describe"];
  readonly #now: () => number;
  readonly #onPendingBrowserPins: PasswordSignInServiceOptions["onPendingBrowserPins"];
  readonly #onError: (error: unknown) => void;
  readonly #leases = new Map<string, PasswordLoginLease>();
  readonly #operations = new Map<string, Operation>();
  readonly #calls = new Map<string, Operation>();
  readonly #bySite = new Map<string, Operation>();
  readonly #admissions = new Map<string, Promise<void>>();
  readonly #requests: PasswordSignInRequests;
  readonly #onDeadlineChanged: () => void;
  readonly #onContinuationReady: (requestId: RequestId) => void;
  readonly #unsubscribe: () => void;
  readonly #background = new Set<Promise<unknown>>();
  #closePromise: Promise<void> | undefined;
  #closed = false;
  #reconciling: Promise<number> | undefined;

  constructor(options: PasswordSignInServiceOptions) {
    this.#authority = options.authority;
    this.#resolveVault = options.resolveVault;
    this.#agentWaitMs = options.agentWaitMs ?? passwordSignInAgentWaitMs;
    this.#declineAnswerMs = options.declineAnswerMs ?? defaultDeclineAnswerMs;
    this.#describe = async (input) => {
      const description = await options.describe(input);
      return {
        ...description,
        deploymentName:
          description.deploymentName
            .replace(/[\p{Cc}\p{Cf}]/gu, " ")
            .trim()
            .slice(0, 120)
            .replace(/\p{Cs}/gu, "")
            .trim() || "Opensteer",
        threadTitle:
          description.threadTitle
            .replace(/[\p{Cc}\p{Cf}]/gu, " ")
            .trim()
            .slice(0, 200)
            .replace(/\p{Cs}/gu, "")
            .trim() || "An agent",
      };
    };
    this.#now = options.now ?? Date.now;
    this.#onPendingBrowserPins = options.onPendingBrowserPins;
    this.#onError = options.onError ?? (() => undefined);
    this.#onDeadlineChanged = options.onDeadlineChanged ?? (() => undefined);
    this.#onContinuationReady = options.onContinuationReady ?? (() => undefined);
    this.#requests = options.requests;
    this.#unsubscribe = this.#authority.onPasswordSignIn((runnerId, event) => {
      if (!this.#closed)
        void this.#track(this.#onAuthorityEvent(runnerId, event).catch(this.#onError));
    });
  }

  nextDeadline(): Date | null {
    let deadline = Infinity;
    for (const lease of this.#leases.values()) deadline = Math.min(deadline, lease.expiresAt);
    for (const operation of this.#operations.values()) {
      if (operation.requestId && operation.settlement && !operation.settled && !operation.settling)
        deadline = Math.min(deadline, operation.settlementRetryAt ?? operation.expiresAt);
      if (!operation.settlement || !operation.requestId)
        deadline = Math.min(
          deadline,
          operation.cancelledAt === null || operation.settlement
            ? operation.expiresAt
            : operation.cancelledAt + this.#declineAnswerMs,
        );
    }
    return Number.isFinite(deadline) ? new Date(deadline) : null;
  }

  /** Settles what is due; answers how many operations it settled, cancelled or forgot. */
  async settleDeadlines(): Promise<number> {
    return this.#reconcileOperations();
  }

  requestChanged(change: Extract<PersonalCommitReaction, { type: "requestChanged" }>): void {
    if (change.kind !== "browser.password-sign-in" || change.status === "pending") return;
    const operation = [...this.#operations.values()].find(
      (item) => item.requestId === change.requestId,
    );
    if (!operation || operation.settlement) return;
    void this.#track(
      this.#cancel(operation, change.status === "withdrawn" ? "withdrawn" : "authority-lost").catch(
        this.#onError,
      ),
    );
  }

  authorityChanged(): void {
    void this.#track(this.#reconcileOperations().catch(this.#onError));
  }

  async sweepAfterRestart(): Promise<void> {
    let after: RequestId | null = null;
    for (;;) {
      const page = await this.#requests.listPendingPasswordSignIns({ after, limit: sweepPageSize });
      for (const request of page) {
        if ([...this.#operations.values()].some((operation) => operation.requestId === request.id))
          continue;
        await this.#requests.settlePasswordSignInRequest({
          ownerId: request.requestedBy,
          requestId: request.id,
          settlement: {
            status: "fulfilled",
            response: {
              outcome:
                request.payload.kind === "browser.password-sign-in" &&
                request.payload.scope === "personal"
                  ? "interrupted"
                  : "session-closed",
            },
          },
        });
      }
      if (page.length < sweepPageSize) return;
      after = page.at(-1)?.id ?? null;
    }
  }

  async probeCard(
    ownerId: UserId,
    vaultRunnerId: RunnerId,
  ): Promise<CardAvailability | "unsupported" | "runtime-outdated"> {
    const target = await this.#resolveVault(ownerId, vaultRunnerId);
    if (!target) return "unsupported";
    if (!this.#authority.cardUseSupported?.(target.runnerId)) return "runtime-outdated";
    const result = await this.#authority.sendPasswordSignIn(target.runnerId, {
      type: "card.probe",
    });
    return result.type === "card.probe.result" ? result.cards : "unavailable";
  }

  #hasAuthority(call: Call): Promise<boolean> {
    return call.direct
      ? call.direct.authorized(call.direct.tabGeneration)
      : this.#requests.hasActiveRunPasswordSignInAuthority(authority(call));
  }

  async requestForAgent(
    input: CallFields & {
      readonly direct: AgentSignInScope;
      readonly site: string;
      readonly admitStart: () => boolean;
    },
  ): Promise<SavedLoginResult | UseCardResult> {
    input.direct.signal.throwIfAborted();
    const result =
      input.credential === "card" ? await this.requestCard(input) : await this.request(input);
    if (result.status !== "pending") return result;
    const operation = this.#calls.get(callKey(input));
    if (!operation || !result.requestId) return unavailable(input.site, "interrupted");
    const { signal } = input.direct;
    const { promise, resolve } = Promise.withResolvers<void>();
    // The person's Not now ends the Mac's side before the Request records it: the call waits
    // for that record, so a decline reads as declined, never as interrupted.
    const wake = () => {
      if (
        signal.aborted ||
        operation.settled ||
        (operation.authorityEnded && operation.cancelSent !== "declined")
      )
        resolve();
    };
    operation.waiters.add(wake);
    signal.addEventListener("abort", wake, { once: true });
    try {
      wake();
      await promise;
      if (signal.aborted) {
        await this.#cancel(operation, "authority-lost");
        signal.throwIfAborted();
      }
      const request = await this.#requests.get(result.requestId);
      if (!request || !(await input.direct.authorized(input.direct.tabGeneration)))
        return unavailable(input.site, "stopped");
      if (request.status === "pending") return unavailable(input.site, "interrupted");
      if (input.credential === "card") {
        const lease = this.leaseForOperation(operation.id);
        if (lease?.publicCard)
          return {
            status: "ready",
            site: input.site,
            cardRef: lease.loginRef,
            ...lease.publicCard,
          };
        if (request.status === "declined") return { status: "declined", site: input.site };
        return { status: "unavailable", site: input.site, reason: "interrupted" };
      }
      return this.replayResult(request, input.deploymentId, input.scope);
    } finally {
      operation.waiters.delete(wake);
      signal.removeEventListener("abort", wake);
    }
  }

  async requestCard(
    input: Call & { site: string; admitStart: () => boolean },
  ): Promise<UseCardResult> {
    if (!(await this.#hasAuthority(input)))
      return { status: "unavailable", site: input.site, reason: "stopped" };
    const target = await this.#resolveVault(input.ownerId, input.vaultRunnerId);
    if (!target) return { status: "unavailable", site: input.site, reason: "unsupported" };
    if (!this.#authority.cardUseSupported?.(target.runnerId))
      return { status: "unavailable", site: input.site, reason: "runtime-outdated" };
    const result = await this.request({ ...input, credential: "card" });
    if (result.status === "ready") {
      if (!(await this.#hasAuthority(input)))
        return { status: "unavailable", site: input.site, reason: "stopped" };
      const lease = this.#liveLease(result.loginRef);
      if (!lease?.publicCard) return { status: "unavailable", site: input.site, reason: "expired" };
      return { status: "ready", site: input.site, cardRef: result.loginRef, ...lease.publicCard };
    }
    if (result.status === "pending")
      return { status: "pending", site: input.site, requestId: result.requestId };
    if (result.status === "declined") return { status: "declined", site: input.site };
    if (result.status === "unavailable" && result.reason === "needs-approval")
      return { status: "needs-approval", site: input.site };
    if (result.status === "unavailable") {
      const mapped = UseCardResultSchema.safeParse({
        ...result,
        site: input.site,
        reason: result.reason === "no-saved-login" ? "no-saved-card" : result.reason,
      });
      if (mapped.success) return mapped.data;
    }
    return { status: "unavailable", site: input.site, reason: "interrupted" };
  }

  async probe(
    ownerId: UserId,
    vaultRunnerId: RunnerId,
    site: string,
  ): Promise<PasswordSignInAvailability> {
    const target = await this.#resolveVault(ownerId, vaultRunnerId);
    if (!target || !this.#authority.passwordSignInSupported(target.runnerId)) return "unavailable";
    const result = await this.#authority.sendPasswordSignIn(target.runnerId, {
      type: "signin.probe",
      site,
    });
    return result.type === "signin.probe.result" ? result.passwords : "unavailable";
  }

  async seal(
    input: LoginText & {
      readonly deploymentId: DeploymentId;
      readonly receiver: LoginReceiverKey;
      readonly binding: LoginEnvelopeBinding;
    },
  ): Promise<LoginSealResult> {
    const lease = this.#liveLease(input.loginRef);
    if (!lease || lease.deploymentId !== input.deploymentId || input.binding.field !== input.field)
      return { type: "login.seal.result", status: "denied" };
    const operation = this.#operations.get(lease.operationId);
    if (!operation || operation.starter.direct || input.binding.expiresAt <= this.#now())
      return { type: "login.seal.result", status: "expired" };
    const binding = {
      ...input.binding,
      expiresAt: Math.min(
        input.binding.expiresAt,
        lease.expiresAt,
        this.#now() + loginEnvelopeMaxLifetimeMs,
      ),
    };
    const result = await this.#authority.sendPasswordSignIn(operation.target.runnerId, {
      type: "login.seal",
      operationId: operation.id,
      receiver: input.receiver,
      binding,
    });
    if (this.#liveLease(input.loginRef) !== lease || input.binding.expiresAt <= this.#now())
      return { type: "login.seal.result", status: "denied" };
    if (result.type !== "login.seal.result")
      return { type: "login.seal.result", status: "unavailable" };
    if (
      result.status === "sealed" &&
      (result.envelope.binding.expiresAt > binding.expiresAt ||
        result.envelope.binding.expiresAt <= this.#now() ||
        canonicalJson({ ...result.envelope.binding, expiresAt: binding.expiresAt }) !==
          canonicalJson(binding))
    )
      return { type: "login.seal.result", status: "denied" };
    if (result.status === "denied" || result.status === "expired") this.#dropLeases(operation);
    return result;
  }

  /** What a call already answered by `request` learns again. */
  replayResult(request: Request, deploymentId?: DeploymentId, scope?: string): SavedLoginResult {
    const result = savedLoginRequestResult(request);
    if (
      result.status !== "unavailable" ||
      result.reason !== "expired" ||
      deploymentId === undefined ||
      request.payload.kind !== "browser.password-sign-in"
    )
      return result;
    return (
      this.#ready(
        { deploymentId, vaultRunnerId: request.payload.runnerId, site: result.site },
        request.payload.credential,
        scope,
      ) ?? result
    );
  }

  leaseForOperation(operationId: string): PasswordLoginLease | null {
    for (const lease of this.#leases.values()) {
      if (lease.operationId === operationId) return this.#liveLease(lease.loginRef);
    }
    return null;
  }

  continuationState(operationId: string): PasswordSignInContinuationState {
    const operation = this.#operations.get(operationId);
    if (operation?.requestId && operation.settlement && !operation.settled)
      return { publishing: true };
    const lease = this.leaseForOperation(operationId);
    return {
      publishing: false,
      loginRef: lease?.loginRef,
      ...(lease?.publicCard ? { publicCard: lease.publicCard } : {}),
    };
  }

  async replayAgentResult(operationId: string) {
    for (const operation of this.#operations.values()) {
      const call = operation.starter;
      if (call.direct?.operationId !== operationId || !(await this.#hasAuthority(call))) continue;
      const lease = this.#liveLease(operation.loginRef);
      if (lease)
        return operation.credential === "card"
          ? { cardStatus: "ready" as const, cardRef: lease.loginRef }
          : { loginStatus: "ready" as const, loginRef: lease.loginRef };
    }
    return undefined;
  }

  async validateAgentLease(input: {
    loginRef: string;
    deploymentId: DeploymentId;
    bindingId: string;
    sessionId: string;
    profileId: BrowserProfileId | null;
    tabId?: import("@opensteer/protocol").BrowserSurfaceId;
    /** The Mac whose browser fills: only its own vault's lease fills there. */
    vaultRunnerId: RunnerId | null;
  }): Promise<boolean> {
    const lease = this.#liveLease(input.loginRef);
    const call = lease && this.#operations.get(lease.operationId)?.starter;
    return Boolean(
      lease &&
      call?.direct &&
      lease.deploymentId === input.deploymentId &&
      call.vaultRunnerId === input.vaultRunnerId &&
      call.direct.bindingId === input.bindingId &&
      input.sessionId === call.sessionId &&
      input.profileId === call.direct.profileId &&
      input.tabId === call.surfaceId &&
      (await call.direct.authorized(call.direct.tabGeneration)) &&
      this.#liveLease(input.loginRef) === lease,
    );
  }

  /**
   * A browser fill names its Mac (`vaultRunnerId`), and only that Mac's vault's lease fills
   * there. An app fill names none: its vault seals the login for the app's device.
   */
  validateLease(input: {
    loginRef: string;
    deploymentId: DeploymentId;
    /** The Mac that fills: only its own vault's lease fills there (null: no Mac, no lease). */
    vaultRunnerId?: RunnerId | null;
    /** A phone app fills only from a lease the person approved for an app, never a browser tab's. */
    approvedForApp?: boolean;
  }): boolean {
    const lease = this.#liveLease(input.loginRef);
    const starter = lease && this.#operations.get(lease.operationId)?.starter;
    return (
      lease !== null &&
      lease.deploymentId === input.deploymentId &&
      !starter?.direct &&
      (input.vaultRunnerId === undefined || starter?.vaultRunnerId === input.vaultRunnerId) &&
      (input.approvedForApp !== true || starter?.surfaceId === undefined)
    );
  }

  #liveLease(loginRef: string): PasswordLoginLease | null {
    const lease = this.#leases.get(loginRef);
    if (!lease) return null;
    const operation = this.#operations.get(lease.operationId);
    if (
      this.#closed ||
      this.#now() >= lease.expiresAt ||
      !operation ||
      operation.authorityEnded ||
      operation.cancelSent !== null ||
      !(operation.credential === "card"
        ? this.#authority.cardUseSupported?.(operation.target.runnerId)
        : this.#authority.passwordSignInSupported(operation.target.runnerId))
    ) {
      this.#leases.delete(loginRef);
      if (operation)
        void this.#cancel(
          operation,
          this.#now() >= lease.expiresAt ? "expired" : "authority-lost",
        ).catch(this.#onError);
      return null;
    }
    return lease;
  }

  #ready(
    { deploymentId, vaultRunnerId, site }: VaultSite,
    credential: "card" | undefined,
    scope: string | undefined,
  ): SavedLoginResult | null {
    for (const lease of this.#leases.values()) {
      const starter = this.#operations.get(lease.operationId)?.starter;
      if (
        starter !== undefined &&
        starter.scope === scope &&
        starter.vaultRunnerId === vaultRunnerId &&
        lease.deploymentId === deploymentId &&
        lease.site === site &&
        Boolean(lease.publicCard) === (credential === "card") &&
        this.#liveLease(lease.loginRef)
      )
        return { status: "ready", site, loginRef: lease.loginRef, account: lease.account };
    }
    return null;
  }

  /**
   * A call answered from a live lease joins that lease's operation, so reusing
   * its call ID for another deployment or site is refused like any joined call.
   */
  #bindToLease(result: SavedLoginResult, call: Call): void {
    if (result.status !== "ready") return;
    const lease = this.#leases.get(result.loginRef);
    const operation = lease ? this.#operations.get(lease.operationId) : undefined;
    if (operation) this.#recordCall(operation, call);
  }

  #dropLeases(operation: Operation): void {
    operation.pendingLease = null;
    for (const lease of this.#leases.values()) {
      if (lease.operationId === operation.id) this.#leases.delete(lease.loginRef);
    }
  }

  /** A live join or a recorded call bypasses method selection and start rate limits. */
  join(input: Call & { readonly site: string }): Promise<SavedLoginResult> | null {
    if (this.#closed) return Promise.resolve(unavailable(input.site, "unsupported"));
    const own = this.#calls.get(callKey(input));
    if (own) this.#assertScope(own, input);
    const ready = this.#ready(input, input.credential, input.scope);
    if (ready) {
      this.#bindToLease(ready, input);
      return Promise.resolve(ready);
    }
    if (own?.settlement?.status === "fulfilled" && own.settlement.response.outcome === "authorized")
      return null;
    const operation = own ?? this.#bySite.get(siteKey(input, input.credential));
    if (!operation) return null;
    this.#assertScope(operation, input);
    if (
      operation.starter.deploymentId !== input.deploymentId ||
      operation.starter.scope !== input.scope
    )
      return Promise.resolve(unavailable(input.site, "busy"));
    const recorded = operation.answers.get(callKey(input));
    if (recorded) return Promise.resolve(recorded);
    const replayed = operation.calls.has(callKey(input)) || operation.requestId !== null;
    this.#recordCall(operation, input);
    return this.#track(this.#answer(operation, input, replayed));
  }

  async request(
    input: Call & {
      readonly site: string;
      readonly admitStart: () => boolean;
    },
  ): Promise<SavedLoginResult> {
    if (this.#closed) return unavailable(input.site, "unsupported");
    const key = siteKey(input, input.credential);
    const prior = this.#admissions.get(key) ?? Promise.resolve();
    const admitted = prior.then(async (): Promise<Operation | SavedLoginResult> => {
      const own = this.#calls.get(callKey(input));
      if (own) this.#assertScope(own, input);
      const ready = this.#ready(input, input.credential, input.scope);
      if (ready) {
        this.#bindToLease(ready, input);
        return ready;
      }
      const existing =
        (own?.settlement?.status === "fulfilled" && own.settlement.response.outcome === "authorized"
          ? undefined
          : own) ?? this.#bySite.get(key);
      if (existing) {
        this.#assertScope(existing, input);
        if (
          existing.starter.deploymentId !== input.deploymentId ||
          existing.starter.scope !== input.scope
        )
          return unavailable(input.site, "busy");
        this.#recordCall(existing, input);
        return existing;
      }
      const target = await this.#resolveVault(input.ownerId, input.vaultRunnerId);
      if (
        this.#closed ||
        !target ||
        target.runnerId !== input.vaultRunnerId ||
        !this.#authority.passwordSignInSupported(target.runnerId)
      )
        return unavailable(input.site, "unsupported");
      if (input.credential === "card" && !this.#authority.cardUseSupported?.(target.runnerId))
        return unavailable(input.site, "runtime-outdated");
      // A connected agent's fill always asks the person; a Runner that cannot read `alwaysAsk`
      // would not, so it is refused here, before any frame.
      if (
        input.direct &&
        input.credential !== "card" &&
        !this.#authority.agentSessionGuardsSupported(target.runnerId)
      )
        throw new OpensteerError({
          code: "conflict",
          message: await this.#authority.refuseOutdatedForAgentSession(
            target.runnerId,
            "fill a saved login for a connected agent",
          ),
          reason: "runner-outdated",
        });
      if (!input.admitStart()) return unavailable(input.site, "rate-limited");
      if (!(await this.#hasAuthority(input))) return unavailable(input.site, "stopped");
      const description = await this.#describe({
        ownerId: input.ownerId,
        owner: callOwner(input),
        deploymentId: input.deploymentId,
      });
      if (this.#closed) return unavailable(input.site, "unsupported");
      if (description.deploymentId !== input.deploymentId)
        throw new OpensteerError({
          code: "forbidden",
          message: "Sign-in authority belongs to another personal deployment.",
        });
      const requester = PasswordSignInRequesterSchema.parse({
        ...description,
        reason: input.reason,
      });
      const operation: Operation = {
        ...(input.credential === "card"
          ? { credential: "card" as const, publicCard: null }
          : { credential: "login" as const }),
        id: randomUUID(),
        starter: input,
        target,
        loginRef: `${input.credential === "card" ? "crd" : "lgn"}_${randomUUID().replaceAll("-", "")}`,
        site: input.site,
        expiresAt:
          this.#now() + (input.credential === "card" ? cardUseLifetimeMs : passwordLoginLifetimeMs),
        calls: new Map(),
        answers: new Map(),
        waiters: new Set(),
        cancelSent: null,
        cancelledAt: null,
        cancelConfirmed: false,
        need: null,
        result: null,
        requestId: null,
        opening: null,
        sent: false,
        settlement: null,
        settling: null,
        settled: false,
        authorityEnded: false,
        pendingLease: null,
        deciding: false,
      };
      this.#operations.set(operation.id, operation);
      this.#onDeadlineChanged();
      this.#bySite.set(key, operation);
      this.#recordCall(operation, input);
      const start = async () => {
        if (input.direct) {
          // The Request records this helper operation before it can be sent.
          await this.#openRequest(operation);
          if (
            !operation.requestId ||
            !(await this.#hasAuthority(input)) ||
            input.direct.signal.aborted ||
            operation.cancelSent
          ) {
            await this.#cancel(operation, "authority-lost");
            await this.#finish(operation, interrupted());
            return;
          }
        }
        operation.sent = true;
        const result = await this.#authority.sendPasswordSignIn(target.runnerId, {
          type: "login.authorize",
          ...(input.direct && operation.credential === "login" ? { alwaysAsk: true as const } : {}),
          ...(operation.credential === "card"
            ? { credential: "card" as const, cardRef: operation.loginRef }
            : { loginRef: operation.loginRef }),
          expiresAt: new Date(operation.expiresAt).toISOString(),
          operationId: operation.id,
          site: input.site,
          requester,
          deploymentId: input.deploymentId,
        });
        if (result.type !== "login.authorize.started") await this.#finish(operation, interrupted());
      };
      const starting = this.#track(
        start()
          .catch(async () => {
            if (!operation.settlement) await this.#finish(operation, interrupted());
          })
          .catch(this.#onError),
      );
      if (input.direct) {
        operation.starting = starting;
        await starting;
      }
      return operation;
    });
    const tail = admitted.then(
      () => undefined,
      () => undefined,
    );
    this.#admissions.set(key, tail);
    void tail.then(() => {
      if (this.#admissions.get(key) === tail) this.#admissions.delete(key);
    });
    const operation = await admitted;
    if (!("id" in operation)) return operation;
    return this.#track(this.#answer(operation, input, operation.starter !== input));
  }

  async get(input: { ownerId: UserId; requestId: RequestId }): Promise<PasswordSignInCard> {
    const request = await this.#requester(input);
    if (request.status !== "pending") return { stage: "gone" };
    if (
      requestOrigin(request).kind === "agent" &&
      request.payload.kind === "browser.password-sign-in"
    ) {
      const call = this.#operations.get(request.payload.operationId)?.starter;
      if (!call?.direct || !(await this.#hasAuthority(call))) return { stage: "gone" };
    }
    if (!(await this.#requests.hasDurablePasswordSignInRequestAuthority(input)))
      throw new OpensteerError({
        code: "forbidden",
        message: "This sign-in no longer has personal authority.",
      });
    const operation = this.#operations.get(
      request.payload.kind === "browser.password-sign-in" ? request.payload.operationId : "",
    );
    if (
      !operation ||
      operation.cancelSent ||
      operation.settlement ||
      this.#now() >= operation.expiresAt
    )
      return { stage: "gone" };
    if (operation.starting) {
      await operation.starting;
      if (
        operation.cancelSent ||
        operation.settlement ||
        !(await this.#hasAuthority(operation.starter))
      )
        return { stage: "gone" };
    }
    const result = await this.#authority.sendPasswordSignIn(operation.target.runnerId, {
      type: "login.get",
      operationId: operation.id,
    });
    return result.type === "login.get.result" ? result.card : { stage: "gone" };
  }

  async #requester(input: { ownerId: UserId; requestId: RequestId }) {
    const request = await this.#requests.get(input.requestId);
    if (
      !request ||
      request.kind !== "browser.password-sign-in" ||
      request.requestedBy !== input.ownerId ||
      request.requiredActor !== "requester"
    )
      throw new OpensteerError({ code: "not_found", message: "Sign-in request not found." });
    return request;
  }

  async respond(input: {
    ownerId: UserId;
    requestId: RequestId;
    expectedRevision: string;
    sessionId: string;
    revalidate: () => Promise<void>;
    decision:
      | { kind: "decline" }
      | { kind: "approve-card"; cardId: string; revision: number; permissionVersion: 7 }
      | (Omit<
          Extract<PasswordSignInAuthorityCommand, { type: "login.approve"; loginId: string }>,
          "type" | "operationId"
        > & { kind: "approve" });
  }): Promise<{ status: Request["status"]; card?: PasswordSignInCard; message?: string }> {
    const request = await this.#requester(input);
    if (
      request.payload.kind === "browser.password-sign-in" &&
      input.decision.kind !== "decline" &&
      (request.payload.credential === "card") !== (input.decision.kind === "approve-card")
    ) {
      throw new OpensteerError({
        code: "forbidden",
        message: "This Request requires card approval.",
      });
    }
    if (request.status !== "pending") return { status: request.status };
    if ((await this.#requests.revision(input.requestId)) !== input.expectedRevision)
      throw new OpensteerError({
        code: "conflict",
        reason: "request-changed",
        message: "Sign-in Request changed. Open it again.",
      });
    const operation = this.#operations.get(
      request.payload.kind === "browser.password-sign-in" ? request.payload.operationId : "",
    );
    if (operation?.deciding)
      throw new OpensteerError({
        code: "conflict",
        message: "This sign-in is already being answered.",
      });
    if (operation) operation.deciding = true;
    try {
      if (operation?.starting) await operation.starting;
      if (operation?.starter.direct && !(await this.#hasAuthority(operation.starter)))
        throw new OpensteerError({
          code: "forbidden",
          message: "This sign-in no longer has personal authority.",
        });
      await input.revalidate();
      if (input.decision.kind === "decline")
        return { status: await this.#decline({ ...input, settlementSessionId: input.sessionId }) };
      if (
        !operation ||
        operation.settlement ||
        operation.cancelSent ||
        this.#now() >= operation.expiresAt
      )
        return {
          status: (await this.#requests.get(input.requestId))?.status ?? "cancelled",
          card: { stage: "gone" },
        };
      if (
        !(await this.#requests.hasDurablePasswordSignInRequestAuthority({
          ownerId: request.requestedBy,
          requestId: request.id,
          expectedRevision: input.expectedRevision,
        }))
      )
        throw new OpensteerError({
          code: "forbidden",
          message: "This sign-in no longer has personal authority.",
        });
      await input.revalidate();
      operation.settlementSessionId = input.sessionId;
      operation.expectedRequestRevision = input.expectedRevision;
      const choice =
        input.decision.kind === "approve-card"
          ? {
              credential: "card" as const,
              cardId: input.decision.cardId,
              revision: input.decision.revision,
              permissionVersion: 7 as const,
            }
          : {
              loginId: input.decision.loginId,
              revision: input.decision.revision,
              remember: !operation.starter.direct && input.decision.remember,
              permissionVersion: 6 as const,
            };
      const result = await this.#authority.sendPasswordSignIn(operation.target.runnerId, {
        type: "login.approve",
        operationId: operation.id,
        ...choice,
      });
      if (result.type !== "login.approve.result") {
        await this.#cancel(operation, "authority-lost");
        await this.#finish(operation, interrupted());
        return {
          status: (await this.#requests.get(input.requestId))?.status ?? "cancelled",
          card: { stage: "gone" },
        };
      }
      if (!result.result.ok) {
        operation.settlementSessionId = undefined;
        operation.expectedRequestRevision = undefined;
        return { status: "pending", card: result.result.card, message: result.result.message };
      }
      if (operation.settling) await operation.settling;
      return { status: (await this.#requests.get(input.requestId))?.status ?? "pending" };
    } finally {
      if (operation) operation.deciding = false;
    }
  }

  async #decline(input: {
    readonly ownerId: UserId;
    readonly settlementSessionId?: string | undefined;
    readonly requestId: RequestId;
    readonly expectedRevision: string;
  }): Promise<Request["status"]> {
    const request = await this.#requests.get(input.requestId);
    if (
      !request ||
      request.payload.kind !== "browser.password-sign-in" ||
      request.requestedBy !== input.ownerId
    ) {
      throw new OpensteerError({ code: "not_found", message: "Sign-in request not found." });
    }
    if (request.status !== "pending") return request.status;
    const operation = this.#operations.get(request.payload.operationId);
    if (!operation) {
      await this.#requests.settlePasswordSignInRequest({
        ownerId: input.ownerId,
        requestId: input.requestId,
        settlement: { status: "declined" },
        expectedRevision: input.expectedRevision,
        ...(input.settlementSessionId ? { settlementSessionId: input.settlementSessionId } : {}),
      });
    } else {
      operation.settlementSessionId = input.settlementSessionId;
      operation.expectedRequestRevision = input.expectedRevision;
      await this.#cancel(operation, "declined");
      await this.#wait(operation, this.#declineAnswerMs, true);
      if (!operation.settlement) await this.#finish(operation, { status: "declined" });
    }
    if (operation?.settling) await operation.settling;
    return (await this.#requests.get(input.requestId))?.status ?? "declined";
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    this.#unsubscribe();
    this.#leases.clear();
    this.#closePromise = (async () => {
      await Promise.allSettled(this.#admissions.values());
      for (const operation of this.#operations.values()) {
        void this.#track(this.#cancel(operation, "authority-lost").catch(this.#onError));
        if (!operation.settlement)
          void this.#track(this.#finish(operation, interrupted()).catch(this.#onError));
        if (operation.opening) void this.#track(operation.opening);
        if (operation.settling) void this.#track(operation.settling);
      }
      // Producers are stopped; admitted work can still start its terminal settlement.
      while (this.#background.size) await Promise.allSettled(this.#background);
    })();
    return this.#closePromise;
  }

  #track<T>(work: Promise<T>): Promise<T> {
    this.#background.add(work);
    void work.then(
      () => this.#background.delete(work),
      () => this.#background.delete(work),
    );
    return work;
  }

  async #answer(operation: Operation, call: Call, replayed: boolean): Promise<SavedLoginResult> {
    const recorded = operation.answers.get(callKey(call));
    if (recorded) return recorded;
    const refuse = (reason: "busy" | "needs-approval") => {
      const answer = unavailable(operation.site, reason);
      operation.answers.set(callKey(call), answer);
      return answer;
    };
    const cannotJoin = () => {
      if (
        call.runId === operation.starter.runId ||
        !(operation.need || operation.requestId || operation.opening)
      )
        return null;
      return refuse("busy");
    };
    const refused = cannotJoin();
    if (refused) return refused;
    if (!operation.requestId)
      await this.#wait(
        operation,
        Math.max(0, this.#agentWaitMs - (Date.now() - (call.arrivedAt ?? Date.now()))),
      );
    const refusedAfterWait = cannotJoin();
    if (refusedAfterWait) return refusedAfterWait;
    if (!operation.settlement && !operation.need && !operation.requestId && !operation.opening) {
      // Cancellation can synchronously emit a terminal event. Decide the timeout
      // result first so that its acknowledgement cannot replace it.
      await this.#finish(operation, {
        status: "fulfilled",
        response: { outcome: "unavailable", reason: "not-responding" },
      });
      await this.#cancel(operation, "authority-lost");
    }
    if (!operation.settlement && operation.need) {
      if (!operation.requestId)
        await (operation.opening ??= this.#openRequest(operation).finally(() => {
          operation.opening = null;
          if (operation.authorityEnded && (!operation.requestId || operation.settled))
            this.#forget(operation);
        }));
    }
    if (operation.opening) await operation.opening;
    const refusedAfterOpening = cannotJoin();
    if (refusedAfterOpening) return refusedAfterOpening;
    if (operation.requestId) {
      if (!operation.settlement && !call.direct) {
        const joined = await this.#requests.openPasswordSignIn(requestInput(operation, call));
        if (joined.request.id !== operation.requestId)
          throw new Error("Sign-in join changed its Request");
      }
      const request = await this.#requests.get(operation.requestId);
      if (request && request.status !== "pending")
        return this.replayResult(request, call.deploymentId, call.direct ? call.scope : undefined);
      return { status: "pending", site: operation.site, requestId: operation.requestId, replayed };
    }
    if (
      operation.settlement?.status === "fulfilled" &&
      operation.settlement.response.outcome === "authorized"
    )
      return (
        this.#ready({ ...call, site: operation.site }, call.credential, call.scope) ??
        unavailable(operation.site, "expired")
      );
    return operation.result ?? directResult(operation.site, operation.settlement ?? interrupted());
  }

  async #openRequest(operation: Operation): Promise<void> {
    if (operation.settlement) return;
    try {
      // The store holds the live authority through the insert.
      const call = operation.starter;
      const created = call.direct
        ? await this.#requests.openAgentPasswordSignIn?.({
            ...requestFields(operation, call),
            originatingConnectionId: call.direct.connectionId,
            originatingThreadId: null,
            generation: call.direct.generation,
            operationId: call.direct.operationId,
            grantRevision: call.direct.grantRevision,
          })
        : await this.#requests.openPasswordSignIn({
            ...requestInput(operation, call),
            joinedCallIds: [...operation.calls.values()]
              .filter((joined) => joined.runId === call.runId)
              .map((joined) => joined.callId),
          });
      if (!created)
        throw new Error("Password approval requests are unavailable for this connected agent.");
      operation.requestId = created.request.id;
      if (operation.settlement) await this.#finish(operation, operation.settlement);
      else if (created.request.status !== "pending")
        await this.#cancel(operation, "authority-lost");
    } catch (error) {
      this.#onError(error);
      await this.#cancel(operation, "authority-lost");
      await this.#finish(operation, {
        status: "fulfilled",
        response: { outcome: "interrupted" },
      });
    }
  }

  async #onAuthorityEvent(runnerId: RunnerId, event: PasswordSignInHubEvent): Promise<void> {
    if (event.type === "authority-lost") {
      const affected = [...this.#operations.values()].filter(
        (operation) => operation.target.runnerId === runnerId,
      );
      for (const operation of affected) {
        this.#dropLeases(operation);
        operation.authorityEnded = true;
      }
      await Promise.all(
        affected.map(async (operation) => {
          await this.#finish(operation, interrupted());
          if (!operation.opening && (!operation.requestId || operation.settled))
            this.#forget(operation);
        }),
      );
      return;
    }
    const operation = this.#operations.get(event.operationId);
    if (!operation || operation.target.runnerId !== runnerId) return;
    if (event.type === "login.result" && event.outcome.kind === "authorized") {
      if (
        operation.credential === "card" &&
        (!operation.requestId || !operation.settlementSessionId)
      ) {
        await this.#cancel(operation, "authority-lost");
        await this.#finish(operation, interrupted());
        return;
      }
      if ((operation.credential === "card") !== "cardRef" in event.outcome) {
        await this.#cancel(operation, "authority-lost");
        await this.#finish(operation, interrupted());
        return;
      }
      if ("cardRef" in event.outcome && operation.credential === "card")
        operation.publicCard = { brand: event.outcome.brand, lastFour: event.outcome.lastFour };
    }
    if (event.type === "login.ended") {
      operation.authorityEnded = true;
      this.#dropLeases(operation);
      await this.#finish(
        operation,
        operation.credential === "card" && this.#now() >= operation.expiresAt
          ? { status: "fulfilled", response: { outcome: "expired" } }
          : interrupted(),
      );
      return;
    }
    if (event.type === "login.needs") {
      if (operation.settlement || operation.cancelSent) return;
      operation.need = event.need;
      // Start the Request at the person-needed event, even if the tool caller detached.
      if (event.need === "approval" && !operation.requestId)
        await (operation.opening ??= this.#openRequest(operation).finally(() => {
          operation.opening = null;
        }));
      this.#notify(operation);
      return;
    }
    if (
      operation.settlement ||
      (event.outcome.kind === "authorized" &&
        (operation.cancelSent || operation.authorityEnded || this.#now() >= operation.expiresAt))
    ) {
      if (event.outcome.kind === "authorized" && !this.leaseForOperation(operation.id))
        await this.#authority.sendPasswordSignIn(runnerId, {
          type: "login.cancel",
          operationId: operation.id,
          reason: operation.cancelSent ?? "expired",
        });
      return;
    }
    if (
      event.outcome.kind === "authorized" &&
      (operation.requestId || operation.opening || operation.need === "approval") &&
      !operation.settlementSessionId
    ) {
      await this.#cancel(operation, "authority-lost");
      await this.#finish(operation, interrupted());
      return;
    }
    if (event.outcome.kind === "authorized") {
      const expiresAt = Date.parse(event.outcome.expiresAt);
      if (
        ("cardRef" in event.outcome ? event.outcome.cardRef : event.outcome.loginRef) !==
          operation.loginRef ||
        expiresAt > operation.expiresAt ||
        expiresAt <= this.#now()
      ) {
        await this.#cancel(operation, "authority-lost");
        await this.#finish(operation, interrupted());
        return;
      }
      if (
        operation.starter.direct &&
        (!operation.requestId ||
          !operation.expectedRequestRevision ||
          !(await this.#hasAuthority(operation.starter)) ||
          operation.cancelSent)
      ) {
        await this.#cancel(operation, "authority-lost");
        await this.#finish(operation, interrupted());
        return;
      }
      operation.pendingLease = {
        loginRef: operation.loginRef,
        account:
          "cardRef" in event.outcome
            ? `${event.outcome.brand} ending ${event.outcome.lastFour}`
            : event.outcome.account,
        ...(operation.credential === "card" && operation.publicCard
          ? { publicCard: operation.publicCard }
          : {}),
        expiresAt,
        deploymentId: operation.starter.deploymentId,
        site: operation.site,
        operationId: operation.id,
      };
    }
    if (event.outcome.kind === "busy") operation.result = unavailable(operation.site, "busy");
    await this.#finish(
      operation,
      settlementFor(
        event.outcome.kind === "authorized" && "cardRef" in event.outcome
          ? {
              kind: "authorized",
              loginRef: event.outcome.cardRef,
              account: `${event.outcome.brand} ending ${event.outcome.lastFour}`,
              expiresAt: event.outcome.expiresAt,
            }
          : event.outcome.kind === "unavailable"
            ? {
                kind: "unavailable",
                reason:
                  event.outcome.reason === "no-saved-card"
                    ? "no-saved-login"
                    : event.outcome.reason,
              }
            : event.outcome,
      ),
    );
  }

  #reconcileOperations(): Promise<number> {
    if (this.#closed) return Promise.resolve(0);
    return (this.#reconciling ??= this.#reconcileCurrentOperations().finally(() => {
      this.#reconciling = undefined;
    }));
  }

  async #reconcileCurrentOperations(): Promise<number> {
    let acted = 0;
    for (const lease of this.#leases.values()) this.#liveLease(lease.loginRef);
    for (const operation of this.#operations.values()) {
      if (operation.settlement) {
        if (
          operation.requestId &&
          !operation.settled &&
          (operation.settlementRetryAt ?? 0) <= this.#now()
        ) {
          await this.#finish(operation, operation.settlement);
          if (operation.settled) acted++;
        }
        if (
          !operation.opening &&
          (operation.requestId
            ? operation.authorityEnded && operation.settled
            : this.#now() >= operation.expiresAt)
        ) {
          this.#forget(operation);
          acted++;
        }
        continue;
      }
      const now = this.#now();
      if (!operation.cancelSent && now >= operation.expiresAt) {
        await this.#cancel(operation, "expired");
        await this.#finish(operation, { status: "fulfilled", response: { outcome: "expired" } });
        acted++;
        continue;
      }
      if (operation.cancelSent) {
        if (
          operation.cancelledAt !== null &&
          now >= operation.cancelledAt + this.#declineAnswerMs
        ) {
          await this.#finish(
            operation,
            operation.cancelSent === "declined" ? { status: "declined" } : interrupted(),
          );
          acted++;
        }
        continue;
      }
      if (operation.requestId) {
        const request = await this.#requests.get(operation.requestId);
        if (operation.settlement) continue;
        if (!request || request.status !== "pending") {
          await this.#cancel(
            operation,
            request?.status === "withdrawn" ? "withdrawn" : "authority-lost",
          );
          acted++;
        }
      } else {
        const permitted = await this.#hasAuthority(operation.starter);
        if (!operation.settlement && !permitted) {
          await this.#cancel(operation, "authority-lost");
          acted++;
        }
      }
    }
    return acted;
  }

  async #cancel(operation: Operation, reason: PasswordSignInCancelReason): Promise<void> {
    if (operation.cancelSent) return;
    this.#dropLeases(operation);
    operation.cancelSent = reason;
    operation.authorityEnded = true;
    operation.cancelledAt = this.#now();
    if (operation.starter.direct) this.#notify(operation);
    this.#onDeadlineChanged();
    if (!operation.sent) return;
    void this.#track(
      this.#authority
        .sendPasswordSignIn(operation.target.runnerId, {
          type: "login.cancel",
          operationId: operation.id,
          reason,
        })
        .then(async (result) => {
          if (result.type !== "login.cancelled") {
            await this.#finish(operation, interrupted());
            return;
          }
          operation.cancelConfirmed = true;
          this.#notify(operation);
        })
        .catch(async () => {
          await this.#finish(operation, interrupted());
        })
        .catch(this.#onError),
    );
  }

  async #finish(operation: Operation, settlement: Settlement): Promise<Finish> {
    const mine = operation.settlement === null || operation.settlement === settlement;
    operation.settlement ??= settlement;
    const key = siteKey(
      { ...operation.starter, site: operation.site },
      operation.starter.credential,
    );
    if (this.#bySite.get(key) === operation) this.#bySite.delete(key);
    operation.need = null;
    this.#notify(operation);
    if (!operation.requestId) {
      if (
        operation.credential === "login" &&
        operation.pendingLease &&
        !operation.cancelSent &&
        !operation.authorityEnded
      )
        this.#leases.set(operation.loginRef, operation.pendingLease);
      this.#notify(operation);
      return mine ? "settled" : "ended-elsewhere";
    }
    if (operation.settled) return "ended-elsewhere";
    if (operation.settling) {
      const result = await operation.settling;
      return mine ? result : "ended-elsewhere";
    }
    operation.settling = (async (): Promise<Finish> => {
      try {
        const result = await this.#requests.settlePasswordSignInRequest({
          ownerId: operation.starter.ownerId,
          requestId: operation.requestId!,
          settlement: operation.settlement!,
          ...(operation.settlementSessionId &&
          (operation.settlement!.status === "declined" ||
            (operation.settlement!.status === "fulfilled" &&
              operation.settlement!.response.outcome === "authorized"))
            ? {
                settlementSessionId: operation.settlementSessionId,
                ...(operation.expectedRequestRevision !== undefined
                  ? { expectedRevision: operation.expectedRequestRevision }
                  : {}),
              }
            : {}),
        });
        if (!result) {
          operation.settled = true;
          this.#continuationReady(operation.requestId!);
          await this.#cancel(operation, "authority-lost");
          return "ended-elsewhere";
        }
        if (operation.pendingLease && !operation.cancelSent && !operation.authorityEnded) {
          let committed =
            operation.credential === "login" &&
            !operation.settlementSessionId &&
            !operation.starter.direct;
          if (operation.settlementSessionId || operation.starter.direct) {
            try {
              const answer = await this.#authority.sendPasswordSignIn(operation.target.runnerId, {
                type: "login.commit",
                operationId: operation.id,
              });
              committed = answer.type === "login.committed" && answer.committed;
            } catch (error) {
              this.#onError(error);
            }
          }
          if (
            committed &&
            !operation.cancelSent &&
            !operation.authorityEnded &&
            this.#now() < operation.expiresAt &&
            (!operation.starter.direct || (await this.#hasAuthority(operation.starter)))
          )
            this.#leases.set(operation.loginRef, operation.pendingLease);
          else await this.#cancel(operation, "authority-lost");
        }
        if (
          operation.settlement?.status === "fulfilled" &&
          operation.settlement.response.outcome === "authorized" &&
          !this.leaseForOperation(operation.id)
        ) {
          operation.settlement = interrupted();
          await this.#cancel(operation, "authority-lost");
          // The approval remains in durable history with its original provenance;
          // the current Request must describe the unusable authorization instead.
          await this.#requests.settlePasswordSignInRequest({
            ownerId: operation.starter.ownerId,
            requestId: operation.requestId!,
            settlement: operation.settlement,
          });
        }
        operation.settled = true;
        operation.settlementRetryAt = undefined;
        this.#continuationReady(operation.requestId!);
        this.#notify(operation);
        return mine ? "settled" : "ended-elsewhere";
      } catch (error) {
        this.#onError(error);
        operation.settled = false;
        operation.settlementRetryAt = this.#now() + settlementRetryMs;
        operation.pendingLease = null;
        operation.settlementSessionId = undefined;
        operation.expectedRequestRevision = undefined;
        operation.settlement = interrupted();
        await this.#cancel(operation, "authority-lost");
        return mine ? "retrying" : "ended-elsewhere";
      }
    })();
    try {
      return await operation.settling;
    } finally {
      operation.settling = null;
      if (operation.settlementRetryAt !== undefined) this.#onDeadlineChanged();
      else if (operation.settled && operation.authorityEnded && !operation.opening)
        this.#forget(operation);
    }
  }

  /** Publication ended, here or elsewhere: whoever reads the Request's outcome may go on. */
  #continuationReady(requestId: RequestId): void {
    try {
      this.#onContinuationReady(requestId);
    } catch (error) {
      this.#onError(error);
    }
  }

  #wait(operation: Operation, timeoutMs: number, terminalOnly = false): Promise<void> {
    const answered = () => operation.settlement !== null || operation.cancelConfirmed;
    const ready = () =>
      answered() || (!terminalOnly && (operation.need !== null || operation.requestId !== null));
    if (ready()) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        if (!ready()) return;
        clearTimeout(timer);
        operation.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(() => {
        operation.waiters.delete(done);
        resolve();
      }, timeoutMs);
      timer.unref();
      operation.waiters.add(done);
    });
  }

  #forget(operation: Operation): void {
    // Without a durable Request, this is the only replay record for a refused call.
    if (!operation.requestId && this.#now() < operation.expiresAt) return;
    this.#operations.delete(operation.id);
    this.#onDeadlineChanged();
    for (const identity of operation.calls.keys()) {
      if (this.#calls.get(identity) === operation) this.#calls.delete(identity);
    }
  }

  #publishPins(operation: Operation): void {
    const pending =
      !this.#closed &&
      (!operation.settlement || Boolean(operation.requestId && !operation.settled));
    this.#onPendingBrowserPins?.(
      operation.id,
      pending
        ? [...operation.calls.values()].flatMap((call) =>
            call.sessionId && call.runId
              ? [
                  {
                    sessionId: BrowserSessionIdSchema.parse(call.sessionId),
                    runId: call.runId,
                    ...(call.surfaceId ? { surfaceId: call.surfaceId } : {}),
                  },
                ]
              : [],
          )
        : [],
    );
  }

  #notify(operation: Operation): void {
    this.#publishPins(operation);
    for (const waiter of operation.waiters) waiter();
  }
  #recordCall(operation: Operation, call: Call): void {
    operation.calls.set(callKey(call), call);
    this.#calls.set(callKey(call), operation);
    this.#publishPins(operation);
  }
  #assertScope(operation: Operation, input: Call & { readonly site: string }): void {
    if (
      operation.starter.deploymentId !== input.deploymentId ||
      operation.starter.vaultRunnerId !== input.vaultRunnerId ||
      operation.site !== input.site ||
      operation.starter.credential !== input.credential ||
      operation.starter.ownerId !== input.ownerId
    ) {
      throw new OpensteerError({
        code: "conflict",
        message: "Sign-in call identity belongs to another deployment, computer or site.",
      });
    }
  }
}

export interface PasswordSignInServiceOptions {
  readonly authority: Pick<
    ComputerAppHub,
    | "onPasswordSignIn"
    | "passwordSignInSupported"
    | "sendPasswordSignIn"
    | "agentSessionGuardsSupported"
    | "refuseOutdatedForAgentSession"
  > &
    Partial<Pick<ComputerAppHub, "cardUseSupported">>;
  /**
   * The Mac `runnerId` names, when it is the owner's, not removed, and its vault answers
   * sign-ins; null otherwise.
   */
  readonly resolveVault: (
    ownerId: UserId,
    runnerId: RunnerId,
  ) => Promise<PasswordSignInComputer | null>;
  readonly agentWaitMs?: number;
  readonly declineAnswerMs?: number;
  /** Names the asker on the Mac's card: the task's title, or the connected agent's name. */
  readonly describe: (input: {
    readonly ownerId: UserId;
    readonly owner: WorkOwner;
    readonly deploymentId: DeploymentId;
  }) => Promise<{
    readonly deploymentId: string;
    readonly deploymentName: string;
    readonly threadTitle: string;
  }>;
  readonly now?: () => number;
  readonly onPendingBrowserPins?: (
    key: string,
    pins: readonly {
      sessionId: import("@opensteer/protocol").BrowserSessionId;
      runId: RunId;
      surfaceId?: import("@opensteer/protocol").BrowserSurfaceId;
    }[],
  ) => void;
  readonly onError?: (error: unknown) => void;
  readonly onDeadlineChanged?: () => void;
  readonly onContinuationReady?: (requestId: RequestId) => void;
  readonly requests: PasswordSignInRequests;
}

/** Which vault, for which deployment, holds the site's logins or cards. */
interface VaultSite {
  readonly deploymentId: DeploymentId;
  readonly vaultRunnerId: RunnerId;
  readonly site: string;
}
function siteKey({ deploymentId, vaultRunnerId, site }: VaultSite, credential?: "card"): string {
  return `${credential ?? "login"}\0${deploymentId}\0${vaultRunnerId}\0${site}`;
}
function callKey(call: Call): string {
  return `${call.runId ?? call.direct?.bindingId}\0${call.callId}`;
}
/** The work a call asks for: its Run's task, or the connected agent working directly. */
function callOwner(call: Call): WorkOwner {
  return call.direct
    ? { kind: "agent", connectionId: call.direct.connectionId }
    : { kind: "task", threadId: call.threadId };
}
function authority(call: Extract<Call, { runId: RunId }>) {
  return {
    originatingRunId: call.runId,
    originatingThreadId: call.threadId,
    requestedBy: call.ownerId,
  };
}
function requestInput(operation: Operation, call: Extract<Call, { runId: RunId }>) {
  return {
    ...requestFields(operation, call),
    originatingRunId: call.runId,
    originatingThreadId: call.threadId,
  };
}

function requestFields(
  operation: Operation,
  call: Call,
): Omit<
  Parameters<RequestStore["openPasswordSignIn"]>[0],
  "originatingRunId" | "originatingThreadId"
> {
  const computer = operation.target;
  if (!computer) throw new Error("Password sign-in has no computer");
  return {
    requestedBy: call.ownerId,
    callId: call.callId,
    kind: "browser.password-sign-in",
    mode: "durable",
    requiredActor: "requester",
    payload: {
      kind: "browser.password-sign-in",
      ...(operation.credential === "card" ? { credential: "card" as const } : {}),
      computerName: computer.name,
      expiresAt: new Date(operation.expiresAt).toISOString(),
      operationId: operation.id,
      reason: operation.starter.reason,
      runnerId: computer.runnerId,
      scope: "personal",
      permissionVersion: 6,
      site: operation.site,
    },
    presentation: {
      kind: "external",
      detail: operation.starter.reason,
      subject: { kind: "browser-site", id: operation.site },
      title:
        call.direct && operation.credential === "card"
          ? `Fill a saved card on ${browserSiteDomain(operation.site)}?`
          : `Sign in to ${browserSiteDomain(operation.site)}?`,
    },
  };
}
function unavailable(
  site: string,
  reason: Extract<SavedLoginResult, { status: "unavailable" }>["reason"],
): SavedLoginResult {
  return { site, reason, status: "unavailable" };
}
function interrupted(): Settlement {
  return { status: "fulfilled", response: { outcome: "interrupted" } };
}
/**
 * What a `saved_login_request` call learns from its Request without a live lease:
 * an approval whose reference is gone reads as expired.
 */
export function savedLoginRequestResult(request: Request): SavedLoginResult {
  if (request.payload.kind !== "browser.password-sign-in")
    throw new Error("Not a saved-login Request");
  const { site } = request.payload;
  switch (request.status) {
    case "pending":
      return { status: "pending", site, requestId: request.id, replayed: true };
    case "declined":
      return { status: "declined", site, requestId: request.id };
    case "cancelled":
    case "withdrawn":
      return unavailable(site, "interrupted");
    case "fulfilled":
      return directResult(site, {
        status: "fulfilled",
        response: PasswordSignInRequestResponseSchema.parse(
          request.response.kind === "external" ? request.response.value : undefined,
        ),
      });
  }
}

function directResult(site: string, settlement: Settlement): SavedLoginResult {
  if (settlement.status === "declined") return unavailable(site, "interrupted");
  const response = settlement.response;
  switch (response.outcome) {
    case "authorized":
      return unavailable(site, "expired");
    case "unavailable":
      return unavailable(
        site,
        response.reason === "no-saved-login"
          ? "no-saved-login"
          : response.reason === "passwords-off"
            ? "passwords-off"
            : response.reason === "not-set-up"
              ? "passwords-not-set-up"
              : "passwords-not-responding",
      );
    case "expired":
      return unavailable(site, "expired");
    case "interrupted":
      return unavailable(site, "interrupted");
    case "session-closed":
      return unavailable(site, "session-closed");
  }
}
function settlementFor(outcome: LoginAuthorizationOutcome): Settlement {
  switch (outcome.kind) {
    case "authorized":
      return { status: "fulfilled", response: { outcome: "authorized", account: outcome.account } };
    case "declined":
      return { status: "declined" };
    case "cancelled":
      return outcome.reason === "declined"
        ? { status: "declined" }
        : {
            status: "fulfilled",
            response: { outcome: outcome.reason === "expired" ? "expired" : "interrupted" },
          };
    case "expired":
      return { status: "fulfilled", response: { outcome: "expired" } };
    case "unavailable":
      return { status: "fulfilled", response: { outcome: "unavailable", reason: outcome.reason } };
    case "busy":
      return { status: "fulfilled", response: { outcome: "interrupted" } };
  }
}
