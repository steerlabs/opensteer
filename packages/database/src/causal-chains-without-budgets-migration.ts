import { sql, type Kysely } from "kysely";

export const causalChainsWithoutBudgetsMigrationName =
  "0260_causal_chains_without_budgets_contract";

/**
 * There is no limit on how many Runs or delegations one piece of work may start, so a causal chain
 * counts neither. It still groups the work: its ID and its root stay as they were.
 */
export async function applyCausalChainsWithoutBudgets(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table causal_chains
      drop column max_delegations,
      drop column max_autonomous_runs,
      drop column used_delegations,
      drop column used_autonomous_runs
  `.execute(database);
}
