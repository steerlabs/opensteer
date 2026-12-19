import {
  listItemRows,
  taskGroupDeletion,
  taskGroupEmpty,
  taskGroupOffer,
  taskGroupState,
  taskGroupStep,
  taskGroupWords,
  taskList,
  taskOutOfGroup,
  type HostClient,
  type TaskGroupRows,
  type TaskList,
  type TaskListItem,
  type TaskRow,
} from "@opensteer/client/host";
import * as Haptics from "expo-haptics";
import {
  memo,
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Alert, I18nManager, Platform, Pressable, StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle, withTiming } from "react-native-reanimated";
import { duration } from "../ui/motion.js";
import { HoldMenu } from "../ui/hold-menu.js";
import { useHeldMenu } from "../ui/use-held-menu.js";
import {
  color,
  controlFontScaleLimit,
  groupIndent,
  material,
  radius,
  space,
  touchTarget,
} from "../theme.js";
import { NativeMenu, type NativeMenuOption } from "../thread/composer-menu.js";
import { actOnce, outcomeLine } from "../ui/client-feedback.js";
import { useMobileClient } from "../ui/mobile-client-context.js";
import { AppText } from "../ui/primitives.js";
import { Sheet } from "../ui/sheet.js";
import { Symbol } from "../ui/symbol.js";
import { GroupNameForm } from "./group-name.js";
import { placeGroup, placeTask, reportMenuAction } from "./task-place.js";
import {
  AskingDot,
  PlainMark,
  plainRowSize,
  plainTaskTextInset,
  taskTextInset,
  TaskGroupStem,
} from "./task-row.js";

type GroupAction = "new" | "rename" | "pin" | "unpin" | "up" | "down" | "delete";

/**
 * One row of a group, indented under its heading on a hairline that runs from the heading to the
 * group's last row, so where a group ends reads at a glance.
 */
export function InGroup(props: { readonly children: ReactNode }): ReactNode {
  return <View style={styles.inGroup}>{props.children}</View>;
}
type Panel =
  | { kind: "rename"; id: string }
  | { kind: "move"; threadId: string }
  | { kind: "create"; threadId?: string };

/** What a group's menu offers, in its sections. */
function choices(
  group: Pick<GroupSection["header"], "pinned" | "up" | "down"> & { readonly pinnable: boolean },
  choose: (action: GroupAction) => void,
  arrange?: (() => void) | undefined,
): readonly (readonly NativeMenuOption[])[] {
  const option = (
    id: GroupAction,
    label: string,
    icon: NonNullable<NativeMenuOption["icon"]>,
  ): NativeMenuOption => ({ icon, id, label, onPress: () => choose(id) });
  return [
    [
      option("new", "New task", "square.and.pencil"),
      option("rename", "Rename", "pencil"),
      ...(!group.pinnable
        ? []
        : group.pinned
          ? [option("unpin", "Unpin", "pin.slash")]
          : [option("pin", "Pin", "pin")]),
    ],
    [
      ...(arrange ? [arrangeOption(arrange)] : []),
      ...(group.up ? [option("up", "Move up", "arrow.up")] : []),
      ...(group.down ? [option("down", "Move down", "arrow.down")] : []),
    ],
    [{ ...option("delete", "Delete group…", "trash"), destructive: true }],
  ].filter((section) => section.length > 0);
}

/** One entry of Pinned or of the rest of the list: a task, or a group with its tasks. */
export type TaskEntry =
  { readonly key: string; readonly kind: "task"; readonly row: TaskRow } | GroupSection;

/**
 * Keep each task in exactly one section, including when a list is filtered: Pinned, then the
 * rest, each in the person's order, tasks and groups among each other. Without groups, every
 * task is in none.
 */
export function taskSections(
  list: TaskList,
  available: boolean,
  collapsed: ReadonlySet<string>,
  selected: string | null,
  matches?: (row: TaskRow) => boolean,
): { readonly pinned: readonly TaskEntry[]; readonly rest: readonly TaskEntry[] } {
  const kept = (rows: readonly TaskRow[]) => (matches ? rows.filter(matches) : rows);
  const task = (row: TaskRow): TaskEntry => ({ key: row.threadId, kind: "task", row });
  const part = (items: readonly TaskListItem[]) =>
    available
      ? items.flatMap((item): TaskEntry[] => {
          if (item.kind === "task") return kept([item.row]).map(task);
          const section = groupSection(item.group, list, collapsed, selected, matches);
          return section ? [section] : [];
        })
      : kept(listItemRows(items)).map(task);
  return { pinned: part(list.pinned), rest: part(list.items) };
}

export type GroupSection = NonNullable<ReturnType<typeof groupSection>>;

