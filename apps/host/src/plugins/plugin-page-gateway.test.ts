import Fastify, { LogController } from "fastify";
import websocket from "@fastify/websocket";
import { once } from "node:events";
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { connect } from "node:net";
import { duplexPair } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, expect, it, vi } from "vitest";
import { createId, type DeploymentId } from "@opensteer/core";
import { phoneScreensAppId } from "@opensteer/protocol";
import { desktopHomeUiOrigin } from "@opensteer/protocol/desktop";
import { appOriginHeader, appOriginKey } from "@opensteer/shared/appFrame";
import { closeHttpServerNow } from "@opensteer/shared/httpServer";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { PluginPageGateway, hasAppAuthority, type PluginPages } from "./plugin-page-gateway.js";
import {
  appGatewayCookieName,
  requestAppHttp,
  appRequestBodyMaxBytes,
  appOriginCookies,
  appOriginSetCookie,
} from "./plugin-tunnel.js";
import { registerResponseCompression } from "../server/response-compression.js";
import { rejectDuplicateCredentialHeaders } from "../identity/request-credential-headers.js";
import { testHostApiContext } from "../server/test-host-api-context.js";

const deploymentId = "dep_33333333-3333-4333-8333-333333333333" as DeploymentId;
const homeUiOrigin = desktopHomeUiOrigin(deploymentId);
const appId = "app_11111111-1111-4111-8111-111111111111";
const otherApp = "app_22222222-2222-4222-8222-222222222222";
const key = appOriginKey(appId);
const authority = `${key}.localhost:1234`;
const origin = `http://${authority}`;
const signingKey = Buffer.alloc(32, 7);
const session = testHostApiContext(createId("user")).session!;
const secondSession = testHostApiContext(createId("user")).session!;
const deadline = <T>(promise: Promise<T>) =>
  withTimeout(promise, 3_000, { timeoutError: () => new Error("Gateway event did not arrive") });
afterEach(() => vi.useRealTimers());

/** A networked Home whose apps are at `https://<appkey>.<suffix>`, a site apart from its own. */
const cloud = {
  canonical: "https://cc-1234.home-trial.example.test",
  suffix: "cc-1234.apps.example.net",
} as const;

async function fixture(
  networked?: { readonly canonical: string; readonly suffix: string },
  currentPage?: () => Promise<{ version: number; generation: number }>,
) {
  const seen: { path: string; headers: IncomingHttpHeaders }[] = [];
  const upstream = createServer((req, res) => {
    seen.push({ path: req.url!, headers: req.headers });
    if (req.url === "/upgrade-refused") {
      res.writeHead(401, {
        "set-cookie": "login=expired; Path=/x",
        "content-type": "text/plain",
        "x-frame-options": "DENY",
      });
      res.end("App login required");
    } else if (req.url === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write("data: ready\n\n");
    } else if (req.url === "/upload") {
      let length = 0;
      req.on("data", (chunk: Buffer) => (length += chunk.length));
      req.once("end", () => res.end(String(length)));
    } else if (req.url === "/redirect" || req.url === "/redirect-relative-loopback") {
      res.writeHead(307, {
        location:
          req.url === "/redirect"
            ? "http://localhost:1/login?q=1#here"
            : "//[::1]:1/login?q=1#here",
        "cache-control": "public, max-age=20",
      });
      res.end();
    } else if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html", "cache-control": "public, max-age=900" });
      res.end("<h1>App</h1>");
    } else {
      res.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "public, max-age=20",
        "content-security-policy": "default-src 'none'",
        "clear-site-data": '"*"',
        "x-frame-options": "DENY",
        "set-cookie": [
          "login=yes; Domain=localhost; Path=/private; HttpOnly; Max-Age=30; SameSite=Strict",
          "cart[items]=3; Domain=localhost",
          "prefs=lang=en,theme=dark",
          "opensteer-app=evil",
          `${appGatewayCookieName}=evil`,
        ],
      });
      res.end(JSON.stringify({ app: "a".repeat(4_000) }));
    }
  });
  const wsServer = new WebSocketServer({ noServer: true });
  upstream.on("upgrade", (req, socket, head) => {
    socket.on("error", () => undefined);
    if (req.url === "/upgrade-refused") {
      socket.end(
        "HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nSet-Cookie: login=expired; Path=/x\r\nSet-Cookie: user:id=7,language=en\r\nX-Frame-Options: DENY\r\nContent-Length: 18\r\n\r\nApp login required",
      );
    } else wsServer.handleUpgrade(req, socket, head, (ws) => wsServer.emit("connection", ws, req));
  });
  wsServer.on("connection", (socket, req) => {
    seen.push({ path: req.url!, headers: req.headers });
    socket.send("server-head");
    socket.on("message", (data) => socket.send(data));
  });
  const up = once(upstream, "listening", { signal: AbortSignal.timeout(3_000) });
  upstream.listen(0, "127.0.0.1");
  await up;
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("No app port");
  const streams = new Set<import("node:stream").Duplex>();
  const dial = async (signal: AbortSignal) => {
    const [host, runner] = duplexPair();
    const tcp = connect({ host: "127.0.0.1", port: address.port, signal });
    for (const stream of [host, runner, tcp]) {
      streams.add(stream);
      stream.on("error", () => undefined);
      stream.once("close", () => streams.delete(stream));
    }
    host.once("close", () => {
      runner.destroy();
      tcp.destroy();
    });
    tcp.once("close", () => {
      runner.destroy();
      host.destroy();
    });
    runner.pipe(tcp).pipe(runner);
    return { stream: host, port: address.port };
  };
  let member = true;
  const ended = new Set<string>();
  /** The person's other devices: whether they may come here, and which logins are theirs. */
  const devices = { allowed: true, remote: new Set<string>() };
  const gateways = new Set<PluginPageGateway>();
  // The page of a plugin whose server part is running, answered through the real tunnel request.
  const pages: Pick<PluginPages, "page" | "respond" | "connect"> = {
    page: async () =>
      member
        ? {
            name: "App",
            source: "server",
            state: "running",
            ...(currentPage ? await currentPage() : { version: 1, generation: 1 }),
          }
        : null,
    connect: async (_user, _plugin, _page, signal) => dial(signal),
    respond: (_user, _page, input) => requestAppHttp({ ...input, connect: dial }),
  };
  const logs: string[] = [];
  const app = Fastify({
    logger: {
      level: "info",
      stream: new (await import("node:stream")).Writable({
        write(chunk, _encoding, done) {
          logs.push(String(chunk));
          done();
        },
      }),
    },
    logController: new LogController({
      disableRequestLogging: (req) =>
        hasAppAuthority(req.headers, { realOrigins: true, appHostSuffix: networked?.suffix }),
    }),
  });
  const makeGateway = () => {
    const made = new PluginPageGateway({
      pages,
      identity: {
        isSessionCurrent: async (sessionId, _user, expected) =>
          !ended.has(sessionId) && !(expected?.remote === false && devices.remote.has(sessionId)),
      },
      devicesAllowed: () => devices.allowed,
      signingKey,
      canonicalOrigin: networked?.canonical ?? "http://127.0.0.1:1234",
      deploymentId,
      realOrigins: true,
      ...(networked ? { appHostSuffix: networked.suffix } : {}),
    });
    gateways.add(made);
    return made;
  };
  const gateway = makeGateway();
  gateway.installHttp(app);
  app.addHook("onRequest", rejectDuplicateCredentialHeaders);
  app.addHook("onRequest", async (_req, reply) => {
    reply.header("x-host-only", "yes");
  });
  await registerResponseCompression(app);
  await app.register(websocket);
  const hostRoute = vi.fn(async () => ({ host: true }));
  const completed = vi.fn();
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("x-host-send", "yes");
    return payload;
  });
  app.get(
    "/v1/rpc/bootstrap.get",
    {
      onResponse: async () => {
        completed();
      },
      preValidation: () => {
        throw new Error("Host validation reached");
      },
    },
    hostRoute,
  );
  app.post("/v1/rpc/bootstrap.get", hostRoute);
  let inheritedUpgrades = 0;
  const inherited = app.server.listeners("upgrade");
  app.server.removeAllListeners("upgrade");
  app.server.on("upgrade", (req, socket, head) => {
    inheritedUpgrades++;
    for (const listener of inherited) listener.call(app.server, req, socket, head);
  });
  gateway.installUpgrades(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const hostAddress = app.server.address();
  if (!hostAddress || typeof hostAddress === "string") throw new Error("No Host port");
  const homeHost = networked ? new URL(networked.canonical).host : "127.0.0.1:1234";
  const appHost = networked ? `${key}.${networked.suffix}` : authority;
  const entry = (value = session, id = appId) =>
    gateway.entryUrl(id, value, "dark", { host: homeHost })!;
  const inject = (path: string, cookie?: string, extra: IncomingHttpHeaders = {}) =>
    app.inject({
      url: path,
      headers: { host: appHost, ...(cookie ? { cookie } : {}), ...extra },
    });
  return {
    app,
    gateway,
    entry,
    inject,
    seen,
    logs,
    ended,
    devices,
    hostRoute,
    completed,
    hostPort: hostAddress.port,
    appHost,
    makeGateway,
    removeMember: () => {
      member = false;
    },
    revoke: (id: string) => {
      for (const made of gateways) made.revoke(id);
    },
    inheritedUpgrades: () => inheritedUpgrades,
    close: async () => {
      await app.close();
      for (const client of wsServer.clients) client.terminate();
      for (const stream of streams) stream.destroy();
      await closeHttpServerNow(upstream);
    },
  };
}

