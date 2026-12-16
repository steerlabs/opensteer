# @opensteer/mobile

The iPhone and Android clients need a custom Expo build. Everything in `EXPO_PUBLIC_*` is public.
Android push uses a private `google-services.json` from the Account’s Firebase project.

## App Store builds and OTA updates

Store builds turn on `expo-updates` with Expo's `fingerprint` runtime policy: the app checks for an
update on launch and applies it on the next one, never forcing a reload. An update reaches only
binaries whose native fingerprint matches its own. JavaScript changes ship as updates; a change to
a native module, config plugin, pod, permission or native dependency changes the fingerprint and
needs a new binary.

### Beta and stable

The iPhone app ships on two tracks of one App Store listing, run by
`.github/workflows/mobile-ios-release.yml` with `scripts/mobile-ios-release.ts`:

- **Beta (TestFlight, EAS channel `beta`).** Every main push whose CI succeeds and that changes what
  the app is built from (the app, the workspace packages it depends on, the lockfile and patches).
  If no distributed TestFlight build on the required SDK has the commit's fingerprint, the
  release reuses a matching upload or builds a new IPA. EAS Submit uploads it. A separate job
  verifies internal access in App Store Connect before publishing the update to `beta`.
  Merges that land while a beta release runs ship together
  in the next one, from main's newest commit whose CI passed. To force a TestFlight build, run the
  workflow with `build-beta`.
- **Stable (App Store, EAS channel `stable`).** Only when you run the workflow with
  `promote-stable` (the newest beta, or the `beta_version` you name), and only after a reviewer of
  the `mobile-stable` environment approves. Stable then gets the beta's exact update group,
  republished unchanged: what testers ran is what stable users run. If no App Store build on the
  required SDK has that fingerprint, the release first builds one and uploads it, and you submit it for App Review.
  `store_build` forces that build, for example after App Review rejects one. Promoting an older
  beta rolls stable back. If it needs a new binary, its checkout must support the current
  toolchain and IPA checks. For older checkouts, see Rolling back below.

