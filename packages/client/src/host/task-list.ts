import { assignmentTitle, workerAssignment } from "./assignment-presentation.js";
import {
  compareOrderKeys,
  harnessUsageLimitFailureCode,
  requestTitleText,
  runTerminationUnprovenCode,
  taskPlaceOf,
  queuedForAgentLine,
  taskStopped,
  type IconName,
  requestOrigin,
  type AgentConnectionId,
  type MarkColor,
  type Request,
  type WaitingRequest,
} from "@opensteer/core";
import {
  mainDoneTasks,
  type HostSnapshot,
  type TaskEntry,
  type TaskListState,
  type TaskGroupPlacement,
  type TaskPlacement,
  type ThreadAutomation,
  type ThreadSummary,
  type WaitingRequestView,
} from "./client.js";
import { startOfDay } from "./automation-presentation.js";
import { threadStartWait } from "./thread-activity.js";
import { mergeTaskEntries, taskOrderKeyOf } from "./task-entries.js";
import { chatTimeLabel, managerWords } from "./personal-manager.js";
import { placeList } from "./places.js";
import { conversationSurfaces, type SurfaceItem } from "./surfaces.js";
import { formatRelativeTime } from "./thread-list-model.js";
import { hasUnseenRunFailure, isThreadUnread } from "./thread-unread.js";
import { providerRetryLabel } from "./provider-retry.js";
import { taskWorkView, type TaskWorkView } from "./task-work-view.js";
import { taskUsageLimitLabel, type TaskUsageLimit } from "./usage-limit-recovery.js";

/**
 * What a task is doing, in the order a reader has to care. `idle`: its Run is still active but
 * nothing of it works (an unawaited command); still under way, not working.
 */
export type TaskTone =
  "asking" | "working" | "waiting" | "idle" | "failed" | "stopped" | "finished";

export interface ChatLine {
  /** When either last said something. */
  readonly at: string;
  /** It is writing an answer to them. Work of its own is not said. */
  readonly typing: boolean;
}

export interface TaskRow {
  readonly snoozedUntil?: string;
  readonly threadId: string;
  readonly originConnectionId?: string;
  readonly title: string;
  readonly icon: IconName | null;
  readonly color: MarkColor | null;
  readonly tone: TaskTone;
  /** A later direct message can be unread even after the failure was read. */
  readonly failureSeen?: boolean;
  /** Machine failure code while surfaced as a failure or unconfirmed stop hold. */
  readonly failureCode?: string | null;
  /** Stopped on a usage limit: `taskUsageLimitLabel` says it as the row draws, for it passes. */
  readonly usageLimit?: TaskUsageLimit;
  /**
   * What is happening, in words: what it needs, where it works, why it stopped, what it said. Empty
   * for a chat with nothing the person has to know.
   */
  readonly line: string;
  /**
   * A chat: the person texts it, so a list says when it last spoke and never what it works on. It is
   * `idle` meanwhile, with no work line and no count.
   */
  readonly chat?: ChatLine;
  /** Live work supplies a second line and a count of live subagents and working tasks. */
  readonly workLine?: string | null;
  readonly badge?: number;
  /** Where a working task is acting, as briefly as a person would say it: a site, an app or a phone. */
  readonly place: string | null;
  /** Something arrived this reader has not opened. */
  readonly unread: boolean;
  /**
   * Nothing more happens until someone writes to it: it finished, failed, or
   * a person stopped it.
   */
  readonly stopped: boolean;
  /**
   * Stopped and seen: nothing is happening, asked or new. A row steps back
   * while it is not open; live work, asks and news stay bright, in Done too.
   */
  readonly quiet: boolean;
  readonly done: boolean;
  /** When it was put in Done, while it is there. */
  readonly doneAt: string | null;
  /** The Host put it in Done because nothing touched it. */
  readonly quietlyDone: boolean;
  readonly canBeDone: boolean;
  readonly askedAt: string;
  /** In the person's Pinned list, or put there and not yet answered. */
  readonly pinned: boolean;
  /** The person's group it is in, or was just put in. A Pinned or Done task keeps its group. */
  readonly groupId: string | null;
}

/** One of the person's groups, and its tasks of the open list. */
export interface TaskGroupRows {
  readonly id: string;
  readonly name: string;
  /** In the person's Pinned list, or put there and not yet answered. Its tasks are not. */
  readonly pinned: boolean;
  readonly rows: readonly TaskRow[];
}

/** One row of Pinned or of the rest of the list: a task, or a group with its tasks. */
export type TaskListItem =
  | { readonly kind: "task"; readonly id: string; readonly row: TaskRow }
  | { readonly kind: "group"; readonly id: string; readonly group: TaskGroupRows };

/** The part of a list a task stands in: Pinned, one group wherever it stands, or the rest. */
export interface TaskSection {
  readonly pinned: boolean;
  readonly groupId: string | null;
}

export interface TaskList {
  /** The person's open chats, a personal manager for one, in list order. They stand on their own. */
  readonly chats: readonly TaskRow[];
  readonly snoozed: readonly TaskRow[];
  /** The tasks and groups the person pinned, in the order they put them. */
  readonly pinned: readonly TaskListItem[];
  /**
   * The rest of the open list, in the order the person put it, each new task or group on top: the
   * tasks in no group, working or not, and the groups among them, empty ones too. Nothing moves
   * either but the person. A Done task with something unread, or open on this screen, keeps its
   * place until it is read.
   */
  readonly items: readonly TaskListItem[];
  /** Every open task as it is drawn, Pinned first, each group's where the group stands. */
  readonly open: readonly TaskRow[];
  /** Every group, in the same order. */
  readonly groups: readonly TaskGroupRows[];
  /** Done tasks the reader has seen and closed, newest Done first. */
  readonly done: readonly TaskRow[];
  /** How many tasks are working right now. */
  readonly running: number;
  /** Whether the Host holds more of these tasks than this client has read. */
  readonly hasMore: boolean;
  readonly hasMoreGroups: boolean;
}

/** Everything a task list is drawn from, and nothing else. */
const taskListSourceKeys = [
  "doneTasks",
  "activeTasks",
  "assignments",
  "tabs",
  "browserUses",
  "browserProfiles",
  "connection",
  "machines",
  "tasks",
  "threadVisits",
  "waitingRequests",
  "threads",
  "environments",
  "harnesses",
  "runQueue",
  "taskPlacements",
  "taskGroups",
] as const satisfies readonly (keyof HostSnapshot)[];

