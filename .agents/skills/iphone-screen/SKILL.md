---
name: iphone-screen
description: Physical iPhone hardware qualification (USB and Wi-Fi on iOS 27) and `third_party/go-ios` provenance for Mac-driven iPhone screen control (`apps/desktop/iphone-bridge`).
---

# iPhone screen

Build and synthetic test commands live in `pnpm --filter @opensteer/desktop build:iphone-bridge --help`.
Bridge diagnostics are written to `logs/iphone-bridge.log` in desktop's data directory.

## Patched `go-ios` provenance

`apps/desktop/iphone-bridge/third_party/go-ios` is a patched subset of MIT `go-ios`. Record every
change and reason in `apps/desktop/iphone-bridge/third_party/go-ios/PROVENANCE.md` and keep the
upstream licenses beside it. Never copy `pymobiledevice3` or any GPL source or tests, including
upstream `go-ios` files derived from GPL code (`tests/third-party-notices.test.ts` checks `go.mod`
notices, license files, and GPL headers).

## Privacy and build isolation

- Phone reservations live per build data directory (`apps/desktop/src/iphone/bridge-paths.ts`);
  keep `OPENSTEER_DESKTOP_DATA_DIR` away from the installed app's directory.
- Never type or record a passcode; the person unlocks the phone. Keep UDIDs, pair records, phone
  content, and typed text out of logs, fixtures, and evidence.

## Physical hardware qualification

Synthetic tests never discover a phone; hardware capabilities require dedicated iPhones on iOS 27
with Developer Mode enabled, test accounts/disposable content, and a Mac with Xcode's developer
image installed. Record phone model, iOS build, Mac arch/macOS build, bridge revision, Xcode build,
transport, and probe results (no identifiers).

1. **Setup**: missing Xcode offers App Store; Xcode without iPhone support offers Open Xcode;
   installing support while setup stays open continues without restarting Opensteer; single-phone
   auto-select vs multi-phone chooser; Trust deny then accept; locked phone; Developer Mode toggle
   and restart; Fix setup without detaching; cancel during preparation; Host/Runner loss recovery;
   cold chooser; unsupported phone reason/fix; Xcode image update during blocked preparation.
   Nothing prompts for a developer team or passcode.
2. **USB control**: observe, tap, long press, swipe, drag, scroll, Home/advertised buttons, and
   installed apps/launch across two iPhone models and both Mac architectures where available; count
   accepted-but-unapplied inputs separately.
3. **Input authority**: 10+ minutes of authorized input without video stream or viewer; Stop, close,
   disconnect, and desktop quit mid-gesture leave no held contact and replay nothing.
4. **Geometry**: portrait/landscape, Display Zoom, larger text, keyboard up, sheets/alerts, edges
   and corners match screenshot pixels.
5. **Lock and sleep**: screen off, locked, unknown lock state, reboot, Mac sleep, Developer Mode
   off, iOS update. Hidden content never leaks; control resumes only after fresh observe; Home
   Screen/unnamed screens show screenshots; Opensteer's own app screen stays hidden.
6. **Wi-Fi**: unplug after USB setup and drive 10+ minutes over the same Wi-Fi; Local Network
   permission deny then grant, Wi-Fi toggle, access point change, two phones with the same name,
   Mac sleep.
7. **Transport switching**: USB↔Wi-Fi and unplug mid-action/replug after offline keep one Device,
   refuse stale observations, and repeat no input.
8. **Authority and coexistence**: two phones on one Mac, two Deployments, device/Runner removal,
   owner Stop isolation; Xcode, QuickTime, camera, and calls work around sessions without Opensteer
   stopping or unmounting resources it does not own.
9. **Removal**: remove while Mac is offline, remove then replug, restart desktop — no self-reattach
   and no carried approvals.

Typing, clearing, element-index targets, wake, person input, and live video remain unavailable until
each passes hardware qualification.
