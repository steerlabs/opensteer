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
import { TriggerSourceSchema } from "@opensteer/triggers";
import { sql, type Kysely, type Transaction } from "kysely";
import { settleOrphanedAgentOperations } from "./agent-session-store.js";
import { recordAutomationFailure } from "./automation-failure-store.js";
import { recoverCommandAttempts } from "./command-attempts.js";
import { markSteerUnknown } from "./command-store.js";
import { withDatabaseTransaction } from "./connection.js";
import { classifySelfDevice } from "./device-inventory-store.js";
import { endAllOpenShellSessions } from "./machine-store.js";
import { repairPersonalStateInMigration } from "./personal-mutation.js";
import { finalizeRunTransaction } from "./run-finalization.js";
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

/** Marks the database as an adoption in progress. Refused unless the database is empty. */
export async function beginDeploymentAdoption(
  database: Kysely<DatabaseSchema>,
  archiveId: string,
): Promise<void> {
  await withDatabaseTransaction(database, async (transaction) => {
    await sql`select pg_advisory_xact_lock(hashtextextended('opensteer-deployment-identity', 0))`.execute(
      transaction,
    );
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
  });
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
 * Completes an adoption in one transaction, after the archive's database is restored and
 * migrated: this computer becomes the Deployment's Host, whatever the old computer had in flight
 * settles as unknown, the old main computer becomes an ordinary device, and the marker goes. The
 * Host then starts through the unchanged `ensureDeployment` check.
 */
export async function completeDeploymentAdoption(
  database: Kysely<DatabaseSchema>,
  input: DeploymentAdoptionInput,
  now = new Date(),
): Promise<DeploymentAdoptionReport> {
  return withDatabaseTransaction(database, async (transaction) => {
    if (!(await deploymentAdoptionUnfinished(transaction)))
      throw new OpensteerError({ code: "conflict", message: "No adoption is in progress here" });
    await sql`select pg_advisory_xact_lock(hashtextextended('opensteer-deployment-identity', 0))`.execute(
      transaction,
    );
    const deployment = await transaction
      .selectFrom("deployments")
      .selectAll()
      .where("singletonKey", "=", "primary")
      .forNoKeyUpdate()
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
    if (input.source.hostInstanceId === input.target.hostInstanceId)
      throw new OpensteerError({
        code: "conflict",
        message: "This computer's Host instance is the one the archive came from",
      });
    const epoch = deployment.epoch + 1;
    await transaction
      .insertInto("deploymentPredecessors")
      .values({
        hostInstanceId: input.source.hostInstanceId,
        epoch: deployment.epoch,
        verificationKeys: jsonValue(input.source.verificationKeys),
        supersededAt: now,
      })
      .execute();
    await transaction
      .updateTable("deployments")
      .set({
        activeHostInstanceId: input.target.hostInstanceId,
        canonicalOrigin: input.target.canonicalOrigin,
        deploymentShape: jsonValue(input.target.deploymentShape),
        epoch,
        lifecycle: "active",
        updatedAt: now,
      })
      .where("id", "=", deployment.id)
      .execute();

    const settled = await settleInFlightWork(transaction, input, now);
    const computers = await rebindMainComputer(transaction, input, now);
    await sql`drop table ${sql.table(adoptionMarker)}`.execute(transaction);
    return { epoch, ...settled, ...computers };
  });
}

async function settleInFlightWork(
  transaction: Transaction<DatabaseSchema>,
  input: DeploymentAdoptionInput,
  now: Date,
) {
  const unknown = { code: "outcome_unknown", message: movedMessage };
  let runsSettledUnknown = 0;
  let commandsSettledUnknown = 0;
  let occurrencesSettledUnknown = 0;
  let occurrencesCanceled = 0;
  let operationsSettledUnknown = 0;
  const automationsSkipped: TriggerId[] = [];
  await repairPersonalStateInMigration(transaction, async () => {
    // A Run the old computer was running, or (from a backup) may have started since: it ends
    // with an unproven stop, which holds its task until its computer proves the stop.
    const runs = await transaction
      .selectFrom("runs")
      .select(["id", "status", "executeClaimState"])
      .where((eb) =>
        input.kind === "restore"
          ? eb.or([
              eb("status", "in", ["starting", "running", "waiting"]),
              eb.and([eb("status", "=", "queued"), eb("executeClaimState", "=", "claimed")]),
            ])
          : eb("status", "in", ["starting", "running", "waiting"]),
      )
      .orderBy("id")
      .execute();
    for (const run of runs) {
      await finalizeRunTransaction(transaction, {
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
      });
      runsSettledUnknown += 1;
    }

    // An automation's firing the old computer was running.
    const running = await transaction
      .selectFrom("triggerOccurrences")
      .select(["id", "commandId", "triggerId"])
      .where("status", "=", "running")
      .orderBy("id")
      .execute();
    for (const occurrence of running) {
      await transaction
        .updateTable("commands")
        .set({ lastError: jsonValue(unknown), status: "unknown", updatedAt: now })
        .where("id", "=", occurrence.commandId)
        .where("status", "in", ["pending", "dispatched"])
        .execute();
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
      await recordAutomationFailure(transaction, {
        detail: movedMessage,
        occurrenceId: occurrence.id,
        reason: "started-unknown",
        triggerId: occurrence.triggerId,
      });
      occurrencesSettledUnknown += 1;
    }

    // Controls the old Host sent and never heard back about. A steer is settled the way a Host
    // restart settles one; the rest stay unknown and are never sent again.
    const dispatched = await transaction
      .selectFrom("commands")
      .select(["id", "type"])
      .where("status", "=", "dispatched")
      .orderBy("id")
      .execute();
    for (const command of dispatched) {
      if (command.type === "run.steer")
        await markSteerUnknown(transaction, command.id, movedMessage);
      else
        await transaction
          .updateTable("commands")
          .set({ lastError: jsonValue(unknown), status: "unknown", updatedAt: now })
          .where("id", "=", command.id)
          .where("status", "=", "dispatched")
          .execute();
      commandsSettledUnknown += 1;
    }

    operationsSettledUnknown = await settleOrphanedAgentOperations(transaction, new Set());

    if (input.kind === "restore") {
      // A backup's waiting firings may have run on the old computer since: none runs again.
      const pending = await transaction
        .selectFrom("triggerOccurrences")
        .select(["id", "commandId", "triggerId"])
        .where("status", "=", "pending")
        .orderBy("id")
        .execute();
      const canceled = { code: "restored_from_backup", message: movedMessage };
      for (const occurrence of pending) {
        await transaction
          .updateTable("commands")
          .set({ lastError: jsonValue(canceled), status: "failed", updatedAt: now })
          .where("id", "=", occurrence.commandId)
          .where("status", "=", "pending")
          .execute();
        await transaction
          .updateTable("triggerOccurrences")
          .set({ completedAt: now, error: jsonValue(canceled), status: "canceled", updatedAt: now })
          .where("id", "=", occurrence.id)
          .execute();
        occurrencesCanceled += 1;
      }
      automationsSkipped.push(
        ...(await skipMissedSchedules(transaction, input.archiveCreatedAt, now)),
      );
    }
  });
  const commandAttemptsSettledUnknown = (await recoverCommandAttempts(transaction)).recovered;
  const shellSessionsEnded = await endAllOpenShellSessions(transaction, "host-shutdown");
  return {
    runsSettledUnknown,
    commandsSettledUnknown,
    occurrencesSettledUnknown,
    occurrencesCanceled,
    operationsSettledUnknown,
    commandAttemptsSettledUnknown,
    shellSessionsEnded,
    automationsSkipped,
  };
}

/**
 * A restored schedule does not catch up: each one due since the backup continues from its next
 * occurrence, and says once that it skipped what it missed.
 */
async function skipMissedSchedules(
  transaction: Transaction<DatabaseSchema>,
  since: Date,
  now: Date,
): Promise<TriggerId[]> {
  const due = await transaction
    .selectFrom("triggers")
    .innerJoin("triggerRevisions", "triggerRevisions.id", "triggers.currentRevisionId")
    .select(["triggers.id", "triggers.nextFireAt", "triggerRevisions.source"])
    .where("triggers.kind", "=", "schedule")
    .where("triggers.status", "=", "active")
    .where("triggers.nextFireAt", "<=", now)
    .orderBy("triggers.id")
    .execute();
  const skipped: TriggerId[] = [];
  for (const trigger of due) {
    const source = TriggerSourceSchema.parse(trigger.source);
    if (source.kind !== "schedule") continue;
    const next = resumedScheduleFireAt(source.schedule, now);
    await transaction
      .updateTable("triggers")
      .set({ nextFireAt: next, updatedAt: now })
      .where("id", "=", trigger.id)
      .execute();
    await recordAutomationFailure(transaction, {
      detail: `Opensteer was restored from a backup made ${since.toISOString()}. Runs due from ${trigger.nextFireAt!.toISOString()} until ${now.toISOString()} were skipped, not caught up; ${next ? `it runs next at ${next.toISOString()}` : "it has no later run"}.`,
      reason: "skipped-after-restore",
      triggerId: trigger.id,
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
 */
async function rebindMainComputer(
  transaction: Transaction<DatabaseSchema>,
  input: DeploymentAdoptionInput,
  now: Date,
) {
  const settings = await transaction
    .selectFrom("personalSettings")
    .select(["ownerId"])
    .where("singletonKey", "=", "personal")
    .forNoKeyUpdate()
    .executeTakeFirst();
  const mains = await transaction
    .selectFrom("runners")
    .selectAll()
    .where("kind", "=", "main")
    .where("ownerKind", "=", "deployment")
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  if (mains.length > 0 && !settings)
    throw new OpensteerError({
      code: "conflict",
      message: "The archive has a main computer but no owner to give it to",
    });
  for (const main of mains) {
    const demoted = {
      kind: "local" as const,
      ownerKind: "user" as const,
      ownerUserId: settings!.ownerId,
    };
    await transaction
      .updateTable("runners")
      .set({ ...demoted, updatedAt: now })
      .where("id", "=", main.id)
      .execute();
    await transaction
      .updateTable("executionEnvironments")
      .set({ kind: "local" })
      .where("runnerId", "=", main.id)
      .execute();
    const device = classifySelfDevice({ ...main, ...demoted });
    await transaction
      .updateTable("devices")
      .set({
        ownerKind: "user",
        ownerUserId: settings!.ownerId,
        kind: device.kind,
        updatedAt: now,
      })
      .where("id", "in", (eb) =>
        eb
          .selectFrom("deviceDrivers")
          .select("deviceId")
          .where("runnerId", "=", main.id)
          .where("role", "=", "self"),
      )
      .execute();
  }
  // The new main computer enrolls as an initial one: the old main enrollments, spent or not, must
  // not answer for it.
  await transaction
    .updateTable("runnerEnrollments")
    .set({
      idempotencyKey: sql<string>`idempotency_key || ${`:before-epoch-${input.source.epoch + 1}`}`,
      expiresAt: sql<Date>`least(expires_at, ${now})`,
    })
    .where("runnerKind", "=", "main")
    .where("ownerKind", "=", "deployment")
    .execute();

  const environment = await transaction
    .selectFrom("executionEnvironments")
    .select(["id", "runnerId"])
    .where("id", "=", input.target.environmentId)
    .executeTakeFirst();
  let promotedRunnerId: RunnerId | null = null;
  if (input.promoteRunnerId) {
    const runner = await transaction
      .selectFrom("runners")
      .selectAll()
      .where("id", "=", input.promoteRunnerId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (
      !runner ||
      runner.revokedAt !== null ||
      runner.ephemeral ||
      runner.ownerKind !== "user" ||
      runner.ownerUserId !== settings?.ownerId ||
      !runner.allowedModules.includes("agents")
    )
      throw new OpensteerError({
        code: "conflict",
        message: "That computer is not one of the owner's computers that can become the main one",
      });
    if (environment?.runnerId !== runner.id)
      throw new OpensteerError({
        code: "conflict",
        message: "This computer's configured environment is not the promoted computer's own",
      });
    const promoted = { kind: "main" as const, ownerKind: "deployment" as const, ownerUserId: null };
    await transaction
      .updateTable("runners")
      .set({ ...promoted, updatedAt: now })
      .where("id", "=", runner.id)
      .execute();
    await transaction
      .updateTable("executionEnvironments")
      .set({ kind: "main" })
      .where("runnerId", "=", runner.id)
      .execute();
    await transaction
      .updateTable("devices")
      .set({
        ownerKind: "deployment",
        ownerUserId: null,
        kind: classifySelfDevice({ ...runner, ...promoted }).kind,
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
    promotedRunnerId = runner.id;
  } else if (environment) {
    throw new OpensteerError({
      code: "conflict",
      message:
        "This computer's configured environment already belongs to a computer of this Opensteer",
    });
  }
  // The Agent home moves to the new main computer once its Runner reports where it is.
  await transaction
    .updateTable("personalSettings")
    .set({ agentHomeRebind: true })
    .where("singletonKey", "=", "personal")
    .execute();
  return { formerMainRunnerIds: mains.map((main) => main.id), promotedRunnerId };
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
