import { tabFixture, tabStoreFixture } from "../test-support/tab-fixtures.js";
import { mergeTaskEntries } from "./task-entries.js";
import { describe, expect, it } from "vitest";
import {
  createId,
  harnessUsageLimitFailureCode,
  idleTaskWork,
  TabIdSchema,
  PendingRequestViewSchema,
  runTerminationUnprovenCode,
  ThreadIdSchema,
  WaitingRequestSchema,
  type ThreadId,
  type ThreadStatus,
  type WaitingRequest,
} from "@opensteer/core";
import { MockHostClient } from "../mock/mock-host-client.js";
import { mockAgentOperationRequestId, mockAgentWorkAgents } from "../mock/mock-agent-work.js";
import { mockConnectedAgents } from "../mock/mock-connected-agents.js";
import {
  mainDoneTasks,
  type HostSnapshot,
  type TaskEntry,
  type TaskPlacement,
  type ThreadSummary,
  type WaitingRequestView,
} from "./client.js";
import {
  askTarget,
  asksKnown,
  asksWithoutRow,
  waitingTarget,
  type RequestTarget,
  doneTaskList,
  heldThread,
  listedRowThreadId,
  sameTaskRow,
  taskList,
  taskAfter,
  listItemRows,
  pickableItems,
  taskGroupStep,
  taskOutOfGroup,
  taskPlacementNow,
  taskStep,
  taskAttention,
  taskRowLabel,
  tasksArrangeable,
  taskTime,
  taskWaitingReason,
  threadRequester,
  type TaskListItem,
  type TaskRow,
} from "./task-list.js";
import type { TaskGroup } from "./task-groups.js";
import { withAccountPreparing } from "../test-support/thread-activity-scenarios.js";
import { liveWork } from "./surfaces.js";

const now = Date.parse("2026-10-15T12:00:00.000Z");
const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
const threadId = (index: number) =>
  `thr_00000000-0000-4000-8000-${String(900 + index).padStart(12, "0")}`;

const base = new MockHostClient({ latencyMs: 0 }).getSnapshot();
const template = { ...base.threads[0]!, pendingRequests: 0 };
const pending = Object.values(base.requests)
  .flat()
  .find((request) => request.status === "pending")!;

it("builds just the changed working row when a reply arrives", () => {
  const source = snapshot(Array.from({ length: 60 }, (_, i) => entry(i, "Work", "running", 2, 1)));
  const tasks = source.tasks!;
  let reads = 0;
  const entries = tasks.entries.map(({ thread, ...rest }) => ({
    ...rest,
    thread: {
      ...thread,
      get work() {
        reads++;
        return thread.work;
      },
    },
  }));
  const draw = () => taskList({ ...source, tasks: { ...tasks, entries: [...entries] } });
  expect(draw().running).toBe(60);
  reads = 0;
  const first = entries[0]!;
  entries[0] = { ...first, thread: { ...first.thread, title: "Changed" } };
  const next = draw();
  expect(next.open.filter((row) => row.title === "Changed")).toHaveLength(1);
  expect(reads).toBeLessThanOrEqual(6);
});

it("says stopped for a paused task or an interrupted run with no newer work", () => {
  const task = entry(1, "Review", "idle", 1, 1);
  const current = (change: Partial<ThreadSummary>) =>
    taskList(snapshot([{ ...task, thread: { ...task.thread, ...change } }])).open[0]!;
  const stopped = current({ latestRunStatus: "interrupted" });
  expect(stopped).toMatchObject({ tone: "stopped", stopped: true, line: "Stopped" });
  expect(current({ latestRunStatus: "interrupted", queuedForAgent: "Helper" })).toMatchObject({
    tone: "waiting",
    stopped: false,
    line: "Queued · Resume Helper to go on.",
    workLine: "Queued · Resume Helper to go on.",
  });
  expect(taskRowLabel(stopped)).toMatch(/, stopped$/u);
  expect(current({ latestRunStatus: "interrupted", status: "running" }).tone).toBe("working");
  expect(current({ latestRunStatus: "completed" }).tone).toBe("finished");
  expect(current({ inputQueuePaused: true }).tone).toBe("stopped");
});

it("moves a snoozed row out of its group until the Home wakes it", () => {
  const task = entry(1, "Review", "idle", 1, 1);
  const snoozed = taskList(
    snapshot([{ ...task, thread: { ...task.thread, snoozedUntil: hoursAgo(1) } }]),
  );
  expect(snoozed.open).toEqual([]);
  expect(snoozed.snoozed.map((row) => row.title)).toEqual(["Review"]);
  const awake = taskList(snapshot([task]));
  expect(awake.snoozed).toEqual([]);
  expect(awake.open[0]?.title).toBe("Review");
});

it("keeps unchanged TaskRow objects across machine presence updates", () => {
  const initial = {
    ...snapshot([entry(1, "Working", "running", 1, 1), entry(2, "Done working", "idle", 2, 2)]),
    machines: base.machines,
  };
  const before = taskList(initial);
  const presence = taskList({
    ...initial,
    machines: [...initial.machines],
    tasks: {
      ...initial.tasks!,
      entries: initial.tasks!.entries.map((item) => ({ ...item, thread: { ...item.thread } })),
    },
  });
  expect(before.open).toHaveLength(2);
  expect(presence.open[0]).toBe(before.open[0]);
  expect(presence.open[1]).toBe(before.open[1]);

  const changed = taskList({
    ...initial,
    waitingRequests: [asking(1, "Confirm the change")],
  });
  expect(changed.open[0]).not.toBe(before.open[0]);
  expect(changed.open[0]?.tone).toBe("asking");
  expect(changed.open[1]).toBe(before.open[1]);
});

it("keeps outstanding work in the open activity group and counts only working tasks", () => {
  const entries = [
    {
      ...entry(1, "Delegated", "idle", 1, 1),
      work: { ...idleTaskWork, tasks: { working: 2, needsYou: 0, stalled: 0 } },
    },
    {
      ...entry(2, "Stalled child", "idle", 2, 2),
      work: { ...idleTaskWork, tasks: { working: 0, needsYou: 0, stalled: 1 } },
    },
    {
      ...entry(3, "Command", "running", 3, 3),
      work: { ...idleTaskWork, phase: "commands" as const, commands: 1 },
    },
  ].map(({ work, ...row }) => ({ ...row, thread: { ...row.thread, work } }));
  const source = snapshot(entries);
  expect(taskList(source)).toMatchObject({
    pinned: [],
    open: [
      { tone: "working", line: "Waiting on 2 tasks", badge: 2, stopped: false, quiet: false },
      { tone: "waiting", line: "1 task stopped", badge: 0, stopped: false, quiet: false },
      { tone: "idle", line: "1 command running", badge: 0, stopped: false, quiet: false },
    ],
    running: 1,
  });
  expect(liveWork(source)).toMatchObject([
    { title: "Delegated", statusLine: "Waiting on 2 tasks" },
    { title: "Stalled child", statusLine: "1 task stopped" },
    { title: "Command", state: "idle", statusLine: "1 command running" },
  ]);
});

it("uses live work first, then the task status, without adding stalled children to attention", () => {
  const stalled = { ...idleTaskWork, tasks: { ...idleTaskWork.tasks, stalled: 1 } };
  const live = { ...idleTaskWork, tasks: { ...idleTaskWork.tasks, working: 1 } };
  const rows = [
    [entry(1, "Failed parent", "failed", 1, 1), stalled],
    [entry(2, "Running parent", "running", 2, 2), stalled],
    [entry(3, "Waiting parent", "waiting", 3, 3), stalled],
    [entry(4, "Idle parent", "idle", 4, 4), stalled],
    [entry(5, "Live children", "waiting", 5, 5), live],
  ] as const;
  const source = snapshot(
    rows.map(([row, work]) => ({ ...row, thread: { ...row.thread, work } })),
    { unread: [1] },
  );
  const list = taskList(source);
  expect(list.open.map(({ title, tone }) => [title, tone])).toEqual([
    ["Failed parent", "failed"],
    ["Running parent", "working"],
    ["Waiting parent", "waiting"],
    ["Idle parent", "waiting"],
    ["Live children", "working"],
  ]);
  expect(list.running).toBe(2);
  expect(taskAttention(source)).toEqual([]);
});

function entry(
  index: number,
  title: string,
  status: ThreadStatus,
  created: number,
  updated: number,
  lines: { readonly failure?: string; readonly lastReply?: string } = {},
): TaskEntry {
  return {
    failure: lines.failure ?? null,
    lastReply: lines.lastReply ?? null,
    thread: {
      ...template,
      askedAt: hoursAgo(created),
      createdAt: hoursAgo(created),
      id: threadId(index),
      status,
      title,
      updatedAt: hoursAgo(updated),
    },
  };
}

