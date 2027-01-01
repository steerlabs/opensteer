// @vitest-environment happy-dom
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { ThreadIdSchema, createId } from "@opensteer/core";
import type { TranscriptFixtureSnapshot } from "@opensteer/client/host";
import type { MockHostClient } from "@opensteer/client/mock";
import { click, element, history, mount, until } from "./workspace.interaction.test-support.js";

/**
 * The mock's tasks with one made a helper: unlisted, with no row of its own,
 * and handed out by `parent`. It is a Thread no assignment names, so its way
 * back is its lineage alone.
 */
function withHelper(
  client: MockHostClient,
  parent: (snapshot: TranscriptFixtureSnapshot, task: string) => string,
): { readonly helper: string; readonly task: string } {
  const read = client.getSnapshot.bind(client);
  const base = read();
  const workers = new Set<string>(
    Object.values(base.assignments).map(({ workerThread }) => workerThread.id),
  );
  const listed = base.threads.filter(({ listed, purpose }) => purpose === "task" && listed);
  // A task that needs the reader: the sidebar always lists those.
  const asking = new Set<string>(
    base.waitingRequests.flatMap(({ request }) =>
      request.originatingThreadId ? [request.originatingThreadId] : [],
    ),
  );
  const task = listed.find(({ id }) => asking.has(id)) ?? listed[0]!;
  const helper = listed.find(({ id }) => id !== task.id && !workers.has(id))!;
  const parentThreadId = ThreadIdSchema.parse(parent(base, task.id));
  const unlisted = <Entry extends { readonly thread: { readonly id: string } }>(
    entries: readonly Entry[],
  ) => entries.filter(({ thread }) => thread.id !== helper.id);
  const cache = new WeakMap<TranscriptFixtureSnapshot, TranscriptFixtureSnapshot>();
  vi.spyOn(client, "getSnapshot").mockImplementation(() => {
    const snapshot = read();
    let held = cache.get(snapshot);
    if (!held) {
      held = {
        ...snapshot,
        activeTasks: unlisted(snapshot.activeTasks),
        tasks: snapshot.tasks && { ...snapshot.tasks, entries: unlisted(snapshot.tasks.entries) },
        threads: snapshot.threads.map((thread) =>
          thread.id === helper.id ? { ...thread, listed: false, parentThreadId } : thread,
        ),
        // A helper hands nothing out and runs no automations of its own, so its
        // header shows only the way back.
        assignments: Object.fromEntries(
          Object.entries(snapshot.assignments).filter(
            ([, assignment]) => assignment.parentThreadId !== helper.id,
          ),
        ),
        threadAutomations: { ...snapshot.threadAutomations, [helper.id]: [] },
      };
      cache.set(snapshot, held);
    }
    return held;
  });
  return { helper: helper.id, task: task.id };
}

const current = () =>
  [...document.querySelectorAll<HTMLElement>('.sidebar [aria-current="page"]')].map(
    (link) => link.closest<HTMLElement>("[data-thread-id]")?.dataset.threadId ?? link.textContent,
  );

