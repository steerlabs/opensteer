import { randomBytes } from "node:crypto";
import type { HostBackupCompleteRequest } from "@opensteer/control-plane-protocol/main-computer";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { ControlPlaneStore } from "../database/store.js";
import { MemoryBackupStorage } from "./backup-storage.js";
import { DeploymentBackupService, keptBackups } from "./backups.js";
import { LocalBackupKeyring } from "./keyring.js";
import {
  bearer,
  insertAccount,
  insertMacDeployment,
  resetDatabase,
  testIssuer,
  type TestHost,
} from "./main-computer.test-support.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
// The focused integration launcher supplies a disposable Account database.
const integration = databaseUrl ? describe : describe.skip;

integration("Deployment backups", () => {
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl ?? "postgresql://unconfigured",
    maxConnections: 4,
  });
  let clock = new Date();
  const storage = new MemoryBackupStorage();
  const keyring = new LocalBackupKeyring(randomBytes(32).toString("base64url"));
  const backups = new DeploymentBackupService(database, {
    keyring,
    storage,
    prefix: "deployment-backups",
    now: () => clock,
  });
  const store = new ControlPlaneStore(database, testIssuer, {
    portalOrigin: new URL("https://portal.main-computer.test.invalid"),
  });

  beforeAll(async () => {
    await migrateControlPlaneToLatest(database);
  });
  beforeEach(async () => {
    clock = new Date();
    storage.objects.clear();
    storage.uploads.clear();
    await resetDatabase(database);
  });
  afterAll(async () => {
    await database.destroy();
  });

  const begin = (host: TestHost, archiveId = crypto.randomUUID(), epoch = 1) => ({
    deploymentId: host.deploymentId,
    hostInstanceId: host.hostInstanceId,
    epoch,
    archiveId,
    quiesced: false,
  });
  const manifest = (archiveId: string, epoch = 1): HostBackupCompleteRequest["manifest"] => ({
    archiveId,
    createdAt: clock.toISOString(),
    quiesced: false,
    sourceEpoch: epoch,
    hostVersion: "1.0.0",
    postgresMajor: 17,
    latestMigration: "0001_baseline",
  });

  /** Writes one whole backup the way a Host does: begin, put each part, complete. */
  async function writeBackup(credential: string, host: TestHost, bytes = randomBytes(64)) {
    const request = begin(host);
    const started = await backups.begin(bearer(credential), request);
    const part = await backups.signPart(bearer(credential), started.backupId, { partNumber: 1 });
    const etag = storage.put(part.url, bytes);
    const completed = await backups.complete(bearer(credential), started.backupId, {
      parts: [{ partNumber: 1, etag }],
      sizeBytes: bytes.byteLength,
      manifest: manifest(request.archiveId),
    });
    return { ...started, ...completed, bytes, archiveId: request.archiveId };
  }

  async function objectKeyOf(backupId: string) {
    return (
      await database
        .selectFrom("deploymentBackups")
        .select("objectKey")
        .where("id", "=", backupId)
        .executeTakeFirstOrThrow()
    ).objectKey;
  }

  it("stores a backup only wrapped, and the directory lists when it completed", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const written = await writeBackup(credential, host);
    expect(written.partSizeBytes).toBe(64 * 1024 * 1024);

    const row = await database
      .selectFrom("deploymentBackups")
      .selectAll()
      .where("id", "=", written.backupId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ state: "completed", accountId: owner, epoch: 1, uploadId: null });
    expect(row.objectKey).toBe(
      `deployment-backups/${owner}/${host.deploymentId}/${written.backupId}`,
    );
    expect(JSON.stringify(row)).not.toContain(written.dataKey);
    expect(
      (
        await keyring.unwrap(row.wrappedKey, { accountId: owner, deploymentId: host.deploymentId })
      ).toString("base64"),
    ).toBe(written.dataKey);
    expect(storage.objects.get(row.objectKey)).toEqual(written.bytes);

    const [listed] = await store.listDeployments(owner);
    expect(listed?.lastBackupAt).toBe(written.completedAt);
  });

  it("answers a repeated begin and complete the same, and refuses a different archive", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const request = begin(host);
    const first = await backups.begin(bearer(credential), request);
    await expect(backups.begin(bearer(credential), request)).resolves.toEqual(first);
    expect(storage.uploads.size).toBe(1);

    const part = await backups.signPart(bearer(credential), first.backupId, { partNumber: 1 });
    const etag = storage.put(part.url, Buffer.from("archive"));
    const completion = {
      parts: [{ partNumber: 1, etag }],
      sizeBytes: 7,
      manifest: manifest(request.archiveId),
    };
    await expect(
      backups.complete(bearer(credential), first.backupId, {
        ...completion,
        manifest: manifest(crypto.randomUUID()),
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
    const done = await backups.complete(bearer(credential), first.backupId, completion);
    await expect(backups.complete(bearer(credential), first.backupId, completion)).resolves.toEqual(
      done,
    );
    await expect(
      backups.complete(bearer(credential), first.backupId, { ...completion, sizeBytes: 8 }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(backups.begin(bearer(credential), request)).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(backups.abort(bearer(credential), first.backupId)).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("lets only the current main computer of the Deployment touch its backups", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const other = await insertMacDeployment(database, await insertAccount(database));
    const started = await backups.begin(bearer(credential), begin(host));

    await expect(backups.begin(bearer(other.credential), begin(host))).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      backups.begin(bearer(credential), begin(host, undefined, 2)),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-epoch-moved" });
    await expect(
      backups.signPart(bearer(other.credential), started.backupId, { partNumber: 1 }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(backups.abort(bearer(other.credential), started.backupId)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(backups.begin(undefined, begin(host))).rejects.toMatchObject({
      code: "unauthorized",
    });
  });

  it(`keeps the newest ${keptBackups} completed backups and erases the rest from storage`, async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const written = [];
    for (let index = 0; index < keptBackups + 2; index += 1) {
      clock = new Date(clock.getTime() + 60_000);
      written.push(await writeBackup(credential, host));
    }
    const kept = await database
      .selectFrom("deploymentBackups")
      .select("id")
      .orderBy("completedAt", "desc")
      .execute();
    expect(kept.map((row) => row.id)).toEqual(
      written
        .slice(-keptBackups)
        .reverse()
        .map((backup) => backup.backupId),
    );
    // The rows went first; the bytes go with the sweep, retried after a failure.
    expect(storage.objects.size).toBe(keptBackups + 2);
    storage.failNext = "delete";
    const errors: unknown[] = [];
    await backups.sweep((error) => errors.push(error));
    expect(errors).toHaveLength(1);
    expect(storage.objects.size).toBe(keptBackups + 1);
    await backups.sweep();
    expect(storage.objects.size).toBe(keptBackups);
    expect(await database.selectFrom("deploymentBackupPurges").selectAll().execute()).toEqual([]);
  });

  /** Storage completes the upload, then the Account stops before it records anything. */
  function stopAfterStorageCompletes() {
    const complete = storage.completeUpload.bind(storage);
    vi.spyOn(storage, "completeUpload").mockImplementationOnce(async (...args) => {
      await complete(...args);
      throw new Error("The connection to storage dropped");
    });
    vi.spyOn(storage, "headObject").mockRejectedValueOnce(new Error("The Account stopped"));
  }

  async function uploadedButUnrecorded(credential: string, host: TestHost) {
    const request = begin(host);
    const started = await backups.begin(bearer(credential), request);
    const part = await backups.signPart(bearer(credential), started.backupId, { partNumber: 1 });
    const bytes = randomBytes(64);
    const completion = {
      parts: [{ partNumber: 1, etag: storage.put(part.url, bytes) }],
      sizeBytes: bytes.byteLength,
      manifest: manifest(request.archiveId),
    };
    stopAfterStorageCompletes();
    await expect(
      backups.complete(bearer(credential), started.backupId, completion),
    ).rejects.toThrow("stopped");
    const key = await objectKeyOf(started.backupId);
    expect(storage.objects.get(key)).toEqual(bytes);
    return { backupId: started.backupId, completion, key, bytes };
  }

  it("records an upload storage already completed when the completion is asked again", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const { backupId, completion, key, bytes } = await uploadedButUnrecorded(credential, host);
    await expect(backups.complete(bearer(credential), backupId, completion)).resolves.toMatchObject(
      { backupId },
    );
    const row = await database
      .selectFrom("deploymentBackups")
      .select(["state", "uploadId"])
      .where("id", "=", backupId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ state: "completed", uploadId: null });
    expect(storage.objects.get(key)).toEqual(bytes);
  });

  it("records, rather than erases, an upload storage completed but the Account never recorded", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const { backupId, key, bytes } = await uploadedButUnrecorded(credential, host);
    clock = new Date(clock.getTime() + 25 * 60 * 60 * 1_000);
    await backups.sweep();
    const row = await database
      .selectFrom("deploymentBackups")
      .select(["state", "uploadId", "sizeBytes"])
      .where("id", "=", backupId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ state: "completed", uploadId: null, sizeBytes: "64" });
    expect(storage.objects.get(key)).toEqual(bytes);
    const [listed] = await store.listDeployments(owner);
    expect(listed?.lastBackupAt).toBe(clock.toISOString());
  });

  it("erases an upload completed in storage at an epoch the Deployment moved past", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const { backupId, key } = await uploadedButUnrecorded(credential, host);
    await database
      .updateTable("deployments")
      .set({ epoch: 2 })
      .where("id", "=", host.deploymentId)
      .execute();
    clock = new Date(clock.getTime() + 25 * 60 * 60 * 1_000);
    await backups.sweep();
    await backups.sweep();
    expect(
      await database
        .selectFrom("deploymentBackups")
        .select("id")
        .where("id", "=", backupId)
        .executeTakeFirst(),
    ).toBeUndefined();
    expect(storage.objects.has(key)).toBe(false);
  });

  it("aborts an upload abandoned for a day", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const started = await backups.begin(bearer(credential), begin(host));
    await backups.sweep();
    expect(storage.uploads.size).toBe(1);
    clock = new Date(clock.getTime() + 24 * 60 * 60 * 1_000 + 1);
    await backups.sweep();
    expect(storage.uploads.size).toBe(0);
    await expect(
      backups.signPart(bearer(credential), started.backupId, { partNumber: 1 }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("forgets a Deployment's backups, key and bytes, when the Deployment goes", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const written = await writeBackup(credential, host);
    const uploading = await backups.begin(bearer(credential), begin(host));
    const objectKey = await objectKeyOf(written.backupId);

    // Unlinking, account deletion and a Cloud Computer forgetting its Home all delete the row.
    await database.deleteFrom("deployments").where("id", "=", host.deploymentId).execute();
    expect(await database.selectFrom("deploymentBackups").selectAll().execute()).toEqual([]);
    await backups.sweep();
    expect(storage.objects.has(objectKey)).toBe(false);
    expect(storage.uploads.size).toBe(0);
    expect(uploading.backupId).toMatch(/^dbk_/u);
  });

  it("forgets an account's backups when the account is deleted", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const first = await writeBackup(credential, host);
    const second = await writeBackup(credential, host);
    const attempt = crypto.randomUUID();
    await database
      .updateTable("users")
      .set({ deletionAttemptId: attempt, deletionFencedUntil: new Date(Date.now() + 60_000) })
      .where("id", "=", owner)
      .execute();
    await store.deleteAccount(owner, attempt);
    await backups.sweep();
    expect(storage.objects.size).toBe(0);
    expect(first.backupId).not.toBe(second.backupId);
  });
});
