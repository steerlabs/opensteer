import { sql, type Kysely } from "kysely";

export const waitingCloudComputerMigrationName = "0241_waiting_cloud_computer";

/**
 * The Cloud Computer that is ready for this Opensteer. `declined_cloud_computer_ids` (0167) now
 * says which of them the person answered "Not now".
 */
export async function applyWaitingCloudComputer(database: Kysely<unknown>): Promise<void> {
  await sql`alter table main_computer add column waiting_cloud_computer_id text`.execute(database);
}
