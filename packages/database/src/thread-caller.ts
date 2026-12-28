import {
  OpensteerError,
  agentGrantAllowsTasks,
  minThreadAccessMode,
  nonTerminalRunStatuses,
  threadAccessModeAtMost,
  type ThreadAccessMode,
  type UserId,
  type ThreadId,
  type RunId,
} from "@opensteer/core";
import type { Kysely, Transaction } from "kysely";
import { accessCeiling } from "./access-ceiling.js";
import {
  bindingAgentConnectionId,
  connectionIsWaiting,
  lineageEndedMessage,
  AgentStopped,
  liveAgentConnection,
  tasksWithdrawnMessage,
  type AgentConnectionAuthority,
} from "./resource-access.js";
import {
  assertBridgeChatSender,
  chatWaitingError,
  type BridgeSenderContext,
} from "./bridge-admission.js";
import { lockCommandIdempotency } from "./store-primitives.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import { withPersonalTransaction } from "./personal-transaction.js";
import type { DatabaseSchema } from "./schema.js";
import { assertActiveGrant, admitThreadExecution } from "./execution-authority.js";
import {
  assertActiveTriggerExecutionBinding,
  assertActiveWatchBinding,
  type ActiveTriggerExecutionBindingInput,
  type ActiveWatchBindingInput,
} from "./trigger-store.js";
export type ThreadCallerAuthority = {
  readonly userId: UserId;
  readonly accessMode: ThreadAccessMode;
  /**
   * The door's last admission of the command this write is (rule 2, A3): run in the write's own
   * transaction, where its caller is checked, so a change since the door admitted it refuses.
   */
  readonly admit?: (transaction: Transaction<DatabaseSchema>) => Promise<void>;
} & (
  | {
      readonly kind: "run";
      readonly scope: Parameters<typeof assertActiveGrant>[1];
    }
  | {
      readonly kind: "trigger";
      readonly scope: ActiveTriggerExecutionBindingInput;
    }
  | {
      readonly kind: "watch";
      readonly scope: ActiveWatchBindingInput;
    }
  | {
      readonly kind: "connection";
      readonly connectionId: string;
      readonly approved?: {
        readonly threadId: string | null | undefined;
        readonly accessMode: ThreadAccessMode | undefined;
        readonly idempotencyKey: string;
      };
      /**
       * A chat's message: who wrote it and the bridge's revision it was admitted under. Every
       * task tool it reaches asks again whether this sender may speak, at the moment it acts.
       */
      readonly chat?: BridgeSenderContext;
    }
);
/** The connection a caller works for, read from its immutable binding; null for owner work. */
export async function threadCallerLineageId(
  tx: Kysely<DatabaseSchema>,
  caller: ThreadCallerAuthority,
): Promise<string | null> {
  switch (caller.kind) {
    case "connection":
      return caller.connectionId;
    case "run":
      return bindingAgentConnectionId(tx, `run:${caller.scope.runId}`);
    case "trigger":
      return bindingAgentConnectionId(tx, `trigger:${caller.scope.occurrenceId}`);
    case "watch":
      return bindingAgentConnectionId(tx, `watch:${caller.scope.activationId}`);
  }
}
/** The task a caller works in; undefined for a connected agent, which works in none. */
export function callerThreadId(caller: ThreadCallerAuthority): ThreadId | undefined {
  if (caller.kind === "connection") return undefined;
  return caller.kind === "watch" ? caller.scope.anchorThreadId : caller.scope.threadId;
}
/**
 * Every admission in a connection's lineage holds that connection's row `FOR SHARE` before any
 * Run, so Disconnect (`FOR NO KEY UPDATE`) serializes against all of them.
 */
export async function lockLineageConnection(
  tx: Transaction<DatabaseSchema>,
  connectionId: string | null,
): Promise<void> {
  if (connectionId)
    await tx
      .selectFrom("agentConnections")
      .select("id")
      .where("id", "=", connectionId)
      .forShare()
      .executeTakeFirst();
}
/**
 * Who asked for a command, as its `authority_source` records it: the person's own session when
 * no agent, automation, watch or connection acts for them. A person's `run.interrupt` is their
 * Stop, which is never news to them.
 */
