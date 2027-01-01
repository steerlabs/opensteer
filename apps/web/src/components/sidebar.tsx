import { InlineFailure } from "./notice.js";
import {
  createCustomReminderDraft,
  customReminderZoneMessage,
  editCustomReminderDraft,
  isIndefiniteReminder,
  markTaskUnread,
  parseLocalReminderTime,
  remindTask,
  reminderChoices,
  reminderTime,
  reminderTimeInZone,
  reminderTimeZone,
  reminderTimeZoneLabel,
  resolveCustomReminderDraft,
  type CustomReminderDraft,
} from "@opensteer/client/host";
import { TaskOriginLine } from "./task-origin-line.js";
import { popUpError, popUpOutcome, runAction } from "./use-action.js";
import { workspaceBrowsers } from "@opensteer/client/host";
import { placeByKey } from "@opensteer/client/host";
import {
  runTerminationUnprovenCode,
  type TabGroupColor,
  type TabId,
  type WorkOwner,
} from "@opensteer/core";
import {
  chatTimeLabel,
  managerOfferWords,
  managerWords,
  offersManager,
  sameTaskRow,
  taskMark,
  type ChatLine,
} from "@opensteer/client/host";
import { TaskIconEditor } from "./task-icon-editor.js";
import { ThreadTitleEditor } from "./thread-title-editor.js";
import { useNativeBrowserLayer, useNativeBrowserOverlay } from "./native-browser-overlays.js";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Link, useLocation } from "react-router";
import type { TabStrip, TabStripEntry } from "@opensteer/client/host";
import type { DeploymentAccessSnapshot } from "@opensteer/protocol/desktop";
import {
  allTabs,
  browserSiteLabel,
  pinRefusal,
  stripOf,
  devicesElsewhere,
  placeDeviceLabels,
  sameDevicesElsewhere,
  tabListHomeId,
  tabFilterActive,
  tabFilterEmptyWords,
  type TabFilter,
  listedRowThreadId,
  doneDays,
  quietlyMoved,
  quietSeenScope,
  actingOccupants,
  isolatedPlainSentence,
  taskGroupEmpty,
  taskGroupState,
  taskOutOfGroup,
  taskDoneLabel,
  taskList,
  taskPlaceable,
  taskStep,
  taskGroupStep,
  tasksArrangeable,
  taskOriginLabels,
  type HostClient,
  type HostSnapshot,
  type PlaceItem,
  type SentencePart,
  type TaskPlacement,
  type TaskRow,
  type TaskSection,
} from "@opensteer/client/host";
import {
  useDoneTasks,
  useConnectedAgents,
  useHostSelector,
  usePlace,
  usePlaceActivity,
  usePlaceList,
  useManagerOffer,
  useSyncingPlaceholder,
  useTabLayout,
  useTabStrip,
  useTabsSyncing,
  useTaskUsageLimitLabel,
  useTabDeviceChoice,
  useTabFilterMatches,
} from "@opensteer/client/react";
import { LoadingRows } from "./loading-rows.js";
import { useWindowedRows } from "./workspace/windowed-rows.js";
import { VoiceButton } from "./voice.js";
import { voiceRowKey } from "./voice-cursor.js";
import {
  isCommittedPrimaryPress,
  keepKeyboardOnPress,
  preopenHostedTab,
} from "./browser/preopen-hosted.js";
import { Icon } from "./icon.js";
import { Popover } from "./popover.js";
import { AgentsMenu } from "./agents-menu.js";
import { usePopUps } from "./pop-up.js";
import { WindowLayer } from "./window-layer.js";
import { setAsideStagedFiles } from "./attachments/use-staged-attachments.js";
import {
  composerDraftKey,
  composerDrafts,
  holdsContent,
  homeDraftId,
  managerDraftId,
  useComposerDraftIndex,
  type ComposerDraftTarget,
} from "./composer-drafts.js";
import {
  ContactAvatar,
  TaskMark,
  TaskState,
  UnsentMark,
  taskStateWords,
} from "./workspace/task-mark.js";
import {
  ProfileAvatar,
  browserWords,
  useListedBrowserPresentations,
  type BrowserPresentation,
} from "./workspace/identity.js";
import {
  OccupantMarks,
  occupantThreadIds,
  useFocusRescue,
  useOccupantDirectory,
  usePinWorking,
} from "./workspace/occupant-marks.js";
import { PlaceMark } from "./workspace/place-mark.js";
import type { DeviceElsewhere } from "@opensteer/client/computers";
import { DeviceLabel } from "./computers/device-label.js";
import { useHereId } from "./computers/here.js";
import { doneTaskList, useTaskDirectory, type TaskDirectory } from "./workspace/task-directory.js";
import {
  useHighlightMatch,
  useWorkspace,
  type Highlight,
  type WorkspaceState,
} from "./workspace/workspace-context.js";
import {
  destinationPlaceKey,
  newTaskAt,
  newTaskPath,
  ownerPath,
  taskAt,
  taskPath,
  type WorkspaceNavigation,
} from "./workspace/navigation.js";
import { revealInList, useScrollEdges } from "./workspace/scroll-edges.js";
import { useTabCloseLine, useTabCloser } from "./workspace/tab-closer.js";
import { RowSubtitle } from "./action-line.js";
import { TabGroupHeader, tabGroupStyle } from "./workspace/tab-group.js";
import { TabMenu } from "./workspace/tab-menu.js";
import { taskAhead } from "./workspace/task-ahead.js";
import { RowMotion } from "./workspace/row-motion.js";
import { SideSplit, useTabsHeight } from "./workspace/side-split.js";
import { DoneLine, useQuietSeen } from "./workspace/done-line.js";
import { SidebarSearch, type SidebarSearchSources } from "./sidebar-search.js";
import { TabFilterControl } from "./workspace/tab-filter.js";
import {
  ScheduledRows,
  TaskViewSwitch,
  rememberTaskView,
  rememberedTaskView,
  scheduledAutomations,
  taskViewLabel,
  type TaskView,
} from "./workspace/task-views.js";
import { observeOffscreenCssAnimation } from "../lib/visible-animation.js";
import { useMediaQuery, useMinuteClock } from "../ui-utils.js";
import { useAutomations } from "./automations/use-automations.js";
import { organizeInput, type SortRow } from "./workspace/tab-sort.js";
import {
  TaskGroupHeader,
  TaskGroupMenuRow,
  TaskGroupNamer,
  TaskMoveHandle,
  type TaskMenuPoint,
  useCollapsedTaskGroups,
} from "./workspace/task-group.js";
import {
  draftRowKey,
  groupOver,
  tasksHeadKey,
  taskSortPlan,
  taskSortRows,
  type TaskMove,
  type TaskSortRow,
} from "./workspace/task-sort.js";
import { useRowHold } from "./workspace/use-row-hold.js";
import { useRowSort, type RowSortHandle } from "./workspace/use-row-sort.js";
import { useTabSort, type TabSortPins } from "./workspace/use-tab-sort.js";
import { useTaskSnapshot } from "./task-rows.js";
import { SidebarFooter } from "./workspace/sidebar-footer.js";

export interface SidebarProps {
  collapsed: boolean;
  deploymentAccess: DeploymentAccessSnapshot | null;
  desktopWindowChrome: boolean;
  hostClient: HostClient;
  mobileOpen: boolean;
  mobile?: boolean;
  onCloseMobile: () => void;
  onLoadEarlierTasks: () => Promise<void>;
  onNewTab: () => void;
  onOpenSearch: () => void;
  onCloseSearch: () => void;
  onSetTaskDone: (threadId: string, done: boolean) => void;
  onToggleCollapsed: () => void;
  search: { readonly opener: HTMLElement | null } | null;
}

/**
 * The one navigator: Voice, the tasks (active, scheduled and done), the places open now, and the person. A task row changes only the conversation; a tab row
 * only the middle; a mark on a tab both, as one step.
 */
