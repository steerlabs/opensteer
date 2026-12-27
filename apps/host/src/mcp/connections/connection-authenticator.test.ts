import { withoutCompany } from "@opensteer/database/test-support/company";
import { createId, parseCompanyRules, type DeploymentId } from "@opensteer/core";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { HostAuthenticator } from "../../identity/auth.js";
import { SignedTokenService } from "../../identity/host-keys.js";
import { RunCapabilityTokenService } from "../../agents/run-capability.js";
import { TriggerCapabilityTokenService } from "../../triggers/trigger-control-service.js";
import { WatchCapabilityTokenService } from "../../triggers/watch-capability.js";
import { RunnerAuthenticator } from "../../agents/runner-authenticator.js";
import { ConnectionAuthenticator } from "./connection-authenticator.js";
import { ConnectionOAuth, redirectMatches, mcpResourcePath } from "./connection-oauth.js";
import { companyInForce, type AgentConnectionStore } from "@opensteer/database";

const credential = `ost_mcp_${"c".repeat(43)}`;
const pair = generateKeyPairSync("ed25519");
const origin = "http://127.0.0.1:4310";

describe("MCP connection audience", () => {
  it("refuses all other credential families before accessing the connection store", async () => {
    const authenticate = vi.fn();
    const connections = new ConnectionAuthenticator(
      { authenticate },
      { company: withoutCompany() },
    );
    const tokens = new SignedTokenService(pair, {
      deploymentId: createId("deployment"),
      hostInstanceId: createId("hostInstance"),
    });
    for (const bearer of [
      "browser-cookie",
      "osp_" + "a".repeat(43),
      "PersonalRemote credential",
      tokens.issue({ aud: "opensteer-run-tools" }, 60),
      tokens.issue({ aud: "opensteer-trigger-control" }, 60),
      tokens.issue({ aud: "opensteer-watch-control" }, 60),
      tokens.issue({ aud: "native-oauth" }, 60),
      credential + "extra",
    ]) {
      await expect(connections.authenticate(bearer)).rejects.toMatchObject({
        code: "unauthorized",
      });
    }
    expect(authenticate).not.toHaveBeenCalled();
  });
  it("refuses a connection read without its grant, revision or consent, never reading it as everything (B3)", async () => {
    const row = {
      id: "mcn_1",
      userId: createId("user"),
      accessMode: "full-access",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      // The grant as the Home holds it (`heldGrant`) is the one the connection signs in with.
      heldGrant: { scope: "everything" },
      grantRevision: 1,
      consentVersion: 2,
    };
    for (const missing of ["heldGrant", "grantRevision", "consentVersion"] as const) {
      const { [missing]: _gone, ...read } = row;
      const connections = new ConnectionAuthenticator(
        { authenticate: vi.fn(async () => read) } as never,
        { company: withoutCompany() },
      );
      await expect(connections.authenticate(credential)).rejects.toMatchObject({
        code: "unauthorized",
      });
    }
    const whole = new ConnectionAuthenticator({ authenticate: vi.fn(async () => row) } as never, {
      company: withoutCompany(),
    });
    await expect(whole.authenticate(credential)).resolves.toMatchObject({ consentVersion: 2 });
    // The company lets no agent work here: said to a connected one, and gone with the limit.
    const company = withoutCompany();
    const limited = new ConnectionAuthenticator({ authenticate: vi.fn(async () => row) } as never, {
      company,
    });
    const parsed = parseCompanyRules({
      revision: "r1",
      files: { "settings.json": '{ "name": "Acme", "limits": { "companyOnly": ["agents"] } }' },
    });
    if (!parsed.ok) throw new Error(parsed.problem);
    company.set(companyInForce({ rules: parsed.rules }));
    await expect(limited.authenticate(credential)).rejects.toMatchObject({
      code: "forbidden",
      message: "Not allowed by Acme.",
    });
    company.set(null);
    await expect(limited.authenticate(credential)).resolves.toMatchObject({ consentVersion: 2 });
  });
  it("never converts an MCP credential to a native Host session or falls through to cookies", async () => {
    const native = vi.fn(),
      cookie = vi.fn();
    const host = new HostAuthenticator({
      publicUrl: new URL(origin),
      identity: {
        authenticateNativeAccessToken: native,
        requireSession: cookie,
        userSessionProfile: vi.fn(),
        authenticateCookieSession: cookie,
        isSessionCurrent: vi.fn(),
      },
    });
    await expect(
      host.authenticateSession({
        authorization: `Bearer ${credential}`,
        cookie: "valid-session=x",
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(native).not.toHaveBeenCalled();
    expect(cookie).not.toHaveBeenCalled();
  });
  it("is rejected by Run, Trigger, Watch and Runner ticket authenticators", async () => {
    const tokens = new SignedTokenService(pair, {
      deploymentId: createId("deployment"),
      hostInstanceId: createId("hostInstance"),
    });
    const run = new RunCapabilityTokenService({
      audience: "opensteer-run-tools",
      tokens,
      authorizer: { assertActiveGrant: vi.fn() },
    });
    const trigger = new TriggerCapabilityTokenService({
      audience: "opensteer-trigger-control",
      tokens,
      store: { assertActiveExecutionBinding: vi.fn() },
    });
    const watch = new WatchCapabilityTokenService({
      audience: "opensteer-watch-control",
      tokens,
      store: { assertActiveWatchBinding: vi.fn() },
    });
    for (const authenticator of [run, trigger, watch])
      await expect(authenticator.authenticate(credential)).rejects.toMatchObject({
        code: "unauthorized",
      });
    const runner = new RunnerAuthenticator({
      issuancePrivateKey: pair.privateKey,
      store: {} as never,
    });
    expect(() => runner.verifyShellDataTicket(credential)).toThrow();
    expect(() => runner.verifyDisplayDataTicket(credential)).toThrow();
  });
  it("checks live authority on every call instead of retaining an authenticated session", async () => {
    const owner = createId("user");
    const record = {
      id: `mcn_${crypto.randomUUID()}`,
      userId: owner,
      label: "Agent",
      clientName: "Client",
      accessMode: "auto" as const,
      grant: { scope: "everything" as const },
      heldGrant: { scope: "everything" as const },
      grantRevision: 1,
      consentVersion: 2,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const authenticate = vi.fn().mockResolvedValueOnce(record).mockResolvedValueOnce(null);
    const connections = new ConnectionAuthenticator(
      { authenticate },
      { company: withoutCompany() },
    );
    await expect(
      connections.authenticate(credential, origin + mcpResourcePath),
    ).resolves.toMatchObject({
      connectionId: record.id,
      userId: owner,
      accessMode: "auto",
    });
    await expect(
      connections.authenticate(credential, origin + mcpResourcePath),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(authenticate).toHaveBeenCalledTimes(2);
  });

  it("notifies onFirstUse only when the store reports a connection's first authenticated use", async () => {
    const owner = createId("user");
    const base = {
      id: `mcn_${crypto.randomUUID()}`,
      userId: owner,
      label: "Token agent",
      clientName: "Token agent",
      accessMode: "approval-required" as const,
      grant: { scope: "everything" as const },
      heldGrant: { scope: "everything" as const },
      grantRevision: 1,
      consentVersion: 2,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const authenticate = vi
      .fn()
      .mockResolvedValueOnce({ ...base, firstUse: true })
      .mockResolvedValueOnce(base);
    const onFirstUse = vi.fn();
    const connections = new ConnectionAuthenticator(
      { authenticate },
      { company: withoutCompany(), onFirstUse },
    );
    await connections.authenticate(credential, origin + mcpResourcePath);
    await connections.authenticate(credential, origin + mcpResourcePath);
    expect(onFirstUse).toHaveBeenCalledTimes(1);
    expect(onFirstUse).toHaveBeenCalledWith(owner);
  });
});

describe("stateless MCP registration", () => {
  // The owner reads the consent: the one check of who reads it is the store's.
  const store = { requireOwner: async () => undefined } as unknown as AgentConnectionStore;
  /** The client address each sign-in here came from. */
  const address = "198.51.100.1";
  const deploymentId = createId("deployment");
  function oauth(options: { deploymentId?: DeploymentId; formerOrigins?: string[] } = {}) {
    return new ConnectionOAuth({
      company: withoutCompany(),
      deploymentId: options.deploymentId ?? deploymentId,
      ...(options.formerOrigins ? { formerOrigins: options.formerOrigins } : {}),
      store,
      signingKey: pair.privateKey,
      verificationKey: pair.publicKey,
      refreshKey: Buffer.alloc(32),
    });
  }
  const challenge = createHash("sha256").update("x".repeat(64)).digest("base64url");
  it("sanitizes the client name in an older signed registration", async () => {
    const redirectUri = "https://client.example/cb";
    const body = Buffer.from(
      JSON.stringify({
        v: 1,
        issuer: origin + "/oauth/mcp",
        name: "  Legacy   \u202Eclient\u2028",
        redirects: [redirectUri],
      }),
    ).toString("base64url");
    const signature = sign(null, Buffer.from(`opensteer-mcp-client-v1.${body}`), pair.privateKey);
    const request = oauth();
    const { location: path } = await request.authorize(
      origin,
      {
        client_id: `${body}.${signature.toString("base64url")}`,
        redirect_uri: redirectUri,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
      },
      address,
    );
    const id = new URL(path, origin).searchParams.get("request")!;
    expect(await request.consent(id, createId("user"))).toMatchObject({
      clientName: "Legacy client",
      identityAtConsent: { kind: "unverified", clientName: "Legacy client" },
    });
  });

  it("closes answered consent for review while the starting browser can still finish", async () => {
    const server = oauth();
    const owner = createId("user");
    const redirect = "https://client.example/cb";
    const started = await server.authorize(
      origin,
      {
        client_id: server.register({ client_name: "Example", redirect_uris: [redirect] }).client_id,
        redirect_uri: redirect,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
      },
      address,
    );
    const requestId = new URL(started.location, origin).searchParams.get("request")!;
    await server.decide(
      {
        type: "connection.authorize",
        requestId,
        decision: { kind: "deny" },
        idempotencyKey: "deny",
      },
      owner,
      createId("authSession"),
    );
    await expect(server.consent(requestId, owner)).rejects.toMatchObject({
      code: "not_found",
      reason: "consent-answered",
    });
    expect(server.complete(requestId, origin, started.browser)).toContain("access_denied");
  });

  it("survives a Host restart without a client registry and binds registration to its Deployment", async () => {
    const registered = oauth().register({
      client_name: "Example",
      redirect_uris: ["https://client.example/cb"],
    });
    const request = {
      client_id: registered.client_id,
      redirect_uri: "https://client.example/cb",
      response_type: "code",
      resource: origin + mcpResourcePath,
      code_challenge: challenge,
      code_challenge_method: "S256",
    };
    expect((await oauth().authorize(origin, request, address)).location).toMatch(
      /^\/mcp-authorization\?request=/,
    );
    // Every address this Opensteer is reached at, its Connect address after a move included.
    const connect = "https://connect-example.opensteer.test";
    expect(
      (
        await oauth().authorize(
          connect,
          { ...request, resource: connect + mcpResourcePath },
          address,
        )
      ).location,
    ).toMatch(/^\/mcp-authorization\?request=/);
    await expect(
      oauth({ deploymentId: createId("deployment") }).authorize(origin, request, address),
    ).rejects.toThrow("invalid_client");
    await expect(
      oauth().authorize(
        origin,
        { ...request, client_id: registered.client_id + "tampered" },
        address,
      ),
    ).rejects.toThrow("invalid_client");
  });

  it("keeps a v1 client at the addresses this Opensteer was reached at, and no other", async () => {
    const formerly = "https://computer-1.cloud.opensteer.test";
    const body = Buffer.from(
      JSON.stringify({
        v: 1,
        issuer: formerly + "/oauth/mcp",
        name: "Earlier agent",
        redirects: ["https://client.example/cb"],
      }),
    ).toString("base64url");
    const signature = sign(null, Buffer.from(`opensteer-mcp-client-v1.${body}`), pair.privateKey);
    const connect = "https://connect-example.opensteer.test";
    const request = {
      client_id: `${body}.${signature.toString("base64url")}`,
      redirect_uri: "https://client.example/cb",
      response_type: "code",
      resource: connect + mcpResourcePath,
      code_challenge: challenge,
      code_challenge_method: "S256",
    };
    await expect(
      oauth({ formerOrigins: [formerly] }).authorize(connect, request, address),
    ).resolves.toMatchObject({ location: expect.stringMatching(/^\/mcp-authorization/) });
    await expect(oauth().authorize(connect, request, address)).rejects.toThrow("invalid_client");
    // A v1 body under the v2 signature domain is not a client.
    const relabelled = sign(null, Buffer.from(`opensteer-mcp-client-v2.${body}`), pair.privateKey);
    await expect(
      oauth({ formerOrigins: [formerly] }).authorize(
        connect,
        { ...request, client_id: `${body}.${relabelled.toString("base64url")}` },
        address,
      ),
    ).rejects.toThrow("invalid_client");
  });
  it("rejects unsafe redirects, wrong resources, and weaker PKCE", async () => {
    for (const uri of [
      "https://user:password@client.example/cb",
      "http://client.example/cb",
      "https://client.example/cb#",
      "javascript:alert(1)",
    ])
      expect(() => oauth().register({ redirect_uris: [uri] })).toThrow();
    const client = oauth().register({ redirect_uris: ["http://127.0.0.1/cb"] });
    const input = {
      client_id: client.client_id,
      redirect_uri: "http://127.0.0.1:54001/cb",
      response_type: "code",
      resource: origin + mcpResourcePath,
      code_challenge: challenge,
      code_challenge_method: "S256",
    };
    await expect(oauth().authorize(origin, { ...input, resource: "" }, address)).rejects.toThrow(
      "invalid_target",
    );
    await expect(
      oauth().authorize(origin, { ...input, resource: input.resource + "?other" }, address),
    ).rejects.toThrow("invalid_target");
    await expect(
      oauth().authorize(origin, { ...input, code_challenge_method: "plain" }, address),
    ).rejects.toThrow();
    await expect(
      oauth().authorize(origin, { ...input, redirect_uri: "http://localhost:54001/cb" }, address),
    ).rejects.toThrow("invalid_redirect_uri");
  });
  it("allows only the loopback port exception and matches HTTPS exactly", () => {
    expect(redirectMatches("http://127.0.0.1/cb", "http://127.0.0.1:52000/cb")).toBe(true);
    expect(redirectMatches("https://client.example/cb", "https://client.example:444/cb")).toBe(
      false,
    );
    expect(redirectMatches("http://127.0.0.1/cb", "http://127.0.0.1:52000/cb?next=evil")).toBe(
      false,
    );
  });
});
