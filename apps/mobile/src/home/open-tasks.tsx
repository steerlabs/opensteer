import { presentClientIssue } from "@opensteer/client/feedback";
import {
  needsYouIndex,
  personDoneTaskList,
  sameTaskListSource,
  taskList,
  type HostClient,
  type HostSnapshot,
  type TaskList,
  type TaskRow,
} from "@opensteer/client/host";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { useInvitationCentered } from "../thread/first-message.js";
import { plainTaskTextInset, setTaskDone, TaskRowView } from "../threads/task-row.js";
import { useDoneRead, useUnsentReplies } from "../threads/task-list-reads.js";
import { color, controlFontScaleLimit, radius, space, touchTarget } from "../theme.js";
import { useShowsLive } from "../ui/connection-live.js";
import { move } from "../ui/motion.js";
import { AppText, DisplayTitle } from "../ui/primitives.js";

/**
 * Tasks with work open: Home's question as the screen's head, then the open tasks in the shared
 * list's order — anything asking the reader first, then what is working, then what is ready — as
 * plain rows on the ground, almost only their titles. No headings: each row's one mark says which
 * it is, a row that asks something says what in its second line, and a little air sets what asks
 * apart from the rest. Done and scheduled work are quiet links at the end.
 *
 * The head, the rows' titles, Show more and the links all start on one edge (`titleEdge`); each
 * row's mark stands in the column before it, centred on the stage's own gutter.
 */
export function OpenTasks(props: {
  readonly deploymentId: string;
  readonly doneCount: number;
  readonly hostClient: HostClient;
  readonly list: TaskList;
  /** What Send last came to, and other notices about the draft, under the head. */
  readonly notices?: ReactNode;
  readonly onOpenDone: () => void;
  readonly onOpenScheduled: () => void;
  /** A task, at the question it asks when it asks one. */
  readonly onOpenTask: (threadId: string, requestId?: string) => void;
  /** Home's question, standing over the list as the screen's one display line. */
  readonly title: string;
  readonly userId: string;
}): ReactNode {
  const { hostClient, list, onOpenTask } = props;
  const live = useShowsLive(hostClient.connection);
  const replies = useUnsentReplies(props.deploymentId, props.userId);
  const rows = useMemo(() => [...list.working, ...list.ready], [list]);
  const warm = useCallback(
    (threadId: string) => hostClient.warmThreadCheckpoint?.(threadId),
    [hostClient],
  );
  const asking = useMemo(
    () => new Set(rows.filter((row) => row.tone === "needs-you").map((row) => row.threadId)),
    [rows],
  );
  useNeedsYouRead(hostClient, asking.size > 0);
  const open = useCallback(
    (threadId: string) => {
      // A task that asks something opens at its question, when the Host has said which it is.
      const requestId = asking.has(threadId)
        ? needsYouIndex(hostClient.getSnapshot().needsYou).byTask.get(threadId)?.[0]?.request.id
        : undefined;
      onOpenTask(threadId, requestId);
    },
    [asking, hostClient, onOpenTask],
  );
  const setDone = useCallback(
    (row: TaskRow, done: boolean) => setTaskDone(hostClient, row.threadId, done),
    [hostClient],
  );
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [earlierFailed, setEarlierFailed] = useState(false);
  const loadEarlier = useCallback(() => {
    if (loadingEarlier) return;
    setLoadingEarlier(true);
    setEarlierFailed(false);
    void hostClient
      .loadEarlierTasks()
      .catch(() => setEarlierFailed(true))
      .finally(() => setLoadingEarlier(false));
  }, [hostClient, loadingEarlier]);
  // The first row past what asks stands a little apart from it, when both are listed.
  const firstQuiet = asking.size === 0 ? -1 : rows.findIndex((row) => !asking.has(row.threadId));
  return (
    <View style={styles.list} testID="open-tasks">
      <View style={styles.head} testID="open-tasks-head">
        <DisplayTitle size="heroCompact">{props.title}</DisplayTitle>
      </View>
      {props.notices}
      <View style={styles.rows}>
        {rows.map((row, index) => (
          <Animated.View
            key={row.threadId}
            layout={move}
            style={index === firstQuiet ? styles.apart : undefined}
          >
            <TaskRowView
              ask={row.tone === "needs-you" ? row.line : null}
              drafted={replies.has(row.threadId)}
              hostClient={hostClient}
              live={live}
              onOpen={open}
              onPressIn={warm}
              onSetDone={setDone}
              plain
              row={row}
              selected={false}
              shelf="open"
              time={null}
            />
          </Animated.View>
        ))}
        {!list.hasMore ? null : (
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
              <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="secondary" tone="muted">
                Show more
              </AppText>
            )}
          </Pressable>
        )}
        {earlierFailed ? (
          <AppText role="caption" style={styles.failed} tone="muted">
            {presentClientIssue({ code: "read-failed", resource: "earlier tasks" }).title}
          </AppText>
        ) : null}
      </View>
      <View style={styles.linksEdge}>
        <TaskLinks
          doneCount={props.doneCount}
          onOpenDone={props.onOpenDone}
          onOpenScheduled={props.onOpenScheduled}
        />
      </View>
    </View>
  );
}

/**
 * Where finished and scheduled work is: one quiet line of links. Done appears only while it holds
 * something, with how many it holds; Scheduled is always offered when a Home is attached, since
 * scheduled work exists independently of finished tasks.
 */
