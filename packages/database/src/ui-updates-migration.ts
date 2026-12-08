import { sql, type Kysely } from "kysely";

export const uiUpdatesMigrationName = "0160_ui_updates";

/**
 * Each interface build records the interface epoch and upstream revision of the source it was
 * made from (existing builds: the first epoch, revision unknown), and the connections besides its
 * publisher and activator whose Disconnect reverts it: those of the builds an update replaced, and
 * of the agents that asked for the update.
 *
 * One row per update of a custom interface: the cause the Home started it for (null when someone
 * asked for it), the build it replaces with every connection behind that build, the agents that
 * asked and are still connected, the task doing it once started, and a refusal that will not
 * clear. A cause is started at most once per platform, even after its task is stopped or deleted.
 */
export async function applyUiUpdates(database: Kysely<unknown>): Promise<void> {
  await sql.raw(statements).execute(database);
}

const statements = `
alter table ui_builds
  add column epoch integer not null default 1,
  add column source_revision text,
  add column carried_connection_ids text[] not null default '{}';
alter table ui_builds alter column epoch drop default;
create table ui_updates (
  id text primary key,
  platform text not null check (platform in ('web', 'mobile')),
  cause jsonb,
  build_id text not null,
  publisher_connection_id text references agent_connections(id),
  activator_connection_id text references agent_connections(id),
  carried_connection_ids text[] not null default '{}',
  requester_connection_ids text[] not null default '{}',
  thread_id text,
  refusal text,
  created_at timestamptz not null
);
create unique index ui_updates_cause on ui_updates (platform, cause) where cause is not null;
create unique index ui_updates_thread on ui_updates (thread_id) where thread_id is not null;
`;
