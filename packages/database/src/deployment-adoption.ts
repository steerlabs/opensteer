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
  const settled = await settleInFlightWork(database, input, now);
  return withDatabaseTransaction(database, async (transaction) => {
    let rebound: Omit<DeploymentAdoptionReport, keyof typeof settled> | undefined;
    // The Personal mutation fence first, as in every Personal write, then the identity lock.
    await repairPersonalStateInMigration(transaction, async () => {
      await sql`select pg_advisory_xact_lock(hashtextextended('opensteer-deployment-identity', 0))`.execute(
        transaction,
      );
      const deployment = await adoptedDeployment(transaction, input);
      const computers = await rebindMainComputer(transaction, input, now);
      const epoch = deployment.epoch + 1;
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
      await transaction
        .insertInto("deploymentPredecessors")
        .values({
          hostInstanceId: input.source.hostInstanceId,
          epoch: deployment.epoch,
          verificationKeys: jsonValue(input.source.verificationKeys),
          supersededAt: now,
        })
        .execute();
      rebound = { epoch, ...computers };
    });
    await sql`drop table ${sql.table(adoptionMarker)}`.execute(transaction);
    return { ...settled, ...rebound! };
  });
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

async function settleInFlightWork(
  database: Kysely<DatabaseSchema>,
  input: DeploymentAdoptionInput,
  now: Date,
) {
  const step = settlementStep(database);
  const unknown = { code: "outcome_unknown", message: movedMessage };
  // A Run the old computer was running, or (from a backup) may have started since: it ends
  // with an unproven stop, which holds its task until its computer proves the stop.
  const runs = await database
    .selectFrom("runs")
    .select("id")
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

  // An automation's firing the old computer was running.
  const running = await database
    .selectFrom("triggerOccurrences")
    .select(["id", "commandId", "triggerId"])
    .where("status", "=", "running")
    .orderBy("id")
    .execute();
  for (const occurrence of running)
    await step(async (transaction) => {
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

  // Controls the old Host sent and never heard back about. A steer is settled the way a Host
  // restart settles one; the rest stay unknown and are never sent again.
  const dispatched = await database
    .selectFrom("commands")
    .select(["id", "type"])
    .where("status", "=", "dispatched")
    .orderBy("id")
    .execute();
  for (const command of dispatched)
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

  const operationsSettledUnknown = await step((transaction) =>
    settleOrphanedAgentOperations(transaction, new Set()),
  );

  let occurrencesCanceled = 0;
  const automationsSkipped: TriggerId[] = [];
  if (input.kind === "restore") {
    // A backup's waiting firings may have run on the old computer since: none runs again.
    const pending = await database
      .selectFrom("triggerOccurrences")
      .select(["id", "commandId"])
      .where("status", "=", "pending")
      .orderBy("id")
      .execute();
    const canceled = { code: "restored_from_backup", message: movedMessage };
    for (const occurrence of pending)
      await step(async (transaction) => {
        await transaction
          .updateTable("triggerOccurrences")
          .set({ completedAt: now, error: jsonValue(canceled), status: "canceled", updatedAt: now })
          .where("id", "=", occurrence.id)
          .execute();
        await transaction
          .updateTable("commands")
          .set({ lastError: jsonValue(canceled), status: "failed", updatedAt: now })
          .where("id", "=", occurrence.commandId)
          .where("status", "=", "pending")
          .execute();
      });
    occurrencesCanceled = pending.length;
    automationsSkipped.push(...(await skipMissedSchedules(step, input.archiveCreatedAt, now)));
  }
  const commandAttemptsSettledUnknown = (await step(recoverCommandAttempts)).recovered;
  const shellSessionsEnded = await step((transaction) =>
    endAllOpenShellSessions(transaction, "host-shutdown"),
  );
  return {
    runsSettledUnknown: runs.length,
    commandsSettledUnknown: dispatched.length,
    occurrencesSettledUnknown: running.length,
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
  step: ReturnType<typeof settlementStep>,
  since: Date,
  now: Date,
): Promise<TriggerId[]> {
  const skipped: TriggerId[] = [];
  const due = await step((transaction) =>
    transaction
      .selectFrom("triggers")
      .innerJoin("triggerRevisions", "triggerRevisions.id", "triggers.currentRevisionId")
      .select(["triggers.id", "triggers.nextFireAt", "triggerRevisions.source"])
      .where("triggers.kind", "=", "schedule")
      .where("triggers.status", "=", "active")
      .where("triggers.nextFireAt", "<=", now)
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
      await recordAutomationFailure(transaction, {
        detail: `Opensteer was restored from a backup made ${since.toISOString()}. Runs due from ${trigger.nextFireAt!.toISOString()} until ${now.toISOString()} were skipped, not caught up; ${next ? `it runs next at ${next.toISOString()}` : "it has no later run"}.`,
        reason: "skipped-after-restore",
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
