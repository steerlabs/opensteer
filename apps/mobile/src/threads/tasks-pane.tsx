import { useWorkspaceItems } from "../voice/workspace-items.js";
import { presentClientIssue } from "@opensteer/client/feedback";
import Animated from "react-native-reanimated";
import { move } from "../ui/motion.js";
import {
  doneDays,
  doneTaskList,
  doneTime,
  filterThreads,
  mainDoneTasks,
  taskAttention,
  taskList,
  tasksArrangeable,
  taskTime,
  type HostClient,
  type TaskRow,
} from "@opensteer/client/host";
import {
  useTaskSearch,
  type TaskMessageMatch,
  useClientConnection,
  useHostSnapshot,
  useVoiceOn,
} from "@opensteer/client/react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  StyleSheet,
  View,
  type ListRenderItemInfo,
} from "react-native";
import { useSafeAreaFrame } from "react-native-safe-area-context";
import { useListScrolling } from "../lib/use-list-scrolling.js";
import { color, groupIndent, radius, space, touchTarget } from "../theme.js";
import { refreshNow, useShowsLive } from "../ui/connection-live.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import { AppText, SectionLabel } from "../ui/primitives.js";
import { useListContentInsets } from "../ui/screen.js";
import { useTaskOrigins } from "./use-task-origins.js";
import { Symbol } from "../ui/symbol.js";
import { setTaskDone, TaskRowView, taskTextInset, type TaskShelf } from "./task-row.js";
import {
  InGroup,
  taskSections,
  TaskGroupHeader,
  useTaskGroups,
  type GroupSection,
} from "./task-groups.js";
import { sameMobileTaskList, useTaskPlaceMenus } from "./task-place.js";

/**
 * The reader's tasks as a full screen: every one on the Deployment, for
 * Search. The rows and groups are the sidebar's, read from the same shared
 * model. Search narrows each section to its matches. With `done` it shows
 * Done alone, by the day each task was put there.
 */

type TasksRow =
  | (TaskMessageMatch & { key: string; kind: "message" })
  | GroupSection
  | { readonly key: string; readonly kind: "empty"; readonly text: string }
  | { readonly key: string; readonly kind: "loading" }
  | {
      readonly key: string;
      readonly kind: "nothing";
      readonly detail: string;
      readonly title: string;
    }
  | { readonly key: string; readonly kind: "section"; readonly title: string }
  | {
      readonly key: string;
      readonly kind: "task";
      readonly row: TaskRow;
      readonly shelf: TaskShelf;
      readonly time: string | null;
      /** One of a group's, indented under its heading. */
      readonly grouped?: boolean;
      /** The first of the list's own after a group, standing as far off as the group does. */
      readonly afterGroup?: boolean;
    };

