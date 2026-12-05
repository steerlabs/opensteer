---
name: agent-phone
description: Android Agent Phone physical USB setup and recovery, OEM/Advanced Protection quirks, and emulator device/instrumentation suites (`apps/agent-phone`).
---

# Agent Phone

Script options live in `--help`: `pnpm build:agent-phone --help`,
`python3 apps/agent-phone/scripts/test-display.py --help`, and `pnpm bench:phone-display --help`.
Wire fixture drift prints the regeneration commands on test failure.

## Physical USB setup and recovery

- Requires a dedicated Android 11+ phone, a data cable (charging-only cables expose no ADB), USB
  debugging enabled, and Chromium WebUSB or Opensteer Desktop (Safari and Firefox lack WebUSB).
- Personal remote access must be on (Settings → Account → Remote access) with that Mac awake.
- Desktop shares an existing local ADB server; browser WebUSB requires no competing direct USB
  controller. Only stop an `adb` server or emulator that your task started.
- Retrying or replugging in the same Add-a-phone dialog keeps enrollment idempotent; same-Deployment
  setup retargets while keeping keys and access. Erasing a foreign signer's data or unpairing
  another Deployment requires the owner's consent. Replacing the permanent release APK signer forces
  a destructive uninstall.
- Recovery: reopen Agent Phone after a force-stop; re-enable the accessibility service and battery
  exemption if OEM power management disabled them; unlock once after a locked reboot; re-run USB
  setup after a Host origin change or older proof format. Android Advanced Protection can prohibit
  the accessibility service permanently (retrying cannot fix it). Changes to reboot, OEM
  suspension, or Advanced Protection behavior require physical hardware.

## Device suites and instrumentation

- Emulator suites (`pnpm test:agent-phone -- apps/host/src/agent-phone/<file>`) target AVDs named
  `opensteer-agent-phone-<api>` (selected by `OPENSTEER_AGENT_PHONE_API`, e.g. 30, 33, 36) unless
  `ANDROID_SERIAL` names a caller-owned device. Suites uninstall packages and change settings on the
  selected serial, so run them one at a time on a reserved device.
- Env toggles: `OPENSTEER_AGENT_PHONE_SELF_UPDATE=1` (`agent-phone-update.device.test.ts`),
  `OPENSTEER_AGENT_PHONE_AGENT_ENGINE=claude|codex` (requires a non-loopback IPv4 origin reachable
  by both emulator and Runner; `10.0.2.2` is not shared), `OPENSTEER_AGENT_PHONE_REBOOTS=10`
  (release qualification; default 1), `OPENSTEER_AGENT_PHONE_EXPO=1` with
  `OPENSTEER_EXPO_IOS_SIMULATOR`, `OPENSTEER_EXPO_IOS_APP`, and `OPENSTEER_EXPO_ANDROID_APK`
  (second emulator + ports 18766/18767), and `OPENSTEER_AGENT_PHONE_E2E_ARTIFACT_DIR` outside the
  checkout (separate per suite/API/engine; verify `summary.sha256` or `SHA256SUMS`).
- Soak (`pnpm test:agent-phone:soak`) requires at least 99% cycle success (missed cycles count as
  failures) and zero duplicate fixture effects.
- Keystore identity instrumentation
  (`com.opensteer.agentphone.test/com.opensteer.agentphone.runner.IdentityStoreInstrumentation`)
  uses the production slot and refuses an already-paired emulator.
- Fixture receipt instrumentation
  (`com.opensteer.agentphone.fixture.test/com.opensteer.agentphone.fixture.TextReceiptInstrumentation`)
  replaces receipt history at `content://com.opensteer.agentphone.fixture.receipts/receipts` and
  expects `passed: true` and `INSTRUMENTATION_CODE: -1`.