export function callerAuthoritySource(
  caller: ThreadCallerAuthority | undefined,
  userId: UserId,
): Readonly<Record<string, unknown>> {
  switch (caller?.kind) {
    case undefined:
      return { kind: "user-session", userId };
    case "run":
      return {
        kind: "thread-agent",
        runId: caller.scope.runId,
        threadId: caller.scope.threadId,
        userId,
      };
    case "trigger":
      return { kind: "trigger", occurrenceId: caller.scope.occurrenceId, userId };
    case "watch":
      return { kind: "watch", activationId: caller.scope.activationId, userId };
    case "connection":
      return { kind: "connection", connectionId: caller.connectionId, userId };
  }
}
export async function lockThreadCaller(
  tx: Transaction<DatabaseSchema>,
  caller: ThreadCallerAuthority | undefined,
  targetRunIds: readonly RunId[] = [],
  admitted = false,
  /** Also lock this task's active Runs, in the same ordered statement as the caller's. */
  activeRunsOf?: ThreadId,
): Promise<void> {
  if (!caller) return;
  await lockLineageConnection(tx, await threadCallerLineageId(tx, caller));
  const ids = [
    ...new Set([...targetRunIds, ...(caller.kind === "run" ? [caller.scope.runId] : [])]),
  ].sort();
  if (activeRunsOf)
    await tx
      .selectFrom("runs")
      .select("id")
      .where((eb) =>
        eb.or([
          ...(ids.length ? [eb("id", "in", ids)] : []),
          eb.and([eb("threadId", "=", activeRunsOf), eb("status", "in", nonTerminalRunStatuses)]),
        ]),
      )
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
  else if (ids.length)
    await tx
      .selectFrom("runs")
      .select("id")
      .where("id", "in", ids)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
  await assertThreadCaller(tx, caller, {
    admitted,
  });
}
/**
 * Task tools, rechecked under the caller's locks: the execution is live, and the target task is
 * one this caller may touch at the mode the caller now has. Work for a connection may change only
 * its own lineage's tasks, or, with an `everything` grant, the person's own; a `selected` grant
 * also reads only its own.
 */
