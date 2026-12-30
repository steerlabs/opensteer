import { legacyGrantName } from "../auth/auth.js";
import {
  DeploymentIdSchema,
  opensteerAccountNativeOAuthClients,
  opensteerDesktopOAuthClientId,
} from "@opensteer/core";
import { ControlPlaneStore } from "../database/store.js";
import { recordBrowserGrant } from "./cloud-browser-grant.js";
import { sql, type Transaction } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { insertMacDeployment, testHost } from "../main-computer/main-computer.test-support.js";
import { runCloudComputerOperator } from "./operator.js";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import fixture from "../../../../packages/control-plane-protocol/fixtures/cloud-browser/controller.json" with { type: "json" };
import {
  allocationKey,
  controllerBodies,
  issueCloudBrowser,
  type ControllerRequest,
} from "./cloud-browser.js";
import { billingLapseKeptMilliseconds, CloudComputerStore } from "./store.js";

/** The fleet's own records of an exit: every empty field is null, and one can wait for something. */
const exitRecords = fixture.examples
  .filter((e) => e.path === "/exit/read" && !e.answer.exit)
  .map((e) => e.answer);

function bodyOf<P extends ControllerRequest["path"]>(
  path: P,
  request: ControllerRequest | undefined,
) {
  expect(request?.path).toBe(path);
  return controllerBodies[path].parse(request?.body) as Extract<
    ControllerRequest,
    { path: P }
  >["body"];
}

