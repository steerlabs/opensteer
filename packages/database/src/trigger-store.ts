import {
  acceptsManualRun,
  cancelStoppedDispatch,
  firingMayRun,
  firingOutcome,
  firingStopped,
  manualFiring,
  pausedRunPrefix,
} from "./firing-policy.js";
import { environmentAgentsOff, taskFollowsMainComputer } from "./device-store.js";
import { automationProposalThreads, closeAutomationProposals } from "./command-proposal-reach.js";
import { lockRequestThreads } from "./request-persistence.js";
import { outsideName } from "@opensteer/shared/outsideName";
import { personalSettings, requirePersonalOwner } from "./personal-settings-store.js";
import {
  commitPersonalMutation,
  wakeExecutionCommands,
  wakePausedTriggerInterrupts,
  wakeWatches,
  wakeLimitRecovery,
  wakeTriggerSchedules,
} from "./personal-mutation.js";
import { TransactionScopeChanged } from "./connection.js";
import { storableText } from "./storable-json.js";
import { jsonValue, lockCommandIdempotency } from "./store-primitives.js";
import { createHash } from "node:crypto";
import {
  minThreadAccessMode,
  CommandIdSchema,
  IsoDateTimeSchema,
  ModelSelectionSchema,
  OpensteerError,
  createId,
  type CommandId,
  type EnvironmentId,
  type RunnerId,
  type Run,
  type ThreadAccessMode,
  type ThreadId,
  type TriggerId,
  type TriggerOccurrenceId,
  type TriggerRevisionId,
  type TriggerWatchActivationId,
  type UserId,
  programsHeld,
} from "@opensteer/core";
import {
  AutomationScriptSchema,
  MAX_PENDING_TRIGGER_OCCURRENCES,
  RETAINED_OUTPUT_OCCURRENCES,
  TRIGGER_SCRIPT_UPDATE_REASON,
  TRIGGER_WEBHOOK_ADDRESS_REPLACED_REASON,
  TRIGGER_WEBHOOK_UPDATE_REASON,
  WATCH_CRASH_NOTICE_THRESHOLD,
  WATCH_HEALTHY_WINDOW_MS,
  TriggerOccurrenceSchema,
  TriggerScriptEventSchema,
  TriggerRevisionSchema,
  TriggerSchema,
  TriggerSourceSchema,
  TriggerSummarySchema,
  TriggerWatchActivationSchema,
  cronExpressionForDisplay,
  cronLimitReason,
  cronSaveReason,
  firstTriggerFireAt,
  nextTriggerFireAfter,
  shortCronFields,
  triggerOccurrenceErrorMessage,
  validateTriggerSchedule,
  type AutomationPausedBy,
  type AutomationScript,
  type Trigger,
  type TriggerExecutionOutput,
  type TriggerOccurrence,
  type TriggerScriptEvent,
  type TriggerRevision,
  type TriggerSource,
  type TriggerListCursor,
  type TriggerSummary,
  type TriggerWatchActivation,
} from "@opensteer/triggers";
import { sql, type Kysely, type Selectable, type Transaction } from "kysely";
import {
  connectionIsWaiting,
  homeWorkHeld,
  lineagePersonalContext,
  liveDelegatingConnection,
  meetsConnectionFloor,
  sendEligible,
  type AgentConnectionAuthority,
  type ComputerTarget,
} from "./resource-access.js";
import { lineageExecutionStanding } from "./execution-authority.js";
import { PrincipalIdSchema } from "@opensteer/channel-core";
import type {
  DatabaseSchema,
  TriggerOccurrenceTable,
  TriggerWatchActivationTable,
} from "./schema.js";
import { admitThreadExecution } from "./execution-authority.js";
import { isFinalScheduledOccurrence, recordAutomationFailure } from "./automation-failure-store.js";
import { runFromRow } from "./thread-row-mappers.js";
import { createThreadInTransaction, readTask } from "./thread-store.js";
import { companyOf } from "./company.js";
import {
  agentsHeld,
  connectionEnded,
  liveConnection,
  connectionWaits,
  stoppedBy,
  startedByAgent,
  firingStopped as agentFiringStopped,
} from "./connection-liveness.js";
import { assertDelegationDepth } from "./thread-lineage.js";
import type { Thread } from "@opensteer/core";
import { administrationCommand, type CommandIdentity } from "./administration-command.js";
type TriggerRow = Selectable<DatabaseSchema["triggers"]>;
type TriggerRevisionRow = Selectable<DatabaseSchema["triggerRevisions"]>;
type TriggerOccurrenceRow = Selectable<TriggerOccurrenceTable>;
type TriggerWatchActivationRow = Selectable<TriggerWatchActivationTable>;
const executableProgram = sql<boolean>`trigger_revisions.script is not null`;
const noAutomationPauseReason =
  "Paused because a chat that anyone in the conversation can message can't have an automation.";
const triggerAuthorityLossPauseReason =
  "Paused because its conversation could not run when it was due.";
interface CreateTriggerInput {
  readonly actorThreadId: ThreadId | null;
  readonly commandIdentity?: Pick<CommandIdentity, "admit">;
  /** The external agent connection the actor works for, checked under this mutation's fence. */
  readonly actorConnectionId?: string;
  readonly anchorThreadId: ThreadId;
  readonly createdBy: UserId;
  readonly idempotencyKey: string;
  readonly name: string;
  /**
   * Runs it in a new task linked under the anchor by parent link alone: no
   * Assignment, off the task list, shown in the anchor's family.
   */
  readonly ownTask?: true;
  readonly script: AutomationScript;
  readonly source: TriggerSource;
  readonly webhookRouteKey?: string;
}
export interface TriggerDetail {
  readonly anchorThread: Thread | null;
  readonly activation: TriggerWatchActivation | null;
  readonly anchorThreadTitle: string;
  readonly createdByThreadTitle: string | null;
  readonly downstreamRuns: readonly {
    readonly occurrenceId: TriggerOccurrenceId;
    readonly run: Run;
    readonly threadTitle: string;
  }[];
  readonly downstreamRunsTruncated: boolean;
  readonly occurrences: readonly TriggerOccurrence[];
  readonly revision: TriggerRevision;
  readonly trigger: Trigger;
}
export interface RunningFiringRef {
  readonly commandId: CommandId;
  readonly environmentId: EnvironmentId;
  readonly executionGeneration: number;
  readonly occurrenceId: TriggerOccurrenceId;
  readonly runnerBootId: string;
  readonly runnerId: RunnerId;
}
export interface TriggerDispatchContext {
  readonly anchorThread: {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
  };
  readonly encryptedSecrets: Buffer | null;
  readonly occurrence: TriggerOccurrence;
  readonly revision: TriggerRevision;
  readonly script: AutomationScript | null;
  readonly trigger: Trigger;
  readonly webhookBody?: Buffer | null;
  readonly agentHome: import("@opensteer/core").ComputerFolder;
}

export interface WatchActivationContext {
  readonly activation: TriggerWatchActivation;
  readonly connectionId?: string;
  readonly agentHome: import("@opensteer/core").ComputerFolder;
}
export interface ActiveWatchBindingInput {
  readonly activationId: TriggerWatchActivationId;
  readonly anchorThreadId: ThreadId;
  readonly createdBy: UserId;
  readonly environmentId: EnvironmentId;
  readonly executionGeneration: number;
  /** True at new-launch/reconcile hand-off boundaries; false for already-running Watch tool calls. */
  readonly rejectHeldAnchor?: boolean;
  readonly revisionId: TriggerRevisionId;
  readonly triggerId: TriggerId;
}
export interface ActiveTriggerExecutionBindingInput {
  readonly environmentId: EnvironmentId;
  readonly executionGeneration: number;
  readonly occurrenceId: TriggerOccurrenceId;
  /** True at new-dispatch hand-off boundaries; false for already-running firing tool calls. */
  readonly rejectHeldAnchor?: boolean;
  readonly requestedBy: UserId;
  readonly runnerBootId: string;
  readonly runnerId: RunnerId;
  readonly threadId: ThreadId;
}

interface TriggerBindingAuthorityRow {
  readonly admittedAccessMode: ThreadAccessMode | null;
  readonly admittedGrantRevision: number | null;
  readonly anchorThreadId: ThreadId;
  readonly createdBy: UserId;
  readonly originConnectionId: string | null;
  readonly threadDoneAt: Date | null;
  readonly threadRemovedAt: Date | null;
  readonly threadStatus: string;
  readonly firingMayRun: boolean;
}

/**
 * The ONE firing authority rule (Z6 / Rule 1), called by tool token auth, on-demand proxy
 * token renewal (`activeFiringCapabilityScope`), and Runner firing attach (`attachRunnerFirings`):
 * the occurrence must be allowed, its anchor task must not be done/archived/removed, its hosting
 * environment must be available, and any originating connected agent must still be live, hold
 * Tasks, and satisfy the admitted grant/mode floor.
 */
async function triggerBindingAuthorityHolds(
  database: Kysely<DatabaseSchema> | Transaction<DatabaseSchema>,
  row: TriggerBindingAuthorityRow,
): Promise<boolean> {
  if (
    !row.firingMayRun ||
    row.threadStatus === "archived" ||
    row.threadDoneAt !== null ||
    row.threadRemovedAt !== null
  ) {
    return false;
  }
  if (!(await admitThreadExecution(database, row.anchorThreadId, row.createdBy))) {
    return false;
  }
  if (!row.originConnectionId) return true;
  try {
    // Its lineage still holds the anchor task's computer, in the same standing statement.
    const connection = await liveDelegatingConnection(
      database,
      row.createdBy,
      row.originConnectionId,
      { computer: { threadId: row.anchorThreadId } },
    );
    return meetsConnectionFloor(connection, row.admittedGrantRevision, row.admittedAccessMode);
  } catch (error) {
    if (
      error instanceof OpensteerError &&
      (error.code === "forbidden" || error.code === "not_found")
    ) {
      return false;
    }
    throw error;
  }
}

/** Validates every fact carried by a Trigger execution capability. */
export async function assertActiveTriggerExecutionBinding(
  database: Kysely<DatabaseSchema> | Transaction<DatabaseSchema>,
  input: ActiveTriggerExecutionBindingInput,
): Promise<void> {
  const row = await database
    .selectFrom("triggerOccurrences")
    .innerJoin("triggers", "triggers.id", "triggerOccurrences.triggerId")
    .innerJoin("threads", "threads.id", "triggers.anchorThreadId")
    .select([
      "triggers.anchorThreadId",
      "triggers.createdBy",
      "triggers.originConnectionId",
      firingMayRun.as("firingMayRun"),
      "threads.doneAt as threadDoneAt",
      "threads.removedAt as threadRemovedAt",
      "threads.status as threadStatus",
      "triggerOccurrences.admittedGrantRevision",
      "triggerOccurrences.admittedAccessMode",
      agentFiringStopped.as("agentStopped"),
    ])
    .$if(Boolean(input.rejectHeldAnchor), (qb) =>
      qb.select("threads.unconfirmedStopRunId as threadUnconfirmedStopRunId"),
    )
    .where("triggerOccurrences.id", "=", input.occurrenceId)
    .where("triggerOccurrences.environmentId", "=", input.environmentId)
    .where("triggerOccurrences.executionGeneration", "=", input.executionGeneration)
    .where("triggerOccurrences.runnerId", "=", input.runnerId)
    .where("triggerOccurrences.runnerBootId", "=", input.runnerBootId)
    .where("triggerOccurrences.status", "=", "running")
    .where("triggers.anchorThreadId", "=", input.threadId)
    .where("triggers.createdBy", "=", input.requestedBy)
    .executeTakeFirst();
  const ended = () =>
    new OpensteerError({ code: "forbidden", message: "Automation execution is no longer active" });
  if (
    !row ||
    !row.firingMayRun ||
    row.threadStatus === "archived" ||
    row.threadDoneAt !== null ||
    row.threadRemovedAt !== null
  )
    throw ended();
  if (row.agentStopped) {
    if (input.rejectHeldAnchor) throw new TriggerChatWaiting(null);
    throw ended();
  }
  // Its chat's standing, read once: one that waits holds the automation (`triggerChatIsWaiting`),
  // anything else that is not live ends it.
  const connection = row.originConnectionId
    ? await liveDelegatingConnection(database, row.createdBy, row.originConnectionId, {
        computer: { threadId: row.anchorThreadId },
      }).catch((error: unknown) => {
        throw connectionIsWaiting(error) ? new TriggerChatWaiting(companyHolds(database)) : ended();
      })
    : null;
  if (input.rejectHeldAnchor && row.threadUnconfirmedStopRunId != null)
    throw new TriggerAnchorStopHeld();
  if (
    !(await admitThreadExecution(database, row.anchorThreadId, row.createdBy)) ||
    (connection &&
      !meetsConnectionFloor(connection, row.admittedGrantRevision, row.admittedAccessMode))
  )
    throw ended();
}