export function Sidebar({
  collapsed,
  deploymentAccess,
  desktopWindowChrome,
  hostClient,
  mobileOpen,
  mobile = false,
  onCloseMobile,
  onLoadEarlierTasks,
  onNewTab,
  onOpenSearch,
  onCloseSearch,
  onSetTaskDone,
  onToggleCollapsed,
  search,
}: SidebarProps) {
  const workspace = useWorkspace();
  const { nav } = workspace;
  const { pathname, search: query } = useLocation();
  const snapshot = useTaskSnapshot(hostClient);
  const deploymentId = useHostSelector(hostClient, (current) => current.deploymentId);
  const userId = useHostSelector(hostClient, (current) => current.user?.id ?? null);
  const drafts = useComposerDraftIndex(deploymentId, userId);
  const namedDrafts = drafts.tasks.filter(
    ({ draftId }) => draftId !== homeDraftId && draftId !== managerDraftId,
  );
  // The list arranges the layout's tab IDs; each row reads its own tab, so a title repaints one row.
  const fullStrip = useTabStrip(hostClient);
  const layout = useTabLayout(hostClient);
  const tabCount = fullStrip.ordered.length;
  const hereId = useHereId();
  const selectHome = useCallback(
    (snapshot: HostSnapshot) => tabListHomeId(snapshot, hereId),
    [hereId],
  );
  const homeId = useHostSelector(hostClient, selectHome);
  const selectElsewhere = useCallback(
    (snapshot: HostSnapshot) => devicesElsewhere(snapshot.machines, homeId),
    [homeId],
  );
  // Labels keep their identity while their devices stay the same, so rows stay undrawn.
  const elsewhere = useHostSelector(hostClient, selectElsewhere, sameDevicesElsewhere);
  // A list still syncing with nothing to show shows its skeleton, never an empty state.
  const tabsSyncing = useSyncingPlaceholder(useTabsSyncing(hostClient), tabCount);
  const [chosenFilter, setFilter] = useState<TabFilter>(allTabs);
  const deviceChoice = useTabDeviceChoice(hostClient, hereId, homeId, chosenFilter);
  const filter = deviceChoice.filter;
  const filterDeviceName =
    deviceChoice.devices.find(({ id }) => id === filter.device)?.name ?? null;
  const [heldTabs, setHeldTabs] = useState<number | null>(null);
  useEffect(() => {
    setFilter(allTabs);
    setHeldTabs(null);
  }, [hostClient]);
  const tabsSection = useRef<HTMLElement | null>(null);
  // A filter draws fewer rows in the box all of them took, so Tabs not yet sized
  // keeps the height it fitted until the filter clears.
  const filterTabs = (next: TabFilter) => {
    if (!tabFilterActive(next)) setHeldTabs(null);
    else if (!tabFilterActive(filter) && tabsSection.current)
      setHeldTabs(tabsSection.current.getBoundingClientRect().height);
    setFilter(next);
  };
  const shownPlaceKey =
    workspace.selection.kind === "place"
      ? destinationPlaceKey(workspace.selection.destination)
      : null;
  const matched = useTabFilterMatches(hostClient, filter);
  // The tab in front stays listed whatever the filter, so opening one never hides where you are.
  const liveStrip = useMemo(
    () =>
      matched
        ? filterStrip(fullStrip, (tabId) => tabId === shownPlaceKey || matched.has(tabId))
        : fullStrip,
    [fullStrip, matched, shownPlaceKey],
  );
  const popUps = usePopUps();
  const tabsList = useRef<HTMLUListElement | null>(null);
  const newTabRow = useRef<HTMLDivElement | null>(null);
  const motion = useRef<RowMotion | null>(null);
  const pinsGrid = useRef<HTMLUListElement | null>(null);
  const pinsMotion = useRef<RowMotion | null>(null);
  const pins = useMemo<TabSortPins>(
    () => ({
      grid: pinsGrid,
      motion: pinsMotion,
      divider: newTabRow,
      section: tabsSection,
      refusal: (tabId) => {
        const { tabs } = hostClient.getSnapshot();
        const tab = tabs.get(tabId);
        return tab ? pinRefusal(tabs.layout, tab) : null;
      },
      refused: popUps.failed,
    }),
    [hostClient, popUps],
  );
  const announcer = useRef<HTMLParagraphElement | null>(null);
  const sort = useTabSort({
    strip: liveStrip,
    rowsOf: sortRowsOf,
    movable: true,
    list: tabsList,
    motion,
    pins,
    move: (move) => {
      const input = organizeInput(move, layout);
      if (!input) return null;
      // The drag is over by the answer, so only a pop-up is left to say it didn't move.
      return runAction(hostClient, {
        label: "move this tab",
        done: "moved",
        happened: "this tab moved",
        execute: () => workspaceBrowsers(hostClient).organizeTabs(input),
      }).then(popUpOutcome(popUps));
    },
    announce: (words) => {
      if (announcer.current) announcer.current.textContent = words;
    },
    title: (row) => rowTitle(hostClient, liveStrip, row),
  });
  // Until the drop the list stands as it was when the row lifted; from the drop, as it was moved.
  const strip = sort.lift?.strip ?? sort.strip;
  const tabIndices = useMemo(
    () => new Map(strip.ordered.map((tabId, index) => [tabId, index])),
    [strip.ordered],
  );
  const [editingGroup, editGroup] = useState<string | null>(null);
  const presentations = useListedBrowserPresentations(hostClient);
  const searching = search !== null;
  // Search reads every tab's words, so the list is held only while it is open.
  const places = usePlaceList(hostClient, searching);
  const searchDeviceLabels = useMemo(
    () => placeDeviceLabels(places, elsewhere),
    [places, elsewhere],
  );
  const sidebarRef = useRef<HTMLElement | null>(null);
  const listsRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const searchButtonRef = useRef<HTMLButtonElement | null>(null);
  // Where the keyboard was when search opened, to go back to when it closes.
  const searchOpener = useRef<HTMLElement | null>(null);
  const [tabsHeight, commitTabsHeight] = useTabsHeight();
  const shownTabsHeight = tabsHeight ?? heldTabs;
  const openThreadId = taskAt(pathname);
  const openRowThreadId = openThreadId === null ? null : listedRowThreadId(snapshot, openThreadId);
  const directory = useTaskDirectory(hostClient, openRowThreadId);
  const { list } = directory;
  const chatsList = useRef<HTMLUListElement | null>(null);
  const tasksList = useRef<HTMLUListElement | null>(null);
  const doneShelf = useRef<HTMLLIElement | null>(null);
  // Tasks shows what is under way, what is scheduled, or what is done: one list, its rows changing.
  const [view, chooseView] = useState<TaskView>(() => rememberedTaskView(hostClient));
  const setView = useCallback(
    (next: TaskView) => {
      rememberTaskView(hostClient, next);
      chooseView(next);
    },
    [hostClient],
  );
  // Another Home shows the view last chosen for it.
  useEffect(() => chooseView(rememberedTaskView(hostClient)), [hostClient]);
  const doneView = view === "done";
  // Automations are read the first time Scheduled is shown, and kept fresh from then on.
  const [scheduledShown, setScheduledShown] = useState(view === "scheduled");
  if (view === "scheduled" && !scheduledShown) setScheduledShown(true);
  const automations = useAutomations(hostClient, scheduledShown);
  useDoneTasks(hostClient);
  const doneList = useMemo(() => doneTaskList(directory.snapshot), [directory.snapshot]);
  const doneRows = doneList?.rows ?? list.done;
  const [quietSeen, markQuietSeen] = useQuietSeen(quietSeenScope(directory.snapshot));
  const moved = useMemo(() => quietlyMoved(doneList, quietSeen, Date.now()), [doneList, quietSeen]);
  const showView = (next: TaskView) => {
    if (next === "done") markQuietSeen(moved);
    setView(next);
  };
  const { sidebar } = workspace;
  const presentation =
    collapsed || (mobile && !mobileOpen) ? "hidden" : mobile ? "drawer" : "docked";
  useLayoutEffect(
    () =>
      sidebar.register({
        presentation,
        view: searching ? "search" : view,
        openSearch: onOpenSearch,
        closeSearch: onCloseSearch,
        closeDrawer: onCloseMobile,
        select: setView,
      }),
    [sidebar, presentation, searching, view, onOpenSearch, onCloseSearch, onCloseMobile, setView],
  );
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const openInDone = doneRows.some((row) => row.threadId === openRowThreadId);
  const doneActive = view === "active" && openInDone;
  // Opening a Done task brings its shelf into view, once the shelf is there to
  // show; the open task moving to Done later leaves the list where it was.
  const openRow = openRowThreadId === null ? undefined : directory.rows.get(openRowThreadId);
  const openListed = openInDone || openRow !== undefined;
  const opening = useRef<{ readonly threadId: string | null; placed: boolean }>({
    threadId: null,
    placed: false,
  });
  useEffect(() => {
    if (opening.current.threadId !== openRowThreadId)
      opening.current = { threadId: openRowThreadId, placed: false };
    if (opening.current.placed || !openListed) return;
    if (openInDone) {
      if (!doneActive || !doneShelf.current) return;
      revealInList(doneShelf.current);
    }
    opening.current.placed = true;
  }, [collapsed, doneActive, openInDone, openListed, openRowThreadId]);

  const canArrangeTasks = tasksArrangeable(directory.snapshot);
  const taskMotion = useRef<RowMotion | null>(null);
  const announce = useCallback((words: string) => {
    if (announcer.current) announcer.current.textContent = words;
  }, []);
  const placeTask = useCallback(
    (threadId: string, placement: TaskPlacement) =>
      void runAction(hostClient, {
        label: "move this task",
        done: "moved",
        happened: "this task moved",
        execute: () => hostClient.placeTask(threadId, placement),
      }).then(popUpOutcome(popUps)),
    [hostClient, popUps],
  );
  const [collapsedGroups, collapseGroup] = useCollapsedTaskGroups(hostClient);
  const tasksMovable = canArrangeTasks && view === "active";
  const touch = useMediaQuery("(any-pointer: coarse)");
  const canArrangeHere = touch && tasksMovable && presentation !== "hidden" && !searching;
  const [arranging, setArranging] = useState(false);
  if (arranging && !canArrangeHere) setArranging(false);
  const beginArrange = useCallback(() => setArranging(true), []);
  const onArrange = canArrangeHere && !arranging ? beginArrange : null;
  // The task being written stands where it will land, so where it goes shows before it is sent.
  const writing = newTaskAt({ pathname, search: query });
  const writingIn = list.groups.find(({ id }) => id === writing?.groupId)?.id ?? null;
  const settingUpManager =
    writing !== null && new URLSearchParams(query).get("draft") === managerDraftId;
  const managerOffer = useManagerOffer(
    hostClient,
    offersManager(directory.snapshot, list),
    list.chats,
  );
  const draftShown = writing !== null && !settingUpManager && !arranging;
  // A group keeps a Done task while it is unread, or open here; once Done lists it, it is there.
  const inDone = useMemo(
    () => (doneView ? new Set(doneRows.map((row) => row.threadId)) : null),
    [doneRows, doneView],
  );
  const taskRows = useMemo(
    () =>
      taskSortRows(list, {
        collapsed: collapsedGroups,
        draft: draftShown ? { groupId: writingIn } : null,
        omit: inDone,
        openThreadId: openRowThreadId,
        showPinned: arranging,
      }),
    [arranging, collapsedGroups, draftShown, inDone, list, openRowThreadId, writingIn],
  );
  const [madeGroup, setMadeGroup] = useState<string | null>(null);
  /** Makes a group, with a task in it when one is named, and shows it. */
  const newGroup = useCallback(
    (name: string, threadId?: string) =>
      void runAction(hostClient, {
        label: "make this group",
        done: "made",
        happened: "this group was made",
        execute: () => hostClient.createTaskGroup(name, threadId),
      }).then((outcome) => {
        popUpOutcome(popUps)(outcome);
        if (outcome.kind !== "confirmed") return;
        setView("active");
        setMadeGroup(outcome.value);
      }),
    [hostClient, setView, popUps],
  );
  // A new group stands atop the list, or where the task it was made from stood, which may be
  // out of sight: shown, with the line under its heading, once the list has drawn it.
  useEffect(() => {
    if (madeGroup === null) return;
    const heading = tasksList.current?.querySelector<HTMLElement>(
      `:scope > [data-motion-key="${CSS.escape(madeGroup)}"]`,
    );
    if (!heading) return;
    // The line first, then the heading: come at from below or above, both end up in view.
    const under = heading.nextElementSibling;
    if (under instanceof HTMLElement) revealInList(under);
    revealInList(heading);
    setMadeGroup(null);
  }, [madeGroup, taskRows, view]);
  // The client shows a placement at once, so the drop's render already draws the new order.
  const taskSort = useRowSort({
    model: taskRows,
    plan: taskSortPlan,
    movable: tasksMovable,
    grip: arranging ? ".side-move-handle" : ".side-task__main, .side-group__main",
    touchGrip: arranging,
    snap: false,
    list: tasksList,
    motion: taskMotion,
    send: (move: TaskMove, direction) => {
      // Keyboard arrows may also cross sections. Only a step within one section is relative.
      if (direction && list.hasMore) {
        const relative: TaskPlacement | null =
          move.kind === "task"
            ? taskStep(list, move.threadId, direction)
            : taskGroupStep(list, move.groupId, direction);
        if (
          relative &&
          relative.pinned === move.placement.pinned &&
          relative.after === move.placement.after &&
          (move.kind === "group" || relative.groupId === move.placement.groupId)
        )
          move = { ...move, placement: { ...move.placement, step: direction } };
      }
      return move.kind === "task"
        ? placeTask(move.threadId, move.placement)
        : void runAction(hostClient, {
            label: "move this group",
            done: "moved",
            happened: "this group moved",
            execute: () => hostClient.moveTaskGroup(move.groupId, move.placement),
          }).then(popUpOutcome(popUps));
    },
    announce,
  });
  // A lifted row must draw and take the pointer above a native page.
  useNativeBrowserOverlay(
    sort.lift !== null || taskSort.lift !== null,
    undefined,
    taskSort.lift !== null ? "task-drag" : "tab-drag",
  );
  // Until the drop the list stands as it was when the row lifted; from the drop, as it was moved.
  const shownTasks = taskSort.lift?.rows ?? taskRows;

  const finishArrange = () => {
    if (taskSort.handle.held()) return;
    setArranging(false);
    // Done and the handles leave together. Keep keyboard navigation in Tasks.
    requestAnimationFrame(() => {
      if (document.activeElement === document.body)
        sidebarRef.current
          ?.querySelector<HTMLButtonElement>(".side-view-pick")
          ?.focus({ preventScroll: true });
    });
  };

  // Search keeps the full directory.
  const allTasks = useMemo(
    () => [...list.chats, ...list.open, ...list.snoozed, ...list.done],
    [list],
  );
  const wantsOrigins =
    allTasks.some(({ originConnectionId }) => originConnectionId !== undefined) ||
    doneRows.some(({ originConnectionId }) => originConnectionId !== undefined);
  const { connections, revoked } = useConnectedAgents(wantsOrigins ? hostClient : null);
  const origins = useMemo(() => taskOriginLabels(connections, revoked), [connections, revoked]);
  const searchSources = useMemo<SidebarSearchSources>(
    () => ({
      tasks: allTasks,
      groups: new Map(list.groups.map(({ id, name }) => [id, name])),
      attention: directory.attentionByThread,
      origins,
      snapshot,
    }),
    [allTasks, directory.attentionByThread, list.groups, origins, snapshot],
  );

  useEffect(() => {
    if (!mobile || !mobileOpen) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.documentElement.classList.add("sidebar-drawer-open");
    // Opened by ⌘K, the drawer hands the keyboard to Search, not its close button.
    if (!searchRef.current) closeRef.current?.focus();
    return () => {
      document.documentElement.classList.remove("sidebar-drawer-open");
      if (opener?.isConnected) opener.focus();
    };
  }, [mobile, mobileOpen]);

  useEffect(() => {
    if (!search || (mobile && !mobileOpen)) return;
    if (search.opener !== searchRef.current) searchOpener.current = search.opener;
    searchRef.current?.focus();
  }, [mobile, mobileOpen, search]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (!mobile || !mobileOpen) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      onCloseMobile();
      return;
    }
    if (event.key !== "Tab") return;
    const container = sidebarRef.current;
    if (!container) return;
    const focusable = [
      ...container.querySelectorAll<HTMLElement>(
        'a[href], button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])',
      ),
    ].filter(
      (element) =>
        // Lists searched over stand laid out but inert: the keyboard does not go there.
        !element.closest("[inert]") &&
        (element.offsetParent !== null || element === document.activeElement),
    );
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  // Read when pressed, so a change of place re-renders no row for these.
  const navRef = useRef(nav);
  navRef.current = nav;
  const openPlace = useCallback(
    (place: PlaceItem) => {
      onCloseMobile();
      navRef.current.showPlace(place.destination, { byPerson: true });
    },
    [onCloseMobile],
  );
  const openTask = useCallback(
    (threadId: string, messageId?: string) => {
      onCloseMobile();
      const path = navRef.current.threadPath(threadId);
      navRef.current.openConversation(
        path,
        messageId ? { messageId, fromSearch: true } : undefined,
      );
    },
    [onCloseMobile],
  );
  const openMark = useCallback(
    (place: PlaceItem, owner: WorkOwner) => {
      onCloseMobile();
      navRef.current.showPlaceWithConversation(place.destination, ownerPath(owner));
    },
    [onCloseMobile],
  );
  const newTask = () => {
    onCloseMobile();
    nav.openConversation("/");
  };
  const newTaskIn = useCallback(
    (groupId: string) => {
      onCloseMobile();
      navRef.current.openConversation(newTaskPath(groupId));
    },
    [onCloseMobile],
  );
  const discardDraft = useCallback(
    (target: ComposerDraftTarget) => {
      if (!deploymentId || !userId) return;
      const key = composerDraftKey({ deploymentId, userId }, target);
      const draft = composerDrafts.read(key);
      if (!draft) return;
      const files = setAsideStagedFiles(key);
      void composerDrafts.discard(key, draft.revision).then((outcome) => {
        if (outcome !== "discarded") {
          files.takeBack();
          if (outcome === "queued") popUps.failed("This draft has already entered the send queue.");
          return;
        }
        popUps.done("Draft discarded", {
          label: "Undo",
          lapse: files.forget,
          run: () => {
            void composerDrafts
              .transaction((store) => {
                const current = store.read(key);
                if (current && holdsContent(current)) return "occupied" as const;
                const recoveredSendKeys = [
                  ...new Set([
                    ...(draft.recoveredSendKeys ?? []),
                    ...(current?.recoveredSendKeys ?? []),
                  ]),
                ].slice(-40);
                return store.restore(key, {
                  ...draft,
                  ...(current?.pick ? { pick: current.pick } : {}),
                  ...(recoveredSendKeys.length > 0 ? { recoveredSendKeys } : {}),
                  editId: undefined,
                  editReserved: undefined,
                })
                  ? ("restored" as const)
                  : ("failed" as const);
              })
              .then(
                (result) => {
                  if (result === "restored") {
                    files.takeBack();
                    return;
                  }
                  files.forget();
                  popUps.failed(
                    result === "occupied"
                      ? "Couldn't restore the draft because something new is already there."
                      : "Couldn't restore the draft.",
                  );
                },
                () => {
                  files.forget();
                  popUps.failed("Couldn't restore the draft.");
                },
              );
          },
        });
      });
    },
    [deploymentId, popUps, userId],
  );
  const loadMore = () => void onLoadEarlierTasks().catch(() => undefined);
  const loadEarlier = () => {
    if (loadingEarlier) return;
    setLoadingEarlier(true);
    void (doneView ? hostClient.loadEarlierDoneTasks() : onLoadEarlierTasks())
      .catch(() => undefined)
      .finally(() => setLoadingEarlier(false));
  };
  const activeCount = list.open.length;
  const keptTabKeys = useMemo(
    () => [shownPlaceKey ?? "", editingGroup ?? "", "filter-empty", "syncing"],
    [editingGroup, shownPlaceKey],
  );
  const tabRow = useCallback(
    (tabId: TabId, groupColor?: TabGroupColor, pin?: "pin" | "pin-dimmed") => (
      <TabRowItem
        sort={sort.handle}
        groupColor={groupColor}
        onEditGroup={editGroup}
        active={tabId === shownPlaceKey}
        badges={presentations.badges}
        directory={directory}
        elsewhere={elsewhere}
        hostClient={hostClient}
        index={tabIndices.get(tabId)!}
        hereId={hereId}
        key={tabId}
        onOpen={openPlace}
        onOpenMark={openMark}
        pin={pin}
        placeKey={tabId}
        highlight={workspace.highlight}
        presentation={presentations.byTab.get(tabId) ?? null}
      />
    ),
    [
      directory,
      elsewhere,
      hereId,
      hostClient,
      openMark,
      openPlace,
      presentations,
      shownPlaceKey,
      sort.handle,
      tabIndices,
      workspace.highlight,
    ],
  );
  const tabEntries = useMemo(() => {
    const listEntries: TabEntry[] = [];
    const pushEntry = (key: string, render: () => ReactNode) => listEntries.push({ key, render });
    if (matched && matched.size === 0)
      pushEntry("filter-empty", () => (
        <li
          className="sidebar__empty"
          data-motion-key="filter-empty"
          key="filter-empty"
          role="status"
        >
          {`${tabFilterEmptyWords(filter, filterDeviceName)}.`}
        </li>
      ));
    if (tabsSyncing)
      pushEntry("syncing", () => (
        <li className="side-list__loading" data-motion-key="syncing" key="syncing">
          <LoadingRows label="Loading tabs" />
        </li>
      ));
    for (const row of strip.entries) {
      if (row.kind === "tab") {
        const tabId = row.tabId;
        pushEntry(tabId, () => tabRow(tabId));
        continue;
      }
      // A group on the move folds its tabs under its header until it lands.
      const { group, tabIds } = row;
      const moving = group.groupId === sort.lift?.groupId;
      pushEntry(group.groupId, () => (
        <TabGroupHeader
          active={tabIds.some((tabId) => tabId === shownPlaceKey)}
          directory={directory}
          editing={editingGroup === group.groupId}
          group={moving ? { ...group, collapsed: true } : group}
          hostClient={hostClient}
          key={group.groupId}
          onEdit={editGroup}
          onOpenMark={openMark}
          tabIds={tabIds}
          sort={sort.handle}
        />
      ));
      if (!group.collapsed && !moving)
        for (const tabId of tabIds) pushEntry(tabId, () => tabRow(tabId, group.color));
    }
    return listEntries;
  }, [
    directory,
    editingGroup,
    filter,
    filterDeviceName,
    hostClient,
    matched,
    openMark,
    shownPlaceKey,
    sort.handle,
    sort.lift?.groupId,
    strip.entries,
    tabRow,
    tabsSyncing,
  ]);
  // Put away, the sidebar is gone entirely; the restore control in the
  // conversation's or the place's head and ⌘\ bring it back.
  if (collapsed)
    return (
      <nav
        aria-label="Main navigation"
        className="sidebar sidebar--collapsed"
        hidden
        id="app-sidebar"
      />
    );

  const classes = ["sidebar"];
  if (mobileOpen) classes.push("sidebar--open");
  const days = doneView ? doneDays(doneRows, Date.now()) : [];
  const doneMore = doneList?.hasMore ?? list.hasMore;
  const scheduled = automations.summaries
    ? scheduledAutomations(automations.summaries, Date.now())
    : null;
  // Pinned stands above the Tasks heading whatever the view; what is under the heading changes.
  const headAt = shownTasks.findIndex(({ kind }) => kind === "head");
  const pinnedRows = shownTasks.slice(0, headAt);
  const activeRows = view === "active" ? shownTasks.slice(headAt + 1) : [];
  // Snoozed tasks hold no place to arrange, so they are out of the way while arranging.
  const snoozed = arranging ? [] : list.snoozed;
  const viewKeys =
    view === "scheduled"
      ? [
          "scheduled:new",
          ...(scheduled
            ? scheduled.map(({ item }) => `automation:${item.id}`)
            : ["scheduled:loading"]),
          "scheduled:all",
        ]
      : doneView
        ? [
            ...days.flatMap((day) => [`day:${day.id}`, ...day.rows.map((row) => row.threadId)]),
            ...(doneMore ? ["done:more"] : []),
          ]
        : [
            ...namedDrafts.map(({ draftId }) => `draft:${draftId}`),
            ...activeRows.map((row) => row.key),
            ...(snoozed.length > 0 ? ["snoozed", ...snoozed.map((row) => row.threadId)] : []),
            ...(list.hasMore ? ["show-more"] : []),
            "done-shelf",
          ];
  const chatKeys = managerOffer ? [managerOfferKey] : list.chats.map((row) => row.threadId);
  const rowKeys = [...chatKeys, ...pinnedRows.map((row) => row.key), ...viewKeys];
  // What the list slides on: its order, and which group each task stands in. A task joining or
  // leaving a group at its foot keeps its place in the order and moves by the group's indent and
  // the space below a group alone, so it slides there in the render that moves it.
  const taskSignature = [
    ...pinnedRows.map((row) => row.key),
    tasksHeadKey,
    ...viewKeys,
    ...[...pinnedRows, ...activeRows].flatMap((row) => {
      const group = groupOver(row);
      return row.kind !== "empty" && group !== null ? [`${row.key}@${group}`] : [];
    }),
  ].join(",");
  const showMore = (key: string) => (
    <li data-motion-key={key} key={key}>
      <button
        className="sidebar__more"
        disabled={loadingEarlier}
        onClick={loadEarlier}
        type="button"
      >
        {loadingEarlier ? "Loading…" : "Show more"}
      </button>
    </li>
  );
  // The group whose branches stand out: the open task's, or the one a task is being written in.
  const groupInHand = openRow ? (openRow.pinned ? null : openRow.groupId) : writingIn;
  const openTone = workspace.work ? "open" : "filled";
  const taskRow = (listed: TaskRow, section: TaskSection | null = null) => {
    // The drag measures its rows once. Keep those rows until release so a progress
    // line appearing or disappearing cannot move a group away from its drop target.
    const row = section ? listed : (directory.rows.get(listed.threadId) ?? listed);
    const isOpen = row.threadId === openRowThreadId;
    return (
      <TaskRowItem
        announce={announce}
        arranging={arranging}
        onArrange={onArrange}
        ask={
          directory.attentionByThread.get(row.threadId)?.title ??
          (row.tone === "asking" && row.line ? row.line : null)
        }
        askId={directory.attentionByThread.get(row.threadId)?.requestId ?? null}
        conversationHref={nav.conversationHref}
        branch={
          !section || section.pinned || section.groupId === null
            ? null
            : section.groupId === groupInHand
              ? "active"
              : "idle"
        }
        highlight={workspace.highlight}
        hostClient={hostClient}
        key={row.threadId}
        onDiscardDraft={discardDraft}
        onNavigate={onCloseMobile}
        onNewGroup={newGroup}
        onOpenConversation={nav.openConversation}
        onPlace={canArrangeTasks ? placeTask : null}
        onSetDone={onSetTaskDone}
        openTone={isOpen ? openTone : null}
        origin={origins.get(row.originConnectionId ?? "")}
        pinned={section?.pinned === true}
        row={row}
        sort={tasksMovable && taskPlaceable(row) ? taskSort.handle : null}
        unsent={drafts.replies.has(row.threadId)}
      />
    );
  };
  const listedRow = (row: TaskSortRow) => {
    switch (row.kind) {
      case "task":
        return taskRow(row.task, row.section);
      case "heading":
        return (
          <li className="side-head side-pinned" data-motion-key={row.key} key={row.key}>
            <h2 className="side-head__title">Pinned</h2>
          </li>
        );
      case "head":
        // Among the rows, so Pinned scrolls away above it; it stays in view at whichever edge its
        // own rows are past, so New task and the views are always in reach.
        return (
          <li
            className="side-head side-tasks-head"
            data-list-head=""
            data-motion-key={row.key}
            key={row.key}
          >
            <h2 className="side-head__title" id="sidebar-tasks">
              Tasks
            </h2>
            {arranging ? (
              <button
                aria-label="Done arranging tasks"
                autoFocus
                className="side-arrange-done"
                onClick={finishArrange}
                type="button"
              >
                Done
              </button>
            ) : (
              <>
                <TaskViewSwitch
                  onArrange={onArrange}
                  counts={{
                    active: activeCount,
                    ...(scheduled ? { scheduled: scheduled.length } : {}),
                  }}
                  onChange={showView}
                  onNewGroup={newGroup}
                  view={view}
                />
                <button
                  aria-label="New task"
                  className="icon-btn icon-btn--small side-head__action"
                  onClick={newTask}
                  title="New task · ⌘N"
                  type="button"
                >
                  <Icon name="plus" />
                </button>
              </>
            )}
          </li>
        );
      case "group":
        return (
          <TaskGroupHeader
            {...taskGroupState(row.hidden)}
            announce={announce}
            arranging={arranging}
            onArrange={onArrange}
            collapsed={row.collapsed}
            count={row.count}
            current={row.current}
            groupId={row.groupId}
            hasMore={list.hasMoreGroups}
            hostClient={hostClient}
            key={row.key}
            name={row.name}
            onCollapse={collapseGroup}
            onNewTask={newTaskIn}
            pinned={row.pinned}
            quiet={row.quiet}
            sort={taskSort.handle}
          />
        );
      case "empty":
        return (
          <li className="side-group__empty" data-motion-key={row.key} key={row.key}>
            {taskGroupEmpty(list.hasMoreGroups)}
          </li>
        );
      case "draft":
        return (
          <DraftRow
            groupId={row.groupId}
            key={row.key}
            onOpen={() => {
              // The task's address is already open, so nothing else brings the conversation back.
              workspace.dock.show();
              if (mobileOpen) onCloseMobile();
              else
                requestAnimationFrame(() =>
                  document.querySelector<HTMLElement>("[data-composer-input]")?.focus(),
                );
            }}
            openTone={openTone}
          />
        );
    }
  };
  const startPageOpen = workspace.selection.kind === "launcher";
  // The order the tab list shows; a change slides its rows to their new places.
  const motionSignature = strip.entries
    .map((row) =>
      row.kind === "tab"
        ? row.tabId
        : row.group.collapsed || row.group.groupId === sort.lift?.groupId
          ? row.group.groupId
          : `${row.group.groupId}:${row.tabIds.join(",")}`,
    )
    .join("|");
  const newTab = () => {
    onCloseMobile();
    onNewTab();
  };
  // With no pin yet there are no tiles to drop among: New tab's row says where the first one goes.
  const pinHere =
    sort.lift !== null &&
    sort.lift.groupId === null &&
    strip.pinned.length === 0 &&
    pins?.refusal(sort.lift.key) === null;

  return (
    <nav
      aria-hidden={mobile && !mobileOpen}
      aria-label="Main navigation"
      className={classes.join(" ")}
      id="app-sidebar"
      inert={mobile && !mobileOpen}
      onKeyDown={handleKeyDown}
      ref={sidebarRef}
    >
      <AgentsMenu client={hostClient} onNavigate={onCloseMobile} compact={mobile}>
        <VoiceButton compact onToggle={onCloseMobile} />
        <button
          aria-expanded={searching}
          aria-label="Search"
          className="icon-btn"
          onClick={onOpenSearch}
          ref={searchButtonRef}
          title="Search · ⌘K"
          type="button"
        >
          <Icon name="search" />
        </button>
        {mobileOpen ? (
          <button
            ref={closeRef}
            aria-label="Close navigation"
            className="icon-btn"
            onClick={onCloseMobile}
            type="button"
          >
            <Icon name="close" />
          </button>
        ) : (
          <button
            aria-label="Collapse sidebar"
            className="icon-btn"
            onClick={onToggleCollapsed}
            title="Collapse sidebar · ⌘\\"
            type="button"
          >
            <Icon name="panel" />
          </button>
        )}
      </AgentsMenu>

      <SidebarSearch
        badges={presentations.badges}
        fallbackFocusRef={searchButtonRef}
        hasMore={list.hasMore}
        readingGroups={list.hasMoreGroups}
        hostClient={hostClient}
        inputRef={searchRef}
        listsRef={listsRef}
        listsStyle={
          shownTabsHeight === null
            ? undefined
            : ({ "--side-tabs-height": `${shownTabsHeight}px` } as CSSProperties)
        }
        deviceLabels={searchDeviceLabels}
        onClose={onCloseSearch}
        onLoadMore={loadMore}
        onOpenPlace={openPlace}
        onOpenTask={openTask}
        open={searching}
        openerRef={searchOpener}
        openThreadId={openThreadId}
        shownPlaceKey={shownPlaceKey}
        sources={searchSources}
      >
        <section
          aria-labelledby="sidebar-tasks"
          className="side-section side-section--tasks"
          onKeyDown={(event) => {
            if (event.key !== "Escape" || event.defaultPrevented) return;
            if (arranging) {
              event.stopPropagation();
              finishArrange();
            } else if (view !== "active") setView("active");
          }}
          style={sectionFloor(rowKeys.length + 1)}
        >
          {/* The people they text go on for good, so they stand over the work, in view however far it
              is scrolled. */}
          {chatKeys.length > 0 ? (
            <SideList className="side-chats" label="Chats" listRef={chatsList}>
              <RowMotion lifted={false} list={chatsList} signature={chatKeys.join(",")} tiles>
                {managerOffer ? (
                  <ManagerOffer
                    offer={managerOffer}
                    onOpen={() => {
                      onCloseMobile();
                      // What this device still holds of it is there too, to see and take back.
                      nav.openConversation("/", { draftId: managerDraftId });
                    }}
                    openTone={settingUpManager ? openTone : null}
                  />
                ) : (
                  list.chats.map((row) => taskRow(row))
                )}
              </RowMotion>
            </SideList>
          ) : null}
          {/* One list: switching the view fades its rows in under the Tasks heading, where the last
              ones stood, and leaves Pinned as it is. */}
          <SideList
            label={`${pinnedRows.length > 0 ? "Pinned and " : ""}${view === "active" ? "Tasks" : taskViewLabel(view)}`}
            listRef={tasksList}
          >
            <RowMotion
              lifted={taskSort.lift !== null}
              list={tasksList}
              ref={taskMotion}
              showing={view}
              signature={taskSignature}
              snap={false}
            >
              {/* One keyed run, so a row that moves keeps its element and focus,
                    and slides to its new place. */}
              {[
                ...pinnedRows.map(listedRow),
                listedRow({ kind: "head", key: tasksHeadKey }),
                ...(view === "scheduled"
                  ? [
                      <ScheduledRows
                        automations={automations}
                        key="scheduled"
                        nav={nav}
                        onNavigate={onCloseMobile}
                        onNewAutomation={newTask}
                        openPath={pathname}
                        snapshot={directory.snapshot}
                      />,
                    ]
                  : doneView
                    ? [
                        ...days.flatMap((day) => [
                          <li
                            className="side-day"
                            data-motion-key={`day:${day.id}`}
                            key={`day:${day.id}`}
                          >
                            <h3 className="side-day__title">{day.title}</h3>
                          </li>,
                          ...day.rows.map((row) => taskRow(row)),
                        ]),
                        ...(days.length === 0 && !doneMore
                          ? [
                              <li
                                className="sidebar__empty"
                                data-motion-key="done-empty"
                                key="done-empty"
                              >
                                {doneList ? (
                                  "Nothing in Done yet."
                                ) : (
                                  <LoadingRows label="Loading Done" />
                                )}
                              </li>,
                            ]
                          : []),
                        ...(doneMore ? [showMore("done:more")] : []),
                      ]
                    : [
                        ...namedDrafts.map(({ draftId, title }) => (
                          <li
                            className="side-task side-link"
                            data-motion-key={`draft:${draftId}`}
                            key={`draft:${draftId}`}
                          >
                            <button
                              className="side-task__main side-link__main"
                              onClick={() => {
                                onCloseMobile();
                                nav.openConversation("/", { draftId });
                                workspace.dock.show();
                              }}
                              title={`Unsent: ${title}`}
                              type="button"
                            >
                              <Icon name="pencil" />
                              <span className="side-task__title">{title}</span>
                            </button>
                          </li>
                        )),
                        ...activeRows.map(listedRow),
                        ...(snoozed.length > 0
                          ? [
                              <li className="side-day" data-motion-key="snoozed" key="snoozed">
                                <h3 className="side-day__title">Snoozed</h3>
                              </li>,
                              ...snoozed.map((row) => taskRow(row)),
                            ]
                          : []),
                        ...(list.hasMore ? [showMore("show-more")] : []),
                        <DoneLine
                          active={doneActive}
                          hostClient={hostClient}
                          key="done-shelf"
                          lineRef={doneShelf}
                          moved={moved}
                          onOpen={() => showView("done")}
                          onOpenTask={openTask}
                          onSeen={markQuietSeen}
                          origins={origins}
                          quietTaskDays={directory.snapshot.quietTaskDays}
                        />,
                      ]),
              ]}
            </RowMotion>
          </SideList>
        </section>
        <SideSplit onCommit={commitTabsHeight} />
        <section
          aria-labelledby="sidebar-tabs"
          className="side-section side-section--tabs"
          ref={tabsSection}
          style={{
            ...sectionFloor(tabCount - fullStrip.pinned.length),
            ...({
              "--side-pin-rows": Math.ceil(strip.pinned.length / pinsAcross),
            } as CSSProperties),
          }}
        >
          <div className="side-head">
            <h2 className="side-head__title" id="sidebar-tabs" tabIndex={-1}>
              Tabs
            </h2>
            <TabFilterControl
              devices={deviceChoice.devices}
              hostClient={hostClient}
              onChange={filterTabs}
              value={filter}
            />
          </div>
          {/* The pins, two rows at most, always in view: a filter dims those it leaves out, so each
              keeps its place. */}
          <ul
            aria-hidden={strip.pinned.length === 0 || undefined}
            aria-label="Pinned tabs"
            className="side-pins"
            ref={pinsGrid}
          >
            <RowMotion
              lifted={sort.lift !== null}
              list={pinsGrid}
              ref={pinsMotion}
              signature={strip.pinned.join(",")}
              tiles
            >
              {strip.pinned.map((tabId) =>
                tabRow(
                  tabId,
                  undefined,
                  matched && tabId !== shownPlaceKey && !matched.has(tabId) ? "pin-dimmed" : "pin",
                ),
              )}
            </RowMotion>
          </ul>
          {/* New tab heads the list and never scrolls away with its rows. While the start page
              is open, this row is its tab: lit, with its close, never a second "New tab". */}
          <div
            className={["side-new", startPageOpen ? "is-active" : "", pinHere ? "is-target" : ""]
              .filter(Boolean)
              .join(" ")}
            ref={newTabRow}
          >
            <button
              aria-current={startPageOpen ? "true" : undefined}
              aria-keyshortcuts={desktopWindowChrome ? "Meta+T" : undefined}
              className="side-new__main"
              onClick={newTab}
              type="button"
            >
              <Icon name={pinHere ? "pushpin" : "plus"} />
              <span>{pinHere ? "Drop here to pin" : "New tab"}</span>
              {desktopWindowChrome && !startPageOpen && !pinHere ? (
                <kbd aria-hidden className="side-new__keys">
                  ⌘T
                </kbd>
              ) : null}
            </button>
            {startPageOpen ? (
              <button
                aria-label="Close New tab"
                className="side-row-action side-tab__close"
                onClick={() => workspace.startPage.leave()}
                title="Close"
                type="button"
              >
                <Icon name="close" />
              </button>
            ) : null}
          </div>
          <SideList labelledBy="sidebar-tabs" listRef={tabsList}>
            <RowMotion
              lifted={sort.lift !== null}
              list={tabsList}
              ref={motion}
              signature={motionSignature}
            >
              <WindowedTabRows
                all={sort.lift !== null}
                entries={tabEntries}
                kept={keptTabKeys}
                list={tabsList}
                newTabRow={newTabRow}
              />
            </RowMotion>
          </SideList>
          <p aria-live="polite" className="visually-hidden" ref={announcer} />
          <RowTip root={sidebarRef} />
        </section>
      </SidebarSearch>

      <SidebarFooter
        deploymentAccess={deploymentAccess}
        hostClient={hostClient}
        onCloseMobile={onCloseMobile}
      />
    </nav>
  );
}

