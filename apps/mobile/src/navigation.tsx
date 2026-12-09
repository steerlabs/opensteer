import { isFirstStep, screenPresentations } from "./navigation-presentations.js";
import type { ReactNode } from "react";
import { SheetAnchor } from "./ui/sheet.js";
import { SheetWindowTop } from "./ui/fit-sheet.js";
import { withSheetChrome } from "./ui/sheet-chrome.js";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { PersonalReferenceProvider } from "./markdown/reference-navigation.js";
import { useAttachedHostOf } from "./screens/deployment-gate.js";
import { SettingsAiSharingScreen } from "./screens/settings-ai-sharing.js";
import { isRecord } from "@opensteer/shared/isRecord";
import { connectedAgentsCopy } from "@opensteer/client/host";
import { cloudComputerCopy } from "@opensteer/client/computers";
import {
  createStaticNavigation,
  DarkTheme,
  useIsFocused,
  type NavigatorScreenParams,
  type Theme,
} from "@react-navigation/native";
import {
  createNativeStackNavigator,
  type NativeStackNavigationOptions,
} from "@react-navigation/native-stack";
import { Platform } from "react-native";
import type { TabRoute } from "./browser/surface-route.js";
import type { TabId } from "@opensteer/core";
import { SetUpPhoneScreen } from "./phone-setup/setup-screen.js";
import {
  headerActions,
  rootScreenOptions,
  stackScreenOptions,
  TopLevelMenu,
} from "./navigation-header.js";
import { AddDeploymentScreen } from "./screens/add-deployment.js";
import { AddPersonalScreen } from "./screens/add-personal.js";
import { AddServerScreen } from "./screens/add-server.js";
import { BrowserHistoryScreen, type BrowserHistoryDestination } from "./screens/browser-history.js";
import {
  BrowserProfilesScreen,
  type BrowserProfilesDestination,
} from "./screens/browser-profiles.js";
import { BrowserTabsScreen } from "./screens/browser-tabs.js";
import { PlaceAgentsScreen } from "./browser/place-agents-sheet.js";
import { ChromeScreen, type ChromeDestination } from "./screens/chrome.js";
import { DevicePageScreen } from "./screens/device-page.js";
import { ConversationActivityScreen } from "./screens/conversation-activity.js";
import { DeploymentScreen } from "./screens/deployment.js";
import { DeploymentsScreen, deploymentsOptions } from "./screens/deployments.js";
import { NeedsYouScreen } from "./screens/needs-you.js";
import { HomeScreen } from "./screens/home.js";
import { NotificationsIntroScreen } from "./screens/notifications-intro.js";
import { SetupAiScreen, type SetupAiParams } from "./screens/setup-ai.js";
import { OpenAppScreen } from "./screens/open-app.js";
import { ScheduleScreen, type ScheduleDestination } from "./screens/schedule.js";
import { SchedulesScreen } from "./screens/schedules.js";
import { YourNameScreen, type YourNameParams } from "./screens/your-name.js";
import {
  SettingsAccountScreen,
  SettingsSessionDetailScreen,
  SettingsAIScreen,
  SettingsDevicesScreen,
  SettingsGeneralScreen,
  SettingsScreen,
  SettingsSignInsScreen,
  SettingsExternalAgentsScreen,
} from "./screens/settings-home.js";
import { SettingsMessagingScreen } from "./screens/settings-messaging.js";
import { SettingsSetupScreen } from "./screens/settings-setup.js";
import { AgentAuthorizationScreen } from "./screens/agent-authorization.js";
import { ConnectedAgentScreen } from "./screens/connected-agent.js";
import { CloudComputerScreen } from "./screens/cloud-computer.js";
import { PluginCatalogScreen, PluginSkillsScreen, PluginsScreen } from "./screens/plugins.js";
import { PluginAccountsScreen } from "./screens/plugin-accounts.js";
import { OtherDeviceScreen } from "./screens/other-device.js";
import { DeviceDataToolsScreen } from "./screens/device-data-tools.js";
import { LayoutPageScreen, type LayoutPageParams } from "./screens/layout-page.js";
import { PluginDetailScreen } from "./screens/plugin-detail.js";
import { PluginConnectScreen } from "./screens/plugin-connect.js";
import { TabsScreen } from "./screens/tabs.js";
import { AppsScreen } from "./screens/apps.js";
import { TaskSearchScreen } from "./screens/task-search.js";
import { ThreadFindScreen } from "./screens/thread-find.js";
import { RequestSheetScreen } from "./thread/request-sheet.js";
import { FileViewerScreen, type FileViewerParams } from "./thread/file-viewer.js";
import { NewThreadScreen, ThreadSettingsScreen } from "./screens/thread-settings.js";
import { RunningNowScreen } from "./screens/running-now.js";
import { SubagentScreen } from "./screens/subagent.js";
import { ThreadStepScreen } from "./screens/thread-step.js";
import { MessageHistoryScreen } from "./screens/message-history.js";
import { ThreadScreen } from "./screens/thread.js";
import type { OpeningTabRoute } from "./browser/open-tab.js";
import { OpeningTabScreen, WorkspaceBrowserScreen } from "./screens/workspace-browser.js";
import { SidebarShell } from "./sidebar/sidebar-shell.js";
import { DoneTasksScreen } from "./screens/done-tasks.js";
import { color } from "./theme.js";
import { QuietlyMovedScreen } from "./threads/quietly-moved-sheet.js";
import { PublishHeaderClearance } from "./ui/header-clearance.js";
import { ConnectionSheetScreen } from "./screens/connection-sheet.js";
import { Pane } from "./ui/pane.js";
import { thisPhoneNoun } from "./computers/phone-noun.js";

