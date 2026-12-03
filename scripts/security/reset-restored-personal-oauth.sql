-- Run against an isolated restored Personal PostgreSQL database before the Host can start.
-- Existing OAuth accounts remain visible and must reconnect. Other credential types are untouched.
BEGIN;
DO $recovery$
BEGIN
  IF (pg_catalog.pg_stat_file('opensteer-oauth-restore-required', true)).isdir IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'OAuth recovery requires a restore marker in the target PostgreSQL data directory';
  END IF;
  IF to_regclass('public.plugin_engine_accounts') IS NOT NULL
     AND to_regclass('public.plugin_engine_oauth_grants') IS NULL THEN
    RAISE EXCEPTION 'The restored plugin account schema requires manual OAuth recovery';
  END IF;
  IF to_regclass('public.plugin_engine_oauth_grants') IS NOT NULL THEN
    UPDATE public.plugin_engine_accounts AS account
       SET encrypted_credentials = ''::bytea
      FROM public.plugin_engine_oauth_grants AS grant_row
     WHERE grant_row.id = account.id;
    DELETE FROM public.plugin_engine_oauth_grants;
    DELETE FROM public.plugin_engine_oauth_attempts;
    DELETE FROM public.plugin_engine_account_connections;
  END IF;
  IF to_regclass('public.plugin_oauth_records') IS NOT NULL THEN
    DELETE FROM public.plugin_oauth_records;
  END IF;
END
$recovery$;
COMMIT;
