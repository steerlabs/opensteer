import { presentClientIssue } from "@opensteer/client/feedback";
import {
  sameTaskListSource,
  taskList,
  taskMark,
  taskStep,
  type HostClient,
  type TaskPlacement,
} from "@opensteer/client/host";
import { useHostSnapshot } from "@opensteer/client/react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type AccessibilityActionEvent,
  type LayoutChangeEvent,
} from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  Easing,
  ReduceMotion,
  scrollTo,
  useAnimatedReaction,
  useAnimatedRef,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useFrameCallback,
  useSharedValue,
  withTiming,
  type FrameInfo,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { color, controlFontScaleLimit, material, radius, space, touchTarget } from "../theme.js";
import { outcomeLine } from "../ui/client-feedback.js";
import { useMobileState } from "../ui/mobile-client-context.js";
import { useContentInsets } from "../ui/pane.js";
import { AppText, Notice, SectionLabel } from "../ui/primitives.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { Symbol } from "../ui/symbol.js";
import { TaskMark } from "../ui/task-mark.js";
import { FloatingToast, type ToastNotice } from "../ui/toast.js";
import {
  arrangeable,
  arrangeLines,
  dropPlacement,
  heightOf,
  nearestGap,
  placementWords,
  restOf,
  topsOf,
  topsWith,
  type ArrangeLayout,
  type ArrangeLine,
  type ArrangeList,
  type ArrangeRest,
} from "./task-arrangement.js";
import { placeTask } from "./task-place.js";
import { plainRowHeight } from "./task-row.js";

export type ArrangeTasksScreenProps = StaticScreenProps<{ readonly deploymentId: string }>;

const title = "Arrange Tasks";

/**
 * Every open task in the person's order, Pinned first, to put in the order they
 * want by its handle: up, down, into Pinned or out of it. A drop is the move;
 * nothing else moves a task here. Done tasks are not listed: they are not
 * arranged.
 */
export function ArrangeTasksScreen(props: ArrangeTasksScreenProps): ReactNode {
  const { deploymentId } = props.route.params;
  const { selection } = useMobileState();
  if (selection.deploymentId !== deploymentId || selection.hostClient === null)
    return <Unavailable detail="It may have been deleted, or you don't have access." />;
  return <ArrangeTasks hostClient={selection.hostClient} />;
}

/** How far a line slides to a new place, as every list here slides; Reduce Motion lands it. */
const slide = {
  duration: 220,
  easing: Easing.bezier(0.22, 1, 0.36, 1),
  reduceMotion: ReduceMotion.System,
} as const;

/** Most an edge scrolls the list under a held line, in points a millisecond. */
const edgeSpeed = 0.8;

/** What a drag shares between the UI thread's lines and the sheet. */
interface Drag {
  readonly lifted: SharedValue<string | null>;
  readonly landing: SharedValue<boolean>;
  readonly liftTop: SharedValue<number>;
  readonly tops: SharedValue<Record<string, number>>;
  /** Counts the list changing under a held line: the held line goes back on each. */
  readonly ended: SharedValue<number>;
  readonly lift: (key: string, top: number) => void;
  readonly move: (key: string, translation: number) => void;
  readonly drop: (key: string, commit: boolean, y: SharedValue<number>) => void;
}

