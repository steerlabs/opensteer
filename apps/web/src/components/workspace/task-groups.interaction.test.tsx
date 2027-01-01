// @vitest-environment happy-dom
import { countRenders } from "../render-count.test-support.js";
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  taskGroupDeletion,
  taskList,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import type { MockHostClient } from "@opensteer/client/mock";
import {
  click,
  client,
  element,
  goTo,
  historyState,
  mount,
  pageTab,
  pressEnter,
  settle,
  tabSearch,
  typeInto,
  until,
  watchStarts,
  write,
} from "./workspace.interaction.test-support.js";

/*
 * A person's groups in the sidebar, over the mock Home. What can go wrong:
 * - a collapsed group opens again on a reload, or one person's folding reaches another;
 * - a name already taken makes a second group, or moves the heading's own name aside;
 * - a task started from a group's "+" lands elsewhere, or the next one follows it there;
 * - a pinned group pins the tasks in it, or loses them, its fold or its "+" on the way;
 * - a Home without groups offers them, or one that pins no group offers to;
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

/** The line under the composer, as a person reads it. */
const line = () =>
  [...element('[aria-label="Where this task starts"]').children]
    .map((part) =>
      [...part.querySelectorAll(":scope > span, .task-place__words")]
        .map((word) => word.textContent)
        .join(" "),
    )
    .join(" ");
/** The line's way into its group's menu, whichever of its words it has. */
const groupName = () =>
  element<HTMLElement>(
    '.task-place__line :is([aria-label="Add to group"], [aria-label^="Group: "])',
  );
const draftRow = () => document.querySelector('[data-motion-key="tasks:draft"]');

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
  const task = element<HTMLAnchorElement>("[data-thread-id] .side-task__main");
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
    expect(inMenu("Add to group")).toBeUndefined();
    await act(async () => {
      touch("pointerdown");
      await vi.advanceTimersByTimeAsync(600);
      touch("pointerup");
    });
    expect(inMenu("Add to group")).toBeDefined();
    const release = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 });
    await act(async () => {
      task.dispatchEvent(release);
    });
    expect(release.defaultPrevented).toBe(true);
    expect(inMenu("Add to group")).toBeDefined();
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
      "Sales, 2 tasks, 2 asking, contains current task",
    );
    expect(heading("Sales")!.querySelector(".side-group__count")?.textContent).toBe("2");
    expect(heading("Sales")!.querySelector('[data-state="asking"]')).not.toBeNull();
    await click(toggle("Sales"));
    expect(toggle("Sales").hasAttribute("aria-current")).toBe(false);
    expect(row(groups.tasks[1]!)).not.toBeNull();
  });

  it("follows cross-tab storage events and still folds in memory when storage writes fail", async () => {
    await mount("/");
    let groups!: Awaited<ReturnType<typeof grouped>>;
    await act(async () => void (groups = await grouped(client)));
    await settle();
    await click(toggle("Sales"));
    const key = collapsedKeys()[0]!;
    expect(toggle("Sales").getAttribute("aria-expanded")).toBe("false");

    // Another tab changes the key and fires a storage event.
    await act(async () => {
      localStorage.setItem(key, JSON.stringify([groups.hiring]));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    });
    expect(toggle("Sales").getAttribute("aria-expanded")).toBe("true");
    expect(toggle("Hiring").getAttribute("aria-expanded")).toBe("false");

    // Blocked storage still folds for the current session instead of becoming a dead button.
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    });
    try {
      await click(toggle("Sales"));
      expect(toggle("Sales").getAttribute("aria-expanded")).toBe("false");
      // A storage event for another scope must not wipe this scope's unsaved fold.
      await act(async () => {
        window.dispatchEvent(
          new StorageEvent("storage", { key: "opensteer.task-groups-collapsed:other:user" }),
        );
      });
      expect(toggle("Sales").getAttribute("aria-expanded")).toBe("false");
    } finally {
      spy.mockRestore();
      // Restore cleanly into storage so the in-memory fallback clears for later tests.
      await click(toggle("Sales"));
    }
    expect(toggle("Sales").getAttribute("aria-expanded")).toBe("true");
  });
});

