# Releases

The [release workflow](../.github/workflows/release.yml) and each script's `--help` describe the
steps. This page covers what they can't check.

## Keeping devices in sync

Desktop and phones update in any order, so every release must work with
[API 80](../packages/deployment-authority/src/released-api.ts). Tests and CI check the wire
format. They can't check that:

- An existing field keeps its meaning.
- A feature is hidden on Homes that don't advertise it, and new event types go only to clients
  that opted in.
- `personalCacheFormat` rises with each new kind of `host.changes` row.
- An old protocol is retired in a later release than the one that replaces it, after testing
  both update orders and rollback.

## Account

- An Insider run deploys Account even when `publish` is false.
- Re-running an older job can't roll Account back. After a migration, ship a fix forward. Never
  delete migration records to make an old image start.
- Turn on a private provider only after the same release is healthy without it.
- `OPENSTEER_ACCOUNT_COOKIE_STAGE` goes `prepare`, `move`, `only-new`, never skipping one. Wait for
  every replica before each step, and stay in `move` for 30 days after the last old cookie was
  written. Once a sibling site relies on `only-new`, never go back or unset it: unset means `prepare`.

## Signing

Mac builds need a Developer ID Application certificate and notarization. Passwords also needs a
provisioning profile for `<teamId>.com.opensteer.passwords` in
`OPENSTEER_PASSWORDS_PROVISIONING_PROFILE`. Agent Phone updates need the original Android signing
key.

## Personal database snapshots

Before a desktop migration, Opensteer copies the stopped PostgreSQL data and keeps the newest
three copies. After the first conversion, an update continues even if the copy fails. To go back,
follow the [restore steps](security/casa-key-custody-and-verification.md#restore-a-personal-database).

A snapshot leaves out browser storage and the credential key. For a full plugin backup, stop the
deployment and copy PostgreSQL, the Host `plugins` directory and the credential key together.
