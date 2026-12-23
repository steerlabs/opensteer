# Opensteer for Chrome

Shares sign-in cookies for one site at a time from the current Chrome profile. It can't share
Incognito sign-ins, passkeys, or sign-ins that use other browser storage.

Run `pnpm --filter @opensteer/browser-extension build`, then load `dist/` as an unpacked extension
in `chrome://extensions`.