function asking(index: number, title: string): WaitingRequest {
  return WaitingRequestSchema.parse({
    assignments: [],
    request: {
      ...pending,
      originatingThreadId: threadId(index),
      presentation: { ...pending.presentation, title },
    },
  });
}

function snapshot(
  entries: readonly TaskEntry[],
  options: {
    readonly tabs?: HostSnapshot["tabs"];
    readonly chat?: number;
    readonly unread?: readonly number[];
    readonly waiting?: readonly WaitingRequest[];
  } = {},
): HostSnapshot {
  const unread = new Set((options.unread ?? []).map(threadId));
  return {
    ...base,
    activeTasks: [],
    assignments: {},
    tabs: options.tabs ?? tabStoreFixture([]),

    voiceThreadId: null,
    machines: [],
    tasks: {
      entries: entries.map((entry) => ({
        ...entry,
        thread: {
          ...entry.thread,
          latestRunCompletedAt: "2026-01-02T00:00:00.000Z",
          lastVisitedAt: unread.has(entry.thread.id) ? null : "2026-01-02T00:00:00.000Z",
        },
      })),
      window: base.tasks!.window,
    },
    threads: [],
    threadVisits: {},
    waitingRequests: options.waiting ?? [],
  };
}

const titles = (rows: readonly { readonly title: string }[]) => rows.map((row) => row.title);

describe("taskList", () => {
  it.each([mainDoneTasks])("finds a task loaded only in the Done list %s for actions", (key) => {
    const completed = entry(1, "Done only", "idle", 4, 3);
    const source = {
      ...snapshot([]),
      doneTasks: {
        [key]: { entries: [completed], window: base.tasks!.window },
      },
    };
    expect(heldThread(source, completed.thread.id)).toEqual(completed.thread);
  });
  it.each([false, true])(
    "rolls an unlisted worker's question to its nearest listed ancestor (alternate title: %s)",
    (chat) => {
      const ancestor = entry(1, chat ? "Trip planning" : "My task", "idle", 2, 1);
      const worker = entry(2, "Hidden worker", "waiting", 1, 0);
      const waiting = asking(2, "Choose an option");
      const source = snapshot(
        [
          ancestor,
          {
            ...worker,
            thread: { ...worker.thread, listed: false, parentThreadId: ancestor.thread.id },
          },
        ],
        {
          ...(chat ? { chat: 1 } : {}),
          waiting: [
            {
              ...waiting,
              assignments: [
                {
                  id: createId("delegation"),
                  parentThreadId: ThreadIdSchema.parse(ancestor.thread.id),
                  workerThread: {
                    id: ThreadIdSchema.parse(worker.thread.id),
                    title: worker.thread.title,
                  },
                },
              ],
            },
          ],
        },
      );
      const list = taskList(source);
      const row = list.open[0];
      expect(row).toMatchObject({
        threadId: ancestor.thread.id,
        tone: "asking",
        line: "Choose an option",
      });
      expect(list.open.some(({ threadId }) => threadId === worker.thread.id)).toBe(false);
    },
  );

  it("redraws for a mark-only edit without moving the task or changing its state", () => {
    const original = entry(1, "Tokyo flights in May", "running", 2, 1);
    const row = taskList(snapshot([original])).open[0]!;
    expect(row).toMatchObject({ icon: original.thread.icon, color: original.thread.color });
    const changed = taskList(
      snapshot([{ ...original, thread: { ...original.thread, icon: "plane", color: "purple" } }]),
    ).open[0]!;
    expect(sameTaskRow(row, { ...row, icon: row.icon === "plane" ? "hotel" : "plane" })).toBe(
      false,
    );
    expect(sameTaskRow(row, { ...row, color: row.color === "blue" ? "green" : "blue" })).toBe(
      false,
    );
    expect(changed).toMatchObject({
      title: row.title,
      tone: row.tone,
      askedAt: row.askedAt,
      icon: "plane",
      color: "purple",
    });
  });

  it("keeps a task that asks its reader in its place among the rest", () => {
    const list = taskList(
      snapshot(
        [
          entry(1, "Asks the reader", "waiting", 10, 1),
          entry(2, "Older running", "running", 2, 0),
          entry(3, "Waiting on someone", "waiting", 1, 1),
          entry(4, "Newest running", "running", 0.5, 0),
        ],
        { waiting: [asking(1, "Pick a night")] },
      ),
    );
    expect(titles(list.open)).toEqual([
      "Newest running",
      "Waiting on someone",
      "Older running",
      "Asks the reader",
    ]);
    expect(list.open.map((row) => row.tone)).toEqual(["working", "waiting", "working", "asking"]);
    expect(list.open[3]!.line).toBe("Pick a night");
    expect(list.pinned).toEqual([]);
  });

  it("moves no task when one asks its reader something or the reader answers", () => {
    const entries = [
      entry(1, "Oldest", "running", 10, 0),
      entry(2, "Middle", "waiting", 5, 0),
      entry(3, "Newest", "running", 1, 0),
    ];
    const order = (waiting: readonly WaitingRequest[]) =>
      titles(taskList(snapshot(entries, { waiting })).open);
    const asked = taskList(snapshot(entries, { waiting: [asking(1, "Pick a night")] }));
    expect(asked.open.map(({ tone }) => tone)).toEqual(["working", "waiting", "asking"]);
    expect(order([])).toEqual(["Newest", "Middle", "Oldest"]);
    expect(order([asking(1, "Pick a night")])).toEqual(["Newest", "Middle", "Oldest"]);
    expect(order([asking(1, "Pick a night"), asking(2, "Approve the reply")])).toEqual([
      "Newest",
      "Middle",
      "Oldest",
    ]);
  });

  it("lists an older Home's tasks newest asked first, so their times read in order", () => {
    const list = taskList(
      snapshot([
        entry(1, "Made first, changed last", "idle", 30, 2),
        entry(2, "Failed", "failed", 5, 10, { failure: "Couldn’t sign in" }),
        entry(3, "Made last, changed first", "idle", 1, 20),
      ]),
    );
    expect(titles(list.open)).toEqual([
      "Made last, changed first",
      "Failed",
      "Made first, changed last",
    ]);
    expect(list.open.map((row) => taskTime(row, now))).toEqual(["1h", "5h", "1d"]);
    expect(list.pinned).toEqual([]);
  });

  it("settles a task a person stopped like a finished one, with its queue held behind Resume", () => {
    const stopped = entry(1, "Stopped", "idle", 3, 2, { lastReply: "Got halfway" });
    const list = taskList(
      snapshot([{ ...stopped, thread: { ...stopped.thread, inputQueuePaused: true } }]),
    );
    expect(list.open).toEqual([
      expect.objectContaining({
        tone: "stopped",
        line: "Stopped",
        stopped: true,
        unread: false,
        quiet: true,
      }),
    ]);
    expect(taskTime(list.open[0]!, now)).toBe("3h");
  });

  it("quiets only settled work the reader has seen; live work, asks and news stay bright", () => {
    const done = (index: number, title: string, status: ThreadStatus) => {
      const row = entry(index, title, status, index, 0);
      return { ...row, thread: { ...row.thread, doneAt: hoursAgo(0) } };
    };
    const list = taskList(
      snapshot(
        [
          entry(1, "Finished, seen", "idle", 1, 0),
          entry(2, "Finished, unread", "idle", 2, 0),
          entry(3, "Failed, seen", "failed", 3, 0, { failure: "Couldn’t sign in" }),
          entry(4, "Failed, unread", "failed", 4, 0, { failure: "Couldn’t sign in" }),
          entry(5, "Working", "running", 5, 0),
          entry(6, "Waiting", "waiting", 6, 0),
          entry(7, "Asking", "idle", 7, 0),
          done(8, "Done, seen", "idle"),
          done(9, "Done, asking", "idle"),
          done(10, "Done, still winding down", "running"),
        ],
        { unread: [2, 4], waiting: [asking(7, "Approve it"), asking(9, "Approve that")] },
      ),
    );
    const quiet = Object.fromEntries(
      [...list.open, ...list.done].map((row) => [row.title, row.quiet]),
    );
    expect(quiet).toEqual({
      "Finished, seen": true,
      "Finished, unread": false,
      "Failed, seen": true,
      "Failed, unread": false,
      Working: false,
      Waiting: false,
      Asking: false,
      "Done, seen": true,
      "Done, asking": false,
      "Done, still winding down": false,
    });
  });

  it("never marks old work Done automatically, and keeps unread shared Done in its place until read", () => {
    const old = entry(1, "Still open", "idle", 60, 47);
    const completed = entry(2, "Shared Done", "idle", 61, 48);
    const done = { ...completed, thread: { ...completed.thread, doneAt: hoursAgo(1) } };
    const unread = taskList(snapshot([old, done], { unread: [2] }));
    expect(titles(unread.open)).toEqual(["Still open", "Shared Done"]);
    expect(unread.done).toEqual([]);
    expect(unread.open[1]).toMatchObject({ done: true, canBeDone: true });
    const read = taskList(snapshot([old, done]));
    expect(titles(read.open)).toEqual(["Still open"]);
    expect(titles(read.done)).toEqual(["Shared Done"]);
    // Opened from the list while unread, reading it does not move it while it is open.
    const opened = taskList(snapshot([old, done]), {
      openThreadId: done.thread.id,
      previous: unread,
    });
    expect(titles(opened.open)).toEqual(["Still open", "Shared Done"]);
    expect(opened.done).toEqual([]);
    // Opened from the Done shelf, it is already where it belongs and stays there.
    const fromShelf = taskList(snapshot([old, done]), {
      openThreadId: done.thread.id,
      previous: read,
    });
    expect(titles(fromShelf.done)).toEqual(["Shared Done"]);
    // Marked Done by the reader while open, it goes to Done as they asked.
    const markedOpen = taskList(snapshot([old, completed]));
    const marked = taskList(snapshot([old, done]), {
      openThreadId: done.thread.id,
      previous: markedOpen,
    });
    expect(titles(marked.done)).toEqual(["Shared Done"]);
  });

  it("names the site a working task is on, and no place for a task that is not working", () => {
    const tabs = tabStoreFixture([
      tabFixture({ tabId: TabIdSchema.parse("other"), url: "https://example.com" }),
      tabFixture({
        tabId: TabIdSchema.parse("awards"),
        title: "Award search",
        url: "https://www.united.com/en/us/awards",
        usedBy: [{ taskId: ThreadIdSchema.parse(threadId(1)) }],
      }),
    ]);
    const source = snapshot(
      [entry(1, "Flight award alerts", "running", 1, 0), entry(2, "Finished", "idle", 2, 1)],
      { tabs },
    );
    const list = taskList(source);
    expect(list.open[0]!.place).toBe("united.com");
    expect(list.open[0]!.line).toBe("On www.united.com");
    expect(list.open[1]!.place).toBeNull();
    tabs.replaceRows(
      [...tabs.rows.values()].map((tab) => ({ ...tab, url: "https://example.org" })),
      true,
    );
    expect(taskList(source).open[0]!.place).toBe("example.org");
    tabs.replaceRows([], true);
    expect(taskList(source).open[0]!.place).toBeNull();
  });

  it("deduplicates history and active entries using the freshest thread", () => {
    const thread = { ...template, status: "running" as const, updatedAt: hoursAgo(3) };
    const stale = { thread, failure: null, lastReply: null };
    const fresh = { ...stale, thread: { ...thread, title: "Fresher", updatedAt: hoursAgo(2) } };
    const source = {
      ...snapshot([stale]),
      activeTasks: [fresh],
    };
    expect(titles(taskList(source).open)).toEqual(["Fresher"]);
    expect(taskList(source).running).toBe(1);
    expect(liveWork(source).map((group) => group.title)).toEqual(["Fresher"]);
    const completed = {
      ...fresh,
      thread: { ...fresh.thread, status: "idle" as const, updatedAt: hoursAgo(1) },
    };
    expect(taskList({ ...source, tasks: { ...source.tasks!, entries: [completed] } }).running).toBe(
      0,
    );
  });
});

