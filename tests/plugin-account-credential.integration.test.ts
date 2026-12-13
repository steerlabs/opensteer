import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createServer } from "node:https";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { sql } from "kysely";
import { AesGcmSecretVault, StaticEncryptionKeyProvider } from "../packages/access/src/index.js";
import {
  createDatabase,
  IntegrationAuthAttemptStore,
  OpensteerStore,
  PluginAgentStore,
  PluginStore,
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

// The engine operations that give the Home one linked account's credential for a plugin the
// engine does not run, over a real engine, its database and a local OAuth service.
const ownerContext = { caller: "personal", mode: "automatic" as const };
const origin = "https://host.fixture.invalid";
// The runtime fixture answers this origin, so the probe tool's request reaches the test.
const apiOrigin = "https://drivemcp.googleapis.com";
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
// A renewed token's lifetime. It starts under the 30 seconds within which a token is renewed
// ahead, so the grant the first renewal saves is due for renewal again when the next test starts.
let renewedLifetime = 20;
let refuseRefresh = false;
let refreshGate: Promise<void> | undefined;
const apiTokens: string[] = [];
const errors: unknown[] = [];
let plugin: string;
let other: string;
const accounts: Record<"key" | "spare" | "app" | "many1" | "many2" | "many3", string> = {
  key: "",
  spare: "",
  app: "",
  many1: "",
  many2: "",
  many3: "",
};
let oauthAccount: string;

const source = () => `
import { defineApp, defineProvider, oauth2, secrets, object, plain, string, query, router } from "apps";
const service = defineProvider({name: "Credential OAuth fixture", hosts: ${JSON.stringify([
  new URL(apiOrigin).host,
  new URL(providerOrigin).host,
])}, auth: {oauth: oauth2({authorizationUrl: "${providerOrigin}/authorize", tokenUrl: "${providerOrigin}/token", scopes: ["read"]})}});
const key = defineProvider({name: "Credential key fixture", hosts: ["api.fixture.invalid"], auth: {key: secrets({label: "API key", fields: object({token: string(), region: plain(string())})})}});
export default defineApp(
  {user: {accounts: {service, key, keys: key.many()}}, app: {accounts: {shared: key}}},
  {tools: router({
    probe: query({input: object({})}, async ctx => {
      const response = await ctx.fetch("${apiOrigin}/secret", {headers: {authorization: "Bearer " + ctx.user.accounts.service.fields.access_token}});
      return response.text();
    }),
  })},
);`;
const files = () =>
  pluginFixtureFiles(1).map((file) =>
    file.path === "index.ts" ? { ...file, content: source() } : file,
  );
async function install(name: string) {
  const result = await service.install(
    { kind: "files", name, files: files(), publication: await home.publication(name) },
    ownerContext,
  );
  if (result.status !== "installed")
    throw new Error("Fixture did not build: " + JSON.stringify(result));
  await recordPluginAuthor(database, personal.userId, result.plugin.id, result.version.id, "agent");
  return result.plugin;
}
async function keyAccount(label: string) {
  const { requirements } = (await service.detail({ plugin }, ownerContext)).plugin;
  const account = await service.createApiKeyAccount(
    {
      provider: requirements.accounts.key!.provider,
      method: "key",
      fields: { token: `key-${label}-${randomUUID()}`, region: "eu" },
      label,
    },
    ownerContext,
  );
  if (typeof account.id !== "string") throw new Error("Missing account id");
  return account.id;
}
async function link(requirement: string, scope: "app" | "user", account: string, to = plugin) {
  const target = { plugin: to, requirement, scope };
  const consent = await service.reviewAccountLink(target, ownerContext);
  await service.linkAccount({ ...target, account, consent }, ownerContext);
}
const target = (requirement: string, scope: "app" | "user" = "user") => ({
  plugin,
  requirement,
  scope,
});
const credential = (input: {
  plugin?: string;
  requirement: string;
  scope?: "app" | "user";
  account?: string;
}) =>
  service.accountCredential(
    {
      plugin: input.plugin ?? plugin,
      requirement: input.requirement,
      scope: input.scope ?? "user",
      ...(input.account === undefined ? {} : { account: input.account }),
      purpose: "call",
    },
    ownerContext,
  );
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
          // The first token is already inside the renewal window, so the first resolve renews.
          response.end(
            JSON.stringify({
              access_token: "oauth-initial",
              refresh_token: "oauth-refresh",
              token_type: "Bearer",
              expires_in: 1,
            }),
          );
          return;
        }
        refreshes += 1;
        const count = refreshes;
        await refreshGate;
        if (refuseRefresh) {
          response.statusCode = 400;
          response.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        response.end(
          JSON.stringify({
            access_token: `oauth-renewed-${count}`,
            refresh_token: "oauth-refresh",
            token_type: "Bearer",
            expires_in: renewedLifetime,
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
  registry = await pluginFixtureRegistry(undefined, undefined, (request, response) => {
    if (request.url !== "/secret") return false;
    apiTokens.push(String(request.headers.authorization));
    response.setHeader("content-type", "text/plain");
    response.end(String(request.headers.authorization));
    return true;
  });
  service = new PluginService({
    idleMs: 0,
    databaseUrl: clone.url,
    dataDirectory: directory,
    owner: "personal",
    credentialKey: new Uint8Array(32).fill(5),
    origin,
    npmRegistry: registry.origin,
    selfOrigin: { origin: apiOrigin, address: registry.address },
    processEntry: new URL("../apps/host/dist/plugin-engine.js", import.meta.url),
    bridge: new URL("../apps/host/dist/plugin-engine-bridge.json", import.meta.url).pathname,
    onDiagnostic: (phase) => console.log("Credential engine phase", phase),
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

  plugin = (await install("Credentials")).id as string;
  other = (await install("Other credentials")).id as string;
  for (const name of ["key", "spare", "app", "many1", "many2", "many3"] as const)
    accounts[name] = await keyAccount(name);
  await link("key", "user", accounts.key);
  await link("shared", "app", accounts.app);
  await signIn();
  const linked = await service.accountList(target("service"), ownerContext);
  expect(linked.accounts).toHaveLength(1);
  oauthAccount = linked.accounts[0]!.account;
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

test("resolves an API-key and an OAuth credential as an engine invocation binds them", async () => {
  const key = await credential({ requirement: "key" });
  expect(key).toMatchObject({
    label: "key",
    expiresAt: null,
    scopes: null,
    account: {
      id: accounts.key,
      method: "key",
      fields: { token: expect.stringMatching(/^key-key-/u), region: "eu" },
      provider: {
        name: "Credential key fixture",
        hosts: ["api.fixture.invalid"],
        auth: { key: { type: "secrets", plain: ["region"] } },
      },
    },
  });
  expect(key.account.managed).toBeUndefined();
  // Naming the plain requirement's own account answers the same credential.
  expect(await credential({ requirement: "key", account: accounts.key })).toEqual(key);
  expect(await credential({ requirement: "shared", scope: "app" })).toMatchObject({
    account: { id: accounts.app },
  });

  const before = refreshes;
  const signedIn = await credential({ requirement: "service" });
  // The token from sign-in expires within the renewal window, so this resolve renewed it once.
  expect(refreshes).toBe(before + 1);
  expect(signedIn).toMatchObject({
    expiresAt: expect.any(Number),
    // A grant signed in with the person's own client records no scopes; the declaration's are
    // in its provider.
    scopes: null,
    account: {
      id: oauthAccount,
      method: "oauth",
      fields: { access_token: `oauth-renewed-${refreshes}` },
      provider: {
        name: "Credential OAuth fixture",
        hosts: [new URL(providerOrigin).host, new URL(apiOrigin).host],
        auth: { oauth: { type: "oauth2", scopes: ["read"] } },
      },
    },
  });
  expect(signedIn.expiresAt!).toBeGreaterThan(Date.now());
  expect(signedIn.expiresAt!).toBeLessThanOrEqual(Date.now() + renewedLifetime * 1000);
});

/**
 * Takes every lock on the engine's grants table until the returned release, so each read of a
 * grant waits where the test can see it.
 */
async function lockGrants() {
  const locked = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const held = database.transaction().execute(async (trx) => {
    await sql`lock table plugin_engine.plugin_engine_oauth_grants in access exclusive mode`.execute(
      trx,
    );
    locked.resolve();
    await done.promise;
  });
  await deadline(Promise.race([locked.promise, held]), "The grants table was not locked");
  return async () => {
    done.resolve();
    await held;
  };
}
/** Resolves once a read of a grant waits on the lock `lockGrants` holds. */
const readWaits = () =>
  vi.waitFor(
    async () => {
      const { rows } = await sql<{ waiting: number }>`
        select count(*)::int as waiting from pg_locks
        where relation = 'plugin_engine.plugin_engine_oauth_grants'::regclass
          and mode = 'AccessShareLock' and not granted`.execute(database);
      expect(rows[0]!.waiting).toBe(1);
    },
    { timeout: 15_000, interval: 20 },
  );

test("one renewal serves the engine's own dispatch and the new operation asking at once", async () => {
  // The grant is due for renewal, so the operation renews it unless it waits for the dispatch's
  // renewal. That renewal lasts, so the dispatch's own later reads of it do not renew again.
  renewedLifetime = 3600;
  const before = refreshes;
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  refreshGate = held;
  const dispatch = service.call(
    { calls: { path: "tools.credentials.probe", input: {} } },
    ownerContext,
  );
  // The dispatch has claimed the grant and its renewal is at the service.
  await vi.waitFor(() => expect(refreshes).toBe(before + 1), { timeout: 15_000, interval: 20 });
  const unlockFirst = await lockGrants();
  const asked = credential({ requirement: "service" });
  // The operation reads the grant twice before it can renew: once with its selection, which
  // answers the claimed grant, then again only once it has started waiting for that renewal.
  await readWaits();
  const lockedAgain = lockGrants();
  await unlockFirst();
  const unlockSecond = await lockedAgain;
  await readWaits();
  release();
  refreshGate = undefined;
  await unlockSecond();
  const [called, resolved] = await Promise.all([dispatch, asked]);
  expect(refreshes).toBe(before + 1);
  const renewed = `oauth-renewed-${refreshes}`;
  expect(resolved.account.fields).toMatchObject({ access_token: renewed });
  expect(called.result, JSON.stringify(called.result)).toMatchObject({
    status: "completed",
    execution: { ok: true, value: { ok: true } },
  });
  expect(apiTokens.at(-1)).toBe(`Bearer ${renewed}`);
});

test("refuses an unlinked account, another plugin, another owner and the wrong slot", async () => {
  const notLinked = { code: "forbidden", tag: "NotLinked" };
  const notDeclared = { code: "invalid", tag: "NotDeclared" };
  // An account the person saved but never linked here.
  await expect(credential({ requirement: "key", account: accounts.spare })).rejects.toMatchObject(
    notLinked,
  );
  await expect(
    service.accountRejected(
      { ...target("key"), account: accounts.spare, token: "anything" },
      ownerContext,
    ),
  ).rejects.toMatchObject(notLinked);
  // Another plugin with the same declaration, where nothing is linked.
  await expect(
    credential({ plugin: other, requirement: "key", account: accounts.key }),
  ).rejects.toMatchObject(notLinked);
  await expect(credential({ plugin: other, requirement: "key" })).rejects.toMatchObject(notLinked);
  expect(
    await service.accountList({ plugin: other, requirement: "key", scope: "user" }, ownerContext),
  ).toEqual({ accounts: [] });
  // Another owner: the plugin's own account slot holds its own link, not the person's, and the
  // person's slot is not the plugin's.
  await expect(
    credential({ requirement: "shared", scope: "app", account: accounts.key }),
  ).rejects.toMatchObject(notLinked);
  await expect(credential({ requirement: "key", scope: "app" })).rejects.toMatchObject(notDeclared);
  await expect(credential({ requirement: "shared", scope: "user" })).rejects.toMatchObject(
    notDeclared,
  );
  // Only the Home's own caller may ask: an agent never receives a credential.
  await expect(
    service.accountCredential(
      { ...target("key"), purpose: "call" },
      { caller: `agent:${randomUUID()}`, mode: "automatic" },
    ),
  ).rejects.toMatchObject({ code: "forbidden" });
  // The wrong slot: an account linked to one requirement, asked for under another.
  await expect(credential({ requirement: "service", account: accounts.key })).rejects.toMatchObject(
    notLinked,
  );
  await expect(credential({ requirement: "keys", account: accounts.key })).rejects.toMatchObject(
    notLinked,
  );
  await expect(credential({ requirement: "missing" })).rejects.toMatchObject(notDeclared);
});

test("a many() requirement answers every linked account in link order", async () => {
  expect(await service.accountList(target("keys"), ownerContext)).toEqual({ accounts: [] });
  for (const name of ["many2", "many1", "many3"] as const)
    await link("keys", "user", accounts[name]);
  const expected = {
    accounts: [
      { account: accounts.many2, label: "many2" },
      { account: accounts.many1, label: "many1" },
      { account: accounts.many3, label: "many3" },
    ],
  };
  expect(await service.accountList(target("keys"), ownerContext)).toEqual(expected);
  expect(await service.accountList(target("keys"), ownerContext)).toEqual(expected);
  // A plain requirement lists the one account a call uses.
  expect(await service.accountList(target("key"), ownerContext)).toEqual({
    accounts: [{ account: accounts.key, label: "key" }],
  });
  await expect(credential({ requirement: "keys" })).rejects.toMatchObject({
    code: "invalid",
    tag: "AccountNotNamed",
  });
  for (const name of ["many1", "many2", "many3"] as const)
    expect(await credential({ requirement: "keys", account: accounts[name] })).toMatchObject({
      label: name,
      account: { id: accounts[name], fields: { token: expect.stringMatching(`^key-${name}-`) } },
    });
});

test("a refused credential renews once, a stale report renews nothing, and a refused renewal needs reconnecting", async () => {
  renewedLifetime = 3600;
  const first = await credential({ requirement: "service" });
  const before = refreshes;
  const refused = String(first.account.fields.access_token);
  const report = (token: string) =>
    service.accountRejected({ ...target("service"), account: oauthAccount, token }, ownerContext);
  expect(await report(refused)).toEqual({ renewed: true });
  expect(refreshes).toBe(before + 1);
  const second = await credential({ requirement: "service" });
  expect(second.account.fields.access_token).toBe(`oauth-renewed-${refreshes}`);
  expect(second.account.fields.access_token).not.toBe(refused);
  // Another call reporting the same refused token gets the renewal already made.
  expect(await report(refused)).toEqual({ renewed: true });
  expect(refreshes).toBe(before + 1);
  // A secrets account cannot be renewed: its credential stays as it is.
  const key = await credential({ requirement: "key" });
  expect(
    await service.accountRejected(
      { ...target("key"), account: accounts.key, token: String(key.account.fields.token) },
      ownerContext,
    ),
  ).toEqual({ renewed: false });
  expect(await credential({ requirement: "key" })).toEqual(key);

  refuseRefresh = true;
  const reconnect = { code: "forbidden", tag: "NeedsReconnection" };
  await expect(report(String(second.account.fields.access_token))).rejects.toMatchObject(reconnect);
  expect(refreshes).toBe(before + 2);
  await expect(credential({ requirement: "service" })).rejects.toMatchObject(reconnect);
  expect(refreshes).toBe(before + 2);
  const grants = await sql<{ status: string }>`
    select status from plugin_engine.plugin_engine_oauth_grants where id = ${oauthAccount}
  `.execute(database);
  expect(grants.rows).toEqual([{ status: "reconnect" }]);
});

test("an engine install never takes a namespace the Home registry holds for another plugin", async () => {
  const plugins = new PluginStore(database);
  const reserve = (name: string, namespace: string) =>
    plugins.reserve({
      ownerId: personal.userId,
      name,
      callerKey: `owner:${personal.userId}`,
      publishKey: randomUUID(),
      source: { kind: "fixture" },
      namespace,
    });
  // A plugin the Home runs itself holds its namespace with no engine app behind it.
  expect(await reserve("Hosted ledger", "ledger")).toMatchObject({ kind: "reserved" });
  const installed = await install("Ledger");
  expect(installed.slug).toBe("ledger-2");
  const [row] = await database
    .selectFrom("plugins")
    .select("namespace")
    .where("id", "=", String(installed.id))
    .execute();
  // The other way round: the engine's plugin holds its namespace in the same registry, which
  // gives no other plugin that namespace.
  expect(row).toEqual({ namespace: "ledger-2" });
  await expect(reserve("Hosted ledger 2", "ledger-2")).rejects.toThrow(/namespace/u);
});
