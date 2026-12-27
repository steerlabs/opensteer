import { ofNoCompany } from "../packages/database/src/company.test-support.js";
import { beforeEach, describe, expect, test, vi, type TestContext } from "vitest";
import Fastify from "fastify";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, hkdfSync, randomUUID, generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Effect, Redacted } from "effect";
import { sql } from "kysely";
import { z } from "zod";
import { createId, type AuthenticatedSession } from "../packages/core/src/index.js";
import {
  admitPluginSchedule,
  createDatabase,
  OpensteerStore,
  PluginAgentStore,
  PluginStore,
  requirePersonalOwner,
  scheduleRequestsDecided,
  settlePluginSchedule,
} from "../packages/database/src/index.js";
import {
  hostInternalRoutePaths,
  HostPluginsSyncSchema,
  RunPluginsPlanSchema,
  RunnerConnectionIdSchema,
  type HostApiServerContext,
} from "../packages/protocol/src/index.js";
import { createHostTransport } from "../packages/runner-client/src/index.js";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { engineSigningSecret } from "apps/contracts";
import { queryPath, mutatePath, subscribePath, versionPath, assetsPath } from "apps/ui/contracts";
import { pluginFixtureFiles, pluginFixtureRegistry } from "../scripts/plugin-engine/fixture.js";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "../packages/database/src/test-database.test-support.js";
import { seedPersonalFixture } from "../packages/database/src/personal-fixture.test-support.js";
import {
  recordPluginAuthor,
  savePluginRule,
} from "../packages/database/src/plugin-agent-store.test-support.js";
import { PluginService } from "../apps/host/src/plugins/plugin-service.js";
import {
  PluginOwnerApi,
  type PluginOwnerApiOptions,
} from "../apps/host/src/plugins/plugin-owner-api.js";
import { PluginAuthority } from "../apps/host/src/plugins/plugin-authority.js";
import { PluginCatalogue } from "../apps/host/src/plugins/plugin-catalogue.js";
import {
  PluginPageGateway,
  PluginPages,
  registerPluginPageRoutes,
  type PluginPagesOptions,
} from "../apps/host/src/plugins/plugin-page-gateway.js";
import { ServerSources } from "../apps/host/src/plugins/parts/server-source.js";
import {
  choosePlugin,
  EngineHome,
  lookForDueWork,
  sandboxHome,
} from "../apps/host/src/plugins/plugin-publish.test-support.js";
import { registerPluginWebhookRoutes } from "../apps/host/src/plugins/plugin-webhook-routes.js";
import { resolveCachedRunPlugins } from "../apps/runner/src/skills/plugin-cache.js";
import { PluginSyncManager } from "../apps/runner/src/skills/plugin-sync.js";
import { ApprovalRequestId } from "../packages/plugin-engine/sdk/src/contracts/shared.ts";
import { aesGcmCredentials } from "../packages/plugin-engine/sdk/src/implementation/credentials.ts";
import { engineDemand } from "../apps/host/src/plugins/engine-storage.js";
import { createPersonalRunFixturePort } from "../packages/database/src/personal-run-fixture.test-support.js";
import { SignedTokenService } from "../apps/host/src/identity/host-keys.js";

import { mutationIdempotencyKey } from "../packages/client/src/host/host-session-client.js";

const owner = { caller: "personal", mode: "automatic" } as const;
const deadline = <T>(work: Promise<T>, message: string) =>
  withTimeout(work, 12_000, { timeoutError: () => new Error(message) });
let directory: string;
let database: ReturnType<typeof createDatabase>;
let service: PluginService;
let records: PluginAgentStore;
let personal: Awaited<ReturnType<typeof seedPersonalFixture>>;
let registry: Awaited<ReturnType<typeof pluginFixtureRegistry>>;
let api: PluginOwnerApi;
let pages: PluginPages;
let catalogue: PluginCatalogue;
let home: EngineHome;
let ownerApi: (options?: Partial<PluginOwnerApiOptions>) => PluginOwnerApi;
/** What an engine install of the plugin's next version carries. */
const nextVersion = async (pluginId: string) => {
  const plugin = await new PluginStore(database).get(personal.userId, pluginId);
  if (!plugin) throw new Error("Missing the plugin");
  return home.publication(plugin.name, pluginId);
};
let context: HostApiServerContext;
let url: string;
let publicOrigin: string | undefined = "https://fixture.invalid";
const states = new EventEmitter();

const fixtureIcon = `data:image/svg+xml;base64,${Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"><circle cx="1" cy="1" r="1"/></svg>',
).toString("base64")}`;
/** Only the light variant is drawn, so the dark one's address is never read. */
const fixtureIcons = [
  { src: fixtureIcon, theme: "light" },
  { src: "https://icons.fixture.invalid/dark.svg", theme: "dark" },
];
function files(revision = 1, wider = false) {
  return [
    ...pluginFixtureFiles(revision).filter((f) => f.path !== "index.ts"),
    {
      path: "ui/index.html",
      content:
        '<!doctype html><html><head><title>Fixture page</title></head><body>Plugin fixture<script type="module" src="./main.js"></script></body></html>',
    },
    { path: "ui/main.js", content: 'document.body.dataset.loaded = "yes";' },
    {
      path: "migrations/0001_events.sql",
      content:
        "CREATE TABLE ticks (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, source TEXT NOT NULL);",
    },
    {
      path: "index.ts",
      content: `
import { defineApp, defineProvider, secrets, object, string, query, mutation, router, userInterval, workflow, event } from "apps";
import { always } from "apps/operations/approval";
const service = defineProvider({ name: "Feature fixture", hosts: ${JSON.stringify(wider ? ["api.fixture.invalid", "other.fixture.invalid"] : ["api.fixture.invalid"])}, auth: { key: secrets({ label: "API key", fields: object({ token: string() }) }) } });
const received = event({ description: "Received a callback", payload: object({ body: string() }) });
const requirements = { user: { accounts: { service } }, events: { received }, icons: ${JSON.stringify(fixtureIcons)} };
const tick = mutation({ input: object({ source: string() }) }, async (ctx, { source }) => {
  ctx.sql.exec("INSERT INTO ticks (account, source) VALUES (?, ?)", ctx.user.accounts.service.id, source);
  return { account: ctx.user.accounts.service.id, revision: ${revision} };
});
const reviewed = mutation({ input: object({ source: string() }), approval: always() }, async (ctx, { source }) => {
  ctx.sql.exec("INSERT INTO ticks (account, source) VALUES (?, ?)", ctx.user.accounts.service.id, source); return source;
});
export default defineApp(requirements, { tools: router({ tick, reviewed,
  ticks: query({ input: object({}) }, async ctx => ctx.sql.exec("SELECT account, source FROM ticks ORDER BY id").toArray()),
}), schedules: { tick: userInterval({ minutes: 1 }, tick, { source: "schedule" }), reviewed: userInterval({ minutes: 1 }, reviewed, { source: "reviewed" }) },
workflows: { quick: workflow({ input: object({}) }, async () => "done"), hold: workflow({ input: object({}) }, async ctx => { await ctx.step.sleep("hold", "1 hour"); return "done"; }) },
webhooks: { incoming: { account: { user: "service" }, config: object({}), state: object({}), setup: { instructions: "Paste the callback and signing secret at the provider.", signingSecret: ${JSON.stringify(engineSigningSecret)} },
  handle: async (ctx, { request, secret }) => {
    const body = await request.text();
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const signature = request.headers.get("x-signature") || "";
    const bytes = Uint8Array.from(signature.match(/../g) || [], part => parseInt(part, 16));
    if (!await crypto.subtle.verify("HMAC", key, bytes, new TextEncoder().encode(body))) return new Response("invalid", { status: 401 });
    ctx.events.emit("received", { body });
    return Response.json({ body, account: ctx.user.accounts.service.id });
  },
} } });`,
    },
  ];
}
async function install(name: string, revision = 1, withWebhook = true) {
  const source = files(revision)
    .map((file) =>
      name === "Workflow history" && file.path === "index.ts"
        ? {
            ...file,
            content: file.content.replace('async () => "done"', 'async () => "x".repeat(900000)'),
          }
        : file,
    )
    .map((file) =>
      file.path === "index.ts" && !withWebhook
        ? {
            ...file,
            content: file.content.slice(0, file.content.indexOf("webhooks: { incoming:")) + "\n});",
          }
        : file,
    );
  const result = await service.install(
    { kind: "files", name, files: source, publication: await home.publication(name) },
    owner,
  );
  expect(result.status, JSON.stringify(result)).toBe("installed");
  if (result.status !== "installed") throw new Error("Fixture failed to build");
  await recordPluginAuthor(database, personal.userId, result.plugin.id, result.version.id, "agent");
  const requirement = result.plugin.requirements.accounts.service!;
  const target = { pluginId: result.plugin.id, requirement: "service", scope: "user" as const };
  const review = await api.review(target, personal.userId);
  const account = await api.command(
    {
      type: "plugins.account.create",
      idempotencyKey: randomUUID(),
      provider: requirement.provider,
      method: "key",
      fields: { token: "synthetic-key" },
      link: { ...target, consent: review.consent },
    },
    context,
  );
  if (account.type !== "plugins.account.create") throw new Error("No account");
  return {
    plugin: result.plugin.id,
    version: result.version.id,
    account: account.account.id,
    target,
  };
}
type Installed = Awaited<ReturnType<typeof install>>;
/**
 * A test of one installed plugin. Installing builds the plugin, most of the time on a slow
 * machine: it is the test's setup, which has a limit of its own.
 */
