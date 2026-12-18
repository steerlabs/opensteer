import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSource } from "./check-browser-boundary.mjs";

test("only the two wrapped browser server factories may register HTTP surfaces", () => {
  const check = (source) => checkSource("fixture.ts", source, "accountCookiePolicy");
  assert.deepEqual(
    check(
      "const app = withBrowserCookies(Fastify({}), accountCookiePolicy(dependencies)); app.get('/', handler);",
    ),
    [],
  );
  assert.ok(check("const app = Fastify(); app.get('/', handler);").length);
  assert.ok(
    check("const app = withBrowserCookies(Fastify(), homeCookiePolicy(dependencies));").length,
  );
  for (const source of [
    'import fresh from "fastify"; fresh().get("/", handler)',
    'import { fastify as fresh } from "fastify";',
    'import { createServer as fresh } from "node:http";',
    'const fresh = require("fastify");',
  ])
    assert.ok(checkSource("fixture.ts", source).length);
});

test("the build rejects cookie writers, cookie domains and cross-domain analytics", () => {
  assert.ok(checkSource("fixture.html", '<script>document.cookie = "test=1"</script>').length);
  assert.ok(checkSource("fixture.html", '<script>posthog.init("example")</script>').length);
  for (const source of [
    'response.header("Set-Cookie", value)',
    'headers.append("set-cookie", value)',
    'reply.raw.writeHead(200, { "set-cookie": value })',
    'outgoing["SET-COOKIE"] = [value]',
    "document.cookie = value",
    'window.cookieStore.set("key", value)',
    "writeCookies(reply, `name=${value}; DOMAIN =example.test`)",
    "const options = { crossSubDomainCookies: { enabled: true } }",
    "const options = { cross_subdomain_cookie: true }",
    'import analytics from "posthog-js";',
  ])
    assert.ok(checkSource("fixture.ts", source).length, source);
  assert.deepEqual(
    checkSource("fixture.ts", 'writeCookies(reply, values); response.getHeader("set-cookie");'),
    [],
  );
});