describe("a chat's row", () => {
  const list = (status: ThreadStatus, facts: Partial<ThreadSummary> = {}) => {
    const source = snapshot([entry(1, "Ada", status, 3, 0)]);
    const [held] = source.tasks!.entries;
    const thread = { ...held!.thread, chat: true, latestRunCompletedAt: null, ...facts };
    return taskList({ ...source, tasks: { ...source.tasks!, entries: [{ ...held!, thread }] } });
  };
  const row = (status: ThreadStatus, facts?: Partial<ThreadSummary>) =>
    list(status, facts).chats[0]!;

  it("types while the person waits for an answer, and never for work of its own", () => {
    expect(row("running", { personWaiting: true }).chat).toEqual({ at: hoursAgo(3), typing: true });
    // Its own Run, with nothing answered yet, and one after an answer.
    for (const latestRunCompletedAt of [null, hoursAgo(2)])
      expect(row("running", { personWaiting: false, latestRunCompletedAt }).chat!.typing).toBe(
        false,
      );
    expect(
      row("idle", { latestRunCompletedAt: hoursAgo(2), latestDirectMessageAt: hoursAgo(1) }).chat,
    ).toEqual({ at: hoursAgo(1), typing: false });
  });

  it("says nothing of what it works on or waits for by itself", () => {
    const work = (tasks: Partial<ThreadSummary["work"]["tasks"]>) => ({
      ...idleTaskWork,
      tasks: { ...idleTaskWork.tasks, ...tasks },
    });
    for (const own of [
      row("running"),
      row("waiting"),
      row("idle", { work: work({ working: 2 }) }),
      row("idle", { work: work({ stalled: 1 }) }),
      row("idle", { inputQueuePaused: true, work: work({ stalled: 1 }) }),
      row("idle"),
    ]) {
      expect(own).toMatchObject({ tone: "idle", line: "", workLine: null, quiet: false });
      expect(own.badge).toBeUndefined();
      expect(taskRowLabel(own)).toBe("Ada");
    }
    expect(taskRowLabel(row("running", { personWaiting: true }))).toBe("Ada, typing");
  });

  it("still asks, fails and says it may not have stopped", () => {
    expect(row("waiting", { pendingRequests: 1 })).toMatchObject({
      tone: "asking",
      line: "Waiting for your answer",
    });
    expect(
      row("failed", {
        failureCode: "engine",
        latestRunCompletedAt: hoursAgo(1),
        lastVisitedAt: hoursAgo(2),
      }),
    ).toMatchObject({ tone: "failed", line: "Couldn’t finish" });
    expect(row("failed", { failureCode: runTerminationUnprovenCode })).toMatchObject({
      tone: "waiting",
      line: "Couldn’t confirm it stopped",
    });
  });

  it("steps back once it is Done, with nothing under way to say", () => {
    const [over] = list("idle", {
      doneAt: hoursAgo(1),
      latestRunCompletedAt: hoursAgo(2),
      lastVisitedAt: hoursAgo(1),
    }).done;
    expect(over).toMatchObject({ tone: "finished", line: "", quiet: true });
    expect(taskRowLabel(over!)).toBe("Ada");
  });

  it("is no part of an ordinary task", () => {
    expect(taskList(snapshot([entry(1, "Trip", "idle", 2, 1)])).open[0]!.chat).toBeUndefined();
  });
});

describe("taskAfter", () => {
  const rows = (...ids: string[]) => ids.map((id) => ({ threadId: id }) as TaskRow);

  it("goes down the list, up from the bottom, and nowhere from the last task", () => {
    const list = { chats: [], open: rows("a", "b", "c") };
    expect(taskAfter(list, "a")).toBe("b");
    expect(taskAfter(list, "b")).toBe("c");
    expect(taskAfter(list, "c")).toBe("b");
    expect(taskAfter({ chats: [], open: rows("a") }, "a")).toBeNull();
    expect(taskAfter(list, "unlisted")).toBeNull();
  });

  it("goes from a chat to the next one, then to the tasks under it", () => {
    const list = { chats: rows("ada", "max"), open: rows("a") };
    expect(taskAfter(list, "ada")).toBe("max");
    expect(taskAfter(list, "max")).toBe("a");
  });
});

describe("taskTime", () => {
  it("dates only work that has stopped", () => {
    const list = taskList(
      snapshot(
        [
          entry(1, "Asks", "waiting", 1, 3),
          entry(2, "Running", "running", 1, 3),
          entry(3, "Waiting", "waiting", 1, 3),
          entry(4, "Failed", "failed", 1, 3),
          entry(5, "Finished", "idle", 1, 3),
        ],
        { waiting: [asking(1, "Approve")] },
      ),
    );
    expect(list.open.map((row) => taskTime(row, now))).toEqual([null, null, null, "1h", "1h"]);
  });
});

