// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { placeList, taskAttention, taskList } from "@opensteer/client/host";
import { BrowserProfileIdSchema } from "@opensteer/core";
import {
  client,
  click,
  element,
  history,
  isMockPage,
  mount,
  pageTab,
  settle,
  tabSearch,
  typeInto,
  until,
} from "./workspace.interaction.test-support.js";

/*
 * Ways the window's chrome can fail a person: New tab drifts away from Tabs'
 * head; the tabs vanish when the sidebar is put away, or show twice when it is
 * open; a task asking something is announced in two places at once; switching task loses the
 * tab beside it.
 */

const putAway = () => localStorage.setItem("opensteer.sidebar-collapsed", "true");
const pages = () => placeList(client.getSnapshot()).filter(isMockPage);
const stripTab = (key: string) => element<HTMLElement>(`.tab-strip__tab[data-place-key="${key}"]`);
const shown = () => new URLSearchParams(history.at(-1)!.search).get("tab");
/** A task of the person's that needs nobody, to open beside a tab. */
const quietTask = () =>
  taskList(client.getSnapshot()).open.find((row) => row.tone !== "asking" && !row.done)!;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("New tab in the sidebar", () => {
  it("heads Tabs, under its heading and above the rows", async () => {
    await mount("/");
    const section = element(".side-section--tabs");
    const order = [...section.children].map((child) => child.className);
    expect(order.indexOf("side-new")).toBeGreaterThan(
      order.findIndex((name) => name.includes("side-head")),
    );
    expect(order.indexOf("side-new")).toBeLessThan(
      order.findIndex((name) => name.includes("side-list")),
    );
  });
});

