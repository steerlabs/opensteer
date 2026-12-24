import { randomUUID } from "node:crypto";
import { opensteerAccountNativeOAuthClients, opensteerDesktopOAuthClientId } from "@opensteer/core";
import { sql } from "kysely";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { createControlPlaneDatabase } from "../database/database.js";
import { statementsSent } from "../database/statements.test-support.js";
import { ControlPlaneStore } from "../database/store.js";
import { recordBrowserGrant } from "./cloud-browser-grant.js";
import { issueCloudBrowser, type ControllerRequest } from "./cloud-browser.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { CloudComputerStore } from "./store.js";

integration("the pass over browsers each second", () => {
  const answer = async (call: ControllerRequest): Promise<unknown> =>
    call.path === "/end"
      ? { ended: true }
      : call.path === "/device/remove"
        ? { removed: true }
        : {};
  const controller = vi.fn(answer);
  const workspaces = {
    views: async () => new Map(),
    change: async () => {},
    browserController: controller,
    deviceExit: true as const,
  };
  const f = cloudComputerFixture({ workspaces });
  const {
    cloud,
    database: db,
    identity: { deploymentId },
  } = f;
  // A second Account process: its own connections, its own store, the same database.
  const replicaDb = createControlPlaneDatabase({
    connectionString: process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL!,
    maxConnections: 5,
  });
  const told = vi.fn(answer);
  const replica = new CloudComputerStore(replicaDb, {
    ...f.cloudOptions,
    workspaces: { ...workspaces, browserController: told },
  }).browsers;
  afterAll(() => replicaDb.destroy());
  beforeEach(() => {
    told.mockReset().mockImplementation(answer);
  });

  /** A person's browser, and an app of theirs signed in to it. */
  async function signedIn() {
    const { id, account } = await f.buy();
    const store = new ControlPlaneStore(db, f.publicOrigin, { portalOrigin: f.portalOrigin });
    await store.ensureOfficialNativeClients({ clients: opensteerAccountNativeOAuthClients });
    await db.transaction().execute(async (tx) => {
      await tx
        .updateTable("cloudComputers")
        .set({ deploymentId, bootCompletedAt: f.now, bootstrapReceiptAt: f.now })
        .where("id", "=", id)
        .execute();
      await issueCloudBrowser(tx, id, deploymentId);
    });
    const { browser } = await db
      .updateTable("cloudComputerBrowsers")
      .set({ state: "open", startAttempted: true })
      .where("computerId", "=", id)
      .returning("browser")
      .executeTakeFirstOrThrow();
    const authorizationCodeId = randomUUID();
    const nativeGrant = { clientId: opensteerDesktopOAuthClientId, authorizationCodeId };
    await db
      .insertInto("oauthRefreshToken")
      .values({
        ...nativeGrant,
        id: randomUUID(),
        token: randomUUID(),
        userId: account.id,
        sessionId: null,
        referenceId: null,
        scopes: JSON.stringify(["deployments:read"]),
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 600_000),
        authTime: new Date(),
      })
      .execute();
    const grantId = "ahs_" + randomUUID();
    await recordBrowserGrant(db, account.id, deploymentId, grantId, {
      kind: "bearer",
      sessionId: null,
      nativeGrant,
    });
    const who = randomUUID();
    await db
      .insertInto("cloudBrowserSignIns")
      .values({ browser, who, grantId, expiresAt: new Date(+f.now + 600_000) })
      .execute();
    return { id, browser, who, authorizationCodeId };
  }
  /** Devices of a browser, in the order the pass takes them. */
  const devices = async (
    browser: string,
    count: number,
    state: "enabled" | "pending" | "removing" = "enabled",
  ) =>
    (
      await db
        .insertInto("cloudBrowserExitDevices")
        .values(
          Array.from({ length: count }, () => ({
            browser,
            deviceId: randomUUID(),
            revision: 1,
            registration: randomUUID(),
            publicKey: randomUUID(),
            state,
          })),
        )
        .returning(["registration", "deviceId"])
        .execute()
    )
      .toSorted((a, b) => (a.deviceId < b.deviceId ? -1 : 1))
      .map(({ registration }) => registration);
  const close = (id: Awaited<ReturnType<typeof f.buy>>["id"]) =>
    db
      .updateTable("cloudComputerBrowsers")
      .set({ state: "closed", closedAt: f.now, closeMs: 0, closeDueAt: null })
      .where("computerId", "=", id)
      .execute();
  const states = async () => {
    const rows = await db
      .selectFrom("cloudBrowserExitDevices")
      .select((eb) => ["state", eb.fn.countAll<string>().as("count")])
      .groupBy("state")
      .execute();
    return Object.fromEntries(rows.map(({ state, count }) => [state, Number(count)]));
  };
  /** One tick of the replica's timer, and the calls it made. */
  async function tick() {
    f.now = new Date();
    await replica.drain();
    return told.mock.calls.splice(0).map(([call]) => call);
  }

  it("asks once and calls nobody while nothing is owed", async () => {
    const { browser } = await signedIn();
    await devices(browser, 2);
    const sent = await statementsSent(async () => expect(await tick()).toEqual([]));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^select /);
  });

  it("ends in one replica, at its next tick, a sign-in another replica revoked", async () => {
    const { browser, who, authorizationCodeId } = await signedIn();
    expect(await tick()).toEqual([]);
    // The app's token is revoked elsewhere. No trigger marks its sign-in here.
    const revoked = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<void>();
    const revoking = db.transaction().execute(async (tx) => {
      await tx
        .updateTable("oauthRefreshToken")
        .set({ revoked: new Date() })
        .where("authorizationCodeId", "=", authorizationCodeId)
        .execute();
      revoked.resolve();
      await commit.promise;
    });
    await revoked.promise;
    expect(await tick()).toEqual([]);
    commit.resolve();
    await revoking;
    expect(await tick()).toMatchObject([{ path: "/end", body: { browser, who } }]);
    expect(await statementsSent(tick)).toHaveLength(1);
  });

  it("tells the browser service of a stop once though both replicas look at the same moment", async () => {
    const { browser, who } = await signedIn();
    await db
      .updateTable("cloudBrowserSignIns")
      .set({ expiresAt: new Date(0) })
      .where("who", "=", who)
      .execute();
    controller.mockClear();
    f.now = new Date();
    await Promise.all([cloud.browsers.drain(), replica.drain()]);
    // One replica passes over what the other holds, and the next tick finds it done.
    const calls = [...controller.mock.calls, ...told.mock.calls.splice(0)].map(([call]) => call);
    calls.push(...(await tick()));
    expect(calls).toMatchObject([{ path: "/end", body: { browser, who } }]);
    const { rows } = await sql<{ owed: string }>`select count(*) as owed from cloud_browser_sign_ins
      where browser=${browser} and (revoked_at is null or end_due_at is not null)`.execute(db);
    expect(rows).toEqual([{ owed: "0" }]);
  });

  it(
    "removes every device of a closed browser a batch at a time, and enrols none",
    { timeout: 120_000 },
    async () => {
      const { id, browser } = await signedIn();
      const all = [
        ...(await devices(browser, 110, "pending")),
        ...(await devices(browser, 40, "enabled")),
      ];
      await close(id);
      const calls = await tick();
      const { enabled = 0, pending = 0 } = await states();
      // Over the batch of 100, less those the same pass came to: it lists 32.
      expect(enabled + pending).toBeGreaterThanOrEqual(18);
      expect(enabled + pending).toBeLessThanOrEqual(50);
      for (let pass = 0; pass < 20 && (await states()).removed !== 150; pass++)
        calls.push(...(await tick()));
      expect(await states()).toEqual({ removed: 150 });
      expect(new Set(calls.map(({ path }) => path))).toEqual(new Set(["/device/remove"]));
      expect(calls.map(({ body }) => "device" in body && body.device).toSorted()).toEqual(
        all.toSorted(),
      );
    },
  );

  it("takes back, and does not enrol, a device whose browser closed after the pass listed it", async () => {
    const { id, browser } = await signedIn();
    const both = await devices(browser, 2, "pending");
    const sent = Promise.withResolvers<string>();
    const gate = Promise.withResolvers<void>();
    told.mockImplementation(async (call) => {
      if (call.path !== "/device") return answer(call);
      sent.resolve(call.body.device);
      await gate.promise;
      return { device: call.body.device };
    });
    const pass = tick();
    const first = await sent.promise;
    const second = both.find((device) => device !== first);
    await close(id);
    gate.resolve();
    expect(await pass).toMatchObject([
      { path: "/device", body: { device: first } },
      { path: "/device/remove", body: { device: second } },
    ]);
    // The first was on its way when the browser closed.
    expect(await tick()).toMatchObject([{ path: "/device/remove", body: { device: first } }]);
    expect(await states()).toEqual({ removed: 2 });
  });

  it("removes what it can of one browser, though half of its devices always fail", async () => {
    const { browser } = await signedIn();
    const stuck = new Set((await devices(browser, 40, "removing")).slice(0, 20));
    told.mockImplementation(async (call) =>
      call.path === "/device/remove" && stuck.has(call.body.device) ? {} : answer(call),
    );
    for (let pass = 0; pass < 100 && (await states()).removed !== 20; pass++) await tick();
    expect(await states()).toEqual({ removing: 20, removed: 20 });
  });

  /** Further browsers of the computer, their names after its main one's. */
  const further = (id: Awaited<ReturnType<typeof f.buy>>["id"], browsers: readonly string[]) =>
    db
      .insertInto("cloudComputerBrowsers")
      .values(
        browsers.map((browser) => ({
          browser,
          allocation: randomUUID(),
          computerId: id,
          deploymentId,
          main: false,
          state: "open" as const,
          startAttempted: true,
        })),
      )
      .execute();
  /**
   * What was dispatched, in order, until each of these was, or 200 were. Every try fails, and lasts
   * past the next poll: the pass lists its work again while both slots of the lane are taken.
   */
  async function dispatched(names: ReadonlyMap<string, string>) {
    const order: string[] = [];
    const running: (() => void)[] = [];
    told.mockImplementation((call) => {
      const { promise, resolve } = Promise.withResolvers<unknown>();
      const { body } = call;
      order.push(
        names.get("device" in body ? body.device : "browser" in body ? body.browser : "")!,
      );
      running.push(() => resolve({}));
      return promise;
    });
    const poll = async () => {
      f.now = new Date();
      await replica.poll(vi.fn());
    };
    try {
      await poll();
      while (order.length < 200 && new Set(order).size < names.size) {
        await vi.waitFor(() => expect(running).toHaveLength(2), { interval: 1 });
        await poll();
        running.shift()!();
      }
    } finally {
      const ended = replica.shutdown();
      told.mockImplementation(async () => ({}));
      for (const end of running) end();
      await ended;
    }
    return new Set(order);
  }

  it("comes to every device while each try outlasts a poll, though its browser is busy at its turn", async () => {
    const { id, browser } = await signedIn();
    await further(id, ["x-b", "x-c", "x-d"]);
    const names = new Map<string, string>();
    for (const [letter, of, count] of [
      ["A", browser, 2],
      ["B", "x-b", 1],
      ["C", "x-c", 1],
      ["D", "x-d", 1],
    ] as const)
      for (const [n, device] of (await devices(of, count, "removing")).entries())
        names.set(device, `${letter}${n + 1}`);
    expect(await dispatched(names)).toEqual(new Set(["A1", "A2", "B1", "C1", "D1"]));
  });

  it("comes to a device though other browsers wait for ever for a change of exit", async () => {
    const { id, browser } = await signedIn();
    await further(id, ["x-b", "x-c"]);
    await db
      .updateTable("cloudComputerBrowsers")
      .set({
        exitChange: {
          binding: { kind: "device", deviceId: "d" },
          ifVersion: 0,
          acceptedVersion: 1,
        },
      })
      .where("browser", "in", ["x-b", "x-c"])
      .execute();
    const [device] = await devices(browser, 1, "removing");
    const names = new Map([
      [device!, "removal"],
      ["x-b", "change B"],
      ["x-c", "change C"],
    ]);
    expect(await dispatched(names)).toEqual(new Set(names.values()));
  });
});
