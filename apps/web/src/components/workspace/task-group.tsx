import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  taskGroupNameKey,
  taskGroupNameMaxLength,
  TaskGroupNameSchema,
  type TaskGroupView,
} from "@opensteer/core";
import {
  quietSeenScope,
  taskGroupDeletion,
  taskGroupOffer,
  taskGroupState,
  taskGroupStep,
  taskGroupWords,
  taskList,
  type HostClient,
  type TaskGroupPlacement,
  type TaskGroupRows,
  type TaskGroupState,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { Popover } from "../popover.js";
import { SurfaceSubmenuRow } from "../surface-submenu-row.js";
import { usePopUps } from "../pop-up.js";
import { runAction, popUpOutcome } from "../use-action.js";
import { revealInList } from "./scroll-edges.js";
import { TaskMark, TaskState } from "./task-mark.js";
import { useRowHold } from "./use-row-hold.js";
import type { RowSortHandle } from "./use-row-sort.js";

const collapsedPrefix = "opensteer.task-groups-collapsed:";
const collapsedKey = (scope: string) => `${collapsedPrefix}${scope}`;
const emptyCollapsed: ReadonlySet<string> = new Set();
const collapsedListeners = new Set<() => void>();
// Only holds a fold when localStorage cannot (blocked/full, or before scope loads); cleared on any
// successful write or cross-tab storage event so localStorage remains the single truth.
let unpersistedCollapsed: { readonly scope: string | null; readonly raw: string } | null = null;

function subscribeCollapsed(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null) {
      unpersistedCollapsed = null;
      listener();
    } else if (event.key.startsWith(collapsedPrefix)) {
      if (unpersistedCollapsed?.scope && event.key === collapsedKey(unpersistedCollapsed.scope))
        unpersistedCollapsed = null;
      listener();
    }
  };
  collapsedListeners.add(listener);
  window.addEventListener("storage", onStorage);
  return () => {
    collapsedListeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

function readCollapsedRaw(scope: string | null): string | null {
  if (unpersistedCollapsed?.scope === scope) return unpersistedCollapsed.raw;
  if (!scope) return null;
  try {
    return localStorage.getItem(collapsedKey(scope));
  } catch {
    return null;
  }
}

function parseCollapsed(raw: string | null): ReadonlySet<string> {
  if (!raw) return emptyCollapsed;
  try {
    const stored: unknown = JSON.parse(raw);
    return new Set(Array.isArray(stored) ? stored.filter((id) => typeof id === "string") : []);
  } catch {
    return emptyCollapsed;
  }
}

/**
 * The groups this browser draws collapsed, per Deployment and person, shared by every surface
 * that shows the task list. A convenience only: each device folds its own list, and if storage
 * cannot be written folds still apply until reload.
 */
export function useCollapsedTaskGroups(
  hostClient: HostClient,
): readonly [ReadonlySet<string>, (groupId: string, collapsed: boolean) => void] {
  const scope = useHostSelector(hostClient, quietSeenScope);
  const read = useCallback(() => readCollapsedRaw(scope), [scope]);
  const raw = useSyncExternalStore(subscribeCollapsed, read, read);
  const collapsed = useMemo(() => parseCollapsed(raw), [raw]);
  const setCollapsed = useCallback(
    (groupId: string, on: boolean) => {
      const held = parseCollapsed(readCollapsedRaw(scope));
      // A group deleted since, on any device, is forgotten with the next change.
      const next = (hostClient.getSnapshot().taskGroups ?? [])
        .map(({ id }) => id)
        .filter((id) => (id === groupId ? on : held.has(id)));
      const serialized = JSON.stringify(next);
      if (scope) {
        try {
          localStorage.setItem(collapsedKey(scope), serialized);
          if (unpersistedCollapsed?.scope === scope) unpersistedCollapsed = null;
        } catch {
          unpersistedCollapsed = { scope, raw: serialized };
        }
      } else {
        unpersistedCollapsed = { scope, raw: serialized };
      }
      for (const listener of collapsedListeners) listener();
    },
    [hostClient, scope],
  );
  return [collapsed, setCollapsed];
}

export interface TaskMenuPoint {
  readonly x: number;
  readonly y: number;
  readonly trigger?: HTMLButtonElement;
}

/** A tap offers the same moves without dragging. Only this button owns a touch drag. */
export function TaskMoveHandle({
  name,
  open,
}: {
  readonly name: string;
  readonly open: (point: TaskMenuPoint) => void;
}) {
  return (
    <button
      aria-label={`Move ${name}`}
      aria-haspopup="menu"
      type="button"
      className="side-move-handle"
      onClick={(event) => {
        const box = event.currentTarget.getBoundingClientRect();
        open({ x: box.left, y: box.bottom, trigger: event.currentTarget });
      }}
    >
      <Icon name="grip" />
    </button>
  );
}

/**
 * A group's heading in the task list, in the columns of a task's row: its mark, its name, and at
 * the end its count and what it hides while collapsed; then its menu. It takes plain values, so it
 * draws again when one changes, not whenever a task works.
 */
export const TaskGroupHeader = memo(function TaskGroupHeader({
  announce,
  arranging,
  asking,
  collapsed,
  count: held,
  current,
  groupId,
  hasMore,
  hostClient,
  name,
  onArrange,
  onCollapse,
  onNewTask,
  pinned,
  quiet,
  sort,
  unread,
  working,
}: TaskGroupState & {
  readonly announce: (words: string) => void;
  readonly arranging: boolean;
  readonly onArrange: (() => void) | null;
  readonly collapsed: boolean;
  /** How many tasks it holds, drawn or not. */
  readonly count: number;
  readonly current: boolean;
  readonly groupId: string;
  readonly pinned: boolean;
  /** It steps back, as every task in it does. */
  readonly quiet: boolean;
  /** The Home holds more open tasks than were read, so the group may too. */
  readonly hasMore: boolean;
  readonly hostClient: HostClient;
  readonly name: string;
  readonly onCollapse: (groupId: string, collapsed: boolean) => void;
  readonly onNewTask: (groupId: string) => void;
  /** Drag-and-drop and ⌘↑/⌘↓ for the whole group. */
  readonly sort: RowSortHandle;
}) {
  const main = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (current && main.current) revealInList(main.current.closest("li") ?? main.current);
  }, [current]);
  const [menuAt, setMenuAt] = useState<TaskMenuPoint | null>(null);
  const hold = useRowHold(setMenuAt);
  const [dialog, setDialog] = useState<"rename" | "delete" | null>(null);
  const groups = useHostSelector(hostClient, (snapshot) => snapshot.taskGroups) ?? noGroups;
  const popUps = usePopUps();
  const change = (label: string, done: string, execute: () => Promise<unknown>) =>
    void runAction(hostClient, {
      label: `${label} this group`,
      done,
      happened: `this group was ${done}`,
      execute,
    }).then(popUpOutcome(popUps));
  const { count, label } = taskGroupWords(name, held, hasMore, { asking, unread, working });
  const place = (label: string, done: string, placement: TaskGroupPlacement) =>
    change(label, done, () => hostClient.moveTaskGroup(groupId, placement));
  const stepNow = (direction: "up" | "down") =>
    taskGroupStep(taskList(hostClient.getSnapshot()), groupId, direction === "up" ? -1 : 1);
  const step = (direction: "up" | "down") => {
    const placement = stepNow(direction);
    if (!placement) return;
    announce(`${name} moved ${direction}`);
    place("move", "moved", placement);
  };
  const item = (label: string, choose: () => void, disabled = false, danger = false) => (
    <button
      className={danger ? "picker__row picker__row--danger" : "picker__row"}
      disabled={disabled}
      onClick={() => {
        setMenuAt(null);
        choose();
      }}
      role="menuitem"
      type="button"
    >
      {label}
    </button>
  );
  return (
    <li
      className={[
        "side-group",
        collapsed ? "" : "is-expanded",
        current ? "is-current" : "",
        quiet ? "is-quiet" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      data-motion-key={groupId}
      data-task-group-id={groupId}
      onContextMenu={(event) => {
        event.preventDefault();
        if (sort.held()) return;
        setMenuAt({ x: event.clientX, y: event.clientY });
      }}
      onKeyDown={(event) => sort.keyMove(event, groupId)}
      onPointerDown={(event) => sort.press(event, groupId)}
    >
      <h3 className="side-group__title">
        <button
          {...(arranging ? {} : hold)}
          aria-expanded={!collapsed}
          aria-current={current ? "true" : undefined}
          aria-label={current ? `${label}, contains current task` : label}
          className="side-group__main"
          onClick={() => onCollapse(groupId, !collapsed)}
          onKeyDown={(event) => {
            if (!(event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))) return;
            event.preventDefault();
            const box = event.currentTarget.getBoundingClientRect();
            setMenuAt({ x: box.left, y: box.bottom });
          }}
          ref={main}
          title={name}
          type="button"
        >
          <GroupFace
            asking={asking}
            collapsed={collapsed}
            count={count}
            name={name}
            quiet={quiet}
            size={20}
            unread={unread}
            working={working}
          />
        </button>
      </h3>
      {arranging ? (
        <TaskMoveHandle name={name} open={setMenuAt} />
      ) : (
        <>
          <button
            aria-haspopup="menu"
            aria-label={`${name} actions`}
            className="side-row-action"
            onClick={(event) => {
              const box = event.currentTarget.getBoundingClientRect();
              setMenuAt({ x: box.left, y: box.bottom });
            }}
            title="Group actions"
            type="button"
          >
            <Icon name="more" />
          </button>
          <button
            aria-label={`New task in ${name}`}
            className="side-row-action side-group__add"
            onClick={() => onNewTask(groupId)}
            title="New task"
            type="button"
          >
            <Icon name="plus" />
          </button>
        </>
      )}
      {menuAt && main.current ? (
        <Popover
          anchor={main.current}
          at={menuAt}
          returnFocusTo={menuAt.trigger ?? null}
          label={`${name} actions`}
          onClose={() => setMenuAt(null)}
        >
          <div className="picker__section">
            {item("New task", () => onNewTask(groupId))}
            {item("Rename…", () => setDialog("rename"))}
            {/* To the top of Pinned, or of the rest, as a task is pinned and unpinned. */}
            {item(pinned ? "Unpin" : "Pin", () =>
              place(pinned ? "unpin" : "pin", pinned ? "unpinned" : "pinned", {
                pinned: !pinned,
                after: null,
              }),
            )}
            {onArrange ? item("Arrange tasks…", onArrange) : null}
            {item("Move up", () => step("up"), stepNow("up") === null)}
            {item("Move down", () => step("down"), stepNow("down") === null)}
          </div>
          <div className="picker__section">
            {item("Delete group…", () => setDialog("delete"), false, true)}
          </div>
        </Popover>
      ) : null}
      {dialog === "rename" && main.current ? (
        <TaskGroupNamer
          action="Rename"
          anchor={main.current}
          name={name}
          onClose={() => setDialog(null)}
          onName={(next) =>
            change("rename", "renamed", () => hostClient.renameTaskGroup(groupId, next))
          }
          taken={groups.filter(({ id }) => id !== groupId)}
        />
      ) : null}
      {dialog === "delete" ? (
        <Dialog
          footer={
            <>
              <button className="btn btn--ghost" onClick={() => setDialog(null)} type="button">
                Cancel
              </button>
              <button
                className="btn btn--danger"
                onClick={() => {
                  setDialog(null);
                  change("delete", "deleted", () => hostClient.deleteTaskGroup(groupId));
                }}
                type="button"
              >
                Delete group
              </button>
            </>
          }
          narrow
          onClose={() => setDialog(null)}
          returnFocusTo={main.current}
          title={`Delete “${name}”?`}
        >
          {taskGroupDeletion({ pinned })}
        </Dialog>
      ) : null}
    </li>
  );
});