/** One row of the tab list, drawn only while the window holds it. */
interface TabEntry {
  readonly key: string;
  readonly render: () => ReactNode;
}

/**
 * The tab list's rows, windowed: a long list draws the rows in view and the
 * ones a person is on (the tab in the middle, the focused row, an open
 * editor), so scrolling renders only this and a title repaints only its row.
 */
function WindowedTabRows({
  all,
  entries,
  kept,
  list,
  newTabRow,
}: {
  /** A drag measures every row, so all are drawn until it drops. */
  readonly all: boolean;
  readonly entries: readonly TabEntry[];
  /** The rows drawn wherever the list is scrolled. */
  readonly kept: readonly string[];
  readonly list: RefObject<HTMLUListElement | null>;
  readonly newTabRow: RefObject<HTMLDivElement | null>;
}) {
  const [focused, setFocused] = useState<string | null>(null);
  useEffect(() => {
    const node = list.current;
    if (!node) return;
    const keyOf = (target: EventTarget | null) =>
      target instanceof HTMLElement
        ? (target.closest<HTMLElement>("[data-motion-key]")?.dataset.motionKey ?? null)
        : null;
    const focus = (event: FocusEvent) => setFocused(keyOf(event.target));
    const blur = (event: FocusEvent) => {
      if (!(event.relatedTarget instanceof Node) || !node.contains(event.relatedTarget))
        setFocused(null);
    };
    node.addEventListener("focusin", focus);
    node.addEventListener("focusout", blur);
    return () => {
      node.removeEventListener("focusin", focus);
      node.removeEventListener("focusout", blur);
    };
  }, [list]);
  const keys = useMemo(() => entries.map(({ key }) => key), [entries]);
  const allKept = useMemo(() => (focused === null ? kept : [...kept, focused]), [focused, kept]);
  const plan = useWindowedRows({
    list,
    keys,
    // New tab stays mounted and shares the ordinary tabs' CSS sizing.
    sample: newTabRow,
    estimatedHeight: 32,
    pinned: allKept,
    all,
  });
  return plan.map((item, order) =>
    "index" in item ? (
      entries[item.index]!.render()
    ) : (
      <li
        aria-hidden
        className="side-list__spacer"
        key={`spacer:${order}`}
        style={{ height: item.spacer }}
      />
    ),
  );
}

