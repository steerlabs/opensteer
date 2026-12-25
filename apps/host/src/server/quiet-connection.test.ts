import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createId } from "@opensteer/core";
import { expect, it } from "vitest";
import { signHostDiscovery } from "../identity/host-keys.js";
import { createHostServer } from "../server.js";
import { hostServerTestDependencies } from "./host-server-test-harness.js";

/** Seconds each proxy keeps a quiet connection to the server behind it, from its own documentation. */
const proxies = { cloudflared: 90, Caddy: 120, "Google's load balancer": 600 };

it("keeps a quiet connection open longer than any proxy in front of it does", async () => {
  const discovery = signHostDiscovery(generateKeyPairSync("ed25519"), {
    canonicalOrigin: "http://opensteer.example",
    deploymentId: createId("deployment"),
    deploymentShape: { kind: "personal" },
    hostInstanceId: createId("hostInstance"),
    hostKey: { algorithm: "Ed25519" },
  });
  const app = await createHostServer(hostServerTestDependencies({ discovery }));
  try {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/healthz`);
    await response.arrayBuffer();

    const announced = /timeout=(\d+)/u.exec(response.headers.get("keep-alive") ?? "")?.[1];
    expect(Number(announced)).toBeGreaterThan(Math.max(...Object.values(proxies)));
  } finally {
    await app.close();
  }
});
