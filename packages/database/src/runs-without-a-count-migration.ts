export const runsWithoutACountMigrationName = "0144_runs_without_a_count_contract";

/**
 * There is no limit on how many Runs a computer runs at once, so a Run never waits for another
 * to end. A Run or task held as `waiting-for-run` is released (the Home offers it again at once),
 * before the checks that listed that hold are narrowed. Each Runner's advertised Run count
 * (`runners.max_concurrent_runs`) was written and never read; it goes. Clients that cached a
 * `waiting-for-run` hold could no longer parse it, so the sync epoch rotates and they read again.
 */
export const RUNS_WITHOUT_A_COUNT_SQL = `
update runs set start_hold_reason = null where start_hold_reason = 'waiting-for-run';
update threads set run_start_hold_reason = null where run_start_hold_reason = 'waiting-for-run';
alter table runs
  drop constraint if exists runs_start_hold_reason_check,
  add constraint runs_start_hold_reason_check
    check (start_hold_reason in ('previous-stop-unconfirmed'));
alter table threads
  drop constraint if exists threads_run_start_hold_reason_check,
  add constraint threads_run_start_hold_reason_check
    check (run_start_hold_reason in ('previous-stop-unconfirmed'));
alter table runners drop column if exists max_concurrent_runs;
update client_sync_state set epoch = gen_random_uuid();
`;
