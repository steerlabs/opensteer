import { useReportFailure } from "../ui/pop-up.js";
import {
  createCustomReminderDraft,
  customReminderZoneMessage,
  editCustomReminderDraft,
  isIndefiniteReminder,
  markTaskUnread,
  parseLocalReminderTime,
  remindTask,
  reminderChoices,
  reminderTimeInZone,
  reminderTimeZone,
  reminderTimeZoneLabel,
  resolveCustomReminderDraft,
  type CustomReminderDraft,
} from "@opensteer/client/host";
import { runTerminationUnprovenCode } from "@opensteer/core";
import { useMinuteClock, useTaskUsageLimitLabel } from "@opensteer/client/react";
import { Sheet } from "../ui/sheet.js";
import { TextInput } from "react-native";
import { MenuView, type MenuComponentRef } from "../ui/platform-menu.js";
import {
  heldThread,
  phoneSentence,
  type SentencePart,
  reviewHostAction,
  type ActionReview,
  sameTaskRow,
  taskAfter,
  taskDoneLabel,
  checkTaskDone,
  taskList,
  taskMark,
  taskRowLabel,
  type HostClient,
  type TaskMark as TaskMarkValue,
  type TaskRow,
} from "@opensteer/client/host";
import type { ActionOutcome } from "@opensteer/client/actions";
import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Alert,
  findNodeHandle,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type AccessibilityActionEvent,
  type HostInstance,
  type ViewInstance,
} from "react-native";
import {
  color,
  controlFontScaleLimit,
  heroFontScaleLimit,
  material,
  mix,
  radius,
  space,
  touchTarget,
} from "../theme.js";
import { AppText, TypingDots } from "../ui/primitives.js";
import { TaskIconPicker } from "../ui/mark-picker.js";
import { ContactAvatar, TaskMark } from "../ui/task-mark.js";
import { useReducedMotion } from "react-native-reanimated";
import { placeHeight, placeStyles } from "../ui/place-row.js";
import { menuItemAt, menuItemId } from "../ui/menu-items.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";
import { useSelectedHostClient } from "../ui/mobile-client-context.js";
import { ActionLine, RowSubtitle, type ActionLineValue } from "../ui/action-line.js";
import { screenAction, useScreenAction } from "../ui/client-feedback.js";
import { useAppForeground } from "../ui/foreground.js";
import { useWorkspaceRow } from "../voice/workspace-items.js";
import { doneIcon } from "./done-icon.js";
import { copyThreadLink } from "./thread-link.js";

/**
 * One of the reader's tasks, from the shared task list (`taskList` in `@opensteer/client/host`)
 * and nothing else, in one of two forms.
 *
 * Plain (`plain`), as Tasks and the drawer's recent tasks draw it: the title on the ground, at
 * reading size and regular weight, bright while it wants the reader (asking, or finished and
 * unread) and soft otherwise. One small mark in a fixed leading column says its state, so every
 * title starts on the same edge: an amber dot while it asks something, the working spinner while
 * it works, an ember dot once it finished unread, nothing once read. Only a task
 * with work under way has a second line, which says it.
 *
 * Full, as search and Done draw it: its subject mark, title and state — an amber dot while it
 * asks something, a spinner, waiting or failure words, with a separate unread dot and finished
 * time. What it asks is in the task, and read out with the row.
 *
 * Setting a finished task aside, or bringing one back, is a long press: the
 * same native menu a task's bubble in a conversation opens, and an action a
 * screen reader offers on the row itself.
 */

/** The column a full row's mark sits in, at the mark's own width. */
const markColumn = 20;

/** Where a full row's words start, past the mark's column; other text in a task list lines up here. */
export const taskTextInset = space[12] + markColumn + space[12];

/**
 * The leading column a plain row's one mark stands in, from the row's own edge: the mark is
 * centred in it, so the title, and anything that lines up with the titles, starts this far in.
 */
export const plainTaskTextInset = 24;

/** A plain row's least height: one line at reading size with calm air above and below. */
export const plainRowHeight = 52;
export const plainRowSize = { minHeight: plainRowHeight, paddingVertical: space[8] } as const;

// The branch starts below the chevron. Its tip shares the task's status column,
// so a missing mark never changes the title's position.
const branchInset = space[14];
const railStart = plainTaskTextInset / 2;
const branchPadding = space[6];
export type TaskBranch = { readonly active: boolean; readonly last: boolean };

