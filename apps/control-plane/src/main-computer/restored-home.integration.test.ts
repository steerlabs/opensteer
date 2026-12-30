import { expect, it } from "vitest";
import {
  cloudComputerFixture,
  integration,
} from "../cloud-computers/cloud-computers.test-support.js";
import { homeMayStartWork, hostLeaseAccountMilliseconds, MainComputerLeaseStore } from "./lease.js";
import { bearer, insertMacDeployment, publishConnectRoute } from "./main-computer.test-support.js";
import { fenceRestoredHome } from "./restored-home.js";

/** A Home back from a snapshot and the machine it came from are one installation. Only one may act. */
integration("a Cloud Computer's Home restored from a snapshot", () => {
  const f = cloudComputerFixture();
  const { database } = f;
  const leases = new MainComputerLeaseStore(database, { now: () => f.now });

  async function home() {
    const { account, id } = await f.buy();
    const { host, credential } = await insertMacDeployment(database, account.id);
    await publishConnectRoute(database, host.deploymentId);
    await database
      .updateTable("cloudComputers")
      .set({
        deploymentId: host.deploymentId,
        hostKeyFingerprint: host.fingerprint,
        bootCompletedAt: f.now,
        bootstrapReceiptAt: f.now,
      })
      .where("id", "=", id)
      .execute();
    await database
      .updateTable("deployments")
      .set({ mainComputerKind: "cloud-computer" })
      .where("id", "=", host.deploymentId)
      .execute();
    const renew = (token: string, epoch: number, workReady?: true) =>
      leases.renew(bearer(token), {
        ...(workReady ? { workReady } : {}),
        deploymentId: host.deploymentId,
        hostInstanceId: host.hostInstanceId,
        epoch,
        mainComputer: { kind: "cloud-computer", name: "Cloud Computer" },
      });
    const mayWork = () => homeMayStartWork(database, { computerId: id, now: f.now });
    const fence = () =>
      database
        .transaction()
        .execute((tx) =>
          fenceRestoredHome(tx, { computerId: id, deploymentId: host.deploymentId, now: f.now }),
        );
    return { account, credential, deploymentId: host.deploymentId, fence, id, mayWork, renew };
  }

  it("gives a lease only to the machine that got the new credential", async () => {
    const { account, credential, deploymentId, fence, id, renew } = await home();
    expect(await renew(credential, 1)).toMatchObject({ status: "current", epoch: 1 });
    const restored = await fence();
    expect(restored).toMatchObject({
      accountId: account.id,
      cloudComputerId: id,
      deploymentId,
      epoch: 2,
    });
    expect(restored.previousCredentialRotatedAt).toBeInstanceOf(Date);
    // The old machine, and the restored one started without the handoff: the same disk, the same
    // answer. Neither may act.
    expect(await renew(credential, 1)).toEqual({ status: "superseded", epoch: 2 });
    await expect(f.directory.authenticateHostCredential(bearer(credential))).rejects.toMatchObject({
      code: "unauthorized",
    });
    expect(await renew(restored.hostCredential, 2)).toMatchObject({ status: "current", epoch: 2 });
    // Its route is still the one it signed, and nobody has been heard there since.
    const route = await database
      .selectFrom("deploymentConnect")
      .select(["state", "origin", "accessRoute", "observedAt"])
      .where("deploymentId", "=", deploymentId)
      .executeTakeFirstOrThrow();
    expect(route).toMatchObject({ state: "offline", observedAt: null });
    expect(route.origin).not.toBeNull();
    expect(route.accessRoute).not.toBeNull();
  });

  it("may start work only on the restored machine, once its owner resumed work there", async () => {
    const { credential, fence, mayWork, renew } = await home();
    expect(await mayWork()).toBe(false);
    await renew(credential, 1, true);
    expect(await mayWork()).toBe(true);
    const { hostCredential } = await fence();
    expect(await mayWork()).toBe(false);
    // The old machine asks once more, ready as ever.
    await renew(credential, 1, true);
    expect(await mayWork()).toBe(false);
    // The restored one has its lease and waits for its owner; then Resume.
    await renew(hostCredential, 2);
    expect(await mayWork()).toBe(false);
    await renew(hostCredential, 2, true);
    expect(await mayWork()).toBe(true);
    const at = f.now;
    try {
      f.now = new Date(+at + hostLeaseAccountMilliseconds + 60_000);
      expect(await mayWork()).toBe(false);
    } finally {
      f.now = at;
    }
  });

  it("fences a credential that was lost on the way when it is asked for again", async () => {
    const { credential, fence, renew } = await home();
    const lost = await fence();
    const next = await fence();
    expect(next.epoch).toBe(3);
    expect(next.hostCredential).not.toBe(lost.hostCredential);
    // However often it was fenced, the machine of the first epoch hears the present one.
    expect(await renew(credential, 1)).toEqual({ status: "superseded", epoch: 3 });
    expect(await renew(lost.hostCredential, 2)).toEqual({ status: "superseded", epoch: 3 });
    expect(await renew(next.hostCredential, 3)).toMatchObject({ status: "current" });
  });

  it("leaves the credential alone if the listed Account differs from the computer's", async () => {
    const one = await home();
    const other = await f.createAccount();
    await database
      .updateTable("cloudComputers")
      .set({ accountId: other.id })
      .where("id", "=", one.id)
      .execute();
    await expect(one.fence()).rejects.toMatchObject({ code: "not_found" });
    expect(await one.renew(one.credential, 1)).toMatchObject({ status: "current", epoch: 1 });
  });

  it("refuses a Home its owner signed out", async () => {
    const { deploymentId, fence } = await home();
    await database
      .updateTable("deployments")
      .set({ mainComputerSignedOutAt: f.now })
      .where("id", "=", deploymentId)
      .execute();
    await expect(fence()).rejects.toMatchObject({ reason: "main-computer-signed-out" });
  });

  it("changes nothing for a computer that does not run this Opensteer", async () => {
    const one = await home();
    const other = await f.buy();
    await expect(
      database.transaction().execute((tx) =>
        fenceRestoredHome(tx, {
          computerId: other.id,
          deploymentId: one.deploymentId,
          now: f.now,
        }),
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await one.renew(one.credential, 1)).toMatchObject({ status: "current", epoch: 1 });
  });
});
