# Opensteer for Chrome

The extension shares sign-in cookies for one site at a time from the current
Chrome profile. Each profile connects separately. Incognito, passkeys and
sign-ins that rely on other browser storage are outside its scope.

Run `pnpm --filter @opensteer/browser-extension build`. In `chrome://extensions`,
enable **Developer mode**, choose **Load unpacked** and select the extension's
`dist/` directory. It connects automatically when you open Opensteer and sign in
on the same Mac. The [build script](scripts/build.mjs) also packages
`browser-extension.zip` for the web app.