function testInstalled(
  title: string,
  plugin: Parameters<typeof install>,
  run: (fixture: Installed, testContext: TestContext) => Promise<void>,
) {
  describe("with its plugin installed", () => {
    let fixture: Installed;
    beforeEach(async () => {
      fixture = await install(...plugin);
    });
    test(title, (testContext) => run(fixture, testContext));
  });
}
async function due(plugin: string, name: string) {
  await sql`UPDATE plugin_engine.plugin_engine_schedules SET next_at = (now() AT TIME ZONE 'UTC') WHERE app = ${plugin} AND name = ${name}`.execute(
    database,
  );
}
async function runs(plugin: string, status: string) {
  return vi.waitFor(
    async () => {
      const result = await api.reads()["plugins.schedule.runs"]({ pluginId: plugin }, context);
      expect(result.ok, "Schedule runs read failed").toBe(true);
      if (!result.ok) throw new Error("Runs read failed");
      const run = [...(result.data.pending ?? []), ...result.data.runs].find(
        (run) => run.status === status,
      );
      expect(run, `Schedule never reached ${status}`).toBeDefined();
      return run!;
    },
    { timeout: 10_000 },
  );
}
function onBackground<T>(read: () => T, matches: (value: Awaited<T>) => boolean) {
  const next = Promise.withResolvers<Awaited<T>>();
  const changed = () => {
    void Promise.resolve(read()).then((value) => {
      if (matches(value)) next.resolve(value);
    }, next.reject);
  };
  states.on("background", changed);
  return deadline(next.promise, "Committed background state never reached its subscriber").finally(
    () => states.off("background", changed),
  );
}
const credentialKey = new Uint8Array(32).fill(9);
beforeEach(async (testContext) => {
  publicOrigin = "https://fixture.invalid";
  const clone = await cloneTestDatabase("host");
  url = clone.url;
  directory = await mkdtemp(join(tmpdir(), "opensteer-plugin-features-"));
  testContext.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  database = ofNoCompany(createDatabase({ connectionString: clone.url }));
  testContext.onTestFinished(() => database.destroy());
  personal = await seedPersonalFixture(database, directory);
  records = new PluginAgentStore(database);
  registry = await pluginFixtureRegistry(undefined, files(), (request, response) => {
    const requestUrl = new URL(request.url ?? "/", "http://localhost");
    const secure = requestUrl.pathname === "/secure-openapi.json";
    if (requestUrl.pathname === "/secured") {
      const authenticated =
        request.headers["x-fixture-key"] === "synthetic-header" &&
        request.headers.authorization === "Bearer synthetic-bearer" &&
        requestUrl.searchParams.get("key") === "synthetic-query";
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ authenticated }));
      return true;
    }
    if (!secure && requestUrl.pathname !== "/openapi.json") return false;
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Replay", version: "1" },
        servers: [{ url: registry.origin }],
        ...(secure
          ? {
              components: {
                securitySchemes: {
                  headerKey: { type: "apiKey", in: "header", name: "X-Fixture-Key" },
                  queryKey: { type: "apiKey", in: "query", name: "key" },
                  bearer: { type: "http", scheme: "bearer" },
                  unsupported: {
                    type: "openIdConnect",
                    openIdConnectUrl: "https://id.example/.well-known/openid-configuration",
                  },
                },
              },
              security: [{ headerKey: [], queryKey: [], bearer: [] }],
            }
          : {}),
        paths: secure
          ? {
              "/secured": {
                get: {
                  operationId: "readSecure",
                  responses: {
                    "200": {
                      description: "Account works",
                      content: {
                        "application/json": {
                          schema: {
                            type: "object",
                            properties: { authenticated: { type: "boolean" } },
                          },
                        },
                      },
                    },
                  },
                },
              },
              "/unsupported": {
                get: {
                  operationId: "readUnsupported",
                  security: [{ unsupported: [] }],
                  responses: {
                    "200": { description: "Unsupported sign-in" },
                  },
                },
              },
            }
          : {
              "/items": {
                get: { operationId: "listItems", responses: { "200": { description: "Items" } } },
              },
            },
      }),
    );
    return true;
  });
  testContext.onTestFinished(() => registry.close());
  const authority = new PluginAuthority({
    store: new OpensteerStore(database),
    settings: records,
    owner: async () => personal.userId,
  });
  service = new PluginService({
    releaseVersion: "1.0.0",
    databaseUrl: clone.url,
    dataDirectory: directory,
    owner: "personal",
    credentialKey,
    origin: "https://fixture.invalid",
    webhookOrigin: async () => publicOrigin,
    npmRegistry: registry.origin,
    selfOrigin: { origin: registry.origin, address: registry.address },
    processEntry: new URL("../apps/host/dist/plugin-engine.js", import.meta.url),
    bridge: fileURLToPath(new URL("../apps/host/dist/plugin-engine-bridge.json", import.meta.url)),
    authorize: (input, signal) => authority.authorize(input, signal),
    schedules: {
      admit: (input, process) => admitPluginSchedule(database, personal.userId, input, process),
      decided: (runs) => scheduleRequestsDecided(database, runs),
      settled: ({ runId, outcome, answered, reason }) =>
        settlePluginSchedule(database, runId, outcome, answered, reason),
    },
    idleMs: 0,
    onState: (state) => states.emit(state.status, state),
    onResourcesChanged: () => states.emit("background"),
  });
  testContext.onTestFinished(() => service.close());
  await ownTestDatabaseProducer(clone.url, async () => ({ close: () => service.close() }));
  // The Home's side of the engine: the registry, its one inventory, the publisher that makes and
  // removes versions, and the page target.
  home = new EngineHome(database, personal.userId);
  const changed: PluginOwnerApiOptions["changed"] = (_owner, change) => {
    states.emit("ownerChanged", change);
  };
  const modules = (announce: PluginOwnerApiOptions["changed"]) =>
    sandboxHome({
      database,
      service,
      agentHome: async () => personal.agentHome,
      catalogUrl: `${registry.origin}/catalog`,
      revoked: (pluginId) => pages.forget(pluginId),
      changed: announce,
    });
  const { catalogue: inventory, plugins } = modules(() => {});
  catalogue = inventory;
  pages = new PluginPages({
    catalogue,
    plugins,
    assertOwner: (user) => requirePersonalOwner(database, user),
    pages: {} as PluginPagesOptions["pages"],
    server: {} as PluginPagesOptions["server"],
    sandbox: service,
  });
  ownerApi = (options = {}) =>
    new PluginOwnerApi({
      service,
      ...modules(options.changed ?? (() => {})),
      settings: records,
      assertOwner: (user) => requirePersonalOwner(database, user),
      accountLinked: async () => {},
      changed: () => {},
      ...options,
    });
  api = ownerApi({
    changed,
    pages,
    webhooks: { service, origin: () => service.webhookOrigin() },
  });
  const session: AuthenticatedSession = {
    id: createId("authSession"),
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    absoluteExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    user: {
      id: personal.userId,
      displayName: "Person",
      email: "fixture@example.test",
      emailVerified: true,
      disabledAt: null,
      image: null,
    },
  };
  context = {
    session,
    headers: { host: "localhost:8799" },
    requestId: "fixture",
    requestUrl: "/",
    signal: new AbortController().signal,
    surface: "canonical",
    setHeader: () => {},
  };
  await service.start();
});

const freshOwnerApi = () => ownerApi();

