// @vitest-environment happy-dom
import { act } from "react";
import { describe, expect, it } from "vitest";
import { listItemRows, taskList, type HostSnapshot } from "@opensteer/client/host";
import {
  click,
  client,
  element,
  goTo,
  mount,
  until,
} from "./workspace.interaction.test-support.js";

/** The task list's rows as drawn: tasks by id, under the Pinned and Tasks headings. */
const drawn = () =>
  [...document.querySelectorAll<HTMLElement>(".side-section--tasks .side-list > li")].flatMap(
    (row) =>
      row.matches(".side-pinned")
        ? ["Pinned"]
        : row.matches(".side-tasks-head")
          ? ["Tasks"]
          : row.dataset.threadId
            ? [row.dataset.threadId]
            : [],
  );
const row = (id: string) => element<HTMLElement>(`.side-task[data-thread-id="${id}"]`);
/** The open tasks the list draws unpinned, in its order. */
const openIds = () => {
  const { items } = taskList(client.getSnapshot());
  return listItemRows(items).flatMap((entry) => (entry.done ? [] : [entry.threadId]));
};
async function menu(id: string, action: string) {
  await act(async () =>
    row(id).dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
    ),
  );
  await click(element(`[data-action="${action}"]`));
}
/** ⌘↑ or ⌘↓ on a task's row, as the keyboard sends it from its link. */
async function step(id: string, key: "ArrowUp" | "ArrowDown") {
  const main = element<HTMLElement>(".side-task__main", row(id));
  main.focus();
  await act(async () =>
    main.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, metaKey: true }),
    ),
  );
}
const announced = () => element(".side-section--tabs p[aria-live]").textContent;
/** Chooses a view of Tasks from the choice beside its heading. */
async function show(view: string) {
  await click(element(".side-view-pick"));
  const choice = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
    (option) => option.querySelector(".picker__label")?.textContent === view,
  );
  if (!choice) throw new Error(`Missing the ${view} view`);
  await click(choice);
}
/** The person asks a task something, as the composer sends it. */
const ask = (threadId: string, text: string) =>
  client.dispatch({
    type: "thread.sendMessage",
    threadId: threadId as never,
    content: [{ type: "text", text }],
    delivery: "queue",
    idempotencyKey: `ask-${threadId}-${text}`,
  });

