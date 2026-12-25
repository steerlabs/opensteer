import {
  acquireDeploymentAuthorityLease,
  createDatabase,
  hostedBrowserLogoutChannel,
} from "@opensteer/database";
import { createId, type AuthSessionId } from "@opensteer/core";
import { sql } from "kysely";
import { afterEach, expect, it, vi } from "vitest";
import { HostedAccount, HostedHome } from "./hosted-home.js";
import { hostedFixture } from "./hosted-browser.test-support.js";

/**
 * The person signed out: the cloud browser must hear it, whoever ended the sign-in and whether or
 * not this Home was doing anything. A sign-in can end by a write this process never sees, so each
 * test leaves the Home idle first and gives it no other reason to look.
 */
const promptMs = 3_000;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanups.splice(0).reverse()) await close();
});

type End = (sessionId: string | null) => Promise<unknown>;

async function home(end: End = async () => ({ queued: true })) {
  const fixture = await hostedFixture();
  const { catalog } = fixture;
  const db = catalog.store.database;
  // The Home's own timers and clock are the test's to move; the database answers for real.
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  const ends: { readonly sessionId: string | null; readonly at: number }[] = [];
  cleanups.push(fixture.close);
  // As the Host does, once for its lifetime.
  let current: HostedHome | undefined;
  const lease = await acquireDeploymentAuthorityLease(db);
  cleanups.push(() => lease.close());
  await lease.listen(hostedBrowserLogoutChannel, () => current?.wake());
  const make = () => {
    const account = new HostedAccount(catalog.store, new URL("https://account.test"), vi.fn());
    vi.spyOn(account, "call").mockImplementation(async (action, body) => {
      if (action !== "end") return { url: "https://browser.example.test/" };
      const { deviceSessionId } = body as { deviceSessionId: string | null };
      ends.push({ sessionId: deviceSessionId, at: Date.now() });
      return end(deviceSessionId);
    });
    const made = (current = new HostedHome(catalog, account));
    cleanups.push(async () => made.close());
    return made;
  };
  const signIn = async (lastsMs = 3_600_000) => {
    const id = createId("authSession");
    const now = new Date();
    await db
      .insertInto("authSessions")
      .values({
        id,
        userId: catalog.ownerId,
        token: crypto.randomUUID(),
        deviceLabel: "Test",
        expiresAt: new Date(+now + lastsMs),
        absoluteExpiresAt: new Date(+now + 7_200_000),
        ipAddress: null,
        userAgent: null,
        createdAt: now,
        lastSeenAt: now,
        updatedAt: now,
      })
      .execute();
    return id;
  };
  return {
    db,
    url: fixture.url,
    ends,
    make,
    signIn,
    open: (on: HostedHome, id: AuthSessionId) =>
      on.open(catalog.ownerId, id, { watch: false, browserId: catalog.browserId }),
    saved: async () =>
      (await db.selectFrom("hostedBrowserSessions").select("sessionId").execute()).map(
        (row) => row.sessionId,
      ),
    ended: (id: string) => ends.filter((entry) => entry.sessionId === id),
    /** Time in which nothing happens but what the Home does by itself, each query answered. */
    async quiet(ms: number) {
      for (let spent = 0; spent < ms; spent += 1_000) {
        await vi.advanceTimersByTimeAsync(1_000);
        for (let turn = 0; turn < 3; turn++) await sql`select 1`.execute(db);
      }
    },
  };
}

it("tells the Account of a sign-out another process made while the Home was idle", async () => {
  const f = await home();
  const on = f.make();
  const id = await f.signIn();
  await f.open(on, id);
  await f.quiet(10_000);
  expect(f.ends).toEqual([]);
  // A connection of its own: nothing in this Home wrote, committed or announced it.
  const other = createDatabase({ connectionString: f.url, maxConnections: 1 });
  try {
    await other.deleteFrom("authSessions").where("id", "=", id).execute();
  } finally {
    await other.destroy();
  }
  await vi.waitFor(() => expect(f.ended(id)).toHaveLength(1), { timeout: promptMs });
  await vi.waitFor(async () => expect(await f.saved()).toEqual([]), { timeout: promptMs });
});