export function useTaskGroups(
  host: HostClient | null,
  list: TaskList | null,
  available: boolean,
  newTask: ((id: string) => void) | undefined,
  /** A group just made is in the list, where it stands: brought into view if out of it. */
  onCreated?: (groupId: string) => void,
) {
  const store = useMobileClient().collapsedTaskGroups;
  const collapsed = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [panel, show] = useState<Panel | null>(null);
  useEffect(() => {
    show(null);
  }, [host, available]);
  const [made, setMade] = useState<string | null>(null);
  useEffect(() => {
    if (made === null || !list?.groups.some(({ id }) => id === made)) return;
    setMade(null);
    onCreated?.(made);
  }, [list, made, onCreated]);
  const move = useCallback((threadId: string) => show({ kind: "move", threadId }), []);
  const create = useCallback(() => show({ kind: "create" }), []);
  const select = useCallback(
    (id: string, action: GroupAction) => {
      if (!host) return;
      if (action === "rename") return show({ kind: action, id });
      if (action === "new") return newTask?.(id);
      const snapshot = host.getSnapshot();
      const current = taskList(snapshot);
      const group = current.groups.find((item) => item.id === id);
      if (!group) return;
      if (action === "delete") {
        Alert.alert(`Delete “${group.name}”?`, taskGroupDeletion(group), [
          { text: "Cancel", style: "cancel" },
          {
            text: "Delete group",
            style: "destructive",
            onPress: () =>
              reportMenuAction(
                actOnce(
                  host,
                  {
                    label: "delete this group",
                    done: "deleted",
                    happened: "this group was deleted",
                  },
                  () => host.deleteTaskGroup(id),
                ),
                "Group deleted",
              ),
          },
        ]);
        return;
      }
      const [placement, words] =
        action === "pin" || action === "unpin"
          ? // To the top of Pinned, or of the rest, as a task is pinned and unpinned.
            [{ pinned: action === "pin", after: null }, action === "pin" ? "Pinned" : "Unpinned"]
          : action === "up"
            ? [taskGroupStep(current, id, -1), "Moved up"]
            : [taskGroupStep(current, id, 1), "Moved down"];
      if (placement) reportMenuAction(placeGroup(host, id, placement), words);
    },
    [host, newTask],
  );

  return {
    collapsed,
    select,
    toggle: store.toggle,
    move: available ? move : null,
    create: available ? create : null,
    sheet:
      available && host && list && panel ? (
        <GroupSheet host={host} list={list} onCreated={setMade} panel={panel} show={show} />
      ) : null,
  };
}

type GroupControls = Pick<ReturnType<typeof useTaskGroups>, "select" | "toggle">;

/** Search opens matching groups without changing how the reader left them. */
function groupSection(
  group: TaskGroupRows,
  list: TaskList,
  collapsed: ReadonlySet<string>,
  selected: string | null,
  matches?: (row: TaskRow) => boolean,
) {
  const rows = matches ? group.rows.filter(matches) : group.rows;
  if (matches && !rows.length) return null;
  const closed = !matches && collapsed.has(group.id);
  const current = rows.some((row) => row.threadId === selected);
  return {
    key: `group:${group.id}`,
    kind: "group" as const,
    rows: closed ? [] : rows,
    header: {
      id: group.id,
      name: group.name,
      count: rows.length,
      more: list.hasMore,
      pinned: group.pinned,
      // A step past one task or group of the part of the list it stands in.
      up: taskGroupStep(list, group.id, -1) !== null,
      down: taskGroupStep(list, group.id, 1) !== null,
      closed,
      filtered: !!matches,
      current,
      ...taskGroupState(closed ? rows : []),
    },
  };
}

function arrangeOption(onPress: () => void): NativeMenuOption {
  return { icon: "arrow.up.arrow.down", id: "arrange", label: "Arrange Tasks…", onPress };
}

/** The menu beside the list's own heading: a new group, and arranging every task by hand. */
export function ListOptions(props: {
  readonly onArrange: (() => void) | null;
  readonly onNewGroup: () => void;
}): ReactNode {
  const { onArrange, onNewGroup } = props;
  return (
    <MoreMenu
      label="Task list options"
      options={[
        {
          icon: "plus.square.on.square",
          id: "create",
          label: "New group…",
          onPress: onNewGroup,
        },
        ...(onArrange ? [arrangeOption(onArrange)] : []),
      ]}
    />
  );
}

const claim = () => true;

function MoreMenu(props: {
  readonly label: string;
  readonly options: ComponentProps<typeof NativeMenu>["options"];
}): ReactNode {
  return (
    // The menu belongs to the system, so React Native sees a tap nobody took: claimed here, it
    // does not reach the drawer's ground, which closes on one.
    <View onStartShouldSetResponder={claim}>
      <NativeMenu
        accessibilityLabel={props.label}
        options={props.options}
        style={styles.more}
        triggerStyle={styles.more}
      >
        <Symbol name="ellipsis" tint={color.muted} size={18} />
      </NativeMenu>
    </View>
  );
}

