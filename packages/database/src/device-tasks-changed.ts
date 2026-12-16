import type { DeviceId } from "@opensteer/core";
import type { Transaction } from "kysely";
import type { PersonalMutation } from "./personal-mutation.js";
import type { DatabaseSchema } from "./schema.js";

/**
 * Run tasks here went on or off: whether a computer runs tasks is read with the places tasks run,
 * and its watches start or stop with it.
 */
export async function deviceTasksChanged(
  transaction: Transaction<DatabaseSchema>,
  mutation: PersonalMutation,
  deviceId: DeviceId,
) {
  mutation.bumpResource("environment");
  const environments = await transaction
    .selectFrom("executionEnvironments")
    .innerJoin("deviceDrivers", "deviceDrivers.runnerId", "executionEnvironments.runnerId")
    .select("executionEnvironments.id")
    .where("deviceDrivers.deviceId", "=", deviceId)
    .where("deviceDrivers.role", "=", "self")
    .where("deviceDrivers.detachedAt", "is", null)
    .execute();
  for (const { id } of environments) mutation.react({ type: "watchesChanged", environmentId: id });
}
