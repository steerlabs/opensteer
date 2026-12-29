import {
  nonTerminalRunStatuses,
  OpensteerError,
  threadAccessModeAtMost,
  type AssignmentId,
  type EnvironmentId,
  type GrantId,
  type RunId,
  type RunnerId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { hasBackgroundWork } from "./background-work-store.js";
import { startedByAgent } from "./connection-liveness.js";
import { executePrepared } from "./connection.js";
import type { DatabaseSchema } from "./schema.js";
import { withPersonalReadTransaction } from "./personal-transaction.js";
import {
  delegatingConnectionStanding,
  executionEnvironmentAdmitted,
  liveDelegatingConnection,
  threadExecutionAdmitted,
} from "./resource-access.js";
import { cancelledAssignmentLineage, outstandingDelegation } from "./work-predicates.js";
type Database = Kysely<DatabaseSchema>;
export interface ActiveExecutionBindingInput {
  readonly lostExecution?: boolean;
  readonly bindingGeneration: number;
  readonly environmentId: EnvironmentId;
  readonly requestedBy: UserId;
  readonly runId: RunId;
  readonly runnerBootId: string;
  readonly runnerId: RunnerId;
  readonly threadId: ThreadId;
}
/** The Run and its active provider session, as one binding check reads them. */
export interface ExecutionBindingFacts {
  readonly environmentId: EnvironmentId;
  readonly finishIntent: unknown;
  readonly runHarnessInstanceId: string;
  readonly requestedBy: UserId;
  readonly runStatus: string;
  readonly runBindingGeneration: number | null;
  readonly threadId: ThreadId;
  readonly bindingGeneration: number | null;
  readonly providerSessionHarnessInstanceId: string;
  readonly leaseExpiresAt: Date | null;
  readonly runnerBootId: string | null;
  readonly runnerId: RunnerId | null;
  readonly providerSessionStatus: string;
  readonly revokedAt: Date | null;
}
export function executionBindingHolds(
  binding: ExecutionBindingFacts | undefined,
  input: ActiveExecutionBindingInput,
  now: number,
): boolean {
  return (
    binding !== undefined &&
    binding.finishIntent === null &&
    binding.environmentId === input.environmentId &&
    binding.runHarnessInstanceId === binding.providerSessionHarnessInstanceId &&
    binding.threadId === input.threadId &&
    binding.requestedBy === input.requestedBy &&
    binding.runnerId === input.runnerId &&
    binding.runnerBootId === input.runnerBootId &&
    binding.revokedAt === null &&
    binding.bindingGeneration === input.bindingGeneration &&
    binding.runBindingGeneration === input.bindingGeneration &&
    binding.leaseExpiresAt !== null &&
    (input.lostExecution === true || binding.leaseExpiresAt.getTime() > now) &&
    ["starting", "running", "waiting"].includes(binding.runStatus) &&
    !["stopped", "broken"].includes(binding.providerSessionStatus)
  );
}
export function refuseExecutionBinding(): never {
  throw new OpensteerError({
    code: "forbidden",
    message: "Execution capability came from a stale or invalid binding",
  });
}
export async function assertActiveExecutionBinding(
  database: Database,
  input: ActiveExecutionBindingInput,
  executionNow: () => number = Date.now,
): Promise<void> {
  const binding = await database
    .selectFrom("runs")
    .innerJoin("personalSettings", "personalSettings.ownerId", "runs.requestedBy")
    .innerJoin("providerSessions", "providerSessions.id", "runs.providerSessionId")
    .innerJoin("runners", "runners.id", "providerSessions.runnerId")
    .select([
      "runs.environmentId",
      "runs.finishIntent",
      "runs.harnessInstanceId as runHarnessInstanceId",
      "runs.requestedBy",
      "runs.status as runStatus",
      "runs.bindingGeneration as runBindingGeneration",
      "runs.threadId",
      "providerSessions.bindingGeneration",
      "providerSessions.harnessInstanceId as providerSessionHarnessInstanceId",
      "providerSessions.leaseExpiresAt",
      "providerSessions.runnerBootId",
      "providerSessions.runnerId",
      "providerSessions.status as providerSessionStatus",
      "runners.revokedAt",
    ])
    .where("runs.id", "=", input.runId)
    .where("providerSessions.active", "=", true)
    .executeTakeFirst();
  if (
    !executionBindingHolds(binding, input, executionNow()) ||
    (input.lostExecution !== true &&
      !(await admitThreadExecution(database, input.threadId, input.requestedBy)))
  )
    refuseExecutionBinding();
}
/**
 * The tasks with a Run executing on this Runner now: starting, running or waiting on its active
 * provider session. Turning a device's switch off stops these through the person's Stop.
 */
export async function threadsExecutingOnRunner(
  database: Database,
  runnerId: RunnerId,
): Promise<readonly { readonly threadId: ThreadId; readonly requestedBy: UserId }[]> {
  return database
    .selectFrom("runs")
    .innerJoin("providerSessions", "providerSessions.id", "runs.providerSessionId")
    .select(["runs.threadId", "runs.requestedBy"])
    .distinct()
    .where("providerSessions.runnerId", "=", runnerId)
    .where("providerSessions.active", "=", true)
    .where("runs.status", "in", ["starting", "running", "waiting"])
    .orderBy("runs.threadId")
    .execute();
}
/** The tasks at work for each starter, including work through a plugin. */
export function agentTasks(database: Database, ownerId: UserId, connectionIds: readonly string[]) {
  return database
    .selectFrom("threads")
    .innerJoin("agentConnections", (join) =>
      join.on((eb) =>
        eb.or([
          eb("agentConnections.id", "=", eb.ref("threads.originConnectionId")),
          eb.and([
            eb("threads.originConnectionId", "is", null),
            eb.exists(
              eb
                .selectFrom("runs")
                .select("runs.id")
                .whereRef("runs.threadId", "=", "threads.id")
                .whereRef("runs.connectionId", "=", "agentConnections.id")
                .where("runs.status", "in", nonTerminalRunStatuses),
            ),
          ]),
        ]),
      ),
    )
    .innerJoin("agentConnections as starter", (join) =>
      join.on(startedByAgent(sql.ref("starter.id"))),
    )
    .select(["threads.id", "threads.title", "starter.id as connectionId"])
    .where("threads.createdBy", "=", ownerId)
    .where("starter.userId", "=", ownerId)
    .where("threads.removedAt", "is", null)
    .where((eb) =>
      connectionIds.length ? eb("starter.id", "in", connectionIds) : sql<boolean>`false`,
    )
    .where((eb) =>
      eb.or([
        hasBackgroundWork("threads"),
        sql<boolean>`not threads.input_queue_paused and exists (
          select 1 from delegations where parent_thread_id = threads.id and ${outstandingDelegation()})`,
        sql<boolean>`threads.limit_recovery->>'autoResume' = 'true'`,
        eb.exists(
          eb
            .selectFrom("runs")
            .select("runs.id")
            .whereRef("runs.threadId", "=", "threads.id")
            .where("runs.status", "in", nonTerminalRunStatuses),
        ),
      ]),
    )
    .orderBy("threads.id");
}

/** The task Stop ledger survives reloads and counts each task once, even if cleanup retried. */
export function agentStops(database: Database, ownerId: UserId, connectionIds: readonly string[]) {
  return database
    .selectFrom("agentConnections as starter")
    .where("starter.userId", "=", ownerId)
    .where("starter.id", "in", connectionIds)
    .where("starter.stoppedAt", "is not", null)
    .select([
      "starter.id",
      sql<number>`(select count(distinct thread_id)::int from commands
        where requested_by = starter.user_id and type = 'thread.stop'
          and authority_source->>'stoppedByConnection' = starter.id
          and (authority_source->>'agentStoppedAt')::timestamptz = starter.stopped_at)`.as("tasks"),
      sql<boolean>`exists (select 1 from triggers join agent_connections
        on agent_connections.id = triggers.origin_connection_id
        where triggers.status = 'active' and ${startedByAgent(sql.ref("starter.id"))})`.as(
        "automations",
      ),
    ]);
}

export async function assignmentWasCancelled(
  database: Database,
  assignmentId: AssignmentId | null,
): Promise<boolean> {
  if (!assignmentId) return false;
  const { rows } = await sql<{ cancelled: boolean }>`
    select ${cancelledAssignmentLineage(sql<AssignmentId>`${assignmentId}`)} as cancelled
  `.execute(database);
  return rows[0]!.cancelled;
}

export async function assertActiveGrant(
  database: Database,
  input: ActiveExecutionBindingInput & {
    readonly grantId?: GrantId | undefined;
  },
  executionNow: () => number = Date.now,
): Promise<RunLineage> {
  const query = database
    .selectFrom("runs")
    .innerJoin("threads", "threads.id", "runs.threadId")
    .innerJoin("personalSettings", "personalSettings.ownerId", "runs.requestedBy")
    .innerJoin("users", "users.id", "personalSettings.ownerId")
    .innerJoin("providerSessions", "providerSessions.id", "runs.providerSessionId")
    .innerJoin("runners", "runners.id", "providerSessions.runnerId")
    // The task's environment on the runner the Run is bound to, still one the person's work may
    // use (the one predicate): the computer it was admitted on, as it stands now.
    .leftJoin("executionEnvironments", (join) =>
      join
        .onRef("executionEnvironments.id", "=", "threads.environmentId")
        .onRef("executionEnvironments.runnerId", "=", "providerSessions.runnerId")
        .on(
          executionEnvironmentAdmitted(
            sql.ref("executionEnvironments.id"),
            sql.ref("runs.requestedBy"),
          ),
        ),
    )
    .select((eb) => [
      "runs.environmentId",
      "runs.finishIntent",
      "runs.harnessInstanceId as runHarnessInstanceId",
      "runs.requestedBy",
      "runs.status as runStatus",
      "runs.bindingGeneration as runBindingGeneration",
      "runs.threadId",
      "runs.assignmentId",
      "runs.connectionId",
      "runs.admittedGrantRevision",
      "runs.admittedAccessMode",
      "threads.originConnectionId",
      "users.disabledAt as ownerDisabledAt",
      "providerSessions.bindingGeneration",
      "providerSessions.harnessInstanceId as providerSessionHarnessInstanceId",
      "providerSessions.leaseExpiresAt",
      "providerSessions.runnerBootId",
      "providerSessions.runnerId",
      "providerSessions.status as providerSessionStatus",
      "runners.revokedAt",
      "executionEnvironments.id as availableEnvironmentId",
      eb
        .selectFrom("grants")
        .select(
          sql<boolean>`count(*) = 1 and coalesce(bool_and(grants.runner_id = ${input.runnerId} and grants.runner_boot_id = ${input.runnerBootId}), false)`.as(
            "matched",
          ),
        )
        .where("grants.runId", "=", input.runId)
        .where("grants.status", "=", "active")
        .where("grants.bindingGeneration", "=", input.bindingGeneration)
        .$if(input.grantId !== undefined, (query) => query.where("grants.id", "=", input.grantId!))
        .where((geb) =>
          geb.not(
            geb.exists(
              geb
                .selectFrom("runAttempts")
                .select("id")
                .whereRef("runAttempts.runId", "=", "grants.runId")
                .whereRef("runAttempts.bindingGeneration", "=", "grants.bindingGeneration")
                .whereRef("runAttempts.runnerId", "=", "grants.runnerId")
                .whereRef("runAttempts.runnerBootId", "=", "grants.runnerBootId")
                .where("runAttempts.terminalEvidenceAt", "is not", null),
            ),
          ),
        )
        .as("hasActiveGrant"),
    ])
    .where("runs.id", "=", input.runId)
    .where("personalSettings.singletonKey", "=", "personal")
    .where("providerSessions.active", "=", true);
  // Every tool call asks this several times, and planning it costs ten times what running it does.
  const {
    rows: [row],
  } = await executePrepared(database, query);
  const threadAdmitted =
    row !== undefined && row.ownerDisabledAt === null && row.availableEnvironmentId !== null;
  if (
    !row ||
    !executionBindingHolds(row, input, executionNow()) ||
    (input.lostExecution !== true && !threadAdmitted)
  )
    refuseExecutionBinding();
  if (!row.hasActiveGrant)
    throw new OpensteerError({
      code: "forbidden",
      message: "Run tool authority has ended",
    });
  // A native personal Run with no delegation or connection completes in one atomic MVCC read.
  if (row.assignmentId === null && row.connectionId === null)
    return { agentConnectionId: null, taskOriginConnectionId: row.originConnectionId };
  // Delegated and connected-agent Runs keep one repeatable-read snapshot across the grant,
  // delegation ancestry and connection rows.
  if (!database.isTransaction) {
    return withPersonalReadTransaction(database, (transaction) =>
      assertActiveGrant(transaction, input, executionNow),
    );
  }
  if (await assignmentWasCancelled(database, row.assignmentId))
    throw new OpensteerError({
      code: "forbidden",
      message: "Run tool authority has ended",
    });
  if (row.connectionId) {
    // Its lineage still holds the computer the Run works on, read in the standing statement.
    const connection = await liveDelegatingConnection(
      database,
      input.requestedBy,
      row.connectionId,
      { computer: { environmentId: input.environmentId } },
    ).catch((error: unknown) => {
      if (error instanceof OpensteerError && error.code === "not_found") refuseExecutionBinding();
      throw error;
    });
    if (
      row.runBindingGeneration !== input.bindingGeneration ||
      (connection.cleanupMinimumGrantRevision !== null &&
        (row.admittedGrantRevision === null ||
          row.admittedGrantRevision < connection.cleanupMinimumGrantRevision ||
          (row.admittedGrantRevision === connection.cleanupMinimumGrantRevision &&
            connection.cleanupMaximumMode !== null &&
            (row.admittedAccessMode === null ||
              !threadAccessModeAtMost(row.admittedAccessMode, connection.cleanupMaximumMode)))))
    )
      refuseExecutionBinding();
  }
  return { agentConnectionId: row.connectionId, taskOriginConnectionId: row.originConnectionId };
}
/** Whom an authenticated Run works for, from the row that authenticated it. */
export interface RunLineage {
  readonly agentConnectionId: string | null;
  readonly taskOriginConnectionId: string | null;
}
/**
 * New work in a task: the task's environment, and the connection it would work for, if any,
 * still live and still granted Tasks. Receipts and cleanup of work already admitted never ask this.
 */
export async function admitLineageExecution(
  database: Database,
  input: {
    readonly threadId: ThreadId;
    readonly userId: UserId;
    readonly agentConnectionId: string | null;
  },
): Promise<{ readonly environmentId: EnvironmentId } | null> {
  const admission = await admitThreadExecution(database, input.threadId, input.userId);
  if (!admission || !input.agentConnectionId) return admission;
  return (await liveDelegatingConnection(database, input.userId, input.agentConnectionId, {
    computer: { threadId: input.threadId },
  }).then(
    () => true,
    () => false,
  ))
    ? admission
    : null;
}
/**
 * The same admission, telling held from lost: the connection's standing is read first, in one
 * statement, so a chat that is waiting is `waiting` whatever else is true, and one that is live
 * is never reported lost because its account changed between two reads.
 */
export async function lineageExecutionStanding(
  database: Database,
  input: {
    readonly threadId: ThreadId;
    readonly userId: UserId;
    readonly agentConnectionId: string | null;
  },
  options?: {
    /** Lock the anchor `threads` row (`FOR SHARE`) in the same statement as the standing read. */
    readonly lockAnchor?: boolean;
    readonly requireOpenTask?: boolean;
  },
): Promise<
  | { readonly kind: "admitted"; readonly environmentId: EnvironmentId }
  | { readonly kind: "waiting" }
  | {
      readonly kind: "held";
      readonly reason: "previous-stop-unconfirmed";
      readonly environmentId: EnvironmentId;
    }
  | { readonly kind: "lost" }
> {
  if (input.agentConnectionId) {
    // Its lineage still holds the task's computer, read in the same standing statement: work of
    // a connection that no longer holds that computer is lost (automations, watches, recovery).
    const standing = await delegatingConnectionStanding(
      database,
      input.userId,
      input.agentConnectionId,
      { threadId: input.threadId },
    );
    if (standing === "waiting") return { kind: "waiting" };
    if (standing === "ended") return { kind: "lost" };
  }
  let query = database
    .selectFrom("threads")
    .select(["threads.environmentId", "threads.unconfirmedStopRunId"])
    .where("threads.id", "=", input.threadId)
    .where(threadExecutionAdmitted(input.userId));
  if (options?.requireOpenTask) {
    query = query
      .where("threads.doneAt", "is", null)
      .where("threads.removedAt", "is", null)
      .where("threads.status", "!=", "archived");
  }
  if (options?.lockAnchor) query = query.forShare();
  const row = await query.executeTakeFirst();
  if (!row) return { kind: "lost" };
  if (row.unconfirmedStopRunId !== null) {
    return {
      kind: "held",
      reason: "previous-stop-unconfirmed",
      environmentId: row.environmentId,
    };
  }
  return { kind: "admitted", environmentId: row.environmentId };
}
export async function admitThreadExecution(
  database: Database,
  threadId: ThreadId,
  userId: UserId,
): Promise<{
  readonly environmentId: EnvironmentId;
} | null> {
  const row = await database
    .selectFrom("threads")
    .select("threads.environmentId")
    .where("threads.id", "=", threadId)
    .where(threadExecutionAdmitted(userId))
    .executeTakeFirst();
  return row ?? null;
}
