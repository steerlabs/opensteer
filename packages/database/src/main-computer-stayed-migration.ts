import { sql, type Kysely } from "kysely";

export const mainComputerStayedMigrationName = "0263_main_computer_stayed";

/**
 * Why the last move ended by itself. Beside `change`, never in it: `change` being null is what
 * says everywhere that no move is open here, a restore and an adoption included.
 */
export async function applyMainComputerStayed(database: Kysely<unknown>): Promise<void> {
  await sql`alter table main_computer add column stayed jsonb`.execute(database);
}
