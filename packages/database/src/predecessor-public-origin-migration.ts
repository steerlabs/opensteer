import { sql, type Kysely } from "kysely";

export const predecessorPublicOriginMigrationName = "0169_predecessor_public_origin";

/**
 * Where each earlier Host of this Deployment was reached, so an MCP client registered there keeps
 * signing in at the Home's address now. Rows written before this release do not know it.
 */
export async function applyPredecessorPublicOrigin<T>(database: Kysely<T>): Promise<void> {
  await sql`
    alter table deployment_predecessors add column if not exists public_origin text null;
  `.execute(database);
}
