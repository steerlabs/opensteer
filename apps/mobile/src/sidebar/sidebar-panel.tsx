import { WorkspaceRows } from "../voice/workspace-items.js";
import { useWorkspaceSidebar } from "../voice/workspace-sidebar.js";
import { earlierCallsLabel } from "@opensteer/client/voice";
import { useVoiceAction } from "../voice/use-voice-action.js";
import { useListScrolling } from "../lib/use-list-scrolling.js";
import { retryConnection, useConnectionLine, useShowsLive } from "../ui/connection-live.js";
import type { MobileClientState } from "../client/mobile-client.js";
import { feedbackActions, presentClientIssue } from "@opensteer/client/feedback";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import { arrival, lift, stretch } from "./sidebar-motion.js";
import { StayInView, StayingContext, useStayInView } from "./stay-in-view.js";
import { move } from "../ui/motion.js";
import { sidebarLines, usePhoneInterface, useSurfaceTree } from "../layout/phone-interface.js";
import { useDoneRead, useUnsentReplies } from "../threads/task-list-reads.js";
import { TreeActionsHost, type PhoneTreeScope } from "./phone-actions.js";
import {
  excludedTasks,
  PhoneTreeView,
  SidebarBlocksContext,
  standardSidebar,
  type SidebarBlocks,
} from "./phone-tree.js";
import { useTaskOrigins } from "../threads/use-task-origins.js";
import { deploymentStatusDetail } from "../client/deployment-rows.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import {
  doneTaskList,
  listedRowThreadId,
  managerOfferWords,
  managerWords,
  offersManager,
  taskMark,
  quietlyMoved,
  quietSeenScope,
  taskList,
  tasksArrangeable,
  doneTime,
  taskTime,
  type DoneTaskList,
  type HostClient,
  type HostSnapshot,
  type TaskList,
  type TaskRow,
} from "@opensteer/client/host";
import {
  useAgentSignIns,
  useConnectedAgentsNow,
  useHostSelector,
  useManagerOffer,
} from "@opensteer/client/react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  I18nManager,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type StyleProp,
  type TextInstance,
  type ViewInstance,
  type ViewStyle,
  useWindowDimensions,
  View,
} from "react-native";
import { ActingDot } from "../browser/acting-dot.js";
import { PersonAvatar } from "../account/person-avatar.js";
import {
  footerStatus,
  sameFooterStatus,
  sameShellPerson,
  shellPerson,
  type FooterStatus,
  type ShellPerson,
} from "../account/shell-person.js";
import { AgentOrb } from "../ui/agent-orb.js";
import { EdgeFade } from "../ui/edge-fade.js";
import { GlassSurface } from "../ui/glass.js";
import { sidebarBottom, sidebarTop, verticalBarHead } from "../layout.js";
import { deriveComposerBottomInset, useDuoBottomBarInset } from "../ui/native-layout.js";
import {
  color,
  controlFontScaleLimit,
  heroFontScaleLimit,
  material,
  radius,
  space,
  touchTarget,
} from "../theme.js";
import { useHostUserId, useMobileClient, useMobileSelector } from "../ui/mobile-client-context.js";
import { placeHeight, placeStyles } from "../ui/place-row.js";
import {
  ContactLine,
  plainTaskTextInset,
  setTaskDone,
  TaskRowView,
  type TaskBranch,
  type TaskMenuItem,
  type TaskShelf,
} from "../threads/task-row.js";
import { tabsGlanceLabel, useTabsGlance } from "../tabs/use-tabs-at-work.js";
import {
  taskSections,
  ListOptions,
  TaskGroupHeader,
  useTaskGroups,
  type TaskEntry,
} from "../threads/task-groups.js";
import { sameMobileTaskList, taskGroupItem, useTaskPlaceMenus } from "../threads/task-place.js";
import { useContentInsets, usePaneClearance, useTopBand } from "../ui/pane.js";
import { physicalPadding, physicalSide } from "../ui/physical-edges.js";
import { useRetainedScroll, type ScrollMemory } from "../ui/retained-scroll.js";
import { AppText, StatusDot } from "../ui/primitives.js";
import { Symbol, type SymbolName } from "../ui/symbol.js";

const noChats: readonly TaskRow[] = [];

const clientKeys = new WeakMap<HostClient, number>();
let clients = 0;
function clientKey(hostClient: HostClient): number {
  let key = clientKeys.get(hostClient);
  if (key === undefined) clientKeys.set(hostClient, (key = ++clients));
  return key;
}

/**
 * The places the sidebar marks as the one in front, besides its tasks: Tabs, and the Home's own
 * page at its foot. Home itself is a new task, which New task opens and nothing marks. Agents is
 * a sheet over whichever place it was opened from.
 */
export type SidebarDestination = "Deployment" | "Tabs";

export interface SidebarActions {
  /** Closes the drawer and hands focus back to whatever opened it. */
  readonly close: () => void;
  /** The Home's own page: its devices, Apps, Automations and settings. */
  readonly onDeployment: () => void;
  /** Home: a new task's composer. */
  readonly onHome: () => void;
  readonly onNewTaskInGroup: (groupId: string) => void;
  /** The agents connected to this Home, each with what it last did. */
  readonly onAgents: (deploymentId: string) => void;
  /** The Done page: every task in Done, newest Done first. */
  readonly onOpenDone: () => void;
  /** Tasks set to run on their own. */
  readonly onOpenScheduled: () => void;
  /** The sheet naming the tasks just moved to Done for the reader. */
  readonly onOpenQuietlyMoved: (deploymentId: string) => void;
  /** The sheet putting every open task in the person's own order. */
  readonly onArrangeTasks: (deploymentId: string) => void;
  /** A task, at the request named when one is. */
  readonly onOpenTask: (deploymentId: string, threadId: string, requestId?: string) => void;
  /** A page at a path, as a control of the Home's phone interface opens it. */
  readonly onOpenLayoutPage: (
    deploymentId: string,
    pluginId: string,
    path: string,
    title: string,
  ) => void;
  readonly onSearch: () => void;
  /** Home's composer, setting up a personal manager. */
  readonly onSetUpManager: (deploymentId: string) => void;
  /** Settings: the Home's own, or the phone's while it cannot name a Home yet. */
  readonly onSettings: () => void;
  /** Every tab this person may see. */
  readonly onTabs: () => void;
}

/** What the drawer shows of one Deployment's work: the shared task list and its Done. */
interface SidebarModel {
  /** Done, newest Done first, once read from a Host that keeps one. */
  readonly done: DoneTaskList | null;
  readonly list: TaskList;
  /** The Host has sent its first page of tasks. */
  readonly loaded: boolean;
  /** The Home keeps the person's own order, so a row can be pinned and arranged. */
  readonly arranges: boolean;
  readonly groupsAvailable: boolean;
  /** The Home takes a whole group into Pinned. */
  readonly groupsPinnable: boolean;
  /** There is a manager to offer, where this phone suggests one: see `offersManager`. */
  readonly offersManager: boolean;
  readonly quietScope: string | null;
  readonly selectedRowId: string | null;
}

/**
 * The shelves the drawer last drew, kept by the shell: the drawer and the
 * docked column are separate panels, and a task
 * opened from one must keep its place in whichever shows next.
 */
export interface ShelfMemory {
  list: Pick<TaskList, "open"> | null;
}

/**
 * The selected Deployment's work as the drawer needs it, or null while no
 * Host of that Deployment is attached. It is rebuilt only when what the list
 * reads changes, so a streamed token leaves the drawer alone.
 */
