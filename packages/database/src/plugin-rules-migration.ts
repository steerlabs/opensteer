import { sql, type Kysely } from "kysely";

export async function migratePluginRules(database: Kysely<unknown>) {
  await sql`
    drop trigger plugin_agent_settings_authority_generation on plugin_agent_settings;
    alter table plugin_agent_settings
      add column decision text not null default 'allow' check (decision in ('allow','ask','refuse')),
      add column tools jsonb not null default '{"kind":"all"}',
      add column account_rules jsonb not null default '[]',
      add column ask_unlisted boolean not null default false,
      add column revision integer not null default 0;
    update plugin_agent_settings set
      decision = case when access = 'all' then 'allow' else 'refuse' end,
      ask_unlisted = account_access is not null,
      account_rules = coalesce((
        select jsonb_agg(jsonb_build_object(
          'accountId', entry->>'accountId', 'decision', 'allow',
          'tools', jsonb_build_object('kind', case entry->>'access'
            when 'read-write' then 'all' else 'readOnly' end)
        ) order by entry->>'accountId')
        from jsonb_array_elements(case when jsonb_typeof(account_access) = 'array'
          then account_access else '[]' end) entry
        -- The old reader treated a damaged list as empty, including its valid rows.
        having count(*) <= 100 and count(*) = count(distinct entry->>'accountId')
          and bool_and(coalesce(
            left(entry->>'accountId', 4) = 'acc_' and char_length(entry->>'accountId') between 5 and 240
            and entry->>'access' in ('read', 'read-write')
            and entry = jsonb_build_object('accountId', entry->>'accountId', 'access', entry->>'access'),
            false))
      ), '[]'::jsonb);
    alter table plugin_agent_settings drop column access, drop column account_access;
    create trigger plugin_agent_settings_authority_generation
      after insert or update of decision, tools, account_rules, ask_unlisted or delete on plugin_agent_settings
      for each statement execute function opensteer_bump_all_integration_authority();
  `.execute(database);
}
