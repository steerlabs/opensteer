// @vitest-environment happy-dom
import { countRenders } from "../render-count.test-support.js";
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { taskList, type HostClient, type HostSnapshot } from "@opensteer/client/host";
import type { MockHostClient } from "@opensteer/client/mock";
import {
  client,
  click,
  element,
  goTo,
  mount,
  pressEnter,
  settle,
  typeInto,
  until,
  write,
} from "./workspace.interaction.test-support.js";

/*
 * A person's groups in the sidebar, over the mock Home. What can go wrong:
 * - a collapsed group opens again on a reload, or one person's folding reaches another;
 * - a name already taken makes a second group, or moves the heading's own name aside;
 * - a task started from a group's "+" lands elsewhere, or the next one follows it there;
 * - a Home without groups offers them;
 * - a task moved before the groups arrive leaves the one it is in;
 * - a reply streaming into one task redraws every heading.
 */

const collapsedKeys = () =>
  Object.keys(localStorage).filter((key) => key.startsWith("opensteer.task-groups-collapsed:"));
const heading = (name: string) =>
  [...document.querySelectorAll<HTMLElement>(".side-group")].find(
    (group) => group.querySelector(".side-group__name")?.textContent === name,
  ) ?? null;
const toggle = (name: string) => element<HTMLElement>(".side-group__main", heading(name)!);
const row = (threadId: string) =>
  document.querySelector(`.side-task[data-thread-id="${threadId}"]`);
const inMenu = (text: string) =>
  [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find(
    (item) => item.textContent?.trim() === text,
  )!;

/** Sales, holding the list's first two open tasks, and an empty Hiring. */
async function grouped(host: MockHostClient) {
  const tasks = taskList(host.getSnapshot())
    .open.filter((task) => !task.done)
    .slice(0, 2)
    .map((task) => task.threadId);
  const sales = await host.createTaskGroup("Sales");
  const hiring = await host.createTaskGroup("Hiring");
  for (const threadId of [...tasks].reverse())
    await host.placeTask(threadId, { pinned: false, groupId: sales, after: null });
  return { hiring, sales, tasks };
}

const typeName = (name: string) =>
  typeInto(element<HTMLInputElement>('input[aria-label="Group name"]'), name);

it("opens a task's move menu on a touch hold without a browser contextmenu event", async () => {
  await mount("/");
  const task = element<HTMLAnchorElement>(".side-task__main");
  const touch = (type: string, y = 0) =>
    task.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerType: "touch", isPrimary: true, clientY: y }),
    );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => {
      touch("pointerdown");
      touch("pointermove", 25);
      await vi.advanceTimersByTimeAsync(600);
      touch("pointerup", 25);
    });
    expect(inMenu("Move to group")).toBeUndefined();
    await act(async () => {
      touch("pointerdown");
      await vi.advanceTimersByTimeAsync(600);
      touch("pointerup");
    });
    expect(inMenu("Move to group")).toBeDefined();
    const release = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 });
    await act(async () => {
      task.dispatchEvent(release);
    });
    expect(release.defaultPrevented).toBe(true);
    expect(inMenu("Move to group")).toBeDefined();
  } finally {
    vi.useRealTimers();
  }
});

describe("a group's fold", () => {
  it("is kept on this device, apart from the Home, and forgotten with the group", async () => {
    await mount("/");
    let groups!: Awaited<ReturnType<typeof grouped>>;
    await act(async () => void (groups = await grouped(client)));
    await settle();
    expect(toggle("Sales").getAttribute("aria-expanded")).toBe("true");
    await click(toggle("Sales"));
    expect(row(groups.tasks[0]!)).toBeNull();
    expect(collapsedKeys()).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(collapsedKeys()[0]!)!)).toEqual([groups.sales]);

    // Reloaded, it is as they left it.
    document.body.replaceChildren();
    await mount("/", { sameHost: true });
    expect(toggle("Sales").getAttribute("aria-expanded")).toBe("false");
    expect(row(groups.tasks[0]!)).toBeNull();

    await act(async () => client.deleteTaskGroup(groups.sales));
    await settle();
    expect(row(groups.tasks[0]!)).not.toBeNull();
    await click(toggle("Hiring"));
    expect(JSON.parse(localStorage.getItem(collapsedKeys()[0]!)!)).toEqual([groups.hiring]);
  });

  it("marks the folded header as current and restores the open task on expansion", async () => {
    let groups!: Awaited<ReturnType<typeof grouped>>;
    await mount("/");
    await act(async () => void (groups = await grouped(client)));
    await act(async () => goTo!(`/tasks/${groups.tasks[1]!}`));
    await settle();
    await click(toggle("Sales"));
    expect(row(groups.tasks[0]!)).toBeNull();
    expect(row(groups.tasks[1]!)).toBeNull();
    expect(toggle("Sales").getAttribute("aria-current")).toBe("true");
    expect(toggle("Sales").getAttribute("aria-label")).toBe(
      "Sales, 2 tasks, 2 need you, contains current task",
    );
    expect(heading("Sales")!.querySelector(".side-group__count")?.textContent).toBe("2");
    expect(heading("Sales")!.querySelector('[data-state="needs-you"]')).not.toBeNull();
    await click(toggle("Sales"));
    expect(toggle("Sales").hasAttribute("aria-current")).toBe(false);
    expect(row(groups.tasks[1]!)).not.toBeNull();
  });
});