function ArrangeTasks(props: { readonly hostClient: HostClient }): ReactNode {
  const { hostClient } = props;
  const navigation = useNavigation();
  const insets = useContentInsets();
  const { snapshot } = useHostSnapshot(hostClient, sameTaskListSource);
  const tasks = useMemo(() => taskList(snapshot), [snapshot]);
  const list = useMemo(() => arrangeable(tasks), [tasks]);
  const lines = useMemo(() => arrangeLines(list), [list]);
  const { fontScale } = useWindowDimensions();
  const scale = Math.min(Math.max(fontScale, 1), controlFontScaleLimit);
  const lineHeight = Math.max(plainRowHeight, Math.round(24 * scale + space[12] * 2));
  const headingHeight = Math.round(20 * scale + space[16] + space[8]);
  const layout = useMemo<ArrangeLayout>(
    () => ({
      keys: lines.map((line) => line.key),
      heights: lines.map((line) => (line.kind === "task" ? lineHeight : headingHeight)),
    }),
    [headingHeight, lineHeight, lines],
  );
  const signature = `${layout.keys.join("|")}@${lineHeight},${headingHeight}`;
  const [notice, setNotice] = useState<ToastNotice | null>(null);
  const [dragging, setDragging] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [earlierFailed, setEarlierFailed] = useState(false);
  // Recent holds what this client has read of it; the rest comes a page at a time, as in the list.
  const loadEarlier = useCallback(() => {
    if (loadingEarlier) return;
    setLoadingEarlier(true);
    setEarlierFailed(false);
    void hostClient
      .loadEarlierTasks()
      .catch(() => setEarlierFailed(true))
      .finally(() => setLoadingEarlier(false));
  }, [hostClient, loadingEarlier]);

  // The UI thread's copy of the lines, and where each stands; JS writes them only as the list
  // changes, and the drag only while it holds a line.
  const shape = useSharedValue(layout);
  const tops = useSharedValue(topsOf(layout));
  const lifted = useSharedValue<string | null>(null);
  const landing = useSharedValue(false);
  const stale = useSharedValue(false);
  const ended = useSharedValue(0);
  const rest = useSharedValue<ArrangeRest>({ keys: [], tops: [], heights: [] });
  const liftHeight = useSharedValue(0);
  const liftTop = useSharedValue(0);
  const startTop = useSharedValue(0);
  const startScroll = useSharedValue(0);
  const translation = useSharedValue(0);
  const gap = useSharedValue(0);
  const home = useSharedValue(0);
  const scrollY = useSharedValue(0);
  const viewport = useSharedValue(0);
  const contentHeight = useSharedValue(0);
  const listTop = useSharedValue(0);
  const cover = useSharedValue(0);
  const scroller = useAnimatedRef<Animated.ScrollView>();

  const latest = useRef({ hostClient, lines, list, layout });
  latest.current = { hostClient, lines, list, layout };

  // The list as it now stands: a new order (a drop the Home took, another device's move) slides
  // every line to its place. A held line goes back first when the list changed under it. A
  // landing one settles once it lands, even to an unchanged list: a drop never sent or refused
  // leaves the gap it opened, which is not where the list has the task.
  const sync = useCallback(
    (changed: boolean) => {
      const next = latest.current.layout;
      scheduleOnUI(() => {
        "worklet";
        if (changed) shape.value = next;
        if (lifted.value !== null) {
          if (landing.value) stale.value = true;
          else if (changed) ended.value += 1;
          return;
        }
        tops.value = topsOf(next);
      });
    },
    [ended, landing, lifted, shape, stale, tops],
  );
  const synced = useRef(signature);
  useLayoutEffect(() => {
    if (synced.current === signature) return;
    synced.current = signature;
    sync(true);
  }, [signature, sync]);

  const say = useCallback((outcome: Parameters<typeof outcomeLine>[0]) => {
    const line = outcomeLine(outcome);
    if (line !== null) setNotice({ key: line.key, message: line.text });
  }, []);
  useEffect(() => {
    if (notice === null) return;
    const timer = setTimeout(() => setNotice(null), 4_000);
    return () => clearTimeout(timer);
  }, [notice]);

  /** Sends a move; the list shows it at once, and a refusal steps it back and says why. */
  const place = useCallback(
    (threadId: string, placement: TaskPlacement) => {
      AccessibilityInfo.announceForAccessibility(
        placementWords(latest.current.list, threadId, placement),
      );
      void placeTask(latest.current.hostClient, threadId, placement)
        .then(say)
        .finally(() => sync(false));
    },
    [say, sync],
  );

  // The UI thread's side of a drag, made once: it reads only shared values, and reaches the
  // sheet through `heard`, which always calls the sheet's latest handlers.
  const heard = useRef({ lifted: () => {}, dropped: (_key: string, _above: string | null) => {} });
  const [trampolines] = useState(() => ({
    lifted: () => heard.current.lifted(),
    dropped: (key: string, above: string | null) => heard.current.dropped(key, above),
  }));
  const motion = useMemo(() => {
    /** Where the held line stands under the finger, and the gap it opens. */
    function follow(): void {
      "worklet";
      const key = lifted.value;
      if (key === null || landing.value) return;
      const height = liftHeight.value;
      const top = Math.min(
        Math.max(0, startTop.value + translation.value + scrollY.value - startScroll.value),
        Math.max(0, heightOf(shape.value) - height),
      );
      liftTop.value = top;
      const next = nearestGap(rest.value, height, top + height / 2, gap.value);
      if (next === gap.value) return;
      gap.value = next;
      tops.value = topsWith(rest.value, next, key, height);
      scheduleOnRN(tick);
    }
    const drag: Drag = {
      lifted,
      landing,
      liftTop,
      tops,
      ended,
      lift: (key, top) => {
        "worklet";
        if (lifted.value !== null || landing.value) return;
        const from = shape.value.keys.indexOf(key);
        if (from < 1) return;
        rest.value = restOf(shape.value, from);
        liftHeight.value = shape.value.heights[from]!;
        startTop.value = top;
        startScroll.value = scrollY.value;
        translation.value = 0;
        liftTop.value = top;
        gap.value = from - 1;
        home.value = from - 1;
        lifted.value = key;
        scheduleOnRN(trampolines.lifted);
      },
      move: (key, moved) => {
        "worklet";
        if (lifted.value !== key) return;
        translation.value = moved;
        follow();
      },
      drop: (key, commit, y) => {
        "worklet";
        if (lifted.value !== key || landing.value) return;
        landing.value = true;
        const moved = commit && gap.value !== home.value;
        if (!moved) tops.value = topsOf(shape.value);
        const above = moved ? rest.value.keys[gap.value]! : null;
        // It lands where the gap it opened stands; the line takes that top as its own.
        liftTop.value = withTiming(tops.value[key] ?? liftTop.value, slide, () => {
          "worklet";
          y.value = liftTop.value;
          if (stale.value) {
            stale.value = false;
            tops.value = topsOf(shape.value);
            y.value = withTiming(tops.value[key] ?? y.value, slide);
          }
          lifted.value = null;
          landing.value = false;
        });
        scheduleOnRN(trampolines.dropped, key, above);
      },
    };
    /** Near an edge, the list scrolls under the held line, faster the closer it is. */
    const frame = (info: FrameInfo): void => {
      "worklet";
      if (lifted.value === null || landing.value) return;
      const step = Math.min(info.timeSincePreviousFrame ?? 16, 32);
      const height = liftHeight.value;
      const top = listTop.value + liftTop.value - scrollY.value;
      const upper = cover.value + height;
      const lower = viewport.value - height;
      const speed =
        top < upper
          ? -Math.min(1, (upper - top) / height)
          : top + height > lower
            ? Math.min(1, (top + height - lower) / height)
            : 0;
      if (speed === 0) return;
      const most = Math.max(0, contentHeight.value - viewport.value);
      const next = Math.min(most, Math.max(0, scrollY.value + speed * step * edgeSpeed));
      if (Math.abs(next - scrollY.value) < 0.5) return;
      scrollTo(scroller, 0, next, false);
      scrollY.value = next;
      follow();
    };
    return { drag, frame };
  }, [
    contentHeight,
    cover,
    ended,
    gap,
    home,
    landing,
    liftHeight,
    liftTop,
    lifted,
    listTop,
    rest,
    scrollY,
    scroller,
    shape,
    stale,
    startScroll,
    startTop,
    tops,
    trampolines,
    translation,
    viewport,
  ]);
  const { drag } = motion;
  const autoscroll = useFrameCallback(motion.frame, false);
  heard.current = {
    lifted: () => {
      setDragging(true);
      autoscroll.setActive(true);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    },
    dropped: (threadId, aboveKey) => {
      setDragging(false);
      autoscroll.setActive(false);
      if (aboveKey === null) return;
      const placement = dropPlacement(latest.current.lines, threadId, aboveKey);
      if (placement === null) return sync(false);
      void Haptics.selectionAsync();
      place(threadId, placement);
    },
  };

  const onAction = useCallback(
    (line: ArrangeLine, action: string) => {
      const { list } = latest.current;
      const placement =
        action === "pin"
          ? { pinned: !line.pinned, after: null }
          : action === "decrement" || action === "increment"
            ? taskStep(list, line.key, action === "decrement" ? -1 : 1)
            : null;
      if (placement !== null) place(line.key, placement);
    },
    [place],
  );

  const scrolled = useAnimatedScrollHandler({
    onScroll: (event) => {
      scrollY.value = event.contentOffset.y;
    },
  });
  const tops0 = useMemo(() => topsOf(layout), [layout]);
  const total = heightOf(layout);

  return (
    <View style={styles.sheet}>
      <Animated.ScrollView
        onContentSizeChange={(_width, height) => {
          contentHeight.value = height;
        }}
        onLayout={(event: LayoutChangeEvent) => {
          viewport.value = event.nativeEvent.layout.height;
        }}
        onScroll={scrolled}
        ref={scroller}
        scrollEnabled={!dragging}
        scrollEventThrottle={16}
        stickyHeaderIndices={[0]}
      >
        <View
          onLayout={(event) => {
            cover.value = event.nativeEvent.layout.height;
          }}
        >
          <SheetBar
            detail="Drag a task by its handle. Above Recent, it’s pinned."
            onClose={() => navigation.goBack()}
            title={title}
          />
        </View>
        {snapshot.taskArrangementAvailable === true ? (
          <>
            <View
              onLayout={(event) => {
                listTop.value = event.nativeEvent.layout.y;
              }}
              style={[
                styles.lines,
                { height: total, marginLeft: insets.left, marginRight: insets.right },
              ]}
            >
              {lines.map((line) =>
                line.kind === "heading" ? (
                  <Line
                    drag={drag}
                    height={headingHeight}
                    key={line.key}
                    lineKey={line.key}
                    top={tops0[line.key]!}
                  >
                    <View accessibilityRole="header" style={styles.heading}>
                      <SectionLabel>{line.title}</SectionLabel>
                    </View>
                  </Line>
                ) : (
                  <TaskLine
                    canDown={taskStep(list, line.key, 1) !== null}
                    canUp={taskStep(list, line.key, -1) !== null}
                    drag={drag}
                    height={lineHeight}
                    key={line.key}
                    line={line}
                    onAction={onAction}
                    top={tops0[line.key]!}
                    words={placementWords(list, line.key, positionOf(list, line))}
                  />
                ),
              )}
            </View>
            <View
              style={{
                marginBottom: insets.bottom + space[24],
                marginLeft: insets.left,
                marginRight: insets.right,
              }}
            >
              {tasks.hasMore ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ busy: loadingEarlier }}
                  disabled={loadingEarlier || dragging}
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
              ) : null}
              {earlierFailed ? (
                <AppText role="secondary" style={styles.failed} tone="muted">
                  {presentClientIssue({ code: "read-failed", resource: "earlier tasks" }).title}
                </AppText>
              ) : null}
            </View>
          </>
        ) : (
          <View style={styles.unavailable}>
            <Notice
              detail="This Opensteer is older than this app. Update Opensteer on its computer to put tasks in your own order."
              title="Arranging needs an update"
              tone="neutral"
            />
          </View>
        )}
      </Animated.ScrollView>
      <FloatingToast notice={notice} />
    </View>
  );
}