function GroupChevron({ closed }: { closed: boolean }) {
  const rtl = I18nManager.isRTL;
  const style = useAnimatedStyle(() => ({
    transform: [
      {
        rotate: withTiming(closed ? "0deg" : rtl ? "-90deg" : "90deg", { duration: duration.exit }),
      },
    ],
  }));
  return (
    <Animated.View style={style}>
      <Symbol
        name={rtl ? "chevron.left" : "chevron.right"}
        tint={color.muted}
        size={Platform.OS === "android" ? 18 : 14}
      />
    </Animated.View>
  );
}

export const TaskGroupHeader = memo(function TaskGroupHeader(
  props: GroupSection["header"] &
    GroupControls & {
      live: boolean;
      /** Match the plain task rows in the sidebar. */
      plain?: boolean;
      /** The Home takes it into Pinned. */
      pinnable: boolean;
      rowWidth?: number | undefined;
      onArrange?: (() => void) | undefined;
    },
) {
  const { id, name, count, more, asking, working, unread, closed, plain, select } = props;
  const inset = plain ? plainTaskTextInset : taskTextInset;
  const words = taskGroupWords(name, count, more, { asking, unread, working });
  const menu = choices(props, (action) => select(id, action), props.onArrange);
  const actions = menu.flat();
  const held = useHeldMenu(actions, false);
  const current = props.current && closed;
  const showMenu = !plain || !closed;
  // The iOS context menu needs its label's actual width, as on a task row.
  // Custom phone layouts can nest the list inside a narrower column.
  const [measured, setMeasured] = useState<number | null>(null);
  const width =
    props.rowWidth === undefined ? measured : props.rowWidth - (showMenu ? menuSize : 0);
  const status = asking ? (
    <AskingDot />
  ) : working || unread ? (
    <PlainMark live={props.live} row={{ tone: working ? "working" : "finished", unread }} />
  ) : null;
  const title = (
    <Pressable
      accessibilityRole={props.filtered ? "header" : "button"}
      accessibilityLabel={current ? `${words.label}, contains current task` : words.label}
      accessibilityState={{ expanded: !closed }}
      accessibilityActions={held.actions}
      onAccessibilityAction={held.onAction}
      onLongPress={plain ? held.hold : undefined}
      onPress={props.filtered ? undefined : () => props.toggle(id)}
      style={({ pressed }) => [
        styles.heading,
        plain ? plainRowSize : styles.fill,
        plain && width !== null && { width },
        plain && closed && styles.closed,
        pressed && (plain ? styles.plainPressed : styles.pressed),
      ]}
    >
      <View style={[styles.chevron, { width: inset }]}>
        {props.filtered ? null : plain ? (
          <GroupChevron closed={closed} />
        ) : (
          <Symbol name={closed ? "chevron.right" : "chevron.down"} tint={color.muted} size={14} />
        )}
      </View>
      <View style={styles.words}>
        <AppText
          role={plain ? (current ? "action" : "bodyMedium") : "secondaryMedium"}
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          style={styles.name}
          tone={plain ? (!closed || current || asking || unread ? "default" : "soft") : "muted"}
        >
          {name}
        </AppText>
        {plain ? status : null}
        {words.count && (!plain || closed) ? (
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            role="caption"
            tone="muted"
            style={plain && styles.total}
          >
            {words.count}
          </AppText>
        ) : null}
        {plain ? null : status}
        {!plain && asking ? (
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            role="caption"
            style={styles.asking}
          >
            {asking}
          </AppText>
        ) : null}
      </View>
    </Pressable>
  );
  return (
    <>
      <View style={[styles.row, !plain && styles.section, !plain && current && styles.current]}>
        {plain ? (
          <View
            style={styles.fill}
            onLayout={
              props.rowWidth === undefined
                ? (event) => setMeasured(event.nativeEvent.layout.width)
                : undefined
            }
          >
            {width === null ? (
              title
            ) : (
              <HoldMenu items={actions} menuRef={held.menuRef} title={name}>
                {title}
              </HoldMenu>
            )}
          </View>
        ) : (
          title
        )}
        {plain && !closed && count > 0 && <TaskGroupStem active={props.current} />}
        {showMenu && <MoreMenu label={`More actions for ${name}`} options={menu} />}
        {plain ? null : (
          <Pressable
            accessibilityLabel={`New task in ${name}`}
            accessibilityRole="button"
            onPress={() => select(id, "new")}
            style={({ pressed }) => [styles.more, styles.round, pressed && styles.pressed]}
          >
            <Symbol name="plus" tint={color.muted} size={18} />
          </Pressable>
        )}
      </View>
      {!closed && count === 0 ? (
        <View style={!plain && styles.inGroup}>
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            role="secondary"
            style={[styles.empty, { paddingStart: inset }]}
            tone="muted"
          >
            {taskGroupEmpty(more)}
          </AppText>
        </View>
      ) : null}
    </>
  );
});

