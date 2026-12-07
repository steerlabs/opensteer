import {
  OpensteerError,
  minThreadAccessMode,
  threadAccessModeAtMost,
  type ThreadAccessMode,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { sql, type Kysely, type Transaction } from "kysely";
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

async function lockStarter(tx: Tx, ownerId: UserId, connectionId: string | null | undefined) {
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
 * makes the run. The person's own start needs no record: it runs as their work always has.
 */
export function recordWorkflowStart(
  database: Db,
  ownerId: UserId,
  subject: AuthoritySubject,
  pluginId: string,
  startKey: string,
) {
  if (subject.kind === "person") return Promise.resolve();
  return commitPersonalMutation(
    database,
    async (tx) => {
      const first = await admitExecution(tx, { ownerUserId: ownerId, subject });
      await lockStarter(tx, ownerId, first.agentConnection?.agentConnectionId);
      const execution = first.agentConnection
        ? await admitExecution(tx, { ownerUserId: ownerId, subject })
        : first;
      if (execution.actor === "person") return;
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

/**
 * Records a run plugin code started inside a call, under that call's admitted execution: an
 * agent's call, or a schedule's firing under its enabler. The person's own call records nothing.
 */
export async function recordWorkflowStartFromExecution(
  database: Db,
  ownerId: UserId,
  pluginId: string,
  runId: string,
  executionId: string,
) {
  const execution = await database
    .selectFrom("pluginExecutions")
    .select([
      "ownerUserId",
      "connectionId",
      "admittedGrantRevision",
      "threadId",
      "admittedAccessMode",
    ])
    .where("id", "=", executionId)
    .executeTakeFirst();
  if (!execution || execution.ownerUserId !== ownerId || !execution.admittedAccessMode) return;
  await database
    .insertInto("pluginWorkflowAuthority")
    .values({
      id: randomUUID(),
      pluginId,
      startKey: null,
      runId,
      starterConnectionId: execution.connectionId,
      admittedGrantRevision: execution.connectionId ? execution.admittedGrantRevision : null,
      starterThreadId: execution.threadId,
      modeCeiling: execution.admittedAccessMode,
      createdAt: new Date(),
    })
    .onConflict((conflict) => conflict.column("runId").doNothing())
    .execute();
}

/** Why a step of an agent-started run may not go on: its starter's access changed since the start. */
export const workflowStarterRefusedMessage =
  "Stopped: the access of whoever started this workflow changed since it started, so its next step was refused. Ask the person to start it again.";

/**
 * Admits one step of a workflow run under its starter as they stand now. A run with no record is
 * the person's own and goes on as before. Otherwise the step runs only while the starter's
 * connection is live, its grant still lets it change the plugin, the plugin is On, and the least
 * of the start's mode and the starter task's mode now is still what the start was admitted at; it
 * never asks, since approving the start approved the run.
 */
export function admitWorkflowStep(
  database: Db,
  ownerId: UserId,
  pluginId: string,
  runId: string,
): Promise<"run" | "refused"> {
  const admit = async (tx: Tx): Promise<"run" | "refused"> => {
    // Read the record first, lock the starter's connection, then bind: the lock order puts
    // agent_connections before plugin_workflow_authority.
    let record = await tx
      .selectFrom("pluginWorkflowAuthority")
      .selectAll()
      .where("runId", "=", runId)
      .executeTakeFirst();
    let bind = false;
    if (!record) {
      // A door start is recorded by its key before the engine made the run: bind it now.
      const key = await engineRunKey(tx, runId, pluginId);
      if (key)
        record = await tx
          .selectFrom("pluginWorkflowAuthority")
          .selectAll()
          .where("pluginId", "=", pluginId)
          .where("startKey", "=", key)
          .where("runId", "is", null)
          .executeTakeFirst();
      bind = record !== undefined;
    }
    if (!record) return "run";
    if (record.pluginId !== pluginId) return "refused";
    // A Disconnect deletes the connection and, by cascade, this record: a lock that finds no
    // connection reads as refused below.
    await lockStarter(tx, ownerId, record.starterConnectionId).catch(() => undefined);
    if (bind) {
      const bound = await tx
        .updateTable("pluginWorkflowAuthority")
        .set({ runId })
        .where("id", "=", record.id)
        .where("runId", "is", null)
        .returningAll()
        .executeTakeFirst();
      if (!bound) return "refused";
      record = bound;
    }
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

/** The key the engine stored on a run, when the engine's tables are in this database. */
async function engineRunKey(tx: Tx, runId: string, pluginId: string): Promise<string | null> {
  const present = await sql<{
    present: boolean;
  }>`select to_regclass('plugin_engine.plugin_engine_workflow_runs') is not null as present`.execute(
    tx,
  );
  if (!present.rows[0]?.present) return null;
  const row = await sql<{
    key: string | null;
  }>`select start_key as key from plugin_engine.plugin_engine_workflow_runs where id = ${runId} and app = ${pluginId}`.execute(
    tx,
  );
  return row.rows[0]?.key ?? null;
}
