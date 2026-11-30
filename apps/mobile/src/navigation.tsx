import { screenPresentations } from "./navigation-presentations.js";
import type { ReactNode } from "react";
import { SheetAnchor } from "./ui/sheet.js";
import { SheetWindowTop } from "./ui/fit-sheet.js";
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
import { headerActions, rootScreenOptions, TopLevelMenu } from "./navigation-header.js";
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
import { ComputerScreen } from "./screens/computer.js";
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
import { AgentAuthorizationScreen } from "./screens/agent-authorization.js";
import { ConnectedAgentScreen } from "./screens/connected-agent.js";
import { CloudComputerScreen } from "./screens/cloud-computer.js";
import {
  PluginCatalogScreen,
  PluginLocalToolScreen,
  PluginSkillsScreen,
  PluginsScreen,
} from "./screens/plugins.js";
import { PluginAccountsScreen } from "./screens/plugin-accounts.js";
import { OtherDeviceScreen } from "./screens/other-device.js";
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
 * How a screen arrives, in three ways and no others.
 *
 * A page is pushed and needs nothing here. A sheet is a short look or choice over the screen it
 * came from: it draws its own bar (`SheetHeader`), opens part-way and grows, and nothing is ever
 * presented over it. A flow is a task with an end, presented apart from the stack with exactly
 * one way out: Cancel while it can still be abandoned, Done once what it changes is already kept.
 */
type RoutesPresentedAs<P> = {
  [K in keyof typeof screenPresentations]: (typeof screenPresentations)[K] extends P ? K : never;
}[keyof typeof screenPresentations];

/** Part-way with room to grow, as tall as its contents, or tall from the start. */
type SheetHeight = "partial" | "fit" | "full";

function sheetDetents(height: SheetHeight): number[] | "fitToContents" {
  if (height === "fit") return "fitToContents";
  return height === "full" ? [0.95] : [0.6, 0.95];
}

function sheet(
  name: RoutesPresentedAs<"formSheet">,
  title: string,
  height: SheetHeight = "partial",
): NativeStackNavigationOptions {
  return {
    headerShown: false,
    presentation: screenPresentations[name],
    sheetAllowedDetents: sheetDetents(height),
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
    // The root every top-level screen of a Deployment stands on.
    Home: { screen: HomeScreen, options: { title: "New task" } },
    // One Home's own page, from the sidebar's last row: its devices, what agents may reach
    // through it and its settings. Titled with the Home's name once it loads.
    Deployment: { screen: DeploymentScreen, options: { headerLargeTitle: true, title: "" } },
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
    Tabs: { screen: TabsScreen, options: { headerLargeTitle: true, title: "Tabs" } },
    // The person's published apps, from the sidebar like Tabs.
    Apps: { screen: AppsScreen, options: { headerLargeTitle: true, title: "Apps" } },
    // Everything set to run on its own, from the sidebar like Tabs, or one
    // conversation's automations, from its menu.
    Schedules: {
      screen: SchedulesScreen,
      options: ({ route }) =>
        isRecord(route.params) && typeof route.params["threadId"] === "string"
          ? // A name a bar can hold: a large title would cut it short.
            { headerLargeTitle: false, title: "This task's automations" }
          : { headerLargeTitle: true, title: "Automations" },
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
    // The one tab list, from the Tabs button in a tab's bar, with that tab
    // marked. It opens at half height and grows for many.
    BrowserTabs: {
      screen: BrowserTabsScreen,
      options: sheet("BrowserTabs", "Tabs"),
    },
    // Who is in a tab, from Ask on its bar: each agent with its Stop, and Ask
    // about this page. As tall as who is there; a choice closes it and the tab
    // under it acts on that choice.
    PlaceAgents: {
      screen: PlaceAgentsScreen,
      options: sheet("PlaceAgents", "In this tab", "fit"),
    },
    // The person's own Mac apps and Agent Phones to open, from Tabs. It lists
    // by computer and opens over the screen it came from.
    OpenApp: {
      screen: OpenAppScreen,
      options: sheet("OpenApp", "Open"),
    },
    // The model picker starts compact and can expand for a long catalog. It
    // draws its own bar as the list's header: Android's form sheet has no
    // native header, and the list must be the sheet's direct child for iOS to
    // size it, so one in-content bar serves both platforms.
    ThreadSettings: {
      screen: ThreadSettingsScreen,
      options: sheet("ThreadSettings", "Model"),
    },
    // Find in conversation. It opens part-way so the conversation it searches
    // stays in view, and a result returns to it at the message it names.
    ThreadFind: {
      screen: ThreadFindScreen,
      options: ({ navigation }) => ({
        ...sheet("ThreadFind", "Find"),
        ...headerActions({ right: { label: "Done", onPress: () => navigation.goBack() } }),
        headerShown: true,
      }),
    },
    NewThread: {
      screen: NewThreadScreen,
      options: sheet("NewThread", "Choose AI"),
    },
    // What a Request asks, when it's too much for its card. It opens part-way so
    // the Thread it belongs to stays in view; a long approval pins its answers
    // under its list, and only a single height keeps a pin where it was put.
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
    // One step of an agent's work. Its own content names it, so the sheet has
    // no bar; it opens part-way so the transcript it came from stays in view.
    ThreadStep: {
      screen: ThreadStepScreen,
      options: sheet("ThreadStep", "Step"),
    },
    // Run details: what one of Opensteer's replies did on the way to it,
    // opened from the reply's menu or the reply under way. Like a step it names
    // itself and opens part-way, so the conversation it belongs to stays in view.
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
    PluginCatalog: {
      screen: PluginCatalogScreen,
      options: { title: "Catalog", headerShown: Platform.OS !== "ios" },
    },
    PluginDetail: { screen: PluginDetailScreen, options: { title: "Plugin" } },
    PluginLocalTool: { screen: PluginLocalToolScreen, options: { title: "On your device" } },
    // A sheet over the plugin or the Request that asked: a sign-in returns to it.
    PluginConnect: {
      screen: PluginConnectScreen,
      options: flow("PluginConnect", "Connect an account", "done"),
    },
    SettingsDeviceDetail: { screen: DevicePageScreen, options: { title: "Device" } },
    // A device reached through a local server on one of the computers.
    SettingsOtherDevice: { screen: OtherDeviceScreen, options: { title: "Device" } },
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
    // One computer, titled with its name once it loads. It is a modal because it is reached from
    // over other work — a device's page, or a Thread using the Mac — and closing it puts that
    // work back as it was.
    Computer: {
      screen: ComputerScreen,
      options: ({ navigation }) => ({
        ...headerActions({
          right: { label: "Done", onPress: () => navigation.goBack(), variant: "done" },
        }),
        presentation: screenPresentations.Computer,
        title: "Computer",
      }),
    },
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
  },
  groups: {
    // Adding a deployment is a task with an end, not a place in the app, so
    // every step of it arrives as a sheet and every step can be left. A sheet
    // has no back chevron of its own, so each one carries the way out it needs.
    Add: {
      screenOptions: {
        presentation: screenPresentations.Add,
      },
      screens: {
        AddDeployment: {
          screen: AddDeploymentScreen,
          options: ({ navigation }) => ({
            ...headerActions({ left: { label: "Cancel", onPress: () => navigation.goBack() } }),
            title: "Add a deployment",
          }),
        },
        AddServer: {
          screen: AddServerScreen,
          options: ({ navigation }) => ({
            ...headerActions({ left: { label: "Back", onPress: () => navigation.goBack() } }),
            title: "Server",
          }),
        },
        // Opened from the first run, an address, a scanned code or a pairing
        // link, and often as the only sheet: its way out is Cancel, not Back.
        AddPersonal: {
          screen: AddPersonalScreen,
          options: ({ navigation }) => ({
            ...headerActions({ left: { label: "Cancel", onPress: () => navigation.goBack() } }),
            title: "Computer",
          }),
        },
      },
    },
  },
});

