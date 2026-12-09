import { randomBytes } from "node:crypto";
import type { HostBackupCompleteRequest } from "@opensteer/control-plane-protocol/main-computer";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { ControlPlaneStore } from "../database/store.js";
import { MemoryBackupStorage } from "./backup-storage.js";
import { DeploymentBackupService } from "./backups.js";
import { LocalBackupKeyring } from "./keyring.js";
import {
  bearer,
  completionRequest,
  insertAccount,
  insertMacDeployment,
  resetDatabase,
  testHost,
  testIssuer,
} from "./main-computer.test-support.js";
import { ownerTransferView } from "./owner-transfer.js";
import { DeploymentTransferService, transferProtectedBackups } from "./transfers.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
// The focused integration launcher supplies a disposable Account database.
const integration = databaseUrl ? describe : describe.skip;

integration("what a Mac moving Opensteer onto itself reads from the Account", () => {
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl ?? "postgresql://unconfigured",
    maxConnections: 4,
  });
  const storage = new MemoryBackupStorage();
  const backups = new DeploymentBackupService(database, {
    keyring: new LocalBackupKeyring(randomBytes(32).toString("base64url")),
    storage,
    prefix: "deployment-backups",
    protectedBackups: transferProtectedBackups,
  });
  const transfers = new DeploymentTransferService(database, {
    backups,
    operationKey: randomBytes(32).toString("base64url"),
    issuer: testIssuer,
  });
  const store = new ControlPlaneStore(database, testIssuer, {
    portalOrigin: new URL("https://portal.main-computer.test.invalid"),
  });
  const device = { kind: "device" as const, deviceId: "device-studio-mac", name: "Studio Mac" };

  beforeAll(async () => {
    await migrateControlPlaneToLatest(database);
  });
  beforeEach(async () => {
    await resetDatabase(database);
  });
  afterAll(async () => {
    await database.destroy();
  });

  /** A Mac main computer whose change to another Mac is ready and claimed. */
  async function claimedChange() {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const fence = {
      deploymentId: host.deploymentId,
      hostInstanceId: host.hostInstanceId,
      epoch: 1,
    };
    const begun = await transfers.begin(bearer(credential), { ...fence, target: device });
    const archiveId = crypto.randomUUID();
    const started = await backups.begin(bearer(credential), {
      ...fence,
      archiveId,
      quiesced: true,
    });
    const part = await backups.signPart(bearer(credential), started.backupId, { partNumber: 1 });
    const bytes = randomBytes(32);
    const etag = storage.put(part.url, bytes);
    const manifest: HostBackupCompleteRequest["manifest"] = {
      archiveId,
      createdAt: new Date().toISOString(),
      quiesced: true,
      sourceEpoch: 1,
      hostVersion: "1.0.0",
      postgresMajor: 17,
      latestMigration: "0001_baseline",
    };
    await backups.complete(bearer(credential), started.backupId, {
      parts: [{ partNumber: 1, etag }],
      sizeBytes: bytes.byteLength,
      manifest,
    });
    await transfers.attachArchive(bearer(credential), begun.transferId, {
      backupId: started.backupId,
    });
    const claim = await transfers.claimForMac(owner, begun.transferId, {
      claimantKey: randomBytes(32).toString("base64url"),
      deviceId: device.deviceId,
    });
    return { owner, host, transferId: begun.transferId, claim };
  }

  it("lists the active Host and the open transfer from one moment, even while the move completes", async () => {
    const { owner, host, transferId } = await claimedChange();
    const newHost = testHost(host.deploymentId);
    // The completion commits between the listing's first read and its later ones: the lock holds
    // the listing at its backups read while the move flips underneath it.
    let listing: ReturnType<ControlPlaneStore["listDeployments"]> | undefined;
    const competing = createControlPlaneDatabase({
      connectionString: databaseUrl ?? "postgresql://unconfigured",
      maxConnections: 2,
    });
    try {
      await competing.transaction().execute(async (tx) => {
        await sql`lock table deployment_backups in access exclusive mode`.execute(tx);
        listing = store.listDeployments(owner);
        await vi.waitFor(
          async () => {
            const blocked = await sql<{ count: number }>`
              select count(*)::int as count from pg_locks
              where relation = 'deployment_backups'::regclass and not granted`.execute(database);
            expect(blocked.rows[0]!.count).toBeGreaterThan(0);
          },
          { timeout: 30_000, interval: 50 },
        );
        await tx
          .updateTable("deployments")
          .set({ activeHostInstanceId: newHost.hostInstanceId })
          .where("id", "=", host.deploymentId)
          .execute();
        await tx
          .updateTable("deploymentTransfers")
          .set({
            state: "completed",
            completedHostInstanceId: newHost.hostInstanceId,
            completedAt: new Date(),
          })
          .where("id", "=", transferId)
          .execute();
      });
    } finally {
      await competing.destroy();
    }
    const [listed] = await listing!;
    // The moment before the flip, whole: the old Host and the transfer still open.
    expect(listed?.authority.hostInstanceId).toBe(host.hostInstanceId);
    expect(listed?.transfer).toMatchObject({ transferId, state: "ready" });
    // The next read is the moment after it, whole.
    const [after] = await store.listDeployments(owner);
    expect(after?.authority.hostInstanceId).toBe(newHost.hostInstanceId);
    expect(after?.transfer).toBeNull();
  });

  it("gives the owner a transfer's final state and who completed it, and nobody else anything", async () => {
    const { owner, host, transferId, claim } = await claimedChange();
    await expect(ownerTransferView(database, owner, transferId)).resolves.toEqual({
      transferId,
      deploymentId: host.deploymentId,
      kind: "change",
      state: "ready",
      completedHostInstanceId: null,
    });
    const target = testHost(host.deploymentId);
    await transfers.complete(transferId, completionRequest(claim, target));
    await expect(ownerTransferView(database, owner, transferId)).resolves.toMatchObject({
      state: "completed",
      completedHostInstanceId: target.hostInstanceId,
    });
    const stranger = await insertAccount(database);
    await expect(ownerTransferView(database, stranger, transferId)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("says cancelled for a transfer the owner cancelled", async () => {
    const { owner, transferId } = await claimedChange();
    await transfers.cancelByOwner(owner, transferId);
    await expect(ownerTransferView(database, owner, transferId)).resolves.toMatchObject({
      state: "cancelled",
      completedHostInstanceId: null,
    });
  });
});