function useSidebarModel(
  hostClient: HostClient | null,
  openThreadId: string | null,
  shelves: ShelfMemory,
): SidebarModel | null {
  const cached = useRef<{
    readonly model: SidebarModel;
    readonly snapshot: HostSnapshot;
    readonly openThreadId: string | null;
  } | null>(null);
  const subscribe = useCallback(
    (listener: () => void) => hostClient?.subscribe(listener) ?? (() => undefined),
    [hostClient],
  );
  const read = useCallback((): SidebarModel | null => {
    if (hostClient === null) {
      cached.current = null;
      return null;
    }
    const snapshot = hostClient.getSnapshot();
    const current = cached.current;
    if (
      current !== null &&
      current.openThreadId === openThreadId &&
      sameMobileTaskList(current.snapshot, snapshot) &&
      current.snapshot.user === snapshot.user &&
      current.snapshot.chatTasksAvailable === snapshot.chatTasksAvailable &&
      tasksArrangeable(current.snapshot) === tasksArrangeable(snapshot)
    ) {
      return current.model;
    }
    const selectedRowId = openThreadId === null ? null : listedRowThreadId(snapshot, openThreadId);
    const list = taskList(snapshot, {
      openThreadId: selectedRowId,
      previous: shelves.list,
    });
    const model = {
      arranges: tasksArrangeable(snapshot),
      groupsAvailable: snapshot.taskGroupsAvailable === true,
      groupsPinnable: snapshot.taskGroupPinsAvailable === true,
      done: doneTaskList(snapshot),
      list,
      loaded: snapshot.tasks !== null,
      offersManager: offersManager(snapshot, list),
      quietScope: quietSeenScope(snapshot),
      selectedRowId,
    };
    cached.current = { model, snapshot, openThreadId };
    shelves.list = model.list;
    return model;
  }, [hostClient, openThreadId, shelves]);
  return useSyncExternalStore(subscribe, read, read);
}

const selectSelection = (state: MobileClientState) => state.selection;

/** Explain the empty task area without taking over the route or its connection pill. */
function TaskConnection({ deploymentId }: { deploymentId: string }): ReactNode {
  const client = useMobileClient();
  const selection = useMobileSelector(selectSelection);
  const current = selection.deploymentId === deploymentId;
  const row = current ? selection.row : null;
  const connection = (current ? selection.session?.connection : null) ?? null;
  const line = useConnectionLine(connection, row?.name);
  // A row that owes a sign-in or a repair says so itself; otherwise the connection speaks.
  const owed = row && (row.signIn || row.verification || !connection);
  const title = (owed ? deploymentStatusDetail(row) : null) || line;
  const retry = () => {
    if (connection && !row?.verification && !row?.signIn) retryConnection(connection);
    else if (current) void client.retrySelection().catch(() => undefined);
    else void client.select(deploymentId).catch(() => undefined);
  };
  return (
    <View style={styles.connection}>
      <AppText role="secondary" tone="muted">
        {title}
      </AppText>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={feedbackActions.tryAgain}
        onPress={retry}
        style={styles.retry}
      >
        <AppText role="secondaryMedium">{feedbackActions.tryAgain}</AppText>
      </Pressable>
    </View>
  );
}

const sameFooterMobile = (
  left: {
    readonly account: MobileClientState["account"]["account"];
    readonly status: FooterStatus | null;
  },
  right: {
    readonly account: MobileClientState["account"]["account"];
    readonly status: FooterStatus | null;
  },
): boolean => left.account === right.account && sameFooterStatus(left.status, right.status);

/** The person and any problem status for the drawer footer, held across unrelated updates. */
function useFooterIdentity(
  deploymentId: string | null,
  hostClient: HostClient | null,
): { readonly person: ShellPerson | null; readonly status: FooterStatus | null } {
  const selectMobile = useCallback(
    ({ account, rows }: MobileClientState) => {
      const row = rows.find((candidate) => candidate.deploymentId === deploymentId) ?? null;
      return {
        account: account.account,
        status: footerStatus({ account: account.account, row }),
      };
    },
    [deploymentId],
  );
  const mobile = useMobileSelector(selectMobile, sameFooterMobile);
  const subscribe = useCallback(
    (listener: () => void) => hostClient?.subscribe(listener) ?? (() => undefined),
    [hostClient],
  );
  const cached = useRef<{
    readonly account: typeof mobile.account;
    readonly ownerProfile: HostSnapshot["ownerProfile"] | null;
    readonly person: ShellPerson | null;
    readonly user: HostSnapshot["user"] | null;
  } | null>(null);
  const readPerson = useCallback((): ShellPerson | null => {
    const snapshot = hostClient?.getSnapshot() ?? null;
    const user = snapshot?.user ?? null;
    const ownerProfile = snapshot?.ownerProfile ?? null;
    const current = cached.current;
    if (
      current !== null &&
      current.account === mobile.account &&
      current.user === user &&
      current.ownerProfile === ownerProfile
    ) {
      return current.person;
    }
    const next = shellPerson({ user, ownerProfile, account: mobile.account });
    const stable =
      current !== null && sameShellPerson(current.person, next) ? current.person : next;
    cached.current = { account: mobile.account, ownerProfile, person: stable, user };
    return stable;
  }, [hostClient, mobile.account]);
  const person = useSyncExternalStore(subscribe, readPerson, readPerson);
  return { person, status: mobile.status };
}

/**
 * Below this width the places to go step down a size, so a narrow phone or a docked column keeps
 * them whole.
 */
const compactWidth = 340;

/** The glass capsule at the foot. */
const capsuleHeight = 48;

/** How many chats stay in view, where a third of the window has room for them. */
const stayingChats = 3;

/** How far the floating controls stand from the side they float at. */
const controlGutter = space[16];

/** How far the list stands from the side, before a row's own inset. */
const listGutter = space[8];

/** The list fades out under the drawer's head and foot into the glass rather than into a panel. */
const drawerFadeTint = "rgba(8, 8, 8, 0.9)";

/**
 * The sidebar, where the person's tasks are: the places to go (New task, Tabs
 * and the connected agents, one kind of row), the open tasks under "Tasks", and round
 * controls that float over them — Close at the top trailing corner level with
 * New task, and a glass capsule of Voice, Search and the person at the foot. Home is
 * a new task's composer, so New task is the way back to it. As the drawer it
 * has no ground of its own: it stands on the glass the drawer lays over the
 * screen, its parts arriving on it as the drawer comes (`Arrive`, `Lift`), and
 * a tap on any of that ground closes it. Beside iPhone Duo's vertical bar the
 * floating controls stand in that bar's column instead. Docked as a column it
 * is part of the screen, on the page's ground, with nothing to close.
 *
 * Tasks is every open task — working, asking,
 * then ready — until the Host moves it to Done, then Done's line and
 * Scheduled's.
 *
 * Only an attached Host of the Deployment underneath is read. While the
 * selection is moving to another one, or that Host has refused this phone,
 * the tasks are simply absent rather than showing the previous Host's tasks.
 */