it("wears a task's row: a mark, its name, then its count and state, stepping back as its tasks do", async () => {
  await mount("/");
  const quiet = taskList(client.getSnapshot())
    .open.filter((task) => task.quiet && !task.done)
    .slice(0, 2)
    .map((task) => task.threadId);
  expect(quiet).toHaveLength(2);
  let groups!: Awaited<ReturnType<typeof grouped>>;
  await act(async () => void (groups = await grouped(client)));
  await settle();
  await click(toggle("Sales"));
  // A task in it asks the person something: the count, then its dot where a task's stands.
  expect([...toggle("Sales").children].map((part) => part.className)).toEqual([
    "task-mark task-mark--20",
    "side-group__label",
    "side-group__count",
    "task-state task-state--asking",
  ]);
  expect(heading("Sales")!.classList.contains("is-quiet")).toBe(false);
  // With only settled and seen tasks, it steps back with them; and forward for the open one.
  await act(async () => {
    for (const threadId of quiet)
      await client.placeTask(threadId, { pinned: false, groupId: groups.hiring, after: null });
  });
  await until("Hiring never stepped back", () =>
    expect(heading("Hiring")!.classList.contains("is-quiet")).toBe(true),
  );
  await act(async () => goTo!(`/tasks/${quiet[0]!}`));
  await until("Hiring never stepped forward", () =>
    expect(heading("Hiring")!.classList.contains("is-quiet")).toBe(false),
  );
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
  const create = watchStarts();
  const add = element<HTMLButtonElement>('[aria-label="New task in Hiring"]');
  expect(add.previousElementSibling?.getAttribute("aria-label")).toBe("Hiring actions");
  await click(add);
  expect(line()).toMatch(/in Hiring$/u);
  // The draft stands where the task will land, in place of "No open tasks".
  expect(heading("Hiring")!.nextElementSibling).toBe(draftRow());
  expect(heading("Hiring")!.parentElement!.textContent).not.toContain("No open tasks");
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
  // Home again once the task has taken over from it.
  await until("the task opened", () =>
    expect(document.querySelector('[data-thread-id] [aria-current="page"]')).not.toBeNull(),
  );
  await act(async () => goTo!("/"));
  await settle();
  expect(line()).toMatch(/ Add to group$/u);
  expect(element(".side-tasks-head").nextElementSibling).toBe(draftRow());
});

