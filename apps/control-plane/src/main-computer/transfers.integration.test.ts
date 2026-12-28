import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { transferArchiveDownloadPath } from "@opensteer/control-plane-protocol/main-computer";
import { sha256Base64Url } from "@opensteer/core/crypto";
import {
  PersonalHostAccessRouteEnvelopeSchema,
  personalHostAccessRouteSigningBytes,
} from "@opensteer/deployment-authority/personal-access-route";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { MemoryConnectProvider } from "../account/memory-connect-provider.test-support.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { ControlPlaneStore } from "../database/store.js";
import { flipSettleMilliseconds, MainComputerLeaseStore } from "./lease.js";
import {
  endLease,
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
import {
  DeploymentTransferService,
  leaseTransfer,
  transferClaimMilliseconds,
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
  const provider = new MemoryConnectProvider();
  /** Fails the next cut-offs, as a crash or an outage between the flip and its cut-off. */
  let failCutOffs = 0;
  const unavailable = () => {
    if (failCutOffs === 0) return;
    failCutOffs -= 1;
    throw new Error("Cloudflare is unavailable");
  };
  const realRotate = provider.rotateConnectorToken.bind(provider);
  provider.rotateConnectorToken = async (...input) => {
    unavailable();
    return realRotate(...input);
  };
  const realDelete = provider.delete.bind(provider);
  provider.delete = async (input) => {
    unavailable();
    return realDelete(input);
  };
  const notKept: unknown[] = [];
  const connect = new ConnectLifecycleService(database, provider, {
    managedConnectDomain: "connect.main-computer.test.invalid",
    onTunnelNotKept: (error) => notKept.push(error),
  });
  const transfers = new DeploymentTransferService(database, {
    operationKey: randomBytes(32).toString("base64url"),
    issuer: testIssuer,
    now,
    settleConnectHandoff: (deploymentId) => connect.settleHandoff(deploymentId),
    // Every Cloud Computer named is waiting for this Opensteer; none is ever flipped onto here.
    cloudComputers: {
      isAdoptingTarget: async () => true,
      placement: async () => undefined,
      flip: async () => false,
      afterFlip: () => undefined,
    },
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
    failCutOffs = 0;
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

  const sealedArchive = (transferId: string) =>
    database
      .selectFrom("deploymentTransfers")
      .select("sealedArchive")
      .where("id", "=", transferId)
      .executeTakeFirstOrThrow()
      .then((row) => row.sealedArchive);

  /** A Mac main computer that sealed, wrote its archive and said so, for a change to another Mac. */
  async function readyChange(
    target: typeof device | { kind: "cloud-computer"; computerId: string } = device,
  ) {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const origin = await publishConnectRoute(database, host.deploymentId);
    const begun = await transfers.begin(bearer(credential), {
      ...fence(host),
      target,
      archive: "source",
    });
    const archive = sourceArchive();
    await transfers.attachArchive(bearer(credential), begun.transferId, archive);
    return { owner, host, credential, origin, transferId: begun.transferId, archive };
  }

  it("flips a change onto another Mac in one step, and the former Mac keeps only `superseded`", async () => {
    const { owner, host, credential, origin, transferId, archive } = await readyChange();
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
      archive: "source",
      deviceId: device.deviceId,
    });
    expect(claim).toMatchObject({
      transferId,
      deploymentId: host.deploymentId,
      kind: "change",
      fromEpoch: 1,
      // Fetched from the source itself, at the Deployment's Connect address.
      archive: {
        sizeBytes: archive.sizeBytes,
        manifest: archive.manifest,
        dataKey: archive.dataKey,
        url: `${origin}${transferArchiveDownloadPath(transferId)}`,
        downloadToken: archive.downloadToken,
      },
    });

    const target = testHost(host.deploymentId);
    const completed = await transfers.complete(transferId, completionRequest(claim, target));
    expect(completed).toMatchObject({ epoch: 2 });
    expect(completed.deploymentCredential).toMatch(/^osc_/u);
    // The key and download token are gone with the open transfer.
    await expect(sealedArchive(transferId)).resolves.toBeNull();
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
      transfers.begin(bearer(credential), { ...fence(host), target: device, archive: "source" }),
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
      archive: "source",
      deviceId: device.deviceId,
    });
    const target = testHost(host.deploymentId);
    const completed = await transfers.complete(transferId, completionRequest(claim, target));
    expect(completed).toEqual({ deploymentCredential: expect.any(String), epoch: 2 });

    // The answer was lost; the target retries after the Account's lease ran out. The replay hands
    // back the credential, and no lease.
    clock = new Date(clock.getTime() + 2 * 60 * 60 * 1_000);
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
    // Its lease comes from renewing.
    await expect(
      lease.renew(bearer(completed.deploymentCredential), leaseRequest(target, 2)),
    ).resolves.toMatchObject({ status: "current", epoch: 2 });
  });

  it("offers Start new a few minutes after a flip whose new main computer never renewed, not a full lease later", async () => {
    const { owner, host, transferId } = await readyChange();
    const claim = await transfers.claimForMac(owner, transferId, {
      claimantKey: claimant(),
      archive: "source",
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
    expect(await transfers.abandon(owner, host.deploymentId, connect)).toMatchObject({
      status: "lease-active",
      leaseEndsAt: new Date(flippedAt.getTime() + flipSettleMilliseconds).toISOString(),
    });
    // It died at once: once the short settle passes, Start new goes ahead.
    clock = new Date(flippedAt.getTime() + flipSettleMilliseconds);
    await expect(transfers.abandon(owner, host.deploymentId, connect)).resolves.toEqual({
      status: "abandoned",
    });
  });

  it("keeps the credential recoverable for the pinned Host until its first renewal, however long it was away", async () => {
    const { owner, host, transferId } = await readyChange();
    const claim = await transfers.claimForMac(owner, transferId, {
      claimantKey: claimant(),
      archive: "source",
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
      archive: "source",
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

  it("lets a Mac take Opensteer back from the copy it kept, only once the main computer is silent", async () => {
    const { owner, host, transferId } = await readyChange();
    const moved = await transfers.claimForMac(owner, transferId, {
      claimantKey: claimant(),
      archive: "source",
      deviceId: device.deviceId,
    });
    const main = testHost(host.deploymentId);
    const { deploymentCredential } = await transfers.complete(
      transferId,
      completionRequest(moved, main),
    );
    const renew = () => lease.renew(bearer(deploymentCredential), leaseRequest(main, 2));
    const ask = { claimantKey: claimant(), hostInstanceId: host.hostInstanceId };
    const reclaim = async (from = ask, account = owner) => {
      const answer = await transfers.reclaim(account, host.deploymentId, from);
      if (answer.status !== "claimed") throw new Error(answer.status);
      return { ...moved, ...answer };
    };

    await expect(renew()).resolves.toMatchObject({ status: "current" });
    await expect(reclaim()).rejects.toThrow("lease-active");
    await endLease(database, host.deploymentId, clock);
    // Only what was once this Opensteer's main computer, and only its owner.
    await expect(
      reclaim({ ...ask, hostInstanceId: testHost().hostInstanceId }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(reclaim({ ...ask, hostInstanceId: main.hostInstanceId })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(reclaim(ask, await insertAccount(database))).rejects.toMatchObject({
      code: "not_found",
    });

    // Asked again after a lost answer: the same transfer, a new token.
    const lost = await reclaim();
    const early = await reclaim();
    expect(early.transferId).toBe(lost.transferId);
    expect(early.completionToken).not.toBe(lost.completionToken);
    // The main computer answers after all, so nothing takes over from it.
    await expect(renew()).resolves.toMatchObject({ status: "current", transfer: null });
    const back = testHost(host.deploymentId);
    await expect(
      transfers.complete(early.transferId, completionRequest(early, back)),
    ).rejects.toMatchObject({ reason: "main-computer-transfer-not-ready" });

    await endLease(database, host.deploymentId, clock);
    const claimed = await reclaim();
    expect(claimed).toMatchObject({ fromEpoch: 2 });
    const { deploymentCredential: own, epoch } = await transfers.complete(
      claimed.transferId,
      completionRequest(claimed, back),
    );
    expect(epoch).toBe(3);
    await expect(renew()).resolves.toEqual({ status: "superseded", epoch: 3 });
    await expect(lease.renew(bearer(own), leaseRequest(back, 3))).resolves.toMatchObject({
      status: "current",
    });
  });

  it("tells the Mac that goes on from its copy the last route's number, so the Account takes its own route", async () => {
    const { owner, host, credential, transferId } = await readyChange();
    /** Asks for a tunnel and publishes the route this Host signed for it, as a Host does. */
    const publish = async (from: TestHost, hostCredential: string, generation: number) => {
      const authority = await store.authenticateHostCredential(bearer(hostCredential));
      const { routeOrigin: origin } = await connect.provision(authority, host.deploymentId, {
        hostInstanceId: from.hostInstanceId,
        localOrigin: "http://127.0.0.1:4310",
        operationId: `cop_${crypto.randomUUID()}` as never,
      });
      const document = {
        authority: from.envelope.document,
        documentVersion: 2,
        purpose: "opensteer-personal-access-route",
        route: { generation, kind: "connect", origin },
      } as const;
      return store.projectConnect(authority, {
        accessRoute: PersonalHostAccessRouteEnvelopeSchema.parse({
          document,
          publicKey: from.envelope.publicKey,
          schemaVersion: 1,
          signature: sign(
            null,
            personalHostAccessRouteSigningBytes(document),
            from.privateKey,
          ).toString("base64url"),
        }),
        generation,
        hostInstanceId: from.hostInstanceId,
        origin,
        state: "ready",
      });
    };
    // The Mac's copy ends here, at 4. The next computer goes on after it and changes it twice more.
    await publish(host, credential, 4);
    const moved = await transfers.claimForMac(owner, transferId, {
      claimantKey: claimant(),
      archive: "source",
      deviceId: device.deviceId,
    });
    const main = testHost(host.deploymentId);
    const { deploymentCredential } = await transfers.complete(
      transferId,
      completionRequest(moved, main),
    );
    for (const generation of [5, 6, 7]) await publish(main, deploymentCredential, generation);

    await endLease(database, host.deploymentId, clock);
    const answer = await transfers.reclaim(owner, host.deploymentId, {
      claimantKey: claimant(),
      hostInstanceId: host.hostInstanceId,
    });
    if (answer.status !== "claimed") throw new Error(answer.status);
    expect(answer.connectGeneration).toBe(7);
    const back = testHost(host.deploymentId);
    const { deploymentCredential: own } = await transfers.complete(
      answer.transferId,
      completionRequest({ ...moved, ...answer }, back),
    );
    // What the copy alone would come to, and the last number again: not another computer's route.
    await expect(publish(back, own, 5)).rejects.toMatchObject({ code: "stale_projection" });
    await expect(publish(back, own, 7)).rejects.toMatchObject({ code: "conflict" });
    await expect(publish(back, own, answer.connectGeneration + 1)).resolves.toMatchObject({
      generation: 8,
      state: "ready",
    });
  });

  it("locks the former Mac out of the tunnel at the flip, and the new Mac goes on with it: the address is never gone", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const former = await store.authenticateHostCredential(bearer(credential));
    const before = await connect.provision(former, host.deploymentId, {
      hostInstanceId: host.hostInstanceId,
      localOrigin: "http://127.0.0.1:4310",
      operationId: `cop_${crypto.randomUUID()}` as never,
    });
    const resource = () =>
      database
        .selectFrom("deploymentConnectResources")
        .select(["state", "handoffOperationId", "tunnelId", "dnsRecordId", "localOrigin"])
        .where("deploymentId", "=", host.deploymentId)
        .executeTakeFirstOrThrow();
    const { tunnelId, dnsRecordId } = await resource();
    provider.calls.length = 0;
    await publishConnectRoute(database, host.deploymentId);
    const begun = await transfers.begin(bearer(credential), {
      ...fence(host),
      target: device,
      archive: "source",
    });
    await transfers.attachArchive(bearer(credential), begun.transferId, sourceArchive());
    const claim = await transfers.claimForMac(owner, begun.transferId, {
      claimantKey: claimant(),
      archive: "source",
      deviceId: device.deviceId,
    });
    const target = testHost(host.deploymentId);
    const completed = await transfers.complete(begun.transferId, completionRequest(claim, target));

    expect(await resource()).toMatchObject({
      state: "ready",
      handoffOperationId: null,
      tunnelId,
      dnsRecordId,
    });
    expect(provider.calls.map(({ call }) => call)).toEqual(["rotateConnectorToken"]);
    await expect(
      connect.provision(former, host.deploymentId, {
        hostInstanceId: host.hostInstanceId,
        localOrigin: "http://127.0.0.1:4310",
        operationId: `cop_${crypto.randomUUID()}` as never,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    const current = await store.authenticateHostCredential(bearer(completed.deploymentCredential));
    const after = await connect.provision(current, host.deploymentId, {
      hostInstanceId: target.hostInstanceId,
      localOrigin: "http://127.0.0.1:4320",
      operationId: `cop_${crypto.randomUUID()}` as never,
    });
    expect(after).toMatchObject({
      hostInstanceId: target.hostInstanceId,
      routeOrigin: before.routeOrigin,
    });
    // The same tunnel, which leads to the new Mac's Host now, with a secret the former never had.
    expect(after.tunnelToken).not.toBe(before.tunnelToken);
    expect(after.connectorCredentialGeneration).toBeGreaterThan(
      before.connectorCredentialGeneration,
    );
    expect(await resource()).toMatchObject({
      tunnelId,
      dnsRecordId,
      localOrigin: "http://127.0.0.1:4320",
    });
    expect(provider.calls.map(({ call }) => call)).toEqual(["rotateConnectorToken", "ensure"]);
  });

  it("deletes the tunnel and makes it anew where it can't be kept", async () => {
    for (const how of ["gone", "refused", "revoking"] as const) {
      const owner = await insertAccount(database);
      const { host, credential } = await insertMacDeployment(database, owner);
      const former = await store.authenticateHostCredential(bearer(credential));
      const before = await connect.provision(former, host.deploymentId, {
        hostInstanceId: host.hostInstanceId,
        localOrigin: "http://127.0.0.1:4310",
        operationId: `cop_${crypto.randomUUID()}` as never,
      });
      if (how === "gone")
        await provider.delete({
          deploymentId: host.deploymentId,
          hostname: new URL(before.routeOrigin).hostname,
        });
      await database
        .updateTable("deploymentConnectResources")
        .set({
          handoffOperationId: `cop_${crypto.randomUUID()}` as never,
          ...(how === "revoking"
            ? {
                operationExpiresAt: new Date(),
                operationId: `cop_${crypto.randomUUID()}` as never,
                operationKind: "revoke" as const,
                state: "error" as const,
              }
            : {}),
        })
        .where("deploymentId", "=", host.deploymentId)
        .execute();
      provider.calls.length = 0;
      notKept.length = 0;
      if (how === "refused") failCutOffs = 1;
      const after = await connect.provision(former, host.deploymentId, {
        hostInstanceId: host.hostInstanceId,
        localOrigin: "http://127.0.0.1:4310",
        operationId: `cop_${crypto.randomUUID()}` as never,
      });
      expect(after.routeOrigin).toBe(before.routeOrigin);
      expect(after.tunnelToken).not.toBe(before.tunnelToken);
      // And why is said, except where a revoke was owed anyway.
      expect(notKept.map(String)).toEqual(
        {
          gone: ["Error: Cloudflare resource was not found"],
          refused: ["Error: Cloudflare is unavailable"],
          revoking: [],
        }[how],
      );
      expect(provider.calls.map(({ call }) => call)).toEqual([
        ...(how === "gone" ? ["rotateConnectorToken"] : []),
        "delete",
        "ensure",
      ]);
    }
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
    await publishConnectRoute(database, host.deploymentId);
    const begun = await transfers.begin(bearer(credential), {
      ...fence(host),
      target: device,
      archive: "source",
    });
    await transfers.attachArchive(bearer(credential), begun.transferId, sourceArchive());
    const claim = await transfers.claimForMac(owner, begun.transferId, {
      claimantKey: claimant(),
      archive: "source",
      deviceId: device.deviceId,
    });
    const target = testHost(host.deploymentId);
    // The lockout and the deletion instead of it; the sweep's; the next provision's.
    failCutOffs = 4;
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
      archive: "source",
      deviceId: device.deviceId,
    });
    await expect(
      transfers.claimForMac(owner, transferId, {
        claimantKey: claimant(),
        archive: "source",
        deviceId: device.deviceId,
      }),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-transfer-claimed" });
    await expect(
      transfers.claimForMac(owner, transferId, {
        claimantKey: key,
        archive: "source",
        deviceId: "another-mac",
      }),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-target-unavailable" });
    // Claiming again replaces the token; the first stops working (and with a valid proof returns
    // an authenticated refusal rather than an unauthenticated 404).
    const second = await transfers.claimForMac(owner, transferId, {
      claimantKey: key,
      archive: "source",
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
        archive: "source",
        deviceId: device.deviceId,
      }),
    ).resolves.toMatchObject({ transferId });
  });

  it("refuses a Host that would put its archive with the Account, before it seals", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    await expect(
      transfers.begin(bearer(credential), { ...fence(host), target: device }),
    ).rejects.toMatchObject({
      code: "conflict",
      reason: "main-computer-update-needed",
      message: "Update Opensteer on this computer to move it.",
    });
    expect(
      await database
        .selectFrom("deploymentTransfers")
        .select("id")
        .where("deploymentId", "=", host.deploymentId)
        .execute(),
    ).toEqual([]);
  });

  it("asks a source no target could reach yet to try again later, before it seals", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const begin = () =>
      transfers.begin(bearer(credential), { ...fence(host), target: device, archive: "source" });
    // Not a refusal: the Host retries an unavailable Account, and its tunnel comes up on its own.
    await expect(begin()).rejects.toMatchObject({
      code: "unavailable",
      status: 503,
      message:
        "This computer cannot be reached from your other computers yet. Opensteer will try again.",
    });
    expect(
      await database
        .selectFrom("deploymentTransfers")
        .select("id")
        .where("deploymentId", "=", host.deploymentId)
        .execute(),
    ).toEqual([]);

    await publishConnectRoute(database, host.deploymentId);
    const begun = await begin();
    expect(begun.state).toBe("preparing");
    // A move already open is returned as before, whatever its route does meanwhile.
    await takeDownConnectRoute(host.deploymentId);
    await expect(begin()).resolves.toEqual(begun);
  });

  it("keeps one open change, ready once its sealed source says its archive is written", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const origin = await publishConnectRoute(database, host.deploymentId);
    const begin = (target: Parameters<typeof transfers.begin>[1]["target"]) =>
      transfers.begin(bearer(credential), { ...fence(host), target, archive: "source" });
    const begun = await begin(device);
    expect(begun.state).toBe("preparing");
    await expect(begin(device)).resolves.toEqual(begun);
    await expect(begin({ ...device, deviceId: "b" })).rejects.toMatchObject({
      reason: "main-computer-transfer-open",
    });
    await expect(begin({ kind: "cloud-computer", computerId: "cc_unknown" })).rejects.toMatchObject(
      { reason: "main-computer-transfer-open" },
    );
    // Only an archive written while sealed, at this epoch.
    await expect(
      transfers.attachArchive(bearer(credential), begun.transferId, sourceArchive(1, false)),
    ).rejects.toMatchObject({ code: "bad_request" });
    await expect(
      transfers.attachArchive(bearer(credential), begun.transferId, sourceArchive(2)),
    ).rejects.toMatchObject({ code: "bad_request" });
    await expect(
      transfers.claimForMac(owner, begun.transferId, {
        claimantKey: claimant(),
        archive: "source",
        deviceId: device.deviceId,
      }),
    ).rejects.toMatchObject({ reason: "main-computer-transfer-not-ready" });

    const archive = sourceArchive();
    await expect(
      transfers.attachArchive(bearer(credential), begun.transferId, archive),
    ).resolves.toEqual({ transferId: begun.transferId, state: "ready" });
    // The key and token rest sealed, never as sent.
    const sealed = await sealedArchive(begun.transferId);
    expect(sealed).toMatch(/^hts1\./u);
    expect(sealed).not.toContain(archive.dataKey);
    expect(sealed).not.toContain(archive.downloadToken.slice(4));
    // Saying so again with the same key changes nothing; another key is refused.
    await expect(
      transfers.attachArchive(bearer(credential), begun.transferId, {
        ...archive,
        manifest: { ...archive.manifest, archiveId: crypto.randomUUID() },
      }),
    ).resolves.toEqual({ transferId: begun.transferId, state: "ready" });
    await expect(sealedArchive(begun.transferId)).resolves.toBe(sealed);
    await expect(
      transfers.attachArchive(bearer(credential), begun.transferId, sourceArchive()),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-transfer-not-ready" });

    // A target can fetch the archive only through the Deployment's Connect address.
    await takeDownConnectRoute(host.deploymentId);
    await expect(
      transfers.claimForMac(owner, begun.transferId, {
        claimantKey: claimant(),
        archive: "source",
        deviceId: device.deviceId,
      }),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-transfer-not-ready" });
    await publishConnectRoute(database, host.deploymentId, origin);
    // Every claim hands over what the source sent, at the same address.
    const key = claimant();
    for (let index = 0; index < 2; index += 1)
      await expect(
        transfers.claimForMac(owner, begun.transferId, {
          claimantKey: key,
          archive: "source",
          deviceId: device.deviceId,
        }),
      ).resolves.toMatchObject({
        archive: {
          sizeBytes: archive.sizeBytes,
          manifest: archive.manifest,
          dataKey: archive.dataKey,
          url: `${origin}/maintenance/v1/transfers/${begun.transferId}/archive`,
          downloadToken: archive.downloadToken,
        },
      });

    // The source cancels and carries on; the lease tells it so, and the key is gone.
    await expect(transfers.cancelBySource(bearer(credential), begun.transferId)).resolves.toEqual({
      transferId: begun.transferId,
      state: "cancelled",
    });
    await expect(sealedArchive(begun.transferId)).resolves.toBeNull();
    await expect(lease.renew(bearer(credential), leaseRequest(host))).resolves.toMatchObject({
      status: "current",
      epoch: 1,
      transfer: { transferId: begun.transferId, state: "cancelled" },
    });
  });

  it("cancels a move an app from before claims, so its sealed source carries on, and asks to update it", async () => {
    const { owner, host, credential, transferId } = await readyChange();
    // An app from before sends no `archive` and could not read the answer.
    await expect(
      transfers.claimForMac(owner, transferId, {
        claimantKey: claimant(),
        deviceId: device.deviceId,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      status: 409,
      reason: "main-computer-update-needed",
      message: "Update Opensteer on this Mac to move it here.",
    });
    const row = await database
      .selectFrom("deploymentTransfers")
      .select(["state", "cancelledAt", "sealedArchive"])
      .where("id", "=", transferId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ state: "cancelled", sealedArchive: null });
    expect(row.cancelledAt).not.toBeNull();
    // The source learns it from its next renewal, as from its owner's cancel.
    await expect(lease.renew(bearer(credential), leaseRequest(host))).resolves.toMatchObject({
      status: "current",
      epoch: 1,
      transfer: { transferId, state: "cancelled" },
    });
    // An updated app finds nothing left to claim.
    await expect(
      transfers.claimForMac(owner, transferId, {
        claimantKey: claimant(),
        archive: "source",
        deviceId: device.deviceId,
      }),
    ).rejects.toMatchObject({ reason: "main-computer-transfer-not-ready" });
  });

  it("refuses an app from before a move aimed at another computer without cancelling it", async () => {
    const { owner, transferId } = await readyChange();
    await expect(
      transfers.claimForMac(owner, transferId, {
        claimantKey: claimant(),
        deviceId: "another-mac",
      }),
    ).rejects.toMatchObject({ reason: "main-computer-target-unavailable" });
    await expect(sealedArchive(transferId)).resolves.not.toBeNull();
  });

  it("lets the owner cancel, and a ready transfer nobody completed lapses after a day", async () => {
    const first = await readyChange();
    await expect(transfers.cancelByOwner(first.owner, first.transferId)).resolves.toEqual({
      transferId: first.transferId,
      state: "cancelled",
    });
    await expect(sealedArchive(first.transferId)).resolves.toBeNull();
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
    await expect(sealedArchive(second.transferId)).resolves.toBeNull();
  });

  it("answers another account as if the transfer or Deployment did not exist", async () => {
    const { host, transferId } = await readyChange();
    const stranger = await insertAccount(database);
    await expect(transfers.cancelByOwner(stranger, transferId)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      transfers.claimForMac(stranger, transferId, {
        claimantKey: claimant(),
        archive: "source",
        deviceId: "d",
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(transfers.abandon(stranger, host.deploymentId, connect)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("returns authenticated terminal answers for replaced claims", async () => {
    const { owner, host, transferId } = await readyChange();

    // One Mac claims first; its claim expires and another Mac replaces it.
    const firstClaim = await transfers.claimForMac(owner, transferId, {
      claimantKey: claimant(),
      archive: "source",
      deviceId: device.deviceId,
    });
    clock = new Date(clock.getTime() + transferClaimMilliseconds + 1);
    const secondClaim = await transfers.claimForMac(owner, transferId, {
      claimantKey: claimant(),
      archive: "source",
      deviceId: device.deviceId,
    });
    expect(secondClaim.completionToken).not.toBe(firstClaim.completionToken);

    // The replaced token still authenticates its Host proof and gets an explicit refusal rather
    // than an unauthenticated 404.
    const losingHost = testHost(host.deploymentId);
    await expect(
      transfers.complete(
        transferId,
        completionRequest(firstClaim, losingHost, { issuedAt: clock }),
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-transfer-not-ready" });
    // A bad proof with the replaced token is still rejected before revealing transfer state.
    const badProof = completionRequest(firstClaim, losingHost, { issuedAt: clock });
    await expect(
      transfers.complete(transferId, {
        ...badProof,
        proof: { ...badProof.proof, signature: "A".repeat(86) },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });

    // The second Mac completes; the losing target now gets an authenticated epoch-moved, and a
    // Cloud Computer asking about the move learns it completed elsewhere.
    await transfers.complete(
      transferId,
      completionRequest(secondClaim, testHost(host.deploymentId), { issuedAt: clock }),
    );
    await expect(
      transfers.complete(
        transferId,
        completionRequest(firstClaim, losingHost, { issuedAt: clock }),
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-epoch-moved" });
    await expect(
      transfers.cloudComputerTransferStatus({
        computerId: "cc_11111111-1111-4111-8111-111111111111",
        accountId: owner,
        deploymentId: host.deploymentId,
        claimantKey: claimant(),
        request: { transferId },
      }),
    ).resolves.toEqual({ status: "completed-elsewhere" });
  });

  it("tells a Cloud Computer when its claim on a move onto it was replaced, or the move cancelled", async () => {
    const computerId = "cc_11111111-1111-4111-8111-111111111111";
    const { owner, host, transferId } = await readyChange({ kind: "cloud-computer", computerId });
    const status = (claimantKey: string, completionTokenSha256?: string) =>
      transfers.cloudComputerTransferStatus({
        computerId,
        accountId: owner,
        deploymentId: host.deploymentId,
        claimantKey,
        request: { transferId, ...(completionTokenSha256 ? { completionTokenSha256 } : {}) },
      });
    // Only the computer it is aimed at may claim it.
    await expect(
      transfers.claimForCloudComputer(
        "cc_22222222-2222-4222-8222-222222222222",
        owner,
        host.deploymentId,
        claimant(),
        "source",
      ),
    ).resolves.toBeNull();
    await expect(
      transfers.claimForMac(owner, transferId, {
        claimantKey: claimant(),
        archive: "source",
        deviceId: "d",
      }),
    ).rejects.toMatchObject({ reason: "main-computer-target-unavailable" });

    const firstKey = claimant();
    const firstClaim = await transfers.claimForCloudComputer(
      computerId,
      owner,
      host.deploymentId,
      firstKey,
      "source",
    );
    expect(firstClaim).not.toBeNull();
    const firstTokenSha256 = sha256Base64Url(firstClaim!.completionToken);
    await expect(status(firstKey, firstTokenSha256)).resolves.toEqual({ status: "active" });

    // Its claim expires and the computer, rebuilt with new credentials, claims again.
    clock = new Date(clock.getTime() + transferClaimMilliseconds + 1);
    await expect(
      transfers.claimForCloudComputer(computerId, owner, host.deploymentId, claimant(), "source"),
    ).resolves.not.toBeNull();
    await expect(status(firstKey, firstTokenSha256)).resolves.toEqual({
      status: "claim-replaced",
    });

    await transfers.cancelByOwner(owner, transferId);
    await expect(status(firstKey)).resolves.toEqual({ status: "cancelled" });
  });

  it("cancels the move instead of stalling when an older Cloud Computer adopter claims without source archive support", async () => {
    const computerId = "cc_33333333-3333-4333-8333-333333333333";
    const { owner, host, transferId } = await readyChange({ kind: "cloud-computer", computerId });

    await expect(
      transfers.claimForCloudComputer(computerId, owner, host.deploymentId, claimant()),
    ).rejects.toMatchObject({ reason: "main-computer-update-needed" });

    const row = await database
      .selectFrom("deploymentTransfers")
      .select(["state", "sealedArchive"])
      .where("id", "=", transferId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ state: "cancelled", sealedArchive: null });
  });

  /** The main computer's tunnel went down: nothing can reach it through Connect. */
  async function takeDownConnectRoute(deploymentId: TestHost["deploymentId"]) {
    await database
      .updateTable("deploymentConnect")
      .set({ state: "disabled", origin: null, updatedAt: new Date() })
      .where("deploymentId", "=", deploymentId)
      .execute();
  }

  function leaseRequest(host: TestHost, epoch = 1) {
    return {
      ...fence(host, epoch),
      mainComputer: { kind: "mac" as const, name: "Mac" },
    };
  }
});
