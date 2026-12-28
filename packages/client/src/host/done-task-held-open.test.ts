import { createId, idleTaskWork, type ThreadId } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { mainDoneTasks, type HostSnapshot, type TaskEntry } from "./client.js";
import { doneTaskList, taskList } from "./task-list.js";

function doneSnapshot(entry: TaskEntry): HostSnapshot {
  const base = new MockHostClient({ latencyMs: 0 }).getSnapshot();
  const window = base.tasks!.window;
  return {
    ...base,
    tasks: { entries: [], window },
    activeTasks: [],
    doneTasks: { [mainDoneTasks]: { entries: [entry], window } },
    threads: [],
    threadVisits: {},
    waitingRequests: [],
  };
}

function doneEntry(id: ThreadId, markedUnreadAt: string | null): TaskEntry {
  const base = new MockHostClient({ latencyMs: 0 }).getSnapshot();
  return {
    lastReply: null,
    failure: null,
    thread: {
      ...base.threads[0]!,
      id,
      status: "idle",
      pendingRequests: 0,
      work: idleTaskWork,
      doneAt: "2026-10-15T09:00:00.000Z",
      lastVisitedAt: "2026-10-15T09:00:00.000Z",
      markedUnreadAt,
      latestRunCompletedAt: null,
      latestDirectMessageAt: null,
    },
  };
}

describe("unread Done tasks held open while read", () => {
  it("keeps a Done-page task in place once opened until the reader leaves", () => {
    const id = createId("thread");
    const unreadState = doneSnapshot(doneEntry(id, "2026-10-15T10:00:00.000Z"));

    const previous = taskList(unreadState);
    expect(previous.open).toMatchObject([{ threadId: id, done: true, unread: true }]);
    expect(doneTaskList(unreadState)?.rows).toEqual([]);

    const readState: HostSnapshot = {
      ...unreadState,
      threadVisits: { [id]: "2026-10-15T11:00:00.000Z" },
    };
    const opened = taskList(readState, { openThreadId: id, previous });
    expect(opened.open).toMatchObject([{ threadId: id, done: true, unread: false }]);
    expect(opened.done).toEqual([]);

    // Subsequent redraws keep the row in place while the same task remains open.
    const stillOpen = taskList(readState, { openThreadId: id, previous: opened });
    expect(stillOpen.open).toMatchObject([{ threadId: id, done: true, unread: false }]);

    // Leaving the task lets it drop from the open list; Done holds it.
    expect(taskList(readState, { openThreadId: null, previous: stillOpen }).open).toEqual([]);
    expect(doneTaskList(readState)?.rows.map((row) => row.threadId)).toEqual([id]);
  });

  it("does not pull a read Done task into the open list when opened from Done", () => {
    const id = createId("thread");
    const state = doneSnapshot(doneEntry(id, null));

    const previous = taskList(state);
    expect(previous.open).toEqual([]);
    const openedFromDone = taskList(state, { openThreadId: id, previous });
    expect(openedFromDone.open).toEqual([]);
    expect(doneTaskList(state)?.rows.map((row) => row.threadId)).toEqual([id]);
  });
});
