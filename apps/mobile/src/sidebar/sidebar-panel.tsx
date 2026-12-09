import { noDrafts, sameDraftSummary } from "../client/thread-drafts.js";
import { useListScrolling } from "../lib/use-list-scrolling.js";
import { useShowsLive } from "../ui/connection-live.js";
import type { MobileClientState } from "../client/mobile-client.js";
import { presentClientIssue } from "@opensteer/client/feedback";
import Animated from "react-native-reanimated";
import { move } from "../ui/motion.js";
import { NeedsYouStrip } from "./needs-you-strip.js";
import { sidebarLines, usePhoneInterface, useSurfaceTree } from "../layout/phone-interface.js";
import { IconButton } from "./icon-button.js";
import { TreeActionsHost, type PhoneTreeScope } from "./phone-actions.js";
import {
  PhoneTreeView,
  SidebarBlocksContext,
  standardSidebar,
  type SidebarBlocks,
} from "./phone-tree.js";
import { useTaskOrigins } from "../threads/use-task-origins.js";
import { SavedTasks } from "./saved-tasks.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import {
  actingOccupants,
  personDoneTaskList,
  listedRowThreadId,
  placeByKey,
  quietlyMoved,
  quietSeenScope,
  sameTaskListSource,
  taskList,
  doneTime,
  taskTime,
  type DoneTaskList,
  type HostClient,
  type HostSnapshot,
  type TaskList,
  type TaskRow,
} from "@opensteer/client/host";
import { useSnapshotSelector, useTabStrip, useTabsSyncing } from "@opensteer/client/react";
import type { TabId } from "@opensteer/core";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type TextInstance,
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
import { sidebarBottom, sidebarTop } from "../layout.js";
import {
  color,
  material,
  controlFontScaleLimit,
  radius,
  space,
  touchTarget,
  type,
} from "../theme.js";
import {
  useHostUserId,
  useMobileClient,
  useMobileSelector,
  useSavedSurface,
} from "../ui/mobile-client-context.js";
import {
  setTaskDone,
  taskTextInset,
  TaskRowView,
  type TaskMenuItem,
  type TaskShelf,
} from "../threads/task-row.js";
import { useContentInsets } from "../ui/pane.js";
import { useRetainedScroll, type ScrollMemory } from "../ui/retained-scroll.js";
import { AppText, StatusDot } from "../ui/primitives.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";

/** A key for each Home's client, so what one Home's tree holds is never handed to another's. */
const clientKeys = new WeakMap<HostClient, number>();
let clients = 0;
function clientKey(hostClient: HostClient): number {
  let key = clientKeys.get(hostClient);
  if (key === undefined) clientKeys.set(hostClient, (key = ++clients));
  return key;
}

/** The places the sidebar has a row of its own for, besides its tasks. */
export type SidebarDestination = "Deployment" | "Tabs";

export interface SidebarActions {
  /** Closes the drawer and hands focus back to whatever opened it. */
  readonly close: () => void;
  /** The Home's own page: its devices, Apps, Automations and settings. */
  readonly onDeployment: () => void;
  /** Home: a new task's composer. */
  readonly onHome: () => void;
  /** Everything waiting on the reader, as its own list. */
  readonly onOpenNeedsYou: (deploymentId: string) => void;
  /** The agents connected to this Home, each with what it last did. */
  readonly onAgents: (deploymentId: string) => void;
  /** The Done page: every task in Done, newest Done first. */
  readonly onOpenDone: () => void;
  /** The sheet naming the tasks just moved to Done for the reader. */
  readonly onOpenQuietlyMoved: (deploymentId: string) => void;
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
  /** Settings, for a Home the phone cannot name yet. */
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
  readonly quietScope: string | null;
  readonly selectedRowId: string | null;
}

/**
 * The shelves the drawer last drew, kept by the shell: the drawer and the
 * docked column are separate panels, and a task
 * opened from one must keep its place in whichever shows next.
 */
