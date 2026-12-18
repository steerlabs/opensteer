import { sql, type Kysely } from "kysely";

export const builtinToolsContractMigrationName = "0225_builtin_tools_contract";

export async function applyBuiltinToolsContract<DB>(database: Kysely<DB>) {
  // Grants and discovery still join the installation and server. Only the
  // per-connection copies of the built-in tools and their schemas are obsolete.
  const obsolete = sql`select id from integration_connections
    where connection_kind = 'computer' and integration_definition_id in (
      'apple-calendar', 'apple-contacts', 'apple-reminders', 'apple-messages',
      'iphone-photos', 'iphone-location'
    )`;
  await sql`delete from integration_tools where connection_id in (${obsolete})`.execute(database);
  await sql`delete from integration_tool_definitions where connection_id in (${obsolete})`.execute(
    database,
  );
}
