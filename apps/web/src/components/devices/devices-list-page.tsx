import { SettingsPage } from "../settings/settings-shell.js";
import { settingsItems } from "../settings/copy.js";
import { DevicesSection } from "./devices-page.js";

/** Devices, a page of its own at `/devices`, in the page frame Settings' sections use. */
export function DevicesListPage() {
  return (
    <SettingsPage title={settingsItems.devices.label}>
      <DevicesSection />
    </SettingsPage>
  );
}
