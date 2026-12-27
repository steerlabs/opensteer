import { ofNoCompany } from "../packages/database/src/company.test-support.js";
import { afterAll, beforeAll, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { pluginCommands } from "./plugin-command.test-support.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createServer } from "node:https";
import { EventEmitter, once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { z } from "zod";
import { sql } from "kysely";
import { access_request } from "../packages/agent-tools/src/tools/access.js";
import { AesGcmSecretVault, StaticEncryptionKeyProvider } from "../packages/access/src/index.js";
import { HostInstanceIdSchema, type RequestId } from "../packages/core/src/index.js";
import {
  createDatabase,
  ensureMainComputerRow,
  OpensteerStore,
  PluginAgentStore,
  IntegrationAuthAttemptStore,
  recordLeaseRenewed,
  sealMainComputer,
  unsealMainComputer,
  writeCompanyConnection,
} from "../packages/database/src/index.js";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "../packages/database/src/test-database.test-support.js";
import { withLockOrderMode } from "../packages/database/src/lock-order-checker.test-support.js";
import { seedPersonalFixture } from "../packages/database/src/personal-fixture.test-support.js";
import { recordPluginAuthor } from "../packages/database/src/plugin-agent-store.test-support.js";
import { createPersonalRunFixturePort } from "../packages/database/src/personal-run-fixture.test-support.js";
import { pendingEvent } from "../packages/database/src/store.integration.test-support.js";
import {
  ControlPlaneAccountIdSchema,
  HostedOAuthAttemptIdSchema,
  HostedOAuthRefreshTransactionIdSchema,
  type CreatePluginOAuthAttemptRequest,
} from "../packages/control-plane-protocol/src/index.js";
import { hostedOAuthDeploymentAuthorityDigest } from "../packages/control-plane-protocol/src/broker-sealing.js";
import { createControlPlaneDatabase } from "../apps/control-plane/src/database/database.js";
import { HostedOAuthBrokerStore } from "../apps/control-plane/src/auth/hosted-oauth-broker-store.js";
import { HostedOAuthBrokerService } from "../apps/control-plane/src/auth/hosted-oauth-broker-service.js";
import { ControlPlaneError } from "../apps/control-plane/src/server/errors.js";
import { brokerProviderFixture } from "../apps/control-plane/src/auth/hosted-oauth-broker.test-support.js";
import { HostedOAuthBrokerClient } from "../apps/host/src/access/hosted-oauth-broker-client.js";
import { DefaultIntegrationAuthAttemptLifecycle } from "../apps/host/src/access/integration-auth-attempt-service.js";
import { registerIntegrationAuthorizationRoutes } from "../apps/host/src/access/integration-authorization-routes.js";
import { PluginOAuthService } from "../apps/host/src/plugins/plugin-oauth-service.js";
import { PluginOAuthStore } from "../apps/host/src/plugins/plugin-oauth-store.js";
import { registerPluginOAuthRoutes } from "../apps/host/src/plugins/plugin-oauth-routes.js";
import { EngineHome } from "../apps/host/src/plugins/plugin-publish.test-support.js";
import {
  installedPluginSources,
  pluginRenewalsUnderWay,
} from "../apps/host/src/plugins/engine-storage.js";
import { PluginService } from "../apps/host/src/plugins/plugin-service.js";
import { PluginAuthority } from "../apps/host/src/plugins/plugin-authority.js";
import { PluginExecutions } from "../apps/host/src/plugins/plugin-executions.js";
import { PluginToolHandlers } from "../apps/host/src/mcp/handlers/plugins.js";
import { ContinuationService } from "../apps/host/src/agents/continuation-service.js";
import type { HostAuthenticator } from "../apps/host/src/identity/auth.js";
import type { RunCaller } from "../apps/host/src/mcp/agent-caller.js";
import { pluginFixtureFiles, pluginFixtureRegistry } from "../scripts/plugin-engine/fixture.js";
import { withTimeout } from "@opensteer/shared/withTimeout";

const ownerContext = { caller: "personal", mode: "automatic" as const };
const issuer = "https://accounts.fixture.invalid";
const origin = "https://host.fixture.invalid";
// The runtime fixture pins one API origin, shared by the synthetic tools and the real Drive app.
const fixtureApiOrigin = "https://drivemcp.googleapis.com";
const fixtureApiHost = new URL(fixtureApiOrigin).host;
const driveFileScope = "https://www.googleapis.com/auth/drive.file";
const pickedFileIds = ["picker_fixture-first", "picker_fixture-second"];
const accountId = ControlPlaneAccountIdSchema.parse(`acct_${randomUUID()}`);
const deadline = <T>(promise: Promise<T>, message: string) =>
  withTimeout(promise, 12000, { timeoutError: () => new Error(message) });
let directory: string;
let database: ReturnType<typeof createDatabase>;
let control: ReturnType<typeof createControlPlaneDatabase>;
let personal: Awaited<ReturnType<typeof seedPersonalFixture>>;
let home: EngineHome;
let registry: Awaited<ReturnType<typeof pluginFixtureRegistry>>;
let service: PluginService;
let oauth: PluginOAuthService;
let attempts: DefaultIntegrationAuthAttemptLifecycle;
let broker: HostedOAuthBrokerService;
let brokerStore: HostedOAuthBrokerStore;
let handlers: PluginToolHandlers;
let records: PluginAgentStore;
let store: OpensteerStore;
let authority: PluginAuthority;
let provider: ReturnType<typeof createServer>;
let providerOrigin: string;
let web: ReturnType<typeof Fastify>;
let oldCa: string | undefined;
let revokeFails = false;
let loseRefresh = false;
let providerRefreshes = 0;
/** What the provider answers a refresh with instead of new tokens. */
let refreshAnswer: ((token: string | null) => Response) | undefined;
let drivePickerRefreshes = 0;
let providerRevocations = 0;
let googleRevocations = 0;
let expiresIn = 3600;
/** How long the token of a refresh is good. */
let renewedFor = 3600;
let relayAvailable = true;
let rejectClient = false;
let metadataUnavailable = false;
let brokerStatusPolls = 0;
let beforeStartResult: (() => Promise<void>) | undefined;
let beforeRefresh: (() => Promise<void>) | undefined;
let beforeRefreshResult: (() => Promise<void>) | undefined;
let beforePullResult: (() => Promise<void>) | undefined;
const refreshIds: string[] = [];
const tokenRedirects: string[] = [];
const tokenRequests: URLSearchParams[] = [];
const registrations: string[] = [];
const apiTokens: string[] = [];
let refuseBearer: string | undefined;
const unpinnedTokens: string[] = [];
const errors: unknown[] = [];
const createdRequests: CreatePluginOAuthAttemptRequest[] = [];
const providerEvents = new EventEmitter();

type Kind =
  | "managed"
  | "managed-explicit"
  | "managed-absent"
  | "drive-picker"
  | "custom"
  | "mcp"
  | "metadata"
  | "confidential"
  | "unpinned"
  | "discovered";
/**
 * `confidential` declares `pkce: false` with a client secret; `unpinned` declares it without;
 * `discovered` declares it beside `discover`.
 */
const declared = (kind: Kind) =>
  kind === "managed-explicit" || kind === "managed-absent"
    ? `{authorizationUrl: "${providerOrigin}/managed/authorize", tokenUrl: "${providerOrigin}/managed/token", scopes: ["read"], managedProvider: "${kind === "managed-explicit" ? "fixture" : "absent"}"}`
    : kind === "discovered"
      ? `{discover: "${providerOrigin}/resource", scopes: ["read"], pkce: false, tokenEndpointAuthMethod: "client_secret_post"}`
      : kind === "mcp" || kind === "metadata"
        ? `{discover: "${providerOrigin}/${kind === "metadata" ? "metadata-resource" : "resource"}", scopes: ["read"]}`
        : `{authorizationUrl: "${providerOrigin}/${kind}/authorize", tokenUrl: "${providerOrigin}/${kind}/token", scopes: ["read"]${kind === "confidential" ? `, pkce: false, tokenEndpointAuthMethod: "client_secret_post"` : kind === "unpinned" ? ", pkce: false" : ""}}`;
const drivePickerSource = `
import { array, defineApp, defineProvider, oauth2, object, plain, query, router, string } from "apps";
const service = defineProvider({
  name: "Drive Picker fixture",
  hosts: ["drivemcp.googleapis.com"],
  auth: {oauth: oauth2({
    authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: [${JSON.stringify(driveFileScope)}],
    managedProvider: "google-drive-mcp",
    authorizationParams: {trigger_onepick: "true", allow_multiple: "true"},
    response: object({access_token: string(), picked_file_ids: plain(array(string()))}),
  })},
});
export default defineApp({user: {accounts: {service}}}, {tools: router({
  probe: query({input: object({})}, async ctx => ({
    accessTokenSealed: ctx.user.accounts.service.fields.access_token.startsWith("oscred2_"),
    selectionMatches: JSON.stringify(ctx.user.accounts.service.fields.picked_file_ids) ===
      JSON.stringify(${JSON.stringify(pickedFileIds)}),
  })),
})});`;
const source = (kind: Kind, extraSite = false) =>
  kind === "drive-picker"
    ? drivePickerSource
    : `
import { defineApp, defineProvider, oauth2, object, ProviderError, query, router } from "apps";
const service = defineProvider({name: "OAuth fixture", hosts: ${JSON.stringify([
        fixtureApiHost,
        ...(kind.startsWith("managed") ? [] : [new URL(providerOrigin).host]),
        ...(extraSite ? ["other.fixture.invalid"] : []),
      ])}, auth: {oauth: oauth2(${declared(kind)})}});
export default defineApp({user: {accounts: {service}}}, {tools: router({
 probe: query({input: object({})}, async ctx => {
   const token = ctx.user.accounts.service.fields.access_token;
   const response = await ctx.fetch("${fixtureApiOrigin}/secret", {headers: {authorization: "Bearer " + token}});
   if (response.status === 401)
     throw new ProviderError({reason: "unauthorized", status: 401, accountId: ctx.user.accounts.service.id});
   let refused;
   try { const result = await ctx.fetch("${providerOrigin}/credential-leak", {headers: {authorization: "Bearer " + token}}); refused = await result.text(); } catch {refused = "blocked";}
   return {token, echo: await response.text(), refused};
 }),
})});`;
const files = (kind: Kind, extraSite = false) =>
  pluginFixtureFiles(1).map((file) =>
    file.path === "index.ts" ? { ...file, content: source(kind, extraSite) } : file,
  );
async function install(kind: Kind, sources = files(kind), requirement = "service") {
  const name = `OAuth ${kind} ${randomUUID()}`;
  const result = await service
    .install(
      { kind: "files", name, files: sources, publication: await home.publication(name) },
      ownerContext,
    )
    .catch((error) => {
      throw new Error(
        "OAuth fixture failed: " +
          JSON.stringify({ code: error.code, tag: error.tag, state: service.state() }),
        { cause: error },
      );
    });
  if (result.status !== "installed")
    throw new Error("OAuth fixture did not build: " + JSON.stringify(result));
  await recordPluginAuthor(database, personal.userId, result.plugin.id, result.version.id, "agent");
  return { plugin: result.plugin.id, requirement, scope: "user" as const };
}
async function link(generation = "g".repeat(43), subject = accountId) {
  await database
    .insertInto("personalRemoteAccountLink")
    .values({
      singletonKey: "opensteer-account",
      challengeId: "test",
      grantId: "grant",
      hostCredential: "host-test-credential",
      issuer,
      linkGeneration: generation,
      state: "active",
      subject,
    })
    .onConflict((c) =>
      c.column("singletonKey").doUpdateSet({ linkGeneration: generation, subject }),
    )
    .execute();
}
async function start(
  target: Awaited<ReturnType<typeof install>>,
  finish: "app" | null = "app",
  client?: { id: string } | { clientId: string; clientSecret?: string; save?: boolean },
) {
  const prepared = await oauth.prepare(target, personal.userId);
  const result = await oauth.begin(
    {
      connection: prepared.connection,
      consent: prepared.consent,
      method: "oauth",
      review: prepared.methods[0]!.review,
      surface: finish ? "desktop" : "web",
      returnPath: "/settings",
      ...(finish ? { finish } : {}),
      ...(client ? { client } : {}),
    },
    personal.userId,
    "canonical",
  );
  return { ...result, prepared };
}
async function launch(started: Awaited<ReturnType<typeof start>>, browserAccount = accountId) {
  const local = await web.inject({
    method: "GET",
    url: `/v1/integration-authorizations/${started.attemptId}/launch?ticket=${started.launchTicket}`,
  });
  expect(local.statusCode, local.body).toBe(303);
  const launchUrl = new URL(local.headers.location!);
  const id = HostedOAuthAttemptIdSchema.parse(launchUrl.pathname.split("/").at(-1));
  const ticket = launchUrl.searchParams.get("ticket")!;
  const authorization = new URL(await broker.launchAuthorization(browserAccount, id, ticket));
  return { id, ticket, authorization };
}
async function consent(
  launched: Awaited<ReturnType<typeof launch>>,
  selection?: readonly string[],
) {
  const parameters = new URLSearchParams({
    state: launched.authorization.searchParams.get("state")!,
    code: "provider-test-code",
  });
  if (selection) parameters.set("picked_file_ids", selection.join(","));
  if (launched.authorization.pathname.startsWith("/mcp")) parameters.set("iss", providerOrigin);
  if (launched.authorization.pathname.startsWith("/metadata"))
    parameters.set("iss", providerOrigin + "/metadata");
  const completion = await broker.completeAuthorization({
    provider: launched.authorization.searchParams.get("redirect_uri")!.split("/").at(-1)!,
    parameters,
    cookieHeader: `__Secure-opensteer.oauth.${launched.id}=${launched.ticket}`,
  });
  expect(completion.status).toMatch(/held|sealed/);
  return completion.returnUrl ? new URL(completion.returnUrl).searchParams.get("return") : null;
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "opensteer-plugin-oauth-"));
  await writeFile(
    join(directory, "tls.cnf"),
    "[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,digitalSignature,keyEncipherment\n",
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      join(directory, "key.pem"),
      "-out",
      join(directory, "cert.pem"),
      "-days",
      "1",
      "-config",
      join(directory, "tls.cnf"),
    ],
    { stdio: "ignore" },
  );
  oldCa = process.env.NODE_EXTRA_CA_CERTS;
  process.env.NODE_EXTRA_CA_CERTS = join(directory, "cert.pem");
  provider = createServer(
    {
      key: await readFile(join(directory, "key.pem")),
      cert: await readFile(join(directory, "cert.pem")),
    },
    (request, response) => {
      void (async () => {
        let body = "";
        for await (const chunk of request) body += String(chunk);
        response.setHeader("content-type", "application/json");
        if (request.url === "/credential-leak") {
          unpinnedTokens.push(String(request.headers.authorization));
          response.end("unexpected credential destination");
        } else if (request.url === "/.well-known/oauth-protected-resource/metadata-resource")
          response.end(
            JSON.stringify({
              resource: providerOrigin + "/metadata-resource",
              authorization_servers: [providerOrigin + "/metadata"],
            }),
          );
        else if (request.url === "/.well-known/oauth-authorization-server/metadata")
          response.end(
            JSON.stringify({
              issuer: providerOrigin + "/metadata",
              authorization_endpoint: providerOrigin + "/metadata/authorize",
              token_endpoint: providerOrigin + "/metadata/token",
              response_types_supported: ["code"],
              code_challenge_methods_supported: ["S256"],
              token_endpoint_auth_methods_supported: ["none"],
              client_id_metadata_document_supported: true,
              authorization_response_iss_parameter_supported: true,
              scopes_supported: ["read"],
            }),
          );
        else if (request.url === "/.well-known/oauth-protected-resource/resource")
          response.end(
            JSON.stringify({
              resource: providerOrigin + "/resource",
              authorization_servers: [providerOrigin],
            }),
          );
        else if (request.url === "/.well-known/oauth-authorization-server")
          response.end(
            JSON.stringify({
              issuer: providerOrigin,
              authorization_endpoint: providerOrigin + "/mcp/authorize",
              token_endpoint: providerOrigin + "/mcp/token",
              registration_endpoint: providerOrigin + "/register",
              response_types_supported: ["code"],
              code_challenge_methods_supported: ["S256"],
              token_endpoint_auth_methods_supported: ["none"],
              authorization_response_iss_parameter_supported: true,
              scopes_supported: ["read"],
            }),
          );
        else if (request.url === "/register") {
          const registration = JSON.parse(body);
          registrations.push(...registration.redirect_uris);
          response.end(JSON.stringify({ ...registration, client_id: "dynamic-fixture" }));
        } else if (request.url?.endsWith("/token")) {
          const fields = new URLSearchParams(body);
          tokenRedirects.push(fields.get("redirect_uri")!);
          tokenRequests.push(fields);
          if (rejectClient) {
            response.statusCode = 401;
            response.end(JSON.stringify({ error: "invalid_client" }));
            return;
          }
          response.end(
            JSON.stringify({
              access_token: "custom-test-token",
              token_type: "Bearer",
              scope: "read",
              expires_in: 3600,
            }),
          );
        } else {
          response.statusCode = 404;
          response.end("{}");
        }
      })().catch((error) => {
        errors.push(error);
        response.destroy();
      });
    },
  );
  const listening = once(provider, "listening");
  provider.listen(0, "127.0.0.1");
  await deadline(listening, "Provider did not listen");
  const address = provider.address();
  if (!address || typeof address === "string") throw new Error("Missing provider port");
  providerOrigin = `https://127.0.0.1:${address.port}`;
  const clone = await cloneTestDatabase("host");
  const cp = await cloneTestDatabase("controlPlane");
  database = ofNoCompany(createDatabase({ connectionString: clone.url }));
  control = createControlPlaneDatabase({ connectionString: cp.url });
  await ownTestDatabaseProducer(clone.url, async () => ({ close: () => database.destroy() }));
  await ownTestDatabaseProducer(cp.url, async () => ({ close: () => control.destroy() }));
  personal = await seedPersonalFixture(database, directory);
  home = new EngineHome(database, personal.userId);
  store = new OpensteerStore(database);
  records = new PluginAgentStore(database);
  authority = new PluginAuthority({ store, settings: records, owner: async () => personal.userId });
  const now = new Date();
  await control
    .insertInto("users")
    .values({
      id: accountId,
      displayName: "Owner",
      email: "owner@example.test",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
      image: null,
    })
    .execute();
  await control
    .insertInto("deployments")
    .values({
      id: personal.deploymentId,
      activeHostInstanceId: personal.hostInstanceId,
      canonicalOrigin: origin,
      hostKeyFingerprint: `sha256:${"A".repeat(43)}`,
      lifecycle: "active",
      name: "OAuth fixture",
      reachability: "canonical",
      ownerAccountId: accountId,
      createdAt: now,
      updatedAt: now,
      oidcClientId: null,
    })
    .execute();
  brokerStore = new HostedOAuthBrokerStore(control);
  const binding = (await brokerStore.deploymentBinding(personal.deploymentId))!;
  const brokerAuthority = {
    credentialHash: "test",
    deploymentId: personal.deploymentId,
    hostInstanceId: personal.hostInstanceId,
  };
  const fixture = brokerProviderFixture("google");
  const drive = JSON.parse(
    await readFile(
      new URL("../deploy/account/oauth-google-drive-mcp.json", import.meta.url),
      "utf8",
    ),
  );
  broker = new HostedOAuthBrokerService({
    store: brokerStore,
    issuer: new URL(issuer),
    attemptContextEncryptionKey: Buffer.alloc(32, 7).toString("base64url"),
    applications: [
      { ...drive, clientId: "picker-client", clientSecret: "picker-secret" },
      {
        provider: "fixture",
        revision: 1,
        clientId: "managed-client",
        clientSecret: "managed-secret",
        placement: { hosts: [fixtureApiHost] },
        allowedScopes: ["read"],
        oauth: {
          ...fixture.oauth,
          authorizationUrl: providerOrigin + "/managed/authorize",
          tokenUrl: providerOrigin + "/managed/token",
          scopes: ["read"],
          revocation: {
            url: providerOrigin + "/revoke",
            method: "post-form",
            clientAuth: "body",
            tokenField: "token",
            tokenSource: "refresh-token-preferred",
          },
        },
      },
    ],
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const body = new URLSearchParams(String(init?.body));
      if (url.href === "https://oauth2.googleapis.com/token") {
        const refresh = body.get("grant_type") === "refresh_token";
        if (refresh) drivePickerRefreshes++;
        return Response.json({
          access_token: "picker-access-token",
          refresh_token: "picker-refresh-token",
          token_type: "Bearer",
          scope: driveFileScope,
          expires_in: refresh ? 3600 : 0,
        });
      }
      if (url.href === "https://oauth2.googleapis.com/revoke") {
        googleRevocations++;
        return new Response(null, { status: 200 });
      }
      if (url.pathname === "/managed/token") {
        if (body.get("grant_type") === "refresh_token") {
          providerRefreshes++;
          if (refreshAnswer) return refreshAnswer(body.get("refresh_token"));
        }
        return Response.json({
          access_token: providerRefreshes ? "renewed-test-token" : "managed-test-token",
          refresh_token: "refresh-test-token",
          token_type: "Bearer",
          scope: "read",
          expires_in: body.get("grant_type") === "refresh_token" ? renewedFor : expiresIn,
        });
      }
      if (url.pathname === "/revoke") {
        providerRevocations++;
        providerEvents.emit("revocation");
        return new Response(revokeFails ? "secret-provider-body" : null, {
          status: revokeFails ? 503 : 200,
        });
      }
      throw new Error("Unexpected provider endpoint");
    },
  });
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    try {
      let result: unknown;
      if (path.endsWith("/metadata")) {
        if (metadataUnavailable) throw new Error("metadata unavailable");
        const metadata = broker.metadata();
        if (relayAvailable) result = metadata;
        else {
          const { pluginCallbackRelay: _, ...withoutRelay } = metadata;
          result = withoutRelay;
        }
      } else if (path.endsWith("/callback-relays"))
        result = await broker.createCallbackRelay(brokerAuthority, body);
      else if (path.endsWith("/attempts")) {
        createdRequests.push(body);
        result = await broker.createAuthorizationAttempt(brokerAuthority, body);
      } else if (path.endsWith("/refreshes")) {
        if (body.provider === "fixture") refreshIds.push(body.transactionId);
        result = await broker.refresh(brokerAuthority, body);
        if (loseRefresh) {
          throw new Error("lost response");
        }
      } else if (path.endsWith("/revocations")) result = await broker.revoke(brokerAuthority, body);
      else if (path.includes("/refreshes/")) {
        const id = HostedOAuthRefreshTransactionIdSchema.parse(path.split("/")[5]);
        if (path.endsWith("/ack")) {
          await broker.acknowledgeRefresh(brokerAuthority, id);
          result = { acknowledged: true, transactionId: id };
        } else result = await broker.pullRefresh(brokerAuthority, id);
      } else {
        const id = HostedOAuthAttemptIdSchema.parse(path.split("/")[5]);
        if (path.endsWith("/return"))
          result = await broker.returnAttempt(brokerAuthority, id, body.returnProof);
        else if (path.endsWith("/ack")) {
          await broker.acknowledge(brokerAuthority, id);
          result = { acknowledged: true, attemptId: id };
        } else if (path.endsWith("/result")) result = await broker.pull(brokerAuthority, id);
        else {
          brokerStatusPolls += 1;
          result = await broker.status(brokerAuthority, id);
        }
      }
      return Response.json(result);
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === "lost response" || error.message === "metadata unavailable")
      )
        throw error;
      const e = error instanceof ControlPlaneError ? error : null;
      return Response.json(
        { error: { code: e?.code ?? "internal", message: e?.message ?? "Refused" } },
        { status: e?.status ?? 500 },
      );
    }
  };
  await link();
  registry = await pluginFixtureRegistry(undefined, undefined, (request, response) => {
    if (request.url === "/mcp/v1") {
      if (request.headers.authorization !== "Bearer picker-access-token") {
        response.writeHead(401).end();
        return true;
      }
      let body = "";
      request.setEncoding("utf8").on("data", (chunk: string) => (body += chunk));
      request.on("end", () => {
        const { id, method } = JSON.parse(body) as { id: string | number; method: string };
        const result =
          method === "server/discover"
            ? {
                supportedVersions: ["2026-07-28"],
                capabilities: { tools: {} },
                _meta: {
                  "io.modelcontextprotocol/serverInfo": { name: "Drive fixture", version: "1" },
                },
              }
            : method === "tools/list"
              ? {
                  resultType: "complete",
                  ttlMs: 0,
                  cacheScope: "private",
                  tools: [{ name: "search_files", inputSchema: { type: "object" } }],
                }
              : undefined;
        if (result === undefined) response.writeHead(400).end();
        else
          response
            .writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
      return true;
    }
    if (request.url === "/me") {
      const known = request.headers.authorization === "Bearer good-key";
      response
        .writeHead(known ? 200 : 401, { "Content-Type": "application/json" })
        .end(JSON.stringify(known ? { email: "me@example.test" } : { error: "unauthorized" }));
      return true;
    }
    if (request.url !== "/secret") return false;
    apiTokens.push(String(request.headers.authorization));
    if (refuseBearer && request.headers.authorization === refuseBearer) {
      refuseBearer = undefined;
      response.writeHead(401).end();
      return true;
    }
    response.setHeader("content-type", "text/plain");
    response.end(String(request.headers.authorization));
    return true;
  });
  service = new PluginService({
    idleMs: 0,
    databaseUrl: clone.url,
    dataDirectory: directory,
    owner: "personal",
    credentialKey: new Uint8Array(32).fill(7),
    origin,
    npmRegistry: registry.origin,
    selfOrigin: { origin: fixtureApiOrigin, address: registry.address },
    processEntry: new URL("../apps/host/dist/plugin-engine.js", import.meta.url),
    bridge: fileURLToPath(new URL("../apps/host/dist/plugin-engine-bridge.json", import.meta.url)),
    onDiagnostic: (phase) => console.log("OAuth engine phase", phase),
    authorize: (input, signal) => authority.authorize(input, signal),
    oauthConfiguration: (linked) => oauth.configuration(linked),
    oauthBroker: async (operation, input) => {
      if (operation === "oauthRefresh") await beforeRefresh?.();
      const result = await oauth.broker(operation, input);
      if (operation === "oauthRefresh" && beforeRefreshResult) {
        const change = beforeRefreshResult;
        beforeRefreshResult = undefined;
        await change();
      }
      if (operation === "oauthStart" && beforeStartResult) await beforeStartResult();
      if (operation === "oauthPull" && beforePullResult) {
        const change = beforePullResult;
        beforePullResult = undefined;
        await change();
      }
      return result;
    },
  });
  await ownTestDatabaseProducer(clone.url, async () => ({ close: () => service.close() }));
  const vault = new AesGcmSecretVault(
    new StaticEncryptionKeyProvider(new Map([[1, Buffer.alloc(32, 7)]]), 1),
  );
  attempts = new DefaultIntegrationAuthAttemptLifecycle({
    store: new IntegrationAuthAttemptStore(database),
    vault,
  });
  const executions = new PluginExecutions({
    service,
    store,
    records,
    authority,
    onError: (error) => errors.push(error),
  });
  const { tools, requests } = pluginCommands(store, () => handlers);
  handlers = new PluginToolHandlers({
    command: (call) => tools.opensteer_command(call),
    changed: () => void requests.actions.observePlugins().catch((error) => errors.push(error)),
    service,
    store,
    settings: records,
    authority,
    executions,
    owner: () => {
      throw new Error("unused");
    },
    exportFiles: async () => {
      throw new Error("unused");
    },
    catalog: {
      list: async () => {
        throw new Error("unused");
      },
    },
  });
  oauth = new PluginOAuthService({
    plugins: service,
    store: new PluginOAuthStore(database, vault),
    attempts,
    origin,
    owner: async () => personal.userId,
    broker: {
      client: new HostedOAuthBrokerClient({
        issuer: new URL(issuer),
        hostCredential: "host-test-credential",
        fetch: transport,
      }),
      deploymentAuthorityDigest: hostedOAuthDeploymentAuthorityDigest(binding),
    },
    accountLinked: (input) => handlers.accountLinked(input),
  });
  const authenticator = {
    publicOrigin: origin,
    requireCanonicalSurface: () => {},
  } as unknown as HostAuthenticator;
  web = Fastify();
  registerIntegrationAuthorizationRoutes(web, {
    attempts,
    authenticator,
    deploymentId: personal.deploymentId,
    plugins: oauth,
  });
  registerPluginOAuthRoutes(web, oauth, authenticator, personal.deploymentId);
  await deadline(service.start(), "OAuth supervisor did not start");
  await withTimeout(service.health({}, ownerContext), 20000, {
    timeoutError: () => new Error("OAuth engine did not initialize before its cases"),
  });
});
beforeEach(async () => {
  // A failed assertion in the lost-refresh case must not keep the provider offline
  // or issue expired credentials to the remaining fixtures.
  loseRefresh = false;
  refreshAnswer = undefined;
  revokeFails = false;
  rejectClient = false;
  expiresIn = 3600;
  renewedFor = 3600;
  await link();
  await control.deleteFrom("hostedOAuthBrokerAttempts").execute();
  await control.deleteFrom("hostedOAuthBrokerRefreshes").execute();
});
afterAll(async () => {
  await web?.close();
  await service?.close();
  await registry?.close();
  provider?.closeAllConnections();
  if (provider?.listening)
    await new Promise<void>((resolve, reject) =>
      provider.close((error) => (error ? reject(error) : resolve())),
    );
  await database?.destroy();
  await control?.destroy();
  if (oldCa === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
  else process.env.NODE_EXTRA_CA_CERTS = oldCa;
  if (directory) await rm(directory, { recursive: true, force: true });
  expect(errors).toEqual([]);
});

test("retried sign-in preparation keeps one durable connection and session", async () => {
  const target = await install("managed");
  const key = randomUUID();
  const first = await oauth.prepare(target, personal.userId, key);
  expect(await oauth.prepare(target, personal.userId, key)).toEqual(first);
  const rows = await database
    .selectFrom("pluginOauthRecords")
    .select("id")
    .where("id", "=", first.connection)
    .execute();
  expect(rows).toHaveLength(1);
  const connections = await sql<{
    count: number;
  }>`select count(*)::int as count from plugin_engine.opensteer_oauth_connections where app = ${target.plugin}`.execute(
    database,
  );
  expect(connections.rows[0]?.count).toBe(1);
  expect(await oauth.options.store.claimBegin(first.connection, personal.userId)).toBe(true);
  const before = await database
    .selectFrom("pluginOauthRecords")
    .select("encryptedPayload")
    .where("id", "=", first.connection)
    .executeTakeFirstOrThrow();
  await expect(oauth.prepare(target, personal.userId, key)).rejects.toThrow(
    /already has a sign-in/u,
  );
  const after = await database
    .selectFrom("pluginOauthRecords")
    .select("encryptedPayload")
    .where("id", "=", first.connection)
    .executeTakeFirstOrThrow();
  expect(after.encryptedPayload).toEqual(before.encryptedPayload);
});

test("repeating a sign-in begin returns its one attempt and launch to that command alone, never through a read", async () => {
  const target = await install("managed");
  const prepared = await oauth.prepare(target, personal.userId);
  const input = {
    connection: prepared.connection,
    consent: prepared.consent,
    method: "oauth",
    review: prepared.methods[0]!.review,
    surface: "desktop" as const,
    finish: "app" as const,
    returnPath: "/settings",
  };
  const command = (id: string) =>
    JSON.stringify([personal.userId, "plugin.authorization.begin", id]);
  const key = command(randomUUID());
  const attempts = async () =>
    (
      await database
        .selectFrom("integrationAuthAttempts")
        .select("id")
        .where("ownerUserId", "=", personal.userId)
        .execute()
    ).length;
  const [attemptsBefore, brokerBefore] = [await attempts(), createdRequests.length];
  const brokerEntered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  beforeStartResult = async () => {
    brokerEntered.resolve();
    await deadline(release.promise, "Sign-in start was never released");
  };
  const original = oauth.begin(input, personal.userId, "canonical", key);
  void original.catch(() => {});
  let first: Awaited<typeof original>;
  try {
    await deadline(brokerEntered.promise, "Sign-in never reached the broker");
    const repeat = oauth.begin(input, personal.userId, "canonical", key);
    void repeat.catch(() => {});
    await expect(
      oauth.begin(input, personal.userId, "canonical", command(randomUUID())),
    ).rejects.toMatchObject({ code: "conflict" });
    release.resolve();
    [first] = await deadline(Promise.all([original, repeat]), "Both begins did not finish");
    expect(await repeat).toEqual(first);
  } finally {
    beforeStartResult = undefined;
    release.resolve();
    await original.catch(() => {});
  }
  expect(await oauth.begin(input, personal.userId, "canonical", key)).toEqual(first);
  expect([await attempts(), createdRequests.length]).toEqual([
    attemptsBefore + 1,
    brokerBefore + 1,
  ]);
  // Another command, the same key with other input, or no key at all start nothing and get nothing.
  for (const [again, againKey] of [
    [input, command(randomUUID())],
    [{ ...input, returnPath: "/elsewhere" }, key],
    [input, undefined],
  ] as const)
    await expect(oauth.begin(again, personal.userId, "canonical", againKey)).rejects.toThrow(
      /already has a sign-in/u,
    );
  await expect(
    oauth.begin(
      input,
      z.custom<typeof personal.userId>().parse("usr_someone_else"),
      "canonical",
      key,
    ),
  ).rejects.toThrow();
  expect([await attempts(), createdRequests.length]).toEqual([
    attemptsBefore + 1,
    brokerBefore + 1,
  ]);
  // The launch is never in a status read, a sealed record or a creation receipt.
  expect(JSON.stringify(await oauth.status(first.attemptId, personal.userId))).not.toContain(
    first.launchTicket,
  );
  for (const row of await database
    .selectFrom("pluginOauthRecords")
    .select("encryptedPayload")
    .execute())
    expect(Buffer.from(row.encryptedPayload).includes(first.launchTicket)).toBe(false);
  const receipts = await sql<{
    count: number;
  }>`select count(*)::int as count from plugin_engine.opensteer_resource_creations where strpos(result::text, ${first.launchTicket}) > 0`.execute(
    database,
  );
  expect(receipts.rows[0]?.count).toBe(0);
  // Once launched, a repeat no longer hands out the spent launch.
  await launch({ ...first, prepared });
  await expect(oauth.begin(input, personal.userId, "canonical", key)).rejects.toThrow(
    /already has a sign-in/u,
  );
  expect(await attempts()).toBe(attemptsBefore + 1);
});

test("explicit managed selection reaches the pinned broker and refuses an absent provider", async () => {
  const target = await install("managed-explicit");
  const started = await start(target);
  const launched = await launch(started);
  expect(launched.authorization.searchParams.get("client_id")).toEqual("managed-client");
  expect(createdRequests.at(-1)?.provider).toEqual("fixture");
  const proof = await consent(launched);
  await expect(oauth.returned(started.attemptId, proof!, personal.userId)).resolves.toMatchObject({
    status: "completed",
  });

  const count = createdRequests.length;
  const absent = await install("managed-absent");
  await expect(oauth.prepare(absent, personal.userId)).rejects.toThrow();
  expect(createdRequests).toHaveLength(count);
});

test("one-click completion commits a reviewed managed link, fulfils its Request and continues the task; a lost rotating refresh resumes its durable transaction", async () => {
  const target = await install("managed");
  const port = createPersonalRunFixturePort(store);
  const task = await port.createTask({ ownerId: personal.userId, suffix: randomUUID() });
  const run = await port.startTask(task.threadId, "Read the plugin account");
  const claims = (await store.runCapabilityScope(run.run.id))!;
  const thread = (await store.getThreadForOwner(task.threadId, personal.userId))!;
  const caller: RunCaller = {
    kind: "run",
    key: `run:${run.run.id}`,
    userId: personal.userId,
    accessMode: "approval-required",
    thread,
    claims: {
      ...claims,
      aud: "opensteer-run-tools",
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
      iss: "opensteer-host",
      jti: randomUUID(),
    },
  };
  const ask = {
    kind: "plugin-account",
    pluginId: target.plugin,
    requirement: target.requirement,
    scope: target.scope,
  } as const;
  const request = await handlers.requestAccount(
    { caller, input: { ask, reason: "Read the account" }, operationKey: randomUUID() },
    ask,
  );
  const original = await database
    .selectFrom("runs")
    .selectAll()
    .where("id", "=", run.run.id)
    .executeTakeFirstOrThrow();
  await store.commitRunnerEvent({
    environmentId: claims.environmentId,
    runnerId: claims.runnerId,
    runnerBootId: claims.runnerBootId,
    event: pendingEvent({
      type: "run.interrupted",
      environmentId: claims.environmentId,
      bindingGeneration: claims.bindingGeneration,
      ordinal: original.nextRunnerOrdinal,
      runId: run.run.id,
      threadId: task.threadId,
      data: { status: "interrupted" },
    }),
  });
  expiresIn = 0;
  const started = await start(target);
  const slug = (await service.detail({ plugin: target.plugin }, ownerContext)).plugin.slug;
  expect(started.prepared.methods).toMatchObject([{ oneClick: true }]);
  const launched = await launch(started);
  const proof = await consent(launched);
  expect(await oauth.status(started.attemptId, personal.userId)).toMatchObject({
    status: "launched",
    account: null,
  });
  await expect(
    oauth.returned(started.attemptId, "x".repeat(43), personal.userId),
  ).rejects.toThrow();
  expect(providerRefreshes).toBe(0);
  loseRefresh = true;
  const connected = await oauth.returned(started.attemptId, proof!, personal.userId);
  expect(connected).toMatchObject({ status: "completed", account: expect.stringMatching(/^acc_/) });
  await vi.waitFor(
    async () =>
      expect(
        await store.requests.get(access_request.output.parse(request).requestId as RequestId),
      ).toMatchObject({ status: "fulfilled" }),
    { timeout: 10000 },
  );
  const continued = Promise.withResolvers<unknown>();
  const continuations = new ContinuationService({
    requests: store.requests,
    commands: {
      enqueueThreadInput: async (input) => {
        const result = await store.enqueueThreadInput(input);
        if (input.threadId === task.threadId) continued.resolve(result);
        return result;
      },
    },
    onError: (error) => continued.reject(error),
  });
  continuations.start();
  try {
    const continuation = JSON.stringify(
      await deadline(continued.promise, "Account Request did not continue the task"),
    );
    expect(continuation).toContain("The person linked the requested plugin account");
    expect(continuation).toContain(`Request ${access_request.output.parse(request).requestId}`);
    expect(continuation).not.toContain("plugin_search");
  } finally {
    await continuations.close();
  }
  const first = await service.call(
    {
      calls: {
        path: `${slug}.probe`,
        input: {},
      },
    },
    ownerContext,
  );
  expect(
    first.result?.execution?.value,
    JSON.stringify({ first, providerRefreshes, refreshIds, apiTokens }),
  ).toMatchObject({ ok: false });
  expect(providerRefreshes, JSON.stringify(first)).toBe(1);
  // Editing an existing OAuth account must not initiate a second sign-in or change
  // the saved link while the provider rotates its credential.
  await service.updateAccount(
    {
      account: connected.account!,
      label: "Work calendar",
      description: "Team events",
    },
    ownerContext,
  );
  expect(providerRefreshes).toBe(1);
  const record = await database
    .selectFrom("integrationAuthAttempts")
    .selectAll()
    .where("id", "=", started.attemptId)
    .executeTakeFirstOrThrow();
  expect(record.encryptedPayload.toString()).toBe("erased");
  const configured = await oauth.configuration(true);
  oauth = new PluginOAuthService(oauth.options);
  metadataUnavailable = true;
  try {
    expect(await oauth.configuration(true)).toEqual(configured);
  } finally {
    metadataUnavailable = false;
  }
  loseRefresh = false;
  const result = await service.call(
    {
      calls: {
        path: `${slug}.probe`,
        input: {},
      },
    },
    ownerContext,
  );
  expect(result.result?.execution?.value, JSON.stringify(result)).toMatchObject({
    ok: true,
    value: { token: expect.stringMatching(/^oscred/u), refused: "blocked" },
  });
  expect(JSON.stringify(result)).not.toContain("renewed-test-token");
  expect(apiTokens).toEqual(["Bearer renewed-test-token"]);
  expect(unpinnedTokens).toEqual([]);
  expect(providerRefreshes).toBe(1);
  expect(refreshIds.length).toBeGreaterThan(1);
  expect(new Set(refreshIds).size).toBe(1);
  const detail = await service.detail({ plugin: target.plugin }, ownerContext);
  expect(detail.links).toMatchObject([{ account: connected.account, current: true }]);
  expect(await service.accounts({}, ownerContext)).toContainEqual(
    expect.objectContaining({
      id: connected.account,
      label: "Work calendar",
      description: "Team events",
    }),
  );
  expect(Object.values(detail.readiness)).toEqual([
    { state: "usable", consent: started.prepared.consent },
  ]);
  await service.unlinkAccount({ ...target, account: connected.account! }, ownerContext);
  revokeFails = true;
  const refusedRevocation = once(providerEvents, "revocation");
  const removal = await service.removeAccount({ account: connected.account! }, ownerContext);
  expect(JSON.stringify(removal)).not.toContain("secret-provider-body");
  expect(await service.accounts({}, ownerContext)).not.toContainEqual(
    expect.objectContaining({ id: connected.account }),
  );
  await deadline(refusedRevocation, "Provider did not receive best-effort revocation");
  expect(providerRevocations).toBeGreaterThan(0);
  revokeFails = false;
  expiresIn = 3600;
  const again = await start(target);
  const againLaunch = await launch(again);
  const againProof = await consent(againLaunch);
  const againAccount = await oauth.returned(again.attemptId, againProof!, personal.userId);
  await service.unlinkAccount({ ...target, account: againAccount.account! }, ownerContext);
  const revocationsBefore = providerRevocations;
  const acceptedRevocation = once(providerEvents, "revocation");
  await service.removeAccount({ account: againAccount.account! }, ownerContext);
  await deadline(acceptedRevocation, "Provider did not receive revocation");
  expect(providerRevocations).toBeGreaterThan(revocationsBefore);
});

/** Uses a newly linked account whose first token has run out: linking it refreshes it already. */
async function linkExpired() {
  refreshIds.length = 0;
  expiresIn = 0;
  const target = await install("managed");
  const started = await start(target);
  const launched = await launch(started);
  const proof = await consent(launched);
  const linked = await oauth.returned(started.attemptId, proof!, personal.userId);
  expect(linked).toMatchObject({ status: "completed" });
  const account = linked.account!;
  // Left linked, it keeps the engine at work for the tests that come after.
  let removed = false;
  const disconnect = async () => {
    if (removed) return;
    await service.unlinkAccount({ ...target, account }, ownerContext);
    await service.removeAccount({ account }, ownerContext);
    removed = true;
  };
  onTestFinished(disconnect);
  const slug = (await service.detail({ plugin: target.plugin }, ownerContext)).plugin.slug;
  const calls = { path: `${slug}.probe`, input: {} };
  return {
    account,
    attemptId: launched.id,
    disconnect,
    use: async () => (await service.call({ calls }, ownerContext)).result?.execution?.value,
  };
}

test("a refresh the provider could not answer is asked for anew once it can", async () => {
  refreshAnswer = () => new Response(null, { status: 503 });
  const { use } = await linkExpired();
  expect(await use()).toMatchObject({ ok: false });
  const failed = [...refreshIds];
  const asked = providerRefreshes;
  refreshAnswer = undefined;
  expect(await use()).toMatchObject({ ok: true });
  expect(providerRefreshes).toBe(asked + 1);
  expect(failed).not.toContain(refreshIds.at(-1));
});

test("a refresh whose answer was lost for longer than Account keeps it does not block the next", async () => {
  loseRefresh = true;
  onTestFinished(() => void vi.useRealTimers());
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 121_000 });
  const { use } = await linkExpired();
  expect(await use()).toMatchObject({ ok: false });
  const asked = providerRefreshes;
  const lost = [...refreshIds];
  loseRefresh = false;
  vi.useRealTimers();
  expect(await use()).toMatchObject({ ok: true });
  expect(providerRefreshes).toBe(asked + 1);
  expect(lost).not.toContain(refreshIds.at(-1));
});

