import { withoutCompany } from "@opensteer/database/test-support/company";
import { digestSecret } from "@opensteer/shared/secretDigest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import {
  createId,
  everythingAgentGrant,
  type AgentGrant,
  type BrowserProfileId,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  agentDirectoryJwtTyp,
  agentDirectoryPath,
  agentDirectoryTokenUse,
  type AgentDirectoryDocument,
} from "@opensteer/control-plane-protocol";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  agentAccessNotices,
  AgentConnectionStore,
  completeDeploymentAdoption,
  deploymentPredecessorPublicOrigins,
  deploymentPredecessorVerificationKeys,
} from "@opensteer/database";
import { createDatabase } from "@opensteer/database/connection";
import { verificationKeySet, verificationPublicKey } from "@opensteer/deployment-archive";
import {
  createStoreFixture,
  seedPersonalOwnerResources,
} from "@opensteer/database/test-support/store";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { sql } from "kysely";
import { join } from "node:path";
import { ownTestDatabaseProducer } from "@opensteer/database/test-support/database";
import { IdentityService } from "@opensteer/identity";
import { rpcSuccess, type AgentConnectionRoute, type HostApiHandlers } from "@opensteer/protocol";
import Fastify from "fastify";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  type KeyObject,
} from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { HostAuthenticator } from "../../identity/auth.js";
import { registerHostApi } from "../../server/host-api-registration.js";
import { injectRpcRequest } from "../../server/test-host-api-request.js";
import {
  ConnectionOAuth,
  refreshSuccessorKey,
  mcpBrowserCookie,
  mcpSecureBrowserCookie,
  mcpIssuerPath,
  mcpResourceMetadataPath,
  mcpResourcePath,
  mcpServerMetadataPath,
  mcpBrowserCookieSeconds,
} from "./connection-oauth.js";
import {
  connectionCommand,
  connectionCommandEffects,
  createConnectionRpcHandlers,
  handleConnectionCommand,
  isConnectionCommand,
  registerConnectionRoutes,
  type ConnectionRoutesOptions,
} from "./connection-routes.js";
import { allowWith } from "./connection-approval.test-support.js";
import { credentialHash } from "./connection-authenticator.js";
import { AgentDirectoryCache } from "./agent-directory.js";

// The integration launcher supplies isolated PostgreSQL; skip only when it is absent.
const integration = process.env.OPENSTEER_TEST_DATABASE_URL ? describe : describe.skip;
const origin = "http://127.0.0.1:4310";
const redirectUri = "http://127.0.0.1:49210/callback";
const verifier = "a".repeat(64);
const testDirectoryIssuer = "https://accounts.example.test";

async function fixture(
  options: {
    readonly makeHostedProfile?: (key: string) => Promise<string | null>;
    readonly directory?: AgentDirectoryDocument | null;
    readonly admit?: ConnectionRoutesOptions["admit"];
    /** Public keys of the Host instances that ran this Deployment before it moved here. */
    readonly predecessorVerificationKeys?: readonly KeyObject[];
  } = {},
) {
  const fixture = await createStoreFixture();
  const database = fixture.database;
  let now = Date.now();
  let currentDirectory = options.directory;
  const deployment = await fixture.store.ensureDeployment({
    canonicalOrigin: origin,
    hostInstanceId: createId("hostInstance"),
    deploymentShape: { kind: "personal" },
  });
  const enrollment = randomBytes(32).toString("base64url");
  const identity = new IdentityService(database, {
    deployment: { kind: "personal", name: null },
    exposure: "loopback",
    localPasswordEnabled: false,
    oidcProviders: [],
    publicOrigin: new URL(origin),
    secret: randomBytes(32).toString("base64url"),
    signupPolicy: "closed",
    initialOwnerEnrollment: {
      tokenDigest: digestSecret(enrollment),
      expiresAt: new Date(now + 60_000),
    },
    localMachineOwner: { displayName: "Owner", email: "owner@opensteer.local" },
  });
  await identity.initialize();
  const signedIn = await identity.claimLocalMachineOwner(enrollment, new Headers({ origin }));
  const owner = signedIn.data.session;
  const cookie = signedIn.headers
    .getSetCookie()
    .map((value) => value.split(";", 1)[0])
    .join("; ");
  const folder = await mkdtemp(join(tmpdir(), "opensteer-mcp-oauth-"));
  await ownTestDatabaseProducer(fixture.databaseUrl, async () => ({
    close: () => rm(folder, { recursive: true, force: true }),
  }));
  await seedPersonalOwnerResources(database, {
    deploymentId: deployment.id,
    userId: owner.user.id,
    path: folder,
  });
  const authenticator = new HostAuthenticator({ identity, publicUrl: new URL(origin) });
  const keys = generateKeyPairSync("ed25519");
  /** The Opensteer's own refresh secret, which moves with it (from its credential key). */
  const refreshKey = refreshSuccessorKey(randomBytes(32));
  const connections = new AgentConnectionStore(database, () => new Date(now));
  /** What the runtime does after the Home revokes a connection itself, as after a Disconnect. */
  const revocations: { userId: string; connectionId: string; cleaned: Promise<void> }[] = [];
  let notices = 0;
  const startOAuth = () =>
    new ConnectionOAuth({
      company: withoutCompany(),
      ...(options.makeHostedProfile
        ? {
            makeHostedProfile: (_owner, _runner, _name, key) =>
              options.makeHostedProfile!(key).then((profileId) =>
                profileId ? { profileId, made: false } : null,
              ),
          }
        : {}),
      deploymentId: deployment.id,
      store: connections,
      signingKey: keys.privateKey,
      verificationKey: keys.publicKey,
      refreshKey,
      ...(options.predecessorVerificationKeys
        ? { predecessorVerificationKeys: options.predecessorVerificationKeys }
        : {}),
      now: () => now,
      statusWaitMs: 2_000,
      onPendingChanged: () => {
        notices += 1;
      },
      onRevoked: (userId, connectionId) =>
        revocations.push({ userId, connectionId, cleaned: effects.driveCleanups() }),
      ...(options.directory !== undefined
        ? {
            directory: {
              issuer: testDirectoryIssuer,
              get: async () => currentDirectory ?? null,
              current: () => currentDirectory ?? null,
            },
          }
        : {}),
    });
  const oauth = startOAuth();
  let remoteOrigin: string | null = null;
  const app = Fastify();
  await ownTestDatabaseProducer(fixture.databaseUrl, async () => ({ close: () => app.close() }));
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "buffer" },
    (_request, body, done) => done(null, body),
  );
  app.setErrorHandler((error, _request, reply) =>
    reply
      .code(error instanceof Error && "code" in error && error.code === "unauthorized" ? 401 : 403)
      .send({ error: "refused" }),
  );
  registerConnectionRoutes(app, {
    oauth,
    canonicalOrigin: origin,
    loopbackOriginAliases: true,
    remoteOrigin: async () => remoteOrigin,
    ...(options.admit ? { admit: options.admit } : {}),
  });
  // The runtime's own effects: Disconnect drives its durable cleanup before it answers.
  const closedLineages: string[] = [];
  const effects = connectionCommandEffects({
    store: fixture.store,
    closeLineage: async (connectionId) => {
      closedLineages.push(connectionId);
    },
    onFailure: (error) => {
      throw error;
    },
  });
  registerHostApi(app, authenticator, {
    ...createConnectionRpcHandlers(oauth),
    "commands.dispatch": async (command, context) => {
      if (!isConnectionCommand(command)) throw new Error("Unexpected command");
      return rpcSuccess(await handleConnectionCommand(oauth, command, context, effects));
    },
  } as HostApiHandlers);
  const mcp = new McpServer({ name: "connection-authority-test", version: "1" });
  mcp.registerTool("probe", { inputSchema: z.object({}) }, async () => ({
    content: [{ type: "text", text: "Connected" }],
  }));
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: randomUUID,
    enableJsonResponse: true,
  });
  await mcp.connect(transport as unknown as Transport);
  app.addHook("onClose", async () => mcp.close());
  app.post(mcpResourcePath, async (request, reply) => {
    try {
      await oauth.authenticator.authenticate(
        request.headers.authorization?.slice(7) ?? "",
        origin + mcpResourcePath,
      );
    } catch {
      return reply.code(401).send({ error: "unauthorized" });
    }
    reply.hijack();
    await transport.handleRequest(request.raw, reply.raw, request.body);
  });
  const headers = { host: new URL(origin).host, origin, cookie };
  /** The browser cookie each sign-in was started with, as that browser keeps it. */
  const browsers = new Map<string, string>();
  /** What the starting page reads: its code while it waits, with its browser's cookie. */
  function status(
    requestId: string,
    options: { browser?: string | null; wait?: boolean; remoteAddress?: string } = {},
  ) {
    const browser = options.browser === undefined ? browsers.get(requestId) : options.browser;
    return app.inject({
      method: "GET",
      url: `${mcpIssuerPath}/status?request=${requestId}${options.wait ? "&wait=1" : ""}`,
      ...(options.remoteAddress ? { remoteAddress: options.remoteAddress } : {}),
      headers: {
        host: headers.host,
        ...(browser ? { cookie: `${mcpBrowserCookie}=${browser}` } : {}),
      },
    });
  }
  async function codeOf(requestId: string): Promise<string> {
    const read = await status(requestId);
    expect(read.json(), read.body).toMatchObject({ status: "waiting" });
    return read.json().code as string;
  }
  /** Opens the completion in the browser that started the sign-in (or another one). */
  function complete(
    requestId: string,
    browser: string | null | undefined = browsers.get(requestId),
  ) {
    return app.inject({
      method: "GET",
      url: `${mcpIssuerPath}/complete?request=${requestId}`,
      headers: {
        host: headers.host,
        ...(browser ? { cookie: `${mcpBrowserCookie}=${browser}` } : {}),
      },
    });
  }
  async function register(redirect = redirectUri) {
    const registration = await app.inject({
      method: "POST",
      url: `${mcpIssuerPath}/register`,
      headers,
      payload: { client_name: "Test agent", redirect_uris: [redirect] },
    });
    expect(registration.statusCode).toBe(201);
    return registration.json().client_id as string;
  }
  /** The authorization request as a client sends it. */
  async function request(
    input: {
      readonly redirect?: string;
      readonly clientId?: string;
      readonly parameters?: Readonly<Record<string, string | undefined>>;
      /** Where the browser that opens it is, and what else it sends. */
      readonly remoteAddress?: string;
      readonly headers?: Readonly<Record<string, string>>;
    } = {},
  ) {
    const redirect = input.redirect ?? redirectUri;
    const clientId = input.clientId ?? (await register(redirect));
    const codeChallenge = createHash("sha256").update(verifier).digest("base64url");
    const query = new URLSearchParams({
      client_id: clientId,
      response_type: "code",
      redirect_uri: redirect,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      resource: origin + mcpResourcePath,
      state: "client-state",
    });
    for (const [name, value] of Object.entries(input.parameters ?? {})) {
      if (value === undefined) query.delete(name);
      else query.set(name, value);
    }
    const authorization = await app.inject({
      method: "GET",
      url: `${mcpIssuerPath}/authorize?${query}`,
      ...(input.remoteAddress ? { remoteAddress: input.remoteAddress } : {}),
      headers: { ...headers, ...input.headers },
    });
    return { clientId, query, authorization };
  }
  async function begin(input: Parameters<typeof request>[0] = {}) {
    const { clientId, query, authorization } = await request(input);
    expect(authorization.statusCode).toBe(303);
    const location = new URL(authorization.headers.location!, origin);
    expect(location.pathname, location.href).toBe("/mcp-authorization");
    const requestId = location.searchParams.get("request")!;
    const setCookie = String(authorization.headers["set-cookie"]);
    const browser = new RegExp(`^${mcpBrowserCookie}=([A-Za-z0-9_-]{43});`).exec(setCookie)?.[1];
    expect(browser, setCookie).toBeTruthy();
    browsers.set(requestId, browser!);
    return { clientId, requestId, query, browser: browser! };
  }
  async function authorize(
    mode: ThreadAccessMode = "approval-required",
    input?: Parameters<typeof request>[0],
  ) {
    const { clientId, requestId, query } = await begin(input);
    const read = await injectRpcRequest(
      app,
      "connections.authorization.get",
      { requestId },
      headers,
    );
    expect(read.statusCode, read.body).toBe(200);
    // The page that started it reads its own code; the approval carries it.
    const confirmationCode = await codeOf(requestId);
    const approval = await injectRpcRequest(
      app,
      "commands.dispatch",
      {
        type: "connection.authorize",
        requestId,
        idempotencyKey: "consent",
        decision: allowWith(everythingAgentGrant, {
          label: "My agent",
          accessMode: mode,
          confirmationCode,
        }),
      },
      headers,
    );
    expect(approval.statusCode, approval.body).toBe(200);
    expect(approval.body).not.toContain("code=");
    expect(approval.body).not.toContain(confirmationCode);
    expect(approval.json().data.completionPath).toBe(
      `${mcpIssuerPath}/complete?request=${requestId}`,
    );
    const finished = await complete(requestId);
    expect(finished.statusCode).toBe(303);
    const redirect = new URL(finished.headers.location!);
    expect(redirect.searchParams.get("state")).toBe("client-state");
    expect(redirect.searchParams.get("iss")).toBe(origin + mcpIssuerPath);
    const code = redirect.searchParams.get("code")!;
    return {
      code,
      clientId,
      requestId,
      query,
      redirect,
      redirectUri: query.get("redirect_uri")!,
      consent: read.json().data,
    };
  }
  function exchange(
    grant: { code: string; clientId: string; redirectUri?: string },
    changes: Record<string, string | undefined> = {},
  ) {
    const payload = new URLSearchParams({
      grant_type: "authorization_code",
      code: grant.code,
      client_id: grant.clientId,
      redirect_uri: grant.redirectUri ?? redirectUri,
      code_verifier: verifier,
      resource: origin + mcpResourcePath,
    });
    for (const [name, value] of Object.entries(changes)) {
      if (value === undefined) payload.delete(name);
      else payload.set(name, value);
    }
    return app.inject({
      method: "POST",
      url: `${mcpIssuerPath}/token`,
      headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
      payload: payload.toString(),
    });
  }
  /** Trades a refresh token, as an agent's token request does. */
  function refresh(
    grant: { refreshToken: string; clientId: string },
    changes: Record<string, string | undefined> = {},
  ) {
    const payload = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: grant.refreshToken,
      client_id: grant.clientId,
    });
    for (const [name, value] of Object.entries(changes)) {
      if (value === undefined) payload.delete(name);
      else payload.set(name, value);
    }
    return app.inject({
      method: "POST",
      url: `${mcpIssuerPath}/token`,
      headers: { host: headers.host, "content-type": "application/x-www-form-urlencoded" },
      payload: payload.toString(),
    });
  }
  /** Finishes an approved sign-in where it started, and exchanges its code. */
  async function finish(begun: { requestId: string; clientId: string; query: URLSearchParams }) {
    const completed = await complete(begun.requestId);
    expect(completed.statusCode, completed.body).toBe(303);
    const code = new URL(completed.headers.location!).searchParams.get("code")!;
    const token = await exchange({
      code,
      clientId: begun.clientId,
      redirectUri: begun.query.get("redirect_uri")!,
    });
    expect(token.statusCode, token.body).toBe(200);
    return token.json() as { access_token: string; refresh_token: string };
  }
  /** A finished sign-in: approved, completed where it started, and exchanged. */
  async function connect(mode: ThreadAccessMode = "approval-required") {
    const grant = await authorize(mode);
    const token = await exchange(grant);
    expect(token.statusCode, token.body).toBe(200);
    const body = token.json() as { access_token: string; refresh_token: string };
    const caller = await oauth.authenticator.authenticate(body.access_token);
    return {
      ...grant,
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      connectionId: caller.connectionId,
    };
  }
  return {
    deploymentId: deployment.id,
    keys,
    refreshKey,
    ...fixture,
    database,
    app,
    oauth,
    register,
    status,
    codeOf,
    complete,
    refresh,
    connect,
    finish,
    revocations,
    closedLineages,
    notices: () => notices,
    startOAuth,
    identity,
    owner,
    headers,
    connections,
    request,
    begin,
    authorize,
    exchange,
    setDirectory: (document: AgentDirectoryDocument | null) => {
      currentDirectory = document;
    },
    setNow: (value: number) => {
      now = value;
    },
    now: () => now,
    setRemoteOrigin: (value: string | null) => {
      remoteOrigin = value;
    },
  };
}

