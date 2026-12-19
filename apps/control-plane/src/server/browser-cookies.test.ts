import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { withBrowserCookies } from "@opensteer/shared/browserCookies";
import type { ControlPlaneAuth } from "../auth/auth.js";
import type { AccountCookieStage } from "./account-cookie-transition.js";
import { accountCookiePolicy } from "./browser-cookies.js";

const publicOrigin = new URL("https://accounts.example.test");
const portalOrigin = new URL("https://app.example.test");
const old = "__Secure-__Host-opensteer.account=old";
const current = "__Host-opensteer.account=current";
const internal = "__Secure-" + current;
const legacyState = "__Secure-better-auth.state=state";
const id = "hoa_11111111-1111-1111-1111-111111111111";
const legacyBroker = `__Secure-opensteer.oauth.${id}=attempt`;
const read = { host: publicOrigin.host, "sec-fetch-site": "same-origin" };

function fixture(accountCookieStage: AccountCookieStage) {
  const getSession = vi.fn(async () => ({ session: { expiresAt: new Date("2030-01-01") } }));
  const auth = { api: { getSession } } as unknown as ControlPlaneAuth;
  const server = withBrowserCookies(
    Fastify(),
    accountCookiePolicy({ publicOrigin, portalOrigin, accountCookieStage, auth }),
  );
  void server.register(async (routes) => {
    for (const [url, browser] of [
      ["/auth/callback", "portal-return"],
      ["/api/auth/callback/:provider", "provider-return"],
      ["/v1/oauth-broker/callback/:provider", "broker-return"],
      ["/api/auth/oauth2/authorize", "authorization"],
      ["/consent", "authorization"],
      ["/auth/sign-in", "authorization"],
      ["/", "handoff"],
      ["/account", "page"],
      ["/install", "page"],
      ["/account/delete", "page"],
      ["/cloud-computer", "page"],
      ["/cloud-computer/billing", "handoff"],
      ["/*", "api"],
    ] as const)
      routes.all(url, { config: { browser } }, async (request, reply) => {
        if (!request.headers.cookie) return reply.code(401).send();
        return request.headers.cookie;
      });
  });
  afterEachClose.push(() => server.close());
  return { getSession, server };
}

const afterEachClose: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of afterEachClose.splice(0)) await close();
});

it.each([
  [publicOrigin, current],
  [portalOrigin, "__Host-opensteer.portal=current"],
] as const)(
  "gives nested handlers only cookies from their own configured origin %s",
  async (origin, cookie) => {
    const { server } = fixture("only-new");
    const headers = { host: origin.host, cookie };
    const other = origin === publicOrigin ? portalOrigin : publicOrigin;
    for (const method of ["GET", "POST"] as const) {
      for (const origin of [
        other.origin,
        "https://evil.browser.example.test",
        "null",
        "https://app.example.test:445",
      ]) {
        const result = await server.inject({
          method,
          url: "/fixture",
          headers: { ...headers, origin, "sec-fetch-site": "same-origin" },
        });
        expect(result.statusCode).toBe(401);
      }
      const accepted = await server.inject({
        method,
        url: "/fixture",
        headers: { ...headers, origin: origin.origin },
      });
      expect(accepted.body).toBe(origin === publicOrigin ? internal : cookie);
      const metadata = await server.inject({
        method,
        url: "/fixture",
        headers: { ...headers, "sec-fetch-site": "same-origin" },
      });
      expect(metadata.statusCode).toBe(method === "GET" ? 200 : 401);
      for (const site of [undefined, "same-site", "none", "cross-site"]) {
        const result = await server.inject({
          method,
          url: "/fixture",
          headers: { ...headers, ...(site && { "sec-fetch-site": site }) },
        });
        expect(result.statusCode).toBe(401);
      }
    }
  },
);

