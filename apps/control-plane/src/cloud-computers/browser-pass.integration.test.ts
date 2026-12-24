import { randomUUID } from "node:crypto";
import { opensteerAccountNativeOAuthClients, opensteerDesktopOAuthClientId } from "@opensteer/core";
import { sql } from "kysely";
import { afterAll, expect, it, vi } from "vitest";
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
  const devices = (browser: string, count: number) =>
    db
      .insertInto("cloudBrowserExitDevices")
      .values(
        Array.from({ length: count }, () => ({
          browser,
          deviceId: randomUUID(),
          revision: 1,
          registration: randomUUID(),
          publicKey: randomUUID(),
          state: "enabled" as const,
        })),
      )
      .execute();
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

  it("marks the devices of closed browsers a batch at a time, until none is left", async () => {
    const { id, browser } = await signedIn();
    await devices(browser, 130);
    await db
      .updateTable("cloudComputerBrowsers")
      .set({ state: "closed", closedAt: f.now, closeMs: 0, closeDueAt: null })
      .where("computerId", "=", id)
      .execute();
    const enabled = async () =>
      (
        await db
          .selectFrom("cloudBrowserExitDevices")
          .select("deviceId")
          .where("state", "=", "enabled")
          .execute()
      ).length;
    await tick();
    expect(await enabled()).toBe(30);
    await tick();
    expect(await enabled()).toBe(0);
  });
});
