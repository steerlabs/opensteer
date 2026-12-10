import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Link, NavLink, Outlet, Route, Routes, useLocation, useOutletContext } from "react-router";
import { selectedDeploymentFrom } from "../../desktop/desktop-deployment-selection.js";
import { useConnectionPillSlot } from "../connection-shell.js";
import { useMediaQuery } from "../../ui-utils.js";
import { ShellContext, useShell } from "../app-shell.js";
import { Dialog } from "../dialog.js";
import { Icon, type IconName } from "../icon.js";
import {
  settingsDeploymentName,
  settingsItem,
  settingsItems,
  settingsPlaceDetail,
  settingsRail,
  settingsSectionForPath,
  type SettingsRailItem,
  type SettingsSectionId,
} from "./copy.js";
import { SectionHeader, type SettingsView } from "./primitives.js";
import { MessagingPage } from "../messaging-page.js";
import { AccountSection } from "./sections/account.js";
import { AiEnginesSection } from "./sections/ai-engines.js";
import { IdleCompactionSection } from "./sections/idle-compaction.js";
import { BrowserProfilesSection } from "./sections/browser-profiles.js";
import { ChromeSection } from "./sections/chrome.js";
import { GeneralSection } from "./sections/general.js";
import { PasswordsSection } from "./sections/passwords.js";
import { SetupOpensteerSection } from "./sections/setup-opensteer.js";
import { PluginsArea } from "../plugins/plugins-area.js";
import { DevicesSection } from "../devices/devices-page.js";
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

/** A section Settings routes to; Apps and Computers survive only as older addresses. */
export type SettingsRouteSection = Exclude<SettingsSectionId, "apps" | "computers">;

const titleId = "settings-title";

/**
 * Settings, one dialog over the workspace: its sections on the left, the one open on the right.
 * It stays open while the person moves between sections, so only the right side changes. Closing
 * returns to the workspace exactly as it was left. On a narrow window it fills the screen and the
 * sections are a list of their own, each section opening over it.
 */
export function SettingsShell() {
  const shell = useShell();
  const location = useLocation();
  const mobile = useMediaQuery("(max-width: 900px)");
  const [listOpen, setListOpen] = useState(false);
  const navigationRef = useRef<HTMLElement>(null);
  const [main, setMain] = useState<HTMLDivElement | null>(null);
  useConnectionPillSlot(main);
  const openList = useCallback(() => setListOpen(true), []);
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
  const context = useMemo(
    () =>
      view
        ? ({
            ...shell,
            openMobileNavigation: openList,
            settingsView: view,
          } satisfies SettingsContext)
        : null,
    [shell, openList, view],
  );

  useEffect(() => setListOpen(false), [location.pathname]);
  const listShown = mobile && listOpen;
  useEffect(() => {
    if (!listShown) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    navigationRef.current
      ?.querySelector<HTMLElement>(".settings-navigation__link.is-active, a[href]")
      ?.focus();
    return () => {
      if (opener?.isConnected) opener.focus();
    };
  }, [listShown]);

  const section = settingsSectionForPath(location.pathname);
  const title = section ? settingsItems[section].label : "Settings";

  function trapList(event: React.KeyboardEvent<HTMLElement>) {
    if (!listShown || event.key !== "Tab") return;
    const links = navigationRef.current?.querySelectorAll<HTMLElement>(
      "a[href],button:not([disabled])",
    );
    const first = links?.[0];
    const last = links?.[links.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  }

  return (
    <Dialog large labelledBy={titleId} onClose={shell.leaveSettings} title={title}>
      {view && context ? (
        <div className="settings-layout">
          <aside
            aria-label="Settings sections"
            className={`settings-navigation${listShown ? " settings-navigation--open" : ""}`}
            id="settings-navigation"
            onKeyDown={trapList}
            ref={navigationRef}
          >
            <p className="settings-navigation__title">Settings</p>
            <SettingsRail view={view} />
            <div className="settings-navigation__account">
              <Link
                to="/settings/general"
                className="settings-navigation__connection"
                aria-label={`About ${view.name}`}
                title={view.name}
              >
                <span className="settings-navigation__connection-name">{view.name}</span>
                <span className="settings-navigation__connection-detail">
                  {settingsPlaceDetail({
                    facts: view.facts,
                    kind: view.kind,
                    publicOrigin: identity?.publicOrigin,
                  })}
                </span>
              </Link>
            </div>
          </aside>
          <div
            className="settings-layout__main"
            ref={setMain}
            inert={listShown}
            aria-hidden={listShown}
          >
            <ShellContext value={context}>
              <Outlet context={context} />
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

/**
 * The sections, in two groups: what this Opensteer connects to, then how it thinks, signs in and
 * runs. Set up Opensteer leads while it has something to show.
 */
function SettingsRail({ view }: { readonly view: SettingsView }) {
  return (
    <nav className="settings-navigation__links" aria-label="Settings sections">
      <SettingsNavigationLink item={settingsItem("setup", view.kind)} />
      {settingsRail(view.kind).map((group) => (
        <div className="settings-navigation__group" key={group[0]?.id}>
          {group.map((item) => (
            <SettingsNavigationLink item={item} key={item.id} />
          ))}
        </div>
      ))}
    </nav>
  );
}

/** Each section's glyph in the list, so a section is found by shape before its name is read. */
const sectionIcons: Readonly<Partial<Record<SettingsSectionId, IconName>>> = {
  account: "user",
  ai: "sparkles",
  devices: "devices",
  "external-agents": "agents",
  general: "sliders",
  messaging: "message",
  plugins: "puzzle",
  setup: "check-circle",
  "sign-ins": "key",
};

function SettingsNavigationLink({ item }: { readonly item: SettingsRailItem }) {
  const icon = sectionIcons[item.id];
  return (
    <NavLink
      to={`/settings/${item.id}`}
      className={({ isActive }) => `settings-navigation__link${isActive ? " is-active" : ""}`}
    >
      {icon ? <Icon name={icon} /> : null}
      {item.label}
    </NavLink>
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
        <>
          <AiEnginesSection />
          <IdleCompactionSection />
        </>
      );
      break;
    case "account":
      content = <AccountSection />;
      break;
    case "external-agents":
      content = (
        <Suspense fallback={<p role="status">Loading external agents…</p>}>
          <ExternalAgentsSection client={hostClient} view={view} />
        </Suspense>
      );
      break;
    case "chrome":
      content = (
        <>
          <SectionHeader title={settingsItem(section, view.kind).label} />
          <ChromeSection />
        </>
      );
      break;
    case "browser-profiles":
      content = (
        <>
          <SectionHeader title={settingsItem(section, view.kind).label} />
          <BrowserProfilesSection />
        </>
      );
      break;
    case "passwords":
      content = (
        <>
          <SectionHeader title={settingsItem(section, view.kind).label} />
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
          <Route path=":deviceId/tools/:connectionId" element={<DeviceDataToolsPage />} />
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
  const { openMobileNavigation } = useShell();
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
      <div className="settings-content">
        <div className="settings-content__inner">{children}</div>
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