export type TaskListSource = Pick<HostSnapshot, (typeof taskListSourceKeys)[number]>;

/**
 * Whether two snapshots draw the same task list. A surface that shows it
 * subscribes with this, so it redraws for exactly what the list reads and for
 * nothing else a snapshot carries.
 */
export function sameTaskListSource(previous: TaskListSource, next: TaskListSource): boolean {
  return taskListSourceKeys.every((key) => previous[key] === next[key]);
}

export interface TaskListOptions {
  /** The task this screen shows. */
  readonly openThreadId?: string | null | undefined;
  /**
   * The list this screen last drew. An unread Done task keeps its place in the
   * open list, and reading it would take it out from under the reader who just
   * opened it, so while it is open it stays where that list showed it.
   */
  readonly previous?: Pick<TaskList, "open"> | null | undefined;
}

interface DrawnRow {
  readonly entry: TaskEntry;
  readonly placement: TaskPlacement | undefined;
  readonly visited: string | undefined;
  readonly row: TaskRow;
}

type DrawnList = Pick<TaskListSource, "assignments" | "taskGroups"> & {
  readonly places: ReturnType<typeof placeList>;
  readonly rows: Map<string, DrawnRow>;
};

// The tab store belongs to the client. Keep only its latest open and Done rows.
const taskRows = new WeakMap<TaskListSource["tabs"], { open?: DrawnList; done?: DrawnList }>();

function rowsFor(
  snapshot: TaskListSource,
  list: "open" | "done",
  groups: Pick<ReadonlySet<string>, "has">,
) {
  const { tabs, assignments, taskGroups } = snapshot;
  const places = placeList(snapshot);
  const shown = taskRows.get(tabs) ?? {};
  const previous = shown[list];
  const rows = new Map<string, DrawnRow>();
  shown[list] = { assignments, places, taskGroups, rows };
  taskRows.set(tabs, shown);
  return (entry: TaskEntry, asks: readonly WaitingRequest[]) => {
    const id = entry.thread.id;
    const placement = snapshot.taskPlacements?.get(id);
    const visited = snapshot.threadVisits[id];
    const prior = previous?.rows.get(id);
    // Asking and waiting labels also follow the live Requests, Runs and account state.
    if (
      prior &&
      prior.entry === entry &&
      prior.placement === placement &&
      prior.visited === visited &&
      previous?.taskGroups === taskGroups &&
      asks.length === 0 &&
      prior.row.tone !== "asking" &&
      prior.row.tone !== "waiting" &&
      (prior.row.tone !== "working" ||
        (previous?.assignments === assignments && previous.places === places))
    ) {
      rows.set(id, prior);
      return prior.row;
    }
    const next = rowOf(snapshot, entry, asks, groups);
    const row = prior && sameTaskRow(prior.row, next) ? prior.row : next;
    rows.set(id, { entry, placement, visited, row });
    return row;
  };
}

export function taskList(snapshot: TaskListSource, options: TaskListOptions = {}): TaskList {
  return arrange(
    snapshot,
    snapshot.tasks,
    snapshot.activeTasks,
    options,
    Object.values(snapshot.doneTasks).flatMap(({ entries }) => entries),
  );
}

/**
 * The task to show once `threadId` leaves the list, chats at its top: the next one down, or the
 * one above at the bottom. Null when it is the last task or not listed.
 */
export function taskAfter(
  { chats, open }: Pick<TaskList, "chats" | "open">,
  threadId: string,
): string | null {
  const rows = [...chats, ...open];
  const at = rows.findIndex((row) => row.threadId === threadId);
  if (at === -1) return null;
  return (rows[at + 1] ?? rows[at - 1])?.threadId ?? null;
}

/**
 * The freshest copy this client holds of one Thread, whichever of an open
 * conversation or a task list loaded it, so Done works on a task no list holds:
 * delegated work, or a Done task past the loaded pages.
 */
export function heldThread(
  snapshot: Pick<HostSnapshot, "threads" | "tasks" | "activeTasks" | "doneTasks">,
  threadId: string,
): ThreadSummary | null {
  return (
    snapshot.threads.find(({ id }) => id === threadId) ??
    [
      ...snapshot.activeTasks,
      ...Object.values(snapshot.doneTasks).flatMap(({ entries }) => entries),
      ...(snapshot.tasks?.entries ?? []),
    ].find(({ thread }) => thread.id === threadId)?.thread ??
    null
  );
}

export function listedRowThreadId(
  snapshot: Pick<HostSnapshot, "threads" | "tasks" | "activeTasks" | "doneTasks">,
  threadId: string,
): string {
  const seen = new Set<string>();
  let current = heldThread(snapshot, threadId);
  while (current !== null && !current.listed) {
    const parent = current.parentThreadId;
    if (parent === null || seen.has(current.id)) return threadId;
    seen.add(current.id);
    current = heldThread(snapshot, parent);
  }
  return current?.id ?? threadId;
}

/** Whether a row of the task list carries this Thread: its own, or a task it sits under. */
export function hasTaskRow(
  snapshot: Pick<HostSnapshot, "threads" | "tasks" | "activeTasks" | "doneTasks">,
  threadId: string,
): boolean {
  return listedTasks(mergeTaskEntries(snapshot.tasks?.entries ?? [], snapshot.activeTasks)).has(
    listedRowThreadId(snapshot, threadId),
  );
}

/** A conversation a reader can go back to, by the name they know it by. */
export interface RequesterLink {
  readonly threadId: string;
  readonly title: string;
}

/**
 * The way back from a Thread: the one it lives under, where the sidebar shows
 * it, even when another conversation (an automation's, say) handed it its
 * current task. Only when this client does not hold the Thread does its task's
 * requester stand in. A link never leads to a Thread the reader cannot open.
 */
export function threadRequester(snapshot: TaskListSource, threadId: string): RequesterLink | null {
  const held = heldThread(snapshot, threadId);
  const parent =
    held === null
      ? (workerAssignment(snapshot.assignments, threadId)?.parentThreadId ?? null)
      : held.parentThreadId;
  return parent === null || parent === threadId ? null : requesterLink(snapshot, parent);
}

export function requesterLink(snapshot: TaskListSource, threadId: string): RequesterLink | null {
  const held = heldThread(snapshot, threadId);
  return held === null ? null : { threadId, title: held.title };
}

export function taskCanBeDone(thread: Pick<ThreadSummary, "purpose">): boolean {
  return thread.purpose === "task";
}