export interface ShelfMemory {
  list: Pick<TaskList, "ready"> | null;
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
      sameTaskListSource(current.snapshot, snapshot) &&
      current.snapshot.user === snapshot.user
    ) {
      return current.model;
    }
    const selectedRowId = openThreadId === null ? null : listedRowThreadId(snapshot, openThreadId);
    const list = taskList(snapshot, {
      personTasksOnly: true,
      openThreadId: selectedRowId,
      previous: shelves.list,
    });
    const model = {
      done: personDoneTaskList(snapshot),
      list,
      loaded: snapshot.tasks !== null,
      quietScope: quietSeenScope(snapshot),
      selectedRowId,
    };
    cached.current = { model, snapshot, openThreadId };
    shelves.list = model.list;
    return model;
  }, [hostClient, openThreadId, shelves]);
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * Reads Done once a Host that keeps one is signed in; the Host client keeps it
 * current from then on.
 */
function useDoneList(hostClient: HostClient | null): void {
  useEffect(() => {
    if (hostClient === null) return;
    let asked = false;
    const ask = (): void => {
      const snapshot = hostClient.getSnapshot();
      if (asked || snapshot.quietTasksAvailable !== true || snapshot.session !== "authenticated")
        return;
      asked = true;
      void hostClient.loadDoneTasks().catch(() => undefined);
    };
    ask();
    return hostClient.subscribe(ask);
  }, [hostClient]);
}

/** The set of tasks with unsent replies changes only when a reply appears or clears. */
function useUnsentReplies(deploymentId: string | null, userId: string | null): ReadonlySet<string> {
  const { drafts } = useMobileClient();
  const source = useMemo(
    () => ({
      subscribe: (listener: () => void) => drafts.subscribeSummary(listener),
      getSnapshot: () => drafts.getSummaryVersion(),
    }),
    [drafts],
  );
  const read = useCallback(
    () =>
      deploymentId === null || userId === null
        ? noDrafts
        : drafts.readDraftSummary(deploymentId, userId),
    [deploymentId, drafts, userId],
  );
  return useSnapshotSelector(source, read, sameDraftSummary).threadIds;
}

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
  const mobile = useMobileSelector(
    selectMobile,
    (left, right) => left.account === right.account && sameFooterStatus(left.status, right.status),
  );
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
 * The drawer: Tabs as one row, the connected agents, then the tasks; below the
 * list, which Home this is, which opens its own page.
 *
 * Tasks is every open task — working, with anything waiting on the reader
 * first, then ready — until the Host moves it to Done, and Done's line.
 *
 * Only an attached Host of the Deployment underneath is read. While the
 * selection is moving to another one, or that Host has refused this phone,
 * the tasks are simply absent rather than showing the previous Host's tasks.
 */
