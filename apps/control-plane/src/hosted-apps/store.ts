import { appAccessLimit, type AppHostedEnv, type AppId, type DeploymentId } from "@opensteer/core";
import {
  HostedAppIdSchema,
  HostedAppKeySchema,
  hostedAppDefaultMaxAppsPerAccount,
  hostedAppShareLink,
  type ControlPlaneAccountId,
  type HostedAppAccessSummary,
  type HostedAppId,
  type HostedAppKey,
  type HostedAppSummary,
} from "@opensteer/control-plane-protocol";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { sql, type Kysely } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import type { HostedAppSecretCipher } from "./cipher.js";
import type { HostedAppAccessRow, HostedAppRow } from "./tables.js";

const appKeyAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
const appKeyLength = 24;
const lastUsedTouchWindowMs = 60_000;
const operationLeaseTtlMs = 10 * 60 * 1_000;

export interface HostedAppSecretMaterial {
  readonly row: HostedAppRow;
  readonly leaseId: string;
  readonly persistentData: boolean;
  readonly edgeSecret: string;
  readonly shareSecret: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface HostedAppAdmittedRequest {
  readonly hostedAppId: HostedAppId;
  readonly accessId: string;
  readonly upstreamUrl: string;
  readonly edgeSecret: string;
  readonly cookieValue: string;
  readonly expiresAt: Date | null;
}

export interface HostedAppsStoreOptions {
  readonly cipher: HostedAppSecretCipher;
  readonly hostedAppsDomain: string;
  readonly hostedAppsScheme?: "https" | "http";
  readonly hostedAppsPort?: number;
  readonly maxAppsPerAccount?: number;
  readonly now?: () => Date;
}

export class HostedAppsStore {
  readonly #database: Kysely<ControlPlaneDatabaseSchema>;
  readonly #cipher: HostedAppSecretCipher;
  readonly #hostedAppsDomain: string;
  readonly #hostedAppsScheme: "https" | "http";
  readonly #hostedAppsPort: number | undefined;
  readonly #maxAppsPerAccount: number;
  readonly #now: () => Date;

  constructor(database: Kysely<ControlPlaneDatabaseSchema>, options: HostedAppsStoreOptions) {
    this.#database = database;
    this.#cipher = options.cipher;
    this.#hostedAppsDomain = options.hostedAppsDomain.toLowerCase();
    this.#hostedAppsScheme = options.hostedAppsScheme ?? "https";
    this.#hostedAppsPort = options.hostedAppsPort;
    this.#maxAppsPerAccount = options.maxAppsPerAccount ?? hostedAppDefaultMaxAppsPerAccount;
    this.#now = options.now ?? (() => new Date());
  }

  originForAppKey(appKey: string): string {
    const portSuffix = this.#hostedAppsPort ? `:${this.#hostedAppsPort}` : "";
    return `${this.#hostedAppsScheme}://${appKey}.${this.#hostedAppsDomain}${portSuffix}`;
  }

  get maxAppsPerAccount(): number {
    return this.#maxAppsPerAccount;
  }

  get hostedAppsDomain(): string {
    return this.#hostedAppsDomain;
  }

