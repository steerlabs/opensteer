import { sql, type Kysely } from "kysely";

export const defaultPluginsMigrationName = "0195_default_plugins";

export async function applyDefaultPlugins(database: Kysely<unknown>): Promise<void> {
  await sql`alter table personal_settings add column default_plugins jsonb not null default '{}'::jsonb`.execute(
    database,
  );
}
