import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import { closeHttpServerNow } from "@opensteer/shared/httpServer";
import {
  appOriginResponseHeaders,
  appOriginRequestHeaders,
  requestAppHttp,
} from "../plugins/plugin-tunnel.js";
import type { RouteShorthandOptions } from "fastify";
import Fastify from "fastify";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { apiRead, browserAction, withBrowserCookies } from "@opensteer/shared/browserCookies";
import { homeCookiePolicy } from "./browser-cookies.js";
import { applyStaticSecurityHeaders } from "./static-distribution.js";

// Ports are different origins but share cookies. Observe the requests the browser
// sends before and after reaching the Home, including with scripts disabled.
it.each([true, false])(
  "opens the Home directly and keeps its API private (scripts=%s)",
  async (javaScriptEnabled) => {
    const browser = await chromium.launch();
    const start = Fastify();
    let policy: ReturnType<typeof homeCookiePolicy>;
    const home = withBrowserCookies(Fastify(), (request) => policy(request));
    const visits: string[] = [];
    const others: string[] = [];
    home.get("/", { config: { browser: "shell" } }, async (request, reply) => {
      visits.push(String(request.headers["sec-fetch-site"]));
      applyStaticSecurityHeaders(reply);
      return reply.type("text/html").send('<a href="/?safe-mode=0">Restore</a>' + form("/action"));
    });
    home.get("/read", apiRead(), async (request) => {
      if (request.headers["sec-fetch-site"] !== "same-origin")
        others.push(request.headers.cookie ?? "no session");
      return request.headers.cookie ? "own" : "anonymous";
    });
    home.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string" },
      (_, body, done) => done(null, body),
    );
    home.post("/action", browserAction(), async (request, reply) =>
      request.headers.cookie ? "own" : reply.code(401).send("anonymous"),
    );
    const listen = { host: "127.0.0.1", port: 0 };
    try {
      const origin = await home.listen(listen);
      policy = homeCookiePolicy({
        discovery: { document: { canonicalOrigin: origin } },
        appRealOrigins: false,
      });
      start.get("/", async (_, reply) =>
        reply
          .type("text/html")
          .send(
            `<a href="${origin}/">Home</a><a href="${origin}/?safe-mode=1">Recovery</a>` +
              `<a href="${origin}/?safe-mode=0">External restore</a>` +
              form(origin + "/action") +
              `<iframe src="${origin}/read"></iframe><img src="${origin}/read">`,
          ),
      );
      const sender = await start.listen(listen);
      const page = await browser.newPage({ javaScriptEnabled });
      await page
        .context()
        .addCookies([
          { name: "session", value: "test", url: origin, httpOnly: true, sameSite: "Lax" },
        ]);
      await page.goto(origin + "/?safe-mode=1");
      await page.getByText("Restore").click();
      expect(visits).toEqual(["none", "same-origin"]);
      await page.goto(sender);
      if (javaScriptEnabled)
        await page.evaluate(async (url) => {
          await fetch(url, { mode: "no-cors", credentials: "include" });
        }, origin + "/read");
      expect(others).toEqual(Array(javaScriptEnabled ? 3 : 2).fill("no session"));
      const arrival = page.waitForResponse(origin + "/?safe-mode=1");
      await page.getByText("Recovery").click();
      expect((await arrival).status()).toBe(200);
      await page.goto(sender);
      await page.getByRole("button").click();
      expect(await page.locator("body").innerText()).toBe("anonymous");
      await page.goto(sender);
      await page.getByText("Home").click();
      expect(visits).toEqual(["none", "same-origin", "same-site", "same-site"]);
      if (javaScriptEnabled)
        expect(await page.evaluate(async () => (await fetch("/read")).text())).toBe("own");
      await page.getByRole("button").click();
      expect(await page.locator("body").innerText()).toBe("own");
      for (const other of [sender, sender.replace("127.0.0.1", "localhost")]) {
        await page.goto(other);
        const before = visits.length;
        await page.getByText("External restore").click();
        expect(visits).toHaveLength(before);
        expect(await page.locator("body").innerText()).toContain("custom interface");
        await page.getByRole("button", { name: "Leave safe mode" }).click();
        expect(visits.at(-1)).toBe("same-origin");
        expect(visits).toHaveLength(before + 1);
      }
    } finally {
      await browser.close();
      await Promise.all([home.close(), start.close()]);
    }
  },
  30000,
);

