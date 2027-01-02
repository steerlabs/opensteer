import { browserHomeWake } from "./host/bookmark.js";
import { returnToPlace } from "./account/sign-in-stands.js";
import { browserLiveness } from "./host/browser-liveness.js";
import { browserHostAccess } from "./host/browser-host-access.js";
import { initializeBrowserMessageOutbox } from "./host/message-outbox.js";
import { AppErrorBoundary } from "./components/app-error-boundary.js";
import { AppUpdateProvider } from "./components/app-update.js";
import { DictationContext } from "./components/dictation.js";
import { StrictMode } from "react";
import { StartupFailure } from "./components/onboarding-card.js";
import { installDictation } from "./desktop/dictation-runtime.js";

import { createRoot } from "react-dom/client";
import { startPictureAfterMs } from "./start-picture.js";
import { removeRetiredStorage } from "./host/retired-storage.js";
import { desktopBridge } from "./desktop/desktop-bridge.js";
import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/fraunces/wght.css";
import "@fontsource-variable/fraunces/wght-italic.css";
import "./styles/index.css";
import { initializeDesktopWindowChrome } from "./desktop/window-controls-overlay.js";
import { installPageVisibilityAttribute, syncPageVisibilityBridge } from "./page-visibility.js";
import { customInterface, markStandardInterface } from "./standard-interface.js";

import { AuthSessionIdSchema } from "@opensteer/core";
import { personalWebBuildId } from "@opensteer/protocol";
import { chromeConnectPagePath, unwrapRpcResult } from "@opensteer/client/host";

markStandardInterface();
installPageVisibilityAttribute();

const root = document.getElementById("root");

if (!root) {
  throw new Error("Opensteer web root was not found.");
}

// What earlier builds wrote and nothing reads goes first, private text included.
removeRetiredStorage(safeLocalStorage());
const appRoot = createRoot(root);
// Whoever has the start picture before them sees the connecting screen take its place at once.
const startPicture = document.getElementById("start-picture");
const startPictureSeen = () => {
  const [painted] = performance.getEntriesByName("first-contentful-paint");
  return (
    startPicture?.isConnected === true &&
    painted !== undefined &&
    performance.now() - painted.startTime > startPictureAfterMs
  );
};
const dictation = installDictation(desktopBridge()?.dictation);
const reactRoot = {
  render: (children: React.ReactNode) =>
    appRoot.render(
      <DictationContext value={dictation}>
        <AppErrorBoundary>{children}</AppErrorBoundary>
      </DictationContext>,
    ),
};

/** The desktop's guide beside System Settings, and the window showing where its icon is dragged. */
const permissionGuidePath = "/permission-guide";