/** The short line under the chevron belongs to the heading, above the first row's native menu. */
export function TaskGroupStem({ active }: { active: boolean }): ReactNode {
  return (
    <View
      pointerEvents="none"
      style={[styles.rail, styles.stem, active ? styles.activeBranch : styles.idleBranch]}
    />
  );
}

/** What an asking row says when neither its caller nor the task names the question. */
export const askFallback = "Waiting for your answer";

/** Where a row is listed, which decides the one thing a long press can do with it. */
export type TaskShelf = "open" | "done";

const noMore: readonly TaskMenuItem[] = [];

/** An item a row's menu offers besides Done or Reopen. */
export interface TaskMenuItem {
  readonly title: string;
  readonly icon?: SFSymbolName;
  readonly destructive?: boolean;
  readonly onPress: () => void;
}

export interface TaskRowProps {
  /**
   * What an asking task asks, as its second line. Without one the row says its own line, or
   * that it is waiting for an answer.
   */
  readonly ask?: string | null;
  /** The reader has an unsent reply here. */
  readonly drafted?: boolean;
  readonly hostClient: HostClient | null;
  readonly live: boolean;
  /** Items a phone interface adds to the row's menu, after its own Done or Reopen. */
  readonly menu?: readonly TaskMenuItem[] | undefined;
  readonly onPressIn?: ((threadId: string) => void) | undefined;
  /** Content width of the list holding this row. */
  readonly rowWidth?: number | undefined;
  readonly onOpen: (threadId: string) => void;
  readonly onSetDone: (row: TaskRow, done: boolean) => void;
  readonly row: TaskRow;
  /** Who started it, said by a full row; a plain row leaves it out. */
  readonly origin?: readonly SentencePart[] | undefined;
  /**
   * The calm form, for a list read at a glance (Tasks, the drawer): the title on the ground
   * with one mark of state in a leading column, and a second line only for its work under way.
   * No subject mark, no time, no words of state.
   */
  readonly plain?: boolean | undefined;
  readonly branch?: TaskBranch | undefined;
  /** The drawer is a narrow column, whose large rows are a step smaller: a chat's is one. */
  readonly compact?: boolean | undefined;
  readonly selected: boolean;
  readonly shelf: TaskShelf;
  /** When it stopped, from `taskTime`, read by the list as it draws; a plain row leaves it out. */
  readonly time: string | null;
}

function TaskReminderSheet({
  onClose,
  onRemind,
}: {
  readonly onClose: () => void;
  readonly onRemind: (until: string) => void;
}): ReactNode {
  const foreground = useAppForeground();
  useMinuteClock(foreground);
  const [, setRefreshTick] = useState(0);
  const [custom, setCustom] = useState<CustomReminderDraft>(() => createCustomReminderDraft());
  const [past, setPast] = useState(false);
  const [presetNotice, setPresetNotice] = useState<string | null>(null);
  const forceRefresh = () => setRefreshTick((tick) => tick + 1);

  useEffect(() => {
    if (foreground) setRefreshTick((tick) => tick + 1);
  }, [foreground]);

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

  const submitCustom = () => {
    const resolution = resolveCustomReminderDraft(custom, new Date(), reminderTimeZone());
    if (resolution.kind === "ready") {
      setPast(false);
      setPresetNotice(null);
      onRemind(resolution.until);
      return;
    }
    if (resolution.kind === "zone-changed") {
      setPast(false);
      setPresetNotice(null);
      forceRefresh();
      return;
    }
    setPast(true);
  };

  return (
    <Sheet title="Remind me" open onClose={onClose}>
      {choices.map(({ until, label }) => (
        <Pressable
          key={until}
          accessibilityRole="button"
          style={{ paddingVertical: space[12] }}
          onPress={() => pickPreset(until)}
        >
          <AppText>{label}</AppText>
        </Pressable>
      ))}
      <AppText role="caption" tone="muted">
        Time zone: {reminderTimeZoneLabel(renderedTimeZone, previewDate)}
      </AppText>
      <TextInput
        value={custom.value}
        onChangeText={(value) => {
          const shownZone = renderedZoneRef.current;
          setCustom((current) => editCustomReminderDraft(current, value, shownZone));
          setPast(false);
          setPresetNotice(null);
        }}
        placeholder="YYYY-MM-DD HH:MM"
        placeholderTextColor={color.muted}
        style={{ color: color.text, paddingVertical: space[12] }}
        accessibilityLabel="Custom date and time"
      />
      <Pressable accessibilityRole="button" onPress={submitCustom}>
        <AppText>Set custom reminder</AppText>
      </Pressable>
      {zoneConflict ? (
        <>
          <ActionLine
            line={{
              key: `zone:${zoneConflict.enteredTimeZone}:${zoneConflict.currentTimeZone}:${custom.value}`,
              text: customReminderZoneMessage(zoneConflict, now),
              tone: "muted",
            }}
          />
          {zoneConflict.originalUntil && zoneConflict.originalAhead ? (
            <Pressable
              accessibilityRole="button"
              style={{ paddingVertical: space[12] }}
              onPress={() => confirmInstant(zoneConflict.originalUntil!)}
            >
              <AppText>
                Keep original (
                {reminderTimeInZone(zoneConflict.originalUntil, zoneConflict.currentTimeZone)})
              </AppText>
            </Pressable>
          ) : null}
          {zoneConflict.currentUntil && zoneConflict.currentAhead ? (
            <Pressable
              accessibilityRole="button"
              style={{ paddingVertical: space[12] }}
              onPress={() => confirmInstant(zoneConflict.currentUntil!)}
            >
              <AppText>
                Use {reminderTimeInZone(zoneConflict.currentUntil, zoneConflict.currentTimeZone)}
              </AppText>
            </Pressable>
          ) : null}
        </>
      ) : null}
      {presetNotice ? (
        <ActionLine
          line={{
            key: `preset:${renderedTimeZone}:${presetNotice}`,
            text: presetNotice,
            tone: "muted",
          }}
        />
      ) : null}
      {past ? (
        <ActionLine
          line={{ key: "past", text: "Choose a time that is still to come.", tone: "danger" }}
        />
      ) : null}
    </Sheet>
  );
}

