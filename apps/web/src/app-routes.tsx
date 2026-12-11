import { useContext, useMemo, type ComponentProps } from "react";
import { Navigate, Route, Routes } from "react-router";
import { settingsRedirects } from "@opensteer/client/settings";
import { AppShell } from "./components/app-shell.js";
import { AppsPage } from "./components/apps/apps-page.js";
import { AutomationDetailPage } from "./components/automations/automation-detail.js";
import { AutomationEditorPage } from "./components/automations/automation-editor.js";
import { AutomationsPage } from "./components/automations/automations-page.js";
import { SetupPage } from "./components/first-run/setup-page.js";
import { HomeRoute } from "./components/home/home-route.js";
import { SettingsRedirect } from "./components/settings/settings-redirect.js";
import {
  SettingsNotFound,
  SettingsSectionRoute,
  SettingsShell,
  type SettingsRouteSection,
} from "./components/settings/settings-shell.js";
import { AgentViewRoute } from "./components/agent-view.js";
import { ThreadRoute } from "./components/thread-view.js";
import { VoiceRoute } from "./components/voice-route.js";
import { LiveRedirect } from "./components/workspace/live-redirect.js";
import {
  SettingsAddressContext,
  SettingsLayerContext,
  useSettingsAddresses,
} from "./components/workspace/navigation.js";

type ShellProps = Omit<ComponentProps<typeof AppShell>, "children" | "settings">;

/**
 * Every address the app answers. The workspace renders against its background address, so it
 * stays exactly as it was while Settings, routed at the real address, opens over it.
 */
export function AppRoutes({
  deploymentAccess = null,
  desktopBridge = null,
  desktopDeployment = null,
  hostClient,
  notificationTarget = null,
  onNotificationTargetOpened,
}: ShellProps) {
  const { background, layer, settings } = useSettingsAddresses();
  // Held while only Settings moves, so moving between its sections never redraws the workspace.
  const workspace = useMemo(
    () => (
      <Routes location={background}>
        <Route
          path="*"
          element={
            <AppShell
              deploymentAccess={deploymentAccess}
              desktopBridge={desktopBridge}
              desktopDeployment={desktopDeployment}
              hostClient={hostClient}
              notificationTarget={notificationTarget}
              onNotificationTargetOpened={onNotificationTargetOpened}
              settings={<SettingsRoutes />}
            >
              <WorkspaceRoutes />
            </AppShell>
          }
        />
      </Routes>
    ),
    [
      background,
      deploymentAccess,
      desktopBridge,
      desktopDeployment,
      hostClient,
      notificationTarget,
      onNotificationTargetOpened,
    ],
  );
  return (
    <SettingsLayerContext value={layer}>
      <SettingsAddressContext value={settings}>{workspace}</SettingsAddressContext>
    </SettingsLayerContext>
  );
}

/** The conversation area's pages: Home, a task, and the pages beside them. */
function WorkspaceRoutes() {
  return (
    <Routes>
      <Route index element={<HomeRoute />} />
      <Route path="tasks/:threadId" element={<ThreadRoute />} />
      <Route path="agents/:connectionId" element={<AgentViewRoute />} />
      <Route path="voice" element={<VoiceRoute />} />
      <Route path="live" element={<LiveRedirect />} />
      <Route path="get-started" element={<SetupPage />} />
      <Route path="triggers" element={<SettingsRedirect from="/triggers" to="/automations" />} />
      <Route path="automations" element={<AutomationsPage />} />
      <Route path="apps" element={<AppsPage />} />
      <Route path="automations/:triggerId" element={<AutomationDetailPage />} />
      <Route path="automations/:triggerId/edit" element={<AutomationEditorPage />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

const settingsSections: readonly SettingsRouteSection[] = [
  "setup",
  "general",
  "account",
  "messaging",
  "external-agents",
  "devices",
  "ai",
  "plugins",
  "sign-ins",
];

/** Settings, at the real address, while it is open; older addresses of its pages lead into it. */
function SettingsRoutes() {
  const location = useContext(SettingsAddressContext);
  if (!location) return null;
  return (
    <Routes location={location}>
      <Route path="settings" element={<SettingsShell />}>
        <Route index element={<SettingsRedirect from="/settings" to="/settings/general" />} />
        {settingsSections.map((section) => (
          <Route
            key={section}
            path={`${section}/*`}
            element={<SettingsSectionRoute section={section} />}
          />
        ))}
        <Route path="sign-ins/chrome/*" element={<SettingsSectionRoute section="chrome" />} />
        <Route
          path="sign-ins/browsers/*"
          element={<SettingsSectionRoute section="browser-profiles" />}
        />
        <Route path="sign-ins/passwords/*" element={<SettingsSectionRoute section="passwords" />} />
        {settingsRedirects
          .filter(([from]) => from.startsWith("/settings/"))
          .map(([from, to]) => (
            <Route
              key={from}
              path={`${from.slice(10)}/*`}
              element={<SettingsRedirect from={from} to={to} />}
            />
          ))}
        <Route path="*" element={<SettingsNotFound />} />
      </Route>
      {settingsRedirects
        .filter(([from]) => !from.startsWith("/settings/"))
        .map(([from, to]) => (
          <Route
            key={from}
            path={`${from.slice(1)}/*`}
            element={<SettingsRedirect from={from} to={to} />}
          />
        ))}
    </Routes>
  );
}
