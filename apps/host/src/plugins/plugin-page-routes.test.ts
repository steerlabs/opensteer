import Fastify from "fastify";
import { Readable, Writable } from "node:stream";
import { appFrameContentSecurityPolicy } from "@opensteer/shared/appFrame";
import { expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import { registerPluginPageRoutes, type PluginPages } from "./plugin-page-gateway.js";
import type { PluginTunnel } from "./plugin-tunnel.js";

const appId = "app_11111111-1111-4111-8111-111111111111";
const tunnels = {} as PluginTunnel;
// What the capability token resolves to: the viewer and the activation of the page they see.
const view = {
  user: createId("user"),
  page: { name: "App", source: "server", state: "running", version: 1, generation: 1 },
} as const;
it("serves only capability-addressed HTML, with the same opaque-origin sandbox on success and failure", async () => {
  const logs: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      logs.push(String(chunk));
      done();
    },
  });
  const server = Fastify({ logger: { level: "info", stream } });
  const content = vi.fn(async () => "<!doctype html><html>Chart</html>");
  const serve = vi.fn(async () => ({
    status: 200,
    headers: {},
    body: Readable.from([await content()]),
  }));
  const authorizeView = vi.fn(async () => view);
  registerPluginPageRoutes(server, tunnels, {
    authorizeView,
    respond: serve,
  } as unknown as PluginPages);
  try {
    const response = await server.inject({
      method: "GET",
      url: `/v1/plugin-pages/${appId}/dark/${"a".repeat(43)}/`,
    });
    expect(response.statusCode).toBe(200);
    expect(authorizeView).toHaveBeenCalledWith(appId, "a".repeat(43));
    expect(serve).toHaveBeenCalledWith(
      view.user,
      view.page,
      expect.objectContaining({ pluginId: appId, theme: "dark", path: "/" }),
    );
    expect(response.headers["content-security-policy"]).toContain(
      "sandbox allow-scripts allow-popups",
    );
    expect(response.headers["content-security-policy"]).not.toContain("allow-same-origin");
    expect(response.headers["content-security-policy"]).toContain("connect-src 'self'");
    expect(response.headers["content-security-policy"]).toContain(
      "script-src 'self' 'unsafe-inline' https:",
    );
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    content.mockClear();
    expect(
      (
        await server.inject({
          method: "GET",
          url: `/v1/plugin-pages/${appId}/content`,
          headers: { cookie: "opensteer=ambient-session" },
        })
      ).statusCode,
    ).toBeGreaterThanOrEqual(400);
    expect(content).not.toHaveBeenCalled();
    expect(logs.join("\n")).not.toContain("a".repeat(43));
  } finally {
    await server.close();
  }
});

it("authorizes CORS preflight without starting a server and supports opaque-origin JSON requests", async () => {
  const server = Fastify();
  const authorizeView = vi.fn(async () => view);
  const response = vi.fn(async () => ({
    status: 201,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
    body: (await import("node:stream")).Readable.from(['{"ok":true}']),
  }));
  registerPluginPageRoutes(server, tunnels, {
    authorizeView,
    respond: response,
  } as unknown as PluginPages);
  const url = `/v1/plugin-pages/${appId}/dark/${"a".repeat(43)}/api/`;
  try {
    const preflight = await server.inject({
      method: "OPTIONS",
      url,
      headers: {
        origin: "null",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe("*");
    expect(preflight.headers["access-control-allow-headers"]).toBe("content-type");
    expect(response).not.toHaveBeenCalled();
    const custom = await server.inject({
      method: "OPTIONS",
      url,
      headers: { origin: "null", "access-control-request-method": "PROPFIND" },
    });
    expect(custom.headers["access-control-allow-methods"]).toBe("PROPFIND");

    const post = await server.inject({
      method: "POST",
      url,
      headers: { origin: "null", "content-type": "application/json" },
      payload: '{"value":42}',
    });
    expect(post.statusCode).toBe(201);
    expect(post.json()).toEqual({ ok: true });
    expect(response).toHaveBeenCalledWith(
      view.user,
      view.page,
      expect.objectContaining({ method: "POST", path: "/api/", body: expect.anything() }),
    );
  } finally {
    await server.close();
  }
});

it.each([
  "localhost:1234",
  "example.test",
  "[::1]:1234",
  "localhost; connect-src *",
  "localhost,evil",
  "evil@localhost",
  "localhost/path",
  "localhost *",
  "",
])("owns the final CSP and safely handles Host %j", async (host) => {
  const server = Fastify();
  if (!host)
    server.addHook("onRequest", async (request) => {
      delete request.headers.host;
    });
  registerPluginPageRoutes(server, tunnels, {
    authorizeView: async () => view,
    respond: async () => ({
      status: 200,
      headers: { "Content-Security-Policy": appFrameContentSecurityPolicy },
      body: Readable.from(["app"]),
    }),
  } as unknown as PluginPages);
  try {
    const response = await server.inject({
      url: `/v1/plugin-pages/${appId}/dark/${"a".repeat(43)}/`,
      headers: { host, "x-forwarded-proto": "https" },
    });
    expect(response.statusCode).toBe(200);
    // Framed only by the Home's own web app (M3).
    expect(response.headers["content-security-policy"]).toBe(
      `${
        ["localhost:1234", "example.test", "[::1]:1234"].includes(host)
          ? appFrameContentSecurityPolicy.replace(
              "connect-src 'self'",
              `connect-src 'self' http://${host}`,
            )
          : appFrameContentSecurityPolicy
      }; frame-ancestors 'self'`,
    );
  } finally {
    await server.close();
  }
});
