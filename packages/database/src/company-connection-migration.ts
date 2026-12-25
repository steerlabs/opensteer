import { sql, type Kysely } from "kysely";

export const companyConnectionMigrationName = "0266_company_connection";

/**
 * What a Home needs to work for a company:
 *
 * - `company_connection`, one row, absent on a Home without a company. `CompanyConnectionTable`
 *   says what each column holds;
 * - `harness_instances.provided_by`, the company's key of an AI account it gave, and
 *   `provided_digest`, what of the company's it was last set up with. One key is one live account
 *   in an environment. `provided_start` says that new tasks were moved to it once.
 *
 * A plugin of a company needs no column: its `source` says so (`PluginSource`, origin `company`).
 */
export async function applyCompanyConnection(database: Kysely<unknown>): Promise<void> {
  await sql`
    create table company_connection (
      singleton_key text primary key check (singleton_key = 'primary'),
      source text not null default 'server' check (source in ('server', 'folder')),
      server text,
      name text,
      support_url text,
      locked boolean not null default false,
      person jsonb check (person is null or jsonb_typeof(person) = 'object'),
      instance text,
      key_sealed bytea,
      next_key_sealed bytea,
      rules text,
      secrets_version text,
      secrets_sealed bytea,
      held_because text,
      fresh_until timestamptz,
      last_answer text check (last_answer in ('ok', 'no-rules', 'unknown', 'ended')),
      last_answer_at timestamptz,
      joined_at timestamptz,
      left_at timestamptz,
      updated_at timestamptz not null default now(),
      check ((source = 'server') = (server is not null)),
      check (key_sealed is null or instance is not null),
      check (source = 'server' or (key_sealed is null and next_key_sealed is null)),
      check ((secrets_sealed is null) = (secrets_version is null))
    );

    alter table harness_instances
      add column provided_by text,
      add column provided_digest text,
      add column provided_start boolean not null default false,
      add check (provided_digest is null or provided_by is not null);
    create unique index harness_instances_live_provided_by
      on harness_instances (environment_id, provided_by)
      where provided_by is not null and removed_at is null;
  `.execute(database);
}
