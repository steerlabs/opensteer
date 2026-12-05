# Desktop Telemetry

Opensteer collects **minimal, anonymous setup, reliability, and coarse feature counts** in the packaged macOS desktop app so we can see where startup or onboarding fails, which AI engines and features people actually use, and whether a new release introduced crashes.

Telemetry is **on by default in packaged macOS builds** (including existing installs that update to a release with telemetry) and **never** enabled in:

- Source or development builds (`pnpm dev` or unpackaged builds)
- Automated tests, CI runners (`CI=true`, `OPENSTEER_DESKTOP_MODE=test`, `NODE_ENV=test`, `VITEST`), and VM certification guests (`~/.opensteer-test-guest`)
- Self-hosted Home servers (`deploy/home`) or Linux/Windows builds
- The iPhone or Android mobile apps

## Turning telemetry off

You can disable telemetry at any time in three ways:

1. **During first-run setup:** toggle off **Help improve Opensteer** right on Step 1. On brand-new installs, Opensteer persists `noticeAcknowledged: false` and holds all telemetry events in memory with no flush timer and no outbound requests—even across restarts—until you leave Step 1. Turning it off during setup discards the buffer and sends **zero packets**.
2. **In Settings:** go to **Settings → General → Privacy** and turn off **Share anonymous usage and crash counts**. Turning it off immediately stops timers, aborts any in-flight telemetry request, and discards queued events. Existing installs that upgrade to a telemetry-enabled release can opt out here at any time.
3. **Environment variables:** set any of the following in your process environment, via `launchctl setenv`, or in your macOS login-shell profile (`~/.zshenv`, `~/.zprofile`, `~/.bash_profile`, or `~/.profile`) before launching Opensteer (note: interactive-only files such as `~/.zshrc` or `~/.bashrc` are not read by macOS GUI launches unless exported from `~/.zshenv` / `~/.zprofile`):
   - `DO_NOT_TRACK=1` (or `true` / `yes`)
   - `OPENSTEER_TELEMETRY=0` (or `false` / `off` / `no`)
   - `OPENSTEER_TELEMETRY_ENABLED=0` (or `false` / `off` / `no`)

Opensteer waits for its macOS login-shell environment check before persisting an `installSeed` or sending any telemetry requests; if that probe fails or times out, or if `telemetry.json` cannot be persisted, Opensteer **fails closed** (telemetry stays off for that session). On brand-new installs still on Step 1, Opensteer persists a seedless `{ noticeAcknowledged: false }` record so relaunches never skip Step 1 without creating an install identifier. When telemetry is off (or unavailable), Opensteer **does not instantiate the telemetry sender or flush timer**, and makes **zero outbound telemetry network requests**. If `telemetry.json` is unreadable or corrupted, Opensteer **fails closed** (telemetry disabled).

## What we never collect

Every field is enforced by a strict allowlist schema (`z.strictObject` with closed enums) on both the client and the ingest server. Batches with an invalid envelope or zero valid events are rejected with HTTP 400; individual unknown or invalid events in a mixed batch are dropped and never stored.

We **never** collect:

- Prompts, agent replies, conversations, or task titles
- Files, file paths, clipboard contents, or screenshots
- URLs, domains, browser history, cookies, or saved logins
- Emails, names, Opensteer Account IDs, or organization names
- Stack traces, error messages, or macOS usernames
- Hardware serial numbers, MAC addresses, or IP addresses stored with events
- Any third-party tool configuration or auth files (we never read `~/.claude.json`, `~/.codex/auth.json`, browser profiles, or Keychain items for telemetry)

## Anonymous install identifier

Once eligibility and the login-shell environment check allow telemetry, Opensteer persists a random local UUIDv4 in your app data directory (`telemetry.json`) and hashes it with SHA-256 (`SHA-256("opensteer:desktop-telemetry:v1:" + seed)` truncated to 32 hex characters) to produce `installId`.

- `installId` is never linked to your Opensteer Account, email, Apple/Google identity, or machine hardware.
- Resetting or deleting `telemetry.json` rotates it to a brand-new unrelated identifier.

## Exact wire payload and transport

Batches are sent over HTTPS `POST` to `https://accounts.opensteer.com/v1/telemetry/events` through a dedicated, isolated anonymous Chromium session with `credentials: "omit"` and `Cookie` / `Authorization` headers stripped on the wire. Standard HTTP transport headers sent by Chromium (such as `Content-Type`, `User-Agent`, and `Accept-Language`) are ignored and never stored.