test("editing a saved account preserves its links and consent across an engine restart", async () => {
  const fixture = await install("Named account", 1, false);
  const before = await api.review(fixture.target, personal.userId);
  const callWithSavedAccount = async () => {
    const tool = (await service.search({ query: "tick" }, owner)).items.find((item) =>
      item.path.endsWith(".tick"),
    );
    expect(tool).toBeDefined();
    const result = await service.call(
      { calls: { path: tool!.path, input: { source: "account edit" } } },
      owner,
    );
    expect(result.result).toMatchObject({
      status: "completed",
      execution: { value: { ok: true, value: { account: fixture.account, revision: 1 } } },
    });
  };
  await callWithSavedAccount();
  const update = {
    type: "plugins.account.update" as const,
    accountId: fixture.account,
    label: "Work",
    description: "For team events",
    idempotencyKey: randomUUID(),
  };
  await api.command(update, context);
  await vi.waitFor(async () => expect(await service.stopIfIdle()).toBe(true), { timeout: 10_000 });
  const after = await api.review(fixture.target, personal.userId);
  expect(after.consent).toEqual(before.consent);
  expect(after.linked).toContain(fixture.account);
  expect(after.accounts).toContainEqual(
    expect.objectContaining({ id: fixture.account, label: "Work", description: "For team events" }),
  );
  await callWithSavedAccount();
  await api.command({ ...update, description: null, idempotencyKey: randomUUID() }, context);
  const cleared = await api.review(fixture.target, personal.userId);
  expect(cleared.accounts.find((a) => a.id === fixture.account)?.description).toBeUndefined();
});

test("account creation returns its original ID after owner cache loss and an engine restart", async () => {
  const secured = await service.install(
    {
      kind: "files",
      name: "Replay account",
      files: pluginFixtureFiles(1, ["api.fixture.invalid"]),
      publication: await home.publication("Replay account"),
    },
    owner,
  );
  if (secured.status !== "installed") throw new Error("Fixture failed");
  const create = {
    type: "plugins.account.create" as const,
    idempotencyKey: randomUUID(),
    provider: secured.plugin.requirements.accounts.service!.provider,
    method: "key",
    fields: { token: "never-in-receipts" },
  };
  const failedResponse = ownerApi({
    changed: () => {
      throw new Error("Lost committed response");
    },
  });
  await expect(failedResponse.command(create, context)).rejects.toThrow("Lost committed response");
  const account = (await service.accounts({}, owner))[0]!;
  expect(await service.stopIfIdle()).toBe(true);
  expect(await freshOwnerApi().command(create, context)).toMatchObject({
    type: "plugins.account.create",
    account: { id: account.id, provider: account.provider, label: account.label },
  });
  expect(await service.accounts({}, owner)).toHaveLength(1);
  const receipts = await sql`select * from plugin_engine.opensteer_resource_creations`.execute(
    database,
  );
  const history = await database.selectFrom("commands").selectAll().execute();
  expect(JSON.stringify([receipts.rows, history])).not.toContain("never-in-receipts");
});

test("an API description is never fetched from a private literal address", async () => {
  await expect(
    service.install(
      {
        kind: "openapi",
        url: "https://169.254.169.254/openapi.json",
        name: "Private",
        publication: await home.publication("Private"),
      },
      owner,
    ),
  ).rejects.toMatchObject({
    code: "invalid",
    message: expect.stringContaining("private or not allowed"),
  });
});

test("OpenAPI keeps secured tools, links a sealed key and shows omitted operations after restart", async () => {
  const installed = await freshOwnerApi().command(
    {
      type: "plugins.install",
      source: {
        kind: "openapi",
        url: `${registry.origin}/secure-openapi.json`,
        name: "Secure API",
      },
      idempotencyKey: randomUUID(),
    },
    context,
  );
  const warnings = ["GET /unsupported — Unsupported authentication: unsupported (openIdConnect)."];
  expect(installed).toMatchObject({
    type: "plugins.install",
    result: { status: "installed", warnings },
  });
  if (installed.type !== "plugins.install" || installed.result.status !== "installed")
    throw new Error(JSON.stringify(installed));
  const pluginId = installed.result.pluginId;
  const detail = await freshOwnerApi().detail(personal.userId, pluginId);
  expect(detail).toMatchObject({
    importWarnings: warnings,
    requirements: [{ name: "service", scope: "user" }],
  });
  const target = { pluginId, requirement: "service", scope: "user" as const };
  const review = await api.review(target, personal.userId);
  expect(review).toMatchObject({
    consent: { credential: "sealed" },
    methods: [{ method: "apiKey" }],
  });
  const account = await api.command(
    {
      type: "plugins.account.create",
      idempotencyKey: randomUUID(),
      provider: review.requirement.provider,
      method: "apiKey",
      fields: { key1: "synthetic-bearer", key2: "synthetic-header", key3: "synthetic-query" },
      link: { ...target, consent: review.consent },
    },
    context,
  );
  const search = await service.search({ namespace: detail.plugin.slug }, owner);
  expect(search.items).toHaveLength(1);
  const path = search.items[0]!.path;
  if (account.type !== "plugins.account.create") throw new Error("No linked account");
  const result = await service.call(
    { calls: { path, input: { accountId: account.account.id, input: {} } } },
    owner,
  );
  expect(result, JSON.stringify(result)).toMatchObject({
    state: "completed",
    result: { execution: { value: { ok: true, value: { authenticated: true } } } },
  });
  expect(await service.stopIfIdle()).toBe(true);
  expect(await freshOwnerApi().detail(personal.userId, pluginId)).toMatchObject({
    importWarnings: warnings,
  });
});

test.each(["catalog", "url", "files"] as const)(
  "%s installation replays its committed result after an engine restart",
  async (kind) => {
    const key = randomUUID();
    const command = {
      type: "plugins.install" as const,
      source:
        kind === "catalog"
          ? { kind: "catalog" as const, catalogId: "fixture" }
          : {
              kind: "openapi" as const,
              url: `${registry.origin}/openapi.json`,
              name: "URL replay",
            },
      idempotencyKey: key,
    };
    // A replay is the same install again: the same key and the same reserved version.
    const publication = kind === "files" ? await home.publication("local-replay") : undefined;
    const invoke = () =>
      publication
        ? service.install(
            { kind: "files", name: "local-replay", files: pluginFixtureFiles(1), key, publication },
            owner,
          )
        : freshOwnerApi().command(command, context);
    const first = await invoke();
    expect(first, JSON.stringify(first)).toMatchObject(
      publication ? { status: "installed" } : { result: { status: "installed" } },
    );
    expect(await service.stopIfIdle()).toBe(true);
    expect(await invoke()).toEqual(first);
    expect(await service.list({}, owner)).toHaveLength(1);
    if (kind === "catalog") {
      // The installed plugin keeps where it came from: its catalog ID and the document's SHA-256.
      const document = await (await fetch(`${registry.origin}/apps/fixture.json`)).text();
      expect(await database.selectFrom("plugins").select("source").execute()).toEqual([
        {
          source: {
            origin: "catalog",
            id: "fixture",
            installed: { version: 1, digest: createHash("sha256").update(document).digest("hex") },
          },
        },
      ]);
    }
    if (kind === "url") {
      // A reused key with a different source is another command: refused, and the label is kept.
      const relabel = { ...command, source: { kind: "catalog" as const, catalogId: "fixture" } };
      await expect(freshOwnerApi().command(relabel, context)).rejects.toMatchObject({
        code: "conflict",
        message: "The idempotency key was already used for a different command",
      });
      const [installed] = await service.list({}, owner);
      const version = { pluginId: installed!.id, version: installed!.activeVersion! };
      expect(
        (await records.versionAuthors(personal.userId, [version])).get(
          `${version.pluginId}\u0000${version.version}`,
        ),
      ).toBe("agent");
    }
    if (kind === "files") {
      const plugin = (await service.list({}, owner))[0]!.id;
      const update = {
        kind: "files" as const,
        files: pluginFixtureFiles(2),
        key: randomUUID(),
        publication: await nextVersion(plugin),
      };
      const deployed = await service.install(update, owner);
      expect(await service.install(update, owner)).toEqual(deployed);
      expect(await service.versions({ plugin }, owner)).toHaveLength(2);
    }
  },
  60_000, // 16 s on GitHub's machines when all is well
);

