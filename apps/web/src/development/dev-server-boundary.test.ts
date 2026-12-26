import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  localHostProxyRoutes,
  localWebBindAddress,
  redirectUnclaimedLocalHost,
  rejectSupervisorOnlyRoutes,
} from "./dev-server-boundary.js";

describe("development Web boundary", () => {
  it("binds the browser-visible server to IPv4 loopback", () => {
    expect(localWebBindAddress).toBe("127.0.0.1");
  });

  it("proxies the local runtime routes", () => {
    expect(localHostProxyRoutes).toMatchObject({
      "/internal/v1/browser-cdp": { ws: true },
      "/internal/v1/computer-use/display": { ws: true },
      "/internal/v1/computer-plugin-packages": {},
      "/internal/v1/plugin-cache": {},
      "/internal/v1/mcp": {},
      "/internal/v1/runners": { ws: true },
      "/internal/v1/trigger-cdp": { ws: true },
    });
    expect(localHostProxyRoutes["/v1"]).toMatchObject({ ws: true });
    expect(localHostProxyRoutes).not.toHaveProperty("/internal/v1/egress");
    expect(localHostProxyRoutes).not.toHaveProperty("/internal/v1/mount-grants/exchange");
    expect(localHostProxyRoutes).not.toHaveProperty("/internal/v1/channel-runtime");
    expect(localHostProxyRoutes).not.toHaveProperty("/internal/v1/devices/connect");
  });

  it("serves Host discovery from the canonical origin a native client is given", () => {
    expect(localHostProxyRoutes).toMatchObject({ "/.well-known/opensteer": {} });
  });

  it("routes MCP OAuth and discovery to the same Host as the MCP resource", () => {
    for (const path of [
      "/oauth/mcp",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-authorization-server",
    ]) {
      expect(localHostProxyRoutes).toHaveProperty(
        path,
        expect.objectContaining({ target: localHostProxyRoutes["/internal/v1/mcp"].target }),
      );
    }
    const mcpPattern = new RegExp("^/mcp(?:[/?]|$)");
    expect(localHostProxyRoutes).toHaveProperty(
      "^/mcp(?:[/?]|$)",
      expect.objectContaining({ target: localHostProxyRoutes["/internal/v1/mcp"].target }),
    );
    expect(mcpPattern.test("/mcp")).toBe(true);
    expect(mcpPattern.test("/mcp/")).toBe(true);
    expect(mcpPattern.test("/mcp?session=1")).toBe(true);
    expect(mcpPattern.test("/mcp-authorization?request=abc")).toBe(false);
  });

  it("does not publish the supervisor-only bootstrap document", () => {
    const request = { url: "/v1/local-bootstrap?ignored=true" } as IncomingMessage;
    const response = new TestResponse();
    const next = vi.fn();

    rejectSupervisorOnlyRoutes(request, response as unknown as ServerResponse, next);

    expect(next).not.toHaveBeenCalled();
    expect(response.statusCode).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(JSON.parse(response.body)).toMatchObject({ error: { code: "not_found" } });
  });

  it("redirects an ordinary local navigation to first-owner setup without exposing bootstrap JSON", async () => {
    const request = {
      headers: { accept: "text/html,application/xhtml+xml" },
      method: "GET",
      url: "/",
    } as IncomingMessage;
    const response = new TestResponse();
    const next = vi.fn();
    const setupUrl = `http://localhost:43100/setup#token=${"a".repeat(48)}`;
    const fetchImplementation = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            runnerEnrollmentToken: "r".repeat(48),
            setupUrl,
          }),
          { headers: { "content-type": "application/json" } },
        ),
    );

    await redirectUnclaimedLocalHost(request, response as unknown as ServerResponse, next, {
      fetchImplementation,
    });

    expect(next).not.toHaveBeenCalled();
    expect(response.statusCode).toBe(302);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("location")).toBe(setupUrl);
    expect(response.body).toBe("");
    expect(fetchImplementation).toHaveBeenCalledOnce();
  });

  it("leaves claimed, preview, and non-navigation requests on their ordinary routes", async () => {
    const claimedFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            runnerEnrollmentToken: "r".repeat(48),
            setupUrl: null,
          }),
        ),
    );
    const claimedNext = vi.fn();
    await redirectUnclaimedLocalHost(
      {
        headers: { accept: "text/html" },
        method: "GET",
        url: "/",
      } as IncomingMessage,
      new TestResponse() as unknown as ServerResponse,
      claimedNext,
      { fetchImplementation: claimedFetch },
    );
    expect(claimedNext).toHaveBeenCalledOnce();

    for (const request of [
      { headers: { accept: "text/html" }, method: "GET", url: "/?desktop-preview=first-run" },
      { headers: { accept: "application/json" }, method: "GET", url: "/" },
      { headers: { accept: "text/html" }, method: "GET", url: "/invite/example" },
    ]) {
      const next = vi.fn();
      await redirectUnclaimedLocalHost(
        request as IncomingMessage,
        new TestResponse() as unknown as ServerResponse,
        next,
        { fetchImplementation: vi.fn() },
      );
      expect(next).toHaveBeenCalledOnce();
    }
  });

  it("fails closed to the app when the Host returns a foreign or malformed setup target", async () => {
    for (const setupUrl of [
      `https://attacker.example/setup#token=${"a".repeat(48)}`,
      `http://localhost:43100/wrong#token=${"a".repeat(48)}`,
      `http://localhost:43100/setup#token=${"a".repeat(48)}&next=foreign`,
      "not-a-url",
    ]) {
      const next = vi.fn();
      await redirectUnclaimedLocalHost(
        {
          headers: { accept: "text/html" },
          method: "GET",
          url: "/",
        } as IncomingMessage,
        new TestResponse() as unknown as ServerResponse,
        next,
        {
          fetchImplementation: async () =>
            new Response(
              JSON.stringify({
                runnerEnrollmentToken: null,
                setupUrl,
              }),
            ),
        },
      );
      expect(next).toHaveBeenCalledOnce();
    }
  });

  it("leaves ordinary API traffic to the configured proxy", () => {
    const next = vi.fn();
    rejectSupervisorOnlyRoutes(
      { url: "/v1/bootstrap" } as IncomingMessage,
      new TestResponse() as unknown as ServerResponse,
      next,
    );
    expect(next).toHaveBeenCalledOnce();
  });
});

