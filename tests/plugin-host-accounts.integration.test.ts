import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createServer } from "node:https";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { AesGcmSecretVault, StaticEncryptionKeyProvider } from "../packages/access/src/index.js";
import {
  createDatabase,
  IntegrationAuthAttemptStore,
  OpensteerStore,
  PluginAgentStore,
} from "../packages/database/src/index.js";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "../packages/database/src/test-database.test-support.js";
import { seedPersonalFixture } from "../packages/database/src/personal-fixture.test-support.js";
import { recordPluginAuthor } from "../packages/database/src/plugin-agent-store.test-support.js";
import { DefaultIntegrationAuthAttemptLifecycle } from "../apps/host/src/access/integration-auth-attempt-service.js";
import { registerIntegrationAuthorizationRoutes } from "../apps/host/src/access/integration-authorization-routes.js";
import { PluginOAuthService } from "../apps/host/src/plugins/plugin-oauth-service.js";
import { PluginOAuthStore } from "../apps/host/src/plugins/plugin-oauth-store.js";
import { registerPluginOAuthRoutes } from "../apps/host/src/plugins/plugin-oauth-routes.js";
import { EngineHome } from "../apps/host/src/plugins/plugin-publish.test-support.js";
import { PluginService } from "../apps/host/src/plugins/plugin-service.js";
import { PluginAuthority } from "../apps/host/src/plugins/plugin-authority.js";
import type { HostAuthenticator } from "../apps/host/src/identity/auth.js";
import { pluginFixtureFiles, pluginFixtureRegistry } from "../scripts/plugin-engine/fixture.js";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { PluginAccounts } from "../apps/host/src/plugins/host/host-accounts.js";
import { accountDeclarationSource } from "../apps/host/src/plugins/host/account-declaration.js";
import {
  credentialFetch,
  pluginCredential,
  pluginCredentialKey,
  rejectedCredential,
} from "../packages/plugin-host/src/credentials/credential-handles.js";
import type { CredentialGrant } from "../packages/plugin-host/src/protocol.js";

const ownerContext = { caller: "personal", mode: "automatic" as const };
const origin = "https://host.fixture.invalid";
const deadline = <T>(promise: Promise<T>, message: string) =>
  withTimeout(promise, 15_000, { timeoutError: () => new Error(message) });
let directory: string;
let database: ReturnType<typeof createDatabase>;
let personal: Awaited<ReturnType<typeof seedPersonalFixture>>;
let home: EngineHome;
let registry: Awaited<ReturnType<typeof pluginFixtureRegistry>>;
let service: PluginService;
let oauth: PluginOAuthService;
let provider: ReturnType<typeof createServer>;
let providerOrigin: string;
let web: ReturnType<typeof Fastify>;
let oldCa: string | undefined;
let refreshes = 0;
let refuseRefresh = false;
const errors: unknown[] = [];
const host = "api.example.org";
const key = await pluginCredentialKey(randomUUID());
const keySlot = {
  name: "key",
  owner: "user",
  provider: {
    name: "Shared service",
    hosts: [host],
    auth: {
      api: {
        type: "secrets",
        label: "API key",
        fields: {
          type: "object",
          properties: {
            region: { type: "string", title: "Region" },
            token: { type: "string", minLength: 1 },
          },
          required: ["region", "token"],
        },
        plain: ["region"],
      },
    },
  },
} as const;
function description() {
  return {
    accounts: [
      keySlot,
      { ...keySlot, name: "keys", many: true },
      { ...keySlot, name: "shared", owner: "app" },
      {
        name: "service",
        owner: "user",
        provider: {
          name: "Shared OAuth",
          hosts: [host],
          auth: {
            oauth: {
              type: "oauth2",
              authorizationUrl: providerOrigin + "/authorize",
              tokenUrl: providerOrigin + "/token",
              scopes: ["read"],
              response: {
                type: "object",
                properties: { access_token: { type: "string" } },
                required: ["access_token"],
              },
            },
          },
        },
      },
    ],
  } as const;
}