it("ends a versioned owner page at handover and accepts a fresh entry for the next version", async () => {
  let current = 1;
  let generation = 1;
  const f = await fixture(undefined, async () => ({ version: current, generation }));
  try {
    // A fresh entry pins the activation current when it is redeemed.
    const ticket = () =>
      new URL(f.gateway.entryUrl(appId, session, "dark", { host: "127.0.0.1:1234" })!);
    const entry = ticket();
    const cookie = cookieOf(await f.inject(entry.pathname + entry.search));
    expect((await f.inject("/", cookie)).statusCode).toBe(200);
    current = 2;
    generation = 2;
    expect((await f.inject("/", cookie)).statusCode).toBe(403);
    const next = ticket();
    const replacement = cookieOf(await f.inject(next.pathname + next.search));
    expect((await f.inject("/", replacement)).statusCode).toBe(200);
    current = 1;
    generation = 3;
    expect((await f.inject("/", cookie)).statusCode).toBe(403);
    const restored = ticket();
    const restoredCookie = cookieOf(await f.inject(restored.pathname + restored.search));
    expect((await f.inject("/", restoredCookie)).statusCode).toBe(200);
  } finally {
    await f.close();
  }
});
function cookieOf(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers["set-cookie"];
  const cookie = (Array.isArray(raw) ? raw : [raw]).find(
    (value) => typeof value === "string" && value.startsWith(`${appGatewayCookieName}=`),
  );
  if (typeof cookie !== "string") throw new Error("Missing gateway cookie");
  return cookie.split(";")[0]!;
}

it("hijacks app authorities before Host hooks, matched routes, parsing and compression, including refusals", async () => {
  const f = await fixture();
  try {
    const url = new URL(f.entry());
    const first = await f.inject(url.pathname + url.search);
    const cookie = cookieOf(first);
    expect(first.headers["cache-control"]).toBe("private, no-store");
    for (const path of [
      "/v1/rpc/bootstrap.get",
      "/missing",
      "/v1/shell/connect",
      "/v1/computer-use/display",
    ]) {
      const result = await f.inject(path, cookie, { "accept-encoding": "gzip" });
      expect(result.statusCode).toBe(200);
      expect(result.headers["content-encoding"]).toBeUndefined();
      expect(result.headers.vary).toBeUndefined();
      expect(result.headers["x-host-only"]).toBeUndefined();
      expect(result.headers["x-host-send"]).toBeUndefined();
      expect(result.headers["clear-site-data"]).toBeUndefined();
      expect(result.headers["x-frame-options"]).toBeUndefined();
      expect(result.headers["content-security-policy"]).toBe(
        `frame-ancestors app://opensteer ${homeUiOrigin} http://localhost:1234 http://127.0.0.1:1234`,
      );
      expect(result.headers["cache-control"]).toBe("private, max-age=20");
      expect(result.headers["referrer-policy"]).toBe("same-origin");
    }
    const body = "not json";
    const post = await f.app.inject({
      method: "POST",
      url: "/v1/rpc/bootstrap.get",
      headers: {
        host: authority,
        cookie,
        "content-type": "application/json",
        authorization: "Basic app-login",
      },
      payload: body,
    });
    expect(post.statusCode).toBe(200);
    for (const path of ["/v1/rpc/bootstrap.get", "/missing"]) {
      const refusal = await f.inject(path);
      expect(refusal.statusCode).toBe(403);
      expect(refusal.body).toContain("opensteer-app:ready");
      expect(refusal.headers["x-host-only"]).toBeUndefined();
      expect(refusal.headers["cache-control"]).toBe("private, no-store");
    }
    const upperHost = await f.inject("/v1/rpc/bootstrap.get", cookie, {
      host: authority.toUpperCase(),
    });
    expect(upperHost.statusCode).toBe(200);
    expect(upperHost.headers["x-host-only"]).toBeUndefined();
    const invalid = await f.inject("/v1/rpc/bootstrap.get", cookie, {
      [appOriginHeader]: "invalid",
    });
    expect(invalid.statusCode).toBe(403);
    expect(f.hostRoute).not.toHaveBeenCalled();
    expect(f.completed).toHaveBeenCalled();
    expect(f.logs.join("")).not.toContain(url.searchParams.get("opensteer-ticket"));
    const ordinary = await f.app.inject({ url: "/missing" });
    expect(ordinary.headers["x-host-only"]).toBe("yes");
  } finally {
    await f.close();
  }
});

