import { generateKeyPairSync } from "node:crypto";
import { createId } from "@opensteer/core";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import Fastify, { type FastifyInstance } from "fastify";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signHostDiscovery } from "../identity/host-keys.js";
import { createHostServer } from "../server.js";
import { hostServerTestDependencies } from "../server/host-server-test-harness.js";
import { MemoryMainComputerState } from "./main-computer.test-support.js";
import { installSealedHomeGate } from "./sealed-edge.js";
import { SealedHome } from "./sealed-home.js";

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function sealedServer(stopMove: () => Promise<void>) {
  const state = new MemoryMainComputerState();
  await state.ensure();
  await state.seal({ transferId: "trf_1", at: new Date() });
  await state.writeChange({
    step: "waiting",
    target: { kind: "device", deviceId: "dev_studio", name: "Studio Mac" },
  });
  const stops: string[] = [];
  const sealedHome = new SealedHome({
    read: () => state.read(),
    stopMove: async () => {
      stops.push("stop");
      await stopMove();
    },
  });
  await sealedHome.load();
  const discovery = signHostDiscovery(generateKeyPairSync("ed25519"), {
    canonicalOrigin: "http://opensteer.example",
    deploymentId: createId("deployment"),
    hostInstanceId: createId("hostInstance"),
    hostKey: { algorithm: "Ed25519" },
    deploymentShape: { kind: "personal" },
  });
  const app = await createHostServer(hostServerTestDependencies({ discovery, sealedHome }));
  closers.push(() => app.close());
  return { app, sealedHome, stops };
}

const leave = { method: "POST", url: "/v1/runner/leave", payload: {} } as const;

it("never stops a move at the gate: a narrowing route's handler decides once it knows the caller", async () => {
  const { app, sealedHome, stops } = await sealedServer(async () => {});
  let during = -1;
  app.addHook("onSend", async () => {
    during = sealedHome.running();
  });
  // This harness's device leave cannot read a proof: it fails in its handler, counted until then.
  const reached = await app.inject(leave);
  expect(reached.json()).not.toMatchObject({ error: { reason: "home-waiting" } });
  expect(during).toBe(1);
  expect(stops).toEqual([]);
  expect(sealedHome.sealed()).toBe(true);
  expect(sealedHome.running()).toBe(0);
});