/**
 * The whole route table, written out.
 *
 * `Thread` takes the ids a push notification carries, so a notification and a
 * tap arrive at the same screen by the same path. The header uses the platform
 * face and stays native chrome.
 *
 * Home keeps its unsent draft mounted beneath the screens above it.
 *
 * The drawer is the stack's own `layout` (`SidebarShell`): one navigator, one
 * history, with the drawer or docked column around it.
 *
 * The back control shows its chevron and no word, and list roots carry the
 * platform's large title; a thread's title is the person's words and keeps the
 * bar-height title that truncates gracefully.
 */
/**
 * How a screen arrives, in three ways.
 *
 * A page is pushed and needs nothing here. A sheet is a short look or choice over the screen it
 * came from: it draws its own bar (`SheetBar`), opens part-way and grows, and leads nowhere
 * while it is open: a row in it closes it first. Only a confirmation it asks for itself (Stop,
 * or sharing with an AI) stands over it. A flow is a task with an end, presented apart from the
 * stack with exactly one way out: Cancel while it can still be abandoned, Done once what it
 * changes is already kept.
 *
 * The one exception is the file viewer, which takes the whole screen for a picture or long lines
 * and closes from its own bar.
 */
type RoutesPresentedAs<P> = {
  [K in keyof typeof screenPresentations]: (typeof screenPresentations)[K] extends P ? K : never;
}[keyof typeof screenPresentations];

/** Part-way with room to grow, as tall as its contents, or tall from the start. */
type SheetHeight = "partial" | "fit" | "full";

function sheetDetents(height: SheetHeight): number[] | "fitToContents" {
  if (height === "fit") return "fitToContents";
  return height === "full" ? [1] : [0.62, 1];
}

