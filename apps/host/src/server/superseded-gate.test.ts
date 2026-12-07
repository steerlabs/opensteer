import { generateKeyPairSync } from "node:crypto";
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
