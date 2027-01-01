import { createHash, randomUUID } from "node:crypto";
import {
  accountCloudComputerCheckoutPath,
  accountCloudComputersPath,
} from "@opensteer/control-plane-protocol";
import { opensteerAccountNativeOAuthClients } from "@opensteer/core";
import { sql } from "kysely";
import { beforeEach, expect, it, vi } from "vitest";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import * as migration from "./browser-signup-migration.js";
import { CloudComputerStore } from "./store.js";
import { runCloudComputerOperator } from "./operator.js";
import { fleetOf, firstFleet, publicFleet, secondFleet } from "./browser-fleet.js";
import { issueCloudBrowser, type ControllerRequest } from "./cloud-browser.js";
import { ensureBrowserApps } from "./browser-app.js";
import { browserAppSignIn, computerApp } from "./browser-app.test-support.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";

const consent = { terms: "2026-12-31.2", adult: true, usResident: true } as const;
const form = {
  action: "signup",
  terms: consent.terms,
  adult: "yes",
  usResident: "yes",
  agree: "yes",
};

integration("public browser admission", () => {
  const page = "https://r1.h1.browsers.example/source/slot-3/?door=example";
  const service = () =>
    vi.fn(async (call: ControllerRequest): Promise<unknown> => {
      if (call.path === "/exit") return { exit: call.body.exit, applies: "next-start", version: 1 };
      if (call.path === "/end") return { ended: true };
      if (call.path === "/close") return { closed: true, ms: 1 };
      if (call.path === "/stop")
        return call.body.stopped ? { stopped: true, handedBackMs: 2 } : { stopped: false };
      if (call.path === "/first" && call.body.agentWho) return { provisioned: true };
      return { url: page, bound: true };
    });
  const first = service(),
    second = service(),
    third = service();
  const f = cloudComputerFixture({
    sales: "closed",
    snapshotCapacity: 2,
    maxConnections: 10,
    browserApps: [computerApp],
    browserWaitingLimit: 0,
    workspaces: {
      views: async () => new Map(),
      change: async () => {},
      browserController: first,
      secondBrowserController: second,
      publicBrowserController: third,
    },
  });
  const { database: db, cloud } = f;
  const door = cloud.browserOnly;
  const app = browserAppSignIn(f, computerApp);
  const configure = (
    places: number,
    perHour: number,
    publicOpen = true,
    terms: string = consent.terms,
  ) =>
    db
      .updateTable("browserSignupSettings")
      .set({ publicOpen, places, perHour, terms })
      .where("what", "=", "browser")
      .execute();
  const pass = async () => {
    const errors: unknown[] = [];
    const findings: unknown[] = [];
    await cloud.reconcileBilling((e) => errors.push(e), {
      notReadyAfterMs: 60_000,
      onFinding: (finding) => findings.push(finding),
    });
    expect(errors).toEqual([]);
    return findings;
  };
  beforeEach(async () => {
    await f.directory.ensureOfficialNativeClients({ clients: opensteerAccountNativeOAuthClients });
    await ensureBrowserApps(db, f.publicOrigin, [computerApp]);
    door.takeRefusals();
    for (const port of [first, second, third]) port.mockClear();
  });

  async function person(provider: "apple" | "google" = "google", subject = randomUUID()) {
    const account = await f.createAccount();
    const id = account.id;
    await db
      .insertInto("authAccounts")
      .values({
        id: randomUUID(),
        userId: id,
        accountId: subject,
        providerId: provider,
        createdAt: f.now,
        updatedAt: f.now,
      })
      .execute();
    const session = await db
      .updateTable("authSessions")
      .set({ signInProvider: provider })
      .where("userId", "=", id)
      .returning("id")
      .executeTakeFirstOrThrow();
    const { token } = await f.portalSessions.signIn({
      accountId: id,
      accountSessionId: session.id,
    });
    const headers = {
      cookie: `__Host-opensteer.portal=${encodeURIComponent(token)}`,
      host: f.portalOrigin.host,
      origin: f.portalOrigin.origin,
    };
    return {
      id,
      account,
      subject,
      deleteAccount: (confirm: string) =>
        f.app.inject({
          method: "POST",
          url: "/account/delete",
          headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
          payload: new URLSearchParams({ confirm }).toString(),
        }),
      get: (url = "/browser") => f.app.inject({ url, headers }),
      post: (fields: Record<string, string> = form, from = "203.0.113.9") =>
        f.app.inject({
          method: "POST",
          url: "/browser",
          headers: {
            ...headers,
            "x-forwarded-for": from,
            "content-type": "application/x-www-form-urlencoded",
          },
          payload: new URLSearchParams({ account: id, ...fields }).toString(),
        }),
      join: () => door.signup(id, provider, consent),
      access: () => door.access(id),
    };
  }

  const operator = (store: CloudComputerStore, places: number) =>
    runCloudComputerOperator(store, [
      "browser-only",
      "signup",
      "open",
      String(places),
      "10",
      consent.terms,
    ]);

  const withoutPublic = () => {
    const { publicBrowserController: _, ...workspaces } = f.cloudOptions.workspaces!;
    return new CloudComputerStore(db, { ...f.cloudOptions, workspaces });
  };

  async function drain() {
    f.now = new Date(Math.max(+f.now, Date.now()) + 2000);
    await cloud.browsers.drain();
  }

  it("keeps the line at zero without the public service and resumes only on its own service", async () => {
    const old = withoutPublic();
    await expect(operator(old, 1)).rejects.toMatchObject({ code: "conflict" });
    await operator(old, 0);
    const p = await person();
    expect(await old.browserOnly.signup(p.id, "google", consent)).toBe(true);
    await configure(1, 10);
    await old.browserOnly.promote();
    expect(await p.access()).toMatchObject({ waiting: true, number: 1 });
    await operator(cloud, 1);
    await door.promote();
    const computer = await cloud.browsers.ofAccount(p.id);
    expect(computer?.deploymentId).toMatch(/^browser-only:p-/u);
    expect(await old.browserOnly.access(p.id)).toMatchObject({ access: "unavailable" });
    expect(await old.browsers.open(computer!.deploymentId!, null)).toHaveProperty("waiting");
    expect(await cloud.browsers.open(computer!.deploymentId!, null)).toEqual({ url: page });
    expect(third.mock.calls.map(([c]) => c.path)).toEqual(["/first", "/agent"]);
    await door.delete(p.id);
    await old.browsers.drain();
    expect(await door.counts()).toMatchObject({ peopleIn: 1 });
    await drain();
    expect(await door.counts()).toMatchObject({ peopleIn: 0 });
    expect(third.mock.calls.at(-1)![0].path).toBe("/close");
    expect(second).not.toHaveBeenCalled();
    expect(first).not.toHaveBeenCalled();
  });

  it("keeps Cloud Computer guests on their original service", async () => {
    const p = await person();
    const { id } = await cloud.give(p.id);
    await door.agree(p.id, "prior", f.now);
    const deploymentId = f.identity.deploymentId;
    await db.transaction().execute(async (tx) => {
      await tx
        .updateTable("cloudComputers")
        .set({ deploymentId, bootCompletedAt: f.now, bootstrapReceiptAt: f.now })
        .where("id", "=", id)
        .execute();
      await issueCloudBrowser(tx, id, deploymentId);
    });
    await cloud.fleetEgress.import({
      endpointId: randomUUID(),
      username: "test",
      password: "dummy",
      country: "US",
      requiresCleartextAuth: false,
    });
    await operator(cloud, 2);
    expect(await p.join()).toBe(false);
    expect(await door.counts()).toMatchObject({ peopleIn: 0, waiting: 0 });
    const { access_token: token } = await app.signIn(p.account);
    expect(await app.ask("POST", "open", app.bearer(token))).toEqual([200, { url: page }]);
    expect(first.mock.calls.map(([call]) => call.path)).toEqual(["/exit", "/first"]);
    expect(second).not.toHaveBeenCalled();
    expect(third).not.toHaveBeenCalled();
  });

  it("routes opens, ends, stops, resumes and deletion independently of the other services", async () => {
    const invited = await person(),
      fresh = await person();
    await door.terms("prior");
    await door.set(1, 1, 56);
    await door.invite([invited.id], 7);
    await door.enter(invited.id, "prior");
    const endpointId = randomUUID();
    await cloud.secondEgress.import({
      endpointId,
      username: "example",
      password: "dummy",
      country: "US",
      requiresCleartextAuth: false,
    });
    await operator(cloud, 1);
    expect(await fresh.join()).toBe(true);
    expect(await door.counts()).toMatchObject({ newLastHour: 1, peopleIn: 1, waiting: 0 });
    const openFor = async (p: typeof fresh) => {
      const { access_token: token } = await app.signIn(p.account);
      return (browserId?: string) =>
        app.ask("POST", "open", app.bearer(token), { proof: "p".repeat(43), browserId });
    };
    const legacy = await openFor(invited),
      open = await openFor(fresh);
    expect(await legacy()).toEqual([200, { url: page }]);
    expect(second.mock.calls.map(([c]) => c.path)).toEqual(["/exit", "/first"]);
    expect(second.mock.calls[1]![0].body).toMatchObject({
      login: { proxy: endpointId, username: "example", password: "dummy" },
    });
    third.mockResolvedValueOnce({ waiting: "full" });
    expect(await open()).toEqual([200, { waiting: "full", retryAfterMs: 5000 }]);
    expect(await open()).toEqual([200, { url: page }]);
    expect(await open()).toEqual([200, { url: page }]);
    const row = await db
      .selectFrom("cloudComputers")
      .select(["id", "deploymentId"])
      .where("accountId", "=", fresh.id)
      .executeTakeFirstOrThrow();
    expect(await cloud.browsers.fleetOfComputer(row.id)).toBe(publicFleet);
    expect(third.mock.calls[0]![0].body).toMatchObject({ person: row.id });
    expect(() => cloud.egressOf(publicFleet)).toThrow();
    await expect(cloud.secondEgress.assign(row.id, endpointId)).rejects.toMatchObject({
      code: "not_found",
    });
    await cloud.browsers.setLimit(row.id, 2);
    const further = await cloud.browsers.make(row.deploymentId!, {
      key: randomUUID(),
      name: "Other",
    });
    if (!("browser" in further)) throw new Error("Missing further browser");
    const extra = further.browser.browserId;
    expect(extra).toMatch(/^x-p-/u);
    expect(await open(extra)).toEqual([200, { url: page }]);
    await cloud.browsers.erase(row.deploymentId!, extra);
    await drain();
    expect(third.mock.calls.map(([c]) => c)).toContainEqual({
      path: "/close",
      body: { browser: extra, allocation: expect.any(String) },
    });
    expect(await door.stopByAccountId(fresh.id, `${fresh.id}@example.test`)).toMatchObject({
      status: "stopped",
    });
    await drain();
    expect(await open()).toEqual([200, { notEntitled: true }]);
    expect(await legacy()).toEqual([200, { url: page }]);
    await door.stop(fresh.id, false);
    await drain();
    await cloud.setAccountStopped(fresh.id, true);
    await drain();
    await cloud.setAccountStopped(fresh.id, false);
    await drain();
    expect(third.mock.calls.flatMap(([c]) => (c.path === "/stop" ? [c.body.stopped] : []))).toEqual(
      [true, false, true, false],
    );
    expect(third.mock.calls.some(([c]) => c.path === "/end")).toBe(true);
    await door.delete(fresh.id);
    await drain();
    await f.directory.deleteAccount(
      fresh.id,
      await f.directory.beginAccountDeletion(fresh.id),
      (tx, id) => door.deleting(tx, id),
    );
    await door.sweep();
    expect(await door.counts()).toMatchObject({ peopleIn: 0 });
    expect(third.mock.calls.filter(([c]) => c.path === "/close")).toHaveLength(2);
    expect(await legacy()).toEqual([200, { url: page }]);
    await door.stop(invited.id, true);
    await drain();
    await door.stop(invited.id, false);
    await drain();
    await door.delete(invited.id);
    await drain();
    expect(second.mock.calls.map(([c]) => c.path)).toContain("/close");
    for (const [controller, fleet] of [
      [first, firstFleet],
      [second, secondFleet],
      [third, publicFleet],
    ] as const)
      for (const [call] of controller.mock.calls) {
        expect("browser" in call.body && fleetOf(call.body.browser)).toBe(fleet);
        if (fleet === publicFleet) {
          expect(call.body).not.toHaveProperty("login");
          expect(call.body).not.toHaveProperty("exit");
          expect(["/first", "/open", "/end", "/stop", "/close"]).toContain(call.path);
        }
      }
    expect(first).not.toHaveBeenCalled();
  });

  it("starts on the installed browser schema without changing its ledger, lock or people", async () => {
    expect(Object.keys(migration)).toEqual(["browserSignupSql"]);
    expect(createHash("sha256").update(migration.browserSignupSql).digest("hex")).toBe(
      "ee9dffd0e6c10c5595376e967108aaa0a24296a3453a3cb7d92de4f65d47512c",
    );
    await operator(cloud, 0);
    const a = await person(),
      b = await person("apple");
    await a.join();
    await b.join();
    const identity = await db
      .selectFrom("authAccounts")
      .select("id")
      .where("userId", "=", a.id)
      .executeTakeFirstOrThrow();
    await db
      .insertInto("browserStopActors")
      .values({ accountId: a.id, provider: "google", identityId: identity.id })
      .execute();
    const snapshot = async () =>
      (
        await sql`select
      (select jsonb_agg(m) from browser_schema_migrations m) as ledger,
      (select jsonb_agg(l) from browser_schema_lock l) as lock,
      (select jsonb_agg(s) from browser_signup_settings s) as settings,
      (select jsonb_agg(q order by ticket) from browser_signup_line q) as line,
      (select jsonb_agg(a) from browser_stop_actors a) as actors`.execute(db)
      ).rows;
    const before = await snapshot();
    expect(before).toMatchObject([
      {
        ledger: [{ name: "browser_signup_v1" }],
        lock: [{ id: 1 }],
        line: [{ accountId: a.id }, { accountId: b.id }],
      },
    ]);
    await migrateControlPlaneToLatest(db);
    expect(await snapshot()).toEqual(before);
  });

  it("returns only the signed-in person's place and terms in their data", async () => {
    await operator(cloud, 0);
    const a = await person(),
      b = await person("apple");
    await a.join();
    await b.join();
    const { access_token: token } = await app.signIn(b.account);
    const [status, data] = await app.ask("GET", "data", app.bearer(token));
    expect(status).toBe(200);
    expect(data).toMatchObject({
      place: { number: 2, waitingSince: expect.any(String), agreedToTerms: consent.terms },
    });
    expect(JSON.stringify(data)).not.toContain(a.id);
    await a.post({ action: "leave" });
    expect((await door.data(b.id)).place).toMatchObject({ number: 1 });
    await b.post({ action: "leave" });
    expect((await door.data(b.id)).place).toBeNull();
  });

  it("requires both legacy counts before switching to signup", async () => {
    const old = new CloudComputerStore(db, {
      ...f.cloudOptions,
      config: { ...f.cloudOptions.config, browserWaitingLimit: 10 },
    }).browserOnly;
    const a = await person(),
      b = await person(),
      c = await person();
    await old.terms("prior");
    await old.set(2, 1, 56);
    await old.wait(a.id, true);
    await old.wait(b.id, true);
    await old.wait(c.id, true);
    await old.invite([a.id], 7);
    const change = (...extra: string[]) =>
      runCloudComputerOperator(cloud, [
        "browser-only",
        "signup",
        "closed",
        "0",
        "5",
        consent.terms,
        ...extra,
      ]);
    await expect(change()).rejects.toThrow("--drop-legacy=1,2");
    expect((await a.access()).access).toBe("invited");
    expect((await b.access()).waiting).toBe(true);
    await old.wait(c.id, false);
    await expect(change("--drop-legacy=1,2")).rejects.toThrow("--drop-legacy=1,1");
    await expect(change("--drop-legacy=0,1")).rejects.toThrow("--drop-legacy=1,1");
    await change("--drop-legacy=1,1");
    expect((await a.access()).access).toBe("invitation");
    expect((await b.access()).waiting).toBe(false);
    await change();
  });

  it("preserves places across closing and requires an exact count to discard them on new terms", async () => {
    await operator(cloud, 0);
    const a = await person(),
      b = await person("apple");
    await a.join();
    await b.join();
    const change = (terms: string, ...extra: string[]) =>
      runCloudComputerOperator(cloud, [
        "browser-only",
        "signup",
        "closed",
        "0",
        "5",
        terms,
        ...extra,
      ]);
    await expect(change("new")).rejects.toThrow("--drop-waiting=2");
    expect(await door.signupOffer()).toMatchObject({ open: true, terms: consent.terms });
    await change(consent.terms);
    expect((await b.access()).number).toBe(2);
    await a.post({ action: "leave" });
    await expect(change("new", "--drop-waiting=2")).rejects.toThrow("--drop-waiting=1");
    expect((await b.access()).number).toBe(1);
    await change("new", "--drop-waiting=1");
    expect(await db.selectFrom("browserSignupLine").selectAll().execute()).toEqual([]);
    await operator(cloud, 0);
    expect((await b.access()).waiting).toBe(false);
  });

  it("cleans up accounts deleted by an earlier program at startup and on the daily pass", async () => {
    await configure(0, 10);
    const people = [await person(), await person(), await person()];
    for (const p of people) {
      await p.join();
      const identity = await db
        .selectFrom("authAccounts")
        .select("id")
        .where("userId", "=", p.id)
        .executeTakeFirstOrThrow();
      await db
        .insertInto("browserStopActors")
        .values({ accountId: p.id, provider: "google", identityId: identity.id })
        .execute();
    }
    const ids = async () =>
      Promise.all(
        (["browserSignupLine", "browserStopActors"] as const).map(async (table) =>
          (await db.selectFrom(table).select("accountId").execute()).map((r) => r.accountId).sort(),
        ),
      );
    const oldDelete = async (index: number) =>
      db.deleteFrom("users").where("id", "=", people[index]!.id).execute();
    await door.stop(people[0]!.id, true);
    await oldDelete(0);
    await migrateControlPlaneToLatest(db);
    const remaining = people
      .slice(1)
      .map((p) => p.id)
      .sort();
    expect(await ids()).toEqual([remaining, remaining]);
    const held = await db.selectFrom("stoppedPeople").selectAll().executeTakeFirstOrThrow();
    expect(held.accountId).toBeNull();
    expect(held.knownBy).toHaveLength(2);
    expect(JSON.stringify(held)).not.toContain(people[0]!.subject);
    const worker = f.createBillingStore().browserOnly;
    await worker.sweepSignup();
    await oldDelete(1);
    f.now = new Date(+f.now + 86_400_001);
    await worker.sweepSignup();
    expect(await ids()).toEqual([[people[2]!.id], [people[2]!.id]]);
  });

  it("requires the portal session to record a provider even for an account with one link", async () => {
    const p = await person();
    await configure(1, 1);
    await db
      .updateTable("authSessions")
      .set({ signInProvider: null })
      .where("userId", "=", p.id)
      .execute();
    expect((await p.get()).body).toContain("Continue with Google");
    await p.post();
    expect(await door.counts()).toMatchObject({ peopleIn: 0, waiting: 0 });
  });

  it("deletes an active browser with the account and fills its place after the receipt", async () => {
    const a = await person(),
      b = await person("apple");
    await configure(1, 2);
    await a.join();
    await b.join();
    const { access_token: token } = await app.signIn(a.account);
    expect(await app.ask("POST", "open", app.bearer(token), { proof: "p".repeat(43) })).toEqual([
      200,
      { url: page },
    ]);
    const before = await a.get("/account/delete");
    const confirm = /name="confirm" value="([^"]+)"/u.exec(before.body)![1]!;
    const deleted = await a.deleteAccount(confirm);
    expect(deleted.statusCode).toBe(200);
    expect(deleted.body).toContain("Your cloud browser is being deleted too.");
    await pass();
    expect(await b.access()).toMatchObject({ number: 1 });
    await drain();
    await pass();
    expect(third.mock.calls.map(([c]) => c.path)).toContain("/close");
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(await b.access()).toMatchObject({ access: "ready" });
    expect(await door.counts()).toMatchObject({ peopleIn: 1, newLastHour: 2, waiting: 0 });
  });

  it("requires current consent and the verified session's real provider link", async () => {
    const p = await person("apple");
    expect(await p.join()).toBe(false);
    await configure(5, 5);
    const page = await p.get();
    expect(page.body).toContain("Join Example Browser");
    expect(page.body).not.toContain("personal Gmail");
    for (const key of ["adult", "usResident", "agree", "terms"]) {
      expect((await p.post({ ...form, [key]: "" })).statusCode).toBe(400);
    }
    await p.post({ ...form, terms: "old" });
    await p.post({ action: "join" });
    expect(await door.signup(p.id, "google", consent)).toBe(false);
    await db.updateTable("users").set({ emailVerified: false }).where("id", "=", p.id).execute();
    expect(await p.join()).toBe(false);
    expect(await door.counts()).toMatchObject({ peopleIn: 0, waiting: 0 });
    await db.updateTable("users").set({ emailVerified: true }).where("id", "=", p.id).execute();
    expect((await p.post()).statusCode).toBe(303);
    expect((await p.get()).body).toContain("You&#39;re in");
    expect(await p.access()).toMatchObject({ access: "ready", canDelete: true });
    expect(await door.takeRefusals()).toBeGreaterThan(0);
  });

  it("admits from the website with sales closed and cannot sell, resume or provision a computer", async () => {
    await configure(1, 1);
    const p = await person();
    expect((await p.post()).statusCode).toBe(303);
    expect(await p.access()).toMatchObject({ access: "ready" });
    const row = await db
      .selectFrom("cloudComputers")
      .selectAll()
      .where("accountId", "=", p.id)
      .executeTakeFirstOrThrow();
    expect(row.browserOnly).toBe(true);
    expect(row.tombstonedAt).toBeInstanceOf(Date);
    const listing = await f.requestAs(p.account, "GET", accountCloudComputersPath);
    expect(listing.json()).toMatchObject({ computers: [], offer: null });
    const buy = await f.requestAs(p.account, "POST", accountCloudComputerCheckoutPath, {
      requestId: randomUUID(),
    });
    expect(buy.json()).toMatchObject({ error: { reason: "cloud-computer-sales-not-open" } });
    const start = await f.requestAs(
      p.account,
      "POST",
      `${accountCloudComputersPath}/${row.id}/resume`,
      {},
    );
    expect(start.statusCode).toBe(404);
    await expect(cloud.mutate(row.id, "resume", p.id)).rejects.toMatchObject({ code: "not_found" });
    expect((await cloud.desired()).computers).toEqual([]);
    expect(f.checkout).not.toHaveBeenCalled();
    expect(await door.agreed(p.id)).toBeNull();
  });

  it("keeps old app requests safe, shares the web number, and promotes on the regular pass", async () => {
    await configure(0, 5);
    const p = await person("apple");
    const { access_token: token } = await app.signIn(p.account);
    const ask = (method: "GET" | "POST", path: string, body?: object) =>
      app.ask(method, path, app.bearer(token), body);
    expect(await ask("GET", "access")).toMatchObject([
      200,
      { access: "invitation", signup: { open: true, terms: consent.terms } },
    ]);
    expect(await ask("POST", "enter", { terms: consent.terms })).toMatchObject([
      200,
      { waiting: false },
    ]);
    expect(await ask("POST", "waiting", { join: true })).toMatchObject([200, { waiting: false }]);
    expect(await ask("POST", "enter", consent)).toMatchObject([200, { waiting: true, number: 1 }]);
    const waiting = await p.get();
    expect(waiting.body).toContain("number 1");
    expect(waiting.headers.refresh).toBe("30");
    await configure(1, 5);
    expect(await pass()).toContainEqual({
      event: "account.browser_signup.counts",
      newLastHour: 1,
      peopleIn: 1,
      waiting: 0,
      stopsLastHour: 0,
    });
    expect(await ask("GET", "access")).toMatchObject([200, { access: "ready", waiting: false }]);
    expect((await p.get()).body).toContain("You&#39;re in");
  });

  it("honors both live caps, shut and leave, with a FIFO tie across processes", async () => {
    const [a, b, c, d] = [await person(), await person(), await person(), await person()];
    await configure(2, 1);
    await Promise.all(Array.from({ length: 8 }, () => a.join()));
    await b.join();
    await c.join();
    expect(await b.access()).toMatchObject({ number: 1 });
    expect(await c.access()).toMatchObject({ number: 2 });
    await configure(3, 3, false);
    await pass();
    expect(await a.access()).toMatchObject({ access: "ready" });
    expect(await b.access()).toMatchObject({ number: 1 });
    expect(await d.join()).toBe(false);
    await configure(2, 3);
    const other = f.createBillingStore();
    await Promise.all([other.browserOnly.signup(d.id, "google", consent), pass()]);
    expect(await b.access()).toMatchObject({ access: "ready" });
    expect(await c.access()).toMatchObject({ number: 1 });
    expect(await d.access()).toMatchObject({ number: 2 });
    await c.post({ action: "leave" });
    expect(await d.access()).toMatchObject({ number: 1 });
    await configure(3, 2);
    f.now = new Date(+f.now + 3_599_999);
    await pass();
    expect(await d.access()).toMatchObject({ number: 1 });
    f.now = new Date(+f.now + 1);
    await pass();
    expect(await d.access()).toMatchObject({ access: "ready" });
    expect(await door.counts()).toMatchObject({ newLastHour: 1, peopleIn: 3, waiting: 0 });
  });

  it("frees a deleted place without resetting the hourly cap or the stop on a new address", async () => {
    await configure(1, 1);
    const a = await person("apple");
    const b = await person();
    await a.join();
    await b.join();
    expect(await door.stopByAccountId(a.id, `${a.id}@example.test`)).toMatchObject({
      status: "stopped",
    });
    await door.delete(a.id);
    await cloud.browsers.drain();
    await f.directory.deleteAccount(a.id, await f.directory.beginAccountDeletion(a.id), (tx, id) =>
      door.deleting(tx, id),
    );
    const back = await person("apple", a.subject);
    expect(await back.join()).toBe(false);
    expect(await back.access()).toMatchObject({ access: "stopped" });
    await pass();
    expect(await door.counts()).toEqual({
      newLastHour: 1,
      peopleIn: 0,
      waiting: 1,
      stopsLastHour: 1,
    });
    await configure(1, 2);
    await pass();
    expect(await b.access()).toMatchObject({ access: "ready" });
  });

  it("skips withdrawn consent, stopped or deleted people and invalid provider links", async () => {
    await configure(0, 5);
    const people = [];
    for (let i = 0; i < 5; i++) {
      const p = await person();
      await p.join();
      people.push(p);
    }
    await door.stop(people[0]!.id, true);
    await db.deleteFrom("users").where("id", "=", people[1]!.id).execute();
    await db.deleteFrom("authAccounts").where("userId", "=", people[2]!.id).execute();
    await people[3]!.post({ action: "leave" });
    await configure(2, 5);
    await pass();
    expect(await people[4]!.access()).toMatchObject({ access: "ready" });
    expect(await door.counts()).toMatchObject({ peopleIn: 1, waiting: 0 });
    await configure(0, 5);
    const later = await person();
    await later.join();
    await configure(5, 5, true, "new");
    await pass();
    expect(await later.access()).toMatchObject({ waiting: false, signup: { terms: "new" } });
  });

  it("starts at zero, with the account and deletion pages but no computer, browser or workspace", async () => {
    await configure(0, 10);
    const p = await person();
    expect((await p.post()).statusCode).toBe(303);
    expect(await p.access()).toMatchObject({
      access: "invitation",
      waiting: true,
      number: 1,
      canDelete: false,
    });
    for (const path of ["/account", "/account/delete"])
      expect((await p.get(path)).statusCode).toBe(200);
    expect((await f.requestAs(p.account, "GET", accountCloudComputersPath)).json()).toMatchObject({
      computers: [],
      offer: null,
    });
    await expect(cloud.checkout(p.id, randomUUID())).rejects.toMatchObject({
      reason: "cloud-computer-sales-not-open",
    });
    expect((await cloud.desired()).computers).toEqual([]);
    expect(await db.selectFrom("cloudComputers").select("id").execute()).toHaveLength(0);
    expect(await db.selectFrom("cloudComputerBrowsers").select("browser").execute()).toHaveLength(
      0,
    );
    expect(f.checkout).not.toHaveBeenCalled();
    await f.directory.deleteAccount(p.id, await f.directory.beginAccountDeletion(p.id), (tx, id) =>
      door.deleting(tx, id),
    );
    expect(await door.counts()).toMatchObject({ waiting: 0 });
  });

  it("reads the owner list live, bound to the exact provider identity", async () => {
    const p = await person();
    expect((await p.get("/stop")).statusCode).toBe(404);
    const identity = await db
      .selectFrom("authAccounts")
      .select("id")
      .where("userId", "=", p.id)
      .executeTakeFirstOrThrow();
    await db
      .insertInto("browserStopActors")
      .values({ accountId: p.id, provider: "google", identityId: identity.id })
      .execute();
    expect((await p.get("/stop")).statusCode).toBe(200);
    await db.deleteFrom("browserStopActors").where("accountId", "=", p.id).execute();
    expect((await p.get("/stop")).statusCode).toBe(404);
  });

  it("accepts 200 simultaneous applications at the live caps and leaves room for a stop and sign-in", async () => {
    await configure(12, 10);
    const other = await person();
    const people: Awaited<ReturnType<typeof person>>[] = [];
    for (let i = 0; i < 200; i++) people.push(await person(i % 2 ? "google" : "apple"));
    const started = performance.now();
    let pending = true;
    let askedAgain = 0;
    // Nobody waits longer than five seconds for their turn. On a slow machine the last ones are
    // asked to try again, with nothing begun for them, and press again: everybody gets in, once.
    const applyAll = async () => {
      const answered: { code: number; ms: number }[] = [];
      let turn = people.map((p, i) => ({ p, from: `198.51.100.${i + 1}` }));
      for (let round = 1; turn.length > 0 && round <= 6; round++) {
        const answers = await Promise.all(
          turn.map(async (one) => {
            const r = await one.p.post(form, one.from);
            return { one, r, ms: performance.now() - started };
          }),
        );
        const again = answers.filter(({ r }) => r.statusCode === 503);
        for (const { r } of again) expect(r.headers["retry-after"]).toBe("5");
        if (round === 1) {
          const ids = new Set<string | null>(again.map(({ one }) => one.p.id));
          for (const table of ["browserSignupLine", "cloudComputers"] as const) {
            const rows = await db.selectFrom(table).select("accountId").execute();
            expect(rows.filter((row) => ids.has(row.accountId))).toEqual([]);
          }
        }
        for (const { r, ms } of answers)
          if (r.statusCode !== 503) answered.push({ code: r.statusCode, ms });
        askedAgain += again.length;
        turn = again.map(({ one }) => one);
      }
      expect(turn).toHaveLength(0);
      return answered;
    };
    const joins = applyAll().finally(() => (pending = false));
    // Observe the age of transactions holding the signup settings row on another connection.
    const observe = async () => {
      let oldest = 0,
        samples = 0;
      while (pending) {
        const { rows } = await sql<{ ms: number }>`
          select coalesce(max(extract(epoch from clock_timestamp()-a.xact_start)*1000),0)::float8 as ms
          from pg_stat_activity a join pg_locks l on l.pid=a.pid
          where a.datname=current_database() and l.database=a.datid and l.granted
          and l.relation='browser_signup_settings'::regclass and l.mode='RowShareLock'
        `.execute(f.other);
        oldest = Math.max(oldest, rows[0]!.ms);
        samples++;
      }
      return { oldest, samples };
    };
    const measuring = observe();
    const startStop = performance.now();
    await door.stop(other.id, true);
    const stopMs = performance.now() - startStop;
    const startSignIn = performance.now();
    const visitor = await person();
    expect((await visitor.get()).statusCode).toBe(200);
    const signInMs = performance.now() - startSignIn;
    const results = (await joins).sort((a, b) => a.ms - b.ms);
    const counts = await door.counts();
    const { oldest, samples } = await measuring;
    console.log(
      "PUBLIC_RUSH",
      JSON.stringify({
        oldest,
        samples,
        askedAgain,
        success: results.filter((r) => r.code === 303).length,
        ...counts,
        stopMs,
        signInMs,
        medianMs: results[99]!.ms,
        p95Ms: results[189]!.ms,
        maxMs: results[199]!.ms,
      }),
    );
    expect(new Set(results.map((r) => r.code))).toEqual(new Set([303]));
    expect(counts).toEqual({ newLastHour: 10, peopleIn: 10, waiting: 190, stopsLastHour: 1 });
    expect(oldest).toBeGreaterThan(0);
    expect(Math.max(stopMs, signInMs, oldest)).toBeLessThan(1000);
    const queue = await db
      .selectFrom("browserSignupLine")
      .select("accountId")
      .orderBy("ticket")
      .execute();
    expect(await door.access(queue[0]!.accountId)).toMatchObject({ number: 1 });
    expect(await door.access(queue[189]!.accountId)).toMatchObject({ number: 190 });
  }, 90_000);

  it("releases the admission lock promptly behind a stalled user and limits repeated requests", async () => {
    await configure(1, 1);
    const p = await person();
    const q = await person();
    await f.other.transaction().execute(async (tx) => {
      await tx.selectFrom("users").select("id").where("id", "=", p.id).forNoKeyUpdate().execute();
      const at = performance.now();
      expect((await p.post()).statusCode).toBe(503);
      expect((await q.post()).statusCode).toBe(303);
      expect(performance.now() - at).toBeLessThan(1000);
    });
    const from = "192.0.2.201";
    for (let i = 0; i < 6; i++) {
      const account = await person();
      for (let j = 0; j < 20; j++) expect((await account.post(form, from)).statusCode).toBe(303);
    }
    expect((await p.post(form, from)).statusCode).toBe(429);
    expect(await door.counts()).toMatchObject({ peopleIn: 1, waiting: 6 });
  }, 30_000);
});
