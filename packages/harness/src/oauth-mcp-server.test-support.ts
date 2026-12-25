import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface OauthMcpServer {
  /** The MCP endpoint, which answers 401 until someone signs in. */
  readonly url: string;
  /** Signs in as a browser would: follows the authorization to the engine's own callback. */
  approve(authorizationUrl: string): Promise<{ readonly callbackUrl: string }>;
  /** What the engine's callback page answered, for a browser that can reach it. */
  visit(callbackUrl: string): Promise<number>;
  /** Every tool-listing request that carried a token this server gave out. */
  signedInRequests(): number;
  close(): Promise<void>;
}

/**
 * A stand-in for a service's MCP server that needs a sign-in: OAuth with dynamic registration, as
 * the engines do it, on loopback. Nothing leaves the computer and no account is involved.
 */
export async function startOauthMcpServer(): Promise<OauthMcpServer> {
  const tokens = new Set<string>();
  const codes = new Set<string>();
  let signedIn = 0;
  const server = createServer((request, response) => {
    void answer(request, response).catch(() => response.destroy());
  });
  const json = (response: ServerResponse, status: number, body: unknown, headers = {}) => {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(JSON.stringify(body));
  };
  const text = async (request: IncomingMessage) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    return body;
  };
  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const url = new URL(request.url ?? "/", origin);
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
      return json(response, 200, {
        authorization_servers: [origin],
        resource: `${origin}/mcp`,
      });
    if (
      url.pathname.startsWith("/.well-known/oauth-authorization-server") ||
      url.pathname.startsWith("/.well-known/openid-configuration")
    )
      return json(response, 200, {
        // Only a browser opens it, and `approve` stands in for that.
        authorization_endpoint: "https://sign-in.service.test/authorize",
        authorization_response_iss_parameter_supported: true,
        code_challenge_methods_supported: ["S256"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        issuer: origin,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ["code"],
        token_endpoint: `${origin}/token`,
        token_endpoint_auth_methods_supported: ["none"],
      });
    if (url.pathname === "/register") {
      const registration = JSON.parse(await text(request)) as Record<string, unknown>;
      return json(response, 201, { ...registration, client_id: randomUUID() });
    }
    if (url.pathname === "/token") {
      const form = new URLSearchParams(await text(request));
      if (form.get("grant_type") === "authorization_code" && !codes.delete(form.get("code") ?? ""))
        return json(response, 400, { error: "invalid_grant" });
      const token = randomUUID();
      tokens.add(token);
      return json(response, 200, {
        access_token: token,
        expires_in: 3_600,
        refresh_token: randomUUID(),
        token_type: "Bearer",
      });
    }
    if (url.pathname !== "/mcp") return json(response, 404, {});
    if (!tokens.has((request.headers.authorization ?? "").replace(/^Bearer /u, "")))
      return json(
        response,
        401,
        { error: "invalid_token" },
        {
          "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
        },
      );
    if (request.method !== "POST") return json(response, 405, {});
    const message = JSON.parse(await text(request)) as {
      id?: number | string;
      method: string;
      params?: { protocolVersion?: string };
    };
    if (message.id === undefined) return response.writeHead(202).end();
    if (message.method === "tools/list") signedIn += 1;
    const result =
      message.method === "initialize"
        ? {
            capabilities: { tools: {} },
            protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
            serverInfo: { name: "signed-in-service", version: "1.0.0" },
          }
        : message.method === "tools/list"
          ? { tools: [{ inputSchema: { type: "object" }, name: "whoami" }] }
          : {};
    return json(response, 200, { id: message.id, jsonrpc: "2.0", result });
  };
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    approve: async (authorizationUrl) => {
      const asked = new URL(authorizationUrl).searchParams;
      const callback = new URL(asked.get("redirect_uri")!);
      const code = randomUUID();
      codes.add(code);
      callback.searchParams.set("code", code);
      const state = asked.get("state");
      if (state !== null) callback.searchParams.set("state", state);
      callback.searchParams.set(
        "iss",
        `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      );
      return { callbackUrl: callback.toString() };
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
    signedInRequests: () => signedIn,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    visit: async (callbackUrl) => (await fetch(callbackUrl)).status,
  };
}