// Ways a helper's page can fail its reader: the sidebar marks nothing, since
// the helper has no row, so the reader cannot tell where they are; the page
// gives no way back to the work it was for; or it offers one into a
// conversation the reader cannot open.
describe("a helper's place among the reader's tasks", () => {
  it.each([
    ["ArrowUp", -1],
    ["ArrowDown", 1],
  ] as const)("uses the highlighted task as the starting point for ⌥⌘%s", async (key, step) => {
    await mount((client) => `/tasks/${withHelper(client, (_, task) => task).helper}`);
    const rows = [...document.querySelectorAll<HTMLAnchorElement>(".side-task__main[href]")];
    const at = rows.findIndex((row) => row.getAttribute("aria-current") === "page");
    expect(at).toBeGreaterThan(0);
    const next = rows[at + step]!;
    const back = element<HTMLAnchorElement>(".conv-header__back");
    back.focus();
    const event = new KeyboardEvent("keydown", {
      key,
      altKey: true,
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      back.dispatchEvent(event);
    });
    expect(history.at(-1)?.path).toBe(next.pathname);
    expect(event.defaultPrevented).toBe(true);
  });

  it("marks the task it works for and leads back to it", async () => {
    let lineage!: ReturnType<typeof withHelper>;
    await mount((client) => {
      lineage = withHelper(client, (_, task) => task);
      return `/tasks/${lineage.helper}`;
    });
    const { helper, task } = lineage;
    const title = element(`.side-task[data-thread-id="${task}"] .side-task__main`).textContent;
    expect(document.querySelector(`.side-task[data-thread-id="${helper}"]`)).toBeNull();
    expect(current()).toEqual([task]);
    const back = element<HTMLAnchorElement>(".conv-header__back");
    expect(back.closest(".conv-header")?.firstElementChild).toBe(back.parentElement);
    expect(back.getAttribute("aria-label")).toMatch(/^Back to /u);
    expect(title).toContain(back.textContent);
    await click(back);
    expect(history.at(-1)!.path).toBe(`/tasks/${task}`);
    expect(current()).toEqual([task]);
  });

  it("offers no way back into a conversation the reader cannot open, and marks nothing", async () => {
    let lineage!: ReturnType<typeof withHelper>;
    await mount((client) => {
      lineage = withHelper(client, () => createId("thread"));
      return `/tasks/${lineage.helper}`;
    });
    expect(document.querySelector(".conv-header__back")).toBeNull();
    expect(element(".conv-header").classList.contains("conv-header--trail")).toBe(false);
    expect(current()).toEqual([]);
  });
});

function withFamily(
  client: MockHostClient,
  earlierOnly = false,
  parentOf: (snapshot: TranscriptFixtureSnapshot) => string = (snapshot) => {
    const workers = new Set<string>(
      Object.values(snapshot.assignments).map(({ workerThread }) => workerThread.id),
    );
    return snapshot.threads.find(({ id, purpose }) => purpose === "task" && !workers.has(id))!.id;
  },
) {
  const read = client.getSnapshot.bind(client);
  const base = read();
  const parent = ThreadIdSchema.parse(parentOf(base));
  const firstAssignment = Object.values(base.assignments)[0]!;
  const assignments = [
    firstAssignment,
    ...base.threads
      .filter(
        (thread) =>
          thread.purpose === "task" &&
          thread.id !== firstAssignment.workerThread.id &&
          thread.id !== parent,
      )
      .slice(0, 5)
      .map((thread) => ({
        ...firstAssignment,
        id: createId("delegation"),
        workerThread: {
          ...firstAssignment.workerThread,
          id: ThreadIdSchema.parse(thread.id),
          title: thread.title,
        },
      })),
  ];
  const first = assignments[0]!;
  const cache = new WeakMap<TranscriptFixtureSnapshot, TranscriptFixtureSnapshot>();
  vi.spyOn(client, "getSnapshot").mockImplementation(() => {
    const snapshot = read();
    let held = cache.get(snapshot);
    if (!held) {
      held = {
        ...snapshot,
        waitingRequests: earlierOnly
          ? []
          : [
              {
                ...base.waitingRequests[0]!,
                assignments: [
                  { id: first.id, parentThreadId: parent, workerThread: first.workerThread },
                ],
              },
            ],
        assignments: Object.fromEntries(
          assignments.map((assignment, index) => [
            assignment.id,
            {
              ...assignment,
              parentThreadId: parent,
              status: earlierOnly || index > 0 ? ("completed" as const) : ("open" as const),
              finishedAt: earlierOnly || index > 0 ? new Date().toISOString() : null,
            },
          ]),
        ),
        threadAutomations: earlierOnly
          ? {}
          : {
              [parent]: [
                {
                  id: "family-automation",
                  name: "Morning check",
                  kind: "schedule",
                  paused: false,
                  ended: false,
                  taskId: null,
                  nextFireAt: new Date(Date.now() + 3600_000).toISOString(),
                },
              ],
            },
      };
      cache.set(snapshot, held);
    }
    return held;
  });
  return { first, count: assignments.length, parent };
}

