import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Link, Outlet, Route, Routes, useLocation, useOutletContext } from "react-router";
import { selectedDeploymentFrom } from "../../desktop/desktop-deployment-selection.js";
import { useConnectionPillSlot } from "../connection-shell.js";
import { useMediaQuery } from "../../ui-utils.js";
import { ShellContext, useShell } from "../app-shell.js";
import { Dialog } from "../dialog.js";
import { PluginConnectWindow, type PluginConnectInput } from "../plugins/plugin-connect.js";
import { useVoiceValue } from "@opensteer/client/react";
import { VoiceButton, VoiceDock } from "../voice.js";
import { Icon } from "../icon.js";
import {
  settingsDeploymentName,
  settingsItems,
  settingsSectionForPath,
  type SettingsSection,
} from "./copy.js";
import { settingsFillQuery } from "../workspace/navigation.js";
import { SettingsNavigation } from "./settings-navigation.js";
import { SectionHeader, SettingsDestination, type SettingsView } from "./primitives.js";
import { MessagingPage } from "../messaging-page.js";
import { AccountSection } from "./sections/account.js";
import { AiEnginesSection } from "./sections/ai-engines.js";
import { IdleCompactionSection } from "./sections/idle-compaction.js";
import { UsageLimitRecoverySection } from "./sections/usage-limit-recovery.js";
import { BrowserProfilesSection } from "./sections/browser-profiles.js";
import { ChromeSection } from "./sections/chrome.js";
import { GeneralSection } from "./sections/general.js";
import { PasswordsSection } from "./sections/passwords.js";
import { SetupOpensteerSection } from "./sections/setup-opensteer.js";
import { PluginsArea } from "../plugins/plugins-area.js";
import { DevicesSection } from "../devices/devices-page.js";
import { DeviceRulePage } from "../access/device.js";
import { LegacyTool } from "../access/plugins.js";
import { DevicePage } from "../devices/device-page.js";
import { DeviceDataToolsPage } from "../devices/device-data-tools.js";
import { OtherDevicePage } from "../devices/other-device-page.js";

// Loaded with its page so connections cost nothing on attach.
const ExternalAgentsSection = lazy(() =>
  import("./sections/external-agents.js").then((module) => ({
    default: module.ExternalAgentsSection,
  })),
);

interface SettingsContext extends ShellContext {
  settingsView: SettingsView;
}

type SettingsRouteSection =
  SettingsSection | "ai-engines" | "chrome" | "browser-profiles" | "passwords";

const titleId = "settings-title";

/**
 * Settings, one dialog over the workspace: its sections on the left, the one open on the right.
 * It stays open while the person moves between sections, so only the right side changes. Closing
 * returns to the workspace exactly as it was left. On a narrow window it fills the screen and the
 * sections are a list of their own, each section opening over it.
 */
export function SettingsShell() {
  const shell = useShell();
  const voice = useVoiceValue(({ phase, notice }) => phase !== "idle" || notice !== null);
  const location = useLocation();
  const mobile = useMediaQuery(settingsFillQuery);
  const [listAt, setListAt] = useState<string | null>(null);
  const [main, setMain] = useState<HTMLDivElement | null>(null);
  useConnectionPillSlot(main);
  const openList = useCallback(() => setListAt(location.key), [location.key]);
  const deployment = selectedDeploymentFrom(shell.deploymentAccess, shell.desktopDeployment);
  const identity = shell.snapshot.identityConfig;
  const kind = deployment?.kind ?? identity?.deployment.kind;
  const view = useMemo<SettingsView | null>(
    () =>
      kind
        ? {
            deployment,
            kind,
            machineOwner: identity?.machineOwner === true,
            name: settingsDeploymentName({ deployment, identityConfig: identity }),
            facts: {
              desktop: shell.desktopBridge !== null,
              onThisComputer: deployment?.onThisComputer ?? false,
              remote:
                deployment?.access === "connect" ||
                deployment?.access === "private" ||
                (shell.desktopBridge === null &&
                  shell.snapshot.sessionSurface === "personal-remote"),
            },
          }
        : null,
    [deployment, identity, kind, shell.desktopBridge, shell.snapshot.sessionSurface],
  );
  // Opened from Settings, the window is drawn in it, in its look, and outlasts the page that asked.
  const [pluginConnect, openPluginConnect] = useState<PluginConnectInput | null>(null);
  const context = useMemo(
    () =>
      view
        ? ({
            ...shell,
            openMobileNavigation: openList,
            openPluginConnect,
            settingsView: view,
          } satisfies SettingsContext)
        : null,
    [shell, openList, view],
  );

  const listShown = mobile && listAt === location.key;
  useEffect(() => setListAt(null), [location.key, mobile]);
  const section = settingsSectionForPath(location.pathname);
  const title = section ? settingsItems[section].label : "Settings";

  return (
    <Dialog
      large
      labelledBy={titleId}
      onClose={shell.leaveSettings}
      title={title}
      actions={voice ? null : <VoiceButton compact />}
      footer={voice ? <VoiceDock settings /> : null}
    >
      {view && context ? (
        <div className="settings-layout">
          <SettingsNavigation
            mobile={mobile}
            open={listShown}
            onOpen={openList}
            onDismiss={() => setListAt(null)}
          />
          <div
            className="settings-layout__main"
            ref={setMain}
            inert={listShown}
            aria-hidden={listShown}
          >
            <ShellContext value={context}>
              <Outlet context={context} />
              {pluginConnect ? (
                <PluginConnectWindow
                  input={pluginConnect}
                  onClose={() => openPluginConnect(null)}
                />
              ) : null}
            </ShellContext>
          </div>
        </div>
      ) : (
        <p className="settings-footnote" role="status">
          Loading settings…
        </p>
      )}
    </Dialog>
  );
}

