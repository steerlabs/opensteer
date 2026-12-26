# CASA review and recovery

For the [Workspace data flow](casa-architecture.md), Desktop stores the credential
key using the OS keystore. Standalone Homes read it from `OPENSTEER_CREDENTIAL_KEY_PATH`.
A Personal database snapshot excludes the key. Recovery needs the original key
and access to its store.

## Restore a Personal database

1. Stop Opensteer and PostgreSQL, and keep Opensteer closed until the last step, also
   at login. The only exception is step 3.
2. On a desktop, copy the snapshot you chose out of `snapshots`: its whole folder, with
   `snapshot.json`. Opensteer keeps only the newest three there, and deletes the oldest
   whenever it takes another, also when it finishes an upgrade in step 3. Check the copy
   before anything is started again: `diff -r` finds no difference, `snapshot.json` can be
   read, and `postgres/PG_VERSION` is its `fromRelease.postgresMajor`. From here on use
   only this copy.
3. On a desktop, look for `postgres-upgrade.journal.json` and `postgres-upgrade-work`
   beside the data directory (`postgres`). If either is there, a PostgreSQL upgrade is
   unfinished: move nothing. If the journal is missing or can't be read, keep the whole
   folder as it is and ask for help. Otherwise start once the app version that began it,
   `toRelease` in the journal, and never an older one, which can delete the journal without
   finishing. Then stop Opensteer and PostgreSQL again and check that both are gone. If
   they are not, keep the whole folder as it is and ask for help. Never delete them
   yourself to go on: the next start would put the database of that upgrade in place of
   the one you restore, or refuse to start.
4. Set the current data directory aside, and on a desktop a copy of
   `personal-deployment.v1.json` with it, both outside `snapshots`. The two belong
   together: to go back, put both back. Work done since the snapshot stays only there.
   Leave the key store intact.
5. Restore the data directory from a copy of the snapshot, on a desktop the one from
   step 2. Plugin files and browser storage are
   [not in it](../releases.md#personal-database-snapshots). Use the PostgreSQL major
   version it was made with, on a desktop `fromRelease.postgresMajor`.
6. Check for `opensteer-oauth-restore-required` in the restored data directory.
   For older copies without it, create that file. Start only the restored PostgreSQL
   cluster on a private local endpoint.
7. Set `RESTORE_DB` to the restored database, export its password as `PGPASSWORD`, and
   check that you can connect. Then run the [OAuth reset](../../scripts/security/reset-restored-personal-oauth.sql)
   from the repository root, as a PostgreSQL superuser such as the cluster's own
   `opensteer` role. The Home must be stopped: the reset refuses to run while anything
   else is connected to that database.

   It ends every plugin's OAuth sign-in, finished or not, and keeps the accounts
   themselves. API keys and the client secrets of saved OAuth apps are kept on purpose.
   Replace them at the service if they may have leaked. A Home that has never used
   the plugin engine has no plugin accounts, and the reset says so. On any error,
   such as a missing table, it changes nothing.

   ```sh
   psql -X --no-password --set=ON_ERROR_STOP=1 --dbname "$RESTORE_DB" \
     --file scripts/security/reset-restored-personal-oauth.sql
   ```

8. Stop PostgreSQL. If the reset failed, leave the marker in place and keep the Home
   offline.
9. On a desktop, tell the Home which release its database is from again. Otherwise the
   older app refuses to start it, as its version would move backward. In
   `personal-deployment.v1.json`, replace `release` with the whole `fromRelease` object
   from your copy's `snapshot.json` and change nothing else. Never name an earlier
   release beside a database that a later one has upgraded. Check that `PG_VERSION` in
   the restored data directory is `fromRelease.postgresMajor`.
10. Only now remove the marker from the restored cluster. Start the app version that
    `fromRelease` names, or a later one that still upgrades its PostgreSQL version. Confirm
    that OAuth accounts require reconnection: they are still listed, and a plugin that uses
    one reports that it needs to reconnect.

## Review evidence

The [readiness check](../../scripts/security/casa-readiness-check.mjs) and
[snapshot test](../../apps/desktop/scripts/personal-database-snapshot-journey.ts)
cover repository checks and restore behavior. Record the assessed release and
images, OAuth projects and scopes, deployment and recovery evidence, and lab
results for the review.