/** Pins stand six across on every device, so each keeps its place on all of them. */
const pinsAcross = 6;

/** Neither section shrinks below its first few rows (or all of them, when fewer). */
function sectionFloor(rows: number): CSSProperties {
  return { "--side-floor-rows": Math.min(rows, 3) } as CSSProperties;
}

/**
 * A section's rows: they scroll on their own, as the platform scrolls them,
 * with a hairline only at an edge with more beyond.
 */
function SideList({
  children,
  className = "side-list",
  label,
  labelledBy,
  listRef,
}: {
  readonly children: ReactNode;
  readonly className?: string;
  /** Its name, where no heading names it. */
  readonly label?: string | undefined;
  readonly labelledBy?: string | undefined;
  readonly listRef?: RefObject<HTMLUListElement | null>;
}) {
  const ownRef = useRef<HTMLUListElement | null>(null);
  const ref = listRef ?? ownRef;
  useScrollEdges(ref);
  return (
    <ul
      aria-label={label}
      aria-labelledby={labelledBy}
      className={className}
      data-scroll-edges=""
      ref={ref}
    >
      {children}
    </ul>
  );
}

/**
 * A conversation row's plain click opens it beside the place the address
 * shows now, not the one the row last rendered with: a tab chosen a moment
 * ago, still rendering, stays in the middle. Other clicks keep the link's own.
 */
