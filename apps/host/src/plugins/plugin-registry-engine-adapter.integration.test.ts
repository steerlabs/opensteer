import { randomUUID } from "node:crypto";
import type { UserId } from "@opensteer/core";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import {
  createDatabase,
  withDatabaseTransaction,
  MigrationLineageError,
  PluginAgentStore,
  effectivePluginRule,
  migrateToLatest,
  migrationProvider,
  pluginConnectionsMigrationName,
  pluginRegistryMigrationName,
  pluginServerCutoverMigrationName,
  pluginHostedVersionsMigrationName,
  pluginFinalCutoverMigrationName,
  pluginAccessOffOrAllMigrationName,
  pluginPartsContractMigrationName,
  pluginWorkflowAuthorityMigrationName,
  uiBuildConnectionsMigrationName,
  pluginServerAdmissionMigrationName,
  defaultPluginsMigrationName,
  uiUpdatesMigrationName,
  phoneLayoutsMigrationName,
  directMessagesMigrationName,
  plannedRunnerStopsMigrationName,
  answerAttachmentsMigrationName,
  agentEntityMigrationName,
  uiReviewMigrationName,
  hostPluginsMigrationName,
  browserSourceReconnectMigrationName,
  uiRestoreMigrationName,
  guestTabTombstonesMigrationName,
  hostedPreviewMigrationName,
  pluginAccountAccessMigrationName,
  taskArrangementMigrationName,
  taskMessageModelMigrationName,
  harnessAuthRefusalMigrationName,
  deviceAccessRulesMigrationName,
  pluginRulesMigrationName,
  scriptReviewMigrationName,
  taskStartsFreshMigrationName,
  heldRequestStopCauseMigrationName,
  unifiedPhonesMigrationName,
  browserSessionAccountGrantMigrationName,
  taskGroupOrderMigrationName,
  taskGroupPinsMigrationName,
  builtinPluginToolsMigrationName,
  pluginInstallationsMigrationName,
  builtinToolsContractMigrationName,
  taskGroupsMigrationName,
  usageLimitRecoveryMigrationName,
  messagePhaseMigrationName,
  interruptedRunsNotNewsMigrationName,
  requestReceiptsMigrationName,
  hostedBrowserTabsMigrationName,
  attemptAgentHomeMigrationName,
  providerCatalogV2MigrationName,
  devicePermissionRequestsMigrationName,
  mainComputerStatusFeedMigrationName,
  restorePauseMigrationName,
  runStartProofMigrationName,
  workFollowsMainComputerMigrationName,
  waitingCloudComputerMigrationName,
  type DatabaseSchema,
} from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import {
  historicalPluginReaders,
  resultsThrough,
} from "@opensteer/database/test-support/migrations";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import { emptyPublicSchema } from "@opensteer/database/test-support/released-home";
import { makePluginEngineStorage } from "@opensteer/plugin-engine-sdk";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";
import { sql, type Kysely } from "kysely";
import { beforeEach, expect, it } from "vitest";
import {
  migrateEngineProduct,
  settleRestoredPluginWork,
  skipRestoredPluginSchedules,
} from "./engine-storage.js";

/** The engine catalogue adapter on the engine's own schema, built by the engine's migrations. */

let url: string;
let database: Kysely<DatabaseSchema>;
/**
 * A session that names the engine's tables unqualified, as the engine does. The lock order
 * checker resolves the Host tables of deferred triggers unqualified too, so public follows.
 */
let engine: Kysely<unknown>;
/** A plugin's registry row as the stage 4 schema holds it. */
const registry = {
  get: (ownerId: UserId, pluginId: string) =>
    historicalPluginReaders(database)
      .selectFrom("plugins")
      .selectAll()
      .where("ownerId", "=", ownerId)
      .where("id", "=", pluginId)
      .executeTakeFirst(),
};

const through = (last: string) => ({
  async getMigrations() {
    return Object.fromEntries(
      Object.entries(await migrationProvider().getMigrations()).filter(([name]) => name <= last),
    );
  },
});
const stage4 = through(pluginHostedVersionsMigrationName);

