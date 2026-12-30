import {
  hostLeasePath,
  hostOffersCloudComputerHeader,
  hostTransfersPath,
} from "@opensteer/control-plane-protocol";
import { expect, it } from "vitest";
import {
  bearer,
  insertMacDeployment,
  publishConnectRoute,
  sourceArchive,
} from "../main-computer/main-computer.test-support.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { operatorAction, runCloudComputerOperator } from "./operator.js";

const from = new Date("2030-01-08");
const message =
  "Bringing an Opensteer into the cloud isn't open yet. Taking yours home to your Mac is.";
const refusal = { code: "conflict", reason: "main-computer-target-unavailable", message };

integration("bringing an Opensteer into the cloud", () => {
  const f = cloudComputerFixture({ arrivalsFrom: from });

  async function destination(createdAt: Date) {
    const account = await f.createAccount();
    const { host, credential } = await insertMacDeployment(f.database, account.id);
    const { deploymentId, hostInstanceId } = host;
    const { id, order } = await f.buy(account);
    await f.database
      .updateTable("cloudComputerCheckouts")
      .set({ copyAhead: true })
      .where("requestId", "=", order.requestId)
      .execute();
    await f.bootable((await f.getDesired(id))!);
    await publishConnectRoute(f.database, deploymentId);
    await f.database
      .updateTable("cloudComputers")
      .set({ createdAt })
      .where("id", "=", id)
      .execute();
    const start = { deploymentId, hostInstanceId, epoch: 1, archive: "source" as const };
    const begin = () =>
      f.transfers.begin(bearer(credential), {
        ...start,
        target: { kind: "cloud-computer", computerId: id },
      });
    const offer = async () => {
      const response = await f.http({
        method: "POST",
        url: hostLeasePath,
        headers: {
          authorization: bearer(credential),
          [hostOffersCloudComputerHeader]: "1",
          "x-opensteer-copies-ahead": "1",
        },
        payload: {
          deploymentId,
          hostInstanceId,
          epoch: 1,
          mainComputer: { kind: "mac", name: "Mac" },
        },
      });
      expect(response.statusCode).toBe(200);
      return response.json().waitingCloudComputer;
    };
    return { account, host, id, offer, begin, start, credential };
  }

  it("refuses at midnight, even with a cached offer, before a transfer or advance copy", async () => {
    const { account, host, id, offer, begin, start, credential } = await destination(from);
    const denied = await f.http({
      method: "POST",
      url: hostTransfersPath,
      headers: { authorization: bearer(credential) },
      payload: { ...start, target: { kind: "cloud-computer", computerId: id } },
    });
    expect(denied.statusCode).toBe(409);
    expect(denied.json()).toMatchObject({ error: refusal });
    expect(await offer()).toBeUndefined();
    expect(await f.cloud.listForAccount(account.id)).toMatchObject([
      { id, status: "needs_attention", adoptsDeploymentId: host.deploymentId, reason: message },
    ]);
    expect(await f.cloud.listForDirectory(account.id)).toMatchObject([{ id, reason: message }]);
    const allow = (email: string, value: string) =>
      runCloudComputerOperator(f.cloud, ["arrivals", email, value]);
    const email = `${account.id}@example.test`;
    await allow(`${(await f.createAccount()).id}@example.test`, "on");
    await expect(begin()).rejects.toMatchObject(refusal);
    await expect(allow(email, "yes")).rejects.toMatchObject({ code: "bad_request" });
    expect(operatorAction(["arrivals", email, "on"])).toBe("arrivals on");
    await allow(email, "on");
    await allow(email, "on");
    expect(await offer()).toMatchObject({ computerId: id, copyAhead: true });
    expect(await f.cloud.listForAccount(account.id)).toMatchObject([
      { id, status: "waiting-for-opensteer" },
    ]);
    await allow(email, "off");
    await expect(begin()).rejects.toMatchObject(refusal);
    expect(await offer()).toBeUndefined();
    expect(
      await f.database
        .selectFrom("deploymentTransfers")
        .select("id")
        .where("deploymentId", "=", host.deploymentId)
        .execute(),
    ).toEqual([]);
    await allow(email, "on");
    const admitted = await begin();
    expect(admitted.state).toBe("preparing");
    // Even with an advance copy, the final archive has not been accepted yet.
    const archive = sourceArchive();
    await f.transfers.offerCopy(bearer(credential), admitted.transferId, {
      archiveId: archive.manifest.archiveId,
      dataKey: archive.dataKey,
      downloadToken: archive.downloadToken,
      agentHome: "/Users/me/Opensteer",
      resting: true,
    });
    expect(await allow(email, "off")).toMatchObject({
      arrivals: false,
      cancelled: 1,
      message: expect.stringContaining("accepted archive"),
    });
    expect(
      await f.database
        .selectFrom("deploymentTransfers")
        .select(["state", "sealedArchive"])
        .where("id", "=", admitted.transferId)
        .executeTakeFirst(),
    ).toEqual({
      state: "cancelled",
      sealedArchive: null,
    });
    await expect(
      f.transfers.attachArchive(bearer(credential), admitted.transferId, archive),
    ).rejects.toMatchObject({ reason: "main-computer-transfer-not-ready" });
    await expect(begin()).rejects.toMatchObject(refusal);
    expect(await allow(email, "off")).toMatchObject({ cancelled: 0 });
    await allow(email, "on");
    expect((await begin()).transferId).not.toBe(admitted.transferId);
  });

  it("lets an accepted archive finish after the exception is removed", async () => {
    const { account, begin, credential } = await destination(from);
    await f.cloud.arrivals(account.id, true);
    const { transferId } = await begin();
    const archive = sourceArchive();
    await f.transfers.attachArchive(bearer(credential), transferId, archive);
    expect(await f.cloud.arrivals(account.id, false)).toMatchObject({ cancelled: 0 });
    expect(await begin()).toEqual({ transferId, state: "ready" });
    await expect(
      f.transfers.attachArchive(bearer(credential), transferId, archive),
    ).resolves.toEqual({ transferId, state: "ready" });
  });

  it("still offers a destination made one millisecond before the day", async () => {
    const { account, offer, id, begin } = await destination(new Date(from.getTime() - 1));
    expect(await offer()).toMatchObject({ computerId: id, copyAhead: true });
    const admitted = await begin();
    expect(admitted.state).toBe("preparing");
    await f.cloud.arrivals(account.id, false);
    expect(await begin()).toEqual(admitted);
  });

  it("leaves a move back to a Mac alone", async () => {
    const { account, start, credential } = await destination(from);
    await f.database
      .updateTable("deployments")
      .set({ mainComputerKind: "cloud-computer" })
      .where("id", "=", start.deploymentId)
      .execute();
    const move = () =>
      f.transfers.begin(bearer(credential), {
        ...start,
        target: { kind: "device", deviceId: "device-studio-mac", name: "Studio Mac" },
      });
    const admitted = await move();
    expect(admitted.state).toBe("preparing");
    await f.cloud.arrivals(account.id, false);
    expect(await move()).toEqual(admitted);
  });
});

integration("a Cloud Computer given for an existing Opensteer", () => {
  const f = cloudComputerFixture({ arrivalsFrom: new Date(0), snapshotCapacity: 2 });

  it("does not treat the gift as permission to bring the Opensteer in", async () => {
    const account = await f.createAccount();
    const { host, credential } = await insertMacDeployment(f.database, account.id);
    const { id } = await f.cloud.give(account.id, { forTheirOpensteer: true });
    await publishConnectRoute(f.database, host.deploymentId);
    await expect(
      f.transfers.begin(bearer(credential), {
        deploymentId: host.deploymentId,
        hostInstanceId: host.hostInstanceId,
        epoch: 1,
        archive: "source",
        target: { kind: "cloud-computer", computerId: id },
      }),
    ).rejects.toMatchObject(refusal);
  });
});
