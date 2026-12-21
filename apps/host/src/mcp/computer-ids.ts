import { type EnvironmentId, type RunnerId, type UserId } from "@opensteer/core";
import type { OpensteerStore } from "@opensteer/database";

/** Runner IDs are internal. Agent tools take the active self device of that Runner. */
export async function computerIds(
  store: Pick<OpensteerStore, "listEnvironmentsForUser" | "getSelfDeviceId">,
  userId: UserId,
) {
  const environments = await store.listEnvironmentsForUser(userId);
  return {
    environments,
    async computerId(environmentId: EnvironmentId) {
      const runnerId = environments.find(({ id }) => id === environmentId)?.runnerId;
      return runnerId ? store.getSelfDeviceId(runnerId) : null;
    },
    environmentId(runner: RunnerId): EnvironmentId | undefined {
      return environments.find(({ runnerId }) => runnerId === runner)?.id;
    },
  };
}
