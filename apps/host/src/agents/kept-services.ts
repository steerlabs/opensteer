import { servicesToStop, type DatabaseSchema } from "@opensteer/database";
import type { EnvironmentId } from "@opensteer/core";
import type { RunnerRegistry } from "@opensteer/orchestration";
import type { Kysely } from "kysely";

/**
 * Orders computers to end the services the Home was told to end. An order repeated for one that
 * has ended does nothing, so all go again whenever a computer comes back, and one whose service
 * still stands in its computer's next list goes again with that.
 */
export async function sendServiceStops(
  database: Kysely<DatabaseSchema>,
  runners: Pick<RunnerRegistry, "stopService">,
  environmentId?: EnvironmentId,
): Promise<void> {
  for (const stop of await servicesToStop(database, environmentId))
    // A computer that just went away hears it when it is back.
    await runners.stopService(stop).catch(() => undefined);
}
