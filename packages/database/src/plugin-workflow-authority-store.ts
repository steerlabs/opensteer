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
  pluginOn,
  type AuthoritySubject,
} from "./resource-access.js";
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
  const execution = executionId
    ? await database
        .selectFrom("pluginExecutions")
        .select(["connectionId", "admittedGrantRevision", "threadId", "admittedAccessMode"])
        .where("id", "=", executionId)
        .where("ownerUserId", "=", ownerId)
        .where("state", "=", "running")
        .where("terminalEvidenceAt", "is", null)
        .executeTakeFirst()
    : undefined;
  if (!execution?.admittedAccessMode && !input.personal)
    throw new OpensteerError({ code: "forbidden", message: workflowStarterRefusedMessage });
  await lockStarter(database, ownerId, execution?.connectionId);
  await database
    .insertInto("pluginWorkflowAuthority")
    .values({
      id: randomUUID(),
      pluginId,
      startKey: null,
      runId,
      starterConnectionId: execution?.connectionId ?? null,
      admittedGrantRevision: execution?.admittedGrantRevision ?? null,
      starterThreadId: execution?.threadId ?? null,
      modeCeiling: execution?.admittedAccessMode ?? "full-access",
      createdAt: new Date(),
    })
    .execute();
}

/** Why a step of an agent-started run may not go on: its starter's access changed since the start. */
export const workflowStarterRefusedMessage =
  "Stopped: the access of whoever started this workflow changed since it started, so its next step was refused. Ask the person to start it again.";

/**
 * Admits a step under the starter's recorded grant and mode, as they stand now.
 * The durable record is required before any step can run.
 */
export function admitWorkflowStep(
  database: Db,
  ownerId: UserId,
  pluginId: string,
  runId: string,
): Promise<"run" | "refused"> {
  const admit = async (tx: Tx): Promise<"run" | "refused"> => {
    const record = await tx
      .selectFrom("pluginWorkflowAuthority")
      .selectAll()
      .where("runId", "=", runId)
      .where("pluginId", "=", pluginId)
      .executeTakeFirst();
    if (!record) return "refused";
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
      return "refused";
    if (!(await pluginOn(tx, ownerId, pluginId))) return "refused";
    const taskMode = record.starterThreadId
      ? await currentTaskMode(tx, ownerId, record.starterThreadId)
      : null;
    const mode = minThreadAccessMode(
      execution.mode,
      record.modeCeiling,
      ...(taskMode ? [taskMode] : []),
    );
    return threadAccessModeAtMost(record.modeCeiling, mode) ? "run" : "refused";
  };
  return database.isTransaction ? admit(database as Tx) : database.transaction().execute(admit);
}

/** A task's access mode as it stands now; null when the task is gone. */
export async function currentTaskMode(
  tx: Tx,
  ownerId: UserId,
  threadId: ThreadId,
): Promise<ThreadAccessMode | null> {
  const thread = await tx
    .selectFrom("threads")
    .select("accessMode")
    .where("id", "=", threadId)
    .where("createdBy", "=", ownerId)
    .executeTakeFirst();
  return thread?.accessMode ?? null;
}
