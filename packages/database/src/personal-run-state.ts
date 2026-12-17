import {
  OpensteerError,
  RunFailureSchema,
  utf8Prefix,
  type CommandId,
  type ExecutionNodeId,
  type GrantId,
  type MessageId,
  type ProviderSessionId,
  type RequestId,
  type RunId,
  type ThreadId,
} from "@opensteer/core";
import { sql } from "kysely";
import type { PersonalMutation, PersonalMutationTransaction } from "./personal-mutation.js";
import { uncertainEarlierRun, type FinishIntent } from "./personal-state-schema.js";

import { recordFinishedRunnerStatement } from "./personal-runner-receipts.js";
import { storableText } from "./storable-json.js";
import { publishTranscriptRun } from "./execution-changes.js";
import { publishRunQueue, publishThreadSummary } from "./thread-status.js";

type Tx = PersonalMutationTransaction;

export async function hasUncertainEarlierExecution(
  tx: Tx,
  input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly runOrdinal: number;
    readonly stateLayout: "thread" | "session";
    readonly hasNativeReference: boolean;
  },
) {
  const prior = tx
    .selectFrom("runs")
    .select("id")
    .where("runOrdinal", "<", input.runOrdinal)
    .$if(input.stateLayout === "thread", (query) => query.where("threadId", "=", input.threadId))
    .$if(input.stateLayout === "session", (query) =>
      query.where("providerSessionId", "=", input.providerSessionId),
    )
    .limit(1);
  if (await prior.where(sql<boolean>`${sql.raw(uncertainEarlierRun)}`).executeTakeFirst())
    return true;
  if (input.hasNativeReference) return false;
  if (await prior.where("startedAt", "is not", null).executeTakeFirst()) return true;
  return (
    input.stateLayout === "thread" &&
    Boolean(
      await tx
        .selectFrom("providerSessions")
        .select("id")
        .where("threadId", "=", input.threadId)
        .where("id", "!=", input.providerSessionId)
        .where("providerSessionReference", "is not", null)
        .limit(1)
        .executeTakeFirst(),
    )
  );
}

export async function refreshExecuteClaimProof(tx: Tx, runId: RunId) {
  await tx
    .updateTable("runs")
    .set({
      executeClaimState: sql<"unclaimed" | "claimed" | "not-created">`(
        select case
          when count(*) = 0 then 'not-created'
          when bool_or(attempts = 0) then 'unclaimed'
          else 'claimed'
        end
        from commands
        where run_id = ${runId} and type = 'run.execute'
      )`,
    })
    .where("id", "=", runId)
    .execute();
}