describe("taskRowLabel", () => {
  it("says the state the icon shows, then what is happening in words", () => {
    const list = taskList(
      snapshot(
        [
          entry(1, "Trip planning", "idle", 400, 0, {
            lastReply: "The best one is the down blend.",
          }),
          entry(2, "Reply to Ana", "waiting", 3, 0),
          entry(3, "Check prices", "running", 2, 0),
          entry(4, "Name this sign-in", "failed", 30, 26, { failure: "Couldn’t open the page" }),
          entry(5, "Amazon orders", "idle", 5, 4, { lastReply: "Both arrive Thursday." }),
          entry(6, "Landlord", "waiting", 1, 0),
        ],
        { chat: 1, unread: [4], waiting: [asking(2, "Approve sending the reply")] },
      ),
    );
    expect(taskRowLabel(list.open.find(({ title }) => title === "Trip planning")!)).toContain(
      "The best one is the down blend.",
    );
    expect(list.open.map((row) => taskRowLabel(row))).toEqual([
      "Landlord: Waiting",
      "Check prices, working",
      "Reply to Ana, asking: Approve sending the reply",
      "Amazon orders, finished: Both arrive Thursday.",
      "Name this sign-in, unread, couldn’t finish: Couldn’t open the page",
      "Trip planning, finished: The best one is the down blend.",
    ]);
  });
});

describe("sameTaskRow", () => {
  it("tells rows apart by anything a row shows", () => {
    const [row] = taskList(snapshot([entry(1, "Running", "running", 1, 0)])).open;
    expect(sameTaskRow(row!, { ...row! })).toBe(true);
    expect(sameTaskRow(row!, { ...row!, pinned: true })).toBe(false);
    expect(sameTaskRow(row!, { ...row!, place: "united.com" })).toBe(false);
    expect(sameTaskRow(row!, { ...row!, unread: true })).toBe(false);
    expect(sameTaskRow(row!, { ...row!, tone: "finished" })).toBe(false);
    expect(sameTaskRow(row!, { ...row!, quiet: true })).toBe(false);
  });
});

// Failure modes: an old Host must expose no shared Done action or Done shelf,
// even if a cached task carries a newer Host's doneAt.

// Failure modes: an open helper, which has no row, leaves the sidebar with
// nothing marked as where the reader is; a chain through a Thread this client
// does not hold, or round a loop, marks some unrelated row or never ends.
describe("listedRowThreadId", () => {
  const chat = threadId(70);
  const task = threadId(71);
  const helper = threadId(72);
  const inner = threadId(73);
  const thread = (
    id: string,
    parentThreadId: string | null,
    listed: boolean,
  ): HostSnapshot["threads"][number] => ({ ...template, id, listed, parentThreadId });
  const held = (threads: readonly HostSnapshot["threads"][number][]): HostSnapshot => ({
    ...base,
    activeTasks: [],

    voiceThreadId: null,
    tasks: { ...base.tasks!, entries: [] },
    threads: [...threads],
  });

  it("stands a helper's nearest listed ancestor in for it", () => {
    const snapshot = held([
      thread(task, null, true),
      thread(helper, task, false),
      thread(inner, helper, false),
    ]);
    expect(listedRowThreadId(snapshot, task)).toBe(task);
    expect(listedRowThreadId(snapshot, helper)).toBe(task);
    expect(listedRowThreadId(snapshot, inner)).toBe(task);
    expect(
      listedRowThreadId(held([thread(chat, null, true), thread(helper, chat, false)]), helper),
    ).toBe(chat);
    // A task delegated with `topLevel` (or from Voice) has no parent: it is its own row.
    expect(listedRowThreadId(held([thread(helper, null, true)]), helper)).toBe(helper);
    expect(listedRowThreadId(snapshot, chat)).toBe(chat);
  });

  it("leaves the Thread itself where the chain cannot be followed", () => {
    expect(listedRowThreadId(held([thread(helper, task, false)]), helper)).toBe(helper);
    expect(
      listedRowThreadId(
        held([{ ...thread(helper, null, false), purpose: "background-job" }]),
        helper,
      ),
    ).toBe(helper);
    expect(
      listedRowThreadId(held([thread(helper, inner, false), thread(inner, helper, false)]), helper),
    ).toBe(helper);
    expect(listedRowThreadId(held([]), helper)).toBe(helper);
  });
});

// Failure modes: a helper's way back names whoever handed it its latest task
// instead of the task it lives under (so the header and the sidebar disagree),
// or links a task this reader cannot open.
describe("threadRequester", () => {
  const chat = threadId(80);
  const task = threadId(81);
  const helper = threadId(82);
  const elsewhere = threadId(83);
  const snapshot = (
    threads: readonly HostSnapshot["threads"][number][],
    assignments: HostSnapshot["assignments"] = {},
  ): HostSnapshot => ({
    ...base,
    activeTasks: [],
    assignments,

    voiceThreadId: null,
    tasks: { ...base.tasks!, entries: [] },
    threads: [...threads],
  });
  const thread = (id: string, title: string, parentThreadId: string | null) => ({
    ...template,
    id,
    listed: parentThreadId === null,
    parentThreadId,
    title,
  });
  const assignment = Object.values(base.assignments)[0]!;

  it("leads back to where it lives, by the name the reader knows, as the sidebar does", () => {
    const tasks = [
      thread(chat, "Trip planning", null),
      thread(task, "Plan Tokyo trip", null),
      thread(helper, "Check fares", task),
    ];
    // A sidebar task lives in the sidebar: it has no way back.
    expect(threadRequester(snapshot(tasks), task)).toBeNull();
    expect(threadRequester(snapshot(tasks), helper)).toEqual({
      threadId: task,
      title: "Plan Tokyo trip",
    });
    // An automation on the parent task retasks the helper; it still lives under the trip.
    const retasked = snapshot(tasks, {
      [assignment.id]: {
        ...assignment,
        parentThreadId: ThreadIdSchema.parse(chat),
        workerThread: { ...assignment.workerThread, id: ThreadIdSchema.parse(helper) },
      },
    });
    expect(threadRequester(retasked, helper)).toEqual({ threadId: task, title: "Plan Tokyo trip" });
    expect(listedRowThreadId(retasked, helper)).toBe(task);
  });

  it("names its task's requester only when the Thread itself is not held", () => {
    expect(
      threadRequester(
        snapshot([thread(task, "Plan Tokyo trip", null)], {
          [assignment.id]: {
            ...assignment,
            parentThreadId: ThreadIdSchema.parse(task),
            workerThread: { ...assignment.workerThread, id: ThreadIdSchema.parse(helper) },
          },
        }),
        helper,
      ),
    ).toEqual({ threadId: task, title: "Plan Tokyo trip" });
  });

  it("offers no way back to a conversation this reader cannot open, or to none", () => {
    expect(threadRequester(snapshot([thread(task, "Plan", elsewhere)]), task)).toBeNull();
    expect(threadRequester(snapshot([thread(task, "Plan", null)]), task)).toBeNull();
    expect(threadRequester(snapshot([]), task)).toBeNull();
  });
});

it("moves only where its person puts it, ties by id, and merges freshest copies", () => {
  const placed = (index: number, title: string, orderKey: string, pinned = false): TaskEntry => {
    const row = entry(index, title, "idle", 3, 2);
    return { ...row, thread: { ...row.thread, orderKey, pinned } };
  };
  const a = placed(1, "A", "8");
  const b = placed(2, "B", "8");
  const titlesOf = (entries: readonly TaskEntry[]) => titles(taskList(snapshot(entries)).open);
  expect(titlesOf([b, a])).toEqual(["A", "B"]);
  const changed = {
    ...a,
    thread: { ...a.thread, title: "Edited", icon: "plane" as const, updatedAt: hoursAgo(0) },
  };
  expect(titlesOf([changed, b])).toEqual(["Edited", "B"]);
  // Asking it something never moves it: only its place does.
  const asked = { ...changed, thread: { ...changed.thread, askedAt: hoursAgo(0) } };
  const lowered = { ...b, thread: { ...b.thread, askedAt: hoursAgo(0) } };
  expect(titlesOf([asked, lowered])).toEqual(["Edited", "B"]);
  expect(titlesOf([{ ...a, thread: { ...a.thread, orderKey: "9" } }, b])).toEqual(["B", "A"]);
  const list = taskList(snapshot([a, b, placed(3, "Pinned", "f", true)]));
  expect(titles(listItemRows(list.pinned))).toEqual(["Pinned"]);
  expect(titles(list.open)).toEqual(["Pinned", "A", "B"]);
  expect(mergeTaskEntries([a, b], [changed]).map(({ thread }) => thread.title)).toEqual([
    "Edited",
    "B",
  ]);
});

