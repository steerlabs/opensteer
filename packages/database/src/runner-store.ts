import { revokeChannelConnectionsInTransaction } from "./channel-deliveries.js";
import { lockGrantHolders, endGrantResource } from "./grant-end.js";
import { deviceRules, policyView } from "./device-access-compiler.js";
import { outsideName } from "@opensteer/shared/outsideName";

import {
  cancelRemovedDeviceRequestsInTransaction,
  lockDeviceRemovalInTransaction,
  clearRemovedDeviceStopsInTransaction,
  revokeDeviceBrowserSiteGrantsInTransaction,
  revokeDeviceBrowserSourcesInTransaction,
} from "./device-removal-store.js";
import {
  DeviceFactsSchema,
  DeviceIdSchema,
  deviceFactsChanged,
  emptyDeviceFacts,
  isLoopbackHostname,
  mergeDeviceFacts,
  type DeviceFacts,
  type DeviceId,
  type DeviceDriverIdentity,
  mainComputerDefaultName,
} from "@opensteer/core";
import { getRunnerHomeDeviceId, upsertSelfDeviceInTransaction } from "./device-inventory-store.js";
import { isDeepStrictEqual } from "node:util";
import { canonicalRunnerPublicKeyPem } from "@opensteer/runner-auth";
import {
  commitPersonalMutation,
  markOwnWorkChanged,
  wakeExecutionCommands,
} from "./personal-mutation.js";
import { HomeWorkWaiting } from "./main-computer-store.js";
import { assertHomeTakesChanges } from "./resource-access.js";

import { lockBrowserProfile } from "./browser-profile-storage-store.js";
import {
  archiveRunnerBrowserProfiles,
  finishRunnerBrowserProfileRemoval,
  lockRunnerBrowserProfileRemoval,
} from "./browser-runner-removal-store.js";
import {
  administrationCommand,
  lockAdministrationCommand,
  type AdministrationCommandIdentity,
} from "./administration-command.js";
import { loseConnectionCdpAttempts } from "./connection-disconnect.js";
import type { DeviceThingId } from "@opensteer/core";
import {
  type AuthSessionId,
  type BrowserProfileId,
  type BrowserSourceId,
  type EnvironmentId,
  type RequestId,
  type RunId,
  type RunnerId,
  type TriggerOccurrenceId,
  type UserId,
  createId,
  nonTerminalRunStatuses,
  OpensteerError,
  raisedBeforeEffect,
  runnerRunsItsDeployment,
  sameStringSet,
} from "@opensteer/core";
import {
  type BrowserSessionId,
  type MachineAccessPolicy,
  type RunnerDescriptor,
  type RunnerDevice,
  type RunnerDeviceProfile,
  type RunnerModuleName,
  type RunnerModules,
  advertisedRunnerModules,
  isAndroidScreenDescriptor,
  heardDescriptor,
  homeBrowserEnrollmentPrefix,
  homeBrowserGrant,
  lendsOnlyItsBrowser,
  machineAccessPolicyDefault,
  newDeviceAccessPolicy,
  runnerDescriptorProfileRefusal,
  runnerEnvironmentIds,
} from "@opensteer/protocol";
import { type Kysely, type Transaction, sql } from "kysely";
import { TransactionScopeChanged } from "./connection.js";
import { removeDeviceRules } from "./device-access-compiler.js";
import { databaseOperationOptions } from "./operation-budget.js";
import { finalizeRunTransaction } from "./run-finalization.js";
import { lockRunProjectionRows } from "./run-projection-locks.js";
import { type DatabaseSchema, type RunnerEnrollmentScreenSetup } from "./schema.js";
import { type ChannelLinks, jsonValue } from "./store-primitives.js";
import { attachRedeemedAndroidScreenInTransaction } from "./device-driver-store.js";
import { directDriverSlot } from "./device-driver-routing.js";
export const configuredBootstrapEnrollmentLifetimeMs = 24 * 60 * 60 * 1_000;
export interface RunnerAuthenticationRecord {
  readonly deviceProfile: RunnerDeviceProfile | null;
  /** The enrollment's immutable grant. An advertisement must be a subset. */
  readonly allowedModules: readonly RunnerModuleName[];
  readonly connectionGeneration: number;
  readonly environmentIds: readonly EnvironmentId[];
  readonly publicKeyFingerprint: string;
  readonly publicKeyPem: string;
  readonly revokedAt: Date | null;
  readonly runnerId: RunnerId;
  readonly runnerKind: "main" | "local" | "managed";
}
export interface RunnerConnectionRecord extends RunnerAuthenticationRecord {
  /** A temporary computer, removed once its Runner has been gone past a grace. */
  readonly ephemeral: boolean;
  readonly enrolledAt: Date;
  readonly lastSeenAt: Date;
  /**
   * The Personal route generation this connection was admitted under, or null
   * where the Personal rules do not apply. The admission commits before the
   * connection is live, so the caller carries this forward and refuses to
   * register once the route has moved underneath it.
   */
  readonly personalRemoteAccessGeneration: number | null;
}
export interface RunnerInventoryRecord {
  readonly deviceProfile: RunnerDeviceProfile | null;
  readonly updateRequired: "agent-phone-outdated" | "runner-outdated" | null;
  /** Set by a restore: refused until its owner signs in on it again (`bindDeviceSession`). */
  readonly signInRequiredAt: Date | null;
  readonly accessPolicy: MachineAccessPolicy;
  /** What the person chose for it, which the policy alone no longer says. */
  readonly accessRules: ReturnType<typeof deviceRules>;
  readonly accessPolicyRevision: number;
  readonly facts?: DeviceFacts;
  readonly factsReportedAt?: Date | null;
  readonly asleepSince?: Date | null;
  readonly allowedModules: readonly RunnerModuleName[];
  readonly capabilities: readonly string[];
  readonly connectionGeneration: number;
  readonly device: RunnerDevice | null;
  readonly enrolledAt: Date;
  readonly enrollmentId: string;
  readonly environmentIds: readonly EnvironmentId[];
  /** A temporary computer: it exists only while it is connected. */
  readonly ephemeral: boolean;
  readonly id: RunnerId;
  readonly kind: "main" | "local" | "managed";
  readonly lastSeenAt: Date | null;
  readonly moduleDescriptors: RunnerModules;
  readonly name: string;
  readonly ownerKind: "deployment" | "user";
  /** The owning person's display name; null for a Deployment-owned Runner. */
  readonly ownerName: string | null;
  readonly ownerUserId: UserId | null;
  readonly publicKeyFingerprint: string;
  readonly revokedAt: Date | null;
}
export interface RunnerEnrollmentIssuanceRecord {
  readonly deviceProfile: RunnerDeviceProfile | null;
  readonly screenSetup: RunnerEnrollmentScreenSetup | null;
  readonly allowedModules: readonly RunnerModuleName[];
  readonly expiresAt: Date;
  readonly id: string;
  /** The main computer whose place it takes: it must enroll under this id, with a key of its own. */
  readonly replacesRunnerId?: RunnerId;
  readonly runnerKind: "main" | "local" | "managed";
  readonly tokenHash: string;
}
export interface PendingRunnerEnrollmentRecord {
  readonly deviceProfile: RunnerDeviceProfile | null;
  readonly allowedModules: readonly RunnerModuleName[];
  readonly expiresAt: Date;
  readonly id: string;
  readonly name: string;
  readonly ownerKind: "deployment" | "user";
  readonly runnerKind: "main" | "local" | "managed";
}

/**
 * Refuses an advertisement that reaches outside the enrollment's grant. The
 * grant is the durable statement of what this computer was invited to do, so
 * widening it can only happen by issuing a new enrollment.
 */
function assertModulesWithinGrant(
  descriptor: RunnerDescriptor,
  allowedModules: readonly RunnerModuleName[],
): void {
  const granted = new Set(allowedModules);
  const advertised = advertisedRunnerModules(descriptor.modules);
  const refused = advertised.filter((module) => !granted.has(module));
  if (refused.length > 0) {
    throw new OpensteerError({
      code: "forbidden",
      message: `Runner enrollment does not allow the ${refused.sort().join(", ")} module`,
    });
  }
}
/**
 * The Deployment's main computer, signed in or waiting to sign in again. Enrollment reads
 * this under `lockMainRunnerEnrollment`, without a lock on its row.
 */
function presentMainRunner(database: Kysely<DatabaseSchema>) {
  return database
    .selectFrom("runners")
    .select("id")
    .where("ownerKind", "=", "deployment")
    .where("ownerUserId", "is", null)
    .where("kind", "=", "main")
    .where("revokedAt", "is", null);
}

/** Where the Deployment's main computer runs its work; undefined until there is one. */
export async function mainRunnerEnvironment(
  database: Kysely<DatabaseSchema>,
): Promise<EnvironmentId | undefined> {
  const row = await database
    .selectFrom("executionEnvironments")
    .innerJoin("runners", "runners.id", "executionEnvironments.runnerId")
    .select("executionEnvironments.id")
    .where("runners.ownerKind", "=", "deployment")
    .where("runners.ownerUserId", "is", null)
    .where("runners.kind", "=", "main")
    .where("runners.revokedAt", "is", null)
    .executeTakeFirst();
  return row?.id;
}
async function lockMainRunnerEnrollment(transaction: Transaction<DatabaseSchema>): Promise<void> {
  const lockKey = "deployment-main-runner-enrollment";
  await sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(
    transaction,
    databaseOperationOptions(),
  );
}
/** The enrollments an Account confirmed for a Cloud Computer's own computer are kept under. */
export const managedWorkspaceEnrollmentPrefix = "managed-workspace-";

