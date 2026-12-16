import { policyWidens } from "./access-rule-store.js";
import { compileDeviceAccess, policyView, deviceRules } from "./device-access-compiler.js";
import { deviceRulesAfterPolicyEdit, compileDevicePolicy } from "@opensteer/protocol";
import { requireSelfDeviceId } from "./device-inventory-store.js";
import { deviceOwnershipIn } from "./machine-ownership.js";
import type { DeviceId, DeviceKind } from "@opensteer/core";
import { commitPersonalMutation } from "./personal-mutation.js";
import { assertRequestRevision } from "./request-persistence.js";
import { fulfillDeviceAccessRequestsInTransaction } from "./request-store.js";
import { withDatabaseTransaction } from "./connection.js";
import { type CommandRow, type DatabaseSchema, type DeploymentRow } from "./schema.js";
import { liveConnection } from "./connection-liveness.js";
import { deviceSwitchAdmits, lineageEndedMessage } from "./resource-access.js";
import {
  idempotencyConflict,
  principalIdForUser,
  jsonValue,
  lockCommandIdempotency,
  findCommandByIdempotency,
} from "./store-primitives.js";
import { type Transaction, type Kysely, sql } from "kysely";
import {
  type UserId,
  createId,
  type RunnerId,
  type RunId,
  type ThreadId,
  type RequestId,
  OpensteerError,
  runnerRunsItsDeployment,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  deviceAccess,
  deviceAllowed,
  mainComputerPolicyRefusal,
  isDevicePolicyCapability,
  type MachineAccessPolicy,
  type RunnerShellModule,
  type MachineAccessShare,
  type ShellSessionSummary,
  type ShellCloseReason,
  type ShellAuditEvent,
  type ShellSessionId,
  type RunnerAuxiliaryFrameFence,
  ShellSessionIdSchema,
  shellAuditEventCap,
  machineAccessMaxActiveSessions,
  machineAccessHistoryMaxSessions,
} from "@opensteer/protocol";
import { isDeepStrictEqual } from "node:util";
import {
  machineOwnershipIn,
  machineIsManagedBy,
  type MachineOwnershipRecord,
} from "./machine-ownership.js";

const noPolicyChanges = { shell: false, browser: false, apps: false, agents: false };

/** The two machine-access commands whose results are recorded for replay. */
type MachineAccessCommandType = "machine.access.session.stop" | "machine.access.update";

interface MachineAccessCommandPayload {
  readonly request: unknown;
  readonly result: unknown;
  readonly type: MachineAccessCommandType;
}

/**
 * The recorded request and answer behind one machine-access idempotency key.
 *
 * A key is the person's, not the command's, so a key reused for a different
 * request — or for a different command entirely — is a mistake worth naming
 * rather than an answer worth replaying.
 */
function machineAccessCommandPayload(
  row: CommandRow,
  type: MachineAccessCommandType,
  idempotencyKey: string,
): MachineAccessCommandPayload {
  const payload = row.payload;
  if (
    row.type !== type ||
    typeof payload !== "object" ||
    payload === null ||
    !("request" in payload) ||
    !("result" in payload)
  ) {
    throw idempotencyConflict(idempotencyKey);
  }
  return { ...(payload as { readonly request: unknown; readonly result: unknown }), type };
}

/**
 * A Stop's key, and for an agent's Stop who sent it: its record names the agent, and where the
 * row is the whole effect its live authority is admitted in the same transaction.
 */
export interface ShellStopIdempotency {
  readonly key: string;
  readonly requestedBy: UserId;
  readonly authoritySource?: Readonly<Record<string, unknown>>;
  readonly admit?: (transaction: Transaction<DatabaseSchema>) => Promise<void>;
}

async function recordMachineAccessCommand(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly idempotency: ShellStopIdempotency;
    readonly request: unknown;
    readonly result: unknown;
    readonly type: MachineAccessCommandType;
  },
): Promise<void> {
  const { key, requestedBy } = input.idempotency;
  await transaction
    .insertInto("commands")
    .values({
      actorPrincipalId: await principalIdForUser(transaction, requestedBy),
      authoritySource: jsonValue(
        input.idempotency.authoritySource ?? { kind: "user-session", userId: requestedBy },
      ),
      dispatcherId: null,
      environmentId: null,
      id: createId("command"),
      idempotencyKey: key,
      lastError: null,
      payload: jsonValue({ request: input.request, result: input.result, type: input.type }),
      requestedBy,
      runId: null,
      status: "succeeded",
      threadId: null,
      type: input.type,
    })
    .executeTakeFirstOrThrow();
}

/** One computer a Run named as a connect target, reachable or not. */
export interface MachineAccessTargetRecord {
  readonly lastSeenAt: Date | null;
  readonly name: string;
  readonly policy: MachineAccessPolicy;
  readonly revision: number;
  /** Null when the machine does not advertise the module at all. */
  readonly shell: RunnerShellModule | null;
}

/** One computer a Run may reach, as the reach query answers it. */
export interface ReachableMachineRecord {
  readonly commands: boolean;
  readonly deviceId: DeviceId;
  readonly deviceKind: DeviceKind;
  readonly forwarding: boolean;
  readonly fullDiskAccess: boolean | null;
  readonly hostPublicKey: string;
  readonly lastSeenAt: Date | null;
  readonly name: string;
  readonly platform: "darwin" | "linux" | "win32";
  readonly runnerId: RunnerId;
  readonly shares: MachineAccessShare[];
}

