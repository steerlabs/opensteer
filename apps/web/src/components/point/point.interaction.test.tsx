// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { hostMessageOutbox, taskList } from "@opensteer/client/host";
import { pointTasks } from "@opensteer/client/composer-shelf";
import type {
  DesktopPointBridge,
  DesktopPointEvent,
  DesktopPointState,
  OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import { viewerPictures } from "../browser/picture-source.test-support.js";
import { setPaintedStageBox } from "../../media/media-stream-canvas.js";
import { pointDraft } from "./submit.js";
import { freezeFrame } from "./viewer-point.js";
import {
  click,
  client,
  deferred,
  goTo,
  history,
  mount,
  pageTab,
  settle,
  tabSearch,
  typeInto,
  until,
  watchStarts,
  write,
} from "../workspace/workspace.interaction.test-support.js";

// Picks from a Mac app name their source only where this Mac is known: the
// app shell learns that from the desktop. A test stands in for it here.
const local = vi.hoisted(() => ({ machineId: null as string | null }));
vi.mock("../workspace/workspace-context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../workspace/workspace-context.js")>();
  const held = new WeakMap<object, object>();
  return {
    ...actual,
    useWorkspace: () => {
      const value = actual.useWorkspace();
      if (!local.machineId || value.localMachine) return value;
      let next = held.get(value);
      if (!next) {
        next = { ...value, localMachine: { machineId: local.machineId, useApp: null } };
        held.set(value, next);
      }
      return next as typeof value;
    },
  };
});

type Listener = Parameters<NonNullable<OpensteerDesktopBridge["onPoint"]>>[1];
let receive: Listener | undefined;
const show = vi.fn();
const fit = vi.fn();
const bridge = {
  setBadgeCount: async () => undefined,
  onPoint: (_home, listener) => {
    receive = listener;
    return () => {
      receive = undefined;
    };
  },
} satisfies Pick<OpensteerDesktopBridge, "onPoint" | "setBadgeCount">;
const shell = { desktopBridge: bridge as unknown as OpensteerDesktopBridge };

type Crop = NonNullable<DesktopPointEvent["crop"]>;
const picture: Crop = { label: "Notes", jpeg: "/9j/2Q==" };

async function deliver(crop: Crop | null, options: { inWorkspace?: boolean; panel?: string } = {}) {
  expect(receive).toBeDefined();
  await act(async () =>
    receive!(
      {
        generation: crypto.randomUUID(),
        crop,
        inWorkspace: options.inWorkspace ?? false,
        ...(options.panel ? { panel: options.panel } : {}),
      },
      show,
      fit,
    ),
  );
}

async function pick(inWorkspace = false, crop: Crop = picture) {
  await deliver(crop, { inWorkspace });
  const textarea = document.querySelector<HTMLTextAreaElement>(".point-composer textarea");
  expect(textarea).toBeTruthy();
  return textarea!;
}

async function submit(field: HTMLTextAreaElement) {
  const opened = deferred<void>();
  show.mockImplementationOnce(() => opened.resolve());
  await act(async () => {
    field.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }),
    );
    await opened.promise;
  });
  expect(document.querySelector(".point-composer")).toBeNull();
}

async function escape(target: Element = document.activeElement ?? document.body) {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }),
    );
  });
}

const card = () => document.querySelector<HTMLElement>(".point-composer .point-card");
const compose = () => card()!.querySelector<HTMLElement>(".point-compose")!;
const sheet = () => card()!.querySelector<HTMLElement>(".point-sheet-slot > .point-sheet");
const footer = () => card()!.querySelector<HTMLElement>(".point-footer")!;
const send = () => card()!.querySelector<HTMLButtonElement>(".composer__send")!;
const destination = () => card()!.querySelector<HTMLButtonElement>(".point-destination")!;

/** What the last message put in the outbox carries: its words, places and files. */
function sent(enqueue: { readonly mock: { readonly calls: readonly (readonly unknown[])[] } }) {
  const command = enqueue.mock.calls.at(-1)?.[0] as
    { readonly content: readonly { readonly type: string; readonly text?: string }[] } | undefined;
  const content = command?.content ?? [];
  return {
    text: content.find((part) => part.type === "text")?.text,
    places: content.filter((part) => part.type !== "text" && part.type !== "artifact"),
    files: content.filter((part) => part.type === "artifact").length,
  };
}

