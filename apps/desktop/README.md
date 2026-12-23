# Desktop

`pnpm dev` runs the web app and services without Electron. To run the desktop app, use
`pnpm --filter @opensteer/desktop dev`.

## Unsigned builds

`pnpm --filter @opensteer/desktop package:mac:contributor` packages the app and names any input
it is missing. On an Apple silicon Mac with the Android SDK and a JDK, this fetches them for you:

```sh
pnpm desktop:build-release --unsigned --out /absolute/directory/outside/the/checkout
```

Computer use and Passwords need a [signed build](../../docs/releases.md#signing).

## Locked Use

Locked Use is experimental and changes the Mac's unlock policy. **Test it only on a dedicated
macOS VM, never on a Mac you work on.** On a signed build, check by hand that:

- Turning it on, repairing it and removing it each ask for administrator approval once.
- Every display stays covered while an agent works.
- Local input, a closed session, or a killed helper or guardian locks the Mac again.
- It stops after three failed attempts, or if its authorization rule or plug-in was changed.

A missing action receipt can mean the action happened. Look at the app before repeating it.
