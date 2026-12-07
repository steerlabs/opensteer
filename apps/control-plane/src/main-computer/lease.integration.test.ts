import {
  hostLeaseClockMarginMilliseconds,
  hostLeaseLifetimeMilliseconds,
} from "@opensteer/control-plane-protocol/main-computer";
import { createId } from "@opensteer/core";
import { createHostCredential, hashCredential } from "../auth/credentials.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { ControlPlaneStore } from "../database/store.js";
import { deploymentTakeover, MainComputerLeaseStore } from "./lease.js";
import {
  bearer,
  endLease,
  insertAccount,
  insertMacDeployment,
  resetDatabase,
  testIssuer,
} from "./main-computer.test-support.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
// The focused integration launcher supplies a disposable Account database.
const integration = databaseUrl ? describe : describe.skip;

integration("main computer lease", () => {
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl ?? "postgresql://unconfigured",
    maxConnections: 4,
  });
  let clock = new Date("2026-12-07T12:00:00.000Z");
  const lease = new MainComputerLeaseStore(database, { now: () => clock });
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

  const request = (host: { deploymentId: string; hostInstanceId: string }, epoch = 1) => ({
    deploymentId: host.deploymentId as never,
    hostInstanceId: host.hostInstanceId as never,
    epoch,
    mainComputer: { kind: "mac" as const, name: "Tim's MacBook Pro" },
  });

  it("starts a Deployment at epoch 1 with a lease already held", async () => {
    const owner = await insertAccount(database);
    const { host } = await insertMacDeployment(database, owner);
    const takeover = await deploymentTakeover(database, host.deploymentId, new Date());
    expect(takeover?.allowed).toBe(false);
    const [listed] = await store.listDeployments(owner);
    expect(listed).toMatchObject({
      epoch: 1,
      mainComputer: null,
      leaseExpired: false,
      lastBackupAt: null,
      transfer: null,
    });
  });

  it("renews the current instance at the current epoch and records the main computer", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    await endLease(database, host.deploymentId, clock);
    expect((await deploymentTakeover(database, host.deploymentId, clock))?.allowed).toBe(true);

    const answer = await lease.renew(bearer(credential), request(host));
    expect(answer).toEqual({
      status: "current",
      epoch: 1,
      leaseSeconds: hostLeaseLifetimeMilliseconds / 1_000,
      transfer: null,
    });
    const takeover = await deploymentTakeover(database, host.deploymentId, clock);
    expect(takeover).toEqual({
      allowed: false,
      leaseEndsAt: new Date(
        clock.getTime() + hostLeaseLifetimeMilliseconds + hostLeaseClockMarginMilliseconds,
      ),
    });
    // Over only once lifetime and margin both passed.
    const end = takeover!.leaseEndsAt;
    expect(
      (await deploymentTakeover(database, host.deploymentId, new Date(end.getTime() - 1)))?.allowed,
    ).toBe(false);
    expect((await deploymentTakeover(database, host.deploymentId, end))?.allowed).toBe(true);

    const [listed] = await store.listDeployments(owner);
    expect(listed).toMatchObject({
      epoch: 1,
      leaseExpired: false,
      mainComputer: { kind: "mac", name: "Tim's MacBook Pro", lastSeenAt: clock.toISOString() },
    });
  });

  it("refuses another instance, another Deployment, a wrong epoch and an unknown credential", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const other = await insertMacDeployment(database, await insertAccount(database));
    await expect(
      lease.renew(bearer(credential), {
        ...request(host),
        hostInstanceId: other.host.hostInstanceId,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      lease.renew(bearer(credential), { ...request(host), deploymentId: other.host.deploymentId }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(lease.renew(bearer(credential), request(host, 2))).rejects.toMatchObject({
      code: "conflict",
      reason: "main-computer-epoch-moved",
    });
    await expect(lease.renew(bearer(createHostCredential()), request(host))).rejects.toMatchObject({
      code: "unauthorized",
    });
    await expect(lease.renew(undefined, request(host))).rejects.toMatchObject({
      code: "unauthorized",
    });
  });

  it("tells a former instance it was superseded, by the credential it held then", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    // What a flip leaves behind: the former instance at its epoch, and a rotated credential.
    await database
      .insertInto("deploymentFormerInstances")
      .values({
        deploymentId: host.deploymentId,
        epoch: 1,
        hostInstanceId: host.hostInstanceId,
        credentialHash: hashCredential(credential),
        supersededAt: new Date(),
      })
      .execute();
    await database
      .updateTable("deployments")
      .set({ epoch: 2, activeHostInstanceId: createId("hostInstance") })
      .where("id", "=", host.deploymentId)
      .execute();
    await database
      .updateTable("deploymentCredentials")
      .set({ tokenHash: hashCredential(createHostCredential()) })
      .where("deploymentId", "=", host.deploymentId)
      .execute();

    await expect(lease.renew(bearer(credential), request(host))).resolves.toEqual({
      status: "superseded",
      epoch: 2,
    });
    // It cannot borrow another instance's or Deployment's name, or claim a different epoch.
    await expect(
      lease.renew(bearer(credential), {
        ...request(host),
        hostInstanceId: createId("hostInstance"),
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
    await expect(lease.renew(bearer(credential), request(host, 2))).rejects.toMatchObject({
      code: "unauthorized",
    });
    // Nothing else accepts the old credential.
    await expect(store.authenticateHostCredential(bearer(credential))).rejects.toMatchObject({
      code: "unauthorized",
    });
  });
});
