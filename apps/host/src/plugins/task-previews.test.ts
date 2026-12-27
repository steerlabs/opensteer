import { PluginTunnelError } from "./plugin-tunnel.js";
import Fastify from "fastify";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { PluginPages, PluginPageGateway } from "./plugin-page-gateway.js";
import { PagesPart } from "./parts/pages-part.js";
import { closeHttpServerNow } from "@opensteer/shared/httpServer";

import { createId } from "@opensteer/core";
import { expect, it, vi } from "vitest";
import { testHostApiContext } from "../server/test-host-api-context.js";
import { TaskPreviews } from "./task-previews.js";

it("keeps a preview on its original computer, withdraws streams on a move and never reopens it", async () => {
  const owner = testHostApiContext(createId("user")).session!;
  const other = testHostApiContext(createId("user")).session!;
  const task = createId("thread"),
    runner = createId("runner");
  const place = vi.fn(async () => runner);
  const close = vi.fn();
  const connect = vi.fn().mockResolvedValue({ port: 5173 });
  const previews = new TaskPreviews(place, { close, connect });
  const id = await previews.open(owner, task, 5173);
  expect(await previews.page(other.user.id, id)).toBeNull();
  expect(await previews.page(owner.user.id, id)).toMatchObject({ previewSession: owner.id });
  previews.close(other, id);
  const signal = new AbortController().signal;
  await previews.connect(owner.user.id, id, signal);
  expect(connect).toHaveBeenCalledWith(
    { preview: true, threadId: task, appId: id, port: 5173, targetRunnerId: runner },
    expect.any(AbortSignal),
  );
  place.mockResolvedValueOnce(createId("runner"));
  expect(await previews.page(owner.user.id, id)).toBeNull();
  expect(close).toHaveBeenCalledWith(id);
  expect(await previews.page(owner.user.id, id)).toBeNull();
  expect(() => previews.connect(owner.user.id, id, signal)).toThrow();
  expect(connect).toHaveBeenCalledTimes(1);
});
it("does not publish a preview when the task is unavailable and closes it on the owner's word", async () => {
  const owner = testHostApiContext(createId("user")).session!;
  const close = vi.fn();
  const place = vi.fn(
    async () => createId("runner") as ReturnType<typeof createId<"runner">> | null,
  );
  const previews = new TaskPreviews(place, { close, connect: vi.fn() });
  const task = createId("thread");
  place.mockResolvedValueOnce(null);
  await expect(previews.open(owner, task, 5173)).rejects.toMatchObject({ code: "not_found" });
  const id = await previews.open(owner, task, 5173);
  expect([...previews.ids()]).toEqual([id]);
  previews.close(owner, id);
  expect(close).toHaveBeenCalledWith(id);
  expect([...previews.ids()]).toEqual([]);
});

