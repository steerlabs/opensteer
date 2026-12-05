export const appUnifiedHostedPublishingMigrationName = "0146_app_unified_hosted_publishing";

/**
 * Unifies static (HTML/bundle) and server cloud publishing onto one projection in
 * `app_hosted_deployments` with explicit lifecycle status (`draft`, `live`, `unshared`,
 * `archived`), cancellation progress, and cleanup/archive timestamps. Also revokes any
 * legacy local-only `app_access` entries (which had no cloud `external_link`) now that
 * public sharing runs exclusively through Opensteer's standalone hosted-apps service.
 */
export const APP_UNIFIED_HOSTED_PUBLISHING_SQL = `
alter table app_hosted_deployments
  add column kind text not null default 'server' check (kind in ('static', 'server')),
  add column status text not null default 'draft' check (status in ('draft', 'live', 'unshared', 'archived')),
  add column operation_cancelling boolean not null default false,
  add column unshared_at timestamptz,
  add column cleanup_at timestamptz,
  add column archived_at timestamptz;

update app_hosted_deployments
set status = 'live'
where live_version is not null;

update app_access
set revoked_at = now()
where revoked_at is null
  and external_link is null;
`;
