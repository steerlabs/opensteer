import {
  automationScriptCompatibilityReason,
  type AutomationScriptRunnerStore,
} from "./automation-script-compatibility.js";
import {
  OpensteerError,
  runnerAgentToolsFailure,
  type EnvironmentId,
  type TriggerId,
} from "@opensteer/core";
import type { TriggerStore } from "@opensteer/database";
import type { RunnerIdentity, RunnerRegistry } from "@opensteer/orchestration";
import type { WatchReconcileActivation } from "@opensteer/protocol";
import { attemptStopStateCapability, runWorkspaceOn } from "@opensteer/protocol";
import { WATCH_START_RETRY_MS } from "@opensteer/triggers";
import type { BrowserService } from "../browser/browser-service.js";
import type {
  WatchCapabilityScope,
  WatchCapabilityTokenService,
  WatchControlTokenService,
} from "./watch-capability.js";
const watchReconcileRetryInitialMs = 5_000;
const watchReconcileRetryMaximumMs = 60_000;
type WatchBrowserTokenService = WatchCapabilityTokenService<"opensteer-watch-browser-cdp">;
type WatchStore = Pick<
  TriggerStore,
  | "applyWatchStatus"
  | "assertActiveWatchBinding"
  | "reconcileWatchesForRunner"
  | "watchEnvironmentForTrigger"
  | "watchEnvironments"
