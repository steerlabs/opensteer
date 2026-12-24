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
      // Over the batch of 100, less those the same pass came to: it lists 16.
      expect(enabled + pending).toBeGreaterThanOrEqual(34);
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
  /** Keeps each call the pass makes until it is let go, and then fails it. */
  function holding() {
    /** The device or the browser each call was about, in order. */
    const calls: string[] = [];
    const running: (() => void)[] = [];
    told.mockImplementation(({ body }) => {
      const { promise, resolve } = Promise.withResolvers<unknown>();
      calls.push("device" in body ? body.device : "browser" in body ? body.browser : "");
      running.push(() => resolve({}));
      return promise;
    });
    return {
      calls,
      poll: async () => {
        f.now = new Date();
        await replica.poll(vi.fn());
      },
      /** Until both slots of the lane are taken. */
      full: () => vi.waitFor(() => expect(running).toHaveLength(2), { interval: 1 }),
      letGo: () => running.shift()!(),
      end: async () => {
        const ended = replica.shutdown();
        told.mockImplementation(async () => ({}));
        for (const letGo of running) letGo();
        await ended;
      },
    };
  }

  it("comes to every device while each try outlasts a poll, though its browser is busy at its turn", async () => {
    const { id, browser } = await signedIn();
    await further(id, ["x-b", "x-c", "x-d"]);
    const all = [
      ...(await devices(browser, 2, "removing")),
      ...(await devices("x-b", 1, "removing")),
      ...(await devices("x-c", 1, "removing")),
      ...(await devices("x-d", 1, "removing")),
    ];
    const held = holding();
    try {
      await held.poll();
      while (held.calls.length < 200 && new Set(held.calls).size < all.length) {
        await held.full();
        // Lists its work again while both still run.
        await held.poll();
        held.letGo();
      }
    } finally {
      await held.end();
    }
    expect(new Set(held.calls)).toEqual(new Set(all));
  });

  it("comes to a person's change of exit before the devices of other browsers", async () => {
    const { id } = await signedIn();
    const others = Array.from({ length: 60 }, (_, n) => `x-${n}`);
    await further(id, ["x-changing", ...others]);
    await db
      .updateTable("cloudComputerBrowsers")
      .set({
        exitChange: {
          binding: { kind: "device", deviceId: "d" },
          ifVersion: 0,
          acceptedVersion: 1,
        },
      })
      .where("browser", "=", "x-changing")
      .execute();
    for (const browser of others) await devices(browser, 1, "removing");
    const held = holding();
    try {
      await held.poll();
      await held.full();
      expect(held.calls).toContain("x-changing");
    } finally {
      await held.end();
    }
  });
});