function sheet(
  name: RoutesPresentedAs<"formSheet">,
  title: string,
  height: SheetHeight = "partial",
): NativeStackNavigationOptions {
  return {
    // Every sheet stands on the sheet's surface, not the stack's darker ground: a sheet whose
    // content does not paint its own ground, or is still loading, or is shorter than its
    // detent, shows the same one surface as its bar rather than a second tone beneath it.
    contentStyle: { backgroundColor: color.surfaceElevated },
    headerShown: false,
    presentation: screenPresentations[name],
    sheetAllowedDetents: sheetDetents(height),
    ...(Platform.OS === "android" ? { sheetCornerRadius: 28 } : {}),
    sheetGrabberVisible: true,
    title,
  };
}

function flow(name: RoutesPresentedAs<"modal">, title: string, way: "cancel" | "done") {
  return ({
    navigation,
  }: {
    readonly navigation: { readonly goBack: () => void };
  }): NativeStackNavigationOptions => ({
    ...headerActions(
      way === "cancel"
        ? { left: { label: "Cancel", onPress: () => navigation.goBack() } }
        : { right: { label: "Done", onPress: () => navigation.goBack(), variant: "done" } },
    ),
    presentation: screenPresentations[name],
    title,
  });
}

function ScreenLayout(props: {
  readonly children: ReactNode;
  readonly largeTitle: boolean;
  readonly modal: boolean;
  readonly route: { readonly params?: unknown };
}) {
  const focused = useIsFocused();
  // The window's top inset, read here outside the sheet's own pane, for a sheet that fits its
  // contents to grow no further than the window lets it (`useFitSheetHeight`).
  const windowTop = useSafeAreaInsets().top;
  const content = <RouteReferences route={props.route}>{props.children}</RouteReferences>;
  return (
    <>
      {props.modal ? (
        <SheetWindowTop.Provider value={windowTop}>
          <Pane>{content}</Pane>
        </SheetWindowTop.Provider>
      ) : (
        content
      )}
      {props.modal ? null : <TopLevelMenu />}
      {props.modal ? null : <PublishHeaderClearance largeTitle={props.largeTitle} />}
      <SheetAnchor active={focused} level={1} />
    </>
  );
}

/**
 * A personal Deployment's screen reads its links as that Deployment's: the
 * route names the owner, so a link drawn here never asks the selection whose
 * it is.
 */
function RouteReferences(props: {
  readonly children: ReactNode;
  readonly route: { readonly params?: unknown };
}): ReactNode {
  const params = isRecord(props.route.params) ? props.route.params : {};
  const deploymentId = typeof params["deploymentId"] === "string" ? params["deploymentId"] : null;
  const threadId = typeof params["threadId"] === "string" ? params["threadId"] : null;
  const client = useAttachedHostOf(deploymentId);
  if (deploymentId === null || client === null) return props.children;
  return (
    <PersonalReferenceProvider client={client} deploymentId={deploymentId} threadId={threadId}>
      {props.children}
    </PersonalReferenceProvider>
  );
}

/**
 * Adding a Home: a task with an end, not a place in the app, so it is one flow presented once,
 * and its steps are its own stack inside it with the root's bar. The step it opens at carries
 * Cancel, the flow's one way out: choosing a door, or a computer's pairing form alone when the
 * first run, an entered address, a scanned code or a pairing link opens it there. A step pushed
 * after it has the platform's own Back, and Android's Back steps back inside the flow before it
 * cancels it. A step that adds a Home resets the root stack onto it, which ends the whole flow.
 */
const AddFlow = createNativeStackNavigator({
  screenOptions: ({ navigation, route }) => ({
    ...stackScreenOptions,
    ...(isFirstStep(navigation.getState(), route.key)
      ? headerActions({
          left: { label: "Cancel", onPress: () => navigation.getParent()?.goBack() },
        })
      : {}),
  }),
  screens: {
    AddDeployment: { screen: AddDeploymentScreen, options: { title: "Add a Home" } },
    AddServer: { screen: AddServerScreen, options: { title: "Server" } },
    AddPersonal: { screen: AddPersonalScreen, options: { title: "Computer" } },
  },
});

