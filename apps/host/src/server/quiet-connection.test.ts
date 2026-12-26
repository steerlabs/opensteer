import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createId } from "@opensteer/core";
import { expect, it } from "vitest";
import { signHostDiscovery } from "../identity/host-keys.js";
import { createHostServer } from "../server.js";
import { hostServerTestDependencies } from "./host-server-test-harness.js";

/** Seconds each proxy keeps a quiet connection to the server behind it, from its own documentation. */
const proxies = { cloudflared: 90, Caddy: 120, "Google's load balancer": 600 };

const discovery = signHostDiscovery(generateKeyPairSync("ed25519"), {
  canonicalOrigin: "http://opensteer.example",
  deploymentId: createId("deployment"),
  deploymentShape: { kind: "personal" },
  hostInstanceId: createId("hostInstance"),
  hostKey: { algorithm: "Ed25519" },
});

it("keeps a quiet connection open longer than any proxy in front of it does", async () => {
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

it("writes no line for a health check that went well", async () => {
  const lines: { msg?: string }[] = [];
  const app = await createHostServer(hostServerTestDependencies({ discovery }), {
    logger: { stream: { write: (line: string) => void lines.push(JSON.parse(line)) } },
  });
  try {
    const logged = async (url: string) => {
      lines.length = 0;
      const { statusCode } = await app.inject({ method: "GET", url });
      return { statusCode, messages: lines.map(({ msg }) => msg) };
    };
    expect(await logged("/healthz")).toEqual({ statusCode: 200, messages: [] });
    expect(await logged("/ready")).toEqual({ statusCode: 200, messages: [] });
    expect((await logged("/missing")).messages).toContain("request completed");
    // An address that carries a ticket leaves none, also when it leads nowhere.
    expect((await logged("/v1/plugin-pages/app/light/ticket")).messages).toEqual([]);
  } finally {
    await app.close();
  }
});