function openConversationRow(
  event: MouseEvent<HTMLAnchorElement>,
  openConversation: WorkspaceNavigation["openConversation"],
  path: string,
  options?: { readonly draftId?: string; readonly focusRequest?: string },
): void {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  event.preventDefault();
  openConversation(path, options);
}

/* ---- Tasks ---- */

/** In a chat's row, where a task says its state: it is typing, or when something was last said. */
function ChatSign({ chat }: { readonly chat: ChatLine }) {
  const now = useMinuteClock();
  return chat.typing ? (
    <span aria-hidden className="typing__dots side-chat__typing" ref={observeOffscreenCssAnimation}>
      <i />
      <i />
      <i />
    </span>
  ) : (
    <time className="side-chat__time" dateTime={chat.at}>
      {chatTimeLabel(chat.at, now)}
    </time>
  );
}

const managerOfferKey = "manager:set-up";

/** The person has no manager yet: where to say hi to one, and to the one being sent. */
function ManagerOffer({
  offer,
  onOpen,
  openTone,
}: {
  readonly offer: NonNullable<ReturnType<typeof useManagerOffer>>;
  readonly onOpen: () => void;
  readonly openTone: "open" | "filled" | null;
}) {
  return (
    <li
      className={openTone ? `side-task is-${openTone}` : "side-task"}
      data-motion-key={managerOfferKey}
    >
      <button
        aria-current={openTone ? "page" : undefined}
        className="side-task__main"
        onClick={onOpen}
        type="button"
      >
        <ContactAvatar size={20} mark={taskMark({ icon: null })} name={managerWords.name} />
        <span className="side-task__text">
          <span className="side-task__title">{managerWords.name}</span>
        </span>
        <span className="side-chat__time">{managerOfferWords[offer]}</span>
      </button>
    </li>
  );
}

/**
 * The task being written, standing where it will land. It wears an open task's row: it is what
 * the conversation beside the list shows.
 */
function DraftRow({
  groupId,
  onOpen,
  openTone,
}: {
  readonly groupId: string | null;
  readonly onOpen: () => void;
  readonly openTone: "open" | "filled";
}) {
  const row = useRef<HTMLLIElement | null>(null);
  // Like an open task, never out of sight: picking another group brings it along. Before the list
  // around it starts the slide there, so it is found where it lands, not where it slides from.
  useLayoutEffect(() => {
    if (row.current) revealInList(row.current);
  }, [groupId]);
  return (
    <li
      className={[
        `side-task is-${openTone}`,
        ...(groupId === null ? [] : ["side-task--grouped is-active-group"]),
      ].join(" ")}
      data-motion-key={draftRowKey}
      ref={row}
    >
      <button aria-current="page" className="side-task__main" onClick={onOpen} type="button">
        <TaskMark size={20} mark={taskMark({ icon: null })} />
        <span className="side-task__text">
          <span className="side-task__title">New task</span>
        </span>
      </button>
    </li>
  );
}

interface TaskRowItemProps {
  readonly announce: (words: string) => void;
  readonly arranging: boolean;
  readonly onArrange: (() => void) | null;
  readonly hostClient: HostClient;
  /** What the task is asking the person, in its own words, while it asks. */
  readonly ask: string | null;
  /** The request it asks with, which opening the task lands on. */
  readonly askId: string | null;
  readonly conversationHref: WorkspaceNavigation["conversationHref"];
  readonly highlight: WorkspaceState["highlight"];
  readonly onDiscardDraft: (target: ComposerDraftTarget) => void;
  readonly onNavigate: () => void;
  /** Makes a group of this name with the task in it. */
  readonly onNewGroup: (name: string, threadId: string) => void;
  readonly onOpenConversation: WorkspaceNavigation["openConversation"];
  /** Puts the task in the person's list; null where this Home keeps no order of theirs. */
  readonly onPlace: ((threadId: string, placement: TaskPlacement) => void) | null;
  readonly onSetDone: (threadId: string, done: boolean) => void;
  /** How an open row is lit (`open` beside a place, `filled` alone); null when not open. */
  readonly openTone: "open" | "filled" | null;
  readonly origin: readonly SentencePart[] | undefined;
  /** Listed under Pinned. */
  readonly pinned: boolean;
  /** Every branch in the group containing the open task shares the same emphasis. */
  readonly branch: "active" | "idle" | null;
  readonly row: TaskRow;
  /** Drag-and-drop and ⌘↑/⌘↓ in the list; null where the list does not move. */
  readonly sort: RowSortHandle | null;
  /** A reply is waiting here, unsent. */
  readonly unsent: boolean;
}