/** Validates every fact carried by a continuously running watch capability. */
export async function assertActiveWatchBinding(
  database: Kysely<DatabaseSchema> | Transaction<DatabaseSchema>,
  input: ActiveWatchBindingInput,
): Promise<void> {
  const row = await database
    .selectFrom("triggerWatchActivations")
    .innerJoin("triggers", "triggers.id", "triggerWatchActivations.triggerId")
    .innerJoin("threads", "threads.id", "triggerWatchActivations.anchorThreadId")
    .innerJoin("triggerRevisions", "triggerRevisions.id", "triggerWatchActivations.revisionId")
    .select([
      "triggerWatchActivations.anchorThreadId",
      "triggerWatchActivations.createdBy",
      "triggerWatchActivations.environmentId",
      "triggerWatchActivations.admittedGrantRevision",
      "triggerWatchActivations.admittedAccessMode",
      "triggers.originConnectionId",
      "threads.doneAt as threadDoneAt",
      "threads.removedAt as threadRemovedAt",
      "threads.status as threadStatus",
      "threads.unconfirmedStopRunId as threadUnconfirmedStopRunId",
    ])
    .where("triggerWatchActivations.id", "=", input.activationId)
    .where("triggerWatchActivations.triggerId", "=", input.triggerId)
    .where("triggerWatchActivations.revisionId", "=", input.revisionId)
    .where("triggerWatchActivations.executionGeneration", "=", String(input.executionGeneration))
    .where("triggerWatchActivations.desired", "=", "active")
    .where("triggers.currentRevisionId", "=", input.revisionId)
    .where("triggers.status", "=", "active")
    .where("triggers.kind", "=", "watch")
    .where(executableProgram)
    .where((eb) => eb.not(homeWorkHeld()))
    .executeTakeFirst();
  const ended = () =>
    new OpensteerError({ code: "forbidden", message: "Watch activation is no longer active" });
  if (
    !row ||
    row.threadStatus === "archived" ||
    row.threadDoneAt !== null ||
    row.threadRemovedAt !== null ||
    (input.rejectHeldAnchor && row.threadUnconfirmedStopRunId !== null) ||
    row.anchorThreadId !== input.anchorThreadId ||
    row.createdBy !== input.createdBy ||
    row.environmentId !== input.environmentId
  )
    throw ended();
  // Its lineage's standing, read once, as the execution binding reads it.
  const connection = row.originConnectionId
    ? await liveDelegatingConnection(database, row.createdBy, row.originConnectionId, {
        computer: { threadId: row.anchorThreadId },
      }).catch(() => {
        throw ended();
      })
    : null;
  const admission = await admitThreadExecution(database, row.anchorThreadId, row.createdBy);
  if (
    !admission ||
    admission.environmentId !== input.environmentId ||
    (connection &&
      !meetsConnectionFloor(connection, row.admittedGrantRevision, row.admittedAccessMode))
  )
    throw ended();
}
class TriggerOccurrenceSetChanged extends TransactionScopeChanged {}
export async function createTriggerInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: CreateTriggerInput,
) {
  const name = outsideName(input.name, 160) || "Automation";
  const source = TriggerSourceSchema.parse(input.source);
  const script = AutomationScriptSchema.parse(input.script);
  // The caller's intent, so a replay of an own-task create matches its receipt.
  const requestFingerprint = fingerprint({
    anchorThreadId: input.anchorThreadId,
    name,
    script,
    source,
    ...(input.ownTask ? { ownTask: true } : {}),
  });
  await sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["trigger-create", input.createdBy, input.idempotencyKey])}, 0))`.execute(
    transaction,
  );
  // Reserve the task's creation key before taking the agent connection lock.
  const taskKey = input.ownTask
    ? `trigger-own-task:${fingerprint([input.createdBy, input.idempotencyKey])}`
    : null;
  if (taskKey) await lockCommandIdempotency(transaction, input.createdBy, taskKey);
  const admitted = await admitTriggerActor(transaction, input.createdBy, input, {
    threadId: input.anchorThreadId,
  });
  input = admitted.input;
  const assertAnchorScope = async (anchorThreadId: ThreadId) => {
    if (!admitted.connection) return;
    const anchor = await transaction
      .selectFrom("threads")
      .select("originConnectionId")
      .where("id", "=", anchorThreadId)
      .executeTakeFirstOrThrow();
    if (!sendEligible(admitted.connection, anchor.originConnectionId))
      throw new OpensteerError({ code: "forbidden", message: "Task is unavailable" });
  };
  const existing = await transaction
    .selectFrom("triggers")
    .selectAll()
    .where("createdBy", "=", input.createdBy)
    .where("idempotencyKey", "=", input.idempotencyKey)
    .executeTakeFirst();
  if (existing) {
    await lockWatchAnchorPlacementForTrigger(transaction, existing.id);
    const trigger = await lockTriggerForMutation(transaction, {
      actorThreadId: input.actorThreadId,
      ownerId: input.createdBy,
      triggerId: existing.id,
    });
    await assertAnchorScope(trigger.anchorThreadId);
    if (trigger.requestFingerprint !== requestFingerprint) throw idempotencyConflict();
    await requireTriggerExecutionAuthority(transaction, trigger);
    const revision = await transaction
      .selectFrom("triggerRevisions")
      .selectAll()
      .where("id", "=", trigger.currentRevisionId)
      .executeTakeFirstOrThrow();
    const parsed = revisionFromRow(revision);
    return {
      revision: parsed,
      trigger: triggerFromRow(trigger, parsed.script === null),
      wasDuplicate: true,
    };
  }
  validateSource(source);
  const ownTask = taskKey
    ? await createOwnTask(transaction, { ...input, name }, source, taskKey)
    : null;
  const anchorThreadId = ownTask?.thread.id ?? input.anchorThreadId;
  if (source.kind === "watch") {
    const anchor = await transaction
      .selectFrom("threads")
      .where("id", "=", anchorThreadId)
      .executeTakeFirst();
    if (!anchor) throw notFound();
    await lockWatchAnchorPlacement(transaction, anchorThreadId);
  }
  await transaction
    .selectFrom("threads")
    .select("id")
    .where("id", "=", anchorThreadId)
    .forShare()
    .execute();
  const anchor = await requireAnchorThread(transaction, anchorThreadId, input.createdBy);
  if (!ownTask) await assertAnchorScope(anchorThreadId);
  const triggerId = createId("trigger");
  const revisionId = createId("triggerRevision");
  const now = new Date();
  const nextFireAt = source.kind === "schedule" ? firstTriggerFireAt(source.schedule) : null;
  // A program runs as the person, in their Agent home, outside any engine's sandbox: a lineage
  // without personal context (a chat anyone in the conversation can message) never defines one.
  if (
    (input.actorConnectionId !== undefined &&
      !(await lineagePersonalContext(transaction, input.actorConnectionId))) ||
    (anchor.originConnectionId !== null &&
      !(await lineagePersonalContext(transaction, anchor.originConnectionId)))
  )
    throw noProgramWithoutPersonalContext();
  // An automation works for whoever defined it: the authenticated actor's connection, if any.
  // One the person makes on a task without their personal context (from a chat anyone may
  // speak in) works in that task's lineage, so what its program starts never gains it.
  const originConnectionId =
    input.actorConnectionId ??
    (anchor.originConnectionId !== null &&
    !(await lineagePersonalContext(transaction, anchor.originConnectionId))
      ? anchor.originConnectionId
      : null);
  await transaction
    .insertInto("triggers")
    .values({
      ...(originConnectionId ? { originConnectionId } : {}),
      anchorThreadId: anchor.id,
      createdAt: now,
      createdBy: input.createdBy,
      createdByThreadId: input.actorThreadId,
      currentRevisionId: revisionId,
      id: triggerId,
      idempotencyKey: input.idempotencyKey,
      kind: source.kind,
      name,
      nextFireAt,
      pauseReason: null,
      requestFingerprint,
      status: "active",
      updatedAt: now,
      webhookRouteKey: source.kind === "webhook" ? required(input.webhookRouteKey) : null,
    })
    .execute();
  if (nextFireAt) await wakeTriggerSchedules(transaction);
  await wakeLimitRecovery(transaction);
  await transaction
    .insertInto("triggerRevisions")
    .values({
      createdAt: now,
      createdBy: input.createdBy,
      createdByThreadId: input.actorThreadId,
      id: revisionId,
      ordinal: 1,
      script: jsonValue(script),
      source: jsonValue(source),
      triggerId,
    })
    .execute();
  if (source.kind === "watch") {
    await createWatchActivation(transaction, {
      anchorThreadId: anchor.id,
      createdBy: input.createdBy,
      environmentId: anchor.environmentId,
      revisionId,
      triggerId,
    });
  }
  const [trigger, revision] = await Promise.all([
    transaction
      .selectFrom("triggers")
      .selectAll()
      .where("id", "=", triggerId)
      .executeTakeFirstOrThrow(),
    transaction
      .selectFrom("triggerRevisions")
      .selectAll()
      .where("id", "=", revisionId)
      .executeTakeFirstOrThrow(),
  ]);
  return {
    revision: revisionFromRow(revision),
    trigger: triggerFromRow(trigger, false, false, companyHoldsPrograms(transaction)),
    wasDuplicate: false,
  };
}

/**
 * The task an automation runs in when it gets its own: a child of the anchor
 * by parent link, with the anchor's computer, engine, model and access.
 * Nothing is handed out, so nothing returns to the anchor.
 * Locks follow ./lock-order.ts: the creation identity and environment before
 * the new Thread's placement rows, and the anchor and caller after them.
 */
async function createOwnTask(
  transaction: Transaction<DatabaseSchema>,
  input: CreateTriggerInput,
  source: TriggerSource,
  idempotencyKey: string,
) {
  const parent = await transaction
    .selectFrom("threads")
    .select([
      "accessMode",
      "environmentId",
      "harnessInstanceId",
      "modelSelection",
      "originConnectionId",
    ])
    .where("id", "=", input.anchorThreadId)
    .executeTakeFirst();
  if (!parent) throw notFound("Task not found");
  if (
    parent.originConnectionId &&
    !(await lineagePersonalContext(transaction, parent.originConnectionId))
  )
    throw noProgramWithoutPersonalContext();
  // Refuse before creating anything; the locked checks below decide.
  await assertOwnTaskParent(transaction, input, false);
  await assertDelegationDepth(transaction, input.anchorThreadId);
  if (source.kind === "watch") await lockWatchAnchorPlacement(transaction, input.anchorThreadId);
  const created = await createThreadInTransaction(transaction, {
    automationStarter: input.actorConnectionId ?? null,
    accessMode: parent.accessMode,
    createdBy: input.createdBy,
    environmentId: parent.environmentId,
    harnessInstanceId: parent.harnessInstanceId,
    idempotencyKey,
    modelSelection: ModelSelectionSchema.parse(parent.modelSelection),
    parentThreadId: input.anchorThreadId,
    title: input.name,
  });
  await assertOwnTaskParent(transaction, input, true);
  return created;
}
async function assertOwnTaskParent(
  transaction: Transaction<DatabaseSchema>,
  input: CreateTriggerInput,
  locked: boolean,
): Promise<void> {
  if (locked)
    await transaction
      .selectFrom("threads")
      .select("id")
      .where("id", "=", input.anchorThreadId)
      .forShare()
      .execute();
  await requireAnchorThread(transaction, input.anchorThreadId, input.createdBy);
}

export class TriggerStore {
  readonly #database: Kysely<DatabaseSchema>;
  constructor(database: Kysely<DatabaseSchema>) {
    this.#database = database;
  }
  async create(input: CreateTriggerInput) {
    return commitPersonalMutation(this.#database, (transaction) =>
      createTriggerInTransaction(transaction, input),
    );
  }
  async update(input: {
    readonly actorThreadId: ThreadId | null;
    readonly commandIdentity?: Pick<CommandIdentity, "admit">;
    /** The external agent connection the actor works for, checked under this mutation's fence. */
    readonly actorConnectionId?: string;
    readonly expectedRevisionId: TriggerRevisionId;
    readonly name?: string;
    readonly ownerId: UserId;
    readonly script?: AutomationScript;
    readonly source?: TriggerSource;
    readonly triggerId: TriggerId;
  }): Promise<{
    readonly revision: TriggerRevision;
    readonly trigger: Trigger;
  }> {
    if (input.name === undefined && input.script === undefined && input.source === undefined) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Automation update requires at least one of name, script, or source",
      });
    }
    const mayMoveOneShot = input.source?.kind === "schedule" && input.source.schedule.kind === "at";
    return commitPersonalMutation(
      this.#database,
      async (transaction) => {
        input = (
          await admitTriggerActor(transaction, input.ownerId, input, {
            triggerId: input.triggerId,
          })
        ).input;
        // A handoff is marked running before it leaves Home. The send takes
        // this same occurrence lock to stamp frameSentAt.
        const pendingScheduledQuery = transaction
          .selectFrom("triggerOccurrences")
          .where("triggerId", "=", input.triggerId)
          .where("status", "in", ["pending", "running"])
          .where("frameSentAt", "is", null)
          .where(sql<boolean>`event -> 'source' ->> 'kind' = 'schedule'`)
          .orderBy("id", "asc");
        const observedPending = mayMoveOneShot
          ? await pendingScheduledQuery.select("id").forNoKeyUpdate().execute()
          : [];
        const heldOccurrences = new Set(observedPending.map(({ id }) => id));
        await lockWatchAnchorPlacementForTrigger(transaction, input.triggerId);
        const trigger = await lockTriggerForMutation(transaction, input);
        // Its program would run in the person's Agent home: nothing of it is set, or made to run
        // again, from such a lineage.
        if (
          trigger.originConnectionId !== null &&
          !(await lineagePersonalContext(transaction, trigger.originConnectionId))
        )
          throw noProgramWithoutPersonalContext();
        await requireTriggerExecutionAuthority(transaction, trigger);
        if (trigger.status === "archived") throw conflict("Archived automations cannot be changed");
        if (trigger.currentRevisionId !== input.expectedRevisionId) {
          throw conflict("Automation revision changed; read it again before updating");
        }
        const current = await transaction
          .selectFrom("triggerRevisions")
          .selectAll()
          .select(executableProgram.as("executable"))
          .where("id", "=", trigger.currentRevisionId)
          .executeTakeFirstOrThrow();
        const currentSource = current.source;
        const source =
          input.source !== undefined
            ? TriggerSourceSchema.parse(input.source)
            : storedSourceForChange(currentSource);
        if (source.kind !== trigger.kind) {
          throw new OpensteerError({
            code: "bad_request",
            message: "An automation cannot change between schedule, webhook, and watch sources",
          });
        }
        const keepsShortSchedule =
          source.kind === "schedule" &&
          source.schedule.kind === "cron" &&
          currentSource.kind === "schedule" &&
          currentSource.schedule.kind === "cron" &&
          source.schedule.expression === currentSource.schedule.expression &&
          source.schedule.timezone === currentSource.schedule.timezone &&
          shortCronFields(source.schedule.expression) !== null;
        validateSource(source, keepsShortSchedule);
        const nextScript =
          input.script !== undefined
            ? AutomationScriptSchema.parse(input.script)
            : current.script !== null
              ? AutomationScriptSchema.parse(current.script)
              : null;
        if (!nextScript) {
          throw conflict(TRIGGER_SCRIPT_UPDATE_REASON);
        }
        const revisionId = createId("triggerRevision");
        const now = new Date();
        const previousTime = reminderTime(currentSource);
        const nextTime = reminderTime(source);
        const keepsReminderTime = nextTime !== null && nextTime === previousTime;
        // The chosen time can pass while we wait for the lock. Check it
        // before canceling any work and use the same clock when rearming.
        if (nextTime !== null && !keepsReminderTime && nextTime <= now.getTime()) {
          throw new OpensteerError({
            code: "bad_request",
            reason: "reminder-time-passed",
            message: "That time has passed. Choose a later time.",
          });
        }
        if (mayMoveOneShot && !keepsReminderTime) {
          const pendingScheduled = await pendingScheduledQuery
            .select(["commandId", "id", "status"])
            .execute();
          if (pendingScheduled.some(({ id }) => !heldOccurrences.has(id))) {
            throw new TriggerOccurrenceSetChanged(
              "Pending occurrences changed before Trigger fencing",
            );
          }
          if (pendingScheduled.length > 0) {
            await transaction
              .selectFrom("commands")
              .select("id")
              .where(
                "id",
                "in",
                pendingScheduled.map(({ commandId }) => commandId),
              )
              .orderBy("id", "asc")
              .forNoKeyUpdate()
              .execute();
            for (const row of pendingScheduled) {
              if (row.status === "running") await cancelStoppedDispatch(transaction, row.commandId);
            }
            const canceled = await cancelPendingCommandOccurrences(
              transaction,
              pendingScheduled.filter((row) => row.status === "pending"),
              { code: "canceled_by_reschedule", message: "Moved to a new time." },
              now,
              { includeUnsentDispatched: true },
            );
            if (canceled.length > 0) await wakeExecutionCommands(transaction);
          }
        }
        await transaction
          .insertInto("triggerRevisions")
          .values({
            createdAt: now,
            createdBy: input.ownerId,
            createdByThreadId: input.actorThreadId,
            id: revisionId,
            ordinal: current.ordinal + 1,
            script: jsonValue(nextScript),
            source: jsonValue(source),
            triggerId: trigger.id,
          })
          .execute();
        // Echoing the same reminder time must preserve a due or queued run.
        // A repair skips missed ticks but keeps a future next run.
        const rearmed =
          (input.source !== undefined && !keepsShortSchedule && !keepsReminderTime) ||
          (!current.executable && trigger.nextFireAt !== null && trigger.nextFireAt <= now)
            ? {
                nextFireAt:
                  trigger.status === "active" && source.kind === "schedule"
                    ? resumedScheduleFireAt(source.schedule, now)
                    : null,
              }
            : {};
        const updated = await transaction
          .updateTable("triggers")
          .set({
            ...(input.script !== undefined
              ? trigger.pauseReason === TRIGGER_SCRIPT_UPDATE_REASON
                ? { pauseReason: null }
                : trigger.pauseReason === TRIGGER_WEBHOOK_UPDATE_REASON
                  ? { pauseReason: TRIGGER_WEBHOOK_ADDRESS_REPLACED_REASON }
                  : {}
              : {}),
            currentRevisionId: revisionId,
            ...(input.name === undefined
              ? {}
              : {
                  name: outsideName(input.name, 160) || trigger.name,
                }),
            ...rearmed,
            updatedAt: now,
          })
          .where("id", "=", trigger.id)
          .returningAll()
          .executeTakeFirstOrThrow();
        // A new script can make a waiting schedule runnable at its existing time,
        // so any update that leaves one armed re-arms the scheduler.
        if (updated.kind === "schedule" && updated.status === "active" && updated.nextFireAt)
          await wakeTriggerSchedules(transaction);
        if (trigger.kind === "watch") {
          await stopActiveWatchActivation(transaction, trigger.id, now);
          if (updated.status === "active") {
            const anchor = await transaction
              .selectFrom("threads")
              .select("environmentId")
              .where("id", "=", trigger.anchorThreadId)
              .executeTakeFirstOrThrow();
            await createWatchActivation(transaction, {
              anchorThreadId: trigger.anchorThreadId,
              createdBy: trigger.createdBy,
              environmentId: anchor.environmentId,
              revisionId,
              triggerId: trigger.id,
            });
          }
        }
        const revision = await transaction
          .selectFrom("triggerRevisions")
          .selectAll()
          .where("id", "=", revisionId)
          .executeTakeFirstOrThrow();
        return {
          revision: revisionFromRow(revision),
          trigger: triggerFromRow(updated),
        };
      },
      (error) => error instanceof TriggerOccurrenceSetChanged,
    );
  }
  async setStatus(input: {
    readonly actorThreadId: ThreadId | null;
    readonly commandIdentity?: Pick<CommandIdentity, "admit">;
    /** The external agent connection the actor works for, checked under this mutation's fence. */
    readonly actorConnectionId?: string;
    readonly ownerId: UserId;
    readonly status: "active" | "paused" | "archived";
    readonly triggerId: TriggerId;
  }): Promise<Trigger> {
    return (await this.setStatusWithEffects(input)).trigger;
  }
  async setStatusWithEffects(input: {
    readonly actorThreadId: ThreadId | null;
    readonly commandIdentity?: Pick<CommandIdentity, "admit">;
    /** The external agent connection the actor works for, checked under this mutation's fence. */
    readonly actorConnectionId?: string;
    readonly ownerId: UserId;
    readonly status: "active" | "paused" | "archived";
    readonly triggerId: TriggerId;
  }): Promise<{
    readonly canceledOccurrenceIds: readonly TriggerOccurrenceId[];
    readonly runningFirings: readonly RunningFiringRef[];
    readonly trigger: Trigger;
  }> {
    return commitPersonalMutation(
      this.#database,
      async (transaction) => {
        input = (
          await admitTriggerActor(
            transaction,
            input.ownerId,
            input,
            // Turning it on starts work on its anchor's computer; pausing or archiving only narrows.
            input.status === "active" ? { triggerId: input.triggerId } : undefined,
          )
        ).input;
        const ending = input.status === "paused" || input.status === "archived";
        // A run counts as running until its computer reports how it ended.
        const mayReturn = sql<boolean>`(status in ('pending', 'running')
          or (status = 'unknown' and runner_reported_at is null and not (${firingStopped})))`;
        const observedActive = ending
          ? await transaction
              .selectFrom("triggerOccurrences")
              .select(["id"])
              .where("triggerId", "=", input.triggerId)
              .where(mayReturn)
              .orderBy("id", "asc")
              .forNoKeyUpdate()
              .execute()
          : [];
        const heldOccurrences = new Set(observedActive.map(({ id }) => id));
        await lockWatchAnchorPlacementForTrigger(transaction, input.triggerId);
        // Pausing or archiving closes what its runs proposed (D5): those Requests' task, its
        // anchor, is taken here, in the order every lock is taken (occurrences, the watch's
        // computer, threads, then the trigger).
        if (ending) {
          const anchor = await transaction
            .selectFrom("triggers")
            .select("anchorThreadId")
            .where("id", "=", input.triggerId)
            .executeTakeFirst();
          if (anchor)
            await lockRequestThreads(transaction, [
              anchor.anchorThreadId,
              ...(await automationProposalThreads(transaction, input.triggerId)),
            ]);
        }
        const trigger = await lockTriggerForMutation(transaction, input);
        await requireTriggerExecutionAuthority(transaction, trigger);
        // Resumed, it would launch in the person's Agent home: refused now, in the launch's words.
        if (
          input.status === "active" &&
          trigger.originConnectionId !== null &&
          !(await lineagePersonalContext(transaction, trigger.originConnectionId))
        )
          throw noProgramWithoutPersonalContext();
        if (trigger.status === "archived") {
          if (input.status === "archived") {
            return {
              canceledOccurrenceIds: [],
              runningFirings: [],
              trigger: triggerFromRow(trigger),
            };
          }
          throw conflict("Archived automations cannot be reactivated");
        }
        const revision =
          input.status === "archived"
            ? null
            : await transaction
                .selectFrom("triggerRevisions")
                .select(["source", executableProgram.as("executable")])
                .where("id", "=", trigger.currentRevisionId)
                .executeTakeFirstOrThrow();
        const needsUpdate = revision !== null && !revision.executable;
        if (input.status === "active" && needsUpdate) throw conflict(TRIGGER_SCRIPT_UPDATE_REASON);
        // Pause keeps the original reason but ends any run started since.
        if (trigger.status === input.status && input.status !== "paused") {
          return {
            canceledOccurrenceIds: [],
            runningFirings: [],
            trigger: triggerFromRow(trigger, needsUpdate),
          };
        }
        const now = new Date();
        let activeOccurrences: {
          readonly commandId: CommandId;
          readonly connectionId: string | null;
          readonly contactLostAt: Date | null;
          readonly environmentId: EnvironmentId;
          readonly executionGeneration: number;
          readonly id: TriggerOccurrenceId;
          readonly runnerBootId: string | null;
          readonly runnerId: RunnerId | null;
          readonly status: TriggerOccurrenceRow["status"];
        }[] = [];
        if (ending) {
          activeOccurrences = await transaction
            .selectFrom("triggerOccurrences")
            .select([
              "commandId",
              "connectionId",
              "contactLostAt",
              "environmentId",
              "executionGeneration",
              "id",
              "runnerBootId",
              "runnerId",
              "status",
            ])
            .where("triggerId", "=", trigger.id)
            .where(mayReturn)
            .orderBy("id", "asc")
            .execute();
          if (activeOccurrences.some(({ id }) => !heldOccurrences.has(id))) {
            throw new TriggerOccurrenceSetChanged(
              "Active occurrences changed before Trigger fencing",
            );
          }
        }
        let updatedRow: TriggerRow;
        if (input.status === "paused") {
          updatedRow = await pauseTriggerInTransaction(transaction, trigger, {
            pausedBy: input.actorConnectionId
              ? "connection"
              : input.actorThreadId
                ? "agent"
                : "person",
            pausedByConnectionId: input.actorConnectionId ?? null,
            pausedByThreadId: input.actorThreadId,
          });
        } else {
          let nextFireAt = trigger.nextFireAt;
          if (trigger.kind === "schedule") {
            if (!revision) {
              nextFireAt = null;
            } else {
              const source = storedSourceForChange(revision.source);
              if (source.kind !== "schedule")
                throw new Error("Schedule Trigger revision is invalid");
              nextFireAt = resumedScheduleFireAt(source.schedule, now);
            }
          }
          updatedRow = await transaction
            .updateTable("triggers")
            .set({
              ...(input.status === "active"
                ? {
                    failingSince: null,
                    failureNotifiedAt: null,
                    overrunNotifiedAt: null,
                    watchCrashNotifiedAt: null,
                  }
                : {}),
              nextFireAt,
              pauseReason: null,
              pausedAt: null,
              pausedBy: null,
              pausedByConnectionId: null,
              pausedByThreadId: null,
              status: input.status,
              updatedAt: now,
            })
            .where("id", "=", trigger.id)
            .returningAll()
            .executeTakeFirstOrThrow();
          if (nextFireAt) await wakeTriggerSchedules(transaction);
          if (input.status === "active") {
            await wakeLimitRecovery(transaction);
            // An unsent firing held by a move may be waiting behind the pause.
            await wakeExecutionCommands(transaction);
          }
          if (trigger.kind === "watch") {
            await stopActiveWatchActivation(transaction, trigger.id, updatedRow.updatedAt);
            if (input.status === "active") {
              const anchor = await transaction
                .selectFrom("threads")
                .select("environmentId")
                .where("id", "=", trigger.anchorThreadId)
                .executeTakeFirstOrThrow();
              await createWatchActivation(transaction, {
                anchorThreadId: trigger.anchorThreadId,
                createdBy: trigger.createdBy,
                environmentId: anchor.environmentId,
                revisionId: trigger.currentRevisionId,
                triggerId: trigger.id,
              });
            }
          }
        }
        // Paused or archived, what its lineage proposed closes with it (D5), before a firing's
        // command is taken (requests come before commands); resuming revives none.
        if (ending) await closeAutomationProposals(transaction, updatedRow.id);
        const canceledOccurrenceIds: TriggerOccurrenceId[] = [];
        const runningFirings: RunningFiringRef[] = [];
        if (ending && activeOccurrences.length > 0) {
          const pending = activeOccurrences.filter((row) => row.status === "pending");
          const started = activeOccurrences.filter((row) => row.status !== "pending");
          if (input.status === "paused" && started.length) {
            // A run from before this Pause stays ended after Resume.
            await transaction
              .updateTable("triggerOccurrences")
              .set({
                error: sql`coalesce(error, '{"message":"Waiting for the computer to stop."}'::jsonb)
                  || '{"stopRequested":true}'::jsonb`,
                updatedAt: now,
              })
              .where(
                "id",
                "in",
                started.map(({ id }) => id),
              )
              .execute();
            if (trigger.status === "paused") await wakePausedTriggerInterrupts(transaction);
          }
          const lostPersonalRunning = activeOccurrences.filter(
            (row) =>
              row.status === "running" && row.connectionId === null && row.contactLostAt !== null,
          );
          const commandIdsToLock = [
            ...new Set([
              ...pending.map(({ commandId }) => commandId),
              ...lostPersonalRunning.map(({ commandId }) => commandId),
            ]),
          ].sort();
          if (commandIdsToLock.length > 0) {
            await transaction
              .selectFrom("commands")
              .select("id")
              .where("id", "in", commandIdsToLock)
              .orderBy("id", "asc")
              .forNoKeyUpdate()
              .execute();
          }
          if (pending.length > 0) {
            const cancellation = {
              code: input.status === "archived" ? "canceled_by_archive" : "canceled_by_pause",
              message:
                input.status === "archived"
                  ? "Automation occurrence was canceled when the automation was archived"
                  : "Automation occurrence was canceled when the automation was paused",
            };
            canceledOccurrenceIds.push(
              ...(await cancelPendingCommandOccurrences(transaction, pending, cancellation, now, {
                includeUnsentDispatched: true,
              })),
            );
          }
          if (lostPersonalRunning.length > 0) {
            // AA12: A person's own firing whose computer already lost contact settles to
            // 'unknown' when ended/paused so a dead computer cannot deadlock later firings.
            const unknownPayload = jsonValue({
              code: "outcome_unknown",
              message: "Outcome unknown: ended after contact with its computer was lost.",
            });
            for (const row of lostPersonalRunning) {
              await transaction
                .updateTable("commands")
                .set({
                  lastError: unknownPayload,
                  status: "unknown",
                  updatedAt: now,
                })
                .where("id", "=", row.commandId)
                .where("status", "=", "dispatched")
                .execute();
              await transaction
                .updateTable("triggerOccurrences")
                .set({
                  completedAt: now,
                  error: firingOutcome(unknownPayload),
                  status: "unknown",
                  updatedAt: now,
                })
                .where("id", "=", row.id)
                .where("status", "=", "running")
                .execute();
            }
          }
          if (canceledOccurrenceIds.length > 0 || lostPersonalRunning.length > 0) {
            await wakeExecutionCommands(transaction);
          }
          for (const row of activeOccurrences) {
            if (row.status === "running" && row.runnerId && row.runnerBootId) {
              runningFirings.push({
                commandId: row.commandId,
                environmentId: row.environmentId,
                executionGeneration: row.executionGeneration,
                occurrenceId: row.id,
                runnerBootId: row.runnerBootId,
                runnerId: row.runnerId,
              });
            }
          }
        }
        return {
          canceledOccurrenceIds,
          runningFirings,
          trigger: triggerFromRow(updatedRow, needsUpdate),
        };
      },
      (error) => error instanceof TriggerOccurrenceSetChanged,
    );
  }
  async setNextFire(input: {
    readonly actorThreadId: ThreadId | null;
    readonly commandIdentity?: Pick<CommandIdentity, "admit">;
    /** The external agent connection the actor works for, checked under this mutation's fence. */
    readonly actorConnectionId?: string;
    readonly nextFireAt: string;
    readonly ownerId: UserId;
    readonly triggerId: TriggerId;
  }): Promise<Trigger> {
    const parsed = IsoDateTimeSchema.safeParse(input.nextFireAt);
    if (!parsed.success) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Next fire time must be an ISO-8601 instant",
      });
    }
    const nextFireAt = new Date(parsed.data);
    return commitPersonalMutation(this.#database, async (transaction) => {
      input = (
        await admitTriggerActor(transaction, input.ownerId, input, {
          triggerId: input.triggerId,
        })
      ).input;
      const trigger = await lockTriggerForMutation(transaction, input);
      await requireTriggerExecutionAuthority(transaction, trigger);
      if (
        trigger.originConnectionId !== null &&
        !(await lineagePersonalContext(transaction, trigger.originConnectionId))
      )
        throw noProgramWithoutPersonalContext();
      if (nextFireAt.getTime() <= Date.now()) {
        throw new OpensteerError({
          code: "bad_request",
          message: "Next fire time must be in the future",
        });
      }
      if (trigger.status !== "active" || trigger.kind !== "schedule") {
        throw conflict("Only active cron schedule automations can reschedule their next run");
      }
      const revision = await transaction
        .selectFrom("triggerRevisions")
        .select(["source", executableProgram.as("executable")])
        .where("id", "=", trigger.currentRevisionId)
        .executeTakeFirstOrThrow();
      if (!revision.executable) throw conflict(TRIGGER_SCRIPT_UPDATE_REASON);
      const source = storedSourceForChange(revision.source);
      if (source.kind !== "schedule" || source.schedule.kind !== "cron") {
        throw conflict("Only active cron schedule automations can reschedule their next run");
      }
      const updated = await transaction
        .updateTable("triggers")
        .set({
          nextFireAt,
          updatedAt: new Date(),
        })
        .where("id", "=", trigger.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await wakeTriggerSchedules(transaction);
      return triggerFromRow(updated);
    });
  }
  async listForOwner(input: {
    readonly after?: TriggerListCursor;
    readonly anchorThreadId?: ThreadId;
    readonly limit?: number;
    readonly ownerId: UserId;
    /** Only the automations in one connected agent's lineage. */
    readonly originConnectionId?: string;
  }): Promise<readonly TriggerSummary[]> {
    await requirePersonalOwner(this.#database, input.ownerId);
    let query = this.#database
      .selectFrom("triggers")
      .innerJoin("threads", "threads.id", "triggers.anchorThreadId")
      .selectAll("triggers")
      .select([
        "threads.title as anchorThreadTitle",
        "threads.unconfirmedStopRunId as anchorUnconfirmedStopRunId",
        stoppedAgent(this.#database).as("stoppedBy"),
      ])
      .where("triggers.createdBy", "=", input.ownerId)
      .$if(input.originConnectionId !== undefined, (q) =>
        q.where("triggers.originConnectionId", "=", input.originConnectionId!),
      );
    const familyOf = input.anchorThreadId;
    // A conversation's family: its own automations, and those of tasks linked
    // under it without an Assignment, which only this list leads to. Those stay
    // once ended, so their task is never stranded.
    query = familyOf
      ? query.where((eb) =>
          eb.or([
            eb.and([
              // Both family branches can use the task indexes before joining automations.
              eb("threads.id", "=", familyOf),
              eb("triggers.status", "!=", "archived"),
            ]),
            eb.and([
              eb("threads.parentThreadId", "=", familyOf),
              eb.not(
                eb.exists(
                  eb
                    .selectFrom("delegations")
                    .select("delegations.id")
                    .whereRef("delegations.childThreadId", "=", "threads.id"),
                ),
              ),
            ]),
          ]),
        )
      : query.where("triggers.status", "!=", "archived");
    // Cursors travel as ISO strings with millisecond precision. Use the same
    // precision for ordering, including rows written with a database timestamp.
    const live = sql<boolean>`triggers.status <> 'archived'`;
    const updated = sql<Date>`date_trunc('milliseconds', triggers.updated_at)`;
    if (input.after) {
      const { archived, updatedAt, id } = input.after;
      query = query.where(
        sql<boolean>`(${live}, ${updated}, triggers.id) < (${!archived}, ${new Date(updatedAt)}, ${id})`,
      );
    }
    const rows = await query
      .orderBy(live, "desc")
      .orderBy(updated, "desc")
      .orderBy("triggers.id", "desc")
      .limit(Math.min(Math.max(input.limit ?? 50, 1), 100))
      .execute();
    if (rows.length === 0) return [];
    const triggerIds = rows.map(({ id }) => id);
    const [revisions, occurrences, activations] = await Promise.all([
      this.#database
        .selectFrom("triggerRevisions")
        .select(["id", "source", executableProgram.as("executable")])
        .where(
          "id",
          "in",
          rows.map(({ currentRevisionId }) => currentRevisionId),
        )
        .execute(),
      this.#database
        .selectFrom("triggerOccurrences")
        .leftJoin("commands", "commands.id", "triggerOccurrences.commandId")
        .select([
          "triggerOccurrences.completedAt",
          "triggerOccurrences.contactLostAt",
          "triggerOccurrences.createdAt",
          "triggerOccurrences.error",
          "triggerOccurrences.environmentId",
          "triggerOccurrences.event",
          "triggerOccurrences.exitCode",
          "triggerOccurrences.id",
          "triggerOccurrences.status",
          "triggerOccurrences.triggerId",
          "commands.frameSentAt",
        ])
        .distinctOn("triggerOccurrences.triggerId")
        .where("triggerOccurrences.triggerId", "in", triggerIds)
        .orderBy("triggerOccurrences.triggerId")
        .orderBy(sql<boolean>`trigger_occurrences.status = 'running'`, "desc")
        .orderBy("triggerOccurrences.createdAt", "desc")
        .orderBy("triggerOccurrences.id", "desc")
        .execute(),
      this.#database
        .selectFrom("triggerWatchActivations")
        .select(["contactLostAt", "lastError", "observed", "triggerId"])
        .distinctOn("triggerId")
        .where("triggerId", "in", triggerIds)
        .orderBy("triggerId")
        .orderBy("createdAt", "desc")
        .orderBy("id", "desc")
        .execute(),
    ]);
    const currentRevisions = new Map(revisions.map((revision) => [revision.id, revision]));
    const latest = new Map(occurrences.map((occurrence) => [occurrence.triggerId, occurrence]));
    const watches = new Map(activations.map((activation) => [activation.triggerId, activation]));
    return rows.map((row) => {
      const occurrence = latest.get(row.id);
      const watch = row.kind === "watch" ? watches.get(row.id) : undefined;
      const { anchorThreadTitle, anchorUnconfirmedStopRunId, ...trigger } = row;
      const revision = currentRevisions.get(row.currentRevisionId);
      return TriggerSummarySchema.parse({
        ...triggerFromRow(
          trigger,
          !revision?.executable,
          anchorUnconfirmedStopRunId !== null,
          companyHoldsPrograms(this.#database) ?? restReason(row.stoppedBy),
        ),
        anchorThreadTitle,
        latestOccurrence: occurrence
          ? {
              completedAt: occurrence.completedAt?.toISOString() ?? null,
              contactLostAt: occurrence.contactLostAt?.toISOString() ?? null,
              createdAt: occurrence.createdAt.toISOString(),
              error: triggerOccurrenceErrorMessage(occurrence.error),
              ...(occurrence.status === "pending" && input.originConnectionId === undefined
                ? { environmentId: occurrence.environmentId }
                : {}),
              exitCode: occurrence.exitCode,
              id: occurrence.id,
              sent: occurrence.frameSentAt !== null,
              source: TriggerScriptEventSchema.parse(occurrence.event).source.kind,
              status: occurrence.status,
            }
          : null,
        source: withoutSchedulePayload(sourceForDisplay(revision?.source)),
        watch: watch
          ? {
              contactLostAt: watch.contactLostAt?.toISOString() ?? null,
              lastError: watch.lastError,
              observed: watch.observed,
            }
          : null,
      });
    });
  }
  async watchEnvironmentForTrigger(triggerId: TriggerId): Promise<EnvironmentId | null> {
    const row = await this.#database
      .selectFrom("triggerWatchActivations")
      .select("environmentId")
      .where("triggerId", "=", triggerId)
      .orderBy("createdAt", "desc")
      .executeTakeFirst();
    return row?.environmentId ?? null;
  }
  async watchEnvironments(): Promise<readonly EnvironmentId[]> {
    const rows = await this.#database
      .selectFrom("triggerWatchActivations")
      .select("environmentId")
      .distinct()
      .execute();
    return rows.map(({ environmentId }) => environmentId);
  }
  /**
   * A watch has no queued command. Recheck its durable activation and
   * launch standing before asking a sleeping computer to start. This
   * grants no lease. Reconciliation still admits the actual execution.
   */
  async watchOwnerForWake(environmentId: EnvironmentId): Promise<UserId | undefined> {
    const candidates = await this.#database
      .selectFrom("triggerWatchActivations")
      .innerJoin("triggers", "triggers.id", "triggerWatchActivations.triggerId")
      .innerJoin("triggerRevisions", "triggerRevisions.id", "triggerWatchActivations.revisionId")
      .innerJoin("threads", "threads.id", "triggerWatchActivations.anchorThreadId")
      .select(["triggers.anchorThreadId", "triggers.createdBy", "triggers.originConnectionId"])
      .where("triggerWatchActivations.environmentId", "=", environmentId)
      .where("triggerWatchActivations.desired", "=", "active")
      .where("triggerWatchActivations.observed", "!=", "halted")
      .where("triggers.kind", "=", "watch")
      .where("triggers.status", "=", "active")
      .whereRef("triggers.currentRevisionId", "=", "triggerWatchActivations.revisionId")
      .where(executableProgram)
      .where((eb) => eb.not(homeWorkHeld()))
      .where((eb) => eb.not(environmentAgentsOff(environmentId)))
      .where((eb) => eb.not(taskFollowsMainComputer()))
      .distinct()
      .execute();
    for (const trigger of candidates) {
      const admission = await triggerLaunchStanding(this.#database, trigger);
      if (admission.kind === "admitted" && admission.environmentId === environmentId)
        return trigger.createdBy;
    }
    return undefined;
  }
  async reconcileWatchesForRunner(input: {
    readonly agentsStopped?: boolean;
    readonly earlierBootsContained?: boolean;
    readonly environmentId: EnvironmentId;
    readonly unavailableReason?: string;
    readonly leaseExpiresAt: Date;
    readonly runnerBootId: string;
    readonly runnerConnectionGeneration: number;
    readonly runnerId: RunnerId;
  }): Promise<{
    readonly activations: readonly WatchActivationContext[];
    readonly halted?: true;
    readonly reconcileGeneration: number;
    readonly stopped?: true;
    readonly unavailable?: true;
  }> {
    return commitPersonalMutation(
      this.#database,
      async (transaction) => {
        const candidates = await transaction
          .selectFrom("triggerWatchActivations")
          .innerJoin("triggers", "triggers.id", "triggerWatchActivations.triggerId")
          .select([
            "triggerWatchActivations.anchorThreadId",
            "triggers.id as triggerId",
            "triggers.originConnectionId",
          ])
          .where("triggerWatchActivations.environmentId", "=", input.environmentId)
          .where("triggerWatchActivations.desired", "=", "active")
          .where("triggers.kind", "=", "watch")
          .execute();
        // Stop must see even an activation admitted for the first time.
        const origins = candidates.flatMap((row) => row.originConnectionId ?? []);
        if (origins.length)
          await transaction
            .selectFrom("agentConnections")
            .select("id")
            .where("id", "in", origins)
            .orderBy(sql`parent_connection_id is not null`)
            .orderBy("id")
            .forShare()
            .execute();
        // Lock candidate anchor `threads` (186) before `triggers` (187) and
        // `trigger_watch_activations` (188) so the unconfirmed-stop hold cannot race activation.
        const candidateThreadIds = [
          ...new Set(candidates.map(({ anchorThreadId }) => anchorThreadId)),
        ].sort();
        if (candidateThreadIds.length > 0) {
          await transaction
            .selectFrom("threads")
            .select("id")
            .where("id", "in", candidateThreadIds)
            .orderBy("id", "asc")
            .forShare()
            .execute();
        }
        const lockedThreadIds = new Set(candidateThreadIds);
        const lockedTriggers = new Set(candidates.map((row) => row.triggerId));
        if (input.earlierBootsContained === false) {
          const candidateTriggerIds = [
            ...new Set(candidates.map(({ triggerId }) => triggerId)),
          ].sort();
          if (candidateTriggerIds.length > 0) {
            await transaction
              .selectFrom("triggers")
              .select("id")
              .where("id", "in", candidateTriggerIds)
              .orderBy("id", "asc")
              .forNoKeyUpdate()
              .execute();
          }
        }
        if (input.earlierBootsContained) await confirmFollowingWatchesEnded(transaction, input);
        let stopped = false;
        if (input.earlierBootsContained && input.agentsStopped) {
          const ended = await transaction
            .selectFrom("triggerWatchActivations")
            .select("id")
            .where("runnerId", "=", input.runnerId)
            .where("runnerBootId", "is distinct from", input.runnerBootId)
            .where(watchEndUnconfirmed())
            .orderBy("id", "asc")
            .forNoKeyUpdate()
            .execute();
          stopped = ended.length > 0;
          if (stopped) {
            const now = new Date();
            await transaction
              .updateTable("triggerWatchActivations")
              .set({
                healthySince: null,
                leaseExpiresAt: null,
                observed: "stopped",
                terminalEvidenceAt: now,
                updatedAt: now,
              })
              .where(
                "id",
                "in",
                ended.map(({ id }) => id),
              )
              .execute();
          }
        }
        const rows = await transaction
          .selectFrom("triggerWatchActivations")
          .innerJoin("triggers", "triggers.id", "triggerWatchActivations.triggerId")
          .innerJoin(
            "triggerRevisions",
            "triggerRevisions.id",
            "triggerWatchActivations.revisionId",
          )
          .innerJoin("threads", "threads.id", "triggerWatchActivations.anchorThreadId")
          .selectAll("triggerWatchActivations")
          .select([
            executableProgram.as("executable"),
            taskFollowsMainComputer().as("followsMainComputer"),
          ])
          .where("triggerWatchActivations.environmentId", "=", input.environmentId)
          .where("triggerWatchActivations.desired", "=", "active")
          .where("triggers.kind", "=", "watch")
          .orderBy("triggerWatchActivations.id", "asc")
          .forNoKeyUpdate("triggerWatchActivations")
          .execute();
        for (const row of rows) {
          if (!lockedThreadIds.has(row.anchorThreadId) || !lockedTriggers.has(row.triggerId)) {
            throw new TriggerOccurrenceSetChanged();
          }
        }
        const activations: WatchActivationContext[] = [];
        let unavailable = false;
        let halted = false;
        // A watch is an automation's program: on a computer whose Agents switch is off, or while
        // this Home may not start work (lease, seal, moved), it is held — still desired, not sent
        // to the Runner — until the switch or Home is back (which reconciles watches again).
        const { agentsOff, homeHeld } =
          rows.length === 0
            ? { agentsOff: false, homeHeld: false }
            : await transaction
                .selectNoFrom([
                  environmentAgentsOff(input.environmentId).as("agentsOff"),
                  homeWorkHeld().as("homeHeld"),
                ])
                .executeTakeFirstOrThrow();
        for (const row of rows) {
          const trigger = await transaction
            .selectFrom("triggers")
            .selectAll()
            .where("id", "=", row.triggerId)
            .executeTakeFirstOrThrow();
          const admission = await triggerLaunchStanding(transaction, trigger);
          if (
            trigger.status === "active" &&
            trigger.currentRevisionId === row.revisionId &&
            row.executable &&
            admission.kind === "held" &&
            admission.environmentId === row.environmentId
          ) {
            // Anchor has an unconfirmed Stop: keep `desired = 'active'` so proof lifts it,
            // and omit it from desired activations sent to the Runner while held.
            continue;
          }
          // The same while its connection or the company holds it.
          if (
            trigger.status === "active" &&
            trigger.currentRevisionId === row.revisionId &&
            row.executable &&
            admission.kind === "waiting"
          )
            continue;
          if (
            trigger.status !== "active" ||
            trigger.currentRevisionId !== row.revisionId ||
            !row.executable ||
            admission.kind !== "admitted" ||
            admission.environmentId !== row.environmentId
          ) {
            await transaction
              .updateTable("triggerWatchActivations")
              .set({
                desired: "stopped",
                leaseExpiresAt: null,
                observed: sql`case when runner_id is null then 'stopped' else observed end`,
                updatedAt: new Date(),
              })
              .where("id", "=", row.id)
              .execute();
            continue;
          }
          if (agentsOff || homeHeld || input.agentsStopped) continue;
          if (row.observed === "halted") {
            continue;
          }
          const sameExecution =
            row.runnerBootId === input.runnerBootId &&
            !row.terminalEvidenceAt &&
            row.observed !== "stopped" &&
            row.observed !== "expired";
          const priorBootUncontained =
            !sameExecution &&
            input.earlierBootsContained === false &&
            row.runnerBootId !== null &&
            row.runnerBootId !== input.runnerBootId &&
            !row.terminalEvidenceAt &&
            row.observed !== "stopped" &&
            row.observed !== "expired";
          // Its task is to be placed on the new main computer first: no computer starts it before.
          // What cannot be shown to have ended here is said below, as for any other.
          if (row.followsMainComputer && !priorBootUncontained) continue;
          if (input.unavailableReason !== undefined) {
            await transaction
              .updateTable("triggerWatchActivations")
              .set({
                healthySince: null,
                lastError: input.unavailableReason.slice(0, 20_000),
                lastExitCode: null,
                leaseExpiresAt: null,
                observed: "backoff",
                updatedAt: new Date(),
              })
              .where("id", "=", row.id)
              .execute();
            unavailable = true;
            continue;
          }
          const witness = await automationHandoffWitness(transaction, trigger);
          if (priorBootUncontained) {
            const now = new Date();
            const detail =
              "Watch did not start on the new boot because earlier-boot process containment could not be verified.";
            await transaction
              .updateTable("triggers")
              .set({
                failingSince: trigger.failingSince ?? now,
                watchCrashNotifiedAt: trigger.watchCrashNotifiedAt ?? now,
                updatedAt: now,
              })
              .where("id", "=", trigger.id)
              .execute();
            await transaction
              .updateTable("triggerWatchActivations")
              .set({
                healthySince: null,
                lastError: detail,
                leaseExpiresAt: null,
                observed: "halted",
                updatedAt: now,
              })
              .where("id", "=", row.id)
              .execute();
            if (!trigger.watchCrashNotifiedAt) {
              await recordAutomationFailure(transaction, {
                activationId: row.id,
                detail,
                reason: "watch-halted",
                triggerId: trigger.id,
              });
            }
            halted = true;
            continue;
          }
          const nextExecutionGeneration = sameExecution
            ? Number(row.executionGeneration)
            : Number(row.executionGeneration) + 1;
          if (!Number.isSafeInteger(nextExecutionGeneration)) {
            throw new OpensteerError({
              code: "internal",
              message: "Watch execution generation overflow",
            });
          }
          const binding = {
            ...(sameExecution ? {} : { ...witness, terminalEvidenceAt: null }),
            contactLostAt: null,
            executionGeneration: nextExecutionGeneration,
            leaseExpiresAt: input.leaseExpiresAt,
            ...(sameExecution
              ? {}
              : { healthySince: null, observed: "starting" as const, restartCount: 0 }),
            runnerBootId: input.runnerBootId,
            runnerConnectionGeneration: input.runnerConnectionGeneration,
            runnerId: input.runnerId,
            updatedAt: new Date(),
          };
          const preserve = row.connectionId !== null && !sameExecution;
          if (preserve) {
            if (
              row.runnerId !== input.runnerId ||
              Number(row.runnerConnectionGeneration) > input.runnerConnectionGeneration
            )
              continue;
            const now = new Date();
            await transaction
              .updateTable("triggerWatchActivations")
              .set({
                desired: "stopped",
                observed: "stopped",
                leaseExpiresAt: null,
                updatedAt: now,
                terminalEvidenceAt: row.terminalEvidenceAt ?? now,
                contactLostAt: row.terminalEvidenceAt ? row.contactLostAt : now,
              })
              .where("id", "=", row.id)
              .execute();
          }
          const { executable: _executable, followsMainComputer: _follows, ...prior } = row;
          const updated = preserve
            ? await transaction
                .insertInto("triggerWatchActivations")
                .values({
                  ...prior,
                  ...binding,
                  id: createId("triggerWatchActivation"),
                  createdAt: new Date(),
                  lastError: null,
                  lastExitCode: null,
                  stderrTail: "",
                  stdoutTail: "",
                })
                .returningAll()
                .executeTakeFirstOrThrow()
            : await transaction
                .updateTable("triggerWatchActivations")
                .set(binding)
                .where("id", "=", row.id)
                .where((eb) =>
                  eb.exists(
                    eb
                      .selectFrom("threads")
                      .select("threads.id")
                      .where("threads.id", "=", trigger.anchorThreadId)
                      .where("threads.unconfirmedStopRunId", "is", null),
                  ),
                )
                .returningAll()
                .executeTakeFirstOrThrow();
          activations.push({
            activation: watchActivationFromRow(updated),
            ...(updated.connectionId ? { connectionId: updated.connectionId } : {}),
            agentHome: (await personalSettings(transaction)).agentHome,
          });
        }
        const generation = await sql<{
          generation: string;
        }>`
        select nextval('public.trigger_watch_reconcile_generation')::text as generation
      `.execute(transaction);
        const reconcileGeneration = Number(generation.rows[0]?.generation);
        if (!Number.isSafeInteger(reconcileGeneration) || reconcileGeneration < 1) {
          throw new OpensteerError({
            code: "internal",
            message: "Invalid watch reconcile generation",
          });
        }
        return {
          activations,
          ...(halted ? { halted: true } : {}),
          reconcileGeneration,
          ...(stopped ? { stopped: true } : {}),
          ...(unavailable ? { unavailable: true } : {}),
        };
      },
      (error) => error instanceof TriggerOccurrenceSetChanged,
    );
  }
  async stopConnectionWatch(id: TriggerWatchActivationId, generation: number): Promise<void> {
    await this.#database
      .updateTable("triggerWatchActivations")
      .set({
        desired: "stopped",
        leaseExpiresAt: null,
        observed: sql`case when runner_id is null then 'stopped' else observed end`,
        updatedAt: new Date(),
      })
      .where("id", "=", id)
      .where("executionGeneration", "=", String(generation))
      .where("desired", "=", "active")
      .execute();
  }
  async assertActiveWatchBinding(input: ActiveWatchBindingInput): Promise<void> {
    await assertActiveWatchBinding(this.#database, input);
  }
  async watchScript(input: ActiveWatchBindingInput): Promise<{
    readonly encryptedSecrets: Buffer | null;
    readonly script: AutomationScript;
    readonly triggerId: TriggerId;
  }> {
    await this.assertActiveWatchBinding(input);
    const [revisionRow, triggerRow] = await Promise.all([
      this.#database
        .selectFrom("triggerRevisions")
        .select("script")
        .where("id", "=", input.revisionId)
        .where("triggerId", "=", input.triggerId)
        .executeTakeFirst(),
      this.#database
        .selectFrom("triggers")
        .select("encryptedSecrets")
        .where("id", "=", input.triggerId)
        .executeTakeFirstOrThrow(),
    ]);
    if (!revisionRow?.script) throw conflict(TRIGGER_SCRIPT_UPDATE_REASON);
    return {
      encryptedSecrets: triggerRow.encryptedSecrets ?? null,
      script: AutomationScriptSchema.parse(revisionRow.script),
      triggerId: input.triggerId,
    };
  }
  async getSecretNames(
    ownerId: UserId,
    triggerId: TriggerId,
  ): Promise<{ readonly hasEncryptedSecrets: boolean; readonly names: readonly string[] | null }> {
    await requirePersonalOwner(this.#database, ownerId);
    const row = await this.#database
      .selectFrom("triggers")
      .select([
        "secretNames",
        sql<boolean>`encrypted_secrets is not null`.as("hasEncryptedSecrets"),
      ])
      .where("id", "=", triggerId)
      .where("createdBy", "=", ownerId)
      .executeTakeFirst();
    if (!row) throw notFound("Automation not found");
    return {
      hasEncryptedSecrets: Boolean(row.hasEncryptedSecrets),
      names: Array.isArray(row.secretNames)
        ? row.secretNames.filter((item): item is string => typeof item === "string")
        : null,
    };
  }
  /**
   * One-time backfill of `triggers.secret_names` for rows written before `0119_automation_secret_names`
   * (where SQL cannot decrypt `encrypted_secrets` without the Host's `credentialKey`). Conditionally
   * updates only while `encrypted_secrets is not null` and `secret_names is null`, so it never
   * overwrites a concurrent secret update and never bumps revisions or restarts watches.
   */
  async backfillSecretNames(
    ownerId: UserId,
    triggerId: TriggerId,
    names: readonly string[],
  ): Promise<void> {
    await requirePersonalOwner(this.#database, ownerId);
    await this.#database
      .updateTable("triggers")
      .set({ secretNames: jsonValue([...names]) })
      .where("id", "=", triggerId)
      .where("createdBy", "=", ownerId)
      .where("encryptedSecrets", "is not", null)
      .where("secretNames", "is", null)
      .execute();
  }
  async getEncryptedSecrets(ownerId: UserId, triggerId: TriggerId): Promise<Buffer | null> {
    await requirePersonalOwner(this.#database, ownerId);
    const row = await this.#database
      .selectFrom("triggers")
      .select("encryptedSecrets")
      .where("id", "=", triggerId)
      .where("createdBy", "=", ownerId)
      .executeTakeFirst();
    if (!row) throw notFound("Automation not found");
    return row.encryptedSecrets ?? null;
  }
  async updateEncryptedSecrets<Result>(input: {
    readonly allowStopWithoutRestart?: boolean;
    readonly commandIdentity?: CommandIdentity | Pick<CommandIdentity, "admit">;
    readonly actorConnectionId?: string;
    readonly actorThreadId: ThreadId | null;
    readonly ownerId: UserId;
    readonly transform: (current: Buffer | null) => Promise<{
      readonly changed: boolean;
      readonly names: readonly string[];
      readonly result: Result;
      readonly sealed: { readonly envelope: Buffer; readonly keyVersion: number } | null;
    }>;
    readonly triggerId: TriggerId;
  }): Promise<{
    readonly changed: boolean;
    readonly replayed: boolean;
    readonly result: Result;
    readonly trigger: Trigger;
  }> {
    return commitPersonalMutation(this.#database, async (transaction) => {
      const fullIdentity =
        input.commandIdentity && "idempotencyKey" in input.commandIdentity
          ? input.commandIdentity
          : undefined;
      let outcomeChanged = false;
      let outcomeTrigger: Trigger | null = null;
      const runMutation = async (): Promise<Result> => {
        // B2: authority is decided solely by `admitCommand` (`commandIdentity.admit`), never by
        // store-level connection gates. When `administrationCommand` already ran `admit`, only
        // live connection verification (if any) runs here.
        const actorInput = fullIdentity
          ? input.actorConnectionId !== undefined
            ? { actorConnectionId: input.actorConnectionId }
            : {}
          : input;
        const admitted = await admitTriggerActor(transaction, input.ownerId, actorInput, {
          triggerId: input.triggerId,
        });
        await lockWatchAnchorPlacementForTrigger(transaction, input.triggerId);
        const trigger = await lockTriggerForMutation(transaction, {
          actorThreadId: input.actorThreadId,
          ownerId: input.ownerId,
          triggerId: input.triggerId,
          ...(admitted.input.actorConnectionId !== undefined
            ? { actorConnectionId: admitted.input.actorConnectionId }
            : {}),
        });
        if (trigger.status === "archived" && !input.allowStopWithoutRestart) {
          throw conflict("Archived automations cannot be changed");
        }
        const { changed, names, result, sealed } = await input.transform(
          trigger.encryptedSecrets ?? null,
        );
        if (!changed) {
          outcomeChanged = false;
          outcomeTrigger = triggerFromRow(trigger);
          return result;
        }
        const now = new Date();
        let nextRevisionId = trigger.currentRevisionId;
        let pauseWatchWithoutRestart = false;
        if (trigger.kind === "watch" && trigger.status !== "archived") {
          // S4/R6: a watch restart checks the exact same execution authority and personal-context
          // lineage rules as `update` and `setStatus`. If a watch cannot restart, adding/replacing
          // secrets is refused; removing or clearing secrets still succeeds by stopping the watch
          // without starting a replacement activation.
          if (trigger.status === "active") {
            try {
              if (
                trigger.originConnectionId !== null &&
                !(await lineagePersonalContext(transaction, trigger.originConnectionId))
              ) {
                throw noProgramWithoutPersonalContext();
              }
              await requireTriggerExecutionAuthority(transaction, trigger);
            } catch (error) {
              if (!input.allowStopWithoutRestart) throw error;
              pauseWatchWithoutRestart = true;
            }
          }
          const current = await transaction
            .selectFrom("triggerRevisions")
            .selectAll()
            .where("id", "=", trigger.currentRevisionId)
            .executeTakeFirstOrThrow();
          nextRevisionId = createId("triggerRevision");
          await transaction
            .insertInto("triggerRevisions")
            .values({
              createdAt: now,
              createdBy: input.ownerId,
              createdByThreadId: input.actorThreadId,
              id: nextRevisionId,
              ordinal: current.ordinal + 1,
              script: current.script === null ? null : jsonValue(current.script),
              source: jsonValue(current.source),
              triggerId: trigger.id,
            })
            .execute();
        }
        const updated = await transaction
          .updateTable("triggers")
          .set({
            currentRevisionId: nextRevisionId,
            encryptedSecrets: sealed?.envelope ?? null,
            secretNames: jsonValue([...names]),
            secretsKeyVersion: sealed?.keyVersion ?? null,
            ...(pauseWatchWithoutRestart
              ? {
                  pauseReason:
                    "Stopped because this watch could not restart after its secrets were removed.",
                  pausedAt: now,
                  pausedBy: "system",
                  pausedByConnectionId: null,
                  pausedByThreadId: null,
                  status: "paused",
                }
              : {}),
            updatedAt: now,
          })
          .where("id", "=", trigger.id)
          .returningAll()
          .executeTakeFirstOrThrow();
        if (trigger.kind === "watch" && trigger.status !== "archived") {
          await stopActiveWatchActivation(transaction, trigger.id, now);
          if (updated.status === "active" && !pauseWatchWithoutRestart) {
            const anchor = await transaction
              .selectFrom("threads")
              .select("environmentId")
              .where("id", "=", trigger.anchorThreadId)
              .executeTakeFirstOrThrow();
            await createWatchActivation(transaction, {
              anchorThreadId: trigger.anchorThreadId,
              createdBy: trigger.createdBy,
              environmentId: anchor.environmentId,
              revisionId: nextRevisionId,
              triggerId: trigger.id,
            });
          }
        }
        outcomeChanged = true;
        outcomeTrigger = triggerFromRow(updated);
        return result;
      };
      const result = fullIdentity
        ? await administrationCommand(transaction, fullIdentity, runMutation)
        : await runMutation();
      const replayed = !outcomeTrigger;
      if (!outcomeTrigger) {
        // Replayed idempotently via `administrationCommand` without running `runMutation`.
        const row = await transaction
          .selectFrom("triggers")
          .selectAll()
          .where("id", "=", input.triggerId)
          .where("createdBy", "=", input.ownerId)
          .executeTakeFirstOrThrow();
        outcomeTrigger = triggerFromRow(row);
      }
      return { changed: outcomeChanged, replayed, result, trigger: outcomeTrigger };
    });
  }
  async applyWatchStatus(input: {
    readonly verifiedContainment?: boolean;
    readonly activationId: TriggerWatchActivationId;
    readonly executionGeneration: number;
    readonly healthySince: Date | null;
    readonly lastError: string | null;
    readonly lastExitCode: number | null;
    readonly observed: TriggerWatchActivation["observed"];
    readonly restartCount: number;
    readonly runnerBootId: string;
    readonly runnerConnectionGeneration: number;
    readonly runnerId: RunnerId;
    readonly stderrTail: string;
    readonly stdoutTail: string;
  }): Promise<{
    readonly activation: TriggerWatchActivation;
  }> {
    return commitPersonalMutation(this.#database, async (transaction) => {
      const identity = await transaction
        .selectFrom("triggerWatchActivations")
        .select("triggerId")
        .where("id", "=", input.activationId)
        .executeTakeFirst();
      if (!identity) throw notFound("Watch activation not found");
      const trigger = await transaction
        .selectFrom("triggers")
        .selectAll()
        .where("id", "=", identity.triggerId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const activation = await transaction
        .selectFrom("triggerWatchActivations")
        .selectAll()
        .where("id", "=", input.activationId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!activation) throw notFound("Watch activation not found");
      const terminal = input.observed === "stopped" || input.observed === "expired";
      const admittedConnectionGeneration = Number(activation.runnerConnectionGeneration);
      if (
        activation.runnerId !== input.runnerId ||
        activation.runnerBootId !== input.runnerBootId ||
        (admittedConnectionGeneration !== input.runnerConnectionGeneration &&
          !(terminal && input.runnerConnectionGeneration > admittedConnectionGeneration)) ||
        Number(activation.executionGeneration) !== input.executionGeneration
      ) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Watch status binding is stale",
        });
      }
      if (input.restartCount < activation.restartCount) {
        throw conflict("Watch status is older than the stored restart count");
      }
      const now = new Date();
      const failureDelta =
        activation.desired === "active" ? input.restartCount - activation.restartCount : 0;
      let consecutiveFailures = activation.consecutiveFailures + failureDelta;
      const recovered =
        activation.desired === "active" &&
        input.observed === "running" &&
        input.healthySince !== null &&
        now.getTime() - input.healthySince.getTime() >= WATCH_HEALTHY_WINDOW_MS;
      if (recovered) {
        consecutiveFailures = 0;
        if (trigger.failingSince !== null || trigger.watchCrashNotifiedAt !== null) {
          await transaction
            .updateTable("triggers")
            .set({
              failingSince: null,
              watchCrashNotifiedAt: null,
              updatedAt: now,
            })
            .where("id", "=", trigger.id)
            .execute();
        }
      }
      // Y10 / T8 / AB3: Never auto-pause a crash-looping watch; emit one notice
      // ('watch-halted' when containment could not be verified, or 'watch-crash-loop' while retrying).
      const containmentHalted =
        activation.desired === "active" &&
        trigger.status === "active" &&
        input.observed === "halted";
      const crashLooping =
        activation.desired === "active" &&
        trigger.status === "active" &&
        consecutiveFailures >= WATCH_CRASH_NOTICE_THRESHOLD;
      if (containmentHalted || crashLooping) {
        await transaction
          .updateTable("triggers")
          .set({
            failingSince: trigger.failingSince ?? now,
            watchCrashNotifiedAt: trigger.watchCrashNotifiedAt ?? now,
            updatedAt: now,
          })
          .where("id", "=", trigger.id)
          .execute();
        if (!trigger.watchCrashNotifiedAt) {
          const exitPrefix = input.lastExitCode !== null ? `exit ${input.lastExitCode}: ` : "";
          const rawDetail =
            input.lastError ??
            (input.stderrTail.trim() ? input.stderrTail.slice(-2_000) : "Watch exited repeatedly.");
          await recordAutomationFailure(transaction, {
            activationId: activation.id,
            detail: `${exitPrefix}${rawDetail}`,
            reason: containmentHalted ? "watch-halted" : "watch-crash-loop",
            triggerId: trigger.id,
          });
        }
      }
      const updated = await transaction
        .updateTable("triggerWatchActivations")
        .set({
          consecutiveFailures,
          desired: activation.desired,
          healthySince: input.healthySince,
          lastError: input.lastError,
          lastExitCode: input.lastExitCode,
          observed: input.observed,
          ...(terminal && activation.connectionId
            ? {
                terminalEvidenceAt: activation.terminalEvidenceAt ?? now,
                contactLostAt: activation.terminalEvidenceAt
                  ? activation.contactLostAt
                  : input.verifiedContainment
                    ? null
                    : now,
              }
            : { contactLostAt: null }),
          restartCount: input.restartCount,
          stderrTail: input.stderrTail,
          stdoutTail: input.stdoutTail,
          updatedAt: now,
        })
        .where("id", "=", activation.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      if (terminal) await wakePlacementOf(transaction, [activation.anchorThreadId]);
      return {
        activation: watchActivationFromRow(updated),
      };
    });
  }
  async getForOwner(
    triggerId: TriggerId,
    ownerId: UserId,
    occurrenceLimit: number,
    originConnectionId?: string,
  ): Promise<TriggerDetail | null> {
    await requirePersonalOwner(this.#database, ownerId);
    let query = this.#database
      .selectFrom("triggers")
      .innerJoin("threads", "threads.id", "triggers.anchorThreadId")
      .selectAll("triggers")
      .leftJoin("threads as authorThread", "authorThread.id", "triggers.createdByThreadId")
      .select([
        "threads.title as anchorThreadTitle",
        "threads.unconfirmedStopRunId as anchorUnconfirmedStopRunId",
        stoppedAgent(this.#database).as("stoppedBy"),
        "authorThread.title as createdByThreadTitle",
      ])
      .where("triggers.id", "=", triggerId)
      .where("triggers.createdBy", "=", ownerId)
      .$if(originConnectionId !== undefined, (q) =>
        q.where("triggers.originConnectionId", "=", originConnectionId!),
      );
    const row = await query.executeTakeFirst();
    if (!row) return null;
    const { anchorThreadTitle, anchorUnconfirmedStopRunId, createdByThreadTitle, ...trigger } = row;
    const [revision, occurrences, activation] = await Promise.all([
      this.#database
        .selectFrom("triggerRevisions")
        .selectAll()
        .where("id", "=", trigger.currentRevisionId)
        .executeTakeFirstOrThrow(),
      this.#database
        .selectFrom("triggerOccurrences")
        .leftJoin("commands", "commands.id", "triggerOccurrences.commandId")
        .selectAll("triggerOccurrences")
        .select(["commands.frameSentAt", manualFiring.as("canStop")])
        .where("triggerOccurrences.triggerId", "=", trigger.id)
        .orderBy(sql<boolean>`trigger_occurrences.status = 'running'`, "desc")
        .orderBy("triggerOccurrences.createdAt", "desc")
        .orderBy("triggerOccurrences.id", "desc")
        .limit(Math.min(Math.max(occurrenceLimit, 1), 100))
        .execute(),
      this.#database
        .selectFrom("triggerWatchActivations")
        .selectAll()
        .where("triggerId", "=", trigger.id)
        .orderBy("createdAt", "desc")
        .orderBy("id", "desc")
        .executeTakeFirst(),
    ]);
    const causalRunRows =
      occurrences.length === 0
        ? []
        : await this.#database
            .selectFrom("runs")
            .innerJoin("threads", "threads.id", "runs.threadId")
            .innerJoin(
              "triggerOccurrences",
              "triggerOccurrences.causalChainId",
              "runs.causalChainId",
            )
            .selectAll("runs")
            .select(["threads.title as threadTitle", "triggerOccurrences.id as occurrenceId"])
            .distinct()
            .where(
              "triggerOccurrences.id",
              "in",
              occurrences.map(({ id }) => id),
            )
            .orderBy("runs.createdAt", "desc")
            .orderBy("runs.id", "desc")
            .orderBy("triggerOccurrences.id", "desc")
            .limit(101)
            .execute();
    const steeredRunRows =
      occurrences.length === 0
        ? []
        : await this.#database
            .selectFrom("runs")
            .innerJoin("threads", "threads.id", "runs.threadId")
            .innerJoin("threadInputs", "threadInputs.runId", "runs.id")
            .where("threadInputs.policy", "=", "steer")
            .innerJoin(
              "triggerOccurrences",
              "triggerOccurrences.causalChainId",
              "threadInputs.causalChainId",
            )
            .selectAll("runs")
            .select(["threads.title as threadTitle", "triggerOccurrences.id as occurrenceId"])
            .distinct()
            .where(
              "triggerOccurrences.id",
              "in",
              occurrences.map(({ id }) => id),
            )
            .orderBy("runs.createdAt", "desc")
            .orderBy("runs.id", "desc")
            .orderBy("triggerOccurrences.id", "desc")
            .limit(101)
            .execute();
    const downstreamRunRows = [
      ...new Map(
        [...causalRunRows, ...steeredRunRows]
          .sort(
            (left, right) =>
              right.createdAt.getTime() - left.createdAt.getTime() ||
              right.id.localeCompare(left.id) ||
              right.occurrenceId.localeCompare(left.occurrenceId),
          )
          .map((row) => [`${row.occurrenceId}:${row.id}`, row] as const),
      ).values(),
    ];
    const parsed = revisionFromRow({ ...revision, source: sourceForDisplay(revision.source) });
    return {
      activation: activation ? watchActivationFromRow(activation) : null,
      anchorThread: await readTask(this.#database, trigger.anchorThreadId, ownerId),
      anchorThreadTitle,
      createdByThreadTitle,
      downstreamRuns: downstreamRunRows.slice(0, 100).map((row) => ({
        occurrenceId: row.occurrenceId,
        run: runFromRow(row),
        threadTitle: row.threadTitle,
      })),
      downstreamRunsTruncated: downstreamRunRows.length > 100,
      occurrences: occurrences.map(occurrenceFromRow),
      revision: parsed,
      trigger: triggerFromRow(
        trigger,
        parsed.script === null,
        anchorUnconfirmedStopRunId !== null,
        companyHoldsPrograms(this.#database) ?? restReason(row.stoppedBy),
      ),
    };
  }
  enqueueWebhook(input: {
    readonly headers: Readonly<Record<string, string>>;
    readonly method: string;
    readonly path?: string;
    readonly payload?: unknown;
    readonly query?: Readonly<Record<string, string | readonly string[]>>;
    readonly rawBody?: Buffer | null;
    readonly routeKey: string;
  }): Promise<{
    readonly occurrence: TriggerOccurrence;
    readonly wasDuplicate: boolean;
  }> {
    return commitPersonalMutation(this.#database, async (transaction) => {
      const trigger = await transaction
        .selectFrom("triggers")
        .selectAll()
        .where("webhookRouteKey", "=", input.routeKey)
        .where("kind", "=", "webhook")
        .forNoKeyUpdate()
        .executeTakeFirst();
      // Unknown, paused, archived, rotated, waiting-chat, or lost-authority keys return identical 404 (T7 / AA14.3).
      if (!trigger || trigger.status !== "active") throw notFound("Webhook not found");
      try {
        await requireTriggerExecutionAuthority(transaction, trigger);
      } catch (error) {
        if (
          error instanceof TriggerChatWaiting ||
          (error instanceof OpensteerError &&
            (error.code === "forbidden" || error.code === "conflict" || error.code === "not_found"))
        ) {
          throw notFound("Webhook not found");
        }
        throw error;
      }
      // Y11: Every webhook request queues in FIFO order (up to 100 pending, then 429).
      const sourceKey = `webhook:${globalThis.crypto.randomUUID()}`;
      const rawBody = input.rawBody && input.rawBody.byteLength > 0 ? input.rawBody : null;
      const query: Record<string, string | string[]> | undefined = input.query
        ? Object.fromEntries(
            Object.entries(input.query).map(([k, v]) => [k, typeof v === "string" ? v : [...v]]),
          )
        : undefined;
      return enqueueOccurrence(
        transaction,
        trigger,
        sourceKey,
        {
          payload: input.payload ?? null,
          source: {
            ...(rawBody ? { bodyBytes: rawBody.byteLength } : { bodyBytes: 0 }),
            headers: {
              ...input.headers,
            },
            kind: "webhook",
            method: input.method,
            ...(input.path ? { path: input.path } : {}),
            ...(query ? { query } : {}),
          },
        },
        rawBody,
      ).catch((error: unknown) => {
        if (!(error instanceof TriggerChatWaiting)) throw error;
        if (!error.company) throw notFound("Webhook not found");
        // Whoever sent it is asked to try again later, and hears nothing of the company.
        throw new OpensteerError({
          code: "resource_exhausted",
          message: "This webhook takes nothing right now",
        });
      });
    });
  }
  enqueueManual(input: {
    readonly actorThreadId: ThreadId | null;
    readonly commandIdentity?: Pick<CommandIdentity, "admit">;
    /** The external agent connection the actor works for, checked under this mutation's fence. */
    readonly actorConnectionId?: string;
    readonly ownerId: UserId;
    readonly idempotencyKey?: string;
    readonly payload?: unknown;
    readonly triggerId: TriggerId;
  }): Promise<TriggerOccurrence> {
    return commitPersonalMutation(this.#database, async (transaction) => {
      input = (
        await admitTriggerActor(transaction, input.ownerId, input, {
          triggerId: input.triggerId,
        })
      ).input;
      const trigger = await lockTriggerForMutation(transaction, input);
      if (trigger.status === "archived") throw conflict("Archived automation cannot run");
      if (trigger.kind === "watch") {
        throw conflict("Watch automations run continuously and cannot create occurrences");
      }
      await requireTriggerExecutionAuthority(transaction, trigger);
      const paused = trigger.status === "paused";
      if (
        paused &&
        (input.actorThreadId !== null || input.actorConnectionId || input.commandIdentity?.admit)
      ) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Only you can run a paused automation.",
        });
      }
      const sourceKey =
        input.idempotencyKey === undefined
          ? `manual:${globalThis.crypto.randomUUID()}`
          : `manual-command:${JSON.stringify([input.ownerId, input.actorThreadId, input.idempotencyKey])}`;
      const pausedKey = pausedRunPrefix + sourceKey;
      if (input.idempotencyKey !== undefined) {
        // A retry can cross Pause or Resume. It still names the original run.
        const existing = await transaction
          .selectFrom("triggerOccurrences")
          .leftJoin("commands", "commands.id", "triggerOccurrences.commandId")
          .selectAll("triggerOccurrences")
          .select("commands.frameSentAt")
          .where("triggerOccurrences.triggerId", "=", trigger.id)
          .where("triggerOccurrences.sourceKey", "in", [sourceKey, pausedKey])
          .executeTakeFirst();
        if (existing) return occurrenceFromRow(existing);
      }
      // Y11: Manual run_now is refused while a firing is already pending or running.
      const activeOccurrence = await transaction
        .selectFrom("triggerOccurrences")
        .select("id")
        .where("triggerId", "=", trigger.id)
        .where("status", "in", ["pending", "running"])
        .executeTakeFirst();
      if (activeOccurrence) throw conflict("This automation already has a firing in progress.");
      const key = paused ? pausedKey : sourceKey;
      const enqueued = await enqueueOccurrence(transaction, trigger, key, {
        payload: input.payload,
        source: { kind: "manual" },
      });
      return enqueued.occurrence;
    });
  }

  /**
   * Cancels queued work that has not reached a Runner. An Occurrence whose
   * Command was claimed while this ran keeps running: the conditional Command
   * update is the single arbiter, so exactly one of cancel and dispatch wins
   * and the loser reports the Occurrence as untouched. An explicit Stop
   * targets a manual run and waits for its computer to confirm termination.
   */
  async cancelPendingOccurrences(
    ownerId: UserId,
    input: {
      readonly actorThreadId: ThreadId | null;
      readonly commandIdentity?: Pick<CommandIdentity, "admit">;
      /** The external agent connection the actor works for, checked under this mutation's fence. */
      readonly actorConnectionId?: string;
      readonly occurrenceId?: TriggerOccurrenceId;
      readonly stopRunning?: true;
      readonly triggerId: TriggerId;
    },
  ): Promise<{
    readonly canceledOccurrenceIds: readonly TriggerOccurrenceId[];
    readonly stopping?: RunningFiringRef;
  }> {
    return commitPersonalMutation(
      this.#database,
      async (transaction) => {
        input = (await admitTriggerActor(transaction, ownerId, input)).input;
        if (input.stopRunning && !input.occurrenceId)
          throw new OpensteerError({
            code: "bad_request",
            message: "Choose a manual run to stop.",
          });
        const candidates = transaction
          .selectFrom("triggerOccurrences")
          .where("triggerId", "=", input.triggerId)
          .$if(input.stopRunning === true, (query) => query.where(manualFiring))
          .where((eb) =>
            input.occurrenceId === undefined
              ? eb("status", "=", "pending")
              : eb.and([
                  eb("id", "=", input.occurrenceId),
                  eb.or([
                    eb("status", "=", "pending"),
                    eb.and([
                      eb("status", "=", "running"),
                      input.stopRunning
                        ? eb.val(true)
                        : eb.and([
                            eb("connectionId", "is", null),
                            eb("contactLostAt", "is not", null),
                          ]),
                    ]),
                  ]),
                ]),
          )
          .orderBy("id", "asc");
        const observedCancelable = await candidates.select("id").forNoKeyUpdate().execute();
        const heldOccurrences = new Set(observedCancelable.map(({ id }) => id));
        if (input.occurrenceId && heldOccurrences.size) {
          const anchor = await transaction
            .selectFrom("triggers")
            .select("anchorThreadId")
            .where("id", "=", input.triggerId)
            .executeTakeFirst();
          if (anchor)
            await lockRequestThreads(transaction, [
              anchor.anchorThreadId,
              ...(await automationProposalThreads(
                transaction,
                input.triggerId,
                input.occurrenceId,
              )),
            ]);
        }
        const trigger = await lockTriggerForMutation(transaction, {
          ...input,
          ownerId,
        });
        if (input.occurrenceId) {
          const target = await transaction
            .selectFrom("triggerOccurrences")
            .select("id")
            .where("id", "=", input.occurrenceId)
            .where("triggerId", "=", trigger.id)
            .executeTakeFirst();
          if (!target) throw notFound("Automation occurrence not found");
        }
        const cancelable = await candidates
          .select([
            "commandId",
            "connectionId",
            "contactLostAt",
            "id",
            "status",
            "runnerId",
            "runnerBootId",
            "executionGeneration",
            "environmentId",
          ])
          .execute();
        if (cancelable.some(({ id }) => !heldOccurrences.has(id))) {
          throw new TriggerOccurrenceSetChanged(
            "Pending occurrences changed before Trigger fencing",
          );
        }
        const now = new Date();
        const cancellation = {
          code: "canceled_by_owner",
          message: "Automation occurrence was canceled before it reached its computer",
        };
        const lostUnknown = {
          stopRequested: true,
          code: "outcome_unknown",
          message: "Outcome unknown: ended after contact with its computer was lost.",
        };
        const canceledOccurrenceIds: TriggerOccurrenceId[] = [];
        if (cancelable.length) {
          if (input.occurrenceId && cancelable.some((row) => row.status === "running"))
            await closeAutomationProposals(transaction, trigger.id, input.occurrenceId);
          await transaction
            .selectFrom("commands")
            .select("id")
            .where(
              "id",
              "in",
              cancelable.map(({ commandId }) => commandId),
            )
            .orderBy("id", "asc")
            .forNoKeyUpdate()
            .execute();
        }
        for (const row of cancelable) {
          if (row.status === "running" && input.stopRunning) {
            if (!row.runnerId || !row.runnerBootId) throw conflict("This run has no computer.");
            await transaction
              .updateTable("triggerOccurrences")
              .set({
                error: jsonValue({
                  stopRequested: true,
                  message: "Waiting for the computer to stop.",
                }),
                updatedAt: now,
              })
              .where("id", "=", row.id)
              .execute();
            await wakePausedTriggerInterrupts(transaction);
            return {
              canceledOccurrenceIds,
              stopping: {
                commandId: row.commandId,
                occurrenceId: row.id,
                environmentId: row.environmentId,
                runnerId: row.runnerId,
                runnerBootId: row.runnerBootId,
                executionGeneration: row.executionGeneration,
              },
            };
          }
          if (row.status === "running" && row.connectionId === null && row.contactLostAt !== null) {
            await transaction
              .updateTable("commands")
              .set({
                lastError: jsonValue(lostUnknown),
                status: "unknown",
                updatedAt: now,
              })
              .where("id", "=", row.commandId)
              .where("status", "=", "dispatched")
              .execute();
            await transaction
              .updateTable("triggerOccurrences")
              .set({
                completedAt: now,
                error: jsonValue(lostUnknown),
                status: "unknown",
                updatedAt: now,
              })
              .where("id", "=", row.id)
              .where("status", "=", "running")
              .execute();
            canceledOccurrenceIds.push(row.id);
            continue;
          }
          canceledOccurrenceIds.push(
            ...(await cancelPendingCommandOccurrences(transaction, [row], cancellation, now, {
              includeUnsentDispatched: input.stopRunning === true,
            })),
          );
        }
        if (canceledOccurrenceIds.length > 0) {
          await wakeExecutionCommands(transaction);
        }
        return {
          canceledOccurrenceIds,
        };
      },
      (error) => error instanceof TriggerOccurrenceSetChanged,
    );
  }

  /** When the earliest active, runnable schedule is due; null when none is armed. */
  async nextScheduleAt(): Promise<Date | null> {
    const row = await this.#database
      .selectFrom("triggers")
      .innerJoin("triggerRevisions", "triggerRevisions.id", "triggers.currentRevisionId")
      .select((eb) => eb.fn.min("triggers.nextFireAt").as("next"))
      .where("triggers.kind", "=", "schedule")
      .where("triggers.status", "=", "active")
      .where(executableProgram)
      // As the claim: a paused chat's or Stop-held anchor's schedule is not due, so the loop neither spins nor backs off.
      .where((eb) => eb.not(triggerChatHeld(this.#database)))
      .where((eb) => eb.not(triggerAnchorStopHeld()))
      // Nor is any while this Home may not start work; the loop is woken when it may.
      .where((eb) => eb.not(homeWorkHeld()))
      .executeTakeFirst();
    return row?.next ? new Date(row.next) : null;
  }

  /**
   * Fires every due schedule. Each due Trigger changes whether or not it gets
   * an Occurrence — it is paused, or its next instant moves on — so the
   * The caller refreshes the Deployment's Trigger list after commit.
   */
  async claimDueSchedules(
    now = new Date(),
    limit = 64,
    /**
     * Tests only: `afterDueRead` runs after the due schedules are read and before their
     * authority is; `afterAuthority` after the authority is read; `beforeEnqueue` just before
     * the occurrence is recorded.
     */
    seam?: {
      readonly afterDueRead?: () => Promise<void>;
      readonly afterAuthority?: () => Promise<void>;
      readonly beforeEnqueue?: () => Promise<void>;
    },
  ): Promise<{
    readonly occurrences: readonly TriggerOccurrence[];
    readonly changed: boolean;
    /** Schedules this claim could not process; each was rolled back alone. */
    readonly failures: readonly unknown[];
    /** Running firings on schedules paused during this pass (e.g., authority loss, AA10). */
    readonly runningFirings: readonly RunningFiringRef[];
  }> {
    const dueSchedules = (database: Kysely<DatabaseSchema>) =>
      database
        .selectFrom("triggers")
        .innerJoin("triggerRevisions", "triggerRevisions.id", "triggers.currentRevisionId")
        .where("triggers.kind", "=", "schedule")
        .where("triggers.status", "=", "active")
        .where("triggers.nextFireAt", "<=", now)
        .where(executableProgram)
        // A paused chat's or Stop-held anchor's schedule does not fire: no occurrence, no move, no pause, no error.
        .where((eb) => eb.not(triggerChatHeld(database)))
        .where((eb) => eb.not(triggerAnchorStopHeld()))
        // Nor does any while this Home may not start work (lease, seal, moved).
        .where((eb) => eb.not(homeWorkHeld()));
    const candidate = await dueSchedules(this.#database)
      .select("triggers.id")
      .limit(1)
      .executeTakeFirst();
    if (!candidate) return { occurrences: [], changed: false, failures: [], runningFirings: [] };
    // Schedules this pass paused on its own: what their lineage asked closes once it commits.
    const paused: TriggerId[] = [];
    const pass = await commitPersonalMutation(this.#database, async (transaction) => {
      paused.length = 0;
      const due = await dueSchedules(transaction)
        .selectAll("triggers")
        .orderBy("triggers.nextFireAt", "asc")
        .orderBy("triggers.id", "asc")
        .limit(Math.min(Math.max(limit, 1), 256))
        .forNoKeyUpdate("triggers")
        .skipLocked()
        .execute();
      const occurrences: TriggerOccurrence[] = [];
      const failures: unknown[] = [];
      const runningFirings: RunningFiringRef[] = [];
      let claimed = 0;
      // Each schedule is claimed under its own savepoint: one that cannot be
      // claimed rolls back alone and is reported, instead of failing the whole
      // batch and starving every schedule behind it on every pass.
      const claim = async (
        trigger: (typeof due)[number],
      ): Promise<
        | { readonly occurrence?: TriggerOccurrence; readonly runningFirings?: RunningFiringRef[] }
        | typeof held
      > => {
        if (!trigger.nextFireAt) return {};
        let occurrence: TriggerOccurrence | undefined;
        await seam?.afterDueRead?.();
        // Held or lost, read as one fact in one statement: a chat that started waiting since the
        // due read is held (nothing created, nothing moved); only an end pauses the automation.
        // Claim the due time even for a removed legacy anchor. Handing work to a
        // computer is a separate decision and still requires an open task.
        const standing = await triggerLaunchStanding(transaction, trigger, {
          requireOpenTask: false,
        });
        await seam?.afterAuthority?.();
        if (standing.kind === "waiting" || standing.kind === "held") return held;
        const pause = async (pauseReason: string) => {
          await pauseTriggerInTransaction(transaction, trigger, {
            pauseReason,
            pausedBy: "system",
          });
          paused.push(trigger.id);
          const running = await transaction
            .selectFrom("triggerOccurrences")
            .select([
              "commandId",
              "environmentId",
              "executionGeneration",
              "id",
              "runnerBootId",
              "runnerId",
            ])
            .where("triggerId", "=", trigger.id)
            .where("status", "=", "running")
            .where("runnerId", "is not", null)
            .where("runnerBootId", "is not", null)
            .orderBy("id", "asc")
            .execute();
          return {
            runningFirings: running.map((row) => ({
              commandId: row.commandId,
              environmentId: row.environmentId,
              executionGeneration: row.executionGeneration,
              occurrenceId: row.id,
              runnerBootId: row.runnerBootId!,
              runnerId: row.runnerId!,
            })),
          };
        };
        if (standing.kind === "refused") return pause(noAutomationPauseReason);
        if (standing.kind === "lost") return pause(triggerAuthorityLossPauseReason);
        const revision = await transaction
          .selectFrom("triggerRevisions")
          .selectAll()
          .where("id", "=", trigger.currentRevisionId)
          .executeTakeFirstOrThrow();
        const reason = scheduleLimitReason(revision.source);
        if (reason) return pause(reason);
        const source = TriggerSourceSchema.parse(revision.source);
        if (source.kind !== "schedule") throw new Error("Schedule Trigger revision is invalid");
        const scheduledFor = trigger.nextFireAt;
        const lateBy = now.getTime() - scheduledFor.getTime();
        // Due more than a day ago (the computer slept, the Home waited for its lease or was
        // sealed): nothing of it runs now; the schedule goes on from its next time and says once
        // what it skipped.
        if (lateBy > scheduleSkippedAfterMs) {
          const next = resumedScheduleFireAt(source.schedule, now);
          await transaction
            .updateTable("triggers")
            .set({ nextFireAt: next, updatedAt: new Date() })
            .where("id", "=", trigger.id)
            .execute();
          await recordAutomationFailure(transaction, {
            detail: `Opensteer could not start anything for more than a day, so runs due from ${scheduledFor.toISOString()} until ${now.toISOString()} were skipped; ${next ? `it runs next at ${next.toISOString()}` : "it has no later run"}.`,
            reason: "skipped-overdue",
            triggerId: trigger.id,
          });
          return {};
        }
        // T10 / AA8: One firing at a time. When a schedule comes due while a firing is running,
        // enqueue ONE waiting pending firing (if none is waiting yet) and emit a one-time overrun
        // notice; further due times collapse into that single waiting firing. A firing still running
        // a few seconds into the next minute is no news, and each notice wakes the task above and
        // through its reply the person, so only one that has gone on for long is told.
        const runningOccurrence = await transaction
          .selectFrom("triggerOccurrences")
          .select(["id", "startedAt"])
          .where("triggerId", "=", trigger.id)
          .where("status", "=", "running")
          .executeTakeFirst();
        const notifyOverrun =
          runningOccurrence?.startedAt != null &&
          now.getTime() - runningOccurrence.startedAt.getTime() > scheduleRanLateAfterMs &&
          trigger.overrunNotifiedAt === null;
        if (!(await scheduledOccurrenceExists(transaction, trigger.id, ["pending"]))) {
          await seam?.beforeEnqueue?.();
          const enqueued = await enqueueOccurrence(
            transaction,
            trigger,
            `schedule:${revision.id}:${scheduledFor.toISOString()}`,
            {
              payload: source.schedule.payload ?? null,
              source: {
                kind: "schedule",
                scheduledFor: scheduledFor.toISOString(),
              },
            },
            null,
            lateBy > scheduleRanLateAfterMs,
          );
          occurrence = enqueued.occurrence;
        }
        const next = nextTriggerFireAfter(
          source.schedule,
          new Date(Math.max(now.getTime(), scheduledFor.getTime())),
        );
        const updatedAt = new Date();
        await transaction
          .updateTable("triggers")
          .set({
            nextFireAt: next,
            ...(notifyOverrun ? { overrunNotifiedAt: updatedAt } : {}),
            updatedAt,
          })
          .where("id", "=", trigger.id)
          .execute();
        if (notifyOverrun) {
          await recordAutomationFailure(transaction, {
            detail: `Scheduled run for ${scheduledFor.toISOString()} came due while a previous firing was still running; one waiting firing is queued.`,
            reason: "overran-schedule",
            triggerId: trigger.id,
          });
        }
        return occurrence ? { occurrence } : {};
      };
      for (const trigger of due) {
        await sql`savepoint claim_schedule`.execute(transaction);
        try {
          const outcome = await claim(trigger);
          if (outcome === held) {
            // Held changes nothing: the savepoint holds nothing to keep.
            await sql`rollback to savepoint claim_schedule`.execute(transaction);
            continue;
          }
          await sql`release savepoint claim_schedule`.execute(transaction);
          if (outcome.occurrence) occurrences.push(outcome.occurrence);
          if (outcome.runningFirings?.length) runningFirings.push(...outcome.runningFirings);
          claimed += 1;
        } catch (error) {
          await sql`rollback to savepoint claim_schedule`.execute(transaction);
          // Its chat started waiting before the occurrence was recorded: held, not a failure.
          if (error instanceof TriggerChatWaiting) continue;
          failures.push(error);
        }
      }
      return {
        occurrences,
        changed: claimed > 0,
        failures,
        runningFirings,
      };
    });
    await this.#closeEndedAutomationAsks(paused);
    return pass;
  }

  /**
   * An automation the scheduler paused acts no more: after the pass
   * commits, what its lineage asked closes, its tasks locked first as every task is. One active
   * again by then (a resume meanwhile, or a claim rolled back) keeps its asks. This is tidying,
   * not the decision: the click refuses such an ask on its own (`automationLineageStands`), so a
   * failure here is logged and not retried.
   */
  async #closeEndedAutomationAsks(triggerIds: readonly TriggerId[]): Promise<void> {
    for (const triggerId of new Set(triggerIds))
      await commitPersonalMutation(this.#database, async (transaction) => {
        await lockRequestThreads(
          transaction,
          await automationProposalThreads(transaction, triggerId),
        );
        const trigger = await transaction
          .selectFrom("triggers")
          .select("status")
          .where("id", "=", triggerId)
          .executeTakeFirst();
        if (trigger && trigger.status !== "active")
          await closeAutomationProposals(transaction, triggerId);
      }).catch((error: unknown) =>
        console.warn("An ended automation's asks could not be closed now", {
          triggerId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
  }
  async listPausedRunningFirings(): Promise<readonly RunningFiringRef[]> {
    const rows = await this.#database
      .selectFrom("triggerOccurrences")
      .innerJoin("triggers", "triggers.id", "triggerOccurrences.triggerId")
      .select([
        "triggerOccurrences.commandId",
        "triggerOccurrences.environmentId",
        "triggerOccurrences.executionGeneration",
        "triggerOccurrences.id",
        "triggerOccurrences.runnerBootId",
        "triggerOccurrences.runnerId",
      ])
      .where("triggerOccurrences.status", "=", "running")
      .where(sql<boolean>`(not (${firingMayRun}) or ${agentFiringStopped})`)
      .where("triggerOccurrences.runnerId", "is not", null)
      .where("triggerOccurrences.runnerBootId", "is not", null)
      .orderBy("triggerOccurrences.id", "asc")
      .execute();
    return rows.map((row) => ({
      commandId: row.commandId,
      environmentId: row.environmentId,
      executionGeneration: row.executionGeneration,
      occurrenceId: row.id,
      runnerBootId: row.runnerBootId!,
      runnerId: row.runnerId!,
    }));
  }
  async isFiringStillRunning(firing: RunningFiringRef): Promise<boolean> {
    const row = await this.#database
      .selectFrom("triggerOccurrences")
      .select("id")
      .where("id", "=", firing.occurrenceId)
      .where("status", "=", "running")
      .where("runnerId", "=", firing.runnerId)
      .where("runnerBootId", "=", firing.runnerBootId)
      .where("executionGeneration", "=", firing.executionGeneration)
      .executeTakeFirst();
    return row !== undefined;
  }
  async loadDispatchContext(commandId: CommandId): Promise<TriggerDispatchContext> {
    const occurrence = await this.#database
      .selectFrom("triggerOccurrences")
      .selectAll()
      .where("commandId", "=", commandId)
      .executeTakeFirst();
    if (!occurrence)
      throw new OpensteerError({
        code: "not_found",
        message: "Trigger command not found",
      });
    const trigger = await dispatchTrigger(this.#database, occurrence.id);
    await requireTriggerLaunchAuthority(this.#database, trigger);
    const [revision, anchorThread] = await Promise.all([
      this.#database
        .selectFrom("triggerRevisions")
        .selectAll()
        .where("id", "=", occurrence.revisionId)
        .executeTakeFirstOrThrow(),
      this.#database
        .selectFrom("threads")
        .select(["environmentId", "id"])
        .where("id", "=", trigger.anchorThreadId)
        .executeTakeFirstOrThrow(),
    ]);
    return {
      anchorThread,
      encryptedSecrets: trigger.encryptedSecrets ?? null,
      occurrence: occurrenceFromRow(occurrence),
      revision: revisionFromRow(revision),
      script: revision.script ? AutomationScriptSchema.parse(revision.script) : null,
      trigger: triggerFromRow(trigger),
      webhookBody: occurrence.webhookBody ?? null,
      agentHome: (await personalSettings(this.#database)).agentHome,
    };
  }
  async startExecution(input: {
    readonly commandId: CommandId;
    readonly runnerBootId: string;
    readonly runnerId: RunnerId;
  }): Promise<{
    readonly context: TriggerDispatchContext;
    readonly executionGeneration: number;
    readonly connectionId: string | null;
  }> {
    return commitPersonalMutation(this.#database, async (transaction) => {
      // Serialize handing off a new generation with Stop, before locking its occurrence.
      await transaction
        .selectFrom("agentConnections")
        .select("id")
        .where(
          "id",
          "in",
          transaction
            .selectFrom("triggerOccurrences")
            .innerJoin("triggers", "triggers.id", "triggerOccurrences.triggerId")
            .select("triggers.originConnectionId")
            .where("triggerOccurrences.commandId", "=", input.commandId),
        )
        .forShare()
        .execute();
      const occurrence = await transaction
        .selectFrom("triggerOccurrences")
        .innerJoin("commands", "commands.id", "triggerOccurrences.commandId")
        .selectAll("triggerOccurrences")
        .select("commands.status as commandStatus")
        .where("triggerOccurrences.commandId", "=", input.commandId)
        .forNoKeyUpdate("triggerOccurrences")
        .executeTakeFirst();
      if (!occurrence || occurrence.commandStatus !== "dispatched") {
        throw conflict("Trigger command is not dispatchable");
      }
      const trigger = await dispatchTrigger(transaction, occurrence.id);
      await requireTriggerLaunchAuthority(transaction, trigger, { lockAnchor: true });
      let executionGeneration = occurrence.executionGeneration;
      if (occurrence.status === "pending") {
        const witness = await automationHandoffWitness(transaction, trigger);
        executionGeneration += 1;
        const startedAt = new Date();
        const source = occurrence.event.source;
        const updated = await transaction
          .updateTable("triggerOccurrences")
          .set({
            ...witness,
            error: null,
            terminalEvidenceAt: null,
            contactLostAt: null,
            executionGeneration,
            status: "running",
            runnerBootId: input.runnerBootId,
            runnerId: input.runnerId,
            // A schedule can queue on time and wait for a sleeping computer.
            ranLate:
              occurrence.ranLate ||
              (source.kind === "schedule" &&
                startedAt.getTime() - Date.parse(source.scheduledFor) > scheduleRanLateAfterMs),
            startedAt,
            updatedAt: startedAt,
          })
          .where("id", "=", occurrence.id)
          .where((eb) =>
            eb.exists(
              eb
                .selectFrom("threads")
                .select("threads.id")
                .where("threads.id", "=", trigger.anchorThreadId)
                .where("threads.unconfirmedStopRunId", "is", null),
            ),
          )
          .executeTakeFirst();
        if (!updated || updated.numUpdatedRows !== 1n) {
          throw new TriggerAnchorStopHeld();
        }
      } else if (
        occurrence.status !== "running" ||
        occurrence.runnerId !== input.runnerId ||
        occurrence.runnerBootId !== input.runnerBootId
      ) {
        throw conflict("Trigger occurrence already belongs to another execution");
      }
      return {
        context: await loadDispatchContext(transaction, occurrence.id),
        executionGeneration,
        connectionId: trigger.originConnectionId,
      };
    });
  }
  async recordOccurrenceNotAdmitted(id: TriggerOccurrenceId, generation: number): Promise<void> {
    await commitPersonalMutation(this.#database, async (transaction) => {
      const updated = await transaction
        .updateTable("triggerOccurrences")
        .set({ terminalEvidenceAt: new Date(), contactLostAt: null })
        .where("id", "=", id)
        .where("executionGeneration", "=", generation)
        .where("runnerId", "is not", null)
        .where("connectionId", "is not", null)
        .where("terminalEvidenceAt", "is", null)
        .executeTakeFirst();
      if (updated.numUpdatedRows === 0n) {
        await transaction
          .deleteFrom("triggerOccurrenceAttempts")
          .where("occurrenceId", "=", id)
          .where("executionGeneration", "=", generation)
          .where("terminalEvidenceAt", "is", null)
          .execute();
      }
    });
  }
  async assertActiveExecutionBinding(input: ActiveTriggerExecutionBindingInput): Promise<void> {
    await assertActiveTriggerExecutionBinding(this.#database, input);
  }
  async activeFiringCapabilityScope(input: {
    readonly executionGeneration: number;
    readonly occurrenceId: TriggerOccurrenceId;
    readonly runnerBootId: string;
    readonly runnerId: RunnerId;
  }): Promise<ActiveTriggerExecutionBindingInput | null> {
    const row = await this.#database
      .selectFrom("triggerOccurrences")
      .innerJoin("triggers", "triggers.id", "triggerOccurrences.triggerId")
      .innerJoin("threads", "threads.id", "triggers.anchorThreadId")
      .select(["threads.environmentId", "triggers.anchorThreadId", "triggers.createdBy"])
      .where("triggerOccurrences.id", "=", input.occurrenceId)
      .where("triggerOccurrences.executionGeneration", "=", input.executionGeneration)
      .where("triggerOccurrences.runnerId", "=", input.runnerId)
      .where("triggerOccurrences.runnerBootId", "=", input.runnerBootId)
      .where("triggerOccurrences.status", "=", "running")
      .executeTakeFirst();
    if (!row) return null;
    const scope: ActiveTriggerExecutionBindingInput = {
      environmentId: row.environmentId,
      executionGeneration: input.executionGeneration,
      occurrenceId: input.occurrenceId,
      requestedBy: row.createdBy,
      runnerBootId: input.runnerBootId,
      runnerId: input.runnerId,
      threadId: row.anchorThreadId,
    };
    try {
      await assertActiveTriggerExecutionBinding(this.#database, scope);
    } catch (error) {
      if (
        error instanceof OpensteerError &&
        (error.code === "forbidden" || error.code === "not_found")
      ) {
        return null;
      }
      throw error;
    }
    return scope;
  }
  async activeWatchCapabilityScope(input: {
    readonly activationId: TriggerWatchActivationId;
    readonly executionGeneration: number;
    readonly runnerBootId: string;
    readonly runnerId: RunnerId;
  }): Promise<ActiveWatchBindingInput | null> {
    const row = await this.#database
      .selectFrom("triggerWatchActivations")
      .select(["id", "triggerId", "revisionId", "environmentId", "anchorThreadId", "createdBy"])
      .where("id", "=", input.activationId)
      .where("executionGeneration", "=", String(input.executionGeneration))
      .where("runnerId", "=", input.runnerId)
      .where("runnerBootId", "=", input.runnerBootId)
      .where("desired", "=", "active")
      .executeTakeFirst();
    if (!row) return null;
    const scope: ActiveWatchBindingInput = {
      activationId: row.id,
      anchorThreadId: row.anchorThreadId,
      createdBy: row.createdBy,
      environmentId: row.environmentId,
      executionGeneration: input.executionGeneration,
      revisionId: row.revisionId,
      triggerId: row.triggerId,
    };
    try {
      await assertActiveWatchBinding(this.#database, scope);
    } catch (error) {
      if (
        error instanceof OpensteerError &&
        (error.code === "forbidden" || error.code === "not_found")
      ) {
        return null;
      }
      throw error;
    }
    return scope;
  }
  async acceptExecution(input: {
    readonly commandId: CommandId;
    readonly executionGeneration: number;
    readonly runnerBootId: string;
    readonly runnerId: RunnerId;
  }): Promise<void> {
    await commitPersonalMutation(this.#database, async (transaction) => {
      const occurrence = await transaction
        .selectFrom("triggerOccurrences")
        .select("id")
        .where("commandId", "=", input.commandId)
        .where("executionGeneration", "=", input.executionGeneration)
        .where("runnerBootId", "=", input.runnerBootId)
        .where("runnerId", "=", input.runnerId)
        .where("status", "=", "running")
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!occurrence) return;
      await transaction
        .updateTable("commands")
        .set({ lastError: null, status: "succeeded", updatedAt: new Date() })
        .where("id", "=", input.commandId)
        .where("type", "=", "trigger.execute")
        .where("status", "in", ["dispatched", "unknown"])
        .execute();
    });
  }
  async completeExecution(input: {
    readonly verifiedContainment?: boolean;
    readonly executionGeneration: number;
    readonly output: TriggerExecutionOutput;
    readonly runnerBootId: string;
    readonly runnerId: RunnerId;
  }): Promise<TriggerOccurrence | null> {
    const completed = await commitPersonalMutation(this.#database, async (transaction) => {
      const occurrence = await transaction
        .selectFrom("triggerOccurrences")
        .selectAll()
        .where("id", "=", input.output.occurrenceId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!occurrence) throw notFound("Automation occurrence not found");
      const now = new Date();
      if (
        occurrence.executionGeneration !== input.executionGeneration ||
        occurrence.runnerId !== input.runnerId ||
        occurrence.runnerBootId !== input.runnerBootId
      ) {
        const retired = await transaction
          .updateTable("triggerOccurrenceAttempts")
          .set({
            terminalEvidenceAt: sql`coalesce(terminal_evidence_at, ${now})`,
            contactLostAt: sql`case when terminal_evidence_at is not null then contact_lost_at
              else ${input.verifiedContainment ? null : now}::timestamptz end`,
          })
          .where("occurrenceId", "=", occurrence.id)
          .where("executionGeneration", "=", input.executionGeneration)
          .where("runnerId", "=", input.runnerId)
          .where("runnerBootId", "=", input.runnerBootId)
          .executeTakeFirst();
        if (retired.numUpdatedRows === 1n) return null;
        throw new OpensteerError({
          code: "forbidden",
          message: "Trigger result binding is stale",
        });
      }
      const settledAsUnknown = occurrence.status === "unknown";
      if (occurrence.status !== "running" && !settledAsUnknown && !occurrence.connectionId)
        return occurrenceFromRow(occurrence);
      if (occurrence.terminalEvidenceAt && occurrence.status !== "running" && !settledAsUnknown)
        return occurrenceFromRow(occurrence);
      const trigger = await transaction
        .selectFrom("triggers")
        .selectAll()
        .where("id", "=", occurrence.triggerId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const updated = await transaction
        .updateTable("triggerOccurrences")
        .set({
          completedAt: new Date(input.output.completedAt),
          ...(occurrence.connectionId && (!occurrence.terminalEvidenceAt || settledAsUnknown)
            ? {
                terminalEvidenceAt: now,
                contactLostAt: input.verifiedContainment ? null : now,
              }
            : {}),
          error:
            input.output.status === "unknown"
              ? sql`coalesce(error, '{}'::jsonb) || ${jsonValue(input.output.error ? { message: storableText(input.output.error) } : {})}`
              : firingOutcome(
                  input.output.error
                    ? jsonValue({ message: storableText(input.output.error) })
                    : null,
                ),
          exitCode: input.output.exitCode,
          runnerReportedAt: now,
          status: input.output.status,
          result: input.output.result === null ? null : jsonValue(input.output.result),
          stderr: input.output.stderr,
          stdout: input.output.stdout,
          updatedAt: now,
        })
        .where("id", "=", occurrence.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      let failureNotice:
        | {
            readonly detail: string;
            readonly reason:
              "final-occurrence-failed" | "started-failing" | "started-unknown" | "outcome-unknown";
          }
        | undefined;
      if (input.output.status === "succeeded") {
        const recovered =
          occurrence.revisionId === trigger.currentRevisionId &&
          (trigger.failingSince !== null ||
            trigger.failureNotifiedAt !== null ||
            trigger.overrunNotifiedAt !== null);
        const finished = await oneTimeTriggerFinished(transaction, trigger, occurrence.event, now);
        if (recovered || finished) {
          await transaction
            .updateTable("triggers")
            .set({
              ...(recovered
                ? {
                    failingSince: null,
                    failureNotifiedAt: null,
                    overrunNotifiedAt: null,
                  }
                : {}),
              // A one-shot that archives itself because its one firing completed: bookkeeping, not
              // a decision. `pausedBy: "system"` on an archived automation says exactly that (a
              // person's or an agent's archive clears it), and its lineage's asks stay: a person
              // may approve tomorrow what it asked today.
              ...(finished
                ? {
                    pauseReason: null,
                    pausedBy: "system" as const,
                    status: "archived" as const,
                  }
                : {}),
              updatedAt: now,
            })
            .where("id", "=", trigger.id)
            .execute();
        }
      } else if (
        input.output.status === "failed" &&
        occurrence.revisionId === trigger.currentRevisionId
      ) {
        // T9: Never auto-pause after failures. Keep the automation active, stamp failingSince,
        // and emit a single 'started-failing' notice (or 'final-occurrence-failed' for one-shots).
        const final = await isFinalOccurrence(transaction, occurrence);
        const notifyStartedFailing =
          !final && trigger.status === "active" && trigger.failureNotifiedAt === null;
        await transaction
          .updateTable("triggers")
          .set({
            failingSince: trigger.failingSince ?? now,
            ...(notifyStartedFailing ? { failureNotifiedAt: now } : {}),
            updatedAt: now,
          })
          .where("id", "=", trigger.id)
          .execute();
        if (final || notifyStartedFailing) {
          const stderr = input.output.stderr.trim();
          const base = input.output.error?.trim() ?? "";
          const rawDetail =
            base && stderr && !base.includes(stderr)
              ? `${base}\n${stderr}`
              : base || stderr || "The script failed without an error message.";
          const detail =
            input.output.exitCode !== null &&
            !/\bexit(?:ed)?(?:\s+with)?\s+code\s+\d+/iu.test(rawDetail)
              ? `Exit code ${input.output.exitCode}: ${rawDetail}`
              : rawDetail;
          failureNotice = {
            detail,
            reason: final ? "final-occurrence-failed" : "started-failing",
          };
        }
      } else if (input.output.status === "unknown") {
        // AB2: unknown never runs again, never words as failed, and never clears failingSince.
        // Emit the one-time notice if the automation was previously succeeding (failureNotifiedAt is null).
        const final = await isFinalOccurrence(transaction, occurrence);
        const notifyStartedUnknown =
          !final &&
          occurrence.revisionId === trigger.currentRevisionId &&
          trigger.status === "active" &&
          trigger.failureNotifiedAt === null;
        if (notifyStartedUnknown) {
          await transaction
            .updateTable("triggers")
            .set({
              failureNotifiedAt: now,
              updatedAt: now,
            })
            .where("id", "=", trigger.id)
            .execute();
        }
        if (final || notifyStartedUnknown) {
          const stderr = input.output.stderr.trim();
          const base =
            input.output.error?.trim() ||
            (input.output.exitCode !== null
              ? `Automation script exited with code ${input.output.exitCode}: outcome unknown (an effect may have happened)`
              : "Automation script exit status could not be determined.");
          const detail = base && stderr && !base.includes(stderr) ? `${base}\n${stderr}` : base;
          failureNotice = {
            detail,
            reason: final ? "outcome-unknown" : "started-unknown",
          };
        }
      }
      await transaction
        .updateTable("commands")
        .set({
          lastError:
            input.output.status === "unknown"
              ? jsonValue({
                  code: "outcome_unknown",
                  message:
                    input.output.error?.trim() ||
                    "Automation script exit status could not be determined.",
                })
              : null,
          status: input.output.status === "unknown" ? "unknown" : "succeeded",
          updatedAt: now,
        })
        .where("id", "=", occurrence.commandId)
        .where("status", "in", ["dispatched", "unknown"])
        .execute();
      if (failureNotice) {
        const replaced = settledAsUnknown
          ? await transaction
              .updateTable("automationFailureNotices")
              .set({
                detail: [...(failureNotice.detail.trim() || "No error was reported.")]
                  .slice(0, 2_000)
                  .join(""),
                reason: failureNotice.reason,
              })
              .where("occurrenceId", "=", occurrence.id)
              .where("reason", "=", "outcome-unknown")
              .where("settledAt", "is", null)
              .executeTakeFirst()
          : undefined;
        if (!replaced || replaced.numUpdatedRows === 0n) {
          await recordAutomationFailure(transaction, {
            detail: failureNotice.detail,
            occurrenceId: occurrence.id,
            reason: failureNotice.reason,
            triggerId: trigger.id,
          });
        }
      } else if (settledAsUnknown) {
        await transaction
          .updateTable("automationFailureNotices")
          .set({ lastError: null, settledAt: now })
          .where("occurrenceId", "=", occurrence.id)
          .where("reason", "=", "outcome-unknown")
          .where("settledAt", "is", null)
          .execute();
      }
      // Wake the dispatcher so any FIFO-queued webhook firing waiting behind this one starts now.
      await wakeExecutionCommands(transaction);
      return occurrenceFromRow(updated);
    });
    if (completed) {
      await pruneCompletedOccurrenceOutputs(this.#database, completed.triggerId);
    }
    return completed;
  }

  /**
   * Reconciles a reconnecting Runner's firing inventory (T12, Fault A, Fault B).
   * - Announced active/settled firings whose binding and trigger are still live attach.
   * - Announced firings whose trigger or lineage stopped are revoked so the Runner kills them.
   * - Every running occurrence on this Runner (personal OR connection lineage) NOT announced and
   *   NOT currently being dispatched settles to `outcome = 'unknown'` (never re-run, never left
   *   stuck `running`). A late proven result for the exact `(runnerId, runnerBootId, generation)`
   *   can still settle `unknown` to its real exit code in `completeExecution`.
   */
  async attachRunnerFirings(input: {
    readonly dispatchingOccurrenceIds: readonly TriggerOccurrenceId[];
    readonly firings: readonly {
      readonly environmentId: EnvironmentId;
      readonly executionGeneration: number;
      readonly occurrenceId: TriggerOccurrenceId;
      readonly terminal: boolean;
    }[];
    readonly runnerBootId: string;
    readonly runnerId: RunnerId;
  }): Promise<{
    readonly results: readonly (
      | { readonly occurrenceId: TriggerOccurrenceId; readonly status: "attached" }
      | {
          readonly occurrenceId: TriggerOccurrenceId;
          readonly reason: string;
          readonly status: "revoked";
        }
    )[];
    readonly settledUnknownCount: number;
  }> {
    return commitPersonalMutation(this.#database, async (transaction) => {
      const results: (
        | { readonly occurrenceId: TriggerOccurrenceId; readonly status: "attached" }
        | {
            readonly occurrenceId: TriggerOccurrenceId;
            readonly reason: string;
            readonly status: "revoked";
          }
      )[] = [];
      const heldIds = new Set<TriggerOccurrenceId>();
      const attachedRunningIds: TriggerOccurrenceId[] = [];
      const restoredUnknownIds: TriggerOccurrenceId[] = [];
      const restoredCommandIds: CommandId[] = [];
      const dispatchingIds = new Set<TriggerOccurrenceId>(input.dispatchingOccurrenceIds);

      const announcedIds = [...new Set(input.firings.map((firing) => firing.occurrenceId))];
      // Single-pass ascending-id lock across both announced firings and every running firing
      // bound to this Runner so mixed personal/connection attaches never lock out of key order (Z7).
      const candidateRows = await transaction
        .selectFrom("triggerOccurrences")
        .innerJoin("triggers", "triggers.id", "triggerOccurrences.triggerId")
        .innerJoin("threads", "threads.id", "triggers.anchorThreadId")
        .select([
          "triggerOccurrences.admittedAccessMode",
          "triggerOccurrences.admittedGrantRevision",
          "triggerOccurrences.commandId",
          "triggerOccurrences.connectionId",
          "triggerOccurrences.contactLostAt",
          "triggerOccurrences.environmentId",
          "triggerOccurrences.event",
          "triggerOccurrences.executionGeneration",
          "triggerOccurrences.id",
          "triggerOccurrences.revisionId",
          "triggerOccurrences.runnerBootId",
          "triggerOccurrences.runnerId",
          "triggerOccurrences.status",
          "triggerOccurrences.terminalEvidenceAt",
          "triggerOccurrences.triggerId",
          "triggers.anchorThreadId",
          "triggers.createdBy",
          "triggers.originConnectionId",
          "triggers.status as triggerStatus",
          firingMayRun.as("firingMayRun"),
          firingStopped.as("stopped"),
          agentFiringStopped.as("agentStopped"),
          "triggerOccurrences.runnerReportedAt",
          "threads.doneAt as threadDoneAt",
          "threads.removedAt as threadRemovedAt",
          "threads.status as threadStatus",
        ])
        .where((eb) => {
          const runningOnRunner = eb.and([
            eb("triggerOccurrences.status", "=", "running"),
            eb("triggerOccurrences.runnerId", "=", input.runnerId),
          ]);
          return announcedIds.length > 0
            ? eb.or([eb("triggerOccurrences.id", "in", announcedIds), runningOnRunner])
            : runningOnRunner;
        })
        .orderBy("triggerOccurrences.id", "asc")
        .forNoKeyUpdate("triggerOccurrences")
        .execute();
      const rowsById = new Map(candidateRows.map((row) => [row.id, row]));
      // Enqueue also takes the routine lock. Read again after taking it so an
      // older report cannot restore a manual run beside its replacement.
      const uncertain = candidateRows.filter(
        (row) =>
          row.status === "unknown" && !row.runnerReportedAt && !row.stopped && !row.agentStopped,
      );
      const restoring = new Set<TriggerId>();
      if (uncertain.length) {
        const ids = uncertain.map((row) => row.triggerId);
        await transaction
          .selectFrom("triggers")
          .select("id")
          .where("id", "in", ids)
          .orderBy("id", "asc")
          .forNoKeyUpdate()
          .execute();
        const active = await transaction
          .selectFrom("triggerOccurrences")
          .select("triggerId")
          .where("triggerId", "in", ids)
          .where("status", "in", ["pending", "running"])
          .execute();
        for (const row of active) restoring.add(row.triggerId);
      }

      const sortedFirings = [...input.firings].toSorted((a, b) =>
        a.occurrenceId.localeCompare(b.occurrenceId),
      );
      for (const firing of sortedFirings) {
        heldIds.add(firing.occurrenceId);
        const row = rowsById.get(firing.occurrenceId);
        if (
          !row ||
          row.environmentId !== firing.environmentId ||
          row.runnerId !== input.runnerId ||
          row.runnerBootId !== input.runnerBootId ||
          row.executionGeneration !== firing.executionGeneration
        ) {
          results.push({
            occurrenceId: firing.occurrenceId,
            reason: "The Host does not hold this firing",
            status: "revoked",
          });
          continue;
        }
        if (row.status !== "running" && row.status !== "unknown") {
          results.push({
            occurrenceId: firing.occurrenceId,
            reason: "This firing has already ended",
            status: "revoked",
          });
          continue;
        }
        if (!firing.terminal) {
          if (row.status === "unknown" && (row.runnerReportedAt || restoring.has(row.triggerId))) {
            results.push({
              occurrenceId: row.id,
              reason: "This firing has already ended",
              status: "revoked",
            });
            continue;
          }
          if (!row.firingMayRun) {
            results.push({
              occurrenceId: firing.occurrenceId,
              reason: row.stopped
                ? "The run was stopped"
                : row.triggerStatus === "archived"
                  ? "The automation was archived"
                  : "The automation was paused",
              status: "revoked",
            });
            continue;
          }
          if (row.agentStopped || !(await triggerBindingAuthorityHolds(transaction, row))) {
            results.push({
              occurrenceId: firing.occurrenceId,
              reason: "Automation execution authority is no longer active",
              status: "revoked",
            });
            continue;
          }
        }
        if (!firing.terminal && row.status === "unknown") {
          restoring.add(row.triggerId);
          restoredUnknownIds.push(row.id);
          restoredCommandIds.push(row.commandId);
        } else if (
          row.status === "running" &&
          row.contactLostAt !== null &&
          row.terminalEvidenceAt === null
        ) {
          attachedRunningIds.push(row.id);
        }
        results.push({ occurrenceId: firing.occurrenceId, status: "attached" });
      }

      const unannouncedRows = candidateRows.filter(
        (row) =>
          row.status === "running" &&
          row.runnerId === input.runnerId &&
          !heldIds.has(row.id) &&
          !(dispatchingIds.has(row.id) && row.runnerBootId === input.runnerBootId),
      );

      const now = new Date();
      const allCommandIds = [
        ...new Set([...restoredCommandIds, ...unannouncedRows.map((row) => row.commandId)]),
      ];
      const commandRows =
        allCommandIds.length > 0
          ? await transaction
              .selectFrom("commands")
              .select(["frameSentAt", "id"])
              .where("id", "in", allCommandIds)
              .orderBy("id", "asc")
              .forNoKeyUpdate()
              .execute()
          : [];
      const frameSentByCommandId = new Map(commandRows.map((row) => [row.id, row.frameSentAt]));
      const unsent = unannouncedRows.filter(
        (row) => frameSentByCommandId.get(row.commandId) === null,
      );
      for (const row of unsent) {
        if (row.stopped) await cancelStoppedDispatch(transaction, row.commandId);
      }
      const unsentRows = unsent.filter((row) => !row.stopped);
      const unknownRows = unannouncedRows.filter(
        (row) => frameSentByCommandId.get(row.commandId) !== null,
      );

      if (attachedRunningIds.length > 0) {
        await transaction
          .updateTable("triggerOccurrences")
          .set({ contactLostAt: null, updatedAt: now })
          .where("id", "in", attachedRunningIds)
          .where("status", "=", "running")
          .where("terminalEvidenceAt", "is", null)
          .execute();
      }
      if (restoredUnknownIds.length > 0) {
        await transaction
          .updateTable("triggerOccurrences")
          .set({
            completedAt: null,
            contactLostAt: null,
            error: null,
            terminalEvidenceAt: null,
            status: "running",
            updatedAt: now,
          })
          .where("id", "in", restoredUnknownIds)
          .where("status", "=", "unknown")
          .execute();
      }
      if (unsentRows.length > 0) {
        await transaction
          .updateTable("triggerOccurrences")
          .set({
            admittedAccessMode: null,
            admittedGrantRevision: null,
            error: null,
            contactLostAt: null,
            runnerBootId: null,
            runnerId: null,
            startedAt: null,
            terminalEvidenceAt: null,
            status: "pending",
            updatedAt: now,
          })
          .where(
            "id",
            "in",
            unsentRows.map((row) => row.id),
          )
          .where("status", "=", "running")
          .execute();
      }
      const unknownMessage = "Outcome unknown: the computer reconnected without this firing.";
      const unknownErrorPayload = jsonValue({
        code: "outcome_unknown",
        message: unknownMessage,
      });
      if (unknownRows.length > 0) {
        await transaction
          .updateTable("triggerOccurrences")
          .set({
            completedAt: now,
            contactLostAt: sql`case when connection_id is not null then coalesce(contact_lost_at, ${now}) else contact_lost_at end`,
            error: sql`coalesce(error, '{}'::jsonb) || ${firingOutcome(unknownErrorPayload)}`,
            status: "unknown",
            terminalEvidenceAt: sql`case when connection_id is not null then coalesce(terminal_evidence_at, ${now}) else terminal_evidence_at end`,
            updatedAt: now,
          })
          .where(
            "id",
            "in",
            unknownRows.map((row) => row.id),
          )
          .where("status", "=", "running")
          .execute();
      }

      if (restoredCommandIds.length > 0) {
        await transaction
          .updateTable("commands")
          .set({ lastError: null, status: "succeeded", updatedAt: now })
          .where("id", "in", restoredCommandIds)
          .where("status", "=", "unknown")
          .execute();
      }
      if (unsentRows.length > 0) {
        await transaction
          .updateTable("commands")
          .set({
            dispatcherId: null,
            frameSentAt: null,
            lastError: null,
            status: "pending",
            updatedAt: now,
          })
          .where(
            "id",
            "in",
            unsentRows.map((row) => row.commandId),
          )
          .where("status", "=", "dispatched")
          .execute();
      }
      if (unknownRows.length > 0) {
        await transaction
          .updateTable("commands")
          .set({
            lastError: unknownErrorPayload,
            status: "unknown",
            updatedAt: now,
          })
          .where(
            "id",
            "in",
            unknownRows.map((row) => row.commandId),
          )
          .where("status", "=", "dispatched")
          .execute();
      }

      if (restoredUnknownIds.length > 0) {
        await transaction
          .updateTable("automationFailureNotices")
          .set({ lastError: null, settledAt: now })
          .where("occurrenceId", "in", restoredUnknownIds)
          .where("reason", "=", "outcome-unknown")
          .where("settledAt", "is", null)
          .execute();
      }
      for (const row of unknownRows) {
        if (!(await isFinalOccurrence(transaction, row))) continue;
        await recordAutomationFailure(transaction, {
          detail: unknownMessage,
          occurrenceId: row.id,
          reason: "outcome-unknown",
          triggerId: row.triggerId,
        });
      }
      if (unknownRows.length > 0 || unsentRows.length > 0) {
        await wakeExecutionCommands(transaction);
      }

      return { results, settledUnknownCount: unknownRows.length };
    });
  }

  /** Settles active firings on a revoked Runner to unknown (it can never reconnect). */
  async markActiveUnknownForRevokedRunner(input: {
    readonly runnerBootId?: string;
    readonly runnerId: RunnerId;
  }): Promise<number> {
    return commitPersonalMutation(this.#database, async (transaction) =>
      this.#markActiveUnknownInTransaction(transaction, {
        message: "Outcome unknown: the computer was removed before this firing finished.",
        ...(input.runnerBootId ? { runnerBootId: input.runnerBootId } : {}),
        runnerId: input.runnerId,
      }),
    );
  }

  async #markActiveUnknownInTransaction(
    transaction: Transaction<DatabaseSchema>,
    input: {
      readonly message: string;
      readonly runnerBootId?: string;
      readonly runnerId: RunnerId;
    },
  ): Promise<number> {
    let query = transaction
      .selectFrom("triggerOccurrences")
      .select(["commandId", "connectionId", "event", "id", "revisionId", "triggerId"])
      .where("status", "=", "running")
      .where("runnerId", "=", input.runnerId);
    if (input.runnerBootId) query = query.where("runnerBootId", "=", input.runnerBootId);
    const rows = await query.orderBy("id", "asc").forNoKeyUpdate().execute();
    if (rows.length === 0) return 0;

    const now = new Date();
    const commandIds = rows.map((row) => row.commandId);
    const commandRows = await transaction
      .selectFrom("commands")
      .select(["frameSentAt", "id"])
      .where("id", "in", commandIds)
      .orderBy("id", "asc")
      .forNoKeyUpdate()
      .execute();
    const frameSentByCommandId = new Map(commandRows.map((row) => [row.id, row.frameSentAt]));
    // AA3(b) / Z5: a firing that never left the Home on a removed computer is canceled, never unknown.
    const unsentRows = rows.filter((row) => frameSentByCommandId.get(row.commandId) === null);
    const unknownRows = rows.filter((row) => frameSentByCommandId.get(row.commandId) !== null);

    if (unsentRows.length > 0) {
      const unsentIds = unsentRows.map((row) => row.id);
      const unsentCommandIds = unsentRows.map((row) => row.commandId);
      const cancelError = jsonValue({
        code: "canceled_by_computer_removed",
        message: "Automation occurrence was canceled because its computer was removed.",
      });
      await transaction
        .updateTable("triggerOccurrences")
        .set({
          completedAt: now,
          error: firingOutcome(cancelError),
          status: "canceled",
          terminalEvidenceAt: sql`case when connection_id is not null then coalesce(terminal_evidence_at, ${now}) else terminal_evidence_at end`,
          updatedAt: now,
        })
        .where("id", "in", unsentIds)
        .where("status", "=", "running")
        .execute();
      await transaction
        .updateTable("commands")
        .set({
          lastError: cancelError,
          status: "failed",
          updatedAt: now,
        })
        .where("id", "in", unsentCommandIds)
        .where("status", "in", ["pending", "dispatched"])
        .execute();
      await wakeExecutionCommands(transaction);
    }

    if (unknownRows.length === 0) return 0;

    const unknownIds = unknownRows.map((row) => row.id);
    const unknownCommandIds = unknownRows.map((row) => row.commandId);
    const errorPayload = jsonValue({
      code: "outcome_unknown",
      message: input.message,
    });

    await transaction
      .updateTable("triggerOccurrences")
      .set({
        completedAt: now,
        contactLostAt: sql`case when connection_id is not null then coalesce(contact_lost_at, ${now}) else contact_lost_at end`,
        error: sql`coalesce(error, '{}'::jsonb) || ${firingOutcome(errorPayload)}`,
        status: "unknown",
        terminalEvidenceAt: sql`case when connection_id is not null then coalesce(terminal_evidence_at, ${now}) else terminal_evidence_at end`,
        updatedAt: now,
      })
      .where("id", "in", unknownIds)
      .where("status", "=", "running")
      .execute();

    await transaction
      .updateTable("commands")
      .set({
        lastError: errorPayload,
        status: "unknown",
        updatedAt: now,
      })
      .where("id", "in", unknownCommandIds)
      .where("status", "=", "dispatched")
      .execute();
    await wakeExecutionCommands(transaction);

    for (const row of unknownRows) {
      if (!(await isFinalOccurrence(transaction, row))) continue;
      await recordAutomationFailure(transaction, {
        detail: input.message,
        occurrenceId: row.id,
        reason: "outcome-unknown",
        triggerId: row.triggerId,
      });
    }
    return unknownRows.length;
  }
}

/**
 * T10: Keep full stdout/stderr/result/webhook_body for the most recent 100 completed firings
 * per automation and clear older ones without deleting rows. Runs in its own lock-ordered
 * transaction (`trigger_occurrences` by `id asc`) so it never collides with completion locks.
 */
async function pruneCompletedOccurrenceOutputs(
  database: Kysely<DatabaseSchema>,
  triggerId: TriggerId,
): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    const stale = await transaction
      .selectFrom("triggerOccurrences")
      .select("id")
      .where("triggerId", "=", triggerId)
      .where("status", "in", ["succeeded", "failed", "canceled"])
      .where("outputPrunedAt", "is", null)
      .where(
        "id",
        "not in",
        transaction
          .selectFrom("triggerOccurrences")
          .select("id")
          .where("triggerId", "=", triggerId)
          .where("status", "in", ["succeeded", "failed", "canceled"])
          .orderBy("createdAt", "desc")
          .orderBy("id", "desc")
          .limit(RETAINED_OUTPUT_OCCURRENCES),
      )
      .orderBy("id", "asc")
      .forNoKeyUpdate()
      .skipLocked()
      .execute();
    if (stale.length === 0) return;
    const now = new Date();
    await transaction
      .updateTable("triggerOccurrences")
      .set({
        outputPrunedAt: now,
        result: null,
        stderr: "",
        stdout: "",
        webhookBody: null,
      })
      .where(
        "id",
        "in",
        stale.map(({ id }) => id),
      )
      .execute();
  });
}

/** Whether a failed Occurrence was the only run its one-shot Trigger will make. */
async function isFinalOccurrence(
  transaction: Transaction<DatabaseSchema>,
  occurrence: Pick<TriggerOccurrenceRow, "event" | "triggerId">,
): Promise<boolean> {
  const revision = await transaction
    .selectFrom("triggers")
    .innerJoin("triggerRevisions", "triggerRevisions.id", "triggers.currentRevisionId")
    .select("triggerRevisions.source")
    .where("triggers.id", "=", occurrence.triggerId)
    .executeTakeFirst();
  return (
    revision !== undefined &&
    isFinalScheduledOccurrence({
      event: occurrence.event,
      revisionSource: revision.source,
    }) &&
    reminderTime(revision.source, occurrence.event) !== null
  );
}

// A rename keeps the same time. A move leaves the old result in history,
// but it no longer describes the reminder the person is waiting for.
function reminderTime(source: TriggerSource, event?: TriggerScriptEvent): number | null {
  if (source.kind !== "schedule" || source.schedule.kind !== "at") return null;
  const at = Date.parse(source.schedule.at);
  if (event?.source.kind === "schedule" && Date.parse(event.source.scheduledFor) !== at)
    return null;
  return at;
}

/**
 * Whether a one-time Trigger has nothing left to do, so that a successful run
 * finishes it and a reminder that went off leaves its owner's list. An active
 * one can have no next fire because the reminder is already queued behind
 * a manual run or a firing from before the reminder was moved.
 */
async function oneTimeTriggerFinished(
  transaction: Transaction<DatabaseSchema>,
  trigger: TriggerRow,
  event: TriggerScriptEvent,
  now: Date,
): Promise<boolean> {
  if (trigger.kind !== "schedule" || trigger.status === "archived" || trigger.nextFireAt) {
    return false;
  }
  const revision = await transaction
    .selectFrom("triggerRevisions")
    .select("source")
    .where("id", "=", trigger.currentRevisionId)
    .executeTakeFirstOrThrow();
  if (revision.source.kind === "schedule" && revision.source.schedule.kind === "cron") return false;
  const at = reminderTime(TriggerSourceSchema.parse(revision.source), event);
  return (
    at !== null &&
    (trigger.status === "active" || at <= now.getTime()) &&
    !(await scheduledOccurrenceExists(transaction, trigger.id, ["pending", "running"]))
  );
}
function schedulePayload(raw: unknown): unknown {
  const source = TriggerSourceSchema.parse(raw);
  return source.kind === "schedule" ? (source.schedule.payload ?? null) : null;
}
async function enqueueOccurrence(
  transaction: Transaction<DatabaseSchema>,
  trigger: TriggerRow,
  sourceKey: string,
  input: Pick<TriggerScriptEvent, "payload" | "source">,
  webhookBody: Buffer | null = null,
  ranLate = false,
): Promise<{
  readonly occurrence: TriggerOccurrence;
  readonly wasDuplicate: boolean;
}> {
  const admissionChecks = {
    allowAnchorStopHeld: true,
    requireOpenTask: input.source.kind !== "schedule",
  };
  await requireTriggerLaunchAuthority(transaction, trigger, admissionChecks);
  const revision = await transaction
    .selectFrom("triggerRevisions")
    .select(["id", "source", executableProgram.as("executable"), acceptsManualRun.as("manual")])
    .where("id", "=", trigger.currentRevisionId)
    .executeTakeFirstOrThrow();
  if (!revision.executable) throw conflict(TRIGGER_SCRIPT_UPDATE_REASON);
  if (input.source.kind === "manual" && trigger.status === "paused") {
    if (trigger.pauseReason || !trigger.pausedBy || trigger.pausedBy === "system")
      throw conflict(trigger.pauseReason ?? "Resume this automation before running it.");
    if (!revision.manual) throw conflict("Resume the reminder to run it at its scheduled time.");
  }
  const existing = await transaction
    .selectFrom("triggerOccurrences")
    .leftJoin("commands", "commands.id", "triggerOccurrences.commandId")
    .selectAll("triggerOccurrences")
    .select("commands.frameSentAt")
    .where("triggerOccurrences.triggerId", "=", trigger.id)
    .where("triggerOccurrences.sourceKey", "=", sourceKey)
    .executeTakeFirst();
  if (existing)
    return {
      occurrence: occurrenceFromRow(existing),
      wasDuplicate: true,
    };
  // Every caller holds the Trigger row lock, so this count cannot race another
  // ingress. An offline Runner must not accumulate an unbounded durable queue:
  // over the cap the sender's own retry policy is the overflow buffer.
  const pending = await countPendingOccurrences(transaction, trigger.id);
  if (pending >= MAX_PENDING_TRIGGER_OCCURRENCES) {
    throw new OpensteerError({
      code: "resource_exhausted",
      details: {
        pendingLimit: MAX_PENDING_TRIGGER_OCCURRENCES,
        triggerId: trigger.id,
      },
      message: `Automation already has ${MAX_PENDING_TRIGGER_OCCURRENCES} pending occurrences, its durable limit`,
    });
  }
  const admission = await requireTriggerLaunchAuthority(transaction, trigger, admissionChecks);
  const occurrenceId = createId("triggerOccurrence");
  const commandId = createId("command");
  const now = new Date();
  const payload =
    input.payload !== undefined
      ? input.payload
      : input.source.kind === "manual"
        ? schedulePayload(revision.source)
        : null;
  const event = TriggerScriptEventSchema.parse({
    id: occurrenceId,
    payload,
    receivedAt: now.toISOString(),
    source: input.source,
    trigger: {
      anchorThreadId: trigger.anchorThreadId,
      id: trigger.id,
      revisionId: revision.id,
    },
  });
  const principalId = await principalIdForUser(transaction, trigger.createdBy);
  await transaction
    .insertInto("commands")
    .values({
      actorPrincipalId: principalId,
      authoritySource: jsonValue({
        kind: "trigger",
        triggerId: trigger.id,
      }),
      dispatcherId: null,
      environmentId: admission.environmentId,
      id: commandId,
      idempotencyKey: `trigger-occurrence:${occurrenceId}`,
      lastError: null,
      payload: jsonValue({
        occurrenceId,
        type: "trigger.execute",
      }),
      requestedBy: trigger.createdBy,
      runId: null,
      status: "pending",
      threadId: trigger.anchorThreadId,
      type: "trigger.execute",
    })
    .execute();
  await wakeExecutionCommands(transaction);
  const row = await transaction
    .insertInto("triggerOccurrences")
    .values({
      commandId,
      completedAt: null,
      createdAt: now,
      environmentId: admission.environmentId,
      error: null,
      event: jsonValue(event),
      executionGeneration: 0,
      exitCode: null,
      id: occurrenceId,
      result: null,
      revisionId: revision.id,
      runnerBootId: null,
      runnerId: null,
      sourceKey,
      startedAt: null,
      status: "pending",
      stderr: "",
      stdout: "",
      triggerId: trigger.id,
      updatedAt: now,
      ...(webhookBody ? { webhookBody } : {}),
      ...(ranLate ? { ranLate } : {}),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  return {
    occurrence: occurrenceFromRow({ ...row, frameSentAt: null }),
    wasDuplicate: false,
  };
}
async function cancelPendingCommandOccurrences(
  transaction: Transaction<DatabaseSchema>,
  rows: readonly { readonly commandId: CommandId; readonly id: TriggerOccurrenceId }[],
  cancellation: { readonly code: string; readonly message: string },
  now: Date,
  options: { readonly includeUnsentDispatched: boolean },
): Promise<TriggerOccurrenceId[]> {
  const canceledOccurrenceIds: TriggerOccurrenceId[] = [];
  for (const row of rows) {
    const command = await transaction
      .updateTable("commands")
      .set({
        lastError: jsonValue(cancellation),
        status: "failed",
        updatedAt: now,
      })
      .where("id", "=", row.commandId)
      .where((eb) =>
        options.includeUnsentDispatched
          ? eb.or([
              eb("status", "=", "pending"),
              eb.and([eb("status", "=", "dispatched"), eb("frameSentAt", "is", null)]),
            ])
          : eb("status", "=", "pending"),
      )
      .executeTakeFirst();
    if (command.numUpdatedRows !== 1n) continue;
    await transaction
      .updateTable("triggerOccurrences")
      .set({
        completedAt: now,
        error: jsonValue(cancellation),
        status: "canceled",
        updatedAt: now,
      })
      .where("id", "=", row.id)
      .where("status", "=", "pending")
      .execute();
    canceledOccurrenceIds.push(row.id);
  }
  return canceledOccurrenceIds;
}
async function scheduledOccurrenceExists(
  transaction: Transaction<DatabaseSchema>,
  triggerId: TriggerId,
  statuses: readonly ("pending" | "running")[],
): Promise<boolean> {
  const row = await transaction
    .selectFrom("triggerOccurrences")
    .select("id")
    .where("triggerId", "=", triggerId)
    .where("status", "in", statuses)
    .where(sql<boolean>`event -> 'source' ->> 'kind' = 'schedule'`)
    .executeTakeFirst();
  return row !== undefined;
}
async function countPendingOccurrences(
  transaction: Transaction<DatabaseSchema>,
  triggerId: TriggerId,
): Promise<number> {
  const row = await transaction
    .selectFrom("triggerOccurrences")
    .select(({ fn }) => fn.countAll<string>().as("count"))
    .where("triggerId", "=", triggerId)
    .where("status", "=", "pending")
    .executeTakeFirstOrThrow();
  const parsed = Number(row.count);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new OpensteerError({
      code: "internal",
      message: "Invalid pending Occurrence count",
    });
  }
  return parsed;
}
async function dispatchTrigger(
  database: Kysely<DatabaseSchema>,
  occurrenceId: TriggerOccurrenceId,
) {
  const row = await database
    .selectFrom("triggers")
    .innerJoin("triggerOccurrences", "triggerOccurrences.triggerId", "triggers.id")
    .selectAll("triggers")
    .select(firingMayRun.as("mayRun"))
    .where("triggerOccurrences.id", "=", occurrenceId)
    .executeTakeFirstOrThrow();
  if (!row.mayRun) throw conflict(row.pauseReason ?? "This automation run has stopped.");
  return row;
}

async function loadDispatchContext(
  transaction: Transaction<DatabaseSchema>,
  occurrenceId: TriggerOccurrenceId,
): Promise<TriggerDispatchContext> {
  const occurrence = await transaction
    .selectFrom("triggerOccurrences")
    .selectAll()
    .where("id", "=", occurrenceId)
    .executeTakeFirstOrThrow();
  const trigger = await dispatchTrigger(transaction, occurrence.id);
  await requireTriggerLaunchAuthority(transaction, trigger);
  const [revision, anchorThread] = await Promise.all([
    transaction
      .selectFrom("triggerRevisions")
      .selectAll()
      .where("id", "=", occurrence.revisionId)
      .executeTakeFirstOrThrow(),
    transaction
      .selectFrom("threads")
      .select(["environmentId", "id"])
      .where("id", "=", trigger.anchorThreadId)
      .executeTakeFirstOrThrow(),
  ]);
  return {
    anchorThread,
    encryptedSecrets: trigger.encryptedSecrets ?? null,
    occurrence: occurrenceFromRow(occurrence),
    revision: revisionFromRow(revision),
    script: revision.script ? AutomationScriptSchema.parse(revision.script) : null,
    trigger: triggerFromRow(trigger),
    webhookBody: occurrence.webhookBody ?? null,
    agentHome: (await personalSettings(transaction)).agentHome,
  };
}
async function requireAnchorThread(
  transaction: Transaction<DatabaseSchema>,
  threadId: ThreadId,
  userId: UserId,
): Promise<{
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly originConnectionId: string | null;
}> {
  const anchor = await transaction
    .selectFrom("threads")
    .select(["purpose", "doneAt", "status", "originConnectionId"])
    .where("id", "=", threadId)
    .executeTakeFirst();
  if (!anchor || anchor.purpose !== "task" || anchor.doneAt || anchor.status === "archived")
    throw new OpensteerError({
      code: "bad_request",
      message: "Choose an open task for the automation.",
    });
  const admission = await admitThreadExecution(transaction, threadId, userId);
  if (!admission)
    throw new OpensteerError({
      code: "forbidden",
      message: "Task is unavailable",
    });
  return {
    environmentId: admission.environmentId,
    id: threadId,
    originConnectionId: anchor.originConnectionId,
  };
}
async function lockTriggerForMutation(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly actorThreadId: ThreadId | null;
    /** The external agent connection the actor works for, checked under this mutation's fence. */
    readonly actorConnectionId?: string;
    readonly ownerId: UserId;
    readonly triggerId: TriggerId;
  },
): Promise<TriggerRow> {
  const observed = await transaction
    .selectFrom("triggers")
    .innerJoin("threads", "threads.id", "triggers.anchorThreadId")
    .select("triggers.anchorThreadId")
    .where("triggers.id", "=", input.triggerId)
    .where("triggers.createdBy", "=", input.ownerId)
    .executeTakeFirst();
  if (!observed) throw notFound();
  await transaction
    .selectFrom("threads")
    .select("id")
    .where("id", "=", observed.anchorThreadId)
    .forShare()
    .execute();
  const trigger = await transaction
    .selectFrom("triggers")
    .selectAll()
    .where("id", "=", input.triggerId)
    .where("createdBy", "=", input.ownerId)
    .where("anchorThreadId", "=", observed.anchorThreadId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!trigger) throw notFound();
  return trigger;
}

/** The Deployment fence keeps anchor placement stable while capacity is reserved. */
async function lockWatchAnchorPlacementForTrigger(
  transaction: Transaction<DatabaseSchema>,
  triggerId: TriggerId,
): Promise<void> {
  const observed = await transaction
    .selectFrom("triggers")
    .select(["anchorThreadId"])
    .where("id", "=", triggerId)
    .where("kind", "=", "watch")
    .executeTakeFirst();
  if (!observed) return;
  await lockWatchAnchorPlacement(transaction, observed.anchorThreadId);
}
async function lockWatchAnchorPlacement(
  transaction: Transaction<DatabaseSchema>,
  anchorThreadId: ThreadId,
): Promise<void> {
  const anchor = await transaction
    .selectFrom("threads")
    .select("environmentId")
    .where("id", "=", anchorThreadId)
    .executeTakeFirstOrThrow();
  await transaction
    .selectFrom("executionEnvironments")
    .select("id")
    .where("id", "=", anchor.environmentId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
}
async function createWatchActivation(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly anchorThreadId: ThreadId;
    readonly createdBy: UserId;
    readonly environmentId: EnvironmentId;
    readonly revisionId: TriggerRevisionId;
    readonly triggerId: TriggerId;
  },
): Promise<TriggerWatchActivation> {
  await transaction
    .selectFrom("executionEnvironments")
    .select("id")
    .where("id", "=", input.environmentId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  const now = new Date();
  const row = await transaction
    .insertInto("triggerWatchActivations")
    .values({
      anchorThreadId: input.anchorThreadId,
      consecutiveFailures: 0,
      createdAt: now,
      createdBy: input.createdBy,
      desired: "active",
      environmentId: input.environmentId,
      executionGeneration: 0,
      healthySince: null,
      id: createId("triggerWatchActivation"),
      lastError: null,
      lastExitCode: null,
      leaseExpiresAt: null,
      observed: "starting",
      restartCount: 0,
      revisionId: input.revisionId,
      runnerBootId: null,
      runnerConnectionGeneration: null,
      runnerId: null,
      stderrTail: "",
      stdoutTail: "",
      triggerId: input.triggerId,
      updatedAt: now,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  return watchActivationFromRow(row);
}
async function stopActiveWatchActivation(
  transaction: Transaction<DatabaseSchema>,
  triggerId: TriggerId,
  now: Date,
): Promise<void> {
  await transaction
    .updateTable("triggerWatchActivations")
    .set({
      desired: "stopped",
      leaseExpiresAt: null,
      observed: sql`case when runner_id is null then 'stopped' else observed end`,
      updatedAt: now,
    })
    .where("triggerId", "=", triggerId)
    .where("desired", "=", "active")
    .execute();
}
/**
 * A watch whose program may still be running: it was started on a computer that has neither said
 * that it ended nor been removed. SQL over `trigger_watch_activations`.
 */
export function watchEndUnconfirmed() {
  return sql<boolean>`(trigger_watch_activations.runner_id is not null
    and trigger_watch_activations.terminal_evidence_at is null
    and trigger_watch_activations.observed not in ('stopped', 'expired')
    and exists (select 1 from runners
      where runners.id = trigger_watch_activations.runner_id and runners.revoked_at is null))`;
}

/**
 * A computer that proves nothing of its earlier boots still runs has thereby ended the watches it
 * ran then. A new start there records that for any other watch; one whose task waits to leave the
 * computer is not started there again, so it is recorded here.
 */
async function confirmFollowingWatchesEnded(
  transaction: Transaction<DatabaseSchema>,
  computer: { readonly runnerId: RunnerId; readonly runnerBootId: string },
): Promise<void> {
  const ended = await transaction
    .updateTable("triggerWatchActivations")
    .set({ leaseExpiresAt: null, observed: "stopped", updatedAt: new Date() })
    .where("runnerId", "=", computer.runnerId)
    .where("runnerBootId", "is distinct from", computer.runnerBootId)
    .where(watchEndUnconfirmed())
    .where("anchorThreadId", "in", (eb) =>
      eb.selectFrom("threads").select("threads.id").where("threads.followsMainComputer", "=", true),
    )
    .returning("anchorThreadId")
    .execute();
  await wakePlacementOf(
    transaction,
    ended.map(({ anchorThreadId }) => anchorThreadId),
  );
}

/** Tasks that waited only for this can go on at the new main computer now. */
async function wakePlacementOf(
  transaction: Transaction<DatabaseSchema>,
  threadIds: readonly ThreadId[],
): Promise<void> {
  if (threadIds.length === 0) return;
  const waiting = await transaction
    .selectFrom("threads")
    .select("id")
    .where("id", "in", threadIds)
    .where("followsMainComputer", "=", true)
    .limit(1)
    .executeTakeFirst();
  if (waiting) await wakeTriggerSchedules(transaction);
}

/** The automation's task is on another computer now: its running script ends, and starts there. */
export async function moveWatchActivation(
  transaction: Transaction<DatabaseSchema>,
  triggerId: TriggerId,
  environmentId: EnvironmentId,
  now: Date,
): Promise<void> {
  const active = await transaction
    .selectFrom("triggerWatchActivations")
    .select(["anchorThreadId", "createdBy", "revisionId"])
    .where("triggerId", "=", triggerId)
    .where("desired", "=", "active")
    .executeTakeFirst();
  if (!active) return;
  await stopActiveWatchActivation(transaction, triggerId, now);
  await createWatchActivation(transaction, { ...active, environmentId, triggerId });
}
/** The connection rows are held through commit. Retire the attempts that crossed
 * the handoff before Stop so even an immediate Resume cannot revive them. */
export async function connectionAutomationsChanged(
  tx: Transaction<DatabaseSchema>,
  connectionIds: readonly string[],
  change: "stop" | "resume",
) {
  if (change === "stop") {
    const attempts = await tx
      .selectFrom("triggerOccurrences")
      .innerJoin("triggers", "triggers.id", "triggerOccurrences.triggerId")
      .select("triggerOccurrences.id")
      .where("triggers.originConnectionId", "in", connectionIds)
      .where("triggerOccurrences.status", "in", ["running", "unknown"])
      .orderBy("triggerOccurrences.id")
      .forNoKeyUpdate("triggerOccurrences")
      .execute();
    if (attempts.length) {
      await tx
        .updateTable("triggerOccurrences")
        .set({
          error: sql`${jsonValue({ agentStopped: true, message: "Stopped" })} || coalesce(error,'{}'::jsonb)`,
          updatedAt: new Date(),
        })
        .where(
          "id",
          "in",
          attempts.map((row) => row.id),
        )
        .execute();
      await wakePausedTriggerInterrupts(tx);
    }
    await renewConnectionWatches(tx, connectionIds);
  } else {
    // An intentional pause is not downtime. Skip missed runs, including a plugin's,
    // without moving schedules still held by a separate Stop.
    const now = new Date();
    const due = await tx
      .selectFrom("triggers")
      .innerJoin("triggerRevisions", "triggerRevisions.id", "triggers.currentRevisionId")
      .innerJoin("agentConnections", "agentConnections.id", "triggers.originConnectionId")
      .select(["triggers.id", "triggerRevisions.source"])
      .where((eb) =>
        eb.or([
          eb("agentConnections.id", "in", connectionIds),
          eb("agentConnections.parentConnectionId", "in", connectionIds),
        ]),
      )
      .where("triggers.status", "=", "active")
      .where("triggers.kind", "=", "schedule")
      .where("triggers.nextFireAt", "<=", now)
      .where("agentConnections.stoppedAt", "is", null)
      .where(liveConnection(tx))
      .orderBy("triggers.id")
      .forNoKeyUpdate("triggers")
      .execute();
    for (const row of due) {
      if (await pauseScheduleOverLimit(tx, row)) continue;
      const source = TriggerSourceSchema.parse(row.source);
      if (source.kind !== "schedule") throw new Error("Schedule Trigger revision is invalid");
      await tx
        .updateTable("triggers")
        .set({ nextFireAt: resumedScheduleFireAt(source.schedule, now), updatedAt: now })
        .where("id", "=", row.id)
        .execute();
    }
    await wakeExecutionCommands(tx);
  }
  await wakeTriggerSchedules(tx);
  // A plugin added while the parent was stopped carries no Stop of its own.
  const watches = await tx
    .selectFrom("triggerWatchActivations")
    .innerJoin("triggers", "triggers.id", "triggerWatchActivations.triggerId")
    .innerJoin("agentConnections", "agentConnections.id", "triggers.originConnectionId")
    .innerJoin("agentConnections as starter", (join) =>
      join.on(startedByAgent(sql.ref("starter.id"))),
    )
    .select("triggerWatchActivations.environmentId")
    .distinct()
    .where("starter.id", "in", connectionIds)
    .where("triggerWatchActivations.desired", "=", "active")
    .execute();
  for (const watch of watches) await wakeWatches(tx, watch.environmentId);
}

/**
 * The watches these connections' automations run now end, and new ones stand in for them: what
 * ends the work of a connection ends an activation for good.
 */
export async function renewConnectionWatches(
  transaction: Transaction<DatabaseSchema>,
  connectionIds: readonly string[],
): Promise<void> {
  if (!connectionIds.length) return;
  const running = await transaction
    .selectFrom("triggerWatchActivations")
    .innerJoin("triggers", "triggers.id", "triggerWatchActivations.triggerId")
    .select(["triggers.id", "triggerWatchActivations.environmentId"])
    .where("triggers.originConnectionId", "in", connectionIds)
    .where("triggerWatchActivations.desired", "=", "active")
    .where("triggerWatchActivations.runnerId", "is not", null)
    .orderBy("triggers.id")
    .execute();
  if (!running.length) return;
  await transaction
    .selectFrom("executionEnvironments")
    .select("id")
    .where(
      "id",
      "in",
      running.map(({ environmentId }) => environmentId),
    )
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  await transaction
    .selectFrom("triggers")
    .select("id")
    .where(
      "id",
      "in",
      running.map(({ id }) => id),
    )
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const now = new Date();
  for (const { id, environmentId } of running)
    await moveWatchActivation(transaction, id, environmentId, now);
}
async function automationHandoffWitness(
  transaction: Transaction<DatabaseSchema>,
  trigger: Pick<TriggerRow, "anchorThreadId" | "createdBy" | "originConnectionId">,
) {
  if (!trigger.originConnectionId) return {};
  const connection = await liveDelegatingConnection(
    transaction,
    trigger.createdBy,
    trigger.originConnectionId,
    { computer: { threadId: trigger.anchorThreadId } },
  );
  const thread = await transaction
    .selectFrom("threads")
    .select("accessMode")
    .where("id", "=", trigger.anchorThreadId)
    .executeTakeFirstOrThrow();
  return {
    connectionId: connection.agentConnectionId,
    admittedGrantRevision: connection.grantRevision,
    admittedAccessMode: minThreadAccessMode(thread.accessMode, connection.accessMode),
  };
}
/**
 * A new occurrence, dispatch or program call: its anchor's environment and, for an automation a
 * connection made, that connection still live and still granted Tasks.
 */
/**
 * The automation belongs to a chat (by its own lineage, `triggers.origin_connection_id`, as
 * authority and Disconnect read it) that is paused, as SQL over the unaliased `triggers` row, for
 * the schedule's claim and deadline. Its schedule does not fire until the chat is back.
 */
const anchorStopHeldWaitingReason =
  "Waiting until Opensteer confirms its task stopped on that device.";

function triggerChatHeld(database: Kysely<DatabaseSchema>) {
  // While the company holds every program, so is every schedule.
  if (companyHoldsPrograms(database)) return sql<boolean>`true`;
  return sql<boolean>`exists (
    select 1 from agent_connections
    where agent_connections.id = triggers.origin_connection_id
      and ${connectionWaits(database)})`;
}

/**
 * The automation's anchor task has an unconfirmed Stop (`threads.unconfirmed_stop_run_id`).
 * Excluded from due schedules until proof clears the hold, unless its own connection has ended
 * (in which case Disconnect pauses it rather than leaving it held).
 */
function triggerAnchorStopHeld() {
  return sql<boolean>`exists (
    select 1 from threads
    where threads.id = triggers.anchor_thread_id
      and threads.unconfirmed_stop_run_id is not null)
    and not exists (
      select 1 from agent_connections
      where agent_connections.id = triggers.origin_connection_id
        and ${connectionEnded()})`;
}
/** The refusal of a program for a lineage without personal context. */
function noProgramWithoutPersonalContext(): OpensteerError {
  return new OpensteerError({
    code: "forbidden",
    message: "A chat that anyone in the conversation can message can't have an automation.",
  });
}
/** A claim's answer for a schedule whose chat is waiting: nothing created, nothing moved. */
const held = Symbol("held");

/**
 * The launch refusal for an automation whose chat is waiting. Callers read it as the refusal it
 * always was (`forbidden`, the same words); a schedule's claim reads it as held.
 */
class TriggerChatWaiting extends OpensteerError {
  /** Why the company makes it wait, when it does. */
  readonly company: string | null;
  constructor(company: string | null) {
    super({
      code: "forbidden",
      message: company ?? "Automation execution authority is no longer active",
    });
    this.company = company;
  }
}

/**
 * The launch refusal for an automation whose anchor task has an unconfirmed Stop:
 * its firing stays held (not dropped, not failed) until proof clears the anchor hold.
 */
class TriggerAnchorStopHeld extends OpensteerError {
  constructor() {
    super({
      code: "conflict",
      reason: "previous-stop-unconfirmed",
      message:
        "Stopping could not be confirmed. Automation is held while something from the previous Run may still be running on that device.",
    });
  }
}

/**
 * Whether a launch refusal is the one a waiting chat causes, from the same read that refused it:
 * its work is held, never failed. A lineage without personal context is refused as itself, paused
 * or not.
 */
export function triggerChatIsWaiting(error: unknown): boolean {
  return error instanceof TriggerChatWaiting || connectionIsWaiting(error);
}

/** The company's reason, shown on every automation and told to whoever runs one by hand. */
const companyHoldsPrograms = (database: Kysely<DatabaseSchema>) =>
  programsHeld(companyOf(database).policy);

/** Why the company makes an automation wait that would run without it, whosever it is. */
const companyHolds = (database: Kysely<DatabaseSchema>) =>
  companyHoldsPrograms(database) ?? agentsHeld(database);

/** Whether a launch refusal is caused by an unconfirmed Stop hold on the anchor task. */
export function triggerAnchorStopIsHeld(error: unknown): boolean {
  return error instanceof TriggerAnchorStopHeld;
}

/**
 * Whether an automation may launch now: the one check every firing passes (a schedule's claim,
 * run now, a webhook, a resume or a change that queues an occurrence, its dispatch to a Runner,
 * and a watch's activation). A lineage without personal context (a chat anyone in the
 * conversation can message) never launches one: its program would run as the person, in their
 * Agent home. Its connection's senders never change, so this reads apart from the standing. While
 * the company's limit holds every program (`programsHeld`), each one waits.
 */
async function triggerLaunchStanding(
  database: Kysely<DatabaseSchema> | Transaction<DatabaseSchema>,
  trigger: Pick<TriggerRow, "anchorThreadId" | "createdBy" | "originConnectionId">,
  options?: { readonly lockAnchor?: boolean; readonly requireOpenTask?: boolean },
): Promise<
  | Awaited<ReturnType<typeof lineageExecutionStanding>>
  | { readonly kind: "refused"; readonly reason: string }
> {
  if (!(await lineagePersonalContext(database, trigger.originConnectionId)))
    return { kind: "refused", reason: noProgramWithoutPersonalContext().message };
  if (companyHoldsPrograms(database)) return { kind: "waiting" };
  return lineageExecutionStanding(
    database,
    {
      threadId: trigger.anchorThreadId,
      userId: trigger.createdBy,
      agentConnectionId: trigger.originConnectionId,
    },
    { requireOpenTask: true, ...options },
  );
}
async function requireTriggerLaunchAuthority(
  database: Kysely<DatabaseSchema> | Transaction<DatabaseSchema>,
  trigger: Pick<TriggerRow, "anchorThreadId" | "createdBy" | "originConnectionId">,
  options?: {
    readonly lockAnchor?: boolean;
    readonly allowAnchorStopHeld?: boolean;
    readonly requireOpenTask?: boolean;
  },
) {
  const standing = await triggerLaunchStanding(database, trigger, options);
  if (standing.kind === "waiting") throw new TriggerChatWaiting(companyHolds(database));
  if (standing.kind === "held") {
    if (options?.allowAnchorStopHeld) return { environmentId: standing.environmentId };
    throw new TriggerAnchorStopHeld();
  }
  if (standing.kind === "refused") throw noProgramWithoutPersonalContext();
  if (standing.kind === "lost")
    throw new OpensteerError({
      code: "forbidden",
      message: "Automation execution authority is no longer active",
    });
  return { environmentId: standing.environmentId };
}
async function requireTriggerExecutionAuthority(
  database: Kysely<DatabaseSchema> | Transaction<DatabaseSchema>,
  trigger: Pick<TriggerRow, "anchorThreadId" | "createdBy">,
) {
  const admission = await admitThreadExecution(database, trigger.anchorThreadId, trigger.createdBy);
  if (!admission) {
    throw new OpensteerError({
      code: "forbidden",
      message: "Automation execution authority is no longer active",
    });
  }
  return admission;
}
async function principalIdForUser(transaction: Transaction<DatabaseSchema>, userId: UserId) {
  const principal = await transaction
    .selectFrom("principals")
    .select("id")
    .where("kind", "=", "user")
    .where("userId", "=", userId)
    .executeTakeFirst();
  if (!principal)
    throw new OpensteerError({
      code: "internal",
      message: "User principal is missing",
    });
  return PrincipalIdSchema.parse(principal.id);
}
function validateSource(source: TriggerSource, keepsShortSchedule = false): void {
  if (source.kind !== "schedule") return;
  const { schedule } = source;
  if (!keepsShortSchedule && schedule.kind === "cron") {
    const reason = cronSaveReason(schedule.expression);
    if (reason) throw new OpensteerError({ code: "bad_request", message: reason });
  }
  validateTriggerSchedule(schedule);
}
/** A scheduled run that starts more than this after it was due ran late. */
export const scheduleRanLateAfterMs = 5 * 60 * 1_000;
/** A scheduled run due more than this long ago is skipped, not run. */
export const scheduleSkippedAfterMs = 24 * 60 * 60 * 1_000;

function scheduleLimitReason(source: TriggerSource): string | null {
  return source.kind === "schedule" && source.schedule.kind === "cron"
    ? cronLimitReason(source.schedule.expression)
    : null;
}

function storedSourceForChange(source: TriggerSource): TriggerSource {
  const reason = scheduleLimitReason(source);
  if (reason) throw new OpensteerError({ code: "bad_request", message: reason });
  return TriggerSourceSchema.parse(source);
}

function sourceForDisplay(source: TriggerSource | undefined): TriggerSource {
  if (source?.kind === "schedule" && source.schedule.kind === "cron") {
    const expression = cronExpressionForDisplay(source.schedule.expression);
    return TriggerSourceSchema.parse({ ...source, schedule: { ...source.schedule, expression } });
  }
  return TriggerSourceSchema.parse(source);
}

/** A missed schedule is checked before a restored Home or a stopped agent resumes. */
export async function pauseScheduleOverLimit(
  transaction: Transaction<DatabaseSchema>,
  row: { readonly id: TriggerId; readonly source: TriggerSource },
): Promise<boolean> {
  const pauseReason = scheduleLimitReason(row.source);
  if (!pauseReason) return false;
  const trigger = await transaction
    .selectFrom("triggers")
    .selectAll()
    .where("id", "=", row.id)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  await pauseTriggerInTransaction(transaction, trigger, { pauseReason, pausedBy: "system" });
  return true;
}

export function resumedScheduleFireAt(
  schedule: Extract<
    TriggerSource,
    {
      kind: "schedule";
    }
  >["schedule"],
  now: Date,
): Date | null {
  if (schedule.kind === "at") {
    const at = new Date(schedule.at);
    return at.getTime() > now.getTime() ? at : null;
  }
  return firstTriggerFireAt(schedule, now);
}

/** A source as a list shows it: when it runs, without the payload it carries. */
function withoutSchedulePayload(source: TriggerSource): TriggerSource {
  if (source.kind !== "schedule") return source;
  const { payload: _payload, ...schedule } = source.schedule;
  return {
    kind: "schedule",
    schedule,
  };
}
function stoppedAgent(database: Kysely<DatabaseSchema>) {
  return sql<string | null>`(select ${stoppedBy} from agent_connections
    where agent_connections.id = triggers.origin_connection_id and ${connectionWaits(database)})`;
}

function restReason(label: string | null) {
  return label ? `Rests while ${outsideName(label, 120)} is stopped` : null;
}

function triggerFromRow(
  row: TriggerRow,
  needsProgramUpdate = false,
  anchorStopHeld = false,
  waitingReason: string | null = null,
): Trigger {
  // Version gates execution while the stored status preserves the owner's intent.
  const blocked = needsProgramUpdate && row.status !== "archived";
  return TriggerSchema.parse({
    anchorThreadId: row.anchorThreadId,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    createdByThreadId: row.createdByThreadId,
    currentRevisionId: row.currentRevisionId,
    id: row.id,
    kind: row.kind,
    name: row.name,
    nextFireAt: blocked ? null : (row.nextFireAt?.toISOString() ?? null),
    pauseReason:
      row.pauseReason ??
      (blocked
        ? TRIGGER_SCRIPT_UPDATE_REASON
        : row.status === "paused" && (!row.pausedBy || row.pausedBy === "system")
          ? "Resume this automation before running it."
          : null),
    waitingReason: blocked
      ? null
      : row.status === "active"
        ? (waitingReason ?? (anchorStopHeld ? anchorStopHeldWaitingReason : null))
        : null,
    status: blocked ? "paused" : row.status,
    updatedAt: row.updatedAt.toISOString(),
    webhookRouteKey: row.webhookRouteKey,
  });
}
function revisionFromRow(row: TriggerRevisionRow): TriggerRevision {
  const script = row.script !== null ? AutomationScriptSchema.parse(row.script) : null;
  const legacySource = script === null ? (row.legacySource ?? undefined) : undefined;
  const legacyLanguage = script === null ? (row.legacyLanguage ?? undefined) : undefined;
  const legacyToolContractVersion =
    script === null ? (row.legacyToolContractVersion ?? undefined) : undefined;
  return TriggerRevisionSchema.parse({
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    createdByThreadId: row.createdByThreadId,
    id: row.id,
    ...(legacyLanguage !== undefined ? { legacyLanguage } : {}),
    ...(legacySource !== undefined ? { legacySource } : {}),
    ...(legacyToolContractVersion !== undefined ? { legacyToolContractVersion } : {}),
    ordinal: row.ordinal,
    script,
    source: row.source,
    triggerId: row.triggerId,
  });
}
function occurrenceFromRow(
  row: TriggerOccurrenceRow & { readonly frameSentAt?: Date | null; readonly canStop?: boolean },
): TriggerOccurrence {
  return TriggerOccurrenceSchema.parse({
    ...(row.canStop && (row.status === "running" || row.status === "pending")
      ? { canStop: true }
      : {}),
    commandId: CommandIdSchema.parse(row.commandId),
    completedAt: row.completedAt?.toISOString() ?? null,
    contactLostAt: row.contactLostAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    environmentId: row.environmentId,
    error: row.error,
    event: row.event,
    exitCode: row.exitCode,
    id: row.id,
    outputPrunedAt: row.outputPrunedAt?.toISOString() ?? null,
    ...(row.ranLate ? { ranLate: true } : {}),
    result: row.result,
    revisionId: row.revisionId,
    ...(row.frameSentAt !== undefined ? { sent: row.frameSentAt !== null } : {}),
    startedAt: row.startedAt?.toISOString() ?? null,
    status: row.status,
    stderr: row.stderr,
    stdout: row.stdout,
    triggerId: row.triggerId,
  });
}
function watchActivationFromRow(row: TriggerWatchActivationRow): TriggerWatchActivation {
  const {
    connectionId: _connectionId,
    admittedGrantRevision: _admittedGrantRevision,
    admittedAccessMode: _admittedAccessMode,
    terminalEvidenceAt: _terminalEvidenceAt,
    ...activation
  } = row;
  return TriggerWatchActivationSchema.parse({
    ...activation,
    contactLostAt: row.contactLostAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    executionGeneration: Number(row.executionGeneration),
    healthySince: row.healthySince?.toISOString() ?? null,
    leaseExpiresAt: row.leaseExpiresAt?.toISOString() ?? null,
    runnerConnectionGeneration:
      row.runnerConnectionGeneration === null ? null : Number(row.runnerConnectionGeneration),
    updatedAt: row.updatedAt.toISOString(),
  });
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}
function required(value: string | undefined): string {
  if (!value) throw new TypeError("Webhook identity is required");
  return value;
}
function notFound(message = "Trigger not found"): OpensteerError {
  return new OpensteerError({
    code: "not_found",
    message,
  });
}
function conflict(message: string): OpensteerError {
  return new OpensteerError({
    code: "conflict",
    message,
  });
}
function idempotencyConflict(): OpensteerError {
  return conflict("Idempotency key was already used with different automation input");
}

/** The Trigger and watch activation rows are reserved before Request settlement. */
/**
 * Disconnect pauses an automation whose connection lost authority. Its own authority is already
 * gone, so this needs none: it only stops the automation from running again.
 */
export function pauseLineageTrigger(
  database: Kysely<DatabaseSchema>,
  triggerId: TriggerId,
): Promise<void> {
  return commitPersonalMutation(database, async (transaction) => {
    await lockWatchAnchorPlacementForTrigger(transaction, triggerId);
    const trigger = await transaction
      .selectFrom("triggers")
      .selectAll()
      .where("id", "=", triggerId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (trigger?.status !== "active") return;
    await pauseTriggerInTransaction(transaction, trigger, {
      pauseReason: "Paused because the connected agent that made it was disconnected.",
      pausedBy: "system",
    });
  });
}
export async function pauseTriggerInTransaction(
  transaction: Transaction<DatabaseSchema>,
  trigger: TriggerRow,
  options?: {
    readonly pauseReason?: string | null;
    readonly pausedBy?: AutomationPausedBy | null;
    readonly pausedByConnectionId?: string | null;
    readonly pausedByThreadId?: ThreadId | null;
  },
): Promise<TriggerRow> {
  if (trigger.status !== "active") return trigger;
  const now = new Date();
  const updated = await transaction
    .updateTable("triggers")
    .set({
      status: "paused",
      pauseReason: options?.pauseReason ?? null,
      pausedAt: now,
      pausedBy: options?.pausedBy ?? null,
      pausedByConnectionId: options?.pausedByConnectionId ?? null,
      pausedByThreadId: options?.pausedByThreadId ?? null,
      nextFireAt: trigger.kind === "schedule" ? null : trigger.nextFireAt,
      updatedAt: now,
    })
    .where("id", "=", trigger.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  if (trigger.kind === "watch") await stopActiveWatchActivation(transaction, trigger.id, now);
  await wakePausedTriggerInterrupts(transaction);
  return updated;
}

/**
 * Rechecks the door's admission (`admitCommand` under the connection's `FOR SHARE` lock) inside
 * this mutation's transaction when called by an agent, or locks and verifies a delegating
 * connection for direct store calls without a command identity.
 */
async function admitTriggerActor<
  Input extends {
    readonly actorConnectionId?: string | undefined;
    readonly commandIdentity?: Pick<CommandIdentity, "admit"> | undefined;
  },
>(
  transaction: Transaction<DatabaseSchema>,
  ownerId: UserId,
  input: Input,
  /**
   * The computer the mutation starts work on (its automation's anchor task's): the actor's
   * lineage must still hold it, read in its standing statement. Absent for what only narrows.
   */
  computer?: ComputerTarget,
): Promise<{ readonly input: Input; readonly connection: AgentConnectionAuthority | null }> {
  if (input.commandIdentity?.admit) {
    await input.commandIdentity.admit(transaction);
  }
  if (!input.actorConnectionId) return { input, connection: null };
  await transaction
    .selectFrom("agentConnections")
    .select("id")
    .where("id", "=", input.actorConnectionId)
    .forShare()
    .executeTakeFirst();
  const connection = await liveDelegatingConnection(
    transaction,
    ownerId,
    input.actorConnectionId,
    computer ? { computer } : undefined,
  );
  return { input, connection };
}
