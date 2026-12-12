# CASA review and recovery

For the [Workspace data flow](casa-architecture.md), Desktop stores the credential
key using the OS keystore. Standalone Homes read it from `OPENSTEER_CREDENTIAL_KEY_PATH`.
A Personal database snapshot excludes the key. Recovery needs the original key
and access to its store.

## Restore a Personal database

1. Stop Opensteer and PostgreSQL. Keep the current data directory aside and restore
   the snapshot with a compatible PostgreSQL version. Leave the key store intact.
2. Check for `opensteer-oauth-restore-required` in the restored data directory.
   For older copies without it, create that file. Start only the restored PostgreSQL
   cluster on a private local endpoint.
3. Set `RESTORE_DB` to the restored database and run the [OAuth reset](../../scripts/security/reset-restored-personal-oauth.sql)
   from the repository root. This preserves other credential types.

   ```sh
   psql -X --no-password --set=ON_ERROR_STOP=1 --dbname "$RESTORE_DB" \
     --file scripts/security/reset-restored-personal-oauth.sql
   ```

4. Stop PostgreSQL. If the reset failed, leave the marker in place and keep the
   Home offline. On success, remove the marker from the restored cluster, start
   the compatible app and confirm that OAuth accounts require reconnection.

## Review evidence

The [readiness check](../../scripts/security/casa-readiness-check.mjs) and
[snapshot test](../../apps/desktop/scripts/personal-database-snapshot-journey.ts)
cover repository checks and restore behavior. Record the assessed release and
images, OAuth projects and scopes, deployment and recovery evidence, and lab
results for the review.