export const TaskRowView = memo(function TaskRowView(props: TaskRowProps): ReactNode {
  const { row, time, branch } = props;
  const branchColor = branch?.active ? styles.activeBranch : styles.idleBranch;
  const menu = useRef<MenuComponentRef>(null);
  const move = shelfMove(row);
  const [reminderOpen, setReminderOpen] = useState(false);
  const [changingIcon, setChangingIcon] = useState(false);
  const client = props.hostClient;
  const reportFailure = useReportFailure();
  const change = (action: Promise<unknown>, words: string) => {
    setReminderOpen(false);
    void action.catch(reportFailure(words));
  };
  // After Mark Done: when it comes back, where it stands, how it looks, and its link.
  const more: readonly TaskMenuItem[] = [
    // A chat stands over the list for good, so it is never put away until later.
    ...(client && !row.done && !row.chat
      ? [
          {
            icon: "clock" as const,
            title: row.snoozedUntil ? "Wake now" : "Remind me…",
            onPress: () =>
              row.snoozedUntil
                ? change(remindTask(client, row.threadId, null), "wake this task")
                : setReminderOpen(true),
          },
        ]
      : []),
    ...(client && !row.unread
      ? [
          {
            icon: "circle" as const,
            title: "Mark unread",
            onPress: () => change(markTaskUnread(client, row.threadId), "mark this task unread"),
          },
        ]
      : []),
    ...(props.menu ?? noMore),
    ...(client
      ? [
          {
            icon: "square.grid.2x2" as const,
            title: "Change icon…",
            onPress: () => setChangingIcon(true),
          },
        ]
      : []),
    ...(client
      ? [
          {
            icon: "link" as const,
            title: "Copy link",
            onPress: () =>
              void copyThreadLink(client.getSnapshot().deploymentId ?? null, row.threadId),
          },
        ]
      : []),
  ];
  const held = move !== null || more.length > 0;
  const asking = row.tone === "asking";
  const plain = props.plain === true;
  // The native menu sizes itself to what it holds, so a row inside it is
  // given the width the list gave the row.
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);
  const width = props.rowWidth ?? measuredWidth;
  const inMenu = held && width !== null;
  // Done or Reopen from a menu or a swipe answers here, in the second line's place.
  const line = useTaskDoneLine(props.hostClient, row.threadId);
  const ask = asking ? askOf(props.ask ?? null, row) : null;
  const subtitle = line ?? row.workLine;
  const startedBy = plain || !props.origin ? null : phoneSentence(props.origin);
  const drafted = props.drafted === true;
  // What a screen reader hears of a limit changes with the words beside it, when the limit resets.
  const limit = useTaskUsageLimitLabel(row);
  const moveItem =
    move === null ? [] : [{ id: "move", image: doneIcon(move), title: move.label } as const];
  // The menu and a screen reader's actions offer the same, in the same order: turning a chat off
  // comes last.
  const offered = [
    ...(move?.ends ? [] : moveItem),
    ...more.map((item, index) => ({
      id: `more:${menuItemId(more, index)}`,
      title: item.title,
      ...(item.icon === undefined ? {} : { image: item.icon }),
      ...(item.destructive === true ? { attributes: { destructive: true } } : {}),
    })),
    ...(move?.ends ? moveItem : []),
  ];
  const pick = (id: string): void => {
    if (id === "move" && move !== null) props.onSetDone(row, move.done);
    else if (id.startsWith("more:")) menuItemAt(more, id.slice("more:".length))?.onPress();
  };

  // Held for the voice reading of the list, and for a screen reader to come back to.
  const node = useRef<HostInstance>(null);
  const register = useWorkspaceRow(row.threadId);
  const hold = useCallback(
    (view: ViewInstance | null) => {
      node.current = view;
      return register?.(view);
    },
    [register],
  );

  const pressable = {
    ref: hold,
    accessibilityActions: offered.map(({ id, title }) => ({ label: title, name: id })),
    accessibilityHint: row.chat ? "Opens this chat" : "Opens this task",
    accessibilityLabel: `${ask === null ? taskRowLabel(row) : askingLabel(row, ask)}${
      drafted ? `, ${draftPenLabel}` : ""
    }${startedBy ? ` — ${startedBy}` : ""}`,
    accessibilityRole: "button",
    accessibilityState: { selected: props.selected },
    onAccessibilityAction: (event: AccessibilityActionEvent) => pick(event.nativeEvent.actionName),
    onLongPress:
      // Android's menu opens from this handle; iOS opens its context menu
      // from the long press itself.
      held && Platform.OS === "android" ? () => menu.current?.show() : undefined,
    onPress: () => props.onOpen(row.threadId),
    onPressIn: props.onPressIn === undefined ? undefined : () => props.onPressIn?.(row.threadId),
  } as const;

  const content = row.chat ? (
    <Pressable
      {...pressable}
      style={({ pressed }) => [
        plain ? placeStyles.row : styles.row,
        plain && { minHeight: props.compact ? placeHeight.compact : placeHeight.regular },
        inMenu && { width },
        pressed && styles.pressed,
      ]}
    >
      <ContactLine
        mark={taskMark(row)}
        name={row.title}
        bright={asking || row.unread || props.selected}
        compact={props.compact === true}
        place={plain}
        subtitle={
          line ? (
            <RowSubtitle line={line} subtitle={null} />
          ) : limit ? (
            <AppText
              maxFontSizeMultiplier={controlFontScaleLimit}
              numberOfLines={1}
              role="caption"
              tone="muted"
            >
              {limit}
            </AppText>
          ) : null
        }
      >
        {drafted ? <DraftPen /> : null}
        {asking || row.tone === "waiting" || row.unread ? (
          <PlainMark live={false} row={row} />
        ) : row.chat.typing ? (
          <TypingDots inline still={!props.live} />
        ) : time ? (
          <Time text={time} />
        ) : null}
      </ContactLine>
    </Pressable>
  ) : plain ? (
    <Pressable
      {...pressable}
      style={({ pressed }) => [
        styles.plain,
        inMenu && { width },
        branch && styles.grouped,
        pressed && styles.pressed,
      ]}
    >
      {branch && !branch.last ? (
        <View pointerEvents="none" testID="task-branch-rail" style={[styles.rail, branchColor]} />
      ) : null}
      <View style={[styles.plainLine, branch && styles.branchLine]}>
        {branch ? (
          <View
            pointerEvents="none"
            testID="task-branch-elbow"
            style={[styles.elbow, branchColor]}
          />
        ) : null}
        <View style={[styles.plainMark, branch && styles.groupMark]} testID="task-row-mark">
          <PlainMark live={props.live} row={row} />
        </View>
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role={props.selected ? "action" : "body"}
          style={[
            styles.grow,
            asking || row.unread || props.selected ? styles.bright : styles.title,
          ]}
        >
          {row.title}
        </AppText>
        {row.tone === "stopped" ? <Stopped /> : null}
        {drafted ? <DraftPen /> : null}
      </View>
      {line !== null ? (
        <View style={[styles.plainSecond, branch && styles.groupSecond]}>
          <RowSubtitle line={line} subtitle={null} />
        </View>
      ) : row.workLine === null ? null : (
        <View style={[styles.plainSecond, branch && styles.groupSecond]}>
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="secondary"
            tone="muted"
          >
            {row.workLine}
          </AppText>
        </View>
      )}
    </Pressable>
  ) : (
    <Pressable
      {...pressable}
      style={({ pressed }) => [
        styles.row,
        inMenu && { width },
        props.selected && styles.selected,
        pressed && (props.selected ? styles.selectedPressed : styles.pressed),
      ]}
    >
      <TaskMark mark={taskMark(row)} quiet={row.quiet && !props.selected} />
      {subtitle === null && startedBy === null ? (
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="secondary"
          style={[styles.grow, titleStyle(row, props.selected)]}
        >
          {row.title}
        </AppText>
      ) : (
        <View style={styles.grow}>
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="secondary"
            style={titleStyle(row, props.selected)}
          >
            {row.title}
          </AppText>
          {startedBy ? (
            <AppText numberOfLines={1} role="caption" tone="muted">
              {startedBy}
            </AppText>
          ) : null}
          {subtitle === null ? null : line === null ? (
            <AppText
              maxFontSizeMultiplier={controlFontScaleLimit}
              numberOfLines={1}
              role="caption"
              tone="muted"
            >
              {row.workLine}
            </AppText>
          ) : (
            <RowSubtitle line={line} subtitle={null} />
          )}
        </View>
      )}
      <TaskRowState drafted={drafted} live={props.live} row={row} shelf={props.shelf} time={time} />
    </Pressable>
  );

  if (!held) return content;
  const wrapped = inMenu ? (
    <MenuView
      actions={offered}
      colorScheme="dark"
      onPressAction={({ nativeEvent }) => pick(nativeEvent.event)}
      ref={menu}
      shouldOpenOnLongPress
    >
      {content}
    </MenuView>
  ) : (
    content
  );
  return (
    <>
      {changingIcon && client ? (
        <TaskIconPicker
          hostClient={client}
          threadId={row.threadId}
          onClose={() => setChangingIcon(false)}
          onDismiss={() => {
            const handle = findNodeHandle(node.current);
            if (typeof handle === "number") AccessibilityInfo.setAccessibilityFocus(handle);
          }}
        />
      ) : null}
      {reminderOpen && client ? (
        <TaskReminderSheet
          onClose={() => setReminderOpen(false)}
          onRemind={(until) => change(remindTask(client, row.threadId, until), "set this reminder")}
        />
      ) : null}
      {props.rowWidth === undefined ? (
        <View onLayout={(event) => setMeasuredWidth(event.nativeEvent.layout.width)}>
          {wrapped}
        </View>
      ) : (
        wrapped
      )}
    </>
  );
}, sameTaskRowProps);