  async listByDeployment(deploymentId: DeploymentId): Promise<HostedAppSummary[]> {
    const rows = await this.#database
      .selectFrom("hostedApps")
      .selectAll()
      .where("deploymentId", "=", deploymentId)
      .orderBy("updatedAt", "desc")
      .execute();
    if (rows.length === 0) return [];
    const accessRows = await this.#database
      .selectFrom("hostedAppAccess")
      .selectAll()
      .where(
        "hostedAppId",
        "in",
        rows.map((row) => row.id),
      )
      .where("revokedAt", "is", null)
      .orderBy("createdAt", "desc")
      .execute();
    const byApp = new Map<HostedAppId, HostedAppAccessRow[]>();
    for (const access of accessRows) {
      const list = byApp.get(access.hostedAppId) ?? [];
      list.push(access);
      byApp.set(access.hostedAppId, list);
    }
    return rows.map((row) => this.#toSummary(row, byApp.get(row.id) ?? []));
  }

  async listByOwner(ownerAccountId: ControlPlaneAccountId): Promise<HostedAppRow[]> {
    return this.#database
      .selectFrom("hostedApps")
      .selectAll()
      .where("ownerAccountId", "=", ownerAccountId)
      .execute();
  }

  async getSummary(deploymentId: DeploymentId, appId: AppId): Promise<HostedAppSummary | null> {
    const row = await this.#database
      .selectFrom("hostedApps")
      .selectAll()
      .where("deploymentId", "=", deploymentId)
      .where("appId", "=", appId)
      .executeTakeFirst();
    if (!row) return null;
    const accessRows = await this.#liveAccessRows(row.id);
    return this.#toSummary(row, accessRows);
  }

  async getRow(deploymentId: DeploymentId, appId: AppId): Promise<HostedAppRow | null> {
    const row = await this.#database
      .selectFrom("hostedApps")
      .selectAll()
      .where("deploymentId", "=", deploymentId)
      .where("appId", "=", appId)
      .executeTakeFirst();
    return row ?? null;
  }

  async beginDeploy(input: {
    readonly deploymentId: DeploymentId;
    readonly appId: AppId;
    readonly name: string;
    readonly sourceVersion: number;
    readonly sourceSha256: string;
    readonly startCommand: string;
    readonly persistentData?: boolean;
    readonly env?: AppHostedEnv;
  }): Promise<HostedAppSecretMaterial> {
    const now = this.#now();
    const leaseId = randomUUID();
    const leaseExpiresAt = new Date(now.getTime() + operationLeaseTtlMs);
    return this.#database.transaction().execute(async (tx) => {
      const deployment = await tx
        .selectFrom("deployments")
        .select(["id", "ownerAccountId", "lifecycle"])
        .where("id", "=", input.deploymentId)
        .executeTakeFirst();
      if (!deployment || deployment.lifecycle !== "active") {
        throw new ControlPlaneError("not_found", "Home deployment was not found");
      }

      // Serialize account-wide app counting/creation across concurrent requests and replicas.
      await sql`select pg_advisory_xact_lock(hashtextextended(${`hosted-apps-owner:${deployment.ownerAccountId}`}, 0))`.execute(
        tx,
      );

      const existing = await tx
        .selectFrom("hostedApps")
        .selectAll()
        .where("deploymentId", "=", input.deploymentId)
        .where("appId", "=", input.appId)
        .forNoKeyUpdate()
        .executeTakeFirst();

      if (existing) {
        if (
          existing.operationLeaseId &&
          existing.operationLeaseExpiresAt &&
          existing.operationLeaseExpiresAt.getTime() > now.getTime()
        ) {
          throw new ControlPlaneError(
            "conflict",
            "A cloud operation for this app is already in progress",
          );
        }
        const existingSecrets = this.#openSecrets(existing);
        const keepRunning = existing.state === "running" && Boolean(existing.runtimeUpstreamUrl);
        const persistentData = input.persistentData ?? existing.persistentData;
        const env = input.env !== undefined ? { ...input.env } : existingSecrets.env;
        const updated = await tx
          .updateTable("hostedApps")
          .set({
            // Keep an already-running app serving traffic while the replacement builds.
            state: keepRunning ? "running" : "deploying",
            operationLeaseId: leaseId,
            operationLeaseExpiresAt: leaseExpiresAt,
            ...(keepRunning ? {} : { lastError: null }),
            updatedAt: now,
          })
          .where("id", "=", existing.id)
          .returningAll()
          .executeTakeFirstOrThrow();
        return {
          row: updated,
          leaseId,
          persistentData,
          edgeSecret: existingSecrets.edgeSecret,
          shareSecret: existingSecrets.shareSecret,
          env,
        };
      }

      const countRow = await tx
        .selectFrom("hostedApps")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("ownerAccountId", "=", deployment.ownerAccountId)
        .executeTakeFirstOrThrow();
      if (Number(countRow.count) >= this.#maxAppsPerAccount) {
        throw new ControlPlaneError(
          "conflict",
          `Hosted app limit reached (${this.#maxAppsPerAccount} apps per account)`,
        );
      }

      const id = HostedAppIdSchema.parse(`had_${randomUUID()}`);
      const appKey = generateAppKey();
      const edgeSecret = randomBytes(32).toString("base64url");
      const shareSecret = randomBytes(32).toString("base64url");
      const envKeys = input.env ? Object.keys(input.env).sort() : [];
      const sealedEnv = input.env
        ? this.#cipher.seal(envCipherContext(id), JSON.stringify(input.env))
        : null;

      const inserted = await tx
        .insertInto("hostedApps")
        .values({
          id,
          ownerAccountId: deployment.ownerAccountId,
          deploymentId: input.deploymentId,
          appId: input.appId,
          appKey,
          name: input.name,
          state: "deploying",
          sourceVersion: input.sourceVersion,
          sourceSha256: input.sourceSha256,
          startCommand: input.startCommand,
          persistentData: input.persistentData ?? false,
          envKeys: JSON.stringify(envKeys),
          sealedEnv,
          sealedEdgeSecret: this.#cipher.seal(edgeCipherContext(id), edgeSecret),
          sealedShareSecret: this.#cipher.seal(shareCipherContext(id), shareSecret),
          imageRef: null,
          runtimeAppName: null,
          runtimeMachineId: null,
          runtimeVolumeId: null,
          runtimeUpstreamUrl: null,
          operationLeaseId: leaseId,
          operationLeaseExpiresAt: leaseExpiresAt,
          lastError: null,
          deployedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      return {
        row: inserted,
        leaseId,
        persistentData: input.persistentData ?? false,
        edgeSecret,
        shareSecret,
        env: input.env ? { ...input.env } : {},
      };
    });
  }

  /** Persists provisioned Fly resource IDs as soon as they are created so failures never orphan them. */
  async recordRuntimeResources(
    hostedAppId: HostedAppId,
    leaseId: string,
    resources: {
      readonly runtimeAppName: string;
      readonly runtimeMachineId?: string | null;
      readonly runtimeVolumeId?: string | null;
    },
  ): Promise<void> {
    const now = this.#now();
    await this.#database
      .updateTable("hostedApps")
      .set({
        runtimeAppName: resources.runtimeAppName,
        ...(resources.runtimeMachineId !== undefined
          ? { runtimeMachineId: resources.runtimeMachineId }
          : {}),
        ...(resources.runtimeVolumeId !== undefined
          ? { runtimeVolumeId: resources.runtimeVolumeId }
          : {}),
        updatedAt: now,
      })
      .where("id", "=", hostedAppId)
      .where("operationLeaseId", "=", leaseId)
      .execute();
  }

  async markDeployed(
    hostedAppId: HostedAppId,
    leaseId: string,
    deployment: {
      readonly name: string;
      readonly sourceVersion: number;
      readonly sourceSha256: string;
      readonly startCommand: string;
      readonly persistentData: boolean;
      readonly env: Readonly<Record<string, string>>;
      readonly imageRef: string;
      readonly runtimeAppName: string;
      readonly runtimeMachineId: string;
      readonly runtimeVolumeId: string | null;
      readonly runtimeUpstreamUrl: string;
    },
  ): Promise<HostedAppSummary> {
    const now = this.#now();
    const envKeys = Object.keys(deployment.env).sort();
    const sealedEnv =
      envKeys.length > 0
        ? this.#cipher.seal(envCipherContext(hostedAppId), JSON.stringify(deployment.env))
        : null;
    const row = await this.#database
      .updateTable("hostedApps")
      .set({
        name: deployment.name,
        state: "running",
        sourceVersion: deployment.sourceVersion,
        sourceSha256: deployment.sourceSha256,
        startCommand: deployment.startCommand,
        persistentData: deployment.persistentData,
        envKeys: JSON.stringify(envKeys),
        sealedEnv,
        imageRef: deployment.imageRef,
        runtimeAppName: deployment.runtimeAppName,
        runtimeMachineId: deployment.runtimeMachineId,
        runtimeVolumeId: deployment.runtimeVolumeId,
        runtimeUpstreamUrl: deployment.runtimeUpstreamUrl,
        operationLeaseId: null,
        operationLeaseExpiresAt: null,
        lastError: null,
        deployedAt: now,
        updatedAt: now,
      })
      .where("id", "=", hostedAppId)
      .where("operationLeaseId", "=", leaseId)
      .returningAll()
      .executeTakeFirst();
    if (!row) {
      throw new ControlPlaneError("conflict", "Hosted app deploy lease was lost before completion");
    }
    const accessRows = await this.#liveAccessRows(row.id);
    return this.#toSummary(row, accessRows);
  }

  async markDeployFailed(
    hostedAppId: HostedAppId,
    leaseId: string,
    message: string,
  ): Promise<void> {
    const now = this.#now();
    await this.#database.transaction().execute(async (tx) => {
      const current = await tx
        .selectFrom("hostedApps")
        .select(["id", "state", "runtimeUpstreamUrl", "operationLeaseId"])
        .where("id", "=", hostedAppId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!current || current.operationLeaseId !== leaseId) return;
      // Preserve an already-running previous deployment if a redeploy build fails.
      const keepRunning = current.state === "running" && Boolean(current.runtimeUpstreamUrl);
      await tx
        .updateTable("hostedApps")
        .set({
          state: keepRunning ? "running" : "failed",
          lastError: message.slice(0, 2_000),
          operationLeaseId: null,
          operationLeaseExpiresAt: null,
          updatedAt: now,
        })
        .where("id", "=", hostedAppId)
        .where("operationLeaseId", "=", leaseId)
        .execute();
    });
  }

