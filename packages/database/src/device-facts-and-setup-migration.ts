import { sql, type Kysely } from "kysely";

export const deviceFactsAndSetupMigrationName = "0134_device_facts_and_setup_asks";

/**
 * Adds durable device facts + sleep timestamps on `devices` and Home-originated Request
 * keys + settlement descriptors on `requests`. All changes preserve existing rows.
 */
export async function applyDeviceFactsAndSetup(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table devices add column facts jsonb not null default '{}'::jsonb;
    alter table devices add column facts_reported_at timestamptz;
    alter table devices add column asleep_since timestamptz;

    alter table requests add column originating_home_key text;
    alter table requests add column settlement jsonb;
    alter table requests drop constraint requests_origin_check;
    alter table requests add constraint requests_origin_check check (
      num_nonnulls(
        originating_run_id,
        originating_occurrence_id,
        originating_watch_activation_id,
        originating_agent_session_id,
        originating_home_key
      ) = 1
      and (mode <> 'live' or originating_run_id is not null)
    );
    create unique index requests_home_call_identity
      on requests(originating_home_key, call_id)
      where originating_home_key is not null;
  `.execute(database);
}
