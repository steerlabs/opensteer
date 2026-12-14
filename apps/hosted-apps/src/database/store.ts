import {
  appAccessLimit,
  applyHostedAppEnvPatch,
  hostedAppMaxFailureMessageBytes,
  type AppHostedKind,
  type AppHostedStage,
  type AppHostedStatus,
  type AppId,
  type DeploymentId,
} from "@opensteer/core";
import {
  HostedAppDeployIdSchema,
  HostedAppIdSchema,
  HostedAppKeySchema,
  hostedAppDefaultMaxAppsPerAccount,
  hostedAppUploadLifetimeSeconds,
  hostedAppShareLink,
  type ControlPlaneAccountId,
  type DeployHostedAppMetadata,
  type HostedAppAccessSummary,
  type HostedAppDeployId,
  type HostedAppId,
  type HostedAppExecRequest,
  type HostedAppKey,
  type HostedAppOperationStatus,
  type HostedAppSummary,
} from "@opensteer/control-plane-protocol";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { sql, type Kysely, type Transaction } from "kysely";
import type { HostedAppSecretCipher } from "../crypto/cipher.js";
import { HostedAppsError } from "../errors.js";
import { hostedAppFlyName } from "../runtime/fly-runtime.js";
import type { HostedAppsEventBus } from "./connection.js";
import type {
  HostedAppsDatabaseSchema,
  PublishedAppAccessRow,
  PublishedAppDeployRow,
  PublishedAppRow,
} from "./tables.js";

const appKeyAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
const appKeyLength = 24;
export const deployLeaseTtlMs = 2 * 60 * 1_000;
const maxStoredLogsBytes = 64 * 1_024;
const activeDeployStatuses = ["preparing", "queued", "building", "starting", "checking"] as const;
const previewRetentionMs = 24 * 60 * 60 * 1000;
const artifactCleanupDelayMs = 60_000;

export type EdgeAdmissionResult =
  | {
      readonly kind: "admitted-static";
      readonly hostedAppId: HostedAppId;
      readonly appKey: HostedAppKey;
      readonly accessId: string;
      readonly staticPrefix: string;
      readonly cookieValue: string;
      readonly expiresAt: Date | null;
    }
  | {
      readonly kind: "admitted-server";
      readonly hostedAppId: HostedAppId;
      readonly appKey: HostedAppKey;
      readonly accessId: string;
      readonly upstreamUrl: string;
      readonly machineId: string;
      readonly edgeSecret: string;
      readonly cookieValue: string;
      readonly expiresAt: Date | null;
    }
  | {
      readonly kind: "starting";
      readonly hostedAppId: HostedAppId;
      readonly appKey: HostedAppKey;
      readonly accessId: string;
      readonly cookieValue: string;
      readonly expiresAt: Date | null;
    }
  | {
      readonly kind: "sleeping";
      readonly hostedAppId: HostedAppId;
      readonly appKey: HostedAppKey;
      readonly accessId: string;
      readonly cookieValue: string;
      readonly expiresAt: Date | null;
    }
  | {
      readonly kind: "unavailable";
      readonly hostedAppId: HostedAppId;
      readonly appKey: HostedAppKey;
      readonly accessId: string;
      readonly cookieValue: string;
      readonly expiresAt: Date | null;
    };

export interface ClaimedDeployJob {
  readonly deploy: PublishedAppDeployRow;
  readonly app: PublishedAppRow;
  readonly edgeSecret: string;
  readonly previousEdgeSecret: string;
  readonly env: Readonly<Record<string, string>>;
  readonly liveEnv: Readonly<Record<string, string>>;
}

export interface HostedAppsStoreOptions {
  readonly edgeCipher: HostedAppSecretCipher;
  /** Absent on read-only `edge` replicas so `edge` can never decrypt user runtime env vars. */
  readonly envCipher?: HostedAppSecretCipher;
  readonly eventBus?: HostedAppsEventBus;
  readonly hostedAppsDomain: string;
  readonly hostedAppsScheme?: "https" | "http";
  readonly hostedAppsPort?: number;
  readonly defaultMaxAppsPerAccount?: number;
  readonly unsharedGraceDays?: number;
  readonly now?: () => Date;
}

export class HostedAppsStore {
  readonly #database: Kysely<HostedAppsDatabaseSchema>;
  readonly #edgeCipher: HostedAppSecretCipher;
  readonly #envCipher: HostedAppSecretCipher | undefined;
  readonly #eventBus: HostedAppsEventBus | undefined;
  readonly #domain: string;
  readonly #scheme: "https" | "http";
  readonly #port: number | undefined;
  readonly #defaultMaxApps: number;
  readonly #unsharedGraceDays: number;
  readonly #now: () => Date;

  constructor(database: Kysely<HostedAppsDatabaseSchema>, options: HostedAppsStoreOptions) {
    this.#database = database;
    this.#edgeCipher = options.edgeCipher;
    this.#envCipher = options.envCipher;
    this.#eventBus = options.eventBus;
    this.#domain = options.hostedAppsDomain.toLowerCase();
    this.#scheme = options.hostedAppsScheme ?? "https";
    this.#port = options.hostedAppsPort;
    this.#defaultMaxApps = options.defaultMaxAppsPerAccount ?? hostedAppDefaultMaxAppsPerAccount;
    this.#unsharedGraceDays = options.unsharedGraceDays ?? 7;
    this.#now = options.now ?? (() => new Date());
  }

  get hostedAppsDomain(): string {
    return this.#domain;
  }

  get defaultMaxAppsPerAccount(): number {
    return this.#defaultMaxApps;
  }

  get unsharedGraceDays(): number {
    return this.#unsharedGraceDays;
  }

  originForAppKey(appKey: string): string {
    const portSuffix = this.#port ? `:${this.#port}` : "";
    return `${this.#scheme}://${appKey}.${this.#domain}${portSuffix}`;
  }

  async listByDeployment(
    accountId: ControlPlaneAccountId,
    deploymentId: DeploymentId,
  ): Promise<HostedAppSummary[]> {
    const rows = await this.#database
      .selectFrom("publishedApps")
      .selectAll()
      .where("deploymentId", "=", deploymentId)
      .where("ownerAccountId", "=", accountId)
      .where("status", "<>", "deleting")
      .orderBy("updatedAt", "desc")
      .execute();
    return this.#hydrateSummaries(rows);
  }

  async getSummary(
    accountId: ControlPlaneAccountId,
    deploymentId: DeploymentId,
    appId: AppId,
  ): Promise<HostedAppSummary | null> {
    const row = await this.#database
      .selectFrom("publishedApps")
      .selectAll()
      .where("deploymentId", "=", deploymentId)
      .where("ownerAccountId", "=", accountId)
      .where("appId", "=", appId)
      .where("status", "<>", "deleting")
      .executeTakeFirst();
    if (!row) return null;
    const [summary] = await this.#hydrateSummaries([row]);
    return summary ?? null;
  }

  async getSummaryById(hostedAppId: HostedAppId): Promise<HostedAppSummary | null> {
    const row = await this.#database
      .selectFrom("publishedApps")
      .selectAll()
      .where("id", "=", hostedAppId)
      .executeTakeFirst();
    if (!row) return null;
    const [summary] = await this.#hydrateSummaries([row]);
    return summary ?? null;
  }

  async getRow(
    accountId: ControlPlaneAccountId,
    deploymentId: DeploymentId,
    appId: AppId,
  ): Promise<PublishedAppRow | null> {
    const row = await this.#database
      .selectFrom("publishedApps")
      .selectAll()
      .where("deploymentId", "=", deploymentId)
      .where("ownerAccountId", "=", accountId)
      .where("appId", "=", appId)
      .executeTakeFirst();
    return row ?? null;
  }