async function bindRunnerEnvironments(
  transaction: Transaction<DatabaseSchema>,
  descriptor: RunnerDescriptor,
): Promise<void> {
  // A computer and its place have one name, also when it enrolls again after its person named it.
  const { name } = await transaction
    .selectFrom("runners")
    .select("name")
    .where("id", "=", descriptor.runnerId)
    .executeTakeFirstOrThrow(databaseOperationOptions());
  const assigned = await transaction
    .selectFrom("executionEnvironments")
    .select("id")
    .where("runnerId", "=", descriptor.runnerId)
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute(databaseOperationOptions());
  const assignedIds = assigned.map((environment) => environment.id);
  const environmentIds = runnerEnvironmentIds(descriptor);
  if (assignedIds.length > 0 && !sameStringSet(assignedIds, environmentIds)) {
    throw new OpensteerError({
      code: "forbidden",
      message: "Runner execution environment binding is immutable",
    });
  }
  for (const environmentId of environmentIds) {
    const existing = await transaction
      .selectFrom("executionEnvironments")
      .select(["kind", "runnerId"])
      .where("id", "=", environmentId)
      .forNoKeyUpdate()
      .executeTakeFirst(databaseOperationOptions());
    if (existing?.runnerId && existing.runnerId !== descriptor.runnerId) {
      throw new OpensteerError({
        code: "conflict",
        message: "Execution environment is assigned to another Runner",
      });
    }
    if (existing && existing.kind !== descriptor.runnerKind) {
      throw new OpensteerError({
        code: "conflict",
        message: "Execution environment kind is immutable",
      });
    }
    if (existing) {
      await transaction
        .updateTable("executionEnvironments")
        .set({
          capabilities: jsonValue(descriptor.capabilities),
          name,
          runnerId: descriptor.runnerId,
        })
        .where("id", "=", environmentId)
        .executeTakeFirstOrThrow(databaseOperationOptions());
    } else {
      await transaction
        .insertInto("executionEnvironments")
        .values({
          capabilities: jsonValue(descriptor.capabilities),
          id: environmentId,
          kind: descriptor.runnerKind,
          name,
          runnerId: descriptor.runnerId,
        })
        .executeTakeFirstOrThrow(databaseOperationOptions());
    }
  }
}
async function activateRunnerConnection(
  transaction: Transaction<DatabaseSchema>,
  said: RunnerDescriptor,
): Promise<RunnerConnectionRecord> {
  let descriptor = said;
  const existing = await transaction
    .selectFrom("runners")
    .select([
      "deviceProfile",
      "device",
      "allowedModules",
      "id",
      "kind",
      "name",
      "ownerKind",
      "publicKeyFingerprint",
      "publicKeyPem",
      "revokedAt",
      "signInRequiredAt",
      "capabilities",
    ])
    .where("id", "=", descriptor.runnerId)
    .forNoKeyUpdate()
    .executeTakeFirst(databaseOperationOptions());
  if (existing && !existing.revokedAt && existing.signInRequiredAt) {
    // Opensteer was restored from a backup, which cannot know whether this device was removed
    // after it: its owner signs in again on it and binds that session to it first.
    throw new OpensteerError({
      code: "forbidden",
      message: runnerSignInRequiredMessage,
      reason: runnerSignInRequiredReason,
    });
  }
  if (existing?.revokedAt) {
    // Said apart from the refusal below, and reached when a revocation lands
    // between the read that classified this connection and this transaction.
    // Everything else stays one undifferentiated "failed", which is all an
    // unauthenticated caller is owed.
    throw new OpensteerError({
      code: "forbidden",
      message: "Runner is revoked",
      reason: runnerIdentityRevokedReason,
    });
  }
  if (!existing || existing.kind !== descriptor.runnerKind) {
    throw new OpensteerError({
      code: "forbidden",
      message: "Runner authentication failed",
    });
  }
  // The grant is checked on every reconnect, not only at enrollment: a Runner
  // that could add a module later would widen its own authority for free.
  const profileRefusal = runnerDescriptorProfileRefusal(existing.deviceProfile, descriptor);
  if (profileRefusal)
    throw new OpensteerError({
      code: "forbidden",
      ...profileRefusal,
    });
  assertModulesWithinGrant(descriptor, existing.allowedModules);
  descriptor = heardDescriptor(descriptor, existing.allowedModules);
  // Membership is rechecked here rather than only where the row was written:
  // this is the one place every arrival passes through, redemption and
  // reauthentication alike, and both of the Personal rules are about arrival.
  const personalRemoteAccessGeneration = await assertPersonalRunnerAdmission(transaction, {
    allowedModules: existing.allowedModules,
    ownerKind: existing.ownerKind,
    runnerKind: existing.kind,
    stage: "admission",
  });
  const environments = await transaction
    .selectFrom("executionEnvironments")
    .select("id")
    .where("runnerId", "=", descriptor.runnerId)
    .orderBy("id", "asc")
    .execute(databaseOperationOptions());
  const bound = environments.map((environment) => environment.id);
  const advertised = runnerEnvironmentIds(descriptor);
  if (!runnerAdvertisesItsEnvironmentBinding(bound, advertised)) {
    throw new OpensteerError({
      code: "forbidden",
      message: "Runner execution environment binding is immutable",
    });
  }
  const environmentIds = bound.length === 0 ? advertised : bound;
  const seenAt = new Date();
  const row = await transaction
    .updateTable("runners")
    .set({
      capabilities: jsonValue(descriptor.capabilities),
      connectionGeneration: sql`connection_generation + 1`,
      device:
        existing.device?.app === "opensteer"
          ? jsonValue(existing.device)
          : descriptor.device
            ? jsonValue(descriptor.device)
            : null,
      machineBootId: descriptor.machineBootId ?? null,
      lastSeenAt: seenAt,
      moduleDescriptors: jsonValue(descriptor.modules),
      updateRequired: null,
      ...(descriptor.modules.integrations?.platform === "android"
        ? {
            name: outsideName(descriptor.name, 120) || "Computer",
          }
        : {}),
      updatedAt: seenAt,
    })
    .where("id", "=", descriptor.runnerId)
    .where("revokedAt", "is", null)
    .returning([
      "deviceProfile",
      "allowedModules",
      "connectionGeneration",
      "enrolledAt",
      "ephemeral",
      "id as runnerId",
      "kind as runnerKind",
      "lastSeenAt",
      "publicKeyFingerprint",
      "publicKeyPem",
      "revokedAt",
    ])
    .executeTakeFirstOrThrow(databaseOperationOptions());
  await upsertSelfDeviceInTransaction(
    transaction,
    descriptor.runnerId,
    newDeviceAccessPolicy,
    descriptor.deviceFacts
      ? {
          ...descriptor.deviceFacts,
          runtimeVersion: descriptor.deviceFacts.runtimeVersion ?? descriptor.runtimeVersion,
        }
      : undefined,
  );
  // Capabilities are durable facts derived views read (a task's return hint); connecting is not.
  const before = new Set<string>(existing.capabilities as readonly string[]);
  if (
    before.size !== new Set(descriptor.capabilities).size ||
    descriptor.capabilities.some((capability) => !before.has(capability))
  )
    await commitPersonalMutation(transaction, async (_tx, mutation) => {
      mutation.bumpResource("machine");
    });
  // The first advertisement is the binding, and there is never a second one.
  // A computer can reach here having enrolled reach-only and come back running
  // agents: the grant already allowed it — `assertModulesWithinGrant` above
  // refuses an agents module the enrollment never granted — and until now it
  // simply had no environment to name.
  if (bound.length === 0 && advertised.length > 0) {
    await bindRunnerEnvironments(transaction, descriptor);
    // A new place tasks can run.
    await commitPersonalMutation(transaction, async (_tx, mutation) => {
      mutation.bumpResource("environment");
    });
  }

  const connectionGeneration = Number(row.connectionGeneration);
  if (!Number.isSafeInteger(connectionGeneration) || connectionGeneration < 1) {
    throw new OpensteerError({
      code: "internal",
      message: "Stored Runner connection generation is invalid",
    });
  }
  if (!row.lastSeenAt) {
    throw new OpensteerError({
      code: "internal",
      message: "Stored Runner last-seen is missing",
    });
  }
  return {
    ...row,
    connectionGeneration,
    environmentIds,
    lastSeenAt: row.lastSeenAt,
    personalRemoteAccessGeneration,
  };
}
function runnerAuthenticationRecord(row: {
  readonly deviceProfile: RunnerDeviceProfile | null;
  readonly allowedModules: readonly RunnerModuleName[];
  readonly connectionGeneration: string;
  readonly environmentIds: readonly EnvironmentId[];
  readonly publicKeyFingerprint: string;
  readonly publicKeyPem: string;
  readonly revokedAt: Date | null;
  readonly runnerId: RunnerId;
  readonly runnerKind: "main" | "local" | "managed";
}): RunnerAuthenticationRecord {
  const connectionGeneration = safeRunnerConnectionGeneration(row.connectionGeneration);
  return {
    ...row,
    connectionGeneration,
  };
}
function safeRunnerConnectionGeneration(value: string): number {
  const connectionGeneration = Number(value);
  if (!Number.isSafeInteger(connectionGeneration) || connectionGeneration < 0) {
    throw new OpensteerError({
      code: "internal",
      message: "Stored Runner connection generation is invalid",
    });
  }
  return connectionGeneration;
}

/** Tasks with a stop this computer still has to prove. Once it is removed, nobody can. */
async function tasksUnprovenOn(transaction: Transaction<DatabaseSchema>, runnerId: RunnerId) {
  const rows = await transaction
    .selectFrom("threads")
    .innerJoin("executionEnvironments", "executionEnvironments.id", "threads.environmentId")
    .select("threads.id")
    .where("executionEnvironments.runnerId", "=", runnerId)
    .where("threads.unconfirmedStopRunId", "is not", null)
    .execute(databaseOperationOptions());
  return rows.map(({ id }) => id);
}

/**
 * Fails the work that was waiting for a computer that no longer exists.
 *
 * A queued Run is waiting for dispatch, including a retry after a claim. Nothing
 * will fail it on its own: the coordinator skips an unavailable machine before claiming,
 * and disconnect recovery only knows about Runs that were already active. A
 * delegation explicitly targeted at this computer would otherwise stay pending
 * forever, with its parent agent waiting on a result that cannot come. The
 * terminal failure is what the pending-delegation outbox drains, so naming the
 * revocation here is what the parent eventually reads.
 */
/**
 * Ends every Run a revoked computer would have run or is running. A Run in
 * progress ends here too, whether or not the computer is connected: it may
 * never connect again, and its lease would otherwise be all that ended it.
 */
async function failRunsForRevokedRunner(
  transaction: Transaction<DatabaseSchema>,
  runnerId: RunnerId,
  links: ChannelLinks,
  extraCommandIds: readonly DatabaseSchema["commands"]["id"][] = [],
): Promise<void> {
  const affected = await transaction
    .selectFrom("runs")
    .innerJoin("executionEnvironments", "executionEnvironments.id", "runs.environmentId")
    .innerJoin("threads", "threads.id", "runs.threadId")
    .select(["runs.id", "runs.status", "runs.threadId"])
    .where("executionEnvironments.runnerId", "=", runnerId)
    .where("runs.status", "in", nonTerminalRunStatuses)
    .orderBy("runs.id", "asc")
    .forNoKeyUpdate("runs")
    .execute(databaseOperationOptions());
  const unproven = await tasksUnprovenOn(transaction, runnerId);
  for (const id of unproven) markOwnWorkChanged(transaction, id);
  const threadIds = [...new Set([...affected.map(({ threadId }) => threadId), ...unproven])];
  if (threadIds.length) {
    await transaction
      .selectFrom("threads")
      .select("id")
      .where("id", "in", threadIds)
      .orderBy("id", "asc")
      .forNoKeyUpdate()
      .execute(databaseOperationOptions());
  }
  await lockRunProjectionRows(transaction, {
    ...(extraCommandIds.length > 0 ? { commandIds: extraCommandIds } : {}),
    removedRunnerId: runnerId,
    runIds: affected.map(({ id }) => id),
    threadIds,
  });
  if (affected.length) await lockRunnerBrowserProfileRemoval(transaction, runnerId);
  for (const run of affected) {
    await finalizeRunTransaction(transaction, {
      completedAt: new Date(),
      failure: {
        code: "runner_revoked",
        message:
          run.status === "queued"
            ? "The computer this work was waiting for was removed from this deployment"
            : "The computer running this work was removed from this deployment",
        retryable: false,
        status: "failed",
      },
      links,
      queuedInputCancellation: "authority-cohort",
      requestCancellationReason: "process-lost",
      runId: run.id,
      source: "host",
      status: "failed",
    });
  }
}

/**
 * The authoritative place the non-revocable computer prohibition lives. The
 * Machines page reports the Personal main computer and the Home's own browser
 * as non-revocable rows, but the rule has to hold against the command path too:
 * a caller with a bearer token or `opensteer_command` reaches `machine.revoke`
 * without ever rendering that page.
 */
async function requireRunnerIsRevocable(
  transaction: Transaction<DatabaseSchema>,
  runnerId: RunnerId,
  options: { readonly allowDeploymentBrowserRetirement?: boolean } = {},
): Promise<void> {
  const [runner, deployment] = await Promise.all([
    transaction
      .selectFrom("runners")
      .select(["kind", "ownerKind", "allowedModules"])
      .where("id", "=", runnerId)
      .executeTakeFirst(databaseOperationOptions()),
    transaction
      .selectFrom("deployments")
      .select("deploymentShape")
      .where("singletonKey", "=", "primary")
      .executeTakeFirst(databaseOperationOptions()),
  ]);
  // A Runner that is not there is reported by the revocation itself.
  if (!runner) return;
  if (
    runnerRunsItsDeployment({
      deploymentIsPersonal: deployment ? deployment.deploymentShape.kind === "personal" : false,
      ownerKind: runner.ownerKind,
      runnerKind: runner.kind,
    }) ||
    (!options.allowDeploymentBrowserRetirement && lendsOnlyItsBrowser(runner.allowedModules))
  ) {
    // Nothing is written or sent before this: an approved command it refuses failed for certain.
    throw raisedBeforeEffect(
      new OpensteerError({
        code: "forbidden",
        message: "Your agents run on this computer, so it can’t be removed.",
      }),
    );
  }
}

/** Phones lend browsers and apps, without shell or agent execution authority. */
export const phoneRunnerGrant: readonly RunnerModuleName[] = ["browser", "integrations"];

/**
 * Whether what a connecting computer says about its execution environment is
 * compatible with the one it is bound to.
 *
 * A computer's binding is set once and never changes — that is the invariant
 * `bindRunnerEnvironments` has always enforced. What it *advertises* is a
 * separate fact and does move: the same identity restarts with a smaller module
 * set when its owner turns "Runs agents" off, and a computer that is not
 * running agents has no environment to name. So an empty advertisement is
 * always compatible (it keeps the binding, it does not clear it), a first
 * advertisement against no binding is the binding, an advertisement equal to
 * the binding is the ordinary case, and a different one is a different computer
 * wearing this one's credential.
 */
export function runnerAdvertisesItsEnvironmentBinding(
  bound: readonly EnvironmentId[],
  advertised: readonly EnvironmentId[],
): boolean {
  if (advertised.length === 0 || bound.length === 0) return true;
  return sameStringSet(bound, advertised);
}
/**
 * What a computer the person connects holds: it runs tasks (`agents`), lends its browser and
 * apps, and is reachable over SSH. The Home's own Runner and supervised services hold their own.
 */
export const personalComputerGrant: readonly RunnerModuleName[] = [
  "agents",
  "browser",
  "integrations",
  "messaging",
  "shell",
];
const supervisedServiceModules: readonly RunnerModuleName[] = ["integrations", "messaging"];

function isSupervisedServiceRunner(input: {
  readonly allowedModules: readonly RunnerModuleName[];
  readonly ownerKind: "deployment" | "user";
  readonly runnerKind: RunnerDescriptor["runnerKind"];
}): boolean {
  return (
    input.ownerKind === "deployment" &&
    input.runnerKind === "managed" &&
    sameStringSet(input.allowedModules, supervisedServiceModules)
  );
}

/** Said when a Personal Deployment is asked for a Runner that is neither a computer nor a phone. */
export const personalComputerGrantRefusal =
  "Only computers and phones can join a Personal Deployment.";

/** Said when a Personal Deployment has no route for another computer to arrive on. */
export const personalRemoteAccessRequiredRefusal =
  "Turn on remote access on this computer to connect other computers.";

/**
 * The discriminator on that refusal, so a caller branches on it rather than on
 * the sentence — which is a person's words and will be reworded.
 */
