import { workflowStarterRefusedMessage } from "./plugin-execution.js";
export { workflowStarterRefusedMessage } from "./plugin-execution.js";
import { modeWithinCeiling } from "./access-ceiling.js";
import {
  OpensteerError,
  minThreadAccessMode,
  threadAccessModeAtMost,
  type ThreadAccessMode,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import type { Kysely, Transaction } from "kysely";
import { randomUUID } from "node:crypto";
import { commitPersonalMutation } from "./personal-mutation.js";
import {
  admitExecution,
  authorizeTarget,
  pluginsOff,
  type AuthoritySubject,
  type ExecutionAuthority,
} from "./resource-access.js";
import { companyRefusal } from "./plugin-company.js";
import type { DatabaseSchema } from "./schema.js";

type Db = Kysely<DatabaseSchema>;
type Tx = Transaction<DatabaseSchema>;
const target = (pluginId: string) =>
  ({ kind: "plugin", target: { kind: "installed", pluginId } }) as const;

async function lockStarter(tx: Db, ownerId: UserId, connectionId: string | null | undefined) {
  if (!connectionId) return;
  await tx
    .selectFrom("agentConnections")
    .select("id")
    .where("id", "=", connectionId)
    .where("userId", "=", ownerId)
    .forShare()
    .executeTakeFirstOrThrow();
}

/**
 * Records who starts a workflow through the command door, by the start's key, before the engine
 * makes the run. The engine binds this record when it queues the run.
 */
export function recordWorkflowStart(
  database: Db,
  ownerId: UserId,
  subject: AuthoritySubject,
  pluginId: string,
  startKey: string,
) {
  return commitPersonalMutation(
    database,
    async (tx) => {
      const first = await admitExecution(tx, { ownerUserId: ownerId, subject });
      await lockStarter(tx, ownerId, first.agentConnection?.agentConnectionId);
      const execution = first.agentConnection
        ? await admitExecution(tx, { ownerUserId: ownerId, subject })
        : first;
      await tx
        .insertInto("pluginWorkflowAuthority")
        .values({
          id: randomUUID(),
          pluginId,
          startKey,
          runId: null,
          starterConnectionId: execution.agentConnection?.agentConnectionId ?? null,
          admittedGrantRevision: execution.agentConnection?.grantRevision ?? null,
          starterThreadId: execution.threadId,
          // What the starter stood at: its admission, and its task's mode when narrower.
          modeCeiling: execution.taskMode
            ? minThreadAccessMode(execution.mode, execution.taskMode)
            : execution.mode,
          createdAt: new Date(),
        })
        .onConflict((conflict) => conflict.columns(["pluginId", "startKey"]).doNothing())
        .execute();
      return execution.agentConnection?.grant;
    },
    undefined,
    "non-retrying",
  );
}

/** Saves the starter in the same transaction that puts the run in the engine's queue. */
export async function recordWorkflowRun(
  database: Db,
  ownerId: UserId,
  input: {
    readonly pluginId: string;
    readonly runId: string;
    readonly startKey?: string;
    readonly executionId?: string;
    readonly workflowRun?: string;
    readonly personal: boolean;
  },
) {
  const { pluginId, runId, startKey, executionId } = input;
  const preadmitted =
    startKey === undefined
      ? undefined
      : await database
          .selectFrom("pluginWorkflowAuthority")
          .select(["id", "starterConnectionId"])
          .where("pluginId", "=", pluginId)
          .where("startKey", "=", startKey)
          .executeTakeFirst();
  if (preadmitted) {
    await lockStarter(database, ownerId, preadmitted.starterConnectionId);
    await database
      .updateTable("pluginWorkflowAuthority")
      .set({ runId })
      .where("id", "=", preadmitted.id)
      .where("runId", "is", null)
      .returning("id")
      .executeTakeFirstOrThrow();
    return;
  }
  const starter = input.workflowRun
    ? await database
        .selectFrom("pluginWorkflowAuthority")
        .select([
          "starterConnectionId as connectionId",
          "admittedGrantRevision",
          "starterThreadId as threadId",
          "modeCeiling as admittedAccessMode",
        ])
        .where("runId", "=", input.workflowRun)
        .where("pluginId", "=", pluginId)
        .executeTakeFirst()
    : executionId
      ? await database
          .selectFrom("pluginExecutions")
          .select(["connectionId", "admittedGrantRevision", "threadId", "admittedAccessMode"])
          .where("id", "=", executionId)
          .where("ownerUserId", "=", ownerId)
          .where("state", "=", "running")
          .where("terminalEvidenceAt", "is", null)
          .executeTakeFirst()
      : undefined;
  const mode =
    starter?.admittedAccessMode ??
    (input.personal
      ? (await admitExecution(database, { ownerUserId: ownerId, subject: { kind: "person" } })).mode
      : undefined);
  if (!mode)
    throw new OpensteerError({ code: "forbidden", message: workflowStarterRefusedMessage });
  await lockStarter(database, ownerId, starter?.connectionId);
  await database
    .insertInto("pluginWorkflowAuthority")
    .values({
      id: randomUUID(),
      pluginId,
      startKey: null,
      runId,
      starterConnectionId: starter?.connectionId ?? null,
      admittedGrantRevision: starter?.admittedGrantRevision ?? null,
      starterThreadId: starter?.threadId ?? null,
      modeCeiling: mode,
      createdAt: new Date(),
    })
    .execute();
}

/**
 * Admits a step under the starter's recorded grant and mode, as they stand now.
 * The durable record is required before any step can run.
 */
export function admitWorkflowStep(
  database: Db,
  ownerId: UserId,
  pluginId: string,
  runId: string,
): Promise<
  | {
      execution: ExecutionAuthority;
      mode: ThreadAccessMode;
      threadId: ThreadId | null;
    }
  | { execution: null; reason: "plugin-ask" | "starter_changed" }
> {
  const starterChanged = { execution: null, reason: "starter_changed" } as const;
  const admit = async (tx: Tx) => {
    const record = await tx
      .selectFrom("pluginWorkflowAuthority")
      .selectAll()
      .where("runId", "=", runId)
      .where("pluginId", "=", pluginId)
      .executeTakeFirst();
    if (!record) return starterChanged;
    await lockStarter(tx, ownerId, record.starterConnectionId).catch(() => undefined);
    const execution = await admitExecution(tx, {
      ownerUserId: ownerId,
      subject: record.starterConnectionId
        ? { kind: "connection", agentConnectionId: record.starterConnectionId }
        : { kind: "person" },
    }).catch((error: unknown) => {
      if (error instanceof OpensteerError && ["forbidden", "not_found"].includes(error.code))
        return null;
      throw error;
    });
    if (!execution || authorizeTarget(execution, target(pluginId)) !== "read-write")
      return starterChanged;
    if ((await companyRefusal(tx, pluginId)) !== null) return starterChanged;
    // The rule can change after the engine's earlier settings read. Name the rule
    // that actually stopped this step, using the same query that refuses it.
    const off = await pluginsOff(tx, ownerId)
      .select("settings.decision")
      .where("settings.pluginId", "=", pluginId)
      .executeTakeFirst();
    if (off)
      return off.decision === "ask"
        ? ({ execution: null, reason: "plugin-ask" } as const)
        : starterChanged;
    const taskMode = record.starterThreadId
      ? await currentTaskMode(tx, ownerId, record.starterThreadId)
      : null;
    const mode = minThreadAccessMode(
      execution.mode,
      record.modeCeiling,
      ...(taskMode ? [taskMode] : []),
    );
    return threadAccessModeAtMost(record.modeCeiling, mode)
      ? { execution, mode, threadId: record.starterThreadId }
      : starterChanged;
  };
  return database.isTransaction ? admit(database as Tx) : database.transaction().execute(admit);
}

/** A task's access mode as it stands now; null when the task is gone. */
export async function currentTaskMode(
  tx: Db,
  ownerId: UserId,
  threadId: ThreadId,
): Promise<ThreadAccessMode | null> {
  const thread = await tx
    .selectFrom("threads")
    .select("accessMode")
    .where("id", "=", threadId)
    .where("createdBy", "=", ownerId)
    .executeTakeFirst();
  return thread ? modeWithinCeiling(tx, thread.accessMode) : null;
}
