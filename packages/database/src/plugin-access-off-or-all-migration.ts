import { sql, type Kysely } from "kysely";

/** Provisional number, assigned when the stages merge. */
export const pluginAccessOffOrAllMigrationName = "0190_plugin_access_off_or_all";

/**
 * A plugin's access is Off or All. Read-only is gone: what an agent may do with a plugin's tools is
 * its grant and its task's mode, decided at the command door, not a third setting per plugin.
 *
 * A plugin the person set to Read-only becomes All: its agents may call its writing tools again,
 * each still asked by the mode below Full access. A person who wants none turns it Off. A Request
 * proposing Read-only (`0189_plugin_final_cutover_contract` wrote those for old Runner access Requests) proposes All,
 * which is what approving it now does; its arguments' digest follows.
 */
export async function applyPluginAccessOffOrAll(database: Kysely<unknown>) {
  await sql`
    update plugin_agent_settings set access = 'all' where access = 'read-only';
    alter table plugin_agent_settings drop constraint plugin_agent_settings_access_check;
    alter table plugin_agent_settings add constraint plugin_agent_settings_access_check
      check (access in ('all', 'off'));

    with proposal as (
      select id, jsonb_set(command -> 'command', '{access}', '"all"') as arguments
      from requests
      where command ->> 'type' = 'plugins.access.set'
        and command -> 'command' ->> 'access' = 'read-only'
    )
    update requests request set command = request.command
      || jsonb_build_object('command', proposal.arguments,
        'argumentsDigest', encode(sha256(convert_to(proposal.arguments::text, 'UTF8')), 'hex'))
    from proposal where request.id = proposal.id;
  `.execute(database);
}