/**
 * State in its own words; unread is never used as task identity. A task with
 * nothing to say draws nothing, so its title keeps the row's width. A task that
 * asks something wears an amber dot: the question itself is in the task.
 */
export function TaskRowState(
  props: Pick<TaskRowProps, "drafted" | "live" | "row" | "shelf" | "time">,
): ReactNode {
  const { live, row, shelf, time } = props;
  const drafted = props.drafted === true;
  const reducedMotion = useReducedMotion();
  const foreground = useAppForeground();
  const limit = useTaskUsageLimitLabel(row);
  // Once the pill says the connection is interrupted, "working" holds still.
  const tone =
    row.tone === "asking" ? (
      <AskingDot />
    ) : row.tone === "working" ? (
      reducedMotion || !live || !foreground ? (
        <Symbol name="circle.dotted" size={16} tint={color.ember} />
      ) : (
        <ActivityIndicator color={color.ember} size="small" style={styles.spinner} />
      )
    ) : row.tone === "failed" ? (
      <AppText role="caption" tone={limit === null ? "danger" : "muted"}>
        {limit ?? "Couldn't finish"}
      </AppText>
    ) : row.tone === "stopped" ? (
      <Stopped />
    ) : row.tone === "waiting" ? (
      <AppText role="caption" tone="muted">
        {row.failureCode === runTerminationUnprovenCode ? "Couldn’t confirm it stopped" : "Waiting"}
      </AppText>
    ) : null;
  const when =
    time !== null && (row.tone === "finished" || shelf === "done") ? <Time text={time} /> : null;
  if (tone === null && !drafted && !row.unread && when === null && !row.badge) return null;
  return (
    <View style={styles.state}>
      {row.badge ? (
        <View accessible={false} style={styles.workCount}>
          <Symbol name="person.2" size={12} tint={color.muted} />
          <AppText role="caption" tone="muted">
            {row.badge}
          </AppText>
        </View>
      ) : null}
      {tone}
      {drafted ? <DraftPen /> : null}
      {row.unread ? <UnreadDot /> : null}
      {when}
    </View>
  );
}

