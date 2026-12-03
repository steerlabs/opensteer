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
 * connection teardown.
 */
export class HostedAppsService {
  readonly #store: HostedAppsStore;
  readonly #builder: HostedAppBuilder;
  readonly #runtime: HostedAppRuntime;
  readonly #gateway: HostedAppsGateway | undefined;
  readonly #inFlightDeploys = new Set<string>();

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
    const key = `${authority.deploymentId}:${metadata.appId}`;
    if (this.#inFlightDeploys.has(key)) {
      throw new ControlPlaneError("conflict", "A deploy for this app is already in progress");
    }
    this.#inFlightDeploys.add(key);

    try {
      const material = await this.#store.beginDeploy({
        deploymentId: authority.deploymentId,
        appId: metadata.appId,
        name: metadata.name,
        sourceVersion: metadata.sourceVersion,
        sourceSha256: metadata.sourceSha256,
        startCommand: metadata.startCommand,
        ...(metadata.persistentData !== undefined
          ? { persistentData: metadata.persistentData }
          : {}),
        ...(metadata.env !== undefined ? { env: metadata.env } : {}),
      });

      try {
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
          persistentData: material.row.persistentData,
          existingRuntimeAppName: material.row.runtimeAppName,
          existingMachineId: material.row.runtimeMachineId,
          existingVolumeId: material.row.runtimeVolumeId,
        });

        return await this.#store.markDeployed(material.row.id, {
          imageRef: built.imageRef,
          runtimeAppName: runtimeDeployment.runtimeAppName,
          runtimeMachineId: runtimeDeployment.runtimeMachineId,
          runtimeVolumeId: runtimeDeployment.runtimeVolumeId,
          runtimeUpstreamUrl: runtimeDeployment.upstreamUrl,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await this.#store.markDeployFailed(material.row.id, message).catch(() => undefined);
        throw new ControlPlaneError("bad_request", message);
      }
    } finally {
      this.#inFlightDeploys.delete(key);
    }
  }

  async stop(authority: HostAuthority, appId: AppId): Promise<HostedAppSummary> {
    const row = await this.#store.getRow(authority.deploymentId, appId);
    if (!row) {
      throw new ControlPlaneError("not_found", "Hosted app was not found");
    }
    this.#gateway?.disconnectAccess(row.id);
    if (row.runtimeAppName && row.runtimeMachineId) {
      await this.#runtime.stop({
        runtimeAppName: row.runtimeAppName,
        runtimeMachineId: row.runtimeMachineId,
      });
    }
    return this.#store.markStopped(row.id);
  }

  async remove(authority: HostAuthority, appId: AppId): Promise<void> {
    const row = await this.#store.getRow(authority.deploymentId, appId);
    if (!row) return;
    this.#gateway?.disconnectAccess(row.id);
    if (row.runtimeAppName) {
      await this.#runtime.destroy({
        runtimeAppName: row.runtimeAppName,
        runtimeMachineId: row.runtimeMachineId,
        runtimeVolumeId: row.runtimeVolumeId,
      });
    }
    await this.#store.deleteRow(row.id);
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

  /** Tears down every hosted app VM owned by an account being deleted. */
  async destroyAllForAccount(ownerAccountId: ControlPlaneAccountId): Promise<void> {
    const rows = await this.#store.listByOwner(ownerAccountId);
    for (const row of rows) {
      this.#gateway?.disconnectAccess(row.id);
      if (row.runtimeAppName) {
        await this.#runtime
          .destroy({
            runtimeAppName: row.runtimeAppName,
            runtimeMachineId: row.runtimeMachineId,
            runtimeVolumeId: row.runtimeVolumeId,
          })
          .catch(() => undefined);
      }
      await this.#store.deleteRow(row.id).catch(() => undefined);
    }
  }
}
