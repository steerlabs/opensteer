import Fastify from "fastify";
import { createServer } from "node:http";
import { connect } from "node:net";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createId, type AppId, type RunnerId } from "@opensteer/core";
import type { RunnerConnectionId } from "@opensteer/protocol";
import { commandAgentOutput } from "@opensteer/protocol/command-table";
import { appOriginKey } from "@opensteer/shared/appFrame";
import { testHostApiContext } from "../server/test-host-api-context.js";
import { AppGateway } from "./app-gateway.js";
import { appGatewayCookieName, appOriginHeaders } from "./app-proxy.js";
import { AppService } from "./app-service.js";
import { appShareLinks } from "./app-share.js";

/*
 * The independent review's probes of 1e1eb7d65, turned to say what must hold: an owner keeps
 * their own standing when they open their own link; a visitor is served exactly what was decided;
 * only a parameter spelled exactly is an entry; and no agent's result carries a link.
 */

const appId = "app_11111111-1111-4111-8111-111111111111" as AppId;
const signingKey = Buffer.alloc(32, 7);
const session = testHostApiContext(createId("user")).session!;
const owner = session.user.id;
const cloud = {
  canonical: "https://cc-1234.home-trial.example.test",
  suffix: "cc-1234.apps.example.net",
} as const;
const appHost = `${appOriginKey(appId)}.${cloud.suffix}`;
const links = appShareLinks(signingKey, cloud.suffix);
const page = { version: 1, sha256: "a".repeat(64), sizeBytes: 10 };
const admitted = { ownerId: owner, version: page };

function cookieOf(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers["set-cookie"];
  const cookie = (Array.isArray(raw) ? raw : [raw]).find(
    (value) => typeof value === "string" && value.startsWith(`${appGatewayCookieName}=`),
  );
  if (typeof cookie !== "string") throw new Error("Missing gateway cookie");
  return cookie.split(";")[0]!;
}
function payloadOf(cookie: string): Record<string, unknown> {
  const [payload] = cookie.slice(`${appGatewayCookieName}=`.length).split(".");
  return JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")) as Record<string, unknown>;
}
/** A response as a visitor's browser receives it, but for the clock's `date`. */
function received(response: {
  statusCode: number;
  headers: Record<string, unknown>;
  rawPayload: Buffer;
}) {
  const { date: _date, ...headers } = response.headers;
  return { status: response.statusCode, headers, body: response.rawPayload.toString("base64") };
}

/** The gateway with one live entry of the app's list, decided in memory. */
async function gatewayWith(live: Set<string>) {
  const themes: string[] = [];
  const gateway = new AppGateway({
    apps: {
      get: vi.fn(async () => ({}) as never),
      response: vi.fn(async (input) => {
        themes.push(input.theme);
        return {
          status: 200,
          headers: {
            ...appOriginHeaders(input.originMode!),
            "content-type": "text/html; charset=utf-8",
          },
          body: Readable.from(["<h1>ok</h1>"]),
        };
      }),
      connect: vi.fn(async () => {
        throw new Error("No sockets here");
      }),
      onRevoked: () => () => undefined,
    },
    visitors: {
      admitVisitor: async (id: string, accessId: string) =>
        id === appId && live.has(accessId) ? { ...admitted } : null,
      visitorResponse: async (input) => {
        if (input.path !== "/" || input.method !== "GET") throw new Error("Not this page");
        return {
          status: 200,
          headers: {
            ...appOriginHeaders(input.originMode),
            "content-type": "text/html; charset=utf-8",
          },
          body: Readable.from(["<h1>the page</h1>"]),
        };
      },
    },
    identity: { isSessionCurrent: async () => true },
    signingKey,
    canonicalOrigin: cloud.canonical,
    deploymentId: createId("deployment"),
    realOrigins: true,
    appHostSuffix: cloud.suffix,
  });
  const app = Fastify();
  gateway.installHttp(app);
  await app.ready();
  return { gateway, app, themes };
}