const noGroups: readonly TaskGroupView[] = [];
/** A group's own mark: a folder on the neutral tile, as its tasks wear theirs. */
const groupMark = { icon: "folder", color: null } as const;

/** A group's folder mark, name, chevron, and (while collapsed) count and hidden state. */
function GroupFace({
  asking = 0,
  chevron = true,
  collapsed,
  count = null,
  name,
  quiet = false,
  size,
  unread = false,
  working = false,
}: Partial<TaskGroupState> & {
  readonly chevron?: boolean;
  readonly collapsed: boolean;
  readonly count?: string | null;
  readonly name: string;
  readonly quiet?: boolean;
  readonly size: 16 | 20;
}) {
  return (
    <>
      <TaskMark mark={groupMark} quiet={quiet} size={size} />
      <span className="side-group__label">
        <span className="side-group__name">{name}</span>
        {chevron ? (
          <span aria-hidden className={collapsed ? "side-chevron" : "side-chevron is-expanded"}>
            <Icon name="chevron-right" />
          </span>
        ) : null}
      </span>
      {collapsed && count ? <span className="side-group__count">{count}</span> : null}
      {collapsed ? <HiddenState asking={asking} unread={unread} working={working} /> : null}
    </>
  );
}

/**
 * A group's heading and tasks inside a compact picker (Switch task, Point): the same folder mark,
 * fold, count and hidden state as the sidebar, without its drag or management menus. Passing
 * `onCollapse={null}` draws it open as a plain heading (while searching).
 */
