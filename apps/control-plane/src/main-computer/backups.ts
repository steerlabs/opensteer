import { isDeepStrictEqual } from "node:util";
import {
  BackupManifestSummarySchema,
  HostBackupBeginRequestSchema,
  HostBackupCompleteRequestSchema,
  HostBackupPartRequestSchema,
  type HostBackupBeginRequest,
  type HostBackupBeginResponse,
  type HostBackupCompleteRequest,
  type HostBackupPartResponse,
} from "@opensteer/control-plane-protocol/main-computer";
import type { DeploymentId } from "@opensteer/core";
import type { Kysely, Transaction } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import { lockCurrentMainComputer, type CurrentMainComputer } from "./authority.js";
import type { DeploymentBackupStorage } from "./backup-storage.js";
import { newDataKey, type DeploymentBackupKeyring } from "./keyring.js";
import { presentedHostCredentialHash } from "./lease.js";

/** Every part but the last; S3 allows at most 10,000, so one archive may reach 640 GiB. */
export const backupPartSizeBytes = 64 * 1024 * 1024;
/** Completed backups kept per Deployment, besides any an open transfer points at. */
export const keptBackups = 3;
/** An upload nobody completed in this long is abandoned. */
export const abandonedUploadMilliseconds = 24 * 60 * 60 * 1_000;

/**
 * Which completed backups must survive retention whatever their age; the transfer service answers
 * with the backups its open transfers point at.
 */
export type ProtectedBackups = (
  transaction: Transaction<ControlPlaneDatabaseSchema>,
  deploymentId: DeploymentId,
) => Promise<readonly string[]>;

export interface DeploymentBackupServiceOptions {
  readonly keyring: DeploymentBackupKeyring;
  readonly storage: DeploymentBackupStorage;
  /** The storage prefix every object key starts with. */
  readonly prefix: string;
  readonly now?: () => Date;
  readonly protectedBackups?: ProtectedBackups;
}

/**
 * Backups written by the current main computer at the current epoch. The Account makes each
 * data key and keeps it only wrapped, in the backup's row; the bytes go straight to storage.
 */
export class DeploymentBackupService {
  readonly #database: Kysely<ControlPlaneDatabaseSchema>;
  readonly #keyring: DeploymentBackupKeyring;
  readonly #storage: DeploymentBackupStorage;
  readonly #prefix: string;
  readonly #now: () => Date;
  readonly #protected: ProtectedBackups;

  constructor(
    database: Kysely<ControlPlaneDatabaseSchema>,
    options: DeploymentBackupServiceOptions,
  ) {
    this.#database = database;
    this.#keyring = options.keyring;
    this.#storage = options.storage;
    this.#prefix = options.prefix;
    this.#now = options.now ?? (() => new Date());
    this.#protected = options.protectedBackups ?? (async () => []);
  }

  get keyring(): DeploymentBackupKeyring {
    return this.#keyring;
  }

  get storage(): DeploymentBackupStorage {
    return this.#storage;
  }

