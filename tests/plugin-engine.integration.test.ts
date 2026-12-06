import { qualifyEngineStorage } from "../apps/host/src/plugins/engine-storage.js";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import {
  Deferred,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Option,
  Redacted,
  Result,
  Scope,
  Schema,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";
import { FetchHttpClient, HttpClient } from "effect/http";
import { httpsOnlyUrlPolicy } from "../packages/plugin-engine/utils/src/url-policy.ts";
import {
  createPluginEngine,
  makePluginEngineStorage,
  OwnerId,
  ToolName,
  SourceFiles,
  StorageHost,
  AuthMethodName,
  RepositoryHost,
  HttpUrl,
  FirstPartyOAuthClient,
  OAuthBrokerFailed,
  type BrokeredOAuthAttempt,
  type BrokeredOAuthResult,
  type OAuthBrokerPort,
  type PluginEngine,
  type BlobStorage,
  type BuildId,
  WorkflowTarget,
  runtimeAdapter,
  toEffectRuntime,
} from "@opensteer/plugin-engine-sdk/core";
import { WorkflowFailure } from "apps/contracts";
import { aesGcmCredentials } from "../packages/plugin-engine/sdk/src/implementation/credentials.ts";
import {
  buildKey,
  decodeJson,
  encodeJson,
  frameworkIdentity,
  frameworkKey,
} from "../packages/plugin-engine/sdk/src/implementation/worker-build-storage.ts";
import {
  RetainedFramework,
  RetainedWorkerBuild,
} from "../packages/plugin-engine/sdk/src/contracts/worker-build.ts";
import { markdownRefusals } from "@opensteer/plugin-engine-sdk/markdown";
import { filesystemRepositories } from "@opensteer/plugin-source";
import { memoryRegistry } from "@opensteer/plugin-engine-sdk/testing";
import { makeExecutions, type McpBackend } from "@opensteer/plugin-engine-mcp";
import { executeProgram } from "../packages/plugin-engine/mcp/src/implementation/execute.ts";
import {
  startRuntimeCheck,
  ownedRuntimeProcesses,
} from "../scripts/plugin-engine/runtime-check.ts";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "../packages/database/src/test-database.test-support.js";
import type { ScheduleDispatcher } from "../packages/plugin-engine/sdk/src/contracts/scheduler.ts";
import { withTimeout } from "@opensteer/shared/withTimeout";
import framework from "../packages/plugin-engine/apps/package.json" with { type: "json" };

const fixtureSource = (revision: number) => `
import { defineApp, query, mutation, router, object, number, userInterval } from "apps";
import { always } from "apps/operations/approval";
const reviewed = mutation({ input: object({ amount: number() }), approval: always() }, async ({ sql }, { amount }) => sql.exec("UPDATE counter SET value = value + ? RETURNING value", amount).one().value);
export default defineApp({}, { tools: router({
  read: query({ input: object({}) }, async ({ sql }) => ({ value: sql.exec("SELECT value FROM counter").one().value, revision: ${revision} })),
  add: mutation({ input: object({ amount: number() }) }, async ({ sql }, { amount }) => sql.exec("UPDATE counter SET value = value + ? RETURNING value", amount).one().value),
  reviewed,
}), schedules: { reviewed: userInterval({ minutes: 1 }, reviewed, { amount: 7 }) } });`;
const credentialSource = `
import { defineApp, defineProvider, secrets, object, string, query, router } from "apps";
const service = defineProvider({ name: "Fixture service", hosts: ["api.fixture.invalid"], auth: { key: secrets({ label: "API key", fields: object({ token: string() }) }) } });
export default defineApp({ user: { accounts: { service } } }, { tools: router({
  probe: query({ input: object({}) }, async (ctx) => {
    const token = ctx.user.accounts.service.fields.token;
    const response = await ctx.fetch("https://api.fixture.invalid/secret", { headers: { authorization: "Bearer " + token } });
    let blocked;
    try { const refused = await ctx.fetch("https://other.fixture.invalid/secret", { headers: { authorization: "Bearer " + token } }); blocked = await refused.text(); }
    catch (error) { blocked = error.message; }
    return { token, echo: await response.text(), blocked };
  }),
}) });`;

const brokeredSource = (extraHost = false) => `
import { defineApp, defineProvider, oauth2, object, query, router } from "apps";
const service = defineProvider({ name: "Broker fixture", hosts: ["api.fixture.invalid"${extraHost ? ', "other.fixture.invalid"' : ""}], auth: {
  oauth: oauth2({ authorizationUrl: "https://provider.fixture.invalid/authorize", tokenUrl: "https://provider.fixture.invalid/token", scopes: ["read"] }),
} });
export default defineApp({ user: { accounts: { service } } }, { tools: router({
  probe: query({ input: object({}) }, async (ctx) => {
    const token = ctx.user.accounts.service.fields.access_token;
    const response = await ctx.fetch("https://api.fixture.invalid/secret", { headers: { authorization: "Bearer " + token } });
    let blocked;
    try { const refused = await ctx.fetch("https://other.fixture.invalid/secret", { headers: { authorization: "Bearer " + token } }); blocked = await refused.text(); }
    catch (error) { blocked = error.message; }
    return { token, echo: await response.text(), blocked };
  }),
}) });`;

/**
 * A plugin whose saved work names its version. `revision` tells the versions apart. `slow` sleeps
 * before its step.
 */
const pinnedSource = (revision: number) => `
import { defineApp, query, mutation, router, object, number, workflow, userInterval } from "apps";
import { always } from "apps/operations/approval";
const read = query({ input: object({}) }, async ({ sql }) => ({
  value: sql.exec("SELECT value FROM counter").one().value,
  revision: ${revision},
  tables: sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('extra', 'first', 'held', 'second') ORDER BY name").toArray().map((row) => row.name),
}));
const reviewed = mutation({ input: object({ amount: number() }), approval: always() }, async ({ sql }, { amount }) =>
  ({ value: sql.exec("UPDATE counter SET value = value + ? RETURNING value", amount).one().value, revision: ${revision} }));
export default defineApp({}, {
  tools: router({ read, reviewed }),
  workflows: {
    moved: workflow({ input: object({ amount: number() }) }, async (ctx, { amount }) => ({ amount, revision: ${revision} })),
    slow: workflow({ input: object({}) }, async (ctx) => {
      await ctx.step.sleep("wait", 3000);
      return ctx.step.runQuery("read", read, {});
    }),
  },
  schedules: { reviewed: userInterval({ minutes: 1 }, reviewed, { amount: 7 }) },
});`;
const simpleSource = `
import { defineApp, query, router, object } from "apps";
export default defineApp({}, { tools: router({ hello: query({ input: object({}) }, async () => ({ hello: "world" })) }) });`;

function files(source: string, database = false, extra: Record<string, string> = {}) {
  return Schema.decodeUnknownSync(SourceFiles)([
    { path: "index.ts", content: source },
    {
      path: "package.json",
      content: JSON.stringify({
        name: "fixture-plugin",
        private: true,
        type: "module",
        dependencies: { apps: framework.version },
      }),
    },
    ...(database
      ? [
          {
            path: "migrations/0001_counter.sql",
            content:
              "CREATE TABLE counter (value INTEGER NOT NULL); INSERT INTO counter VALUES (0);",
          },
        ]
      : []),
    ...Object.entries(extra).map(([path, content]) => ({ path, content })),
  ]);
}

const fixtureFlows = [
  "versions, codemode and sealed credentials",
  "brokered OAuth",
  "live schedule approvals",
  "scheduler authorization failures",
  "only the active version running saved work",
  "a stored build with the framework it was built with",
] as const;

test.for(fixtureFlows)(
  "runs %s in a private engine beside the Host tables",
  async (flow, context) => {
    const clone = await cloneTestDatabase("host");
    const directory = await mkdtemp(join(tmpdir(), "opensteer-engine-test-"));
    context.onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const observed: string[] = [];
    const requested: string[] = [];
    let origin = "";
    const server = createServer((request, response) => {
      requested.push(request.url ?? "");
      if (request.url === "/secret") {
        observed.push(request.headers.authorization ?? "");
        response.setHeader("content-type", "text/plain");
        response.end(request.headers.authorization);
      } else {
        response.statusCode = 404;
        response.end();
      }
    });
    context.onTestFinished(async () => {
      server.closeAllConnections();
      await withTimeout(
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
        3_000,
        { timeoutError: () => new Error("Fixture HTTP server did not close") },
      );
    });
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await withTimeout(listening, 3_000, {
      timeoutError: () => new Error("Fixture registry did not listen"),
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Fixture registry has no TCP address");
    origin = `http://127.0.0.1:${address.port}`;
    const scope = Scope.makeUnsafe();
    const schema = "plugin_fixture";
    const oauthRequests: string[] = [];
    const services = Layer.mergeAll(
      NodeServices.layer,
      FetchHttpClient.layer.pipe(
        Layer.provide(
          Layer.succeed(FetchHttpClient.Fetch, async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            if (
              url.hostname === "direct.fixture.invalid" ||
              url.hostname === "provider.fixture.invalid"
            ) {
              oauthRequests.push(url.pathname);
              if (url.pathname === "/revoke") return Response.json({});
              if (url.pathname === "/token")
                return Response.json({
                  access_token: "direct-fixture-access",
                  token_type: "Bearer",
                  refresh_token: "direct-refresh",
                  expires_in: 3600,
                  scope: "read",
                });
              throw new Error("Unexpected fixture OAuth request");
            }
            if (url.hostname === "127.0.0.1") return globalThis.fetch(input, init);
            throw new Error("OAuth fixture attempted external network access");
          }),
        ),
      ),
      Digest.layerWebCrypto,
      SecureRandom.layerWebCrypto,
      PgClient.layer({
        url: Redacted.make(clone.url),
        startupParameters: { search_path: schema, timezone: "UTC" },
        maxConnections: 4,
      }),
    );
    const runtime = ManagedRuntime.make(services);
    const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof services> | Scope.Scope>) =>
      runtime.runPromise(
        effect.pipe(Effect.provideService(Scope.Scope, scope), Effect.timeout("20 seconds")),
      );
    await ownTestDatabaseProducer(clone.url, async () => ({
      close: async () => {
        try {
          await runtime.runPromise(Scope.close(scope, Exit.void));
        } finally {
          await runtime.dispose();
        }
      },
    }));
    const engineSql = await run(SqlClient.SqlClient);
    const brokerAttempts = new Map<string, BrokeredOAuthAttempt>();
    const acknowledged: string[] = [];
    const revoked: string[] = [];
    const grantsToPurge: string[] = [];
    let refreshed = 0;
    let heldRefresh:
      { readonly resultId: string; readonly result: BrokeredOAuthResult } | undefined;
    let accountLinkGeneration = "g".repeat(43);
    let alteredResult: ((value: BrokeredOAuthResult) => BrokeredOAuthResult) | undefined;
    let excessScope = false;
    let refuseRefresh = false;
    let omitRefreshScope = false;
    const broker: OAuthBrokerPort = {
      start: ({ binding }) =>
        Effect.sync(() => {
          const attemptId = `attempt-${brokerAttempts.size + 1}`;
          brokerAttempts.set(attemptId, {
            attemptId,
            binding: { ...binding, accountLinkGeneration },
          });
          return {
            attemptId,
            authorizationUrl: `https://accounts.fixture.invalid/launch/${attemptId}`,
            expiresAt: Date.now() + 60_000,
            accountLinkGeneration,
          };
        }),
      pull: (attempt) =>
        Effect.sync(() => {
          const result: BrokeredOAuthResult = {
            ...attempt,
            tokens: {
              accessToken: "broker-access-expired",
              refreshToken: "broker-refresh",
              tokenType: "Bearer",
              grantedScopes: excessScope ? ["read", "admin"] : ["read"],
              expiresAt: Date.now() - 1_000,
            },
          };
          return Redacted.make(alteredResult ? alteredResult(result) : result);
        }),
      acknowledge: ({ kind, resultId }) =>
        Effect.gen(function* () {
          const rows = yield* engineSql<{
            count: number;
          }>`SELECT count(*)::int AS count FROM plugin_fixture.plugin_engine_oauth_grants`;
          expect(
            rows[0]?.count,
            "ACK must run after the account transaction committed",
          ).toBeGreaterThan(0);
          acknowledged.push(`${kind}:${resultId}`);
        }).pipe(Effect.mapError(() => new OAuthBrokerFailed({ reason: "unavailable" }))),
      refresh: (attempt) =>
        Effect.gen(function* () {
          expect(Redacted.value(attempt.refreshToken)).toBe("broker-refresh");
          if (refuseRefresh) return yield* new OAuthBrokerFailed({ reason: "grant_rejected" });
          if (heldRefresh === undefined) {
            refreshed++;
            heldRefresh = {
              resultId: attempt.resultId,
              result: {
                ...attempt,
                tokens: {
                  accessToken: "broker-access-renewed",
                  refreshToken: "broker-refresh-rotated",
                  tokenType: "Bearer",
                  grantedScopes: omitRefreshScope ? [] : ["read"],
                  expiresAt: Date.now() + 3_600_000,
                },
              },
            };
            return yield* new OAuthBrokerFailed({ reason: "unavailable" });
          }
          expect(
            attempt.resultId,
            "A lost refresh response must resume the same broker transaction",
          ).toBe(heldRefresh.resultId);
          return Redacted.make(heldRefresh.result);
        }),
      revoke: ({ attemptId, tokens }) =>
        Effect.sync(() => {
          expect(Redacted.value(tokens).refreshToken).toMatch(/^broker-refresh(?:-rotated)?$/u);
          revoked.push(attemptId);
        }),
      validate: (binding) =>
        binding.accountLinkGeneration === accountLinkGeneration
          ? Effect.void
          : Effect.fail(new OAuthBrokerFailed({ reason: "binding_changed" })),
    };
    const brokerClient =
      flow === "brokered OAuth"
        ? Schema.decodeUnknownSync(FirstPartyOAuthClient)({
            id: "broker-fixture",
            label: "Fixture sign-in",
            server: {
              authorizationUrl: "https://provider.fixture.invalid/authorize",
              tokenUrl: "https://provider.fixture.invalid/token",
              revocationUrl: "https://provider.fixture.invalid/revoke",
            },
            broker: {
              provider: "fixture",
              revision: 7,
              redirectUri: "https://accounts.fixture.invalid/v1/oauth-broker/callback/fixture",
            },
            defaultScopes: ["read"],
            allowedScopes: ["read"],
            placement: { hosts: ["api.fixture.invalid"] },
          })
        : undefined;
    // While `holding`, a started run stays queued, as one the native engine has not taken yet.
    let holding = false;
    // While set, a build waits in compilation for `release` after announcing that it `reached` it.
    let compiling: { readonly reached: () => void; readonly release: Promise<void> } | undefined;
    let blobs: BlobStorage | undefined;
    const engine = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`CREATE SCHEMA ${schema}`);
        const database = yield* makePluginEngineStorage({ provider: "postgresql" });
        yield* database.migrate;
        yield* qualifyEngineStorage(sql);
        const ready = yield* Deferred.make<PluginEngine>();
        const workerd = yield* startRuntimeCheck({
          directory,
          registry: origin,
          engine: Deferred.await(ready),
          selfOrigin: {
            origin: "https://api.fixture.invalid",
            address: `127.0.0.1:${address.port}`,
          },
        });
        console.log("Plugin runtime", { coldStartMs: workerd.coldStartMs, idle: workerd.idle });
        const native = toEffectRuntime(workerd.runtime, workerd.blobs);
        const engine = yield* createPluginEngine({
          database,
          secret: Redacted.make("a1".repeat(32)),
          origin: "https://fixture.invalid",
          git: filesystemRepositories(join(directory, "repositories")),
          markdown: markdownRefusals,
          blobs: workerd.blobs,
          runtime: runtimeAdapter({
            ...native,
            build: (input) => {
              const held = compiling;
              return held === undefined
                ? native.build(input)
                : Effect.promise(() => {
                    held.reached();
                    return held.release;
                  }).pipe(Effect.andThen(native.build(input)));
            },
          }),
          workflows: {
            ...workerd.workflows,
            start: (run) =>
              holding
                ? Effect.fail(new WorkflowFailure({ reason: "engine", retryable: true }))
                : workerd.workflows.start(run),
          },
          registry: memoryRegistry(),
          ...(brokerClient === undefined
            ? {}
            : {
                hooks: {
                  userLinks: () => Effect.succeed([]),
                  appLinks: () => Effect.succeed([]),
                  sourceActorLost: () => Effect.void,
                  appResolving: (_app, accounts, uses) =>
                    Effect.succeed(
                      new Set(
                        [...accounts, ...uses.map(({ account }) => account)].map(({ id }) => id),
                      ),
                    ),
                  appsResolving: (_owner, apps) =>
                    Effect.succeed(
                      apps.map(({ accounts, appUses }) =>
                        Result.succeed(
                          new Set(
                            [...accounts, ...appUses.map(({ account }) => account)].map(
                              ({ id }) => id,
                            ),
                          ),
                        ),
                      ),
                    ),
                  removalResolving: (_app, accounts, uses) =>
                    Effect.succeed(
                      new Set(
                        [...accounts, ...uses.map(({ account }) => account)].map(({ id }) => id),
                      ),
                    ),
                  accountsResolving: (accounts) =>
                    Effect.succeed(new Set(accounts.map(({ id }) => id))),
                  connectionCompleting: () => Effect.void,
                  appCreated: () => Effect.void,
                  appRemoving: () => Effect.void,
                  appAccountConnected: () => Effect.void,
                  accountCreated: () => Effect.void,
                  accountRemoving: () => Effect.void,
                  accountAuthorizationLost: ({ id }) =>
                    Effect.sync(() => {
                      grantsToPurge.push(id);
                    }),
                },
                oauth: {
                  httpClient: yield* HttpClient.HttpClient,
                  clientName: "Fixture",
                  urlPolicy: httpsOnlyUrlPolicy,
                  firstPartyClients: [
                    brokerClient,
                    Schema.decodeUnknownSync(FirstPartyOAuthClient)({
                      id: "direct-fixture",
                      label: "Direct fixture",
                      server: {
                        authorizationUrl: "https://direct.fixture.invalid/authorize",
                        tokenUrl: "https://direct.fixture.invalid/token",
                        revocationUrl: "https://direct.fixture.invalid/revoke",
                      },
                      clientId: "direct-client",
                      clientSecret: "direct-secret",
                      tokenEndpointAuthMethod: "client_secret_post",
                      defaultScopes: ["read"],
                      placement: { hosts: ["api.fixture.invalid"] },
                    }),
                  ],
                  broker,
                },
              }),
        });
        yield* Deferred.succeed(ready, engine);
        blobs = workerd.blobs;
        return engine;
      }).pipe(Effect.timeout("15 seconds")),
    );
    const owner = OwnerId.make("fixture-owner");
    if (flow === "a stored build with the framework it was built with") {
      // A build stores the framework it linked. One stored by a Host whose framework differed runs
      // with that framework, as long as this Host runs its protocol: nothing compares it with the
      // Host's framework or builds it again.
      const store = blobs!;
      const deployed = await run(
        engine.apps.deploy({ owner, name: "Earlier", files: files(simpleSource) }),
      );
      const build = deployed.version.build as BuildId;
      const record = await run(
        Effect.flatMap(store.get(await run(buildKey(build))), (found) =>
          decodeJson(RetainedWorkerBuild, Option.getOrThrow(found)),
        ),
      );
      const hosts = await run(
        Effect.flatMap(store.get(await run(frameworkKey(record.framework))), (found) =>
          decodeJson(RetainedFramework, Option.getOrThrow(found)),
        ),
      );
      // The earlier framework: the Host's with one server module changed, so another hash.
      const changed = Object.keys(hosts.modules).find((name) => name.endsWith(".js"))!;
      const modules = { ...hosts.modules, [changed]: `${hosts.modules[changed]}\n// earlier\n` };
      const earlier = await run(frameworkIdentity({ version: hosts.version, modules }));
      expect(earlier.sha256).not.toBe(record.framework.sha256);
      await run(
        Effect.gen(function* () {
          yield* store.put(
            yield* frameworkKey(earlier),
            yield* encodeJson(RetainedFramework, { ...earlier, modules }),
          );
          yield* store.put(
            yield* buildKey(build),
            yield* encodeJson(RetainedWorkerBuild, { ...record, framework: earlier }),
          );
          // Only the earlier framework is stored now: the build can link no other.
          yield* store.remove(yield* frameworkKey(record.framework));
        }),
      );
      expect(
        await run(
          engine.tools.call({ app: deployed.app.id, tool: ToolName.make("hello"), input: {} }),
        ),
      ).toMatchObject({ status: "completed", value: { hello: "world" } });
      expect((await run(engine.apps.get({ app: deployed.app.id, owner }))).activeVersion).toBe(
        deployed.version.id,
      );
      expect(await run(engine.apps.versions({ app: deployed.app.id, owner }))).toHaveLength(1);
      return;
    }
    if (flow === "only the active version running saved work") {
      const v1 = await run(
        engine.apps.deploy({ owner, name: "Pinned", files: files(pinnedSource(1), true) }),
      );
      const app = v1.app.id;
      const call = (tool: string, input: Schema.Json = {}) =>
        run(engine.tools.call({ app, tool: ToolName.make(tool), input }));
      const start = (workflow: string, input: Schema.Json) =>
        run(engine.apps.workflowRuns.start({ app, workflow, input }));
      const stored = (id: string) =>
        run(engineSql<{ status: string; failure: string | null; deployment: string }>`
          SELECT status, failure, deployment FROM plugin_engine_workflow_runs WHERE id = ${id}`).then(
          (rows) => rows[0],
        );
      const finished = (id: string) =>
        vi.waitFor(
          async () => {
            const current = await run(
              engine.apps.workflowRuns.get({
                app,
                run: Schema.decodeUnknownSync(WorkflowTarget.fields.run)(id),
              }),
            );
            if (current.status !== "complete" && current.status !== "errored")
              throw new Error(`Run ${id} is ${current.status}`);
            return current;
          },
          { timeout: 15_000, interval: 100 },
        );
      const active = async () => (await run(engine.apps.get({ app, owner }))).activeVersion;
      const versions = async () => (await run(engine.apps.versions({ app, owner }))).length;
      // Installing a plugin that declares a schedule switches none on: only the person's
      // configure saves one (agent control, `plugins.install` stays widen-self).
      const schedules = () => run(engine.schedules.list({ app, owner }));
      expect(await schedules()).toEqual([]);

      // Saved on the first version: a queued run, a reviewed call and a schedule's approval.
      holding = true;
      const queued = await start("moved", { amount: 2 });
      const approval = await call("reviewed", { amount: 5 });
      if (approval.status !== "approval-required")
        throw new Error("The reviewed call did not ask for approval");
      const target = { app, owner, name: "reviewed", actor: owner };
      const scheduled = await run(engine.schedules.configure({ ...target, enabled: true }));
      const oldRun = `run_${crypto.randomUUID()}`;
      const oldApproval = await call("reviewed", { amount: 7 });
      if (oldApproval.status !== "approval-required") throw new Error("Expected fixture approval");
      await run(
        engineSql.withTransaction(
          Effect.gen(function* () {
            yield* engineSql`insert into plugin_engine_scheduled_runs
          (id, schedule_id, app, owner, name, status, scheduled_at, started_at, request_id, expires_at, runner, revision)
          values (${oldRun}, ${scheduled.id}, ${app}, ${owner}, ${target.name}, 'awaiting-approval',
            now(), now(), ${oldApproval.requestId}, now() + interval '1 day', 'fixture', ${oldRun})`;
            yield* engineSql`update plugin_engine_schedules set active_run = ${oldRun}, revision = ${oldRun}
          where id = ${scheduled.id}`;
          }),
        ),
      );
      const tick = () =>
        run(
          engine.scheduler.tick({
            runner: "fixture",
            maxCandidates: 1,
            execute: (work) => work,
            authorize: () => Effect.void,
          }),
        );
      await tick();
      const [occurrence] = await run(engine.schedules.runs({ app, owner }));
      expect(occurrence?.status).toBe("awaiting-approval");
      expect((await stored(queued.id))?.status).toBe("queued");

      // The owner deploys a second version that adds a SQLite migration. Nothing saved on the
      // first version runs on either: each ends stale.
      const extra = { "migrations/0002_extra.sql": "CREATE TABLE extra (id INTEGER);" };
      const v2 = await run(
        engine.apps.deploy({ owner, app, files: files(pinnedSource(2), true, extra) }),
      );
      holding = false;
      // A new version keeps the schedule as the person set it: not switched, its approval kept.
      expect(await schedules()).toEqual([
        expect.objectContaining({ name: "reviewed", enabled: true }),
      ]);
      expect(await finished(queued.id)).toMatchObject({ status: "errored", error: "stale" });
      expect(await stored(queued.id)).toMatchObject({
        failure: "stale",
        deployment: v1.version.id,
      });
      expect(
        await run(
          engine.tools.resume({ requestId: approval.requestId, response: { action: "accept" } }),
        ),
      ).toMatchObject({ status: "failed", reason: "stale" });
      await run(engine.schedules.answer({ owner, run: occurrence!.id, action: "accept" }));
      await tick();
      expect((await run(engine.schedules.runs({ app, owner })))[0]).toMatchObject({
        status: "failed",
        failure: "stale",
      });
      expect(await call("read")).toMatchObject({
        value: { value: 0, revision: 2, tables: ["extra"] },
      });

      // A run that has started ends stale at its next step once its version is not active.
      const slow = await start("slow", {});
      await vi.waitFor(async () => expect((await stored(slow.id))?.status).toBe("running"), {
        timeout: 10_000,
        interval: 50,
      });
      const v3 = await run(
        engine.apps.deploy({ owner, app, files: files(pinnedSource(3), true, extra) }),
      );
      expect(await finished(slow.id)).toMatchObject({ status: "errored", error: "stale" });
      expect(await stored(slow.id)).toMatchObject({ failure: "stale", deployment: v2.version.id });

      // The first version's migrations are behind the database's: activating it is refused, and
      // nothing changes.
      const count = await versions();
      const refused = await run(
        engine.apps.activate({ app, owner, version: v1.version.id }).pipe(Effect.flip),
      );
      expect(refused).toMatchObject({ _tag: "VersionBuildFailed", stage: "migrate" });
      expect(String(refused.message)).toContain("This version cannot be activated");
      expect(await active()).toBe(v3.version.id);
      expect(await versions()).toBe(count);
      expect(await call("read")).toMatchObject({ value: { revision: 3 } });

      // Activating the active version changes nothing: work saved on it is not stale.
      holding = true;
      const kept = await start("moved", { amount: 4 });
      const sequence = async () =>
        (
          await run(engineSql<{ activated_sequence: number }>`
            SELECT activated_sequence FROM plugin_engine_apps WHERE id = ${app}`)
        )[0]?.activated_sequence;
      const before = await sequence();
      expect(
        (await run(engine.apps.activate({ app, owner, version: v3.version.id }))).activeVersion,
      ).toBe(v3.version.id);
      expect(await sequence()).toBe(before);
      holding = false;
      expect(await finished(kept.id)).toMatchObject({
        status: "complete",
        output: { amount: 4, revision: 3 },
      });

      // A stored version whose migrations the database has applied activates as a pointer change.
      expect(
        (await run(engine.apps.activate({ app, owner, version: v2.version.id }))).activeVersion,
      ).toBe(v2.version.id);
      expect(await versions()).toBe(count);
      expect(await call("read")).toMatchObject({ value: { revision: 2 } });

      // A deploy expects the activation it started from. Held in compilation while the owner
      // switches to another version and back, it fails having changed nothing: no new table, no
      // version and no change of the active one.
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      compiling = { reached: () => reached.resolve(), release: release.promise };
      const obsolete = run(
        engine.apps
          .deploy({
            owner,
            app,
            files: files(pinnedSource(6), true, {
              ...extra,
              "migrations/0003_held.sql": "CREATE TABLE held (id INTEGER);",
            }),
          })
          .pipe(Effect.flip),
      );
      await reached.promise;
      compiling = undefined;
      await run(engine.apps.activate({ app, owner, version: v3.version.id }));
      await run(engine.apps.activate({ app, owner, version: v2.version.id }));
      release.resolve();
      expect(await obsolete).toMatchObject({
        _tag: "AppVersionChanged",
        expected: v2.version.id,
        current: v2.version.id,
      });
      expect(await active()).toBe(v2.version.id);
      expect(await versions()).toBe(count);
      expect(await call("read")).toMatchObject({ value: { revision: 2, tables: ["extra"] } });

      // Two changes at once, each expecting the active version: one wins, and the other fails
      // before it migrates the plugin's database, having changed nothing.
      const change = (table: string, revision: number) =>
        run(
          engine.apps
            .deploy({
              owner,
              app,
              files: files(pinnedSource(revision), true, {
                ...extra,
                "migrations/0003_change.sql": `CREATE TABLE ${table} (id INTEGER);`,
              }),
            })
            .pipe(Effect.result),
        );
      const outcomes = await Promise.all([change("first", 4), change("second", 5)]);
      const won = outcomes.filter((outcome) => outcome._tag === "Success");
      const lost = outcomes.filter((outcome) => outcome._tag === "Failure");
      expect(won).toHaveLength(1);
      expect(lost.map((outcome) => outcome.failure)).toMatchObject([
        { _tag: "AppVersionChanged", expected: v2.version.id },
      ]);
      const winner = won[0]!.success;
      expect(await active()).toBe(winner.version.id);
      expect(await versions()).toBe(count + 1);
      const read = await call("read");
      expect(read).toMatchObject({ value: { revision: outcomes[0]!._tag === "Success" ? 4 : 5 } });
      expect(read).toMatchObject({
        value: { tables: ["extra", outcomes[0]!._tag === "Success" ? "first" : "second"] },
      });
      return;
    }
    if (flow === "live schedule approvals" || flow === "scheduler authorization failures") {
      const {
        app: { id: app },
      } = await run(
        engine.apps.deploy({
          owner,
          name: "Schedule fixture",
          files: files(fixtureSource(1), true),
        }),
      );
      const target = { app, owner, name: "reviewed", actor: owner };
      const configure = (enabled = true) => run(engine.schedules.configure({ ...target, enabled }));
      const forceDue = () =>
        run(engineSql<{ next_at: Date }>`UPDATE plugin_engine_schedules
        SET next_at = (now() AT TIME ZONE 'UTC') - interval '1 second' WHERE app = ${app} RETURNING next_at`);
      const list = () => run(engine.schedules.runs({ app, owner }));
      const tick = (authorize: Parameters<ScheduleDispatcher["tick"]>[0]["authorize"]) =>
        run(
          engine.scheduler.tick({
            runner: "fixture",
            maxCandidates: 1,
            execute: (work) => work,
            authorize,
          }),
        );
      const legacyPending = async () => {
        const setting = await run(engine.schedules.copy(target));
        const approval = await run(
          engine.tools.call({
            app,
            owner,
            kind: "mutation",
            tool: ToolName.make("reviewed"),
            input: { amount: 7 },
          }),
        );
        if (approval.status !== "approval-required") throw new Error("Expected fixture approval");
        const id = `run_${crypto.randomUUID()}`;
        await run(
          engineSql.withTransaction(
            Effect.gen(function* () {
              yield* engineSql`insert into plugin_engine_scheduled_runs
            (id, schedule_id, app, owner, name, status, scheduled_at, started_at, request_id, expires_at, runner, revision)
            values (${id}, ${setting.id}, ${app}, ${owner}, ${target.name}, 'awaiting-approval',
              now(), now(), ${approval.requestId}, now() + interval '1 day', 'fixture', ${id})`;
              yield* engineSql`update plugin_engine_schedules set active_run = ${id}, revision = ${id}
            where id = ${setting.id}`;
            }),
          ),
        );
      };
      if (flow === "live schedule approvals") {
        for (const enabled of [true, false]) {
          await configure();
          await legacyPending();
          const [awaiting] = await list();
          expect(awaiting?.status).toBe("awaiting-approval");
          await configure();
          expect((await list())[0]).toMatchObject({
            id: awaiting!.id,
            status: "awaiting-approval",
          });
          await run(engine.schedules.answer({ owner, run: awaiting!.id, action: "decline" }));
          const entered = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          const started = tick(({ phase }) =>
            phase === "resume"
              ? Effect.promise(async () => {
                  entered.resolve();
                  await withTimeout(release.promise, 5_000, {
                    timeoutError: () => new Error("Schedule preparation was not released"),
                  });
                })
              : Effect.void,
          );
          void started.catch(() => {});
          try {
            await withTimeout(entered.promise, 5_000, {
              timeoutError: () => new Error("Schedule did not reach automatic approval"),
            });
            await configure(enabled);
          } finally {
            release.resolve();
            await started;
          }
          const pending = (await list())[0]!;
          expect(pending.status).toBe(enabled ? "denied" : "cancelled");
        }
      } else {
        await configure();
        const [due] = await forceDue();
        const unavailable = () => Effect.fail(new Error("Host authorization query unavailable"));
        await tick(unavailable);
        expect.soft((await run(engine.schedules.copy(target))).nextAt).toEqual(due?.next_at);
        expect(await list()).toEqual([]);
        await legacyPending();
        const [pending] = await list();
        expect(pending?.status).toBe("awaiting-approval");
        await run(engine.schedules.answer({ owner, run: pending!.id, action: "accept" }));
        await tick(unavailable);
        expect((await list())[0]?.status).toBe("ready");
        await tick(() => Effect.void);
        expect((await list())[0]?.status).toBe("succeeded");
      }
      const result = await run(engine.tools.call({ app, tool: ToolName.make("read"), input: {} }));
      expect(result).toMatchObject({
        value: { value: flow === "live schedule approvals" ? 0 : 7 },
      });
      return;
    }
    if (flow !== "brokered OAuth") {
      const v1 = await run(
        engine.apps.deploy({ owner, name: "Fixture", files: files(fixtureSource(1), true) }),
      );
      const app = v1.app.id;
      const call = (tool: string, input: Schema.Json = {}) =>
        run(engine.tools.call({ app, tool: ToolName.make(tool), input }));
      expect(await call("read")).toMatchObject({
        status: "completed",
        value: { value: 0, revision: 1 },
      });
      expect(await call("add", { amount: 2 })).toMatchObject({ status: "completed", value: 2 });
      const backend: McpBackend<Error> = {
        listApps: () => engine.apps.list({ owner }),
        listAccounts: () => Effect.succeed({}),
        listTools: engine.tools.list,
        searchableTools: engine.tools.searchable,
        searchTools: engine.tools.search,
        callTool: engine.tools.call,
        resumeInvocation: (request, response, options) =>
          engine.tools.resume({ requestId: request.requestId, response }, options),
        authorizeElicitation: () => Effect.void,
        listSkills: engine.skills.list,
        readSkill: engine.skills.read,
        findEventSubscription: () => Effect.succeed(null),
        subscribeEvent: () => Effect.die("No event subscriptions in this fixture"),
        unsubscribeEvent: () => Effect.void,
      };
      const executions = await run(makeExecutions({ timeoutMs: 5_000, maxToolCalls: 10 }));
      const chained = await run(
        executions.execute(
          "fixture-run",
          backend,
          executeProgram(
            "const first = await tools.fixture.add({ amount: 3 }); return await tools.fixture.add({ amount: first });",
          ),
          "result",
        ),
      );
      expect(chained).toMatchObject({ status: "completed", execution: { ok: true, value: 10 } });
      const pending = await run(
        executions.execute(
          "fixture-run",
          backend,
          executeProgram("return await tools.fixture.reviewed({ amount: 7 });"),
          "result",
        ),
      );
      expect(pending.status).toBe("approval-required");
      if (pending.status !== "approval-required")
        throw new Error("Reviewed mutation did not pause");
      expect(await call("read")).toMatchObject({ value: { value: 10 } });
      const resumed = await run(
        executions.resume("fixture-run", backend, {
          requestId: pending.requestId,
          response: { action: "accept" },
        }),
      );
      expect(resumed, JSON.stringify(resumed)).toMatchObject({
        status: "completed",
        execution: { ok: true, value: 17 },
      });
      // The second version is saved to the app's Git source first and deployed from that commit.
      const workspace = await run(engine.apps.workspace({ app }));
      const saved = await run(
        engine.apps.commit({
          app,
          expected: workspace.revision.commit,
          files: files(fixtureSource(2), true),
          message: "Revision 2",
        }),
      );
      const v2 = await run(engine.apps.deploy({ owner, app, commit: saved.revision.commit }));
      expect(await call("read")).toMatchObject({ value: { value: 17, revision: 2 } });
      expect((await run(engine.apps.history({ app }))).map((entry) => entry.message)).toEqual([
        "Revision 2",
        "Create app",
      ]);
      expect(
        await run(engine.apps.revision({ app, commit: workspace.revision.commit })),
      ).toContainEqual({ path: "index.ts", content: fixtureSource(1) });
      await run(
        engine.apps.activate({ app, version: v1.version.id, expectedVersion: v2.version.id }),
      );
      expect(await call("read")).toMatchObject({ value: { value: 17, revision: 1 } });
      // An app whose repository creation was interrupted, leaving a partial folder, is recovered.
      const interrupted = await run(
        engine.apps.create({ owner, name: "Pending", files: files(fixtureSource(3)) }),
      );
      await mkdir(join(directory, "repositories", `${interrupted.code}.git`, "objects"), {
        recursive: true,
      });
      await run(engine[RepositoryHost].recover);
      expect((await run(engine.apps.workspace({ app: interrupted.id }))).files).toContainEqual({
        path: "index.ts",
        content: fixtureSource(3),
      });
      const secured = await run(
        engine.apps.deploy({ owner, name: "Secured", files: files(credentialSource) }),
      );
      const provider = secured.app.requirements.accounts.service?.provider;
      if (!provider) throw new Error("Credential fixture did not declare its provider");
      const secret = "test-secret-only-for-declared-host";
      const account = await run(
        engine.managedAccounts.add({
          owner,
          provider,
          method: AuthMethodName.make("key"),
          fields: Redacted.make({ token: secret }),
        }),
      );
      const probed = await run(
        engine.tools.call({
          app: secured.app.id,
          tool: ToolName.make("probe"),
          input: {},
          accounts: { app: {}, user: { service: [account.id] } },
        }),
      );
      expect(observed).toEqual([`Bearer ${secret}`]);
      expect(JSON.stringify(probed)).not.toContain(secret);
      expect(probed).toMatchObject({
        status: "completed",
        value: {
          token: expect.stringMatching(/^oscred/),
          echo: expect.stringContaining("oscred"),
          blocked: expect.stringContaining("other.fixture.invalid"),
        },
      });
    } else {
      const brokered = await run(
        engine.apps.deploy({ owner, name: "Brokered", files: files(brokeredSource()) }),
      );
      const target = { app: brokered.app.id, requirement: "service" };
      const redirectUri = HttpUrl.make("https://host.fixture.invalid/callback");
      const connect = async () => {
        const connection = await run(engine.accountConnections.create({ owner, target }));
        const setup = await run(
          engine.accountConnections.oauthSetup({
            owner,
            provider: connection.provider.id,
            connection: connection.id,
            method: AuthMethodName.make("oauth"),
            redirectUri,
          }),
        );
        expect(setup).toMatchObject({ firstParty: { label: "Fixture sign-in" }, scopes: ["read"] });
        const started = await run(
          engine.accountConnections.startOAuth({
            owner,
            connection: connection.id,
            method: AuthMethodName.make("oauth"),
            redirectUri,
          }),
        );
        expect(started).toMatchObject({
          status: "redirect",
          authorizationUrl: expect.stringContaining("https://accounts.fixture.invalid/launch/"),
          redirectUri: "https://accounts.fixture.invalid/v1/oauth-broker/callback/fixture",
        });
        if (started.status !== "redirect" || !started.brokerAttemptId)
          throw new Error("Broker did not start");
        return { owner, connection: connection.id, attemptId: started.brokerAttemptId };
      };
      const pendingBroker = await connect();
      await expect(
        run(
          engine[StorageHost].transaction(
            engine.managedAccounts.completeBrokeredOAuth(pendingBroker),
          ),
        ),
      ).rejects.toMatchObject({ _tag: "OAuthCompletionFailed", reason: "oauth_unavailable" });
      expect(acknowledged).toEqual([]);
      const connected = await run(engine.managedAccounts.completeBrokeredOAuth(pendingBroker));
      expect(acknowledged).toEqual([`authorization:${pendingBroker.attemptId}`]);
      await expect(
        run(
          engine.tools.call({
            app: brokered.app.id,
            tool: ToolName.make("probe"),
            input: {},
            accounts: { app: {}, user: { service: [connected.id] } },
          }),
        ),
      ).rejects.toMatchObject({ _tag: "OAuthRenewalFailed", reason: "service_unavailable" });
      expect(acknowledged).toEqual([`authorization:${pendingBroker.attemptId}`]);
      const brokerCall = await run(
        engine.tools.call({
          app: brokered.app.id,
          tool: ToolName.make("probe"),
          input: {},
          accounts: { app: {}, user: { service: [connected.id] } },
        }),
      );
      expect(brokerCall, JSON.stringify(brokerCall)).toMatchObject({ status: "completed" });
      expect(refreshed).toBe(1);
      expect(acknowledged[1]).toMatch(/^refresh:/u);
      expect(observed).toEqual(["Bearer broker-access-renewed"]);
      expect(observed).not.toContain("Bearer broker-access-expired");
      expect(JSON.stringify(brokerCall)).not.toContain("broker-access");
      expect(brokerCall).toMatchObject({
        status: "completed",
        value: {
          token: expect.stringMatching(/^oscred/u),
          blocked: expect.stringContaining("other.fixture.invalid"),
        },
      });
      await run(engine.accounts.remove({ owner, account: connected.id }));
      expect(revoked).toEqual([pendingBroker.attemptId]);
      expect(await run(engine.accounts.list({ owner, provider: connected.provider }))).toEqual([]);
      const rejectedBroker = await connect();
      excessScope = true;
      await expect(
        run(engine.managedAccounts.completeBrokeredOAuth(rejectedBroker)),
      ).rejects.toMatchObject({ _tag: "OAuthCompletionFailed", reason: "scope_exceeded" });
      excessScope = false;
      const partialGrant = await connect();
      alteredResult = (value) => ({ ...value, tokens: { ...value.tokens, grantedScopes: [] } });
      await expect(
        run(engine.managedAccounts.completeBrokeredOAuth(partialGrant)),
      ).rejects.toMatchObject({
        _tag: "OAuthCompletionFailed",
        reason: "scope_missing",
        cause: { stage: "exchange", field: "scope" },
      });
      alteredResult = undefined;
      expect(revoked).toContain(partialGrant.attemptId);
      expect(acknowledged).toHaveLength(2);
      for (const change of [
        { provider: "other" },
        { revision: 8 },
        { scopes: ["admin"] },
        { redirectUri: "https://other.fixture.invalid/callback" },
        { accountLinkGeneration: "h".repeat(43) },
        { requirementDigest: "changed" },
        { clientDigest: "changed" },
      ]) {
        const attempt = await connect();
        alteredResult = (value) => ({ ...value, binding: { ...value.binding, ...change } });
        await expect(
          run(engine.managedAccounts.completeBrokeredOAuth(attempt)),
        ).rejects.toMatchObject({
          _tag: "OAuthCompletionFailed",
          reason: "incompatible_response",
        });
      }
      alteredResult = undefined;
      const staleLink = await connect();
      accountLinkGeneration = "h".repeat(43);
      await expect(
        run(engine.managedAccounts.completeBrokeredOAuth(staleLink)),
      ).rejects.toMatchObject({
        _tag: "OAuthCompletionFailed",
        reason: "client_unavailable",
      });
      const changedRequirement = await connect();
      await run(
        engine.apps.deploy({ owner, app: brokered.app.id, files: files(brokeredSource(true)) }),
      );
      await expect(
        run(engine.managedAccounts.completeBrokeredOAuth(changedRequirement)),
      ).rejects.toMatchObject({ _tag: "AccountConnectionTargetChanged" });
      expect(await run(engine.accounts.list({ owner, provider: connected.provider }))).toEqual([]);
      expect(acknowledged).toHaveLength(2);
      await run(
        engine.apps.deploy({ owner, app: brokered.app.id, files: files(brokeredSource()) }),
      );
      const reviewedEarlier = await run(engine.accountConnections.create({ owner, target }));
      await run(
        engine.apps.deploy({ owner, app: brokered.app.id, files: files(brokeredSource(true)) }),
      );
      await expect(
        run(
          engine.accountConnections.startOAuth({
            owner,
            connection: reviewedEarlier.id,
            method: AuthMethodName.make("oauth"),
            redirectUri: HttpUrl.make("https://host.fixture.invalid/callback"),
          }),
        ),
      ).rejects.toMatchObject({ _tag: "AccountConnectionTargetChanged" });
      const extraHost = await run(engine.accountConnections.create({ owner, target }));
      const extraHostInput = {
        owner,
        connection: extraHost.id,
        method: AuthMethodName.make("oauth"),
        redirectUri,
      };
      expect(
        await run(
          engine.accountConnections.oauthSetup({
            ...extraHostInput,
            provider: extraHost.provider.id,
          }),
        ),
      ).not.toHaveProperty("firstParty");
      await expect(run(engine.accountConnections.startOAuth(extraHostInput))).rejects.toMatchObject(
        {
          _tag: "OAuthClientUnavailable",
        },
      );
      for (const kind of ["first-party", "custom"] as const) {
        const source =
          kind === "first-party"
            ? brokeredSource().replaceAll("provider.fixture.invalid", "direct.fixture.invalid")
            : brokeredSource();
        const app = await run(
          engine.apps.deploy({ owner, name: `OAuth ${kind}`, files: files(source) }),
        );
        const connection = await run(
          engine.accountConnections.create({
            owner,
            target: { app: app.app.id, requirement: "service" },
          }),
        );
        const started = await run(
          engine.accountConnections.startOAuth({
            owner,
            connection: connection.id,
            method: AuthMethodName.make("oauth"),
            redirectUri: HttpUrl.make("https://host.fixture.invalid/callback"),
            ...(kind === "custom"
              ? {
                  client: {
                    clientId: "custom-client",
                    clientSecret: Redacted.make("custom-secret"),
                  },
                }
              : {}),
          }),
        );
        if (started.status !== "redirect") throw new Error("Ordinary OAuth did not start");
        expect(started.brokerAttemptId).toBeUndefined();
        const callback = new URL(started.redirectUri);
        callback.search = new URLSearchParams({
          code: "fixture-code",
          state: new URL(started.authorizationUrl).searchParams.get("state")!,
        }).toString();
        const saved = await run(
          engine.accountConnections.completeOAuth({
            owner,
            connection: connection.id,
            callbackUrl: Redacted.make(HttpUrl.make(callback.href)),
          }),
        );
        expect(saved.owner).toBe(owner);
        await run(engine.accounts.remove({ owner, account: saved.id }));
      }
      expect(oauthRequests).toEqual(["/token", "/revoke", "/token"]);
      await run(
        engine.apps.deploy({ owner, app: brokered.app.id, files: files(brokeredSource()) }),
      );
      const revokedGrant = await run(engine.managedAccounts.completeBrokeredOAuth(await connect()));
      const credentials = await run(aesGcmCredentials(Redacted.make("a1".repeat(32)), crypto));
      const storedTokens = async () => {
        const [row] = await run(engineSql<{
          status: string;
          encrypted: Uint8Array;
          projection: Uint8Array;
        }>`
          select stored.status, stored.encrypted, account.encrypted_credentials as projection
          from plugin_fixture.plugin_engine_oauth_grants stored
          join plugin_fixture.plugin_engine_accounts account on account.id = stored.id
          where stored.id = ${revokedGrant.id}
        `);
        const decrypt = async (bytes: Uint8Array) =>
          Redacted.value(await run(credentials.decrypt(revokedGrant.id, Redacted.make(bytes))));
        return {
          status: row!.status,
          grant: await decrypt(row!.encrypted),
          projection: await decrypt(row!.projection),
        };
      };
      expect(await storedTokens()).toMatchObject({
        grant: {
          fields: { access_token: "broker-access-expired" },
          refreshToken: "broker-refresh",
        },
        projection: { access_token: "broker-access-expired" },
      });
      refuseRefresh = true;
      await expect(
        run(
          engine.tools.call({
            app: brokered.app.id,
            tool: ToolName.make("probe"),
            input: {},
            accounts: { app: {}, user: { service: [revokedGrant.id] } },
          }),
        ),
      ).rejects.toMatchObject({ _tag: "OAuthReconnectRequired" });
      expect(await run(engine.accounts.signIn({ owner, account: revokedGrant.id }))).toMatchObject({
        state: "reconnect",
      });
      expect(grantsToPurge).toEqual([revokedGrant.id]);
      const erased = await storedTokens();
      expect(erased.status).toBe("reconnect");
      expect(erased.projection).toEqual({});
      expect(erased.grant.fields).toEqual({});
      expect(erased.grant).not.toHaveProperty("refreshToken");
      expect(observed).toEqual(["Bearer broker-access-renewed"]);

      refuseRefresh = false;
      omitRefreshScope = true;
      heldRefresh = undefined;
      const pendingPartialRenewal = await connect();
      const partialRenewal = await run(
        engine.managedAccounts.completeBrokeredOAuth(pendingPartialRenewal),
      );
      const callPartial = () =>
        run(
          engine.tools.call({
            app: brokered.app.id,
            tool: ToolName.make("probe"),
            input: {},
            accounts: { app: {}, user: { service: [partialRenewal.id] } },
          }),
        );
      await expect(callPartial()).rejects.toMatchObject({ _tag: "OAuthRenewalFailed" });
      await expect(callPartial()).rejects.toMatchObject({
        _tag: "OAuthReconnectRequired",
        reason: "scope_missing",
      });
      expect(grantsToPurge).toEqual([revokedGrant.id, partialRenewal.id]);
      expect(revoked).toContain(pendingPartialRenewal.attemptId);
      expect(observed).toEqual(["Bearer broker-access-renewed"]);
    }
    const tables = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{
          table_schema: string;
        }>`SELECT table_schema FROM information_schema.tables WHERE table_schema = ${schema}`;
      }),
    );
    expect(tables.length).toBeGreaterThan(10);
    // Builds link the Host's framework: the registry is never asked for it.
    expect(requested.filter((path) => path !== "/secret")).toEqual([]);
    console.log("Plugin runtime after plugin", ownedRuntimeProcesses());
  },
);
