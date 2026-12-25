import {
  OpensteerError,
  type EnvironmentId,
  type ExecutionEnvironmentKind,
  type HarnessId,
  type HarnessInstanceId,
} from "@opensteer/core";
import type {
  HarnessAuthenticationState,
  HostToRunnerMessage,
  RunnerBootId,
  RunnerDescriptor,
} from "@opensteer/protocol";
import { confirmedCommandFailure } from "../commands/command-effect.js";

const defaultMaximumLifetimeMs = 15 * 60_000;
const runnerNudgeTimeoutMs = 30_000;
const unattendedCheckMs = 5_000;

type HarnessAuthenticationRequest = Extract<
  HostToRunnerMessage,
  { readonly type: "host.harness-authentication" }
>["request"];
type HarnessAuthenticationStartRequest = Extract<HarnessAuthenticationRequest, { action: "start" }>;

/** What a sign-in is to: the account itself, by one of its methods, or one of its MCP servers. */
export type HarnessSignInSelection =
  // No default method. Every caller names one the profile's catalog actually
  // advertises; a "default" placeholder was a method no driver defines and
  // would have reached the Runner as an unsatisfiable request.
  | { readonly connectionSlot?: string; readonly mcpServer?: never; readonly methodId: string }
  | { readonly connectionSlot?: never; readonly mcpServer: string; readonly methodId?: never };

/** The person's intent and deadline. Only the Runner holds the live challenge. */
interface HarnessAuthenticationAttempt {
  /** A passive read is evidence only on the boot that accepted this start. */
  acceptedBy?: RunnerBootId;
  /** A concurrent submit or dialog read may already have handled this same result. */
  authenticated?: true;
  timer?: ReturnType<typeof setTimeout>;
  readonly stop: AbortController;
  readonly createdAt: number;
  readonly driverKind: HarnessId;
  readonly environmentId: EnvironmentId;
  readonly hardExpiresAt: number;
  readonly harnessInstanceId: HarnessInstanceId;
  readonly selection: HarnessSignInSelection;
}

export interface HarnessAuthenticationTarget {
  readonly environment: {
    readonly id: EnvironmentId;
    readonly kind: ExecutionEnvironmentKind;
  };
  readonly harness: HarnessAuthenticationStartRequest["harness"];
}

export interface HarnessAuthenticationEnvelope {
  readonly authentication: HarnessAuthenticationState;
  readonly environmentStatus: "connected" | "disconnected";
}

export interface HarnessAuthenticationHarnessSource {
  getHarnessInstance(harnessInstanceId: HarnessInstanceId): Promise<{
    readonly config: unknown;
    readonly driverKind: HarnessId;
    readonly enabled: boolean;
    readonly id: HarnessInstanceId;
    readonly name: string;
    readonly runtimeRevision: number;
    readonly sourceId: string;
    readonly stateKind: "ambient" | "isolated";
  } | null>;
}

export interface HarnessAuthenticationRunnerRegistry {
  identityForEnvironment(
    environmentId: EnvironmentId,
  ): { readonly bootId: RunnerBootId } | undefined;
  manageHarnessAuthentication(
    environmentId: EnvironmentId,
    request: HarnessAuthenticationRequest,
    signal: AbortSignal,
  ): Promise<HarnessAuthenticationState>;
}

/**
 * Owns the process-lifetime intent behind managed AI-engine authentication.
 *
 * While a Runner is alive, rejoin the attempt it accepted. A replacement
 * has lost that state, so it gets a fresh start. No challenge is cached here.
 *
 * The deadline is fixed at creation and polling can never move it: otherwise
 * a browser left open would become unbounded process-lifetime demand. Ready and
 * failed observations are deleted rather than retained because the Runner's
 * private home is the durable outcome; keeping terminal copies here would only
 * let stale process memory disagree with it.
 */
export interface HarnessSignInFailure {
  readonly methodId: string;
  readonly connectionSlot?: string;
  readonly detail: string;
  readonly failedAt: string;
}