  /**
   * Starts a backup, or returns the one already started for this archive with the same key, so
   * a Host that lost the answer can carry on.
   */
  async begin(
    authorization: string | undefined,
    input: HostBackupBeginRequest,
  ): Promise<HostBackupBeginResponse> {
    const credentialHash = presentedHostCredentialHash(authorization);
    const request = HostBackupBeginRequestSchema.parse(input);
    const fence = {
      deploymentId: request.deploymentId,
      hostInstanceId: request.hostInstanceId,
      epoch: request.epoch,
    };
    const { current, existing } = await this.#database.transaction().execute(async (tx) => {
      const current = await lockCurrentMainComputer(tx, credentialHash, fence);
      return { current, existing: await existingBackup(tx, current, request.archiveId) };
    });
    if (existing) return this.#answer(existing, current);

    const id = `dbk_${crypto.randomUUID()}`;
    const objectKey = `${this.#prefix}/${current.ownerAccountId}/${current.deploymentId}/${id}`;
    const dataKey = newDataKey();
    const context = { accountId: current.ownerAccountId, deploymentId: current.deploymentId };
    const wrappedKey = await this.#keyring.wrap(dataKey, context);
    const uploadId = await this.#storage.beginUpload(objectKey);
    try {
      const raced = await this.#database.transaction().execute(async (tx) => {
        const locked = await lockCurrentMainComputer(tx, credentialHash, fence);
        const inserted = await tx
          .insertInto("deploymentBackups")
          .values({
            id,
            deploymentId: locked.deploymentId,
            accountId: locked.ownerAccountId,
            epoch: locked.epoch,
            archiveId: request.archiveId,
            quiesced: request.quiesced,
            state: "uploading",
            objectKey,
            uploadId,
            wrappedKey,
            manifest: null,
            sizeBytes: null,
            createdAt: this.#now(),
            completedAt: null,
          })
          .onConflict((conflict) => conflict.columns(["deploymentId", "archiveId"]).doNothing())
          .returning("id")
          .executeTakeFirst();
        return inserted ? undefined : await existingBackup(tx, locked, request.archiveId);
      });
      if (raced) {
        await this.#storage.abortUpload(objectKey, uploadId).catch(() => undefined);
        return this.#answer(raced, current);
      }
    } catch (error) {
      await this.#storage.abortUpload(objectKey, uploadId).catch(() => undefined);
      throw error;
    }
    return {
      backupId: id,
      dataKey: dataKey.toString("base64"),
      partSizeBytes: backupPartSizeBytes,
    };
  }

  /** A signed URL for one part of an upload this main computer started at this epoch. */
  async signPart(
    authorization: string | undefined,
    backupId: string,
    input: unknown,
  ): Promise<HostBackupPartResponse> {
    const credentialHash = presentedHostCredentialHash(authorization);
    const { partNumber } = HostBackupPartRequestSchema.parse(input);
    const backup = await this.#database.transaction().execute(async (tx) => {
      const current = await lockCurrentMainComputer(tx, credentialHash, {});
      return ownBackup(tx, current, backupId, "uploading");
    });
    const signed = this.#storage.signPart(
      backup.objectKey,
      backup.uploadId!,
      partNumber,
      this.#now(),
    );
    return { url: signed.url, headers: { ...signed.headers } };
  }

  /**
   * Completes the upload and records the backup, then lets retention go. Completing the same
   * backup again with the same manifest answers the same. The manifest is recorded on the upload
   * first, so an object storage already completed (the answer was lost, or the Account stopped
   * before recording it) is recognised by its key and size and recorded, here or by the sweep.
   */
  async complete(
    authorization: string | undefined,
    backupId: string,
    input: HostBackupCompleteRequest,
  ): Promise<{ readonly backupId: string; readonly completedAt: string }> {
    const credentialHash = presentedHostCredentialHash(authorization);
    const request = HostBackupCompleteRequestSchema.parse(input);
    const backup = await this.#database.transaction().execute(async (tx) => {
      const current = await lockCurrentMainComputer(tx, credentialHash, {});
      const row = await ownBackup(tx, current, backupId);
      if (
        request.manifest.archiveId !== row.archiveId ||
        request.manifest.sourceEpoch !== row.epoch ||
        request.manifest.quiesced !== row.quiesced
      )
        throw new ControlPlaneError("bad_request", "The manifest is not this backup's archive");
      if (
        row.manifest !== null &&
        (Number(row.sizeBytes) !== request.sizeBytes ||
          !isDeepStrictEqual(BackupManifestSummarySchema.parse(row.manifest), request.manifest))
      )
        throw new ControlPlaneError("conflict", "This backup was completed differently");
      if (row.state === "uploading" && row.manifest === null)
        await tx
          .updateTable("deploymentBackups")
          .set({ manifest: JSON.stringify(request.manifest), sizeBytes: request.sizeBytes })
          .where("id", "=", backupId)
          .executeTakeFirstOrThrow();
      return row;
    });
    if (backup.state === "completed")
      return { backupId, completedAt: backup.completedAt!.toISOString() };
    await this.#storage
      .completeUpload(backup.objectKey, backup.uploadId!, request.parts)
      .catch(async (error: unknown) => {
        // Completed before, and the answer lost: the object at its unique key is this upload's.
        if (!(await this.#completedInStorage(backup.objectKey, request.sizeBytes))) throw error;
      });
    const completedAt = this.#now();
    const completed = await this.#database.transaction().execute(async (tx) => {
      // Still the current main computer at the backup's epoch, or the backup does not count.
      const current = await lockCurrentMainComputer(tx, credentialHash, {}, "update");
      // Retention may delete any of this Deployment's backups: take them all, in id order, first.
      await tx
        .selectFrom("deploymentBackups")
        .select("id")
        .where("deploymentId", "=", current.deploymentId)
        .orderBy("id")
        // FOR UPDATE: retention deletes some of these rows in this transaction.
        .forUpdate()
        .execute();
      const row = await ownBackup(tx, current, backupId);
      if (row.state === "completed") return row.completedAt!;
      await tx
        .updateTable("deploymentBackups")
        .set({
          state: "completed",
          uploadId: null,
          manifest: JSON.stringify(request.manifest),
          sizeBytes: request.sizeBytes,
          completedAt,
        })
        .where("id", "=", backupId)
        .executeTakeFirstOrThrow();
      await this.#retain(tx, current.deploymentId);
      return completedAt;
    });
    return { backupId, completedAt: completed.toISOString() };
  }

  /** Abandons an upload this main computer started; a completed backup is not removed here. */
  async abort(authorization: string | undefined, backupId: string): Promise<void> {
    const credentialHash = presentedHostCredentialHash(authorization);
    await this.#database.transaction().execute(async (tx) => {
      const current = await lockCurrentMainComputer(tx, credentialHash, {});
      const backup = await ownBackup(tx, current, backupId, "uploading");
      // The trigger queues the upload's abort; the sweep carries it out.
      await tx.deleteFrom("deploymentBackups").where("id", "=", backup.id).execute();
    });
  }

  /**
   * Removes abandoned uploads and erases what deleted rows left in storage. An upload storage
   * already completed, at the epoch its Deployment is still at, is recorded instead of removed. A
   * failed erasure stays queued for the next pass.
   */
  async sweep(onError: (error: unknown) => void = () => undefined): Promise<void> {
    const cutoff = new Date(this.#now().getTime() - abandonedUploadMilliseconds);
    const abandoned = await this.#database
      .selectFrom("deploymentBackups")
      .select(["id", "deploymentId", "objectKey", "sizeBytes"])
      .where("state", "=", "uploading")
      .where("createdAt", "<", cutoff)
      .orderBy("id")
      .limit(100)
      .execute();
    for (const upload of abandoned) {
      try {
        const completed =
          upload.sizeBytes !== null &&
          (await this.#completedInStorage(upload.objectKey, Number(upload.sizeBytes)));
        await this.#database.transaction().execute(async (tx) => {
          const deployment = await tx
            .selectFrom("deployments")
            .select("epoch")
            .where("id", "=", upload.deploymentId)
            .forNoKeyUpdate()
            .executeTakeFirst();
          await tx
            .selectFrom("deploymentBackups")
            .select("id")
            .where("deploymentId", "=", upload.deploymentId)
            .orderBy("id")
            .forNoKeyUpdate()
            .execute();
          const row = await tx
            .selectFrom("deploymentBackups")
            .select(["state", "epoch", "manifest"])
            .where("id", "=", upload.id)
            .executeTakeFirst();
          if (row?.state !== "uploading") return;
          // A backup from an epoch the Deployment moved past must never become its newest.
          if (completed && row.manifest !== null && deployment?.epoch === row.epoch) {
            await tx
              .updateTable("deploymentBackups")
              .set({ state: "completed", uploadId: null, completedAt: this.#now() })
              .where("id", "=", upload.id)
              .executeTakeFirstOrThrow();
            await this.#retain(tx, upload.deploymentId);
          } else await tx.deleteFrom("deploymentBackups").where("id", "=", upload.id).execute();
        });
      } catch (error) {
        onError(error);
      }
    }
    const queued = await this.#database
      .selectFrom("deploymentBackupPurges")
      .select(["objectKey", "uploadId"])
      .orderBy("queuedAt")
      .limit(100)
      .execute();
    for (const purge of queued) {
      try {
        if (purge.uploadId) await this.#storage.abortUpload(purge.objectKey, purge.uploadId);
        await this.#storage.deleteObject(purge.objectKey);
        await this.#database
          .deleteFrom("deploymentBackupPurges")
          .where("objectKey", "=", purge.objectKey)
          .execute();
      } catch (error) {
        await this.#database
          .updateTable("deploymentBackupPurges")
          .set({ attemptedAt: this.#now() })
          .where("objectKey", "=", purge.objectKey)
          .execute()
          .catch(() => undefined);
        onError(error);
      }
    }
  }

  /** Whether storage holds this upload's whole object: its key is unique to the upload. */
  async #completedInStorage(objectKey: string, sizeBytes: number): Promise<boolean> {
    return (await this.#storage.headObject(objectKey))?.sizeBytes === sizeBytes;
  }

  /** Keeps the newest completed backups and any an open transfer points at; deletes the rest. */
  async #retain(tx: Transaction<ControlPlaneDatabaseSchema>, deploymentId: DeploymentId) {
    const keep = await tx
      .selectFrom("deploymentBackups")
      .select("id")
      .where("deploymentId", "=", deploymentId)
      .where("state", "=", "completed")
      .orderBy("completedAt", "desc")
      .limit(keptBackups)
      .execute();
    const kept = [...keep.map((row) => row.id), ...(await this.#protected(tx, deploymentId))];
    if (kept.length === 0) return;
    await tx
      .deleteFrom("deploymentBackups")
      .where("deploymentId", "=", deploymentId)
      .where("state", "=", "completed")
      .where("id", "not in", kept)
      .execute();
  }

  async #answer(backup: BackupRow, current: CurrentMainComputer): Promise<HostBackupBeginResponse> {
    if (backup.state !== "uploading")
      throw new ControlPlaneError("conflict", "This archive was already backed up");
    const dataKey = await this.#keyring.unwrap(backup.wrappedKey, {
      accountId: current.ownerAccountId,
      deploymentId: current.deploymentId,
    });
    return {
      backupId: backup.id,
      dataKey: dataKey.toString("base64"),
      partSizeBytes: backupPartSizeBytes,
    };
  }
}

const backupColumns = [
  "id",
  "deploymentId",
  "epoch",
  "archiveId",
  "quiesced",
  "state",
  "objectKey",
  "uploadId",
  "wrappedKey",
  "manifest",
  "sizeBytes",
  "completedAt",
] as const;

interface BackupRow {
  readonly id: string;
  readonly deploymentId: DeploymentId;
  readonly epoch: number;
  readonly archiveId: string;
  readonly quiesced: boolean;
  readonly state: "uploading" | "completed";
  readonly objectKey: string;
  readonly uploadId: string | null;
  readonly wrappedKey: string;
  readonly manifest: unknown;
  readonly sizeBytes: string | null;
  readonly completedAt: Date | null;
}

async function existingBackup(
  tx: Transaction<ControlPlaneDatabaseSchema>,
  current: CurrentMainComputer,
  archiveId: string,
): Promise<BackupRow | undefined> {
  return tx
    .selectFrom("deploymentBackups")
    .select(backupColumns)
    .where("deploymentId", "=", current.deploymentId)
    .where("archiveId", "=", archiveId)
    .where("epoch", "=", current.epoch)
    .executeTakeFirst();
}

/**
 * One of this Deployment's backups from the current epoch. Another Deployment's backup, or one a
 * former main computer started, reads as absent.
 */
async function ownBackup(
  tx: Transaction<ControlPlaneDatabaseSchema>,
  current: CurrentMainComputer,
  backupId: string,
  state?: "uploading",
): Promise<BackupRow> {
  const backup = await tx
    .selectFrom("deploymentBackups")
    .select(backupColumns)
    .where("id", "=", backupId)
    .where("deploymentId", "=", current.deploymentId)
    .where("epoch", "=", current.epoch)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!backup) throw new ControlPlaneError("not_found", "Backup not found");
  if (state && backup.state !== state)
    throw new ControlPlaneError("conflict", "This backup is already complete");
  return backup;
}