/** A Mac's Point and Ask settings port, as Settings changes it. */
function pointSettings() {
  let listener: ((state: DesktopPointState) => void) | null = null;
  const state = (enabled: boolean): DesktopPointState => ({
    available: true,
    enabled,
    shortcut: "Alt+Space",
    activeShortcut: enabled ? "Alt+Space" : "",
    conflict: false,
  });
  const port: DesktopPointBridge = {
    get: async () => state(true),
    setEnabled: async (enabled) => state(enabled),
    setShortcut: async () => state(true),
    onChanged: (next) => {
      listener = next;
      return () => {
        listener = null;
      };
    },
  };
  return { port, turn: (enabled: boolean) => act(async () => listener?.(state(enabled))) };
}

it("keeps picks local and independent until Ask and discards them on dismissal", async () => {
  await mount("/", { shell, strict: true });
  const create = watchStarts();
  const reserve = vi.spyOn(client, "createAttachment");
  await pick();
  await pick();
  expect(card()!.querySelectorAll(".shelf-piece--image")).toHaveLength(2);
  expect(card()!.querySelector("textarea")!.placeholder).toBe("Ask about these…");
  await click(card()!.querySelector("button[aria-label='Remove Notes']")!);
  expect(card()!.querySelectorAll(".shelf-piece--image")).toHaveLength(1);
  await click(card()!.querySelector(".point-close")!);
  expect(document.querySelector(".point-composer")).toBeNull();
  expect(create).not.toHaveBeenCalled();
  expect(reserve).not.toHaveBeenCalled();
});

it("offers a browser pick only for a live, unprotected picture", async () => {
  const pictures = viewerPictures();
  await mount((source) => "/" + tabSearch(pageTab(source)), {
    pictures: () => pictures.source,
  });
  const action = () => document.querySelector('button[aria-label="Point and ask"]');
  const frame = () => document.querySelector(".browser-stage canvas[data-point-frame]");
  expect(frame()).toBeNull();
  expect(action()).toBeNull();
  await act(async () => pictures.draw({ width: 960, height: 600, geometryRevision: 1 }));
  expect(frame()).not.toBeNull();
  expect(action()).not.toBeNull();
  await act(async () => pictures.state({ phase: "protected", stale: true }));
  expect(frame()).toBeNull();
  expect(action()).toBeNull();
});

it("starts one ordinary task on send and opens it", async () => {
  await mount("/", { shell });
  const create = watchStarts();
  const reserve = vi.spyOn(client, "createAttachment");
  const field = await pick();
  await write(field, "Check this");
  expect(document.querySelector(".point-composer [role=status]")).toBeNull();
  expect(send().disabled).toBe(false);
  expect(send().getAttribute("aria-label")).toBe("Ask");
  await submit(field);
  expect(history.at(-1)!.path).toMatch(/^\/tasks\//);
  expect(create).toHaveBeenCalledTimes(1);
  expect(reserve).toHaveBeenCalledWith(
    expect.objectContaining({ name: "Notes selection.jpg", sizeBytes: 4 }),
  );
  expect(show).toHaveBeenCalled();
});

it("keeps the Point draft and starts it on the computer picked in its footer", async () => {
  await mount("/", { shell });
  const create = watchStarts();
  const laptop = client
    .getSnapshot()
    .environments.find((env) => env.name === "Alex's MacBook Pro")!;
  const field = await pick();
  await write(field, "Check this on my laptop");
  const computer = () =>
    footer().querySelector<HTMLButtonElement>('button[aria-label^="Computer:"]')!;
  expect(computer().textContent).toContain("Mac mini");
  await click(computer());
  expect(card()!.textContent).not.toContain(client.getSnapshot().personalSettings!.agentHome.path);
  const row = [...card()!.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(
    (candidate) => candidate.textContent?.includes(laptop.name),
  );
  await click(row!);
  expect(computer().textContent).toContain(laptop.name);
  expect(card()!.querySelector("textarea")).toBe(field);
  expect(field.value).toBe("Check this on my laptop");
  expect(send().disabled).toBe(false);
  await submit(field);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ environmentId: laptop.id }));
});

