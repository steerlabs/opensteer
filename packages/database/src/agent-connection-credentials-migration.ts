import { sql, type Kysely } from "kysely";

export const agentConnectionCredentialsMigrationName = "0142_agent_connection_credentials_contract";

/**
 * Connected agents now carry an explicit credential kind (`oauth` or direct access `token`),
 * direct tokens live in `agent_connection_tokens` with kind `'direct'`, and MCP `resource`
 * binds by route kind (`opensteer:mcp/local`, `opensteer:mcp/remote`, or `opensteer:mcp/any`)
 * instead of a literal origin+path string so `/mcp`, `/internal/v1/mcp`, and Connect domain moves
 * never strand existing connections while keeping loopback grants off remote routes.
 */
export async function applyAgentConnectionCredentials(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table agent_connections
      add column credential text check (credential in ('oauth', 'token'));
    update agent_connections
      set credential = 'oauth'
      where bridge_account_id is null and bridge_senders is null;
    alter table agent_connections
      add constraint agent_connections_credential_kind
        check ((bridge_account_id is null and bridge_senders is null) = (credential is not null));
    update agent_connections
      set resource = case
        when resource in ('opensteer:mcp/local', 'opensteer:mcp/remote', 'opensteer:mcp/any')
          then resource
        when resource ~ '^http://(localhost|127\\.0\\.0\\.1|\\[::1\\])(:[0-9]+)?(/|$)'
          then 'opensteer:mcp/local'
        else 'opensteer:mcp/remote'
      end
      where bridge_account_id is null and bridge_senders is null;
    alter table agent_connection_tokens
      drop constraint if exists agent_connection_tokens_kind_check,
      add constraint agent_connection_tokens_kind_check
        check (kind in ('access', 'refresh', 'direct'));
    alter table personal_remote_access
      add column legacy_route_origins jsonb not null default '[]'::jsonb,
      add column legacy_route_origins_expires_at timestamptz,
      add column pending_rehome_origin text;
  `.execute(database);
}
