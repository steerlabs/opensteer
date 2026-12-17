import { withPersonalTransaction } from "./personal-transaction.js";
import { initialDevicePolicy, policyView, compileDeviceAccess } from "./device-access-compiler.js";
import { outsideName } from "@opensteer/shared/outsideName";
import { computerConnectionDeviceId } from "./integration-connections.js";
import { directDriverSlot } from "./device-driver-routing.js";
import {
  administrationCommand,
  type AdministrationCommandIdentity,
} from "./administration-command.js";
import { renameRunner } from "./runner-store.js";
import { activePersonalMutation, commitPersonalMutation } from "./personal-mutation.js";
import { deviceOwnershipIn } from "./machine-ownership.js";
import {
  DeviceFactsSchema,
  DeviceIdSchema,
  OpensteerError,
  emptyDeviceFacts,
  type DeviceFacts,
  type DeviceId,
  type EnvironmentId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import {
  deviceKind,
  newDeviceAccessPolicy,
  type MachineAccessPolicy,
  type RunnerDevice,
  type RunnerModuleName,
} from "@opensteer/protocol";
import { sql, type Kysely, type Selectable } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { jsonValue } from "./store-primitives.js";

export type DeviceInventoryRecord = Omit<
  Selectable<DatabaseSchema["devices"]>,
  "screenIdentityHash"
> & {
  readonly screenIdentityHash?: string | null;
};
export interface DeviceDriverRecord {
  readonly deviceId: DeviceId;
  readonly role: "self" | "screen";
  readonly runnerId: RunnerId;
  readonly generation: number;
  readonly detachedAt: Date | null;
}
export const deviceConnectedNoticeLifetimeMs = 7 * 24 * 60 * 60 * 1_000;

export interface DeviceConnectedNoticeRecord {
  readonly deviceId: DeviceId;
  readonly name: string;
  readonly connectedAt: Date;
}

export interface RemovedDeviceRecord {
  readonly id: DeviceId;
  readonly name: string;
  readonly runnerId: RunnerId | null;
  readonly environmentIds: readonly EnvironmentId[];
  readonly removedAt: Date;
}

export async function listDeviceConnectedNotices(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  now = new Date(),
): Promise<readonly DeviceConnectedNoticeRecord[]> {
  const cutoff = new Date(now.getTime() - deviceConnectedNoticeLifetimeMs);
  const rows = await database
    .selectFrom("deviceConnectedNotices")
    .innerJoin("devices", "devices.id", "deviceConnectedNotices.deviceId")
    .select([
      "deviceConnectedNotices.deviceId",
      "devices.name as deviceName",
      "deviceConnectedNotices.deviceName as recordedName",
      "deviceConnectedNotices.connectedAt",
    ])
    .where("deviceConnectedNotices.ownerUserId", "=", ownerId)
    .where("deviceConnectedNotices.dismissedAt", "is", null)
    .where("deviceConnectedNotices.connectedAt", ">", cutoff)
    .where("devices.removedAt", "is", null)
    .orderBy("deviceConnectedNotices.connectedAt", "desc")
    .orderBy("deviceConnectedNotices.deviceId", "asc")
    .limit(100)
    .execute();
  return rows.map((row) => ({
    deviceId: row.deviceId,
    name: row.deviceName || row.recordedName,
    connectedAt: row.connectedAt,
  }));
}

export async function dismissDeviceConnectedNotice(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly deviceId: DeviceId;
    readonly ownerId: UserId;
    readonly administration?: AdministrationCommandIdentity;
  },
): Promise<void> {
  await commitPersonalMutation(database, (transaction, mutation) =>
    administrationCommand(transaction, input.administration, async () => {
      const updated = await transaction
        .updateTable("deviceConnectedNotices")
        .set({ dismissedAt: new Date() })
        .where("deviceId", "=", input.deviceId)
        .where("ownerUserId", "=", input.ownerId)
        .where("dismissedAt", "is", null)
        .executeTakeFirst();
      if (updated.numUpdatedRows > 0n) mutation.bumpResource("machine");
    }),
  );
}