function useReminderRefresh(active: boolean): number {
  const minute = useMinuteClock(active);
  const [resumeTick, setResumeTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const refresh = () => setResumeTick((tick) => tick + 1);
    const onVisibility = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", refresh);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", refresh);
    };
  }, [active]);
  return minute + resumeTick;
}

// When a reminder button disappears, keep the arrow keys in the menu without
// handing a pending key press to the new action or time.
function keepReminderMenuFocus(button: HTMLButtonElement | null) {
  if (!button) return;
  return () => {
    if (button.ownerDocument.activeElement === button)
      button.closest<HTMLElement>('[role="menu"]')?.focus({ preventScroll: true });
  };
}

function TaskReminderPopover({
  anchor,
  at,
  onClose,
  onRemind,
}: {
  readonly anchor: HTMLElement;
  readonly at: TaskMenuPoint;
  readonly onClose: () => void;
  readonly onRemind: (until: string) => void;
}) {
  useReminderRefresh(true);
  const [, setRefreshTick] = useState(0);
  const [custom, setCustom] = useState<CustomReminderDraft>(() => createCustomReminderDraft());
  const [past, setPast] = useState(false);
  const [presetNotice, setPresetNotice] = useState<string | null>(null);
  const forceRefresh = () => setRefreshTick((tick) => tick + 1);

  const renderedTimeZone = reminderTimeZone();
  const renderedZoneRef = useRef(renderedTimeZone);
  useEffect(() => {
    renderedZoneRef.current = renderedTimeZone;
  }, [renderedTimeZone]);
  const now = new Date();
  const choices = reminderChoices(now);
  const previewDate = parseLocalReminderTime(custom.value) ?? now;
  const liveResolution = custom.value.trim()
    ? resolveCustomReminderDraft(custom, now, renderedTimeZone)
    : null;
  const zoneConflict = liveResolution?.kind === "zone-changed" ? liveResolution : null;

  const pickPreset = (until: string) => {
    if (!isIndefiniteReminder(until)) {
      const liveTimeZone = reminderTimeZone();
      if (liveTimeZone !== renderedTimeZone) {
        setPresetNotice(
          `Time zone changed to ${reminderTimeZoneLabel(liveTimeZone)}. Reminder choices updated — choose again.`,
        );
        forceRefresh();
        return;
      }
      if (new Date(until).getTime() <= Date.now()) {
        setPresetNotice("Reminder choices updated — choose again.");
        forceRefresh();
        return;
      }
    }
    setPresetNotice(null);
    onRemind(until);
  };

  const confirmInstant = (until: string) => {
    const liveTimeZone = reminderTimeZone();
    if (liveTimeZone !== renderedTimeZone) {
      setPresetNotice(null);
      forceRefresh();
      return;
    }
    if (new Date(until).getTime() <= Date.now()) {
      setPast(true);
      forceRefresh();
      return;
    }
    setPast(false);
    setPresetNotice(null);
    onRemind(until);
  };

  return (
    <Popover
      anchor={anchor}
      at={at}
      returnFocusTo={at.trigger ?? null}
      label="Remind me"
      onClose={onClose}
    >
      {choices.map(({ until, label }) => (
        <button
          key={until}
          ref={keepReminderMenuFocus}
          className="picker__row"
          type="button"
          role="menuitem"
          onClick={() => pickPreset(until)}
        >
          {label}
        </button>
      ))}
      <div className="picker__info">
        Time zone: {reminderTimeZoneLabel(renderedTimeZone, previewDate)}
      </div>
      <form
        className="picker__row"
        onSubmit={(event) => {
          event.preventDefault();
          const formValue = String(new FormData(event.currentTarget).get("date") ?? "");
          const draft =
            formValue && formValue !== custom.value
              ? editCustomReminderDraft(custom, formValue, renderedZoneRef.current)
              : custom;
          const resolution = resolveCustomReminderDraft(draft, new Date(), reminderTimeZone());
          if (resolution.kind === "ready") {
            setPast(false);
            setPresetNotice(null);
            onRemind(resolution.until);
            return;
          }
          if (resolution.kind === "zone-changed") {
            if (draft !== custom) setCustom(draft);
            setPast(false);
            setPresetNotice(null);
            forceRefresh();
            return;
          }
          setPast(true);
        }}
      >
        <input
          aria-label="Custom date and time"
          name="date"
          required
          type="datetime-local"
          value={custom.value}
          onChange={(event) => {
            const nextValue = event.currentTarget.value;
            const shownZone = renderedZoneRef.current;
            setCustom((current) => editCustomReminderDraft(current, nextValue, shownZone));
            setPast(false);
            setPresetNotice(null);
          }}
        />
        <button type="submit">Set</button>
      </form>
      {zoneConflict ? (
        <>
          <div className="picker__info" role="status">
            {customReminderZoneMessage(zoneConflict, now)}
          </div>
          {zoneConflict.originalUntil && zoneConflict.originalAhead ? (
            <button
              className="picker__row"
              type="button"
              onClick={() => confirmInstant(zoneConflict.originalUntil!)}
            >
              Keep original (
              {reminderTimeInZone(zoneConflict.originalUntil, zoneConflict.currentTimeZone)})
            </button>
          ) : null}
          {zoneConflict.currentUntil && zoneConflict.currentAhead ? (
            <button
              className="picker__row"
              type="button"
              onClick={() => confirmInstant(zoneConflict.currentUntil!)}
            >
              Use {reminderTimeInZone(zoneConflict.currentUntil, zoneConflict.currentTimeZone)}
            </button>
          ) : null}
        </>
      ) : null}
      <InlineFailure>
        {presetNotice ?? (past ? "Choose a time that is still to come." : null)}
      </InlineFailure>
    </Popover>
  );
}

