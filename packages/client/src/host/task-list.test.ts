import { tabFixture, tabStoreFixture } from "../test-support/tab-fixtures.js";
import { mergeTaskEntries } from "./task-entries.js";
import { describe, expect, it } from "vitest";
import {
  createId,
  idleTaskWork,
  TabIdSchema,
  ThreadIdSchema,
  WaitingRequestSchema,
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
  type WaitingRequestView,
} from "./client.js";
import {
  askTarget,
  attentionCount,
  attentionKnown,
  attentionTarget,
  doneTaskList,
  heldThread,
  listedRowThreadId,
  sameTaskRow,
  taskList,
  taskAfter,
  taskAttention,
  taskRowLabel,
  taskTime,
  taskWaitingReason,
  threadRequester,
  type TaskRow,
} from "./task-list.js";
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
  expect([...before.working, ...before.ready]).toHaveLength(2);
  expect(presence.working[0]).toBe(before.working[0]);
  expect(presence.ready[0]).toBe(before.ready[0]);

  const changed = taskList({
    ...initial,
    waitingRequests: [asking(1, "Confirm the change")],
  });
  expect(changed.working[0]).not.toBe(before.working[0]);
  expect(changed.working[0]?.tone).toBe("needs-you");
  expect(changed.ready[0]).toBe(before.ready[0]);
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
    working: [
      { tone: "working", line: "Waiting on 2 tasks", badge: 2, stopped: false, quiet: false },
      { tone: "waiting", line: "1 task stopped", badge: 0, stopped: false, quiet: false },
      { tone: "idle", line: "1 command running", badge: 0, stopped: false, quiet: false },
    ],
    running: 1,
    ready: [],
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
  const source = snapshot(rows.map(([row, work]) => ({ ...row, thread: { ...row.thread, work } })));
  const list = taskList(source);
  expect(list.ready.map(({ tone }) => tone)).toEqual(["failed"]);
  expect(list.working.map(({ title, tone }) => [title, tone])).toEqual([
    ["Running parent", "working"],
    ["Waiting parent", "waiting"],
    ["Idle parent", "waiting"],
    ["Live children", "working"],
  ]);
  expect(list.running).toBe(2);
  expect(attentionCount(source.waitingRequests)).toBe(0);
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
      const row = [...list.working, ...list.ready][0];
      expect(row).toMatchObject({
        threadId: ancestor.thread.id,
        tone: "needs-you",
        line: "Choose an option",
      });
      expect(
        [...list.working, ...list.ready].some(({ threadId }) => threadId === worker.thread.id),
      ).toBe(false);
    },
  );

  it("redraws for a mark-only edit without moving the task or changing its state", () => {
    const original = entry(1, "Tokyo flights in May", "running", 2, 1);
    const row = taskList(snapshot([original])).working[0]!;
    expect(row).toMatchObject({ icon: original.thread.icon, color: original.thread.color });
    const changed = taskList(
      snapshot([{ ...original, thread: { ...original.thread, icon: "plane", color: "purple" } }]),
    ).working[0]!;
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

  it("keeps a task that asks its reader in its asked place among the work under way", () => {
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
    expect(titles(list.working)).toEqual([
      "Newest running",
      "Waiting on someone",
      "Older running",
      "Asks the reader",
    ]);
    expect(list.working.map((row) => row.tone)).toEqual([
      "working",
      "waiting",
      "working",
      "needs-you",
    ]);
    expect(list.working[3]!.line).toBe("Pick a night");
    expect(list.ready).toEqual([]);
  });

  it("moves no task when one asks its reader something or the reader answers", () => {
    const entries = [
      entry(1, "Oldest", "running", 10, 0),
      entry(2, "Middle", "waiting", 5, 0),
      entry(3, "Newest", "running", 1, 0),
    ];
    const order = (waiting: readonly WaitingRequest[]) =>
      titles(taskList(snapshot(entries, { waiting })).working);
    const asked = taskList(snapshot(entries, { waiting: [asking(1, "Pick a night")] }));
    expect(asked.working.map(({ tone }) => tone)).toEqual(["working", "waiting", "needs-you"]);
    expect(order([])).toEqual(["Newest", "Middle", "Oldest"]);
    expect(order([asking(1, "Pick a night")])).toEqual(["Newest", "Middle", "Oldest"]);
    expect(order([asking(1, "Pick a night"), asking(2, "Approve the reply")])).toEqual([
      "Newest",
      "Middle",
      "Oldest",
    ]);
  });

  it("lists finished and failed tasks by when a person last asked, so their times read in order", () => {
    const list = taskList(
      snapshot([
        entry(1, "Made first, changed last", "idle", 30, 2),
        entry(2, "Failed", "failed", 5, 10, { failure: "Couldn’t sign in" }),
        entry(3, "Made last, changed first", "idle", 1, 20),
      ]),
    );
    expect(titles(list.ready)).toEqual([
      "Made last, changed first",
      "Failed",
      "Made first, changed last",
    ]);
    expect(list.ready.map((row) => taskTime(row, now))).toEqual(["1h", "5h", "1d"]);
    expect(list.working).toEqual([]);
  });

  it("settles a task a person stopped like a finished one, with its queue held behind Resume", () => {
    const stopped = entry(1, "Stopped", "idle", 3, 2, { lastReply: "Got halfway" });
    const list = taskList(
      snapshot([{ ...stopped, thread: { ...stopped.thread, inputQueuePaused: true } }]),
    );
    expect(list.working).toEqual([]);
    expect(list.ready).toEqual([
      expect.objectContaining({
        tone: "finished",
        line: "Got halfway",
        stopped: true,
        unread: false,
        quiet: true,
      }),
    ]);
    expect(taskTime(list.ready[0]!, now)).toBe("3h");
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
      [...list.working, ...list.ready, ...list.done].map((row) => [row.title, row.quiet]),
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

  it("never marks old work Done automatically, and keeps unread shared Done in Ready until read", () => {
    const old = entry(1, "Still open", "idle", 60, 47);
    const completed = entry(2, "Shared Done", "idle", 61, 48);
    const done = { ...completed, thread: { ...completed.thread, doneAt: hoursAgo(1) } };
    const unread = taskList(snapshot([old, done], { unread: [2] }));
    expect(titles(unread.ready)).toEqual(["Still open", "Shared Done"]);
    expect(unread.done).toEqual([]);
    expect(unread.ready[1]).toMatchObject({ done: true, canBeDone: true });
    const read = taskList(snapshot([old, done]));
    expect(titles(read.ready)).toEqual(["Still open"]);
    expect(titles(read.done)).toEqual(["Shared Done"]);
    // Opened from Ready while unread, reading it does not move it while it is open.
    const opened = taskList(snapshot([old, done]), {
      openThreadId: done.thread.id,
      previous: unread,
    });
    expect(titles(opened.ready)).toEqual(["Still open", "Shared Done"]);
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
    const list = taskList(
      snapshot(
        [entry(1, "Flight award alerts", "running", 1, 0), entry(2, "Finished", "idle", 2, 1)],
        { tabs },
      ),
    );
    expect(list.working[0]!.place).toBe("united.com");
    expect(list.working[0]!.line).toBe("On www.united.com");
    expect(list.ready[0]!.place).toBeNull();
  });

  it("deduplicates history and active entries using the freshest thread", () => {
    const thread = { ...template, status: "running" as const, updatedAt: hoursAgo(3) };
    const stale = { thread, failure: null, lastReply: null };
    const fresh = { ...stale, thread: { ...thread, title: "Fresher", updatedAt: hoursAgo(2) } };
    const source = {
      ...snapshot([stale]),
      activeTasks: [fresh],
    };
    expect(titles(taskList(source).working)).toEqual(["Fresher"]);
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

describe("taskAfter", () => {
  const rows = (...ids: string[]) => ids.map((id) => ({ threadId: id }) as TaskRow);

  it("goes down across Working into Ready, up from the bottom, and nowhere from the last task", () => {
    const list = { working: rows("a", "b"), ready: rows("c") };
    expect(taskAfter(list, "a")).toBe("b");
    expect(taskAfter(list, "b")).toBe("c");
    expect(taskAfter(list, "c")).toBe("b");
    expect(taskAfter({ working: [], ready: rows("a") }, "a")).toBeNull();
    expect(taskAfter(list, "unlisted")).toBeNull();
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
    expect(list.working.map((row) => taskTime(row, now))).toEqual([null, null, null]);
    expect(list.ready.map((row) => taskTime(row, now))).toEqual(["1h", "1h"]);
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
    expect(taskRowLabel(list.ready.find(({ title }) => title === "Trip planning")!)).toContain(
      "The best one is the down blend.",
    );
    expect(list.working.map((row) => taskRowLabel(row))).toEqual([
      "Landlord: Waiting",
      "Check prices, working",
      "Reply to Ana, asking: Approve sending the reply",
    ]);
    expect(list.ready.map((row) => taskRowLabel(row))).toEqual([
      "Amazon orders, finished: Both arrive Thursday.",
      "Name this sign-in, unread, couldn’t finish: Couldn’t open the page",
      "Trip planning, finished: The best one is the down blend.",
    ]);
  });
});

describe("sameTaskRow", () => {
  it("tells rows apart by anything a row shows", () => {
    const [row] = taskList(snapshot([entry(1, "Running", "running", 1, 0)])).working;
    expect(sameTaskRow(row!, { ...row! })).toBe(true);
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

it("moves only for a person's ask, ties by descending id, and merges freshest copies", () => {
  const a = entry(1, "A", "idle", 3, 2);
  const b = entry(2, "B", "idle", 3, 1);
  const titlesOf = (entries: readonly TaskEntry[]) => titles(taskList(snapshot(entries)).ready);
  expect(titlesOf([a, b])).toEqual(["B", "A"]);
  const changed = {
    ...a,
    thread: { ...a.thread, title: "Edited", icon: "plane" as const, updatedAt: hoursAgo(0) },
  };
  expect(titlesOf([changed, b])).toEqual(["B", "Edited"]);
  const asked = { ...changed, thread: { ...changed.thread, askedAt: hoursAgo(0) } };
  expect(titlesOf([asked, b])).toEqual(["Edited", "B"]);
  expect(mergeTaskEntries([a, b], [changed]).map(({ thread }) => thread.title)).toEqual([
    "B",
    "Edited",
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
      quietTasksAvailable: true,
      tasks: { entries: [], window: base.tasks!.window },
      doneTasks: { [mainDoneTasks]: { entries: held.tasks!.entries, window: base.tasks!.window } },
    };
    expect(titles(doneTaskList(state)!.rows)).toEqual([
      "Asked long ago, Done just now",
      "Asked lately, Done earlier",
    ]);
    expect(titles(taskList(state).ready)).toEqual(["Reported after Done"]);
  });
});

it("keeps an asking task visible when its decision is outside the loaded page", () => {
  const task = entry(999, "Waiting for approval", "idle", 1, 1);
  const state = snapshot([{ ...task, thread: { ...task.thread, pendingRequests: 1 } }]);
  const rows = taskList({ ...state, needsYou: { ...base.needsYou!, entries: [] } });
  expect(
    [...rows.working, ...rows.ready, ...rows.done].find((row) => row.threadId === task.thread.id)
      ?.tone,
  ).toBe("needs-you");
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

  it("shows Couldn’t confirm it stopped instead of Couldn’t finish for unproven stops", () => {
    const unprovenRow = taskList(
      snapshot([
        {
          ...entry(99, "Unconfirmed stop task", "failed", 1, 1, {
            failure: "Stopping could not be confirmed.",
          }),
          failureCode: "execution_termination_unproven",
        },
      ]),
    ).ready[0]!;
    expect(unprovenRow.line).toBe("Couldn’t confirm it stopped");
    expect(unprovenRow.line).not.toContain("Couldn’t finish");
    expect(taskRowLabel(unprovenRow)).toContain("couldn’t confirm it stopped");
    expect(taskRowLabel(unprovenRow)).not.toContain("couldn’t finish");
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
    expect(list.working[0]).toMatchObject({
      threadId: task.thread.id,
      tone: "working",
      line: "Retrying (2/5)",
    });

    const recovered = {
      ...retrying,
      thread: { ...retrying.thread, retry: null },
    };
    expect(taskList(snapshot([recovered])).working[0]).toMatchObject({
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

  it("names the person's own task first, in the order Tasks lists them", async () => {
    const { snapshot } = await home();
    expect(snapshot.waitingRequests.some(agentAsk)).toBe(true);
    const asks = new Map(taskAttention(snapshot).map((ask) => [ask.threadId, ask]));
    const listed = taskList(snapshot).working.find((row) => asks.has(row.threadId))!;
    expect(attentionTarget(snapshot)).toEqual({
      kind: "task",
      threadId: listed.threadId,
      requestId: asks.get(listed.threadId)!.requestId,
    });
  });

  it("opens a connected agent's view when only an agent asks, as the count does", async () => {
    const { snapshot: all } = await home();
    const snapshot: HostSnapshot = {
      ...all,
      waitingRequests: all.waitingRequests.filter(agentAsk),
    };
    expect(attentionCount(snapshot.waitingRequests)).toBe(1);
    // An agent's ask is never a task's: Tasks has nothing waiting.
    expect(taskAttention(snapshot)).toEqual([]);
    expect(attentionTarget(snapshot)).toEqual({
      kind: "agent",
      connectionId: mockAgentWorkAgents.waiting,
      requestId: mockAgentOperationRequestId,
    });
    expect(attentionTarget({ ...snapshot, waitingRequests: [] })).toBeNull();
  });

  it("opens Needs you for the Home's own ask, after any agent's", async () => {
    const { snapshot: all } = await home();
    const asked = all.waitingRequests.find(agentAsk)!;
    const homes: WaitingRequestView = {
      ...asked,
      request: {
        ...asked.request,
        id: "req_home" as never,
        originatingConnectionId: null,
        agentOperation: undefined,
      },
    };
    expect(attentionTarget({ ...all, waitingRequests: [homes] })).toEqual({
      kind: "home",
      requestId: "req_home",
    });
    expect(attentionTarget({ ...all, waitingRequests: [homes, asked] })).toMatchObject({
      kind: "agent",
    });
  });

  it("goes where a notification's ask is while it waits, else to the first", async () => {
    const { snapshot } = await home();
    expect(attentionTarget(snapshot, mockAgentOperationRequestId)).toEqual({
      kind: "agent",
      connectionId: mockAgentWorkAgents.waiting,
      requestId: mockAgentOperationRequestId,
    });
    const task = snapshot.waitingRequests.find(taskAsk)!;
    expect(attentionTarget(snapshot, task.request.id)).toMatchObject({
      kind: "task",
      requestId: task.request.id,
    });
    // Answered elsewhere already: the first that still waits.
    expect(attentionTarget(snapshot, "req_answered")).toEqual(attentionTarget(snapshot));
    // The agent's ask a notification named was answered on another device: not its view, which
    // asks nothing now, but the first ask still waiting, a task's; with none left, nowhere.
    const answered = {
      ...snapshot,
      waitingRequests: snapshot.waitingRequests.filter((entry) => !agentAsk(entry)),
    };
    expect(attentionTarget(answered, mockAgentOperationRequestId)).toMatchObject({ kind: "task" });
    expect(
      attentionTarget({ ...snapshot, waitingRequests: [] }, mockAgentOperationRequestId),
    ).toBeNull();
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
    expect(attentionKnown(snapshot)).toBe(true);
    // Tasks arrive with the shell, before the asks are read: not yet.
    expect(attentionKnown({ ...snapshot, waitingRequestsCurrent: false })).toBe(false);
    expect(attentionKnown({ ...snapshot, tasks: null })).toBe(false);
  });

  it("never lists a connected agent's work in Tasks or Done", async () => {
    const { before, snapshot } = await home();
    const rows = (source: HostSnapshot) => {
      const { working, ready, done } = taskList(source);
      return [...working, ...ready, ...done].map(({ threadId }) => threadId);
    };
    expect(rows(snapshot)).toEqual(rows(before));
    expect(snapshot.threads.map(({ id }) => id)).toEqual(before.threads.map(({ id }) => id));
  });
});