export interface ShellSessionHistoryRecord extends ShellSessionSummary {
  readonly endReason: ShellCloseReason | null;
  readonly endedAt: Date | null;
  readonly events: readonly ShellAuditEvent[];
}

/** The bare session row, for Stop/history resolution and authorization. */
export interface ShellSessionRecord {
  readonly endedAt: Date | null;
  readonly id: ShellSessionId;
  readonly requestedBy: UserId;
  readonly runnerId: RunnerId;
  readonly startedAt: Date;
  readonly state: "pending" | "active" | "ended";
}

/**
 * The caller's name is the admission-time snapshot stored on the session, not a
 * join at read time: the review fixed it at admission so history reads the same
 * name forever, even after the calling machine is renamed or revoked.
 */
function shellSessionsWithCaller(database: Kysely<DatabaseSchema>) {
  return database
    .selectFrom("machineAccessSessions")
    .select([
      "machineAccessSessions.bytesIn",
      "machineAccessSessions.bytesOut",
      "machineAccessSessions.callerMachineName",
      "machineAccessSessions.endReason",
      "machineAccessSessions.endedAt",
      "machineAccessSessions.id",
      "machineAccessSessions.requestedBy",
      "machineAccessSessions.runId",
      "machineAccessSessions.startedAt",
      "machineAccessSessions.threadId",
      "machineAccessSessions.threadTitle",
    ]);
}

function shellSessionSummary(row: {
  readonly bytesIn: string;
  readonly bytesOut: string;
  readonly callerMachineName: string;
  readonly id: ShellSessionId;
  readonly requestedBy: UserId;
  readonly runId: RunId;
  readonly startedAt: Date;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
}): ShellSessionSummary {
  return {
    bytesIn: safeByteCount(row.bytesIn),
    bytesOut: safeByteCount(row.bytesOut),
    callerMachineName: row.callerMachineName,
    id: row.id,
    requestedBy: row.requestedBy,
    runId: row.runId,
    startedAt: row.startedAt.toISOString(),
    threadId: row.threadId,
    threadTitle: row.threadTitle,
  };
}

function safeByteCount(value: string): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : Number.MAX_SAFE_INTEGER;
}

/** A history page is bounded by serialized size as well as its item count. */
const machineAccessHistoryMaxBytes = 16 * 1_024 * 1_024;

function serializedByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** `(started_at, id)` is the only ordering the history index can page on. */
function encodeShellHistoryCursor(cursor: {
  readonly id: ShellSessionId;
  readonly startedAt: Date;
}): string {
  return Buffer.from(JSON.stringify([cursor.startedAt.toISOString(), cursor.id]), "utf8").toString(
    "base64url",
  );
}

function decodeShellHistoryCursor(cursor: string): {
  readonly id: ShellSessionId;
  readonly startedAt: Date;
} {
  const invalid = new OpensteerError({
    code: "bad_request",
    message: "Machine access history cursor is invalid",
  });
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw invalid;
  }
  if (!Array.isArray(decoded) || decoded.length !== 2) throw invalid;
  const startedAt = typeof decoded[0] === "string" ? Date.parse(decoded[0]) : Number.NaN;
  const id = ShellSessionIdSchema.safeParse(decoded[1]);
  if (!Number.isFinite(startedAt) || !id.success) throw invalid;
  return { id: id.data, startedAt: new Date(startedAt) };
}

/**
 * Replaces the access policy, but only over the revision the editor read.
 *
 * The comparison is part of the write rather than a check before it: two
 * people with the page open would otherwise each read the same revision and
 * each believe they had saved. A conflict changes nothing at all, which is
 * what lets the caller leave live sessions alone.
 *
 * Management, the owner-reach rule and the idempotency record are all decided
 * inside this one transaction, because each of them is a statement about the
 * row being written: a machine whose owner disappeared between the check and
 * the write must not end up admitting "its owner's agents" and nobody, and a
 * retried click must return the revision the first one produced rather than
 * bumping a second.
 */
export async function updateMachineAccessPolicy(
  database: Kysely<DatabaseSchema>,
  input: Omit<Parameters<typeof updateDeviceAccessPolicy>[1], "deviceId" | "legacyRunnerId"> & {
    readonly runnerId: RunnerId;
  },
) {
  const deviceId = await requireSelfDeviceId(database, input.runnerId);
  return updateDeviceAccessPolicy(database, { ...input, deviceId, legacyRunnerId: input.runnerId });
}

export async function updateDeviceAccessPolicy(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly allowDeployment: boolean;
    readonly expectedRevision: number;
    readonly idempotency?: { readonly key: string; readonly requestedBy: UserId };
    readonly ownerId: UserId;
    readonly policy: MachineAccessPolicy;
    readonly deviceId: DeviceId;
    readonly legacyRunnerId?: RunnerId;
    readonly requestReview?: { readonly requestId: RequestId; readonly revision: string };
    /**
     * Called inside this transaction, against the stored policy at the revision this write
     * commits against, when the change lets agents use more than it does; throws to refuse
     * (the presence rule). A change that only narrows never calls it.
     */
    readonly widens?: (tx: Kysely<DatabaseSchema>) => Promise<void>;
  },
): Promise<
  | { readonly outcome: "conflict"; readonly replayed: boolean }
  | {
      readonly outcome: "updated";
      readonly replayed: boolean;
      readonly revision: number;
      readonly fulfilledRequestIds: readonly RequestId[];
      readonly effects?: import("./access-rule-store.js").DeviceAccessEffects;
      readonly changed: {
        readonly shell: boolean;
        readonly browser: boolean;
        readonly apps: boolean;
        readonly agents: boolean;
      };
    }
