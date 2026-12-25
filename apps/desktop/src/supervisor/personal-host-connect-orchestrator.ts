import { randomUUID } from "node:crypto";
import { networkCredentialSecrets, redactNetworkCredentials } from "@opensteer/shared/safeMessage";
import { DeploymentIdSchema, type DeploymentId } from "@opensteer/core";
import {
  ConnectCredentialResponseSchema,
  ConnectOperationIdSchema,
  connectLivenessRefreshIntervalMilliseconds,
  type ConnectCredentialResponse,
  type ConnectOperationId,
} from "@opensteer/control-plane-protocol";
import { hostKeyFingerprint } from "@opensteer/deployment-authority";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import type { PersonalHostConnectControlPlane } from "@opensteer/client/connections";
import type {
  CloudflaredConnectorConfiguration,
  CloudflaredConnectorState,
  CloudflaredConnectorStatus,
} from "./cloudflared-connector-supervisor.js";
import type {
  DesktopConnectCredentialState,
  DesktopConnectCredentialStore,
} from "../secrets/connect-credential-store.js";
import {
  PersonalHostConnectProjectionSchema,
  PersonalHostRuntimeRecordSchema,
  assertSamePersonalHostAuthority,
  type PersonalHostConnectProjectionSink,
  type PersonalHostConnectProjection,
  type PersonalHostRuntimeRecord,
  type PersonalHostRuntimeSource,
  type PersonalHostConnectRouteSource,
} from "./personal-host-runtime.js";

export type PersonalHostConnectState =
  "disabled" | "enabled" | "error" | "fenced" | "reconciling" | "stopped" | "unavailable";

export interface PersonalHostConnectStatus {
  readonly deploymentId: DeploymentId;
  readonly detail: string | null;
  readonly generation: number | null;
  readonly state: PersonalHostConnectState;
}

export interface PersonalHostConnectorSupervisor {
  readonly status: CloudflaredConnectorStatus;
  rotateToken(configuration: CloudflaredConnectorConfiguration): Promise<void>;
  start(configuration: CloudflaredConnectorConfiguration): Promise<void>;
  stop(signal?: AbortSignal): Promise<void>;
}

export interface PersonalHostConnectResourceRevoker {
  /** Refuses when this Mac's Home is no longer the one whose resource is meant. */
  revokeConnectResource(
    operationId: ConnectOperationId,
    authority: PersonalHostRuntimeRecord,
  ): Promise<void>;
}

type ConnectStore = Pick<DesktopConnectCredentialStore, "clear" | "load" | "save">;

/**
 * Always-available, authority-reducing half of Connect. It deliberately has no
 * Account bearer dependency: an exact linked Host can stop and revoke its own
 * reachability even when this Desktop build cannot provision Connect.
 */
export class PersonalHostConnectTeardownCoordinator {
  readonly #deploymentId: DeploymentId;
  readonly #newOperationId: () => ConnectOperationId;
  readonly #projection: PersonalHostConnectProjectionSink;
  readonly #revocation: PersonalHostConnectResourceRevoker;
  readonly #runtime: PersonalHostRuntimeSource;
  readonly #store: ConnectStore;
  readonly #supervisor: PersonalHostConnectorSupervisor;
  readonly #mutations = new MutationQueue();

  constructor(options: {
    readonly deploymentId: DeploymentId | string;
    readonly newOperationId?: () => ConnectOperationId;
    readonly projection: PersonalHostConnectProjectionSink;
    readonly revocation: PersonalHostConnectResourceRevoker;
    readonly runtime: PersonalHostRuntimeSource;
    readonly store: ConnectStore;
    readonly supervisor: PersonalHostConnectorSupervisor;
  }) {
    this.#deploymentId = DeploymentIdSchema.parse(options.deploymentId);
    this.#newOperationId =
      options.newOperationId ?? (() => ConnectOperationIdSchema.parse(`cop_${randomUUID()}`));
    this.#projection = options.projection;
    this.#revocation = options.revocation;
    this.#runtime = options.runtime;
    this.#store = options.store;
    this.#supervisor = options.supervisor;
  }

