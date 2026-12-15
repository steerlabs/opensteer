# Builds and releases

The [release workflow](../.github/workflows/release.yml) builds Insider from a
passing commit on `main`. Account deploys before Insider publication. Stable
rebuilds a selected Insider from the same source and uses the `publish` environment
for approval. The [desktop](../apps/desktop/README.md) and [mobile](../apps/mobile/README.md)
guides cover local builds and App Store preparation.

## Account service

The `account` job deploys the public Account build for the selected Insider
commit before publication. A manual Insider run also deploys Account when
`publish` is false. Use an isolated environment for a rehearsal. A customer
running a local Home never needs this release configuration.

A managed service can opt into the [workspace provider interface](../apps/control-plane/src/cloud-computers/workspace-provider.ts).
Only the protected Account environment supplies `ACCOUNT_EXTENSION_CONFIG`.
With this setting absent there is no module, provider mount or private package
dependency. When configured, a digest-pinned init container stages one module
on a read-only mount for Account. Account loads it after public migrations.
The provider owns its settings, fleet integration and additional tables.
If it distributes an artifact, the release can pin its project, SHA-256,
source revision and version as a group. Keep download links and credentials
out of the manifest. These optional pins have no effect on local builds.

For first activation, deploy the selected public Account without a provider.
Verify that all replicas have the intended image and are ready. Then run the
same release with the provider enabled. A failed activation can return to a
working Account that understands the new database schema.

The release checks the provider's version, baseline commit, digest, image role
and secret references. A public descendant can reuse the same reviewed
provider while its interface remains compatible. The job refuses to drop a
live extension. Retain its key and each versioned mount during an upgrade.
See [runtime version changes](../deploy/account/oauth.md). Fix incompatible
changes in a new release. Re-running an older job cannot roll Account back.

If rollout fails, inspect the reported recovery status. The deployer can
restore a previously healthy revision when the migration files are unchanged
and the failed revision still matches the release. It also waits for that
recovery to become ready. A migration can commit before startup fails.
Earlier binaries may refuse the newer migration history. Keep healthy
replicas serving, deploy a compatible fix and verify sign-in. Do not delete
migration records to make an old image start.

## Signing

The release owner manages signing in the `release` environment. Mac distribution
uses a Developer ID Application certificate, notarization and stapling. The
Passwords helper also needs a Developer ID provisioning profile for
`<teamId>.com.opensteer.passwords` in `OPENSTEER_PASSWORDS_PROVISIONING_PROFILE`.
Agent Phone updates require the original Android signing identity.

Physical devices are needed to verify Mac permission prompts, iPhone trust and
reconnection, and Android recovery after reboot.

## Personal database snapshots

Before a desktop migration, Opensteer [copies the stopped PostgreSQL cluster](../apps/desktop/src/supervisor/personal-database-snapshot.ts).
Browser storage is separate. To roll back, follow the [offline restore procedure](security/casa-key-custody-and-verification.md#restore-a-personal-database)
with a compatible app version. A newer version can run the migration again.

For a full plugin backup, stop the deployment and capture PostgreSQL, the entire
Host `plugins` directory including SQLite journals, and the matching credential
key. Restore the same set before restarting.

## Account migrations

Old and new versions can run together during a rollout. Account and Host refuse
databases with unknown migrations. Recovery after a migration requires a forward
fix or the previous image with its matching database snapshot.
