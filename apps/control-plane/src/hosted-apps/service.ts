import type { AppId } from "@opensteer/core";
import {
  hostedAppMaxArchiveBytes,
  normalizePortableStartCommand,
  type ControlPlaneAccountId,
  type DeployHostedAppMetadata,
  type GrantHostedAppAccessRequest,
  type HostedAppAccessSummary,
  type HostedAppCapabilitiesResponse,
  type HostedAppLogsResponse,
  type HostedAppSummary,
} from "@opensteer/control-plane-protocol";
import type { HostAuthority } from "../database/store.js";
import { ControlPlaneError } from "../server/errors.js";
import type { HostedAppBuilder } from "./builder.js";
import { HostedAppDeployError, type HostedAppRuntime } from "./fly-runtime.js";
import type { HostedAppsGateway } from "./gateway.js";
import {
  operationLeaseTtlMs,
  type HostedAppSecretMaterial,
  type HostedAppsStore,
} from "./store.js";
import type { HostedAppCloudStage } from "./tables.js";

/** Renews a deploy's lease well inside its lifetime, so only a dead replica lets it lapse. */
const leaseHeartbeatMs = Math.floor(operationLeaseTtlMs / 4);
/** How much of the app's own output a failure keeps, to say why it did not answer. */
const failureLogTailBytes = 1_500;
const shutdownDrainTimeoutMs = 20_000;

class OperationLeaseLostError extends Error {
  constructor() {
    super("Hosted app deploy lease was lost");
    this.name = "OperationLeaseLostError";
  }
}

export interface HostedAppsServiceDependencies {
  readonly store: HostedAppsStore;
  readonly builder: HostedAppBuilder;
  readonly runtime: HostedAppRuntime;
  readonly gateway?: HostedAppsGateway;
}

/**
 * Coordinates cloud builds (Railpack/Dockerfile), Fly.io Firecracker runtime
 * lifecycle, encrypted secrets, share-link access control, and active gateway
 * connection teardown across replicas via PostgreSQL-backed operation leases.
 *
 * A deploy is an operation the cloud owns, not a request anyone waits on: `deploy` answers once
 * the archive is accepted, and the build, start and check run on here, each stage written to the
 * app's record for the Host to follow.
 */
export class HostedAppsService {
  readonly #store: HostedAppsStore;
  readonly #builder: HostedAppBuilder;
  readonly #runtime: HostedAppRuntime;
  readonly #gateway: HostedAppsGateway | undefined;
  readonly #running = new Set<Promise<void>>();
  readonly #closing = new AbortController();

  constructor(dependencies: HostedAppsServiceDependencies) {
    this.#store = dependencies.store;
    this.#builder = dependencies.builder;
    this.#runtime = dependencies.runtime;
    this.#gateway = dependencies.gateway;
  }

  capabilities(): HostedAppCapabilitiesResponse {
    return {
      enabled: true,
      hostedAppsDomain: this.#store.hostedAppsDomain,
      maxAppsPerAccount: this.#store.maxAppsPerAccount,
      maxArchiveBytes: hostedAppMaxArchiveBytes,
    };
  }

  async list(authority: HostAuthority): Promise<HostedAppSummary[]> {
    return this.#store.listByDeployment(authority.deploymentId);
  }

  async get(authority: HostAuthority, appId: AppId): Promise<HostedAppSummary> {
    const summary = await this.#store.getSummary(authority.deploymentId, appId);
    if (!summary) {
      throw new ControlPlaneError("not_found", "Hosted app was not found");
    }
    return summary;
  }

  /** The app's cloud record, created with nothing live when it has none. */
  async register(authority: HostAuthority, appId: AppId, name: string): Promise<HostedAppSummary> {
    return this.#store.register({ deploymentId: authority.deploymentId, appId, name });
  }