/** Work that marking the task Done would stop, which a person confirms first. */
export function taskUnderWay(thread: Pick<ThreadSummary, "doneAt" | "status" | "work">): boolean {
  return (
    thread.doneAt === null &&
    (thread.status === "running" || thread.status === "waiting" || taskWorkView(thread).stoppable)
  );
}

/** The way to Done and back, as every menu says it. A chat's Done ends it, so it says that. */
export function taskDoneLabel(of: { readonly chat: boolean; readonly done: boolean }): string {
  return of.done ? "Reopen" : of.chat ? managerWords.turnOff : "Mark Done";
}

export interface TaskDoneQuestion {
  readonly title: string;
  readonly detail: string;
  readonly keep: string;
  readonly confirm: string;
}

/** Only a chat also stops automations running in their own tasks. Null means the read failed. */
export function taskDoneQuestion(
  thread: Pick<ThreadSummary, "chat" | "doneAt" | "pendingRequests" | "status" | "title" | "work">,
  {
    queued,
    automations,
  }: {
    queued: boolean | null;
    automations: readonly ThreadAutomation[] | null;
  } = { queued: false, automations: [] },
): TaskDoneQuestion | null {
  if (thread.doneAt !== null) return null;
  const working = taskUnderWay(thread);
  const detail: string[] = [];
  if (working) detail.push("Its work stops.");
  const { tasks } = thread.work;
  if (tasks.working || tasks.needsYou || tasks.stalled)
    detail.push(
      "Open assignments end. Their queued messages and requests are canceled and their automations pause.",
    );
  if (thread.pendingRequests > 0) detail.push("This closes pending requests.");
  // A chat can also own an automation on an earlier assignment, absent from its list.
  if (thread.chat)
    detail.push(
      "Any automation tasks for this chat stop. Their queued messages and requests are canceled and their automations pause.",
    );
  const active = automations?.filter((item) => !item.paused && !item.ended);
  const here = active?.some((item) => item.taskId === null);
  const elsewhere = active?.some((item) => item.taskId !== null);
  const changes: string[] = [];
  if (queued) changes.push("cancels queued messages");
  if (thread.chat && elsewhere)
    changes.push("pauses its automations, including those in other tasks");
  else if (here)
    changes.push(
      thread.chat ? "pauses automations in this chat" : "pauses automations in this task",
    );
  if (changes.length) {
    detail.push(`This ${changes.join(" and ")}.`);
    if (changes.length === 2)
      detail.push("Reopening won’t send the messages or restart the automations.");
    else detail.push(queued ? "Reopening won’t send them." : "Reopening won’t restart them.");
  }
  const unchecked: string[] = [];
  if (queued === null) unchecked.push("queued messages");
  if (automations === null) unchecked.push("automations");
  if (unchecked.length) detail.push(`Couldn’t check for ${unchecked.join(" or ")}.`);
  if (!detail.length) return null;
  if (!thread.chat && elsewhere)
    detail.push("Independent automations can still report here and reopen this task.");
  return {
    title: thread.chat
      ? `Turn off ${thread.title}?`
      : working
        ? `Stop and mark “${thread.title}” Done?`
        : `Mark “${thread.title}” Done?`,
    detail: detail.join(" "),
    keep: working && !thread.chat ? "Keep working" : "Cancel",
    confirm: thread.chat ? "Turn off" : "Mark Done",
  };
}

/**
 * Whether a Done row still waits in the open Tasks list: ordinary tasks wait while unread or
 * while the person is still reading one already held there; turned-off chats go straight to Done.
 */
function doneWaitsInOpen(
  task: { readonly chat: boolean; readonly id: string; readonly unread: boolean },
  heldDoneId: string | null = null,
): boolean {
  return !task.chat && (task.unread || task.id === heldDoneId);
}

function arrange(
  snapshot: TaskListSource,
  tasks: TaskListState | null,
  activeTasks: readonly TaskEntry[],
  options: TaskListOptions,
  doneEntries: readonly TaskEntry[] = [],
): TaskList {
  const heldDoneId =
    options.openThreadId != null &&
    options.previous?.open.some(({ threadId, done }) => done && threadId === options.openThreadId)
      ? options.openThreadId
      : null;
  // An unread Done task keeps its place, though only a Done list may hold it, and stays while open.
  const keptDone = doneEntries.filter(({ thread }) =>
    doneWaitsInOpen(
      {
        chat: thread.chat === true,
        id: thread.id,
        unread: isThreadUnread({
          ...thread,
          lastVisitedAt: snapshot.threadVisits[thread.id] ?? thread.lastVisitedAt,
        }),
      },
      heldDoneId,
    ),
  );
  const groups = new Map<string, TaskListItem[]>();
  for (const { id } of snapshot.taskGroups ?? []) groups.set(id, []);
  const placements = snapshot.taskPlacements;
  // Merged in list order, which the sections below keep.
  const entries = mergeTaskEntries(tasks?.entries ?? [], activeTasks, keptDone).filter(
    ({ thread }) => thread.listed && thread.purpose === "task",
  );
  const asks = attributedRequests(snapshot, entries);
  const pinned: TaskListItem[] = [];
  const rest: TaskListItem[] = [];
  const orderKeys = new Map<string, string>();
  const done: TaskRow[] = [];
  const chats: TaskRow[] = [];
  const snoozed: TaskRow[] = [];
  const draw = rowsFor(snapshot, "open", groups);
  let running = 0;
  for (const entry of entries) {
    const row = draw(entry, asks.get(entry.thread.id) ?? []);
    if (entry.thread.chat) {
      (row.done ? done : chats).push(row);
      continue;
    }
    if (row.snoozedUntil && !row.done) {
      snoozed.push(row);
      continue;
    }
    if (row.tone === "working") running++;
    if (
      row.done &&
      !doneWaitsInOpen({ chat: false, id: row.threadId, unread: row.unread }, heldDoneId)
    ) {
      done.push(row);
      continue;
    }
    const group = row.groupId === null ? undefined : groups.get(row.groupId);
    const section = row.pinned && !row.done ? pinned : (group ?? rest);
    section.push({ kind: "task", id: row.threadId, row });
    orderKeys.set(row.threadId, taskOrderKeyOf(entry.thread));
  }
  for (const { id, name, orderKey, ...group } of snapshot.taskGroups ?? []) {
    const isPinned = placements?.get(id)?.pinned ?? group.pinned ?? false;
    const item = { id, name, pinned: isPinned, rows: [] };
    (isPinned ? pinned : rest).push({ kind: "group", id, group: item });
    orderKeys.set(id, orderKey);
  }
  // Both kinds stand in one order, so a group goes between any two tasks.
  for (const section of [pinned, rest])
    section.sort((left, right) =>
      compareOrderKeys(
        { id: left.id, orderKey: orderKeys.get(left.id)! },
        { id: right.id, orderKey: orderKeys.get(right.id)! },
      ),
    );
  placePending([pinned, rest, ...groups.values()], placements);
  const filled = (section: readonly TaskListItem[]) =>
    section.map((item): TaskListItem =>
      item.kind === "group"
        ? { ...item, group: { ...item.group, rows: listItemRows(groups.get(item.id)!) } }
        : item,
    );
  const parts = { pinned: filled(pinned), items: filled(rest) };
  const drawn = [...parts.pinned, ...parts.items];
  // `sort` mutates the fresh array above, which Hermes needs because it lacks the change-by-copy
  // array methods.
  done.sort(newestDone);
  return {
    ...parts,
    chats,
    snoozed,
    open: listItemRows(drawn),
    groups: drawn.flatMap((item) => (item.kind === "group" ? [item.group] : [])),
    done,
    running,
    hasMore: tasks?.window.hasMore ?? false,
    hasMoreGroups: tasks?.hasMoreGroups ?? tasks?.window.hasMore ?? false,
  };
}