export const SidebarPanel = memo(function SidebarPanel(props: {
  readonly actions: SidebarActions;
  readonly deploymentId: string | null;
  readonly destination: SidebarDestination | null;
  /**
   * Beside the screens rather than over them: it is part of the screen, so it
   * neither isolates itself for a screen reader nor takes its focus.
   */
  readonly docked: boolean;
  /** The drawer's way in, 0 closed to 1 open, on the UI thread; absent where it is docked. */
  readonly progress?: SharedValue<number>;
  /** Beside iPhone Duo's vertical bar: the controls stand in that bar's column. */
  readonly rail?: boolean;
  /** Where the reader left the list, kept by the shell across the drawer and the column. */
  readonly scroll: ScrollMemory;
  readonly shelves: ShelfMemory;
  /** The task in front, marked as the one open. */
  readonly selectedThreadId: string | null;
  /** The conversation the reader is looking at, which may be drilled in under the selected task. */
  readonly viewedThreadId: string | null;
  /**
   * The same, as it is right now: the drawer marks a new place a moment late (`DrawerPanel`), and
   * an answer that arrives in between must not take the reader from where they have gone.
   */
  readonly viewed: RefObject<string | null>;
  readonly visible: boolean;
  readonly width: number;
}): ReactNode {
  const insets = useContentInsets();
  // What the surface reserves over this panel. The band below is derived with it, so the head
  // stands in the band beside the status items or under the obstruction, never half of each.
  const clearance = usePaneClearance();
  const band = useTopBand();
  const { actions, deploymentId, destination, docked, selectedThreadId, visible } = props;
  const selectHost = useCallback(
    ({ rows, selection }: MobileClientState) =>
      deploymentId !== null &&
      selection.deploymentId === deploymentId &&
      rows.find((row) => row.deploymentId === deploymentId)?.signIn === null
        ? selection.hostClient
        : null,
    [deploymentId],
  );
  const hostClient = useMobileSelector(selectHost);
  const live = useShowsLive(hostClient?.connection ?? null);
  const model = useSidebarModel(hostClient, selectedThreadId, props.shelves);
  const managerOffer = useManagerOffer(
    hostClient,
    model?.offersManager === true,
    model?.list.chats ?? null,
  );
  const rail = props.rail === true && !docked;
  const rtl = I18nManager.isRTL;
  const duoBarInset = useDuoBottomBarInset();
  // The drawer spans the window, so both of its sides keep their insets. Beside the vertical bar
  // that bar's whole column is the controls', and the list ends where it begins.
  const barOnRight = insets.right >= insets.left;
  const barColumn = Math.max(insets.left, insets.right);
  const sideLeft = insets.left;
  const sideRight = insets.right;
  const listLeft = sideLeft + (rail && !barOnRight ? 0 : listGutter);
  const listRight = sideRight + (rail && barOnRight ? 0 : listGutter);
  const rowWidth = Math.max(0, props.width - listLeft - listRight);
  const compact = props.width < compactWidth;
  // Close stands level with the head's row, New task.
  const headHeight = compact ? placeHeight.compact : placeHeight.regular;
  const { height: windowHeight } = useWindowDimensions();
  const stayRoom = Math.max(1, Math.min(stayingChats, Math.floor(windowHeight / 3 / headHeight)));
  const still = useSharedValue(1);
  const progress = props.progress ?? still;
  // Stagger the first four open-task rows (orders 4..7); rows from index 4 share one arrival
  // worklet at `deepest`, keeping every row a direct sibling at the same tree depth across
  // reorders.
  const rowArrive0 = useArriveStyle(progress, 4);
  const rowArrive1 = useArriveStyle(progress, 5);
  const rowArrive2 = useArriveStyle(progress, 6);
  const rowArrive3 = useArriveStyle(progress, 7);
  const deepestArrive = useArriveStyle(progress, arrival.deepest);
  const rowArrives = useMemo(
    () => [rowArrive0, rowArrive1, rowArrive2, rowArrive3, deepestArrive],
    [deepestArrive, rowArrive0, rowArrive1, rowArrive2, rowArrive3],
  );
  const warmTask = useCallback(
    (threadId: string) => hostClient?.warmThreadCheckpoint?.(threadId),
    [hostClient],
  );
  const footer = useFooterIdentity(deploymentId, hostClient);
  const voice = useVoiceAction();
  const footerName = footer.person?.name ?? "Opensteer";
  const userId = useHostUserId(hostClient);
  const replies = useUnsentReplies(deploymentId, userId);
  const client = useMobileClient();
  const seen = useSyncExternalStore(
    client.quietSeen.subscribe,
    client.quietSeen.getSnapshot,
    client.quietSeen.getSnapshot,
  );
  useDoneRead(hostClient);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [earlierFailed, setEarlierFailed] = useState(false);
  const heading = useRef<TextInstance>(null);
  const retained = useRetainedScroll(props.scroll);
  const scrolling = useListScrolling();
  // The list fades under the drawer's head only once something has gone up there.
  const [scrolled, setScrolled] = useState(false);
  const {
    onContentSizeChange: restore,
    onScrollEndDrag: rememberDrag,
    onMomentumScrollEnd: rememberFling,
  } = retained;
  // Where the list is scrolled to, for bringing a new group into view.
  const offset = useRef(0);
  const top = sidebarTop(band, clearance.top);
  const ground = useRef<ViewInstance>(null);
  const staying = useStayInView(ground, offset, top);
  const { away, settle } = staying;
  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      scrolling.onScroll();
      offset.current = event.nativeEvent.contentOffset.y;
      setScrolled(event.nativeEvent.contentOffset.y > 2);
      settle();
    },
    [scrolling, settle],
  );
  const onContentSizeChange = useCallback(
    (width: number, height: number) => {
      restore(width, height);
      settle();
    },
    [restore, settle],
  );
  const onScrollEndDrag = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      scrolling.onScrollEndDrag();
      rememberDrag(event);
    },
    [rememberDrag, scrolling],
  );
  const onMomentumScrollEnd = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      scrolling.onScroll();
      rememberFling(event);
    },
    [rememberFling, scrolling],
  );
  // A screen reader lands on the drawer's own heading as it opens; the drawer
  // isolates it from what it covers while it is there. Docked, it appears with
  // the window and takes nobody's focus.
  useEffect(() => {
    if (visible && !docked && heading.current !== null) {
      AccessibilityInfo.sendAccessibilityEvent(heading.current, "focus");
    }
  }, [docked, visible]);

  const openTask = useCallback(
    (threadId: string, requestId?: string) => {
      if (deploymentId !== null) actions.onOpenTask(deploymentId, threadId, requestId);
    },
    [actions, deploymentId],
  );
  // The Home's phone interface draws the body from its plugin's tree; the standard one, its own.
  const phone = usePhoneInterface(hostClient);
  const layout = phone.data?.kind === "layout" ? phone.data : null;
  const sidebar = useSurfaceTree(hostClient, layout?.layout.sidebar ?? null, visible);
  const [pulling, setPulling] = useState(false);
  const refreshSidebar = sidebar?.refresh;
  const pull = useCallback(() => {
    if (refreshSidebar === undefined) return;
    setPulling(true);
    void refreshSidebar().finally(() => setPulling(false));
  }, [refreshSidebar]);
  const treePlugin = layout?.layout.sidebar.plugin ?? null;
  const screens = layout?.screens ?? null;
  const scope = useMemo(
    (): PhoneTreeScope | null =>
      hostClient === null || treePlugin === null || refreshSidebar === undefined
        ? null
        : {
            hostClient,
            pluginId: treePlugin,
            screens,
            openTask,
            openPage: (pageId, path, title) => {
              if (deploymentId !== null)
                actions.onOpenLayoutPage(deploymentId, pageId, path, title);
            },
            refresh: () => void refreshSidebar(),
          },
    [actions, deploymentId, hostClient, openTask, refreshSidebar, screens, treePlugin],
  );
  const answer = sidebar?.answer ?? null;
  const tree = answer !== null && "tree" in answer ? answer.tree : null;
  // Without a tree the standard sidebar shows, with one quiet line saying why.
  const treeLine =
    sidebar === null || tree !== null
      ? null
      : answer !== null && "unavailable" in answer
        ? answer.unavailable
        : sidebar.failed
          ? sidebarLines.failed
          : null;
  const selectedRowId = model?.selectedRowId ?? selectedThreadId;
  const { viewed } = props;
  // Done on the task in view moves on to the next one, if it is still in view.
  const moveTask = useCallback(
    (task: TaskRow, done: boolean) => {
      if (hostClient === null) return;
      const { threadId } = task;
      const inView = () =>
        viewed.current !== null &&
        listedRowThreadId(hostClient.getSnapshot(), viewed.current) === threadId;
      if (!inView()) return setTaskDone(hostClient, threadId, done);
      setTaskDone(hostClient, threadId, done, (next) => {
        if (!inView()) return;
        if (next === null) actions.onHome();
        else openTask(next);
      });
    },
    [actions, hostClient, openTask, viewed],
  );
  const loadEarlier = useCallback(() => {
    if (hostClient === null || loadingEarlier) return;
    setLoadingEarlier(true);
    setEarlierFailed(false);
    void hostClient
      .loadEarlierTasks()
      .catch(() => setEarlierFailed(true))
      .finally(() => setLoadingEarlier(false));
  }, [hostClient, loadingEarlier]);
  // The Thread in front has its draft in front of the reader already.
  const active = visible || docked;
  const list = model?.list ?? null;
  const shown = useMemo(() => (list === null ? [] : [...list.chats, ...list.open]), [list]);
  const arrange = useCallback(() => {
    if (deploymentId !== null) actions.onArrangeTasks(deploymentId);
  }, [actions, deploymentId]);
  // A group just made stands atop the list, or where the task it was made from stood: brought
  // into view if it is out of it, the list scrolling no further than it takes.
  const groupViews = useRef(new Map<string, ViewInstance>()).current;
  const edges = useRef({ top: 0, bottom: 0 });
  const showGroup = useCallback(
    (groupId: string) => {
      const scroll = retained.ref.current;
      const view = groupViews.get(groupId);
      if (!scroll || !view) return;
      const port = scroll.getBoundingClientRect();
      const box = view.getBoundingClientRect();
      const upper = port.top + edges.current.top;
      const lower = port.bottom - edges.current.bottom;
      const by =
        box.top < upper
          ? box.top - upper
          : Math.max(0, Math.min(box.bottom - lower, box.top - upper));
      if (by !== 0) scroll.scrollTo({ animated: true, y: offset.current + by });
    },
    [groupViews, retained.ref],
  );
  const groupsAvailable = model?.groupsAvailable === true;
  const groupsPinnable = model?.groupsPinnable === true;
  const arranges = model?.arranges === true;
  const {
    collapsed,
    toggle,
    select,
    move: moveGroup,
    create: createGroup,
    sheet,
  } = useTaskGroups(hostClient, list, groupsAvailable, actions.onNewTaskInGroup, showGroup);
  const menuFor = useTaskPlaceMenus(hostClient, arranges, arrange, moveGroup, list);
  const origins = useTaskOrigins(
    hostClient,
    shown.some((row) => row.originConnectionId !== undefined),
  );
  const doneCount = model?.done?.total ?? list?.done.length ?? 0;
  const movedCount =
    model === null || seen === null || model.quietScope === null
      ? 0
      : quietlyMoved(model.done, seen[model.quietScope] ?? null, Date.now()).length;
  // Beside the vertical bar the capsule stands where the tab dock stood, level with its foot.
  const bottom = rail
    ? Math.max(deriveComposerBottomInset(insets.bottom, duoBarInset), clearance.bottom)
    : sidebarBottom(insets.bottom, clearance.bottom, Platform.OS === "ios");
  const footRoom = rail ? space[16] : capsuleHeight + space[24];
  const listTop = top + (away ?? 0);
  edges.current = { top: listTop, bottom: bottom + footRoom };
  // The chats at the list's head, once it has scrolled past them: those a tree of its own leaves here.
  const standing = useMemo(() => {
    if (away === null || list === null) return noChats;
    const elsewhere = new Set(tree === null ? [] : excludedTasks(tree));
    return list.chats.filter((row) => !elsewhere.has(row.threadId)).slice(0, stayRoom);
  }, [away, list, stayRoom, tree]);
  const standingIds = useMemo(() => standing.map((row) => row.threadId), [standing]);
  const taskRows = useWorkspaceSidebar({
    hostClient: visible ? hostClient : null,
    docked,
    tree,
    scope,
    openTask,
    scroll: retained.ref,
    standing: standingIds,
    top: listTop,
    bottom: bottom + footRoom,
  });
  // In iPhone Duo's top band the head stands beside the status cluster, so it takes the band's
  // sides exactly when it takes the band's row (`sidebarTop`), drawer, column or beside the
  // vertical bar alike. The footer keeps ordinary edge insets.
  const headLeft = band.inBand ? Math.max(sideLeft, band.left) : sideLeft;
  const headRight = band.inBand ? Math.max(sideRight, band.right) : sideRight;
  const closeEnd = (rtl ? headLeft : headRight) + controlGutter;
  const footEnd = (rtl ? sideLeft : sideRight) + controlGutter;
  // The head keeps the column's leading edge unless the band reaches the row's content: UIKit's
  // clearance for the display's rounded corner (~18pt) falls inside the row's own inset, while a
  // status cluster on that side does not, and then the row steps clear of it.
  const headStart = rtl ? headRight : headLeft;
  const headStartExtra =
    headStart > (rtl ? listRight : listLeft) + plainTaskTextInset
      ? headStart - (rtl ? sideRight : sideLeft)
      : 0;
  const headEndExtra = Math.max(0, (rtl ? headLeft : headRight) - (rtl ? sideLeft : sideRight));
  const closeClearance = headEndExtra + controlGutter - listGutter + touchTarget + space[8];
  // Clear of Close and any top-band status cluster standing level with the head's row.
  const headRoom = {
    paddingEnd: docked || rail ? 0 : closeClearance,
    paddingStart: headStartExtra,
  };
  const headWidth = Math.max(0, rowWidth - headRoom.paddingEnd - headRoom.paddingStart);
  const fadeTint = docked ? color.background : drawerFadeTint;

  const close = docked ? null : (
    <GlassSurface interactive shape="capsule" style={styles.disc}>
      <RoundButton icon="xmark" label="Close" onPress={actions.close} />
    </GlassSurface>
  );
  const person =
    deploymentId === null ? null : (
      <PersonButton
        active={active}
        current={destination === "Deployment"}
        name={footerName}
        onPress={actions.onDeployment}
        person={footer.person}
        status={footer.status}
      />
    );
  const search =
    deploymentId === null ? null : (
      <RoundButton icon="magnifyingglass" label="Search tasks" onPress={actions.onSearch} />
    );
  // A call starts from here on every screen, and from Home's empty message box.
  const talk =
    deploymentId === null || voice === null ? null : (
      <RoundButton icon={voice.icon} label={voice.label} onPress={voice.onPress} />
    );
  const capsule = (
    <GlassSurface interactive shape="capsule" style={rail ? styles.capsuleRail : styles.capsule}>
      {deploymentId === null ? (
        <RoundButton
          hint="Opens Settings"
          icon="gearshape"
          label="Settings"
          onPress={actions.onSettings}
        />
      ) : rail ? (
        <>
          {person}
          {search}
          {talk}
        </>
      ) : (
        <>
          {talk}
          {search}
          {person}
        </>
      )}
    </GlassSurface>
  );

  // The body's blocks, the same in the standard order and in a tree. Tasks, Done and a single
  // task wait for the Host's first page of tasks.
  const loaded = useMemo(
    () =>
      model !== null && list !== null && deploymentId !== null && model.loaded
        ? { deploymentId, list }
        : null,
    [deploymentId, list, model],
  );
  const rowLive = live && active;
  const taskRow = useCallback(
    (
      task: TaskRow,
      shelf: TaskShelf,
      /** Undefined where the row measures its own. */
      width: number | undefined,
      menu?: readonly TaskMenuItem[],
      branch?: TaskBranch,
    ): ReactNode => {
      // Times are read as the list draws, so a row that has not changed still ages.
      const now = Date.now();
      return (
        <TaskRowView
          ask={task.tone === "asking" ? task.line : null}
          compact={compact}
          drafted={task.threadId !== selectedRowId && replies.has(task.threadId)}
          hostClient={hostClient}
          live={rowLive}
          menu={menu}
          onOpen={openTask}
          onPressIn={warmTask}
          origin={origins.get(task.originConnectionId ?? "")}
          onSetDone={moveTask}
          plain
          row={task}
          branch={branch}
          rowWidth={width}
          selected={task.threadId === selectedRowId}
          shelf={shelf}
          time={shelf === "done" ? doneTime(task, now) : taskTime(task, now)}
        />
      );
    },
    [compact, hostClient, moveTask, openTask, origins, replies, rowLive, selectedRowId, warmTask],
  );
  const waitingModel = model !== null && !model.loaded;
  const doneRows = model?.done?.rows;
  const blocks = useMemo<SidebarBlocks>(
    () => ({
      // The places to go besides a new task, which New task above opens.
      tabs:
        deploymentId === null ? null : (
          <View style={styles.places}>
            <Arrive order={1} progress={progress}>
              {hostClient === null ? (
                <DestinationRow
                  accessibilityHint="Opens Tabs"
                  compact={compact}
                  current={destination === "Tabs"}
                  icon="square.on.square"
                  label="Tabs"
                  onPress={actions.onTabs}
                />
              ) : (
                <TabsRow
                  compact={compact}
                  current={destination === "Tabs"}
                  hostClient={hostClient}
                  onPress={actions.onTabs}
                />
              )}
            </Arrive>
            <Arrive order={2} progress={progress}>
              {hostClient === null ? (
                <DestinationRow
                  accessibilityHint={agentsHint}
                  compact={compact}
                  current={false}
                  icon={agentsSymbol}
                  label={agentsName}
                  onPress={() => actions.onAgents(deploymentId)}
                />
              ) : (
                <AgentsRow
                  compact={compact}
                  hostClient={hostClient}
                  onPress={() => actions.onAgents(deploymentId)}
                />
              )}
            </Arrive>
          </View>
        ),
      tasks: (exclude, nested) => {
        if (hostClient === null)
          return deploymentId === null ? null : <TaskConnection deploymentId={deploymentId} />;
        const omitted = exclude?.length ? new Set(exclude) : null;
        const { pinned, rest } = loaded
          ? taskSections(
              loaded.list,
              groupsAvailable,
              collapsed,
              selectedRowId ?? props.viewedThreadId,
              omitted ? (row) => !omitted.has(row.threadId) : undefined,
            )
          : { pinned: [], rest: [] };
        const width = nested ? undefined : rowWidth;
        const heading = (title: string) => (
          <Arrive order={3} progress={progress}>
            <View style={styles.headRow}>
              <View accessibilityRole="header" style={styles.partHead}>
                <AppText
                  maxFontSizeMultiplier={controlFontScaleLimit}
                  role="secondaryMedium"
                  tone="muted"
                >
                  {title}
                </AppText>
              </View>
              {title === "Tasks" && createGroup ? (
                <View style={styles.headMenu}>
                  <ListOptions onArrange={arranges ? arrange : null} onNewGroup={createGroup} />
                </View>
              ) : null}
            </View>
          </Arrive>
        );
        // Keyed by its task, so a row keeps its place and state however the list moves around it.
        const listedRow = (task: TaskRow, at: number, branch?: TaskBranch) => (
          <Animated.View
            key={task.threadId}
            layout={move}
            style={rowArrives[Math.min(at, rowArrives.length - 1)]}
          >
            {taskRow(task, "open", width, menuFor(task), branch)}
          </Animated.View>
        );
        const chats = (loaded?.list.chats ?? [])
          .filter((row) => !omitted?.has(row.threadId))
          .map((row, index) => listedRow(row, index));
        // A group is drawn alike in Pinned and below it.
        const listed = (entry: TaskEntry, at: number) =>
          entry.kind === "task" ? (
            listedRow(entry.row, at)
          ) : (
            <Animated.View
              key={entry.key}
              layout={move}
              style={styles.taskGroup}
              ref={(view: ViewInstance | null) => {
                if (view) groupViews.set(entry.header.id, view);
                else groupViews.delete(entry.header.id);
              }}
            >
              <TaskGroupHeader
                {...entry.header}
                plain
                pinnable={groupsPinnable}
                rowWidth={width}
                onArrange={arranges ? arrange : undefined}
                live={rowLive}
                toggle={toggle}
                select={select}
              />
              {entry.rows.map((task, index) =>
                listedRow(task, rowArrives.length, {
                  active: entry.header.current,
                  last: index === entry.rows.length - 1,
                }),
              )}
            </Animated.View>
          );
        return (
          <View>
            {waitingModel ? (
              <Arrive order={3} progress={progress} style={styles.loading}>
                <PlaceholderRows />
              </Arrive>
            ) : null}
            {loaded === null ? null : (
              <>
                {/* A chat goes on for good, so it stands on its own above the work. */}
                <StayInView>{chats.slice(0, stayRoom)}</StayInView>
                {chats.slice(stayRoom)}
                {managerOffer ? (
                  <Arrive order={3} progress={progress}>
                    <ManagerOffer
                      compact={compact}
                      offer={managerOffer}
                      // What this phone still holds of it is there too, to see and take back.
                      onPress={() => actions.onSetUpManager(loaded.deploymentId)}
                    />
                  </Arrive>
                ) : null}
                {pinned.length === 0 ? null : (
                  <>
                    {heading("Pinned")}
                    {pinned.map((entry, index) => listed(entry, index))}
                  </>
                )}
                {heading("Tasks")}
                {rest.length === 0 && pinned.length === 0 ? (
                  <Arrive order={4} progress={progress}>
                    <AppText role="secondary" style={styles.empty} tone="muted">
                      {doneCount === 0 && !loaded.list.hasMore
                        ? "Ask your agent for something and it shows up here while it works."
                        : "You’re all caught up."}
                    </AppText>
                  </Arrive>
                ) : null}
                {rest.map((entry, index) => listed(entry, pinned.length + index))}
                {loaded.list.snoozed.length ? (
                  <>
                    {heading("Snoozed")}
                    {loaded.list.snoozed.map((row, index) => listedRow(row, index))}
                  </>
                ) : null}
                {!loaded.list.hasMore ? null : (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ busy: loadingEarlier }}
                    disabled={loadingEarlier}
                    onPress={loadEarlier}
                    style={({ pressed }) => [styles.more, pressed && styles.pressed]}
                  >
                    {loadingEarlier ? (
                      <ActivityIndicator color={color.muted} size="small" />
                    ) : (
                      <AppText
                        maxFontSizeMultiplier={controlFontScaleLimit}
                        role="secondary"
                        tone="muted"
                      >
                        Show more
                      </AppText>
                    )}
                  </Pressable>
                )}
                {earlierFailed ? (
                  <AppText role="secondary" style={styles.empty} tone="muted">
                    {presentClientIssue({ code: "read-failed", resource: "earlier tasks" }).title}
                  </AppText>
                ) : null}
              </>
            )}
          </View>
        );
      },
      // Where finished and scheduled work is, at the end of Tasks. Done shows once it holds
      // something; Scheduled is always offered, since scheduled work does not wait on Done.
      done:
        loaded === null ? null : (
          <Arrive order={arrival.deepest} progress={progress}>
            {doneCount === 0 && movedCount === 0 ? null : (
              <DoneLine
                count={doneCount}
                moved={movedCount}
                onOpen={actions.onOpenDone}
                onOpenMoved={() => actions.onOpenQuietlyMoved(loaded.deploymentId)}
              />
            )}
            <ScheduledLine onOpen={actions.onOpenScheduled} />
          </Arrive>
        ),
      task: (threadId, title, menu, nested) => {
        if (loaded === null) return null;
        const open = shown.find((task) => task.threadId === threadId);
        // Done as the Done page holds it, on a Home that keeps one; else as the list does.
        const done =
          open === undefined
            ? (doneRows ?? loaded.list.done).find((row) => row.threadId === threadId)
            : undefined;
        const task = open ?? done;
        if (task === undefined) return null;
        return (
          <Arrive order={4} progress={progress}>
            {taskRow(
              title === undefined ? task : { ...task, title },
              open === undefined ? "done" : "open",
              nested ? undefined : rowWidth,
              moveGroup && open && !task.done && !task.chat
                ? [...(menu ?? []), taskGroupItem(task, moveGroup)]
                : menu,
            )}
          </Arrive>
        );
      },
    }),
    [
      actions,
      compact,
      deploymentId,
      destination,
      doneCount,
      doneRows,
      earlierFailed,
      hostClient,
      loadEarlier,
      loaded,
      loadingEarlier,
      managerOffer,
      menuFor,
      collapsed,
      arrange,
      arranges,
      createGroup,
      groupsAvailable,
      groupsPinnable,
      toggle,
      select,
      selectedRowId,
      props.viewedThreadId,
      rowLive,
      rowWidth,
      stayRoom,
      moveGroup,
      movedCount,
      progress,
      rowArrives,
      shown,
      taskRow,
      waitingModel,
    ],
  );

  return (
    <View
      accessibilityElementsHidden={!visible}
      importantForAccessibility={visible ? "yes" : "no-hide-descendants"}
      onAccessibilityEscape={docked ? undefined : actions.close}
      pointerEvents={visible ? "auto" : "none"}
      style={[styles.panel, docked && styles.docked]}
    >
      <ScrollView
        contentContainerStyle={styles.content}
        onContentSizeChange={onContentSizeChange}
        onLayout={retained.onLayout}
        onMomentumScrollEnd={onMomentumScrollEnd}
        onScroll={onScroll}
        onScrollBeginDrag={scrolling.onScrollBeginDrag}
        onScrollEndDrag={onScrollEndDrag}
        onTouchCancel={scrolling.onTouchCancel}
        scrollEventThrottle={16}
        ref={retained.ref}
        refreshControl={
          sidebar === null ? undefined : (
            <RefreshControl
              colors={[color.ember]}
              onRefresh={pull}
              progressBackgroundColor={color.surfaceRaised}
              refreshing={pulling}
              tintColor={color.muted}
            />
          )
        }
        showsVerticalScrollIndicator={false}
        style={styles.scroll}
      >
        {/* The drawer's own ground: a tap anywhere a row or control is not closes it. Rows are
            deeper and take their own presses; a scroll takes the touch from it. The list's room
            around its rows — under the status bar, at either side and at the foot — is inside
            the ground, so every empty point of the drawer is ground too. */}
        <Pressable
          accessible={false}
          disabled={docked}
          onPress={actions.close}
          ref={ground}
          style={[
            styles.ground,
            physicalPadding(listLeft, listRight, rtl),
            {
              paddingBottom: bottom + footRoom,
              paddingTop: top,
            },
          ]}
          testID="sidebar-ground"
        >
          {/* The places below say what this is; a screen reader still lands on a heading. */}
          <Text accessibilityRole="header" ref={heading} style={styles.heading}>
            Opensteer
          </Text>
          {deploymentId === null ? null : (
            <Arrive order={0} progress={progress} style={headRoom}>
              <DestinationRow
                accessibilityHint="Opens a new task"
                compact={compact}
                current={false}
                icon="square.and.pencil"
                label="New task"
                onPress={actions.onHome}
              />
            </Arrive>
          )}
          <SidebarBlocksContext value={blocks}>
            <StayingContext value={staying}>
              <WorkspaceRows value={taskRows}>
                {tree === null || scope === null ? (
                  <PhoneTreeView nodes={standardSidebar} />
                ) : (
                  // Another Home or plugin draws a tree of its own, from nothing of this one's.
                  <TreeActionsHost
                    key={`${clientKey(scope.hostClient)}:${scope.pluginId}`}
                    scope={scope}
                  >
                    <PhoneTreeView nodes={tree} />
                  </TreeActionsHost>
                )}
              </WorkspaceRows>
            </StayingContext>
          </SidebarBlocksContext>
          {hostClient ? (
            <VoiceRows
              hostClient={hostClient}
              compact={compact}
              onOpen={openTask}
              selected={selectedThreadId}
            />
          ) : null}
          {treeLine === null ? null : (
            <AppText role="caption" style={styles.line} tone="muted">
              {treeLine}
            </AppText>
          )}
        </Pressable>
      </ScrollView>
      {sheet}
      {loaded !== null && standing.length > 0 ? (
        <Arrive order={0} progress={progress} style={styles.standing}>
          {/* Opaque, since the tasks go under it. A tap beside a row closes, as on the list's ground. */}
          <Pressable
            accessible={false}
            disabled={docked}
            onPress={actions.close}
            style={[
              physicalPadding(listLeft, listRight, rtl),
              { backgroundColor: color.background, paddingTop: top },
            ]}
          >
            {standing.map((row, index) => (
              <View key={row.threadId} style={index === 0 && headRoom}>
                {taskRow(row, "open", index === 0 ? headWidth : rowWidth)}
              </View>
            ))}
          </Pressable>
          <View pointerEvents="none" style={styles.standingEdge}>
            <EdgeFade edge="top" height={space[16]} />
          </View>
        </Arrive>
      ) : scrolled ? (
        <EdgeFade edge="top" height={top} tint={fadeTint} />
      ) : null}
      <EdgeFade edge="bottom" height={bottom + footRoom + space[8]} tint={fadeTint} />

      {rail ? (
        <>
          {/* Close at the head of the vertical bar's column, where the screen's own Menu stood. */}
          <Lift
            from="top"
            progress={progress}
            style={[
              styles.railHead,
              { top: Math.max(verticalBarHead, top), width: barColumn },
              physicalSide(barOnRight ? "right" : "left", 0, rtl),
            ]}
          >
            {close}
          </Lift>
          <Lift
            from="bottom"
            progress={progress}
            style={[
              styles.railFoot,
              { bottom, width: barColumn },
              physicalSide(barOnRight ? "right" : "left", 0, rtl),
            ]}
          >
            {capsule}
          </Lift>
        </>
      ) : (
        <>
          {close === null ? null : (
            <Lift
              from="top"
              progress={progress}
              style={[styles.close, { end: closeEnd, top: top + (headHeight - touchTarget) / 2 }]}
            >
              {close}
            </Lift>
          )}
          <Lift from="bottom" progress={progress} style={[styles.foot, { bottom, end: footEnd }]}>
            {capsule}
          </Lift>
        </>
      )}
    </View>
  );
});