  /** Starts a deploy and answers with the record it is running on; the deploy carries on here. */
  async deploy(
    authority: HostAuthority,
    metadata: DeployHostedAppMetadata,
    archive: Uint8Array,
  ): Promise<HostedAppSummary> {
    if (this.#closing.signal.aborted) {
      throw new ControlPlaneError("conflict", "Service is shutting down");
    }
    const material = await this.#store.beginDeploy({
      deploymentId: authority.deploymentId,
      appId: metadata.appId,
      ...(metadata.expectedHostedAppId
        ? { expectedHostedAppId: metadata.expectedHostedAppId }
        : {}),
      name: metadata.name,
      sourceVersion: metadata.sourceVersion,
      ...(metadata.persistentData !== undefined ? { persistentData: metadata.persistentData } : {}),
      ...(metadata.env !== undefined ? { env: metadata.env } : {}),
    });
    const summary = await this.#store.getSummaryById(material.row.id);
    const run = this.#runDeploy(material, metadata, archive);
    this.#running.add(run);
    void run.finally(() => this.#running.delete(run));
    return summary;
  }

  /** Settles once every deploy this replica started has finished. */
  async idle(): Promise<void> {
    while (this.#running.size > 0) await Promise.allSettled(this.#running);
  }

  /** Aborts in-flight deploys on replica shutdown and waits briefly before DB teardown. */
  async close(timeoutMs = shutdownDrainTimeoutMs): Promise<void> {
    this.#closing.abort();
    if (this.#running.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.idle(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async #runDeploy(
    material: HostedAppSecretMaterial,
    metadata: DeployHostedAppMetadata,
    archive: Uint8Array,
  ): Promise<void> {
    const { row, leaseId } = material;
    const deployAbort = new AbortController();
    const onClosing = () => deployAbort.abort(this.#closing.signal.reason);
    if (this.#closing.signal.aborted) {
      deployAbort.abort(this.#closing.signal.reason);
    } else {
      this.#closing.signal.addEventListener("abort", onClosing, { once: true });
    }
    const heartbeat = setInterval(() => {
      void this.#store
        .renewOperationLease(row.id, leaseId)
        .then((held) => {
          if (!held) deployAbort.abort(new OperationLeaseLostError());
        })
        .catch(() => undefined);
    }, leaseHeartbeatMs);
    heartbeat.unref();
    let stage: HostedAppCloudStage = "building";
    let resources = {
      runtimeAppName: row.runtimeAppName ?? `os-app-${row.appKey}`,
      runtimeMachineId: row.runtimeMachineId,
    };
    const assertHeld = (held: boolean) => {
      if (!held) throw new OperationLeaseLostError();
    };
    try {
      deployAbort.signal.throwIfAborted();
      if (this.#runtime.ensureApp) {
        await this.#runtime.ensureApp(resources.runtimeAppName);
        if (!row.runtimeAppName) {
          assertHeld(
            await this.#store.recordRuntimeResources(row.id, leaseId, {
              runtimeAppName: resources.runtimeAppName,
            }),
          );
        }
      }

      // The live image already holds this source: a change of environment or data needs no build.
      const startCommand = normalizePortableStartCommand(metadata.startCommand);
      const built =
        row.imageRef &&
        row.sourceSha256 === metadata.sourceSha256 &&
        row.startCommand === startCommand
          ? { imageRef: row.imageRef, startCommand }
          : await this.#builder.build({
              hostedAppId: row.id,
              appKey: row.appKey,
              sourceSha256: metadata.sourceSha256,
              archive,
              startCommand: metadata.startCommand,
              signal: deployAbort.signal,
            });

      stage = "starting";
      assertHeld(await this.#store.setOperationStage(row.id, leaseId, stage));
      deployAbort.signal.throwIfAborted();
      const runtimeDeployment = await this.#runtime.deploy({
        hostedAppId: row.id,
        appKey: row.appKey,
        imageRef: built.imageRef,
        startCommand: built.startCommand,
        edgeSecret: material.edgeSecret,
        env: material.env,
        persistentData: material.persistentData,
        existingRuntimeAppName: this.#runtime.ensureApp
          ? resources.runtimeAppName
          : row.runtimeAppName,
        existingMachineId: row.runtimeMachineId,
        existingVolumeId: row.runtimeVolumeId,
        rollback: row.imageRef
          ? {
              imageRef: row.imageRef,
              env: material.liveEnv,
              persistentData: row.persistentData,
            }
          : null,
        signal: deployAbort.signal,
        onResourcesProvisioned: async (provisioned) => {
          resources = {
            runtimeAppName: provisioned.runtimeAppName,
            runtimeMachineId: provisioned.runtimeMachineId ?? resources.runtimeMachineId,
          };
          assertHeld(await this.#store.recordRuntimeResources(row.id, leaseId, provisioned));
        },
        onStage: async (next) => {
          stage = next;
          assertHeld(await this.#store.setOperationStage(row.id, leaseId, next));
        },
      });

      await this.#store.markLive(row.id, leaseId, {
        sourceVersion: metadata.sourceVersion,
        sourceSha256: metadata.sourceSha256,
        startCommand: built.startCommand,
        persistentData: material.persistentData,
        env: material.env,
        imageRef: built.imageRef,
        runtimeAppName: runtimeDeployment.runtimeAppName,
        runtimeMachineId: runtimeDeployment.runtimeMachineId,
        runtimeVolumeId: runtimeDeployment.runtimeVolumeId,
        runtimeUpstreamUrl: runtimeDeployment.upstreamUrl,
      });
    } catch (error) {
      const leaseLost =
        error instanceof OperationLeaseLostError ||
        deployAbort.signal.reason instanceof OperationLeaseLostError;
      const liveLost = error instanceof HostedAppDeployError && error.liveLost;
      if (leaseLost || (this.#closing.signal.aborted && !liveLost)) {
        return;
      }
      const failedStage = error instanceof HostedAppDeployError ? error.stage : stage;
      let message = error instanceof Error ? error.message : String(error);
      if (
        failedStage !== "building" &&
        resources.runtimeMachineId &&
        !this.#closing.signal.aborted
      ) {
        const output = await this.#runtime
          .getLogs({
            runtimeAppName: resources.runtimeAppName,
            runtimeMachineId: resources.runtimeMachineId,
          })
          .catch(() => null);
        if (output?.logs) message = `${message}\n\n${output.logs.slice(-failureLogTailBytes)}`;
      }
      await this.#store
        .markFailed(row.id, leaseId, {
          stage: failedStage,
          message,
          liveLost,
        })
        .catch(() => undefined);
    } finally {
      clearInterval(heartbeat);
      this.#closing.signal.removeEventListener("abort", onClosing);
    }
  }

  async remove(authority: HostAuthority, appId: AppId): Promise<void> {
    const leased = await this.#store.acquireOperationLease(authority.deploymentId, appId);
    if (!leased) return;
    const { row, leaseId } = leased;
    try {
      // Fail closed immediately: revoke all share links and drop active streams before VM teardown.
      await this.#store.revokeAllAccessForHostedApp(row.id);
      this.#gateway?.disconnectAccess(row.id);
      if (row.runtimeAppName) {
        await this.#runtime.destroy({
          runtimeAppName: row.runtimeAppName,
          runtimeMachineId: row.runtimeMachineId,
          runtimeVolumeId: row.runtimeVolumeId,
        });
      }
      await this.#store.deleteRow(row.id, leaseId);
    } catch (error) {
      await this.#store.releaseOperationLease(row.id, leaseId).catch(() => undefined);
      throw error;
    }
  }

  /** The last failure, said first, then what the machine printed. */
  async logs(authority: HostAuthority, appId: AppId): Promise<HostedAppLogsResponse> {
    const row = await this.#store.getRow(authority.deploymentId, appId);
    if (!row) {
      throw new ControlPlaneError("not_found", "Hosted app was not found");
    }
    const sections: string[] = [];
    if (row.failureStage && row.lastError) {
      sections.push(`--- Last deploy failed while ${row.failureStage} ---\n${row.lastError}`);
    }
    let truncated = false;
    if (row.runtimeAppName && row.runtimeMachineId) {
      const fetched = await this.#runtime.getLogs({
        runtimeAppName: row.runtimeAppName,
        runtimeMachineId: row.runtimeMachineId,
      });
      if (fetched.logs) sections.push(fetched.logs);
      truncated = fetched.truncated;
    }
    const logs = sections.join("\n\n");
    return {
      hostedAppId: row.id,
      appId: row.appId,
      logs: logs.length > 128 * 1_024 ? logs.slice(-128 * 1_024) : logs,
      truncated: truncated || logs.length > 128 * 1_024,
    };
  }

  async grantAccess(
    authority: HostAuthority,
    appId: AppId,
    input: GrantHostedAppAccessRequest,
  ): Promise<HostedAppAccessSummary> {
    return this.#store.grantAccess(authority.deploymentId, appId, {
      accessId: input.accessId,
      expiresAt: input.expiresAt ?? null,
    });
  }

  async revokeAccess(authority: HostAuthority, appId: AppId, accessId?: string): Promise<number> {
    const result = await this.#store.revokeAccess(authority.deploymentId, appId, accessId);
    if (result.hostedAppId) {
      this.#gateway?.disconnectAccess(result.hostedAppId, accessId);
    }
    return result.revoked;
  }

  /**
   * Tears down every hosted app VM owned by an account being deleted. Revokes all
   * share links fail-closed before destroying VMs, and stops account deletion if
   * any cloud runtime fails to destroy so no VM/volume is silently orphaned.
   */
  async destroyAllForAccount(ownerAccountId: ControlPlaneAccountId): Promise<void> {
    const rows = await this.#store.listByOwner(ownerAccountId);
    const failures: string[] = [];
    for (const candidate of rows) {
      await this.#store.revokeAllAccessForHostedApp(candidate.id).catch(() => undefined);
      this.#gateway?.disconnectAccess(candidate.id);
      let leased: { readonly row: typeof candidate; readonly leaseId: string } | null;
      try {
        leased = await this.#store.acquireOperationLeaseById(candidate.id);
      } catch (error) {
        failures.push(
          `${candidate.id}: ${error instanceof Error ? error.message : "operation in progress"}`,
        );
        continue;
      }
      if (!leased) continue;
      const { row, leaseId } = leased;
      try {
        if (row.runtimeAppName) {
          await this.#runtime.destroy({
            runtimeAppName: row.runtimeAppName,
            runtimeMachineId: row.runtimeMachineId,
            runtimeVolumeId: row.runtimeVolumeId,
          });
        }
        await this.#store.deleteRow(row.id, leaseId);
      } catch (error) {
        await this.#store.releaseOperationLease(row.id, leaseId).catch(() => undefined);
        failures.push(
          `${row.id}: ${error instanceof Error ? error.message : "runtime destroy failed"}`,
        );
      }
    }
    if (failures.length > 0) {
      throw new ControlPlaneError(
        "conflict",
        `Could not destroy all hosted apps before account deletion: ${failures.join("; ")}`,
      );
    }
  }
}