  /** Serialize admission with release changes, without holding a connection during wake or exec. */
  async beginExec(
    accountId: ControlPlaneAccountId,
    deploymentId: DeploymentId,
    appId: AppId,
    request: HostedAppExecRequest,
  ) {
    return this.#database.transaction().execute(async (tx) => {
      const app = await tx
        .selectFrom("publishedApps")
        .selectAll()
        .where("id", "=", request.hostedAppId)
        .where("ownerAccountId", "=", accountId)
        .where("deploymentId", "=", deploymentId)
        .where("appId", "=", appId)
        .where("status", "<>", "deleting")
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!app) throw new HostedAppsError("not_found", "Hosted app was not found");
      if (
        app.kind !== "server" ||
        !app.flyMachineId ||
        !app.flyAppName ||
        !app.liveDeployId ||
        app.liveDeployId !== request.expectedReleaseId ||
        (app.status !== "live" && app.status !== "unshared")
      )
        throw new HostedAppsError(
          "conflict",
          "No matching live server. Inspect the release again.",
        );
      if (app.uploadExpiresAt && app.uploadExpiresAt > this.#now())
        throw new HostedAppsError("conflict", "A release upload is in progress.");
      await assertNoActiveDeploy(tx, app.id);
      const receipt = await tx
        .insertInto("publishedAppExecutions")
        .values({
          publishedAppId: app.id,
          operationId: request.operationId,
          releaseId: app.liveDeployId,
        })
        .onConflict((oc) => oc.doNothing())
        .returning("operationId")
        .executeTakeFirst();
      if (!receipt)
        throw new HostedAppsError(
          "conflict",
          "This command was already admitted. Check its effects before starting another.",
        );
      return {
        app,
        appName: app.flyAppName,
        machineId: app.flyMachineId,
        releaseId: app.liveDeployId,
        edgeSecret: this.#edgeCipher.open(edgeCipherContext(app.id), app.sealedEdgeSecret),
      };
    });
  }

  async finishExec(request: HostedAppExecRequest, exitCode: number) {
    await this.#database
      .updateTable("publishedAppExecutions")
      .set({ finishedAt: this.#now(), exitCode })
      .where("publishedAppId", "=", request.hostedAppId)
      .where("operationId", "=", request.operationId)
      .execute();
  }

  async getLatestDeploy(hostedAppId: HostedAppId): Promise<PublishedAppDeployRow | null> {
    const row = await this.#database
      .selectFrom("publishedAppDeploys")
      .selectAll()
      .where("publishedAppId", "=", hostedAppId)
      .orderBy("createdAt", "desc")
      .limit(1)
      .executeTakeFirst();
    return row ?? null;
  }

  /** Registers an app's cloud record idempotently so a share link can be minted immediately. */
  async register(input: {
    readonly accountId: ControlPlaneAccountId;
    readonly issuedAt: Date;
    readonly deploymentId: DeploymentId;
    readonly appId: AppId;
    readonly name: string;
    readonly kind: AppHostedKind;
    readonly maxApps: number;
  }): Promise<HostedAppSummary> {
    const row = await this.#database.transaction().execute(async (tx) => {
      await lockAccount(tx, input.accountId);
      const revoked = await tx
        .selectFrom("publishedAppAccountRevocations")
        .select("revokedBefore")
        .where("accountId", "=", input.accountId)
        .executeTakeFirst();
      if (revoked && input.issuedAt <= revoked.revokedBefore) {
        throw new HostedAppsError("unauthorized", "Publish authorization was revoked");
      }
      const existing = await tx
        .selectFrom("publishedApps")
        .selectAll()
        .where("deploymentId", "=", input.deploymentId)
        .where("ownerAccountId", "=", input.accountId)
        .where("appId", "=", input.appId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (existing) {
        if (existing.status === "deleting") {
          throw new HostedAppsError(
            "conflict",
            "This app's cloud copy is currently being removed.",
          );
        }
        if (existing.name !== input.name) {
          return tx
            .updateTable("publishedApps")
            .set({ name: input.name, updatedAt: this.#now() })
            .where("id", "=", existing.id)
            .returningAll()
            .executeTakeFirstOrThrow();
        }
        return existing;
      }
      return this.#insertApp(tx, input);
    });
    const [summary] = await this.#hydrateSummaries([row]);
    return summary!;
  }

  /**
   * Reserves the app's one upload slot. A reservation made for a Home operation may be made again
   * for that same operation (a publisher that crashed after reserving retries at once), but never
   * once the operation reached the service or was cancelled.
   */
  async reserveUpload(input: {
    readonly accountId: ControlPlaneAccountId;
    readonly deploymentId: DeploymentId;
    readonly appId: AppId;
    readonly hostedAppId: HostedAppId;
    readonly operationId?: string;
  }): Promise<string> {
    const now = this.#now();
    const uploadId = randomUUID();
    const operationId = input.operationId ?? null;
    const reserved = await this.#database.transaction().execute(async (tx) => {
      await lockAccount(tx, input.accountId);
      if (operationId) {
        const recorded = await this.#operationRecord(tx, input, input.hostedAppId, operationId);
        if (recorded)
          return {
            refused:
              operationRefusal(recorded) ??
              "This publish already reached the service. Read its operation instead.",
          };
      }
      const row = await tx
        .updateTable("publishedApps")
        .set({
          uploadId,
          uploadOperationId: operationId,
          uploadExpiresAt: new Date(now.getTime() + hostedAppUploadLifetimeSeconds * 1_000),
        })
        .where("id", "=", input.hostedAppId)
        .where("deploymentId", "=", input.deploymentId)
        .where("ownerAccountId", "=", input.accountId)
        .where("appId", "=", input.appId)
        .where("status", "<>", "deleting")
        .where((eb) =>
          eb.or([
            eb("uploadExpiresAt", "is", null),
            eb("uploadExpiresAt", "<=", now),
            ...(operationId ? [eb("uploadOperationId", "=", operationId)] : []),
          ]),
        )
        .returning("id")
        .executeTakeFirst();
      // The update locks this app. Roll it back completely if maintenance won the race.
      if (row && (await executing(tx, row.id)))
        throw new HostedAppsError("conflict", "A server command may still be running.");
      return row ? { uploadId } : { refused: "This app is unavailable for a new upload" };
    });
    if ("refused" in reserved) throw new HostedAppsError("conflict", reserved.refused);
    return reserved.uploadId;
  }

  /** Whether the service already holds this operation: fenced, or a recorded attempt. */
  async #operationRecord(
    db: Kysely<HostedAppsDatabaseSchema> | Transaction<HostedAppsDatabaseSchema>,
    owner: {
      readonly accountId: ControlPlaneAccountId;
      readonly deploymentId: DeploymentId;
      readonly appId: AppId;
    },
    hostedAppId: HostedAppId | null,
    operationId: string,
  ): Promise<
    | { readonly kind: "fenced"; readonly createdAt: Date }
    | { readonly kind: "attempt"; readonly deploy: PublishedAppDeployRow }
    | null
  > {
    const fence = await db
      .selectFrom("publishedAppOperationFences")
      .select("createdAt")
      .where("ownerAccountId", "=", owner.accountId)
      .where("deploymentId", "=", owner.deploymentId)
      .where("appId", "=", owner.appId)
      .where("operationId", "=", operationId)
      .executeTakeFirst();
    if (fence) return { kind: "fenced", createdAt: fence.createdAt };
    if (!hostedAppId) return null;
    const deploy = await db
      .selectFrom("publishedAppDeploys")
      .selectAll()
      .where("publishedAppId", "=", hostedAppId)
      .where("operationId", "=", operationId)
      .executeTakeFirst();
    return deploy ? { kind: "attempt", deploy } : null;
  }

  /** What a request for this deploy asks for, keyed so env values never appear in it. */
  #requestDigest(hostedAppId: HostedAppId, metadata: DeployHostedAppMetadata): string {
    const server = metadata.kind === "server" ? metadata : null;
    const env = Object.entries(server?.env ?? {}).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    return createHash("sha256")
      .update(
        JSON.stringify([
          metadata.kind,
          metadata.sourceVersion,
          metadata.sourceSha256,
          server?.startCommand ?? null,
          server?.persistentData ?? null,
          ...(server?.previewOnly ? ["preview", server.previewOnly] : []),
          ...(server?.fromPreview ? ["promote", server.fromPreview] : []),
          ...(metadata.reuse ? [metadata.reuse.id, metadata.reuse.expectedCurrentId] : []),
          env.length
            ? this.#requireEnvCipher().digest(envCipherContext(hostedAppId), JSON.stringify(env))
            : null,
        ]),
      )
      .digest("hex");
  }

  /**
   * Records an attempt and its immutable storage paths before the publisher writes to R2. A
   * request naming an attempt the service already recorded returns that attempt (`replayed`) and
   * writes nothing; one naming a fenced attempt, or the same attempt with other contents, is
   * refused.
   */
  async prepareDeploy(input: {
    readonly accountId: ControlPlaneAccountId;
    readonly deploymentId: DeploymentId;
    readonly uploadId: string;
    readonly metadata: DeployHostedAppMetadata;
  }): Promise<{
    readonly preparation: PublishedAppDeployRow;
    readonly replayed: boolean;
    /** A replay released this request's own reservation, so its staged upload is unused. */
    readonly released: boolean;
  }> {
    const now = this.#now();
    const { metadata, uploadId } = input;
    const expectedAppId = metadata.expectedHostedAppId;
    if (!expectedAppId) throw new HostedAppsError("not_found", "Hosted app was not found");
    const owner = { ...input, appId: metadata.appId };
    const prepared = await this.#database.transaction().execute(async (tx) => {
      await lockAccount(tx, input.accountId);
      const app = await tx
        .selectFrom("publishedApps")
        .selectAll()
        .where("id", "=", expectedAppId)
        .where("deploymentId", "=", input.deploymentId)
        .where("ownerAccountId", "=", input.accountId)
        .where("appId", "=", metadata.appId)
        .where("status", "<>", "deleting")
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!app)
        throw new HostedAppsError("not_found", "Hosted app was removed before deploy began");
      const operationId = metadata.operationId ?? null;
      const requestDigest = operationId ? this.#requestDigest(app.id, metadata) : null;
      if (operationId) {
        const recorded = await this.#operationRecord(tx, owner, app.id, operationId);
        if (recorded) {
          // Release this request's reservation only when it was made for this operation and is
          // not the recorded attempt's own upload, which that attempt may still be preparing.
          const released =
            app.uploadId === uploadId &&
            app.uploadOperationId === operationId &&
            !(recorded.kind === "attempt" && recorded.deploy.id === deployIdForUpload(uploadId));
          if (released)
            await tx
              .updateTable("publishedApps")
              .set({ uploadId: null, uploadOperationId: null, uploadExpiresAt: null })
              .where("id", "=", app.id)
              .execute();
          const refusal = operationRefusal(recorded);
          if (refusal) return { refused: refusal };
          if (recorded.kind !== "attempt" || recorded.deploy.requestDigest !== requestDigest)
            return {
              refused: "This publish already sent different contents. Start a new publish instead.",
            };
          return { preparation: recorded.deploy, replayed: true, released };
        }
      }
      const server = metadata.kind === "server" ? metadata : null;
      if (metadata.reuse || server?.fromPreview) {
        if (app.uploadExpiresAt && app.uploadExpiresAt > now)
          throw new HostedAppsError("conflict", "Another publish is uploading");
        // Reuse reserves and prepares in one transaction. No upload URL leaves the service.
        await tx
          .updateTable("publishedApps")
          .where("id", "=", app.id)
          .set({
            uploadId,
            uploadOperationId: operationId,
            uploadExpiresAt: new Date(now.getTime() + hostedAppUploadLifetimeSeconds * 1000),
          })
          .execute();
      } else {
        if (app.uploadOperationId !== null && app.uploadOperationId !== operationId)
          throw new HostedAppsError("conflict", "This app upload belongs to another publish");
        assertUpload(app, uploadId, now);
      }
      await assertNoActiveDeploy(tx, app.id);

      const reuse = metadata.reuse;
      let release: PublishedAppDeployRow | undefined;
      if (reuse) {
        if (
          !operationId ||
          app.liveDeployId !== reuse.expectedCurrentId ||
          (app.liveDeployId !== reuse.id && app.previousDeployId !== reuse.id)
        )
          throw new HostedAppsError("conflict", "The hosted release changed. Inspect it again.");
        release = await tx
          .selectFrom("publishedAppDeploys")
          .selectAll()
          .where("publishedAppId", "=", app.id)
          .where("id", "=", HostedAppDeployIdSchema.parse(reuse.id))
          .where("status", "=", "succeeded")
          .executeTakeFirst();
        if (
          !release ||
          release.sourceVersion !== metadata.sourceVersion ||
          release.sourceSha256 !== metadata.sourceSha256 ||
          release.kind !== metadata.kind ||
          (server
            ? !release.imageRef || !release.archiveKey || !release.startCommand
            : !release.staticPrefix) ||
          server?.persistentData !== undefined ||
          server?.env !== undefined
        )
          throw new HostedAppsError(
            "conflict",
            "The selected release is unavailable or the request changed its configuration.",
          );
      }
      if (server?.fromPreview) {
        release = await tx
          .selectFrom("publishedAppDeploys")
          .selectAll()
          .where("publishedAppId", "=", app.id)
          .where("operationId", "=", server.fromPreview)
          .where("previewCommand", "is not", null)
          .where("status", "=", "succeeded")
          .where("finishedAt", ">", new Date(now.getTime() - previewRetentionMs))
          .executeTakeFirst();
        if (
          !release?.archiveKey ||
          !release.imageRef ||
          release.previewBaseId !== app.liveDeployId ||
          release.sourceVersion !== metadata.sourceVersion ||
          release.sourceSha256 !== metadata.sourceSha256 ||
          release.startCommand !== server.startCommand
        )
          throw new HostedAppsError(
            "conflict",
            "This preview expired or the app changed. Preview it again.",
          );
      }
      const nextEnv =
        server && !server.previewOnly ? applyHostedAppEnvPatch(this.#openEnv(app), server.env) : {};
      const id = deployIdForUpload(uploadId);
      const preparation = await tx
        .insertInto("publishedAppDeploys")
        .values({
          id,
          publishedAppId: app.id,
          kind: metadata.kind,
          sourceVersion: metadata.sourceVersion,
          sourceSha256: metadata.sourceSha256,
          operationId,
          requestDigest,
          previewCommand: server?.previewOnly ?? null,
          previewBaseId: server?.previewOnly ? app.liveDeployId : null,
          imageRef: release?.imageRef ?? null,
          archiveKey:
            release?.archiveKey ??
            (server ? "archives/" + app.id + "/" + uploadId + ".tar.gz" : null),
          staticPrefix:
            release?.staticPrefix ?? (server ? null : "static/" + app.id + "/" + uploadId + "/"),
          startCommand: release?.startCommand ?? server?.startCommand ?? null,
          persistentData:
            (reuse ? release?.persistentData : undefined) ??
            (server ? (server.persistentData ?? app.persistentData) : false),
          sealedEnvSnapshot: Object.keys(nextEnv).length
            ? this.#requireEnvCipher().seal(envCipherContext(app.id), JSON.stringify(nextEnv))
            : null,
          status: "preparing",
          cancelRequestedAt: null,
          removeIfNeverLive: false,
          workerId: null,
          leaseExpiresAt: new Date(now.getTime() + hostedAppUploadLifetimeSeconds * 1_000),
          errorStage: null,
          errorMessage: null,
          buildLogs: null,
          createdAt: now,
          startedAt: now,
          finishedAt: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return { preparation, replayed: false, released: false };
    });
    if ("refused" in prepared) throw new HostedAppsError("conflict", prepared.refused);
    return prepared;
  }

  /** One attempt by the Home's operation ID, or null when the service never saw it. */
  async getOperation(input: {
    readonly accountId: ControlPlaneAccountId;
    readonly deploymentId: DeploymentId;
    readonly appId: AppId;
    readonly operationId: string;
  }): Promise<HostedAppOperationStatus | null> {
    return this.#operationStatus(this.#database, input, input.operationId);
  }

  async #operationStatus(
    db: Kysely<HostedAppsDatabaseSchema> | Transaction<HostedAppsDatabaseSchema>,
    owner: {
      readonly accountId: ControlPlaneAccountId;
      readonly deploymentId: DeploymentId;
      readonly appId: AppId;
    },
    operationId: string,
  ): Promise<HostedAppOperationStatus | null> {
    const app = await db
      .selectFrom("publishedApps")
      .select(["id", "status", "liveDeployId"])
      .where("deploymentId", "=", owner.deploymentId)
      .where("ownerAccountId", "=", owner.accountId)
      .where("appId", "=", owner.appId)
      .executeTakeFirst();
    const recorded = await this.#operationRecord(db, owner, app?.id ?? null, operationId);
    if (!recorded) return null;
    if (recorded.kind === "fenced")
      return {
        operationId,
        state: "cancelled",
        terminal: true,
        live: false,
        kind: null,
        sourceVersion: null,
        sourceSha256: null,
        cancelling: false,
        failure: null,
        createdAt: recorded.createdAt.toISOString(),
        finishedAt: recorded.createdAt.toISOString(),
      };
    const { deploy } = recorded;
    const terminal =
      deploy.status === "succeeded" || deploy.status === "failed" || deploy.status === "cancelled";
    return {
      operationId,
      ...(deploy.previewCommand ? { previewOnly: true } : {}),
      state: deploy.status,
      terminal,
      // Exactly the release links serve: never an archived or removed app's, never a superseded one.
      live:
        app?.liveDeployId === deploy.id && app.status !== "deleting" && app.status !== "archived",
      kind: deploy.kind,
      sourceVersion: deploy.sourceVersion,
      sourceSha256: deploy.sourceSha256,
      cancelling: !terminal && deploy.cancelRequestedAt !== null,
      failure:
        deploy.status === "failed"
          ? {
              stage: deploy.errorStage ?? "building",
              message: deploy.errorMessage ?? "Deploy failed.",
            }
          : null,
      createdAt: deploy.createdAt.toISOString(),
      finishedAt: deploy.finishedAt ? deploy.finishedAt.toISOString() : null,
    };
  }

  /** Promotes prepared files or releases a prepared archive to the build queue. */
  async commitPreparedDeploy(
    preparation: PublishedAppDeployRow,
    uploadId: string,
    name: string,
  ): Promise<HostedAppSummary> {
    const now = this.#now();
    const row = await this.#database.transaction().execute(async (tx) => {
      const app = await tx
        .selectFrom("publishedApps")
        .selectAll()
        .where("id", "=", preparation.publishedAppId)
        .where("status", "<>", "deleting")
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!app)
        throw new HostedAppsError("not_found", "Hosted app was removed before deploy finished");
      assertUpload(app, uploadId, now);

      const staticDeploy = preparation.kind === "static";
      const retireRuntime = staticDeploy && Boolean(app.flyMachineId);
      const transitioned = await tx
        .updateTable("publishedAppDeploys")
        .set({
          status: staticDeploy ? "succeeded" : "queued",
          workerId: staticDeploy ? "inline-static" : null,
          startedAt: staticDeploy ? preparation.startedAt : null,
          finishedAt: staticDeploy ? now : null,
          leaseExpiresAt: null,
          cleanupFlyAppName: retireRuntime ? app.flyAppName : null,
          cleanupFlyMachineId: retireRuntime ? app.flyMachineId : null,
          cleanupFlyVolumeId: null,
        })
        .where("id", "=", preparation.id)
        .where("status", "=", "preparing")
        .where("cancelRequestedAt", "is", null)
        .where("leaseExpiresAt", ">", now)
        .returning("id")
        .executeTakeFirst();
      if (!transitioned)
        throw new HostedAppsError("conflict", "This app publish expired or was cancelled");

      return tx
        .updateTable("publishedApps")
        .set({
          name,
          uploadId: null,
          uploadOperationId: null,
          uploadExpiresAt: null,
          updatedAt: now,
          ...(staticDeploy
            ? {
                kind: "static",
                status: "live",
                liveVersion: preparation.sourceVersion,
                liveSha256: preparation.sourceSha256,
                previousDeployId:
                  app.liveSha256 === preparation.sourceSha256 && app.kind === "static"
                    ? app.previousDeployId
                    : app.liveDeployId,
                liveDeployId: preparation.id,
                liveStaticPrefix: preparation.staticPrefix,
                liveImageRef: null,
                liveStartCommand: null,
                sourceArchiveKey: null,
                persistentData: false,
                // A static release leaves the app's disk detached.
                flyMachineId: null,
                flyUpstreamUrl: null,
                unsharedAt: null,
                archivedAt: null,
                deployedAt: now,
              }
            : {}),
        })
        .where("id", "=", app.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    });
    // Also notify the local event bus, which can run without a Postgres listener.
    if (preparation.kind === "static") {
      await this.#notify({ type: "app.updated", hostedAppId: row.id, appKey: row.appKey });
    } else {
      await this.#notify({ type: "deploy.queued", deployId: preparation.id, hostedAppId: row.id });
    }
    const [summary] = await this.#hydrateSummaries([row]);
    return summary!;
  }

  async failPreparedDeploy(
    preparation: PublishedAppDeployRow,
    uploadId: string,
    message: string,
  ): Promise<void> {
    const now = this.#now();
    const notifyDeletion = await this.#database.transaction().execute(async (tx) => {
      const app = await tx
        .selectFrom("publishedApps")
        .select(["id", "appKey", "uploadId", "status", "liveVersion"])
        .where("id", "=", preparation.publishedAppId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!app) return null;
      const deploy = await tx
        .updateTable("publishedAppDeploys")
        .set({
          status: sql`case when cancel_requested_at is null then 'failed' else 'cancelled' end`,
          // R2 can finish a submitted write after the publisher stops waiting for it.
          leaseExpiresAt: new Date(now.getTime() + artifactCleanupDelayMs),
          errorStage: "building",
          errorMessage: boundFailureMessage(message),
          finishedAt: now,
        })
        .where("id", "=", preparation.id)
        .where("status", "=", "preparing")
        .returning(["status", "removeIfNeverLive"])
        .executeTakeFirst();
      if (!deploy) return null;

      const deleting =
        app.status === "deleting" ||
        (deploy.status === "cancelled" &&
          deploy.removeIfNeverLive &&
          app.liveVersion === null &&
          app.status === "draft");
      await tx
        .updateTable("publishedApps")
        .set({
          ...(deleting ? { status: "deleting" } : {}),
          ...(app.uploadId === uploadId
            ? { uploadId: null, uploadOperationId: null, uploadExpiresAt: null }
            : {}),
          updatedAt: now,
        })
        .where("id", "=", app.id)
        .execute();
      return deleting ? app : null;
    });
    if (notifyDeletion) {
      await this.#notify({
        type: "app.deleting",
        hostedAppId: notifyDeletion.id,
        appKey: notifyDeletion.appKey,
      });
    }
  }

  /**
   * Immediately requests cancellation of any active deploy for this app.
   * - If the deploy is still `queued`, cancels it synchronously in the same transaction.
   * - If running (`building` / `starting` / `checking`), sets `cancel_requested_at` and
   *   fires `NOTIFY` so the worker aborts the BuildKit/Fly process promptly.
   * - When `removeIfNeverLive` is true and nothing has ever gone live, cleans up immediately
   *   (for queued deploys) or marks for teardown as soon as the worker aborts.
   */
  async cancelActiveDeploy(input: {
    readonly accountId: ControlPlaneAccountId;
    readonly deploymentId: DeploymentId;
    readonly appId: AppId;
    readonly removeIfNeverLive?: boolean;
    /** Cancels only this attempt, fencing it when it has not arrived yet. */
    readonly operationId?: string;
  }): Promise<{
    readonly cancelled: boolean;
    readonly removed: boolean;
    readonly summary: HostedAppSummary | null;
    readonly operation?: HostedAppOperationStatus | null;
  }> {
    const result = await this.#cancelActiveDeploy(input);
    if (!input.operationId) return result;
    return {
      ...result,
      operation: await this.#operationStatus(this.#database, input, input.operationId),
    };
  }

  async #cancelActiveDeploy(input: {
    readonly accountId: ControlPlaneAccountId;
    readonly deploymentId: DeploymentId;
    readonly appId: AppId;
    readonly removeIfNeverLive?: boolean;
    readonly operationId?: string;
  }): Promise<{
    readonly cancelled: boolean;
    readonly removed: boolean;
    readonly summary: HostedAppSummary | null;
  }> {
    const now = this.#now();
    const outcome = await this.#database.transaction().execute(async (tx) => {
      // A deploy records its attempt under the same lock, so the fence and the attempt never race.
      if (input.operationId) await lockAccount(tx, input.accountId);
      const app = await tx
        .selectFrom("publishedApps")
        .selectAll()
        .where("deploymentId", "=", input.deploymentId)
        .where("ownerAccountId", "=", input.accountId)
        .where("appId", "=", input.appId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (input.operationId) {
        const named = app
          ? await tx
              .selectFrom("publishedAppDeploys")
              .select(["id", "status"])
              .where("publishedAppId", "=", app.id)
              .where("operationId", "=", input.operationId)
              .forNoKeyUpdate()
              .executeTakeFirst()
          : undefined;
        if (!named) {
          // Not arrived yet, perhaps before the app's cloud record exists: fence it for the Home's
          // app, so a request still on its way can never start it.
          await tx
            .insertInto("publishedAppOperationFences")
            .values({
              ownerAccountId: input.accountId,
              deploymentId: input.deploymentId,
              appId: input.appId,
              operationId: input.operationId,
              createdAt: now,
            })
            .onConflict((oc) =>
              oc.columns(["ownerAccountId", "deploymentId", "appId", "operationId"]).doNothing(),
            )
            .execute();
        }
        // Only the named operation's own reservation is released.
        if (app?.uploadId && app.uploadOperationId === input.operationId)
          await tx
            .updateTable("publishedApps")
            .set({ uploadId: null, uploadOperationId: null, uploadExpiresAt: null })
            .where("id", "=", app.id)
            .execute();
        if (!app || app.status === "deleting") return { kind: "missing" as const };
        if (!named || !(activeDeployStatuses as readonly string[]).includes(named.status))
          return { kind: "none" as const, app };
      } else {
        if (!app || app.status === "deleting") return { kind: "missing" as const };
        if (app.uploadId)
          await tx
            .updateTable("publishedApps")
            .set({ uploadId: null, uploadOperationId: null, uploadExpiresAt: null })
            .where("id", "=", app.id)
            .execute();
      }
      const active = await tx
        .selectFrom("publishedAppDeploys")
        .selectAll()
        .where("publishedAppId", "=", app.id)
        .where("status", "in", [...activeDeployStatuses])
        .$if(input.operationId !== undefined, (query) =>
          query.where("operationId", "=", input.operationId!),
        )
        .orderBy("createdAt", "desc")
        .forNoKeyUpdate()
        .executeTakeFirst();

      if (!active) {
        if (
          input.removeIfNeverLive &&
          app.liveVersion === null &&
          app.status === "draft" &&
          !input.operationId
        ) {
          await revokeAppAccess(tx, [app.id], now);
          const deleting = await tx
            .updateTable("publishedApps")
            .set({ status: "deleting", updatedAt: now })
            .where("id", "=", app.id)
            .returningAll()
            .executeTakeFirstOrThrow();
          return { kind: "marked-deleting" as const, app: deleting };
        }
        return { kind: "none" as const, app };
      }

      if (active.status === "queued") {
        await tx
          .updateTable("publishedAppDeploys")
          .set({
            status: "cancelled",
            cancelRequestedAt: now,
            removeIfNeverLive: Boolean(input.removeIfNeverLive),
            finishedAt: now,
          })
          .where("id", "=", active.id)
          .execute();
        if (input.removeIfNeverLive && app.liveVersion === null && app.status === "draft") {
          await revokeAppAccess(tx, [app.id], now);
          const deleting = await tx
            .updateTable("publishedApps")
            .set({ status: "deleting", updatedAt: now })
            .where("id", "=", app.id)
            .returningAll()
            .executeTakeFirstOrThrow();
          return { kind: "cancelled-and-deleting" as const, app: deleting, deployId: active.id };
        }
        return { kind: "cancelled-queued" as const, app, deployId: active.id };
      }

      // The publisher or build worker stops the current attempt after notification.
      await tx
        .updateTable("publishedAppDeploys")
        .set({
          cancelRequestedAt: active.cancelRequestedAt ?? now,
          removeIfNeverLive: active.removeIfNeverLive || Boolean(input.removeIfNeverLive),
        })
        .where("id", "=", active.id)
        .execute();
      if (input.removeIfNeverLive && app.liveVersion === null && app.status === "draft") {
        await revokeAppAccess(tx, [app.id], now);
      }
      return { kind: "cancelling-running" as const, app, deployId: active.id };
    });

    if (outcome.kind === "missing") {
      return { cancelled: false, removed: true, summary: null };
    }
    if (outcome.kind === "none") {
      const [summary] = await this.#hydrateSummaries([outcome.app]);
      return { cancelled: false, removed: false, summary: summary ?? null };
    }
    if (outcome.kind === "marked-deleting" || outcome.kind === "cancelled-and-deleting") {
      await this.#notify({
        type: "access.revoked",
        hostedAppId: outcome.app.id,
        appKey: outcome.app.appKey,
      });
      await this.#notify({
        type: "app.deleting",
        hostedAppId: outcome.app.id,
        appKey: outcome.app.appKey,
      });
      return {
        cancelled: outcome.kind === "cancelled-and-deleting",
        removed: true,
        summary: null,
      };
    }
    if (outcome.kind === "cancelled-queued") {
      await this.#notify({
        type: "app.updated",
        hostedAppId: outcome.app.id,
        appKey: outcome.app.appKey,
      });
      const [summary] = await this.#hydrateSummaries([outcome.app]);
      return { cancelled: true, removed: false, summary: summary ?? null };
    }
    await this.#notify({
      type: "deploy.cancelled",
      deployId: outcome.deployId,
      hostedAppId: outcome.app.id,
    });
    if (
      input.removeIfNeverLive &&
      outcome.app.liveVersion === null &&
      outcome.app.status === "draft"
    ) {
      await this.#notify({
        type: "access.revoked",
        hostedAppId: outcome.app.id,
        appKey: outcome.app.appKey,
      });
    }
    const [summary] = await this.#hydrateSummaries([outcome.app]);
    return { cancelled: true, removed: false, summary: summary ?? null };
  }

  /**
   * Marks an app for deletion immediately — NEVER returns 409 during an active deploy!
   * Revokes all share links fail-closed, cancels any active deploy, and notifies the
   * worker + edge immediately.
   */
  async markDeleting(input: {
    readonly accountId: ControlPlaneAccountId;
    readonly deploymentId: DeploymentId;
    readonly appId: AppId;
  }): Promise<{
    readonly app: PublishedAppRow | null;
    readonly activeDeployIds: HostedAppDeployId[];
  }> {
    const now = this.#now();
    const result = await this.#database.transaction().execute(async (tx) => {
      const app = await tx
        .selectFrom("publishedApps")
        .selectAll()
        .where("deploymentId", "=", input.deploymentId)
        .where("ownerAccountId", "=", input.accountId)
        .where("appId", "=", input.appId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!app) return { app: null, activeDeployIds: [] as HostedAppDeployId[] };
      const activeDeploys = await tx
        .updateTable("publishedAppDeploys")
        .set({
          cancelRequestedAt: now,
          removeIfNeverLive: true,
        })
        .where("publishedAppId", "=", app.id)
        .where("status", "in", [...activeDeployStatuses])
        .returning("id")
        .execute();
      await revokeAppAccess(tx, [app.id], now);
      const updated = await tx
        .updateTable("publishedApps")
        .set({ status: "deleting", updatedAt: now })
        .where("id", "=", app.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return { app: updated, activeDeployIds: activeDeploys.map((d) => d.id) };
    });

    if (result.app) {
      await this.#notify({
        type: "access.revoked",
        hostedAppId: result.app.id,
        appKey: result.app.appKey,
      });
      for (const deployId of result.activeDeployIds) {
        await this.#notify({
          type: "deploy.cancelled",
          deployId,
          hostedAppId: result.app.id,
        });
      }
      await this.#notify({
        type: "app.deleting",
        hostedAppId: result.app.id,
        appKey: result.app.appKey,
      });
    }
    return result;
  }

  /** Marks every app owned by an account being deleted for immediate revocation & teardown. */
  async markAllDeletingForAccount(accountId: ControlPlaneAccountId): Promise<PublishedAppRow[]> {
    const now = this.#now();
    const { apps, activeDeploys } = await this.#database.transaction().execute(async (tx) => {
      await lockAccount(tx, accountId);
      await tx
        .insertInto("publishedAppAccountRevocations")
        .values({ accountId, revokedBefore: now })
        .onConflict((conflict) => conflict.column("accountId").doUpdateSet({ revokedBefore: now }))
        .execute();
      const rows = await tx
        .selectFrom("publishedApps")
        .selectAll()
        .where("ownerAccountId", "=", accountId)
        .orderBy("id")
        .forNoKeyUpdate()
        .execute();
      if (rows.length === 0)
        return { apps: [] as PublishedAppRow[], activeDeploys: [] as PublishedAppDeployRow[] };
      const ids = rows.map((r) => r.id);
      const active = await tx
        .selectFrom("publishedAppDeploys")
        .selectAll()
        .where("publishedAppId", "in", ids)
        .where("status", "in", [...activeDeployStatuses])
        .orderBy("id")
        .forNoKeyUpdate()
        .execute();
      if (active.length > 0) {
        await tx
          .updateTable("publishedAppDeploys")
          .set({ cancelRequestedAt: now, removeIfNeverLive: true })
          .where(
            "id",
            "in",
            active.map(({ id }) => id),
          )
          .execute();
      }
      await revokeAppAccess(tx, ids, now);
      const updated = await tx
        .updateTable("publishedApps")
        .set({ status: "deleting", updatedAt: now })
        .where("id", "in", ids)
        .returningAll()
        .execute();
      return { apps: updated, activeDeploys: active };
    });

    for (const app of apps) {
      await this.#notify({ type: "access.revoked", hostedAppId: app.id, appKey: app.appKey });
      await this.#notify({ type: "app.deleting", hostedAppId: app.id, appKey: app.appKey });
    }
    for (const deploy of activeDeploys) {
      await this.#notify({
        type: "deploy.cancelled",
        deployId: deploy.id,
        hostedAppId: deploy.publishedAppId,
      });
    }
    return apps;
  }

  async deleteAppRow(hostedAppId: HostedAppId): Promise<void> {
    await this.#database.deleteFrom("publishedApps").where("id", "=", hostedAppId).execute();
  }

  async listDeletingApps(): Promise<PublishedAppRow[]> {
    return this.#database
      .selectFrom("publishedApps")
      .selectAll()
      .where("status", "=", "deleting")
      .execute();
  }

  async hasPendingDeployCleanup(hostedAppId: HostedAppId): Promise<boolean> {
    const row = await this.#database
      .selectFrom("publishedAppDeploys")
      .select("id")
      .where("publishedAppId", "=", hostedAppId)
      .where((eb) =>
        eb.or([
          eb("status", "in", ["preparing", "building", "starting", "checking"]),
          eb("leaseExpiresAt", ">", this.#now()),
        ]),
      )
      .limit(1)
      .executeTakeFirst();
    return Boolean(row || (await executing(this.#database, hostedAppId)));
  }

  /** Claims the next queued server deploy using `FOR UPDATE SKIP LOCKED`. */
  async claimNextQueuedDeploy(workerId: string): Promise<ClaimedDeployJob | null> {
    const now = this.#now();
    const leaseUntil = new Date(now.getTime() + deployLeaseTtlMs);
    const claimed = await this.#database.transaction().execute(async (tx) => {
      const app = await tx
        .selectFrom("publishedApps")
        .selectAll()
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom("publishedAppDeploys")
              .select("id")
              .whereRef("publishedAppId", "=", "publishedApps.id")
              .where("status", "=", "queued"),
          ),
        )
        .orderBy("updatedAt", "asc")
        .limit(1)
        .forNoKeyUpdate()
        .skipLocked()
        .executeTakeFirst();
      if (!app) return null;
      const next = await tx
        .selectFrom("publishedAppDeploys")
        .selectAll()
        .where("publishedAppId", "=", app.id)
        .where("status", "=", "queued")
        .orderBy("createdAt", "asc")
        .limit(1)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!next) return null;
      if (app.status === "deleting" || next.cancelRequestedAt !== null) {
        await tx
          .updateTable("publishedAppDeploys")
          .set({ status: "cancelled", finishedAt: now })
          .where("id", "=", next.id)
          .execute();
        return null;
      }

      const deploy = await tx
        .updateTable("publishedAppDeploys")
        .set({
          status: "building",
          workerId,
          startedAt: now,
          leaseExpiresAt: leaseUntil,
        })
        .where("id", "=", next.id)
        .returningAll()
        .executeTakeFirstOrThrow();

      return { deploy, app };
    });

    if (!claimed) return null;
    const previousEdgeSecret = this.#edgeCipher.open(
      edgeCipherContext(claimed.app.id),
      claimed.app.sealedEdgeSecret,
    );
    const env = claimed.deploy.sealedEnvSnapshot
      ? (JSON.parse(
          this.#requireEnvCipher().open(
            envCipherContext(claimed.app.id),
            claimed.deploy.sealedEnvSnapshot,
          ),
        ) as Record<string, string>)
      : {};
    const liveEnv = this.#openEnv(claimed.app);
    return {
      deploy: claimed.deploy,
      app: claimed.app,
      // Stale admissions must never be able to reach an uncommitted in-place update.
      edgeSecret: randomBytes(32).toString("base64url"),
      previousEdgeSecret,
      env,
      liveEnv,
    };
  }

  async renewDeployLease(
    deployId: HostedAppDeployId,
    workerId: string,
  ): Promise<{
    readonly held: boolean;
    readonly cancelRequested: boolean;
    readonly removeIfNeverLive: boolean;
  }> {
    const now = this.#now();
    const row = await this.#database
      .updateTable("publishedAppDeploys")
      .set({ leaseExpiresAt: new Date(now.getTime() + deployLeaseTtlMs) })
      .where("id", "=", deployId)
      .where("workerId", "=", workerId)
      .where("status", "in", ["building", "starting", "checking"])
      .where("leaseExpiresAt", ">", now)
      .returning(["cancelRequestedAt", "removeIfNeverLive"])
      .executeTakeFirst();
    if (!row) return { held: false, cancelRequested: false, removeIfNeverLive: false };
    return {
      held: true,
      cancelRequested: row.cancelRequestedAt !== null,
      removeIfNeverLive: row.removeIfNeverLive,
    };
  }

  async setDeployStage(
    deployId: HostedAppDeployId,
    workerId: string,
    stage: "building" | "starting" | "checking",
  ): Promise<boolean> {
    const now = this.#now();
    const res = await this.#database
      .updateTable("publishedAppDeploys")
      .set({
        status: stage,
        leaseExpiresAt: new Date(now.getTime() + deployLeaseTtlMs),
      })
      .where("id", "=", deployId)
      .where("workerId", "=", workerId)
      .where("cancelRequestedAt", "is", null)
      .where("status", "in", ["building", "starting", "checking"])
      .where("leaseExpiresAt", ">", now)
      .executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async recordFlyResources(
    hostedAppId: HostedAppId,
    deployId: HostedAppDeployId,
    workerId: string,
    resources: {
      readonly flyAppName?: string | null;
      readonly flyMachineId?: string | null;
      readonly flyVolumeId?: string | null;
    },
  ): Promise<boolean> {
    const now = this.#now();
    const updated = await this.#database
      .updateTable("publishedApps")
      .set({
        ...(resources.flyAppName !== undefined ? { flyAppName: resources.flyAppName } : {}),
        ...(resources.flyMachineId !== undefined ? { flyMachineId: resources.flyMachineId } : {}),
        ...(resources.flyVolumeId !== undefined ? { flyVolumeId: resources.flyVolumeId } : {}),
        updatedAt: now,
      })
      .where("id", "=", hostedAppId)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("publishedAppDeploys")
            .select("id")
            .whereRef("publishedAppId", "=", "publishedApps.id")
            .where("id", "=", deployId)
            .where("workerId", "=", workerId)
            .where("status", "in", ["building", "starting", "checking"])
            .where("leaseExpiresAt", ">", now),
        ),
      )
      .executeTakeFirst();
    return Number(updated.numUpdatedRows ?? 0n) > 0;
  }

  async recordFlyReplacement(
    deployId: HostedAppDeployId,
    workerId: string,
    resources: {
      readonly flyAppName: string | null;
      readonly flyMachineId: string | null;
      readonly flyVolumeId: string | null;
    },
  ): Promise<boolean> {
    // Until promotion, the deploy owns the replacement and the app owns the serving Machine.
    const updated = await this.#database
      .updateTable("publishedAppDeploys")
      .set({
        cleanupFlyAppName: resources.flyAppName,
        cleanupFlyMachineId: resources.flyMachineId,
        cleanupFlyVolumeId: resources.flyVolumeId,
      })
      .where("id", "=", deployId)
      .where("workerId", "=", workerId)
      .where("status", "in", ["building", "starting", "checking"])
      .where("leaseExpiresAt", ">", this.#now())
      .executeTakeFirst();
    return Number(updated.numUpdatedRows ?? 0n) > 0;
  }

  async finishPreview(
    deployId: HostedAppDeployId,
    workerId: string,
    imageRef: string,
    logs: string,
  ) {
    const now = this.#now();
    const row = await this.#database
      .updateTable("publishedAppDeploys")
      .set({
        status: "succeeded",
        finishedAt: now,
        leaseExpiresAt: null,
        imageRef,
        buildLogs: logs.slice(-maxStoredLogsBytes),
      })
      .where("id", "=", deployId)
      .where("workerId", "=", workerId)
      .where("previewCommand", "is not", null)
      .where("status", "=", "building")
      .where("leaseExpiresAt", ">", now)
      .where("cancelRequestedAt", "is", null)
      .returning("publishedAppId")
      .executeTakeFirst();
    return !!row;
  }

  async markServerDeploySucceeded(input: {
    readonly runtimeStartedAt: Date;
    readonly deployId: HostedAppDeployId;
    readonly workerId: string;
    readonly hostedAppId: HostedAppId;
    readonly sourceVersion: number;
    readonly sourceSha256: string;
    readonly startCommand: string;
    readonly persistentData: boolean;
    readonly env: Readonly<Record<string, string>>;
    readonly imageRef: string;
    readonly edgeSecret: string;
    readonly flyAppName: string;
    readonly flyMachineId: string;
    readonly flyVolumeId: string | null;
    readonly flyUpstreamUrl: string;
    readonly buildLogs: string;
  }): Promise<boolean> {
    const now = this.#now();
    const envKeys = Object.keys(input.env).sort();
    const sealedEnv =
      envKeys.length > 0
        ? this.#requireEnvCipher().seal(
            envCipherContext(input.hostedAppId),
            JSON.stringify(input.env),
          )
        : null;

    const committed = await this.#database.transaction().execute(async (tx) => {
      const app = await tx
        .selectFrom("publishedApps")
        .selectAll()
        .where("id", "=", input.hostedAppId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!app || app.status === "deleting") return null;

      const deploy = await tx
        .selectFrom("publishedAppDeploys")
        .select(["id", "cancelRequestedAt", "archiveKey"])
        .where("id", "=", input.deployId)
        .where("workerId", "=", input.workerId)
        .where("status", "in", ["building", "starting", "checking"])
        .where("leaseExpiresAt", ">", now)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!deploy || deploy.cancelRequestedAt !== null) return null;

      const hasLiveLinks = await tx
        .selectFrom("publishedAppAccess")
        .select("accessId")
        .where("publishedAppId", "=", input.hostedAppId)
        .where("revokedAt", "is", null)
        .where((eb) => eb.or([eb("expiresAt", "is", null), eb("expiresAt", ">", now)]))
        .limit(1)
        .executeTakeFirst();

      const retiredMachine = app.flyMachineId === input.flyMachineId ? null : app.flyMachineId;
      if (app.flyVolumeId && input.flyVolumeId && app.flyVolumeId !== input.flyVolumeId)
        throw new Error("A deployment cannot replace the app's disk");
      const sameOutput =
        app.liveImageRef === input.imageRef && app.persistentData === input.persistentData;
      await tx
        .updateTable("publishedAppDeploys")
        .set({
          status: "succeeded",
          leaseExpiresAt: null,
          buildLogs: input.buildLogs.slice(-maxStoredLogsBytes),
          finishedAt: now,
          imageRef: input.imageRef,
          cleanupFlyAppName: retiredMachine ? app.flyAppName : null,
          cleanupFlyMachineId: retiredMachine,
          cleanupFlyVolumeId: null,
        })
        .where("id", "=", input.deployId)
        .execute();

      const nextStatus: PublishedAppRow["status"] =
        hasLiveLinks || app.status === "draft" ? "live" : "unshared";
      await tx
        .updateTable("publishedApps")
        .set({
          kind: "server",
          status: nextStatus,
          liveVersion: input.sourceVersion,
          liveSha256: input.sourceSha256,
          previousDeployId: sameOutput ? app.previousDeployId : app.liveDeployId,
          liveDeployId: input.deployId,
          sealedEdgeSecret: this.#edgeCipher.seal(
            edgeCipherContext(input.hostedAppId),
            input.edgeSecret,
          ),
          liveStaticPrefix: null,
          sourceArchiveKey: deploy.archiveKey,
          liveImageRef: input.imageRef,
          liveStartCommand: input.startCommand,
          persistentData: input.persistentData,
          envKeys: JSON.stringify(envKeys),
          sealedEnv,
          flyAppName: input.flyAppName,
          flyMachineId: input.flyMachineId,
          flyVolumeId: input.flyVolumeId ?? app.flyVolumeId,
          flyUpstreamUrl: input.flyUpstreamUrl,
          liveRuntimeStartedAt: input.runtimeStartedAt,
          unsharedAt: nextStatus === "unshared" ? now : null,
          archivedAt: null,
          deployedAt: now,
          updatedAt: now,
        })
        .where("id", "=", input.hostedAppId)
        .execute();

      return app.appKey;
    });

    if (!committed) return false;
    await this.#notify({ type: "app.updated", hostedAppId: input.hostedAppId, appKey: committed });
    return true;
  }

  async markServerDeployFailed(input: {
    readonly deployId: HostedAppDeployId;
    readonly workerId: string;
    readonly hostedAppId: HostedAppId;
    readonly stage: "building" | "starting" | "checking";
    readonly message: string;
    readonly buildLogs: string;
    readonly liveLost: boolean;
    readonly clearedFlyResources: boolean;
  }): Promise<void> {
    const now = this.#now();
    const bounded = boundFailureMessage(input.message);
    const appKey = await this.#database.transaction().execute(async (tx) => {
      const app = await tx
        .selectFrom("publishedApps")
        .select(["id", "appKey", "status"])
        .where("id", "=", input.hostedAppId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!app) return null;
      const settled = await tx
        .updateTable("publishedAppDeploys")
        .set({
          status: "failed",
          leaseExpiresAt: null,
          errorStage: input.stage,
          errorMessage: bounded,
          buildLogs: input.buildLogs.slice(-maxStoredLogsBytes),
          finishedAt: now,
        })
        .where("id", "=", input.deployId)
        .where("workerId", "=", input.workerId)
        .where("status", "in", ["building", "starting", "checking"])
        .returning("id")
        .executeTakeFirst();
      if (!settled) return null;
      if (app.status === "deleting") return app.appKey;

      if (input.liveLost || input.clearedFlyResources) {
        await tx
          .updateTable("publishedApps")
          .set({
            ...(input.liveLost
              ? {
                  status: "archived",
                  archivedAt: now,
                  flyUpstreamUrl: null,
                }
              : {}),
            ...(input.clearedFlyResources
              ? {
                  flyAppName: null,
                  flyMachineId: null,
                  flyVolumeId: null,
                  flyUpstreamUrl: null,
                }
              : {}),
            updatedAt: now,
          })
          .where("id", "=", input.hostedAppId)
          .execute();
      } else {
        await tx
          .updateTable("publishedApps")
          .set({ updatedAt: now })
          .where("id", "=", input.hostedAppId)
          .execute();
      }
      return app.appKey;
    });
    if (appKey) {
      await this.#notify({ type: "app.updated", hostedAppId: input.hostedAppId, appKey });
    }
  }

  async saveFailedDeployLogs(deployId: HostedAppDeployId, workerId: string, logs: string) {
    await this.#database
      .updateTable("publishedAppDeploys")
      .set({ buildLogs: logs.slice(-maxStoredLogsBytes) })
      .where("id", "=", deployId)
      .where("workerId", "=", workerId)
      .where("status", "in", ["building", "starting", "checking"])
      .execute();
  }

  async markServerDeployCancelled(input: {
    readonly deployId: HostedAppDeployId;
    readonly hostedAppId: HostedAppId;
    readonly workerId: string;
    readonly clearedFlyResources: boolean;
    readonly removeAppIfNeverLive: boolean;
  }): Promise<void> {
    const now = this.#now();
    const appKey = await this.#database.transaction().execute(async (tx) => {
      const app = await tx
        .selectFrom("publishedApps")
        .selectAll()
        .where("id", "=", input.hostedAppId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!app) return null;
      const settled = await tx
        .updateTable("publishedAppDeploys")
        .set({
          status: "cancelled",
          leaseExpiresAt: null,
          finishedAt: now,
        })
        .where("id", "=", input.deployId)
        .where("workerId", "=", input.workerId)
        .where("status", "in", ["building", "starting", "checking"])
        .returning("id")
        .executeTakeFirst();
      if (!settled) return null;

      if (input.removeAppIfNeverLive && app.liveVersion === null && app.status === "draft") {
        await tx
          .updateTable("publishedApps")
          .set({ status: "deleting", updatedAt: now })
          .where("id", "=", app.id)
          .execute();
        return app.appKey;
      }
      if (input.clearedFlyResources) {
        await tx
          .updateTable("publishedApps")
          .set({
            flyAppName: null,
            flyMachineId: null,
            flyVolumeId: null,
            flyUpstreamUrl: null,
            updatedAt: now,
          })
          .where("id", "=", app.id)
          .execute();
      }
      return app.appKey;
    });
    if (appKey) {
      await this.#notify({ type: "app.updated", hostedAppId: input.hostedAppId, appKey });
    }
  }

  async grantAccess(input: {
    readonly accountId: ControlPlaneAccountId;
    readonly deploymentId: DeploymentId;
    readonly appId: AppId;
    readonly accessId: string;
    readonly expiresAt: string | null;
  }): Promise<HostedAppAccessSummary> {
    const now = this.#now();
    const { access, appKey, hostedAppId } = await this.#database
      .transaction()
      .execute(async (tx) => {
        const app = await tx
          .selectFrom("publishedApps")
          .selectAll()
          .where("deploymentId", "=", input.deploymentId)
          .where("ownerAccountId", "=", input.accountId)
          .where("appId", "=", input.appId)
          .where("status", "<>", "deleting")
          .forNoKeyUpdate()
          .executeTakeFirst();
        if (!app) {
          throw new HostedAppsError("not_found", "Hosted app was not found");
        }

        const existing = await tx
          .selectFrom("publishedAppAccess")
          .selectAll()
          .where("accessId", "=", input.accessId)
          .where("publishedAppId", "=", app.id)
          .executeTakeFirst();
        if (existing && existing.revokedAt === null) {
          return {
            access: this.#toAccessSummary(app, existing),
            appKey: app.appKey,
            hostedAppId: app.id,
          };
        }

        const countRow = await tx
          .selectFrom("publishedAppAccess")
          .select((eb) => eb.fn.countAll<string>().as("count"))
          .where("publishedAppId", "=", app.id)
          .where("revokedAt", "is", null)
          .where((eb) => eb.or([eb("expiresAt", "is", null), eb("expiresAt", ">", now)]))
          .executeTakeFirstOrThrow();
        if (Number(countRow.count) >= appAccessLimit) {
          throw new HostedAppsError(
            "conflict",
            `At most ${appAccessLimit} share links are allowed`,
          );
        }

        const inserted = await tx
          .insertInto("publishedAppAccess")
          .values({
            accessId: input.accessId,
            publishedAppId: app.id,
            createdAt: now,
            expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
            revokedAt: null,
            lastUsedAt: null,
          })
          .returningAll()
          .executeTakeFirstOrThrow();

        // Re-sharing an unshared live app cancels its 7-day teardown grace timer immediately.
        if (app.status === "unshared" && app.liveVersion !== null) {
          await tx
            .updateTable("publishedApps")
            .set({ status: "live", unsharedAt: null, updatedAt: now })
            .where("id", "=", app.id)
            .execute();
        }

        return {
          access: this.#toAccessSummary(app, inserted),
          appKey: app.appKey,
          hostedAppId: app.id,
        };
      });

    await this.#notify({ type: "app.updated", hostedAppId, appKey });
    return access;
  }

  async revokeAccess(input: {
    readonly accountId: ControlPlaneAccountId;
    readonly deploymentId: DeploymentId;
    readonly appId: AppId;
    readonly accessId?: string;
  }): Promise<{ readonly revoked: number; readonly summary: HostedAppSummary | null }> {
    const now = this.#now();
    const outcome = await this.#database.transaction().execute(async (tx) => {
      const app = await tx
        .selectFrom("publishedApps")
        .selectAll()
        .where("deploymentId", "=", input.deploymentId)
        .where("ownerAccountId", "=", input.accountId)
        .where("appId", "=", input.appId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!app) return null;

      const revoked = await revokeAppAccess(tx, [app.id], now, input.accessId);

      const remaining = await tx
        .selectFrom("publishedAppAccess")
        .select("accessId")
        .where("publishedAppId", "=", app.id)
        .where("revokedAt", "is", null)
        .where((eb) => eb.or([eb("expiresAt", "is", null), eb("expiresAt", ">", now)]))
        .limit(1)
        .executeTakeFirst();

      let updated = app;
      if (!remaining && app.status === "live") {
        // Switching to "Only you" starts the configurable grace countdown on live server apps.
        updated = await tx
          .updateTable("publishedApps")
          .set({
            status: "unshared",
            unsharedAt: app.unsharedAt ?? now,
            updatedAt: now,
          })
          .where("id", "=", app.id)
          .returningAll()
          .executeTakeFirstOrThrow();
      }
      return { app: updated, revoked };
    });

    if (!outcome) return { revoked: 0, summary: null };
    await this.#notify({
      type: "access.revoked",
      hostedAppId: outcome.app.id,
      appKey: outcome.app.appKey,
      ...(input.accessId ? { accessId: input.accessId } : {}),
    });
    const [summary] = await this.#hydrateSummaries([outcome.app]);
    return { revoked: outcome.revoked, summary: summary ?? null };
  }

  /**
   * Read-only admission lookup used by `edge` (on cache miss). Never mutates infra.
   */
  async resolveEdgeAdmission(
    appKey: string,
    accessId: string,
    mac: string,
    purpose: "link" | "cookie",
  ): Promise<EdgeAdmissionResult | null> {
    const now = this.#now();
    const row = await this.#database
      .selectFrom("publishedApps")
      .innerJoin("publishedAppAccess", "publishedAppAccess.publishedAppId", "publishedApps.id")
      .select([
        "publishedApps.id as id",
        "publishedApps.appKey as appKey",
        "publishedApps.kind as kind",
        "publishedApps.status as status",
        "publishedApps.liveStaticPrefix as liveStaticPrefix",
        "publishedApps.flyUpstreamUrl as flyUpstreamUrl",
        "publishedApps.flyMachineId as flyMachineId",
        "publishedApps.sealedEdgeSecret as sealedEdgeSecret",
        "publishedApps.sealedShareSecret as sealedShareSecret",
        "publishedAppAccess.accessId as accessId",
        "publishedAppAccess.expiresAt as expiresAt",
        "publishedAppAccess.revokedAt as revokedAt",
      ])
      .where("publishedApps.appKey", "=", appKey as HostedAppKey)
      .where("publishedApps.status", "<>", "deleting")
      .where("publishedAppAccess.accessId", "=", accessId)
      .where("publishedAppAccess.revokedAt", "is", null)
      .executeTakeFirst();
    if (!row) return null;
    if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return null;

    const shareSecret = this.#edgeCipher.open(shareCipherContext(row.id), row.sealedShareSecret);
    const expectedMac = computeShareMac(shareSecret, purpose, row.id, row.accessId);
    if (!constantTimeEqualString(mac, expectedMac)) return null;

    const cookieMac = computeShareMac(shareSecret, "cookie", row.id, row.accessId);
    const cookieValue = `${row.accessId}.${cookieMac}`;

    if (row.status === "archived") {
      return {
        kind: "sleeping",
        hostedAppId: row.id,
        appKey: row.appKey,
        accessId: row.accessId,
        cookieValue,
        expiresAt: row.expiresAt,
      };
    }

    if (row.kind === "static" && row.liveStaticPrefix) {
      return {
        kind: "admitted-static",
        hostedAppId: row.id,
        appKey: row.appKey,
        accessId: row.accessId,
        staticPrefix: row.liveStaticPrefix,
        cookieValue,
        expiresAt: row.expiresAt,
      };
    }

    if (row.kind === "server" && row.flyUpstreamUrl && row.flyMachineId) {
      const edgeSecret = this.#edgeCipher.open(edgeCipherContext(row.id), row.sealedEdgeSecret);
      return {
        kind: "admitted-server",
        hostedAppId: row.id,
        appKey: row.appKey,
        accessId: row.accessId,
        upstreamUrl: row.flyUpstreamUrl,
        machineId: row.flyMachineId,
        edgeSecret,
        cookieValue,
        expiresAt: row.expiresAt,
      };
    }

    const active = await this.#database
      .selectFrom("publishedAppDeploys")
      .select("id")
      .where("publishedAppId", "=", row.id)
      .where("status", "in", [...activeDeployStatuses])
      .limit(1)
      .executeTakeFirst();

    return {
      kind: active ? "starting" : "unavailable",
      hostedAppId: row.id,
      appKey: row.appKey,
      accessId: row.accessId,
      cookieValue,
      expiresAt: row.expiresAt,
    };
  }

  /** Batched visit timestamp flush from `edge` (runs every few minutes — zero hot-path writes). */
  async recordVisitsBatch(
    visits: readonly {
      readonly hostedAppId: HostedAppId;
      readonly accessId: string;
      readonly at: Date;
    }[],
  ): Promise<void> {
    if (visits.length === 0) return;
    const latestByApp = new Map<HostedAppId, Date>();
    const latestByAccess = new Map<string, Date>();
    for (const visit of visits) {
      const prevApp = latestByApp.get(visit.hostedAppId);
      if (!prevApp || visit.at > prevApp) latestByApp.set(visit.hostedAppId, visit.at);
      const prevAccess = latestByAccess.get(visit.accessId);
      if (!prevAccess || visit.at > prevAccess) latestByAccess.set(visit.accessId, visit.at);
    }
    for (const [hostedAppId, at] of latestByApp) {
      await this.#database
        .updateTable("publishedApps")
        .set({ lastVisitedAt: at })
        .where("id", "=", hostedAppId)
        .where((eb) => eb.or([eb("lastVisitedAt", "is", null), eb("lastVisitedAt", "<", at)]))
        .execute()
        .catch(() => undefined);
    }
    for (const [accessId, at] of latestByAccess) {
      await this.#database
        .updateTable("publishedAppAccess")
        .set({ lastUsedAt: at })
        .where("accessId", "=", accessId)
        .where((eb) => eb.or([eb("lastUsedAt", "is", null), eb("lastUsedAt", "<", at)]))
        .execute()
        .catch(() => undefined);
    }
  }

  // ---- Reconciler queries ----

  async reclaimExpiredDeployLeases(): Promise<PublishedAppDeployRow[]> {
    const now = this.#now();
    const { reclaimed, archived, deleting } = await this.#database
      .transaction()
      .execute(async (tx) => {
        const apps = await tx
          .selectFrom("publishedApps")
          .select(["id", "appKey", "kind", "status", "liveVersion", "persistentData", "uploadId"])
          .where((eb) =>
            eb.exists(
              eb
                .selectFrom("publishedAppDeploys")
                .select("id")
                .whereRef("publishedAppId", "=", "publishedApps.id")
                .where("status", "in", ["preparing", "building", "starting", "checking"])
                .where("leaseExpiresAt", "<=", now),
            ),
          )
          .orderBy("id")
          .limit(100)
          .forNoKeyUpdate()
          .skipLocked()
          .execute();
        const reclaimed: PublishedAppDeployRow[] = [];
        const archived: { id: HostedAppId; appKey: HostedAppKey }[] = [];
        const deleting: { id: HostedAppId; appKey: HostedAppKey }[] = [];
        for (const app of apps) {
          const deploy = await tx
            .updateTable("publishedAppDeploys")
            .set({
              status: sql`case when cancel_requested_at is null then 'failed' else 'cancelled' end`,
              leaseExpiresAt: sql`case when status = 'preparing' then ${new Date(now.getTime() + artifactCleanupDelayMs)}::timestamptz end`,
              errorStage: sql`case when status = 'preparing' then 'building' else status end`,
              errorMessage: "Interrupted before it finished. Try again.",
              finishedAt: now,
            })
            .where("publishedAppId", "=", app.id)
            .where("status", "in", ["preparing", "building", "starting", "checking"])
            .where("leaseExpiresAt", "<=", now)
            .returningAll()
            .executeTakeFirst();
          if (!deploy) continue;
          reclaimed.push(deploy);
          if (app.uploadId && deploy.id === "hdp_" + app.uploadId) {
            await tx
              .updateTable("publishedApps")
              .set({ uploadId: null, uploadOperationId: null, uploadExpiresAt: null })
              .where("id", "=", app.id)
              .execute();
          }
          if (
            deploy.status === "cancelled" &&
            deploy.removeIfNeverLive &&
            app.liveVersion === null &&
            app.status === "draft"
          ) {
            await tx
              .updateTable("publishedApps")
              .set({ status: "deleting", updatedAt: now })
              .where("id", "=", app.id)
              .execute();
            deleting.push(app);
            continue;
          }
          // Once a worker starts changing a live machine, an expired lease leaves its release
          // unconfirmed. Close ingress until the owner republishes and retain previously saved data.
          if (
            deploy.errorStage !== "building" &&
            app.kind === "server" &&
            app.persistentData === deploy.persistentData &&
            (app.status === "live" || app.status === "unshared")
          ) {
            await tx
              .updateTable("publishedApps")
              .set({
                status: "archived",
                flyUpstreamUrl: null,
                archivedAt: now,
                updatedAt: now,
              })
              .where("id", "=", app.id)
              .execute();
            archived.push(app);
          }
        }
        return { reclaimed, archived, deleting };
      });
    for (const app of archived) {
      await this.#notify({ type: "app.updated", hostedAppId: app.id, appKey: app.appKey });
    }
    for (const app of deleting) {
      await this.#notify({ type: "app.deleting", hostedAppId: app.id, appKey: app.appKey });
    }
    return reclaimed;
  }

  async listUnavailableRuntimes(): Promise<HostedAppId[]> {
    const rows = await this.#retirableRuntimes(this.#database).select("id").limit(100).execute();
    return rows.map((row) => row.id);
  }

  async retireUnavailableRuntime(
    id: HostedAppId,
    destroy: (app: PublishedAppRow) => Promise<void>,
  ): Promise<void> {
    await this.#database.transaction().execute(async (tx) => {
      const app = await this.#retirableRuntimes(tx)
        .selectAll()
        .where("id", "=", id)
        .forNoKeyUpdate()
        .skipLocked()
        .executeTakeFirst();
      if (!app) return;
      const active = await tx
        .selectFrom("publishedAppDeploys")
        .select("id")
        .where("publishedAppId", "=", id)
        .where("status", "in", [...activeDeployStatuses])
        .executeTakeFirst();
      if (active) return;
      await destroy(app);
      await tx
        .updateTable("publishedApps")
        .set({
          flyMachineId: null,
          flyUpstreamUrl: null,
        })
        .where("id", "=", id)
        .execute();
    });
  }

  #retirableRuntimes(database: Kysely<HostedAppsDatabaseSchema>) {
    return database
      .selectFrom("publishedApps")
      .where("flyAppName", "is not", null)
      .where("status", "<>", "deleting")
      .where((eb) => eb.or([eb("kind", "=", "static"), eb("status", "in", ["draft", "archived"])]))
      .where("flyMachineId", "is not", null)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("publishedAppDeploys")
              .select("id")
              .whereRef("publishedAppId", "=", "publishedApps.id")
              .where("status", "in", [...activeDeployStatuses]),
          ),
        ),
      );
  }

  /** Server apps switched to "Only you" past `unsharedGraceDays` whose Fly resources can be freed. */
  async listUnsharedServerAppsDueForTeardown(): Promise<PublishedAppRow[]> {
    const cutoff = new Date(this.#now().getTime() - this.#unsharedGraceDays * 24 * 60 * 60 * 1_000);
    return this.#database
      .selectFrom("publishedApps")
      .selectAll()
      .where("kind", "=", "server")
      .where("status", "=", "unshared")
      .where("flyAppName", "is not", null)
      .where("unsharedAt", "<=", cutoff)
      .execute();
  }

  /** Recheck the lifecycle under the same lock as share and deploy before removing infrastructure. */
  async archiveRuntime(
    candidate: PublishedAppRow,
    destroy: (app: PublishedAppRow) => Promise<void>,
  ): Promise<boolean> {
    const now = this.#now();
    const archived = await this.#database.transaction().execute(async (tx) => {
      const app = await tx
        .selectFrom("publishedApps")
        .selectAll()
        .where("id", "=", candidate.id)
        .where("status", "=", candidate.status)
        .where("flyAppName", "is not", null)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!app || (app.uploadExpiresAt && app.uploadExpiresAt > now)) return null;
      const active = await tx
        .selectFrom("publishedAppDeploys")
        .select("id")
        .where("publishedAppId", "=", app.id)
        .where("status", "in", [...activeDeployStatuses])
        .executeTakeFirst();
      if (active) return null;
      if (await executing(tx, app.id)) return false;
      if (
        app.status !== "unshared" ||
        !app.unsharedAt ||
        app.unsharedAt.getTime() + this.#unsharedGraceDays * 86_400_000 > now.getTime()
      )
        return false;
      await destroy(app);
      return tx
        .updateTable("publishedApps")
        .set({
          status: "archived",
          flyMachineId: null,
          flyUpstreamUrl: null,
          archivedAt: now,
          updatedAt: now,
        })
        .where("id", "=", app.id)
        .returning("appKey")
        .executeTakeFirstOrThrow();
    });
    if (!archived) return false;
    await this.#notify({ type: "app.updated", hostedAppId: candidate.id, appKey: archived.appKey });
    return true;
  }

  async listRetiredArtifacts() {
    return (
      this.#database
        .selectFrom("publishedAppDeploys")
        .innerJoin("publishedApps", "publishedApps.id", "publishedAppDeploys.publishedAppId")
        .select(["publishedAppDeploys.id", "archiveKey", "staticPrefix"])
        // Several attempts may share one immutable output. Never collect a file set
        // reachable from either pointer, including a failed reuse of that output.
        .where(
          sql<boolean>`not exists (
        select from published_app_deploys kept
        where kept.published_app_id = published_apps.id
          and (kept.id in (published_apps.previous_deploy_id, published_apps.live_deploy_id)
            or kept.status in ('preparing','queued','building','starting','checking')
            or (kept.preview_command is not null and kept.status = 'succeeded'
              and kept.finished_at > ${new Date(this.#now().getTime() - previewRetentionMs)}))
          and (kept.static_prefix = published_app_deploys.static_prefix
            or kept.archive_key = published_app_deploys.archive_key)
      )`,
        )
        .where("publishedAppDeploys.status", "in", ["succeeded", "failed", "cancelled"])
        .where((eb) =>
          eb.or([eb("leaseExpiresAt", "is", null), eb("leaseExpiresAt", "<=", this.#now())]),
        )
        .where((eb) =>
          eb.or([
            eb.and([
              eb("archiveKey", "is not", null),
              sql<boolean>`archive_key is distinct from source_archive_key`,
            ]),
            eb.and([
              eb("staticPrefix", "is not", null),
              sql<boolean>`static_prefix is distinct from live_static_prefix`,
            ]),
          ]),
        )
        .orderBy("finishedAt", "asc")
        .limit(100)
        .execute()
    );
  }

  async clearRetiredArtifacts(id: HostedAppDeployId): Promise<void> {
    await this.#database
      .updateTable("publishedAppDeploys")
      .set({ archiveKey: null, staticPrefix: null, leaseExpiresAt: null })
      .where("id", "=", id)
      .execute();
  }

  async listRetiredFlyDeploys(appId?: HostedAppId): Promise<HostedAppDeployId[]> {
    const rows = await this.#database
      .selectFrom("publishedAppDeploys")
      .select("id")
      .where("status", "in", ["succeeded", "failed", "cancelled"])
      .where("cleanupFlyAppName", "is not", null)
      .$if(appId !== undefined, (q) => q.where("publishedAppId", "=", appId!))
      .orderBy("finishedAt", "asc")
      .limit(100)
      .execute();
    return rows.map((row) => row.id);
  }

  async retireDeployRuntime(
    deployId: HostedAppDeployId,
    destroy: (app: string, machine: string | null, volume: string | null) => Promise<void>,
  ): Promise<void> {
    await this.#database.transaction().execute(async (tx) => {
      const retired = await tx
        .selectFrom("publishedAppDeploys")
        .select(["status", "cleanupFlyAppName", "cleanupFlyMachineId", "cleanupFlyVolumeId"])
        .where("id", "=", deployId)
        .where("status", "in", ["succeeded", "failed", "cancelled"])
        .where("cleanupFlyAppName", "is not", null)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!retired?.cleanupFlyAppName) return;
      await destroy(
        retired.cleanupFlyAppName,
        retired.cleanupFlyMachineId,
        retired.status === "succeeded" ? null : retired.cleanupFlyVolumeId,
      );
      await tx
        .updateTable("publishedAppDeploys")
        .set({
          cleanupFlyAppName: null,
          cleanupFlyMachineId: null,
          // Preserve any ambiguous pre-migration disk reference for manual recovery.
          cleanupFlyVolumeId: retired.status === "succeeded" ? retired.cleanupFlyVolumeId : null,
        })
        .where("id", "=", deployId)
        .execute();
    });
  }

  /** A logical app owns its Fly namespace from registration until its row is removed. */
  async listReferencedFlyAppNames(): Promise<Set<string>> {
    const rows = await this.#database
      .selectFrom("publishedApps")
      .select(["appKey", "flyAppName"])
      .execute();
    const names = new Set<string>();
    for (const row of rows) {
      names.add(hostedAppFlyName(row.appKey));
      if (row.flyAppName) names.add(row.flyAppName);
    }
    return names;
  }

  // ---- Internal helpers ----

  async #insertApp(
    tx: Transaction<HostedAppsDatabaseSchema>,
    input: {
      readonly accountId: ControlPlaneAccountId;
      readonly deploymentId: DeploymentId;
      readonly appId: AppId;
      readonly name: string;
      readonly kind: AppHostedKind;
      readonly maxApps: number;
    },
  ): Promise<PublishedAppRow> {
    const countRow = await tx
      .selectFrom("publishedApps")
      .select((eb) => eb.fn.countAll<string>().as("count"))
      .where("ownerAccountId", "=", input.accountId)
      .where("status", "<>", "deleting")
      .executeTakeFirstOrThrow();
    if (Number(countRow.count) >= input.maxApps) {
      throw new HostedAppsError(
        "conflict",
        `Hosted app limit reached (${input.maxApps} apps per account)`,
      );
    }
    const now = this.#now();
    const id = HostedAppIdSchema.parse(`had_${randomUUID()}`);
    return tx
      .insertInto("publishedApps")
      .values({
        id,
        ownerAccountId: input.accountId,
        deploymentId: input.deploymentId,
        appId: input.appId,
        appKey: generateAppKey(),
        name: input.name,
        kind: input.kind,
        status: "draft",
        liveVersion: null,
        liveSha256: null,
        liveStaticPrefix: null,
        liveImageRef: null,
        liveStartCommand: null,
        sourceArchiveKey: null,
        persistentData: false,
        envKeys: JSON.stringify([]),
        sealedEnv: null,
        sealedEdgeSecret: this.#edgeCipher.seal(
          edgeCipherContext(id),
          randomBytes(32).toString("base64url"),
        ),
        sealedShareSecret: this.#edgeCipher.seal(
          shareCipherContext(id),
          randomBytes(32).toString("base64url"),
        ),
        flyAppName: null,
        flyMachineId: null,
        flyVolumeId: null,
        flyUpstreamUrl: null,
        unsharedAt: null,
        lastVisitedAt: null,
        archivedAt: null,
        deployedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  async #hydrateSummaries(rows: readonly PublishedAppRow[]): Promise<HostedAppSummary[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const retained = rows
      .flatMap((row) => [row.liveDeployId, row.previousDeployId])
      .filter((id) => id !== null);
    // Look up the most recent outcome per app using its (app, created_at) index.
    // Union the IDs before loading rows so a long deployment history stays off the polling path.
    const latestSettled = this.#database
      .selectFrom("publishedApps as app")
      .select((eb) =>
        eb
          .selectFrom("publishedAppDeploys as latest")
          .select("latest.id")
          .whereRef("latest.publishedAppId", "=", "app.id")
          .where("latest.status", "in", ["succeeded", "failed", "cancelled"])
          .orderBy("latest.createdAt", "desc")
          .orderBy("latest.id", "desc")
          .limit(1)
          .as("id"),
      )
      .where("app.id", "in", ids);
    const relevant = this.#database
      .selectFrom("publishedAppDeploys")
      .select("id")
      .where("publishedAppId", "in", ids)
      .where((eb) =>
        eb.or([
          ...(retained.length ? [eb("id", "in", retained)] : []),
          eb("status", "in", activeDeployStatuses),
        ]),
      );
    const now = this.#now();
    const [accessRows, deployRows] = await Promise.all([
      this.#database
        .selectFrom("publishedAppAccess")
        .selectAll()
        .where("publishedAppId", "in", ids)
        .where("revokedAt", "is", null)
        .where((eb) => eb.or([eb("expiresAt", "is", null), eb("expiresAt", ">", now)]))
        .orderBy("createdAt", "desc")
        .execute(),
      this.#database
        .selectFrom("publishedAppDeploys")
        // Polls need the release pointers and outcome, never logs, commands or env snapshots.
        .select([
          ...deploySummaryColumns,
          sql<boolean>`preview_command is not null`.as("isPreview"),
        ])
        .where("id", "in", latestSettled.unionAll(relevant))
        .where("publishedAppId", "in", ids)
        .orderBy("createdAt", "desc")
        .orderBy("id", "desc")
        .execute(),
    ]);

    const accessByApp = new Map<HostedAppId, PublishedAppAccessRow[]>();
    for (const entry of accessRows) {
      const list = accessByApp.get(entry.publishedAppId) ?? [];
      list.push(entry);
      accessByApp.set(entry.publishedAppId, list);
    }

    const activeByApp = new Map<HostedAppId, (typeof deployRows)[number]>();
    const lastFailureByApp = new Map<HostedAppId, (typeof deployRows)[number]>();
    const lastSettledByApp = new Map<HostedAppId, (typeof deployRows)[number]>();
    const deployById = new Map(deployRows.map((deploy) => [deploy.id, deploy]));
    for (const deploy of deployRows) {
      if (
        !activeByApp.has(deploy.publishedAppId) &&
        (deploy.status === "preparing" ||
          deploy.status === "queued" ||
          deploy.status === "building" ||
          deploy.status === "starting" ||
          deploy.status === "checking")
      ) {
        activeByApp.set(deploy.publishedAppId, deploy);
      }
      if (
        !lastSettledByApp.has(deploy.publishedAppId) &&
        (deploy.status === "succeeded" ||
          deploy.status === "failed" ||
          deploy.status === "cancelled")
      ) {
        lastSettledByApp.set(deploy.publishedAppId, deploy);
        if (deploy.status === "failed") {
          lastFailureByApp.set(deploy.publishedAppId, deploy);
        }
      }
    }

    return rows.map((row) => {
      const active = activeByApp.get(row.id) ?? null;
      const failure = active ? null : (lastFailureByApp.get(row.id) ?? null);
      const cleanupAt =
        row.kind === "server" && row.status === "unshared" && row.unsharedAt && row.flyAppName
          ? new Date(row.unsharedAt.getTime() + this.#unsharedGraceDays * 24 * 60 * 60 * 1_000)
          : null;
      const latest = active ?? lastSettledByApp.get(row.id);
      const preview =
        latest?.isPreview &&
        latest.operationId &&
        latest.previewBaseId === row.liveDeployId &&
        latest.status !== "cancelled" &&
        (!latest.finishedAt || latest.finishedAt.getTime() + previewRetentionMs > now.getTime())
          ? {
              operationId: latest.operationId,
              sourceVersion: latest.sourceVersion,
              state:
                latest.status === "succeeded"
                  ? ("verified" as const)
                  : latest.status === "failed"
                    ? ("failed" as const)
                    : ("checking" as const),
            }
          : undefined;
      const status: AppHostedStatus = row.status === "deleting" ? "archived" : row.status;
      return {
        hostedAppId: row.id,
        releases: {
          ...(preview ? { preview } : {}),
          current: releaseSummary(row.liveDeployId ? deployById.get(row.liveDeployId) : undefined),
          previous: releaseSummary(
            row.previousDeployId ? deployById.get(row.previousDeployId) : undefined,
          ),
          hasVolume: Boolean(row.flyVolumeId),
        },
        appId: row.appId,
        name: row.name,
        appKey: row.appKey,
        kind: row.kind,
        status,
        url: this.originForAppKey(row.appKey),
        live:
          row.liveVersion !== null && row.deployedAt !== null && status !== "archived"
            ? {
                sourceVersion: row.liveVersion,
                deployedAt: row.deployedAt.toISOString(),
                ...(row.liveSha256 ? { sourceSha256: row.liveSha256 } : {}),
                ...attemptId(row.liveDeployId ? deployById.get(row.liveDeployId) : undefined),
              }
            : null,
        operation: active
          ? {
              stage: mapDeployStageToWire(active.status),
              sourceVersion: active.sourceVersion,
              startedAt: (active.startedAt ?? active.createdAt).toISOString(),
              ...(active.cancelRequestedAt ? { cancelling: true } : {}),
              sourceSha256: active.sourceSha256,
              ...attemptId(active),
            }
          : null,
        failure: failure
          ? {
              stage: failure.errorStage ?? "building",
              sourceVersion: failure.sourceVersion,
              message: failure.errorMessage ?? "Deploy failed.",
              at: (failure.finishedAt ?? failure.createdAt).toISOString(),
              sourceSha256: failure.sourceSha256,
              ...attemptId(failure),
            }
          : null,
        persistentData: row.persistentData,
        envKeys: normalizeEnvKeys(row.envKeys),
        unsharedAt: row.unsharedAt ? row.unsharedAt.toISOString() : null,
        cleanupAt: cleanupAt ? cleanupAt.toISOString() : null,
        archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
        updatedAt: row.updatedAt.toISOString(),
        access: (accessByApp.get(row.id) ?? []).map((entry) => this.#toAccessSummary(row, entry)),
      };
    });
  }

  #toAccessSummary(app: PublishedAppRow, entry: PublishedAppAccessRow): HostedAppAccessSummary {
    const shareSecret = this.#edgeCipher.open(shareCipherContext(app.id), app.sealedShareSecret);
    const mac = computeShareMac(shareSecret, "link", app.id, entry.accessId);
    return {
      accessId: entry.accessId,
      link: hostedAppShareLink(this.originForAppKey(app.appKey), entry.accessId, mac),
      createdAt: entry.createdAt.toISOString(),
      lastUsedAt: entry.lastUsedAt ? entry.lastUsedAt.toISOString() : null,
      expiresAt: entry.expiresAt ? entry.expiresAt.toISOString() : null,
    };
  }

  redactLogs(row: PublishedAppRow, text: string): string {
    return redactHostedOutput(text, [
      this.#edgeCipher.open(edgeCipherContext(row.id), row.sealedEdgeSecret),
      ...Object.values(this.#openEnv(row)),
    ]);
  }

  #openEnv(row: PublishedAppRow): Record<string, string> {
    if (!row.sealedEnv) return {};
    const plaintext = this.#requireEnvCipher().open(envCipherContext(row.id), row.sealedEnv);
    return JSON.parse(plaintext) as Record<string, string>;
  }

  #requireEnvCipher(): HostedAppSecretCipher {
    if (!this.#envCipher) {
      throw new HostedAppsError(
        "forbidden",
        "Environment secret decryption is disabled on this role",
      );
    }
    return this.#envCipher;
  }

  async #notify(event: Parameters<HostedAppsEventBus["publish"]>[0]): Promise<void> {
    if (!this.#eventBus) return;
    await this.#eventBus.publish(event).catch(() => undefined);
  }
}

