# Opensteer for Chrome

Manifest V3 extension for sharing cookies from the person's current Chrome profile one site at a
time. Trust and delivery rules: [Chrome sign-ins](../../docs/browser-sessions.md#chrome-sign-ins).

## Build and install

```sh
pnpm --filter @opensteer/browser-extension build
```

Writes `dist/` and `apps/web/public/browser-extension.zip` (with `INSTALL.txt`). There is no Chrome
Web Store listing yet: unzip, open `chrome://extensions`, enable Developer mode, and **Load
unpacked**. Checks: [browser-and-passwords skill](../../.agents/skills/browser-and-passwords/SKILL.md).

## Limits

Cookies only: passkeys, device-bound sessions, and localStorage-backed sign-ins may not work.
Incognito is unsupported; each Chrome profile connects separately.
