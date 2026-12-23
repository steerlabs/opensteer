import { randomUUID } from "node:crypto";
import {
  accountCloudComputerCheckoutPath,
  accountCloudComputerWorkspacePath,
  CloudComputerSnapshotBootSchema,
  GoogleComputeDiskRefSchema,
  GoogleComputeServerRefSchema,
  managedWorkspaceHeader,
  managedWorkspaceCheckPath,
  type CloudComputerDesired,
} from "@opensteer/control-plane-protocol";
import { cloudComputerHealthPath } from "@opensteer/protocol/problems";
import { beforeEach, expect, it, vi } from "vitest";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import type { WorkspaceProvider } from "./workspace-provider.js";

integration("a small Home and a personal Linux main computer", () => {
  const setup = vi.fn<NonNullable<WorkspaceProvider["setupPersonalLinux"]>>(async () => true);
  const capacity = vi.fn(async (limit: number) => limit <= 8);
  const change = vi.fn<WorkspaceProvider["change"]>(async () => {});
  const views = vi.fn<WorkspaceProvider["views"]>(async () => new Map());
  const verifyPermit = vi.fn<NonNullable<WorkspaceProvider["verifyPermit"]>>(async () => true);
  const f = cloudComputerFixture({
    snapshotCapacity: 8,
    personalLinux: true,
    workspaces: {
      checkPersonalLinuxCapacity: capacity,
      setupPersonalLinux: setup,
      change,
      views,
      wake: async () => {},
      verifyPermit,
    },
  });
  beforeEach(async () => {
    await f.cloud.checkOffer();
    expect(f.cloud.offer?.personalLinux).toBe(true);
    setup.mockClear();
    change.mockClear();
  });
  it("sells only while a controller that would build it holds the lease", async () => {
    const buyer = await f.createAccount();
    const checkout = () =>
      f.requestAs(buyer, "POST", accountCloudComputerCheckoutPath, {
        requestId: f.purchase(buyer.id).requestId,
        personalLinux: true,
      });
    await f.cloud.giveBackLease(f.lease);
    // Even an offer somebody still sees must not create a paid order.
    expect((await checkout()).statusCode).toBe(503);
    expect(f.checkout).not.toHaveBeenCalled();
    await f.cloud.checkOffer();
    expect(f.cloud.offer).toBeNull();
    expect(await f.cloud.lease(randomUUID(), true)).toBe(true);
    await f.cloud.checkOffer();
    expect(f.cloud.offer?.personalLinux).toBe(true);
    expect((await checkout()).statusCode).toBe(200);
  });
  /** What the controller names for this computer's Home: one VM and its disk each generation. */
  const machine = (computer: CloudComputerDesired) => {
    const name = `pcc-home-${computer.id.slice(3)}-g${computer.generation}`;
    return {
      providerServerId: null,
      providerServerRef: GoogleComputeServerRefSchema.parse(`${name}/7`),
      // Nothing reaches a Home from outside: it has no address of its own.
      ipv4: null,
    };
  };
  async function firstBoot() {
    const { id, account } = await f.buy();
    const computer = (await f.getDesired(id, "google"))!;
    expect(computer.bootDiskRef).toBeNull();
    const seen = { phase: "provisioning", observedIdentity: null, ...machine(computer) } as const;
    expect((await f.report(computer, seen)).json()).toEqual({ recorded: true });
    const boot = CloudComputerSnapshotBootSchema.parse((await f.boot(computer)).json());
    expect((await f.complete(computer)).statusCode).toBe(200);
    const home = f.fakeHome({ hostname: computer.hostname, boot });
    const { clientId, clientSecret } = boot.managedHome.oidc;
    const authorization = "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64");
    // The controller never asks the Home: Account tells it that this one booted, and as whom.
    const bound = (await f.getDesired(id, "google"))!;
    expect(bound).toMatchObject({ bootCompleted: true, observedIdentity: f.identity });
    const disk = GoogleComputeDiskRefSchema.parse(
      machine(bound).providerServerRef.replace(/7$/u, "9"),
    );
    const ready = () => f.report(bound, { ...machine(bound), bootDiskRef: disk });
    expect((await ready()).json()).toEqual({ recorded: true });
    const health = async (supports = true) => {
      const reply = await f.http({
        method: "POST",
        url: cloudComputerHealthPath(id),
        headers: { authorization, ...(supports ? { [managedWorkspaceHeader]: "1" } : {}) },
        payload: {
          schema: 1,
          home: "cloud-computer",
          version: "1.4.0",
          disk: "under-70",
          services: { host: "healthy" },
          problems: [],
        },
      });
      expect(reply.statusCode).toBeLessThan(300);
    };
    return {
      id,
      account,
      authorization,
      bound,
      ready,
      health,
      claim: () => home.claim(),
    };
  }
  it("keeps the original named clock across checkout retries and controller reads", async () => {
    const buyer = await f.createAccount();
    const order = f.purchase(buyer.id);
    const post = (timeZone: string) =>
      f.requestAs(buyer, "POST", accountCloudComputerCheckoutPath, {
        requestId: order.requestId,
        personalLinux: true,
        timeZone,
      });
    for (const zone of ["+05:30", "/etc/localtime", "America/Unknown", "UTC\n"]) {
      expect((await post(zone)).statusCode).toBe(400);
    }
    expect((await post("America/New_York")).statusCode).toBe(200);
    expect((await post("Asia/Seoul")).statusCode).toBe(200);
    expect((await f.webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
    const [computer] = await f.cloud.listForAccount(buyer.id);
    expect(computer).not.toHaveProperty("timeZone");
    expect((await f.getDesired(computer!.id, "google"))?.timeZone).toBe("America/New_York");
  });

  it("closes new sales without room for Linux and requires explicit acceptance", async () => {
    const buyer = await f.createAccount();
    const order = f.purchase(buyer.id);
    const post = (accepted: boolean) =>
      f.requestAs(buyer, "POST", accountCloudComputerCheckoutPath, {
        requestId: order.requestId,
        ...(accepted ? { personalLinux: true } : {}),
      });
    expect(f.cloud.offer?.personalLinux).toBe(true);
    expect((await post(false)).statusCode).toBe(409);
    capacity.mockResolvedValueOnce(false);
    await f.cloud.checkOffer();
    expect(f.cloud.offer).toBeNull();
    capacity.mockResolvedValueOnce(false);
    expect((await post(true)).statusCode).toBe(503);
    await f.cloud.checkOffer();
    expect((await post(true)).statusCode).toBe(200);
    expect((await post(false)).statusCode).toBe(409);
    expect((await f.webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
    expect(await f.cloud.listForAccount(buyer.id)).toMatchObject([
      { status: "preparing", personalLinux: true },
    ]);
  });
  it("turns both machines off with a suspension, and names nothing to erase", async () => {
    const { id, bound } = await firstBoot();
    await f.cloud.mutate(id, "suspend");
    const suspended = (await f.getDesired(id, "google"))!;
    expect(suspended).toMatchObject({
      state: "suspended",
      generation: bound.generation,
      providerServerRef: machine(bound).providerServerRef,
    });
    const off = { phase: "suspended", observedIdentity: null, ...machine(suspended) } as const;
    expect((await f.report(suspended, off)).json()).toEqual({ recorded: true });
  });
  it.each(["claim", "health"])(
    "admits exactly one Linux machine with %s arriving first",
    async (first) => {
      const { account, bound, id, health, claim, ready, authorization } = await firstBoot();
      await health(false);
      if (first === "claim") expect(await claim()).toBe(true);
      else await health();
      expect(setup).not.toHaveBeenCalled();
      if (first === "claim") await Promise.all([health(), health()]);
      else expect(await claim()).toBe(true);
      await Promise.all([ready(), health(), ready()]);
      expect(setup).toHaveBeenCalledExactlyOnceWith(expect.anything(), id);
      expect(await f.cloud.show(id)).toMatchObject({ personalLinux: true, status: "ready" });
      const requestId = randomUUID();
      const receipt = await f.http({
        method: "POST",
        url: managedWorkspaceCheckPath(id),
        headers: { authorization },
        payload: {
          generation: bound.generation,
          authority: { ...f.identity, canonicalOrigin: "https://" + bound.hostname },
          permit: { requestId, proof: "A".repeat(43) },
        },
      });
      expect(receipt.json()).toEqual({ requestId, subject: account.id, personalLinux: true });
    },
  );
  it("retries a capacity refusal without side effects on reads, suspension or a manual first change", async () => {
    const { account, id, health, claim, ready } = await firstBoot();
    expect(await claim()).toBe(true);
    setup.mockResolvedValueOnce(false);
    await health();
    await f.cloud.show(id);
    expect(
      (
        await f.requestAs(account, "POST", accountCloudComputerWorkspacePath(id), {
          revision: 0,
          change: { kind: "connect" },
        })
      ).statusCode,
    ).toBe(409);
    expect(change).not.toHaveBeenCalled();
    expect(setup).toHaveBeenCalledTimes(1);
    await ready();
    expect(setup).toHaveBeenCalledTimes(2);
    await f.cloud.mutate(id, "suspend");
    await ready();
    expect(setup).toHaveBeenCalledTimes(2);
  });

  it("requires the provider to verify the computer’s enrollment permit", async () => {
    const { id, account, bound, authorization, claim, health } = await firstBoot();
    expect(await claim()).toBe(true);
    await health();
    const requestId = randomUUID();
    const check = () =>
      f.http({
        method: "POST",
        url: managedWorkspaceCheckPath(id),
        headers: { authorization },
        payload: {
          generation: bound.generation,
          authority: { ...f.identity, canonicalOrigin: "https://" + bound.hostname },
          permit: { requestId, proof: "A".repeat(43) },
        },
      });
    verifyPermit.mockResolvedValueOnce(false);
    expect((await check()).statusCode).toBe(403);
    expect((await check()).json()).toEqual({
      requestId,
      subject: account.id,
      personalLinux: true,
    });
  });
});
