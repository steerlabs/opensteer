import Fastify from "fastify";
import { expect, it } from "vitest";
import { uiSafeModeCookieName } from "@opensteer/protocol";
import { withBrowserCookies } from "@opensteer/shared/browserCookies";
import { homeCookiePolicy } from "./browser-cookies.js";

it("follows the configured Home and active route, including on a newly registered plugin", async () => {
  const canonicalOrigin = "https://home.example.test";
  const remote = "https://route.example.test";
  const policy = homeCookiePolicy({
    discovery: { document: { canonicalOrigin } },
    appRealOrigins: true,
    homeOrigins: () => [canonicalOrigin, remote],
  });
  const server = withBrowserCookies(Fastify(), policy);
  void server.register(async (nested) => {
    for (const [url, browser] of [
      ["/v1/plugin-oauth/callback", "integration-return"],
      ["/change", "action"],
      ["/*", "api"],
    ] as const)
      nested.all(url, { config: { browser } }, async (request, reply) => {
        if (!request.headers.cookie) return reply.code(401).send();
        return request.headers.cookie;
      });
  });
  try {
    const cookie = "__Host-opensteer.session=fixture";
    for (const origin of [canonicalOrigin, remote]) {
      const host = new URL(origin).host;
      for (const method of ["GET", "POST"] as const) {
        const url = "/fixture";
        const own = await server.inject({ method, url, headers: { cookie, host, origin } });
        expect(own.body).toBe(cookie);
        const other = await server.inject({
          method,
          url,
          headers: {
            cookie,
            host,
            origin: "https://evil.browser.opensteer.com",
            "sec-fetch-site": "same-site",
          },
        });
        expect(other.statusCode).toBe(401);
      }
      const direct = { cookie, host, "sec-fetch-site": "none" };
      expect((await server.inject({ url: "/fixture", headers: direct })).body).toBe(cookie);
      expect((await server.inject({ url: "/fixture", headers: { cookie, host } })).statusCode).toBe(
        401,
      );
      expect((await server.inject({ method: "POST", url: "/fixture", headers: direct })).body).toBe(
        cookie,
      );
      expect(
        (await server.inject({ method: "POST", url: "/change", headers: direct })).statusCode,
      ).toBe(401);
      const safe = uiSafeModeCookieName(true);
      expect(safe).toBe("__Host-opensteer-ui-safe-mode");
      const read = await server.inject({
        url: "/fixture",
        headers: {
          cookie: `${safe}=1; ${uiSafeModeCookieName(false)}=1`,
          host,
          "sec-fetch-site": "same-origin",
        },
      });
      expect(read.body).toBe(`${safe}=1`);
    }
    const binding = "__Host-opensteer_integration_authorization_attempt=fixture";
    const callback = await server.inject({
      url: "/v1/plugin-oauth/callback",
      headers: {
        cookie: `${binding}; ${cookie}`,
        host: new URL(canonicalOrigin).host,
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    });
    expect(callback.body).toBe(binding);
  } finally {
    await server.close();
  }
});

it.each([
  { client: "older browser", metadata: {} },
  { client: "Node fetch", metadata: { "sec-fetch-mode": "cors" } },
  { client: "client supplying only a destination", metadata: { "sec-fetch-dest": "iframe" } },
])("allows a $client document return only its own flow cookies", async ({ metadata }) => {
  const canonicalOrigin = "https://home.example.test";
  const server = withBrowserCookies(
    Fastify(),
    homeCookiePolicy({ discovery: { document: { canonicalOrigin } }, appRealOrigins: true }),
  );
  for (const [url, browser] of [
    ["/v1/auth/oidc/callback", "identity-return"],
    ["/v1/auth/native/oauth2/authorize", "authorization"],
    ["/v1/auth/session", "api"],
    ["/", "shell"],
  ] as const)
    server.get(url, { config: { browser } }, async (request) => request.headers.cookie ?? "");
  const state = "__Host-opensteer.state=flow";
  const cookie = state + "; __Host-opensteer.session=person";
  const headers = {
    host: new URL(canonicalOrigin).host,
    accept: "text/html,application/xhtml+xml",
    cookie,
    ...metadata,
  };
  try {
    const callback = await server.inject({ url: "/v1/auth/oidc/callback", headers });
    expect(callback.body).toBe(state);
    expect((await server.inject({ url: "/v1/auth/session", headers })).body).toBe("");
    const shell = await server.inject({ url: "/?safe-mode=1", headers });
    expect(shell.statusCode).toBe(200);
    expect(shell.body).toBe(cookie);
    const authorize = await server.inject({ url: "/v1/auth/native/oauth2/authorize", headers });
    expect(authorize.body).toBe(cookie);
    for (const override of [
      { accept: "application/json" },
      { origin: "https://other.example.test" },
    ]) {
      const read = await server.inject({
        url: "/v1/auth/native/oauth2/authorize",
        headers: { ...headers, ...override },
      });
      expect(read.body).toBe("");
    }
  } finally {
    await server.close();
  }
});
