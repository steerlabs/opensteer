# CASA review and recovery

Account [exchanges Google's sign-in codes](../../apps/control-plane/src/auth/hosted-oauth-broker-service.ts)
and hands the result to the person's Home, which stores the grant encrypted. Completed Workspace
results are [cleared after 30 days](../../apps/host/src/plugins/plugin-executions.ts) by default.

Desktop keeps the credential key in the OS keystore. Standalone Homes read it from
`OPENSTEER_CREDENTIAL_KEY_PATH`. Database snapshots exclude the key, so recovery needs the original.

## Restore a Personal database

1. Quit Opensteer so PostgreSQL stops. Rename the PostgreSQL data directory to keep it, and copy
   `snapshots/<name>/postgres` from the deployment's folder into its place. Leave the key store alone.
2. Make sure `opensteer-oauth-restore-required` exists in the restored directory, creating it for
   older copies. Start only that PostgreSQL, on a private local endpoint.
3. Set `RESTORE_DB` to the restored database and clear its OAuth grants from the repository root.

   ```sh
   psql -X --no-password --set=ON_ERROR_STOP=1 --dbname "$RESTORE_DB" \
     --file scripts/security/reset-restored-personal-oauth.sql
   ```

4. Stop PostgreSQL. If the reset failed, leave the marker in place and keep the Home offline.
5. Remove the marker. In the Personal deployment manifest, set `release` to `fromRelease` from the
   snapshot's `snapshot.json`. Without this, the older app refuses to start.
6. Start that older version and confirm that OAuth accounts ask to reconnect.

## Review evidence

Run the [readiness check](../../scripts/security/casa-readiness-check.mjs) and
[snapshot test](../../apps/desktop/scripts/personal-database-snapshot-journey.ts). Record the
release, images, OAuth projects and scopes, and lab results with the review.