function Stopped() {
  return (
    <AppText role="caption" tone="muted">
      Stopped
    </AppText>
  );
}

/** Something asked of the reader. */
export function AskingDot(): ReactNode {
  return <View style={styles.asking} />;
}

/**
 * A plain row's one mark of state: amber while it asks, the working spinner (still, under Reduce
 * Motion or once the connection is interrupted) while it works or waits on its work, an ember dot
 * once it finished unread, and nothing once it has been read.
 */
export function PlainMark(props: {
  readonly live: boolean;
  readonly row: Pick<TaskRow, "tone" | "unread">;
}): ReactNode {
  const { live, row } = props;
  const reducedMotion = useReducedMotion();
  const foreground = useAppForeground();
  if (row.tone === "asking") return <View style={[styles.plainDot, styles.askingFill]} />;
  if (row.tone === "working" || row.tone === "waiting")
    return reducedMotion || !live || !foreground || row.tone === "waiting" ? (
      <Symbol name="circle.dotted" size={14} tint={color.ember} />
    ) : (
      <ActivityIndicator color={color.ember} size="small" style={styles.plainSpinner} />
    );
  if (row.unread) return <View style={[styles.plainDot, styles.unreadFill]} />;
  return null;
}

/**
 * Whoever a chat is with: their avatar and name, then what the row says of them. In the drawer it
 * is one of the large rows (`place`), beside the places it goes to; in Search, a row like the rest.
 */
