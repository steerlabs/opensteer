import type { RequestId } from "@opensteer/core";
import { sql, type Transaction } from "kysely";
import { refreshRequestState } from "./request-persistence.js";
import type { DatabaseSchema } from "./schema.js";

/**
 * Cancels the pending Requests whose resource a migration took away (`resource-deleted`), as
 * `cancelPending` did when 0153_remove_chrome_tabs_contract and
 * 0156_remove_personal_pairing_codes_contract were released, frozen here for them: the store's
 * rule for continuations reads a later schema, and the store no longer reads a connected agent's
 * session ask.
 *
 * A durable Request of a Run, an automation, a watch or the Home queues its continuation, so what
 * waited on it is told its question ended; a session's ask tells its session nothing. An answer
 * still on its way fails. When the Home's projections are ready (`projected`), each Request ended
 * is projected as the Home projects any ended Request, but a session's ask:
 * 0201_agent_entity_contract takes its task away with all the Home projected from it, and reads
 * Needs you again. Returns the Requests it ended.
 */
export async function cancelReleasedRequests(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly requestIds: readonly RequestId[];
    readonly resolvedAt: Date;
    readonly projected: boolean;
  },
): Promise<readonly RequestId[]> {
  const ids = [...input.requestIds];
  if (!ids.length) return [];
  const { resolvedAt } = input;
  await sql`
    insert into request_continuations
      (request_id, status, reason, attempted_at, created_at, updated_at)
    select id, 'waiting', null, null, ${resolvedAt}, ${resolvedAt} from requests
    where id = any(${ids}::text[]) and status = 'pending' and mode = 'durable'
      and originating_agent_session_id is null
    order by id
    on conflict (request_id) do nothing
  `.execute(transaction);
  if (input.projected)
    await sql`
      select id from threads
      where id in (select originating_thread_id from requests
        where id = any(${ids}::text[]) and status = 'pending')
      order by id for no key update
    `.execute(transaction);
  const ended = await sql<{ id: RequestId; session: boolean }>`
    with pending as (
      -- Locked and read before the update clears response_command_id (PostgreSQL 17 has no
      -- "returning old.").
      select id, response_command_id from requests
      where id = any(${ids}::text[]) and status = 'pending'
      for no key update
    ), ended as (
      update requests r set status = 'cancelled', cancellation_reason = 'resource-deleted',
        resolved_at = ${resolvedAt}, resolved_by = null, response_command_id = null
      from pending p where r.id = p.id
      returning r.id, r.originating_agent_session_id is not null as session
    ), failed as (
      update commands set status = 'failed', updated_at = ${resolvedAt},
        last_error = '{"message":"The Request was cancelled before its response completed"}'
      where id in (select response_command_id from pending) and type = 'request.respond'
        and status in ('pending', 'dispatched', 'unknown')
    )
    select id, session from ended
  `.execute(transaction);
  // In the order the store refreshed them then: a task's receipts take their places in it.
  const rows = ended.rows.sort((left, right) => (left.id < right.id ? -1 : 1));
  if (input.projected)
    for (const { id, session } of rows) if (!session) await refreshRequestState(transaction, id);
  return rows.map(({ id }) => id);
}
