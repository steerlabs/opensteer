# @opensteer/mobile

The iPhone and Android clients need a custom Expo build. Everything in `EXPO_PUBLIC_*` is public.
Android push uses a private `google-services.json` from the Account’s Firebase project.

For App Store builds, see `pnpm --filter @opensteer/mobile prebuild:ios:release --help`.
Use the next build number from App Store Connect. Keep the existing listing and disable
Apple silicon Mac distribution because the desktop app shares its bundle ID.
A simulator cannot verify push delivery, system consent prompts or real keyboard behavior.
