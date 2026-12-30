import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  BrowserExitViewSchema,
  type BrowserExitSetting,
} from "@opensteer/control-plane-protocol/browser-exit";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { issueCloudBrowser, type BrowserExit, type ControllerRequest } from "./cloud-browser.js";
import fleet from "../../../../packages/control-plane-protocol/fixtures/cloud-browser/controller.json" with { type: "json" };

const reads = fleet.examples.filter((e) => e.path === "/exit/read").map((e) => e.answer);
const verified = reads.find((e) => e.verified)!;
const switching = reads.find((e) => e.switching)!;
const removed = reads.find((e) => e.waiting === "no exit: device removed")!;
const active = fleet.examples.find((e) => e.path === "/device/beat" && e.answer.target?.active)!
  .answer.target!;
const ordinary = fleet.examples.find((e) => e.path === "/first" && e.answer.url)!.answer;
const apply = fleet.examples.find(
  (e) => e.path === "/exit" && e.status === 200 && e.body.applyNow,
)!;

integration("Applied browser exits", () => {
  let observed: unknown;
  let next: Array<unknown> = [];
  let registration: string;
  let browserId: string;
  const controller = vi.fn(async ({ path, body }: ControllerRequest): Promise<unknown> => {
    if (path === "/exit/read") return observed;
    if (path === "/device") {
      registration = body.device!;
      return { device: registration };
    }
    if (path === "/device/beat") return { target: { ...active, browserId } };
    if (path === "/device/remove" || path === "/exit") {
      if (next.length) {
        const answer = next.shift();
        if (answer instanceof Error) throw answer;
        return answer;
      }
      if (path === "/device/remove") return { removed: true };
      return { ...apply.answer, exit: body.exit, version: (body.ifVersion ?? 0) + 1 };
    }
    return ordinary;
  });
  const f = cloudComputerFixture({
    workspaces: {
      views: async () => new Map(),
      change: async () => {},
      browserController: controller,
      deviceExit: true,
    },
  });
  const {
    cloud,
    identity: { deploymentId },
  } = f;
  const service = cloud.browsers;
  const deviceId = "dev_" + randomUUID();
  const key = Buffer.alloc(32, 1).toString("base64");
  const managed = { kind: "proxy", source: "managed" } as const;
  const selected = { kind: "device", deviceId, revision: 1 } as BrowserExitSetting;
  const act = (input: object) => service.exit(deploymentId, { browserId, ...input });
  const read = async () => BrowserExitViewSchema.parse(await act({ type: "exit/read" }));
  const change = (expectedVersion: number, setting: BrowserExitSetting, applyNow = false) =>
    act({ type: "exit/set", expectedVersion, setting, ...(applyNow ? { applyNow: true } : {}) });
  const beat = () => act({ type: "device/beat", deviceId, revision: 1, up: true });
  const enrol = (expectedRevision = 0, publicKey = key) =>
    act({ type: "device", deviceId, expectedRevision, publicKey });
  const requests = (path: string) =>
    controller.mock.calls.filter(([c]) => c.path === path).map(([c]) => c.body);
  const target = () => ({ kind: "device" as const, deviceId: registration });
  const live = (binding: BrowserExit, version = 1) => ({
    ...verified,
    exit: binding,
    applied: binding,
    version,
    appliedVersion: version,
    expiresAt: +f.now + 90000,
  });
  async function setup(device = false) {
    observed = reads[0];
    next = [];
    controller.mockClear();
    const { id } = await f.buy();
    await f.database.transaction().execute(async (tx) => {
      await tx
        .updateTable("cloudComputers")
        .where("id", "=", id)
        .set({ deploymentId, bootCompletedAt: f.now, bootstrapReceiptAt: f.now })
        .execute();
      await issueCloudBrowser(tx, id, deploymentId);
    });
    ({ browserId } = (await service.placement(deploymentId))!);
    const endpointId = randomUUID();
    await cloud.fleetEgress.import({
      endpointId,
      requiresCleartextAuth: false,
      username: "test",
      password: "fixture",
      country: "US",
    });
    const proxy = { kind: "proxy" as const, country: "US", endpointId };
    await enrol();
    await beat();
    if (device) await change(0, selected);
    const input = {
      deviceSessionId: randomUUID(),
      signedInAt: f.now.toISOString(),
      grantId: null,
      expiresAt: new Date(+f.now + 1200000).toISOString(),
    };
    const open = () => service.open(deploymentId, input);
    expect(await open()).toHaveProperty("url");
    observed = live(device ? target() : proxy);
    return { open, proxy };
  }

  it("requires the pinned route, matching version, helper and fresh signed evidence", async () => {
    const { proxy } = await setup(true);
    const matching = live(target());
    expect((await read()).health).toBe("waiting");
    for (const bad of [
      { ...matching, applied: proxy },
      { ...matching, appliedVersion: 0 },
      { ...matching, exit: proxy },
      { ...matching, generation: null },
      { ...matching, unconfirmed: true },
      { ...matching, switching: true },
    ]) {
      observed = bad;
      expect(await beat()).toEqual({ target: { active: false } });
      expect((await read()).health).not.toBe("carrying");
    }
    observed = { ...matching, verified: false, expiresAt: null };
    expect(await beat()).toMatchObject({ target: { active: true } });
    expect((await read()).health).toBe("waiting");
    observed = matching;
    const view = await read();
    expect(view).toMatchObject({
      health: "carrying",
      observation: {
        intended: selected,
        applied: selected,
        verified: true,
        generation: "run-1",
      },
    });
    expect(JSON.stringify(view)).not.toContain(registration);
    f.now = new Date(+f.now + 90000);
    await beat();
    expect(await read()).toMatchObject({ health: "waiting", observation: { verified: false } });
    observed = { ...matching, expiresAt: +f.now + 90001 };
    expect((await read()).health).toBe("waiting");
  });

  it("requires restart consent, persists one conditional order and fences every grant through hand-back", async () => {
    const { open, proxy } = await setup();
    await expect(change(0, selected)).rejects.toThrow();
    expect((await read()).restartRequired).toBe(true);
    await change(0, selected, true);
    expect(requests("/exit")[1]).toEqual({ ...apply.body, browser: browserId, exit: target() });
    observed = { ...switching, exit: target(), applied: proxy };
    expect(await read()).toMatchObject({
      switching: true,
      selected,
      observation: { applied: managed, intended: selected, verified: false },
    });
    await service.drain();
    expect(await open()).toEqual({ waiting: "opening" });
    expect(await service.open(deploymentId, null)).toEqual({ waiting: "opening" });
    expect(requests("/open")).toHaveLength(0);
    expect(requests("/agent")).toHaveLength(0);
    expect(await beat()).toEqual({ target: { active: false } });
    observed = { ...reads[0], exit: target(), version: 2 };
    await service.drain();
    expect(await open()).toHaveProperty("url");
    expect(requests("/exit")).toHaveLength(2);
    expect(requests("/open")[0]).not.toHaveProperty("login");
    observed = live(target(), 2);
    await beat();
    expect((await read()).health).toBe("carrying");
    await change(1, managed, true);
    expect(requests("/exit").at(-1)).toEqual({
      browser: browserId,
      exit: proxy,
      applyNow: true,
      ifVersion: 2,
    });
    expect(JSON.stringify(requests("/exit"))).not.toContain("fixture");
    expect(requests("/close")).toHaveLength(0);
  });

  it("does not commit a live exit change after its exit is taken away", async () => {
    const { proxy, open } = await setup(true);
    const during = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    controller.mockResolvedValueOnce(observed).mockImplementationOnce(async ({ path, body }) => {
      during.resolve();
      if (path !== "/exit") throw new Error("Expected exit change");
      await release.promise;
      return { ...apply.answer, exit: body.exit, version: 2 };
    });
    const changing = change(1, managed, true);
    await during.promise;
    try {
      await f.database
        .updateTable("cloudComputerEgressEndpoints")
        .where("id", "=", proxy.endpointId)
        .set({ needsRotation: true })
        .execute();
    } finally {
      release.resolve();
    }
    expect(await changing).toMatchObject({ conflict: true });
    expect(await open()).toEqual({ waiting: "opening" });
    await service.drain();
    expect(requests("/exit")).toHaveLength(2);
  });

  it("recovers a committed switch when the conditional write loses its answer", async () => {
    const { open } = await setup();
    controller.mockResolvedValueOnce(observed).mockImplementationOnce(async ({ path, body }) => {
      if (path !== "/exit" || body.ifVersion !== 1) throw new Error("Expected switch");
      observed = live(body.exit, body.ifVersion + 1);
      throw new Error("lost");
    });
    await change(0, selected, true);
    expect(await open()).toEqual({ waiting: "opening" });
    next = [{ exitVersionChanged: true }];
    await service.drain();
    expect(requests("/exit")[2]).toEqual(requests("/exit")[1]);
    expect(await read()).toMatchObject({ switching: false, acknowledgedVersion: 1 });
    expect(await open()).toHaveProperty("url");
    expect(requests("/exit")).toHaveLength(3);
  });

  it("waits for a recovered managed switch without sending another order", async () => {
    const { open, proxy } = await setup(true);
    next = [new Error("lost"), { exitVersionChanged: true }];
    await change(1, managed, true);
    observed = { ...switching, version: 2, exit: proxy, applied: target() };
    await service.drain();
    expect(await read()).toMatchObject({ switching: true, acknowledgedVersion: 2 });
    expect(await open()).toEqual({ waiting: "opening" });
    observed = live(proxy, 2);
    await service.drain();
    expect(await open()).toHaveProperty("url");
    expect(requests("/exit")).toHaveLength(3);
  });

  it("keeps a different exit at the next version in conflict", async () => {
    const { open, proxy } = await setup();
    next = [new Error("lost"), { exitVersionChanged: true }];
    await change(0, selected, true);
    observed = live(proxy, 2);
    await service.drain();
    expect(await read()).toMatchObject({ conflict: true, acknowledgedVersion: 0 });
    expect(await open()).toEqual({ waiting: "opening" });
  });

  it("replays the same conditional write on a lost answer and refuses a stale comparison", async () => {
    const { open, proxy } = await setup();
    next = [new Error("lost")];
    await change(0, selected, true);
    expect(await open()).toEqual({ waiting: "opening" });
    next = [{ exitVersionChanged: true }];
    await service.drain();
    expect(await read()).toMatchObject({ switching: true, acknowledgedVersion: 0 });
    await service.drain();
    expect(requests("/exit").slice(2)).toEqual([requests("/exit")[1], requests("/exit")[1]]);
    observed = { ...reads[0], exit: target(), version: 2 };
    await service.drain();
    expect(await open()).toHaveProperty("url");
    next = [{ exitVersionChanged: true }];
    await change(1, managed, true);
    observed = live(proxy, 5);
    next = [{ exitVersionChanged: true }];
    await service.drain();
    expect(await read()).toMatchObject({ conflict: true });
    expect(await open()).toEqual({ waiting: "opening" });
    await expect(change(1, managed, true)).rejects.toThrow();
    await change(2, managed, true);
    expect(requests("/exit").at(-1)).toEqual({
      browser: browserId,
      exit: proxy,
      applyNow: true,
      ifVersion: 5,
    });
    observed = { ...reads[0], exit: proxy, version: 6 };
    await service.drain();
    expect(await open()).toHaveProperty("url");
  });

  it("can conditionally reapply the same setting to an unconfirmed run", async () => {
    const { open, proxy } = await setup();
    observed = { ...reads[0], exit: proxy, version: 1, unconfirmed: true };
    expect(await read()).toMatchObject({
      restartRequired: true,
      observation: { unconfirmed: true, verified: false },
    });
    await change(0, managed, true);
    expect(requests("/exit").at(-1)).toEqual({
      browser: browserId,
      exit: proxy,
      applyNow: true,
      ifVersion: 1,
    });
    await service.drain();
    expect(await open()).toEqual({ waiting: "opening" });
    observed = { ...reads[0], exit: proxy, version: 2 };
    await service.drain();
    expect(await open()).toHaveProperty("url");
    expect(requests("/exit")).toHaveLength(2);
  });

  it("never infers the ability to restart or verify from an incomplete read", async () => {
    await setup(true);
    observed = { exit: target() };
    expect(await read()).toMatchObject({ appliedVersion: null, health: "waiting" });
    expect((await read()).observation).toBeUndefined();
    await expect(change(1, managed, true)).rejects.toThrow();
    expect(requests("/exit")).toHaveLength(1);
    expect(requests("/exit")[0]).not.toHaveProperty("applyNow");
  });

  it("stops retrying a pending change when its device is revoked", async () => {
    const { open, proxy } = await setup();
    next = [new Error("lost")];
    await change(0, selected, true);
    observed = live(target(), 2);
    await act({ type: "device/remove", deviceId, expectedRevision: 1 });
    await service.drain();
    expect(requests("/exit")).toHaveLength(2);
    expect(await open()).toEqual({ waiting: "opening" });
    expect(await read()).toMatchObject({
      conflict: true,
      health: "approval",
      acknowledgedVersion: 0,
    });
    await change(1, managed, true);
    expect(requests("/exit").at(-1)).toEqual({
      browser: browserId,
      exit: proxy,
      applyNow: true,
      ifVersion: 2,
    });
  });

  it("refuses a key change, retries removal on a binding race and assigns a fresh fleet ID", async () => {
    const { open } = await setup(true);
    const old = registration;
    const replacement = Buffer.alloc(32, 2).toString("base64");
    await expect(enrol(0, replacement)).rejects.toThrow();
    next = [{ terminal: true }];
    await expect(act({ type: "device/remove", deviceId, expectedRevision: 1 })).rejects.toThrow();
    expect(await open()).toEqual({ waiting: "exit not configured" });
    observed = removed;
    await service.drain();
    expect(requests("/device/remove")).toEqual([{ device: old }, { device: old }]);
    expect(await read()).toMatchObject({
      health: "approval",
      observation: { removed: true, intended: null },
    });
    await expect(enrol()).rejects.toThrow();
    await enrol(1, replacement);
    expect(registration).not.toBe(old);
    await expect(beat()).rejects.toThrow();
    expect(requests("/open")).toHaveLength(0);
  });
});