async function lockAccount(
  tx: Transaction<HostedAppsDatabaseSchema>,
  accountId: ControlPlaneAccountId,
): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`hosted-apps:${accountId}`}, 0))`.execute(
    tx,
  );
}

async function revokeAppAccess(
  tx: Transaction<HostedAppsDatabaseSchema>,
  appIds: readonly HostedAppId[],
  now: Date,
  accessId?: string,
): Promise<number> {
  let query = tx
    .selectFrom("publishedAppAccess")
    .select("accessId")
    .where("publishedAppId", "in", appIds)
    .where("revokedAt", "is", null);
  if (accessId) query = query.where("accessId", "=", accessId);
  const rows = await query.orderBy("accessId").forNoKeyUpdate().execute();
  if (rows.length === 0) return 0;
  await tx
    .updateTable("publishedAppAccess")
    .set({ revokedAt: now })
    .where(
      "accessId",
      "in",
      rows.map((row) => row.accessId),
    )
    .execute();
  return rows.length;
}

function mapDeployStageToWire(status: PublishedAppDeployRow["status"]): AppHostedStage {
  if (status === "starting") return "starting";
  if (status === "checking") return "checking";
  return "building";
}

/** Best effort for ordinary log output. Logs can still contain private application data. */
export function redactHostedOutput(text: string, values: string[]): string {
  const secrets = [...new Set(values.filter(Boolean))].sort((a, b) => b.length - a.length);
  const result = text.replace(/(opensteer-share=|bearer\s+)[^&\s]+/giu, "$1[redacted]");
  if (!secrets.length) return result;
  const pattern = secrets.map((value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|");
  return result.replace(new RegExp(pattern, "gu"), "[redacted]");
}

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

const deploySummaryColumns = [
  "id",
  "publishedAppId",
  "kind",
  "status",
  "operationId",
  "sourceVersion",
  "sourceSha256",
  "persistentData",
  "imageRef",
  "archiveKey",
  "staticPrefix",
  "previewBaseId",
  "errorStage",
  "errorMessage",
  "createdAt",
  "startedAt",
  "finishedAt",
  "cancelRequestedAt",
] as const;
type DeploySummary = Pick<PublishedAppDeployRow, (typeof deploySummaryColumns)[number]>;

function releaseSummary(deploy: DeploySummary | undefined) {
  if (
    !deploy ||
    deploy.status !== "succeeded" ||
    !(deploy.kind === "static" ? deploy.staticPrefix : deploy.imageRef && deploy.archiveKey)
  )
    return null;
  return {
    id: deploy.id,
    sourceVersion: deploy.sourceVersion,
    sourceSha256: deploy.sourceSha256,
    kind: deploy.kind,
    persistentData: deploy.persistentData,
  };
}

function attemptId(deploy: DeploySummary | undefined): {
  operationId?: string;
} {
  return deploy?.operationId ? { operationId: deploy.operationId } : {};
}

/** Each attempt is named by the upload it was prepared from. */
function deployIdForUpload(uploadId: string): HostedAppDeployId {
  return HostedAppDeployIdSchema.parse("hdp_" + uploadId);
}

/** A cancelled operation is refused alike whether its cancel came before or after it arrived. */
function operationRefusal(
  recorded:
    | { readonly kind: "fenced" }
    | { readonly kind: "attempt"; readonly deploy: PublishedAppDeployRow },
): string | null {
  return recorded.kind === "fenced" || recorded.deploy.status === "cancelled"
    ? "This app publish was cancelled"
    : null;
}

function assertUpload(row: PublishedAppRow, uploadId: string, now: Date): void {
  if (row.uploadId !== uploadId || !row.uploadExpiresAt || row.uploadExpiresAt <= now) {
    throw new HostedAppsError("conflict", "This app upload expired or was cancelled");
  }
}

// A lost response leaves the outcome unknown. Hold the release past both the
// publisher's 65s request deadline and Fly's 30s maximum requested command time.
async function executing(tx: Kysely<HostedAppsDatabaseSchema>, id: HostedAppId) {
  return tx
    .selectFrom("publishedAppExecutions")
    .select("operationId")
    .where("publishedAppId", "=", id)
    .where("finishedAt", "is", null)
    .where("startedAt", ">", sql<Date>`now() - interval '2 minutes'`)
    .executeTakeFirst();
}

async function assertNoActiveDeploy(
  tx: Transaction<HostedAppsDatabaseSchema>,
  id: HostedAppId,
): Promise<void> {
  const active = await tx
    .selectFrom("publishedAppDeploys")
    .select("id")
    .where("publishedAppId", "=", id)
    .where("status", "in", [...activeDeployStatuses])
    .executeTakeFirst();
  if (await executing(tx, id))
    throw new HostedAppsError("conflict", "A server command may still be running.");
  if (active)
    throw new HostedAppsError("conflict", "A cloud deploy is already in progress for this app.");
}
