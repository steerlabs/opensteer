import {
  IdentifierNode,
  OperationNodeTransformer,
  RawNode,
  sql,
  type Generated,
  type Kysely,
  type QueryId,
} from "kysely";
import type { RunnerId, ThreadId, UserId } from "@opensteer/core";
import type { IntegrationInstallationId, IntegrationServerId } from "@opensteer/integration-core";
import type { MigrationProvider } from "kysely/migration";
import {
  applyPluginPartsContract,
  pluginPartsContractMigrationName,
} from "./plugin-parts-contract-migration.js";
import {
  directMessagesMigrationName,
  harnessAuthRefusalMigrationName,
  scriptReviewMigrationName,
  migrateToLatest,
  migrationProvider,
  pluginFinalCutoverMigrationName,
  taskArrangementMigrationName,
  taskMessageModelMigrationName,
  taskStartsFreshMigrationName,
  unifiedPhonesMigrationName,
  usageLimitRecoveryMigrationName,
  messagePhaseMigrationName,
  requestReceiptsMigrationName,
  hostedBrowserTabsMigrationName,
  attemptAgentHomeMigrationName,
  workFollowsMainComputerMigrationName,
  providerCatalogV2MigrationName,
  messageExecutionMigrationName,
  aiSetupMigrationName,
  causalChainsWithoutBudgetsMigrationName,
  hostedNameMigrationName,
  extraModelsMigrationName,
  backgroundWorkMigrationName,
  taskListMigrationName,
} from "./migrations.js";
import type {
  AppKvTable,
  AppTable,
  AppVersionTable,
  DatabaseSchema,
  IntegrationServerSecretTable,
  IntegrationServerTable,
  JsonColumn,
  PluginStaticPages,
  Timestamp,
} from "./schema.js";

interface HistoricalPluginVersion extends Omit<DatabaseSchema["pluginVersions"], "server"> {
  server: JsonColumn<
    | {
        readonly kind: "http";
        readonly source: "in-place" | "package";
        readonly page: boolean;
        readonly spec: import("@opensteer/core").AppServerSpec;
      }
    | {
        readonly kind: "stdio" | "attach";
        readonly source: "package";
        readonly page: false;
        readonly launch: import("@opensteer/integration-core/local-mcp").LocalMcpLaunch;
        readonly dataKey: string | null;
        readonly computerId: RunnerId | null;
        readonly serverName: string;
        readonly backendServerId: IntegrationServerId;
        readonly installationId: IntegrationInstallationId;
        readonly snapshotDigest: string | null;
        readonly connectionRequirement?: Readonly<Record<string, unknown>>;
      }
    | null
  >;
}

type HistoricalPluginPlacement = Omit<DatabaseSchema["pluginServers"], "installationId"> & {
  runtimeVersion: Generated<number | null>;
  runtimeRequested: Generated<boolean>;
  runtimeFailed: Generated<boolean>;
  runtimeStartKey: Generated<string | null>;
  runtimeOwnerAttemptId: Generated<string | null>;
  approvedLaunchDigest: Generated<string | null>;
  status: Generated<"active" | "disabled" | "needs-attention">;
};

export function historicalPluginParts(database: Kysely<DatabaseSchema>) {
  return database as unknown as Kysely<
    Omit<DatabaseSchema, "pluginServers" | "pluginVersions" | "pluginServerSecrets"> & {
      pluginServerSecrets: Omit<DatabaseSchema["pluginServerSecrets"], "installationId">;
      pluginServers: HistoricalPluginPlacement;
      pluginVersions: HistoricalPluginVersion;
    }
  >;
}

interface HistoricalPluginSchema extends Omit<DatabaseSchema, "plugins" | "pluginVersions"> {
  pluginRegistryPlugins: DatabaseSchema["plugins"];
  pluginRegistryVersions: HistoricalPluginVersion;
  apps: AppTable;
  appKv: AppKvTable;
  appVersions: AppVersionTable;
  pluginRegistryIds: {
    kind: "app" | "engine" | "package" | "local-server";
    legacyId: string;
    pluginId: string;
    packageId: string | null;
  };
  pluginRegistryVersionIds: {
    pluginId: string;
    legacyVersionId: string;
    version: number;
  };
  pluginRegistryActivePackages: {
    id: string;
    digest: string;
    manifest: Readonly<Record<string, unknown>>;
  };
  plugins: {
    id: string;
    name: string;
    scope: "deployment";

    source: JsonColumn<Readonly<Record<string, unknown>>>;
    installedBy: UserId | null;
    originConnectionId: Generated<string | null>;
    currentVersionId: string | null;
    /** The task whose agent last installed it; null for a person's install. */
    setupThreadId: Generated<ThreadId | null>;
    createdAt: Timestamp;
    updatedAt: Timestamp;
  };

  pluginVersions: {
    id: string;
    pluginId: string;
    digest: string;
    manifest: JsonColumn<Readonly<Record<string, unknown>>>;
    pages: Generated<PluginStaticPages | null>;
    /** The definition `digest` follows; null for a version stored before it was recorded. */
    packageFormat: string | null;
    createdAt: Timestamp;
  };

