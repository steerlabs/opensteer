import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { createControlPlaneDatabase } from "../database/database.js";
import { fleetOf, isOfFleet, newBrowserId, secondFleet } from "./browser-fleet.js";
import { BrowserOperations } from "./browser-operations.js";
import { ofFleet } from "./fleet-egress.js";
import {
  issueCloudBrowser,
  type BrowserControllerPort,
  type ControllerRequest,
} from "./cloud-browser.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { runCloudComputerOperator } from "./operator.js";
import { CloudComputerStore } from "./store.js";

integration("a second browser service, for people without a Cloud Computer", () => {
  const f = cloudComputerFixture({ maxConnections: 10 });
  const { database: db } = f;
  const page = { url: "https://r1.h1.second.example/source/slot-3/?door=example" };
  const answer = async ({ path, body }: ControllerRequest): Promise<unknown> => {
    if (path === "/endpoint/read") return { endpoint: { requiresCleartextAuth: false } };
    if (path === "/exit") return { exit: body.exit, version: 1, applies: "next-start" };
    if (path === "/end") return { ended: true };
    if (path === "/close") return { closed: true, ms: 1 };
    if (path === "/stop") return { stopped: body.stopped, handedBackMs: 1 };
    if (path === "/first" && body.agentWho) return { provisioned: true };
    return { ...page, bound: true };
  };
  const first = vi.fn<BrowserControllerPort>(answer);
  const second = vi.fn<BrowserControllerPort>(answer);
  /** An Account whose settings name a second service, or do not. */
  const account = (on: boolean) =>
    new CloudComputerStore(db, {
      ...f.cloudOptions,
      secondDatabase: own,
      workspaces: {
        views: async () => new Map(),
        change: async () => {},
        browserController: first,
        deviceExit: true,
        ...(on ? { secondBrowserController: second } : {}),
      },
    });
  // As in production: one connection of its own. The other is somebody else at the database.
  const [own, other] = [1, 1].map((maxConnections) =>
    createControlPlaneDatabase({
      connectionString: process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL!,
      maxConnections,
    }),
  ) as [typeof db, typeof db];
  afterAll(() => Promise.all([own.destroy(), other.destroy()]));
  const [on, off] = [account(true), account(false)];
  beforeEach(() => {
    for (const service of [first, second]) service.mockReset().mockImplementation(answer);
  });

  const exit = (fleet?: typeof secondFleet) => {
    const endpointId = randomUUID();
    return on
      .egressOf(fleet ?? null)
      .import({
        endpointId,
        username: "example",
        password: randomUUID(),
        country: "US",
        requiresCleartextAuth: false,
      })
      .then(() => endpointId);
  };
  const free = async () =>
    [...(await on.fleetEgress.list()), ...(await on.secondEgress.list())]
      .filter((one) => one.computerId === null)
      .map((one) => one.id);
  /** Somebody without a Cloud Computer, who came in. */
  async function stranger() {
    const { id: accountId } = await f.createAccount();
    await sql`update admission_settings
      set places = 100, browsers_each = 2, terms = 'terms'`.execute(db);
    await on.browserOnly.invite([accountId], 14);
    expect(await on.browserOnly.enter(accountId, "terms")).toMatchObject({ access: "ready" });
    const row = await db
      .selectFrom("cloudComputers as c")
      .innerJoin("cloudComputerBrowsers as b", "b.computerId", "c.id")
      .select(["c.id", "c.deploymentId", "b.browser"])
      .where("c.accountId", "=", accountId)
      .executeTakeFirstOrThrow();
    return { accountId, id: row.id, deploymentId: row.deploymentId!, browser: row.browser };
  }
  const person = () => ({
    deviceSessionId: "session-one",
    grantId: null,
    signedInAt: f.now.toISOString(),
    expiresAt: new Date(+f.now + 60 * 60_000).toISOString(),
    proof: "p".repeat(43),
  });
  /** A Cloud Computer with its browser. */
  async function owner() {
    const { deploymentId } = f.identity;
    const { id } = await f.buy();
    await db.transaction().execute(async (tx) => {
      await tx
        .updateTable("cloudComputers")
        .set({ deploymentId, bootCompletedAt: f.now, bootstrapReceiptAt: f.now })
        .where("id", "=", id)
        .execute();
      await issueCloudBrowser(tx, id, deploymentId);
    });
    return { id, deploymentId };
  }
  const browserRow = (browser: string) =>
    db
      .selectFrom("cloudComputerBrowsers")
      .selectAll()
      .where("browser", "=", browser)
      .executeTakeFirstOrThrow();
  async function pass(store: CloudComputerStore) {
    const { rows } = await sql<{ now: Date }>`select clock_timestamp() as now`.execute(db);
    f.now = new Date(Math.max(+f.now, +rows[0]!.now) + 2000);
    await store.browsers.drain();
  }
  const paths = (service: typeof first) => service.mock.calls.map(([{ path }]) => path);

  it("runs a stranger's browser from the first opening to its deletion, and the first hears nothing", async () => {
    const who = await stranger();
    expect(who.browser).toMatch(/^s-[0-9a-f-]{36}$/u);
    const own = await exit(secondFleet);
    expect(await on.browsers.open(who.deploymentId, person())).toEqual(page);
    expect(await on.browsers.open(who.deploymentId, person(), who.browser)).toEqual(page);
    const made = await on.browsers.make(who.deploymentId, { key: "k".repeat(16), name: "Work" });
    const further = "browser" in made ? made.browser.browserId : "";
    expect(further).toMatch(/^x-s-[0-9a-f-]{36}$/u);
    expect(await on.browsers.open(who.deploymentId, person(), further)).toEqual(page);
    expect(await on.browsers.open(who.deploymentId, null, further)).toEqual(page);
    await on.browsers.end(who.deploymentId, "session-one");
    await pass(on);
    for (const stopped of [true, false]) {
      await on.browserOnly.stop(who.accountId, stopped);
      await pass(on);
    }
    expect(paths(second).filter((path) => path === "/stop")).toHaveLength(4);
    // Taken back, they can open it again. The sign-in they had ended stays ended.
    expect(await on.browsers.open(who.deploymentId, person())).toEqual({ signedOut: true });
    const anew = { ...person(), deviceSessionId: "session-two" };
    expect(await on.browsers.open(who.deploymentId, anew)).toEqual(page);
    await on.browsers.erase(who.deploymentId, further);
    await pass(on);
    await on.browserOnly.delete(who.accountId);
    await pass(on);
    expect(first).not.toHaveBeenCalled();
    expect(paths(second)).toContain("/end");
    expect(paths(second).filter((path) => path === "/close")).toHaveLength(2);
    // Which exit may carry the login was asked of the service that uses it, and of no other exit.
    const asked = second.mock.calls
      .map(([call]) => call)
      .filter((call) => call.path === "/endpoint/read");
    expect(asked.length).toBeGreaterThan(0);
    for (const { body } of asked) expect(body).toEqual({ endpointId: own });
    for (const [{ body }] of second.mock.calls)
      if ("browser" in body) expect([who.browser, further]).toContain(body.browser);
    expect(await browserRow(who.browser)).toMatchObject({ state: "closed" });
  });

  it("lets a stranger's browser wait, untouched, while the settings name no second service", async () => {
    const who = await stranger();
    const own = await exit(secondFleet);
    const before = await browserRow(who.browser);
    for (const browser of [undefined, who.browser])
      expect(await off.browsers.open(who.deploymentId, person(), browser)).toEqual({
        waiting: "opening",
      });
    expect(await browserRow(who.browser)).toEqual(before);
    expect(await free()).toEqual([own]);
    // What it owes waits too, for an Account that can say it.
    expect(await on.browsers.open(who.deploymentId, person())).toEqual(page);
    await on.browsers.end(who.deploymentId, "session-one");
    await on.browserOnly.delete(who.accountId);
    second.mockClear();
    const owed = await browserRow(who.browser);
    expect(owed).toMatchObject({ state: "closing", closeDueAt: expect.any(Date) });
    await pass(off);
    expect(await browserRow(who.browser)).toEqual(owed);
    expect([first, second].flatMap(paths)).toEqual([]);
    await pass(on);
    expect(paths(second)).toEqual(["/close"]);
    expect(first).not.toHaveBeenCalled();
  });

  it("keeps a browser that is open when the second service is switched off, and all that is said of it meanwhile", async () => {
    const who = await stranger();
    await exit(secondFleet);
    expect(await on.browsers.open(who.deploymentId, person())).toEqual(page);
    // One more opening is on its way at that moment.
    const { promise: late, resolve: answered } = Promise.withResolvers<unknown>();
    second.mockImplementation(async (call) => (call.path === "/open" ? late : answer(call)));
    const opening = on.browsers.open(who.deploymentId, person());
    await vi.waitFor(() => expect(paths(second)).toContain("/open"));
    const [asked, before] = [paths(second), await browserRow(who.browser)];
    expect(before).toMatchObject({ state: "open", claimId: expect.any(String) });
    expect(await off.browsers.open(who.deploymentId, person())).toEqual({ waiting: "opening" });
    await pass(off);
    expect(await browserRow(who.browser)).toEqual(before);
    answered({ ...page, bound: true });
    expect(await opening).toEqual(page);
    // Now nobody can say anything there: a sign-in runs out, and the person is stopped.
    const signIns = () =>
      db
        .selectFrom("cloudBrowserSignIns")
        .select(["who", "revokedAt", "endDueAt"])
        .where("browser", "=", who.browser)
        .execute();
    await db
      .updateTable("cloudBrowserSignIns")
      .set({ expiresAt: new Date(0) })
      .where("browser", "=", who.browser)
      .execute();
    await pass(off);
    expect(await signIns()).toMatchObject([{ revokedAt: null, endDueAt: null }]);
    await off.browserOnly.stop(who.accountId, true);
    await pass(off);
    expect(await signIns()).toMatchObject([{ endDueAt: expect.any(Date) }]);
    expect(await browserRow(who.browser)).toMatchObject({ state: "open", stopped: true });
    expect(await off.browsers.open(who.deploymentId, person())).toEqual({ waiting: "opening" });
    expect(paths(second)).toEqual(asked);
    // A Cloud Computer's goes its way meanwhile: opened, signed out, deleted.
    const { id, deploymentId } = await owner();
    await exit();
    expect(await off.browsers.open(deploymentId, { ...person(), proof: undefined })).toEqual(page);
    await off.browsers.end(deploymentId, "session-one");
    await pass(off);
    await db
      .updateTable("cloudComputers")
      .set({ deletionRequestedAt: f.now })
      .where("id", "=", id)
      .execute();
    await pass(off);
    expect(paths(first)).toEqual(["/exit", "/endpoint/read", "/first", "/end", "/close"]);
    expect(paths(second)).toEqual(asked);
    // Switched on again, all of it is said, and the same browser opens.
    await pass(on);
    expect(paths(second).slice(asked.length).toSorted()).toEqual(["/end", "/stop"]);
    await on.browserOnly.stop(who.accountId, false);
    await pass(on);
    second.mockImplementation(answer);
    const anew = { ...person(), deviceSessionId: "session-two" };
    expect(await on.browsers.open(who.deploymentId, anew)).toEqual(page);
    expect(await browserRow(who.browser)).toMatchObject({ state: "open", stopped: false });
  });

  it("leaves an Account of before nothing to tell the first service of a stranger's browser", async () => {
    const who = await stranger();
    await exit(secondFleet);
    expect(await on.browsers.open(who.deploymentId, person())).toEqual(page);
    // Its operations: every claim a random UUID, every call to the one service it knows. Refused,
    // it says what it says of a browser somebody else is busy with, and nothing in its log.
    const before = new BrowserOperations(db, first);
    const tell = (browser: string) =>
      before.open((operation) =>
        operation.dispatch(browser, async () => ({
          request: { path: "/end", body: { browser, who: null, order: "9" } },
          commit: async () => "told",
        })),
      );
    expect(await tell(who.browser)).toEqual({ waiting: "opening" });
    // Nor when it finds the claim of a newer Account that died on the way.
    await sql`update cloud_computer_browsers
      set claim_id = '00000000-0000-8000-8000-000000000000', claim_until = now() - interval '1 hour'
      where browser = ${who.browser}`.execute(db);
    expect(await tell(who.browser)).toEqual({ waiting: "opening" });
    expect(first).not.toHaveBeenCalled();
    // Of a Cloud Computer's it goes on as ever.
    const { deploymentId } = await owner();
    const { browserId } = (await on.browsers.placement(deploymentId))!;
    expect(await tell(browserId)).toBe("told");
    expect(paths(first)).toEqual(["/end"]);
    // And the new one takes over what the dead one left.
    expect(await on.browsers.open(who.deploymentId, person())).toEqual(page);
  });

  it("goes on telling the first service while a pass over the second's browsers hangs", async () => {
    const who = await stranger();
    const { deploymentId } = await owner();
    await exit(secondFleet);
    await exit();
    expect(await on.browsers.open(who.deploymentId, person())).toEqual(page);
    expect(await on.browsers.open(deploymentId, { ...person(), proof: undefined })).toEqual(page);
    // The stranger's sign-in runs out, and somebody holds the browser that has to be told.
    const { rows } = await sql<{ now: Date }>`select clock_timestamp() as now`.execute(db);
    f.now = new Date(+rows[0]!.now + 2000);
    await db
      .updateTable("cloudBrowserSignIns")
      .set({ expiresAt: new Date(0) })
      .where("browser", "=", who.browser)
      .execute();
    const report = vi.fn<() => void>();
    await other.transaction().execute(async (holds) => {
      await holds
        .selectFrom("cloudComputerBrowsers")
        .select("browser")
        .where("browser", "=", who.browser)
        .forUpdate()
        .execute();
      await on.browsers.poll(report);
      await on.browsers.end(deploymentId, "session-one");
      await on.browsers.poll(report);
      await vi.waitFor(() => expect(paths(first)).toContain("/end"));
      expect(paths(second)).not.toContain("/end");
    });
    await pass(on);
    expect(paths(second)).toContain("/end");
    expect(report).not.toHaveBeenCalled();
  });

  it("gives each service's people the exits which that one knows", async () => {
    const who = await stranger();
    const { id, deploymentId } = await owner();
    const theirs = await exit();
    // None of their own: they wait, and take nobody else's. No exit says so to an older Account.
    expect(await on.browsers.open(who.deploymentId, person())).toMatchObject({
      waiting: "exit not configured",
    });
    expect(await free()).toEqual([theirs]);
    const operator = (...args: string[]) => runCloudComputerOperator(on, args);
    await expect(operator("egress-assign", who.id, theirs)).rejects.toMatchObject({
      code: "conflict",
    });
    const own = await exit(secondFleet);
    await expect(operator("egress-assign", id, own)).rejects.toMatchObject({ code: "conflict" });
    for (const [exits, computer] of [
      [on.fleetEgress, who.id],
      [on.secondEgress, id],
    ] as const)
      await expect(exits.assign(computer, own)).rejects.toMatchObject({ code: "not_found" });
    expect(await on.browsers.open(who.deploymentId, person())).toEqual(page);
    expect(await free()).toEqual([theirs]);
    const spare = [await exit(secondFleet), await exit(secondFleet)];
    expect(await on.browsers.open(deploymentId, { ...person(), proof: undefined })).toEqual(page);
    expect((await free()).toSorted()).toEqual(spare.toSorted());
    // The room that is left for the next Cloud Computer is counted without them.
    expect(await on.fleetEgress.count(db)).toEqual({ registered: 1, free: 0 });
    // The operator sees which are whose, and takes one out of use where it is.
    expect(await operator("egress-list")).toEqual(
      expect.arrayContaining([
        { id: theirs, country: "US", computerId: id, needsRotation: false },
        { id: spare[0], country: "US", computerId: null, needsRotation: false, fleet: "s" },
      ]),
    );
    expect(await operator("egress-remove", spare[0]!)).toEqual({ removed: true });
    expect(await free()).toEqual([spare[1]]);
  });

  it("takes no connection of the others' for its calls and passes", async () => {
    const who = await stranger();
    await exit(secondFleet);
    // Whoever holds all of them holds up nobody here, and the other way round.
    const all = vi.spyOn(db, "transaction").mockImplementation(() => {
      throw new Error("Not on this one");
    });
    try {
      expect(await on.browsers.open(who.deploymentId, person())).toEqual(page);
    } finally {
      all.mockRestore();
    }
  });

  it("reads a registration's service, and takes none for the wrong one", async () => {
    const input = {
      endpointId: randomUUID(),
      username: "example",
      password: randomUUID(),
      country: "US",
      requiresCleartextAuth: false,
    };
    expect(ofFleet(input)).toEqual({ fleet: null, registration: input });
    expect(ofFleet({ ...input, fleet: "s" })).toEqual({ fleet: "s", registration: input });
    for (const wrong of [{ ...input, fleet: "x" }, { ...input, fleet: null }, "s", null])
      expect(() => ofFleet(wrong)).toThrow("Invalid browser exit");
    await expect(on.fleetEgress.import({ ...input, fleet: "s" })).rejects.toThrow("Invalid");
  });

  it("opens no browser of somebody without a computer that has no mark, and carries none by a device", async () => {
    const who = await stranger();
    await exit(secondFleet);
    await exit();
    await expect(
      on.browsers.exit(who.deploymentId, { type: "exit/read", browserId: who.browser }),
    ).rejects.toMatchObject({ code: "unavailable" });
    const unmarked = newBrowserId(null, true);
    await db
      .updateTable("cloudComputerBrowsers")
      .set({ browser: unmarked })
      .where("browser", "=", who.browser)
      .execute();
    for (const browser of [undefined, unmarked])
      expect(await on.browsers.open(who.deploymentId, person(), browser)).toEqual({
        waiting: "opening",
      });
    expect([first, second].flatMap(paths)).toEqual([]);
  });

  it("reads an ID in the database as in the program", async () => {
    const ids = [
      newBrowserId(null, true),
      newBrowserId(null, false),
      newBrowserId(secondFleet, true),
      newBrowserId(secondFleet, false),
      "abcdefab-cdef-4abc-8def-abcdefabcdef",
      "x-abcdefab-cdef-4abc-8def-abcdefabcdef",
      "t-" + randomUUID(),
      "x-t-" + randomUUID(),
      "x-x-" + randomUUID(),
      "b1",
      "x-b",
    ];
    for (const fleet of [null, secondFleet, "t"]) {
      const { rows } = await sql<{ id: string }>`
        select id from unnest(${ids}::text[]) as t(id) where ${isOfFleet("id", fleet)}
      `.execute(db);
      expect(rows.map(({ id }) => id).toSorted()).toEqual(
        ids.filter((id) => fleetOf(id) === fleet).toSorted(),
      );
    }
  });
});