export const personalRemoteAccessRefusedReason = "personal-remote-access-off";

/**
 * The discriminator on a refusal that is terminal: this identity was retired,
 * and no amount of reconnecting brings it back.
 *
 * It is the one refusal a Runner must tell apart from the rest, because the
 * computer supervising it clears the slot on this and only this. Everything
 * else — a lease that ran out, a Deployment with no route right now, a proof
 * that did not verify — is a reason to try again.
 */
export const runnerIdentityRevokedReason = "runner-identity-revoked";
export const runnerSignInRequiredReason = "runner-sign-in-required";
export const runnerSignInRequiredMessage =
  "Opensteer was restored from a backup. Sign in to Opensteer on this device again to keep using it; a device nobody signs in on has to be added again.";

/**
 * The discriminator on a refusal of an enrollment token whose time ran out
 * before anything redeemed it. A computer that set itself up from one, such as
 * a phone paired over USB, can tell its person to mint a fresh token rather
 * than retry a token that will never work again.
 */
export const runnerEnrollmentExpiredReason = "runner-enrollment-expired";

async function assertPersonalRunnerAdmission(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly allowedModules: readonly RunnerModuleName[];
    readonly ownerKind: "deployment" | "user";
    readonly runnerKind: "main" | "local" | "managed";
    readonly stage: "admission" | "issuance";
    /** Asked for by the Home itself; no request of a person or an agent can say it. */
    readonly homeBrowser?: true;
  },
): Promise<number | null> {
  const deployment = await transaction
    .selectFrom("deployments")
    .select(["canonicalOrigin", "deploymentShape"])
    .where("singletonKey", "=", "primary")
    .executeTakeFirst(databaseOperationOptions());
  if (deployment?.deploymentShape.kind !== "personal")
    throw new OpensteerError({
      code: "forbidden",
      message: "Team Deployments do not run or enroll computers.",
    });
  if (
    runnerRunsItsDeployment({
      deploymentIsPersonal: true,
      ownerKind: input.ownerKind,
      runnerKind: input.runnerKind,
    })
  ) {
    return null;
  }
  if (isSupervisedServiceRunner(input)) return null;
  // The Home's own browser: issued only at the Home's word, and then admitted by its narrow grant.
  const homeBrowser =
    lendsOnlyItsBrowser(input.allowedModules) &&
    input.runnerKind === "local" &&
    (input.stage === "admission" || input.homeBrowser === true);
  if (input.homeBrowser && !homeBrowser)
    throw new OpensteerError({
      code: "forbidden",
      message: "A Home's own browser holds nothing but its browser",
    });
  // A computer the person connects runs tasks; phones lend browsers and apps and run none.
  if (
    !homeBrowser &&
    !sameStringSet(input.allowedModules, personalComputerGrant) &&
    !sameStringSet(input.allowedModules, phoneRunnerGrant)
  ) {
    throw new OpensteerError({
      code: "forbidden",
      message: personalComputerGrantRefusal,
    });
  }
  if (input.stage === "issuance") return null;
  // A networked Home's canonical origin is the route every other computer
  // arrives on, so there is no Remote access generation to fence against.
  if (!isLoopbackHostname(new URL(deployment.canonicalOrigin).hostname)) return null;
  const remoteAccess = await transaction
    .selectFrom("personalRemoteAccess")
    .select(["generation", "mode"])
    .where("singletonKey", "=", "personal")
    .executeTakeFirst(databaseOperationOptions());
  // A missing row is the same answer as `off`: there is no route, so nothing
  // can have arrived over one.
  if (remoteAccess?.mode === undefined || remoteAccess.mode === "off") {
    throw new OpensteerError({
      code: "forbidden",
      message: personalRemoteAccessRequiredRefusal,
      reason: personalRemoteAccessRefusedReason,
    });
  }
  return Number(remoteAccess.generation);
}

export async function runnerForAuthentication(
  database: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
): Promise<RunnerAuthenticationRecord | null> {
  const row = await database
    .selectFrom("runners")
    .select([
      "deviceProfile",
      "allowedModules",
      "connectionGeneration",
      "id as runnerId",
      "kind as runnerKind",
      "publicKeyFingerprint",
      "publicKeyPem",
      "revokedAt",
    ])
    .where("id", "=", runnerId)
    .executeTakeFirst(databaseOperationOptions());
  if (!row) return null;
  const environments = await database
    .selectFrom("executionEnvironments")
    .select("id")
    .where("runnerId", "=", runnerId)
    .orderBy("id", "asc")
    .execute(databaseOperationOptions());
  return runnerAuthenticationRecord({
    ...row,
    environmentIds: environments.map((environment) => environment.id),
  });
}

/**
 * Which person, if anyone, the Runner behind this work location belongs to.
 *
 * A Deployment-owned Runner answers null and stays administrator-managed. A
 * user-owned one names its person, which is what lets a route refuse an
 * administrator the destructive actions that reach into somebody's own
 * machine — signing their real CLI out of their own laptop, say.
 */
export async function environmentRunnerOwner(
  database: Kysely<DatabaseSchema>,
  environmentId: EnvironmentId,
): Promise<UserId | null> {
  const row = await database
    .selectFrom("executionEnvironments")
    .innerJoin("runners", "runners.id", "executionEnvironments.runnerId")
    .innerJoin("runnerEnrollments", "runnerEnrollments.runnerId", "runners.id")
    .select("runnerEnrollments.createdBy")
    .where("executionEnvironments.id", "=", environmentId)
    .executeTakeFirst(databaseOperationOptions());
  return row?.createdBy ?? null;
}

/**
 * What the Runner advertised when it last connected. Every connection writes
 * it again, and a Run's grant pins one Runner boot, so it outlives a dropped
 * connection and a Host restart where the live registry does not.
 */
export async function runnerCapabilities(
  database: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
): Promise<readonly string[] | null> {
  const row = await database
    .selectFrom("runners")
    .select("capabilities")
    .where("id", "=", runnerId)
    .executeTakeFirst(databaseOperationOptions());
  return row?.capabilities ?? null;
}
export async function bootstrapRunnerIsEnrolled(
  database: Kysely<DatabaseSchema>,
  createdBy: UserId,
): Promise<boolean> {
  const row = await database
    .selectFrom("runnerEnrollments")
    .innerJoin("runners", "runners.id", "runnerEnrollments.runnerId")
    .select("runnerEnrollments.id")
    .where("runnerEnrollments.createdBy", "=", createdBy)
    .where("runnerEnrollments.idempotencyKey", "=", "bootstrap-main")
    .where("runnerEnrollments.consumedAt", "is not", null)
    .where("runners.kind", "=", "main")
    .where("runners.ownerKind", "=", "deployment")
    .where("runners.ownerUserId", "is", null)
    .executeTakeFirst(databaseOperationOptions());
  return row !== undefined;
}

export async function deploymentMainRunnerState(
  database: Kysely<DatabaseSchema>,
): Promise<"absent" | "active" | "revoked"> {
  const active = await database
    .selectFrom("runners")
    .select("id")
    .where("kind", "=", "main")
    .where("ownerKind", "=", "deployment")
    .where("ownerUserId", "is", null)
    .where("revokedAt", "is", null)
    .executeTakeFirst(databaseOperationOptions());
  if (active) return "active";
  const revoked = await database
    .selectFrom("runners")
    .select("id")
    .where("kind", "=", "main")
    .where("ownerKind", "=", "deployment")
    .where("ownerUserId", "is", null)
    .where("revokedAt", "is not", null)
    .executeTakeFirst(databaseOperationOptions());
  return revoked ? "revoked" : "absent";
}

export async function listRunners(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly ids?: readonly RunnerId[];
    readonly after?: RunnerId;
    readonly includeDeployment: boolean;
    readonly includeOtherOwners?: boolean;
    readonly limit: number;
    readonly ownerId: UserId;
  },
): Promise<{
  readonly nextCursor: RunnerId | null;
  readonly runners: readonly RunnerInventoryRecord[];
}> {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100) {
    throw new OpensteerError({
      code: "bad_request",
      message: "Runner page limit is invalid",
    });
  }
  if (input.ids?.length === 0) return { nextCursor: null, runners: [] };
  let query = database
    .selectFrom("runners")
    .select([
      "deviceProfile",
      "allowedModules",
      "capabilities",
      "connectionGeneration",
      "device",
      "enrolledAt",
      "ephemeral",
      "id",
      "kind",
      "lastSeenAt",
      "moduleDescriptors",
      "updateRequired",
      "name",
      "ownerKind",
      "ownerUserId",
      "publicKeyFingerprint",
      "revokedAt",
      "signInRequiredAt",
    ])
    .where((expression) =>
      expression.or([
        expression.and([
          expression("ownerKind", "=", "user"),
          expression("ownerUserId", "=", input.ownerId),
        ]),
        ...(input.includeDeployment ? [expression("ownerKind", "=", "deployment")] : []),
        ...(input.includeOtherOwners ? [expression("ownerKind", "=", "user")] : []),
      ]),
    );
  if (input.ids) query = query.where("id", "in", input.ids);
  if (input.after) query = query.where("id", ">", input.after);
  const rows = await query
    .orderBy("id", "asc")
    .limit(input.limit + 1)
    .execute(databaseOperationOptions());
  const devices = rows.length
    ? await database
        .selectFrom("devices")
        .innerJoin("deviceDrivers", "deviceDrivers.deviceId", "devices.id")
        .select([
          "deviceDrivers.runnerId",
          "devices.accessPolicy",
          "devices.accessPolicyRevision",
          "devices.facts",
          "devices.factsReportedAt",
          "devices.asleepSince",
        ])
        .where("deviceDrivers.role", "=", "self")
        .where(
          "deviceDrivers.runnerId",
          "in",
          rows.map((row) => row.id),
        )
        .execute()
    : [];
  const page = rows.slice(0, input.limit).map((row) => {
    const device = devices.find((device) => device.runnerId === row.id);
    const policy = device?.accessPolicy ?? newDeviceAccessPolicy;
    return {
      ...row,
      accessPolicy: policyView(policy),
      accessRules: deviceRules(policy),
      accessPolicyRevision: device?.accessPolicyRevision ?? 1,
      facts: DeviceFactsSchema.safeParse(device?.facts).data ?? emptyDeviceFacts,
      factsReportedAt: device?.factsReportedAt ?? null,
      asleepSince: device?.asleepSince ?? null,
    };
  });
  const runnerIds = page.map((runner) => runner.id);
  const environments =
    runnerIds.length === 0
      ? []
      : await database
          .selectFrom("executionEnvironments")
          .select(["id", "runnerId"])
          .where("runnerId", "in", runnerIds)
          .orderBy("id", "asc")
          .execute(databaseOperationOptions());
  const environmentIdsByRunner = new Map<RunnerId, EnvironmentId[]>();
  for (const environment of environments) {
    if (!environment.runnerId) continue;
    const ids = environmentIdsByRunner.get(environment.runnerId) ?? [];
    ids.push(environment.id);
    environmentIdsByRunner.set(environment.runnerId, ids);
  }
  const enrollments =
    runnerIds.length === 0
      ? []
      : await database
          .selectFrom("runnerEnrollments")
          .select(["id", "runnerId"])
          .where("runnerId", "in", runnerIds)
          .execute(databaseOperationOptions());
  const enrollmentIdsByRunner = new Map(
    enrollments.flatMap(({ id, runnerId }) => (runnerId ? [[runnerId, id] as const] : [])),
  );
  const ownerIds = [
    ...new Set(page.flatMap(({ ownerUserId }) => (ownerUserId ? [ownerUserId] : []))),
  ];
  const owners =
    ownerIds.length === 0
      ? []
      : await database
          .selectFrom("users")
          .select(["displayName", "id"])
          .where("id", "in", ownerIds)
          .execute(databaseOperationOptions());
  const ownerNames = new Map(owners.map(({ displayName, id }) => [id, displayName]));
  return {
    nextCursor: rows.length > input.limit ? (page.at(-1)?.id ?? null) : null,
    runners: page.map((runner) => {
      const enrollmentId = enrollmentIdsByRunner.get(runner.id);
      if (!enrollmentId) throw new Error("Runner inventory is missing its enrollment record.");
      return {
        ...runner,
        connectionGeneration: safeRunnerConnectionGeneration(runner.connectionGeneration),
        enrollmentId,
        environmentIds: environmentIdsByRunner.get(runner.id) ?? [],
        ownerName: runner.ownerUserId ? (ownerNames.get(runner.ownerUserId) ?? null) : null,
      };
    }),
  };
}

/**
 * Signs out an Android screen helper while its phone's Runners, rows or driver slots are held.
 * `revokeRunner` locks a Runner's runs, trigger occurrences, browser sessions and homed browser
 * profiles, which rank before those. A helper offers only `integrations`, so it never has any;
 * that is checked here, without locking, rather than taking them out of order.
 */