integration("external MCP OAuth over HTTP", () => {
  it("works without Account or native OAuth on Personal loopback; lists and revokes an open session", async () => {
    const f = await fixture();
    expect(f.identity.nativeOAuthAuthorizationServerMetadata()).toBeNull();
    const challenge = await f.app.inject({
      method: "POST",
      url: mcpResourcePath,
      headers: { host: f.headers.host },
      payload: {},
    });
    expect(challenge.statusCode).toBe(401);
    expect(challenge.headers["www-authenticate"]).toBe(
      `Bearer resource_metadata="${origin}${mcpResourceMetadataPath}"`,
    );
    const grant = await f.authorize("full-access");
    const notices = () =>
      agentAccessNotices(f.database, f.owner.user.id, new Date(f.now())).execute();
    expect(await notices()).toMatchObject([
      {
        body: "“My agent” can now use everything you allow, except browsers made for other agents",
      },
    ]);
    const token = await f.exchange(grant);
    expect(token.statusCode, token.body).toBe(200);
    const bearer: string = token.json().access_token;
    expect(bearer).toMatch(/^ost_mcp_[A-Za-z0-9_-]{43}$/);
    const row = await f.database
      .selectFrom("agentConnections")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(await notices()).toMatchObject([{ agentConnectionId: row.id }]);
    const refreshToken: string = token.json().refresh_token;
    expect(refreshToken).toMatch(/^ost_mcr_[A-Za-z0-9_-]{43}$/);
    const tokens = await f.database
      .selectFrom("agentConnectionTokens")
      .selectAll()
      .orderBy("kind")
      .execute();
    expect(tokens).toMatchObject([
      { tokenHash: credentialHash(bearer), connectionId: row.id, kind: "access" },
      { tokenHash: credentialHash(refreshToken), connectionId: row.id, kind: "refresh" },
    ]);
    expect(row.connectedAt).toEqual(new Date(f.now()));
    expect(JSON.stringify([row, tokens])).not.toContain(bearer);
    expect(JSON.stringify([row, tokens])).not.toContain(refreshToken);
    const mcpHeaders = {
      ...f.headers,
      authorization: `Bearer ${bearer}`,
      accept: "application/json, text/event-stream",
    };
    const first = await f.app.inject({
      method: "POST",
      url: mcpResourcePath,
      headers: mcpHeaders,
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "External agent", version: "1" },
        },
      },
    });
    expect(first.statusCode).toBe(200);
    expect(first.headers["mcp-session-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.json().result.serverInfo.name).toBe("connection-authority-test");
    await expect(f.oauth.authenticator.authenticate(bearer)).resolves.toMatchObject({
      connectionId: row.id,
      userId: f.owner.user.id,
      accessMode: "full-access",
    });
    const sessionHeaders = {
      ...mcpHeaders,
      "mcp-session-id": first.headers["mcp-session-id"]!,
      "mcp-protocol-version": "2025-03-26",
    };
    const initialized = await f.app.inject({
      method: "POST",
      url: mcpResourcePath,
      headers: sessionHeaders,
      payload: { jsonrpc: "2.0", method: "notifications/initialized" },
    });
    expect(initialized.statusCode).toBe(202);
    const tools = await f.app.inject({
      method: "POST",
      url: mcpResourcePath,
      headers: sessionHeaders,
      payload: { jsonrpc: "2.0", id: 2, method: "tools/list" },
    });
    expect(tools.statusCode).toBe(200);
    expect(tools.json().result.tools).toMatchObject([{ name: "probe" }]);
    const listed = await injectRpcRequest(f.app, "connections.list", {}, f.headers);
    expect(listed.statusCode).toBe(200);
    expect(listed.json().data.endedConnections).toEqual([]);
    expect(listed.json().data.connections).toMatchObject([
      {
        id: row.id,
        label: "My agent",
        clientName: "Test agent",
        lastUsedAt: expect.any(String),
        // The Home records what it can prove beside what the person gave.
        grant: { scope: "everything" },
        grantRevision: 1,
        consentVersion: 2,
        state: "active",
        client: {
          fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u),
          redirectOrigin: expect.any(String),
        },
      },
    ]);
    const renamed = await injectRpcRequest(
      f.app,
      "commands.dispatch",
      {
        type: "connection.update",
        connectionId: row.id,
        expectedRevision: 1,
        label: "Renamed agent",
        idempotencyKey: "rename",
      },
      f.headers,
    );
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json().data.connection).toMatchObject({
      label: "Renamed agent",
      grantRevision: 1,
    });
    expect(listed.body).not.toMatch(/tokenHash|token_hash|ost_mcp_|code_verifier/);
    const deniedHost = await injectRpcRequest(
      f.app,
      "connections.list",
      {},
      { ...f.headers, authorization: `Bearer ${bearer}` },
    );
    expect(deniedHost.statusCode).toBe(401);
    const revoke = await injectRpcRequest(
      f.app,
      "commands.dispatch",
      { type: "connection.revoke", connectionId: row.id, idempotencyKey: "revoke" },
      f.headers,
    );
    expect(revoke.statusCode).toBe(200);
    const next = await f.app.inject({
      method: "POST",
      url: mcpResourcePath,
      headers: sessionHeaders,
      payload: { jsonrpc: "2.0", id: 3, method: "tools/list" },
    });
    expect(next.statusCode).toBe(401);
    const ended = await injectRpcRequest(f.app, "connections.list", {}, f.headers);
    expect(ended.json().data).toMatchObject({
      connections: [],
      endedConnections: [{ id: row.id, state: "stopped" }],
    });
    expect(
      (
        await injectRpcRequest(f.app, "connections.list", { includeRevoked: true }, f.headers)
      ).json().data.connections,
    ).toMatchObject([{ id: row.id, state: "stopped", revokedAt: expect.any(String) }]);
    const removed = await injectRpcRequest(
      f.app,
      "commands.dispatch",
      { type: "connection.remove", connectionId: row.id, idempotencyKey: "remove" },
      f.headers,
    );
    expect(removed.statusCode, removed.body).toBe(200);
    expect(
      (await injectRpcRequest(f.app, "connections.list", {}, f.headers)).json().data
        .previouslyConnected,
    ).toBe(true);
    expect(
      (
        await injectRpcRequest(f.app, "connections.list", { includeRevoked: true }, f.headers)
      ).json().data.connections,
    ).toEqual([]);
  });

  it("registers a desktop client's HTTPS and loopback callbacks and drops custom schemes", async () => {
    const f = await fixture();
    const secure = "https://agent.example/oauth/callback";
    const custom = [
      "cursor://anysphere.cursor/oauth/callback",
      "vscode://vscode.github-authentication/oauth/callback",
    ];
    const register = (redirects: string[]) =>
      f.app.inject({
        method: "POST",
        url: `${mcpIssuerPath}/register`,
        headers: f.headers,
        payload: { client_name: "Desktop agent", redirect_uris: redirects },
      });
    const registration = await register([secure, ...custom, redirectUri]);
    expect(registration.statusCode, registration.body).toBe(201);
    const { client_id: clientId, redirect_uris } = registration.json();
    expect(redirect_uris).toEqual([secure, redirectUri]);
    for (const redirect of [secure, redirectUri]) {
      const { authorization } = await f.request({ clientId, redirect });
      expect(authorization.statusCode).toBe(303);
      expect(authorization.headers.location).toMatch(/^\/mcp-authorization\?/u);
    }
    for (const redirect of [...custom, "https://agent.example/unregistered"]) {
      const { authorization } = await f.request({ clientId, redirect });
      expect(authorization.statusCode).toBe(400);
      expect(authorization.json()).toEqual({ error: "invalid_redirect_uri" });
      expect(authorization.headers.location).toBeUndefined();
    }
    const refused = await register(custom);
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toEqual({ error: "invalid_client_metadata" });
  });

  it("defaults an omitted MCP resource and accepts a single trailing slash", async () => {
    const f = await fixture();
    const canonical = origin + mcpResourcePath;
    for (const [authorizationResource, tokenResource] of [
      [canonical, undefined],
      [canonical, canonical + "/"],
      [canonical + "/", canonical],
      [undefined, canonical],
    ]) {
      const grant = await f.authorize("approval-required", {
        parameters: { resource: authorizationResource },
      });
      const response = await f.exchange(grant, { resource: tokenResource });
      expect(response.statusCode, response.body).toBe(200);
      const { access_token: token } = response.json();
      const hash = credentialHash(token);
      await expect(f.connections.authenticate(hash, "local")).resolves.toMatchObject({
        userId: f.owner.user.id,
      });
      // A local-route token is bound to the local route kind and never authenticates as remote.
      await expect(f.connections.authenticate(hash, "remote")).resolves.toBeNull();
    }
    for (const resource of [
      "https://agent.example" + mcpResourcePath,
      canonical + "//",
      canonical + "?other=/",
      canonical + "#/",
      origin + "/./mcp",
      origin + "/internal/v1/./mcp",
    ]) {
      const { authorization } = await f.request({ parameters: { resource } });
      expect(new URL(authorization.headers.location!).searchParams.get("error")).toBe(
        "invalid_target",
      );
      const grant = await f.authorize();
      const refused = await f.exchange(grant, { resource });
      expect(refused.statusCode).toBe(400);
      expect(refused.json()).toEqual({ error: "invalid_target" });
      expect((await f.exchange(grant)).json()).toEqual({ error: "invalid_grant" });
    }
  });

  it("keeps a client registered by a Host this Deployment moved from, and no other", async () => {
    const previous = generateKeyPairSync("ed25519");
    const f = await fixture({ predecessorVerificationKeys: [previous.publicKey] });
    const registeredBefore = (key: KeyObject) =>
      new ConnectionOAuth({
        company: withoutCompany(),
        deploymentId: f.deploymentId,
        store: f.connections,
        signingKey: key,
        verificationKey: previous.publicKey,
        refreshKey: f.refreshKey,
      }).register({ client_name: "Earlier agent", redirect_uris: [redirectUri] }).client_id;
    const clientId = registeredBefore(previous.privateKey);
    const token = await f.exchange(await f.authorize("approval-required", { clientId }));
    expect(token.statusCode, token.body).toBe(200);
    const refreshed = await f.refresh({ refreshToken: token.json().refresh_token, clientId });
    expect(refreshed.statusCode, refreshed.body).toBe(200);

    const stranger = registeredBefore(generateKeyPairSync("ed25519").privateKey);
    const { authorization } = await f.request({ clientId: stranger });
    expect(authorization.statusCode).toBe(400);
    expect(authorization.json()).toEqual({ error: "invalid_client" });
  });

  it("keeps an agent signed in across Change main computer, a refresh whose answer was lost included", async () => {
    const f = await fixture();
    // Every main computer answers at the Opensteer's one stable address, which follows it.
    const stable = `https://connect-${f.deploymentId}.opensteer.test`;
    const address = "203.0.113.7";
    /** A sign-in finished by calling the OAuth server directly, at `at` over `route`. */
    async function signIn(oauth: ConnectionOAuth, at: string, route: AgentConnectionRoute) {
      const clientId = oauth.register({
        client_name: "Moving agent",
        redirect_uris: [redirectUri],
      }).client_id;
      const started = await oauth.authorize(
        at,
        {
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: "code",
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          code_challenge_method: "S256",
          resource: at + mcpResourcePath,
        },
        address,
        route,
      );
      const requestId = new URL(started.location, at).searchParams.get("request")!;
      const waiting = await oauth.status(requestId, at, started.browser, false, address);
      if (waiting.status !== "waiting") throw new Error(waiting.status);
      await oauth.decide(
        {
          type: "connection.authorize",
          requestId,
          idempotencyKey: `consent-${route}`,
          decision: allowWith(everythingAgentGrant, {
            label: "Moving agent",
            confirmationCode: waiting.code,
          }),
        },
        f.owner.user.id,
        f.owner.id,
      );
      const code = new URL(oauth.complete(requestId, at, started.browser)).searchParams.get(
        "code",
      )!;
      const tokens = await oauth.exchange(
        at,
        {
          grant_type: "authorization_code",
          code,
          client_id: clientId,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        },
        route,
      );
      return { clientId, refreshToken: tokens.refresh_token };
    }
    const refreshAt = (
      oauth: ConnectionOAuth,
      at: string,
      route: AgentConnectionRoute,
      grant: { clientId: string; refreshToken: string },
    ) =>
      oauth.exchange(
        at,
        {
          grant_type: "refresh_token",
          refresh_token: grant.refreshToken,
          client_id: grant.clientId,
        },
        route,
      );

    const remote = await signIn(f.oauth, stable, "remote");
    const rotated = await refreshAt(f.oauth, stable, "remote", remote);
    // The next refresh commits on the computer Opensteer is leaving, and its answer is lost.
    const lost = await refreshAt(f.oauth, stable, "remote", {
      clientId: remote.clientId,
      refreshToken: rotated.refresh_token,
    });
    // A client that signed in at a Mac's own loopback address, which cannot follow a Change.
    const loopback = await signIn(f.oauth, origin, "local");
    const loopbackRotated = await refreshAt(f.oauth, origin, "local", loopback);
    // An access token made for a script, whose answer is also lost before the move.
    const tokenCommand = {
      type: "connection.token.create" as const,
      idempotencyKey: "token-before-the-move",
      label: "Script",
      accessMode: "approval-required" as const,
      grant: { scope: "everything" as const },
    };
    const lostToken = await f.oauth.createToken(f.owner.user.id, tokenCommand);

    // Change main computer: the database moves (with the credential key the refresh secret comes
    // from); the new computer's Host has a signing key of its own and answers at another origin.
    await sql`create table deployment_adoption_in_progress (archive_id text not null, started_at timestamptz not null default now())`.execute(
      f.database,
    );
    await sql`insert into deployment_adoption_in_progress (archive_id) values (${`arc_${randomUUID()}`})`.execute(
      f.database,
    );
    const deployment = await f.database
      .selectFrom("deployments")
      .selectAll()
      .executeTakeFirstOrThrow();
    const adopting = createDatabase({ connectionString: f.databaseUrl, maxConnections: 2 });
    try {
      await completeDeploymentAdoption(adopting, {
        deploymentId: deployment.id,
        source: {
          hostInstanceId: deployment.activeHostInstanceId,
          epoch: deployment.epoch,
          verificationKeys: [
            {
              algorithm: "Ed25519",
              spki: f.keys.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
            },
          ],
        },
        target: {
          hostInstanceId: createId("hostInstance"),
          canonicalOrigin: "http://target.example.invalid:4310",
          deploymentShape: { kind: "personal" },
          environmentId: createId("environment"),
        },
        links: { threadUrl: (threadId) => `/tasks/${threadId}` },
      });
    } finally {
      await adopting.destroy();
    }
    const adoptedKeys = generateKeyPairSync("ed25519");
    const revoked: string[] = [];
    const adopted = new ConnectionOAuth({
      company: withoutCompany(),
      deploymentId: f.deploymentId,
      store: f.connections,
      signingKey: adoptedKeys.privateKey,
      verificationKey: adoptedKeys.publicKey,
      refreshKey: f.refreshKey,
      predecessorVerificationKeys: verificationKeySet(
        await deploymentPredecessorVerificationKeys(f.database),
      ).map(verificationPublicKey),
      formerOrigins: [
        "http://target.example.invalid:4310",
        ...(await deploymentPredecessorPublicOrigins(f.database)),
      ],
      now: () => f.now(),
      onRevoked: (_userId, connectionId) => revoked.push(connectionId),
    });
    try {
      // The retry of the lost refresh gets the very pair it would have got before the move.
      f.setNow(f.now() + 10_000);
      const retried = await refreshAt(adopted, stable, "remote", {
        clientId: remote.clientId,
        refreshToken: rotated.refresh_token,
      });
      expect(retried).toEqual(lost);
      // So does the retried create: the same connection and token, never a second connection.
      expect(await adopted.createToken(f.owner.user.id, tokenCommand)).toEqual(lostToken);
      const next = await refreshAt(adopted, stable, "remote", {
        clientId: remote.clientId,
        refreshToken: retried.refresh_token,
      });
      expect(next.refresh_token).not.toBe(retried.refresh_token);
      expect(revoked).toEqual([]);

      // The loopback client cannot reach its address any more. Its tokens presented at the stable
      // address get the ordinary refusal that has an agent sign in again, never a revocation.
      for (const refreshToken of [loopback.refreshToken, loopbackRotated.refresh_token])
        await expect(
          refreshAt(adopted, stable, "remote", { clientId: loopback.clientId, refreshToken }),
        ).rejects.toMatchObject({ error: "invalid_grant" });
      expect(revoked).toEqual([]);
      expect(
        await f.database
          .selectFrom("agentConnections")
          .select("revokedAt")
          .where("revokedAt", "is not", null)
          .execute(),
      ).toEqual([]);

      // A copy is still caught: the token whose successor the agent has since used, presented
      // again, ends the connection as the person's Disconnect does.
      await expect(
        refreshAt(adopted, stable, "remote", {
          clientId: remote.clientId,
          refreshToken: rotated.refresh_token,
        }),
      ).rejects.toMatchObject({ error: "invalid_grant" });
      expect(revoked).toHaveLength(1);
    } finally {
      adopted.close();
    }
  });

  it("grants a refreshable connection for no scope, opensteer or offline_access", async () => {
    const f = await fixture();
    for (const scope of [
      undefined,
      "",
      "opensteer",
      "opensteer offline_access",
      "offline_access",
    ]) {
      const grant = await f.authorize("approval-required", { parameters: { scope } });
      const response = await f.exchange(grant, { scope });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        token_type: "Bearer",
        expires_in: 3600,
        scope: "opensteer offline_access",
        refresh_token: expect.stringMatching(/^ost_mcr_[A-Za-z0-9_-]{43}$/u),
      });
    }
    const { authorization: malformed } = await f.request({
      parameters: { scope: 'opensteer "bad"' },
    });
    expect(new URL(malformed.headers.location!).searchParams.get("error")).toBe("invalid_scope");
    for (const parameters of [{ code_challenge: undefined }, { code_challenge_method: "plain" }]) {
      const { authorization } = await f.request({
        parameters: { ...parameters, scope: "opensteer offline_access" },
      });
      expect(new URL(authorization.headers.location!).searchParams.get("error")).toBe(
        "invalid_request",
      );
    }
    const grant = await f.authorize();
    expect((await f.exchange(grant, { code_verifier: undefined })).json()).toEqual({
      error: "invalid_grant",
    });
    expect((await f.exchange(grant)).json()).toEqual({ error: "invalid_grant" });
  });

  it("publishes exact route metadata and refuses unconfigured or removed routes", async () => {
    const f = await fixture();
    f.setRemoteOrigin("https://home.connect.example");
    for (const route of [origin, "http://localhost:4310", "https://home.connect.example"]) {
      const headers = {
        host: new URL(route).host,
        ...(route.startsWith("https:") ? { "x-forwarded-proto": "https" } : {}),
      };
      const resource = await f.app.inject({ method: "GET", url: mcpResourceMetadataPath, headers });
      expect(resource.json()).toMatchObject({
        resource: route + mcpResourcePath,
        authorization_servers: [route + mcpIssuerPath],
      });
      const server = await f.app.inject({ method: "GET", url: mcpServerMetadataPath, headers });
      expect(server.json()).toMatchObject({
        issuer: route + mcpIssuerPath,
        registration_endpoint: `${route}${mcpIssuerPath}/register`,
        code_challenge_methods_supported: ["S256"],
      });
      const root = await f.app.inject({
        method: "GET",
        url: "/.well-known/oauth-authorization-server",
        headers,
      });
      expect(root.statusCode).toBe(200);
      expect(root.json()).toEqual(server.json());
      expect(root.headers["access-control-allow-origin"]).toBe("*");
    }
    f.setRemoteOrigin(null);
    expect(
      (
        await f.app.inject({
          method: "GET",
          url: "/.well-known/oauth-authorization-server",
          headers: { host: "home.connect.example", "x-forwarded-proto": "https" },
        })
      ).statusCode,
    ).toBe(403);
    const removed = await f.app.inject({
      method: "GET",
      url: mcpResourceMetadataPath,
      headers: { host: "home.connect.example", "x-forwarded-proto": "https" },
    });
    expect(removed.statusCode).toBe(403);
    expect(
      (
        await f.app.inject({
          method: "GET",
          url: mcpResourceMetadataPath,
          headers: { host: "evil.example" },
        })
      ).statusCode,
    ).toBe(403);
  });

  it("burns codes on wrong PKCE, resource, redirect or client binding and refuses reuse", async () => {
    const f = await fixture();
    for (const changes of [
      { code_verifier: "b".repeat(64) },
      { resource: "https://evil.example/internal/v1/mcp" },
      { redirect_uri: "http://127.0.0.1:49211/callback" },
      { client_id: "unregistered" },
    ]) {
      const grant = await f.authorize();
      expect((await f.exchange(grant, changes)).statusCode).toBe(400);
      expect((await f.exchange(grant)).statusCode).toBe(400);
    }
    const grant = await f.authorize();
    expect((await f.exchange(grant)).statusCode).toBe(200);
    expect((await f.exchange(grant)).statusCode).toBe(400);
  });

  it("expires consent, codes and credentials without timers", async () => {
    const f = await fixture();
    const grant = await f.authorize();
    f.setNow(f.now() + 60_001);
    expect((await f.exchange(grant)).statusCode).toBe(400);
    const active = await f.authorize();
    const token = (await f.exchange(active)).json().access_token as string;
    // An access token lasts an hour; its end is not the connection's.
    f.setNow(f.now() + 60 * 60_000 + 1);
    await expect(f.oauth.authenticator.authenticate(token)).rejects.toMatchObject({
      code: "unauthorized",
    });
    expect(await f.connections.list(f.owner.user.id)).toMatchObject([{ state: "active" }]);
    const pending = await f.begin();
    expect(
      (
        await injectRpcRequest(
          f.app,
          "connections.authorization.get",
          { requestId: pending.requestId },
          f.headers,
        )
      ).statusCode,
    ).toBe(200);
    f.setNow(f.now() + 10 * 60_000 + 1);
    expect(
      (
        await injectRpcRequest(
          f.app,
          "connections.authorization.get",
          { requestId: pending.requestId },
          f.headers,
        )
      ).statusCode,
    ).toBe(404);
  });

  it("requires signed-in owner consent, protects mutations from CSRF and denies without a connection", async () => {
    const f = await fixture();
    const registration = f.oauth.register({ redirect_uris: [redirectUri] });
    const query = new URLSearchParams({
      client_id: registration.client_id,
      response_type: "code",
      redirect_uri: redirectUri,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: origin + mcpResourcePath,
    });
    const begin = await f.app.inject({
      method: "GET",
      url: `${mcpIssuerPath}/authorize?${query}`,
      headers: f.headers,
    });
    const requestId = new URL(begin.headers.location!, origin).searchParams.get("request")!;
    const browser = /opensteer_mcp_browser=([A-Za-z0-9_-]{43})/.exec(
      String(begin.headers["set-cookie"]),
    )![1]!;
    const command = {
      type: "connection.authorize",
      requestId,
      idempotencyKey: "deny",
      decision: { kind: "deny" },
    };
    expect(
      (
        await injectRpcRequest(f.app, "commands.dispatch", command, {
          host: f.headers.host,
          origin,
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await injectRpcRequest(f.app, "commands.dispatch", command, {
          ...f.headers,
          origin: "https://evil.example",
        })
      ).statusCode,
    ).toBe(403);
    // Before an answer, the starting browser is told to approve first.
    expect((await f.complete(requestId, browser)).statusCode).toBe(403);
    const denied = await injectRpcRequest(f.app, "commands.dispatch", command, f.headers);
    // Denying needs no code, and the answer goes back only to the browser that started it.
    expect(denied.statusCode, denied.body).toBe(200);
    expect((await f.complete(requestId, null)).headers.location).toBeUndefined();
    const complete = await f.complete(requestId, browser);
    expect(new URL(complete.headers.location!).searchParams.get("error")).toBe("access_denied");
    expect(await f.connections.list(f.owner.user.id)).toEqual([]);
    expect(
      await agentAccessNotices(f.database, f.owner.user.id, new Date(f.now())).execute(),
    ).toEqual([]);
  });

  it("requires the personal owner and refuses a disabled owner's credential", async () => {
    const f = await fixture();
    const grant = await f.authorize("auto");
    const token = (await f.exchange(grant)).json().access_token as string;
    const caller = await f.oauth.authenticator.authenticate(token);
    const other = await f.store.createUser("Other");
    await expect(f.connections.list(other)).rejects.toMatchObject({ code: "forbidden" });
    await expect(f.connections.revoke(other, caller.connectionId)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(f.oauth.authenticator.authenticate(token)).resolves.toMatchObject({
      connectionId: caller.connectionId,
    });
    await f.database
      .updateTable("users")
      .set({ disabledAt: new Date(f.now()) })
      .where("id", "=", f.owner.user.id)
      .execute();
    await expect(f.oauth.authenticator.authenticate(token)).rejects.toMatchObject({
      code: "unauthorized",
    });
  });

  it("stores evidence verified by origin, and ignores any statement a platform would have sent", async () => {
    const directory: AgentDirectoryDocument = {
      revision: 3,
      issuedAt: new Date().toISOString(),
      entries: [{ id: "agentpay", displayName: "AgentPay", origins: ["https://agentpay.example"] }],
    };
    const f = await fixture({ directory });
    const platform = "https://agentpay.example/oauth/callback";
    const read = async (requestId: string) =>
      (
        await injectRpcRequest(f.app, "connections.authorization.get", { requestId }, f.headers)
      ).json().data;
    const verified = await f.begin({ redirect: platform });
    expect(await read(verified.requestId)).toMatchObject({
      identityAtConsent: {
        kind: "verified",
        directoryId: "agentpay",
        directoryRevision: 3,
      },
      identity: {
        evidenceKind: "verified",
        heading: "AgentPay",
        detail: "https://agentpay.example",
        verified: true,
        origins: [{ role: "verified", origin: "https://agentpay.example" }],
        warning: "Only allow this if you started it yourself.",
      },
    });
    // A statement from an embedding product means nothing: the origin alone verifies. These
    // probes start elsewhere, so the first sign-in, approved below, is not one their address
    // replaces (`maximumPendingPerAddress`).
    const elsewhere = "192.0.2.20";
    const withStatement = await f.begin({
      redirect: platform,
      parameters: { opensteer_embedder_assertion: "a.b.c" },
      remoteAddress: elsewhere,
    });
    expect((await read(withStatement.requestId)).identity).toMatchObject({
      evidenceKind: "verified",
      heading: "AgentPay",
      verified: true,
    });
    expect(
      (
        await read(
          (await f.begin({ redirect: "https://unknown.example/cb", remoteAddress: elsewhere }))
            .requestId,
        )
      ).identity,
    ).toMatchObject({
      evidenceKind: "unverified",
      heading: "Test agent",
      detail: "https://unknown.example",
      verified: false,
      selfAsserted: true,
    });
    expect(
      (await read((await f.begin({ remoteAddress: elsewhere })).requestId)).identity,
    ).toMatchObject({
      evidenceKind: "unverified",
      detail: "an app on a computer",
      origins: [],
    });

    // What the person was shown is kept on the connection and listed with it.
    const approval = await injectRpcRequest(
      f.app,
      "commands.dispatch",
      {
        type: "connection.authorize",
        requestId: verified.requestId,
        idempotencyKey: "verified-consent",
        decision: allowWith(everythingAgentGrant, {
          label: "AgentPay",
          confirmationCode: await f.codeOf(verified.requestId),
        }),
      },
      f.headers,
    );
    expect(approval.statusCode, approval.body).toBe(200);
    await f.finish(verified);
    const listed = (await injectRpcRequest(f.app, "connections.list", {}, f.headers)).json().data
      .connections;
    expect(listed).toMatchObject([
      {
        label: "AgentPay",
        identityAtConsent: { kind: "verified", origin: "https://agentpay.example" },
        identity: { heading: "AgentPay" },
      },
    ]);
  });
  async function verifiedDirectoryFixture() {
    const callback = "https://platform.example/callback";
    const document: AgentDirectoryDocument = {
      revision: 1,
      issuedAt: new Date().toISOString(),
      entries: [{ id: "platform", displayName: "Platform", origins: ["https://platform.example"] }],
    };
    const f = await fixture({ directory: document });
    await f.connections.acceptDirectory(testDirectoryIssuer, document);
    const withoutPlatform = { ...document, revision: 2, entries: [] };
    return {
      ...f,
      callback,
      document,
      withoutPlatform,
      accept: async (next: AgentDirectoryDocument) => {
        const accepted = await f.connections.acceptDirectory(testDirectoryIssuer, next);
        f.setDirectory(accepted);
        return accepted;
      },
      read: async (requestId: string) => {
        const result = await injectRpcRequest(
          f.app,
          "connections.authorization.get",
          { requestId },
          f.headers,
        );
        expect(result.statusCode, result.body).toBe(200);
        return result.json().data;
      },
      approve: async (requestId: string, verificationSnapshot: string) =>
        injectRpcRequest(
          f.app,
          "commands.dispatch",
          {
            type: "connection.authorize",
            requestId,
            idempotencyKey: randomUUID(),
            decision: allowWith(everythingAgentGrant, {
              label: "My agent",
              verificationSnapshot,
              confirmationCode: await f.codeOf(requestId),
            }),
          },
          f.headers,
        ),
    };
  }

  it("withdraws a listed connection when a higher revision no longer lists its origin", async () => {
    const f = await verifiedDirectoryFixture();
    const approved = await f.authorize("approval-required", { redirect: f.callback });
    expect((await f.exchange(approved)).statusCode).toBe(200);
    expect(approved.consent.identityAtConsent).toMatchObject({
      kind: "verified",
      directoryRevision: 1,
    });
    f.setNow(f.now() + 1_000);
    const next = {
      ...f.document,
      revision: 2,
      issuedAt: new Date(f.now()).toISOString(),
      entries: [{ id: "platform", displayName: "Platform", origins: ["https://other.example"] }],
    };
    expect(await f.accept(next)).toEqual(next);
    const result = await injectRpcRequest(f.app, "connections.list", {}, f.headers);
    expect(result.json().data.connections).toMatchObject([
      {
        identityAtConsent: approved.consent.identityAtConsent,
        verificationWithdrawnAt: new Date(f.now()).toISOString(),
      },
    ]);
  });

  it("shows pending consent as unverified when the directory changes before it is read", async () => {
    const f = await verifiedDirectoryFixture();
    const pending = await f.begin({ redirect: f.callback });
    await f.accept(f.withoutPlatform);
    const read = await f.read(pending.requestId);
    expect(read.identity).toMatchObject({ evidenceKind: "unverified", verified: false });
    const approved = await f.approve(pending.requestId, read.verificationSnapshot);
    expect(approved.statusCode, approved.body).toBe(200);
    await f.finish(pending);
    const list = await injectRpcRequest(f.app, "connections.list", {}, f.headers);
    expect(
      list
        .json()
        .data.connections.map(
          (connection: { identityAtConsent: unknown }) => connection.identityAtConsent,
        ),
    ).toMatchObject([{ kind: "unverified" }]);
    expect(list.json().data.connections[0].verificationWithdrawnAt).toBeUndefined();
  });

  it("refuses the shown verification at approval after a withdrawal, even if another tab reads again", async () => {
    const f = await verifiedDirectoryFixture();
    const pending = await f.begin({ redirect: f.callback });
    const before = await f.read(pending.requestId);
    expect(before.identity.verified).toBe(true);
    // The persisted acceptance can win while the process still holds the prior copy.
    await f.connections.acceptDirectory(testDirectoryIssuer, f.withoutPlatform);
    const during = await f.approve(pending.requestId, before.verificationSnapshot);
    expect(during.statusCode).not.toBe(200);
    expect(during.body).toContain("consent-verification-changed");
    f.setDirectory(f.withoutPlatform);
    const after = await f.read(pending.requestId);
    expect(after.identity.verified).toBe(false);
    expect(after.verificationSnapshot).not.toBe(before.verificationSnapshot);
    const stale = await f.approve(pending.requestId, before.verificationSnapshot);
    expect(stale.statusCode).not.toBe(200);
    expect(stale.body).toContain("consent-verification-changed");
    expect((await f.connections.list(f.owner.user.id)).length).toBe(0);
    const fresh = await f.approve(pending.requestId, after.verificationSnapshot);
    expect(fresh.statusCode, fresh.body).toBe(200);
    await f.finish(pending);
    const [connection] = await f.connections.list(f.owner.user.id);
    expect(connection?.identityAtConsent?.kind).toBe("unverified");
    expect(connection?.verificationWithdrawnAt).toBeUndefined();
  });

  it("keeps the accepted revision and first withdrawal across a cache restart", async () => {
    const account = "https://accounts.example.test";
    const platform = {
      id: "platform",
      displayName: "Platform",
      origins: ["https://platform.example"],
    };
    const document = { revision: 3, issuedAt: new Date().toISOString(), entries: [platform] };
    const f = await fixture({ directory: document });
    const approved = await f.authorize("approval-required", {
      redirect: "https://platform.example/cb",
    });
    expect((await f.exchange(approved)).statusCode).toBe(200);
    expect(approved.consent.identityAtConsent).toMatchObject({
      kind: "verified",
      directoryRevision: 3,
    });

    const { publicKey, privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519" });
    const jwk = { ...(await exportJWK(publicKey)), alg: "EdDSA", kid: "account" };
    let served = document;
    let unavailable = false;
    const makeCache = () =>
      new AgentDirectoryCache({
        issuer: new URL(account),
        now: f.now,
        refreshIntervalMs: 0,
        storage: {
          load: (issuer) => f.connections.loadDirectory(issuer),
          accept: (issuer, incoming) => f.connections.acceptDirectory(issuer, incoming),
        },
        fetch: async (input) => {
          if (unavailable) return new Response(null, { status: 503 });
          if (String(input) === account + "/api/auth/jwks") return Response.json({ keys: [jwk] });
          expect(String(input)).toBe(account + agentDirectoryPath);
          return Response.json({
            assertion: await new SignJWT({
              ...served,
              tokenUse: agentDirectoryTokenUse,
              iss: account,
              iat: Math.floor(Date.parse(served.issuedAt) / 1000),
            })
              .setProtectedHeader({ alg: "EdDSA", kid: "account", typ: agentDirectoryJwtTyp })
              .sign(privateKey),
          });
        },
      });
    const list = async () =>
      (await injectRpcRequest(f.app, "connections.list", {}, f.headers)).json().data.connections[0];
    const initial = makeCache();
    await initial.start();
    await initial.refresh();
    expect(await f.connections.loadDirectory(account)).toEqual(document);
    expect((await list()).verificationWithdrawnAt).toBeUndefined();
    initial.close();

    const resumed = makeCache();
    served = { ...document, revision: 2 };
    await resumed.start();
    expect(resumed.current()).toEqual(document);
    await resumed.refresh();
    expect(resumed.current()).toEqual(document);
    served = { ...document, entries: [], issuedAt: new Date(f.now() + 1).toISOString() };
    await resumed.refresh();
    expect(resumed.current()).toEqual(document);
    const renewal = { ...document, issuedAt: served.issuedAt };
    served = renewal;
    await resumed.refresh();
    expect(resumed.current()).toEqual(renewal);
    served = document;
    await resumed.refresh();
    expect(resumed.current()).toEqual(renewal);
    expect((await list()).verificationWithdrawnAt).toBeUndefined();

    f.setNow(f.now() + 1_000);
    served = { revision: 4, issuedAt: new Date(f.now()).toISOString(), entries: [] };
    await resumed.refresh();
    const withdrawnAt = new Date(f.now()).toISOString();
    expect(await list()).toMatchObject({
      verificationWithdrawnAt: withdrawnAt,
      identityAtConsent: approved.consent.identityAtConsent,
      state: "active",
    });
    f.setNow(f.now() + 1_000);
    unavailable = true;
    await resumed.refresh();
    expect((await list()).verificationWithdrawnAt).toBe(withdrawnAt);
    unavailable = false;
    served = { revision: 5, issuedAt: new Date(f.now()).toISOString(), entries: [] };
    await resumed.refresh();
    expect((await list()).verificationWithdrawnAt).toBe(withdrawnAt);

    f.setNow(f.now() + 1_000);
    served = { revision: 6, issuedAt: new Date(f.now()).toISOString(), entries: [platform] };
    await resumed.refresh();
    expect((await list()).verificationWithdrawnAt).toBe(withdrawnAt);
    expect(await f.connections.loadDirectory(account)).toEqual(served);
    resumed.close();
  });

  it("sanitizes the client's own name and identifies only the callback that receives the code", async () => {
    const known = "https://platform.example/ready";
    const unknown = "https://unknown.example/return";
    const f = await fixture({
      directory: {
        revision: 1,
        issuedAt: new Date().toISOString(),
        entries: [{ id: "platform", displayName: "Platform", origins: [new URL(known).origin] }],
      },
    });
    const register = (name: string) =>
      f.app.inject({
        method: "POST",
        url: `${mcpIssuerPath}/register`,
        headers: f.headers,
        payload: { client_name: name, redirect_uris: [known, unknown] },
      });
    expect((await register("\u202E\u0008")).statusCode).toBe(400);
    const registration = await register("  Test   \u202Eagent\u2028\u0008  ");
    expect(registration.statusCode).toBe(201);
    expect(registration.json().client_name).toBe("Test agent");
    const clientId = registration.json().client_id;
    for (const [redirect, kind] of [
      [unknown, "unverified"],
      [known, "verified"],
    ] as const) {
      const result = await f.authorize("approval-required", { clientId, redirect });
      expect(result.consent.clientName).toBe("Test agent");
      expect(result.consent.identity.evidenceKind).toBe(kind);
      expect(result.redirect.origin + result.redirect.pathname).toBe(redirect);
      expect(result.code).toBeTruthy();
    }
  });

  it("tells a consent that was already answered from one that expired", async () => {
    const f = await fixture();
    const read = (requestId: string) =>
      injectRpcRequest(f.app, "connections.authorization.get", { requestId }, f.headers);
    // Answered and sent back to the agent, which spent its code.
    const sent = await f.authorize();
    expect((await f.exchange(sent)).statusCode).toBe(200);
    const answered = await read(sent.requestId);
    expect(answered.statusCode).not.toBe(200);
    expect(answered.body).toContain("consent-answered");
    expect(answered.body).toContain("This agent connection request was already answered.");
    const { requestId } = await f.begin();
    f.setNow(f.now() + 11 * 60_000);
    const expired = await read(requestId);
    expect(expired.statusCode).not.toBe(200);
    expect(expired.body).toContain("consent-expired");
    expect(expired.body).toContain("expired. Start again from the agent.");
  });

  it("refuses an approval that names no grant, and gives the agent nothing", async () => {
    const f = await fixture();
    const { requestId } = await f.begin();
    const { grant: _grant, ...decision } = allowWith(everythingAgentGrant, {
      confirmationCode: await f.codeOf(requestId),
    });
    const refused = await injectRpcRequest(
      f.app,
      "commands.dispatch",
      { type: "connection.authorize", requestId, idempotencyKey: "no-grant", decision },
      f.headers,
    );
    expect(refused.statusCode, refused.body).toBe(400);
    expect(await f.database.selectFrom("agentConnections").select("id").execute()).toEqual([]);
    // It still waits for the person's answer.
    expect((await f.status(requestId)).json()).toMatchObject({ status: "waiting" });
  });

  it("checks consent before ordering a hosted browser and replays without another order", async () => {
    const orders: string[] = [];
    let profileId: BrowserProfileId | null = null;
    const f = await fixture({
      makeHostedProfile: async (key) => {
        orders.push(key);
        if (orders.length === 1) throw new Error("Order response lost");
        return profileId;
      },
    });
    const ownerId = f.owner.user.id;
    const homeRunnerId = await f.enrollBrowserRunner(ownerId, "Computer");
    const command = {
      type: "connection.token.create" as const,
      label: "Helper",
      grant: { scope: "selected" as const, tasks: false, resources: [] },
      accessMode: "approval-required" as const,
      newBrowser: { homeRunnerId },
      idempotencyKey: "hosted-consent",
    };
    await expect(f.oauth.createToken(createId("user"), command)).rejects.toThrow();
    const reserved = await f.store.ensureEngineSignInProfile({
      ownerId,
      runnerId: homeRunnerId,
      name: "Sign-in",
    });
    const invalid = {
      ...command.grant,
      resources: [{ kind: "browser-profile" as const, profileId: reserved.id }],
    };
    await expect(
      f.oauth.createToken(ownerId, { ...command, grant: invalid }),
    ).rejects.toMatchObject({ reason: "engine-sign-in-profile" });
    const { requestId } = await f.begin();
    const denied = await injectRpcRequest(
      f.app,
      "commands.dispatch",
      {
        type: "connection.authorize",
        requestId,
        idempotencyKey: "invalid-consent",
        decision: {
          ...allowWith(invalid, {
            label: command.label,
            confirmationCode: await f.codeOf(requestId),
          }),
          newBrowser: command.newBrowser,
        },
      },
      f.headers,
    );
    expect(denied.body).toContain("engine-sign-in-profile");
    expect(orders).toEqual([]);
    profileId = (
      await f.store.createBrowserProfile({
        ownerId,
        homeRunnerId,
        name: "Ordered",
        idempotencyKey: "ordered",
      })
    ).id;
    await expect(f.oauth.createToken(ownerId, command)).rejects.toThrow("Order response lost");
    const first = await f.oauth.createToken(ownerId, command);
    expect(first.connection.grant).toMatchObject({
      resources: [{ kind: "browser-profile", profileId }],
    });
    expect(await f.oauth.createToken(ownerId, command)).toEqual(first);
    await expect(
      f.oauth.createToken(ownerId, { ...command, label: "Different" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(orders).toEqual([expect.any(String), orders[0]]);
    expect(
      await f.database
        .selectFrom("browserProfiles")
        .select("madeForConnectionId")
        .where("id", "=", profileId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ madeForConnectionId: null });
  });

  it("creates a distinct empty browser with each consent, including token consent", async () => {
    const f = await fixture();
    const homeRunnerId = await f.enrollBrowserRunner(f.owner.user.id, "Computer");
    const begun = await f.begin();
    const { requestId } = begun;
    const grant = { scope: "selected" as const, tasks: false, resources: [] };
    const newBrowser = { homeRunnerId };
    const approval = await injectRpcRequest(
      f.app,
      "commands.dispatch",
      {
        type: "connection.authorize",
        requestId,
        idempotencyKey: "new-browser",
        decision: {
          ...allowWith(grant, { label: "Helper", confirmationCode: await f.codeOf(requestId) }),
          newBrowser,
          sawSignInWarning: true,
        },
      },
      f.headers,
    );
    expect(approval.statusCode, approval.body).toBe(200);
    await f.finish(begun);
    const token = await injectRpcRequest(
      f.app,
      "commands.dispatch",
      {
        type: "connection.token.create",
        label: "Helper",
        grant,
        newBrowser,
        sawSignInWarning: true,
        accessMode: "approval-required",
        idempotencyKey: "new-token-browser",
      },
      f.headers,
    );
    expect(token.statusCode, token.body).toBe(200);
    const rows = await f.database
      .selectFrom("browserProfiles")
      .innerJoin("agentConnections", "agentConnections.id", "browserProfiles.madeForConnectionId")
      .select([
        "browserProfiles.id",
        "browserProfiles.initialized",
        "agentConnections.grant",
        "agentConnections.consentVersion",
        "agentConnections.credential",
      ])
      .execute();
    expect(rows.map((r) => r.credential).sort()).toEqual(["oauth", "token"]);
    for (const row of rows) {
      expect(row.initialized).toBe(false);
      expect(row.consentVersion).toBe(3);
      expect(row.grant).toMatchObject({
        scope: "selected",
        resources: [{ kind: "browser-profile", profileId: row.id }],
      });
    }
  });
  it("keeps the AI engine sign-in profile out of a selected grant, at consent and on edit", async () => {
    const f = await fixture();
    const ownerId = f.owner.user.id;
    const runnerId = await f.enrollBrowserRunner(ownerId, "Browser");
    const signIn = await f.store.ensureEngineSignInProfile({
      ownerId,
      runnerId,
      name: "AI engine sign-in",
    });
    const shopping = await f.store.createBrowserProfile({
      ownerId,
      name: "Shopping",
      idempotencyKey: "profile:Shopping",
      homeRunnerId: runnerId,
    });
    const selected = (profileId: string) => ({
      scope: "selected" as const,
      tasks: false,
      resources: [{ kind: "browser-profile" as const, profileId }],
    });
    const begun = await f.begin();
    const { requestId } = begun;
    const confirmationCode = await f.codeOf(requestId);
    const approve = (key: string, grant: unknown) =>
      injectRpcRequest(
        f.app,
        "commands.dispatch",
        {
          type: "connection.authorize",
          requestId,
          idempotencyKey: key,
          decision: allowWith(grant as AgentGrant, {
            label: "My agent",
            accessMode: "auto",
            confirmationCode,
          }),
        },
        f.headers,
      );
    const refused = await approve("with-sign-in", selected(signIn.id));
    expect(refused.statusCode).not.toBe(200);
    expect(refused.body).toContain("engine-sign-in-profile");
    expect(await f.database.selectFrom("agentConnections").select("id").execute()).toEqual([]);
    const approved = await approve("without-sign-in", selected(shopping.id));
    expect(approved.statusCode, approved.body).toBe(200);
    await f.finish(begun);
    const { id } = await f.database
      .selectFrom("agentConnections")
      .select("id")
      .executeTakeFirstOrThrow();
    const update = (key: string, grant: unknown) =>
      injectRpcRequest(
        f.app,
        "commands.dispatch",
        {
          type: "connection.update",
          connectionId: id,
          expectedRevision: 1,
          idempotencyKey: key,
          grant,
        },
        f.headers,
      );
    const widened = await update("add-sign-in", {
      ...selected(shopping.id),
      resources: [...selected(shopping.id).resources, ...selected(signIn.id).resources],
    });
    expect(widened.statusCode).not.toBe(200);
    expect(widened.body).toContain("engine-sign-in-profile");
    // `everything` is the person's whole authority, so it still reaches that profile.
    const everything = await update("everything", { scope: "everything" });
    expect(everything.statusCode, everything.body).toBe(200);
    // Its answer is the connection as the list draws it, who it is included; the list adds what
    // the agent last did (nothing yet).
    const listed = await injectRpcRequest(f.app, "connections.list", {}, f.headers);
    const row = listed
      .json()
      .data.connections.find((connection: { readonly id: string }) => connection.id === id);
    expect(row.identity).toBeDefined();
    expect({ ...everything.json().data.connection, latestOperation: null, tasks: [] }).toEqual(row);
  });

  it("refreshes with rotation; a retry within 30 seconds gets the same pair; reuse disconnects as the person's Disconnect does", async () => {
    const f = await fixture();
    const signed = await f.connect();
    const first = await f.refresh({ refreshToken: signed.refreshToken, clientId: signed.clientId });
    expect(first.statusCode, first.body).toBe(200);
    const rotated = first.json() as { access_token: string; refresh_token: string };
    expect(rotated).toMatchObject({ expires_in: 3600, scope: "opensteer offline_access" });
    expect(rotated.access_token).not.toBe(signed.accessToken);
    expect(rotated.refresh_token).not.toBe(signed.refreshToken);
    // What a call admitted with it is held to is the connection's idle deadline, never the
    // access token's hour: the MCP gateway never ends a call when a token rolls over.
    await expect(f.oauth.authenticator.authenticate(rotated.access_token)).resolves.toMatchObject({
      connectionId: signed.connectionId,
      expiresAt: f.now() + 90 * 24 * 60 * 60_000,
    });
    // The answer was lost: the same refresh again is given the very same pair.
    f.setNow(f.now() + 10_000);
    const retried = await f.refresh({
      refreshToken: signed.refreshToken,
      clientId: signed.clientId,
    });
    expect(retried.json()).toEqual(first.json());
    const stranger = await f.app.inject({
      method: "POST",
      url: `${mcpIssuerPath}/register`,
      headers: f.headers,
      payload: { client_name: "Another agent", redirect_uris: [redirectUri] },
    });
    // A retry is held to everything a refresh is: from another validly signed client, for a
    // connection past its idle deadline, or for an owner who may not act, it gets nothing, and
    // ends nothing.
    const retry = (clientId = signed.clientId) =>
      f.refresh({ refreshToken: signed.refreshToken, clientId });
    expect((await retry(stranger.json().client_id)).json()).toEqual({ error: "invalid_grant" });
    const deadline = await f.database
      .selectFrom("agentConnections")
      .select("expiresAt")
      .where("id", "=", signed.connectionId)
      .executeTakeFirstOrThrow();
    await f.database
      .updateTable("agentConnections")
      .set({ expiresAt: new Date(f.now() - 1) })
      .where("id", "=", signed.connectionId)
      .execute();
    expect((await retry()).json()).toEqual({ error: "invalid_grant" });
    await f.database
      .updateTable("agentConnections")
      .set({ expiresAt: deadline.expiresAt })
      .where("id", "=", signed.connectionId)
      .execute();
    await f.database
      .updateTable("users")
      .set({ disabledAt: new Date(f.now()) })
      .where("id", "=", f.owner.user.id)
      .execute();
    expect((await retry()).json()).toEqual({ error: "invalid_grant" });
    await f.database
      .updateTable("users")
      .set({ disabledAt: null })
      .where("id", "=", f.owner.user.id)
      .execute();
    expect(f.revocations).toEqual([]);
    expect((await retry()).json()).toEqual(first.json());
    // A refresh is bound to its client and to the route it was issued on.
    const otherClient = await f.connect();
    expect(
      (
        await f.refresh({
          refreshToken: rotated.refresh_token,
          clientId: stranger.json().client_id,
        })
      ).json(),
    ).toEqual({ error: "invalid_grant" });
    expect(
      (
        await f.refresh(
          { refreshToken: rotated.refresh_token, clientId: signed.clientId },
          { resource: "https://other.example/internal/v1/mcp" },
        )
      ).json(),
    ).toEqual({ error: "invalid_target" });
    expect(f.revocations).toEqual([]);
    // Past the retry window, the old token again is someone else's copy.
    f.setNow(f.now() + 30_000);
    const reused = await f.refresh({
      refreshToken: signed.refreshToken,
      clientId: signed.clientId,
    });
    expect(reused.json()).toEqual({ error: "invalid_grant" });
    expect(f.revocations).toMatchObject([
      { userId: f.owner.user.id, connectionId: signed.connectionId },
    ]);
    await f.revocations[0]!.cleaned;
    // The Disconnect set ran for it: its lineage closed, and its cleanup is recorded complete.
    expect(f.closedLineages).toContain(signed.connectionId);
    const row = await f.database
      .selectFrom("agentConnections")
      .select(["revokedAt", "revokedCause", "cleanupReason", "cleanupCompletedAt"])
      .where("id", "=", signed.connectionId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      revokedAt: expect.any(Date),
      revokedCause: "token-reuse",
      cleanupReason: "revoked",
      cleanupCompletedAt: expect.any(Date),
    });
    await expect(f.oauth.authenticator.authenticate(rotated.access_token)).rejects.toMatchObject({
      code: "unauthorized",
    });
    const listed = await injectRpcRequest(f.app, "connections.list", {}, f.headers);
    expect(listed.json().data.endedConnections).toContainEqual(
      expect.objectContaining({ id: signed.connectionId, revokedCause: "token-reuse" }),
    );
    // Its holder's later refresh finds nothing; the other client's connection is untouched.
    expect(
      (await f.refresh({ refreshToken: rotated.refresh_token, clientId: signed.clientId })).json(),
    ).toEqual({ error: "invalid_grant" });
    await expect(
      f.oauth.authenticator.authenticate(otherClient.accessToken),
    ).resolves.toMatchObject({ connectionId: otherClient.connectionId });
  });

  it("binds a sign-in to the browser that started it: a request id alone reads nothing and gets no code", async () => {
    const f = await fixture();
    const begun = await f.begin();
    const authorize = await f.request();
    const cookie = String(authorize.authorization.headers["set-cookie"]);
    // It lasts as long as its sign-in can still be finished: ten minutes waiting, then two more.
    expect(cookie).toMatch(
      /^opensteer_mcp_browser=[A-Za-z0-9_-]{43}; Path=\/oauth\/mcp; Max-Age=720; HttpOnly; SameSite=Lax$/u,
    );
    // Over HTTPS (Remote access) it is a __Host- cookie: Secure, for the whole host, no Domain.
    f.setRemoteOrigin("https://home.connect.example");
    const remote = { host: "home.connect.example", "x-forwarded-proto": "https" };
    const registered = await f.app.inject({
      method: "POST",
      url: `${mcpIssuerPath}/register`,
      headers: remote,
      payload: { client_name: "Remote agent", redirect_uris: ["https://agent.example/cb"] },
    });
    const secure = await f.app.inject({
      method: "GET",
      url: `${mcpIssuerPath}/authorize?${new URLSearchParams({
        client_id: registered.json().client_id,
        response_type: "code",
        redirect_uri: "https://agent.example/cb",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
      })}`,
      headers: remote,
    });
    expect(secure.statusCode, secure.body).toBe(303);
    expect(String(secure.headers["set-cookie"])).toMatch(
      /^__Host-opensteer_mcp_browser=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=720; HttpOnly; SameSite=Lax; Secure$/u,
    );
    // There, status reads the __Host- cookie alone: the same value under the plain name is no
    // binding, and on the loopback origin the __Host- name is none either.
    const remoteId = new URL(secure.headers.location!, origin).searchParams.get("request")!;
    const remoteBinding = /=([A-Za-z0-9_-]{43});/u.exec(String(secure.headers["set-cookie"]))![1]!;
    const remoteStatus = (cookieName: string) =>
      f.app.inject({
        method: "GET",
        url: `${mcpIssuerPath}/status?request=${remoteId}`,
        headers: { ...remote, cookie: `${cookieName}=${remoteBinding}` },
      });
    expect((await remoteStatus(mcpSecureBrowserCookie)).json()).toMatchObject({
      status: "waiting",
    });
    expect((await remoteStatus(mcpBrowserCookie)).json()).toEqual({ status: "expired" });
    const loopbackHost = await f.app.inject({
      method: "GET",
      url: `${mcpIssuerPath}/status?request=${begun.requestId}`,
      headers: { host: f.headers.host, cookie: `${mcpSecureBrowserCookie}=${begun.browser}` },
    });
    expect(loopbackHost.json()).toEqual({ status: "expired" });
    // Without the cookie, or with another browser's, status and completion learn nothing.
    const other = authorize.authorization.headers["set-cookie"]!.toString().split(/[=;]/u)[1]!;
    for (const browser of [null, other, "x".repeat(43)]) {
      const read = await f.status(begun.requestId, { browser });
      expect(read.json()).toEqual({ status: "expired" });
      expect(read.body).not.toMatch(/\d{6}/u);
    }
    const unknown = await f.status("u".repeat(43), { browser: begun.browser });
    expect(unknown.json()).toEqual({ status: "expired" });
    // The starting browser reads its code while it waits.
    const waiting = await f.status(begun.requestId);
    expect(waiting.json()).toMatchObject({
      status: "waiting",
      code: expect.stringMatching(/^\d{6}$/u),
    });
    const code = waiting.json().code as string;
    const approval = await injectRpcRequest(
      f.app,
      "commands.dispatch",
      {
        type: "connection.authorize",
        requestId: begun.requestId,
        idempotencyKey: "approve",
        decision: allowWith(everythingAgentGrant, { confirmationCode: code }),
      },
      f.headers,
    );
    expect(approval.statusCode, approval.body).toBe(200);
    // Approved: still nothing for a request id alone, while its browser finishes it.
    for (const browser of [null, other]) {
      const completed = await f.complete(begun.requestId, browser);
      expect(completed.statusCode).toBe(400);
      expect(completed.headers.location).toBeUndefined();
      expect((await f.status(begun.requestId, { browser })).json()).toEqual({ status: "expired" });
    }
    expect((await f.status(begun.requestId)).json()).toEqual({
      status: "decided",
      completionPath: `${mcpIssuerPath}/complete?request=${begun.requestId}`,
    });
    // The completion is minted once: the same browser opening it again gets the same code.
    const once = await f.complete(begun.requestId);
    const twice = await f.complete(begun.requestId);
    expect(once.statusCode).toBe(303);
    expect(twice.headers.location).toBe(once.headers.location);
    const issued = new URL(once.headers.location!).searchParams.get("code")!;
    expect((await f.exchange({ code: issued, clientId: begun.clientId })).statusCode).toBe(200);
    // Spent: the sign-in is gone, and reads answered.
    expect((await f.complete(begun.requestId)).headers.location).toBeUndefined();
    expect(
      (
        await injectRpcRequest(
          f.app,
          "connections.authorization.get",
          { requestId: begun.requestId },
          f.headers,
        )
      ).body,
    ).toContain("consent-answered");
  });

  it("needs the code to approve from another device, never says it over the Host API, and ends the sign-in after five wrong codes", async () => {
    const f = await fixture();
    const begun = await f.begin();
    const code = await f.codeOf(begun.requestId);
    const approve = (key: string, confirmationCode?: string) =>
      injectRpcRequest(
        f.app,
        "commands.dispatch",
        {
          type: "connection.authorize",
          requestId: begun.requestId,
          idempotencyKey: key,
          decision: allowWith(
            everythingAgentGrant,
            confirmationCode === undefined ? {} : { confirmationCode },
          ),
        },
        f.headers,
      );
    const read = await injectRpcRequest(
      f.app,
      "connections.authorization.get",
      { requestId: begun.requestId },
      f.headers,
    );
    const listed = await injectRpcRequest(f.app, "connections.authorizations.list", {}, f.headers);
    expect(listed.json().data.authorizations).toMatchObject([
      { requestId: begun.requestId, expected: false, createdAt: expect.any(String) },
    ]);
    for (const response of [read, listed]) {
      expect(response.statusCode, response.body).toBe(200);
      expect(response.body).not.toContain(code);
    }
    const missing = await approve("none");
    expect(missing.body).toContain("consent-code-required");
    const wrong = code === "000000" ? "000001" : "000000";
    for (let attempt = 1; attempt <= 4; attempt++) {
      const refused = await approve(`wrong-${attempt}`, wrong);
      expect(refused.body).toContain("consent-code-mismatch");
      expect(refused.body).not.toContain(code);
    }
    expect(await f.connections.list(f.owner.user.id, { includeRevoked: true })).toEqual([]);
    const fifth = await approve("wrong-5", wrong);
    expect(fifth.statusCode).toBe(404);
    // Ended: even the right code finds nothing, and the starting page reads it expired.
    expect((await approve("late", code)).statusCode).toBe(404);
    expect((await f.status(begun.requestId)).json()).toEqual({ status: "expired" });
    expect((await f.database.selectFrom("agentConnections").select("id").execute()).length).toBe(0);
    // Denying never needs it.
    const denying = await f.begin();
    const denied = await injectRpcRequest(
      f.app,
      "commands.dispatch",
      {
        type: "connection.authorize",
        requestId: denying.requestId,
        idempotencyKey: "deny",
        decision: { kind: "deny" },
      },
      f.headers,
    );
    expect(denied.statusCode, denied.body).toBe(200);
    // The pending list is the owner's alone.
    expect(
      (
        await injectRpcRequest(
          f.app,
          "connections.authorizations.list",
          {},
          {
            host: f.headers.host,
            origin,
          },
        )
      ).statusCode,
    ).toBe(401);
  });

  it("lets the starting page wait for the answer given on another device, with bounded waiters", async () => {
    const f = await fixture();
    const begun = await f.begin();
    const code = await f.codeOf(begun.requestId);
    const waiting = f.status(begun.requestId, { wait: true });
    await expect.poll(() => f.oauth.heldStatusRequests).toBe(1);
    const approval = await injectRpcRequest(
      f.app,
      "commands.dispatch",
      {
        type: "connection.authorize",
        requestId: begun.requestId,
        idempotencyKey: "phone",
        decision: allowWith(everythingAgentGrant, { confirmationCode: code }),
      },
      f.headers,
    );
    expect(approval.statusCode, approval.body).toBe(200);
    expect((await waiting).json()).toMatchObject({ status: "decided" });
    // A request held by its most waiters refuses one more, rather than queueing without end.
    const other = await f.begin();
    const held = [1, 2, 3, 4].map(() => f.status(other.requestId, { wait: true }));
    await expect.poll(() => f.oauth.heldStatusRequests).toBe(4);
    expect((await f.status(other.requestId, { wait: true })).statusCode).toBe(429);
    for (const response of await Promise.all(held))
      expect(response.json()).toMatchObject({ status: "waiting" });
  });

  it("marks a sign-in expected only when it is verified as the agent the person chose and is the only one since", async () => {
    const directory: AgentDirectoryDocument = {
      revision: 1,
      issuedAt: new Date().toISOString(),
      entries: [{ id: "platform", displayName: "Platform", origins: ["https://platform.example"] }],
    };
    const f = await fixture({ directory });
    const callback = "https://platform.example/cb";
    const intent = (agent: string) =>
      injectRpcRequest(
        f.app,
        "commands.dispatch",
        { type: "connection.intent.create", agent, idempotencyKey: randomUUID() },
        f.headers,
      );
    const pending = async () =>
      (await injectRpcRequest(f.app, "connections.authorizations.list", {}, f.headers)).json().data
        .authorizations as { requestId: string; expected: boolean }[];
    const expectedOf = async (requestId: string) =>
      (await pending()).find((entry) => entry.requestId === requestId)?.expected;
    // Before any intent, nothing is expected; one that arrived before the intent never is.
    const early = await f.begin({ redirect: callback });
    expect(await expectedOf(early.requestId)).toBe(false);
    const made = await intent("platform");
    expect(made.statusCode, made.body).toBe(200);
    expect(made.json().data).toMatchObject({
      type: "connection.intent.create",
      expiresAt: expect.any(String),
    });
    expect(await expectedOf(early.requestId)).toBe(false);
    // Unverified, the same agent's name or not, is never expected.
    const unverified = await f.begin({ redirect: "https://unknown.example/cb" });
    expect(await expectedOf(unverified.requestId)).toBe(false);
    const one = await f.begin({ redirect: callback });
    expect(await expectedOf(one.requestId)).toBe(true);
    // A second arrival for that agent: neither is expected any more.
    const two = await f.begin({ redirect: callback });
    expect(await expectedOf(one.requestId)).toBe(false);
    expect(await expectedOf(two.requestId)).toBe(false);
    // A new intent, then one arrival; the intent ends after ten minutes.
    await intent("platform");
    const three = await f.begin({ redirect: callback });
    expect(await expectedOf(three.requestId)).toBe(true);
    f.setNow(f.now() + 9 * 60_000);
    await intent("other-agent");
    f.setNow(f.now() + 60_000 + 1);
    expect((await pending()).every((entry) => !entry.expected)).toBe(true);
    // An intent is the person's own: without a session it is refused, and it approves nothing.
    expect(
      (
        await injectRpcRequest(
          f.app,
          "commands.dispatch",
          { type: "connection.intent.create", agent: "platform", idempotencyKey: "x" },
          { host: f.headers.host, origin },
        )
      ).statusCode,
    ).toBe(401);
    expect(await f.connections.list(f.owner.user.id, { includeRevoked: true })).toEqual([]);
  });

  it("limits sign-in requests per client address and waiting sign-ins per client address, and coalesces its notices", async () => {
    const counts = new Map<string, number>();
    const f = await fixture({
      admit: async (kind, address) => {
        const key = `${kind}:${address}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
        return (counts.get(key) ?? 0) <= 2;
      },
    });
    const clientId = await f.register();
    await f.register();
    const third = await f.app.inject({
      method: "POST",
      url: `${mcpIssuerPath}/register`,
      headers: f.headers,
      payload: { client_name: "Test agent", redirect_uris: [redirectUri] },
    });
    expect(third.statusCode).toBe(429);
    expect(third.json()).toEqual({ error: "temporarily_unavailable" });
    expect([...counts.keys()]).toEqual(["register:127.0.0.1"]);
    await f.begin({ clientId });
    await f.begin({ clientId });
    expect((await f.request({ clientId })).authorization.statusCode).toBe(429);
    expect(
      (
        await f.app.inject({
          method: "POST",
          url: `${mcpIssuerPath}/token`,
          headers: { host: f.headers.host, "content-type": "application/json" },
          payload: {},
        })
      ).statusCode,
    ).toBe(400);
    counts.clear();
    // One address holds at most three waiting sign-ins: a fourth from it replaces its oldest.
    const started = [];
    for (let index = 0; index < 4; index++) {
      counts.clear();
      started.push(await f.begin({ clientId }));
    }
    const waiting = (
      await injectRpcRequest(f.app, "connections.authorizations.list", {}, f.headers)
    ).json().data.authorizations as { requestId: string }[];
    expect(waiting.map((entry) => entry.requestId)).toEqual(
      started.slice(1).map((entry) => entry.requestId),
    );
    expect((await f.status(started[0]!.requestId)).json()).toEqual({ status: "expired" });
    // However many arrived, the person's apps were told at most about once a second.
    expect(f.notices()).toBeLessThanOrEqual(2);
  });

  it("evicts a waiting sign-in only for the address that started it, never for its client id from elsewhere", async () => {
    const f = await fixture();
    const listed = async () =>
      (
        (await injectRpcRequest(f.app, "connections.authorizations.list", {}, f.headers)).json()
          .data.authorizations as { requestId: string }[]
      ).map((entry) => entry.requestId);
    // The person's own agent starts its sign-in from the person's address.
    const clientId = await f.register();
    const person = await f.begin({ clientId, remoteAddress: "192.0.2.10" });
    // Anyone may register the same client id (same name and redirect), and start sign-ins with
    // it from elsewhere: as many as they like, from one address or a few.
    expect(await f.register()).toBe(clientId);
    const junk = [];
    for (const address of ["198.51.100.1", "198.51.100.2"])
      for (let index = 0; index < 5; index++)
        junk.push(await f.begin({ clientId, remoteAddress: address }));
    // Each junk address holds its own newest three; the person's sign-in is untouched.
    const waiting = await listed();
    expect(waiting).toContain(person.requestId);
    expect(waiting).toHaveLength(1 + 2 * 3);
    expect(waiting).toEqual(
      [person, ...junk.slice(2, 5), ...junk.slice(7, 10)].map((entry) => entry.requestId),
    );
    expect((await f.status(person.requestId)).json()).toMatchObject({ status: "waiting" });
    // The real sign-in still finishes while the junk waits.
    const code = await f.codeOf(person.requestId);
    const approval = await injectRpcRequest(
      f.app,
      "commands.dispatch",
      {
        type: "connection.authorize",
        requestId: person.requestId,
        idempotencyKey: "person",
        decision: allowWith(everythingAgentGrant, { confirmationCode: code }),
      },
      f.headers,
    );
    expect(approval.statusCode, approval.body).toBe(200);
    await f.finish(person);
    // The person's own address starting again replaces only its own oldest.
    const mine = [];
    for (let index = 0; index < 4; index++)
      mine.push(await f.begin({ clientId, remoteAddress: "192.0.2.10" }));
    expect(await listed()).toEqual(
      [...junk.slice(2, 5), ...junk.slice(7, 10), ...mine.slice(1)].map((entry) => entry.requestId),
    );
  });

  it("believes cf-connecting-ip only on the account route, and counts the loopback origin by its socket", async () => {
    const f = await fixture();
    const clientId = await f.register();
    const listed = async () =>
      (
        (await injectRpcRequest(f.app, "connections.authorizations.list", {}, f.headers)).json()
          .data.authorizations as { requestId: string }[]
      ).map((entry) => entry.requestId);
    // On the Home's own origin a client may write the header itself: four sign-ins, each
    // claiming another address, are one socket's, and the fourth replaces the first.
    const local = [];
    for (let index = 1; index <= 4; index++)
      local.push(
        await f.begin({
          clientId,
          headers: { "cf-connecting-ip": `203.0.113.${index}` },
        }),
      );
    expect(await listed()).toEqual(local.slice(1).map((entry) => entry.requestId));
    // Through the account route's edge, the address it saw counts: four addresses, four sign-ins.
    f.setRemoteOrigin("https://home.connect.example");
    const remote = { host: "home.connect.example", "x-forwarded-proto": "https" };
    const registered = await f.app.inject({
      method: "POST",
      url: `${mcpIssuerPath}/register`,
      headers: remote,
      payload: { client_name: "Remote agent", redirect_uris: ["https://agent.example/cb"] },
    });
    const remoteBegin = async (address: string) => {
      const started = await f.app.inject({
        method: "GET",
        url: `${mcpIssuerPath}/authorize?${new URLSearchParams({
          client_id: registered.json().client_id,
          response_type: "code",
          redirect_uri: "https://agent.example/cb",
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          code_challenge_method: "S256",
        })}`,
        headers: { ...remote, "cf-connecting-ip": address },
      });
      expect(started.statusCode, started.body).toBe(303);
      return new URL(started.headers.location!, origin).searchParams.get("request")!;
    };
    const edge = [];
    for (let index = 1; index <= 4; index++) edge.push(await remoteBegin(`198.51.100.${index}`));
    expect(await listed()).toEqual([...local.slice(1).map((entry) => entry.requestId), ...edge]);
  });

  it("bounds the status requests held for one client address, whatever sign-ins they wait on", async () => {
    const f = await fixture();
    const clientId = await f.register();
    const one = await f.begin({ clientId, remoteAddress: "198.51.100.1" });
    const two = await f.begin({ clientId, remoteAddress: "198.51.100.1" });
    const from = "198.51.100.1";
    const held = [
      f.status(one.requestId, { wait: true, remoteAddress: from }),
      f.status(one.requestId, { wait: true, remoteAddress: from }),
      f.status(two.requestId, { wait: true, remoteAddress: from }),
      f.status(two.requestId, { wait: true, remoteAddress: from }),
    ];
    await expect.poll(() => f.oauth.heldStatusRequests).toBe(4);
    // A fifth from that address is refused, though its sign-in holds only two.
    expect((await f.status(two.requestId, { wait: true, remoteAddress: from })).statusCode).toBe(
      429,
    );
    // The person's page, from its own address, still waits on its own sign-in.
    const person = await f.begin({ clientId, remoteAddress: "192.0.2.10" });
    const waiting = f.status(person.requestId, { wait: true, remoteAddress: "192.0.2.10" });
    await expect.poll(() => f.oauth.heldStatusRequests).toBe(5);
    for (const response of await Promise.all([...held, waiting]))
      expect(response.json()).toMatchObject({ status: "waiting" });
    // Released, that address may wait again.
    expect(f.oauth.heldStatusRequests).toBe(0);
    const again = f.status(one.requestId, { wait: true, remoteAddress: from });
    await expect.poll(() => f.oauth.heldStatusRequests).toBe(1);
    expect((await again).json()).toMatchObject({ status: "waiting" });
  });

  it("mints a new binding for each sign-in, never the value the browser sends, and keeps it until its sign-in can no longer finish", async () => {
    const f = await fixture();
    const first = await f.begin();
    // A browser that sends a binding (its own earlier one, or one someone put there) is given a
    // new one: the value it sent binds no sign-in it did not start.
    const known = "k".repeat(43);
    for (const sent of [known, first.browser]) {
      const again = await f.begin({
        headers: { cookie: `${f.headers.cookie}; ${mcpBrowserCookie}=${sent}` },
      });
      expect(again.browser).not.toBe(sent);
      expect((await f.status(again.requestId, { browser: sent })).json()).toEqual({
        status: "expired",
      });
      expect((await f.status(again.requestId)).json()).toMatchObject({ status: "waiting" });
    }
    // Answered at the last moment of its ten minutes, it is still finished two minutes on,
    // within the cookie's life.
    const late = await f.begin();
    const startedAt = f.now();
    const code = await f.codeOf(late.requestId);
    f.setNow(startedAt + 10 * 60_000 - 1_000);
    const approval = await injectRpcRequest(
      f.app,
      "commands.dispatch",
      {
        type: "connection.authorize",
        requestId: late.requestId,
        idempotencyKey: "late",
        decision: allowWith(everythingAgentGrant, { confirmationCode: code }),
      },
      f.headers,
    );
    expect(approval.statusCode, approval.body).toBe(200);
    f.setNow(startedAt + 12 * 60_000 - 2_000);
    expect(mcpBrowserCookieSeconds * 1000).toBeGreaterThan(f.now() - startedAt);
    await f.finish(late);
  });

  it("lets only the Home's owner read or deny a sign-in", async () => {
    const f = await fixture();
    const begun = await f.begin();
    const other = await f.store.createUser("Other");
    await expect(f.oauth.consent(begun.requestId, other)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      f.oauth.decide(
        {
          type: "connection.authorize",
          requestId: begun.requestId,
          idempotencyKey: "deny",
          decision: { kind: "deny" },
        },
        other,
        f.owner.id,
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    // Still waiting for its owner, who reads it and may answer it.
    expect((await f.status(begun.requestId)).json()).toMatchObject({ status: "waiting" });
    await expect(f.oauth.consent(begun.requestId, f.owner.user.id)).resolves.toMatchObject({
      requestId: begun.requestId,
    });
  });

  it("keeps that the person read the sentence only where their app says it showed it", async () => {
    const f = await fixture();
    const consents = async () =>
      (await f.database.selectFrom("agentConnections").select("consentVersion").execute()).map(
        ({ consentVersion }) => consentVersion,
      );
    const token = (idempotencyKey: string, sawSignInWarning?: true) => ({
      type: "connection.token.create" as const,
      idempotencyKey,
      label: "Script",
      accessMode: "full-access" as const,
      grant: everythingAgentGrant,
      ...(sawSignInWarning ? { sawSignInWarning } : {}),
    });
    const dispatch = async (command: Readonly<Record<string, unknown>>) => {
      const answer = await injectRpcRequest(f.app, "commands.dispatch", command, f.headers);
      expect(answer.statusCode, answer.body).toBe(200);
    };
    await dispatch(token("older app"));
    expect(await consents()).toEqual([2]);
    // Only the person's own session says it.
    await connectionCommand(f.oauth, token("agent", true), {
      userId: f.owner.user.id,
      sessionId: null,
    });
    expect(await consents()).toEqual([2, 2]);
    await dispatch(token("newer app", true));
    expect((await consents()).sort()).toEqual([2, 2, 3]);
    for (const saw of [{}, { sawSignInWarning: true as const }]) {
      const { requestId } = await f.begin();
      await dispatch({
        type: "connection.authorize",
        idempotencyKey: requestId,
        requestId,
        decision: allowWith(everythingAgentGrant, {
          confirmationCode: await f.codeOf(requestId),
          ...saw,
        }),
      });
    }
    expect((await consents()).sort()).toEqual([2, 2, 2, 3, 3]);
    // For a change it is the person's own screen too, not the words of a proposal.
    const update = vi.spyOn(f.connections, "update").mockRejectedValue(new Error("asked"));
    const change = {
      type: "connection.update" as const,
      idempotencyKey: "change",
      connectionId: createId("agentConnection"),
      expectedRevision: 1,
      sawSignInWarning: true as const,
    };
    const userId = f.owner.user.id;
    for (const owner of [
      { userId, sessionId: f.owner.id },
      { userId, sessionId: f.owner.id, compared: "a proposal" },
      { userId, sessionId: null },
    ])
      await expect(connectionCommand(f.oauth, change, owner)).rejects.toThrow("asked");
    expect(update.mock.calls.map(([, { sawSignInWarning }]) => sawSignInWarning)).toEqual([
      true,
      false,
      false,
    ]);
  });

  it("creates person-only direct access tokens, replays idempotently, works across local and remote routes, and ends on Disconnect", async () => {
    const f = await fixture();
    const idempotencyKey = "token-create-1";
    const createCommand = {
      type: "connection.token.create" as const,
      idempotencyKey,
      label: "T3 Code",
      accessMode: "approval-required" as const,
      grant: { scope: "everything" as const },
    };
    const created = await injectRpcRequest(f.app, "commands.dispatch", createCommand, f.headers);
    expect(created.statusCode, created.body).toBe(200);
    const payload = created.json().data;
    expect(payload.type).toBe("connection.token.create");
    expect(payload.token).toMatch(/^ost_mcp_[A-Za-z0-9_-]{43}$/u);
    expect(payload.connection).toMatchObject({
      label: "T3 Code",
      credential: "token",
      accessMode: "approval-required",
      grant: { scope: "everything" },
    });

    // Idempotent replay within 10 minutes returns the exact same connection and bearer token.
    const replayed = await injectRpcRequest(f.app, "commands.dispatch", createCommand, f.headers);
    expect(replayed.statusCode, replayed.body).toBe(200);
    expect(replayed.json().data).toEqual(payload);

    // Reusing the same idempotencyKey with a different label, accessMode, or grant is refused.
    for (const mismatched of [
      { ...createCommand, label: "Other Agent" },
      { ...createCommand, accessMode: "full-access" as const },
      { ...createCommand, grant: { scope: "selected" as const, tasks: true, resources: [] } },
    ]) {
      const conflict = await injectRpcRequest(f.app, "commands.dispatch", mismatched, f.headers);
      expect(conflict.statusCode, conflict.body).toBe(409);
    }

    // Direct token authenticates on both local and remote routes.
    await expect(f.oauth.authenticator.authenticate(payload.token, "local")).resolves.toMatchObject(
      { connectionId: payload.connection.id },
    );
    await expect(
      f.oauth.authenticator.authenticate(payload.token, "remote"),
    ).resolves.toMatchObject({ connectionId: payload.connection.id });

    // Appears in connections.list with credential: "token".
    const listed = await injectRpcRequest(f.app, "connections.list", {}, f.headers);
    expect(listed.json().data.connections).toContainEqual(
      expect.objectContaining({ id: payload.connection.id, credential: "token", label: "T3 Code" }),
    );

    // Disconnect revokes it cleanly through the exact same transaction.
    const revoked = await injectRpcRequest(
      f.app,
      "commands.dispatch",
      {
        type: "connection.revoke",
        connectionId: payload.connection.id,
        idempotencyKey: "revoke-token-1",
      },
      f.headers,
    );
    expect(revoked.statusCode, revoked.body).toBe(200);
    await expect(f.oauth.authenticator.authenticate(payload.token, "local")).rejects.toMatchObject({
      code: "unauthorized",
    });
    // After revocation, replaying the old idempotencyKey fails with conflict.
    const afterRevoke = await injectRpcRequest(
      f.app,
      "commands.dispatch",
      createCommand,
      f.headers,
    );
    expect(afterRevoke.statusCode).toBe(409);

    // Silent-401 attempts are listed through connections.attempts.list for the owner.
    const unauth = await f.app.inject({
      method: "POST",
      url: "/mcp",
      headers: { host: new URL(origin).host, "user-agent": "Cursor/0.50" },
      payload: {},
    });
    expect(unauth.statusCode).toBe(401);
    const attempts = await injectRpcRequest(f.app, "connections.attempts.list", {}, f.headers);
    expect(attempts.statusCode, attempts.body).toBe(200);
    expect(attempts.json().data.attempts).toContainEqual(
      expect.objectContaining({ agent: "cursor", reason: "no-credential", route: "local" }),
    );
  });
});

integration("Owner management of agent authority without recent sign-in", () => {
  const stale = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.database
      .updateTable("authSessions")
      .set({ signedInAt: new Date(Date.now() - 60 * 60_000) })
      .where("userId", "=", f.owner.user.id)
      .execute();
  const dispatch = (f: Awaited<ReturnType<typeof fixture>>, command: Record<string, unknown>) =>
    injectRpcRequest(f.app, "commands.dispatch", command, f.headers);

  it("accepts the owner’s denial or approval with the sign-in code", async () => {
    const f = await fixture();
    const first = await f.begin();
    const approve = (requestId: string, code: string) =>
      dispatch(f, {
        type: "connection.authorize",
        requestId,
        idempotencyKey: `approve-${requestId}`,
        decision: allowWith(everythingAgentGrant, { label: "My agent", confirmationCode: code }),
      });
    const denied = await dispatch(f, {
      type: "connection.authorize",
      requestId: first.requestId,
      idempotencyKey: "deny",
      decision: { kind: "deny" },
    });
    expect(denied.statusCode, denied.body).toBe(200);

    const second = await f.begin();
    const approved = await approve(second.requestId, await f.codeOf(second.requestId));
    expect(approved.statusCode, approved.body).toBe(200);
  });

  it("reuses a cloud order after a concurrent edit invalidates the first transaction", async () => {
    let place: (key: string) => Promise<string>;
    const f = await fixture({ makeHostedProfile: (key) => place(key) });
    const owner = f.owner.user.id;
    const homeRunnerId = await f.enrollBrowserRunner(owner, "Computer");
    const grant = { scope: "selected" as const, tasks: false, resources: [] };
    const { connection } = await f.oauth.createToken(owner, {
      type: "connection.token.create",
      label: "Helper",
      grant,
      accessMode: "approval-required",
      idempotencyKey: "cloud-edit",
    });
    const orders = new Map<string, string>();
    place = async (key) => {
      const prior = orders.get(key);
      if (prior) return prior;
      const profile = await f.store.createBrowserProfile({
        ownerId: owner,
        homeRunnerId,
        name: "Ordered",
        idempotencyKey: key,
      });
      orders.set(key, profile.id);
      if (orders.size === 1)
        await f.connections.update(owner, {
          connectionId: connection.id,
          expectedRevision: 1,
          grant: { ...grant, tasks: true },
        });
      return profile.id;
    };
    const edit = (revision: number) =>
      dispatch(f, {
        type: "connection.update",
        connectionId: connection.id,
        expectedRevision: revision,
        grant,
        newBrowser: { homeRunnerId },
        idempotencyKey: "edit-" + revision,
      });
    expect((await edit(1)).statusCode).toBe(409);
    const given = await edit(2);
    expect(given.statusCode, given.body).toBe(200);
    expect(orders.size).toBe(1);
    expect(given.json().data.connection.grant.resources).toEqual([
      { kind: "browser-profile", profileId: [...orders.values()][0] },
    ]);
    expect(
      await f.database
        .selectFrom("browserProfiles")
        .select("id")
        .where("madeForConnectionId", "=", connection.id)
        .execute(),
    ).toEqual([]);
  });

  it("creates and gives a browser in one edit and returns the same renamed browser later", async () => {
    const f = await fixture();
    expect((await f.exchange(await f.authorize("approval-required"))).statusCode).toBe(200);
    const owner = f.owner.user.id;
    const [agent] = await f.connections.list(owner);
    const homeRunnerId = await f.enrollBrowserRunner(owner, "Computer");
    const grant = { scope: "selected", tasks: false, resources: [] };
    const edit = (key: string, revision: number, make = true) =>
      dispatch(f, {
        type: "connection.update",
        connectionId: agent!.id,
        expectedRevision: revision,
        idempotencyKey: key,
        grant,
        ...(make ? { newBrowser: { homeRunnerId } } : {}),
      });
    const browsers = () =>
      f.database
        .selectFrom("browserProfiles")
        .select(["id", "name"])
        .where("madeForConnectionId", "=", agent!.id)
        .execute();
    const revision = (await edit("selected", agent!.grantRevision, false)).json().data.connection
      .grantRevision as number;
    expect((await edit("stale", revision + 1)).statusCode).not.toBe(200);
    // Even a failure after inserting the profile must roll back the entire edit.
    const refused = await dispatch(f, {
      type: "connection.update",
      connectionId: agent!.id,
      expectedRevision: revision,
      idempotencyKey: "invalid-mode",
      grant,
      newBrowser: { homeRunnerId },
      accessMode: "auto-accept-edits",
    });
    expect(refused.statusCode).not.toBe(200);
    expect(await browsers()).toEqual([]);
    const response = await edit("make", revision);
    expect(response.statusCode, response.body).toBe(200);
    const [profile] = await browsers();
    expect(response.json().data).toMatchObject({
      connection: {
        grantRevision: revision + 1,
        grant: { resources: [{ kind: "browser-profile", profileId: profile!.id }] },
      },
    });
    expect(
      await f.database
        .selectFrom("agentAccessNotices")
        .select("body")
        .where("agentConnectionId", "=", agent!.id)
        .execute(),
    ).toContainEqual({ body: "“My agent” can now use its own browser" });
    await f.database
      .updateTable("browserProfiles")
      .set({ name: "Renamed" })
      .where("id", "=", profile!.id)
      .execute();
    expect((await edit("take-away", revision + 1, false)).statusCode).toBe(200);
    const given = await edit("give-back", revision + 2);
    expect(given.statusCode, given.body).toBe(200);
    expect(given.json().data.connection.grant.resources).toEqual([
      { kind: "browser-profile", profileId: profile!.id },
    ]);
    expect(await browsers()).toEqual([{ id: profile!.id, name: "Renamed" }]);
  });

  it("allows the owner to rename, narrow and widen an agent connection", async () => {
    const f = await fixture();
    const selected = { scope: "selected", tasks: true, resources: [] } as const;
    const grant = await f.authorize("approval-required");
    expect((await f.exchange(grant)).statusCode).toBe(200);
    const [connection] = await f.connections.list(f.owner.user.id);
    expect(connection).toBeDefined();
    let revision = connection!.grantRevision;
    const update = async (key: string, change: Record<string, unknown>) => {
      const answer = await dispatch(f, {
        type: "connection.update",
        connectionId: connection!.id,
        expectedRevision: revision,
        idempotencyKey: key,
        ...change,
      });
      if (answer.statusCode === 200) revision = answer.json().data.connection.grantRevision;
      return answer;
    };

    await stale(f);
    expect((await update("rename", { label: "Renamed" })).statusCode).toBe(200);
    expect((await update("to-selected", { grant: selected })).statusCode).toBe(200);
    expect(
      (await update("narrow", { grant: { scope: "selected", tasks: false, resources: [] } }))
        .statusCode,
    ).toBe(200);
    const widened = await update("everything", { grant: { scope: "everything" } });
    expect(widened.statusCode, widened.body).toBe(200);
    expect(widened.json().data.connection.grant).toEqual({ scope: "everything" });
  });
});
