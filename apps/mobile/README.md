# @opensteer/mobile

Expo client for iPhone and Android. Builds, signed installs and device checks:
[mobile skill](../../.agents/skills/mobile/SKILL.md).

- Expo Go lacks the app's native modules and OAuth scheme, so the app runs in a custom client.
- Every `EXPO_PUBLIC_*` value is compiled into the bundle and readable by anyone who has it.
- The `development` and `preview` build profiles allow simulated auth and Host behavior.
- Android push needs the private `google-services.json`, which is not in the repository.
- Screens and how each one arrives are written out in [src/navigation.tsx](src/navigation.tsx).