it("keeps an owner the owner when they open their own app's link: no visitor cookie replaces theirs", async () => {
  const live = new Set<string>();
  const { gateway, app, themes } = await gatewayWith(live);
  try {
    const entry = new URL(
      gateway.entryUrl(appId, session, "dark", { host: new URL(cloud.canonical).host })!,
    );
    const ownerCookie = cookieOf(
      await app.inject({ url: entry.pathname + entry.search, headers: { host: appHost } }),
    );
    expect(payloadOf(ownerCookie).kind).toBe("app");
    const accessId = randomUUID();
    live.add(accessId);
    const link = new URL(links.link(appId, accessId));
    const opened = await app.inject({
      url: `/notes${link.search}&b=1`,
      headers: { host: appHost, cookie: ownerCookie },
    });
    // The link only sends them on to the app's own path: no new cookie.
    expect(opened.statusCode).toBe(303);
    expect(opened.headers.location).toBe("/notes?b=1");
    expect(opened.headers["set-cookie"]).toBeUndefined();
    // Their own cookie still opens it, as theirs, in their theme; turning sharing off leaves them in.
    expect(
      (await app.inject({ url: "/", headers: { host: appHost, cookie: ownerCookie } })).statusCode,
    ).toBe(200);
    expect(themes.at(-1)).toBe("dark");
    live.delete(accessId);
    expect(
      (await app.inject({ url: "/", headers: { host: appHost, cookie: ownerCookie } })).statusCode,
    ).toBe(200);
  } finally {
    await app.close();
  }
});