  async acquireOperationLease(
    deploymentId: DeploymentId,
    appId: AppId,
  ): Promise<{ readonly row: HostedAppRow; readonly leaseId: string } | null> {
    const now = this.#now();
    const leaseId = randomUUID();
    const leaseExpiresAt = new Date(now.getTime() + operationLeaseTtlMs);
    return this.#database.transaction().execute(async (tx) => {
      const existing = await tx
        .selectFrom("hostedApps")
        .selectAll()
        .where("deploymentId", "=", deploymentId)
        .where("appId", "=", appId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!existing) return null;
      if (
        existing.operationLeaseId &&
        existing.operationLeaseExpiresAt &&
        existing.operationLeaseExpiresAt.getTime() > now.getTime()
      ) {
        throw new ControlPlaneError(
          "conflict",
          "A cloud operation for this app is already in progress",
        );
      }
      const updated = await tx
        .updateTable("hostedApps")
        .set({
          operationLeaseId: leaseId,
          operationLeaseExpiresAt: leaseExpiresAt,
          updatedAt: now,
        })
        .where("id", "=", existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return { row: updated, leaseId };
    });
  }

  async acquireOperationLeaseById(
    hostedAppId: HostedAppId,
  ): Promise<{ readonly row: HostedAppRow; readonly leaseId: string } | null> {
    const now = this.#now();
    const leaseId = randomUUID();
    const leaseExpiresAt = new Date(now.getTime() + operationLeaseTtlMs);
    return this.#database.transaction().execute(async (tx) => {
      const existing = await tx
        .selectFrom("hostedApps")
        .selectAll()
        .where("id", "=", hostedAppId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!existing) return null;
      if (
        existing.operationLeaseId &&
        existing.operationLeaseExpiresAt &&
        existing.operationLeaseExpiresAt.getTime() > now.getTime()
      ) {
        throw new ControlPlaneError(
          "conflict",
          "A cloud operation for this app is already in progress",
        );
      }
      const updated = await tx
        .updateTable("hostedApps")
        .set({
          operationLeaseId: leaseId,
          operationLeaseExpiresAt: leaseExpiresAt,
          updatedAt: now,
        })
        .where("id", "=", existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return { row: updated, leaseId };
    });
  }

  async releaseOperationLease(hostedAppId: HostedAppId, leaseId: string): Promise<void> {
    await this.#database
      .updateTable("hostedApps")
      .set({
        operationLeaseId: null,
        operationLeaseExpiresAt: null,
        updatedAt: this.#now(),
      })
      .where("id", "=", hostedAppId)
      .where("operationLeaseId", "=", leaseId)
      .execute();
  }

  async markStopped(hostedAppId: HostedAppId, leaseId: string): Promise<HostedAppSummary> {
    const now = this.#now();
    const row = await this.#database
      .updateTable("hostedApps")
      .set({
        state: "stopped",
        operationLeaseId: null,
        operationLeaseExpiresAt: null,
        updatedAt: now,
      })
      .where("id", "=", hostedAppId)
      .where("operationLeaseId", "=", leaseId)
      .returningAll()
      .executeTakeFirst();
    if (!row) {
      throw new ControlPlaneError("conflict", "Hosted app stop lease was lost before completion");
    }
    const accessRows = await this.#liveAccessRows(row.id);
    return this.#toSummary(row, accessRows);
  }

  async revokeAllAccessForHostedApp(hostedAppId: HostedAppId): Promise<number> {
    const now = this.#now();
    const result = await this.#database
      .updateTable("hostedAppAccess")
      .set({ revokedAt: now })
      .where("hostedAppId", "=", hostedAppId)
      .where("revokedAt", "is", null)
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0n);
  }

  async deleteRow(hostedAppId: HostedAppId, leaseId: string): Promise<void> {
    await this.#database
      .deleteFrom("hostedApps")
      .where("id", "=", hostedAppId)
      .where("operationLeaseId", "=", leaseId)
      .execute();
  }

  /**
   * Batched liveness check for open gateway SSE streams and WebSockets so revokes,
   * stops, and removals handled on another replica cut off traffic across all replicas.
   */
  async findInactiveConnections(
    pairs: readonly { readonly hostedAppId: HostedAppId; readonly accessId: string }[],
  ): Promise<Set<string>> {
    if (pairs.length === 0) return new Set();
    const nowMs = this.#now().getTime();
    const accessIds = [...new Set(pairs.map((pair) => pair.accessId))];
    const rows = await this.#database
      .selectFrom("hostedAppAccess")
      .innerJoin("hostedApps", "hostedApps.id", "hostedAppAccess.hostedAppId")
      .select([
        "hostedApps.id as hostedAppId",
        "hostedApps.state as state",
        "hostedApps.runtimeUpstreamUrl as runtimeUpstreamUrl",
        "hostedAppAccess.accessId as accessId",
        "hostedAppAccess.revokedAt as revokedAt",
        "hostedAppAccess.expiresAt as expiresAt",
      ])
      .where("hostedAppAccess.accessId", "in", accessIds)
      .execute();

    const activeKeys = new Set<string>();
    for (const row of rows) {
      if (
        row.state === "running" &&
        row.runtimeUpstreamUrl &&
        row.revokedAt === null &&
        (row.expiresAt === null || row.expiresAt.getTime() > nowMs)
      ) {
        activeKeys.add(`${row.hostedAppId}:${row.accessId}`);
      }
    }

    const inactive = new Set<string>();
    for (const pair of pairs) {
      const key = `${pair.hostedAppId}:${pair.accessId}`;
      if (!activeKeys.has(key)) {
        inactive.add(key);
      }
    }
    return inactive;
  }

  async grantAccess(
    deploymentId: DeploymentId,
    appId: AppId,
    input: { readonly accessId: string; readonly expiresAt: string | null },
  ): Promise<HostedAppAccessSummary> {
    const now = this.#now();
    return this.#database.transaction().execute(async (tx) => {
      const app = await tx
        .selectFrom("hostedApps")
        .selectAll()
        .where("deploymentId", "=", deploymentId)
        .where("appId", "=", appId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!app) {
        throw new ControlPlaneError("not_found", "Hosted app was not found");
      }

      const existing = await tx
        .selectFrom("hostedAppAccess")
        .selectAll()
        .where("accessId", "=", input.accessId)
        .where("hostedAppId", "=", app.id)
        .executeTakeFirst();
      if (existing && existing.revokedAt === null) {
        return this.#toAccessSummary(app, existing);
      }

      const live = await tx
        .selectFrom("hostedAppAccess")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("hostedAppId", "=", app.id)
        .where("revokedAt", "is", null)
        .where((eb) => eb.or([eb("expiresAt", "is", null), eb("expiresAt", ">", now)]))
        .executeTakeFirstOrThrow();
      if (Number(live.count) >= appAccessLimit) {
        throw new ControlPlaneError(
          "conflict",
          `Hosted app already has ${appAccessLimit} active share links`,
        );
      }

      const inserted = await tx
        .insertInto("hostedAppAccess")
        .values({
          accessId: input.accessId,
          hostedAppId: app.id,
          createdAt: now,
          expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
          revokedAt: null,
          lastUsedAt: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return this.#toAccessSummary(app, inserted);
    });
  }

  async revokeAccess(
    deploymentId: DeploymentId,
    appId: AppId,
    accessId?: string,
  ): Promise<{ readonly hostedAppId: HostedAppId | null; readonly revoked: number }> {
    const now = this.#now();
    return this.#database.transaction().execute(async (tx) => {
      const app = await tx
        .selectFrom("hostedApps")
        .select(["id"])
        .where("deploymentId", "=", deploymentId)
        .where("appId", "=", appId)
        .executeTakeFirst();
      if (!app) return { hostedAppId: null, revoked: 0 };

      let query = tx
        .updateTable("hostedAppAccess")
        .set({ revokedAt: now })
        .where("hostedAppId", "=", app.id)
        .where("revokedAt", "is", null);
      if (accessId) {
        query = query.where("accessId", "=", accessId);
      }
      const result = await query.executeTakeFirst();
      return {
        hostedAppId: app.id,
        revoked: Number(result.numUpdatedRows ?? 0n),
      };
    });
  }

  async admitLink(
    appKey: string,
    accessId: string,
    mac: string,
  ): Promise<HostedAppAdmittedRequest | null> {
    return this.#admit(appKey, accessId, mac, "link");
  }

  async admitCookie(
    appKey: string,
    accessId: string,
    mac: string,
  ): Promise<HostedAppAdmittedRequest | null> {
    return this.#admit(appKey, accessId, mac, "cookie");
  }

  async #admit(
    appKey: string,
    accessId: string,
    providedMac: string,
    purpose: "link" | "cookie",
  ): Promise<HostedAppAdmittedRequest | null> {
    const parsedKey = HostedAppKeySchema.safeParse(appKey.toLowerCase());
    if (!parsedKey.success) return null;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(accessId)) {
      return null;
    }

    const now = this.#now();
    const row = await this.#database
      .selectFrom("hostedApps")
      .innerJoin("hostedAppAccess", "hostedAppAccess.hostedAppId", "hostedApps.id")
      .select([
        "hostedApps.id as hostedAppId",
        "hostedApps.state as state",
        "hostedApps.runtimeUpstreamUrl as runtimeUpstreamUrl",
        "hostedApps.sealedEdgeSecret as sealedEdgeSecret",
        "hostedApps.sealedShareSecret as sealedShareSecret",
        "hostedAppAccess.accessId as accessId",
        "hostedAppAccess.expiresAt as expiresAt",
        "hostedAppAccess.revokedAt as revokedAt",
        "hostedAppAccess.lastUsedAt as lastUsedAt",
      ])
      .where("hostedApps.appKey", "=", parsedKey.data)
      .where("hostedAppAccess.accessId", "=", accessId)
      .executeTakeFirst();

    if (!row) return null;
    if (row.state !== "running" || !row.runtimeUpstreamUrl) return null;
    if (row.revokedAt !== null) return null;
    if (row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime()) return null;

    const shareSecret = this.#cipher.open(
      shareCipherContext(row.hostedAppId),
      row.sealedShareSecret,
    );
    const expectedMac = computeShareMac(shareSecret, purpose, row.hostedAppId, row.accessId);
    if (!constantTimeEqualString(providedMac, expectedMac)) {
      return null;
    }

    // Atomically touch last_used_at only while the access entry is still live so a
    // concurrent revoke during the DB round-trip rejects the request immediately.
    if (
      row.lastUsedAt === null ||
      now.getTime() - row.lastUsedAt.getTime() >= lastUsedTouchWindowMs
    ) {
      const touched = await this.#database
        .updateTable("hostedAppAccess")
        .set({ lastUsedAt: now })
        .where("accessId", "=", row.accessId)
        .where("revokedAt", "is", null)
        .where((eb) => eb.or([eb("expiresAt", "is", null), eb("expiresAt", ">", now)]))
        .returning("accessId")
        .executeTakeFirst();
      if (!touched) {
        return null;
      }
    }

    const edgeSecret = this.#cipher.open(edgeCipherContext(row.hostedAppId), row.sealedEdgeSecret);
    const cookieMac = computeShareMac(shareSecret, "cookie", row.hostedAppId, row.accessId);
    return {
      hostedAppId: row.hostedAppId,
      accessId: row.accessId,
      upstreamUrl: row.runtimeUpstreamUrl,
      edgeSecret,
      cookieValue: `${row.accessId}.${cookieMac}`,
      expiresAt: row.expiresAt,
    };
  }

  async #liveAccessRows(hostedAppId: HostedAppId): Promise<HostedAppAccessRow[]> {
    const now = this.#now();
    return this.#database
      .selectFrom("hostedAppAccess")
      .selectAll()
      .where("hostedAppId", "=", hostedAppId)
      .where("revokedAt", "is", null)
      .where((eb) => eb.or([eb("expiresAt", "is", null), eb("expiresAt", ">", now)]))
      .orderBy("createdAt", "desc")
      .execute();
  }

  #openSecrets(row: HostedAppRow): {
    readonly edgeSecret: string;
    readonly shareSecret: string;
    readonly env: Record<string, string>;
  } {
    const edgeSecret = this.#cipher.open(edgeCipherContext(row.id), row.sealedEdgeSecret);
    const shareSecret = this.#cipher.open(shareCipherContext(row.id), row.sealedShareSecret);
    const env = row.sealedEnv
      ? (JSON.parse(this.#cipher.open(envCipherContext(row.id), row.sealedEnv)) as Record<
          string,
          string
        >)
      : {};
    return { edgeSecret, shareSecret, env };
  }

  #toAccessSummary(app: HostedAppRow, access: HostedAppAccessRow): HostedAppAccessSummary {
    const shareSecret = this.#cipher.open(shareCipherContext(app.id), app.sealedShareSecret);
    const mac = computeShareMac(shareSecret, "link", app.id, access.accessId);
    return {
      accessId: access.accessId,
      link: hostedAppShareLink(this.originForAppKey(app.appKey), access.accessId, mac),
      createdAt: access.createdAt.toISOString(),
      lastUsedAt: access.lastUsedAt ? access.lastUsedAt.toISOString() : null,
      expiresAt: access.expiresAt ? access.expiresAt.toISOString() : null,
    };
  }

  #toSummary(row: HostedAppRow, accessRows: readonly HostedAppAccessRow[]): HostedAppSummary {
    const nowMs = this.#now().getTime();
    const liveAccess = accessRows.filter(
      (entry) =>
        entry.revokedAt === null && (entry.expiresAt === null || entry.expiresAt.getTime() > nowMs),
    );
    return {
      hostedAppId: row.id,
      appId: row.appId,
      name: row.name,
      appKey: row.appKey,
      state: row.state,
      url: this.originForAppKey(row.appKey),
      sourceVersion: row.sourceVersion,
      sourceSha256: row.sourceSha256,
      persistentData: row.persistentData,
      envKeys: normalizeEnvKeys(row.envKeys),
      lastError: row.lastError,
      deployedAt: row.deployedAt ? row.deployedAt.toISOString() : null,
      updatedAt: row.updatedAt.toISOString(),
      access: liveAccess.map((entry) => this.#toAccessSummary(row, entry)),
    };
  }
}