Before a new store build, the workflow sets the iOS version to manual release through App Store
Connect. Its team key (`APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `APPLE_API_KEY_P8`) needs permission
to manage App Store versions. EAS uploads the IPA. When submitting for review in App Store Connect,
keep **Manually release this version** selected. After approval, from current main with all
tags fetched, run `node .github/scripts/ci-released-api.mjs --candidate ios-app-store <approved-commit-sha>`
before clicking **Release This Version**. The phone must support the
[oldest supported protocol](../../docs/releases.md#keeping-devices-in-sync) on its own.
The scheduled audit checks the App Store listing against the corresponding build and update tags.

Who gets an update and which binaries can run it are kept apart. The channel decides who gets it:
EAS writes the profile's channel into each build. The fingerprint decides which binaries can run it,
and the channel is not part of it. So the beta and stable builds of a commit share one fingerprint,
and a promotion is a republish, not a rebuild. Both tracks build from one `eas.json` profile
(`store`), so they differ only in channel. The release names every variable it decided, and
`app.config.ts` refuses a build or update in which a variable from the EAS environment differs.

Versions come from the commit (`0.1.N`, `scripts/release-version.cjs`); EAS counts build numbers.
`eas build --local` builds are not listed by EAS, so git tags record what shipped. Each tag points
at its commit:

- `mobile-ios-upload/sdk27/beta/<version>/<fingerprint>/<number>` records a confirmed upload.
- `mobile-ios-build/sdk27/<track>/<version>/<fingerprint>` records a beta verified for internal
  testing or a stable binary uploaded for App Review.
- `mobile-ios-update/<track>/<version>/<fingerprint>/<group>` records a published update group.

### Recovering a TestFlight release

Apple's processing email confirms that the upload finished. The `testflight` job checks the
exact iOS version and build number from the IPA. It waits for active internal testing and a
populated internal group. Apple normally gives `Internal Testers (Automatic)` access to all
builds. If distribution stalls, the job can assign the original `Internal Testers` group,
checking membership before each retry. It never assigns an external group.

If EAS loses its connection, Apple may still receive the queued upload. The job allows up to
an hour for a matching build uploaded since submission began. A normal verification takes at
most ten minutes. An invalid build, missing export compliance or a permissions error needs
attention in App Store Connect.

After resolving a distribution error, use **Re-run failed jobs** on the release run. The next
automatic beta with the same fingerprint can also reuse the recorded upload. The binary tags
stay on the original commit even if the update comes from a newer commit. Use `build-beta`
only when you need a replacement binary.

### Native compatibility

Both tracks use the default Xcode on GitHub's `xcode-27` runner. Before submission the release
checks the IPA for iOS SDK 27 or newer and both iPhone and iPad device families so iPhone Duo
can run unfolded. The SDK requirement is part of the build tag. Older or unqualified build tags
cannot suppress a new binary, even when no app files changed. Existing OTA runtimes stay valid.

Fingerprints are computed on the macOS runner that builds, because another OS fingerprints a commit
differently. Each built `.ipa` is checked before upload: its fingerprint, channel, update URL,
signing certificate, bundle ID and version must be the ones the release computed.

To see whether a local change needs a new binary, compare
`OPENSTEER_MOBILE_EAS_PROJECT_ID=<uuid> pnpm --filter @opensteer/mobile fingerprint:ios` with the
newest build tag. Fingerprints from another OS will not match.

### One-time setup

The workflow does nothing until the `MOBILE_EAS_PROJECT_ID` variable is set.

1. Run `eas init` in `apps/mobile`, then save the project UUID as the repository variable
   `MOBILE_EAS_PROJECT_ID`.
2. Run `OPENSTEER_MOBILE_EAS_PROJECT_ID=<uuid> eas credentials --platform ios`. Let EAS manage the
   distribution certificate and the provisioning profiles for the app and its notification service
   extension. Add an App Store Connect API key for EAS Submit.
3. Put the App Store Connect app's numeric Apple ID in `eas.json` as `submit.beta.ios.ascAppId` and
   `submit.stable.ios.ascAppId`.
4. Create an Expo robot access token and save it as the repository secret `EXPO_TOKEN`. Create the
   GitHub environment `mobile-stable` and give it required reviewers.
5. In App Store Connect, turn off Apple silicon Mac availability, because the desktop app shares the
   bundle ID. Create `Internal Testers (Automatic)` with automatic distribution enabled and
   add internal testers. Apple fixes this setting at group creation. Keep the original manual
   group `Internal Testers` for recovery. Leave `submit.beta.ios.groups` unset.
   In GitHub's `release` environment, allow main and configure `APPLE_API_KEY_ID`,
   `APPLE_API_ISSUER` and `APPLE_API_KEY_P8` for a team key with access to read builds, groups
   and tester relationships and to assign builds to internal groups. Only the verification
   step receives this key during a beta release.
6. Answer export compliance once in the app config (`ios.config.usesNonExemptEncryption`). Otherwise
   each TestFlight build waits for the question in App Store Connect.
7. Optional end-to-end update signing, decided before the first store build, because turning it on
   changes the fingerprint. Run
   `pnpm --filter @opensteer/mobile exec expo-updates codesigning:generate --key-output-directory <outside the repo> --certificate-output-directory certs --certificate-validity-duration-years 10 --certificate-common-name Opensteer`.
   Commit only the certificate, which this creates in the app's `certs` folder (the one folder
   where git keeps `.pem` files). Set the repository variable
   `MOBILE_UPDATES_CERTIFICATE_FILE` to its path relative to `apps/mobile` (such as
   `./certs/certificate.pem`), and the repository secret `MOBILE_UPDATES_PRIVATE_KEY` to the
   private key.

### Rolling back

Republish an earlier update group to the channel:
`eas update:republish --group <group> --destination-channel <beta|stable> --platform ios`. Groups
are in the update tags. To send a track back to the bundle inside its binary, use
`eas update:roll-back-to-embedded --channel <beta|stable> --runtime-version <fingerprint> --platform ios`.
Add `--private-key-path` when updates are signed.

A simulator cannot verify push delivery, system consent prompts or real keyboard behavior.

## Android Play releases and OTA updates

The **Mobile Android release** workflow ships `com.opensteer.mobile` from `main`. It builds signed
ARMv7 and ARM64 app bundles on Linux with JDK 21. EAS increments the shared Play version code.
The commit supplies the version name (`0.1.N`).

- **Beta** uses Play internal testing and EAS channel `beta`. After a successful main CI run,
  changes to mobile build inputs trigger a beta. Run `build-beta` to force a fresh AAB.
- **Stable** uses Play production and EAS channel `stable`. Dispatch `promote-stable` with the
  tested `beta_version` or leave it blank for the newest. Supply `beta_group` if that version has
  multiple groups. A reviewer of `mobile-stable` approves the promotion. The workflow republishes
  that exact Android group. Both Play tracks use `completed`, so approval can lead to a full
  production rollout once Play permits it.

The workflow compares the target fingerprint with the binary Play currently serves on that track
(the highest submitted `versionCode` on `stable` for production users, and the highest
`versionCode` across both `beta` and `stable` for internal testers, since Play serves testers
production builds with a higher version code). A match on the target track permits an OTA alone
unless you request a fresh build. Reverting a native change or superseding `beta` with a newer
`stable` AAB requires a new AAB with a higher version code. A track with only legacy build tags
gets a fresh build to establish its version code.

Before submission, the workflow verifies the signature, application ID, version, permissions,
exported OAuth callback, update metadata, matching ARM library sets and 16 KB alignment of
64-bit ELF segments and uncompressed libraries. Build tags record the verified version code in
`mobile-android-build/<track>/<version>/<versionCode>/<fingerprint>`.
Update tags use `mobile-android-update/<track>/<version>/<fingerprint>/<group>`. Protect both
namespaces against tag changes and deletion.

### One-time Android setup

1. Create the app in Play Console, enable Play App Signing and configure internal testers. From
   `apps/mobile`, export `OPENSTEER_MOBILE_EAS_PROJECT_ID=<uuid>` for the linked Expo project.
   Run `eas credentials --platform android` to provision the Android upload keystore in EAS.
   Back it up and use the same upload key for both profiles. To pin that key, set the optional
   GitHub secret `ANDROID_UPLOAD_CERT_SHA256` to the SHA-256 fingerprint of the **upload key
   certificate** in Play Console. Use 64 hex digits, optionally separated by colons. Play lists
   the app signing certificate separately.
2. Follow [Expo's Play submission guide](https://docs.expo.dev/submit/android/). Grant a Google
   service account access to this app's test and production releases. Add its key for **EAS Submit**
   through `eas credentials --platform android`. The workflow uses the EAS-managed key.
3. Set GitHub variable `MOBILE_EAS_PROJECT_ID` and secret `EXPO_TOKEN`. Configure required
   reviewers on the `mobile-stable` environment. For signed OTA, set the shared
   `MOBILE_UPDATES_CERTIFICATE_FILE` and `MOBILE_UPDATES_PRIVATE_KEY` pair as described above.
   Configure `beta` and `stable` in EAS before the first run. Each active channel must point
   unconditionally to one distinct branch. The workflow checks both mappings before publishing
   and verifies the tested Android group and runtime on the beta branch before a stable build.
4. For push, put the raw Firebase Android client JSON in secret `MOBILE_ANDROID_GOOGLE_SERVICES_JSON`.
   The runner writes it to a temporary file and sets `OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE`.
   For local builds set that variable to the absolute path of the same file outside the checkout.
   Missing configuration produces a warning and disables Android push. Malformed or mismatched
   configuration stops the release. Keep the Play service account key separate.
5. Google requires the first AAB upload through Play Console. Dispatch **Mobile Android release**
   with action `build-aab` on `main` (which builds and verifies the signed `beta` AAB on Linux and
   uploads it as a workflow artifact without submitting to Play), or build locally with
   `eas build --local --platform android --profile beta` using the same project, Firebase and
   public update certificate settings. Upload that AAB manually to internal testing. Complete the
   listing and Play declarations, then run `build-beta` to verify automated submission.
   Set repository variable `MOBILE_ANDROID_RELEASE_ENABLED=true` to enable automatic betas.
   This keeps an existing Expo project from starting Android uploads before Play setup.

To compare a checkout with the build tags, run
`OPENSTEER_MOBILE_EAS_PROJECT_ID=<uuid> pnpm --filter @opensteer/mobile fingerprint:android`
on Linux with the same Firebase and signing inputs. Runner OS and native dependencies matter.

### Android rollback

For stable, promote a known-good beta with the affected runtime fingerprint. For beta, run
`eas update:republish --group <group> --destination-channel beta --platform android`.
To restore the embedded bundle on a specific runtime, run
`eas update:roll-back-to-embedded --channel <beta|stable> --runtime-version <fingerprint> --platform android`.
Run these commands from `apps/mobile` with the project ID and, for signed updates, the public
certificate setting and `--private-key-path <pem>`. An OTA cannot replace native code. A native
regression requires a corrected AAB with a higher version code.
