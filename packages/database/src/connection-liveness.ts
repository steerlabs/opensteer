import { sql, type Kysely, type RawBuilder } from "kysely";
import { notAllowedBy } from "@opensteer/core";
import { companyOf } from "./company.js";
import type { BridgeEndedBy, DatabaseSchema } from "./schema.js";

/**
 * Where a connection stands, from one statement, for every query that reads an
 * `agent_connections` row (the row is `agent_connections`, unaliased):
 *
 * - `ended`: it has no authority and never will again. A connected agent is revoked, never
 *   finished signing in, or went unused past its idle deadline (an access token's own expiry is
 *   never a connection's end: the agent refreshes it). A chat is revoked; its grant holds no tasks; its chat account or
 *   channel is disconnected or gone, or belongs to someone else; a chat that runs on a computer
 *   lost its source permanently or the computer itself (its device or
 *   Runner removed, or its own driver detached).
 * - `waiting`: a chat that has not ended, whose account is paused (or needs attention) or whose
 *   channel is paused, including a Mac whose Messages is refused or read-only or whose device is off. It holds what it receives and makes, and acts on none of it, until it is
 *   back. So does every connected agent and chat while the company lets no other agent work here
 *   (`agentsHeld`), and what a plugin does for one.
 * - `live`: otherwise.
 */
export type ConnectionState = "live" | "waiting" | "ended";

/** The chat's grant still holds tasks: without them it can ask for nothing. */
const chatHoldsTasks = sql<boolean>`(agent_connections."grant"->>'scope' = 'everything'
  or coalesce((agent_connections."grant"->>'tasks')::boolean, false))`;

/** The chat account and its channel are not gone. */
function accountHeld(account: RawBuilder<unknown>) {
  return sql<boolean>`exists (
    select 1 from channel_accounts bridge_account
    join channel_connections bridge_channel
      on bridge_channel.id = bridge_account.connection_id
    where bridge_account.id = ${account}
      and bridge_account.status <> 'revoked'
      and bridge_channel.status <> 'revoked')`;
}

/** The chat's account and its channel belong to the person the chat works for. */
const chatOwnerHolds = sql<boolean>`exists (
  select 1 from channel_accounts bridge_account
  join channel_connections bridge_channel
    on bridge_channel.id = bridge_account.connection_id
  where bridge_account.id = agent_connections.bridge_account_id
    and bridge_channel.owner_user_id = agent_connections.user_id)`;

/**
 * An account that runs on a computer still has that computer's Messages identity,
 * and the computer itself: its device not removed, its own driver attached, its Runner not
 * revoked.
 */
function computerHeld(account: RawBuilder<unknown>) {
  return sql<boolean>`exists (
    select 1 from channel_accounts bridge_account
    join channel_connections bridge_channel
      on bridge_channel.id = bridge_account.connection_id
    where bridge_account.id = ${account}
      and (bridge_channel.transport_kind <> 'computer' or ${messagesHeld("bridge_channel", false)}))`;
}

/** A chat has its own consent. Ask keeps it alive. Refusal, read-only or an off Mac pauses it. */
export function messagesSourceOn(source = "plugin_servers", enabled = true) {
  const row = sql.table(source);
  return sql<boolean>`not ${row}.retired and exists(
 select 1 from plugins p join plugin_versions v on (v.plugin_id,v.version)=(p.id,p.active_version)
 join device_drivers driver on driver.runner_id=${row}.computer_id and driver.role='self' and driver.detached_at is null
 join devices d on d.id=driver.device_id and d.removed_at is null
 join runners r on r.id=driver.runner_id and r.revoked_at is null
 left join plugin_agent_settings settings on settings.plugin_id=p.id and settings.owner_user_id=p.owner_id
 where p.id=${row}.plugin_id and not p.deleting and p.source->>'origin'='catalog' and p.source->>'id'='apple-messages'
 and v.server->>'kind'='app' and (d.owner_kind='deployment' or d.owner_user_id=p.owner_id)
 ${
   enabled
     ? sql`and d.access_policy->>'use' is distinct from 'false'
 and ${row}.access_level is distinct from 'read' and ${row}.access_rule is distinct from 'refuse'
 and settings.decision is distinct from 'refuse' and settings.tools->>'kind' is distinct from 'readOnly'`
     : sql``
 })`;
}
export function messagesHeld(channel: string, enabled = true) {
  const row = sql.table(channel);
  return sql<boolean>`exists(select from plugin_servers messages join plugins owner_plugin on owner_plugin.id=messages.plugin_id
 where messages.installation_id=${row}.plugin_installation_id and messages.computer_id=${row}.runner_id
 and owner_plugin.owner_id=${row}.owner_user_id and ${messagesSourceOn("messages", enabled)})`;
}