export async function revokeScreenHelperInTransaction(
  transaction: Transaction<DatabaseSchema>,
  links: ChannelLinks,
  runnerId: RunnerId,
  ownerId: UserId,
  options: Parameters<typeof revokeRunner>[4] = {},
) {
  const { held } = await transaction
    .selectNoFrom(({ exists, or, selectFrom }) =>
      or([
        exists(selectFrom("executionEnvironments").select("id").where("runnerId", "=", runnerId)),
        exists(selectFrom("triggerOccurrences").select("id").where("runnerId", "=", runnerId)),
        exists(selectFrom("browserSessions").select("id").where("runnerId", "=", runnerId)),
        exists(selectFrom("browserProfiles").select("id").where("homeRunnerId", "=", runnerId)),
      ]).as("held"),
    )
    .executeTakeFirstOrThrow();
  if (held)
    throw new OpensteerError({
      code: "internal",
      message: "A phone's screen helper holds work it cannot have",
    });
  return revokeRunner(transaction, links, runnerId, ownerId, options);
}

/**
 * Retires a computer and everything it was trusted to do, in one transaction.
 *
 * The tombstone and the generation bump land together: a Runner that was only
 * tombstoned could still finish work on the socket it already holds, because
 * every fence check compares against the stored generation. Bumping it here
 * makes every frame still in flight stale, and the module cleanups below make
 * the state that outlives the socket — a browser session, a messaging
 * assignment, an unstarted delivery claim — stop naming this machine.
 *
 * A delivery whose attempt had already started stays `unknown`: the Host
 * cannot know whether the message reached the provider, and claiming it did
 * not would risk sending it twice.
 */
export async function revokeRunner(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  runnerId: RunnerId,
  ownerId: UserId,
  options: {
    readonly administration?: AdministrationCommandIdentity | undefined;
    readonly allowDeployment?: boolean;
    /** Set only when retiring the Home's own browser as the Home leaves a computer. */
    readonly allowDeploymentBrowserRetirement?: boolean;
    readonly allowOtherOwners?: boolean;
    /**
     * The Home removing a temporary computer gone past its grace. It names the connection
     * generation it saw last: a Runner that has arrived since is refused here, where it would be
     * revoked, as `temporary-computer-returned`, and nothing is removed.
     */
    readonly temporaryExpiry?: { readonly connectionGeneration: number };
    /** The Device being removed, which goes even while something else still drives it. */
    readonly removeDeviceId?: DeviceId;
  } = {},
): Promise<{
  readonly removedDeviceIds: readonly DeviceId[];
  /** Devices this Runner was the app of that stay, driven by something else. */
  readonly keptDeviceIds: readonly DeviceId[];
  readonly detachedDeviceBindings: readonly DeviceDriverIdentity[];
  readonly revokedRunnerIds: readonly RunnerId[];
  readonly endedSessionIds: readonly AuthSessionId[];
  readonly deletedBrowserProfiles: readonly {
    readonly id: BrowserProfileId;
    readonly ownerId: UserId;
  }[];
  readonly cancelledRequestIds: readonly RequestId[];
  readonly closedBrowserSessions: readonly BrowserSessionId[];
  readonly revokedBrowserSources: readonly {
    readonly id: BrowserSourceId;
    readonly ownerId: UserId;
  }[];

  readonly revokedComputerConnectionIds: readonly DeviceThingId[];
}> {
  const runs = (transaction: Transaction<DatabaseSchema>) =>
    transaction
      .selectFrom("runs")
      .innerJoin("executionEnvironments", "executionEnvironments.id", "runs.environmentId")
      .innerJoin("threads", "threads.id", "runs.threadId")
      .select(["runs.id"])
      .where("executionEnvironments.runnerId", "=", runnerId)
      .where("runs.status", "in", nonTerminalRunStatuses);
  const homes = (transaction: Transaction<DatabaseSchema>) =>
    transaction
      .selectFrom("browserProfiles")
      .select(["id", "ownerId"])
      .where("homeRunnerId", "=", runnerId);
  let profileIds: BrowserProfileId[] = [];
  const sessions = (transaction: Transaction<DatabaseSchema>) =>
    transaction
      .selectFrom("browserSessions")
      .select("id")
      .where((eb) =>
        eb.or([
          eb("runnerId", "=", runnerId),
          ...(profileIds.length
            ? [
                eb("profileId", "in", profileIds),
                eb(
                  "id",
                  "in",
                  transaction
                    .selectFrom("browserSessions")
                    .select("tabGroupId")
                    .where("profileId", "in", profileIds),
                ),
              ]
            : []),
        ]),
      );
  const tabGroups = (transaction: Transaction<DatabaseSchema>) =>
    sessions(transaction)
      .clearSelect()
      .select("tabGroupId")
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom("browserSessions as newer")
              .select("newer.id")
              .whereRef("newer.tabGroupId", "=", "browserSessions.tabGroupId")
              .where(
                sql<boolean>`(newer.created_at, newer.id) > (browser_sessions.created_at, browser_sessions.id)`,
              ),
          ),
        ),
      );
  let runIds = new Set<RunId>();
  let occurrenceIds = new Set<TriggerOccurrenceId>();
  let sessionIds = new Set<BrowserSessionId>();
  const activeTriggerOccurrences = (transaction: Transaction<DatabaseSchema>) =>
    transaction
      .selectFrom("triggerOccurrences")
      .select(["commandId", "id", "status", "connectionId", "terminalEvidenceAt"])
      .where("status", "in", ["pending", "running"])
      .where((expression) =>
        expression.or([
          expression("runnerId", "=", runnerId),
          expression(
            "environmentId",
            "in",
            transaction
              .selectFrom("executionEnvironments")
              .select("id")
              .where("runnerId", "=", runnerId),
          ),
        ]),
      );
  const recheck = async (transaction: Transaction<DatabaseSchema>) => {
    const currentRuns = await runs(transaction).execute(databaseOperationOptions());
    const currentOccurrences = await activeTriggerOccurrences(transaction).execute(
      databaseOperationOptions(),
    );
    const currentSessions = await sessions(transaction).execute(databaseOperationOptions());
    if (
      currentRuns.some(({ id }) => !runIds.has(id)) ||
      currentOccurrences.some(({ id }) => !occurrenceIds.has(id)) ||
      currentSessions.some(({ id }) => !sessionIds.has(id))
    ) {
      throw new TransactionScopeChanged();
    }
  };
  return commitPersonalMutation(database, async (personalTransaction, mutation) => {
    profileIds = (
      await homes(personalTransaction).orderBy("id").execute(databaseOperationOptions())
    ).map((row) => row.id);
    for (const id of profileIds) await lockBrowserProfile(personalTransaction, id);
    await lockGrantHolders(personalTransaction, ownerId, options.administration);
    const identity = await personalTransaction
      .selectFrom("runners")
      .select(["ownerKind", "ownerUserId", "publicKeyPem", "revokedAt"])
      .select(({ exists, selectFrom }) =>
        exists(
          selectFrom("personalSettings")
            .innerJoin("threads", "threads.id", "personalSettings.voiceThreadId")
            .innerJoin("executionEnvironments", "executionEnvironments.id", "threads.environmentId")
            .select("threads.id")
            .where("executionEnvironments.runnerId", "=", runnerId),
        ).as("hostsVoice"),
      )
      .where("id", "=", runnerId)
      .executeTakeFirst();
    if (
      identity?.revokedAt &&
      (identity.ownerUserId === ownerId ||
        (identity.ownerKind === "deployment" && options.allowDeployment) ||
        options.allowOtherOwners)
    ) {
      // An expiry owes nothing to a computer already removed, so nothing is finished again.
      if (options.temporaryExpiry)
        throw new OpensteerError({ code: "not_found", message: "Active Runner not found" });
      const slots = await personalTransaction
        .selectFrom("deviceDrivers")
        .innerJoin("devices", "devices.id", "deviceDrivers.deviceId")
        .select([
          "deviceDrivers.deviceId",
          "deviceDrivers.role",
          "deviceDrivers.runnerId",
          "deviceDrivers.generation",
          "deviceDrivers.detachedAt",
          "devices.removedAt",
        ])
        .where("deviceDrivers.runnerId", "=", runnerId)
        .execute();
      return {
        removedDeviceIds: slots.filter((slot) => slot.removedAt).map((slot) => slot.deviceId),
        keptDeviceIds: slots
          .filter((slot) => slot.role === "self" && !slot.removedAt)
          .map((slot) => slot.deviceId),
        detachedDeviceBindings: slots
          .filter((slot) => !slot.removedAt && slot.detachedAt !== null)
          .map((slot) => ({
            deviceId: slot.deviceId,
            role: slot.role,
            runnerId: slot.runnerId,
            generation: Number(slot.generation),
          })),
        revokedRunnerIds: [runnerId],
        endedSessionIds: [],
        deletedBrowserProfiles: [],
        cancelledRequestIds: [],
        closedBrowserSessions: [],
        revokedBrowserSources: [],

        revokedComputerConnectionIds: [],
      };
    }
    await (async (transaction) => {
      await lockAdministrationCommand(transaction, options.administration);
      runIds = new Set(
        (
          await runs(transaction)
            .orderBy("runs.id", "asc")
            .forNoKeyUpdate("runs")
            .execute(databaseOperationOptions())
        ).map(({ id }) => id),
      );
      occurrenceIds = new Set(
        (
          await activeTriggerOccurrences(transaction)
            .orderBy("id", "asc")
            .forNoKeyUpdate()
            .execute(databaseOperationOptions())
        ).map(({ id }) => id),
      );
      sessionIds = new Set(
        (
          await sessions(transaction)
            .orderBy("id", "asc")
            .forNoKeyUpdate()
            .execute(databaseOperationOptions())
        ).map(({ id }) => id),
      );
    })(personalTransaction);
    return (async (transaction) =>
      administrationCommand(transaction, options.administration, async () => {
        const revokedAt = new Date();
        await requireRunnerIsRevocable(transaction, runnerId, options);
        const deviceEffects = await lockDeviceRemovalInTransaction(transaction, {
          runnerId,
          ...(options.removeDeviceId ? { deviceId: options.removeDeviceId } : {}),
        });
        for (const deviceId of deviceEffects.removedDeviceIds)
          await endGrantResource(transaction, ownerId, { kind: "device", deviceId });
        // What the app held on a phone that stays goes with it, as on one removed.
        const appDeviceIds = [...deviceEffects.removedDeviceIds, ...deviceEffects.keptDeviceIds];
        const result = await transaction
          .updateTable("runners")
          .set({
            connectionGeneration: sql`connection_generation + 1`,
            revokedAt,
            updatedAt: revokedAt,
          })
          .where("id", "=", runnerId)
          .where((expression) =>
            expression.or([
              expression.and([
                expression("ownerKind", "=", "user"),
                expression("ownerUserId", "=", ownerId),
              ]),
              // Deployment-administered covers a managed Runner bound to a user:
              // the binding says whose work runs there, not who may retire it.
              ...(options.allowDeployment ? [expression("ownerKind", "=", "deployment")] : []),
              ...(options.allowOtherOwners ? [expression("ownerKind", "=", "user")] : []),
            ]),
          )
          .where("revokedAt", "is", null)
          .$if(options.temporaryExpiry !== undefined, (query) =>
            query.where(
              "connectionGeneration",
              "=",
              String(options.temporaryExpiry!.connectionGeneration),
            ),
          )
          .executeTakeFirst(databaseOperationOptions());
        if (result.numUpdatedRows !== 1n) {
          const returned = options.temporaryExpiry
            ? await transaction
                .selectFrom("runners")
                .select("connectionGeneration")
                .where("id", "=", runnerId)
                .where("revokedAt", "is", null)
                .executeTakeFirst(databaseOperationOptions())
            : undefined;
          if (returned)
            throw new OpensteerError({
              code: "conflict",
              reason: "temporary-computer-returned",
              message: "The temporary computer came back",
              details: { connectionGeneration: Number(returned.connectionGeneration) },
            });
          throw new OpensteerError({
            code: "not_found",
            message: "Active Runner not found",
          });
        }
        mutation.react({ type: "runnerRevoked", runnerId });
        if (
          (await homes(transaction).execute(databaseOperationOptions())).some(
            (row) => !profileIds.includes(row.id),
          )
        )
          throw new TransactionScopeChanged();
        await transaction
          .updateTable("browserSessions")
          .set((eb) => ({ tabRevision: eb("tabRevision", "+", 1) }))
          .where("id", "in", tabGroups(transaction))
          .execute(databaseOperationOptions());
        const deletedBrowserProfiles = await archiveRunnerBrowserProfiles(
          transaction,
          profileIds,
          revokedAt,
        );
        const revokedBrowserSources = await revokeDeviceBrowserSourcesInTransaction(
          transaction,
          appDeviceIds,
          revokedAt,
        );
        if (deletedBrowserProfiles.length || revokedBrowserSources.length) {
          mutation.bumpResource("browser-profile");
        }

        await clearRemovedDeviceStopsInTransaction(transaction, deviceEffects.removedDeviceIds);
        await recheck(transaction);
        // Lock threads of affected runs (188) before triggers (189) and trigger_watch_activations (190),
        // which precede failRunsForRevokedRunner's provider_sessions (192) and commands (218).
        const affectedThreadIds = [
          ...new Set([
            ...(
              await runs(transaction).select("runs.threadId").execute(databaseOperationOptions())
            ).map(({ threadId }) => threadId),
            ...(await tasksUnprovenOn(transaction, runnerId)),
          ]),
        ];
        if (affectedThreadIds.length > 0) {
          await transaction
            .selectFrom("threads")
            .select("id")
            .where("id", "in", affectedThreadIds)
            .orderBy("id", "asc")
            .forNoKeyUpdate()
            .execute(databaseOperationOptions());
        }
        // Y6: Removing a computer pauses its active automations and stops active watches.
        const runnerTriggers = await transaction
          .selectFrom("triggers")
          .innerJoin("threads", "threads.id", "triggers.anchorThreadId")
          .innerJoin("executionEnvironments", "executionEnvironments.id", "threads.environmentId")
          .select("triggers.id")
          .where("executionEnvironments.runnerId", "=", runnerId)
          .where("triggers.status", "=", "active")
          .orderBy("triggers.id", "asc")
          .forNoKeyUpdate("triggers")
          .execute(databaseOperationOptions());
        if (runnerTriggers.length > 0) {
          await transaction
            .updateTable("triggers")
            .set({
              nextFireAt: null,
              pauseReason: "Paused because its computer was removed.",
              pausedAt: revokedAt,
              pausedBy: "system",
              pausedByConnectionId: null,
              pausedByThreadId: null,
              status: "paused",
              updatedAt: revokedAt,
            })
            .where(
              "id",
              "in",
              runnerTriggers.map(({ id }) => id),
            )
            .execute(databaseOperationOptions());
        }
        const activeWatches = await transaction
          .selectFrom("triggerWatchActivations")
          .select("id")
          .where((expression) =>
            expression.or([
              expression("runnerId", "=", runnerId),
              expression(
                "environmentId",
                "in",
                transaction
                  .selectFrom("executionEnvironments")
                  .select("id")
                  .where("runnerId", "=", runnerId),
              ),
            ]),
          )
          .where("desired", "=", "active")
          .orderBy("id", "asc")
          .forNoKeyUpdate()
          .execute(databaseOperationOptions());
        if (activeWatches.length > 0) {
          await transaction
            .updateTable("triggerWatchActivations")
            .set({
              desired: "stopped",
              leaseExpiresAt: null,
              observed: "stopped",
              updatedAt: revokedAt,
            })
            .where(
              "id",
              "in",
              activeWatches.map(({ id }) => id),
            )
            .execute(databaseOperationOptions());
        }
        const lockedOccurrences = await activeTriggerOccurrences(transaction)
          .orderBy("id", "asc")
          .execute(databaseOperationOptions());
        await failRunsForRevokedRunner(
          transaction,
          runnerId,
          links,
          lockedOccurrences.map(({ commandId }) => commandId),
        );
        const closed = await transaction
          .updateTable("browserSessions")
          .set({
            closedAt: revokedAt,
            // the session itself can never be reattached.
            state: "failed",
            updatedAt: revokedAt,
          })
          .where("runnerId", "=", runnerId)
          .where("state", "in", ["starting", "ready", "closing"])
          .returning("id")
          .execute(databaseOperationOptions());
        await loseConnectionCdpAttempts(transaction, runnerId);
        const closedBrowserSessions = closed.map((session) => session.id);
        if (closedBrowserSessions.length > 0) {
          await transaction
            .deleteFrom("browserSessionAttachments")
            .where("sessionId", "in", closedBrowserSessions)
            .execute(databaseOperationOptions());
        }
        const revokedComputerConnectionIds = await removeDeviceRules(
          transaction,
          deviceEffects.removedDeviceIds,
        );
        const channels = await transaction
          .selectFrom("channelConnections")
          .select(["id", "transportKind"])
          .where("runnerId", "=", runnerId)
          .orderBy("id")
          .forNoKeyUpdate()
          .execute();
        await revokeChannelConnectionsInTransaction(
          transaction,
          channels.filter((r) => r.transportKind === "computer").map((r) => r.id),
        );
        await transaction
          .updateTable("channelConnections")
          .set({
            runnerId: null,
            updatedAt: revokedAt,
          })
          .where("runnerId", "=", runnerId)
          .where("transportKind", "!=", "computer")
          .execute(databaseOperationOptions());
        // A bridge's reply this computer held but never started goes to whichever takes over.
        await transaction
          .selectFrom("bridgeDeliveries")
          .select("id")
          .where("claimOwner", "=", runnerId)
          .where("status", "=", "leased")
          .orderBy("id")
          .forNoKeyUpdate()
          .execute(databaseOperationOptions());
        await transaction
          .updateTable("bridgeDeliveries")
          .set({
            claimExpiresAt: null,
            claimOwner: null,
            claimTokenHash: null,
            nextAttemptAt: sql<Date>`statement_timestamp()`,
            status: "pending",
            updatedAt: revokedAt,
          })
          .where("claimOwner", "=", runnerId)
          .where("status", "=", "leased")
          .execute(databaseOperationOptions());
        const cancelledDeviceRequestIds = await cancelRemovedDeviceRequestsInTransaction(
          transaction,
          {
            deviceIds: deviceEffects.removedDeviceIds,
            runnerIds: [runnerId],
            keptDeviceIds: deviceEffects.keptDeviceIds,
            closedBrowserSessions,
            resolvedAt: revokedAt,
          },
        );
        await finishRunnerBrowserProfileRemoval(
          transaction,
          runnerId,
          deletedBrowserProfiles,
          revokedAt,
        );
        const revokedSiteGrantCount = await revokeDeviceBrowserSiteGrantsInTransaction(
          transaction,
          appDeviceIds,
          revokedAt,
        );
        if (revokedSiteGrantCount > 0) mutation.bumpResource("browser-profile");
        await transaction
          .updateTable("runnerEnrollments")
          .set({ expiresAt: new Date(0) })
          .where(
            sql<boolean>`prepared_identity ->> 'runnerId' = ${runnerId} and prepared_identity ->> 'publicKeyPem' = ${identity!.publicKeyPem}`,
          )
          .where("consumedAt", "is", null)
          .execute();
        if (lockedOccurrences.length > 0) {
          const lockedCommands = await transaction
            .selectFrom("commands")
            .select(["frameSentAt", "id"])
            .where(
              "id",
              "in",
              lockedOccurrences.map(({ commandId }) => commandId),
            )
            .orderBy("id", "asc")
            .forNoKeyUpdate()
            .execute(databaseOperationOptions());
          const frameSentByCommandId = new Map(
            lockedCommands.map((row) => [row.id, row.frameSentAt]),
          );
          const cancelError = {
            code: "canceled_by_computer_removed",
            message: "Automation occurrence was canceled because its computer was removed.",
          };
          const unknownError = {
            code: "outcome_unknown",
            message: "Outcome unknown: its computer was removed while this firing was running.",
          };
          for (const row of lockedOccurrences) {
            const neverSent =
              row.status === "pending" || frameSentByCommandId.get(row.commandId) === null;
            if (neverSent) {
              await transaction
                .updateTable("commands")
                .set({
                  lastError: jsonValue(cancelError),
                  status: "failed",
                  updatedAt: revokedAt,
                })
                .where("id", "=", row.commandId)
                .where("status", "in", ["pending", "dispatched"])
                .execute(databaseOperationOptions());
              await transaction
                .updateTable("triggerOccurrences")
                .set({
                  completedAt: revokedAt,
                  error: jsonValue(cancelError),
                  ...(row.connectionId && !row.terminalEvidenceAt
                    ? { terminalEvidenceAt: revokedAt }
                    : {}),
                  status: "canceled",
                  updatedAt: revokedAt,
                })
                .where("id", "=", row.id)
                .where("status", "in", ["pending", "running"])
                .execute(databaseOperationOptions());
            } else if (row.status === "running") {
              await transaction
                .updateTable("commands")
                .set({
                  lastError: jsonValue(unknownError),
                  status: "unknown",
                  updatedAt: revokedAt,
                })
                .where("id", "=", row.commandId)
                .where("status", "in", ["dispatched", "pending"])
                .execute(databaseOperationOptions());
              await transaction
                .updateTable("triggerOccurrences")
                .set({
                  completedAt: revokedAt,
                  contactLostAt: revokedAt,
                  error: jsonValue(unknownError),
                  ...(row.connectionId && !row.terminalEvidenceAt
                    ? { terminalEvidenceAt: revokedAt }
                    : {}),
                  status: "unknown",
                  updatedAt: revokedAt,
                })
                .where("id", "=", row.id)
                .where("status", "=", "running")
                .execute(databaseOperationOptions());
            }
          }
          await wakeExecutionCommands(transaction);
        }
        const sessionTargets = [...new Set([DeviceIdSchema.parse(runnerId), ...appDeviceIds])];
        await transaction
          .selectFrom("authSessions")
          .select("id")
          .where("deviceId", "in", sessionTargets)
          .orderBy("id")
          // FOR UPDATE: These bound sessions are deleted below.
          .forUpdate()
          .execute();
        const endedSessions = await transaction
          .deleteFrom("authSessions")
          .where("deviceId", "in", sessionTargets)
          .returning("id")
          .execute();
        mutation.bumpResource("machine");
        mutation.bumpResource("environment");
        if (identity?.hostsVoice) mutation.bumpResource("settings");
        mutation.bumpResource("browser-placement");
        mutation.bumpResource("browser-availability");
        // No person's act, like a device leaving by itself: Activity can say it expired.
        if (options.temporaryExpiry)
          await transaction
            .insertInto("securityAudit")
            .values({
              id: createId("securityAudit"),
              action: "device.expired",
              actorUserId: null,
              actorSessionId: null,
              requestId: null,
              targetType: "device",
              targetId: runnerId,
              metadata: jsonValue({ by: "temporary-computer-expiry" }),
            })
            .execute(databaseOperationOptions());
        return {
          ...deviceEffects,
          revokedRunnerIds: [runnerId],
          endedSessionIds: endedSessions.map((row) => row.id),
          deletedBrowserProfiles: deletedBrowserProfiles.map(({ id, ownerId }) => ({
            id,
            ownerId,
          })),
          cancelledRequestIds: [...cancelledDeviceRequestIds],
          closedBrowserSessions,
          revokedBrowserSources,
          revokedComputerConnectionIds,
        };
      }))(personalTransaction);
  });
}