const versions = (pluginId: string, schema: "historical" | "current" = "historical") =>
  (schema === "historical" ? historicalPluginReaders(database) : database)
    .selectFrom("pluginVersions")
    .selectAll()
    .where("pluginId", "=", pluginId)
    .orderBy("version")
    .execute();

beforeEach(async (context) => {
  const clone = await cloneTestDatabase("host");
  url = clone.url;
  database = createDatabase<DatabaseSchema>({ connectionString: url });
  const session = new URL(url);
  session.searchParams.set("options", "-c search_path=plugin_engine,public");
  engine = createDatabase<unknown>({ connectionString: session.toString() });
  context.onTestFinished(async () => {
    try {
      await engine.destroy();
      await database.destroy();
    } finally {
      await clone.drop();
    }
  });
});

/** The engine's tables as `startEngine` creates them, optionally without its product tables. */
async function createEngineSchema(product: boolean) {
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      NodeServices.layer,
      Digest.layerWebCrypto,
      SecureRandom.layerWebCrypto,
      PgClient.layer({
        url: Redacted.make(url),
        startupParameters: { search_path: "plugin_engine", timezone: "UTC" },
        maxConnections: 1,
      }),
    ),
  );
  try {
    await runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* SqlClient.SqlClient;
        yield* client.unsafe("CREATE SCHEMA IF NOT EXISTS plugin_engine");
        const storage = yield* makePluginEngineStorage({ provider: "postgresql" });
        yield* storage.migrate;
        if (product) {
          yield* migrateEngineProduct(client);
          yield* client`select public.install_engine_plugin_registry_adapter()`;
        }
      }),
    );
  } finally {
    await runtime.dispose();
  }
}

/** The rows the engine writes for an install: a deployment of a code, and the app naming it. */
async function engineInstall(input: {
  id: string;
  name: string;
  slug: string;
  deployment: string;
}) {
  const code = `code_${input.id}`;
  await engine.transaction().execute(async (tx) => {
    await sql`insert into plugin_engine_deployments
      (id, code, owner, build, requirements, created_at, source_commit, file_count)
      values (${input.deployment}, ${code}, 'personal', ${`build_${input.deployment}`}, '{}',
        now() at time zone 'UTC', null, 1)`.execute(tx);
    await sql`insert into plugin_engine_apps
      (id, code, repository, owner, name, active_deployment, copied_from, created_at, slug)
      values (${input.id}, ${code}, null, 'personal', ${input.name}, ${input.deployment}, null,
        now() at time zone 'UTC', ${input.slug})`.execute(tx);
  });
}

/** The engine's rename moves the name and its derived slug in one statement. */
const engineRename = (id: string, name: string, slug: string) =>
  sql`update plugin_engine_apps set name = ${name}, slug = ${slug} where id = ${id}`.execute(
    engine,
  );

async function owner() {
  return (await database.selectFrom("personalSettings").select("ownerId").executeTakeFirstOrThrow())
    .ownerId;
}

