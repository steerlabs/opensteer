import { sql, type Kysely } from "kysely";

export const restoreSignInMigrationName = "0165_restore_signs_in_again";

/**
 * What a moved Opensteer needs to settle what may have happened after its archive:
 *
 * - `runners.sign_in_required_at`, set on every device when Opensteer is restored from a backup:
 *   its Runner is refused until its owner, signed in again, binds a new session to it with the
 *   device's own key. A device nobody signs in on has to be added again, and this says so;
 * - `skipped-after-move`, the note a moved automation gets for a run due before the move.
 */
export async function applyRestoreSignIn(database: Kysely<unknown>): Promise<void> {
  await sql`alter table runners add column if not exists sign_in_required_at timestamptz`.execute(
    database,
  );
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
          'skipped-overdue',
          'skipped-after-move'
        )
      );
  `.execute(database);
}
