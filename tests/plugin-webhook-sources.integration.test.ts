import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";
import { sql } from "kysely";
import { expect, test, vi, type TestContext } from "vitest";
import {
  makePluginEngineStorage,
  OwnerId,
  type PluginEngine,
  WebhookSourceHost,
} from "@opensteer/plugin-engine-sdk/core";
import { memoryBlobStore } from "@opensteer/plugin-engine-sdk/blobs";
import { startScheduleWorker } from "@opensteer/plugin-engine-sdk/scheduling";
import { createDatabase, readHomeWorkInFlight } from "../packages/database/src/index.js";
import { cloneTestDatabase } from "../packages/database/src/test-database.test-support.js";
import { seedPersonalFixture } from "../packages/database/src/personal-fixture.test-support.js";
import { ofNoCompany } from "../packages/database/src/company.test-support.js";
import { databaseMainComputerState } from "../apps/host/src/main-computer/main-computer-state.js";
import { MainComputerSeal } from "../apps/host/src/main-computer/seal.js";
import { engineAccounts } from "../apps/host/src/plugins/engine-accounts.js";
import { pluginWebhookChangesUnderWay } from "../apps/host/src/plugins/engine-storage.js";
import { database } from "../packages/plugin-engine/sdk/src/implementation/database.ts";
import { hostCrypto } from "../packages/plugin-engine/sdk/src/implementation/host-crypto.ts";
import { makeWebhookSources } from "../packages/plugin-engine/sdk/src/implementation/webhook-sources.ts";

async function fixture(context: TestContext) {
  const clone = await cloneTestDatabase("host");
  const home = ofNoCompany(createDatabase({ connectionString: clone.url }));
  const state = databaseMainComputerState(home);
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      NodeServices.layer,
      Digest.layerWebCrypto,
      SecureRandom.layerWebCrypto,
      PgClient.layer({
        url: Redacted.make(clone.url),
        startupParameters: { search_path: "plugin_engine", timezone: "UTC" },
      }),
    ),
  );
  context.onTestFinished(async () => {
    await runtime.dispose();
    await home.destroy();
  });
  await seedPersonalFixture(home, "/tmp/webhook-sources");
  await state.ensure();
  // Stand-ins for the subscription the provider already has and for the account status check.
  const list = vi.fn(() =>
    Effect.succeed([
      {
        key: "setup-test",
        id: "whk_test",
        sourceAccount: "acc_test",
        status: "active",
      },
    ]),
  );
  const remove = vi.fn(() => Effect.succeed({ status: "stopped" }));
  const reconnect = vi.fn(() => Effect.succeed("acc_test"));
  const { sources, store } = await runtime.runPromise(
    Effect.gen(function* () {
      const client = yield* SqlClient.SqlClient;
      yield* client.unsafe("CREATE SCHEMA IF NOT EXISTS plugin_engine");
      const storage = yield* makePluginEngineStorage({ provider: "postgresql" });
      yield* storage.migrate;
      const { hooks } = engineAccounts({
        sql: client,
        owner: OwnerId.make("personal"),
        blobs: memoryBlobStore(),
        engine: Effect.die("No other calls into the engine are expected"),
        company: () => false,
        authorizeBackground: () => Effect.void,
        scheduleAccess: () => Effect.succeed(undefined),
      });
      // Setup on an app without an active version records that it needs one.
      yield* client`insert into plugin_engine_apps
      (id, code, repository, owner, name, active_deployment, copied_from, created_at, slug)
      values ('app_hooks', 'code_hooks', null, 'personal', 'Hooks', null, null, now(), 'hooks')`;
      yield* client`insert into plugin_engine_webhook_sources
      (id, app, owner, account, actor, accounts, config, revision, status, failure,
       reconciled_deployment, lease, lease_until, created_at, retries)
      values ('src_test', 'app_hooks', 'personal', 'acc_test', null, '{}', '{}', 1,
         'pending', null, null, null, now(), now(), 0)`;
      const sources = makeWebhookSources(database(storage), yield* hostCrypto, hooks, {
        webhooks: { list, remove },
        accountNeedingReconnect: reconnect,
      } as unknown as Parameters<typeof makeWebhookSources>[3]);
      return { sources, store: storage.reactivity };
    }),
  );
  const read = async () =>
    (await sql`select * from plugin_engine.plugin_engine_webhook_sources`.execute(home)).rows;
  const renew = () =>
    state.recordLeaseRenewed({ renewedAt: new Date(), leaseUntil: new Date(Date.now() + 600_000) });
  const tick = () => runtime.runPromise(sources.tick(1));
  const seal = new MainComputerSeal({
    state,
    inFlight: () => readHomeWorkInFlight(home),
    webhookChangesUnderWay: () => pluginWebhookChangesUnderWay(home),
    stopRun: async () => {},
    settle: async () => {},
    wakeWork: () => {},
    graceMs: 0,
    stopGraceMs: 0,
  });
  return { home, state, read, renew, tick, list, remove, reconnect, seal, sources, store, runtime };
}