  /** Stops the connector, revokes the external resource, and publishes the
   * disabled projection. Identical whether an owner asked for it or a
   * reconcile pass found enabled Host state with no Desktop intent behind it.
   * Like the others, it refuses when this Mac's Home is no longer the one meant. */
  async disable(home: PersonalHostRuntimeRecord): Promise<void> {
    await this.#execute(home, null, false);
  }

  async revokeResourceForUnlink(
    operationId: ConnectOperationId,
    home: PersonalHostRuntimeRecord,
  ): Promise<void> {
    await this.#execute(home, ConnectOperationIdSchema.parse(operationId), false);
  }

  /** Removes stale Connect state only when Desktop actually has durable work.
   * This lets Off/Private startup stay a no-op when no resource ever existed. */
  reconcileIfPresent(home: PersonalHostRuntimeRecord): Promise<boolean> {
    return this.#execute(home, null, true);
  }

  stopConnector(signal?: AbortSignal): Promise<void> {
    return this.#supervisor.stop(signal);
  }

  #execute(
    home: PersonalHostRuntimeRecord,
    operationId: ConnectOperationId | null,
    requireStoredState: boolean,
  ): Promise<boolean> {
    return this.#mutations.run(async () => {
      const authority = await this.#assertCurrentAuthority(home);
      let state = await this.#store.load(this.#deploymentId);
      if (!state && requireStoredState) return false;
      if (state) {
        this.#assertStoredAuthority(state, authority);
        state = await this.#store.load(this.#deploymentId, authority);
      }

      const revokeOperationId =
        state?.pendingOperation?.kind === "revoke"
          ? state.pendingOperation.operationId
          : (operationId ?? this.#newOperationId());
      if (
        !state ||
        state.pendingOperation?.kind !== "revoke" ||
        state.desiredState !== "disabled"
      ) {
        state = await this.#store.save(this.#deploymentId, {
          authority,
          credential: state?.credential ?? null,
          desiredState: "disabled",
          pendingOperation: { kind: "revoke", operationId: revokeOperationId },
          schemaVersion: 2,
        });
      }

      // Revoking wins over any interrupted provision/rotate intent. The new
      // revoke operation is durable before the first authority-reducing side
      // effect, so a crash can only replay this same operation. One that was
      // already asked to end and would not ends with its tunnel.
      if (this.#supervisor.status.state !== "stopping") await this.#supervisor.stop();
      await this.#revocation.revokeConnectResource(revokeOperationId, authority);
      await this.#publish(authority);
      await this.#store.clear(this.#deploymentId);
      return true;
    });
  }

  async #publish(authority: PersonalHostRuntimeRecord): Promise<void> {
    await this.#assertCurrentAuthority(authority);
    await this.#projection.publish(
      PersonalHostConnectProjectionSchema.parse({
        accessRoute: null,
        authority,
        state: "disabled",
      }),
    );
    await this.#assertCurrentAuthority(authority);
  }

  async #requireCurrentRuntime(): Promise<PersonalHostRuntimeRecord> {
    const runtime = await this.#runtime.current();
    if (!runtime) {
      throw authorityFence("A ready Desktop-owned Personal Host is required for Connect teardown.");
    }
    const parsed = PersonalHostRuntimeRecordSchema.parse(runtime);
    if (parsed.discovery.deploymentId !== this.#deploymentId) {
      throw authorityFence("The Personal Host runtime belongs to another Deployment.");
    }
    return parsed;
  }

  async #assertCurrentAuthority(
    expected: PersonalHostRuntimeRecord,
  ): Promise<PersonalHostRuntimeRecord> {
    const current = await this.#requireCurrentRuntime();
    try {
      assertSamePersonalHostAuthority(expected, current);
    } catch (error) {
      throw authorityFence("The Personal Host authority changed during Connect teardown.", error);
    }
    return current;
  }

  #assertStoredAuthority(
    state: DesktopConnectCredentialState,
    runtime: PersonalHostRuntimeRecord,
  ): void {
    try {
      assertSamePersonalHostAuthority(state.authority, runtime);
    } catch (error) {
      throw authorityFence(
        "Stored Connect credentials belong to an earlier Personal Host authority.",
        error,
      );
    }
  }
}

const defaultRetryBackoffMs = [2_000, 5_000, 15_000, 30_000, 60_000] as const;
const defaultRepairCooldownMs = 15_000;
const maxSelfHealRepairCooldownMs = 15 * 60_000;

