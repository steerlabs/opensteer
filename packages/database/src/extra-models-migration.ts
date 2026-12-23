import { sql, type Kysely } from "kysely";

export const extraModelsMigrationName = "0251_extra_models";

/** Models a person says an account runs, shown beside the ones its engine lists. */
export async function applyExtraModels(database: Kysely<unknown>): Promise<void> {
  await sql`alter table harness_instances
    add column extra_models jsonb not null default '[]'::jsonb
    check (jsonb_typeof(extra_models) = 'array')`.execute(database);
}
