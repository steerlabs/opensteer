import {
  hostLeaseClockMarginMilliseconds,
  hostLeaseLifetimeMilliseconds,
} from "@opensteer/control-plane-protocol/main-computer";
import { createId, type DeploymentId } from "@opensteer/core";
import { sql } from "kysely";
import { statementsSent } from "../database/statements.test-support.js";
import { createHostCredential, hashCredential } from "../auth/credentials.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { ControlPlaneStore } from "../database/store.js";
import { abandonDeployment } from "./abandon.js";
import { leaseRunOut, MainComputerLeaseStore } from "./lease.js";
import { leaseTransfer } from "./transfers.js";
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

  async function leaseEndsAt(id: DeploymentId) {
    const row = await database
      .selectFrom("deployments")
      .select("leaseExpiresAt")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    return row.leaseExpiresAt;
  }

  it("starts a Deployment at epoch 1 with a lease already held", async () => {
    const owner = await insertAccount(database);
    const { host } = await insertMacDeployment(database, owner, undefined, { renewed: false });
    expect(leaseRunOut(await leaseEndsAt(host.deploymentId), new Date())).toBe(false);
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
    expect(leaseRunOut(await leaseEndsAt(host.deploymentId), clock)).toBe(true);

    const answer = await lease.renew(bearer(credential), request(host));
    expect(answer).toEqual({
      status: "current",
      epoch: 1,
      leaseSeconds: hostLeaseLifetimeMilliseconds / 1_000,
      leaseGeneration: 1,
      transfer: null,
    });
    const end = await leaseEndsAt(host.deploymentId);
    expect(end).toEqual(
      new Date(clock.getTime() + hostLeaseLifetimeMilliseconds + hostLeaseClockMarginMilliseconds),
    );
    // Over only once lifetime and margin both passed.
    expect(leaseRunOut(end, clock)).toBe(false);
    expect(leaseRunOut(end, new Date(end.getTime() - 1))).toBe(false);
    expect(leaseRunOut(end, end)).toBe(true);

    const [listed] = await store.listDeployments(owner);
    expect(listed).toMatchObject({
      epoch: 1,
      leaseExpired: false,
      mainComputer: { kind: "mac", name: "Tim's MacBook Pro", lastSeenAt: clock.toISOString() },
    });
  });

  it("locks by credential and checks it again in one more read for both renewal and release", async () => {
    const { host, credential } = await insertMacDeployment(database, await insertAccount(database));
    const sent = await statementsSent(async () => {
      await lease.renew(bearer(credential), request(host));
      await lease.release(bearer(credential), {
        deploymentId: host.deploymentId,
        hostInstanceId: host.hostInstanceId,
        epoch: 1,
        leaseGeneration: 1,
      });
    });
    const reads = sent.filter((q) =>
      /^select .*from "(deployments|deployment_credentials)"/iu.test(q),
    );
    expect(reads).toHaveLength(4);
  });

  it("checks a rotation committed while renewal waited for the Deployment lock", async () => {
    const { host, credential } = await insertMacDeployment(database, await insertAccount(database));
    // Rotation and renewal are separate requests. The renewal must be able to check out
    // its own connection while the rotation holds the Deployment lock.
    await using rotation = createControlPlaneDatabase({
      connectionString: databaseUrl ?? "postgresql://unconfigured",
      maxConnections: 1,
    });
    let renewal: ReturnType<typeof lease.renew> | undefined;
    await rotation.transaction().execute(async (tx) => {
      await tx
        .selectFrom("deployments")
        .select("id")
        .where("id", "=", host.deploymentId)
        .forNoKeyUpdate()
        .execute();
      renewal = lease.renew(bearer(credential), request(host));
      await expect
        .poll(async () => {
          const { rows } = await sql`select 1 from pg_locks
          where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))`.execute(tx);
          return rows.length;
        })
        .toBe(1);
      await tx
        .updateTable("deploymentCredentials")
        .set({ tokenHash: hashCredential(createHostCredential()) })
        .where("deploymentId", "=", host.deploymentId)
        .execute();
    });
    await expect(renewal).rejects.toMatchObject({ code: "unauthorized" });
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

  it("releases the lease on sign-out, records signedOut, allows Start new immediately, and clears on next lease", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const managedLease = new MainComputerLeaseStore(database, {
      now: () => clock,
      openTransfer: leaseTransfer,
    });

    const granted = await managedLease.renew(bearer(credential), request(host));
    const leaseGeneration = granted.status === "current" ? granted.leaseGeneration : 0;
    const [beforeRelease] = await store.listDeployments(owner);
    expect(beforeRelease).toMatchObject({
      leaseExpired: false,
      mainComputer: { kind: "mac", name: "Tim's MacBook Pro", signedOut: false },
    });

    // While the lease is active, Start new must wait.
    expect(
      await abandonDeployment(database, owner, host.deploymentId, { now: () => clock }),
    ).toMatchObject({ status: "lease-active" });

    // Releasing ends the lease now and marks the main computer signed out.
    await expect(
      managedLease.release(bearer(credential), {
        deploymentId: host.deploymentId,
        hostInstanceId: host.hostInstanceId,
        epoch: 1,
        leaseGeneration,
      }),
    ).resolves.toEqual({ released: true });
    expect(leaseRunOut(await leaseEndsAt(host.deploymentId), clock)).toBe(true);
    const [afterRelease] = await store.listDeployments(owner);
    expect(afterRelease).toMatchObject({
      leaseExpired: true,
      mainComputer: { kind: "mac", name: "Tim's MacBook Pro", signedOut: true },
    });

    // Start new would go ahead now, without waiting an hour. Signed in
    // again instead, its Host started anew: it asks for a new lease generation, and the lease
    // clears signedOut.
    await expect(managedLease.renew(bearer(credential), request(host))).resolves.toMatchObject({
      leaseGeneration: leaseGeneration + 1,
    });
    const [afterSignIn] = await store.listDeployments(owner);
    expect(afterSignIn).toMatchObject({
      leaseExpired: false,
      mainComputer: { kind: "mac", name: "Tim's MacBook Pro", signedOut: false },
    });
  });

  it("fences out a renewal sent before Sign out, even one arriving after the release, until the Host starts again", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const fence = {
      deploymentId: host.deploymentId,
      hostInstanceId: host.hostInstanceId,
      epoch: 1,
    };
    const first = await lease.renew(bearer(credential), request(host));
    expect(first).toMatchObject({ status: "current", leaseGeneration: 1 });
    // Renewals carry the generation the Account issued; it is echoed, not counted up.
    await expect(
      lease.renew(bearer(credential), { ...request(host), leaseGeneration: 1 }),
    ).resolves.toMatchObject({ leaseGeneration: 1 });
    await expect(
      lease.release(bearer(credential), { ...fence, leaseGeneration: 1 }),
    ).resolves.toEqual({ released: true });

    // The renewal that was in flight at Sign out arrives late: refused, the release stands.
    await expect(
      lease.renew(bearer(credential), { ...request(host), leaseGeneration: 1 }),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-signed-out" });
    expect(leaseRunOut(await leaseEndsAt(host.deploymentId), clock)).toBe(true);
    const [signedOut] = await store.listDeployments(owner);
    expect(signedOut).toMatchObject({ mainComputer: { signedOut: true } });
    // Released already: a second release says so, and changes nothing.
    await expect(
      lease.release(bearer(credential), { ...fence, leaseGeneration: 1 }),
    ).resolves.toEqual({ released: false });

    // Started again after Sign in: it asks for a new generation and renews.
    await expect(lease.renew(bearer(credential), request(host))).resolves.toMatchObject({
      status: "current",
      leaseGeneration: 2,
    });
    expect(leaseRunOut(await leaseEndsAt(host.deploymentId), clock)).toBe(false);
    // A release from before that start, arriving late, ends nothing and is not reported released.
    await expect(
      lease.release(bearer(credential), { ...fence, leaseGeneration: 1 }),
    ).resolves.toEqual({ released: false });
    expect(leaseRunOut(await leaseEndsAt(host.deploymentId), clock)).toBe(false);
    const [signedIn] = await store.listDeployments(owner);
    expect(signedIn).toMatchObject({ mainComputer: { signedOut: false } });
    // Nor does the older start's renewal take the lease back: its generation is no longer current.
    await expect(
      lease.renew(bearer(credential), { ...request(host), leaseGeneration: 1 }),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-lease-ended" });
  });

  it("gives one start of the Host one generation, however often or late its first renewal arrives", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const start = "start-aaaaaaaaaaaaaaaa";
    const fence = {
      deploymentId: host.deploymentId,
      hostInstanceId: host.hostInstanceId,
      epoch: 1,
    };
    // Its first request timed out and was retried; the retry is answered first.
    await expect(
      lease.renew(bearer(credential), { ...request(host), leaseStart: start }),
    ).resolves.toMatchObject({ status: "current", leaseGeneration: 1 });
    // The first request arrives after it: the same start is given the same generation.
    await expect(
      lease.renew(bearer(credential), { ...request(host), leaseStart: start }),
    ).resolves.toMatchObject({ status: "current", leaseGeneration: 1 });
    await expect(
      lease.renew(bearer(credential), { ...request(host), leaseGeneration: 1 }),
    ).resolves.toMatchObject({ leaseGeneration: 1 });
    // Another start of this Opensteer (a restart, or a copy of its disk) takes a new one.
    await expect(
      lease.renew(bearer(credential), { ...request(host), leaseStart: "start-bbbbbbbbbbbbbbbb" }),
    ).resolves.toMatchObject({ leaseGeneration: 2 });
    await expect(
      lease.renew(bearer(credential), { ...request(host), leaseGeneration: 1 }),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-lease-ended" });
    // The start it replaced asks again as if for the first time (it never got its answer): it is
    // the older start, so it is told its lease ended and the newer one keeps renewing.
    await expect(
      lease.renew(bearer(credential), { ...request(host), leaseStart: start }),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-lease-ended" });
    await expect(
      lease.renew(bearer(credential), { ...request(host), leaseGeneration: 2 }),
    ).resolves.toMatchObject({ leaseGeneration: 2 });
    // Released by Sign out, that start's late first request does not undo the release.
    await expect(
      lease.release(bearer(credential), { ...fence, leaseGeneration: 2 }),
    ).resolves.toEqual({ released: true });
    await expect(
      lease.renew(bearer(credential), { ...request(host), leaseStart: "start-bbbbbbbbbbbbbbbb" }),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-signed-out" });
    // Nor does the replaced start's: Opensteer stays signed out there.
    await expect(
      lease.renew(bearer(credential), { ...request(host), leaseStart: start }),
    ).rejects.toMatchObject({ code: "conflict", reason: "main-computer-lease-ended" });
    expect(
      await database
        .selectFrom("deployments")
        .select(["mainComputerLeaseGeneration", "mainComputerSignedOutAt"])
        .where("id", "=", host.deploymentId as never)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ mainComputerLeaseGeneration: 2, mainComputerSignedOutAt: expect.any(Date) });
    await expect(
      lease.renew(bearer(credential), { ...request(host), leaseStart: "start-cccccccccccccccc" }),
    ).resolves.toMatchObject({ leaseGeneration: 3 });
  });

  it("refuses lease release for a stale instance, wrong Deployment, wrong epoch, or unknown credential", async () => {
    const owner = await insertAccount(database);
    const { host, credential } = await insertMacDeployment(database, owner);
    const other = await insertMacDeployment(database, await insertAccount(database));
    const fence = {
      deploymentId: host.deploymentId,
      hostInstanceId: host.hostInstanceId,
      epoch: 1,
      leaseGeneration: 1,
    };

    await expect(
      lease.release(bearer(credential), { ...fence, hostInstanceId: other.host.hostInstanceId }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      lease.release(bearer(credential), { ...fence, deploymentId: other.host.deploymentId }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(lease.release(bearer(credential), { ...fence, epoch: 2 })).rejects.toMatchObject({
      code: "conflict",
      reason: "main-computer-epoch-moved",
    });
    await expect(lease.release(bearer(createHostCredential()), fence)).rejects.toMatchObject({
      code: "unauthorized",
    });
    await expect(lease.release(undefined, fence)).rejects.toMatchObject({
      code: "unauthorized",
    });
    // None of the refused calls ended the lease.
    expect(leaseRunOut(await leaseEndsAt(host.deploymentId), clock)).toBe(false);
  });
});
