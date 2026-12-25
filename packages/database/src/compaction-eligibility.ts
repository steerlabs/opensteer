import { isDeepStrictEqual } from "node:util";
import {
  type CompactionReturnHint,
  compactionMinTokens,
  compactionReturnEligibleAt,
  idleCompactionWindow,
  type ProviderContextSnapshot,
  type RunId,
  type RunMaintenance,
  type ThreadId,
} from "@opensteer/core";
import { sql, type Kysely, type Selectable } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { isSidebarTask, sidebarTaskSql } from "./sidebar-task.js";

export async function compactionIsEligible(
  database: Kysely<DatabaseSchema>,
  threadId: ThreadId,
  maintenance: RunMaintenance,
  nowMs: number,
  executingRunId?: RunId,
): Promise<boolean> {
  const thread = await database
    .selectFrom("threads")
    .selectAll()
    .where("id", "=", threadId)
    .executeTakeFirst();
  if (
    !thread ||
    !isSidebarTask(thread) ||
    thread.status === "archived" ||
    thread.doneAt ||
    thread.inputQueuePaused
  )
    return false;
  const policy = await database
    .selectFrom("personalSettings")
    .select("idleCompactionPolicy")
    .executeTakeFirst();
  if (
    policy?.idleCompactionPolicy.mode === "off" ||
    (maintenance.reason === "idle" && policy?.idleCompactionPolicy.mode !== "beforeCacheExpires")
  )
    return false;
  const harness = await database
    .selectFrom("harnessInstances")
    .select(["driverKind", "enabled"])
    .where("id", "=", thread.harnessInstanceId)
    .executeTakeFirst();
  if (!harness?.enabled || harness.driverKind !== "claude") return false;
  const session = await database
    .selectFrom("providerSessions")
    .selectAll()
    .where("id", "=", maintenance.providerSessionId)
    .where("threadId", "=", threadId)
    .executeTakeFirst();
  if (
    !session?.active ||
    !session.providerSessionReference ||
    session.harnessInstanceId !== thread.harnessInstanceId ||
    session.contextSnapshot?.sourceRunId !== maintenance.sourceRunId
  )
    return false;
  const owner = await database.selectFrom("personalSettings").select("ownerId").executeTakeFirst();
  if (owner?.ownerId !== thread.createdBy) return false;
  const environment = await database
    .selectFrom("executionEnvironments")
    .innerJoin("runners", "runners.id", "executionEnvironments.runnerId")
    .select(["runners.capabilities", "runners.revokedAt"])
    .where("executionEnvironments.id", "=", thread.environmentId)
    .executeTakeFirst();
  if (
    !environment ||
    environment.revokedAt ||
    !environment.capabilities.includes("claude-compaction-v1")
  )
    return false;
  const assignments = await database
    .selectFrom("delegations")
    .select("id")
    .where((eb) => eb.or([eb("parentThreadId", "=", threadId), eb("childThreadId", "=", threadId)]))
    .where("status", "=", "open")
    .executeTakeFirst();
  if (assignments) return false;
  const nodes = await database
    .selectFrom("executionNodes")
    .innerJoin("runs", "runs.id", "executionNodes.runId")
    .select("executionNodes.id")
    .where("runs.threadId", "=", threadId)
    .where("executionNodes.status", "=", "running")
    .executeTakeFirst();
  if (nodes) return false;
  const snapshot = session.contextSnapshot;
  if (snapshot.usedTokens < compactionMinTokens) return false;
  if (maintenance.reason === "idle") {
    const window = idleCompactionWindow(snapshot, nowMs);
    if (!window || nowMs < window.startMs) return false;
  } else if (nowMs < compactionReturnEligibleAt(snapshot)) return false;
  const source = await database
    .selectFrom("runs")
    .selectAll()
    .where("id", "=", maintenance.sourceRunId)
    .where("threadId", "=", threadId)
    .executeTakeFirst();
  if (
    !source ||
    source.status !== "completed" ||
    source.harnessInstanceId !== thread.harnessInstanceId ||
    !isDeepStrictEqual(source.modelSelection, thread.modelSelection) ||
    source.maintenance ||
    source.voiceSessionId ||
    source.assignmentId ||
    source.replyTarget ||
    source.providerSessionId !== session.id
  )
    return false;
  const later = await database
    .selectFrom("runs")
    .select("id")
    .where("threadId", "=", threadId)
    .where("runOrdinal", ">", source.runOrdinal)
    .$if(executingRunId !== undefined, (q) => q.where("id", "!=", executingRunId!))
    .executeTakeFirst();
  if (later) return false;
  const busy = await database
    .selectFrom("runs")
    .select("id")
    .where("threadId", "=", threadId)
    .where("status", "in", ["queued", "starting", "running", "waiting"])
    .$if(executingRunId !== undefined, (q) => q.where("id", "!=", executingRunId!))
    .executeTakeFirst();
  if (busy || thread.pendingRequestCount > 0) return false;
  const inputs = await database
    .selectFrom("threadInputs")
    .select("messageId")
    .where("threadId", "=", threadId)
    .where("state", "in", ["pending", "claimed", "unknown"])
    .$if(
      executingRunId !== undefined &&
        maintenance.reason === "before-send" &&
        maintenance.pairedInputId !== undefined,
      (q) => q.where("messageId", "!=", maintenance.pairedInputId!),
    )
    .$if(executingRunId !== undefined, (q) =>
      q.where((eb) => eb.or([eb("runId", "is", null), eb("runId", "!=", executingRunId!)])),
    )
    .executeTakeFirst();
  return !inputs;
}

