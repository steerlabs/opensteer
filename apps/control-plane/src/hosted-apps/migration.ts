import { sql } from "kysely";
import type { Migration } from "kysely/migration";

/**
 * Cloud-hosted server apps and their share links. Additive and standalone so
 * existing control-plane replicas keep serving during rollout.
 */
export const hostedAppsMigration: Migration = {
  async up(database) {
    await sql`
      create table if not exists public.hosted_apps (
        id text primary key check (id ~ '^had_[0-9a-f-]{36}$'),
        owner_account_id text not null references public.users(id) on delete cascade,
        deployment_id text not null references public.deployments(id) on delete cascade,
        app_id text not null check (app_id ~ '^app_[0-9a-f-]{36}$'),
        app_key text not null unique check (app_key ~ '^[a-z0-9]{16,48}$'),
        name text not null check (length(name) between 1 and 160),
        state text not null check (state in ('deploying', 'running', 'stopped', 'failed')),
        source_version integer not null check (source_version >= 1),
        source_sha256 text not null check (source_sha256 ~ '^[0-9a-f]{64}$'),
        start_command text not null check (length(start_command) between 1 and 16384),
        persistent_data boolean not null default false,
        env_keys jsonb not null default '[]'::jsonb,
        sealed_env text,
        sealed_edge_secret text not null,
        sealed_share_secret text not null,
        image_ref text,
        runtime_app_name text,
        runtime_machine_id text,
        runtime_volume_id text,
        runtime_upstream_url text,
        operation_lease_id text,
        operation_lease_expires_at timestamptz,
        last_error text,
        deployed_at timestamptz,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        unique (deployment_id, app_id)
      )
    `.execute(database);

    await sql`
      create index if not exists hosted_apps_owner_idx
      on public.hosted_apps (owner_account_id, created_at desc)
    `.execute(database);

    await sql`
      create index if not exists hosted_apps_deployment_idx
      on public.hosted_apps (deployment_id, updated_at desc)
    `.execute(database);

    await sql`
      create table if not exists public.hosted_app_access (
        access_id uuid primary key,
        hosted_app_id text not null references public.hosted_apps(id) on delete cascade,
        created_at timestamptz not null default now(),
        expires_at timestamptz,
        revoked_at timestamptz,
        last_used_at timestamptz
      )
    `.execute(database);

    await sql`
      create index if not exists hosted_app_access_live_idx
      on public.hosted_app_access (hosted_app_id, created_at desc)
      where revoked_at is null
    `.execute(database);
  },
};

/**
 * A cloud copy's record keeps what is live apart from the deploy in progress and the last
 * deploy that failed, so a failure never makes a working copy look broken and an update in
 * progress never makes a broken one look live. The live columns (image, source, start command,
 * upstream, deployed_at) are set together and only once a deploy answered a request; a record
 * with nothing live yet has them null. There is no stopped state: an idle copy sleeps and wakes
 * on its next request.
 *
 * Expand-only for rolling Control Plane deploys: `state` stays populated until a later contract
 * migration drops it, so older replicas serving traffic during rollout continue to function.
 */
export const hostedAppOperationsMigration: Migration = {
  async up(database) {
    await sql`
      alter table public.hosted_apps
        alter column state set default 'stopped',
        alter column source_version drop not null,
        alter column source_sha256 drop not null,
        alter column start_command drop not null,
        add column if not exists operation_stage text
          check (operation_stage in ('building', 'starting', 'checking')),
        add column if not exists operation_source_version integer check (operation_source_version >= 1),
        add column if not exists operation_started_at timestamptz,
        add column if not exists failure_stage text
          check (failure_stage in ('building', 'starting', 'checking')),
        add column if not exists failure_source_version integer check (failure_source_version >= 1),
        add column if not exists failed_at timestamptz
    `.execute(database);
    // Previously stopped apps must stay unserved: revoke their links before clearing live columns
    // so Fly autostart can never wake a stopped copy back up.
    await sql`
      update public.hosted_app_access
      set revoked_at = now()
      where revoked_at is null
        and hosted_app_id in (select id from public.hosted_apps where state = 'stopped')
    `.execute(database);
    await sql`
      update public.hosted_apps
      set failure_stage = 'starting',
          failure_source_version = source_version,
          failed_at = updated_at,
          last_error = coalesce(last_error, 'Interrupted before it finished. Try again.')
      where state in ('failed', 'deploying') or last_error is not null
    `.execute(database);
    await sql`
      update public.hosted_apps
      set image_ref = null,
          source_version = null,
          source_sha256 = null,
          start_command = null,
          runtime_upstream_url = null,
          deployed_at = null
      where state <> 'running'
         or image_ref is null
         or runtime_upstream_url is null
         or deployed_at is null
    `.execute(database);
  },
};

/**
 * Hosted apps moved out of the GKE Account pod into the standalone `apps/hosted-apps`
 * service (Fly.io + R2 + its own Postgres). Drops the retired Account-side tables cleanly.
 */
export const dropHostedAppsMigration: Migration = {
  async up(database) {
    await sql`
      do $$
      begin
        if exists (select 1 from public.hosted_apps as app where to_jsonb(app)->>'publishing_migrated_at' is null) then
          raise exception 'Hosted apps must be migrated to the publishing service before dropping the Account tables';
        end if;
      end $$;
      drop table if exists public.hosted_app_access;
      drop table if exists public.hosted_apps;
    `.execute(database);
  },
};