function useArriveStyle(progress: SharedValue<number>, order: number) {
  const start = Math.min(order, arrival.deepest) * arrival.step;
  return useAnimatedStyle(() => ({
    opacity: stretch(progress.value, start, start + arrival.span),
  }));
}

/**
 * Part of the list as the drawer comes: it slides in with the list, held where the finger has it,
 * and fades in a beat after the part above it (`order`), all from the drawer's progress on the
 * UI thread (`arrival`). It never moves on its own, so nothing lags the finger. Docked, the
 * progress is at rest and nothing changes.
 */
function Arrive(props: {
  readonly children: ReactNode;
  readonly order: number;
  readonly progress: SharedValue<number>;
  readonly style?: StyleProp<ViewStyle>;
}): ReactNode {
  const arrive = useArriveStyle(props.progress, props.order);
  return <Animated.View style={[props.style, arrive]}>{props.children}</Animated.View>;
}

/**
 * A floating control as the drawer comes: it slides in with the list and, a moment after the list
 * starts, rises a few points toward the edge it floats at and grows into place (`lift`), so it
 * reads as set down on the glass as it arrives.
 */
function Lift(props: {
  readonly children: ReactNode;
  readonly from: "bottom" | "top";
  readonly progress: SharedValue<number>;
  readonly style?: StyleProp<ViewStyle>;
}): ReactNode {
  const { progress } = props;
  const toward = props.from === "top" ? -1 : 1;
  const arrive = useAnimatedStyle(() => {
    const shown = stretch(progress.value, lift.delay, lift.delay + lift.span);
    return {
      opacity: shown,
      transform: [
        { translateY: toward * lift.rise * (1 - shown) },
        { scale: lift.scale + (1 - lift.scale) * shown },
      ],
    };
  });
  return (
    <Animated.View pointerEvents="box-none" style={[props.style, arrive]}>
      {props.children}
    </Animated.View>
  );
}

