import { sql, type Kysely } from "kysely";

export const keptServicesMigrationName = "0275_kept_services";

/**
 * Services tasks set up on their computers. No reference to the task: a service can outlive it.
 * A restore signs agents out without ending what they set up, so it names itself as the cause.
 */
export async function applyKeptServices(database: Kysely<unknown>): Promise<void> {
  await sql`
    create table kept_services (
      environment_id text not null references execution_environments(id) on delete cascade,
      name text not null,
      thread_id text not null,
      run_id text,
      since timestamptz,
      label text not null,
      stopping text check (stopping in ('person', 'agent-lost')),
      primary key (environment_id, name, thread_id)
    );
    create index kept_services_thread on kept_services (thread_id);
    alter table agent_connections
      drop constraint agent_connections_revoked_cause_check,
      add constraint agent_connections_revoked_cause_check
        check (revoked_cause in ('person', 'token-reuse', 'restored'));
    -- Whoever else ends a connected agent names the cause since 0132. One that ended before that is
    -- older than any service a computer could have noted.
    update agent_connections set revoked_cause = 'restored'
      where principal_kind = 'mcp' and revoked_at is not null and revoked_cause is null;
  `.execute(database);
}
