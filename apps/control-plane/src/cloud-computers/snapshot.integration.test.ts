import {
  accountCloudComputerCheckoutPath,
  accountCloudComputerPath,
  cloudComputerDeleteConfirmation,
  cloudComputerBootPath,
  cloudComputerPoolNetworkPath,
  CloudComputerBootResponseSchema,
  CloudComputerSnapshotBootSchema,
  GoogleComputeDiskRefSchema,
  GoogleComputeServerRefSchema,
  type CloudComputerId,
} from "@opensteer/control-plane-protocol";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { freeComputerSlots } from "./backup-capacity.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";

integration("enabling provider snapshots on an existing Account", () => {
  const f = cloudComputerFixture();

  it("preserves the repositories of a running Home and an open checkout while new sales use snapshots", async () => {
    const existing = await f.buy();
    const current = (await f.getDesired(existing.id))!;
    const installed = await f.bootable(current);
    expect((await f.complete(current)).statusCode).toBe(200);
    expect((await f.report((await f.getDesired(existing.id))!)).json()).toEqual({ recorded: true });
    const home = f.fakeHome({ hostname: current.hostname, boot: installed });
    expect(await f.claimer(home.fetch).runOnce()).toBe(1);

    const buyer = await f.createAccount();
    const pending = f.purchase(buyer.id);
    const checkout = await f.requestAs(buyer, "POST", accountCloudComputerCheckoutPath, {
      requestId: pending.requestId,
    });
    expect(checkout.statusCode).toBe(200);
    const targets = await f.cloud.listBackupTargets();
    const reserved = targets.find((target) => target.reservation?.requestId === pending.requestId);
    expect.assert(reserved);

    // Both repositories are taken. The old Home and the open checkout count
    // against the new limit, so there is exactly one new slot.
    f.config.snapshotCapacity = 3;
    await f.cloud.checkOffer();
    expect(await freeComputerSlots(f.database, 3)).toBe(1);
    const fresh = await f.buy();
    expect(await freeComputerSlots(f.database, 3)).toBe(0);
    expect(await f.cloud.listBackupTargets()).toEqual(targets);
    expect((await f.webhook("checkout.session.completed", pending.session)).statusCode).toBe(200);
    const legacy = await f.database
      .selectFrom("cloudComputers")
      .select(["id", "diskSnapshots"])
      .where("accountId", "=", buyer.id)
      .executeTakeFirstOrThrow();
    expect(legacy.diskSnapshots).toBe(false);
    expect(await freeComputerSlots(f.database, 3)).toBe(0);

    // A Home installed before the switch still reaches its pool on maintenance.
    const { clientId, clientSecret } = installed.managedHome!.oidc;
    const network = await f.http({
      method: "GET",
      url: cloudComputerPoolNetworkPath(existing.id),
      headers: {
        authorization: "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64"),
      },
    });
    expect(network.statusCode).toBe(200);
    expect(network.json()).toEqual({ browserPoolNetwork: installed.browserPoolNetwork });
    expect(await f.getDesired(existing.id, "google")).not.toHaveProperty("bootDiskRef");
    const view = await f.requestAs(existing.account, "GET", accountCloudComputerPath(existing.id));
    expect(view.json()).toMatchObject({ status: "ready", id: existing.id });

    async function provision(id: CloudComputerId, number: number) {
      const computer = (await f.getDesired(id, "google"))!;
      const name = `os-${id.replace("_", "-")}-${computer.generation}`;
      const response = await f.report(computer, {
        providerServerId: null,
        providerServerRef: GoogleComputeServerRefSchema.parse(`${name}/${number}`),
        ipv4: `192.0.2.${number}`,
        phase: "provisioning",
        observedIdentity: null,
      });
      expect(response.json()).toEqual({ recorded: true });
      return computer;
    }

    // The checkout's original repository works with both installer generations.
    const old = await provision(legacy.id, 8);
    expect(old).not.toHaveProperty("bootDiskRef");
    const response = await f.http({
      method: "POST",
      url: cloudComputerBootPath(legacy.id),
      payload: { hostname: old.hostname, bootstrapToken: old.bootstrapToken },
    });
    const answer = CloudComputerBootResponseSchema.parse(response.json());
    expect(answer.backup.prefix).toBe(reserved.prefix);
    expect(answer.browserPoolNetwork).toEqual(installed.browserPoolNetwork);
    expect((await f.boot(old)).json()).toEqual(answer);

    const next = await provision(fresh.id, 9);
    expect(next.bootDiskRef).toBeNull();
    const snapshot = CloudComputerSnapshotBootSchema.parse((await f.boot(next)).json());
    expect(snapshot.browserPoolNetwork).toEqual(installed.browserPoolNetwork);
    expect(snapshot).not.toHaveProperty("backup");
    await expect(f.vault.read(fresh.id, 1)).rejects.toThrow("No test backup key");
  });
});