/** The tasks of Pinned or of the rest, as they are drawn. */
export function listItemRows(items: readonly TaskListItem[]): TaskRow[] {
  return items.flatMap((item) => (item.kind === "task" ? [item.row] : item.group.rows));
}

/** What a picker offers of a list: the tasks that pass, and only the groups that still hold one. */
export function pickableItems(
  items: readonly TaskListItem[],
  picks: (row: TaskRow, group: TaskGroupRows | null) => boolean = () => true,
): TaskListItem[] {
  return items.flatMap((item): TaskListItem[] => {
    if (item.kind === "task") return picks(item.row, null) ? [item] : [];
    const rows = item.group.rows.filter((row) => picks(row, item.group));
    return rows.length ? [{ ...item, group: { ...item.group, rows } }] : [];
  });
}

/** The tasks of one section, in the order it draws them. */
export function taskSection(
  list: Pick<TaskList, "pinned" | "items" | "groups">,
  section: TaskSection,
): readonly TaskRow[] {
  if (!section.pinned && section.groupId !== null)
    return list.groups.find(({ id }) => id === section.groupId)?.rows ?? [];
  return (section.pinned ? list.pinned : list.items).flatMap((item) =>
    item.kind === "task" ? [item.row] : [],
  );
}

/**
 * Shows each placement the Home has not answered yet exactly where the person put it: directly
 * below its `after`, or atop its section, in the order they were made. Each is already in its
 * section by its pending `pinned` and `groupId` (`arrange`), so it moves within it. One whose
 * `after` has left that section stays where its key puts it until the Home answers, as the Home
 * refuses it then.
 */
function placePending(
  sections: readonly TaskListItem[][],
  placements: ReadonlyMap<string, TaskPlacement> | undefined,
): void {
  if (placements === undefined || placements.size === 0) return;
  for (const [id, placement] of placements) {
    const section = sections.find((items) => items.some((item) => item.id === id));
    if (!section) continue;
    const from = section.findIndex((item) => item.id === id);
    const [item] = section.splice(from, 1);
    const after =
      placement.after === null
        ? 0
        : section.findIndex((candidate) => candidate.id === placement.after) + 1;
    section.splice(placement.after !== null && after === 0 ? from : after, 0, item!);
  }
}

function newestDone(left: TaskRow, right: TaskRow): number {
  return (
    (right.doneAt ?? "").localeCompare(left.doneAt ?? "") ||
    right.threadId.localeCompare(left.threadId)
  );
}

/**
 * Whether a person may put their open tasks in order: once their groups have arrived. Before then
 * the list cannot say which group a task is in.
 */
export function tasksArrangeable(snapshot: Pick<HostSnapshot, "taskGroups">): boolean {
  return snapshot.taskGroups !== null;
}

/** Whether a task stands in the open list, where a person can pin, group, or arrange it. */
export function taskPlaceable(row: Pick<TaskRow, "chat" | "done" | "snoozedUntil">): boolean {
  return !row.done && !row.chat && !row.snoozedUntil;
}

/** The rows of Pinned or of the rest that something can stand beside: all but the Done ones. */
function openItemIds(items: readonly TaskListItem[]): readonly string[] {
  return items.flatMap((item) => (item.kind === "task" && item.row.done ? [] : [item.id]));
}

/**
 * Where one step up (-1) or down (1) puts `id` among `ids`: directly below the one returned, or
 * first for null; undefined when it is already at that end.
 */
function stepAmong(ids: readonly string[], id: string, step: -1 | 1): string | null | undefined {
  const at = ids.indexOf(id);
  const to = at + step;
  if (at < 0 || to < 0 || to >= ids.length) return undefined;
  return (step === 1 ? ids[to] : ids[to - 1]) ?? null;
}

type Arranged = Pick<TaskList, "pinned" | "items" | "open" | "groups">;

/**
 * The rows an open task stands among, a whole group as one, and what putting it below one of them
 * is; null for a task no section can move.
 */
function standing(list: Arranged, threadId: string) {
  const task = list.open.find((row) => row.threadId === threadId);
  if (!task || !taskPlaceable(task)) return null;
  const { pinned, groupId } = task;
  const ids =
    !pinned && groupId !== null
      ? taskSection(list, task).flatMap((row) => (row.done ? [] : [row.threadId]))
      : openItemIds(pinned ? list.pinned : list.items);
  return {
    ids,
    // Pinned says nothing of the task's group, which is where it goes back to.
    below: (after: string | null): TaskPlacement =>
      pinned ? { pinned, after } : { pinned, groupId, after },
  };
}

/** Where an open task stands now, as the placement that keeps it there. */
export function taskPlacementNow(list: Arranged, threadId: string): TaskPlacement | null {
  const now = standing(list, threadId);
  return now && now.below(now.ids[now.ids.indexOf(threadId) - 1] ?? null);
}

/**
 * Where moving a task one step up (-1) or down (1) its own section puts it, past any Done row
 * between; null at the section's end.
 */
