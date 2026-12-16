import { accessAskAbout } from "./command-request-store.js";
import {
  administrationCommand,
  type AdministrationCommandIdentity,
} from "./administration-command.js";
import {
  createId,
  OpensteerError,
  type BrowserSourceId,
  type DeviceId,
  type DeviceDriverIdentity,
  type RequestId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import { compileDevicePolicy, type BrowserSessionId } from "@opensteer/protocol";
import { sql, type Kysely, type Transaction } from "kysely";
import { cancelPending } from "./request-cancellation.js";
import { deviceOwnershipIn } from "./machine-ownership.js";
import { revokeComputerConnectionsInTransaction } from "./integration-platform-stores.js";
import { revokeRunner } from "./runner-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import type { DatabaseSchema } from "./schema.js";
import { jsonValue, type ChannelLinks } from "./store-primitives.js";

const removedDeviceAccessPolicy = compileDevicePolicy({
  main: false,
  off: true,
  shares: [],
  rules: {
    preset: "ask",
    apps: "refuse",
    files: "refuse",
    kept: { browser: false, runTasks: false, forwarding: false },
  },
});

export async function lockDeviceRemovalInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: { readonly runnerId?: RunnerId; readonly deviceId?: DeviceId },
) {
  const slots = await transaction
    .selectFrom("deviceDrivers")
    .selectAll()
    .where((eb) =>
      eb.or([
        ...(input.runnerId ? [eb("runnerId", "=", input.runnerId)] : []),
        ...(input.deviceId ? [eb("deviceId", "=", input.deviceId)] : []),
      ]),
    )
    .where("detachedAt", "is", null)
    .execute();
  const removedDeviceIds = input.deviceId
    ? [input.deviceId]
    : slots.filter((s) => s.role === "self").map((s) => s.deviceId);
  const allSlots = removedDeviceIds.length
    ? await transaction
        .selectFrom("deviceDrivers")
        .selectAll()
        .where("deviceId", "in", removedDeviceIds)
        .where("detachedAt", "is", null)
        .execute()
    : [];
  const runnerIds = [
    ...new Set(
      [...slots, ...allSlots].map((s) => s.runnerId).concat(input.runnerId ? [input.runnerId] : []),
    ),
  ].sort();
  if (runnerIds.length)
    await transaction
      .selectFrom("runners")
      .select("id")
      .where("id", "in", runnerIds)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
  const deviceIds = [
    ...new Set([...slots, ...allSlots].map((s) => s.deviceId).concat(removedDeviceIds)),
  ].sort();
  let lockedDrivers: {
    deviceId: DeviceId;
    role: "self" | "screen";
    runnerId: RunnerId;
    generation: string;
    detachedAt: Date | null;
  }[] = [];
  if (deviceIds.length) {
    await transaction
      .selectFrom("devices")
      .select("id")
      .where("id", "in", deviceIds)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
    lockedDrivers = await transaction
      .selectFrom("deviceDrivers")
      .select(["deviceId", "role", "runnerId", "generation", "detachedAt"])
      .where("deviceId", "in", deviceIds)
      .orderBy("deviceId")
      .orderBy("role")
      .orderBy("runnerId")
      .forNoKeyUpdate()
      .execute();
  }
  const maxGeneration = new Map<string, number>();
  for (const row of lockedDrivers) {
    const key = `${row.deviceId}:${row.role}`;
    maxGeneration.set(key, Math.max(maxGeneration.get(key) ?? 0, Number(row.generation)));
  }
  const bumpGeneration = (deviceId: DeviceId, role: "self" | "screen"): number => {
    const key = `${deviceId}:${role}`;
    const next = (maxGeneration.get(key) ?? 0) + 1;
    maxGeneration.set(key, next);
    return next;
  };
  const detachedDeviceBindings: DeviceDriverIdentity[] = [];
  for (const slot of slots
    .filter((s) => s.role === "screen" && !removedDeviceIds.includes(s.deviceId))
    .sort((a, b) => a.deviceId.localeCompare(b.deviceId) || a.runnerId.localeCompare(b.runnerId))) {
    const generation = bumpGeneration(slot.deviceId, slot.role);
    await transaction
      .updateTable("deviceDrivers")
      .set({ generation, detachedAt: new Date(), updatedAt: new Date() })
      .where("deviceId", "=", slot.deviceId)
      .where("role", "=", slot.role)
      .where("runnerId", "=", slot.runnerId)
      .execute();
    detachedDeviceBindings.push({
      deviceId: slot.deviceId,
      role: slot.role,
      runnerId: slot.runnerId,
      generation,
    });
  }
  const removedAt = new Date();
  for (const id of removedDeviceIds.sort()) {
    await transaction
      .updateTable("devices")
      .set({
        removedAt,
        accessPolicy: jsonValue(removedDeviceAccessPolicy),
        accessPolicyRevision: sql<number>`access_policy_revision + 1`,
        updatedAt: removedAt,
      })
      .where("id", "=", id)
      .where("removedAt", "is", null)
      .execute();
    for (const row of lockedDrivers.filter(
      (entry) => entry.deviceId === id && entry.detachedAt === null,
    )) {
      const generation = bumpGeneration(id, row.role);
      await transaction
        .updateTable("deviceDrivers")
        .set({ generation, detachedAt: removedAt, updatedAt: removedAt })
        .where("deviceId", "=", id)
        .where("role", "=", row.role)
        .where("runnerId", "=", row.runnerId)
        .execute();
    }
  }
  if (removedDeviceIds.length) {
    await transaction
      .updateTable("deviceConnectedNotices")
      .set({ dismissedAt: removedAt })
      .where("deviceId", "in", [...removedDeviceIds].sort())
      .where("dismissedAt", "is", null)
      .execute();
  }
  return { removedDeviceIds, detachedDeviceBindings };
}
export async function revokeDeviceBrowserSourcesInTransaction(
  transaction: Transaction<DatabaseSchema>,
  deviceIds: readonly DeviceId[],
  revokedAt: Date,
): Promise<readonly { readonly id: BrowserSourceId; readonly ownerId: UserId }[]> {
  if (!deviceIds.length) return [];
  const pairings = await transaction
    .selectFrom("browserSourcePairings")
    .select("codeHash")
    .where("deviceId", "in", [...deviceIds])
    .where("consumedAt", "is", null)
    .orderBy("codeHash", "asc")
    .forNoKeyUpdate()
    .execute();
  if (pairings.length) {
    await transaction
      .updateTable("browserSourcePairings")
      .set({ expiresAt: new Date(0) })
      .where(
        "codeHash",
        "in",
        pairings.map((row) => row.codeHash),
      )
      .execute();
  }
  const sources = await transaction
    .selectFrom("browserSources")
    .select(["id", "ownerId"])
    .where("deviceId", "in", [...deviceIds])
    .where("revokedAt", "is", null)
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute();
  if (!sources.length) return [];
  await transaction
    .updateTable("browserSources")
    .set({
      revokedAt,
      generation: sql<number>`generation + 1`,
      updatedAt: revokedAt,
    })
    .where(
      "id",
      "in",
      sources.map((row) => row.id),
    )
    .execute();
  return sources;
}