it("installs on an engine created after the Home migration and frees a renamed plugin's namespace", async () => {
  await sql.raw(emptyPublicSchema()).execute(database);
  await migrateToLatest(database, stage4);
  await seedPersonalFixture(database, "/tmp/engine-adapter");
  await createEngineSchema(true);
  expect(
    (
      await sql<{ table: string }>`select c.relname as table from pg_trigger t
        join pg_class c on c.oid = t.tgrelid where t.tgname = 'mirror_registry_engine' order by 1`.execute(
        database,
      )
    ).rows.map((row) => row.table),
  ).toEqual(["opensteer_resource_creations", "plugin_engine_apps", "plugin_engine_deployments"]);

  const first = `app_${randomUUID()}`;
  const second = `app_${randomUUID()}`;
  await engineInstall({ id: first, name: "Notes", slug: "notes", deployment: "dpl_first" });
  const ownerId = await owner();
  expect(await registry.get(ownerId, first)).toMatchObject({
    name: "Notes",
    namespace: "notes",
    activeVersion: 1,
    latestVersion: 1,
  });
  await engineRename(first, "Journal", "journal");
  expect(await registry.get(ownerId, first)).toMatchObject({
    name: "Journal",
    namespace: "journal",
  });
  // Another plugin takes the freed name, by install and then by rename.
  await engineInstall({ id: second, name: "Notes", slug: "notes", deployment: "dpl_second" });
  expect(await registry.get(ownerId, second)).toMatchObject({
    namespace: "notes",
    activeVersion: 1,
  });
  await engineRename(second, "Diary", "diary");
  await engineRename(first, "Notes", "notes");
  expect(await registry.get(ownerId, first)).toMatchObject({ name: "Notes", namespace: "notes" });
  expect(await registry.get(ownerId, second)).toMatchObject({ name: "Diary", namespace: "diary" });

  // A receipt the registry cannot place still commits; the engine's install is not undone.
  await sql`insert into opensteer_resource_creations (owner, key, kind, result)
    values ('personal', 'foreign-key', 'plugin', jsonb_build_object('status','installed','origin','catalog',
      'plugin', jsonb_build_object('id', ${first}::text), 'version', jsonb_build_object('id','dpl_second')))`.execute(
    engine,
  );
  expect(
    await historicalPluginReaders(database)
      .selectFrom("pluginVersions")
      .select(["pluginId", "publishKey"])
      .where("publishKey", "is not", null)
      .execute(),
  ).toEqual([]);
  await sql`insert into opensteer_resource_creations (owner, key, kind, result)
    values ('personal', 'install-key', 'plugin', jsonb_build_object('status','installed','origin','catalog',
      'plugin', jsonb_build_object('id', ${second}::text), 'version', jsonb_build_object('id','dpl_second')))`.execute(
    engine,
  );
  expect(await versions(second)).toMatchObject([
    { version: 1, publishKey: "install-key", sandbox: { deploymentId: "dpl_second" } },
  ]);
  expect(await registry.get(ownerId, second)).toMatchObject({ source: { kind: "catalog" } });

  // A deployment of the same code by another owner, which the engine's keys accept as active,
  // projects as inactive.
  await sql`insert into plugin_engine_deployments
    (id, code, owner, build, requirements, created_at, source_commit, file_count)
    values ('dpl_foreign', ${`code_${first}`}, 'other', 'build', '{}', now() at time zone 'UTC', null, 1)`.execute(
    engine,
  );
  await sql`update plugin_engine_apps set active_deployment = 'dpl_foreign' where id = ${first}`.execute(
    engine,
  );
  expect(await registry.get(ownerId, first)).toMatchObject({
    activeVersion: null,
    latestVersion: 1,
  });

  // A rerun of every engine projection and the installer changes no registry row.
  const snapshot = async () =>
    (
      await sql`select xmin::text as xmin, plugin.*, (select json_agg(version order by version.version)
        from plugin_registry_versions version where version.plugin_id = plugin.id) as versions
        from plugin_registry_plugins plugin order by plugin.id`.execute(database)
    ).rows;
  const before = await snapshot();
  await sql`select registry_engine_app(id) from plugin_engine_apps order by id`.execute(engine);
  await sql`select install_engine_plugin_registry_adapter()`.execute(database);
  expect(await snapshot()).toEqual(before);
});

