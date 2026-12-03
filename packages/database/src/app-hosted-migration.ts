export const appHostedDeploymentsMigrationName = "0138_app_hosted_deployments";

export const APP_HOSTED_DEPLOYMENTS_SQL = `
create table app_hosted_deployments (
  app_id text primary key references apps(id) on delete cascade,
  deployment_id text not null check (deployment_id ~ '^had_[0-9a-f-]{36}$'),
  state text not null check (state in ('deploying', 'running', 'stopped', 'failed')),
  url text not null,
  source_version integer not null check (source_version >= 1),
  persistent_data boolean not null default false,
  env_keys jsonb not null default '[]'::jsonb,
  last_error text,
  deployed_at timestamptz,
  updated_at timestamptz not null default now()
);

create table app_hosted_cleanup_queue (
  app_id text primary key check (app_id ~ '^app_[0-9a-f-]{36}$'),
  created_at timestamptz not null default now()
);

alter table app_access
  add column external_link text;
`;
