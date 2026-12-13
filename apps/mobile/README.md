# @opensteer/mobile

The iPhone and Android clients need a custom Expo build. Everything in `EXPO_PUBLIC_*` is public.
Android push uses a private `google-services.json` from the Account’s Firebase project.

## App Store builds and OTA updates

App Store iOS releases enable `expo-updates` with Expo’s `fingerprint` runtime policy (`ON_LOAD`,
`fallbackToCacheTimeout: 0`, no forced in-app reloads). JS-only fixes that preserve the native
fingerprint can ship immediately via EAS Update without waiting for App Review; native module,
plugin, pod, permission, or native dependency changes produce a new fingerprint and require a new
App Store build. Keep the same pinned Mac toolchain and lockfile when archiving and publishing
(root `esbuild` and transitive CocoaPods resolution are outside the fingerprint).

Prepare a clean full-history checkout for Xcode archiving:

```sh
OPENSTEER_MOBILE_BUILD_NUMBER=<next-build-number> \
OPENSTEER_MOBILE_EAS_PROJECT_ID=<eas-project-uuid> \
  pnpm --filter @opensteer/mobile prebuild:ios:release
```

Add `OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE=<path/to/certificate.pem>` when using EAS Update
end-to-end code signing (generate a valid RSA code-signing certificate with
`pnpm --filter @opensteer/mobile exec expo-updates codesigning:generate`, and keep the private key
outside the repository). Use the next build number from App Store Connect, keep the existing
listing, and disable Apple silicon Mac distribution because the desktop app shares its bundle ID.
After archiving in Xcode, confirm
`Opensteer.xcarchive/Products/Applications/Opensteer.app/EXUpdates.bundle/fingerprint` matches the
runtime printed by `prebuild:ios:release`, and record that runtime (or keep the `.xcarchive`).

Publish a compatible JS update from the same Mac toolchain (freeze production OTA updates while a
build is in App Review):

```sh
OPENSTEER_MOBILE_EAS_PROJECT_ID=<eas-project-uuid> \
  pnpm --filter @opensteer/mobile publish:ios:update \
  --runtime <recorded-fingerprint>
```

Pass `--archive <path/to/Opensteer.xcarchive>` instead of `--runtime`, and `--dry-run` to verify
fingerprint compatibility without publishing. For signed binaries, pass both
`OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE=<path/to/certificate.pem>` and
`--private-key <path/to/private-key.pem>` so the script verifies both the runtime fingerprint and
the signing keypair before calling EAS. To roll back to the bundle embedded in the binary, run
`eas update:roll-back-to-embedded` against the production channel and runtime version (passing
`--private-key-path <path/to/private-key.pem>` for signed binaries).

A simulator cannot verify push delivery, system consent prompts or real keyboard behavior.