describe("where a new task goes", () => {
  const choose = async (name: string) => {
    await click(groupName());
    await click(inMenu(name));
  };
  const placed = async () => {
    await mount("/?folder=notes");
    let groups!: Awaited<ReturnType<typeof grouped>>;
    await act(async () => void (groups = await grouped(client)));
    await settle();
    return groups;
  };

  it("changes to any group or out of it from its own line, and nothing else of the draft does", async () => {
    const groups = await placed();
    const create = watchStarts();
    const field = element<HTMLElement>("[data-composer-input]");
    await write(field, "Call Northwind");
    expect(line()).toMatch(/^Run on .+ notes Add to group$/u);
    const button = groupName();
    const before = line().replace(/ Add to group$/u, "");

    await choose("Sales");
    // The name stands where the offer did, in the same button, and the rest of the line stays.
    expect(line()).toBe(`${before} in Sales`);
    expect(groupName()).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(heading("Sales")!.nextElementSibling).toBe(draftRow());
    expect(draftRow()!.nextElementSibling).toBe(row(groups.tasks[0]!));
    // The same field, with its words and its caret.
    expect(element("[data-composer-input]")).toBe(field);
    expect(field.textContent).toContain("Call Northwind");

    await choose("Remove from group");
    expect(line()).toBe(`${before} Add to group`);
    expect(groupName()).toBe(button);
    expect(element(".side-tasks-head").nextElementSibling).toBe(draftRow());

    await choose("Hiring");
    await pressEnter(field);
    await until("the task started", () => expect(create).toHaveBeenCalledOnce());
    expect(create.mock.calls[0]![0]).toMatchObject({ folder: "notes", groupId: groups.hiring });
    await until("the task stands in its place", () => expect(draftRow()).toBeNull());
  });

  it("names a new group and goes there", async () => {
    await placed();
    await choose("New group…");
    await typeName("Finance");
    await click(element(".group-name button"));
    await until("the line names it", () => expect(line()).toMatch(/ in Finance$/u));
    expect(heading("Finance")!.nextElementSibling).toBe(draftRow());
    // Chosen again, the menu opens on the groups, not on the name it last asked for.
    await click(element('[aria-label="Group: Finance"]'));
    expect(inMenu("Finance").getAttribute("aria-checked")).toBe("true");
  });

  it("leaves a person who has gone elsewhere where they are once their group is made", async () => {
    const groups = await placed();
    let made!: (id: string) => void;
    vi.spyOn(client, "createTaskGroup").mockReturnValue(
      new Promise<string>((resolve) => (made = resolve)),
    );
    await choose("New group…");
    await typeName("Finance");
    await click(element(".group-name button"));
    await act(async () => goTo!(`/tasks/${groups.tasks[0]!}`));
    await settle();
    await act(async () => made(groups.hiring));
    await settle();
    expect(row(groups.tasks[0]!)!.querySelector('[aria-current="page"]')).not.toBeNull();
    expect(draftRow()).toBeNull();
  });

  it("keeps every choice made while its group is made", async () => {
    const groups = await placed();
    const made: ((id: string) => void)[] = [];
    vi.spyOn(client, "createTaskGroup").mockImplementation(
      () => new Promise<string>((resolve) => made.push(resolve)),
    );
    // Back in Agent home meanwhile: the task goes into the group, and stays in Agent home.
    await choose("New group…");
    await typeName("Finance");
    await click(element(".group-name button"));
    await click(element('[aria-label="Folder: notes"]'));
    await click(inMenu("Agent home"));
    await act(async () => made[0]!(groups.hiring));
    await settle();
    expect(line()).toMatch(/^Run on .+ in Hiring$/u);
    expect(line()).not.toContain("notes");

    // In another group and back meanwhile: that last choice stands.
    await choose("New group…");
    await typeName("Legal");
    await click(element(".group-name button"));
    await choose("Sales");
    await choose("Hiring");
    await act(async () => made[1]!(groups.sales));
    await settle();
    expect(line()).toMatch(/ in Hiring$/u);

    // Another group asked for meanwhile: the later one stands, whichever is made first.
    await choose("New group…");
    await typeName("Legal");
    await click(element(".group-name button"));
    await choose("New group…");
    await typeName("Ops");
    await click(element(".group-name button"));
    await act(async () => made[2]!(groups.sales));
    await settle();
    expect(line()).toMatch(/ in Hiring$/u);
    await act(async () => made[3]!(groups.sales));
    await settle();
    expect(line()).toMatch(/ in Sales$/u);

    // The group it is in chosen again meanwhile: it stays there.
    await choose("New group…");
    await typeName("Ops");
    await click(element(".group-name button"));
    await choose("Sales");
    await act(async () => made[4]!(groups.hiring));
    await settle();
    expect(line()).toMatch(/ in Sales$/u);
  });

  it("brings back the conversation it stands for, hidden beside a page", async () => {
    await placed();
    await act(async () => goTo!(`/${tabSearch(pageTab())}&folder=notes`));
    await settle();
    await click(element('[aria-label="Hide the conversation"]'));
    expect(document.querySelector('[aria-label="Hide the conversation"]')).toBeNull();
    await click(element("button", draftRow()!));
    expect(element('[aria-label="Hide the conversation"]')).not.toBeNull();
    await until("the task being written has the keyboard", () =>
      expect(document.activeElement).toBe(element("[data-composer-input]")),
    );
  });

  it("leaves what the page beside it saved, whatever group or folder it goes in", async () => {
    const state = { startId: "new-tab", startFrom: "panel=browser" };
    await mount({ pathname: "/", search: "?folder=notes", state });
    await act(async () => void (await grouped(client)));
    await settle();
    await choose("Sales");
    expect(line()).toMatch(/ in Sales$/u);
    expect(historyState).toEqual(state);
    await click(element('[aria-label="Folder: notes"]'));
    await click(inMenu("Agent home"));
    expect(line()).not.toContain("notes");
    expect(historyState).toEqual(state);
  });

  it("is in none once its group is deleted", async () => {
    const groups = await placed();
    await choose("Sales");
    await act(async () => client.deleteTaskGroup(groups.sales));
    await settle();
    expect(line()).toMatch(/ Add to group$/u);
    expect(element(".side-tasks-head").nextElementSibling).toBe(draftRow());
  });

  it("offers the way out only of a group it is in, and never being in none as a choice", async () => {
    await placed();
    const rows = () =>
      [...document.querySelectorAll<HTMLElement>('.popover [role^="menuitem"]')].map((item) => [
        item.textContent?.trim(),
        item.getAttribute("aria-checked"),
      ]);
    await click(groupName());
    expect(rows()).toEqual([
      ["Hiring", "false"],
      ["Sales", "false"],
      ["New group…", null],
    ]);
    await click(inMenu("Sales"));
    await click(groupName());
    expect(rows()).toEqual([
      ["Hiring", "false"],
      ["Sales", "true"],
      ["New group…", null],
      ["Remove from group", null],
    ]);
  });

  it("marks a folded group's heading, and leaves it folded", async () => {
    await placed();
    await click(toggle("Sales"));
    await choose("Sales");
    expect(draftRow()).toBeNull();
    expect(toggle("Sales").getAttribute("aria-expanded")).toBe("false");
    expect(toggle("Sales").getAttribute("aria-current")).toBe("true");
  });
});