export function ContactLine(props: {
  /** It wants the reader, or is open. */
  readonly bright?: boolean;
  readonly children?: ReactNode;
  readonly compact: boolean;
  readonly mark: TaskMarkValue;
  readonly name: string;
  readonly place: boolean;
  readonly subtitle?: ReactNode;
}): ReactNode {
  const { place } = props;
  return (
    <>
      <View style={place && placeStyles.mark}>
        <ContactAvatar mark={props.mark} name={props.name} size={place ? 26 : 20} />
      </View>
      <View style={place ? placeStyles.label : styles.grow}>
        <AppText
          maxFontSizeMultiplier={place ? heroFontScaleLimit : controlFontScaleLimit}
          numberOfLines={place ? 2 : 1}
          role={place ? "place" : "secondary"}
          style={[
            place && props.compact && placeStyles.labelCompact,
            props.bright ? styles.bright : styles.title,
          ]}
        >
          {props.name}
        </AppText>
        {props.subtitle}
      </View>
      <View style={placeStyles.trail}>{props.children}</View>
    </>
  );
}

/** What an asking row is read out with: its caller's ask, its own line, or that it waits. */
function askOf(ask: string | null, row: TaskRow): string {
  const said = ask ?? row.line;
  return said.trim() === "" ? askFallback : said;
}

/** An asking row, read out with what it asks rather than a state word. */
function askingLabel(row: TaskRow, ask: string): string {
  const head = row.unread ? `${row.title}, unread` : row.title;
  return ask === askFallback
    ? `${head}, ${askFallback.toLocaleLowerCase()}`
    : `${head}, asks: ${ask}`;
}

export function UnreadDot(): ReactNode {
  return <View style={styles.unread} />;
}

export const draftPenLabel = "unsent reply";

/** Something written here and not sent: quieter than any state it sits beside. */
export function DraftPen(): ReactNode {
  return <Symbol name="pencil" size={13} tint={color.muted} />;
}

/** Unread work and questions read bright; settled work the reader has seen steps back. */
function titleStyle(row: TaskRow, selected: boolean): { readonly color: string } {
  if (row.tone === "asking") return styles.strong;
  if (row.unread) return styles.bright;
  return row.quiet && !selected ? styles.quiet : styles.title;
}

/**
 * The shared task state decides the action, independently of its unread shelf.
 */
function shelfMove(row: TaskRow) {
  if (!row.canBeDone) return null;
  const { done } = row;
  const chat = row.chat !== undefined;
  return { done: !done, ends: chat && !done, label: taskDoneLabel({ chat, done }) };
}

function Time(props: { readonly text: string }): ReactNode {
  return (
    <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" style={styles.time}>
      {props.text}
    </AppText>
  );
}

