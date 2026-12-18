import Fastify from "fastify";
import { expect, it } from "vitest";
import { withBrowserCookies, writeCookies, cookieHeaders } from "./browserCookies.js";

const good = "__Host-example=value; Path=/; Secure; HttpOnly; SameSite=Lax";

it.each([
  `${good}; DOMAIN=example.test`,
  `${good}; Domain = example.test`,
  "__Host-example=value; Secure",
  "__Host-example=value; Path=/",
  "example=value; Secure; Path=/",
  `${good}; Path=/other`,
  `${good}\r\nSet-Cookie: extra=field`,
  `${good}, extra=field`,
])("refuses an invalid cookie in a batch, including raw responses (%s)", (field) => {
  const headers = new Headers();
  expect(() => writeCookies(headers, [good, field])).toThrow();
  expect(headers.has("set-cookie")).toBe(false);
  expect(() => cookieHeaders([good, field])).toThrow();
});

it("preserves separate fields and the expiry comma, and scopes the library logout binding to root", () => {
  const first = `${good}; Expires=Tue, 01 Jan 2030 00:00:00 GMT`;
  const second =
    "__Host-opensteer.account.oauth_logout_confirmation=proof; Path=/api/auth/oauth2/end-session/confirm; Secure";
  const headers = new Headers();
  writeCookies(headers, [first, second]);
  expect(headers.getSetCookie()).toEqual([
    first,
    "__Host-opensteer.account.oauth_logout_confirmation=proof; Path=/; Secure",
  ]);
});

it("checks the actual wire response even when a plugin omits Secure or bypasses the writer", async () => {
  const app = withBrowserCookies(Fastify(), () => ({ origin: new URL("https://service.example") }));
  app.get("/", { config: { browser: "api" } }, async (_request, reply) => {
    void reply.header("set-cookie", "example=value; Path=/");
    return "fixture";
  });
  try {
    const result = await app.inject({ url: "/" });
    expect(result.statusCode).toBe(500);
    expect(result.headers["set-cookie"]).toBeUndefined();
    expect(result.body).not.toContain("value");
  } finally {
    await app.close();
  }
});

it("refuses an undeclared route, including in a nested plugin", async () => {
  const server = withBrowserCookies(Fastify(), () => ({
    origin: new URL("https://service.example"),
  }));
  void server.register(async (nested) => {
    nested.get("/missing", async () => "unclassified");
  });
  await expect(server.ready()).rejects.toThrow(/Declare the browser policy on GET \/missing/);
  await server.close();
});

it("allows browser app fields only on the isolated gateway, with the same host boundary", () => {
  const cart = "__Host-cart[items]=lang=en,theme=dark; Path=/; Secure; SameSite=None; Partitioned";
  expect(() => cookieHeaders([cart])).toThrow();
  expect(() => cookieHeaders(cart, "isolated-app")).toThrow();
  expect(() => cookieHeaders([cart], "isolated-app")).not.toThrow();
  for (const field of [
    cart + "; Domain=example.test",
    cart.replace("Path=/", "Path=/other"),
    cart.replace("Secure;", ""),
    cart.slice(7),
    cart + "\r\nX-Test: header",
  ])
    expect(() => cookieHeaders([field], "isolated-app")).toThrow();
  expect(() =>
    writeCookies(
      new Headers(),
      "opensteer-ui-safe-mode=1; Path=/; Secure; SameSite=Lax; Max-Age=0",
    ),
  ).toThrow();
});