/** A task's place as it stands, as a placement: below the task above it in its section. */
function positionOf(
  list: ArrangeList,
  line: Extract<ArrangeLine, { kind: "task" }>,
): TaskPlacement {
  const rows = line.pinned ? list.pinned : list.open;
  const at = rows.findIndex((row) => row.threadId === line.key);
  return { pinned: line.pinned, after: at > 0 ? rows[at - 1]!.threadId : null };
}

function tick(): void {
  void Haptics.selectionAsync();
}

/**
 * One line, standing at its top by transform: it slides to each new top it is given, and the
 * held line stands where the finger has it, raised, until it lands.
 */
const Line = memo(function Line(props: {
  readonly children: ReactNode;
  readonly drag: Drag;
  readonly height: number;
  readonly lineKey: string;
  readonly top: number;
  readonly y?: SharedValue<number>;
}): ReactNode {
  const { drag, lineKey: key } = props;
  const own = useSharedValue(props.top);
  const y = props.y ?? own;
  const raise = useSharedValue(0);
  useAnimatedReaction(
    () => drag.tops.value[key],
    (next, previous) => {
      if (next === undefined || previous === null || next === previous) return;
      if (drag.lifted.value === key) return;
      y.value = withTiming(next, slide);
    },
  );
  useAnimatedReaction(
    () => drag.lifted.value === key,
    (held, previous) => {
      if (previous === null || held === previous) return;
      raise.value = withTiming(held ? 1 : 0, slide);
    },
  );
  const style = useAnimatedStyle(() => {
    const held = drag.lifted.value === key;
    return {
      elevation: 8 * raise.value,
      shadowOpacity: 0.32 * raise.value,
      transform: [
        { translateY: held ? drag.liftTop.value : y.value },
        { scale: 1 + 0.02 * raise.value },
      ],
      zIndex: held ? 2 : raise.value > 0 ? 1 : 0,
    };
  });
  return (
    <Animated.View
      style={[styles.line, { height: props.height }, style]}
      testID={`arrange-line:${key}`}
    >
      {props.children}
    </Animated.View>
  );
});