export async function listRemovedDevices(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly ownerId: UserId;
    readonly includeDeployment: boolean;
    readonly limit?: number;
  },
): Promise<readonly RemovedDeviceRecord[]> {
  const limit = Math.max(1, Math.min(input.limit ?? 400, 400));
  const devices = await database
    .selectFrom("devices")
    .select(["id", "name", "removedAt"])
    .where((eb) =>
      eb.or([
        eb("ownerUserId", "=", input.ownerId),
        ...(input.includeDeployment ? [eb("ownerKind", "=", "deployment")] : []),
      ]),
    )
    .where("removedAt", "is not", null)
    .orderBy("removedAt", "desc")
    .orderBy("id", "asc")
    .limit(limit)
    .execute();
  if (devices.length === 0) return [];
  const deviceIds = devices.map((device) => device.id);
  const drivers = await database
    .selectFrom("deviceDrivers")
    .select(["deviceId", "runnerId"])
    .where("deviceId", "in", deviceIds)
    .where("role", "=", "self")
    .execute();
  const runnerByDevice = new Map<DeviceId, RunnerId>();
  for (const driver of drivers) runnerByDevice.set(driver.deviceId, driver.runnerId);
  const runnerIds = [...new Set(drivers.map((driver) => driver.runnerId))];
  const environments = runnerIds.length
    ? await database
        .selectFrom("executionEnvironments")
        .select(["id", "runnerId"])
        .where("runnerId", "in", runnerIds)
        .orderBy("id", "asc")
        .execute()
    : [];
  const envsByRunner = new Map<RunnerId, EnvironmentId[]>();
  for (const env of environments) {
    if (!env.runnerId) continue;
    const list = envsByRunner.get(env.runnerId) ?? [];
    list.push(env.id);
    envsByRunner.set(env.runnerId, list);
  }
  return devices.map((device) => {
    const runnerId = runnerByDevice.get(device.id) ?? null;
    return {
      id: device.id,
      name: device.name,
      runnerId,
      environmentIds: runnerId ? (envsByRunner.get(runnerId) ?? []) : [],
      removedAt: device.removedAt!,
    };
  });
}

export async function getDevice(
  database: Kysely<DatabaseSchema>,
  deviceId: DeviceId,
): Promise<DeviceInventoryRecord | null> {
  const row = await database
    .selectFrom("devices")
    .selectAll()
    .where("id", "=", deviceId)
    .executeTakeFirst();
  return row
    ? {
        ...row,
        accessPolicy: policyView(row.accessPolicy),
        facts: DeviceFactsSchema.safeParse(row.facts).data ?? emptyDeviceFacts,
      }
    : null;
}
export async function listDevices(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly ownerId: UserId;
    readonly includeDeployment: boolean;
    readonly includeRemoved?: boolean;
    readonly ids?: readonly DeviceId[];
    readonly after?: DeviceId;
    readonly limit: number;
  },
): Promise<{
  readonly devices: readonly DeviceInventoryRecord[];
  readonly nextCursor: DeviceId | null;
}> {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100)
    throw new OpensteerError({ code: "bad_request", message: "Device page limit is invalid" });
  if (input.ids?.length === 0) return { devices: [], nextCursor: null };
  const rows = await database
    .selectFrom("devices")
    .selectAll()
    .where((eb) =>
      eb.or([
        eb("ownerUserId", "=", input.ownerId),
        ...(input.includeDeployment ? [eb("ownerKind", "=", "deployment")] : []),
      ]),
    )
    .$if(!input.includeRemoved, (q) => q.where("removedAt", "is", null))
    .$if(input.ids !== undefined, (q) => q.where("id", "in", input.ids!))
    .$if(input.after !== undefined, (q) => q.where("id", ">", input.after!))
    .orderBy("id")
    .limit(input.limit + 1)
    .execute();
  return {
    devices: rows.slice(0, input.limit).map((row) => ({
      ...row,
      accessPolicy: policyView(row.accessPolicy),
      facts: DeviceFactsSchema.safeParse(row.facts).data ?? emptyDeviceFacts,
    })),
    nextCursor: rows.length > input.limit ? rows[input.limit - 1]!.id : null,
  };
}
export function readMachineResourceKeys(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  input: {
    readonly asOf: Date;
    readonly limit: number;
    readonly after?: string;
    readonly id?: string;
  },
) {
  const devices = database
    .selectFrom("devices")
    .select([
      sql<string>`id`.as("id"),
      "name",
      sql<string>`kind`.as("status"),
      sql<"device" | "pending">`'device'`.as("source"),
    ])
    .where("removedAt", "is", null)
    .where((eb) => eb.or([eb("ownerUserId", "=", ownerId), eb("ownerKind", "=", "deployment")]));
  const pending = database
    .selectFrom("runnerEnrollments")
    .select(["id", "name", sql<string>`'pending'`.as("status")])
    .select(sql<"pending">`'pending'`.as("source"))
    .where("consumedAt", "is", null)
    .where("expiresAt", ">", input.asOf)
    .where((eb) => eb.or([eb("ownerUserId", "=", ownerId), eb("ownerKind", "=", "deployment")]));
  const query = database.selectFrom(devices.unionAll(pending).as("machine")).selectAll();
  return query
    .$if(input.after !== undefined, (q) => q.where("id", ">", input.after!))
    .$if(input.id !== undefined, (q) => q.where("id", "=", input.id!))
    .orderBy("id")
    .limit(input.limit)
    .execute();
}