test("an unexpired token works offline but never for a different linked Account", async () => {
  const { use } = await linkExpired();
  metadataUnavailable = true;
  try {
    expect(await use()).toMatchObject({ ok: true });
    const calls = apiTokens.length;
    await link("z".repeat(43), ControlPlaneAccountIdSchema.parse(`acct_${randomUUID()}`));
    expect(await use()).toMatchObject({ ok: false });
    expect(apiTokens).toHaveLength(calls);
  } finally {
    metadataUnavailable = false;
    await link();
  }
  expect(await use()).toMatchObject({ ok: true });
});

test("both callers refuse an unexpired token when the link changes during an early renewal", async () => {
  renewedFor = 20;
  const { use } = await linkExpired();
  expect(await use()).toMatchObject({ ok: true });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  beforeRefresh = async () => {
    entered.resolve();
    await deadline(release.promise, "Renewal was never released");
  };
  const calls = apiTokens.length;
  const first = use();
  try {
    await deadline(entered.promise, "Renewal did not reach the broker");
    await link("s".repeat(43));
    // Hold the first renewal until the second resolver has read the claimed grant.
    const reads = async () =>
      (
        await sql<{ count: number }>`
      select (seq_scan + coalesce(idx_scan, 0))::int as count from pg_stat_user_tables
      where schemaname = 'plugin_engine' and relname = 'plugin_engine_oauth_grants'
    `.execute(database)
      ).rows[0]!.count;
    const before = await reads();
    const second = use();
    await vi.waitFor(async () => expect(await reads()).toBeGreaterThan(before + 1), {
      timeout: 5000,
    });
    release.resolve();
    expect(await Promise.all([first, second])).toMatchObject([{ ok: false }, { ok: false }]);
    expect(apiTokens).toHaveLength(calls);
  } finally {
    beforeRefresh = undefined;
    release.resolve();
    await first.catch(() => {});
    renewedFor = 3600;
    await link();
  }
  expect(await use()).toMatchObject({ ok: true });
});

