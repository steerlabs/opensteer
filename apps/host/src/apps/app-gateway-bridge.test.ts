import Fastify from "fastify";
import { once } from "node:events";
import { connect } from "node:net";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { createId, OpensteerError, type AppId, type UserId } from "@opensteer/core";
import { appOriginKey, appOriginShareParameter } from "@opensteer/shared/appFrame";
import {
  appBridgeRequestHeader,
  appBridgeRpcMaxBytes,
  appBridgeTokenHeader,
} from "@opensteer/shared/appSdk";
import { closeHttpServerNow } from "@opensteer/shared/httpServer";
import { AppGateway } from "./app-gateway.js";
import { appShareLinks } from "./app-share.js";
import { testHostApiContext } from "../server/test-host-api-context.js";

const appId = "app_11111111-1111-4111-8111-111111111111" as AppId;
const key = appOriginKey(appId);
const authority = `${key}.localhost:1234`;
const origin = `http://${authority}`;
const signingKey = Buffer.alloc(32, 9);
const session = testHostApiContext(createId("user")).session!;

function cookieOf(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return String(first ?? "").split(";", 1)[0]!;
}

async function createBridgeGatewayFixture(options: { readonly networked?: boolean } = {}) {
  const upstreamCalls: string[] = [];
  const mintedTokens: string[] = [];
  const bridgeInfo = vi.fn(
    async (userId: UserId, id: AppId, theme: "light" | "dark", calledVersion?: number) => ({
      available: true as const,
      appId: id,
      name: "Room",
      version: 1,
      latestVersion: 1,
      access: "read" as const,
      approvedVersion: 1,
      stale: false,
      theme,
      userId,
      ...(calledVersion !== undefined ? { calledVersion } : {}),
    }),
  );
  const bridgeRpc = vi.fn(
    async (_u: UserId, _a: AppId, body: unknown, opts?: { readonly calledVersion?: number }) => {
      const req = body as { method?: string };
      if (req.method === "forbidden.call") {
        throw new OpensteerError({
          code: "forbidden",
          reason: "app-api-not-granted",
          message: "API access is off.",
        });
      }
      return { echoed: body, calledVersion: opts?.calledVersion };
    },
  );
  const bridgeOpenEvents = vi.fn(async (input) => {
    input.write(": connected\n\n");
    input.write('event: changed\ndata: {"kinds":["tasks"]}\n\n');
    input.end();
  });

  const suffix = options.networked ? "cc-1234.apps.example.net" : undefined;
  const canonicalOrigin = options.networked
    ? "https://cc-1234.home.example.net"
    : "http://localhost:1234";
  const hostHeader = suffix ? `${key}.${suffix}` : authority;
  const expectedOrigin = suffix ? `https://${key}.${suffix}` : origin;
  const accessId = crypto.randomUUID();
  const shareUrl = suffix ? appShareLinks(signingKey, suffix).link(appId, accessId) : null;
  const shareToken = shareUrl ? new URL(shareUrl).searchParams.get(appOriginShareParameter) : null;

  const gateway = new AppGateway({
    apps: {
      get: vi.fn(async () => ({}) as never),
      onRevoked: () => () => undefined,
      connect: vi.fn(async () => {
        throw new Error("Should never reach upstream connect");
      }),
      response: vi.fn(async (input) => {
        upstreamCalls.push(input.path);
        const token = input.mintBridgeToken?.(1);
        if (token) mintedTokens.push(token);
        return {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: Readable.from([`<!doctype html><h1>ok</h1>`]),
        };
      }),
    },
    ...(suffix
      ? {
          visitors: {
            admitVisitor: vi.fn(async () => ({
              ownerId: session.user.id,
              version: { version: 1, sha256: "a".repeat(64), sizeBytes: 10 },
            })),
            visitorResponse: vi.fn(async () => ({
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
              body: Readable.from(["<!doctype html><h1>shared</h1>"]),
            })),
          },
        }
      : {}),
    bridge: {
      info: bridgeInfo as never,
      rpc: bridgeRpc,
      openEvents: bridgeOpenEvents,
    },
    identity: { isSessionCurrent: vi.fn(async () => true) },
    signingKey,
    canonicalOrigin,
    deploymentId: createId("deployment"),
    realOrigins: true,
    ...(suffix ? { appHostSuffix: suffix } : {}),
  });

  const app = Fastify();
  gateway.installHttp(app);
  gateway.installUpgrades(app);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const addr = app.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const entry = gateway.entryUrl(appId, session, "dark", {
    host: suffix ? "cc-1234.home.example.net" : "localhost:1234",
  })!;
  const entryUrl = new URL(entry);
  const entryRes = await app.inject({
    method: "GET",
    url: entryUrl.pathname + entryUrl.search,
    headers: { host: hostHeader },
  });
  const ownerCookie = cookieOf(entryRes);
  let bridgeToken = mintedTokens[0];
  if (!bridgeToken) {
    await app.inject({
      method: "GET",
      url: "/",
      headers: {
        host: hostHeader,
        cookie: ownerCookie,
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    });
    bridgeToken = mintedTokens[0]!;
  }
  upstreamCalls.length = 0;
  mintedTokens.length = 0;

  return {
    app,
    port,
    hostHeader,
    expectedOrigin,
    ownerCookie,
    bridgeToken,
    mintedTokens,
    shareToken,
    upstreamCalls,
    bridgeInfo,
    bridgeRpc,
    bridgeOpenEvents,
    close: async () => {
      await closeHttpServerNow(app.server);
      await app.close();
    },
  };
}

describe("AppGateway bridge & Service Worker security", () => {
  it("blocks Service-Worker script requests with 403 on every app route", async () => {
    const f = await createBridgeGatewayFixture();
    try {
      const res = await f.app.inject({
        method: "GET",
        url: "/sw.js",
        headers: {
          host: f.hostHeader,
          cookie: f.ownerCookie,
          "service-worker": "script",
        },
      });
      expect(res.statusCode).toBe(403);
      expect(f.upstreamCalls).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it("serves SDK assets, enforces strict isolation/CSRF/size limits on /__opensteer/api/*, and never lets upstream shadow it", async () => {
    const f = await createBridgeGatewayFixture();
    try {
      const sdkJs = await f.app.inject({
        method: "GET",
        url: "/__opensteer/sdk.js",
        headers: { host: f.hostHeader, cookie: f.ownerCookie },
      });
      expect(sdkJs.statusCode).toBe(200);
      expect(sdkJs.headers["content-type"]).toContain("application/javascript");
      expect(sdkJs.body).toContain("window.opensteer");

      const sdkDts = await f.app.inject({
        method: "GET",
        url: "/__opensteer/sdk.d.ts",
        headers: { host: f.hostHeader, cookie: f.ownerCookie },
      });
      expect(sdkDts.statusCode).toBe(200);
      expect(sdkDts.body).toContain("interface OpensteerSdk");

      // Navigation / non-empty sec-fetch-dest refused on /__opensteer/api/info
      const navAttempt = await f.app.inject({
        method: "GET",
        url: "/__opensteer/api/info",
        headers: {
          host: f.hostHeader,
          cookie: f.ownerCookie,
          "sec-fetch-site": "same-origin",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
        },
      });
      expect(navAttempt.statusCode).toBe(403);

      // Valid info request succeeds
      const info = await f.app.inject({
        method: "GET",
        url: "/__opensteer/api/info",
        headers: {
          host: f.hostHeader,
          cookie: f.ownerCookie,
          "sec-fetch-site": "same-origin",
          "sec-fetch-dest": "empty",
        },
      });
      expect(info.statusCode).toBe(200);
      expect(info.json()).toMatchObject({ available: true, appId, access: "read" });

      // Missing CSRF header refused
      const noCsrf = await f.app.inject({
        method: "POST",
        url: "/__opensteer/api/rpc",
        headers: {
          host: f.hostHeader,
          cookie: f.ownerCookie,
          "sec-fetch-site": "same-origin",
          "sec-fetch-dest": "empty",
          "content-type": "application/json",
        },
        payload: JSON.stringify({ method: "tasks.list" }),
      });
      expect(noCsrf.statusCode).toBe(403);

      // Missing bridge version token refused on /__opensteer/api/rpc
      const noToken = await f.app.inject({
        method: "POST",
        url: "/__opensteer/api/rpc",
        headers: {
          host: f.hostHeader,
          cookie: f.ownerCookie,
          "sec-fetch-site": "same-origin",
          "sec-fetch-dest": "empty",
          "content-type": "application/json",
          [appBridgeRequestHeader]: "1",
        },
        payload: JSON.stringify({ method: "tasks.list" }),
      });
      expect(noToken.statusCode).toBe(403);
      expect(noToken.json()).toMatchObject({
        ok: false,
        error: { reason: "app-version-token-required" },
      });

      // JS fetch("/") (non-navigation) does NOT mint a bridge version token
      const fetchedDoc = await f.app.inject({
        method: "GET",
        url: "/",
        headers: {
          host: f.hostHeader,
          cookie: f.ownerCookie,
          "sec-fetch-site": "same-origin",
          "sec-fetch-mode": "same-origin",
          "sec-fetch-dest": "empty",
        },
      });
      expect(fetchedDoc.statusCode).toBe(200);
      expect(f.mintedTokens).toEqual([]);
      f.upstreamCalls.length = 0;

      // Oversized RPC (> 256 KiB) refused with 413
      const huge = await f.app.inject({
        method: "POST",
        url: "/__opensteer/api/rpc",
        headers: {
          host: f.hostHeader,
          cookie: f.ownerCookie,
          "sec-fetch-site": "same-origin",
          "sec-fetch-dest": "empty",
          "content-type": "application/json",
          [appBridgeRequestHeader]: "1",
          [appBridgeTokenHeader]: f.bridgeToken,
        },
        payload: "x".repeat(appBridgeRpcMaxBytes + 128),
      });
      expect(huge.statusCode).toBe(413);

      // Valid RPC succeeds and forwards calledVersion from the signed bridge token
      const okRpc = await f.app.inject({
        method: "POST",
        url: "/__opensteer/api/rpc",
        headers: {
          host: f.hostHeader,
          cookie: f.ownerCookie,
          "sec-fetch-site": "same-origin",
          "sec-fetch-dest": "empty",
          "content-type": "application/json",
          [appBridgeRequestHeader]: "1",
          [appBridgeTokenHeader]: f.bridgeToken,
        },
        payload: JSON.stringify({ method: "tasks.list", params: { limit: 10 } }),
      });
      expect(okRpc.statusCode).toBe(200);
      expect(okRpc.json()).toEqual({
        ok: true,
        result: { echoed: { method: "tasks.list", params: { limit: 10 } }, calledVersion: 1 },
      });

      // OpensteerError maps cleanly to HTTP status & structured JSON
      const forbiddenRpc = await f.app.inject({
        method: "POST",
        url: "/__opensteer/api/rpc",
        headers: {
          host: f.hostHeader,
          cookie: f.ownerCookie,
          "sec-fetch-site": "same-origin",
          "sec-fetch-dest": "empty",
          "content-type": "application/json",
          [appBridgeRequestHeader]: "1",
          [appBridgeTokenHeader]: f.bridgeToken,
        },
        payload: JSON.stringify({ method: "forbidden.call" }),
      });
      expect(forbiddenRpc.statusCode).toBe(403);
      expect(forbiddenRpc.json()).toMatchObject({
        ok: false,
        error: { code: "forbidden", reason: "app-api-not-granted" },
      });

      // Encoded /__opensteer path is intercepted and NEVER reaches upstream
      const encoded = await f.app.inject({
        method: "GET",
        url: "/%5f%5fopensteer/api/info",
        headers: { host: f.hostHeader, cookie: f.ownerCookie },
      });
      expect(encoded.statusCode).toBe(404);
      expect(f.upstreamCalls).toEqual([]);

      // SSE events without a valid token is refused
      const sseNoToken = await f.app.inject({
        method: "GET",
        url: "/__opensteer/api/events",
        headers: {
          host: f.hostHeader,
          cookie: f.ownerCookie,
          "sec-fetch-site": "same-origin",
          "sec-fetch-dest": "empty",
        },
      });
      expect(sseNoToken.statusCode).toBe(403);

      // SSE events endpoint with valid version token streams text/event-stream
      const sse = await f.app.inject({
        method: "GET",
        url: `/__opensteer/api/events?token=${encodeURIComponent(f.bridgeToken)}`,
        headers: {
          host: f.hostHeader,
          cookie: f.ownerCookie,
          "sec-fetch-site": "same-origin",
          "sec-fetch-dest": "empty",
        },
      });
      expect(sse.statusCode).toBe(200);
      expect(sse.headers["content-type"]).toContain("text/event-stream");
      expect(sse.body).toContain('event: changed\ndata: {"kinds":["tasks"]}');
      expect(f.bridgeOpenEvents).toHaveBeenCalledWith(
        expect.objectContaining({ calledVersion: 1 }),
      );

      // WebSocket upgrade to /__opensteer/* is refused with 403
      const tcp = connect({ host: "127.0.0.1", port: f.port });
      try {
        await once(tcp, "connect");
        const chunkPromise = once(tcp, "data");
        tcp.write(
          `GET /__opensteer/api/rpc HTTP/1.1\r\nHost: ${f.hostHeader}\r\nOrigin: ${f.expectedOrigin}\r\nCookie: ${f.ownerCookie}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
        const [chunk] = (await chunkPromise) as [Buffer];
        expect(chunk.toString("utf8")).toMatch(/^HTTP\/1\.1 403 /u);
      } finally {
        tcp.destroy();
      }
    } finally {
      await f.close();
    }
  });

  it("hides /__opensteer/* completely (404) from share-link visitors", async () => {
    const f = await createBridgeGatewayFixture({ networked: true });
    try {
      const shareEntry = await f.app.inject({
        method: "GET",
        url: `/?${appOriginShareParameter}=${f.shareToken}`,
        headers: { host: f.hostHeader },
      });
      expect(shareEntry.statusCode).toBe(303);
      const visitorCookie = cookieOf(shareEntry);

      for (const path of ["/__opensteer/sdk.js", "/__opensteer/api/info"]) {
        const res = await f.app.inject({
          method: "GET",
          url: path,
          headers: {
            host: f.hostHeader,
            cookie: visitorCookie,
            "sec-fetch-site": "same-origin",
            "sec-fetch-dest": "empty",
          },
        });
        expect(res.statusCode).toBe(404);
      }
      expect(f.bridgeInfo).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });
});
