import { randomBytes, randomUUID } from "node:crypto";
import {
  accountCloudComputerPath,
  accountDeploymentAbandonPath,
  accountDeploymentReclaimPath,
  accountTransferClaimPath,
  cloudComputerDeleteConfirmation,
  CloudComputerSnapshotBootSchema,
  cloudComputerSuspendWarning,
  cloudWords,
  ConnectOperationIdSchema,
  ControlPlaneErrorResponseSchema,
  GoogleComputeDiskRefSchema,
  GoogleComputeServerRefSchema,
  hostLeasePath,
  hostTransferArchivePath,
  hostTransferCompletePath,
  hostTransfersPath,
  type CloudComputerId,
} from "@opensteer/control-plane-protocol";
import { expect, it, vi } from "vitest";
import { accountOpensteerSlots } from "../account/account-deployment-capacity.js";
import { hashCredential } from "../auth/credentials.js";
import {
  bearer,
  completionRequest,
  endLease,
  publishConnectRoute,
  sourceArchive,
  testHost,
} from "../main-computer/main-computer.test-support.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { runCloudComputerOperator } from "./operator.js";

vi.mock("@opensteer/access/host", async (original) => ({
  ...(await original<typeof import("@opensteer/access/host")>()),
  createPublicHttpsFetch: () => async () => Response.json({ ok: true }),
}));

const from = new Date("2026-01-01");
const refusal = {
  code: "conflict",
  reason: "main-computer-target-unavailable",
  message: "Moving Opensteer to your own computer isn't available for this Cloud Computer.",
};
const mac = { kind: "device", deviceId: "mac-1", name: "My Mac" };

