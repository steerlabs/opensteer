import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import { sql, type Kysely } from "kysely";
import { expect } from "vitest";
import { deviceAccessRulesMigrationName } from "./device-access-rules-migration.js";
import { hostPluginsMigrationName } from "./host-plugins-migration.js";
import { guestTabTombstonesMigrationName } from "./guest-tab-tombstones-migration.js";
import { initializePluginHistory, resultsThrough } from "./migration-replay.test-support.js";
import {
  browserSourceReconnectMigrationName,
  uiRestoreMigrationName,
  hostedPreviewMigrationName,
  pluginAccountAccessMigrationName,
  pluginRulesMigrationName,
  heldRequestStopCauseMigrationName,
  browserSessionAccountGrantMigrationName,
  taskGroupOrderMigrationName,
  taskGroupPinsMigrationName,
  interruptedRunsNotNewsMigrationName,
  builtinPluginToolsMigrationName,
  pluginInstallationsMigrationName,
  builtinToolsContractMigrationName,
  devicePermissionRequestsMigrationName,
  mainComputerStatusFeedMigrationName,
  restorePauseMigrationName,
  runStartProofMigrationName,
  waitingCloudComputerMigrationName,
  taskGroupsMigrationName,
  migrateToLatest,
} from "./migrations.js";
import type { DatabaseSchema } from "./schema.js";
import { describeStore } from "./store.integration.test-support.js";

const digest = (char: string) => char.repeat(64);
const sandbox = {
  deploymentId: "dep_1",
  buildId: "build_1",
  sourceRef: "ref",
  sourceCommit: null,
  hasPage: false,
};

/** Writes as the previous Home does: it names none of the columns the update adds. */
async function previousHomeWrites(
  database: Kysely<DatabaseSchema>,
  input: { pluginId: string; ownerId: string; threadId: string; runId: string; execution: string },
) {
  await sql`insert into plugins (id, owner_id, name, source, latest_version, active_version,
      active_version_base, created_at, updated_at)
    values (${input.pluginId}, ${input.ownerId}, 'Old plugin', '{}'::jsonb, 0, null, null, now(), now())
    on conflict (id) do nothing`.execute(database);
  await sql`insert into plugin_versions (plugin_id, version, sandbox, page_source, created_at)
    values (${input.pluginId}, 1, ${JSON.stringify(sandbox)}::jsonb, null, now())
    on conflict do nothing`.execute(database);
  await sql`update plugins set latest_version = 1, active_version = 1, active_version_base = 1
    where id = ${input.pluginId}`.execute(database);
  await sql`insert into plugin_executions (id, owner_user_id, thread_id, run_id, caller, mode,
      state, handoff)
    values (${input.execution}, ${input.ownerId}, ${input.threadId}, ${input.runId}, 'agent',
      'ask', 'completed', false)`.execute(database);
}