describe("the tab strip", () => {
  it("stands across the top only while the sidebar is put away", async () => {
    const [page] = pages();
    await mount(`/${tabSearch(page!)}`);
    expect(document.querySelector(".tab-strip")).toBeNull();
    // Beside the open sidebar, the bar keeps the way to put the conversation away.
    expect(document.querySelector(".place .chat-toggle")).not.toBeNull();
    await click(element('[aria-label="Collapse sidebar"]'));
    await until("The strip never came", () => expect(element(".tab-strip")).toBeTruthy());
    // The restore and the conversation's toggle move into the strip, out of the place's bar.
    expect(element(".tab-strip .sidebar__restore")).toBeTruthy();
    expect(element(".tab-strip .chat-toggle")).toBeTruthy();
    expect(document.querySelector(".place .sidebar__restore")).toBeNull();
    expect(document.querySelector(".place .chat-toggle")).toBeNull();
    expect(stripTab(page!.key).classList.contains("is-active")).toBe(true);
    await click(element(".tab-strip .sidebar__restore"));
    await until("The strip never left", () =>
      expect(document.querySelector(".tab-strip")).toBeNull(),
    );
  });

  it("opens, closes and adds tabs, and lights New tab as its own tab", async () => {
    putAway();
    const [first, second] = pages();
    await mount(`/${tabSearch(first!)}`);
    await click(element(".tab-strip__main", stripTab(second!.key)));
    expect(shown()).toBe(second!.key);
    expect(stripTab(second!.key).classList.contains("is-active")).toBe(true);

    await click(element(".tab-strip__close", stripTab(first!.key)));
    await until("The closed tab stayed", () =>
      expect(document.querySelector(`.tab-strip__tab[data-place-key="${first!.key}"]`)).toBeNull(),
    );

    await click(element(".tab-strip__new"));
    await until("New tab never opened", () =>
      expect(element(".tab-strip__tab.is-active").textContent).toContain("New tab"),
    );
    await click(element('.tab-strip [aria-label="Close New tab"]'));
    await until("New tab never closed", () =>
      expect(document.querySelector('.tab-strip [aria-label="Close New tab"]')).toBeNull(),
    );
  });

  it("leads with the pins as their sites alone, which nothing but their menu closes", async () => {
    putAway();
    const [, second, third] = pages();
    await mount(`/${tabSearch(second!)}`);
    const pinned = pages().find(({ tab }) => tab.profile !== null && tab.tabId !== second!.key)!;
    await act(async () => {
      await client.organizeTabs({ group: null, pinned: true, tabIds: [pinned.key] });
    });
    const pins = () => [
      ...document.querySelectorAll<HTMLElement>(".tab-strip__pins .tab-strip__tab"),
    ];
    expect(pins().map((node) => node.dataset["placeKey"])).toEqual([pinned.key]);
    expect(
      document.querySelector(`.tab-strip__tabs .tab-strip__tab[data-place-key="${pinned.key}"]`),
    ).toBeNull();
    expect(pins()[0]!.querySelector(".tab-strip__close")).toBeNull();
    const close = vi.spyOn(client, "closeTabs");
    const middle = (node: HTMLElement) =>
      act(async () => {
        node.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 }));
      });
    await middle(element(".tab-strip__main", pins()[0]!));
    expect(close).not.toHaveBeenCalled();
    await click(element(".tab-strip__main", pins()[0]!));
    expect(shown()).toBe(pinned.key);
    const other = [second!, third!].find(({ key }) => key !== pinned.key)!;
    await middle(element(".tab-strip__main", stripTab(other.key)));
    expect(close).toHaveBeenCalledExactlyOnceWith([other.key]);
  });

  it("offers All tabs only while the tabs overflow", async () => {
    putAway();
    const [first, second] = pages();
    await mount(`/${tabSearch(first!)}`);
    expect(document.querySelector(".tab-strip__all")).toBeNull();
    const width = (name: "scrollWidth" | "clientWidth", value: number) =>
      vi.spyOn(HTMLElement.prototype, name, "get").mockImplementation(function (this: HTMLElement) {
        return this.classList.contains("tab-strip__tabs") ? value : 0;
      });
    width("scrollWidth", 2400);
    width("clientWidth", 600);
    // A change of tab measures the strip again.
    await click(element(".tab-strip__new"));
    await until("All tabs never showed", () => expect(element(".tab-strip__all")).toBeTruthy());
    await click(element(".tab-strip__all"));
    const rows = [...document.querySelectorAll<HTMLElement>(".popover--all-tabs .picker__row")];
    expect(rows.length).toBe(client.getSnapshot().tabs.strip.ordered.length);
    await click(rows.find((row) => row.title === second!.title)!);
    expect(shown()).toBe(second!.key);
    expect(document.querySelector(".popover--all-tabs")).toBeNull();
  });

  it("scrolls an unfolding active tab into view when its unfold animation ends", async () => {
    putAway();
    const [first, second] = pages();
    await mount(`/${tabSearch(first!)}`);
    const scrollIntoView = vi.fn();
    const activeTab = stripTab(first!.key);
    const inactiveTab = stripTab(second!.key);
    activeTab.scrollIntoView = scrollIntoView;
    inactiveTab.scrollIntoView = scrollIntoView;

    // Inactive tab animationend must not hijack scroll.
    inactiveTab.dispatchEvent(new Event("animationend", { bubbles: true }));
    expect(scrollIntoView).not.toHaveBeenCalled();

    // Active tab animationend scrolls the fully unfolded tab into view.
    activeTab.dispatchEvent(new Event("animationend", { bubbles: true }));
    expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({
      block: "nearest",
      inline: "nearest",
    });
  });
});

describe("a task that asks", () => {
  it("is marked in the list alone, never again on the bars and buttons around it", async () => {
    const [page] = pages();
    const [asking] = taskAttention(client.getSnapshot());
    expect(asking).toBeDefined();
    await mount(`/tasks/${quietTask().threadId}${tabSearch(page!)}`);
    const row = element(`.side-task[data-thread-id="${asking!.threadId}"]`);
    expect(row.querySelectorAll(".task-state--asking")).toHaveLength(1);
    expect(element(".chat-toggle__main").getAttribute("aria-label")).toBe("Hide the conversation");
    expect(document.querySelector(".conv-header .task-state--asking")).toBeNull();
  });
});

