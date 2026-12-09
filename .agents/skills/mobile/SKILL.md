---
name: mobile
description: Expo mobile builds, signed iPhone beta installs and App Store Connect releases (`com.opensteer.opensteer`), physical-device APNs/FCM push, and real iPhone/Android hardware constraints (`apps/mobile`).
---

# Mobile

Script and VM options live in `--help`: `pnpm test:vm -- --help` (including `--mobile-golden`),
`pnpm exec tsx apps/mobile/modules/remote-text-input/tests/native/serve-journey.ts --help`,
`apps/mobile/modules/iphone-apps/fixture/run.sh --help`,
`pnpm exec tsx scripts/generate-apple-data-contracts.ts --help`, and
`pnpm --filter @opensteer/desktop build:dictation-helper --help`.

## Build and runtime constraints

- Custom dev clients require UTF-8 locale (`LANG=en_US.UTF-8`) and full Xcode (Xcode 27.1 + iOS
  27.1 runtime for iPhone Duo). Expo Go cannot register `com.opensteer.mobile`.
- Direct Expo, Xcode, or Gradle builds need
  `EXPO_PUBLIC_OPENSTEER_ACCOUNT_ORIGIN=https://accounts.opensteer.com` and
  `EXPO_PUBLIC_OPENSTEER_PORTAL_ORIGIN=https://app.opensteer.com` (needed for Account push, Connect,
  account deletion, and Mac download links). The iOS Simulator reaches `pnpm dev` at
  `http://localhost:43100` (no push).
- Mock mode (`EXPO_PUBLIC_OPENSTEER_MOCK=1`, optional `EXPO_PUBLIC_OPENSTEER_MOCK_SUBAGENTS=<scene>`)
  is refused in non-dev Release builds unless `EXPO_PUBLIC_OPENSTEER_BUILD_PROFILE=development|preview`
  (never set on non-developer builds).
- The sample phone interface: add `EXPO_PUBLIC_OPENSTEER_MOCK_PHONE_LAYOUT=elsewhere`. On a fresh
  install, finish first-launch onboarding, open the sidebar and scroll past Tasks to **Threads
  from elsewhere**; a row opens its screen. Settings → General → Interface shows it active.
- A real Home sign-in on the iOS Simulator needs an ad-hoc signed Debug build
  (`CODE_SIGN_IDENTITY=-`, `CODE_SIGNING_ALLOWED=YES`, no team): the unsigned one fails at secure
  storage. On Android, a Home behind a private test CA needs that CA in the system trust store
  (`/system/etc/security/cacerts`); a CA in the user store reaches the browser but not the app.
- Android push requires `OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE=/abs/google-services.json` from the
  Account's Firebase FCM project at prebuild (never commit).
- Native H.264 viewing requires a binary declaring `binaryPresentationVersion`; older binaries keep
  the placeholder.

## Signed iPhone beta and App Store Connect release

Tim's release procedures only (run only on his request with private `MOBILE_SIGNING_TEAM`,
`MOBILE_DEVICE_ID` for beta, and `MOBILE_EVIDENCE_DIR` outside the checkout; never read, export, or
copy signing material, and keep device IDs/tokens out of evidence):

- **Apple Developer / App Store Connect invariants**:
  - The listing `com.opensteer.opensteer` is permanently bound; never delete it (Apple refuses the
    ID and name afterwards). Keep "iPhone and iPad Apps on Apple Silicon Macs" disabled (shared
    bundle ID with the Mac app).
  - App IDs: `com.opensteer.opensteer` (App Group `group.com.opensteer.mobile.notifications` + Push
    Notifications) and `com.opensteer.opensteer.NotificationService` (same App Group; no APNs key,
    topic, background mode, or `keychain-access-groups`).
- **Common iOS Release prebuild** (clean full-history checkout):
  `unset EXPO_PUBLIC_OPENSTEER_MOCK EXPO_PUBLIC_OPENSTEER_BUILD_PROFILE`, set both
  `EXPO_PUBLIC_OPENSTEER_ACCOUNT_ORIGIN` and `EXPO_PUBLIC_OPENSTEER_PORTAL_ORIGIN`, set
  `RCT_USE_RN_DEP=0 RCT_USE_PREBUILT_RNCORE=0` (prebuilt RN deps leave `folly`, `glog`, and
  `double-conversion` unresolved when Release builds link), run
  `CI=1 pnpm --filter @opensteer/mobile exec expo prebuild --platform ios --no-install`, then
  `(cd apps/mobile/ios && pod install)`.
- **Founder iPhone beta** (paired reachable iPhone in Developer Mode; Apple PLA accepted): build
  `xcodebuild -workspace apps/mobile/ios/Opensteer.xcworkspace -scheme Opensteer -configuration Release -sdk iphoneos -destination "id=$MOBILE_DEVICE_ID" -derivedDataPath "$MOBILE_EVIDENCE_DIR/DerivedData" DEVELOPMENT_TEAM="$MOBILE_SIGNING_TEAM" CODE_SIGN_STYLE=Automatic -allowProvisioningUpdates -allowProvisioningDeviceRegistration build`.
  Verify `codesign --verify --deep --strict`, Info.plist bundle ID/version, mock off, and both
  origins in `main.jsbundle`. Install with `xcrun devicectl device install app` (reusing
  `com.opensteer.opensteer` updates in place; never uninstall to update).
- **App Store archive and upload**: derive `MOBILE_VERSION` via `scripts/release-version.cjs`
  (`stampReleaseVersion`, not base `package.json` — Apple rejects duplicate versions) and set
  `OPENSTEER_MOBILE_BUILD_NUMBER` to the next rising number in App Store Connect. Archive with
  `-destination generic/platform=iOS`, verify app + extension Info.plist version/build match
  `$MOBILE_VERSION` and Account origin is in the bundle, and export with `method=app-store-connect`,
  `destination=upload`, `signingStyle=automatic`. Privacy manifests and export compliance are
  answered only by Tim in App Store Connect. Send to external TestFlight before App Review.
- **App Review demo**: reviewers sign in at `/sign-in/app-review` on the Account (never offered on
  the ordinary sign-in page) with the App Review account linked to a
  dedicated disposable personal Opensteer with a funded test engine account and sample data
  (snapshot the disposable stack for post-review restore).

## Physical-device qualification limits

- **Push**: simulators and loopback Hosts cannot qualify APNs/FCM tokens, entitlements, or cellular
  handover. One APNs key serves sandbox and production (`apps/control-plane/src/config.ts`).
  Provider acceptance does not prove OS display; verify signed preview delivery (authenticated text,
  tamper/expiry/missing-key fallback, before first unlock, reinstall marker, sign-out withdrawal
  before credential revocation, foreground suppression, Android successive-alert taps). Inspect only
  generic provider payloads and sealed previews.
- **Hardware limits**: scripted `setMarkedText`/`InputConnection` never proves real soft IMEs
  (autocorrect, CJK, emoji, Gboard swipe-delete); generated speech never proves live mic, Bluetooth
  input vs output, VoiceOver, or haptics; simulator pregrants never prove iOS Calendar, Contacts,
  Reminders, CoreLocation, or PhotoKit consent dialogs.
