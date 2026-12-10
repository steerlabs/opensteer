import { sql, type Kysely } from "kysely";

export const plannedRunnerStopsMigrationName = "0199_planned_runner_stops";

/**
 * A Run lost to an update or a quit is a restart, not a crash. A Runner records
 * its boot as stopping before it stops any work (`runners.stopping_boot_id`),
 * and recovery marks the attempt it starts after such a stop
 * (`run_attempts.after_planned_stop`), so the crash limit counts only the
 * losses nobody asked for.
 */
export async function applyPlannedRunnerStops(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table runners
      add column if not exists stopping_boot_id text;
  `.execute(database);
  await sql`
    alter table run_attempts
      add column if not exists after_planned_stop boolean not null default false;
  `.execute(database);
}