export function taskStep(
  list: Arranged & { readonly hasMore?: boolean },
  threadId: string,
  step: -1 | 1,
): TaskPlacement | null {
  const now = standing(list, threadId);
  const after = now ? stepAmong(now.ids, threadId, step) : undefined;
  return now && after !== undefined
    ? { ...now.below(after), ...(list.hasMore ? { step } : {}) }
    : null;
}

/**
 * Where moving a group one step up (-1) or down (1) puts it, in Pinned or the rest, whichever it
 * stands in; null at that section's end.
 */
export function taskGroupStep(
  list: Pick<TaskList, "pinned" | "items" | "groups"> & { readonly hasMore?: boolean },
  groupId: string,
  step: -1 | 1,
): TaskGroupPlacement | null {
  const pinned = list.groups.find(({ id }) => id === groupId)?.pinned === true;
  const after = stepAmong(openItemIds(pinned ? list.pinned : list.items), groupId, step);
  return after === undefined ? null : { pinned, after, ...(list.hasMore ? { step } : {}) };
}

/**
 * Where a task goes when its person takes it out of a group and into none: directly below the
 * group, or atop the rest when the group is pinned, as the person pinned the group and not the task.
 */
export function taskOutOfGroup(
  list: Pick<TaskList, "groups">,
  groupId: string | null,
): TaskPlacement {
  const group = list.groups.find(({ id }) => id === groupId);
  return { pinned: false, groupId: null, after: group && !group.pinned ? group.id : null };
}

function listedTasks(entries: readonly TaskEntry[]): ReadonlySet<string> {
  return new Set(
    entries
      .filter(({ thread }) => thread.listed && thread.purpose === "task")
      .map(({ thread }) => thread.id),
  );
}

/** The tasks a Request may be listed under, nearest first: its own, then each it rolls up to. */
function requestTaskCandidates(waiting: WaitingRequest): readonly string[] {
  return [
    ...(waiting.request.originatingThreadId ? [waiting.request.originatingThreadId] : []),
    ...(waiting.presentation ? [waiting.presentation.threadId] : []),
    ...waiting.assignments.map(({ parentThreadId }) => parentThreadId),
  ];
}

function attributedRequests(
  snapshot: TaskListSource,
  entries: readonly TaskEntry[],
): ReadonlyMap<string, WaitingRequest[]> {
  const listed = listedTasks(entries);
  const byThread = new Map<string, WaitingRequest[]>();
  for (const waiting of snapshot.waitingRequests) {
    const threadId = requestTaskCandidates(waiting).find((candidate) => listed.has(candidate));
    if (threadId === undefined) continue;
    byThread.set(threadId, [...(byThread.get(threadId) ?? []), waiting]);
  }
  return byThread;
}

function taskFailureCode({ failureCode, thread }: TaskEntry) {
  // Task pages omit failureCode but populate usage-limit fields only for a usage-limit failure.
  return (
    failureCode ??
    thread.failureCode ??
    (thread.status === "failed" &&
    (thread.usageLimitResetAt || thread.limitRecovery || thread.failureProviderCode)
      ? harnessUsageLimitFailureCode
      : null)
  );
}

function rowOf(
  snapshot: TaskListSource,
  entry: TaskEntry,
  asks: readonly WaitingRequest[],
  groups: Pick<ReadonlySet<string>, "has">,
): TaskRow {
  const { thread } = entry;
  const pending = snapshot.taskPlacements?.get(thread.id);
  const groupId = (pending?.groupId === undefined ? thread.groupId : pending.groupId) ?? null;
  const { originConnectionId } = thread;
  const work = taskWorkView(thread);
  const rawFailureCode = taskFailureCode(entry);
  const lastVisitedAt = snapshot.threadVisits[thread.id] ?? thread.lastVisitedAt;
  const unread = isThreadUnread({ ...thread, lastVisitedAt });
  const unprovenStop = thread.status === "failed" && rawFailureCode === runTerminationUnprovenCode;
  const stopHold = thread.runStartHoldReason === "previous-stop-unconfirmed";
  const usageLimit = thread.status === "failed" && rawFailureCode === harnessUsageLimitFailureCode;
  const unseenFailure =
    thread.status === "failed" &&
    !unprovenStop &&
    !usageLimit &&
    hasUnseenRunFailure({ ...thread, lastVisitedAt });
  const onlyStalledChildren =
    thread.inputQueuePaused &&
    thread.work.phase === "none" &&
    thread.work.subagents === 0 &&
    thread.work.commands === 0 &&
    thread.work.tasks.working === 0 &&
    thread.work.tasks.needsYou === 0 &&
    thread.work.tasks.stalled > 0;
  const found =
    thread.pendingRequests > 0 || asks.length > 0
      ? "asking"
      : taskTone(thread, work, { unprovenStop, usageLimit, unseenFailure, onlyStalledChildren });
  const done = thread.doneAt !== null;
  const chat = thread.chat === true;
  // What a chat works on and waits for by itself is nobody's news: it asks, it failed, it may not
  // have stopped, or it is there to text.
  const settled =
    chat &&
    found !== "asking" &&
    found !== "failed" &&
    !(found === "waiting" && (unprovenStop || stopHold));
  const tone = settled ? (done ? "finished" : "idle") : found;
  const failureCode =
    tone === "failed"
      ? rawFailureCode
      : tone === "waiting" && (unprovenStop || stopHold)
        ? runTerminationUnprovenCode
        : null;
  // A chat goes on by itself until it is Done.
  const stopped = chat
    ? done
    : tone === "finished" ||
      tone === "stopped" ||
      tone === "failed" ||
      (tone === "waiting" && unprovenStop);
  const surface = tone === "working" ? workingSurface(snapshot, thread.id) : null;
  const workLine =
    thread.queuedForAgent && tone === "waiting"
      ? queuedForAgentLine(thread.queuedForAgent)
      : chat || onlyStalledChildren
        ? null
        : work.line;
  const place = taskPlaceOf(thread);
  return {
    threadId: thread.id,
    ...(thread.snoozedUntil ? { snoozedUntil: thread.snoozedUntil } : {}),
    ...(originConnectionId ? { originConnectionId } : {}),
    title: thread.title,
    icon: thread.icon,
    color: thread.color,
    tone,
    ...(failureCode ? { failureCode } : {}),
    ...(tone === "failed" && !usageLimit && !unseenFailure ? { failureSeen: true } : {}),
    ...(tone === "failed" && usageLimit
      ? {
          usageLimit: {
            resetAt: thread.usageLimitResetAt ?? null,
            scheduled: thread.limitRecovery?.autoResume === true,
          },
        }
      : {}),
    line: settled
      ? ""
      : tone === "waiting"
        ? unprovenStop
          ? "Couldn’t confirm it stopped"
          : (taskWaitingReason(snapshot, thread.id)?.label ??
            (thread.runStartHoldReason === "previous-stop-unconfirmed"
              ? "Couldn’t confirm it stopped"
              : null) ??
            workLine ??
            "Waiting")
        : tone === "asking" && asks.length === 0
          ? "Waiting for your answer"
          : taskLine(entry, tone, asks, surface, workLine),
    workLine,
    ...(chat ? { chat: chatLine(thread) } : { badge: work.badge }),
    place: surface === null ? null : placeName(surface),
    done,
    doneAt: thread.doneAt,
    quietlyDone: thread.doneAt !== null && thread.doneReason === "quiet",
    // The Host also refuses an active channel conversation, which a client cannot tell apart.
    canBeDone: thread.purpose === "task",
    unread,
    stopped,
    quiet: stopped && !unread,
    askedAt: thread.askedAt,
    // Done takes a task out of Pinned, whatever a stale copy says.
    pinned: !done && (pending?.pinned ?? place.pinned),
    // A group the person no longer has was deleted, and its tasks are in none.
    groupId: groupId !== null && groups.has(groupId) ? groupId : null,
  };
}

