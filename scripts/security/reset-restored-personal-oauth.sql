-- Run against an isolated restored Personal PostgreSQL database before the Host can start.
-- Existing OAuth accounts remain visible and must reconnect. Other credential types are untouched.
-- Any error leaves the database as it was: keep the Home offline.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
DO $recovery$
DECLARE
  clients text;
  missing text;
BEGIN
  IF (pg_catalog.pg_stat_file('opensteer-oauth-restore-required', true)).isdir IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'OAuth recovery requires a restore marker in the target PostgreSQL data directory';
  END IF;

  -- A running Home could save a new token afterwards. A session whose kind this role may not see counts.
  SELECT string_agg(format('%s (process %s)', coalesce(nullif(application_name, ''), 'unnamed'), pid), ', ')
    INTO clients
    FROM pg_catalog.pg_stat_activity
   WHERE datname = current_database()
     AND pid <> pg_backend_pid()
     AND coalesce(backend_type, 'client backend') = 'client backend';
  IF clients IS NOT NULL THEN
    RAISE EXCEPTION 'OAuth recovery requires the only connection to this database. Also connected: %', clients;
  END IF;

  SELECT string_agg(name, ', ') INTO missing
    FROM unnest(ARRAY['public.integration_auth_attempts', 'public.plugin_oauth_records']) AS name
   WHERE to_regclass(name) IS NULL;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'The restored database requires manual OAuth recovery: it has no %', missing;
  END IF;
  DELETE FROM public.integration_auth_attempts;
  -- This record is a date, not a sign-in: saved OAuth apps from before it use their older callback address.
  DELETE FROM public.plugin_oauth_records WHERE id <> 'own-app-address';

  -- The plugin engine creates its schema when it first runs, which a Home without plugins never needs.
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_class
     WHERE relkind = 'r'
       AND (relnamespace = to_regnamespace('plugin_engine') OR starts_with(relname, 'plugin_engine_'))
  ) THEN
    RAISE NOTICE 'This Home has never used the plugin engine, so it has no plugin accounts to reset';
    RETURN;
  END IF;

  SELECT string_agg(name, ', ') INTO missing
    FROM unnest(ARRAY[
      'plugin_engine.plugin_engine_accounts',
      'plugin_engine.plugin_engine_oauth_grants',
      'plugin_engine.plugin_engine_oauth_attempts',
      'plugin_engine.plugin_engine_account_connections',
      'plugin_engine.opensteer_oauth_connections'
    ]) AS name
   WHERE to_regclass(name) IS NULL;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'The restored database requires manual OAuth recovery: it has no %', missing;
  END IF;
  UPDATE plugin_engine.plugin_engine_accounts AS account
     SET encrypted_credentials = ''::bytea
    FROM plugin_engine.plugin_engine_oauth_grants AS grant_row
   WHERE grant_row.id = account.id;
  DELETE FROM plugin_engine.plugin_engine_oauth_grants;
  DELETE FROM plugin_engine.plugin_engine_oauth_attempts;
  DELETE FROM plugin_engine.plugin_engine_account_connections;
  DELETE FROM plugin_engine.opensteer_oauth_connections;
END
$recovery$;
COMMIT;