function GroupSheet({
  host,
  list,
  onCreated,
  panel,
  show,
}: {
  host: HostClient;
  list: TaskList;
  onCreated: (id: string) => void;
  panel: Panel;
  show: (next: Panel | null) => void;
}): ReactNode {
  const close = () => show(null);
  const group = "id" in panel ? list.groups.find(({ id }) => id === panel.id) : undefined;
  const threadId = "threadId" in panel ? panel.threadId : undefined;
  const task = threadId
    ? list.open.find((row) => row.threadId === threadId && !row.done)
    : undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // As the sheet opened: the list moves the task at once, and the sheet, sliding away or waiting
  // for the Home, would otherwise change its title and its rows under the person's finger.
  const [offer] = useState(() => taskGroupOffer(task?.groupId ?? null));
  if (("id" in panel && !group) || (threadId && !task)) return null;
  const put = async (groupId: string | null) => {
    if (!task) return close();
    setBusy(true);
    const result = await placeTask(
      host,
      task.threadId,
      groupId === null
        ? taskOutOfGroup(list, task.groupId)
        : { pinned: false, groupId, after: null },
    );
    if (result.kind === "confirmed") {
      void Haptics.selectionAsync();
      return close();
    }
    setError(outcomeLine(result)?.text ?? "Couldn’t move this task.");
    setBusy(false);
  };
  const item = (key: string, title: string, press: () => void, checked?: boolean) => (
    <Pressable
      key={key}
      accessibilityRole="button"
      accessibilityState={checked === undefined ? {} : { checked }}
      disabled={busy}
      onPress={press}
      style={({ pressed }) => [styles.item, pressed && styles.pressed]}
    >
      <AppText role="body" numberOfLines={1} style={styles.name}>
        {title}
      </AppText>
      {checked ? <Symbol name="checkmark" size={18} tint={color.ember} /> : null}
    </Pressable>
  );
  const title = panel.kind === "move" ? offer.label : group ? "Rename group" : "New group";
  return (
    <Sheet open title={title} onClose={close}>
      {panel.kind !== "move" ? (
        <GroupNameForm
          host={host}
          renaming={group && { group, groups: list.groups }}
          threadId={task?.threadId}
          onClose={close}
          onCreated={onCreated}
        />
      ) : (
        <>
          {task &&
            list.groups.map(({ id, name }) =>
              item(
                id,
                name,
                // Already there, and not in Pinned: there is nowhere to move it.
                () => (id === task.groupId && !task.pinned ? close() : void put(id)),
                id === task.groupId,
              ),
            )}
          {item("create", "New group…", () =>
            show(task ? { kind: "create", threadId: task.threadId } : { kind: "create" }),
          )}
          {offer.remove ? item("remove", offer.remove, () => void put(null)) : null}
          {/* A move's own: the name form says its own. */}
          {error ? (
            <AppText role="secondary" tone="danger">
              {error}
            </AppText>
          ) : null}
        </>
      )}
    </Sheet>
  );
}

const menuSize = Platform.OS === "android" ? 48 : touchTarget;

const styles = StyleSheet.create({
  current: { backgroundColor: material.selected.backgroundColor, borderRadius: radius.md },
  fill: { flex: 1 },
  closed: { paddingEnd: space[16] },
  total: { marginStart: "auto", fontVariant: ["tabular-nums"] },
  row: { flexDirection: "row", alignItems: "center" },
  section: { marginTop: space[12] },
  heading: {
    minHeight: touchTarget,
    flexDirection: "row",
    alignItems: "center",
    borderRadius: radius.md,
  },
  chevron: { alignItems: "center" },
  words: { flex: 1, flexDirection: "row", alignItems: "center", gap: space[6] },
  more: { width: menuSize, height: menuSize, justifyContent: "center", alignItems: "center" },
  round: { borderRadius: radius.md },
  name: { flexShrink: 1 },
  asking: { color: color.amber },
  empty: { paddingBottom: space[8] },
  // The line stands in the middle of the indent.
  inGroup: {
    borderStartColor: color.lineStrong,
    borderStartWidth: StyleSheet.hairlineWidth,
    marginStart: groupIndent / 2,
    paddingStart: groupIndent / 2 - StyleSheet.hairlineWidth,
  },
  plainPressed: { ...material.quiet },
  pressed: { backgroundColor: color.surfacePressed },
  item: {
    minHeight: touchTarget,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: space[16],
    paddingVertical: space[10],
    borderRadius: radius.md,
  },
});