export async function compactionReturnHint(
  database: Kysely<DatabaseSchema>,
  threadId: ThreadId,
): Promise<CompactionReturnHint | null> {
  return (await compactionReturnHints(database, [threadId])).get(threadId) ?? null;
}

/** A task's return hint; asked further only where its own row does not answer it already. */
export async function threadReturnHint(
  database: Kysely<DatabaseSchema>,
  thread: {
    readonly id: ThreadId;
    readonly status: string;
    readonly providerSessionId: HintedSession["id"] | null;
    readonly contextSnapshot: ProviderContextSnapshot | null;
  },
): Promise<CompactionReturnHint | null> {
  const plain = plainReturnHint(thread, {
    id: thread.providerSessionId,
    contextSnapshot: thread.contextSnapshot,
  });
  return plain === undefined ? compactionReturnHint(database, thread.id) : plain;
}

type HintedSession = Pick<Selectable<DatabaseSchema["providerSessions"]>, "id" | "contextSnapshot">;

function returnHint(
  session: HintedSession & { readonly contextSnapshot: ProviderContextSnapshot },
  eligible: boolean,
): CompactionReturnHint {
  const { id, contextSnapshot: snapshot } = session;
  return {
    eligible,
    eligibleAt: compactionReturnEligibleAt(snapshot),
    sourceRunId: snapshot.sourceRunId,
    sessionRevision: `${id}:${snapshot.bindingGeneration}:${snapshot.ordinal}`,
  };
}

/**
 * The hint of a task that cannot be compacted by what its own row says: it is at work, or its
 * conversation is short. Null has no session to say it of; undefined has to be asked.
 */
export function plainReturnHint(
  thread: { readonly status: string },
  session: { readonly id: HintedSession["id"] | null } & Pick<HintedSession, "contextSnapshot">,
): CompactionReturnHint | null | undefined {
  const { id, contextSnapshot } = session;
  if (id === null || contextSnapshot === null) return null;
  return thread.status === "running" ||
    thread.status === "waiting" ||
    contextSnapshot.usedTokens < compactionMinTokens
    ? returnHint({ id, contextSnapshot }, false)
    : undefined;
}

export async function compactionReturnHints(
  database: Kysely<DatabaseSchema>,
  threadIds: readonly ThreadId[],
): Promise<ReadonlyMap<ThreadId, CompactionReturnHint>> {
  if (threadIds.length === 0) return new Map();
  const rows = await database
    .selectFrom("providerSessions as session")
    .innerJoin("threads as thread", "thread.id", "session.threadId")
    .leftJoin("harnessInstances as harness", "harness.id", "thread.harnessInstanceId")
    .leftJoin("executionEnvironments as environment", "environment.id", "thread.environmentId")
    .leftJoin("runners as runner", "runner.id", "environment.runnerId")
    .leftJoin("runs as source", (join) =>
      join.on("source.id", "=", sql<RunId>`session.context_snapshot->>'sourceRunId'`),
    )
    .select(["thread.id as threadId", "session.id", "session.contextSnapshot"])
    .select(
      sql<boolean>`coalesce(
      ${sidebarTaskSql("thread")} and thread.team_id is null and thread.status <> 'archived'
      and thread.done_at is null and not thread.input_queue_paused
      and exists (select 1 from personal_settings p where p.owner_id = thread.created_by
        and p.idle_compaction_policy->>'mode' <> 'off')
      and harness.enabled and harness.driver_kind = 'claude'
      and length(session.provider_session_reference) > 0
      and session.harness_instance_id = thread.harness_instance_id
      and runner.revoked_at is null and runner.capabilities @> '["claude-compaction-v1"]'::jsonb
      and not exists (select 1 from delegations d where
        (d.parent_thread_id = thread.id or d.child_thread_id = thread.id) and d.status = 'open' limit 1)
      and not exists (select 1 from execution_nodes n join runs r on r.id = n.run_id
        where r.thread_id = thread.id and n.status = 'running' limit 1)
      and (session.context_snapshot->>'usedTokens')::bigint >= ${sql.lit(compactionMinTokens)}
      and source.thread_id = thread.id and source.status = 'completed'
      and source.harness_instance_id = thread.harness_instance_id
      and source.model_selection = thread.model_selection
      and source.maintenance is null and source.voice_session_id is null
      and source.assignment_id is null and source.reply_target is null
      and source.provider_session_id = session.id
      and not exists (select 1 from runs r where r.thread_id = thread.id
        and (r.run_ordinal > source.run_ordinal or r.status in ('queued','starting','running','waiting')) limit 1)
      and thread.pending_request_count = 0
      and not exists (select 1 from thread_inputs i where i.thread_id = thread.id
        and i.state in ('pending','claimed','unknown') limit 1),
      false)`.as("eligible"),
    )
    .where("thread.id", "in", threadIds)
    .where("session.active", "=", true)
    .where("session.contextSnapshot", "is not", null)
    .execute();
  return new Map(
    rows.flatMap((row) => {
      const { threadId, id, contextSnapshot } = row;
      return contextSnapshot
        ? [[threadId, returnHint({ id, contextSnapshot }, row.eligible)] as const]
        : [];
    }),
  );
}