it("in the workspace follows up in the open task instead of starting another", async () => {
  await mount("/", { shell });
  const task = pointTasks(taskList(client.getSnapshot()))[0]!;
  const path = "/tasks/" + encodeURIComponent(task.threadId);
  await act(async () => {
    await goTo!(path);
  });
  const create = watchStarts();
  const reserve = vi.spyOn(client, "createAttachment");
  const field = await pick(true);
  expect(destination().getAttribute("aria-label")).toBe(`Send to: ${task.title}`);
  expect(footer().querySelector(".exec-controls")).toBeNull();
  expect(["Reply", "Queue"]).toContain(send().getAttribute("aria-label"));
  await write(field, "And this one");
  await submit(field);
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(create).not.toHaveBeenCalled();
  expect(history.at(-1)?.path).toBe(path);
});

it("points from a chat to whoever it is with, who comes first in Send to", async () => {
  await mount("/", { shell });
  const threadId = "thr_00000000-0000-4000-8000-000000000004";
  await act(async () => {
    await client.dispatch({
      type: "thread.chat.set",
      threadId,
      chat: true,
      idempotencyKey: `chat:${threadId}`,
    });
    await client.renameThread(threadId, "Ada");
    await goTo!("/tasks/" + encodeURIComponent(threadId));
  });
  const enqueue = vi.spyOn(hostMessageOutbox(client)!, "enqueue");
  const field = await pick(true);
  expect(destination().getAttribute("aria-label")).toBe("Send to: Ada");
  expect(destination().querySelector(".contact-avatar")).not.toBeNull();
  await click(destination());
  const [first, second] = sheet()!.querySelectorAll<HTMLElement>(".picker__section");
  expect(first!.getAttribute("aria-label")).toBe("Chats");
  const [ada, ...others] = first!.querySelectorAll(".picker__row");
  expect(others).toEqual([]);
  expect(ada!.querySelector(".contact-avatar")).not.toBeNull();
  // Its name and what it asks, which is all a list says of what it does.
  const [row] = taskList(client.getSnapshot()).chats;
  expect(row!.tone).toBe("asking");
  expect(ada!.querySelector(".picker__label-stack")?.textContent).toBe(`Ada${row!.line}`);
  expect(second!.querySelector(".contact-avatar")).toBeNull();
  const search = sheet()!.querySelector<HTMLInputElement>('input[aria-label="Search tasks"]')!;
  await typeInto(search, "ada");
  expect(sheet()!.querySelector(".picker__empty")).toBeNull();
  await click(sheet()!.querySelector(".picker__section .picker__row")!);
  await write(field, "Keep an eye on this");
  await submit(field);
  expect(enqueue.mock.calls[0]![0]).toMatchObject({ threadId, type: "thread.sendMessage" });
});

it("outside the workspace defaults to a new task even with a task open and clears on lock", async () => {
  await mount("/", { shell });
  const task = pointTasks(taskList(client.getSnapshot()))[0]!;
  await act(async () => {
    await goTo!("/tasks/" + encodeURIComponent(task.threadId));
  });
  await pick(false);
  expect(destination().getAttribute("aria-label")).toBe("Send to: New task");
  await deliver(null);
  expect(document.querySelector(".point-composer")).toBeNull();
});

it("keeps Full access out of the footer: it lives in the AI sheet, drawn in the card", async () => {
  await mount("/", { shell });
  await pick();
  const controls = footer().querySelector(".exec-controls");
  expect(controls).not.toBeNull();
  expect(footer().textContent).not.toContain("Full access");
  expect(footer().querySelector('[aria-label^="Access"]')).toBeNull();
  await click(controls!.querySelector("button")!);
  const menu = sheet();
  expect(menu).not.toBeNull();
  expect(menu!.classList.contains("popover--execution")).toBe(true);
  // A sheet in the card, never a float over the page.
  expect(menu!.classList.contains("popover")).toBe(false);
  expect(document.querySelector(".popover")).toBeNull();
  expect(compose().hidden).toBe(true);
  expect(menu!.querySelector(".execution-menu__bottom")?.textContent).toContain("Full access");
  await escape();
  expect(sheet()).toBeNull();
  expect(compose().hidden).toBe(false);
  expect(document.querySelector(".point-composer")).not.toBeNull();
});

