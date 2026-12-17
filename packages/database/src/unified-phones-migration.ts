import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";

export const unifiedPhonesMigrationName = "0217_unified_phones";

/**
 * One phone is one device. The Android screen helper was the `self` driver of an `agent-phone`
 * row of its own; it becomes that row's `screen` driver (same runner, same generation, same row),
 * the row a phone, and the runner pinned to `android-screen` so no handshake makes it a device
 * again. A phone's screen approvals belong to the phone, not to whichever runner drove it when
 * they were made. A phone left without its app keeps only what such a phone can hold ("Let agents
 * use" and its apps), so the next edit of it is not refused. Two rows of one phone (the app's and
 * the helper's) are not merged here: nothing proves they are one phone until its screen is set up
 * again. It is plain SQL over the columns of its own time.
 */
export async function applyUnifiedPhones(database: Kysely<DatabaseSchema>) {
  await sql`
    alter table runners drop constraint if exists runners_device_profile_check,
      add constraint runners_device_profile_check
        check (device_profile in ('iphone', 'android-screen'));
    alter table runner_enrollments drop constraint if exists runner_enrollments_device_profile_check,
      add constraint runner_enrollments_device_profile_check
        check (device_profile in ('iphone', 'android-screen'));
    alter table runner_enrollments add column screen_setup jsonb;

    update runners r set device_profile = 'android-screen'
    from device_drivers s join devices d on d.id = s.device_id
    where s.runner_id = r.id and s.role = 'self' and d.kind = 'agent-phone';

    update device_drivers s set role = 'screen'
    from devices d
    where d.id = s.device_id and s.role = 'self' and d.kind = 'agent-phone';

    update devices set kind = 'phone', platform = 'android', form = 'phone'
    where kind = 'agent-phone';

    update integration_connections c
    set device_id = coalesce(c.device_id, c.runner_id), runner_id = null
    where c.connection_kind = 'computer'
      and c.integration_definition_id in ('android-phone', 'iphone-screen')
      and c.runner_id is not null
      and exists (select 1 from devices d where d.id = coalesce(c.device_id, c.runner_id));

    with self_less as (
      select d.id, d.access_policy - 'rules'
          || '{"browser":false,"agents":false,"reach":"nobody","commands":false,"forwarding":false,"shares":[]}'::jsonb
          || case when jsonb_typeof(d.access_policy->'rules') = 'object' then jsonb_build_object('rules',
              ((d.access_policy->'rules') - 'files')
                || '{"kept":{"browser":false,"runTasks":false,"forwarding":false}}'::jsonb
                || case when d.access_policy #>> '{rules,preset}' = 'allow'
                  then '{"files":"ask"}'::jsonb else '{}'::jsonb end)
            else '{}'::jsonb end as policy
      from devices d
      where d.kind = 'phone' and d.removed_at is null
        and not exists (select 1 from device_drivers s
          where s.device_id = d.id and s.role = 'self' and s.detached_at is null)
    )
    update devices d set access_policy = self_less.policy,
      access_policy_revision = d.access_policy_revision + 1, updated_at = now()
    from self_less
    where d.id = self_less.id and d.access_policy is distinct from self_less.policy;
  `.execute(database);
}
