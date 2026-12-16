# Phones

Two phone types lend screens through `Phone`:

- **Android Agent Phone** (`android-phone`): Android with Agent Phone app over USB.
- **Mac-driven iPhone** (`iphone-screen`): stock iPhone controlled by a Mac over cable or same Wi‑Fi. Independent device and approval (Mac approval never covers it; iPhone never lends Mac apps/files/shell).

Not screens: Opensteer mobile app on Android lends only its browser (`opensteer:browser`); Opensteer iPhone app lends Calendar/Contacts/Reminders as plugin tools (separate approval from screen). Prefer data plugins/APIs/browsers over screens.

## Bind & operate

`phones()` lists visible/blocked phones (`name`, `computerId`, `platform`, `definitionId`, `navigation`, `actions`, `access`/`blocked`); `phone(nameOrComputerId)` or `tab(tabId)` binds one. `computer_list` includes `phoneDisplay` (and driving Mac).

- `await p.observe()` checks live state (lock, foreground app, tree, screenshot when available); Mac-driven iPhones may return live status (`locked`, `screen`, `reason`) without coordinates. `p.actions` and `p.navigation` update after `observe()`. Each action returns the resulting observation/status.
- Target by tree index (iPhone shows indices when qualified; `ocr` lines are recognized text) or `[x, y]` screenshot pixels when no index exists.
- Send only advertised `p.actions` (`tap`, `longPress`, `swipe`, `drag`, `scroll`, `type(text, { into })`, `clear`, `wake`, `unlock(passcode)`, `wait(ms)`, `navigate`, `launch`) and `p.navigation` buttons (iPhone has no system Back button — use the app's on-screen Back control). If `type`/`clear` are absent on an iPhone, tell the person and leave typing to them.
- `launch(appId)` requires an opaque `appId` from `await p.installedApps({ query })` or `computer_apps` — never guess package names or bundle IDs.
- After `await p.wake()`, observe again before targeting.

## Locked

- **Mac-driven iPhone (`iphone-screen`):** if `unlock` is advertised in `p.actions`, call `await p.unlock(passcode)` (handles waking, opening the passcode prompt, and entering the passcode atomically) using only the passcode the person supplied for this phone, or read the private passcode file they explicitly asked you to keep (`opensteer:skills` `references/durable-context.md`). Never repeat the passcode in replies, never guess, stop after one rejection, and ask the person to unlock it or provide the passcode if missing or rejected. This exception covers only the phone's screen lock; app and website passwords use [app sign-in](sign-in.md).
- **Android Agent Phone (`android-phone`):** wake, open keypad, and enter the screen-lock PIN the person supplied for this phone, or read the private PIN file they explicitly asked you to keep (`opensteer:skills` `references/durable-context.md`). Never repeat the PIN in replies, never guess, stop after one rejection, and ask only if missing or unusable. This exception covers only the phone's screen lock; app and website passwords use [app sign-in](sign-in.md).

## Unavailable & finish

Re-check an approved iPhone when the person says they unlocked/woke it. An unreadable display state is uncertain even when lock state is known; do not repeat unchanged checks. An iPhone whose Mac was disconnected shows Not connected until the person sets it up again on a Mac. Only the person can add/attach/set up a phone.

Underlying reasons, and what to ask the person:

- `locked`: unlock the iPhone
- `not-connected`: connect iPhone to its Mac via cable or join same Wi‑Fi
- `driver-offline`: wake the driving Mac and open Opensteer
- `trust-required`, `developer-mode-required`, `setup-required`, `permission-required`, `helper-unavailable`: finish setup in Opensteer on the named Mac
- `driver-update-required`: update Opensteer on the named Mac
- `paused`, `protected`: resume the phone or leave the protected screen
- `access-off`: the person set this phone to No access or its screen to Don’t allow; say so and don’t ask

One task holds a phone at a time: call `await p.release()` when done. On `outcome-unknown`, observe first; on ended-before-sent, nothing ran (rebind/observe). Sensitive screens may omit picture/tree — say what you could not see.