it("sends to a task chosen in the Send to sheet, or back to a new task", async () => {
  await mount("/", { shell });
  const task = pointTasks(taskList(client.getSnapshot()))[0]!;
  const field = await pick();
  expect(destination().getAttribute("aria-label")).toBe("Send to: New task");
  await click(destination());
  const menu = sheet()!;
  expect(menu.getAttribute("aria-label")).toBe("Send to");
  const search = menu.querySelector<HTMLInputElement>('input[aria-label="Search tasks"]')!;
  expect(document.activeElement).toBe(search);
  expect(menu.querySelector('[role="group"][aria-label]')).not.toBeNull();
  await typeInto(search, "no task is called this");
  expect(sheet()!.querySelector(".picker__empty")?.textContent).toContain("No tasks match");
  await typeInto(search, "");
  const row = [...sheet()!.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
    (candidate) => candidate.title === task.title,
  )!;
  await click(row);
  expect(sheet()).toBeNull();
  expect(destination().getAttribute("aria-label")).toBe(`Send to: ${task.title}`);
  expect(footer().querySelector(".exec-controls")).toBeNull();
  expect(["Reply", "Queue"]).toContain(send().getAttribute("aria-label"));
  expect(document.activeElement).toBe(field);
  await click(destination());
  await click(sheet()!.querySelector('[role="menuitemradio"]')!);
  expect(destination().getAttribute("aria-label")).toBe("Send to: New task");
  expect(footer().querySelector(".exec-controls")).not.toBeNull();
  expect(send().getAttribute("aria-label")).toBe("Ask");
});

it("shows folders in Send to, shares folds with the sidebar, and opens matches during search without saving", async () => {
  await mount("/", { shell });
  const [first, second] = pointTasks(taskList(client.getSnapshot()));
  await act(async () => {
    const sales = await client.createTaskGroup("Sales");
    await client.createTaskGroup("Empty");
    await client.moveTaskGroup(sales, { pinned: true, after: null });
    await client.placeTask(first!.threadId, { pinned: false, groupId: sales, after: null });
    await client.placeTask(second!.threadId, {
      pinned: false,
      groupId: sales,
      after: first!.threadId,
    });
  });

  // Fold Sales in the sidebar first.
  const sideSales = () =>
    [...document.querySelectorAll<HTMLElement>(".side-group")]
      .find((group) => group.querySelector(".side-group__name")?.textContent === "Sales")!
      .querySelector<HTMLButtonElement>(".side-group__main")!;
  await click(sideSales());
  expect(sideSales().getAttribute("aria-expanded")).toBe("false");

  await pick();
  await click(destination());
  const menu = sheet()!;
  const pinned = menu.querySelector<HTMLElement>('.picker__section[aria-label="Pinned"]')!;
  expect(pinned).not.toBeNull();
  expect(menu.querySelector('.picker__section[aria-label="Tasks"]')).not.toBeNull();
  expect(menu.querySelector('.picker__section[aria-label="Recent"]')).toBeNull();
  expect(menu.querySelector('.picker-group__head[title="Empty"]')).toBeNull();

  // Sales starts folded in Point, matching the sidebar.
  const salesButton = () =>
    pinned.querySelector<HTMLButtonElement>('.picker-group__head[title="Sales"]')!;
  expect(salesButton().getAttribute("aria-expanded")).toBe("false");
  expect(pinned.querySelectorAll('[role="menuitemradio"]')).toHaveLength(0);

  // Searching by folder name auto-opens Sales as a plain non-focusable heading without changing saved fold.
  const search = menu.querySelector<HTMLInputElement>('input[aria-label="Search tasks"]')!;
  await typeInto(search, "sales");
  const searchHead = sheet()!.querySelector<HTMLElement>('.picker-group__head[title="Sales"]')!;
  expect(searchHead.tagName).toBe("DIV");
  expect(searchHead.querySelector(".side-chevron")).toBeNull();
  expect(
    [...sheet()!.querySelectorAll<HTMLElement>('.picker-group__tasks [role="menuitemradio"]')].map(
      (row) => row.title,
    ),
  ).toEqual([first!.title, second!.title]);

  // Clearing search restores the saved fold; toggling it in Point syncs back to the sidebar.
  await typeInto(search, "");
  expect(salesButton().getAttribute("aria-expanded")).toBe("false");
  expect(sideSales().getAttribute("aria-expanded")).toBe("false");
  await click(salesButton());
  expect(salesButton().getAttribute("aria-expanded")).toBe("true");
  expect(sideSales().getAttribute("aria-expanded")).toBe("true");
});

