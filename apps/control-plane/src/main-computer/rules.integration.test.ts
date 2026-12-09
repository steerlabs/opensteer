import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { MemoryConnectProvider } from "../account/memory-connect-provider.test-support.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { ControlPlaneStore } from "../database/store.js";
import { MainComputerLeaseStore } from "./lease.js";
import {
  bearer,
  completionRequest,
  insertAccount,
  insertMacDeployment,
  publishConnectRoute,
  resetDatabase,
  sourceArchive,
  testHost,
  testIssuer,
  type TestHost,
} from "./main-computer.test-support.js";
import { DeploymentTransferService, leaseTransfer } from "./transfers.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
// The focused integration launcher supplies a disposable Account database.
const integration = databaseUrl ? describe : describe.skip;

/**
 * The rules every main computer change keeps, whatever path led there: one computer is current,
 * a superseded one can do nothing, and nobody reaches another account's Opensteer.
 */
integration("main computer rules", () => {
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl ?? "postgresql://unconfigured",
    maxConnections: 6,
  });
  let clock = new Date();
  const now = () => clock;
  const connect = new ConnectLifecycleService(database, new MemoryConnectProvider(), {
    managedConnectDomain: "connect.main-computer.test.invalid",
  });
  const transfers = new DeploymentTransferService(database, {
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

  /** Begins, seals and claims a change from `host` at `epoch`; answers the claim. */
  async function claimedChange(
    owner: Awaited<ReturnType<typeof insertAccount>>,
    credential: string,
    host: TestHost,
    epoch: number,
  ) {
    await publishConnectRoute(database, host.deploymentId);
    const begun = await transfers.begin(bearer(credential), {
      ...fence(host, epoch),
      target: device,
      archive: "source",
    });
    await transfers.attachArchive(bearer(credential), begun.transferId, sourceArchive(epoch));
    const claim = await transfers.claimForMac(owner, begun.transferId, {
      claimantKey: randomBytes(32).toString("base64url"),
      archive: "source",
      deviceId: device.deviceId,
    });
    return { transferId: begun.transferId, claim };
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

    // Start new waits while the lease is live.
    await expect(transfers.abandon(owner, host.deploymentId, connect)).resolves.toMatchObject({
      status: "lease-active",
    });
    // Completing from a stale from-epoch never flips.
    const stale = await claimedChange(owner, moved.deploymentCredential, third, 3);
    await database
      .updateTable("deployments")
      .set({ epoch: 4 })
      .where("id", "=", host.deploymentId)
      .execute();
    await expect(
      transfers.complete(
        stale.transferId,
        completionRequest(stale.claim, testHost(host.deploymentId)),
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-epoch-moved" });
  });

  it("leaves a superseded instance unable to move, renew, or reach Connect", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const former = await store.authenticateHostCredential(bearer(credential));
    const { transferId, claim } = await claimedChange(owner, credential, host, 1);
    const target = testHost(host.deploymentId);
    await transfers.complete(transferId, completionRequest(claim, target));

    const unauthorized = { code: "unauthorized" };
    await expect(store.authenticateHostCredential(bearer(credential))).rejects.toMatchObject(
      unauthorized,
    );
    await expect(
      transfers.begin(bearer(credential), { ...fence(host, 1), target: device, archive: "source" }),
    ).rejects.toMatchObject(unauthorized);
    await expect(
      transfers.attachArchive(bearer(credential), transferId, sourceArchive()),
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

  it("answers another account's Opensteer and transfers as not found", async () => {
    const owner = await insertAccount(database);
    const stranger = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const strangerMac = await insertMacDeployment(database, stranger);
    await publishConnectRoute(database, host.deploymentId);
    const begun = await transfers.begin(bearer(credential), {
      ...fence(host, 1),
      target: device,
      archive: "source",
    });
    const notFound = { code: "not_found" };

    // The stranger's own Host cannot touch this Opensteer's transfer.
    await expect(
      transfers.attachArchive(bearer(strangerMac.credential), begun.transferId, sourceArchive()),
    ).rejects.toMatchObject(notFound);
    await expect(
      transfers.cancelBySource(bearer(strangerMac.credential), begun.transferId),
    ).rejects.toMatchObject(notFound);
    // The stranger, signed in, finds nothing either.
    await transfers.attachArchive(bearer(credential), begun.transferId, sourceArchive());
    await expect(
      transfers.claimForMac(stranger, begun.transferId, {
        claimantKey: randomBytes(32).toString("base64url"),
        archive: "source",
        deviceId: device.deviceId,
      }),
    ).rejects.toMatchObject(notFound);
    await expect(transfers.cancelByOwner(stranger, begun.transferId)).rejects.toMatchObject(
      notFound,
    );
    await expect(transfers.abandon(stranger, host.deploymentId, connect)).rejects.toMatchObject(
      notFound,
    );
    expect(await store.listDeployments(stranger)).toEqual([
      expect.objectContaining({ id: strangerMac.host.deploymentId, transfer: null }),
    ]);
    // A Host completing with a stranger's Opensteer in its envelope is not this transfer's.
    const claim = await transfers.claimForMac(owner, begun.transferId, {
      claimantKey: randomBytes(32).toString("base64url"),
      archive: "source",
      deviceId: device.deviceId,
    });
    await expect(
      transfers.complete(begun.transferId, {
        ...completionRequest(claim, testHost(host.deploymentId)),
        completionToken: `otc_${randomBytes(32).toString("base64url")}`,
      }),
    ).rejects.toMatchObject(notFound);
  });
});