integration("an Opensteer that has to stay on its Cloud Computer", () => {
  const f = cloudComputerFixture({ departuresFrom: from, snapshotCapacity: 2 });
  type Person = Awaited<ReturnType<typeof f.createAccount>>;

  const give = async (person: Person) =>
    ((await runCloudComputerOperator(f.cloud, ["give", person.id])) as { id: CloudComputerId }).id;
  const allow = (person: Person, value: "on" | "off") =>
    runCloudComputerOperator(f.cloud, ["arrivals", person.id, value]);

  /** The person's Opensteer, running on that Cloud Computer. */
  async function homeOn(id: CloudComputerId) {
    const desired = (await f.getDesired(id, "google"))!;
    const machine = `os-${id.replace("_", "-")}-${desired.generation}`;
    const observed = {
      providerServerId: null,
      providerServerRef: GoogleComputeServerRefSchema.parse(`${machine}/14`),
      ipv4: null,
    };
    await f.report(desired, { ...observed, phase: "provisioning", observedIdentity: null });
    const boot = CloudComputerSnapshotBootSchema.parse((await f.boot(desired)).json());
    await f.complete(desired);
    // The boot moved it on: a report about the state before it is not recorded.
    const booted = (await f.getDesired(id, "google"))!;
    const ready = await f.report(booted, {
      ...observed,
      phase: "ready",
      bootDiskRef: GoogleComputeDiskRefSchema.parse(`${machine}/19`),
    });
    expect(ready.json()).toEqual({ recorded: true });
    const home = f.fakeHome({ hostname: desired.hostname, boot });
    expect(await home.claim()).toBe(true);
    const authorization = bearer(home.state.hostCredential!);
    const { deploymentId } = await f.directory.authenticateHostCredential(authorization);
    await publishConnectRoute(f.database, deploymentId);
    const host = {
      deploymentId,
      hostInstanceId: home.authority.document.hostInstanceId,
      epoch: 1,
    };
    const post = (url: string, payload: unknown) =>
      f.http({ method: "POST", url, headers: { authorization }, payload });
    return {
      deploymentId,
      hostInstanceId: host.hostInstanceId,
      authorization,
      post,
      begin: () => post(hostTransfersPath, { ...host, target: mac, archive: "source" }),
      lease: () =>
        post(hostLeasePath, { ...host, mainComputer: { kind: "cloud-computer", name: "Cloud" } }),
    };
  }
  const computer = (id: CloudComputerId) =>
    f.database
      .selectFrom("cloudComputers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  const moves = (deploymentId: Awaited<ReturnType<typeof homeOn>>["deploymentId"]) =>
    f.database
      .selectFrom("deploymentTransfers")
      .select("state")
      .where("deploymentId", "=", deploymentId)
      .execute();

  it("refuses a move at its start, and nothing has moved", async () => {
    const id = await give(await f.createAccount());
    const home = await homeOn(id);
    const before = await computer(id);
    expect(before).toMatchObject({ state: "active", leftAt: null });

    const refused = await home.begin();
    expect(refused.statusCode, refused.body).toBe(409);
    // In the shape, and with a reason, that every Home which can move already reads.
    expect(ControlPlaneErrorResponseSchema.parse(refused.json()).error).toMatchObject(refusal);

    expect(await moves(home.deploymentId)).toEqual([]);
    expect(await computer(id)).toEqual(before);
    const lease = await home.lease();
    expect(lease.statusCode, lease.body).toBe(200);
    expect(lease.json()).toMatchObject({ status: "current", epoch: 1, transfer: null });
  });

  type Home = Awaited<ReturnType<typeof homeOn>>;
  const beforeTheSetting = (id: CloudComputerId) =>
    f.database
      .updateTable("cloudComputers")
      .set({ createdAt: new Date(from.getTime() - 1) })
      .where("id", "=", id)
      .execute();
  /** Its tunnel, as a Home that is reached from elsewhere has one. */
  const connect = async (home: Home) =>
    f.connectLifecycle.provision(
      await f.directory.authenticateHostCredential(home.authorization),
      home.deploymentId,
      {
        hostInstanceId: home.hostInstanceId,
        localOrigin: "http://127.0.0.1:4310",
        operationId: connectOperation(),
      },
    );
  const connectOperation = () => ConnectOperationIdSchema.parse(`cop_${randomUUID()}`);
  const resource = (home: Home) =>
    f.database
      .selectFrom("deploymentConnectResources")
      .select(["state", "handoffOperationId"])
      .where("deploymentId", "=", home.deploymentId)
      .executeTakeFirstOrThrow();

  /** "Delete and start new" on the person's Mac. */
  const startNew = (person: Person, home: Home) =>
    f.requestAs(person, "POST", accountDeploymentAbandonPath(home.deploymentId));
  /** The Cloud Computer hasn't been heard for longer than its lease. */
  const silent = async (home: Home) => {
    await endLease(f.database, home.deploymentId, f.now);
    // It got its credential long before that.
    await f.database
      .updateTable("deploymentCredentials")
      .set({ rotatedAt: new Date(+f.now - 24 * 60 * 60_000) })
      .where("deploymentId", "=", home.deploymentId)
      .execute();
  };
  const records = (home: Home) =>
    Promise.all([
      f.database
        .selectFrom("deployments")
        .selectAll()
        .where("id", "=", home.deploymentId)
        .execute(),
      f.database
        .selectFrom("deploymentCredentials")
        .selectAll()
        .where("deploymentId", "=", home.deploymentId)
        .execute(),
      f.database
        .selectFrom("deploymentConnect")
        .selectAll()
        .where("deploymentId", "=", home.deploymentId)
        .execute(),
    ]);

  it("refuses to start a new one while it is silent, and it comes back as it was", async () => {
    const person = await f.createAccount();
    const id = await give(person);
    const home = await homeOn(id);
    await silent(home);
    const before = [await records(home), await computer(id)];

    const refused = await startNew(person, home);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(ControlPlaneErrorResponseSchema.parse(refused.json()).error).toMatchObject({
      code: "conflict",
      reason: "main-computer-target-unavailable",
      message: "Starting a new Opensteer isn't available while yours is on this Cloud Computer.",
    });

    expect([await records(home), await computer(id)]).toEqual(before);
    const lease = await home.lease();
    expect(lease.statusCode, lease.body).toBe(200);
    expect(lease.json()).toMatchObject({ status: "current", epoch: 1, transfer: null });
  });

  it("starts a new one for an exception, which can be taken back", async () => {
    const person = await f.createAccount();
    const home = await homeOn(await give(person));
    await silent(home);
    await allow(person, "on");
    await allow(person, "off");
    expect((await startNew(person, home)).statusCode).toBe(409);
    await allow(person, "on");
    expect((await startNew(person, home)).json()).toEqual({ status: "abandoned" });
  });

  it("still warns of extra computers on Suspend after a new start", async () => {
    const person = await f.createAccount();
    const id = await give(person);
    expect(await f.cloud.show(id, person.id)).not.toHaveProperty("ranBefore");
    const home = await homeOn(id);
    await silent(home);
    await allow(person, "on");
    expect((await startNew(person, home)).json()).toEqual({ status: "abandoned" });

    const left = await f.cloud.show(id, person.id);
    expect(left).toMatchObject({ given: true, ranBefore: true });
    expect(left).not.toHaveProperty("deploymentId");
    expect(cloudComputerSuspendWarning({ ...left, personalLinux: true })).toBe(
      cloudWords("cloud.personal.suspendConfirm"),
    );
  });

  it("starts a new one once its person asked for the deletion of the computer", async () => {
    const person = await f.createAccount();
    const id = await give(person);
    const home = await homeOn(id);
    await silent(home);
    expect((await startNew(person, home)).statusCode).toBe(409);
    const deleted = await f.requestAs(person, "DELETE", accountCloudComputerPath(id), {
      confirmation: cloudComputerDeleteConfirmation(id),
    });
    expect(deleted.statusCode, deleted.body).toBeLessThan(300);
    expect((await startNew(person, home)).json()).toEqual({ status: "abandoned" });
  });

  it("starts a new one for a suspended computer, once an operator allows it", async () => {
    const person = await f.createAccount();
    const id = await give(person);
    const home = await homeOn(id);
    await connect(home);
    await runCloudComputerOperator(f.cloud, ["take-back", id]);
    // Suspending it takes its tunnel away.
    await f.connectLifecycle.sweepHandoffs((_id, error) => {
      throw error;
    });
    expect((await resource(home)).handoffOperationId).toBeNull();
    await silent(home);
    expect((await startNew(person, home)).statusCode).toBe(409);

    await allow(person, "on");
    expect((await startNew(person, home)).json()).toEqual({ status: "abandoned" });
    // The computer and its disks are kept, and don't stand in the way of the new one.
    expect(await computer(id)).toMatchObject({ deletionRequestedAt: null, tombstonedAt: null });
    const slots = await f.database
      .transaction()
      .execute((tx) => accountOpensteerSlots(tx, person.id, { now: f.now }));
    expect(slots).toBe(0);
  });

  it("refuses the requests of an older app, in a shape it reads", async () => {
    // As desktop-v0.2.20 sends them. Its Switch goes to the Home, which asks the Account; its
    // "Start new" asks the Account itself, without a body and without saying what it understands.
    const person = await f.createAccount();
    const id = await give(person);
    const home = await homeOn(id);
    const before = [await records(home), await computer(id)];
    const switched = await home.post("/v1/host/transfers", {
      deploymentId: home.deploymentId,
      hostInstanceId: home.hostInstanceId,
      epoch: 1,
      target: { kind: "device", deviceId: "mac-1", name: "My Mac" },
      archive: "source",
    });
    const start = () =>
      f.http({
        method: "POST",
        url: `/v1/account/deployments/${encodeURIComponent(home.deploymentId)}/abandon`,
        headers: { ...person.headers, accept: "application/json" },
      });
    const whileHeard = await start();
    expect([await records(home), await computer(id)]).toEqual(before);
    await silent(home);
    const silenced = [await records(home), before[1]];
    // Twice: after a new sign-in it sends the same again by itself.
    for (const refused of [switched, whileHeard, await start(), await start()]) {
      expect(refused.statusCode, refused.body).toBe(409);
      const { error } = refused.json() as { error: { code: string; reason: string } };
      expect(error.code).toBe("conflict");
      // It takes any reason that begins so for a no, and doesn't ask again.
      expect(error.reason).toMatch(/^main-computer-/u);
    }
    expect(await moves(home.deploymentId)).toEqual([]);
    expect([await records(home), await computer(id)]).toEqual(silenced);
  });

  it("finishes a new start that was decided before the setting came on", async () => {
    const person = await f.createAccount();
    const home = await homeOn(await give(person));
    await connect(home);
    await silent(home);
    await allow(person, "on");
    // Its credential is gone, but its tunnel couldn't be taken down yet.
    const down = vi.spyOn(f.connectProvider, "delete").mockRejectedValue(new Error("unreachable"));
    expect((await startNew(person, home)).statusCode).toBeGreaterThanOrEqual(400);
    down.mockRestore();
    expect((await home.lease()).statusCode).not.toBe(200);

    await allow(person, "off");
    expect((await startNew(person, home)).json()).toEqual({ status: "abandoned" });
  });

  it.each(["still up", "taken down"])(
    "finishes a new start that an earlier Account decided, with its tunnel %s",
    async (tunnel) => {
      const person = await f.createAccount();
      const home = await homeOn(await give(person));
      await connect(home);
      await silent(home);
      await allow(person, "on");
      const down = vi
        .spyOn(f.connectProvider, "delete")
        .mockRejectedValue(new Error("unreachable"));
      expect((await startNew(person, home)).statusCode).toBeGreaterThanOrEqual(400);
      down.mockRestore();
      // That Account put a random hash where this one puts its mark.
      await f.database
        .updateTable("deploymentCredentials")
        .set({ tokenHash: hashCredential(`osc_${randomBytes(32).toString("base64url")}`) })
        .where("deploymentId", "=", home.deploymentId)
        .execute();
      if (tunnel === "taken down") {
        await f.connectLifecycle.settleHandoff(home.deploymentId);
        expect(await resource(home)).toMatchObject({ state: "revoked" });
      }

      await allow(person, "off");
      expect((await startNew(person, home)).json()).toEqual({ status: "abandoned" });
    },
  );

  it("refuses to start a new one after its person disconnected it", async () => {
    const person = await f.createAccount();
    const id = await give(person);
    const home = await homeOn(id);
    await connect(home);
    const disconnected = await f.requestAs(
      person,
      "DELETE",
      `/v1/account/deployments/${home.deploymentId}/connect`,
      { hostInstanceId: home.hostInstanceId, operationId: connectOperation() },
    );
    expect(disconnected.statusCode, disconnected.body).toBe(200);
    expect(await resource(home)).toMatchObject({ state: "revoked" });
    await silent(home);
    const before = [await records(home), await computer(id)];
    expect((await startNew(person, home)).statusCode).toBe(409);
    expect([await records(home), await computer(id)]).toEqual(before);
    expect((await home.lease()).json()).toMatchObject({ status: "current", epoch: 1 });
  });

  /** "Go on from this computer" on a Mac that keeps a copy of this Opensteer. */
  async function keptCopy(person: Person, home: Home) {
    const { hostInstanceId } = testHost(home.deploymentId);
    await f.database
      .insertInto("deploymentFormerInstances")
      .values({
        deploymentId: home.deploymentId,
        epoch: 1,
        hostInstanceId,
        credentialHash: hashCredential(`osc_${randomBytes(32).toString("base64url")}`),
        supersededAt: f.now,
      })
      .execute();
    const claimantKey = randomBytes(32).toString("base64url");
    return () =>
      f.requestAs(person, "POST", accountDeploymentReclaimPath(home.deploymentId), {
        claimantKey,
        hostInstanceId,
      });
  }

  it("refuses to go on from a kept copy, until an operator allows it", async () => {
    const person = await f.createAccount();
    const id = await give(person);
    const home = await homeOn(id);
    const goOn = await keptCopy(person, home);
    await silent(home);
    const before = [await records(home), await computer(id)];
    const refused = await goOn();
    expect(refused.statusCode, refused.body).toBe(409);
    expect(ControlPlaneErrorResponseSchema.parse(refused.json()).error).toMatchObject(refusal);
    expect(await moves(home.deploymentId)).toEqual([]);
    expect([await records(home), await computer(id)]).toEqual(before);

    await allow(person, "on");
    const claimed = (await goOn()).json() as { status: string; transferId: string };
    expect(claimed.status).toBe("claimed");
    await allow(person, "off");
    // What has begun goes on when the same Mac asks again.
    expect((await goOn()).json()).toMatchObject({
      status: "claimed",
      transferId: claimed.transferId,
    });
  });

  it("goes on from a kept copy as before for a computer the setting doesn't cover", async () => {
    const person = await f.createAccount();
    const id = await give(person);
    const home = await homeOn(id);
    const goOn = await keptCopy(person, home);
    await silent(home);
    await beforeTheSetting(id);
    expect((await goOn()).json()).toMatchObject({ status: "claimed" });
  });

  /** "Sign out" in the settings of a Home that was linked to the Account before it moved here. */
  async function linkedBefore(person: Person, home: Home) {
    const { activeHostInstanceId, authorityEnvelope, hostKeyFingerprint } = await f.database
      .selectFrom("deployments")
      .select(["activeHostInstanceId", "authorityEnvelope", "hostKeyFingerprint"])
      .where("id", "=", home.deploymentId)
      .executeTakeFirstOrThrow();
    const link = {
      challengeId: `phc_${randomUUID()}`,
      linkGeneration: randomBytes(32).toString("base64url"),
    };
    await f.database
      .insertInto("personalHostAccountLinkChallenges")
      .values({
        ...(link as { challengeId: never; linkGeneration: string }),
        ownerAccountId: person.id,
        credentialHash: hashCredential(randomUUID()),
        name: "My Mac",
        authority: JSON.stringify(authorityEnvelope),
        reservedDeploymentId: home.deploymentId,
        reservedHostInstanceId: activeHostInstanceId,
        reservedHostKeyFingerprint: hostKeyFingerprint,
        proofFingerprint: "p".repeat(43),
        state: "activated",
        challengeExpiresAt: f.now,
        resultExpiresAt: f.now,
        activatedAt: f.now,
        hostCredentialHash: hashCredential(home.authorization.slice("Bearer ".length)),
        operationId: `plo_${randomUUID()}`,
      })
      .execute();
    return () =>
      f.http({
        method: "DELETE",
        url: "/v1/host/personal-account-link",
        headers: { authorization: home.authorization },
        payload: link,
      });
  }

  it("keeps a Home in its Account, until an operator allows it to leave", async () => {
    const person = await f.createAccount();
    const id = await give(person);
    const home = await homeOn(id);
    const signOut = await linkedBefore(person, home);
    const before = [await records(home), await computer(id)];
    const refused = await signOut();
    expect(refused.statusCode, refused.body).toBe(409);
    expect(ControlPlaneErrorResponseSchema.parse(refused.json()).error).toMatchObject({
      code: "conflict",
      // Every Home drops the step for this reason and keeps its link.
      reason: "connect-resource-active",
      message: "Leaving this account isn't available while Opensteer is on this Cloud Computer.",
    });
    expect([await records(home), await computer(id)]).toEqual(before);
    expect((await home.lease()).json()).toMatchObject({ status: "current", epoch: 1 });

    await allow(person, "on");
    expect((await signOut()).json()).toMatchObject({ unlinked: true });
  });

  it("lets a Home leave its Account as before from a computer the setting doesn't cover", async () => {
    const person = await f.createAccount();
    const id = await give(person);
    const home = await homeOn(id);
    const signOut = await linkedBefore(person, home);
    await beforeTheSetting(id);
    expect((await signOut()).json()).toMatchObject({ unlinked: true });
  });

  it("starts a new one as before for a computer with a subscription", async () => {
    const { id: paid, account: payer } = await f.buy();
    const bought = await homeOn(paid);
    await silent(bought);
    expect((await startNew(payer, bought)).json()).toEqual({ status: "abandoned" });
  });

  it("starts a new one as before for a computer the setting doesn't cover", async () => {
    const person = await f.createAccount();
    const id = await give(person);
    const home = await homeOn(id);
    await silent(home);
    await beforeTheSetting(id);
    expect((await startNew(person, home)).json()).toEqual({ status: "abandoned" });
  });

  it("moves as before from a computer the setting doesn't cover", async () => {
    const id = await give(await f.createAccount());
    const home = await homeOn(id);
    await beforeTheSetting(id);
    expect((await home.begin()).statusCode).toBe(200);
  });

  it("moves as before from a computer with a subscription", async () => {
    const { id } = await f.buy();
    const home = await homeOn(id);
    expect((await home.begin()).statusCode).toBe(200);
  });

  it("allows one Account and stops again, but lets a move that is under way finish", async () => {
    const person = await f.createAccount();
    const id = await give(person);
    const home = await homeOn(id);
    await allow(await f.createAccount(), "on");
    expect((await home.begin()).statusCode).toBe(409);

    await allow(person, "on");
    const cancelled = (await home.begin()).json() as { transferId: string };
    await f.transfers.cancelByOwner(person.id, cancelled.transferId);
    await allow(person, "off");
    expect((await home.begin()).statusCode).toBe(409);

    await allow(person, "on");
    const begun = await home.begin();
    expect(begun.statusCode, begun.body).toBe(200);
    const { transferId } = begun.json() as { transferId: string };
    await allow(person, "off");
    // Its Home asks for the same move again, as after a restart.
    expect((await home.begin()).json()).toEqual({ transferId, state: "preparing" });
    const attached = await home.post(hostTransferArchivePath(transferId), sourceArchive(1));
    expect(attached.statusCode, attached.body).toBe(200);
    const claimed = await f.requestAs(person, "POST", accountTransferClaimPath(transferId), {
      claimantKey: randomBytes(32).toString("base64url"),
      archive: "source",
      deviceId: mac.deviceId,
    });
    expect(claimed.statusCode, claimed.body).toBe(200);
    const done = await f.http({
      method: "POST",
      url: hostTransferCompletePath(transferId),
      payload: completionRequest(claimed.json(), testHost(home.deploymentId), {
        issuedAt: f.now,
      }),
    });
    expect(done.statusCode, done.body).toBe(200);
    expect((await computer(id)).leftAt).not.toBeNull();
  });
});