>;
export interface WatchServiceOptions {
  readonly browser: Pick<BrowserService, "hasBrowserProfiles">;
  readonly controlTokens: Pick<WatchControlTokenService, "issue">;
  /** If durable watch work needs this computer, request a wake. Return
   * the time until a fresh check in milliseconds on transient failure. */
  readonly wakeDisconnected?: (
    environmentId: EnvironmentId,
    signal: AbortSignal,
  ) => Promise<number | undefined>;
  readonly onChanged: () => void;
  readonly onError: (error: unknown, environmentId: EnvironmentId) => void;
  readonly runners: Pick<
    RunnerRegistry,
    "areAgentsStopped" | "identityForEnvironment" | "reconcileWatches"
  >;
  readonly store: WatchStore;
  readonly runnerStore: AutomationScriptRunnerStore;
  readonly watchBrowserTokens: Pick<WatchBrowserTokenService, "issue">;
}
export class WatchService {
  readonly #browser: WatchServiceOptions["browser"];
  readonly #controlTokens: WatchServiceOptions["controlTokens"];
  readonly #onChanged: WatchServiceOptions["onChanged"];
  readonly #wakeDisconnected: WatchServiceOptions["wakeDisconnected"];
  readonly #wakes = new Map<EnvironmentId, AbortController>();
  readonly #onError: WatchServiceOptions["onError"];
  readonly #runners: WatchServiceOptions["runners"];
  readonly #store: WatchStore;
  readonly #runnerStore: AutomationScriptRunnerStore;
  readonly #watchBrowserTokens: WatchServiceOptions["watchBrowserTokens"];
  readonly #lifetime = new AbortController();
  readonly #pending = new Map<EnvironmentId, Promise<void>>();
  readonly #reports = new Set<Promise<unknown>>();
  readonly #knownEnvironments = new Set<EnvironmentId>();
  readonly #reconcileRetryAttempts = new Map<EnvironmentId, number>();
  readonly #reconcileRetryTimers = new Map<EnvironmentId, NodeJS.Timeout>();
  readonly #triggerLookupRetryAttempts = new Map<TriggerId, number>();
  readonly #triggerLookupRetryTimers = new Map<TriggerId, NodeJS.Timeout>();
  readonly #startRetryTimers = new Map<EnvironmentId, NodeJS.Timeout>();
  #closed = false;
  constructor(options: WatchServiceOptions) {
    this.#browser = options.browser;
    this.#controlTokens = options.controlTokens;
    this.#onChanged = options.onChanged;
    this.#wakeDisconnected = options.wakeDisconnected;
    this.#onError = options.onError;
    this.#runners = options.runners;
    this.#store = options.store;
    this.#runnerStore = options.runnerStore;
    this.#watchBrowserTokens = options.watchBrowserTokens;
  }
  start(): void {
    // No periodic renewal interval on the Host (Y2 / Rule 7): Runners request fresh tokens on demand.
  }
  async close(): Promise<void> {
    this.#closed = true;
    this.#lifetime.abort(new Error("Watch service is closing"));
    for (const timer of this.#startRetryTimers.values()) clearTimeout(timer);
    this.#startRetryTimers.clear();
    for (const timer of this.#reconcileRetryTimers.values()) clearTimeout(timer);
    this.#reconcileRetryTimers.clear();
    this.#reconcileRetryAttempts.clear();
    for (const timer of this.#triggerLookupRetryTimers.values()) clearTimeout(timer);
    this.#triggerLookupRetryTimers.clear();
    this.#triggerLookupRetryAttempts.clear();
    await Promise.allSettled(this.#pending.values());
  }
  changed(environmentId: EnvironmentId): void {
    void this.#schedule(environmentId, true);
  }
  #schedule(environmentId: EnvironmentId, resetRetryBackoff: boolean): Promise<void> {
    if (this.#closed) return Promise.resolve();
    this.#knownEnvironments.add(environmentId);
    // Never hold a reconnect or a pause behind a network request.
    this.#wakes.get(environmentId)?.abort();
    this.#clearStartRetry(environmentId);
    if (resetRetryBackoff) {
      this.#clearReconcileRetry(environmentId);
      this.#reconcileRetryAttempts.delete(environmentId);
    }
    const prior = this.#pending.get(environmentId) ?? Promise.resolve();
    const next = prior
      .catch(() => undefined)
      .then(() => this.reconcile(environmentId))
      .then(() => {
        this.#clearReconcileRetry(environmentId);
        this.#reconcileRetryAttempts.delete(environmentId);
      })
      .catch((error: unknown) => {
        this.#onError(error, environmentId);
        this.#scheduleReconcileRetry(environmentId);
      })
      .finally(() => {
        if (this.#pending.get(environmentId) === next) this.#pending.delete(environmentId);
      });
    this.#pending.set(environmentId, next);
    return next;
  }
  async triggerChanged(triggerId: TriggerId): Promise<void> {
    if (this.#closed) return;
    this.#clearTriggerLookupRetry(triggerId);
    try {
      const environmentId = await this.#store.watchEnvironmentForTrigger(triggerId);
      this.#triggerLookupRetryAttempts.delete(triggerId);
      if (environmentId) this.changed(environmentId);
    } catch {
      this.#scheduleTriggerLookupRetry(triggerId);
    }
  }
  async deploymentChanged(): Promise<void> {
    const environmentIds = await this.#store.watchEnvironments();
    for (const environmentId of environmentIds) this.changed(environmentId);
  }
  /**
   * Sends every connected computer what is desired now, and returns once each has answered and the
   * watches it reported as ended are recorded so. A computer that doesn't answer is waited for no
   * longer than that request may take.
   */
  async settle(): Promise<void> {
    await this.deploymentChanged();
    await Promise.allSettled(this.#pending.values());
    await Promise.allSettled(this.#reports);
  }
  runnerRegistered(identity: RunnerIdentity): void {
    for (const environmentId of identity.environmentIds) this.#knownEnvironments.add(environmentId);
    for (const environmentId of identity.environmentIds) void this.#schedule(environmentId, true);
  }
  async applyStatus(
    identity: RunnerIdentity,
    // The fence is the registry's business and was checked before this runs,
    // so what a watch status means here is only what the Runner observed.
    status: Extract<
      import("@opensteer/protocol").RunnerOperationalReport,
      {
        readonly type: "runner.watch-status";
      }
    >,
  ): Promise<void> {
    const applying = this.#store.applyWatchStatus({
      verifiedContainment: identity.capabilities.includes(attemptStopStateCapability),
      activationId: status.activationId,
      executionGeneration: status.executionGeneration,
      healthySince: status.healthySince ? new Date(status.healthySince) : null,
      lastError: status.lastError,
      lastExitCode: status.lastExitCode,
      observed: status.observed,
      restartCount: status.restartCount,
      runnerBootId: identity.bootId,
      runnerConnectionGeneration: identity.connectionGeneration,
      runnerId: identity.runnerId,
      stderrTail: status.stderrTail,
      stdoutTail: status.stdoutTail,
    });
    this.#reports.add(applying);
    const result = await applying.finally(() => this.#reports.delete(applying));
    this.#onChanged();
    if (
      (status.observed === "stopped" || status.observed === "expired") &&
      result.activation.desired === "active"
    )
      this.changed(result.activation.environmentId);
  }
  async reconcile(environmentId: EnvironmentId): Promise<void> {
    const identity = this.#runners.identityForEnvironment(environmentId);
    if (!identity) {
      if (!this.#wakeDisconnected || this.#closed) return;
      const wake = new AbortController();
      this.#wakes.set(environmentId, wake);
      const signal = AbortSignal.any([this.#lifetime.signal, wake.signal]);
      try {
        const delay = await this.#wakeDisconnected(environmentId, signal);
        if (!signal.aborted) this.#scheduleStartRetry(environmentId, delay);
      } finally {
        this.#wakes.delete(environmentId);
      }
      return;
    }
    const agentsStopped = this.#runners.areAgentsStopped(environmentId);
    const leaseExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1_000);
    const unavailableReason =
      runnerAgentToolsFailure(identity.capabilities) ??
      (await automationScriptCompatibilityReason(this.#runnerStore, environmentId));
    const snapshot = await this.#store.reconcileWatchesForRunner({
      ...(agentsStopped ? { agentsStopped: true } : {}),
      ...(unavailableReason !== null ? { unavailableReason } : {}),
      earlierBootsContained: identity.capabilities.includes("earlier-boots-contained-v1"),
      environmentId,
      leaseExpiresAt,
      runnerBootId: identity.bootId,
      runnerConnectionGeneration: identity.connectionGeneration,
      runnerId: identity.runnerId,
    });
    if (agentsStopped) {
      if (snapshot.stopped) this.#onChanged();
      return;
    }
    const desired: WatchReconcileActivation[] = [];
    const toVerify: WatchCapabilityScope[] = [];
    for (const context of snapshot.activations) {
      const scope: WatchCapabilityScope = {
        activationId: context.activation.id,
        anchorThreadId: context.activation.anchorThreadId,
        createdBy: context.activation.createdBy,
        environmentId: context.activation.environmentId,
        executionGeneration: context.activation.executionGeneration,
        revisionId: context.activation.revisionId,
        triggerId: context.activation.triggerId,
      };
      const mcp = this.#controlTokens.issue(scope);
      const hasBrowser = await this.#browser.hasBrowserProfiles(
        context.activation.createdBy,
        `watch:${context.activation.id}`,
      );
      const browserCdp = hasBrowser ? this.#watchBrowserTokens.issue(scope) : null;
      toVerify.push(scope);
      desired.push({
        activationId: context.activation.id,
        anchorThreadId: context.activation.anchorThreadId,
        capabilities: {
          browserCdp,
          mcp,
        },
        executionGeneration: context.activation.executionGeneration,
        revisionId: context.activation.revisionId,
        triggerId: context.activation.triggerId,
        workspace: runWorkspaceOn(identity.runnerId, context.agentHome),
      });
    }
    if (snapshot.unavailable || snapshot.halted) this.#onChanged();
    await this.#runners.reconcileWatches(
      environmentId,
      snapshot.reconcileGeneration,
      desired,
      AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(30_000)]),
      {
        connectionGeneration: identity.connectionGeneration,
        filterDesired: async () => {
          for (const scope of toVerify) {
            try {
              await this.#store.assertActiveWatchBinding({ ...scope, rejectHeldAnchor: true });
            } catch (error) {
              if (!(error instanceof OpensteerError) || error.code !== "forbidden") throw error;
              const index = desired.findIndex(
                ({ activationId }) => activationId === scope.activationId,
              );
              if (index !== -1) desired.splice(index, 1);
            }
          }
          return desired;
        },
      },
    );
    this.#scheduleStartRetry(
      environmentId,
      snapshot.unavailable ? WATCH_START_RETRY_MS : undefined,
    );
  }
  #scheduleStartRetry(environmentId: EnvironmentId, delay: number | undefined): void {
    this.#clearStartRetry(environmentId);
    if (delay === undefined || this.#closed) return;
    const timer = setTimeout(() => {
      this.#startRetryTimers.delete(environmentId);
      this.changed(environmentId);
    }, delay);
    timer.unref();
    this.#startRetryTimers.set(environmentId, timer);
  }
  #scheduleReconcileRetry(environmentId: EnvironmentId): void {
    if (this.#closed || this.#reconcileRetryTimers.has(environmentId)) return;
    const attempt = (this.#reconcileRetryAttempts.get(environmentId) ?? 0) + 1;
    this.#reconcileRetryAttempts.set(environmentId, attempt);
    const delayMs = Math.min(
      watchReconcileRetryMaximumMs,
      watchReconcileRetryInitialMs * 2 ** Math.min(attempt - 1, 4),
    );
    const timer = setTimeout(() => {
      this.#reconcileRetryTimers.delete(environmentId);
      void this.#schedule(environmentId, false);
    }, delayMs);
    timer.unref();
    this.#reconcileRetryTimers.set(environmentId, timer);
  }
  #clearStartRetry(environmentId: EnvironmentId): void {
    const timer = this.#startRetryTimers.get(environmentId);
    if (timer) clearTimeout(timer);
    this.#startRetryTimers.delete(environmentId);
  }
  #clearReconcileRetry(environmentId: EnvironmentId): void {
    const timer = this.#reconcileRetryTimers.get(environmentId);
    if (timer) clearTimeout(timer);
    this.#reconcileRetryTimers.delete(environmentId);
  }
  #scheduleTriggerLookupRetry(triggerId: TriggerId): void {
    if (this.#closed || this.#triggerLookupRetryTimers.has(triggerId)) return;
    const attempt = (this.#triggerLookupRetryAttempts.get(triggerId) ?? 0) + 1;
    this.#triggerLookupRetryAttempts.set(triggerId, attempt);
    const delayMs = Math.min(
      watchReconcileRetryMaximumMs,
      watchReconcileRetryInitialMs * 2 ** Math.min(attempt - 1, 4),
    );
    const timer = setTimeout(() => {
      this.#triggerLookupRetryTimers.delete(triggerId);
      void this.triggerChanged(triggerId);
    }, delayMs);
    timer.unref();
    this.#triggerLookupRetryTimers.set(triggerId, timer);
  }
  #clearTriggerLookupRetry(triggerId: TriggerId): void {
    const timer = this.#triggerLookupRetryTimers.get(triggerId);
    if (timer) clearTimeout(timer);
    this.#triggerLookupRetryTimers.delete(triggerId);
  }
}