function sameTaskRowProps(left: TaskRowProps, right: TaskRowProps): boolean {
  return (
    left.drafted === right.drafted &&
    left.ask === right.ask &&
    left.origin === right.origin &&
    left.plain === right.plain &&
    left.compact === right.compact &&
    left.branch?.active === right.branch?.active &&
    left.branch?.last === right.branch?.last &&
    left.hostClient === right.hostClient &&
    (left.live === right.live || !(left.row.tone === "working" || left.row.chat?.typing)) &&
    left.onOpen === right.onOpen &&
    left.onPressIn === right.onPressIn &&
    left.onSetDone === right.onSetDone &&
    left.menu === right.menu &&
    left.selected === right.selected &&
    left.shelf === right.shelf &&
    left.time === right.time &&
    left.rowWidth === right.rowWidth &&
    (left.row === right.row || sameTaskRow(left.row, right.row))
  );
}

const taskDoneWords = {
  done: {
    label: "mark this task Done",
    done: "marked Done",
    happened: "this task was marked Done",
  },
  // A chat's Done.
  end: { label: "turn this off", done: "turned off", happened: "this was turned off" },
  reopen: { label: "reopen this task", done: "reopened", happened: "this task was reopened" },
} as const;

const doneTaskSpec = {
  ...taskDoneWords.done,
  execute: (work: () => Promise<boolean>) => work(),
};
const endChatSpec = {
  ...taskDoneWords.end,
  execute: (work: () => Promise<boolean>) => work(),
};
const reopenTaskSpec = {
  ...taskDoneWords.reopen,
  execute: (work: () => Promise<boolean>) => work(),
};

function taskDoneSpec(hostClient: HostClient | null, threadId: string, done: boolean) {
  if (!done) return reopenTaskSpec;
  const thread = hostClient && heldThread(hostClient.getSnapshot(), threadId);
  return thread?.chat ? endChatSpec : doneTaskSpec;
}

/** Ties Done or Reopen, run from any menu, to the task's row and its screen. */
export function taskDoneKey(threadId: string, done: boolean): string {
  return `task-done:${done ? "done" : "reopen"}:${threadId}`;
}

/** What the last Done or Reopen of this task came to, while it is worth saying. */
export function useTaskDoneLine(
  hostClient: HostClient | null,
  threadId: string,
): ActionLineValue | null {
  const marking = useScreenAction(
    hostClient,
    taskDoneKey(threadId, true),
    taskDoneSpec(hostClient, threadId, true),
  );
  const reopening = useScreenAction(hostClient, taskDoneKey(threadId, false), reopenTaskSpec);
  return marking.line ?? reopening.line;
}

/**
 * Marks a task Done or reopens it under its review, as the task's one keyed
 * action: confirmed true once it changed. Out of reach there is nothing to
 * review, and the tap is answered as not sent.
 */
export function runTaskDone(
  hostClient: HostClient,
  threadId: string,
  done: boolean,
  review: ActionReview | null = reviewHostAction(hostClient, { kind: "task-done", threadId, done }),
): Promise<ActionOutcome<boolean>> {
  const action = screenAction(
    hostClient,
    taskDoneKey(threadId, done),
    taskDoneSpec(hostClient, threadId, done),
  );
  if (review === null) return action.run(() => Promise.resolve(false));
  // One change of a task at a time; the one already under way answers for both.
  if (action.getSnapshot().running) {
    review.cancel();
    return Promise.resolve({ kind: "confirmed", value: false });
  }
  return action
    .run(() => review.confirm())
    .then((outcome) => {
      if (outcome.kind === "not-sent") review.cancel();
      return outcome;
    });
}

/** A task's last Done or Reopen outcome, as a row's second line; nothing once it worked. */
export function TaskDoneLine(props: { readonly threadId: string }): ReactNode {
  const line = useTaskDoneLine(useSelectedHostClient(), props.threadId);
  return line === null ? null : <RowSubtitle line={line} subtitle={null} />;
}

/**
 * Sets a task aside in Done or brings it back, saying so to a screen reader,
 * whose row has just left from under it. What `taskDoneQuestion` asks is asked here first, so no
 * way to Done passes it by. The Host's answer moves the row; any other outcome is said in the
 * row's second line and under the composer. Once it is Done, `advance` hears the task that
 * followed it in the list as it stood when confirmed.
 */