function chatLine(thread: ThreadSummary): ChatLine {
  return {
    at: [thread.askedAt, thread.latestRunCompletedAt, thread.latestDirectMessageAt]
      .filter((at) => at != null)
      .sort()
      .at(-1)!,
    typing: thread.personWaiting === true && thread.runQueued !== true,
  };
}

/**
 * Where a task works, as long as it works there: the page or app it is acting
 * in, else the one it opened, so what a row says does not flicker between steps.
 */
function workingSurface(snapshot: TaskListSource, threadId: string): SurfaceItem | null {
  const surfaces = conversationSurfaces(snapshot, threadId);
  return surfaces.find((item) => item.acting) ?? surfaces[0] ?? null;
}

function placeName(surface: SurfaceItem): string | null {
  switch (surface.kind) {
    case "page":
      return surface.site?.replace(/^www\./, "") ?? null;
    case "phone":
      return surface.device.name;
    case "window":
      return surface.tab.appName ?? surface.title;
    case "plugin":
    default:
      return surface.title;
  }
}

function taskTone(
  thread: ThreadSummary,
  work: TaskWorkView,
  options: {
    readonly unprovenStop: boolean;
    readonly usageLimit: boolean;
    readonly unseenFailure: boolean;
    readonly onlyStalledChildren: boolean;
  },
): Exclude<TaskTone, "asking"> {
  if (thread.runStartHoldReason === "previous-stop-unconfirmed") return "waiting";
  if (work.tone === "working") return "working";
  if (thread.status === "waiting" || thread.queuedForAgent) return "waiting";
  if (thread.status === "failed") {
    if (options.unprovenStop) return "waiting";
    if (!thread.chat || options.usageLimit || options.unseenFailure) return "failed";
    return "finished";
  }
  // Unawaited commands can leave the Run active while the task is idle.
  if (work.outstanding && work.stoppable) return "idle";
  if (thread.status === "running") return "working";
  if (work.outstanding && !options.onlyStalledChildren) return "waiting";
  return taskStopped(thread) ? "stopped" : "finished";
}

function taskLine(
  entry: TaskEntry,
  tone: TaskTone,
  asks: readonly WaitingRequest[],
  surface: SurfaceItem | null,
  workLine: string | null,
): string {
  if (tone !== "asking" && workLine !== null) return workLine;
  switch (tone) {
    case "asking": {
      const [first] = asks;
      const more = new Set(asks.map(({ request }) => request.id)).size - 1;
      const title = first ? requestTitleText(first.request.presentation) : "";
      return more > 0 ? `${title} · ${more} more` : title;
    }
    case "working":
      if (entry.thread.retry?.status === "retrying") return providerRetryLabel(entry.thread.retry);
      if (surface?.kind === "page")
        return surface.site ? `On ${surface.site}` : `In ${surface.title}`;
      if (surface) return `Using ${placeName(surface) ?? surface.title}`;
      return "Working";
    case "waiting":
      return "Waiting";
    case "idle":
      return "Idle";
    case "failed": {
      const code = taskFailureCode(entry);
      if (code === harnessUsageLimitFailureCode) return "Limited";
      return entry.failure ?? "Couldn’t finish";
    }
    case "stopped":
      return "Stopped";
    case "finished":
      return entry.lastReply ?? "Finished";
  }
}

/**
 * How long ago a person asked for work, as of `now`; a task still under way
 * shows no time. A list reads it as it draws rather than a row keeping it, so
 * a row that has not changed still ages. A chat's is when something was last said.
 */
export function taskTime(row: TaskRow, now: number): string | null {
  if (row.chat) return chatTimeLabel(row.chat.at, now);
  return row.stopped ? formatRelativeTime(row.askedAt, new Date(now)) : null;
}

/** What stands under a chat's name in Settings: what a list says of it, or that it is at work. */
export function chatStanding(row: Pick<TaskRow, "line" | "usageLimit">, now: number): string {
  return row.usageLimit
    ? taskUsageLimitLabel(row.usageLimit, now)
    : row.line || managerWords.working;
}

/**
 * The row read aloud as one sentence: its title, then the state its mark
 * shows, then what is happening. "Reply to Ana about the contract, asking:
 * Approve sending the reply to Ana".
 */
export function taskRowLabel(row: TaskRow, now: number = Date.now()): string {
  const title = row.title;
  const head = row.unread && row.tone !== "asking" ? `${title}, unread` : title;
  if (row.usageLimit) {
    const limit = taskUsageLimitLabel(row.usageLimit, now);
    return `${head}, ${limit[0]!.toLocaleLowerCase()}${limit.slice(1)}`;
  }
  if (row.chat && row.line === "")
    return row.chat.typing ? `${head}, ${managerWords.typing}` : head;
  const state = stateWord(row.tone);
  if (state === null) return `${head}: ${row.line}`;
  return row.line.toLocaleLowerCase() === state.toLocaleLowerCase()
    ? `${head}, ${state}`
    : `${head}, ${state}: ${row.line}`;
}