/** Reports whether this opened the tab, so an already open one changes nothing for anybody. */

export async function renameRunner(
  database: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
  ownerId: UserId,
  requestedName: string,
  options: {
    readonly allowDeployment?: boolean;
    readonly administration?: AdministrationCommandIdentity | undefined;
  } = {},
): Promise<void> {
  const name = outsideName(requestedName, 120) || "Computer";
  await commitPersonalMutation(database, (transaction, mutation) =>
    administrationCommand(transaction, options.administration, async () => {
      const updatedAt = new Date();
      const result = await transaction
        .updateTable("runners")
        .set({
          name,
          updatedAt,
        })
        .where("id", "=", runnerId)
        .where((expression) =>
          expression.or([
            expression.and([
              expression("ownerKind", "=", "user"),
              expression("ownerUserId", "=", ownerId),
            ]),
            ...(options.allowDeployment ? [expression("ownerKind", "=", "deployment")] : []),
          ]),
        )
        .where("revokedAt", "is", null)
        .executeTakeFirst(databaseOperationOptions());
      if (result.numUpdatedRows !== 1n) {
        throw new OpensteerError({
          code: "not_found",
          message: "Active Runner not found",
        });
      }
      mutation.bumpResource("machine");
      mutation.bumpResource("environment");
      const deviceId = await getRunnerHomeDeviceId(transaction, runnerId);
      if (deviceId)
        await transaction
          .updateTable("devices")
          .set({ name, updatedAt })
          .where("id", "=", deviceId)
          .execute();
      await transaction
        .updateTable("executionEnvironments")
        .set({
          name,
        })
        .where("runnerId", "=", runnerId)
        .execute(databaseOperationOptions());
    }),
  );
}
export async function listPendingRunnerEnrollments(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly includeDeployment: boolean;
    readonly limit: number;
    readonly ownerId: UserId;
    readonly ids?: readonly string[];
    readonly asOf?: Date;
  },
): Promise<readonly PendingRunnerEnrollmentRecord[]> {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100) {
    throw new OpensteerError({
      code: "bad_request",
      message: "Runner enrollment page limit is invalid",
    });
  }
  if (input.ids?.length === 0) return [];
  // A permit to reconnect the existing main computer after restore adds no device.
  return database
    .selectFrom("runnerEnrollments")
    .select([
      "deviceProfile",
      "allowedModules",
      "expiresAt",
      "id",
      "name",
      "ownerKind",
      "runnerKind",
    ])
    .where((eb) =>
      eb.or([eb("runnerKind", "!=", "main"), eb.not(eb.exists(presentMainRunner(database)))]),
    )
    .where("consumedAt", "is", null)
    .where("expiresAt", ">", input.asOf ?? new Date())
    .$if(input.ids !== undefined, (query) => query.where("id", "in", input.ids!))
    .where((expression) =>
      expression.or([
        expression.and([
          expression("ownerKind", "=", "user"),
          expression("ownerUserId", "=", input.ownerId),
        ]),
        ...(input.includeDeployment ? [expression("ownerKind", "=", "deployment")] : []),
      ]),
    )
    .orderBy("createdAt", "desc")
    .limit(input.limit)
    .execute(databaseOperationOptions());
}
export async function ensureBootstrapRunnerEnrollment(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly allowedModules: readonly RunnerModuleName[];
    readonly createdBy: UserId;
    readonly id: string;
    readonly tokenHash: string;
  },
): Promise<void> {
  const createdAt = new Date();
  await database
    .insertInto("runnerEnrollments")
    .values({
      allowedModules: jsonValue(input.allowedModules),
      issuanceModules: jsonValue(input.allowedModules),
      consumedAt: null,
      createdAt,
      createdBy: input.createdBy,
      expiresAt: new Date(createdAt.getTime() + configuredBootstrapEnrollmentLifetimeMs),
      id: input.id,
      idempotencyKey: "bootstrap-main",
      name: mainComputerDefaultName,
      ownerKind: "deployment",
      ownerUserId: null,
      requestFingerprint: input.tokenHash,
      runnerId: null,
      runnerKind: "main",
      tokenHash: input.tokenHash,
    })
    .onConflict((conflict) => conflict.columns(["createdBy", "idempotencyKey"]).doNothing())
    .execute(databaseOperationOptions());
  const existing = await database
    .selectFrom("runnerEnrollments")
    .select([
      "deviceProfile",
      "allowedModules",
      "createdBy",
      "expiresAt",
      "name",
      "requestFingerprint",
      "runnerKind",
      "tokenHash",
    ])
    .where("createdBy", "=", input.createdBy)
    .where("idempotencyKey", "=", "bootstrap-main")
    .executeTakeFirstOrThrow(databaseOperationOptions());
  if (
    !sameStringSet(existing.allowedModules, input.allowedModules) ||
    existing.createdBy !== input.createdBy ||
    existing.expiresAt === null ||
    existing.name !== mainComputerDefaultName ||
    existing.requestFingerprint !== input.tokenHash ||
    existing.runnerKind !== "main" ||
    existing.tokenHash !== input.tokenHash
  ) {
    throw new OpensteerError({
      code: "conflict",
      message: "Bootstrap Runner enrollment is already bound to different configuration",
    });
  }
}
/**
 * The phone a screen enrollment this person minted under this key was resolved to, so a retry of
 * that mint answers with it: its proof may be stale by then, and its helper may have made the
 * phone since.
 */
