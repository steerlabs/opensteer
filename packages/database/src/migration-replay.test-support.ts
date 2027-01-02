import { accountOriginMigrationName } from "./account-origin-migration.js";
import { randomUUID } from "node:crypto";
import { chatTasksMigrationName } from "./chat-tasks-migration.js";
import { companyConnectionMigrationName } from "./company-connection-migration.js";
import { onePluginMigrationName } from "./one-plugin-migration.js";
import {
  IdentifierNode,
  OperationNodeTransformer,
  RawNode,
  sql,
  type Generated,
  type Kysely,
  type QueryId,
} from "kysely";
import type { AgentGrant, RunnerId, ThreadAccessMode, ThreadId, UserId } from "@opensteer/core";
import type { IntegrationInstallationId, IntegrationServerId } from "@opensteer/integration-core";
import type { MigrationProvider } from "kysely/migration";
import {
  applyPluginPartsContract,
  pluginPartsContractMigrationName,
} from "./plugin-parts-contract-migration.js";
import {
  agentAccessNoticesMigrationName,
  keptServicesMigrationName,
  agentBrowserMigrationName,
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
  retainedChangeBytesMigrationName,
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

/** Seed pre-0272 connections without making today's store write access notices or browser receipts. */
export async function seedHistoricalAgent(
  database: Kysely<DatabaseSchema>,
  input: {
    userId: UserId;
    label: string;
    accessMode: ThreadAccessMode;
    grant: AgentGrant;
  } & ({ connectionId: string; tokenHash: string } | { clientName: string; expiresAt?: Date }),
) {
  const token = "tokenHash" in input;
  const id = token ? input.connectionId : `mcn_${randomUUID()}`;
  const now = new Date();
  await sql`insert into agent_connections
    (id, user_id, label, client_name, access_mode, credential, resource, created_at, connected_at,
     expires_at, "grant", consent_version)
    values (${id}, ${input.userId}, ${input.label}, ${token ? input.label : input.clientName},
      ${input.accessMode}, ${token ? "token" : "oauth"}, ${token ? "opensteer:mcp/any" : "opensteer:mcp/local"},
      ${now}, ${token ? now : null}, ${!token && input.expiresAt ? input.expiresAt : new Date(now.getTime() + 86_400_000)},
      ${JSON.stringify(input.grant)}::jsonb, 2)`.execute(database);
  if (token)
    await sql`insert into agent_connection_tokens (connection_id, token_hash, kind, created_at)
      values (${id}, ${input.tokenHash}, 'direct', ${now})`.execute(database);
  return { id };
}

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
  accountOriginMigrationName,
  chatTasksMigrationName,
  retainedChangeBytesMigrationName,
  companyConnectionMigrationName,
  agentAccessNoticesMigrationName,
  keptServicesMigrationName,
  agentBrowserMigrationName,
  "0277_home_recovery",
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

/** The last schema that held integration rows, for tests of their historical migrations. */
export const beforePluginCutover: MigrationProvider = {
  async getMigrations() {
    const { [onePluginMigrationName]: _, ...previous } = await migrationProvider().getMigrations();
    return previous;
  },
};

/** One thing the person approved on a device, as the last schema before the plugin cutover held it. */
export async function seedDeviceApproval(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly id: string;
    readonly ownerUserId: string;
    readonly deviceId: string;
    readonly name: string;
    /** A Mac app's identity; a phone screen names none. */
    readonly app?: { readonly bundleId: string; readonly displayName: string };
    readonly definitionId?: string;
    readonly status?: "connected" | "revoked";
    readonly blockedAt?: Date | null;
  },
) {
  const installationId = `iin_${randomUUID()}`;
  const serverId = `isv_${randomUUID()}`;
  const definitionId = input.definitionId ?? "macos-app";
  await database
    .withTables<import("./schema.js").PrePluginTables>()
    .insertInto("integrationInstallations")
    .values({
      id: installationId,
      name: `approval-${randomUUID()}`,
      title: input.name,
      description: "",
      sourceKind: "built-in",
      trust: "built-in",
      manifest: sql`'{}'::jsonb`,
      provenance: sql`'{}'::jsonb`,
      status: "active",
      revision: 1,
    } as never)
    .execute();
  await database
    .withTables<import("./schema.js").PrePluginTables>()
    .insertInto("integrationServers")
    .values({
      id: serverId,
      installationId,
      name: "device",
      transport: sql`${JSON.stringify({ type: "computer", definitionId })}::jsonb`,
      connectionRequirement: sql`${JSON.stringify({ kind: "computer", definitionId })}::jsonb`,
      status: "active",
      toolGeneration: 1,
    } as never)
    .execute();
  await database
    .withTables<import("./schema.js").PrePluginTables>()
    .insertInto("integrationConnections")
    .values({
      id: input.id,
      ownerUserId: input.ownerUserId,
      deviceId: input.deviceId,
      runnerId: null,
      connectionKind: "computer",
      computerAccess: "read-write",
      computerRule: input.blockedAt ? "refuse" : "allow",
      computerApp: input.app ? sql`${JSON.stringify({ ...input.app, teamId: null })}::jsonb` : null,
      computerAppKey: input.app ? input.app.bundleId.toLowerCase() : null,
      provider: definitionId,
      integrationDefinitionId: definitionId,
      displayName: input.name,
      status: input.status ?? (input.blockedAt ? "paused" : "connected"),
      connectionMethod: "computer",
      capabilities: sql`'[]'::jsonb`,
      accountIdentifier: null,
      credentialId: null,
      integrationServerId: serverId,
      externalIdentityId: null,
      externalTenantId: null,
      statusDetail: null,
      transportKind: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
    .execute();
}

/** What `migrateToLatest` applied up to `last`; what came after is not that test's concern. */
export function resultsThrough(
  last: string,
  results: Awaited<ReturnType<typeof migrateToLatest>>["results"],
) {
  return results?.filter(({ migrationName }) => migrationName <= last);
}