it("names a group once: a name another group has says so and waits", async () => {
  await mount("/");
  let groups!: Awaited<ReturnType<typeof grouped>>;
  await act(async () => void (groups = await grouped(client)));
  await settle();
  const rename = vi.spyOn(client, "renameTaskGroup");
  await click(element('[aria-label="Hiring actions"]', heading("Hiring")!));
  await click(inMenu("Rename…"));
  const submit = () => element<HTMLButtonElement>(".group-name button");
  await typeName(" sales ");
  expect(document.body.textContent).toContain("You already have a group named Sales.");
  expect(submit().disabled).toBe(true);
  // Its own name, in another case, is free to it.
  await typeName("HIRING");
  expect(submit().disabled).toBe(false);
  await click(submit());
  expect(rename).toHaveBeenCalledExactlyOnceWith(groups.hiring, "HIRING");
  expect(heading("HIRING")).not.toBeNull();
});

it("starts a task in the group its + was pressed in, and the next one in none", async () => {
  await mount("/");
  let groups!: Awaited<ReturnType<typeof grouped>>;
  await act(async () => void (groups = await grouped(client)));
  await settle();
  const create = vi.spyOn(client, "createThread");
  const add = element<HTMLButtonElement>('[aria-label="New task in Hiring"]');
  expect(add.previousElementSibling?.getAttribute("aria-label")).toBe("Hiring actions");
  await click(add);
  expect(element(".task-folder-pill").textContent).toContain("Hiring");
  const field = element<HTMLElement>("[data-composer-input]");
  await write(field, "Draft the job post");
  await pressEnter(field);
  await until("the task started", () => expect(create).toHaveBeenCalledOnce());
  expect(create.mock.calls[0]![0]).toMatchObject({ groupId: groups.hiring });
  await until("it stands in Hiring", () => {
    expect(toggle("Hiring").getAttribute("aria-label")).toMatch(/^Hiring, 1 task/);
    expect(heading("Hiring")!.nextElementSibling?.classList.contains("side-task--grouped")).toBe(
      true,
    );
  });
  await act(async () => goTo!("/"));
  await settle();
  expect(document.querySelector(".task-folder-pill")).toBeNull();
});

/** The mock Home, saying this of the person's groups. */
const saying =
  (groups: Pick<HostSnapshot, "taskGroups" | "taskGroupsAvailable">) =>
  (source: MockHostClient): HostClient => {
    const shown = new WeakMap<HostSnapshot, HostSnapshot>();
    return new Proxy<HostClient>(source, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key, target);
        if (key === "getSnapshot")
          return () => {
            const held = target.getSnapshot();
            const snapshot = shown.get(held) ?? { ...held, ...groups };
            shown.set(held, snapshot);
            return snapshot;
          };
        return typeof value === "function" ? (value.bind(target) as unknown) : value;
      },
    });
  };

it("offers no groups on a Home without them", async () => {
  await mount("/", { hostClient: saying({ taskGroups: null, taskGroupsAvailable: false }) });
  await click(element('[aria-label^="Task view"], .side-head .side-head__action'));
  expect(inMenu("Scheduled")).toBeDefined();
  expect(document.body.textContent).not.toContain("New group…");
  const task = element(".side-task");
  await act(async () => {
    task.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  });
  expect(inMenu("Pin") ?? inMenu("Unpin")).toBeDefined();
  expect(document.body.textContent).not.toContain("Move to group");
});

it.each([
  { groups: null, moves: 0, when: "not before the Home says which groups there are" },
  { groups: [], moves: 1, when: "once it has, with none" },
])("puts tasks in order: $when", async ({ groups, moves }) => {
  await mount("/", { hostClient: saying({ taskGroups: groups, taskGroupsAvailable: true }) });
  const place = vi.spyOn(client, "placeTask");
  const open = taskList(client.getSnapshot()).open.filter((task) => !task.done);
  await act(async () => {
    element(
      ".side-task__main, .side-task a, .side-task button",
      row(open[1]!.threadId)!,
    ).dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowUp",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(place).toHaveBeenCalledTimes(moves);
});

it("a reply streaming into a task redraws no other group's heading", async () => {
  await mount("/");
  let groups!: Awaited<ReturnType<typeof grouped>>;
  await act(async () => void (groups = await grouped(client)));
  act(() => void client.scriptPlaces());
  await settle(100);
  const counts = await countRenders(async () => {
    await act(async () => {
      await client.dispatch({
        content: [{ type: "text", text: "Tidy the notes" }],
        delivery: "queue",
        idempotencyKey: "task-groups-redraws-1",
        threadId: groups.tasks[0]!,
        type: "thread.sendMessage",
      });
    });
  });
  expect(counts.get("TaskRowItem")?.get(groups.tasks[0]!) ?? 0).toBeGreaterThan(0);
  expect(counts.get("TaskGroupHeader")?.get(groups.hiring) ?? 0).toBe(0);
});
