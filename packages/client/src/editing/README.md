# Remote editing

Shared input reducer ([reducer.ts](reducer.ts)) for local proxy fields targeting a browser page,
Agent Phone, or Mac app view.

## Platform invariants

- Keep native event order (never let React scheduling reorder delivery) and send each returned
  operation once. Offsets and marked ranges are UTF-16; cursor distances are graphemes.
- `Ctrl–Command–Space` belongs to the local Character Viewer, never the target.
- Native replacement spans include unchanged prefixes/suffixes; verify exact surrounding text before
  emitting an edit. Apply proxy writes outside composition and after native listeners return.
- On Expo: wait for numbered acknowledgements on native defaults, never set text while marked, end
  composition under the old context ID before resetting, and rebuild the custom client after native
  changes.
- Keep the proxy without form owner, name, id, or label, and leave unspecified `inputMode` absent
  (forcing `text` alters Chromium's password action key).
- On phone/Mac display viewers, a receipt means dispatched, not applied; infer no Android API level
  from the editing version.

## Native evidence

Expectations in [native-traces.test.ts](native-traces.test.ts) come from real native journeys, never
reducer output; never rewrite a failed observation into an intended result. Qualifying keyboard
behaviors (autocorrect, prediction, CJK, emoji, swipe) requires real keyboard input with trusted
events and closed compositions (`InputConnection`/`setMarkedText` instrumentation does not qualify).
Gboard candidate replacement can delete and reinsert unchanged text with no DOM composition event.
Web Android captures (System WebView) do not qualify Android Chrome.
