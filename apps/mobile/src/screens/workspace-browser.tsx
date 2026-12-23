import { placePartKey, withoutPlace } from "@opensteer/client/composer-shelf";
import { HostedMobilePage } from "../browser/hosted-browser.js";
import { useVoiceAction } from "../voice/use-voice-action.js";
import { useVerticalBar } from "../ui/vertical-bar.js";
import { contactSupport } from "../report-mail.js";
import {
  workspaceBrowsers,
  hostedIdentity,
  browserCloseUnconfirmed,
  browserRestartFailure,
  browserSleepWords,
  browserNotReady,
  browserStartFailure,
  canRespondToRequests,
  dismissBrowserSession,
  placeAgentState,
  restartPooledBrowser,
  listedRowThreadId,
  tabSuccessor,
  tabWakingWords,
  type BrowserSessionSummary,
  type HostClient,
  type TabStrip,
  type HostSnapshot,
} from "@opensteer/client/host";
import {
  useBrowserPopupFollow,
  useHostedPage,
  useBrowserSleep,
  useHostSelector,
  usePlugin,
  usePlaceAgents,
  useTabStrip,
  useTabsSyncing,
  useUnreadableResources,
} from "@opensteer/client/react";
import { deviceElsewhere } from "@opensteer/client/computers";
import {
  TabIdSchema,
  type BrowserPageContentPart,
  type Tab,
  type TabId,
  type TabUnavailableCode,
  type WorkOwner,
} from "@opensteer/core";
import { computerAppIdentityKey, type TabViewer } from "@opensteer/protocol";
import { isRecord } from "@opensteer/shared/isRecord";
import { useHeaderHeight } from "@react-navigation/elements";
import Animated from "react-native-reanimated";
import { dim } from "../ui/motion.js";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  useNavigationState,
  useRoute,
  type StaticScreenProps,
} from "@react-navigation/native";
import {
  memo,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";
import {
  ActivityIndicator,
  Alert,
  I18nManager,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  TextInput,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import {
  ReservedRegionsProvider,
  useReservedRegions,
  useReservedRegionsReady,
  type ReservedRegion,
} from "react-native-reserved-regions";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { tabLinkTarget, useBrowserHere } from "../browser/browser-here.js";
import { BrowserPage, type PageDevice, type PagePairChrome } from "../browser/browser-page.js";
import {
  AppPill,
  appMenuSections,
  askChoices,
  usePageHeader,
  type AppMenu,
  type AskTarget,
} from "../browser/page-header.js";
import { CompanionCapsule } from "../browser/pair-chrome.js";
import { PlaceBarProvider, ToolbarLeave } from "../browser/place-bar.js";
import { ToolbarButton } from "../browser/toolbar.js";
import {
  localTabStarting,
  publishLocalTab,
  useOpensHere,
  useOwnPage,
  useTabChrome,
} from "../browser/local-tabs.js";
import { useOpeningViewport } from "../browser/opening-viewport.js";
import { openMobileTab, type OpeningTabRoute } from "../browser/open-tab.js";
import { openerOf, rememberOpener } from "../browser/popup-openers.js";
import { resumableProfile, shownTabParams, type TabRoute } from "../browser/surface-route.js";
import { newTaskDraftKey } from "../client/thread-drafts.js";
import { homeDraftId } from "../home/home-draft.js";
import { usePhoneBrowserManager, usePhoneBrowserStarting } from "../phone-browser/runtime.js";
import type { PhonePresentationAdmission, PhoneTabPresentation } from "../phone-browser/manager.js";
import { usePhoneTabSelector } from "../phone-browser/presentation.js";
import { useHereDeviceId } from "../computers/here-device.js";
import { ComputerOwnerView } from "../computers/phone-display.js";
import { useRailDock } from "../shell/rail-dock.js";
import { useTabZoom } from "../shell/tab-zoom.js";
import { rememberShownTab } from "../tabs/last-tab.js";
import { tabTitle } from "../tabs/tab-entries.js";
import { TabsHold, usePinChoice } from "../tabs/pins.js";
import { useListedTabCount } from "../tabs/use-tabs.js";
import { useTabViewer, type OpenIntent } from "../tabs/use-tab-viewer.js";
import { computerSymbols } from "./settings-model.js";
import { color, material, radius, space, touchTarget } from "../theme.js";
import {
  derivePagePair,
  edgesAround,
  noInsets,
  occlusionClearance,
  surfaceRegions,
  type EdgeInsets,
  type PagePair as PagePairArrangement,
  type Rect,
  type Size,
} from "../layout.js";
import { AppFrame } from "../thread/app-frame.js";
import { useAppUiActionHandler } from "../thread/app-ui-actions.js";
import { ConversationLinksProvider } from "../thread/conversation-links.js";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import type { RootParamList } from "../navigation.js";
import type { NativeMenuOption, NativeMenuSection } from "../thread/composer-menu.js";
import { ThreadPane, type ThreadHeaderState } from "../thread/thread-pane.js";
import { useKeyboardVisible } from "../ui/keyboard.js";
import { InsetView, Pane, TopBandRow, useContentInsets, useTopBand } from "../ui/pane.js";
import { topRowRegion } from "../ui/top-band.js";
import type { MobileClientState } from "../client/mobile-client.js";
import { useMobileClient, useMobileSelector } from "../ui/mobile-client-context.js";
import { ActionLine } from "../ui/action-line.js";
import { retryConnection, useConnectionReady } from "../ui/connection-live.js";
import { refusal, useScreenAction } from "../ui/client-feedback.js";
import { AppText, SecondaryButton } from "../ui/primitives.js";
import { ConnectionRouteGate } from "../ui/route-gate.js";
import { closeTabs, tabActionKey, tabActionSpecs } from "../tabs/tab-actions.js";
import { browserOrigin, isTabsGrid } from "../navigation-places.js";
import { browserExit, leaveBrowser } from "../top-level.js";
import { DeploymentGate } from "./deployment-gate.js";
import { Screen } from "../ui/screen.js";
import { useScreenPresence, type PagePresence } from "../ui/page-presence.js";
import { TabSwipeLayer } from "../browser/tab-swipe-stage.js";
import { NewTaskPane } from "./new-task.js";
import { ThreadTitlePill } from "./thread-header.js";
import { AddressSentence } from "../ui/address-text.js";
import type { SentencePart } from "../ui/sentence-parts.js";

export function OpeningTabScreen({ route }: StaticScreenProps<OpeningTabRoute>): ReactNode {
  return (
    <Screen>
      {route.params.address === "about:blank" ? (
        <TabStatus title="New tab" waiting />
      ) : (
        <TabStatus title="Opening…" detail={[{ address: route.params.address }]} waiting />
      )}
    </Screen>
  );
}

/**
 * Exactly one tab, Mac app, phone or Opensteer App, as the route names it: the
 * place itself with the one bar it is used through. The route is the selection,
 * so nothing here chooses or swaps what is shown.
 *
 * How the page was reached — from a conversation, from Tabs, from the sidebar
 * — changes only where the way out goes, which is read from the stack
 * (`browserExit`), and which tabs its Tabs list starts with. Who is
 * in the page comes from its occupants alone: its bar speaks for the tab's own
 * agents, never for the conversation it was opened from. Where the room fits
 * two panes, the agent's own Thread sits beside the page; on a phone, opening
 * the agent goes to it.
 */
export function WorkspaceBrowserScreen({ route }: StaticScreenProps<TabRoute>): ReactNode {
  const { deploymentId } = route.params;
  const selectHost = useCallback(
    ({ selection }: MobileClientState) =>
      selection.deploymentId === deploymentId ? selection.hostClient : null,
    [deploymentId],
  );
  const hostClient = useMobileSelector(selectHost);
  useArrivalSettled(route.params.arrival);
  if (hostClient === null) return <DeploymentGate deploymentId={deploymentId} />;
  return (
    <Surfaces
      // A saved tab moving to its restored session is the same page, so the
      // screen stays mounted through it.
      key={deploymentId}
      hostClient={hostClient}
      route={route.params}
    />
  );
}

/**
 * A tab that faded in, where New tab stood or under the card it opened out of, is, once there,
 * any other tab: its Back and its swipe slide as a pushed tab's do, and are followed by the
 * finger.
 */
function useArrivalSettled(arrival: TabRoute["arrival"]): void {
  const navigation = useNavigation<NativeStackNavigationProp<RootParamList, "WorkspaceBrowser">>();
  const zoom = useTabZoom();
  useEffect(() => {
    if (arrival === undefined) return;
    return navigation.addListener("transitionEnd", (event) => {
      if (!event.data.closing) navigation.setParams({ arrival: undefined });
    });
  }, [arrival, navigation]);
  // The card this tab opened out of overlaps its expansion with mounting this screen and lets go
  // once both the expansion completes and this screen has drawn. Leaving early cancels the overlay.
  const [fromCard] = useState(arrival === "card");
  const [zoomId] = useState<number | undefined>(() =>
    fromCard ? (zoom?.activeId?.() ?? undefined) : undefined,
  );
  useEffect(() => {
    if (!fromCard || zoom === null || zoomId === undefined) return;
    // Only a picture-bearing page can bridge to an actual decoded frame. Other tab
    // kinds and empty cards arrive with the screen, including failure states.
    const frame = zoom.waitsForPicture?.(zoomId)
      ? null
      : requestAnimationFrame(() => zoom.arrived(zoomId));
    const remove = navigation.addListener("beforeRemove", () => zoom.cancel(zoomId));
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      remove();
      zoom.cancel(zoomId);
    };
  }, [fromCard, navigation, zoom, zoomId]);
}

const selectAuthorizedUserId = (snapshot: HostSnapshot): string | null =>
  snapshot.session === "authenticated" ? (snapshot.user?.id ?? null) : null;

function sameDeviceElsewhere(
  left: ReturnType<typeof deviceElsewhere>,
  right: ReturnType<typeof deviceElsewhere>,
): boolean {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.glyph === right.glyph &&
      left.id === right.id &&
      left.name === right.name &&
      left.online === right.online)
  );
}

function Surfaces(props: { readonly hostClient: HostClient; readonly route: TabRoute }): ReactNode {
  const userId = useHostSelector(props.hostClient, selectAuthorizedUserId);
  const navigation = useNavigation();
  const presence = useScreenPresence();
  // No reader yet, so nothing of theirs to show: the gate is the one explanation.
  if (userId === null)
    return (
      <Screen>
        <ConnectionRouteGate
          connection={props.hostClient.connection}
          secondary={
            navigation.canGoBack() ? { label: "Back", onPress: () => navigation.goBack() } : null
          }
        />
      </Screen>
    );
  if (props.route.resume)
    return (
      <ResumePage
        hostClient={props.hostClient}
        resume={props.route.resume}
        tabId={props.route.tabId}
        userId={userId}
      />
    );
  // Nothing one person was shown is ever shown to another.
  return (
    <SurfacesForUser
      key={userId}
      presence={presence}
      hostClient={props.hostClient}
      route={props.route}
    />
  );
}

