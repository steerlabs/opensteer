import { randomUUID } from "node:crypto";
import {
  accountCloudComputerCheckoutPath,
  accountCloudComputerWorkspacePath,
  cloudComputerReleaseFeedPath,
  CloudComputerSnapshotBootSchema,
  GoogleComputeDiskRefSchema,
  GoogleComputeServerRefSchema,
  managedWorkspaceHeader,
  managedWorkspaceCheckPath,
  managedWorkspaceMachinePath,
  type CloudComputerDesired,
} from "@opensteer/control-plane-protocol";
import {
  hostTransferArchivePath,
  hostTransferCopyPath,
  hostTransfersPath,
  type TransferCopyName,
} from "@opensteer/control-plane-protocol/main-computer";
import { transferCopySecrets } from "@opensteer/control-plane-protocol/transfer-copy-secrets";
import {
  accountTransferClaimPath,
  accountTransferCopyPath,
  CloudComputerTransferClaimResponseSchema,
  cloudComputerTransferClaimPath,
} from "@opensteer/control-plane-protocol/main-computer-completion";
import { DeploymentIdSchema } from "@opensteer/core";
import { cloudComputerHealthPath } from "@opensteer/protocol/problems";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { issueCloudBrowser } from "./cloud-browser.js";
import { findHomeRelease } from "./home-releases.js";
import { runCloudComputerOperator } from "./operator.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import {
  insertMacDeployment,
  publishConnectRoute,
  sourceArchive,
} from "../main-computer/main-computer.test-support.js";
import type { WorkspaceProvider } from "./workspace-provider.js";

