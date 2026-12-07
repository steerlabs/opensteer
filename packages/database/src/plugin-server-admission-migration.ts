import { sql, type Kysely } from "kysely";

export const pluginServerAdmissionMigrationName = "0158_plugin_server_admission";

/** Preserves the task's admission mode for native server attempts without a connection. */
export async function applyPluginServerAdmission(database: Kysely<unknown>): Promise<void> {
  await sql.raw(serverAttemptAdmission).execute(database);
}

const serverAttemptAdmission = `
alter table plugin_server_attempts drop constraint plugin_server_attempts_shape,
  add constraint plugin_server_attempts_shape check (case when backend = 'hosted' then
      num_nulls(runner_id, runner_boot_id, runner_connection_id) = 3
      and source_digest ~ '^[0-9a-f]{64}$'
      and (connection_id is null) = (admitted_grant_revision is null)
      and (connection_id is null) = (admitted_access_mode is null)
      and (outcome is null or terminal_evidence_at is not null)
    else num_nonnulls(runner_id, runner_boot_id, runner_connection_id) = 3
      and (connection_id is null) = (admitted_grant_revision is null)
      and (admitted_access_mode is not null) = (connection_id is not null or thread_id is not null)
      and source_digest is null and outcome is null end) not valid;

-- Older native starts preserved their task without its admission. Require Full access to
-- continue those starts when the original mode is unavailable.
update plugin_server_attempts set admitted_access_mode = 'full-access'
  where backend <> 'hosted' and connection_id is null and thread_id is not null
    and admitted_access_mode is null;
alter table plugin_server_attempts validate constraint plugin_server_attempts_shape;
`;