/** The mock Home, saying this of the person's groups. */
const saying =
  (groups: Pick<HostSnapshot, "taskGroups">) =>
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

describe("a pinned group", () => {
  /** The list as drawn: each task by ID, each group as `# name`, and the two headings. */
  const drawn = () =>
    [...element(".side-section--tasks .side-list").children].flatMap((entry) =>
      entry.matches(".side-pinned")
        ? ["Pinned"]
        : entry.matches(".side-tasks-head")
          ? ["Tasks"]
          : entry.matches(".side-group")
            ? [`# ${entry.querySelector(".side-group__name")!.textContent}`]
            : entry instanceof HTMLElement && entry.dataset.threadId
              ? [entry.dataset.threadId]
              : [],
    );
  const chooseFor = async (name: string, choice: string) => {
    await click(element(`[aria-label="${name} actions"]`, heading(name)!));
    await click(inMenu(choice));
  };
  const step = (target: HTMLElement, key: "ArrowUp" | "ArrowDown") =>
    act(async () =>
      target.dispatchEvent(
        new KeyboardEvent("keydown", { key, metaKey: true, bubbles: true, cancelable: true }),
      ),
    );
  const announced = () => element(".side-section--tabs p[aria-live]").textContent;

  it.each([
    { finishes: false, cancel: false },
    { finishes: true, cancel: false },
    { finishes: true, cancel: true },
  ])(
    "drags a task onto a folded group (a command above finishes: $finishes, cancel: $cancel)",
    async ({ finishes, cancel }) => {
      await mount("/", {
        hostClient: (source) => {
          vi.spyOn(source, "getSnapshot");
          return source;
        },
      });
      const tasks = taskList(client.getSnapshot()).open.filter(
        (task) => !task.done && !task.workLine,
      );
      const busy = tasks.find((task) => task.tone === "working")!.threadId;
      const moving = tasks.find((task) => task.threadId !== busy)!.threadId;
      const sales = await act(async () => client.createTaskGroup("Sales"));
      await chooseFor("Sales", "Pin");
      await click(toggle("Sales"));
      await act(async () => client.placeTask(busy, { pinned: true, after: null }));
      expect(drawn().slice(0, 4)).toEqual(["Pinned", busy, "# Sales", "Tasks"]);

      // The upper task has an extra line only while its command is running.
      const snapshot = client.getSnapshot();
      // Ask the mock to notify its subscribers of the snapshot change.
      const publish = () =>
        act(async () => client.setEnvironmentConnected(snapshot.environments[0]!.id, true));
      if (finishes) {
        const entry = [...snapshot.activeTasks, ...snapshot.tasks!.entries].find(
          ({ thread }) => thread.id === busy,
        )!;
        const { thread } = entry;
        const work = { ...thread.work, commands: 1 };
        vi.mocked(client.getSnapshot).mockReturnValue({
          ...snapshot,
          activeTasks: [
            ...snapshot.activeTasks.filter((item) => item.thread.id !== busy),
            { ...entry, thread: { ...thread, work } },
          ],
        });
        await publish();
        expect(row(busy)!.textContent).toContain("1 command running");
      }

      // happy-dom has no layout. Model the sidebar's single- and double-line rows.
      const list = element<HTMLElement>(".side-section--tasks .side-list");
      list.getBoundingClientRect = () => new DOMRect(0, 0, 240, 600);
      list.closest("nav")!.getBoundingClientRect = list.getBoundingClientRect;
      list.style.rowGap = "1px";
      const rows = [...list.querySelectorAll<HTMLElement>(":scope > [data-motion-key]")];
      for (const [index, item] of rows.entries()) {
        Object.defineProperties(item, {
          offsetHeight: { get: () => (item.querySelector(".side-task__work") ? 49 : 34) },
          offsetTop: {
            get: () => rows.slice(0, index).reduce((top, prev) => top + prev.offsetHeight + 1, 0),
          },
        });
        item.getBoundingClientRect = () => new DOMRect(0, item.offsetTop, 240, item.offsetHeight);
      }
      const pointer = (type: string, clientY: number, target: EventTarget = window) =>
        act(async () =>
          target.dispatchEvent(
            new PointerEvent(type, {
              bubbles: true,
              pointerId: 1,
              pointerType: "mouse",
              clientX: 60,
              clientY,
            }),
          ),
        );
      const task = row(moving)!;
      const start = task.getBoundingClientRect().top + task.getBoundingClientRect().height / 2;
      await pointer("pointerdown", start, element(".side-task__main", task));
      await pointer("pointermove", start - 8);
      expect(task.getAttribute("data-sort")).toBe("lifted");
      if (finishes) {
        vi.mocked(client.getSnapshot).mockReset();
        await publish();
        expect(taskList(client.getSnapshot()).open[0]?.workLine).toBeNull();
      }
      const place = vi.spyOn(client, "placeTask");
      const group = heading("Sales")!;
      const middle = group.offsetTop + group.offsetHeight / 2;
      await pointer("pointermove", middle);
      await pointer(cancel ? "pointercancel" : "pointerup", middle);
      expect(row(busy)!.textContent).not.toContain("1 command running");
      if (cancel) {
        expect(place).not.toHaveBeenCalled();
        expect(row(moving)).toBe(task);
        return;
      }
      expect.soft(drawn().slice(0, 4)).toEqual(["Pinned", busy, "# Sales", "Tasks"]);
      expect(place).toHaveBeenCalledExactlyOnceWith(moving, {
        pinned: false,
        groupId: sales,
        after: null,
      });
      expect(row(moving)).toBeNull();
      await click(toggle("Sales"));
      expect(drawn().slice(0, 5)).toEqual(["Pinned", busy, "# Sales", moving, "Tasks"]);
    },
  );

  it("goes up whole from its menu, keeps its tasks, fold and +, and comes back atop the rest", async () => {
    await mount("/");
    let groups!: Awaited<ReturnType<typeof grouped>>;
    await act(async () => void (groups = await grouped(client)));
    await settle();
    const [first, second] = groups.tasks as [string, string];
    expect(drawn().slice(0, 5)).toEqual(["Tasks", "# Hiring", "# Sales", first, second]);

    await chooseFor("Sales", "Pin");
    await until("Sales went to Pinned", () =>
      expect(drawn().slice(0, 6)).toEqual([
        "Pinned",
        "# Sales",
        first,
        second,
        "Tasks",
        "# Hiring",
      ]),
    );
    // The group is what was pinned: its tasks are in it, each with its own Pin.
    expect(taskList(client.getSnapshot()).open.filter(({ pinned }) => pinned).length).toBe(0);
    expect(row(first)!.classList.contains("side-task--grouped")).toBe(true);

    await click(toggle("Sales"));
    expect(drawn().slice(0, 4)).toEqual(["Pinned", "# Sales", "Tasks", "# Hiring"]);
    await click(toggle("Sales"));
    await click(element('[aria-label="New task in Sales"]'));
    expect(line()).toMatch(/ in Sales$/u);
    expect(heading("Sales")!.nextElementSibling).toBe(draftRow());

    // Its tasks would leave for the rest, and the dialog says so.
    await chooseFor("Sales", "Delete group…");
    expect(document.body.textContent).toContain(taskGroupDeletion({ pinned: true }));
    await click(
      [...document.querySelectorAll<HTMLElement>('[role="dialog"] button, dialog button')].find(
        (button) => button.textContent?.trim() === "Cancel",
      )!,
    );

    await chooseFor("Sales", "Unpin");
    await until("Pinned went with its last group", () => expect(drawn()).not.toContain("Pinned"));
    expect(drawn().slice(0, 5)).toEqual(["Tasks", "# Sales", first, second, "# Hiring"]);
  });

  it("steps across the Tasks heading with ⌘↑ and ⌘↓, as a task does", async () => {
    await mount("/");
    let groups!: Awaited<ReturnType<typeof grouped>>;
    await act(async () => void (groups = await grouped(client)));
    await settle();
    // With nothing pinned there is no Pinned to step into: the menu pins.
    await step(toggle("Hiring"), "ArrowUp");
    expect(drawn().slice(0, 2)).toEqual(["Tasks", "# Hiring"]);

    const [first] = groups.tasks as [string, string];
    await act(async () => client.placeTask(first, { pinned: true, after: null }));
    await until("the task went to Pinned", () =>
      expect(drawn().slice(0, 4)).toEqual(["Pinned", first, "Tasks", "# Hiring"]),
    );
    await step(toggle("Hiring"), "ArrowUp");
    expect(drawn().slice(0, 4)).toEqual(["Pinned", first, "# Hiring", "Tasks"]);
    expect(announced()).toBe("In Pinned, 2 of 2");
    expect(taskList(client.getSnapshot()).groups[0]).toMatchObject({
      id: groups.hiring,
      pinned: true,
    });
    await step(toggle("Hiring"), "ArrowUp");
    expect(drawn().slice(0, 4)).toEqual(["Pinned", "# Hiring", first, "Tasks"]);
    await step(toggle("Hiring"), "ArrowDown");
    await step(toggle("Hiring"), "ArrowDown");
    expect(drawn().slice(0, 4)).toEqual(["Pinned", first, "Tasks", "# Hiring"]);
    expect(announced()).toMatch(/^In Tasks, 1 of \d+$/u);
  });
});

it.each([
  { groups: null, moves: 0, when: "not before the Home says which groups there are" },
  { groups: [], moves: 1, when: "once it has, with none" },
])("puts tasks in order: $when", async ({ groups, moves }) => {
  await mount("/", { hostClient: saying({ taskGroups: groups }) });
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