class TestResponse extends EventEmitter {
  body = "";
  headers = new Map<string, string>();
  statusCode = 200;

  end(value?: string): this {
    this.body = value ?? "";
    return this;
  }

  setHeader(name: string, value: string): this {
    this.headers.set(name.toLowerCase(), value);
    return this;
  }
}

it("proxies App and plugin page requests to the Host while keeping the main Vite shell", async () => {
  const { once } = await import("node:events");
  const { createServer, get } = await import("node:http");
  const { createServer: createViteServer } = await import("vite");
  const { closeHttpServerNow } = await import("@opensteer/shared/httpServer");
  const { withTimeout } = await import("@opensteer/shared/withTimeout");
  const upstream = createServer((request, response) => {
    if (request.method === "OPTIONS") {
      response.writeHead(204, { "access-control-allow-origin": "*" });
      response.end();
    } else {
      response.setHeader("content-type", "text/plain");
      response.end(`${request.headers.host} ${request.url}`);
    }
  });
  let vite: Awaited<ReturnType<typeof createViteServer>> | undefined;
  try {
    const listening = once(upstream, "listening", { signal: AbortSignal.timeout(3_000) });
    upstream.listen(0, "127.0.0.1");
    await listening;
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Missing upstream listener");
    vite = await createViteServer({
      root: fileURLToPath(new URL("../../", import.meta.url)),
      configFile: fileURLToPath(new URL("../../vite.config.ts", import.meta.url)),
      server: {
        host: "127.0.0.1",
        port: 0,
        strictPort: false,
        proxy: {
          "/v1": { target: `http://127.0.0.1:${address.port}` },
          "/": { target: `http://127.0.0.1:${address.port}` },
        },
      },
    });
    await withTimeout(vite.listen(), 3_000, {
      timeoutError: () => new Error("Development viewer did not start"),
    });
    const viewer = vite.httpServer?.address();
    if (!viewer || typeof viewer === "string") throw new Error("Missing viewer listener");
    const response = await fetch(
      `http://127.0.0.1:${viewer.port}/v1/plugin-pages/test/dark/token/api/items`,
      {
        method: "OPTIONS",
        headers: {
          origin: "null",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type",
        },
        signal: AbortSignal.timeout(3_000),
      },
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    const shell = await fetch(`http://127.0.0.1:${viewer.port}/`, {
      headers: { accept: "text/html" },
      signal: AbortSignal.timeout(3_000),
    });
    expect(shell.headers.get("content-type")).toContain("text/html");
    for (const path of ["/?opensteer-ticket=example", "/assets/proof.js", "/api/items"]) {
      const host = `${"a".repeat(26)}.localhost:${viewer.port}`;
      const page = await new Promise<string>((resolve, reject) => {
        const request = get(
          `http://127.0.0.1:${viewer.port}${path}`,
          {
            headers: { host, accept: "text/html" },
            signal: AbortSignal.timeout(3_000),
          },
          (response) => {
            response.setEncoding("utf8");
            let body = "";
            response.on("data", (chunk: string) => (body += chunk));
            response.on("error", reject);
            response.on("end", () =>
              response.statusCode === 200
                ? resolve(body)
                : reject(new Error(`App origin returned ${response.statusCode}`)),
            );
          },
        );
        request.on("error", reject);
      });
      expect(page).toBe(`${host} ${path}`);
    }
  } finally {
    if (vite)
      await withTimeout(vite.close(), 3_000, {
        timeoutError: () => new Error("Development viewer did not stop"),
      });
    await closeHttpServerNow(upstream);
  }
});
