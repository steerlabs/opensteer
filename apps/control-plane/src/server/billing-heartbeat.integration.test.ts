import { randomBytes } from "node:crypto";
import { opensteerAccountNativeOAuthClients } from "@opensteer/core";
import { sql } from "kysely";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryConnectProvider } from "../account/memory-connect-provider.test-support.js";
import {
  cloudComputerFixture,
  integration,
} from "../cloud-computers/cloud-computers.test-support.js";
import type { ControlPlaneConfig } from "../config.js";
import { startControlPlane } from "./runtime.js";

/** The real service, its pass as it runs when it starts, and nothing that leaves this process. */
integration("the heartbeat of the billing pass", () => {
  const f = cloudComputerFixture({ snapshotCapacity: 20 });
  const heartbeat = vi.fn();
  const asked = vi.fn<(path: string) => void>();
  const real = globalThis.fetch;
  let broken: string | undefined;
  let releases: PromiseWithResolvers<Response>;
  let service: Awaited<ReturnType<typeof startControlPlane>> | undefined;

  function stripe(path: string): unknown {
    const [kind, id] = path.replace("/v1/", "").split("/");
    if (kind === "prices")
      return {
        id,
        active: true,
        currency: "usd",
        unit_amount: 2900,
        recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
      };
    if (kind === "billing_portal") {
      const [on, off] = [{ enabled: true }, { enabled: false }];
      return {
        id: path.split("/").at(-1),
        active: true,
        is_default: false,
        features: {
          customer_update: off,
          invoice_history: off,
          subscription_update: off,
          payment_method_update: on,
          subscription_cancel: on,
        },
      };
    }
    if (kind === "subscriptions" && id !== broken) return f.subscriptions.get(id!);
    return undefined;
  }
  beforeEach(() => {
    broken = undefined;
    releases = Promise.withResolvers();
    heartbeat.mockClear();
    asked.mockClear();
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === "127.0.0.1") return real(input, init);
      if (url.pathname === "/steerlabs/opensteer/releases.atom") {
        asked(url.pathname);
        return releases.promise;
      }
      if (url.hostname === "heartbeat.example.test") {
        heartbeat();
        return new Response("");
      }
      const found = url.hostname === "api.stripe.com" ? stripe(url.pathname) : undefined;
      asked(url.pathname);
      return found
        ? new Response(JSON.stringify(found))
        : new Response("{}", { status: url.hostname === "api.stripe.com" ? 500 : 404 });
    });
  });
  afterEach(async () => {
    await service?.close();
    service = undefined;
    vi.unstubAllGlobals();
  });

  const key = () => randomBytes(32).toString("base64url");
  async function start(more: Partial<ControlPlaneConfig["cloudComputers"]> = {}) {
    service = await startControlPlane(
      {
        environment: "test",
        databaseUrl: process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL!,
        listenHost: "127.0.0.1",
        listenPort: 0,
        publicOrigin: f.publicOrigin,
        portalOrigin: f.portalOrigin,
        authSecret: key(),
        adoptionOperationKey: key(),
        personalAccountLinkOperationKey: key(),
        googleClientId: "unused",
        googleClientSecret: "unused",
        connectDomain: "connect.example.test",
        nativeOAuthClients: opensteerAccountNativeOAuthClients,
        cloudComputers: {
          ...f.config,
          heartbeatUrl: new URL("https://heartbeat.example.test/billing"),
          ...more,
        },
      } as unknown as ControlPlaneConfig,
      { connectProvider: new MemoryConnectProvider() },
    );
  }
  const reads = (subscription: string) =>
    asked.mock.calls.filter(([path]) => path.endsWith("/" + subscription)).length;

  it("comes once, after a pass that read every subscription", async () => {
    const [one, two] = [await f.buy(), await f.buy()];
    await start();
    await vi.waitFor(() => expect(heartbeat).toHaveBeenCalledOnce(), 10_000);
    expect([reads(one.order.subscription), reads(two.order.subscription)]).toEqual([1, 1]);
  });

  it("waits for a subscription somebody else holds, rather than pass it over", async () => {
    const [held, free] = [await f.buy(), await f.buy()];
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holding = f.database.transaction().execute(async (tx) => {
      await sql`select from cloud_computers where id=${held.id} for no key update`.execute(tx);
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    try {
      await start();
      // Everything it could do is done.
      await vi.waitFor(async () => {
        const { rows } = await sql<{ waiting: string }>`select count(*) as waiting
        from pg_stat_activity where datname=current_database() and wait_event_type='Lock'`.execute(
          f.other,
        );
        expect(Number(rows[0]!.waiting) + heartbeat.mock.calls.length).toBeGreaterThan(0);
      }, 10_000);
      expect(heartbeat).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await holding;
    }
    await vi.waitFor(() => expect(heartbeat).toHaveBeenCalledOnce(), 10_000);
    expect([reads(held.order.subscription), reads(free.order.subscription)]).toEqual([1, 1]);
  });

  it("does not come after a pass in which one read failed", async () => {
    const [bad, good] = [await f.buy(), await f.buy()];
    broken = bad.order.subscription;
    await start();
    await vi.waitFor(
      () => expect(reads(bad.order.subscription) * reads(good.order.subscription)).toBe(1),
      10_000,
    );
    await service!.close();
    service = undefined;
    expect(heartbeat).not.toHaveBeenCalled();
  });

  it("does not come from a replica that left the pass to another", async () => {
    await f.buy();
    await f.other.connection().execute(async (connection) => {
      const lock = sql`hashtextextended('cloud-computer-billing-reconcile',0)`;
      await sql`select pg_advisory_lock(${lock})`.execute(connection);
      try {
        await start();
        await service!.close();
        service = undefined;
      } finally {
        await sql`select pg_advisory_unlock(${lock})`.execute(connection);
      }
    });
    expect(heartbeat).not.toHaveBeenCalled();
  });

  it("looks for releases every 30 seconds without overlapping a slow look", async () => {
    const looks = () => asked.mock.calls.filter(([path]) => path.endsWith("/releases.atom")).length;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await start({
        restoreRead: {
          database: "0001_read",
          postgres: `postgres:18-alpine@sha256:${"e".repeat(64)}`,
        },
      });
      await vi.waitFor(() => expect(looks()).toBe(1));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(looks()).toBe(1);
      releases.resolve(new Response("<feed/>"));
      releases = Promise.withResolvers();
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(looks()).toBe(2));
    } finally {
      releases.resolve(new Response("<feed/>"));
      vi.useRealTimers();
    }
  });

  it("ends only after the look at the public releases, which still needs the database", async () => {
    await start({
      restoreRead: {
        database: "0001_read",
        postgres: `postgres:18-alpine@sha256:${"e".repeat(64)}`,
      },
    });
    await vi.waitFor(() =>
      expect(asked).toHaveBeenCalledWith("/steerlabs/opensteer/releases.atom"),
    );
    const ended = vi.fn();
    const closing = service!.close().then(ended);
    await expect(vi.waitFor(() => expect(ended).toHaveBeenCalled())).rejects.toThrow();
    releases.resolve(new Response("<feed/>"));
    await closing;
  });
});
