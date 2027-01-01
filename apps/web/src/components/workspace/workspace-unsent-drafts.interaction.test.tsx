import { composerDrafts } from "../composer-drafts.js";
// @vitest-environment happy-dom
import { act } from "react";

import { describe, expect, it, vi } from "vitest";
import { HostClientRequestError, hostMessageOutbox } from "@opensteer/client/host";

import {
  click,
  client,
  deferred,
  element,
  firstTaskId,
  forgetMessageRecords,
  goTo,
  history,
  mount,
  pageTab,
  pressEnter,
  tabSearch,
  root,
  setRoot,
  until,
  watchStarts,
  write,
} from "./workspace.interaction.test-support.js";
import { composerText, typeInto } from "../composer-editor.test-support.js";

const field = () => element<HTMLElement>("[data-composer-input]");
const place = () => history.at(-1)!;
/** The composer of the page the address names is drawn. */
const shown = (what: string, path: (path: string) => boolean) =>
  until(`${what} never opened`, () => {
    expect(path(place().path)).toBe(true);
    return field();
  });
const openTask = async (threadId: string) => {
  await click(element(`.side-task[data-thread-id="${threadId}"] .side-task__main`));
  await shown("The task", (path) => path === `/tasks/${threadId}`);
  // On screen, not only addressed: its row is the open one.
  await until("The task's row was never marked open", () =>
    element(`.side-task[data-thread-id="${threadId}"] .side-task__main[aria-current="page"]`),
  );
};
const newTask = async () => {
  await click(element('[aria-label="New task"]'));
  await shown("New task", (path) => path === "/");
};
const back = async () => {
  const before = history.length;
  await act(async () => {
    await goTo?.(-1);
  });
  await until("Back never moved", () => expect(history.length).toBeGreaterThan(before));
  await shown("The page before", () => true);
};
const savedDrafts = () => Object.keys(localStorage).filter((key) => key.includes("composer-draft"));
/** The drafts store has saved these words: what a reload reads. */
const saved = (text: string) =>
  until(`"${text}" was never saved`, () =>
    expect(savedDrafts().map((key) => composerDrafts.read(key)?.text)).toContain(text),
  );
const mounted = async (
  path: Parameters<typeof mount>[0],
  options?: Parameters<typeof mount>[1],
) => {
  await mount(path, options);
  await until("The composer never appeared", field);
};
/** Two tasks the sidebar lists, the first holding an unsent reply. */
async function replyLeftIn(text: string) {
  await mounted("/");
  const [first, second] = await until("The sidebar never listed two tasks", () => {
    const rows = [...document.querySelectorAll<HTMLElement>(".side-task[data-thread-id]")].map(
      (row) => row.dataset.threadId!,
    );
    expect(rows.length).toBeGreaterThanOrEqual(2);
    return rows.slice(0, 2);
  });
  await openTask(first!);
  await write(field(), text);
  await saved(text);
  return { first: first!, second: second! };
}
async function discardFromRow(threadId: string) {
  await act(async () => {
    element(`.side-task[data-thread-id="${threadId}"] .side-task__main`).dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ContextMenu" }),
    );
  });
  const discard = [...document.querySelectorAll<HTMLButtonElement>(".picker__row")].find(
    (row) => row.textContent === "Discard draft",
  );
  if (!discard) throw new Error("The row offers no Discard draft.");
  await click(discard);
  await until("The discard never offered to take it back", () => element(".pop-up__action"));
}

async function remount(path: string, sameHost = false) {
  await act(async () => root?.unmount());
  setRoot(null);
  document.body.replaceChildren();
  await mounted(path, { sameHost });
}