  integrationServerSecrets: IntegrationServerSecretTable;
  integrationServers: IntegrationServerTable & {
    /** For a server a computer runs, the launch its owner approved on it; null until then. */
    approvedLaunchDigest: Generated<string | null>;
    runtimeRequested: Generated<boolean>;
    runtimeFailed: Generated<boolean>;
    runtimeStartKey: Generated<string | null>;
    runtimeOwnerAttemptId: Generated<string | null>;
    runtimeVersion: Generated<number | null>;
  };
}

/** Test fixtures perform these queries before the plugin cutover migration. */
export function historicalPluginSchema(
  database: Kysely<DatabaseSchema>,
): Kysely<HistoricalPluginSchema> {
  return database as unknown as Kysely<HistoricalPluginSchema>;
}

class HistoricalPluginNames extends OperationNodeTransformer {
  protected override transformIdentifier(node: IdentifierNode): IdentifierNode {
    if (node.name === "plugins") return IdentifierNode.create("plugin_registry_plugins");
    if (node.name === "plugin_versions") return IdentifierNode.create("plugin_registry_versions");
    return node;
  }

  protected override transformRaw(node: RawNode, queryId?: QueryId): RawNode {
    const transformed = super.transformRaw(node, queryId);
    return RawNode.create(
      transformed.sqlFragments.map((fragment) =>
        fragment
          .replace(/\b(plugins|plugin_versions)\b/gu, (name) =>
            name === "plugins" ? "plugin_registry_plugins" : "plugin_registry_versions",
          )
          // A refused app was a blocked one before its rule was saved.
          .replace(".computer_rule is distinct from 'refuse'", ".computer_blocked_at is null"),
      ),
      transformed.parameters,
    );
  }
}

/** Exercise current store reads on a Stage 1–4 fixture with the original physical names. */
export function historicalPluginReaders(database: Kysely<DatabaseSchema>) {
  const transformer = new HistoricalPluginNames();
  return database.withPlugin({
    transformQuery: ({ node, queryId }) => transformer.transformNode(node, queryId),
    async transformResult({ result }) {
      return result;
    },
  });
}

export function pluginPartsTestMigrationProvider(): MigrationProvider {
  return {
    async getMigrations() {
      return {
        ...(await migrationProvider().getMigrations()),
        [pluginPartsContractMigrationName]: { up: applyPluginPartsContract },
      };
    },
  };
}

/** Later migrations whose schema today's fixtures write, so a history database applies them early. */
const fixtureSchemaMigrations = new Set<string>([
  directMessagesMigrationName,
  taskArrangementMigrationName,
  taskMessageModelMigrationName,
  harnessAuthRefusalMigrationName,
  scriptReviewMigrationName,
  taskStartsFreshMigrationName,
  unifiedPhonesMigrationName,
  usageLimitRecoveryMigrationName,
  messagePhaseMigrationName,
  requestReceiptsMigrationName,
  hostedBrowserTabsMigrationName,
  attemptAgentHomeMigrationName,
  providerCatalogV2MigrationName,
  messageExecutionMigrationName,
  extraModelsMigrationName,
  backgroundWorkMigrationName,
  taskListMigrationName,
  "0256_task_history",
  workFollowsMainComputerMigrationName,
  aiSetupMigrationName,
  causalChainsWithoutBudgetsMigrationName,
  hostedNameMigrationName,
]);

export async function initializePluginHistory(
  database: Kysely<DatabaseSchema>,
  before = pluginFinalCutoverMigrationName as string,
) {
  await sql`drop schema public cascade; create schema public`.execute(database);
  await migrateToLatest(database, {
    async getMigrations() {
      return Object.fromEntries(
        Object.entries(await migrationProvider().getMigrations()).filter(
          ([name]) => name < before || (name !== before && fixtureSchemaMigrations.has(name)),
        ),
      );
    },
  });
}

/**
 * Runs the migrations from `from` through `through` once more, and only those, through the
 * ordinary migrator: their ledger rows are set aside, the migrator sees the list cut after
 * `through`, and the rows of the later migrations are put back.
 *
 * A test seeds a database that is already at the latest schema and then replays the migration it
 * is about. `through` is the last migration that changes what that test seeds and reads; a
 * migration after it is never run a second time, so nothing it made has to be undone first.
 */
export async function replayMigrations(
  database: Kysely<DatabaseSchema>,
  from: string,
  through: string = from,
): Promise<void> {
  const later = await sql<{ name: string; timestamp: string }>`
    select name, timestamp from kysely_migration where name > ${through}`.execute(database);
  const replayed = await sql<{ name: string; timestamp: string }>`
    select name, timestamp from kysely_migration where name between ${from} and ${through}`.execute(
    database,
  );
  await sql`delete from kysely_migration where name >= ${from}`.execute(database);
  const all = await migrationProvider().getMigrations();
  const throughLast = Object.fromEntries(Object.entries(all).filter(([name]) => name <= through));
  await migrateToLatest(database, { getMigrations: async () => throughLast });
  for (const row of replayed.rows)
    await sql`update kysely_migration set timestamp = ${row.timestamp} where name = ${row.name}`.execute(
      database,
    );
  for (const row of later.rows)
    await sql`insert into kysely_migration (name, timestamp) values (${row.name}, ${row.timestamp})`.execute(
      database,
    );
}

/** What `migrateToLatest` applied up to `last`; what came after is not that test's concern. */
export function resultsThrough(
  last: string,
  results: Awaited<ReturnType<typeof migrateToLatest>>["results"],
) {
  return results?.filter(({ migrationName }) => migrationName <= last);
}