export function TaskGroupFold({
  children,
  collapsed,
  current,
  group,
  hasMore,
  onCollapse,
}: {
  readonly children: ReactNode;
  readonly collapsed: boolean;
  readonly current: boolean;
  readonly group: TaskGroupRows;
  readonly hasMore: boolean;
  readonly onCollapse: ((groupId: string, collapsed: boolean) => void) | null;
}) {
  if (!onCollapse) {
    return (
      <div aria-label={group.name} className="picker-group" role="group">
        <div className="picker__row picker__row--off picker-group__head" title={group.name}>
          <GroupFace chevron={false} collapsed={false} name={group.name} size={16} />
        </div>
        <div className="picker-group__tasks">{children}</div>
      </div>
    );
  }
  const state = taskGroupState(collapsed ? group.rows : []);
  const { count, label } = taskGroupWords(group.name, group.rows.length, hasMore, state);
  return (
    <div aria-label={group.name} className="picker-group" role="group">
      <button
        aria-current={collapsed && current ? "true" : undefined}
        aria-expanded={!collapsed}
        aria-label={collapsed && current ? `${label}, contains current task` : label}
        className="picker__row picker-group__head"
        onClick={() => onCollapse(group.id, !collapsed)}
        title={group.name}
        type="button"
      >
        <GroupFace {...state} collapsed={collapsed} count={count} name={group.name} size={16} />
      </button>
      {collapsed ? null : <div className="picker-group__tasks">{children}</div>}
    </div>
  );
}

