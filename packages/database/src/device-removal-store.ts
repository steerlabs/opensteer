import { lockGrantHolders, endGrantResource } from "./grant-end.js";
import { accessAskAbout } from "./command-request-store.js";
import {
  administrationCommand,
  type AdministrationCommandIdentity,
} from "./administration-command.js";
import {
  createId,
  deviceDriverRouting,
  OpensteerError,
  type BrowserSourceId,
  type DeviceId,
  type DeviceDriverIdentity,
  type RequestId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import {
  compileDevicePolicy,
  type BrowserSessionId,
  type StoredDevicePolicy,
} from "@opensteer/protocol";
import { sql, type Kysely, type Selectable, type Transaction } from "kysely";
import { preparePendingCancellation } from "./request-cancellation.js";
import { lockRunnerPlacements } from "./run-projection-locks.js";
import { selfLessDevicePolicy } from "./device-access-compiler.js";
import { deviceOwnershipIn } from "./machine-ownership.js";
import { removeDeviceRules } from "./device-access-compiler.js";
import { revokeRunner, revokeScreenHelperInTransaction } from "./runner-store.js";
import { commitPersonalMutation, type PersonalMutation } from "./personal-mutation.js";
import type { DatabaseSchema, DeviceTable } from "./schema.js";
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

/**
 * Takes a Runner, a Device or both off their slots. A Device goes with them only while nothing else
 * drives it: a phone whose app signs out keeps its screen (and the screen keeps the phone), so only
 * the app's slot is detached and the row stays, holding what a phone without its app can. An
 * Android phone whose last screen helper goes, with no app, goes too.
 */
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
  const ownSlots = slots.filter((s) => s.runnerId === input.runnerId);
  const candidateIds = [
    ...new Set([...(input.deviceId ? [input.deviceId] : []), ...ownSlots.map((s) => s.deviceId)]),
  ];
  const allSlots = candidateIds.length
    ? await transaction
        .selectFrom("deviceDrivers")
        .selectAll()
        .where("deviceId", "in", candidateIds)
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
  const deviceIds = [...candidateIds].sort();
  let lockedDrivers: {
    deviceId: DeviceId;
    role: "self" | "screen";
    runnerId: RunnerId;
    generation: string;
    detachedAt: Date | null;
  }[] = [];
  const devices = new Map<
    DeviceId,
    { platform: string | null; accessPolicy: StoredDevicePolicy }
  >();
  if (deviceIds.length) {
    for (const row of await transaction
      .selectFrom("devices")
      .select(["id", "platform", "accessPolicy"])
      .where("id", "in", deviceIds)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute())
      devices.set(row.id, row);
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
  const othersOn = (deviceId: DeviceId) =>
    allSlots.some((s) => s.deviceId === deviceId && s.runnerId !== input.runnerId);
  const removedDeviceIds = input.deviceId ? [input.deviceId] : [];
  const keptDeviceIds: DeviceId[] = [];
  for (const slot of ownSlots) {
    if (removedDeviceIds.includes(slot.deviceId) || keptDeviceIds.includes(slot.deviceId)) continue;
    if (othersOn(slot.deviceId)) {
      if (slot.role === "self") keptDeviceIds.push(slot.deviceId);
    } else if (deviceDriverRouting(slot.role, devices.get(slot.deviceId)?.platform) === "direct")
      removedDeviceIds.push(slot.deviceId);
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
  for (const slot of ownSlots
    .filter((s) => !removedDeviceIds.includes(s.deviceId))
    .sort((a, b) => a.deviceId.localeCompare(b.deviceId) || a.role.localeCompare(b.role))) {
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
  for (const id of keptDeviceIds.sort())
    await transaction
      .updateTable("devices")
      .set({
        accessPolicy: jsonValue(selfLessDevicePolicy(devices.get(id)!.accessPolicy)),
        accessPolicyRevision: sql<number>`access_policy_revision + 1`,
        updatedAt: new Date(),
      })
      .where("id", "=", id)
      .execute();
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
  return { removedDeviceIds, keptDeviceIds, detachedDeviceBindings };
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
 * Cancels every pending device-scoped approval Request (device access, what a device needs,
 * saved-password / card sign-ins on this device, and browser sign-ins for its closed sessions).
 */
export async function cancelRemovedDeviceRequestsInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly deviceIds: readonly DeviceId[];
    readonly runnerIds: readonly RunnerId[];
    /** Devices that stay, though a Runner of theirs that shares their id is going. */
    readonly keptDeviceIds?: readonly DeviceId[];
    readonly closedBrowserSessions: readonly BrowserSessionId[];
    readonly resolvedAt: Date;
  },
): Promise<readonly RequestId[]> {
  const runnerIds = [...new Set<string>([...input.deviceIds, ...input.runnerIds])];
  const machineIds = runnerIds.filter((id) => !input.keptDeviceIds?.includes(id as DeviceId));
  const sessionIds = [...new Set<string>(input.closedBrowserSessions)];
  if (!runnerIds.length && !sessionIds.length) return [];
  const pending = await transaction
    .selectFrom("requests")
    .select("id")
    .where("status", "=", "pending")
    .where((eb) =>
      eb.or([
        ...(machineIds.length
          ? [
              eb.and([
                eb(sql<string>`settlement->>'subjectKind'`, "=", "device-needs"),
                eb(sql<string>`settlement->>'deviceId'`, "in", machineIds),
              ]),
              accessAskAbout(machineIds),
            ]
          : []),
        ...(runnerIds.length
          ? [
              eb.and([
                eb("kind", "=", "browser.password-sign-in"),
                eb(sql<string>`payload->>'runnerId'`, "in", runnerIds),
              ]),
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
  const cancellation = await preparePendingCancellation(transaction, {
    requestIds: pending.map((row) => row.id),
    reason: "resource-deleted",
    resolvedAt: input.resolvedAt,
  });
  await cancellation.lockThreads();
  for (const runnerId of input.runnerIds) await lockRunnerPlacements(transaction, runnerId);
  return cancellation.apply();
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
    // A phone whose app signed out keeps a detached app slot: only an attached one signs out.
    const drivers = (
      await transaction
        .selectFrom("deviceDrivers")
        .select(["runnerId", "role"])
        .where("deviceId", "=", deviceId)
        .$if(!device.removedAt, (query) => query.where("detachedAt", "is", null))
        .orderBy("runnerId")
        .execute()
    ).filter((driver) => deviceDriverRouting(driver.role, device.platform) === "direct");
    const self = drivers.find((driver) => driver.role === "self");
    const removed = self
      ? await revokeRunner(transaction, links, self.runnerId, ownerId, {
          ...options,
          allowDeployment: true,
          removeDeviceId: deviceId,
        })
      : await removeDriverlessDevice(transaction, mutation, device, ownerId, options);
    // Its screen helper was enrolled for this phone alone, so it goes with it.
    let effects = removed;
    for (const helper of drivers.filter((driver) => driver.role === "screen"))
      effects = mergeRemovalEffects(
        effects,
        await revokeScreenHelperInTransaction(transaction, links, helper.runnerId, ownerId, {
          allowDeployment: true,
        }),
      );
    return effects;
  });
}

/** Both removals, each item once. */
export function mergeRemovalEffects(
  a: DeviceRemovalEffects,
  b: DeviceRemovalEffects,
): DeviceRemovalEffects {
  const merged = {} as Record<string, unknown[]>;
  for (const key of Object.keys(a) as (keyof DeviceRemovalEffects)[])
    merged[key] = [...new Set([...a[key], ...b[key]])];
  return merged as unknown as DeviceRemovalEffects;
}

async function removeDriverlessDevice(
  transaction: Transaction<DatabaseSchema>,
  mutation: PersonalMutation,
  device: Selectable<DeviceTable>,
  ownerId: UserId,
  options: { readonly administration?: AdministrationCommandIdentity | undefined },
): Promise<DeviceRemovalEffects> {
  const deviceId = device.id;
  await lockGrantHolders(transaction, ownerId, options.administration);
  return administrationCommand(transaction, options.administration, async () => {
    const effects = device.removedAt
      ? {
          removedDeviceIds: [deviceId],
          keptDeviceIds: [],
          detachedDeviceBindings: [] as DeviceDriverIdentity[],
        }
      : await lockDeviceRemovalInTransaction(transaction, { deviceId });
    await endGrantResource(transaction, ownerId, { kind: "device", deviceId });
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
    const revokedComputerConnectionIds = await removeDeviceRules(transaction, [deviceId]);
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
      revokedRunnerIds: [],
      endedSessionIds: ended.map((r) => r.id),
      deletedBrowserProfiles: [],
      cancelledRequestIds,
      closedBrowserSessions: [],
      revokedBrowserSources,
      revokedComputerConnectionIds,
    };
  });
}