const RootStack = createNativeStackNavigator({
  layout: ({ children, navigation, state }) => (
    <SidebarShell navigation={navigation} state={state}>
      {children}
    </SidebarShell>
  ),
  // A sheet or modal is presented away from the screens: its safe area is
  // where it was presented, not the stack's or the sidebar's beside it, and no
  // region the shell measured lies over it.
  screenLayout: ({ children, options, route }) => (
    <ScreenLayout
      largeTitle={options.headerLargeTitle === true || options.headerLargeTitleEnabled === true}
      modal={options.presentation !== undefined && options.presentation !== "card"}
      route={route}
    >
      {children}
    </ScreenLayout>
  ),
  screenOptions: rootScreenOptions,
  screens: {
    // The person's Homes: Settings leads the bar at the stack's root, Back where it was pushed.
    Deployments: { screen: DeploymentsScreen, options: deploymentsOptions },
    // Home: the new-task composer, holding its one unsent draft.
    // The root every top-level screen of a Deployment stands on. Its bar shows no title (its
    // question says what it is); "Home" is what Back and a screen reader name it.
    Home: { screen: HomeScreen, options: { headerTitle: "", title: "Home" } },
    // One Home's own page, from the sidebar's last row: its devices, what agents may reach
    // through it and its settings. A form like the pages it opens, it has their compact
    // title, the Home's name, set by the screen.
    Deployment: { screen: DeploymentScreen, options: { title: "" } },
    // Everything waiting on the person, from the sidebar's pill or Home's card.
    NeedsYou: { screen: NeedsYouScreen, options: { headerLargeTitle: true, title: "Needs you" } },
    // Every task in Done, newest Done first, from the last line of the drawer's Tasks.
    DoneTasks: { screen: DoneTasksScreen, options: { headerLargeTitle: true, title: "Done" } },
    // The tasks just moved to Done for the reader, from "+N" on that line.
    QuietlyMoved: {
      screen: QuietlyMovedScreen,
      options: sheet("QuietlyMoved", "Moved to Done for you"),
    },
    // Every tab this person may see, from the sidebar. A tab opened from here
    // is shown alone.
    // The tab switcher opens at its foot, where the newest tabs are, so its title stays compact.
    Tabs: { screen: TabsScreen, options: { title: "Tabs" } },
    // The person's published apps, a page of the Home's like the settings beside it,
    // with their compact title.
    Apps: { screen: AppsScreen, options: { title: "Apps" } },
    // Everything set to run on its own, a page of the Home's, or one
    // conversation's automations, from its menu.
    Schedules: {
      screen: SchedulesScreen,
      options: ({ route }) => ({
        title:
          isRecord(route.params) && typeof route.params["threadId"] === "string"
            ? "This task's automations"
            : "Automations",
      }),
    },
    // One schedule, from Automations. Its name is the large title, set once
    // it loads.
    Schedule: { screen: ScheduleScreen, options: { headerLargeTitle: true, title: "" } },
    // A task just started from Home is top-level, so it fades in where New
    // task was, the composer where it was.
    Thread: { screen: ThreadScreen, options: { title: "Thread" } },
    // A subagent's own read-only conversation, pushed over the one that started
    // it; its own header names it, and Back returns to the parent.
    Subagent: { screen: SubagentScreen, options: { title: "Subagent" } },
    // A task before it exists: the first message makes it, then the task's
    // own screen replaces this one.
    // Every task on the Deployment, narrowed by the search field in its bar,
    // from the sidebar's magnifying glass.
    TaskSearch: { screen: TaskSearchScreen, options: { title: "Search" } },
    // Exactly one tab of any kind, by its tabId, from Tabs, the sidebar or a
    // conversation. The native Back (and swipe, and Android's back) returns,
    // and leaving stops nothing.
    OpeningTab: { screen: OpeningTabScreen, options: { title: "Opening…" } },
    WorkspaceBrowser: { screen: WorkspaceBrowserScreen, options: { title: "Tabs" } },
    // The one tab grid, from the Tabs button in a tab's bar, with that tab
    // marked. A grid needs the room, so it opens full height, as a phone
    // browser's tab overview does, its bar floating at its foot.
    BrowserTabs: {
      screen: BrowserTabsScreen,
      options: sheet("BrowserTabs", "Tabs", "full"),
    },
    // Who is in a tab, from Ask on its bar: each agent with its Stop, and Ask
    // about this page. As tall as who is there; a choice closes it and the tab
    // under it acts on that choice.
    PlaceAgents: {
      screen: PlaceAgentsScreen,
      options: sheet("PlaceAgents", "In this tab", "fit"),
    },
    // New tab, from `+` in Tabs or the tab sheet: one field for sites, searches,
    // open tabs and the person's own Mac apps and Agent Phones, at the foot of a
    // full-height sheet so the keyboard has room. It opens over the screen it came from.
    OpenApp: {
      screen: OpenAppScreen,
      options: sheet("OpenApp", "New tab", "full"),
    },
    // The model picker starts compact and can expand for a long catalog. On iOS
    // its bar is the sheet's own navigation bar (`withSheetChrome`), so on
    // iPhone Duo UIKit stands its Close and Back in the vertical bar beside the
    // sheet; Android's form sheet has no navigation bar, and draws the same bar
    // in the list. Reviewing a switch and signing in to an account are steps
    // inside it, under the bar's Back.
    ThreadSettings: {
      screen: withSheetChrome(ThreadSettingsScreen),
      options: sheet("ThreadSettings", "Model"),
    },
    // Find in conversation. It opens part-way so the conversation it searches
    // stays in view, and a result returns to it at the message it names. Its bar
    // and field are the results list's held first row.
    ThreadFind: {
      screen: ThreadFindScreen,
      options: sheet("ThreadFind", "Find"),
    },
    // The same picker for a task not yet started, drawn as ThreadSettings is. A
    // choice is kept as it is made, so the bar's Close is its only way out.
    NewThread: {
      screen: withSheetChrome(NewThreadScreen),
      options: sheet("NewThread", "Choose AI"),
    },
    // What a Request asks, when it's too much for its card. It opens part-way so
    // the Thread it belongs to stays in view; a long approval pins its answers
    // under its list, and only a single height keeps a pin where it was put.
    // Reviewing a Mac app before allowing it is a step inside it.
    RequestSheet: {
      screen: RequestSheetScreen,
      options: ({ route }) =>
        sheet(
          "RequestSheet",
          "Request",
          isRecord(route.params) && route.params["full"] === true ? "full" : "partial",
        ),
    },
    // A file a link named: its lines, its image or its download, over everything,
    // with its own bar. Close returns to the words that named it.
    FileViewer: {
      screen: FileViewerScreen,
      options: {
        headerShown: false,
        presentation: screenPresentations.FileViewer,
        title: "File",
      },
    },
    // One step of an agent's work, named whole under the sheet's bar. It opens
    // part-way so the transcript it came from stays in view.
    ThreadStep: {
      screen: ThreadStepScreen,
      options: sheet("ThreadStep", "Step"),
    },
    // Run details: what one of Opensteer's replies did on the way to it,
    // opened from the reply's menu or the reply under way. Like a step it opens
    // part-way, so the conversation it belongs to stays in view; a step in it
    // opens over that conversation once this sheet has closed.
    ConversationActivity: {
      screen: ConversationActivityScreen,
      options: sheet("ConversationActivity", "Run details"),
    },
    // What the connection pill opens, over whatever screen it was on. It is as
    // tall as what it says; other sessions in trouble are rows in it.
    ConnectionDetails: {
      screen: ConnectionSheetScreen,
      options: sheet("ConnectionDetails", "Connection", "fit"),
    },
    // Every version of a message edited while it waited, from its "Edited"
    // mark. It is as tall as its versions, so the conversation stays in view.
    MessageHistory: {
      screen: MessageHistoryScreen,
      options: sheet("MessageHistory", "Edit history", "fit"),
    },
    // Running now: what works for a conversation at this moment, from the
    // capsule over its composer. It opens part-way so the conversation stays
    // in view; a row opens over the conversation.
    RunningNow: {
      screen: RunningNowScreen,
      options: sheet("RunningNow", "Running now"),
    },
    SettingsSetup: { screen: SettingsSetupScreen, options: { title: "Set up Opensteer" } },
    SettingsAiSharing: { screen: SettingsAiSharingScreen, options: { title: "AI sharing" } },
    SettingsGeneral: { screen: SettingsGeneralScreen, options: { title: "General" } },
    SettingsAccount: { screen: SettingsAccountScreen, options: { title: "Account" } },
    YourName: { screen: YourNameScreen, options: { title: "Your name" } },
    SettingsSessionDetail: {
      screen: SettingsSessionDetailScreen,
      options: { title: "Signed-in device" },
    },
    SettingsDevices: { screen: SettingsDevicesScreen, options: { title: "Devices" } },
    SettingsMessaging: { screen: SettingsMessagingScreen, options: { title: "Messaging" } },
    SettingsExternalAgents: {
      screen: SettingsExternalAgentsScreen,
      options: { title: connectedAgentsCopy["agents.settings.label"] },
    },
    ConnectedAgent: { screen: ConnectedAgentScreen, options: { title: "" } },
    CloudComputer: {
      screen: CloudComputerScreen,
      options: { title: cloudComputerCopy["cloud.shortTitle"] },
    },
    SettingsAI: { screen: SettingsAIScreen, options: { title: "AI" } },
    SettingsPlugins: { screen: PluginsScreen, options: { title: "Plugins" } },
    PluginSkills: { screen: PluginSkillsScreen, options: { title: "Skills" } },
    PluginAccounts: { screen: PluginAccountsScreen, options: { title: "Connected accounts" } },
    // Pushed from Plugins. On iOS its search brings its own bar, whose back control the catalog
    // names; Android keeps this bar and its own back.
    PluginCatalog: {
      screen: PluginCatalogScreen,
      options: { title: "Catalog", headerShown: Platform.OS !== "ios" },
    },
    PluginDetail: { screen: PluginDetailScreen, options: { title: "Plugin" } },
    // A sheet over the plugin or the Request that asked: a sign-in returns to it.
    PluginConnect: {
      screen: PluginConnectScreen,
      options: flow("PluginConnect", "Connect an account", "done"),
    },
    // One device, titled with its name once it loads, wherever it is opened from: the Home's
    // page, Devices, a tab on it, a reference in a conversation.
    SettingsDeviceDetail: { screen: DevicePageScreen, options: { title: "Device" } },
    // A device reached through a local server on one of the computers.
    SettingsOtherDevice: { screen: OtherDeviceScreen, options: { title: "Device" } },
    SettingsDeviceDataTools: { screen: DeviceDataToolsScreen, options: { title: "Device data" } },
    // A plugin page a row of the Home's phone layout opens, under the row's own title.
    LayoutPage: {
      screen: LayoutPageScreen,
      options: ({ route }) => ({
        title:
          isRecord(route.params) && typeof route.params["title"] === "string"
            ? route.params["title"]
            : "",
      }),
    },
    SettingsSignIns: { screen: SettingsSignInsScreen, options: { title: "Sign-ins" } },
    // What works before any Home is open, from the list of Homes. Everything else in Settings is
    // on a Home's own page.
    Settings: { screen: SettingsScreen, options: { title: "Settings" } },
    Chrome: { screen: ChromeScreen, options: { title: "Chrome" } },
    BrowserHistory: {
      screen: BrowserHistoryScreen,
      options: { title: "Browsing history" },
    },
    BrowserProfiles: { screen: BrowserProfilesScreen, options: { title: "Browser profiles" } },
    // An agent's connection request, from the link its sign-in page opens on
    // this phone. Leaving it answers nothing; the request expires on its own.
    AgentAuthorization: {
      screen: AgentAuthorizationScreen,
      options: flow("AgentAuthorization", "Connect an agent", "cancel"),
    },
    SetUpPhone: {
      screen: SetUpPhoneScreen,
      options: {
        gestureEnabled: false,
        headerShown: false,
        title: `Set up this ${thisPhoneNoun}`,
      },
    },
    SetupAi: {
      screen: SetupAiScreen,
      options: flow("SetupAi", "Your AI", "done"),
    },
    // Asked once, over Home, the first time this phone reaches a computer. It
    // sizes to its content and is dismissed like any sheet.
    NotificationsIntro: {
      screen: NotificationsIntroScreen,
      options: sheet("NotificationsIntro", "Notifications", "fit"),
    },
    // Adding a Home, presented once; its steps draw their own bars (`AddFlow`).
    Add: {
      screen: AddFlow,
      options: { headerShown: false, presentation: screenPresentations.Add },
    },
  },
});