testInstalled(
  "owner reads the installed plugin, its accounts and its schedule history",
  ["Owner fixture"],
  ownerReads,
);
async function ownerReads(fixture: Installed) {
  const detail = await api.detail(personal.userId, fixture.plugin);
  expect(
    (await service.list({}, owner)).find((plugin) => plugin.id === fixture.plugin)?.page,
  ).toEqual({ kind: "plugin", pluginId: fixture.plugin });
  expect(detail.skills).toEqual([{ name: "demo", description: "Fixture skill" }]);
  expect(detail.schedules).toMatchObject([{ name: "reviewed" }, { name: "tick" }]);
  expect(detail.workflows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "hold" }),
      expect.objectContaining({ name: "quick" }),
    ]),
  );
  expect(detail.versions).toMatchObject([{ id: fixture.version, active: true }]);
  expect(detail.requirements[0]?.links).toMatchObject([
    { current: true, account: { id: fixture.account } },
  ]);
  // Connected accounts is one read: the provider's name and the plugins each account serves.
  const saved = await api.reads()["plugins.accounts.list"]({}, context);
  expect(saved.ok && saved.data.accounts.find(({ id }) => id === fixture.account)).toMatchObject({
    providerName: detail.requirements[0]!.providerName,
    links: [{ pluginId: fixture.plugin, pluginName: detail.plugin.name }],
  });
  await api.command(
    {
      type: "plugins.schedule.configure",
      pluginId: fixture.plugin,
      schedule: "reviewed",
      enabled: true,
      idempotencyKey: randomUUID(),
    },
    context,
  );
  // A firing an earlier release left waiting on the engine's own saved approval. Calls are reviewed
  // by the Home now, before the engine, so nothing saves one any more.
  const legacyFiring = async () => {
    const approval = ApprovalRequestId.make(`apr_${randomUUID()}`);
    const { rows } = await sql<{ owner: string; deployment: string }>`
      select schedule.owner, version.sandbox->>'deploymentId' as deployment
      from plugin_engine.plugin_engine_schedules schedule
      join plugins plugin on plugin.id = schedule.app
      join plugin_versions version
        on version.plugin_id = plugin.id and version.version = plugin.active_version
      where schedule.app = ${fixture.plugin} and schedule.name = 'reviewed'`.execute(database);
    const { owner: engineOwner, deployment } = rows[0]!;
    const input = { source: "reviewed" };
    const encrypted = await Effect.runPromise(
      Effect.flatMap(
        aesGcmCredentials(
          Redacted.make(
            Buffer.from(
              hkdfSync("sha256", credentialKey, "", "opensteer/plugin-engine/credentials/v1", 32),
            ).toString("hex"),
          ),
          globalThis.crypto,
        ),
        (credentials) =>
          credentials.encrypt(
            approval,
            Redacted.make({
              invocation: {
                app: fixture.plugin,
                owner: engineOwner,
                deployment,
                tool: "reviewed",
                kind: "mutation",
                input,
                accounts: { app: {} },
              },
              originalInput: input,
            }),
          ),
      ),
    );
    await sql`insert into plugin_engine.plugin_engine_tool_approvals
        (id, owner, status, revision, encrypted, expires_at)
      values (${approval}, ${engineOwner}, 'pending', ${randomUUID()},
        ${Buffer.from(encrypted)}, now() + interval '1 day')`.execute(database);
    const id = `run_${randomUUID()}`;
    await sql`with configured as (
      update plugin_engine.plugin_engine_schedules set active_run = ${id}, revision = ${id}
      where app = ${fixture.plugin} and name = 'reviewed' returning *
    )
    insert into plugin_engine.plugin_engine_scheduled_runs
      (id, schedule_id, app, installation, owner, name, status, scheduled_at, started_at,
        request_id, expires_at, runner, revision)
    select ${id}, id, app, installation, owner, name, 'awaiting-approval', now(), now(),
      ${approval}, now() + interval '1 day', 'legacy-fixture', ${id}
    from configured`.execute(database);
    return id;
  };
  const first = await legacyFiring();
  const approvalPage = await api
    .reads()
    ["plugins.schedule.runs"]({ pluginId: fixture.plugin }, context);
  if (!approvalPage.ok) throw new Error("Schedule read failed");
  const approved = approvalPage.data.pending?.find((run) => run.status === "awaiting-approval");
  if (!approved) throw new Error("The pending scheduled run was missing");
  expect(approved.id).toBe(first);
  expect(approved.approval).toEqual({ tool: "reviewed", arguments: { source: "reviewed" } });
  // A waiting scheduled run is answered as the Request it opened (`request.respond`), the one
  // answer path, as supervised-plugin-writes' "asks through a Request and resumes the same
  // Supervised firing" shows; the plugin's page only shows that it waits. This legacy fixture's
  // run has no Request, so it is never answered and never runs.
  // History that outgrows one IPC message still reads: the newest page, each row bounded.
  const prefix = randomUUID();
  await sql`INSERT INTO plugin_engine.plugin_engine_scheduled_runs
      (id, schedule_id, app, installation, owner, name, status, scheduled_at, started_at,
       finished_at, request_id, expires_at, failure, runner, revision, answer)
    SELECT ${prefix} || '-' || n, schedule_id, app, installation, owner, name, 'failed',
      scheduled_at - n * interval '1 minute', started_at - n * interval '1 minute', finished_at,
      null, null, repeat('x', 40000), runner, revision, null
    FROM plugin_engine.plugin_engine_scheduled_runs, generate_series(1, 60) n
    WHERE id = ${first}`.execute(database);
  const history = await api.reads()["plugins.schedule.runs"]({ pluginId: fixture.plugin }, context);
  if (!history.ok) throw new Error("A long schedule history did not read");
  expect(history.data.runs).toHaveLength(50);
  expect(history.data.runs.map(({ id }) => id)).toContain(first);
  expect(Math.max(...history.data.runs.map((run) => run.failure?.length ?? 0))).toBe(1000);
  expect(history.data.pending?.map(({ id }) => id)).toEqual([first]);
  const pending = approved;
  await sql`UPDATE plugin_engine.plugin_engine_scheduled_runs
    SET started_at = started_at - interval '1 day' WHERE id = ${pending.id}`.execute(database);
  const accountLink = {
    plugin: fixture.plugin,
    requirement: "service",
    scope: "user" as const,
    account: fixture.account,
  };
  const consent = await service.reviewAccountLink(
    {
      plugin: accountLink.plugin,
      requirement: accountLink.requirement,
      scope: accountLink.scope,
    },
    owner,
  );
  await service.unlinkAccount(accountLink, owner);
  expect((await api.detail(personal.userId, fixture.plugin)).schedules).toEqual([]);
  const buried = await api.reads()["plugins.schedule.runs"]({ pluginId: fixture.plugin }, context);
  if (!buried.ok) throw new Error("Schedule runs became unavailable with no declarations");
  expect(buried.data.runs).toHaveLength(50);
  expect(buried.data.runs.map(({ id }) => id)).not.toContain(pending.id);
  expect(buried.data.pending).toMatchObject([
    {
      id: pending.id,
      approval: { tool: "reviewed", arguments: { source: "reviewed" } },
    },
  ]);
  await service.linkAccount({ ...accountLink, consent }, owner);
  // An agent pages the whole history on start time, which never changes.
  const agentRuns: string[] = [];
  let scheduleCursor: string | undefined;
  do {
    const page = z
      .object({ runs: z.array(z.object({ id: z.string() })), next: z.string().optional() })
      .passthrough()
      .parse(
        await service.resourcesRead(
          {
            pluginId: fixture.plugin,
            resource: "schedules",
            outputs: false,
            ...(scheduleCursor ? { cursor: scheduleCursor } : {}),
          },
          owner,
        ),
      );
    expect(page.runs.length).toBeLessThanOrEqual(20);
    expect("definitions" in page).toBe(scheduleCursor === undefined);
    agentRuns.push(...page.runs.map(({ id }) => id));
    scheduleCursor = page.next;
  } while (scheduleCursor);
  const stored = await sql<{
    count: number;
  }>`SELECT count(*)::int AS count FROM plugin_engine.plugin_engine_scheduled_runs WHERE app = ${fixture.plugin}`.execute(
    database,
  );
  expect(new Set(agentRuns).size).toBe(agentRuns.length);
  expect(agentRuns).toHaveLength(stored.rows[0]!.count);
  const discovered = await service.search({ query: "ticks" }, owner);
  const ticksPath = discovered.items.find((item) => item.path.endsWith(".ticks"))?.path;
  expect(ticksPath, "The query did not appear in the engine's catalog").toBeDefined();
  expect(
    (await service.call({ calls: { path: ticksPath!, input: {} } }, owner)).result,
  ).toMatchObject({
    status: "completed",
    // The unanswered legacy run never called the reviewed tool, so it holds no account.
    execution: { value: { ok: true, value: [] } },
  });
  await api.command(
    {
      type: "plugins.schedule.configure",
      pluginId: fixture.plugin,
      schedule: "reviewed",
      enabled: false,
      idempotencyKey: randomUUID(),
    },
    context,
  );
}