/**
 * Revokes every active Chrome per-site grant whose preferred source belonged to one of the
 * removed devices. Runs after `browser_profile_deletions` (lock-order rank 240).
 */
export async function revokeDeviceBrowserSiteGrantsInTransaction(
  transaction: Transaction<DatabaseSchema>,
  deviceIds: readonly DeviceId[],
  revokedAt: Date,
): Promise<number> {
  if (!deviceIds.length) return 0;
  const deviceSources = await transaction
    .selectFrom("browserSources")
    .select("id")
    .where("deviceId", "in", [...deviceIds])
    .execute();
  if (!deviceSources.length) return 0;
  const sourceIds = deviceSources.map((row) => row.id);
  const grants = await transaction
    .selectFrom("browserSiteGrants")
    .select("id")
    .where("preferredSourceId", "in", sourceIds)
    .where("revokedAt", "is", null)
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute();
  if (!grants.length) return 0;
  await transaction
    .updateTable("browserSiteGrants")
    .set({ revokedAt })
    .where(
      "id",
      "in",
      grants.map((row) => row.id),
    )
    .execute();
  return grants.length;
}

/**
 * Cancels every pending device-scoped approval Request (device access, Full Disk Access,
 * saved-password / card sign-ins on this device, and browser sign-ins for its closed sessions).
 */
export async function cancelRemovedDeviceRequestsInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly deviceIds: readonly DeviceId[];
    readonly runnerIds: readonly RunnerId[];
    readonly closedBrowserSessions: readonly BrowserSessionId[];
    readonly resolvedAt: Date;
  },
): Promise<readonly RequestId[]> {
  const machineIds = [...new Set<string>([...input.deviceIds, ...input.runnerIds])];
  const sessionIds = [...new Set<string>(input.closedBrowserSessions)];
  if (!machineIds.length && !sessionIds.length) return [];
  const pending = await transaction
    .selectFrom("requests")
    .select("id")
    .where("status", "=", "pending")
    .where((eb) =>
      eb.or([
        ...(machineIds.length
          ? [
              eb.and([
                eb("kind", "in", ["device.access", "machine.full-disk-access"]),
                eb(sql<string>`payload->>'machineId'`, "in", machineIds),
              ]),
              eb.and([
                eb("kind", "=", "browser.password-sign-in"),
                eb(sql<string>`payload->>'runnerId'`, "in", machineIds),
              ]),
              accessAskAbout(machineIds),
            ]
          : []),
        ...(sessionIds.length
          ? [
              eb.and([
                eb("kind", "=", "browser.sign-in"),
                eb(sql<string>`payload->>'sessionId'`, "in", sessionIds),
              ]),
            ]
          : []),
      ]),
    )
    .execute();
  if (!pending.length) return [];
  return cancelPending(transaction, {
    requestIds: pending.map((row) => row.id),
    reason: "resource-deleted",
    resolvedAt: input.resolvedAt,
  });
}
export async function clearRemovedDeviceStopsInTransaction(
  transaction: Transaction<DatabaseSchema>,
  deviceIds: readonly DeviceId[],
) {
  if (deviceIds.length)
    await transaction
      .deleteFrom("computerUseStops")
      .where("runnerId", "in", [...deviceIds])
      .execute();
}
export type DeviceRemovalEffects = Awaited<ReturnType<typeof revokeRunner>>;

export async function removeDevice(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  deviceId: DeviceId,
  ownerId: UserId,
  options: {
    readonly administration?: AdministrationCommandIdentity | undefined;
    readonly temporaryExpiry?: { readonly connectionGeneration: number };
  } = {},
): Promise<DeviceRemovalEffects> {
  return commitPersonalMutation(database, async (transaction, mutation) => {
    const device = await transaction
      .selectFrom("devices")
      .selectAll()
      .where("id", "=", deviceId)
      .executeTakeFirst();
    if (
      !device ||
      (device.ownerKind === "user" && device.ownerUserId !== ownerId) ||
      (!device.removedAt &&
        (await deviceOwnershipIn(transaction, deviceId))?.effectiveOwner !== ownerId)
    )
      throw new OpensteerError({ code: "not_found", message: "Device not found" });
    const self = await transaction
      .selectFrom("deviceDrivers")
      .select("runnerId")
      .where("deviceId", "=", deviceId)
      .where("role", "=", "self")
      .executeTakeFirst();
    if (self)
      return revokeRunner(transaction, links, self.runnerId, ownerId, {
        ...options,
        allowDeployment: true,
      });
    return administrationCommand(transaction, options.administration, async () => {
      const effects = device.removedAt
        ? { removedDeviceIds: [deviceId], detachedDeviceBindings: [] as DeviceDriverIdentity[] }
        : await lockDeviceRemovalInTransaction(transaction, { deviceId });
      if (!device.removedAt)
        await transaction
          .insertInto("securityAudit")
          .values({
            id: createId("securityAudit"),
            action: "device.removed",
            actorSessionId: null,
            actorUserId: ownerId,
            requestId: createId("command"),
            targetType: "device",
            targetId: deviceId,
            metadata: jsonValue({ kind: device.kind }),
          })
          .execute();
      const revokedAt = new Date();
      const revokedBrowserSources = await revokeDeviceBrowserSourcesInTransaction(
        transaction,
        [deviceId],
        revokedAt,
      );
      await clearRemovedDeviceStopsInTransaction(transaction, [deviceId]);
      const revoked = await revokeComputerConnectionsInTransaction(transaction, { deviceId });
      const cancelledRequestIds = await cancelRemovedDeviceRequestsInTransaction(transaction, {
        deviceIds: [deviceId],
        runnerIds: [],
        closedBrowserSessions: [],
        resolvedAt: revokedAt,
      });
      const revokedSiteGrantCount = await revokeDeviceBrowserSiteGrantsInTransaction(
        transaction,
        [deviceId],
        revokedAt,
      );
      if (revokedBrowserSources.length || revokedSiteGrantCount > 0)
        mutation.bumpResource("browser-profile");
      await transaction
        .selectFrom("authSessions")
        .select("id")
        .where("deviceId", "=", deviceId)
        .orderBy("id")
        // FOR UPDATE: Device removal deletes only this Device's bound sessions.
        .forUpdate()
        .execute();
      const ended = await transaction
        .deleteFrom("authSessions")
        .where("deviceId", "=", deviceId)
        .returning("id")
        .execute();
      if (!device.removedAt) mutation.bumpResource("machine");
      return {
        ...effects,
        endedSessionIds: ended.map((r) => r.id),
        deletedBrowserProfiles: [],
        cancelledRequestIds: [...revoked.cancelledRequestIds, ...cancelledRequestIds],
        closedBrowserSessions: [],
        revokedBrowserSources,
        revokedComputerConnectionIds: revoked.connectionIds,
      };
    });
  });
}
