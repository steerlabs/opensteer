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
  If no TestFlight build has the commit's fingerprint, the release builds one and uploads it first.
  It then publishes the update to `beta`. Merges that land while a beta release runs ship together
  in the next one, from main's newest commit whose CI passed. To force a TestFlight build, run the
  workflow with `build-beta`.
- **Stable (App Store, EAS channel `stable`).** Only when you run the workflow with
  `promote-stable` (the newest beta, or the `beta_version` you name), and only after a reviewer of
  the `mobile-stable` environment approves. Stable then gets the beta's exact update group,
  republished unchanged: what testers ran is what stable users run. If no App Store build has that
  fingerprint, the release first builds one and uploads it, and you submit it for App Review.
  `store_build` forces that build, for example after App Review rejects one. Promoting an older
  beta rolls stable back; every approved promotion republishes, even a beta stable had before.

Who gets an update and which binaries can run it are kept apart. The channel decides who gets it:
EAS writes the profile's channel into each build. The fingerprint decides which binaries can run it,
and the channel is not part of it. So the beta and stable builds of a commit share one fingerprint,
and a promotion is a republish, not a rebuild. Both tracks build from one `eas.json` profile
(`store`), so they differ only in channel. The release names every variable it decided, and
`app.config.ts` refuses a build or update in which a variable from the EAS environment differs.

Versions come from the commit (`0.1.N`, `scripts/release-version.cjs`); EAS counts build numbers.
`eas build --local` builds are not listed by EAS, so git tags record what shipped. Each tag points
at its commit:

- `mobile-ios-build/<track>/<version>/<fingerprint>`: a binary uploaded to App Store Connect.
- `mobile-ios-update/<track>/<version>/<fingerprint>/<group>`: an update group published to the
  track.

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
   bundle ID. Create a TestFlight group for testers.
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