/** Resolve a cold launch in place. There is no delayed push that can interrupt a newer choice. */
function ResumePage(props: {
  readonly hostClient: HostClient;
  readonly resume: NonNullable<TabRoute["resume"]>;
  readonly tabId: TabId;
  readonly userId: string;
}): ReactNode {
  const { hostClient, resume, tabId, userId } = props;
  const navigation = useNavigation<NativeStackNavigationProp<RootParamList, "WorkspaceBrowser">>();
  const focused = useIsFocused();
  const ready = useConnectionReady(hostClient.connection);
  const syncing = useTabsSyncing(hostClient);
  const { unreadable } = useUnreadableResources(hostClient, ["tab", "tab-layout"]);
  const tab = useTabChrome(hostClient, tabId);
  const profileId = resumableProfile(tab);
  const opensHere = useOpensHere(hostClient, tab);
  useLayoutEffect(() => {
    if (!focused || !navigation.isFocused()) return;
    // An incomplete inventory cannot establish absence. A failed read belongs on the grid,
    // which already offers a retry. Never activate an unrelated tab or reopen a closed one.
    // A page this phone keeps waits for no Home: a list that then lacks it closes it as any other.
    if (userId === resume.userId && !unreadable) {
      if (!opensHere && (!ready || syncing)) return;
      if (profileId === resume.profileId) {
        navigation.setParams({ resume: undefined });
        return;
      }
    }
    navigation.goBack();
  }, [focused, navigation, opensHere, profileId, ready, resume, syncing, unreadable, userId]);
  return (
    <Screen>
      {ready ? (
        <TabStatus delayed title="Opening…" waiting />
      ) : (
        <ConnectionRouteGate connection={hostClient.connection} />
      )}
    </Screen>
  );
}

function SurfacesForUser(props: {
  readonly presence: PagePresence;
  readonly hostClient: HostClient;
  readonly route: TabRoute;
}): ReactNode {
  const connected = useHostSelector(props.hostClient, canRespondToRequests);
  return (
    <TabSurface
      connected={connected}
      hostClient={props.hostClient}
      presence={props.presence}
      route={props.route}
    />
  );
}

interface TabSurfaceProps {
  readonly presence: PagePresence;
  readonly connected: boolean;
  readonly hostClient: HostClient;
  readonly route: TabRoute;
}

/**
 * The tab the route names, found by its tabId in the Host's one list. A tab
 * that leaves the list while it is in front takes this device's selection to
 * the entry beside it, or back when there is none; a popup, to the page that
 * opened it. Arriving at a tab that is already closed says so, with
 * Reopen: nothing else is ever shown in its place.
 */
function TabSurface(props: TabSurfaceProps): ReactNode {
  const { hostClient, route } = props;
  const navigation = useNavigation();
  const manager = usePhoneBrowserManager();
  const listed = useTabChrome(hostClient, route.tabId);
  const syncing = useTabsSyncing(hostClient);
  const strip = useTabStrip(hostClient);
  // The last strip that held this tab, to find its neighbour once it is gone.
  const held = useRef<{
    readonly strip: TabStrip;
    readonly local: boolean;
    readonly tab: Tab;
    readonly tabId: TabId;
  } | null>(null);
  if (held.current !== null && held.current.tabId !== route.tabId) held.current = null;
  // The Host can remove the row before native teardown finishes. Observe only the local session ID
  // so progress, geometry, title, and history updates never re-render the screen root.
  const selectLocalSessionId = useCallback(
    (presentation: PhoneTabPresentation | null) =>
      presentation
        ? manager?.localPresentation(route.deploymentId, route.tabId)?.sessionId
        : undefined,
    [manager, route.deploymentId, route.tabId],
  );
  const localSessionId = usePhoneTabSelector(manager, route.tabId, selectLocalSessionId);
  const local = localSessionId !== undefined || localTabStarting(hostClient, route.tabId);
  if (listed !== undefined && strip.ordered.includes(route.tabId))
    held.current = { strip, tab: listed, tabId: route.tabId, local };
  // A local close is definitive even while a disconnected Host's catalog is syncing.
  const keep = local || (syncing && !held.current?.local);
  const tab = listed ?? (keep ? held.current?.tab : undefined);
  const left = tab === undefined && !keep && held.current !== null;
  const { interactive } = props.presence;
  // The person's Open, made by arriving here, outlives the viewer: a tab that
  // was closed or unavailable when first seen has spent it, so its coming back
  // on its own never wakes a phone. Only Try again and Reopen renew it, and
  // another tab chosen in place (from Tabs, New tab or a swipe) is an Open of
  // its own; the neighbour this screen moves to when its tab closes is not.
  const intent = useRef<TabId | null>(route.tabId);
  const succeeded = useRef<TabId | null>(null);
  const arrived = useRef(route.tabId);
  if (arrived.current !== route.tabId) {
    arrived.current = route.tabId;
    intent.current = succeeded.current === route.tabId ? null : route.tabId;
    succeeded.current = null;
  }
  const unopened = tab === undefined ? !syncing : tab.state === "unavailable";
  useEffect(() => {
    if (unopened && intent.current === route.tabId) intent.current = null;
  }, [intent, route.tabId, unopened]);
  useEffect(() => {
    if (!left || !interactive) return;
    const from = held.current;
    held.current = null;
    const { tabs } = hostClient.getSnapshot();
    // A popup returns to the page that opened it. Whatever left with a tab, as when a group
    // closes, is no neighbour to land on.
    const next =
      openerOf(hostClient, route.tabId) ??
      (from === null ? null : tabSuccessor(from.strip, tabs.strip, from.tabId));
    if (next === null) {
      if (navigation.canGoBack()) navigation.goBack();
      return;
    }
    succeeded.current = next;
    navigation.setParams(shownTabParams(next));
  }, [hostClient, interactive, left, navigation, route.tabId]);
  const ready = useConnectionReady(hostClient.connection);
  if (tab === undefined)
    return (
      <Screen>
        {syncing && !ready ? (
          <ConnectionRouteGate connection={hostClient.connection} />
        ) : syncing || left ? (
          <TabStatus delayed title="Opening…" waiting />
        ) : (
          <ClosedTab
            hostClient={hostClient}
            intent={intent}
            key={route.tabId}
            tabId={route.tabId}
          />
        )}
      </Screen>
    );
  // One mounted screen across tab changes in place, so the page's companion stays.
  return <ViewedTab {...props} intent={intent} tab={tab} localSessionId={localSessionId} />;
}

/** A tab no longer in the list: only the person's Reopen brings this same tab back. */
function ClosedTab(props: {
  readonly hostClient: HostClient;
  readonly intent: OpenIntent;
  readonly tabId: TabId;
}): ReactNode {
  const navigation = useNavigation();
  const { hostClient, intent, tabId } = props;
  const reopening = useScreenAction(
    hostClient,
    tabActionKey("reopen", tabId),
    tabActionSpecs.reopen,
  );
  const reopen = async () => {
    // Renewed before the answer: the reopened tab's first ask may land before it.
    intent.current = tabId;
    try {
      const tab = await workspaceBrowsers(hostClient).reopenTab(tabId);
      if (tab.tabId !== tabId) navigation.setParams({ tabId: tab.tabId });
      return tab;
    } catch (error) {
      if (intent.current === tabId) intent.current = null;
      throw error;
    }
  };
  return (
    <TabStatus
      action={{
        label: reopening.running ? "Reopening…" : "Reopen",
        onPress: () => void reopening.run(reopen),
      }}
      detail={reopening.line?.text ?? null}
      title="This tab was closed"
    />
  );
}

/** A phone or window that refused its last view and may allow a fresh one. */
const retriable: ReadonlySet<TabUnavailableCode> = new Set(["paused", "protected"]);

const returnsWithComputer = "This tab opens as soon as its computer is back.";

/**
 * Which computer an offline tab waits for. A plugin's server can run on a computer other than its
 * tab's, so that one is not named.
 */
function offlineTitle(tab: Tab): string {
  return tab.kind === "plugin" || !tab.computer.name
    ? "This computer is offline."
    : `${tab.computer.name} is offline.`;
}

/**
 * A tab that cannot open now says why. One paused or protected may be asked
 * again. A stopped plugin's server is managed in its settings. One whose computer
 * is away waits for it, so closing it is only the second thing offered.
 */
function UnavailableTab(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly tab: Tab;
}): ReactNode {
  const { deploymentId, hostClient, tab } = props;
  const navigation = useNavigation();
  const closing = useTabClose(hostClient, tab.tabId);
  const retrying = useScreenAction(
    hostClient,
    tabActionKey("open", tab.tabId),
    tabActionSpecs.open,
  );
  const retry = () =>
    void retrying.run(async () => {
      const viewer = await workspaceBrowsers(hostClient)
        .forTab(tab.tabId)
        .activateTab(tab.tabId, { wake: true });
      if (
        (viewer.kind === "phone" || viewer.kind === "window") &&
        viewer.view.state === "unavailable"
      )
        throw refusal("unavailable", "It still can’t be shown.");
    });
  const close = { label: closing.closing ? "Closing…" : "Close tab", onPress: closing.close };
  const again =
    tab.unavailableCode !== undefined && retriable.has(tab.unavailableCode)
      ? { label: retrying.running ? "Trying…" : "Try again", onPress: retry }
      : null;
  const pluginId = tab.pluginId;
  const settings =
    tab.unavailableCode === "plugin-stopped" && pluginId
      ? {
          label: "Plugin settings",
          onPress: () =>
            navigation.dispatch(StackActions.push("PluginDetail", { deploymentId, pluginId })),
        }
      : null;
  if (tab.unavailableCode === "computer-offline")
    return (
      <TabStatus
        also={close}
        detail={closing.failure ?? returnsWithComputer}
        title={offlineTitle(tab)}
      />
    );
  const action = settings ?? again;
  return (
    <TabStatus
      action={action ?? close}
      also={action === null ? undefined : close}
      detail={closing.failure ?? retrying.line?.text ?? null}
      title={tab.unavailableReason ?? "This tab can’t open right now"}
    />
  );
}

// A page has a tab and toolbar before it has a session. Only the bound
// session can own input, media or the task's page attachment.
type WorkspaceViewer =
  | Exclude<TabViewer, { kind: "page" }>
  | {
      readonly kind: "page";
      readonly sessionId: string | undefined;
      readonly surfaceId: TabId;
    };