it("sends selected text as a quote ahead of the question, even on a model that can't see images", async () => {
  await mount(
    (source) => {
      // Mock clients share catalogs. Only this workspace should reject images.
      for (const environment of source.getSnapshot().environments) {
        environment.harnessCatalogs = environment.harnessCatalogs.map((catalog) => ({
          ...catalog,
          models: catalog.models.map((model) => ({ ...model, acceptsImages: false })),
        }));
      }
      return "/";
    },
    { shell },
  );
  const enqueue = vi.spyOn(hostMessageOutbox(client)!, "enqueue");
  const reserve = vi.spyOn(client, "createAttachment");
  // A picture waits for a model that can see it...
  await pick();
  expect(card()!.querySelector(".composer-notice")?.textContent).toBe(
    "This model can’t see images. Choose another model or task.",
  );
  const field = await pick(false, { label: "Notes", selectedText: "First line\nSecond line" });
  await click(card()!.querySelector("button[aria-label='Remove Notes']")!);
  // ...and the words of a page or an app do not.
  expect(card()!.querySelector(".composer-notice")).toBeNull();
  expect(field.placeholder).toBe("Ask about this text…");
  const quote = card()!.querySelector<HTMLElement>(".point-quote")!;
  expect(quote.querySelector(".shelf-piece__title")?.textContent).toBe("“First line”");
  expect(quote.querySelector(".shelf-piece__subtitle")?.textContent).toBe("Notes · 22 chars");
  await click(quote.querySelector(".point-quote__open")!);
  expect(sheet()?.querySelector("blockquote")?.textContent).toBe("First line\nSecond line");
  expect(compose().hidden).toBe(true);
  await escape();
  expect(sheet()).toBeNull();
  await write(field, "What is this?");
  expect(document.querySelector(".point-composer [role=status]")).toBeNull();
  expect(send().disabled).toBe(false);
  await submit(field);
  expect(reserve).not.toHaveBeenCalled();
  expect(sent(enqueue)).toEqual({
    text: "> First line\n> Second line\n> — Notes\n\nWhat is this?",
    places: [],
    files: 0,
  });
});

it("sends where a quote came from with it, without asking", async () => {
  local.machineId = client.getSnapshot().machines[0]?.id ?? null;
  try {
    expect(local.machineId).not.toBeNull();
    await mount("/", { shell });
    const task = pointTasks(taskList(client.getSnapshot()))[0]!;
    const enqueue = vi.spyOn(hostMessageOutbox(client)!, "enqueue");
    const field = await pick(false, {
      label: "Notes",
      selectedText: "Ship it",
      bundleId: "com.apple.Notes",
    });
    expect(card()!.querySelectorAll(".shelf-piece")).toHaveLength(1);
    await click(destination());
    await click(
      [...sheet()!.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
        (row) => row.title === task.title,
      )!,
    );
    await write(field, "Agreed?");
    await submit(field);
    expect(sent(enqueue)).toEqual({
      text: "> Ship it\n> — Notes\n\nAgreed?",
      places: [expect.objectContaining({ type: "computer-app", name: "Notes" })],
      files: 0,
    });
  } finally {
    local.machineId = null;
  }
});

