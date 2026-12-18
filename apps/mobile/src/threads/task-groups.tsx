import {
  taskGroupDeletion,
  taskGroupEmpty,
  taskGroupState,
  taskGroupStep,
  taskGroupWords,
  taskList,
  type HostClient,
  type TaskGroupRows,
  type TaskList,
  type TaskRow,
} from "@opensteer/client/host";
import {
  normalizeTaskGroupName,
  TaskGroupNameSchema,
  taskGroupNameKey,
  taskGroupNameMaxLength,
} from "@opensteer/core";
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
import { AppText, Field, PrimaryButton } from "../ui/primitives.js";
import { Sheet } from "../ui/sheet.js";
import { Symbol } from "../ui/symbol.js";
import { placeGroup, placeTask, reportMenuAction } from "./task-place.js";
import {
  AskingDot,
  PlainMark,
  plainRowSize,
  plainTaskTextInset,
  taskTextInset,
  TaskGroupStem,
} from "./task-row.js";

type GroupAction = "new" | "rename" | "up" | "down" | "delete";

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
  up: boolean,
  down: boolean,
  choose: (action: GroupAction) => void,
  arrange?: (() => void) | undefined,
): readonly (readonly NativeMenuOption[])[] {
  const option = (
    id: GroupAction,
    label: string,
    icon: NonNullable<NativeMenuOption["icon"]>,
  ): NativeMenuOption => ({ icon, id, label, onPress: () => choose(id) });
  return [
    [option("new", "New task", "square.and.pencil"), option("rename", "Rename", "pencil")],
    [
      ...(arrange ? [arrangeOption(arrange)] : []),
      ...(up ? [option("up", "Move up", "arrow.up")] : []),
      ...(down ? [option("down", "Move down", "arrow.down")] : []),
    ],
    [{ ...option("delete", "Delete group…", "trash"), destructive: true }],
  ].filter((section) => section.length > 0);
}

/** One entry of the list below Pinned: a task in no group, or a group with its tasks. */
export type TaskEntry =
  { readonly key: string; readonly kind: "task"; readonly row: TaskRow } | GroupSection;

/**
 * Keep each task in exactly one section, including when a list is filtered: Pinned, then the
 * rest in the person's order, tasks and groups among each other. Without groups, every task is
 * in none.
 */
export function taskSections(
  list: TaskList,
  available: boolean,
  collapsed: ReadonlySet<string>,
  selected: string | null,
  matches?: (row: TaskRow) => boolean,
): { readonly pinned: readonly TaskRow[]; readonly rest: readonly TaskEntry[] } {
  const kept = (rows: readonly TaskRow[]) => (matches ? rows.filter(matches) : rows);
  const task = (row: TaskRow): TaskEntry => ({ key: row.threadId, kind: "task", row });
  const rest = available
    ? list.items.flatMap((item): TaskEntry[] => {
        if (item.kind === "task") return kept([item.row]).map(task);
        const section = groupSection(item.group, list, collapsed, selected, matches);
        return section ? [section] : [];
      })
    : kept(list.open).map(task);
  return { pinned: kept(list.pinned), rest };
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
        Alert.alert(`Delete “${group.name}”?`, taskGroupDeletion, [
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
      const after = taskGroupStep(current, id, action === "up" ? -1 : 1);
      if (after !== undefined)
        reportMenuAction(placeGroup(host, id, after), action === "up" ? "Moved up" : "Moved down");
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
      // A step past one task or group of the list below Pinned.
      up: taskGroupStep(list, group.id, -1) !== undefined,
      down: taskGroupStep(list, group.id, 1) !== undefined,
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
      rowWidth?: number | undefined;
      onArrange?: (() => void) | undefined;
    },
) {
  const { id, name, count, more, asking, working, unread, closed, plain, select } = props;
  const inset = plain ? plainTaskTextInset : taskTextInset;
  const words = taskGroupWords(name, count, more, { asking, unread, working });
  const menu = choices(props.up, props.down, (action) => select(id, action), props.onArrange);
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
        {plain && !closed && count > 0 && <TaskGroupStem active={props.current} />}
        {showMenu && <MoreMenu label={`More actions for ${name}`} options={menu} />}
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
    ? [...list.pinned, ...list.open].find((row) => row.threadId === threadId && !row.done)
    : undefined;
  const [value, setValue] = useState(group?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (("id" in panel && !group) || (threadId && !task)) return null;
  const finish = (message?: string) => {
    if (message) {
      setError(message);
      setBusy(false);
    } else {
      void Haptics.selectionAsync();
      close();
    }
  };
  const put = async (groupId: string | null) => {
    if (!task) return finish();
    setBusy(true);
    // Into a group, it goes atop it; out of one, directly below the group it leaves.
    const after = groupId === null ? task.groupId : null;
    const result = await placeTask(host, task.threadId, { pinned: false, groupId, after });
    finish(
      result.kind === "confirmed"
        ? undefined
        : (outcomeLine(result)?.text ?? "Couldn’t move this task."),
    );
  };
  const name = normalizeTaskGroupName(value);
  const valid = TaskGroupNameSchema.safeParse(name).success;
  const save = async () => {
    if (busy || !valid) return;
    const existing = list.groups.find(
      (item) => taskGroupNameKey(item.name) === taskGroupNameKey(name),
    );
    if (group && existing && existing.id !== group.id)
      return setError(`You already have a group called ${existing.name}.`);
    setBusy(true);
    // Made from a task, the group stands where the task stood and holds it, in one step; a name
    // the person already has is that group, and the task goes atop it.
    const result = await actOnce(
      host,
      { label: "save this group", done: "saved", happened: "this group was saved" },
      async () => {
        if (!group) return host.createTaskGroup(name, task?.threadId);
        if (name !== group.name) await host.renameTaskGroup(group.id, name);
        return group.id;
      },
    );
    if (result.kind !== "confirmed")
      return finish(outcomeLine(result)?.text ?? "Couldn’t save this group.");
    finish();
    if (!group) onCreated(result.value);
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
  const title = panel.kind === "move" ? "Move to group" : group ? "Rename group" : "New group";
  return (
    <Sheet open title={title} onClose={close}>
      {panel.kind !== "move" ? (
        <View style={styles.form}>
          <Field
            label="Group name"
            input={{
              autoFocus: true,
              // Android selects again after a first letter typed in an empty field, and the next
              // letter takes its place: only a name already there is selected.
              selectTextOnFocus: group !== undefined,
              maxLength: taskGroupNameMaxLength,
              value,
              editable: !busy,
              onChangeText: (text) => {
                setError(null);
                setValue(text);
              },
              returnKeyType: "done",
              onSubmitEditing: () => void save(),
            }}
          />
          <PrimaryButton
            label={group ? "Save" : "Create"}
            disabled={busy || !valid}
            onPress={() => void save()}
          />
        </View>
      ) : (
        <>
          {task && list.groups.length
            ? [...list.groups, { id: null, name: "No group" }].map(({ id, name }) =>
                item(
                  id ?? "none",
                  name,
                  // Already there, and not in Pinned: there is nowhere to move it.
                  () => (id === task.groupId && !task.pinned ? close() : void put(id)),
                  id === task.groupId,
                ),
              )
            : null}
          {item("create", "New group…", () =>
            show(task ? { kind: "create", threadId: task.threadId } : { kind: "create" }),
          )}
        </>
      )}
      {error ? (
        <AppText role="secondary" tone="danger">
          {error}
        </AppText>
      ) : null}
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
  form: { gap: space[16], padding: space[16] },
});