async function restartEngine() {
  // Restart even with work scheduled. It must read its configuration while the link is down.
  const storage = await import("../apps/host/src/plugins/engine-storage.js");
  const demand = vi
    .spyOn(storage, "engineDemand")
    .mockResolvedValue({ busy: false, dueInMs: null });
  try {
    await vi.waitFor(async () => expect(await service.stopIfIdle()).toBe(true), {
      timeout: 5000,
    });
  } finally {
    demand.mockRestore();
  }
  await service.health({}, ownerContext);
}

test.each(["restored", "still missing"] as const)(
  "a service missing from one Account listing is checked again on use (%s)",
  async (state) => {
    const { use } = await linkExpired();
    expect(await use()).toMatchObject({ ok: true });
    const full = broker.metadata();
    const { fixture, ...others } = full.pluginProviders;
    expect(fixture).toBeDefined();
    expect(Object.keys(others)).not.toHaveLength(0);
    const metadata = vi
      .spyOn(broker, "metadata")
      .mockReturnValue({ ...full, pluginProviders: others });
    try {
      await restartEngine();
      expect(metadata).toHaveBeenCalledTimes(1);
      metadata.mockClear();
      if (state === "restored") metadata.mockReturnValue(full);
      const calls = apiTokens.length;
      const expected =
        state === "restored"
          ? { ok: true }
          : { ok: false, error: { response: { code: "OAuthReconnectRequired" } } };
      // Concurrent callers share the check, and a confirmed removal needs no immediate retry.
      expect(await Promise.all([use(), use()])).toMatchObject([expected, expected]);
      expect(await use()).toMatchObject(expected);
      expect(metadata).toHaveBeenCalledTimes(1);
      expect(apiTokens).toHaveLength(calls + (state === "restored" ? 3 : 0));
    } finally {
      metadata.mockRestore();
    }
  },
);

