import { useCallback, useMemo } from "react";
import {
  listedRowThreadId,
  sameTaskListSource,
  taskAttention,
  taskList,
  threadMark,
  type HostClient,
  type HostSnapshot,
  type TaskList,
  type TaskRow,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { Icon } from "../icon.js";
import { TaskBadge, TaskMark, WorkingRing, taskStateWords } from "./task-mark.js";
import { useWorkspace } from "./workspace-context.js";

/**
 * The person's tasks under way, the list ⌥⌘↑/↓ walks: what needs them, what
 * is working, and what is ready to read. Choosing one changes the conversation
 * only; the tab in the middle stays exactly as it is.
 */
export function TaskSwitcher({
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
  const selectListed = useCallback(
    (snapshot: HostSnapshot) => (threadId ? listedRowThreadId(snapshot, threadId) : null),
    [threadId],
  );
  const currentThreadId = useHostSelector(hostClient, selectListed);
  const needsYou = list.working.filter((row) => row.tone === "needs-you");
  const working = list.working.filter((row) => row.tone !== "needs-you");
  const choose = (path: string) => {
    nav.openConversation(path);
    dock.show();
    onChoose();
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>("[data-composer-input]")?.focus(),
    );
  };
  const section = (label: string, rows: readonly TaskRow[]) =>
    rows.length === 0 ? null : (
      <div aria-label={label} className="task-switcher__section" role="group">
        <p aria-hidden className="picker__heading">
          {label}
        </p>
        {rows.map((row) => (
          <TaskSwitcherRow
            current={row.threadId === currentThreadId}
            hostClient={hostClient}
            key={row.threadId}
            onChoose={() => choose(nav.threadPath(row.threadId))}
            row={row}
          />
        ))}
      </div>
    );
  return (
    <div aria-label="Switch task" className="task-switcher" role="group">
      <div className="task-switcher__list">
        {section("Waiting for your answer", needsYou)}
        {section("Working", working)}
        {section("Ready", list.ready)}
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
  return (
    <button
      aria-current={current ? "true" : undefined}
      aria-label={`${row.title}, ${taskStateWords(row.tone)}`}
      className="picker__row task-switcher__row"
      onClick={onChoose}
      title={row.title}
      type="button"
    >
      <span aria-hidden className="task-switcher__mark">
        <TaskMark mark={mark} size={16} />
        {row.tone === "working" ? <WorkingRing mark={mark} /> : <TaskBadge state={row.tone} />}
      </span>
      <span className="picker__label">{row.title}</span>
    </button>
  );
}

/** The person's own task list, worked out again only when what it is drawn from changed. */
function personTasks(): (snapshot: HostSnapshot) => Pick<TaskList, "working" | "ready"> {
  let source: HostSnapshot | null = null;
  let list: Pick<TaskList, "working" | "ready"> = { working: [], ready: [] };
  return (snapshot) => {
    if (source === null || !sameTaskListSource(source, snapshot)) {
      source = snapshot;
      const next = taskList(snapshot, { personTasksOnly: true });
      list = { working: next.working, ready: next.ready };
    }
    return list;
  };
}

/**
 * Whether a task other than the one open now needs the person: one quiet dot
 * on the way to the switcher says so, never a count repeated elsewhere.
 */
export function useOtherTaskNeedsYou(hostClient: HostClient, threadId: string | null): boolean {
  const select = useCallback(
    (snapshot: HostSnapshot) => {
      const current = threadId ? listedRowThreadId(snapshot, threadId) : null;
      return taskAttention(snapshot).some((ask) => ask.threadId !== current);
    },
    [threadId],
  );
  return useHostSelector(hostClient, select);
}

/** The single quiet dot that says another task needs the person. */
export function AttentionDot() {
  return <span aria-hidden className="attention-dot" />;
}

/**
 * The dot alone reads whether another task needs the person, so another task's
 * question coming or going redraws only it, never the bar it stands in.
 */
export function OtherTaskDot({
  hostClient,
  threadId,
}: {
  readonly hostClient: HostClient;
  readonly threadId: string | null;
}) {
  return useOtherTaskNeedsYou(hostClient, threadId) ? <AttentionDot /> : null;
}