it("gives foreign images, frames and fetches neither a Home session nor callback state", async () => {
  const browser = await chromium.launch();
  const start = Fastify();
  let policy: ReturnType<typeof homeCookiePolicy>;
  const home = withBrowserCookies(Fastify(), (request) => policy(request));
  const paths = ["/v1/auth/session", "/v1/auth/oidc/callback"] as const;
  const seen: string[] = [];
  for (const path of paths) {
    const config: RouteShorthandOptions =
      path === paths[0] ? apiRead() : { config: { browser: "identity-return" } };
    home.get(path, config, async (request) => {
      const headers = request.headers;
      seen.push(
        [path, headers["sec-fetch-site"], headers["sec-fetch-dest"], headers.cookie ?? "-"].join(
          " ",
        ),
      );
      return "fixture";
    });
  }
  const listen = { host: "127.0.0.1", port: 0 };
  try {
    const origin = await home.listen(listen);
    policy = homeCookiePolicy({
      discovery: { document: { canonicalOrigin: origin } },
      appRealOrigins: false,
    });
    start.get("/", async (_, reply) =>
      reply
        .type("text/html")
        .send(
          paths
            .map(
              (path) =>
                `<iframe src="${origin}${path}?frame"></iframe><img src="${origin}${path}?image">`,
            )
            .join(""),
        ),
    );
    const sender = await start.listen(listen);
    const page = await browser.newPage();
    await page.context().addCookies(
      ["session", "better-auth.state"].map((name) => ({
        name,
        value: "fixture",
        url: origin,
        httpOnly: true,
        sameSite: "Lax" as const,
      })),
    );
    for (const [site, from] of [
      ["same-site", sender],
      ["cross-site", sender.replace("127.0.0.1", "localhost")],
    ] as const) {
      seen.length = 0;
      await page.goto(from);
      await page.evaluate(
        async (urls) => {
          await Promise.allSettled(urls.map((url) => fetch(url, { credentials: "include" })));
        },
        paths.map((path) => origin + path + "?fetch"),
      );
      expect(seen.sort()).toEqual(
        paths
          .flatMap((path) =>
            ["image", "iframe", "empty"].map((dest) => `${path} ${site} ${dest} -`),
          )
          .sort(),
      );
    }
  } finally {
    await browser.close();
    await Promise.all([home.close(), start.close()]);
  }
});

function form(path: string) {
  return `<form method="post" action="${path}"><button>Submit</button></form>`;
}

it("round-trips app cookie names and comma values through separate browser fields", async () => {
  const browser = await chromium.launch();
  const app = Fastify();
  const pairs = [
    "cart[items]=3",
    "user:id=7",
    "prefs=lang=en,theme=dark",
    'flash="a,b=c"',
    "a=1, b=2",
    "connect.sid=s%3Aabc",
  ];
  app.get("/", async (_, reply) => {
    const response = appOriginResponseHeaders(
      {
        "set-cookie": [
          ...pairs.map((pair) => pair + "; Domain=example.test"),
          "opensteer-app=shadow",
        ],
      },
      { origin: "https://app.test", parents: [] },
    );
    return reply.headers(response).type("text/html").send('<a href="/next">Next</a>');
  });
  app.get("/next", async (request) => String(appOriginRequestHeaders(request.headers).cookie));
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const page = await browser.newPage();
    const loaded = await page.goto(origin);
    expect(loaded?.status()).toBe(200);
    await page.getByRole("link").click();
    expect((await page.locator("body").innerText()).split("; ").sort()).toEqual(pairs.sort());
  } finally {
    await browser.close();
    await app.close();
  }
});