export async function assertThreadCaller(
  tx: Transaction<DatabaseSchema>,
  caller: ThreadCallerAuthority | undefined,
  target?: {
    readonly activate?: boolean;
    readonly enqueue?: boolean;
    readonly readOnly?: boolean;
    readonly threadId?: ThreadId;
    readonly accessMode?: ThreadAccessMode;
    readonly admitted?: boolean;
  },
): Promise<void> {
  if (!caller) return;
  // A write the door admitted is admitted again here, in the transaction that makes it (A3).
  if (caller.admit && !target?.readOnly) await caller.admit(tx);
  await requirePersonalOwner(tx, caller.userId);
  let sourceId: ThreadId | undefined;
  const lineageId = await threadCallerLineageId(tx, caller);
  let lineage: AgentConnectionAuthority | null = null;
  if (lineageId) {
    try {
      // Work it starts or lets go on in a task runs on that task's computer: its lineage must
      // still hold it, read in the same standing statement. Reading, Stop and cancel do not ask.
      // A connection calling itself is refused while the person has it stopped; the Runs and
      // automations in its lineage are not.
      lineage = await liveAgentConnection(tx, caller.userId, lineageId, {
        acting: caller.kind === "connection",
        ...(target?.activate && target.threadId ? { computer: { threadId: target.threadId } } : {}),
      });
    } catch (error) {
      if (error instanceof OpensteerError && error.code === "not_found") throw error;
      if (error instanceof AgentStopped) throw error;
      // A chat's message that finds its chat paused waits for it; it is not refused. The read
      // that found it not live said so.
      if (caller.kind === "connection" && caller.chat && connectionIsWaiting(error))
        throw chatWaitingError();
      throw forbidden(
        caller.kind === "connection"
          ? "The connected agent credential is invalid or expired."
          : lineageEndedMessage,
      );
    }
    if (!agentGrantAllowsTasks(lineage.grant)) throw forbidden(tasksWithdrawnMessage);
    if (caller.kind === "connection" && caller.chat)
      await assertBridgeChatSender(tx, caller.userId, caller.connectionId, caller.chat);
  }
  let runMode: ThreadAccessMode | null = null;
  if (caller.kind === "run") {
    if (!target?.admitted) await assertActiveGrant(tx, caller.scope);
    else if (!(await admitThreadExecution(tx, caller.scope.threadId, caller.userId)))
      throw forbidden("Run tool authority has ended");
    sourceId = caller.scope.threadId;
    if (lineage)
      runMode =
        (
          await tx
            .selectFrom("runs")
            .select("accessMode")
            .where("id", "=", caller.scope.runId)
            .executeTakeFirst()
        )?.accessMode ?? null;
  } else if (caller.kind === "trigger") {
    await assertActiveTriggerExecutionBinding(tx, caller.scope);
    sourceId = caller.scope.threadId;
  } else if (caller.kind === "watch") {
    await assertActiveWatchBinding(tx, caller.scope);
    sourceId = caller.scope.anchorThreadId;
  }
  const source = sourceId
    ? await tx
        .selectFrom("threads")
        .selectAll()
        .where("id", "=", sourceId)
        .executeTakeFirstOrThrow()
    : null;
  // The person's own work keeps its task's mode; lineaged work takes every mode in its lineage.
  const ceiling = accessCeiling(tx);
  const accessMode = lineage
    ? minThreadAccessMode(lineage.accessMode, source?.accessMode, runMode)
    : minThreadAccessMode(source?.accessMode ?? caller.accessMode, ceiling);
  if (!threadAccessModeAtMost(caller.accessMode, accessMode))
    throw forbidden("Caller access mode was reduced");
  const thread = target?.threadId
    ? await tx
        .selectFrom("threads")
        .selectAll()
        .where("id", "=", target.threadId)
        .executeTakeFirstOrThrow()
    : null;
  if (thread && lineage) {
    const own = thread.originConnectionId === lineage.agentConnectionId;
    const persons = thread.originConnectionId === null && lineage.grant.scope === "everything";
    if (lineage.grant.scope === "selected" ? !own : !target?.readOnly && !own && !persons)
      throw forbidden("Task is unavailable");
  }
  // A task in this caller's lineage runs at most at the connection's mode, whatever its own says.
  const targetMode =
    target?.accessMode !== undefined
      ? minThreadAccessMode(target.accessMode, ceiling)
      : thread && lineage && target?.enqueue
        ? minThreadAccessMode(thread.accessMode, accessMode)
        : thread && lineage && thread.originConnectionId === lineage.agentConnectionId
          ? minThreadAccessMode(thread.accessMode, lineage.accessMode)
          : minThreadAccessMode(thread?.accessMode ?? accessMode, ceiling);
  const approved = caller.kind === "connection" && caller.admit ? caller.approved : undefined;
  const reviewed =
    approved &&
    target?.threadId !== undefined &&
    approved.threadId === target.threadId &&
    (target.accessMode === undefined || approved.accessMode === target.accessMode);
  if (!target?.readOnly && !reviewed && !threadAccessModeAtMost(targetMode, accessMode))
    throw forbidden("Target task has a stronger access mode than this caller");
}
function forbidden(message: string) {
  return new OpensteerError({
    code: "forbidden",
    message,
  });
}
export function withThreadCallerTransaction<
  Result extends {
    readonly thread: {
      readonly id: ThreadId;
    };
  },
>(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly authority?: ThreadCallerAuthority;
    readonly idempotencyKey: string;
  } & (
    | {
        readonly requestedBy: UserId;
      }
    | {
        readonly createdBy: UserId;
      }
  ),
  operation: (tx: Transaction<DatabaseSchema>) => Promise<Result>,
): Promise<Result> {
  return withPersonalTransaction(database, async (tx) => {
    const userId = "requestedBy" in input ? input.requestedBy : input.createdBy;
    await requirePersonalOwner(tx, userId);
    await lockCommandIdempotency(tx, userId, input.idempotencyKey);
    await lockThreadCaller(tx, input.authority);
    const result = await operation(tx);
    await assertThreadCaller(tx, input.authority, {
      threadId: result.thread.id,
    });
    return result;
  });
}
