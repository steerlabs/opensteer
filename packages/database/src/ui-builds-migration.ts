export const uiBuildsMigrationName = "0148_ui_builds_contract";

export const UI_BUILDS_SQL = `
alter table agent_home_settings
  drop column ui_theme,
  drop column ui_theme_error,
  drop column available_themes,
  drop column ui_theme_approved_css_revision;
update agent_home_settings set settings = settings - 'theme' where settings ? 'theme';

create table ui_builds (
  build_id text primary key,
  platform text not null check (platform in ('web', 'mobile')),
  created_at timestamptz not null,
  host_api_version integer not null,
  files jsonb not null,
  size_bytes integer not null,
  author jsonb not null,
  runtime_versions jsonb,
  active boolean not null default false
);
create index ui_builds_platform_created on ui_builds (platform, created_at desc, build_id desc);
create unique index ui_builds_active_platform on ui_builds (platform) where active;
`;
