import { sql, type Kysely, type Transaction } from "kysely";
import type { RequestId } from "@opensteer/core";
import { repairPersonalStateInMigration } from "./personal-mutation.js";
import { cancelReleasedRequests } from "./released-request-cancellation.js";
import type { DatabaseSchema } from "./schema.js";

export const removePersonalPairingCodesMigrationName =
  "0156_remove_personal_pairing_codes_contract";

/**
 * Drops the pairing-code store now that one-time pairing codes are removed. Existing sessions
 * created earlier by a pairing code remain in `auth_sessions` and `personal_remote_sessions` so
 * already-connected devices keep working.
 */
export async function applyRemovePersonalPairingCodes(database: Kysely<DatabaseSchema>) {
  const transaction = database as Transaction<DatabaseSchema>;
  await repairPersonalStateInMigration(transaction, "released", async (projectionsReady) => {
    const pending = await sql<{ id: RequestId }>`
      select id from requests
      where status = 'pending'
        and command->>'type' = 'personal.remoteAccess.pairing.create'
      order by id
    `.execute(database);
    // They end as they ended when this migration was released.
    await cancelReleasedRequests(transaction, {
      requestIds: pending.rows.map(({ id }) => id),
      resolvedAt: new Date(),
      projected: projectionsReady,
    });
    await sql`drop table if exists personal_remote_pairing_codes`.execute(database);
  });
}