function edgeCipherContext(hostedAppId: HostedAppId): string {
  return `hosted-app-edge:${hostedAppId}`;
}

function shareCipherContext(hostedAppId: HostedAppId): string {
  return `hosted-app-share:${hostedAppId}`;
}

function envCipherContext(hostedAppId: HostedAppId): string {
  return `hosted-app-env:${hostedAppId}`;
}

function generateAppKey(): HostedAppKey {
  const bytes = randomBytes(appKeyLength);
  let out = "";
  for (let index = 0; index < appKeyLength; index += 1) {
    out += appKeyAlphabet[bytes[index]! % appKeyAlphabet.length]!;
  }
  return HostedAppKeySchema.parse(out);
}

function computeShareMac(
  shareSecret: string,
  purpose: "link" | "cookie",
  hostedAppId: HostedAppId,
  accessId: string,
): string {
  return createHmac("sha256", shareSecret)
    .update(`opensteer-hosted-app-${purpose}-v1\0${hostedAppId}\0${accessId}`)
    .digest("base64url");
}

function constantTimeEqualString(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.byteLength !== rightBuf.byteLength) return false;
  return timingSafeEqual(leftBuf, rightBuf);
}

function normalizeEnvKeys(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((value): value is string => typeof value === "string");
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.filter((value): value is string => typeof value === "string");
      }
    } catch {
      return [];
    }
  }
  return [];
}
