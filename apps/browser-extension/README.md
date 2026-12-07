# Opensteer for Chrome

Manifest V3 extension for sharing cookies from the person's current Chrome profile one site at a
time.

## How it connects

The extension connects automatically to the Opensteer desktop app on the same Mac using **Chrome
Native Messaging** (`com.opensteer.chrome`).

- On startup, the desktop app registers `com.opensteer.chrome.json` in the per-user
  `NativeMessagingHosts` directory for Chrome and installed Chromium-family browsers, restricting
  `allowed_origins` to Opensteer's fixed extension ID (`oikoblakkddmchfnkdmhfcnljnadohkp`).
- On install, browser startup, and whenever no working connection exists, the extension requests a
  connection from the native host (`opensteer-chrome-native-host`), which relays the request over a
  `0600` Unix domain socket (`chrome-native.sock`) to the running desktop app.
- The desktop app verifies the connecting peer is the registered helper binary, verifies the person
  is signed in and this Mac is connected to Opensteer (as the Main computer or as a Device), obtains
  a fresh device-bound invitation, and returns it. The extension completes the existing signed
  challenge and registration flow with no page for the person to open.
- If Opensteer is not installed or not signed in on this Mac, the extension popup shows:
  `Open Opensteer on this Mac and sign in.`

## Build and install

```sh
pnpm --filter @opensteer/browser-extension build
```

Writes `dist/` and `apps/web/public/browser-extension.zip` (with `INSTALL.txt`). There is no Chrome
Web Store listing yet: unzip, open `chrome://extensions`, enable Developer mode, and **Load
unpacked**. Once Opensteer is open and signed in on this Mac, Chrome connects by itself.

## Limits

Cookies only: passkeys, device-bound sessions, and localStorage-backed sign-ins may not work.
Incognito is unsupported; each Chrome profile connects separately.
