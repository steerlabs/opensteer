import { useCallback, useMemo, useRef } from "react";
import {
  runTerminationUnprovenCode,
  sameTaskListSource,
  sameTaskMark,
  sameTaskRow,
  taskAttention,
  taskList,
  tasksArrangeable,
  threadMark,
  type HostClient,
  type HostSnapshot,
  type TaskAttention,
  type TaskList,
  type TaskMark,
  type TaskRow,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { useTaskSnapshot } from "../task-rows.js";
import { taskAt } from "./navigation.js";

/** What a task mark anywhere needs to say about its task: name and state, by thread. */
export interface TaskDirectory {
  readonly list: TaskList;
  readonly snapshot: HostSnapshot;
  readonly rows: ReadonlyMap<string, TaskRow>;
  /** One per task that needs the reader, with the exact request to focus, in list order. */
  readonly attention: readonly TaskAttention[];
  readonly attentionByThread: ReadonlyMap<string, TaskAttention>;
}

/** The task a path shows. */
export function conversationAt(pathname: string): string | null {
  return taskAt(pathname);
}

function sameRows(left: readonly TaskRow[], right: readonly TaskRow[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (!sameTaskRow(left[index]!, right[index]!)) return false;
  }
  return true;
}

function sameTaskList(left: TaskList, right: TaskList): boolean {
  return (
    left === right ||
    (left.running === right.running &&
      left.hasMore === right.hasMore &&
      sameRows(left.chats, right.chats) &&
      sameRows(left.open, right.open) &&
      sameRows(left.snoozed, right.snoozed) &&
      sameItems(left.pinned, right.pinned) &&
      sameItems(left.items, right.items) &&
      sameRows(left.done, right.done))
  );
}

/**
 * Pinned, or the rest, alike in order, tasks and groups, each group by name; the tasks are
 * compared with the open list, which holds them.
 */
function sameItems(left: TaskList["items"], right: TaskList["items"]): boolean {
  return (
    left.length === right.length &&
    left.every((item, index) => {
      const other = right[index]!;
      return (
        item.id === other.id &&
        (item.kind === "task" || (other.kind === "group" && item.group.name === other.group.name))
      );
    })
  );
}

function sameAttention(left: readonly TaskAttention[], right: readonly TaskAttention[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.threadId !== b.threadId || a.requestId !== b.requestId || a.title !== b.title)
      return false;
  }
  return true;
}

function sameRecordKeys(
  left: Readonly<Record<string, unknown>>,
  right: Readonly<Record<string, unknown>>,
): boolean {
  if (left === right) return true;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
  }
  return true;
}

function sameTaskDirectory(left: TaskDirectory, right: TaskDirectory): boolean {
  const a = left.snapshot;
  const b = right.snapshot;
  return (
    a.threads === b.threads &&
    a.tasks === b.tasks &&
    a.activeTasks === b.activeTasks &&
    a.doneTasks === b.doneTasks &&
    a.quietTasksAvailable === b.quietTasksAvailable &&
    a.taskMarksAvailable === b.taskMarksAvailable &&
    a.chatTasksAvailable === b.chatTasksAvailable &&
    tasksArrangeable(a) === tasksArrangeable(b) &&
    a.taskGroupsAvailable === b.taskGroupsAvailable &&
    a.taskGroupPinsAvailable === b.taskGroupPinsAvailable &&
    a.voiceThreadId === b.voiceThreadId &&
    sameRecordKeys(a.assignments, b.assignments) &&
    sameTaskList(left.list, right.list) &&
    sameAttention(left.attention, right.attention)
  );
}

/** The task list, read once for every mark and row that names a task. */
export function useTaskDirectory(
  hostClient: HostClient,
  openThreadId?: string | null,
): TaskDirectory {
  const snapshot = useTaskSnapshot(hostClient);
  // A snapshot that changed nothing a mark or row says (a tab's catalog, say)
  // keeps the same directory, so the rows that read it do not re-render.
  const previous = useRef<TaskDirectory | null>(null);
  return useMemo(() => {
    const value = taskDirectory(snapshot, openThreadId, previous.current?.list);
    if (previous.current && sameTaskDirectory(previous.current, value)) return previous.current;
    previous.current = value;
    return value;
  }, [snapshot, openThreadId]);
}

function taskDirectory(
  snapshot: HostSnapshot,
  openThreadId: string | null | undefined,
  previous: TaskList | undefined,
): TaskDirectory {
  const list = taskList(snapshot, { openThreadId, previous });
  const rows = new Map<string, TaskRow>();
  const open = [...list.chats, ...list.open];
  for (const row of [...open, ...list.snoozed, ...list.done]) rows.set(row.threadId, row);
  const order = open.map((row) => row.threadId);
  const asks = taskAttention(snapshot);
  const attentionByThread = new Map(asks.map((ask) => [ask.threadId, ask]));
  const attention = order.flatMap((threadId) => {
    const ask = attentionByThread.get(threadId);
    return ask ? [ask] : [];
  });
  return {
    snapshot,
    attention,
    attentionByThread,
    list,
    rows,
  };
}

/** What a task's own head says of where it stands: its state, and why it failed. */
export interface TaskStanding {
  readonly tone: TaskRow["tone"];
  readonly failure: string | null;
}

const sameStanding = (left: TaskStanding | null, right: TaskStanding | null) =>
  left === right ||
  (left !== null && right !== null && left.tone === right.tone && left.failure === right.failure);

/**
 * One task's standing as every task list draws it. The list is worked out again only when what
 * it is drawn from changed, and this redraws only when this task's standing did, never another's.
 */
export function useTaskStanding(hostClient: HostClient, threadId: string): TaskStanding | null {
  const select = useMemo(() => {
    let source: HostSnapshot | null = null;
    let rows: ReadonlyMap<string, TaskRow> = new Map();
    return (snapshot: HostSnapshot): TaskStanding | null => {
      if (source === null || !sameTaskListSource(source, snapshot)) {
        source = snapshot;
        const list = taskList(snapshot);
        rows = new Map(
          [...list.chats, ...list.open, ...list.done].map((row) => [row.threadId, row]),
        );
      }
      const row = rows.get(threadId);
      if (!row) return null;
      return row.usageLimit
        ? { tone: "waiting", failure: null }
        : {
            tone: row.tone,
            failure:
              row.tone === "failed" || row.failureCode === runTerminationUnprovenCode
                ? row.line
                : null,
          };
    };
  }, [threadId]);
  return useHostSelector(hostClient, select, sameStanding);
}

/** A task's mark, wherever this client holds the task; null names no task and draws the default. */
export function useTaskMark(hostClient: HostClient, threadId: string | null): TaskMark {
  const select = useCallback(
    (snapshot: HostSnapshot) => threadMark(threadId ?? "", snapshot),
    [threadId],
  );
  return useHostSelector(hostClient, select, sameTaskMark);
}

export { doneTaskList } from "@opensteer/client/host";
