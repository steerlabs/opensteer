import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { createId, OpensteerError } from "@opensteer/core";
import { apiVersionHeaders } from "@opensteer/deployment-authority";
import { afterEach, expect, it, vi } from "vitest";
import type { HostAuthenticator } from "../identity/auth.js";
import { signHostDiscovery } from "../identity/host-keys.js";
import { createHostServer } from "../server.js";
import { hostServerTestDependencies } from "./host-server-test-harness.js";
import { hostInternalRoutePaths } from "./internal-routes.js";

let close: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await close?.();
  close = undefined;
});

/** A Host that signs nobody in. */
const startHost = async (signIn: () => Promise<void> = async () => undefined) => {
  const authenticate = async () => {
    await signIn();
    throw new OpensteerError({ code: "unauthorized", message: "Authentication required" });
  };
  const app = await createHostServer(
    hostServerTestDependencies({
      discovery: signHostDiscovery(generateKeyPairSync("ed25519"), {
        canonicalOrigin: "http://opensteer.example",
        deploymentId: createId("deployment"),
        hostInstanceId: createId("hostInstance"),
        hostKey: { algorithm: "Ed25519" },
        deploymentShape: { kind: "personal" },
      }),
      authenticator: {
        authenticateSession: authenticate,
        authenticateSessionContext: authenticate,
      } as unknown as HostAuthenticator,
    }),
  );
  close = () => app.close();
  return { app, origin: await app.listen({ host: "127.0.0.1", port: 0 }) };
};

it("answers a HEAD on a WebSocket route without taking it for a socket", async () => {
  const { origin } = await startHost();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const before = vi.getTimerCount();
  const answer = await fetch(new URL(hostInternalRoutePaths.runners, origin), {
    method: "HEAD",
    headers: apiVersionHeaders(),
  });
  expect(answer.status).toBe(404);
  // The liveness of a socket that never was threw at its first ping.
  expect(vi.getTimerCount()).toBe(before);
});

it("goes on after a client resets its connection while its upgrade is checked", async () => {
  const gone = Promise.withResolvers<void>();
  const { app, origin } = await startHost(() => gone.promise);
  const taken = once(app.server, "upgrade") as Promise<[unknown, Duplex]>;
  const { host, hostname, port } = new URL(origin);
  const client = connect({ host: hostname, port: Number(port) });
  client.on("error", () => undefined);
  const headers = {
    host,
    ...apiVersionHeaders(),
    connection: "Upgrade",
    upgrade: "websocket",
    "sec-websocket-version": "13",
    "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
  };
  client.write(
    `GET /v1/realtime HTTP/1.1\r\n${Object.entries(headers)
      .map(([name, value]) => `${name}: ${value}\r\n`)
      .join("")}\r\n`,
  );
  const [, socket] = await taken;
  const ended = new Promise((resolve) => socket.once("close", resolve));
  client.resetAndDestroy();
  await ended;
  gone.resolve();
  expect((await fetch(new URL("/healthz", origin))).status).toBe(200);
});
