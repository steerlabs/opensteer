# Mobile

The iPhone and Android apps need a custom Expo build. Everything in `EXPO_PUBLIC_*` is public.

The [iOS](../../.github/workflows/mobile-ios-release.yml) and
[Android](../../.github/workflows/mobile-android-release.yml) workflows explain each release step.
This page covers what lives outside the repository or can't be undone.

## Releasing

- **App Store:** keep **Manually release this version** selected when you submit for review. After
  approval, run this from current main before you choose **Release This Version**:
  `node .github/scripts/ci-released-api.mjs --candidate ios-app-store <approved-commit-sha>`.
- **Play:** approving `mobile-stable` can roll the app out to everyone in production.
- **Stuck TestFlight build:** fix it in App Store Connect, then use **Re-run failed jobs**. Use
  `build-beta` only when you need a new binary.
- Release records are in `refs/mobile-releases/`, which a normal fetch skips. Get them before you
  compare fingerprints or look up an update group:

  ```sh
  git fetch --no-tags --no-prune origin '+refs/mobile-releases/mobile-*:refs/tags/mobile-*'
  ```

  Compare iOS fingerprints on macOS and Android ones on Linux. Other systems give different results.

## Rolling back

Run these from `apps/mobile`. Add `--private-key-path` if updates are signed. For Android stable,
promote a known-good beta instead of republishing.

```sh
eas update:republish --group <group> --destination-channel <beta|stable> --platform <ios|android>
eas update:roll-back-to-embedded --channel <beta|stable> --runtime-version <fingerprint> --platform <ios|android>
```

An update can't replace native code. A native bug needs a new binary.

## Outside setup

Releases stay off until the repository variable `MOBILE_EAS_PROJECT_ID` is set.

- **Expo:** save an access token as the secret `EXPO_TOKEN`, and require reviewers on the
  `mobile-stable` environment. The `beta` and `stable` channels must each point to their own branch.
- **App Store Connect:** turn off Apple silicon Mac availability, because the desktop app shares the
  bundle ID. Turn on automatic distribution when you create `Internal Testers (Automatic)`; Apple
  doesn't let you change it later. Keep the manual `Internal Testers` group for recovery. The team
  key in the `release` environment (`APPLE_API_*`) must be able to manage versions, builds and
  internal groups.
- **Google Play:** turn on Play App Signing and back up the upload key. Google wants the first bundle
  uploaded by hand: run the Android workflow with `build-aab`, upload the result to internal testing,
  then run `build-beta`. Set `MOBILE_ANDROID_RELEASE_ENABLED=true` for automatic betas.
  `ANDROID_UPLOAD_CERT_SHA256` is the upload key's certificate, not the app signing one.
- **Android push:** put the Firebase client JSON in the secret `MOBILE_ANDROID_GOOGLE_SERVICES_JSON`.
  Never use the Play service account key there.
- **Signed updates (optional):** turning this on changes the fingerprint, so both apps need new
  binaries. Commit only the certificate, and set the repository variable
  `MOBILE_UPDATES_CERTIFICATE_FILE` to its path from `apps/mobile`. The private key goes in the
  secret `MOBILE_UPDATES_PRIVATE_KEY`. Without the variable, iOS updates go out unsigned.