async function renderOpensteer(): Promise<void> {
  // Chrome lands here from a link. The fragment is a one-use code: read it once
  // and take it out of the address bar and history before anything renders.
  if (window.location.pathname === chromeConnectPagePath) {
    // Only once the page is here: a load that lost it is tried again with the code.
    const { ChromeConnectPage } = await import("./components/chrome/chrome-connect-page.js");
    const fragment = window.location.hash;
    window.history.replaceState(null, "", window.location.pathname);
    reactRoot.render(
      <StrictMode>
        <ChromeConnectPage fragment={fragment} />
      </StrictMode>,
    );
    return;
  }
  returnToPlace();
  const nativeBridge = desktopBridge();
  const bridge = nativeBridge ?? (await resolveDesktopPreviewBridge());
  // The guide is its own window with its own document: one card, the bridge it drives, and no Host
  // client — nothing about a Deployment belongs in it. The dev preview bridge reaches it too, so
  // the card can be looked at in a browser.
  if (bridge && window.location.pathname.startsWith(permissionGuidePath)) {
    const { PermissionGuideDragPage, PermissionGuidePage } =
      await import("./desktop/permission-guide.js");
    const Page = window.location.pathname.endsWith("/drag")
      ? PermissionGuideDragPage
      : PermissionGuidePage;
    reactRoot.render(
      <StrictMode>
        <Page bridge={bridge} />
      </StrictMode>,
    );
    return;
  }
  if (bridge) {
    if (nativeBridge) initializeDesktopWindowChrome(nativeBridge);
    const { DesktopApp } = await import("./desktop/desktop-app.js");
    reactRoot.render(
      <StrictMode>
        <DesktopApp bridge={bridge} />
      </StrictMode>,
    );
    return;
  }

  let previewDesktop: Pick<
    Parameters<typeof import("./app.js").App>[0],
    "deploymentAccess" | "desktopBridge" | "desktopDeployment"
  > = {};
  const [{ App }, hostClient] = await Promise.all([
    import("./app.js").then((app) => {
      app.fetchPageFor(window.location);
      return app;
    }),
    import.meta.env.VITE_OPENSTEER_USE_MOCK === "true"
      ? Promise.all([
          import("@opensteer/client/mock"),
          import("./host/browser-host-client.js"),
          import("./host/browser-lifecycle.js"),
          import("./components/browser/browser-picture.js"),
          import("./components/browser/mock-picture-source.js"),
          import("@opensteer/client/connections"),
        ]).then(
          ([
            {
              MockHostClient,
              createMockIphoneSetupPort,
              MockCloudComputerAccount,
              mockCloudComputerScenes,
              mockCompanyScenes,
              mockMainComputerScenes,
              mockConnectedAgentScenes,
              mockAgentWorkLiveScenes,
              mockConnectedAgents,
              mockIphoneSetupScenes,
              mockSubagentScenes,
            },
            { browserPreferencesStorage },
            { browserClientLifecycle },
            { registerMediaPictureSource },
            { mockPictureSource },
            { createConnectionController, HostTransportError },
          ]) => {
            const search = new URLSearchParams(window.location.search);
            const world = search.get("mock-world");
            return mockClient();
            function mockClient() {
              const subagents = mockSubagentScenes.find(
                (scene) => scene === search.get("mock-subagents"),
              );
              // `?mock-desktop=new-mac|blocked|this-mac|home` opens the mock as the
              // desktop app would on a Mac that is new to it, can't finish setting
              // up, is one of its devices, or hosts it.
              const desktopScenario = search.get("mock-desktop");
              // `?mock-agents` seeds connected agents in each state and a consent from Grok
              // at `/mcp-authorization?request=` its id; `=expired` leaves that consent expired.
              const agents = search.has("mock-agents")
                ? (mockConnectedAgentScenes.find((scene) => scene === search.get("mock-agents")) ??
                  "seeded")
                : null;
              // `?mock-cloud=<scene>` puts an Opensteer Account with a Cloud Computer in
              // that state behind the mock desktop (`?mock-desktop=home`).
              const cloudScene =
                mockCloudComputerScenes.find((scene) => scene === search.get("mock-cloud")) ?? null;
              // `?mock-home=server|cloud`: the Home is reached at its own address, a server or
              // (with `?mock-desktop=home&mock-cloud=ready`) the person's Cloud Computer.
              const mockHome = search.get("mock-home");
              const agentFixtures = agents ? mockConnectedAgents(agents) : null;
              // `?mock-browser=<scene>`: this browser came through the Opensteer website, signed
              // in with the Account. `signed-in` is the workspace; `ended` is its sign-in ending;
              // `asleep`, `paused`, `cloud` and `server` open the page while the computer the
              // agents run on doesn't answer; `cloud-later` has a Cloud Computer stop answering
              // a moment after the workspace opens.
              const browserScene = search.get("mock-browser");
              const browserUnanswered = ["asleep", "paused", "cloud", "server"].includes(
                browserScene ?? "",
              );
              const browserAway = browserUnanswered || browserScene === "cloud-later";
              let away = browserUnanswered;
              const browserConnection = browserAway
                ? createConnectionController({
                    driver: {
                      connect: (attempt) =>
                        away
                          ? Promise.reject(new HostTransportError("unreachable"))
                          : client.openConnection(attempt),
                    },
                    ...(browserScene === "paused"
                      ? {
                          presentation: {
                            name: null,
                            target: "computer" as const,
                            route: "connect" as const,
                            signedOut: true,
                          },
                        }
                      : {}),
                  })
                : null;
              const client: InstanceType<typeof MockHostClient> = new MockHostClient({
                ...(browserScene
                  ? {
                      throughWebsite: {
                        email: "alex@example.com",
                        ...(browserScene === "cloud" || browserScene === "cloud-later"
                          ? { homeKind: "cloud-computer" as const }
                          : browserScene === "server"
                            ? { homeKind: "server" as const }
                            : {}),
                      },
                    }
                  : {}),
                ...(browserConnection ? { connectionController: browserConnection } : {}),
                ...(browserUnanswered ? { unanswered: true } : {}),
                // `?mock-access`: two agents ask for something, one of them from a task. With
                // `=files` that one asks for a computer's files, which changes something else too;
                // with `=plugin`, for a whole plugin.
                ...(search.has("mock-access")
                  ? {
                      accessAsks:
                        (["files", "plugin"] as const).find(
                          (asked) => asked === search.get("mock-access"),
                        ) ?? "seeded",
                    }
                  : {}),
                ...(cloudScene ? { portalOrigin: "https://app.opensteer.example" } : {}),
                ...(mockHome === "server" ||
                mockHome === "cloud" ||
                search.get("mock-agent-work") === "cloud-tab"
                  ? { exposure: "networked" as const }
                  : {}),
                ...agentFixtures,
                // `?mock-sessions=browser`: this window is a web browser's session.
                ...(desktopScenario === "new-mac" || desktopScenario === "blocked"
                  ? { sessions: mockUnboundSessions("Opensteer for Mac") }
                  : search.get("mock-sessions") === "browser"
                    ? { sessions: mockUnboundSessions("Chrome on Mac") }
                    : {}),
                lifecycle: browserClientLifecycle(),
                browserPreferencesStorage,
                ...(search.get("mock-suggestions") === "offered" ||
                search.get("mock-suggestions") === "started"
                  ? {
                      suggestions: {
                        setup: search.get("mock-suggestions") as "offered" | "started",
                        items: [],
                      },
                    }
                  : search.get("mock-suggestions") === "items"
                    ? {
                        suggestions: {
                          setup: "done" as const,
                          items: [
                            {
                              id: "reply-alex",
                              title: "Reply to Alex on OAuth callback fix",
                              detail: "Mail · waiting since 10:15 AM",
                              text: "Draft a concise reply to Alex confirming the OAuth callback fix is ready for staging.",
                            },
                            {
                              id: "prep-design",
                              title: "Prep notes for 2:00 PM Design Review",
                              detail: "Calendar · 3 open items from last week",
                              text: "Pull my open notes and agenda items for the 2:00 PM Design Review.",
                            },
                            {
                              id: "review-pr-418",
                              title: "Review PR #418 on mobile Home wiring",
                              detail: "GitHub · CI passed 18m ago",
                              text: "Review PR #418 and summarize any regressions or missing edge-case tests.",
                            },
                          ],
                        },
                      }
                    : {}),
                ...(world === "first-run" || world === "busy" || world === "stress"
                  ? { world }
                  : {}),
                ...(subagents ? { subagents } : {}),
                company: {
                  away: search.has("mock-company-away"),
                  ...(search.has("mock-company-account") ? { account: "none" as const } : {}),
                },
                ...(search.get("mock-company-account") === "website"
                  ? { portalOrigin: "https://app.opensteer.example" }
                  : {}),
              });
              // The scene's own connection: the mock starts only one it owns.
              browserConnection?.start();
              if (browserScene === "cloud-later")
                setTimeout(() => {
                  away = true;
                  client.goOffline();
                }, 1_500);
              if (browserScene === "ended")
                setTimeout(() => void client.rpc["auth.signOut"]({}), 1_500);
              // `?mock-asleep-step`: the computer-use task's last call was refused, a Mac asleep.
              if (search.has("mock-asleep-step")) client.mockAsleepStep();
              // `?mock-device-states`: a Device asleep and one waiting for an update.
              if (search.has("mock-device-states")) client.mockDeviceStates();
              // `?mock-main=<scene>`: the main computer as usual, moving, paused or moved.
              const mainScene = mockMainComputerScenes.find(
                (scene) => scene === search.get("mock-main"),
              );
              if (mainScene) client.mockMainComputer(mainScene);
              // `?mock-company=<scene>`: every standing with a company, the gate among them;
              // `?mock-company-away` is a device that can't join from where it is, and
              // `?mock-company-account=none|website` a Home in no Opensteer account yet, whose
              // browser can't sign it in, or can through the Account's website.
              const companyScene = mockCompanyScenes.find(
                (scene) => scene === search.get("mock-company"),
              );
              if (companyScene) client.mockCompany(companyScene);
              if (search.has("mock-task-origin")) {
                const chatgpt = agentFixtures?.connections.find(({ label }) => label === "ChatGPT");
                if (chatgpt) client.mockStartedTask(chatgpt.id);
              }
              // `?mock-agent-work`: connected agents working tasks themselves (with `?mock-agents`).
              const mockWork = search.get("mock-agent-work");
              if (mockWork !== null) {
                const livePanel = mockAgentWorkLiveScenes.find((scene) => scene === mockWork);
                client.mockAgentWork({
                  long: mockWork === "long",
                  ...(livePanel ? { livePanel } : {}),
                });
              }
              // `?mock-iphone-setup` lets this window set up iPhones as Opensteer on a Mac does,
              // playing a whole setup; `?mock-iphone-setup=<state>` holds it at one state.
              const iphoneScene = search.get("mock-iphone-setup");
              if (iphoneScene !== null)
                Object.assign(client, {
                  iphoneSetup: createMockIphoneSetupPort({
                    autoplay: !(iphoneScene in mockIphoneSetupScenes),
                    dispatch: (command) => client.dispatch(command),
                    ...(iphoneScene in mockIphoneSetupScenes
                      ? { start: iphoneScene as keyof typeof mockIphoneSetupScenes }
                      : {}),
                  }),
                });
              initializeBrowserMessageOutbox(client);
              registerMediaPictureSource(client, mockPictureSource(client));
              // The preview's own client, for journeys that count what the page sends.
              Object.assign(window, { opensteerMock: client });
              if (desktopScenario)
                return attachMockDesktop(
                  client,
                  desktopScenario,
                  cloudScene
                    ? new MockCloudComputerAccount(
                        cloudScene,
                        mockHome === "cloud" || cloudScene === "waiting"
                          ? client.getSnapshot().deploymentId
                          : null,
                      )
                    : null,
                );
              const downloadsScript = new URLSearchParams(window.location.search).get(
                "mock-downloads",
              );
              if (downloadsScript !== null) {
                return Promise.all([
                  import("./desktop/desktop-preview-bridge.js"),
                  import("@opensteer/protocol/desktop"),
                ]).then(
                  ([
                    {
                      desktopPreviewBridge,
                      desktopPreviewDownloads,
                      installDesktopPreviewHostRoute,
                    },
                    { DesktopDownloadsSnapshotSchema },
                  ]) => {
                    const initial = DesktopDownloadsSnapshotSchema.parse({
                      downloads: JSON.parse(downloadsScript),
                    });
                    const downloads = desktopPreviewDownloads(initial.downloads);
                    const bridge = desktopPreviewBridge("?desktop-preview=first-run", true);
                    if (bridge) installDesktopPreviewHostRoute(bridge);
                    Object.assign(window, {
                      opensteerDesktop: { ...bridge, downloads },
                      opensteerPreviewDownloads: downloads,
                    });
                    syncPageVisibilityBridge();
                    return client;
                  },
                );
              }
              return client;
            }
            async function attachMockDesktop(
              client: InstanceType<typeof MockHostClient>,
              scenario: string,
              cloud: InstanceType<typeof MockCloudComputerAccount> | null,
            ) {
              const [
                { desktopPreviewBridge, installDesktopPreviewHostRoute },
                { desktopSummaryFromAccess },
              ] = await Promise.all([
                import("./desktop/desktop-preview-bridge.js"),
                import("./desktop/desktop-deployment-selection.js"),
              ]);
              // Remote access on through Connect, as a Home that has it reports it.
              if (scenario !== "blocked")
                client.connectRemoteAccess("https://alex.connect.opensteer.invalid");
              const bridge = desktopPreviewBridge("?desktop-preview=first-run", true, {
                attached: {
                  id:
                    client.getSnapshot().deploymentId ?? "dep_00000000-0000-4000-8000-000000000001",
                  name: "Alex’s Opensteer",
                  origin: "https://alex.connect.opensteer.invalid",
                  hosting:
                    scenario === "home"
                      ? { environmentId: "env_00000000-0000-4000-8000-000000000001" }
                      : null,
                  runnerId:
                    scenario === "this-mac" ? "rnr_33333333-3333-4333-8333-333333333333" : null,
                },
                connectRunner: (token) => client.connectLocalRunner(token),
                host: client.rpc,
              });
              if (!bridge) return client;
              bridge.computerUseSetupApps = async (input) => {
                const runnerId = client.getSnapshot().machines.find((m) => m.kind === "home")!.id;
                return unwrapRpcResult(
                  await client.rpc["computer.apps.installed"]({ ...input, runnerId }),
                );
              };
              bridge.pickFolder = async () => ({ path: "/Users/alex/Documents" });
              // A plugin's own app: the person allows it in macOS after a moment.
              const turnOn = bridge.turnOnPermissions;
              bridge.turnOnPermissions = async (input) => {
                const { plugin } = input;
                if (plugin === undefined) return turnOn(input);
                const here =
                  scenario === "this-mac"
                    ? "rnr_33333333-3333-4333-8333-333333333333"
                    : client.getSnapshot().machines.find((m) => m.kind === "home")!.id;
                setTimeout(() => client.enginePlugins.allowApp(plugin, here), 900);
              };
              if (cloud)
                Object.assign(bridge, {
                  cloudComputerRead: () => cloud.read(),
                  cloudComputerAct: (input: Parameters<typeof cloud.act>[0]) => cloud.act(input),
                });
              installDesktopPreviewHostRoute(bridge);
              const access = await bridge.getDeploymentAccessSnapshot();
              const selected = access.deployments.find(
                ({ id }) => id === access.selectedDeploymentId,
              );
              previewDesktop = {
                deploymentAccess: access,
                desktopBridge: bridge,
                desktopDeployment: selected ? desktopSummaryFromAccess(selected) : null,
              };
              return client;
            }
          },
        )
      : Promise.all([
          import("./host/browser-host-client.js"),
          browserHostAccess(window.location.origin),
        ]).then(([{ createBrowserHostClient }, access]) =>
          createBrowserHostClient({
            ...access,
            ...(import.meta.env.VITE_OPENSTEER_HOME_WAKE === "1" ? browserHomeWake() : {}),
            realtimeLiveness: browserLiveness,
          }),
        ),
  ]);
  window.addEventListener("pagehide", () => hostClient.dispose(), { once: true });
  if (startPictureSeen()) document.documentElement.dataset.startPictureSeen = "";
  reactRoot.render(
    <StrictMode>
      <AppUpdateProvider bridge={previewDesktop.desktopBridge ?? null}>
        <App hostClient={hostClient} {...previewDesktop} />
      </AppUpdateProvider>
    </StrictMode>,
  );
}

