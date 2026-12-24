import { sql, type Kysely } from "kysely";

export const hostedNameMigrationName = "0261_hosted_browser_name";

/** The name of a cloud browser's profile that this Home and the Account last agreed on. */
export async function applyHostedName(database: Kysely<unknown>): Promise<void> {
  await sql`alter table browser_profiles add column hosted_name text`.execute(database);
}
