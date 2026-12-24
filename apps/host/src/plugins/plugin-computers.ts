import type { DeviceId, RunnerId, UserId } from "@opensteer/core";
import type { DatabaseSchema } from "@opensteer/database";
import { sql, type Kysely } from "kysely";

export interface PluginComputer {
  readonly deviceId: DeviceId;
  readonly runnerId: RunnerId;
  readonly name: string;
  /** The catalog plugins ever put on it, also ones the person has taken off it since. */
  readonly had: readonly string[];
}

/** The owner's computers that run one of these systems, online or not, by name. */
export async function pluginComputers(
  database: Kysely<DatabaseSchema>,
  owner: UserId,
  platforms: readonly string[],
): Promise<PluginComputer[]> {
  const { rows } = await sql<PluginComputer>`
    select device.id as "deviceId", driver.runner_id as "runnerId", device.name, array(
      select plugin.source->>'id' from plugin_servers placement
      join plugins plugin on plugin.id = placement.plugin_id
      where placement.computer_id = driver.runner_id and plugin.source->>'origin' = 'catalog'
        and plugin.owner_id = ${owner} and plugin.active_version is not null and not plugin.deleting
    ) as had
    from devices device
    join device_drivers driver on driver.device_id = device.id
      and driver.role = 'self' and driver.detached_at is null
    where device.removed_at is null and device.platform = any(${platforms}::text[])
      and (device.owner_user_id = ${owner} or device.owner_kind = 'deployment')
    order by lower(device.name), device.id
  `.execute(database);
  return rows;
}
