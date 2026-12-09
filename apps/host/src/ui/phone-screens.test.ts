import { request, type IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { createId, type AppId, type DeploymentId } from "@opensteer/core";
import type { PluginCallResult } from "@opensteer/protocol";
import { appOriginKey } from "@opensteer/shared/appFrame";
import { appBridgeRequestHeader, appBridgeTokenHeader } from "@opensteer/shared/appSdk";
import { PluginPageGateway, type PluginPages } from "../plugins/plugin-page-gateway.js";
import { testHostApiContext } from "../server/test-host-api-context.js";
import { PhoneScreensBridge } from "./phone-screens-bridge.js";

/*
 * A phone interface's screens at their own origin, through the plugin page gateway. What can go
 * wrong:
 * - a screen reaches more than plugin calls as the person: storage, connections, Home tools;
 * - a call is not the person's own `plugins.call`, or its key is shared with another build's;
 * - a build's ticket, cookie, bridge token or event stream outlives its activation, even when the
 *   same build is made active again;
 * - one Home's ticket or cookie opens another Home's screens;
 * - a plugin's data notice never reaches a screen that subscribed to it.
 */

const deploymentId = "dep_33333333-3333-4333-8333-333333333333" as DeploymentId;
const screensId = "app_44444444-4444-4444-8444-444444444444" as AppId;
const nextId = "app_55555555-5555-4555-8555-555555555555" as AppId;
const session = testHostApiContext(createId("user")).session!;
const pluginId = "app_66666666-6666-4666-8666-666666666666";
afterEach(() => vi.useRealTimers());

async function home(signingKey = Buffer.alloc(32, 9)) {
  /** The page id of the screens the Home serves now; null on the standard interface. */
  let active: string | null = screensId;
  /** How many times each build was made active: the generation its sessions hold. */
  const activations = new Map<string, number>([[screensId, 1]]);
  const revoked = new Set<(appId: AppId) => void>();
  const data = new Map<string, Set<() => void>>();
  const calls: unknown[] = [];
  const screens = {
    screens: async (appId: string) =>
      appId === active
        ? {
            appId,
            stored: { sizeBytes: 1, bundle: { files: {} } } as never,
            activation: activations.get(appId)!,
          }
        : null,
  };
  const bridge = new PhoneScreensBridge({
    screens,
    ownerTools: {
      callTool: async (userId, input) => {
        calls.push({ userId, ...input });
        const result: PluginCallResult = { status: "completed", value: { rows: [] } };
        return { version: 1, result };
      },
    },
    pluginData: {
      observe: (plugin, listener) => {
        const set = data.get(plugin) ?? new Set();
        set.add(listener);
        data.set(plugin, set);
        return () => set.delete(listener);
      },
    },
    onRevoked: (listener) => {
      revoked.add(listener);
      return () => revoked.delete(listener);
    },
    realtime: { onSessionClosed: () => () => undefined },
  });
  // The pages the gateway serves: the active screens, drawn with the token the gateway signed.
  const pages: Pick<PluginPages, "page" | "respond" | "connect"> = {
    page: async (_user, id) => {
      const served = await screens.screens(id);
      return served
        ? {
            name: "Phone interface",
            version: 1,
            generation: served.activation,
            source: "screens",
            state: "running",
          }
        : null;
    },
    connect: async () => {
      throw new Error("Screens have no server");
    },
    respond: async (_user, _page, input) => ({
      status: 200,
      headers: { "content-type": "text/html" },
      body: Readable.from([`<p>screen ${input.path}</p><i>${input.bridgeToken ?? ""}</i>`]),
    }),
  };
  const gateway = new PluginPageGateway({
    pages,
    screensBridge: bridge,
    identity: { isSessionCurrent: async () => true },
    signingKey,
    canonicalOrigin: "http://127.0.0.1:1234",
    deploymentId,
    realOrigins: true,
  });
  const app = Fastify();
  gateway.installHttp(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const port = (app.server.address() as { port: number }).port;
  const appHost = (id: string) => `${appOriginKey(id)}.localhost:1234`;
  /** Enters the screens at `path` with a fresh ticket, as the phone's `plugins.page.view` does. */
  const enter = async (id: string = screensId, path = "/thread?row=t-1") => {
    const entry = new URL(gateway.entryUrl(id, session, "dark", { host: "127.0.0.1:1234" }, path)!);
    const response = await app.inject({
      url: entry.pathname + entry.search,
      headers: { host: entry.host, accept: "text/html" },
    });
    const cookie = String(response.headers["set-cookie"] ?? "").split(";", 1)[0]!;
    const token = /<i>([^<]*)<\/i>/u.exec(response.body)?.[1] ?? "";
    return { entry, response, cookie, token, host: entry.host };
  };
  const rpc = (
    opened: { host: string; cookie: string; token: string },
    method: string,
    params: Record<string, unknown>,
    idempotencyKey = "key-1",
  ) =>
    app.inject({
      method: "POST",
      url: "/__opensteer/api/rpc",
      headers: {
        host: opened.host,
        cookie: opened.cookie,
        "sec-fetch-site": "same-origin",
        "sec-fetch-dest": "empty",
        [appBridgeRequestHeader]: "1",
        [appBridgeTokenHeader]: opened.token,
      },
      payload: { method, params, idempotencyKey },
    });
  return {
    app,
    appHost,
    calls,
    enter,
    port,
    rpc,
    gateway,
    /** The plugins whose data notices some stream listens for. */
    observed: () => [...data].filter(([, listeners]) => listeners.size).map(([plugin]) => plugin),
    notify: (plugin: string) => {
      for (const listener of data.get(plugin) ?? []) listener();
    },
    /** Another build is active (or none): what the Home's revocation does at that moment. */
    activate: (id: string | null) => {
      const before = active;
      active = id;
      if (id !== null && id !== before) activations.set(id, (activations.get(id) ?? 0) + 1);
      if (before && before !== id) {
        for (const listener of revoked) listener(before as AppId);
        gateway.revoke(before);
      }
    },
    close: () => app.close(),
  };
}

it("serves the active build's screens at a path and calls only the person's plugins through them", async () => {
  const h = await home();
  try {
    const opened = await h.enter();
    expect(opened.entry.host).toBe(h.appHost(screensId));
    expect(opened.response.statusCode).toBe(200);
    expect(opened.response.body).toContain("screen /thread?row=t-1");
    expect(opened.token).not.toBe("");

    const called = await h.rpc(opened, "plugins.call", {
      pluginId,
      tool: "listThreads",
      input: {},
    });
    expect(called.json()).toEqual({
      ok: true,
      result: { status: "completed", value: { rows: [] } },
    });
    expect(h.calls).toEqual([
      {
        userId: session.user.id,
        pluginId,
        tool: "listThreads",
        input: {},
        idempotencyKey: expect.stringMatching(/^[0-9a-f]{64}$/u),
      },
    ]);
    // The same key from the next build's screen is another call.
    h.activate(nextId);
    const next = await h.enter(nextId);
    await h.rpc(next, "plugins.call", { pluginId, tool: "listThreads", input: {} });
    const [first, second] = h.calls as { idempotencyKey: string }[];
    expect(second!.idempotencyKey).not.toBe(first!.idempotencyKey);

    // Nothing else is on a screen's bridge.
    for (const method of ["kv.get", "tools.call", "home.tools.call", "connections.list"]) {
      const refused = await h.rpc(next, method, { key: "a", name: "x", input: {} });
      expect(refused.json(), method).toMatchObject({
        ok: false,
        error: { code: "bad_request", reason: "unknown-method" },
      });
    }
  } finally {
    await h.close();
  }
});

it("ends a build's ticket, cookie, bridge token and streams once another build or the standard interface is active", async () => {
  const h = await home();
  try {
    const opened = await h.enter();
    const spare = new URL(
      h.gateway.entryUrl(screensId, session, "dark", { host: "127.0.0.1:1234" }, "/")!,
    );
    const stream = await new Promise<IncomingMessage>((resolve, reject) =>
      request(
        {
          host: "127.0.0.1",
          port: h.port,
          path: `/__opensteer/api/events?kinds=plugin:${pluginId}&token=${encodeURIComponent(opened.token)}`,
          headers: { host: opened.host, cookie: opened.cookie },
        },
        resolve,
      )
        .on("error", reject)
        .end(),
    );
    expect(stream.statusCode).toBe(200);
    const chunks = stream[Symbol.asyncIterator]();
    const next = async () => String((await chunks.next()).value ?? "");
    expect(await next()).toContain(": connected");
    h.notify(pluginId);
    expect(await next()).toContain(`"kinds":["plugin:${pluginId}"]`);

    h.activate(nextId);
    // The open stream ends at once, not at a recheck.
    await expect(chunks.next()).resolves.toMatchObject({ done: true });
    expect(
      (await h.app.inject({ url: "/", headers: { host: opened.host, cookie: opened.cookie } }))
        .statusCode,
    ).toBe(403);
    expect(
      (await h.app.inject({ url: spare.pathname + spare.search, headers: { host: spare.host } }))
        .statusCode,
    ).toBe(403);
    expect(
      (await h.rpc(opened, "plugins.call", { pluginId, tool: "t", input: {} })).statusCode,
    ).toBe(403);

    // The next build's screens, then the standard interface: nothing at all.
    const later = await h.enter(nextId);
    expect(later.response.statusCode).toBe(200);
    h.activate(null);
    expect(
      (await h.app.inject({ url: "/", headers: { host: later.host, cookie: later.cookie } }))
        .statusCode,
    ).toBe(403);
    expect(h.gateway.entryUrl(nextId, session, "dark", { host: "127.0.0.1:1234" })).toBeDefined();
    const refused = await h.enter(nextId);
    expect(refused.response.statusCode).toBe(403);
  } finally {
    await h.close();
  }
});

it("keeps an earlier activation's cookie and bridge token dead when the same build is active again", async () => {
  const h = await home();
  try {
    const first = await h.enter();
    expect(first.response.statusCode).toBe(200);
    const page = (opened: { host: string; cookie: string }) =>
      h.app
        .inject({ url: "/", headers: { host: opened.host, cookie: opened.cookie } })
        .then((response) => response.statusCode);
    const call = (opened: { host: string; cookie: string; token: string }) =>
      h.rpc(opened, "plugins.call", { pluginId, tool: "t", input: {} }).then((r) => r.statusCode);
    // A → B → A, and Standard → A: each time A is active again its earlier sessions stay ended.
    h.activate(nextId);
    h.activate(screensId);
    expect(await page(first)).toBe(403);
    expect(await call(first)).toBe(403);
    const second = await h.enter();
    expect(await page(second)).toBe(200);
    expect(await call(second)).toBe(200);
    h.activate(null);
    h.activate(screensId);
    for (const earlier of [first, second]) {
      expect(await page(earlier)).toBe(403);
      expect(await call(earlier)).toBe(403);
    }
    expect(await page(await h.enter())).toBe(200);
  } finally {
    await h.close();
  }
});

it("listens only for the plugins a stream's kinds name with a plugin id", async () => {
  const h = await home();
  try {
    const opened = await h.enter();
    const kinds = [
      `plugin:${pluginId}`,
      `plugin:${pluginId}`,
      "plugin:",
      `plugin:${"x".repeat(201)}`,
      "kv",
      "tasks",
      pluginId,
    ].join(",");
    const stream = await new Promise<IncomingMessage>((resolve, reject) =>
      request(
        {
          host: "127.0.0.1",
          port: h.port,
          path: `/__opensteer/api/events?kinds=${encodeURIComponent(kinds)}&token=${encodeURIComponent(opened.token)}`,
          headers: { host: opened.host, cookie: opened.cookie },
        },
        resolve,
      )
        .on("error", reject)
        .end(),
    );
    expect(stream.statusCode).toBe(200);
    const chunks = stream[Symbol.asyncIterator]();
    expect(String((await chunks.next()).value)).toContain(": connected");
    expect(h.observed()).toEqual([pluginId]);
    stream.destroy();
  } finally {
    await h.close();
  }
});

it("refuses one Home's ticket and cookie at another Home's screens", async () => {
  const first = await home(Buffer.alloc(32, 1));
  const second = await home(Buffer.alloc(32, 2));
  try {
    const opened = await first.enter();
    const ticket = opened.entry.pathname + opened.entry.search;
    // Spent at the first Home; a fresh one taken to the second Home.
    const fresh = new URL(
      first.gateway.entryUrl(screensId, session, "dark", { host: "127.0.0.1:1234" }, "/")!,
    );
    for (const url of [ticket, fresh.pathname + fresh.search])
      expect(
        (await second.app.inject({ url, headers: { host: fresh.host } })).statusCode,
        url,
      ).toBe(403);
    expect(
      (await second.app.inject({ url: "/", headers: { host: opened.host, cookie: opened.cookie } }))
        .statusCode,
    ).toBe(403);
    expect(
      (await second.rpc(opened, "plugins.call", { pluginId, tool: "t", input: {} })).statusCode,
    ).toBe(403);
    expect(second.calls).toEqual([]);
  } finally {
    await first.close();
    await second.close();
  }
});
