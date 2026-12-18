import { memo, useCallback, useId, useRef, useState, type FormEvent } from "react";
import {
  taskGroupNameKey,
  taskGroupNameMaxLength,
  TaskGroupNameSchema,
  type TaskGroupView,
} from "@opensteer/core";
import {
  taskGroupDeletion,
  taskGroupWords,
  type HostClient,
  type TaskGroupState,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { Popover } from "../popover.js";
import { SurfaceSubmenuRow } from "../surface-submenu-row.js";
import { useToast } from "../toast.js";
import { runAction, toastOutcome } from "../use-action.js";
import { TaskState } from "./task-mark.js";
import type { RowSortHandle } from "./use-row-sort.js";

const collapsedKey = (scope: string) => `opensteer.task-groups-collapsed:${scope}`;

/**
 * The groups this browser draws collapsed, per Deployment and person, and a way to change one. A
 * convenience only: each device folds its own list, and a blocked store draws every group open.
 */
export function useCollapsedTaskGroups(
  scope: string | null,
  groups: readonly { readonly id: string }[],
): readonly [ReadonlySet<string>, (groupId: string, collapsed: boolean) => void] {
  const [held, setHeld] = useState(() => ({ scope, collapsed: readCollapsed(scope) }));
  // Read in render, not after it, so a new viewer never sees the last one's list fold.
  if (held.scope !== scope) setHeld({ scope, collapsed: readCollapsed(scope) });
  const known = useRef(groups);
  known.current = groups;
  const setCollapsed = useCallback(
    (groupId: string, collapsed: boolean) =>
      setHeld((previous) => {
        // A group deleted since, on any device, is forgotten with the next change.
        const next = new Set(
          known.current
            .map(({ id }) => id)
            .filter((id) => (id === groupId ? collapsed : previous.collapsed.has(id))),
        );
        try {
          if (previous.scope)
            localStorage.setItem(collapsedKey(previous.scope), JSON.stringify([...next]));
        } catch {
          // Not saved, the group is open again after a reload; nothing else depends on it.
        }
        return { ...previous, collapsed: next };
      }),
    [],
  );
  return [held.collapsed, setCollapsed];
}

function readCollapsed(scope: string | null): ReadonlySet<string> {
  try {
    const stored: unknown = JSON.parse(
      (scope && localStorage.getItem(collapsedKey(scope))) || "[]",
    );
    return new Set(Array.isArray(stored) ? stored.filter((id) => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

/**
 * A group's heading in the task list: its name and count, what it hides while collapsed, and its
 * menu. It takes plain values, so it draws again when one changes, not whenever a task works.
 */
export const TaskGroupHeader = memo(function TaskGroupHeader({
  asking,
  collapsed,
  count: held,
  down,
  groupId,
  hasMore,
  hostClient,
  name,
  onCollapse,
  onNewTask,
  sort,
  unread,
  up,
  working,
}: TaskGroupState & {
  readonly collapsed: boolean;
  /** How many tasks it holds, drawn or not. */
  readonly count: number;
  /**
   * Where Move up and Move down put it in the list: directly below this task or group, or first
   * for null; undefined at that end of the list.
   */
  readonly up: string | null | undefined;
  readonly down: string | null | undefined;
  readonly groupId: string;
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
  const [menuAt, setMenuAt] = useState<{ readonly x: number; readonly y: number } | null>(null);
  const [dialog, setDialog] = useState<"rename" | "delete" | null>(null);
  const groups = useHostSelector(hostClient, (snapshot) => snapshot.taskGroups) ?? noGroups;
  const toast = useToast();
  const change = (label: string, done: string, execute: () => Promise<unknown>) =>
    void runAction(hostClient, {
      label: `${label} this group`,
      done,
      happened: `this group was ${done}`,
      execute,
    }).then(toastOutcome(toast));
  const { count, label } = taskGroupWords(name, held, hasMore, { asking, unread, working });
  const step = (after: string | null | undefined) => ({
    disabled: after === undefined,
    move: () =>
      after !== undefined &&
      change("move", "moved", () => hostClient.moveTaskGroup(groupId, after)),
  });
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
      className="side-group"
      data-motion-key={groupId}
      data-task-group-id={groupId}
      onContextMenu={(event) => {
        event.preventDefault();
        setMenuAt({ x: event.clientX, y: event.clientY });
      }}
      onKeyDown={(event) => sort.keyMove(event, groupId)}
      onPointerDown={(event) => sort.press(event, groupId)}
    >
      <h3 className="side-group__title">
        <button
          aria-expanded={!collapsed}
          aria-label={label}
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
          <span aria-hidden className={collapsed ? "side-chevron" : "side-chevron is-expanded"}>
            <Icon name="chevron-right" />
          </span>
          <span className="side-group__name">{name}</span>
          {count ? <span className="side-group__count">{count}</span> : null}
          <HiddenState asking={asking} unread={unread} working={working} />
        </button>
      </h3>
      <button
        aria-label={`New task in ${name}`}
        className="side-row-action"
        onClick={() => onNewTask(groupId)}
        title="New task"
        type="button"
      >
        <Icon name="plus" />
      </button>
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
      {menuAt && main.current ? (
        <Popover
          anchor={main.current}
          at={menuAt}
          label={`${name} actions`}
          onClose={() => setMenuAt(null)}
        >
          <div className="picker__section">
            {item("New task", () => onNewTask(groupId))}
            {item("Rename…", () => setDialog("rename"))}
            {item("Move up", step(up).move, step(up).disabled)}
            {item("Move down", step(down).move, step(down).disabled)}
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
          {taskGroupDeletion}
        </Dialog>
      ) : null}
    </li>
  );
});

const noGroups: readonly TaskGroupView[] = [];

/** What a collapsed group hides that the person would want to know, the most pressing thing first. */
function HiddenState({ asking, unread, working }: TaskGroupState) {
  if (asking > 0)
    return (
      <span aria-hidden className="side-needs side-needs--inline">
        <span className="side-needs__bang">!</span>
        {asking}
      </span>
    );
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

/** “Move to group” in a task's menu: the person's groups, out of any, or a new one. */
export function MoveToGroupRow({
  groupId,
  hostClient,
  onMove,
  onNewGroup,
}: {
  /** The group it is in. */
  readonly groupId: string | null;
  readonly hostClient: HostClient;
  /** Puts it in a group, or in none. */
  readonly onMove: (groupId: string | null) => void;
  readonly onNewGroup: () => void;
}) {
  const available = useHostSelector(hostClient, (snapshot) => snapshot.taskGroupsAvailable);
  const groups = useHostSelector(hostClient, (snapshot) => snapshot.taskGroups);
  if (!available || !groups) return null;
  return (
    <SurfaceSubmenuRow label="Move to group">
      {groups.length ? (
        <div className="picker__section">
          {[...groups, { id: null, name: "No group" }].map(({ id, name }) => (
            <button
              aria-checked={id === groupId}
              className="picker__row"
              data-group={id ?? "none"}
              key={id}
              onClick={() => onMove(id)}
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
      </div>
    </SurfaceSubmenuRow>
  );
}