/** The account is connected and its channel is on. */
function accountOn(account: RawBuilder<unknown>) {
  return sql<boolean>`exists (
    select 1 from channel_accounts bridge_account
    join channel_connections bridge_channel
      on bridge_channel.id = bridge_account.connection_id
    where bridge_account.id = ${account}
      and bridge_account.status = 'connected'
      and bridge_channel.status in ('pending', 'connected', 'needs-attention')
      and (bridge_channel.transport_kind <> 'computer' or ${messagesHeld("bridge_channel")}))`;
}

/**
 * Where a chat account stands, the account's part of every chat's state: `ended` when it or its
 * channel is gone or its computer is; `waiting` while it is paused or needs attention, or its
 * channel is paused; `live` otherwise. A chat's state is this, unless the chat itself ended.
 */
export function chatAccountState(account: RawBuilder<unknown>): RawBuilder<ConnectionState> {
  return sql<ConnectionState>`(case
    when not ${accountHeld(account)} or not ${computerHeld(account)} then 'ended'
    when ${accountOn(account)} then 'live'
    else 'waiting' end)`;
}

const chatAccount = sql.ref("agent_connections.bridge_account_id");

export function liveMcpParent(now: Date): RawBuilder<boolean> {
  return sql<boolean>`(parent.principal_kind = 'mcp' and parent.revoked_at is null
    and parent.connected_at is not null and parent.expires_at > ${now}::timestamptz)`;
}

export function activePluginBinding(): RawBuilder<boolean> {
  return sql<boolean>`exists (select 1 from plugins plugin
    join plugin_versions version on (version.plugin_id, version.version) = (plugin.id, plugin.active_version)
    where plugin.id = agent_connections.plugin_id and plugin.owner_id = agent_connections.user_id
      and plugin.active_version = agent_connections.plugin_version and not plugin.deleting
      and plugin.activation_generation = agent_connections.plugin_activation_generation
      and version.pruned_at is null)`;
}

export function connectionState(
  database: Kysely<DatabaseSchema>,
  now: Date = new Date(),
  parentLive?: RawBuilder<boolean>,
): RawBuilder<ConnectionState> {
  return stateSql(agentsHeld(database) !== null, now, parentLive);
}

/** Why no other agent and no chat works here now; null when the company allows them. */
export function agentsHeld(database: Kysely<DatabaseSchema>): string | null {
  const { policy } = companyOf(database);
  return policy?.only.has("agents") ? notAllowedBy(policy) : null;
}

/** `held`: nothing but a plugin's own connection is live, and what would be waits. */
function stateSql(
  held: boolean,
  now: Date,
  parentLive: RawBuilder<boolean> = sql<boolean>`exists (
    select 1 from agent_connections parent
    where parent.id = agent_connections.parent_connection_id
      and parent.user_id = agent_connections.user_id and ${liveMcpParent(now)})`,
): RawBuilder<ConnectionState> {
  const live = held ? sql`'waiting'` : sql`'live'`;
  const chat = chatAccountState(chatAccount);
  const itsOwn = sql`agent_connections.parent_connection_id is null`;
  const forAnother = held
    ? sql`when ${activePluginBinding()} and not (${itsOwn}) and ${parentLive} then 'waiting'
      `
    : sql``;
  return sql<ConnectionState>`(case
    when agent_connections.revoked_at is not null then 'ended'
    when agent_connections.principal_kind = 'plugin' then (case
      ${forAnother}when ${activePluginBinding()} and (${itsOwn} or ${parentLive})
        then 'live' else 'ended' end)
    when agent_connections.bridge_account_id is null then (case
      when agent_connections.connected_at is not null
        and agent_connections.expires_at > ${now}::timestamptz then ${live}
      else 'ended' end)
    when not ${chatHoldsTasks} then 'ended'
    when not ${chatOwnerHolds} then 'ended'
    ${held ? sql`when ${chat} = 'ended' then 'ended' else 'waiting'` : sql`else ${chat}`} end)`;
}