export async function mintedRunnerEnrollmentScreenSetup(
  database: Kysely<DatabaseSchema>,
  input: { readonly createdBy: UserId; readonly idempotencyKey: string },
): Promise<RunnerEnrollmentScreenSetup | null> {
  const row = await database
    .selectFrom("runnerEnrollments")
    .select("screenSetup")
    .where("createdBy", "=", input.createdBy)
    .where("idempotencyKey", "=", input.idempotencyKey)
    .executeTakeFirst(databaseOperationOptions());
  return row?.screenSetup ?? null;
}
/** The Home's own browsers that nobody removed. There is one at most. */
export function livingHomeBrowsers(database: Kysely<DatabaseSchema>) {
  return database
    .selectFrom("runners")
    .select("id")
    .where("kind", "=", "local")
    .where(sql<boolean>`allowed_modules = ${jsonValue(homeBrowserGrant)}`)
    .where("revokedAt", "is", null)
    .orderBy("id");
}

/**
 * Lets the browser beside this Home enroll with the token both were given, again and again until
 * it has (`OwnBrowserDoor`). While one lives nothing stands open, whatever token is configured now: a spare would let a
 * second one in. Without one, this token's enrollment counts again from now when it ran out unused,
 * and any other's ends. A spent token stays spent, so a retired one does not come back.
 */
export async function ensureHomeBrowserEnrollment(
  database: Kysely<DatabaseSchema>,
  input: Omit<
    Parameters<typeof createRunnerEnrollment>[1],
    "allowedModules" | "homeBrowser" | "issuanceModules" | "runnerKind"
  >,
): Promise<{ readonly living: boolean }> {
  return commitPersonalMutation(database, async (transaction) => {
    // A restored copy waits for its person's word (Resume) before anything new comes in.
    await assertHomeTakesChanges(transaction);
    const restored = await transaction
      .selectFrom("mainComputer")
      .select("restoreId")
      .where("restoreId", "is not", null)
      .executeTakeFirst(databaseOperationOptions());
    if (restored) throw new HomeWorkWaiting("waiting-to-confirm");
    await lockRunnerEnrollmentKey(transaction, input);
    // With its own, spent or not, which `createRunnerEnrollment` locks again: all in one order.
    const rows = await transaction
      .selectFrom("runnerEnrollments")
      .select(["id", "idempotencyKey", "consumedAt"])
      .where("idempotencyKey", "like", `${homeBrowserEnrollmentPrefix}%`)
      .where((eb) =>
        eb.or([eb("consumedAt", "is", null), eb("idempotencyKey", "=", input.idempotencyKey)]),
      )
      .orderBy("id")
      .forNoKeyUpdate()
      .execute(databaseOperationOptions());
    const living = await livingHomeBrowsers(transaction).executeTakeFirst(
      databaseOperationOptions(),
    );
    for (const { id, idempotencyKey } of rows.filter((row) => row.consumedAt === null))
      await transaction
        .updateTable("runnerEnrollments")
        .set({
          expiresAt:
            !living && idempotencyKey === input.idempotencyKey
              ? input.expiresAt
              : sql<Date>`least(expires_at, now())`,
        })
        .where("id", "=", id)
        .execute(databaseOperationOptions());
    if (!living)
      await createRunnerEnrollment(transaction, {
        ...input,
        allowedModules: homeBrowserGrant,
        homeBrowser: true,
        runnerKind: "local",
      });
    return { living: !!living };
  });
}

/** Holds two requests for one enrollment apart. Taken before any enrollment's row (`databaseLockOrder`). */
async function lockRunnerEnrollmentKey(
  transaction: Transaction<DatabaseSchema>,
  input: { readonly createdBy: UserId | null; readonly idempotencyKey: string },
): Promise<void> {
  const key = JSON.stringify([
    input.createdBy,
    "runner-enrollment-idempotency",
    input.idempotencyKey,
  ]);
  await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(
    transaction,
    databaseOperationOptions(),
  );
}
export async function createRunnerEnrollment(
  database: Kysely<DatabaseSchema>,
  input: {
    /**
     * The exact modules the computer redeeming this token may advertise.
     * Issuance chooses the grant; installing newer software cannot widen it.
     */
    readonly allowedModules: readonly RunnerModuleName[];
    readonly issuanceModules?: readonly RunnerModuleName[];
    readonly initialAccess?: import("@opensteer/protocol").DeviceInitialAccess;
    readonly preparedIdentity?: import("@opensteer/protocol").DevicePreparedIdentity;
    /** Null when the deployment authored this enrollment for its own Main Runner. */
    readonly createdBy: UserId | null;
    readonly deviceProfile?: RunnerDeviceProfile;
    /** Android screen control: the phone the helper redeeming this becomes the screen of. */
    readonly screenSetup?: RunnerEnrollmentScreenSetup;
    readonly expiresAt: Date;
    readonly id: string;
    readonly idempotencyKey: string;
    /**
     * `initial` is for the first main computer only. `replacement` is for one its owner's Account
     * confirmed: the first, or another machine in the place of the present one.
     */
    readonly mainEnrollmentPurpose?: "initial" | "replacement";
    readonly configuredInitial?: true;
    readonly name: string;
    /**
     * The person whose work runs on a managed Runner. Administration stays
     * with the deployment (`ownerKind` is still 'deployment'), so this is only
     * an execution binding. Omitted for an admin-enrolled managed Runner, which
     * has no owning user and stays shared.
     */
    readonly ownerUserId?: UserId;
    readonly requestFingerprint: string;
    readonly runnerKind: "main" | "local" | "managed";
    /**
     * The computer redeeming it is temporary: it exists only while it is connected. Only a
     * computer the person connects may be; never the Home's own, a service or a phone.
     */
    readonly ephemeral?: boolean;
    /** The Home's own browser, beside it: the one enrollment that holds `homeBrowserGrant`. */
    readonly homeBrowser?: true;
    readonly tokenHash: string;
  },
): Promise<RunnerEnrollmentIssuanceRecord> {
  const name = outsideName(input.name, 120) || "Computer";
  return commitPersonalMutation(database, async (transaction, mutation) => {
    let preparedIdentity = input.preparedIdentity ?? null;
    if (preparedIdentity) {
      try {
        preparedIdentity = {
          ...preparedIdentity,
          publicKeyPem: canonicalRunnerPublicKeyPem(preparedIdentity.publicKeyPem),
        };
      } catch {
        throw new OpensteerError({ code: "bad_request", message: "Invalid prepared device key" });
      }
    }
    if (preparedIdentity) {
      const retired = await transaction
        .selectFrom("deviceSetupRetirements")
        .select("runnerId")
        .where("runnerId", "=", preparedIdentity.runnerId)
        .where("publicKeyPem", "=", preparedIdentity.publicKeyPem)
        .executeTakeFirst();
      if (retired)
        throw new OpensteerError({ code: "forbidden", message: "Device setup was cancelled" });
    }
    if (input.ownerUserId && input.runnerKind !== "managed") {
      throw new OpensteerError({
        code: "bad_request",
        message: "Only a managed Runner enrollment may name an owning user",
      });
    }
    if (input.mainEnrollmentPurpose && input.runnerKind !== "main") {
      throw new OpensteerError({
        code: "bad_request",
        message: "Only a Main Runner can use a Main enrollment purpose",
      });
    }
    if (!input.mainEnrollmentPurpose && input.runnerKind === "main") {
      throw new OpensteerError({
        code: "bad_request",
        message: "Main Runner enrollment requires an explicit initial or replacement purpose",
      });
    }
    if (
      input.ephemeral &&
      (input.runnerKind !== "local" ||
        input.deviceProfile !== undefined ||
        !sameStringSet(input.allowedModules, personalComputerGrant))
    ) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Only a computer can be temporary",
      });
    }
    if ((input.screenSetup !== undefined) !== (input.deviceProfile === "android-screen"))
      throw new OpensteerError({
        code: "bad_request",
        message: "Only a phone's screen helper is enrolled with screen setup",
      });
    if (input.createdBy === null && input.runnerKind === "local") {
      // A local Runner belongs to whoever enrolled it, so an enrollment with
      // nobody to own it could never produce one.
      throw new OpensteerError({
        code: "bad_request",
        message: "A local Runner enrollment must name the person who authored it",
      });
    }
    if (input.mainEnrollmentPurpose) {
      await lockMainRunnerEnrollment(transaction);
    }
    const replaced =
      input.mainEnrollmentPurpose === "replacement"
        ? (await presentMainRunner(transaction).executeTakeFirst(databaseOperationOptions()))?.id
        : undefined;
    const replaces = replaced ? { replacesRunnerId: replaced } : {};
    // Before the idempotency lookup, so a replay of a request this Deployment
    // would no longer honour is refused rather than answered from the row it
    // once wrote.
    const allowedModules = input.allowedModules;
    await assertPersonalRunnerAdmission(transaction, {
      allowedModules,
      ownerKind: input.runnerKind === "local" ? "user" : "deployment",
      runnerKind: input.runnerKind,
      stage: "issuance",
      ...(input.homeBrowser ? { homeBrowser: true as const } : {}),
    });
    // A local Runner is owned by whoever enrolled it; a managed one by the
    // user the attachment named, when there was one.
    const ownerUserId =
      input.runnerKind === "local" ? input.createdBy : (input.ownerUserId ?? null);
    await lockRunnerEnrollmentKey(transaction, input);
    const existing = await transaction
      .selectFrom("runnerEnrollments")
      .select([
        "deviceProfile",
        "screenSetup",
        "consumedAt",
        "allowedModules",
        "issuanceModules",
        "initialAccess",
        "preparedIdentity",
        "expiresAt",
        "id",
        "name",
        "ownerUserId",
        "requestFingerprint",
        "runnerKind",
        "ephemeral",
        "tokenHash",
      ])
      // `= null` never matches, so a deployment-authored enrollment must be
      // looked up with `is null` or every replay would insert a duplicate.
      .where((expression) =>
        input.createdBy === null
          ? expression("createdBy", "is", null)
          : expression("createdBy", "=", input.createdBy),
      )
      .where("idempotencyKey", "=", input.idempotencyKey)
      .forNoKeyUpdate()
      .executeTakeFirst(databaseOperationOptions());
    if (existing) {
      const keepEnrolled =
        input.configuredInitial && input.createdBy === null && existing.consumedAt !== null;
      if (
        !isDeepStrictEqual(existing.initialAccess, input.initialAccess ?? null) ||
        !isDeepStrictEqual(existing.preparedIdentity, preparedIdentity) ||
        existing.deviceProfile !== (input.deviceProfile ?? null) ||
        // A replay answers with the phone its first mint resolved; what was asked is in the
        // fingerprint.
        (existing.screenSetup === null) !== (input.screenSetup === undefined) ||
        (!keepEnrolled && existing.requestFingerprint !== input.requestFingerprint) ||
        existing.name !== name ||
        existing.runnerKind !== input.runnerKind ||
        existing.ephemeral !== (input.ephemeral ?? false) ||
        (!keepEnrolled && existing.tokenHash !== input.tokenHash) ||
        // A replay that names a different owner is a different request, not
        // the same one: re-binding a Runner to another person on replay would
        // hand them the credentials living inside it.
        existing.ownerUserId !== ownerUserId ||
        // A replay that asks for different modules is a different request:
        // honoring it would widen a grant that is supposed to be immutable.
        // Issuance intent stays fixed when a migration changes the effective grant.
        !sameStringSet(
          existing.issuanceModules ?? existing.allowedModules,
          input.issuanceModules ?? allowedModules,
        ) ||
        existing.expiresAt === null
      ) {
        throw new OpensteerError({
          code: "conflict",
          message: "Idempotency key is already bound to a different Runner enrollment request",
        });
      }
      return {
        ...replaces,
        deviceProfile: existing.deviceProfile,
        screenSetup: existing.screenSetup,
        allowedModules: existing.allowedModules,
        expiresAt: existing.expiresAt,
        id: existing.id,
        runnerKind: existing.runnerKind,
        tokenHash: existing.tokenHash,
      };
    }
    if (input.mainEnrollmentPurpose === "replacement") {
      // The newest one the Account confirmed is the one that counts.
      const older = await transaction
        .selectFrom("runnerEnrollments")
        .select("id")
        .where("runnerKind", "=", "main")
        .where("ownerKind", "=", "deployment")
        .where("consumedAt", "is", null)
        .orderBy("id", "asc")
        .forNoKeyUpdate()
        .execute(databaseOperationOptions());
      if (older.length > 0)
        await transaction
          .updateTable("runnerEnrollments")
          .set({ expiresAt: sql<Date>`least(expires_at, now())` })
          .where(
            "id",
            "in",
            older.map(({ id }) => id),
          )
          .execute(databaseOperationOptions());
    } else if (input.mainEnrollmentPurpose) {
      const activeMain = await presentMainRunner(transaction).executeTakeFirst(
        databaseOperationOptions(),
      );
      const revokedMain = await transaction
        .selectFrom("runners")
        .select("id")
        .where("ownerKind", "=", "deployment")
        .where("ownerUserId", "is", null)
        .where("kind", "=", "main")
        .where("revokedAt", "is not", null)
        .executeTakeFirst(databaseOperationOptions());
      const pendingMain = await transaction
        .selectFrom("runnerEnrollments")
        .select("id")
        .where("runnerKind", "=", "main")
        .where("ownerKind", "=", "deployment")
        .where("consumedAt", "is", null)
        .where("expiresAt", ">", new Date())
        .executeTakeFirst(databaseOperationOptions());
      if (activeMain || revokedMain) {
        throw new OpensteerError({
          code: "conflict",
          message: "Initial Main enrollment is unavailable after a Main has enrolled",
        });
      }
      if (pendingMain) {
        throw new OpensteerError({
          code: "conflict",
          message: "A Main Runner enrollment is already pending",
        });
      }
    }
    await transaction
      .insertInto("runnerEnrollments")
      .values({
        initialAccess: input.initialAccess ? jsonValue(input.initialAccess) : null,
        preparedIdentity: preparedIdentity ? jsonValue(preparedIdentity) : null,
        deviceProfile: input.deviceProfile ?? null,
        screenSetup: input.screenSetup ? jsonValue(input.screenSetup) : null,
        allowedModules: jsonValue(allowedModules),
        issuanceModules: jsonValue(input.issuanceModules ?? allowedModules),
        consumedAt: null,
        createdBy: input.createdBy,
        expiresAt: input.expiresAt,
        id: input.id,
        idempotencyKey: input.idempotencyKey,
        name,
        ownerKind: input.runnerKind === "local" ? "user" : "deployment",
        ownerUserId,
        requestFingerprint: input.requestFingerprint,
        runnerId: null,
        runnerKind: input.runnerKind,
        ephemeral: input.ephemeral ?? false,
        tokenHash: input.tokenHash,
      })
      .executeTakeFirstOrThrow(databaseOperationOptions());
    if (input.runnerKind === "local") mutation.bumpResource("machine");
    return {
      ...replaces,
      deviceProfile: input.deviceProfile ?? null,
      screenSetup: input.screenSetup ?? null,
      allowedModules,
      expiresAt: input.expiresAt,
      id: input.id,
      runnerKind: input.runnerKind,
      tokenHash: input.tokenHash,
    };
  });
}