it("ends a sign-in when it expires, and not at a time it was extended past", async () => {
  const f = await home();
  const on = f.make();
  const [expiring, extended] = [await f.signIn(20_000), await f.signIn(20_000)];
  await f.open(on, expiring);
  await f.open(on, extended);
  const start = Date.now();
  // An ordinary request extends the sign-in without opening the browser again.
  await f.db
    .updateTable("authSessions")
    .set({ expiresAt: new Date(start + 40_000) })
    .where("id", "=", extended)
    .execute();
  await f.quiet(18_000);
  expect(f.ends).toEqual([]);
  await f.quiet(2_000 + promptMs);
  await vi.waitFor(() => expect(f.ended(expiring)).toHaveLength(1), { timeout: promptMs });
  expect(f.ended(extended)).toEqual([]);
  await f.quiet(20_000);
  await vi.waitFor(() => expect(f.ended(extended)).toHaveLength(1), { timeout: promptMs });
  expect(f.ended(extended)[0]!.at).toBeGreaterThanOrEqual(start + 40_000);
});

it("keeps trying while the Account is unreachable, and one that never answers holds up no other", async () => {
  let reachable = false;
  const stuck = Promise.withResolvers<unknown>();
  let slow: string | undefined;
  const f = await home(async (sessionId) => {
    if (sessionId === slow) return stuck.promise;
    if (!reachable) throw new Error("Account unreachable");
    return { queued: true };
  });
  const on = f.make();
  const [first, second] = [await f.signIn(), await f.signIn()];
  slow = first;
  await f.open(on, first);
  await f.open(on, second);
  try {
    await f.db.deleteFrom("authSessions").where("id", "in", [first, second]).execute();
    await vi.waitFor(() => expect(f.ended(second).length).toBeGreaterThan(1), {
      timeout: 2 * promptMs,
    });
    // The one under way is not sent a second time beside itself.
    expect(f.ended(first)).toHaveLength(1);
    expect((await f.saved()).toSorted()).toEqual([first, second].toSorted());
    reachable = true;
    await vi.waitFor(async () => expect(await f.saved()).toEqual([first]), { timeout: promptMs });
  } finally {
    stuck.resolve({ queued: true });
  }
  await vi.waitFor(async () => expect(await f.saved()).toEqual([]), { timeout: promptMs });
});

it("sends what an earlier run of the Home could not, as soon as it starts again", async () => {
  const f = await home();
  const before = f.make();
  const id = await f.signIn();
  await f.open(before, id);
  before.close();
  await f.db.deleteFrom("authSessions").where("id", "=", id).execute();
  await f.quiet(5_000);
  expect(f.ends).toEqual([]);
  f.make();
  await vi.waitFor(() => expect(f.ended(id)).toHaveLength(1), { timeout: promptMs });
});

it("tells the Account of an end that a Home wrote as another took its place", async () => {
  const f = await home();
  const before = f.make();
  before.close();
  f.make();
  await f.quiet(5_000);
  await before.endAgents();
  await vi.waitFor(() => expect(f.ends.map((end) => end.sessionId)).toEqual([null]), {
    timeout: promptMs,
  });
});

it("ends every sign-in of a sign-out everywhere, among many that stay", async () => {
  const f = await home();
  const on = f.make();
  const ids = await Promise.all(Array.from({ length: 90 }, () => f.signIn()));
  await f.db
    .insertInto("hostedBrowserSessions")
    .values(ids.map((sessionId) => ({ sessionId, expiresAt: new Date(Date.now() + 3_600_000) })))
    .execute();
  on.wake();
  await f.quiet(5_000);
  const gone = ids.slice(0, 50);
  await f.db.deleteFrom("authSessions").where("id", "in", gone).execute();
  await vi.waitFor(
    async () => expect((await f.saved()).toSorted()).toEqual(ids.slice(50).toSorted()),
    { timeout: 3 * promptMs },
  );
  expect(new Set(f.ends.map((entry) => entry.sessionId))).toEqual(new Set(gone));
});
