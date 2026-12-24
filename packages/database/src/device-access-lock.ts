import type { DeviceId } from "@opensteer/core";
import { deviceDefinitions } from "@opensteer/integration-catalog/devices";
import { isComputerAppDefinition } from "@opensteer/integration-core";
import type { Kysely, Transaction } from "kysely";
import { accessAskAbout } from "./command-request-store.js";

import { lockRequestThreads } from "./request-persistence.js";
import type { DatabaseSchema } from "./schema.js";

export const computerDefinitions = deviceDefinitions.filter(isComputerAppDefinition);

export async function lockDevices(tx: Transaction<DatabaseSchema>, deviceIds: readonly DeviceId[]) {
  if (!deviceIds.length) return;
  await tx
    .selectFrom("devices")
    .select("id")
    .where("id", "in", deviceIds)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
}

export async function lockDeviceAccess(
  tx: Transaction<DatabaseSchema>,
  deviceIds: readonly DeviceId[],
) {
  if (!deviceIds.length) return;
  await lockDevices(tx, deviceIds);
  await tx
    .selectFrom("deviceRules")
    .select("thing")
    .where("deviceId", "in", deviceIds)
    .orderBy("deviceId")
    .orderBy("thing")
    // FOR UPDATE: resetting a choice deletes the rule.
    .forUpdate()
    .execute();
}
/** The plugins on these devices that the person chose something of their own for. */
export function chosenInstallations(db: Kysely<DatabaseSchema>, deviceIds: readonly DeviceId[]) {
  return db
    .selectFrom("pluginServers as s")
    .innerJoin("deviceDrivers as d", "d.runnerId", "s.computerId")
    .where("d.deviceId", "in", deviceIds)
    .where("d.role", "=", "self")
    .where("d.detachedAt", "is", null)
    .where("s.retired", "=", false)
    .where((eb) =>
      eb.or([
        eb("s.accessRule", "is not", null),
        eb("s.accessLevel", "is not", null),
        eb("s.accessTools", "is not", null),
      ]),
    )
    .select(["s.installationId", "s.pluginId", "s.accessRule", "s.accessLevel", "s.accessTools"]);
}

export async function lockDeviceSettlement(
  tx: Transaction<DatabaseSchema>,
  deviceIds: readonly DeviceId[],
  reset = false,
) {
  if (!deviceIds.length) return [];
  const waiting = () =>
    tx.selectFrom("requests").where("status", "=", "pending").where(accessAskAbout(deviceIds));
  const tasks = await waiting().select("originatingThreadId").distinct().execute();
  await lockRequestThreads(
    tx,
    tasks.map(({ originatingThreadId }) => originatingThreadId),
  );
  // Lock after the waiting tasks, before the requests and plugin settings.
  const installations = reset
    ? await chosenInstallations(tx, deviceIds)
        .orderBy("s.installationId")
        .forNoKeyUpdate("s")
        .execute()
    : [];
  if (tasks.length) await waiting().select("id").orderBy("id").forNoKeyUpdate().execute();
  return installations;
}
