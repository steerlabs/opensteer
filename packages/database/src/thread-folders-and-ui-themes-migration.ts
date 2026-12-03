export const threadFoldersAndUiThemesMigrationName = "0140_thread_folders_and_ui_themes";

/**
 * Adds optional per-thread working folder (`threads.folder`) and resolved UI theme state
 * (`agent_home_settings.ui_theme`, `ui_theme_error`, `available_themes`). Additive and
 * nullable so an older Host running against this migrated database ignores the new columns.
 */
export const THREAD_FOLDERS_AND_UI_THEMES_SQL = `
alter table threads
  add column if not exists folder text
  check (folder is null or (octet_length(folder) between 1 and 1024 and btrim(folder) <> ''));

alter table agent_home_settings
  add column if not exists ui_theme jsonb,
  add column if not exists ui_theme_error jsonb,
  add column if not exists available_themes jsonb,
  add column if not exists ui_theme_approved_css_revision text;
`;