> {
  const request = {
    expectedRevision: input.expectedRevision,
    policy: input.policy,
    ...(input.requestReview ? { requestReview: input.requestReview } : {}),
    ...(input.legacyRunnerId ? { runnerId: input.legacyRunnerId } : { deviceId: input.deviceId }),
  };
  return commitPersonalMutation(database, async (transaction, mutation) => {
    if (input.idempotency) {
      const { key, requestedBy } = input.idempotency;
      await lockCommandIdempotency(transaction, requestedBy, key);
      const existing = await findCommandByIdempotency(transaction, requestedBy, key);
      if (existing) {
        const stored = machineAccessCommandPayload(existing, "machine.access.update", key);
        if (!isDeepStrictEqual(stored.request, request)) throw idempotencyConflict(key);
        // Said as well as answered. A replay committed nothing: the caller
        // reads the same outcome, but anything the first commit set in
        // motion — live sessions closed because the policy they opened under
        // is gone — must not happen a second time to sessions that started
        // after it and are running under the policy this replay describes.
        const result = stored.result as
          | { readonly outcome: "conflict" }
          | { readonly outcome: "updated"; readonly revision: number };
        return result.outcome === "conflict"
          ? { ...result, replayed: true }
          : { ...result, changed: noPolicyChanges, fulfilledRequestIds: [], replayed: true };
      }
    }
    const stored = await transaction
      .selectFrom("devices")
      .select(["accessPolicy", "accessPolicyRevision", "kind", "ownerKind"])
      .where("id", "=", input.deviceId)
      .where("removedAt", "is", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
    const ownership = await deviceOwnershipIn(transaction, input.deviceId);
    if (!ownership || !machineIsManagedBy(ownership, input.ownerId)) {
      throw new OpensteerError({ code: "not_found", message: "Active computer not found" });
    }
    // "My agents" has to name somebody. A Deployment-owned machine normally
    // names nobody, so saving owner reach on one would publish a setting that
    // admits no Run at all and reads as if it admitted the person looking.
    if (input.policy.reach === "owner" && ownership.effectiveOwner === null) {
      throw new OpensteerError({
        code: "bad_request",
        message:
          "This computer belongs to the Deployment rather than to a person, so it cannot be limited to its owner's agents.",
      });
    }
    if (!stored)
      throw new OpensteerError({ code: "not_found", message: "Active computer not found" });
    // A main computer's policy always holds `mainComputerPolicyFixed`.
    const mainRefusal = stored.kind === "home" ? mainComputerPolicyRefusal(input.policy) : null;
    if (mainRefusal) throw new OpensteerError({ code: "bad_request", message: mainRefusal });
    const previous = deviceAllowed(stored.accessPolicy);
    const keepAwakeWhilePluggedIn =
      input.policy.keepAwakeWhilePluggedIn ?? stored.accessPolicy.keepAwakeWhilePluggedIn;
    const edited = {
      ...input.policy,
      use: stored.kind === "home" ? true : (input.policy.use ?? previous.use),
      browser: input.policy.browser ?? previous.browser,
      apps: input.policy.apps ?? previous.apps,
      agents: input.policy.agents ?? previous.agents,
      ...(keepAwakeWhilePluggedIn !== undefined ? { keepAwakeWhilePluggedIn } : {}),
    };
    const policy = compileDevicePolicy({
      ...edited,
      main: stored.kind === "home",
      ...deviceRulesAfterPolicyEdit(
        { ...stored.accessPolicy, rules: deviceRules(stored.accessPolicy) },
        edited,
      ),
    });
    if (input.requestReview) {
      const request = await transaction
        .selectFrom("requests")
        .selectAll()
        .where("id", "=", input.requestReview.requestId)
        .where("requestedBy", "=", input.ownerId)
        .where("status", "=", "pending")
        .executeTakeFirst();
      if (
        request?.payload.kind !== "device.access" ||
        request.payload.machineId !== input.deviceId ||
        !isDevicePolicyCapability(request.payload.access) ||
        !deviceAccess(policy)[request.payload.access]
      )
        throw new OpensteerError({
          code: "conflict",
          message: "The device Request is unavailable",
        });
      assertRequestRevision(request, input.requestReview.revision);
    }
    const self = await transaction
      .selectFrom("deviceDrivers")
      .select("runnerId")
      .where("deviceId", "=", input.deviceId)
      .where("role", "=", "self")
      .where("detachedAt", "is", null)
      .executeTakeFirst();
    if (
      !self &&
      (deviceAllowed(policy).browser ||
        policy.reach !== "nobody" ||
        policy.commands ||
        policy.forwarding ||
        policy.shares.length > 0)
    )
      throw new OpensteerError({
        code: "bad_request",
        message: "This device supports Apps access only",
      });
    const {
      use: _oldUse,
      browser: _oldBrowser,
      apps: _oldApps,
      agents: _oldAgents,
      keepAwakeWhilePluggedIn: _oldKeepAwake,
      ...oldShell
    } = policyView(stored.accessPolicy);
    const {
      use: _use,
      browser: _browser,
      apps: _apps,
      agents: _agents,
      keepAwakeWhilePluggedIn: _keepAwake,
      ...newShell
    } = policyView(policy);
    const before = deviceAccess(stored.accessPolicy);
    const after = deviceAccess(policy);
    const changed = {
      // Effective access: the master switch moves every capability with it.
      shell: !isDeepStrictEqual(oldShell, newShell) || before.files !== after.files,
      browser: before.browser !== after.browser,
      apps: before.apps !== after.apps,
      agents: before.agents !== after.agents,
    };
    if (
      input.widens &&
      stored.accessPolicyRevision === input.expectedRevision &&
      policyWidens(stored.accessPolicy, policy)
    )
      await input.widens(transaction);
    const updated =
      stored.accessPolicyRevision === input.expectedRevision
        ? await compileDeviceAccess(transaction, input.deviceId, { policy, forceRevision: true })
        : null;
    const result = updated
      ? { outcome: "updated" as const, revision: updated.revision, changed }
      : { outcome: "conflict" as const };
    if (updated) {
      mutation.bumpResource("machine");
      if (changed.browser) {
        mutation.bumpResource("browser-availability");
        mutation.bumpResource("browser-placement");
      }
      // Whether each computer runs tasks is read with the places tasks run, and its watches start
      // or stop with it.
      if (changed.agents) {
        mutation.bumpResource("environment");
        if (self) {
          const environments = await transaction
            .selectFrom("executionEnvironments")
            .select("id")
            .where("runnerId", "=", self.runnerId)
            .execute();
          for (const { id } of environments)
            mutation.react({ type: "watchesChanged", environmentId: id });
        }
      }
    }
    if (input.idempotency) {
      await recordMachineAccessCommand(transaction, {
        idempotency: input.idempotency,
        request,
        result,
        type: "machine.access.update",
      });
    }
    return result.outcome === "updated"
      ? {
          ...result,
          replayed: false,
          effects: { before: stored.accessPolicy, after: policy, narrowed: updated!.narrowed },
          fulfilledRequestIds: await fulfillDeviceAccessRequestsInTransaction(
            transaction,
            input.deviceId,
            policy,
          ),
        }
      : { ...result, replayed: false };
  });
}

/**
 * Whose Threads `reach: "owner"` admits.
 *
 * A user-owned machine names its person directly. The Personal main machine
 * is owned by the Deployment and has no `owner_user_id`, so its effective
 * owner is the person who established the Deployment — otherwise the one
 * computer a Personal user always has could never be reached from a Run.
 */
export async function effectiveMachineOwner(
  database: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
): Promise<MachineOwnershipRecord | null> {
  return machineOwnershipIn(database, runnerId);
}

/**
 * The same answer for a page of computers at once.
 *
 * The Machines list needs it for every row it may offer access controls for,
 * and asking per row would run the Deployment-shape and owner lookups once
 * per machine to reach the same two facts.
 */
export async function effectiveMachineOwners(
  database: Kysely<DatabaseSchema>,
  runnerIds: readonly RunnerId[],
): Promise<ReadonlyMap<RunnerId, MachineOwnershipRecord>> {
  const owners = new Map<RunnerId, MachineOwnershipRecord>();
  if (runnerIds.length === 0) return owners;
  const runners = await database
    .selectFrom("runners")
    .select(["id", "kind", "ownerKind", "ownerUserId"])
    .where("id", "in", [...runnerIds])
    .where("revokedAt", "is", null)
    .execute();
  let personalOwner: UserId | null | undefined;
  const deploymentIsPersonal = await isPersonalDeployment(database);
  for (const runner of runners) {
    if (runner.ownerKind === "user") {
      owners.set(runner.id, { effectiveOwner: runner.ownerUserId, ownerKind: "user" });
      continue;
    }
    if (
      !runnerRunsItsDeployment({
        deploymentIsPersonal,
        ownerKind: runner.ownerKind,
        runnerKind: runner.kind,
      })
    ) {
      owners.set(runner.id, { effectiveOwner: null, ownerKind: "deployment" });
      continue;
    }
    personalOwner ??= await personalDeploymentOwner(database);
    owners.set(runner.id, { effectiveOwner: personalOwner, ownerKind: "deployment" });
  }
  return owners;
}

/** Resolve a live device against the owner admitted for this operation. */
export function effectiveDeviceOwner(
  row: {
    ownerKind: MachineOwnershipRecord["ownerKind"];
    ownerUserId: UserId | null;
    kind: DeviceKind;
  },
  personalOwner: UserId | null,
) {
  return row.ownerKind === "user" ? row.ownerUserId : row.kind === "home" ? personalOwner : null;
}

export async function effectiveDeviceOwners(
  database: Kysely<DatabaseSchema>,
  ids: readonly DeviceId[],
): Promise<ReadonlyMap<DeviceId, MachineOwnershipRecord>> {
  const result = new Map<DeviceId, MachineOwnershipRecord>();
  if (!ids.length) return result;
  const rows = await database
    .selectFrom("devices")
    .select(["id", "ownerKind", "ownerUserId", "kind"])
    .where("id", "in", [...ids])
    .where("removedAt", "is", null)
    .execute();
  const owner = rows.some((row) => row.kind === "home")
    ? await personalDeploymentOwner(database)
    : null;
  for (const row of rows)
    result.set(row.id, {
      ownerKind: row.ownerKind,
      effectiveOwner: effectiveDeviceOwner(row, owner),
    });
  return result;
}

/**
 * The whole session row, for resolving a Stop or a history read to its
 * machine and authorizing it — even for a session that has already ended. An
 * unknown id returns null and discloses nothing.
 */
export async function getShellSession(
  database: Kysely<DatabaseSchema>,
  sessionId: ShellSessionId,
): Promise<ShellSessionRecord | null> {
  const session = await database
    .selectFrom("machineAccessSessions")
    .select(["endedAt", "id", "requestedBy", "runnerId", "startedAt", "state"])
    .where("id", "=", sessionId)
    .executeTakeFirst();
  if (!session) return null;
  return {
    endedAt: session.endedAt,
    id: session.id,
    requestedBy: session.requestedBy,
    runnerId: session.runnerId,
    startedAt: session.startedAt,
    state: session.state,
  };
}

/**
 * One computer as a connect target names it, whoever is asking.
 *
 * Admission has to explain a refusal in a sentence that names the machine, so
 * it needs the name and the descriptor even when reach denies the caller —
 * which is exactly what the reach query withholds. This is not a viewer's
 * inventory read either: it discloses nothing but what a refusal already
 * says, and only to a Run that named the id.
 */
export async function getMachineAccessTarget(
  database: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
): Promise<MachineAccessTargetRecord | null> {
  const runner = await database
    .selectFrom("runners")
    .innerJoin("deviceDrivers", "deviceDrivers.runnerId", "runners.id")
    .innerJoin("devices", "devices.id", "deviceDrivers.deviceId")
    .where("deviceDrivers.role", "=", "self")
    .where("deviceDrivers.detachedAt", "is", null)
    .where("devices.removedAt", "is", null)
    .select([
      "devices.accessPolicy",
      "devices.accessPolicyRevision",
      "lastSeenAt",
      "moduleDescriptors",
      "devices.name",
    ])
    .where("runners.id", "=", runnerId)
    .where("revokedAt", "is", null)
    .executeTakeFirst();
  if (!runner) return null;
  return {
    lastSeenAt: runner.lastSeenAt,
    name: runner.name,
    policy: policyView(runner.accessPolicy),
    revision: runner.accessPolicyRevision,
    shell: runner.moduleDescriptors.shell ?? null,
  };
}

/**
 * Every computer this person's Runs may reach over SSH.
 *
 * Deliberately not a filter over `listRunners`: that is a viewer's inventory
 * of the machines they administer, and reach is a different question with a
 * different answer — a Deployment-reachable machine belongs in this list for
 * someone who can see nothing else about it.
 */
export async function listReachableMachines(
  database: Kysely<DatabaseSchema>,
  userId: UserId,
  callerRunnerId: RunnerId,
): Promise<readonly ReachableMachineRecord[]> {
  const personalOwner = (await isPersonalDeployment(database))
    ? await personalDeploymentOwner(database)
    : null;
  const rows = await database
    .selectFrom("runners")
    .innerJoin("deviceDrivers", "deviceDrivers.runnerId", "runners.id")
    .innerJoin("devices", "devices.id", "deviceDrivers.deviceId")
    .where("deviceDrivers.role", "=", "self")
    .where("deviceDrivers.detachedAt", "is", null)
    .where("devices.removedAt", "is", null)
    .select([
      "devices.accessPolicy",
      "devices.id as deviceId",
      "devices.kind as deviceKind",
      "runners.id",
      "lastSeenAt",
      "moduleDescriptors",
      "devices.name",
    ])
    .where("revokedAt", "is", null)
    // A Run never reaches the machine it runs on over SSH.
    .where("runners.id", "!=", callerRunnerId)
    .where(sql<boolean>`module_descriptors ? 'shell'`)
    .where(sql<boolean>`allowed_modules ? 'shell'`)
    .where((expression) =>
      expression.or([
        expression(sql<string>`devices.access_policy ->> 'reach'`, "=", "deployment"),
        expression.and([
          expression(sql<string>`devices.access_policy ->> 'reach'`, "=", "owner"),
          expression.or([
            expression.and([
              expression("devices.ownerKind", "=", "user"),
              expression("devices.ownerUserId", "=", userId),
            ]),
            ...(personalOwner === userId
              ? [
                  expression.and([
                    expression("devices.kind", "=", "home"),
                    expression("devices.ownerKind", "=", "deployment"),
                    expression("devices.ownerUserId", "is", null),
                  ]),
                ]
              : []),
          ]),
        ]),
      ]),
    )
    // By name, with the id breaking ties: the budget keeps the first entries
    // it can fit, and which machines a Run can see should be decided the way
    // a person reads the list rather than by how their ids happened to sort.
    .orderBy("devices.name", "asc")
    .orderBy("runners.id", "asc")
    .execute();
  return rows.flatMap((row) => {
    const shell = row.moduleDescriptors.shell;
    // The filter above reads the raw descriptor; this is the parsed one.
    if (!shell) return [];
    // Files, as the one rule reads it: "Let agents use this device" off reaches nothing there.
    if (!deviceSwitchAdmits(row.accessPolicy, "files")) return [];
    return [
      {
        commands: row.accessPolicy.commands,
        deviceId: row.deviceId,
        deviceKind: row.deviceKind,
        forwarding: row.accessPolicy.forwarding,
        fullDiskAccess: shell.fullDiskAccess ?? null,
        hostPublicKey: shell.hostPublicKey,
        lastSeenAt: row.lastSeenAt,
        name: row.name,
        platform: shell.platform,
        runnerId: row.id,
        shares: row.accessPolicy.shares,
      },
    ];
  });
}

/**
 * A shell's target stream as it is stored and compared: exactly the fence's fields, so the
 * stored value and a receipt's stream are equal as JSON whatever else either object carries.
 */
export function shellTargetFence(fence: RunnerAuxiliaryFrameFence): RunnerAuxiliaryFrameFence {
  return {
    auxiliaryStreamId: fence.auxiliaryStreamId,
    bootId: fence.bootId,
    connectionGeneration: fence.connectionGeneration,
    connectionId: fence.connectionId,
    connectionLeaseId: fence.connectionLeaseId,
    module: fence.module,
    runnerId: fence.runnerId,
  };
}

/** The connection a shell's Run works for, as its admission read it. */
export interface ShellConnectionWitness {
  readonly connectionId: string;
  readonly grantRevision: number;
  readonly mode: ThreadAccessMode;
}

/**
 * Writes the session down before the target is asked to serve it, so a Host
 * that dies during the open still has a row it can end on its next start.
 *
 * A session a connected agent's Run opens is, in the same statement, an attempt in that
 * connection's Disconnect set (rule 3): the connection row is held (the lock Disconnect's revoke
 * takes), it must be live and still at the grant the admission read, and the row names the
 * target's exact stream. A revoke that committed first refuses it here, so no open frame is
 * ever sent for it; one that commits after finds the row and waits for its evidence.
 * `connection` is what the caller's admission read: `null` for your own agents (nothing more is
 * read or locked), absent when the caller did not read it (the Run's own row says then).
 */
export async function reserveShellSession(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly callerMachineName: string;
    readonly callerRunnerId: RunnerId;
    readonly connection?: ShellConnectionWitness | null;
    readonly policyRevision: number;
    readonly requestedBy: UserId;
    readonly runId: RunId;
    readonly runnerId: RunnerId;
    readonly sessionId: ShellSessionId;
    readonly startedAt: Date;
    /** The target's `shell` stream the open frame will be sent on. */
    readonly targetFence?: RunnerAuxiliaryFrameFence;
    readonly threadId: ThreadId;
    readonly threadTitle: string;
  },
): Promise<void> {
  await commitPersonalMutation(database, async (tx, mutation) => {
    let witness: {
      readonly connectionId: string | null;
      readonly admittedGrantRevision: number | null;
      readonly admittedAccessMode: ThreadAccessMode | null;
    } = { connectionId: null, admittedGrantRevision: null, admittedAccessMode: null };
    const lineage =
      input.connection === undefined
        ? await tx
            .selectFrom("runs")
            .select(["connectionId", "admittedAccessMode"])
            .where("id", "=", input.runId)
            .executeTakeFirst()
            .then((run) =>
              run?.connectionId
                ? { connectionId: run.connectionId, mode: run.admittedAccessMode }
                : null,
            )
        : input.connection;
    if (lineage) {
      const connection = await tx
        .selectFrom("agentConnections")
        .select(["grantRevision", liveConnection().as("live")])
        .where("id", "=", lineage.connectionId)
        .forShare()
        .executeTakeFirst();
      if (
        !connection?.live ||
        ("grantRevision" in lineage && connection.grantRevision !== lineage.grantRevision)
      )
        throw new OpensteerError({ code: "forbidden", message: lineageEndedMessage });
      witness = {
        connectionId: lineage.connectionId,
        admittedGrantRevision: connection.grantRevision,
        admittedAccessMode: lineage.mode ?? null,
      };
    }
    await tx
      .insertInto("machineAccessSessions")
      .values({
        bytesIn: 0,
        bytesOut: 0,
        callerMachineName: input.callerMachineName,
        callerRunnerId: input.callerRunnerId,
        endReason: null,
        endedAt: null,
        id: input.sessionId,
        policyRevision: input.policyRevision,
        requestedBy: input.requestedBy,
        runId: input.runId,
        runnerId: input.runnerId,
        startedAt: input.startedAt,
        state: "pending",
        threadId: input.threadId,
        threadTitle: input.threadTitle,
        ...witness,
        ...(input.targetFence
          ? { targetFence: jsonValue(shellTargetFence(input.targetFence)) }
          : {}),
      })
      .executeTakeFirstOrThrow();
    mutation.bumpResource("machine");
  });
}