it("uses the Mac's Point switch in General and follows changes from the File menu", async () => {
  const settings = pointSettings();
  const change = vi.spyOn(settings.port, "setEnabled");
  await mount("/settings/general", {
    shell: {
      desktopBridge: { ...bridge, point: settings.port } as unknown as OpensteerDesktopBridge,
    },
  });
  const toggle = await until("Point settings never appeared", () => {
    const input = document.querySelector<HTMLInputElement>('#settings-point [role="switch"]');
    if (!input) throw new Error("Missing Point switch");
    return input;
  });
  expect(toggle.checked).toBe(true);
  await act(async () => toggle.click());
  expect(change).toHaveBeenCalledWith(false);
  expect(toggle.checked).toBe(false);
  expect(document.getElementById("settings-point-shortcut")).toBeNull();
  await deliver(picture);
  expect(card()).toBeNull();
  await settings.turn(true);
  expect(toggle.checked).toBe(true);
  expect(document.getElementById("settings-point-shortcut")).not.toBeNull();
  expect(change).toHaveBeenCalledOnce();
});

it("hides Point and dismisses an open composer when it is turned off in Settings", async () => {
  const settings = pointSettings();
  const pictures = viewerPictures();
  await mount((source) => "/" + tabSearch(pageTab(source)), {
    pictures: () => pictures.source,
    shell: {
      desktopBridge: { ...bridge, point: settings.port } as unknown as OpensteerDesktopBridge,
    },
  });
  await act(async () => pictures.draw({ width: 960, height: 600, geometryRevision: 1 }));
  const action = () => document.querySelector('button[aria-label="Point and ask"]');
  expect(action()).not.toBeNull();
  await pick();
  await settings.turn(false);
  expect(document.querySelector(".point-composer")).toBeNull();
  expect(action()).toBeNull();
  // Nothing opens while it is off.
  await deliver(picture);
  expect(document.querySelector(".point-composer")).toBeNull();
  await settings.turn(true);
  expect(action()).not.toBeNull();
});

it("keeps the viewer picker available outside macOS when desktop Point is unavailable", async () => {
  const unavailable = {
    get: vi.fn(async () => ({
      available: false,
      enabled: false,
      shortcut: "Alt+Space" as const,
      activeShortcut: "" as const,
      conflict: false,
    })),
    setEnabled: vi.fn(),
    setShortcut: vi.fn(),
    onChanged: vi.fn(() => () => {}),
  };
  const pictures = viewerPictures();
  await mount((source) => "/" + tabSearch(pageTab(source)), {
    pictures: () => pictures.source,
    shell: {
      desktopBridge: { ...bridge, point: unavailable } as unknown as OpensteerDesktopBridge,
    },
  });
  await act(async () => pictures.draw({ width: 960, height: 600, geometryRevision: 1 }));
  expect(document.querySelector('button[aria-label="Point and ask"]')).not.toBeNull();
});

it("keeps a new selection that arrives while Send is in flight", async () => {
  await mount("/", { shell });
  const task = pointTasks(taskList(client.getSnapshot()))[0]!;
  let releaseSend!: () => void;
  const sendBlocked = new Promise<void>((resolve) => {
    releaseSend = resolve;
  });
  vi.spyOn(hostMessageOutbox(client)!, "enqueue").mockImplementationOnce(async () => {
    await sendBlocked;
    return {} as never;
  });
  const field = await pick(false, { selectedText: "First quote", label: "Notes" });
  await click(destination());
  await click(
    [...sheet()!.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
      (row) => row.title === task.title,
    )!,
  );
  await write(field, "Check first");
  await click(send());
  await deliver({ selectedText: "Arrived mid-send", label: "Safari" }, { inWorkspace: false });
  await act(async () => {
    releaseSend();
    await Promise.resolve();
  });
  // The sent quote is cleared, while the mid-send selection remains open for the next question.
  const chips = await until("the mid-send selection should remain alone", () => {
    const found = [...document.querySelectorAll("[data-shelf-pick]")].map((node) =>
      node.textContent?.trim(),
    );
    return found.length === 1 ? found : null;
  });
  expect(chips![0]).toContain("Arrived mid-send");
});

