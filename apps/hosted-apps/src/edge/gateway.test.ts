import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { duplexPair } from "node:stream";
import { HostedAppIdSchema, HostedAppKeySchema } from "@opensteer/control-plane-protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { HostedAppsEdgeGateway } from "./gateway.js";

const domain = "opensteerapp.com";
const appKey = HostedAppKeySchema.parse("a".repeat(24));
const host = `${appKey}.${domain}`;
const sibling = `https://${"b".repeat(24)}.${domain}`;
const accessId = randomUUID();
const mac = "s".repeat(43);
const cookieValue = `${accessId}.${mac}`;

describe("hosted-app WebSocket upgrades", () => {
  const upstream = createServer();
  let upstreamUrl: string;

  beforeAll(async () => {
    upstream.on("upgrade", (_request, socket) => {
      socket.end(
        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
      );
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Expected an upstream port");
    upstreamUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await upstream[Symbol.asyncDispose]();
  });

  async function upgrade(headers: Record<string, string>, secureCookies = true) {
    const resolveEdgeAdmission = vi.fn(async () => ({
      kind: "admitted-server" as const,
      hostedAppId: HostedAppIdSchema.parse(`had_${randomUUID()}`),
      appKey,
      accessId,
      cookieValue,
      expiresAt: null,
      machineId: "test-machine",
      edgeSecret: "test-edge",
      upstreamUrl,
    }));
    const gateway = new HostedAppsEdgeGateway({
      hostedAppsDomain: domain,
      secureCookies,
      storage: { open: async () => null },
      store: { resolveEdgeAdmission, recordVisitsBatch: async () => {} },
    });
    const request = new IncomingMessage(new Socket());
    request.method = "GET";
    request.url = "/socket";
    const cookieName = secureCookies ? "__Host-opensteer-app-share" : "opensteer-app-share";
    request.headers = {
      host,
      connection: "Upgrade",
      upgrade: "websocket",
      cookie: `${cookieName}=${cookieValue}`,
      ...headers,
    };
    const [client, edge] = duplexPair();
    try {
      const response = once(client, "data");
      await gateway.handleUpgrade(request, edge, Buffer.alloc(0));
      const [data] = await response;
      return { status: String(data).split("\r\n", 1)[0], resolveEdgeAdmission };
    } finally {
      gateway.close();
      request.socket.destroy();
      client.destroy();
      edge.destroy();
    }
  }

  it.each([
    [true, { origin: `https://${host}`, "sec-fetch-site": "same-origin" }],
    [true, { origin: `https://${host.toUpperCase()}:443` }],
    [true, { host: `${host}:443`, origin: `https://${host}` }],
    [false, { host: `${host}:4310`, origin: `http://${host}:4310` }],
    [true, {}],
  ] as const)(
    "proxies an admitted client with secureCookies=%s and headers %j",
    async (secure, headers) => {
      const result = await upgrade(headers, secure);
      expect(result.status).toBe("HTTP/1.1 101 Switching Protocols");
      expect(result.resolveEdgeAdmission).toHaveBeenCalledWith(appKey, accessId, mac, "cookie");
    },
  );

  it.each([
    { origin: sibling, "sec-fetch-site": "same-site" },
    { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    { origin: sibling },
    { origin: "https://evil.example", "sec-fetch-site": "same-origin" },
    { origin: `https://${host}`, "sec-fetch-site": "same-site" },
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "none" },
    { origin: `http://${host}` },
    { origin: `https://${host}:444` },
    { origin: `https://${host}`, host: `${host}:8443` },
    { origin: "null" },
    { origin: "" },
    { origin: "invalid origin" },
    { origin: `https://user@${host}` },
    { origin: `https://${host}/path` },
    { origin: `https://${host}?query` },
    { origin: `https://${host}#fragment` },
    { origin: `https://${host}, https://${host}` },
  ])("refuses %j before looking up a valid share cookie", async (headers) => {
    const result = await upgrade(headers);
    expect(result.status).toBe("HTTP/1.1 403 Forbidden");
    expect(result.resolveEdgeAdmission).not.toHaveBeenCalled();
  });
});
