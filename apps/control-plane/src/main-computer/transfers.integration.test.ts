import { randomBytes } from "node:crypto";
import { generateKeyPairSync } from "node:crypto";
import type { HostBackupCompleteRequest } from "@opensteer/control-plane-protocol/main-computer";
import { sha256Base64Url } from "@opensteer/core/crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { MemoryConnectProvider } from "../account/memory-connect-provider.test-support.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { ControlPlaneStore } from "../database/store.js";
import { MemoryBackupStorage } from "./backup-storage.js";
import { DeploymentBackupService, keptBackups } from "./backups.js";
import { LocalBackupKeyring } from "./keyring.js";
import { flipSettleMilliseconds, MainComputerLeaseStore } from "./lease.js";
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
import {
  DeploymentTransferService,
  leaseTransfer,
  transferClaimMilliseconds,
  transferProtectedBackups,
} from "./transfers.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
// The focused integration launcher supplies a disposable Account database.
const integration = databaseUrl ? describe : describe.skip;

integration("moving an Opensteer to another computer", () => {
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl ?? "postgresql://unconfigured",
    maxConnections: 4,
  });
  let clock = new Date();
  const now = () => clock;
  const storage = new MemoryBackupStorage();
  const provider = new MemoryConnectProvider();
  /** Fails the next tunnel deletions, as a crash or an outage between the flip and its cut-off. */
  let failDeletes = 0;
  const realDelete = provider.delete.bind(provider);
  provider.delete = async (input) => {
    if (failDeletes > 0) {
      failDeletes -= 1;
      throw new Error("Cloudflare is unavailable");
    }
    return realDelete(input);
  };
  const connect = new ConnectLifecycleService(database, provider, {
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
    failDeletes = 0;
    await resetDatabase(database);
  });
  afterAll(async () => {
    await database.destroy();
  });

  const fence = (host: TestHost, epoch = 1) => ({
    deploymentId: host.deploymentId,
    hostInstanceId: host.hostInstanceId,
    epoch,
  });
  const device = { kind: "device" as const, deviceId: "device-studio-mac", name: "Studio Mac" };
  const claimant = () => randomBytes(32).toString("base64url");

  async function backup(credential: string, host: TestHost, quiesced: boolean, epoch = 1) {
    const archiveId = crypto.randomUUID();
    const started = await backups.begin(bearer(credential), {
      ...fence(host, epoch),
      archiveId,
      quiesced,
    });
    const part = await backups.signPart(bearer(credential), started.backupId, { partNumber: 1 });
    const bytes = randomBytes(32);
    const etag = storage.put(part.url, bytes);
    const manifest: HostBackupCompleteRequest["manifest"] = {
      archiveId,
      createdAt: clock.toISOString(),
      quiesced,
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
    return { ...started, bytes };
  }

  /** A Mac main computer that sealed, backed up and attached a change to another Mac. */
  async function readyChange() {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const begun = await transfers.begin(bearer(credential), { ...fence(host), target: device });
    const archive = await backup(credential, host, true);
    await transfers.attachArchive(bearer(credential), begun.transferId, {
      backupId: archive.backupId,
    });
    return { owner, host, credential, transferId: begun.transferId, archive };
  }

  it("flips a change onto another Mac in one step, and the former Mac keeps only `superseded`", async () => {
    const { owner, host, credential, transferId, archive } = await readyChange();
    // The source learns of its own change through the lease.
    await expect(lease.renew(bearer(credential), leaseRequest(host))).resolves.toMatchObject({
      status: "current",
      transfer: { transferId, kind: "change", state: "ready", target: device },
    });
    expect((await store.listDeployments(owner))[0]?.transfer).toEqual({
      transferId,
      kind: "change",
      state: "ready",
      target: device,
    });

    const key = claimant();
    const claim = await transfers.claimForMac(owner, transferId, {
      claimantKey: key,
      deviceId: device.deviceId,
    });
    expect(claim).toMatchObject({
      transferId,
      deploymentId: host.deploymentId,
      kind: "change",
      fromEpoch: 1,
      archive: { backupId: archive.backupId, sizeBytes: 32, dataKey: archive.dataKey },
    });
    expect(storage.get(claim.archive.url)).toEqual(archive.bytes);

    const target = testHost(host.deploymentId);
    const completed = await transfers.complete(transferId, completionRequest(claim, target));
    expect(completed).toMatchObject({ epoch: 2 });
    expect(completed.deploymentCredential).toMatch(/^osc_/u);
    // The same token and instance get the same answer.
    await expect(transfers.complete(transferId, completionRequest(claim, target))).resolves.toEqual(
      completed,
    );

    // The former instance: superseded, and nothing else.
    await expect(lease.renew(bearer(credential), leaseRequest(host))).resolves.toEqual({
      status: "superseded",
      epoch: 2,
    });
    await expect(
      backups.begin(bearer(credential), { ...fence(host), archiveId: "x", quiesced: false }),
    ).rejects.toMatchObject({ code: "unauthorized" });
    await expect(
      transfers.begin(bearer(credential), { ...fence(host), target: device }),
    ).rejects.toMatchObject({ code: "unauthorized" });
    await expect(store.authenticateHostCredential(bearer(credential))).rejects.toMatchObject({
      code: "unauthorized",
    });

    // The new instance holds the lease at epoch 2.
    await expect(
      lease.renew(bearer(completed.deploymentCredential), leaseRequest(target, 2)),
    ).resolves.toMatchObject({ status: "current", epoch: 2, transfer: null });
    const [listed] = await store.listDeployments(owner);
    expect(listed).toMatchObject({
      epoch: 2,
      transfer: null,
      leaseExpired: false,
      authority: { hostInstanceId: target.hostInstanceId, hostKeyFingerprint: target.fingerprint },
    });
  });

  it("answers a completion with the credential alone; the lease comes only from renewing", async () => {
    const { owner, host, transferId } = await readyChange();
    const claim = await transfers.claimForMac(owner, transferId, {
      claimantKey: claimant(),
      deviceId: device.deviceId,
    });
    const target = testHost(host.deploymentId);
    const completed = await transfers.complete(transferId, completionRequest(claim, target));
    expect(completed).toEqual({ deploymentCredential: expect.any(String), epoch: 2 });

    // The answer was lost; the target retries after the Account's lease ran out and a restore
    // opened. The replay hands back the credential, and no lease.
    clock = new Date(clock.getTime() + 2 * 60 * 60 * 1_000);
    const restore = await transfers.restore(owner, host.deploymentId);
    expect(restore).toMatchObject({ status: "opened" });
    const leaseEndsAt = (
      await database
        .selectFrom("deployments")
        .select("leaseExpiresAt")
        .where("id", "=", host.deploymentId)
        .executeTakeFirstOrThrow()
    ).leaseExpiresAt;
    await expect(
      transfers.complete(transferId, completionRequest(claim, target, { issuedAt: clock })),
    ).resolves.toEqual(completed);
    expect(
      (
        await database
          .selectFrom("deployments")
          .select("leaseExpiresAt")
          .where("id", "=", host.deploymentId)
          .executeTakeFirstOrThrow()
      ).leaseExpiresAt,
    ).toEqual(leaseEndsAt);
    // The one lease decision refuses it while the restore is open.
    await expect(
      lease.renew(bearer(completed.deploymentCredential), leaseRequest(target, 2)),
    ).rejects.toMatchObject({ reason: "main-computer-restore-open" });
  });

  it("lets Restore open a few minutes after a flip whose new main computer never renewed, not a full lease later", async () => {
    const { owner, host, transferId } = await readyChange();
    const claim = await transfers.claimForMac(owner, transferId, {
      claimantKey: claimant(),
      deviceId: device.deviceId,
    });
    const target = testHost(host.deploymentId);
    const flippedAt = clock;
    await transfers.complete(transferId, completionRequest(claim, target));
    // Right after the move, the new main computer does not look gone before its first renewal.
    expect((await store.listDeployments(owner))[0]).toMatchObject({
      epoch: 2,
      leaseExpired: false,
    });
    expect(await transfers.restore(owner, host.deploymentId)).toMatchObject({
      status: "lease-active",
      leaseEndsAt: new Date(flippedAt.getTime() + flipSettleMilliseconds).toISOString(),
    });
    // It died at once: once the short settle passes, Restore opens.
    clock = new Date(flippedAt.getTime() + flipSettleMilliseconds);
    await expect(transfers.restore(owner, host.deploymentId)).resolves.toMatchObject({
      status: "opened",
    });
  });

  it("keeps the credential recoverable for the pinned Host until its first renewal, however long it was away", async () => {
    const { owner, host, transferId } = await readyChange();
    const claim = await transfers.claimForMac(owner, transferId, {
      claimantKey: claimant(),
      deviceId: device.deviceId,
    });
    const target = testHost(host.deploymentId);
    const completed = await transfers.complete(transferId, completionRequest(claim, target));

    clock = new Date(clock.getTime() + 3 * 24 * 60 * 60 * 1_000);
    await transfers.sweep();
    await expect(
      transfers.complete(transferId, completionRequest(claim, target, { issuedAt: clock })),
    ).resolves.toEqual(completed);

    // Its renewal acknowledges the credential; a later replay is refused without saying "moved".
    await expect(
      lease.renew(bearer(completed.deploymentCredential), leaseRequest(target, 2)),
    ).resolves.toMatchObject({ status: "current", epoch: 2 });
    const refused = await transfers
      .complete(transferId, completionRequest(claim, target, { issuedAt: clock }))
      .catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: "conflict" });
    expect((refused as { reason?: string }).reason).toBeUndefined();
  });

  it("answers a repeated completion only to a fresh proof by the pinned Host key", async () => {
    const { owner, host, transferId } = await readyChange();
    const claim = await transfers.claimForMac(owner, transferId, {
      claimantKey: claimant(),
      deviceId: device.deviceId,
    });
    const target = testHost(host.deploymentId);
    await transfers.complete(transferId, completionRequest(claim, target));

    // The token and instance id alone, signed by another key, release nothing.
    const impostor = testHost(host.deploymentId, undefined, target.hostInstanceId);
    await expect(
      transfers.complete(transferId, completionRequest(claim, impostor)),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-epoch-moved" });
    // The pinned key with a proof that is not fresh, or not by its own key, releases nothing.
    await expect(
      transfers.complete(
        transferId,
        completionRequest(claim, target, { issuedAt: new Date(clock.getTime() - 10 * 60_000) }),
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-clock-wrong" });
    await expect(
      transfers.complete(
        transferId,
        completionRequest(claim, target, { signer: generateKeyPairSync("ed25519").privateKey }),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("revokes the former Mac's Connect tunnel at the flip, and the new Mac provisions its own", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const former = await store.authenticateHostCredential(bearer(credential));
    await connect.provision(former, host.deploymentId, {
      hostInstanceId: host.hostInstanceId,
      localOrigin: "http://127.0.0.1:4310",
      operationId: `cop_${crypto.randomUUID()}` as never,
    });
    const begun = await transfers.begin(bearer(credential), { ...fence(host), target: device });
    const archive = await backup(credential, host, true);
    await transfers.attachArchive(bearer(credential), begun.transferId, {
      backupId: archive.backupId,
    });
    const claim = await transfers.claimForMac(owner, begun.transferId, {
      claimantKey: claimant(),
      deviceId: device.deviceId,
    });
    const target = testHost(host.deploymentId);
    const completed = await transfers.complete(begun.transferId, completionRequest(claim, target));

    const resource = await database
      .selectFrom("deploymentConnectResources")
      .select(["state", "handoffOperationId"])
      .where("deploymentId", "=", host.deploymentId)
      .executeTakeFirstOrThrow();
    expect(resource).toEqual({ state: "revoked", handoffOperationId: null });
    expect(provider.calls.at(-1)).toMatchObject({ call: "delete" });
    await expect(
      connect.provision(former, host.deploymentId, {
        hostInstanceId: host.hostInstanceId,
        localOrigin: "http://127.0.0.1:4310",
        operationId: `cop_${crypto.randomUUID()}` as never,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    const current = await store.authenticateHostCredential(bearer(completed.deploymentCredential));
    await expect(
      connect.provision(current, host.deploymentId, {
        hostInstanceId: target.hostInstanceId,
        localOrigin: "http://127.0.0.1:4310",
        operationId: `cop_${crypto.randomUUID()}` as never,
      }),
    ).resolves.toMatchObject({ hostInstanceId: target.hostInstanceId });
  });

  it("owes the former connector's cut-off when it fails at the flip: the next provision and the sweep settle it first", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const former = await store.authenticateHostCredential(bearer(credential));
    const provisioned = await connect.provision(former, host.deploymentId, {
      hostInstanceId: host.hostInstanceId,
      localOrigin: "http://127.0.0.1:4310",
      operationId: `cop_${crypto.randomUUID()}` as never,
    });
    const begun = await transfers.begin(bearer(credential), { ...fence(host), target: device });
    const archive = await backup(credential, host, true);
    await transfers.attachArchive(bearer(credential), begun.transferId, {
      backupId: archive.backupId,
    });
    const claim = await transfers.claimForMac(owner, begun.transferId, {
      claimantKey: claimant(),
      deviceId: device.deviceId,
    });
    const target = testHost(host.deploymentId);
    failDeletes = 3;
    // The flip commits whatever the cut-off does; the cut-off stays owed on the resource.
    const completed = await transfers.complete(begun.transferId, completionRequest(claim, target));
    const owed = () =>
      database
        .selectFrom("deploymentConnectResources")
        .select(["state", "handoffOperationId"])
        .where("deploymentId", "=", host.deploymentId)
        .executeTakeFirstOrThrow();
    expect((await owed()).handoffOperationId).not.toBeNull();
    // The old credential reaches no Connect call at all.
    await expect(store.authenticateHostCredential(bearer(credential))).rejects.toMatchObject({
      code: "unauthorized",
    });
    // The sweep retries and fails again, still owed; the new Host's provision fails rather than
    // run beside the old connector.
    const sweepErrors: unknown[] = [];
    await connect.sweepHandoffs((_, error) => sweepErrors.push(error));
    expect(sweepErrors).toHaveLength(1);
    const current = await store.authenticateHostCredential(bearer(completed.deploymentCredential));
    const request = {
      hostInstanceId: target.hostInstanceId,
      localOrigin: "http://127.0.0.1:4310",
      operationId: `cop_${crypto.randomUUID()}` as never,
    };
    await expect(connect.provision(current, host.deploymentId, request)).rejects.toThrow();
    expect((await owed()).handoffOperationId).not.toBeNull();
    // Once Cloudflare answers, the provision deletes the old tunnel first, then makes the new one
    // at the same address.
    provider.calls.length = 0;
    await expect(
      connect.provision(current, host.deploymentId, {
        ...request,
        operationId: `cop_${crypto.randomUUID()}` as never,
      }),
    ).resolves.toMatchObject({ routeOrigin: provisioned.routeOrigin });
    expect(provider.calls.map(({ call }) => call)).toEqual(["delete", "ensure"]);
    await expect(owed()).resolves.toEqual({ state: "ready", handoffOperationId: null });
  });

  it("holds a claim for its claimer, and refuses a bad completion", async () => {
    const { owner, host, transferId } = await readyChange();
    const key = claimant();
    const first = await transfers.claimForMac(owner, transferId, {
      claimantKey: key,
      deviceId: device.deviceId,
    });
    await expect(
      transfers.claimForMac(owner, transferId, {
        claimantKey: claimant(),
        deviceId: device.deviceId,
      }),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-transfer-claimed" });
    await expect(
      transfers.claimForMac(owner, transferId, { claimantKey: key, deviceId: "another-mac" }),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-target-unavailable" });
    // Claiming again replaces the token; the first stops working (and with a valid proof returns
    // an authenticated refusal rather than an unauthenticated 404).
    const second = await transfers.claimForMac(owner, transferId, {
      claimantKey: key,
      deviceId: device.deviceId,
    });
    expect(second.completionToken).not.toBe(first.completionToken);
    const target = testHost(host.deploymentId);
    await expect(
      transfers.complete(transferId, completionRequest(first, target)),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-transfer-not-ready" });
    await expect(
      transfers.complete(
        transferId,
        completionRequest({ ...first, completionToken: `otc_${"Z".repeat(43)}` }, target),
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      transfers.complete(
        transferId,
        completionRequest(second, target, { signer: generateKeyPairSync("ed25519").privateKey }),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      transfers.complete(
        transferId,
        completionRequest(second, target, { issuedAt: new Date(Date.now() - 10 * 60_000) }),
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-clock-wrong" });
    // Signed right, only at the wrong time (this computer's clock is ahead): said so, never final.
    await expect(
      transfers.complete(
        transferId,
        completionRequest(second, target, { issuedAt: new Date(Date.now() + 10 * 60_000) }),
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-clock-wrong" });
    await expect(
      transfers.complete(transferId, completionRequest(second, testHost())),
    ).rejects.toMatchObject({ code: "bad_request" });
    // After a claim lapses, another claimer may take over.
    clock = new Date(clock.getTime() + 31 * 60_000);
    await expect(
      transfers.claimForMac(owner, transferId, {
        claimantKey: claimant(),
        deviceId: device.deviceId,
      }),
    ).resolves.toMatchObject({ transferId });
  });

  it("keeps one open change, sealed by a quiesced backup made after it began", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const early = await backup(credential, host, true);
    clock = new Date(clock.getTime() + 1_000);
    const begun = await transfers.begin(bearer(credential), { ...fence(host), target: device });
    await expect(
      transfers.begin(bearer(credential), { ...fence(host), target: device }),
    ).resolves.toEqual(begun);
    await expect(
      transfers.begin(bearer(credential), { ...fence(host), target: { ...device, deviceId: "b" } }),
    ).rejects.toMatchObject({ reason: "main-computer-transfer-open" });
    await expect(
      transfers.begin(bearer(credential), {
        ...fence(host),
        target: { kind: "cloud-computer", computerId: "cc_unknown" },
      }),
    ).rejects.toMatchObject({ reason: "main-computer-transfer-open" });
    await expect(
      transfers.attachArchive(bearer(credential), begun.transferId, { backupId: early.backupId }),
    ).rejects.toMatchObject({ code: "bad_request" });
    const live = await backup(credential, host, false);
    await expect(
      transfers.attachArchive(bearer(credential), begun.transferId, { backupId: live.backupId }),
    ).rejects.toMatchObject({ code: "bad_request" });
    await expect(
      transfers.claimForMac(owner, begun.transferId, {
        claimantKey: claimant(),
        deviceId: device.deviceId,
      }),
    ).rejects.toMatchObject({ reason: "main-computer-transfer-not-ready" });

    const sealed = await backup(credential, host, true);
    await transfers.attachArchive(bearer(credential), begun.transferId, {
      backupId: sealed.backupId,
    });
    // Retention keeps the attached backup however many come after it.
    for (let index = 0; index < keptBackups + 1; index += 1) {
      clock = new Date(clock.getTime() + 1_000);
      await backup(credential, host, false);
    }
    expect(
      await database
        .selectFrom("deploymentBackups")
        .select("id")
        .where("id", "=", sealed.backupId)
        .executeTakeFirst(),
    ).toBeDefined();

    // The source cancels and carries on; the lease tells it so.
    await expect(transfers.cancelBySource(bearer(credential), begun.transferId)).resolves.toEqual({
      transferId: begun.transferId,
      state: "cancelled",
    });
    await expect(lease.renew(bearer(credential), leaseRequest(host))).resolves.toMatchObject({
      status: "current",
      epoch: 1,
      transfer: { transferId: begun.transferId, state: "cancelled" },
    });
  });

  it("restores only after the lease ran out, from the newest backup, and the old Mac cannot return", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    await expect(transfers.restore(owner, host.deploymentId)).resolves.toMatchObject({
      status: "lease-active",
    });
    await endLease(database, host.deploymentId, clock);
    await expect(transfers.restore(owner, host.deploymentId)).rejects.toMatchObject({
      reason: "main-computer-no-backup",
    });
    // Written while the Mac still held its lease, before it went silent.
    await database
      .updateTable("deployments")
      .set({ leaseExpiresAt: new Date(Date.now() + 60_000) })
      .where("id", "=", host.deploymentId)
      .execute();
    await backup(credential, host, false);
    clock = new Date(clock.getTime() + 1_000);
    const newest = await backup(credential, host, false);
    await endLease(database, host.deploymentId, clock);

    const opened = await transfers.restore(owner, host.deploymentId);
    expect(opened).toMatchObject({
      status: "opened",
      transfer: { kind: "restore", state: "ready", target: null },
      backup: { backupId: newest.backupId },
    });
    await expect(transfers.restore(owner, host.deploymentId)).resolves.toEqual(opened);
    // The old Mac comes back: it is refused rather than made current again.
    await expect(lease.renew(bearer(credential), leaseRequest(host))).rejects.toMatchObject({
      reason: "main-computer-restore-open",
    });

    const transferId = opened.status === "opened" ? opened.transfer.transferId : "";
    const claim = await transfers.claimForMac(owner, transferId, { claimantKey: claimant() });
    expect(claim.archive.backupId).toBe(newest.backupId);
    const target = testHost(host.deploymentId);
    const completed = await transfers.complete(transferId, completionRequest(claim, target));
    expect(completed.epoch).toBe(2);
    await expect(lease.renew(bearer(credential), leaseRequest(host))).resolves.toEqual({
      status: "superseded",
      epoch: 2,
    });
  });

  it("lets the owner cancel, and a ready transfer nobody completed lapses after a day", async () => {
    const first = await readyChange();
    await expect(transfers.cancelByOwner(first.owner, first.transferId)).resolves.toEqual({
      transferId: first.transferId,
      state: "cancelled",
    });
    const second = await readyChange();
    clock = new Date(clock.getTime() + 24 * 60 * 60 * 1_000 + 1);
    await transfers.sweep();
    expect(
      (
        await database
          .selectFrom("deploymentTransfers")
          .select("state")
          .where("id", "=", second.transferId)
          .executeTakeFirstOrThrow()
      ).state,
    ).toBe("cancelled");
  });

  it("answers another account as if the transfer or Deployment did not exist", async () => {
    const { host, transferId } = await readyChange();
    const stranger = await insertAccount(database);
    await expect(transfers.cancelByOwner(stranger, transferId)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      transfers.claimForMac(stranger, transferId, { claimantKey: claimant(), deviceId: "d" }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(transfers.restore(stranger, host.deploymentId)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("returns authenticated terminal answers for replaced Restore claims and cancelled transfers", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    await backup(credential, host, false);
    await endLease(database, host.deploymentId, clock);

    const opened = await transfers.restore(owner, host.deploymentId);
    expect(opened.status).toBe("opened");
    const transferId = opened.status === "opened" ? opened.transfer.transferId : "";

    // Cloud Computer 1 claims the Restore first.
    const computerId = "cc_11111111-1111-4111-8111-111111111111";
    const computerClaimantKey = claimant();
    const firstClaim = await transfers.claimForCloudComputer(
      computerId,
      owner,
      host.deploymentId,
      computerClaimantKey,
    );
    expect(firstClaim).not.toBeNull();
    const firstTokenSha256 = sha256Base64Url(firstClaim!.completionToken);

    // While Cloud Computer 1 holds the claim, transfer status says active.
    await expect(
      transfers.cloudComputerTransferStatus({
        computerId,
        accountId: owner,
        deploymentId: host.deploymentId,
        claimantKey: computerClaimantKey,
        request: { transferId, completionTokenSha256: firstTokenSha256 },
      }),
    ).resolves.toEqual({ status: "active" });

    // Cloud Computer 1's claim expires and a Mac replaces the claim.
    clock = new Date(clock.getTime() + transferClaimMilliseconds + 1);
    const macClaim = await transfers.claimForMac(owner, transferId, { claimantKey: claimant() });
    expect(macClaim.completionToken).not.toBe(firstClaim!.completionToken);

    // Cloud Computer 1's replaced token still authenticates its Host proof and gets an explicit
    // refusal rather than an unauthenticated 404.
    const losingHost = testHost(host.deploymentId);
    await expect(
      transfers.complete(
        transferId,
        completionRequest(firstClaim!, losingHost, { issuedAt: clock }),
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-transfer-not-ready" });
    // A bad proof with the replaced token is still rejected before revealing transfer state.
    const badProof = completionRequest(firstClaim!, losingHost, { issuedAt: clock });
    await expect(
      transfers.complete(transferId, {
        ...badProof,
        proof: { ...badProof.proof, signature: "A".repeat(86) },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    // And the controller's authenticated status check says its claim was replaced.
    await expect(
      transfers.cloudComputerTransferStatus({
        computerId,
        accountId: owner,
        deploymentId: host.deploymentId,
        claimantKey: computerClaimantKey,
        request: { transferId, completionTokenSha256: firstTokenSha256 },
      }),
    ).resolves.toEqual({ status: "claim-replaced" });

    // The Mac completes the Restore; the losing target now gets authenticated epoch-moved and
    // completed-elsewhere.
    const winningMac = testHost(host.deploymentId);
    await transfers.complete(
      transferId,
      completionRequest(macClaim, winningMac, { issuedAt: clock }),
    );
    await expect(
      transfers.complete(
        transferId,
        completionRequest(firstClaim!, losingHost, { issuedAt: clock }),
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-epoch-moved" });
    await expect(
      transfers.cloudComputerTransferStatus({
        computerId,
        accountId: owner,
        deploymentId: host.deploymentId,
        claimantKey: computerClaimantKey,
        request: { transferId, completionTokenSha256: firstTokenSha256 },
      }),
    ).resolves.toEqual({ status: "completed-elsewhere" });

    // Cancelled transfer returns explicit cancelled status.
    const cancelled = await readyChange();
    await transfers.cancelByOwner(cancelled.owner, cancelled.transferId);
    await expect(
      transfers.cloudComputerTransferStatus({
        computerId,
        accountId: cancelled.owner,
        deploymentId: cancelled.host.deploymentId,
        claimantKey: computerClaimantKey,
        request: { transferId: cancelled.transferId },
      }),
    ).resolves.toEqual({ status: "cancelled" });
  });

  function leaseRequest(host: TestHost, epoch = 1) {
    return {
      ...fence(host, epoch),
      mainComputer: { kind: "mac" as const, name: "Mac" },
    };
  }
});