type OpensteerRootParamList = {
  readonly DoneTasks: { readonly deploymentId: string };
  readonly QuietlyMoved: { readonly deploymentId: string };
  /** "tasks", the open computer. */
  readonly ConnectionDetails: { readonly session: string };
  readonly AddDeployment: undefined;
  readonly SetUpPhone: { readonly deploymentId: string };
  readonly AgentAuthorization: { readonly deploymentId: string; readonly requestId: string };
  /** A pairing link or scanned code fills the form; the person still confirms it. */
  readonly AddPersonal:
    | {
        readonly code?: string | undefined;
        readonly origin?: string | undefined;
      }
    | undefined;
  readonly AddServer: undefined;
  readonly Chrome: ChromeDestination;
  readonly BrowserProfiles: BrowserProfilesDestination;
  readonly BrowserHistory: BrowserHistoryDestination;
  readonly Computer: { readonly deploymentId: string; readonly machineId: string };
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
  readonly Home: { readonly deploymentId: string };
  readonly Deployment: { readonly deploymentId: string };
  readonly NotificationsIntro: undefined;
  readonly SetupAi: SetupAiParams;
  readonly NewThread: {
    readonly deploymentId: string;
    /** The first-message Send that opened this picker, if any. */
    readonly pickerAttemptId?: string;
  };
  readonly OpenApp: { readonly deploymentId: string };
  readonly Schedule: ScheduleDestination;
  readonly Schedules: {
    readonly deploymentId: string;
    /** One conversation's automations only, from its menu; absent, every one. */
    readonly threadId?: string;
  };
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
  readonly PluginLocalTool: { readonly deploymentId: string; readonly id: string };
  readonly PluginConnect: {
    readonly deploymentId: string;
    readonly pluginId: string;
    readonly requirement: string;
    readonly scope: "app" | "user";
  };
  readonly SettingsDeviceDetail: { readonly deploymentId: string; readonly machineId: string };
  readonly SettingsOtherDevice: { readonly deploymentId: string; readonly pluginId: string };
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
