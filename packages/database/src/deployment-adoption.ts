import { forgetServicesInTransaction } from "./kept-service-store.js";
import { lockDeviceAccess, lockDevices } from "./device-access-lock.js";
import {
  ExecutionPreferencesSchema,
  harnessUsageLimitFailureCode,
  OpensteerError,
  runTerminationUnprovenCode,
  type DeploymentId,
  type DeploymentShape,
  type EnvironmentId,
  type HostInstanceId,
  type RunnerId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import {
  compileDeviceAccess,
  computerRows,
  deviceRules,
  savedThingEdit,
} from "./device-access-compiler.js";
import { homeBrowserEnrollmentPrefix, type StoredDevicePolicy } from "@opensteer/protocol";
import { TriggerSourceSchema } from "@opensteer/triggers";
import { sql, type Kysely, type Selectable, type Transaction } from "kysely";
import { deleteAgentAccessNotices } from "./agent-access-notices.js";
import { settleOrphanedAgentOperations } from "./agent-work-store.js";
import { recordAutomationFailure } from "./automation-failure-store.js";
import { recoverCommandAttempts } from "./command-attempts.js";
import { markSteerUnknown } from "./command-store.js";
import { withDatabaseTransaction } from "./connection.js";
import { classifySelfDevice } from "./device-inventory-store.js";
import { endAllOpenShellSessions, personalDeploymentOwner } from "./machine-store.js";
import { clearInputLease, queuesPausedByRetiredEngine } from "./waiting-inputs.js";
import { keepEveryFile } from "./withdrawn-files.js";
import { markFollowingTasks } from "./following-work.js";
import { ensureQueuedRun, enqueueThreadInputInTransaction, reportsForRun } from "./thread-inbox.js";
import { commitPersonalMutation, repairPersonalStateInMigration } from "./personal-mutation.js";
import { drainRunFinish, finalizeRunTransaction } from "./run-finalization.js";
import {
  recoverLostRunTransaction,
  restoredHomeNotice,
  restoredRunNoteKey,
  type RestoredHome,
} from "./run-recovery.js";
import {
  livingHomeBrowsers,
  managedWorkspaceEnrollmentPrefix,
  revokeRunner,
} from "./runner-store.js";
import { removeRunnerTabs } from "./tab-store.js";
import type { DatabaseSchema } from "./schema.js";
import {
  jsonValue,
  lockThreadRow,
  threadPathLinks,
  type ChannelLinks,
} from "./store-primitives.js";
import {
  pauseScheduleOverLimit,
  pauseTriggerInTransaction,
  resumedScheduleFireAt,
} from "./trigger-store.js";

/**
 * Present only while an adoption is unfinished. It is created before anything is restored and
 * dropped in the transaction that completes the adoption, so a Host never starts on a database an
 * adoption left half done.
 */
const adoptionMarker = "deployment_adoption_in_progress";

export class DeploymentAdoptionUnfinishedError extends OpensteerError {
  constructor() {
    super({
      code: "conflict",
      message:
        "Opensteer was being moved to this computer and the move did not finish. Start the move again.",
    });
  }
}

export async function deploymentAdoptionUnfinished(
  database: Kysely<DatabaseSchema>,
): Promise<boolean> {
  const result = await sql<{
    present: boolean;
  }>`select to_regclass(${`public.${adoptionMarker}`}) is not null as present`.execute(database);
  return result.rows[0]?.present === true;
}

/** The earliest startup check: refuses a database an adoption left unfinished. */
export async function assertNoUnfinishedDeploymentAdoption(
  database: Kysely<DatabaseSchema>,
): Promise<void> {
  if (await deploymentAdoptionUnfinished(database)) throw new DeploymentAdoptionUnfinishedError();
}

/** Whether a database holds nothing of anyone's: no relation in any non-system schema. */
export async function databaseIsEmpty(database: Kysely<DatabaseSchema>): Promise<boolean> {
  const result = await sql<{ count: string }>`
    select count(*)::text as count
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
      and n.nspname not like 'pg_temp_%' and n.nspname not like 'pg_toast_temp_%'
  `.execute(database);
  const schemas = await sql<{ count: string }>`
    select count(*)::text as count from pg_namespace
    where nspname not in ('pg_catalog', 'information_schema', 'pg_toast', 'public')
      and nspname not like 'pg_temp_%' and nspname not like 'pg_toast_temp_%'
  `.execute(database);
  return result.rows[0]?.count === "0" && schemas.rows[0]?.count === "0";
}

/**
 * Marks the database as an adoption of `archiveId` in progress. Refused unless the database is
 * empty, or holds only what an unfinished adoption of this same archive left: that is discarded
 * and the adoption starts again ("resumed"). An unfinished adoption of another archive is refused.
 */
export async function beginDeploymentAdoption(
  database: Kysely<DatabaseSchema>,
  archiveId: string,
): Promise<"started" | "resumed"> {
  return withDatabaseTransaction(database, async (transaction) => {
    await sql`select pg_advisory_xact_lock(hashtextextended('opensteer-deployment-identity', 0))`.execute(
      transaction,
    );
    let resumed = false;
    if (await deploymentAdoptionUnfinished(transaction)) {
      // Read through the camel-case plugin, like every row here.
      const marker = await sql<{
        archiveId: string;
      }>`select archive_id from ${sql.table(adoptionMarker)}`.execute(transaction);
      const unfinished = marker.rows[0]?.archiveId;
      if (unfinished !== archiveId)
        throw new OpensteerError({
          code: "conflict",
          message: `A move of another archive (${unfinished ?? "unknown"}) to this computer did not finish. Adopt that archive again, or move this computer's database, Opensteer folders and credential key aside first.`,
        });
      // It was empty before; what an extension brought stays.
      await discardAdoptedObjects(transaction);
      resumed = true;
    } else if (!(await databaseIsEmpty(transaction)))
      throw new OpensteerError({
        code: "conflict",
        message: "This computer's database is not empty; move its contents aside first",
      });
    await sql`create table ${sql.table(adoptionMarker)} (archive_id text not null, started_at timestamptz not null default now())`.execute(
      transaction,
    );
    await sql`insert into ${sql.table(adoptionMarker)} (archive_id) values (${archiveId})`.execute(
      transaction,
    );
    return resumed ? "resumed" : "started";
  });
}

/**
 * What an unfinished adoption put in the database: the marker was made when the database held no
 * relation and no schema but `public`, so every relation, routine and type outside an extension,
 * and every schema but `public`, came from it. Extensions are left as they are: one that was here
 * before is not this adoption's, and a restore creates its own only if missing.
 */
async function discardAdoptedObjects(transaction: Transaction<DatabaseSchema>): Promise<void> {
  const systemSchema = sql`n.nspname in ('pg_catalog', 'information_schema', 'pg_toast')
    or n.nspname like 'pg_temp_%' or n.nspname like 'pg_toast_temp_%'`;
  const outsideExtensions = (catalog: string, column: string) =>
    sql`not exists (select 1 from pg_depend d where d.classid = ${sql.raw(`'${catalog}'::regclass`)}
      and d.objid = ${sql.ref(column)} and d.deptype = 'e')`;
  const schemas = await sql<{ name: string }>`
    select n.nspname as name from pg_namespace n
    where not (${systemSchema}) and n.nspname <> 'public'
  `.execute(transaction);
  for (const { name } of schemas.rows)
    await sql`drop schema ${sql.id(name)} cascade`.execute(transaction);
  const relations = await sql<{ name: string; kind: string }>`
    select c.relname as name, c.relkind as kind from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
      and ${outsideExtensions("pg_class", "c.oid")}
    order by c.relkind = 'S', c.relname
  `.execute(transaction);
  // Tables first: a sequence a column owns goes with its table.
  const dropRelation: Record<string, string> = {
    r: "table",
    p: "table",
    v: "view",
    m: "materialized view",
    f: "foreign table",
    S: "sequence",
  };
  for (const { name, kind } of relations.rows)
    await sql`drop ${sql.raw(dropRelation[kind]!)} if exists ${sql.id("public", name)} cascade`.execute(
      transaction,
    );
  const routines = await sql<{ signature: string }>`
    select p.oid::regprocedure::text as signature from pg_proc p
    where p.pronamespace = 'public'::regnamespace and ${outsideExtensions("pg_proc", "p.oid")}
  `.execute(transaction);
  for (const { signature } of routines.rows)
    await sql`drop routine if exists ${sql.raw(signature)} cascade`.execute(transaction);
  const types = await sql<{ name: string }>`
    select t.typname as name from pg_type t
    where t.typnamespace = 'public'::regnamespace and t.typtype in ('e', 'd', 'r', 'm', 'c')
      and (t.typtype <> 'c' or (select c.relkind from pg_class c where c.oid = t.typrelid) = 'c')
      and ${outsideExtensions("pg_type", "t.oid")}
  `.execute(transaction);
  for (const { name } of types.rows)
    await sql`drop type if exists ${sql.id("public", name)} cascade`.execute(transaction);
}

export interface DeploymentAdoptionInput {
  readonly deploymentId: DeploymentId;
  readonly source: {
    readonly hostInstanceId: HostInstanceId;
    readonly epoch: number;
    readonly verificationKeys: readonly { readonly algorithm: "Ed25519"; readonly spki: string }[];
  };
  /** This computer's own identity and configuration, as the Host will start with them. */
  readonly target: {
    readonly hostInstanceId: HostInstanceId;
    readonly canonicalOrigin: string;
    readonly deploymentShape: DeploymentShape;
    readonly environmentId: EnvironmentId;
  };
  /** This computer is already a device of this Opensteer: its Runner becomes the main one. */
  readonly promoteRunnerId?: RunnerId;
  /**
   * The main computer here is a Cloud Computer's own Linux machine, which outlives the Home beside
   * it. One that was this Opensteer's main computer before becomes it again, in the place it had.
   */
  readonly linuxMain?: boolean;
  /**
   * Present when moving an account-managed Opensteer: the adopted Home starts with
   * no active Account credential and holds all work until it completes this transfer at the Account.
   */
  readonly completion?: {
    readonly transferId: string;
    readonly completionToken: string;
    /**
     * The epoch the Account moves this Opensteer from, as the claim said: the adopted Home takes
     * the next one.
     */
    readonly fromEpoch: number;
  };
  readonly links: ChannelLinks;
}

export interface DeploymentAdoptionReport {
  readonly epoch: number;
  readonly formerMainRunnerIds: readonly RunnerId[];
  readonly promotedRunnerId: RunnerId | null;
  readonly runsSettledUnknown: number;
  readonly commandsSettledUnknown: number;
  readonly occurrencesSettledUnknown: number;
  readonly operationsSettledUnknown: number;
  readonly commandAttemptsSettledUnknown: number;
  readonly shellSessionsEnded: number;
}

const movedMessage =
  "Opensteer moved to another computer while this was in progress. Whether it finished is unknown; something it started may still be running on its old computer.";

/**
 * Completes an adoption after the archive's database is restored and migrated: whatever the old
 * computer had in flight settles as unknown, the old main computer becomes an ordinary device,
 * this computer becomes the Deployment's Host, and the marker goes. Each step is its own
 * transaction in the database's lock order, as a Host restart settles; the marker stays until
 * the last one, so no Host starts on a database any step left unfinished. The Host then starts
 * through the unchanged `ensureDeployment` check.
 */
export async function completeDeploymentAdoption(
  database: Kysely<DatabaseSchema>,
  input: DeploymentAdoptionInput,
  now = new Date(),
): Promise<DeploymentAdoptionReport> {
  await withDatabaseTransaction(database, (transaction) => adoptedDeployment(transaction, input));
  const settled = await settleInFlightWork(
    database,
    settlementStep(database),
    {
      links: input.links,
      message: movedMessage,
      liveOperationIds: new Set(),
      adoption: input,
    },
    now,
  );
  return withDatabaseTransaction(database, async (transaction) => {
    let rebound: Omit<DeploymentAdoptionReport, keyof typeof settled> | undefined;
    // The Personal mutation fence first, as in every Personal write, then main_computer, then
    // rebind/identity, then personal_remote_account_link (strictly following databaseLockOrder).
    await repairPersonalStateInMigration(transaction, "current", async () => {
      // The old computer went on counting its feed after the archive was written (its own move's
      // last steps, at least), so no app may resume here from a place it reached there.
      await transaction
        .updateTable("clientSyncState")
        .set({ epoch: sql<string>`gen_random_uuid()` })
        .execute();
      await resetAdoptedMainComputer(transaction, input.completion, now);
      await sql`select pg_advisory_xact_lock(hashtextextended('opensteer-deployment-identity', 0))`.execute(
        transaction,
      );
      const deployment = await adoptedDeployment(transaction, input);
      const { former, report, wasOff } = await rebindMainComputer(transaction, input, now);
      const epoch = (input.completion ? input.completion.fromEpoch : deployment.epoch) + 1;
      await transaction
        .updateTable("deployments")
        .set({
          canonicalOrigin: input.target.canonicalOrigin,
          deploymentShape: jsonValue(input.target.deploymentShape),
        })
        .where("id", "=", deployment.id)
        .execute();
      await becomeNextInstance(
        transaction,
        deployment,
        {
          epoch,
          hostInstanceId: input.target.hostInstanceId,
          verificationKeys: input.source.verificationKeys,
        },
        now,
      );
      if (former && former.environmentIds.length > 0)
        await markFollowingTasks(transaction, former.environmentIds, former.agentHome);
      // Its plugins lose their Allow with the rest (`newMainComputerAccess`).
      if (wasOff)
        await transaction
          .updateTable("pluginServers")
          .set({ accessRule: null, updatedAt: now })
          .where("computerId", "=", wasOff)
          .where("accessRule", "=", "allow")
          .execute();
      if (input.completion) await awaitAccountConfirmation(transaction, now);
      await forgetOpenRemoteAccessChanges(transaction);
      rebound = { epoch, ...report };
    });
    await sql`drop table ${sql.table(adoptionMarker)}`.execute(transaction);
    return { ...settled, ...rebound! };
  });
}

/** Another Host instance goes on with this Opensteer from `next.epoch`; the one before is recorded. */
async function becomeNextInstance(
  transaction: Transaction<DatabaseSchema>,
  deployment: Selectable<DatabaseSchema["deployments"]>,
  next: {
    readonly epoch: number;
    readonly hostInstanceId: HostInstanceId;
    /** The keys of the instance before that this one doesn't have itself. */
    readonly verificationKeys: DeploymentAdoptionInput["source"]["verificationKeys"];
  },
  now: Date,
): Promise<void> {
  await transaction
    .updateTable("deployments")
    .set({
      activeHostInstanceId: next.hostInstanceId,
      epoch: next.epoch,
      lifecycle: "active",
      // The token derivation salt is kept, so a token-create retried after the move matches.
      updatedAt: now,
    })
    .where("id", "=", deployment.id)
    .execute();
  await transaction
    .insertInto("deploymentPredecessors")
    .values({
      hostInstanceId: deployment.activeHostInstanceId,
      epoch: deployment.epoch,
      verificationKeys: jsonValue(next.verificationKeys),
      supersededAt: now,
      publicOrigin: deployment.canonicalOrigin,
    })
    .execute();
}

/** The Home starts with no Account credential of the one before; completing the move installs its own. */
async function awaitAccountConfirmation(
  transaction: Transaction<DatabaseSchema>,
  now: Date,
  /** The last route number the Account knows, for a copy that never saw it. */
  published = 0,
): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended('personal-remote-access', 0))`.execute(
    transaction,
  );
  // Its address stays the same, but this computer signs it: to the Account that is another
  // route, which it takes only under a number later than the source's last.
  await transaction
    .updateTable("personalRemoteAccess")
    .set({ generation: sql`greatest(generation, ${published}) + 1`, updatedAt: now })
    .where("singletonKey", "=", "personal")
    // Reached another way or not at all, a copy still counts on after what was published since:
    // for when it uses Connect again, and for the devices and browsers that remember a number.
    .where((eb) => eb.or([eb("mode", "=", "connect"), eb("generation", "<", String(published))]))
    .execute();
  await transaction
    .updateTable("personalRemoteAccountLink")
    .set({
      hostCredential: "",
      state: "activating",
      accountOperation: null,
      updatedAt: now,
    })
    .where("singletonKey", "=", "opensteer-account")
    .execute();
}

/** A change of Remote access is for the computer it was asked on: its app carries it out, and
 * offers to try again what failed. A copy keeps only what was done, to know a repeated request. */
async function forgetOpenRemoteAccessChanges(
  transaction: Transaction<DatabaseSchema>,
): Promise<void> {
  await transaction
    .selectFrom("personalRemoteAdministration")
    .select("id")
    .where("state", "!=", "succeeded")
    .orderBy("id")
    // FOR UPDATE: the following statement deletes these rows.
    .forUpdate()
    .execute();
  await transaction
    .deleteFrom("personalRemoteAdministration")
    .where("state", "!=", "succeeded")
    .execute();
}

/** What the Account answered a Mac that goes on from the copy it kept. */
export interface KeptHomeReclaim extends NonNullable<DeploymentAdoptionInput["completion"]> {
  /** The number of the last route published to the Account, by whichever computer. */
  readonly connectGeneration: number;
}

/**
 * Inside `holdAfterRestore`: the copy a Mac kept of a Home that moved away goes on as this
 * Opensteer's next instance, after the Account's epoch, and holds all work until the Account
 * confirms `completion`, as an adopted Home does. Its key and its main computer are still its own.
 */
export async function reclaimKeptHome(
  tx: Transaction<DatabaseSchema>,
  hostInstanceId: HostInstanceId,
  completion: KeptHomeReclaim,
  now: Date,
): Promise<void> {
  const deployment = await tx
    .selectFrom("deployments")
    .selectAll()
    .where("singletonKey", "=", "primary")
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  if (
    completion.fromEpoch <= deployment.epoch ||
    deployment.activeHostInstanceId === hostInstanceId
  )
    throw new Error("This is not a copy of a Home that moved away.");
  await tx
    .updateTable("mainComputer")
    .set({
      pendingCompletionTransferId: completion.transferId,
      pendingCompletionToken: completion.completionToken,
    })
    .execute();
  await becomeNextInstance(
    tx,
    deployment,
    { epoch: completion.fromEpoch + 1, hostInstanceId, verificationKeys: [] },
    now,
  );
  await awaitAccountConfirmation(tx, now, completion.connectGeneration);
}

/** A main computer row with nothing left of the computer, or the time, its database came from. */
const clearedMainComputer = {
  leaseUntil: null,
  pausedAt: null,
  leaseTakenAt: null,
  sealedTransferId: null,
  sealedAt: null,
  supersededEpoch: null,
  supersededAt: null,
  backupStartedAt: null,
  change: null,
  stayed: null,
  pendingCompletionTransferId: null,
  pendingCompletionToken: null,
  waitingCloudComputerId: null,
  declinedCloudComputerIds: sql<readonly string[]>`'[]'::jsonb`,
};

/**
 * Clears the source computer's lease, seal, supersession, backup marks and move state from an
 * adopted database. When `completion` is given, records the durable
 * pending completion so the target Host holds all work until the Account confirms it.
 */
async function resetAdoptedMainComputer(
  transaction: Transaction<DatabaseSchema>,
  completion: DeploymentAdoptionInput["completion"],
  now: Date,
): Promise<void> {
  const cleared = {
    ...clearedMainComputer,
    // A move clears the source's backup state. A restore replaces it only with the new fence.
    pendingBackups: jsonValue({}),
    leaseRenewedAt: null,
    pendingCompletionTransferId: completion?.transferId ?? null,
    pendingCompletionToken: completion?.completionToken ?? null,
    updatedAt: now,
  };
  if (completion) {
    await transaction
      .insertInto("mainComputer")
      .values({ singletonKey: "primary", ...cleared })
      .onConflict((conflict) => conflict.column("singletonKey").doUpdateSet(cleared))
      .execute();
    return;
  }
  await transaction
    .updateTable("mainComputer")
    .set(cleared)
    .where("singletonKey", "=", "primary")
    .execute();
}

/** The restored Deployment, still the archive's and still mid-adoption. */
async function adoptedDeployment(
  transaction: Transaction<DatabaseSchema>,
  input: DeploymentAdoptionInput,
) {
  if (!(await deploymentAdoptionUnfinished(transaction)))
    throw new OpensteerError({ code: "conflict", message: "No adoption is in progress here" });
  const deployment = await transaction
    .selectFrom("deployments")
    .selectAll()
    .where("singletonKey", "=", "primary")
    .executeTakeFirst();
  if (
    !deployment ||
    deployment.id !== input.deploymentId ||
    deployment.activeHostInstanceId !== input.source.hostInstanceId ||
    deployment.epoch !== input.source.epoch
  )
    throw new OpensteerError({
      code: "conflict",
      message: "The restored database does not match the archive's manifest",
    });
  if (
    input.completion &&
    (!Number.isSafeInteger(input.completion.fromEpoch) || input.completion.fromEpoch < 1)
  )
    throw new OpensteerError({
      code: "bad_request",
      message: "An Account-backed adoption requires a valid fromEpoch",
    });
  if (input.completion && input.completion.fromEpoch < deployment.epoch)
    throw new OpensteerError({
      code: "conflict",
      message: "The archive is from a later epoch than the transfer it is adopted for",
    });
  if (input.source.hostInstanceId === input.target.hostInstanceId)
    throw new OpensteerError({
      code: "conflict",
      message: "This computer's Host instance is the one the archive came from",
    });
  return deployment;
}

/**
 * The newest migration the settling of a restored Home was read against. Before you raise it, ask of
 * the new migration: can a row it adds make a Home start, send or repeat something by itself? If so,
 * settle it in `settleRestoredWork` (or `settleRestoredPluginWork`) first.
 */
export const restoreReadThrough = "0276_agent_browser";

/** Under the offline authority lease, as at adoption. Finalizing each Run needs
 * its own transaction in lock order. The restored volumes stay unpublished until
 * this and the final access reset have both succeeded. Each step can repeat. */
export async function settleRestoredWork(
  database: Kysely<DatabaseSchema>,
  now: Date,
): Promise<void> {
  const step = settlementStep(database);
  const message = "Opensteer was restored from a backup. The outcome is unknown.";
  const main = await database
    .selectFrom("mainComputer")
    .select("leaseRenewedAt")
    .executeTakeFirst();
  const restored = { from: main?.leaseRenewedAt ?? null, at: now };
  // A firing still waiting in this copy has most likely run since. None runs again.
  await step(async (tx) => {
    const waiting = tx
      .selectFrom("commands")
      .select("id")
      .where("type", "=", "trigger.execute")
      .where("status", "=", "pending");
    const ids = (await waiting.orderBy("id").forNoKeyUpdate().execute()).map(({ id }) => id);
    if (ids.length > 0)
      await tx
        .updateTable("commands")
        .set({
          lastError: jsonValue({ code: "outcome_unknown", message }),
          status: "unknown",
          updatedAt: now,
        })
        .where("id", "in", ids)
        .execute();
  });
  await settleInFlightWork(
    database,
    step,
    { links: threadPathLinks, message, liveOperationIds: new Set(), restored },
    now,
  );
  // Repair the archive's old engine holds here, before choosing which
  // waiting tasks need a warning. A normal startup would be too late.
  await step((tx) =>
    tx
      .updateTable("threads")
      .set({ inputQueuePaused: false })
      .where("id", "in", queuesPausedByRetiredEngine(tx))
      .execute(),
  );
  // A restore invalidates the old sessions. Their edit leases must not
  // block the Run that reserves a waiting message behind a restore hold.
  await step((tx) =>
    tx
      .updateTable("threadInputs")
      .set(clearInputLease)
      .where("editLeaseId", "is not", null)
      .execute(),
  );
  // An order in this copy to end a service has long been carried out. What has that name now may
  // be another one.
  await step((tx) => forgetServicesInTransaction(tx));
  await warnWaitingTasks(database, step, restored);
  await step(async (tx) => {
    // A Runner that stayed up remembers which attempts it ended, by their number, and refuses one
    // that comes again. The lost time counted on from here: no attempt gets a number from it.
    const sessions = tx.selectFrom("providerSessions").select("id").where("active", "=", true);
    await sessions.orderBy("id").forNoKeyUpdate().execute();
    await tx
      .updateTable("providerSessions")
      .set((eb) => ({ bindingGeneration: eb("bindingGeneration", "+", 1_000) }))
      .where("id", "in", sessions)
      .execute();
  });
  // Include any new notices from settlement, as well as deliveries released by it.
  await step(async (tx) => {
    await tx
      .selectFrom("bridgeDeliveries")
      .select("id")
      .where("status", "in", ["pending", "retryable-failed"])
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
    await tx
      .updateTable("bridgeDeliveries")
      .set({ status: "unknown", lastError: message, updatedAt: now })
      .where("status", "in", ["pending", "retryable-failed"])
      .execute();
  });
}

const restoredQueueNote =
  "The messages waiting in this task were already waiting then, so you may have done their work since. Look, go on or ask, as you judge best.";

/**
 * A message still waiting for its turn may have been answered since the backup, mails and all. It
 * goes on waiting, and its agent reads first that it may have done it. Where the next Run would not
 * read that, the task's queue waits for its person instead.
 */
async function warnWaitingTasks(
  database: Kysely<DatabaseSchema>,
  step: ReturnType<typeof settlementStep>,
  restored: RestoredHome,
): Promise<void> {
  const waiting = await database
    .selectFrom("threadWorkInputs")
    .innerJoin("threads", "threads.id", "threadWorkInputs.threadId")
    .select("threadWorkInputs.threadId")
    .distinct()
    .where("threadWorkInputs.state", "=", "pending")
    .where("threads.removedAt", "is", null)
    .where("threads.doneAt", "is", null)
    .where("threads.status", "!=", "archived")
    .where((eb) =>
      eb.or([
        eb("threads.inputQueuePaused", "=", false),
        eb.and([
          eb("threads.inputQueuePausedBy", "is", null),
          eb("threads.failureCode", "=", harnessUsageLimitFailureCode),
        ]),
      ]),
    )
    .orderBy("threadWorkInputs.threadId")
    .execute();
  // A Run that was only waiting to go on, after a crash say, has read its reports, and its note
  // knows nothing of the gap.
  await step(async (tx) => {
    const unaware = await tx
      .selectFrom("runs")
      .select("threadId")
      .where("status", "=", "queued")
      .where("reportContext", "is not", null)
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom("threadInputs")
              .select("messageId")
              .whereRef("threadInputs.runId", "=", "runs.id")
              .where("idempotencyKey", "like", restoredRunNoteKey("%")),
          ),
        ),
      )
      .orderBy("threadId")
      .execute();
    for (const { threadId } of unaware)
      await tx
        .updateTable("threads")
        .set({ inputQueuePaused: true, inputQueuePausedBy: null })
        .where("id", "=", threadId)
        .execute();
  });
  for (const { threadId } of waiting) {
    const warned = await warnNextRun(step, threadId, restored).catch((error: unknown) => {
      // One task's full inbox must not keep the whole Home from coming back.
      if (error instanceof OpensteerError) return false;
      throw error;
    });
    if (!warned)
      await step(async (tx) => {
        const held = await tx
          .updateTable("threads")
          .set({ inputQueuePaused: true, inputQueuePausedBy: null })
          .where("id", "=", threadId)
          .where((eb) =>
            eb.exists(
              eb
                .selectFrom("threadWorkInputs")
                .select("messageId")
                .whereRef("threadWorkInputs.threadId", "=", "threads.id")
                .where("threadWorkInputs.state", "=", "pending"),
            ),
          )
          .returningAll()
          .executeTakeFirst();
        // If a warning would not reach it, reserve the next Run behind
        // the restore hold. No limit reset or new wake can release that Run.
        if (held?.failureCode === harnessUsageLimitFailureCode)
          await ensureQueuedRun(tx, { ...held, inputQueuePaused: false });
      });
  }
}

/** Whether the task's next Run reads the note before the first message that was waiting. */
async function warnNextRun(
  step: ReturnType<typeof settlementStep>,
  threadId: ThreadId,
  restored: RestoredHome,
): Promise<boolean> {
  // As a starting Host would. The note goes the way of the Run it is for.
  const { run } = await step(async (tx) => {
    await lockThreadRow(tx, threadId);
    const thread = await tx
      .selectFrom("threads")
      .selectAll()
      .where("id", "=", threadId)
      .executeTakeFirstOrThrow();
    if (thread.inputQueuePaused && thread.failureCode === harnessUsageLimitFailureCode) {
      // There is no next Run until the account recovers. Send the note
      // through the limited Run and check it against the waiting message.
      const first = await tx
        .selectFrom("threadWorkInputs")
        .select(["requestedBy", "replyTarget", "connectionId", "threadId"])
        .where("threadId", "=", threadId)
        .where("state", "=", "pending")
        .orderBy("queueRank")
        .limit(1)
        .executeTakeFirstOrThrow();
      const last = await tx
        .selectFrom("runs")
        .select("id")
        .where("threadId", "=", threadId)
        .orderBy("runOrdinal", "desc")
        .limit(1)
        .executeTakeFirstOrThrow();
      return {
        run: {
          ...first,
          id: last.id,
          connectionId: thread.originConnectionId ?? first.connectionId,
        },
      };
    }
    return ensureQueuedRun(tx, thread);
  });
  if (!run) return false;
  return step(async (tx) => {
    const idempotencyKey = `restored-from-backup:${run.id}`;
    // A restore can be repeated, and names another time then. One note is enough.
    const earlier = await tx
      .selectFrom("threadInputs")
      .innerJoin("messages", "messages.id", "threadInputs.messageId")
      .select(["messages.id", "messages.sequence"])
      .where("threadInputs.threadId", "=", threadId)
      .where("threadInputs.idempotencyKey", "=", idempotencyKey)
      .executeTakeFirst();
    const { id, sequence } =
      earlier ??
      (
        await enqueueThreadInputInTransaction(tx, {
          content: [{ type: "text", text: `${restoredHomeNotice(restored)} ${restoredQueueNote}` }],
          idempotencyKey,
          policy: "report",
          requestedBy: run.requestedBy,
          source: {
            kind: "platform",
            cause: "restored-from-backup",
            referenceId: run.id,
            sourceRunId: run.id,
          },
          threadId,
        })
      ).message;
    const { reportIds } = await reportsForRun(tx, run, sequence);
    return reportIds.includes(id);
  });
}

/** What the Account gave a Home that comes back from a snapshot, and gave to no other machine. */
export interface RestoreFence {
  readonly snapshotCreatedAt?: Date;
  readonly epoch: number;
  readonly hostCredential: string;
}

/**
 * The first step of a fenced restore or a reclaimed Home, on its own because `main_computer` is locked before all the
 * rest: the marks of a move or of being superseded are the snapshot's, or this machine's from a
 * start without its fence, or the move's that left the copy here. The Account fences only a Home with no move open. The copy's last lease
 * renewal stays as an estimate for older handoffs that do not give the snapshot time.
 */
export async function clearRestoredMainComputer(
  database: Kysely<DatabaseSchema>,
  now: Date,
): Promise<void> {
  await settlementStep(database)(async (transaction) => {
    const cleared = { ...clearedMainComputer, restoreStandalone: false, updatedAt: now };
    await transaction
      .insertInto("mainComputer")
      .values({ singletonKey: "primary", ...cleared })
      .onConflict((conflict) => conflict.column("singletonKey").doUpdateSet(cleared))
      .execute();
  });
}

/**
 * Puts the Account's fence in place, inside `holdAfterRestore`: from here on this Home, and no
 * other copy of it, can take the lease. The same fence again changes nothing; an older one, or
 * another credential for the same epoch, is refused.
 */
export async function installRestoreFence(
  tx: Transaction<DatabaseSchema>,
  fence: RestoreFence,
  now: Date,
): Promise<void> {
  const { epoch } = await tx
    .selectFrom("deployments")
    .select("epoch")
    .where("singletonKey", "=", "primary")
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  const link = await tx
    .selectFrom("personalRemoteAccountLink")
    .select("hostCredential")
    .where("singletonKey", "=", "opensteer-account")
    .where("state", "=", "active")
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!link) throw new Error("This Home is not linked to an Opensteer account.");
  const installed = link.hostCredential === fence.hostCredential;
  if (fence.epoch < epoch || (fence.epoch === epoch) !== installed)
    throw new Error("This is not the newest fence the Opensteer account gave this Home.");
  if (installed) return;
  await tx
    .updateTable("deployments")
    .set({ epoch: fence.epoch })
    .where("singletonKey", "=", "primary")
    .executeTakeFirstOrThrow();
  await tx
    .updateTable("personalRemoteAccountLink")
    .set({ hostCredential: fence.hostCredential, updatedAt: now })
    .where("singletonKey", "=", "opensteer-account")
    .executeTakeFirstOrThrow();
}

/**
 * Offline, with the Host authority lease. Unlike a sealed move, even a message still
 * waiting in this copy could have been sent since the backup. Never send it again.
 * A fresh identifier also fences a delayed Resume from a previous restore.
 */
export async function holdAfterRestore(
  tx: Transaction<DatabaseSchema>,
  now: Date,
  installFence?: (transaction: Transaction<DatabaseSchema>) => Promise<void>,
  personalLinux = false,
  snapshotCreatedAt?: Date,
): Promise<void> {
  await repairPersonalStateInMigration(tx, "current", async () => {
    const main = await tx.selectFrom("mainComputer").selectAll().executeTakeFirst();
    if (
      main?.sealedAt ||
      main?.supersededEpoch ||
      main?.pendingCompletionTransferId ||
      (main?.change &&
        !(
          (main.change.step === "waiting" || main.change.step === "cancelling") &&
          (main.change.ahead === "beginning" ||
            main.change.ahead === "copying" ||
            main.change.ahead === "copied")
        ))
    )
      throw new Error(
        "This backup belongs to a Home in a move. Resolve the move before restoring.",
      );
    // An older handoff doesn't say when the copy was made: its last lease is close to that.
    const restoredFrom = snapshotCreatedAt ?? main?.leaseRenewedAt;
    const hold = {
      restoreId: sql<string>`gen_random_uuid()`,
      // Keep the copy's time independent of both Resume and future lease renewals.
      pendingBackups: jsonValue(restoredFrom ? { restoredFrom: restoredFrom.toISOString() } : {}),
      pausedAt: now,
      leaseUntil: null,
      // Restoring a backup never restarts a copy to the cloud.
      change: null,
      stayed: null,
      updatedAt: now,
    };
    if (main) await tx.updateTable("mainComputer").set(hold).execute();
    else
      await tx
        .insertInto("mainComputer")
        .values({ ...hold, singletonKey: "primary", restoreStandalone: true })
        .execute();
    await tx
      .updateTable("clientSyncState")
      .set({ epoch: sql<string>`gen_random_uuid()` })
      .execute();
    // Lock each set in primary key order before the bulk write or delete.
    await tx
      .selectFrom("agentConnections")
      .select("id")
      .where("principalKind", "=", "mcp")
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
    await tx
      .updateTable("agentConnections")
      .set({ revokedAt: now, revokedCause: "restored" })
      .where("principalKind", "=", "mcp")
      .where("revokedAt", "is", null)
      .execute();
    await tx
      .selectFrom("agentConnectionTokens")
      .select("tokenHash")
      .orderBy("tokenHash")
      // FOR UPDATE: Delete these restored sign-in records.
      .forUpdate()
      .execute();
    await tx.deleteFrom("agentConnectionTokens").execute();
    await deleteAgentAccessNotices(tx, (eb) =>
      eb.exists(
        eb
          .selectFrom("agentConnections")
          .select("id")
          .whereRef("agentConnections.id", "=", "agentAccessNotices.agentConnectionId")
          .where("agentConnections.principalKind", "=", "mcp"),
      ),
    );
    await tx.selectFrom("runnerEnrollments").select("id").orderBy("id").forNoKeyUpdate().execute();
    await tx
      .updateTable("runnerEnrollments")
      .set({ expiresAt: now })
      .where((eb) =>
        personalLinux
          ? eb.or([eb("createdBy", "is not", null), eb("runnerKind", "=", "main")])
          : eb("createdBy", "is not", null),
      )
      .where("expiresAt", ">", now)
      .where("consumedAt", "is", null)
      .execute();
    await tx.selectFrom("runners").select("id").orderBy("id").forNoKeyUpdate().execute();
    await tx
      .updateTable("runners")
      .set({ signInRequiredAt: now })
      // Only the colocated Main shares the restored disk. A separate
      // Ubuntu needs a new permit even though the deployment owns it.
      .$if(!personalLinux, (q) => q.where("kind", "!=", "main"))
      // The browser beside a Cloud Computer's Home shares that disk too, and nobody could ever sign
      // in on it. The Host takes its key from this computer alone.
      .$if(personalLinux, (q) =>
        q.where((eb) => eb("id", "not in", livingHomeBrowsers(tx).clearOrderBy())),
      )
      .where((eb) =>
        eb.or([
          ...(personalLinux ? [eb("kind", "=", "main")] : []),
          eb("ownerKind", "=", "user"),
          eb("ownerUserId", "is not", null),
          eb(
            "id",
            "in",
            tx
              .selectFrom("runnerEnrollments")
              .select("runnerId")
              .where("createdBy", "is not", null)
              .where("runnerId", "is not", null),
          ),
        ]),
      )
      .where("revokedAt", "is", null)
      .execute();
    // FOR UPDATE: Delete these restored sign-in records.
    await tx.selectFrom("authVerifications").select("id").orderBy("id").forUpdate().execute();
    await tx.deleteFrom("authVerifications").execute();
    await tx
      .selectFrom("browserSourcePairings")
      .select("codeHash")
      .orderBy("codeHash")
      // FOR UPDATE: Delete these restored sign-in records.
      .forUpdate()
      .execute();
    await tx.deleteFrom("browserSourcePairings").execute();
    await tx.selectFrom("browserSources").select("id").orderBy("id").forNoKeyUpdate().execute();
    await tx
      .updateTable("browserSources")
      .set({ revokedAt: now, updatedAt: now, generation: sql<number>`generation+1` })
      .where("revokedAt", "is", null)
      .execute();
    // A command retried from a point after the backup must never reissue the
    // bearer it produced there, even with the same idempotency key.
    await tx
      .updateTable("deployments")
      .set({ tokenDerivationSalt: sql<string>`gen_random_uuid()::text` })
      .where("singletonKey", "=", "primary")
      .executeTakeFirstOrThrow();
    // FOR UPDATE: Delete these restored sign-in records.
    await tx.selectFrom("hostOAuthAccessTokens").select("id").orderBy("id").forUpdate().execute();
    await tx.deleteFrom("hostOAuthAccessTokens").execute();
    // FOR UPDATE: Delete these restored sign-in records.
    await tx.selectFrom("hostOAuthRefreshTokens").select("id").orderBy("id").forUpdate().execute();
    await tx.deleteFrom("hostOAuthRefreshTokens").execute();
    // FOR UPDATE: Delete these restored sign-in records.
    await tx.selectFrom("hostOAuthConsents").select("id").orderBy("id").forUpdate().execute();
    await tx.deleteFrom("hostOAuthConsents").execute();
    await tx.selectFrom("bridgeLinkCodes").select("id").orderBy("id").forNoKeyUpdate().execute();
    await tx
      .updateTable("bridgeLinkCodes")
      .set({ expiresAt: now })
      .where("expiresAt", ">", now)
      .where("consumedAt", "is", null)
      .execute();
    await tx.selectFrom("ownerEnrollments").select("id").orderBy("id").forNoKeyUpdate().execute();
    await tx
      .updateTable("ownerEnrollments")
      .set({ expiresAt: now })
      .where("expiresAt", ">", now)
      .where("consumedAt", "is", null)
      .execute();
    await tx
      .selectFrom("personalAccountLinkKeys")
      .select("challengeId")
      .orderBy("challengeId")
      // FOR UPDATE: Delete these restored sign-in records.
      .forUpdate()
      .execute();
    await tx.deleteFrom("personalAccountLinkKeys").execute();
    // A managed restore replaces the Account link here, in lock order and
    // in the same commit as the pause and the invalidation of old sessions.
    await installFence?.(tx);
    // FOR UPDATE: Delete these restored sign-in records.
    await tx.selectFrom("authSessions").select("id").orderBy("id").forUpdate().execute();
    await tx.deleteFrom("authSessions").execute();
    await forgetOpenRemoteAccessChanges(tx);
  });
}

/** The owner releases only the pause they saw. An Account lease must still be earned. */
export async function resumeAfterRestore(
  database: Kysely<DatabaseSchema>,
  restoreId: string,
  skipPluginSchedules?: (tx: Transaction<DatabaseSchema>, now: Date) => Promise<void>,
): Promise<void> {
  await commitPersonalMutation(database, async (tx, mutation) => {
    const row = await tx
      .selectFrom("mainComputer")
      .selectAll()
      .where("restoreId", "=", restoreId)
      // FOR UPDATE: Resume deletes the temporary standalone row.
      .forUpdate()
      .executeTakeFirst();
    if (!row)
      throw new OpensteerError({
        code: "conflict",
        message: "This restore is no longer waiting for confirmation.",
      });
    const now = new Date();
    await skipMissedSchedules(tx, now);
    await skipPluginSchedules?.(tx, now);
    if (row.restoreStandalone)
      await tx.deleteFrom("mainComputer").where("restoreId", "=", restoreId).execute();
    else
      await tx
        .updateTable("mainComputer")
        .set({ restoreId: null, updatedAt: now })
        .where("restoreId", "=", restoreId)
        .execute();
    mutation.resetScope("shell");
  });
}

/** One settlement step: its own transaction, under the Personal mutation fence. */
function settlementStep(database: Kysely<DatabaseSchema>) {
  return <Result>(work: (transaction: Transaction<DatabaseSchema>) => Promise<Result>) =>
    withDatabaseTransaction(database, async (transaction) => {
      let result: { value: Result } | undefined;
      await repairPersonalStateInMigration(transaction, "current", async () => {
        result = { value: await work(transaction) };
      });
      return result!.value;
    });
}

/** What a seal settles through `settleInFlightWork`: one live Personal mutation per step. */
function liveSettlementStep(database: Kysely<DatabaseSchema>): ReturnType<typeof settlementStep> {
  return (work) => commitPersonalMutation(database, (transaction) => work(transaction));
}

const sealedMessage =
  "Opensteer was moving to another computer while this was in progress, and stopping it could not be confirmed. Whether it finished is unknown; something it started may still be running.";

/**
 * A sealed Home's last step before its quiesced archive: whatever is still in flight after the
 * seal's grace and Stop settles as unknown, by the same settlement an adoption (and a Host restart)
 * uses. Agent operations this process is still running are left to settle themselves.
 */
export async function settleSealedHomeWork(
  database: Kysely<DatabaseSchema>,
  input: { readonly links: ChannelLinks; readonly liveOperationIds: ReadonlySet<string> },
  now = new Date(),
) {
  return settleInFlightWork(
    database,
    liveSettlementStep(database),
    {
      links: input.links,
      message: sealedMessage,
      liveOperationIds: input.liveOperationIds,
    },
    now,
  );
}

async function settleInFlightWork(
  database: Kysely<DatabaseSchema>,
  step: ReturnType<typeof settlementStep>,
  input: {
    readonly links: ChannelLinks;
    readonly message: string;
    readonly liveOperationIds: ReadonlySet<string>;
    /**
     * Present when an archive is being adopted. Absent at a seal, where this Home is still alive
     * and may yet stay the main computer: nothing signs in again, no schedule is skipped, no
     * service is retired.
     */
    readonly adoption?: DeploymentAdoptionInput;
    /** Present when a backup is being restored: what it was running goes on, once its owner says so. */
    readonly restored?: RestoredHome;
  },
  now: Date,
) {
  const movedMessage = input.message;
  const adoption = input.adoption;
  const unknown = { code: "outcome_unknown", message: movedMessage };

  if (adoption || input.restored) await step(keepEveryFile);

  // Messages to chats, before anything below writes new ones. At a seal too: a send whose runtime
  // never answered the seal's drain may have left, and none is sent again by the next computer.
  await step((transaction) => settleChatDeliveries(transaction, now, movedMessage));

  // Commands the old Home sent and never heard back about: before the Runs below, so ending a Run
  // never turns one into a failure. A steer is settled the way a Host restart settles one; the
  // rest stay unknown and are never sent again. The source was sealed and sent nothing after its
  // archive, so one still waiting to be sent is sent here.
  const commands = await database
    .selectFrom("commands")
    .select(["id", "type"])
    .where("status", "=", "dispatched")
    .orderBy("id")
    .execute();
  for (const command of commands)
    await step(async (transaction) => {
      if (command.type === "run.steer")
        await markSteerUnknown(transaction, command.id, movedMessage);
      else
        await transaction
          .updateTable("commands")
          .set({ lastError: jsonValue(unknown), status: "unknown", updatedAt: now })
          .where("id", "=", command.id)
          .where("status", "=", "dispatched")
          .execute();
    });

  // A Run the old computer was running: its end is unknown. It ends with an unproven stop, as a
  // Host restart ends one it cannot recover, which holds its task until its computer proves the
  // stop. At a restore it goes on instead, as after a lost computer: its owner's Resume is the word,
  // and its agent reads first how much time is missing here.
  const runs = await database
    .selectFrom("runs")
    .select("id")
    .where("status", "in", ["starting", "running", "waiting"])
    .orderBy("id")
    .execute();
  for (const run of runs) {
    await step(async (transaction) => {
      const failure = {
        code: runTerminationUnprovenCode,
        message: movedMessage,
        retryable: false,
        status: "failed",
      } as const;
      if (input.restored)
        await recoverLostRunTransaction(transaction, {
          failure,
          links: input.links,
          mayStillRun: true,
          now,
          restored: input.restored,
          runId: run.id,
        });
      else
        await finalizeRunTransaction(transaction, {
          completedAt: now,
          failure,
          links: input.links,
          queuedInputCancellation: "seed-input",
          requestCancellationReason: "process-lost",
          runId: run.id,
          source: "host",
          status: "failed",
        });
    });
    // A long end takes more than one step, and this copy may have been in the middle of one. What
    // follows looks at whether the Run is over.
    if (input.restored) await drainRunFinish(database, input.links, run.id);
  }

  // An automation's firing the old computer was running. None runs again.
  // A previous release may already have settled this seal's firing as unknown without
  // pausing the automation. Don't disturb earlier, unrelated unknown outcomes.
  const sealedAt = adoption
    ? (await database.selectFrom("mainComputer").select("sealedAt").executeTakeFirst())?.sealedAt
    : null;
  const firings = await database
    .selectFrom("triggerOccurrences")
    .select(["id", "commandId", "triggerId", "status"])
    .where((eb) =>
      eb.or([
        eb("status", "=", "running"),
        ...(sealedAt
          ? [
              eb.and([
                eb("status", "=", "unknown"),
                eb("completedAt", ">=", sealedAt),
                eb("contactLostAt", "=", eb.ref("completedAt")),
                eb("terminalEvidenceAt", "is", null),
              ]),
            ]
          : []),
        // A claim can commit before the Runner announces the script.
        // The old command's fate is unknown. Never treat it as a fresh tick.
        eb.and([
          eb("status", "=", "pending"),
          eb.exists(
            eb
              .selectFrom("commands")
              .select("id")
              .whereRef("commands.id", "=", "triggerOccurrences.commandId")
              .where("commands.status", "=", "unknown"),
          ),
        ]),
      ]),
    )
    .orderBy("id")
    .execute();
  for (const occurrence of firings)
    await step(async (transaction) => {
      // Losing contact does not stop a script. Hold just its automation, including
      // any unsent tick behind this one, until the person can check the old computer.
      if (!input.restored) {
        const current = await transaction
          .selectFrom("triggerOccurrences")
          .select("status")
          .where("id", "=", occurrence.id)
          .forNoKeyUpdate()
          .executeTakeFirst();
        // A late terminal report can win while the live seal is settling.
        if (current?.status !== occurrence.status) return;
        const trigger = await transaction
          .selectFrom("triggers")
          .selectAll()
          .where("id", "=", occurrence.triggerId)
          .forNoKeyUpdate()
          .executeTakeFirstOrThrow();
        await pauseTriggerInTransaction(transaction, trigger, {
          pausedBy: "system",
          pauseReason:
            "The last run may still be running on the old computer. Check that it stopped and what it did before resuming. Waiting runs will start when you resume.",
        });
        if (occurrence.status === "unknown") return;
      }
      await transaction
        .updateTable("triggerOccurrences")
        .set({
          completedAt: now,
          contactLostAt: now,
          error: jsonValue(unknown),
          status: "unknown",
          updatedAt: now,
        })
        .where("id", "=", occurrence.id)
        .execute();
      await transaction
        .updateTable("commands")
        .set({ lastError: jsonValue(unknown), status: "unknown", updatedAt: now })
        .where("id", "=", occurrence.commandId)
        .where("status", "in", ["pending", "dispatched"])
        .execute();
      await recordAutomationFailure(transaction, {
        detail: movedMessage,
        occurrenceId: occurrence.id,
        reason: "started-unknown",
        triggerId: occurrence.triggerId,
      });
    });

  const { settled: operationsSettledUnknown } = await step((transaction) =>
    settleOrphanedAgentOperations(transaction, input.liveOperationIds),
  );

  const commandAttemptsSettledUnknown = (await step(recoverCommandAttempts)).recovered;
  const shellSessionsEnded = await step((transaction) =>
    endAllOpenShellSessions(transaction, "host-shutdown"),
  );
  if (adoption) await retireDeploymentServices(database, step, adoption);
  return {
    runsSettledUnknown: runs.length,
    commandsSettledUnknown: commands.length,
    occurrencesSettledUnknown: firings.filter((row) => row.status !== "unknown").length,
    operationsSettledUnknown,
    commandAttemptsSettledUnknown,
    shellSessionsEnded,
  };
}

/**
 * A chat's outgoing message the old Home may have sent settles as unknown and is never sent
 * again: one whose attempt had started. One only leased was never started (the lease comes
 * first) and goes back to be sent here.
 */
async function settleChatDeliveries(
  transaction: Transaction<DatabaseSchema>,
  now: Date,
  message: string,
) {
  const rows = await transaction
    .selectFrom("bridgeDeliveries")
    .select("id")
    .where("status", "in", ["attempt-started", "leased"])
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  if (rows.length === 0) return;
  const unclaimed = { claimExpiresAt: null, claimOwner: null, claimTokenHash: null };
  await transaction
    .updateTable("bridgeDeliveries")
    .set({ ...unclaimed, lastError: message, status: "unknown", updatedAt: now })
    .where("status", "=", "attempt-started")
    .execute();
  await transaction
    .updateTable("bridgeDeliveries")
    .set({ ...unclaimed, nextAttemptAt: now, status: "pending", updatedAt: now })
    .where("status", "=", "leased")
    .execute();
}

/**
 * The services the Deployment ran beside its Host on the old computer (its messaging service, and
 * the browser of a Cloud Computer that has its own) are that computer's: each is removed as Remove
 * removes a computer, and the Host here enrolls its own (`rebindMainComputer` retires the old
 * enrollments). What was signed in to in that browser stays behind with it.
 */
async function retireDeploymentServices(
  database: Kysely<DatabaseSchema>,
  step: ReturnType<typeof settlementStep>,
  input: DeploymentAdoptionInput,
) {
  const services = await database
    .selectFrom("runners")
    .innerJoin("runnerEnrollments", "runnerEnrollments.runnerId", "runners.id")
    .select("runners.id")
    .where("runnerEnrollments.createdBy", "is", null)
    .where("runners.kind", "=", "managed")
    .where("runners.ownerKind", "=", "deployment")
    .where("runners.revokedAt", "is", null)
    .orderBy("runners.id")
    .execute();
  const browsers = await livingHomeBrowsers(database).execute();
  const browserIds = new Set(browsers.map(({ id }) => id));
  services.push(...browsers);
  if (services.length === 0) return;
  const owner = await database
    .selectFrom("personalSettings")
    .select("ownerId")
    .where("singletonKey", "=", "personal")
    .executeTakeFirst();
  // A claimed Home can have a channel before its first main connects
  // and establishes an Agent home. Use the same active owner as the shell.
  const ownerId = owner?.ownerId ?? (await personalDeploymentOwner(database));
  if (!ownerId)
    throw new OpensteerError({
      code: "conflict",
      message: "The archive has a service of its old computer but no owner to remove it for",
    });
  // Its open pages close with it. The browser beside the new Home opens none of them.
  for (const { id } of browsers)
    await step((transaction) => removeRunnerTabs(transaction, ownerId, id));
  for (const { id } of services)
    await step((transaction) =>
      revokeRunner(transaction, input.links, id, ownerId, {
        allowDeployment: true,
        ...(browserIds.has(id) ? { allowDeploymentBrowserRetirement: true } : {}),
      }),
    );
}

/**
 * A restored schedule does not catch up: each one that is due continues from its next occurrence,
 * and says once that it skipped what it missed. A moved one does, once, as after this computer
 * slept: what came due while the Home was sealed had not begun anywhere.
 */
async function skipMissedSchedules(
  transaction: Transaction<DatabaseSchema>,
  now: Date,
): Promise<void> {
  const due = await transaction
    .selectFrom("triggers")
    .innerJoin("triggerRevisions", "triggerRevisions.id", "triggers.currentRevisionId")
    .select(["triggers.id", "triggers.nextFireAt", "triggerRevisions.source"])
    .where("triggers.kind", "=", "schedule")
    .where("triggers.status", "=", "active")
    .where("triggers.nextFireAt", "<=", now)
    .orderBy("triggers.id")
    .execute();
  for (const trigger of due) {
    if (await pauseScheduleOverLimit(transaction, trigger)) continue;
    const source = TriggerSourceSchema.parse(trigger.source);
    if (source.kind !== "schedule") continue;
    const next = resumedScheduleFireAt(source.schedule, now);
    await transaction
      .updateTable("triggers")
      .set({ nextFireAt: next, updatedAt: now })
      .where("id", "=", trigger.id)
      .execute();
    const then = next ? `it runs next at ${next.toISOString()}` : "it has no later run";
    await recordAutomationFailure(transaction, {
      detail: `Opensteer was restored from a backup. The run due at ${trigger.nextFireAt!.toISOString()} was skipped. ${then}.`,
      reason: "skipped-after-restore",
      triggerId: trigger.id,
    });
  }
}

/**
 * What the former main computer keeps as a device: tasks and Opensteer's browser were always on
 * there, whatever its saved rules said beneath that, so they stay on. Its other rules are the
 * person's and stay as they are. Tasks run on a device only where agents may use all its files.
 */
function formerMainComputerPolicy(policy: StoredDevicePolicy): StoredDevicePolicy {
  const rules = deviceRules(policy);
  return { ...policy, rules: { ...rules, kept: { ...rules.kept, browser: true, runTasks: true } } };
}

/**
 * One of the owner's computers keeps what its files were open to when it becomes the main one:
 * written out, so it never reads as a computer nobody decided about (`rebindPersonalAgentHome`).
 */
function ownFilesRule(policy: StoredDevicePolicy): StoredDevicePolicy {
  const rules = deviceRules(policy);
  return { ...policy, rules: { ...rules, files: rules.files ?? rules.preset } };
}

/**
 * What a computer that was off for agents gets as the main one, which is never off: each Allow saved
 * beneath No access is forgotten, for its plugins too (`completeDeploymentAdoption`), so what is on it asks
 * first until the person allows it. What was refused or limited there stays so, and files and
 * commands are as they are on any main computer.
 */
async function newMainComputerAccess(
  transaction: Transaction<DatabaseSchema>,
  device: Pick<Selectable<DatabaseSchema["devices"]>, "id" | "accessPolicy" | "platform">,
) {
  const { apps, files, preset, kept } = deviceRules(device.accessPolicy);
  const rows = await computerRows(transaction, device.id);
  return {
    policy: {
      ...device.accessPolicy,
      rules: {
        preset: "ask" as const,
        ...(apps && apps !== "allow" ? { apps } : {}),
        files: files ?? preset,
        kept,
      },
    },
    edits: rows
      .filter(({ rule }) => rule === "allow")
      .map((row) => ({ ...savedThingEdit(row, device.platform), rule: null })),
  };
}

/**
 * What the person chose on the main computer was for the main computer: it goes to the new one,
 * so new tasks start there, on the AI the person chose. The accounts follow once that computer
 * has some (`placeChoices`). `personal_settings` is held already.
 */
async function keepComputerChoices(
  transaction: Transaction<DatabaseSchema>,
  formerMain: ReadonlySet<string>,
  environmentId: EnvironmentId,
): Promise<void> {
  const row = await transaction
    .selectFrom("personalSettings")
    .select("executionPreferences")
    .where("singletonKey", "=", "personal")
    .executeTakeFirstOrThrow();
  const preferences = ExecutionPreferencesSchema.parse(row.executionPreferences);
  await transaction
    .updateTable("personalSettings")
    .set({
      executionPreferences: jsonValue({
        ...preferences,
        history: preferences.history.map((choice) =>
          formerMain.has(choice.environmentId) ? { ...choice, environmentId } : choice,
        ),
      }),
    })
    .where("singletonKey", "=", "personal")
    .execute();
}

/**
 * The Linux machines a Cloud Computer's Home had as its main computer: devices of the owner's since
 * Opensteer moved away, unless they removed them.
 */
function formerLinuxMains(database: Kysely<DatabaseSchema>, ownerId: UserId) {
  return database
    .selectFrom("runnerEnrollments")
    .innerJoin("runners", "runners.id", "runnerEnrollments.runnerId")
    .where("runnerEnrollments.runnerKind", "=", "main")
    .where("runnerEnrollments.idempotencyKey", "like", `${managedWorkspaceEnrollmentPrefix}%`)
    .where("runnerEnrollments.consumedAt", "is not", null)
    .where("runners.kind", "=", "local")
    .where("runners.ownerKind", "=", "user")
    .where("runners.ownerUserId", "=", ownerId)
    .where("runners.revokedAt", "is", null)
    .where("runners.ephemeral", "=", false);
}

/** The computers of `ownerId` that Opensteer left in the cloud. */
export async function leftCloudComputers(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
): Promise<ReadonlySet<RunnerId>> {
  const rows = await formerLinuxMains(database, ownerId).select("runners.id").execute();
  return new Set(rows.map(({ id }) => id));
}

/**
 * Exactly one main computer afterwards. The old one keeps its id, key, device, browser profiles
 * and history and is an ordinary computer of the owner's, so it can connect again as a device.
 * This computer's Runner enrolls as the main one when the Host starts, unless it already is a
 * device of this Opensteer (`promoteRunnerId`, `linuxMain`), in which case that Runner becomes the
 * main one.
 * Its writes go table by table in the database's lock order.
 */
async function rebindMainComputer(
  transaction: Transaction<DatabaseSchema>,
  input: DeploymentAdoptionInput,
  now: Date,
) {
  // The Agent home moves to the new main computer once its Runner reports where it is.
  const settings = await transaction
    .updateTable("personalSettings")
    .set({ agentHomeRebind: true })
    .where("singletonKey", "=", "personal")
    .returning(["ownerId", "agentHomePath"])
    .executeTakeFirst();
  // The new main computer enrolls as an initial one, and the Host here enrolls its own services
  // under their configured keys: none of the old computer's Deployment-authored enrollments,
  // spent or not, may answer for them. A managed main also records the owner
  // that approved it, even though it belongs to the deployment. Old grants
  // are deleted by state so a clock correction can never revive them.
  // All services and the main share one lock order regardless of whether
  // each grant has already been consumed. Select both sets in one pass.
  const grants = await transaction
    .selectFrom("runnerEnrollments")
    .select(["id", "consumedAt"])
    .where((eb) =>
      eb.or([
        eb("createdBy", "is", null),
        eb("runnerKind", "=", "main"),
        // The browser beside the old Home is a service of that computer, though it is the owner's.
        eb("idempotencyKey", "like", `${homeBrowserEnrollmentPrefix}%`),
      ]),
    )
    .orderBy("id")
    // FOR UPDATE: Deletes every unused grant, retires the rest.
    .forUpdate()
    .execute();
  const unused = grants.filter(({ consumedAt }) => consumedAt === null);
  if (unused.length > 0)
    await transaction
      .deleteFrom("runnerEnrollments")
      .where(
        "id",
        "in",
        unused.map(({ id }) => id),
      )
      .execute();
  const deploymentEnrollments = grants.filter(({ consumedAt }) => consumedAt !== null);
  if (deploymentEnrollments.length > 0)
    await transaction
      .updateTable("runnerEnrollments")
      .set({
        idempotencyKey: sql<string>`idempotency_key || ${`:before-epoch-${input.source.epoch + 1}`}`,
        expiresAt: sql<Date>`least(expires_at, ${now})`,
      })
      .where(
        "id",
        "in",
        deploymentEnrollments.map(({ id }) => id),
      )
      .execute();

  const returning =
    input.linuxMain && settings
      ? // Where Opensteer last ran.
        await formerLinuxMains(transaction, settings.ownerId)
          .innerJoin("executionEnvironments", "executionEnvironments.runnerId", "runners.id")
          .select(["runners.id as runnerId", "executionEnvironments.id as environmentId"])
          .orderBy("runnerEnrollments.consumedAt", "desc")
          .limit(1)
          .executeTakeFirst()
      : undefined;
  const promoteRunnerId = input.promoteRunnerId ?? returning?.runnerId;
  const runners = await transaction
    .selectFrom("runners")
    .selectAll()
    .where((eb) =>
      eb.or([
        eb.and([eb("kind", "=", "main"), eb("ownerKind", "=", "deployment")]),
        ...(promoteRunnerId ? [eb("id", "=", promoteRunnerId)] : []),
      ]),
    )
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const mains = runners.filter(
    (runner) => runner.kind === "main" && runner.ownerKind === "deployment",
  );
  if (mains.length > 0 && !settings)
    throw new OpensteerError({
      code: "conflict",
      message: "The archive has a main computer but no owner to give it to",
    });
  const environment = await transaction
    .selectFrom("executionEnvironments")
    .select(["id", "runnerId"])
    .where("id", "=", returning?.environmentId ?? input.target.environmentId)
    .executeTakeFirst();
  const promote = promoteRunnerId
    ? runners.find((runner) => runner.id === promoteRunnerId)
    : undefined;
  if (promoteRunnerId) {
    if (
      !promote ||
      promote.revokedAt !== null ||
      promote.ephemeral ||
      promote.ownerKind !== "user" ||
      promote.ownerUserId !== settings?.ownerId ||
      !promote.allowedModules.includes("agents")
    )
      throw new OpensteerError({
        code: "conflict",
        message: "That computer is not one of the owner's computers that can become the main one",
      });
    if (environment?.runnerId !== promote.id)
      throw new OpensteerError({
        code: "conflict",
        message: "This computer's configured environment is not the promoted computer's own",
      });
  } else if (environment) {
    throw new OpensteerError({
      code: "conflict",
      message:
        "This computer's configured environment already belongs to a computer of this Opensteer",
    });
  }

  const changes = [
    ...mains.map((runner) => ({
      runner,
      to: { kind: "local" as const, ownerKind: "user" as const, ownerUserId: settings!.ownerId },
    })),
    ...(promote
      ? [
          {
            runner: promote,
            to: { kind: "main" as const, ownerKind: "deployment" as const, ownerUserId: null },
          },
        ]
      : []),
  ];
  for (const { runner, to } of changes)
    await transaction
      .updateTable("runners")
      .set({ ...to, updatedAt: now })
      .where("id", "=", runner.id)
      .execute();
  // Each table's rows are taken in id order before they change, and the tables in the lock order:
  // the environments and the Deployment between the devices and what was chosen for them.
  const changedRunnerIds = changes.map(({ runner }) => runner.id);
  const selves = changedRunnerIds.length
    ? await transaction
        .selectFrom("deviceDrivers")
        .select("deviceId")
        .where("runnerId", "in", changedRunnerIds)
        .where("role", "=", "self")
        .execute()
    : [];
  const deviceIds = selves.map(({ deviceId }) => deviceId);
  await lockDevices(transaction, deviceIds);
  const environments = changedRunnerIds.length
    ? await transaction
        .selectFrom("executionEnvironments")
        .select(["id", "runnerId"])
        .where("runnerId", "in", changedRunnerIds)
        .orderBy("id")
        .forNoKeyUpdate()
        .execute()
    : [];
  await transaction.selectFrom("deployments").select("id").forNoKeyUpdate().execute();
  await lockDeviceAccess(transaction, deviceIds);
  let wasOff = false;
  for (const { runner, to } of changes) {
    const devices = await transaction
      .updateTable("devices")
      .set({
        ownerKind: to.ownerKind,
        ownerUserId: to.ownerUserId,
        kind: classifySelfDevice({ ...runner, ...to }).kind,
        updatedAt: now,
      })
      .where("id", "in", (eb) =>
        eb
          .selectFrom("deviceDrivers")
          .select("deviceId")
          .where("runnerId", "=", runner.id)
          .where("role", "=", "self"),
      )
      .returning(["id", "accessPolicy", "platform"])
      .execute();
    for (const device of devices) {
      const off = to.kind === "main" && device.accessPolicy.use === false;
      wasOff ||= off;
      await compileDeviceAccess(transaction, device.id, {
        forceRevision: true,
        ...(to.kind === "local" ? { policy: formerMainComputerPolicy(device.accessPolicy) } : {}),
        ...(off ? await newMainComputerAccess(transaction, device) : {}),
        ...(to.kind === "main" && !off ? { policy: ownFilesRule(device.accessPolicy) } : {}),
      });
    }
  }
  const formerMain = environments
    .filter(({ runnerId }) => runnerId !== promote?.id)
    .map(({ id }) => id);
  if (settings && formerMain.length > 0)
    await keepComputerChoices(
      transaction,
      new Set(formerMain),
      environment?.id ?? input.target.environmentId,
    );
  for (const { runner, to } of changes)
    await transaction
      .updateTable("executionEnvironments")
      .set({ kind: to.kind })
      .where("runnerId", "=", runner.id)
      .execute();
  return {
    report: {
      formerMainRunnerIds: mains.map((main) => main.id),
      promotedRunnerId: promote?.id ?? null,
    },
    former: settings ? { environmentIds: formerMain, agentHome: settings.agentHomePath } : null,
    /** The new main computer, when it was off for agents until now. */
    wasOff: wasOff ? (promote?.id ?? null) : null,
  };
}

/** The addresses the Host instances before this one were reached at, where they were recorded. */
export async function deploymentPredecessorPublicOrigins(
  database: Kysely<DatabaseSchema>,
): Promise<readonly string[]> {
  const rows = await database
    .selectFrom("deploymentPredecessors")
    .select("publicOrigin")
    .where("publicOrigin", "is not", null)
    .orderBy("epoch")
    .execute();
  return rows.flatMap((row) => (row.publicOrigin ? [row.publicOrigin] : []));
}

/** The public keys the Host instances before this one signed long-lived credentials with. */
export async function deploymentPredecessorVerificationKeys(
  database: Kysely<DatabaseSchema>,
): Promise<readonly { readonly algorithm: "Ed25519"; readonly spki: string }[]> {
  const rows = await database
    .selectFrom("deploymentPredecessors")
    .select("verificationKeys")
    .orderBy("epoch")
    .execute();
  return rows.flatMap((row) => row.verificationKeys);
}

/** Salt mixed into deterministic MCP token derivation; changed only on a restore. */
export async function deploymentTokenDerivationSalt(
  database: Kysely<DatabaseSchema>,
): Promise<string | null> {
  const row = await database
    .selectFrom("deployments")
    .select("tokenDerivationSalt")
    .where("singletonKey", "=", "primary")
    .executeTakeFirst();
  return row?.tokenDerivationSalt ?? null;
}
