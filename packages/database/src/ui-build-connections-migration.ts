import { sql, type Kysely } from "kysely";

export const uiBuildConnectionsMigrationName = "0193_ui_build_connections";

/**
 * Records the connection behind each interface build: the one that published it and, while it is
 * active, the one that made it active. Null is the person's own or a Run's of theirs. Disconnect
 * reads these to put the stock interface back. Existing builds move forward with neither.
 */
export async function applyUiBuildConnections(database: Kysely<unknown>): Promise<void> {
  await sql.raw(columns).execute(database);
}

const columns = `
alter table ui_builds
  add column publisher_connection_id text references agent_connections(id),
  add column activator_connection_id text references agent_connections(id),
  add constraint ui_builds_activator_active check (activator_connection_id is null or active);
`;