function stateWord(tone: TaskTone): string | null {
  switch (tone) {
    case "asking":
      return "asking";
    case "working":
      return "working";
    case "waiting":
    case "idle":
      // The line already says it.
      return null;
    case "failed":
      return "couldn’t finish";
    case "stopped":
      return "stopped";
    case "finished":
      return "finished";
  }
}

/** Whether a row still shows the same Task state. */
export function sameTaskRow(left: TaskRow, right: TaskRow): boolean {
  return (
    left.snoozedUntil === right.snoozedUntil &&
    left.threadId === right.threadId &&
    left.originConnectionId === right.originConnectionId &&
    left.title === right.title &&
    left.icon === right.icon &&
    left.color === right.color &&
    left.tone === right.tone &&
    left.failureSeen === right.failureSeen &&
    (left.failureCode ?? null) === (right.failureCode ?? null) &&
    (left.usageLimit?.resetAt ?? null) === (right.usageLimit?.resetAt ?? null) &&
    left.usageLimit?.scheduled === right.usageLimit?.scheduled &&
    left.line === right.line &&
    left.workLine === right.workLine &&
    left.chat?.at === right.chat?.at &&
    left.chat?.typing === right.chat?.typing &&
    left.badge === right.badge &&
    left.place === right.place &&
    left.unread === right.unread &&
    left.stopped === right.stopped &&
    left.quiet === right.quiet &&
    left.done === right.done &&
    left.doneAt === right.doneAt &&
    left.quietlyDone === right.quietlyDone &&
    left.canBeDone === right.canBeDone &&
    left.askedAt === right.askedAt &&
    left.pinned === right.pinned &&
    left.groupId === right.groupId
  );
}

export interface TaskAttention {
  readonly threadId: string;
  readonly requestId: string;
  /** The request's own short title: who proposed it stays on the request itself. */
  readonly title: string;
}

export function taskAttention(snapshot: TaskListSource): readonly TaskAttention[] {
  const entries = mergeTaskEntries(snapshot.tasks?.entries ?? [], snapshot.activeTasks);
  const byThread = attributedRequests(snapshot, entries);
  return [...byThread].flatMap(([threadId, asks]) => {
    const first = asks[0];
    return first
      ? [
          {
            threadId,
            requestId: first.request.id,
            title: first.request.presentation.title,
          },
        ]
      : [];
  });
}
/**
 * Where the person answers one Request: a task's in that task; a connected agent's in its agent
 * view; the Home's own, which belongs to neither, on Home.
 */
export type RequestTarget =
  | { readonly kind: "task"; readonly threadId: string; readonly requestId: string }
  | {
      readonly kind: "agent";
      readonly connectionId: AgentConnectionId;
      readonly requestId: string;
    }
  | { readonly kind: "home"; readonly requestId: string };

/** Where one ask is answered, by who asked it (`requestOrigin`). */
export function askTarget(
  request: Pick<Request, "id" | "originatingThreadId" | "originatingConnectionId">,
): RequestTarget {
  const origin = requestOrigin(request);
  switch (origin.kind) {
    case "task":
      return { kind: "task", threadId: origin.threadId, requestId: request.id };
    case "agent":
      return { kind: "agent", connectionId: origin.connectionId, requestId: request.id };
    case "home":
      return { kind: "home", requestId: request.id };
  }
}

/**
 * Whether what waits, and where, is known: tasks are read, and the asks held are the list the
 * Home states now. Until then nothing can say an ask is gone, or that no row carries it.
 */
export function asksKnown(
  snapshot: Pick<HostSnapshot, "tasks" | "waitingRequestsCurrent">,
): boolean {
  return snapshot.tasks !== null && snapshot.waitingRequestsCurrent;
}

/**
 * Where a waiting ask is answered. One asked by a subagent, or by work a task handed out, is
 * answered in the task the list shows it under. Null when it no longer waits.
 */
export function waitingTarget(snapshot: TaskListSource, requestId: string): RequestTarget | null {
  const waiting = snapshot.waitingRequests.find(({ request }) => request.id === requestId);
  if (!waiting) return null;
  const target = askTarget(waiting.request);
  if (target.kind !== "task") return target;
  const listed = listedTasks(mergeTaskEntries(snapshot.tasks?.entries ?? [], snapshot.activeTasks));
  const threadId =
    requestTaskCandidates(waiting).find((candidate) => listed.has(candidate)) ?? target.threadId;
  return { ...target, threadId };
}

/**
 * The asks no row of the task list says wait: a connected agent's, the Home's own, and one asked
 * in a task the list does not show, such as an automation's own. With `taskAttention` this is
 * every waiting ask, each once, so none waits without the person being told where they look.
 */
export function asksWithoutRow(snapshot: TaskListSource): readonly WaitingRequestView[] {
  if (snapshot.waitingRequests.length === 0) return noAsks;
  const listed = listedTasks(mergeTaskEntries(snapshot.tasks?.entries ?? [], snapshot.activeTasks));
  return snapshot.waitingRequests.filter(
    (waiting) => !requestTaskCandidates(waiting).some((candidate) => listed.has(candidate)),
  );
}

const noAsks: readonly WaitingRequestView[] = [];

export type TaskWaitingReasonKind =
  | "paused-queue"
  | "other-reader"
  | "account-preparing"
  | "computer-offline"
  | "computer-waking"
  | "computer-starting"
  | "open-helper"
  | "stop-unconfirmed"
  | "tasks-off";