export async function getSelfDeviceId(
  database: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
): Promise<DeviceId | null> {
  const row = await database
    .selectFrom("deviceDrivers")
    .innerJoin("devices", "devices.id", "deviceDrivers.deviceId")
    .innerJoin("runners", "runners.id", "deviceDrivers.runnerId")
    .select("devices.id")
    .where("deviceDrivers.runnerId", "=", runnerId)
    .where("deviceDrivers.role", "=", "self")
    .where("deviceDrivers.detachedAt", "is", null)
    .where("devices.removedAt", "is", null)
    .where("runners.revokedAt", "is", null)
    .executeTakeFirst();
  return row?.id ?? null;
}
/**
 * The device a runner is: its own (`self`), or, for an Android screen helper, the phone whose
 * screen it drives. Everything keyed by "this runner's device" (approvals asked by runner, facts,
 * sleep, renames) reads it here, so the helper speaks for its phone and never for a row of its own.
 */
export async function getRunnerHomeDeviceId(
  database: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
): Promise<DeviceId | null> {
  const row = await database
    .selectFrom("deviceDrivers")
    .innerJoin("devices", "devices.id", "deviceDrivers.deviceId")
    .innerJoin("runners", "runners.id", "deviceDrivers.runnerId")
    .select("devices.id")
    .where("deviceDrivers.runnerId", "=", runnerId)
    .where(directDriverSlot())
    .where("deviceDrivers.detachedAt", "is", null)
    .where("devices.removedAt", "is", null)
    .where("runners.revokedAt", "is", null)
    // `self` before `screen`: a runner that is a device of its own is that device.
    .orderBy("deviceDrivers.role", "desc")
    .executeTakeFirst();
  return row?.id ?? null;
}
export async function requireRunnerHomeDeviceId(
  database: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
): Promise<DeviceId> {
  const id = await getRunnerHomeDeviceId(database, runnerId);
  if (!id) throw new OpensteerError({ code: "not_found", message: "Active self Device not found" });
  return id;
}
export async function requireSelfDeviceId(
  database: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
): Promise<DeviceId> {
  const id = await getSelfDeviceId(database, runnerId);
  if (!id) throw new OpensteerError({ code: "not_found", message: "Active self Device not found" });
  return id;
}
export async function getDeviceSelfRunnerId(
  database: Kysely<DatabaseSchema>,
  deviceId: DeviceId,
): Promise<RunnerId | null> {
  const row = await database
    .selectFrom("deviceDrivers")
    .innerJoin("devices", "devices.id", "deviceDrivers.deviceId")
    .innerJoin("runners", "runners.id", "deviceDrivers.runnerId")
    .select("runners.id")
    .where("deviceDrivers.deviceId", "=", deviceId)
    .where("deviceDrivers.role", "=", "self")
    .where("deviceDrivers.detachedAt", "is", null)
    .where("devices.removedAt", "is", null)
    .where("runners.revokedAt", "is", null)
    .executeTakeFirst();
  return row?.id ?? null;
}
export async function requireDeviceSelfRunnerId(
  database: Kysely<DatabaseSchema>,
  deviceId: DeviceId,
): Promise<RunnerId> {
  const id = await getDeviceSelfRunnerId(database, deviceId);
  if (!id) throw new OpensteerError({ code: "not_found", message: "Active self Runner not found" });
  return id;
}
/**
 * The Runner an older client names a device by: its app's, else the Android screen helper that is
 * the whole of a phone without its app (those clients knew the helper as a device of its own).
 */