it("refuses a change while sealed before its handler runs, in the caller's own envelope", async () => {
  const { app, sealedHome, stops } = await sealedServer(async () => {});
  const rpc = await app.inject({
    method: "POST",
    url: "/v1/rpc/attachment.upload",
    headers: { "content-type": "application/octet-stream" },
    payload: Buffer.from("bytes"),
  });
  expect(rpc.statusCode).toBe(409);
  expect(rpc.headers["retry-after"]).toBe("5");
  expect(rpc.json()).toMatchObject({
    ok: false,
    error: {
      reason: "home-waiting",
      retryable: true,
      message: "Opensteer is moving to Studio Mac. Try again in a moment.",
    },
  });
  // An outside service's event is a 503 it delivers again.
  const hook = await app.inject({ method: "POST", url: "/hooks/v1/route_1", payload: {} });
  expect(hook.statusCode).toBe(503);
  // Reads pass, a refused WebSocket is never counted, and nothing stays counted.
  expect((await app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
  const socket = await app.inject({
    method: "GET",
    url: "/v1/runner/attachments",
    headers: { connection: "upgrade", upgrade: "websocket", "sec-websocket-version": "13" },
  });
  expect(socket.json()).not.toMatchObject({ error: { reason: "home-waiting" } });
  expect(stops).toEqual([]);
  expect(sealedHome.running()).toBe(0);
});

it("counts a change admitted before the seal until its response is sent", async () => {
  const { app, sealedHome } = await sealedServer(async () => {});
  sealedHome.fence(false);
  let during = -1;
  app.addHook("onSend", async () => {
    during = sealedHome.running();
  });
  await app.inject({ method: "POST", url: "/v1/rpc/harness.catalog.refresh", payload: {} });
  expect(during).toBe(1);
  expect(sealedHome.running()).toBe(0);
});

/** A bare Fastify app behind the gate, listening, for requests a client really abandons. */
async function gated(sealed = false, before?: (app: FastifyInstance) => void) {
  const state = new MemoryMainComputerState();
  await state.ensure();
  if (sealed) await state.seal({ transferId: "trf_1", at: new Date() });
  const sealedHome = new SealedHome({ read: () => state.read(), stopMove: async () => {} });
  await sealedHome.load();
  const app = Fastify();
  before?.(app);
  installSealedHomeGate(app, sealedHome);
  closers.push(() => app.close());
  return { app, sealedHome, state };
}

async function listening(app: FastifyInstance) {
  await app.listen({ port: 0, host: "127.0.0.1" });
  return (app.server.address() as AddressInfo).port;
}

/** Sends a POST and returns the request, to abandon it. */
function post(port: number, path: string) {
  const request = httpRequest({ port, host: "127.0.0.1", method: "POST", path });
  request.on("error", () => undefined);
  request.end();
  return request;
}

const until = (condition: () => boolean) =>
  vi.waitFor(() => expect(condition()).toBe(true), { timeout: 5_000, interval: 10 });
const bounded = (promise: Promise<void>, what: string) =>
  withTimeout(promise, 5_000, { timeoutError: () => new Error(`${what} never happened`) });

describe("the gate's count of one request", () => {
  it("is released after a normal response and after a handler that throws", async () => {
    const { app, sealedHome } = await gated();
    let during = -1;
    app.post("/ok", async () => {
      during = sealedHome.running();
      return { ok: true };
    });
    app.post("/throws", async () => {
      throw new Error("handler failed");
    });
    app.post("/sync", (_request, reply) => {
      // Sends later, from a callback: the handler returned long before.
      setImmediate(() => void reply.send({ late: true }));
    });
    expect((await app.inject({ method: "POST", url: "/ok" })).json()).toEqual({ ok: true });
    expect(during).toBe(1);
    expect((await app.inject({ method: "POST", url: "/throws" })).statusCode).toBe(500);
    expect((await app.inject({ method: "POST", url: "/sync" })).json()).toEqual({ late: true });
    expect(sealedHome.running()).toBe(0);
  });

  it("is released when its client left before the gate counted it", async () => {
    let reached!: () => void;
    const before = new Promise<void>((resolve) => (reached = resolve));
    let proceed!: () => void;
    const held = new Promise<void>((resolve) => (proceed = resolve));
    // What runs before the gate reads the database, and the page is closed meanwhile.
    const { app, sealedHome } = await gated(false, (server) => {
      server.addHook("onRequest", async (_request, reply) => {
        const gone = new Promise((resolve) => reply.raw.once("close", resolve));
        reached();
        await Promise.all([gone, held]);
      });
    });
    let ran = false;
    app.post("/change", async () => {
      ran = true;
      return {};
    });
    const port = await listening(app);
    const request = post(port, "/change");
    await bounded(before, "the hook before the gate");
    request.destroy();
    proceed();
    await until(() => ran);
    await until(() => sealedHome.running() === 0);
  });

  it("is released when its client leaves before the handler starts, and taken again if it starts", async () => {
    const { app, sealedHome } = await gated();
    let reached!: () => void;
    const inPreHandler = new Promise<void>((resolve) => (reached = resolve));
    let proceed!: () => void;
    const held = new Promise<void>((resolve) => (proceed = resolve));
    let during = -1;
    app.post("/slow", {
      preHandler: async () => {
        reached();
        await held;
      },
      handler: async () => {
        during = sealedHome.running();
        return {};
      },
    });
    const port = await listening(app);
    const request = post(port, "/slow");
    await bounded(inPreHandler, "the preHandler");
    expect(sealedHome.running()).toBe(1);
    request.destroy();
    await until(() => sealedHome.running() === 0);
    proceed();
    await until(() => during !== -1);
    // Fastify still ran the handler: it was counted again while it ran, and released after.
    expect(during).toBe(1);
    await until(() => sealedHome.running() === 0);
  });

  it("refuses a handler that starts after its client left once the Home is sealed", async () => {
    const { app, sealedHome } = await gated();
    let reached!: () => void;
    const inPreHandler = new Promise<void>((resolve) => (reached = resolve));
    let proceed!: () => void;
    const held = new Promise<void>((resolve) => (proceed = resolve));
    let ran = false;
    app.post("/slow", {
      preHandler: async () => {
        reached();
        await held;
      },
      handler: async () => {
        ran = true;
        return {};
      },
    });
    let errored = false;
    app.addHook("onError", async () => {
      errored = true;
    });
    const port = await listening(app);
    const request = post(port, "/slow");
    await bounded(inPreHandler, "the preHandler");
    request.destroy();
    await until(() => sealedHome.running() === 0);
    sealedHome.fence(true);
    proceed();
    await until(() => errored);
    expect(ran).toBe(false);
    expect(sealedHome.running()).toBe(0);
  });

  it("is held while the handler awaits after its client left, until the handler finishes", async () => {
    const { app, sealedHome } = await gated();
    let entered!: () => void;
    const inHandler = new Promise<void>((resolve) => (entered = resolve));
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    let settled = false;
    app.post("/await", async () => {
      entered();
      await finished;
      settled = true;
      return undefined;
    });
    let closedSeen = false;
    app.addHook("onRequest", async (_request, reply) => {
      reply.raw.once("close", () => (closedSeen = true));
    });
    const port = await listening(app);
    const request = post(port, "/await");
    await bounded(inHandler, "the handler");
    request.destroy();
    await until(() => closedSeen);
    // The gate heard the close first (its hook was added first). The change may still commit:
    // the drain must still see it.
    expect(sealedHome.running()).toBe(1);
    finish();
    await until(() => settled);
    await until(() => sealedHome.running() === 0);
  });

  it("is released after a hijacked reply and a streamed one", async () => {
    const { app, sealedHome } = await gated();
    app.post("/hijack", async (_request, reply) => {
      reply.hijack();
      reply.raw.writeHead(200, { "content-type": "text/plain" });
      reply.raw.end("raw");
    });
    app.post("/stream", async (_request, reply) =>
      reply.type("text/plain").send(Readable.from(["a", "b", "c"])),
    );
    const port = await listening(app);
    for (const path of ["/hijack", "/stream"]) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST" });
      expect(await response.text()).toMatch(/raw|abc/u);
    }
    await until(() => sealedHome.running() === 0);
  });
});
