import { sql, type Kysely } from "kysely";

export const aiSetupMigrationName = "0257_ai_setup";

/** When AI setup was finished here. A Home where an AI ever worked has finished it. */
export async function applyAiSetup(database: Kysely<unknown>): Promise<void> {
  await sql`alter table personal_settings add column ai_setup_done_at timestamptz;
    update personal_settings set ai_setup_done_at = now()
    where exists (select from harness_catalogs where last_ready_at is not null or catalog->>'status' = 'ready')
       or execution_preferences->'history'->0 is not null
       or exists (select from runs)`.execute(database);
}
