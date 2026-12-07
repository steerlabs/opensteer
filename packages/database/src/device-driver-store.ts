import { outsideName } from "@opensteer/shared/outsideName";
import {
  createId,
  DeviceIdSchema,
  OpensteerError,
  type AuthSessionId,
  type DeviceId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import { machineAccessPolicyDefault } from "@opensteer/protocol";
import { type Kysely, type Transaction } from "kysely";
import {
  administrationCommand,
  type AdministrationCommandIdentity,
} from "./administration-command.js";
import { deviceOwnershipIn, machineOwnershipIn } from "./machine-ownership.js";
import { getSelfDeviceId } from "./device-inventory-store.js";
import { withPersonalTransaction } from "./personal-transaction.js";
import { jsonValue } from "./store-primitives.js";
import { requestSettlementActor } from "./request-settlement.js";
import type { DatabaseSchema } from "./schema.js";

export interface IphoneScreenActor {
  readonly userId: UserId;
  /**
   * The person's signed-in session. Only a detach may have none: an agent the door admitted
   * detaches as the owner, since it only ends what the screen driver could do.
   */
  readonly sessionId: AuthSessionId | null;
  readonly idempotencyKey: string;
}
export interface AttachIphoneScreenInput extends IphoneScreenActor {
  readonly sessionId: AuthSessionId;
  readonly driverRunnerId: RunnerId;
  readonly driverConnectionGeneration: number;
  /** Supplied by the Host only after the authenticated integrations welcome negotiated version 1. */
  readonly negotiatedScreenDrivers: 1;
  /** Deployment-scoped one-way hash of the physical iPhone UDID, never exposed on client APIs. */
  readonly identityHash?: string | undefined;
  readonly target:
    | { readonly kind: "new"; readonly name: string }
    | {
        readonly kind: "existing";
        readonly deviceId: DeviceId;
        readonly expectedGeneration: number;
      };
}
export interface DetachIphoneScreenInput extends IphoneScreenActor {
  readonly deviceId: DeviceId;
  readonly expectedGeneration: number;
  readonly driverRunnerId?: RunnerId | undefined;
}
export interface IphoneScreenBindingResult {
  readonly deviceId: DeviceId;
  readonly generation: number;
}
export interface IphoneScreenDetachResult extends IphoneScreenBindingResult {
  readonly remainingDrivers: number;
}
export interface BackfillDeviceScreenIdentityHashInput {
  readonly deviceId: DeviceId;
  readonly runnerId: RunnerId;
  readonly generation: number;
  readonly identityHash: string;
}
const refused = () =>
  new OpensteerError({ code: "forbidden", message: "iPhone screen driver operation refused" });
const conflict = () =>
  new OpensteerError({
    code: "conflict",
    message: "The screen driver changed. Refresh this device.",
  });
async function requirePerson(transaction: Transaction<DatabaseSchema>, input: IphoneScreenActor) {
  const deployment = await transaction
    .selectFrom("deployments")
    .select(["id", "deploymentShape"])
    .where("singletonKey", "=", "primary")
    .executeTakeFirstOrThrow();
  if (input.sessionId === null) {
    const user = await transaction
      .selectFrom("users")
      .select("disabledAt")
      .where("id", "=", input.userId)
      .executeTakeFirst();
    if (!user || user.disabledAt !== null) throw refused();
    return deployment.id;
  }
  const session = await transaction
    .selectFrom("authSessions")
    .innerJoin("users", "users.id", "authSessions.userId")
    .select(["authSessions.userId", "expiresAt", "absoluteExpiresAt", "users.disabledAt"])
    .where("authSessions.id", "=", input.sessionId)
    .executeTakeFirst();
  if (
    !session ||
    session.userId !== input.userId ||
    session.disabledAt !== null ||
    session.expiresAt <= new Date() ||
    session.absoluteExpiresAt <= new Date()
  )
    throw refused();
  return deployment.id;
}
function command(
  input: IphoneScreenActor,
  type: string,
  request: Readonly<Record<string, unknown>>,
): AdministrationCommandIdentity {
  return {
    requestedBy: input.userId,
    idempotencyKey: input.idempotencyKey,
    type,
    request,
    authoritySource: { kind: "user-session", userId: input.userId },
  };
}
async function requireScreenPhone(
  transaction: Transaction<DatabaseSchema>,
  deviceId: DeviceId,
  userId: UserId,
  deploymentId: import("@opensteer/core").DeploymentId,
) {
  const device = await transaction
    .selectFrom("devices")
    .selectAll()
    .where("id", "=", deviceId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (
    !device ||
    device.deploymentId !== deploymentId ||
    device.removedAt ||
    device.kind !== "phone" ||
    device.platform !== "ios" ||
    (await deviceOwnershipIn(transaction, deviceId))?.effectiveOwner !== userId
  )
    throw refused();
  // Even a detached self slot identifies an app-enrolled phone, never a screen-only target.
  const self = await transaction
    .selectFrom("deviceDrivers")
    .select("deviceId")
    .where("deviceId", "=", deviceId)
    .where("role", "=", "self")
    .executeTakeFirst();
  if (self) throw refused();
  return device;
}
export async function attachIphoneScreen(
  database: Kysely<DatabaseSchema>,
  input: AttachIphoneScreenInput,
): Promise<IphoneScreenBindingResult> {
  const target =
    input.target.kind === "new"
      ? { ...input.target, name: input.target.name.trim() }
      : input.target;
  if (target.kind === "new" && (!target.name || target.name.length > 120))
    throw new OpensteerError({ code: "bad_request", message: "Device name is invalid" });
  return withPersonalTransaction(database, async (transaction) => {
    const deploymentId = await requirePerson(transaction, input);
    const result = await administrationCommand(
      transaction,
      // Keep the idempotency fingerprint free of optional v2 fields so a pending
      // attach saved by an older Desktop replays cleanly after an update.
      command(input, "iphone.screen.attach", {
        driverRunnerId: input.driverRunnerId,
        target,
      }),
      async () => {
        const existingDrivers =
          target.kind === "existing"
            ? await transaction
                .selectFrom("deviceDrivers")
                .select("runnerId")
                .where("deviceId", "=", target.deviceId)
                .where("role", "=", "screen")
                .execute()
            : [];
        const runners = await transaction
          .selectFrom("runners")
          .selectAll()
          .where(
            "id",
            "in",
            [
              ...new Set([
                input.driverRunnerId,
                ...existingDrivers.map(({ runnerId }) => runnerId),
              ]),
            ].sort(),
          )
          .orderBy("id")
          .forNoKeyUpdate()
          .execute();
        const runner = runners.find((r) => r.id === input.driverRunnerId);
        const selfId = await getSelfDeviceId(transaction, input.driverRunnerId);
        if (
          !runner ||
          runner.revokedAt ||
          !selfId ||
          runner.device?.platform !== "macos" ||
          !runner.allowedModules.includes("integrations") ||
          runner.moduleDescriptors.integrations?.platform !== "darwin" ||
          runner.moduleDescriptors.integrations.screenDrivers !== 1 ||
          input.negotiatedScreenDrivers !== 1 ||
          Number(runner.connectionGeneration) !== input.driverConnectionGeneration
        )
          throw refused();
        const deviceId =
          target.kind === "existing" ? target.deviceId : DeviceIdSchema.parse(createId("device"));
        // Lock the driver's self Device and target together, before any binding slot.
        const devices = await transaction
          .selectFrom("devices")
          .selectAll()
          .where("id", "in", [...new Set([selfId, deviceId])].sort())
          .orderBy("id")
          .forNoKeyUpdate()
          .execute();
        const self = devices.find((device) => device.id === selfId);
        if (
          !self ||
          self.removedAt ||
          self.deploymentId !== deploymentId ||
          (await deviceOwnershipIn(transaction, selfId))?.effectiveOwner !== input.userId ||
          (await machineOwnershipIn(transaction, input.driverRunnerId))?.effectiveOwner !==
            input.userId
        )
          throw refused();
        let existingDevice: Awaited<ReturnType<typeof requireScreenPhone>> | undefined;
        if (target.kind === "new")
          await transaction
            .insertInto("devices")
            .values({
              id: deviceId,
              deploymentId,
              ownerKind: "user",
              ownerUserId: input.userId,
              name: outsideName(target.name, 120) || "Device",
              kind: "phone",
              platform: "ios",
              form: "phone",
              accessPolicy: jsonValue({
                ...machineAccessPolicyDefault,
                browser: false,
                apps: false,
                reach: "nobody",
              }),
              accessPolicyRevision: 1,
              screenIdentityHash: input.identityHash ?? null,
              removedAt: null,
            })
            .execute();
        else
          existingDevice = await requireScreenPhone(
            transaction,
            deviceId,
            input.userId,
            deploymentId,
          );
        const slots = await transaction
          .selectFrom("deviceDrivers")
          .selectAll()
          .where("deviceId", "in", [...new Set([selfId, deviceId])].sort())
          .orderBy("deviceId")
          .orderBy("role")
          .orderBy("runnerId")
          .forNoKeyUpdate()
          .execute();
        const selfSlot = slots.find((slot) => slot.deviceId === selfId && slot.role === "self");
        if (!selfSlot || selfSlot.detachedAt || selfSlot.runnerId !== input.driverRunnerId)
          throw refused();
        const screenSlots = slots.filter(
          (slot) => slot.deviceId === deviceId && slot.role === "screen",
        );
        const maxGeneration = screenSlots.reduce(
          (max, slot) => Math.max(max, Number(slot.generation)),
          0,
        );
        if (target.kind === "existing") {
          const ownSlot = screenSlots.find((slot) => slot.runnerId === input.driverRunnerId);
          // When another Mac is still attached, detached rows are hidden from `machines.list`, so
          // clients only observe currently attached generations (e.g. Mac A at gen 1 after Mac B
          // detached at gen 3). Accept either the overall max generation, this Mac's own row, or
          // any currently attached driver's generation while still rejecting stale detached ones.
          const expectedMatchesVisible =
            maxGeneration === target.expectedGeneration ||
            Number(ownSlot?.generation ?? 0) === target.expectedGeneration ||
            screenSlots.some(
              (slot) =>
                slot.detachedAt === null && Number(slot.generation) === target.expectedGeneration,
            );
          if (screenSlots.length === 0 || !expectedMatchesVisible) throw conflict();
          if (existingDevice) {
            const otherAttached = screenSlots.some(
              (slot) => slot.runnerId !== input.driverRunnerId && slot.detachedAt === null,
            );
            if (otherAttached) {
              if (input.identityHash === undefined)
                throw new OpensteerError({
                  code: "conflict",
                  message:
                    "Update Opensteer on this Mac before adding it to an iPhone already paired with another Mac.",
                });
              if (existingDevice.screenIdentityHash === null)
                throw new OpensteerError({
                  code: "conflict",
                  message:
                    "Update and open Opensteer on the already-paired Mac first so it can verify this iPhone before adding another Mac.",
                });
              if (existingDevice.screenIdentityHash !== input.identityHash)
                throw new OpensteerError({
                  code: "conflict",
                  message:
                    "A different iPhone is connected. Plug in the same iPhone to add this Mac.",
                });
            } else {
              // If an older Desktop re-attaches as the sole driver without supplying an identity
              // hash, clear any previously stored hash to NULL so a different physical phone
              // cannot inherit the old hash and pass later multi-Mac fencing.
              const nextHash = input.identityHash ?? null;
              if (existingDevice.screenIdentityHash !== nextHash) {
                await transaction
                  .updateTable("devices")
                  .set({ screenIdentityHash: nextHash, updatedAt: new Date() })
                  .where("id", "=", deviceId)
                  .execute();
              }
            }
          }
        }
        const generation = maxGeneration + 1;
        await transaction
          .insertInto("deviceDrivers")
          .values({
            deviceId,
            role: "screen",
            runnerId: input.driverRunnerId,
            generation,
            detachedAt: null,
          })
          .onConflict((c) =>
            c.columns(["deviceId", "role", "runnerId"]).doUpdateSet({
              generation,
              detachedAt: null,
              updatedAt: new Date(),
            }),
          )
          .execute();
        await audit(transaction, input, "device.screen.attached", deviceId, generation);
        return { deviceId, generation };
      },
    );
    await requestSettlementActor(transaction, input.userId, input.sessionId);
    return result;
  });
}
export async function detachIphoneScreen(
  database: Kysely<DatabaseSchema>,
  input: DetachIphoneScreenInput,
): Promise<IphoneScreenDetachResult> {
  return withPersonalTransaction(database, async (transaction) => {
    const deploymentId = await requirePerson(transaction, input);
    const result = await administrationCommand(
      transaction,
      // `(deviceId, role='screen', generation)` is unique across all Macs, so
      // omitting optional `driverRunnerId` preserves idempotent replay across
      // Desktop updates without weakening slot identity.
      command(input, "iphone.screen.detach", {
        deviceId: input.deviceId,
        expectedGeneration: input.expectedGeneration,
      }),
      async () => {
        await requireScreenPhone(transaction, input.deviceId, input.userId, deploymentId);
        const bindings = await transaction
          .selectFrom("deviceDrivers")
          .selectAll()
          .where("deviceId", "=", input.deviceId)
          .where("role", "=", "screen")
          .orderBy("runnerId")
          .forNoKeyUpdate()
          .execute();
        const binding = bindings.find(
          (slot) =>
            Number(slot.generation) === input.expectedGeneration &&
            (input.driverRunnerId === undefined || slot.runnerId === input.driverRunnerId),
        );
        if (!binding) throw conflict();
        const maxGeneration = bindings.reduce(
          (max, slot) => Math.max(max, Number(slot.generation)),
          0,
        );
        const generation = maxGeneration + 1;
        const remainingDrivers = bindings.filter(
          (slot) => slot.runnerId !== binding.runnerId && slot.detachedAt === null,
        ).length;
        await transaction
          .updateTable("deviceDrivers")
          .set({ generation, detachedAt: new Date(), updatedAt: new Date() })
          .where("deviceId", "=", input.deviceId)
          .where("role", "=", "screen")
          .where("runnerId", "=", binding.runnerId)
          .execute();
        await audit(transaction, input, "device.screen.detached", input.deviceId, generation);
        return { deviceId: input.deviceId, generation, remainingDrivers };
      },
    );
    await requestSettlementActor(transaction, input.userId, input.sessionId ?? undefined);
    return result;
  });
}
export type BackfillDeviceScreenIdentityHashOutcome = "updated" | "already-set" | "skipped";
export async function backfillDeviceScreenIdentityHash(
  database: Kysely<DatabaseSchema>,
  input: BackfillDeviceScreenIdentityHashInput,
): Promise<BackfillDeviceScreenIdentityHashOutcome> {
  if (!/^[0-9a-f]{64}$/u.test(input.identityHash)) return "skipped";
  return withPersonalTransaction(database, async (transaction) => {
    const device = await transaction
      .selectFrom("devices")
      .select(["id", "kind", "platform", "removedAt", "screenIdentityHash"])
      .where("id", "=", input.deviceId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (
      !device ||
      device.removedAt !== null ||
      device.kind !== "phone" ||
      device.platform !== "ios"
    )
      return "skipped";
    if (device.screenIdentityHash !== null) return "already-set";
    const slots = await transaction
      .selectFrom("deviceDrivers")
      .select(["runnerId", "generation", "detachedAt"])
      .where("deviceId", "=", input.deviceId)
      .where("role", "=", "screen")
      .orderBy("runnerId")
      .forNoKeyUpdate()
      .execute();
    const attached = slots.filter((slot) => slot.detachedAt === null);
    if (
      attached.length !== 1 ||
      attached[0]?.runnerId !== input.runnerId ||
      Number(attached[0].generation) !== input.generation
    )
      return "skipped";
    await transaction
      .updateTable("devices")
      .set({ screenIdentityHash: input.identityHash, updatedAt: new Date() })
      .where("id", "=", input.deviceId)
      .where("screenIdentityHash", "is", null)
      .execute();
    return "updated";
  });
}
async function audit(
  transaction: Transaction<DatabaseSchema>,
  input: IphoneScreenActor,
  action: string,
  deviceId: DeviceId,
  generation: number,
) {
  await transaction
    .insertInto("securityAudit")
    .values({
      id: createId("securityAudit"),
      action,
      actorSessionId: input.sessionId,
      actorUserId: input.userId,
      metadata: jsonValue({ generation }),
      requestId: input.idempotencyKey,
      targetId: deviceId,
      targetType: "device",
    })
    .execute();
}