it("keeps only callback state on the provider's return, never the ambient session", async () => {
  const { server } = fixture("only-new");
  const state = "__Host-opensteer.portal-flow=state";
  const response = await server.inject({
    url: "/auth/callback",
    headers: {
      host: portalOrigin.host,
      "sec-fetch-site": "same-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
      cookie: `__Host-opensteer.portal=person; ${state}`,
    },
  });
  expect(response.body).toBe(state);
});

it.each([false, true])(
  "gates old sessions, callbacks and expiry together (cutover %s)",
  async (cutover) => {
    const { server, getSession } = fixture(cutover ? "only-new" : "move");
    const response = await server.inject({ url: "/fixture", headers: { ...read, cookie: old } });
    expect(response.statusCode).toBe(cutover ? 401 : 200);
    expect(getSession).toHaveBeenCalledTimes(cutover ? 0 : 1);
    const fields = [response.headers["set-cookie"]].flat();
    expect(fields).toContainEqual(
      expect.stringMatching(/^__Secure-__Host-opensteer\.account=; Path=\/; Max-Age=0;/u),
    );
    expect(fields.some((field) => field?.startsWith("__Host-opensteer.account=old;"))).toBe(
      !cutover,
    );
    for (const [url, binding] of [
      ["/api/auth/callback/google", legacyState],
      ["/v1/oauth-broker/callback/service", legacyBroker],
    ] as const) {
      const reply = await server.inject({
        url,
        headers: {
          host: publicOrigin.host,
          "sec-fetch-site": "cross-site",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          cookie: `${current}; ${binding}`,
        },
      });
      expect(reply.statusCode).toBe(cutover ? 401 : 200);
      if (cutover) expect(reply.headers["set-cookie"]?.toString()).toContain("Max-Age=0");
      else expect(reply.body).toBe(binding);
    }
  },
);

it("counts old-only arrivals without including cookie values or request URLs", async () => {
  const logs: string[] = [];
  const server = withBrowserCookies(
    Fastify({
      logger: { stream: { write: (line: string) => logs.push(line) } },
      disableRequestLogging: true,
    }),
    accountCookiePolicy({
      publicOrigin,
      portalOrigin,
      accountCookieStage: "only-new",
      auth: {} as ControlPlaneAuth,
    }),
  );
  server.get("/fixture", { config: { browser: "api" } }, async () => "ok");
  try {
    for (const cookie of [old, current, `${current}; ${old}`]) {
      await server.inject({ url: "/fixture?code=example-query", headers: { ...read, cookie } });
    }
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('"legacyAccountCookieOnly":1');
    expect(logs[0]).not.toContain("example-query");
    expect(logs[0]).not.toContain(old);
    expect(logs[0]).not.toContain(current);
  } finally {
    await server.close();
  }
});

it("never falls back when the new name is present or migrates from an unrelated page", async () => {
  const { server, getSession } = fixture("move");
  const both = await server.inject({
    url: "/fixture",
    headers: { ...read, cookie: `${old}; ${current}` },
  });
  expect(both.body).toBe(internal);
  const ambiguous = await server.inject({
    url: "/fixture",
    headers: { ...read, cookie: `${current}; ${current}; ${old}` },
  });
  expect(ambiguous.statusCode).toBe(401);
  const unrelated = await server.inject({
    url: "/fixture",
    headers: { ...read, cookie: `other=one; other=two; ${current}` },
  });
  expect(unrelated.body).toBe(internal);
  const other = await server.inject({
    url: "/fixture",
    headers: { ...read, cookie: old, "sec-fetch-site": "same-site" },
  });
  expect(other.statusCode).toBe(401);
  expect(other.headers["set-cookie"]).toBeUndefined();
  expect(getSession).not.toHaveBeenCalled();
});