/**
 * A listed tab, opened here or through the Host, then shown as its kind is shown.
 * A switch keeps its surrounding task and pane while the Host answers.
 * The page itself changes immediately to the destination's passive preview.
 */
function ViewedTab(
  props: TabSurfaceProps & {
    readonly intent: OpenIntent;
    readonly tab: Tab;
    readonly localSessionId: string | undefined;
  },
): ReactNode {
  const { intent, localSessionId, ...rest } = props;
  const { tab, hostClient } = props;
  const phoneManager = usePhoneBrowserManager();
  const own = useOwnPage(hostClient, tab, props.presence.shown);
  const here = useHereDeviceId(props.route.deploymentId);
  const savedDeviceId = hostClient.getSnapshot().tabs.deviceTabs?.deviceId ?? null;
  const onThisPhone =
    tab.kind === "page" &&
    ((here !== null && tab.computer.computerId === here) ||
      (savedDeviceId !== null && tab.computer.computerId === savedDeviceId) ||
      (phoneManager !== null && tab.computer.computerId === phoneManager.runnerId));
  // The Home can only ask this phone for a page it keeps, so it waits for its browser instead.
  const waking = usePhoneBrowserStarting() && onThisPhone;
  const starting = own || waking || localTabStarting(hostClient, tab.tabId);
  const local = localSessionId !== undefined || starting || !!hostedIdentity(tab.tabId);
  const available = local || tab.state !== "unavailable";
  const { state, retry, rebind, reconnect } = useTabViewer(
    props.hostClient,
    props.tab.tabId,
    !local && props.presence.shown,
    intent,
    available,
    props.tab,
  );
  const last = useRef<Extract<TabViewer, { kind: "page" }> | null>(null);
  const reactivate = useCallback(() => {
    last.current = null;
    retry();
  }, [retry]);
  // A page keeps its place, its address and its bar while its computer is away.
  const offline = !available && tab.kind === "page" && tab.unavailableCode === "computer-offline";
  // Retain a remote viewer only while reactivating that exact page. On a
  // switch detach its input immediately and let the new tab own the toolbar.
  if (local || offline || last.current?.surfaceId !== tab.tabId || state.status === "failed")
    last.current = null;
  if (!local && !offline && state.status === "ready" && state.viewer.kind === "page")
    last.current = state.viewer;
  if (
    !available &&
    !offline &&
    reconnect.state !== "reconnecting" &&
    reconnect.state !== "timed-out"
  )
    return (
      <Screen>
        <UnavailableTab
          deploymentId={props.route.deploymentId}
          hostClient={props.hostClient}
          key={props.tab.tabId}
          tab={props.tab}
        />
      </Screen>
    );
  // With no Home there is nobody to ask for a tab elsewhere, and it says so instead of loading on.
  const unasked = !local && !props.connected && state.status === "activating";
  const status =
    offline && !onThisPhone ? (
      <TabStatus detail={returnsWithComputer} title={offlineTitle(tab)} />
    ) : state.status === "failed" && !offline ? (
      <TabStatus action={{ label: "Try again", onPress: reactivate }} title={state.error} />
    ) : state.status === "waiting" || unasked || offline ? (
      <TabStatus
        {...(offline
          ? {}
          : {
              action: {
                label: "Try again",
                onPress: unasked ? () => retryConnection(hostClient.connection) : reactivate,
              },
            })}
        delayed={unasked}
        detail={
          onThisPhone ? "This tab opens as soon as this phone is ready." : returnsWithComputer
        }
        title={onThisPhone ? "Waiting for this phone…" : "Reconnecting…"}
        waiting
      />
    ) : null;
  // A page can show its controls even when activation needs another attempt.
  const viewer: WorkspaceViewer | null =
    !local && !offline && state.status === "ready"
      ? state.viewer
      : tab.kind === "page"
        ? (last.current ?? { kind: "page", sessionId: localSessionId, surfaceId: tab.tabId })
        : null;
  if (!viewer) return <Screen>{status ?? <TabStatus title="Opening…" waiting />}</Screen>;
  return (
    <Focused
      {...rest}
      onReactivate={retry}
      onSessionLost={rebind}
      reconnect={reconnect}
      viewer={viewer}
      pendingStatus={status}
    />
  );
}

/** What is beside the page: a Thread, or Home's new task being started from it. */
type Companion = { readonly kind: "thread"; readonly threadId: string } | { readonly kind: "task" };

/**
 * One tab with its own bar, and — where a pair fits — a second pane. The
 * tab's view makes room for its own keyboard; this screen only hears that it
 * is typing, so the pane being typed in is the one that lifts.
 */