/**
 * Who is signed in, as their face: it opens Account, where this Opensteer's Settings, devices and
 * sign-out are. A dot on the face only when something is wrong, said in words to a screen reader.
 */
function PersonButton(props: {
  readonly active: boolean;
  readonly current: boolean;
  readonly name: string;
  readonly onPress: () => void;
  readonly person: ShellPerson | null;
  readonly status: FooterStatus | null;
}): ReactNode {
  return (
    <Pressable
      accessibilityHint="Opens Account"
      accessibilityLabel={
        props.status === null ? props.name : `${props.name}, ${props.status.label}`
      }
      accessibilityRole="button"
      accessibilityState={{ selected: props.current }}
      onPress={props.onPress}
      style={({ pressed }) => [styles.round, pressed && styles.roundPressed]}
    >
      <View>
        {props.person === null ? (
          <AgentOrb size={28} />
        ) : (
          <PersonAvatar person={props.person} size={28} />
        )}
        {props.status === null ? null : (
          <View style={styles.personDot}>
            <StatusDot live={props.active && props.status.live === true} tone={props.status.tone} />
          </View>
        )}
      </View>
    </Pressable>
  );
}

/**
 * Done, as one quiet line at the end of Tasks: it opens the Done page. Tasks
 * the Host just moved there for the reader add a "+N" that names them.
 */
