import { sql, type Kysely } from "kysely";
import { Migrator, type Migration, type MigrationResultSet } from "kysely/migration";
import type { HostedAppsDatabaseSchema } from "./tables.js";

const initialMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      create table public.published_app_account_revocations (
        account_id text primary key,
        revoked_before timestamptz not null
      )
    `.execute(database);
    await sql`
      create table if not exists public.published_apps (
        id text primary key check (id ~ '^had_[0-9a-f-]{36}$'),
        owner_account_id text not null,
        deployment_id text not null,
        app_id text not null check (app_id ~ '^app_[0-9a-f-]{36}$'),
        app_key text not null unique check (app_key ~ '^[a-z0-9]{16,48}$'),
        name text not null check (length(name) between 1 and 160),
        kind text not null check (kind in ('static', 'server')),
        status text not null check (status in ('draft', 'live', 'unshared', 'archived', 'deleting')),
        live_version integer check (live_version >= 1),
        live_sha256 text check (live_sha256 is null or live_sha256 ~ '^[0-9a-f]{64}$'),
        live_static_prefix text,
        live_image_ref text,
        live_start_command text,
        source_archive_key text,
        upload_id uuid,
        upload_expires_at timestamptz,
        persistent_data boolean not null default false,
        env_keys jsonb not null default '[]'::jsonb,
        sealed_env text,
        sealed_edge_secret text not null,
        sealed_share_secret text not null,
        fly_app_name text,
        fly_machine_id text,
        fly_volume_id text,
        fly_upstream_url text,
        unshared_at timestamptz,
        last_visited_at timestamptz,
        archived_at timestamptz,
        deployed_at timestamptz,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        unique (owner_account_id, deployment_id, app_id)
      )
    `.execute(database);

    await sql`
      create index if not exists published_apps_owner_idx
      on public.published_apps (owner_account_id, created_at desc)
    `.execute(database);

    await sql`
      create index if not exists published_apps_reconcile_idx
      on public.published_apps (status, unshared_at, last_visited_at)
      where fly_app_name is not null or status = 'deleting'
    `.execute(database);

    await sql`
      create table if not exists public.published_app_deploys (
        id text primary key check (id ~ '^hdp_[0-9a-f-]{36}$'),
        published_app_id text not null references public.published_apps(id) on delete cascade,
        kind text not null check (kind in ('static', 'server')),
        source_version integer not null check (source_version >= 1),
        source_sha256 text not null check (source_sha256 ~ '^[0-9a-f]{64}$'),
        archive_key text,
        static_prefix text,
        start_command text,
        persistent_data boolean not null default false,
        sealed_env_snapshot text,
        status text not null check (status in ('queued', 'building', 'starting', 'checking', 'succeeded', 'failed', 'cancelled')),
        cancel_requested_at timestamptz,
        remove_if_never_live boolean not null default false,
        worker_id text,
        lease_expires_at timestamptz,
        error_stage text check (error_stage is null or error_stage in ('building', 'starting', 'checking')),
        error_message text,
        build_logs text,
        created_at timestamptz not null default now(),
        started_at timestamptz,
        finished_at timestamptz
      )
    `.execute(database);

    await sql`
      create index if not exists published_app_deploys_app_idx
      on public.published_app_deploys (published_app_id, created_at desc)
    `.execute(database);

    await sql`
      create index if not exists published_app_deploys_active_idx
      on public.published_app_deploys (status, created_at asc)
      where status in ('queued', 'building', 'starting', 'checking')
    `.execute(database);

    await sql`
      create table if not exists public.published_app_access (
        access_id uuid primary key,
        published_app_id text not null references public.published_apps(id) on delete cascade,
        created_at timestamptz not null default now(),
        expires_at timestamptz,
        revoked_at timestamptz,
        last_used_at timestamptz
      )
    `.execute(database);

    await sql`
      create index if not exists published_app_access_live_idx
      on public.published_app_access (published_app_id, created_at desc)
      where revoked_at is null
    `.execute(database);
    await sql`
      create function public.notify_published_app_revocation() returns trigger
      language plpgsql as $$
      begin
        if new.revoked_at is not null and old.revoked_at is null then
          perform pg_notify('hosted_app_events', json_build_object(
            'type', 'access.revoked', 'hostedAppId', new.published_app_id, 'accessId', new.access_id
          )::text);
        end if;
        return new;
      end $$;
      create trigger published_app_access_revoked
      after update of revoked_at on public.published_app_access
      for each row execute function public.notify_published_app_revocation()
    `.execute(database);
  },
};

const flyDeploymentResourcesMigration: Migration = {
  async up(database) {
    await sql`alter table public.published_app_deploys
      add column cleanup_fly_app_name text,
      add column cleanup_fly_machine_id text,
      add column cleanup_fly_volume_id text`.execute(database);
    await sql`create index published_app_deploys_fly_cleanup_idx
      on public.published_app_deploys (finished_at)
      where cleanup_fly_app_name is not null`.execute(database);
  },
};

const deployPreparationMigration: Migration = {
  async up(database) {
    await sql`alter table public.published_app_deploys
      drop constraint published_app_deploys_status_check,
      add constraint published_app_deploys_status_check
      check (status in ('preparing', 'queued', 'building', 'starting', 'checking', 'succeeded', 'failed', 'cancelled'))`.execute(
      database,
    );
    await sql`drop index public.published_app_deploys_active_idx`.execute(database);
    await sql`create index published_app_deploys_active_idx
      on public.published_app_deploys (status, created_at asc)
      where status in ('preparing', 'queued', 'building', 'starting', 'checking')`.execute(
      database,
    );
  },
};

/**
 * Names each attempt by the Home's operation ID, so a repeated deploy request returns its first
 * attempt, and fences attempts cancelled before they arrived. A fence names the Home's app, not
 * its cloud record, so it holds before the record exists and after it is removed. Each app names
 * the attempt whose release is live.
 */
const deployOperationsMigration: Migration = {
  async up(database) {
    await sql`alter table public.published_app_deploys
      add column operation_id uuid,
      add column request_digest text`.execute(database);
    await sql`create unique index published_app_deploys_operation_idx
      on public.published_app_deploys (published_app_id, operation_id)
      where operation_id is not null`.execute(database);
    await sql`create table public.published_app_operation_fences (
        owner_account_id text not null,
        deployment_id text not null,
        app_id text not null,
        operation_id uuid not null,
        created_at timestamptz not null default now(),
        primary key (owner_account_id, deployment_id, app_id, operation_id)
      )`.execute(database);
    await sql`alter table public.published_apps
      add column live_deploy_id text,
      add column upload_operation_id uuid`.execute(database);
    // The newest succeeded attempt that published exactly what is live.
    await sql`update public.published_apps app set live_deploy_id = (
        select deploy.id from public.published_app_deploys deploy
        where deploy.published_app_id = app.id and deploy.status = 'succeeded'
          and deploy.source_version = app.live_version and deploy.source_sha256 = app.live_sha256
        order by deploy.finished_at desc nulls last, deploy.created_at desc, deploy.id desc
        limit 1)
      where app.live_version is not null`.execute(database);
  },
};

export async function migrateHostedAppsDatabase(
  database: Kysely<HostedAppsDatabaseSchema>,
): Promise<MigrationResultSet> {
  const migrator = new Migrator({
    db: database,
    migrationTableName: "hosted_apps_migration",
    migrationLockTableName: "hosted_apps_migration_lock",
    provider: {
      async getMigrations(): Promise<Record<string, Migration>> {
        return {
          "0001_published_apps": initialMigration,
          "0002_fly_deployment_resources": flyDeploymentResourcesMigration,
          "0003_deploy_preparation": deployPreparationMigration,
          "0004_deploy_operations": deployOperationsMigration,
        };
      },
    },
  });
  const result = await migrator.migrateToLatest();
  const failure = result.results?.find((entry) => entry.status === "Error");
  if (result.error || failure) {
    throw new Error(
      `Hosted apps database migration failed${failure ? ` at ${failure.migrationName}` : ""}`,
      { cause: result.error },
    );
  }
  return result;
}