function Focused(
  props: TabSurfaceProps & {
    readonly onReactivate: () => void;
    readonly onSessionLost: () => void;
    readonly reconnect: ReturnType<typeof useTabViewer>["reconnect"];
    readonly tab: Tab;
    readonly viewer: WorkspaceViewer;
    readonly pendingStatus: ReactNode;
  },
): ReactNode {
  const { hostClient, route, tab, viewer } = props;
  const hosted = useHostedPage(hostClient, tab.tabId);
  const { deploymentId } = route;
  const navigation = useNavigation();
  const headerHeight = useHeaderHeight();
  const drafts = useMobileClient().drafts;
  const [page, setPage] = useState<BrowserPageContentPart | null>(null);
  const [typing, setTyping] = useState(false);
  // The beside Thread's header as its own bar would say it, kept with whose it
  // is so another Thread never wears it while its own is on the way.
  const [named, setNamed] = useState<{
    readonly header: ThreadHeaderState;
    readonly threadId: string;
  } | null>(null);

  // Who is here: the tasks and connected agents the Host says use this tab, working while they
  // act in it, and nothing nearby. Only a task's conversation can stand beside the page.
  const agents = usePlaceAgents(hostClient, tab.tabId);
  const tasksHere = useMemo(
    () => agents.agents.flatMap((agent) => (agent.kind === "task" ? [agent] : [])),
    [agents],
  );

  const [chosen, setChosen] = useState<Companion | null>(null);
  const [remembered, setRemembered] = useState<string | null | undefined>(undefined);
  const firstAgent = tasksHere[0]?.owner.threadId ?? null;
  if (remembered === undefined && firstAgent !== null) setRemembered(firstAgent);
  const automatic = remembered === undefined ? firstAgent : remembered;
  const companion: Companion | null =
    chosen ?? (automatic === null ? null : { kind: "thread", threadId: automatic });

  const besideId = companion?.kind === "thread" ? companion.threadId : null;
  const onHeader = useCallback(
    (header: ThreadHeaderState) => {
      if (besideId !== null) setNamed({ header, threadId: besideId });
    },
    [besideId],
  );

  const shownPage = viewer.kind === "page" && page?.tabId === tab.tabId ? page : null;
  // The chat that published this plugin, read from the plugin itself: none when it had none.
  const { plugin } = usePlugin(hostClient, tab.kind === "plugin" ? (tab.pluginId ?? null) : null);
  const appThreadId = plugin?.plugin.taskId ?? null;
  const latest = useRef({ appThreadId, shownPage });
  latest.current = { appThreadId, shownPage };

  const { key } = useRoute();
  /** Reuse the conversation this page was opened from, directly or through its Tabs grid. */
  const openThread = useCallback(
    (threadId: string) => {
      const state = navigation.getState();
      const origin = state && browserOrigin(state, key);
      navigation.dispatch(
        origin?.route?.name === "Thread" &&
          isRecord(origin.route.params) &&
          origin.route.params["threadId"] === threadId
          ? StackActions.pop(origin.depth)
          : StackActions.push("Thread", { deploymentId, threadId }),
      );
    },
    [deploymentId, key, navigation],
  );
  // The way out, one step to the conversation side of the app or back to whatever opened the tab.
  const exit = useNavigationState((state) => browserExit(state, key));
  const leave = useMemo(
    () => ({
      exit,
      onPress: () => {
        const state = navigation.getState();
        const action = state && leaveBrowser(state, key, deploymentId);
        if (action) navigation.dispatch(action);
      },
    }),
    [deploymentId, exit, key, navigation],
  );
  const showBeside = useCallback((threadId: string) => setChosen({ kind: "thread", threadId }), []);
  /**
   * Ask's page goes on Home's new task draft, and is this reader's, so it is
   * shown, removed and sent from that draft like the words with it, and
   * survives leaving it unsent. It goes first, ahead of anything put there
   * before, since it is what is being asked about; the same tab asked about
   * again is the one place. A page Ask cannot name, such as a Mac app's, takes
   * any page an earlier Ask left off rather than leaving it to stand for what
   * was asked about; places picked from a list stay. Answers whether there is
   * such a draft.
   */
  const putPageOnDraft = useCallback(
    (target: AskTarget): boolean => {
      const { appThreadId: origin, shownPage: included } = latest.current;
      const userId = hostClient.getSnapshot().user?.id;
      const draftKey = target === "thread" ? origin : newTaskDraftKey(homeDraftId);
      if (userId === undefined || draftKey === null) return false;
      const held = drafts.readDraft(deploymentId, userId, draftKey)?.places ?? [];
      const next =
        included === null
          ? held.filter((part) => part.type !== "browser-page" || part.auto === false)
          : [included, ...withoutPlace(held, placePartKey(included))];
      void drafts.writeDraftPlaces(deploymentId, userId, draftKey, next).catch(() => undefined);
      return true;
    },
    [deploymentId, drafts, hostClient],
  );
  /** Ask, on a phone: that composer's own screen, with the page on its draft. */
  const askAway = useCallback(
    (target: AskTarget) => {
      if (!putPageOnDraft(target)) return;
      const { appThreadId: origin } = latest.current;
      if (target === "thread") {
        if (origin !== null) openThread(origin);
      } else navigation.dispatch(StackActions.popToTop());
    },
    [navigation, openThread, putPageOnDraft],
  );
  /** Ask, where a pair fits: the composer opens beside the page, with the page on its draft. */
  const askBeside = useCallback(
    (target: AskTarget) => {
      if (!putPageOnDraft(target)) return;
      const { appThreadId: origin } = latest.current;
      if (target === "task") setChosen({ kind: "task" });
      else if (origin !== null) setChosen({ kind: "thread", threadId: origin });
    },
    [putPageOnDraft],
  );
  const closeCompanion = useCallback(() => {
    setChosen(null);
    setRemembered(null);
  }, []);
  const shownBeside = useRef(besideId);
  shownBeside.current = besideId;
  // Done on the task beside the page moves on to the next one, as on its own screen.
  const companionDone = (threadId: string) => (next: string | null) => {
    if (
      !navigation.isFocused() ||
      shownBeside.current !== threadId ||
      listedRowThreadId(hostClient.getSnapshot(), threadId) !== threadId
    )
      return;
    if (next === null) closeCompanion();
    else showBeside(next);
  };
  const onStarted = useCallback(
    (threadId: string) => {
      setChosen({ kind: "thread", threadId });
      return navigation.isFocused();
    },
    [navigation],
  );

  // A new tab asked for from this page's bar answers over the page.
  const here = useBrowserHere(hostClient, deploymentId);
  const opening = useScreenAction(
    hostClient,
    tabActionKey("newTab", tab.tabId),
    tabActionSpecs.newTab,
  );
  const phoneManager = usePhoneBrowserManager();
  const viewport = useOpeningViewport(useWindowDimensions(), useContentInsets());
  const onOpenTab = useCallback(
    (url: string) => {
      if (tab.kind !== "page") return;
      const target = tabLinkTarget(
        hostClient,
        here,
        { computerId: tab.computer.computerId, profileId: tab.profile?.profileId },
        url,
      );
      const local =
        phoneManager?.localPresentation(deploymentId, tab.tabId) ||
        localTabStarting(hostClient, tab.tabId);
      const open = () =>
        openMobileTab({
          openerTabId: tab.tabId,
          viewport,
          navigation,
          hostClient,
          deploymentId,
          localMachineId: here.runnerId,
          target,
          address: url,
          failed: (error) => {
            throw error;
          },
        });
      if (local) {
        void open().catch(() => Alert.alert("Couldn’t open this page. Try again."));
      } else void opening.run(open);
    },
    [deploymentId, hostClient, here, navigation, opening, tab, phoneManager, viewport],
  );
  // The page's address, and a new tab from its menu, are typed in search over the page.
  const onSearch = useCallback(
    (address: string | null) =>
      navigation.dispatch(
        StackActions.push("BrowserSearch", {
          deploymentId,
          ...(address === null ? {} : { address: { tabId: tab.tabId, url: address } }),
        }),
      ),
    [deploymentId, navigation, tab.tabId],
  );
  const onWent = useCallback(() => navigation.setParams({ goTo: undefined }), [navigation]);
  // Another tab of the same browser takes this one's place in the route, as
  // Safari's tab swipe does; the way out still returns where the page came from.
  const onSwitchTab = useCallback(
    (tabId: string) => navigation.setParams(shownTabParams(TabIdSchema.parse(tabId))),
    [navigation],
  );
  // A popup takes the place of the page that opened it, and its ending returns there.
  const onPopup = useCallback(
    (tabId: string) => {
      rememberOpener(hostClient, TabIdSchema.parse(tabId), tab.tabId);
      onSwitchTab(tabId);
    },
    [hostClient, onSwitchTab, tab.tabId],
  );
  // This phone's browser comes back to the tab it showed last: the grid rings it and opens there.
  const inFront = props.presence.shown;
  useEffect(() => {
    if (inFront) rememberShownTab(hostClient, tab.tabId);
  }, [hostClient, inFront, tab.tabId]);
  // A tab opened from the grid has the list right under it: Tabs goes back to that one grid, this
  // tab ringed in it, rather than drawing a second over the tab. From anywhere else the list is a
  // sheet over the tab, starting with the tabs of the conversation it was opened from, if it was.
  const cardZoom = useTabZoom();
  const onShowTabs = useCallback(() => {
    const state = navigation.getState();
    if (route.threadId === undefined && isTabsGrid(state?.routes[state.index - 1])) {
      if (
        cardZoom?.back(route.tabId, () => {
          if (navigation.isFocused()) navigation.goBack();
          else cardZoom.cancel();
        })
      ) {
        // The card will pop the route after this setting commits. An ordinary
        // Back or a missing card still uses the native transition.
        navigation.setOptions({ animation: "none" });
        return;
      }
      navigation.goBack();
      return;
    }
    navigation.dispatch(
      StackActions.push("BrowserTabs", {
        deploymentId,
        tabId: route.tabId,
        ...(route.threadId === undefined ? {} : { threadId: route.threadId }),
      }),
    );
  }, [cardZoom, deploymentId, navigation, route.tabId, route.threadId]);
  const onShowAgents = useCallback(
    () => navigation.dispatch(StackActions.push("PlaceAgents", { deploymentId, tabId: tab.tabId })),
    [deploymentId, navigation, tab.tabId],
  );
  const [paired, setPaired] = useState(false);
  const title = tab.title.trim() || shownPage?.title || tabTitle(tab);
  // Closing only takes the tab off the list: an app's server and an agent's work go on.
  const closing = useTabClose(hostClient, tab.tabId);
  const pinChoice = usePinChoice(hostClient, tab.tabId);
  const appId = viewer.kind === "plugin" ? viewer.pluginId : null;
  const appReload = useRef<(() => void) | null>(null);
  const reloadApp = useCallback(() => appReload.current?.(), []);
  const openAppThread = useCallback(() => {
    const { appThreadId: origin } = latest.current;
    if (origin !== null) openThread(origin);
  }, [openThread]);
  const reportApp = useCallback(() => {
    if (appId !== null) contactSupport({ kind: "app", id: appId });
  }, [appId]);
  // Only a page that can leave this Home is shared; the app's own detail says so.
  const shareable = plugin?.share != null;
  const shareAppSheet = useCallback(() => {
    if (appId !== null)
      navigation.dispatch(StackActions.push("AppShare", { deploymentId, pluginId: appId }));
  }, [appId, deploymentId, navigation]);
  const appMenu = useMemo(
    (): AppMenu | null =>
      appId === null
        ? null
        : {
            closable: !closing.closing,
            live: !closing.closing,
            onClose: closing.close,
            onOpenThread: appThreadId === null ? null : openAppThread,
            onReload: reloadApp,
            onReport: reportApp,
            onShare: shareable ? shareAppSheet : null,
            pin: pinChoice,
          },
    [
      appId,
      appThreadId,
      closing.close,
      closing.closing,
      openAppThread,
      pinChoice,
      reloadApp,
      reportApp,
      shareAppSheet,
      shareable,
    ],
  );
  const onAsk = paired ? askBeside : askAway;
  // A task opens its conversation (beside the page while paired); a connected agent its own view.
  const openOwner = useCallback(
    (owner: WorkOwner, beside: boolean) => {
      if (owner.kind === "task") (beside ? showBeside : openThread)(owner.threadId);
      else
        navigation.dispatch(
          StackActions.push("AgentView", { deploymentId, connectionId: owner.connectionId }),
        );
    },
    [deploymentId, navigation, openThread, showBeside],
  );
  const onOpenAgent = useCallback(
    (owner: WorkOwner) => openOwner(owner, paired),
    [openOwner, paired],
  );
  const onAnswer = useCallback((owner: WorkOwner) => openOwner(owner, false), [openOwner]);
  // A choice made in a sheet over this tab, handed back as it closed: done as the bar does it.
  const handed = route.chosen ?? null;
  const latestChoice = useRef({ navigation, onAsk, onOpenAgent });
  latestChoice.current = { navigation, onAsk, onOpenAgent };
  useEffect(() => {
    if (handed === null) return;
    const act = latestChoice.current;
    act.navigation.setParams({ chosen: undefined });
    if (handed.kind === "ask") act.onAsk("task");
    else act.onOpenAgent(handed.owner);
  }, [handed]);
  const verticalBar = useVerticalBar();
  const companionShown = companion !== null;
  const pairedChrome = paired && companionShown && viewer.kind === "page";
  const place = useMemo(() => ({ hostClient, tabId: tab.tabId }), [hostClient, tab.tabId]);
  const placeAction = useMemo(
    () => ({ onAsk: () => onAsk("task"), onShowAgents }),
    [onAsk, onShowAgents],
  );
  // A page's Tabs button stands in the rail wherever there is one (`BrowserPage`).
  const rail = useRailDock() !== null && viewer.kind === "page";
  const tabsButton = useMemo(
    () => (
      <PlaceTabsButton
        beside={rail}
        hostClient={hostClient}
        onOpenTab={onSwitchTab}
        onPress={onShowTabs}
        tabId={tab.tabId}
        threadId={route.threadId ?? null}
      />
    ),
    [hostClient, onShowTabs, onSwitchTab, rail, route.threadId, tab.tabId],
  );
  const appPaired = paired && companionShown && appId !== null;
  // Beside its Thread an app has its own row, with Back, wherever the screen is.
  useLayoutEffect(() => {
    if (!appPaired) return;
    navigation.setOptions({ headerShown: false });
    return () => navigation.setOptions({ headerShown: true });
  }, [appPaired, navigation]);
  const voice = useVoiceAction();
  const appPair = useMemo(
    (): AppPairChrome | null =>
      appPaired && appMenu !== null
        ? {
            sections: appMenuSections(appMenu, [
              ...askChoices({ asksThread: appThreadId !== null, onAsk: askBeside }),
              ...(voice ? [{ id: "voice", ...voice }] : []),
            ]),
          }
        : null,
    [appMenu, appPaired, appThreadId, askBeside, voice],
  );
  const others = tasksHere.some(({ owner }) => owner.threadId !== besideId);
  const pairMenu: NativeMenuSection[] = [
    askChoices({ asksThread: false, onAsk: askBeside }),
    others
      ? tasksHere.map((agent) => ({
          id: `beside:${agent.owner.threadId}`,
          label: `${agent.title} · ${placeAgentState(agent)}`,
          onPress: () => showBeside(agent.owner.threadId),
          selected: agent.owner.threadId === besideId,
        }))
      : [],
  ];
  const pair: PagePairChrome | null = pairedChrome ? { menu: pairMenu } : null;
  const closeItem: NativeMenuOption = {
    destructive: true,
    disabled: closing.closing,
    icon: "xmark.circle",
    id: "close",
    label: "Close tab",
    onPress: closing.close,
  };
  // A new tab asked for from this page's bar answers over the page.
  const notices =
    opening.line === null ? null : (
      <View style={styles.pageLine}>
        <ActionLine line={opening.line} onDismiss={opening.dismiss} />
      </View>
    );
  const body =
    viewer.kind === "plugin" ? (
      <ConversationLinksProvider
        deploymentId={deploymentId}
        hostClient={hostClient}
        key={viewer.pluginId}
        threadId={route.threadId}
      >
        <AppTab
          pluginId={viewer.pluginId}
          closeFailure={closing.failure}
          closing={closing.closing}
          hostClient={hostClient}
          onRetryClose={closing.close}
          onTyping={setTyping}
          pair={appPair}
          place={place}
          reloadRef={appReload}
          title={title}
        />
      </ConversationLinksProvider>
    ) : viewer.kind === "phone" || viewer.kind === "window" ? (
      <ComputerOwnerView
        active={props.presence.interactive}
        appKey={
          viewer.view.target.kind === "app" ? computerAppIdentityKey(viewer.view.target.app) : null
        }
        generation={viewer.view.generation}
        hostClient={hostClient}
        key={`${viewer.view.viewId}:${viewer.view.generation}`}
        machineId={viewer.view.machineId}
        menu={pinChoice === null ? [closeItem] : [pinChoice, closeItem]}
        onReopen={props.onReactivate}
        onTyping={setTyping}
        reconnect={props.reconnect}
        tabId={tab.tabId}
        viewId={viewer.view.viewId}
      />
    ) : hosted ? (
      <HostedMobilePage
        pinChoice={pinChoice}
        browser={hosted}
        presence={props.presence}
        connected={props.connected}
        goTo={route.goTo}
        hostClient={hostClient}
        notices={notices}
        onOpenTab={onOpenTab}
        onSearch={onSearch}
        onWent={onWent}
        onSwitchTab={onSwitchTab}
        onTyping={setTyping}
        onViewing={setPage}
        pair={pair}
        tabId={tab.tabId}
      />
    ) : hostedIdentity(tab.tabId) ? (
      <TabStatus title="Opening…" waiting />
    ) : viewer.kind === "page" ? (
      <BrowserTab
        presence={props.presence}
        connected={props.connected}
        deploymentId={deploymentId}
        hereId={here.runnerId}
        goTo={route.goTo}
        hostClient={hostClient}
        notices={notices}
        onOpenTab={onOpenTab}
        onSearch={onSearch}
        onWent={onWent}
        onPopup={onPopup}
        onReactivate={props.onReactivate}
        onSessionLost={props.onSessionLost}
        onSwitchTab={onSwitchTab}
        onTyping={setTyping}
        onViewing={setPage}
        pair={pair}
        pinChoice={pinChoice}
        sessionId={viewer.sessionId}
        pendingStatus={props.pendingStatus}
        tabId={viewer.surfaceId}
      />
    ) : null;
  const companionActions = (threadId: string): readonly NativeMenuOption[] => [
    { id: "open", label: "Open as its own screen", onPress: () => openThread(threadId) },
    { icon: "xmark.circle", id: "close", label: "Close", onPress: closeCompanion },
  ];
  const closeOnly: readonly NativeMenuOption[] = [
    { icon: "xmark.circle", id: "close", label: "Close", onPress: closeCompanion },
  ];
  const second: PairCompanion | null =
    companion === null || !companionShown
      ? null
      : companion.kind === "task"
        ? {
            content: () => (
              <NewTaskCompanion
                deploymentId={deploymentId}
                hostClient={hostClient}
                onStarted={onStarted}
              />
            ),
            floating: false,
            pill: <CompanionCapsule actions={closeOnly} title="New task" />,
          }
        : {
            content: (headerClearance) => (
              <ThreadPane
                deploymentId={deploymentId}
                headerClearance={headerClearance}
                hostClient={hostClient}
                // Another Thread is another conversation: its draft, stream and
                // scroll are its own.
                key={companion.threadId}
                onGone={closeCompanion}
                onHeader={onHeader}
                onOpenThread={(id) =>
                  navigation.dispatch(StackActions.push("Thread", { deploymentId, threadId: id }))
                }
                requestId={null}
                withPage={{ page: shownPage, showTab: viewer.kind === "page" ? onSwitchTab : null }}
                threadId={companion.threadId}
              />
            ),
            floating: true,
            pill:
              named?.threadId === companion.threadId ? (
                <ThreadTitlePill
                  {...named.header}
                  deploymentId={deploymentId}
                  extraActions={companionActions(companion.threadId)}
                  floating
                  hostClient={hostClient}
                  maxWidth={companionPillWidth}
                  onFind={() =>
                    navigation.navigate("ThreadFind", {
                      deploymentId,
                      threadId: companion.threadId,
                    })
                  }
                  onMarkedDone={companionDone(companion.threadId)}
                  onOpenThread={openThread}
                  threadId={companion.threadId}
                />
              ) : (
                <CompanionCapsule
                  actions={companionActions(companion.threadId)}
                  title={
                    tasksHere.find(({ owner }) => owner.threadId === companion.threadId)?.title ??
                    ""
                  }
                />
              ),
          };
  return (
    <PlaceBarProvider
      action={placeAction}
      leave={leave}
      onAnswer={onAnswer}
      onShowTabs={onShowTabs}
      tabs={tabsButton}
      // A web page's own controls stand where the vertical bar's native Back would.
      verticalBar={verticalBar && viewer.kind !== "page"}
    >
      <PlaceHeader
        agents={agents}
        app={appMenu}
        asksThread={appThreadId !== null}
        noAsk={pairedChrome}
        onAsk={onAsk}
        onShowAgents={onShowAgents}
        onShowTabs={onShowTabs}
        place={place}
        threadId={route.threadId ?? null}
        title={title}
        verticalBar={verticalBar}
      />
      <PagePairSurface
        bleed={appId !== null ? "app" : viewer.kind === "page" ? "page" : null}
        body={
          viewer.kind === "page" ? (
            <TabSwipeLayer hostClient={hostClient} tabId={tab.tabId} shown={props.presence.shown}>
              {body}
            </TabSwipeLayer>
          ) : (
            body
          )
        }
        companion={second}
        // Only Android's app bar is in the room's way: on iOS an app runs under a
        // transparent bar, from the screen's top, and every other place has its own bar.
        keyboardVerticalOffset={appId !== null && Platform.OS !== "ios" ? headerHeight : 0}
        notices={notices}
        onPaired={setPaired}
        typing={typing}
      />
    </PlaceBarProvider>
  );
}

