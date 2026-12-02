import { useState } from "react";
import type { DesktopTelemetryBridge } from "@opensteer/protocol/desktop";
import {
  setDesktopTelemetryEnabled,
  useDesktopTelemetry,
} from "../../../desktop/telemetry-store.js";
import { SetupList } from "../../first-run/setup-list.js";
import { SwitchRow } from "../../devices/set-up-this-mac.js";
import { SettingsGroup, SettingsRow } from "../primitives.js";

const telemetryDocsUrl = "https://github.com/steerlabs/opensteer/blob/main/docs/telemetry.md";

/**
 * Settings → General → Privacy switch. Shown only on packaged macOS builds
 * where telemetry exists at all.
 */
export function DesktopTelemetryGroup({
  bridge,
}: {
  readonly bridge?: DesktopTelemetryBridge | null | undefined;
} = {}) {
  const telemetry = useDesktopTelemetry(bridge);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  if (!telemetry?.available) return null;

  const lockedByEnv = telemetry.envDisabledBy !== null;
  const pausedForSession = !lockedByEnv && telemetry.preferenceEnabled && !telemetry.enabled;
  const toggle = (enabled: boolean) => {
    if (pending || lockedByEnv || pausedForSession) return;
    setPending(true);
    setError(false);
    void setDesktopTelemetryEnabled(enabled, bridge)
      .catch(() => setError(true))
      .finally(() => setPending(false));
  };

  return (
    <SettingsGroup heading="Privacy" headingId="settings-general-privacy">
      <SettingsRow
        title="Share anonymous usage and crash counts"
        detail={
          error ? (
            "Couldn’t change telemetry. Try again."
          ) : lockedByEnv ? (
            `Turned off by ${telemetry.envDisabledBy}.`
          ) : pausedForSession ? (
            "Paused for this session (couldn’t check your shell environment)."
          ) : (
            <>
              Helps us fix crashes and setup issues. Never includes your work, prompts, URLs, or
              logins.{" "}
              <a href={telemetryDocsUrl} rel="noreferrer" target="_blank">
                What we collect
              </a>
            </>
          )
        }
        action={
          <input
            aria-label="Share anonymous usage and crash counts"
            checked={telemetry.enabled}
            className="switch"
            disabled={pending || lockedByEnv || pausedForSession}
            onChange={(event) => toggle(event.currentTarget.checked)}
            role="switch"
            type="checkbox"
          />
        }
      />
    </SettingsGroup>
  );
}

/**
 * Onboarding Step 1 privacy toggle. Desktop holds all events in memory with no
 * flush timer until the person leaves Step 1, so turning this off sends zero
 * telemetry packets.
 */
export function SetupTelemetryControl({
  bridge,
}: {
  readonly bridge?: DesktopTelemetryBridge | null | undefined;
} = {}) {
  const telemetry = useDesktopTelemetry(bridge);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  if (!telemetry?.available) return null;

  const lockedByEnv = telemetry.envDisabledBy !== null;
  const pausedForSession = !lockedByEnv && telemetry.preferenceEnabled && !telemetry.enabled;
  const toggle = (enabled: boolean) => {
    if (pending || lockedByEnv || pausedForSession) return;
    setPending(true);
    setError(false);
    void setDesktopTelemetryEnabled(enabled, bridge)
      .catch(() => setError(true))
      .finally(() => setPending(false));
  };

  return (
    <SetupList label="Privacy">
      <SwitchRow
        checked={telemetry.enabled}
        detail={
          error
            ? "Couldn’t change telemetry. Try again."
            : lockedByEnv
              ? `Turned off by ${telemetry.envDisabledBy}.`
              : pausedForSession
                ? "Paused for this session (couldn’t check your shell environment)."
                : "Share anonymous setup and crash counts. Never your work, prompts, or logins."
        }
        disabled={pending || lockedByEnv || pausedForSession}
        label="Help improve Opensteer"
        onChange={toggle}
      />
    </SetupList>
  );
}
