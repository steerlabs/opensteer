import { sql, type Kysely } from "kysely";

export const waitingCountContractMigrationName = "0252_waiting_count_contract";

/**
 * How many questions wait was kept twice, and the shell's feed held a copy of each question's
 * title beside the task row that says it waits. One count is left and the feed holds no copies;
 * every app reads its shell once more, so none resumes over the rows it no longer has.
 */
export async function applyWaitingCountContract(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table client_sync_state drop column needs_you_count;
    update client_sync_state set epoch = gen_random_uuid();
  `.execute(database);
}
