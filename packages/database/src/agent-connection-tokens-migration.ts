import { sql, type Kysely } from "kysely";

export const agentConnectionTokensMigrationName = "0132_agent_connection_tokens_contract";

/**
 * A connected agent signs in once and keeps working: short access tokens and a refresh token that
 * rotates on use, hashed in their own table, and `expires_at` read as the connection's idle
 * deadline. `connected_at` marks a sign-in that finished; an approval never exchanged has none.
 *
 * Each connection's one bearer moves in as an access token that keeps its end, so an agent
 * connected before this works until then and signs in again after. A contract step: the column it
 * drops is read by no Home from this release on. A bridge never held a token and never connects.
 */
export async function applyAgentConnectionTokens(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table agent_connections
      add column connected_at timestamptz,
      add column revoked_cause text check (revoked_cause in ('person', 'token-reuse')),
      add constraint agent_connections_revoked_cause
        check (revoked_cause is null or revoked_at is not null);
    -- Finishing a sign-in used its bearer at once, so one ever used had finished.
    update agent_connections set connected_at = coalesce(last_used_at, created_at)
      where bridge_account_id is null and (token_hash is not null or last_used_at is not null);
    create table agent_connection_tokens (
      token_hash text primary key,
      connection_id text not null references agent_connections(id),
      kind text not null check (kind in ('access', 'refresh')),
      created_at timestamptz not null,
      expires_at timestamptz,
      retired_at timestamptz,
      check ((kind = 'access') = (expires_at is not null)),
      check (kind = 'refresh' or retired_at is null)
    );
    create index agent_connection_tokens_connection
      on agent_connection_tokens(connection_id, kind, created_at);
    insert into agent_connection_tokens (token_hash, connection_id, kind, created_at, expires_at)
      select token_hash, id, 'access', created_at, expires_at from agent_connections
      where token_hash is not null and bridge_account_id is null and revoked_at is null
        and expires_at > now();
    alter table agent_connections
      drop constraint agent_connections_bridge,
      add constraint agent_connections_bridge check (
        -- A bridge says who may speak. A sender rule without an account is only the ended row
        -- that ties the tasks chats ran before the update to "anyone" (0109).
        (bridge_account_id is null or bridge_senders is not null)
        and (bridge_senders is null or bridge_account_id is not null or revoked_at is not null)
        and (bridge_account_id is not null or bridge_conversation_id is null)
        -- A bridge never signs in: it holds no token and never connects.
        and (bridge_account_id is null or connected_at is null)
        -- Anyone in one named conversation, never in direct messages, and only tasks and
        -- plugins. A grant without tasks is not refused here; such a bridge is simply not live.
        and (bridge_account_id is null or bridge_senders is distinct from 'anyone'
          or (bridge_conversation_id is not null and "grant"->>'scope' = 'selected'
            and not jsonb_path_exists("grant", '$.resources[*] ? (@.kind != "plugin")'))));
    drop index agent_connections_token_hash;
    alter table agent_connections drop column token_hash;
  `.execute(database);
}