integration("Cloud browser lifetime", () => {
  const controller = vi.fn(async (call: ControllerRequest): Promise<unknown> => {
    if (call.path === "/first" && call.body.agentWho) return { provisioned: true };
    if (call.path === "/device") return { device: call.body.device };
    if (call.path === "/device/remove") return { removed: true };
    if (call.path === "/device/beat") return { target: { active: false } };
    if (call.path === "/exit")
      return { exit: bodyOf("/exit", call).exit, applies: "next-start", version: 1 };
    const example = fixture.examples.find(
      (e) =>
        e.path === call.path &&
        e.status === 200 &&
        (e.path !== "/open" ||
          Boolean(e.body.watch) === ("watch" in call.body && !!call.body.watch)),
    );
    return example!.answer;
  });
  const source =
    vi.fn<(browser: string) => Promise<{ accountId: string; deploymentId: string } | undefined>>();
  const f = cloudComputerFixture({
    workspaces: {
      browserSourceOwner: source,
      views: async () => new Map(),
      change: async () => {},
      browserController: controller,
      deviceExit: true,
    },
  });
  const {
    cloud,
    database: db,
    identity: { deploymentId },
  } = f;
  const service = cloud.browsers;
  async function listBrowserOwner(account: Awaited<ReturnType<typeof f.createAccount>>) {
    await insertMacDeployment(db, account.id, testHost(DeploymentIdSchema.parse(deploymentId)));
    source.mockResolvedValue({ accountId: account.id, deploymentId });
  }
  const { workspaces: _, ...withoutBrowsers } = f.cloudOptions;
  /** What the browser service was asked to change or open: reading its state is neither. */
  const writes = () =>
    controller.mock.calls.map(([call]) => call).filter((call) => call.path !== "/exit/read");
  async function drainAfterWrite() {
    // Logout and billing triggers timestamp jobs on the database clock.
    // Advance past the committed write and any one-second retry, even
    // when setup already outlasted a tick of the frozen service clock.
    const { rows } = await sql<{ now: Date }>`select clock_timestamp() as now`.execute(db);
    f.now = new Date(Math.max(+f.now, +rows[0]!.now) + 2000);
    await service.drain();
  }
  /** Registers one exit. The first open of a computer without one takes it. */
  async function addExit(country = "US") {
    const endpointId = randomUUID();
    await cloud.fleetEgress.import({
      endpointId,
      username: "example",
      password: "dummy",
      country,
      requiresCleartextAuth: false,
    });
    return endpointId;
  }
  const place = (id: Parameters<typeof cloud.fleetEgress.assign>[0], home = deploymentId) =>
    db.transaction().execute(async (tx) => {
      await tx
        .updateTable("cloudComputers")
        .set({ deploymentId: home, bootCompletedAt: f.now, bootstrapReceiptAt: f.now })
        .where("id", "=", id)
        .execute();
      await issueCloudBrowser(tx, id, home);
    });
  it("has no route for a native app of the service’s owner while the settings name none", async () => {
    for (const [method, path] of [
      ["GET", "status"],
      ["POST", "open"],
    ] as const)
      expect(
        await f.http({
          method,
          url: "/v1/cloud-browser/" + path,
          headers: { authorization: "Bearer a.b.c" },
        }),
      ).toMatchObject({ statusCode: 404 });
  });
  it("takes no booting Home’s word for whose Opensteer it is", async () => {
    // Somebody's Opensteer, with its credential and its browser.
    const owner = await f.buy();
    const { host, credential } = await insertMacDeployment(db, owner.account.id);
    await place(owner.id, host.deploymentId);
    const own = await service.placement(host.deploymentId);
    expect(own).not.toBeNull();
    // Another person's computer boots, says it is that Opensteer, and never proves it.
    const { id } = await f.buy();
    await db
      .updateTable("cloudComputers")
      .set({ deploymentId: host.deploymentId, bootCompletedAt: f.now })
      .where("id", "=", id)
      .execute();
    expect(await service.placement(host.deploymentId)).toEqual(own);
    // Kept its 30 days unpaid, it is deleted, and the other's Home keeps its credential.
    const lapsed = new Date(+f.now - billingLapseKeptMilliseconds - 60_000);
    const { stripeSubscriptionId } = await db
      .updateTable("cloudComputers")
      .set({ billingStatus: "canceled", billingLapsedAt: lapsed, state: "suspended" })
      .where("id", "=", id)
      .returning("stripeSubscriptionId")
      .executeTakeFirstOrThrow();
    f.subscriptions.set(stripeSubscriptionId, {
      ...f.subscriptions.get(stripeSubscriptionId)!,
      status: "canceled",
    });
    await cloud.reconcileBilling(vi.fn());
    const gone = await db
      .selectFrom("cloudComputers")
      .select("deletionRequestedAt")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(gone.deletionRequestedAt).not.toBeNull();
    await expect(
      f.directory.authenticateHostCredential("Bearer " + credential),
    ).resolves.toMatchObject({ deploymentId: host.deploymentId });
    expect(await service.placement(host.deploymentId)).toEqual(own);
  });
  it("refuses a booting Home that names another person’s Opensteer", async () => {
    const { host } = await insertMacDeployment(db, (await f.createAccount()).id);
    const { id } = await f.buy();
    const computer = (await f.getDesired(id))!;
    await f.bootable(computer);
    const named = (identity: Partial<typeof f.identity>) =>
      f.complete(computer, { ...f.identity, ...identity });
    const refused = await named({ deploymentId: host.deploymentId });
    expect(refused.statusCode, refused.body).toBe(409);
    const said = () =>
      db.selectFrom("cloudComputers").select("deploymentId").where("id", "=", id).execute();
    expect(await said()).toEqual([{ deploymentId: null }]);
    expect((await named({})).statusCode).toBe(200);
    expect(await said()).toEqual([{ deploymentId }]);
  });
  it("opens on the address people reach the Home at, and on nobody else's", async () => {
    const { account, id } = await f.buy();
    const computer = (await f.getDesired(id))!;
    const boot = await f.bootable(computer);
    expect((await f.complete(computer)).statusCode).toBe(200);
    expect((await f.report((await f.getDesired(id))!)).json()).toEqual({ recorded: true });
    const home = f.fakeHome({ hostname: computer.hostname, boot });
    expect(await home.claim()).toBe(true);
    await addExit();
    const as = (credential: string) => (method: "POST" | "DELETE", url: string, payload: object) =>
      f.http({ method, url, payload, headers: { authorization: `Bearer ${credential}` } });
    const operationId = () => `cop_${randomUUID()}`;
    /** A Home asks for its connection address. The answer is the one people open. */
    const reachable = async (credential: string, hostInstanceId: string) => {
      const made = await as(credential)("POST", "/v1/host/connect/provision", {
        operationId: operationId(),
        hostInstanceId,
        localOrigin: "http://127.0.0.1:4310",
      });
      expect(made.statusCode, made.body).toBe(200);
      return (made.json() as { routeOrigin: string }).routeOrigin;
    };
    const send = as(home.state.hostCredential!);
    const { browserId } = (await send("POST", "/v1/cloud-computers/browser/placement", {})).json()
      .hosted;
    const openedOn = async (parent: string) => {
      const input = {
        browserId,
        deviceSessionId: randomUUID(),
        grantId: null,
        signedInAt: f.now.toISOString(),
        expiresAt: new Date(+f.now + 3_600_000).toISOString(),
        parent,
      };
      const answer = await send("POST", "/v1/cloud-computers/browser/open", input);
      if (answer.statusCode === 200) {
        expect(answer.json()).toEqual({ url: expect.stringMatching(/^https:/) });
        expect(writes().at(-1)?.body).toMatchObject({ parent });
      } else expect(answer.json()).toMatchObject({ error: { code: "bad_request" } });
      return answer.statusCode;
    };
    const { hostInstanceId } = home.authority.document;
    const own = await reachable(home.state.hostCredential!, hostInstanceId);
    expect(own).not.toBe("https://" + computer.hostname);
    expect(await openedOn(own)).toBe(200);

    // Other Homes, with addresses as good as this one: the same person's, and somebody else's.
    const elsewhere = [];
    for (const { id } of [account, await f.createAccount()]) {
      const { credential, host } = await insertMacDeployment(db, id);
      elsewhere.push(await reachable(credential, host.hostInstanceId));
    }
    const { hostname } = new URL(own);
    for (const parent of [
      ...elsewhere,
      own.replace("https:", "http:"),
      own + ":8443",
      own + "/",
      own + ".elsewhere.test",
      "https://sub." + hostname,
      "https://" + hostname.slice(hostname.indexOf(".") + 1),
    ])
      expect(await openedOn(parent), parent).toBe(400);

    const before = "connect-before.example.test";
    const until = (legacyUntil: Date) =>
      db
        .updateTable("deploymentConnectResources")
        .set({ legacyHostname: before, legacyUntil })
        .where("deploymentId", "=", deploymentId)
        .execute();
    expect(await openedOn("https://" + before)).toBe(400);
    await until(new Date(+f.now + 60_000));
    expect(await openedOn("https://" + before)).toBe(200);
    await until(new Date(+f.now - 1));
    expect(await openedOn("https://" + before)).toBe(400);

    const gone = await send("DELETE", "/v1/host/connect", {
      operationId: operationId(),
      hostInstanceId,
    });
    expect(gone.statusCode, gone.body).toBe(200);
    expect(await openedOn(own)).toBe(400);
  });

  it("requires the Home deployment credential and returns no cacheable ticket or caller-selected identity", async () => {
    controller.mockClear();
    const { account, id } = await f.buy();
    expect(await service.placement(deploymentId)).toBeNull();
    const computer = (await f.getDesired(id))!;
    const boot = await f.bootable(computer);
    expect((await f.complete(computer)).statusCode).toBe(200);
    expect((await f.report((await f.getDesired(id))!)).json()).toEqual({ recorded: true });
    // Booted, it has only said which Opensteer it is. No browser until the claim proves it.
    const browsers = () =>
      db
        .selectFrom("cloudComputerBrowsers")
        .select("browser")
        .where("computerId", "=", id)
        .execute();
    expect(await browsers()).toEqual([]);
    expect(await service.placement(deploymentId)).toBeNull();
    const home = f.fakeHome({ hostname: computer.hostname, boot });
    expect(await home.claim()).toBe(true);
    expect(await browsers()).toHaveLength(1);
    const post = (action: string, payload: unknown) =>
      f.http({
        method: "POST",
        url: "/v1/cloud-computers/browser/" + action,
        payload,
        headers: { authorization: "Bearer " + home.state.hostCredential },
      });
    const placement = (await post("placement", {})).json();
    expect(placement).toEqual({ hosted: { browserId: expect.any(String) }, deviceExit: true });
    const { browserId } = placement.hosted;
    const input = {
      deviceSessionId: randomUUID(),
      grantId: null,
      signedInAt: f.now.toISOString(),
      expiresAt: new Date(+f.now + 60000).toISOString(),
    };
    expect(
      (await f.requestAs(account, "POST", "/v1/cloud-computers/browser/open", input)).statusCode,
    ).toBeGreaterThanOrEqual(400);
    for (const action of ["exit/read", "exit/set", "device", "device/beat", "device/remove"]) {
      const personal = await f.requestAs(account, "POST", "/v1/cloud-computers/browser/" + action, {
        browserId,
      });
      expect(personal.statusCode, action).toBe(401);
    }
    const exit = await post("exit/read", { browserId });
    expect(exit.statusCode, exit.body).toBe(200);
    expect(exit.headers["cache-control"]).toContain("no-store");
    expect(exit.json()).toMatchObject({ devices: [] });
    for (const forbidden of ["browser", "who", "host", "exit", "login"])
      expect((await post("open", { ...input, [forbidden]: "other" })).statusCode).toBe(400);
    expect(writes()).toEqual([]);
    await addExit();
    const parent = "https://" + computer.hostname;
    for (const other of [
      parent + "/",
      parent + ".elsewhere.test",
      "app://home-ui-00000000-0000-4000-8000-000000000999",
      "https://*.example",
      "null",
    ]) {
      expect((await post("open", { ...input, parent: other })).statusCode).toBe(400);
    }
    expect(writes()).toEqual([]);
    const opened = await post("open", { ...input, parent });
    expect(opened.statusCode, opened.body).toBe(200);
    expect(opened.headers["cache-control"]).toContain("no-store");
    expect(opened.json()).toEqual({ url: expect.stringMatching(/^https:/) });
    expect(writes().find((call) => call.path === "/first")?.body).toMatchObject({ parent });
    for (const parent of [
      "app://opensteer",
      "app://home-ui-" + deploymentId.slice(4).toLowerCase(),
      f.portalOrigin.origin,
    ]) {
      for (const view of [{}, { watch: true, tab: "t1" }]) {
        const reply = await post("open", { ...input, ...view, parent });
        expect(reply.statusCode, reply.body).toBe(200);
        expect(bodyOf("/open", writes().at(-1))).toMatchObject({ parent, ...view });
      }
    }
    expect(JSON.stringify(f.logs)).not.toContain("door=example");
    expect((await post("end", { deviceSessionId: input.deviceSessionId })).json()).toEqual({
      queued: true,
    });
    expect((await post("open", input)).json()).toEqual({ signedOut: true });
  });
  async function prepare(proxy = true) {
    controller.mockClear();
    const { id, account } = await f.buy();
    expect(await service.placement(deploymentId)).toBeNull();
    await place(id);
    const session = await db
      .selectFrom("authSessions")
      .selectAll()
      .where("userId", "=", account.id)
      .executeTakeFirstOrThrow();
    const grantId = "ahs_" + randomUUID();
    await db
      .insertInto("cloudBrowserGrants")
      .values({ grantId, deploymentId, sessionId: session.id, authorizationCodeId: null })
      .execute();
    const input = {
      deviceSessionId: randomUUID(),
      signedInAt: session.createdAt.toISOString(),
      expiresAt: session.expiresAt.toISOString(),
      grantId,
    };
    const { browserId } = (await service.placement(deploymentId))!;
    if (proxy) await addExit();
    return {
      id,
      account,
      session,
      input,
      browserId,
      open: () => service.open(deploymentId, input),
    };
  }
  it("keeps an update on the current named browser and rechecks the person before reporting it", async () => {
    const { input, browserId, open, session } = await prepare();
    const update = (request: string, parent = f.portalOrigin.origin) =>
      service.open(deploymentId, { ...input, update: request, parent }, browserId);
    const ticket = "a".repeat(32);
    expect(await service.open(deploymentId, { ...input, update: "check" })).toEqual({
      closed: true,
    });
    expect(await update("check")).not.toHaveProperty("update", ticket);
    expect(writes()).toEqual([]);
    expect(await open()).toHaveProperty("url");
    controller.mockClear();
    for (const request of ["check", ticket, "follow"])
      await expect(update(request, "https://other.example")).rejects.toMatchObject({
        code: "bad_request",
      });
    expect(writes()).toEqual([]);
    controller.mockResolvedValueOnce({ update: ticket });
    expect(await update("check")).toEqual({ waiting: "update", update: ticket });
    expect(bodyOf("/open", writes()[0])).toMatchObject({ browser: browserId, update: "check" });
    expect(bodyOf("/open", writes()[0])).not.toHaveProperty("login");
    controller.mockResolvedValueOnce({ update: "pending" });
    expect(await update(ticket)).toEqual({ waiting: "update", update: "pending" });
    expect(bodyOf("/open", writes()[1])).toMatchObject({ browser: browserId, update: ticket });
    expect(bodyOf("/open", writes()[1])).not.toHaveProperty("login");
    // An old controller can send an ordinary viewer URL. It is never update evidence.
    expect(await update("follow")).toEqual({ waiting: "opening" });
    controller.mockImplementationOnce(async () => {
      await db.deleteFrom("authSessions").where("id", "=", session.id).execute();
      return { update: "opened" };
    });
    expect(await update("follow")).toEqual({ signedOut: true });
    for (const request of writes()) expect(bodyOf("/open", request)).not.toHaveProperty("parent");
    for (const request of writes().slice(2))
      expect(bodyOf("/open", request)).toHaveProperty("login");
    expect(await update(ticket)).toEqual({ signedOut: true });
    expect(writes()).toHaveLength(4);
  });

  it("takes a free exit at the first open, keeps it, and gives a used one out only with a new password", async () => {
    const { id, open } = await prepare(false);
    const input = {
      endpointId: randomUUID(),
      country: "US",
      username: "fixture-login",
      password: "fixture-password",
      requiresCleartextAuth: false,
    };
    // An exit whose login could travel in the clear is never registered.
    await expect(
      cloud.fleetEgress.import({ ...input, requiresCleartextAuth: true }),
    ).rejects.toMatchObject({ code: "bad_request" });
    expect(await open()).toEqual({ waiting: "exit not configured" });
    expect(controller).not.toHaveBeenCalled();
    await cloud.fleetEgress.import(input);
    expect(await open()).toHaveProperty("url");
    const first = bodyOf("/first", controller.mock.calls.find(([r]) => r.path === "/first")?.[0]);
    expect(first.login).toEqual({
      proxy: input.endpointId,
      username: input.username,
      password: input.password,
    });
    // The operator can choose another. The one it had is not free again by itself.
    const chosen = await addExit("GB");
    expect(await runCloudComputerOperator(cloud, ["egress-assign", id, chosen])).toEqual({
      exitId: chosen,
    });
    expect(await runCloudComputerOperator(cloud, ["egress-list"])).toEqual(
      expect.arrayContaining([
        { id: input.endpointId, country: "US", computerId: null, needsRotation: true },
        { id: chosen, country: "GB", computerId: id, needsRotation: false },
      ]),
    );
    const other = (await f.buy()).id;
    await expect(cloud.fleetEgress.assign(other, input.endpointId)).rejects.toThrow();
    await expect(cloud.fleetEgress.assign(other, chosen)).rejects.toThrow();
    await expect(cloud.fleetEgress.import(input)).rejects.toThrow();
    await cloud.fleetEgress.import({ ...input, password: "fixture-replacement" });
    await cloud.fleetEgress.assign(other, input.endpointId);
    await expect(cloud.fleetEgress.remove(chosen)).rejects.toThrow();
  });
  it("lets a login leave only for an exit the browser service says takes it encrypted", async () => {
    const { open } = await prepare();
    const told = (id: string) =>
      fixture.examples.find((e) => e.path === "/endpoint/read" && e.body.endpointId === id)!.answer;
    const logins = () =>
      controller.mock.calls.filter(([{ body }]) => "login" in body && body.login);
    // The operator said "encrypted". The service says otherwise, or has never heard of the exit.
    for (const answer of [told("px-plain"), told("px-absent")]) {
      f.readEndpoint.mockResolvedValue(answer);
      expect(await open()).toEqual({ waiting: "exit not configured" });
      expect(await service.open(deploymentId, null)).toEqual({ waiting: "exit not configured" });
    }
    // Without an answer it waits, and asks again the next time.
    f.readEndpoint.mockResolvedValue({ waiting: "opening" });
    expect(await open()).toEqual({ waiting: "opening" });
    f.readEndpoint.mockRejectedValue(new Error("lost"));
    expect(await open()).toEqual({ waiting: "opening" });
    expect(logins()).toEqual([]);

    f.readEndpoint.mockResolvedValue(told("px-secure"));
    expect(await open()).toHaveProperty("url");
    const [exit] = await cloud.fleetEgress.list();
    expect(f.readEndpoint).toHaveBeenLastCalledWith(exit!.id);
    expect(logins()).toHaveLength(1);
    // It is asked every time, so an exit that changes later gets no login either.
    f.readEndpoint.mockResolvedValue(told("px-plain"));
    expect(await open()).toEqual({ waiting: "exit not configured" });
    expect(logins()).toHaveLength(1);
    f.readEndpoint.mockResolvedValue(told("px-secure"));
  });
  it("restarts a held browser on the operator's new exit at the next open", async () => {
    const { id, open, browserId } = await prepare();
    expect(await open()).toHaveProperty("url");
    expect(bodyOf("/exit", controller.mock.calls[0]?.[0])).not.toHaveProperty("applyNow");
    const endpointId = await addExit();
    await cloud.fleetEgress.assign(id, endpointId);
    controller.mockClear();
    controller
      .mockImplementationOnce(async (call) => {
        const body = bodyOf("/exit", call);
        if (!body.applyNow) throw new Error("browser is held");
        return { exit: body.exit, version: 2, applies: "next-start" };
      })
      .mockResolvedValueOnce({ waiting: "switching exit" });
    expect(await open()).toEqual({ waiting: "opening" });
    expect(bodyOf("/exit", controller.mock.calls[0]?.[0])).toEqual({
      browser: browserId,
      exit: { kind: "proxy", endpointId, country: "US" },
      ifVersion: 1,
      applyNow: true,
    });
    expect(await open()).toHaveProperty("url");
    expect(paths()).toEqual(["/exit", "/open", "/open"]);
    expect(bodyOf("/open", controller.mock.calls[2]?.[0]).login?.proxy).toBe(endpointId);
  });
  it("gives two first opens of one computer the same exit", async () => {
    const { id, open } = await prepare(false);
    const exits = [await addExit(), await addExit()];
    const replica = f.createBillingStore();
    const take = (store: typeof cloud, database: typeof db) =>
      database.transaction().execute((tx) => store.fleetEgress.login(tx, id));
    const [a, b] = await Promise.all([take(cloud, db), take(replica, f.other)]);
    expect(a!.login.proxy).toBe(b!.login.proxy);
    expect(exits).toContain(a!.login.proxy);
    expect((await cloud.fleetEgress.list()).filter((exit) => exit.computerId === id)).toHaveLength(
      1,
    );
    expect(await open()).toHaveProperty("url");
  });
  it("opens for an app that signed in before its Opensteer moved here, until its Home ends it", async () => {
    const { input } = await prepare();
    // The Home vouches for that sign-in: the Account issued no grant for it.
    const moved = { ...input, grantId: null, deviceSessionId: randomUUID() };
    expect(await service.open(deploymentId, moved)).toHaveProperty("url");
    expect(await service.open(deploymentId, input)).toHaveProperty("url");
    await service.end(deploymentId, moved.deviceSessionId);
    await drainAfterWrite();
    expect(await service.open(deploymentId, moved)).toEqual({ signedOut: true });
    expect(await service.open(deploymentId, input)).toHaveProperty("url");
  });
  it("gives another Opensteer a browser of its own, and the same one its own again", async () => {
    const { id, browserId, open } = await prepare();
    await open();
    await place(id);
    expect(await service.placement(deploymentId)).toEqual({ browserId });
    await place(id, "dep_another" as typeof deploymentId);
    const next = await service.placement("dep_another");
    expect(next!.browserId).not.toBe(browserId);
    // The first is being erased meanwhile. Neither waits for the other.
    expect(await service.placement(deploymentId)).toBeNull();
    expect(await open()).toEqual({ closed: true });
    controller.mockResolvedValueOnce({ closed: true, ms: 0 });
    await drainAfterWrite();
    expect(
      await db
        .selectFrom("cloudComputerBrowsers")
        .select(["browser", "state"])
        .where("computerId", "=", id)
        .orderBy("state")
        .execute(),
    ).toEqual([
      { browser: browserId, state: "closed" },
      { browser: next!.browserId, state: "first" },
    ]);
  });
  it("takes over a browser that comes with its disk, and never makes an empty one of its name", async () => {
    const { id, input, browserId, open, account } = await prepare();
    await listBrowserOwner(account);
    const taken = randomUUID();
    const takeOver = (...args: string[]) =>
      runCloudComputerOperator(cloud, ["browser-take-over", id, ...args]);
    const rows = () =>
      db
        .selectFrom("cloudComputerBrowsers")
        .select(["browser", "state"])
        .where("computerId", "=", id)
        .execute();
    // Who signed out before stays signed out.
    await service.end(deploymentId, input.deviceSessionId);
    await expect(takeOver(taken)).rejects.toThrow("Suspend this Cloud Computer first");
    await runCloudComputerOperator(cloud, ["suspend", id, "Its browser is on its way"]);
    // The source can attest to the owner. No browser opens and no Home sees it yet.
    const { key } = (await takeOver(taken.toUpperCase())) as { key: string };
    expect(await takeOver(taken)).toEqual({ browser: taken, key, taken: false });
    for (const wrong of [
      undefined,
      { accountId: `acct_${randomUUID()}`, deploymentId },
      { accountId: account.id, deploymentId: `dep_${randomUUID()}` },
    ]) {
      source.mockResolvedValueOnce(wrong).mockResolvedValueOnce(wrong);
      await expect(takeOver(taken)).rejects.toThrow("no matching owner");
      await expect(takeOver(taken, key)).rejects.toThrow("no matching owner");
      expect(await rows()).toEqual([{ browser: browserId, state: "first" }]);
    }
    const mistyped = (key[0] === "0" ? "1" : "0") + key.slice(1);
    await expect(takeOver(taken, mistyped)).rejects.toThrow("not the key the first step answered");
    expect(await rows()).toEqual([{ browser: browserId, state: "first" }]);
    expect(await service.placement(deploymentId)).toEqual({ browserId });

    const orders = () =>
      db
        .selectFrom("cloudComputerBrowsers")
        .select("operationNumber")
        .where("computerId", "=", id)
        .execute();
    const counted = await orders();
    expect(Number(counted[0]!.operationNumber)).toBeGreaterThan(0);
    const answer = { browser: taken, key, taken: true };
    expect(await takeOver(taken, key)).toEqual(answer);
    expect(await orders()).toEqual(counted);
    source.mockResolvedValueOnce(undefined);
    await expect(takeOver(taken, key)).rejects.toThrow("no matching owner");
    expect(await takeOver(taken, key)).toEqual(answer);
    await expect(takeOver(taken, mistyped)).rejects.toThrow("already knows that browser");
    const { allocation } = await db
      .selectFrom("cloudComputerBrowsers")
      .select("allocation")
      .where("browser", "=", taken)
      .executeTakeFirstOrThrow();
    expect(allocationKey(allocation)).toBe(key);
    expect(await rows()).toEqual([{ browser: taken, state: "open" }]);
    expect(await service.placement(deploymentId)).toEqual({ browserId: taken });
    expect(await open()).toEqual({ closed: true });
    expect(writes()).toEqual([]);
    await runCloudComputerOperator(cloud, ["unsuspend", id]);

    expect(await open()).toEqual({ signedOut: true });
    const again = { ...input, grantId: null, deviceSessionId: randomUUID() };
    expect(await service.open(deploymentId, again)).toHaveProperty("url");
    expect(await service.open(deploymentId, null)).toHaveProperty("url");
    const paths = writes().map((call) => call.path);
    expect(paths).toContain("/open");
    expect(paths).not.toContain("/first");
    expect(JSON.stringify(writes())).not.toContain(browserId);
  });
  it("compares the listed owner with the browser and its computer", async () => {
    const { id, account } = await prepare();
    await listBrowserOwner(await f.createAccount());
    source.mockResolvedValue({ accountId: account.id, deploymentId });
    await runCloudComputerOperator(cloud, ["suspend", id, "Its browser is on its way"]);
    await expect(service.takeOver(id, randomUUID())).rejects.toThrow("no matching owner");
  });

  it("gives a running computer such a browser only while nothing leads out of it", async () => {
    const { id, input, browserId, account } = await prepare(false);
    await listBrowserOwner(account);
    // Free ones of other tests: the first opening would take one of them.
    await db
      .updateTable("cloudComputerEgressEndpoints")
      .set({ retired: true, needsRotation: true })
      .where("computerId", "is", null)
      .execute();
    const { workspaces, ...options } = f.cloudOptions;
    const { deviceExit: _devices, ...provider } = workspaces!;
    const store = new CloudComputerStore(db, { ...options, workspaces: provider });
    const taken = randomUUID();
    const run = (...args: string[]) => runCloudComputerOperator(store, args);
    const takeOver = (...args: string[]) => run("browser-take-over", id, taken, ...args);
    const why = "Suspend this Cloud Computer first, or give it an exit only after the last step";
    const rows = () =>
      db
        .selectFrom("cloudComputerBrowsers")
        .select(["browser", "state", "startAttempted"])
        .where("computerId", "=", id)
        .execute();
    const untouched = [{ browser: browserId, state: "first", startAttempted: false }];
    // Where a person may choose a device of theirs as the way out, one could open meanwhile.
    await expect(runCloudComputerOperator(cloud, ["browser-take-over", id, taken])).rejects.toThrow(
      why,
    );
    const { key } = (await takeOver()) as { key: string };
    // The Home asks, and the place stays free.
    expect(await store.browsers.open(deploymentId, input)).toEqual({
      waiting: "exit not configured",
    });
    expect(await rows()).toEqual(untouched);

    // An exit that comes between the two steps, free or its own: refused, and nothing half done.
    const exit = await addExit();
    for (const assign of [false, true]) {
      if (assign) await run("egress-assign", id, exit);
      await expect(takeOver(key)).rejects.toThrow(why);
      expect(await rows()).toEqual(untouched);
    }
    await db
      .updateTable("cloudComputerEgressEndpoints")
      .set({ computerId: null, retired: true, needsRotation: true })
      .where("id", "=", exit)
      .execute();
    controller.mockClear();
    const answer = { browser: taken, key, taken: true };
    expect(await takeOver(key)).toEqual(answer);
    expect(await rows()).toEqual([{ browser: taken, state: "open", startAttempted: true }]);
    const { state } = await db
      .selectFrom("cloudComputers")
      .select("state")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(state).toBe("active");

    // The exit comes last. Then it opens as what it is, and the step repeated answers the same.
    await run("egress-assign", id, await addExit());
    expect(await takeOver(key)).toEqual(answer);
    expect(await store.browsers.open(deploymentId, input)).toHaveProperty("url");
    const paths = writes().map((call) => call.path);
    expect(paths).toContain("/open");
    expect(paths).not.toContain("/first");
  });
  it("tells the browser service's own digest of an allocation", () => {
    // From `digestOf` there: of the JSON string, its quotes included.
    expect(allocationKey("11111111-2222-4333-8444-555555555555")).toBe(
      "08f32d1b36fc0d72d81748e1f346dd8d",
    );
  });
  it("takes no browser over a used one, nor one this Account knows", async () => {
    // Neither step of it: not when it asks for a key, nor when the disk is there.
    const refused = async (computer: string, browser: string, why: string) => {
      const run = (...args: string[]) => runCloudComputerOperator(cloud, args);
      await run("suspend", computer, "Its browser is on its way");
      for (const step of [[], ["0".repeat(32)]])
        await expect(run("browser-take-over", computer, browser, ...step)).rejects.toThrow(why);
      await run("unsuspend", computer);
    };
    const rows = () =>
      db.selectFrom("cloudComputerBrowsers").selectAll().orderBy("browser").execute();
    const inUse = "This computer's own browser is in use";
    const known = "This Account already knows that browser";

    const used = await prepare();
    // Asked for once, although nobody heard whether it was made.
    controller.mockRejectedValueOnce(new Error("lost"));
    await used.open();
    const attempted = await rows();
    expect(attempted.find((row) => row.browser === used.browserId)).toMatchObject({
      state: "first",
      startAttempted: true,
    });
    await refused(used.id, randomUUID(), inUse);
    // The suspension signed that app out; another one opens it now.
    const next = { ...used.input, deviceSessionId: randomUUID() };
    expect(await service.open(deploymentId, next)).toHaveProperty("url");
    await refused(used.id, randomUUID(), inUse);

    const { id } = await f.buy();
    await refused(id, randomUUID(), "no browser yet");
    const second = ("dep_" + randomUUID()) as typeof deploymentId;
    await place(id, second);
    const { browserId } = (await service.placement(second))!;
    const before = await rows();
    // Another computer's, its own, and one that belonged to a computer before.
    await refused(id, used.browserId, known);
    await refused(id, browserId, known);
    await place(used.id, ("dep_" + randomUUID()) as typeof deploymentId);
    await refused(id, used.browserId, known);
    expect((await rows()).find((row) => row.browser === browserId)).toEqual(
      before.find((row) => row.browser === browserId),
    );

    // A computer of the person's that it goes out through is an answer the person gave.
    await service.exit(second, {
      type: "device",
      browserId,
      deviceId: "dev_" + randomUUID(),
      publicKey: Buffer.alloc(32, 1).toString("base64"),
      expectedRevision: 0,
    });
    await refused(id, randomUUID(), inUse);

    await db
      .updateTable("cloudComputers")
      .set({ deletionRequestedAt: f.now })
      .where("id", "=", id)
      .execute();
    await expect(
      runCloudComputerOperator(cloud, ["browser-take-over", id, randomUUID()]),
    ).rejects.toThrow("not found");
  });
  it("needs no browser service to delete a computer whose browser was never started", async () => {
    const without = new CloudComputerStore(db, withoutBrowsers);
    const { id } = await prepare(false);
    // Nothing runs browsers yet: the Home is told it has none, and asks again.
    expect(await without.browsers.placement(deploymentId)).toBeNull();
    controller.mockClear();
    await db
      .updateTable("cloudComputers")
      .set({
        state: "deleted",
        phase: "deleting",
        deletionRequestedAt: f.now,
        vmDestroyedAt: f.now,
      })
      .where("id", "=", id)
      .execute();
    await without.reconcileBackupErasure(vi.fn());
    const row = await db
      .selectFrom("cloudComputers")
      .select("tombstonedAt")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.tombstonedAt).not.toBeNull();
    expect(controller).not.toHaveBeenCalled();
  });
  it("goes out through the person's own computer without any registered exit, only for the authenticated deployment, and fails closed after removal", async () => {
    const { browserId, open } = await prepare(false);
    const deviceId = "dev_" + randomUUID();
    const publicKey = Buffer.alloc(32, 1).toString("base64");
    const enroll = { type: "device", browserId, deviceId, publicKey, expectedRevision: 0 } as const;
    const act = (request: unknown) => service.exit(deploymentId, request);
    // No exit is registered at all: the person can still choose a computer of their own.
    expect(await cloud.fleetEgress.list()).toEqual([]);
    expect(await open()).toEqual({ waiting: "exit not configured" });
    expect(await act({ type: "exit/read", browserId })).toMatchObject({ mutable: true });
    controller.mockClear();
    await expect(service.exit("other", enroll)).rejects.toThrow();
    expect(controller).not.toHaveBeenCalled();
    await act(enroll);
    await act(enroll);
    const fleet = bodyOf("/device", controller.mock.calls[0]?.[0]).device;
    expect(fleet).toBeTruthy();
    expect(fleet).not.toBe(deviceId);
    const change = {
      type: "exit/set",
      browserId,
      expectedVersion: 0,
      setting: { kind: "device", deviceId, revision: 1 },
    };
    await expect(act({ ...change, expectedVersion: 2 })).rejects.toThrow();
    await act(change);
    await act(change);
    await act({ type: "device/beat", browserId, deviceId, revision: 1, up: false });
    await expect(service.open(deploymentId, null)).resolves.toHaveProperty("url");
    const calls = writes();
    expect(calls.map((c) => c.path)).toEqual([
      "/device",
      "/device/beat",
      "/exit",
      "/first",
      "/agent",
    ]);
    expect(bodyOf("/exit", calls[2]).exit).toEqual({ kind: "device", deviceId: fleet });
    expect(calls[2]?.body).not.toHaveProperty("applyNow");
    expect(bodyOf("/exit", calls[2]).ifVersion).toBe(0);
    expect(await act({ type: "exit/read", browserId })).toMatchObject({
      appliedVersion: null,
      health: "waiting",
    });
    expect(calls.every((c) => !("login" in c.body))).toBe(true);
    await expect(
      act({ ...change, expectedVersion: 1, setting: { kind: "proxy", source: "managed" } }),
    ).rejects.toThrow();
    await act({ type: "device/remove", browserId, deviceId, expectedRevision: 1 });
    await expect(open()).resolves.toHaveProperty("waiting");
    await expect(act(enroll)).rejects.toThrow();
    expect(JSON.stringify(await act({ type: "exit/read", browserId }))).not.toContain(publicKey);
  });
  it("replays a lost device registration under the same fleet id and never reports it as removed", async () => {
    const { browserId } = await prepare(false);
    const deviceId = "dev_" + randomUUID();
    const request = {
      type: "device",
      browserId,
      deviceId,
      publicKey: Buffer.alloc(32, 2).toString("base64"),
      expectedRevision: 0,
    };
    controller.mockRejectedValueOnce(new Error("reply lost"));
    await expect(service.exit(deploymentId, request)).rejects.toThrow();
    expect(await service.exit(deploymentId, { type: "exit/read", browserId })).toMatchObject({
      devices: [{ deviceId, revision: 1, enabled: false, enrolling: true }],
    });
    await service.drain();
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toEqual(writes()[0]);
    expect(await service.exit(deploymentId, { type: "exit/read", browserId })).toMatchObject({
      devices: [{ deviceId, revision: 1, enabled: true }],
    });
  });
  it("fences an offline removal that overtakes enrolment", async () => {
    const { browserId } = await prepare(false);
    const deviceId = "dev_" + randomUUID();
    const remove = { type: "device/remove", deviceId, browserId, expectedRevision: 1 };
    await service.exit(deploymentId, remove);
    await service.exit(deploymentId, remove);
    await expect(
      service.exit(deploymentId, {
        type: "device",
        deviceId,
        browserId,
        expectedRevision: 0,
        publicKey: Buffer.alloc(32, 1).toString("base64"),
      }),
    ).rejects.toThrow();
    expect(writes()).toEqual([]);
  });
  it("a lost first reply cannot make the running guest mutable", async () => {
    const { open, browserId } = await prepare();
    controller.mockImplementationOnce(acceptExit).mockRejectedValueOnce(new Error("reply lost"));
    expect(await open()).toHaveProperty("waiting");
    expect(await service.exit(deploymentId, { type: "exit/read", browserId })).toMatchObject({
      mutable: false,
      acknowledgedVersion: 0,
    });
  });
  const acceptExit = async (call: ControllerRequest) => ({
    exit: bodyOf("/exit", call).exit,
    applies: "next-start",
    version: 1,
  });
  const paths = () => writes().map((call) => call.path);
  it("reports growing only while an opening has a machine on its way", async () => {
    const { open } = await prepare();
    const growing = { waiting: "opening", reason: "growing" };
    controller.mockImplementationOnce(acceptExit).mockResolvedValueOnce(growing);
    expect(await open()).toEqual({ waiting: "growing" });
    expect(await open()).toHaveProperty("url");
    controller.mockResolvedValueOnce(growing);
    expect(await open()).toEqual({ waiting: "growing" });
    expect(paths()).toEqual(["/exit", "/first", "/first", "/open"]);
    for (const [reply, waiting] of [
      [{ waiting: "opening" }, "opening"],
      [{ waiting: "opening", reason: "host" }, "opening"],
      [{ waiting: "opening", reason: "full" }, "full"],
      [{ waiting: "opening", reason: "kept" }, "full"],
      [{ waiting: "no exit: offline", reason: "growing" }, "exit not configured"],
    ] as const) {
      controller.mockResolvedValueOnce(reply);
      expect(await open()).toEqual({ waiting });
    }
  });
  it("writes the exit once across three waiting first opens and a successful fourth", async () => {
    const { open, browserId } = await prepare();
    controller.mockImplementationOnce(acceptExit);
    for (let attempt = 0; attempt < 3; attempt++) {
      controller.mockResolvedValueOnce({ waiting: "opening" });
      expect(await open()).toEqual({ waiting: "opening" });
      expect(await service.exit(deploymentId, { type: "exit/read", browserId })).toMatchObject({
        acknowledgedVersion: 0,
        mutable: false,
      });
    }
    await expect(open()).resolves.toHaveProperty("url");
    expect(paths()).toEqual(["/exit", "/first", "/first", "/first", "/first"]);
    const starts = writes()
      .slice(1)
      .map((call) => bodyOf("/first", call));
    for (const start of starts) {
      expect(start).toEqual({ ...starts[0], order: String(starts.indexOf(start) + 1) });
      expect(start.login).toMatchObject({ username: "example", password: "dummy" });
    }
  });
  it.each(exitRecords)(
    "opens a browser that brings its exit record from another Account (waiting: $waiting)",
    async (record) => {
      const { open } = await prepare();
      controller.mockClear();
      controller.mockResolvedValueOnce({ exitVersionChanged: true }).mockResolvedValueOnce(record);
      expect(await open()).toEqual({ waiting: "opening" });
      expect(await open()).toHaveProperty("url");
      const [first, , second] = controller.mock.calls.map(([call]) => call);
      expect(bodyOf("/exit", first).ifVersion).toBe(0);
      expect(bodyOf("/exit", second).ifVersion).toBe(record.version);
    },
  );
  it("keeps local version zero distinct from fleet version one and refreshes only on a version conflict", async () => {
    const { open, browserId } = await prepare();
    const binding = () =>
      db
        .selectFrom("cloudComputerBrowsers")
        .where("browser", "=", browserId)
        .select(["exitVersion", "appliedVersion", "fleetAcknowledgedVersion"])
        .executeTakeFirstOrThrow();
    controller.mockImplementationOnce(async (call) => ({
      exit: bodyOf("/exit", call).exit,
      version: 1,
      applies: "next-start",
    }));
    expect(await open()).toHaveProperty("url");
    expect(await binding()).toEqual({
      exitVersion: 0,
      appliedVersion: 0,
      fleetAcknowledgedVersion: 1,
    });
    expect(bodyOf("/exit", controller.mock.calls[0]?.[0]).ifVersion).toBe(0);
    await db
      .updateTable("cloudComputerBrowsers")
      .set({ exitVersion: 1 })
      .where("browser", "=", browserId)
      .execute();
    controller.mockClear();
    controller.mockRejectedValueOnce(new Error("lost"));
    expect(await open()).toEqual({ waiting: "opening" });
    expect(paths()).toEqual(["/exit"]);
    expect(bodyOf("/exit", controller.mock.calls[0]?.[0]).ifVersion).toBe(1);
    controller
      .mockResolvedValueOnce({ exitVersionChanged: true })
      .mockResolvedValueOnce({ ...exitRecords[0], version: 6 });
    expect(await open()).toEqual({ waiting: "opening" });
    expect(controller.mock.calls.map(([call]) => call.path)).toEqual([
      "/exit",
      "/exit",
      "/exit/read",
    ]);
    expect(await binding()).toEqual({
      exitVersion: 1,
      appliedVersion: 0,
      fleetAcknowledgedVersion: 6,
    });
    controller.mockImplementationOnce(async (call) => ({
      exit: bodyOf("/exit", call).exit,
      version: 7,
      applies: "next-start",
    }));
    expect(await open()).toHaveProperty("url");
    expect(bodyOf("/exit", controller.mock.calls[3]?.[0]).ifVersion).toBe(6);
    expect(await binding()).toEqual({
      exitVersion: 1,
      appliedVersion: 1,
      fleetAcknowledgedVersion: 7,
    });
  });
  it("leaves the browser lock available to a writer of its exit while a late ticket waits for that exit", async () => {
    const { open, id, browserId } = await prepare();
    const release = Promise.withResolvers<void>();
    controller.mockImplementationOnce(acceptExit).mockImplementationOnce(async () => {
      await release.promise;
      return { url: "https://r.h.browsers.example/source/slot-1/?door=discard" };
    });
    const pending = open();
    try {
      await vi.waitFor(() => expect(paths()).toEqual(["/exit", "/first"]));
      await f.other.transaction().execute(async (tx) => {
        await tx
          .updateTable("cloudComputerEgressEndpoints")
          .set({ needsRotation: true })
          .where("computerId", "=", id)
          .execute();
        release.resolve();
        // Observe the endpoint wait, not a sleep. In the old order the waiting
        // publisher already owned the identity and this NOWAIT probe failed.
        await vi.waitFor(
          async () => {
            const wait = await sql<{ blocked: boolean }>`select exists(select from pg_stat_activity
            where datname=current_database() and pg_backend_pid()=any(pg_blocking_pids(pid))) as blocked`.execute(
              tx,
            );
            expect(wait.rows[0]?.blocked).toBe(true);
          },
          { interval: 5, timeout: 200 },
        );
        await tx
          .selectFrom("cloudComputerBrowsers")
          .select("browser")
          .where("browser", "=", browserId)
          .forNoKeyUpdate()
          .noWait()
          .executeTakeFirstOrThrow();
      });
    } finally {
      release.resolve();
    }
    expect(await pending).toEqual({ waiting: "exit not configured" });
  });

  it.each(["exit", "country", "selection", "fleet acknowledgement"] as const)(
    "drops a late first if %s changes",
    async (change) => {
      const { open, browserId, id } = await prepare();
      const blocked = Promise.withResolvers<void>();
      controller.mockImplementationOnce(acceptExit).mockImplementationOnce(async () => {
        await blocked.promise;
        return { url: "https://r.h.browsers.example/source/slot-1/?door=lost" };
      });
      const pending = open();
      try {
        await vi.waitFor(() => expect(paths()).toEqual(["/exit", "/first"]));
        if (change === "selection" || change === "fleet acknowledgement")
          await db
            .updateTable("cloudComputerBrowsers")
            .where("browser", "=", browserId)
            .set(change === "selection" ? { exitVersion: 1 } : { fleetAcknowledgedVersion: 8 })
            .execute();
        else
          await db
            .updateTable("cloudComputerEgressEndpoints")
            .where("computerId", "=", id)
            .set(change === "exit" ? { needsRotation: true } : { country: "CA" })
            .execute();
      } finally {
        blocked.resolve();
      }
      expect(await pending).toEqual({
        waiting: change === "exit" ? "exit not configured" : "opening",
      });
      const row = await db
        .selectFrom("cloudComputerBrowsers")
        .where("browser", "=", browserId)
        .select(["state", "claimId"])
        .executeTakeFirstOrThrow();
      expect(row).toEqual({ state: "first", claimId: null });
    },
  );
  it("a grant expiring during first queues a numbered stop even after a lost reply", async () => {
    const { open, input } = await prepare();
    const blocked = Promise.withResolvers<void>();
    controller.mockImplementationOnce(acceptExit).mockImplementationOnce(async () => {
      await blocked.promise;
      return { url: "https://r.h.browsers.example/source/slot-1/?door=discard" };
    });
    const pending = open();
    try {
      await vi.waitFor(() => expect(paths()).toEqual(["/exit", "/first"]));
      f.now = new Date(Date.parse(input.expiresAt) + 100);
      await service.drain();
      expect(paths()).toEqual(["/exit", "/first"]);
    } finally {
      blocked.resolve();
    }
    expect(await pending).toEqual({ signedOut: true });
    await service.drain();
    const first = bodyOf("/first", controller.mock.calls[1]?.[0]);
    expect(controller.mock.calls[2]![0]).toMatchObject({
      path: "/end",
      body: { who: first.who, order: "2" },
    });
  });

  it("applies a new exit version once during a wait even if the proxy is unchanged", async () => {
    const { open, browserId } = await prepare();
    controller.mockImplementationOnce(acceptExit).mockResolvedValueOnce({ waiting: "opening" });
    expect(await open()).toEqual({ waiting: "opening" });
    // Model a committed setting change. Guest starts still fence interactive
    // device changes, so the test advances the stored intent directly.
    await db
      .updateTable("cloudComputerBrowsers")
      .where("browser", "=", browserId)
      .set({ exitVersion: 1 })
      .execute();
    controller.mockImplementationOnce(acceptExit).mockResolvedValueOnce({ waiting: "opening" });
    expect(await open()).toEqual({ waiting: "opening" });
    expect(await service.exit(deploymentId, { type: "exit/read", browserId })).toMatchObject({
      version: 1,
      acknowledgedVersion: 1,
    });
    await expect(open()).resolves.toHaveProperty("url");
    expect(paths()).toEqual(["/exit", "/first", "/exit", "/first", "/first"]);
  });
  it("retries a lost or mismatched exit acknowledgement before starting", async () => {
    const { open, browserId } = await prepare();
    const other = { exit: { kind: "proxy", endpointId: "other", country: "US" }, version: 1 };
    for (const lost of [true, false]) {
      if (lost) controller.mockRejectedValueOnce(new Error("lost"));
      else controller.mockResolvedValueOnce(other);
      expect(await open()).toHaveProperty("waiting");
      expect(await service.exit(deploymentId, { type: "exit/read", browserId })).toMatchObject({
        acknowledgedVersion: null,
      });
    }
    await expect(open()).resolves.toHaveProperty("url");
    expect(paths()).toEqual(["/exit", "/exit", "/exit", "/first"]);
  });
  it("keeps the first allocation across a lost reply, refreshes login and serializes two windows", async () => {
    const { open, browserId } = await prepare();
    controller.mockImplementationOnce(acceptExit).mockRejectedValueOnce(new Error("private"));
    expect(await open()).toEqual({ waiting: "opening" });
    await expect(open()).resolves.toHaveProperty("url");
    const calls = controller.mock.calls.map(([call]) => call);
    const first = calls.filter((c) => c.path === "/first");
    expect(first).toHaveLength(2);
    expect(first[0]).toEqual({ ...first[1], body: { ...first[1]!.body, order: "1" } });
    expect(first[1]!.body.order).toBe("2");
    expect(first[0]!.body.browser).toBe(browserId);
    expect(first[0]!.body.allocation).not.toBe(browserId);
    expect(first[0]!.body.login).toMatchObject({ username: "example", password: "dummy" });
    let active = 0;
    const urls = [1, 2].map((i) => ({
      url: "https://r.h.browsers.example/source/slot-1/?door=" + i,
    }));
    for (const answer of urls)
      controller.mockImplementationOnce(async (call) => {
        expect(call.path).toBe("/open");
        expect(bodyOf("/open", call).login).toEqual(first[0]!.body.login);
        expect(++active).toBe(1);
        await Promise.resolve();
        active--;
        return answer;
      });
    expect(await Promise.all([open(), open()])).toEqual(expect.arrayContaining(urls));
  });
  it("never creates or wakes on watch and never falls back on a missing exit", async () => {
    const { open, input } = await prepare(false);
    expect(await service.open(deploymentId, { ...input, watch: true, tab: "t1" })).toEqual({
      asleep: true,
    });
    expect(await open()).toEqual({ waiting: "exit not configured" });
    expect(controller).not.toHaveBeenCalled();
    await addExit();
    // A watch does not take an exit either: only an ordinary open does.
    await service.open(deploymentId, { ...input, watch: true, tab: "t1" });
    expect((await cloud.fleetEgress.list())[0]?.computerId).toBeNull();
    await open();
    controller.mockResolvedValueOnce({ asleep: true });
    expect(await service.open(deploymentId, { ...input, watch: true, tab: "t1" })).toEqual({
      asleep: true,
    });
    expect(controller).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: "/open",
        body: expect.objectContaining({ tab: "t1", watch: true, order: "2" }),
      }),
      expect.any(AbortSignal),
    );
  });
  it("provisions an agent without a viewer before separately claiming its first ticket", async () => {
    const { open } = await prepare();
    expect(await service.open(deploymentId, null)).toHaveProperty(
      "url",
      expect.stringMatching(/^wss:/),
    );
    const calls = controller.mock.calls.map(([call]) => call);
    expect(calls.map((c) => c.path)).toEqual(["/exit", "/first", "/agent"]);
    expect(calls[1]?.body).toMatchObject({ agentWho: "agent", order: "1" });
    expect(calls[1]?.body).not.toHaveProperty("who");
    expect(bodyOf("/agent", calls[2]).order).toBe("2");
    expect(bodyOf("/agent", calls[2]).login).toEqual(bodyOf("/first", calls[1]).login);
    await service.end(deploymentId, null);
    await service.drain();
    expect(bodyOf("/end", controller.mock.calls.at(-1)?.[0]).who).toBe("agent");
    expect(await open()).toHaveProperty("url");
  });
  it.each(["payment_failed", "past_due", "unpaid", "inactive", "canceled", "active"] as const)(
    "keeps the disk and ends both kinds of sign-in while suspended with billing %s",
    async (billingStatus) => {
      const { id, browserId, open } = await prepare();
      await open();
      await service.open(deploymentId, null);
      controller.mockClear();
      await db
        .updateTable("cloudComputers")
        .set({ state: "suspended", billingStatus, ownerSuspended: billingStatus === "active" })
        .where("id", "=", id)
        .execute();
      expect(await open()).toEqual({ closed: true });
      expect(await service.open(deploymentId, null)).toEqual({ closed: true });
      expect(await service.placement(deploymentId)).toEqual({ browserId });
      await drainAfterWrite();
      const requests = controller.mock.calls.map(([call]) => call);
      expect(requests.map((c) => c.path)).toEqual(["/end", "/end"]);
      expect(requests.map((c) => bodyOf("/end", c).who)).toContain("agent");
      await db
        .updateTable("cloudComputers")
        .set({ state: "active", billingStatus: "active", ownerSuspended: false })
        .where("id", "=", id)
        .execute();
      expect(await open()).toHaveProperty("url");
      expect(await service.open(deploymentId, null)).toHaveProperty("url");
      expect(controller.mock.calls.slice(-2).map(([c]) => c.path)).toEqual(["/open", "/agent"]);
    },
  );
  it("persists close after a deletion during an interrupted first", async () => {
    const { id, open, browserId } = await prepare();
    const started = Promise.withResolvers<void>(),
      answer = Promise.withResolvers<unknown>();
    controller.mockImplementationOnce(acceptExit).mockImplementationOnce(() => {
      started.resolve();
      return answer.promise;
    });
    const reply = open();
    await started.promise;
    const duringStart = await service.exit(deploymentId, { type: "exit/read", browserId });
    await db
      .updateTable("cloudComputers")
      .set({ deletionRequestedAt: f.now })
      .where("id", "=", id)
      .execute();
    answer.resolve({ url: "https://r.h.browsers.example/source/slot-1/?door=late" });
    expect(await reply).toEqual({ signedOut: true });
    expect(duringStart).toMatchObject({ acknowledgedVersion: 0, mutable: false });
    await drainAfterWrite();
    const { browser, allocation } = bodyOf("/first", controller.mock.calls[1]?.[0]);
    expect(controller).toHaveBeenLastCalledWith(
      { path: "/close", body: { browser, allocation } },
      expect.any(AbortSignal),
    );
  });
  it.each([
    "device",
    "grant",
    "everywhere",
    "everywhere with the website still open",
    "everywhere while a new window joins",
    "account deletion",
    "expired session cleanup",
  ])("ends only the intended cloud sessions on %s sign-out", async (end) => {
    const { account, session, input, open } = await prepare();
    const store = new ControlPlaneStore(db, f.publicOrigin, { portalOrigin: f.portalOrigin });
    await store.ensureOfficialNativeClients({ clients: opensteerAccountNativeOAuthClients });
    const legacy = end === "device" || end === "expired session cleanup";
    const nativeGrant = {
      clientId: opensteerDesktopOAuthClientId,
      authorizationCodeId: legacy
        ? legacyGrantName(opensteerDesktopOAuthClientId, session.id)
        : randomUUID(),
    };
    const credential = {
      ...nativeGrant,
      authorizationCodeId: legacy ? null : nativeGrant.authorizationCodeId,
      id: randomUUID(),
      token: randomUUID(),
      userId: account.id,
      sessionId: session.id,
      referenceId: null,
      scopes: JSON.stringify(["deployments:read"]),
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 600_000),
      authTime: new Date(),
    };
    await db.insertInto("oauthRefreshToken").values(credential).execute();
    const app = async (sessionId: string | null) => {
      const binding = { ...input, grantId: "ahs_" + randomUUID(), deviceSessionId: randomUUID() };
      await recordBrowserGrant(db, account.id, deploymentId, binding.grantId, {
        kind: "bearer",
        sessionId,
        nativeGrant,
      });
      expect(await service.open(deploymentId, binding)).toHaveProperty("url");
      return binding;
    };
    expect(await open()).toHaveProperty("url");
    const first = await app(session.id);
    controller.mockClear();
    const ends = () => controller.mock.calls.filter(([call]) => call.path === "/end");
    if (end === "everywhere while a new window joins") {
      // Pause sign-out at the refresh token. Its earlier scan must already
      // fence a window for which no sign-in row exists yet.
      const joining = { ...input, deviceSessionId: randomUUID() };
      const revoke = Promise.withResolvers<void>();
      const join = Promise.withResolvers<void>();
      const logout = revoke.promise.then(() => store.revokeAccountSessions(account.id));
      const pending = join.promise.then(() => service.open(deploymentId, joining));
      try {
        await db.transaction().execute(async (tx) => {
          await tx
            .selectFrom("oauthRefreshToken")
            .select("id")
            .where("id", "=", credential.id)
            .forNoKeyUpdate()
            .executeTakeFirstOrThrow();
          revoke.resolve();
          const waiting = async (depth: number) => {
            await sql`select pg_stat_clear_snapshot()`.execute(tx);
            const { rows } = await sql<{ blocked: boolean }>`
                with revoking as (
                  select pid from pg_stat_activity where datname=current_database()
                    and pg_backend_pid()=any(pg_blocking_pids(pid))
                )
                select case when ${depth}::int=1 then exists(select from revoking)
                  else exists(select from pg_stat_activity p join revoking r
                    on r.pid=any(pg_blocking_pids(p.pid))
                    where p.datname=current_database() and p.query like '%cloud_computers%')
                end as blocked`.execute(tx);
            expect(rows[0]?.blocked).toBe(true);
          };
          await vi.waitFor(() => waiting(1), { interval: 10, timeout: 2000 });
          join.resolve();
          await vi.waitFor(() => waiting(2), { interval: 5, timeout: 200 });
        });
      } finally {
        revoke.resolve();
        join.resolve();
        await Promise.allSettled([logout, pending]);
      }
      await logout;
      expect(await pending).toEqual({ signedOut: true });
      expect(controller).not.toHaveBeenCalled();
      return;
    }
    if (end === "account deletion") {
      const attempt = await store.beginAccountDeletion(account.id);
      await store.deleteAccount(account.id, attempt);
      expect(
        await db.selectFrom("users").select("id").where("id", "=", account.id).execute(),
      ).toEqual([]);
      const state = await db
        .selectFrom("cloudComputerBrowsers")
        .select("state")
        .executeTakeFirstOrThrow();
      expect(state.state).toBe("closing");
      return;
    }
    if (end === "expired session cleanup") {
      // Session expiry can delete a row outside the Account sign-out handlers.
      // One DELETE both retires a website and names an app's legacy grant.
      await db
        .updateTable("authSessions")
        .set({ expiresAt: new Date(0) })
        .where("id", "=", session.id)
        .execute();
      await db.transaction().execute(async (tx) => {
        await tx
          .deleteFrom("authSessions")
          .where("id", "=", session.id)
          .where("expiresAt", "<", new Date())
          .execute();
      });
      await drainAfterWrite();
      expect(ends()).toHaveLength(1);
      expect(await open()).toEqual({ signedOut: true });
      expect(await service.open(deploymentId, first)).toHaveProperty("url");
      return;
    }
    if (end === "everywhere with the website still open") {
      await store.revokeAccountSessions(account.id);
      await drainAfterWrite();
      expect(ends()).toHaveLength(2);
      expect(await open()).toEqual({ signedOut: true });
      expect(await service.open(deploymentId, first)).toEqual({ signedOut: true });
      return;
    }
    await store.revokeAccountSession(account.id, session.id);
    await drainAfterWrite();
    expect(ends()).toHaveLength(1);
    expect(await open()).toEqual({ signedOut: true });
    expect(await service.open(deploymentId, first)).toHaveProperty("url");
    const second = await app(null);
    controller.mockClear();
    if (end === "device") await service.end(deploymentId, second.deviceSessionId);
    if (end === "grant") {
      // Another grant for the same account and client must not keep this one alive.
      await db
        .insertInto("oauthRefreshToken")
        .values({
          ...credential,
          sessionId: null,
          id: randomUUID(),
          token: randomUUID(),
          authorizationCodeId: randomUUID(),
        })
        .execute();
      await db
        .updateTable("oauthRefreshToken")
        .set({ revoked: new Date() })
        .where("id", "=", credential.id)
        .execute();
    }
    if (end === "everywhere") await store.revokeAccountSessions(account.id);
    await drainAfterWrite();
    expect(ends()).toHaveLength(end === "device" ? 1 : 2);
    expect(await service.open(deploymentId, second)).toEqual({ signedOut: true });
    const other = await service.open(deploymentId, first);
    if (end === "device") expect(other).toHaveProperty("url");
    else expect(other).toEqual({ signedOut: true });
  });

  it("leaves an app its Home vouches for alone when only the website signs out", async () => {
    const { input, session, open } = await prepare();
    await open();
    const app = { ...input, grantId: null, deviceSessionId: randomUUID() };
    expect(await service.open(deploymentId, app)).toHaveProperty("url");
    controller.mockClear();
    await db.deleteFrom("authSessions").where("id", "=", session.id).execute();
    await drainAfterWrite();
    expect(controller.mock.calls.filter(([c]) => c.path === "/end")).toHaveLength(1);
    expect(await open()).toEqual({ signedOut: true });
    expect(await service.open(deploymentId, app)).toHaveProperty("url");
  });
  it.each(["with the website still open", "with no website session left"])(
    "signs every app out of the browser on a sign-out everywhere, %s",
    async (website) => {
      const { account, session, input, open } = await prepare();
      const store = new ControlPlaneStore(db, f.publicOrigin, { portalOrigin: f.portalOrigin });
      await open();
      // Signed in at their Home before it moved here, so without a grant.
      const app = () => ({ ...input, grantId: null, deviceSessionId: randomUUID() });
      const [used, neverUsed] = [app(), app()];
      expect(await service.open(deploymentId, used)).toHaveProperty("url");
      await service.open(deploymentId, null);
      if (website === "with no website session left") {
        await store.revokeAccountSession(account.id, session.id);
        await drainAfterWrite();
      }
      controller.mockClear();
      await store.revokeAccountSessions(account.id);
      await drainAfterWrite();
      const ended = controller.mock.calls
        .filter(([c]) => c.path === "/end")
        .map(([c]) => bodyOf("/end", c).who);
      expect(ended).toHaveLength(website === "with the website still open" ? 2 : 1);
      expect(ended).not.toContain("agent");
      // Its Home still vouches for each of them. That is not enough any more.
      for (const asked of [used, neverUsed, used])
        expect(await service.open(deploymentId, asked)).toEqual({ signedOut: true });
      // Signed in anew, at a Home that has no grant to give.
      const again = { ...app(), signedInAt: new Date(Date.now() + 60_000).toISOString() };
      expect(await service.open(deploymentId, again)).toHaveProperty("url");
    },
  );
  it("deletes the account of a person who had signed out everywhere", async () => {
    const { account, open } = await prepare();
    const store = new ControlPlaneStore(db, f.publicOrigin, { portalOrigin: f.portalOrigin });
    await open();
    await store.revokeAccountSessions(account.id);
    const signOuts = () =>
      db
        .selectFrom("accountSignOuts")
        .select("accountId")
        .where("accountId", "=", account.id)
        .execute();
    expect(await signOuts()).toHaveLength(1);
    await store.deleteAccount(account.id, await store.beginAccountDeletion(account.id));
    expect(await signOuts()).toEqual([]);
  });
  const lockWaits = async (tx: Transaction<ControlPlaneDatabaseSchema>) => {
    await sql`select pg_stat_clear_snapshot()`.execute(tx);
    const { rows } = await sql<{ waiting: string }>`select count(*) as waiting
      from pg_stat_activity where datname=current_database() and wait_event_type='Lock'`.execute(
      tx,
    );
    return Number(rows[0]!.waiting);
  };
  /** Starts each in turn while a sign-in is held, once the one before waits or is done. */
  async function crossing(hold: string, first: () => Promise<unknown>, second: typeof first) {
    // Started outside the transaction that holds the row, as any other request is.
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
    let done = 0;
    const settled = Promise.allSettled(
      [gates[0].promise.then(first), gates[1].promise.then(second)].map((run) =>
        run.finally(() => done++),
      ),
    );
    await db.transaction().execute(async (tx) => {
      await sql`select from cloud_browser_sign_ins where who=${hold} for no key update`.execute(tx);
      const started = (count: number) =>
        vi.waitFor(async () => expect(done + (await lockWaits(tx))).toBe(count), { interval: 5 });
      gates[0].resolve();
      await started(1);
      gates[1].resolve();
      await started(2);
    });
    return settled;
  }
  it.each(["expired sign-ins", "a suspended computer", "a browser taken over"] as const)(
    "never locks a sign-out and %s against each other",
    async (kind) => {
      const { account, browserId, id, session, input } = await prepare();
      let key: string | undefined;
      if (kind === "a browser taken over") {
        await listBrowserOwner(account);
        await runCloudComputerOperator(cloud, ["suspend", id, "Its browser is on its way"]);
        ({ key } = await service.takeOver(id, randomUUID()));
      } else await service.open(deploymentId, input);
      const store = new ControlPlaneStore(f.other, f.publicOrigin, {
        portalOrigin: f.portalOrigin,
      });
      // Two windows of one website, stored in the other order than their keys.
      await db.deleteFrom("cloudBrowserSignIns").execute();
      for (const who of ["b", "a"])
        await db
          .insertInto("cloudBrowserSignIns")
          .values({
            browser: browserId,
            who,
            grantId: input.grantId,
            expiresAt: kind === "expired sign-ins" ? new Date(0) : new Date(+f.now + 60_000),
          })
          .execute();
      const other = {
        "expired sign-ins": () => service.poll(vi.fn()),
        "a suspended computer": () =>
          db
            .updateTable("cloudComputers")
            .set({ state: "suspended" })
            .where("id", "=", id)
            .execute(),
        "a browser taken over": () => service.takeOver(id, randomUUID(), key),
      };
      try {
        const settled = await crossing(
          "a",
          () => store.revokeAccountSession(account.id, session.id),
          other[kind],
        );
        expect(
          settled.map((run) => (run.status === "rejected" ? String(run.reason) : "ok")),
        ).toEqual(["ok", "ok"]);
      } finally {
        await service.shutdown();
      }
    },
  );
  it("lets two Accounts open one browser first at the same moment", async () => {
    const { id, input } = await prepare(false);
    await addExit();
    await addExit();
    const replica = f.createBillingStore().browsers;
    const people = [randomUUID(), randomUUID()].map((deviceSessionId) => ({
      ...input,
      deviceSessionId,
    }));
    // Both have joined the computer and wait for it to take its exit.
    const gate = Promise.withResolvers<void>();
    const opening = Promise.all([
      gate.promise.then(() => service.open(deploymentId, people[0]!)),
      gate.promise.then(() => replica.open(deploymentId, people[1]!)),
    ]);
    await db.transaction().execute(async (tx) => {
      await tx
        .selectFrom("cloudComputers")
        .select("id")
        .where("id", "=", id)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      gate.resolve();
      await vi.waitFor(async () => expect(await lockWaits(tx)).toBe(2), { interval: 5 });
    });
    const answers = await opening;
    for (const answer of answers)
      expect([JSON.stringify({ waiting: "opening" }), "url"]).toContain(
        "url" in (answer as object) ? "url" : JSON.stringify(answer),
      );
    expect((await cloud.fleetEgress.list()).filter((exit) => exit.computerId === id)).toHaveLength(
      1,
    );
    for (const person of people)
      expect(await service.open(deploymentId, person)).toHaveProperty("url");
  });
  it.each(["device", "account"])(
    "fences late answers at %s sign-out and ends that who",
    async (kind) => {
      const { open, input, session } = await prepare();
      await open();
      const started = Promise.withResolvers<void>(),
        late = Promise.withResolvers<unknown>();
      controller.mockImplementationOnce(() => {
        started.resolve();
        return late.promise;
      });
      const pending = open();
      await started.promise;
      if (kind === "device") await service.end(deploymentId, input.deviceSessionId);
      else await db.deleteFrom("authSessions").where("id", "=", session.id).execute();
      late.resolve({ url: "https://r.h.browsers.example/source/slot-1/?door=late" });
      expect(await pending).toEqual({ signedOut: true });
      await drainAfterWrite();
      const who = bodyOf(
        "/first",
        controller.mock.calls.find(([c]) => c.path === "/first")?.[0],
      ).who;
      expect(who).not.toBe(input.deviceSessionId);
      expect(controller.mock.calls).toContainEqual([
        { path: "/end", body: expect.objectContaining({ who, order: "3" }) },
        expect.any(AbortSignal),
      ]);
      expect(await open()).toEqual({ signedOut: true });
    },
  );
  it.each([true, false])("joins deletion facts, receipt first %s", async (receiptFirst) => {
    const { id, open } = await prepare();
    await open();
    await db
      .updateTable("cloudComputers")
      .set({
        state: "deleted",
        phase: "deleting",
        deletionRequestedAt: f.now,
      })
      .where("id", "=", id)
      .execute();
    const computer = () =>
      db.selectFrom("cloudComputers").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    const vm = async () => {
      await db
        .updateTable("cloudComputers")
        .set({ vmDestroyedAt: f.now })
        .where("id", "=", id)
        .execute();
      await cloud.reconcileBackupErasure(vi.fn());
    };
    if (!receiptFirst) await vm();
    await service.drain();
    expect((await computer()).tombstonedAt).toBeNull();
    controller.mockResolvedValueOnce({ closed: true });
    await drainAfterWrite();
    expect((await computer()).tombstonedAt).toBeNull();
    controller.mockResolvedValueOnce({ closed: true, ms: 20000 });
    await drainAfterWrite();
    if (receiptFirst) {
      expect((await computer()).tombstonedAt).toBeNull();
      await vm();
    }
    expect((await computer()).tombstonedAt).not.toBeNull();
  });
});
