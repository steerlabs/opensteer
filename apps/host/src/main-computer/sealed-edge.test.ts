import { generateKeyPairSync } from "node:crypto";
import { createId, OpensteerError, opensteerMovedReason } from "@opensteer/core";
import { afterEach, expect, it } from "vitest";
import { signHostDiscovery } from "../identity/host-keys.js";
import { createHostServer } from "../server.js";
import { hostServerTestDependencies } from "../server/host-server-test-harness.js";
import { MemoryMainComputerState } from "./main-computer.test-support.js";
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

it("removes a device that signs itself out only once the move it would undo has stopped", async () => {
  // The other computer already completed the move: nothing is removed here, and the device is
  // told to find Opensteer where it is now.
  const moved = await sealedServer(async () => {
    throw new OpensteerError({
      code: "conflict",
      reason: opensteerMovedReason,
      message: "Opensteer moved to another computer.",
    });
  });
  const refused = await moved.app.inject(leave);
  expect(refused.statusCode).toBe(409);
  expect(refused.json()).toMatchObject({ error: { reason: opensteerMovedReason } });
  expect(moved.stops).toEqual(["stop"]);
  expect(moved.sealedHome.running()).toBe(0);

  // The Account could not be reached: refused retryably, never answered `removed`.
  const unreachable = await sealedServer(async () => {
    throw new OpensteerError({
      code: "timeout",
      message: "Couldn't reach Opensteer to stop the move. Try again in a moment.",
      retryable: true,
    });
  });
  const later = await unreachable.app.inject(leave);
  expect(later.json()).toMatchObject({ error: { retryable: true } });
  expect(later.headers["retry-after"]).toBe("5");

  // Confirmed stopped: the leave reaches its handler (which reads its proof).
  const stopped = await sealedServer(async () => {});
  const reached = await stopped.app.inject(leave);
  expect(stopped.stops).toEqual(["stop"]);
  expect(reached.json()).not.toMatchObject({ error: { reason: "home-waiting" } });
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
  await app.inject({ method: "POST", url: "/v1/rpc/ui.theme.set", payload: {} });
  expect(during).toBe(1);
  expect(sealedHome.running()).toBe(0);
});