/**
 * Durable intent and retry coordinator between one Desktop-owned Host, the
 * Account Connect API, protected credential storage, and cloudflared.
 */
export class PersonalHostConnectOrchestrator {
  readonly #beforeStart: () => Promise<void>;
  readonly #controlPlane: Pick<PersonalHostConnectControlPlane, "provision" | "rotate">;
  readonly #deploymentId: DeploymentId;
  readonly #livenessIntervalMs: number;
  readonly #newOperationId: () => ConnectOperationId;
  readonly #now: () => Date;
  readonly #onConnectorReachChange: ((healthy: boolean) => void) | undefined;
  readonly #projection: PersonalHostConnectProjectionSink;
  readonly #repairCooldownMs: number;
  readonly #retryBackoffMs: readonly number[];
  readonly #jitter: (delayMs: number) => number;
  readonly #runtime: PersonalHostRuntimeSource;
  readonly #routes: PersonalHostConnectRouteSource;
  readonly #store: ConnectStore;
  readonly #supervisor: PersonalHostConnectorSupervisor;
  readonly #teardown: PersonalHostConnectTeardownCoordinator;
  #stopping = false;
  #quiesced = false;
  #generationEpoch = 0;
  #inEnsureConnector = false;
  #activeConfiguration: string | null = null;
  #activeIdentity: string | null = null;
  #lastPublishedAuthority: PersonalHostRuntimeRecord | null = null;
  #lastPublishedRoute: PersonalHostConnectProjection["accessRoute"] = null;
  /** The ready report the Home last accepted. Every offline or lost report starts a new holder, so
   * a ready report that began before it and finishes after it is not taken for the latest. */
  #lastReady: {
    accepted?: {
      /** When it was sent, since the Account may have counted from then on: the answer can be handled
       * much later. By the clock that only goes forward; the computer's own can be set back. */
      readonly sentAtMs: number;
      readonly route: PersonalHostConnectProjection["accessRoute"];
    };
  } = {};
  #lastRepairAtMs = Number.NEGATIVE_INFINITY;
  #consecutiveSelfHealRepairs = 0;
  #failureCount = 0;
  #reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  #transitionPublishTail: Promise<void> = Promise.resolve();
  readonly #mutations = new MutationQueue();
  #status: PersonalHostConnectStatus;

  constructor(options: {
    /** Waited for whenever a connector is about to start; none starts when it rejects. */
    readonly beforeStart?: () => Promise<void>;
    readonly controlPlane: Pick<PersonalHostConnectControlPlane, "provision" | "rotate">;
    readonly deploymentId: DeploymentId | string;
    readonly jitter?: (delayMs: number) => number;
    readonly livenessIntervalMs?: number;
    readonly newOperationId?: () => ConnectOperationId;
    readonly now?: () => Date;
    readonly onConnectorReachChange?: (healthy: boolean) => void;
    readonly projection: PersonalHostConnectProjectionSink;
    readonly repairCooldownMs?: number;
    readonly retryBackoffMs?: readonly number[];
    readonly runtime: PersonalHostRuntimeSource;
    readonly routes: PersonalHostConnectRouteSource;
    readonly store: ConnectStore;
    readonly supervisor: PersonalHostConnectorSupervisor;
    readonly teardown: PersonalHostConnectTeardownCoordinator;
  }) {
    this.#beforeStart = options.beforeStart ?? (async () => undefined);
    this.#controlPlane = options.controlPlane;
    this.#deploymentId = DeploymentIdSchema.parse(options.deploymentId);
    this.#livenessIntervalMs =
      options.livenessIntervalMs ?? connectLivenessRefreshIntervalMilliseconds;
    this.#newOperationId =
      options.newOperationId ?? (() => ConnectOperationIdSchema.parse(`cop_${randomUUID()}`));
    this.#now = options.now ?? (() => new Date());
    this.#onConnectorReachChange = options.onConnectorReachChange;
    this.#projection = options.projection;
    this.#repairCooldownMs = options.repairCooldownMs ?? defaultRepairCooldownMs;
    this.#retryBackoffMs =
      options.retryBackoffMs && options.retryBackoffMs.length > 0
        ? options.retryBackoffMs
        : defaultRetryBackoffMs;
    this.#jitter =
      options.jitter ?? ((delayMs) => Math.round(delayMs * (0.85 + Math.random() * 0.3)));
    this.#runtime = options.runtime;
    this.#routes = options.routes;
    this.#store = options.store;
    this.#supervisor = options.supervisor;
    this.#teardown = options.teardown;
    this.#status = {
      deploymentId: this.#deploymentId,
      detail: null,
      generation: null,
      state: "stopped",
    };
  }

  get status(): PersonalHostConnectStatus {
    return this.#status;
  }

  get connectorState(): CloudflaredConnectorState {
    return this.#supervisor.status.state;
  }

  get isHealthy(): boolean {
    return this.#supervisor.status.state === "healthy";
  }

  reconcile(): Promise<PersonalHostConnectStatus> {
    this.#quiesced = false;
    return this.#execute(async () => {
      const runtime = await this.#runtime.current();
      if (!runtime) {
        await this.#stopConnector();
        this.#scheduleReconcile("retry");
        return this.#setStatus("unavailable", null, "No Desktop-owned Personal Host is running.");
      }
      const authority = this.#parseRuntime(runtime);
      let state = await this.#store.load(this.#deploymentId);
      if (!state) {
        this.#stopReconcileTimer();
        this.#failureCount = 0;
        this.#clearPublishedRoute();
        await this.#stopConnector();
        return this.#setStatus("disabled", null, null);
      }
      this.#assertStoredAuthority(state, authority);
      state = (await this.#store.load(this.#deploymentId, authority)) ?? state;
      return this.#reconcileState(state);
    });
  }

  /** Clears retry backoff and triggers an immediate reconciliation pass (e.g., on wake or online). */
  nudge(): Promise<PersonalHostConnectStatus> {
    if (this.#stopping) return Promise.resolve(this.#status);
    this.#quiesced = false;
    this.#failureCount = 0;
    this.#stopReconcileTimer();
    return this.reconcile();
  }

  /** Re-provisions an already-enabled Connect route (e.g., after tunnel rejection or user Try again). */
  repair(operationId?: ConnectOperationId): Promise<PersonalHostConnectStatus> {
    this.#quiesced = false;
    this.#consecutiveSelfHealRepairs = 0;
    return this.#repairInternal(operationId);
  }

  #repairInternal(
    operationId?: ConnectOperationId,
    requiredEpoch?: number,
  ): Promise<PersonalHostConnectStatus> {
    return this.#execute(async () => {
      if (
        requiredEpoch !== undefined &&
        (this.#quiesced || requiredEpoch !== this.#generationEpoch)
      )
        return this.#status;
      const authority = await this.#requireCurrentRuntime();
      const current = await this.#store.load(this.#deploymentId, authority);
      if (!current || current.desiredState === "disabled") {
        this.#stopReconcileTimer();
        this.#clearPublishedRoute();
        await this.#stopConnector();
        return this.#setStatus("disabled", null, null);
      }
      if (current.desiredState === "rotating" && current.pendingOperation?.kind === "rotate") {
        return this.#reconcileState(current);
      }
      const nextOperationId =
        operationId ??
        (current.pendingOperation?.kind === "repair" ||
        current.pendingOperation?.kind === "provision"
          ? current.pendingOperation.operationId
          : this.#newOperationId());
      const state = await this.#store.save(this.#deploymentId, {
        ...current,
        desiredState: "enabled",
        pendingOperation: { kind: "repair", operationId: nextOperationId },
      });
      return this.#reconcileState(state);
    });
  }

  /** Receives live transitions from `CloudflaredConnectorSupervisor` to keep reach honest and self-heal rejections. */
  onConnectorStatus(connectorStatus: CloudflaredConnectorStatus): void {
    if (
      this.#stopping ||
      this.#quiesced ||
      this.#inEnsureConnector ||
      connectorStatus.state === "stopping"
    )
      return;
    const epoch = this.#generationEpoch;
    const healthy = connectorStatus.state === "healthy";
    if (healthy) this.#consecutiveSelfHealRepairs = 0;
    this.#onConnectorReachChange?.(healthy);
    const authority = this.#lastPublishedAuthority;
    const route = this.#lastPublishedRoute;
    if (authority && route) {
      const projectionState = healthy ? "ready" : "offline";
      const connector = {
        observedAt: this.#now().toISOString(),
        state: connectorStatus.state,
      } as const;
      this.#transitionPublishTail = this.#transitionPublishTail
        .then(async () => {
          if (this.#stopping || this.#quiesced || this.#generationEpoch !== epoch) return;
          // The connector says "healthy" after every local check; the Home needs it once a minute.
          // Decided here, after the reports queued before it, so none of them can be missed. Each
          // reconciliation brings its own route object: the same one also means the same authority.
          const { accepted } = this.#lastReady;
          if (
            healthy &&
            accepted?.route === route &&
            performance.now() - accepted.sentAtMs < this.#livenessIntervalMs
          )
            return;
          await this.#publish(authority, projectionState, route, connector);
        })
        .catch(() => undefined);
    }
    if (connectorStatus.state === "rejected") {
      const nowMs = this.#now().getTime();
      if (nowMs - this.#lastRepairAtMs >= this.#nextSelfHealCooldownMs()) {
        this.#lastRepairAtMs = nowMs;
        this.#consecutiveSelfHealRepairs += 1;
        void this.#repairInternal(undefined, epoch).catch(() => undefined);
      } else {
        this.#scheduleReconcile("retry");
      }
    }
  }

  enable(): Promise<PersonalHostConnectStatus> {
    this.#quiesced = false;
    this.#consecutiveSelfHealRepairs = 0;
    return this.#execute(async () => {
      let authority = await this.#requireCurrentRuntime();
      let state = await this.#store.load(this.#deploymentId);
      if (state) {
        this.#assertStoredAuthority(state, authority);
        state = (await this.#store.load(this.#deploymentId, authority)) ?? state;
        if (state.desiredState === "disabled") {
          // A new enable cannot supersede durable authority-reducing work.
          // Drain the exact revoke before recording a fresh provision intent.
          await this.#reconcileState(state);
          authority = await this.#requireCurrentRuntime();
          state = null;
        }
      }
      if (!state) {
        state = await this.#store.save(this.#deploymentId, {
          authority,
          credential: null,
          desiredState: "enabled",
          pendingOperation: { kind: "provision", operationId: this.#newOperationId() },
          schemaVersion: 2,
        });
      }
      return this.#reconcileState(state);
    });
  }

  rotate(operationId: ConnectOperationId): Promise<PersonalHostConnectStatus> {
    return this.#execute(async () => {
      const authority = await this.#requireCurrentRuntime();
      const current = await this.#store.load(this.#deploymentId, authority);
      if (
        current?.pendingOperation?.kind === "rotate" &&
        current.pendingOperation.operationId === operationId
      )
        return this.#reconcileState(current);
      if (!current?.credential || current.desiredState !== "enabled" || current.pendingOperation)
        throw new Error("Enable Connect before rotating its credential.");
      const state = await this.#store.save(this.#deploymentId, {
        ...current,
        desiredState: "rotating",
        pendingOperation: { kind: "rotate", operationId },
      });
      return this.#reconcileState(state);
    });
  }

  /** Stop the local process without changing durable enabled intent. */
  async shutdown(signal?: AbortSignal): Promise<PersonalHostConnectStatus> {
    this.#stopping = true;
    this.#stopReconcileTimer();
    this.#clearPublishedRoute();
    // Quitting preserves enabled intent. It must never configure a route or
    // require a ready Host/Account merely to stop a local connector. Account
    // liveness expires normally when the Host stops refreshing it.
    await this.#supervisor.stop(signal);
    this.#activeConfiguration = null;
    this.#activeIdentity = null;
    return this.#setStatus("stopped", null, null);
  }

  /** Serializes behind any active reconciliation and permanently disarms its
   * liveness timer and background self-heal before an external owner starts authority reduction. */
  quiesce(): Promise<PersonalHostConnectStatus> {
    this.#quiesced = true;
    this.#generationEpoch += 1;
    this.#stopReconcileTimer();
    return this.#execute(async () => {
      this.#stopReconcileTimer();
      this.#clearPublishedRoute();
      await this.#stopConnector();
      return this.#setStatus("stopped", null, null);
    });
  }

  #execute(
    operation: () => Promise<PersonalHostConnectStatus>,
  ): Promise<PersonalHostConnectStatus> {
    const run = async () => {
      if (this.#stopping) return this.#status;
      this.#setStatus("reconciling", this.#status.generation, null);
      try {
        return await operation();
      } catch (error) {
        const fenced = isAuthorityFence(error);
        if (fenced || this.#quiesced) {
          this.#stopReconcileTimer();
        } else if (!this.#stopping) {
          this.#scheduleReconcile("retry");
        }
        this.#setStatus(
          fenced ? "fenced" : "error",
          this.#status.generation,
          publicConnectError(error),
        );
        throw error;
      }
    };
    return this.#mutations.run(run);
  }

  async #reconcileState(input: DesktopConnectCredentialState): Promise<PersonalHostConnectStatus> {
    if (input.desiredState === "disabled") this.#stopReconcileTimer();
    if (input.desiredState === "disabled" || input.pendingOperation?.kind === "revoke") {
      await this.#routes.disableConnect();
      await this.#teardown.disable(input.authority);
      this.#clearPublishedRoute();
      this.#activeConfiguration = null;
      this.#activeIdentity = null;
      this.#failureCount = 0;
      this.#consecutiveSelfHealRepairs = 0;
      return this.#setStatus("disabled", null, null);
    }
    const state = await this.#reconcileStateRecord(input);
    if (this.#stopping) return this.#status;
    if (!state) {
      this.#stopReconcileTimer();
      this.#clearPublishedRoute();
      return this.#setStatus("disabled", null, null);
    }
    if (state.desiredState === "disabled") {
      this.#stopReconcileTimer();
      this.#clearPublishedRoute();
      return this.#setStatus("disabled", null, null);
    }
    if (!state.credential) {
      throw new Error("Opensteer Connect has no usable connector credential.");
    }
    try {
      await this.#ensureConnector(state);
    } catch (error) {
      if (this.#lastPublishedAuthority && this.#lastPublishedRoute) {
        const connector = {
          observedAt: this.#now().toISOString(),
          state: this.#supervisor.status.state,
        } as const;
        await this.#publish(
          this.#lastPublishedAuthority,
          "offline",
          this.#lastPublishedRoute,
          connector,
        ).catch(() => undefined);
      }
      this.#onConnectorReachChange?.(false);
      // If the tunnel credential was rejected during startup (e.g., deleted while app was closed),
      // onConnectorStatus was suppressed by #inEnsureConnector: trigger one repair pass right here.
      if (
        this.#supervisor.status.state === "rejected" &&
        !this.#stopping &&
        !this.#quiesced &&
        input.pendingOperation?.kind !== "repair"
      ) {
        const nowMs = this.#now().getTime();
        if (nowMs - this.#lastRepairAtMs >= this.#nextSelfHealCooldownMs()) {
          this.#lastRepairAtMs = nowMs;
          this.#consecutiveSelfHealRepairs += 1;
          const repairState = await this.#store.save(this.#deploymentId, {
            ...state,
            desiredState: "enabled",
            pendingOperation: { kind: "repair", operationId: this.#newOperationId() },
          });
          return this.#reconcileState(repairState);
        }
      }
      throw error;
    }
    if (this.#stopping) return this.#status;
    const route = await this.#routes.configureConnect(state.credential.routeOrigin);
    const connectorState = this.#supervisor.status.state;
    const healthy = connectorState === "healthy";
    const projectionState = healthy ? "ready" : "offline";
    await this.#publish(state.authority, projectionState, route, {
      observedAt: this.#now().toISOString(),
      state: connectorState,
    });
    this.#lastPublishedAuthority = state.authority;
    this.#lastPublishedRoute = route;
    this.#onConnectorReachChange?.(healthy);
    if (healthy) {
      this.#failureCount = 0;
      this.#consecutiveSelfHealRepairs = 0;
      this.#scheduleReconcile("liveness");
    } else {
      this.#scheduleReconcile("retry");
    }
    return this.#setStatus("enabled", state.credential.connectorCredentialGeneration, null);
  }

  #scheduleReconcile(mode: "liveness" | "retry"): void {
    if (this.#stopping || this.#quiesced) return;
    this.#stopReconcileTimer();
    const epoch = this.#generationEpoch;
    const delayMs =
      mode === "liveness"
        ? this.#livenessIntervalMs
        : this.#jitter(
            this.#retryBackoffMs[Math.min(this.#failureCount, this.#retryBackoffMs.length - 1)]!,
          );
    if (mode === "retry") this.#failureCount += 1;
    this.#reconcileTimer = setTimeout(() => {
      this.#reconcileTimer = null;
      if (this.#stopping || this.#quiesced || this.#generationEpoch !== epoch) return;
      void this.reconcile().catch(() => undefined);
    }, delayMs);
    this.#reconcileTimer.unref?.();
  }

  #stopReconcileTimer(): void {
    if (this.#reconcileTimer === null) return;
    clearTimeout(this.#reconcileTimer);
    this.#reconcileTimer = null;
  }

  #clearPublishedRoute(): void {
    this.#lastPublishedAuthority = null;
    this.#lastPublishedRoute = null;
  }

  #nextSelfHealCooldownMs(): number {
    return Math.min(
      this.#repairCooldownMs * 2 ** Math.min(this.#consecutiveSelfHealRepairs, 10),
      maxSelfHealRepairCooldownMs,
    );
  }

  async #reconcileStateRecord(
    input: DesktopConnectCredentialState,
  ): Promise<DesktopConnectCredentialState | null> {
    const operation = input.pendingOperation;
    if (!operation) return input;
    const authority = await this.#assertCurrentAuthority(input.authority);
    const discovery = authority.discovery;
    if (operation.kind === "provision" || operation.kind === "repair") {
      const credential = await this.#controlPlane.provision(this.#deploymentId, {
        hostInstanceId: discovery.hostInstanceId,
        localOrigin: authority.localOrigin,
        operationId: operation.operationId,
      });
      await this.#assertCurrentAuthority(authority);
      this.#assertCredential(credential, authority);
      return this.#store.save(this.#deploymentId, {
        ...input,
        credential,
        desiredState: "enabled",
        pendingOperation: null,
      });
    }
    if (operation.kind === "rotate") {
      const credential = await this.#controlPlane.rotate(this.#deploymentId, {
        hostInstanceId: discovery.hostInstanceId,
        operationId: operation.operationId,
      });
      await this.#assertCurrentAuthority(authority);
      this.#assertCredential(credential, authority);
      return this.#store.save(this.#deploymentId, {
        ...input,
        credential,
        desiredState: "enabled",
        pendingOperation: null,
      });
    }

    throw new Error("Connect revoke intent must be reconciled by the teardown coordinator.");
  }

  async #ensureConnector(state: DesktopConnectCredentialState): Promise<void> {
    const credential = state.credential;
    if (!credential) throw new Error("Opensteer Connect has no connector credential.");
    await this.#assertCurrentAuthority(state.authority);
    if (this.#stopping) return;
    const configuration: CloudflaredConnectorConfiguration = {
      discovery: state.authority.discovery,
      generation: credential.connectorCredentialGeneration,
      hostKeyFingerprint: credential.hostKeyFingerprint,
      localOrigin: state.authority.localOrigin,
      schemaVersion: 1,
      tunnelToken: credential.tunnelToken,
    };
    const identity = connectorIdentity(configuration);
    const exact = `${identity}:${configuration.generation}`;
    const supervisorState = this.#supervisor.status.state;
    if (
      this.#activeConfiguration === exact &&
      supervisorState !== "fenced" &&
      supervisorState !== "stopped" &&
      supervisorState !== "stopping" &&
      supervisorState !== "rejected"
    ) {
      return;
    }
    this.#inEnsureConnector = true;
    try {
      if (
        this.#activeIdentity === identity &&
        this.#activeConfiguration !== null &&
        supervisorState !== "fenced" &&
        supervisorState !== "stopped" &&
        supervisorState !== "stopping" &&
        supervisorState !== "rejected"
      ) {
        await this.#supervisor.rotateToken(configuration);
      } else {
        await this.#stopConnector();
        await this.#beforeStart();
        if (this.#stopping) return;
        await this.#supervisor.start(configuration);
      }
      this.#activeIdentity = identity;
      this.#activeConfiguration = exact;
    } finally {
      this.#inEnsureConnector = false;
    }
  }

  async #stopConnector(): Promise<void> {
    await this.#supervisor.stop();
    this.#activeConfiguration = null;
    this.#activeIdentity = null;
  }

  async #publish(
    authority: PersonalHostRuntimeRecord,
    state: "disabled" | "offline" | "ready",
    accessRoute: PersonalHostConnectProjection["accessRoute"],
    connector?: PersonalHostConnectProjection["connector"],
  ): Promise<void> {
    if (state !== "ready") this.#lastReady = {};
    const lastReady = this.#lastReady;
    try {
      await this.#assertCurrentAuthority(authority);
      const sentAtMs = performance.now();
      await this.#projection.publish(
        PersonalHostConnectProjectionSchema.parse({
          accessRoute,
          authority,
          ...(connector ? { connector } : {}),
          state,
        }),
      );
      await this.#assertCurrentAuthority(authority);
      if (state === "ready") lastReady.accepted = { route: accessRoute, sentAtMs };
      else this.#lastReady = {};
    } catch (error) {
      this.#lastReady = {};
      throw error;
    }
  }

  async #requireCurrentRuntime(): Promise<PersonalHostRuntimeRecord> {
    const runtime = await this.#runtime.current();
    if (!runtime) {
      throw authorityFence("A ready Desktop-owned Personal Host is required for Connect.");
    }
    return this.#parseRuntime(runtime);
  }

  #parseRuntime(input: PersonalHostRuntimeRecord): PersonalHostRuntimeRecord {
    const runtime = PersonalHostRuntimeRecordSchema.parse(input);
    if (runtime.discovery.deploymentId !== this.#deploymentId) {
      throw authorityFence("The Personal Host runtime belongs to another Deployment.");
    }
    return runtime;
  }

  async #assertCurrentAuthority(
    expected: PersonalHostRuntimeRecord,
  ): Promise<PersonalHostRuntimeRecord> {
    const current = await this.#requireCurrentRuntime();
    try {
      assertSamePersonalHostAuthority(expected, current);
    } catch (error) {
      throw authorityFence(
        "The Personal Host authority changed during Connect reconciliation.",
        error,
      );
    }
    return current;
  }

  #assertStoredAuthority(
    state: DesktopConnectCredentialState,
    runtime: PersonalHostRuntimeRecord,
  ): void {
    try {
      assertSamePersonalHostAuthority(state.authority, runtime);
    } catch (error) {
      throw authorityFence(
        "Stored Connect credentials belong to an earlier Personal Host authority.",
        error,
      );
    }
  }

  #assertCredential(input: ConnectCredentialResponse, authority: PersonalHostRuntimeRecord): void {
    const credential = ConnectCredentialResponseSchema.parse(input);
    const discovery = authority.discovery;
    if (
      credential.canonicalOrigin !== discovery.canonicalOrigin ||
      credential.deploymentId !== discovery.deploymentId ||
      credential.hostInstanceId !== discovery.hostInstanceId ||
      credential.hostKeyFingerprint !==
        hostKeyFingerprint(authority.discoveryEnvelope.publicKey.spki)
    ) {
      throw authorityFence("The Account returned a credential for another Host authority.");
    }
  }

  #setStatus(
    state: PersonalHostConnectState,
    generation: number | null,
    detail: string | null,
  ): PersonalHostConnectStatus {
    this.#status = { deploymentId: this.#deploymentId, detail, generation, state };
    return this.#status;
  }
}

function connectorIdentity(configuration: CloudflaredConnectorConfiguration): string {
  const discovery = configuration.discovery;
  return [
    discovery.deploymentId,
    discovery.hostInstanceId,
    configuration.hostKeyFingerprint,
    discovery.canonicalOrigin,
    configuration.localOrigin,
  ].join("|");
}

function authorityFence(message: string, cause?: unknown): Error {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), {
    code: "personal_host_authority_fenced",
  });
}

function isAuthorityFence(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "personal_host_authority_fenced"
  );
}

function publicConnectError(error: unknown): string {
  const message = error instanceof Error ? error.message : "Opensteer Connect failed.";
  return redactNetworkCredentials(message, networkCredentialSecrets(process.env))
    .replace(/Bearer\s+[^\s]+/giu, "Bearer [redacted]")
    .replace(/((?:tunnel[_ -]?token|token)\s*[:=]\s*)[^\s,}]+/giu, "$1[redacted]")
    .slice(0, 2_000);
}
