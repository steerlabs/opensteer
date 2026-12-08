import { generateKeyPairSync, randomBytes } from "node:crypto";
import { connect, type AddressInfo } from "node:net";
import { createId, opensteerMovedReason } from "@opensteer/core";
import { agentConnectionMcpPath, sessionExchangePath } from "@opensteer/protocol";
import { afterEach, expect, it } from "vitest";
import { signHostDiscovery } from "../identity/host-keys.js";
import { createHostServer } from "../server.js";
import { hostServerTestDependencies } from "./host-server-test-harness.js";
import { hostInternalRoutePaths } from "./internal-routes.js";

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

it("a Host Opensteer moved away from refuses everything but saying so, in one place", async () => {
  let superseded = false;
  const discovery = signHostDiscovery(generateKeyPairSync("ed25519"), {
    canonicalOrigin: "http://opensteer.example",
    deploymentId: createId("deployment"),
    hostInstanceId: createId("hostInstance"),
    hostKey: { algorithm: "Ed25519" },
    deploymentShape: { kind: "personal" },
  });
  const app = await createHostServer(
    hostServerTestDependencies({ discovery, superseded: () => superseded }),
  );
  closers.push(() => app.close());

  // Before the move the gate stands aside.
  expect((await app.inject({ method: "GET", url: "/healthz" })).json()).toEqual({ ok: true });

  superseded = true;
  expect((await app.inject({ method: "GET", url: "/healthz" })).json()).toEqual({
    ok: true,
    superseded: true,
  });
  // So does the Host's signed discovery: the Mac app still learns whose Host this was.
  expect((await app.inject({ method: "GET", url: "/.well-known/opensteer" })).statusCode).not.toBe(
    409,
  );
  for (const [method, url] of [
    ["POST", agentConnectionMcpPath],
    ["GET", "/.well-known/oauth-authorization-server/oauth/mcp"],
    ["POST", sessionExchangePath],
    ["GET", "/v1/auth/session"],
    ["GET", "/v1/threads"],
  ] as const) {
    const refused = await app.inject({ method, url });
    expect(refused.statusCode, url).toBe(409);
    expect(refused.json(), url).toMatchObject({
      error: { code: "conflict", reason: opensteerMovedReason },
    });
  }

  // An app's RPC reads the refusal in its own envelope, so it can go and find Opensteer.
  const rpc = await app.inject({ method: "POST", url: "/v1/rpc/auth.config", payload: {} });
  expect(rpc.json()).toMatchObject({
    ok: false,
    error: { code: "conflict", reason: opensteerMovedReason },
  });

  // A Runner's socket is refused before it is upgraded.
  const runner = await app.inject({
    method: "GET",
    url: hostInternalRoutePaths.runners,
    headers: { connection: "upgrade", upgrade: "websocket", "sec-websocket-version": "13" },
  });
  expect(runner.statusCode).toBe(409);
});

it("a Host Opensteer moved away from refuses every WebSocket upgrade, also those beside Fastify", async () => {
  let superseded = false;
  const discovery = signHostDiscovery(generateKeyPairSync("ed25519"), {
    canonicalOrigin: "http://opensteer.example",
    deploymentId: createId("deployment"),
    hostInstanceId: createId("hostInstance"),
    hostKey: { algorithm: "Ed25519" },
    deploymentShape: { kind: "personal" },
  });
  const app = await createHostServer(
    hostServerTestDependencies({ discovery, superseded: () => superseded }),
  );
  closers.push(() => app.close());
  await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const upgrade = (path: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1", () =>
        socket.write(
          `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
            `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n\r\n`,
        ),
      );
      let answer = "";
      socket.on("data", (chunk) => {
        answer += chunk.toString();
        if (answer.includes("\r\n\r\n")) {
          socket.destroy();
          resolve(answer.split("\r\n", 1)[0]!);
        }
      });
      socket.on("error", reject);
      socket.on("close", () => resolve(answer.split("\r\n", 1)[0] ?? ""));
    });

  // The media viewer answers its own upgrade on the Node server: before the move, its own refusal.
  expect(await upgrade("/v1/media")).not.toContain("409");
  superseded = true;
  for (const path of ["/v1/media", "/v1/realtime", hostInternalRoutePaths.mediaUplink])
    expect(await upgrade(path), path).toBe("HTTP/1.1 409 Conflict");
});