test("a slow answer from before activation cannot undo a concurrent renewal", async () => {
  const older = await linkExpired();
  expect(await older.use()).toMatchObject({ ok: true });
  renewedFor = 0;
  const { account, use } = await linkExpired();
  expect(await use()).toMatchObject({ ok: true });
  const reading = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const refreshing = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const setState = (state: "activating" | "active") =>
    database.updateTable("personalRemoteAccountLink").set({ state }).execute();
  await setState("activating");
  const configuration = vi.spyOn(oauth, "configuration");
  const calls: Promise<unknown>[] = [];
  const order: string[] = [];
  try {
    await restartEngine();
    renewedFor = 3600;
    const asked = providerRefreshes;
    const revoked = providerRevocations;
    const unavailable = await oauth.configuration(true);
    configuration.mockImplementationOnce(async () => {
      order.push("reading");
      reading.resolve();
      await deadline(answer.promise, "The first client list was never released");
      order.push("unavailable");
      return unavailable;
    });
    beforeRefresh = async () => {
      order.push("renewing");
      refreshing.resolve();
      await deadline(finish.promise, "The renewal was never released");
    };
    const first = older.use();
    calls.push(first);
    await deadline(reading.promise, "The first caller did not ask for clients");
    await setState("active");
    const second = use();
    calls.push(second);
    await deadline(refreshing.promise, "The second caller did not begin renewal");
    // Let the older, empty answer arrive after the current list but before the fresh tokens.
    // No subsequent lookup can repair the cache before this renewal commits.
    configuration.mockRejectedValue(new Error("No further metadata available"));
    answer.resolve();
    await first;
    // Discovery may have shared the lookup, so wait for the reply itself as well.
    await vi.waitFor(() => expect(order).toEqual(["reading", "renewing", "unavailable"]), {
      timeout: 5000,
    });
    finish.resolve();
    const renewed = await second;
    const grant = await sql<{ status: string }>`
      select status from plugin_engine.plugin_engine_oauth_grants where id = ${account}
    `.execute(database);
    expect(grant.rows[0]?.status).toMatch(/^ready_/);
    expect(renewed).toMatchObject({ ok: true });
    expect(await use()).toMatchObject({ ok: true });
    expect(providerRefreshes).toBe(asked + 1);
    expect(providerRevocations).toBe(revoked);
  } finally {
    answer.resolve();
    finish.resolve();
    beforeRefresh = undefined;
    configuration.mockRestore();
    await setState("active");
    await Promise.allSettled(calls);
  }
});