function authoredFiles() {
  const source = `
import { defineApp, defineProvider, oauth2, secrets, object, plain, string, router } from "apps";
const key = defineProvider({ name: "Shared service", hosts: ["${host}"], auth: {
  api: secrets({ label: "API key", fields: object({ region: plain(string()), token: string({ minLength: 1 }) }) }),
}});
const provider = (tokenUrl: string, scope: string) => defineProvider({
  name: "Shared OAuth", hosts: ["${host}"],
  auth: { oauth: oauth2({ authorizationUrl: "${providerOrigin}/authorize", tokenUrl, scopes: [scope] }) },
});
export default defineApp({user: {accounts: {
  key, service: provider("${providerOrigin}/token", "read"),
  differentScope: provider("${providerOrigin}/token", "write"),
  differentEndpoint: provider("${providerOrigin}/other", "read"),
}}}, { tools: router({}) });`;
  return pluginFixtureFiles(1).map((file) =>
    file.path === "index.ts" ? { ...file, content: source } : file,
  );
}

async function install(
  name: string,
  files: ReturnType<typeof accountDeclarationSource>,
  existing?: string,
) {
  const publication = await home.publication(name, existing);
  const result = await service.install({ kind: "files", name, files, publication }, ownerContext);
  if (result.status !== "installed")
    throw new Error("Installation failed " + JSON.stringify(result));
  expect(result.plugin.id).toBe(publication.commit.pluginId);
  await recordPluginAuthor(database, personal.userId, result.plugin.id, result.version.id, "agent");
  return result.plugin;
}
type Installed = Awaited<ReturnType<typeof install>>;
let hosted: Installed;
let authored: Installed;
let oldKey: string;
let spare: string;
let oauthAccount: string;
let first: string;
let second: string;

const target = (requirement: string, plugin = hosted.id, scope: "user" | "app" = "user") => ({
  plugin,
  requirement,
  scope,
});
async function link(to: ReturnType<typeof target>, account: string) {
  const consent = await service.reviewAccountLink(to, ownerContext);
  await service.linkAccount({ ...to, account, consent }, ownerContext);
}
async function createKey(label: string, plugin = hosted) {
  const account = await service.createApiKeyAccount(
    {
      provider: plugin.requirements.accounts.key!.provider,
      method: "api",
      label,
      fields: { token: "secret-" + label, region: "eu" },
    },
    ownerContext,
  );
  return account.id;
}