We do **not** store or log IP addresses with telemetry events in our application or database. Source IP addresses are used only transiently in memory (keyed via an hourly-rotated ephemeral HMAC) for abuse rate limiting, and infrastructure load balancers may process connection metadata as described in our [Privacy Policy](https://opensteer.com/privacy.html).

```json
{
  "schemaVersion": 1,
  "installId": "9f86d081884c7d659a2feaa0c55ad015",
  "appVersion": "0.1.219",
  "releaseChannel": "stable",
  "platform": "darwin",
  "arch": "arm64",
  "osVersion": "15.2",
  "events": [
    {
      "eventId": "11111111-1111-4111-8111-111111111111",
      "occurredAt": "2026-12-02T20:00:00.000Z",
      "name": "app_started",
      "properties": {
        "firstLaunch": true,
        "openedAtLogin": false
      }
    }
  ]
}
```

`osVersion` is truncated to coarse `major.minor` (for example `15.2`), never the macOS build number.

## Complete list of events

| Event                    | Properties                                                                                                                                                                                      | Why we collect it                                                                     |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `app_started`            | `firstLaunch` (`boolean`), `openedAtLogin` (`boolean`)                                                                                                                                          | New vs. returning installs, login-item mix, version and macOS mix                     |
| `app_active`             | _(none)_                                                                                                                                                                                        | Once-per-UTC-day heartbeat so always-on menu-bar installs count accurately in DAU/WAU |
| `personal_boot`          | `outcome`, `step`, `durationBucket`, optional `issueCode`, optional `issueComponent`                                                                                                            | Catch local Postgres/Host/Runner startup failures and boot latency regressions        |
| `onboarding_step`        | `step` (`ai` \| `permissions_choose` \| `permissions_macos` \| `phone`), `action` (`viewed` \| `completed` \| `skipped` \| `failed`), optional coarse `detail` (including `qr_shown`)           | See which setup step confuses users or fails                                          |
| `onboarding_finished`    | `aiReadyCountBucket` (`0` \| `1` \| `2_plus`), `permissionsGrantedCount` (`0..10`), `phoneMode` (`connect` \| `tailscale` \| `address` \| `skipped`), `phonePaired` (`boolean`)                 | Measure end-to-end onboarding completion and actual phone pairing                     |
| `ai_account_linked`      | `driverKind`, `provider`, `stateKind` (`ambient` \| `isolated`)                                                                                                                                 | Understand which AI engines and providers to prioritize                               |
| `device_linked`          | `kind` (`mac` \| `iphone` \| `android` \| `phone` \| `remote_computer`), optional `transport`                                                                                                   | Understand how users pair phones and devices                                          |
| `connected_agent_linked` | `kind` (`chatgpt` \| `claude` \| `cursor` \| `custom_mcp` \| `other`)                                                                                                                           | Understand external MCP client adoption                                               |
| `run_finished`           | `outcome` (`completed` \| `failed` \| `interrupted`), `driverKind`, `provider`, `durationBucket`, `accessMode`, `surface`                                                                       | Measure agent reliability and runtime distribution by engine across all run surfaces  |
| `feature_used`           | `feature` (`browser` \| `computer_use` \| `plugin` \| `automation` \| `app_publish` \| `remote_approval` \| `voice` \| `dictation` \| `messaging` \| `team` \| `passwords` \| `chrome_connect`) | Deduplicated per UTC day within a running app session to see which features matter    |
| `runtime_error`          | `component` (`desktop` \| `renderer` \| `postgresql` \| `host` \| `runner` \| `browser` \| `messaging` \| `updater`), fixed `code` enum                                                         | Spot crash, startup, or updater regressions without collecting stack traces or paths  |
| `update_event`           | `action` (`available` \| `downloaded` \| `restart_requested` \| `channel_changed`), `channel` (`stable` \| `beta`)                                                                              | Verify update delivery and rollout health                                             |

## Retention and auditability

- Raw events in Opensteer's control-plane database are automatically deleted after **180 days**.
- When an optional PostHog sink is configured on the control plane, only the already-validated strict event payload (with server-clamped timestamp) is forwarded with `$geoip_disable: true` and `$ip: null`.
- You can audit the entire implementation directly in this repository:
  - Wire schema: [`packages/control-plane-protocol/src/telemetry.ts`](../packages/control-plane-protocol/src/telemetry.ts)
  - Desktop policy & sender: [`apps/desktop/src/telemetry/desktop-telemetry.ts`](../apps/desktop/src/telemetry/desktop-telemetry.ts)
  - Isolated anonymous transport: [`apps/desktop/src/app/electron-service-network.ts`](../apps/desktop/src/app/electron-service-network.ts)
  - Control-plane ingest: [`apps/control-plane/src/telemetry/telemetry-routes.ts`](../apps/control-plane/src/telemetry/telemetry-routes.ts)
