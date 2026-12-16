import { sql, type ExpressionBuilder, type Kysely, type Transaction } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";

type DB = Kysely<ControlPlaneDatabaseSchema>;

function isFreeTarget(
  eb: ExpressionBuilder<ControlPlaneDatabaseSchema, "cloudComputerBackupTargets">,
) {
  return eb.and([
    eb("computerId", "is", null),
    eb("checkoutKey", "is", null),
    eb("purgeComputerId", "is", null),
    eb("needsRotation", "=", false),
  ]);
}

export function freeBackupTargets(db: DB) {
  return db.selectFrom("cloudComputerBackupTargets").where(isFreeTarget);
}

// One statement sees a paid customer's reservation OR its replacement Home, never a gap
// between two count queries. Suspended computers and pending erasures still take a slot.
// Resubscribing an existing computer takes no second slot.
export async function freeComputerSlots(db: DB, capacity: number): Promise<number> {
  const {
    rows: [row],
  } = await sql<{ used: string }>`
    select (select count(*) from cloud_computers where tombstoned_at is null)
       + (select count(*) from cloud_computer_checkouts
           where status = 'open' and target_computer_id is null) as used
  `.execute(db);
  if (!row) throw new Error("No computer capacity result");
  return Math.max(0, capacity - Number(row.used));
}

export async function lockSnapshotCapacity(tx: Transaction<ControlPlaneDatabaseSchema>) {
  // Serialize checkout admission only, never a Stripe request or a VM operation.
  await sql`select pg_advisory_xact_lock(hashtextextended('cloud-computer-backup-pool',0))`.execute(
    tx,
  );
}