/**
 * What ends a connection's shell attempt, from the one stream that can say so: the target's
 * close receipt (or its refusal before it started anything) on the exact stream the open was
 * sent on, or the loss of that stream, after which nothing it says can arrive. A receipt on any
 * other stream proves nothing and changes nothing. The first evidence stays.
 */
export async function recordShellTargetEvidence(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly fence: RunnerAuxiliaryFrameFence;
    /** The sessions the stream spoke for: one receipt, or every one it carried when lost. */
    readonly sessionIds: readonly ShellSessionId[];
    readonly contactLost: boolean;
  },
): Promise<number> {
  if (input.sessionIds.length === 0) return 0;
  const now = new Date();
  const result = await database
    .updateTable("machineAccessSessions")
    .set({ terminalEvidenceAt: now, contactLostAt: input.contactLost ? now : null })
    .where("runnerId", "=", input.fence.runnerId)
    .where("id", "in", [...input.sessionIds])
    .where("connectionId", "is not", null)
    .where("terminalEvidenceAt", "is", null)
    .where(sql<boolean>`target_fence = ${JSON.stringify(shellTargetFence(input.fence))}::jsonb`)
    .executeTakeFirst();
  return Number(result.numUpdatedRows);
}

/** Promotes a paired session; a session that already ended stays ended. */
export async function activateShellSession(
  database: Kysely<DatabaseSchema>,
  sessionId: ShellSessionId,
): Promise<boolean> {
  return commitPersonalMutation(database, async (tx, mutation) => {
    const result = await tx
      .updateTable("machineAccessSessions")
      .set({ state: "active" })
      .where("id", "=", sessionId)
      .where("state", "=", "pending")
      .where("endedAt", "is", null)
      .executeTakeFirst();
    if (result.numUpdatedRows === 1n) mutation.bumpResource("machine");
    return result.numUpdatedRows === 1n;
  });
}