testInstalled(
  "starting and stopping workflows notifies every owner subscriber",
  ["Owner fixture", 1, false],
  workflowNotices,
);
async function workflowNotices(fixture: Installed) {
  const notices: string[][] = [[], []];
  const subscribers = notices.map((seen) => () => {
    seen.push("changed");
  });
  for (const subscriber of subscribers) states.on("ownerChanged", subscriber);
  try {
    const completed = onBackground(
      () => api.reads()["plugins.workflow.runs"]({ pluginId: fixture.plugin }, context),
      (page) =>
        page.ok &&
        page.data.runs.some((run) => run.workflow === "quick" && run.status === "complete"),
    );
    await api.command(
      {
        type: "plugins.workflow.start",
        pluginId: fixture.plugin,
        workflow: "quick",
        input: {},
        idempotencyKey: randomUUID(),
      },
      context,
    );
    await completed;
    const workflow = await api.command(
      {
        type: "plugins.workflow.start",
        pluginId: fixture.plugin,
        workflow: "hold",
        input: {},
        idempotencyKey: randomUUID(),
      },
      context,
    );
    if (workflow.type !== "plugins.workflow.start") throw new Error("No workflow");
    const workflowRuns = await api
      .reads()
      ["plugins.workflow.runs"]({ pluginId: fixture.plugin }, context);
    expect(workflowRuns).toMatchObject({
      ok: true,
      data: {
        runs: expect.arrayContaining([
          expect.objectContaining({ id: workflow.runId, workflow: "hold" }),
        ]),
      },
    });
    await api.command(
      {
        type: "plugins.workflow.stop",
        pluginId: fixture.plugin,
        runId: workflow.runId,
        idempotencyKey: randomUUID(),
      },
      context,
    );
    expect(notices).toEqual([
      ["changed", "changed", "changed"],
      ["changed", "changed", "changed"],
    ]);
  } finally {
    for (const subscriber of subscribers) states.off("ownerChanged", subscriber);
  }
}

testInstalled(
  "version activation and access changes reload the plugin page",
  ["Owner fixture"],
  versionsAndAccess,
);
async function versionsAndAccess(fixture: Installed) {
  const invalidSkills = await service.install(
    {
      kind: "files",
      files: files().map((file) =>
        file.path === "skills/demo/SKILL.md"
          ? { ...file, content: "Missing skill frontmatter" }
          : file,
      ),
      publication: await nextVersion(fixture.plugin),
    },
    owner,
  );
  expect(invalidSkills).toMatchObject({ status: "build-error", error: { code: "invalid-skills" } });
  expect((await api.detail(personal.userId, fixture.plugin)).plugin.version).toBe(1);
  const second = await service.install(
    { kind: "files", files: files(2), publication: await nextVersion(fixture.plugin) },
    owner,
  );
  expect(second.status, JSON.stringify(second)).toBe("installed");
  // An engine-backed activation names the plugin, and reloads its page, as every backing does.
  const activated: unknown[] = [];
  const recordActivation = (change: unknown) => activated.push(change);
  states.on("ownerChanged", recordActivation);
  try {
    await api.command(
      {
        type: "plugins.version.activate",
        pluginId: fixture.plugin,
        version: 1,
        idempotencyKey: randomUUID(),
      },
      context,
    );
  } finally {
    states.off("ownerChanged", recordActivation);
  }
  expect(activated).toEqual([{ pluginIds: [fixture.plugin], viewPluginIds: [fixture.plugin] }]);
  // Off takes the open page away at once: the notice reloads it, and the page reads as Off.
  const turned: unknown[] = [];
  const recordAccess = (change: unknown) => turned.push(change);
  states.on("ownerChanged", recordAccess);
  try {
    for (const rule of ["refuse", "allow"] as const) {
      await choosePlugin(database, api, personal.userId, fixture.plugin, rule);
      // An Off plugin is not served as a live page and reports state "off";
      // back on, its page is open again.
      expect(await catalogue.page(personal.userId, fixture.plugin)).toEqual(
        rule === "refuse" ? null : expect.objectContaining({ name: "Owner fixture" }),
      );
      expect(await catalogue.pageState(personal.userId, fixture.plugin)).toEqual({
        name: "Owner fixture",
        state: rule === "refuse" ? "off" : "open",
      });
    }
  } finally {
    states.off("ownerChanged", recordAccess);
  }
  expect(turned).toEqual([
    { pluginIds: [fixture.plugin], viewPluginIds: [fixture.plugin] },
    { pluginIds: [fixture.plugin], viewPluginIds: [fixture.plugin] },
  ]);
  expect((await api.detail(personal.userId, fixture.plugin)).plugin.version).toBe(1);
}

testInstalled(
  "the owner manages linked accounts, catalog icons and removal",
  ["Owner fixture"],
  accountsIconsAndRemoval,
);
async function accountsIconsAndRemoval(fixture: Installed) {
  await api.command(
    {
      type: "plugins.account.unlink",
      ...fixture.target,
      accountId: fixture.account,
      idempotencyKey: randomUUID(),
    },
    context,
  );
  expect((await api.detail(personal.userId, fixture.plugin)).requirements).toMatchObject([
    { readiness: "required-but-missing" },
  ]);
  const review = await api.review(fixture.target, personal.userId);
  await api.command(
    {
      type: "plugins.account.link",
      ...fixture.target,
      accountId: fixture.account,
      consent: review.consent,
      idempotencyKey: randomUUID(),
    },
    context,
  );
  const catalog = await api.command(
    {
      type: "plugins.install",
      source: { kind: "catalog", catalogId: "fixture" },
      idempotencyKey: randomUUID(),
    },
    context,
  );
  expect(catalog).toMatchObject({ result: { status: "installed" } });
  // Icons travel by ref: the Host reads the plugin's declared icon and the catalog's own.
  const installedList = await api.reads()["plugins.installed.list"]({}, context);
  const installedRef =
    installedList.ok &&
    installedList.data.plugins?.find(({ id }) => id === fixture.plugin)?.iconRef;
  const listing = await api.reads()["plugins.catalog.list"]({}, context);
  const catalogRef = listing.ok && listing.data.items.find(({ id }) => id === "fixture")?.iconRef;
  if (!installedRef || !catalogRef) throw new Error("A view did not name its icon");
  const icons = await api
    .reads()
    ["plugins.icons.get"]({ refs: [installedRef, catalogRef] }, context);
  // Each is served as the Host draws it: a small WebP, never the declared SVG itself.
  expect(icons.ok && icons.data.icons.map(({ ref }) => ref)).toEqual([installedRef, catalogRef]);
  for (const { image } of icons.ok ? icons.data.icons : [])
    expect(image).toMatch(/^data:image\/webp;base64,/u);
  expect(registry.requests.filter((path) => path.endsWith("/icons/fixture.svg"))).toHaveLength(1);
  await api.command(
    {
      type: "plugins.account.unlink",
      ...fixture.target,
      accountId: fixture.account,
      idempotencyKey: randomUUID(),
    },
    context,
  );
  for (const webhook of (await api.detail(personal.userId, fixture.plugin)).webhooks) {
    await api.command(
      {
        type: "plugins.webhook.remove",
        pluginId: fixture.plugin,
        webhookId: webhook.id,
        idempotencyKey: randomUUID(),
      },
      context,
    );
    const setup = await api
      .reads()
      ["plugins.webhook.setup.get"]({ pluginId: fixture.plugin, webhookId: webhook.id }, context);
    if (setup.ok && setup.data.step === "remove")
      await api.command(
        {
          type: "plugins.webhook.removal.confirm",
          pluginId: fixture.plugin,
          webhookId: webhook.id,
          idempotencyKey: randomUUID(),
        },
        context,
      );
  }
  await api.command(
    { type: "plugins.remove", pluginId: fixture.plugin, idempotencyKey: randomUUID() },
    context,
  );
  await api.command(
    { type: "plugins.account.remove", accountId: fixture.account, idempotencyKey: randomUUID() },
    context,
  );
}