async function attach(name: string) {
  const input = element<HTMLInputElement>('input[type="file"]');
  const file = new File(["contents"], name, { type: "text/plain" });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function refusedReply() {
  const { first, second } = await replyLeftIn("Meet at noon");
  const dispatch = client.dispatch.bind(client);
  const send = vi.spyOn(client, "dispatch").mockImplementation(async (...args) => {
    if (args[0].type === "thread.sendMessage")
      throw new HostClientRequestError({ code: "conflict", message: "Not accepted", status: 409 });
    return dispatch(...args);
  });
  await pressEnter(field());
  const edit = await until("The refused reply never offered Edit", () =>
    element<HTMLButtonElement>(".delivery--rejected .delivery__action"),
  );
  expect(edit.textContent).toBe("Edit");
  await act(async () => edit.focus());
  expect(document.activeElement).toBe(edit);
  return { edit, first, second, send };
}

it("returns the keyboard to the restored reply so the next correction and Enter reach it", async () => {
  const { edit, first, send } = await refusedReply();
  await click(edit);
  await until("Edit never put the reply back", () => {
    expect(edit.isConnected).toBe(false);
    expect(composerText(field())).toBe("Meet at noon");
  });
  expect(document.activeElement).toBe(field());
  // Browser typing starts at the DOM caret, even when the editor already tracks the end.
  expect(window.getSelection()?.focusOffset).toBe("Meet at noon".length);
  typeInto(document.activeElement!, " tomorrow");
  await pressEnter(document.activeElement!);
  await until("The correction never reached the task", () =>
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({
      type: "thread.sendMessage",
      threadId: first,
      content: [{ type: "text", text: "Meet at noon tomorrow" }],
    }),
  );
});

it.each(["another control", "another task", "a page beside the task"])(
  "leaves focus alone when Edit finishes after moving to %s",
  async (destination) => {
    const { edit, first, second } = await refusedReply();
    const outbox = hostMessageOutbox(client)!;
    const restore = outbox.restoreDraft;
    const gate = deferred<void>();
    const pending = vi.spyOn(outbox, "restoreDraft").mockImplementationOnce(async (key) => {
      await gate.promise;
      return restore(key);
    });
    await click(edit);
    expect(pending).toHaveBeenCalledOnce();
    if (destination === "another control") {
      const other = element<HTMLElement>('[aria-label="New task"]');
      await act(async () => other.focus());
      expect(document.activeElement).toBe(other);
    } else {
      if (destination === "another task") await openTask(second);
      else await act(async () => goTo!(`/tasks/${first}${tabSearch(pageTab())}`));
      // A page without a focused control must not inherit the earlier Edit either.
      await act(async () => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      });
      expect(document.activeElement?.tagName).toBe("BODY");
    }
    const chosen = document.activeElement;
    await act(async () => {
      gate.resolve();
      await expect(pending.mock.results[0]!.value).resolves.toBe("restored");
    });
    expect(document.activeElement === chosen).toBe(true);
    expect(composerText(field())).toBe(destination === "another task" ? "" : "Meet at noon");
  },
);

it("does not move focus to an empty reply when Edit cannot save the draft", async () => {
  const { edit } = await refusedReply();
  vi.spyOn(composerDrafts, "transaction").mockRejectedValueOnce(new Error("Disk full"));
  await click(edit);
  await until("The failed Edit was never reported", () =>
    expect(element('[role="log"]').textContent).toContain("Couldn't change this message"),
  );
  expect(composerText(field())).toBe("");
  expect(document.activeElement).not.toBe(field());
});

