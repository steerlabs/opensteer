import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";

export const deviceUseSwitchMigrationName = "0155_device_use_switch";

/**
 * Every device gets its "Let agents use this device" switch. It is on where something the device
 * could provide was on, so agents keep what they could use and what was allowed stays allowed;
 * the main computer is always in use. Run tasks counts only on a device whose own Runner runs
 * tasks: a phone attached only through a Mac's screen never could, whatever its omitted field
 * read as. A pending enrollment's stored input is left as it was issued, so a retry of the same
 * request still matches it; redeeming it reads an omitted switch as off.
 */
export async function applyDeviceUseSwitch(database: Kysely<DatabaseSchema>) {
  await sql`
    update devices set access_policy = access_policy || jsonb_build_object('use',
      kind = 'home'
      or coalesce((access_policy->>'browser')::boolean, true)
      or coalesce((access_policy->>'apps')::boolean, true)
      or (coalesce((access_policy->>'agents')::boolean, true) and exists (
        select 1 from device_drivers self_driver
        join runners self_runner on self_runner.id = self_driver.runner_id
        where self_driver.device_id = devices.id and self_driver.role = 'self'
          and self_driver.detached_at is null and self_runner.revoked_at is null
          and self_runner.allowed_modules ? 'agents'))
      -- Run commands reaches a computer only with Files, so Files stands for both.
      or coalesce(access_policy->>'reach', 'nobody') <> 'nobody')
    where not (access_policy ? 'use')
  `.execute(database);
}