test("a page uses its isolated gateway authority, calls tools as owner and never reaches a Host route", async (testContext) => {
  const fixture = await install("Page fixture");
  const app = Fastify();
  const gateway = new PluginPageGateway({
    pages,
    identity: { isSessionCurrent: async () => true },
    signingKey: new Uint8Array(32).fill(8),
    canonicalOrigin: "http://localhost:8799",
    deploymentId: createId("deployment"),
    realOrigins: true,
  });
  gateway.installHttp(app);
  api.gateway(gateway);
  // No computer carries a server's page to this Home, so no tunnel socket is ever accepted.
  registerPluginPageRoutes(app, { accept: () => {} }, pages);
  app.get("/v1/owner-secret", async () => "Host secret");
  await app.ready();
  testContext.onTestFinished(() => app.close());
  const viewing = await api
    .reads()
    ["plugins.page.view"]({ pluginId: fixture.plugin, theme: "light" }, context);
  if (!viewing.ok || !viewing.data.entryUrl) throw new Error("No app origin");
  const entry = new URL(viewing.data.entryUrl);
  const refused = await app.inject({ url: "/v1/owner-secret", headers: { host: entry.host } });
  expect(refused.statusCode).toBe(403);
  expect(refused.body).not.toContain("Host secret");
  const document = await app.inject({
    url: entry.pathname + entry.search,
    headers: { host: entry.host },
  });
  expect(document.statusCode).toBe(200);
  expect(document.body).toContain("Plugin fixture");
  expect(document.headers["cache-control"]).toContain("private");
  const cookie = String(document.headers["set-cookie"]).split(";")[0]!;
  const hostRoute = await app.inject({
    url: "/v1/owner-secret",
    headers: { host: entry.host, cookie },
  });
  expect(hostRoute.body).not.toContain("Host secret");
  const call = await app.inject({
    method: "POST",
    url: mutatePath,
    headers: { host: entry.host, cookie, origin: entry.origin },
    payload: { version: fixture.version, name: "tick", input: { source: "page" } },
  });
  expect(call.statusCode, call.body).toBe(200);
  expect(call.json()).toMatchObject({ account: fixture.account });
  const review = await app.inject({
    method: "POST",
    url: mutatePath,
    headers: { host: entry.host, cookie, origin: entry.origin },
    payload: { version: fixture.version, name: "reviewed", input: { source: "must-not-run" } },
  });
  expect(review.statusCode).toBe(422);
  expect(review.json()).toEqual({ _tag: "UiFailed", reason: "operation_failed" });
  const result = await app.inject({
    method: "POST",
    url: queryPath,
    headers: { host: entry.host, cookie, origin: entry.origin },
    payload: { version: fixture.version, name: "ticks", input: {} },
  });
  expect(result.json()).toEqual([{ account: fixture.account, source: "page" }]);
  // Off closes the page by the same check that issues it: no new view, and the open one ends.
  await savePluginRule(database, personal.userId, fixture.plugin, "refuse");
  await expect(
    api.reads()["plugins.page.view"]({ pluginId: fixture.plugin, theme: "light" }, context),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(
    (await app.inject({ url: "/", headers: { host: entry.host, cookie } })).statusCode,
  ).not.toBe(200);
  await savePluginRule(database, personal.userId, fixture.plugin, "allow");
  for (const path of [subscribePath, versionPath]) {
    const streamed = await service.page(
      {
        plugin: fixture.plugin,
        request: {
          url: entry.origin + path,
          method: path === versionPath ? "GET" : "POST",
          headers: { "content-type": "application/json" },
          body:
            path === versionPath
              ? ""
              : Buffer.from(
                  JSON.stringify({ version: fixture.version, name: "ticks", input: {} }),
                ).toString("base64"),
        },
      },
      owner,
    );
    expect(streamed.stream, "Page did not open its stream").toBeDefined();
    const reader = service.readStream(streamed.stream!)[Symbol.asyncIterator]();
    try {
      const frame = await deadline(reader.next(), "Page stream never produced its initial value");
      const text = Buffer.from(frame.value!).toString("utf8");
      if (path === versionPath) expect(text).toContain(`"version":"${fixture.version}"`);
      else
        expect(JSON.parse(text.slice("data: ".length).trim())).toEqual({
          type: "snapshot",
          value: [{ account: fixture.account, source: "page" }],
        });
    } finally {
      await reader.return?.();
    }
  }
  const assetPath = document.body.match(/src="([^"]+)"/u)?.[1];
  expect(assetPath).toContain(`${assetsPath}${fixture.version}/`);
  const asset = await app.inject({
    url: assetPath!,
    headers: { host: entry.host, cookie },
  });
  expect(asset.statusCode).toBe(200);
  expect(asset.body).toContain("dataset.loaded");
  const capability = await app.inject({ url: viewing.data.path });
  expect(capability.statusCode, capability.body).toBe(200);
  expect(capability.headers["content-security-policy"]).toContain(
    "sandbox allow-scripts allow-popups",
  );
  expect(capability.headers["content-security-policy"]).not.toContain("allow-same-origin");
  const foreign = await app.inject({
    method: "POST",
    url: mutatePath,
    headers: {
      host: entry.host,
      cookie,
      origin: "https://other.invalid",
      "sec-fetch-site": "same-site",
    },
    payload: {},
  });
  expect(foreign.statusCode).toBe(403);
  await choosePlugin(database, api, personal.userId, fixture.plugin, "refuse");
  expect((await app.inject({ url: "/", headers: { host: entry.host, cookie } })).statusCode).toBe(
    403,
  );
});