export async function getDeviceLegacyRunnerId(
  database: Kysely<DatabaseSchema>,
  deviceId: DeviceId,
): Promise<RunnerId | null> {
  const row = await database
    .selectFrom("deviceDrivers")
    .innerJoin("devices", "devices.id", "deviceDrivers.deviceId")
    .innerJoin("runners", "runners.id", "deviceDrivers.runnerId")
    .select("runners.id")
    .where("deviceDrivers.deviceId", "=", deviceId)
    .where(directDriverSlot())
    .where("deviceDrivers.detachedAt", "is", null)
    .where("devices.removedAt", "is", null)
    .where("runners.revokedAt", "is", null)
    .orderBy("deviceDrivers.role", "desc")
    .executeTakeFirst();
  return row?.id ?? null;
}
export async function requireDeviceLegacyRunnerId(
  database: Kysely<DatabaseSchema>,
  deviceId: DeviceId,
): Promise<RunnerId> {
  const id = await getDeviceLegacyRunnerId(database, deviceId);
  if (!id) throw new OpensteerError({ code: "not_found", message: "Active self Runner not found" });
  return id;
}
export async function listDeviceDrivers(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly deviceId?: DeviceId;
    readonly deviceIds?: readonly DeviceId[];
    readonly runnerId?: RunnerId;
    readonly includeDetached?: boolean;
  } = {},
): Promise<readonly DeviceDriverRecord[]> {
  if (input.deviceIds?.length === 0) return [];
  const rows = await database
    .selectFrom("deviceDrivers")
    .selectAll()
    .$if(input.deviceId !== undefined, (q) => q.where("deviceId", "=", input.deviceId!))
    .$if(input.deviceIds !== undefined, (q) => q.where("deviceId", "in", input.deviceIds!))
    .$if(input.runnerId !== undefined, (q) => q.where("runnerId", "=", input.runnerId!))
    .$if(!input.includeDetached, (q) => q.where("detachedAt", "is", null))
    .orderBy("deviceId")
    .orderBy("role")
    .orderBy("generation")
    .execute();
  return rows.map((row) => ({ ...row, generation: Number(row.generation) }));
}
export function classifySelfDevice(input: {
  readonly kind: "main" | "local" | "managed";
  readonly ownerKind: "deployment" | "user";
  readonly allowedModules: readonly RunnerModuleName[];
  readonly device: RunnerDevice | null;
}) {
  const device = input.device;
  const kind = deviceKind({
    main: input.kind === "main" && input.ownerKind === "deployment",
    allowedModules: input.allowedModules,
    device,
  });
  return { kind, platform: device?.platform ?? null, form: device?.form ?? null } as const;
}
export async function upsertSelfDeviceInTransaction(
  transaction: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
  initialPolicy: MachineAccessPolicy = newDeviceAccessPolicy,
  helloFacts?: DeviceFacts,
): Promise<void> {
  const deployment = await transaction
    .selectFrom("deployments")
    .select(["id", "deploymentShape"])
    .where("singletonKey", "=", "primary")
    .executeTakeFirstOrThrow();
  const runner = await transaction
    .selectFrom("runners")
    .selectAll()
    .where("id", "=", runnerId)
    .executeTakeFirstOrThrow();
  if (runner.ownerKind === "deployment" && !runner.allowedModules.includes("agents")) return;
  // A screen helper is never a device of its own: it is a phone's screen.
  if (runner.deviceProfile === "android-screen") return;
  const existing = await transaction
    .selectFrom("deviceDrivers")
    .select("deviceId")
    .where("runnerId", "=", runnerId)
    .where("role", "=", "self")
    .executeTakeFirst();
  const id = existing?.deviceId ?? DeviceIdSchema.parse(runnerId);
  const existingDevice = await transaction
    .selectFrom("devices")
    .select("id")
    .where("id", "=", id)
    .executeTakeFirst();
  let classification = classifySelfDevice(runner);
  // Older desktops advertised their platform only on the integrations module.
  const platform = runner.moduleDescriptors.integrations?.platform;
  if (!classification.platform && platform) {
    const inferred = platform === "darwin" ? "macos" : platform === "win32" ? "windows" : platform;
    if (inferred === "macos" || inferred === "windows" || inferred === "linux")
      classification = { ...classification, platform: inferred };
  }
  const shellFullDiskAccess = runner.moduleDescriptors.shell?.fullDiskAccess;
  const derivedPermissions = {
    ...helloFacts?.permissions,
    ...(shellFullDiskAccess === true
      ? { "full-disk-access": "granted" as const }
      : shellFullDiskAccess === false && !helloFacts?.permissions["full-disk-access"]
        ? { "full-disk-access": "denied" as const }
        : {}),
  };
  const nowIso = runner.updatedAt.toISOString();
  const mergedHelloFacts: DeviceFacts | null =
    helloFacts || Object.keys(derivedPermissions).length > 0
      ? {
          ...(helloFacts ?? emptyDeviceFacts),
          permissions: derivedPermissions,
          power: "awake",
          asleepSince: null,
          reportedAt: helloFacts?.reportedAt ?? nowIso,
        }
      : null;
  const values = {
    name: runner.name,
    ...classification,
    updatedAt: runner.updatedAt,
  };
  await transaction
    .insertInto("devices")
    .values({
      id,
      deploymentId: deployment.id,
      ownerKind: runner.ownerKind,
      ownerUserId: runner.ownerUserId,
      ...values,
      accessPolicy: jsonValue(initialDevicePolicy(initialPolicy, classification.kind === "home")),
      accessPolicyRevision: 1,
      ...(mergedHelloFacts
        ? {
            asleepSince: null,
            facts: jsonValue(mergedHelloFacts),
            factsReportedAt: runner.updatedAt,
          }
        : {}),
      removedAt: runner.revokedAt,
      createdAt: runner.createdAt,
    })
    .onConflict((c) =>
      c
        .column("id")
        .doUpdateSet({
          ...values,
          ...(mergedHelloFacts
            ? {
                asleepSince: null,
                facts: sql<DeviceFacts>`jsonb_set(
                  coalesce(devices.facts, '{}'::jsonb) || ${JSON.stringify(mergedHelloFacts)}::jsonb,
                  '{permissions}',
                  coalesce(devices.facts -> 'permissions', '{}'::jsonb) || ${JSON.stringify(mergedHelloFacts.permissions)}::jsonb,
                  true
                )`,
                factsReportedAt: runner.updatedAt,
              }
            : {}),
        })
        .where("devices.removedAt", "is", null),
    )
    .execute();
  await transaction
    .insertInto("deviceDrivers")
    .values({
      deviceId: id,
      role: "self",
      runnerId,
      generation: 1,
      detachedAt: runner.revokedAt,
      createdAt: runner.createdAt,
      updatedAt: runner.updatedAt,
    })
    .onConflict((c) => c.doNothing())
    .execute();
  if (
    !runner.revokedAt &&
    (existingDevice || classification.platform === "macos" || classification.platform === "ios")
  )
    await withPersonalTransaction(transaction, (tx) => compileDeviceAccess(tx, id));
  if (
    !existingDevice &&
    runner.revokedAt === null &&
    !runner.ephemeral &&
    runner.ownerKind === "user" &&
    runner.ownerUserId !== null &&
    (classification.kind === "computer" || classification.kind === "phone")
  ) {
    const inserted = await transaction
      .insertInto("deviceConnectedNotices")
      .values({
        deviceId: id,
        ownerUserId: runner.ownerUserId,
        deviceName: runner.name,
        connectedAt: runner.enrolledAt ?? runner.createdAt,
        dismissedAt: null,
      })
      .onConflict((c) => c.column("deviceId").doNothing())
      .returning("deviceId")
      .executeTakeFirst();
    if (inserted) {
      activePersonalMutation(transaction)?.react({
        type: "deviceConnected",
        deviceId: id,
        ownerUserId: runner.ownerUserId,
      });
    }
  }
}

