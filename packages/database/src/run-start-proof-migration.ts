import { sql, type Kysely } from "kysely";

export const runStartProofMigrationName = "0235_run_start_proof_contract";

/**
 * A Run recorded whether its start could be proven, only so that an unproven one could refuse
 * every later message of its task. How a Run ended no longer decides whether the next one starts,
 * so the proof goes, with the indexes only that check read. Tasks it had locked work again.
 */
export async function applyRunStartProof(database: Kysely<unknown>): Promise<void> {
  await sql`
    drop index if exists runs_session_uncertain;
    drop index if exists runs_thread_uncertain;
    drop index if exists runs_thread_started;
    drop index if exists provider_sessions_prior_reference;
    alter table runs
      drop column runner_safety_terminal,
      drop column execute_claim_state;
  `.execute(database);
}