function DoneLine(props: {
  readonly count: number;
  readonly moved: number;
  readonly onOpen: () => void;
  readonly onOpenMoved: () => void;
}): ReactNode {
  const [pressed, setPressed] = useState(false);
  const press = {
    onPress: props.onOpen,
    onPressIn: () => setPressed(true),
    onPressOut: () => setPressed(false),
  };
  return (
    <View style={[styles.done, pressed && styles.pressed]}>
      <Pressable
        accessibilityLabel={`Done, ${props.count} ${props.count === 1 ? "task" : "tasks"}`}
        accessibilityRole="button"
        style={styles.doneOpen}
        {...press}
      >
        <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="body" tone="muted">
          Done
        </AppText>
      </Pressable>
      {props.moved === 0 ? null : (
        <Pressable
          accessibilityLabel={`${props.moved} ${
            props.moved === 1 ? "task" : "tasks"
          } moved to Done for you`}
          accessibilityRole="button"
          hitSlop={{ bottom: space[12], left: space[8], right: space[4], top: space[12] }}
          onPress={props.onOpenMoved}
          style={({ pressed: chipPressed }) => [styles.moved, chipPressed && styles.movedPressed]}
        >
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            role="caption"
            style={styles.movedText}
          >
            {`+${props.moved}`}
          </AppText>
        </Pressable>
      )}
      <Pressable
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={styles.doneCount}
        {...press}
      >
        <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="body" style={styles.count}>
          {String(props.count)}
        </AppText>
      </Pressable>
    </View>
  );
}