integration("a small Home and a personal Linux main computer", () => {
  const setComputerPlan = vi.fn<NonNullable<WorkspaceProvider["setComputerPlan"]>>(
    async () => true,
  );
  const setup = vi.fn<NonNullable<WorkspaceProvider["setupPersonalLinux"]>>(async () => true);
  const capacity = vi.fn(async (limit: number) => limit <= 8);
  const change = vi.fn<WorkspaceProvider["change"]>(async () => {});
  const views = vi.fn<WorkspaceProvider["views"]>(async () => new Map());
  const verifyPermit = vi.fn<NonNullable<WorkspaceProvider["verifyPermit"]>>(async () => true);
  const runsOn = vi.fn<NonNullable<WorkspaceProvider["machine"]>>(async () => ({
    machine: "18446744073709551614",
    key: null,
    runnerSigns: null,
  }));
  const arrive = vi.fn<NonNullable<WorkspaceProvider["arrivePersonalLinux"]>>(async () => true);
  const f = cloudComputerFixture({
    snapshotCapacity: 8,
    personalLinux: true,
    workspaces: {
      checkPersonalLinuxCapacity: capacity,
      setupPersonalLinux: setup,
      setComputerPlan,
      arrivePersonalLinux: arrive,
      change,
      views,
      wake: async () => {},
      verifyPermit,
      machine: runsOn,
    },
  });
  beforeEach(async () => {
    await f.cloud.checkOffer();
    expect(f.cloud.offer?.personalLinux).toBe(true);
    // Nothing here would give a buyer a browser, so the offer names none.
    expect(f.cloud.offer).not.toHaveProperty("browser");
    setup.mockClear();
    setComputerPlan.mockClear();
    arrive.mockClear();
    arrive.mockImplementation(async () => true);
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
    // The setting is off: the answer is what it always was.
    expect(boot.managedHome).not.toHaveProperty("ownBrowser");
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
      expect(setComputerPlan.mock.calls[0]?.[0]).toBe(setup.mock.calls[0]?.[0]);
      expect(setComputerPlan).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        id,
        f.config.billing.plans[0]!.includes,
      );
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
  it("rolls back personal setup and retries if the plan could not be applied", async () => {
    const { claim, health, ready, id } = await firstBoot();
    await claim();
    setComputerPlan.mockResolvedValueOnce(false);
    await health();
    const allocated = async () =>
      (
        await f.database
          .selectFrom("cloudComputers")
          .select("workspaceAllocated")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).workspaceAllocated;
    expect(await allocated()).toBe(false);
    expect(f.billingAttention).toHaveBeenCalledWith(expect.stringContaining(id));
    await ready();
    expect(await allocated()).toBe(true);
    expect(setup).toHaveBeenCalledTimes(2);
  });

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

  it("tells which machine a computer runs on only to its own Home, as it is now", async () => {
    const { id, bound, authorization, claim, health } = await firstBoot();
    expect(await claim()).toBe(true);
    await health();
    runsOn.mockClear();
    const ask = (change: object = {}, credentials = authorization) =>
      f.http({
        method: "POST",
        url: managedWorkspaceMachinePath(id),
        headers: { authorization: credentials },
        payload: {
          generation: bound.generation,
          authority: { ...f.identity, canonicalOrigin: "https://" + bound.hostname },
          ...change,
        },
      });
    const answer = await ask();
    expect(answer.headers["cache-control"]).toContain("no-store");
    expect(answer.json()).toEqual({
      machine: "18446744073709551614",
      key: null,
      runnerSigns: null,
    });
    expect(runsOn).toHaveBeenCalledExactlyOnceWith(expect.anything(), id, undefined);
    runsOn.mockResolvedValueOnce({ machine: null, key: null, runnerSigns: false });
    expect((await ask()).json()).toEqual({ machine: null, key: null, runnerSigns: false });
    // While nothing depends on it yet, its Home says how it went.
    const watched = { machine: "7", result: "right" };
    const watch = { machine: "7", key: "a key", runnerSigns: false, watch: true } as const;
    runsOn.mockResolvedValueOnce(watch);
    expect((await ask({ watched })).json()).toEqual(watch);
    expect(runsOn).toHaveBeenLastCalledWith(expect.anything(), id, watched);
    runsOn.mockClear();
    for (const wrong of [
      { result: "right" },
      { ...watched, result: "yes" },
      { ...watched, key: "k" },
    ])
      expect((await ask({ watched: wrong })).statusCode).toBe(400);
    const other = "Basic " + Buffer.from(`${randomUUID()}:${"A".repeat(43)}`).toString("base64");
    expect((await ask({}, other)).statusCode).toBe(401);
    expect((await ask({ generation: bound.generation + 1 })).statusCode).toBe(403);
    expect((await ask({ requestId: randomUUID() })).statusCode).toBe(400);
    expect(runsOn).not.toHaveBeenCalled();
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

  describe("while an Opensteer is still on its way", () => {
    const stable = (id: string) => `https://connect-${id.slice(4)}.connect.test.invalid`;
    /** A Mac with an Opensteer, and the computer its owner bought to move it to, waiting. */
    async function moving() {
      const buyer = await f.createAccount();
      const mac = await insertMacDeployment(f.database, buyer.id);
      const deploymentId = mac.host.deploymentId;
      await publishConnectRoute(f.database, deploymentId, stable(deploymentId));
      const order = f.purchase(buyer.id);
      const checkout = await f.requestAs(buyer, "POST", accountCloudComputerCheckoutPath, {
        requestId: order.requestId,
        personalLinux: true,
      });
      expect(checkout.statusCode).toBe(200);
      expect((await f.webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const { id } = await f.database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", buyer.id)
        .executeTakeFirstOrThrow();
      const computer = (await f.getDesired(id, "google"))!;
      const seen = { phase: "provisioning", observedIdentity: null, ...machine(computer) } as const;
      expect((await f.report(computer, seen)).json()).toEqual({ recorded: true });
      const boot = CloudComputerSnapshotBootSchema.parse((await f.boot(computer)).json());
      const { clientId, clientSecret } = boot.managedHome.oidc;
      const home = "Basic " + Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
      const post = (url: string, authorization: string, payload: object) =>
        f.http({ method: "POST", url, headers: { authorization }, payload });
      const host = `Bearer ${mac.credential}`;
      const begun = await post(hostTransfersPath, host, {
        deploymentId,
        hostInstanceId: mac.host.hostInstanceId,
        epoch: 1,
        target: { kind: "cloud-computer", computerId: id },
        archive: "source",
      });
      expect(begun.statusCode, begun.body).toBe(200);
      const { transferId } = begun.json() as { transferId: string };
      const archive = sourceArchive();
      const offer = {
        archiveId: archive.manifest.archiveId,
        dataKey: archive.dataKey,
        downloadToken: archive.downloadToken,
        agentHome: "/Users/me/Opensteer",
      };
      return {
        id,
        buyer,
        deploymentId,
        transferId,
        archive,
        offer,
        copy: (body: object = offer) => post(hostTransferCopyPath(transferId), host, body),
        attach: () => post(hostTransferArchivePath(transferId), host, archive),
        ask: async (copies = true) =>
          (
            await post(cloudComputerTransferClaimPath(id), home, {
              archive: "source",
              ...(copies ? { copies: true } : {}),
            })
          ).json() as { claim: unknown; copy?: unknown },
        cancel: () => f.transfers.cancelByOwner(buyer.id, transferId),
      };
    }

    it("retries an arrival with its plan in the same transaction", async () => {
      const { id } = await moving();
      setComputerPlan.mockResolvedValueOnce(false);
      await expect(f.cloud.prepareCopies(id)).rejects.toThrow("plan");
      const row = await f.database
        .selectFrom("cloudComputers")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(row.workspaceAllocated).toBe(false);
      expect(await f.cloud.prepareCopies(id)).toBe(true);
      expect(arrive).toHaveBeenCalledTimes(2);
    });

    it("makes the Linux computer and hands each machine its copy, before anything is claimed", async () => {
      const move = await moving();
      expect(await move.ask()).toEqual({ claim: null });
      expect(await f.transfers.copyOffer(move.id, ["agent-home"])).toBeNull();
      expect(arrive).not.toHaveBeenCalled();

      expect((await move.copy()).statusCode).toBe(200);
      expect(arrive).toHaveBeenCalledTimes(1);
      expect(setComputerPlan.mock.calls[0]?.[0]).toBe(arrive.mock.calls[0]?.[0]);
      expect(setComputerPlan).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        move.id,
        f.config.billing.plans[0]!.includes,
      );
      const url = (name: string) =>
        `${stable(move.deploymentId)}/maintenance/v1/transfers/${move.transferId}/copies/${name}`;
      const common = {
        transferId: move.transferId,
        deploymentId: move.deploymentId,
        archiveId: move.offer.archiveId,
      };
      const copy = (name: TransferCopyName) => ({
        name,
        url: url(name),
        ...transferCopySecrets(move.offer, name),
      });
      expect(await move.ask()).toEqual({
        claim: null,
        copy: { ...common, copies: [copy("host")] },
      });
      expect(await f.transfers.copyOffer(move.id, ["agent-home"])).toEqual({
        ...common,
        from: "/Users/me/Opensteer",
        copies: [copy("agent-home")],
      });
      // What the Linux computer gets opens Agent home alone, never the archive or its database.
      const linux = JSON.stringify(await f.transfers.copyOffer(move.id, ["agent-home"]));
      expect(linux).not.toContain(move.offer.dataKey);
      expect(linux).not.toContain(move.offer.downloadToken);
      // One from before copies refuses fields it does not know: it is sent none.
      const before = CloudComputerTransferClaimResponseSchema.parse(await move.ask(false));
      expect(before).toEqual({ claim: null });
      expect(() =>
        CloudComputerTransferClaimResponseSchema.parse({ ...before, copy: null }),
      ).toThrow();
      // Nobody else's computer hears of it.
      const other = await moving();
      expect(await f.transfers.copyOffer(other.id, ["agent-home"])).toBeNull();

      // Said again it is the same offer; another key is refused, for the archive too.
      expect((await move.copy()).statusCode).toBe(200);
      const another = { ...move.offer, dataKey: Buffer.alloc(32, 5).toString("base64") };
      expect((await move.copy(another)).statusCode).toBe(409);

      expect((await move.attach()).statusCode).toBe(200);
      expect(await f.transfers.copyOffer(move.id, ["agent-home"])).toBeNull();
      expect((await move.copy()).statusCode).toBe(409);
      expect(await move.ask()).toMatchObject({ claim: { transferId: move.transferId } });
    });

    it("offers no copy when no Linux computer can bring it, so the archive carries everything", async () => {
      const move = await moving();
      arrive.mockImplementation(async () => false);
      expect((await move.copy()).statusCode).toBe(404);
      expect(await move.ask()).toEqual({ claim: null });
      expect((await move.attach()).statusCode).toBe(200);
      expect(await move.ask()).toMatchObject({ claim: { transferId: move.transferId } });
    });

    it("stops offering the copy once the move is given up", async () => {
      const move = await moving();
      expect((await move.copy()).statusCode).toBe(200);
      await move.cancel();
      expect(await move.ask()).toEqual({ claim: null });
      expect(await f.transfers.copyOffer(move.id, ["agent-home"])).toBeNull();
    });

    it("offers none while all is there and nobody started the move, and the same one when they do", async () => {
      const move = await moving();
      expect((await move.copy()).statusCode).toBe(200);
      const offered = await f.transfers.copyOffer(move.id, ["agent-home"]);
      expect(offered).not.toBeNull();
      arrive.mockClear();
      expect((await move.copy({ ...move.offer, resting: true })).statusCode).toBe(200);
      // Neither machine has anything to fetch, and the Linux computer is not woken for it.
      expect(await move.ask()).toEqual({ claim: null });
      expect(await f.transfers.copyOffer(move.id, ["agent-home"])).toBeNull();
      expect(arrive).not.toHaveBeenCalled();

      expect((await move.copy()).statusCode).toBe(200);
      expect(arrive).toHaveBeenCalledTimes(1);
      expect(await f.transfers.copyOffer(move.id, ["agent-home"])).toEqual(offered);
      expect(await move.ask()).toMatchObject({
        claim: null,
        copy: { transferId: move.transferId },
      });
    });

    it("gives a Mac both copies after a recent sign-in, which then stands for its claim too", async () => {
      const owner = await f.createAccount();
      const { host, credential } = await insertMacDeployment(f.database, owner.id);
      await publishConnectRoute(f.database, host.deploymentId, stable(host.deploymentId));
      const asHost = (url: string, payload: object) =>
        f.http({
          method: "POST",
          url,
          headers: { authorization: `Bearer ${credential}` },
          payload,
        });
      const begun = await asHost(hostTransfersPath, {
        deploymentId: host.deploymentId,
        hostInstanceId: host.hostInstanceId,
        epoch: 1,
        target: { kind: "device", deviceId: "device-studio-mac", name: "Studio Mac" },
        archive: "source",
      });
      expect(begun.statusCode, begun.body).toBe(200);
      const { transferId } = begun.json() as { transferId: string };
      const body = { claimantKey: "k".repeat(43), deviceId: "device-studio-mac" };
      const copy = (change: object = {}, as = owner) =>
        f.requestAs(as, "POST", accountTransferCopyPath(transferId), { ...body, ...change });
      const claim = (change: object = {}) =>
        f.requestAs(owner, "POST", accountTransferClaimPath(transferId), {
          ...body,
          archive: "source",
          ...change,
        });
      const signedInLongAgo = () =>
        f.database
          .updateTable("authSessions")
          .set({ createdAt: new Date(Date.now() - 3 * 60 * 60_000) })
          .where("userId", "=", owner.id)
          .execute();

      // Nothing is offered yet: nobody is asked to sign in for that.
      const signedIn = await f.database
        .selectFrom("authSessions")
        .select("createdAt")
        .where("userId", "=", owner.id)
        .executeTakeFirstOrThrow();
      await signedInLongAgo();
      expect((await copy()).json()).toEqual({ copy: null });
      await f.database
        .updateTable("authSessions")
        .set(signedIn)
        .where("userId", "=", owner.id)
        .execute();
      const { manifest, ...archive } = sourceArchive();
      const { dataKey, downloadToken } = archive;
      const offer = {
        archiveId: manifest.archiveId,
        dataKey,
        downloadToken,
        agentHome: "/home/o/O",
      };
      expect((await asHost(hostTransferCopyPath(transferId), offer)).statusCode).toBe(200);
      expect(arrive).not.toHaveBeenCalled();
      const url = `${stable(host.deploymentId)}/maintenance/v1/transfers/${transferId}/copies/`;
      const expected = {
        copy: {
          transferId,
          deploymentId: host.deploymentId,
          archiveId: manifest.archiveId,
          from: "/home/o/O",
          copies: (["host", "agent-home"] as const).map((name) => ({
            name,
            url: url + name,
            ...transferCopySecrets(offer, name),
          })),
        },
      };
      expect((await copy({ deviceId: "another-mac" })).statusCode).toBe(409);
      expect((await copy({}, await f.createAccount())).statusCode).toBe(404);
      expect((await copy()).json()).toEqual(expected);

      // Hours later that sign-in still stands for the Mac that has the key, and for nobody else.
      await signedInLongAgo();
      expect((await copy()).json()).toEqual(expected);
      expect((await copy({ claimantKey: "x".repeat(43) })).json()).toMatchObject({
        error: { code: "recent_sign_in_required" },
      });
      // It ends when a transfer has to end, even where nothing has swept this one away yet.
      const now = f.now;
      f.now = new Date(now.getTime() + 9 * 24 * 60 * 60_000);
      expect((await copy()).json()).toMatchObject({ error: { code: "recent_sign_in_required" } });
      f.now = now;
      // The Home says its offer again after a restart: the Mac needs no other sign-in for that.
      expect((await asHost(hostTransferCopyPath(transferId), offer)).statusCode).toBe(200);
      expect((await copy()).json()).toEqual(expected);
      const attached = await asHost(hostTransferArchivePath(transferId), { ...archive, manifest });
      expect(attached.statusCode, attached.body).toBe(200);
      expect((await copy()).json()).toEqual({ copy: null });
      expect((await claim({ claimantKey: "x".repeat(43) })).json()).toMatchObject({
        error: { code: "recent_sign_in_required" },
      });
      expect((await claim()).json()).toMatchObject({ transferId, archive: { dataKey } });
    });

    it("ends a move nobody finished, so its Linux computer does not run on for it", async () => {
      const move = await moving();
      expect((await move.copy()).statusCode).toBe(200);
      const state = async () =>
        (
          await f.database
            .selectFrom("deploymentTransfers")
            .select("state")
            .where("id", "=", move.transferId)
            .executeTakeFirstOrThrow()
        ).state;
      const later = async (days: number) => {
        f.now = new Date(f.now.getTime() + days * 24 * 60 * 60_000);
        await f.transfers.sweep();
      };
      await later(6);
      expect(await f.transfers.copyOffer(move.id, ["agent-home"])).not.toBeNull();
      expect(await state()).toBe("preparing");
      await later(2);
      expect(await f.transfers.copyOffer(move.id, ["agent-home"])).toBeNull();
      expect(await state()).toBe("cancelled");
      expect((await move.copy()).statusCode).toBe(409);
    });
  });
});

integration("a computer that runs its own browser", () => {
  const f = cloudComputerFixture({
    snapshotCapacity: 8,
    personalLinux: true,
    ownBrowser: true,
    workspaces: {
      checkPersonalLinuxCapacity: async () => true,
      setupPersonalLinux: async () => true,
      change: async () => {},
      views: async () => new Map(),
      wake: async () => {},
      verifyPermit: async () => true,
      // The Account has a browser service all the same: for everybody who has a browser there.
      browserController: async () => ({}),
    },
  });
  const known = { ...f.config.release, ownBrowser: true as const };
  const { ownBrowser: _ownBrowser, ...older } = known;
  beforeEach(() => {
    Object.assign(f.config, {
      release: known,
      ownBrowser: true,
      restoreRead: undefined,
      serverType: "e2-standard-2",
    });
  });
  const standing = async () =>
    ((await runCloudComputerOperator(f.cloud, ["home-releases"])) as { ownBrowser?: string })
      .ownBrowser;

  /** Boots a computer that was just bought. Its Home can then claim it. */
  async function boot(before?: (id: Awaited<ReturnType<typeof f.buy>>["id"]) => Promise<void>) {
    await f.cloud.checkOffer();
    const { id } = await f.buy();
    await before?.(id);
    const computer = (await f.getDesired(id, "google"))!;
    const providerServerRef = GoogleComputeServerRefSchema.parse(
      `pcc-home-${id.slice(3)}-g${computer.generation}/7`,
    );
    const seen = {
      phase: "provisioning",
      observedIdentity: null,
      providerServerId: null,
      providerServerRef,
      ipv4: null,
    } as const;
    expect((await f.report(computer, seen)).json()).toEqual({ recorded: true });
    const ask = async () =>
      CloudComputerSnapshotBootSchema.parse((await f.boot(computer)).json()).managedHome;
    const answer = CloudComputerSnapshotBootSchema.parse((await f.boot(computer)).json());
    const { managedHome } = answer;
    return {
      id,
      managedHome,
      ask,
      computer,
      /** Which browsers the browser service has for it once it is claimed. */
      async claim() {
        expect((await f.complete(computer)).statusCode).toBe(200);
        const home = f.fakeHome({ hostname: computer.hostname, boot: answer });
        expect(await home.claim()).toBe(true);
        const browsers = await f.database
          .selectFrom("cloudComputerBrowsers")
          .select("state")
          .where("computerId", "=", id)
          .execute();
        return browsers.map(({ state }) => state);
      },
      async feed() {
        const { clientId, clientSecret } = managedHome.oidc;
        const response = await f.http({
          method: "GET",
          url: cloudComputerReleaseFeedPath(id),
          headers: {
            authorization: "Basic " + Buffer.from(`${clientId}:${clientSecret}`).toString("base64"),
          },
        });
        return response.statusCode === 200
          ? (response.json() as { release: { version: string } }).release.version
          : response.statusCode;
      },
    };
  }
  const placement = () => f.cloud.browsers.placement(f.identity.deploymentId);

  it("is told so at its boot, and gets none at the browser service that nobody could open", async () => {
    const { claim, id, managedHome } = await boot();
    expect(managedHome).toMatchObject({ personalLinux: true, ownBrowser: true });
    // The apps hear it too, which say what a switch leaves behind.
    expect(await f.cloud.show(id)).toMatchObject({ ownBrowser: true });
    expect(await f.cloud.show(id)).not.toHaveProperty("noBrowser");
    expect(f.cloud.offer).toMatchObject({ browser: true });
    expect(f.cloud.plan).not.toHaveProperty("browser");
    expect(await claim()).toEqual([]);
    expect(await placement()).toBeNull();
    expect(await standing()).toBeUndefined();
  });

  it("changes nothing for one that has a browser at the browser service already", async () => {
    const { managedHome, claim } = await boot((id) =>
      f.database.transaction().execute((tx) => issueCloudBrowser(tx, id, f.identity.deploymentId)),
    );
    expect(managedHome).not.toHaveProperty("ownBrowser");
    expect(await claim()).toEqual(["first"]);
    expect(await placement()).toMatchObject({ browserId: expect.any(String) });
  });

  it("gets its browser at the browser service while the release it is given cannot run one, and the operator hears it", async () => {
    Object.assign(f.config, { release: older });
    const { managedHome, claim } = await boot();
    expect(managedHome).not.toHaveProperty("ownBrowser");
    expect(await claim()).toEqual(["first"]);
    expect(await standing()).toBe(
      "Home 1.2.3 cannot run a browser of its own. New Cloud Computers get one at the hosted browser service, as before.",
    );
    // Without the setting there is nothing to say.
    Object.assign(f.config, { ownBrowser: undefined });
    expect(await standing()).toBeUndefined();
  });

  it.each(["e2-standard-2", "n2d-standard-2", "n2-standard-2"])(
    "runs its own browser on %s at first boot",
    async (serverType) => {
      const { managedHome, claim } = await boot(async (id) => {
        await f.database
          .updateTable("cloudComputers")
          .set({ serverType })
          .where("id", "=", id)
          .execute();
      });
      expect(managedHome.ownBrowser).toBe(true);
      expect(await claim()).toEqual([]);
    },
  );

  it.each(["e2-medium", "default", "other-standard-2"])(
    "uses the browser service on %s even when selected for new computers",
    async (serverType) => {
      f.config.serverType = serverType;
      const { managedHome, claim } = await boot();
      expect(managedHome).not.toHaveProperty("ownBrowser");
      expect(await claim()).toEqual(["first"]);
      // The browser service's counts as well.
      expect(f.cloud.offer).toMatchObject({ browser: true });
    },
  );

  it.each(["own", "hosted"] as const)(
    "ends with exactly one browser when everything changes between the boot and the claim (%s)",
    async (first) => {
      const off = { release: older, ownBrowser: undefined };
      const on = { release: known, ownBrowser: true };
      Object.assign(f.config, first === "own" ? on : off);
      const { ask, claim, managedHome } = await boot();
      Object.assign(f.config, first === "own" ? off : on);
      // The Home may ask again: it hears the same.
      expect(await ask()).toEqual(managedHome);
      expect("ownBrowser" in managedHome).toBe(first === "own");
      expect(await claim()).toEqual(first === "own" ? [] : ["first"]);
    },
  );

  it("reports a compatible first offer to the operator even when the common pin cannot run a browser", async () => {
    const { id, claim, feed } = await boot();
    await claim();
    const other = await boot();
    const completed = await f.complete(other.computer, {
      ...f.identity,
      deploymentId: DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-000000000011"),
    });
    expect(completed.statusCode).toBe(200);
    const release = { ...known, version: "1.2.5" };
    const restore = { database: "0002_read", postgres: `postgres:18@sha256:${"e".repeat(64)}` };
    Object.assign(f.config, {
      release: { ...older, version: "1.2.4" },
      firstRelease: { computerIds: [id], release, restore },
    });
    try {
      expect(await feed()).toBe(release.version);
      const report = await runCloudComputerOperator(f.cloud, ["home-releases"]);
      expect(report).toMatchObject({ first: { given: release.version } });
      expect(await standing()).not.toContain("that run their own stay on what they have");
      expect(await other.feed()).toBe(503);
      expect(report).toMatchObject({
        ownBrowser: expect.stringContaining("1 of 2 can update to 1.2.5"),
      });
      expect(await standing()).toContain("No computer running its own browser can be made anew");
      await f.cloud.holdHomeRelease(release.version, "hold the practice update");
      expect(await feed()).toBe(503);
      expect(await standing()).toContain("The 2 that run their own stay on what they have");
    } finally {
      Object.assign(f.config, { release: known, firstRelease: undefined });
    }
  });

  it("is never given a release that would lose its browser", async () => {
    const { claim, feed } = await boot();
    await claim();
    const restoreRead = {
      database: "0002_read",
      postgres: `postgres:18-alpine@sha256:${"e".repeat(64)}`,
    };
    Object.assign(f.config, { restoreRead });
    const name = async (version: string, release: object) => {
      await f.database
        .insertInto("homeReleases")
        .values({
          version,
          release: JSON.stringify({ ...release, version, restore: restoreRead }),
          sourceSha: "c".repeat(40),
          state: "named",
          why: null,
          lookedAt: f.now,
          namedAt: f.now,
        })
        .execute();
    };
    const given = async (ownBrowser: boolean) =>
      (await findHomeRelease(f.database, f.config, { ownBrowser }))?.version;
    await name("1.2.8", known);
    await name("1.2.9", older);
    expect(await given(false)).toBe("1.2.9");
    expect(await given(true)).toBe("1.2.8");
    expect(await feed()).toBe("1.2.8");
    expect(await standing()).toBe(
      "Home 1.2.9 cannot run a browser of its own. New Cloud Computers get one at the hosted browser service, as before. The 1 that run their own are given 1.2.8 instead.",
    );
    // No release can: its Home keeps what it runs, and nothing makes it anew without a browser.
    await f.cloud.holdHomeRelease("1.2.8", "a bad one");
    Object.assign(f.config, { release: older, ownBrowser: undefined });
    expect(await given(false)).toBe("1.2.9");
    expect(await given(true)).toBeUndefined();
    expect(await feed()).toBe(503);
    expect(await standing()).toContain("none of them can be made anew");
  });
});

integration("an offer without a browser service", () => {
  const f = cloudComputerFixture({
    snapshotCapacity: 1,
    personalLinux: true,
    ownBrowser: true,
    workspaces: {
      checkPersonalLinuxCapacity: async () => true,
      setupPersonalLinux: async () => true,
      change: async () => {},
      views: async () => new Map(),
      wake: async () => {},
      verifyPermit: async () => true,
    },
  });

  it("promises a browser only while the release that is given out can run one", async () => {
    const { ownBrowser: _ownBrowser, ...older } = f.config.release;
    Object.assign(f.config, { release: older, serverType: "e2-standard-2" });
    await f.cloud.checkOffer();
    expect(f.cloud.offer).not.toBeNull();
    expect(f.cloud.offer).not.toHaveProperty("browser");

    Object.assign(f.config, { release: { ...older, ownBrowser: true } });
    await f.cloud.checkOffer();
    expect(f.cloud.offer).toMatchObject({ browser: true });

    Object.assign(f.config, { serverType: "e2-medium" });
    await f.cloud.checkOffer();
    expect(f.cloud.offer).not.toHaveProperty("browser");
  });
});