describe("what a person has written and not sent", () => {
  it("keeps a draft through a reload, on the same address", async () => {
    await mounted("/");
    await write(field(), "Survive a reload");
    const { path, search } = place();
    await saved("Survive a reload");

    await remount(`${path}${search}`);

    expect(composerText(field())).toBe("Survive a reload");
  });

  it("keeps Home's one unsent draft and shows it again on every return", async () => {
    await mounted("/");
    await write(field(), "Not sent yet");
    await saved("Not sent yet");
    await openTask(firstTaskId());

    await newTask();
    expect(composerText(field())).toBe("Not sent yet");
    expect(savedDrafts()).toHaveLength(1);
  });

  it("keeps Home's draft and its file when starting an automation", async () => {
    await mounted("/", { mock: { automations: "absent" } });
    await write(field(), "Review these notes");
    await attach("notes.txt");
    await until("The draft and its file were never saved", () => {
      expect(savedDrafts().map((key) => composerDrafts.read(key))).toMatchObject([
        { text: "Review these notes", files: [{ name: "notes.txt" }] },
      ]);
    });

    await act(async () => {
      await goTo?.("/automations");
    });
    await until("The empty automations page never appeared", () => element(".automations-first"));
    await click(element(".automations-head .btn"));
    await shown("New task", (path) => path === "/");
    expect(composerText(field())).toBe("Review these notes");
    expect(document.body.textContent).toContain("notes.txt");
  });

  it("reopens a named Home draft from the sidebar", async () => {
    await mount("/?draft=workshop");
    await write(field(), "Plan the workshop");
    await newTask();
    expect(composerText(field())).toBe("");

    // A row like the list's other quiet ones, not a browser's own disclosure.
    expect(document.querySelector(".side-section--tasks details")).toBeNull();
    const reopen = [
      ...document.querySelectorAll<HTMLButtonElement>(".side-list .side-link__main"),
    ].find((button) => button.textContent === "Plan the workshop");
    expect(reopen).toBeDefined();
    await click(reopen!);
    expect(composerText(field())).toBe("Plan the workshop");
  });

  it("reveals the conversation when choosing a named draft beside a page", async () => {
    await mounted("/?draft=repair");
    await write(field(), "Fix this app");
    await saved("Fix this app");
    await act(async () => goTo!(`/${tabSearch(pageTab())}`));
    await click(element('[aria-label="Hide the conversation"]'));
    expect(element("#workspace-conversation").hasAttribute("inert")).toBe(true);
    await click(element('[title="Unsent: Fix this app"]'));
    expect(element("#workspace-conversation").hasAttribute("inert")).toBe(false);
    expect(composerText(field())).toBe("Fix this app");
  });

  it("opens a new task before the Home has made it, and keeps it open once it has", async () => {
    await mounted("/");
    const made = deferred<void>();
    const dispatch = client.dispatch.bind(client);
    const start = vi.spyOn(client, "dispatch").mockImplementation(async (...args) => {
      if (args[0].type === "thread.start") await made.promise;
      return dispatch(...args);
    });
    await write(field(), "Start this one\nwith care");
    await click(element(".composer__send"));

    const { path } = await until("The task never opened", () => {
      expect(place().path).toMatch(/^\/tasks\/thr_/u);
      expect(element('[role="log"]').textContent).toContain("with care");
      return place();
    });
    const threadId = path.slice("/tasks/".length);
    expect(client.getSnapshot().threads.some(({ id }) => id === threadId)).toBe(false);
    // Named as the Home will name it, so its head does not change once it answers.
    expect(element(".conv-header__title").textContent).toContain("Start this one");
    const [bubble, composer] = [element(".msg--user"), field()];

    // A reply written meanwhile goes once the task is there.
    await write(field(), "And this");
    await click(element(".composer__send"));
    const sent = () =>
      start.mock.calls.flatMap(([{ type }]) => (type.startsWith("thread.s") ? [type] : []));
    expect(sent()).toEqual(["thread.start"]);
    // For the main computer, whichever that is once the Home hears of it.
    expect(start.mock.calls[0]![0]).not.toHaveProperty("environmentId");

    await act(async () => made.resolve());
    await until("The reply never followed the task", () =>
      expect(sent()).toEqual(["thread.start", "thread.sendMessage"]),
    );
    expect(place().path).toBe(path);
    expect(client.getSnapshot().threads.some(({ id }) => id === threadId)).toBe(true);
    expect(bubble.isConnected).toBe(true);
    expect(field()).toBe(composer);
  });

  it("never calls a task missing that it still sends, while the computers are read again", async () => {
    // After a switch: the Home on the other computer has no such task yet, and named no computer.
    let missing: string | null = null;
    await mounted((source) => {
      const read = source.getSnapshot.bind(source);
      let held: ReturnType<typeof read> | null = null;
      let published: ReturnType<typeof read> | null = null;
      vi.spyOn(source, "getSnapshot").mockImplementation(() => {
        const next = read();
        if (next !== held) {
          held = next;
          published = missing
            ? {
                ...next,
                environments: [],
                threadLookups: { ...next.threadLookups, [missing]: "missing" },
              }
            : next;
        }
        return published!;
      });
      return "/";
    });
    const dispatch = client.dispatch.bind(client);
    vi.spyOn(client, "dispatch").mockImplementation((...args) =>
      args[0].type === "thread.start" ? new Promise<never>(() => undefined) : dispatch(...args),
    );
    await write(field(), "Start this one");
    await click(element(".composer__send"));
    const { path } = await until("The task never opened", () => {
      expect(place().path).toMatch(/^\/tasks\/thr_/u);
      expect(element('[role="log"]').textContent).toContain("Start this one");
      return place();
    });
    missing = path.slice("/tasks/".length);
    await act(async () => client.mockMainComputer("restored"));
    // The page has read that answer: the task it drew is gone, and it doesn't call it missing.
    expect(document.querySelector('[role="log"]')).toBeNull();
    expect(document.querySelector(".ref-unavailable")).toBeNull();
    // Nor while this device reads what it still has to send; then it says what is so.
    const outbox = hostMessageOutbox(client)!;
    const read = outbox.getSnapshot;
    const holds = { ...read(), loading: true, messages: [] };
    vi.spyOn(outbox, "getSnapshot").mockImplementation(() => holds);
    await act(async () => client.mockMainComputer("ok"));
    expect(document.querySelector(".ref-unavailable")).toBeNull();
    const none = { ...holds, loading: false };
    vi.spyOn(outbox, "getSnapshot").mockImplementation(() => none);
    await act(async () => client.mockMainComputer("restored"));
    expect(element(".ref-unavailable").textContent).toContain("This isn't available");
  });

  it("waits on Home for the task's address where the Home picks it", async () => {
    await mounted("/");
    const snapshot = client.getSnapshot.bind(client);
    vi.spyOn(client, "getSnapshot").mockImplementation(() =>
      Object.assign(snapshot(), { taskIdAvailable: false }),
    );
    const emptied = deferred<void>();
    const { consume } = composerDrafts;
    vi.spyOn(composerDrafts, "consume").mockImplementation(async (...args) => {
      await emptied.promise;
      return consume(...args);
    });
    const made = deferred<void>();
    const dispatch = client.dispatch.bind(client);
    vi.spyOn(client, "dispatch").mockImplementation(async (...args) => {
      if (args[0].type === "thread.start") {
        expect(args[0]).not.toHaveProperty("threadId");
        await made.promise;
      }
      return dispatch(...args);
    });
    await write(field(), "Start this one");
    await click(element(".composer__send"));
    await until("The task never stood on Home", () =>
      expect(element(".tasks-home__starts").textContent).toContain("Start this one"),
    );
    expect(place().path).toBe("/");
    // Its answer can come before the words have left the draft.
    await act(async () => made.resolve());
    await until("The task was never made", () =>
      expect(hostMessageOutbox(client)!.getSnapshot().started.size).toBe(1),
    );
    await act(async () => emptied.resolve());
    await until("The task never opened", () => expect(place().path).toMatch(/^\/tasks\//u));
  });

  it.each([
    ["with the person still in it", false, "Edit", "Do the thing\n\nAnd tell Ada"],
    ["after the person left it", true, "Edit", "Do the thing\n\nAnd tell Ada"],
    ["after the person left it, to be deleted", true, "Delete", "And tell Ada"],
  ])("brings what was written in a refused task back, %s", async (_case, left, press, words) => {
    await mounted("/?folder=/Users/person/Clients/acme");
    const refused = deferred<void>();
    watchStarts(async () => {
      await refused.promise;
      throw new HostClientRequestError({ code: "forbidden", message: "No.", status: 403 });
    });
    await write(field(), "Do the thing");
    await click(element(".composer__send"));
    const { path } = await until("The task never opened", () => {
      expect(place().path).toMatch(/^\/tasks\//u);
      return place();
    });
    await write(field(), "And tell Ada");
    // One file is there by then, the other is still on its way.
    await attach("notes.txt");
    await until("The file was never uploaded", () =>
      expect(document.querySelector(".composer__send")?.hasAttribute("disabled")).toBe(false),
    );
    vi.spyOn(client, "uploadAttachment").mockReturnValue(new Promise(() => undefined));
    await attach("budget.csv");
    await until("The files were never saved with the words", () =>
      expect(
        savedDrafts().flatMap((key) => composerDrafts.read(key)?.files.map(({ name }) => name)),
      ).toEqual(["notes.txt", "budget.csv"]),
    );
    if (left) await newTask();
    await act(async () => refused.resolve());
    const held = await until("The refused task never stood on Home", () => {
      expect(place().path).toBe("/");
      const starts = element(".tasks-home__starts");
      expect(starts.textContent).toMatch(/Do the thing.*access/u);
      return starts;
    });
    if (!left) expect(place().search).toContain(encodeURIComponent("/Users/person/Clients/acme"));
    await until("The words never came along", () => {
      expect(composerText(field())).toBe("And tell Ada");
      expect(savedDrafts().join()).not.toContain(path.slice("/tasks/".length));
    });
    const files = savedDrafts().flatMap((key) => composerDrafts.read(key)?.files ?? []);
    expect(files.map(({ name, part }) => [name, part !== null])).toEqual([
      ["notes.txt", true],
      ["budget.csv", false],
    ]);
    expect(document.body.textContent).toContain("notes.txt");
    expect(document.body.textContent).toContain("budget.csv");
    expect(document.body.textContent).toContain(
      "This file didn't finish. Remove it and add it again.",
    );
    await click([...held.querySelectorAll("button")].find((b) => b.textContent === press)!);
    await until("The refused task never went", () => {
      expect(document.querySelector(".tasks-home__starts")).toBeNull();
      expect(composerText(field())).toBe(words);
    });
    expect(document.body.textContent).toContain("notes.txt");
  });

  it("never sends what was written in a refused task with another one", async () => {
    await mounted("/");
    const refused = deferred<void>();
    const dispatch = client.dispatch.bind(client);
    const sent: unknown[] = [];
    vi.spyOn(client, "dispatch").mockImplementation(async (...args) => {
      if (args[0].type !== "thread.start") return dispatch(...args);
      sent.push(args[0].content);
      if (sent.length > 1) return dispatch(...args);
      await refused.promise;
      throw new HostClientRequestError({ code: "forbidden", message: "No.", status: 403 });
    });
    await write(field(), "Do the thing");
    await click(element(".composer__send"));
    await until("The task never opened", () => expect(place().path).toMatch(/^\/tasks\//u));
    await write(field(), "And tell Ada");
    await attach("notes.txt");
    await until("The file was never uploaded", () =>
      expect(document.querySelector(".composer__send")?.hasAttribute("disabled")).toBe(false),
    );
    await newTask();
    await write(field(), "Plan the holiday");
    await saved("Plan the holiday");
    await act(async () => refused.resolve());
    await until("The refused task never stood on Home", () =>
      expect(element(".tasks-home__starts").textContent).toContain("Do the thing"),
    );
    const own = await until("What was written in it was never a draft of its own", () => {
      const reopen = [
        ...document.querySelectorAll<HTMLButtonElement>(".side-list .side-link__main"),
      ].find((button) => button.textContent === "And tell Ada");
      expect(reopen).toBeDefined();
      return reopen!;
    });
    expect(composerText(field())).toBe("Plan the holiday");
    await click(element(".composer__send"));
    await until("The other task was never sent", () => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual([{ text: "Plan the holiday", type: "text" }]);

    await click(own);
    await until("Its own draft never opened", () =>
      expect(composerText(field())).toBe("And tell Ada"),
    );
    expect(document.body.textContent).toContain("notes.txt");
  });

  it("asks the Home for a task whose start this window lost sight of, and never replies to none", async () => {
    await mounted("/");
    const create = watchStarts(() => new Promise<never>(() => undefined));
    await write(field(), "Do the thing");
    await click(element(".composer__send"));
    await until("The task never opened", () => expect(place().path).toMatch(/^\/tasks\//u));
    const { path } = place();
    // Another window settled it while this one was asleep: made or not, only the Home knows now.
    const outbox = hostMessageOutbox(client)!;
    const { localId } = outbox.getSnapshot().messages[0]!;
    forgetMessageRecords();
    await act(async () => void (await outbox.retry(localId)));
    expect(outbox.getSnapshot().messages).toEqual([]);
    expect(document.querySelector("[data-composer-input]")).toBeNull();
    expect(place().path).toBe(path);
    expect(create).toHaveBeenCalledOnce();
  });

  it("stays where the person went while a new task was still being saved", async () => {
    await mounted("/");
    const create = watchStarts();
    const outbox = hostMessageOutbox(client)!;
    const save = deferred<void>();
    const enqueue = outbox.enqueue;
    vi.spyOn(outbox, "enqueue").mockImplementation(async (...args) => {
      await save.promise;
      return enqueue(...args);
    });
    await write(field(), "Start this one");
    await click(element(".composer__send"));
    const other = firstTaskId();
    await openTask(other);
    await act(async () => save.resolve());
    await until("The task was never started", () => expect(create).toHaveBeenCalledOnce());
    await until("The draft was never consumed", () => expect(savedDrafts()).toEqual([]));
    expect(place().path).toBe(`/tasks/${other}`);
  });

  it("hands a start back that an older Home can't read, to be sent as it can", async () => {
    await mounted("/");
    const dispatch = client.dispatch.bind(client);
    const start = vi.spyOn(client, "dispatch").mockImplementation(async (...args) => {
      // Its contract is strict: a field it does not know refuses the whole command.
      if (args[0].type === "thread.start" && args[0].threadId)
        throw new HostClientRequestError({ code: "bad_request", message: "Invalid", status: 400 });
      return dispatch(...args);
    });
    await write(field(), "Start this one");
    await click(element(".composer__send"));
    const edit = await until("It was never refused", () =>
      element("button", element(".tasks-home__starts [role=status]")),
    );
    const snapshot = client.getSnapshot.bind(client);
    vi.spyOn(client, "getSnapshot").mockImplementation(() =>
      Object.assign(snapshot(), { taskIdAvailable: false }),
    );
    await click(edit);
    await until("Edit never brought the words back", () => {
      expect(place().path).toBe("/");
      expect(composerText(field())).toBe("Start this one");
    });
    await click(element(".composer__send"));
    await until("It never opened", () => expect(place().path).toMatch(/^\/tasks\//u));
    const sent = start.mock.calls.flatMap(([command]) =>
      command.type === "thread.start" ? [Boolean(command.threadId)] : [],
    );
    expect(sent).toEqual([true, false]);
  });

  it("keeps a refused new task on Home with its reason, and Edit brings all of it back", async () => {
    await mounted("/?folder=/Users/person/Clients/acme");
    const create = watchStarts(async () => {
      throw new HostClientRequestError({
        code: "forbidden",
        message: "This folder is on another computer.",
        status: 403,
      });
    });
    await write(field(), "Start over there");
    await click(element(".composer__send"));

    const held = await until("The refused task never stood on Home", () => {
      const starts = element(".tasks-home__starts");
      expect(starts.textContent).toContain("Start over there");
      expect(starts.textContent).toContain("You don't have access.");
      return starts;
    });
    // The composer is free for the next one, and nothing asks twice.
    expect(composerText(field())).toBe("");
    expect(create).toHaveBeenCalledOnce();

    await click([...held.querySelectorAll("button")].find((b) => b.textContent === "Edit")!);
    await until("Edit never brought the words back", () => {
      expect(composerText(field())).toBe("Start over there");
      // The row goes once the draft that took its words is saved.
      expect(document.querySelector(".tasks-home__starts")).toBeNull();
    });
    expect(place().search).toContain(encodeURIComponent("/Users/person/Clients/acme"));
  });

  it("removes the draft once it starts a task", async () => {
    await mounted("/");
    await write(field(), "Start this one");
    await click(element(".composer__send"));

    await until("The started task never took the draft", () => {
      expect(place().path).toMatch(/^\/tasks\//u);
      expect(savedDrafts()).toEqual([]);
    });
    await newTask();
    expect(composerText(field())).toBe("");
  });

  it("gives each conversation its own reply, and marks the ones waiting", async () => {
    const { first, second } = await replyLeftIn("A reply to the first");
    await openTask(second);
    expect(composerText(field())).toBe("");
    await until("The first task was never marked as waiting", () =>
      expect(
        element(`.side-task[data-thread-id="${first}"]`).querySelector(".side-unsent"),
      ).not.toBeNull(),
    );

    await openTask(first);
    expect(composerText(field())).toBe("A reply to the first");
    expect(
      element(`.side-task[data-thread-id="${first}"]`).querySelector(".side-unsent"),
    ).toBeNull();
  });

  it("discards a reply from its row and takes the discard back", async () => {
    const { first, second } = await replyLeftIn("Maybe not");
    await openTask(second);

    await discardFromRow(first);
    expect(
      element(`.side-task[data-thread-id="${first}"]`).querySelector(".side-unsent"),
    ).toBeNull();

    await click(element(".pop-up__action"));
    await saved("Maybe not");
    await openTask(first);
    expect(composerText(field())).toBe("Maybe not");
  });

  it("shows a task refused after leaving on the next visit to Home, beside newer words", async () => {
    await mounted("/");
    const refused = deferred<void>();
    watchStarts(async () => {
      await refused.promise;
      throw new HostClientRequestError({ code: "forbidden", message: "No.", status: 403 });
    });
    await write(field(), "Do the thing");
    await click(element(".composer__send"));
    await openTask(firstTaskId());
    await newTask();
    await write(field(), "Something else");
    await act(async () => refused.resolve());
    await until("The refusal was never said", () =>
      expect(element(".tasks-home__starts").textContent).toMatch(/Do the thing.*access/u),
    );
    expect(composerText(field())).toBe("Something else");

    await saved("Something else");
    const { path, search } = place();
    await remount(`${path}${search}`, true);
    await until("The refused task was gone after a reload", () =>
      expect(element(".tasks-home__starts").textContent).toContain("Do the thing"),
    );
    expect(composerText(field())).toBe("Something else");
  });

  it("finishes an upload after leaving, and the file is there on return", async () => {
    await mounted("/", { latencyMs: 20 });
    const upload = vi.spyOn(client, "uploadAttachment");
    await attach("notes.txt");
    await openTask(firstTaskId());
    // The upload finishes while the person is away, and the draft keeps its file.
    await until("The upload never started", () => expect(upload).toHaveBeenCalled());
    await act(async () => {
      await upload.mock.results[0]!.value;
    });
    await until("The finished file was never saved with the draft", () =>
      expect(
        savedDrafts().some((key) =>
          composerDrafts.read(key)?.files?.some((file) => file.name === "notes.txt" && file.part),
        ),
      ).toBe(true),
    );

    await back();
    expect(document.querySelector(".composer__send")?.hasAttribute("disabled")).toBe(false);
    expect(document.body.textContent).toContain("notes.txt");
  });

  it("asks for a file again when a reload lost it mid-upload", async () => {
    await mounted("/");
    const search = () => place().search;
    await write(field(), "With a file");
    const key = await vi.waitFor(
      () => {
        const key = Object.keys(localStorage).find((name) => name.includes("composer-draft"));
        expect(key && composerDrafts.read(key)?.text).toBe("With a file");
        return key!;
      },
      { timeout: 1_000 },
    );
    await act(async () => {
      await composerDrafts.update(key, {
        files: [{ mediaType: "text/plain", name: "lost.txt", part: null, sizeBytes: 4 }],
      });
    });
    await remount(`/${search()}`);

    expect(composerText(field())).toBe("With a file");
    expect(document.body.textContent).toContain(
      "This file didn't finish. Remove it and add it again.",
    );
    expect(document.querySelector(".composer__send")?.hasAttribute("disabled")).toBe(true);
  });

  it("survives React's double effects without losing or doubling a draft", async () => {
    await mounted("/", { strict: true });
    await write(field(), "Strict words");
    await saved("Strict words");
    await openTask(firstTaskId());
    await back();
    expect(composerText(field())).toBe("Strict words");
    expect(savedDrafts()).toHaveLength(1);
  });

  it("goes back to a draft from the browser's Back button", async () => {
    await mounted("/");
    await write(field(), "Back to me");
    await saved("Back to me");
    await openTask(firstTaskId());
    await back();
    expect(composerText(field())).toBe("Back to me");
  });
});