export function setTaskDone(
  hostClient: HostClient,
  threadId: string,
  done: boolean,
  advance?: (next: string | null) => void,
): void {
  const review = reviewHostAction(hostClient, { kind: "task-done", threadId, done });
  const thread = done ? heldThread(hostClient.getSnapshot(), threadId) : null;
  const confirm = () => {
    const next = advance ? taskAfter(taskList(hostClient.getSnapshot()), threadId) : null;
    void runTaskDone(hostClient, threadId, done, review).then((outcome) => {
      if (outcome.kind !== "confirmed" || !outcome.value) return;
      AccessibilityInfo.announceForAccessibility(
        thread?.chat ? "Turned off" : done ? "Marked Done" : "Reopened",
      );
      if (done) advance?.(next);
    });
  };
  if (!review || !thread) return confirm();
  void checkTaskDone(hostClient, threadId, review, (question, accept) => {
    if (!question) return confirm();
    let dismissed = false;
    const dismiss = () => {
      dismissed = true;
      review.cancel();
    };
    Alert.alert(
      question.title,
      question.detail,
      [
        { text: question.keep, style: "cancel", onPress: dismiss },
        {
          text: question.confirm,
          style: thread.chat ? "default" : "destructive",
          onPress: () => {
            if (dismissed) return;
            dismissed = true;
            if (review.current()) void accept();
            else setTaskDone(hostClient, threadId, done, advance);
          },
        },
      ],
      // Android dismisses only what says it can be, by Back or a tap outside.
      { cancelable: true, onDismiss: dismiss },
    );
  });
}

const styles = StyleSheet.create({
  bright: { color: color.text },
  askingFill: { backgroundColor: color.amber },
  grow: { flex: 1, minWidth: 0 },
  state: { alignItems: "center", flexDirection: "row", gap: space[8], flexShrink: 0 },
  workCount: { alignItems: "center", flexDirection: "row", gap: space[4] },
  asking: { backgroundColor: color.amber, borderRadius: radius.full, height: 8, width: 8 },
  // On the list's ground, with air around one line at reading size and no rim, chosen or not.
  plain: {
    ...plainRowSize,
    borderRadius: radius.md,
    cursor: "pointer",
    gap: space[2],
    justifyContent: "center",
    paddingEnd: space[12],
  },
  plainDot: { borderRadius: radius.full, height: 8, width: 8 },
  plainLine: { alignItems: "center", flexDirection: "row", gap: space[8] },
  plainMark: {
    alignItems: "center",
    justifyContent: "center",
    marginEnd: -space[8],
    width: plainTaskTextInset,
  },
  plainSecond: { paddingStart: plainTaskTextInset },
  // The platform spinner, at a dot's quiet weight beside the title.
  plainSpinner: { transform: [{ scale: 0.7 }] },
  grouped: { minHeight: space[48], paddingVertical: branchPadding },
  groupMark: { marginStart: branchInset },
  groupSecond: { paddingStart: plainTaskTextInset + branchInset },
  branchLine: { flexGrow: 1 },
  // Position the elbow against the first line itself. It follows type scaling,
  // extra subtitle lines and the platform's minimum hit height without measuring.
  elbow: {
    position: "absolute",
    start: railStart,
    top: -branchPadding,
    bottom: "50%",
    width: branchInset,
    borderStartWidth: 1,
    borderBottomWidth: 1,
    borderBottomStartRadius: space[4],
  },
  rail: {
    position: "absolute",
    start: railStart,
    top: 0,
    bottom: 0,
    borderStartWidth: 1,
  },
  stem: { top: "auto", height: space[12] },
  idleBranch: { borderColor: mix(color.surface, color.text, 0.18) },
  activeBranch: { borderColor: mix(color.surface, color.text, 0.28) },
  selectedPressed: { ...material.platePressed },
  pressed: { ...material.quiet },
  quiet: { color: color.muted },
  row: {
    borderColor: "transparent",
    borderWidth: 1,
    cursor: "pointer",
    alignItems: "center",
    borderRadius: radius.md,
    flexDirection: "row",
    gap: space[12],
    minHeight: Platform.OS === "android" ? 48 : touchTarget,
    paddingHorizontal: space[12] - 1,
  },
  selected: { ...material.selected },
  // The platform spinner is a little larger than the state slot.
  spinner: { transform: [{ scale: 0.8 }] },
  strong: { color: color.text, fontWeight: "600" },
  time: { color: color.mutedDim, fontVariant: ["tabular-nums"] },
  title: { color: color.textSoft },
  unread: { backgroundColor: color.ember, borderRadius: radius.full, height: 7, width: 7 },
  unreadFill: { backgroundColor: color.ember },
});
