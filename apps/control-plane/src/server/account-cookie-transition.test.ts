import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { withBrowserCookies, writeCookies } from "@opensteer/shared/browserCookies";
import type { AccountCookieStage } from "./account-cookie-transition.js";
import { accountCookiePolicy } from "./browser-cookies.js";

const publicOrigin = new URL("https://account.example.test");
const old = "__Secure-__Host-opensteer.account";
const current = "__Host-opensteer.account";
const expiresAt = new Date("2030-01-01T00:00:00Z");
const logs: string[] = [];
const close: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of close.splice(0)) await fn();
  logs.length = 0;
});

function fixture(stage?: AccountCookieStage, origin = publicOrigin) {
  const app = Fastify({
    logger: { stream: { write: (line: string) => logs.push(line) } },
    disableRequestLogging: true,
  });
  close.push(() => app.close());
  const getSession = vi.fn(async ({ headers }: { headers: Headers }) =>
    headers.get("cookie") === old + "=signed" ? { session: { expiresAt } } : null,
  );
  withBrowserCookies(
    app,
    accountCookiePolicy({
      portalOrigin: new URL("https://portal.example.test"),
      publicOrigin: origin,
      auth: { api: { getSession } } as never,
      ...(stage ? { accountCookieStage: stage } : {}),
    }),
  );
  let writes: string[] = [];
  for (const [path, browser] of [
    ["/*", "api"],
    ["/callback", "provider-return"],
  ] as const)
    app.get(path, { config: { browser } }, async (req, reply) => {
      writeCookies(reply, writes);
      return { cookies: req.headers.cookie ?? "" };
    });
  return (cookie: string, output: string[] = [], host = origin.host, provider = false) => {
    writes = output;
    return app
      .inject({
        method: "GET",
        url: provider ? "/callback" : "/fixture?hidden=never-print",
        headers: {
          host,
          cookie,
          ...(provider
            ? {
                "sec-fetch-site": "cross-site",
                "sec-fetch-mode": "navigate",
                "sec-fetch-dest": "document",
              }
            : { "sec-fetch-site": "same-origin" }),
        },
      })
      .then((reply) => ({
        body: reply.json().cookies as string,
        fields: [reply.headers["set-cookie"] ?? []].flat(),
        cache: reply.headers["cache-control"],
        getSession,
      }));
  };
}

const set = (name: string, value: string, path = "/") =>
  name + "=" + value + "; Path=" + path + "; Secure; HttpOnly; SameSite=Lax";
const removed = (name: string, path = "/") =>
  expect.stringContaining(name + "=; Path=" + path + "; Max-Age=0;");
it("prepares without changing a legacy visit or an ordinary sign-in", async () => {
  const visit = fixture();
  const read = await visit(old + "=signed");
  expect(read.body).toBe(old + "=signed");
  expect(read.fields).toEqual([]);
  expect(read.getSession).not.toHaveBeenCalled();
  expect((await visit("", [set(old, "signed")])).fields).toEqual([set(old, "signed")]);
  const rollback = await visit(current + "=signed", [set(old, "fresh")]);
  expect(rollback.body).toBe(old + "=signed");
  expect(rollback.fields).toContain(set(old, "fresh"));
  expect(rollback.fields).toContainEqual(removed(current));
});

it("moves on the first visit, once, without renewing or logging the session", async () => {
  const visit = fixture("move");
  const moved = await visit(old + "=signed");
  expect(moved.getSession).toHaveBeenCalledWith(
    expect.objectContaining({ query: { disableRefresh: true, disableCookieCache: true } }),
  );
  expect(moved.fields).toContainEqual(removed(old));
  expect(moved.fields).toContain(
    current +
      "=signed; Path=/; Expires=" +
      expiresAt.toUTCString() +
      "; Secure; HttpOnly; SameSite=Lax",
  );
  expect(moved.cache).toContain("no-store");
  const repeat = await visit(current + "=signed");
  expect(repeat.fields).toEqual([]);
  expect(repeat.getSession).toHaveBeenCalledTimes(1);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain('"legacyAccountCookieOnly":1');
  expect(logs[0]).not.toMatch(/signed|never-print|__Secure/u);
  const transient = await visit(old + "=signed; __Secure-better-auth.dont_remember=marked");
  expect(transient.fields).toContain(set(current, "signed"));
});

it("never publishes an invalid or duplicate old credential and never falls back from a new name", async () => {
  const visit = fixture("move");
  for (const cookie of [
    old + "=bad",
    old + "=signed; " + old + "=bad",
    current + "=a; " + current + "=b; " + old + "=signed",
    current + "=; " + old + "=signed",
    current + "; " + old + "=signed",
  ]) {
    const res = await visit(cookie);
    expect(res.fields).toEqual([removed(old)]);
    expect(res.body).not.toContain("signed");
  }
  for (const stage of ["prepare", "move", "only-new"] as const) {
    const both = await fixture(stage)(old + "=stale; " + current + "=chosen");
    expect(both.body).toBe(old + "=chosen");
    expect(both.getSession).not.toHaveBeenCalled();
  }
});