/** The steps of adding a Home, inside its one flow. */
export type AddParamList = {
  readonly AddDeployment: undefined;
  /** A pairing link or scanned code fills the form; the person still confirms it. */
  readonly AddPersonal:
    | {
        readonly code?: string | undefined;
        readonly origin?: string | undefined;
      }
    | undefined;
  readonly AddServer: undefined;
};

type OpensteerRootParamList = {
  readonly DoneTasks: { readonly deploymentId: string };
  readonly QuietlyMoved: { readonly deploymentId: string };
  /** "tasks", the open computer. */
  readonly ConnectionDetails: { readonly session: string };
  /** Opens at choosing a door unless it names the step to open at. */
  readonly Add: NavigatorScreenParams<AddParamList> | undefined;
  readonly SetUpPhone: { readonly deploymentId: string };
  readonly AgentAuthorization: { readonly deploymentId: string; readonly requestId: string };
  readonly Chrome: ChromeDestination;
  readonly BrowserProfiles: BrowserProfilesDestination;
  readonly BrowserHistory: BrowserHistoryDestination;
  readonly ConversationActivity: {
    readonly deploymentId: string;
    readonly threadId: string;
    /** The reply's turn, by its key. Absent, the reply under way or else the latest. */
    readonly turnKey?: string | undefined;
    /** A Run a link named, found once the transcript around its first message is loaded. */
    readonly runId?: string | undefined;
    readonly anchorMessageId?: string | undefined;
  };
  readonly FileViewer: FileViewerParams;
  readonly Deployments: undefined;
  readonly Home: {
    readonly deploymentId: string;
    readonly compose?: boolean | undefined;
    readonly folder?: string | undefined;
  };
  readonly Deployment: { readonly deploymentId: string };
  readonly NotificationsIntro: undefined;
  readonly SetupAi: SetupAiParams;
  readonly NewThread: {
    readonly conversation?: boolean;
    readonly deploymentId: string;
    readonly environmentId?: string;
    /** The first-message Send that opened this picker, if any. */
    readonly pickerAttemptId?: string;
  };
  readonly OpenApp: {
    readonly deploymentId: string;
    /** Opened from holding `+` for a Guest tab: it browses as Guest, unremembered until used. */
    readonly guest?: boolean;
  };
  readonly Schedule: ScheduleDestination;
  readonly Schedules: {
    readonly deploymentId: string;
    /** One conversation's automations only, from its menu; absent, every one. */
    readonly threadId?: string;
  };
  readonly SettingsSetup: { readonly deploymentId: string };
  readonly SettingsAiSharing: undefined;
  readonly SettingsGeneral: { readonly deploymentId: string };
  readonly SettingsAccount: { readonly deploymentId: string };
  readonly YourName: YourNameParams;
  readonly SettingsSessionDetail: { readonly deploymentId: string; readonly sessionId: string };
  readonly SettingsDevices: { readonly deploymentId: string };
  readonly SettingsMessaging: { readonly deploymentId: string };
  readonly SettingsExternalAgents: { readonly deploymentId: string };
  readonly ConnectedAgent: { readonly deploymentId: string; readonly connectionId: string };
  readonly CloudComputer: undefined;
  readonly SettingsAI: { readonly deploymentId: string };
  readonly SettingsPlugins: { readonly deploymentId: string };
  readonly PluginSkills: { readonly deploymentId: string };
  readonly PluginAccounts: { readonly deploymentId: string };
  readonly PluginCatalog: { readonly deploymentId: string };
  readonly PluginDetail: { readonly deploymentId: string; readonly pluginId: string };
  readonly PluginConnect: {
    readonly deploymentId: string;
    readonly pluginId: string;
    readonly requirement: string;
    readonly scope: "app" | "user";
  };
  readonly SettingsDeviceDetail: { readonly deploymentId: string; readonly machineId: string };
  readonly SettingsOtherDevice: { readonly deploymentId: string; readonly pluginId: string };
  readonly SettingsDeviceDataTools: { readonly deploymentId: string; readonly id: string };
  readonly LayoutPage: LayoutPageParams;
  readonly SettingsSignIns: { readonly deploymentId: string };
  readonly Settings: undefined;
  readonly Tabs: { readonly deploymentId: string };
  readonly Apps: { readonly deploymentId: string };
  readonly TaskSearch: { readonly deploymentId: string };
  readonly Thread: {
    readonly deploymentId: string;
    /**
     * The exact update to open at, when a notification or link named one. It is
     * cleared once the reader leaves the window it opened, so the same id can
     * be jumped to again.
     */
    readonly messageId?: string | undefined;
    readonly requestId?: string;
    readonly threadId: string;
  };
  readonly RunningNow: { readonly deploymentId: string; readonly threadId: string };
  readonly MessageHistory: {
    readonly deploymentId: string;
    readonly messageId: string;
    readonly threadId: string;
  };
  readonly Subagent: {
    readonly deploymentId: string;
    readonly nodeId: string;
    readonly threadId: string;
  };
  readonly RequestSheet: {
    readonly deploymentId: string;
    /** Opened from a link: a settled Request is shown as it ended rather than closed. */
    readonly opened?: "reference";
    readonly full?: boolean;
    readonly reason?: boolean;
    readonly requestId: string;
    readonly threadId: string;
  };
  readonly ThreadFind: { readonly deploymentId: string; readonly threadId: string };
  readonly ThreadSettings: { readonly deploymentId: string; readonly threadId: string };
  readonly ThreadStep: {
    readonly deploymentId: string;
    readonly entryId: string;
    /** A subagent's step, read from that subagent's own steps rather than the conversation's. */
    readonly nodeId?: string;
    readonly threadId: string;
  };
  readonly OpeningTab: OpeningTabRoute;
  readonly WorkspaceBrowser: TabRoute;
  readonly BrowserTabs: {
    readonly deploymentId: string;
    readonly tabId: TabId;
    readonly threadId?: string;
  };
  readonly PlaceAgents: { readonly deploymentId: string; readonly tabId: TabId };
};

export type RootParamList = OpensteerRootParamList;

declare global {
  namespace ReactNavigation {
    interface RootParamList extends OpensteerRootParamList {}
  }
}

/** The product's own ground, so no navigator ever paints a default grey. */
export const navigationTheme: Theme = {
  ...DarkTheme,
  colors: {
    ...DarkTheme.colors,
    background: color.background,
    border: color.line,
    card: color.background,
    notification: color.ember,
    primary: color.ember,
    text: color.text,
  },
};

export const Navigation = createStaticNavigation(RootStack);
