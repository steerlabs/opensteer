import { describe, expect, it } from "vitest";
import type { ThreadStatus } from "@opensteer/core";
import { MockHostClient } from "../mock/mock-host-client.js";
import { tabStoreFixture } from "../test-support/tab-fixtures.js";
import { mainDoneTasks, type HostSnapshot, type TaskEntry, type ThreadSummary } from "./client.js";
import { doneTaskList, taskList } from "./task-list.js";

const now = Date.parse("2026-10-15T12:00:00.000Z");
const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
const threadId = (index: number) =>
  `thr_00000000-0000-4000-8000-${String(900 + index).padStart(12, "0")}`;

const base = new MockHostClient({ latencyMs: 0 }).getSnapshot();
const template = { ...base.threads[0]!, pendingRequests: 0 };

function entry(
  index: number,
  title: string,
  status: ThreadStatus,
  created: number,
  updated: number,
  facts: Partial<ThreadSummary> = {},
): TaskEntry {
  return {
    failure: null,
    lastReply: null,
    thread: {
      ...template,
      askedAt: hoursAgo(created),
      createdAt: hoursAgo(created),
      doneAt: null,
      doneReason: null,
      id: threadId(index),
      latestDirectMessageAt: null,
      markedUnreadAt: null,
      status,
      title,
      updatedAt: hoursAgo(updated),
      ...facts,
    },
  };
}

function snapshot(
  entries: readonly TaskEntry[],
  doneEntries: readonly TaskEntry[] = [],
  threadVisits: Readonly<Record<string, string>> = {},
): HostSnapshot {
  return {
    ...base,
    activeTasks: [],
    assignments: {},
    doneTasks: {
      [mainDoneTasks]: { entries: [...doneEntries], window: base.tasks!.window },
    },
    machines: [],
    tabs: tabStoreFixture([]),
    tasks: {
      entries: [...entries],
      window: base.tasks!.window,
    },
    threads: [],
    threadVisits,
    voiceThreadId: null,
    waitingRequests: [],
  };
}

const titles = (rows: readonly { readonly title: string }[]) => rows.map((row) => row.title);

describe("a turned-off chat with unread messages", () => {
  it("stays in Done instead of entering the open task list", () => {
    const openTask = entry(1, "Book flight", "idle", 5, 4, {
      latestRunCompletedAt: hoursAgo(4),
      lastVisitedAt: hoursAgo(4),
    });
    const unreadDoneTask = entry(2, "Reported after Done", "idle", 10, 2, {
      doneAt: hoursAgo(3),
      doneReason: "quiet",
      latestRunCompletedAt: hoursAgo(2),
      lastVisitedAt: hoursAgo(4),
    });
    const turnedOffManager = entry(3, "Personal manager", "idle", 24, 1, {
      chat: true,
      doneAt: hoursAgo(1),
      latestRunCompletedAt: hoursAgo(2),
      latestDirectMessageAt: hoursAgo(1),
      lastVisitedAt: hoursAgo(3),
    });
    const state = snapshot([openTask], [turnedOffManager, unreadDoneTask]);

    const list = taskList(state);
    expect(list.chats).toEqual([]);
    expect(titles(list.open)).toEqual(["Book flight", "Reported after Done"]);
    expect(titles(doneTaskList(state)!.rows)).toEqual(["Personal manager"]);
    expect(doneTaskList(state)!.rows[0]).toMatchObject({ done: true, unread: true });

    // Opening the ordinary unread Done task still keeps it in place once marked read.
    const readState = snapshot([openTask], [turnedOffManager, unreadDoneTask], {
      [unreadDoneTask.thread.id]: hoursAgo(1),
    });
    const whileReading = taskList(readState, {
      openThreadId: unreadDoneTask.thread.id,
      previous: list,
    });
    expect(titles(whileReading.open)).toEqual(["Book flight", "Reported after Done"]);
  });

  it("moves to Done rather than the open task list while still in the open task window", () => {
    const openTask = entry(1, "Book flight", "idle", 5, 4, {
      latestRunCompletedAt: hoursAgo(4),
      lastVisitedAt: hoursAgo(4),
    });
    const turnedOffManager = entry(2, "Personal manager", "idle", 24, 1, {
      chat: true,
      doneAt: hoursAgo(1),
      latestRunCompletedAt: hoursAgo(2),
      latestDirectMessageAt: hoursAgo(1),
      lastVisitedAt: hoursAgo(3),
    });
    const state = snapshot([openTask, turnedOffManager]);

    const list = taskList(state);
    expect(list.chats).toEqual([]);
    expect(titles(list.open)).toEqual(["Book flight"]);
    expect(titles(list.done)).toEqual(["Personal manager"]);
    expect(list.done[0]).toMatchObject({ done: true, unread: true, tone: "finished" });
  });
});
