import { lazy, Suspense } from "react";
import { Route, Routes } from "react-router";
import type { HostClient } from "@opensteer/client/host";
import { settingsItems } from "./copy.js";
import { SectionHeader, type SettingsView } from "./primitives.js";
import { SectionUnavailable, type SettingsRouteSection } from "./settings-shell.js";
import { MessagingPage } from "../messaging-page.js";
import { AccountSection } from "./sections/account.js";
import { AiEnginesSection } from "./sections/ai-engines.js";
import { IdleCompactionSection } from "./sections/idle-compaction.js";
import { UsageLimitRecoverySection } from "./sections/usage-limit-recovery.js";
import { BrowserProfilesSection } from "./sections/browser-profiles.js";
import { ChromeSection } from "./sections/chrome.js";
import { PasswordsSection } from "./sections/passwords.js";
import { SetupOpensteerSection } from "./sections/setup-opensteer.js";
import { PluginsArea } from "../plugins/plugins-area.js";
import { DevicesSection } from "../devices/devices-page.js";
import { DeviceRulePage } from "../access/device.js";
import { DevicePage } from "../devices/device-page.js";

// Loaded with its page so connections cost nothing on attach.
const ExternalAgentsSection = lazy(() =>
  import("./sections/external-agents.js").then((module) => ({
    default: module.ExternalAgentsSection,
  })),
);

// Nobody without a company loads it, but for a link that names one.
const CompanySection = lazy(() =>
  import("../company/company-page.js").catch(() => ({
    default: () => <SectionUnavailable section="company" />,
  })),
);

export default function SettingsSections({
  section,
  view,
  hostClient,
}: {
  readonly section: Exclude<SettingsRouteSection, "general">;
  readonly view: SettingsView;
  readonly hostClient: HostClient;
}) {
  let content;
  switch (section) {
    case "setup":
      content = <SetupOpensteerSection view={view} />;
      break;
    case "ai":
    case "ai-engines":
      content = (
        <AiEnginesSection>
          <UsageLimitRecoverySection />
          <IdleCompactionSection />
        </AiEnginesSection>
      );
      break;
    case "account":
      content = <AccountSection />;
      break;
    case "company":
      content = (
        <Suspense fallback={null}>
          <CompanySection />
        </Suspense>
      );
      break;
    case "external-agents":
      content = (
        <Suspense fallback={<p role="status">Loading connected agents…</p>}>
          <ExternalAgentsSection client={hostClient} view={view} />
        </Suspense>
      );
      break;
    case "chrome":
      content = (
        <>
          <SectionHeader title={settingsItems[section].label} />
          <ChromeSection />
        </>
      );
      break;
    case "browser-profiles":
      content = (
        <>
          <SectionHeader title={settingsItems[section].label} />
          <BrowserProfilesSection />
        </>
      );
      break;
    case "passwords":
      content = (
        <>
          <SectionHeader title={settingsItems[section].label} />
          <PasswordsSection />
        </>
      );
      break;
    case "plugins":
      content = <PluginsArea />;
      break;
    case "messaging":
      content = <MessagingPage embedded />;
      break;
    case "devices":
      content = (
        <Routes>
          <Route index element={<DevicesSection />} />
          <Route path=":deviceId" element={<DevicePage />} />
          <Route path=":deviceId/apps" element={<DeviceRulePage page="apps" />} />
          <Route path=":deviceId/files" element={<DeviceRulePage page="files" />} />
        </Routes>
      );
      break;
    case "sign-ins":
      content = (
        <>
          <SectionHeader title="Sign-ins" />
          <ChromeSection />
          <BrowserProfilesSection />
          <PasswordsSection />
        </>
      );
      break;
  }
  return content;
}
