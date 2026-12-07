import { sql, type Kysely } from "kysely";

export const agentHomeInstructionsMigrationName = "0150_agent_home_instructions";

export async function applyAgentHomeInstructions(database: Kysely<unknown>): Promise<void> {
  await sql`
    create table agent_home_instructions (
      computer_id text primary key references runners(id) on delete cascade,
      environment_id text not null references execution_environments(id) on delete cascade,
      boot_id text not null,
      connection_generation bigint not null,
      connection_id text not null,
      connection_lease_id text not null,
      read_sequence bigint not null check (read_sequence > 0),
      read_at timestamptz not null,
      file_status text not null check (file_status in ('present', 'missing', 'unusable')),
      file_text bytea,
      file_error bytea,
      check ((file_text is not null) = (file_status = 'present')),
      check ((file_error is not null) = (file_status = 'unusable'))
    )
  `.execute(database);
}