/**
 * Ends one session and reports whether this call is the one that ended it.
 *
 * The first terminal call wins: every path to the end of a session races the
 * others, and the one that arrived first is the true story. It writes the
 * final absolute byte counters once — the caller passes the totals it saw —
 * and a duplicate call changes neither the reason nor the counters, so an
 * idempotent Stop is safe to fire from more than one place.
 */
export async function endShellSession(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly bytesIn?: number;
    readonly bytesOut?: number;
    readonly endedAt?: Date;
    /** A Stop the person may click twice; the second click reports the first. */
    readonly idempotency?: ShellStopIdempotency;
    /**
     * The open frame was never sent, so the target never had it: that is the attempt's evidence
     * (it never left the Home), written with the end.
     */
    readonly neverSent?: boolean;
    readonly reason: ShellCloseReason;
    readonly sessionId: ShellSessionId;
  },
): Promise<{ readonly ended: boolean }> {
  const request = { sessionId: input.sessionId };
  return commitPersonalMutation(database, async (transaction, mutation) => {
    if (input.idempotency) {
      const { key, requestedBy } = input.idempotency;
      await lockCommandIdempotency(transaction, requestedBy, key);
      // An agent's Stop is admitted where it commits, under its own key (AD3).
      await input.idempotency.admit?.(transaction);
      const existing = await findCommandByIdempotency(transaction, requestedBy, key);
      if (existing) {
        const stored = machineAccessCommandPayload(existing, "machine.access.session.stop", key);
        if (!isDeepStrictEqual(stored.request, request)) throw idempotencyConflict(key);
        // The recorded answer, and no second closure: the session this key
        // ended is already ended, and saying `false` now would tell the
        // person their click did nothing.
        return stored.result as { readonly ended: boolean };
      }
    }
    const session = await transaction
      .selectFrom("machineAccessSessions")
      .select(["endedAt", "id"])
      .where("id", "=", input.sessionId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    const ended = Boolean(session) && session?.endedAt === null;
    if (ended) {
      await transaction
        .updateTable("machineAccessSessions")
        .set({
          bytesIn: input.bytesIn ?? 0,
          bytesOut: input.bytesOut ?? 0,
          endReason: input.reason,
          endedAt: input.endedAt ?? new Date(),
          state: "ended",
          ...(input.neverSent
            ? { terminalEvidenceAt: sql<Date>`coalesce(terminal_evidence_at, now())` }
            : {}),
        })
        .where("id", "=", input.sessionId)
        .where("endedAt", "is", null)
        .executeTakeFirstOrThrow();
      mutation.bumpResource("machine");
    }
    if (input.idempotency) {
      await recordMachineAccessCommand(transaction, {
        idempotency: input.idempotency,
        request,
        result: { ended },
        type: "machine.access.session.stop",
      });
    }
    return { ended };
  });
}

/**
 * No session survives a Host epoch, so every open row ends at startup. A connection's shell the
 * last Host did not see end on its target is settled by its Disconnect: the stream it was opened
 * on went with that process, so this Home's stop finds no such stream and records contact lost.
 */
export async function endAllOpenShellSessions(
  database: Kysely<DatabaseSchema>,
  reason: ShellCloseReason,
): Promise<number> {
  const result = await database
    .updateTable("machineAccessSessions")
    .set({ endReason: reason, endedAt: new Date(), state: "ended" })
    .where("endedAt", "is", null)
    .executeTakeFirst();
  return Number(result.numUpdatedRows);
}

/**
 * Appends audited requests up to the cap, then one marker saying the rest
 * were dropped. A session that floods its own history must not be able to
 * push another machine's out of the table.
 */
export async function appendShellEvents(
  database: Kysely<DatabaseSchema>,
  sessionId: ShellSessionId,
  events: readonly { readonly at: Date; readonly event: ShellAuditEvent }[],
): Promise<number> {
  if (events.length === 0) return 0;
  return withDatabaseTransaction(database, async (transaction) => {
    const existing = await transaction
      .selectFrom("machineAccessEvents")
      .select((expression) => expression.fn.countAll<string>().as("count"))
      .where("sessionId", "=", sessionId)
      .executeTakeFirstOrThrow();
    const stored = Number(existing.count);
    if (stored > shellAuditEventCap) return 0;
    const room = shellAuditEventCap - stored;
    const admitted = events.slice(0, room).map((entry) => ({
      at: entry.at,
      event: jsonValue(entry.event),
      sessionId,
    }));
    const truncated =
      events.length > room
        ? [
            {
              at: events[room]?.at ?? new Date(),
              event: jsonValue<ShellAuditEvent>({ kind: "truncated" }),
              sessionId,
            },
          ]
        : [];
    const rows = [...admitted, ...truncated];
    if (rows.length === 0) return 0;
    await transaction.insertInto("machineAccessEvents").values(rows).execute();
    return admitted.length;
  });
}

/** The sessions open on one computer right now, newest first. */
export async function listActiveShellSessions(
  database: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
): Promise<readonly ShellSessionSummary[]> {
  const rows = await shellSessionsWithCaller(database)
    .where("machineAccessSessions.runnerId", "=", runnerId)
    .where("endedAt", "is", null)
    .orderBy("startedAt", "desc")
    .orderBy("machineAccessSessions.id", "desc")
    .limit(machineAccessMaxActiveSessions)
    .execute();
  return rows.map(shellSessionSummary);
}

/**
 * One page of a computer's session history, newest first, each session with
 * the requests it was audited making.
 */
export async function listShellHistory(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly before?: string;
    readonly limit: number;
    readonly runnerId: RunnerId;
  },
): Promise<{
  readonly nextCursor: string | null;
  readonly sessions: readonly ShellSessionHistoryRecord[];
}> {
  if (
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > machineAccessHistoryMaxSessions
  ) {
    throw new OpensteerError({
      code: "bad_request",
      message: "Machine access history page limit is invalid",
    });
  }
  const cursor = input.before ? decodeShellHistoryCursor(input.before) : null;
  let query = shellSessionsWithCaller(database).where(
    "machineAccessSessions.runnerId",
    "=",
    input.runnerId,
  );
  if (cursor) {
    query = query.where((expression) =>
      expression.or([
        expression("startedAt", "<", cursor.startedAt),
        expression.and([
          expression("startedAt", "=", cursor.startedAt),
          expression("machineAccessSessions.id", "<", cursor.id),
        ]),
      ]),
    );
  }
  const rows = await query
    .orderBy("startedAt", "desc")
    .orderBy("machineAccessSessions.id", "desc")
    .limit(input.limit + 1)
    .execute();
  const page = rows.slice(0, input.limit);
  const sessionIds = page.map((row) => row.id);
  const events =
    sessionIds.length === 0
      ? []
      : await database
          .selectFrom("machineAccessEvents")
          .select(["event", "sessionId"])
          .where("sessionId", "in", sessionIds)
          .orderBy("sessionId", "asc")
          .orderBy("id", "asc")
          .execute();
  const eventsBySession = new Map<ShellSessionId, ShellAuditEvent[]>();
  for (const row of events) {
    const list = eventsBySession.get(row.sessionId) ?? [];
    list.push(row.event);
    eventsBySession.set(row.sessionId, list);
  }
  const sessions = page.map((row) => ({
    ...shellSessionSummary(row),
    endReason: row.endReason,
    endedAt: row.endedAt,
    events: eventsBySession.get(row.id) ?? [],
  }));
  // A machine that flooded its audit could otherwise return dozens of
  // thousand-event sessions in one page. Trim from the end until the page is
  // under the response cap and re-point the cursor so the client fetches the
  // dropped sessions next. A single session always fits (≤ 1,001 × 8 KiB).
  let hasMore = rows.length > input.limit;
  while (sessions.length > 1 && serializedByteLength(sessions) > machineAccessHistoryMaxBytes) {
    sessions.pop();
    hasMore = true;
  }
  const last = sessions.at(-1);
  return {
    nextCursor:
      hasMore && last
        ? encodeShellHistoryCursor({ id: last.id, startedAt: new Date(last.startedAt) })
        : null,
    sessions,
  };
}

