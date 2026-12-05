# @opensteer/mobile

Expo client for iPhone and Android. Builds and tests: [mobile skill](../../.agents/skills/mobile/SKILL.md).
Expo Go lacks the app's native modules and OAuth scheme; always use a custom client.

## Release and config rules

- Every `EXPO_PUBLIC_*` variable is public: never put a secret there.
- Never ship a `development` or `preview` build profile outside developer devices (they allow
  simulated auth and Host behavior in Release bundles).
- Android push requires the uncommitted private `google-services.json`.

## Navigation conventions

One stack inside the sidebar ([src/navigation.tsx](src/navigation.tsx)):

- **Sidebar:** tasks, Tabs row, Home row (top-level; Menu button in bar).
- **Page:** pushed screen with native Back; one canonical page per object (task, tab, device).
- **Sheet (`sheet()`):** short choice with `SheetBar` Close; selecting a row closes it first.
- **Flow (`flow()`):** modal with Cancel/Done and its own stack when multi-step.
- **Tab cards:** render `useTabStill` only; never start a live stream for a card.