const TaskRowItem = memo(function TaskRowItem({
  announce,
  arranging,
  onArrange,
  hostClient,
  ask,
  askId,
  conversationHref,
  branch,
  highlight,
  onDiscardDraft,
  onNavigate,
  onNewGroup,
  onOpenConversation,
  onPlace,
  onSetDone,
  openTone,
  origin,
  pinned,
  row,
  sort,
  unsent,
}: TaskRowItemProps) {
  const open = openTone !== null;
  const threadId = row.threadId;
  const [editing, setEditing] = useState(false);
  const [changingIcon, setChangingIcon] = useState(false);
  const [namingGroup, setNamingGroup] = useState(false);
  const [menuAt, setMenuAt] = useState<TaskMenuPoint | null>(null);
  const [reminderOpen, setReminderOpen] = useState(false);
  const popUps = usePopUps();
  const change = (action: Promise<unknown>, words: string) => {
    setMenuAt(null);
    setReminderOpen(false);
    void action.catch(popUpError(popUps, words));
  };

  const matches = useCallback((value: Highlight) => value.threadIds.includes(threadId), [threadId]);
  const lit = useHighlightMatch(highlight, matches);
  const asking = row.tone === "asking" && ask !== null;
  const limit = useTaskUsageLimitLabel(row);
  const { chat, tone } = row;
  const work = limit ?? (row.failureCode === runTerminationUnprovenCode ? row.line : row.workLine);
  useReminderRefresh(Boolean(row.snoozedUntil && !isIndefiniteReminder(row.snoozedUntil)));
  const reminder = row.snoozedUntil ? reminderTime(row.snoozedUntil) : null;
  const settled = chat && (tone === "idle" || tone === "finished");
  // Open, a task reads like the conversation beside it.
  const quiet = row.quiet && !open;
  const classes = [
    "side-task",
    `side-task--${tone}`,
    branch ? "side-task--grouped" : "",
    branch === "active" ? "is-active-group" : "",
    openTone === "open" ? "is-open" : openTone === "filled" ? "is-filled" : quiet ? "is-quiet" : "",
    lit ? "is-match" : "",
    origin || work || reminder ? "has-line" : "",
  ];
  const words = settled ? (chat.typing ? managerWords.typing : null) : taskStateWords(tone);
  const mainRef = useRef<HTMLAnchorElement | null>(null);
  // The conversation beside the list is never out of sight in it.
  useEffect(() => {
    if (open && mainRef.current) revealInList(mainRef.current.closest("li") ?? mainRef.current);
  }, [open]);
  const label = [
    row.unread && row.tone !== "asking" ? `${row.title}, unread` : row.title,
    origin ? isolatedPlainSentence(origin) : null,
    asking && ask ? `asking: ${ask}` : (work ?? words),
    reminder,
    unsent ? "unsent draft" : null,
  ]
    .filter(Boolean)
    .join(" — ");
  // Only an open task has a place in the list to pin or move; a chat stands over the list.
  const placeable = onPlace !== null && taskPlaceable(row);
  // Resolve step destinations only when a handle's menu opens.
  const moves = arranging && placeable && menuAt ? taskList(hostClient.getSnapshot()) : null;
  // Turning a chat off is the last thing its menu offers.
  const endsChat = chat !== null && chat !== undefined && !row.done;
  const doneItem = row.canBeDone ? (
    <button
      className="picker__row"
      role="menuitem"
      type="button"
      onClick={() => {
        setMenuAt(null);
        onSetDone(threadId, !row.done);
      }}
    >
      {taskDoneLabel({ chat: endsChat, done: row.done })}
    </button>
  ) : null;
  const hold = useRowHold(setMenuAt);
  const path = taskPath(threadId);
  return (
    <li
      data-motion-key={row.threadId}
      className={classes.filter(Boolean).join(" ")}
      data-thread-id={threadId}
      data-voice-row={threadId}
      onContextMenu={(event) => {
        event.preventDefault();
        if (sort?.held()) return;
        setMenuAt({ x: event.clientX, y: event.clientY });
      }}
      onKeyDown={sort ? (event) => sort.keyMove(event, threadId) : undefined}
      onPointerDown={(event) => {
        if (isCommittedPrimaryPress(event) && mainRef.current?.contains(event.target as Node))
          taskAhead(hostClient).press(threadId, event.pointerType);
        sort?.press(event, threadId);
      }}
      onPointerEnter={(event) => {
        highlight.set({ placeKey: null, threadId, threadIds: [] });
        if (!open && !editing && !event.buttons)
          taskAhead(hostClient).near(threadId, event.pointerType);
      }}
      onPointerLeave={() => {
        highlight.set(null);
        taskAhead(hostClient).away();
      }}
    >
      {editing ? (
        <ThreadTitleEditor
          hostClient={hostClient}
          threadId={threadId}
          title={row.title}
          onClose={() => {
            setEditing(false);
            requestAnimationFrame(() => mainRef.current?.focus());
          }}
        />
      ) : (
        <Link
          {...(arranging ? {} : hold)}
          aria-current={open ? "page" : undefined}
          aria-label={label}
          className="side-task__main"
          // A press and a pull moves the row in the list, never drags the link out of it.
          draggable={sort ? false : undefined}
          onBlur={() => highlight.set(null)}
          onClick={(event) => {
            onNavigate();
            openConversationRow(
              event,
              onOpenConversation,
              path,
              asking && askId ? { focusRequest: askId } : undefined,
            );
          }}
          onKeyDown={(event) => {
            if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
              event.preventDefault();
              const box = event.currentTarget.getBoundingClientRect();
              setMenuAt({ x: box.left, y: box.bottom });
            }
          }}
          onFocus={() => highlight.set({ placeKey: null, threadId, threadIds: [] })}
          ref={mainRef}
          title={[row.title, asking ? ask : null, reminder].filter(Boolean).join("\n")}
          to={conversationHref(path)}
        >
          {chat ? (
            <ContactAvatar size={20} mark={taskMark(row)} name={row.title} />
          ) : (
            <TaskMark size={20} mark={taskMark(row)} quiet={quiet} />
          )}
          <span className="side-task__text">
            <span className="side-task__title">{row.title}</span>
            <TaskOriginLine parts={origin} />
            {work ? <span className="side-task__work">{work}</span> : null}
            {reminder ? <span className="side-task__work">{reminder}</span> : null}
          </span>
          {unsent ? <UnsentMark /> : null}
          {settled && !row.unread && !row.done ? <ChatSign chat={chat} /> : null}
          {/* A limit passes by itself: the work waits, it did not break. */}
          <TaskState
            sidebar
            state={limit ? "waiting" : tone}
            unread={row.unread}
            failureSeen={row.failureSeen}
          />
        </Link>
      )}
      {changingIcon && mainRef.current ? (
        <TaskIconEditor
          anchor={mainRef.current}
          hostClient={hostClient}
          threadId={threadId}
          onClose={() => setChangingIcon(false)}
        />
      ) : null}
      {namingGroup && mainRef.current ? (
        <TaskGroupNamer
          action="Create group"
          anchor={mainRef.current}
          below
          onClose={() => setNamingGroup(false)}
          onName={(name) => onNewGroup(name, threadId)}
        />
      ) : null}
      {menuAt && reminderOpen && mainRef.current ? (
        <TaskReminderPopover
          anchor={mainRef.current}
          at={menuAt}
          onClose={() => {
            setMenuAt(null);
            setReminderOpen(false);
          }}
          onRemind={(until) => change(remindTask(hostClient, threadId, until), "set this reminder")}
        />
      ) : null}
      {menuAt && mainRef.current && !reminderOpen ? (
        <Popover
          anchor={mainRef.current}
          at={menuAt}
          returnFocusTo={menuAt.trigger ?? null}
          label="Task actions"
          onClose={() => setMenuAt(null)}
        >
          {endsChat ? null : doneItem}
          {!row.done && !chat ? (
            <button
              // A press already underway must never wake a newly arrived reminder.
              key={row.snoozedUntil ?? "remind"}
              ref={keepReminderMenuFocus}
              className="picker__row"
              role="menuitem"
              type="button"
              onClick={() =>
                row.snoozedUntil
                  ? change(remindTask(hostClient, threadId, null), "wake this task")
                  : setReminderOpen(true)
              }
            >
              {row.snoozedUntil ? "Wake now" : "Remind me…"}
            </button>
          ) : null}
          {!row.unread ? (
            <button
              className="picker__row"
              role="menuitem"
              type="button"
              onClick={() => change(markTaskUnread(hostClient, threadId), "mark this task unread")}
            >
              Mark unread
            </button>
          ) : null}
          {placeable ? (
            <button
              className="picker__row"
              role="menuitem"
              data-action={pinned ? "unpin" : "pin"}
              type="button"
              onClick={() => {
                setMenuAt(null);
                // Pinned goes to the top of Pinned; unpinned, to the top of its group or the rest.
                onPlace?.(threadId, { pinned: !pinned, after: null });
              }}
            >
              {pinned ? "Unpin" : "Pin"}
            </button>
          ) : null}
          {placeable ? (
            <TaskGroupMenuRow
              groupId={row.groupId}
              hostClient={hostClient}
              onMove={(groupId) => {
                setMenuAt(null);
                // A Pinned task leaves Pinned for the group the person sends it to, atop it.
                if (pinned || groupId !== row.groupId)
                  onPlace?.(
                    threadId,
                    groupId === null
                      ? taskOutOfGroup(taskList(hostClient.getSnapshot()), row.groupId)
                      : { pinned: false, groupId, after: null },
                  );
              }}
              onNewGroup={() => {
                setMenuAt(null);
                setNamingGroup(true);
              }}
            />
          ) : null}
          <button
            className="picker__row"
            role="menuitem"
            data-action="rename"
            type="button"
            onClick={() => {
              setMenuAt(null);
              setEditing(true);
            }}
          >
            Rename…
          </button>
          <button
            className="picker__row"
            role="menuitem"
            data-action="change-icon"
            type="button"
            onClick={() => {
              setMenuAt(null);
              setChangingIcon(true);
            }}
          >
            Change icon…
          </button>
          {onArrange && placeable ? (
            <button
              className="picker__row"
              role="menuitem"
              type="button"
              onClick={() => {
                setMenuAt(null);
                onArrange();
              }}
            >
              Arrange tasks…
            </button>
          ) : null}
          {moves
            ? ([-1, 1] as const).map((direction) => {
                const step = taskStep(moves, threadId, direction);
                return (
                  <button
                    key={direction}
                    className="picker__row"
                    role="menuitem"
                    type="button"
                    disabled={!step}
                    onClick={() => {
                      setMenuAt(null);
                      const placement = taskStep(
                        taskList(hostClient.getSnapshot()),
                        threadId,
                        direction,
                      );
                      if (!placement || !onPlace) return;
                      announce(`${row.title} moved ${direction < 0 ? "up" : "down"}`);
                      onPlace(threadId, placement);
                    }}
                  >
                    {direction < 0 ? "Move up" : "Move down"}
                  </button>
                );
              })
            : null}
          {unsent ? (
            <button
              className="picker__row"
              role="menuitem"
              type="button"
              onClick={() => {
                setMenuAt(null);
                onDiscardDraft({ kind: "thread", threadId });
              }}
            >
              Discard draft
            </button>
          ) : null}
          {endsChat ? doneItem : null}
        </Popover>
      ) : null}
      {arranging && placeable ? (
        <TaskMoveHandle name={row.title} open={setMenuAt} />
      ) : row.canBeDone && (row.done || !chat) ? (
        // Turning a chat off is never a slip of the pointer away: its menu has it.
        <button
          aria-label={`${row.done ? "Reopen" : "Mark Done"}: ${row.title}`}
          className="side-row-action"
          onClick={() => onSetDone(threadId, !row.done)}
          title={row.done ? "Reopen" : "Mark Done"}
          type="button"
        >
          <Icon name={row.done ? "undo" : "check"} />
        </button>
      ) : null}
    </li>
  );
}, sameTaskRowItemProps);

/** A snapshot that changes nothing this row says, a reply streaming elsewhere, leaves it undrawn. */
function sameTaskRowItemProps(left: TaskRowItemProps, right: TaskRowItemProps): boolean {
  return (
    (Object.keys(right) as (keyof TaskRowItemProps)[]).every(
      (key) => key === "row" || left[key] === right[key],
    ) && sameTaskRow(left.row, right.row)
  );
}

/* ---- Tabs ---- */

type TabRowProps = Omit<Parameters<typeof TabRow>[0], "badge" | "place" | "device"> & {
  /** Two or more identities are in use: site icons wear profile badges. */
  readonly badges: boolean;
  readonly placeKey: string;
  /** Devices the list names beside a title, by machine. */
  readonly elsewhere: ReadonlyMap<string, DeviceElsewhere>;
};

/** A tab row reads its own tab, so one tab's title or state repaints only it. */
const TabRowItem = memo(function TabRowItem({
  badges,
  elsewhere,
  placeKey,
  ...props
}: TabRowProps) {
  const live = usePlace(props.hostClient, placeKey);
  // Until the drop the list stands as it was: a tab closed elsewhere keeps its row, as it last
  // was, while a row is lifted, and leaves the list with the drop.
  const last = useRef(live);
  if (live) last.current = live;
  const place = live ?? (props.sort?.held() ? last.current : undefined);
  const occupantIds = useMemo(() => (place ? occupantThreadIds(place.occupants) : []), [place]);
  const directory = useOccupantDirectory(props.directory, occupantIds);
  if (!place) return null;
  const device = place.kind === "phone" ? null : (elsewhere.get(place.device.machineId) ?? null);
  return (
    <TabRow
      {...props}
      badge={badges ? place.identity : null}
      sort={props.sort}
      device={device}
      directory={directory}
      place={place}
    />
  );
});

