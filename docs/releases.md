# Builds and releases

The [release workflow](../.github/workflows/release.yml) builds Insider from a
passing commit on `main`. Account deploys before Insider publication. Stable
rebuilds a selected Insider from the same source and uses the `publish` environment
for approval. The [desktop](../apps/desktop/README.md) and [mobile](../apps/mobile/README.md)
guides cover local builds and App Store preparation.

## Cloud Home releases

[Cloud Home release](../.github/workflows/home-release.yml) starts a Home build as main CI starts.
Only one runs at a time. GitHub keeps one waiting run. On completion of CI the workflow
selects the newest green first-parent commit, so a late result cannot move the Home list
backwards. The build checks the exact commit's push CI and its `Check` job before it pushes
any images. A failed or cancelled push check stops the build before upload and signing.
A new green completion can recover a cancelled build. Older Mac apps read only ten releases.
After eight Homes at or above the latest Beta version, further Homes wait for another Beta.
That leaves space for the app and one other release on the first page.

Only Desktop release deploys Account. For an early Home, ten uncached `/healthz` responses
must agree on the public Account commit in `Opensteer-Source-Revision`. The workflow compares
the [Home clients](../.github/scripts/home-account-clients.json), protocol schemas, signed
documents and installer calls with that commit. It checks again before publication. These
samples can detect a mixed rollout but cannot prove that every replica answered.
A changed interface or inconclusive sample sends the Home through the ordinary path.
Desktop release completing wakes this workflow to build from the latest immutable,
launch-checked Insider, after Account rollout. A confirmed older Account blocks even this path.

A Home uses the same first-parent number as its source would have on desktop. Its prerelease
tag is `home-vX.Y.Z`. A desktop Beta has `vX.Y.Z-insider`. Desktop may batch commits while a Mac
is being signed, so some Home numbers never appear on desktop. Each updater reads only its
own tags. A Beta can include the already published Home for its exact source when available.
A Stable takes the Home its Beta included. Neither app waits for a Home build or signature.
Starting with this Beta, Account follows only signed `home-vX.Y.Z` lists. The desktop Beta's
own `release.json` is no longer signed. The desktop apps themselves are still signed.

The Home list names the installer and the Host, gateway and channel runtime images by digest.
The build tests those local images on a disposable Home before pushing them to
`ghcr.io/steerlabs/opensteer-home-*` and reading them back without a login.
A migration, startup, data or gateway failure gets a signed verdict so Account holds that
version. Its images stay local. An image loading or setup failure, or a timeout at any step,
stops the job before signing or publication. Check the failed step in the log before retrying
the same version, especially if migration or startup timed out.

Only the isolated `sign` job in `release.yml` on main signs the SHA-256 of the Home's
`release.json`. It has no checkout, install or environment. Once Account is ready, the
publisher verifies `release.json.sigstore.json` with Account's own verifier and checks every
draft asset against the files from this run. A cancellation can leave staged images or a
private draft. A rerun for the same commit can finish the draft. It cannot replace a published
release. To freeze automatic releases, disable both **Desktop release** and **Cloud Home release**
and check for runs already in progress.

**How a release reaches Cloud Computers.** Account looks for a newer Home release on startup and every 30 seconds.
Each managed Home checks once a minute at its own fixed offset and catches up after downtime. Older Homes
take this change on their previous hourly schedule. Self-hosted Homes still check hourly.

When a managed Home is already up to date it sends the last answer's ETag on scheduled checks for up to
an hour. Account authenticates every check and can reuse its release decision for one second to answer
“unchanged” without a body. Just before switching, a managed Home asks for a fresh, full answer. If the
release changed or Account cannot confirm it, the running Home stays up. A hold after that final check
cannot cancel a switch already underway.

**Staging a pinned update with following off.** Keep `OPENSTEER_CLOUD_COMPUTER_RELEASE_JSON` on the current
build. Leave `OPENSTEER_CLOUD_COMPUTER_RESTORE_READ_JSON` unset. Set
`OPENSTEER_CLOUD_COMPUTER_PINNED_RESTORE_READ_JSON` to the database step and PostgreSQL image already
checked for restore, using the fields `database` and `postgres`. Set
`OPENSTEER_CLOUD_COMPUTER_FIRST_RELEASE_JSON` to an object with three fields.

- `computerIds` lists the existing practice computers. Start with one. They all get the offer together.
- `release` is the newer build in the same format as the common pin.
- `restore` is that build's restore requirement, with `database` and `postgres` from its release.

An incomplete configuration or incompatible restore prevents the new Account copy from starting.
If any listed Home is missing, has not completed boot, or runs its own browser and the staged build
cannot run one, the whole list stays on the common offer. Each Home still requires a compatible build.
Check `home-releases` for the common and first offers and each version's `wentBack`. Wait for all Account
copies to agree. During replacement a Home may see the previous offer and wait for its next poll.

Leave these settings in place until the practice update has finished and the rollout checks have passed.
No timer promotes the build. To promote it, set the common pin to the identical `release` and remove
the first pin in the same settings change. To withdraw it, remove only the first pin.
A hold on the first pin also returns its computers to the common offer. A Home already running the
newer version keeps it. New computers always start on the common pin in this mode.

Account chooses the highest eligible Home number, even when two builds finish out of order.
It keeps the last good version unless all of these checks pass.

