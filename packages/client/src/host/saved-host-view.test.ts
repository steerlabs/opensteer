import { createId } from "@opensteer/core";
import { expect, it } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { mockConnectedAgents } from "../mock/index.js";
import {
  SavedHostViewSchema,
  SavedTaskSchema,
  projectSavedTasks,
  savedViewScopeKey,
} from "./saved-host-view.js";

it("saves task subjects without conversation content or authority", () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const tasks = projectSavedTasks(client.getSnapshot());
    expect(tasks.length).toBeGreaterThan(0);
    for (const task of tasks) {
      expect(Object.keys(task).sort()).toEqual(["glyph", "group", "id", "title"]);
      expect(SavedTaskSchema.parse(task)).toEqual(task);
    }
    const serialized = JSON.stringify(tasks);
    for (const key of [
      "cursor",
      "runId",
      "author",
      "attachment",
      "request",
      "accessMode",
      "sequence",
    ])
      expect(serialized).not.toContain(`"${key}"`);
    expect(SavedHostViewSchema.safeParse({ cursor: "0" }).success).toBe(false);
  } finally {
    client.dispose();
  }
});
it("bounds Unicode subjects and keeps the first fifty as the list draws them: pinned, open, then done", () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const snapshot = client.getSnapshot(),
      template = snapshot.tasks!.entries[0]!;
    const tasks = projectSavedTasks({
      ...snapshot,
      threads: [],
      activeTasks: [],
      threadVisits: {},
      waitingRequests: [],
      tasks: {
        ...snapshot.tasks!,
        entries: Array.from({ length: 60 }, (_, index) => ({
          ...template,
          thread: {
            ...template.thread,
            id: createId("thread"),
            title: "🌺".repeat(1000),
            listed: true,
            pendingRequests: 0,
            status: index % 3 === 1 ? "running" : "idle",
            pinned: index % 3 === 0,
            doneAt: index % 3 === 2 ? new Date().toISOString() : null,
            askedAt: new Date(index * 1000).toISOString(),
          },
        })),
      },
    });
    expect(tasks).toHaveLength(50);
    expect(tasks.map(({ group }) => group)).toEqual([
      ...Array<string>(20).fill("pinned"),
      ...Array<string>(20).fill("open"),
      ...Array<string>(10).fill("done"),
    ]);
    expect(
      tasks.every(
        ({ title }) => new TextEncoder().encode(title).byteLength <= 512 && !title.includes("�"),
      ),
    ).toBe(true);
  } finally {
    client.dispose();
  }
});
it("saves each task under the heading it stood under, the person's groups after the rest", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    await client.load();
    const [first, second] = projectSavedTasks(client.getSnapshot()).filter(
      ({ group }) => group === "open",
    );
    const sales = await client.createTaskGroup("Sales");
    await client.placeTask(first!.id, { pinned: false, groupId: sales, after: null });
    const open = projectSavedTasks(client.getSnapshot()).filter(({ group }) => group === "open");
    expect(open[0]).toEqual(second);
    expect(open.at(-1)).toEqual({ ...first, groupName: "Sales" });
  } finally {
    client.dispose();
  }
});
it("binds saved rows to the expected Host, epoch and login", () => {
  const scope = {
    schema: 3 as const,
    epoch: 6,
    hostIdentity: {
      deploymentId: createId("deployment"),
      hostInstanceId: createId("hostInstance"),
      hostKeyFingerprint: `sha256:${"A".repeat(43)}`,
    },
    loginId: crypto.randomUUID(),
  };
  expect(savedViewScopeKey({ ...scope })).toBe(savedViewScopeKey(scope));
  expect(savedViewScopeKey({ ...scope, epoch: 7 })).not.toBe(savedViewScopeKey(scope));
  expect(savedViewScopeKey({ ...scope, loginId: crypto.randomUUID() })).not.toBe(
    savedViewScopeKey(scope),
  );
  expect(
    SavedHostViewSchema.safeParse({
      ...scope,
      userId: createId("user"),
      capturedAt: new Date().toISOString(),
      tasks: [],
      chat: { messages: [] },
    }).success,
  ).toBe(false);
});

it("saves no task for a connected agent's work: an agent is never a task", () => {
  const seed = mockConnectedAgents("seeded");
  const client = new MockHostClient({ ...seed, latencyMs: 0 });
  try {
    const before = projectSavedTasks(client.getSnapshot());
    expect(before.length).toBeGreaterThan(0);
    client.mockAgentWork({ livePanel: "three" });
    expect(Object.keys(client.getSnapshot().agentLive ?? {})).not.toEqual([]);
    expect(projectSavedTasks(client.getSnapshot())).toEqual(before);
  } finally {
    client.dispose();
  }
});
