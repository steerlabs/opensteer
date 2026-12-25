import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  companyKeyHash,
  CompanyWire,
  makeCompanyKey,
  type CompanyCheckIn,
} from "./company-wire.js";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const said: CompanyCheckIn = {
  instance: "hst_1",
  rules: null,
  secrets: null,
  computer: { name: "Ann's Mac", platform: "macos", version: "1.0.0" },
  problems: [],
};
const key = makeCompanyKey();
const ann = { id: "u-ann", name: "Ann Arbor", email: "ann@acme.example" };

/** A server that answers as told, and what it was asked. */
async function server(answer: (request: IncomingMessage, response: ServerResponse) => void) {
  const asked: {
    method: string;
    url: string;
    headers: IncomingMessage["headers"];
    body: unknown;
  }[] = [];
  const app = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks);
      asked.push({
        method: request.method!,
        url: request.url!,
        headers: request.headers,
        body: raw.length
          ? JSON.parse(
              (request.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw).toString(),
            )
          : undefined,
      });
      answer(request, response);
    });
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  closers.push(
    () =>
      new Promise((resolve) => {
        app.closeAllConnections();
        app.close(resolve);
      }),
  );
  return { origin: `http://127.0.0.1:${(app.address() as AddressInfo).port}`, asked };
}
const json =
  (status: number, body: unknown, headers = {}) =>
  (_request: IncomingMessage, response: ServerResponse) => {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };

it("makes a new key each time, and sends no more than its hash to join", async () => {
  expect(key).toMatch(/^ose_[A-Za-z0-9_-]{43}$/u);
  expect(makeCompanyKey()).not.toBe(key);
  const person = { id: "u-ann", name: "Ann", email: "ann@acme.com" };
  const { origin, asked } = await server(
    json(200, { person, company: { name: "Acme", supportUrl: "javascript:alert(1)" }, more: 1 }),
  );
  expect(await new CompanyWire().exchange(origin, { code: "c", verifier: "v", key })).toEqual({
    kind: "joined",
    joined: { person, company: { name: "Acme", supportUrl: undefined } },
  });
  expect(asked).toMatchObject([
    {
      method: "POST",
      url: "/join/token",
      body: { code: "c", verifier: "v", key: companyKeyHash(key) },
    },
  ]);
  expect(asked[0]!.headers["content-encoding"]).toBeUndefined();
  expect(JSON.stringify(asked)).not.toContain(key);
});

describe("a check-in", () => {
  it("sends the contract's request and reads its answers", async () => {
    const news = {
      person: ann,
      rules: { revision: "r1", files: { "AGENTS.md": "Be kind." } },
      secrets: { version: "s1", values: { "acme-ai": "sk" } },
    };
    const { origin, asked } = await server(
      json(200, gzipSync(JSON.stringify(news)), { "content-encoding": "gzip" }),
    );
    expect(await new CompanyWire().checkIn(origin, key, said)).toEqual({ kind: "news", news });
    expect(asked).toMatchObject([
      {
        method: "POST",
        url: "/check-in",
        headers: { authorization: `Bearer ${key}`, "content-encoding": "gzip" },
        body: said,
      },
    ]);
  });

  it.each([
    [401, { code: "ended" }, "ended"],
    [401, { code: "unknown" }, "unknown"],
    [503, { code: "no-rules", error: "x" }, "no-rules"],
    // Nothing else ends or changes anything, whatever it looks like.
    [401, "<html>Sign in to the hotel's network</html>", "none"],
    [401, { error: "ended" }, "none"],
    [403, { code: "ended" }, "none"],
    [500, { code: "ended" }, "none"],
    [503, "busy", "none"],
    [429, { code: "too-many" }, "none"],
    [200, "<html>Welcome</html>", "none"],
    [200, { person: ann }, "news"],
    // Something in between that answers everybody: it does not know whose key this is.
    [200, {}, "none"],
    [200, { person: { name: "Ann" } }, "none"],
    [200, { person: ann, rules: { revision: "", files: {} } }, "none"],
    [200, { person: ann, rules: { revision: "r1", files: { a: 1 } } }, "none"],
    [200, { person: ann, secrets: { version: "s1" } }, "none"],
    [200, "[]", "none"],
  ])("reads %i %j as %s", async (status, body, kind) => {
    const { origin } = await server(json(status, body));
    expect(await new CompanyWire().checkIn(origin, key, said)).toMatchObject({ kind });
  });

  it("follows no redirect, so nobody else is told the key", async () => {
    const other = await server(json(200, {}));
    for (const status of [301, 302, 303, 307, 308]) {
      const { origin } = await server(
        json(status, { code: "ended" }, { location: `${other.origin}/check-in` }),
      );
      expect(await new CompanyWire().checkIn(origin, key, said)).toEqual({ kind: "none" });
    }
    expect(other.asked).toEqual([]);
  });

  it("takes no more than it can hold, however small it was on the way", async () => {
    const huge = gzipSync(Buffer.alloc(33 * 1024 * 1024, 0x20));
    const { origin } = await server(json(200, huge, { "content-encoding": "gzip" }));
    expect(await new CompanyWire().checkIn(origin, key, said)).toEqual({ kind: "none" });
  });

  it("is no answer when nobody is there, when the line drops, and when Opensteer stops", async () => {
    expect(await new CompanyWire().checkIn("http://127.0.0.1:9", key, said)).toEqual({
      kind: "none",
    });
    const dropped = await server((_request, response) => {
      response.writeHead(200, { "content-type": "application/json", "content-length": "100" });
      response.write("{");
      setTimeout(() => response.destroy(), 20);
    });
    expect(await new CompanyWire().checkIn(dropped.origin, key, said)).toEqual({ kind: "none" });
    const silent = await server(() => undefined);
    const wire = new CompanyWire();
    const pending = wire.checkIn(silent.origin, key, said);
    setTimeout(() => wire.close(), 50);
    expect(await pending).toEqual({ kind: "none" });
  });
});

it("knows a company's server by its word for a check-in without a key", async () => {
  let says: [number, string] = [401, '{"code":"unknown"}'];
  const { origin, asked } = await server((_request, response) => {
    response.writeHead(says[0], { location: "https://elsewhere.example/" });
    response.end(says[1]);
  });
  const wire = new CompanyWire();
  expect(await wire.greets(origin)).toBe("yes");
  expect(asked).toEqual([
    expect.objectContaining({ method: "POST", url: "/check-in", body: undefined }),
  ]);
  expect(asked[0]!.headers).not.toHaveProperty("authorization");
  for (const [status, body, greeting] of [
    [200, "<html>Welcome to our shop</html>", "no"],
    [302, "", "no"],
    [404, "{}", "no"],
    [401, '{"error":"Sign in first"}', "no"],
    [502, "<html>Bad gateway</html>", "none"],
  ] as const) {
    says = [status, body];
    expect(await wire.greets(origin), `${status} ${body}`).toBe(greeting);
  }
  expect(await wire.greets("http://127.0.0.1:9")).toBe("none");
});

it("gives a key back, also one the server does not know", async () => {
  for (const [status, body, done] of [
    [200, {}, true],
    [401, { code: "unknown" }, true],
    [401, { code: "ended" }, true],
    [401, "hotel", false],
    [500, {}, false],
  ] as const) {
    const { origin, asked } = await server(json(status, body));
    expect(await new CompanyWire().giveBack(origin, key)).toBe(done);
    expect(asked).toMatchObject([
      { method: "DELETE", url: "/check-in", headers: { authorization: `Bearer ${key}` } },
    ]);
  }
});
