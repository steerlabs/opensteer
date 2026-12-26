import { sql, type Transaction } from "kysely";
import { recoveryNoteCauses, type RunId } from "@opensteer/core";
import { requestResolvedCause } from "./attachment-store.js";
import type { DatabaseSchema } from "./schema.js";
import { publishThreadSummary } from "./thread-status.js";

/** What only lets a task go on with what an earlier Run was doing. The rest is news of its own. */
const goesOnCauses = () => [...recoveryNoteCauses, requestResolvedCause, "passwords-login-saved"];

/**
 * Records that the person waits for a Run: they wrote in it or answered it, or in a chat it goes on
 * with one they waited for, whatever failed in between, or hears what that one handed out came to.
 * Machine fulfilment can set resolvedBy too, so Requests require authenticated settlement
 * provenance. Never reset this fact. The task's row says it at once (`personWaiting`).
 */
export async function recordPersonWaited(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
): Promise<boolean> {
  const waited = await transaction
    .updateTable("runs")
    .set({ personWaited: true })
    .where("id", "=", runId)
    .where("personWaited", "=", false)
    .where(
      sql<boolean>`(exists (select 1 from messages input where
      input.id = runs.seed_input_id and input.author->>'kind' = 'human')
      or exists (select 1 from messages input where input.run_id = runs.id
        and input.kind = 'input' and input.author->>'kind' = 'human')
      or exists (select 1 from requests answered where
        answered.originating_run_id = runs.id and answered.mode = 'live'
        and answered.status in ('fulfilled', 'declined') and answered.resolved_by is not null and answered.settlement_provenance is not null)
      or exists (select 1 from messages input join requests answered
        on answered.id = input.author->>'referenceId'
        where input.id = runs.seed_input_id and input.author->>'kind' = 'platform'
        and input.author->>'cause' = ${requestResolvedCause}
        and answered.originating_thread_id = runs.thread_id
        and answered.originating_run_id = runs.authority_source->>'sourceRunId'
        and answered.mode = 'durable' and answered.status in ('fulfilled', 'declined')
        and answered.resolved_by is not null and answered.settlement_provenance is not null)
      or (exists (select 1 from threads where id = runs.thread_id and chat)
        and exists (select 1 from messages result
          join thread_inputs took on took.message_id = result.id and took.policy <> 'report'
          join delegations handed on handed.result_message_id = result.id
          join runs asked on asked.id = handed.parent_run_id
          where (result.id = runs.seed_input_id or result.run_id = runs.id)
            and result.author->>'cause' = 'assignment-result'
            and handed.parent_thread_id = runs.thread_id and asked.person_waited))
      or (runs.authority_source->>'cause' = any(${goesOnCauses()}::text[])
        and exists (select 1 from threads where id = runs.thread_id and chat)
        and exists (select 1 from runs source where source.id = runs.authority_source->>'sourceRunId'
          and source.thread_id = runs.thread_id
          and (source.person_waited or exists (select 1 from runs asked
            where asked.thread_id = source.thread_id and asked.run_ordinal < source.run_ordinal
              and asked.person_waited and asked.status = 'failed' and asked.maintenance is null
              and not exists (select 1 from runs done where done.thread_id = source.thread_id
                and done.run_ordinal > asked.run_ordinal and done.run_ordinal <= source.run_ordinal
                and done.status = 'completed' and done.maintenance is null))))))`,
    )
    .returning("threadId")
    .executeTakeFirst();
  if (waited) await publishThreadSummary(transaction, waited.threadId);
  return waited !== undefined;
}
