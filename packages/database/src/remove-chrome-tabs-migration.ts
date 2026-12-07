import { sql, type Kysely, type Transaction } from "kysely";
import type { RequestId } from "@opensteer/core";
import { repairPersonalStateInMigration } from "./personal-mutation.js";
import { cancelPending } from "./request-cancellation.js";
import { refreshRequestState } from "./request-persistence.js";
import type { DatabaseSchema } from "./schema.js";

export const removeChromeTabsMigrationName = "0153_remove_chrome_tabs_contract";

/** Well under PostgreSQL's 65,535 bind parameters per statement. */
const cancellationBatch = 1000;

export async function applyRemoveChromeTabs(database: Kysely<DatabaseSchema>) {
  const transaction = database as Transaction<DatabaseSchema>;
  await repairPersonalStateInMigration(transaction, async (projectionsReady) => {
    // Work the old extension may already have received becomes uncertain. Preserve the person’s
    // acknowledgement and any newer uncertainty. The normal worker settles Disconnect after checking
    // all surviving attempts, so retiring the extension cannot confirm unrelated work.
    await sql`
    with lost as (
      select c.id as connection_id, attempt.id, attempt.witness->>'threadId' as task_id,
        null::integer as generation, null::text as tool, null::text as target,
        null::text as device, null::text as ending,
        coalesce((attempt.witness->>'contactLostAt')::timestamptz, now()) as lost_at
      from agent_connections c
      cross join lateral jsonb_each(c.shared_chrome_attempts) attempt(id, witness)
      where attempt.witness->>'terminalEvidenceAt' is null
        or attempt.witness->>'contactLostAt' is not null
      union all
      select o.connection_id, o.id, s.thread_id, o.grant_revision, o.tool, o.target->>'name',
        o.target#>>'{device,name}', coalesce(o.ending, 'contact-lost'),
        coalesce(o.contact_lost_at, now())
      from agent_operations o join agent_sessions s on s.id = o.session_id
      where o.target#>>'{grant,kind}' = 'chrome-tabs'
        and (o.contact_lost_at is not null or (o.handed_off_at is not null and o.outcome is null))
    ), latest as (
      select distinct on (connection_id) *
      from lost order by connection_id, lost_at desc, tool nulls last, id
    )
    update agent_connections c
    set last_action_uncertain_at = latest.lost_at,
        last_action_uncertain = jsonb_build_object(
          'attemptId', latest.id, 'generation', latest.generation, 'taskId', latest.task_id,
          'reason', case when latest.ending is null or latest.ending = 'contact-lost'
            then 'Contact was lost before this action confirmed it had ended.' end
        ) || case when latest.tool is not null then jsonb_build_object(
          'tool', latest.tool, 'target', latest.target, 'device', latest.device, 'ending', latest.ending
        ) else '{}'::jsonb end
    from latest
    where c.id = latest.connection_id
      and latest.lost_at > greatest(
        coalesce(c.acknowledged_uncertainty_at, '-infinity'),
        coalesce(c.last_action_uncertain_at, '-infinity')
      );

    update agent_connections
    set cleanup_claim_token = null, cleanup_claim_expires_at = null
    where cleanup_requested_at is not null and cleanup_completed_at is null and shared_chrome_attempts <> '{}';

    -- Keep the scope and Tasks switch, even when the selected grant now names nothing.
    create function pg_temp.strip_chrome_tabs(document jsonb, path text[])
    returns jsonb language sql immutable as $function$
      select case when (document #> path) @> '[{"kind":"chrome-tabs"}]'::jsonb then
        jsonb_set(document, path, coalesce((
          select jsonb_agg(resource order by position)
          from jsonb_array_elements(document #> path) with ordinality item(resource, position)
          where resource->>'kind' <> 'chrome-tabs'
        ), '[]'))
      else document end
    $function$;

    update agent_connections
    set "grant" = pg_temp.strip_chrome_tabs("grant", '{resources}')
    where "grant"->'resources' @> '[{"kind":"chrome-tabs"}]';

    -- The command ledger retains idempotency keys and receipts. Grants can be present in
    -- the submitted decision, the domain result, or the public connection returned on replay.
    update commands
    set payload = pg_temp.strip_chrome_tabs(
      pg_temp.strip_chrome_tabs(
        pg_temp.strip_chrome_tabs(
          pg_temp.strip_chrome_tabs(
            pg_temp.strip_chrome_tabs(payload, '{request,grant,resources}'),
            '{request,decision,grant,resources}'),
          '{result,grant,resources}'),
        '{result,connection,grant,resources}'),
      '{output,connection,grant,resources}')
    where type in ('connection.authorize', 'connection.token.create', 'connection.update', 'channel.chat.create')
      and payload @? '$.**.resources[*] ? (@.kind == "chrome-tabs")';

    update command_attempts
    set outcome = pg_temp.strip_chrome_tabs(outcome, '{result,connection,grant,resources}')
    where type in ('connection.authorize', 'connection.token.create', 'connection.update', 'channel.chat.create')
      and outcome#>'{result,connection,grant,resources}' @> '[{"kind":"chrome-tabs"}]';
  `.execute(database);

    // Retain the task and its question in history, with a cancelled pending question and without
    // the obsolete structured target. A removed operation has no valid target in the current schema.
    const requests = await sql<{ id: RequestId }>`
    update requests q
    set agent_operation = case
          when q.agent_operation#>>'{target,grant,kind}' = 'chrome-tabs' then null
          else q.agent_operation end,
        command = pg_temp.strip_chrome_tabs(
          pg_temp.strip_chrome_tabs(
            pg_temp.strip_chrome_tabs(
              pg_temp.strip_chrome_tabs(
                pg_temp.strip_chrome_tabs(q.command, '{command,grant,resources}'),
                '{command,decision,grant,resources}'),
              '{approved,command,grant,resources}'),
            '{approved,command,decision,grant,resources}'),
          '{outcome,result,connection,grant,resources}')
    where q.agent_operation#>>'{target,grant,kind}' = 'chrome-tabs'
      or exists (select 1 from agent_operations o
        where o.request_id = q.id and o.target#>>'{grant,kind}' = 'chrome-tabs')
      or (q.command->>'type' in ('connection.authorize', 'connection.token.create', 'connection.update', 'channel.chat.create')
        and q.command @? '$.**.resources[*] ? (@.kind == "chrome-tabs")')
    returning q.id
  `.execute(database);
    if (requests.rows.length) {
      // The migrator runs in a transaction. Cancel through the Request store so transcript and
      // Needs you projections, and any pending response command, settle with the underlying row.
      // A person's own Run that was waiting on one of these is told its question ended, as for
      // any deleted resource; a connected agent's lineage is told nothing, as the store decides.
      const ids = requests.rows.map(({ id }) => id).sort();
      const resolvedAt = new Date();
      const cancelled = new Set<RequestId>();
      // Bounded batches: every id is a bind parameter of the pending-Request lookup.
      for (let start = 0; start < ids.length; start += cancellationBatch)
        for (const id of await cancelPending(transaction, {
          requestIds: ids.slice(start, start + cancellationBatch),
          reason: "resource-deleted",
          resolvedAt,
        }))
          cancelled.add(id);
      if (projectionsReady)
        for (const id of ids) if (!cancelled.has(id)) await refreshRequestState(transaction, id);
    }

    await sql`
    delete from agent_operations where target#>>'{grant,kind}' = 'chrome-tabs';

    delete from browser_source_pairings p
    where exists (
      select 1 from browser_sources s where s.live_tabs_only and s.owner_id = p.owner_id
        and (s.id = p.replace_source_id or s.pairing_id = p.pairing_id)
    ) and not exists (
      select 1 from browser_sources s where not s.live_tabs_only and s.owner_id = p.owner_id
        and s.pairing_id = p.pairing_id
    );
    update browser_site_grants g set preferred_source_id = null
    from browser_sources s where s.live_tabs_only and s.id = g.preferred_source_id;
    delete from browser_sign_ins r using browser_sources s
      where s.live_tabs_only and s.id = r.source_id;
    delete from browser_sources where live_tabs_only;
    alter table browser_sources drop column live_tabs_only;

    -- A Chrome connection belongs to the device it was connected on, so that device's removal
    -- ends it and its switch governs it. One made before that belongs to none: it ends (its site
    -- grants, preference and sign-ins stay), and Chrome connects again through its Mac's app. An
    -- unused pairing with no device is dropped. From here on nothing is connected without one.
    update browser_sources set revoked_at = now(), generation = generation + 1, updated_at = now()
      where revoked_at is null and device_id is null;
    delete from browser_source_pairings where consumed_at is null and device_id is null;
    alter table browser_sources add constraint browser_sources_live_on_device
      check (revoked_at is not null or device_id is not null);
    alter table browser_source_pairings add constraint browser_source_pairings_open_on_device
      check (consumed_at is not null or device_id is not null);
    alter table agent_connections drop column shared_chrome_attempts;
    drop function pg_temp.strip_chrome_tabs(jsonb, text[]);
  `.execute(database);
  });
}
