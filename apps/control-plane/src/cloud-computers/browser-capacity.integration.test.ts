import { randomUUID } from "node:crypto";
import { loadavg } from "node:os";
import { performance } from "node:perf_hooks";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import type { ControllerRequest } from "./cloud-browser.js";

function orderOf({ body }: ControllerRequest) {
  if (!("order" in body) || !body.order) throw new Error("Expected a numbered controller call");
  return body.order;
}

integration("Account capacity while the browser controller stalls", () => {
  const controller = vi.fn<(request: ControllerRequest) => Promise<unknown>>();
  const f = cloudComputerFixture({
    maxConnections: 10,
    workspaces: {
      views: async () => new Map(),
      change: async () => {},
      browserController: controller,
      deviceExit: true,
    },
  });
  const {
    database: db,
    cloud: { browsers },
  } = f;
  const person = () => ({
    deviceSessionId: randomUUID(),
    signedInAt: f.now.toISOString(),
    expiresAt: new Date(+f.now + 60_000).toISOString(),
    grantId: null,
  });

  // Materialize every owner, deployment and online exit, including opens that
  // should be shed before checkout. The unrelated stop uses a separate owner.
  async function seed(count: number) {
    controller.mockReset();
    const { id } = await f.buy();
    const prefix = randomUUID().slice(0, -5);
    await sql`with ids as (
      select ${prefix}::text || lpad(n::text,5,'0') as key from generate_series(0,${count}::int) n
    ), owners as (
      insert into users(id,display_name,email,email_verified)
      select key,'Test',key || '@example.test',true from ids returning id
    ), computers as (
      insert into cloud_computers(id,account_id,generation,state,hostname,region,server_type,release,
        readiness_started_at,phase,deployment_id,boot_completed_at,
        bootstrap_receipt_at,stripe_checkout_id,
        stripe_customer_id,stripe_subscription_id,stripe_price_id,billing_currency,billing_status,created_at,updated_at)
      select u.id,u.id,1,'active',u.id,c.region,c.server_type,c.release,now(),'ready',u.id,now(),
        now(),u.id,u.id,u.id,c.stripe_price_id,c.billing_currency,'active',now(),now()
      from owners u cross join cloud_computers c where c.id=${id} returning id
    ), enrolled as (
      insert into cloud_computer_browsers(browser,allocation,computer_id,deployment_id,state,
        exit_device_id,exit_revision,applied_version,start_attempted)
      select id,gen_random_uuid(),id,id,'open','dev_' || id,1,0,true from computers returning browser
    )
    insert into cloud_browser_exit_devices(browser,device_id,revision,registration,state,seen_at)
    select browser,'dev_' || browser,1,gen_random_uuid(),'enabled',${f.now} from enrolled`.execute(
      db,
    );
    return (n: number) => prefix + String(n).padStart(5, "0");
  }

  // Check out the entire real pool while the controller is blocked. Even
  // idle transactions, session locks and leaked clients would fail this.
  async function checkPool() {
    const hold = Promise.withResolvers<void>();
    const clients = new Set<number>();
    const connections = Promise.all(
      Array.from({ length: 10 }, () =>
        db.connection().execute(async (db) => {
          const r = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db);
          clients.add(r.rows[0]!.pid);
          await hold.promise;
        }),
      ),
    );
    try {
      await vi.waitFor(() => expect(clients.size).toBe(10), { timeout: 2000, interval: 5 });
    } finally {
      hold.resolve();
      await connections;
    }
    return clients.size;
  }

  it.each([
    [10, 10],
    [100, 100],
    [1000, 1000],
    [10, 1],
  ])(
    "%i simultaneous opens of %i browsers leave room for sign-in and stop",
    async (count, distinct) => {
      const id = await seed(distinct);
      const blocked = Promise.withResolvers<void>();
      let active = 0,
        peak = 0;
      controller.mockImplementation(async ({ path }) => {
        if (path === "/end") return { ended: true };
        if (path !== "/open") throw new Error("unexpected call");
        active++;
        peak = Math.max(active, peak);
        await blocked.promise;
        active--;
        return { waiting: "opening" };
      });
      const start = performance.now();
      const opens = Promise.all(
        Array.from({ length: count }, (_, i) => browsers.open(id(1 + (i % distinct)), person())),
      );
      try {
        await vi.waitFor(() => expect(active).toBe(Math.min(4, distinct)), {
          interval: 5,
          timeout: 1500,
        });
        const started = performance.now();
        const signedIn = f.createAccount().then(() => performance.now() - started);
        await browsers.end(id(0), "other");
        const fenced = performance.now() - started;
        await browsers.drain();
        const stop = performance.now() - started;
        const signIn = await signedIn;
        expect(Math.max(stop, signIn)).toBeLessThan(1000);
        expect(controller.mock.calls.filter(([c]) => c.path === "/end")).toHaveLength(1);
        expect(peak).toBe(Math.min(4, distinct));
        expect(active).toBe(peak);
        const free = await checkPool();
        console.info(
          "Browser pressure",
          JSON.stringify({
            count,
            distinct,
            peak,
            free,
            started: started - start,
            signIn,
            fenced,
            stop,
            load: loadavg(),
          }),
        );
      } finally {
        blocked.resolve();
        const results = await opens;
        expect(results).toHaveLength(count);
        expect(results.every((r) => "waiting" in r && r.waiting === "opening")).toBe(true);
      }
    },
  );

  it("issues ten different agent addresses without bouncing callers out to poll, and admits a waiting viewer next", async () => {
    const id = (await seed(1))(1);
    const agent = () => browsers.open(id, null);
    controller.mockImplementation(async (call) => ({
      url:
        (call.path === "/agent" ? "wss://" : "https://") +
        "r.h.browsers.example/source/slot-1/?door=" +
        orderOf(call),
    }));
    await agent();
    const sample: number[] = [];
    for (let i = 0; i < 10; i++) {
      const start = performance.now();
      expect(await agent()).toHaveProperty("url");
      sample.push(performance.now() - start);
    }
    const single = sample.sort((a, b) => a - b)[5]!;
    const start = performance.now();
    const answers = await Promise.all(Array.from({ length: 10 }, agent));
    const burst = performance.now() - start;
    expect(new Set(answers.map((a) => ("url" in a ? a.url : null))).size).toBe(10);
    expect(answers.every((a) => "url" in a)).toBe(true);
    const first = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    controller.mockClear().mockImplementationOnce(async () => {
      first.resolve();
      await release.promise;
      return { url: "wss://r.h.browsers.example/source/slot-1/?door=first" };
    });
    const pending = agent();
    await first.promise;
    const others = Array.from({ length: 9 }, agent);
    const personStart = performance.now();
    const viewer = browsers.open(id, person());
    release.resolve();
    expect(await viewer).toHaveProperty("url");
    const viewerMs = performance.now() - personStart;
    expect((await Promise.all([pending, ...others])).every((a) => "url" in a)).toBe(true);
    expect(controller.mock.calls.slice(0, 2).map(([c]) => c.path)).toEqual(["/agent", "/open"]);
    console.info(
      "Browser burst",
      JSON.stringify({ single, burst, ratio: burst / (10 * single), viewerMs, load: loadavg() }),
    );
  });

  it("keeps the original end order through lost delivery and a newer unrelated stop", async () => {
    const id = (await seed(1))(1);
    const second = f.createBillingStore().browsers;
    await db
      .updateTable("cloudComputerBrowsers")
      .set({ operationNumber: "39" })
      .where("browser", "=", id)
      .execute();
    const delayed = Promise.withResolvers<void>();
    const deliveries: string[] = [];
    let agent = 0n;
    controller.mockImplementation(async ({ path, body }) => {
      if (path === "/agent") {
        agent = BigInt(body.order!);
        deliveries.push("issue:" + agent);
        return { url: "wss://r.h.browsers.example/source/slot-1/?door=ok" };
      }
      if (path !== "/end") throw new Error("Expected an end order");
      const scope = body.who === "agent" ? "A" : "B";
      deliveries.push(scope + ":" + body.order);
      if (scope === "A" && agent <= BigInt(body.order!)) agent = 0n;
      return { ended: true };
    });
    const normal = controller.getMockImplementation()!;
    controller.mockImplementationOnce(async (call) => {
      await delayed.promise;
      return normal(call);
    });
    await browsers.end(id, null);
    const old = browsers.drain();
    try {
      await vi.waitFor(() => expect(controller).toHaveBeenCalledOnce());
      await db
        .updateTable("cloudComputerBrowsers")
        .set({ claimUntil: new Date(0) })
        .where("browser", "=", id)
        .execute();
      await second.drain();
      expect(await second.open(id, null)).toHaveProperty("url");
      await second.end(id, "B");
      await second.drain();
    } finally {
      delayed.resolve();
      await old;
    }
    expect(deliveries).toEqual(["A:40", "issue:41", "B:42", "A:40"]);
    expect(agent).toBe(41n);
  });

  it("cannot lose a coalesced end on a late acknowledgement and retries with its original order", async () => {
    const id = (await seed(1))(1);
    const blocked = Promise.withResolvers<void>();
    controller
      .mockImplementationOnce(async () => {
        await blocked.promise;
        return { ended: true };
      })
      .mockResolvedValueOnce({ waiting: "opening" })
      .mockResolvedValueOnce({ ended: true });
    await browsers.end(id, "A");
    const drain = browsers.drain();
    try {
      await vi.waitFor(() => expect(controller).toHaveBeenCalledOnce());
      await browsers.end(id, "A");
    } finally {
      blocked.resolve();
      await drain;
    }
    await browsers.drain();
    f.now = new Date(+f.now + 2000);
    await browsers.drain();
    expect(controller.mock.calls.map(([c]) => orderOf(c))).toEqual(["1", "2", "2"]);
  });

  it("discards a late issuance even after suspension is lifted before its reply", async () => {
    const id = (await seed(1))(1);
    const blocked = Promise.withResolvers<void>();
    controller
      .mockImplementationOnce(async () => {
        await blocked.promise;
        return { url: "https://r.h.browsers.example/source/slot-1/?door=discard" };
      })
      .mockResolvedValueOnce({ url: "https://r.h.browsers.example/source/slot-1/?door=fresh" });
    const viewer = person();
    const pending = browsers.open(id, viewer);
    try {
      await vi.waitFor(() => expect(controller).toHaveBeenCalledOnce());
      await db
        .updateTable("cloudComputers")
        .set({ state: "suspended", billingStatus: "past_due" })
        .where("deploymentId", "=", id)
        .execute();
      await db
        .updateTable("cloudComputers")
        .set({ state: "active", billingStatus: "active" })
        .where("deploymentId", "=", id)
        .execute();
      // Model an already restored sign-in. Only the counter now distinguishes
      // this stale answer from a freshly authorized request.
      await db
        .updateTable("cloudBrowserSignIns")
        .set({ revokedAt: null, endDueAt: null, endOrder: null, resumeAfterEnd: false })
        .where("browser", "=", id)
        .execute();
    } finally {
      blocked.resolve();
    }
    expect(await pending).not.toHaveProperty("url");
    await browsers.drain();
    expect(await browsers.open(id, viewer)).toHaveProperty("url");
  });

  it("uses decimal bigint orders without losing precision across a viewer and its end", async () => {
    const id = (await seed(1))(1);
    const viewer = person();
    await db
      .updateTable("cloudComputerBrowsers")
      .where("browser", "=", id)
      .set({ operationNumber: "9223372036854775805" })
      .execute();
    controller.mockResolvedValueOnce({ url: "ok" }).mockResolvedValueOnce({ ended: true });
    expect(await browsers.open(id, viewer)).toHaveProperty("url");
    await browsers.end(id, viewer.deviceSessionId);
    await browsers.drain();
    expect(controller.mock.calls.map(([c]) => orderOf(c))).toEqual([
      "9223372036854775806",
      "9223372036854775807",
    ]);
  });
  it("waits for another replica's claim without tying up a connection or replaying its answer", async () => {
    const id = (await seed(1))(1);
    const blocked = Promise.withResolvers<void>();
    controller
      .mockImplementationOnce(async () => {
        await blocked.promise;
        return { url: "first" };
      })
      .mockResolvedValueOnce({ url: "second" });
    const first = browsers.open(id, null);
    await vi.waitFor(() => expect(controller).toHaveBeenCalledOnce());
    const second = f.createBillingStore().browsers.open(id, person());
    try {
      await checkPool();
      expect(controller).toHaveBeenCalledOnce();
    } finally {
      blocked.resolve();
    }
    expect(await first).toEqual({ url: "first" });
    expect(await second).toEqual({ url: "second" });
    expect(controller.mock.calls.map(([c]) => orderOf(c))).toEqual(["1", "2"]);
  });

  it("a replaced claim never publishes, including when the old reply arrives after takeover", async () => {
    const id = (await seed(1))(1);
    const blocked = Promise.withResolvers<void>();
    controller
      .mockImplementationOnce(async () => {
        await blocked.promise;
        return { url: "lost" };
      })
      .mockResolvedValueOnce({ url: "fresh" });
    const one = browsers.open(id, person());
    try {
      await vi.waitFor(() => expect(controller).toHaveBeenCalledOnce());
      await db
        .updateTable("cloudComputerBrowsers")
        .set({ claimUntil: new Date(0) })
        .where("browser", "=", id)
        .execute();
      expect(await f.createBillingStore().browsers.open(id, person())).toEqual({ url: "fresh" });
    } finally {
      blocked.resolve();
    }
    expect(await one).toEqual({ waiting: "opening" });
    expect(controller.mock.calls.map(([c]) => orderOf(c))).toEqual(["1", "2"]);
  });

  it("does not expose a door refusal as a terminal close or reuse its number", async () => {
    const id = (await seed(1))(1);
    controller.mockResolvedValueOnce({ stopped: true }).mockResolvedValueOnce({ url: "fresh" });
    const viewer = person();
    expect(await browsers.open(id, viewer)).toEqual({ waiting: "opening" });
    expect(await browsers.open(id, viewer)).toEqual({ url: "fresh" });
    expect(controller.mock.calls.map(([c]) => orderOf(c))).toEqual(["1", "2"]);
  });

  it("keeps one aggregate budget across exit acknowledgement, first and agent", async () => {
    const id = await seed(1);
    await db
      .updateTable("cloudComputerBrowsers")
      .set({ state: "first", appliedVersion: null, startAttempted: false })
      .where("browser", "=", id(1))
      .execute();
    controller.mockImplementation(async ({ path, body }) => {
      if (path === "/agent")
        return { url: "wss://r.h.browsers.example/source/slot-1/api/debug/cdpsocket?door=ok" };
      vi.advanceTimersByTime(4300);
      return path === "/exit" ? { exit: body.exit, version: 1 } : { provisioned: true };
    });
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      expect(await browsers.open(id(1), null)).toEqual({ waiting: "opening" });
      expect(controller.mock.calls.map(([c]) => c.path)).toEqual(["/exit", "/first"]);
      expect(await browsers.open(id(1), null)).toHaveProperty("url");
      expect(controller.mock.calls.map(([c]) => c.path)).toEqual(["/exit", "/first", "/agent"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds a dead transport across all lanes and never consumes late tickets or receipts", async () => {
    const id = await seed(8);
    const stalled = Promise.withResolvers<void>();
    controller.mockImplementation(async ({ path }) => {
      await stalled.promise;
      if (path === "/close") return { closed: true, ms: 123 };
      if (path === "/end") return { ended: true };
      if (path === "/device/beat") return { target: { active: false } };
      return { url: "https://r.h.browsers.example/source/slot-1/?door=late" };
    });
    await db
      .updateTable("cloudComputerBrowsers")
      .set({ state: "closing", closeDueAt: f.now })
      .where("browser", "=", id(7))
      .execute();
    // Keep the close and end probes independent of exit cleanup.
    await db
      .updateTable("cloudBrowserExitDevices")
      .set({ state: "removed" })
      .where("browser", "=", id(7))
      .execute();
    await browsers.end(id(8), "end");
    const beat = (i: number) =>
      browsers.exit(id(i), {
        type: "device/beat",
        browserId: id(i),
        deviceId: "dev_" + id(i),
        revision: 1,
        up: true,
      });
    const start = performance.now();
    const opens = Promise.all([1, 2, 3, 4].map((i) => browsers.open(id(i), person())));
    const exits = Promise.allSettled([beat(5), beat(6)]);
    const drain = browsers.drain();
    try {
      await vi.waitFor(() => expect(controller).toHaveBeenCalledTimes(8), { timeout: 1500 });
      await checkPool();
      expect(controller.mock.calls.map(([c]) => c.path).sort()).toEqual([
        "/close",
        "/device/beat",
        "/device/beat",
        "/end",
        "/open",
        "/open",
        "/open",
        "/open",
      ]);
      const tick = performance.now();
      await Promise.all([f.createAccount(), browsers.end(id(0), "independent")]);
      expect(performance.now() - tick).toBeLessThan(1000);
      expect(await browsers.open(id(0), person())).toEqual({ waiting: "opening" });
      await expect(beat(5)).rejects.toMatchObject({ code: "unavailable" });
      expect(await opens).toEqual(Array(4).fill({ waiting: "opening" }));
      expect((await exits).every((r) => r.status === "rejected")).toBe(true);
      await drain;
      expect(performance.now() - start).toBeLessThan(9300);
      // Even a nonconforming adapter cannot accumulate unbounded abandoned calls.
      expect(await browsers.open(id(0), person())).toEqual({ waiting: "opening" });
      expect(controller).toHaveBeenCalledTimes(8);
    } finally {
      stalled.resolve();
      await Promise.all([opens, exits, drain]);
    }
    const state = () =>
      db
        .selectFrom("cloudComputerBrowsers")
        .select("state")
        .where("browser", "=", id(7))
        .executeTakeFirstOrThrow();
    expect((await state()).state).toBe("closing");
    f.now = new Date(+f.now + 2000);
    await browsers.drain();
    expect((await state()).state).toBe("closed");
  });

  it("does not let a backlog on one browser take every position in the scan", async () => {
    const id = await seed(2);
    for (let i = 0; i < 34; i++) await browsers.end(id(1), "end" + i);
    f.now = new Date(+f.now + 100);
    await browsers.end(id(2), "other");
    const pending = Promise.withResolvers<void>();
    controller.mockImplementation(async ({ path, body }) => {
      if (path !== "/end") throw new Error("Expected a scoped end");
      if (body.browser === id(1)) await pending.promise;
      return { ended: true };
    });
    const first = browsers.drain();
    try {
      await vi.waitFor(() =>
        expect(
          controller.mock.calls.some(([c]) => c.path === "/end" && c.body.browser === id(2)),
        ).toBe(true),
      );
    } finally {
      pending.resolve();
      await first;
    }
  });

  it("does not issue behind a busy browser or let its stop overtake issuance", async () => {
    const id = await seed(1);
    const pending = Promise.withResolvers<void>();
    controller.mockImplementation(async ({ path }) => {
      if (path === "/end") return { ended: true };
      await pending.promise;
      return { url: "https://r.h.browsers.example/source/slot-1/?door=late" };
    });
    const input = person();
    const issued = browsers.open(id(1), input);
    try {
      await vi.waitFor(() => expect(controller).toHaveBeenCalledOnce());
      const start = performance.now();
      await browsers.end(id(1), input.deviceSessionId);
      await Promise.all([
        expect(browsers.open(id(1), person())).resolves.toEqual({ waiting: "opening" }),
        expect(
          browsers.exit(id(1), {
            type: "exit/set",
            browserId: id(1),
            expectedVersion: 0,
            setting: { kind: "proxy", source: "managed" },
          }),
        ).rejects.toMatchObject({ code: "unavailable" }),
        browsers.drain(),
      ]);
      expect(performance.now() - start).toBeLessThan(5500);
      expect(controller).toHaveBeenCalledOnce();
    } finally {
      pending.resolve();
    }
    expect(await issued).toEqual({ signedOut: true });
    await browsers.drain();
    expect(controller.mock.calls.map(([c]) => c.path)).toEqual(["/open", "/end"]);
  });

  it("does not wait for a device registration row to scan unrelated stops", async () => {
    const id = await seed(2);
    const pending = Promise.withResolvers<void>();
    const report = vi.fn();
    controller.mockImplementation(async ({ path, body }) => {
      if (path === "/device") {
        await pending.promise;
        return { device: body.device };
      }
      if (path === "/close") return { closed: true, ms: 123 };
      return { ended: true };
    });
    await db
      .updateTable("cloudBrowserExitDevices")
      .set({ state: "pending", publicKey: "test" })
      .where("browser", "=", id(1))
      .execute();
    await browsers.poll(report);
    try {
      await vi.waitFor(() => expect(controller.mock.calls[0]?.[0].path).toBe("/device"));
      await db
        .updateTable("cloudComputerBrowsers")
        .set({ state: "closing", closeDueAt: f.now })
        .where("browser", "=", id(1))
        .execute();
      await browsers.end(id(2), "other");
      await browsers.poll(report);
      await vi.waitFor(() => expect(controller.mock.calls[1]?.[0].path).toBe("/end"));
    } finally {
      pending.resolve();
      await browsers.shutdown();
    }
    expect(report).not.toHaveBeenCalled();
  });

  it("starts unrelated ends in this scan and the next while a close is stalled", async () => {
    const id = await seed(3);
    const pending = Promise.withResolvers<void>();
    controller.mockImplementation(async ({ path }) => {
      if (path === "/close") {
        await pending.promise;
        return { closed: true, ms: 123 };
      }
      if (path === "/end") return { ended: true };
      return { removed: true };
    });
    await db
      .updateTable("cloudComputerBrowsers")
      .set({ state: "closing", closeDueAt: f.now })
      .where("browser", "=", id(1))
      .execute();
    await browsers.end(id(2), "one");
    const ends = () =>
      controller.mock.calls.flatMap(([c]) => (c.path === "/end" ? [c.body.browser] : []));
    const first = browsers.drain();
    try {
      await vi.waitFor(() => expect(ends()).toEqual([id(2)]));
      await browsers.end(id(3), "two");
      const second = browsers.drain();
      await vi.waitFor(() => expect(ends()).toEqual([id(2), id(3)]));
      expect(controller.mock.calls.filter(([c]) => c.path === "/close")).toHaveLength(1);
      pending.resolve();
      await second;
    } finally {
      pending.resolve();
      await first;
    }
  });
});
