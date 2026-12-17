# Desktop

Electron app bundling a Personal Host, PostgreSQL, Node, cloudflared, Runner, and signed macOS
helpers. Use `pnpm dev` for day-to-day work.

## Mac availability during remote work

Screen lock, display sleep, system sleep and app permissions are separate signals.
A signed-in, awake Mac can keep serving authorized shell and data requests while locked.
A command that opens a window, needs a prompt or accesses a protected resource may still
need the owner. The optional keep-awake setting prevents idle sleep on AC power and rechecks
the power source on resume.

**Locked Use is experimental and off by default.** When a leased Run starts while the screen is
locked, the signed helper wakes the lock screen, locates `loginwindow`’s password field
(clicking the focused-user prompt first if macOS hides it for Touch ID), clears any partial
text, arms its short-lived single-use authorization socket, and posts a `.privateState` Return
key event so macOS evaluates `system.login.screensaver`. If the system does not authorize the
attempt, unlock the Mac manually and observe the app again.

Only the built-in settings in Developer ID builds on macOS 14.4 or later can request an
administrator change. Turning it on, repairing or removing it asks for that approval once: it
launches the signed installer tool as root, and the tool changes the authorization rules
with its own root authorization, which macOS accepts without asking again. The installed plug-in
carries a revision built from its own source and compiler settings, so an Opensteer update
keeps Locked Use on unless the plug-in itself changed, which asks for a Repair.
Enabling this changes the Mac’s unlock policy and may affect the lock
screen and Touch ID. For one authenticated Run, a signed
SecurityAgent mechanism may satisfy a short-lived, single-use unlock attempt without storing
or receiving the Mac password. A separately signed guardian covers every display and relocks
on Run/session end, physical keyboard or pointer input, helper/guardian loss, console change,
qualification loss, or the 15-minute backstop. Three failed attempts suppress the current
locked episode until the person manually unlocks once. Unsigned and ad-hoc builds cannot
enable it. The helper supplies its graphical login identity at connection time so even a
lost open response can be cleaned up. An external binding’s bookkeeping ID does not grant
Locked Use. The guardian checks aggregate hardware event counts without reading key content.
An unavailable monitor prevents a lease or ends one that is already active.

`DesktopLocalVisibility` shares one event source across local presentation, tab capture and
native app readiness. Display sleep hides the local viewer without ending app sessions.
Desktop sends the current state on the first request of a negotiated bridge connection and
pushes changes after that. Runner reuses the current integrations report. Host exposes the
state on `computerUse` only when the driver is connected and its grants are ready. Older
peers omit the state. It is a hint for routing and presentation, never an authorization.

Task availability and the owner's window picker use different readiness checks. A locked
Mac can report a task as available while the owner's view still requires an unlock. A Home
loaded in an older desktop app hides the Locked Use control if either settings method is
missing.

During recovery the database and Host can start while the previous computer-use session
closes. Both Personal and connected-device Runners wait up to 60 seconds for confirmation.
Retries share that deadline. A timeout leaves the Runner paused and frees other devices
to reconnect. The Host and database can still recover if either exits during the wait or
after it expires. Stop and Park report incomplete cleanup after their grace period.
A late confirmation cannot clear a separate process or browser shutdown failure.

Without Locked Use, lock, system sleep or switching away from the user ends native agent
sessions. With it, only the leased Run may use the temporarily exposed GUI; owner views and
other agent sessions remain fenced. The helper still checks console identity and lease access
at every delivery. A confirmed action receipt survives an interruption, and a missing receipt
can mean the action took effect. After relock or manual unlock, observe the app again and verify
the outcome before deciding on another action. No input is replayed.

### Verifying a signed build on a test Mac

1. Start a harmless shell task and open two approved apps in separate tasks. Turn off just
   the display and verify that the Mac stays online.
2. Lock the screen manually. Check that the client reports a lock, the shell still makes
   progress, native views are protected and both agent sessions release their app claims.
3. Unlock manually. Verify that an old observation cannot drive input. Get a fresh
   observation, then verify that the owner can still stop the task.
4. Repeat through user switching, sleep and wake, network loss and a change of power source.
   Check that waking a display alone never reveals another user's session.
5. On a dedicated macOS VM, enable Locked Use and check that turning it on, repairing it
   and removing it each ask for administrator approval exactly once. Install an update whose
   plug-in is unchanged and check that Locked Use stays on. Lock manually and run a harmless GUI task.
   Verify every display stays covered, local HID input immediately relocks and suppresses new
   attempts, session close and killed helper/guardian processes relock, and manual unlock clears
   suppression. Repeat with three failed attempts and with the authorization rule or installed
   plug-in changed. Never perform this mutation test on a development workstation.

## Contributor package (unsigned)

Requires Node, pnpm, Go, Xcode command line tools, `pnpm install --frozen-lockfile`, and:

- `OPENSTEER_PERSONAL_RUNTIME_POSTGRES_SOURCE`: relocatable PostgreSQL 18 (`bin/postgres`,
  `bin/initdb`, `bin/pg_isready`, `bin/pg_dump`, `bin/pg_restore`, `bin/psql`, `lib/` with
  `dict_snowball` and `plpgsql`, `share/`, relative `@loader_path` libs). Optional
  `OPENSTEER_PERSONAL_RUNTIME_LEGACY_POSTGRES_17_SOURCE` supplies minimal PostgreSQL 17
  (`bin/postgres`, `lib/`, `share/`) for automatic 17 → 18 data upgrades.
- `OPENSTEER_PERSONAL_RUNTIME_NODE_SOURCE`: Node distribution with `bin/node`.
- `OPENSTEER_CLOUDFLARED_BINARY_SOURCE`, `OPENSTEER_CLOUDFLARED_RELEASE_VERSION` (>= 2025.4.0),
  `OPENSTEER_CLOUDFLARED_BINARY_SHA256` (lowercase).

```sh
pnpm --filter @opensteer/desktop package:mac:contributor
```

Output: `apps/desktop/release/contributor/mac-arm64/` (or `mac/`). Ad-hoc signed (refuses signing
inputs); computer use and Passwords require signed helpers (`pnpm dev` or `package:mac` — see
[Signing](../../docs/releases.md#signing)). Agent Phone is bundled only if `pnpm build:agent-phone`
ran first.

On arm64 macOS with Android SDK and JDK, fetch pinned inputs and package in one step:

```sh
pnpm desktop:build-release --unsigned --out /absolute/directory/outside/the/checkout
```
