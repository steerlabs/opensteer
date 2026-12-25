import { withoutCompany } from "@opensteer/database/test-support/company";
import { createId, OpensteerError } from "@opensteer/core";
import Fastify from "fastify";
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { AgentConnectionStore } from "@opensteer/database";
import {
  ConnectionOAuth,
  mcpLegacyResourceMetadataPath,
  mcpLegacyResourcePath,
  mcpResourceMetadataPath,
  mcpResourcePath,
  mcpServerMetadataPath,
} from "./connection-oauth.js";
import { registerConnectionRoutes } from "./connection-routes.js";

describe("public MCP discovery boundaries", () => {
  it("passes the resource-bound caller to the MCP request", async () => {
    const app = Fastify();
    const keys = generateKeyPairSync("ed25519");
    const oauth = new ConnectionOAuth({
      company: withoutCompany(),
      deploymentId: createId("deployment"),
      store: {} as AgentConnectionStore,
      signingKey: keys.privateKey,
      verificationKey: keys.publicKey,
      refreshKey: Buffer.alloc(32),
    });
    const connectionId = createId("agentConnection");
    const connection = {
      connectionId,
      userId: createId("user"),
      accessMode: "approval-required" as const,
      grant: { scope: "everything" } as const,
      grantRevision: 1,
      consentVersion: 1,
      expiresAt: Date.now() + 60_000,
      stopped: false,
    };
    const authenticate = vi
      .spyOn(oauth.authenticator, "authenticate")
      .mockResolvedValue(connection);
    registerConnectionRoutes(app, {
      oauth,
      canonicalOrigin: "https://server.example",
      loopbackOriginAliases: false,
    });
    app.post(
      "/internal/v1/mcp",
      async (request) =>
        (request.raw as typeof request.raw & { auth: { extra: { caller: unknown } } }).auth.extra
          .caller,
    );
    try {
      const token = `ost_mcp_${"a".repeat(43)}`;
      const response = await app.inject({
        method: "POST",
        url: "/internal/v1/mcp",
        headers: {
          host: "server.example",
          "x-forwarded-proto": "https",
          authorization: `Bearer ${token}`,
        },
        payload: {},
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        ...connection,
        kind: "connection",
        key: `connection:${connectionId}`,
        // Its row, with the consent it gave, as every authenticated connection carries (B5).
        agentConnection: {
          agentConnectionId: connectionId,
          grant: { scope: "everything" },
          grantRevision: 1,
          consentVersion: 1,
          accessMode: "approval-required",
          bridgeSenders: null,
        },
      });
      expect(authenticate).toHaveBeenCalledExactlyOnceWith(token, "remote");
    } finally {
      await app.close();
    }
  });
  it("leaves Run and program credentials on a private runtime origin to the MCP service", async () => {
    const app = Fastify();
    const keys = generateKeyPairSync("ed25519");
    const oauth = new ConnectionOAuth({
      company: withoutCompany(),
      deploymentId: createId("deployment"),
      store: {} as AgentConnectionStore,
      signingKey: keys.privateKey,
      verificationKey: keys.publicKey,
      refreshKey: Buffer.alloc(32),
    });
    const authenticate = vi.spyOn(oauth.authenticator, "authenticate");
    registerConnectionRoutes(app, {
      oauth,
      canonicalOrigin: "https://server.example",
      loopbackOriginAliases: false,
    });
    app.post("/internal/v1/mcp", async () => ({ reached: true }));
    try {
      // A self-hosted gateway gives Runners a runtime origin unlike the public one.
      const response = await app.inject({
        method: "POST",
        url: "/internal/v1/mcp",
        headers: {
          host: "gateway:8443",
          "x-forwarded-proto": "https",
          authorization: "Bearer run-capability-token",
        },
        payload: {},
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ reached: true });
      expect(authenticate).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
  it("uses the server public origin without replacing native OAuth metadata", async () => {
    const app = Fastify();
    const keys = generateKeyPairSync("ed25519");
    const oauth = new ConnectionOAuth({
      company: withoutCompany(),
      deploymentId: createId("deployment"),
      store: {} as AgentConnectionStore,
      signingKey: keys.privateKey,
      verificationKey: keys.publicKey,
      refreshKey: Buffer.alloc(32),
    });
    app.get("/.well-known/oauth-authorization-server", async () => ({
      issuer: "https://server.example",
      native: true,
    }));
    registerConnectionRoutes(app, {
      oauth,
      canonicalOrigin: "https://server.example",
      loopbackOriginAliases: false,
    });
    try {
      const headers = { host: "server.example", "x-forwarded-proto": "https" };
      const resource = await app.inject({ method: "GET", url: mcpResourceMetadataPath, headers });
      expect(resource.json()).toMatchObject({
        resource: "https://server.example/mcp",
        authorization_servers: ["https://server.example/oauth/mcp"],
      });
      const legacyResource = await app.inject({
        method: "GET",
        url: mcpLegacyResourceMetadataPath,
        headers,
      });
      expect(legacyResource.json()).toMatchObject({
        resource: "https://server.example/internal/v1/mcp",
        authorization_servers: ["https://server.example/oauth/mcp"],
      });
      const bareResource = await app.inject({
        method: "GET",
        url: "/.well-known/oauth-protected-resource",
        headers,
      });
      expect(bareResource.json()).toMatchObject({
        resource: "https://server.example/mcp",
        authorization_servers: ["https://server.example/oauth/mcp"],
      });
      const server = await app.inject({ method: "GET", url: mcpServerMetadataPath, headers });
      expect(server.json()).toMatchObject({
        issuer: "https://server.example/oauth/mcp",
        authorization_endpoint: "https://server.example/oauth/mcp/authorize",
      });
      expect(
        (
          await app.inject({
            method: "GET",
            url: "/.well-known/oauth-authorization-server",
            headers,
          })
        ).json(),
      ).toEqual({ issuer: "https://server.example", native: true });
      for (const path of ["/oauth/mcp/register", "/oauth/mcp/token"]) {
        const preflight = await app.inject({
          method: "OPTIONS",
          url: path,
          headers: {
            ...headers,
            origin: "https://client.example",
            "access-control-request-method": "POST",
          },
        });
        expect(preflight.statusCode).toBe(204);
        expect(preflight.headers["access-control-allow-origin"]).toBe("*");
        expect(preflight.headers["access-control-allow-credentials"]).toBeUndefined();
      }
    } finally {
      await app.close();
    }
  });
  it("serves /mcp exclusively to connection credentials, accepts legacy remote origins, and logs quiet-401 attempts", async () => {
    const app = Fastify();
    const keys = generateKeyPairSync("ed25519");
    const oauth = new ConnectionOAuth({
      company: withoutCompany(),
      deploymentId: createId("deployment"),
      store: {} as AgentConnectionStore,
      signingKey: keys.privateKey,
      verificationKey: keys.publicKey,
      refreshKey: Buffer.alloc(32),
    });
    const connection = {
      connectionId: createId("agentConnection"),
      userId: createId("user"),
      accessMode: "approval-required" as const,
      grant: { scope: "everything" } as const,
      grantRevision: 1,
      consentVersion: 2,
      expiresAt: Date.now() + 60_000,
      stopped: false,
    };
    const authenticate = vi
      .spyOn(oauth.authenticator, "authenticate")
      .mockImplementation(async (token) => {
        if (token === `ost_mcp_${"b".repeat(43)}`) return connection;
        throw new OpensteerError({ code: "unauthorized", message: "Invalid credential" });
      });
    registerConnectionRoutes(app, {
      oauth,
      canonicalOrigin: "http://127.0.0.1:4321",
      loopbackOriginAliases: true,
      remoteOrigins: async () => [
        "https://abc.opensteerconnect.com",
        "https://abc.opensteerapp.com",
      ],
    });
    app.post(
      mcpResourcePath,
      async (request) =>
        (request.raw as typeof request.raw & { auth: { extra: { caller: unknown } } }).auth.extra
          .caller,
    );
    app.post(mcpLegacyResourcePath, async () => ({ legacy: true }));
    try {
      // Missing token on /mcp challenges with /mcp metadata and records no-credential attempt.
      const unauth = await app.inject({
        method: "POST",
        url: mcpResourcePath,
        headers: {
          host: "abc.opensteerconnect.com",
          "x-forwarded-proto": "https",
          "user-agent": "Cursor/0.49",
        },
        payload: {},
      });
      expect(unauth.statusCode).toBe(401);
      expect(unauth.headers["www-authenticate"]).toBe(
        `Bearer resource_metadata="https://abc.opensteerconnect.com${mcpResourceMetadataPath}"`,
      );
      expect(oauth.attempts.list()).toHaveLength(1);
      expect(oauth.attempts.list()[0]).toMatchObject({
        agent: "cursor",
        reason: "no-credential",
      });

      // Internal/non-connection bearer on /mcp is rejected (never passed to Run auth) and logged.
      const internal = await app.inject({
        method: "POST",
        url: mcpResourcePath,
        headers: {
          host: "127.0.0.1:4321",
          authorization: "Bearer run-capability-token",
          "user-agent": "OpenCode/1.0",
        },
        payload: {},
      });
      expect(internal.statusCode).toBe(401);
      expect(internal.headers["www-authenticate"]).toBe(
        `Bearer resource_metadata="http://127.0.0.1:4321${mcpResourceMetadataPath}"`,
      );
      expect(oauth.attempts.list()[0]).toMatchObject({
        agent: "opencode",
        reason: "other-credential",
      });

      // Rejected ost_mcp_ token logs rejected-credential.
      const badToken = await app.inject({
        method: "POST",
        url: mcpResourcePath,
        headers: {
          host: "abc.opensteerapp.com",
          "x-forwarded-proto": "https",
          authorization: `Bearer ost_mcp_${"z".repeat(43)}`,
          "user-agent": "Claude-User",
        },
        payload: {},
      });
      expect(badToken.statusCode).toBe(401);
      expect(oauth.attempts.list()[0]).toMatchObject({
        agent: "claude",
        reason: "rejected-credential",
      });

      // Valid token works on legacy remote origin alias too, bound to "remote".
      const legacyOk = await app.inject({
        method: "POST",
        url: mcpResourcePath,
        headers: {
          host: "abc.opensteerapp.com",
          "x-forwarded-proto": "https",
          authorization: `Bearer ost_mcp_${"b".repeat(43)}`,
        },
        payload: {},
      });
      expect(legacyOk.statusCode).toBe(200);
      expect(authenticate).toHaveBeenLastCalledWith(`ost_mcp_${"b".repeat(43)}`, "remote");

      // Valid token on localhost binds to "local".
      const localOk = await app.inject({
        method: "POST",
        url: mcpResourcePath,
        headers: {
          host: "localhost:4321",
          authorization: `Bearer ost_mcp_${"b".repeat(43)}`,
        },
        payload: {},
      });
      expect(localOk.statusCode).toBe(200);
      expect(authenticate).toHaveBeenLastCalledWith(`ost_mcp_${"b".repeat(43)}`, "local");
    } finally {
      await app.close();
    }
  });
});