it("shares preview cookies with the first page script in both directions, only on that host", async () => {
  const browser = await chromium.launch();
  const html = `<!doctype html><html><head data-original="yes"><meta charset="utf-8"><script>
    document.title = document.cookie || "empty";
    document.cookie = "language=en=GB; Domain=localhost; Path=/";
    document.cookie = "opensteer-app=reserved";
    document.cookie = "__Host-opensteer-app=reserved";
  </script></head><body>Préview</body></html>`;
  let finish: (() => void) | undefined;
  const upstream = createServer((req, res) => {
    if (req.url === "/echo") {
      res.end(req.headers.cookie ?? "");
      return;
    }
    res.setHeader("Content-Type", "text/html");
    if (req.url === "/first") {
      res.setHeader("Set-Cookie", ["theme=dark", "private=hidden; HttpOnly"]);
      res.write(html);
      finish = () => res.end();
    } else res.end(html);
  });
  let origin: string;
  let parent: string;
  const gateway = createServer((req, res) => {
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("No server");
    if (req.url === "/home") {
      res.setHeader("Content-Type", "text/html");
      res.end(
        `<iframe name="preview" sandbox="allow-same-origin allow-scripts allow-forms allow-modals" referrerpolicy="no-referrer" src="${origin}/first"></iframe>`,
      );
      return;
    }
    void requestAppHttp({
      preview: true,
      method: "GET",
      path: req.url!,
      prefix: "",
      headers: req.headers,
      originMode: { origin: "http://" + req.headers.host, parents: [parent] },
      signal: AbortSignal.timeout(5000),
      connect: async () => ({
        stream: connect({ host: "127.0.0.1", port: address.port }),
        port: address.port,
      }),
    }).then(
      (result) => {
        if (req.url === "/first")
          result.headers["set-cookie"] = [
            "__Host-opensteer-app=fixture; HttpOnly; Secure; SameSite=None; Partitioned; Path=/",
            ...[result.headers["set-cookie"] ?? []].flat(),
          ];
        res.writeHead(result.status, result.headers);
        result.body.on("error", () => res.destroy()).pipe(res);
      },
      () => res.destroy(),
    );
  });
  try {
    for (const server of [upstream, gateway]) {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
    }
    const address = gateway.address();
    if (!address || typeof address === "string") throw new Error("No gateway");
    const home = await browser.newPage();
    origin = `http://first.localhost:${address.port}`;
    parent = `http://127.0.0.1:${address.port}`;
    await home.goto(parent + "/home", { waitUntil: "domcontentloaded" });
    await home
      .frameLocator("iframe")
      .locator("title")
      .waitFor({ state: "attached", timeout: 3000 });
    const page = home.frame({ name: "preview" })!;
    expect.soft(await page.title()).toBe("theme=dark");
    // The first script ran before the dev server finished the response.
    finish!();
    await page.waitForLoadState();
    expect(await page.locator("body").innerText()).toBe("Préview");
    expect(await page.locator("head").getAttribute("data-original")).toBe("yes");
    expect(await page.evaluate(() => document.compatMode)).toBe("CSS1Compat");
    const echo = () => page.evaluate(async () => (await fetch("/echo")).text());
    expect
      .soft((await echo()).split("; ").sort())
      .toEqual(["language=en=GB", "private=hidden", "theme=dark"]);
    expect(await page.evaluate(async () => (await fetch("/fragment")).text())).toBe(html);
    await page.evaluate(() => {
      document.cookie = "theme=; Max-Age=0";
    });
    expect.soft(await page.evaluate(() => document.cookie)).toBe("language=en=GB");
    expect.soft((await echo()).split("; ").sort()).toEqual(["language=en=GB", "private=hidden"]);
    const cookies = await home.context().cookies(origin);
    expect(cookies.find((c) => c.name === "__Host-opensteer-app")).toMatchObject({
      value: "fixture",
      httpOnly: true,
    });
    expect
      .soft(cookies.find((c) => c.name === "__Host-language"))
      .toMatchObject({ domain: "first.localhost", secure: true });
    await page.goto(`http://second.localhost:${address.port}/second`);
    expect.soft(await page.title()).toBe("empty");
    expect(await echo()).toBe("language=en=GB");
    expect(await home.evaluate(() => document.cookie)).toBe("");
  } finally {
    await browser.close();
    await closeHttpServerNow(gateway);
    await closeHttpServerNow(upstream);
  }
});

