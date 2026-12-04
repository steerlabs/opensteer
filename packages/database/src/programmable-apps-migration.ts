export const programmableAppsMigrationName = "0139_programmable_apps";

/**
 * Adds static multi-file bundles (`app_versions.bundle`), per-version Opensteer API grants
 * (`app_versions.api_access`), active-version pointer for static rollback (`apps.active_version`,
 * pinned to `apps.active_version_base` so an older Host bumping `latest_version` cleanly supersedes
 * an earlier rollback pin), per-app cross-device KV (`app_kv`), and swappable UI surface bindings
 * (`ui_surfaces`). Additive: an older Host ignores the new columns and tables, and bundle blobs
 * live under a dedicated subdirectory (`apps/blobs/`) so older Host startup GC never sweeps them.
 */
export const PROGRAMMABLE_APPS_SQL = `
alter table apps
  add column if not exists active_version integer
  check (active_version is null or active_version >= 1),
  add column if not exists active_version_base integer
  check (active_version_base is null or active_version_base >= 1);

alter table app_versions
  add column if not exists bundle jsonb,
  add column if not exists api_access text
  check (api_access is null or api_access in ('read', 'read-write')),
  add column if not exists pruned_at timestamptz;

create table if not exists app_kv (
  app_id text not null references apps(id) on delete cascade,
  key text not null check (char_length(key) between 1 and 200),
  value jsonb not null,
  size_bytes integer not null check (size_bytes >= 0),
  updated_at timestamptz not null default now(),
  primary key (app_id, key)
);

create table if not exists ui_surfaces (
  owner_id text not null references users(id) on delete cascade,
  slot text not null check (slot in ('home', 'sidebar')),
  app_id text not null references apps(id) on delete cascade,
  updated_at timestamptz not null default now(),
  primary key (owner_id, slot)
);

create index if not exists ui_surfaces_app_idx on ui_surfaces(app_id);
`;
