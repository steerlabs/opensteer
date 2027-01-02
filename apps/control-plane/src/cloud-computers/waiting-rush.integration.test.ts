import { sql } from "kysely";
import { expect, it } from "vitest";
import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import { PortalSessionStore } from "../portal/portal-sessions.js";
import { browserSignupPath } from "../portal/browser-signup.js";
import { BrowserOnly } from "./browser-only.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";

const tryAgain = "Please try again in a moment.";
/** A stop, the brake and a sign-in may never take longer, however many people join. */
const second = 1_000;

function list(browserWaitingLimit: number) {
  const f = cloudComputerFixture({ browserWaitingLimit, maxConnections: 10 });
  const door = f.cloud.browserOnly;
  const portalSessions = new PortalSessionStore(f.database);
  /** As the callback of Google's or Apple's sign-in leaves them, on the website. */
  async function signIn(id?: ControlPlaneAccountId) {
    const accountId = id ?? (await f.createAccount()).id;
    const session = await (await f.auth.$context).internalAdapter.createSession(accountId);
    await f.database
      .updateTable("authSessions")
      .set({ signInProvider: "google" })
      .where("id", "=", session.id)
      .execute();
    const { token } = await portalSessions.signIn({ accountId, accountSessionId: session.id });
    return {
      id: accountId,
      address: `${accountId}@example.test`,
      cookie: `__Host-opensteer.portal=${encodeURIComponent(token)}`,
    };
  }
  type Person = Awaited<ReturnType<typeof signIn>>;
  const headers = { host: f.portalOrigin.host, origin: f.portalOrigin.origin };
  const press = (person?: Person, action = "join", from = "203.0.113.7") =>
    f.app.inject({
      method: "POST",
      url: browserSignupPath,
      headers: {
        ...headers,
        ...(person ? { cookie: person.cookie } : {}),
        "content-type": "application/x-www-form-urlencoded",
        "x-forwarded-for": from,
      },
      payload: new URLSearchParams({ action, account: person?.id ?? "" }).toString(),
    });
  const waiting = async () =>
    (
      await f.database
        .selectFrom("admissions")
        .select("email")
        .where("what", "=", "browser")
        .where("waitingSince", "is not", null)
        .execute()
    ).length;
  async function timed(work: () => Promise<unknown>) {
    const start = performance.now();
    await work();
    return performance.now() - start;
  }
  /** Another process of the Account holds this until `done`. */
  async function holding<T>(lock: ReturnType<typeof sql>, meanwhile: () => Promise<T>) {
    const held = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    const holder = f.database.transaction().execute(async (tx) => {
      await lock.execute(tx);
      held.resolve();
      await done.promise;
    });
    await Promise.race([held.promise, holder]);
    try {
      return await meanwhile();
    } finally {
      done.resolve();
      await holder;
    }
  }
  /** What must go on, one after the other, and how long each took. */
  async function everythingElse() {
    const other = await f.createAccount();
    const address = `${other.id}@example.test`;
    return {
      stop: await timed(() => door.stop(address, true)),
      unstop: await timed(() => door.stop(address, false)),
      pause: await timed(() => door.pause(true)),
      unpause: await timed(() => door.pause(false)),
      signIn: await timed(async () => {
        const person = await signIn();
        const page = await f.app.inject({
          url: browserSignupPath,
          headers: { ...headers, cookie: person.cookie },
        });
        expect(page.statusCode).toBe(200);
      }),
    };
  }
  const quick = (times: Record<string, number>) => {
    for (const [what, ms] of Object.entries(times)) expect(ms, what).toBeLessThan(second);
  };
  return { ...f, door, everythingElse, holding, press, quick, signIn, timed, waiting };
}
const joinLock = sql`select pg_advisory_xact_lock(hashtextextended('browser-waiting-list', 0))`;
const settingsRow = sql`select what from admission_settings where what = 'browser' for no key update`;