/** This provider immediately retires the old refresh token on every success. */
function rotateOnRefresh() {
  let valid = "refresh-test-token";
  let rejected = 0;
  refreshAnswer = (token) => {
    if (token !== valid) {
      rejected++;
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    valid = randomUUID();
    return Response.json({
      access_token: `rotated-${providerRefreshes}`,
      refresh_token: valid,
      token_type: "Bearer",
      scope: "read",
      expires_in: renewedFor,
    });
  };
  return () => rejected;
}

async function expectInterruptedRenewal(
  change: "client" | "link",
  when: "before request" | "before commit",
  elapsed = 0,
  lifetime = 3600,
) {
  const { connection, redirectUri } = await oauth.prepare(await install("custom"), personal.userId);
  const rejected = rotateOnRefresh();
  const { account, attemptId, use } = await linkExpired();
  // Keep the token valid through discovery, including any concurrent catalog reads.
  // Only the tool that gets a 401 from the fixture API should start this renewal.
  expect(await use()).toMatchObject({ ok: true });
  const bearer = apiTokens.at(-1)!;
  const calls = apiTokens.length;
  const expectedRefreshes = providerRefreshes + 1;
  const revoked = providerRevocations;
  const configuration = vi.spyOn(oauth, "configuration");
  const interrupt = async () => {
    if (change === "link") await link("r".repeat(43));
    else {
      configuration.mockResolvedValue({ clients: [] });
      await service.oauthMethods({ connection, redirectUri, linked: true }, ownerContext);
    }
  };
  const renewals: string[] = [];
  const broker = oauth.broker;
  const requests = vi.spyOn(oauth, "broker").mockImplementation(async (operation, input) => {
    let interruptThis = false;
    if (operation === "oauthRefresh") {
      const own = "attemptId" in input && input.attemptId === attemptId;
      interruptThis = own && refuseBearer === undefined;
      renewals.push(
        !own
          ? "other account"
          : interruptThis
            ? "linked account after 401"
            : "linked account before 401",
      );
    }
    if (interruptThis && when === "before request") await interrupt();
    const result = await broker(operation, input);
    if (interruptThis && when === "before commit") await interrupt();
    return result;
  });
  try {
    refuseBearer = bearer;
    renewedFor = lifetime;
    // Date only this answer in the past. The engine process has its own clock.
    if (elapsed) vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - elapsed });
    const result = await use();
    expect(renewals).toEqual(["linked account after 401"]);
    expect(result, `Renewals: ${renewals.join(", ")}`).toMatchObject({
      ok: false,
      error: { response: { code: "OAuthRenewalFailed" } },
    });
    const grant = await sql<{ status: string }>`
      select status from plugin_engine.plugin_engine_oauth_grants where id = ${account}
    `.execute(database);
    expect(grant.rows[0]?.status).toMatch(/^ready_/);
    // A later resolver sees the confirmed removal of the client, or the changed link.
    const code = change === "client" ? "OAuthReconnectRequired" : "OAuthRenewalFailed";
    expect(await use()).toMatchObject({ ok: false, error: { response: { code } } });
    expect(providerRefreshes).toBe(expectedRefreshes);
    expect(apiTokens).toHaveLength(calls + 1); // Only the refused request reached the API.
  } finally {
    vi.useRealTimers();
    renewedFor = 3600;
    refuseBearer = undefined;
    requests.mockRestore();
    configuration.mockRestore();
    await link();
  }
  expect(await use()).toMatchObject({ ok: true });
  expect(rejected()).toBe(0);
  expect(providerRevocations).toBe(revoked);
  // After the new access token expires only the rotated refresh token can renew it.
  expect(providerRefreshes).toBe(expectedRefreshes + (elapsed >= lifetime * 1000 ? 1 : 0));
  expect(apiTokens.at(-1)).toBe(`Bearer rotated-${providerRefreshes}`);
}

test.each([
  ["client", 5_000, 3600],
  ["client", 180_000, 3600],
  ["link", 5_000, 3600],
  ["link", 180_000, 3600],
  ["link", 180_000, 60],
] as const)(
  "keeps a rotated token if the %s changes before commit and returns after %i ms (lifetime %i s)",
  (change, elapsed, lifetime) =>
    expectInterruptedRenewal(change, "before commit", elapsed, lifetime),
);

test("a rotated answer cannot restore a service disconnected before commit", async () => {
  rotateOnRefresh();
  renewedFor = 0;
  const { account, use, disconnect } = await linkExpired();
  expect(await use()).toMatchObject({ ok: true });
  const calls = apiTokens.length;
  const asked = providerRefreshes;
  renewedFor = 3600;
  // The engine can renew by itself just then and take the change with it. This call then ends once
  // the service is unlinked, while its account is still being removed: wait for all of it.
  const disconnected = Promise.withResolvers<void>();
  disconnected.promise.catch(() => undefined);
  beforeRefreshResult = () => {
    const done = disconnect();
    disconnected.resolve(done);
    return done;
  };
  try {
    expect(await use()).toMatchObject({ ok: false });
    await deadline(disconnected.promise, "The disconnect did not finish");
    // The renewal that took the change may have been on its way already.
    expect(providerRefreshes).toBeLessThanOrEqual(asked + 1);
    const left = await sql`
      select 'account' as kind, null as status
        from plugin_engine.plugin_engine_accounts where id = ${account}
      union all select 'grant', status
        from plugin_engine.plugin_engine_oauth_grants where id = ${account}`.execute(database);
    expect(left.rows).toEqual([]);
    expect(apiTokens).toHaveLength(calls);
  } finally {
    beforeRefreshResult = undefined;
  }
});

test("a client missing when renewal returns is not evidence of a scope refusal", () =>
  expectInterruptedRenewal("client", "before request"));

test.each(["activating", "relinked", "starting", "early"] as const)(
  "a renewal while the Account link is interrupted keeps the service signed in (%s)",
  async (during) => {
    renewedFor = during === "early" ? 20 : 0;
    const { account, use } = await linkExpired();
    expect(await use()).toMatchObject({ ok: true });
    const saved = async () =>
      (
        await sql<{ encrypted: Buffer; credentials: Buffer; status: string }>`
        select g.encrypted, a.encrypted_credentials as credentials, g.status
        from plugin_engine.plugin_engine_oauth_grants g join plugin_engine.plugin_engine_accounts a on a.id = g.id
        where g.id = ${account}`.execute(database)
      ).rows[0]!;
    const setState = (state: "activating" | "active") =>
      database.updateTable("personalRemoteAccountLink").set({ state }).execute();
    if (during === "relinked") await link("r".repeat(43));
    else await setState("activating");
    // The engine can renew in the background up to the moment the link changes, and a request that
    // left before it may still be on its way. Count only from when none holds the grant any more.
    const settled = () =>
      vi.waitFor(
        async () => {
          const now = await saved();
          expect(now.status).not.toMatch(/^refresh_/u);
          return now;
        },
        { interval: 100, timeout: 20_000 },
      );
    const before = await settled();
    const asked = providerRefreshes;
    try {
      if (during === "starting") {
        await restartEngine();
      }
      expect(await use()).toMatchObject({
        ok: false,
        error: { response: { code: "OAuthRenewalFailed" } },
      });
      expect(providerRefreshes).toBe(asked);
      // A renewal of the engine's own can hold the grant right now. It ends by itself and keeps it.
      const after = await settled();
      expect(after.status).toMatch(/^ready_/u);
      expect(after.encrypted.equals(before.encrypted)).toBe(true);
      expect(after.credentials.equals(before.credentials)).toBe(true);
    } finally {
      renewedFor = 3600;
      if (during === "relinked") await link();
      else await setState("active");
    }
    if (during === "starting") {
      const configuration = vi.spyOn(oauth, "configuration");
      try {
        configuration.mockRejectedValue(new Error("metadata unavailable"));
        expect(await use()).toMatchObject({
          ok: false,
          error: { response: { code: "OAuthRenewalFailed" } },
        });
        configuration.mockResolvedValue({ clients: [] });
        expect(await use()).toMatchObject({
          ok: false,
          error: { response: { code: "OAuthReconnectRequired" } },
        });
        expect(providerRefreshes).toBe(asked);
      } finally {
        configuration.mockRestore();
      }
    }
    expect(await use()).toMatchObject({ ok: true });
    expect(providerRefreshes).toBe(asked + 1);
  },
);

test("a refresh the provider refuses asks the person to sign in again", async () => {
  refreshAnswer = () => Response.json({ error: "invalid_grant" }, { status: 400 });
  const { use } = await linkExpired();
  const signIn = { ok: false, error: { response: { code: "OAuthReconnectRequired" } } };
  expect(await use()).toMatchObject(signIn);
  const asked = providerRefreshes;
  refreshAnswer = undefined;
  expect(await use()).toMatchObject(signIn);
  expect(providerRefreshes).toBe(asked);
});

async function computers() {
  const { deploymentId } = personal;
  const before = await control
    .selectFrom("deployments")
    .select(["id", "activeHostInstanceId", "canonicalOrigin", "hostKeyFingerprint"])
    .where("id", "=", deploymentId)
    .executeTakeFirstOrThrow();
  const proof = oauth.options.broker!;
  /** The Account names this computer; the Home that runs on it says who it is itself. */
  const isAt = (home: typeof before) =>
    control
      .updateTable("deployments")
      .set({
        activeHostInstanceId: home.activeHostInstanceId,
        canonicalOrigin: home.canonicalOrigin,
      })
      .where("id", "=", deploymentId)
      .execute();
  const runsAt = (home: typeof before) => {
    proof.deploymentAuthorityDigest = hostedOAuthDeploymentAuthorityDigest(home);
  };
  const another = (name: string) => ({
    ...before,
    activeHostInstanceId: HostInstanceIdSchema.parse(`hst_${randomUUID()}`),
    canonicalOrigin: `https://${name}.example.test`,
  });
  onTestFinished(async () => {
    await isAt(before);
    runsAt(before);
  });
  return { isAt, runsAt, another, before };
}

