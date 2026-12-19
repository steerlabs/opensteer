import { sql, type Kysely } from "kysely";

export const builtinPluginToolsMigrationName = "0225_builtin_plugin_tools";

export async function applyBuiltinPluginTools(database: Kysely<unknown>) {
  // Keep the whole list even while an approval allows only some tools, or none.
  await sql`alter table integration_connections add column builtin_operations jsonb`.execute(
    database,
  );
}
