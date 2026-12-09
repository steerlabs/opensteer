import { randomBytes } from "node:crypto";
import type { HostBackupCompleteRequest } from "@opensteer/control-plane-protocol/main-computer";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { MemoryConnectProvider } from "../account/memory-connect-provider.test-support.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { ControlPlaneStore } from "../database/store.js";
import { MemoryBackupStorage } from "./backup-storage.js";
import { DeploymentBackupService } from "./backups.js";
import { LocalBackupKeyring } from "./keyring.js";
import { MainComputerLeaseStore } from "./lease.js";
import {
  bearer,
  completionRequest,
  endLease,
  insertAccount,
  insertMacDeployment,
  resetDatabase,
  testHost,
  testIssuer,
  type TestHost,
} from "./main-computer.test-support.js";
import { DeploymentTransferService, leaseTransfer, transferProtectedBackups } from "./transfers.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
// The focused integration launcher supplies a disposable Account database.
const integration = databaseUrl ? describe : describe.skip;

/**
 * The rules every main computer change keeps, whatever path led there: one computer is current,
 * a superseded one can do nothing, nobody reaches another account's Opensteer, and a forgotten
 * backup cannot be read again.
 */
integration("main computer rules", () => {
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl ?? "postgresql://unconfigured",
    maxConnections: 6,
  });
  let clock = new Date();
  const now = () => clock;
  const storage = new MemoryBackupStorage();
  const connect = new ConnectLifecycleService(database, new MemoryConnectProvider(), {
    managedConnectDomain: "connect.main-computer.test.invalid",
  });
  const backups = new DeploymentBackupService(database, {
    keyring: new LocalBackupKeyring(randomBytes(32).toString("base64url")),
    storage,
    prefix: "deployment-backups",
    now,
    protectedBackups: transferProtectedBackups,
  });
  const transfers = new DeploymentTransferService(database, {
    backups,
    operationKey: randomBytes(32).toString("base64url"),
    issuer: testIssuer,
    now,
    settleConnectHandoff: (deploymentId) => connect.settleHandoff(deploymentId),
  });
  const lease = new MainComputerLeaseStore(database, { now, openTransfer: leaseTransfer });
  const store = new ControlPlaneStore(database, testIssuer, {
    portalOrigin: new URL("https://portal.main-computer.test.invalid"),
  });

  beforeAll(async () => {
    await migrateControlPlaneToLatest(database);
  });
  beforeEach(async () => {
    clock = new Date();
    await resetDatabase(database);
  });
  afterAll(async () => {
    await database.destroy();
  });

  const fence = (host: TestHost, epoch: number) => ({
    deploymentId: host.deploymentId,
    hostInstanceId: host.hostInstanceId,
    epoch,
  });
  const renewal = (host: TestHost, epoch: number) => ({
    ...fence(host, epoch),
    mainComputer: { kind: "mac" as const, name: "Mac" },
  });
  const device = { kind: "device" as const, deviceId: "device-next-mac", name: "Next Mac" };

  async function backup(credential: string, host: TestHost, epoch: number) {
    const archiveId = crypto.randomUUID();
    const started = await backups.begin(bearer(credential), {
      ...fence(host, epoch),
      archiveId,
      quiesced: true,
    });
    const part = await backups.signPart(bearer(credential), started.backupId, { partNumber: 1 });
    const bytes = randomBytes(32);
    const etag = storage.put(part.url, bytes);
    const manifest: HostBackupCompleteRequest["manifest"] = {
      archiveId,
      createdAt: clock.toISOString(),
      quiesced: true,
      sourceEpoch: epoch,
      hostVersion: "1.0.0",
      postgresMajor: 17,
      latestMigration: "0001_baseline",
    };
    await backups.complete(bearer(credential), started.backupId, {
      parts: [{ partNumber: 1, etag }],
      sizeBytes: bytes.byteLength,
      manifest,
    });
    return started.backupId;
  }

  /** Begins, seals and claims a change from `host` at `epoch`; answers the claim. */
  async function claimedChange(
    owner: Awaited<ReturnType<typeof insertAccount>>,
    credential: string,
    host: TestHost,
    epoch: number,
  ) {
    const begun = await transfers.begin(bearer(credential), {
      ...fence(host, epoch),
      target: device,
    });
    clock = new Date(clock.getTime() + 1_000);
    const backupId = await backup(credential, host, epoch);
    await transfers.attachArchive(bearer(credential), begun.transferId, { backupId });
    const claim = await transfers.claimForMac(owner, begun.transferId, {
      claimantKey: randomBytes(32).toString("base64url"),
      deviceId: device.deviceId,
    });
    return { transferId: begun.transferId, claim, backupId };
  }

  it("never has two current computers, even when two Hosts complete the same move at once", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const { transferId, claim } = await claimedChange(owner, credential, host, 1);

    const first = testHost(host.deploymentId);
    const second = testHost(host.deploymentId);
    const [results] = await Promise.all([
      Promise.allSettled([
        transfers.complete(transferId, completionRequest(claim, first)),
        transfers.complete(transferId, completionRequest(claim, second)),
      ]),
      lease.renew(bearer(credential), renewal(host, 1)),
    ]);
    const completed = results
      .filter((result) => result.status === "fulfilled")
      .map((result) => result.value);
    expect(completed).toHaveLength(1);
    const winner = results[0]!.status === "fulfilled" ? first : second;
    const loser = winner === first ? second : first;
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { reason: "main-computer-epoch-moved" },
    });

    // Exactly one instance is current, at the raised epoch; everyone else is superseded.
    await expect(
      lease.renew(bearer(completed[0]!.deploymentCredential), renewal(winner, 2)),
    ).resolves.toMatchObject({ status: "current", epoch: 2 });
    await expect(lease.renew(bearer(credential), renewal(host, 1))).resolves.toEqual({
      status: "superseded",
      epoch: 2,
    });
    const row = await database
      .selectFrom("deployments")
      .select(["epoch", "activeHostInstanceId"])
      .where("id", "=", host.deploymentId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ epoch: 2, activeHostInstanceId: winner.hostInstanceId });
    expect(row.activeHostInstanceId).not.toBe(loser.hostInstanceId);

    // A second move keeps the rule: only the newest of three instances is current.
    const next = await claimedChange(owner, completed[0]!.deploymentCredential, winner, 2);
    const third = testHost(host.deploymentId);
    const moved = await transfers.complete(next.transferId, completionRequest(next.claim, third));
    expect(moved.epoch).toBe(3);
    for (const [held, instance, epoch] of [
      [credential, host, 1],
      [completed[0]!.deploymentCredential, winner, 2],
    ] as const)
      await expect(lease.renew(bearer(held), renewal(instance, epoch))).resolves.toEqual({
        status: "superseded",
        epoch: 3,
      });
    await expect(
      lease.renew(bearer(moved.deploymentCredential), renewal(third, 3)),
    ).resolves.toMatchObject({ status: "current", epoch: 3 });

    // Restore is refused while the lease is live, and opens only once the lease runs out.
    await expect(transfers.restore(owner, host.deploymentId)).resolves.toMatchObject({
      status: "lease-active",
    });
    await endLease(database, host.deploymentId, clock);
    const restored = await transfers.restore(owner, host.deploymentId);
    expect(restored.status).toBe("opened");
    // While the restore is open, the old main computer cannot re-acquire its lease.
    await expect(
      lease.renew(bearer(moved.deploymentCredential), renewal(third, 3)),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-restore-open" });
    const restoreTransferId = restored.status === "opened" ? restored.transfer.transferId : "";
    const restoreClaim = await transfers.claimForMac(owner, restoreTransferId, {
      claimantKey: randomBytes(32).toString("base64url"),
    });
    // Completing from a stale from-epoch never flips.
    await database
      .updateTable("deployments")
      .set({ epoch: 4 })
      .where("id", "=", host.deploymentId)
      .execute();
    await expect(
      transfers.complete(
        restoreTransferId,
        completionRequest(restoreClaim, testHost(host.deploymentId)),
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-epoch-moved" });
  });

  it("leaves a superseded instance unable to back up, move, renew, or reach Connect", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const former = await store.authenticateHostCredential(bearer(credential));
    // Work the former instance had in flight when it was superseded.
    const uploading = await backups.begin(bearer(credential), {
      ...fence(host, 1),
      archiveId: crypto.randomUUID(),
      quiesced: false,
    });
    const { transferId, claim } = await claimedChange(owner, credential, host, 1);
    const target = testHost(host.deploymentId);
    await transfers.complete(transferId, completionRequest(claim, target));

    const unauthorized = { code: "unauthorized" };
    await expect(store.authenticateHostCredential(bearer(credential))).rejects.toMatchObject(
      unauthorized,
    );
    await expect(
      backups.begin(bearer(credential), {
        ...fence(host, 1),
        archiveId: crypto.randomUUID(),
        quiesced: true,
      }),
    ).rejects.toMatchObject(unauthorized);
    await expect(
      backups.signPart(bearer(credential), uploading.backupId, { partNumber: 1 }),
    ).rejects.toMatchObject(unauthorized);
    await expect(
      backups.complete(bearer(credential), uploading.backupId, {
        parts: [{ partNumber: 1, etag: '"deadbeef"' }],
        sizeBytes: 32,
        manifest: {
          archiveId: crypto.randomUUID(),
          createdAt: clock.toISOString(),
          quiesced: false,
          sourceEpoch: 1,
          hostVersion: "1.0.0",
          postgresMajor: 17,
          latestMigration: "0001_baseline",
        },
      }),
    ).rejects.toMatchObject(unauthorized);
    await expect(backups.abort(bearer(credential), uploading.backupId)).rejects.toMatchObject(
      unauthorized,
    );
    await expect(
      transfers.begin(bearer(credential), { ...fence(host, 1), target: device }),
    ).rejects.toMatchObject(unauthorized);
    await expect(
      transfers.attachArchive(bearer(credential), transferId, { backupId: uploading.backupId }),
    ).rejects.toMatchObject(unauthorized);
    await expect(transfers.cancelBySource(bearer(credential), transferId)).rejects.toMatchObject(
      unauthorized,
    );
    await expect(lease.renew(bearer(credential), renewal(host, 1))).resolves.toEqual({
      status: "superseded",
      epoch: 2,
    });
    // Even holding an authority resolved before the flip, Connect refuses it.
    await expect(
      connect.provision(former, host.deploymentId, {
        hostInstanceId: host.hostInstanceId,
        localOrigin: "http://127.0.0.1:4310",
        operationId: `cop_${crypto.randomUUID()}` as never,
      }),
    ).rejects.toThrow();
    expect(
      await database
        .selectFrom("deploymentConnectResources")
        .select("deploymentId")
        .where("deploymentId", "=", host.deploymentId)
        .execute(),
    ).toEqual([]);
  });

  it("answers another account's Opensteer, transfers and backups as not found", async () => {
    const owner = await insertAccount(database);
    const stranger = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const strangerMac = await insertMacDeployment(database, stranger);
    const begun = await transfers.begin(bearer(credential), { ...fence(host, 1), target: device });
    clock = new Date(clock.getTime() + 1_000);
    const backupId = await backup(credential, host, 1);
    const notFound = { code: "not_found" };

    // The stranger's own Host cannot touch this Opensteer's transfer or backups.
    await expect(
      transfers.attachArchive(bearer(strangerMac.credential), begun.transferId, { backupId }),
    ).rejects.toMatchObject(notFound);
    await expect(
      transfers.cancelBySource(bearer(strangerMac.credential), begun.transferId),
    ).rejects.toMatchObject(notFound);
    await expect(
      backups.signPart(bearer(strangerMac.credential), backupId, { partNumber: 1 }),
    ).rejects.toMatchObject(notFound);
    await expect(
      backups.complete(bearer(strangerMac.credential), backupId, {
        parts: [{ partNumber: 1, etag: '"deadbeef"' }],
        sizeBytes: 32,
        manifest: {
          archiveId: crypto.randomUUID(),
          createdAt: clock.toISOString(),
          quiesced: true,
          sourceEpoch: 1,
          hostVersion: "1.0.0",
          postgresMajor: 17,
          latestMigration: "0001_baseline",
        },
      }),
    ).rejects.toMatchObject(notFound);
    await expect(backups.abort(bearer(strangerMac.credential), backupId)).rejects.toMatchObject(
      notFound,
    );
    // The stranger, signed in, finds nothing either.
    await transfers.attachArchive(bearer(credential), begun.transferId, { backupId });
    await expect(
      transfers.claimForMac(stranger, begun.transferId, {
        claimantKey: randomBytes(32).toString("base64url"),
        deviceId: device.deviceId,
      }),
    ).rejects.toMatchObject(notFound);
    await expect(transfers.cancelByOwner(stranger, begun.transferId)).rejects.toMatchObject(
      notFound,
    );
    await expect(transfers.restore(stranger, host.deploymentId)).rejects.toMatchObject(notFound);
    expect(await store.listDeployments(stranger)).toEqual([
      expect.objectContaining({ id: strangerMac.host.deploymentId, transfer: null }),
    ]);
    // A Host completing with a stranger's Opensteer in its envelope is not this transfer's.
    const claim = await transfers.claimForMac(owner, begun.transferId, {
      claimantKey: randomBytes(32).toString("base64url"),
      deviceId: device.deviceId,
    });
    await expect(
      transfers.complete(begun.transferId, {
        ...completionRequest(claim, testHost(host.deploymentId)),
        completionToken: `otc_${randomBytes(32).toString("base64url")}`,
      }),
    ).rejects.toMatchObject(notFound);
  });

  it("makes a forgotten backup unreadable: its row, its key and its bytes all go", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const { transferId, claim, backupId } = await claimedChange(owner, credential, host, 1);
    const stored = await database
      .selectFrom("deploymentBackups")
      .select("wrappedKey")
      .where("id", "=", backupId)
      .executeTakeFirstOrThrow();
    expect(storage.get(claim.archive.url)).toBeDefined();

    await database.deleteFrom("deploymentBackups").where("id", "=", backupId).execute();
    // Before storage erasure even runs, no wrapped key remains anywhere in the database and
    // claiming the transfer can no longer recover a key.
    expect(
      await database
        .selectFrom("deploymentBackups")
        .selectAll()
        .where("deploymentId", "=", host.deploymentId)
        .execute(),
    ).toEqual([]);
    const purgesBeforeSweep = await database
      .selectFrom("deploymentBackupPurges")
      .selectAll()
      .execute();
    const transfersAfterDelete = await database
      .selectFrom("deploymentTransfers")
      .selectAll()
      .where("id", "=", transferId)
      .execute();
    expect(JSON.stringify(purgesBeforeSweep)).not.toContain(stored.wrappedKey);
    expect(JSON.stringify(transfersAfterDelete)).not.toContain(stored.wrappedKey);
    await expect(
      transfers.claimForMac(owner, transferId, {
        claimantKey: randomBytes(32).toString("base64url"),
        deviceId: device.deviceId,
      }),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-transfer-not-ready" });

    await backups.sweep();
    // After the sweep, the stored bytes are erased too.
    expect(storage.get(claim.archive.url)).toBeUndefined();
    expect(await database.selectFrom("deploymentBackupPurges").selectAll().execute()).toEqual([]);
  });
});
