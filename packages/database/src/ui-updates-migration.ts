import { sql, type Kysely } from "kysely";

export const uiUpdatesMigrationName = "0160_ui_updates";

/**
 * One row per update of a custom interface: the cause the Home started it for (null when someone
 * asked for it), the build it replaces with that build's connections, and the task doing it once
 * started. A cause is started at most once per platform, even after its task is stopped or
 * deleted. The connections move to the build the task publishes, so the Disconnect of the agent
 * behind the replaced build still reverts it.
 */
export async function applyUiUpdates(database: Kysely<unknown>): Promise<void> {
  await sql.raw(table).execute(database);
}

const table = `
create table ui_updates (
  id text primary key,
  platform text not null check (platform in ('web', 'mobile')),
  cause text,
  build_id text not null,
  publisher_connection_id text references agent_connections(id),
  activator_connection_id text references agent_connections(id),
  thread_id text,
  created_at timestamptz not null
);
create unique index ui_updates_cause on ui_updates (platform, cause) where cause is not null;
create unique index ui_updates_thread on ui_updates (thread_id) where thread_id is not null;
`;