export function SettingsSectionRoute({ section }: { readonly section: SettingsRouteSection }) {
  const { settingsView: view, hostClient } = useOutletContext<SettingsContext>();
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
          <Route path="other/:pluginId" element={<OtherDevicePage />} />
          <Route path=":deviceId" element={<DevicePage />} />
          {hostClient.accessRulesAvailable?.() ? (
            <>
              <Route path=":deviceId/apps" element={<DeviceRulePage page="apps" />} />
              <Route path=":deviceId/files" element={<DeviceRulePage page="files" />} />
              <Route path=":deviceId/plugins" element={<DeviceRulePage page="plugins" />} />
            </>
          ) : null}
          <Route
            path=":deviceId/tools/:connectionId"
            element={hostClient.accessRulesAvailable?.() ? <LegacyTool /> : <DeviceDataToolsPage />}
          />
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
    case "general":
      content = <GeneralSection view={view} />;
      break;
  }
  return <SettingsPage>{content}</SettingsPage>;
}

/**
 * A routed Settings page: one scrolling column under the section's own title. On a narrow window
 * a way back to the list of sections sits above it.
 */
export function SettingsPage({ children }: { readonly children: ReactNode }) {
  const { openMobileNavigation, hostClient } = useShell();
  const location = useLocation();
  const content = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const node = content.current;
    if (!node) return;
    const apps = location.pathname.endsWith("/apps");
    if (location.hash && !apps) return;
    node.scrollTop = 0;
    if (
      !hostClient.accessRulesAvailable?.() ||
      !["devices", "plugins", "external-agents"].includes(location.pathname.split("/")[2] ?? "")
    )
      return;
    const focus = () => {
      if (location.hash) {
        const row = document.getElementById(location.hash.slice(1));
        if (row && node.contains(row)) {
          row.querySelector<HTMLElement>("select,button")?.focus();
          return true;
        }
      }
      const heading = node.querySelector<HTMLElement>("h1");
      if (!heading) return false;
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
      return true;
    };
    if (focus()) return;
    const observer = new MutationObserver(() => {
      if (focus()) observer.disconnect();
    });
    observer.observe(node, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [location, hostClient]);

  return (
    <div className="page settings">
      <div className="settings__bar">
        <button
          aria-controls="settings-navigation"
          className="settings__list"
          onClick={openMobileNavigation}
          type="button"
        >
          <Icon name="arrow-left" />
          Settings
        </button>
      </div>
      <div className="settings-content" ref={content}>
        <SettingsDestination value={location}>
          <div className="settings-content__inner">{children}</div>
        </SettingsDestination>
      </div>
    </div>
  );
}

export function SettingsNotFound() {
  return (
    <SettingsPage>
      <SectionHeader title="Setting not found" lead="Choose a section from Settings to continue." />
      <Link className="btn" to="/settings/ai">
        AI
      </Link>
    </SettingsPage>
  );
}