export async function readFinishChildren(
  tx: Tx,
  runId: RunId,
  steer?: Pick<FinishIntent, "attemptId" | "bindingGeneration">,
  options?: {
    readonly runnerProvenExecute?: boolean;
    /** Keep pending pre-start steers/deferred restarts across transparent broken-session recovery. */
    readonly preservePreStartSteers?: boolean;
  },
) {
  const maxBatch = 128;
  const probeLimit = maxBatch + 1;
  const {
    rows: [row],
  } = await sql<{
    readonly requests: readonly string[];
    readonly steers: readonly string[];
    readonly commands: readonly string[];
    readonly nodes: readonly string[];
    readonly grants: readonly string[];
    readonly tools: readonly string[];
  }>`
    select
      ${
        steer
          ? sql`'{}'::text[]`
          : sql`array(
              select r.id from requests r
              where r.originating_run_id = ${runId}
                and r.status = 'pending'
                and (
                  r.mode = 'live'
                  or (
                    r.kind in ('plugin.approval', 'plugin.input')
                    and not exists (
                      select 1 from plugin_executions pe
                      where pe.request_id = r.id and pe.handoff = true
                    )
                  )
                )
              order by r.id
              limit ${probeLimit}
            )`
      } as requests,
      ${
        steer
          ? sql`'{}'::text[]`
          : options?.preservePreStartSteers === true
            ? sql`array(
                select ti.message_id from thread_inputs ti
                inner join commands c on c.id = ti.steer_command_id
                where ti.run_id = ${runId}
                  and ti.state = 'claimed'
                  and ti.steer_command_id is not null
                  and not (c.status = 'pending' and c.type in ('run.steer', 'run.restart'))
                order by ti.message_id
                limit ${probeLimit}
              )`
            : sql`array(
                select ti.message_id from thread_inputs ti
                where ti.run_id = ${runId}
                  and ti.state = 'claimed'
                  and ti.steer_command_id is not null
                order by ti.message_id
                limit ${probeLimit}
              )`
      } as steers,
      ${
        steer
          ? sql`'{}'::text[]`
          : sql`array(
              select c.id from commands c
              where c.run_id = ${runId}
                and ${
                  options?.runnerProvenExecute
                    ? sql`(c.status in ('pending','dispatched') or (c.type = 'run.execute' and c.status = 'unknown'))`
                    : sql`c.status in ('pending','dispatched')`
                }
                ${
                  options?.preservePreStartSteers === true
                    ? sql`and not (c.status = 'pending' and c.type in ('run.steer', 'run.restart'))`
                    : sql``
                }
              order by c.id
              limit ${probeLimit}
            )`
      } as commands,
      array(
        select n.id from execution_nodes n
        where n.run_id = ${runId}
          and n.status = 'running'
          ${steer !== undefined ? sql`and n.attempt_id = ${steer.attemptId}` : sql``}
        order by n.id
        limit ${probeLimit}
      ) as nodes,
      ${
        steer
          ? sql`'{}'::text[]`
          : sql`array(
              select g.id from grants g
              where g.run_id = ${runId}
                and g.status = 'active'
              order by g.id
              limit ${probeLimit}
            )`
      } as grants,
      array(
        select t.id from tool_calls t
        where t.run_id = ${runId}
          and t.status = 'open'
          ${steer !== undefined ? sql`and t.binding_generation = ${steer.bindingGeneration}` : sql``}
        order by t.id
        limit ${probeLimit}
      ) as tools
  `.execute(tx);
  let remaining = maxBatch;
  let hasMore = false;
  function pick<Id extends string>(all: readonly string[] | undefined): Id[] {
    if (hasMore || !all) return [];
    hasMore = all.length > remaining;
    const ids = all.slice(0, remaining) as Id[];
    remaining -= ids.length;
    return ids;
  }
  const requests = pick<RequestId>(row?.requests);
  const steers = pick<MessageId>(row?.steers);
  const commands = pick<CommandId>(row?.commands);
  const nodes = pick<ExecutionNodeId>(row?.nodes);
  const grants = pick<GrantId>(row?.grants);
  const tools = pick<string>(row?.tools);
  return { requests, commands, steers, nodes, grants, tools, hasMore };
}