it("migrates engine tables that predate the product tables, then installs the receipt adapter", async () => {
  await sql.raw(emptyPublicSchema()).execute(database);
  await migrateToLatest(database, {
    async getMigrations() {
      return Object.fromEntries(
        Object.entries(await migrationProvider().getMigrations()).filter(
          ([name]) => name < pluginRegistryMigrationName,
        ),
      );
    },
  });
  await seedPersonalFixture(database, "/tmp/engine-adapter");
  await createEngineSchema(false);
  expect(
    (
      await sql<{
        present: boolean;
      }>`select to_regclass('plugin_engine.opensteer_resource_creations') is not null as present`.execute(
        database,
      )
    ).rows,
  ).toEqual([{ present: false }]);
  const id = `app_${randomUUID()}`;
  await engineInstall({ id, name: "Notes", slug: "notes", deployment: "dpl_first" });

  expect((await migrateToLatest(database, stage4)).results).toEqual([
    { migrationName: pluginRegistryMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginServerCutoverMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginConnectionsMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginHostedVersionsMigrationName, direction: "Up", status: "Success" },
  ]);
  const ownerId = await owner();
  expect(await registry.get(ownerId, id)).toMatchObject({ namespace: "notes", activeVersion: 1 });

  await createEngineSchema(true);
  await sql`insert into opensteer_resource_creations (owner, key, kind, result)
    values ('personal', 'install-key', 'plugin', jsonb_build_object('status','installed','origin','files',
      'plugin', jsonb_build_object('id', ${id}::text), 'version', jsonb_build_object('id','dpl_first')))`.execute(
    engine,
  );
  expect(await versions(id)).toMatchObject([{ version: 1, publishKey: "install-key" }]);
  expect(await registry.get(ownerId, id)).toMatchObject({ source: { kind: "files" } });
  const previousHome = through(hostedPreviewMigrationName);
  expect((await migrateToLatest(database, previousHome)).results).toEqual([
    { migrationName: pluginFinalCutoverMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginAccessOffOrAllMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginPartsContractMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginWorkflowAuthorityMigrationName, direction: "Up", status: "Success" },
    { migrationName: uiBuildConnectionsMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginServerAdmissionMigrationName, direction: "Up", status: "Success" },
    { migrationName: defaultPluginsMigrationName, direction: "Up", status: "Success" },
    { migrationName: uiUpdatesMigrationName, direction: "Up", status: "Success" },
    { migrationName: phoneLayoutsMigrationName, direction: "Up", status: "Success" },
    { migrationName: directMessagesMigrationName, direction: "Up", status: "Success" },
    { migrationName: plannedRunnerStopsMigrationName, direction: "Up", status: "Success" },
    { migrationName: answerAttachmentsMigrationName, direction: "Up", status: "Success" },
    { migrationName: agentEntityMigrationName, direction: "Up", status: "Success" },
    { migrationName: uiReviewMigrationName, direction: "Up", status: "Success" },
    { migrationName: hostPluginsMigrationName, direction: "Up", status: "Success" },
    { migrationName: browserSourceReconnectMigrationName, direction: "Up", status: "Success" },
    { migrationName: uiRestoreMigrationName, direction: "Up", status: "Success" },
    { migrationName: guestTabTombstonesMigrationName, direction: "Up", status: "Success" },
    { migrationName: hostedPreviewMigrationName, direction: "Up", status: "Success" },
  ]);
  // A Home upgraded in place keeps both kinds of switch and the original version attribution.
  const other = `app_${randomUUID()}`;
  await sql`insert into plugin_agent_settings (owner_user_id, plugin_id, access, author, version_authors)
    values (${ownerId}, ${id}, 'all', 'agent', '{"dpl_first":"agent"}'),
           (${ownerId}, ${other}, 'off', 'catalog', '{}')
    on conflict (owner_user_id, plugin_id) do update set access = excluded.access,
      author = excluded.author, version_authors = excluded.version_authors`.execute(database);
  const prior = await versions(id, "current");
  expect(
    (await migrateToLatest(database, through(harnessAuthRefusalMigrationName))).results,
  ).toEqual([
    { migrationName: pluginAccountAccessMigrationName, direction: "Up", status: "Success" },
    { migrationName: taskArrangementMigrationName, direction: "Up", status: "Success" },
    { migrationName: taskMessageModelMigrationName, direction: "Up", status: "Success" },
    { migrationName: harnessAuthRefusalMigrationName, direction: "Up", status: "Success" },
  ]);
  const damaged = `app_${randomUUID()}`;
  const empty = `app_${randomUUID()}`;
  await sql`update plugin_agent_settings set account_access='[{"accountId":"acc_a","access":"read"},{"accountId":"acc_b","access":"read-write"}]' where plugin_id=${id}`.execute(
    database,
  );
  await sql`insert into plugin_agent_settings (owner_user_id, plugin_id, access, author, account_access)
    values (${ownerId},${empty},'all','catalog','[]'),
    (${ownerId},${damaged},'all','catalog','[{"accountId":"acc_valid","access":"read-write"},{"accountId":"acc_b","access":"invalid"}]')`.execute(
    database,
  );
  expect(
    resultsThrough(runStartProofMigrationName, (await migrateToLatest(database)).results),
  ).toEqual([
    { migrationName: deviceAccessRulesMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginRulesMigrationName, direction: "Up", status: "Success" },
    { migrationName: scriptReviewMigrationName, direction: "Up", status: "Success" },
    { migrationName: taskStartsFreshMigrationName, direction: "Up", status: "Success" },
    { migrationName: heldRequestStopCauseMigrationName, direction: "Up", status: "Success" },
    { migrationName: unifiedPhonesMigrationName, direction: "Up", status: "Success" },
    { migrationName: browserSessionAccountGrantMigrationName, direction: "Up", status: "Success" },
    { migrationName: taskGroupsMigrationName, direction: "Up", status: "Success" },
    { migrationName: taskGroupOrderMigrationName, direction: "Up", status: "Success" },
    { migrationName: usageLimitRecoveryMigrationName, direction: "Up", status: "Success" },
    { migrationName: messagePhaseMigrationName, direction: "Up", status: "Success" },
    { migrationName: taskGroupPinsMigrationName, direction: "Up", status: "Success" },
    { migrationName: interruptedRunsNotNewsMigrationName, direction: "Up", status: "Success" },
    { migrationName: builtinPluginToolsMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginInstallationsMigrationName, direction: "Up", status: "Success" },
    { migrationName: builtinToolsContractMigrationName, direction: "Up", status: "Success" },
    { migrationName: requestReceiptsMigrationName, direction: "Up", status: "Success" },
    { migrationName: hostedBrowserTabsMigrationName, direction: "Up", status: "Success" },
    { migrationName: attemptAgentHomeMigrationName, direction: "Up", status: "Success" },
    { migrationName: providerCatalogV2MigrationName, direction: "Up", status: "Success" },
    { migrationName: devicePermissionRequestsMigrationName, direction: "Up", status: "Success" },
    { migrationName: mainComputerStatusFeedMigrationName, direction: "Up", status: "Success" },
    { migrationName: restorePauseMigrationName, direction: "Up", status: "Success" },
    { migrationName: runStartProofMigrationName, direction: "Up", status: "Success" },
    { migrationName: workFollowsMainComputerMigrationName, direction: "Up", status: "Success" },
    { migrationName: waitingCloudComputerMigrationName, direction: "Up", status: "Success" },
  ]);
  expect((await migrateToLatest(database)).results).toEqual([]);
  const store = new PluginAgentStore(database);
  expect(await store.settings(ownerId)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ pluginId: id, access: "all", author: "agent", decision: "allow" }),
      expect.objectContaining({
        pluginId: other,
        access: "off",
        author: "catalog",
        decision: "refuse",
      }),
    ]),
  );
  const migrated = await store.settings(ownerId);
  expect(migrated.find((row) => row.pluginId === damaged)).toMatchObject({
    accountRules: [],
    askUnlisted: true,
  });
  const list = migrated.find((row) => row.pluginId === id)!;
  expect(effectivePluginRule(list, "acc_a")).toEqual({
    decision: "allow",
    tools: { kind: "readOnly" },
  });
  expect(effectivePluginRule(list, "acc_b")).toEqual({ decision: "allow", tools: { kind: "all" } });
  expect(effectivePluginRule(list, "acc_future").decision).toBe("ask");
  expect(
    effectivePluginRule(
      migrated.find((row) => row.pluginId === empty)!,
      "acc_future",
    ).decision,
  ).toBe("ask");
  expect(
    effectivePluginRule(
      migrated.find((row) => row.pluginId === other)!,
      "acc_future",
    ).decision,
  ).toBe("refuse");
  expect(await versions(id, "current")).toEqual(prior);
  expect(
    (
      await database
        .selectFrom("pluginAgentSettings")
        .select("versionAuthors")
        .where("pluginId", "=", id)
        .executeTakeFirstOrThrow()
    ).versionAuthors,
  ).toEqual({ dpl_first: "agent" });
  // An older Home cannot safely interpret account limits. Keep the normal downgrade guard.
  await expect(migrateToLatest(database, previousHome)).rejects.toBeInstanceOf(
    MigrationLineageError,
  );
  expect(await versions(id, "current")).toMatchObject([{ version: 1, publishKey: "install-key" }]);
});