/**
 * Scheduled, as one quiet line under Done: it opens the tasks set to run on their own.
 */
function ScheduledLine(props: { readonly onOpen: () => void }): ReactNode {
  return (
    <Pressable
      accessibilityHint="Opens tasks set to run on their own"
      accessibilityLabel="Scheduled"
      accessibilityRole="button"
      onPress={props.onOpen}
      style={({ pressed }) => [styles.done, styles.scheduled, pressed && styles.pressed]}
    >
      <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="body" tone="muted">
        Scheduled
      </AppText>
    </Pressable>
  );
}

/**
 * Tabs: how many are open at the row's end, once there are any, and while any
 * agent acts in one the green dot beside the count. It opens Tabs, where each
 * is listed.
 */
const TabsRow = memo(function TabsRow(props: {
  readonly compact: boolean;
  readonly current: boolean;
  readonly hostClient: HostClient;
  readonly onPress: () => void;
}): ReactNode {
  const glance = useTabsGlance(props.hostClient);
  return (
    <DestinationRow
      accessibilityHint="Opens Tabs"
      accessibilityLabel={tabsGlanceLabel(glance)}
      compact={props.compact}
      current={props.current}
      icon="square.on.square"
      label="Tabs"
      onPress={props.onPress}
      trailing={
        !glance.open && glance.working === 0 ? null : (
          <>
            {glance.working === 0 ? null : <ActingDot grouped size={8} />}
            {!glance.open ? null : (
              <AppText
                maxFontSizeMultiplier={controlFontScaleLimit}
                role="secondary"
                style={styles.count}
              >
                {String(glance.open)}
              </AppText>
            )}
          </>
        )
      }
    />
  );
});

/** The calls so far. */
function VoiceRows(props: {
  readonly hostClient: HostClient;
  readonly compact: boolean;
  readonly onOpen: (threadId: string) => void;
  readonly selected: string | null;
}) {
  const threadId = useHostSelector(props.hostClient, (snapshot) => snapshot.voiceThreadId);
  const histories = useHostSelector(
    props.hostClient,
    (snapshot) => snapshot.personalSettings?.voiceHistories,
  );
  return (
    <>
      {threadId ? (
        <DestinationRow
          accessibilityHint="Opens your previous calls"
          compact={props.compact}
          current={props.selected === threadId}
          icon="clock"
          label="Voice history"
          onPress={() => props.onOpen(threadId)}
        />
      ) : null}
      {histories?.map(({ id, createdAt }) =>
        id === threadId ? null : (
          <DestinationRow
            key={id}
            accessibilityHint="Opens an earlier Voice conversation"
            compact={props.compact}
            current={props.selected === id}
            icon="clock"
            label={earlierCallsLabel(createdAt)}
            onPress={() => props.onOpen(id)}
          />
        ),
      )}
    </>
  );
}

const agentsSymbol: SymbolName = "agents";
const agentsName = "Connected agents";
const agentsHint = "Opens Connected agents";

/**
 * Connected agents, with a dot at the row's end only when there is something to say:
 * amber while one asks something or a sign-in waits for the reader, green
 * while one works.
 */
const AgentsRow = memo(function AgentsRow(props: {
  readonly compact: boolean;
  readonly hostClient: HostClient;
  readonly onPress: () => void;
}): ReactNode {
  const agents = useConnectedAgentsNow(props.hostClient);
  const signIns = useAgentSignIns(props.hostClient);
  const asking =
    (signIns !== null && signIns.length > 0) || agents.some((agent) => agent.state === "asking");
  const working = !asking && agents.some((agent) => agent.state === "working");
  return (
    <DestinationRow
      accessibilityHint={agentsHint}
      accessibilityLabel={
        asking
          ? `${agentsName}, asking you something`
          : working
            ? `${agentsName}, working`
            : agentsName
      }
      compact={props.compact}
      current={false}
      icon={agentsSymbol}
      label={agentsName}
      onPress={props.onPress}
      trailing={
        asking ? <View style={styles.askingDot} /> : working ? <ActingDot grouped size={8} /> : null
      }
    />
  );
});

