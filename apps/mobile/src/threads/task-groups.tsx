import {
  taskGroupDeletion,
  taskGroupEmpty,
  taskGroupState,
  taskGroupStep,
  taskGroupWords,
  taskList,
  taskSection,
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
import { Alert, Pressable, StyleSheet, View } from "react-native";
import { color, controlFontScaleLimit, radius, space, touchTarget } from "../theme.js";
import { NativeMenu, type NativeMenuOption } from "../thread/composer-menu.js";
import { actOnce, outcomeLine } from "../ui/client-feedback.js";
import { useMobileClient } from "../ui/mobile-client-context.js";
import { AppText, Field, PrimaryButton } from "../ui/primitives.js";
import { Sheet } from "../ui/sheet.js";
import { Symbol } from "../ui/symbol.js";
import { placeTask } from "./task-place.js";
import { AskingDot, PlainMark } from "./task-row.js";

type GroupAction = "new" | "rename" | "up" | "down" | "delete";
type Panel =
  | { kind: "rename"; id: string }
  | { kind: "move"; threadId: string }
  | { kind: "create"; threadId?: string };

/** What a group's menu offers, in its sections. */
function choices(
  up: boolean,
  down: boolean,
  choose: (action: GroupAction) => void,
): readonly (readonly NativeMenuOption[])[] {
  const option = (
    id: GroupAction,
    label: string,
    icon: NonNullable<NativeMenuOption["icon"]>,
  ): NativeMenuOption => ({ icon, id, label, onPress: () => choose(id) });
  return [
    [option("new", "New task", "square.and.pencil"), option("rename", "Rename", "pencil")],
    [
      ...(up ? [option("up", "Move up", "arrow.up")] : []),
      ...(down ? [option("down", "Move down", "arrow.down")] : []),
    ],
    [{ ...option("delete", "Delete group…", "trash"), destructive: true }],
  ].filter((section) => section.length > 0);
}

/** Keep each task in exactly one section, including when a list is filtered. */
export function taskSections(
  list: TaskList,
  available: boolean,
  collapsed: ReadonlySet<string>,
  selected: string | null,
  matches?: (row: TaskRow) => boolean,
) {
  const kept = (rows: readonly TaskRow[]) => (matches ? rows.filter(matches) : rows);
  const recent = available ? taskSection(list, { pinned: false, groupId: null }) : list.open;
  const groups = available
    ? list.groups
        .map((group, index) => groupSection(group, index, list, collapsed, selected, matches))
        .filter((section) => section !== null)
    : [];
  return { pinned: kept(list.pinned), recent: kept(recent), groups };
}

export type GroupSection = ReturnType<typeof taskSections>["groups"][number];

export function useTaskGroups(
  host: HostClient | null,
  list: TaskList | null,
  available: boolean,
  newTask: ((id: string) => void) | undefined,
  /** A group just made is in the list: it is last, which may be out of sight. */
  onCreated?: () => void,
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
    onCreated?.();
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
      const change = (work: () => Promise<void>) =>
        void actOnce(
          host,
          { label: "change this group", done: "changed", happened: "this group changed" },
          work,
        ).then((outcome) => {
          const line = outcomeLine(outcome);
          if (line) Alert.alert(line.text);
          else void Haptics.selectionAsync();
        });
      if (action === "delete") {
        Alert.alert(`Delete “${group.name}”?`, taskGroupDeletion, [
          { text: "Cancel", style: "cancel" },
          {
            text: "Delete group",
            style: "destructive",
            onPress: () => change(() => host.deleteTaskGroup(id)),
          },
        ]);
        return;
      }
      const after = taskGroupStep(current.groups, id, action === "up" ? -1 : 1);
      if (after !== undefined) change(() => host.moveTaskGroup(id, after));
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
  index: number,
  list: TaskList,
  collapsed: ReadonlySet<string>,
  selected: string | null,
  matches?: (row: TaskRow) => boolean,
) {
  const rows = matches ? group.rows.filter(matches) : group.rows;
  if (matches && !rows.length) return null;
  const closed = !matches && collapsed.has(group.id);
  const hidden = closed && selected ? rows.filter((row) => row.threadId !== selected) : rows;
  return {
    key: `group:${group.id}`,
    kind: "group" as const,
    rows: closed ? rows.filter((row) => row.threadId === selected) : rows,
    header: {
      id: group.id,
      name: group.name,
      count: rows.length,
      more: list.hasMore,
      up: index > 0,
      down: index < list.groups.length - 1,
      closed,
      filtered: !!matches,
      ...taskGroupState(closed ? hidden : []),
    },
  };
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
        ...(onArrange
          ? [
              {
                icon: "arrow.up.arrow.down" as const,
                id: "arrange",
                label: "Arrange Tasks…",
                onPress: onArrange,
              },
            ]
          : []),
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

export const TaskGroupHeader = memo(function TaskGroupHeader(
  props: GroupSection["header"] &
    GroupControls & {
      live: boolean;
      /** Where the list's task titles start: the group's name starts there too. */
      inset: number;
    },
) {
  const { id, name, count, more, asking, working, unread, closed, inset, select } = props;
  const words = taskGroupWords(name, count, more, { asking, unread, working });
  const menu = choices(props.up, props.down, (action) => select(id, action));
  const actions = menu.flat();
  return (
    <>
      <View style={styles.row}>
        <Pressable
          accessibilityRole={props.filtered ? "header" : "button"}
          accessibilityLabel={words.label}
          accessibilityState={{ expanded: !closed }}
          accessibilityActions={actions.map(({ id, label }) => ({ name: id, label }))}
          onAccessibilityAction={({ nativeEvent }) =>
            actions.find((action) => action.id === nativeEvent.actionName)?.onPress()
          }
          onPress={props.filtered ? undefined : () => props.toggle(id)}
          style={({ pressed }) => [styles.heading, pressed && styles.pressed]}
        >
          <View style={[styles.chevron, { width: inset }]}>
            {props.filtered ? null : (
              <Symbol
                name={closed ? "chevron.right" : "chevron.down"}
                tint={color.muted}
                size={14}
              />
            )}
          </View>
          <View style={styles.words}>
            <AppText
              role="secondaryMedium"
              maxFontSizeMultiplier={controlFontScaleLimit}
              numberOfLines={1}
              style={styles.name}
              tone="muted"
            >
              {name}
            </AppText>
            {words.count ? (
              <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" tone="muted">
                {words.count}
              </AppText>
            ) : null}
            {asking ? (
              <>
                <AskingDot />
                <AppText
                  maxFontSizeMultiplier={controlFontScaleLimit}
                  role="caption"
                  style={styles.asking}
                >
                  {asking}
                </AppText>
              </>
            ) : working || unread ? (
              <PlainMark
                live={props.live}
                row={{ tone: working ? "working" : "finished", unread }}
              />
            ) : null}
          </View>
        </Pressable>
        <Pressable
          accessibilityLabel={`New task in ${name}`}
          accessibilityRole="button"
          onPress={() => select(id, "new")}
          style={({ pressed }) => [styles.more, styles.round, pressed && styles.pressed]}
        >
          <Symbol name="plus" tint={color.muted} size={18} />
        </Pressable>
        <MoreMenu label={`More actions for ${name}`} options={menu} />
      </View>
      {!closed && count === 0 ? (
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          role="secondary"
          style={[styles.empty, { paddingStart: inset }]}
          tone="muted"
        >
          {taskGroupEmpty(more)}
        </AppText>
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
    const result = await placeTask(host, task.threadId, { pinned: false, groupId, after: null });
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
    if (existing && !group) return put(existing.id);
    if (group && existing && existing.id !== group.id)
      return setError(`You already have a group called ${existing.name}.`);
    setBusy(true);
    const result = await actOnce(
      host,
      { label: "save this group", done: "saved", happened: "this group was saved" },
      async () => {
        if (!group) return host.createTaskGroup(name);
        if (name !== group.name) await host.renameTaskGroup(group.id, name);
        return group.id;
      },
    );
    if (result.kind !== "confirmed")
      return finish(outcomeLine(result)?.text ?? "Couldn’t save this group.");
    await put(result.value);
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

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", marginTop: space[12] },
  heading: {
    flex: 1,
    minHeight: touchTarget,
    flexDirection: "row",
    alignItems: "center",
    borderRadius: radius.md,
  },
  chevron: { alignItems: "center" },
  words: { flex: 1, flexDirection: "row", alignItems: "center", gap: space[6] },
  more: { width: touchTarget, height: touchTarget, justifyContent: "center", alignItems: "center" },
  round: { borderRadius: radius.md },
  name: { flexShrink: 1 },
  asking: { color: color.amber },
  empty: { paddingBottom: space[8] },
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
