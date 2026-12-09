import { sql, type Kysely } from "kysely";

export const pluginWorkflowAuthorityMigrationName = "0192_plugin_workflow_authority";

/**
 * Saves each workflow's starter for step admission. Existing runs have no recorded starter,
 * and recovery refuses a step whose starter cannot be established.
 */
export async function applyPluginWorkflowAuthority(database: Kysely<unknown>): Promise<void> {
  await sql.raw(table).execute(database);
}

const table = `
create table plugin_workflow_authority (
  id text primary key,
  plugin_id text not null references plugins(id) on delete cascade,
  start_key text,
  run_id text unique,
  starter_connection_id text references agent_connections(id),
  admitted_grant_revision integer,
  starter_thread_id text references threads(id) on delete set null,
  mode_ceiling text not null check (mode_ceiling in ('full-access', 'auto', 'auto-accept-edits', 'approval-required')),
  created_at timestamptz not null,
  unique (plugin_id, start_key),
  check (start_key is not null or run_id is not null),
  check ((starter_connection_id is null) = (admitted_grant_revision is null))
);
create index plugin_workflow_starter on plugin_workflow_authority (starter_connection_id)
  where starter_connection_id is not null;
`;