const TaskLine = memo(function TaskLine(props: {
  readonly canDown: boolean;
  readonly canUp: boolean;
  readonly drag: Drag;
  readonly height: number;
  readonly line: Extract<ArrangeLine, { kind: "task" }>;
  readonly onAction: (line: ArrangeLine, action: string) => void;
  readonly top: number;
  readonly words: string;
}): ReactNode {
  const { drag, line } = props;
  const key = line.key;
  const y = useSharedValue(props.top);
  const pan = usePanGesture({
    minDistance: 0,
    shouldCancelWhenOutside: false,
    onActivate: () => {
      "worklet";
      drag.lift(key, y.value);
    },
    onUpdate: (event) => {
      "worklet";
      drag.move(key, event.translationY);
    },
    onDeactivate: (event) => {
      "worklet";
      drag.drop(key, !event.canceled, y);
    },
    onFinalize: () => {
      "worklet";
      drag.drop(key, false, y);
    },
  });
  // The list changing under the held line ends its drag: it goes back, and the new order slides.
  useAnimatedReaction(
    () => drag.ended.value,
    (next, previous) => {
      if (previous !== null && next !== previous) drag.drop(key, false, y);
    },
  );
  return (
    <Line drag={drag} height={props.height} lineKey={key} top={props.top} y={y}>
      <View style={styles.task}>
        {/* The handle says the task, its place and what it can do; the words beside it are
            what the eye reads. */}
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={styles.words}
        >
          <View style={styles.mark}>
            <TaskMark mark={taskMark(line.row)} quiet size={16} />
          </View>
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="body"
            style={styles.title}
          >
            {line.row.title}
          </AppText>
        </View>
        <GestureDetector gesture={pan}>
          <View
            accessibilityActions={[
              ...(props.canUp ? [{ name: "decrement", label: "Move up" }] : []),
              ...(props.canDown ? [{ name: "increment", label: "Move down" }] : []),
              { name: "pin", label: line.pinned ? "Unpin" : "Pin" },
            ]}
            accessibilityHint="Swipe up or down to move it. Other actions pin or unpin it."
            accessibilityLabel={line.row.title}
            accessibilityRole="adjustable"
            accessibilityValue={{ text: props.words }}
            accessible
            collapsable={false}
            onAccessibilityAction={(event: AccessibilityActionEvent) =>
              props.onAction(line, event.nativeEvent.actionName)
            }
            style={styles.handle}
          >
            <Symbol name="line.3.horizontal" size={18} tint={color.muted} />
          </View>
        </GestureDetector>
      </View>
    </Line>
  );
});