it("does not replay the engine's saved work or a tick due before Resume", async () => {
  await createEngineSchema(false);
  await sql`insert into plugin_engine_workflow_runs
    (id,app,owner,start_key,deployment,name,accounts,status,encrypted,created_at)
    select s,'fixture','personal',s,'v1','job','{}',s,''::bytea,now()
    from unnest(array['queued','running','complete']) s`.execute(engine);
  await sql`insert into plugin_engine_schedules
    (id,app,owner,name,timing,enabled,next_at,active_run,revision)
    values ('a','fixture','personal','job','{"kind":"interval","milliseconds":60000}',true,null,'old','old'),
    ('b','fixture','personal','minute','{"kind":"cron","calendar":{"expression":"* * * * *","timezone":"UTC"}}',true,'2026-01-01',null,'b'),
    ('c','fixture','personal','later','{"kind":"interval","milliseconds":60000}',true,'2027-01-01','later','c'),
    ('d','fixture','personal','disabled','{"kind":"interval","milliseconds":60000}',false,'2026-01-01','disabled','d')`.execute(
    engine,
  );
  await sql`insert into plugin_engine_scheduled_runs
    (id,schedule_id,app,owner,name,status,scheduled_at,started_at,runner,revision)
    values ('old','a','fixture','personal','job','running',now(),now(),'old','old'),
    ('later','c','fixture','personal','later','ready',now(),now(),'later','c')`.execute(engine);
  await sql`insert into plugin_engine_event_deliveries
    (id,subscription,event,status,attempts,next_at,lease_until,created_at)
    values ('event','sub','message','pending',0,now(),now(),now()),
    ('another','sub','other','pending',0,now(),now(),now())`.execute(engine);
  await withDatabaseTransaction(database, settleRestoredPluginWork);
  expect(
    (await sql`select status, failure from plugin_engine_workflow_runs order by id`.execute(engine))
      .rows,
  ).toEqual([
    { status: "complete", failure: null },
    ...Array(2).fill({ status: "errored", failure: "outcome_unknown" }),
  ]);
  expect(
    (await sql`select status, failure from plugin_engine_scheduled_runs`.execute(engine)).rows,
  ).toEqual(Array(2).fill({ status: "interrupted", failure: "OutcomeUnknown" }));
  expect(
    (await sql`select status from plugin_engine_event_deliveries`.execute(engine)).rows,
  ).toEqual(Array(2).fill({ status: "dropped" }));
  await withDatabaseTransaction(database, (tx) =>
    skipRestoredPluginSchedules(tx, new Date("2026-02-01T03:04:05Z")),
  );
  expect(
    (
      await sql`select active_run as active, next_at::text as due from plugin_engine_schedules order by id`.execute(
        engine,
      )
    ).rows,
  ).toEqual([
    { active: null, due: "2026-02-01 03:05:05" },
    { active: null, due: "2026-02-01 03:05:00" },
    { active: null, due: "2027-01-01 00:00:00" },
    { active: null, due: "2026-01-01 00:00:00" },
  ]);
});