testInstalled(
  "webhook setup preserves signatures and bytes, hides unknown targets, and wakes an idle engine",
  ["Webhook fixture"],
  webhookSetup,
);
async function webhookSetup(fixture: Installed, testContext: TestContext) {
  const detail = await vi.waitFor(
    async () => {
      const value = await api.detail(personal.userId, fixture.plugin);
      expect(value.webhooks[0]?.status, "Webhook setup never appeared").toBe("setup-required");
      return value;
    },
    { timeout: 10_000 },
  );
  const webhook = detail.webhooks[0]!;
  await sql`INSERT INTO plugin_engine.plugin_engine_webhooks
      (id, app, owner, actor, subscription_key, deployment, name, source_account, callback_url,
        accounts, status, failure, created_at, encrypted, revision, lease_until)
    SELECT 'whk_!history_' || lpad(n::text, 3, '0'), app, owner, actor, subscription_key,
      deployment, name, source_account, callback_url, accounts, 'stopped', null,
      created_at - n * interval '1 second', encrypted, revision, lease_until
    FROM plugin_engine.plugin_engine_webhooks, generate_series(1, 55) n
    WHERE id = ${webhook.id}`.execute(database);
  const subscriptions = z
    .array(z.object({ id: z.string() }))
    .parse(
      await service.resourcesRead(
        { pluginId: fixture.plugin, resource: "webhooks", outputs: false },
        owner,
      ),
    );
  expect(subscriptions.map(({ id }) => id)).toEqual([
    webhook.id,
    ...Array.from({ length: 50 }, (_, i) => `whk_!history_${String(i + 1).padStart(3, "0")}`),
  ]);
  expect((await api.detail(personal.userId, fixture.plugin)).webhooks[0]?.id).toBe(webhook.id);
  const setup = await api
    .reads()
    ["plugins.webhook.setup.get"]({ pluginId: fixture.plugin, webhookId: webhook.id }, context);
  expect(setup).toMatchObject({
    ok: true,
    data: { step: "configure", signingSecret: expect.any(String) },
  });
  if (!setup.ok || !setup.data.revision || !setup.data.signingSecret)
    throw new Error("Setup lost its signing secret");
  expect(setup.data.signingSecret).not.toBe("<redacted>");
  expect(new URL(setup.data.callbackUrl).pathname).toBe(
    `/hooks/v1/plugins/${fixture.plugin}/${webhook.id}`,
  );
  await api.command(
    {
      type: "plugins.webhook.setup.complete",
      pluginId: fixture.plugin,
      webhookId: webhook.id,
      revision: setup.data.revision,
      state: {},
      idempotencyKey: randomUUID(),
    },
    context,
  );
  const app = Fastify();
  registerPluginWebhookRoutes(app, {
    service,
    origin: () => service.webhookOrigin(),
    admit: async () => true,
  });
  await app.ready();
  testContext.onTestFinished(() => app.close());
  // Other fixture sources can be pending setup; none have near-due work.
  await vi.waitFor(
    async () => expect(await service.stopIfIdle(), "Engine did not become idle").toBe(true),
    { timeout: 10_000 },
  );
  expect(service.state().status).toBe("idle");
  // The person's list and an agent's inventory are the Home's own rows: reading them leaves the
  // engine idle.
  const idleList = await api.reads()["plugins.installed.list"]({}, context);
  if (!idleList.ok) throw new Error(idleList.error.message);
  expect(idleList.data.engine).toMatchObject({ status: "idle" });
  expect(idleList.data.plugins?.map(({ id }) => id)).toContain(fixture.plugin);
  expect((await api.agentInventory(personal.userId, () => true)).map(({ id }) => id)).toContain(
    fixture.plugin,
  );
  // So are their icons.
  const ref = idleList.data.plugins?.find(({ id }) => id === fixture.plugin)?.iconRef;
  if (!ref) throw new Error("The plugin's row did not name its icon");
  const icons = await api.reads()["plugins.icons.get"]({ refs: [ref] }, context);
  expect(icons.ok && icons.data.icons).toEqual([
    { ref, image: expect.stringMatching(/^data:image\/webp;base64,/u) },
  ]);
  expect(service.state().status).toBe("idle");
  const { createHmac } = await import("node:crypto");
  const body = '{ "event": "created",\n "value": 7 }\n';
  const signature = createHmac("sha256", setup.data.signingSecret).update(body).digest("hex");
  const callback = new URL(setup.data.callbackUrl).pathname;
  const response = await app.inject({
    method: "POST",
    url: callback,
    headers: { "content-type": "application/json", "x-signature": signature },
    payload: body,
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toEqual({ body, account: fixture.account });
  expect(service.state().status).toBe("ready");
  const occurrence = await sql<{
    name: string;
    account: string;
  }>`SELECT name, account FROM plugin_engine.plugin_engine_events WHERE app = ${fixture.plugin} AND name = 'received'`.execute(
    database,
  );
  expect(occurrence.rows).toEqual([{ name: "received", account: fixture.account }]);
  const invalid = await app.inject({
    method: "POST",
    url: callback,
    headers: { "content-type": "application/json", "x-signature": signature },
    payload: body.trim(),
  });
  expect(invalid.statusCode).toBe(401);
  const unknown = await app.inject({
    method: "POST",
    url: `/hooks/v1/plugins/app_${randomUUID()}/whk_${randomUUID()}`,
    payload: "{}",
  });
  const missing = await app.inject({
    method: "POST",
    url: `/hooks/v1/plugins/${fixture.plugin}/whk_${randomUUID()}`,
    payload: "{}",
  });
  expect([unknown.statusCode, unknown.body]).toEqual([missing.statusCode, missing.body]);
  expect(unknown.statusCode).toBe(404);
  expect(
    (
      await app.inject({
        method: "POST",
        url: callback,
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.alloc(1024 * 1024 + 1),
      })
    ).statusCode,
  ).toBe(413);
  await choosePlugin(database, api, personal.userId, fixture.plugin, "refuse");
  expect(
    (
      await app.inject({
        method: "POST",
        url: callback,
        headers: { "x-signature": signature },
        payload: body,
      })
    ).statusCode,
  ).not.toBe(200);
  const afterOff = await sql<{
    total: string;
  }>`SELECT count(*) as total FROM plugin_engine.plugin_engine_events WHERE app = ${fixture.plugin}`.execute(
    database,
  );
  expect(Number(afterOff.rows[0]?.total)).toBe(1);
  await choosePlugin(database, api, personal.userId, fixture.plugin, "allow");
  await service.install(
    { kind: "files", files: files(2, true), publication: await nextVersion(fixture.plugin) },
    owner,
  );
  expect((await api.detail(personal.userId, fixture.plugin)).backgroundUnavailable).toContain(
    "allow its account again",
  );
  expect(
    (
      await app.inject({
        method: "POST",
        url: callback,
        headers: { "x-signature": signature },
        payload: body,
      })
    ).statusCode,
  ).not.toBe(200);
  publicOrigin = undefined;
  expect((await api.detail(personal.userId, fixture.plugin)).webhookUnavailable).toContain(
    "cannot be received",
  );
  publicOrigin = "https://fixture.invalid";
}

testInstalled(
  "active plugin skills are pinned by digest without waking the engine and fetched by the Runner",
  ["Skills fixture", 1, false],
  pinnedSkills,
);
async function pinnedSkills(fixture: Installed, testContext: TestContext) {
  await vi.waitFor(async () => expect(await service.stopIfIdle()).toBe(true), { timeout: 10_000 });
  const generation = service.state().generation;
  const versions = (
    await service.skillCache.versions(await records.settings(personal.userId))
  ).filter((entry) => entry.pluginId === fixture.plugin);
  expect(versions).toHaveLength(1);
  const store = new OpensteerStore(database);
  const port = createPersonalRunFixturePort(store);
  const task = await port.createTask({ ownerId: personal.userId, suffix: randomUUID() });
  const started = await port.startTask(task.threadId, "Use the plugin skill");
  const scope = await store.runCapabilityScope(started.run.id);
  if (!scope) throw new Error("Run has no active grant");
  const tokens = new SignedTokenService(generateKeyPairSync("ed25519"), {
    deploymentId: personal.deploymentId,
    hostInstanceId: personal.hostInstanceId,
  });
  const bootId = `rbt_${randomUUID()}`;
  const connectionId = RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`);
  const identity = { runnerId: scope.runnerId, bootId, connectionId };
  const packages = new ServerSources({
    snapshotDirectory: join(directory, "plugins/data/packages"),
    runner: { tokens },
    canFetchSnapshot: async () => false,
    sync: {
      isCurrent: (runner) =>
        runner.runnerId === identity.runnerId &&
        runner.bootId === identity.bootId &&
        runner.connectionId === identity.connectionId,
      versions: async () => versions,
    },
  });
  const syncCredential = packages.issueRunnerSyncToken(identity);
  const app = Fastify();
  app.get<{ Params: { digest: string } }>(hostInternalRoutePaths.plugins, async (request) =>
    packages.syncSnapshot(
      request.headers.authorization?.slice("Bearer ".length) ?? "",
      request.params.digest,
    ),
  );
  await app.listen({ host: "127.0.0.1", port: 0 });
  testContext.onTestFinished(() => app.close());
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("No package server");
  const stateDirectory = join(directory, "runner");
  const syncManager = new PluginSyncManager({
    hostTransport: createHostTransport({
      hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
      mode: "development",
    }),
    stateDirectory,
    requestSync: () => undefined,
  });
  testContext.onTestFinished(() => syncManager.close());
  syncManager.apply(
    HostPluginsSyncSchema.parse({
      type: "host.plugins.sync",
      manifestId: randomUUID(),
      chunkIndex: 0,
      chunkCount: 1,
      runnerId: scope.runnerId,
      bootId,
      connectionId,
      connectionLeaseId: `rls_${randomUUID()}`,
      connectionGeneration: 1,
      token: syncCredential.token,
      tokenExpiresAt: syncCredential.tokenExpiresAt,
      versions,
    }),
  );
  const plan = RunPluginsPlanSchema.parse({ versions });
  const cached = await vi.waitFor(async () => {
    const resolved = await resolveCachedRunPlugins({ plan, stateDirectory });
    expect(resolved.missing).toEqual([]);
    return resolved;
  });
  expect(cached.skills).toMatchObject([
    { fullName: "skills-fixture:demo", plugin: "skills-fixture", localName: "demo" },
  ]);
  expect(await readFile(join(cached.skills[0]!.path, "SKILL.md"), "utf8")).toContain(
    "Fixture instructions.",
  );
  expect(service.state()).toMatchObject({ status: "idle", generation });
  const indexPath = join(directory, "plugins", "active", fixture.plugin + ".json");
  const previous = await readFile(indexPath, "utf8");
  const source = await service.export({ plugin: fixture.plugin }, owner);
  await service.install(
    {
      kind: "files",
      publication: await nextVersion(fixture.plugin),
      files: source.map((file) =>
        file.path === "skills/demo/SKILL.md" && "content" in file
          ? { ...file, content: file.content.replace("Fixture instructions.", "New instructions.") }
          : file,
      ),
    },
    owner,
  );
  const active = await readFile(indexPath, "utf8");
  await writeFile(indexPath, previous);
  expect(
    (await service.skillCache.versions(await records.settings(personal.userId))).some(
      (entry) => entry.pluginId === fixture.plugin,
    ),
    "A stale cache must not supply an earlier version's skills",
  ).toBe(false);
  await writeFile(indexPath, active);
  expect(await service.skills({ app: "skills-fixture", name: "demo" }, owner)).toMatchObject({
    content: expect.stringContaining("New instructions."),
  });
  await choosePlugin(database, api, personal.userId, fixture.plugin, "refuse");
  expect(
    (await service.skillCache.versions(await records.settings(personal.userId))).some(
      (entry) => entry.pluginId === fixture.plugin,
    ),
  ).toBe(false);
}

testInstalled(
  "a saved schedule wakes a stopped engine and an Off plugin cannot do background work",
  ["Wake fixture", 1, false],
  savedSchedule,
);
async function savedSchedule(fixture: Installed) {
  await api.command(
    {
      type: "plugins.schedule.configure",
      pluginId: fixture.plugin,
      schedule: "tick",
      enabled: true,
      idempotencyKey: randomUUID(),
    },
    context,
  );
  await sql`UPDATE plugin_engine.plugin_engine_schedules SET next_at = (now() AT TIME ZONE 'UTC') + interval '3 minutes' WHERE app = ${fixture.plugin} AND name = 'tick'`.execute(
    database,
  );
  await vi.waitFor(
    async () => {
      const demand = await engineDemand(url);
      expect(demand.busy, "Schedule still has a claimed run").toBe(false);
      expect(demand.dueInMs, "Unrelated webhook-source work has not settled").toBeGreaterThan(
        120_000,
      );
    },
    { timeout: 10_000 },
  );
  // Only the supervisor clock advances; the child and database still use real time.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    expect(await service.stopIfIdle()).toBe(true);
    expect(service.state().status).toBe("idle");
    await due(fixture.plugin, "tick");
    const started = once(states, "starting");
    await vi.advanceTimersByTimeAsync(180_000);
    vi.useRealTimers();
    await deadline(started, "Saved schedule never woke the supervisor");
  } finally {
    vi.useRealTimers();
  }
  await runs(fixture.plugin, "succeeded");
  await choosePlugin(database, api, personal.userId, fixture.plugin, "refuse");
  const schedules = await service.manage(
    { operation: "schedules.list", input: { app: fixture.plugin } },
    owner,
  );
  expect(schedules).toContainEqual(expect.objectContaining({ name: "tick", enabled: true }));
  expect(schedules).not.toContainEqual(
    expect.objectContaining({ accountRequired: expect.any(String) }),
  );
  await due(fixture.plugin, "tick");
  await lookForDueWork(service);
  await vi.waitFor(
    async () => {
      const result = await sql<{
        advanced: boolean;
      }>`SELECT next_at > (now() AT TIME ZONE 'UTC') AS advanced
        FROM plugin_engine.plugin_engine_schedules WHERE app = ${fixture.plugin} AND name = 'tick'`.execute(
        database,
      );
      expect(result.rows[0]?.advanced, "Scheduler did not skip the due occurrence").toBe(true);
    },
    { timeout: 10_000 },
  );
  const history = await api.reads()["plugins.schedule.runs"]({ pluginId: fixture.plugin }, context);
  expect(history.ok && history.data.runs.map(({ status }) => status)).toEqual(["succeeded"]);
  expect((await api.detail(personal.userId, fixture.plugin)).backgroundUnavailable).toContain(
    "off",
  );
  await expect(
    api.command(
      {
        type: "plugins.workflow.start",
        pluginId: fixture.plugin,
        workflow: "quick",
        input: {},
        idempotencyKey: randomUUID(),
      },
      context,
    ),
  ).rejects.toThrow();
  await choosePlugin(database, api, personal.userId, fixture.plugin, "allow");
  const ticks = await service.page(
    {
      plugin: fixture.plugin,
      request: {
        url: "http://page.invalid" + queryPath,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: Buffer.from(
          JSON.stringify({ version: fixture.version, name: "ticks", input: {} }),
        ).toString("base64"),
      },
    },
    owner,
  );
  const chunks = [];
  if (ticks.stream)
    for await (const chunk of service.readStream(ticks.stream)) chunks.push(Buffer.from(chunk));
  expect(JSON.parse(Buffer.concat(chunks).toString())).toEqual([
    { account: fixture.account, source: "schedule" },
  ]);
  await api.command(
    {
      type: "plugins.schedule.configure",
      pluginId: fixture.plugin,
      schedule: "tick",
      enabled: false,
      idempotencyKey: randomUUID(),
    },
    context,
  );
}

test("workflow history pages once on creation order, shows long-lived runs first, and needs no current declarations", async () => {
  const fixture = await install("Workflow history", 1, false);
  const started = await api.command(
    {
      type: "plugins.workflow.start",
      pluginId: fixture.plugin,
      workflow: "hold",
      input: {},
      idempotencyKey: mutationIdempotencyKey("plugins.workflow.start"),
    },
    context,
  );
  if (started.type !== "plugins.workflow.start") throw new Error("No workflow");
  const historical = await api.command(
    {
      type: "plugins.workflow.start",
      pluginId: fixture.plugin,
      workflow: "quick",
      input: {},
      idempotencyKey: randomUUID(),
    },
    context,
  );
  if (historical.type !== "plugins.workflow.start") throw new Error("No history");
  await vi.waitFor(
    async () => {
      const row = await service.manage(
        { operation: "workflowRuns.get", input: { app: fixture.plugin, run: historical.runId } },
        owner,
      );
      expect(row).toMatchObject({ status: "complete" });
    },
    { timeout: 10000 },
  );
  for (let index = 0; index < 6; index++)
    await api.command(
      {
        type: "plugins.workflow.start",
        pluginId: fixture.plugin,
        workflow: "quick",
        input: {},
        idempotencyKey: randomUUID(),
      },
      context,
    );
  await vi.waitFor(
    async () => {
      const page = (
        await import("../apps/host/src/plugins/engine-feature-schemas.js")
      ).EngineWorkflowRunPageSchema.parse(
        await service.manage(
          { operation: "workflowRuns.list", input: { app: fixture.plugin } },
          owner,
        ),
      );
      expect(
        page.items.filter((run) => run.workflow === "quick" && run.status === "complete"),
      ).toHaveLength(7);
    },
    { timeout: 10000 },
  );
  await service.unlinkAccount(
    { plugin: fixture.plugin, requirement: "service", scope: "user", account: fixture.account },
    owner,
  );
  expect((await api.detail(personal.userId, fixture.plugin)).workflows).toBeNull();
  const refreshed = await api.reads()["plugins.workflow.runs"](
    {
      pluginId: fixture.plugin,
      runIds: [historical.runId],
    },
    context,
  );
  expect(refreshed.ok && refreshed.data).toMatchObject({
    cursor: null,
    runs: [{ id: historical.runId, status: "complete" }],
  });
  const { EngineWorkflowRunPageSchema } =
    await import("../apps/host/src/plugins/engine-feature-schemas.js");
  const walk = async (live: boolean, betweenPages?: () => Promise<void>) => {
    const runs: { id: string; createdAt: string }[][] = [];
    let cursor: string | undefined;
    do {
      const page = EngineWorkflowRunPageSchema.parse(
        await service.manage(
          {
            operation: "workflowRuns.list",
            input: { app: fixture.plugin, limit: "2", live, ...(cursor ? { cursor } : {}) },
          },
          owner,
        ),
      );
      runs.push(page.items);
      cursor = page.next;
      if (runs.length === 1) await betweenPages?.();
    } while (cursor);
    return runs;
  };
  // Clients see the long-lived run first, though it is the oldest; the walk still reaches all.
  const shown = await walk(true);
  expect(shown[0]![0]!.id).toBe(started.runId);
  expect(new Set(shown.flat().map((run) => run.id)).size).toBe(8);
  // Newest first on creation: a run that ends between pages is read once, where it was created.
  const walked = (
    await walk(false, async () => {
      await api.command(
        {
          type: "plugins.workflow.stop",
          pluginId: fixture.plugin,
          runId: started.runId,
          idempotencyKey: randomUUID(),
        },
        context,
      );
      await vi.waitFor(
        async () =>
          expect(
            await service.manage(
              { operation: "workflowRuns.get", input: { app: fixture.plugin, run: started.runId } },
              owner,
            ),
          ).toMatchObject({ status: "terminated" }),
        { timeout: 10000 },
      );
    })
  ).flat();
  expect(walked.map((run) => run.id)).toHaveLength(8);
  expect(new Set(walked.map((run) => run.id)).size).toBe(8);
  expect(walked.map((run) => Date.parse(run.createdAt))).toEqual(
    walked.map((run) => Date.parse(run.createdAt)).sort((a, b) => b - a),
  );
  expect(
    await service.manage(
      { operation: "workflowRuns.get", input: { app: fixture.plugin, run: started.runId } },
      owner,
    ),
  ).toMatchObject({ status: "terminated" });
});
