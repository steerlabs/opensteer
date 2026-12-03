import type { AppId } from "@opensteer/core";
import {
  hostedAppMaxArchiveBytes,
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
import type { HostedAppRuntime } from "./fly-runtime.js";
import type { HostedAppsGateway } from "./gateway.js";
import type { HostedAppsStore } from "./store.js";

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
 */
export class HostedAppsService {
  readonly #store: HostedAppsStore;
  readonly #builder: HostedAppBuilder;
  readonly #runtime: HostedAppRuntime;
  readonly #gateway: HostedAppsGateway | undefined;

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

  async deploy(
    authority: HostAuthority,
    metadata: DeployHostedAppMetadata,
    archive: Uint8Array,
  ): Promise<HostedAppSummary> {
    const material = await this.#store.beginDeploy({
      deploymentId: authority.deploymentId,
      appId: metadata.appId,
      name: metadata.name,
      sourceVersion: metadata.sourceVersion,
      sourceSha256: metadata.sourceSha256,
      startCommand: metadata.startCommand,
      ...(metadata.persistentData !== undefined ? { persistentData: metadata.persistentData } : {}),
      ...(metadata.env !== undefined ? { env: metadata.env } : {}),
    });

    try {
      const runtimeAppName = material.row.runtimeAppName ?? `os-app-${material.row.appKey}`;
      if (this.#runtime.ensureApp) {
        await this.#runtime.ensureApp(runtimeAppName);
        if (!material.row.runtimeAppName) {
          await this.#store.recordRuntimeResources(material.row.id, material.leaseId, {
            runtimeAppName,
            runtimeVolumeId: material.row.runtimeVolumeId,
            runtimeMachineId: material.row.runtimeMachineId,
          });
        }
      }

      const built = await this.#builder.build({
        hostedAppId: material.row.id,
        appKey: material.row.appKey,
        sourceSha256: metadata.sourceSha256,
        archive,
        startCommand: metadata.startCommand,
      });

      const runtimeDeployment = await this.#runtime.deploy({
        hostedAppId: material.row.id,
        appKey: material.row.appKey,
        imageRef: built.imageRef,
        startCommand: built.startCommand,
        edgeSecret: material.edgeSecret,
        env: material.env,
        persistentData: material.persistentData,
        existingRuntimeAppName: this.#runtime.ensureApp
          ? runtimeAppName
          : material.row.runtimeAppName,
        existingMachineId: material.row.runtimeMachineId,
        existingVolumeId: material.row.runtimeVolumeId,
        onResourcesProvisioned: async (resources) => {
          await this.#store.recordRuntimeResources(material.row.id, material.leaseId, resources);
        },
      });

      return await this.#store.markDeployed(material.row.id, material.leaseId, {
        name: metadata.name,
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
      const message = error instanceof Error ? error.message : String(error);
      await this.#store
        .markDeployFailed(material.row.id, material.leaseId, message)
        .catch(() => undefined);
      if (error instanceof ControlPlaneError) throw error;
      throw new ControlPlaneError("bad_request", message);
    }
  }

  async stop(authority: HostAuthority, appId: AppId): Promise<HostedAppSummary> {
    const leased = await this.#store.acquireOperationLease(authority.deploymentId, appId);
    if (!leased) {
      throw new ControlPlaneError("not_found", "Hosted app was not found");
    }
    const { row, leaseId } = leased;
    try {
      this.#gateway?.disconnectAccess(row.id);
      if (row.runtimeAppName && row.runtimeMachineId) {
        await this.#runtime.stop({
          runtimeAppName: row.runtimeAppName,
          runtimeMachineId: row.runtimeMachineId,
        });
      }
      return await this.#store.markStopped(row.id, leaseId);
    } catch (error) {
      await this.#store.releaseOperationLease(row.id, leaseId).catch(() => undefined);
      throw error;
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

  async logs(authority: HostAuthority, appId: AppId): Promise<HostedAppLogsResponse> {
    const row = await this.#store.getRow(authority.deploymentId, appId);
    if (!row) {
      throw new ControlPlaneError("not_found", "Hosted app was not found");
    }
    if (!row.runtimeAppName || !row.runtimeMachineId) {
      return {
        hostedAppId: row.id,
        appId: row.appId,
        state: row.state,
        logs: row.lastError ?? "",
        truncated: false,
      };
    }
    const fetched = await this.#runtime.getLogs({
      runtimeAppName: row.runtimeAppName,
      runtimeMachineId: row.runtimeMachineId,
    });
    return {
      hostedAppId: row.id,
      appId: row.appId,
      state: row.state,
      logs: fetched.logs || row.lastError || "",
      truncated: fetched.truncated,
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