it("preserves rotations and logout instead of restoring the incoming credential", async () => {
  for (const field of [set(old, "next"), set(old, "") + "; Max-Age=0"]) {
    const res = await fixture("move")(old + "=signed", [field]);
    expect(res.fields).toContain(field.replace(old, current));
    expect(res.fields).toContainEqual(removed(old));
    expect(res.fields.join(";")).not.toContain("signed");
  }
});

const id = "hoa_00000000-0000-4000-8000-000000000001";
it.each([
  ["__Secure-better-auth.state", "__Host-opensteer.state", "/"],
  ["__Secure-better-auth.oauth_state", "__Host-opensteer.oauth_state", "/"],
  [
    old + ".oauth_logout_confirmation",
    current + ".oauth_logout_confirmation",
    "/api/auth/oauth2/end-session/confirm",
  ],
  ["__Secure-opensteer.oauth." + id, "__Host-opensteer.oauth." + id, "/v1/oauth-broker"],
] as const)(
  "carries a live %s across adjacent stages and retires it at the right path",
  async (previous, next, path) => {
    const legacy = set(previous, "flow", path);
    const modern = set(next, "flow");
    const prepare = fixture("prepare"),
      move = fixture("move"),
      only = fixture("only-new");
    expect((await prepare("", [legacy])).fields).toEqual([legacy]);
    expect((await move("", [legacy])).fields).toEqual([modern]);
    expect((await move(previous + "=flow")).body).toBe(previous + "=flow");
    expect((await prepare(next + "=flow")).body).toBe(previous + "=flow");
    expect((await only(next + "=flow")).body).toBe(previous + "=flow");
    const stale = await only(previous + "=flow");
    expect(stale.body).toBe("");
    expect(stale.fields).toContainEqual(removed(previous, path));
  },
);

it("after the cutoff never validates an old session and leaves portal and loopback cookies alone", async () => {
  const visit = fixture("only-new");
  const res = await visit(old + "=signed; __Host-opensteer.portal=alone");
  expect(res.body).toBe("__Host-opensteer.portal=alone");
  expect(res.fields).toEqual([removed(old)]);
  expect(res.getSession).not.toHaveBeenCalled();
  const other = await fixture("move")(old + "=signed", [], "portal.example.test");
  expect(other.fields).toEqual([]);
  const plain = await fixture(
    "only-new",
    new URL("http://127.0.0.1:4142"),
  )("opensteer.account=dev");
  expect(plain.body).toBe("opensteer.account=dev");
  expect(plain.fields).toEqual([]);
});

it("preserves the broker's Secure per-attempt binding on a development Account", async () => {
  const visit = fixture("only-new", new URL("http://127.0.0.1:4142"));
  const name = "__Secure-opensteer.oauth." + id;
  const binding = set(name, "flow", "/v1/oauth-broker");
  expect((await visit("", [binding])).fields).toEqual([binding]);
  expect((await visit(name + "=flow")).body).toBe(name + "=flow");
});

it.each([
  ["prepare", current, old],
  ["move", old, current],
  ["only-new", old, current],
] as const)(
  "replaces the earlier sign-in on a provider return to %s",
  async (stage, previous, next) => {
    const visit = fixture(stage);
    const state = "__Host-opensteer.state=flow";
    const incoming = previous + "=earlier; " + state;
    const failed = await visit(incoming, [], publicOrigin.host, true);
    expect(failed.body).toBe("__Secure-better-auth.state=flow");
    expect(failed.fields).toEqual([]);
    expect(failed.getSession).not.toHaveBeenCalled();
    const returned = await visit(incoming, [set(old, "signed")], publicOrigin.host, true);
    expect(returned.body).toBe("__Secure-better-auth.state=flow");
    expect(returned.getSession).not.toHaveBeenCalled();
    const jar = new Map([[previous as string, "earlier"]]);
    for (const field of returned.fields) {
      const [name, value] = field.split(";")[0]!.split("=");
      if (value) jar.set(name!, value);
      else jar.delete(name!);
    }
    const read = await visit(Array.from(jar, ([name, value]) => name + "=" + value).join("; "));
    expect(read.body).toBe(old + "=signed");
    expect([...jar]).toEqual([[next, "signed"]]);
    const clear = await visit(incoming, [set(old, "") + "; Max-Age=0"], publicOrigin.host, true);
    expect(clear.fields).toEqual(
      expect.arrayContaining([removed(previous), expect.stringContaining(next + "=;")]),
    );
  },
);