it("serves a same-site document directly but gives its sender no action authority", async () => {
  const { server } = fixture("only-new");
  const headers = {
    host: portalOrigin.host,
    cookie: "__Host-opensteer.portal=person",
    "sec-fetch-site": "same-site",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
  };
  const billing = await server.inject({ url: "/cloud-computer/billing", headers });
  expect(billing.body).toBe(headers.cookie);
  const page = await server.inject({ url: "/account/delete", headers });
  expect(page.body).toBe(headers.cookie);
  expect(page.headers["x-frame-options"]).toBe("DENY");
  expect(page.headers["cache-control"]).toBe("no-store");
  const action = await server.inject({ url: "/account/delete", headers, method: "POST" });
  expect(action.statusCode).toBe(401);
});

it.each(["none", "same-site", "cross-site"])(
  "accepts %s top-level visits on the specified landing only",
  async (site) => {
    const { server } = fixture("only-new");
    const headers = {
      host: portalOrigin.host,
      cookie: "__Host-opensteer.portal=person",
      "sec-fetch-site": site,
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    };
    const url = "/cloud-computer?checkout=fixture";
    const visit = await server.inject({ url, headers });
    expect(visit.body).toBe(headers.cookie);
    expect((await server.inject({ url: "/fixture", headers })).statusCode).toBe(401);
    expect((await server.inject({ url, method: "POST", headers })).statusCode).toBe(401);
    for (const override of [
      { origin: "https://other.example.test" },
      { "sec-fetch-mode": "cors" },
      { "sec-fetch-dest": "iframe" },
    ])
      expect((await server.inject({ url, headers: { ...headers, ...override } })).statusCode).toBe(
        401,
      );
  },
);

it("migrates on a registered document arrival but never on a cross-origin API read", async () => {
  const { server, getSession } = fixture("move");
  const headers = {
    host: publicOrigin.host,
    cookie: old,
    "sec-fetch-site": "same-site",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
  };
  const entry = await server.inject({ url: "/api/auth/oauth2/authorize?code=fixture", headers });
  expect(entry.body).toBe(internal.replace("current", "old"));
  expect(entry.headers["set-cookie"]).toBeDefined();
  expect(getSession).toHaveBeenCalledOnce();
  expect((await server.inject({ url: "/fixture", headers })).statusCode).toBe(401);
});

it.each([
  [publicOrigin, current, "/api/auth/oauth2/authorize"],
  [publicOrigin, current, "/consent"],
  [portalOrigin, "__Host-opensteer.portal=person", "/"],
  [portalOrigin, "__Host-opensteer.portal=person", "/cloud-computer"],
  [portalOrigin, "__Host-opensteer.portal=person", "/account/delete"],
  [portalOrigin, "__Host-opensteer.portal=person", "/account"],
  [portalOrigin, "__Host-opensteer.portal=person", "/install"],
  [portalOrigin, "__Host-opensteer.portal=person", "/auth/sign-in?reauthenticate=1"],
] as const)("preserves a legacy HTML visit on %s (%#)", async (origin, cookie, url) => {
  const { server } = fixture("only-new");
  const headers = {
    host: origin.host,
    cookie,
    accept: "text/html,application/xhtml+xml,*/*;q=0.8",
  };
  for (const metadata of [
    {},
    { "sec-fetch-mode": "cors" },
    { "sec-fetch-dest": "iframe" },
    { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
  ]) {
    expect((await server.inject({ url, headers: { ...headers, ...metadata } })).body).toBe(
      origin === publicOrigin ? internal : cookie,
    );
  }
  for (const override of [
    { origin: "null" },
    { origin: "https://sibling.example.test" },
    { "sec-fetch-site": "same-site" },
    { accept: "application/json" },
    { accept: "*/*" },
    { accept: "text/html;q=0" },
  ]) {
    expect((await server.inject({ url, headers: { ...headers, ...override } })).statusCode).toBe(
      401,
    );
  }
  expect((await server.inject({ url, method: "POST", headers })).statusCode).toBe(401);
  expect((await server.inject({ url: "/v1/account/deployments", headers })).statusCode).toBe(401);
});