async function signIn() {
  const prepared = await oauth.prepare(target("service"), personal.userId);
  const started = await oauth.begin(
    {
      connection: prepared.connection,
      consent: prepared.consent,
      method: "oauth",
      review: prepared.methods[0]!.review,
      client: { clientId: "credential-client" },
      surface: "web",
      returnPath: "/settings",
    },
    personal.userId,
    "canonical",
  );
  const launched = await web.inject({
    url: `/v1/integration-authorizations/${started.attemptId}/launch?ticket=${started.launchTicket}`,
  });
  const authorization = new URL(launched.headers.location!);
  const callback = new URL(authorization.searchParams.get("redirect_uri")!);
  callback.searchParams.set("state", authorization.searchParams.get("state")!);
  callback.searchParams.set("code", "credential-code");
  const finished = await web.inject({
    url: callback.pathname + callback.search,
    headers: { cookie: String(launched.headers["set-cookie"]).split(";")[0] },
  });
  expect(finished.statusCode, finished.body).toBe(303);
  expect(await oauth.status(started.attemptId, personal.userId)).toMatchObject({
    status: "completed",
  });
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "opensteer-plugin-credential-"));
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
  // The engine's process inherits it, so its token requests trust the local service.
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
        if (request.url !== "/token") {
          response.statusCode = 404;
          response.end("{}");
          return;
        }
        const fields = new URLSearchParams(body);
        if (fields.get("grant_type") !== "refresh_token") {
          response.end(
            JSON.stringify({
              access_token: "oauth-initial",
              refresh_token: "oauth-refresh",
              token_type: "Bearer",
              expires_in: 3600,
            }),
          );
          return;
        }
        refreshes += 1;
        if (refuseRefresh) {
          response.statusCode = 400;
          response.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        response.end(
          JSON.stringify({
            access_token: `oauth-renewed-${refreshes}`,
            refresh_token: "oauth-refresh",
            token_type: "Bearer",
            expires_in: 3600,
          }),
        );
      })().catch((error) => {
        errors.push(error);
        response.destroy();
      });
    },
  );
  const listening = once(provider, "listening");
  provider.listen(0, "127.0.0.1");
  await deadline(listening, "The OAuth service did not listen");
  const address = provider.address();
  if (!address || typeof address === "string") throw new Error("Missing OAuth service port");
  providerOrigin = `https://127.0.0.1:${address.port}`;
  const clone = await cloneTestDatabase("host");
  database = createDatabase({ connectionString: clone.url });
  await ownTestDatabaseProducer(clone.url, async () => ({ close: () => database.destroy() }));
  personal = await seedPersonalFixture(database, directory);
  home = new EngineHome(database, personal.userId);
  const store = new OpensteerStore(database);
  const authority = new PluginAuthority({
    store,
    settings: new PluginAgentStore(database),
    owner: async () => personal.userId,
  });
  registry = await pluginFixtureRegistry();
  service = new PluginService({
    idleMs: 0,
    databaseUrl: clone.url,
    dataDirectory: directory,
    owner: "personal",
    credentialKey: new Uint8Array(32).fill(5),
    origin,
    npmRegistry: registry.origin,
    processEntry: new URL("../apps/host/dist/plugin-engine.js", import.meta.url),
    bridge: new URL("../apps/host/dist/plugin-engine-bridge.json", import.meta.url).pathname,
    authorize: (input, signal) => authority.authorize(input, signal),
    oauthConfiguration: (linked) => oauth.configuration(linked),
  });
  await ownTestDatabaseProducer(clone.url, async () => ({ close: () => service.close() }));
  const vault = new AesGcmSecretVault(
    new StaticEncryptionKeyProvider(new Map([[1, Buffer.alloc(32, 5)]]), 1),
  );
  const attempts = new DefaultIntegrationAuthAttemptLifecycle({
    store: new IntegrationAuthAttemptStore(database),
    vault,
  });
  oauth = new PluginOAuthService({
    plugins: service,
    store: new PluginOAuthStore(database, vault),
    attempts,
    origin,
    owner: async () => personal.userId,
    accountLinked: async () => {},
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
  registerPluginOAuthRoutes(web, oauth, authenticator);
  await deadline(service.start(), "The engine did not start");
  await withTimeout(service.health({}, ownerContext), 20_000, {
    timeoutError: () => new Error("The engine did not initialize"),
  });

  authored = await install("Authored service", authoredFiles());
  oldKey = await createKey("Existing", authored);
  await link(target("key", authored.id), oldKey);
  hosted = await install("Hosted service", accountDeclarationSource(description()));
  await link(target("key"), oldKey);
  await link(target("shared", hosted.id, "app"), await createKey("App"));
  spare = await createKey("Unlinked");
  second = await createKey("A");
  first = await createKey("B");
  await link(target("keys"), first);
  await link(target("keys"), second);
  await signIn();
  const { links } = await service.detail({ plugin: hosted.id }, ownerContext);
  oauthAccount = links.find((link) => link.requirement === "service")!.account;
}, 120_000);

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
  if (oldCa === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
  else process.env.NODE_EXTRA_CA_CERTS = oldCa;
  if (directory) await rm(directory, { recursive: true, force: true });
  expect(errors).toEqual([]);
});

async function invocation(plugin = hosted.id) {
  const { links } = await service.detail({ plugin }, ownerContext);
  const stamp = { plugin, build: "a".repeat(64), invocation: randomUUID() };
  const owner = { kind: "user", userId: personal.userId } as const;
  const use = { caller: personal.userId, invocation: stamp.invocation };
  const call = {
    ...stamp,
    ownerId: personal.userId,
    caller: use.caller,
    slots: description().accounts,
    links,
    purpose: "call",
  } as const;
  const accounts = new PluginAccounts(service, call);
  const token = (name: string, accountId?: string) => ({
    ...stamp,
    account: { name, owner, accountId },
    use,
  });
  return { stamp, call, owner, accounts, token };
}