/**
 * One place to go: a large glyph and label, nothing around them, and the row's whole width to
 * tap, as every row of the list has, so a tap beside the words opens the place rather than
 * landing on the ground that closes the drawer. The one in front is drawn at full strength and
 * announced as selected; the others step back to the soft ink. Its label is large already, so it
 * grows only as far as a title does and then takes a second line between its words rather than
 * cutting them.
 */
function DestinationRow(props: {
  readonly accessibilityHint: string;
  readonly accessibilityLabel?: string;
  readonly compact: boolean;
  readonly current: boolean;
  readonly icon: SymbolName;
  readonly label: string;
  readonly onPress: () => void;
  /** Live facts after the label, quietly. */
  readonly trailing?: ReactNode;
}): ReactNode {
  const ink = props.current ? color.text : color.textSoft;
  return (
    <Pressable
      accessibilityHint={props.accessibilityHint}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityRole="button"
      accessibilityState={{ selected: props.current }}
      onPress={props.onPress}
      style={({ pressed }) => [
        placeStyles.row,
        { minHeight: props.compact ? placeHeight.compact : placeHeight.regular },
        pressed && styles.pressed,
      ]}
    >
      <View style={placeStyles.mark}>
        <Symbol name={props.icon} size={props.compact ? 22 : 24} tint={ink} />
      </View>
      <AppText
        maxFontSizeMultiplier={heroFontScaleLimit}
        numberOfLines={2}
        role="place"
        style={[placeStyles.label, props.compact && placeStyles.labelCompact, { color: ink }]}
      >
        {props.label}
      </AppText>
      {props.trailing ? <View style={placeStyles.trail}>{props.trailing}</View> : null}
    </Pressable>
  );
}

/** The person texts nobody yet: where to say hi to a manager of their own, and to the one being sent. */
function ManagerOffer(props: {
  readonly compact: boolean;
  readonly offer: NonNullable<ReturnType<typeof useManagerOffer>>;
  readonly onPress: () => void;
}): ReactNode {
  return (
    <Pressable
      accessibilityHint="Opens this chat"
      accessibilityLabel={`${managerWords.name}, ${managerOfferWords[props.offer]}`}
      accessibilityRole="button"
      onPress={props.onPress}
      style={({ pressed }) => [
        placeStyles.row,
        { minHeight: props.compact ? placeHeight.compact : placeHeight.regular },
        pressed && styles.pressed,
      ]}
    >
      <ContactLine
        compact={props.compact}
        mark={taskMark({ icon: null })}
        name={managerWords.name}
        place
      >
        <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="secondary" tone="muted">
          {managerOfferWords[props.offer]}
        </AppText>
      </ContactLine>
    </Pressable>
  );
}

/** A round control on glass: Close, Search or Settings. */
function RoundButton(props: {
  readonly hint?: string;
  readonly icon: SymbolName;
  readonly label: string;
  readonly onPress: () => void;
}): ReactNode {
  return (
    <Pressable
      accessibilityHint={props.hint}
      accessibilityLabel={props.label}
      accessibilityRole="button"
      onPress={props.onPress}
      style={({ pressed }) => [styles.round, pressed && styles.roundPressed]}
    >
      <Symbol name={props.icon} size={19} tint={color.text} weight="medium" />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  // Clip newly revealed rows to the animated height as siblings slide out of the way.
  taskGroup: { overflow: "hidden" },
  askingDot: { backgroundColor: color.amber, borderRadius: radius.full, height: 8, width: 8 },
  capsule: {
    alignItems: "center",
    flexDirection: "row",
    height: capsuleHeight,
    paddingHorizontal: (capsuleHeight - touchTarget) / 2,
  },
  capsuleRail: {
    alignItems: "center",
    paddingVertical: (capsuleHeight - touchTarget) / 2,
    width: capsuleHeight,
  },
  close: { position: "absolute" },
  content: { flexGrow: 1 },
  count: { color: color.mutedDim, fontVariant: ["tabular-nums"] },
  disc: { height: touchTarget, width: touchTarget },
  // Docked, it is a column of the screen, on the page's own ground.
  docked: { backgroundColor: color.background },
  done: {
    alignItems: "center",
    borderRadius: radius.md,
    flexDirection: "row",
    gap: space[8],
    marginTop: space[4],
    minHeight: 48,
  },
  doneCount: {
    alignSelf: "stretch",
    cursor: "pointer",
    justifyContent: "center",
    paddingEnd: space[12],
  },
  doneOpen: {
    alignItems: "center",
    alignSelf: "stretch",
    cursor: "pointer",
    flex: 1,
    flexDirection: "row",
    paddingStart: plainTaskTextInset,
  },
  empty: {
    paddingBottom: space[6],
    paddingEnd: space[12],
    paddingStart: plainTaskTextInset,
    paddingTop: space[4],
  },
  foot: { position: "absolute" },
  ground: { flexGrow: 1 },
  // Read by a screen reader as the drawer's heading; the places below it are what a person sees.
  heading: {
    color: "transparent",
    height: 1,
    overflow: "hidden",
    position: "absolute",
    start: 0,
    top: 0,
    width: 1,
  },
  // A quiet line where a Home's own sidebar would be, on the titles' edge.
  line: {
    paddingBottom: space[6],
    paddingEnd: space[12],
    paddingStart: plainTaskTextInset,
    paddingTop: space[4],
  },
  loading: { paddingHorizontal: space[12], paddingVertical: space[12] },
  more: {
    alignItems: "flex-start",
    borderRadius: radius.md,
    cursor: "pointer",
    justifyContent: "center",
    minHeight: touchTarget,
    paddingStart: plainTaskTextInset,
  },
  moved: {
    backgroundColor: color.emberWash,
    borderRadius: radius.full,
    paddingHorizontal: space[6],
    paddingVertical: 1,
  },
  movedPressed: { backgroundColor: color.emberLine },
  movedText: { color: color.ember, fontVariant: ["tabular-nums"], fontWeight: "600" },
  // No ground of its own: it stands on the glass over the screen.
  panel: { flex: 1, overflow: "hidden" },
  // On the face's lower trailing edge, ringed in the capsule's glass so it reads apart from it.
  personDot: {
    backgroundColor: color.surfaceElevated,
    borderRadius: radius.full,
    bottom: -2,
    end: -2,
    padding: 2,
    position: "absolute",
  },
  places: { minWidth: 0 },
  pressed: { ...material.quiet },
  railFoot: { alignItems: "center", position: "absolute" },
  railHead: { alignItems: "center", position: "absolute" },
  headRow: { flexDirection: "row", alignItems: "flex-end", justifyContent: "space-between" },
  // Its 44pt target is centred on the heading's words, which stand at the row's foot.
  headMenu: { marginBottom: -space[6] },
  partHead: {
    paddingBottom: space[6],
    paddingStart: plainTaskTextInset,
    paddingTop: space[28],
  },
  round: {
    alignItems: "center",
    borderRadius: radius.full,
    cursor: "pointer",
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget,
  },
  roundPressed: { ...material.quiet, transform: [{ scale: 0.94 }] },
  connection: { paddingHorizontal: space[12], paddingTop: space[16] },
  retry: { justifyContent: "center", minHeight: touchTarget },
  scheduled: { marginTop: 0, paddingStart: plainTaskTextInset },
  scroll: { flex: 1 },
  standing: { end: 0, position: "absolute", start: 0, top: 0 },
  standingEdge: { height: space[16] },
});
