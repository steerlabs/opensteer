import { getSelfDeviceId, getDeviceSelfRunnerId } from "./device-inventory-store.js";
import {
  createId,
  OpensteerError,
  RunnerIdSchema,
  type AuthSessionId,
  type DeviceId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import {
  lendsOnlyItsBrowser,
  deviceAccess,
  type DeviceSessionBindingProof,
  type RunnerLeaveRequest,
  type MachineAccessPolicy,
  type DevicePolicyCapability,
  type RunnerModuleName,
  type RunnerDescriptor,
} from "@opensteer/protocol";
import {
  canonicalRunnerPublicKeyPem,
  verifyDeviceLeaveSignature,
  verifyDeviceSessionBindingSignature,
} from "@opensteer/runner-auth";
import { type Kysely, type RawBuilder, sql } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { personalDeploymentOwner } from "./machine-store.js";
import { machineOwnershipIn } from "./machine-ownership.js";
import { revokeRunner } from "./runner-store.js";
import { jsonValue, type ChannelLinks } from "./store-primitives.js";

export async function bindDeviceSession(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly machineId: RunnerId;
    readonly sessionId: AuthSessionId;
    readonly userId: UserId;
    readonly proof: DeviceSessionBindingProof;
  },
): Promise<void> {
  await commitPersonalMutation(database, async (transaction) => {
    const runner = await transaction
      .selectFrom("runners")
      .select(["publicKeyPem", "revokedAt"])
      .where("id", "=", input.machineId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    const deviceId = await getSelfDeviceId(transaction, input.machineId);
    const session = await transaction
      .selectFrom("authSessions")
      .select(["deviceId", "expiresAt", "absoluteExpiresAt", "userId"])
      .where("id", "=", input.sessionId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    const ownership = await machineOwnershipIn(transaction, input.machineId);
    const deployment = await transaction
      .selectFrom("deployments")
      .select("id")
      .where("singletonKey", "=", "primary")
      .executeTakeFirstOrThrow();
    if (
      !deviceId ||
      !runner ||
      runner.revokedAt ||
      !session ||
      session.userId !== input.userId ||
      session.expiresAt.getTime() <= Date.now() ||
      session.absoluteExpiresAt.getTime() <= Date.now() ||
      ownership?.effectiveOwner !== input.userId ||
      (session.deviceId !== null && session.deviceId !== deviceId) ||
      !verifyDeviceSessionBindingSignature(runner.publicKeyPem, {
        deploymentId: deployment.id,
        runnerId: input.machineId,
        sessionId: input.sessionId,
        ...input.proof,
      })
    ) {
      throw new OpensteerError({ code: "forbidden", message: "Device session binding refused" });
    }
    await transaction
      .updateTable("authSessions")
      .set({ deviceId })
      .where("id", "=", input.sessionId)
      .execute();
    // The owner signed in on this device and it proved its own key: after a restore, that is
    // what lets its Runner in again.
    await transaction
      .updateTable("runners")
      .set({ signInRequiredAt: null })
      .where("id", "=", input.machineId)
      .where("signInRequiredAt", "is not", null)
      .execute();
  });
}

/**
 * The device signing this session out removes: the device it is bound to, unless that is the main
 * computer or the Home's own browser (whose sign-out ends only the session). Null when it removes
 * none, or for a session that is not this person's.
 */
export async function deviceSignedOutWith(
  database: Kysely<DatabaseSchema>,
  sessionId: AuthSessionId,
  userId: UserId,
): Promise<{ readonly deviceId: DeviceId; readonly runnerId: RunnerId } | null> {
  const session = await database
    .selectFrom("authSessions")
    .select("deviceId")
    .where("id", "=", sessionId)
    .where("userId", "=", userId)
    .executeTakeFirst();
  if (!session?.deviceId) return null;
  const selfRunnerId = await getDeviceSelfRunnerId(database, session.deviceId);
  const runner = selfRunnerId
    ? await database
        .selectFrom("runners")
        .select(["id", "kind", "ownerKind", "allowedModules"])
        .where("id", "=", selfRunnerId)
        .executeTakeFirst()
    : undefined;
  if (
    !runner ||
    (runner.kind === "main" && runner.ownerKind === "deployment") ||
    lendsOnlyItsBrowser(runner.allowedModules)
  )
    return null;
  return { deviceId: session.deviceId, runnerId: runner.id };
}

export async function revokeDeviceSession(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  input: {
    readonly sessionId: AuthSessionId;
    readonly userId: UserId;
  },
) {
  return commitPersonalMutation(database, async (transaction) => {
    const removes = await deviceSignedOutWith(transaction, input.sessionId, input.userId);
    if (removes) {
      const removed = await revokeRunner(transaction, links, removes.runnerId, input.userId);
      return { runnerId: removes.runnerId, removed, endedSessionIds: removed.endedSessionIds };
    }
    await transaction
      .deleteFrom("authSessions")
      .where("id", "=", input.sessionId)
      .where("userId", "=", input.userId)
      .execute();
    return { runnerId: null, removed: null, endedSessionIds: [input.sessionId] };
  });
}

const leaveRefused = () =>
  new OpensteerError({ code: "forbidden", message: "Device leave refused" });

/**
 * Checks a device's own sign-out (`POST /v1/runner/leave`) without changing anything: it is for
 * this Home and signed with the key of the device it names, or of a device still being set up.
 * Throws `forbidden` otherwise. `leaveDevice` checks it again where it writes; the route checks it
 * first so that a request with no valid proof never stops a move (`SealedHome.beforeNarrowing`).
 */
export async function verifyDeviceLeave(
  database: Kysely<DatabaseSchema>,
  input: RunnerLeaveRequest,
) {
  const runnerId = RunnerIdSchema.parse(input.runnerId);
  const deployment = await database
    .selectFrom("deployments")
    .select("id")
    .where("singletonKey", "=", "primary")
    .executeTakeFirstOrThrow();
  if (deployment.id !== input.deploymentId) throw leaveRefused();
  const prepared = input.preparedIdentity;
  if (
    prepared &&
    (prepared.runnerId !== runnerId || !verifyDeviceLeaveSignature(prepared.publicKeyPem, input))
  )
    throw leaveRefused();
  const runner = await database
    .selectFrom("runners")
    .select(["publicKeyPem", "ownerUserId", "revokedAt", "allowedModules"])
    .where("id", "=", runnerId)
    .executeTakeFirst();
  if (runner) {
    if (!verifyDeviceLeaveSignature(runner.publicKeyPem, input)) throw leaveRefused();
    // The browser beside the Home has nobody at it who could sign out there; it leaves only with the Home.
    if (lendsOnlyItsBrowser(runner.allowedModules)) throw leaveRefused();
    const owner = await machineOwnershipIn(database, runnerId);
    const ownerId =
      owner?.effectiveOwner ?? runner.ownerUserId ?? (await personalDeploymentOwner(database));
    if (!ownerId) throw leaveRefused();
    return { kind: "device", runnerId, ownerId, revokedAt: runner.revokedAt } as const;
  }
  const pending = await database
    .selectFrom("runnerEnrollments")
    .select(["id", "tokenHash", "preparedIdentity"])
    .where(sql<boolean>`prepared_identity ->> 'runnerId' = ${input.runnerId}`)
    .execute();
  const own = pending.filter(
    (row) =>
      row.preparedIdentity && verifyDeviceLeaveSignature(row.preparedIdentity.publicKeyPem, input),
  );
  if (!own.length && (pending.length > 0 || !prepared)) throw leaveRefused();
  return { kind: "setup", runnerId, enrollments: own } as const;
}

export async function leaveDevice(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  input: RunnerLeaveRequest,
) {
  return commitPersonalMutation(database, async (transaction) => {
    const leave = await verifyDeviceLeave(transaction, input);
    const { runnerId } = leave;
    if (input.preparedIdentity)
      await transaction
        .insertInto("deviceSetupRetirements")
        .values({
          runnerId,
          publicKeyPem: canonicalRunnerPublicKeyPem(input.preparedIdentity.publicKeyPem),
        })
        .onConflict((c) => c.columns(["runnerId", "publicKeyPem"]).doNothing())
        .execute();
    if (leave.kind === "device") {
      const removed = await revokeRunner(transaction, links, runnerId, leave.ownerId, {
        allowDeployment: true,
      });
      // The device's own sign-out (AD10): recorded as no person's act, so Activity can say the
      // device removed itself with its own key. The person removing a device is a door command.
      if (leave.revokedAt === null)
        await transaction
          .insertInto("securityAudit")
          .values({
            id: createId("securityAudit"),
            action: "device.left",
            actorUserId: null,
            actorSessionId: null,
            requestId: null,
            targetType: "device",
            targetId: runnerId,
            metadata: jsonValue({ by: "device-key" }),
          })
          .execute();
      return { runnerId: runnerId, removed };
    }
    for (const enrollment of leave.enrollments) {
      await sql`select pg_advisory_xact_lock(hashtextextended(${enrollment.tokenHash}, 0))`.execute(
        transaction,
      );
      await transaction
        .updateTable("runnerEnrollments")
        .set({ expiresAt: new Date(0) })
        .where("id", "=", enrollment.id)
        .where("consumedAt", "is", null)
        .execute();
    }
    return { runnerId: runnerId, removed: null };
  });
}

/**
 * Whether the Agents switch of an environment's computer is off, or agents may not use that
 * computer at all ("Let agents use this Mac" off), as SQL over an environment id:
 * that computer does not run tasks. A new task or delegation there is refused, and a Run queued
 * there is held, not failed, until it is on again. The Home's own computer always runs tasks.
 */
export function environmentAgentsOff(
  environmentId: RawBuilder<unknown> | string,
): RawBuilder<boolean> {
  return sql<boolean>`exists (
    select 1 from execution_environments switch_environment
    join device_drivers switch_driver on switch_driver.runner_id = switch_environment.runner_id
      and switch_driver.role = 'self' and switch_driver.detached_at is null
    join devices switch_device on switch_device.id = switch_driver.device_id
    where switch_environment.id = ${environmentId}
      and switch_device.kind <> 'home'
      and (switch_device.access_policy->>'agents' = 'false'
        or switch_device.access_policy->>'use' = 'false'))`;
}

/**
 * Whether a task was on the main computer when that changed and is still to be placed on the new
 * one (`following-work.ts`), as SQL over the unaliased `threads` row: nothing of it starts until
 * then. False without a row.
 */
export function taskFollowsMainComputer(): RawBuilder<boolean> {
  return sql<boolean>`coalesce(threads.follows_main_computer, false)`;
}

/** Said when a task would start on a computer whose Agents switch is off. */
export const agentsOffMessage =
  "Tasks are off on this computer. Ask the person to turn them on, or use another computer.";

export type DeviceAccessState = "enabled" | "disabled" | "unsupported";
/**
 * Each policy-backed capability of a device as its Runner advertises it and its policy allows it,
 * the master switch included (`deviceAccess`).
 */
export function deviceAccessStates(
  policy: MachineAccessPolicy,
  modules: readonly RunnerModuleName[],
  descriptors: RunnerDescriptor["modules"],
  home: boolean,
): Record<DevicePolicyCapability, DeviceAccessState> {
  const access = deviceAccess(policy);
  const state = (supported: boolean, enabled: boolean): DeviceAccessState =>
    !supported ? "unsupported" : enabled ? "enabled" : "disabled";
  const shell = modules.includes("shell") && descriptors.shell !== undefined;
  return {
    browser: state(
      modules.includes("browser") && descriptors.browser !== undefined,
      access.browser,
    ),
    apps: state(
      modules.includes("integrations") && descriptors.integrations !== undefined,
      access.apps,
    ),
    // The main computer's Files and Run commands are held only by agents with full access.
    files: home ? ("enabled" as const) : state(shell, access.files),
    commands: home ? ("enabled" as const) : state(shell, access.commands),
    // Tasks always run on the Home's own computer.
    agents: home
      ? ("enabled" as const)
      : state(modules.includes("agents") && descriptors.agents !== undefined, access.agents),
  };
}