integration("a rush on the waiting list", () => {
  const f = list(5_100);

  it("lets a stop, the brake and a sign-in go on while 200 people join a long list", async () => {
    await sql`insert into admissions (email, what, waiting_since)
      select 'waiting-' || n || '@example.test', 'browser', now() - interval '1 day'
      from generate_series(1, 5000) n`.execute(f.database);
    const people = [];
    for (let n = 0; n < 200; n++) people.push(await f.signIn());
    let open = people.length;
    const joins = people.map((person) => f.press(person).finally(() => open--));
    const rounds = [];
    do rounds.push({ joining: open, ...(await f.everythingElse()) });
    while (open > 0);
    const answers = await Promise.all(joins);
    console.log("RUSH", JSON.stringify(rounds.map((r) => Object.values(r).map(Math.round))));
    expect(rounds[0]!.joining).toBeGreaterThan(0);
    for (const { joining: _, ...times } of rounds) f.quick(times);
    const late = answers.filter(({ statusCode }) => statusCode === 503);
    for (const answer of late) expect(answer.body).toContain(tryAgain);
    expect(answers.filter(({ statusCode }) => statusCode === 303)).toHaveLength(200 - late.length);
    // The limit holds, and nobody who was let through is missing.
    const total = await f.waiting();
    expect(total).toBeLessThanOrEqual(5_100);
    expect(total).toBeGreaterThanOrEqual(5_000 + Math.min(100, 200 - late.length));
  }, 120_000);

  it("says to try again when joining is stuck, and holds up nobody else", async () => {
    const [person, member] = [await f.signIn(), await f.signIn()];
    expect((await f.press(member)).statusCode).toBe(303);
    await f.holding(joinLock, async () => {
      const stuck = f.press(person);
      f.quick(await f.everythingElse());
      // Whoever is in line already changes nothing, so waits for nothing.
      expect(await f.timed(() => f.press(member))).toBeLessThan(second);
      const answer = await stuck;
      expect(answer.statusCode).toBe(503);
      expect(answer.body).toContain(tryAgain);
      expect(answer.headers["retry-after"]).toBe("5");
    });
    expect(await f.waiting()).toBe(1);
    expect((await f.press(person)).statusCode).toBe(303);
    expect(await f.waiting()).toBe(2);
  }, 30_000);

  it("joins and leaves while somebody is being stopped", async () => {
    const person = await f.signIn();
    await f.holding(settingsRow, async () => {
      for (const [action, after] of [
        ["join", 1],
        ["leave", 0],
      ] as const) {
        const elapsed = await f.timed(async () => {
          expect((await f.press(person, action)).statusCode).toBe(303);
        });
        expect(elapsed).toBeLessThan(second);
        expect(await f.waiting()).toBe(after);
      }
    });
  });

  it("counts presses for each person wherever they are, and for each address", async () => {
    const [person, other] = [await f.signIn(), await f.signIn()];
    const answers = [];
    for (let n = 0; n < 21; n++)
      answers.push((await f.press(person, "join", `198.51.100.${n + 1}`)).statusCode);
    expect(answers).toEqual([...Array<number>(20).fill(303), 429]);
    expect((await f.press(other)).statusCode).toBe(303);
    const from = "192.0.2.9";
    const sent = [];
    for (let n = 0; n < 1_201; n++) sent.push((await f.press(undefined, "join", from)).statusCode);
    expect(new Set(sent.slice(0, 1_200))).toEqual(new Set([303]));
    expect(sent.at(-1)).toBe(429);
    expect((await f.press(other, "join", from)).body).toContain(tryAgain);
    expect((await f.press(other)).statusCode).toBe(303);
  }, 60_000);
});

for (const [state, limit] of [
  ["full", 1],
  ["closed", 0],
] as const)
  integration(`one person who keeps pressing on a ${state} list`, () => {
    const f = list(limit);
    it("changes nothing and holds up nobody", async () => {
      if (limit) expect((await f.press(await f.signIn())).statusCode).toBe(303);
      expect(await f.waiting()).toBe(limit);
      const person = await f.signIn();
      // Not one of the presses asks for the lock: even while another process holds it, all return.
      await f.holding(joinLock, async () => {
        const start = performance.now();
        const presses = Array.from({ length: 50 }, () => f.press(person));
        const others = f.everythingElse();
        const answers = await Promise.all(presses);
        expect(performance.now() - start).toBeLessThan(second);
        f.quick(await others);
        expect(answers.filter(({ statusCode }) => statusCode === 303)).toHaveLength(20);
        const refused = answers.filter(({ statusCode }) => statusCode === 429);
        expect(refused).toHaveLength(30);
        for (const answer of refused) expect(answer.body).toContain(tryAgain);
      });
      expect(await f.waiting()).toBe(limit);
    });
  });

integration("the limit of the waiting list", () => {
  const f = list(3);
  it("holds for the page, the app and a second process together", async () => {
    const otherProcess = new BrowserOnly(f.database, {
      browsers: f.cloud.browsers,
      waitingLimit: 3,
      sold: false,
      now: () => new Date(),
      keyed: (text) => text,
    });
    const people = [];
    for (let n = 0; n < 12; n++) people.push(await f.signIn());
    await Promise.all(
      people.map((person, n) =>
        n % 3 === 0 ? f.press(person) : (n % 3 === 1 ? f.door : otherProcess).wait(person.id, true),
      ),
    );
    expect(await f.waiting()).toBe(3);
  });
});