/** What a collapsed group hides that the person would want to know, the most pressing thing first. */
function HiddenState({ asking, unread, working }: TaskGroupState) {
  if (asking > 0) return <TaskState state="asking" />;
  return working || unread ? (
    <TaskState state={working ? "working" : "finished"} unread={unread} />
  ) : null;
}

/** Asks for a group's name, beside what it was asked from. */
export function TaskGroupNamer({
  action,
  align,
  anchor,
  below,
  name = "",
  onClose,
  onName,
  taken = noGroups,
}: {
  /** What giving the name does, as its button says it. */
  readonly action: "Create group" | "Rename";
  readonly align?: "end" | "start";
  readonly anchor: HTMLElement;
  readonly below?: boolean;
  readonly name?: string;
  readonly onClose: () => void;
  readonly onName: (name: string) => void;
  /** Groups whose names this one cannot take. */
  readonly taken?: readonly TaskGroupView[];
}) {
  const [value, setValue] = useState(name);
  const noteId = useId();
  const next = TaskGroupNameSchema.safeParse(value);
  const other = next.success
    ? taken.find((group) => taskGroupNameKey(group.name) === taskGroupNameKey(next.data))
    : undefined;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!next.success || other) return;
    onClose();
    if (next.data !== name) onName(next.data);
  };
  return (
    <Popover
      anchor={anchor}
      {...(align ? { align } : {})}
      {...(below === undefined ? {} : { below })}
      className="popover--group-name"
      label={action === "Rename" ? "Rename group" : "New group"}
      onClose={onClose}
      role="dialog"
    >
      <form className="group-name" onSubmit={submit}>
        <input
          aria-describedby={other ? noteId : undefined}
          aria-invalid={other ? true : undefined}
          aria-label="Group name"
          autoComplete="off"
          className="text-input"
          data-autofocus
          enterKeyHint="done"
          maxLength={taskGroupNameMaxLength}
          onChange={(event) => setValue(event.target.value)}
          onFocus={(event) => event.currentTarget.select()}
          placeholder="Group name"
          value={value}
        />
        <button
          className="btn btn--primary btn--small"
          disabled={!next.success || other !== undefined}
          type="submit"
        >
          {action}
        </button>
        {other ? (
          <p className="group-name__note" id={noteId} role="status">
            You already have a group named {other.name}.
          </p>
        ) : null}
      </form>
    </Popover>
  );
}