function blankPanel() {
  const events = new EventTarget();
  const panel = {
    document: document.implementation.createHTMLDocument(""),
    closed: false,
    close() {
      this.closed = true;
    },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  };
  vi.spyOn(window, "open").mockReturnValue(panel as unknown as Window);
  return panel;
}

it("sends a picture and quote from the floating panel through the open task's outbox", async () => {
  await mount("/", { shell });
  const task = pointTasks(taskList(client.getSnapshot()))[0]!;
  await act(async () => goTo!("/tasks/" + encodeURIComponent(task.threadId)));
  const enqueue = vi.spyOn(hostMessageOutbox(client)!, "enqueue");
  const panel = blankPanel();
  show.mockClear();
  await deliver(picture, { panel: crypto.randomUUID(), inWorkspace: true });
  await deliver({ label: "Notes", selectedText: "Second selection" });
  expect(window.open).toHaveBeenCalledOnce();
  expect(show).not.toHaveBeenCalled();
  const field = panel.document.querySelector("textarea")!;
  await write(field, "Check both");
  expect(panel.document.querySelector<HTMLButtonElement>(".composer__send")!.disabled).toBe(false);
  await submit(field);
  expect(enqueue).toHaveBeenCalledOnce();
  expect(enqueue.mock.calls[0]![0]).toMatchObject({ threadId: task.threadId });
  expect(sent(enqueue)).toMatchObject({
    files: 1,
    text: expect.stringContaining("Second selection"),
  });
  expect(show).toHaveBeenCalledOnce();
  expect(panel.closed).toBe(true);
});

it("fits the floating panel before showing it and dismisses it when Point is disabled", async () => {
  const settings = pointSettings();
  await mount("/", {
    shell: {
      desktopBridge: { ...bridge, point: settings.port } as unknown as OpensteerDesktopBridge,
    },
  });
  const panel = blankPanel();
  const doc = panel.document;
  const resized: (() => void)[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly #callback: () => void;
      constructor(callback: () => void) {
        this.#callback = callback;
      }
      observe(target: Element) {
        if (target.classList.contains("point-card")) resized.push(() => this.#callback());
      }
      unobserve() {}
      disconnect() {}
    },
  );
  let height = 212.4;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const tall = this.classList.contains("point-card") ? height : 0;
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 440,
      bottom: tall,
      width: 440,
      height: tall,
    } as DOMRect;
  });
  fit.mockClear();
  await deliver(picture, { panel: crypto.randomUUID() });
  const panelCard = await until("the panel never drew its card", () => {
    const found = doc.querySelector<HTMLElement>(".point-card");
    if (!found) throw new Error("No card");
    return found;
  });
  expect(doc.body.className).toBe("point-window");
  expect(panelCard.getAttribute("role")).toBe("dialog");
  expect(panelCard.querySelector("textarea")).not.toBeNull();
  expect(doc.querySelector("dialog")).toBeNull();
  expect(document.querySelector(".point-composer")).toBeNull();
  await until("the panel was never fitted", () => expect(fit).toHaveBeenCalledWith(213));
  expect(fit).toHaveBeenCalledTimes(1);
  height = 301.2;
  for (const notify of resized) notify();
  await until("the panel never followed its card", () => expect(fit).toHaveBeenLastCalledWith(302));
  // An unchanged size asks the window for nothing.
  for (const notify of resized) notify();
  await settle();
  expect(fit).toHaveBeenCalledTimes(2);
  await settings.turn(false);
  expect(panel.closed).toBe(true);
});