describe("doneTaskList", () => {
  it("reads newest Done first, and an unread Done task only a Done list holds waits in Ready", () => {
    const done = (index: number, title: string, asked: number, doneHours: number): TaskEntry => {
      const held = entry(index, title, "idle", asked, asked);
      return {
        ...held,
        thread: { ...held.thread, doneAt: hoursAgo(doneHours), doneReason: "quiet" },
      };
    };
    // Pages merge in asked order, as the client holds them.
    const entries = mergeTaskEntries([
      done(1, "Asked long ago, Done just now", 200, 1),
      done(2, "Asked lately, Done earlier", 5, 4),
      done(3, "Reported after Done", 300, 2),
    ]);
    const held = snapshot(entries, { unread: [3] });
    const state: HostSnapshot = {
      ...held,
      tasks: { entries: [], window: base.tasks!.window },
      doneTasks: { [mainDoneTasks]: { entries: held.tasks!.entries, window: base.tasks!.window } },
    };
    expect(titles(doneTaskList(state)!.rows)).toEqual([
      "Asked long ago, Done just now",
      "Asked lately, Done earlier",
    ]);
    expect(titles(taskList(state).open)).toEqual(["Reported after Done"]);
  });
});

it("keeps an asking task visible when its decision is outside the loaded page", () => {
  const task = entry(999, "Waiting for approval", "idle", 1, 1);
  const state = snapshot([{ ...task, thread: { ...task.thread, pendingRequests: 1 } }]);
  const rows = taskList({ ...state, waitingRequests: [] });
  expect([...rows.open, ...rows.done].find((row) => row.threadId === task.thread.id)?.tone).toBe(
    "asking",
  );
});

describe("taskWaitingReason", () => {
  it("says the account is getting ready from the thread's own Runs, which a real snapshot lacks", async () => {
    const client = new MockHostClient({ latencyMs: 0 });
    await client.load();
    const base = client.getSnapshot();
    const thread = base.threads.find(
      ({ id, harnessInstanceId }) =>
        base.harnesses.some((harness) => harness.id === harnessInstanceId) &&
        !Object.values(base.assignments).some(({ parentThreadId }) => parentThreadId === id) &&
        !base.waitingRequests.some(({ request }) => request.originatingThreadId === id),
    )!;
    const harness = base.harnesses.find(({ id }) => id === thread.harnessInstanceId)!;
    const snapshot: HostSnapshot = {
      ...base,
      runQueue: [],
      environments: withAccountPreparing(
        base.environments.map((environment) => ({ ...environment, connected: true })),
        harness,
      ),
      threads: base.threads.map((candidate) =>
        candidate.id === thread.id
          ? { ...candidate, status: "waiting" as const, inputQueuePaused: false }
          : candidate,
      ),
    };
    const queued = {
      id: createId("run"),
      threadId: thread.id,
      status: "queued" as const,
      createdAt: new Date().toISOString(),
      runOrdinal: 1,
    };
    expect(taskWaitingReason(snapshot, thread.id)).toBeNull();
    expect(taskWaitingReason(snapshot, thread.id, [queued])).toMatchObject({
      kind: "account-preparing",
    });

    const held = {
      ...queued,
      startHoldReason: "previous-stop-unconfirmed" as const,
    };
    const holdReason = taskWaitingReason(snapshot, thread.id, [held]);
    expect(holdReason?.kind).toBe("stop-unconfirmed");
    expect(holdReason?.label).toContain("couldn’t confirm the last Run stopped");

    client.dispose();
  });

  it("shows Couldn’t confirm it stopped as a neutral waiting hold instead of a red failure", () => {
    const unprovenRow = taskList(
      snapshot([
        {
          ...entry(99, "Unconfirmed stop task", "failed", 1, 1, {
            failure: "Stopping could not be confirmed.",
          }),
          failureCode: "execution_termination_unproven",
        },
      ]),
    ).open[0]!;
    expect(unprovenRow.tone).toBe("waiting");
    expect(unprovenRow.stopped).toBe(true);
    expect(unprovenRow.failureCode).toBe("execution_termination_unproven");
    expect(unprovenRow.line).toBe("Couldn’t confirm it stopped");
    expect(unprovenRow.line).not.toContain("Couldn’t finish");
    expect(taskRowLabel(unprovenRow)).toBe("Unconfirmed stop task: Couldn’t confirm it stopped");
    expect(taskRowLabel(unprovenRow).toLowerCase()).not.toContain("couldn’t finish");
  });

  it("keeps a read failure distinct from success without announcing it again on a direct message", () => {
    const failedEntry: TaskEntry = {
      ...entry(101, "Broken task", "failed", 1, 1, {
        failure: "Provider error",
        lastReply: "Checked the logs.",
      }),
      failureCode: "provider_error",
    };
    const unseen = taskList(snapshot([failedEntry], { unread: [101] })).open[0]!;
    expect(unseen).toMatchObject({
      tone: "failed",
      failureCode: "provider_error",
      line: "Provider error",
      unread: true,
      quiet: false,
    });

    const seen = taskList(snapshot([failedEntry])).open[0]!;
    expect(seen).toMatchObject({
      tone: "failed",
      failureSeen: true,
      line: "Provider error",
      unread: false,
      stopped: true,
      quiet: true,
    });
    expect(taskRowLabel(seen)).toContain("couldn’t finish");

    const withDirectMessage = snapshot([failedEntry]);
    const dmEntry = withDirectMessage.tasks!.entries[0]!;
    const afterDirectMessage = taskList({
      ...withDirectMessage,
      tasks: {
        ...withDirectMessage.tasks!,
        entries: [
          {
            ...dmEntry,
            thread: {
              ...dmEntry.thread,
              latestDirectMessageAt: "2026-01-03T00:00:00.000Z",
            },
          },
        ],
      },
    }).open[0]!;
    expect(afterDirectMessage).toMatchObject({
      tone: "failed",
      failureSeen: true,
      unread: true,
      stopped: true,
      quiet: false,
    });
    expect(taskRowLabel(afterDirectMessage)).toContain("unread");
  });

  it("settles a stopped parent with only stalled children quietly", () => {
    const stalled = { ...idleTaskWork, tasks: { ...idleTaskWork.tasks, stalled: 1 } };
    const stoppedParent = entry(102, "Stopped parent", "idle", 2, 2, { lastReply: "Paused." });
    const unpausedParent = entry(103, "Waiting parent", "idle", 1, 1);
    const list = taskList(
      snapshot([
        {
          ...stoppedParent,
          thread: { ...stoppedParent.thread, inputQueuePaused: true, work: stalled },
        },
        {
          ...unpausedParent,
          thread: { ...unpausedParent.thread, inputQueuePaused: false, work: stalled },
        },
      ]),
    );
    expect(list.open.find((row) => row.title === "Stopped parent")).toMatchObject({
      tone: "stopped",
      stopped: true,
      quiet: true,
      workLine: null,
      line: "Stopped",
    });
    expect(list.open.find((row) => row.title === "Waiting parent")).toMatchObject({
      tone: "waiting",
      stopped: false,
      workLine: "1 task stopped",
    });
  });

  it("shows a queued task held behind previous-stop-unconfirmed as waiting, not working", () => {
    const heldEntry = entry(104, "Held follow-up", "running", 1, 1);
    const list = taskList(
      snapshot([
        {
          ...heldEntry,
          thread: {
            ...heldEntry.thread,
            runQueued: true,
            runStartHoldReason: "previous-stop-unconfirmed",
          },
        },
      ]),
    );
    expect(list.running).toBe(0);
    expect(list.open[0]).toMatchObject({
      title: "Held follow-up",
      tone: "waiting",
      failureCode: "execution_termination_unproven",
      stopped: false,
    });
    expect(list.open[0]!.line.toLowerCase()).toContain("couldn’t confirm");
  });

  it("says when a task stopped by a usage limit can go on", () => {
    const runId = createId("run");
    const limited = (index: number, resetAt: string | null, scheduled = false): TaskEntry => {
      const task = entry(index, "Ship the fix", "failed", 1, 1, { failure: "Limit reached." });
      return {
        ...task,
        failureCode: harnessUsageLimitFailureCode,
        thread: {
          ...task.thread,
          usageLimitResetAt: resetAt,
          limitRecovery: scheduled && resetAt ? { runId, resetAt, autoResume: true } : null,
        },
      };
    };
    const rowOf = (task: TaskEntry) => taskList(snapshot([task])).open[0]!;
    const label = (row: TaskRow) => taskRowLabel(row, now).replaceAll("\u202f", " ");
    const at = (days: number) => {
      const date = new Date(now);
      return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, 23, 28);
    };

    const unscheduled = rowOf(limited(1, at(3).toISOString()));
    expect(unscheduled).toMatchObject({
      tone: "failed",
      line: "Limited",
      usageLimit: { resetAt: at(3).toISOString(), scheduled: false },
    });
    expect(label(unscheduled)).toBe("Ship the fix, limited");
    expect(label(rowOf(limited(2, null)))).toBe("Ship the fix, limited");
    expect(label(rowOf(limited(3, at(0).toISOString(), true)))).toBe(
      "Ship the fix, resumes 11:28 PM",
    );
    const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });
    expect(label(rowOf(limited(4, at(3).toISOString(), true)))).toBe(
      `Ship the fix, resumes ${weekday.format(at(3))}`,
    );
    expect(label(rowOf(limited(5, at(20).toISOString(), true)))).toBe(
      `Ship the fix, resumes ${new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(at(20))}`,
    );
    expect(label(rowOf(limited(6, at(-1).toISOString())))).toBe("Ship the fix, ready to resume");
    // Scheduling it is news for the row.
    expect(sameTaskRow(unscheduled, rowOf(limited(1, at(3).toISOString(), true)))).toBe(false);
    expect(sameTaskRow(unscheduled, rowOf(limited(1, at(3).toISOString())))).toBe(true);
  });

  it("shows provider retry progress instead of generic Working when a running task is retrying", () => {
    const task = entry(1001, "Set up Sales CRM", "running", 1, 1);
    const retrying = {
      ...task,
      thread: {
        ...task.thread,
        status: "running" as const,
        doneAt: null,
        pendingRequests: 0,
        retry: {
          status: "retrying" as const,
          attempt: 2,
          maxAttempts: 5,
          message: "Selected model is at capacity.",
        },
      },
    };
    const list = taskList(snapshot([retrying]));
    expect(list.open[0]).toMatchObject({
      threadId: task.thread.id,
      tone: "working",
      line: "Retrying (2/5)",
    });

    const recovered = {
      ...retrying,
      thread: { ...retrying.thread, retry: null },
    };
    expect(taskList(snapshot([recovered])).open[0]).toMatchObject({
      threadId: task.thread.id,
      tone: "working",
      line: "Working",
    });
  });
});

