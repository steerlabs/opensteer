import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import {
  issueCloudBrowser,
  type BrowserControllerPort,
  type BrowserExit,
  type ControllerRequest,
} from "./cloud-browser.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import way from "./first-fleet.way.json" with { type: "json" };
import { CloudComputerStore } from "./store.js";

/**
 * What the first browser service is sent for a person with a Cloud Computer, in every kind of
 * request there is, byte for byte and in order. `first-fleet.way.json` was written by this test on
 * the Account of before the second service (5d760676e4), where this file runs unchanged. To write
 * it anew: WAY_FILE=<path>.
 */
integration("the way to the first browser service", () => {
  const f = cloudComputerFixture({ maxConnections: 10 });
  const {
    database: db,
    identity: { deploymentId },
  } = f;
  const url = (path: string) => `https://r1.h1.browsers.example/source/slot-3/${path}door=example`;

  function firstService() {
    const sent: string[] = [];
    let exit: BrowserExit | null = null;
    let version = 0;
    const answer = ({ path, body }: ControllerRequest): object => {
      switch (path) {
        case "/endpoint/read":
          return { endpoint: { requiresCleartextAuth: false, allowCleartextAuth: false } };
        case "/exit":
          exit = body.exit;
          version = (body.ifVersion ?? version) + 1;
          return { exit, version, applies: "next-start" };
        case "/exit/read":
          return {
            exit,
            version,
            applied: exit,
            appliedVersion: version,
            generation: "run-1",
            switching: false,
            waiting: null,
            unconfirmed: false,
            verified: true,
            expiresAt: +f.now + 90_000,
          };
        case "/first":
          return body.agentWho ? { provisioned: true } : { url: url("?") };
        case "/open":
          if (body.update) return { update: body.update === "check" ? "a".repeat(32) : "pending" };
          return { url: url(body.watch ? "browser.html?tab=t1&pin=1&" : "?") };
        case "/agent":
          return { url: "wss://r1.h1.browsers.example/source/slot-3/api/debug/cdpsocket?door=e" };
        case "/end":
          return { ended: true };
        case "/stop":
          throw new Error("Only people without a Cloud Computer are stopped this way");
        case "/close":
          return { closed: true, ms: 1 };
        case "/device":
          return { device: body.device };
        case "/device/beat":
          return { target: { active: false } };
        case "/device/remove":
          return { removed: true };
        // Nobody stops a browser of theirs for good.
        default:
          throw new Error(path);
      }
    };
    const controller: BrowserControllerPort = async (request) => {
      sent.push(`${request.path} ${JSON.stringify(request.body)}`);
      return answer(request);
    };
    return { sent, controller };
  }

  /** The second service of this Account, and what people of its own ask of it meanwhile. */
  type Second = {
    readonly controller?: BrowserControllerPort;
    readonly out?: () => number;
    readonly busy?: (store: CloudComputerStore) => Promise<unknown>;
  };

  async function walk({ controller: second, busy, out }: Second) {
    const { sent, controller } = firstService();
    const store = new CloudComputerStore(db, {
      ...f.cloudOptions,
      workspaces: {
        views: async () => new Map(),
        change: async () => {},
        browserController: controller,
        deviceExit: true,
        ...(second ? { secondBrowserController: second } : {}),
      },
    });
    const { browsers } = store;
    const { id } = await f.buy();
    await db.transaction().execute(async (tx) => {
      await tx
        .updateTable("cloudComputers")
        .set({ deploymentId, bootCompletedAt: f.now, bootstrapReceiptAt: f.now, browserLimit: 2 })
        .where("id", "=", id)
        .execute();
      await issueCloudBrowser(tx, id, deploymentId);
    });
    await store.fleetEgress.import({
      endpointId: randomUUID(),
      username: "example",
      password: "dummy",
      country: "US",
      requiresCleartextAuth: false,
    });
    const main = (await browsers.placement(deploymentId))!.browserId;
    const meanwhile = await busy?.(store);

    let held: number | undefined;
    const report = vi.fn<() => void>();
    const took: Record<string, number> = {};
    async function timed<T>(name: string, work: () => Promise<T>) {
      const start = performance.now();
      const result = await work();
      took[name] = Math.round(performance.now() - start);
      return result;
    }
    /** The browser pass, until the first service has been told everything it is owed. */
    async function pass() {
      const { rows } = await sql<{ now: Date }>`select clock_timestamp() as now`.execute(db);
      f.now = new Date(Math.max(+f.now, +rows[0]!.now) + 2000);
      await browsers.poll(report);
      await vi.waitFor(
        async () => {
          const owed = await sql`
            select 1 from cloud_computer_browsers b where computer_id = ${id} and (
              close_due_at is not null or exit_change is not null or claim_id is not null
              or exists (select from cloud_browser_sign_ins s
                where s.browser = b.browser and end_due_at is not null)
              or exists (select from cloud_browser_exit_devices d
                where d.browser = b.browser and d.state in ('pending', 'removing')))
          `.execute(db);
          expect(owed.rows).toEqual([]);
        },
        { timeout: 20_000, interval: 5 },
      );
    }
    const person = (deviceSessionId: string) => ({
      deviceSessionId,
      grantId: null,
      signedInAt: f.now.toISOString(),
      expiresAt: new Date(+f.now + 60 * 60_000).toISOString(),
    });
    const open = (more: object = {}, browser?: string, session = "session-one") =>
      browsers.open(deploymentId, { ...person(session), ...more }, browser);
    const parent = f.portalOrigin.origin;
    const page = { url: url("?") };

    try {
      // Its first opening, later ones, a page watched, an update.
      expect(await timed("first opening", () => open({ parent }))).toEqual(page);
      expect(await timed("opening", () => open())).toEqual(page);
      expect(await open({ watch: true, tab: "t1" })).toHaveProperty("url");
      expect(await open({ update: "check" }, main)).toMatchObject({ update: "a".repeat(32) });
      expect(await open({ update: "follow" }, main)).toMatchObject({ update: "pending" });
      expect(await browsers.open(deploymentId, null)).toHaveProperty("url");
      // A sign-out ends its pages. While there is one browser: two ends would go side by side.
      await timed("sign-out", async () => {
        await browsers.end(deploymentId, "session-one");
        await pass();
      });
      // A further browser, which an agent opens first.
      const made = await browsers.make(deploymentId, { key: "k".repeat(16), name: "Work" });
      const further = "browser" in made ? made.browser.browserId : "";
      expect(await browsers.open(deploymentId, null, further)).toHaveProperty("url");
      expect(await open({}, further, "session-two")).toEqual(page);
      // A computer of theirs as the way out, there and back.
      const deviceId = "dev_" + randomUUID();
      const act = (input: object) =>
        browsers.exit(deploymentId, { browserId: main, ...input }) as Promise<{ version: number }>;
      const publicKey = Buffer.alloc(32, 1).toString("base64");
      await act({ type: "device", deviceId, expectedRevision: 0, publicKey });
      await act({ type: "device/beat", deviceId, revision: 1, up: true });
      const { version: expectedVersion } = await act({ type: "exit/read" });
      const setting = { kind: "device", deviceId, revision: 1 };
      await act({ type: "exit/set", expectedVersion, setting, applyNow: true });
      await pass();
      const back = { kind: "proxy", source: "managed" };
      const { version } = await act({ type: "exit/read" });
      await act({ type: "exit/set", expectedVersion: version, setting: back, applyNow: true });
      await pass();
      await act({ type: "device/remove", deviceId, expectedRevision: 1 });
      await pass();
      // One browser deleted, then the computer with the other.
      await timed("closing", async () => {
        await browsers.erase(deploymentId, further);
        await pass();
      });
      await db
        .updateTable("cloudComputers")
        .set({ deletionRequestedAt: f.now })
        .where("id", "=", id)
        .execute();
      await pass();
      expect(report).not.toHaveBeenCalled();
      held = out?.();
    } finally {
      await (meanwhile as { opening: Promise<unknown> } | undefined)?.opening;
      await browsers.shutdown();
    }
    const names = new Map<string, string>();
    return {
      took,
      held,
      way: sent.map((line) =>
        line.replaceAll(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gu, (one) => {
          if (!names.has(one)) names.set(one, `id-${names.size + 1}`);
          return names.get(one)!;
        }),
      ),
    };
  }

  it("is the way of before while there is no second one", async () => {
    const { way: sent, took } = await walk({});
    if (process.env.WAY_FILE)
      writeFileSync(process.env.WAY_FILE, JSON.stringify(sent, null, 2) + "\n");
    console.log("ms without a second service", took);
    expect(sent).toEqual(way);
    const kinds = new Set(sent.map((line) => line.split(" ")[0]));
    expect(kinds.size).toBe(11);
  });

  /** Six strangers, and work owed for one of them, more than one batch of each kind: browsers to stop
   * and to close, sign-ins to end. */
  async function strangers(store: CloudComputerStore) {
    const { firstFleet, newBrowserId, secondFleet } = await import("./browser-fleet.js");
    expect(secondFleet).not.toBe(firstFleet);
    await sql`update admission_settings set places = 100, terms = 'terms'`.execute(db);
    const people = await Promise.all(Array.from({ length: 6 }, () => f.createAccount()));
    await store.browserOnly.invite(
      people.map(({ id }) => id),
      14,
    );
    const rows = [];
    for (const { id: accountId } of people) {
      await store.secondEgress.import({
        endpointId: randomUUID(),
        username: "stranger",
        password: "dummy",
        country: "US",
        requiresCleartextAuth: false,
      });
      expect(await store.browserOnly.enter(accountId, "terms")).toMatchObject({ access: "ready" });
      rows.push(
        await db
          .selectFrom("cloudComputers")
          .select(["id", "deploymentId"])
          .where("accountId", "=", accountId)
          .executeTakeFirstOrThrow(),
      );
    }
    const [{ id: computerId, deploymentId: theirs }] = rows as [(typeof rows)[number]];
    const long = new Date(0);
    const further = (state: "open" | "closing") =>
      Array.from({ length: 40 }, () => ({
        browser: newBrowserId(secondFleet, false),
        allocation: randomUUID(),
        computerId,
        deploymentId: theirs!,
        state,
        main: false,
        startAttempted: true,
        ...(state === "closing" ? { closeDueAt: long } : {}),
      }));
    await db.insertInto("cloudComputerBrowsers").values(further("closing")).execute();
    const stopping = further("open").map((row) => ({
      ...row,
      stopped: true,
      stopOrder: "1",
      stopAskedAt: long,
      stopDueAt: long,
    }));
    await db.insertInto("cloudComputerBrowsers").values(stopping).execute();
    const open = further("open");
    await db.insertInto("cloudComputerBrowsers").values(open).execute();
    for (const { browser } of open)
      await db
        .insertInto("cloudBrowserSignIns")
        .values({ browser, who: "w", expiresAt: long, revokedAt: long, endDueAt: long })
        .execute();
    return rows.map(
      ({ deploymentId }) =>
        () =>
          store.browsers.open(deploymentId!, {
            deviceSessionId: "stranger",
            grantId: null,
            signedInAt: f.now.toISOString(),
            expiresAt: new Date(+f.now + 60 * 60_000).toISOString(),
            proof: "p".repeat(43),
          }),
    );
  }
  /** They all open theirs, more than there are places for. All are taken when it answers. */
  const busy = (second: { mock: { calls: unknown[] } }) => async (store: CloudComputerStore) => {
    const opening = Promise.all((await strangers(store)).map((open) => open()));
    await store.browsers.poll(() => {});
    // Four opening and two told of a stop.
    await vi.waitFor(() => expect(second.mock.calls.length).toBeGreaterThanOrEqual(6));
    // Not the promise itself: it would be waited for here.
    return { opening };
  };

  const answers: BrowserControllerPort = async ({ path, body }) => {
    if (path === "/endpoint/read") return { endpoint: { requiresCleartextAuth: false } };
    if (path === "/exit") return { exit: body.exit, version: 1, applies: "next-start" };
    if (path === "/close") return { closed: true, ms: 1 };
    if (path === "/stop") return { stopped: true, handedBackMs: 1 };
    return path === "/end" ? { ended: true } : { url: url("?"), bound: true };
  };

  it("is the way of before when a second one is switched off again, with browsers open and work owed there", async () => {
    const theirs = () =>
      db
        .selectFrom("cloudComputerBrowsers as b")
        .innerJoin("cloudComputers as c", "c.id", "b.computerId")
        .leftJoin("cloudBrowserSignIns as s", "s.browser", "b.browser")
        .where("c.browserOnly", "=", true)
        .selectAll("b")
        .select(["s.who", "s.endDueAt", "s.revokedAt"])
        .orderBy("b.browser")
        .execute();
    let left: Awaited<ReturnType<typeof theirs>> = [];
    const { way: sent, took } = await walk({
      // An Account that had it. The one that walks has none.
      busy: async () => {
        const had = new CloudComputerStore(db, {
          ...f.cloudOptions,
          workspaces: {
            views: async () => new Map(),
            change: async () => {},
            secondBrowserController: answers,
          },
        });
        for (const open of await strangers(had)) expect(await open()).toEqual({ url: url("?") });
        left = await theirs();
      },
    });
    console.log("ms after a second service was switched off", took);
    expect(left).toHaveLength(126);
    expect(left.filter(({ closeDueAt }) => closeDueAt)).toHaveLength(40);
    expect(sent).toEqual(way);
    for (const [name, ms] of Object.entries(took)) expect(ms, name).toBeLessThan(1500);
    // And nothing of theirs is lost: it waits as it was.
    expect(await theirs()).toEqual(left);
  });

  it("is the same with a second one that answers", async () => {
    const controller = vi.fn<BrowserControllerPort>(answers);
    const { way: sent, took } = await walk({ busy: busy(controller), controller });
    console.log("ms beside a second service that answers", took);
    expect(sent).toEqual(way);
    expect(controller.mock.calls.map(([{ path }]) => path)).toEqual(
      expect.arrayContaining(["/endpoint/read", "/exit", "/first", "/stop"]),
    );
  });

  it("is the same, and as fast, with a second one that is dead", async () => {
    let out = 0;
    // As the private adapter ends a call: after its time, without an answer.
    const controller = vi.fn<BrowserControllerPort>((_, signal) => {
      out += 1;
      return new Promise((resolve) => {
        const over = () => {
          out -= 1;
          resolve({ waiting: "opening" });
        };
        if (signal!.aborted) over();
        else signal!.addEventListener("abort", over);
      });
    });
    const {
      way: sent,
      took,
      held,
    } = await walk({
      busy: busy(controller),
      controller,
      out: () => out,
    });
    console.log("ms beside a dead second service", took);
    // Its calls were still out when the last request to the first had long been answered.
    expect([held! >= 2, out]).toEqual([true, 0]);
    expect(sent).toEqual(way);
    // A single call it waited for would have taken seven seconds.
    for (const [name, ms] of Object.entries(took)) expect(ms, name).toBeLessThan(1500);
  }, 60_000);
});