/**
 * Makes a user's own enrollment unusable at once, or says why it already was.
 *
 * Retiring takes the same token and row locks as redemption, in the same
 * order, so the two serialize: either the Runner arrived first and this
 * answers `consumed`, or this moves the expiry to now and redemption refuses
 * the token as expired. The store keeps no mark of a retirement, so retiring
 * the same enrollment again answers `expired`; to every caller the two mean
 * the same thing, that nobody can redeem it.
 */
export async function retireRunnerEnrollment(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly enrollmentId: string;
    readonly ownerId: UserId;
  },
): Promise<"consumed" | "expired" | "retired"> {
  return commitPersonalMutation(database, async (transaction, mutation) => {
    const identity = await transaction
      .selectFrom("runnerEnrollments")
      .select(["ownerKind", "ownerUserId", "tokenHash"])
      .where("id", "=", input.enrollmentId)
      .executeTakeFirst(databaseOperationOptions());
    // Someone else's enrollment is answered exactly like one that does not exist.
    if (!identity || identity.ownerKind !== "user" || identity.ownerUserId !== input.ownerId) {
      throw new OpensteerError({
        code: "not_found",
        message: "Runner enrollment not found",
      });
    }
    await sql`select pg_advisory_xact_lock(hashtextextended(${identity.tokenHash}, 0))`.execute(
      transaction,
      databaseOperationOptions(),
    );
    const enrollment = await transaction
      .selectFrom("runnerEnrollments")
      .select(["consumedAt", "expiresAt", "runnerId"])
      .where("id", "=", input.enrollmentId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow(databaseOperationOptions());
    if (enrollment.consumedAt || enrollment.runnerId) return "consumed";
    const now = new Date();
    if (enrollment.expiresAt <= now) return "expired";
    await transaction
      .updateTable("runnerEnrollments")
      .set({
        expiresAt: now,
      })
      .where("id", "=", input.enrollmentId)
      .executeTakeFirstOrThrow(databaseOperationOptions());
    mutation.bumpResource("machine");
    return "retired";
  });
}
export async function enrollRunnerConnection(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  input: {
    readonly descriptor: RunnerDescriptor;
    readonly enrollmentTokenHash: string;
    readonly publicKeyFingerprint: string;
    readonly publicKeyPem: string;
    /** It did not come straight from a program on the Home's own computer. */
    readonly remote?: boolean;
  },
): Promise<RunnerConnectionRecord> {
  return commitPersonalMutation(database, async (transaction, mutation) => {
    // The identity it redeems is portable: none is handed out while sealed for a move, and the
    // Runner dials again (it reaches the computer Opensteer moved to, or this one unsealed).
    await assertHomeTakesChanges(transaction);
    await sql`select pg_advisory_xact_lock(hashtextextended(${input.enrollmentTokenHash}, 0))`.execute(
      transaction,
      databaseOperationOptions(),
    );
    const enrollmentIdentity = await transaction
      .selectFrom("runnerEnrollments")
      .select([
        "deviceProfile",
        "allowedModules",
        "createdBy",
        "name",
        "ownerKind",
        "ownerUserId",
        "runnerKind",
      ])
      .where("tokenHash", "=", input.enrollmentTokenHash)
      .executeTakeFirst(databaseOperationOptions());
    if (enrollmentIdentity) {
      const refusal = runnerDescriptorProfileRefusal(
        enrollmentIdentity.deviceProfile,
        input.descriptor,
      );
      if (refusal)
        throw new OpensteerError({
          code: "forbidden",
          ...refusal,
        });
    }
    // The Home's own browser comes in from beside it or not at all, and its token is not spent.
    const elsewhere =
      input.remote && enrollmentIdentity && lendsOnlyItsBrowser(enrollmentIdentity.allowedModules);
    if (
      !enrollmentIdentity ||
      elsewhere ||
      enrollmentIdentity.runnerKind !== input.descriptor.runnerKind
    ) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Runner enrollment failed",
      });
    }
    if (enrollmentIdentity.runnerKind === "main") {
      await lockMainRunnerEnrollment(transaction);
    }
    const enrollment = await transaction
      .selectFrom("runnerEnrollments")
      .select([
        "deviceProfile",
        "screenSetup",
        "allowedModules",
        "initialAccess",
        "preparedIdentity",
        "consumedAt",
        "createdBy",
        "ephemeral",
        "expiresAt",
        "idempotencyKey",
        "name",
        "ownerKind",
        "ownerUserId",
        "runnerId",
        "runnerKind",
      ])
      .where("tokenHash", "=", input.enrollmentTokenHash)
      .forNoKeyUpdate()
      .executeTakeFirst(databaseOperationOptions());
    if (
      !enrollment ||
      enrollment.createdBy !== enrollmentIdentity.createdBy ||
      enrollment.ownerKind !== enrollmentIdentity.ownerKind ||
      enrollment.ownerUserId !== enrollmentIdentity.ownerUserId ||
      enrollment.runnerKind !== enrollmentIdentity.runnerKind ||
      !sameStringSet(enrollment.allowedModules, enrollmentIdentity.allowedModules)
    ) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Runner enrollment failed",
      });
    }
    const profileRefusal = runnerDescriptorProfileRefusal(
      enrollment.deviceProfile,
      input.descriptor,
    );
    if (profileRefusal)
      throw new OpensteerError({
        code: "forbidden",
        ...profileRefusal,
      });
    if (
      enrollment.preparedIdentity &&
      (enrollment.preparedIdentity.runnerId !== input.descriptor.runnerId ||
        enrollment.preparedIdentity.publicKeyPem !== input.publicKeyPem)
    ) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Runner enrollment is pinned to another identity",
      });
    }
    assertModulesWithinGrant(input.descriptor, enrollment.allowedModules);
    // Screen control on an Android phone: the helper is the phone's screen, never a device of its
    // own. An older client's phone enrollment carries no profile, so the helper is known by what
    // it says it is.
    const deviceProfile =
      enrollment.deviceProfile ??
      (enrollment.runnerKind === "local" &&
      sameStringSet(enrollment.allowedModules, phoneRunnerGrant) &&
      isAndroidScreenDescriptor(input.descriptor)
        ? "android-screen"
        : null);
    // Agents have full rights on a Cloud Computer's own computer, so it does not name itself.
    const name =
      enrollment.runnerKind === "main" &&
      enrollment.idempotencyKey.startsWith(managedWorkspaceEnrollmentPrefix)
        ? "Cloud Computer"
        : enrollment.name;
    const existing = enrollment.runnerId
      ? await transaction
          .selectFrom("runners")
          .select([
            "enrollmentTokenHash",
            "id",
            "kind",
            "ownerKind",
            "ownerUserId",
            "publicKeyFingerprint",
            "publicKeyPem",
            "revokedAt",
          ])
          .where("id", "=", enrollment.runnerId)
          .forNoKeyUpdate()
          .executeTakeFirst(databaseOperationOptions())
      : undefined;
    if (enrollment.consumedAt || enrollment.runnerId) {
      if (
        !existing ||
        existing.enrollmentTokenHash !== input.enrollmentTokenHash ||
        existing.id !== input.descriptor.runnerId ||
        existing.kind !== input.descriptor.runnerKind ||
        existing.ownerKind !== enrollment.ownerKind ||
        existing.ownerUserId !== enrollment.ownerUserId ||
        existing.publicKeyFingerprint !== input.publicKeyFingerprint ||
        existing.publicKeyPem !== input.publicKeyPem
      ) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Runner enrollment token is already bound to another identity",
        });
      }
      if (existing.revokedAt) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Runner is revoked",
          reason: runnerIdentityRevokedReason,
        });
      }
    } else {
      // Said apart from every other refusal of a token: an expired one will
      // never work again, so whoever is holding it has to mint another rather
      // than retry. It names nothing about the enrollment beyond that.
      if (enrollment.expiresAt <= new Date()) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Runner enrollment expired",
          reason: runnerEnrollmentExpiredReason,
        });
      }
      // A fresh enrollment claiming a Runner id that some other enrollment
      // already consumed is the same denial as the replay branch above, and
      // it has to be answered here: without this the primary key raises and
      // the caller sees an internal error instead of a refusal.
      const claimed = await transaction
        .selectFrom("runners")
        .select("id")
        .where("id", "=", input.descriptor.runnerId)
        .forNoKeyUpdate()
        .executeTakeFirst(databaseOperationOptions());
      // Another machine in the main computer's place. It stays the same computer here, with its
      // folder, tasks, automations and browser; only the key that speaks for it is another, and
      // the machine before it has none any more.
      const main =
        enrollment.runnerKind === "main"
          ? await presentMainRunner(transaction).executeTakeFirst(databaseOperationOptions())
          : undefined;
      if (main ? main.id !== claimed?.id || enrollment.createdBy === null : claimed) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Runner enrollment token is already bound to another identity",
        });
      }
      const heard = heardDescriptor(input.descriptor, enrollment.allowedModules);
      const machine = {
        allowedModules: jsonValue(enrollment.allowedModules),
        capabilities: jsonValue(heard.capabilities),
        deviceProfile,
        device: heard.device ? jsonValue(heard.device) : null,
        enrolledAt: new Date(),
        enrollmentTokenHash: input.enrollmentTokenHash,
        moduleDescriptors: jsonValue(heard.modules),
        publicKeyFingerprint: input.publicKeyFingerprint,
        publicKeyPem: input.publicKeyPem,
      };
      if (main)
        await transaction
          .updateTable("runners")
          .set({ ...machine, signInRequiredAt: null, updatedAt: machine.enrolledAt })
          .where("id", "=", main.id)
          .executeTakeFirstOrThrow(databaseOperationOptions());
      else
        await transaction
          .insertInto("runners")
          .values({
            ...machine,
            connectionGeneration: 0,
            // A temporary computer stays temporary for its whole life.
            ephemeral: enrollment.ephemeral,
            id: input.descriptor.runnerId,
            kind: input.descriptor.runnerKind,
            lastSeenAt: null,
            name,
            ownerKind: enrollment.ownerKind,
            ownerUserId: enrollment.ownerUserId,
            revokedAt: null,
          })
          .executeTakeFirstOrThrow(databaseOperationOptions());
      await transaction
        .updateTable("runnerEnrollments")
        .set({
          consumedAt: new Date(),
          runnerId: input.descriptor.runnerId,
        })
        .where("tokenHash", "=", input.enrollmentTokenHash)
        .where("consumedAt", "is", null)
        .executeTakeFirstOrThrow(databaseOperationOptions());
    }
    const policy: MachineAccessPolicy = enrollment.initialAccess
      ? {
          ...machineAccessPolicyDefault,
          // A new Mac or phone starts with "Let agents use" off unless its setup said otherwise.
          use: enrollment.initialAccess.use ?? false,
          browser: enrollment.initialAccess.browser,
          apps: enrollment.initialAccess.apps,
          ...(enrollment.initialAccess.agents === undefined
            ? {}
            : { agents: enrollment.initialAccess.agents }),
          reach: enrollment.initialAccess.files ? "owner" : "nobody",
          commands: enrollment.initialAccess.commands ?? enrollment.initialAccess.files,
          forwarding: true,
        }
      : enrollment.ephemeral
        ? // A temporary computer exists only to run the task it was added for, and adding it was
          // the person's to approve: agents may use it from the start, as they always could.
          {
            ...machineAccessPolicyDefault,
            use: true,
            reach: "owner",
            commands: true,
            agents: true,
          }
        : newDeviceAccessPolicy;
    if (deviceProfile !== "android-screen")
      await upsertSelfDeviceInTransaction(transaction, input.descriptor.runnerId, policy);
    else if (!existing) {
      if (!enrollment.ownerUserId)
        throw new OpensteerError({ code: "forbidden", message: "Runner enrollment failed" });
      await attachRedeemedAndroidScreenInTransaction(transaction, links, {
        runnerId: input.descriptor.runnerId,
        ownerId: enrollment.ownerUserId,
        name: enrollment.name,
        setup: enrollment.screenSetup,
        policy,
      });
    }
    await bindRunnerEnvironments(transaction, input.descriptor);
    const connection = await activateRunnerConnection(transaction, input.descriptor);
    mutation.bumpResource("machine");
    mutation.bumpResource("environment");
    return connection;
  });
}
/**
 * Persists signed last-known facts reported by a device's Runner (`runner.device.facts`),
 * fenced by `connectionGeneration` when given.
 */
