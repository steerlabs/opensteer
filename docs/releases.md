# Builds and releases

The [release workflow](../.github/workflows/release.yml) builds Insider from a
passing commit on `main`. Account deploys before Insider publication. Stable
rebuilds a selected Insider from the same source and uses the `publish` environment
for approval. The [desktop](../apps/desktop/README.md) and [mobile](../apps/mobile/README.md)
guides cover local builds and App Store preparation.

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
