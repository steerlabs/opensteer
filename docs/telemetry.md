# Desktop telemetry

The packaged Mac app shares counts by default to measure setup completion,
feature use, performance and crashes. This applies to new and existing installs.
Development builds, automated tests, mobile apps and self-hosted servers do
not send desktop telemetry.

## Turning it off

Turn off **Help improve Opensteer** during setup or **Share anonymous usage and
crash counts** in **Settings → General → Privacy**. On a new installation the app
waits until you leave the first setup step before sending events. Turning it off
discards queued events and stops sending.

You can also set `DO_NOT_TRACK=1`, `OPENSTEER_TELEMETRY=0` or
`OPENSTEER_TELEMETRY_ENABLED=0` before launching the app.

## What is sent

The [desktop app](../apps/desktop/src/telemetry/desktop-telemetry.ts) sends
[events](../packages/control-plane-protocol/src/telemetry.ts) to
`https://accounts.opensteer.com/v1/telemetry/events`. Each batch includes a
hashed random installation ID, app and OS versions, platform, processor
architecture and release channel.
The ID is independent of your account and hardware.

Events exclude prompts, replies, task titles, files and paths, clipboard contents,
screenshots, browsing history, URLs, logins, names, emails, account IDs, error messages
and stack traces. The [service](../apps/control-plane/src/telemetry/telemetry-routes.ts)
uses IP addresses temporarily for rate limiting and stores no IP address with
events. See the [privacy policy](https://opensteer.com/privacy.html).

Opensteer deletes raw events from its database after **180 days**. If configured,
PostHog receives validated events with IP collection and geolocation disabled.

## Example batch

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

## Complete list of events

| Event                    | Properties                                                                                                                                                                                      |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app_started`            | `firstLaunch` (`boolean`), `openedAtLogin` (`boolean`)                                                                                                                                          |
| `app_active`             | _(none)_                                                                                                                                                                                        |
| `personal_boot`          | `outcome`, `step`, `durationBucket`, optional `issueCode`, optional `issueComponent`                                                                                                            |
| `onboarding_step`        | `step` (`ai` \| `permissions_choose` \| `permissions_macos` \| `phone`), `action` (`viewed` \| `completed` \| `skipped` \| `failed`), optional coarse `detail` (including `qr_shown`)           |
| `onboarding_finished`    | `aiReadyCountBucket` (`0` \| `1` \| `2_plus`), `permissionsGrantedCount` (`0..10`), `phoneMode` (`connect` \| `tailscale` \| `address` \| `skipped`), `phonePaired` (`boolean`)                 |
| `ai_account_linked`      | `driverKind`, `provider`, `stateKind` (`ambient` \| `isolated`)                                                                                                                                 |
| `device_linked`          | `kind` (`mac` \| `iphone` \| `android` \| `phone` \| `remote_computer`), optional `transport`                                                                                                   |
| `connected_agent_linked` | `kind` (`chatgpt` \| `claude` \| `cursor` \| `custom_mcp` \| `other`)                                                                                                                           |
| `run_finished`           | `outcome` (`completed` \| `failed` \| `interrupted`), `driverKind`, `provider`, `durationBucket`, `accessMode`, `surface`                                                                       |
| `feature_used`           | `feature` (`browser` \| `computer_use` \| `plugin` \| `automation` \| `app_publish` \| `remote_approval` \| `voice` \| `dictation` \| `messaging` \| `team` \| `passwords` \| `chrome_connect`) |
| `runtime_error`          | `component` (`desktop` \| `renderer` \| `postgresql` \| `host` \| `runner` \| `browser` \| `messaging` \| `updater`), fixed `code` enum                                                         |
| `update_event`           | `action` (`available` \| `downloaded` \| `restart_requested` \| `channel_changed`), `channel` (`stable` \| `beta`)                                                                              |