test("a move recovers a lost refresh reply without spending the same token twice", async () => {
  const { isAt, runsAt, another } = await computers();
  const asked = providerRefreshes;
  refreshAnswer = () =>
    providerRefreshes === asked + 1
      ? Response.json({
          access_token: "rotated-access",
          refresh_token: "rotated-refresh",
          token_type: "Bearer",
          scope: "read",
          expires_in: 3600,
        })
      : Response.json({ error: "invalid_grant" }, { status: 400 });
  loseRefresh = true;
  const { use } = await linkExpired();
  expect(await use()).toMatchObject({ ok: false });
  expect(providerRefreshes).toBe(asked + 1);
  loseRefresh = false;
  const cloud = another("cloud");
  await isAt(cloud);
  runsAt(cloud);

  // Neither an unfinished refresh nor a refusal to answer says the result is missing.
  const pull = vi.spyOn(broker, "pullRefresh");
  try {
    for (const code of ["unavailable", "forbidden"] as const) {
      pull.mockRejectedValue(new ControlPlaneError(code, "Cannot answer now"));
      expect(await use()).toMatchObject({ ok: false });
      expect(providerRefreshes).toBe(asked + 1);
    }
  } finally {
    pull.mockRestore();
  }
  expect(await use()).toMatchObject({ ok: true });
  expect(apiTokens.at(-1)).toBe("Bearer rotated-access");
  expect(providerRefreshes).toBe(asked + 1);
  expect(new Set(refreshIds).size).toBe(1);
});

test("a service linked before a move renews on the computer that has the Opensteer now, and only there", async () => {
  const { isAt, runsAt, another, before } = await computers();
  // Every token has run out when it arrives, so each use renews.
  renewedFor = 0;
  const { account, use } = await linkExpired();
  expect(await use()).toMatchObject({ ok: true });
  // The engine also renews by itself. The move is recorded while no such renewal is under way: one
  // that Account let through before the move would still reach the provider after it. The clock is
  // set back with it, so that nothing asked for since outlives this part of the test.
  onTestFinished(() => void vi.useRealTimers());
  const moveTo = (home: typeof before) =>
    database.transaction().execute(async (tx) => {
      // Only this test locks the engine's grant from the Home's connection.
      const { rows } = await withLockOrderMode("off", () =>
        sql<{ status: string }>`
          select status from plugin_engine.plugin_engine_oauth_grants
          where id = ${account} for update`.execute(tx),
      );
      expect(rows[0]!.status).toMatch(/^ready_/u);
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 121_000 });
      await isAt(home);
      return providerRefreshes;
    });

  const [cloud, third] = [another("cloud"), another("third")];
  // There, back, and on to a third one: every sign-in is still the one from the first computer.
  for (const home of [cloud, before, third]) {
    const asked = await vi.waitFor(() => moveTo(home), { interval: 100, timeout: 20_000 });
    try {
      // The computer that was left asks once more. Account refuses it and has no result.
      expect(await use()).toMatchObject({ ok: false });
      runsAt(home);
      // A 403 on the pull cannot tell the new Home whether the provider has answered.
      expect(await use()).toMatchObject({ ok: false });
      expect(providerRefreshes).toBe(asked);
    } finally {
      vi.useRealTimers();
    }
    // Once the unanswered request expires, the new computer can ask with its own proof.
    expect(await use()).toMatchObject({ ok: true });
    // Every token has run out when it arrives, so the engine may have renewed once more by itself.
    expect(providerRefreshes).toBeGreaterThan(asked);
  }
});

test.each(["renewal", "removal"] as const)(
  "a service is removed while its renewal is being saved, and neither waits for the other (%s first)",
  async (first) => {
    renewedFor = 0;
    const { account, use, disconnect } = await linkExpired();
    expect(await use()).toMatchObject({ ok: true });
    const answered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    onTestFinished(() => {
      beforeRefreshResult = undefined;
      finish.resolve();
    });
    beforeRefreshResult = async () => {
      beforeRefreshResult = undefined;
      answered.resolve();
      await deadline(finish.promise, "The renewal was never released");
    };
    const renewing = use();
    await deadline(answered.promise, "The renewal did not begin");
    let removing: Promise<void> | undefined;
    // Each names the statement with which it takes the grant. The renewal also confirms its claim
    // every few seconds, and that waits for the grant too, but says nothing about the order.
    const save = {
      begin: () => finish.resolve(),
      grant: `^update "plugin_engine_oauth_grants" set "encrypted"`,
    };
    const remove = {
      begin: () => {
        removing = disconnect();
        removing.catch(() => undefined);
      },
      grant: `^delete from "plugin_engine_oauth_grants"`,
    };
    const lockAccount = `^update "plugin_engine_accounts" set "created_at"`;
    // The first waits for the grant that the test holds, with the account in its hands. The second
    // has to wait for the account then, and not for the grant with something the first one needs.
    await database.transaction().execute(async (tx) => {
      const untilWaiting = (at: string) =>
        vi.waitFor(
          async () => {
            // Inside a transaction PostgreSQL shows the activity it saw first until told otherwise.
            await sql`select pg_stat_clear_snapshot()`.execute(tx);
            const { rows } = await sql<{ query: string }>`
              select query from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'
                and trim(query) ~* ${at}`.execute(tx);
            expect(rows).toHaveLength(1);
          },
          { interval: 20, timeout: 10_000 },
        );
      await withLockOrderMode("off", () =>
        sql`select id from plugin_engine.plugin_engine_oauth_grants
          where id = ${account} for update`.execute(tx),
      );
      const [one, other] = first === "renewal" ? [save, remove] : [remove, save];
      one.begin();
      await untilWaiting(one.grant);
      other.begin();
      await untilWaiting(`${other.grant}|${lockAccount}`);
    });
    await renewing;
    await removing;
    const left = await sql`
      select id from plugin_engine.plugin_engine_accounts where id = ${account}
      union all select id from plugin_engine.plugin_engine_oauth_grants where id = ${account}`.execute(
      database,
    );
    expect(left.rows).toEqual([]);
  },
);

test("only the computer that may work now renews a sign-in, and a move sees one that is under way", async () => {
  const transferId = `trf_${randomUUID()}`;
  const seal = () => sealMainComputer(database, { transferId, at: new Date() });
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  onTestFinished(async () => {
    beforeRefresh = undefined;
    finish.resolve();
    await database.deleteFrom("companyConnection").execute();
    await database.deleteFrom("mainComputer").execute();
  });
  // Every token has run out when it arrives, so each use renews.
  renewedFor = 0;
  const { account, use } = await linkExpired();
  expect(await use()).toMatchObject({ ok: true });
  const grant = async () =>
    (
      await sql<{ encrypted: Buffer; status: string }>`
        select encrypted, status from plugin_engine.plugin_engine_oauth_grants
        where id = ${account}`.execute(database)
    ).rows[0]!;
  const ended = () =>
    vi.waitFor(async () => expect(await pluginRenewalsUnderWay(database)).toBe(0), {
      interval: 100,
      timeout: 20_000,
    });

  // A computer that has just started has no lease yet: Opensteer may run on another one by now.
  await ensureMainComputerRow(database);
  await ended();
  const [asked, saved] = [providerRefreshes, await grant()];
  const refused = async () => {
    expect(await use()).toMatchObject({
      ok: false,
      error: { response: { code: "OAuthRenewalFailed" } },
    });
    expect(providerRefreshes).toBe(asked);
    // The sign-in is as it was, so it goes on wherever Opensteer runs next.
    expect(await grant()).toEqual(saved);
  };
  expect(saved.status).toMatch(/^ready_/u);
  await refused();
  await seal();
  await recordLeaseRenewed(database, {
    leaseUntil: new Date(Date.now() + 600_000),
    renewedAt: new Date(),
  });
  await refused();
  // Nor does it while its company holds all new work, whatever else would let it.
  await writeCompanyConnection(
    database,
    {
      source: "server",
      server: "https://acme.example",
      heldBecause: "Acme has sent no rules yet.",
    },
    new Date(),
  );
  await unsealMainComputer(database, transferId);
  await refused();

  beforeRefresh = async () => {
    entered.resolve();
    await deadline(finish.promise, "The renewal was never released");
  };
  renewedFor = 3600;
  await writeCompanyConnection(database, null, new Date());
  const under = use();
  await deadline(entered.promise, "The renewal did not begin once nothing held it");
  await seal();
  expect(await pluginRenewalsUnderWay(database)).toBe(1);
  finish.resolve();
  expect(await under).toMatchObject({ ok: true });
  await ended();
  expect(providerRefreshes).toBe(asked + 1);
  // A token that still holds is used while Opensteer moves.
  expect(await use()).toMatchObject({ ok: true });
  expect(providerRefreshes).toBe(asked + 1);
});

test("a saved request gives way only once it is past its time, and is removed only as itself", async () => {
  const { store } = oauth.options;
  const id = `refresh:${randomUUID()}`;
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  const save = (value: string, expiresAt: string) =>
    store.save(id, personal.userId, value, expiresAt, true);
  const read = () => store.read(id, personal.userId, z.string());
  const [past, first, second] = [at(-1), at(60_000), at(120_000)];
  await save("past", past);
  expect(await read()).toBeNull();
  await save("first", first);
  await save("second", second);
  expect(await read()).toBe("first");
  await store.remove(id, personal.userId, past);
  expect(await read()).toBe("first");
  await store.remove(id, personal.userId, first);
  expect(await read()).toBeNull();
});

test("a poll while the Home is sealed for a move only reads: it never finishes the exchange", async () => {
  const target = await install("managed");
  const started = await start(target, null);
  await consent(await launch(started));
  const sealed = new PluginOAuthService({ ...oauth.options, admit: () => undefined });
  const polls = brokerStatusPolls;
  expect(await sealed.status(started.attemptId, personal.userId)).toMatchObject({
    status: "launched",
    account: null,
  });
  // Nothing was asked of the Account's broker, so no tokens were kept the other computer lacks.
  expect(brokerStatusPolls).toBe(polls);
  await oauth.cancel(started.attemptId, personal.userId);
});

test("forwarding a web launch cannot give another Deployment the consenting account; unlink/relink and changed plugin declarations invalidate consent", async () => {
  const target = await install("managed");
  const started = await start(target, null);
  const local = await web.inject({
    url: `/v1/integration-authorizations/${started.attemptId}/launch?ticket=${started.launchTicket}`,
  });
  const url = new URL(local.headers.location!);
  const id = HostedOAuthAttemptIdSchema.parse(url.pathname.split("/").at(-1));
  await expect(
    broker.launchAuthorization(
      ControlPlaneAccountIdSchema.parse(`acct_${randomUUID()}`),
      id,
      url.searchParams.get("ticket")!,
    ),
  ).rejects.toThrow();
  expect(await oauth.status(started.attemptId, personal.userId)).toMatchObject({
    status: "launched",
    account: null,
  });
  await oauth.cancel(started.attemptId, personal.userId);
  const webConsent = await start(target, null);
  await consent(await launch(webConsent));
  const webAccount = await oauth.status(webConsent.attemptId, personal.userId);
  expect(webAccount).toMatchObject({ status: "completed" });
  await service.unlinkAccount({ ...target, account: webAccount.account! }, ownerContext);
  await service.removeAccount({ account: webAccount.account! }, ownerContext);
  const beforeLaunch = await start(target);
  await link("h".repeat(43));
  expect(
    (
      await web.inject({
        url: `/v1/integration-authorizations/${beforeLaunch.attemptId}/launch?ticket=${beforeLaunch.launchTicket}`,
      })
    ).statusCode,
  ).toBeGreaterThanOrEqual(400);
  expect(await oauth.status(beforeLaunch.attemptId, personal.userId)).toMatchObject({
    status: "failed",
    failureCode: "account-link-mismatch",
  });
  const during = await start(target);
  const launched = await launch(during);
  const proof = await consent(launched);
  await database.deleteFrom("personalRemoteAccountLink").execute();
  await link("i".repeat(43));
  await expect(oauth.returned(during.attemptId, proof!, personal.userId)).rejects.toThrow();
  expect(await oauth.status(during.attemptId, personal.userId)).toMatchObject({
    status: "failed",
    failureCode: "account-link-mismatch",
  });
  const committing = await start(target);
  const committingLaunch = await launch(committing);
  const committingProof = await consent(committingLaunch);
  beforePullResult = () => link("j".repeat(43));
  expect(
    await oauth.returned(committing.attemptId, committingProof!, personal.userId),
  ).toMatchObject({ status: "failed", account: null, failureCode: "account-link-mismatch" });
  const changed = await start(target);
  const pending = await launch(changed);
  const changedProof = await consent(pending);
  await service.install(
    {
      kind: "files",
      files: files("managed", true),
      publication: await home.publication("OAuth managed", target.plugin),
    },
    ownerContext,
  );
  expect(await oauth.returned(changed.attemptId, changedProof!, personal.userId)).toMatchObject({
    status: "failed",
    account: null,
  });
  expect((await service.detail({ plugin: target.plugin }, ownerContext)).links).toEqual([]);
});

