import {
  appAccessLimit,
  applyHostedAppEnvPatch,
  hostedAppMaxFailureMessageBytes,
  type AppHostedEnvPatch,
  type AppId,
  type DeploymentId,
} from "@opensteer/core";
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
import { sql, type Kysely, type Transaction } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import type { HostedAppSecretCipher } from "./cipher.js";
import type { HostedAppAccessRow, HostedAppCloudStage, HostedAppRow } from "./tables.js";

const appKeyAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
const appKeyLength = 24;
const lastUsedTouchWindowMs = 60_000;
/**
 * How long an operation holds an app without proof of life. A deploy renews it while it works
 * (`renewOperationLease`), so a replica that dies mid-deploy frees the app within this window
 * and the deploy reads as interrupted instead of running forever.
 */
export const operationLeaseTtlMs = 2 * 60 * 1_000;
const interruptedMessage = "Interrupted before it finished. Try again.";

export interface HostedAppSecretMaterial {
  readonly row: HostedAppRow;
  readonly leaseId: string;
  readonly persistentData: boolean;
  readonly edgeSecret: string;
  /** The environment this deploy runs with: the saved one with its patch applied. */
  readonly env: Readonly<Record<string, string>>;
  /** The environment the live copy runs with, to put back if the new one fails. */
  readonly liveEnv: Readonly<Record<string, string>>;
}

