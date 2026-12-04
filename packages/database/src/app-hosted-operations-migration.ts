export const appHostedOperationsMigrationName = "0141_app_hosted_operations_contract";

/**
 * The Host's copy of an app's cloud record keeps what is live apart from the deploy in progress
 * and the last deploy that failed, as the account service does. A contract step: a Host from
 * before reads the single `state` column this removes.
 */
export const APP_HOSTED_OPERATIONS_SQL = `
alter table app_hosted_deployments
  add column live_version integer check (live_version >= 1),
  add column operation_stage text
    check (operation_stage in ('packaging', 'uploading', 'building', 'starting', 'checking')),
  add column operation_version integer check (operation_version >= 1),
  add column operation_started_at timestamptz,
  add column failure_stage text
    check (failure_stage in ('packaging', 'uploading', 'building', 'starting', 'checking')),
  add column failure_version integer check (failure_version >= 1),
  add column failure_message text,
  add column failed_at timestamptz;

update app_hosted_deployments
set live_version = source_version
where state = 'running' and deployed_at is not null;

update app_hosted_deployments
set deployed_at = null
where live_version is null;

update app_hosted_deployments
set failure_stage = 'starting',
    failure_version = source_version,
    failure_message = coalesce(last_error, 'Interrupted before it finished. Try again.'),
    failed_at = updated_at
where state in ('failed', 'deploying') or last_error is not null;

alter table app_hosted_deployments
  drop column state,
  drop column source_version,
  drop column last_error;
`;