it("serves a visitor exactly the page that was decided: never a server published after it, never its state", async () => {
  const computerId = createId("runner") as RunnerId;
  const accessId = randomUUID();
  const reached: string[] = [];
  const upstream = createServer((req, res) => {
    reached.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ secret: "owner-server-response" }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as { port: number }).port;
  // The app as it is now: a server, published after the decision admitted its page.
  const record = {
    id: appId,
    ownerId: owner,
    computerId,
    threadId: null,
    runId: null,
    name: "Converted Server",
    deleting: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    version: {
      version: 2,
      sha256: null,
      sizeBytes: null,
      server: { folder: { computerId, path: "/tmp/app" }, command: "node server.js" },
    },
    server: { port, desiredState: "running" as const, generation: 1, lastError: null },
  };
  const connectionId = `rcn_${randomUUID()}` as RunnerConnectionId;
  const service = new AppService({
    dataDirectory: "/tmp/opensteer-review-unused",
    apps: {
      database: {} as never,
      get: vi.fn(async () => record),
      deleting: vi.fn(async () => []),
      runtimeSet: vi.fn(async () => []),
      setLastError: vi.fn(async () => false),
      record: vi.fn(async () => record),
    } as never,
    files: { list: vi.fn(), download: vi.fn() } as never,
    agentHome: async () => ({ computerId, path: "/tmp" }),
    tokens: { reauthorize: vi.fn() },
    tunnels: {
      connection: vi.fn(() => ({ connectionId, signal: new AbortController().signal })),
      start: vi.fn(),
      stop: vi.fn(),
      sync: vi.fn(async () => ({ ok: true })),
      close: vi.fn(),
      connect: vi.fn(async () => ({ stream: connect({ host: "127.0.0.1", port }), port })),
      accept: vi.fn(),
    } as never,
    tabs: { removeTabs: vi.fn() },
    changed: vi.fn(),
    shareLinks: links,
  });
  const gateway = new AppGateway({
    apps: service,
    // The decision admitted the page that was current when it ran.
    visitors: {
      admitVisitor: async () => ({ ...admitted }),
      visitorResponse: (input) => service.visitorResponse(input),
    },
    identity: { isSessionCurrent: async () => false },
    signingKey,
    canonicalOrigin: cloud.canonical,
    deploymentId: createId("deployment"),
    realOrigins: true,
    appHostSuffix: cloud.suffix,
  });
  const app = Fastify();
  gateway.installHttp(app);
  await app.ready();
  try {
    const link = new URL(links.link(appId, accessId));
    const visitor = cookieOf(
      await app.inject({ url: link.pathname + link.search, headers: { host: appHost } }),
    );
    const ask = (method: "GET" | "POST", url: string, cookie?: string) =>
      app.inject({
        method,
        url,
        headers: { host: appHost, ...(cookie ? { cookie } : {}), "sec-fetch-site": "same-origin" },
      });
    const unknown = received(await ask("POST", "/admin"));
    // Its computer offline: refused as no one, never "this app's computer is offline".
    expect(received(await ask("POST", "/admin", visitor))).toEqual(unknown);
    // Its computer connected and the server running: still refused, and the server never reached.
    await service.onRunnerConnected(computerId);
    await service.onAppState(computerId, connectionId, { appId, generation: 1, state: "running" });
    expect(received(await ask("POST", "/admin", visitor))).toEqual(unknown);
    expect(received(await ask("GET", "/admin", visitor))).toEqual(unknown);
    expect(reached).toEqual([]);
  } finally {
    await app.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

it("redeems only an entry parameter spelled exactly, once, unencoded: anything else is no entry", async () => {
  const accessId = randomUUID();
  const { app } = await gatewayWith(new Set([accessId]));
  try {
    const value = new URL(links.link(appId, accessId)).searchParams.get("opensteer-share")!;
    const unknown = received(await app.inject({ url: "/", headers: { host: appHost } }));
    for (const url of [
      `/?opensteer%2Dshare=${value}`,
      `/?opensteer%2dshare=${value}`,
      `/?%6Fpensteer-share=${value}`,
      `/?opensteer-share=${encodeURIComponent(value).replace(".", "%2E")}`,
      `/?opensteer-share=${value}&opensteer-share=${value}`,
      `/?opensteer-share=${value}&opensteer-share=junk`,
      `/?opensteer%2Dticket=anything`,
    ]) {
      const answered = await app.inject({ url, headers: { host: appHost } });
      expect(received(answered), url).toEqual(unknown);
    }
    // Spelled exactly, it enters.
    expect(
      (await app.inject({ url: `/?opensteer-share=${value}`, headers: { host: appHost } }))
        .statusCode,
    ).toBe(303);
  } finally {
    await app.close();
  }
});

it("gives no agent a link: a grant's result says the app is shared and where the person copies it", async () => {
  const accessId = randomUUID();
  const createdAt = new Date().toISOString();
  const service = new AppService({
    dataDirectory: "/tmp/opensteer-review-unused",
    apps: {
      database: {} as never,
      grantAccess: vi.fn(async () => ({ accessId, createdAt, expiresAt: null })),
    } as never,
    files: { list: vi.fn(), download: vi.fn() } as never,
    agentHome: async () => ({ computerId: createId("runner") as RunnerId, path: "/tmp" }),
    tokens: { reauthorize: vi.fn() },
    tunnels: {} as never,
    tabs: { removeTabs: vi.fn() },
    changed: vi.fn(),
    shareLinks: links,
  });
  const command = {
    type: "app.access.grant",
    idempotencyKey: "k",
    appId,
    kind: "link",
  } as const;
  const output = await service.grantAccess({ kind: "person", ownerId: owner }, command);
  // Not in the result, for anyone: so not in a transcript, a Request's outcome or a continuation.
  expect(JSON.stringify(output)).not.toContain("opensteer-share");
  expect(JSON.stringify(output)).not.toContain(appHost);
  for (const grantBound of [false, true])
    expect(JSON.stringify(commandAgentOutput(command, output, grantBound))).not.toContain(
      "opensteer-share",
    );
  expect(commandAgentOutput(command, output, false)).toEqual({
    type: "app.access.grant",
    appId,
    shared: true,
    accessId,
    createdAt,
    expiresAt: null,
    next: "The person copies the link from this app's Share control in Opensteer.",
  });
});
