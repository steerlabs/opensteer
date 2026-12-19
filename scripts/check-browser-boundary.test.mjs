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

const file = "apps/control-plane/src/review/second-server.ts";
const cases = {
  "default import of node:http": `import http from "node:http";\nhttp.createServer((q, s) => s.end(q.headers.cookie)).listen(1);`,
  "namespace import of node:https": `import * as https from "node:https";\nhttps.createServer({}, () => {}).listen(1);`,
  "fastify through createRequire": `import { createRequire } from "node:module";\nconst make = createRequire(import.meta.url)("fastify");\nmake().get("/x", async (r) => r.headers.cookie);`,
  "fastify re-exported under another name": `export { default as server } from "fastify";`,
  "a raw handler on the wrapped instance": `export function add(app) { app.server.on("request", (q, s) => s.end(q.headers.cookie)); }`,
  "the original Cookie field from rawHeaders": `export function read(request) { return request.raw.rawHeaders.join("\\n"); }`,
};
for (const [name, source] of Object.entries(cases))
  test(`the boundary check refuses ${name}`, () => {
    assert.notDeepEqual(checkSource(file, source), [], name);
  });

for (const loader of [
  ...["http", "https", "http2"].flatMap((name) => [
    `require("node:${name}")`,
    `require("${name}")`,
    `await import("node:${name}")`,
  ]),
  'createRequire(import.meta.url)("node:http")',
])
  test(`the boundary check refuses ${loader} and names its file`, () => {
    const errors = checkSource(
      file,
      `const transport = ${loader};\ntransport.createServer(handler);`,
    );
    assert.equal(errors.length, 1);
    assert.ok(errors[0].startsWith(file + ":1 "));
    assert.match(errors[0], /browser server/u);
  });

test("the HTTP loader check covers bare imports and a saved createRequire loader", () => {
  for (const source of [
    "const http = await import(`http`);",
    'import http = require("node:http");',
    'const https = module.require("https");',
    'const load = createRequire(import.meta.url); const http2 = load("http2");',
  ])
    assert.equal(checkSource(file, source).length, 1, source);
});

test("only the reviewed HTTP load in the native trace tool is allowed", () => {
  const path = "apps/web/src/components/remote-editing/native-trace.cjs";
  const load = 'const { createServer } = require("node:http");';
  assert.deepEqual(checkSource(path, load), []);
  assert.equal(checkSource(file, load).length, 1);
  assert.equal(checkSource(path, load + '\nrequire("node:http");').length, 1);
  assert.equal(checkSource(path, 'require("node:https");').length, 1);
  assert.equal(checkSource(path, load + '\nserver.on("upgrade", bind);').length, 1);
});

test("a new raw upgrade listener requires review and the diagnostic names its file", () => {
  const path = "apps/host/src/new-socket.ts";
  for (const source of [
    'server.on("upgrade", bind);',
    "server.prependOnceListener('upgrade', bind);",
    'server["once"](`upgrade`, bind);',
  ]) {
    const errors = checkSource(path, source);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].startsWith(path + ":1 "));
    assert.match(errors[0], /upgrade/u);
  }
});

test("a reviewed file cannot silently add another raw upgrade listener", () => {
  const path = "apps/host/src/media/media-routes.ts";
  const listen = 'app.server.on("upgrade", bind);';
  assert.deepEqual(checkSource(path, listen), []);
  assert.equal(checkSource(path, listen + listen).length, 1);
  assert.equal(checkSource(path, 'app.server.on("request", bind);').length, 1);
});

const allowed = {
  "an HTTP type and a protocol name used as data": [
    file,
    'type Headers = import("node:http").IncomingHttpHeaders; const web = url.startsWith("http");',
  ],
  "an outbound request through a default import": [
    file,
    `import https from "node:https";\nhttps.request("https://example.test").end();`,
  ],
  "a named outbound import": [
    file,
    `import { request } from "node:http";\nrequest("http://127.0.0.1:1").end();`,
  ],
  "a reviewed WebSocket upgrade handler": [
    "apps/host/src/server/runner-ingress.ts",
    `export function add(app) { app.server.on("upgrade", () => {}); }`,
  ],
  "a type from fastify": [
    file,
    `export type { FastifyRequest } from "fastify";\nexport type Reply = import("fastify").FastifyReply;`,
  ],
  "Home's duplicate-credential count": [
    "apps/host/src/identity/request-credential-headers.ts",
    `export function count(request) { return request.raw.rawHeaders.length; }`,
  ],
};
for (const [name, [path, source]] of Object.entries(allowed))
  test(`the boundary check still allows ${name}`, () => {
    assert.deepEqual(checkSource(path, source), [], name);
  });