describeStore(
  "the update that adds plugins of the host format",
  (it) => {
    it("keeps every existing plugin and execution on the engine, and a previous Home writing", async ({
      storeFixture: { database },
    }) => {
      const fixture = await seedPrivatePublisher(database);
      const ids = {
        pluginId: "app_old",
        ownerId: fixture.userId,
        threadId: fixture.threadId,
        runId: fixture.runId,
      };
      await previousHomeWrites(database, { ...ids, execution: "pex_before" });

      expect(
        resultsThrough(runStartProofMigrationName, (await migrateToLatest(database)).results),
      ).toEqual([
        { migrationName: hostPluginsMigrationName, direction: "Up", status: "Success" },
        { migrationName: browserSourceReconnectMigrationName, direction: "Up", status: "Success" },
        { migrationName: uiRestoreMigrationName, direction: "Up", status: "Success" },
        { migrationName: guestTabTombstonesMigrationName, direction: "Up", status: "Success" },
        { migrationName: hostedPreviewMigrationName, direction: "Up", status: "Success" },
        { migrationName: pluginAccountAccessMigrationName, direction: "Up", status: "Success" },
        { migrationName: deviceAccessRulesMigrationName, direction: "Up", status: "Success" },
        { migrationName: pluginRulesMigrationName, direction: "Up", status: "Success" },
        { migrationName: heldRequestStopCauseMigrationName, direction: "Up", status: "Success" },
        {
          migrationName: browserSessionAccountGrantMigrationName,
          direction: "Up",
          status: "Success",
        },
        { migrationName: taskGroupsMigrationName, direction: "Up", status: "Success" },
        { migrationName: taskGroupOrderMigrationName, direction: "Up", status: "Success" },
        { migrationName: taskGroupPinsMigrationName, direction: "Up", status: "Success" },
        {
          migrationName: interruptedRunsNotNewsMigrationName,
          direction: "Up",
          status: "Success",
        },
        { migrationName: builtinPluginToolsMigrationName, direction: "Up", status: "Success" },
        { migrationName: pluginInstallationsMigrationName, direction: "Up", status: "Success" },
        { migrationName: builtinToolsContractMigrationName, direction: "Up", status: "Success" },
        {
          migrationName: devicePermissionRequestsMigrationName,
          direction: "Up",
          status: "Success",
        },
        { migrationName: mainComputerStatusFeedMigrationName, direction: "Up", status: "Success" },
        { migrationName: restorePauseMigrationName, direction: "Up", status: "Success" },
        { migrationName: runStartProofMigrationName, direction: "Up", status: "Success" },
        { migrationName: waitingCloudComputerMigrationName, direction: "Up", status: "Success" },
      ]);
      await previousHomeWrites(database, { ...ids, execution: "pex_after" });
      expect((await migrateToLatest(database)).results).toEqual([]);

      // These columns remain in the released migration, outside the classic engine types.
      expect(
        await database
          .selectFrom("pluginVersions")
          .select(["pluginId", "sandbox", sql`host`.as("host")])
          .execute(),
      ).toEqual([{ pluginId: "app_old", sandbox, host: null }]);
      expect(
        await database
          .selectFrom("pluginExecutions")
          .select(["id", sql`runner`.as("runner"), sql`host_call`.as("hostCall")])
          .orderBy("id")
          .execute(),
      ).toEqual([
        { id: "pex_after", runner: "engine", hostCall: null },
        { id: "pex_before", runner: "engine", hostCall: null },
      ]);
      for (const table of [
        "plugin_host_builds",
        "plugin_host_tools",
        "plugin_host_state",
        "plugin_host_runs",
        "plugin_host_settings",
      ])
        expect(
          (await sql<{ count: string }>`select count(*) from ${sql.table(table)}`.execute(database))
            .rows,
        ).toEqual([{ count: "0" }]);
    });

    it("refuses an execution whose runner and call disagree, and a version with two kinds of code", async ({
      storeFixture: { database },
    }) => {
      const fixture = await seedPrivatePublisher(database);
      await migrateToLatest(database);
      const execution = (id: string, runner: string, hostCall: unknown) =>
        sql`insert into plugin_executions (id, owner_user_id, thread_id, run_id, caller, mode,
            state, handoff, runner, host_call)
          values (${id}, ${fixture.userId}, ${fixture.threadId}, ${fixture.runId}, 'agent', 'ask',
            'running', false, ${runner}, ${hostCall === null ? null : JSON.stringify(hostCall)}::jsonb)`.execute(
          database,
        );
      await expect(execution("pex_host_bare", "host", null)).rejects.toThrow(
        /plugin_executions_host_call/u,
      );
      await expect(execution("pex_engine_call", "engine", { round: 0 })).rejects.toThrow(
        /plugin_executions_host_call/u,
      );
      await expect(execution("pex_other", "other", null)).rejects.toThrow(/check constraint/u);
      await execution("pex_host", "host", { round: 0 });

      await sql`insert into plugins (id, owner_id, name, source, latest_version, active_version,
          active_version_base, created_at, updated_at)
        values ('app_host', ${fixture.userId}, 'Host plugin', '{}'::jsonb, 0, null, null, now(), now())`.execute(
        database,
      );
      const host = { build: digest("a"), sourceDigest: digest("b") };
      const version = (number: number, parts: { sandbox?: unknown; host?: unknown }) =>
        sql`insert into plugin_versions (plugin_id, version, sandbox, host, page_source, created_at)
          values ('app_host', ${number}, ${parts.sandbox ? JSON.stringify(parts.sandbox) : null}::jsonb,
            ${parts.host ? JSON.stringify(parts.host) : null}::jsonb, null, now())`.execute(
          database,
        );
      await expect(version(1, { sandbox, host })).rejects.toThrow(/plugin_versions_one_code/u);
      await version(1, { sandbox: { ...sandbox, accountsOnly: true }, host });
      await version(2, { host });
      await expect(version(3, {})).rejects.toThrow(/plugin_versions_has_part/u);
      await expect(
        sql`insert into plugin_host_builds (digest, description) values ('not-a-digest', '{}')`.execute(
          database,
        ),
      ).rejects.toThrow(/check constraint/u);
    });
  },
  (database) => initializePluginHistory(database, hostPluginsMigrationName),
);
