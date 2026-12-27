import { MockHostClient } from "@opensteer/client/mock";
import { mainDoneTasks } from "@opensteer/client/host";
import { expect, it } from "vitest";
import { doneTaskList } from "./task-directory.js";

it("keeps Done paging without a display total", () => {
  const host = new MockHostClient({ latencyMs: 0 });
  try {
    const snapshot = host.getSnapshot();
    const entry = snapshot.tasks!.entries[0]!;
    const done = doneTaskList({
      ...snapshot,
      doneTasks: {
        [mainDoneTasks]: {
          entries: [{ ...entry, thread: { ...entry.thread, doneAt: entry.thread.updatedAt } }],
          window: {
            totalItems: 30,
            itemCount: 1,
            nextBefore: "older",
            hasMore: true,
            byteCount: 0,
          },
        },
      },
    });
    expect(done?.hasMore).toBe(true);
    expect(done).not.toHaveProperty("total");
  } finally {
    host.dispose();
  }
});
