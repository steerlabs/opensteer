import { useContext, useMemo, type ComponentProps } from "react";
import { useCloudHomeDestination } from "./desktop/cloud-home-selection.js";
import { Navigate, Route, Routes } from "react-router";
import { settingsRedirects } from "@opensteer/client/settings";
import { AppShell, PlaceStage } from "./components/app-shell.js";
import { later } from "./components/later.js";
import { HomeRoute } from "./components/home/home-route.js";
import { settingsSections } from "./components/settings/copy.js";
import { SettingsRedirect } from "./components/settings/settings-redirect.js";
import { LiveRedirect } from "./components/workspace/live-redirect.js";
import { phoneQuery } from "./components/workspace/workspace-context.js";
import {
  SettingsAddressContext,
  SettingsLayerContext,
  useSettingsAddresses,
} from "./components/workspace/navigation.js";

// Home and the task list are the first page. Every other page's code comes after it, in the order a
// person is likely to want it (`loadTheRest`).
const ThreadRoute = later(async () => (await import("./components/thread-view.js")).ThreadRoute);
const SettingsShell = later(
  async () => (await import("./components/settings/settings-shell.js")).SettingsShell,
);
const SettingsSectionRoute = later(
  async () => (await import("./components/settings/settings-shell.js")).SettingsSectionRoute,
);
const SettingsNotFound = later(
  async () => (await import("./components/settings/settings-shell.js")).SettingsNotFound,
);
const AutomationsPage = later(
  async () => (await import("./components/automations/automations-page.js")).AutomationsPage,
);
const AutomationDetailPage = later(
  async () => (await import("./components/automations/automation-detail.js")).AutomationDetailPage,
);
const AutomationEditorPage = later(
  async () => (await import("./components/automations/automation-editor.js")).AutomationEditorPage,
);
const AppsPage = later(async () => (await import("./components/apps/apps-page.js")).AppsPage);
const AgentViewRoute = later(
  async () => (await import("./components/agent-view.js")).AgentViewRoute,
);
const VoiceRoute = later(async () => (await import("./components/voice-route.js")).VoiceRoute);
const SetupPage = later(
  async () => (await import("./components/first-run/setup-page.js")).SetupPage,
);

/**
 * Starts on the code of what this address shows, while the Home is still being asked who this is:
 * on a good line it is here before there is anything to draw.
 */
export function fetchPageFor({ pathname, search }: Pick<Location, "pathname" | "search">): void {
  const page = (
    {
      tasks: ThreadRoute,
      settings: SettingsShell,
      automations: AutomationsPage,
      apps: AppsPage,
      agents: AgentViewRoute,
      voice: VoiceRoute,
      "get-started": SetupPage,
    } as Record<string, { fetch(): Promise<void> }>
  )[pathname.split("/")[1] ?? ""];
  void page?.fetch();
  // On a wide window the page, app or phone kept beside the conversation is drawn at once.
  if (new URLSearchParams(search).has("panel") || !window.matchMedia(phoneQuery).matches)
    void PlaceStage.fetch();
}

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
  useCloudHomeDestination(desktopDeployment?.id);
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
