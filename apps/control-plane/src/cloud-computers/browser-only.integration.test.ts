import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountCloudComputersPath } from "@opensteer/control-plane-protocol";
import { opensteerAccountNativeOAuthClients } from "@opensteer/core";
import { sql } from "kysely";
import { beforeEach, expect, it, vi } from "vitest";
import { ensureBrowserApps } from "./browser-app.js";
import { browserAppSignIn, computerApp } from "./browser-app.test-support.js";
import type { ControllerRequest } from "./cloud-browser.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { runCloudComputerOperator } from "./operator.js";
import { CloudComputerStore } from "./store.js";

const page = "https://r1.h1.browsers.example/source/slot-3/?door=example";
const day = 24 * 60 * 60_000;
const terms = "2026-12-28";

integration("a cloud browser for somebody without a Cloud Computer", () => {
  const controller = vi.fn(async (call: ControllerRequest): Promise<unknown> => {
    if (call.path === "/exit") return { exit: call.body.exit, applies: "next-start", version: 1 };
    if (call.path === "/end") return { ended: true };
    if (call.path === "/close") return { closed: true, ms: 1 };
    if (call.path === "/stop")
      return call.body.stopped
        ? { stopped: true, sessionsEndedMs: 1, handedBackMs: 2 }
        : { stopped: false };
    return { url: page, ...("proof" in call.body && call.body.proof ? { bound: true } : {}) };
  });
  const f = cloudComputerFixture({
    browserApps: [computerApp],
    workspaces: {
      views: async () => new Map(),
      change: async () => {},
      browserController: controller,
      secondBrowserController: controller,
      deviceExit: true,
    },
  });
  const { cloud, database: db } = f;
  const app = browserAppSignIn(f, computerApp);
  type Person = Awaited<ReturnType<typeof f.createAccount>>;
  const calls = (path: ControllerRequest["path"]) =>
    controller.mock.calls.map(([call]) => call).filter((call) => call.path === path);
  const operator = (...args: string[]) => runCloudComputerOperator(cloud, args);
  const only = (...args: string[]) => operator("browser-only", ...args);
  const address = (person: Person) => `${person.id}@example.test`;
  const exit = () =>
    cloud.secondEgress.import({
      endpointId: randomUUID(),
      username: "example",
      password: randomUUID(),
      country: "US",
      requiresCleartextAuth: false,
    });
  const conflict = { code: "conflict" };
  const none = { code: "not_found" };

  async function places(count: number, browsersEach = 1) {
    await only("terms", terms);
    await only("set", String(count), String(browsersEach), "56");
  }

  /** Somebody signed in to the app, and what the Account answers them. */
  async function guest(person?: Person) {
    const account = person ?? (await f.createAccount());
    const { access_token: token } = await app.signIn(account);
    const ask = async (method: "GET" | "POST", path: string, payload?: object) =>
      (await app.ask(method, path, app.bearer(token), payload))[1];
    const word = async () => (await ask("GET", "access")).access;
    const row = () =>
      db
        .selectFrom("cloudComputers")
        .selectAll()
        .where("accountId", "=", account.id)
        .where("browserOnly", "=", true)
        .orderBy("createdAt", "desc")
        .executeTakeFirst();
    return {
      account,
      ask,
      word,
      row,
      address: address(account),
      open: (body: object = { proof: "p".repeat(43) }) => ask("POST", "open", body),
      enter: () => ask("POST", "enter", { terms }),
    };
  }
  type Guest = Awaited<ReturnType<typeof guest>>;
  /** Somebody who was invited, came in and has opened their browser. */
  async function resident(): Promise<Guest> {
    // Never two in one moment: lists are in the order people came.
    f.now = new Date(+f.now + 1000);
    const person = await guest();
    await exit();
    await places(100);
    await only("invite", "14", person.address);
    expect(await person.enter()).toMatchObject({ access: "ready" });
    expect(await person.open()).toEqual({ url: page });
    return person;
  }
  it("keeps an earlier browser stop across a whole Account stop", async () => {
    const person = await resident();
    const { id } = person.account;
    await only("stop", person.address);
    await operator("stop", id);
    await operator("stop", id);
    await expect(only("resume", person.address)).rejects.toMatchObject(conflict);
    await operator("unstop", id);
    await operator("unstop", id);
    expect(await cloud.browserOnly.isStopped(id)).toBe(true);
    expect(await person.row()).toMatchObject({ operatorSuspension: "stopped", state: "suspended" });
    await only("resume", person.address);
    expect(await person.row()).toMatchObject({ state: "active" });
  });

  const browsersOf = async (person: Guest) =>
    db
      .selectFrom("cloudComputerBrowsers")
      .select(["browser", "state", "name", "allocation"])
      .where("computerId", "=", (await person.row())!.id)
      .orderBy("browser")
      .execute();
  const exitsOf = async (person: Guest) =>
    db
      .selectFrom("cloudBrowserSecondExits")
      .select(["id", "needsRotation"])
      .where("computerId", "=", (await person.row())!.id)
      .execute();
  /** One sign-in at Apple, whatever address it comes with: Apple can give somebody a new one. */
  const signsInWithApple = (id: Person["id"], subject = "apple-subject") =>
    db
      .insertInto("authAccounts")
      .values({
        id: randomUUID(),
        accountId: subject,
        providerId: "apple",
        userId: id,
        accessToken: null,
        refreshToken: null,
        idToken: null,
        accessTokenExpiresAt: null,
        refreshTokenExpiresAt: null,
        scope: null,
        password: null,
        createdAt: f.now,
        updatedAt: f.now,
      })
      .execute();
  /** Starts `work` while somebody's Account is being deleted, and ends the deletion under it. */
  async function whileDeleting<T>(person: Guest, work: () => Promise<T>) {
    let working: Promise<PromiseSettledResult<T>[]> | undefined;
    await f.other.transaction().execute(async (tx) => {
      await tx.deleteFrom("users").where("id", "=", person.account.id).execute();
      working = Promise.allSettled([work()]);
      await vi.waitFor(
        async () => {
          const { rows } = await sql`select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`.execute(db);
          expect(rows).toHaveLength(1);
        },
        { interval: 20, timeout: 10_000 },
      );
    });
    return (await working!)[0]!;
  }
  /** The browser pass, past the moment the database gave the stops. */
  async function pass() {
    const { rows } = await sql<{ now: Date }>`select clock_timestamp() as now`.execute(db);
    f.now = new Date(Math.max(+f.now, +rows[0]!.now) + 2000);
    await cloud.browsers.drain();
  }
  const billing = async () => {
    const errors = vi.fn();
    await cloud.reconcileBilling(errors);
    expect(errors).not.toHaveBeenCalled();
  };

  beforeEach(async () => {
    controller.mockClear();
    await f.directory.ensureOfficialNativeClients({ clients: opensteerAccountNativeOAuthClients });
    await db.deleteFrom("oauthClients").where("clientId", "like", "example-browser%").execute();
    await sql`delete from auth_rate_limits`.execute(db);
    await ensureBrowserApps(db, f.publicOrigin, [computerApp]);
  });

  it("is off until an operator opens places, for whoever signs in", async () => {
    const person = await guest();
    const outside = {
      access: "invitation",
      label: person.address,
      waiting: false,
      canDelete: false,
    };
    expect(await person.ask("GET", "access")).toEqual(outside);
    expect(await person.enter()).toEqual(outside);
    // Every other route goes on as for somebody who never had anything.
    for (const path of ["status", "browsers", "exit"])
      expect(await person.ask("GET", path)).toMatchObject({ statusCode: 404 });
    expect(await person.open()).toMatchObject({ statusCode: 404 });
    await expect(only("invite", "14", person.address)).rejects.toMatchObject(conflict);
    // Nor before it is said what people agree to.
    await expect(only("set", "10", "1", "56")).rejects.toMatchObject(conflict);
    expect(await person.word()).toBe("invitation");
    expect(await only("list")).toEqual({
      settings: { places: 0, browsersEach: 1, days: 56, terms: null, paused: false, taken: 0 },
      in: [],
      endingSoon: [],
      asOf: f.now,
      giftDates: [],
      giftsToTakeBack: [],
      giftsToDelete: [],
      stopped: [],
      invited: [],
      waiting: [],
      waitingForComputer: [],
      deleting: [],
      stillRunning: [],
    });
    expect(controller).not.toHaveBeenCalled();
  });

  it("lets nobody in while there is no fleet for them, whatever was set before", async () => {
    const person = await guest();
    await places(10);
    await only("invite", "14", person.address);
    const { secondBrowserController: _, ...workspaces } = f.cloudOptions.workspaces!;
    const without = new CloudComputerStore(db, { ...f.cloudOptions, workspaces });
    await expect(
      runCloudComputerOperator(without, ["browser-only", "set", "10", "1", "56"]),
    ).rejects.toMatchObject(conflict);
    expect(await without.browserOnly.enter(person.account.id, terms)).toMatchObject({
      access: "full",
    });
    expect(await person.row()).toBeUndefined();
    // Closing the door needs none.
    await runCloudComputerOperator(without, ["browser-only", "set", "0", "1", "56"]);
    expect(await person.enter()).toMatchObject({ access: "full" });
  });

  it("lets in who signs in with an invited address, once, and nobody else", async () => {
    await exit();
    await places(10, 2);
    const account = await f.createAccount();
    // Asked for in capitals, before or after they first signed in.
    // Whom nobody knows yet, twice.
    const known = address(account).toUpperCase();
    const until = expect.any(Date);
    await expect(only("invite", "14", known, "friend@gmail.com")).rejects.toMatchObject({
      code: "bad_request",
    });
    expect(await db.selectFrom("admissions").selectAll().execute()).toEqual([]);
    expect(await only("invite", "14", known, "Friend@Gmail.com", "friend@gmail.com")).toEqual([
      // Not a personal address: the operator is told.
      { address: address(account), until, hasAccount: true, careful: expect.any(String) },
      { address: "friend@gmail.com", until, hasAccount: false },
    ]);
    const [person, other] = [await guest(account), await guest()];
    expect(await other.word()).toBe("invitation");
    expect(await other.enter()).toMatchObject({ access: "invitation" });
    expect(await other.row()).toBeUndefined();

    // Asking makes nothing, nor does coming in without agreeing to the terms of now.
    expect(await person.ask("POST", "enter", {})).toMatchObject({ error: expect.anything() });
    for (const old of ["2026-01-01", "none"])
      expect(await person.ask("POST", "enter", { terms: old })).toMatchObject({
        access: "invited",
        terms,
      });
    expect(await person.row()).toBeUndefined();
    const both = await Promise.all([person.enter(), person.enter()]);
    for (const answer of [...both, await person.enter()])
      expect(answer).toEqual({
        access: "ready",
        label: person.address,
        waiting: false,
        canDelete: true,
        endsAt: expect.any(String),
      });
    expect(await browsersOf(person)).toHaveLength(1);
    expect(await person.ask("GET", "browsers")).toMatchObject({
      browsers: [{ main: true, state: "ready" }],
      limit: 2,
      room: 1,
    });
    expect(await person.open()).toEqual({ url: page });
    // Without a proof there is no address for them, whichever app asks.
    expect(await person.open({})).toMatchObject({ error: { code: "bad_request" } });
    expect(await person.ask("GET", "status")).toEqual({
      entitled: true,
      hasBrowser: true,
      closed: false,
      label: person.address,
    });
    // An address that nobody has proven opens nothing.
    const claims = await f.createAccount();
    const { access_token: token } = await app.signIn(claims);
    await db
      .updateTable("users")
      .set({ email: "friend@gmail.com", emailVerified: false })
      .where("id", "=", claims.id)
      .execute();
    await app.ask("POST", "enter", app.bearer(token), { terms });
    expect(
      await db
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", claims.id)
        .execute(),
    ).toEqual([]);
  });

  it("is no computer to whatever builds, counts, bills, watches or shows them, and keeps its browser through all of it", async () => {
    const person = await resident();
    const row = (await person.row())!;
    const [exitBefore] = await exitsOf(person);
    expect(exitBefore).toMatchObject({ needsRotation: false });
    // The machine builder is given nothing, on any page of its list.
    expect(await f.getDesired(row.id)).toBeUndefined();
    expect((await cloud.desired()).computers).toEqual([]);
    // Nor do the person's lists, the operator's, or any order by its ID.
    expect(await cloud.listForAccount(person.account.id)).toEqual([]);
    expect(
      (await f.requestAs(person.account, "GET", accountCloudComputersPath)).json().computers,
    ).toEqual([]);
    expect(await operator("list")).toEqual([]);
    for (const order of [
      ["delete", row.id],
      ["suspend", row.id, "why"],
      ["reissue-bootstrap", row.id],
      ["take-back", row.id],
      ["browser-take-over", row.id, randomUUID()],
    ])
      await expect(operator(...order), order[0]).rejects.toMatchObject(none);
    await expect(operator("claim-retry", row.id)).rejects.toMatchObject(conflict);
    for (const action of ["delete", "suspend", "resume"] as const)
      await expect(cloud.mutate(row.id, action, person.account.id)).rejects.toMatchObject(none);
    // Months of clean-ups: billing, lapses, backups, the watch.
    for (const days of [1, 29, 60]) {
      f.now = new Date(+f.now + days * day);
      await billing();
      await cloud.reconcileBackupErasure(() => expect.unreachable());
      expect(await cloud.watch(60_000)).not.toContainEqual(
        expect.objectContaining({ computerId: row.id }),
      );
    }
    expect(f.stripe.subscription).not.toHaveBeenCalled();
    expect(await person.row()).toEqual(row);
    expect(await browsersOf(person)).toMatchObject([{ state: "open" }]);
    expect(await exitsOf(person)).toEqual([exitBefore]);
    expect(calls("/close")).toEqual([]);
    // To the browser's own code it is there: another exit, a further browser, one more to have.
    const { id: another } = await exit();
    expect(await operator("egress-assign", row.id, another)).toEqual({ exitId: another });
    expect(await operator("browser-limit", row.id, "2")).toEqual({ limit: 2 });
    const { browser } = await person.ask("POST", "browsers", { key: randomUUID(), name: "Work" });
    expect(browser).toMatchObject({ main: false, state: "ready" });
    await person.ask("POST", "browsers/erase", { browserId: browser.browserId });
    expect(await cloud.browsers.list(row.deploymentId!)).toMatchObject([
      { main: true },
      { browserId: browser.browserId, erased: true, erasedByPerson: true },
    ]);
  });

  it("counts as gone, and is in no list that the machine builder is given", async () => {
    const person = await resident();
    const row = (await person.row())!;
    const { id } = await f.buy();
    const built = async () => (await cloud.desired()).computers.map((one) => one.id);
    expect(await built()).toEqual([id]);
    const mark = (values: object) =>
      db.updateTable("cloudComputers").set(values).where("id", "=", row.id).execute();
    // The list is read strictly and whole, and there is no real Opensteer in this row.
    await mark({ browserOnly: false, tombstonedAt: null });
    await expect(built()).rejects.toThrow();
    // So the two can't come apart.
    await expect(mark({ browserOnly: true })).rejects.toThrow("browser_only_has_no_computer");
    await mark({ browserOnly: true, tombstonedAt: row.tombstonedAt });
    expect(await built()).toEqual([id]);
  });

  it("finishes the whole desired page and passes on the first error in time", async () => {
    await f.buy();
    await f.buy();
    const { computers } = await cloud.desired();
    expect(computers).toHaveLength(2);
    const held = computers[0]!.id;
    const first = new Error("second row");
    const last = new Error("first row");
    const attempts: string[] = [];
    const open = vi.spyOn(f.cipher, "open").mockImplementation((context) => {
      attempts.push(context);
      throw context === `boot:${held}` ? last : first;
    });
    let listing: Promise<unknown> | undefined;
    let atReturn: string[] = [];
    try {
      await f.other.transaction().execute(async (tx) => {
        // Keep the first row waiting while the second finishes its transaction.
        await sql`select from cloud_computers where id = ${held} for no key update`.execute(tx);
        listing = cloud.desired().catch((error: unknown) => {
          atReturn = [...attempts];
          return error;
        });
        await vi.waitFor(() => expect(attempts).toEqual([`boot:${computers[1]!.id}`]));
      });
      expect(await listing).toBe(first);
      expect(atReturn).toEqual([`boot:${computers[1]!.id}`, `boot:${held}`]);
    } finally {
      await listing;
      open.mockRestore();
    }
  });

  it("stands in the way of no Cloud Computer, and stays the browser of whoever had it first", async () => {
    const person = await resident();
    const [browser] = await browsersOf(person);
    // They buy one, as anybody may who has no Opensteer.
    const { id } = await f.buy(person.account);
    expect(await f.getDesired(id)).toMatchObject({ id });
    expect((await cloud.listForAccount(person.account.id)).map((one) => one.id)).toEqual([id]);
    expect(await person.word()).toBe("ready");
    expect(await person.ask("GET", "browsers")).toMatchObject({
      browsers: [{ browserId: browser!.browser }],
    });
    // Billing is about the one they pay for, though the other row is newer.
    await db
      .updateTable("cloudComputers")
      .set({ createdAt: new Date(+f.now + day) })
      .where("id", "=", (await person.row())!.id)
      .execute();
    expect(await cloud.billingPortal(person.account.id)).toEqual({ url: f.portalUrl });
    // Stopping them ends this browser and leaves their Opensteer alone.
    await only("stop", person.address);
    expect(await person.word()).toBe("stopped");
    expect(await cloud.operatorShow(id)).toMatchObject({ state: "active" });
    // Their first browser is gone, and they are let go on.
    await only("delete", person.address);
    await pass();
    expect(await only("resume", person.address)).toMatchObject({ stopped: false });
    expect((await only("list")) as object).toMatchObject({ stopped: [] });
    expect(await cloud.operatorShow(id)).toMatchObject({ state: "active" });
  });

  it("leaves whoever has a Cloud Computer as they are", async () => {
    const { id, account } = await f.buy();
    const person = await guest(account);
    await places(10);
    const before = await db.selectFrom("cloudComputers").selectAll().execute();
    await expect(only("invite", "14", person.address)).rejects.toMatchObject(conflict);
    await expect(only("stop", person.address)).rejects.toMatchObject({
      ...conflict,
      message: expect.stringContaining(`suspend ${id}`),
    });
    await expect(only("delete", person.address)).rejects.toMatchObject(conflict);
    expect(await person.enter()).toMatchObject({ access: "unavailable", canDelete: false });
    expect(await person.ask("POST", "waiting", { join: true })).toMatchObject({ waiting: false });
    expect(await person.ask("POST", "delete", { everything: true })).toEqual({
      refused: "computer",
    });
    await only("pause");
    await only("unpause");
    expect(await db.selectFrom("cloudComputers").selectAll().execute()).toEqual(before);
    expect(await db.selectFrom("admissions").selectAll().execute()).toEqual([]);
  });

  it("gives the last place once, and the next when there is room", async () => {
    await places(2);
    const [one, two] = [await guest(), await guest()];
    // Never more promised than there is, and then nobody is invited at all.
    await expect(
      only("invite", "14", one.address, two.address, "third@gmail.com", "third@gmail.com"),
    ).rejects.toMatchObject(conflict);
    expect(await one.word()).toBe("invitation");
    await only("invite", "14", one.address, two.address);
    await places(1);
    const words = (await Promise.all([one.enter(), two.enter()])).map((answer) => answer.access);
    expect(words.sort()).toEqual(["full", "ready"]);
    const [inside, outside] = (await one.row()) ? [one, two] : [two, one];
    expect(await outside.row()).toBeUndefined();
    // Fewer places than people takes nobody's.
    await places(0);
    expect(await inside.word()).toBe("ready");
    expect(await outside.enter()).toMatchObject({ access: "full" });
    // The place comes back with the deletion.
    await places(1);
    await only("delete", inside.address);
    expect(await outside.enter()).toMatchObject({ access: "ready" });
  });

  it.each([
    [
      "a stop",
      "stopped",
      (person: Guest) =>
        sql`insert into stopped_people(account_id, known_by) values (${person.account.id}, '{x}')`,
    ],
    ["a pause", "full", () => sql`update admission_settings set paused = true`],
    [
      "an invitation taken back",
      "invitation",
      () => sql`update admissions set invited_at = null, invited_until = null`,
    ],
  ])("hears %s that comes while somebody is on the way in", async (_what, access, change) => {
    const person = await guest();
    await places(1);
    await only("invite", "14", person.address);
    let entering: ReturnType<Guest["enter"]> | undefined;
    await f.other.transaction().execute(async (tx) => {
      await sql`select from admission_settings order by what for update`.execute(tx);
      entering = person.enter();
      await vi.waitFor(
        async () => {
          const { rows } = await sql`select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`.execute(db);
          expect(rows).toHaveLength(1);
        },
        { interval: 20, timeout: 10_000 },
      );
      await change(person).execute(tx);
    });
    expect(await entering).toMatchObject({ access });
    expect(await person.row()).toBeUndefined();
  });

  it("ends an invitation in time, when it is taken back and when it is used", async () => {
    await places(10);
    const [late, back, used] = [await guest(), await guest(), await guest()];
    await only("invite", "14", late.address, back.address, used.address);
    await only("uninvite", back.address);
    expect(await back.enter()).toMatchObject({ access: "invitation" });
    await expect(only("uninvite", back.address)).rejects.toMatchObject(none);
    await used.enter();
    await expect(only("uninvite", used.address)).rejects.toMatchObject(conflict);
    // Theirs is deleted: the same invitation, still in time, does not make another.
    await used.ask("POST", "delete", { everything: true });
    expect(await used.enter()).toMatchObject({ access: "invitation" });
    expect(await used.row()).toMatchObject({ state: "deleted" });
    f.now = new Date(+f.now + 14 * day);
    expect(await late.enter()).toMatchObject({ access: "invitation" });
    // Invited anew, they come in again.
    await only("invite", "14", used.address);
    expect(await used.enter()).toMatchObject({ access: "ready" });
    // The address of somebody who never came is not kept for ever.
    const known = async () =>
      (await db.selectFrom("admissions").select("email").execute()).map((one) => one.email);
    await billing();
    expect((await known()).sort()).toEqual([late.address, used.address].sort());
    f.now = new Date(+f.now + 31 * day);
    await billing();
    expect(await known()).toEqual([used.address]);
  });

  it("forgets unused invitations after 30 days and keeps both waiting list places", async () => {
    await places(10);
    const [first, next, used, absent] = [
      await guest(),
      await guest(),
      await guest(),
      await guest(),
    ];
    const door = cloud.browserOnly;
    const lines = ["browser", "computer"] as const;
    for (const person of [first, next]) {
      f.now = new Date(+f.now + 1000);
      for (const line of lines) await door.line(person.account.id, line, true);
    }
    await only("invite", "14", next.address, used.address, absent.address);
    expect(await used.enter()).toMatchObject({ access: "ready" });
    // Computer invitations retain their existing dates while somebody waits.
    await db
      .updateTable("admissions")
      .set({ invitedAt: f.now, invitedUntil: new Date(+f.now + 14 * day) })
      .where("what", "=", "computer")
      .where("email", "=", next.address)
      .execute();
    const rows = () =>
      db.selectFrom("admissions").selectAll().orderBy("email").orderBy("what").execute();
    const before = await rows();
    f.now = new Date(+f.now + (14 + 29) * day);
    await door.sweep();
    expect(await rows()).toEqual(before);
    const list = await only("list");
    expect(list).toMatchObject({
      invited: [],
      waiting: [{ address: first.address }, { address: next.address }],
    });
    const access = await door.access(next.account.id);
    expect(access).toMatchObject({ access: "invitation", waiting: true, number: 2 });
    // A row in use waits for the next pass. The other address is due now.
    f.now = new Date(+f.now + day);
    await f.other.transaction().execute(async (tx) => {
      await tx
        .selectFrom("admissions")
        .select("email")
        .where("email", "=", next.address)
        .orderBy("what")
        .forNoKeyUpdate()
        .execute();
      await door.sweep();
      expect(await rows()).toEqual(before.filter((row) => row.email !== absent.address));
    });
    f.now = new Date(+f.now + day);
    await door.sweep();
    expect(await rows()).toEqual(
      before
        .filter((row) => row.email !== absent.address)
        .map((row) =>
          row.email === next.address && row.what === "browser"
            ? { ...row, invitedAt: null, invitedUntil: null }
            : row,
        ),
    );
    expect(await only("list")).toEqual({ ...(list as object), asOf: f.now });
    expect(await door.access(next.account.id)).toEqual(access);
    for (const line of lines)
      expect(await door.place(next.account.id, line)).toMatchObject({ number: 2 });
    await expect(only("uninvite", next.address)).rejects.toMatchObject(none);
  });

  it("keeps a waiting list of proven addresses, in the order they came, until each is in or leaves", async () => {
    const [first, second, third] = [await guest(), await guest(), await guest()];
    const join = (person: Guest, yes: boolean) =>
      person.ask("POST", "waiting", { join: yes }) as Promise<{ waiting: boolean }>;
    for (const person of [second, first, third]) {
      f.now = new Date(+f.now + 1000);
      expect(await join(person, true)).toMatchObject({ access: "invitation", waiting: true });
    }
    // Again: they keep their turn.
    await join(second, true);
    const waiting = async () => {
      const list = (await only("list")) as { waiting: { address: string }[] };
      return list.waiting.map((one) => one.address);
    };
    expect(await waiting()).toEqual([second.address, first.address, third.address]);
    expect(await third.ask("GET", "access")).toMatchObject({ number: 3 });
    expect(await join(first, false)).toMatchObject({ waiting: false });
    expect(await waiting()).toEqual([second.address, third.address]);
    const known = await db.selectFrom("admissions").select("email").execute();
    expect(known).not.toContainEqual({ email: first.address });
    // Invited from the list, they are in at the app's next look.
    await places(10);
    await only("invite", "14", second.address);
    expect(await waiting()).toEqual([third.address]);
    expect(await third.ask("GET", "access")).toMatchObject({ number: 1 });
    expect(await second.enter()).toMatchObject({ access: "ready", waiting: false });
    // Who is stopped can't get on it, and reads why.
    const bad = await guest();
    await only("stop", bad.address);
    expect(await join(bad, true)).toMatchObject({ access: "stopped", waiting: false });
    expect(await waiting()).toEqual([third.address]);
    // Who deletes their Account is off it.
    await db.deleteFrom("users").where("id", "=", third.account.id).execute();
    expect(await waiting()).toEqual([]);
  });

  it("keeps the line for a Cloud Computer apart, for whoever has none", async () => {
    const door = cloud.browserOnly;
    const [first, second] = [await resident(), await guest()];
    // Somebody with only a browser may wait for a computer.
    for (const { account } of [first, second]) {
      f.now = new Date(+f.now + 1000);
      await door.line(account.id, "computer", true);
    }
    await second.ask("POST", "waiting", { join: true });
    const place = (person: Guest, of: "browser" | "computer") => door.place(person.account.id, of);
    expect(await place(first, "computer")).toEqual({ number: 1, since: expect.any(Date) });
    expect(await place(second, "computer")).toMatchObject({ number: 2 });
    expect(await place(second, "browser")).toMatchObject({ number: 1 });
    expect(await place(first, "browser")).toBeNull();
    expect(await only("list")).toMatchObject({
      waiting: [{ address: second.address }],
      waitingForComputer: [{ address: first.address }, { address: second.address }],
    });
    await door.line(first.account.id, "computer", false);
    expect(await place(first, "computer")).toBeNull();
    // It only ever falls.
    expect(await place(second, "computer")).toMatchObject({ number: 1 });
    const { account } = await f.buy();
    await door.line(account.id, "computer", true);
    expect(await door.place(account.id, "computer")).toBeNull();
    // Given one while they wait, by whoever knows nothing of the line: they are out of it, and
    // nobody behind them waits for them. For a browser neither: a computer comes with one.
    const third = await guest();
    f.now = new Date(+f.now + 1000);
    await door.line(third.account.id, "computer", true);
    await third.ask("POST", "waiting", { join: true });
    expect(await place(third, "computer")).toMatchObject({ number: 2 });
    expect(await place(third, "browser")).toMatchObject({ number: 2 });
    const { id: got } = await f.buy(second.account);
    for (const of of ["computer", "browser"] as const) {
      expect(await place(second, of), of).toBeNull();
      expect(await place(third, of), of).toMatchObject({ number: 1 });
    }
    expect(await only("list")).toMatchObject({
      waiting: [{ address: third.address }],
      waitingForComputer: [{ address: third.address }],
    });
    // Nor when they give it back: they have left, and get a new turn when they ask again.
    f.now = new Date(+f.now + 1000);
    await cloud.mutate(got, "delete");
    for (const of of ["computer", "browser"] as const) {
      expect(await place(second, of), of).toBeNull();
      expect(await place(third, of), of).toMatchObject({ number: 1 });
    }
    expect(await second.ask("GET", "access")).toMatchObject({ waiting: false });
    await door.line(second.account.id, "computer", true);
    await second.ask("POST", "waiting", { join: true });
    for (const of of ["computer", "browser"] as const) {
      expect(await place(second, of), of).toMatchObject({ number: 2 });
      expect(await place(third, of), of).toMatchObject({ number: 1 });
    }
    // Waiting for a computer is no invitation to a browser.
    expect(await only("list")).toMatchObject({
      waiting: [{ address: third.address }, { address: second.address }],
      waitingForComputer: [{ address: third.address }, { address: second.address }],
      invited: [],
    });
  });

  it("reads tied computer places in the same order people see on the page", async () => {
    const door = cloud.browserOnly;
    const people = [await f.createAccount(), await f.createAccount()].sort((a, b) =>
      a.id < b.id ? -1 : 1,
    );
    const since = f.now;
    for (const person of [...people].reverse()) await door.line(person.id, "computer", true);
    f.now = new Date(+since + day);
    await door.line(people[0]!.id, "computer", true);
    const rows = () => db.selectFrom("admissions").selectAll().orderBy("email").execute();
    const before = await rows();
    const waitingForComputer = people.map((person) => ({ address: address(person), since }));
    expect(await only("list")).toMatchObject({ waitingForComputer, waiting: [] });
    expect(await only("list")).toMatchObject({ waitingForComputer, waiting: [] });
    expect(await rows()).toEqual(before);
    for (const [index, person] of people.entries())
      expect(await door.place(person.id, "computer")).toEqual({ number: index + 1, since });
    // The page names the current address. A change of address leaves their turn alone.
    const first = db.updateTable("users").where("id", "=", people[0]!.id);
    await first.set({ email: "new@example.test" }).execute();
    expect(await only("list")).toMatchObject({
      waitingForComputer: [{ address: "new@example.test" }, { address: address(people[1]!) }],
    });
    await first.set({ emailVerified: false }).execute();
    expect(await only("list")).toMatchObject({
      waitingForComputer: [{ address: null }, { address: address(people[1]!) }],
    });
  });

  it("keeps a place in line for 200 days and removes it as soon as the person leaves", async () => {
    const door = cloud.browserOnly;
    const first = await f.createAccount();
    const second = await f.createAccount();
    await door.line(first.id, "computer", true);
    f.now = new Date(+f.now + 1000);
    await door.line(second.id, "computer", true);
    const place = { number: 2, since: f.now };
    expect(await door.place(second.id, "computer")).toEqual(place);
    const invitedAt = f.now;
    // The first person also had an invitation that ended while they waited.
    await db
      .updateTable("admissions")
      .set({ invitedAt: f.now, invitedUntil: new Date(+f.now + day) })
      .where("accountId", "=", first.id)
      .execute();
    expect(await only("list")).toMatchObject({
      waitingForComputer: [{ address: address(second), since: place.since }],
    });
    f.now = new Date(+f.now + 200 * day);
    await billing();
    expect(await only("list")).toMatchObject({
      waitingForComputer: [
        { address: address(first), invitedAt },
        { address: address(second), invitedAt: null },
      ],
    });
    expect(await door.place(first.id, "computer")).toMatchObject({ number: 1 });
    expect(await door.place(second.id, "computer")).toEqual(place);
    await door.line(second.id, "computer", false);
    expect(await door.place(second.id, "computer")).toBeNull();
    expect(await db.selectFrom("admissions").select("accountId").execute()).toEqual([
      { accountId: first.id },
    ]);
    await db.deleteFrom("users").where("id", "=", first.id).execute();
    expect(await db.selectFrom("admissions").select("accountId").execute()).toEqual([]);
  });

  it("counts thirty days from an unused computer invitation's end", async () => {
    const expired = await f.createAccount();
    const stopped = await f.createAccount();
    const agreed = await f.createAccount();
    const until = new Date(+f.now + 14 * day);
    for (const person of [expired, stopped, agreed])
      await db
        .insertInto("admissions")
        .values({
          email: address(person),
          what: "computer",
          accountId: person.id,
          invitedAt: f.now,
          invitedUntil: until,
          agreedTo: person === agreed ? terms : null,
        })
        .execute();
    await only("stop", stopped.id);
    const records = async () =>
      (await db.selectFrom("admissions").select("accountId").execute()).map((row) => row.accountId);
    f.now = new Date(+until + 30 * day);
    await billing();
    expect(await records()).toHaveLength(3);
    f.now = new Date(+f.now + 1);
    await billing();
    expect((await records()).sort()).toEqual([stopped.id, agreed.id].sort());
  });

  it("stops one person at once and for good, and gives everything back", async () => {
    const [person, other] = [await resident(), await resident()];
    expect(await only("stop", person.address)).toEqual({
      address: person.address,
      stopped: true,
      // What the browser service's operator needs to end what still runs in it.
      browsers: [(await browsersOf(person))[0]!.browser],
    });
    await pass();
    expect(calls("/end")).toHaveLength(1);
    expect(calls("/close")).toEqual([]);
    const issued = () => calls("/open").length + calls("/first").length;
    const before = issued();
    const stopped = { access: "stopped", canDelete: true };
    expect(await person.ask("GET", "access")).toMatchObject(stopped);
    expect(await person.enter()).toMatchObject(stopped);
    expect(await person.open()).toEqual({ notEntitled: true });
    // Signing in anew, on this computer or another, changes nothing.
    const again = await guest(person.account);
    expect(await again.open()).toEqual({ notEntitled: true });
    expect(issued()).toBe(before);
    expect(await other.open()).toEqual({ url: page });

    expect(await only("resume", person.account.id)).toMatchObject({ stopped: false });
    expect(await person.word()).toBe("ready");
    // The very sign-in it had.
    expect(await person.open()).toEqual({ url: page });

    // It holds after the browser is deleted and for another invitation.
    await only("stop", person.address);
    expect(await person.ask("POST", "delete", { everything: true })).toMatchObject({
      access: "deleting",
    });
    await pass();
    expect(await person.word()).toBe("stopped");
    await expect(only("invite", "14", person.address)).rejects.toMatchObject(conflict);
    await db
      .updateTable("admissions")
      .set({ enteredAt: null, invitedUntil: new Date(+f.now + day) })
      .where("email", "=", person.address)
      .execute();
    expect(await person.enter()).toMatchObject({ access: "stopped" });

    // And for another Account with the same address.
    await db.deleteFrom("users").where("id", "=", person.account.id).execute();
    const back = await f.createAccount();
    await db
      .updateTable("users")
      .set({ email: person.address })
      .where("id", "=", back.id)
      .execute();
    // Of the one who is gone there is nothing to read.
    expect(
      JSON.stringify(await db.selectFrom("stoppedPeople").selectAll().execute()),
    ).not.toContain(person.address);
    expect(await only("list")).toMatchObject({ stopped: [{ address: null }] });
    expect(await (await guest(back)).word()).toBe("stopped");
    await expect(only("invite", "14", person.address)).rejects.toMatchObject(conflict);
    // And for a sign-in that was added after they were stopped.
    await signsInWithApple(back.id);
    await f.directory.deleteAccount(
      back.id,
      await f.directory.beginAccountDeletion(back.id),
      (tx, id) => cloud.browserOnly.deleting(tx, id),
    );
    const hidden = await f.createAccount();
    expect(await cloud.browserOnly.isStopped(hidden.id)).toBe(false);
    await signsInWithApple(hidden.id);
    expect(await cloud.browserOnly.isStopped(hidden.id)).toBe(true);
    expect(await (await guest(hidden)).word()).toBe("stopped");
    await only("resume", hidden.id);
    expect(await only("list")).toMatchObject({ stopped: [] });
    expect(await only("invite", "14", person.address, person.address, hidden.id)).toHaveLength(2);
  });

  it("stops somebody who has deleted their Account, or is about to", async () => {
    const back = async (email: string) => {
      const account = await f.createAccount();
      await db.updateTable("users").set({ email }).where("id", "=", account.id).execute();
      return account;
    };
    // Gone before anybody looked: nothing of them is left here, so their address is named twice.
    const gone = await resident();
    await db.deleteFrom("users").where("id", "=", gone.account.id).execute();
    await expect(only("stop", gone.address)).rejects.toMatchObject(none);
    await expect(only("stop", gone.address, "other@gmail.com")).rejects.toMatchObject({
      code: "bad_request",
    });
    expect(await only("stop", gone.address, gone.address)).toMatchObject({ stopped: true });
    expect(await (await guest(await back(gone.address))).word()).toBe("stopped");
    await only("resume", gone.address);

    // Going while the operator stops them: known by what was read a moment before.
    const going = await guest();
    await signsInWithApple(going.account.id, "going");
    const stopped = await whileDeleting(going, () => only("stop", going.address));
    expect(stopped).toMatchObject({ status: "fulfilled", value: { stopped: true } });
    const hidden = await f.createAccount();
    await signsInWithApple(hidden.id, "going");
    for (const account of [await back(going.address), hidden])
      expect(await cloud.browserOnly.isStopped(account.id)).toBe(true);

    // Nobody is invited who is going.
    const invitee = await guest();
    await places(10);
    const invited = await whileDeleting(invitee, () => only("invite", "14", invitee.address));
    expect(invited).toMatchObject({ status: "rejected", reason: conflict });

    // And one whose browser is being deleted at that moment: it may still run.
    const deleting = await resident();
    const [one] = await browsersOf(deleting);
    await deleting.ask("POST", "delete", { everything: true });
    expect(await only("stop", deleting.address)).toMatchObject({ browsers: [one!.browser] });
  });

  it("has whatever runs in a stopped browser ended, and asks until no machine runs it", async () => {
    const [person, other] = [await resident(), await resident()];
    const { id } = (await person.row())!;
    await operator("browser-limit", id, "2");
    await person.ask("POST", "browsers", { key: randomUUID(), name: "Work" });
    const browsers = (await browsersOf(person)).map((one) => one.browser);
    expect(browsers).toHaveLength(2);
    const stops = () =>
      calls("/stop").map((call) => call.body as { browser: string; order: string });
    const running = async () =>
      ((await only("list")) as { stillRunning: { browser: string }[] }).stillRunning.map(
        (one) => one.browser,
      );
    const answers = (handedBackMs: number | null) =>
      controller.mockImplementation(async (call) => {
        if (call.path === "/end") return { ended: true };
        if (call.path !== "/stop") return { url: page, bound: true };
        return call.body.stopped
          ? { stopped: true, sessionsEndedMs: 140, handedBackMs }
          : { stopped: false };
      });
    const usual = controller.getMockImplementation()!;
    try {
      answers(null);
      await only("stop", person.address);
      await pass();
      // Every browser of theirs, also the one that never ran, and nobody else's.
      expect(
        stops()
          .map((stop) => stop.browser)
          .sort(),
      ).toEqual([...browsers].sort());
      const first = new Map(stops().map((stop) => [stop.browser, stop.order]));
      expect((await running()).sort()).toEqual([...browsers].sort());
      // Again with the same number: it is the same order.
      await pass();
      expect(stops()).toHaveLength(4);
      for (const { browser, order } of stops()) expect(order).toBe(first.get(browser));
      answers(6200);
      await pass();
      expect(await running()).toEqual([]);
      controller.mockClear();
      await pass();
      expect(stops()).toEqual([]);
      // Stopped once more, nothing new is said.
      await only("stop", person.address);
      await pass();
      expect(stops()).toEqual([]);
      await only("resume", person.address);
      await pass();
      expect(stops()).toHaveLength(2);
      for (const stop of stops()) {
        expect(stop).toMatchObject({ stopped: false });
        expect(BigInt(stop.order)).toBeGreaterThan(BigInt(first.get(stop.browser)!));
      }
      expect(await person.open()).toEqual({ url: page });
      expect(await other.open()).toEqual({ url: page });
    } finally {
      controller.mockImplementation(usual);
    }
  });

  it("keeps somebody out whose browser no machine hands back, and lets a later word win", async () => {
    const person = await resident();
    const { browser } = (await browsersOf(person))[0]!;
    const usual = controller.getMockImplementation()!;
    const stops = () => calls("/stop").map((call) => call.body as { stopped: boolean });
    try {
      // A service from before this order refuses it, and one that is away says nothing.
      for (const silent of [async () => ({ error: "bad request" }), async () => undefined]) {
        controller.mockImplementation(async (call) =>
          call.path === "/end" ? { ended: true } : silent(),
        );
        await only("stop", person.address);
        controller.mockClear();
        await pass();
        expect(calls("/end")).toHaveLength(1);
        expect(stops()).toHaveLength(1);
        expect(await person.open()).toEqual({ notEntitled: true });
        // After a minute it is the operator's to look at, and asked less often.
        f.now = new Date(+f.now + 60_000);
        await pass();
        expect(stops()).toHaveLength(2);
        await pass();
        expect(stops()).toHaveLength(2);
        f.now = new Date(+f.now + 30_000);
        await pass();
        expect(stops()).toHaveLength(3);
        expect(await only("list")).toMatchObject({
          stillRunning: [{ browser, since: expect.any(Date) }],
        });
        controller.mockImplementation(usual);
        await only("resume", person.address);
        await pass();
        expect(await person.open()).toEqual({ url: page });
      }
      // Resumed while the stop is on its way: its answer closes nothing.
      let resumed: Promise<unknown> | undefined;
      controller.mockImplementation(async (call) => {
        if (call.path === "/stop" && call.body.stopped) {
          await (resumed ??= only("resume", person.address));
          return { stopped: true, sessionsEndedMs: 1, handedBackMs: 2 };
        }
        return usual(call);
      });
      await only("stop", person.address);
      controller.mockClear();
      await pass();
      await pass();
      expect(resumed).toBeDefined();
      expect(stops().at(-1)).toMatchObject({ stopped: false });
      expect(await person.open()).toEqual({ url: page });
      expect(await only("list")).toMatchObject({ stopped: [], stillRunning: [] });
    } finally {
      controller.mockImplementation(usual);
    }
  });

  it("says of each browser whose it is, without saying who that is", async () => {
    const [person, other] = [await resident(), await resident()];
    const whose = (call: { body: object }) => (call.body as { person?: string }).person;
    expect(await person.open()).toEqual({ url: page });
    const said = new Set([...calls("/first"), ...calls("/open")].map(whose));
    expect(said).toEqual(new Set([(await person.row())!.id, (await other.row())!.id]));
    for (const one of said) {
      expect(one).toMatch(/^[A-Za-z0-9_-]{1,128}$/u);
      expect([person.account.id, person.address, other.account.id]).not.toContain(one);
    }
  });

  it("stops everybody and lets nobody in, and keeps who was stopped before", async () => {
    const [person, bad] = [await resident(), await resident()];
    const next = await guest();
    await only("invite", "14", next.address);
    await only("stop", bad.address);
    const running = [person, bad].map(async (one) => (await browsersOf(one))[0]!.browser);
    expect(await only("pause")).toMatchObject({
      paused: true,
      taken: 2,
      browsers: (await Promise.all(running)).sort(),
    });
    await pass();
    expect(calls("/end")).toHaveLength(2);
    expect(await person.word()).toBe("unavailable");
    expect(await person.open()).toEqual({ notEntitled: true });
    expect(await next.enter()).toMatchObject({ access: "full" });
    // Resumed while everybody is paused: paused like everybody.
    await only("resume", bad.address);
    expect(await bad.open()).toEqual({ notEntitled: true });
    await only("stop", bad.address);
    await only("unpause");
    expect(await person.open()).toEqual({ url: page });
    expect(await next.enter()).toMatchObject({ access: "ready" });
    expect(await bad.open()).toEqual({ notEntitled: true });
    expect(await bad.word()).toBe("stopped");
  });

  it("holds everybody from the moment the brake is said, and says who is left", async () => {
    const [first, second] = [await resident(), await resident()];
    const { account: buyer } = await f.buy();
    // As if it had broken off right after its first word: nobody has been gone through.
    const say = (paused: boolean) =>
      db.updateTable("admissionSettings").set({ paused }).where("what", "=", "browser").execute();
    await say(true);
    for (const person of [first, second]) {
      expect(await person.open()).toEqual({ notEntitled: true });
      expect(await person.word()).toBe("unavailable");
    }
    // Whoever has a Cloud Computer notices nothing.
    expect(await cloud.browsers.ofAccount(buyer.id)).toMatchObject({ browserOnly: false });
    await say(false);
    expect(await first.open()).toEqual({ url: page });

    // One who can't be written holds up nobody behind them, and is named.
    const ids = new Map<Guest, string>();
    for (const person of [first, second]) ids.set(person, (await person.row())!.id);
    const [stuck, other] = [first, second].sort((a, b) => (ids.get(a)! < ids.get(b)! ? -1 : 1));
    const one = sql.lit(ids.get(stuck!)!);
    const refused = async (word: "pause" | "unpause") => {
      await sql`create function public.refuse_example() returns trigger language plpgsql as
        $$ begin raise exception 'no'; end $$`.execute(db);
      await sql`create trigger refuse before update on cloud_computers for each row
        when (new.id = ${one}) execute function public.refuse_example()`.execute(db);
      try {
        await expect(only(word)).rejects.toMatchObject({
          code: "unavailable",
          message:
            `NOT DONE for 1 of 2: ${stuck!.account.id}. Say it again` +
            (word === "pause" ? ", or stop each of them" : ""),
        });
      } finally {
        await sql`drop function public.refuse_example() cascade`.execute(db);
      }
    };
    await refused("pause");
    expect((await other!.row())!.state).toBe("suspended");
    expect((await stuck!.row())!.state).toBe("active");
    expect(await stuck!.open()).toEqual({ notEntitled: true });
    expect(await only("pause")).toMatchObject({ paused: true });
    expect((await stuck!.row())!.state).toBe("suspended");
    await pass();
    await refused("unpause");
    expect(await other!.open()).toEqual({ url: page });
    expect(await stuck!.open()).toEqual({ notEntitled: true });
    await only("unpause");
    expect(await stuck!.open()).toEqual({ url: page });
  });

  it("deletes the browsers and everything in them at the person's word", async () => {
    const [person, other] = [await resident(), await resident()];
    const { id } = (await person.row())!;
    await operator("browser-limit", id, "2");
    await person.ask("POST", "browsers", { key: randomUUID(), name: "Doctor" });
    const allocations = (await browsersOf(person)).map((one) => one.allocation);
    const taken = async () =>
      ((await only("list")) as { settings: { taken: number } }).settings.taken;
    expect(await taken()).toBe(2);
    // Only said in full.
    expect(await person.ask("POST", "delete", {})).toMatchObject({ error: expect.anything() });
    expect(await person.word()).toBe("ready");

    const gone = { access: "deleting", canDelete: false };
    expect(await person.ask("POST", "delete", { everything: true })).toMatchObject(gone);
    expect(await person.ask("POST", "delete", { everything: true })).toMatchObject(gone);
    expect(await person.open()).toEqual({ closed: true });
    // Its exit is nobody's while the browser may still use it.
    await billing();
    expect(await exitsOf(person)).toHaveLength(1);
    // Nor is its place free while it still runs.
    expect(await taken()).toBe(2);
    await pass();
    expect(await taken()).toBe(1);
    // The one that never ran has nothing at the browser service.
    expect(calls("/close").map((call) => call.body)).toEqual([
      { browser: expect.any(String), allocation: expect.toBeOneOf(allocations) },
    ]);
    expect(await person.word()).toBe("invitation");
    expect(await browsersOf(person)).toMatchObject([{ state: "closed" }, { state: "closed" }]);
    const [used] = await exitsOf(person);
    await billing();
    expect(await exitsOf(person)).toEqual([]);
    // Given out again only with a new password.
    expect(await cloud.secondEgress.list()).toContainEqual(
      expect.objectContaining({ id: used!.id, computerId: null, needsRotation: true }),
    );
    // Nor is the name kept that the person gave it.
    expect((await browsersOf(person)).map((one) => one.name)).toEqual([null, null]);
    expect(await other.open()).toEqual({ url: page });
    expect(await exitsOf(other)).toHaveLength(1);
  });

  it("goes with the Account", async () => {
    const person = await resident();
    const { id } = (await person.row())!;
    await db.deleteFrom("users").where("id", "=", person.account.id).execute();
    await pass();
    expect(calls("/close")).toHaveLength(1);
    await billing();
    const state = await db
      .selectFrom("cloudComputerBrowsers")
      .select("state")
      .where("computerId", "=", id)
      .execute();
    expect(state).toEqual([{ state: "closed" }]);
    expect(await cloud.secondEgress.assigned([id])).toEqual(new Set());
    expect(await db.selectFrom("admissions").selectAll().execute()).toEqual([]);
    expect(await only("list")).toMatchObject({ settings: { taken: 0 }, in: [], deleting: [] });
  });

  it("gives a person what the Account knows of them, and of nobody else", async () => {
    const [person, other] = [await resident(), await resident()];
    const data = await person.ask("GET", "data");
    expect(data).toEqual({
      madeAt: expect.any(String),
      account: {
        address: person.address,
        name: "Cloud tester",
        since: expect.any(String),
        signsInWith: [],
      },
      place: {
        waitingSince: null,
        invitedAt: expect.any(String),
        invitedUntil: expect.any(String),
        cameInAt: expect.any(String),
        agreedToTerms: terms,
        endsAt: expect.any(String),
      },
      stoppedAt: null,
      orders: [],
      browsers: [
        {
          id: (await browsersOf(person))[0]!.browser,
          main: true,
          name: null,
          createdAt: expect.any(String),
          connectsFrom: "US",
          deleted: false,
          deletedAt: null,
        },
      ],
      signedInApps: [
        { name: "Example Browser", since: expect.any(String), until: expect.any(String) },
      ],
      notInThisFile: expect.stringContaining("bookmarks"),
    });
    expect(JSON.stringify(data)).not.toContain(other.account.id);
  });

  it("shows the operator who has what", async () => {
    const [person, bad] = [await resident(), await resident()];
    const { id } = (await person.row())!;
    await only("stop", bad.address);
    f.now = new Date(+f.now + 1000);
    await only("invite", "3", "friend@gmail.com", "friend@gmail.com");
    // Somebody nobody has seen yet, stopped before they come.
    await only("invite", "3", "never@gmail.com", "never@gmail.com");
    await only("stop", "never@gmail.com");
    const day56 = (await person.ask("GET", "access")).endsAt;
    expect(Math.round((Date.parse(day56) - +f.now) / day)).toBe(56);
    const endsAt = new Date(+f.now + 7 * day);
    endsAt.setUTCHours(0, 0, 0, 0);
    await only("until", person.address, endsAt.toISOString().slice(0, 10));
    expect(await only("list")).toEqual({
      settings: { places: 100, browsersEach: 1, days: 56, terms, paused: false, taken: 2 },
      in: [
        {
          address: person.address,
          accountId: person.account.id,
          computerId: id,
          since: expect.any(Date),
          browsers: 1,
          browserLimit: 1,
          state: "in",
          endsAt,
        },
        expect.objectContaining({ address: bad.address, state: "off" }),
      ],
      endingSoon: [{ what: "browser", address: person.address, endsAt }],
      asOf: f.now,
      giftDates: [],
      giftsToTakeBack: [],
      giftsToDelete: [],
      stopped: [
        { address: bad.address, since: expect.any(Date) },
        { address: "never@gmail.com", since: expect.any(Date) },
      ],
      invited: [
        { address: "friend@gmail.com", until: expect.any(Date) },
        { address: "never@gmail.com", until: expect.any(Date) },
      ],
      waiting: [],
      waitingForComputer: [],
      deleting: [],
      stillRunning: [
        {
          browser: (await browsersOf(bad))[0]!.browser,
          computerId: (await bad.row())!.id,
          since: expect.any(Date),
        },
      ],
    });
    // Named by hand, and nothing ends by itself.
    await only("until", person.address, "never");
    expect(await only("list")).toMatchObject({ endingSoon: [] });
    await expect(only("until", "friend@gmail.com", "never")).rejects.toMatchObject(none);
    f.now = new Date(+f.now + 200 * day);
    await billing();
    expect(await person.row()).toMatchObject({ state: "active" });
    f.now = new Date();
    const folder = mkdtempSync(join(tmpdir(), "browser-only-"));
    try {
      const file = join(folder, "people");
      writeFileSync(file, "one@gmail.com one@gmail.com\n\ntwo@gmail.com two@gmail.com\n");
      expect(await only("invite", "3", `@${file}`)).toHaveLength(2);
      writeFileSync(file, "\n");
      await expect(only("invite", "3", `@${file}`)).rejects.toMatchObject({ code: "bad_request" });
    } finally {
      rmSync(folder, { recursive: true });
    }
    for (const wrong of [
      ["set", "-1", "1", "56"],
      ["set", "1", "9", "56"],
      ["set", "1", "1", "0"],
      ["set", "1", "1"],
      ["terms", "two words"],
      ["until", person.address, "soon"],
      ["invite", "0", "friend@gmail.com"],
      ["invite", "14"],
      ["invite", "14", "nobody"],
      ["stop"],
      ["pause", "now"],
      ["else"],
      [],
    ])
      await expect(only(...wrong), wrong.join(" ")).rejects.toThrow();
    await expect(only("stop", "nobody@example.test")).rejects.toMatchObject(none);
    await expect(only("delete", "friend@gmail.com")).rejects.toMatchObject(none);
  });

  it("asks a new person to sign in under the app's own name", async () => {
    const { location } = await app.authorize(undefined, computerApp);
    const read = async (query: string) =>
      (
        await f.http({
          method: "GET",
          url: `/sign-in${query}`,
          headers: { accept: "text/html", host: f.publicOrigin.host },
        })
      ).body;
    const asked = await read(location.search);
    expect(asked).toContain("Sign in to Example Browser");
    expect(asked).toContain("New here? This makes one.");
  });
});
