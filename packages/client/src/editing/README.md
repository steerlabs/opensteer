# Remote editing

The [input reducer](reducer.ts) handles typing in browser, phone and Mac views.
[Recorded traces](native-traces.test.ts) preserve actual keyboard behavior,
including failed edits. Android web traces cover System WebView. Testing new
prediction, swipe or composition behavior takes a real keyboard. A phone or
Mac dispatch receipt confirms delivery to the input system only.
