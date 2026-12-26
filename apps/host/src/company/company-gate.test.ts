import { once } from "node:events";
import { Agent, get, ServerResponse, type IncomingMessage } from "node:http";
import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { OpensteerError } from "@opensteer/core";
import Fastify from "fastify";
import { afterEach, expect, it } from "vitest";
import { canonicalRequestPathname } from "../server/runner-ingress.js";
import { installCompanyGate, installCompanyUpgradeGate } from "./company-gate.js";

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

const isPluginPage = ({ headers }: IncomingMessage) => headers.host === "page.localhost";

/** A Host whose viewer and whose Runner door take upgrades beside Fastify, as the real ones do. */
async function gatedServer() {
  const listeners = new Set<() => void>();
  const gate = {
    closed: false,
    refusal: () => new OpensteerError({ code: "conflict", message: "Join Acme first." }),
    onGateClosed: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const app = Fastify();
  app.server.on("upgrade", (request: IncomingMessage, socket: Duplex) => {
    socket.on("error", () => undefined);
    socket.on("end", () => socket.destroy()).resume();
    // As Fastify's sockets have it: an answer that is never sent stands on each of them.
    new ServerResponse(request).assignSocket(socket as Socket);
    const path = canonicalRequestPathname(request.url);
    const door =
      path === "/v1/media"
        ? "viewer"
        : path === "/internal/v1/runners" || path === "/internal/v1/runners/auxiliary/shell"
          ? isPluginPage(request)
            ? "page"
            : "runner"
          : "";
    socket.write(`HTTP/1.1 ${door ? 101 : 404} ${door}\r\nUpgrade: websocket\r\n\r\n`);
  });
  installCompanyGate(app, gate, isPluginPage);
  installCompanyUpgradeGate(app, gate, isPluginPage);
  const waiting = Promise.withResolvers<void>();
  app.get("/v1/stream", (_request, reply) => {
    reply.hijack();
    reply.raw.write("one");
  });
  for (const url of [
    "/*",
    "/healthz",
    "/v1/slow",
    "/v1/integration-authorizations/:attemptId/launch",
  ])
    app.get(url, async () => {
      await waiting.promise;
      return "up";
    });
  app.post("/v1/chat", async ({ body }) => body);
  await app.listen({ host: "127.0.0.1", port: 0 });
  closers.push(() => app.close());
  const { port } = app.server.address() as { port: number };
  return {
    app,
    origin: `http://127.0.0.1:${port}`,
    answer: () => waiting.resolve(),
    close: () => {
      gate.closed = true;
      for (const listener of listeners) listener();
    },
    /** The status line of the answer, and the connection it came on. */
    upgrade: async (path: string, host = "127.0.0.1"): Promise<readonly [string, Socket]> => {
      const client = connect({ host: "127.0.0.1", port });
      client.on("error", () => undefined);
      closers.push(async () => client.destroy());
      client.write(
        `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
      );
      const [answer] = (await once(client, "data")) as [Buffer];
      return [answer.toString().split("\r\n", 1)[0]!, client];
    },
  };
}

const viewer = [
  "/v1/media",
  "/v1/media/",
  "/v1//media?x=1",
  "/internal/v1/runners/auxiliary/..%2F..%2F..%2F..%2Fv1/media",
  "/internal/v1/runners/auxiliary/../../../../v1/media",
];

it.each(viewer)("lets nobody to the viewer through a closed gate at %s", async (path) => {
  const server = await gatedServer();
  const [open, socket] = await server.upgrade(path);
  expect(open).toBe("HTTP/1.1 101 viewer");
  // What was open ends as the gate closes, under whatever name it was asked for.
  const ended = once(socket, "close");
  server.close();
  await ended;
  expect((await server.upgrade(path))[0]).toBe("HTTP/1.1 409 Conflict");
});

it("keeps the Runner's door open, and refuses a path nobody can read", async () => {
  const server = await gatedServer();
  const [, runner] = await server.upgrade("/internal/v1/runners");
  // Over this one it is told to end the plugin servers of its computer, and says that they ended.
  const [, auxiliary] = await server.upgrade("/internal/v1/runners/auxiliary/shell");
  // A plugin's page has every path at an address of its own, and none of the computer's doors.
  const [door, page] = await server.upgrade("/internal/v1/runners", "page.localhost");
  expect(door).toBe("HTTP/1.1 101 page");
  const ended = once(page, "close");
  server.close();
  await ended;
  expect((await server.upgrade("/internal/v1/runners", "page.localhost"))[0]).toBe(
    "HTTP/1.1 409 Conflict",
  );
  expect((await server.upgrade("/internal/v1/runners"))[0]).toBe("HTTP/1.1 101 runner");
  expect((await server.upgrade("/internal/v1/runners/%zz"))[0]).toBe("HTTP/1.1 409 Conflict");
  expect([runner.destroyed, auxiliary.destroyed]).toEqual([false, false]);
});

it("goes on when a client is gone before its refusal", async () => {
  const server = await gatedServer();
  server.close();
  const taken = once(server.app.server, "upgrade") as Promise<[unknown, Duplex]>;
  const [answer] = await server.upgrade("/v1/media");
  expect(answer).toBe("HTTP/1.1 409 Conflict");
  const [, socket] = await taken;
  expect(() => socket.emit("error", new Error("read ECONNRESET"))).not.toThrow();
});

it("cuts what streams as it closes, and still answers what the person asked just before", async () => {
  const server = await gatedServer();
  const stream = await fetch(`${server.origin}/v1/stream`);
  const reading = stream.body!.getReader();
  expect(new TextDecoder().decode((await reading.read()).value)).toBe("one");
  const asked = fetch(`${server.origin}/healthz?now`);
  await once(server.app.server, "request");
  const joining = fetch(`${server.origin}/v1/integration-authorizations/one/launch`);
  await once(server.app.server, "request");
  // The page the person just opened: the gate itself is what it shows.
  const page = fetch(`${server.origin}/settings/company`);
  await once(server.app.server, "request");
  const other = fetch(`${server.origin}/v1/slow`).then(
    () => "answered",
    () => "cut",
  );
  await once(server.app.server, "request");
  server.close();
  await expect(reading.read()).rejects.toThrow();
  expect(await other).toBe("cut");
  // Only then: the click that closes the gate may take a busy computer long to answer.
  server.answer();
  expect(await (await asked).text()).toBe("up");
  expect(await (await joining).text()).toBe("up");
  expect(await (await page).text()).toBe("up");
  const refused = await fetch(`${server.origin}/v1/stream`);
  expect([refused.status, await refused.json()]).toEqual([
    409,
    { error: expect.objectContaining({ code: "conflict", message: "Join Acme first." }) },
  ]);
  expect((await fetch(`${server.origin}/healthz`)).status).toBe(200);
});

it("answers nothing that was prepared behind that question on its connection", async () => {
  const server = await gatedServer();
  const get = (path: string) => `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`;
  const body = JSON.stringify({ chat: "the answer" });
  const late =
    `POST /v1/chat HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n` +
    `Content-Length: ${body.length}\r\n\r\n${body.slice(0, 5)}`;
  /** Two requests on one connection, both past the open gate, and all that is answered on it. */
  const prepared = async (...requests: string[]) => {
    const client = connect({ host: "127.0.0.1", port: Number(new URL(server.origin).port) });
    closers.push(async () => client.destroy());
    client.on("error", () => undefined);
    let answers = "";
    client.on("data", (chunk: Buffer) => (answers += chunk.toString()));
    const first = new Promise((resolve) => client.once("data", resolve));
    const ended = new Promise((resolve) => client.once("close", resolve));
    const { promise: both, resolve } = Promise.withResolvers<void>();
    let seen = 0;
    const count = () => void (++seen === 2 && resolve());
    server.app.server.on("request", count);
    client.write(requests.join(""));
    await both;
    server.app.server.off("request", count);
    return { client, first, answers: () => ended.then(() => answers) };
  };
  const waits = [
    await prepared(get("/healthz"), get("/v1/stream")),
    await prepared(get("/healthz"), late),
  ];
  const alone = await prepared(get("/v1/slow"), late);
  server.close();
  // One that is no such question ends at once, with what it was going to be answered.
  expect(await alone.answers()).toBe("");
  server.answer();
  for (const { client, first, answers } of waits) {
    await first;
    client.write(body.slice(5));
    const [head, ...more] = (await answers()).split("HTTP/1.1 ").slice(1);
    expect(head).toMatch(/^200 OK[^]*connection: close[^]*up$/iu);
    expect(more).toEqual([]);
  }
});

it("cuts nothing the app may use again: a connection at rest, or one that asks once more", async () => {
  const server = await gatedServer();
  server.answer();
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  closers.push(async () => agent.destroy());
  /** Always over the one connection there is. */
  const ask = async () => {
    const request = get(`${server.origin}/healthz`, { agent });
    const [response] = (await once(request, "response")) as [IncomingMessage];
    response.resume();
    await once(response, "end");
    return request.reusedSocket;
  };
  expect(await ask()).toBe(false);
  const [, socket] = await server.upgrade("/v1/media");
  const cut = once(socket, "close");
  server.close();
  await cut;
  for (let more = 0; more < 5; more += 1) expect(await ask()).toBe(true);
});
