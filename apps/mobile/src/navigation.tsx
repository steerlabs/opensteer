import type { PluginSource } from "@opensteer/client/access";
import { cloudComputerCopy } from "@opensteer/client/computers";
import { connectedAgentsCopy, type NamedPlace } from "@opensteer/client/host";
import type { TabId } from "@opensteer/core";
import { isRecord } from "@opensteer/shared/isRecord";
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
import type { ComponentType, ReactNode } from "react";
import { Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { OpeningTabRoute } from "./browser/open-tab.js";
import type { TabRoute } from "./browser/surface-route.js";
import { thisPhoneNoun } from "./computers/phone-noun.js";
import { PersonalReferenceProvider } from "./markdown/reference-navigation.js";
import { headerActions, rootScreenOptions, TopLevelMenu } from "./navigation-header.js";
import { oneBrowser } from "./navigation-places.js";
import { screenPresentations } from "./navigation-presentations.js";
import type { AccessPageParams } from "./screens/access-page.js";
import type { BrowserHistoryDestination } from "./screens/browser-history.js";
import type { BrowserProfilesDestination } from "./screens/browser-profiles.js";
import type { ChromeDestination } from "./screens/chrome.js";
import { useAttachedHostOf } from "./screens/deployment-gate.js";
import type { LayoutPageParams } from "./screens/layout-page.js";
import type { AddTabsParams } from "./screens/add-tabs.js";
import type { BrowserSearchRoute } from "./screens/browser-search.js";
import type { ScheduleDestination } from "./screens/schedule.js";
import type { SetupAiParams } from "./screens/setup-ai.js";
import type { YourNameParams } from "./screens/your-name.js";
import { SidebarShell } from "./sidebar/sidebar-shell.js";
import { color } from "./theme.js";
import type { FileViewerParams } from "./thread/file-viewer.js";
import { SheetWindow } from "./ui/fit-sheet.js";
import { PublishHeaderClearance } from "./ui/header-clearance.js";
import { duration } from "./ui/motion.js";
import { Pane } from "./ui/pane.js";
import { SheetAnchor } from "./ui/sheet.js";
import { WorkspaceRoute } from "./voice/workspace-items.js";

/**
 * Evaluate each route's module tree synchronously on its first mount (or when
 * warmed during post-launch idle time) rather than upfront when the navigator
 * loads. All screen modules are still bundled in Hermes bytecode, so first
 * navigation has no async Suspense flash while cold launch skips screens that
 * are not on the first frame.
 */
function lazyScreen<Props extends object>(
  load: () => ComponentType<Props>,
  name?: string,
): ComponentType<Props> & { readonly warm: () => void } {
  let Loaded: ComponentType<Props> | null = null;
  const warm = () => {
    if (Loaded === null) Loaded = load();
  };
  function LazyScreen(props: Props): ReactNode {
    if (Loaded === null) Loaded = load();
    return <Loaded {...props} />;
  }
  if (name !== undefined) LazyScreen.displayName = `Lazy(${name})`;
  LazyScreen.warm = warm;
  return LazyScreen;
}

function lazySheetChrome<Props extends object>(
  load: () => ComponentType<Props>,
  name?: string,
): ComponentType<Props> & { readonly warm: () => void } {
  return lazyScreen(
    () =>
      (require("./ui/sheet-chrome.js") as typeof import("./ui/sheet-chrome.js")).withSheetChrome(
        load(),
      ),
    name,
  );
}

const HomeLazyScreen = lazyScreen(
  () => (require("./screens/home.js") as typeof import("./screens/home.js")).HomeScreen,
  "Home",
);
const ThreadLazyScreen = lazyScreen(
  () => (require("./screens/thread.js") as typeof import("./screens/thread.js")).ThreadScreen,
  "Thread",
);
const WorkspaceBrowserLazyScreen = lazyScreen(
  () =>
    (require("./screens/workspace-browser.js") as typeof import("./screens/workspace-browser.js"))
      .WorkspaceBrowserScreen,
  "WorkspaceBrowser",
);
const BrowserTabsLazyScreen = lazyScreen(
  () =>
    (require("./screens/browser-tabs.js") as typeof import("./screens/browser-tabs.js"))
      .BrowserTabsScreen,
  "BrowserTabs",
);
const BrowserSearchLazyScreen = lazyScreen(
  () =>
    (require("./screens/browser-search.js") as typeof import("./screens/browser-search.js"))
      .BrowserSearchScreen,
  "BrowserSearch",
);

const primaryRouteWarmers: readonly (() => void)[] = [
  WorkspaceBrowserLazyScreen.warm,
  ThreadLazyScreen.warm,
  BrowserSearchLazyScreen.warm,
  BrowserTabsLazyScreen.warm,
  HomeLazyScreen.warm,
];

let routesWarmed = false;

/**
 * Stagger-warm the highest-frequency post-launch destinations during idle time
 * after the first frame settles so the first tap into Browser, New Tab, Tabs,
 * or a Thread has zero synchronous module-evaluation lag.
 */
export function warmPrimaryRoutes(): void {
  if (routesWarmed) return;
  routesWarmed = true;
  let index = 0;
  const schedule = (work: () => void) => {
    const requestIdle = (globalThis as { requestIdleCallback?: (cb: () => void) => number })
      .requestIdleCallback;
    if (typeof requestIdle === "function") requestIdle(work);
    else setTimeout(work, 32);
  };
  const step = () => {
    const warm = primaryRouteWarmers[index];
    index += 1;
    if (warm === undefined) return;
    try {
      warm();
    } catch {
      // Let an actual navigation to the route surface any load error rather than
      // crashing an idle background warm.
    }
    if (index < primaryRouteWarmers.length) schedule(step);
  };
  schedule(step);
}

/**
 * The whole route table, written out.
 *
 * `Thread` takes the ids a push notification carries, so a notification and a
 * tap arrive at the same screen by the same path. The header uses the platform
 * face and stays native chrome.
 *
 * A Home's stack stands on Home, always at the bottom and mounted beneath every screen above it:
 * its two places, a new task's composer with its unsent draft and Tabs, which the tab dock
 * switches between, kept by Home's own navigator (`shell/home-places.tsx`). The other roots the
 * sidebar opens stand over Home, fade in and lead their bars with the Menu (`top-level.ts`).
 * Everything else is drilled into from them, slides in, and has the native Back and its swipe.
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

/** `close` leaves a flow that has its own Cancel or Done among its steps. */
function flow(name: RoutesPresentedAs<"modal">, title: string, way: "cancel" | "close" | "done") {
  return ({
    navigation,
  }: {
    readonly navigation: { readonly goBack: () => void };
  }): NativeStackNavigationOptions => ({
    ...headerActions(
      way !== "done"
        ? {
            left: {
              label: way === "cancel" ? "Cancel" : "Close",
              onPress: () => navigation.goBack(),
            },
          }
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
  readonly route: { readonly key: string; readonly params?: unknown };
}) {
  const focused = useIsFocused();
  // The window's insets, read here outside the sheet's own pane, for a sheet that fits its
  // contents to grow no further than the window lets it (`useFitSheetHeight`).
  const window = useSafeAreaInsets();
  const content = (
    <WorkspaceRoute value={props.route.key}>
      <RouteReferences route={props.route}>{props.children}</RouteReferences>
    </WorkspaceRoute>
  );
  return (
    <>
      {props.modal ? (
        <SheetWindow.Provider value={window}>
          <Pane>{content}</Pane>
        </SheetWindow.Provider>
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
  // The Host attaches after the navigator mounts. Inserting a provider at that point
  // remounts the screen and discards Home's restored tab router (and any live draft).
  if (deploymentId === null) return props.children;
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
  UNSTABLE_router: (router) => ({
    getStateForAction: (state, action, options) => {
      const next = router.getStateForAction(state, action as never, options);
      return next && oneBrowser(next as typeof state);
    },
  }),
  screens: {
    // The person's Homes: Settings leads the bar at the stack's root, Back where it was pushed.
    Deployments: {
      screen: lazyScreen(
        () =>
          (require("./screens/deployments.js") as typeof import("./screens/deployments.js"))
            .DeploymentsScreen,
      ),
      options: (
        props: Parameters<typeof import("./screens/deployments.js").deploymentsOptions>[0],
      ) =>
        (
          require("./screens/deployments.js") as typeof import("./screens/deployments.js")
        ).deploymentsOptions(props),
    },
    // Home: a new task's composer, holding its one unsent draft, and Tabs, every tab this person
    // may see, as two places the dock switches between; the tasks themselves are in the
    // sidebar. The root every other screen of a Deployment stands on. Its bar is the place's
    // in front (`homeBar`): the new task's shows no title (its question says what it is), and
    // "New task" is what Back and a screen reader name it.
    Home: {
      screen: HomeLazyScreen,
      options: { headerTitle: "", title: "New task" },
    },
    // Account: the signed-in person, Devices, Settings, the legacy chooser when it applies,
    // and Sign out. Opened from the sidebar footer.
    Deployment: {
      screen: lazyScreen(
        () =>
          (require("./screens/deployment.js") as typeof import("./screens/deployment.js"))
            .DeploymentScreen,
      ),
      options: { title: "Account" },
    },
    // Every task in Done, newest Done first, from Done at the end of the sidebar's Recent.
    DoneTasks: {
      screen: lazyScreen(
        () =>
          (require("./screens/done-tasks.js") as typeof import("./screens/done-tasks.js"))
            .DoneTasksScreen,
      ),
      options: { headerLargeTitle: true, title: "Done" },
    },
    // The tasks just moved to Done for the reader, from "+N" on that line.
    QuietlyMoved: {
      screen: lazyScreen(
        () =>
          (
            require("./threads/quietly-moved-sheet.js") as typeof import("./threads/quietly-moved-sheet.js")
          ).QuietlyMovedScreen,
      ),
      options: sheet("QuietlyMoved", "Moved to Done for you"),
    },
    // Every open task to put in the person's own order, from Arrange Tasks in a task's menu.
    // Full height, and closed only by its Close: a downward drag there moves a task.
    ArrangeTasks: {
      screen: lazyScreen(
        () =>
          (
            require("./threads/arrange-tasks-sheet.js") as typeof import("./threads/arrange-tasks-sheet.js")
          ).ArrangeTasksScreen,
      ),
      options: {
        ...sheet("ArrangeTasks", "Arrange Tasks", "full"),
        gestureEnabled: false,
        sheetGrabberVisible: false,
      },
    },
    // The person's published apps, from All apps in New tab or the settings beside it, with
    // their compact title.
    Apps: {
      screen: lazyScreen(
        () => (require("./screens/apps.js") as typeof import("./screens/apps.js")).AppsScreen,
      ),
      options: { title: "Apps" },
    },
    // Everything set to run on its own, from Scheduled at the end of the sidebar's Recent or the
    // Home's own page, or one conversation's automations, from its menu.
    Schedules: {
      screen: lazyScreen(
        () =>
          (require("./screens/schedules.js") as typeof import("./screens/schedules.js"))
            .SchedulesScreen,
      ),
      options: ({ route }) => ({
        title:
          isRecord(route.params) && typeof route.params["threadId"] === "string"
            ? "This task's automations"
            : "Automations",
      }),
    },
    // One schedule, from Automations. Its name is the large title, set once
    // it loads.
    Schedule: {
      screen: lazyScreen(
        () =>
          (require("./screens/schedule.js") as typeof import("./screens/schedule.js"))
            .ScheduleScreen,
      ),
      options: { headerLargeTitle: true, title: "" },
    },
    // A task. Opened from the sidebar, a link or Home's Send it is a root over Home, beside the
    // new task rather than deeper (`top-level.ts`); opened from inside another root it is a
    // drill-in, and Back returns there.
    Thread: {
      screen: ThreadLazyScreen,
      options: { title: "Thread" },
    },
    ThreadTabs: {
      screen: lazyScreen(
        () => (require("./screens/tabs.js") as typeof import("./screens/tabs.js")).ThreadTabsScreen,
      ),
      options: { title: "Tabs" },
    },
    // A connected agent's one view: everything it did here, what it asks, Stop or Resume.
    AgentView: {
      screen: lazyScreen(
        () =>
          (require("./screens/agent-view.js") as typeof import("./screens/agent-view.js"))
            .AgentViewScreen,
      ),
      options: { title: "" },
    },
    // A link to one ask: stands until the Home is read, then gives way to where the ask is
    // answered (a task, an agent's view, or the Home's own ask in its sheet).
    Ask: {
      screen: lazyScreen(
        () => (require("./screens/ask.js") as typeof import("./screens/ask.js")).AskScreen,
      ),
      options: { title: "" },
    },
    // A subagent's own read-only conversation, pushed over the one that started
    // it; its own header names it, and Back returns to the parent.
    Subagent: {
      screen: lazyScreen(
        () =>
          (require("./screens/subagent.js") as typeof import("./screens/subagent.js"))
            .SubagentScreen,
      ),
      options: { title: "Subagent" },
    },
    // The field and its results fade together, with no second header behind the field.
    TaskSearch: {
      screen: lazyScreen(
        () =>
          (require("./screens/task-search.js") as typeof import("./screens/task-search.js"))
            .TaskSearchScreen,
      ),
      options: {
        animation: "fade",
        animationDuration: duration.enter,
        headerShown: false,
        title: "Search",
      },
    },
    // Exactly one tab of any kind, by its tabId, from Tabs or a conversation;
    // from anywhere else it lands over Tabs. The native Back (and swipe, and
    // Android's back) returns, and leaving stops nothing.
    OpeningTab: {
      screen: lazyScreen(
        () =>
          (
            require("./screens/workspace-browser.js") as typeof import("./screens/workspace-browser.js")
          ).OpeningTabScreen,
      ),
      options: { title: "Opening…" },
    },
    // A tab opened from search is put under it as it fades, as a phone browser's new tab becomes
    // the page typed into it; one opened from its card in Tabs, under that card once it has grown
    // to fill the screen. Neither has a transition of its own. A pin's fades in; from anywhere
    // else a tab is pushed.
    WorkspaceBrowser: {
      screen: WorkspaceBrowserLazyScreen,
      options: ({ route }) => ({
        title: "Tabs",
        ...(isRecord(route.params) && route.params["arrival"] === "new-tab"
          ? { animation: "fade" as const, animationDuration: 220 }
          : isRecord(route.params) && route.params["arrival"] === "card"
            ? { animation: "none" as const }
            : {}),
      }),
    },
    // The one tab grid, from the Tabs button in a tab's bar, with that tab
    // marked. A grid needs the room, so it opens full height, as a phone
    // browser's tab overview does, its bar floating at its foot.
    BrowserTabs: {
      screen: BrowserTabsLazyScreen,
      options: sheet("BrowserTabs", "Tabs", "full"),
    },
    // Who is in a tab, from Ask on its bar: each agent with its Stop, and Ask
    // about this page. As tall as who is there; a choice closes it and the tab
    // under it acts on that choice.
    PlaceAgents: {
      screen: lazyScreen(
        () =>
          (
            require("./browser/place-agents-sheet.js") as typeof import("./browser/place-agents-sheet.js")
          ).PlaceAgentsScreen,
      ),
      options: sheet("PlaceAgents", "In this tab", "fit"),
    },
    // Tabs, from a message's `+`: every tab it can carry, as Tabs draws them, to choose several
    // of. A grid needs the room, so it opens full height; its bar is the sheet's own.
    AddTabs: {
      screen: lazySheetChrome(
        () =>
          (require("./screens/add-tabs.js") as typeof import("./screens/add-tabs.js"))
            .AddTabsScreen,
      ),
      options: sheet("AddTabs", "Add tabs", "full"),
    },
    // Share, from an app's menu: who can open it and its link, as a document is shared.
    AppShare: {
      screen: lazyScreen(
        () =>
          (require("./screens/app-share-sheet.js") as typeof import("./screens/app-share-sheet.js"))
            .AppShareScreen,
      ),
      options: sheet("AppShare", "Share"),
    },
    // Search, for a new tab, from Tabs and from a page's address. Presented over the whole
    // window, sidebar and rail included, it fades in as the keyboard brings its field up, and
    // what is under it stays drawn and loaded for the way back.
    BrowserSearch: {
      screen: BrowserSearchLazyScreen,
      options: {
        animation: "fade",
        animationDuration: duration.enter,
        headerShown: false,
        presentation: screenPresentations.BrowserSearch,
        title: "Search",
      },
    },
    // The model picker starts compact and can expand for a long catalog. On iOS
    // its bar is the sheet's own navigation bar (`withSheetChrome`), so on
    // iPhone Duo UIKit stands its Close and Back in the vertical bar beside the
    // sheet; Android's form sheet has no navigation bar, and draws the same bar
    // in the list. Reviewing a switch and signing in to an account are steps
    // inside it, under the bar's Back.
    ThreadSettings: {
      screen: lazySheetChrome(
        () =>
          (require("./screens/thread-settings.js") as typeof import("./screens/thread-settings.js"))
            .ThreadSettingsScreen,
      ),
      options: sheet("ThreadSettings", "Model"),
    },
    // Find in conversation. It opens part-way so the conversation it searches
    // stays in view, and a result returns to it at the message it names. Its bar
    // and field are the results list's held first row.
    ThreadFind: {
      screen: lazyScreen(
        () =>
          (require("./screens/thread-find.js") as typeof import("./screens/thread-find.js"))
            .ThreadFindScreen,
      ),
      options: sheet("ThreadFind", "Find"),
    },
    // The same picker for a task not yet started, drawn as ThreadSettings is. A
    // choice is kept as it is made, so the bar's Close is its only way out.
    NewThread: {
      screen: lazySheetChrome(
        () =>
          (require("./screens/thread-settings.js") as typeof import("./screens/thread-settings.js"))
            .NewThreadScreen,
      ),
      options: sheet("NewThread", "Choose AI"),
    },
    // What a Request asks, when it's too much for its card. It opens part-way so
    // the Thread it belongs to stays in view; a long approval pins its answers
    // under its list, and only a single height keeps a pin where it was put.
    // Reviewing a Mac app before allowing it is a step inside it.
    RequestSheet: {
      screen: lazyScreen(
        () =>
          (require("./thread/request-sheet.js") as typeof import("./thread/request-sheet.js"))
            .RequestSheetScreen,
      ),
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
      screen: lazyScreen(
        () =>
          (require("./thread/file-viewer.js") as typeof import("./thread/file-viewer.js"))
            .FileViewerScreen,
      ),
      options: {
        headerShown: false,
        presentation: screenPresentations.FileViewer,
        title: "File",
      },
    },
    // One step of an agent's work, named whole under the sheet's bar. It opens
    // part-way so the transcript it came from stays in view.
    ThreadStep: {
      screen: lazyScreen(
        () =>
          (require("./screens/thread-step.js") as typeof import("./screens/thread-step.js"))
            .ThreadStepScreen,
      ),
      options: sheet("ThreadStep", "Step"),
    },
    // Run details: what one of Opensteer's replies did on the way to it,
    // opened from the reply's menu or the reply under way. Like a step it opens
    // part-way, so the conversation it belongs to stays in view; a step in it
    // opens over that conversation once this sheet has closed.
    ConversationActivity: {
      screen: lazyScreen(
        () =>
          (
            require("./screens/conversation-activity.js") as typeof import("./screens/conversation-activity.js")
          ).ConversationActivityScreen,
      ),
      options: sheet("ConversationActivity", "Run details"),
    },
    // What the connection pill opens, over whatever screen it was on. It is as
    // tall as what it says; other sessions in trouble are rows in it.
    ConnectionDetails: {
      screen: lazyScreen(
        () =>
          (
            require("./screens/connection-sheet.js") as typeof import("./screens/connection-sheet.js")
          ).ConnectionSheetScreen,
      ),
      options: sheet("ConnectionDetails", "Connection", "fit"),
    },
    // Every version of a message edited while it waited, from its "Edited"
    // mark. It is as tall as its versions, so the conversation stays in view.
    MessageHistory: {
      screen: lazyScreen(
        () =>
          (require("./screens/message-history.js") as typeof import("./screens/message-history.js"))
            .MessageHistoryScreen,
      ),
      options: sheet("MessageHistory", "Edit history", "fit"),
    },
    // The pages, apps and phones a finished reply used, from the pill under it.
    // It is as tall as its list, so the reply stays in view.
    ReplyPlaces: {
      screen: lazyScreen(
        () =>
          (require("./screens/reply-places.js") as typeof import("./screens/reply-places.js"))
            .ReplyPlacesScreen,
      ),
      options: sheet("ReplyPlaces", "Pages", "fit"),
    },
    // Running now: what works for a conversation at this moment, from the
    // capsule over its composer. It opens part-way so the conversation stays
    // in view; a row opens over the conversation.
    RunningNow: {
      screen: lazyScreen(
        () =>
          (require("./screens/running-now.js") as typeof import("./screens/running-now.js"))
            .RunningNowScreen,
      ),
      options: sheet("RunningNow", "Running now"),
    },
    // Every agent the person connected, from the drawer: one list that opens part-way and grows.
    // A row closes it and opens that agent's work in the Thread screen a task opens in; its
    // bar is the sheet's own navigation bar (`withSheetChrome`), as the model picker's is.
    Agents: {
      screen: lazySheetChrome(
        () => (require("./screens/agents.js") as typeof import("./screens/agents.js")).AgentsScreen,
      ),
      options: sheet("Agents", "Connected agents"),
    },
    SettingsSetup: {
      screen: lazyScreen(
        () =>
          (require("./screens/settings-setup.js") as typeof import("./screens/settings-setup.js"))
            .SettingsSetupScreen,
      ),
      options: { title: "Set up Opensteer" },
    },
    SettingsAiSharing: {
      screen: lazyScreen(
        () =>
          (
            require("./screens/settings-ai-sharing.js") as typeof import("./screens/settings-ai-sharing.js")
          ).SettingsAiSharingScreen,
      ),
      options: { title: "AI sharing" },
    },
    SettingsGeneral: {
      screen: lazyScreen(
        () =>
          (require("./screens/settings-home.js") as typeof import("./screens/settings-home.js"))
            .SettingsGeneralScreen,
      ),
      options: { title: "General" },
    },
    SettingsAccount: {
      screen: lazyScreen(
        () =>
          (require("./screens/settings-home.js") as typeof import("./screens/settings-home.js"))
            .SettingsAccountScreen,
      ),
      options: { title: "Account" },
    },
    YourName: {
      screen: lazyScreen(
        () =>
          (require("./screens/your-name.js") as typeof import("./screens/your-name.js"))
            .YourNameScreen,
      ),
      options: { title: "Your name" },
    },
    SettingsSessionDetail: {
      screen: lazyScreen(
        () =>
          (require("./screens/settings-home.js") as typeof import("./screens/settings-home.js"))
            .SettingsSessionDetailScreen,
      ),
      options: { title: "Signed-in device" },
    },
    SettingsAccess: {
      screen: lazyScreen(
        () =>
          (require("./screens/access-page.js") as typeof import("./screens/access-page.js"))
            .AccessScreen,
      ),
      options: { title: "" },
    },
    SettingsDevicePlugins: {
      screen: lazyScreen(
        () =>
          (require("./screens/access-page.js") as typeof import("./screens/access-page.js"))
            .DevicePluginsScreen,
      ),
      options: { title: "Plugins", headerShown: Platform.OS !== "ios" },
    },
    SettingsChooseApps: {
      screen: lazyScreen(
        () =>
          (require("./screens/access-page.js") as typeof import("./screens/access-page.js"))
            .ChooseAppsScreen,
      ),
      options: { title: "Choose apps", headerShown: Platform.OS !== "ios" },
    },
    SettingsDevices: {
      screen: lazyScreen(
        () =>
          (require("./screens/settings-home.js") as typeof import("./screens/settings-home.js"))
            .SettingsDevicesScreen,
      ),
      options: { title: "Devices" },
    },
    SettingsMessaging: {
      screen: lazyScreen(
        () =>
          (
            require("./screens/settings-messaging.js") as typeof import("./screens/settings-messaging.js")
          ).SettingsMessagingScreen,
      ),
      options: { title: "Messaging" },
    },
    SettingsExternalAgents: {
      screen: lazyScreen(
        () =>
          (require("./screens/settings-home.js") as typeof import("./screens/settings-home.js"))
            .SettingsExternalAgentsScreen,
      ),
      options: { title: connectedAgentsCopy["agents.settings.label"] },
    },
    ConnectedAgent: {
      screen: lazyScreen(
        () =>
          (require("./screens/connected-agent.js") as typeof import("./screens/connected-agent.js"))
            .ConnectedAgentScreen,
      ),
      options: { title: "" },
    },
    CloudComputer: {
      screen: lazyScreen(
        () =>
          (require("./screens/cloud-computer.js") as typeof import("./screens/cloud-computer.js"))
            .CloudComputerScreen,
      ),
      options: { title: cloudComputerCopy["cloud.shortTitle"] },
    },
    SettingsAI: {
      screen: lazyScreen(
        () =>
          (require("./screens/settings-home.js") as typeof import("./screens/settings-home.js"))
            .SettingsAIScreen,
      ),
      options: { title: "AI" },
    },
    SettingsPlugins: {
      screen: lazyScreen(
        () =>
          (require("./screens/plugins.js") as typeof import("./screens/plugins.js")).PluginsScreen,
      ),
      options: { title: "Plugins" },
    },
    PluginSkills: {
      screen: lazyScreen(
        () =>
          (require("./screens/plugins.js") as typeof import("./screens/plugins.js"))
            .PluginSkillsScreen,
      ),
      options: { title: "Skills" },
    },
    PluginAccounts: {
      screen: lazyScreen(
        () =>
          (require("./screens/plugin-accounts.js") as typeof import("./screens/plugin-accounts.js"))
            .PluginAccountsScreen,
      ),
      options: { title: "Connected accounts" },
    },
    // Pushed from Plugins. On iOS its search brings its own bar, whose back control the catalog
    // names; Android keeps this bar and its own back.
    PluginCatalog: {
      screen: lazyScreen(
        () =>
          (require("./screens/plugins.js") as typeof import("./screens/plugins.js"))
            .PluginCatalogScreen,
      ),
      options: { title: "Catalog", headerShown: Platform.OS !== "ios" },
    },
    PluginDetail: {
      screen: lazyScreen(
        () =>
          (require("./screens/plugin-detail.js") as typeof import("./screens/plugin-detail.js"))
            .PluginDetailScreen,
      ),
      options: { title: "Plugin" },
    },
    // A sheet over the plugin or the Request that asked: a sign-in returns to it.
    PluginConnect: {
      screen: lazyScreen(
        () =>
          (require("./screens/plugin-connect.js") as typeof import("./screens/plugin-connect.js"))
            .PluginConnectScreen,
      ),
      // The screen says what it is as its own title, which changes as it goes.
      options: (props) => ({
        ...flow("PluginConnect", "Connect an account", "close")(props),
        headerTitle: "",
      }),
    },
    // One device, titled with its name once it loads, wherever it is opened from: the Home's
    // page, Devices, a tab on it, a reference in a conversation.
    SettingsDeviceDetail: {
      screen: lazyScreen(
        () =>
          (require("./screens/device-page.js") as typeof import("./screens/device-page.js"))
            .DevicePageScreen,
      ),
      options: { title: "Device" },
    },
    // A device reached through a local server on one of the computers.
    SettingsOtherDevice: {
      screen: lazyScreen(
        () =>
          (require("./screens/other-device.js") as typeof import("./screens/other-device.js"))
            .OtherDeviceScreen,
      ),
      options: { title: "Device" },
    },
    SettingsDeviceDataTools: {
      screen: lazyScreen(
        () =>
          (
            require("./screens/device-data-tools.js") as typeof import("./screens/device-data-tools.js")
          ).DeviceDataToolsScreen,
      ),
      options: { title: "Device data" },
    },
    // A page a control of the Home's phone interface opens, under the control's own title.
    LayoutPage: {
      screen: lazyScreen(
        () =>
          (require("./screens/layout-page.js") as typeof import("./screens/layout-page.js"))
            .LayoutPageScreen,
      ),
      options: ({ route }) => ({
        title:
          isRecord(route.params) && typeof route.params["title"] === "string"
            ? route.params["title"]
            : "",
      }),
    },
    SettingsSignIns: {
      screen: lazyScreen(
        () =>
          (require("./screens/settings-home.js") as typeof import("./screens/settings-home.js"))
            .SettingsSignInsScreen,
      ),
      options: { title: "Sign-ins" },
    },
    // What works before any Home is open, from the list of Homes. Everything else in Settings is
    // on a Home's own page.
    Settings: {
      screen: lazyScreen(
        () =>
          (require("./screens/settings-home.js") as typeof import("./screens/settings-home.js"))
            .SettingsScreen,
      ),
      options: { title: "Settings" },
    },
    Chrome: {
      screen: lazyScreen(
        () => (require("./screens/chrome.js") as typeof import("./screens/chrome.js")).ChromeScreen,
      ),
      options: { title: "Chrome" },
    },
    BrowserHistory: {
      screen: lazyScreen(
        () =>
          (require("./screens/browser-history.js") as typeof import("./screens/browser-history.js"))
            .BrowserHistoryScreen,
      ),
      options: { title: "Browsing history" },
    },
    BrowserProfiles: {
      screen: lazyScreen(
        () =>
          (
            require("./screens/browser-profiles.js") as typeof import("./screens/browser-profiles.js")
          ).BrowserProfilesScreen,
      ),
      options: { title: "Browser profiles" },
    },
    // An agent's connection request, from the link its sign-in page opens on
    // this phone. Leaving it answers nothing; the request expires on its own.
    AgentAuthorization: {
      screen: lazyScreen(
        () =>
          (
            require("./screens/agent-authorization.js") as typeof import("./screens/agent-authorization.js")
          ).AgentAuthorizationScreen,
      ),
      options: flow("AgentAuthorization", "Connect an agent", "cancel"),
    },
    SetUpPhone: {
      screen: lazyScreen(
        () =>
          (
            require("./phone-setup/setup-screen.js") as typeof import("./phone-setup/setup-screen.js")
          ).SetUpPhoneScreen,
      ),
      options: {
        gestureEnabled: false,
        headerShown: false,
        title: `Set up this ${thisPhoneNoun}`,
      },
    },
    SetupAi: {
      screen: lazyScreen(
        () =>
          (require("./screens/setup-ai.js") as typeof import("./screens/setup-ai.js"))
            .SetupAiScreen,
      ),
      options: ({ route, navigation }) =>
        route.params && "add" in route.params && route.params.add
          ? flow("SetupAi", "Add an AI", "done")({ navigation })
          : {
              presentation: screenPresentations.SetupAi,
              title: "",
              // Skip is the one way out; Android would stand a Back arrow beside it.
              headerBackVisible: false,
              ...headerActions({
                right: {
                  label: "Skip",
                  // A second tap as this closes would go back from what is under it.
                  onPress: () => {
                    if (navigation.isFocused()) navigation.goBack();
                  },
                },
              }),
            },
    },
    // "Can't wake it?" under a computer that's asleep: what to try, as tall as what it says, over
    // the Welcome or the screen that can't reach it.
    AsleepTips: {
      screen: lazyScreen(
        () =>
          (require("./screens/asleep-tips.js") as typeof import("./screens/asleep-tips.js"))
            .AsleepTipsScreen,
      ),
      options: sheet("AsleepTips", "Can't wake it?", "fit"),
    },
    // Asked once, over Home, the first time this phone reaches a computer. It
    // sizes to its content and is dismissed like any sheet.
    NotificationsIntro: {
      screen: lazyScreen(
        () =>
          (
            require("./screens/notifications-intro.js") as typeof import("./screens/notifications-intro.js")
          ).NotificationsIntroScreen,
      ),
      options: sheet("NotificationsIntro", "Notifications", "fit"),
    },
  },
});

type OpensteerRootParamList = {
  readonly DoneTasks: { readonly deploymentId: string };
  readonly QuietlyMoved: { readonly deploymentId: string };
  readonly ArrangeTasks: { readonly deploymentId: string };
  /** "tasks", the open computer. */
  readonly ConnectionDetails: { readonly session: string };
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
    readonly groupId?: string | undefined;
  };
  readonly Deployment: { readonly deploymentId: string };
  readonly NotificationsIntro: undefined;
  /** The asleep computer's own name, when it has one. */
  readonly AsleepTips: { readonly name: string | null };
  readonly SetupAi: SetupAiParams;
  readonly NewThread: {
    readonly conversation?: boolean;
    readonly deploymentId: string;
    readonly environmentId?: string;
    /** The first-message Send that opened this picker, if any. */
    readonly pickerAttemptId?: string;
  };
  readonly BrowserSearch: BrowserSearchRoute;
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
  readonly SettingsAccess: AccessPageParams;
  readonly SettingsDevicePlugins: { readonly deploymentId: string; readonly deviceId: string };
  readonly SettingsChooseApps: { readonly deploymentId: string; readonly deviceId: string };
  readonly SettingsDevices: { readonly deploymentId: string };
  readonly SettingsMessaging: { readonly deploymentId: string };
  readonly SettingsExternalAgents: { readonly deploymentId: string };
  readonly ConnectedAgent: {
    readonly deploymentId: string;
    readonly connectionId: string;
    readonly pluginId?: string;
  };
  readonly AgentView: {
    readonly deploymentId: string;
    readonly connectionId: string;
    /** The ask a notification or a pop-up opened the view for. */
    readonly requestId?: string;
  };
  /** Where one ask is answered, found once the Home has been read. */
  readonly Ask: { readonly deploymentId: string; readonly requestId: string };
  readonly CloudComputer: undefined;
  readonly SettingsAI: { readonly deploymentId: string };
  readonly SettingsPlugins: { readonly deploymentId: string };
  readonly PluginSkills: { readonly deploymentId: string };
  readonly PluginAccounts: { readonly deploymentId: string };
  readonly PluginCatalog: { readonly deploymentId: string };
  readonly PluginDetail: {
    readonly source?: PluginSource;
    readonly deploymentId: string;
    readonly pluginId: string;
    readonly webhookId?: string;
  };
  readonly PluginConnect: {
    readonly deploymentId: string;
    readonly pluginId: string;
    readonly requirement: string;
    readonly scope: "app" | "user";
    readonly purpose?: "connect" | "own-app";
    readonly installed?: boolean;
  };
  readonly SettingsDeviceDetail: { readonly deploymentId: string; readonly machineId: string };
  readonly SettingsOtherDevice: { readonly deploymentId: string; readonly pluginId: string };
  readonly SettingsDeviceDataTools: { readonly deploymentId: string; readonly id: string };
  readonly LayoutPage: LayoutPageParams;
  readonly SettingsSignIns: { readonly deploymentId: string };
  readonly Settings: { readonly deploymentId?: string } | undefined;
  readonly Apps: { readonly deploymentId: string };
  readonly TaskSearch: { readonly deploymentId: string };
  readonly ThreadTabs: { readonly deploymentId: string; readonly originThreadId: string };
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
  readonly Agents: { readonly deploymentId: string };
  readonly MessageHistory: {
    readonly deploymentId: string;
    readonly messageId: string;
    readonly threadId: string;
  };
  readonly ReplyPlaces: {
    readonly deploymentId: string;
    readonly places: readonly NamedPlace[];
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
    /** The task that asked; absent for an ask no task made (a connected agent's, the Home's). */
    readonly threadId?: string;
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
  readonly AddTabs: AddTabsParams;
  readonly AppShare: { readonly deploymentId: string; readonly pluginId: string };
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
