import { sql, type Kysely } from "kysely";
import type { EnvironmentId } from "@opensteer/core";
import type { DatabaseSchema } from "@opensteer/database";
import { engineDemand, pluginRenewalsUnderWay } from "../plugins/engine-storage.js";

// If the flag disappears with the process, finish its last hold before retiring the loop.
export async function homeRecovery(db: Kysely<DatabaseSchema>, mark?: boolean) {
  if (mark !== undefined) {
    await sql`update main_computer set recover_home=${mark} where recover_home<>${mark}`.execute(
      db,
    );
    return mark;
  }
  return (
    (await sql<{ recover: boolean }>`select recover_home as recover from main_computer`.execute(db))
      .rows[0]?.recover === true
  );
}

export async function homeDeadline(
  db: Kysely<DatabaseSchema>,
  url: string,
  reasons: string[] = [],
  forRelease = false,
  connected: (environmentId: EnvironmentId) => boolean = () => true,
): Promise<number | null | false> {
  const row = (
    await sql<{ reasons: string[]; due: Date | null; stopping: EnvironmentId[] }>`
 select array_remove(array[
 case when not exists(select from main_computer where lease_until>now()) then 'no lease' end,
 case when exists(select from main_computer where sealed_transfer_id is not null or change is not null or backup_started_at is not null
    or pending_completion_transfer_id is not null or lease_taken_at is not null or clock_wrong_at is not null
    or pending_backups<>'{}'::jsonb or superseded_epoch is not null or restore_id is not null) then 'transfer' end,
 case when exists(select from personal_remote_account_link where state<>'active' or account_operation is not null) then 'account' end,
 case when exists(select from hosted_browser_sessions) then 'browser' end,
 case when exists(select from command_attempts where state='running') then 'command' end,
 case when exists(select from delegations where status='open' or result_status='pending') then 'delegation' end,
 case when exists(select from automation_failure_notices where settled_at is null) then 'automation' end,
 case when exists(select from trigger_watch_activations where desired='active' or observed in ('starting','running','backoff')) then 'active watch' end,
 case when exists(select from channel_ingress_events where status in ('pending','leased')) then 'channel' end,
 case when exists(select from plugin_server_attempts where terminal_evidence_at is null or contact_lost_at is not null) then 'plugin' end,
 case when exists(select from plugin_hosted_deployments where operation_stage is not null or operation_cancelling or cleanup_at is not null) then 'plugin' end,
 case when exists(select from plugin_servers where not retired and desired_state='running') then 'plugin' end,
 case when exists(select from runs where status in ('queued','starting','running','waiting')) then 'run' end,
 case when exists(select from thread_inputs where state in ('pending','claimed','unknown')) then 'input' end,
 case when exists(select from commands where status in ('pending','dispatched','unknown')) then 'command' end,
 case when exists(select from requests where status='pending') then 'request' end,
 case when exists(select from request_continuations where status in ('waiting','queued')) then 'request' end,
 case when exists(select from threads where jsonb_array_length(background_work->'items')>0) then 'background work' end,
 case when exists(select from threads where unconfirmed_stop_run_id is not null or follows_main_computer or usage_limit_reset_at>now() or limit_recovery is not null) then 'thread' end,
 case when exists(select from trigger_occurrences where status in ('pending','running','unknown')) then 'automation' end,
 case when exists(select from triggers where status='active' and kind='schedule' and next_fire_at is null) then 'alarm' end,
 case when exists(select from triggers where kind='webhook' and status<>'archived') then 'webhook' end,
 case when exists(select from triggers where kind='watch' and status<>'archived') then 'watch' end,
 case when exists(select from channel_accounts where provider='slack' and status<>'revoked') then 'slack' end,
 case when exists(select from channel_accounts where provider='imessage' and status<>'revoked') then 'imessage' end,
 case when exists(select from channel_accounts where provider not in ('slack','imessage') and status<>'revoked') then 'channel' end,
 case when exists(select from agent_connections where principal_kind='mcp' and revoked_at is null) then 'connected agent' end,
 case when exists(select from agent_operations where state in ('admitted','pending','approved','handed-off')) then 'agent' end,
 case when exists(select from bridge_deliveries where status in ('pending','leased','attempt-started','retryable-failed','unknown')) then 'delivery' end,
 case when exists(select from integration_auth_attempts where status in ('pending','launched','claimed') and expires_at>now()) then 'sign in' end,
 case when exists(select from browser_sign_ins) then 'sign in' end,
 case when exists(select from plugin_executions where state in ('running','waiting','answered')) then 'plugin' end
 ],null) as reasons,
 array(select distinct environment_id from kept_services where stopping is not null) as stopping,
 least((select min(next_fire_at) from triggers where status='active' and kind='schedule'),
 (select min(snoozed_until) from threads)) as due`.execute(db)
  ).rows[0];
  if (!row) return false;
  reasons.push(...row.reasons);
  // A disconnected runner gets the durable order again on attachment.
  if (row.stopping.some(connected)) reasons.push("kept service");
  if (await pluginRenewalsUnderWay(db)) reasons.push("plugin");
  const start = Date.now();
  const engine = await engineDemand(url, [], true);
  if (engine.busy) reasons.push("plugin");
  const due = Math.min(
    row.due?.getTime() ?? Infinity,
    engine.dueInMs === null ? Infinity : start + Math.floor(engine.dueInMs),
  );
  if (due <= Date.now() + 600000) reasons.push("alarm");
  if (
    reasons.some(
      (reason) =>
        !forRelease ||
        !["connected agent", "slack", "imessage", "webhook", "watch"].includes(reason),
    )
  )
    return false;
  return due === Infinity ? null : due;
}
