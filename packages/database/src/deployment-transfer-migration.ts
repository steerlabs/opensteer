export const deploymentTransferMigrationName = "0154_deployment_transfer";

/**
 * What adopting an Opensteer on another computer needs from the database:
 *
 * - `deployments.epoch`, which each adoption raises, so every copy of a Deployment says which
 *   computer's turn it was;
 * - `deployment_predecessors`, the Host instances that ran this Deployment before, with the public
 *   keys their long-lived credentials were signed with;
 * - `personal_settings.agent_home_rebind`, set by adoption: the Agent home moves to the new main
 *   computer once it reports where its Agent home is;
 * - `skipped-after-restore`, the note a restored automation gets for the runs it did not catch up.
 */
export const DEPLOYMENT_TRANSFER_SQL = `
  alter table deployments
    add column epoch integer not null default 1 check (epoch >= 1);

  create table deployment_predecessors (
    host_instance_id text primary key,
    epoch integer not null check (epoch >= 1),
    verification_keys jsonb not null check (jsonb_typeof(verification_keys) = 'array'),
    superseded_at timestamptz not null
  );

  alter table personal_settings
    add column agent_home_rebind boolean not null default false;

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
        'skipped-after-restore'
      )
    );
`;
