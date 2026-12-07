import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";

export const deviceUseSwitchMigrationName = "0155_device_use_switch";

/**
 * Every device gets its "Let agents use this device" switch. It is on where anything was on, so
 * agents keep what they could use and what was allowed stays allowed; the main computer is always
 * in use. A pending enrollment keeps the choices made when it was added.
 */
export async function applyDeviceUseSwitch(database: Kysely<DatabaseSchema>) {
  await sql`
    update devices set access_policy = access_policy || jsonb_build_object('use',
      kind = 'home'
      or coalesce((access_policy->>'browser')::boolean, true)
      or coalesce((access_policy->>'apps')::boolean, true)
      or coalesce((access_policy->>'agents')::boolean, true)
      -- Run commands reaches a computer only with Files, so Files stands for both.
      or coalesce(access_policy->>'reach', 'nobody') <> 'nobody')
    where not (access_policy ? 'use')
  `.execute(database);
  await sql`
    update runner_enrollments set initial_access = initial_access || jsonb_build_object('use',
      coalesce((initial_access->>'browser')::boolean, false)
      or coalesce((initial_access->>'apps')::boolean, false)
      or coalesce((initial_access->>'files')::boolean, false)
      or coalesce((initial_access->>'agents')::boolean, true))
    where initial_access is not null and not (initial_access ? 'use')
  `.execute(database);
}