it("isolates HTML, returns on restart, carries hot reload and closes a live socket when the owner closes the preview", async () => {
  const owner = testHostApiContext(createId("user")).session!;
  const task = createId("thread"),
    runner = createId("runner");
  let location: string | undefined;
  let received: import("node:http").IncomingHttpHeaders | undefined;
  const local = createServer((req, res) => {
    received = req.headers;
    if (location) {
      res.writeHead(302, { location, refresh: "0; url=" + location });
      res.end();
      return;
    }
    res.setHeader("content-type", "text/html");
    res.setHeader("cache-control", "public, max-age=300");
    res.end("<h1>" + req.url + "</h1>");
  });
  const hot = new WebSocketServer({ server: local });
  hot.on("connection", (s) => s.send("reload"));
  local.listen(0, "127.0.0.1");
  await once(local, "listening");
  const dest = local.address();
  if (!dest || typeof dest === "string") throw new Error("No server");
  let listening = false;
  let refused = true;
  const previews = new TaskPreviews(async () => runner, {
    close: () => {},
    connect: async (spec, signal) => {
      if (refused || !("preview" in spec)) throw new Error("unavailable");
      if (!listening) throw new PluginTunnelError("offline", "", "preview_offline");
      const stream = connect({ host: "127.0.0.1", port: spec.port, signal });
      stream.on("error", () => {});
      await once(stream, "connect");
      return { stream, port: spec.port };
    },
  });
  const app = Fastify();
  const pages = new PluginPages({
    catalogue: { page: async () => null, pageView: vi.fn() },
    previews,
    pages: { errorResponse: PagesPart.prototype.errorResponse, response: vi.fn() },
    server: { connect: vi.fn() },
    sandbox: { page: vi.fn(), readStream: vi.fn(), discardStream: vi.fn() },
    plugins: { get: vi.fn() },
    assertOwner: async () => {},
  });
  const gateway = new PluginPageGateway({
    pages,
    identity: { isSessionCurrent: async () => true },
    signingKey: Buffer.alloc(32, 7),
    bridge: { info: vi.fn(), rpc: vi.fn(), openEvents: vi.fn() },
    canonicalOrigin: "https://home.example.test",
    appHostSuffix: "pages.example.test",
    deploymentId: createId("deployment"),
    realOrigins: true,
  });
  gateway.installHttp(app);
  gateway.installUpgrades(app);
  try {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No gateway");
    const id = await previews.open(owner, task, dest.port);
    const entry = new URL(
      gateway.entryUrl(id, owner, "dark", { host: "home.example.test" }, "/work?q=1")!,
    );
    const get = (url: string, cookie = "") =>
      app.inject({ url, headers: { host: entry.host, cookie, accept: "text/html" } });
    expect((await get("/")).statusCode).toBe(403);
    const start = await get(entry.pathname + entry.search);
    const cookie = start.headers["set-cookie"]!.toString().split(";")[0]!;
    expect(start.headers.location).toBe("/work?q=1");
    expect((await get(entry.pathname + entry.search)).statusCode).toBe(403);
    expect((await get("/", cookie)).headers.refresh).toBeUndefined();
    refused = false;
    const down = await get("/work?q=1", cookie);
    expect(down.statusCode).toBe(503);
    expect(down.body).toContain("Nothing is running here yet");
    expect(down.body).toContain(
      "Ask your agent to start the dev server. The page opens here by itself.",
    );
    expect(down.body).toContain("background:var(--os-bg);color:var(--os-text)");
    expect(down.headers.refresh).toBe("3");
    const post = await app.inject({
      method: "POST",
      url: "/",
      headers: { host: entry.host, origin: entry.origin, cookie, accept: "text/html" },
    });
    expect(post.statusCode).toBe(503);
    expect(post.headers.refresh).toBeUndefined();
    listening = true;
    expect((await get("/work?q=1", cookie)).body).toBe("<h1>/work?q=1</h1>");
    expect((await get("/asset.js", cookie)).headers["cache-control"]).toBe("private, no-store");
    expect((await get("/__opensteer/api/info", cookie)).statusCode).toBe(404);
    const guarded = await app.inject({
      url: "/",
      headers: {
        host: entry.host,
        cookie,
        "cf-connecting-ip": "test",
        "cf-ipcountry": "test",
        "cf-ray": "test",
        "true-client-ip": "test",
        "x-opensteer-test": "test",
      },
    });
    for (const name of [
      "cf-connecting-ip",
      "cf-ipcountry",
      "cf-ray",
      "true-client-ip",
      "x-opensteer-test",
    ])
      expect.soft(received?.[name], name).toBeUndefined();
    for (const capability of ["clipboard-read", "clipboard-write"])
      expect.soft(guarded.headers["permissions-policy"]).toContain(capability + "=()");
    for (const host of [
      "0.0.0.0",
      "127.0.0.2",
      "[::]",
      "[::ffff:127.0.0.1]",
      "foo.localhost",
      "external.example.test",
    ]) {
      location = "http://" + host + ":" + dest.port + "/private";
      const result = await get("/", cookie);
      expect.soft(result.statusCode, host).toBe(403);
      expect.soft(result.headers.location, host).toBeUndefined();
      expect.soft(result.headers.refresh, host).toBeUndefined();
      expect.soft(result.body.includes("outside this preview"), host).toBe(true);
    }
    for (const value of [
      "http://localhost:80/different-port",
      "//other.invalid/path",
      "/a/..//host/path",
      "http://127.0.0.1:" + dest.port + "//host/",
    ]) {
      location = value;
      expect.soft((await get("/", cookie)).statusCode, value).toBe(403);
    }
    for (const prefix of [
      "",
      "http://localhost:" + dest.port,
      "http://127.0.0.1:" + dest.port,
      "http://[::1]:" + dest.port,
      entry.origin,
    ]) {
      location = prefix + "/page?a=1#test";
      const result = await get("/", cookie);
      expect.soft(result.statusCode).toBe(302);
      expect.soft(result.headers.location).toBe("/page?a=1#test");
      expect.soft(result.headers.refresh).toBeUndefined();
    }
    location = undefined;
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/hot`, {
      headers: { host: entry.host, origin: entry.origin, cookie },
    });
    const signal = AbortSignal.timeout(3000);
    expect(String((await once(ws, "message", { signal }))[0])).toBe("reload");
    const closed = once(ws, "close", { signal });
    previews.close(owner, id);
    await closed;
    expect((await get("/", cookie)).statusCode).toBe(403);
  } finally {
    for (const socket of hot.clients) socket.terminate();
    await closeHttpServerNow(local);
    await app.close();
  }
});

it("keeps a stopped or refused preview in Opensteer, without a view or an HTTP request", async () => {
  const owner = testHostApiContext(createId("user")).session!;
  const task = createId("thread"),
    runner = createId("runner");
  const stream = { destroy: vi.fn(), write: vi.fn() };
  const connect = vi
    .fn()
    .mockRejectedValueOnce(new PluginTunnelError("offline", "", "preview_offline"))
    .mockRejectedValueOnce(new PluginTunnelError("disconnected"))
    .mockResolvedValue({ port: 5173, stream });
  const previews = new TaskPreviews(async () => runner, { close: vi.fn(), connect });
  const start = () => previews.openWhenReady(owner, task, 5173, new AbortController().signal);
  expect(await start()).toBeNull();
  expect([...previews.ids()]).toEqual([]);
  await expect(start()).rejects.toThrow("disconnected");
  expect([...previews.ids()]).toEqual([]);
  const id = await start();
  expect([...previews.ids()]).toEqual([id]);
  expect(stream.write).not.toHaveBeenCalled();
  expect(stream.destroy).toHaveBeenCalledOnce();
});