test("a full batch of webhook work waits for the Home and resumes after a cancelled switch", async (context) => {
  const { home, read, renew, tick, list, seal, sources, store, runtime } = await fixture(context);
  const initial = await read();
  expect(await tick()).toBe(false);
  expect(await read()).toEqual(initial);
  await seal.seal("trf_hooks");
  await renew();
  expect(await tick()).toBe(false);
  expect(await read()).toEqual(initial);
  expect(list).not.toHaveBeenCalled();
  // Let the real worker see the held Home before cancelling. No wake is sent on unseal.
  const firstPass = Promise.withResolvers<void>();
  const engine = {
    scheduler: {
      recover: () => Effect.void,
      tick: () => Effect.void,
      nextWake: Effect.succeed(null),
    },
    [WebhookSourceHost]: {
      tick: sources.tick,
      nextWake: sources.nextWake.pipe(Effect.tap(() => Effect.sync(firstPass.resolve))),
    },
  } as unknown as PluginEngine;
  await runtime.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* startScheduleWorker(engine, store, () => Effect.void, {
          runner: "host",
          concurrency: 1,
          pollMilliseconds: 1000,
        });
        yield* Effect.promise(async () => {
          await firstPass.promise;
          expect(await read()).toEqual(initial);
          await seal.unseal("trf_hooks");
          await vi.waitFor(
            async () =>
              expect(await read()).toMatchObject([
                { status: "needs-setup", failure: "deployment", lease: null },
              ]),
            { timeout: 12_000 },
          );
        });
      }),
    ),
  );
  expect(list).toHaveBeenCalledOnce();
  // The worker has stopped. A full batch it can claim still asks for another immediate pass.
  await sql`update plugin_engine.plugin_engine_webhook_sources set status = 'pending',
    failure = null, retries = 0, lease_until = now() at time zone 'UTC'`.execute(home);
  expect(await tick()).toBe(true);
  expect(await tick()).toBe(false);
});

test("a switch sees webhook cleanup in progress and can continue once it finishes", async (context) => {
  const { home, read, renew, tick, remove, seal } = await fixture(context);
  await sql`update plugin_engine.plugin_engine_webhook_sources set status = 'removing'`.execute(
    home,
  );
  const initial = await read();
  expect(await tick()).toBe(false);
  expect(await read()).toEqual(initial);
  await renew();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  remove.mockImplementationOnce(() =>
    Effect.promise(async () => {
      entered.resolve();
      await finish.promise;
      return { status: "stopped" };
    }),
  );
  const running = tick();
  try {
    await Promise.race([
      entered.promise,
      running.then(() => {
        throw new Error("No cleanup began");
      }),
    ]);
    await expect(seal.seal("trf_hooks")).rejects.toMatchObject({
      name: "SealStillInFlight",
      retryable: true,
    });
    expect(await pluginWebhookChangesUnderWay(home)).toBe(1);
  } finally {
    finish.resolve();
    await running;
  }
  expect(remove).toHaveBeenCalledOnce();
  expect(await read()).toEqual([]);
  await seal.seal("trf_hooks");
});

test("a switch waits for a live webhook lease but not an expired claim or a future retry", async (context) => {
  const { home, seal } = await fixture(context);
  await sql`update plugin_engine.plugin_engine_webhook_sources set lease = 'interrupted',
    lease_until = (clock_timestamp() at time zone 'UTC') + interval '120 seconds'`.execute(home);
  await expect(seal.seal("trf_hooks")).rejects.toMatchObject({
    name: "SealStillInFlight",
    retryable: true,
  });
  await sql`update plugin_engine.plugin_engine_webhook_sources set
    lease_until = (clock_timestamp() at time zone 'UTC') - interval '1 second'`.execute(home);
  await seal.seal("trf_hooks");
  await sql`update plugin_engine.plugin_engine_webhook_sources set status='failed', lease = null,
    lease_until = (clock_timestamp() at time zone 'UTC') + interval '1 hour'`.execute(home);
  await seal.seal("trf_hooks");
});

test("only the current Home advances the retry for a webhook waiting for sign-in", async (context) => {
  const { home, state, read, renew, tick, reconnect, list } = await fixture(context);
  await sql`insert into plugin_engine.plugin_engine_deployments
    (id, code, owner, build, requirements, created_at, source_commit, file_count)
    values ('dpl_hooks', 'code_hooks', 'personal', 'bld_hooks', '{"accounts":{}}', now(), null, 1)`.execute(
    home,
  );
  await sql`update plugin_engine.plugin_engine_apps set active_deployment='dpl_hooks'`.execute(
    home,
  );
  const due = () =>
    sql`update plugin_engine.plugin_engine_webhook_sources set
      status='needs-setup', failure='accounts', lease_until='2000-01-01'`.execute(home);
  await due();
  const initial = await read();
  expect(await tick()).toBe(false);
  expect(await read()).toEqual(initial);
  await renew();
  expect(await tick()).toBe(false);
  expect(await read()).toMatchObject([
    { status: "needs-setup", failure: "accounts", retries: 1, lease: null },
  ]);
  await due();
  await state.recordSuperseded({ epoch: 2, at: new Date() });
  const moved = await read();
  expect(await tick()).toBe(false);
  expect(await read()).toEqual(moved);
  expect(reconnect).toHaveBeenCalledOnce();
  expect(list).not.toHaveBeenCalled();
});
