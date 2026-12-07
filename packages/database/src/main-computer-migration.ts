import { sql, type Kysely } from "kysely";

export const mainComputerMigrationName = "0159_main_computer";

/**
 * What a main computer needs to keep Opensteer on one computer at a time:
 *
 * - `main_computer`, one row, present only on a Home the Account manages (a Mac or a Cloud
 *   Computer signed in to its Opensteer account): the lease end as this Home counts it, whether it
 *   is sealed for a move and for which transfer, whether the Account moved Opensteer elsewhere,
 *   its last completed backup, and the move it has started, if any. A Home without the row (one
 *   on its own Linux server) is never held by it;
 * - `trigger_occurrences.ran_late`, a scheduled run that started more than a few minutes after
 *   it was due;
 * - `skipped-overdue`, the note an automation gets for the runs it missed by more than a day.
 */
export async function applyMainComputer(database: Kysely<unknown>): Promise<void> {
  await sql`
    create table main_computer (
      singleton_key text primary key check (singleton_key = 'primary'),
      lease_until timestamptz,
      lease_renewed_at timestamptz,
      sealed_transfer_id text,
      sealed_at timestamptz,
      superseded_epoch integer check (superseded_epoch is null or superseded_epoch >= 2),
      superseded_at timestamptz,
      last_backup_at timestamptz,
      backup_started_at timestamptz,
      change jsonb check (change is null or jsonb_typeof(change) = 'object'),
      pending_completion_transfer_id text,
      pending_completion_token text,
      updated_at timestamptz not null default now(),
      check ((sealed_transfer_id is null) = (sealed_at is null)),
      check ((superseded_epoch is null) = (superseded_at is null)),
      check ((pending_completion_transfer_id is null) = (pending_completion_token is null))
    );

    alter table trigger_occurrences
      add column ran_late boolean not null default false;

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
          'skipped-overdue'
        )
      );
  `.execute(database);
}