const TabRow = memo(function TabRow({
  sort,
  active,
  badge,
  groupColor,
  onEditGroup,
  device,
  directory,
  hereId,
  highlight,
  hostClient,
  index,
  onOpen,
  onOpenMark,
  pin,
  place,
  presentation,
}: {
  /** Drag-and-drop and ⌘↑/⌘↓, for a saved web tab. */
  readonly sort: RowSortHandle | null;
  readonly groupColor?: TabGroupColor | undefined;
  readonly onEditGroup: (id: string | null) => void;
  /** The place in the middle: it wears the place card's material. */
  readonly active: boolean;
  /** The profile badge on the site's icon, when two or more identities are in use. */
  readonly badge: PlaceItem["identity"];
  /** The device it runs on, beside its title, while the list names devices. */
  readonly device: DeviceElsewhere | null;
  readonly directory: TaskDirectory;
  /** The device this window is on, which the row's words never name. */
  readonly hereId: string | null;
  readonly highlight: WorkspaceState["highlight"];
  readonly hostClient: HostClient;
  readonly index: number;
  readonly onOpen: (place: PlaceItem) => void;
  readonly onOpenMark: (place: PlaceItem, owner: WorkOwner) => void;
  /**
   * Drawn as a pin: a tile with the site's icon, which nothing a stray click reaches closes.
   * Dimmed while a filter leaves it out.
   */
  readonly pin?: "pin" | "pin-dimmed" | undefined;
  readonly place: PlaceItem;
  /** Who the tab browses as, in words, for its name and tooltip. */
  readonly presentation: BrowserPresentation | null;
}) {
  const occupantIds = useMemo(() => occupantThreadIds(place.occupants), [place.occupants]);
  const markPlaces = useMemo(() => [place.key], [place.key]);
  const placeKey = place.key;
  const matches = useCallback(
    (value: Highlight) =>
      value.placeKey === placeKey ||
      (value.threadId !== null && occupantIds.includes(value.threadId)),
    [occupantIds, placeKey],
  );
  const lit = useHighlightMatch(highlight, matches);
  const requestClose = useTabCloser();
  const [menuAt, setMenuAt] = useState<{ readonly x: number; readonly y: number } | null>(null);
  const hold = useRowHold(setMenuAt);
  const mainRef = useRef<HTMLButtonElement | null>(null);
  // The place the person just put in the middle is never out of sight in the list.
  useEffect(() => {
    if (active && mainRef.current) revealInList(mainRef.current.closest("li") ?? mainRef.current);
  }, [active]);
  const fallbackRef = useRef(() => neighbourRow(index));
  // The tab in the middle leaving hands the middle to its successor: focus follows it there.
  fallbackRef.current = () => (active ? activeRow() : null) ?? neighbourRow(index);
  useFocusRescue(mainRef, fallbackRef);
  const unavailable = place.availability === "unavailable";
  const activity = usePlaceActivity(hostClient, placeKey);
  const occupants = useMemo(
    () => actingOccupants(place.occupants, activity),
    [place.occupants, activity],
  );
  const site = place.site ? browserSiteLabel(place.site) : null;
  // A phone's row is its name already.
  const elsewhere =
    place.kind !== "phone" && place.device.machineId !== hereId ? place.device.name : null;
  // The whole destination in words, label or not: "Q4 numbers – Notion — Work · Mac mini · Offline".
  const where =
    [
      presentation ? browserWords(presentation, hereId) : elsewhere,
      // Marked though it is this device (not the main computer): the label overrides the mark's name.
      device?.id === hereId ? device.name : null,
      place.unavailableReason,
      device && !device.online && !place.unavailableReason ? "Offline" : null,
    ]
      .filter(Boolean)
      .join(" · ") || null;
  const tip = where ? `${place.title} — ${where}` : place.title;
  const working = usePinWorking(hostClient, placeKey, occupants);
  const label = [tip, place.asleep ? "asleep" : null, pin && working ? "an agent is working" : null]
    .filter(Boolean)
    .join(", ");
  const classes = [
    "side-tab",
    pin ? "side-tab--pin" : "",
    pin === "pin-dimmed" ? "is-dimmed" : "",
    groupColor ? "side-tab--grouped" : "",
    active ? "is-active" : "",
    lit ? "is-match" : "",
    unavailable ? "is-unavailable" : "",
    place.asleep ? "is-asleep" : "",
  ];
  return (
    <li
      className={classes.filter(Boolean).join(" ")}
      style={groupColor ? tabGroupStyle(groupColor) : undefined}
      data-kind={place.kind}
      data-motion-key={placeKey}
      data-place-key={placeKey}
      data-row-index={index}
      data-voice-row={voiceRowKey({ kind: "place", destination: place.destination })}
      // The wheel button closes a tab, as on a browser's tab strip, and never starts autoscroll.
      onAuxClick={(event) => {
        if (event.button === 1 && !pin) requestClose(place);
      }}
      {...hold}
      onContextMenu={(event) => {
        event.preventDefault();
        setMenuAt({ x: event.clientX, y: event.clientY });
      }}
      onMouseDown={(event) => {
        if (event.button === 1) event.preventDefault();
      }}
      onKeyDown={sort ? (event) => sort.keyMove(event, placeKey) : undefined}
      onPointerDown={(event) => {
        sort?.press(event, placeKey);
        hold.onPointerDown(event);
      }}
      onPointerEnter={() => highlight.set({ placeKey, threadId: null, threadIds: occupantIds })}
      onPointerLeave={() => highlight.set(null)}
    >
      <button
        aria-current={active ? "true" : undefined}
        aria-haspopup="menu"
        aria-label={label}
        className="side-tab__main"
        data-tip={tip}
        onBlur={() => highlight.set(null)}
        onClick={() => onOpen(place)}
        onFocus={() => highlight.set({ placeKey, threadId: null, threadIds: occupantIds })}
        onMouseDown={(event) => {
          if (active) keepKeyboardOnPress(event, place.key);
        }}
        onPointerDown={(event) => {
          if (!active && !unavailable && !place.asleep && isCommittedPrimaryPress(event))
            preopenHostedTab(hostClient, place.key);
        }}
        onKeyDown={(event) => {
          if (!(event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))) return;
          event.preventDefault();
          const box = event.currentTarget.getBoundingClientRect();
          setMenuAt({ x: box.left + 12, y: box.bottom });
        }}
        ref={mainRef}
        title={site && site !== place.title ? `${tip}\n${site}` : tip}
        type="button"
      >
        <span aria-hidden className="place-mark-badged">
          <PlaceMark hostClient={hostClient} icon={place.icon} />
          {badge ? (
            <span className="pbadge">
              <ProfileAvatar identity={badge} size={14} />
            </span>
          ) : null}
        </span>
        {pin ? (
          working ? (
            <span className="side-tab__state">
              <TaskState state="working" />
            </span>
          ) : null
        ) : (
          <>
            <span className="side-tab__title">{place.title}</span>
            {device ? <DeviceLabel className="side-tab__device" device={device} iconOnly /> : null}
          </>
        )}
      </button>
      {pin ? (
        <PinCloseOutcome tabId={place.key} />
      ) : (
        <>
          <OccupantMarks
            className="side-tab__marks"
            directory={directory}
            fallbackFocus={() =>
              mainRef.current?.isConnected ? mainRef.current : neighbourRow(index)
            }
            onOpen={(owner) => onOpenMark(place, owner)}
            occupants={occupants}
            placeTitle={place.title}
            places={markPlaces}
            size={16}
          />
          <CloseTabButton fallback={fallbackRef} place={place} />
          <TabCloseOutcome tabId={place.key} />
        </>
      )}
      {menuAt && mainRef.current ? (
        <TabMenu
          anchor={mainRef.current}
          at={menuAt}
          hostClient={hostClient}
          onEditGroup={onEditGroup}
          onClose={() => setMenuAt(null)}
          place={place}
          presentation={presentation}
        />
      ) : null}
    </li>
  );
});

/**
 * The tooltip a row's pointer gets, for the keyboard too: a focused row says
 * its whole destination beside the list. One for the whole sidebar.
 */
function RowTip({ root }: { readonly root: { readonly current: HTMLElement | null } }) {
  const native = useNativeBrowserLayer().live;
  const [tip, setTip] = useState<{
    readonly text: string;
    readonly left: number;
    readonly top: number;
  } | null>(null);
  useEffect(() => {
    const node = root.current;
    if (!node) return;
    const show = (event: FocusEvent) => {
      const target = event.target;
      const text = target instanceof HTMLElement ? target.dataset.tip : undefined;
      if (!text || !(target instanceof HTMLElement) || !target.matches(":focus-visible")) {
        setTip(null);
        return;
      }
      const box = target.getBoundingClientRect();
      const list = target.closest(".sidebar")?.getBoundingClientRect();
      setTip({ text, left: (list?.right ?? box.right) + 8, top: box.top + box.height / 2 });
    };
    const hide = () => setTip(null);
    node.addEventListener("focusin", show);
    node.addEventListener("focusout", hide);
    node.addEventListener("scroll", hide, true);
    return () => {
      node.removeEventListener("focusin", show);
      node.removeEventListener("focusout", hide);
      node.removeEventListener("scroll", hide, true);
    };
  }, [root]);
  return tip && !native ? (
    <WindowLayer>
      <div aria-hidden className="row-tip" style={{ left: tip.left, top: tip.top }}>
        {tip.text}
      </div>
    </WindowLayer>
  ) : null;
}

/** The row of the place in the middle now, the start page's (New tab, lit) included. */
function activeRow(): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    ".side-tab.is-active .side-tab__main, .side-new.is-active .side-new__main",
  );
}

/** The row that takes focus when the focused one leaves the list. */
function neighbourRow(index: number): HTMLElement | null {
  // The next tab, else the previous one, in the one list.
  const rows = [...document.querySelectorAll<HTMLElement>(".side-tab[data-place-key]")];
  const next =
    rows.find((row) => Number(row.dataset.rowIndex) >= index) ?? rows[rows.length - 1] ?? null;
  return (
    next?.querySelector<HTMLElement>(".side-tab__main") ??
    document.querySelector<HTMLElement>(".side-new__main")
  );
}

/** Why this tab is still here after a close, whichever control asked; nothing otherwise. */
const TabCloseOutcome = memo(function TabCloseOutcome({
  tabId,
}: {
  readonly tabId: PlaceItem["key"];
}) {
  const line = useTabCloseLine(tabId);
  return (
    <span className="side-tab__outcome">
      <RowSubtitle line={line} subtitle={null} />
    </span>
  );
});

/** The same for a pin, whose tile has no line to say it on. */
function PinCloseOutcome({ tabId }: { readonly tabId: PlaceItem["key"] }) {
  const line = useTabCloseLine(tabId);
  const popUps = usePopUps();
  const said = useRef<string | null>(null);
  useEffect(() => {
    if (!line || said.current === line.key) return;
    said.current = line.key;
    popUps.failed(line.text);
  }, [line, popUps]);
  return null;
}

/**
 * Takes exactly this tab off the list; it quits and stops nothing. Its row
 * leaves with it, so focus on it goes on to the neighbouring row.
 */
function CloseTabButton({
  fallback,
  place,
}: {
  readonly fallback: { readonly current: () => HTMLElement | null };
  readonly place: PlaceItem;
}) {
  const requestClose = useTabCloser();
  const ref = useRef<HTMLButtonElement | null>(null);
  useFocusRescue(ref, fallback);
  return (
    <button
      aria-label={`Close ${place.title}`}
      className="side-row-action side-tab__close"
      onClick={() => requestClose(place)}
      ref={ref}
      title="Close tab"
      type="button"
    >
      <Icon name="close" />
    </button>
  );
}

/** Every tab row and group header in layout order, as drag-and-drop sees them. */
function sortRowsOf(strip: TabStrip): SortRow[] {
  return strip.entries.flatMap((row): SortRow[] => {
    if (row.kind === "tab") return [{ kind: "tab", key: row.tabId, tabId: row.tabId, group: null }];
    const header = {
      kind: "group",
      key: row.group.groupId,
      groupId: row.group.groupId,
      color: row.group.color,
      collapsed: row.group.collapsed,
    } as const;
    return [
      header,
      ...(row.group.collapsed
        ? []
        : row.tabIds.map((tabId): SortRow => ({
            kind: "tab",
            key: tabId,
            tabId,
            group: { id: header.groupId, color: header.color },
          }))),
    ];
  });
}

/** The strip with only these tabs in its list; a group keeps its header while any member shows. */
function filterStrip(strip: TabStrip, shown: (tabId: TabId) => boolean): TabStrip {
  const entries = strip.entries.flatMap((row): TabStripEntry[] => {
    if (row.kind === "tab") return shown(row.tabId) ? [row] : [];
    const tabIds = row.tabIds.filter(shown);
    return tabIds.length ? [{ ...row, tabIds }] : [];
  });
  return stripOf(strip.pinned, entries);
}

function rowTitle(hostClient: HostClient, strip: TabStrip, row: SortRow): string {
  if (row.kind === "group") {
    const group = strip.entries.find(
      (entry) => entry.kind === "group" && entry.group.groupId === row.groupId,
    );
    return group?.kind === "group" ? group.group.name : "group";
  }
  return placeByKey(hostClient.getSnapshot(), row.key)?.title ?? "tab";
}
/** The tab list's saved web tabs and group headers, as drag-and-drop sees them. */