/** Wide enough for a task's name, never wider than a pane beside a page leaves it. */
const companionPillWidth = 320;

/**
 * The native bar the tab stands in for (`usePageHeader`). An app's bar carries its Tabs
 * button, whose count this alone reads, so a tab opening or closing elsewhere redraws nothing
 * else of the tab.
 */
function PlaceHeader(
  props: Omit<Parameters<typeof usePageHeader>[0], "tabs"> & {
    readonly onShowTabs: () => void;
    readonly threadId: string | null;
  },
): null {
  const { onShowTabs, threadId, ...header } = props;
  const count = useListedTabCount(header.place.hostClient, threadId, header.place.tabId);
  const tabs = useMemo(
    () => (header.app === null ? null : { count, onPress: onShowTabs }),
    [count, header.app, onShowTabs],
  );
  usePageHeader({ ...header, tabs });
  return null;
}

/**
 * The Tabs button on a tab's own bar: as many tabs as the list it opens shows as it opens
 * (`useListedTabCount`), the one number it draws and says. It reads the count itself, so the tab
 * redraws nothing for it. Held, it raises the pinned tabs, and one chosen takes this tab's place.
 */
const PlaceTabsButton = memo(function PlaceTabsButton(props: {
  readonly beside: boolean;
  readonly hostClient: HostClient;
  readonly onOpenTab: (tabId: TabId) => void;
  readonly onPress: () => void;
  readonly tabId: TabId;
  readonly threadId: string | null;
}): ReactNode {
  const count = useListedTabCount(props.hostClient, props.threadId, props.tabId);
  return (
    <TabsHold beside={props.beside} front={props.tabId} onOpen={props.onOpenTab}>
      {(actions) => (
        <ToolbarButton
          {...actions}
          accessibilityHint={props.threadId === null ? "Shows your tabs" : "Shows this task’s tabs"}
          count={count}
          label="Tabs"
          onPress={props.onPress}
        />
      )}
    </TabsHold>
  );
});

/**
 * Whether a browser tab is drawn as a page now: listed awake, with a page, by
 * a running browser.
 */
function browserShowsPage(session: BrowserSessionSummary | null, tab: Tab | undefined): boolean {
  return (
    session !== null &&
    session.state !== "closed" &&
    session.state !== "failed" &&
    !(session.state === "ready" && tab?.state !== "open")
  );
}

type LocalPhoneTabComponent = typeof import("../phone-browser/local-tab.js").LocalPhoneTab;
let loadedLocalPhoneTab: LocalPhoneTabComponent | null = null;
let loadingLocalPhoneTab: Promise<LocalPhoneTabComponent> | null = null;

function preloadLocalPhoneTab(): Promise<LocalPhoneTabComponent> {
  loadingLocalPhoneTab ??= import("../phone-browser/local-tab.js").then(({ LocalPhoneTab }) => {
    loadedLocalPhoneTab = LocalPhoneTab;
    return LocalPhoneTab;
  });
  return loadingLocalPhoneTab;
}

const LazyLocalPhoneTab = lazy(() =>
  preloadLocalPhoneTab().then((LocalPhoneTab) => ({ default: LocalPhoneTab })),
);

function renderLocalStatus(message: string, retry?: () => void): ReactNode {
  return (
    <View style={StyleSheet.absoluteFill}>
      <TabStatus
        title={message}
        {...(retry ? { action: { label: "Try again", onPress: retry } } : {})}
      />
    </View>
  );
}

interface BrowserTabLocalSlice {
  readonly admission: PhonePresentationAdmission | null;
  readonly offlineExpired: boolean;
}

function sameAdmission(
  left: PhonePresentationAdmission | null,
  right: PhonePresentationAdmission | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.sessionId === right.sessionId &&
    left.surfaceId === right.surfaceId &&
    left.runtimeId === right.runtimeId &&
    left.bindingId === right.bindingId &&
    left.targetControl === right.targetControl
  );
}

function sameBrowserTabLocalSlice(
  left: BrowserTabLocalSlice,
  right: BrowserTabLocalSlice,
): boolean {
  return (
    left.offlineExpired === right.offlineExpired && sameAdmission(left.admission, right.admission)
  );
}

/**
 * One page, in the browser session the Host's activation named. A page whose
 * browser has not caught up yet says it is opening; one whose browser ended
 * offers to open it again, which the Host restores in place.
 */