test("the same providers offer one saved account in either direction, while changing OAuth scopes or endpoints changes identity", async () => {
  const generated = hosted.requirements.accounts;
  const old = authored.requirements.accounts;
  expect(generated.key!.provider).toBe(old.key!.provider);
  expect(generated.service!.provider).toBe(old.service!.provider);
  expect(generated.service!.provider).not.toBe(old.differentScope!.provider);
  expect(generated.service!.provider).not.toBe(old.differentEndpoint!.provider);
  const saved = await service.accounts({}, ownerContext);
  expect(
    saved
      .filter((account) => account.provider === generated.key!.provider)
      .map((entry) => entry.id),
  ).toContain(oldKey);
  expect(
    saved.filter((account) => account.provider === old.service!.provider).map((entry) => entry.id),
  ).toEqual([oauthAccount]);
  await link(target("service", authored.id), oauthAccount);
  const detail = await service.detail({ plugin: authored.id }, ownerContext);
  expect(detail.links).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ requirement: "key", account: oldKey, current: true }),
      expect.objectContaining({ requirement: "service", account: oauthAccount, current: true }),
    ]),
  );
  const active = await service.detail({ plugin: hosted.id }, ownerContext);
  expect(active.links).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ requirement: "key", account: oldKey, current: true }),
      expect.objectContaining({ requirement: "service", account: oauthAccount, current: true }),
    ]),
  );
  expect(active.toolCount).toBe(0);
  expect(active.readiness.service!.consent!.credential).toBe("sealed");
  expect(await service.accounts({}, ownerContext)).toHaveLength(saved.length);
  await expect(link(target("differentScope", authored.id), oauthAccount)).rejects.toMatchObject({
    code: "invalid",
  });
});

/** The worker seals each handle for the invocation that obtained it; one stands in for it here. */
const sealing = randomUUID();
const sealedFor = () => ({ app: hosted.id, invocation: sealing });
async function seal(grant: CredentialGrant, value: string) {
  const credential = await pluginCredential(key, sealedFor(), grant);
  expect(credential.token).not.toContain(value);
  expect(credential.fields[grant.primary]).toBe(credential.token);
  const send = vi.fn(
    async (request: Request) => new Response(request.headers.get("authorization")),
  );
  const fetch = (site: string) =>
    credentialFetch(
      new Request("https://" + site + "/", {
        headers: { authorization: "Bearer " + credential.token },
      }),
      {
        key,
        app: hosted.id,
        egress: { refusePrivateAddresses: true, selfOrigin: undefined },
        send,
        live: async (invocation) => invocation === sealing,
      },
    );
  expect((await fetch("other.example.org")).status).toBe(421);
  expect(send).not.toHaveBeenCalled();
  expect(await (await fetch(host)).text()).toBe("Bearer " + credential.token);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.lastCall![0].headers.get("authorization")).toBe("Bearer " + value);
  return credential;
}

test("the grant carries the actual API key and exposed fields, and the sealed key opens only at the declared host", async () => {
  const { accounts, token, stamp, owner } = await invocation();
  const result = await accounts.token(token("key"));
  expect(result).toMatchObject({
    ok: true,
    value: {
      accountId: oldKey,
      label: "Existing",
      method: "api",
      primary: "token",
      provider: "Shared service",
      fields: { region: "eu", token: "secret-Existing" },
      hosts: [host],
      plain: ["region"],
      expiresAt: null,
    },
  });
  if (!result.ok) throw new Error(result.error.message);
  const credential = await seal(result.value, "secret-Existing");
  expect(credential.fields.region).toBe("eu");
  expect(await accounts.owners({ ...stamp, name: "key" })).toEqual({
    ok: true,
    value: [{ owner, label: "Existing" }],
  });
  expect(await accounts.owners({ ...stamp, name: "shared" })).toEqual({
    ok: true,
    value: [{ owner: { kind: "app" }, label: "App" }],
  });
  expect(
    await accounts.token({
      ...token("shared"),
      account: { name: "shared", owner: { kind: "app" } },
    }),
  ).toMatchObject({ ok: true, value: { fields: { token: "secret-App" } } });
});

const notLinked = { ok: false, error: { reason: "NotLinked" } };
test("many slots keep link order, require an id and only grant the invocation's links", async () => {
  const { accounts, stamp, call, owner, token } = await invocation();
  const expected = [
    { accountId: first, label: "B" },
    { accountId: second, label: "A" },
  ];
  const request = { ...stamp, name: "keys", owner };
  for (let index = 0; index < 2; index++)
    expect(await accounts.list(request)).toEqual({
      ok: true,
      value: { accounts: expected, url: null },
    });
  expect(await accounts.owners(request)).toEqual({
    ok: true,
    value: expected.map((entry) => ({ ...entry, owner })),
  });
  for (const { accountId, label } of expected)
    expect(await accounts.token(token("keys", accountId))).toMatchObject({
      ok: true,
      value: { accountId, fields: { token: "secret-" + label } },
    });
  expect(await accounts.token(token("keys"))).toMatchObject(notLinked);
  expect(await accounts.token(token("keys", oldKey))).toMatchObject(notLinked);
  const restricted = new PluginAccounts(service, {
    ...call,
    links: call.links.filter((link) => link.account !== second),
  });
  expect(await restricted.token(token("keys", second))).toMatchObject(notLinked);
  expect(await restricted.list(request)).toEqual({
    ok: true,
    value: { accounts: [expected[0]], url: null },
  });
});

