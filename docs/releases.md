# Builds and releases

The [release workflow](../.github/workflows/release.yml) builds Insider from a
passing commit on `main`. Account deploys before Insider publication. Stable
rebuilds a selected Insider from the same source and uses the `publish` environment
for approval. The [desktop](../apps/desktop/README.md) and [mobile](../apps/mobile/README.md)
guides cover local builds and App Store preparation.

## Keeping devices in sync

Desktop and phone updates can arrive in either order. Every release, including
a rollback or Expo update, must support [API 80](../packages/deployment-authority/src/released-api.ts).
That includes a phone that has never downloaded an Expo update. Older API 67
builds need an app update to connect to an API 80 Home.

Keep both API numbers unchanged for routine changes.

- Preserve each existing field's type and meaning. Add an optional field where
  older readers ignore unknown fields. For example, keep the old boolean when
  adding a mode with three settings.
- Gate new commands and RPCs with [Host capabilities](../packages/protocol/src/host-api.ts).
  Hide the feature on older Homes. Send new event types only to clients that
  opted in. Group related features that ship together. API 80 descriptors
  accept at most 64 names. Older apps store at most 32 names they recognize.
- Record compatible wire changes in the same pull request. The test checks the
  previous contract before writing. CI also checks the base branch so refreshing
  the snapshot cannot hide a break.

```sh
OPENSTEER_UPDATE_PERSONAL_WIRE=1 pnpm exec vitest run packages/protocol/src/personal-wire.test.ts
```

For a necessary protocol change, first serve both versions and verify both
update orders and rollback. Retire the old version separately, after checking
active versions and the upgrade path for devices that missed the rollout.
Changing a store listing alone never retires an API.

Run the compatibility check from current main against the exact commit to ship.
It works offline. The scheduled audit uses release tags, GitHub and Apple's US
listing. It checks embedded builds separately from matching Expo updates.
For TestFlight, it checks each build within
[Apple's 90-day window](https://developer.apple.com/help/app-store-connect/test-a-beta-version/testflight-overview/)
and the last update published for each of those builds' native fingerprints.
It uses the tag date, falling back to the commit date for older lightweight tags.
Play tags record submissions. Verify rollout status in Play Console.

```sh
node .github/scripts/ci-released-api.mjs --candidate "$SURFACE" "$SHA"
node .github/scripts/ci-released-api.mjs --live
```

The supported surfaces are `desktop-stable`, `desktop-beta`, `ios-app-store`,
`ios-testflight`, `android-stable` and `android-beta`.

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
