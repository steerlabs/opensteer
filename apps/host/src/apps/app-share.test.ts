import Fastify from "fastify";
import { request } from "node:http";
import { connect } from "node:net";
import { PassThrough, Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { createId, type UserId } from "@opensteer/core";
import { appOriginKey } from "@opensteer/shared/appFrame";
import { testHostApiContext } from "../server/test-host-api-context.js";
import { AppGateway } from "./app-gateway.js";
import { appGatewayCookieName, appOriginHeaders } from "./app-proxy.js";
import { appShareLinks } from "./app-share.js";

const appId = "app_11111111-1111-4111-8111-111111111111";
const otherApp = "app_22222222-2222-4222-8222-222222222222";
const signingKey = Buffer.alloc(32, 7);
const session = testHostApiContext(createId("user")).session!;
const owner = session.user.id;
/** A networked Home whose apps are at `https://<appkey>.<suffix>`, a site apart from its own. */
const cloud = {
  canonical: "https://cc-1234.home-trial.example.test",
  suffix: "cc-1234.apps.example.net",
} as const;
const appHost = `${appOriginKey(appId)}.${cloud.suffix}`;
const links = appShareLinks(signingKey, cloud.suffix);
afterEach(() => vi.useRealTimers());

/**
 * The gateway with the one decision held in memory as the Home's table would answer it: an entry
 * of an app, revoked or not, ending or not, of a page or a server app; and the page it decided.
 */
async function fixture() {
  const entries = new Map<
    string,
    { appId: string; revoked: boolean; expiresAt: number | null; uses: number }
  >();
  const apps = new Map<string, { server: boolean }>([
    [appId, { server: false }],
    [otherApp, { server: false }],
  ]);
  const page = { version: 1, sha256: "a".repeat(64), sizeBytes: 10 };
  const decide = vi.fn(async (id: string, accessId: string, use?: boolean) => {
    const entry = entries.get(accessId);
    const app = apps.get(id);
    if (
      !entry ||
      !app ||
      entry.appId !== id ||
      entry.revoked ||
      (entry.expiresAt !== null && entry.expiresAt <= Date.now()) ||
      app.server
    )
      return null;
    if (use) entry.uses++;
    return { ownerId: owner, version: page };
  });
  const grant = (id = appId, expiresAt: number | null = null) => {
    const accessId = randomUUID();
    entries.set(accessId, { appId: id, revoked: false, expiresAt, uses: 0 });
    return { accessId, link: links.link(id, accessId) };
  };
  const revocations = new Set<(id: string, accessIds?: readonly string[]) => void>();
  const revoke = (id = appId, accessId?: string) => {
    const ended: string[] = [];
    for (const [key, entry] of entries)
      if (entry.appId === id && !entry.revoked && (accessId === undefined || key === accessId)) {
        entry.revoked = true;
        ended.push(key);
      }
    for (const listener of revocations) listener(id, ended);
  };
  const served: { appId: string; userId: UserId | undefined; theme: string; path: string }[] = [];
  const streams: PassThrough[] = [];
  const answer = (
    originMode: import("./app-proxy.js").AppOriginMode,
    path: string,
    body: string,
  ) => {
    const headers = {
      ...appOriginHeaders(originMode),
      "content-type": "text/html; charset=utf-8",
      "cache-control": "private, no-store",
    };
    if (path === "/slow") {
      const stream = new PassThrough();
      streams.push(stream);
      stream.write("<p>still loading");
      return { status: 200, headers, body: stream };
    }
    return { status: 200, headers, body: Readable.from([body]) };
  };
  const response = vi.fn(
    async (input: Parameters<import("./app-service.js").AppService["response"]>[0]) => {
      served.push({
        appId: input.appId,
        userId: input.userId,
        theme: input.theme,
        path: input.path,
      });
      return answer(input.originMode!, input.path, `<h1>Owner's page of ${input.appId}</h1>`);
    },
  );
  // A visitor is answered from the version decided, as its owner's page in the light theme.
  const visitorResponse = vi.fn(async (input: import("./app-gateway.js").AppVisitorRequest) => {
    served.push({
      appId: input.originMode.origin.includes(appOriginKey(otherApp)) ? otherApp : appId,
      userId: input.admission.ownerId,
      theme: "light",
      path: input.path,
    });
    if (input.path !== "/" && input.path !== "/slow") throw new Error("Not this page");
    return answer(
      input.originMode,
      input.path,
      `<h1>Page version ${input.admission.version.version}</h1>`,
    );
  });
  const gateway = new AppGateway({
    apps: {
      get: vi.fn(async () => ({}) as never),
      response,
      connect: vi.fn(async () => {
        throw new Error("Page apps have no sockets");
      }),
      onRevoked: (listener: (id: string, accessIds?: readonly string[]) => void) => {
        revocations.add(listener);
        return () => revocations.delete(listener);
      },
    },
    visitors: { admitVisitor: decide, visitorResponse },
    identity: { isSessionCurrent: async () => true },
    signingKey,
    canonicalOrigin: cloud.canonical,
    deploymentId: createId("deployment"),
    realOrigins: true,
    appHostSuffix: cloud.suffix,
  });
  const app = Fastify();
  gateway.installHttp(app);
  const hostRoute = vi.fn(async () => ({ host: true }));
  app.get("/v1/rpc/bootstrap.get", hostRoute);
  app.get("/v1/auth/session", hostRoute);
  gateway.installUpgrades(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("No Host port");
  const inject = (
    path: string,
    cookie?: string,
    extra: Record<string, string> = {},
    method: "GET" | "HEAD" | "POST" = "GET",
  ) =>
    app.inject({
      method,
      url: path,
      headers: { host: appHost, ...(cookie ? { cookie } : {}), ...extra },
    });
  const ownerEntry = () => {
    const url = new URL(
      gateway.entryUrl(appId, session, "dark", { host: new URL(cloud.canonical).host })!,
    );
    return url.pathname + url.search;
  };
  return {
    app,
    port: address.port,
    gateway,
    entries,
    apps,
    decide,
    grant,
    revoke,
    served,
    streams,
    response,
    hostRoute,
    inject,
    ownerEntry,
    close: () => app.close(),
  };
}

const pathOf = (link: string) => {
  const url = new URL(link);
  expect(url.host).toBe(appHost);
  return url.pathname + url.search;
};
function cookieOf(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers["set-cookie"];
  const cookie = (Array.isArray(raw) ? raw : [raw]).find(
    (value) => typeof value === "string" && value.startsWith(`${appGatewayCookieName}=`),
  );
  if (typeof cookie !== "string") throw new Error("Missing gateway cookie");
  return cookie.split(";")[0]!;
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

it("opens a page app to whoever has its link, drops the link from the address, and opens it again", async () => {
  const f = await fixture();
  try {
    const { accessId, link } = f.grant();
    expect(link).toMatch(
      new RegExp(
        `^https://${appHost.replaceAll(".", "\\.")}/\\?opensteer-share=${accessId}\\.[A-Za-z0-9_-]{43}$`,
        "u",
      ),
    );
    // Entry: a 303 that sets a cookie for this app's address alone and takes the link away.
    const entered = await f.inject(pathOf(link));
    expect(entered.statusCode).toBe(303);
    expect(entered.headers.location).toBe("/");
    expect(entered.headers["referrer-policy"]).toBe("no-referrer");
    expect(entered.headers["cache-control"]).toBe("private, no-store");
    expect(String(entered.headers["set-cookie"])).toMatch(
      new RegExp(
        `^${appGatewayCookieName}=[^;]+; HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=2592000$`,
        "u",
      ),
    );
    expect(f.entries.get(accessId)!.uses).toBe(1);
    // The app never sees the link, and its other query bytes stay as sent.
    const deep = await f.inject(`/notes?a=1&${new URL(link).search.slice(1)}&b=%20`);
    expect(deep.headers.location).toBe("/notes?a=1&b=%20");
    const cookie = cookieOf(entered);
    const page = await f.inject("/", cookie);
    expect(page.statusCode).toBe(200);
    // The page version the decision admitted, as its owner's, in the light theme.
    expect(page.body).toBe(`<h1>Page version 1</h1>`);
    expect(f.served.at(-1)).toEqual({ appId, userId: owner, theme: "light", path: "/" });
    expect(f.response).not.toHaveBeenCalled();
    // Each request asks the one decision for the cookie's entry; it records no use. Redeeming
    // the link asked it once, and served from that one answer.
    expect(f.decide).toHaveBeenLastCalledWith(appId, accessId);
    expect(f.decide.mock.calls.filter(([, , use]) => use === true)).toHaveLength(2);
    expect(f.entries.get(accessId)!.uses).toBe(2);
    // Unlike a ticket, a link is not spent: the same link opens the app again.
    const again = await f.inject(pathOf(link));
    expect(again.statusCode).toBe(303);
    expect((await f.inject("/", cookieOf(again))).statusCode).toBe(200);
  } finally {
    await f.close();
  }
});

it("answers a refused visitor exactly as it answers one it has never seen", async () => {
  const f = await fixture();
  try {
    const unknown = received(await f.inject("/"));
    expect(unknown.status).toBe(403);
    const refusals: Record<string, string> = {};
    const revoked = f.grant();
    f.revoke(appId, revoked.accessId);
    refusals.revoked = revoked.link;
    vi.useFakeTimers({ toFake: ["Date"] });
    const expiring = f.grant(appId, Date.now() + 1_000);
    refusals.expired = expiring.link;
    refusals["another app's link"] = f
      .grant(otherApp)
      .link.replace(`${appOriginKey(otherApp)}.`, `${appOriginKey(appId)}.`);
    const live = f.grant();
    const tampered = new URL(live.link);
    const value = tampered.searchParams.get("opensteer-share")!;
    tampered.searchParams.set(
      "opensteer-share",
      value.slice(0, -1) + (value.endsWith("A") ? "B" : "A"),
    );
    refusals["a tampered mac"] = tampered.href;
    refusals["no entry at all"] = links.link(appId, randomUUID());
    refusals["an empty value"] = `https://${appHost}/?opensteer-share=`;
    refusals["no value"] = `https://${appHost}/?opensteer-share`;
    const server = f.grant(otherApp);
    f.apps.get(otherApp)!.server = true;
    vi.setSystemTime(Date.now() + 1_000);
    for (const [why, link] of Object.entries(refusals))
      expect(received(await f.inject(pathOf(link))), why).toEqual(unknown);
    // A server app's link, at that app's own address.
    expect(
      received(
        await f.inject(new URL(server.link).pathname + new URL(server.link).search, undefined, {
          host: `${appOriginKey(otherApp)}.${cloud.suffix}`,
        }),
      ),
    ).toEqual(
      received(
        await f.inject("/", undefined, { host: `${appOriginKey(otherApp)}.${cloud.suffix}` }),
      ),
    );
    // A live link, sent as anything but a GET, neither enters nor records a use.
    for (const method of ["HEAD", "POST"] as const) {
      const other = await f.inject(pathOf(live.link), undefined, {}, method);
      expect(other.statusCode, method).toBe(403);
      expect(other.headers["set-cookie"]).toBeUndefined();
    }
    expect(f.entries.get(live.accessId)!.uses).toBe(0);
    // Nothing was served to any of them.
    expect(f.response).not.toHaveBeenCalled();
    expect(f.served).toEqual([]);
  } finally {
    await f.close();
  }
});

it("sends a link's entry only to the app's own address, by the same code as the owner's", async () => {
  const f = await fixture();
  try {
    const { link } = f.grant();
    const search = new URL(link).search;
    for (const path of ["/\\evil.test/x", "//evil.test/", "/%5Cevil.test"]) {
      const answer = await new Promise<string>((resolve, reject) => {
        const socket = connect({ host: "127.0.0.1", port: f.port }, () =>
          socket.write(
            `GET ${path}${search} HTTP/1.1\r\nHost: ${appHost}\r\nConnection: close\r\n\r\n`,
          ),
        );
        let text = "";
        socket.on("data", (chunk) => (text += String(chunk)));
        socket.on("end", () => resolve(text));
        socket.on("error", reject);
      });
      expect(answer, path).toMatch(/^HTTP\/1\.1 303 /u);
      const location = /\r\nlocation: ([^\r]*)\r\n/iu.exec(answer)?.[1] ?? "";
      expect(new URL(location, `https://${appHost}`).origin, path).toBe(`https://${appHost}`);
    }
    // A ticket and a link together are no entry.
    const ticket = new URL(`https://${appHost}${f.ownerEntry()}`).search.slice(1);
    expect((await f.inject(`/${search}&${ticket}`)).statusCode).toBe(403);
  } finally {
    await f.close();
  }
});

it("ends only a revoked entry's visitors, at once and on their next request, and leaves the owner and other links alone", async () => {
  const f = await fixture();
  try {
    const first = f.grant();
    const second = f.grant();
    const visitor = cookieOf(await f.inject(pathOf(first.link)));
    const other = cookieOf(await f.inject(pathOf(second.link)));
    const ownerCookie = cookieOf(await f.inject(f.ownerEntry()));
    expect((await f.inject("/", visitor)).statusCode).toBe(200);
    // Three open responses on real sockets: each link's visitor's and the owner's.
    const open = (cookie: string) =>
      new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
        const sent = request(
          {
            host: "127.0.0.1",
            port: f.port,
            path: "/slow",
            headers: { host: appHost, cookie, "sec-fetch-site": "same-origin" },
          },
          resolve,
        );
        sent.once("error", reject);
        sent.end();
      });
    const responses = await Promise.all([open(visitor), open(other), open(ownerCookie)]);
    const closed = responses.map((response) => {
      // A response the gateway ends mid-body is an aborted one to its reader.
      response.on("error", () => undefined);
      response.resume();
      const state = { closed: false };
      response.once("close", () => (state.closed = true));
      return state;
    });
    const firstClosed = new Promise<void>((resolve) => responses[0]!.once("close", resolve));
    // A grant ends nobody's visit.
    f.grant();
    expect((await f.inject("/", visitor)).statusCode).toBe(200);
    // Revoking the first link ends its visitor's open response at once, and its cookie on its
    // next request; the other link's visitor and the owner go on.
    f.revoke(appId, first.accessId);
    await firstClosed;
    expect((await f.inject("/", visitor)).statusCode).toBe(403);
    expect((await f.inject("/", other)).statusCode).toBe(200);
    expect((await f.inject("/", ownerCookie)).statusCode).toBe(200);
    expect([closed[1]!.closed, closed[2]!.closed]).toEqual([false, false]);
    // Making it private ends the rest of its visitors; its owner still opens it.
    f.revoke();
    expect((await f.inject("/", other)).statusCode).toBe(403);
    expect((await f.inject("/", ownerCookie)).statusCode).toBe(200);
    for (const stream of f.streams) stream.end();
  } finally {
    await f.close();
  }
});

it("lets a visitor's cookie open nothing but its own app: no other app's address, no Home route", async () => {
  const f = await fixture();
  try {
    const visitor = cookieOf(await f.inject(pathOf(f.grant().link)));
    f.grant(otherApp);
    const other = await f.inject("/", visitor, {
      host: `${appOriginKey(otherApp)}.${cloud.suffix}`,
    });
    expect(other.statusCode).toBe(403);
    // Under the suffix the gateway answers every path itself, a Home route's included.
    for (const path of ["/v1/rpc/bootstrap.get", "/v1/auth/session"]) {
      const answered = await f.inject(path, visitor);
      expect(answered.body).not.toContain('"host":true');
    }
    // On the Home's own name, the visitor's cookie is nothing.
    const home = await f.app.inject({
      url: "/v1/auth/session",
      headers: { host: new URL(cloud.canonical).host, cookie: visitor },
    });
    expect(home.json()).toEqual({ host: true });
    // A visitor's socket is refused: page apps have none, and a visitor is no owner.
    const refused = await new Promise<number>((resolve, reject) => {
      const sent = request({
        host: "127.0.0.1",
        port: f.port,
        path: "/socket",
        headers: {
          host: appHost,
          cookie: visitor,
          origin: `https://${appHost}`,
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": Buffer.alloc(16, 1).toString("base64"),
        },
      });
      sent.once("response", (response) => resolve(response.statusCode ?? 0));
      sent.once("upgrade", () => resolve(101));
      sent.once("error", reject);
      sent.end();
    });
    expect(refused).toBe(403);
  } finally {
    await f.close();
  }
});
