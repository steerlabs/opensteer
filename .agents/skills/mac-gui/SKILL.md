---
name: mac-gui
description: macOS TCC permission setup for Mac apps, frozen Mac live-view log diagnostics, and signed-Mac hardware qualification (TCC, Secure Enclave, Passkeys, Messages/EventKit).
---

# Mac GUI and macOS qualification

VM runner, journey, native helper, and browser-extension options live in `--help`:

- `pnpm test:vm -- --help` and `bash apps/desktop/scripts/test-macos-journeys.sh --help`
- `pnpm exec tsx scripts/storage-retention.ts --help`
- `bash apps/desktop/scripts/test-computer-use-window-groups.sh --help`
- `bash apps/desktop/native/computer-use/Tests/Fixtures/MacOwnerInputJourney/run-vm.sh --help`
- `bash apps/desktop/native/computer-use/Tests/Fixtures/ChromeBackgroundJourney/run-vm.sh --help`
- `pnpm --filter @opensteer/desktop build:passwords-broker --help`
- `pnpm --filter @opensteer/desktop build:passkeys-addon --help`
- `pnpm --filter @opensteer/browser-extension test:integration --help`

VM checks run after merge or on request rather than as a pre-merge gate; never boot a golden VM
directly or modify the live install (`~/Library/Application Support/Opensteer`, `~/Opensteer`,
`Opensteer Beta`). Reading its logs read-only to diagnose a live view is the one exception.

## macOS TCC grants

The person grants every macOS permission on their own Mac via **Set up** on that Mac's computer page
(`apps/desktop/src/computer-app-setup-guide.ts`), after native app approval:

- **GUI control**: enable Screen Recording first, then Accessibility, for **Opensteer Computer
  Use** (not Opensteer or Opensteer Beta), accepting **Quit & Reopen** if offered. A returned
  request or `unknown` state is not consent.
- **Messages reads**: enable the helper under Full Disk Access (dragging its row from the guide if
  absent), let the idle helper restart, then grant Contacts so names resolve.
- **Messages sending**: grant Automation for Messages.
- **Calendar and Reminders**: grant Full access, not add-only.

Keep a pending macOS dialog open across RPC timeouts (asking again joins it); **Not now** dismisses
setup. Never grant these to the desktop app itself or request grants from a Runner.

## Frozen Mac live-view log diagnostics

Read current and rotated logs read-only in `$HOME/Library/Application Support/Opensteer/logs` (or on
the remote Runner):

- `desktop.log*`: `computer.display.client`, `computer-use.video`, `computer-use.media-ended`
- `personal-host.log*`: `computer.display.viewer-removed`, `computer.display.lifecycle`
- `personal-runner.log*`: `computer.display.relay-ended`

Correlate opaque source/view IDs with Host stream IDs and media generations. Hidden demand, zero
viewers, warming, and `Display demand ended` indicate lost visible demand rather than capture
failure. Close `4002` (protocol violation) is terminal and not retried; transient closes retry until
the last viewer leaves. For reopen failures inspect `native-start-error` (operation, native
domain/code, helper code). For `producer-stalled`/`producer-resumed`, compare in-flight work,
outstanding bytes, and oldest ack age to separate encoder saturation from lost downstream credit.
Absence of a stall warning does not rule out ScreenCaptureKit stopping complete samples, and an
unchanged window need not emit frames. Report only content-free IDs and typed reasons (never
pixels, window titles, typed input, URLs, or native `userInfo`).

## Signed-Mac hardware qualification

Unsigned host and VM tests cannot prove signed entitlements or real Apple OS hardware:

- **Computer use**: signed helper + renderer with real titled AppKit and Chromium windows, first-run
  TCC, localized Services, a hanging app, minimum-macOS association, real Contacts/EventKit stores,
  and Apple account/Messages (including the iMessage channel).
- **Passwords**: `SecureEnclaveTests` require physical Mac hardware; unsigned builds return
  `errSecMissingEntitlement` for signed release keychain behavior.
- **Passkeys**: signed app qualification covers Developer ID signing, embedded profile acceptance,
  real OS sheet and window anchor, Touch ID, third-party providers, nearby-phone hybrid, security
  keys, excluded credentials, cancellation, and raw client-data serialization on macOS 13.5 and
  14.4, Intel and Apple silicon.