async function isPersonalDeployment(database: Kysely<DatabaseSchema>): Promise<boolean> {
  const deployment = await database
    .selectFrom("deployments")
    .select("deploymentShape")
    .where("singletonKey", "=", "primary")
    .executeTakeFirst();
  return deployment !== undefined;
}

/** A Personal Deployment has exactly one established owner. */
function personalDeploymentOwnerQuery(database: Kysely<DatabaseSchema>) {
  return database
    .selectFrom("deployments")
    .leftJoinLateral(
      (eb) =>
        eb
          .selectFrom("users")
          .select(["users.id", "users.disabledAt"])
          .orderBy("users.createdAt", "asc")
          // Every read of "the first user" breaks a tie the same way.
          .orderBy("users.id", "asc")
          .limit(1)
          .as("owner"),
      (join) => join.onTrue(),
    )
    .select([
      "deployments.deploymentShape",
      "owner.id as ownerId",
      "owner.disabledAt as ownerDisabledAt",
    ])
    .where("deployments.singletonKey", "=", "primary");
}

function activePersonalDeploymentOwner(
  row:
    | (Pick<DeploymentRow, "deploymentShape"> & {
        ownerId: UserId | null;
        ownerDisabledAt: Date | null;
      })
    | undefined,
): UserId | null {
  if (!row) return null;
  return row.ownerId && row.ownerDisabledAt === null ? row.ownerId : null;
}

export async function personalDeploymentOwner(
  database: Kysely<DatabaseSchema>,
): Promise<UserId | null> {
  return activePersonalDeploymentOwner(
    await personalDeploymentOwnerQuery(database).executeTakeFirst(),
  );
}

export async function personalShellSessionState(
  database: Kysely<DatabaseSchema>,
  viewerId: UserId,
) {
  const row = await personalDeploymentOwnerQuery(database)
    .select((eb) =>
      eb
        .exists(
          eb
            .selectFrom("personalSettings")
            .select("singletonKey")
            .where("singletonKey", "=", "personal"),
        )
        .as("opened"),
    )
    .executeTakeFirst();
  return {
    opened: Boolean(row?.opened),
    role:
      activePersonalDeploymentOwner(row) === viewerId ? ("owner" as const) : ("member" as const),
  };
}