test("a different owner, plugin, build, invocation, slot or unlinked account cannot select credentials", async () => {
  const { accounts, stamp, token } = await invocation();
  const request = token("key", oldKey);
  const other = { kind: "user", userId: randomUUID() } as const;
  for (const input of [
    { ...request, plugin: authored.id },
    { ...request, build: "b".repeat(64) },
    { ...request, invocation: randomUUID() },
    { ...request, use: { ...request.use, caller: other.userId } },
    { ...request, account: { ...request.account, owner: other } },
    token("key", spare),
    token("shared"),
    token("service", oldKey),
  ])
    expect(await accounts.token(input)).toMatchObject(notLinked);
  expect(await accounts.token(token("missing"))).toMatchObject({
    ok: false,
    error: { reason: "NotDeclared" },
  });
  expect(await accounts.list({ ...stamp, owner: other, name: "keys" })).toMatchObject(notLinked);
  expect(await accounts.owners({ ...stamp, plugin: authored.id, name: "key" })).toMatchObject(
    notLinked,
  );
});

test("a refused OAuth handle renews once, a stale report reuses the renewal, and a refused refresh needs reconnection", async () => {
  const { accounts, stamp, token } = await invocation();
  const request = token("service");
  async function resolve(value: string) {
    const result = await accounts.token(request);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toMatchObject({
      accountId: oauthAccount,
      method: "oauth",
      primary: "access_token",
      fields: { access_token: value },
      expiresAt: expect.any(Number),
      hosts: [host],
    });
    expect(result.value.fields).toEqual({ access_token: value });
    expect(result.value.expiresAt!).toBeGreaterThan(Date.now());
    const credential = await seal(result.value, value);
    expect(
      await rejectedCredential(key, { ...sealedFor(), app: authored.id }, credential.token),
    ).toBeUndefined();
    const refused = await rejectedCredential(key, sealedFor(), credential.token);
    if (!refused) throw new Error("Could not open the rejected handle");
    return { ...stamp, account: request.account, ...refused };
  }
  const original = await resolve("oauth-initial");
  expect(await accounts.rejected({ ...original, account: token("key").account })).toMatchObject(
    notLinked,
  );
  expect(await accounts.rejected({ ...original, accountId: oldKey })).toMatchObject(notLinked);
  expect(refreshes).toBe(0);
  const renewed = { ok: true, value: { renewed: true } };
  expect(await accounts.rejected(original)).toEqual(renewed);
  expect(refreshes).toBe(1);
  const fresh = await resolve("oauth-renewed-1");
  expect(await accounts.rejected(original)).toEqual(renewed);
  expect(refreshes).toBe(1);
  refuseRefresh = true;
  const reconnect = { ok: false, error: { reason: "NeedsReconnection" } };
  expect(await accounts.rejected(fresh)).toMatchObject(reconnect);
  expect(await accounts.token(request)).toMatchObject(reconnect);
  expect(refreshes).toBe(2);
});

test("installing a later description without accounts drops the plugin's links", async () => {
  const name = "Retired accounts";
  const initial = await install(name, accountDeclarationSource({ accounts: [keySlot] }));
  await link(target("key", initial.id), oldKey);
  const { accounts, token } = await invocation(initial.id);
  expect(await accounts.token(token("key"))).toMatchObject({ ok: true });
  const next = await install(name, accountDeclarationSource({ accounts: [] }), initial.id);
  expect(next.id).toBe(initial.id);
  await PluginAccounts.reconcile(service, next.id);
  const detail = await service.detail({ plugin: initial.id }, ownerContext);
  expect(detail.plugin.requirements.accounts).toEqual({});
  expect(detail.links).toEqual([]);
  expect(await accounts.token(token("key"))).toMatchObject({
    ok: false,
    error: { reason: "NotDeclared" },
  });
});