it("reuses the upload after a failed send, renews the key on edits and cleans up on dismissal", async () => {
  await mount("/", { shell });
  const task = pointTasks(taskList(client.getSnapshot()))[0]!;
  const draft = pointDraft(client, client.connection.getSnapshot().scope!);
  const reserve = vi.spyOn(client, "createAttachment");
  const discard = vi.spyOn(client, "discardAttachment");
  const enqueue = vi
    .spyOn(hostMessageOutbox(client)!, "enqueue")
    .mockRejectedValue(new Error("offline"));
  const picks = [
    {
      id: crypto.randomUUID(),
      label: "Mail",
      image: new Blob(["example"], { type: "image/jpeg" }),
    },
  ];
  const send = (body: string) => draft.send(picks, body, { threadId: task.threadId });
  await expect(send("Which one?")).rejects.toThrow("offline");
  await expect(send("Which one?")).rejects.toThrow("offline");
  await expect(send("Who sent it?")).rejects.toThrow("offline");
  const keys = enqueue.mock.calls.map(([command]) => command.idempotencyKey);
  expect(keys[0]).toBe(keys[1]);
  expect(keys[2]).not.toBe(keys[0]);
  expect(reserve).toHaveBeenCalledOnce();
  draft.dispose();
  expect(discard).toHaveBeenCalledOnce();
});

it("refuses a pick for an unavailable destination before reserving any files", async () => {
  await mount("/", { shell });
  const draft = pointDraft(client, client.connection.getSnapshot().scope!);
  const reserve = vi.spyOn(client, "createAttachment");
  const image = new Blob(["sensitive"], { type: "image/jpeg" });
  await expect(
    draft.send([{ id: "one", image, label: "Mail" }], "Check", { threadId: "gone" }),
  ).rejects.toThrow("available personal task");
  expect(reserve).not.toHaveBeenCalled();
  draft.dispose();
});

it("crops out worker-drawn letterbox bars from the worker's painted stage box without racing async CSS layout", () => {
  const stage = document.createElement("div");
  stage.className = "browser-canvas browser-frame";
  // Even if main-thread CSS variables already jumped to a wider 1200px stage before worker repaint,
  // freezeFrame must use the exact painted backing box reported by the worker.
  stage.style.setProperty("--browser-frame-left", "200px");
  stage.style.setProperty("--browser-frame-top", "0px");
  stage.style.setProperty("--browser-frame-width", "800px");
  stage.style.setProperty("--browser-frame-height", "600px");
  vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1200, 600));

  const live = document.createElement("canvas");
  live.setAttribute("data-point-frame", "");
  live.width = 2000;
  live.height = 1200;
  vi.spyOn(live, "getClientRects").mockReturnValue([
    new DOMRect(0, 0, 1000, 600),
  ] as unknown as DOMRectList);
  stage.append(live);
  setPaintedStageBox(live, {
    x: 200,
    y: 0,
    width: 1600,
    height: 1200,
    backingWidth: 2000,
    backingHeight: 1200,
  });

  const drawImage = vi.fn();
  const spy = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  try {
    const frozen = freezeFrame(stage);
    expect(frozen).not.toBeNull();
    expect(frozen!.width).toBe(1600);
    expect(frozen!.height).toBe(1200);
    expect(drawImage).toHaveBeenCalledWith(live, 200, 0, 1600, 1200, 0, 0, 1600, 1200);

    // Reject a snapshot whose backing dimensions do not match the live canvas backing (async resize race).
    setPaintedStageBox(live, {
      x: 200,
      y: 0,
      width: 1600,
      height: 1200,
      backingWidth: 2400,
      backingHeight: 1200,
    });
    drawImage.mockClear();
    const mismatched = freezeFrame(stage);
    expect(mismatched!.width).toBe(2000);
    expect(mismatched!.height).toBe(1200);
    expect(drawImage).toHaveBeenCalledWith(live, 0, 0, 2000, 1200, 0, 0, 2000, 1200);

    // Non-stage / mock canvases without a worker stageBox are never cropped via CSS class.
    setPaintedStageBox(live, null);
    drawImage.mockClear();
    const full = freezeFrame(stage);
    expect(full!.width).toBe(2000);
    expect(full!.height).toBe(1200);
    expect(drawImage).toHaveBeenCalledWith(live, 0, 0, 2000, 1200, 0, 0, 2000, 1200);
  } finally {
    setPaintedStageBox(live, null);
    spy.mockRestore();
  }
});
