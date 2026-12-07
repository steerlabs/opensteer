export const tabPreviewsMigrationName = "0148_tab_previews";

/**
 * Adds content-addressed preview pointer columns to `personal_tabs`.
 *
 * Thumbnail bytes live on the Host data volume (never in SQL), while Postgres stores only the
 * lightweight `(preview_ref, preview_width, preview_height)` pointer synced via `host.tabs`.
 */
export const TAB_PREVIEWS_SQL = `
alter table personal_tabs
  add column if not exists preview_ref text,
  add column if not exists preview_width integer,
  add column if not exists preview_height integer;

alter table personal_tabs
  drop constraint if exists personal_tabs_preview_check;

alter table personal_tabs
  add constraint personal_tabs_preview_check check (
    (preview_ref is null and preview_width is null and preview_height is null)
    or (
      preview_ref is not null
      and char_length(preview_ref) between 1 and 128
      and preview_width between 1 and 1024
      and preview_height between 1 and 1280
    )
  );
`;
