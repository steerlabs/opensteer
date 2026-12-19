// Second read of feat/account-portal-request-policy (7601888dc). Each case is a way to answer browser
// requests outside the wrapped Fastify instance (or read what the gate withheld) that the source check
// lets through today. All FINDING 4: they fail on that commit.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSource } from "./check-browser-boundary.mjs";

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
  test(`FINDING 4: the boundary check refuses ${name}`, () => {
    assert.notDeepEqual(checkSource(file, source), [], name);
  });

// What the six rules must still let through: outbound requests, upgrade handlers (outside this
// change; listed in SECOND-READ.md), types, and Home's reviewed reader of duplicate credentials.
const allowed = {
  "an outbound request through a default import": [
    file,
    `import https from "node:https";\nhttps.request("https://example.test").end();`,
  ],
  "a named outbound import": [
    file,
    `import { request } from "node:http";\nrequest("http://127.0.0.1:1").end();`,
  ],
  "a WebSocket upgrade handler": [
    file,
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
  test(`CHECK: the boundary check still allows ${name}`, () => {
    assert.deepEqual(checkSource(path, source), [], name);
  });