export async function renameDevice(
  database: Kysely<DatabaseSchema>,
  deviceId: DeviceId,
  ownerId: UserId,
  name: string,
  options: { readonly administration?: AdministrationCommandIdentity } = {},
): Promise<void> {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 120)
    throw new OpensteerError({ code: "bad_request", message: "Device name is invalid" });
  await commitPersonalMutation(database, (transaction, mutation) =>
    administrationCommand(transaction, options.administration, async () => {
      if ((await deviceOwnershipIn(transaction, deviceId))?.effectiveOwner !== ownerId)
        throw new OpensteerError({ code: "not_found", message: "Device not found" });
      const self = await getDeviceSelfRunnerId(transaction, deviceId);
      if (self) return renameRunner(transaction, self, ownerId, trimmed, { allowDeployment: true });
      const name = outsideName(trimmed, 120) || "Device";
      await transaction
        .selectFrom("devices")
        .select("id")
        .where("id", "=", deviceId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      await transaction
        .updateTable("devices")
        .set({ name, updatedAt: new Date() })
        .where("id", "=", deviceId)
        .where("removedAt", "is", null)
        .execute();
      await transaction
        .selectFrom("integrationConnections")
        .select("id")
        .where(computerConnectionDeviceId, "=", deviceId)
        .where("status", "!=", "revoked")
        .orderBy("id")
        .forNoKeyUpdate()
        .execute();
      await transaction
        .updateTable("integrationConnections")
        .set({ displayName: name, updatedAt: new Date() })
        .where(computerConnectionDeviceId, "=", deviceId)
        .where("status", "!=", "revoked")
        .execute();
      mutation.bumpResource("machine");
    }),
  );
}