export function TaskLinks(props: {
  readonly doneCount: number;
  readonly onOpenDone: () => void;
  readonly onOpenScheduled: () => void;
}): ReactNode {
  // Under an invitation centred in a wide pane, centred with it.
  const centered = useInvitationCentered();
  return (
    <View style={[styles.links, centered && styles.linksCentered]}>
      {props.doneCount === 0 ? null : (
        <Pressable
          accessibilityHint="Opens every task in Done"
          accessibilityLabel={`Done, ${props.doneCount} ${props.doneCount === 1 ? "task" : "tasks"}`}
          accessibilityRole="button"
          hitSlop={{ bottom: 0, left: space[8], right: space[8], top: 0 }}
          onPress={props.onOpenDone}
          style={({ pressed }) => [styles.link, pressed && styles.linkPressed]}
        >
          <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="secondary" tone="muted">
            Done
          </AppText>
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            role="secondary"
            style={styles.count}
          >
            {String(props.doneCount)}
          </AppText>
        </Pressable>
      )}
      <Pressable
        accessibilityHint="Opens tasks set to run on their own"
        accessibilityLabel="Scheduled"
        accessibilityRole="button"
        hitSlop={{ bottom: 0, left: space[8], right: space[8], top: 0 }}
        onPress={props.onOpenScheduled}
        style={({ pressed }) => [styles.link, pressed && styles.linkPressed]}
      >
        <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="secondary" tone="muted">
          Scheduled
        </AppText>
      </Pressable>
    </View>
  );
}

/**
 * The person's open tasks as the shared list arranges them, rebuilt only when what the list
 * reads changes, so a streamed token leaves Tasks alone. Null until the Host has sent its first
 * page: until then no list is a claim worth drawing.
 */
export function useOpenTaskList(hostClient: HostClient | null): TaskList | null {
  const cached = useRef<{ readonly list: TaskList | null; readonly snapshot: HostSnapshot } | null>(
    null,
  );
  const subscribe = useCallback(
    (listener: () => void) => hostClient?.subscribe(listener) ?? (() => undefined),
    [hostClient],
  );
  const read = useCallback((): TaskList | null => {
    if (hostClient === null) return null;
    const snapshot = hostClient.getSnapshot();
    const current = cached.current;
    if (current !== null && sameTaskListSource(current.snapshot, snapshot)) return current.list;
    const list = snapshot.tasks === null ? null : taskList(snapshot, { personTasksOnly: true });
    cached.current = { list, snapshot };
    return list;
  }, [hostClient]);
  return useSyncExternalStore(subscribe, read, read);
}

/** Whether a list holds any open task. */
export function hasOpenTasks(list: TaskList | null): boolean {
  return list !== null && list.working.length + list.ready.length > 0;
}

/**
 * How many tasks are in Done, read once a Host that keeps Done apart is signed in; before it
 * says, the Done the open list already holds.
 */
export function useDoneCount(hostClient: HostClient | null, list: TaskList | null): number {
  useDoneRead(hostClient);
  const subscribe = useCallback(
    (listener: () => void) => hostClient?.subscribe(listener) ?? (() => undefined),
    [hostClient],
  );
  const read = useCallback(
    () =>
      hostClient === null ? null : (personDoneTaskList(hostClient.getSnapshot())?.total ?? null),
    [hostClient],
  );
  const total = useSyncExternalStore(subscribe, read, read);
  return total ?? list?.done.length ?? 0;
}

/**
 * The questions waiting are read once any task asks one, so its row can open at its question:
 * at once when connected, else as soon as the connection comes up.
 */
function useNeedsYouRead(hostClient: HostClient, asking: boolean): void {
  useEffect(() => {
    if (!asking) return;
    let asked = false;
    const ask = (): void => {
      const snapshot = hostClient.getSnapshot();
      if (asked || snapshot.needsYou != null || snapshot.connection !== "connected") return;
      asked = true;
      void hostClient.loadEarlierNeedsYou().catch(() => undefined);
    };
    ask();
    return hostClient.subscribe(ask);
  }, [asking, hostClient]);
}

/**
 * Where the rows stand against the stage: their mark column hangs in the stage's gutter, its centre
 * on the gutter's edge, so the titles start this far inside it.
 */
const rowsOutset = plainTaskTextInset / 2;

/** The edge every title starts on, from the stage's own; the head and the links start there too. */
export const titleEdge = plainTaskTextInset - rowsOutset;

const styles = StyleSheet.create({
  // The air between what asks and the rest: space, not a label or a rule.
  apart: { marginTop: space[16] },
  count: { color: color.mutedDim, fontVariant: ["tabular-nums"] },
  failed: { paddingStart: plainTaskTextInset },
  // The screen's one display moment, with calm air above it and more below.
  head: { paddingBottom: space[16], paddingStart: titleEdge, paddingTop: space[16] },
  link: {
    alignItems: "center",
    borderRadius: radius.md,
    flexDirection: "row",
    gap: space[6],
    minHeight: touchTarget,
  },
  linkPressed: { opacity: 0.6 },
  links: { flexDirection: "row", gap: space[24] },
  linksCentered: { justifyContent: "center" },
  linksEdge: { paddingStart: titleEdge },
  // Past the last link, the height of the fade the list passes into above the bottom row.
  list: { gap: space[8], paddingBottom: space[16] },
  more: {
    alignItems: "flex-start",
    borderRadius: radius.md,
    justifyContent: "center",
    minHeight: touchTarget,
    paddingStart: plainTaskTextInset,
  },
  pressed: { backgroundColor: color.surfacePressed },
  rows: { marginHorizontal: -rowsOutset },
});
