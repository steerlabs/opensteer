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
import { Link, Outlet, useLocation, useOutletContext } from "react-router";
import { selectedDeploymentFrom } from "../../desktop/desktop-deployment-selection.js";
import { useConnectionPillSlot } from "../connection-shell.js";
import { useMediaQuery } from "../../ui-utils.js";
import { ShellContext, useShell } from "../app-shell.js";
import { Dialog } from "../dialog.js";
import { PluginConnectWindow, type PluginConnectInput } from "../plugins/plugin-connect.js";
import { useVoiceValue } from "@opensteer/client/react";
import { observeResize } from "@opensteer/shared/resizeObserver";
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
import { GeneralSection } from "./sections/general.js";
import { InlineFailure } from "../notice.js";

const SettingsSections = lazy(() =>
  import("./settings-sections.js").catch(() => ({ default: SectionUnavailable })),
);

export function SectionUnavailable({ section }: { readonly section: SettingsRouteSection }) {
  return (
    <>
      <SectionHeader title={settingsItems[section].label} />
      <InlineFailure action={{ label: "Reload", run: () => window.location.reload() }}>
        This section couldn’t load. Check your connection and reload Opensteer.
      </InlineFailure>
    </>
  );
}

interface SettingsContext extends ShellContext {
  settingsView: SettingsView;
}

export type SettingsRouteSection =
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
  return (
    <SettingsPage>
      {/* Let the new heading replace the previous page even during a router transition. */}
      <Suspense
        key={section}
        fallback={
          <div inert>
            <SectionHeader title={settingsItems[section].label} />
          </div>
        }
      >
        {section === "general" ? (
          <GeneralSection view={view} />
        ) : (
          <SettingsSections section={section} view={view} hostClient={hostClient} />
        )}
      </Suspense>
    </SettingsPage>
  );
}

/**
 * A routed Settings page: one scrolling column under the section's own title. On a narrow window
 * a way back to the list of sections sits above it.
 */
export function SettingsPage({ children }: { readonly children: ReactNode }) {
  const { openMobileNavigation } = useShell();
  const location = useLocation();
  const content = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const node = content.current;
    if (!node) return;
    const apps = location.pathname.endsWith("/apps");
    if (location.hash && !apps) return;
    node.scrollTop = 0;
    if (!["devices", "plugins", "external-agents"].includes(location.pathname.split("/")[2] ?? ""))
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
      // The heading shown while the section arrives is replaced along with its focus.
      if (!heading || heading.closest("[inert]")) return false;
      heading.tabIndex = -1;
      // A window opened over the page keeps the keyboard, as the one connecting a new plugin does.
      const over = document.activeElement?.closest('[role="dialog"]');
      if (!over || over === node.closest('[role="dialog"]')) heading.focus({ preventScroll: true });
      return true;
    };
    if (focus()) return;
    const observer = new MutationObserver(() => {
      if (focus()) observer.disconnect();
    });
    observer.observe(node, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [location]);

  // A notice shrinks the pane in a wide window and adds scrolling padding on a phone.
  // Keep the end in view when either change would push Stop below it.
  useLayoutEffect(() => {
    const node = content.current;
    if (!node) return;
    let pane = node.clientHeight;
    let padding = parseFloat(getComputedStyle(node).paddingTop) || 0;
    let tall = window.innerHeight;
    return observeResize([node], () => {
      const nextPadding = parseFloat(getComputedStyle(node).paddingTop) || 0;
      const added = nextPadding - padding;
      const atEnd = node.scrollTop + pane >= node.scrollHeight - added - 1;
      if (
        atEnd &&
        (node.clientHeight < pane || (added > 0 && node.scrollTop > 0)) &&
        window.innerHeight === tall
      )
        node.scrollTop = node.scrollHeight;
      padding = nextPadding;
      pane = node.clientHeight;
      tall = window.innerHeight;
    });
  }, []);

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