describe("the conversation's family", () => {
  it("shows running work, automations and collapsed earlier work, and returns focus on Escape", async () => {
    await mount((client) => `/tasks/${withFamily(client).parent}`);
    const button = element<HTMLButtonElement>(".task-family-button");
    expect(button.getAttribute("aria-label")).toContain("1 task running");
    expect(button.getAttribute("aria-label")).toContain("1 automation");
    expect(button.getAttribute("aria-label")).toContain("one is asking");
    expect(button.getAttribute("aria-label")).toContain("one is asking");
    await click(button);
    expect(element('[aria-label="Running"]').textContent).toContain("Running · 1");
    expect(element('[aria-label="Automations"]').textContent).toContain("Morning check");
    expect(element<HTMLAnchorElement>(".task-family a").getAttribute("href")).toContain(
      "/automations/family-automation",
    );
    const earlier = element('[aria-label="Earlier"]');
    {
      expect(earlier.querySelector(".task-family__row")).toBeNull();
      await click(element<HTMLButtonElement>(".task-family__toggle"));
      expect(earlier.querySelector(".task-family__row")).not.toBeNull();
    }
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await until("Escape never closed the family and returned focus", () => {
      expect(document.querySelector(".popover--task-family")).toBeNull();
      expect(document.activeElement).toBe(button);
    });
    await click(button);
    await click(element<HTMLAnchorElement>(".task-family a"));
    expect(history.at(-1)!.path).toBe("/automations/family-automation");
    expect(document.querySelector(".popover--task-family")).toBeNull();
  });

  it("shows earlier-only work expanded", async () => {
    let count = 0;
    await mount((client) => {
      const family = withFamily(client, true);
      count = family.count;
      return `/tasks/${family.parent}`;
    });
    expect(element(".task-family-button").textContent).toBe(`${count} earlier`);
    await click(element(".task-family-button"));
    expect(document.querySelectorAll('[aria-label="Earlier"] .task-family__row')).toHaveLength(4);
    await click(
      [...document.querySelectorAll<HTMLButtonElement>(".task-family button")].find(
        (button) => button.textContent === "Show all",
      )!,
    );
    expect(document.querySelectorAll('[aria-label="Earlier"] .task-family__row')).toHaveLength(
      count,
    );
    expect(document.querySelector('[aria-label="Running"]')).toBeNull();
    expect(document.querySelector('[aria-label="Automations"]')).toBeNull();
  });
});

it("closes the family when another header control is pressed", async () => {
  let parent = "";
  await mount((client) => {
    parent = withFamily(client, false, (snapshot) => {
      const workers = new Set<string>(
        Object.values(snapshot.assignments).map(({ workerThread }) => workerThread.id),
      );
      return snapshot.threads.find(({ id, purpose }) => purpose === "task" && !workers.has(id))!.id;
    }).parent;
    return `/tasks/${parent}`;
  });
  await click(element(".task-family-button"));
  expect(document.querySelector(".popover--task-family")).not.toBeNull();
  const menu = element(".conv-header__menu");
  menu.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  await click(menu);
  expect(document.querySelector(".popover--task-family")).toBeNull();
  expect(document.querySelector(".popover--conversation-menu")).not.toBeNull();
});

it("keeps children out of a task's title menu", async () => {
  await mount((client) => {
    const { first } = withFamily(client);
    return `/tasks/${first.workerThread.id}`;
  });
  await click(element(".conv-header__menu"));
  expect(element(".popover--conversation-menu").textContent).not.toContain("Started here");
  expect(document.querySelector(".popover--conversation-menu .task-family__row")).toBeNull();
});
