export const tasksOnEveryComputerMigrationName = "0143_tasks_on_every_computer";

/**
 * The Home's own computer, reachable over SSH from the person's own Runs on their other
 * computers: owner reach (unless already broader), commands and forwarding on, and the Agent
 * home folder shared read-write alongside any existing custom shares. The other switches
 * (Browser, Apps, Agents) and existing shares are kept. A `selected` grant never holds
 * a shell there (`grantAsHeld`). Run by a trigger as the Agent home is first recorded (the
 * `personal_settings` row inserted) and by migration for an existing Home; an Agent home path a
 * share cannot name (or one that already overlaps an existing share, or when the 32-share cap is
 * full) leaves existing shares untouched, and a Home already open is left as it is (no new
 * revision). `settings` is a relation with `personal_settings`'
 * singleton key, Agent home computer and path.
 */
function openHomeComputerToOwnRunsSql(settings: string): string {
  return `
update devices home set
  access_policy = home.access_policy || opened.policy,
  access_policy_revision = home.access_policy_revision + 1,
  updated_at = now()
from (
  select
    device.id as device_id,
    jsonb_build_object(
      'reach', case
        when coalesce(device.access_policy->>'reach', 'nobody') = 'nobody' then 'owner'
        else device.access_policy->>'reach'
      end,
      'commands', true,
      'forwarding', true,
      'shares', case
        when settings.agent_home_path ~ '^(/[^/]+)+$'
          and settings.agent_home_path !~ '/[.][.]?(/|$)'
          and octet_length(settings.agent_home_path) <= 1024
          and jsonb_array_length(current_shares.existing_shares) < 32
          and not exists (
            select 1
            from jsonb_array_elements(current_shares.existing_shares) as share(item)
            where share.item->>'path' = settings.agent_home_path
              or left(settings.agent_home_path, length(share.item->>'path') + 1) = (share.item->>'path') || '/'
              or left(share.item->>'path', length(settings.agent_home_path) + 1) = settings.agent_home_path || '/'
          )
        then current_shares.existing_shares || jsonb_build_array(
          jsonb_build_object('mode', 'read-write', 'path', settings.agent_home_path)
        )
        else current_shares.existing_shares
      end
    ) as policy
  from ${settings} settings
  join device_drivers drivers on drivers.runner_id = settings.agent_home_computer_id
    and drivers.role = 'self' and drivers.detached_at is null
  join devices device on device.id = drivers.device_id
    and device.kind = 'home' and device.removed_at is null
  cross join lateral (
    select
      case
        when jsonb_typeof(device.access_policy->'shares') = 'array'
        then device.access_policy->'shares'
        else '[]'::jsonb
      end as existing_shares
  ) current_shares
  where settings.singleton_key = 'personal'
) opened
where home.id = opened.device_id
  -- Already open: nothing changes, not even its revision.
  and home.access_policy || opened.policy is distinct from home.access_policy
`;
}

/**
 * A task runs on its own environment's computer: any computer the person connected runs tasks,
 * not only the Home's own.
 *
 * - The command trigger keeps a command's environment equal to its task's and its requester the
 *   enabled owner, and no longer names the Agent home computer as the only place tasks run.
 * - A computer the person connected (`local`, theirs, reachable over SSH) holds `agents`, and so
 *   does an enrollment for one not yet redeemed. Phones and supervised services keep theirs.
 * - The Home's own computer is reachable from the person's own Runs: now, and on every Home from
 *   the moment its Agent home is recorded.
 */
export const TASKS_ON_EVERY_COMPUTER_SQL = `
create or replace function opensteer_enforce_command_execution_authority() returns trigger language plpgsql as $$
begin
  if new.type in ('run.execute', 'trigger.execute', 'run.steer', 'run.interrupt', 'request.respond')
    and not exists (
      select 1 from threads thread
      join personal_settings settings on settings.owner_id = new.requested_by
      join users person on person.id = settings.owner_id and person.disabled_at is null
      where thread.id = new.thread_id and thread.environment_id = new.environment_id
    ) then
    raise exception 'command requester cannot execute the thread environment';
  end if;
  return new;
end $$;

update runners
set allowed_modules = allowed_modules || '["agents"]'::jsonb, updated_at = now()
where kind = 'local' and owner_kind = 'user'
  and allowed_modules ? 'shell' and not allowed_modules ? 'agents';

update runner_enrollments
set allowed_modules = allowed_modules || '["agents"]'::jsonb
where runner_kind = 'local' and owner_kind = 'user' and consumed_at is null
  and allowed_modules ? 'shell' and not allowed_modules ? 'agents';

${openHomeComputerToOwnRunsSql("personal_settings")};

create or replace function opensteer_open_home_computer_to_own_runs() returns trigger language plpgsql as $$
begin
  ${openHomeComputerToOwnRunsSql(
    "(select new.singleton_key as singleton_key, new.agent_home_computer_id as agent_home_computer_id, new.agent_home_path as agent_home_path)",
  )};
  return new;
end $$;
drop trigger if exists personal_settings_open_home_computer on personal_settings;
create trigger personal_settings_open_home_computer after insert on personal_settings
for each row execute function opensteer_open_home_computer_to_own_runs();
`;
