import { randomBytes } from "node:crypto";
import {
  OpensteerError,
  runTerminationUnprovenCode,
  type DeploymentId,
  type DeploymentShape,
  type EnvironmentId,
  type HostInstanceId,
  type RunnerId,
  type TriggerId,
} from "@opensteer/core";
import { mainComputerPolicyFixed, type MachineAccessPolicy } from "@opensteer/protocol";
import { TriggerSourceSchema } from "@opensteer/triggers";
import { sql, type Kysely, type Transaction } from "kysely";
import { settleOrphanedAgentOperations } from "./agent-session-store.js";
import { recordAutomationFailure } from "./automation-failure-store.js";
import { recoverCommandAttempts } from "./command-attempts.js";
import { markSteerUnknown } from "./command-store.js";
import { withDatabaseTransaction } from "./connection.js";
import { classifySelfDevice } from "./device-inventory-store.js";
import { endAllOpenShellSessions } from "./machine-store.js";
import { commitPersonalMutation, repairPersonalStateInMigration } from "./personal-mutation.js";
import { requestExpiredCleanups } from "./connection-disconnect.js";
import { cancelPending } from "./request-cancellation.js";
import { finalizeRunTransaction } from "./run-finalization.js";
import { revokeRunner } from "./runner-store.js";
import type { DatabaseSchema } from "./schema.js";
import { jsonValue, type ChannelLinks } from "./store-primitives.js";
import { resumedScheduleFireAt } from "./trigger-store.js";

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
      await discardAdoptedObjects(transaction);
      resumed = true;
    }
    if (!(await databaseIsEmpty(transaction)))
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
  readonly archiveCreatedAt: Date;
  readonly kind: "change" | "restore";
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
   * Present when moving or restoring an account-managed Opensteer: the adopted Home starts with
   * no active Account credential and holds all work until it completes this transfer at the Account.
   */
  readonly completion?: {
    readonly transferId: string;
    readonly completionToken: string;
    /**
     * The epoch the Account moves this Opensteer from, as the claim said: the adopted Home takes
     * the next one. Required for every Account-backed adoption so a restore from an older backup
     * never derives the wrong epoch from the archive.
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
  readonly occurrencesCanceled: number;
  readonly operationsSettledUnknown: number;
  readonly commandAttemptsSettledUnknown: number;
  readonly shellSessionsEnded: number;
  readonly automationsSkipped: readonly TriggerId[];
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
      kind: input.kind,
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
    await repairPersonalStateInMigration(transaction, async () => {
      await resetAdoptedMainComputer(transaction, input.completion, now);
      await sql`select pg_advisory_xact_lock(hashtextextended('opensteer-deployment-identity', 0))`.execute(
        transaction,
      );
      const deployment = await adoptedDeployment(transaction, input);
      const computers = await rebindMainComputer(transaction, input, now);
      const epoch = (input.completion ? input.completion.fromEpoch : deployment.epoch) + 1;
      await transaction
        .updateTable("deployments")
        .set({
          activeHostInstanceId: input.target.hostInstanceId,
          canonicalOrigin: input.target.canonicalOrigin,
          deploymentShape: jsonValue(input.target.deploymentShape),
          epoch,
          lifecycle: "active",
          // Restore rotates the derivation salt so replaying a post-backup token-create command
          // cannot mint the same bearer again; Change preserves it so retries after a move match.
          ...(input.kind === "restore"
            ? { tokenDerivationSalt: randomBytes(32).toString("base64url") }
            : {}),
          updatedAt: now,
        })
        .where("id", "=", deployment.id)
        .execute();
      await transaction
        .insertInto("deploymentPredecessors")
        .values({
          hostInstanceId: input.source.hostInstanceId,
          epoch: deployment.epoch,
          verificationKeys: jsonValue(input.source.verificationKeys),
          supersededAt: now,
          publicOrigin: deployment.canonicalOrigin,
        })
        .execute();
      if (input.completion) {
        // The target starts with no Account credential from the source; completion installs the new one.
        await sql`select pg_advisory_xact_lock(hashtextextended('personal-remote-access', 0))`.execute(
          transaction,
        );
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
      rebound = { epoch, ...computers };
    });
    await sql`drop table ${sql.table(adoptionMarker)}`.execute(transaction);
    return { ...settled, ...rebound! };
  });
}

/**
 * Clears the source computer's lease, seal, supersession, in-flight backup and move state from an
 * adopted database, preserving `last_backup_at`. When `completion` is given, records the durable
 * pending completion so the target Host holds all work until the Account confirms it.
 */
async function resetAdoptedMainComputer(
  transaction: Transaction<DatabaseSchema>,
  completion: DeploymentAdoptionInput["completion"],
  now: Date,
): Promise<void> {
  const cleared = {
    leaseUntil: null,
    leaseRenewedAt: null,
    sealedTransferId: null,
    sealedAt: null,
    supersededEpoch: null,
    supersededAt: null,
    backupStartedAt: null,
    // The source's backup in flight was of the source's database, never this one's.
    pendingBackups: sql<Record<string, unknown>>`'{}'::jsonb`,
    change: null,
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

/** One settlement step: its own transaction, under the Personal mutation fence. */
function settlementStep(database: Kysely<DatabaseSchema>) {
  return <Result>(work: (transaction: Transaction<DatabaseSchema>) => Promise<Result>) =>
    withDatabaseTransaction(database, async (transaction) => {
      let result: { value: Result } | undefined;
      await repairPersonalStateInMigration(transaction, async () => {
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
 * A sealed Home's last step before its quiesced backup: whatever is still in flight after the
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
      kind: "change",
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
    readonly kind: "change" | "restore";
    readonly links: ChannelLinks;
    readonly message: string;
    readonly liveOperationIds: ReadonlySet<string>;
    /**
     * Present when an archive is being adopted. Absent at a seal, where this Home is still alive
     * and may yet stay the main computer: nothing signs in again, no schedule is skipped, no
     * service is retired.
     */
    readonly adoption?: DeploymentAdoptionInput;
  },
  now: Date,
) {
  const movedMessage = input.message;
  const adoption = input.adoption;
  const unknown = { code: "outcome_unknown", message: movedMessage };
  // From a backup, anything the old Home could still send or start may have happened since:
  // the waiting ones too. A change's source was sealed and sent nothing after its archive.
  const restored = input.kind === "restore";

  // First, from a backup, everything that signs in to this Opensteer from outside signs in
  // again: what was ended after the backup is not in it.
  if (restored && adoption) await signInAgainAfterRestore(database, step, adoption, now);

  // Messages to chats, before anything below writes new ones. At a seal too: a send whose runtime
  // never answered the seal's drain may have left, and none is sent again by the next computer.
  await step((transaction) => settleChatDeliveries(transaction, input.kind, now));
  // Messages from chats the old Home may have taken in after the backup.
  if (restored) await step((transaction) => settleChatIngress(transaction, now));

  // Commands the old Home sent and never heard back about, and, from a backup, those it could
  // still send: before the Runs below, so ending a Run never turns one into a failure. A steer
  // is settled the way a Host restart settles one; the rest stay unknown and are never sent
  // again.
  const sendable = restored ? (["pending", "dispatched"] as const) : (["dispatched"] as const);
  const commands = await database
    .selectFrom("commands")
    .select(["id", "type"])
    .where("status", "in", sendable)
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
          .where("status", "in", sendable)
          .execute();
    });

  // A Run the old computer was running, or (from a backup) may have started since: its end is
  // unknown. It ends with an unproven stop, as a Host restart ends one it cannot recover, which
  // holds its task until its computer proves the stop.
  const runs = await database
    .selectFrom("runs")
    .select("id")
    .where(
      "status",
      "in",
      restored ? ["queued", "starting", "running", "waiting"] : ["starting", "running", "waiting"],
    )
    .orderBy("id")
    .execute();
  for (const run of runs)
    await step((transaction) =>
      finalizeRunTransaction(transaction, {
        completedAt: now,
        failure: {
          code: runTerminationUnprovenCode,
          message: movedMessage,
          retryable: false,
          status: "failed",
        },
        links: input.links,
        queuedInputCancellation: "seed-input",
        requestCancellationReason: "process-lost",
        runId: run.id,
        source: "host",
        status: "failed",
      }),
    );

  // An automation's firing the old computer was running, or (from a backup) may have started
  // since. None runs again.
  const firings = await database
    .selectFrom("triggerOccurrences")
    .select(["id", "commandId", "triggerId", "status"])
    .where("status", "in", restored ? ["pending", "running"] : ["running"])
    .orderBy("id")
    .execute();
  for (const occurrence of firings)
    await step(async (transaction) => {
      await transaction
        .updateTable("triggerOccurrences")
        .set({
          completedAt: now,
          ...(occurrence.status === "running" ? { contactLostAt: now } : {}),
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

  const operationsSettledUnknown = await step((transaction) =>
    settleOrphanedAgentOperations(transaction, input.liveOperationIds),
  );

  // From a backup, a question whose answer acts (an approval, an input, a command to run, a
  // person's answer to a task) may have been answered on the old computer since: answered again
  // here, it would act twice. It closes; one that only grants access stays open.
  if (restored)
    await step(async (transaction) => {
      const acting = await transaction
        .selectFrom("requests")
        .select("id")
        .where("status", "=", "pending")
        .where((eb) =>
          eb.or([
            // A live one (an engine's) closed with its Run above.
            eb("kind", "in", ["plugin.approval", "plugin.input", "person.question"]),
            eb("command", "is not", null),
          ]),
        )
        .orderBy("id")
        .execute();
      if (acting.length > 0)
        await cancelPending(transaction, {
          reason: "process-lost",
          requestIds: acting.map(({ id }) => id),
          resolvedAt: now,
          cancelHandedOffPlugins: true,
        });
    });

  // A schedule does not fire here what was due before it moved: from a backup, nothing due
  // until now; on a change, nothing due before the archive.
  const automationsSkipped = adoption
    ? await skipMissedSchedules(step, adoption, restored ? now : adoption.archiveCreatedAt, now)
    : [];
  const commandAttemptsSettledUnknown = (await step(recoverCommandAttempts)).recovered;
  const shellSessionsEnded = await step((transaction) =>
    endAllOpenShellSessions(transaction, "host-shutdown"),
  );
  if (adoption) await retireDeploymentServices(database, step, adoption);
  return {
    runsSettledUnknown: runs.length,
    commandsSettledUnknown: commands.length,
    occurrencesSettledUnknown: firings.length,
    occurrencesCanceled: 0,
    operationsSettledUnknown,
    commandAttemptsSettledUnknown,
    shellSessionsEnded,
    automationsSkipped,
  };
}

/**
 * A chat's outgoing message the old Home may have sent settles as unknown and is never sent
 * again. From a backup that is every one still to be sent. On a change it is one whose attempt
 * had started; one only leased was never started (the lease comes first) and goes back to be
 * sent here.
 */
async function settleChatDeliveries(
  transaction: Transaction<DatabaseSchema>,
  kind: DeploymentAdoptionInput["kind"],
  now: Date,
) {
  const unknownStatuses =
    kind === "restore"
      ? (["pending", "leased", "attempt-started", "retryable-failed"] as const)
      : (["attempt-started"] as const);
  const rows = await transaction
    .selectFrom("bridgeDeliveries")
    .select("id")
    .where("status", "in", [...unknownStatuses, "leased"])
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  if (rows.length === 0) return;
  const unclaimed = { claimExpiresAt: null, claimOwner: null, claimTokenHash: null };
  await transaction
    .updateTable("bridgeDeliveries")
    .set({ ...unclaimed, lastError: movedMessage, status: "unknown", updatedAt: now })
    .where("status", "in", unknownStatuses)
    .execute();
  if (kind === "change")
    await transaction
      .updateTable("bridgeDeliveries")
      .set({ ...unclaimed, nextAttemptAt: now, status: "pending", updatedAt: now })
      .where("status", "=", "leased")
      .execute();
}

/**
 * A chat message the old Home may have taken in after the backup, starting work for it: it is
 * not taken in again here.
 */
async function settleChatIngress(transaction: Transaction<DatabaseSchema>, now: Date) {
  const rows = await transaction
    .selectFrom("channelIngressEvents")
    .select("id")
    .where("status", "in", ["pending", "leased"])
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  if (rows.length === 0) return;
  await transaction
    .updateTable("channelIngressEvents")
    .set({
      claimExpiresAt: null,
      claimOwner: null,
      claimTokenHash: null,
      lastError: movedMessage,
      processedAt: now,
      status: "ignored",
      updatedAt: now,
    })
    .where(
      "id",
      "in",
      rows.map(({ id }) => id),
    )
    .execute();
}

/**
 * After a restore, everything that authenticates to this Opensteer from outside signs in again,
 * because whatever ended it after the backup is not in the backup:
 *
 * - each connected agent's tokens end as its idle expiry ends them (the connection, its name and
 *   grant stay, shown as needing a new sign-in), its Disconnect set recorded first;
 * - every person's session ends;
 * - every device's Runner is refused until its owner, signed in again, binds a new session to it
 *   with the device's own key (`machine.session.bind`); a device nobody signs in on has to be
 *   added again. Its row, name, switches and allowed capabilities stay;
 * - every Chrome extension pairs again, and no setup code or enrollment issued before the backup
 *   is redeemed.
 */
async function signInAgainAfterRestore(
  database: Kysely<DatabaseSchema>,
  step: ReturnType<typeof settlementStep>,
  input: DeploymentAdoptionInput,
  now: Date,
) {
  const connections = await database
    .selectFrom("agentConnections")
    .select("id")
    .where("bridgeAccountId", "is", null)
    .where("revokedAt", "is", null)
    .where("expiresAt", ">", now)
    .orderBy("id")
    .execute();
  // Expiry is the end a token is checked against, so each connection stops signing in here.
  for (const { id } of connections)
    await step(async (transaction) => {
      await transaction
        .selectFrom("agentConnections")
        .select("id")
        .where("id", "=", id)
        .forNoKeyUpdate()
        .execute();
      await transaction
        .updateTable("agentConnections")
        .set({ expiresAt: now })
        .where("id", "=", id)
        .where("expiresAt", ">", now)
        .execute();
    });
  // Then each one's Disconnect set and the end of its tokens, as an expiry records them.
  await requestExpiredCleanups(database, now);

  await step(async (transaction) => {
    const runners = await transaction
      .selectFrom("runners")
      .select("id")
      .where("revokedAt", "is", null)
      .$if(input.promoteRunnerId !== undefined, (query) =>
        query.where("id", "!=", input.promoteRunnerId!),
      )
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
    if (runners.length > 0)
      await transaction
        .updateTable("runners")
        .set({
          // What a connection was handed under the old generation is stale. A device may have
          // connected many times since the backup and keeps the last generation it saw, which it
          // refuses to go back from: the restore jumps past any it could have seen, to the time.
          connectionGeneration: sql`greatest(connection_generation + 1, ${now.getTime()}::bigint)`,
          signInRequiredAt: now,
          updatedAt: now,
        })
        .where(
          "id",
          "in",
          runners.map(({ id }) => id),
        )
        .execute();
  });
  await step(async (transaction) => {
    // Delete every unconsumed browser pairing by state (never by expiry timestamp), so correcting
    // a fast target clock after Restore can never revive an unused pairing code.
    const pairings = await transaction
      .selectFrom("browserSourcePairings")
      .select("codeHash")
      .where("consumedAt", "is", null)
      .orderBy("codeHash")
      // FOR UPDATE: Deletes these rows.
      .forUpdate()
      .execute();
    if (pairings.length > 0)
      await transaction
        .deleteFrom("browserSourcePairings")
        .where(
          "codeHash",
          "in",
          pairings.map(({ codeHash }) => codeHash),
        )
        .execute();
    const sources = await transaction
      .selectFrom("browserSources")
      .select("id")
      .where("revokedAt", "is", null)
      .where("tokenHash", "not like", "signed-out:%")
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
    if (sources.length > 0)
      await transaction
        .updateTable("browserSources")
        .set({
          generation: sql`generation + 1`,
          tokenHash: sql`'signed-out:' || token_hash`,
          updatedAt: now,
        })
        .where(
          "id",
          "in",
          sources.map(({ id }) => id),
        )
        .execute();
  });
  await step(async (transaction) => {
    const sessions = await transaction
      .selectFrom("authSessions")
      .select("id")
      .orderBy("id")
      // FOR UPDATE: every session is deleted below.
      .forUpdate()
      .execute();
    if (sessions.length > 0)
      await transaction
        .deleteFrom("authSessions")
        .where(
          "id",
          "in",
          sessions.map(({ id }) => id),
        )
        .execute();
  });
}

/**
 * The services the Deployment ran beside its Host on the old computer (its messaging service)
 * are that computer's: each is removed as Remove removes a computer, and the Host here enrolls
 * its own under the same configured key (`rebindMainComputer` retires the old enrollments).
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
  if (services.length === 0) return;
  const owner = await database
    .selectFrom("personalSettings")
    .select("ownerId")
    .where("singletonKey", "=", "personal")
    .executeTakeFirst();
  if (!owner)
    throw new OpensteerError({
      code: "conflict",
      message: "The archive has a messaging service but no owner to remove it for",
    });
  for (const { id } of services)
    await step((transaction) =>
      revokeRunner(transaction, input.links, id, owner.ownerId, { allowDeployment: true }),
    );
}

/**
 * A moved schedule does not catch up: each one due before `dueBefore` continues from its next
 * occurrence, and says once that it skipped what it missed.
 */
async function skipMissedSchedules(
  step: ReturnType<typeof settlementStep>,
  input: DeploymentAdoptionInput,
  dueBefore: Date,
  now: Date,
): Promise<TriggerId[]> {
  const skipped: TriggerId[] = [];
  const since = input.archiveCreatedAt;
  const due = await step((transaction) =>
    transaction
      .selectFrom("triggers")
      .innerJoin("triggerRevisions", "triggerRevisions.id", "triggers.currentRevisionId")
      .select(["triggers.id", "triggers.nextFireAt", "triggerRevisions.source"])
      .where("triggers.kind", "=", "schedule")
      .where("triggers.status", "=", "active")
      .where("triggers.nextFireAt", input.kind === "restore" ? "<=" : "<", dueBefore)
      .orderBy("triggers.id")
      .execute(),
  );
  for (const trigger of due) {
    const source = TriggerSourceSchema.parse(trigger.source);
    if (source.kind !== "schedule") continue;
    const next = resumedScheduleFireAt(source.schedule, now);
    await step(async (transaction) => {
      await transaction
        .updateTable("triggers")
        .set({ nextFireAt: next, updatedAt: now })
        .where("id", "=", trigger.id)
        .execute();
      const then = next ? `it runs next at ${next.toISOString()}` : "it has no later run";
      await recordAutomationFailure(transaction, {
        detail:
          input.kind === "restore"
            ? `Opensteer was restored from a backup made ${since.toISOString()}. Runs due from ${trigger.nextFireAt!.toISOString()} until ${now.toISOString()} were skipped, not caught up; ${then}.`
            : `Opensteer moved to another computer from a copy made ${since.toISOString()}. The run due at ${trigger.nextFireAt!.toISOString()}, before the move, was skipped, not caught up; ${then}.`,
        reason: input.kind === "restore" ? "skipped-after-restore" : "skipped-after-move",
        triggerId: trigger.id,
      });
    });
    skipped.push(trigger.id);
  }
  return skipped;
}

/**
 * Exactly one main computer afterwards. The old one keeps its id, key, device, browser profiles
 * and history and is an ordinary computer of the owner's, so it can connect again as a device.
 * This computer's Runner enrolls as the main one when the Host starts, unless it already is a
 * device of this Opensteer (`promoteRunnerId`), in which case that Runner becomes the main one.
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
    .returning("ownerId")
    .executeTakeFirst();
  // The new main computer enrolls as an initial one, and the Host here enrolls its own services
  // under their configured keys: none of the old computer's Deployment-authored enrollments,
  // spent or not, may answer for them. Unconsumed enrollments (all of them on Restore; deployment-
  // authored ones on Change) are deleted by state so a clock correction can never revive them.
  const unconsumedEnrollments = await transaction
    .selectFrom("runnerEnrollments")
    .select("id")
    .where("consumedAt", "is", null)
    .$if(input.kind !== "restore", (query) => query.where("createdBy", "is", null))
    .orderBy("id")
    // FOR UPDATE: Deletes these rows.
    .forUpdate()
    .execute();
  if (unconsumedEnrollments.length > 0)
    await transaction
      .deleteFrom("runnerEnrollments")
      .where(
        "id",
        "in",
        unconsumedEnrollments.map(({ id }) => id),
      )
      .execute();
  const deploymentEnrollments = await transaction
    .selectFrom("runnerEnrollments")
    .select("id")
    .where("createdBy", "is", null)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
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

  const runners = await transaction
    .selectFrom("runners")
    .selectAll()
    .where((eb) =>
      eb.or([
        eb.and([eb("kind", "=", "main"), eb("ownerKind", "=", "deployment")]),
        ...(input.promoteRunnerId ? [eb("id", "=", input.promoteRunnerId)] : []),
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
    .where("id", "=", input.target.environmentId)
    .executeTakeFirst();
  const promote = input.promoteRunnerId
    ? runners.find((runner) => runner.id === input.promoteRunnerId)
    : undefined;
  if (input.promoteRunnerId) {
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
  // Each table's rows are taken in id order before they change.
  const changedRunnerIds = changes.map(({ runner }) => runner.id);
  if (changedRunnerIds.length > 0)
    await transaction
      .selectFrom("devices")
      .select("id")
      .where("id", "in", (eb) =>
        eb
          .selectFrom("deviceDrivers")
          .select("deviceId")
          .where("runnerId", "in", changedRunnerIds)
          .where("role", "=", "self"),
      )
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
  for (const { runner, to } of changes)
    await transaction
      .updateTable("devices")
      .set({
        ownerKind: to.ownerKind,
        ownerUserId: to.ownerUserId,
        kind: classifySelfDevice({ ...runner, ...to }).kind,
        // The computer made main holds a main computer's policy from now on, as a change the
        // person's clients are told of; the one stepping down keeps what it had.
        ...(to.kind === "main"
          ? {
              accessPolicy: sql<MachineAccessPolicy>`devices.access_policy || ${JSON.stringify(mainComputerPolicyFixed)}::jsonb`,
              accessPolicyRevision: sql<number>`devices.access_policy_revision + 1`,
            }
          : {}),
        updatedAt: now,
      })
      .where("id", "in", (eb) =>
        eb
          .selectFrom("deviceDrivers")
          .select("deviceId")
          .where("runnerId", "=", runner.id)
          .where("role", "=", "self"),
      )
      .execute();
  if (changedRunnerIds.length > 0)
    await transaction
      .selectFrom("executionEnvironments")
      .select("id")
      .where("runnerId", "in", changedRunnerIds)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
  for (const { runner, to } of changes)
    await transaction
      .updateTable("executionEnvironments")
      .set({ kind: to.kind })
      .where("runnerId", "=", runner.id)
      .execute();
  return {
    formerMainRunnerIds: mains.map((main) => main.id),
    promotedRunnerId: promote?.id ?? null,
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

/** Per-restore salt mixed into deterministic MCP token derivation; null until first Restore. */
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
