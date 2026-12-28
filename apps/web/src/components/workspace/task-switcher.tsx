import { useCallback, useMemo, useRef, useState } from "react";
import {
  listedRowThreadId,
  pickableItems,
  sameTaskListSource,
  taskList,
  threadMark,
  type HostClient,
  type HostSnapshot,
  type TaskList,
  type TaskListItem,
  type TaskRow,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { Icon } from "../icon.js";
import { Popover } from "../popover.js";
import { useSidebarPutAway } from "../sidebar-chrome.js";
import { TaskGroupFold, useCollapsedTaskGroups } from "./task-group.js";
import { ContactAvatar, TaskMark, TaskState, WorkingRing, taskStateWords } from "./task-mark.js";
import { useWorkspace } from "./workspace-context.js";

/**
 * The way to another task while the sidebar, which lists them, does not stand beside the
 * conversation: put away on a wide window, or a drawer on a narrow one. It stays by the
 * conversation, wherever that is, so switching never crosses the page beside it. Nothing while
 * the sidebar stands, and on a phone's width, where the sidebar's own button is right there.
 */
export function TasksButton({
  hostClient,
  threadId,
}: {
  readonly hostClient: HostClient;
  /** The conversation open now, if any. */
  readonly threadId: string | null;
}) {
  const { drawer, phone } = useWorkspace();
  const putAway = useSidebarPutAway();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const shown = !phone && (putAway || drawer);
  if (!shown && open) setOpen(false);
  if (!shown) return null;
  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="Switch task"
        className="icon-btn"
        onClick={() => setOpen((value) => !value)}
        ref={button}
        title="Switch task"
        type="button"
      >
        <Icon name="list" />
      </button>
      {open && button.current ? (
        <Popover
          align="end"
          anchor={button.current}
          below
          className="popover--tasks"
          label="Tasks"
          onClose={() => setOpen(false)}
          role="dialog"
        >
          <TaskSwitcher
            hostClient={hostClient}
            onChoose={() => setOpen(false)}
            threadId={threadId}
          />
        </Popover>
      ) : null}
    </>
  );
}

/**
 * The person's tasks under way, the list ⌥⌘↑/↓ walks, in their own order:
 * Pinned, then the rest. Choosing one changes the conversation only; the tab
 * in the middle stays exactly as it is.
 */
function TaskSwitcher({
  hostClient,
  onChoose,
  threadId,
}: {
  readonly hostClient: HostClient;
  /** After the conversation changed: the menu closes and the dock shows it. */
  readonly onChoose: () => void;
  /** The conversation open now, if any. */
  readonly threadId: string | null;
}) {
  const { dock, nav } = useWorkspace();
  const select = useMemo(personTasks, []);
  const list = useHostSelector(hostClient, select);
  const [collapsedGroups, collapseGroup] = useCollapsedTaskGroups(hostClient);
  const selectListed = useCallback(
    (snapshot: HostSnapshot) => (threadId ? listedRowThreadId(snapshot, threadId) : null),
    [threadId],
  );
  const currentThreadId = useHostSelector(hostClient, selectListed);
  const choose = (path: string) => {
    nav.openConversation(path);
    dock.show();
    onChoose();
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>("[data-composer-input]")?.focus(),
    );
  };
  const taskRow = (row: TaskRow) => (
    <TaskSwitcherRow
      current={row.threadId === currentThreadId}
      hostClient={hostClient}
      key={row.threadId}
      onChoose={() => choose(nav.threadPath(row.threadId))}
      row={row}
    />
  );
  const section = (label: string, items: readonly TaskListItem[]) =>
    items.length === 0 ? null : (
      <div aria-label={label} className="task-switcher__section" role="group">
        <p aria-hidden className="picker__heading">
          {label}
        </p>
        {items.map((item) =>
          item.kind === "task" ? (
            taskRow(item.row)
          ) : (
            <TaskGroupFold
              collapsed={collapsedGroups.has(item.group.id)}
              current={item.group.rows.some((row) => row.threadId === currentThreadId)}
              group={item.group}
              hasMore={list.hasMoreGroups}
              key={item.id}
              onCollapse={collapseGroup}
            >
              {item.group.rows.map(taskRow)}
            </TaskGroupFold>
          ),
        )}
      </div>
    );
  return (
    <div aria-label="Switch task" className="task-switcher" role="group">
      <div className="task-switcher__list">
        {/* In the list's own order: a task asking the person shows its dot, not a new place. */}
        {section(
          "Chats",
          list.chats.map((row): TaskListItem => ({ kind: "task", id: row.threadId, row })),
        )}
        {section("Pinned", pickableItems(list.pinned))}
        {section("Tasks", pickableItems(list.items))}
      </div>
      <button
        aria-keyshortcuts="Meta+N"
        className="picker__row task-switcher__new"
        onClick={() => choose("/")}
        type="button"
      >
        <span className="picker__glyph">
          <Icon name="plus" />
        </span>
        <span className="picker__label">New task</span>
        <kbd aria-hidden className="kbd">
          ⌘N
        </kbd>
      </button>
    </div>
  );
}

function TaskSwitcherRow({
  current,
  hostClient,
  onChoose,
  row,
}: {
  readonly current: boolean;
  readonly hostClient: HostClient;
  readonly onChoose: () => void;
  readonly row: TaskRow;
}) {
  const selectMark = useCallback(
    (snapshot: HostSnapshot) => threadMark(row.threadId, snapshot),
    [row.threadId],
  );
  const mark = useHostSelector(hostClient, selectMark);
  const { tone } = row;
  const state = row.usageLimit ? "waiting" : tone;
  return (
    <button
      aria-current={current ? "true" : undefined}
      aria-label={`${row.title}, ${taskStateWords(state)}`}
      className="picker__row task-switcher__row"
      onClick={onChoose}
      title={row.title}
      type="button"
    >
      <span aria-hidden className="task-switcher__mark">
        {tone === "working" ? <WorkingRing mark={mark} /> : null}
        {row.chat ? (
          <ContactAvatar mark={mark} name={row.title} size={16} />
        ) : (
          <TaskMark mark={mark} size={16} />
        )}
      </span>
      <span className="picker__label">{row.title}</span>
      {tone === "working" ? null : (
        <TaskState state={state} unread={row.unread} failureSeen={row.failureSeen} />
      )}
    </button>
  );
}

/** The person's own task list, worked out again only when what it is drawn from changed. */
export function personTasks(): (snapshot: HostSnapshot) => TaskList {
  let cached: { readonly source: HostSnapshot; readonly list: TaskList } | null = null;
  return (snapshot) => {
    if (cached === null || !sameTaskListSource(cached.source, snapshot))
      cached = { source: snapshot, list: taskList(snapshot) };
    return cached.list;
  };
}