it("uses one-use, expiring, bounded tickets ahead of cookies and binds restart-safe signatures to app and exact origin", async () => {
  const f = await fixture();
  try {
    const ticket = new URL(f.entry());
    const entryPath = ticket.pathname + ticket.search;
    const first = await f.inject(entryPath);
    const cookie = cookieOf(first);
    expect(first.headers["set-cookie"]).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/HttpOnly; Secure; SameSite=None; Partitioned; Path=\//u),
      ]),
    );
    expect(f.seen.at(-1)?.path).toBe("/");
    expect((await f.inject(entryPath)).statusCode).toBe(403);
    expect((await f.inject(entryPath, cookie)).statusCode).toBe(200);
    expect((await f.inject(`/cookies${ticket.search}`, cookie)).headers["cache-control"]).toBe(
      "private, no-store",
    );
    const replacement = new URL(f.entry(secondSession));
    const replaced = await f.inject(replacement.pathname + replacement.search, cookie);
    const nextCookie = cookieOf(replaced);
    expect(nextCookie).not.toBe(cookie);
    f.ended.add(session.id);
    expect((await f.inject("/", cookie)).statusCode).toBe(403);
    expect((await f.inject("/", nextCookie)).statusCode).toBe(200);
    expect((await f.inject("/", nextCookie + "x")).statusCode).toBe(403);
    expect(
      (await f.inject("/", nextCookie, { host: `${appOriginKey(otherApp)}.localhost:1234` }))
        .statusCode,
    ).toBe(403);
    expect((await f.inject("/", nextCookie, { host: `${key}.localhost:9999` })).statusCode).toBe(
      403,
    );
    const restarted = Fastify();
    f.makeGateway().installHttp(restarted);
    try {
      expect(
        (await restarted.inject({ url: "/", headers: { host: authority, cookie: nextCookie } }))
          .statusCode,
      ).toBe(200);
    } finally {
      await restarted.close();
    }
    const expiredTicket = new URL(f.entry(secondSession));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60_001);
    expect((await f.inject(expiredTicket.pathname + expiredTicket.search)).statusCode).toBe(403);
    expect(
      (await f.inject(expiredTicket.pathname + expiredTicket.search, nextCookie)).statusCode,
    ).toBe(200);
    const oldest = new URL(f.entry(secondSession));
    for (let n = 0; n < 4_096; n++) f.entry(secondSession);
    expect((await f.inject(oldest.pathname + oldest.search)).statusCode).toBe(403);
    vi.setSystemTime(Date.now() + 30 * 24 * 60 * 60 * 1_000);
    expect((await f.inject("/", nextCookie)).statusCode).toBe(403);
  } finally {
    await f.close();
  }
});

it("rewrites only exact cookie prefixes, strips planted and gateway cookies, reserves its cookie and forwards app authorization", async () => {
  expect(
    appOriginCookies(
      "planted=x; __host-a=b; %5f%5fHost-a=b;  __Host-spaced=x; __Host-good=raw%3D; __Host-opensteer-app=secret",
    ),
  ).toBe("good=raw%3D");
  expect(
    appOriginSetCookie(
      "a=b; Path=/x; Domain=other; HttpOnly; Expires=Wed, 21 Oct 2030 07:28:00 GMT; Max-Age=3; SameSite=Strict",
    ),
  ).toBe(
    "__Host-a=b; Path=/; Secure; SameSite=None; Partitioned; HttpOnly; Expires=Wed, 21 Oct 2030 07:28:00 GMT; Max-Age=3",
  );
  for (const value of [
    "opensteer-app=x",
    "__Host-opensteer-app=x",
    " opensteer-app=x",
    "a b=x",
    "noequals",
  ])
    expect(appOriginSetCookie(value)).toBeUndefined();
  const f = await fixture();
  try {
    const url = new URL(f.entry());
    const cookie = cookieOf(await f.inject(url.pathname + url.search));
    const result = await f.inject(
      "/cookies",
      `${cookie}; planted=x; __Host-login=yes; __host-fake=x`,
      { authorization: "Basic app-login" },
    );
    expect(f.seen.at(-1)?.headers.cookie).toBe("login=yes");
    expect(f.seen.at(-1)?.headers.authorization).toBe("Basic app-login");
    expect(result.headers["set-cookie"]).toEqual([
      "__Host-login=yes; Path=/; Secure; SameSite=None; Partitioned; HttpOnly; Max-Age=30",
      "__Host-cart[items]=3; Path=/; Secure; SameSite=None; Partitioned",
      "__Host-prefs=lang=en,theme=dark; Path=/; Secure; SameSite=None; Partitioned",
    ]);
  } finally {
    await f.close();
  }
});