export function TasksPane(props: {
  readonly deploymentId: string;
  /** Done alone, newest Done first. */
  readonly done?: boolean;
  /** Content above the list, scrolling with it. */
  readonly header?: ReactNode;
  readonly hostClient: HostClient;
  readonly onNewTask?: (groupId: string) => void;
  readonly onOpenTask: (threadId: string, messageId?: string) => void;
  /** What the screen's search bar holds; the pane shows matches while it is not empty. */
  readonly query: string;
}): ReactNode {
  const publish = useWorkspaceItems();
  const onCall = useVoiceOn();
  const onCallRef = useRef(onCall);
  onCallRef.current = onCall;
  const lastViewable = useRef<readonly { item: TasksRow }[]>([]);
  const publishTasks = useCallback(
    (viewableItems: readonly { item: TasksRow }[]) => {
      publish(
        viewableItems.flatMap(({ item }) => (item.kind === "task" ? [item.row.threadId] : [])),
      );
    },
    [publish],
  );
  useEffect(() => {
    if (onCall) publishTasks(lastViewable.current);
  }, [onCall, publishTasks]);
  const reportTasks = useCallback(
    ({ viewableItems }: { viewableItems: readonly { item: TasksRow }[] }) => {
      lastViewable.current = viewableItems;
      if (onCallRef.current) publishTasks(viewableItems);
    },
    [publishTasks],
  );
  const { hostClient, query } = props;
  const doneOnly = props.done === true;
  const insets = useListContentInsets(space[32]);
  const { snapshot } = useHostSnapshot(hostClient, sameMobileTaskList);
  const { width } = useSafeAreaFrame();
  const paddingLeft = Math.max(0, insets.paddingLeft - space[12]);
  const paddingRight = Math.max(0, insets.paddingRight - space[12]);
  const rowWidth = Math.max(0, width - paddingLeft - paddingRight);
  const scrolling = useListScrolling();
  const live = useShowsLive(hostClient.connection);
  const warmTask = useCallback(
    (threadId: string) => hostClient.warmThreadCheckpoint?.(threadId),
    [hostClient],
  );
  const { readyRevision } = useClientConnection(hostClient.connection);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  // Show more answers beside itself when the earlier page didn't come.
  const [earlierFailed, setEarlierFailed] = useState(false);
  const loadingEarlierRef = useRef(false);

  // A Host that keeps Done newest Done first lists it apart; an older one
  // leaves it in the asked-ordered list.
  const keepsDone = snapshot.quietTasksAvailable === true && doneOnly;
  const doneList = useMemo(
    () => (keepsDone ? doneTaskList(snapshot) : null),
    [keepsDone, snapshot],
  );
  const doneLoaded = doneList !== null;

  // Asked again each time the connection is ready, until the list has come.
  useEffect(() => {
    if (!keepsDone || doneLoaded || readyRevision === 0) return;
    void hostClient.loadDoneTasks().catch(() => undefined);
  }, [doneLoaded, hostClient, keepsDone, readyRevision]);

  const now = Date.now();
  const read = snapshot.tasks;
  const searching = query.trim() !== "";
  const list = useMemo(() => taskList(snapshot), [snapshot]);
  const available = snapshot.taskGroupsAvailable === true && !doneOnly;
  const groupsPinnable = snapshot.taskGroupPinsAvailable === true;
  const {
    collapsed,
    toggle,
    select,
    move: moveGroup,
    sheet,
  } = useTaskGroups(hostClient, list, available, props.onNewTask);
  const doneAlone = doneOnly && keepsDone;
  const loaded = doneAlone ? doneList !== null : read !== null;
  const doneRows = keepsDone ? (doneList?.rows ?? []) : list.done;
  const moreAsked = !doneAlone && list.hasMore;
  const moreDone = doneList?.hasMore === true;
  // The shared matcher decides what a query finds; the list decides the order.
  const matches = searching
    ? new Set(
        filterThreads(
          [...(read?.entries ?? []), ...(snapshot.doneTasks[mainDoneTasks]?.entries ?? [])].map(
            ({ thread }) => thread,
          ),
          query,
          taskAttention(snapshot),
          available ? list.groups : [],
        ).map(({ id }) => id),
      )
    : null;
  const shown = (row: TaskRow): boolean => matches === null || matches.has(row.threadId);
  const rows: TasksRow[] = [];
  const task = (row: TaskRow, shelf: TaskShelf, time = taskTime) =>
    ({ key: row.threadId, kind: "task", row, shelf, time: time(row, now) }) as const;
  const append = (
    heading: string,
    tasks: readonly TaskRow[],
    shelf: TaskShelf,
    time = taskTime,
  ) => {
    if (tasks.length === 0) return;
    rows.push({ key: `section:${heading}`, kind: "section", title: heading });
    for (const row of tasks) rows.push(task(row, shelf, time));
  };
  if (doneOnly) {
    for (const day of doneDays(doneRows.filter(shown), now))
      append(day.title, day.rows, "done", doneTime);
  } else {
    const { pinned, rest } = taskSections(
      list,
      available,
      collapsed,
      null,
      searching ? shown : undefined,
    );
    append("Chats", list.chats.filter(shown), "open");
    // Pinned and the rest are alike: tasks and groups in the person's order.
    for (const [title, entries] of [
      ["Pinned", pinned],
      ["Tasks", rest],
    ] as const) {
      if (entries.length === 0) continue;
      rows.push({ key: `section:${title}`, kind: "section", title });
      entries.forEach((entry, index) => {
        const afterGroup = entries[index - 1]?.kind === "group";
        if (entry.kind === "task") rows.push({ ...task(entry.row, "open"), afterGroup });
        else {
          rows.push(entry);
          for (const row of entry.rows) rows.push({ ...task(row, "open"), grouped: true });
        }
      });
    }
    append("Snoozed", list.snoozed.filter(shown), "open");
    append("Done", list.done.filter(shown), "done");
  }
  const hits = useTaskSearch(hostClient, doneOnly ? "" : query);
  // The list's own tasks are found above; by name the Home also finds the ones not loaded.
  const listed = new Set(
    [...(read?.entries ?? []), ...(snapshot.doneTasks[mainDoneTasks]?.entries ?? [])].map(
      ({ thread }) => thread.id,
    ),
  );
  for (const [title, found] of [
    ["Earlier tasks", hits.filter((hit) => hit.byTitle && !listed.has(hit.threadId))],
    ["Messages", hits.filter((hit) => !hit.byTitle)],
  ] as const) {
    if (found.length === 0) continue;
    rows.push({ key: `section:${title}`, kind: "section", title });
    for (const hit of found) rows.push({ ...hit, kind: "message", key: hit.messageId });
  }
  if (rows.length === 0) {
    // A Host that has not sent its task list has said nothing, so "none" is
    // not yet a claim this screen is entitled to make.
    if (!loaded) {
      rows.push({ key: "loading", kind: "loading" });
    } else if (doneOnly) {
      rows.push({ key: "empty", kind: "empty", text: "Nothing in Done yet." });
    } else if (searching) {
      rows.push({
        key: "empty",
        kind: "empty",
        text: moreAsked
          ? `No matches in loaded tasks for “${query.trim()}”. Show more to search older tasks.`
          : `No tasks match “${query.trim()}”.`,
      });
    } else {
      rows.push({
        detail: "Ask your agent for something and it runs here as a task.",
        key: "nothing",
        kind: "nothing",
        title: "No tasks yet",
      });
    }
  }
  const loadEarlier = (): void => {
    if (loadingEarlierRef.current) return;
    loadingEarlierRef.current = true;
    setLoadingEarlier(true);
    setEarlierFailed(false);
    void Promise.all([
      ...(moreAsked ? [hostClient.loadEarlierTasks()] : []),
      ...(moreDone ? [hostClient.loadEarlierDoneTasks()] : []),
    ])
      .catch(() => setEarlierFailed(true))
      .finally(() => {
        loadingEarlierRef.current = false;
        setLoadingEarlier(false);
      });
  };

  const moveTask = useCallback(
    (row: TaskRow, toDone: boolean) => setTaskDone(hostClient, row.threadId, toDone),
    [hostClient],
  );
  const origins = useTaskOrigins(
    hostClient,
    rows.some((item) => item.kind === "task" && item.row.originConnectionId !== undefined),
  );
  const menuFor = useTaskPlaceMenus(hostClient, tasksArrangeable(snapshot), null, moveGroup);
  const { onOpenTask } = props;
  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<TasksRow>): ReactElement => {
      switch (item.kind) {
        case "message":
          return (
            <Pressable
              accessibilityRole="button"
              style={styles.empty}
              onPress={() => onOpenTask(item.threadId, item.messageId)}
            >
              <AppText numberOfLines={1}>{item.title}</AppText>
              <AppText role="secondary" tone="muted">
                {item.excerpt}
              </AppText>
            </Pressable>
          );
        case "empty":
          return (
            <View style={styles.empty}>
              <AppText role="secondary" tone="muted">
                {item.text}
              </AppText>
            </View>
          );
        case "loading":
          return (
            <View style={styles.loading}>
              <PlaceholderRows />
            </View>
          );
        case "nothing":
          return (
            <View style={styles.nothing}>
              <Symbol name="checklist" size={30} tint={color.mutedDim} />
              <AppText role="title">{item.title}</AppText>
              <AppText role="secondary" style={styles.centred} tone="muted">
                {item.detail}
              </AppText>
            </View>
          );
        case "group":
          return (
            <TaskGroupHeader
              {...item.header}
              live={live}
              pinnable={groupsPinnable}
              toggle={toggle}
              select={select}
            />
          );
        case "section":
          return (
            <View style={styles.section}>
              <SectionLabel>{item.title}</SectionLabel>
            </View>
          );
        case "task": {
          const row = (
            <TaskRowView
              hostClient={hostClient}
              live={live}
              menu={item.shelf === "open" ? menuFor(item.row) : undefined}
              onOpen={onOpenTask}
              onPressIn={warmTask}
              origin={origins.get(item.row.originConnectionId ?? "")}
              onSetDone={moveTask}
              row={item.row}
              rowWidth={rowWidth - (item.grouped ? groupIndent : 0)}
              selected={false}
              shelf={item.shelf}
              time={item.time}
            />
          );
          return item.grouped ? (
            <InGroup>{row}</InGroup>
          ) : item.afterGroup ? (
            <View style={styles.afterGroup}>{row}</View>
          ) : (
            row
          );
        }
      }
    },
    [
      groupsPinnable,
      hostClient,
      live,
      select,
      toggle,
      menuFor,
      moveTask,
      onOpenTask,
      origins,
      rowWidth,
      warmTask,
    ],
  );

  return (
    <>
      <Animated.FlatList
        itemLayoutAnimation={move}
        onViewableItemsChanged={reportTasks}
        // Rows carry their own inset, so the list's gutter is where their mark
        // column begins rather than where their words do.
        contentContainerStyle={[
          styles.content,
          {
            paddingBottom: insets.paddingBottom,
            paddingLeft,
            paddingRight,
          },
        ]}
        contentInsetAdjustmentBehavior="automatic"
        data={rows}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        keyExtractor={keyOfRow}
        ListFooterComponent={
          moreAsked || moreDone ? (
            <View>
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
                  <AppText role="secondaryMedium" tone="muted">
                    Show more
                  </AppText>
                )}
              </Pressable>
              {earlierFailed ? (
                <AppText role="caption" style={styles.earlier} tone="muted">
                  {presentClientIssue({ code: "read-failed", resource: "earlier tasks" }).title}
                </AppText>
              ) : null}
            </View>
          ) : undefined
        }
        ListHeaderComponent={<View style={styles.header}>{props.header}</View>}
        refreshControl={
          <RefreshControl
            onRefresh={() => {
              setRefreshing(true);
              void refreshNow(hostClient).finally(() => setRefreshing(false));
            }}
            refreshing={refreshing}
            tintColor={color.muted}
          />
        }
        onScroll={scrolling.onScroll}
        onScrollBeginDrag={scrolling.onScrollBeginDrag}
        onScrollEndDrag={scrolling.onScrollEndDrag}
        onTouchCancel={scrolling.onTouchCancel}
        renderItem={renderItem}
        scrollEventThrottle={16}
      />
      {sheet}
    </>
  );
}

function keyOfRow(row: TasksRow): string {
  return row.key;
}

const styles = StyleSheet.create({
  afterGroup: { marginTop: space[12] },
  centred: { textAlign: "center" },
  content: { paddingTop: space[4] },
  earlier: { paddingLeft: taskTextInset },
  empty: { paddingHorizontal: taskTextInset, paddingVertical: space[12] },
  header: { gap: space[10], paddingBottom: space[4], paddingHorizontal: space[12] },
  loading: { paddingHorizontal: space[12], paddingTop: space[20] },
  more: {
    alignItems: "flex-start",
    borderRadius: radius.md,
    justifyContent: "center",
    minHeight: touchTarget,
    paddingLeft: taskTextInset,
  },
  nothing: {
    alignItems: "center",
    gap: space[8],
    paddingHorizontal: space[16],
    paddingVertical: space[48],
  },
  pressed: { backgroundColor: color.surfacePressed },
  section: { paddingBottom: space[4], paddingLeft: taskTextInset, paddingTop: space[20] },
});