/** A link's answer at the gateway: admitted to the live copy, or valid while nothing is live. */
export type HostedAppAdmission =
  | ({ readonly kind: "admitted" } & HostedAppAdmittedRequest)
  | {
      readonly kind: "unavailable";
      readonly starting: boolean;
      readonly cookieValue: string;
      readonly expiresAt: Date | null;
    };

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

  async getSummaryById(hostedAppId: HostedAppId): Promise<HostedAppSummary> {
    const row = await this.#database
      .selectFrom("hostedApps")
      .selectAll()
      .where("id", "=", hostedAppId)
      .executeTakeFirstOrThrow();
    return this.#toSummary(row, await this.#liveAccessRows(row.id));
  }

  /**
   * Gives an app its cloud record — address, edge and share secrets — with nothing live yet, or
   * answers the one it has. A link can then be made before the first deploy finishes.
   */
  async register(input: {
    readonly deploymentId: DeploymentId;
    readonly appId: AppId;
    readonly name: string;
  }): Promise<HostedAppSummary> {
    const row = await this.#database.transaction().execute(async (tx) => {
      const { row: existing } = await this.#ensureRow(tx, input);
      if (existing.name === input.name) return existing;
      return tx
        .updateTable("hostedApps")
        .set({ name: input.name, updatedAt: this.#now() })
        .where("id", "=", existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    });
    return this.#toSummary(row, await this.#liveAccessRows(row.id));
  }

  /**
   * Starts a deploy: takes the app's operation lease and records the deploy's first stage.
   * Whatever is live stays live and keeps serving; the last failure is cleared.
   */
  async beginDeploy(input: {
    readonly deploymentId: DeploymentId;
    readonly appId: AppId;
    readonly expectedHostedAppId?: HostedAppId;
    readonly name: string;
    readonly sourceVersion: number;
    readonly persistentData?: boolean;
    readonly env?: AppHostedEnvPatch;
  }): Promise<HostedAppSecretMaterial> {
    const now = this.#now();
    const leaseId = randomUUID();
    return this.#database.transaction().execute(async (tx) => {
      let existing: HostedAppRow;
      if (input.expectedHostedAppId) {
        const found = await tx
          .selectFrom("hostedApps")
          .selectAll()
          .where("id", "=", input.expectedHostedAppId)
          .where("deploymentId", "=", input.deploymentId)
          .where("appId", "=", input.appId)
          .forNoKeyUpdate()
          .executeTakeFirst();
        if (!found) {
          throw new ControlPlaneError("not_found", "Hosted app was not found");
        }
        existing = found;
      } else {
        existing = (await this.#ensureRow(tx, input)).row;
      }
      if (leaseHeld(existing, now)) {
        throw new ControlPlaneError(
          "conflict",
          "A cloud operation for this app is already in progress",
        );
      }
      const secrets = this.#openSecrets(existing);
      let env: Record<string, string>;
      try {
        env = applyHostedAppEnvPatch(secrets.env, input.env);
      } catch (error) {
        throw new ControlPlaneError(
          "bad_request",
          error instanceof Error ? error.message : "Invalid hosted app environment",
        );
      }
      const hasLive = Boolean(
        existing.imageRef && existing.runtimeUpstreamUrl && existing.deployedAt,
      );
      const updated = await tx
        .updateTable("hostedApps")
        .set({
          name: input.name,
          state: hasLive ? "running" : "deploying",
          operationLeaseId: leaseId,
          operationLeaseExpiresAt: new Date(now.getTime() + operationLeaseTtlMs),
          operationStage: "building",
          operationSourceVersion: input.sourceVersion,
          operationStartedAt: now,
          failureStage: null,
          failureSourceVersion: null,
          failedAt: null,
          lastError: null,
          updatedAt: now,
        })
        .where("id", "=", existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return {
        row: updated,
        leaseId,
        persistentData: input.persistentData ?? existing.persistentData,
        edgeSecret: secrets.edgeSecret,
        env,
        liveEnv: secrets.env,
      };
    });
  }

  /** Records the stage a deploy reached, renewing its lease. False once the lease is lost. */
  async setOperationStage(
    hostedAppId: HostedAppId,
    leaseId: string,
    stage: HostedAppCloudStage,
  ): Promise<boolean> {
    const now = this.#now();
    const result = await this.#database
      .updateTable("hostedApps")
      .set({
        operationStage: stage,
        operationLeaseExpiresAt: new Date(now.getTime() + operationLeaseTtlMs),
        updatedAt: now,
      })
      .where("id", "=", hostedAppId)
      .where("operationLeaseId", "=", leaseId)
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0n) > 0;
  }

  /** Proof of life for a long operation; the lease lapses without it. False once lost. */
  async renewOperationLease(hostedAppId: HostedAppId, leaseId: string): Promise<boolean> {
    const result = await this.#database
      .updateTable("hostedApps")
      .set({ operationLeaseExpiresAt: new Date(this.#now().getTime() + operationLeaseTtlMs) })
      .where("id", "=", hostedAppId)
      .where("operationLeaseId", "=", leaseId)
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0n) > 0;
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
  ): Promise<boolean> {
    const now = this.#now();
    const result = await this.#database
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
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0n) > 0;
  }

  /** The deploy answered: it is what links serve now, with the environment it ran with. */
  async markLive(
    hostedAppId: HostedAppId,
    leaseId: string,
    deployment: {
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
  ): Promise<void> {
    const now = this.#now();
    const envKeys = Object.keys(deployment.env).sort();
    const row = await this.#database
      .updateTable("hostedApps")
      .set({
        state: "running",
        sourceVersion: deployment.sourceVersion,
        sourceSha256: deployment.sourceSha256,
        startCommand: deployment.startCommand,
        persistentData: deployment.persistentData,
        envKeys: JSON.stringify(envKeys),
        sealedEnv:
          envKeys.length > 0
            ? this.#cipher.seal(envCipherContext(hostedAppId), JSON.stringify(deployment.env))
            : null,
        imageRef: deployment.imageRef,
        runtimeAppName: deployment.runtimeAppName,
        runtimeMachineId: deployment.runtimeMachineId,
        runtimeVolumeId: deployment.runtimeVolumeId,
        runtimeUpstreamUrl: deployment.runtimeUpstreamUrl,
        deployedAt: now,
        ...settledOperation,
        updatedAt: now,
      })
      .where("id", "=", hostedAppId)
      .where("operationLeaseId", "=", leaseId)
      .returning("id")
      .executeTakeFirst();
    if (!row) {
      throw new ControlPlaneError("conflict", "Hosted app deploy lease was lost before completion");
    }
  }

  /**
   * The deploy did not go live. What was live stays live, unless the runtime could not put it
   * back (`liveLost`): then nothing is, rather than a copy nobody checked.
   */
  async markFailed(
    hostedAppId: HostedAppId,
    leaseId: string,
    failure: {
      readonly stage: HostedAppCloudStage;
      readonly message: string;
      readonly liveLost: boolean;
    },
  ): Promise<void> {
    const now = this.#now();
    const bounded = boundFailureMessage(failure.message);
    await this.#database
      .updateTable("hostedApps")
      .set((eb) => ({
        state: failure.liveLost
          ? "failed"
          : sql<
              "running" | "failed"
            >`case when image_ref is not null and runtime_upstream_url is not null and deployed_at is not null then 'running' else 'failed' end`,
        failureStage: failure.stage,
        failureSourceVersion: eb.ref("operationSourceVersion"),
        failedAt: now,
        lastError: bounded,
        ...(failure.liveLost ? noLive : {}),
        ...settledOperation,
        updatedAt: now,
      }))
      .where("id", "=", hostedAppId)
      .where("operationLeaseId", "=", leaseId)
      .execute();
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
      if (leaseHeld(existing, now)) {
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
          // Not a deploy: an interrupted deploy's stage must not read as this one's.
          operationStage: null,
          operationSourceVersion: null,
          operationStartedAt: null,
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
      if (leaseHeld(existing, now)) {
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
          // Not a deploy: an interrupted deploy's stage must not read as this one's.
          operationStage: null,
          operationSourceVersion: null,
          operationStartedAt: null,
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
      .set({ ...settledOperation, updatedAt: this.#now() })
      .where("id", "=", hostedAppId)
      .where("operationLeaseId", "=", leaseId)
      .execute();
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
   * Batched liveness check for open gateway SSE streams and WebSockets so revokes
   * and removals handled on another replica cut off traffic across all replicas.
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
        "hostedApps.imageRef as imageRef",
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
        row.imageRef &&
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
  ): Promise<HostedAppAdmission | null> {
    return this.#admit(appKey, accessId, mac, "link");
  }

  async admitCookie(
    appKey: string,
    accessId: string,
    mac: string,
  ): Promise<HostedAppAdmission | null> {
    return this.#admit(appKey, accessId, mac, "cookie");
  }

  /**
   * Null for anything that is not a live, signed link, said the same way whatever the reason.
   * A valid link to an app with nothing live is told so (`unavailable`): the link is fine, and
   * its holder may wait for the app.
   */
  async #admit(
    appKey: string,
    accessId: string,
    providedMac: string,
    purpose: "link" | "cookie",
  ): Promise<HostedAppAdmission | null> {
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
        "hostedApps.imageRef as imageRef",
        "hostedApps.runtimeUpstreamUrl as runtimeUpstreamUrl",
        "hostedApps.operationStage as operationStage",
        "hostedApps.operationLeaseExpiresAt as operationLeaseExpiresAt",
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

    const cookieMac = computeShareMac(shareSecret, "cookie", row.hostedAppId, row.accessId);
    const cookieValue = `${row.accessId}.${cookieMac}`;

    if (!row.imageRef || !row.runtimeUpstreamUrl) {
      const starting =
        row.operationStage !== null &&
        row.operationLeaseExpiresAt !== null &&
        row.operationLeaseExpiresAt.getTime() > now.getTime();
      return { kind: "unavailable", starting, cookieValue, expiresAt: row.expiresAt };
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
    return {
      kind: "admitted",
      hostedAppId: row.hostedAppId,
      accessId: row.accessId,
      upstreamUrl: row.runtimeUpstreamUrl,
      edgeSecret,
      cookieValue,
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
    const now = this.#now();
    const nowMs = now.getTime();
    const liveAccess = accessRows.filter(
      (entry) =>
        entry.revokedAt === null && (entry.expiresAt === null || entry.expiresAt.getTime() > nowMs),
    );
    const deploying = row.operationStage !== null && row.operationSourceVersion !== null;
    const interrupted = deploying && !leaseHeld(row, now);
    const live =
      row.imageRef && row.runtimeUpstreamUrl && row.sourceVersion && row.deployedAt
        ? { sourceVersion: row.sourceVersion, deployedAt: row.deployedAt.toISOString() }
        : null;
    const operation =
      deploying && !interrupted
        ? {
            stage: row.operationStage!,
            sourceVersion: row.operationSourceVersion!,
            startedAt: (row.operationStartedAt ?? row.updatedAt).toISOString(),
          }
        : null;
    const failure = interrupted
      ? {
          stage: row.operationStage!,
          sourceVersion: row.operationSourceVersion!,
          message: interruptedMessage,
          at: (row.operationLeaseExpiresAt ?? row.updatedAt).toISOString(),
        }
      : row.failureStage && row.failureSourceVersion
        ? {
            stage: row.failureStage,
            sourceVersion: row.failureSourceVersion,
            message: boundFailureMessage(row.lastError || interruptedMessage),
            at: (row.failedAt ?? row.updatedAt).toISOString(),
          }
        : null;
    // Include derived legacy fields so older insider Hosts still parse summaries during rollout.
    const legacyState = live
      ? ("running" as const)
      : operation
        ? ("deploying" as const)
        : failure
          ? ("failed" as const)
          : ("stopped" as const);
    return {
      hostedAppId: row.id,
      appId: row.appId,
      name: row.name,
      appKey: row.appKey,
      url: this.originForAppKey(row.appKey),
      state: legacyState,
      sourceVersion:
        row.sourceVersion ?? row.operationSourceVersion ?? row.failureSourceVersion ?? 1,
      sourceSha256: row.sourceSha256 ?? "0".repeat(64),
      lastError: failure ? failure.message.slice(0, 2_000) : null,
      deployedAt: row.deployedAt ? row.deployedAt.toISOString() : null,
      live,
      operation,
      failure,
      persistentData: row.persistentData,
      envKeys: normalizeEnvKeys(row.envKeys),
      updatedAt: row.updatedAt.toISOString(),
      access: liveAccess.map((entry) => this.#toAccessSummary(row, entry)),
    } as HostedAppSummary;
  }

  /** The app's record, created with nothing live when it has none; counted against the account. */
  async #ensureRow(
    tx: Transaction<ControlPlaneDatabaseSchema>,
    input: { readonly deploymentId: DeploymentId; readonly appId: AppId; readonly name: string },
  ): Promise<{ readonly row: HostedAppRow }> {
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
    if (existing) return { row: existing };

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
    const now = this.#now();
    const id = HostedAppIdSchema.parse(`had_${randomUUID()}`);
    const row = await tx
      .insertInto("hostedApps")
      .values({
        id,
        ownerAccountId: deployment.ownerAccountId,
        deploymentId: input.deploymentId,
        appId: input.appId,
        appKey: generateAppKey(),
        name: input.name,
        state: "stopped",
        sourceVersion: null,
        sourceSha256: null,
        startCommand: null,
        persistentData: false,
        envKeys: JSON.stringify([]),
        sealedEnv: null,
        sealedEdgeSecret: this.#cipher.seal(
          edgeCipherContext(id),
          randomBytes(32).toString("base64url"),
        ),
        sealedShareSecret: this.#cipher.seal(
          shareCipherContext(id),
          randomBytes(32).toString("base64url"),
        ),
        imageRef: null,
        runtimeAppName: null,
        runtimeMachineId: null,
        runtimeVolumeId: null,
        runtimeUpstreamUrl: null,
        operationLeaseId: null,
        operationLeaseExpiresAt: null,
        operationStage: null,
        operationSourceVersion: null,
        operationStartedAt: null,
        failureStage: null,
        failureSourceVersion: null,
        failedAt: null,
        lastError: null,
        deployedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return { row };
  }
}

/** Whether an operation still holds the app: a lease that has not lapsed. */
function leaseHeld(
  row: Pick<HostedAppRow, "operationLeaseId" | "operationLeaseExpiresAt">,
  now: Date,
): boolean {
  return Boolean(
    row.operationLeaseId &&
    row.operationLeaseExpiresAt &&
    row.operationLeaseExpiresAt.getTime() > now.getTime(),
  );
}

/** Frees the app: no lease, no deploy in progress. */
const settledOperation = {
  operationLeaseId: null,
  operationLeaseExpiresAt: null,
  operationStage: null,
  operationSourceVersion: null,
  operationStartedAt: null,
} as const;

/** Nothing live: the gateway admits no request until a deploy answers again. */
const noLive = {
  imageRef: null,
  sourceVersion: null,
  sourceSha256: null,
  startCommand: null,
  runtimeUpstreamUrl: null,
  deployedAt: null,
} as const;

/** Keeps both the leading error headline and the trailing log output within the failure cap. */
function boundFailureMessage(message: string): string {
  if (message.length <= hostedAppMaxFailureMessageBytes) return message;
  const separator = "\n…\n";
  const budget = hostedAppMaxFailureMessageBytes - separator.length;
  const headBudget = Math.floor(budget / 2);
  const tailBudget = budget - headBudget;
  return `${message.slice(0, headBudget)}${separator}${message.slice(-tailBudget)}`;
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