describe("arranging tasks", () => {
  it("pins a task to the top of Pinned from its menu, and unpinning puts it atop the rest", async () => {
    await mount("/");
    const [first, second, third] = openIds();
    expect(drawn()).not.toContain("Pinned");
    await menu(third!, "pin");
    await until("The task never went to Pinned", () =>
      expect(drawn().slice(0, 3)).toEqual(["Pinned", third, "Tasks"]),
    );
    await menu(first!, "pin");
    await until("The second pin never headed Pinned", () =>
      expect(drawn().slice(0, 4)).toEqual(["Pinned", first, third, "Tasks"]),
    );
    // Held as the Home answered it: no step back once the answer lands.
    await act(async () => undefined);
    expect(drawn().slice(0, 5)).toEqual(["Pinned", first, third, "Tasks", second]);
    await menu(third!, "unpin");
    await until("Unpinning never put it atop the rest", () =>
      expect(drawn().slice(0, 4)).toEqual(["Pinned", first, "Tasks", third]),
    );
    await menu(first!, "unpin");
    await until("Pinned never went away with its last task", () =>
      expect(drawn().slice(0, 3)).toEqual(["Tasks", first, third]),
    );
  });

  it("moves a task one place with ⌘↓ and ⌘↑, keeps its focus, and says where it went", async () => {
    await mount("/");
    const [first, second] = openIds();
    await step(first!, "ArrowDown");
    expect(openIds().slice(0, 2)).toEqual([second, first]);
    expect(drawn().slice(0, 3)).toEqual(["Tasks", second, first]);
    expect(document.activeElement).toBe(element(".side-task__main", row(first!)));
    expect(announced()).toMatch(/^In Tasks, 2 of \d+$/u);
    await step(first!, "ArrowUp");
    expect(drawn().slice(0, 3)).toEqual(["Tasks", first, second]);
    // At the top of the list there is nowhere further up to go.
    await step(first!, "ArrowUp");
    expect(drawn().slice(0, 3)).toEqual(["Tasks", first, second]);
  });

  it("steps a task across the Tasks heading, pinning or unpinning it", async () => {
    await mount("/");
    const [first, second, third] = openIds();
    await menu(first!, "pin");
    await menu(second!, "pin");
    await until("The tasks never went to Pinned", () =>
      expect(drawn().slice(0, 4)).toEqual(["Pinned", second, first, "Tasks"]),
    );
    await step(first!, "ArrowDown");
    expect(drawn().slice(0, 5)).toEqual(["Pinned", second, "Tasks", first, third]);
    expect(announced()).toMatch(/^In Tasks, 1 of \d+$/u);
    await step(first!, "ArrowUp");
    expect(drawn().slice(0, 4)).toEqual(["Pinned", second, first, "Tasks"]);
    expect(announced()).toBe("In Pinned, 2 of 2");
    // With nothing left pinned there is no Pinned to step into: the menu pins.
    await menu(second!, "unpin");
    await menu(first!, "unpin");
    await until("Pinned never went away", () => expect(drawn()).not.toContain("Pinned"));
    const top = openIds()[0]!;
    await step(top, "ArrowUp");
    expect(drawn()).not.toContain("Pinned");
    expect(openIds()[0]).toBe(top);
  });

  it("keeps a task where the person put it when they ask it something", async () => {
    await mount("/");
    const ids = openIds();
    const last = ids.at(-1)!;
    await step(ids[0]!, "ArrowDown");
    const before = drawn();
    const asked = client.getSnapshot().threads.find((thread) => thread.id === last)!.askedAt;
    await act(async () => {
      await ask(last, "One more thing");
    });
    await until("The message never reached the task", () =>
      expect(client.getSnapshot().threads.find((thread) => thread.id === last)!.askedAt).not.toBe(
        asked,
      ),
    );
    expect(drawn()).toEqual(before);
  });

  it("lands a new task atop the rest, below Pinned", async () => {
    await mount("/");
    const [first] = openIds();
    await menu(first!, "pin");
    await until("The task never went to Pinned", () =>
      expect(drawn().slice(0, 3)).toEqual(["Pinned", first, "Tasks"]),
    );
    const source = client.getSnapshot().threads.find((thread) => thread.id === first)!;
    let fresh = "";
    await act(async () => {
      fresh = (
        await client.seedTask({
          accessMode: source.accessMode,
          environmentId: source.environmentId,
          harnessInstanceId: source.harnessInstanceId,
          modelSelection: source.modelSelection,
          title: "Find a quiet café near the office",
        })
      ).id;
      await ask(fresh, "Find a quiet café near the office");
    });
    await until("The new task never showed atop the rest", () =>
      expect(drawn().slice(0, 4)).toEqual(["Pinned", first, "Tasks", fresh]),
    );
  });

  it("leaves Pinned as it is while Done or Scheduled takes Tasks' place under its heading", async () => {
    await mount("/");
    const [first, second] = openIds();
    await menu(first!, "pin");
    await until("The task never went to Pinned", () =>
      expect(drawn().slice(0, 4)).toEqual(["Pinned", first, "Tasks", second]),
    );
    const pinned = row(first!);
    const heading = element("#sidebar-tasks");
    for (const view of ["Done", "Scheduled"]) {
      await show(view);
      expect(drawn().slice(0, 3)).toEqual(["Pinned", first, "Tasks"]);
      expect(document.querySelector(`.side-task[data-thread-id="${second}"]`)).toBeNull();
      expect(element(".side-section--tasks .side-list").getAttribute("aria-label")).toBe(
        `Pinned and ${view}`,
      );
      // The same elements, not new ones drawn alike: nothing above the rows that changed flickers.
      expect(row(first!)).toBe(pinned);
      expect(element("#sidebar-tasks")).toBe(heading);
    }
    // It can still be unpinned there, and is then where it belongs: among the open tasks.
    await menu(first!, "unpin");
    await until("Pinned never went away", () => expect(drawn()).toEqual(["Tasks"]));
    await show("Active");
    expect(drawn().slice(0, 3)).toEqual(["Tasks", first, second]);
  });

  it("lists a Done task its pinned group still holds once, in Done as soon as that has it", async () => {
    await mount("/");
    const unread = taskList(client.getSnapshot()).open.find(
      (entry) => entry.unread && entry.canBeDone && !entry.done,
    )!;
    expect(unread).toBeDefined();
    const id = unread.threadId;
    await act(async () => {
      const group = await client.createTaskGroup("Sales", id);
      await client.moveTaskGroup(group, { pinned: true, after: null });
      await client.setTaskDone(id, true);
    });
    await until("The group never went to Pinned", () => expect(drawn()[0]).toBe("Pinned"));
    await show("Done");
    // Not yet read, Done does not have it: it stays in its group.
    expect(drawn().slice(0, 3)).toEqual(["Pinned", id, "Tasks"]);
    // Open, it is read. Its group would hold it while it is, and Done lists it too.
    await act(async () => goTo!(`/tasks/${id}`));
    await until("Done never listed the read task", () =>
      expect(drawn().indexOf(id)).toBeGreaterThan(drawn().indexOf("Tasks")),
    );
    expect(drawn().filter((key) => key === id)).toHaveLength(1);
    // Its group, open with nothing left to draw, says so.
    expect(document.querySelector(".side-group + .side-group__empty")).not.toBeNull();
    await show("Active");
    expect(drawn().slice(0, 3)).toEqual(["Pinned", id, "Tasks"]);
  });

  it("offers no place to a Done task still listed: no Pin, and ⌘↓ leaves it be", async () => {
    await mount("/");
    // Done but not yet read, a task stays listed where it was, holding no place of its own.
    const unread = taskList(client.getSnapshot()).open.find(
      (entry) => entry.unread && entry.canBeDone && !entry.done,
    );
    if (!unread) throw new Error("The mock lists no unread task");
    await act(async () => client.setTaskDone(unread.threadId, true));
    await until("The task never went to Done", () =>
      expect(row(unread.threadId).querySelector('[aria-label^="Reopen"]')).not.toBeNull(),
    );
    await act(async () =>
      row(unread.threadId).dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 10,
          clientY: 10,
        }),
      ),
    );
    expect(element('[role="menuitem"]')).toBeTruthy();
    expect(document.querySelector('[data-action="pin"]')).toBeNull();
    const before = drawn();
    await step(unread.threadId, "ArrowDown");
    expect(drawn()).toEqual(before);
  });

  it("leaves ⌘↑ and ⌘↓ to the title while a task is renamed", async () => {
    await mount("/");
    const [, second] = openIds();
    const before = drawn();
    await menu(second!, "rename");
    const title = element<HTMLInputElement>(".thread-title-editor input", row(second!));
    for (const key of ["ArrowUp", "ArrowDown"]) {
      const press = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key,
        metaKey: true,
      });
      await act(async () => title.dispatchEvent(press));
      // The field moves its caret: the key is not taken from it.
      expect(press.defaultPrevented).toBe(false);
    }
    await act(async () => undefined);
    expect(drawn()).toEqual(before);
  });

  it("starts arranging when the Home says which groups there are, though nothing in the list changed", async () => {
    let arranges = false;
    const listeners = new Set<() => void>();
    let last: { readonly source: HostSnapshot; readonly arranges: boolean } | null = null;
    let shown: HostSnapshot | null = null;
    await mount("/", {
      hostClient: (source) =>
        new Proxy(source, {
          get(target, name) {
            if (name === "getSnapshot")
              return () => {
                const current = target.getSnapshot();
                if (last?.source !== current || last.arranges !== arranges) {
                  last = { source: current, arranges };
                  shown = arranges ? current : { ...current, taskGroups: null };
                }
                return shown!;
              };
            if (name === "subscribe")
              return (listener: () => void) => {
                listeners.add(listener);
                const stop = target.subscribe(listener);
                return () => {
                  listeners.delete(listener);
                  stop();
                };
              };
            const value = Reflect.get(target, name);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
    });
    const [first, second] = openIds();
    const link = () => element<HTMLElement>(".side-task__main", row(first!));
    // Until then its links drag out as links, and ⌘↓ moves nothing.
    expect(link().getAttribute("draggable")).toBeNull();
    const before = drawn();
    await step(first!, "ArrowDown");
    expect(drawn()).toEqual(before);

    arranges = true;
    await act(async () => {
      for (const listener of listeners) listener();
    });
    expect(link().getAttribute("draggable")).toBe("false");
    await step(first!, "ArrowDown");
    await until("⌘↓ never moved the task once the Home could arrange", () =>
      expect(openIds().slice(0, 2)).toEqual([second, first]),
    );
  });
});