/** The person's groups in their order, a new one, and the way out of the one chosen: a menu's rows. */
export function TaskGroupChoices({
  groupId,
  groups,
  onChoose,
  onNewGroup,
}: {
  /** The group chosen now. */
  readonly groupId: string | null;
  readonly groups: readonly TaskGroupView[];
  /** Null takes it out of the group it is in. */
  readonly onChoose: (groupId: string | null) => void;
  readonly onNewGroup: () => void;
}) {
  const { remove } = taskGroupOffer(groupId);
  return (
    <>
      {groups.length ? (
        <div className="picker__section">
          {groups.map(({ id, name }) => (
            <button
              aria-checked={id === groupId}
              className="picker__row"
              data-group={id}
              key={id}
              onClick={() => onChoose(id)}
              role="menuitemradio"
              type="button"
            >
              <span className="picker__check">{id === groupId ? <Icon name="check" /> : null}</span>
              <span className="picker__label">{name}</span>
            </button>
          ))}
        </div>
      ) : null}
      <div className="picker__section">
        <button
          className="picker__row"
          data-action="new-group"
          onClick={onNewGroup}
          role="menuitem"
          type="button"
        >
          <span className="picker__check picker__check--icon">
            <Icon name="plus" />
          </span>
          <span className="picker__label">New group…</span>
        </button>
        {remove ? (
          <button
            className="picker__row"
            data-action="remove-from-group"
            onClick={() => onChoose(null)}
            role="menuitem"
            type="button"
          >
            <span className="picker__check" />
            <span className="picker__label">{remove}</span>
          </button>
        ) : null}
      </div>
    </>
  );
}

/** “Add to group” in a task's menu, or “Move to group” once it is in one. */
export function TaskGroupMenuRow({
  groupId,
  hostClient,
  onMove,
  onNewGroup,
}: {
  /** The group it is in. */
  readonly groupId: string | null;
  readonly hostClient: HostClient;
  /** Puts it in a group, or takes it out of its own. */
  readonly onMove: (groupId: string | null) => void;
  readonly onNewGroup: () => void;
}) {
  const groups = useHostSelector(hostClient, (snapshot) => snapshot.taskGroups);
  if (!groups) return null;
  return (
    <SurfaceSubmenuRow label={taskGroupOffer(groupId).label}>
      <TaskGroupChoices
        groupId={groupId}
        groups={groups}
        onChoose={onMove}
        onNewGroup={onNewGroup}
      />
    </SurfaceSubmenuRow>
  );
}