export async function recordDeviceFacts(
  database: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
  incoming: DeviceFacts,
  connectionGeneration?: number,
): Promise<{
  readonly changed: boolean;
  readonly deviceId: DeviceId | null;
  readonly facts: DeviceFacts;
}> {
  return commitPersonalMutation(database, async (tx, mutation) => {
    let runnerQuery = tx
      .selectFrom("runners")
      .innerJoin("deviceDrivers", "deviceDrivers.runnerId", "runners.id")
      .innerJoin("devices", "devices.id", "deviceDrivers.deviceId")
      .select([
        "runners.id as runnerId",
        "devices.id as deviceId",
        "devices.facts as existingFacts",
        "devices.asleepSince as existingAsleepSince",
      ])
      .where("runners.id", "=", runnerId)
      .where("runners.revokedAt", "is", null)
      .where(directDriverSlot())
      .where("deviceDrivers.detachedAt", "is", null)
      .where("devices.removedAt", "is", null)
      .orderBy("deviceDrivers.role", "desc");
    if (connectionGeneration !== undefined) {
      runnerQuery = runnerQuery.where(
        "runners.connectionGeneration",
        "=",
        String(connectionGeneration),
      );
    }
    const row = await runnerQuery.executeTakeFirst(databaseOperationOptions());
    if (!row) {
      return { changed: false, deviceId: null, facts: emptyDeviceFacts };
    }
    const existing = DeviceFactsSchema.safeParse(row.existingFacts).data ?? emptyDeviceFacts;
    const now = new Date();
    const merged = mergeDeviceFacts(existing, {
      ...incoming,
      reportedAt: incoming.reportedAt ?? now.toISOString(),
    });
    const nextAsleepSince =
      merged.power === "awake"
        ? null
        : merged.asleepSince !== undefined
          ? merged.asleepSince
            ? new Date(merged.asleepSince)
            : null
          : row.existingAsleepSince;
    const asleepChanged =
      (row.existingAsleepSince?.getTime() ?? null) !== (nextAsleepSince?.getTime() ?? null);
    const changed = deviceFactsChanged(existing, merged) || asleepChanged;
    await tx
      .updateTable("devices")
      .set({
        facts: jsonValue(merged),
        factsReportedAt: now,
        asleepSince: nextAsleepSince,
        ...(changed ? { updatedAt: now } : {}),
      })
      .where("id", "=", row.deviceId)
      .where("removedAt", "is", null)
      .execute(databaseOperationOptions());

    if (changed) mutation.bumpResource("machine");
    return { changed, deviceId: row.deviceId, facts: merged };
  });
}

/**
 * Persists a device's sleep timestamp across Host restarts so phones and web clients
 * see "Asleep" instead of "Offline" and waiting asks stay truthful.
 */
export async function setDeviceAsleep(
  database: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
  asleepSince: Date | null,
  connectionGeneration?: number,
): Promise<boolean> {
  return commitPersonalMutation(database, async (tx, mutation) => {
    let query = tx
      .selectFrom("runners")
      .innerJoin("deviceDrivers", "deviceDrivers.runnerId", "runners.id")
      .innerJoin("devices", "devices.id", "deviceDrivers.deviceId")
      .select(["devices.id as deviceId", "devices.asleepSince as existingAsleepSince"])
      .where("runners.id", "=", runnerId)
      .where("runners.revokedAt", "is", null)
      .where(directDriverSlot())
      .where("deviceDrivers.detachedAt", "is", null)
      .where("devices.removedAt", "is", null)
      .orderBy("deviceDrivers.role", "desc");
    if (connectionGeneration !== undefined) {
      query = query.where("runners.connectionGeneration", "=", String(connectionGeneration));
    }
    const row = await query.executeTakeFirst(databaseOperationOptions());
    if (!row) return false;
    if ((row.existingAsleepSince?.getTime() ?? null) === (asleepSince?.getTime() ?? null)) {
      return false;
    }
    const now = new Date();
    const powerPatch = asleepSince
      ? { power: "asleep", asleepSince: asleepSince.toISOString(), reportedAt: now.toISOString() }
      : { power: "awake", asleepSince: null, reportedAt: now.toISOString() };
    await tx
      .updateTable("devices")
      .set({
        asleepSince,
        facts: sql<DeviceFacts>`coalesce(facts, '{}'::jsonb) || ${JSON.stringify(powerPatch)}::jsonb`,
        factsReportedAt: now,
        updatedAt: now,
      })
      .where("id", "=", row.deviceId)
      .where("removedAt", "is", null)
      .execute(databaseOperationOptions());
    mutation.bumpResource("machine");
    return true;
  });
}
/**
 * Records that this Runner boot was asked to stop. Runs it loses are then
 * resumed as a restart and never count toward the crash limit. Fenced to the
 * live connection so a superseded socket cannot speak for the current boot.
 */
export async function recordRunnerStopping(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly runnerId: RunnerId;
    readonly bootId: string;
    readonly connectionGeneration: number;
  },
): Promise<boolean> {
  return commitPersonalMutation(database, async (tx) => {
    const result = await tx
      .updateTable("runners")
      .set({ stoppingBootId: input.bootId })
      .where("id", "=", input.runnerId)
      .where("connectionGeneration", "=", String(input.connectionGeneration))
      .where("revokedAt", "is", null)
      .executeTakeFirst(databaseOperationOptions());
    return result.numUpdatedRows > 0n;
  });
}
export async function authenticateRunnerConnection(
  database: Kysely<DatabaseSchema>,
  descriptor: RunnerDescriptor,
): Promise<RunnerConnectionRecord> {
  return commitPersonalMutation(database, async (transaction) =>
    activateRunnerConnection(transaction, descriptor),
  );
}

/** A rejected socket may only annotate the generation whose enrolled key it proved. */
export async function recordRunnerUpdateRequired(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly runnerId: RunnerId;
    readonly connectionGeneration: number;
    readonly reason: "agent-phone-outdated" | "runner-outdated";
  },
): Promise<boolean> {
  return commitPersonalMutation(database, async (tx, mutation) => {
    const result = await tx
      .updateTable("runners")
      .set({ updateRequired: input.reason, updatedAt: new Date() })
      .where("id", "=", input.runnerId)
      .where("connectionGeneration", "=", String(input.connectionGeneration))
      .where("revokedAt", "is", null)
      .where(sql<boolean>`update_required IS DISTINCT FROM ${input.reason}`)
      .returning("id")
      .executeTakeFirst(databaseOperationOptions());
    if (result) {
      mutation.bumpResource("machine");
      // An outdated Runner's device apps become unavailable until it updates.
      if (input.reason === "runner-outdated") mutation.bumpResource("plugin");
    }
    return !!result;
  });
}

/**
 * The Personal route generation right now, for a caller holding the one it
 * was admitted under.
 *
 * One row, read outside any transaction on purpose: it is a fence, not a
 * lock. Every mode change bumps this and then sweeps the connected computers,
 * so a reader that sees the same number knows the sweep it would have been
 * caught by has not happened, and one that sees a different number knows it
 * missed that sweep and must not become a connection.
 */
export async function personalRemoteAccessGeneration(
  database: Kysely<DatabaseSchema>,
): Promise<number | null> {
  const row = await database
    .selectFrom("personalRemoteAccess")
    .select("generation")
    .where("singletonKey", "=", "personal")
    .executeTakeFirst(databaseOperationOptions());
  return row === undefined ? null : Number(row.generation);
}
export async function touchRunnerConnection(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly connectionGeneration: number;
    readonly runnerId: RunnerId;
  },
): Promise<boolean> {
  const seenAt = new Date();
  const result = await database
    .updateTable("runners")
    .set({
      lastSeenAt: seenAt,
      updatedAt: seenAt,
    })
    .where("id", "=", input.runnerId)
    .where("connectionGeneration", "=", String(input.connectionGeneration))
    .where("revokedAt", "is", null)
    .executeTakeFirst(databaseOperationOptions());
  return result.numUpdatedRows === 1n;
}

/**
 * Refreshes the Runner's attach fence and, in the same single statement, checks
 * the partial unconfirmed-stop index so an ordinary Home with no unconfirmed
 * stops incurs zero extra startup queries.
 */
export async function touchRunnerConnectionForAttach(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly connectionGeneration: number;
    readonly runnerId: RunnerId;
  },
): Promise<{ readonly current: boolean; readonly hasUnconfirmedStop: boolean }> {
  const seenAt = new Date();
  const row = await database
    .updateTable("runners")
    .set({
      lastSeenAt: seenAt,
      updatedAt: seenAt,
    })
    .where("id", "=", input.runnerId)
    .where("connectionGeneration", "=", String(input.connectionGeneration))
    .where("revokedAt", "is", null)
    .returning(
      sql<boolean>`exists (
        select 1
        from threads
        inner join execution_environments on execution_environments.id = threads.environment_id
        where execution_environments.runner_id = runners.id
          and (threads.unconfirmed_stop_run_id is not null or threads.run_start_hold_reason = 'previous-stop-unconfirmed')
      )`.as("hasUnconfirmedStop"),
    )
    .executeTakeFirst(databaseOperationOptions());
  return row
    ? { current: true, hasUnconfirmedStop: Boolean(row.hasUnconfirmedStop) }
    : { current: false, hasUnconfirmedStop: false };
}
