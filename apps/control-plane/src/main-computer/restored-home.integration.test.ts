import { expect, it } from "vitest";
import {
  cloudComputerFixture,
  integration,
} from "../cloud-computers/cloud-computers.test-support.js";
import { MainComputerLeaseStore } from "./lease.js";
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
    const renew = (token: string, epoch: number) =>
      leases.renew(bearer(token), {
        deploymentId: host.deploymentId,
        hostInstanceId: host.hostInstanceId,
        epoch,
        mainComputer: { kind: "cloud-computer", name: "Cloud Computer" },
      });
    const fence = () =>
      database
        .transaction()
        .execute((tx) =>
          fenceRestoredHome(tx, { computerId: id, deploymentId: host.deploymentId, now: f.now }),
        );
    return { credential, deploymentId: host.deploymentId, fence, id, renew };
  }

  it("gives a lease only to the machine that got the new credential", async () => {
    const { credential, deploymentId, fence, renew } = await home();
    expect(await renew(credential, 1)).toMatchObject({ status: "current", epoch: 1 });
    const restored = await fence();
    expect(restored.epoch).toBe(2);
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
