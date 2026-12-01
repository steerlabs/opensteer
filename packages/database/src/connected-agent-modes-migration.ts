import { sql, type Kysely } from "kysely";

export const connectedAgentModesMigrationName = "0133_connected_agent_modes";

/**
 * A connected agent is Supervised, Auto or Full access (`connectedAgentAccessModes` in core):
 * Auto-accept edits asked before each of its own direct actions exactly as Supervised does. Every
 * connected agent that held it becomes Supervised, a lower mode, so nothing gains authority.
 *
 * A live one is lowered as the person's own edit lowers a mode (`AgentConnectionStore.update`):
 * the tasks it started keep their mode, but the lowest mode of its lineage drops, so its revision
 * moves and the cleanup floor is set to it, and the first start's cleanup stops the work admitted
 * below that floor, as after an edit. Its pending direct-operation Requests are left for that
 * cleanup: answering one needs the person's click, and every hand-off re-reads the live mode and
 * revision against the floor, so leaving them open widens nothing. A command it proposed waits as
 * it was: the person's approval asks the door again whether it may still be asked for, so one it
 * may no longer ask for is refused at the click. One that ended or never finished signing in admits nothing: only its mode
 * changes, so its row never shows the removed mode, and its end and revision stay as they were.
 * A chat keeps its mode: it has no direct actions, and each mode means something of its own for
 * the tasks it starts. Tasks are not rewritten.
 */
export async function applyConnectedAgentModes(database: Kysely<unknown>): Promise<void> {
  await sql`
    update agent_connections set access_mode = 'approval-required',
      grant_revision = grant_revision + 1, cleanup_reason = 'narrowed',
      cleanup_requested_at = now(), cleanup_minimum_grant_revision = grant_revision + 1,
      cleanup_maximum_mode = 'approval-required', cleanup_completed_at = null
    where access_mode = 'auto-accept-edits' and bridge_account_id is null
      and revoked_at is null and removed_at is null and connected_at is not null
      and expires_at > now();
    update agent_connections set access_mode = 'approval-required'
    where access_mode = 'auto-accept-edits' and bridge_account_id is null;
  `.execute(database);
}