/**
 * Why an unrevoked chat that is not live has ended, in the person's terms, from the same facts as
 * its state: its chat account was disconnected; the computer it ran on lost Messages or was
 * removed; otherwise no reason is given (null, read as ended — a chat the person disconnected
 * writes `'you'` when revoked, and one ended without a reason never falls back to `'you'`).
 */
export function chatEndReason(): RawBuilder<BridgeEndedBy | null> {
  return sql<BridgeEndedBy | null>`(case
    when not ${chatHoldsTasks} then null
    when not ${accountHeld(chatAccount)} or not ${chatOwnerHolds} then 'account'
    when not ${computerHeld(chatAccount)} then 'computer'
    else null end)`;
}

/** The connection carries authority now. */
export function liveConnection(
  database: Kysely<DatabaseSchema>,
  now: Date = new Date(),
): RawBuilder<boolean> {
  return sql<boolean>`(${connectionState(database, now)} = 'live')`;
}

/** A plugin can start work both for itself and for its parent. The connection
 * here is the recorded origin, independent of who edits or runs the work. */
export function startedByAgent(starter: RawBuilder<unknown>) {
  return sql<boolean>`${starter} in (agent_connections.id, agent_connections.parent_connection_id)`;
}

/** A plugin stopped with its parent rests for the same reason. */
export const stoppedBy = sql<string | null>`(select starter.label from agent_connections starter
  where ${startedByAgent(sql.ref("starter.id"))} and starter.stopped_at is not null
    and (agent_connections.stopped_at is null or starter.stopped_at = agent_connections.stopped_at)
  order by starter.id = agent_connections.id limit 1)`;

/** All delegated work waits together. An ended connection never comes back. */
export function connectionWaits(database: Kysely<DatabaseSchema>) {
  return sql<boolean>`(case ${connectionState(database)}
    when 'ended' then false
    when 'waiting' then true
    else exists (select 1 from agent_connections starter
      where ${startedByAgent(sql.ref("starter.id"))} and starter.stopped_at is not null)
    end)`;
}

/** A Stop belongs to this attempt even after Resume. A proven unsent retry clears it. */
export const firingStopped = sql<boolean>`(trigger_occurrences.error->>'agentStopped' is not distinct from 'true')`;

/** It has no authority and never will again, which no company's limit makes so. */
export function connectionEnded(now: Date = new Date()): RawBuilder<boolean> {
  return sql<boolean>`${stateSql(false, now)} = 'ended'`;
}

/** A chat that has not ended: it may take what it is sent, and hold it while it waits. */
export function chatNotEnded(now: Date = new Date()): RawBuilder<boolean> {
  return sql<boolean>`(${stateSql(false, now)} <> 'ended')`;
}

/** A chat that has ended and is not yet revoked: the Disconnect worker revokes it. */
export function chatEndedUnrevoked(now: Date = new Date()): RawBuilder<boolean> {
  return sql<boolean>`(agent_connections.bridge_account_id is not null
    and agent_connections.revoked_at is null and ${connectionEnded(now)})`;
}

export function pluginEndedUnrevoked(now: Date = new Date()): RawBuilder<boolean> {
  return sql<boolean>`(agent_connections.principal_kind = 'plugin'
    and agent_connections.revoked_at is null and ${connectionEnded(now)})`;
}

/** An unexpired MCP connection, or any bridge: what expiry maintenance may look at. */
export const expiresByTime = sql<boolean>`agent_connections.principal_kind = 'mcp'`;

/** The far-future instant a bridge stores where its row requires an expiry; never read. */
export const bridgeStoredExpiry = new Date(Date.UTC(9999, 11, 31));

/**
 * Whether a connected agent's row, read whole, is still active: it finished signing in and its idle
 * deadline has not passed, as `connectionState` reads it. Never used for a chat, whose state needs
 * the statement above.
 */
export function connectionActive(
  row: {
    readonly revokedAt: Date | null;
    readonly connectedAt: Date | null;
    readonly expiresAt: Date;
    readonly bridgeAccountId: string | null;
  },
  now: Date,
): boolean {
  return (
    row.revokedAt === null &&
    (row.bridgeAccountId !== null || (row.connectedAt !== null && row.expiresAt > now))
  );
}