export class HarnessAuthenticationCoordinator {
  readonly #attempts = new Map<string, HarnessAuthenticationAttempt>();
  readonly #lastFailures = new Map<string, HarnessSignInFailure>();
  readonly #ended = new Set<
    (environmentId: EnvironmentId, harnessInstanceId: HarnessInstanceId) => void
  >();
  readonly #authenticated = new Set<
    (environmentId: EnvironmentId, harnessInstanceId: HarnessInstanceId) => void
  >();
  readonly #harnesses: HarnessAuthenticationHarnessSource;
  readonly #maximumLifetimeMs: number;
  readonly #now: () => number;
  readonly #runners: HarnessAuthenticationRunnerRegistry;

  constructor(options: {
    readonly harnesses: HarnessAuthenticationHarnessSource;
    readonly maximumLifetimeMs?: number;
    readonly now?: () => number;
    readonly runners: HarnessAuthenticationRunnerRegistry;
  }) {
    this.#harnesses = options.harnesses;
    this.#maximumLifetimeMs = options.maximumLifetimeMs ?? defaultMaximumLifetimeMs;
    this.#now = options.now ?? Date.now;
    this.#runners = options.runners;
  }

  /** Ensures one bounded attempt exists and starts it immediately when possible. */
  async ensure(
    target: HarnessAuthenticationTarget,
    signal: AbortSignal,
    selection: HarnessSignInSelection,
  ): Promise<HarnessAuthenticationEnvelope> {
    const attempt = this.#ensureAttempt(target, selection);
    const authentication = await this.#ensureOnRunner(attempt, target.harness, signal);
    if (!authentication) return this.#envelope(target, false, { status: "not-started" });
    return this.#envelope(target, true, authentication);
  }