function BrowserTab(props: {
  readonly presence: PagePresence;
  readonly connected: boolean;
  readonly deploymentId: string;
  /** This phone's own device in the Deployment, which needs no name beside a page. */
  readonly hereId: string | null;
  readonly goTo: TabRoute["goTo"];
  readonly hostClient: HostClient;
  readonly pendingStatus: ReactNode;
  readonly notices?: ReactNode;
  readonly onOpenTab: (url: string) => void;
  readonly onSearch: (address: string | null) => void;
  readonly onWent: () => void;
  readonly onPopup: (tabId: string) => void;
  /** Ask the Host to open this tab again, as the person's own Open. */
  readonly onReactivate: () => void;
  /** The session this page was shown in is gone: ask where the tab is now, as no Open. */
  readonly onSessionLost: () => void;
  readonly onSwitchTab: (tabId: string) => void;
  readonly onTyping: (typing: boolean) => void;
  readonly onViewing: (page: BrowserPageContentPart | null) => void;
  /** What the page's bar adds while a Thread is beside it. */
  readonly pair: PagePairChrome | null;
  readonly pinChoice: NativeMenuOption | null;
  readonly sessionId: string | undefined;
  readonly tabId: TabId;
}): ReactNode {
  const { hostClient, tabId } = props;
  const phoneManager = usePhoneBrowserManager();
  const selectLocalSlice = useCallback(
    (presentation: PhoneTabPresentation | null): BrowserTabLocalSlice => ({
      admission: phoneManager?.localPresentation(props.deploymentId, tabId) ?? null,
      offlineExpired: presentation?.offlineStanding === "offline-expired",
    }),
    [phoneManager, props.deploymentId, tabId],
  );
  const localSlice = usePhoneTabSelector(
    phoneManager,
    tabId,
    selectLocalSlice,
    sameBrowserTabLocalSlice,
  );
  const local = localSlice.admission;
  const navigation = useNavigation();
  const sessionId = local?.sessionId ?? props.sessionId;

  const selectSession = useCallback(
    (snapshot: HostSnapshot) => snapshot.browserSessions.find(({ id }) => id === sessionId) ?? null,
    [sessionId],
  );
  const session = useHostSelector(hostClient, selectSession);
  const starting = localTabStarting(hostClient, tabId);
  // Preload LocalPhoneTab in parallel with native WebView creation so frame-1 mount avoids a
  // Suspense waterfall on the first local open while keeping non-native unit tests lazy.
  useEffect(() => {
    if (phoneManager !== null && (starting || local !== null)) void preloadLocalPhoneTab();
  }, [local, phoneManager, starting]);
  const localTabComponent = useRef<LocalPhoneTabComponent | typeof LazyLocalPhoneTab | null>(null);
  if (local && phoneManager && localTabComponent.current === null) {
    localTabComponent.current = loadedLocalPhoneTab ?? LazyLocalPhoneTab;
  }
  const listed = useTabChrome(hostClient, tabId);
  const live = browserShowsPage(session, listed);
  // Paused after a long time offline: this phone's own view is gone, but the page keeps its place
  // with the calm cover that says so and Try again, rather than falling back to Opening…. A live
  // session the Host still streams (an agent's tab) is shown instead of the cover; a session the
  // Host listed before it went away streams nothing, so the cover stays.
  const localExpired =
    phoneManager !== null &&
    local === null &&
    !(live && props.connected) &&
    localSlice.offlineExpired;
  const runnerId = session?.placement.runnerId ?? null;
  const selectElsewhere = useCallback(
    (snapshot: HostSnapshot) => deviceElsewhere(snapshot.machines, runnerId, props.hereId),
    [props.hereId, runnerId],
  );
  const elsewhere = useHostSelector(hostClient, selectElsewhere, sameDeviceElsewhere);
  const { deploymentId } = props;
  const device = useMemo<PageDevice | null>(
    () =>
      elsewhere === null
        ? null
        : {
            glyph: computerSymbols[elsewhere.glyph],
            name: elsewhere.name,
            online: elsewhere.online,
            onOpen: () =>
              navigation.dispatch(
                StackActions.push("SettingsDeviceDetail", {
                  deploymentId,
                  machineId: elsewhere.id,
                }),
              ),
          },
    [deploymentId, elsewhere, navigation],
  );
  // Which way the page came from the tab before it, by the browser's own order.
  const shown = useRef<{ readonly arrival: -1 | 0 | 1; readonly tabId: string }>({
    arrival: 0,
    tabId,
  });
  if (shown.current.tabId !== tabId) {
    const order = hostClient.getSnapshot().tabs.strip.ordered as readonly string[];
    const from = order.indexOf(shown.current.tabId);
    const to = order.indexOf(tabId);
    shown.current = { arrival: from >= 0 && to >= 0 && to < from ? -1 : 1, tabId };
  }
  useBrowserPopupFollow(
    hostClient,
    !local && sessionId !== undefined && live && props.presence.interactive
      ? { sessionId, tabId }
      : null,
    props.onPopup,
  );
  const followLocal = !!local && props.presence.interactive;
  const { onPopup } = props;
  useEffect(() => {
    if (!phoneManager || !followLocal) return;
    return phoneManager.onLocalPopupOpened((event) => {
      if (event.openerTabId !== tabId) return;
      const popup = TabIdSchema.parse(event.tabId);
      publishLocalTab(hostClient, phoneManager, popup, tabId);
      onPopup(popup);
    });
  }, [followLocal, hostClient, onPopup, phoneManager, tabId]);
  // The browser it was opened in is gone while the tab stays listed: the Host
  // restored it elsewhere, so ask once where it is now.
  const asked = useRef<string | null>(null);
  const syncing = useTabsSyncing(hostClient);
  const vanished =
    sessionId !== undefined && session === null && local === null && !starting && !localExpired;
  const previous = useRef<{ tabId: TabId; session: BrowserSessionSummary } | null>(null);
  if (live && session && !local) previous.current = { tabId, session };
  const lastSession =
    vanished && previous.current?.tabId === tabId ? previous.current.session : null;
  const { onReactivate, onSessionLost } = props;
  useEffect(() => {
    if (!vanished) {
      asked.current = null;
      return;
    }
    if (syncing || !props.connected || !props.presence.shown || asked.current === tabId + sessionId)
      return;
    // The session and the tab inventory can be delivered in the same turn.
    let current = true;
    queueMicrotask(() => {
      if (!current || hostClient.getSnapshot().tabs.syncing) return;
      asked.current = tabId + sessionId;
      onSessionLost();
    });
    return () => {
      current = false;
    };
  }, [
    hostClient,
    onSessionLost,
    props.connected,
    props.presence.shown,
    sessionId,
    syncing,
    tabId,
    vanished,
  ]);
  // A Cloud Computer's browser that could not start stands in for its page; tabs and sign-ins
  // are kept. Every other browser is `not-pooled` and never shows this.
  const sleep = useBrowserSleep(hostClient, tabId);
  const closeUnconfirmed = browserCloseUnconfirmed(session, sleep.closeUnconfirmed);
  const [dismissingUnconfirmed, setDismissingUnconfirmed] = useState(false);
  const startFailure = browserStartFailure(sleep.browser);
  const [trying, setTrying] = useState(false);
  if (!local && !starting && closeUnconfirmed) {
    return (
      <InsetView style={styles.fill}>
        {props.notices}
        <TabStatus
          action={{
            label: closeUnconfirmed.action,
            onPress: () => {
              if (dismissingUnconfirmed) return;
              setDismissingUnconfirmed(true);
              void dismissBrowserSession(hostClient, closeUnconfirmed.sessionId)
                .catch(() => Alert.alert(closeUnconfirmed.title, "Try again in a moment."))
                .finally(() => setDismissingUnconfirmed(false));
            },
          }}
          detail={closeUnconfirmed.detail}
          title={closeUnconfirmed.title}
        />
      </InsetView>
    );
  }
  if (!local && !starting && startFailure && sleep.browser.kind === "failed") {
    const computerId = sleep.browser.computerId;
    return (
      <InsetView style={styles.fill}>
        {props.notices}
        <TabStatus
          action={{
            label: trying ? browserSleepWords.trying : browserSleepWords.tryAgain,
            onPress: () => {
              if (trying) return;
              setTrying(true);
              void restartPooledBrowser(hostClient, computerId)
                .catch((error: unknown) =>
                  Alert.alert(browserSleepWords.failedTitle, browserRestartFailure(error)),
                )
                .finally(() => setTrying(false));
            },
          }}
          also={
            startFailure.contactSupport
              ? { label: browserSleepWords.contactSupport, onPress: () => contactSupport() }
              : undefined
          }
          detail={startFailure.detail}
          title={startFailure.title}
        />
      </InsetView>
    );
  }
  // Nothing the person does helps a browser being set up or paused: its words, and no action.
  const notReady = browserNotReady(sleep.browser);
  if (!local && !starting && notReady)
    return (
      <InsetView style={styles.fill}>
        {props.notices}
        <TabStatus detail={notReady.detail} title={notReady.title} waiting={notReady.waiting} />
      </InsetView>
    );

  // One page per tab: a new session under the same tab (the Host restoring it, a reconnect) is
  // followed in place, so the page, its address and this phone's own view never remount.
  const page = (nativeContent: ReactNode, expired = false) => (
    <BrowserPage
      localExpired={expired}
      nativeContent={nativeContent}
      pendingStatus={
        props.pendingStatus ??
        (sessionId === undefined && listed?.state === "asleep" ? (
          <TabStatus
            detail={listed.url ? [{ address: listed.url }] : null}
            title={tabWakingWords}
            waiting
          />
        ) : null)
      }
      notices={props.notices}
      presence={props.presence}
      arrival={shown.current.arrival}
      connected={props.connected}
      device={device}
      hostClient={hostClient}
      key={tabId}
      goTo={props.goTo}
      onOpenTab={props.onOpenTab}
      onSearch={props.onSearch}
      onSwitchTab={props.onSwitchTab}
      pair={props.pair}
      pinChoice={props.pinChoice}
      onTyping={props.onTyping}
      onWent={props.onWent}
      onViewing={props.onViewing}
      phoneManager={phoneManager}
      session={session ?? lastSession}
      sessionId={sessionId}
      tabId={tabId}
    />
  );
  // A page this phone holds keeps its whole bar while the Host is away or catching up: its
  // address, Back, Forward, Reload, Tabs and its dialogs are all answered here.
  if (local && phoneManager) {
    const ActiveLocalPhoneTab = localTabComponent.current ?? LazyLocalPhoneTab;
    return page(
      <Suspense fallback={null}>
        <ActiveLocalPhoneTab
          connected={props.connected}
          presence={props.presence}
          deploymentId={props.deploymentId}
          hostClient={hostClient}
          manager={phoneManager}
          admission={local}
          status={renderLocalStatus}
        />
      </Suspense>,
    );
  }
  if (starting) return page(<View style={styles.fill} />);
  if (localExpired) return page(null, true);
  if (sessionId === undefined || lastSession) return page(undefined);
  if (vanished)
    return (
      <TabStatus
        title="Reconnecting…"
        waiting
        action={{ label: "Try again", onPress: onReactivate }}
      />
    );
  if (live && session !== null) return page(undefined);
  if (session?.state === "closed" || session?.state === "failed")
    return (
      <InsetView style={styles.fill}>
        {props.notices}
        <TabStatus
          action={{ label: "Open again", onPress: props.onReactivate }}
          detail={session.state === "failed" ? session.error : null}
          title={session.state === "failed" ? "This page stopped working" : "This page is asleep"}
        />
      </InsetView>
    );
  return (
    <InsetView style={styles.fill}>
      {props.notices}
      <TabStatus title="Opening…" waiting />
    </InsetView>
  );
}

