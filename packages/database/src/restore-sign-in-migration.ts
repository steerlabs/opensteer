import { sql, type Kysely } from "kysely";

export const restoreSignInMigrationName = "0165_restore_signs_in_again";

/**
 * What a moved Opensteer needs to settle what may have happened after its archive:
 *
 * - `skipped-after-move`, the note a moved automation gets for a run due before the move.
 */
export async function applyRestoreSignIn(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table automation_failure_notices
      drop constraint if exists automation_failure_notices_reason_check;
    alter table automation_failure_notices
      add constraint automation_failure_notices_reason_check check (
        reason in (
          'final-occurrence-failed',
          'final-occurrence-interrupted',
          'paused',
          'started-failing',
          'started-unknown',
          'overran-schedule',
          'watch-crash-loop',
          'watch-halted',
          'outcome-unknown',
          'skipped-after-restore',
          'skipped-after-move'
        )
      );
  `.execute(database);
}
