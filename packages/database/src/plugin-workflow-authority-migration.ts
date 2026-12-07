import { sql, type Kysely } from "kysely";

export const pluginWorkflowAuthorityMigrationName = "0156_plugin_workflow_authority";

/**
 * Who started each agent-started workflow run, so every step is admitted under the starter as it
 * stands now (`admitWorkflowStep`), as a schedule's firing is under its enabler. A run started
 * through the command door is recorded by the start's key before the engine makes the run, and
 * bound to the run at its first check; one plugin code starts inside a call is recorded from that
 * call's execution. The person's own starts have no row and run as today. Nothing existing moves.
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