/** An app's menu, beside the way out in its pane's own top row while a Thread is beside it. */
interface AppPairChrome {
  readonly sections: readonly NativeMenuSection[];
}

/**
 * Closing this tab: it leaves the list, and the screen moves on when the
 * list says so. A refusal stays here with why; an answer for a tab no longer
 * shown changes nothing.
 */
function useTabClose(
  hostClient: HostClient,
  tabId: TabId,
): { readonly close: () => void; readonly closing: boolean; readonly failure: string | null } {
  const operation = useScreenAction(hostClient, tabActionKey("close", tabId), tabActionSpecs.close);
  const { run } = operation;
  const close = useCallback(
    () => void run(() => closeTabs(hostClient, [tabId])),
    [hostClient, run, tabId],
  );
  return { close, closing: operation.running, failure: operation.line?.text ?? null };
}

/**
 * An Opensteer App open as a tab, edge to edge. Its name and menu are the
 * native bar's title, or beside a Thread a row of its pane's own; on iOS the
 * app scrolls under either, and elsewhere it starts below. It reads only
 * whether it has ended, so a streamed token never reaches its WebView.
 */
const AppTab = memo(function AppTab(props: {
  readonly pluginId: string;
  readonly closeFailure: string | null;
  readonly closing: boolean;
  readonly hostClient: HostClient;
  readonly onRetryClose: () => void;
  readonly onTyping: (typing: boolean) => void;
  readonly pair: AppPairChrome | null;
  readonly place: { readonly hostClient: HostClient; readonly tabId: string };
  readonly reloadRef: RefObject<(() => void) | null>;
  readonly title: string;
}): ReactNode {
  const { pluginId, hostClient, onTyping, pair } = props;
  const focused = useIsFocused();
  const handleAppUiAction = useAppUiActionHandler(
    hostClient.getSnapshot().deploymentId ?? "",
    hostClient,
  );
  const insets = useContentInsets();
  const band = useTopBand();
  const headerHeight = useHeaderHeight();
  const known = useHostSelector(hostClient, (snapshot) => snapshot.deploymentShape !== null);
  // What the pane's own row covers, its top inset included, as last measured.
  const [row, setRow] = useState<number | null>(null);
  const onRowLayout = useCallback((event: LayoutChangeEvent) => {
    const { height } = event.nativeEvent.layout;
    if (height > 0) setRow(height);
  }, []);
  const top =
    pair !== null
      ? (row ?? topRowRegion(band, appRowGap))
      : // Under a transparent bar, the pane's safe area is the bar's height.
        Platform.OS === "ios"
        ? Math.max(insets.top, headerHeight)
        : insets.top;
  const chrome = useMemo(
    () => ({ bottom: insets.bottom, left: insets.left, right: insets.right, top }),
    [insets.bottom, insets.left, insets.right, top],
  );
  const tab = useMemo(() => ({ chrome, reloadRef: props.reloadRef }), [chrome, props.reloadRef]);
  // A composer beside the app can hold the keyboard too; only a field in the
  // app leaves no native input focused.
  const typing = useKeyboardVisible() && TextInput.State.currentlyFocusedInput() === null;
  useEffect(() => {
    onTyping(typing);
    return () => onTyping(false);
  }, [onTyping, typing]);
  // A covered page could run a second copy; locking the phone must not lose the app's state.
  if (!focused) return null;
  const clear = {
    paddingBottom: chrome.bottom,
    paddingLeft: chrome.left,
    paddingRight: chrome.right,
    paddingTop: chrome.top,
  };
  return (
    <View style={styles.fill}>
      {!known ? (
        <View style={[styles.fill, clear]}>
          <TabStatus title="Loading app…" waiting />
        </View>
      ) : props.closing ? (
        <View style={[styles.fill, clear]}>
          <TabStatus title="Closing…" waiting />
        </View>
      ) : (
        <AppFrame
          client={hostClient}
          onUiAction={handleAppUiAction}
          pluginId={pluginId}
          tab={tab}
        />
      )}
      {props.closeFailure === null ? null : (
        <View
          pointerEvents="box-none"
          style={[
            styles.overApp,
            { paddingLeft: chrome.left, paddingRight: chrome.right, top: chrome.top },
          ]}
        >
          <View style={styles.pageLine}>
            <AppText role="caption" tone="muted">
              {props.closeFailure}
            </AppText>
            <SecondaryButton compact label="Try again" onPress={props.onRetryClose} />
          </View>
        </View>
      )}
      {pair === null ? null : (
        <TopBandRow
          band={band}
          gap={appRowGap}
          onLayout={onRowLayout}
          style={styles.appRowBand}
          testID="app-pane-bar"
        >
          <View pointerEvents="box-none" style={styles.appRow}>
            <ToolbarLeave ownRow />
            <View pointerEvents="box-none" style={styles.appRowTitle}>
              <AppPill
                floating
                maxWidth={companionPillWidth}
                place={props.place}
                sections={pair.sections}
                title={props.title}
              />
            </View>
            {/* Balances Back, so the name is centred over the pane as a bar's title is. */}
            <View style={styles.appRowBalance} />
          </View>
        </TopBandRow>
      )}
    </View>
  );
});

/** What a tab with no picture says, centred where the page would be. */
function TabStatus(props: {
  readonly action?: { readonly label: string; readonly onPress: () => void };
  /** A second way out, under the first. */
  readonly also?: { readonly label: string; readonly onPress: () => void } | undefined;
  /**
   * Hold passive reconciliation status briefly so a quick browser resume or
   * inventory sync reveals the live page directly without a 1-frame spinner
   * flash. Intentional user-triggered states leave this false.
   */
  readonly delayed?: boolean;
  /** Why, under the title, when there is more to say; with an address, as parts. */
  readonly detail?: string | readonly SentencePart[] | null;
  readonly title: string;
  readonly waiting?: boolean;
}): ReactNode {
  return (
    <Animated.View
      accessibilityLiveRegion="polite"
      {...(props.delayed === true ? { entering: dim } : {})}
      style={styles.ended}
    >
      {props.waiting === true ? <ActivityIndicator color={color.muted} /> : null}
      <AppText role="bodyMedium" style={styles.centred}>
        {props.title}
      </AppText>
      {!props.detail ? null : typeof props.detail === "string" ? (
        <AppText role="secondary" style={styles.centred} tone="muted">
          {props.detail}
        </AppText>
      ) : (
        <AddressSentence
          parts={props.detail}
          role="secondary"
          style={styles.centred}
          tone="muted"
        />
      )}
      {props.action === undefined ? null : (
        <SecondaryButton label={props.action.label} onPress={props.action.onPress} />
      )}
      {props.also === undefined ? null : (
        <SecondaryButton label={props.also.label} onPress={props.also.onPress} />
      )}
    </Animated.View>
  );
}

/** The second pane beside a page, under the pill that names it and puts it away. */
interface PairCompanion {
  /** Given how far down the floating pill covers the pane. */
  readonly content: (headerClearance: number) => ReactNode;
  /** The pill floats over content that scrolls under it, rather than standing above it. */
  readonly floating: boolean;
  readonly pill: ReactNode;
}

/**
 * The page and its bar, and the second pane where the surface fits two: side
 * by side, the page leading; or tabletop, the page above a fold and the pane
 * below. Compact, it is the page alone. This view measures its own surface and
 * the regions reserved in it — its origin is under the navigation bar, not the
 * window's — and is the only thing that decides which.
 *
 * The page is always the first child of the same tree, so its live channel
 * stays mounted through a fold, a rotation, and the second pane coming and
 * going. Each pane is given its size by the arrangement, never by measuring
 * the other.
 *
 * The keyboard belongs to whichever pane is typing: the page while its address
 * or the remote page's keyboard is up, the second pane otherwise. Only that
 * pane makes room for it. In tabletop the second pane is under the fold, where
 * the keyboard comes up, so while its composer is typing the page gives up its
 * half rather than leave the composer no room.
 */
function PagePairSurface(props: {
  /**
   * The page places itself in its insets, running under its chrome: an app as an app does, and
   * a page on this phone as Safari's does. Null keeps the page to the pane's insets.
   */
  readonly bleed: "app" | "page" | null;
  readonly body: ReactNode;
  readonly companion: PairCompanion | null;
  readonly keyboardVerticalOffset: number;
  readonly notices: ReactNode;
  /** Whether a second pane fits beside the page, which changes what the bar's agent and Ask do. */
  readonly onPaired: (paired: boolean) => void;
  readonly typing: boolean;
}): ReactNode {
  const [bounds, setBounds] = useState<Size>({ height: 0, width: 0 });
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const { height, width } = event.nativeEvent.layout;
    setBounds((current) =>
      current.height === height && current.width === width ? current : { height, width },
    );
  }, []);
  return (
    <ReservedRegionsProvider onLayout={onLayout} style={styles.fill}>
      <PagePair {...props} bounds={bounds} />
    </ReservedRegionsProvider>
  );
}