describe("where the person answers what waits on them", () => {
  async function home() {
    const client = new MockHostClient({ latencyMs: 0, ...mockConnectedAgents("seeded") });
    await client.load();
    const before = client.getSnapshot();
    client.mockAgentWork();
    const snapshot = client.getSnapshot();
    client.dispose();
    return { before, snapshot };
  }
  const agentAsk = ({ request }: WaitingRequestView) =>
    request.originatingConnectionId === mockAgentWorkAgents.waiting;
  const taskAsk = ({ request }: WaitingRequestView) => request.originatingThreadId !== null;

  it("goes to the ask a notification names while it waits, and nowhere once it does not", async () => {
    const { snapshot } = await home();
    expect(waitingTarget(snapshot, mockAgentOperationRequestId)).toEqual({
      kind: "agent",
      connectionId: mockAgentWorkAgents.waiting,
      requestId: mockAgentOperationRequestId,
    });
    const task = snapshot.waitingRequests.find(taskAsk)!;
    expect(waitingTarget(snapshot, task.request.id)).toMatchObject({
      kind: "task",
      requestId: task.request.id,
    });
    expect(waitingTarget(snapshot, "req_answered")).toBeNull();
  });

  /**
   * Everything that can ask (`validateRequestInvariants` admits exactly these origins), each with
   * the one place the person is told of it: the row of a task in the list, or a pop-up that stays
   * until it is answered. An origin in neither would wait unseen.
   */
  it("tells the person of an ask from every origin, in exactly one place", async () => {
    const { snapshot } = await home();
    const listed = taskList(snapshot).open.find(({ done }) => !done)!.threadId as ThreadId;
    const ask = snapshot.waitingRequests.find(taskAsk)!;
    const worker = createId("thread");
    const unlisted = createId("thread");
    const none = {
      originatingRunId: null,
      originatingOccurrenceId: null,
      originatingWatchActivationId: null,
      originatingConnectionId: null,
      originatingHomeKey: null,
      originatingThreadId: null,
      originatingNodeId: undefined,
      mode: "durable" as const,
      kind: "person.question" as const,
      payload: { kind: "person.question" as const },
      agentOperation: undefined,
    };
    const occurrence = createId("triggerOccurrence");
    const watch = createId("triggerWatchActivation");
    type Origin = Partial<WaitingRequestView["request"]>;
    const cases: readonly (readonly [
      string,
      Origin,
      Partial<WaitingRequestView>,
      { readonly row: string } | { readonly target: RequestTarget["kind"] },
    ])[] = [
      [
        "a task's own Run",
        { originatingRunId: createId("run"), originatingThreadId: listed },
        {},
        { row: listed },
      ],
      [
        "a subagent inside a task's Run",
        {
          originatingRunId: createId("run"),
          originatingThreadId: listed,
          originatingNodeId: createId("executionNode"),
        },
        {},
        { row: listed },
      ],
      [
        "work a task handed out",
        { originatingRunId: createId("run"), originatingThreadId: worker },
        {
          assignments: [
            {
              id: createId("delegation"),
              parentThreadId: listed,
              workerThread: { id: worker, title: "Helper" },
            },
          ],
        },
        { row: listed },
      ],
      [
        "a task linked under another",
        { originatingRunId: createId("run"), originatingThreadId: worker },
        { presentation: { threadId: listed, workerThread: { id: worker, title: "Monitor" } } },
        { row: listed },
      ],
      [
        "an automation in a task",
        { originatingOccurrenceId: occurrence, originatingThreadId: listed },
        {},
        { row: listed },
      ],
      [
        "an automation with no task in the list",
        { originatingOccurrenceId: occurrence, originatingThreadId: unlisted },
        {},
        { target: "task" },
      ],
      [
        "a watch in a task",
        { originatingWatchActivationId: watch, originatingThreadId: listed },
        {},
        { row: listed },
      ],
      [
        "a watch with no task in the list",
        { originatingWatchActivationId: watch, originatingThreadId: unlisted },
        {},
        { target: "task" },
      ],
      [
        "a background job or a voice call",
        { originatingRunId: createId("run"), originatingThreadId: unlisted },
        {},
        { target: "task" },
      ],
      [
        "a connected agent",
        { originatingConnectionId: mockAgentWorkAgents.waiting },
        {},
        { target: "agent" },
      ],
      [
        "the Home in a task",
        { originatingHomeKey: "auth:x", originatingThreadId: listed },
        {},
        { row: listed },
      ],
      ["the Home itself", { originatingHomeKey: "schedule" }, {}, { target: "home" }],
    ];
    for (const [name, origin, around, place] of cases) {
      const request = PendingRequestViewSchema.parse({ ...ask.request, ...none, ...origin });
      const waiting = { ...ask, assignments: [], presentation: null, ...around, request };
      const source = { ...snapshot, waitingRequests: [waiting] };
      const rows = taskAttention(source).map(({ threadId }) => threadId);
      const apart = asksWithoutRow(source).map((entry) => entry.request.id);
      if ("row" in place) {
        expect(rows, name).toEqual([place.row]);
        expect(apart, name).toEqual([]);
        const row = taskList(source).open.find(({ threadId }) => threadId === place.row);
        expect(row?.tone, name).toBe("asking");
        expect(waitingTarget(source, request.id), name).toMatchObject({
          kind: "task",
          threadId: place.row,
        });
      } else {
        expect(rows, name).toEqual([]);
        expect(apart, name).toEqual([request.id]);
        expect(waitingTarget(source, request.id)?.kind, name).toBe(place.target);
      }
    }
  });

  it("answers each ask where who asked it is: its task, its agent's view, or Home", async () => {
    const { snapshot } = await home();
    const agent = snapshot.waitingRequests.find(agentAsk)!.request;
    const task = snapshot.waitingRequests.find(taskAsk)!.request;
    expect(askTarget(agent)).toEqual({
      kind: "agent",
      connectionId: mockAgentWorkAgents.waiting,
      requestId: agent.id,
    });
    expect(askTarget(task)).toEqual({
      kind: "task",
      threadId: task.originatingThreadId,
      requestId: task.id,
    });
    const own = { ...agent, originatingConnectionId: null, originatingThreadId: null };
    expect(askTarget(own)).toEqual({ kind: "home", requestId: agent.id });
  });

  it("knows where to go only once both tasks and the asks the Home states now are read", async () => {
    const { snapshot } = await home();
    expect(asksKnown(snapshot)).toBe(true);
    // Tasks arrive with the shell, before the asks are read: not yet.
    expect(asksKnown({ ...snapshot, waitingRequestsCurrent: false })).toBe(false);
    expect(asksKnown({ ...snapshot, tasks: null })).toBe(false);
  });

  it("never lists a connected agent's work in Tasks or Done", async () => {
    const { before, snapshot } = await home();
    const rows = (source: HostSnapshot) => {
      const { open, done } = taskList(source);
      return [...open, ...done].map(({ threadId }) => threadId);
    };
    expect(rows(snapshot)).toEqual(rows(before));
    expect(snapshot.threads.map(({ id }) => id)).toEqual(before.threads.map(({ id }) => id));
  });
});

