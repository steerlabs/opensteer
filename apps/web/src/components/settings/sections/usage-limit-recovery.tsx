import {
  usageLimitRecoverySettingHelp,
  usageLimitRecoverySettingTitle,
} from "@opensteer/client/host";
import { useUsageLimitRecoverySettings } from "@opensteer/client/react";
import { useShell } from "../../app-shell.js";
import { SettingsError, SettingsGroup, SettingsRow, SettingsSwitch } from "../primitives.js";

export function UsageLimitRecoverySection() {
  const { hostClient } = useShell();
  const form = useUsageLimitRecoverySettings(hostClient);
  if (form === null) return null;
  return (
    <SettingsGroup heading={null} headingId="usage-limit-recovery">
      <SettingsRow
        action={
          <SettingsSwitch
            checked={form.policy.autoResume}
            disabled={form.pending}
            label={usageLimitRecoverySettingTitle}
            onChange={(autoResume) => form.save({ autoResume })}
          />
        }
        detail={usageLimitRecoverySettingHelp}
        title={usageLimitRecoverySettingTitle}
      />
      <SettingsError message={form.error} />
    </SettingsGroup>
  );
}