  /**
   * Reads the Runner when attached. It deliberately creates no attempt, sends
   * no wake signal, and never updates the hard deadline of an existing attempt.
   */
  async read(
    target: HarnessAuthenticationTarget,
    signal: AbortSignal,
  ): Promise<HarnessAuthenticationEnvelope> {
    const attempt = this.#liveAttempt(target.environment.id, target.harness.id);
    const runner = this.#runners.identityForEnvironment(target.environment.id);
    if (!runner) return this.#envelope(target, false, { status: "not-started" });

    const authentication = await this.#manage(
      target.environment.id,
      {
        action: "read",
        driverKind: target.harness.driverKind,
        harnessInstanceId: target.harness.id,
      },
      signal,
    );
    if (!authentication) return this.#envelope(target, false, { status: "not-started" });
    if (
      attempt &&
      (attempt.acceptedBy === runner.bootId ||
        (!attempt.acceptedBy && authentication.status === "failed"))
    ) {
      this.#deleteIfTerminal(attempt, authentication);
      this.#follow(attempt);
    }
    return this.#envelope(target, true, authentication);
  }

  /** Removes demand first, then best-effort forwards cancellation when attached. */
  async cancel(
    target: HarnessAuthenticationTarget,
    signal: AbortSignal,
  ): Promise<HarnessAuthenticationEnvelope> {
    this.#lastFailures.delete(this.#key(target.environment.id, target.harness.id));
    const attempt = this.#liveAttempt(target.environment.id, target.harness.id);
    if (attempt) this.#deleteAttempt(attempt);
    const runner = this.#runners.identityForEnvironment(target.environment.id);
    if (!runner) return this.#envelope(target, false, { status: "not-started" });

    const authentication = await this.#manage(
      target.environment.id,
      {
        action: "cancel",
        driverKind: target.harness.driverKind,
        harnessInstanceId: target.harness.id,
      },
      signal,
    );
    if (!authentication) return this.#envelope(target, false, { status: "not-started" });
    return this.#envelope(target, true, authentication);
  }

  async submit(
    target: HarnessAuthenticationTarget,
    value: string,
    signal: AbortSignal,
  ): Promise<HarnessAuthenticationEnvelope> {
    if (value.length === 0) {
      throw new OpensteerError({ code: "bad_request", message: "Sign-in code is required" });
    }
    if (!this.#runners.identityForEnvironment(target.environment.id)) {
      return this.#envelope(target, false, { status: "not-started" });
    }
    const attempt = this.#liveAttempt(target.environment.id, target.harness.id);
    const authentication = await this.#manage(
      target.environment.id,
      {
        action: "submit",
        driverKind: target.harness.driverKind,
        harnessInstanceId: target.harness.id,
        value,
      },
      signal,
    );
    if (!authentication) return this.#envelope(target, false, { status: "not-started" });
    // A Runner answers "failed" for a mistyped answer too, while it still waits for the right one.
    if (authentication.status === "failed") {
      const { authentication: now } = await this.read(target, signal);
      if (now.status === "pending")
        throw confirmedCommandFailure(
          new OpensteerError({ code: "bad_request", message: authentication.detail }),
        );
    }
    if (attempt) {
      this.#deleteIfTerminal(attempt, authentication);
    } else if (authentication.status === "ready") {
      this.#lastFailures.delete(this.#key(target.environment.id, target.harness.id));
      this.#notifyAuthenticated(target.environment.id, target.harness.id);
    }
    return this.#envelope(target, true, authentication);
  }

  async logout(
    target: HarnessAuthenticationTarget,
    signal: AbortSignal,
    connectionSlot?: string,
  ): Promise<HarnessAuthenticationEnvelope> {
    if (!this.#runners.identityForEnvironment(target.environment.id)) {
      return this.#envelope(target, false, { status: "not-started" });
    }
    const attempt = this.#liveAttempt(target.environment.id, target.harness.id);
    const authentication = await this.#manage(
      target.environment.id,
      {
        action: "logout",
        ...(connectionSlot ? { connectionSlot } : {}),
        harness: target.harness,
      },
      signal,
    );
    if (attempt && authentication?.status === "not-started") this.#deleteAttempt(attempt);
    this.#lastFailures.delete(this.#key(target.environment.id, target.harness.id));
    return authentication
      ? this.#envelope(target, true, authentication)
      : this.#envelope(target, false, { status: "not-started" });
  }

  async remove(target: HarnessAuthenticationTarget, signal: AbortSignal): Promise<void> {
    if (!this.#runners.identityForEnvironment(target.environment.id)) {
      throw new OpensteerError({
        code: "conflict",
        message: "Reconnect this work location before removing the AI engine",
        retryable: true,
      });
    }
    const attempt = this.#liveAttempt(target.environment.id, target.harness.id);
    const authentication = await this.#manage(
      target.environment.id,
      { action: "remove", harness: target.harness },
      signal,
    );
    if (!authentication) {
      throw new OpensteerError({
        code: "conflict",
        message: "The work location disconnected while removing the AI engine",
        retryable: true,
      });
    }
    if (attempt && authentication.status === "not-started") this.#deleteAttempt(attempt);
    this.#lastFailures.delete(this.#key(target.environment.id, target.harness.id));
  }

  /** Recheck accepted attempts on any reconnect. Only a managed Runner
   * can need a start after waking or replacement. */
  async onRunnerConnected(
    environmentId: EnvironmentId,
    runnerKind: RunnerDescriptor["runnerKind"],
  ): Promise<void> {
    const attempts = this.#liveAttempts(environmentId);
    await Promise.all(
      attempts.map((attempt) =>
        runnerKind === "managed"
          ? this.#startAfterRegistration(attempt)
          : this.#checkAttempt(attempt),
      ),
    );
  }

  /** The lifecycle's synchronous, lazily-pruned interactive-demand predicate. */
  hasPendingAttempt(environmentId: EnvironmentId): boolean {
    return this.#liveAttempts(environmentId).length > 0;
  }

  hasPendingAttemptForDriver(environmentId: EnvironmentId, driverKind: HarnessId): boolean {
    return this.#liveAttempts(environmentId).some((attempt) => attempt.driverKind === driverKind);
  }

  /** Whether someone is still signing this AI engine in. */
  isLive(environmentId: EnvironmentId, harnessInstanceId: HarnessInstanceId): boolean {
    return this.#liveAttempt(environmentId, harnessInstanceId) !== undefined;
  }

  /** A catalog change is only a hint. Check the accepted attempt itself.
   * When ready, its completion listener already refreshes the catalog in place. */
  async checkAfterInvalidation(
    environmentIds: readonly EnvironmentId[],
    harnessInstanceId: HarnessInstanceId,
  ): Promise<boolean> {
    for (const environmentId of environmentIds) {
      const attempt = this.#liveAttempt(environmentId, harnessInstanceId);
      if (!attempt) continue;
      await this.#checkAttempt(attempt);
      return attempt.authenticated === true;
    }
    return false;
  }

  /** The MCP server this account is being signed in to, if that is what is under way. */
  signingInTo(environmentId: EnvironmentId, harnessInstanceId: HarnessInstanceId) {
    return this.#liveAttempt(environmentId, harnessInstanceId)?.selection.mcpServer;
  }

  /** A caller can plan around an attempt without possessing its challenge. */
  activeMethod(environmentId: EnvironmentId, harnessInstanceId: HarnessInstanceId) {
    const attempt = this.#liveAttempt(environmentId, harnessInstanceId);
    return attempt?.selection.methodId
      ? {
          methodId: attempt.selection.methodId,
          ...(attempt.selection.connectionSlot
            ? { connectionSlot: attempt.selection.connectionSlot }
            : {}),
          expiresAt: new Date(attempt.hardExpiresAt).toISOString(),
        }
      : null;
  }

  /**
   * Last failed account sign-in attempt, cleared on retry, cancel, logout,
   * remove, or success. Readers also omit it once the catalog is ready.
   */
  lastFailure(
    environmentId: EnvironmentId,
    harnessInstanceId: HarnessInstanceId,
  ): HarnessSignInFailure | null {
    return this.#lastFailures.get(this.#key(environmentId, harnessInstanceId)) ?? null;
  }

  /** The time left on this exact attempt, or zero after it ends or is replaced. */
  trackAttempt(environmentId: EnvironmentId, harnessInstanceId: HarnessInstanceId): () => number {
    const attempt = this.#liveAttempt(environmentId, harnessInstanceId);
    return () =>
      attempt && this.#liveAttempt(environmentId, harnessInstanceId) === attempt
        ? Math.max(0, attempt.hardExpiresAt - this.#now())
        : 0;
  }

  /**
   * Hears every attempt end: settled, cancelled, replaced by another way in, or
   * past its deadline. What an attempt opened for the person closes with it.
   */
  onAttemptEnded(
    listener: (environmentId: EnvironmentId, harnessInstanceId: HarnessInstanceId) => void,
  ): () => void {
    this.#ended.add(listener);
    return () => this.#ended.delete(listener);
  }

  /**
   * Fires only when an interactive sign-in to the account itself completes as `ready` (never on
   * a passive `read()` with no live attempt). One to an MCP server changes nothing an account's
   * waiting work depends on.
   */
  onAuthenticated(
    listener: (environmentId: EnvironmentId, harnessInstanceId: HarnessInstanceId) => void,
  ): () => void {
    this.#authenticated.add(listener);
    return () => this.#authenticated.delete(listener);
  }

  #notifyAuthenticated(environmentId: EnvironmentId, harnessInstanceId: HarnessInstanceId): void {
    for (const listener of this.#authenticated) listener(environmentId, harnessInstanceId);
  }

  close(): void {
    this.#lastFailures.clear();
    for (const attempt of this.#attempts.values()) this.#deleteAttempt(attempt);
  }

  async #ensureOnRunner(
    attempt: HarnessAuthenticationAttempt,
    harness: HarnessAuthenticationTarget["harness"],
    signal: AbortSignal,
  ): Promise<HarnessAuthenticationState | undefined> {
    const { environmentId, harnessInstanceId, driverKind, selection } = attempt;
    const runner = this.#runners.identityForEnvironment(environmentId);
    if (!runner) return;
    // Starting an already finished interaction would replace its result with a
    // new code. Read it on the same boot, even after a transport reconnect.
    const sameBoot = () =>
      this.#runners.identityForEnvironment(environmentId)?.bootId === runner.bootId;
    let state: HarnessAuthenticationState | undefined;
    if (attempt.acceptedBy === runner.bootId) {
      state = await this.#manage(
        environmentId,
        { action: "read", driverKind, harnessInstanceId },
        signal,
      );
      if (!state || !sameBoot() || this.#liveAttempt(environmentId, harnessInstanceId) !== attempt)
        return;
    }
    // The Runner can expire a challenge before a restarted Home. A start
    // joins any matching startup still in progress and replaces an absent one.
    if (!state || state.status === "not-started") {
      state = await this.#manage(
        environmentId,
        selection.mcpServer === undefined
          ? { action: "start", harness, ...selection }
          : { action: "start-mcp-server", harness, mcpServer: selection.mcpServer },
        signal,
      );
      if (!state || !sameBoot()) return;
    }
    // A start can return not-started while its provider is still preparing.
    attempt.acceptedBy = runner.bootId;
    this.#deleteIfTerminal(attempt, state);
    this.#follow(attempt);
    return state;
  }

  /** A client normally reads more often. Keep observing if it leaves mid-challenge.
   * Never start, prolong, or retain a copy of a Runner challenge here. */
  #follow(attempt: HarnessAuthenticationAttempt): void {
    const { environmentId, harnessInstanceId, hardExpiresAt } = attempt;
    if (this.#liveAttempt(environmentId, harnessInstanceId) !== attempt) return;
    clearTimeout(attempt.timer);
    attempt.timer = setTimeout(
      () => void this.#checkAttempt(attempt),
      Math.min(
        attempt.acceptedBy ? unattendedCheckMs : this.#maximumLifetimeMs,
        Math.max(0, hardExpiresAt - this.#now()),
      ),
    );
    attempt.timer.unref();
  }

  async #checkAttempt(attempt: HarnessAuthenticationAttempt): Promise<void> {
    const { environmentId, harnessInstanceId, driverKind } = attempt;
    if (this.#liveAttempt(environmentId, harnessInstanceId) !== attempt) return;
    try {
      const bootId = this.#runners.identityForEnvironment(environmentId)?.bootId;
      if (!bootId || attempt.acceptedBy !== bootId) return;
      const state = await this.#manage(
        environmentId,
        { action: "read", driverKind, harnessInstanceId },
        AbortSignal.any([attempt.stop.signal, AbortSignal.timeout(runnerNudgeTimeoutMs)]),
      );
      if (
        !state ||
        attempt.acceptedBy !== bootId ||
        this.#runners.identityForEnvironment(environmentId)?.bootId !== bootId
      )
        return;
      this.#deleteIfTerminal(attempt, state);
    } catch {
      // A transport error says nothing about the sign-in. The next check is
      // bounded by the same hard deadline, even while the Runner is offline.
    } finally {
      this.#follow(attempt);
    }
  }

  #deleteAttempt(attempt: HarnessAuthenticationAttempt): boolean {
    const key = this.#key(attempt.environmentId, attempt.harnessInstanceId);
    if (this.#attempts.get(key) !== attempt) return false;
    this.#attempts.delete(key);
    clearTimeout(attempt.timer);
    attempt.stop.abort();
    for (const listener of this.#ended) listener(attempt.environmentId, attempt.harnessInstanceId);
    return true;
  }

  #deleteIfTerminal(
    attempt: HarnessAuthenticationAttempt,
    authentication: HarnessAuthenticationState,
  ): void {
    if (authentication.status !== "ready" && authentication.status !== "failed") return;
    if (!this.#deleteAttempt(attempt)) return;
    const key = this.#key(attempt.environmentId, attempt.harnessInstanceId);
    if (authentication.status === "failed" && attempt.selection.methodId) {
      this.#lastFailures.set(key, {
        methodId: attempt.selection.methodId,
        ...(attempt.selection.connectionSlot
          ? { connectionSlot: attempt.selection.connectionSlot }
          : {}),
        detail: authentication.detail,
        failedAt: new Date(this.#now()).toISOString(),
      });
    } else if (authentication.status === "ready" && attempt.selection.mcpServer === undefined) {
      this.#lastFailures.delete(key);
      attempt.authenticated = true;
      this.#notifyAuthenticated(attempt.environmentId, attempt.harnessInstanceId);
    }
  }

  #ensureAttempt(
    target: HarnessAuthenticationTarget,
    selection: HarnessSignInSelection,
  ): HarnessAuthenticationAttempt {
    if (selection.mcpServer === undefined) {
      this.#lastFailures.delete(this.#key(target.environment.id, target.harness.id));
    }
    const existing = this.#liveAttempt(target.environment.id, target.harness.id);
    if (
      existing &&
      existing.selection.methodId === selection.methodId &&
      existing.selection.connectionSlot === selection.connectionSlot &&
      existing.selection.mcpServer === selection.mcpServer
    ) {
      return existing;
    }
    if (existing) this.#deleteAttempt(existing);
    const createdAt = this.#now();
    const attempt: HarnessAuthenticationAttempt = {
      stop: new AbortController(),
      createdAt,
      driverKind: target.harness.driverKind,
      environmentId: target.environment.id,
      hardExpiresAt: createdAt + this.#maximumLifetimeMs,
      harnessInstanceId: target.harness.id,
      selection,
    };
    this.#attempts.set(this.#key(attempt.environmentId, attempt.harnessInstanceId), attempt);
    this.#follow(attempt);
    return attempt;
  }

  #envelope(
    _target: HarnessAuthenticationTarget,
    connected: boolean,
    authentication: HarnessAuthenticationState,
  ): HarnessAuthenticationEnvelope {
    return {
      authentication,
      environmentStatus: connected ? "connected" : "disconnected",
    };
  }

  #key(environmentId: EnvironmentId, harnessInstanceId: HarnessInstanceId): string {
    return `${environmentId}:${harnessInstanceId}`;
  }

  #liveAttempt(
    environmentId: EnvironmentId,
    harnessInstanceId: HarnessInstanceId,
  ): HarnessAuthenticationAttempt | undefined {
    const key = this.#key(environmentId, harnessInstanceId);
    const attempt = this.#attempts.get(key);
    if (attempt && attempt.hardExpiresAt <= this.#now()) {
      this.#deleteAttempt(attempt);
      return undefined;
    }
    return attempt;
  }

  /**
   * Forwards one request to the Runner, reporting a Runner that left between
   * the connectivity check and the send as absent rather than as a conflict.
   *
   * That gap is unavoidable — connectedness is observed, not held — and the
   * browser asked about a Runner, not about a socket. Returning nothing lets the
   * caller report the Runner as disconnected instead of showing a 409 for a race
   * the person cannot act on.
   */
  async #manage(
    environmentId: EnvironmentId,
    request: HarnessAuthenticationRequest,
    signal: AbortSignal,
  ): Promise<HarnessAuthenticationState | undefined> {
    try {
      return await this.#runners.manageHarnessAuthentication(environmentId, request, signal);
    } catch (error) {
      if (isRunnerDetached(error)) return undefined;
      throw error;
    }
  }

  #liveAttempts(environmentId: EnvironmentId): HarnessAuthenticationAttempt[] {
    const now = this.#now();
    const live: HarnessAuthenticationAttempt[] = [];
    for (const attempt of this.#attempts.values()) {
      if (attempt.hardExpiresAt <= now) {
        this.#deleteAttempt(attempt);
      } else if (attempt.environmentId === environmentId) {
        live.push(attempt);
      }
    }
    return live;
  }

  async #startAfterRegistration(attempt: HarnessAuthenticationAttempt): Promise<void> {
    const harness = await this.#harnesses.getHarnessInstance(attempt.harnessInstanceId);
    if (!harness?.enabled || harness.driverKind !== attempt.driverKind) {
      // The attempt can never be started again, and nothing else would remove
      // it: DELETE resolves its target through the AI engine that just vanished
      // and so cannot reach this coordinator at all. Leaving it would hold the
      // managed Runner active for the rest of its lifetime with no way to stop,
      // so demand is dropped before the failure is reported.
      this.#deleteAttempt(attempt);
      throw new Error(`AI engine ${attempt.harnessInstanceId} is no longer available`);
    }
    // Resolving the current definition is asynchronous. Re-check identity and
    // expiry so an old nudge cannot revive or delete a replacement attempt.
    if (this.#liveAttempt(attempt.environmentId, attempt.harnessInstanceId) !== attempt) {
      return;
    }
    await this.#ensureOnRunner(
      attempt,
      {
        config: harness.config,
        driverKind: harness.driverKind,
        id: harness.id,
        name: harness.name,
        runtimeRevision: harness.runtimeRevision,
        sourceId: harness.sourceId,
        stateKind: harness.stateKind,
      },
      AbortSignal.timeout(runnerNudgeTimeoutMs),
    );
  }
}

/**
 * The registry's one retryable conflict: the environment had no attached Runner
 * when the request was about to be sent.
 */
function isRunnerDetached(error: unknown): boolean {
  return error instanceof OpensteerError && error.code === "conflict" && error.retryable;
}
