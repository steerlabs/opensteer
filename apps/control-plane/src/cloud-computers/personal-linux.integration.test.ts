import { randomUUID } from "node:crypto";
import {
  accountCloudComputerCheckoutPath,
  accountCloudComputerWorkspacePath,
  CloudComputerSnapshotBootSchema,
  cloudComputersDesiredPath,
  cloudComputerLeasePath,
  managedWorkspaceHeader,
  managedWorkspaceCheckPath,
  type CloudComputerDesired,
} from "@opensteer/control-plane-protocol";
import { cloudComputerHealthPath } from "@opensteer/protocol/problems";
import { beforeEach, expect, it, vi } from "vitest";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import type { WorkspaceProvider } from "./workspace-provider.js";

integration("shared service and a personal Linux main computer", () => {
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
  const active = () => ({
    domain: f.config.domain,
    appsDomain: f.config.appsDomain ?? null,
    release: { version: f.config.release.version, images: f.config.release.images },
  });
  async function advertise(sharedReady = active()) {
    const reply = await f.http({
      method: "POST",
      url: cloudComputerLeasePath,
      headers: f.leaseHeaders(),
      payload: { holder: f.lease, poolNetwork: "10.40.0.0/20", sharedReady },
    });
    expect(reply.statusCode).toBe(200);
  }
  beforeEach(async () => {
    expect(f.cloud.offer).toBeNull();
    await advertise();
    await f.cloud.checkOffer();
    setup.mockClear();
    change.mockClear();
  });
  it("admits only the current shared release after a successful pass by the current lease holder", async () => {
    expect(f.cloud.offer?.personalLinux).toBe(true);
    await advertise({ ...active(), domain: "obsolete.example.test" });
    await f.cloud.checkOffer();
    expect(f.cloud.offer).toBeNull();
    await advertise({ ...active(), release: { ...active().release, version: "2.0.0" } });
    await f.cloud.checkOffer();
    expect(f.cloud.offer).toBeNull();
    await advertise();
    await f.cloud.checkOffer();
    expect(f.cloud.offer?.personalLinux).toBe(true);
    const buyer = await f.createAccount();
    const order = f.purchase(buyer.id);
    f.now = new Date(f.now.getTime() + 121_000);
    expect(await f.cloud.lease(f.lease, true, "10.40.0.0/20")).toBe(true);
    // A cached offer or normal VM lease renewal must not create a paid order.
    expect(
      (
        await f.requestAs(buyer, "POST", accountCloudComputerCheckoutPath, {
          requestId: order.requestId,
          personalLinux: true,
        })
      ).statusCode,
    ).toBe(503);
    expect(f.checkout).not.toHaveBeenCalled();
    await advertise();
    await f.cloud.checkOffer();
    expect(f.cloud.offer?.personalLinux).toBe(true);
    await f.cloud.giveBackLease(f.lease);
    expect(await f.cloud.lease(randomUUID(), true, "10.40.0.0/20")).toBe(true);
    await f.cloud.checkOffer();
    expect(f.cloud.offer).toBeNull();
  });
  function booting(computer: CloudComputerDesired, volumeId: string) {
    return f.report(computer, {
      phase: "booting",
      providerServerId: null,
      ipv4: null,
      observedIdentity: null,
      shared: { volumeId },
    });
  }
  async function firstBoot() {
    const { id, account } = await f.buy();
    const computer = (await f.getDesired(id, "shared-v1"))!;
    const volumeId = randomUUID();
    expect((await booting(computer, volumeId)).json()).toEqual({ recorded: true });
    const bound = (await f.getDesired(id, "shared-v1"))!;
    expect(bound.shared?.volumeId).toBe(volumeId);
    const boot = CloudComputerSnapshotBootSchema.parse((await f.boot(computer)).json());
    expect(boot.release).toEqual(bound.shared?.release);
    expect((await f.complete(computer)).statusCode).toBe(200);
    const home = f.fakeHome({ hostname: computer.hostname, boot });
    const { clientId, clientSecret } = boot.managedHome.oidc;
    const authorization = "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64");
    const completed = (await f.getDesired(id, "shared-v1"))!;
    expect(completed.revision).toBeGreaterThan(bound.revision);
    const ready = () => f.report(completed, { providerServerId: null, shared: { volumeId } });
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
      claim: () => f.claimer(home.fetch).runOnce(),
    };
  }
  it("keeps the original named clock across checkout retries and shared controller reads", async () => {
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
    expect((await f.getDesired(computer!.id, "shared-v1"))?.timeZone).toBe("America/New_York");
  });

  it("closes new sales without a ready executor and requires explicit acceptance", async () => {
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
  it("cannot allocate a dedicated VM or silently exchange a bound volume, including after suspension", async () => {
    const { id } = await f.buy();
    const old = await f.http({
      method: "GET",
      url: cloudComputersDesiredPath + "?provider=google",
      headers: f.leaseHeaders(),
    });
    expect(old.statusCode).toBe(409);
    const computer = (await f.getDesired(id, "shared-v1"))!;
    expect(computer.shared?.volumeId).toBeNull();
    expect(await f.cloud.check(id, { operation: "create", revision: computer.revision })).toBe(
      false,
    );
    const guard = {
      operation: "shared",
      revision: computer.revision,
      generation: computer.generation,
      volumeId: null,
    } as const;
    expect(await f.cloud.check(id, guard)).toBe(true);
    expect((await f.report(computer, { phase: "booting", observedIdentity: null })).json()).toEqual(
      { recorded: false },
    );
    const volumeId = randomUUID();
    expect((await booting(computer, volumeId)).json()).toEqual({ recorded: true });
    expect(await f.cloud.check(id, guard)).toBe(false);
    expect(await f.cloud.check(id, { ...guard, volumeId })).toBe(true);
    expect((await booting(computer, randomUUID())).json()).toEqual({ recorded: false });
    await f.cloud.mutate(id, "suspend");
    expect(await f.cloud.check(id, { ...guard, volumeId })).toBe(false);
    const suspended = (await f.getDesired(id, "shared-v1"))!;
    expect(suspended.bootstrapToken).toBeUndefined();
    expect(suspended.shared?.volumeId).toBe(volumeId);
    expect(
      (
        await f.report(suspended, {
          phase: "suspended",
          providerServerId: null,
          ipv4: null,
          observedIdentity: null,
          shared: { volumeId },
        })
      ).json(),
    ).toEqual({ recorded: true });
  });
  it.each(["claim", "health"])(
    "admits exactly one Linux machine with %s arriving first",
    async (first) => {
      const { account, bound, id, health, claim, ready, authorization } = await firstBoot();
      await health(false);
      if (first === "claim") expect(await claim()).toBe(1);
      else await health();
      expect(setup).not.toHaveBeenCalled();
      if (first === "claim") await Promise.all([health(), health()]);
      else expect(await claim()).toBe(1);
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
    expect(await claim()).toBe(1);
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
    expect(await claim()).toBe(1);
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
