import { sql } from "kysely";

/**
 * Whether a restore signed agent `f` out, or the agent whose plugin it is. Nobody asked for an end
 * then, so what it set up goes on.
 */
export const signedOutByRestore = sql<boolean>`exists (
    select 1 from agent_connections c left join agent_connections p on p.id = c.parent_connection_id
    where c.id = f.id and 'restored' in (c.revoked_cause, p.revoked_cause))`;
