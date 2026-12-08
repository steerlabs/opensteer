import { sql, type Kysely } from "kysely";

export const deploymentTokenDerivationSaltMigrationName =
  "0182_deployment_token_derivation_salt";

/**
 * Per-restore salt mixed into deterministic MCP token derivation (`refreshSuccessorKey`).
 * Carried unchanged across a Change so retries after a move match; replaced on Restore so
 * replaying a direct access-token create command after a Restore cannot recreate a bearer
 * minted after the chosen backup.
 */
export async function applyDeploymentTokenDerivationSalt(
  database: Kysely<unknown>,
): Promise<void> {
  await sql`
    alter table deployments
      add column if not exists token_derivation_salt text
  `.execute(database);
}