- The signature proves the Home tag, version, image and installer digests and a successful trial.
- Account's own restore was read up to this Home: `home.restore` in `release.json` names its newest migration and its
  PostgreSQL, and `OPENSTEER_CLOUD_COMPUTER_RESTORE_READ_JSON` says how far somebody read. Without that setting Account
  follows nothing and gives out `OPENSTEER_CLOUD_COMPUTER_RELEASE_JSON`. A release already named is compared again
  whenever one is given out, so changing the setting also counts for those.
- Its images can be fetched without a login.

`cloud-computer-operator-main.js home-releases` shows what is given out and why a release is not.
`home-release-hold <x.y.z> <reason>` stops a bad one for every Home that does not run it yet, also when it is the one in
the settings. The last good release is given out instead, or none, and then a new Cloud Computer waits. After 15 minutes,
as with any paid order, one that has never started is cancelled and refunded; one that is to take over an Opensteer, or
was given, tells its owner to contact support. Nothing ever goes back by itself.

Two different Cloud Computers whose update fails hold the release they were given in the same way, also the one in the
settings. No single one can, whatever reason it gives: its word is all there is, and a held release also keeps a security
fix from everybody. The operator is told of the first one, and whether it may still be down. `home-releases` shows it as
`wentBack`, and the release can be held by hand at once. A Home too old to give a reason counts too. What was one
computer's own trouble, such as a full disk, does not: that Home reports `update.failed`. A Home that has not been able to
try a release on a copy of its database for a day says why, and the operator is told. `home-release-unhold <x.y.z>`
gives the release out again, and no old report counts against it. Another build of the same number in the settings is
another release.

## Keeping devices in sync

Cloud Homes, desktop and phone updates can arrive in any order. A Mac can keep opening
a newer cloud Home. They use the highest API version both speak and the app shows only
features it knows. The desktop updater offers a new app only once its own build is published. Every release, including
a rollback or Expo update, must support [API 81](../packages/deployment-authority/src/released-api.ts).
That includes a phone that has never downloaded an Expo update.

API 80 is retired for new releases, with everything before it. A Home still answers
an app that stops there (`minimumServedApiVersion`): calls retired since read as one missing
feature, and that app can't replace what an agent may use. A custom interface that stops there
gives way to Standard. A new app can't open a Home that
stops there, and says so with an **Update Opensteer** button. The audit below lists
the published copies that stop at a retired API and does not fail on them. A
candidate that stops there is refused, so a rollback goes no further back than the
first API 81 release.

Keep both API numbers unchanged for routine changes.

- Preserve each existing field's type and meaning. Add an optional field where
  older readers ignore unknown fields. For example, keep the old boolean when
  adding a mode with three settings.
- Gate new commands and RPCs with [Host capabilities](../packages/protocol/src/host-api.ts).
  Hide the feature on older Homes. Send new event types only to clients that
  opted in. A new kind of `host.changes` row needs no opt-in: apps leave out
  rows they cannot read. Raise `personalCacheFormat` with it, so an app that left
  some out reads its state again once it updates. Group related features that ship together. Descriptors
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
Changing a store listing alone never retires an API. Raise `minimumServedApiVersion` in a
pull request of its own, once the published apps have moved on. A field a Home stops
sending is removed: delete it from the schema, so the test can say whom that breaks.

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

A phone Beta installs itself. Its candidate is refused until the newest published desktop Beta serves
an API it can open. After retiring an API, publish the desktop Beta, then run the iOS workflow with
`build-beta`. Get the App Store build approved before promoting the desktop to Stable, and release
both together.

The supported surfaces are `cloud-home`, `desktop-stable`, `desktop-beta`, `ios-app-store`,
`ios-testflight`, `android-stable` and `android-beta`.

## Account service

The `account` job runs after the Insider draft and requires that commit or a newer one
to be serving before Insider publication. A manual Insider run also deploys Account when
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

## Mac plugins

Calendar, Contacts, Messages and Reminders are signed apps of their own, which the catalog serves
and Opensteer installs. Each answers only Opensteer, from the version that
[`minimumDesktopVersion`](../packages/mac-plugin-kit/Sources/MacPluginKit/PluginAppIdentity.swift)
names: 0.2.99, the first whose packaged app takes no source-build setting. Never lower it. When it
has to go up, raise each app's build number too. A signed test build is held to the same number: give
the test Opensteer a version at least as high.

To ship a change to one of these apps:

1. Raise its build number and merge that to `main`.
2. Run the [Mac plugins workflow](../.github/workflows/mac-plugins.yml), which signs the apps and has
   Apple notarize them.
3. Give its artifact to `pnpm plugins:lock --artifacts` and `pnpm catalog:snapshot --artifacts`, as
   [Plugins](../plugins/README.md) says, and publish that catalog.
4. Merge the new lock. The release that carries it downloads each app from the catalog and checks
   Apple's ticket on it.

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

Migrations 0074 to 0076 change how a Cloud Computer gets its browser, who may
buy one and what stays when Opensteer leaves it. Ordinary sign-in and sign-out
work with both versions side by side. A replica of an earlier version records no
browser sign-in for an app, sells to people without an invitation and cannot read
a new browser exit. After this release, wait until no earlier replica is left.
Only then import a browser exit, open sales or admit a new Home.