function PagePair(
  props: Parameters<typeof PagePairSurface>[0] & { readonly bounds: Size },
): ReactNode {
  const { bounds, companion, onPaired, typing } = props;
  const regions = useReservedRegions();
  const ready = useReservedRegionsReady();
  const { fontScale } = useWindowDimensions();
  const keyboard = useKeyboardVisible();
  const rtl = I18nManager.isRTL;
  // The pair's own safe area, measured where the pair is: what a pane at each
  // edge cannot use, so a fit is judged on the room the panes really have.
  const insets = useSafeAreaInsets();
  const previous = useRef<PagePairArrangement>({ mode: "stacked" });
  const derived = derivePagePair({
    bounds,
    fontScale,
    insets,
    previous: previous.current,
    ready,
    regions,
    rtl,
  });
  useLayoutEffect(() => {
    previous.current = derived.pair;
  });
  const paired = derived.pair.mode !== "stacked";
  useLayoutEffect(() => onPaired(paired), [onPaired, paired]);
  // Nothing to put beside the page: it takes the most room it has off the folds.
  const pair: PagePairArrangement = companion !== null ? derived.pair : { mode: "stacked" };
  const region = companion !== null ? derived.region : derived.alone;
  // Once beside the page, the companion stays mounted through a window too
  // narrow for two, as the page does, so its draft, stream and scroll are
  // there when the pair returns. Out of view it is inert: unseen, untouchable,
  // unreachable by a screen reader, and — told by its pane — claiming nothing
  // and marking nothing read. It keeps the size it had beside the page, so its
  // text does not reflow; it still follows its transcript, which is the cost of
  // keeping it. A phone that never pairs never draws it.
  const beside = pair.mode !== "stacked";
  const kept = useRef(false);
  kept.current = companion !== null && (beside || kept.current);
  const besideSize = useRef<Size | null>(null);
  const onCompanionLayout = useCallback((event: LayoutChangeEvent) => {
    const { height, width } = event.nativeEvent.layout;
    besideSize.current = { height, width };
  }, []);

  // Tabletop, with the second pane's composer typing under the fold.
  const yielding = pair.mode === "tabletop" && keyboard && !typing;
  const { pageClearance, conversationClearance } = pairClearances(
    bounds,
    regions,
    yielding ? { mode: "stacked" } : pair,
    region,
    rtl,
  );
  // Off every fold the arrangement is not split at: the pair is drawn in its region.
  const around = edgesAround(bounds, region, rtl);
  const placed = {
    paddingBottom: around.bottom,
    paddingEnd: around.end,
    paddingStart: around.start,
    paddingTop: around.top,
  };
  // Changes exactly when a pane moves, so whatever was aimed at the old place
  // (a touch held on the page) is let go.
  const geometry = `${pair.mode}:${
    pair.mode === "side" ? pair.pageWidth : pair.mode === "tabletop" ? pair.pageHeight : 0
  }:${region.x},${region.y},${region.width},${region.height}:${yielding ? "yielding" : "set"}`;

  const pageStyle =
    pair.mode === "side"
      ? { width: pair.pageWidth }
      : pair.mode === "tabletop"
        ? yielding
          ? { flexShrink: 1, maxHeight: pair.pageHeight, minHeight: 0 }
          : { height: pair.pageHeight }
        : styles.pageAlone;
  const behavior = Platform.OS === "ios" ? "padding" : "height";
  return (
    <View
      style={[styles.fill, pair.mode === "side" ? styles.row : null, placed]}
      testID={`pair-${derived.pair.mode}`}
    >
      <KeyboardAvoidingView
        behavior={behavior}
        enabled={typing}
        keyboardVerticalOffset={props.keyboardVerticalOffset}
        style={pageStyle}
        testID="page-slot"
      >
        <Pane clearance={pageClearance} geometry={`${geometry}:page`} style={styles.fill}>
          {props.bleed === "app" ? (
            <View style={styles.fill} testID="page-content">
              {props.body}
              <NoticesOver>{props.notices}</NoticesOver>
            </View>
          ) : (
            // Browser pages (local or streamed) own all four edges, placing their own top band,
            // side columns, foot bar, rail capsule and notices without double padding. Other
            // surfaces (Mac apps, phone displays) stay inside the pane's insets.
            <PageInsetView bled={props.bleed === "page"} style={styles.fill} testID="page-content">
              {props.bleed === "page" ? null : props.notices}
              {props.body}
            </PageInsetView>
          )}
        </Pane>
      </KeyboardAvoidingView>
      {companion === null || !kept.current ? null : (
        <>
          <View
            style={
              pair.mode === "side"
                ? { width: pair.gap }
                : pair.mode === "stacked" || yielding
                  ? null
                  : { height: pair.gap }
            }
          />
          <KeyboardAvoidingView
            accessibilityElementsHidden={!beside}
            behavior={behavior}
            enabled={beside && !typing}
            importantForAccessibility={beside ? "auto" : "no-hide-descendants"}
            keyboardVerticalOffset={props.keyboardVerticalOffset}
            onLayout={onCompanionLayout}
            pointerEvents={beside ? "auto" : "none"}
            style={
              pair.mode === "side"
                ? styles.besidePage
                : pair.mode === "stacked"
                  ? [styles.outOfView, besideSize.current]
                  : yielding
                    ? styles.underKeyboard
                    : styles.belowFold
            }
            testID="conversation-slot"
          >
            <Pane
              clearance={conversationClearance}
              geometry={`${geometry}:conversation`}
              hidden={!beside}
              style={styles.fill}
            >
              <CompanionPane companion={companion} />
            </Pane>
          </KeyboardAvoidingView>
        </>
      )}
    </View>
  );
}

/** Notices over a page that runs under its chrome: at the foot, where it has none. */
function NoticesOver(props: { readonly children: ReactNode }): ReactNode {
  const insets = useContentInsets();
  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.overApp,
        { bottom: insets.bottom, paddingLeft: insets.left, paddingRight: insets.right },
      ]}
    >
      {props.children}
    </View>
  );
}

/** The pane's insets as padding, or none for a page that keeps clear of them itself. */
function PageInsetView(props: {
  readonly bled: boolean;
  readonly children: ReactNode;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}): ReactNode {
  const insets = useContentInsets();
  return (
    <View
      style={[
        props.style,
        props.bled
          ? null
          : {
              paddingBottom: insets.bottom,
              paddingLeft: insets.left,
              paddingRight: insets.right,
              paddingTop: insets.top,
            },
      ]}
      testID={props.testID}
    >
      {props.children}
    </View>
  );
}

/** What the pair's reserved regions ask of each pane's edges, in its own place. */
function pairClearances(
  bounds: Size,
  regions: readonly ReservedRegion[],
  pair: PagePairArrangement,
  region: Rect,
  rtl: boolean,
): { readonly conversationClearance: EdgeInsets; readonly pageClearance: EdgeInsets } {
  if (bounds.width <= 0 || bounds.height <= 0)
    return { conversationClearance: noInsets, pageClearance: noInsets };
  const { occlusions } = surfaceRegions(bounds, regions);
  if (occlusions.length === 0) return { conversationClearance: noInsets, pageClearance: noInsets };
  if (pair.mode === "side") {
    const conversationWidth = region.width - pair.pageWidth - pair.gap;
    const page = {
      ...region,
      width: pair.pageWidth,
      x: rtl ? region.x + region.width - pair.pageWidth : region.x,
    };
    const conversation = {
      ...region,
      width: conversationWidth,
      x: rtl ? region.x : region.x + pair.pageWidth + pair.gap,
    };
    return {
      conversationClearance: occlusionClearance(conversation, occlusions),
      pageClearance: occlusionClearance(page, occlusions),
    };
  }
  if (pair.mode === "tabletop") {
    const top = pair.pageHeight + pair.gap;
    return {
      conversationClearance: occlusionClearance(
        { ...region, height: region.height - top, y: region.y + top },
        occlusions,
      ),
      pageClearance: occlusionClearance({ ...region, height: pair.pageHeight }, occlusions),
    };
  }
  // The page alone — or tabletop giving way to the keyboard — each pane's
  // place moves with its content, so both clear the whole region.
  const clearance = occlusionClearance(region, occlusions);
  return { conversationClearance: clearance, pageClearance: clearance };
}

const appRowGap = { above: space[4], below: space[8] } as const;
const companionPillGap = { above: space[8], below: space[4] } as const;

/** A new task beside the page. It has no route of its own, so it holds the group it starts in. */
function NewTaskCompanion(
  props: Pick<ComponentProps<typeof NewTaskPane>, "deploymentId" | "hostClient" | "onStarted">,
): ReactNode {
  const [groupId, setGroupId] = useState<string | null>(null);
  return (
    <NewTaskPane
      {...props}
      autoFocus
      avoidKeyboard={false}
      groupId={groupId}
      onGroup={setGroupId}
    />
  );
}

/**
 * The pane beside a page under its pill: the pill in the pane's own top band
 * or safe area, and a transcript that starts below it and scrolls beneath it,
 * as the standalone Thread's does under its bar.
 */
function CompanionPane(props: { readonly companion: PairCompanion }): ReactNode {
  const { companion } = props;
  const band = useTopBand();
  // What the pill covers, top inset and gaps included, as last measured.
  const [covered, setCovered] = useState<number | null>(null);
  const onPillLayout = useCallback((event: LayoutChangeEvent) => {
    const { height } = event.nativeEvent.layout;
    if (height > 0) setCovered(height);
  }, []);
  const pill = (
    <TopBandRow
      band={band}
      gap={companionPillGap}
      onLayout={onPillLayout}
      style={companion.floating ? styles.floatingPill : undefined}
      testID="conversation-name"
    >
      <View pointerEvents="box-none" style={styles.pill}>
        {companion.pill}
      </View>
    </TopBandRow>
  );
  if (!companion.floating)
    return (
      <>
        {pill}
        {companion.content(0)}
      </>
    );
  return (
    <>
      {companion.content(covered ?? topRowRegion(band, companionPillGap))}
      {pill}
    </>
  );
}

const styles = StyleSheet.create({
  // Over the app, which scrolls under it; Back and a balancing slot keep the name centred.
  appRow: {
    alignItems: "center",
    flexDirection: "row",
    paddingHorizontal: space[12],
  },
  appRowBand: { end: 0, position: "absolute", start: 0, top: 0 },
  appRowBalance: { width: touchTarget },
  appRowTitle: { alignItems: "center", flex: 1, minWidth: 0, paddingHorizontal: space[8] },
  // Beside the page, the second pane is a column of its own, edged by one hairline.
  besidePage: {
    backgroundColor: color.background,
    borderColor: color.lineStrong,
    borderStartWidth: StyleSheet.hairlineWidth,
    flex: 1,
  },
  belowFold: { backgroundColor: color.background, flex: 1 },
  centred: { textAlign: "center" },
  ended: {
    alignItems: "center",
    flex: 1,
    gap: space[12],
    justifyContent: "center",
    padding: space[24],
  },
  fill: { flex: 1 },
  floatingPill: { end: 0, position: "absolute", start: 0, top: 0 },
  overApp: { end: 0, position: "absolute", start: 0 },
  // Laid out, so its native views and scroll position stay, but not drawn.
  outOfView: { left: 0, opacity: 0, position: "absolute", top: 0 },
  // Alone, the page and its bar have the whole surface. It has no
  // floor: with the keyboard up on a short screen, a floor is what pushes the
  // page's own address field under the keyboard.
  pageAlone: { flex: 1, minHeight: 0 },
  // An action's line over a page or an app: on the plate, so it reads over any picture.
  pageLine: {
    ...material.float,
    alignItems: "flex-start",
    borderRadius: radius.md,
    gap: space[8],
    margin: space[8],
    padding: space[12],
  },
  // Centred over the pane, clear of its edges.
  pill: { alignItems: "center", paddingHorizontal: space[12] },
  row: { flexDirection: "row" },
  // Tabletop with the composer typing: the second pane keeps at least its
  // composer, and the page above gives up height to make room.
  underKeyboard: { backgroundColor: color.background, flexGrow: 1, flexShrink: 0 },
});