it("enforces Fetch Metadata and Origin isolation and emits Connect and Safari-aware entry URLs", async () => {
  const f = await fixture();
  try {
    const url = new URL(f.entry());
    const cookie = cookieOf(await f.inject(url.pathname + url.search));
    const cases = [
      ["GET", { "sec-fetch-site": "same-origin" }, 200],
      ["POST", { "sec-fetch-site": "none" }, 200],
      ["GET", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" }, 200],
      ["HEAD", { "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate" }, 200],
      ["GET", { "sec-fetch-site": "same-site" }, 403],
      ["POST", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" }, 403],
      ["GET", { origin: "null" }, 403],
      ["POST", { origin: "https://other.test" }, 403],
      ["POST", { origin }, 200],
    ] as const;
    for (const [method, headers, status] of cases)
      expect(
        (
          await f.app.inject({
            method,
            url: "/api",
            headers: { host: authority, cookie, ...headers },
          })
        ).statusCode,
      ).toBe(status);
    const entry = (host: string, agent = "") =>
      f.gateway.entryUrl(appId, session, "light", { host, "user-agent": agent });
    expect(entry("127.0.0.1:1234", "Version/18 Safari/605")).toBeUndefined();
    expect(entry("127.0.0.1:1234", "Chrome/130 Safari/605")).toContain(origin);
    expect(entry("localhost:1234")).toContain(".localhost:1234/?");
    expect(entry("localhost:9999")).toBeUndefined();
    expect(entry("192.168.1.2:1234")).toBeUndefined();
    expect(entry("server.example.test")).toBeUndefined();
    const connectEntry = entry(
      "connect-11111111-2222-4333-8444-555555555555.example.test",
      "Safari/605",
    )!;
    const connected = new URL(connectEntry);
    expect(connected.origin).toBe(`https://${key}-11111111222243338444555555555555.example.test`);
    const response = await f.inject(connected.pathname + connected.search, undefined, {
      [appOriginHeader]: connected.origin,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-security-policy"]).toBe(
      `frame-ancestors app://opensteer ${homeUiOrigin} https://connect-11111111-2222-4333-8444-555555555555.example.test`,
    );
  } finally {
    await f.close();
  }
});

it("keeps the loopback and Connect entry URLs and their framing byte for byte", async () => {
  const f = await fixture();
  try {
    const ticket = "[A-Za-z0-9_-]{43}";
    const entry = (host: string) => f.gateway.entryUrl(appId, session, "light", { host });
    expect(entry("127.0.0.1:1234")).toMatch(
      new RegExp(`^http://${key}\\.localhost:1234/\\?opensteer-ticket=${ticket}$`, "u"),
    );
    expect(entry("localhost:1234")).toMatch(
      new RegExp(`^http://${key}\\.localhost:1234/\\?opensteer-ticket=${ticket}$`, "u"),
    );
    const connect = entry("connect-11111111-2222-4333-8444-555555555555.example.test")!;
    expect(connect).toMatch(
      new RegExp(
        `^https://${key}-11111111222243338444555555555555\\.example\\.test/\\?opensteer-ticket=${ticket}$`,
        "u",
      ),
    );
    const loopback = new URL(entry("127.0.0.1:1234")!);
    const served = await f.inject(loopback.pathname + loopback.search);
    expect(served.headers["content-security-policy"]).toBe(
      `frame-ancestors app://opensteer ${homeUiOrigin} http://localhost:1234 http://127.0.0.1:1234`,
    );
    const routed = new URL(connect);
    const connected = await f.inject(routed.pathname + routed.search, undefined, {
      [appOriginHeader]: routed.origin,
    });
    expect(connected.headers["content-security-policy"]).toBe(
      `frame-ancestors app://opensteer ${homeUiOrigin} https://connect-11111111-2222-4333-8444-555555555555.example.test`,
    );
  } finally {
    await f.close();
  }
});

it("opens a networked Home's apps at `https://<appkey>.<suffix>` on its canonical surface only", async () => {
  for (const layout of [
    cloud,
    { canonical: "https://home.example.org", suffix: "home.example-apps.com" },
  ]) {
    const f = await fixture(layout);
    try {
      expect(() => f.gateway.requireAppAddress()).not.toThrow();
      const entry = (host: string, agent = "Version/18 Safari/605") =>
        f.gateway.entryUrl(appId, session, "light", { host, "user-agent": agent });
      const home = new URL(layout.canonical).host;
      // Safari too: the loopback Safari exception is about `*.localhost`, not HTTPS names; and
      // the Home's own name with HTTPS's default port is the same name.
      for (const host of [home, home.toUpperCase(), `${home}:443`])
        expect(entry(host)).toMatch(
          new RegExp(
            `^https://${key}\\.${layout.suffix.replaceAll(".", "\\.")}/\\?opensteer-ticket=[A-Za-z0-9_-]{43}$`,
            "u",
          ),
        );
      for (const host of [
        "127.0.0.1:1234",
        "localhost:1234",
        "connect-11111111-2222-4333-8444-555555555555.example.test",
        `${key}.${layout.suffix}`,
        `${home}:8443`,
        "",
      ])
        expect(entry(host)).toBeUndefined();
      const url = new URL(entry(home)!);
      // The ticket is spent at the door and leaves the address before the app's document exists:
      // nothing of the app is asked, and no Referer can carry it.
      const before = f.seen.length;
      const first = await f.inject(`/x/y?a=1&${url.search.slice(1)}&b=2`);
      expect(first.statusCode).toBe(303);
      expect(first.headers.location).toBe("/x/y?a=1&b=2");
      expect(first.headers["referrer-policy"]).toBe("no-referrer");
      expect(first.headers["cache-control"]).toBe("private, no-store");
      expect(first.body).toBe("");
      expect(f.seen.length).toBe(before);
      expect(first.headers["content-security-policy"]).toBe(
        `frame-ancestors ${layout.canonical} app://opensteer ${homeUiOrigin}`,
      );
      // The app's own cookie works in a cross-site frame (partitioned, CHIPS) and stays host-only
      // on the app's host: `__Host-`, Secure, SameSite=None, Partitioned, Path=/, no Domain.
      const set = [first.headers["set-cookie"]].flat().join("\n");
      expect(set).toMatch(
        /^__Host-opensteer-app=[^;]+; HttpOnly; Secure; SameSite=None; Partitioned; Path=\/; Max-Age=\d+$/mu,
      );
      expect(set).not.toMatch(/Domain=/iu);
      const otherHomeUi = desktopHomeUiOrigin(createId("deployment"));
      // Request headers naming another Home's UI origin never change frame-ancestors; only this
      // Host's own deploymentId is admitted.
      const loaded = await f.inject("/x/y?a=1&b=2", cookieOf(first), {
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        referer: `${otherHomeUi}/`,
      });
      expect(loaded.statusCode).toBe(200);
      expect(loaded.headers["content-security-policy"]).toBe(
        `frame-ancestors ${layout.canonical} app://opensteer ${homeUiOrigin}`,
      );
      expect(loaded.headers["content-security-policy"]).not.toContain(otherHomeUi);
      const crossOrigin = await f.inject("/x/y?a=1&b=2", cookieOf(first), {
        origin: otherHomeUi,
      });
      expect(crossOrigin.statusCode).toBe(403);
      expect(crossOrigin.headers["content-security-policy"]).not.toContain(otherHomeUi);
      expect(loaded.headers["referrer-policy"]).toBe("same-origin");
      expect(f.seen.at(-1)?.path).toBe("/x/y?a=1&b=2");
      expect(f.seen.at(-1)?.headers.host).toMatch(/^127\.0\.0\.1:\d+$/u);
      // A path that would leave for another host is sent to the app's root instead.
      const away = new URL(entry(home)!);
      expect((await f.inject(`//evil.test/${away.search}`)).headers.location).toBe("/");
    } finally {
      await f.close();
    }
  }
});

it("opens a networked Home's pages and screens at the port its canonical origin names", async () => {
  const ported = { canonical: "https://home.example.test:8443", suffix: "apps.example.test" };
  const f = await fixture(ported);
  try {
    const screens = phoneScreensAppId("uib_44444444-4444-4444-8444-444444444444");
    for (const id of [appId, screens]) {
      const page = `${appOriginKey(id)}.${ported.suffix}:8443`;
      const issued = f.gateway.entryUrl(
        id,
        session,
        "light",
        { host: "home.example.test:8443" },
        "/x",
      );
      expect(issued).toMatch(
        new RegExp(`^https://${page.replaceAll(".", "\\.")}/x\\?opensteer-ticket=[\\w-]{43}$`, "u"),
      );
      // The Home at another port, or at none, is another origin: it is handed no page.
      for (const host of ["home.example.test", "home.example.test:443", "home.example.test:9443"])
        expect(f.gateway.entryUrl(id, session, "light", { host }, "/x")).toBeUndefined();
      const url = new URL(issued!);
      const entered = await f.inject(url.pathname + url.search, undefined, { host: page });
      expect(entered.statusCode).toBe(303);
      expect(entered.headers.location).toBe("/x");
      expect(entered.headers["content-security-policy"]).toBe(
        `frame-ancestors ${ported.canonical} app://opensteer ${homeUiOrigin}`,
      );
      const cookie = cookieOf(entered);
      // A request from the page itself names its own origin, port and all.
      const loaded = await f.inject("/x", cookie, {
        host: page,
        origin: `https://${page}`,
        "sec-fetch-site": "same-origin",
      });
      expect(loaded.statusCode).toBe(200);
      expect(f.seen.at(-1)?.path).toBe("/x");
      // The same name at HTTPS's default port is not the page: no app answers there.
      for (const host of [`${appOriginKey(id)}.${ported.suffix}`, `${page.slice(0, -5)}:443`])
        expect((await f.inject("/x", cookie, { host })).statusCode).toBe(404);
    }
  } finally {
    await f.close();
  }
});

it("enters an app on a suffix Home only by a GET that spends its ticket, and only to the app's own address", async () => {
  const f = await fixture(cloud);
  try {
    const home = new URL(cloud.canonical).host;
    const ticketOf = () => new URL(f.gateway.entryUrl(appId, session, "light", { host: home })!);
    const cookie = cookieOf(await f.inject(ticketOf().pathname + ticketOf().search));
    // Paths a browser reads as another host's, sent raw as a browser or a link would: the 303
    // sends them to the app's root.
    const raw = (target: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = connect({ host: "127.0.0.1", port: f.hostPort }, () =>
          socket.write(`GET ${target} HTTP/1.1\r\nHost: ${f.appHost}\r\nConnection: close\r\n\r\n`),
        );
        let answer = "";
        socket.on("data", (chunk) => (answer += String(chunk)));
        socket.on("end", () => resolve(answer));
        socket.on("error", reject);
      });
    for (const path of ["/\\evil.test/x", "/\\\\evil.test", "//evil.test/", "/%5Cevil.test"]) {
      const answer = await raw(`${path}${ticketOf().search}`);
      expect(answer, path).toMatch(/^HTTP\/1\.1 303 /u);
      const location = /\r\nlocation: ([^\r]*)\r\n/iu.exec(answer)?.[1] ?? "";
      expect(new URL(location, `https://${f.appHost}`).origin, path).toBe(`https://${f.appHost}`);
    }
    // An empty or spent ticket is no entry: no 303 for it, whatever cookie comes with it.
    for (const query of ["?opensteer-ticket=", "?opensteer-ticket", "?opensteer-ticket=spent"]) {
      const refused = await f.inject(`/\\evil.test/${query}`, cookie);
      expect(refused.statusCode, query).toBe(403);
      expect(refused.headers.location).toBeUndefined();
    }
    // A HEAD, or any request but a GET, neither spends a ticket nor enters with it.
    const kept = ticketOf();
    for (const method of ["HEAD", "POST"] as const) {
      const other = await f.app.inject({
        method,
        url: kept.pathname + kept.search,
        headers: { host: f.appHost, cookie, origin: `https://${f.appHost}` },
      });
      expect(other.statusCode, method).toBe(403);
    }
    const seen = f.seen.length;
    const entered = await f.inject(kept.pathname + kept.search);
    expect(entered.statusCode).toBe(303);
    expect(f.seen.length).toBe(seen);
  } finally {
    await f.close();
  }
});

it("answers everything under a Home's app host suffix itself: exact names, never the Home's routes, never the Connect header", async () => {
  const f = await fixture(cloud);
  try {
    const url = new URL(f.entry());
    const cookie = cookieOf(await f.inject(url.pathname + url.search));
    const served = await f.inject("/v1/rpc/bootstrap.get", cookie);
    expect(served.statusCode).toBe(200);
    expect(served.headers["x-host-only"]).toBeUndefined();
    // Case, one trailing dot and HTTPS's default port, as a proxy forwards them, name the app.
    for (const host of [f.appHost.toUpperCase(), `${f.appHost}.`, `${f.appHost}:443`])
      expect((await f.inject("/", cookie, { host })).statusCode).toBe(200);
    const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
    const alias = key.slice(0, -1) + alphabet[alphabet.indexOf(key.at(-1)!) ^ 1];
    // No app has these names: 404, and never one of the Home's routes.
    for (const host of [
      `x.${f.appHost}`,
      `${key}.x.${cloud.suffix}`,
      `${alias}.${cloud.suffix}`,
      `${f.appHost}:8443`,
      `${f.appHost}:`,
      `evil.test:x.${cloud.suffix}`,
      `anything.${cloud.suffix}`,
      `${key}.localhost:1234`,
      // A Host that is a list, or ends in more than one dot, still names a name under the suffix.
      `${f.appHost}..`,
      `${f.appHost}...:443`,
      `${f.appHost}, ${new URL(cloud.canonical).host}`,
      `${new URL(cloud.canonical).host}, ${f.appHost}`,
    ]) {
      const refused = await f.inject("/v1/rpc/bootstrap.get", cookie, { host });
      expect(refused.statusCode, host).toBe(404);
      expect(refused.headers["x-host-only"]).toBeUndefined();
      expect(refused.body).not.toContain("opensteer-app:ready");
    }
    // Another app's name: its own session decides, and this app's cookie is none of it.
    const other = await f.inject("/v1/rpc/bootstrap.get", cookie, {
      host: `${appOriginKey(otherApp)}.${cloud.suffix}`,
    });
    expect(other.statusCode).toBe(403);
    expect(other.body).not.toContain("opensteer-app:ready");
    // The Connect edge's header means nothing on a networked Home, whatever it names, however its
    // name is spelt: the Host alone decides, and the Home's own name stays the Home's.
    for (const forged of [
      `https://${f.appHost}`,
      `https://${key}-${"a".repeat(32)}.example.test`,
    ]) {
      expect((await f.inject("/", cookie, { [appOriginHeader]: forged })).statusCode).toBe(200);
      const home = await f.app.inject({
        url: "/missing",
        headers: { host: new URL(cloud.canonical).host, [appOriginHeader]: forged },
      });
      expect(home.headers["x-host-only"]).toBe("yes");
    }
    const underscored = await f.app.inject({
      url: "/missing",
      headers: {
        host: new URL(cloud.canonical).host,
        x_opensteer_app_origin: `https://${f.appHost}`,
      },
    });
    expect(underscored.headers["x-host-only"]).toBe("yes");
    expect(f.hostRoute).not.toHaveBeenCalled();
    // The Home's own name is the Home's.
    const ordinary = await f.app.inject({
      url: "/missing",
      headers: { host: new URL(cloud.canonical).host },
    });
    expect(ordinary.headers["x-host-only"]).toBe("yes");
    expect(f.logs.join("")).not.toContain(url.searchParams.get("opensteer-ticket"));
    expect(f.logs.join("")).not.toContain(f.appHost);
  } finally {
    await f.close();
  }
});

it("gives an app on a suffix Home only its own cookie: replay, expiry, another app, logout and deletion all end it", async () => {
  const f = await fixture(cloud);
  try {
    const ticket = new URL(f.entry());
    const entryPath = ticket.pathname + ticket.search;
    const first = await f.inject(entryPath);
    const cookie = cookieOf(first);
    // One use.
    expect((await f.inject(entryPath)).statusCode).toBe(403);
    // A ticket is bound to its app's host: not another app's, not a loopback name.
    const other = new URL(f.entry(session, otherApp));
    expect((await f.inject(other.pathname + other.search)).statusCode).toBe(403);
    const loopback = new URL(f.entry());
    expect(
      (await f.inject(loopback.pathname + loopback.search, undefined, { host: authority }))
        .statusCode,
    ).toBe(404);
    // A browser that withholds the cookie in a frame: after the entry, nothing opens the app, and
    // the refusal never says it is ready, so the view settles to its retry.
    const withheld = new URL(f.entry());
    const redeemed = await f.inject(withheld.pathname + withheld.search);
    expect(redeemed.statusCode).toBe(303);
    const without = await f.inject(redeemed.headers.location as string);
    expect(without.statusCode).toBe(403);
    expect(without.body).toContain("Open this app from Opensteer.");
    expect(without.body).not.toContain("opensteer-app:ready");
    // An app's cookie opens no other app, and the Home's session opens no app.
    expect(
      (await f.inject("/", cookie, { host: `${appOriginKey(otherApp)}.${cloud.suffix}` }))
        .statusCode,
    ).toBe(403);
    expect((await f.inject("/", "__Host-opensteer.session=home")).statusCode).toBe(403);
    // A sibling's response can set no cookie the Home or another app would read.
    const sibling = await f.inject("/cookies", cookie);
    for (const value of [sibling.headers["set-cookie"]].flat().filter(Boolean)) {
      expect(String(value)).toMatch(/^__Host-/u);
      expect(String(value)).not.toMatch(/Domain=/iu);
      expect(String(value)).not.toMatch(/^__Host-opensteer(?:-app|\.session)=/u);
    }
    expect(sibling.headers["clear-site-data"]).toBeUndefined();
    // Expiry.
    const late = new URL(f.entry());
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60_001);
    expect((await f.inject(late.pathname + late.search)).statusCode).toBe(403);
    vi.useRealTimers();
    // Deletion, then logout.
    f.removeMember();
    expect((await f.inject("/", cookie)).statusCode).toBe(403);
    const g = await fixture(cloud);
    try {
      const again = new URL(g.entry());
      const live = cookieOf(await g.inject(again.pathname + again.search));
      expect((await g.inject("/", live)).statusCode).toBe(200);
      g.ended.add(session.id);
      expect((await g.inject("/", live)).statusCode).toBe(403);
    } finally {
      await g.close();
    }
  } finally {
    await f.close();
  }
});

it("upgrades an app's sockets on a suffix Home from its own origin only, never through the Home's", async () => {
  const f = await fixture(cloud);
  try {
    const url = new URL(f.entry());
    const cookie = cookieOf(await f.inject(url.pathname + url.search));
    const origin = `https://${f.appHost}`;
    const ws = new WebSocket(`ws://127.0.0.1:${f.hostPort}/v1/realtime`, {
      headers: { host: f.appHost, cookie, origin },
      handshakeTimeout: 3_000,
    });
    const initial = once(ws, "message", { signal: AbortSignal.timeout(3_000) });
    await once(ws, "open", { signal: AbortSignal.timeout(3_000) });
    expect(String((await initial)[0])).toBe("server-head");
    ws.terminate();
    for (const [host, from] of [
      [f.appHost, cloud.canonical],
      [f.appHost, `https://${appOriginKey(otherApp)}.${cloud.suffix}`],
      [`x.${f.appHost}`, origin],
    ] as const) {
      const refused = new WebSocket(`ws://127.0.0.1:${f.hostPort}/v1/realtime`, {
        headers: { host, cookie, origin: from },
        handshakeTimeout: 3_000,
      });
      refused.on("error", () => undefined);
      const [, response] = await once(refused, "unexpected-response", {
        signal: AbortSignal.timeout(3_000),
      });
      expect(response.statusCode).toBe(403);
      refused.terminate();
    }
    expect(f.inheritedUpgrades()).toBe(0);
  } finally {
    await f.close();
  }
});

it("gives a shared Deployment no real origin, which would hold one person's logins", () => {
  const gateway = new PluginPageGateway({
    pages: { page: vi.fn(), respond: vi.fn(), connect: vi.fn() },
    identity: { isSessionCurrent: async () => true },
    signingKey,
    canonicalOrigin: "http://127.0.0.1:1234",
    deploymentId,
    realOrigins: false,
  });
  expect(gateway.entryUrl(appId, session, "light", { host: "127.0.0.1:1234" })).toBeUndefined();
});

it("opens no app on a networked Home, which has no address apart from its own", async () => {
  const response = vi.fn();
  const gateway = new PluginPageGateway({
    pages: { page: vi.fn(), respond: response, connect: vi.fn() },
    identity: { isSessionCurrent: async () => true },
    signingKey,
    canonicalOrigin: "https://home.example.test",
    deploymentId,
    realOrigins: false,
  });
  expect(() => gateway.requireAppAddress()).toThrow(
    expect.objectContaining({ code: "conflict", reason: "app-address-unavailable" }),
  );
  const app = Fastify();
  gateway.installHttp(app);
  app.get("/", async () => ({ home: true }));
  try {
    // A header steering the request at an app origin means nothing here, where any process on
    // the machine could send it: the Home answers as itself, and no app is served.
    const ignored = await app.inject({
      method: "GET",
      url: "/",
      headers: {
        host: "home.example.test",
        [appOriginHeader]: `https://${key}-${"a".repeat(32)}.example.test`,
      },
    });
    expect(ignored.json()).toEqual({ home: true });
    expect(response).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it("streams at the upload cap and preserves loopback redirects", async () => {
  const f = await fixture();
  try {
    const url = new URL(f.entry());
    const cookie = cookieOf(await f.inject(url.pathname + url.search));
    const upload = await f.app.inject({
      method: "POST",
      url: "/upload",
      headers: { host: authority, cookie, "content-type": "application/octet-stream" },
      payload: Buffer.alloc(appRequestBodyMaxBytes),
    });
    expect(upload.statusCode).toBe(200);
    expect(upload.body).toBe(String(appRequestBodyMaxBytes));
    for (const path of ["/redirect", "/redirect-relative-loopback"])
      expect((await f.inject(path, cookie)).headers.location).toBe("/login?q=1#here");
  } finally {
    await f.close();
  }
});

it.each(["membership", "session", "shutdown"] as const)(
  "ends live SSE and real WebSockets over a fake runner stream on %s",
  async (reason) => {
    const f = await fixture();
    try {
      const url = new URL(f.entry());
      const cookie = cookieOf(await f.inject(url.pathname + url.search));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const openStream = async () => {
        const req = request({
          host: "127.0.0.1",
          port: f.hostPort,
          path: "/events",
          headers: { host: authority, cookie },
          signal: AbortSignal.timeout(5_000),
        });
        req.on("error", () => undefined);
        const response = once(req, "response", { signal: AbortSignal.timeout(3_000) });
        req.end();
        const [res] = await response;
        const data = await once(res, "data", { signal: AbortSignal.timeout(3_000) });
        expect(String(data[0])).toContain("data: ready");
        return res as IncomingMessage;
      };
      const stream = await openStream();
      const ws = new WebSocket(`ws://127.0.0.1:${f.hostPort}/v1/shell/connect`, {
        headers: { host: authority, cookie, origin },
        handshakeTimeout: 3_000,
      });
      const initial = once(ws, "message", { signal: AbortSignal.timeout(3_000) });
      await once(ws, "open", { signal: AbortSignal.timeout(3_000) });
      expect(String((await initial)[0])).toBe("server-head");
      const echo = once(ws, "message", { signal: AbortSignal.timeout(3_000) });
      ws.send("browser-data");
      expect(String((await echo)[0])).toBe("browser-data");
      expect(f.inheritedUpgrades()).toBe(0);
      const badWs = new WebSocket(`ws://127.0.0.1:${f.hostPort}/v1/shell/connect`, {
        headers: { host: authority, cookie, origin: "https://sibling.test" },
        handshakeTimeout: 3_000,
      });
      badWs.on("error", () => undefined);
      const rejected = once(badWs, "unexpected-response", { signal: AbortSignal.timeout(3_000) });
      expect((await rejected)[1].statusCode).toBe(403);
      badWs.terminate();
      const streamClosed = new Promise<void>((resolve) => stream.once("close", resolve));
      const wsClosed = once(ws, "close");
      stream.on("error", () => undefined);
      if (reason === "shutdown") {
        vi.useRealTimers();
        await deadline(f.app.close());
      } else {
        if (reason === "session") f.ended.add(session.id);
        else f.removeMember();
        await vi.advanceTimersByTimeAsync(30_000);
        vi.useRealTimers();
        expect((await f.inject("/api", cookie)).statusCode).toBe(403);
      }
      await deadline(Promise.all([streamClosed, wsClosed]));
    } finally {
      await f.close();
    }
  },
);

it("forwards upgrade head bytes and rewritten cookies before inheriting any Host listener", async () => {
  const f = await fixture();
  let tcp: ReturnType<typeof connect> | undefined;
  try {
    const url = new URL(f.entry());
    const cookie = cookieOf(await f.inject(url.pathname + url.search));
    tcp = connect({ host: "127.0.0.1", port: f.hostPort });
    tcp.on("error", () => undefined);
    const received = deadline(
      new Promise<Buffer>((resolve) => {
        const chunks: Buffer[] = [];
        tcp!.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          const bytes = Buffer.concat(chunks);
          if (bytes.includes(Buffer.from([0x82, 4, ...Buffer.from("head")]))) resolve(bytes);
        });
      }),
    );
    const frame = Buffer.from([
      0x81,
      0x84,
      1,
      2,
      3,
      4,
      ...[...Buffer.from("head")].map((byte, n) => byte ^ (n + 1)),
    ]);
    tcp.write(
      Buffer.concat([
        Buffer.from(
          `GET /v1/shell/connect HTTP/1.1\r\nHost: ${authority}\r\nOrigin: ${origin}\r\nCookie: ${cookie}; __Host-login=app; planted=evil\r\nAuthorization: Basic app-login\r\nAuthorization: Basic second\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: YWJjZGVmZ2hpamtsbW5vcA==\r\n\r\n`,
        ),
        frame,
      ]),
    );
    const bytes = await received;
    expect(bytes.toString()).toContain("101 Switching Protocols");
    expect(bytes.toString()).toContain("server-head");
    expect(f.seen.at(-1)?.headers.cookie).toBe("login=app");
    expect(f.seen.at(-1)?.headers.authorization).toBe("Basic app-login");
    expect(f.inheritedUpgrades()).toBe(0);
  } finally {
    tcp?.destroy();
    await f.close();
  }
});

it("tracks every active response when requests share a pipelined socket", async () => {
  const f = await fixture();
  let tcp: ReturnType<typeof connect> | undefined;
  try {
    const url = new URL(f.entry());
    const cookie = cookieOf(await f.inject(url.pathname + url.search));
    tcp = connect({ host: "127.0.0.1", port: f.hostPort });
    tcp.on("error", () => undefined);
    const streaming = deadline(
      new Promise<void>((resolve) => {
        tcp!.on("data", (chunk: Buffer) => {
          if (chunk.includes("data: ready")) resolve();
        });
      }),
    );
    tcp.write(
      ["/api", "/events"]
        .map((path) => `GET ${path} HTTP/1.1\r\nHost: ${authority}\r\nCookie: ${cookie}\r\n\r\n`)
        .join(""),
    );
    await streaming;
    await deadline(f.app.close());
  } finally {
    tcp?.destroy();
    await f.close();
  }
});

it("ends an app's live responses as soon as its viewing is revoked", async () => {
  const f = await fixture();
  let tcp: ReturnType<typeof connect> | undefined;
  try {
    const url = new URL(f.entry());
    const cookie = cookieOf(await f.inject(url.pathname + url.search));
    tcp = connect({ host: "127.0.0.1", port: f.hostPort });
    tcp.on("error", () => undefined);
    const streaming = deadline(
      new Promise<void>((resolve) => {
        tcp!.on("data", (chunk: Buffer) => {
          if (chunk.includes("data: ready")) resolve();
        });
      }),
    );
    const closed = deadline(new Promise<void>((resolve) => tcp!.once("close", resolve)));
    tcp.write(`GET /events HTTP/1.1\r\nHost: ${authority}\r\nCookie: ${cookie}\r\n\r\n`);
    await streaming;
    f.revoke(appId);
    await closed;
  } finally {
    tcp?.destroy();
    await f.close();
  }
});

it.each([undefined, "null", "https://sibling.test", origin])(
  "requires an exact WebSocket Origin and preserves an app's upgrade refusal for %s",
  async (from) => {
    const f = await fixture();
    let socket: WebSocket | undefined;
    try {
      const url = new URL(f.entry());
      const cookie = cookieOf(await f.inject(url.pathname + url.search));
      socket = new WebSocket(`ws://127.0.0.1:${f.hostPort}/upgrade-refused`, {
        headers: { host: authority, cookie, ...(from ? { origin: from } : {}) },
        handshakeTimeout: 3_000,
      });
      socket.on("error", () => undefined);
      const [, response] = await once(socket, "unexpected-response", {
        signal: AbortSignal.timeout(3_000),
      });
      expect(response.statusCode).toBe(from === origin ? 401 : 403);
      if (from === origin) {
        expect(response.headers["set-cookie"]).toEqual([
          "__Host-login=expired; Path=/; Secure; SameSite=None; Partitioned",
          "__Host-user:id=7,language=en; Path=/; Secure; SameSite=None; Partitioned",
        ]);
        expect(response.headers["x-frame-options"]).toBeUndefined();
      }
      response.resume();
    } finally {
      socket?.terminate();
      await f.close();
    }
  },
);

it("ends a page open on another device at once when none may come here, and keeps this one's", async () => {
  const f = await fixture();
  try {
    const open = async (login: typeof session) => {
      const url = new URL(f.entry(login));
      const cookie = cookieOf(await f.inject(url.pathname + url.search));
      const headers = { host: authority, cookie };
      const stream = request({ host: "127.0.0.1", port: f.hostPort, path: "/events", headers });
      stream.on("error", () => undefined);
      const responded = deadline(once(stream, "response") as Promise<[IncomingMessage]>);
      stream.end();
      const [events] = await responded;
      events.on("error", () => undefined).resume();
      const socket = new WebSocket(`ws://127.0.0.1:${f.hostPort}/socket`, {
        headers: { ...headers, origin },
      });
      await deadline(once(socket, "open"));
      return { cookie, events, socket };
    };
    const phone = await open(session);
    const here = await open(secondSession);
    f.devices.remote.add(session.id);
    const ended = Promise.all([
      new Promise((resolve) => phone.events.once("close", resolve)),
      once(phone.socket, "close"),
    ]);
    f.devices.allowed = false;
    for (const { id } of [session, secondSession]) f.gateway.recheck(id);
    await deadline(ended);
    expect((await f.inject("/api", phone.cookie)).statusCode).toBe(403);
    expect((await f.inject("/api", here.cookie)).statusCode).toBe(200);
    expect(here.events.destroyed).toBe(false);
    expect(here.socket.readyState).toBe(WebSocket.OPEN);
    f.devices.allowed = true;
    expect((await f.inject("/api", phone.cookie)).statusCode).toBe(200);
    here.socket.terminate();
  } finally {
    await f.close();
  }
});
