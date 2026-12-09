# Remote editing

Shared input reducer ([reducer.ts](reducer.ts)) for local proxy fields that target a browser page,
Agent Phone, or Mac app view.

## What the fixtures are

The traces replayed by [native-traces.test.ts](native-traces.test.ts) were recorded from real
keyboards on real devices. Their expected values are what the device did, including the journeys
where it failed.

## What they do not show

- Autocorrect, prediction, CJK, emoji and swipe behavior comes only from real keyboard input.
  `InputConnection` and `setMarkedText` instrumentation does not reproduce it.
- Web Android captures use System WebView and say nothing about Android Chrome.
- On phone and Mac display viewers a receipt means dispatched, not applied. The editing version says
  nothing about the Android API level.
