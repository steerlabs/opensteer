import type { DeviceId } from "@opensteer/core";
import { deviceDefinitions } from "@opensteer/integration-catalog/devices";
import { isComputerAppDefinition, type IntegrationConnectionId } from "@opensteer/integration-core";
import { sql, type Transaction } from "kysely";
import { accessAskAbout } from "./command-request-store.js";
import { computerConnectionDeviceId } from "./integration-connections.js";
import { lockRequestThreads } from "./request-persistence.js";
import type { DatabaseSchema } from "./schema.js";

export const computerDefinitions = deviceDefinitions.filter(isComputerAppDefinition);

/**
 * Holds these devices and everything their access is written to, in the declared lock order: the
 * devices, the installations and servers of device apps, then the approvals and the channels that
 * use one. Every change of a
 * device's access takes this before it locks any of those rows itself.
 */
export async function lockDeviceAccess(
  tx: Transaction<DatabaseSchema>,
  deviceIds: readonly DeviceId[],
) {
  if (!deviceIds.length) return;
  await tx
    .selectFrom("devices")
    .select("id")
    .where("id", "in", deviceIds)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const installations = await tx
    .selectFrom("integrationInstallations")
    .select("id")
    .where(
      "name",
      "in",
      computerDefinitions.map(({ id }) => id),
    )
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  if (installations.length)
    await tx
      .selectFrom("integrationServers")
      .select("id")
      .where(
        "installationId",
        "in",
        installations.map(({ id }) => id),
      )
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
  const approvals = tx
    .selectFrom("integrationConnections")
    .select("id")
    .where("connectionKind", "=", "computer")
    .where(computerConnectionDeviceId, "in", deviceIds)
    .where("status", "!=", "revoked");
  await tx
    .selectFrom("integrationConnections")
    .select("id")
    .where((eb) => eb.or([eb("id", "in", approvals), eb("sourceConnectionId", "in", approvals)]))
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
}

/**
 * Holds everything a change of these devices' access may settle, after `lockDeviceAccess` and in
 * the same order: the tasks of the Requests waiting on them, their app approvals, the personal
 * grants, those Requests, then the tools. One change can write several apps, so each kind of row
 * is taken once, for all of them, before the first is written.
 */
export async function lockDeviceSettlement(
  tx: Transaction<DatabaseSchema>,
  deviceIds: readonly DeviceId[],
) {
  if (!deviceIds.length) return;
  const waiting = () =>
    tx
      .selectFrom("requests")
      .where("status", "=", "pending")
      .where((eb) =>
        eb.or([
          eb.and([
            eb("kind", "=", "device.access"),
            eb(sql<string>`payload->>'machineId'`, "in", deviceIds),
          ]),
          eb.and([
            eb("kind", "=", "computer.app.access"),
            eb(sql<string>`payload->>'setupRequestId'`, "in", (q) =>
              q
                .selectFrom("computerAppSetupRequests")
                .select("id")
                .where("runnerId", "in", deviceIds),
            ),
          ]),
          eb.and([
            eb("kind", "=", "integration.access"),
            eb("id", "in", (q) =>
              q
                .selectFrom("integrationRequestDetails")
                .innerJoin(
                  "integrationInstallations",
                  "integrationInstallations.id",
                  "integrationRequestDetails.installationId",
                )
                .select("integrationRequestDetails.requestId")
                .where(
                  "integrationInstallations.name",
                  "in",
                  computerDefinitions.map(({ id }) => id),
                ),
            ),
          ]),
          accessAskAbout(deviceIds),
        ]),
      );
  const tasks = await waiting().select("originatingThreadId").distinct().execute();
  await lockRequestThreads(
    tx,
    tasks.map(({ originatingThreadId }) => originatingThreadId),
  );
  await tx
    .selectFrom("computerAppSetupRequests")
    .select("id")
    .where("runnerId", "in", deviceIds)
    .orderBy("id")
    // FOR UPDATE: settling an app approval deletes it.
    .forUpdate()
    .execute();
  const connections = await tx
    .selectFrom("integrationConnections")
    .select("id")
    .where("connectionKind", "=", "computer")
    .where(computerConnectionDeviceId, "in", deviceIds)
    .execute();
  const ids = connections.map(({ id }) => id);
  if (ids.length)
    await tx
      .selectFrom("integrationGrants")
      .select("id")
      .where("connectionId", "in", ids)
      .where("revokedAt", "is", null)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
  if (tasks.length) await waiting().select("id").orderBy("id").forNoKeyUpdate().execute();
  if (!ids.length) return;
  await tx
    .selectFrom("integrationTools")
    .select("id")
    .where("connectionId", "in", ids)
    .orderBy("id")
    // FOR UPDATE: a narrower choice deletes the tools it takes away.
    .forUpdate()
    .execute();
  await tx
    .selectFrom("integrationToolDefinitions")
    .select("serverId")
    .where("connectionId", "in", ids)
    .orderBy(sql`ctid`)
    // FOR UPDATE: the definitions go with those tools.
    .forUpdate()
    .execute();
}

/** The same, for the devices these approvals are on. */
export async function lockConnectionDeviceAccess(
  tx: Transaction<DatabaseSchema>,
  connectionIds: readonly (IntegrationConnectionId | null)[],
) {
  const ids = connectionIds.filter((id): id is IntegrationConnectionId => id !== null);
  if (!ids.length) return;
  const named = await tx
    .selectFrom("integrationConnections")
    .select(computerConnectionDeviceId.as("deviceId"))
    .where("id", "in", ids)
    .execute();
  await lockDeviceAccess(
    tx,
    named.flatMap(({ deviceId }) => (deviceId ? [deviceId] : [])),
  );
}
