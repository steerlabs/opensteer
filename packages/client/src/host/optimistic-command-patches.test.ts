import { describe, expect, it } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import type { TranscriptFixtureSnapshot, ThreadSummary } from "./client.js";
import { withThreadState } from "./optimistic-command-patches.js";

describe("task mark patches", () => {
  it("carries thread state into every task copy and names into a completed assignment worker", () => {
    const mock = new MockHostClient({ latencyMs: 0 });
    try {
      const base = mock.getSnapshot();
      const thread: ThreadSummary = { ...base.threads[1]!, icon: "hotel", color: "blue" };
      const entry = { thread, failure: null, lastReply: "Found it" };
      const page = { entries: [entry], window: base.tasks!.window };
      const assignment = {
        workerThread: { id: thread.id, title: thread.title, icon: "hotel", color: "blue" },
        status: "completed",
      } as unknown as TranscriptFixtureSnapshot["assignments"][string];
      const snapshot = {
        ...base,
        threads: [thread],
        tasks: page,
        activeTasks: [entry],
        doneTasks: { main: page },
        assignments: { completed: assignment },
      };
      const result = withThreadState(snapshot, (name) =>
        name.id === thread.id
          ? {
              title: name.title,
              icon: "plane",
              status: "idle",
              work: thread.work,
              inputQueuePaused: true,
            }
          : name,
      );
      expect(result.threads[0]?.icon).toBe("plane");
      for (const copy of [
        result.tasks?.entries[0]?.thread,
        result.activeTasks[0]?.thread,
        result.doneTasks.main?.entries[0]?.thread,
      ])
        expect(copy).toMatchObject({
          icon: "plane",
          color: "blue",
          status: "idle",
          inputQueuePaused: true,
          updatedAt: thread.updatedAt,
        });

      expect(result.assignments.completed?.workerThread.icon).toBe("plane");
      expect(result.tasks?.window).toBe(page.window);
    } finally {
      mock.dispose();
    }
  });
});