function mockUnboundSessions(current: string) {
  const at = "2026-09-14T00:00:00.000Z";
  const labels = ["Opensteer for Mac", "Chrome on Mac", "Opensteer for iPhone"];
  return [current, ...labels.filter((label) => label !== current)].map((deviceLabel, index) => ({
    absoluteExpiresAt: "2026-10-14T00:00:00.000Z",
    createdAt: at,
    current: index === 0,
    deviceId: null,
    deviceLabel,
    expiresAt: "2026-09-21T00:00:00.000Z",
    form: "computer" as const,
    id: AuthSessionIdSchema.parse(`ses_00000000-0000-4000-8000-00000000000${index + 1}`),
    lastSeenAt: at,
  }));
}

async function resolveDesktopPreviewBridge() {
  if (
    !import.meta.env.DEV ||
    new URLSearchParams(window.location.search).get("desktop-preview") !== "first-run"
  ) {
    return null;
  }
  const { desktopPreviewBridge, installDesktopPreviewHostRoute } =
    await import("./desktop/desktop-preview-bridge.js");
  const bridge = desktopPreviewBridge();
  if (bridge) installDesktopPreviewHostRoute(bridge);
  return bridge;
}

// From here on a failure is caught below; before it, `start-watch.js` finds no mark.
document.documentElement.dataset.opensteerWebBuild = personalWebBuildId;
void renderOpensteer().catch((error: unknown) => {
  // A person's own interface is watched by who serves it: anything drawn here reads as its start.
  if (customInterface()) throw error;
  // As `start-watch.js` does for the scripts before these: once more, then the screen.
  const [visit] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  if (import.meta.env.PROD && visit && visit.type !== "reload") {
    window.location.reload();
    return;
  }
  const developmentDetail =
    import.meta.env.DEV && error instanceof Error && error.message
      ? (error.stack ?? error.message)
      : null;
  reactRoot.render(
    <StartupFailure
      description="Check your connection, then reload. If this continues, check the installation."
      onRetry={() => window.location.reload()}
      retryLabel="Reload"
      title="Opensteer couldn’t start"
    >
      {developmentDetail ? <pre className="onboarding__trace">{developmentDetail}</pre> : null}
    </StartupFailure>,
  );
});

// With this and the Home's `Permissions-Policy`, the page is not kept once left.
window.addEventListener("unload", () => undefined);

/** The page's local storage, or undefined where reaching it throws (blocked site data). */
function safeLocalStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}