export async function beginPersonalRunFinish(
  tx: Tx,
  mutation: PersonalMutation,
  input: { readonly runId: RunId; readonly intent: FinishIntent },
) {
  const run = await tx
    .selectFrom("runs")
    .select(["id", "threadId", "finishIntent", "bindingGeneration", "providerRetry"])
    .where("id", "=", input.runId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  const bound = run.bindingGeneration === input.intent.bindingGeneration;
  if (!bound)
    throw new OpensteerError({
      code: "conflict",
      message: "Run binding changed before finalization",
    });
  if (run.finishIntent) {
    const previous = run.finishIntent.statement;
    const submitted = input.intent.statement;
    if (
      run.finishIntent.outcome !== input.intent.outcome ||
      previous?.runnerId !== submitted?.runnerId ||
      previous?.runnerBootId !== submitted?.runnerBootId ||
      previous?.ordinal !== submitted?.ordinal ||
      previous?.digest !== submitted?.digest
    )
      throw new OpensteerError({
        code: "conflict",
        message: "Run already has a terminal statement",
      });
    return run.finishIntent;
  }
  if (
    input.intent.replyMessageId &&
    (input.intent.outcome !== "completed" ||
      !(await tx
        .selectFrom("messages")
        .select("id")
        .where("id", "=", input.intent.replyMessageId)
        .where("runId", "=", run.id)
        .where("threadId", "=", run.threadId)
        .where("kind", "=", "assistant")
        .where("addressedToUserId", "is", null)
        .executeTakeFirst()))
  )
    throw new OpensteerError({
      code: "conflict",
      message: "The completion reply no longer belongs to this Run",
    });
  const failure =
    input.intent.outcome === "failed" ? RunFailureSchema.parse(input.intent.failure) : null;
  const intent = {
    ...input.intent,
    ...(failure
      ? {
          failure: {
            ...failure,
            code: utf8Prefix(storableText(failure.code), 128),
            message: utf8Prefix(storableText(failure.message), 768),
          },
        }
      : {}),
  };
  await tx
    .updateTable("runs")
    .set({ finishIntent: intent, providerRetry: null, revision: mutation.sequence })
    .where("id", "=", input.runId)
    .execute();
  mutation.ownWorkChanged(run.threadId);
  if (run.providerRetry !== null) {
    await publishTranscriptRun(tx, mutation, input.runId);
    await publishThreadSummary(tx, run.threadId);
  }
  // A finish that spans commits is not a revocation: viewers keep their sockets and see it finish.
  mutation.react({
    type: "runLiveClosed",
    runId: input.runId,
    threadId: run.threadId,
    attemptId: intent.attemptId,
    bindingGeneration: intent.bindingGeneration,
  });
  await publishRunQueue(tx, run.threadId);
  return intent;
}

export async function advancePersonalRunFinish(
  tx: Tx,
  mutation: PersonalMutation,
  runId: RunId,
  actions: {
    readonly settle: (
      children: Awaited<ReturnType<typeof readFinishChildren>>,
      intent: FinishIntent,
    ) => Promise<void>;
    readonly finalize: (intent: FinishIntent) => Promise<void>;
  },
) {
  const run = await tx
    .selectFrom("runs")
    .select(["finishIntent", "threadId"])
    .where("id", "=", runId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!run?.finishIntent) return "settled" as const;
  await tx
    .selectFrom("threads")
    .select("id")
    .where("id", "=", run.threadId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  const steer = run.finishIntent.mode === "steer" ? run.finishIntent : undefined;
  const runnerProvenExecute =
    (run.finishIntent.mode ?? (run.finishIntent.statement ? "runner" : "host")) === "runner";
  const children = await readFinishChildren(tx, runId, steer, { runnerProvenExecute });
  await actions.settle(children, run.finishIntent);
  if (children.hasMore) return "more" as const;
  const remaining = await readFinishChildren(tx, runId, steer, { runnerProvenExecute });
  if (
    remaining.requests.length ||
    remaining.commands.length ||
    remaining.steers.length ||
    remaining.nodes.length ||
    remaining.grants.length ||
    remaining.tools.length
  )
    throw new Error("The finishing Run still has unsettled children");
  await actions.finalize(run.finishIntent);
  await recordFinishedRunnerStatement(tx, mutation, runId, run.finishIntent);
  mutation.react({
    type: "runFinished",
    ...(run.finishIntent.mode === "recovery" || run.finishIntent.mode === "steer"
      ? { attemptOnly: true }
      : {}),
    runId,
    threadId: run.threadId,
    attemptId: run.finishIntent.attemptId,
    bindingGeneration: run.finishIntent.bindingGeneration,
    outcome: run.finishIntent.outcome,
  });
  await tx
    .updateTable("runs")
    .set({ finishIntent: null, revision: mutation.sequence })
    .where("id", "=", runId)
    .execute();
  mutation.ownWorkChanged(run.threadId);
  await publishRunQueue(tx, run.threadId);
  return "settled" as const;
}