integration("provider snapshots", () => {
  const fixture = cloudComputerFixture({ snapshotCapacity: 1 });
  const {
    database,
    buy,
    boot,
    report,
    getDesired,
    complete,
    cloud,
    requestAs,
    purchase,
    createAccount,
    checkout,
    webhook,
    eraseKey,
    purge,
    vault,
  } = fixture;

  async function start(id: CloudComputerId) {
    const computer = (await getDesired(id))!;
    expect(
      (await report(computer, { phase: "provisioning", observedIdentity: null })).json(),
    ).toEqual({ recorded: true });
    const incompatible = await fixture.http({
      method: "POST",
      url: cloudComputerBootPath(id),
      payload: { hostname: computer.hostname, bootstrapToken: computer.bootstrapToken },
    });
    expect(incompatible.statusCode).toBe(409);
    const answer = CloudComputerSnapshotBootSchema.parse((await boot(computer)).json());
    expect(answer).not.toHaveProperty("backup");
    expect(answer).not.toHaveProperty("egress");
    expect(answer.browserPoolNetwork.cidr).toBe("10.40.0.0/20");
    expect((await boot(computer)).json()).toEqual(answer);
    expect((await complete(computer)).statusCode).toBe(200);
    return answer;
  }

  it("admits an offer in snapshot-only mode without constructing a repository vault", async () => {
    await expect(cloud.checkOffer()).resolves.toBeUndefined();
    expect(cloud.offer).toEqual(cloud.plan);
  });

  it("reserves the last available computer before billing, converts a reservation only once and holds it through suspension", async () => {
    const owners = await Promise.all([createAccount(), createAccount()]);
    const orders = owners.map((owner) => purchase(owner.id));
    const startCheckout = (i: number) =>
      requestAs(owners[i]!, "POST", accountCloudComputerCheckoutPath, {
        requestId: orders[i]!.requestId,
      });
    const checkouts = await Promise.all([startCheckout(0), startCheckout(1)]);
    expect(checkouts.filter((result) => result.statusCode === 200)).toHaveLength(1);
    const index = checkouts.findIndex((result) => result.statusCode === 200);
    expect(checkouts[1 - index]!.json()).toMatchObject({
      error: { reason: "cloud-computer-no-capacity" },
    });
    expect((await startCheckout(index)).statusCode).toBe(200);
    expect(checkout).toHaveBeenCalledOnce();
    expect(await freeComputerSlots(database, 1)).toBe(0);
    const order = orders[index]!;
    for (const event of ["evt_paid", "evt_replay"]) {
      expect((await webhook("checkout.session.completed", order.session, event)).statusCode).toBe(
        200,
      );
    }
    const row = await database
      .selectFrom("cloudComputers")
      .select(["id", "diskSnapshots", "backupKeyProject"])
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ diskSnapshots: true, backupKeyProject: null });
    await cloud.mutate(row.id, "suspend");
    expect(await freeComputerSlots(database, 1)).toBe(0);
    expect((await startCheckout(1 - index)).json()).toMatchObject({
      error: { reason: "cloud-computer-no-capacity" },
    });
    expect(checkout).toHaveBeenCalledOnce();
  });

  it("boots, retries and replaces a never-ready Home with no object storage or vault key", async () => {
    const { id } = await buy();
    const first = await start(id);
    await cloud.mutate(id, "reissue");
    const next = await start(id);
    expect(next.managedHome.generation).toBe(first.managedHome.generation + 1);
    expect(next.managedHome.oidc.clientSecret).not.toBe(first.managedHome.oidc.clientSecret);
    expect(await cloud.listBackupTargets()).toEqual([]);
    await expect(vault.read(id, 1)).rejects.toThrow("No test backup key");
  });

  it("keeps capacity and the deletion pending until the provisioner has erased disks and snapshots", async () => {
    const { id, account } = await buy();
    await start(id);
    const url = accountCloudComputerPath(id);
    const deletion = await requestAs(account, "DELETE", url, {
      confirmation: cloudComputerDeleteConfirmation(id),
    });
    expect(deletion.statusCode).toBe(200);
    expect(await freeComputerSlots(database, 1)).toBe(0);
    const deleting = (await getDesired(id))!;
    expect(
      (
        await report(deleting, {
          phase: "deleted",
          providerServerId: null,
          ipv4: null,
          observedIdentity: null,
        })
      ).json(),
    ).toEqual({ recorded: true });
    const errors = vi.fn();
    await cloud.reconcileBackupErasure(errors);
    expect(errors).not.toHaveBeenCalled();
    expect(eraseKey).not.toHaveBeenCalled();
    expect(purge).not.toHaveBeenCalled();
    expect(await freeComputerSlots(database, 1)).toBe(1);
    expect((await requestAs(account, "GET", url)).json()).toMatchObject({
      status: "deleted",
      deletion: { storedBackupDataRemovedAt: expect.any(String) },
    });
  });

  it("pins an installed disk and admits only a generation-fenced recovery without a bootstrap", async () => {
    const { id } = await buy();
    let computer = (await getDesired(id, "google"))!;
    expect(computer.bootDiskRef).toBeNull();
    const name = `os-${id.replace("_", "-")}-${computer.generation}`;
    const ref = GoogleComputeServerRefSchema.parse(`${name}/14`);
    const stale = GoogleComputeServerRefSchema.parse(`${name}/13`);
    const disk = GoogleComputeDiskRefSchema.parse(`${name}/98`);
    const token = randomUUID();
    const check = (serverRef?: typeof ref) =>
      cloud.check(id, {
        operation: "begin-provider-write",
        revision: computer.revision,
        write: {
          kind: "create",
          token,
          generation: computer.generation,
          ...(serverRef ? { serverRef } : {}),
        },
      });
    const server = { providerServerId: null, providerServerRef: ref };
    expect(
      (await report(computer, { ...server, phase: "provisioning", observedIdentity: null })).json(),
    ).toEqual({ recorded: true });
    expect(await check(ref)).toBe(false);
    expect((await boot(computer)).statusCode).toBe(200);
    expect((await complete(computer)).statusCode).toBe(200);
    computer = (await getDesired(id, "google"))!;
    expect((await report(computer, server)).json()).toEqual({ recorded: false });
    expect((await report(computer, { ...server, bootDiskRef: disk })).json()).toEqual({
      recorded: true,
    });
    // Readiness is an observation. Re-enrolling an unreviewed disk (even
    // with the same name) needs a separate suspended-Home recovery action.
    for (const replacement of [`${name}/99`, `${name}-r123/100`]) {
      const bootDiskRef = GoogleComputeDiskRefSchema.parse(replacement);
      expect((await report(computer, { ...server, bootDiskRef })).json()).toEqual({
        recorded: false,
      });
    }
    expect((await cloud.operatorShow(id)).bootDiskRef).toBe(disk);
    expect((await getDesired(id, "google"))?.bootDiskRef).toBe(disk);
    computer = (await getDesired(id, "google"))!;
    expect(computer).not.toHaveProperty("bootstrapToken");
    expect(await getDesired(id)).not.toHaveProperty("bootDiskRef");
    expect(await check()).toBe(false);
    expect(await check(stale)).toBe(false);
    expect(await check(ref)).toBe(true);
    await cloud.mutate(id, "suspend");
    expect(
      await cloud.check(id, {
        operation: "send-provider-write",
        revision: computer.revision,
        token,
      }),
    ).toBe(false);
  });

  it("releases an expired reservation without charging another buyer for the same slot", async () => {
    const account = await createAccount();
    const order = purchase(account.id);
    expect(
      (
        await requestAs(account, "POST", accountCloudComputerCheckoutPath, {
          requestId: order.requestId,
        })
      ).statusCode,
    ).toBe(200);
    expect(await freeComputerSlots(database, 1)).toBe(0);
    expect(
      (await webhook("checkout.session.expired", { ...order.session, payment_status: "unpaid" }))
        .statusCode,
    ).toBe(200);
    expect(await freeComputerSlots(database, 1)).toBe(1);
    await buy();
    expect(await freeComputerSlots(database, 1)).toBe(0);
  });
});