export interface TaskWaitingReason {
  readonly kind: TaskWaitingReasonKind;
  readonly label: string;
}
/** A cause line is present only when current facts establish the cause. */
export function taskWaitingReason(
  snapshot: Pick<
    HostSnapshot,
    | "threads"
    | "tasks"
    | "activeTasks"
    | "environments"
    | "harnesses"
    | "runQueue"
    | "waitingRequests"
    | "assignments"
  > & {
    readonly requests?: Readonly<Record<string, readonly import("@opensteer/core").Request[]>>;
  },
  threadId: string,
  /** The thread's own Runs, from its detail; the snapshot holds only optimistic ones. */
  runs: readonly import("./client.js").RunQueueEntry[] = snapshot.runQueue,
): TaskWaitingReason | null {
  const thread =
    snapshot.threads.find((thread) => thread.id === threadId) ??
    mergeTaskEntries(snapshot.tasks?.entries ?? [], snapshot.activeTasks).find(
      ({ thread }) => thread.id === threadId,
    )?.thread;
  if (
    !thread ||
    (thread.status !== "waiting" && thread.status !== "running" && !thread.inputQueuePaused)
  )
    return null;
  const readerRequests = new Set(snapshot.waitingRequests.map(({ request }) => request.id));
  if (
    snapshot.requests?.[threadId]?.some(
      (request) => request.status === "pending" && !readerRequests.has(request.id),
    )
  )
    return { kind: "other-reader", label: "Waiting for another person to answer" };
  const helper = Object.values(snapshot.assignments).find(
    (assignment) => assignment.parentThreadId === threadId && assignment.status === "open",
  );
  if (helper && thread.status === "waiting")
    return { kind: "open-helper", label: `Waiting for ${assignmentTitle(helper, snapshot)}` };
  if (thread.inputQueuePaused) return { kind: "paused-queue", label: "Queue paused" };
  // Without the thread's own Runs, its shell row says whether one waits to start.
  const shellRow = mergeTaskEntries(snapshot.tasks?.entries ?? [], snapshot.activeTasks).find(
    (entry) => entry.thread.id === threadId,
  )?.thread;
  const own = runs.some((entry) => entry.threadId === threadId)
    ? runs
    : (thread.runQueued ?? shellRow?.runQueued)
      ? [queuedRun(thread)]
      : [];
  if (own.length === 0) return null;
  const wait = threadStartWait({
    thread: {
      ...thread,
      runStartHoldReason: thread.runStartHoldReason ?? shellRow?.runStartHoldReason ?? null,
      harnessLabel:
        thread.harnessLabel ||
        snapshot.harnesses.find(({ id }) => id === thread.harnessInstanceId)?.name ||
        "",
    },
    runQueue: own,
    environments: snapshot.environments,
  });
  if (wait) {
    // The task list names an account getting ready, and what else holds a connected computer, as it
    // always has.
    const kind =
      wait.kind === "agents-stopped" ||
      wait.kind === "files-arriving" ||
      wait.kind === "account-signed-out"
        ? "account-preparing"
        : wait.kind;
    return { kind, label: wait.label };
  }
  const environment = snapshot.environments.find(
    (environment) => environment.id === thread.environmentId,
  );
  if (environment && !environment.connected)
    return { kind: "computer-offline", label: `${environment.name} is offline` };
  return null;
}

export interface DoneTaskList {
  /** Newest Done first. A Done task with something unread waits in Ready instead. */
  readonly rows: readonly TaskRow[];
  readonly hasMore: boolean;
}

export function doneTaskList(snapshot: TaskListSource, deploymentId?: string): DoneTaskList | null {
  const list = snapshot.doneTasks[deploymentId ?? mainDoneTasks];
  if (!list) return null;
  const groups = new Set<string>(snapshot.taskGroups?.map(({ id }) => id));
  const draw = rowsFor(snapshot, "done", groups);
  const rows = list.entries
    .filter(({ thread }) => thread.listed && thread.doneAt !== null)
    .map((entry) => draw(entry, []))
    .filter(
      (row) =>
        row.done &&
        !doneWaitsInOpen({ chat: row.chat !== undefined, id: row.threadId, unread: row.unread }),
    )
    // Pages merge in asked order; Done reads newest Done first.
    .sort(
      (left, right) =>
        (right.doneAt ?? "").localeCompare(left.doneAt ?? "") ||
        right.threadId.localeCompare(left.threadId),
    );
  return { rows, hasMore: list.window.hasMore };
}

export interface DoneDay {
  readonly id: "today" | "week" | "earlier";
  readonly title: string;
  readonly rows: readonly TaskRow[];
}

/** Done rows by the day they were put there, in the reader's own days: Today, This week, Earlier. */
export function doneDays(rows: readonly TaskRow[], now: number): readonly DoneDay[] {
  const date = new Date(now);
  const today = startOfDay(now);
  const week = new Date(date.getFullYear(), date.getMonth(), date.getDate() - 6).getTime();
  const days: Record<DoneDay["id"], TaskRow[]> = { today: [], week: [], earlier: [] };
  for (const row of rows) {
    const doneAt = row.doneAt ? Date.parse(row.doneAt) : Number.NaN;
    days[doneAt >= today ? "today" : doneAt >= week ? "week" : "earlier"].push(row);
  }
  const titles = { today: "Today", week: "This week", earlier: "Earlier" } as const;
  return (["today", "week", "earlier"] as const)
    .filter((id) => days[id].length > 0)
    .map((id) => ({ id, title: titles[id], rows: days[id] }));
}

/** How long ago a Done row was put in Done, as its list reads it while drawing. */
export function doneTime(row: TaskRow, now: number): string | null {
  return row.doneAt ? formatRelativeTime(row.doneAt, new Date(now)) : null;
}

/** How far back a device that has shown nothing yet still tells of quiet moves. */
const unseenQuietWindowMs = 7 * 24 * 60 * 60 * 1_000;

/**
 * The tasks the Host moved to Done quietly since this device last showed
 * them: newer than `seenThrough`, the newest such Done time it has shown, or
 * than a week ago before it has shown any. Read from the Done list, so it
 * counts as far as that list has been read.
 */
export function quietlyMoved(
  list: Pick<DoneTaskList, "rows"> | null,
  seenThrough: string | null,
  now: number,
): readonly TaskRow[] {
  if (!list) return [];
  const since = seenThrough ? Date.parse(seenThrough) : now - unseenQuietWindowMs;
  return list.rows.filter(
    (row) => row.quietlyDone && row.doneAt !== null && Date.parse(row.doneAt) > since,
  );
}

/** The newest Done time among rows a device just showed, to remember as seen. */
export function seenThroughOf(rows: readonly TaskRow[], previous: string | null): string | null {
  return rows.reduce<string | null>(
    (latest, { doneAt }) => (doneAt && (!latest || doneAt > latest) ? doneAt : latest),
    previous,
  );
}

/** Where a device keeps what it has shown of quiet moves: per Deployment and person. */
export function quietSeenScope(
  snapshot: Pick<HostSnapshot, "deploymentId" | "user">,
): string | null {
  return snapshot.deploymentId && snapshot.user
    ? `${snapshot.deploymentId}:${snapshot.user.id}`
    : null;
}

function queuedRun(
  thread: Pick<HostSnapshot["threads"][number], "id" | "askedAt" | "runStartHoldReason">,
) {
  return {
    id: `queued:${thread.id}`,
    threadId: thread.id,
    status: "queued" as const,
    ...(thread.runStartHoldReason ? { startHoldReason: thread.runStartHoldReason } : {}),
    createdAt: thread.askedAt,
    runOrdinal: 0,
  };
}