export const SidebarPanel = memo(function SidebarPanel(props: {
  readonly actions: SidebarActions;
  /** How far an obstruction over this panel reaches in from its bottom edge. */
  readonly clearanceBottom: number;
  /** How far down an obstruction over this panel reaches, measured where it is drawn. */
  readonly clearanceTop: number;
  readonly deploymentId: string | null;
  readonly destination: SidebarDestination | null;
  /**
   * Beside the screens rather than over them: it is part of the screen, so it
   * neither isolates itself for a screen reader nor takes its focus.
   */
  readonly docked: boolean;
  /** Where the reader left the list, kept by the shell across the drawer and the column. */
  readonly scroll: ScrollMemory;
  readonly shelves: ShelfMemory;
  /** The task in front, marked as the one open. */
  readonly selectedThreadId: string | null;
  /** The conversation the reader is looking at, which may be drilled in under the selected task. */
  readonly viewedThreadId: string | null;
  readonly visible: boolean;
  readonly width: number;
}): ReactNode {
  const insets = useContentInsets();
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
  const savedTasks = useSavedSurface(deploymentId, "tasks");
  const model = useSidebarModel(
    savedTasks.source !== "saved" ? hostClient : null,
    selectedThreadId,
    props.shelves,
  );
  const rowWidth = Math.max(
    0,
    props.width -
      insets.left -
      (docked ? insets.right : 0) -
      (Platform.OS === "android" && !docked ? StyleSheet.hairlineWidth : 0) -
      2 * space[8],
  );
  const warmTask = useCallback(
    (threadId: string) => hostClient?.warmThreadCheckpoint?.(threadId),
    [hostClient],
  );
  const footer = useFooterIdentity(deploymentId, hostClient);
  const footerName = footer.person?.name ?? "Opensteer";
  const userId = useHostUserId(hostClient);
  const replies = useUnsentReplies(deploymentId, userId);
  const client = useMobileClient();
  const seen = useSyncExternalStore(
    client.quietSeen.subscribe,
    client.quietSeen.getSnapshot,
    client.quietSeen.getSnapshot,
  );
  useDoneList(hostClient);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [earlierFailed, setEarlierFailed] = useState(false);
  const heading = useRef<TextInstance>(null);
  const retained = useRetainedScroll(props.scroll);
  const scrolling = useListScrolling();
  const { onScrollEndDrag: rememberDrag, onMomentumScrollEnd: rememberFling } = retained;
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
  const viewed = useRef(props.viewedThreadId);
  viewed.current = props.viewedThreadId;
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
    [actions, hostClient, openTask],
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
  const openNeedsYou = useCallback(() => {
    if (hostClient === null || deploymentId === null) return;
    actions.onOpenNeedsYou(deploymentId);
  }, [actions, deploymentId, hostClient]);
  // The Thread in front has its draft in front of the reader already.
  const unsentReply = (threadId: string): boolean =>
    threadId !== selectedRowId && replies.has(threadId);
  // Times are read as the list draws, so a row that has not changed still ages.
  const now = Date.now();
  const list = model?.list ?? null;
  const shown = useMemo(() => (list === null ? [] : [...list.working, ...list.ready]), [list]);
  const origins = useTaskOrigins(
    hostClient,
    shown.some((row) => row.originConnectionId !== undefined),
  );
  const doneCount = model?.done?.total ?? list?.done.length ?? 0;
  const moved =
    model === null || seen === null || model.quietScope === null
      ? []
      : quietlyMoved(model.done, seen[model.quietScope] ?? null, now);

  // The body's blocks, the same in the standard order and in a tree. Needs you, Tasks, Done and a
  // single task wait for the Host's first page of tasks.
  const loaded =
    model !== null && list !== null && deploymentId !== null && model.loaded
      ? { deploymentId, list }
      : null;
  const taskRow = (
    task: TaskRow,
    shelf: TaskShelf,
    nested: boolean,
    menu?: readonly TaskMenuItem[],
  ): ReactNode => (
    <TaskRowView
      ask={task.tone === "needs-you" ? task.line : null}
      drafted={unsentReply(task.threadId)}
      hostClient={hostClient}
      live={live}
      menu={menu}
      onOpen={openTask}
      onPressIn={warmTask}
      origin={origins.get(task.originConnectionId ?? "")}
      onSetDone={moveTask}
      row={task}
      rowWidth={nested ? undefined : rowWidth}
      selected={task.threadId === selectedRowId}
      shelf={shelf}
      time={shelf === "done" ? doneTime(task, now) : taskTime(task, now)}
    />
  );
  const blocks: SidebarBlocks = {
    tabs:
      deploymentId === null ? null : hostClient === null ? (
        <DestinationRow
          accessibilityHint="Opens Tabs"
          current={destination === "Tabs"}
          icon="rectangle.on.rectangle"
          label="Tabs"
          onPress={actions.onTabs}
        />
      ) : (
        <TabsRow
          current={destination === "Tabs"}
          hostClient={hostClient}
          onPress={actions.onTabs}
        />
      ),
    needsYou:
      loaded === null || hostClient === null ? null : (
        <NeedsYouStrip client={hostClient} onOpen={openNeedsYou} />
      ),
    tasks: (exclude, nested) => {
      if (loaded === null) return null;
      const rows =
        exclude === undefined ? shown : shown.filter((task) => !exclude.includes(task.threadId));
      return (
        <>
          <TasksHead />
          {rows.length === 0 ? (
            <AppText role="caption" style={styles.empty} tone="muted">
              {doneCount === 0 && !loaded.list.hasMore
                ? "Ask your agent for something and it shows up here while it works."
                : "You’re all caught up."}
            </AppText>
          ) : (
            rows.map((task) => (
              <Animated.View key={task.threadId} layout={move}>
                {taskRow(task, "open", nested)}
              </Animated.View>
            ))
          )}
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
                <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" tone="muted">
                  Show more
                </AppText>
              )}
            </Pressable>
          )}
          {earlierFailed ? (
            <AppText role="caption" style={styles.empty} tone="muted">
              {presentClientIssue({ code: "read-failed", resource: "earlier tasks" }).title}
            </AppText>
          ) : null}
        </>
      );
    },
    done:
      loaded === null || (doneCount === 0 && moved.length === 0) ? null : (
        <DoneLine
          count={doneCount}
          moved={moved.length}
          onOpen={actions.onOpenDone}
          onOpenMoved={() => actions.onOpenQuietlyMoved(loaded.deploymentId)}
        />
      ),
    task: (threadId, title, menu, nested) => {
      if (loaded === null) return null;
      const open = shown.find((task) => task.threadId === threadId);
      // Done as the Done page holds it, on a Home that keeps one; else as the list does.
      const done =
        open === undefined
          ? (model?.done?.rows ?? loaded.list.done).find((row) => row.threadId === threadId)
          : undefined;
      const task = open ?? done;
      if (task === undefined) return null;
      return taskRow(
        title === undefined ? task : { ...task, title },
        open === undefined ? "done" : "open",
        nested,
        menu,
      );
    },
  };

  return (
    <View
      accessibilityElementsHidden={!visible}
      importantForAccessibility={visible ? "yes" : "no-hide-descendants"}
      onAccessibilityEscape={docked ? undefined : actions.close}
      style={[
        styles.panel,
        docked && styles.docked,
        {
          paddingLeft: insets.left,
          paddingRight: docked ? insets.right : 0,
          paddingTop: sidebarTop(insets.top, props.clearanceTop, Platform.OS === "ios"),
        },
      ]}
    >
      <View style={styles.head}>
        <Text
          accessibilityRole="header"
          maxFontSizeMultiplier={controlFontScaleLimit}
          ref={heading}
          style={[type.title, styles.brand]}
        >
          Opensteer
        </Text>
        {deploymentId === null ? null : (
          <>
            <IconButton icon="link" label="Agents" onPress={() => actions.onAgents(deploymentId)} />
            <IconButton icon="magnifyingglass" label="Search tasks" onPress={actions.onSearch} />
            <IconButton icon="square.and.pencil" label="New task" onPress={actions.onHome} />
          </>
        )}
      </View>
      <ScrollView
        contentContainerStyle={styles.content}
        onContentSizeChange={retained.onContentSizeChange}
        onLayout={retained.onLayout}
        onMomentumScrollEnd={onMomentumScrollEnd}
        onScroll={scrolling.onScroll}
        onScrollBeginDrag={scrolling.onScrollBeginDrag}
        onScrollEndDrag={onScrollEndDrag}
        onTouchCancel={scrolling.onTouchCancel}
        scrollEventThrottle={16}
        ref={retained.ref}
        refreshControl={
          sidebar === null ? undefined : (
            <RefreshControl onRefresh={pull} refreshing={pulling} tintColor={color.muted} />
          )
        }
        showsVerticalScrollIndicator={false}
        style={styles.scroll}
      >
        {savedTasks.source === "saved" ? (
          <SavedTasks tasks={savedTasks.content} capturedAt={savedTasks.capturedAt} />
        ) : null}
        {model !== null && !model.loaded ? (
          <View style={styles.loading}>
            <PlaceholderRows />
          </View>
        ) : null}
        <SidebarBlocksContext value={blocks}>
          {tree === null || scope === null ? (
            <PhoneTreeView nodes={standardSidebar} />
          ) : (
            // Another Home or plugin draws a tree of its own, from nothing of this one's.
            <TreeActionsHost key={`${clientKey(scope.hostClient)}:${scope.pluginId}`} scope={scope}>
              <PhoneTreeView nodes={tree} />
            </TreeActionsHost>
          )}
        </SidebarBlocksContext>
        {treeLine === null ? null : (
          <AppText role="caption" style={styles.line} tone="muted">
            {treeLine}
          </AppText>
        )}
      </ScrollView>

      <View
        style={[
          styles.footer,
          {
            paddingBottom: sidebarBottom(
              insets.bottom,
              props.clearanceBottom,
              Platform.OS === "ios",
            ),
          },
        ]}
      >
        {deploymentId === null ? (
          <DestinationRow
            accessibilityHint="Opens Settings"
            current={false}
            icon="gearshape"
            label="Settings"
            onPress={actions.onSettings}
          />
        ) : (
          // Who is signed in, with a status word only when something is wrong; opens Account.
          <Pressable
            accessibilityHint="Opens Account"
            accessibilityLabel={
              footer.status === null ? footerName : `${footerName}, ${footer.status.label}`
            }
            accessibilityRole="button"
            accessibilityState={{ selected: destination === "Deployment" }}
            onPress={actions.onDeployment}
            style={({ pressed }) => [
              styles.deployment,
              destination === "Deployment" && styles.current,
              pressed && styles.pressed,
            ]}
          >
            {footer.person === null ? (
              <AgentOrb size={28} />
            ) : (
              <PersonAvatar person={footer.person} size={28} />
            )}
            <View style={styles.statusLine}>
              <AppText
                maxFontSizeMultiplier={controlFontScaleLimit}
                numberOfLines={1}
                role="secondaryMedium"
                style={styles.deploymentName}
              >
                {footerName}
              </AppText>
              {footer.status === null ? null : (
                <>
                  <StatusDot live={footer.status.live === true} tone={footer.status.tone} />
                  <AppText
                    maxFontSizeMultiplier={controlFontScaleLimit}
                    numberOfLines={1}
                    role="caption"
                    tone="muted"
                  >
                    {footer.status.label}
                  </AppText>
                </>
              )}
            </View>
            <Symbol name="chevron.right" size={13} tint={color.muted} weight="semibold" />
          </Pressable>
        )}
      </View>
    </View>
  );
});