describe("arranging the list", () => {
  const row = (threadId: string, extra: Partial<TaskRow> = {}) =>
    ({ threadId, pinned: false, groupId: null, done: false, ...extra }) as TaskRow;
  const ungrouped = [row("a"), row("done", { done: true }), row("b"), row("c")];
  const sales = ["s1", "s2"].map((id) => row(id, { groupId: "sales" }));
  const ops = [row("o1", { groupId: "ops" })];
  const groups = [
    { id: "ops", name: "Ops", pinned: true, rows: ops },
    { id: "sales", name: "Sales", pinned: false, rows: sales },
    { id: "empty", name: "Hiring", pinned: false, rows: [] },
  ];
  const item = (row: TaskRow): TaskListItem => ({ kind: "task", id: row.threadId, row });
  const [a, done, b, c] = ungrouped.map(item);
  const [opsItem, salesItem, emptyItem] = groups.map((group): TaskListItem => ({
    kind: "group",
    id: group.id,
    group,
  }));
  const pins = [row("p1", { pinned: true }), row("p2", { pinned: true, groupId: "sales" })];
  // Pinned: p1, Ops [o1], p2. The rest: a, done, Sales [s1 s2], b, c, Hiring []
  const pinned = [item(pins[0]!), opsItem!, item(pins[1]!)];
  const items = [a!, done!, salesItem!, b!, c!, emptyItem!];
  const list = { pinned, items, open: listItemRows([...pinned, ...items]), groups };
  const recent = { pinned: false, groupId: null };

  it("steps a task within its own section, past a whole group as one row, and not past either end", () => {
    expect(taskStep(list, "b", -1)).toEqual({ ...recent, after: "a" });
    expect(taskStep(list, "a", 1)).toEqual({ ...recent, after: "sales" });
    expect(taskStep(list, "b", 1)).toEqual({ ...recent, after: "c" });
    expect(taskStep({ ...list, hasMore: true }, "b", 1)).toEqual({
      ...recent,
      after: "c",
      step: 1,
    });
    expect(taskStep(list, "c", 1)).toEqual({ ...recent, after: "empty" });
    expect(taskStep(list, "a", -1)).toBeNull();
    expect(taskStep(list, "p1", 1)).toEqual({ pinned: true, after: "ops" });
    expect(taskStep(list, "p2", -1)).toEqual({ pinned: true, after: "p1" });
    expect(taskStep(list, "p2", 1)).toBeNull();
    expect(taskStep(list, "p1", -1)).toBeNull();
    // A task in a pinned group is in that group, not in Pinned.
    expect(taskStep(list, "o1", -1)).toBeNull();
    expect(taskStep(list, "s1", 1)).toEqual({
      pinned: false,
      groupId: "sales",
      after: "s2",
    });
    expect(taskStep(list, "s1", -1)).toBeNull();
    expect(taskStep(list, "s2", 1)).toBeNull();
    expect(taskStep(list, "done", -1)).toBeNull();
    expect(taskStep(list, "missing", 1)).toBeNull();
  });

  it("keeps a task where it stands, in Pinned, a group or the rest", () => {
    expect(taskPlacementNow(list, "p2")).toEqual({ pinned: true, after: "ops" });
    expect(taskPlacementNow(list, "a")).toEqual({ ...recent, after: null });
    expect(taskPlacementNow(list, "b")).toEqual({ ...recent, after: "sales" });
    expect(taskPlacementNow(list, "s2")).toEqual({ pinned: false, groupId: "sales", after: "s1" });
    expect(taskPlacementNow(list, "done")).toBeNull();
  });

  it("steps a group within Pinned or the rest, whichever it is in, and not past either end", () => {
    // Nothing lands beside a Done row, which the Home no longer lists.
    expect(taskGroupStep(list, "sales", -1)).toEqual({ pinned: false, after: null });
    expect(taskGroupStep(list, "sales", 1)).toEqual({ pinned: false, after: "b" });
    expect(taskGroupStep(list, "empty", -1)).toEqual({ pinned: false, after: "b" });
    expect(taskGroupStep({ ...list, hasMore: true }, "empty", -1)).toEqual({
      pinned: false,
      after: "b",
      step: -1,
    });
    expect(taskGroupStep(list, "empty", 1)).toBeNull();
    expect(taskGroupStep({ ...list, items: [salesItem!, a!] }, "sales", -1)).toBeNull();
    expect(taskGroupStep(list, "gone", 1)).toBeNull();
    expect(taskGroupStep(list, "ops", -1)).toEqual({ pinned: true, after: null });
    expect(taskGroupStep(list, "ops", 1)).toEqual({ pinned: true, after: "p2" });
    expect(taskGroupStep({ ...list, pinned: [opsItem!] }, "ops", 1)).toBeNull();
  });

  it("takes a task out of its group: below it, or atop the rest when the group is pinned", () => {
    expect(taskOutOfGroup(list, "sales")).toEqual({ ...recent, after: "sales" });
    expect(taskOutOfGroup(list, "ops")).toEqual({ ...recent, after: null });
    expect(taskOutOfGroup(list, "gone")).toEqual({ ...recent, after: null });
  });

  it("shows each unanswered placement where it was put, in the order they were made", () => {
    // Every one shares a key, as tasks from before arranging do: no key could show these.
    const tied = ["A", "B", "C", "D"].map((title, index) => {
      const row = entry(index + 1, title, "idle", 3, 2);
      return { ...row, thread: { ...row.thread, orderKey: "8" } };
    });
    const id = (index: number) => tied[index]!.thread.id;
    const shown = (...placements: [number, TaskPlacement][]) => {
      const list = taskList({
        ...snapshot(tied),
        taskPlacements: new Map(placements.map(([index, placement]) => [id(index), placement])),
      });
      return [list.pinned, list.items].map((part) => titles(listItemRows(part)));
    };
    expect(shown()).toEqual([[], ["A", "B", "C", "D"]]);
    expect(shown([0, { pinned: false, after: id(2) }])).toEqual([[], ["B", "C", "A", "D"]]);
    expect(shown([3, { pinned: false, after: null }])).toEqual([[], ["D", "A", "B", "C"]]);
    expect(shown([2, { pinned: true, after: null }], [1, { pinned: true, after: id(2) }])).toEqual([
      ["C", "B"],
      ["A", "D"],
    ]);
    expect(
      shown([0, { pinned: false, after: id(3) }], [3, { pinned: false, after: null }]),
    ).toEqual([[], ["D", "B", "C", "A"]]);
    // Below a task no longer in that section: where its key puts it, until the Home refuses it.
    expect(shown([0, { pinned: false, after: "gone" }])).toEqual([[], ["A", "B", "C", "D"]]);
  });

  describe("with groups", () => {
    const group = (id: string, name: string, orderKey: string) =>
      ({ id, name, orderKey }) as TaskGroup;
    const sales = group("tkg_sales", "Sales", "c");
    const hiring = group("tkg_hiring", "Hiring", "e");
    const tasks = ["A", "B", "C", "D"].map((title, index) => entry(index + 1, title, "idle", 3, 2));
    const id = (index: number) => tasks[index]!.thread.id;
    const listed = (
      members: readonly Partial<TaskEntry["thread"]>[],
      taskGroups: readonly TaskGroup[] = [sales, hiring],
      taskPlacements: ReadonlyMap<string, TaskPlacement> = new Map(),
    ) => {
      const list = taskList({
        ...snapshot(
          tasks.map((entry, index) => ({
            ...entry,
            thread: { ...entry.thread, orderKey: "8", ...members[index] },
          })),
        ),
        taskGroups,
        taskPlacements,
      });
      const [pinned, open] = [list.pinned, list.items].map((part) =>
        part.map((item) =>
          item.kind === "task" ? item.row.title : `${item.group.name}[${titles(item.group.rows)}]`,
        ),
      ) as [string[], string[]];
      // The tasks as they are drawn are those of both parts' rows, and the groups theirs.
      expect(titles(list.open).join()).toBe(
        [...pinned, ...open]
          .map((shown) => shown.replace(/^.*\[(.*)\]$/u, "$1"))
          .filter(Boolean)
          .join(),
      );
      expect(list.groups.map(({ name }) => name)).toEqual(
        [...list.pinned, ...list.items].flatMap((item) =>
          item.kind === "group" ? [item.group.name] : [],
        ),
      );
      for (const [part, isPinned] of [[list.pinned, true] as const, [list.items, false] as const])
        for (const item of part)
          if (item.kind === "group") expect(item.group.pinned).toBe(isPinned);
      return { pinned, open };
    };

    it("stands each group among the tasks in none, by its own place, with its tasks inside", () => {
      expect(listed([{ groupId: sales.id }, {}, { groupId: sales.id }])).toEqual({
        pinned: [],
        open: ["B", "D", "Sales[A,C]", "Hiring[]"],
      });
      const top = { ...hiring, orderKey: "4" };
      const between = { ...sales, orderKey: "9" };
      expect(
        listed(
          [{ groupId: sales.id, orderKey: "f" }, { groupId: hiring.id }, {}, { orderKey: "a" }],
          [between, top],
        ).open,
      ).toEqual(["Hiring[B]", "C", "Sales[A]", "D"]);
    });

    it("shows a group the person is moving where they put it, with its tasks", () => {
      const move = (groupId: string, after: string | null) =>
        listed([{ groupId: sales.id }], [sales, hiring], new Map([[groupId, { ...recent, after }]]))
          .open;
      expect(move(sales.id, null)).toEqual(["Sales[A]", "B", "C", "D", "Hiring[]"]);
      expect(move(hiring.id, id(2))).toEqual(["B", "C", "Hiring[]", "D", "Sales[A]"]);
      expect(move(sales.id, hiring.id)).toEqual(["B", "C", "D", "Hiring[]", "Sales[A]"]);
    });

    it("shows a Pinned task in Pinned alone, whatever its group", () => {
      expect(listed([{ groupId: sales.id, pinned: true }, { groupId: sales.id }])).toEqual({
        pinned: ["A"],
        open: ["C", "D", "Sales[B]", "Hiring[]"],
      });
    });

    it("stands a pinned group among the Pinned tasks, by its own place, with its tasks inside", () => {
      const held = { ...sales, pinned: true, orderKey: "5" };
      const members = [
        { groupId: sales.id },
        { pinned: true, orderKey: "4" },
        { pinned: true, orderKey: "6", groupId: sales.id },
        { groupId: sales.id, orderKey: "9" },
      ];
      expect(listed(members, [held, hiring])).toEqual({
        pinned: ["B", "Sales[A,D]", "C"],
        open: ["Hiring[]"],
      });
      const place = (groupId: string, pinned: boolean, after: string | null) =>
        listed(members, [held, hiring], new Map([[groupId, { pinned, after }]]));
      // Moved within Pinned, out of it, and into it, at once and with its tasks.
      expect(place(sales.id, true, id(2)).pinned).toEqual(["B", "C", "Sales[A,D]"]);
      expect(place(sales.id, false, hiring.id)).toEqual({
        pinned: ["B", "C"],
        open: ["Hiring[]", "Sales[A,D]"],
      });
      expect(place(hiring.id, true, sales.id)).toEqual({
        pinned: ["B", "Sales[A,D]", "Hiring[]", "C"],
        open: [],
      });
      // A task goes directly below a pinned group, and into it.
      const task = (placement: TaskPlacement) =>
        listed(members, [held, hiring], new Map([[id(1), placement]])).pinned;
      expect(task({ pinned: true, after: sales.id })).toEqual(["Sales[A,D]", "B", "C"]);
      expect(task({ pinned: false, groupId: sales.id, after: id(0) })).toEqual([
        "Sales[A,B,D]",
        "C",
      ]);
    });

    it("lists a task whose group is gone with those in none", () => {
      expect(listed([{ groupId: "tkg_deleted" as never }], [hiring])).toEqual({
        pinned: [],
        open: ["A", "B", "C", "D", "Hiring[]"],
      });
    });

    it("shows a move the Home has not answered in the group it goes to", () => {
      const into = (after: string | null) =>
        new Map([[id(3), { pinned: false, groupId: sales.id, after }]]);
      const members = [{ groupId: sales.id }, { groupId: sales.id }];
      expect(listed(members, [sales], into(null)).open).toEqual(["C", "Sales[D,A,B]"]);
      expect(listed(members, [sales], into(id(0))).open).toEqual(["C", "Sales[A,D,B]"]);
      // Out of its group: atop the rest, or directly below the group; unpinned with no group named,
      // back in its own.
      const out = (after: string | null) =>
        listed(members, [sales], new Map([[id(0), { ...recent, after }]])).open;
      expect(out(null)).toEqual(["A", "C", "D", "Sales[B]"]);
      expect(out(sales.id)).toEqual(["C", "D", "Sales[B]", "A"]);
      expect(
        listed(
          [{ groupId: sales.id, pinned: true }, { groupId: sales.id }],
          [sales],
          new Map([[id(0), { pinned: false, after: null }]]),
        ).open,
      ).toEqual(["C", "D", "Sales[A,B]"]);
    });
  });

  it("is arranged once the Home says which groups there are", () => {
    expect(tasksArrangeable({ taskGroups: [] })).toBe(true);
    // Before they arrive every task looks like it is in none, and a drop would take it out of its own.
    expect(tasksArrangeable({ taskGroups: null })).toBe(false);
  });

  it("lists a Done task outside Pinned, whatever a stale copy says", () => {
    const pinned = entry(1, "Pinned", "idle", 1, 1);
    const finished = entry(2, "Done and unread", "idle", 2, 2);
    const list = taskList(
      snapshot(
        [
          { ...pinned, thread: { ...pinned.thread, pinned: true, orderKey: "8" } },
          {
            ...finished,
            thread: { ...finished.thread, pinned: true, orderKey: "4", doneAt: hoursAgo(0) },
          },
        ],
        { unread: [2] },
      ),
    );
    expect(titles(listItemRows(list.pinned))).toEqual(["Pinned"]);
    expect(listItemRows(list.items)).toEqual([
      expect.objectContaining({ title: "Done and unread", pinned: false }),
    ]);
  });

  it("pickableItems filters tasks in place, drops empty groups, and passes each row's drawn group", () => {
    const sales: TaskGroup = { id: createId("taskGroup"), name: "Sales", orderKey: "2" };
    const empty: TaskGroup = { id: createId("taskGroup"), name: "Empty", orderKey: "4" };
    const list = taskList({
      ...snapshot([
        {
          ...entry(1, "Pinned copy", "idle", 1, 1),
          thread: {
            ...entry(1, "Pinned copy", "idle", 1, 1).thread,
            pinned: true,
            groupId: sales.id,
            orderKey: "1",
          },
        },
        {
          ...entry(2, "Lead follow-up", "idle", 2, 2),
          thread: {
            ...entry(2, "Lead follow-up", "idle", 2, 2).thread,
            groupId: sales.id,
            orderKey: "2",
          },
        },
        {
          ...entry(3, "Pilot review", "idle", 3, 3),
          thread: {
            ...entry(3, "Pilot review", "idle", 3, 3).thread,
            groupId: sales.id,
            orderKey: "4",
          },
        },
        {
          ...entry(4, "Loose task", "idle", 4, 4),
          thread: { ...entry(4, "Loose task", "idle", 4, 4).thread, orderKey: "6" },
        },
      ]),
      taskGroups: [sales, empty],
    });
    const shape = (items: readonly TaskListItem[]) =>
      items.map((item) =>
        item.kind === "task"
          ? item.row.title
          : `${item.group.name}[${item.group.rows.map((row) => row.title).join(",")}]`,
      );
    // Default predicate drops empty groups while keeping populated ones in order.
    expect(shape(pickableItems(list.items))).toEqual([
      "Sales[Lead follow-up,Pilot review]",
      "Loose task",
    ]);
    // Matching by group name hits tasks drawn inside the group, never a pinned task drawn outside it.
    const inSales = (row: TaskRow, group: { readonly name: string } | null) =>
      group?.name === "Sales" || row.title.includes("Sales");
    expect(shape(pickableItems(list.pinned, inSales))).toEqual([]);
    expect(shape(pickableItems(list.items, inSales))).toEqual([
      "Sales[Lead follow-up,Pilot review]",
    ]);
    // Filtering out every row inside a group drops the group itself.
    expect(shape(pickableItems(list.items, (row) => row.title.includes("Pilot")))).toEqual([
      "Sales[Pilot review]",
    ]);
    expect(shape(pickableItems(list.items, (row) => row.title === "Loose task"))).toEqual([
      "Loose task",
    ]);
  });
});