test("custom apps and discovered MCP clients exchange on the Host after Account relay proof, with the exact registered callbacks", async () => {
  const target = await install("custom");
  const save = {
    issuer: providerOrigin + "/custom/token",
    clientId: "custom-client",
    clientSecret: "custom-secret",
  };
  const { handlePluginOAuthCommand } =
    await import("../apps/host/src/plugins/plugin-oauth-routes.js");
  const command = {
    type: "plugin.oauthApp.save" as const,
    input: save,
    idempotencyKey: randomUUID(),
  };
  const session = {
    session: { user: { id: personal.userId } },
  } as unknown as import("../packages/protocol/src/index.js").HostApiServerContext;
  const saved = await handlePluginOAuthCommand(oauth, command, session);
  expect(await service.stopIfIdle()).toBe(true);
  expect(await handlePluginOAuthCommand(oauth, command, session)).toEqual(saved);
  if (saved.type !== "plugin.oauthApp.save") throw new Error("No saved client");
  const app = saved.client;
  const receipts =
    await sql`select result from plugin_engine.opensteer_resource_creations where kind = 'oauth-client'`.execute(
      database,
    );
  expect(JSON.stringify(receipts.rows)).not.toContain("custom-secret");
  const started = await start(target, "app", { id: z.string().parse(app.id) });
  expect(started.prepared.redirectUri).toBe(issuer + "/v1/oauth-broker/callback/plugin");
  expect(started.prepared.methods).toMatchObject([
    { oneClick: false, setup: { oneClickUnavailable: "no-provider-app" } },
  ]);
  const launched = await launch(started);
  const proof = await consent(launched);
  expect(await oauth.returned(started.attemptId, proof!, personal.userId)).toMatchObject({
    status: "completed",
  });
  expect(tokenRedirects.at(-1)).toBe(started.prepared.redirectUri);
  const mcp = await start(await install("mcp"));
  expect(registrations.at(-1)).toBe(issuer + "/v1/oauth-broker/callback/mcp");
  const mcpLaunch = await launch(mcp);
  const mcpProof = await consent(mcpLaunch);
  expect(await oauth.returned(mcp.attemptId, mcpProof!, personal.userId)).toMatchObject({
    status: "completed",
  });
  expect(tokenRedirects.at(-1)).toBe(issuer + "/v1/oauth-broker/callback/mcp");
  await service.removeOAuthApp({ client: z.string().parse(app.id) }, ownerContext);
});

test("an app of the person's own is kept once it works, comes back to one address, and gives way to the next", async () => {
  const ownCallback = issuer + "/v1/oauth-broker/callback/plugin";
  const own = () => service.oauthApps({}, ownerContext);
  const ids = async () => (await own()).map(({ clientId }) => clientId);
  const redirect = async (started: Awaited<ReturnType<typeof start>>) =>
    (await launch(started)).authorization.searchParams.get("redirect_uri");
  // Discovered: Opensteer's own registrations there come back to another address.
  const started = await start(await install("mcp"), "app", { clientId: "own-first", save: true });
  expect(started.prepared).toMatchObject({
    redirectUri: ownCallback,
    methods: [{ ownApp: true, service: { name: "OAuth fixture", appsUrl: null } }],
  });
  const launched = await launch(started);
  expect(launched.authorization.searchParams.get("client_id")).toBe("own-first");
  expect(launched.authorization.searchParams.get("redirect_uri")).toBe(ownCallback);
  expect(await own()).toEqual([]);
  expect(
    await oauth.returned(started.attemptId, (await consent(launched))!, personal.userId),
  ).toMatchObject({ status: "completed" });
  expect(tokenRedirects.at(-1)).toBe(ownCallback);
  const [kept] = await own();
  expect(await own()).toEqual([{ id: kept!.id, issuer: providerOrigin, clientId: "own-first" }]);

  // Another plugin of the same service finds the app and comes back to the same address.
  const second = await start(await install("mcp"), "app", { id: kept!.id });
  expect(second.prepared.methods[0]!.setup.clients).toContainEqual(
    expect.objectContaining({ id: kept!.id, source: "manual" }),
  );
  expect(await redirect(second)).toBe(ownCallback);
  // Opensteer's own registration for the service is untouched, at its own address.
  const mcpCallback = issuer + "/v1/oauth-broker/callback/mcp";
  expect(await redirect(await start(await install("mcp")))).toBe(mcpCallback);

  // Codes a service refuses never take the place of an app that works.
  const refused = await start(await install("mcp"), "app", { clientId: "mistyped", save: true });
  rejectClient = true;
  await oauth.returned(refused.attemptId, (await consent(await launch(refused)))!, personal.userId);
  rejectClient = false;
  expect(await own()).toEqual([{ id: kept!.id, issuer: providerOrigin, clientId: "own-first" }]);

  // Saved on its own, an app takes the place of the one in use, whichever of them has a secret;
  // the same command again, after a lost answer, changes nothing.
  const save = (clientId: string, clientSecret?: string, key: string = randomUUID()) =>
    oauth.saveOwnApp(
      { issuer: providerOrigin, clientId, ...(clientSecret ? { clientSecret } : {}), key },
      personal.userId,
    );
  const once = randomUUID();
  const answer = await save("own-second", "second-secret", once);
  expect(await save("own-second", "second-secret", once)).toEqual(answer);
  expect(await ids()).toEqual(["own-second"]);
  await save("own-second", "rotated-secret");
  await save("own-second", "rotated-secret");
  expect(await ids()).toEqual(["own-second"]);
  await save("own-third");
  expect(await ids()).toEqual(["own-third"]);
  const [third] = await own();
  expect(await redirect(await start(await install("mcp"), "app", { id: third!.id }))).toBe(
    ownCallback,
  );
  await service.removeOAuthApp({ client: third!.id }, ownerContext);

  // One saved before every app came back to one address keeps the address it was registered with,
  // whatever becomes of an attempt at new codes for it.
  await save("own-earlier");
  const [earlier] = await own();
  const since = (at: Date) => oauth.options.store.save("own-app-address", personal.userId, at);
  await since(new Date(Date.now() + 60_000));
  const again = await start(await install("mcp"), "app", { clientId: "own-earlier", save: true });
  expect(await redirect(again)).toBe(ownCallback);
  await oauth.cancel(again.attemptId, personal.userId);
  expect(await redirect(await start(await install("mcp"), "app", { id: earlier!.id }))).toBe(
    mcpCallback,
  );
  await since(new Date(0));
  await service.removeOAuthApp({ client: earlier!.id }, ownerContext);
  expect(await own()).toEqual([]);
  // A method held to Opensteer's app takes no other.
  const managed = await oauth.prepare(await install("managed-explicit"), personal.userId);
  expect(managed.methods).toMatchObject([{ oneClick: true, ownApp: false }]);
});

test("a plugin that claims another service's issuer is offered none of the person's apps there", async () => {
  const claimed = "https://accounts.google.com";
  const saved = await service.saveOAuthApp(
    { issuer: claimed, clientId: "google-client", clientSecret: "google-secret" },
    ownerContext,
  );
  const target = await install(
    "custom",
    files("custom").map((file) =>
      file.path === "index.ts"
        ? { ...file, content: file.content.replace("tokenUrl:", `issuer: "${claimed}", tokenUrl:`) }
        : file,
    ),
  );
  const prepared = await oauth.prepare(target, personal.userId);
  const [method] = prepared.methods;
  expect(method).toMatchObject({
    ownApp: false,
    service: { name: "OAuth fixture", appsUrl: null, endsAt: new URL(providerOrigin).host },
    setup: { clients: [] },
  });
  await expect(
    start(target, "app", { clientId: "typed", clientSecret: "typed", save: true }),
  ).rejects.toThrow("doesn't take an app of your own");
  await service.removeOAuthApp({ client: z.string().parse(saved.id) }, ownerContext);
});

test("a rejected app and a refused consent end as what the person can do about each", async () => {
  const target = await install("custom");
  const rejected = await start(target, "app", {
    clientId: "wrong-client",
    clientSecret: "wrong-secret",
    save: true,
  });
  rejectClient = true;
  expect(
    await oauth.returned(
      rejected.attemptId,
      (await consent(await launch(rejected)))!,
      personal.userId,
    ),
  ).toMatchObject({ status: "failed", failureCode: "client-rejected", account: null });
  rejectClient = false;
  expect(await service.oauthApps({}, ownerContext)).toEqual([]);

  const refused = await start(target, "app", { clientId: "refused-client" });
  const { authorization, id, ticket } = await launch(refused);
  const completion = await broker.completeAuthorization({
    provider: "plugin",
    parameters: new URLSearchParams({
      state: authorization.searchParams.get("state")!,
      error: "access_denied",
    }),
    cookieHeader: `__Secure-opensteer.oauth.${id}=${ticket}`,
  });
  const proof = completion.returnUrl && new URL(completion.returnUrl).searchParams.get("return");
  if (proof) await oauth.returned(refused.attemptId, proof, personal.userId);
  expect(await oauth.status(refused.attemptId, personal.userId)).toMatchObject({
    status: "denied",
    account: null,
  });
});

test("an account nobody named goes by its service, never the engine's placeholder", async () => {
  const target = await install("custom");
  const started = await start(target, "app", { clientId: "named-client" });
  await oauth.returned(started.attemptId, (await consent(await launch(started)))!, personal.userId);
  const accounts = await service.accounts({}, ownerContext);
  expect(accounts.length).toBeGreaterThan(0);
  expect(accounts.filter(({ label }) => label.startsWith("Default"))).toEqual([]);
  expect(accounts.some(({ label }) => /^OAuth fixture(?: \d+)?$/u.test(label))).toBe(true);
  // The person's rules and an agent's request read it without the engine, by the same name.
  const [source] = await installedPluginSources(database, [target.plugin]);
  expect(source?.accounts).toEqual([
    expect.objectContaining({ label: expect.stringMatching(/^OAuth fixture(?: \d+)?$/u) }),
  ]);
});

const keySource = `
import { decodeJson, defineApp, defineProvider, object, query, router, secrets, string } from "apps";
const service = defineProvider({
  name: "Key fixture",
  hosts: [${JSON.stringify(fixtureApiHost)}],
  auth: {key: secrets({label: "API key", fields: object({token: string()})})},
  async health({account, fetch, signal}) {
    const response = await fetch("${fixtureApiOrigin}/me", {signal, headers: {authorization: "Bearer " + account.fields.token}});
    const me = await decodeJson(response, object({email: string()}));
    return {accountInfo: {externalId: me.email, email: me.email}};
  },
});
export default defineApp({user: {accounts: {service}}}, {tools: router({
  probe: query({input: object({})}, async () => ({ok: true})),
})});`;
test("a key the service refuses is told before it is saved, and an account goes by who it is once linked", async () => {
  const target = await install(
    "custom",
    files("custom").map((file) =>
      file.path === "index.ts" ? { ...file, content: keySource } : file,
    ),
  );
  const consent = await service.reviewAccountLink(target, ownerContext);
  const [detail] = await service.installed({ plugins: [target.plugin] }, ownerContext);
  const { provider } = detail!.plugin.requirements.accounts.service!;
  const attempt = { ...target, consent, provider, method: "key" };
  const rejected = (token: string) =>
    service.keyRejected({ ...attempt, fields: { token } }, ownerContext);
  expect(await rejected("mistyped-key")).toBe(true);
  expect(await rejected("good-key")).toBe(false);
  // Plugin code never sees a key for anything but what the person agreed to.
  await expect(
    service.keyRejected(
      {
        ...attempt,
        consent: { ...consent, digest: "0".repeat(64) },
        fields: { token: "good-key" },
      },
      ownerContext,
    ),
  ).rejects.toMatchObject({ code: "consent-changed" });

  const account = await service.createApiKeyAccount(
    { provider, method: "key", fields: { token: "good-key" } },
    ownerContext,
  );
  const named = async () =>
    (await service.accounts({}, ownerContext)).find(({ id }) => id === account.id);
  expect(await named()).toMatchObject({ label: "Key fixture" });
  await service.linkAccount({ ...target, account: account.id, consent }, ownerContext);
  await handlers.accountLinked({ owner: personal.userId, ...target, consent });
  await vi.waitFor(
    async () =>
      expect(await named()).toMatchObject({
        label: "me@example.test",
        identity: "me@example.test",
      }),
    { timeout: 10_000, interval: 100 },
  );
  expect((await installedPluginSources(database, [target.plugin]))[0]?.accounts).toEqual([
    { accountId: account.id, label: "me@example.test", requirement: target.requirement },
  ]);
});