/** "Tasks": what needs the reader sits above it, in its own row. */
function TasksHead(): ReactNode {
  return (
    <View accessibilityRole="header" style={styles.groupHead}>
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        role="caption"
        style={[styles.groupTitle, styles.grow]}
        tone="muted"
      >
        Tasks
      </AppText>
    </View>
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
    <View style={[styles.shelf, pressed && styles.pressed]}>
      <Pressable
        accessibilityLabel={`Done, ${props.count} ${props.count === 1 ? "task" : "tasks"}`}
        accessibilityRole="button"
        style={styles.shelfOpen}
        {...press}
      >
        <View style={styles.shelfMark}>
          <Symbol name="checkmark.circle" size={15} tint={color.muted} />
        </View>
        <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="secondary" tone="muted">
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
        style={styles.shelfCount}
        {...press}
      >
        <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" style={styles.count}>
          {String(props.count)}
        </AppText>
      </Pressable>
    </View>
  );
}

/** Open tabs an agent is acting in right now, read as each tab's acting dot reads it. */
function useTabsAtWork(hostClient: HostClient, tabIds: readonly TabId[]): number {
  const subscribe = useCallback(
    (listener: () => void) => {
      const releases = [
        hostClient.getSnapshot().tabs.subscribe(listener),
        ...tabIds.map((tabId) => hostClient.subscribePlaceActivity(tabId, listener)),
      ];
      return () => {
        for (const release of releases) release();
      };
    },
    [hostClient, tabIds],
  );
  const read = useCallback(() => {
    const snapshot = hostClient.getSnapshot();
    return tabIds.filter((tabId) => {
      const place = placeByKey(snapshot, tabId);
      return (
        place !== undefined &&
        actingOccupants(place.occupants, hostClient.placeActivity(tabId)).some(
          (occupant) => occupant.acting,
        )
      );
    }).length;
  }, [hostClient, tabIds]);
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * Tabs, as one row: how many are open and, while any agent acts in one, how
 * many. It opens Tabs, where each is listed.
 */
const TabsRow = memo(function TabsRow(props: {
  readonly current: boolean;
  readonly hostClient: HostClient;
  readonly onPress: () => void;
}): ReactNode {
  const order = useTabStrip(props.hostClient).ordered;
  // Before the first list arrives, no count is a claim worth making.
  const syncing = useTabsSyncing(props.hostClient) && order.length === 0;
  const working = useTabsAtWork(props.hostClient, order);
  const count = syncing ? null : order.length;
  const detail = working === 0 ? null : `${working} with agents working`;
  return (
    <DestinationRow
      accessibilityHint="Opens Tabs"
      accessibilityLabel={[
        count === null ? "Tabs" : `Tabs, ${count} open`,
        ...(detail === null ? [] : [detail]),
      ].join(", ")}
      count={count}
      current={props.current}
      detail={
        detail === null ? null : (
          <View style={styles.detailLine}>
            <ActingDot grouped />
            <AppText
              maxFontSizeMultiplier={controlFontScaleLimit}
              numberOfLines={1}
              role="caption"
              style={styles.grow}
              tone="muted"
            >
              {detail}
            </AppText>
          </View>
        )
      }
      icon="rectangle.on.rectangle"
      label="Tabs"
      onPress={props.onPress}
    />
  );
});

/**
 * One place to go, with a disclosure chevron at its end. The current one is
 * filled, bold and announced as selected, so which it is does not rest on
 * colour alone.
 */
function DestinationRow(props: {
  readonly accessibilityHint: string;
  readonly accessibilityLabel?: string;
  /** How many the place holds, before the chevron. */
  readonly count?: number | null;
  readonly current: boolean;
  /** A second line under the label. */
  readonly detail?: ReactNode;
  readonly icon: SFSymbolName;
  readonly label: string;
  readonly onPress: () => void;
}): ReactNode {
  const count = props.count ?? null;
  return (
    <Pressable
      accessibilityHint={props.accessibilityHint}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityRole="button"
      accessibilityState={{ selected: props.current }}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.destination,
        props.current && styles.current,
        pressed && styles.pressed,
      ]}
    >
      <View style={styles.destinationMark}>
        <Symbol
          name={props.icon}
          size={18}
          tint={props.current ? color.ember : color.muted}
          weight={props.current ? "semibold" : "regular"}
        />
      </View>
      <View style={styles.destinationText}>
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="secondary"
          style={props.current ? styles.currentLabel : styles.destinationLabel}
        >
          {props.label}
        </AppText>
        {props.detail}
      </View>
      {count === null ? null : (
        <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" style={styles.count}>
          {String(count)}
        </AppText>
      )}
      <Symbol name="chevron.right" size={13} tint={color.muted} weight="semibold" />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  grow: { flex: 1 },
  brand: { color: color.text, flex: 1 },
  content: { paddingBottom: space[16], paddingHorizontal: space[8] },
  count: { color: color.mutedDim, fontVariant: ["tabular-nums"] },
  current: { ...material.selected },
  currentLabel: { color: color.text, fontWeight: "600" },
  deployment: {
    borderColor: "transparent",
    borderWidth: 1,
    alignItems: "center",
    borderRadius: radius.md,
    flexDirection: "row",
    gap: space[12],
    minHeight: touchTarget,
    paddingHorizontal: space[12] - 1,
  },
  deploymentName: { flexShrink: 1 },
  destination: {
    borderColor: "transparent",
    borderWidth: 1,
    cursor: "pointer",
    alignItems: "center",
    borderRadius: radius.md,
    flexDirection: "row",
    gap: space[12],
    minHeight: touchTarget,
    paddingHorizontal: space[12] - 1,
    paddingVertical: space[4],
  },
  destinationLabel: { color: color.textSoft },
  // The places to go share the task rows' mark column, so every label lines up.
  destinationMark: { alignItems: "center", width: taskTextInset - space[12] * 2 },
  destinationText: { flex: 1, minWidth: 0 },
  detailLine: { alignItems: "center", flexDirection: "row", gap: space[6] },
  empty: { paddingBottom: space[6], paddingHorizontal: space[12], paddingTop: space[12] },
  footer: {
    borderColor: color.line,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: space[2],
    paddingHorizontal: space[8],
    paddingTop: space[6],
  },
  groupHead: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[6],
    paddingBottom: space[4],
    paddingHorizontal: space[12],
    paddingTop: space[16],
  },
  groupTitle: { fontWeight: "600" },
  line: { paddingBottom: space[6], paddingHorizontal: space[12], paddingTop: space[4] },
  head: {
    alignItems: "center",
    flexDirection: "row",
    minHeight: touchTarget,
    paddingBottom: space[4],
    paddingLeft: space[20],
    paddingRight: space[8],
  },
  loading: { paddingHorizontal: space[12], paddingVertical: space[12] },
  more: {
    cursor: "pointer",
    alignItems: "flex-start",
    borderRadius: radius.md,
    justifyContent: "center",
    minHeight: touchTarget,
    paddingLeft: taskTextInset,
  },
  // Its own ground a step above the page. Where it is laid over the screen
  // (Android) its trailing corners are rounded, so it reads as a surface on
  // top rather than a second screen; where the screen slides aside to show it
  // (iOS) the screen's own edge is its boundary.
  panel: {
    backgroundColor: color.surfaceElevated,
    flex: 1,
    overflow: "hidden",
    ...Platform.select({
      android: {
        borderBottomRightRadius: radius.xxl,
        borderColor: color.lineStrong,
        borderRightWidth: StyleSheet.hairlineWidth,
        borderTopRightRadius: radius.xxl,
      },
    }),
  },
  // Docked, it is a column of the screen: square, and on the screen's own ground.
  docked: { backgroundColor: color.background, borderRadius: 0, borderRightWidth: 0 },
  pressed: { ...material.quiet },
  scroll: { flex: 1 },
  moved: {
    backgroundColor: color.emberWash,
    borderRadius: radius.full,
    paddingHorizontal: space[6],
    paddingVertical: 1,
  },
  movedPressed: { backgroundColor: color.emberLine },
  movedText: { color: color.ember, fontVariant: ["tabular-nums"], fontWeight: "600" },
  shelf: {
    ...material.plate,
    alignItems: "center",
    borderRadius: radius.md,
    flexDirection: "row",
    gap: space[8],
    marginTop: space[8],
    minHeight: Platform.OS === "android" ? 48 : touchTarget,
  },
  shelfCount: {
    alignSelf: "stretch",
    cursor: "pointer",
    justifyContent: "center",
    paddingRight: space[12] - 1,
  },
  shelfMark: { alignItems: "center", width: taskTextInset - space[12] * 2 },
  shelfOpen: {
    alignItems: "center",
    alignSelf: "stretch",
    cursor: "pointer",
    flex: 1,
    flexDirection: "row",
    gap: space[12],
    paddingLeft: space[12] - 1,
  },
  statusLine: { alignItems: "center", flex: 1, flexDirection: "row", gap: space[6], minWidth: 0 },
});
