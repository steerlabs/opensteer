import type { AgentGrant, UserId } from "@opensteer/core";
import type { DatabaseSchema } from "@opensteer/database";
import type { AccessPluginView } from "@opensteer/protocol";
import type { Kysely } from "kysely";

export async function pluginAccessView(
  _database: Kysely<DatabaseSchema>,
  _owner: UserId,
  _grant: AgentGrant | null,
): Promise<AccessPluginView[]> {
  return [];
}