// Chromium supplies the navigation, script and frame headers above. The native
// and pre-Fetch-Metadata clients below need their exact headers replayed.
it("keeps the Home headers used by desktop, web, native and older browsers", async () => {
  const mac = "http://127.0.0.1:4310";
  const cloud = "https://home.example.test";
  const remote = "https://route.example.test";
  const local = "opensteer.session=mac";
  const session = "__Host-opensteer.session=web";
  const state = "__Host-opensteer.state=state";
  const plugin = "__Host-opensteer_integration_authorization_b=b";
  const mcp = "__Host-opensteer_mcp_browser=m";
  const nav = {
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
    "sec-fetch-site": "cross-site",
  };
  const same = { "sec-fetch-site": "same-origin" };
  for (const canonicalOrigin of [mac, cloud]) {
    const server = withBrowserCookies(
      Fastify(),
      homeCookiePolicy({
        discovery: { document: { canonicalOrigin } },
        homeOrigins: () => [canonicalOrigin, remote],
        appRealOrigins: true,
      }),
    );
    for (const [path, browser] of [
      ["/v1/rpc/tasks.page", "api"],
      ["/v1/rpc/commands.dispatch", "action"],
      ["/v1/personal-remote-access", "api"],
      ["/v1/realtime", "api"],
      ["/v1/auth/oidc/callback", "identity-return"],
      ["/v1/plugin-oauth/callback", "integration-return"],
      ["/mcp/complete", "mcp-return"],
      ["/v1/auth/native/oauth2/authorize", "authorization"],
      ["/v1/auth/native/oauth2/end-session", "protocol"],
      ["/*", "shell"],
    ] as const)
      server.all(path, { config: { browser } }, async (req) => req.headers.cookie ?? "");
    const visit = async (
      url: string,
      headers: Record<string, string>,
      cookie: string,
      expected: string,
      method: "GET" | "POST" = "GET",
    ) => {
      const response = await server.inject({
        method,
        url,
        headers: { host: new URL(canonicalOrigin).host, cookie, ...headers },
      });
      expect(response.statusCode, url).toBe(200);
      expect(response.body, url).toBe(expected);
    };
    try {
      if (canonicalOrigin === mac) {
        await visit("/v1/rpc/tasks.page", same, local, local);
        await visit("/v1/rpc/commands.dispatch", { ...same, origin: mac }, local, local, "POST");
        await visit(
          "/v1/personal-remote-access",
          { origin: mac, "sec-fetch-site": "none" },
          local,
          local,
        );
        await visit("/v1/rpc/tasks.page", {}, local, local);
        await visit(
          "/v1/rpc/tasks.page",
          { ...same, host: new URL(remote).host },
          session + "; opensteer-ui-safe-mode=1",
          session,
        );
        continue;
      }
      await visit("/v1/rpc/tasks.page", {}, session, "");
      await visit("/v1/rpc/tasks.page", same, session, session);
      await visit("/v1/realtime", { ...same, origin: cloud }, session, session);
      await visit(
        "/v1/rpc/commands.dispatch",
        { host: "127.0.0.1:8080", origin: cloud },
        session,
        session,
        "POST",
      );
      const incoming = [
        session,
        state,
        plugin,
        mcp,
        "opensteer_integration_authorization_a=a",
      ].join("; ");
      await visit("/v1/auth/oidc/callback?code=x", nav, incoming, state);
      await visit("/v1/plugin-oauth/callback?code=x", nav, incoming, plugin);
      await visit("/mcp/complete", { ...nav, ...same }, incoming, mcp);
      await visit("/v1/auth/native/oauth2/authorize", nav, session, session);
      await visit("/v1/auth/native/oauth2/end-session", nav, session, "");
      await visit("/tasks/1", nav, session, session);
      for (const headers of [
        { ...nav, "sec-fetch-site": "none" },
        { accept: "text/html" },
        nav,
        { ...nav, ...same },
      ])
        await visit("/?safe-mode=1", headers, session, session);
    } finally {
      await server.close();
    }
  }
});