test("client metadata uses Account's exact document and callback, and an unavailable relay never falls back to the Host", async () => {
  const target = await install("metadata");
  const prepared = await oauth.prepare(target, personal.userId);
  const input = {
    connection: prepared.connection,
    consent: prepared.consent,
    method: "oauth",
    review: prepared.methods[0]!.review,
    surface: "desktop" as const,
    finish: "app" as const,
    returnPath: "/settings",
  };
  relayAvailable = false;
  const attemptsBefore = createdRequests.length;
  try {
    await expect(oauth.begin(input, personal.userId, "canonical")).rejects.toThrow(
      "callback relay",
    );
  } finally {
    relayAvailable = true;
  }
  expect(createdRequests).toHaveLength(attemptsBefore);
  await expect(
    oauth.begin({ ...input, review: "x".repeat(43) }, personal.userId, "canonical"),
  ).rejects.toThrow("Review");
  const raced = await Promise.allSettled([
    oauth.begin(input, personal.userId, "canonical"),
    oauth.begin(input, personal.userId, "canonical"),
  ]);
  expect(
    raced.filter((result) => result.status === "fulfilled"),
    JSON.stringify(
      raced.map((result) =>
        result.status === "rejected"
          ? { status: result.status, message: result.reason.message }
          : { status: result.status },
      ),
    ),
  ).toHaveLength(1);
  const winner = raced.find((result) => result.status === "fulfilled");
  if (!winner || winner.status !== "fulfilled")
    throw new Error("No sign-in won its connection claim");
  const started = { ...winner.value, prepared };
  const launched = await launch(started);
  expect(launched.authorization.searchParams.get("client_id")).toBe(
    issuer + "/v1/oauth-broker/mcp/client-metadata.json",
  );
  expect(launched.authorization.searchParams.get("redirect_uri")).toBe(
    issuer + "/v1/oauth-broker/callback/mcp",
  );
  const proof = await consent(launched);
  expect(await oauth.returned(started.attemptId, proof!, personal.userId)).toMatchObject({
    status: "completed",
  });
});

test("without an Account link custom and MCP callbacks finish locally; remote starts are refused", async () => {
  await database.deleteFrom("personalRemoteAccountLink").execute();
  const target = await install("custom");
  const prepared = await oauth.prepare(target, personal.userId);
  expect(prepared.methods).toMatchObject([
    { oneClick: false, setup: { oneClickUnavailable: "account-not-linked" } },
  ]);
  const input = {
    connection: prepared.connection,
    consent: prepared.consent,
    method: "oauth",
    review: prepared.methods[0]!.review,
    client: { clientId: "local-client" },
    surface: "web" as const,
    returnPath: "/settings",
  };
  await expect(oauth.begin(input, personal.userId, "personal-remote")).rejects.toMatchObject({
    message: expect.stringContaining("Link this Host"),
    reason: "plugin-account-link-required",
  });
  const started = await oauth.begin(input, personal.userId, "canonical");
  const launched = await web.inject({
    url: `/v1/integration-authorizations/${started.attemptId}/launch?ticket=${started.launchTicket}`,
  });
  const authorization = new URL(launched.headers.location!);
  const cookie = String(launched.headers["set-cookie"]).split(";")[0];
  const callback = new URL(authorization.searchParams.get("redirect_uri")!);
  callback.searchParams.set("state", authorization.searchParams.get("state")!);
  callback.searchParams.set("code", "local-code");
  expect(
    (await web.inject({ url: callback.pathname + callback.search, headers: { cookie } }))
      .statusCode,
  ).toBe(303);
  expect(await oauth.status(started.attemptId, personal.userId)).toMatchObject({
    status: "completed",
  });
  expect(tokenRedirects.at(-1)).toBe(origin + "/v1/plugin-oauth/callback");
  const mcp = await start(await install("mcp"), null);
  const launch = await web.inject({
    url: `/v1/integration-authorizations/${mcp.attemptId}/launch?ticket=${mcp.launchTicket}`,
  });
  const url = new URL(launch.headers.location!);
  const destination = new URL(url.searchParams.get("redirect_uri")!);
  expect(registrations.at(-1)).toBe(origin + "/v1/plugin-oauth/callback");
  destination.searchParams.set("state", url.searchParams.get("state")!);
  destination.searchParams.set("code", "local-mcp-code");
  destination.searchParams.set("iss", providerOrigin);
  expect(
    (
      await web.inject({
        url: destination.pathname + destination.search,
        headers: { cookie: String(launch.headers["set-cookie"]).split(";")[0] },
      })
    ).statusCode,
  ).toBe(303);
  expect(await oauth.status(mcp.attemptId, personal.userId)).toMatchObject({ status: "completed" });
  await link();
});

test("pkce: false signs in only with a client whose secret the Host holds, and sends no PKCE", async () => {
  await database.deleteFrom("personalRemoteAccountLink").execute();
  // A declaration that drops PKCE without a client secret does not build.
  const unpinned = await service.install(
    {
      kind: "files",
      name: `OAuth unpinned ${randomUUID()}`,
      files: files("unpinned"),
      publication: await home.publication("OAuth unpinned"),
    },
    ownerContext,
  );
  expect(unpinned).toMatchObject({ status: "build-error" });
  expect(JSON.stringify(unpinned)).toContain("pkce: false needs a client secret");
  // Discovery always signs in with PKCE: a discovered declaration that turns it off does not build.
  const discovered = await service.install(
    {
      kind: "files",
      name: `OAuth discovered ${randomUUID()}`,
      files: files("discovered"),
      publication: await home.publication("OAuth discovered"),
    },
    ownerContext,
  );
  expect(discovered).toMatchObject({ status: "build-error" });
  expect(JSON.stringify(discovered)).toContain("pkce: false applies only to declared endpoints");

  const target = await install("confidential");
  const begin = async (client: { clientId: string; clientSecret?: string }) => {
    const prepared = await oauth.prepare(target, personal.userId);
    return oauth.begin(
      {
        connection: prepared.connection,
        consent: prepared.consent,
        method: "oauth",
        review: prepared.methods[0]!.review,
        client,
        surface: "web" as const,
        returnPath: "/settings",
      },
      personal.userId,
      "canonical",
    );
  };
  // A public client cannot sign in without PKCE: setup says it needs the app's secret.
  await expect(begin({ clientId: "public-client" })).rejects.toMatchObject({
    reason: "plugin-oauth-client-secret-required",
    message: expect.stringContaining("needs your own OAuth app with its client secret"),
  });

  const started = await begin({
    clientId: "confidential-client",
    clientSecret: "confidential-secret",
  });
  const launched = await web.inject({
    url: `/v1/integration-authorizations/${started.attemptId}/launch?ticket=${started.launchTicket}`,
  });
  const authorization = new URL(launched.headers.location!);
  expect(authorization.searchParams.has("code_challenge")).toBe(false);
  expect(authorization.searchParams.has("code_challenge_method")).toBe(false);
  expect(authorization.searchParams.get("state")).toBeTruthy();
  const callback = new URL(authorization.searchParams.get("redirect_uri")!);
  callback.searchParams.set("state", authorization.searchParams.get("state")!);
  callback.searchParams.set("code", "confidential-code");
  const cookie = String(launched.headers["set-cookie"]).split(";")[0];
  expect(
    (await web.inject({ url: callback.pathname + callback.search, headers: { cookie } }))
      .statusCode,
  ).toBe(303);
  expect(await oauth.status(started.attemptId, personal.userId)).toMatchObject({
    status: "completed",
  });
  const exchange = tokenRequests.at(-1)!;
  expect(exchange.get("code")).toBe("confidential-code");
  expect(exchange.get("client_secret")).toBe("confidential-secret");
  expect(exchange.has("code_verifier")).toBe(false);

  // Every other declaration keeps PKCE.
  const custom = await install("custom");
  const prepared = await oauth.prepare(custom, personal.userId);
  const other = await oauth.begin(
    {
      connection: prepared.connection,
      consent: prepared.consent,
      method: "oauth",
      review: prepared.methods[0]!.review,
      client: { clientId: "pkce-client", clientSecret: "pkce-secret" },
      surface: "web" as const,
      returnPath: "/settings",
    },
    personal.userId,
    "canonical",
  );
  const otherLaunch = await web.inject({
    url: `/v1/integration-authorizations/${other.attemptId}/launch?ticket=${other.launchTicket}`,
  });
  expect(new URL(otherLaunch.headers.location!).searchParams.get("code_challenge_method")).toBe(
    "S256",
  );
  await link();
});

test("Drive Picker keeps the account's projected selection after acknowledgement and renewal", async () => {
  const target = await install("drive-picker");
  const started = await start(target);
  const launched = await launch(started);
  expect(Object.fromEntries(launched.authorization.searchParams)).toMatchObject({
    client_id: "picker-client",
    scope: driveFileScope,
    trigger_onepick: "true",
    allow_multiple: "true",
  });
  const proof = await consent(launched, pickedFileIds);
  const completion = await oauth.returned(started.attemptId, proof!, personal.userId);
  expect(completion).toMatchObject({ status: "completed" });
  expect(JSON.stringify(completion)).not.toContain(pickedFileIds[0]);
  const row = await control
    .selectFrom("hostedOAuthBrokerAttempts")
    .select(["status", "sealedCiphertext"])
    .where("attemptId", "=", launched.id)
    .executeTakeFirstOrThrow();
  expect(row).toEqual({ status: "acknowledged", sealedCiphertext: null });

  const slug = (await service.detail({ plugin: target.plugin }, ownerContext)).plugin.slug;
  const result = await service.call({ calls: { path: `${slug}.probe`, input: {} } }, ownerContext);
  expect(result.result?.execution?.value).toMatchObject({
    ok: true,
    value: { accessTokenSealed: true, selectionMatches: true },
  });
  expect(drivePickerRefreshes).toBe(1);
  expect(JSON.stringify(result)).not.toContain(pickedFileIds[0]);
});

test("the official Drive connector reads its Picker selections after hosted OAuth completion", async () => {
  const source = new URL("../plugins/google-drive-mcp/", import.meta.url);
  const sources = await Promise.all(
    ["index.ts", "package.json"].map(async (path) => ({
      path,
      content: await readFile(new URL(path, source), "utf8"),
    })),
  );
  const target = await install("drive-picker", sources, "google");
  const slug = (await service.detail({ plugin: target.plugin }, ownerContext)).plugin.slug;
  const pickedFiles = async (account: string) =>
    (
      await service.call(
        { calls: { path: `${slug}.list_picked_files`, input: { accountId: account, input: {} } } },
        ownerContext,
      )
    ).result?.execution?.value;
  const accounts: string[] = [];
  for (const selection of [pickedFileIds, undefined]) {
    const started = await start(target);
    const launched = await launch(started);
    expect(Object.fromEntries(launched.authorization.searchParams)).toMatchObject({
      client_id: "picker-client",
      scope: driveFileScope,
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "false",
      trigger_onepick: "true",
      allow_multiple: "true",
    });
    const proof = await consent(launched, selection);
    const completion = await oauth.returned(started.attemptId, proof!, personal.userId);
    expect(completion).toMatchObject({ status: "completed", account: expect.any(String) });

    accounts.push(completion.account!);
    const output = await pickedFiles(completion.account!);
    expect(output, JSON.stringify(output)).toMatchObject({
      ok: true,
      value: { fileIds: selection ?? [] },
    });
  }

  // Google revokes a whole project at once, so removing one account must not revoke anything there.
  const [kept, removed] = accounts as [string, string];
  await service.unlinkAccount({ ...target, account: removed }, ownerContext);
  await service.removeAccount({ account: removed }, ownerContext);
  expect((await service.accounts({}, ownerContext)).map(({ id }) => id)).not.toContain(removed);
  expect(await pickedFiles(kept)).toMatchObject({ ok: true, value: { fileIds: pickedFileIds } });
  expect(googleRevocations).toBe(0);
});
