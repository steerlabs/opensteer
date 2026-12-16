import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";

export const deviceAccessRulesMigrationName = "0211_device_access_rules_contract";

/**
 * Folds what a device allowed into its saved rules, never giving more than it did. It is plain SQL
 * over the columns of its own time: a device gets rows for the plugins it supports when it next
 * reports itself (`upsertSelfDeviceInTransaction`).
 */
export async function applyDeviceAccessRules(database: Kysely<DatabaseSchema>) {
  await sql`
    drop trigger personal_settings_open_home_computer on personal_settings;
    drop function opensteer_open_home_computer_to_own_runs();
    alter table integration_connections
      add column computer_rule text check (computer_rule in ('allow','ask','refuse')),
      add column computer_tools text[];
    alter table integration_grants drop constraint integration_grants_status_check,
      add constraint integration_grants_status_check check (status in ('active','paused','revoked'));

    -- Some older desktops reported their platform only on the integrations module.
    update devices d set platform = case r.module_descriptors #>> '{integrations,platform}'
        when 'darwin' then 'macos' when 'win32' then 'windows' else 'linux' end
    from device_drivers s join runners r on s.runner_id = r.id
    where s.device_id = d.id and s.role = 'self' and s.detached_at is null and d.platform is null
      and r.module_descriptors #>> '{integrations,platform}' in ('darwin','win32','linux');

    -- Read the old Apps switch before compiling it. An approval alone used to suffice for
    -- connected agents, but never for the person's own tasks.
    with prior as (
      select c.id, coalesce(d.access_policy->>'use','true') = 'true' and d.removed_at is null as on_device,
        case when c.computer_blocked_at is not null or s.access = 'off' then 'refuse'
          when c.status = 'connected' and c.computer_access is not null
            and coalesce(d.access_policy->>'apps','true') = 'true'
            and g.status = 'active' and d.removed_at is null then 'allow'
          else 'ask' end as decision,
        case when g.access = 'read' or c.computer_access is distinct from 'read-write'
          then 'read' else 'read-write' end as ceiling
      from integration_connections c
      join devices d on d.id = coalesce(c.device_id,c.runner_id)
      left join integration_grants g on g.connection_id = c.id
        and g.owner_user_id = c.owner_user_id and g.revoked_at is null
      left join plugin_agent_settings s on s.owner_user_id = c.owner_user_id
        and s.plugin_id = 'app_device_' || c.id
      where c.connection_kind = 'computer' and c.status <> 'revoked'
    )
    update integration_connections c set computer_rule = prior.decision,
      computer_access = prior.ceiling,
      status = case when prior.on_device and prior.decision = 'allow' then 'connected' else 'paused' end
    from prior where c.id = prior.id;

    update integration_grants g set access = c.computer_access,
      status = case when c.status = 'connected' then 'active' else 'paused' end
    from integration_connections c where g.connection_id = c.id and g.revoked_at is null
      and c.computer_rule is not null;
    insert into integration_grants (id, access, connection_id, owner_user_id, installation_id,
      alias, is_default, created_by, status)
    select 'igr_' || gen_random_uuid(), c.computer_access, c.id, c.owner_user_id, s.installation_id,
      left(coalesce(nullif(trim(c.display_name),''),'App'),80), false, c.owner_user_id, 'paused'
    from integration_connections c join integration_servers s on s.id = c.integration_server_id
    where c.computer_rule is not null and not exists (
      select 1 from integration_grants g where g.connection_id = c.id and g.revoked_at is null);
    delete from integration_tools t using integration_connections c
    where c.id = t.connection_id and c.connection_kind = 'computer' and (
      c.status <> 'connected' or (c.computer_access = 'read' and
        t.annotations->>'readOnlyHint' is distinct from 'true'));

    with prior as (
      -- The reader requires a list of folders, which a damaged row may not hold.
      select d.id, case when jsonb_typeof(d.access_policy->'shares') = 'array' then d.access_policy
          else d.access_policy || '{"shares":[]}'::jsonb end as p,
        temporary or coalesce(d.access_policy->>'reach','nobody') <> 'nobody' as files,
        temporary or d.access_policy @> '{"commands":true}'::jsonb as commands,
        coalesce(d.access_policy->>'apps','true') = 'true' and d.platform = 'macos'
          and exists (select from computer_use_policies a where a.runner_id = d.id
            and a.deployment_id = d.deployment_id and a.app_approval = 'automatic'
            and a.owner_user_id = coalesce(d.owner_user_id,(select owner_id from personal_settings))) as automatic
      -- A temporary computer exists only to run the task it was added for, which is all it holds.
      from devices d cross join lateral (select exists (
        select from device_drivers s join runners r on r.id = s.runner_id
        where s.device_id = d.id and s.role = 'self' and s.detached_at is null and r.ephemeral
      ) as temporary) worker
    )
    update devices d set access_policy = p || jsonb_build_object(
      'rules', jsonb_strip_nulls(jsonb_build_object('preset','ask',
        'apps', case when automatic then 'allow' end,
        'files', case when files then case when commands then 'allow' else 'selected' end end,
        'kept', jsonb_build_object('browser',coalesce(p->'browser','true'::jsonb),
          'runTasks',coalesce(p->'agents','true'::jsonb),'forwarding',coalesce(p->'forwarding','false'::jsonb)))),
      'use', coalesce(p->'use','true'::jsonb), 'apps',true,
      'browser',coalesce(p->'browser','true'::jsonb),
      'agents', d.kind = 'home' or (files and commands and coalesce(p->>'agents','true') = 'true'),
      'reach', case when files then 'owner' else 'nobody' end,
      'commands', files and commands, 'forwarding', files and commands and p @> '{"forwarding":true}'::jsonb),
      access_policy_revision = access_policy_revision + 1
    from prior where prior.id = d.id;
    delete from plugin_agent_settings where starts_with(plugin_id, 'app_device_');
    drop table computer_use_policies;
    alter table integration_connections drop column computer_blocked_at;
  `.execute(database);
}