function Unavailable(props: { readonly detail: string }): ReactNode {
  const navigation = useNavigation();
  return (
    <View style={styles.sheet}>
      <SheetBar onClose={() => navigation.goBack()} title={title} />
      <View style={styles.unavailable}>
        <Notice detail={props.detail} title="This isn't available" tone="neutral" />
      </View>
    </View>
  );
}

/** A task's mark, and where its title starts in the sheet: past the line's inset, the mark and its gap. */
const markWidth = 24;
const titleInset = space[8] + space[12] + markWidth + space[12];

const styles = StyleSheet.create({
  failed: { paddingStart: titleInset, paddingVertical: space[8] },
  handle: {
    alignItems: "center",
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget,
  },
  heading: {
    flex: 1,
    justifyContent: "flex-end",
    paddingBottom: space[8],
    paddingHorizontal: space[16],
  },
  line: {
    backgroundColor: color.surfaceElevated,
    borderRadius: radius.md,
    left: space[8],
    position: "absolute",
    right: space[8],
    shadowColor: "#000",
    shadowOffset: { height: 6, width: 0 },
    shadowRadius: 14,
    top: 0,
  },
  lines: {
    marginTop: space[8],
  },
  mark: {
    alignItems: "center",
    width: markWidth,
  },
  more: {
    alignItems: "flex-start",
    borderRadius: radius.md,
    justifyContent: "center",
    marginHorizontal: space[8],
    minHeight: touchTarget,
    paddingStart: titleInset - space[8],
  },
  pressed: { ...material.quiet },
  sheet: {
    backgroundColor: color.surfaceElevated,
    flex: 1,
  },
  task: {
    alignItems: "center",
    flex: 1,
    flexDirection: "row",
    gap: space[12],
    paddingLeft: space[12],
    paddingRight: space[4],
  },
  title: {
    color: color.text,
    flex: 1,
  },
  unavailable: {
    padding: space[24],
  },
  words: {
    alignItems: "center",
    flex: 1,
    flexDirection: "row",
    gap: space[12],
  },
});
