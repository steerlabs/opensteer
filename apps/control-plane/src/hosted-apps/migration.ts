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