describe("the way to another task", () => {
  const button = '[aria-label="Switch task"]';

  it("is the sidebar while it stands, with no second list beside it", async () => {
    const [page] = pages();
    await mount(`/tasks/${quietTask().threadId}${tabSearch(page!)}`);
    expect(document.querySelector(button)).toBeNull();
    // Nor in the menu under the name, or beside the toggle once the conversation is away.
    await click(element(".conv-header__menu"));
    expect(document.querySelector(".task-switcher")).toBeNull();
    await click(element(".chat-toggle__main"));
    expect(document.querySelector(button)).toBeNull();
  });

  it("stands in the conversation's own bar once the sidebar is away, and leaves the tab in the middle", async () => {
    putAway();
    const [page] = pages();
    await mount(`/tasks/${quietTask().threadId}${tabSearch(page!)}`);
    await click(element(`.conv-header ${button}`));
    const rows = [...document.querySelectorAll<HTMLElement>(".task-switcher__row")];
    expect(rows.find((row) => row.getAttribute("aria-current") === "true")).toBeTruthy();
    const other = rows.find((row) => row.getAttribute("aria-current") !== "true")!;
    const target = taskList(client.getSnapshot()).open.find((row) => row.title === other.title)!;
    await click(other);
    await until("The conversation never changed", () =>
      expect(history.at(-1)!.path).toBe(`/tasks/${target.threadId}`),
    );
    expect(shown()).toBe(page!.key);
    expect(document.querySelector(".task-switcher")).toBeNull();
  });

  it("keeps the address being typed in New tab when switching tasks", async () => {
    putAway();
    await mount((source) => `/${tabSearch(pageTab(source))}`);
    await click(element(".tab-strip__new"));
    const address = "https://reports.example/quarterly/";
    const field = () => element<HTMLInputElement>(".start-page__input");
    await typeInto(field(), address);
    const background = await act(async () =>
      client.openTab({
        kind: "page",
        url: "https://background.example/",
        profileId: BrowserProfileIdSchema.parse(client.getSnapshot().browserProfiles[0]!.id),
      }),
    );
    expect(stripTab(background.tabId).classList.contains("is-active")).toBe(false);
    expect(field().value).toBe(address);

    await click(element(`.conv-header ${button}`));
    await click(element(".task-switcher__row"));
    expect(history.at(-1)!.path).toMatch(/^\/tasks\//u);
    expect(element(".tab-strip__tab.is-active").textContent).toContain("New tab");
    expect(field().value).toBe(address);

    await click(element(`.conv-header ${button}`));
    await click(element(".task-switcher__new"));
    expect(history.at(-1)!.path).toBe("/");
    expect(field().value).toBe(address);
    await click(element(".tab-strip__main", stripTab(background.tabId)));
    expect(shown()).toBe(background.tabId);
  });

  it("brings the conversation that was put away back on the task chosen", async () => {
    putAway();
    const [page] = pages();
    const task = quietTask();
    await mount(`/tasks/${task.threadId}${tabSearch(page!)}`);
    await click(element(".chat-toggle__main"));
    await click(element(`.chat-toggle ${button}`));
    const other = [...document.querySelectorAll<HTMLElement>(".task-switcher__row")].find(
      (row) => row.getAttribute("aria-current") !== "true",
    )!;
    await click(other);
    await until("The conversation never came back", () =>
      expect(element(".chat-toggle__main").getAttribute("aria-expanded")).toBe("true"),
    );
    expect(history.at(-1)!.path).not.toBe(`/tasks/${task.threadId}`);
    expect(shown()).toBe(page!.key);
  });

  it("stands on a new task's page too, whose name opens nothing", async () => {
    putAway();
    await mount("/");
    expect(document.querySelector(".conv-header--area .conv-header__menu")).toBeNull();
    await click(element(`.conv-header--area ${button}`));
    expect(document.querySelector(".task-switcher")).toBeTruthy();
  });

  it("shows folders in Pinned and Tasks, skips empty ones, and shares fold state with the sidebar", async () => {
    const [page] = pages();
    await mount(`/${tabSearch(page!)}`);
    const open = taskList(client.getSnapshot()).open.filter((row) => !row.done);
    const [first, second, third] = open;
    let sales!: string;
    let hiring!: string;
    let empty!: string;
    await act(async () => {
      sales = await client.createTaskGroup("Sales");
      hiring = await client.createTaskGroup("Hiring");
      empty = await client.createTaskGroup("Empty");
      await client.moveTaskGroup(sales, { pinned: true, after: null });
      await client.placeTask(first!.threadId, { pinned: false, groupId: sales, after: null });
      await client.placeTask(second!.threadId, {
        pinned: false,
        groupId: sales,
        after: first!.threadId,
      });
      await client.placeTask(third!.threadId, { pinned: false, groupId: hiring, after: null });
    });
    await settle();

    // Put the sidebar away and open Switch task from the conversation bar.
    await click(element('[aria-label="Collapse sidebar"]'));
    await until("The strip never came", () => expect(element(".tab-strip")).toBeTruthy());
    await click(element(`.conv-header ${button}`));

    const pinned = element('.task-switcher__section[aria-label="Pinned"]');
    const tasks = element('.task-switcher__section[aria-label="Tasks"]');
    const groupButton = (section: Element, name: string) =>
      [...section.querySelectorAll<HTMLButtonElement>(".picker-group__head")].find(
        (head) => head.title === name,
      ) ?? null;

    const salesHead = groupButton(pinned, "Sales")!;
    expect(salesHead).not.toBeNull();
    expect(salesHead.getAttribute("aria-expanded")).toBe("true");
    expect(groupButton(tasks, "Hiring")).not.toBeNull();
    // Empty groups are omitted from the picker.
    expect(groupButton(pinned, "Empty")).toBeNull();
    expect(groupButton(tasks, "Empty")).toBeNull();
    expect(
      [...pinned.querySelectorAll<HTMLElement>(".task-switcher__row")].map((row) => row.title),
    ).toEqual([first!.title, second!.title]);

    // Fold Sales in the switcher: popover stays open, child rows hide, count shows.
    await click(salesHead);
    expect(document.querySelector(".task-switcher")).not.toBeNull();
    expect(groupButton(pinned, "Sales")!.getAttribute("aria-expanded")).toBe("false");
    expect(pinned.querySelectorAll(".task-switcher__row")).toHaveLength(0);
    expect(groupButton(pinned, "Sales")!.querySelector(".side-group__count")?.textContent).toBe(
      "2",
    );

    // Bring the sidebar back: Sales is already folded there, and folding Hiring keeps Sales folded.
    await click(element(".tab-strip .sidebar__restore"));
    await until("The strip never left", () =>
      expect(document.querySelector(".tab-strip")).toBeNull(),
    );
    const sideToggle = (name: string) =>
      [...document.querySelectorAll<HTMLElement>(".side-group")]
        .find((group) => group.querySelector(".side-group__name")?.textContent === name)!
        .querySelector<HTMLButtonElement>(".side-group__main")!;
    expect(sideToggle("Sales").getAttribute("aria-expanded")).toBe("false");
    expect(sideToggle("Hiring").getAttribute("aria-expanded")).toBe("true");
    await click(sideToggle("Hiring"));
    expect(sideToggle("Sales").getAttribute("aria-expanded")).toBe("false");
    expect(sideToggle("Hiring").getAttribute("aria-expanded")).toBe("false");

    // Reopen the switcher: both sidebar folds appear, and an empty-only Pinned hides its heading.
    await act(async () => {
      await client.moveTaskGroup(sales, { pinned: false, after: null });
      await client.moveTaskGroup(empty, { pinned: true, after: null });
    });
    await settle();
    await click(element('[aria-label="Collapse sidebar"]'));
    await until("The strip never came", () => expect(element(".tab-strip")).toBeTruthy());
    // Putting the sidebar back cleared the switcher's open state rather than reopening it.
    expect(document.querySelector(".task-switcher")).toBeNull();
    await click(element(`.conv-header ${button}`));
    expect(document.querySelector('.task-switcher__section[aria-label="Pinned"]')).toBeNull();
    const reopenedTasks = element('.task-switcher__section[aria-label="Tasks"]');
    expect(groupButton(reopenedTasks, "Sales")!.getAttribute("aria-expanded")).toBe("false");
    expect(groupButton(reopenedTasks, "Hiring")!.getAttribute("aria-expanded")).toBe("false");
  });

  it("marks a folded folder as current when it holds the open task", async () => {
    putAway();
    const task = quietTask();
    await mount(`/tasks/${task.threadId}`);
    let sales!: string;
    await act(async () => {
      sales = await client.createTaskGroup("Sales");
      await client.moveTaskGroup(sales, { pinned: true, after: null });
      await client.placeTask(task.threadId, { pinned: false, groupId: sales, after: null });
    });
    await settle();
    await click(element(`.conv-header ${button}`));
    const head = () =>
      element<HTMLButtonElement>('.task-switcher .picker-group__head[title="Sales"]');
    expect(head().hasAttribute("aria-current")).toBe(false);
    await click(head());
    expect(head().getAttribute("aria-expanded")).toBe("false");
    expect(head().getAttribute("aria-current")).toBe("true");
    expect(head().getAttribute("aria-label")).toContain("contains current task");
    await click(head());
    expect(head().hasAttribute("aria-current")).toBe(false);
    expect(
      element(`.task-switcher .task-switcher__row[title="${CSS.escape(task.title)}"]`).getAttribute(
        "aria-current",
      ),
    ).toBe("true");
  });
});
